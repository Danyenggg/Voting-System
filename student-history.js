/**
 * student-history.js - the polls this student has voted in.
 * For NAMED polls the student's own choice is shown. For anonymous polls it is not stored
 * against the student, so it cannot be shown to anyone - including the student.
 */
(() => {
  const listEl = document.getElementById("list");
  const alertBox = document.getElementById("alert");
  const search = document.getElementById("search");
  const fClass = document.getElementById("f-class");
  const fStatus = document.getElementById("f-status");

  let profile = null, offset = 0, rows = [], classrooms = [];

  async function load() {
    const rec = await supabaseClient.from("vote_receipts").select("poll_id, voted_at")
      .eq("student_id", profile.id).order("voted_at", { ascending: false });
    if (rec.error) { console.error(rec.error); return Auth.showAlert(alertBox, "error", friendlyError(rec.error)); }
    if (!rec.data.length) { rows = []; return render(); }

    const ids = rec.data.map((r) => r.poll_id);
    const [pol, mine] = await Promise.all([
      supabaseClient.from("polls").select("id, classroom_id, question, is_anonymous, status, starts_at, ends_at").in("id", ids),
      supabaseClient.from("votes").select("poll_id, option_id").eq("student_id", profile.id).in("poll_id", ids),
    ]);
    const err = pol.error || mine.error;
    if (err) { console.error(err); return Auth.showAlert(alertBox, "error", friendlyError(err)); }

    const optIds = mine.data.map((v) => v.option_id);
    const opts = optIds.length
      ? await supabaseClient.from("poll_options").select("id, label").in("id", optIds)
      : { data: [], error: null };
    if (opts.error) { console.error(opts.error); return Auth.showAlert(alertBox, "error", friendlyError(opts.error)); }

    const clsRes = await supabaseClient.from("classrooms").select("id, name").in("id", [...new Set(pol.data.map((p) => p.classroom_id))]);
    classrooms = clsRes.data || [];
    offset = await Common.serverOffset();

    const choice = {};
    mine.data.forEach((v) => (choice[v.poll_id] = (opts.data.find((o) => o.id === v.option_id) || {}).label));
    rows = rec.data.map((r) => ({ ...r, poll: pol.data.find((p) => p.id === r.poll_id), choice: choice[r.poll_id] }))
      .filter((r) => r.poll);

    fClass.replaceChildren(UI.el("option", { value: "all" }, "All classrooms"),
      ...classrooms.map((c) => UI.el("option", { value: c.id }, c.name)));
    render();
  }

  function render() {
    const text = search.value.trim().toLowerCase();
    const shown = rows.filter((r) => {
      const ph = Common.phaseOf(r.poll, Date.now() + offset);
      return (!text || r.poll.question.toLowerCase().includes(text)) &&
        (fClass.value === "all" || r.poll.classroom_id === fClass.value) &&
        (fStatus.value === "all" || ph === fStatus.value);
    });
    if (!rows.length) {
      listEl.replaceChildren(UI.el("div", { class: "empty" }, "You have not voted in any poll yet."));
      return;
    }
    if (!shown.length) {
      listEl.replaceChildren(UI.el("div", { class: "empty" }, "No votes match your search or filters."));
      return;
    }
    listEl.replaceChildren(...shown.map((r) => {
      const ph = Common.phaseOf(r.poll, Date.now() + offset);
      const cls = (classrooms.find((c) => c.id === r.poll.classroom_id) || {}).name || "Classroom";
      return UI.el("article", { class: "card poll-card", "data-phase": ph },
        UI.el("div", { class: "card-head" },
          UI.el("h2", {}, r.poll.question),
          UI.el("span", { class: "badge badge-" + ph }, Common.PHASE_LABEL[ph])),
        UI.el("p", { class: "meta" }, cls + " - voted " + UI.formatDateTime(r.voted_at)),
        UI.el("p", {}, r.poll.is_anonymous
          ? UI.el("span", { class: "muted" }, "Anonymous poll: your answer is not stored against your name.")
          : UI.el("span", {}, "You voted for ", UI.el("strong", {}, r.choice || "(answer removed)"))),
        UI.el("div", { class: "actions" },
          UI.el("a", { class: "btn btn-outline btn-sm", href: "student-results.html?id=" + encodeURIComponent(r.poll_id) }, "Results"),
          ph === "open" && !r.poll.is_anonymous
            ? UI.el("a", { class: "btn btn-sm", href: "student-vote.html?id=" + encodeURIComponent(r.poll_id) }, "Change my vote") : null));
    }));
  }
  [search, fClass, fStatus].forEach((el) => el.addEventListener(el === search ? "input" : "change", render));

  window.shellReady.then((p) => { if (p) { profile = p; load(); } });
})();
