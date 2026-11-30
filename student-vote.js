/**
 * student-vote.js - where a student actually votes.
 *
 * The browser only SHOWS the poll and sends one request: cast_vote(poll, option).
 * Every rule (member of the class, poll open, one vote per student, anonymity) is
 * enforced by that database function, so refreshing, double-clicking or editing this
 * file cannot produce a second vote.
 */
(() => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const pollId = new URLSearchParams(window.location.search).get("id");

  const content = document.getElementById("content");
  const alertBox = document.getElementById("alert");
  const backLink = document.getElementById("back");

  let profile = null;
  let poll = null;
  let options = [];
  let hasVoted = false;
  let justVoted = false;        // true right after submitting, to show the success message
  let myOptionId = null;        // the student's own choice (only available for named polls)
  let selectedId = null;
  let submitting = false;
  let clockOffset = 0;          // server time minus this device's time (ms)
  let loading = false;

  const now = () => Date.now() + clockOffset;
  const phaseOf = (p) => {
    if (p.status === "closed" || now() >= new Date(p.ends_at).getTime()) return "closed";
    if (now() < new Date(p.starts_at).getTime()) return "scheduled";
    return "open";
  };
  const optionLabel = (id) => (options.find((o) => o.id === id) || {}).label || "";
  const errorCode = (error) => ((error && error.message) || "").split(":")[0].trim();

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
    if (!pollRes.data) return fail("This poll does not exist, or you are not in its classroom.");
    poll = pollRes.data;
    backLink.href = "student-classroom.html?id=" + encodeURIComponent(poll.classroom_id);
    backLink.textContent = "\u2190 Back to classroom";

    const optRes = await supabaseClient.from("poll_options").select("id, label, position")
      .eq("poll_id", pollId).order("position");
    if (optRes.error) { console.error(optRes.error); return fail(friendlyError(optRes.error)); }
    options = optRes.data;

    const rec = await supabaseClient.from("vote_receipts").select("voted_at")
      .eq("poll_id", pollId).eq("student_id", profile.id).maybeSingle();
    if (rec.error) { console.error(rec.error); return fail(friendlyError(rec.error)); }
    hasVoted = !!rec.data;

    // For NAMED polls the student may read their own vote. Anonymous votes are unreadable by design.
    myOptionId = null;
    if (hasVoted && !poll.is_anonymous) {
      const mine = await supabaseClient.from("votes").select("option_id")
        .eq("poll_id", pollId).eq("student_id", profile.id).maybeSingle();
      if (!mine.error && mine.data) myOptionId = mine.data.option_id;
    }

    const t = await supabaseClient.rpc("server_now");
    if (!t.error && t.data) clockOffset = new Date(t.data).getTime() - Date.now();

    render();
  }

  function fail(message) {
    content.replaceChildren();
    Auth.showAlert(alertBox, "error", message);
  }

  // =====================================================================
  // Rendering
  // =====================================================================
  function render() {
    const phase = phaseOf(poll);
    const parts = [
      UI.el("h1", { class: "vote-question" }, poll.question),
      poll.description ? UI.el("p", { class: "muted" }, poll.description) : null,
      UI.el("div", { class: "chips" },
        UI.el("span", { class: "badge badge-" + phase }, { open: "Open now", scheduled: "Upcoming", closed: "Closed" }[phase]),
        UI.el("span", { class: "chip-plain" }, poll.type === "yes_no" ? "Yes / No" : "Multiple choice"),
        UI.el("span", { class: "chip-plain" }, poll.is_anonymous ? "Anonymous" : "Named vote")),
    ];

    if (hasVoted) parts.push(votedPanel(phase));
    else if (phase === "scheduled") parts.push(waitingPanel());
    else if (phase === "closed") parts.push(closedPanel());
    else parts.push(votingForm());

    content.replaceChildren(...parts);
    tick();
  }

  const privacyNote = () => UI.el("div", { class: "vote-note" }, poll.is_anonymous
    ? "This poll is anonymous. Nobody, including your teacher, can see which answer you chose."
    : "This is a named poll. Your teacher can see which answer you chose.");

  function votingForm() {
    const confirmBtn = UI.el("button", { class: "btn btn-lg btn-block", type: "submit", id: "review", disabled: selectedId ? null : true },
      "Review my vote");

    const choices = UI.el("fieldset", { class: "choices" },
      UI.el("legend", { class: "muted" }, "Choose one answer"),
      options.map((o) => {
        const input = UI.el("input", { type: "radio", name: "choice", value: o.id, checked: o.id === selectedId ? true : null });
        const tile = UI.el("label", { class: "choice" + (o.id === selectedId ? " selected" : "") }, input, UI.el("span", {}, o.label));
        input.addEventListener("change", () => {
          selectedId = o.id;
          choices.querySelectorAll(".choice").forEach((c) => c.classList.remove("selected"));
          tile.classList.add("selected");
          confirmBtn.disabled = false;
        });
        return tile;
      }));

    const form = UI.el("form", { novalidate: true,
      onsubmit: (event) => { event.preventDefault(); submitVote(); } },
      privacyNote(),
      UI.el("p", { class: "meta countdown", id: "countdown" }),
      choices,
      confirmBtn);
    return form;
  }

  function waitingPanel() {
    return UI.el("div", { class: "panel panel-center" },
      UI.el("p", { class: "muted" }, "Voting opens in"),
      UI.el("div", { class: "big-clock", id: "countdown" }),
      UI.el("p", { class: "muted" }, "This page will unlock by itself. You can leave it open."));
  }

  function closedPanel() {
    return UI.el("div", { class: "panel panel-center" },
      UI.el("h2", {}, "Voting has ended"),
      UI.el("p", { class: "muted" }, "This poll closed on " + UI.formatDateTime(poll.ends_at) + ". You did not vote in it."),
      UI.el("a", { class: "btn btn-outline", href: backLink.href }, "Back to classroom"));
  }

  function votedPanel(phase) {
    const choice = myOptionId ? optionLabel(myOptionId) : "";
    return UI.el("div", { class: "panel panel-center" },
      UI.el("div", { class: "big-check", "aria-hidden": "true" }, "\u2713"),
      UI.el("h2", {}, justVoted ? "Vote submitted. Thank you!" : "You have already voted"),
      UI.el("p", { class: "muted" }, justVoted ? "Your vote has been recorded." : "Each student can vote once per poll."),
      choice ? UI.el("p", {}, "You voted for ", UI.el("strong", {}, choice)) : null,
      poll.is_anonymous ? UI.el("p", { class: "muted" }, "Your answer is anonymous, so it is not shown to anyone, including you.") : null,
      phase === "open" ? UI.el("p", { class: "meta countdown", id: "countdown" }) : null,
      UI.el("a", { class: "btn btn-outline", href: backLink.href }, "Back to classroom"));
  }

  // =====================================================================
  // Submitting the vote
  // =====================================================================
  async function submitVote() {
    if (submitting || !selectedId) return;
    Auth.hideAlert(alertBox);

    const ok = await UI.confirmDialog({
      title: "Submit your vote?",
      message: "You chose \"" + optionLabel(selectedId) + "\". " +
        (poll.is_anonymous ? "Your vote is anonymous. " : "Your teacher can see your choice. ") +
        "You cannot change your vote after submitting.",
      confirmText: "Submit vote",
    });
    if (!ok) return;

    submitting = true;
    const reviewBtn = document.getElementById("review");
    if (reviewBtn) { reviewBtn.disabled = true; reviewBtn.textContent = "Submitting..."; }

    const { error } = await supabaseClient.rpc("cast_vote", { p_poll_id: pollId, p_option_id: selectedId });
    submitting = false;

    if (!error) {
      hasVoted = true;
      justVoted = true;
      myOptionId = poll.is_anonymous ? null : selectedId;
      render();
      return;
    }
    console.error("cast_vote failed:", error);
    await handleVoteError(error);
  }

  async function handleVoteError(error) {
    const code = errorCode(error);

    if (code === "ALREADY_VOTED") {
      justVoted = false;
      await load();
      return Auth.showAlert(alertBox, "info", "You have already voted in this poll. Your first vote stays recorded.");
    }
    if (["POLL_CLOSED", "POLL_NOT_STARTED", "POLL_NOT_FOUND"].includes(code)) {
      await load();
      return Auth.showAlert(alertBox, "error", friendlyError(error));
    }

    // Connection problems or anything unexpected: the vote may or may not have reached the server.
    // Never guess - look at the database before telling the student what happened.
    const rec = await supabaseClient.from("vote_receipts").select("voted_at")
      .eq("poll_id", pollId).eq("student_id", profile.id).maybeSingle();
    if (!rec.error && rec.data) {
      justVoted = true;
      await load();
      justVoted = true;
      return render();
    }
    render();
    const offline = /failed to fetch|network|load failed/i.test((error && error.message) || "");
    Auth.showAlert(alertBox, "error", offline
      ? "Connection problem. Your vote was NOT recorded. Check your internet and try again."
      : friendlyError(error) + " Your vote was not recorded. Please try again.");
  }

  // =====================================================================
  // Countdown
  // =====================================================================
  function tick() {
    if (!poll) return;
    const phase = phaseOf(poll);
    const out = document.getElementById("countdown");
    if (out) {
      if (phase === "scheduled") out.textContent = UI.formatCountdown(new Date(poll.starts_at).getTime() - now());
      else if (phase === "open") out.textContent = "Closes in " + UI.formatCountdown(new Date(poll.ends_at).getTime() - now());
    }
    // The poll just opened or closed while this page was open: refresh from the database
    const shown = content.dataset.phase;
    if (shown && shown !== phase && !submitting) load();
    content.dataset.phase = phase;
  }
  setInterval(tick, 1000);

  window.shellReady.then((p) => {
    if (!p) return;
    profile = p;
    if (!pollId || !UUID.test(pollId)) return fail("No poll selected. Go back and choose one.");
    load();
  });
})();
