/**
 * results.js - live results for ONE poll (used by both the teacher and student pages).
 *
 * What a person may see is decided by the DATABASE (Row Level Security on the
 * `poll_vote_counts` table), not by this file: a student whose teacher chose
 * "results after the poll closes" simply receives no rows until it closes.
 * The page only explains why, and redraws when Supabase Realtime reports a new vote.
 */
(() => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const pollId = new URLSearchParams(window.location.search).get("id");

  const content = document.getElementById("content");
  const alertBox = document.getElementById("alert");
  const backLink = document.getElementById("back");

  const COLORS = ["#1d4ed8", "#0ea5e9", "#6366f1", "#14b8a6", "#f59e0b", "#ef4444", "#8b5cf6", "#22c55e", "#ec4899", "#64748b"];
  const ACTION_LABEL = {
    poll_created: "Poll created", poll_activated: "Poll activated", poll_closed: "Poll closed",
    poll_updated: "Poll edited", poll_options_replaced: "Answer options changed", poll_deleted: "Poll deleted",
    vote_cast: "Vote cast", vote_changed: "Vote changed by student",
    vote_voided: "Vote removed by teacher", poll_votes_reset: "All votes reset by teacher",
  };

  let profile = null, isTeacher = false;
  let poll = null, classroomName = "", options = [];
  let counts = {};                 // option_id -> votes
  let members = [];                // teacher: [{student_id, name, email}]
  let receipts = new Set();        // teacher: ids of students who voted
  let votes = [];                  // teacher, named polls: [{student_id, option_id}]
  let audit = [];                  // teacher: recent audit entries for this poll
  let iVoted = false;              // student: has this student voted?
  let clockOffset = 0;
  let chart = null, chartType = "bar";
  let channel = null, live = false, loading = false, refreshTimer = null;

  const now = () => Date.now() + clockOffset;
  const phaseOf = (p) => {
    if (p.status === "draft") return "draft";
    if (p.status === "closed" || now() >= new Date(p.ends_at).getTime()) return "closed";
    if (now() < new Date(p.starts_at).getTime()) return "scheduled";
    return "open";
  };
  const PHASE_LABEL = { draft: "Draft", scheduled: "Upcoming", open: "Open now", closed: "Closed" };
  const optionLabel = (id) => (options.find((o) => o.id === id) || {}).label || "(unknown answer)";
  const memberName = (id) => (members.find((m) => m.student_id === id) || {}).name || (id === (profile && profile.id) ? profile.full_name : null);
  const total = () => options.reduce((sum, o) => sum + (counts[o.id] || 0), 0);
  const percent = (n) => (total() ? (n / total()) * 100 : 0);
  const fmtPct = (n) => n.toFixed(1) + "%";

  // =====================================================================
  // Loading
  // =====================================================================
  async function load() {
    if (loading) return;
    loading = true;
    try { await loadInner(); } finally { loading = false; }
  }

  async function loadInner() {
    Auth.hideAlert(alertBox);

    const pollRes = await supabaseClient.from("polls")
      .select("id, classroom_id, question, description, type, is_anonymous, results_visibility, status, starts_at, ends_at")
      .eq("id", pollId).maybeSingle();
    if (pollRes.error) { console.error(pollRes.error); return fail(friendlyError(pollRes.error)); }
    if (!pollRes.data) return fail("This poll does not exist, or you do not have access to it.");
    poll = pollRes.data;

    const [cls, opts] = await Promise.all([
      supabaseClient.from("classrooms").select("name").eq("id", poll.classroom_id).maybeSingle(),
      supabaseClient.from("poll_options").select("id, label, position").eq("poll_id", pollId).order("position"),
    ]);
    if (opts.error) { console.error(opts.error); return fail(friendlyError(opts.error)); }
    classroomName = (cls.data && cls.data.name) || "";
    options = opts.data;

    backLink.href = (isTeacher ? "admin-classroom.html?id=" : "student-classroom.html?id=") + encodeURIComponent(poll.classroom_id);
    backLink.textContent = "\u2190 Back to classroom";

    if (isTeacher) {
      const mem = await supabaseClient.from("classroom_members")
        .select("student_id, profiles!student_id(full_name, email)").eq("classroom_id", poll.classroom_id);
      if (mem.error) { console.error(mem.error); return fail(friendlyError(mem.error)); }
      members = mem.data
        .map((m) => ({ student_id: m.student_id, name: (m.profiles && m.profiles.full_name) || "Unknown student", email: (m.profiles && m.profiles.email) || "" }))
        .sort((a, b) => a.name.localeCompare(b.name));
    }

    const t = await supabaseClient.rpc("server_now");
    if (!t.error && t.data) clockOffset = new Date(t.data).getTime() - Date.now();

    if (!(await loadData())) return;
    buildPage();
    paint();
    subscribe();
  }

  /** The numbers that change while people vote. Returns false if loading failed. */
  async function loadData() {
    const cnt = await supabaseClient.from("poll_vote_counts").select("option_id, vote_count").eq("poll_id", pollId);
    if (cnt.error) { console.error(cnt.error); fail(friendlyError(cnt.error)); return false; }
    counts = {};
    cnt.data.forEach((c) => (counts[c.option_id] = c.vote_count));

    if (isTeacher) {
      const [rec, vts, log] = await Promise.all([
        supabaseClient.from("vote_receipts").select("student_id").eq("poll_id", pollId),
        supabaseClient.from("votes").select("student_id, option_id").eq("poll_id", pollId),
        supabaseClient.from("audit_logs").select("id, created_at, action, actor_id, details")
          .eq("entity_id", pollId).order("created_at", { ascending: false }).limit(30),
      ]);
      const firstError = rec.error || vts.error || log.error;
      if (firstError) { console.error(firstError); fail(friendlyError(firstError)); return false; }
      receipts = new Set(rec.data.map((r) => r.student_id));
      votes = vts.data;
      audit = log.data;
    } else {
      const mine = await supabaseClient.from("vote_receipts").select("voted_at")
        .eq("poll_id", pollId).eq("student_id", profile.id).maybeSingle();
      iVoted = !mine.error && !!mine.data;
    }
    return true;
  }

  function fail(message) {
    content.replaceChildren();
    Auth.showAlert(alertBox, "error", message);
  }

  /** Can THIS student see numbers right now? (Mirrors the database rule; used for messages only.) */
  function studentMayView() {
    const phase = phaseOf(poll);
    if (poll.results_visibility === "during_voting") return true;
    if (poll.results_visibility === "after_voting") return phase === "closed" || iVoted;
    return phase === "closed";
  }

  // =====================================================================
  // Page skeleton (built once per full load) and painting (fast updates)
  // =====================================================================
  function buildPage() {
    if (chart) { chart.destroy(); chart = null; }
    const phase = phaseOf(poll);
    const parts = [
      UI.el("h1", { class: "vote-question" }, poll.question),
      poll.description ? UI.el("p", { class: "muted" }, poll.description) : null,
      UI.el("div", { class: "chips" },
        UI.el("span", { class: "badge badge-" + phase, id: "phase-badge" }, PHASE_LABEL[phase]),
        UI.el("span", { class: "chip-plain" }, poll.is_anonymous ? "Anonymous" : "Named vote"),
        UI.el("span", { class: "chip-plain" }, classroomName),
        UI.el("span", { class: "live-dot", id: "live", hidden: true }, "Live")),
    ];

    if (isTeacher) {
      parts.push(
        UI.el("div", { class: "stats" },
          stat("stat-total", "Total votes"), stat("stat-part", "Participation"), stat("stat-time", "Time")),
        resultsCard(true),
        UI.el("div", { class: "card" }, UI.el("h2", {}, "Participation"), UI.el("div", { id: "participation" })));
      if (!poll.is_anonymous) {
        parts.push(UI.el("div", { class: "card" }, UI.el("h2", {}, "Votes by student"), UI.el("div", { id: "voters" })));
      }
      parts.push(
        UI.el("div", { class: "card" }, UI.el("h2", {}, "Corrections"),
          UI.el("p", { class: "muted" }, "Votes are final for students except where the poll allows changes. If something went wrong, you can " +
            (poll.is_anonymous ? "reset all votes of this poll" : "remove one student's vote, or reset all votes") +
            ". Every correction needs a written reason and is recorded in the audit log."),
          UI.el("div", { id: "corrections" })),
        UI.el("div", { class: "card" }, UI.el("h2", {}, "Audit log"), UI.el("div", { id: "audit" })));
    } else {
      parts.push(UI.el("div", { id: "student-results" }));
    }
    content.replaceChildren(...parts);
  }

  const stat = (id, label) => UI.el("div", { class: "stat" }, UI.el("span", { class: "num", id }), UI.el("span", { class: "lbl" }, label));

  function resultsCard(withExport) {
    const barBtn = UI.el("button", { type: "button", "aria-pressed": "true", id: "seg-bar", onclick: () => setChart("bar") }, "Bar");
    const pieBtn = UI.el("button", { type: "button", "aria-pressed": "false", id: "seg-pie", onclick: () => setChart("pie") }, "Pie");
    return UI.el("div", { class: "card", id: "results-card" },
      UI.el("div", { class: "row-actions" },
        UI.el("h2", { style: "margin:0" }, "Results"),
        UI.el("div", { class: "seg", role: "group", "aria-label": "Chart type" }, barBtn, pieBtn)),
      UI.el("div", { class: "chart-box" }, UI.el("canvas", { id: "chart-canvas", role: "img", "aria-label": "Chart of votes per answer" })),
      UI.el("div", { class: "table-wrap", style: "margin-top:1rem" },
        UI.el("table", { class: "table" },
          UI.el("thead", {}, UI.el("tr", {}, UI.el("th", {}, "Answer"), UI.el("th", { class: "num" }, "Votes"), UI.el("th", { class: "num" }, "Share"))),
          UI.el("tbody", { id: "results-body" }))),
      withExport ? UI.el("div", { class: "actions" },
        UI.el("button", { class: "btn btn-outline btn-sm", type: "button", onclick: exportCsv }, "Export CSV"),
        UI.el("button", { class: "btn btn-outline btn-sm", type: "button", onclick: exportPdf }, "Export PDF")) : null);
  }

  function setChart(type) {
    chartType = type;
    document.getElementById("seg-bar").setAttribute("aria-pressed", String(type === "bar"));
    document.getElementById("seg-pie").setAttribute("aria-pressed", String(type === "pie"));
    drawChart();
  }

  /** Refresh every number on the page without rebuilding it (keeps the chart animating smoothly). */
  function paint() {
    const phase = phaseOf(poll);
    const badge = document.getElementById("phase-badge");
    if (badge) { badge.textContent = PHASE_LABEL[phase]; badge.className = "badge badge-" + phase; }
    const liveEl = document.getElementById("live");
    if (liveEl) liveEl.hidden = !(live && phase === "open");

    if (isTeacher) paintTeacher();
    else paintStudent();
  }

  function paintResultsTable() {
    const body = document.getElementById("results-body");
    if (!body) return;
    body.replaceChildren(...options.map((o, i) => {
      const n = counts[o.id] || 0;
      return UI.el("tr", {},
        UI.el("td", {}, UI.el("span", { style: "display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:.5rem;background:" + COLORS[i % COLORS.length] }), o.label),
        UI.el("td", { class: "num" }, String(n)),
        UI.el("td", { class: "num" }, fmtPct(percent(n))));
    }));
    if (total() === 0) body.append(UI.el("tr", {}, UI.el("td", { colspan: "3", class: "muted" }, "No votes yet.")));
    drawChart();
  }

  function drawChart() {
    const canvas = document.getElementById("chart-canvas");
    if (!canvas) return;
    if (typeof Chart === "undefined") {
      canvas.parentElement.replaceChildren(UI.el("p", { class: "muted" }, "The chart could not be loaded. The table below shows the same numbers."));
      return;
    }
    const labels = options.map((o) => o.label);
    const data = options.map((o) => counts[o.id] || 0);
    if (chart && chart.config.type !== chartType) { chart.destroy(); chart = null; }
    if (!chart) {
      chart = new Chart(canvas, {
        type: chartType,
        data: { labels, datasets: [{ data, backgroundColor: chartType === "pie" ? COLORS : "#1d4ed8", borderWidth: 0, borderRadius: chartType === "bar" ? 6 : 0 }] },
        options: {
          responsive: true, maintainAspectRatio: false, animation: { duration: 300 },
          plugins: {
            legend: { display: chartType === "pie", position: "bottom" },
            tooltip: { callbacks: { label: (ctx) => " " + ctx.parsed.y + " " } },
          },
          scales: chartType === "bar" ? { y: { beginAtZero: true, ticks: { precision: 0 } } } : {},
        },
      });
      if (chartType === "pie") chart.options.plugins.tooltip.callbacks.label = (ctx) => " " + ctx.parsed + " votes (" + fmtPct(percent(ctx.parsed)) + ")";
    } else {
      chart.data.labels = labels;
      chart.data.datasets[0].data = data;
      chart.update();
    }
  }

  // ---------- Student ----------
  function paintStudent() {
    const box = document.getElementById("student-results");
    if (!box) return;
    const phase = phaseOf(poll);
    if (!studentMayView()) {
      box.replaceChildren(UI.el("div", { class: "panel panel-center" },
        UI.el("h2", {}, "Results are not available yet"),
        UI.el("p", { class: "muted" }, poll.results_visibility === "after_voting"
          ? "Your teacher chose to show results after you vote. Vote first, then come back."
          : "Your teacher chose to show results after the poll closes" + (phase === "closed" ? "." : " on " + UI.formatDateTime(poll.ends_at) + ".")),
        UI.el("a", { class: "btn btn-outline", href: "student-vote.html?id=" + encodeURIComponent(poll.id) }, "Go to the poll")));
      return;
    }
    if (!document.getElementById("results-card")) {
      box.replaceChildren(
        UI.el("div", { class: "stats" }, stat("stat-total", "Total votes"), stat("stat-time", "Time")),
        resultsCard(false),
        UI.el("a", { class: "btn btn-outline", href: "student-vote.html?id=" + encodeURIComponent(poll.id) }, "Go to the poll"));
    }
    setText("stat-total", String(total()));
    paintResultsTable();
    tick();
  }

  // ---------- Teacher ----------
  function paintTeacher() {
    setText("stat-total", String(total()));
    // Anonymous polls: the database hides WHO voted from the teacher, so participation is the vote total.
    const votedCount = poll.is_anonymous ? total() : receipts.size;
    setText("stat-part", votedCount + " / " + members.length +
      (members.length ? " (" + Math.round((votedCount / members.length) * 100) + "%)" : ""));
    paintResultsTable();

    const voted = members.filter((m) => receipts.has(m.student_id));
    const notVoted = members.filter((m) => !receipts.has(m.student_id));
    const list = (arr, empty) => arr.length
      ? UI.el("ul", { class: "plain-list" }, arr.map((m) => UI.el("li", {}, m.name)))
      : UI.el("p", { class: "muted" }, empty);
    const part = document.getElementById("participation");
    if (part && poll.is_anonymous) {
      part.replaceChildren(
        UI.el("p", {}, UI.el("strong", {}, votedCount + " of " + members.length + " students have voted.")),
        UI.el("p", { class: "muted" }, "This poll is anonymous, so the system does not show who has voted. " +
          "That keeps every answer private, even from you."));
    } else if (part) part.replaceChildren(UI.el("div", { class: "two-col" },
      UI.el("div", {}, UI.el("strong", {}, "Voted (" + voted.length + ")"), list(voted, "Nobody yet.")),
      UI.el("div", {}, UI.el("strong", {}, "Not voted yet (" + notVoted.length + ")"), list(notVoted, "Everyone has voted."))));

    const votersBox = document.getElementById("voters");
    if (votersBox) {
      votersBox.replaceChildren(votes.length
        ? UI.el("div", { class: "table-wrap" }, UI.el("table", { class: "table" },
            UI.el("thead", {}, UI.el("tr", {}, UI.el("th", {}, "Student"), UI.el("th", {}, "Voted for"), UI.el("th", {}, ""))),
            UI.el("tbody", {}, votes.map((v) => UI.el("tr", {},
              UI.el("td", {}, memberName(v.student_id) || "Unknown student"),
              UI.el("td", {}, optionLabel(v.option_id)),
              UI.el("td", { class: "num" }, UI.el("button", { class: "btn btn-outline btn-danger btn-sm", type: "button",
                onclick: () => voidVote(v) }, "Remove vote")))))))
        : UI.el("p", { class: "muted" }, "No votes yet."));
    }

    const corr = document.getElementById("corrections");
    if (corr) corr.replaceChildren(total() > 0
      ? UI.el("button", { class: "btn btn-outline btn-danger btn-sm", type: "button", onclick: resetVotes }, "Reset all votes")
      : UI.el("p", { class: "muted" }, "There are no votes to correct."));

    const log = document.getElementById("audit");
    if (log) log.replaceChildren(audit.length
      ? UI.el("div", { class: "table-wrap" }, UI.el("table", { class: "table" },
          UI.el("thead", {}, UI.el("tr", {}, UI.el("th", {}, "When"), UI.el("th", {}, "Who"), UI.el("th", {}, "What"))),
          UI.el("tbody", {}, audit.map((a) => UI.el("tr", {},
            UI.el("td", {}, UI.formatDateTime(a.created_at)),
            UI.el("td", {}, a.actor_id ? (a.actor_id === profile.id ? "You" : memberName(a.actor_id) || "Teacher/Student") : "System / anonymous"),
            UI.el("td", {}, UI.el("strong", {}, ACTION_LABEL[a.action] || a.action), describe(a)))))))
      : UI.el("p", { class: "muted" }, "Nothing recorded yet."));
    tick();
  }

  function describe(a) {
    const d = a.details || {};
    let text = "";
    if (a.action === "vote_voided") text = (memberName(d.student_id) || "A student") + ": " + optionLabel(d.option_id) + ". Reason: " + d.reason;
    else if (a.action === "poll_votes_reset") text = d.votes_removed + " votes removed. Reason: " + d.reason;
    else if (a.action === "vote_changed") text = optionLabel(d.from_option) + " \u2192 " + optionLabel(d.to_option);
    else if (a.action === "poll_updated") text = (d.changed_fields || []).join(", ");
    else if (a.action === "vote_cast" && d.anonymous) text = "anonymous";
    return text ? UI.el("div", { class: "muted" }, text) : null;
  }

  function setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  // =====================================================================
  // Teacher actions: corrections and exports
  // =====================================================================
  async function voidVote(v) {
    const name = memberName(v.student_id) || "this student";
    const reason = await UI.promptDialog({
      title: "Remove " + name + "'s vote?",
      message: "The vote is deleted and " + name + " can vote again while the poll is open. The correction is recorded in the audit log.",
      label: "Reason (required, at least 10 characters)", minLength: 10, confirmText: "Remove vote", danger: true,
    });
    if (!reason) return;
    const { error } = await supabaseClient.rpc("admin_void_vote", { p_poll_id: pollId, p_student_id: v.student_id, p_reason: reason });
    if (error) { console.error(error); return UI.toast(friendlyError(error), "error"); }
    UI.toast("Vote removed and logged");
    refreshNow();
  }

  async function resetVotes() {
    const reason = await UI.promptDialog({
      title: "Reset all votes?",
      message: "Every vote in this poll is deleted and all students can vote again. This cannot be undone, but it is recorded in the audit log.",
      label: "Reason (required, at least 10 characters)", minLength: 10, confirmText: "Reset all votes", danger: true,
    });
    if (!reason) return;
    const { data, error } = await supabaseClient.rpc("admin_reset_poll_votes", { p_poll_id: pollId, p_reason: reason });
    if (error) { console.error(error); return UI.toast(friendlyError(error), "error"); }
    UI.toast(data.votes_removed + " votes removed and logged");
    refreshNow();
  }

  function exportData() {
    const rows = options.map((o) => ({ label: o.label, votes: counts[o.id] || 0, pct: percent(counts[o.id] || 0) }));
    return {
      question: poll.question, classroomName, phaseLabel: PHASE_LABEL[phaseOf(poll)], anonymous: poll.is_anonymous,
      exportedAt: new Date(), rows, total: total(), voted: poll.is_anonymous ? total() : receipts.size, members: members.length,
      voters: poll.is_anonymous ? null : votes.map((v) => ({
        name: memberName(v.student_id) || "Unknown student",
        email: (members.find((m) => m.student_id === v.student_id) || {}).email || "",
        choice: optionLabel(v.option_id),
      })),
      notVoted: poll.is_anonymous ? [] : members.filter((m) => !receipts.has(m.student_id)).map((m) => ({ name: m.name, email: m.email })),
    };
  }

  function exportCsv() {
    try { ResultsExport.csv(exportData()); UI.toast("CSV downloaded"); }
    catch (err) { console.error(err); UI.toast("Could not create the CSV file.", "error"); }
  }
  function exportPdf() {
    try { ResultsExport.pdf(exportData(), document.getElementById("chart-canvas")); UI.toast("PDF downloaded"); }
    catch (err) { console.error(err); UI.toast("Could not create the PDF. Check your connection and try again.", "error"); }
  }

  // =====================================================================
  // Live updates
  // =====================================================================
  async function refreshNow() {
    if (loading) return;
    loading = true;
    try {
      if (await loadData()) paint();
    } finally { loading = false; }
  }
  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refreshNow, 300);   // several votes at once -> one refresh
  }

  function subscribe() {
    if (channel) return;
    channel = supabaseClient.channel("results-" + pollId)
      .on("postgres_changes", { event: "*", schema: "public", table: "poll_vote_counts", filter: "poll_id=eq." + pollId }, scheduleRefresh)
      .on("postgres_changes", { event: "*", schema: "public", table: "polls", filter: "id=eq." + pollId }, () => load())
      .subscribe((status) => {
        live = status === "SUBSCRIBED";
        const el = document.getElementById("live");
        if (el && poll) el.hidden = !(live && phaseOf(poll) === "open");
      });
  }

  // Safety net: if realtime is unavailable, still refresh every 20 seconds while the poll is open
  setInterval(() => { if (poll && !document.hidden && phaseOf(poll) === "open") refreshNow(); }, 20000);

  // =====================================================================
  // Countdown / stage changes
  // =====================================================================
  let shownPhase = null;
  function tick() {
    if (!poll) return;
    const phase = phaseOf(poll);
    if (phase === "open") setText("stat-time", "Closes in " + UI.formatCountdown(new Date(poll.ends_at).getTime() - now()));
    else if (phase === "scheduled") setText("stat-time", "Opens in " + UI.formatCountdown(new Date(poll.starts_at).getTime() - now()));
    else setText("stat-time", phase === "closed" ? "Closed" : "Draft");
    if (shownPhase && shownPhase !== phase && !loading) load();
    shownPhase = phase;
  }
  setInterval(tick, 1000);

  window.shellReady.then((p) => {
    if (!p) return;
    profile = p;
    isTeacher = p.role === "teacher";
    if (!pollId || !UUID.test(pollId)) return fail("No poll selected. Go back and choose one.");
    load();
  });
})();
