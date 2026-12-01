/**
 * admin-students.js - the teacher's students across all classrooms.
 * Removing a student is a normal database DELETE on classroom_members; Row Level Security only
 * allows it for classrooms this teacher owns, and the removal is written to the audit log.
 */
(() => {
  const listEl = document.getElementById("list");
  const alertBox = document.getElementById("alert");
  const search = document.getElementById("search");
  const fClass = document.getElementById("f-class");
  const countEl = document.getElementById("count");

  let classrooms = [], students = [];   // students: [{id, name, email, classes:[{id,name,joined_at}], votes}]

  async function load() {
    Auth.hideAlert(alertBox);
    const [cls, mem, rec] = await Promise.all([
      supabaseClient.from("classrooms").select("id, name").order("name"),
      supabaseClient.from("classroom_members").select("classroom_id, student_id, joined_at, profiles!student_id(full_name, email)"),
      supabaseClient.from("vote_receipts").select("student_id"),
    ]);
    const err = cls.error || mem.error || rec.error;
    if (err) { console.error(err); return Auth.showAlert(alertBox, "error", friendlyError(err)); }
    classrooms = cls.data;

    const votes = {};
    rec.data.forEach((r) => (votes[r.student_id] = (votes[r.student_id] || 0) + 1));
    const byStudent = {};
    mem.data.forEach((m) => {
      const s = byStudent[m.student_id] = byStudent[m.student_id] || {
        id: m.student_id, name: (m.profiles && m.profiles.full_name) || "Unknown student",
        email: (m.profiles && m.profiles.email) || "", classes: [], votes: votes[m.student_id] || 0,
      };
      const c = classrooms.find((x) => x.id === m.classroom_id);
      s.classes.push({ id: m.classroom_id, name: c ? c.name : "Classroom", joined_at: m.joined_at });
    });
    students = Object.values(byStudent).sort((a, b) => a.name.localeCompare(b.name));

    fClass.replaceChildren(UI.el("option", { value: "all" }, "All classrooms"),
      ...classrooms.map((c) => UI.el("option", { value: c.id }, c.name)));
    render();
  }

  function render() {
    const text = search.value.trim().toLowerCase();
    const shown = students.filter((s) =>
      (!text || s.name.toLowerCase().includes(text) || s.email.toLowerCase().includes(text)) &&
      (fClass.value === "all" || s.classes.some((c) => c.id === fClass.value)));

    countEl.textContent = students.length ? shown.length + " of " + students.length + " students" : "";
    if (!students.length) {
      listEl.replaceChildren(UI.el("div", { class: "empty" }, "No students yet. Share a classroom code so students can join."));
      return;
    }
    if (!shown.length) {
      listEl.replaceChildren(UI.el("div", { class: "empty" }, "No students match your search or filter."));
      return;
    }
    listEl.replaceChildren(...shown.map((s) =>
      UI.el("article", { class: "card" },
        UI.el("div", { class: "person-name" }, s.name),
        UI.el("p", { class: "muted", style: "margin:0 0 .6rem;overflow-wrap:anywhere" }, s.email),
        UI.el("div", { class: "chips" }, s.classes.map((c) =>
          UI.el("span", { class: "chip-btn" }, c.name,
            UI.el("button", { type: "button", "aria-label": "Remove " + s.name + " from " + c.name, title: "Remove from " + c.name,
              onclick: () => remove(s, c) }, "\u00d7")))),
        UI.el("p", { class: "meta" }, "Votes cast: " + s.votes))));
  }

  async function remove(s, c) {
    const ok = await UI.confirmDialog({
      title: "Remove " + s.name + "?",
      message: "They lose access to " + c.name + " and its polls. Votes they already cast are kept, and they can rejoin with the classroom code.",
      confirmText: "Remove student",
      danger: true,
    });
    if (!ok) return;
    const { data, error } = await supabaseClient.from("classroom_members").delete()
      .eq("classroom_id", c.id).eq("student_id", s.id).select("student_id");
    if (error || !data.length) {
      console.error(error);
      return UI.toast(friendlyError(error || { message: "permission denied" }), "error");
    }
    UI.toast(s.name + " removed from " + c.name);
    load();
  }
  [search, fClass].forEach((el) => el.addEventListener(el === search ? "input" : "change", render));

  window.shellReady.then((p) => { if (p) load(); });
})();
