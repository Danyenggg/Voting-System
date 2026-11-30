/**
 * admin-classrooms.js - teacher classroom management (create, edit, codes, students).
 * Every action talks to the real database; RLS makes sure a teacher can only touch
 * their own classrooms even if someone edits this file.
 */
(() => {
  const listEl = document.getElementById("list");
  const alertBox = document.getElementById("alert");
  const formDialog = document.getElementById("form-dialog");
  const form = document.getElementById("classroom-form");
  const formAlert = document.getElementById("form-alert");
  const studentsDialog = document.getElementById("students-dialog");
  let profile = null;
  let editingId = null; // null = creating a new classroom

  const showPageError = (msg) => Auth.showAlert(alertBox, "error", msg);

  // ---------- Load + render ----------
  async function load() {
    Auth.hideAlert(alertBox);
    const { data, error } = await supabaseClient
      .from("classrooms")
      .select("id, name, description, code, is_active, created_at, classroom_members(count)")
      .order("created_at", { ascending: false });
    if (error) {
      console.error("Loading classrooms failed:", error);
      listEl.replaceChildren();
      showPageError(friendlyError(error));
      return;
    }
    render(data);
  }

  function render(rows) {
    if (!rows.length) {
      listEl.replaceChildren(UI.el("div", { class: "empty" },
        "You have no classrooms yet. Tap \"New classroom\" to create your first one."));
      return;
    }
    listEl.replaceChildren(...rows.map(card));
  }

  function card(c) {
    const students = (c.classroom_members && c.classroom_members[0] && c.classroom_members[0].count) || 0;
    const copyBtn = UI.el("button", { class: "btn btn-outline btn-sm", type: "button",
      "aria-label": "Copy join code for " + c.name,
      onclick: async () => {
        const ok = await UI.copyText(c.code);
        UI.toast(ok ? "Code " + c.code + " copied" : "Could not copy. Select the code and copy it manually.", ok ? "success" : "error");
      } }, "Copy");

    return UI.el("article", { class: "card" },
      UI.el("div", { class: "card-head" },
        UI.el("h2", {}, c.name),
        UI.el("span", { class: "badge " + (c.is_active ? "badge-ok" : "badge-off") }, c.is_active ? "Open to join" : "Closed to join")),
      c.description ? UI.el("p", { class: "muted" }, c.description) : null,
      UI.el("div", { class: "code-box" },
        UI.el("div", {}, UI.el("small", {}, "Join code"), UI.el("span", { class: "code" }, c.code)),
        copyBtn),
      UI.el("p", { class: "meta" }, students + (students === 1 ? " student" : " students") + " - created " + UI.formatDate(c.created_at)),
      UI.el("div", { class: "actions" },
        UI.el("a", { class: "btn btn-sm", href: "admin-classroom.html?id=" + encodeURIComponent(c.id) }, "Open polls"),
        UI.el("button", { class: "btn btn-outline btn-sm", type: "button", onclick: () => openStudents(c) }, "Students"),
        UI.el("button", { class: "btn btn-outline btn-sm", type: "button", onclick: () => openForm(c) }, "Edit"),
        UI.el("button", { class: "btn btn-outline btn-sm", type: "button", onclick: () => toggleActive(c) },
          c.is_active ? "Close joining" : "Open joining"),
        UI.el("button", { class: "btn btn-outline btn-sm", type: "button", onclick: () => newCode(c) }, "New code"),
        UI.el("button", { class: "btn btn-outline btn-danger btn-sm", type: "button", onclick: () => remove(c) }, "Delete")));
  }

  // ---------- Create / edit ----------
  function openForm(c) {
    editingId = c ? c.id : null;
    document.getElementById("form-title").textContent = c ? "Edit classroom" : "New classroom";
    document.getElementById("cl-name").value = c ? c.name : "";
    document.getElementById("cl-desc").value = c && c.description ? c.description : "";
    Auth.hideAlert(formAlert);
    formDialog.showModal();
    document.getElementById("cl-name").focus();
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    Auth.hideAlert(formAlert);
    const name = document.getElementById("cl-name").value.trim();
    const description = document.getElementById("cl-desc").value.trim();
    if (name.length < 2) return Auth.showAlert(formAlert, "error", "Enter a classroom name (at least 2 characters).");

    const saveBtn = document.getElementById("form-save");
    saveBtn.disabled = true;
    let result;
    if (editingId) {
      result = await supabaseClient.from("classrooms").update({ name, description: description || null })
        .eq("id", editingId).select("id");
      if (!result.error && (!result.data || !result.data.length)) result.error = { message: "permission denied" };
    } else {
      result = await supabaseClient.from("classrooms")
        .insert({ teacher_id: profile.id, name, description: description || null }).select("id, code").single();
    }
    saveBtn.disabled = false;

    if (result.error) return Auth.showAlert(formAlert, "error", friendlyError(result.error));
    formDialog.close();
    UI.toast(editingId ? "Classroom updated" : "Classroom created. Share its code with your students.");
    load();
  });
  document.getElementById("form-cancel").addEventListener("click", () => formDialog.close());
  document.getElementById("new-btn").addEventListener("click", () => openForm(null));

  // ---------- Actions ----------
  async function toggleActive(c) {
    const { data, error } = await supabaseClient.from("classrooms")
      .update({ is_active: !c.is_active }).eq("id", c.id).select("id");
    if (error || !data.length) return UI.toast(friendlyError(error || { message: "permission denied" }), "error");
    UI.toast(c.is_active ? "Joining is now closed" : "Students can join again");
    load();
  }

  async function newCode(c) {
    const ok = await UI.confirmDialog({
      title: "Generate a new join code?",
      message: "The old code stops working immediately. Students already in the classroom stay in it.",
      confirmText: "Generate new code",
    });
    if (!ok) return;
    const { data, error } = await supabaseClient.rpc("regenerate_classroom_code", { p_classroom_id: c.id });
    if (error) return UI.toast(friendlyError(error), "error");
    UI.toast("New code: " + data);
    load();
  }

  async function remove(c) {
    const ok = await UI.confirmDialog({
      title: "Delete \"" + c.name + "\"?",
      message: "Its students and polls will be removed. This cannot be undone.",
      confirmText: "Delete classroom",
      danger: true,
    });
    if (!ok) return;
    const { data, error } = await supabaseClient.from("classrooms").delete().eq("id", c.id).select("id");
    if (error && /POLL_HAS_VOTES/.test(error.message)) {
      return UI.toast("This classroom has polls with recorded votes, so it cannot be deleted. Close joining instead.", "error");
    }
    if (error || !data.length) return UI.toast(friendlyError(error || { message: "permission denied" }), "error");
    UI.toast("Classroom deleted");
    load();
  }

  // ---------- Students ----------
  async function openStudents(c) {
    document.getElementById("students-title").textContent = c.name + " - students";
    const body = document.getElementById("students-body");
    body.replaceChildren(UI.el("p", { class: "muted" }, "Loading students..."));
    studentsDialog.showModal();
    await loadStudents(c, body);
  }

  async function loadStudents(c, body) {
    const { data, error } = await supabaseClient.from("classroom_members")
      .select("student_id, joined_at, profiles!student_id(full_name, email)")
      .eq("classroom_id", c.id).order("joined_at");
    if (error) {
      console.error("Loading students failed:", error);
      return body.replaceChildren(UI.el("div", { class: "alert alert-error" }, friendlyError(error)));
    }
    if (!data.length) {
      return body.replaceChildren(UI.el("p", { class: "muted" }, "No students yet. Share the code " + c.code + " to invite them."));
    }
    body.replaceChildren(UI.el("ul", { class: "list" }, data.map((m) =>
      UI.el("li", {},
        UI.el("div", {},
          UI.el("div", { class: "who-name" }, (m.profiles && m.profiles.full_name) || "Unknown student"),
          UI.el("div", { class: "muted" }, ((m.profiles && m.profiles.email) || "") + " - joined " + UI.formatDate(m.joined_at))),
        UI.el("button", { class: "btn btn-outline btn-danger btn-sm", type: "button",
          onclick: () => removeStudent(c, m, body) }, "Remove")))));
  }

  async function removeStudent(c, m, body) {
    const name = (m.profiles && m.profiles.full_name) || "this student";
    const ok = await UI.confirmDialog({
      title: "Remove " + name + "?",
      message: "They lose access to this classroom's polls. Votes they already cast are kept. They can rejoin with the code.",
      confirmText: "Remove student",
      danger: true,
    });
    if (!ok) return;
    const { data, error } = await supabaseClient.from("classroom_members").delete()
      .eq("classroom_id", c.id).eq("student_id", m.student_id).select("student_id");
    if (error || !data.length) return UI.toast(friendlyError(error || { message: "permission denied" }), "error");
    UI.toast(name + " removed");
    await loadStudents(c, body);
    load();
  }
  document.getElementById("students-close").addEventListener("click", () => studentsDialog.close());

  // ---------- Start once the server has confirmed this is a teacher ----------
  window.shellReady.then((p) => {
    if (!p) return;
    profile = p;
    load();
  });
})();
