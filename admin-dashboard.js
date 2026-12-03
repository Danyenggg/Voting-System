/**
 * admin-dashboard.js - the teacher's overview. Every number comes from the database and is
 * limited by Row Level Security to THIS teacher's own classrooms, polls and students.
 * Totals use the latest 100 polls, which is plenty for a classroom prototype.
 */
(() => {
  const alertBox = document.getElementById("alert");
  const pick = document.getElementById("poll-pick");
  const COLORS = ["#1d4ed8", "#0ea5e9", "#6366f1", "#14b8a6", "#f59e0b", "#ef4444", "#8b5cf6", "#22c55e", "#ec4899", "#64748b"];

  let profile = null, offset = 0, loading = false, timer = null;
  let polls = [], optionsByPoll = {}, countsByOption = {}, votersByPoll = {}, memberCountByClass = {};
  let partChart = null, resChart = null;

  const now = () => Date.now() + offset;
  const phase = (p) => Common.phaseOf(p, now());
  const set = (id, text) => { document.getElementById(id).textContent = text; };

  async function load() {
    if (loading) return;
    loading = true;
    try { await loadInner(); } finally { loading = false; }
  }

  async function loadInner() {
    Auth.hideAlert(alertBox);
    const [cls, mem, pol] = await Promise.all([
      supabaseClient.from("classrooms").select("id"),
      supabaseClient.from("classroom_members").select("classroom_id, student_id"),
      supabaseClient.from("polls")
        .select("id, classroom_id, question, status, starts_at, ends_at, is_anonymous, created_at")
        .order("created_at", { ascending: false }).limit(100),
    ]);
    const err = cls.error || mem.error || pol.error;
    if (err) { console.error(err); return Auth.showAlert(alertBox, "error", friendlyError(err)); }

    polls = pol.data;
    memberCountByClass = {};
    mem.data.forEach((m) => (memberCountByClass[m.classroom_id] = (memberCountByClass[m.classroom_id] || 0) + 1));
    set("s-students", String(new Set(mem.data.map((m) => m.student_id)).size));
    set("s-classrooms", String(cls.data.length));

    optionsByPoll = {}; countsByOption = {}; votersByPoll = {};
    if (polls.length) {
      const ids = polls.map((p) => p.id);
      const [opts, counts, rec] = await Promise.all([
        supabaseClient.from("poll_options").select("id, poll_id, label, position").in("poll_id", ids).order("position"),
        supabaseClient.from("poll_vote_counts").select("option_id, vote_count").in("poll_id", ids),
        supabaseClient.from("vote_receipts").select("poll_id").in("poll_id", ids),
      ]);
      const e2 = opts.error || counts.error || rec.error;
      if (e2) { console.error(e2); return Auth.showAlert(alertBox, "error", friendlyError(e2)); }
      opts.data.forEach((o) => (optionsByPoll[o.poll_id] = optionsByPoll[o.poll_id] || []).push(o));
      counts.data.forEach((c) => (countsByOption[c.option_id] = c.vote_count));
      rec.data.forEach((r) => (votersByPoll[r.poll_id] = (votersByPoll[r.poll_id] || 0) + 1));
    }
    offset = await Common.serverOffset();
    paint();
  }

  const votesOf = (p) => (optionsByPoll[p.id] || []).reduce((s, o) => s + (countsByOption[o.id] || 0), 0);
  // Anonymous polls: the teacher cannot see who voted, so voters = votes (one vote per student).
  const votersOf = (p) => (p.is_anonymous ? votesOf(p) : votersByPoll[p.id] || 0);

  function paint() {
    const phases = polls.map(phase);
    const open = phases.filter((x) => x === "open").length;
    const upcoming = phases.filter((x) => x === "scheduled").length;
    const closed = phases.filter((x) => x === "closed").length;
    set("s-active", String(open));
    set("s-active-sub", upcoming ? upcoming + " upcoming" : "open right now");
    set("s-completed", String(closed));
    set("s-votes", String(polls.reduce((s, p) => s + votesOf(p), 0)));

    paintParticipation();
    paintPollPicker();
    paintRecent();
  }

  // ---------- Chart 1: participation ----------
  function paintParticipation() {
    const published = polls.filter((p) => p.status !== "draft").slice(0, 8).reverse();
    const empty = document.getElementById("part-empty");
    empty.hidden = published.length > 0;
    document.getElementById("chart-part").parentElement.hidden = published.length === 0;
    if (!published.length) return;

    const labels = published.map((p) => Common.shorten(p.question));
    const data = published.map((p) => Common.pct(votersOf(p), memberCountByClass[p.classroom_id] || 0));
    const detail = published.map((p) => votersOf(p) + " of " + (memberCountByClass[p.classroom_id] || 0) + " students");

    if (typeof Chart === "undefined") return;
    if (partChart) partChart.destroy();
    partChart = new Chart(document.getElementById("chart-part"), {
      type: "bar",
      data: { labels, datasets: [{ data, backgroundColor: "#1d4ed8", borderRadius: 6 }] },
      options: {
        responsive: true, maintainAspectRatio: false, animation: { duration: 300 },
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => " " + c.parsed.y + "%  (" + detail[c.dataIndex] + ")" } } },
        scales: { y: { beginAtZero: true, max: 100, ticks: { callback: (v) => v + "%" } }, x: { ticks: { maxRotation: 60, minRotation: 0 } } },
      },
    });
  }

  // ---------- Chart 2: results of one poll ----------
  function paintPollPicker() {
    const published = polls.filter((p) => p.status !== "draft");
    const previous = pick.value;
    pick.replaceChildren(...published.map((p) => UI.el("option", { value: p.id }, Common.shorten(p.question, 40))));
    document.getElementById("res-empty").hidden = published.length > 0;
    document.getElementById("chart-res").parentElement.hidden = published.length === 0;
    pick.hidden = published.length === 0;
    if (!published.length) return;
    // keep the teacher's choice across refreshes; otherwise start with the newest poll that has votes
    const withVotes = published.find((p) => votesOf(p) > 0);
    pick.value = published.some((p) => p.id === previous) ? previous : (withVotes || published[0]).id;
    paintResults();
  }

  function paintResults() {
    const p = polls.find((x) => x.id === pick.value);
    if (!p || typeof Chart === "undefined") return;
    const opts = optionsByPoll[p.id] || [];
    if (resChart) resChart.destroy();
    resChart = new Chart(document.getElementById("chart-res"), {
      type: "pie",
      data: { labels: opts.map((o) => o.label), datasets: [{ data: opts.map((o) => countsByOption[o.id] || 0), backgroundColor: COLORS, borderWidth: 0 }] },
      options: {
        responsive: true, maintainAspectRatio: false, animation: { duration: 300 },
        plugins: {
          legend: { position: "bottom" },
          tooltip: { callbacks: { label: (c) => { const t = votesOf(p); return " " + c.parsed + " votes (" + Common.pct(c.parsed, t) + "%)"; } } },
        },
      },
    });
  }
  pick.addEventListener("change", paintResults);

  // ---------- Recent polls ----------
  function paintRecent() {
    const list = document.getElementById("recent");
    if (!polls.length) {
      list.replaceChildren(UI.el("li", {}, UI.el("span", { class: "muted" }, "No polls yet. Open a classroom and create your first poll.")));
      return;
    }
    list.replaceChildren(...polls.slice(0, 5).map((p) => {
      const ph = phase(p);
      return UI.el("li", {},
        UI.el("div", {},
          UI.el("div", { class: "q" }, p.question),
          UI.el("div", { class: "sub muted" }, votesOf(p) + " votes - " + votersOf(p) + " of " + (memberCountByClass[p.classroom_id] || 0) + " students voted")),
        UI.el("div", { class: "actions", style: "margin:0;align-items:center" },
          UI.el("span", { class: "badge badge-" + ph }, Common.PHASE_LABEL[ph]),
          ph === "draft"
            ? UI.el("a", { class: "btn btn-outline btn-sm", href: "admin-classroom.html?id=" + encodeURIComponent(p.classroom_id) }, "Edit")
            : UI.el("a", { class: "btn btn-outline btn-sm", href: "admin-results.html?id=" + encodeURIComponent(p.id) }, "Results")));
    }));
  }

  // ---------- Live refresh ----------
  function scheduleRefresh() { clearTimeout(timer); timer = setTimeout(load, 500); }
  function subscribe() {
    supabaseClient.channel("teacher-dashboard")
      .on("postgres_changes", { event: "*", schema: "public", table: "poll_vote_counts" }, scheduleRefresh)
      .on("postgres_changes", { event: "*", schema: "public", table: "polls" }, scheduleRefresh)
      .subscribe();
  }
  setInterval(() => { if (!document.hidden) load(); }, 60000);   // also picks up polls that opened/closed by the clock

  window.shellReady.then((p) => {
    if (!p) return;
    profile = p;
    document.getElementById("welcome").textContent = "Welcome back, " + p.full_name + ". Here is an overview of your classrooms and polls.";
    load();
    subscribe();
  });
})();
