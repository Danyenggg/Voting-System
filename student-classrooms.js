/**
 * student-classrooms.js - join a classroom by code and list the ones you belong to.
 * Joining goes through the join_classroom() database function, which checks that the
 * code is valid and that the classroom is open. Students cannot insert members directly.
 */
(() => {
  const listEl = document.getElementById("list");
  const alertBox = document.getElementById("alert");
  const form = document.getElementById("join-form");
  const codeInput = document.getElementById("code");
  const joinBtn = document.getElementById("join-btn");

  async function load() {
    const { data, error } = await supabaseClient
      .from("classroom_members")
      // "profiles!teacher_id" tells Supabase to follow the teacher link (classrooms.teacher_id),
      // not the student-membership link, which would be ambiguous.
      .select("joined_at, classrooms(id, name, description, is_active, teacher:profiles!teacher_id(full_name))")
      .order("joined_at", { ascending: false });
    if (error) {
      console.error("Loading classrooms failed:", error);
      listEl.replaceChildren();
      return Auth.showAlert(alertBox, "error", friendlyError(error));
    }
    render(data.filter((row) => row.classrooms));
  }

  function render(rows) {
    if (!rows.length) {
      listEl.replaceChildren(UI.el("div", { class: "empty" },
        "You have not joined a classroom yet. Enter the code from your teacher above."));
      return;
    }
    listEl.replaceChildren(...rows.map((row) => {
      const c = row.classrooms;
      return UI.el("article", { class: "card" },
        UI.el("div", { class: "card-head" }, UI.el("h2", {}, c.name)),
        c.description ? UI.el("p", { class: "muted" }, c.description) : null,
        UI.el("p", { class: "meta" },
          "Teacher: " + ((c.teacher && c.teacher.full_name) || "Unknown")),
        UI.el("p", { class: "meta" }, "Joined " + UI.formatDate(row.joined_at)),
        UI.el("div", { class: "actions" },
          UI.el("a", { class: "btn btn-sm", href: "student-classroom.html?id=" + encodeURIComponent(c.id) }, "Open polls")));
    }));
  }

  // Keep the code box tidy: letters/numbers only, upper case
  codeInput.addEventListener("input", () => {
    codeInput.value = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    Auth.hideAlert(alertBox);
    const code = codeInput.value.trim();
    if (code.length !== 6) return Auth.showAlert(alertBox, "error", "A classroom code has 6 characters.");

    joinBtn.disabled = true;
    joinBtn.textContent = "Joining...";
    const { data, error } = await supabaseClient.rpc("join_classroom", { p_code: code });
    joinBtn.disabled = false;
    joinBtn.textContent = "Join";

    if (error) return Auth.showAlert(alertBox, "error", friendlyError(error));
    codeInput.value = "";
    if (data.already_member) Auth.showAlert(alertBox, "info", "You are already in " + data.name + ".");
    else UI.toast("You joined " + data.name);
    load();
  });

  window.shellReady.then((p) => { if (p) load(); });
})();
