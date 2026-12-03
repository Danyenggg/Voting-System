/**
 * admin-classroom.js - a teacher's view of ONE classroom: create, schedule, activate,
 * close and delete polls. Every action is a real database call. The database rules
 * (ownership, lifecycle, "no edits after votes") are enforced by RLS, triggers and
 * SQL functions - this file only provides the screen.
 */
(() => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const classroomId = new URLSearchParams(window.location.search).get("id");

  const pollsEl = document.getElementById("polls");
  const alertBox = document.getElementById("alert");
  const toolbar = document.getElementById("toolbar");
  const searchInput = document.getElementById("search");
  const filterSelect = document.getElementById("filter");
  const newPollBtn = document.getElementById("new-poll");

  const dialog = document.getElementById("poll-dialog");
  const form = document.getElementById("poll-form");
  const formAlert = document.getElementById("poll-alert");
  const formNote = document.getElementById("poll-note");
  const optRows = document.getElementById("opt-rows");

  const VISIBILITY_LABEL = {
    during_voting: "Live results for students",
    after_voting: "Results after students vote",
    after_close: "Results after poll closes",
  };
  const PHASE_LABEL = { draft: "Draft", scheduled: "Scheduled", open: "Open", closed: "Closed" };

  let profile = null;
  let classroom = null;
  let memberCount = 0;
  let polls = [];
  let optionsByPoll = {};   // poll_id -> [{id,label,position}]
  let countsByOption = {};  // option_id -> vote_count
  let votersByPoll = {};    // poll_id -> number of students who voted
  let clockOffset = 0;      // server time minus this device's time (ms)
  let editing = null;       // poll being edited, or null when creating

  const now = () => Date.now() + clockOffset;

  /** Which stage a poll is in. Display only - the database decides who may vote. */
  function phaseOf(p) {
    if (p.status === "draft") return "draft";
    if (p.status === "closed" || now() >= new Date(p.ends_at).getTime()) return "closed";
    if (now() < new Date(p.starts_at).getTime()) return "scheduled";
    return "open";
  }

  const totalVotes = (p) => (optionsByPoll[p.id] || []).reduce((sum, o) => sum + (countsByOption[o.id] || 0), 0);
  // In anonymous polls the database does not tell the teacher WHO voted, so voters = votes (one vote each).
  const votersOf = (p) => (p.is_anonymous ? totalVotes(p) : votersByPoll[p.id] || 0);

  // =====================================================================
  // Loading
  // =====================================================================
  let loading = false;
  async function load() {
    if (loading) return;
    loading = true;
    try { await loadInner(); } finally { loading = false; }
  }

  async function loadInner() {
    Auth.hideAlert(alertBox);

    const clsRes = await supabaseClient.from("classrooms")
      .select("id, name, code, is_active").eq("id", classroomId).maybeSingle();
    if (clsRes.error) { console.error(clsRes.error); return fail(friendlyError(clsRes.error)); }
    if (!clsRes.data) return fail("Classroom not found, or it does not belong to you.");
    classroom = clsRes.data;

    const memRes = await supabaseClient.from("classroom_members")
      .select("student_id", { count: "exact", head: true }).eq("classroom_id", classroomId);
    memberCount = memRes.count || 0;

    const pollRes = await supabaseClient.from("polls")
      .select("id, question, description, type, is_anonymous, results_visibility, status, starts_at, ends_at, closed_at, created_at")
      .eq("classroom_id", classroomId).order("created_at", { ascending: false });
    if (pollRes.error) { console.error(pollRes.error); return fail(friendlyError(pollRes.error)); }
    polls = pollRes.data;

    optionsByPoll = {}; countsByOption = {}; votersByPoll = {};
    if (polls.length) {
      const ids = polls.map((p) => p.id);
      const [opts, counts, receipts] = await Promise.all([
        supabaseClient.from("poll_options").select("id, poll_id, label, position").in("poll_id", ids).order("position"),
        supabaseClient.from("poll_vote_counts").select("option_id, vote_count").in("poll_id", ids),
        supabaseClient.from("vote_receipts").select("poll_id").in("poll_id", ids),
      ]);
      const firstError = opts.error || counts.error || receipts.error;
      if (firstError) { console.error(firstError); return fail(friendlyError(firstError)); }
      opts.data.forEach((o) => (optionsByPoll[o.poll_id] = optionsByPoll[o.poll_id] || []).push(o));
      counts.data.forEach((c) => (countsByOption[c.option_id] = c.vote_count));
      receipts.data.forEach((r) => (votersByPoll[r.poll_id] = (votersByPoll[r.poll_id] || 0) + 1));
    }

    // Use the SERVER's clock for countdowns so a wrong phone clock cannot mislead
    const t = await supabaseClient.rpc("server_now");
    if (!t.error && t.data) clockOffset = new Date(t.data).getTime() - Date.now();

    document.getElementById("class-title").textContent = classroom.name;
    document.getElementById("class-sub").textContent =
      "Join code " + classroom.code + " - " + memberCount + (memberCount === 1 ? " student" : " students");
    newPollBtn.disabled = false;
    toolbar.hidden = false;
    render();
  }

  function fail(message) {
    pollsEl.replaceChildren();
    toolbar.hidden = true;
    newPollBtn.disabled = true;
    Auth.showAlert(alertBox, "error", message);
  }

  // =====================================================================
  // Rendering (search + status filter are applied here)
  // =====================================================================
  function render() {
    const text = searchInput.value.trim().toLowerCase();
    const wanted = filterSelect.value;
    const shown = polls.filter((p) =>
      (wanted === "all" || phaseOf(p) === wanted) && (!text || p.question.toLowerCase().includes(text)));

    if (!polls.length) {
      pollsEl.replaceChildren(UI.el("div", { class: "empty" }, "No polls yet. Tap \"New poll\" to create the first one."));
    } else if (!shown.length) {
      pollsEl.replaceChildren(UI.el("div", { class: "empty" }, "No polls match your search or filter."));
    } else {
      pollsEl.replaceChildren(...shown.map(card));
    }
    tick();
  }

  function card(p) {
    const phase = phaseOf(p);
    const total = totalVotes(p);
    const voters = votersOf(p);
    const opts = optionsByPoll[p.id] || [];

    const actions = [];
    if (phase !== "draft") {
      actions.push(UI.el("a", { class: "btn btn-sm", href: "admin-results.html?id=" + encodeURIComponent(p.id) }, "Results"));
    }
    if (phase === "draft") {
      actions.push(btn("Edit", "btn-outline", () => openForm(p)));
      actions.push(btn("Activate", "", () => activate(p)));
    } else if (phase === "scheduled" || phase === "open") {
      actions.push(btn("Edit", "btn-outline", () => openForm(p)));
      actions.push(btn("Close now", "btn-outline", () => closeNow(p)));
    }
    if (total === 0 && voters === 0) actions.push(btn("Delete", "btn-outline btn-danger", () => remove(p)));

    return UI.el("article", { class: "card poll-card", "data-phase": phase, "data-poll": p.id },
      UI.el("div", { class: "card-head" },
        UI.el("h2", {}, p.question),
        UI.el("span", { class: "badge badge-" + phase }, PHASE_LABEL[phase])),
      p.description ? UI.el("p", { class: "muted" }, p.description) : null,
      UI.el("div", { class: "chips" },
        UI.el("span", { class: "chip-plain" }, p.type === "yes_no" ? "Yes / No" : "Multiple choice"),
        UI.el("span", { class: "chip-plain" }, p.is_anonymous ? "Anonymous" : "Named votes"),
        UI.el("span", { class: "chip-plain" }, VISIBILITY_LABEL[p.results_visibility])),
      UI.el("p", { class: "meta" }, "Opens " + UI.formatDateTime(p.starts_at) + "  -  Closes " + UI.formatDateTime(p.ends_at)),
      UI.el("p", { class: "meta countdown", "data-countdown": p.id }),
      phase === "draft" ? null : UI.el("p", { class: "meta" },
        total + (total === 1 ? " vote" : " votes") + " - " + voters + " of " + memberCount + " students voted"),
      phase === "draft" ? null : UI.el("ul", { class: "opt-counts" }, opts.map((o) =>
        UI.el("li", {}, UI.el("span", {}, o.label), UI.el("strong", {}, String(countsByOption[o.id] || 0))))),
      phase === "draft" ? UI.el("ul", { class: "opt-counts" }, opts.map((o) => UI.el("li", {}, UI.el("span", {}, o.label)))) : null,
      actions.length ? UI.el("div", { class: "actions" }, actions) : null);
  }

  function btn(label, extraClass, onclick) {
    return UI.el("button", { class: "btn btn-sm " + extraClass, type: "button", onclick }, label);
  }

  // =====================================================================
  // Countdown (ticks every second; re-renders when a poll changes stage)
  // =====================================================================
  function tick() {
    let stageChanged = false;
    document.querySelectorAll(".poll-card").forEach((cardEl) => {
      const p = polls.find((x) => x.id === cardEl.dataset.poll);
      if (!p) return;
      const phase = phaseOf(p);
      if (phase !== cardEl.dataset.phase) stageChanged = true;
      const out = cardEl.querySelector("[data-countdown]");
      if (!out) return;
      if (phase === "open") out.textContent = "Closes in " + UI.formatCountdown(new Date(p.ends_at).getTime() - now());
      else if (phase === "scheduled") out.textContent = "Opens in " + UI.formatCountdown(new Date(p.starts_at).getTime() - now());
      else if (phase === "closed") out.textContent = "Voting has ended";
      else out.textContent = "Not published yet - students cannot see this poll";
    });
    if (stageChanged) load();   // a poll just opened or closed: refresh from the database
  }
  setInterval(tick, 1000);

  searchInput.addEventListener("input", render);
  filterSelect.addEventListener("change", render);

  // =====================================================================
  // Create / edit form
  // =====================================================================
  const selectedType = () => form.querySelector('input[name="ptype"]:checked').value;

  function addOptionRow(value = "") {
    if (optRows.children.length >= 10) return UI.toast("A poll can have at most 10 options.", "error");
    const input = UI.el("input", { class: "input", maxlength: "200", "aria-label": "Answer option", value });
    const removeBtn = UI.el("button", { class: "btn btn-outline btn-sm btn-danger", type: "button",
      onclick: () => { if (optRows.children.length > 2) { row.remove(); } else UI.toast("A poll needs at least 2 options.", "error"); } }, "Remove");
    const row = UI.el("div", { class: "opt-row" }, input, removeBtn);
    optRows.append(row);
  }

  function syncTypeUI() {
    document.getElementById("options-field").hidden = selectedType() !== "multiple";
  }
  form.querySelectorAll('input[name="ptype"]').forEach((r) => r.addEventListener("change", syncTypeUI));
  document.getElementById("add-option").addEventListener("click", () => addOptionRow());

  function openForm(p) {
    editing = p || null;
    Auth.hideAlert(formAlert);
    document.getElementById("poll-title").textContent = p ? "Edit poll" : "New poll";

    const startDefault = p ? new Date(p.starts_at) : new Date();
    const endDefault = p ? new Date(p.ends_at) : new Date(Date.now() + 60 * 60 * 1000);
    document.getElementById("p-question").value = p ? p.question : "";
    document.getElementById("p-desc").value = p && p.description ? p.description : "";
    document.getElementById("p-start").value = UI.toLocalInput(startDefault);
    document.getElementById("p-end").value = UI.toLocalInput(endDefault);
    document.getElementById("p-visibility").value = p ? p.results_visibility : "after_close";
    document.getElementById("p-anon").checked = p ? p.is_anonymous : false;
    form.querySelector('input[name="ptype"][value="' + (p ? p.type : "multiple") + '"]').checked = true;

    optRows.replaceChildren();
    const existing = p ? (optionsByPoll[p.id] || []).map((o) => o.label) : ["", ""];
    (existing.length ? existing : ["", ""]).forEach((label) => addOptionRow(label));

    // What may still change? (The database enforces this too.)
    const isDraft = !p || p.status === "draft";
    const hasVotes = p ? votersOf(p) > 0 : false;
    document.getElementById("type-group").disabled = !!p;
    document.getElementById("options-field").querySelectorAll("input,button").forEach((el) => (el.disabled = !isDraft));
    document.getElementById("p-question").disabled = !!p && (!isDraft && hasVotes);
    document.getElementById("p-anon").disabled = !!p && (!isDraft && hasVotes);
    document.getElementById("p-start").disabled = !!p && (!isDraft && hasVotes);

    if (p && !isDraft) {
      formNote.textContent = hasVotes
        ? "Votes have been cast, so the question, answers, anonymity and start time are locked. You can still change the description, results setting and end time."
        : "This poll is activated, so its answers and type are locked. Other details can still change until the first vote.";
      formNote.hidden = false;
    } else {
      formNote.hidden = true;
    }
    syncTypeUI();
    dialog.showModal();
    document.getElementById("p-question").focus();
  }

  /** The date inputs only show minutes. If the person did not touch one, send the exact original value. */
  function keepIfUnchanged(inputId, chosenDate, originalIso) {
    if (originalIso && document.getElementById(inputId).value === UI.toLocalInput(new Date(originalIso))) return originalIso;
    return chosenDate.toISOString();
  }

  document.getElementById("poll-cancel").addEventListener("click", () => dialog.close());
  newPollBtn.addEventListener("click", () => openForm(null));

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    Auth.hideAlert(formAlert);

    const question = document.getElementById("p-question").value.trim();
    const description = document.getElementById("p-desc").value.trim() || null;
    const type = selectedType();
    const startDate = new Date(document.getElementById("p-start").value);
    const endDate = new Date(document.getElementById("p-end").value);
    const labels = [...optRows.querySelectorAll("input")].map((i) => i.value.trim()).filter(Boolean);

    // Friendly checks first (the database repeats every one of them)
    const problem = (() => {
      if (question.length < 5) return "Write the question (at least 5 characters).";
      if (isNaN(startDate) || isNaN(endDate)) return "Choose when voting opens and closes.";
      if (endDate <= startDate) return "The closing time must be after the opening time.";
      if (endDate.getTime() <= now()) return "The closing time must be in the future.";
      if (type === "multiple" && (!editing || editing.status === "draft")) {
        if (labels.length < 2) return "Add at least 2 answer options.";
        if (labels.length > 10) return "A poll can have at most 10 options.";
        if (new Set(labels.map((l) => l.toLowerCase())).size !== labels.length) return "Answer options must be different from each other.";
      }
      return "";
    })();
    if (problem) return Auth.showAlert(formAlert, "error", problem);

    const saveBtn = document.getElementById("poll-save");
    saveBtn.disabled = true;
    const common = {
      p_question: question,
      p_description: description,
      p_is_anonymous: document.getElementById("p-anon").checked,
      p_results_visibility: document.getElementById("p-visibility").value,
      p_starts_at: keepIfUnchanged("p-start", startDate, editing && editing.starts_at),
      p_ends_at: keepIfUnchanged("p-end", endDate, editing && editing.ends_at),
    };

    let result;
    if (editing) {
      const draftMultiple = editing.status === "draft" && editing.type === "multiple";
      result = await supabaseClient.rpc("update_poll", {
        p_poll_id: editing.id, ...common, p_options: draftMultiple ? labels : null,
      });
    } else {
      result = await supabaseClient.rpc("create_poll", {
        p_classroom_id: classroomId, p_type: type, ...common, p_options: type === "multiple" ? labels : [],
      });
    }
    saveBtn.disabled = false;

    if (result.error) {
      console.error("Saving poll failed:", result.error);
      return Auth.showAlert(formAlert, "error", friendlyError(result.error));
    }
    dialog.close();
    UI.toast(editing ? "Poll updated" : "Poll saved as a draft. Activate it when you are ready.");
    load();
  });

  // =====================================================================
  // Lifecycle actions
  // =====================================================================
  async function setStatus(p, status) {
    const { data, error } = await supabaseClient.from("polls").update({ status }).eq("id", p.id).select("id");
    if (error) { console.error(error); UI.toast(friendlyError(error), "error"); return false; }
    if (!data.length) { UI.toast("You do not have permission to do that.", "error"); return false; }
    return true;
  }

  async function activate(p) {
    const ok = await UI.confirmDialog({
      title: "Activate this poll?",
      message: "Students in this classroom will see it. They can vote from " + UI.formatDateTime(p.starts_at) +
        " until " + UI.formatDateTime(p.ends_at) + ". Its answers and type can no longer be changed.",
      confirmText: "Activate poll",
    });
    if (!ok) return;
    if (await setStatus(p, "active")) { UI.toast("Poll activated"); load(); }
  }

  async function closeNow(p) {
    const ok = await UI.confirmDialog({
      title: "Close this poll now?",
      message: "Voting stops immediately. A closed poll cannot be reopened.",
      confirmText: "Close poll",
      danger: true,
    });
    if (!ok) return;
    if (await setStatus(p, "closed")) { UI.toast("Poll closed"); load(); }
  }

  async function remove(p) {
    const ok = await UI.confirmDialog({
      title: "Delete this poll?",
      message: "\"" + p.question + "\" will be removed. This cannot be undone.",
      confirmText: "Delete poll",
      danger: true,
    });
    if (!ok) return;
    const { data, error } = await supabaseClient.from("polls").delete().eq("id", p.id).select("id");
    if (error && /POLL_HAS_VOTES/.test(error.message)) {
      return UI.toast("This poll already has votes, so it cannot be deleted.", "error");
    }
    if (error) { console.error(error); return UI.toast(friendlyError(error), "error"); }
    if (!data.length) return UI.toast("You do not have permission to do that.", "error");
    UI.toast("Poll deleted");
    load();
  }

  // =====================================================================
  // Start once the server has confirmed this is a teacher
  // =====================================================================
  window.shellReady.then((p) => {
    if (!p) return;
    profile = p;
    if (!classroomId || !UUID.test(classroomId)) return fail("No classroom selected. Go back and choose one.");
    load();
  });
})();
