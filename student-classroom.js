/**
 * student-classroom.js - the polls of ONE classroom, from a student's point of view.
 * Active polls are listed first and highlighted. The database only returns polls that
 * the teacher has activated, in classrooms this student belongs to (Row Level Security).
 */
(() => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const classroomId = new URLSearchParams(window.location.search).get("id");

  const pollsEl = document.getElementById("polls");
  const alertBox = document.getElementById("alert");
  const toolbar = document.getElementById("toolbar");
  const searchInput = document.getElementById("search");
  const filterSelect = document.getElementById("filter");

  let profile = null;
  let polls = [];
  let votedAt = {};      // poll_id -> time the student voted
  let clockOffset = 0;   // server time minus this device's time (ms)
  let loading = false;

  const now = () => Date.now() + clockOffset;
  const phaseOf = (p) => {
    if (p.status === "closed" || now() >= new Date(p.ends_at).getTime()) return "closed";
    if (now() < new Date(p.starts_at).getTime()) return "scheduled";
    return "open";
  };

  async function load() {
    if (loading) return;
    loading = true;
    try { await loadInner(); } finally { loading = false; }
  }

  async function loadInner() {
    Auth.hideAlert(alertBox);

    const cls = await supabaseClient.from("classrooms")
      .select("id, name, teacher_id").eq("id", classroomId).maybeSingle();
    if (cls.error) { console.error(cls.error); return fail(friendlyError(cls.error)); }
    if (!cls.data) return fail("Classroom not found, or you are not a member of it.");

    const teacher = await supabaseClient.from("profiles").select("full_name").eq("id", cls.data.teacher_id).maybeSingle();

    const pollRes = await supabaseClient.from("polls")
      .select("id, question, description, type, is_anonymous, results_visibility, status, starts_at, ends_at")
      .eq("classroom_id", classroomId);
    if (pollRes.error) { console.error(pollRes.error); return fail(friendlyError(pollRes.error)); }
    polls = pollRes.data;

    votedAt = {};
    if (polls.length) {
      const rec = await supabaseClient.from("vote_receipts").select("poll_id, voted_at")
        .in("poll_id", polls.map((p) => p.id)).eq("student_id", profile.id);
      if (rec.error) { console.error(rec.error); return fail(friendlyError(rec.error)); }
      rec.data.forEach((r) => (votedAt[r.poll_id] = r.voted_at));
    }

    const t = await supabaseClient.rpc("server_now");
    if (!t.error && t.data) clockOffset = new Date(t.data).getTime() - Date.now();

    document.getElementById("class-title").textContent = cls.data.name;
    document.getElementById("class-sub").textContent =
      "Teacher: " + ((teacher.data && teacher.data.full_name) || "Unknown");
    toolbar.hidden = false;
    render();
  }

  function fail(message) {
    pollsEl.replaceChildren();
    toolbar.hidden = true;
    Auth.showAlert(alertBox, "error", message);
  }

  // ---------- Rendering ----------
  function render() {
    const text = searchInput.value.trim().toLowerCase();
    const wanted = filterSelect.value;
    const shown = polls.filter((p) => {
      const phase = phaseOf(p);
      const matchFilter = wanted === "all" || phase === wanted || (wanted === "unvoted" && !votedAt[p.id] && phase !== "closed");
      return matchFilter && (!text || p.question.toLowerCase().includes(text));
    });

    if (!polls.length) {
      pollsEl.replaceChildren(UI.el("div", { class: "empty" }, "No polls yet. Your teacher has not published any polls in this classroom."));
      return tick();
    }
    if (!shown.length) {
      pollsEl.replaceChildren(UI.el("div", { class: "empty" }, "No polls match your search or filter."));
      return tick();
    }

    const groups = [
      ["open", "Open now", shown.filter((p) => phaseOf(p) === "open").sort((a, b) => new Date(a.ends_at) - new Date(b.ends_at))],
      ["scheduled", "Upcoming", shown.filter((p) => phaseOf(p) === "scheduled").sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at))],
      ["closed", "Closed", shown.filter((p) => phaseOf(p) === "closed").sort((a, b) => new Date(b.ends_at) - new Date(a.ends_at))],
    ];
    const out = [];
    groups.forEach(([, title, list]) => {
      if (!list.length) return;
      out.push(UI.el("h2", { class: "section-title" }, title, UI.el("span", { class: "count" }, String(list.length))));
      out.push(UI.el("div", { class: "poll-list" }, list.map(card)));
    });
    pollsEl.replaceChildren(...out);
    tick();
  }

  function card(p) {
    const phase = phaseOf(p);
    const voted = !!votedAt[p.id];
    const label = { open: "Open now", scheduled: "Upcoming", closed: "Closed" }[phase];
    const href = "student-vote.html?id=" + encodeURIComponent(p.id);
    const action = phase === "open" && !voted
      ? UI.el("a", { class: "btn", href }, "Vote now")
      : UI.el("a", { class: "btn btn-outline", href }, voted ? (phase === "open" ? "View / change my vote" : "View my vote") : "View poll");
    const resultsLink = phase === "scheduled" ? null
      : UI.el("a", { class: "btn btn-outline", href: "student-results.html?id=" + encodeURIComponent(p.id) }, "Results");

    return UI.el("article", { class: "card poll-card" + (phase === "open" ? " is-open" : ""), "data-phase": phase, "data-poll": p.id },
      UI.el("div", { class: "card-head" },
        UI.el("h2", {}, p.question),
        UI.el("span", { class: "badge badge-" + phase }, label)),
      p.description ? UI.el("p", { class: "muted" }, p.description) : null,
      UI.el("div", { class: "chips" },
        UI.el("span", { class: "chip-plain" }, p.type === "yes_no" ? "Yes / No" : "Multiple choice"),
        UI.el("span", { class: "chip-plain" }, p.is_anonymous ? "Anonymous" : "Named vote"),
        voted ? UI.el("span", { class: "badge badge-voted" }, "You voted") : null),
      UI.el("p", { class: "meta countdown", "data-countdown": p.id }),
      UI.el("div", { class: "actions" }, action, resultsLink));
  }

  // ---------- Countdown ----------
  function tick() {
    let stageChanged = false;
    document.querySelectorAll(".poll-card").forEach((el) => {
      const p = polls.find((x) => x.id === el.dataset.poll);
      if (!p) return;
      const phase = phaseOf(p);
      if (phase !== el.dataset.phase) stageChanged = true;
      const out = el.querySelector("[data-countdown]");
      if (phase === "open") out.textContent = "Closes in " + UI.formatCountdown(new Date(p.ends_at).getTime() - now());
      else if (phase === "scheduled") out.textContent = "Opens in " + UI.formatCountdown(new Date(p.starts_at).getTime() - now());
      else out.textContent = "Closed " + UI.formatDateTime(p.ends_at);
    });
    if (stageChanged) load();
  }
  setInterval(tick, 1000);

  searchInput.addEventListener("input", render);
  filterSelect.addEventListener("change", render);

  window.shellReady.then((p) => {
    if (!p) return;
    profile = p;
    if (!classroomId || !UUID.test(classroomId)) return fail("No classroom selected. Go back and choose one.");
    load();
  });
})();
