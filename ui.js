/**
 * ui.js - small helpers shared by all pages.
 * Text is always inserted with textContent (never innerHTML), so names typed by
 * users can never inject HTML or scripts into the page.
 */
const UI = (() => {
  /** el("div", {class: "x", onclick: fn}, "text", childNode) */
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === "class") node.className = value;
      else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? "" : value);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  /** Short message in the corner. type: "success" | "error" */
  function toast(message, type = "success") {
    let box = document.getElementById("toasts");
    if (!box) {
      box = el("div", { id: "toasts", class: "toasts", "aria-live": "polite" });
      document.body.append(box);
    }
    const item = el("div", { class: "toast toast-" + type, role: type === "error" ? "alert" : "status" }, message);
    box.append(item);
    setTimeout(() => item.remove(), type === "error" ? 6000 : 3500);
  }

  /** Styled confirmation box. Resolves true / false. */
  function confirmDialog({ title, message, confirmText = "Confirm", danger = false }) {
    return new Promise((resolve) => {
      if (typeof HTMLDialogElement === "undefined") return resolve(window.confirm(title + "\n\n" + message));
      const dialog = el("dialog", { class: "dialog" });
      const cancelBtn = el("button", { class: "btn btn-outline", type: "button", value: "cancel" }, "Cancel");
      const okBtn = el("button", { class: "btn" + (danger ? " btn-danger" : ""), type: "button", value: "ok" }, confirmText);
      dialog.append(
        el("h2", {}, title),
        el("p", {}, message),
        el("div", { class: "dialog-actions" }, cancelBtn, okBtn)
      );
      let answer = false;
      okBtn.addEventListener("click", () => { answer = true; dialog.close(); });
      cancelBtn.addEventListener("click", () => dialog.close());
      dialog.addEventListener("close", () => { dialog.remove(); resolve(answer); });
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  /** Dialog with a text box (used for corrections that must carry a written reason). Resolves text or null. */
  function promptDialog({ title, message, label, minLength = 0, confirmText = "Confirm", danger = false }) {
    return new Promise((resolve) => {
      const dialog = el("dialog", { class: "dialog" });
      const area = el("textarea", { class: "input", maxlength: "300", "aria-label": label });
      const err = el("div", { class: "alert alert-error", role: "alert", hidden: true });
      const cancelBtn = el("button", { class: "btn btn-outline", type: "button" }, "Cancel");
      const okBtn = el("button", { class: "btn" + (danger ? " btn-danger" : ""), type: "button" }, confirmText);
      let answer = null;
      okBtn.addEventListener("click", () => {
        const value = area.value.trim();
        if (value.length < minLength) {
          err.textContent = "Please write at least " + minLength + " characters.";
          err.hidden = false;
          return area.focus();
        }
        answer = value;
        dialog.close();
      });
      cancelBtn.addEventListener("click", () => dialog.close());
      dialog.addEventListener("close", () => { dialog.remove(); resolve(answer); });
      dialog.append(el("h2", {}, title), el("p", {}, message), err,
        el("div", { class: "field" }, el("label", {}, label), area),
        el("div", { class: "dialog-actions" }, cancelBtn, okBtn));
      document.body.append(dialog);
      dialog.showModal();
      area.focus();
    });
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      // Fallback for browsers without clipboard permission
      const area = el("textarea", { style: "position:fixed;opacity:0" });
      area.value = text;
      document.body.append(area);
      area.select();
      let ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      area.remove();
      return ok;
    }
  }

  function formatDate(iso) {
    if (!iso) return "-";
    return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  function formatDateTime(iso) {
    if (!iso) return "-";
    return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  }

  /** 3725000 ms -> "01:02:05" (adds "2d " in front when longer than a day) */
  function formatCountdown(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const d = Math.floor(total / 86400);
    const h = Math.floor((total % 86400) / 3600);
    const m = Math.floor((total % 3600) / 60);
    const sec = total % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return (d ? d + "d " : "") + pad(h) + ":" + pad(m) + ":" + pad(sec);
  }

  /** Date -> value for <input type="datetime-local"> in the user's own time zone */
  function toLocalInput(date) {
    const pad = (n) => String(n).padStart(2, "0");
    return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) +
      "T" + pad(date.getHours()) + ":" + pad(date.getMinutes());
  }

  return { el, toast, confirmDialog, promptDialog, copyText, formatDate, formatDateTime, formatCountdown, toLocalInput };
})();
