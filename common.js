/**
 * common.js - small helpers shared by the dashboard pages.
 */
const Common = (() => {
  const PHASE_LABEL = { draft: "Draft", scheduled: "Upcoming", open: "Open now", closed: "Closed" };

  /** Stage of a poll at time `nowMs`. Display only - the database decides who may vote. */
  function phaseOf(p, nowMs) {
    if (p.status === "draft") return "draft";
    if (p.status === "closed" || nowMs >= new Date(p.ends_at).getTime()) return "closed";
    if (nowMs < new Date(p.starts_at).getTime()) return "scheduled";
    return "open";
  }

  /** Server clock minus this device's clock (ms), so countdowns and stages use the SERVER's time. */
  async function serverOffset() {
    const { data, error } = await supabaseClient.rpc("server_now");
    return !error && data ? new Date(data).getTime() - Date.now() : 0;
  }

  const shorten = (text, max = 28) => (text.length > max ? text.slice(0, max - 1) + "\u2026" : text);
  const pct = (part, whole) => (whole ? Math.round((part / whole) * 100) : 0);

  /** Group rows into { key: [rows] } */
  function groupBy(rows, keyFn) {
    const out = {};
    rows.forEach((r) => { (out[keyFn(r)] = out[keyFn(r)] || []).push(r); });
    return out;
  }

  return { PHASE_LABEL, phaseOf, serverOffset, shorten, pct, groupBy };
})();
