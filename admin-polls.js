/**
 * admin-polls.js - every poll in the teacher's classrooms, with search and filters.
 */
(() => {
  const listEl = document.getElementById("list");
  const alertBox = document.getElementById("alert");
  const search = document.getElementById("search");
  const fClass = document.getElementById("f-class");
  const fStatus = document.getElementById("f-status");
  const countEl = document.getElementById("count");

  let offset = 0, polls = [], classrooms = [], optionsByPoll = {}, countsByOption = {}, votersByPoll = {}, membersByClass = {};

  async function load() {
    const [cls, mem, pol] = await Promise.all([
      supabaseClient.from("classrooms").select("id, name").order("name"),
      supabaseClient.from("classroom_members").select("classroom_id"),
      supabaseClient.from("polls")
        .select("id, classroom_id, question, type, is_anonymous, results_visibility, status, starts_at, ends_at, created_at")
        .order("created_at", { ascending: false }).limit(200),
    ]);
    const err = cls.error || mem.error || pol.error;
    if (err) { console.error(err); return Auth.showAlert(alertBox, "error", friendlyError(err)); }
    classrooms = cls.data; polls = pol.data;
    membersByClass = {};
    mem.data.forEach((m) => (membersByClass[m.classroom_id] = (membersByClass[m.classroom_id] || 0) + 1));

    optionsByPoll = {}; countsByOption = {}; votersByPoll = {};
    if (polls.length) {
      const ids = polls.map((p) => p.id);
      const [opts, counts, rec] = await Promise.all([
        supabaseClient.from("poll_options").select("id, poll_id").in("poll_id", ids),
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
    fClass.replaceChildren(UI.el("option", { value: "all" }, "All classrooms"),
      ...classrooms.map((c) => UI.el("option", { value: c.id }, c.name)));
    render();
  }

  const votesOf = (p) => (optionsByPoll[p.id] || []).reduce((s, o) => s + (countsByOption[o.id] || 0), 0);
  // Anonymous polls: the teacher cannot see who voted, so voters = votes (one vote per student).
  const votersOf = (p) => (p.is_anonymous ? votesOf(p) : votersByPoll[p.id] || 0);
  const className = (id) => (classrooms.find((c) => c.id === id) || {}).name || "Classroom";

  function render() {
    const text = search.value.trim().toLowerCase();
    const shown = polls.filter((p) =>
      (!text || p.question.toLowerCase().includes(text)) &&
      (fClass.value === "all" || p.classroom_id === fClass.value) &&
      (fStatus.value === "all" || Common.phaseOf(p, Date.now() + offset) === fStatus.value));

    countEl.textContent = polls.length ? shown.length + " of " + polls.length + " polls" : "";
    if (!polls.length) {
      listEl.replaceChildren(UI.el("div", { class: "empty" }, "No polls yet. Open a classroom to create your first poll."));
      return;
    }
    if (!shown.length) {
      listEl.replaceChildren(UI.el("div", { class: "empty" }, "No polls match your search or filters."));
      return;
    }
    listEl.replaceChildren(...shown.map((p) => {
      const ph = Common.phaseOf(p, Date.now() + offset);
      const voters = votersOf(p), members = membersByClass[p.classroom_id] || 0;
      return UI.el("article", { class: "card poll-card", "data-phase": ph },
        UI.el("div", { class: "card-head" },
          UI.el("h2", {}, p.question),
          UI.el("span", { class: "badge badge-" + ph }, Common.PHASE_LABEL[ph])),
        UI.el("div", { class: "chips" },
          UI.el("span", { class: "chip-plain" }, className(p.classroom_id)),
          UI.el("span", { class: "chip-plain" }, p.type === "yes_no" ? "Yes / No" : "Multiple choice"),
          UI.el("span", { class: "chip-plain" }, p.is_anonymous ? "Anonymous" : "Named votes")),
        UI.el("p", { class: "meta" }, UI.formatDateTime(p.starts_at) + "  -  " + UI.formatDateTime(p.ends_at)),
        ph === "draft" ? null : UI.el("p", { class: "meta" }, votesOf(p) + " votes - " + voters + " of " + members + " students voted (" + Common.pct(voters, members) + "%)"),
        UI.el("div", { class: "actions" },
          ph === "draft" ? null : UI.el("a", { class: "btn btn-sm", href: "admin-results.html?id=" + encodeURIComponent(p.id) }, "Results"),
          UI.el("a", { class: "btn btn-outline btn-sm", href: "admin-classroom.html?id=" + encodeURIComponent(p.classroom_id) },
            ph === "draft" ? "Edit in classroom" : "Open classroom")));
    }));
  }
  [search, fClass, fStatus].forEach((el) => el.addEventListener(el === search ? "input" : "change", render));
  setInterval(render, 30000);   // stages change with the clock

  window.shellReady.then((p) => { if (p) load(); });
})();
