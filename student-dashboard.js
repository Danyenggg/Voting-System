/**
 * student-dashboard.js - a student's overview. The database only returns classrooms the
 * student joined and polls the teacher has activated (Row Level Security).
 */
(() => {
  const alertBox = document.getElementById("alert");
  let profile = null, offset = 0, loading = false, timer = null;
  let classrooms = [], polls = [], voted = {}, countByClass = {};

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
    const mem = await supabaseClient.from("classroom_members").select("classroom_id, joined_at").order("joined_at", { ascending: false });
    if (mem.error) { console.error(mem.error); return Auth.showAlert(alertBox, "error", friendlyError(mem.error)); }

    classrooms = []; polls = []; voted = {}; countByClass = {};
    if (mem.data.length) {
      const ids = mem.data.map((m) => m.classroom_id);
      const [cls, pol, rec] = await Promise.all([
        supabaseClient.from("classrooms").select("id, name, teacher_id").in("id", ids),
        supabaseClient.from("polls").select("id, classroom_id, question, is_anonymous, starts_at, ends_at, status")
          .in("classroom_id", ids).order("ends_at", { ascending: false }).limit(200),
        supabaseClient.from("vote_receipts").select("poll_id, voted_at").eq("student_id", profile.id).order("voted_at", { ascending: false }),
      ]);
      const err = cls.error || pol.error || rec.error;
      if (err) { console.error(err); return Auth.showAlert(alertBox, "error", friendlyError(err)); }
      classrooms = cls.data;
      polls = pol.data;
      rec.data.forEach((r) => (voted[r.poll_id] = r.voted_at));
      polls.forEach((p) => (countByClass[p.classroom_id] = (countByClass[p.classroom_id] || 0) + 1));
    }
    offset = await Common.serverOffset();
    paint();
  }

  const className = (id) => (classrooms.find((c) => c.id === id) || {}).name || "Classroom";

  function paint() {
    const phases = polls.map(phase);
    const open = polls.filter((p, i) => phases[i] === "open");
    const upcoming = phases.filter((x) => x === "scheduled").length;
    const closed = phases.filter((x) => x === "closed").length;
    const toVote = open.filter((p) => !voted[p.id]);

    set("s-classrooms", String(classrooms.length));
    set("s-available", String(open.length + upcoming));
    set("s-active", String(open.length));
    set("s-active-sub", toVote.length ? toVote.length + " not voted yet" : "open right now");
    set("s-completed", String(closed));
    set("s-voted", String(Object.keys(voted).length));

    // Active voting sessions (easy to spot, with a direct Vote button)
    const active = document.getElementById("active");
    active.replaceChildren(...(open.length
      ? open.sort((a, b) => new Date(a.ends_at) - new Date(b.ends_at)).map((p) =>
        UI.el("li", {},
          UI.el("div", {},
            UI.el("div", { class: "q" }, p.question),
            UI.el("div", { class: "sub muted" }, className(p.classroom_id) + " - closes " + UI.formatDateTime(p.ends_at))),
          UI.el("div", { class: "actions", style: "margin:0;align-items:center" },
            voted[p.id] ? UI.el("span", { class: "badge badge-voted" }, "You voted") : UI.el("span", { class: "badge badge-open" }, "Open now"),
            UI.el("a", { class: voted[p.id] ? "btn btn-outline btn-sm" : "btn btn-sm", href: "student-vote.html?id=" + encodeURIComponent(p.id) },
              voted[p.id] ? "View / change" : "Vote now"))))
      : [UI.el("li", {}, UI.el("span", { class: "muted" }, classrooms.length
          ? "No polls are open right now."
          : "Join a classroom with a code from your teacher to see its polls."))]));

    // Classrooms
    const cl = document.getElementById("classrooms");
    cl.replaceChildren(...(classrooms.length
      ? classrooms.map((c) => UI.el("li", {},
          UI.el("div", {}, UI.el("div", { class: "q" }, c.name),
            UI.el("div", { class: "sub muted" }, (countByClass[c.id] || 0) + (countByClass[c.id] === 1 ? " poll" : " polls"))),
          UI.el("a", { class: "btn btn-outline btn-sm", href: "student-classroom.html?id=" + encodeURIComponent(c.id) }, "Open")))
      : [UI.el("li", {}, UI.el("span", { class: "muted" }, "You have not joined a classroom yet."))]));

    // Recent history (last 5 votes)
    const hist = document.getElementById("history");
    const recent = Object.entries(voted).sort((a, b) => new Date(b[1]) - new Date(a[1])).slice(0, 5);
    hist.replaceChildren(...(recent.length
      ? recent.map(([pollId, at]) => {
          const p = polls.find((x) => x.id === pollId);
          return UI.el("li", {},
            UI.el("div", {}, UI.el("div", { class: "q" }, p ? p.question : "Poll"),
              UI.el("div", { class: "sub muted" }, (p ? className(p.classroom_id) + " - " : "") + "voted " + UI.formatDateTime(at))),
            UI.el("a", { class: "btn btn-outline btn-sm", href: "student-results.html?id=" + encodeURIComponent(pollId) }, "Results"));
        })
      : [UI.el("li", {}, UI.el("span", { class: "muted" }, "You have not voted yet."))]));
  }

  function scheduleRefresh() { clearTimeout(timer); timer = setTimeout(load, 500); }
  function subscribe() {
    supabaseClient.channel("student-dashboard")
      .on("postgres_changes", { event: "*", schema: "public", table: "polls" }, scheduleRefresh)
      .subscribe();
  }
  setInterval(() => { if (!document.hidden) load(); }, 30000);   // polls open/close by the clock

  window.shellReady.then((p) => {
    if (!p) return;
    profile = p;
    document.getElementById("welcome").textContent = "Welcome, " + p.full_name + ". Active polls are shown first.";
    load();
    subscribe();
  });
})();
