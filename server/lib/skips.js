// ─────────────────────────────────────────────────────────────────────────────
// Requests to your accountability partner. Pure, like passes.js. Two kinds:
//
//   skip      "let me off": every rule except the nightly lockout, for the rest
//             of today or of the week (until Monday 00:00), your partner's choice. The
//             weekdays it covers count as worked out.
//   workout   "my workout didn't register": your partner credits one workout (cardio, lift
//             or any), at the time you asked.
//
// Your partner gets an email with a link; the page behind it has the buttons. No key:
// the link is enough, so every approval is emailed to your partner too, and a
// refusal always wins. It can come after an approval, ends it at once, and is final.
// A request nobody answers lapses after ANSWER_HOURS.
//
// Record: { id, token, kind, type?, known?, reason, requestedAt,
//           approvedAt?, scope?, until?, refusedAt? }
// ─────────────────────────────────────────────────────────────────────────────

import { HOUR, DAY, spAt, spDayNumber, mondayOf } from "./time.js";

export const ANSWER_HOURS = 24;
export const REASON_MIN = 3, REASON_MAX = 200;
export const CREDIT_TYPES = ["cardio", "lift", "any"];
const KEEP_DAYS = 120;

// pending | approved | ended | refused | lapsed
export function skipStatus(r, now) {
  if (r.refusedAt) return "refused";
  if (r.approvedAt) return r.kind === "skip" && now >= r.until ? "ended" : "approved";
  return now >= r.requestedAt + ANSWER_HOURS * HOUR ? "lapsed" : "pending";
}

// The skip in force now, the weekdays skips have covered, and what's waiting for an answer.
export function skipState(list, now) {
  const all = list || [];
  const granted = all.filter(r => r.kind === "skip" && r.approvedAt && !r.refusedAt);
  const active = granted.filter(r => r.approvedAt <= now && now < r.until).sort((a, b) => b.until - a.until)[0] || null;
  const days = new Map();   // day number → when it was approved
  for (const r of granted) for (let n = spDayNumber(r.approvedAt); n < spDayNumber(r.until); n++) if (!days.has(n)) days.set(n, r.approvedAt);
  return {
    active: active && { until: active.until, scope: active.scope, reason: active.reason },
    days,
    pending: all.filter(r => skipStatus(r, now) === "pending").map(r => ({ kind: r.kind, type: r.type ?? null, reason: r.reason, requestedAt: r.requestedAt })),
  };
}

// Credited workouts, for lib/lifts.js.
export const creditsOf = list => (list || [])
  .filter(r => r.kind === "workout" && r.approvedAt && !r.refusedAt)
  .map(r => ({ at: r.requestedAt, type: r.type, known: r.known || 0 }));

// ── actions: { skips, request } or { error } ─────────────────────────────────

// known: real workouts already on record today (so a late one replaces the credit).
export function requestSkip(list, { now, kind, type, reason, known = 0, id, token }) {
  reason = String(reason ?? "").trim();
  if (reason.length < REASON_MIN) return { error: "Give a short reason (reason=…)." };
  if (reason.length > REASON_MAX) return { error: `Keep the reason under ${REASON_MAX} characters.` };
  if (kind === "workout" && !CREDIT_TYPES.includes(type)) return { error: `type must be one of: ${CREDIT_TYPES.join(", ")}` };
  const st = skipState(list, now);
  if (st.pending.some(p => p.kind === kind)) return { error: "You already have a request like this waiting for an answer." };
  if (kind === "skip" && st.active) return { error: "A skip is already in force." };
  const request = { id, token, kind, reason, requestedAt: now, ...(kind === "workout" && { type, known }) };
  return { skips: [...(list || []).filter(r => now - r.requestedAt < KEEP_DAYS * DAY), request], request };
}

const byToken = (list, token) => (token && (list || []).find(r => r.token === token)) || null;
export const findSkip = byToken;

// scope: "today" (until midnight São Paulo) or "week" (until Monday 00:00). Ignored for a workout.
export function approveSkip(list, { now, token, scope }) {
  const r = byToken(list, token);
  if (!r) return { error: "not-found" };
  const status = skipStatus(r, now);
  if (status !== "pending") return { error: status };
  const today = spDayNumber(now);
  const q = r.kind === "workout" ? { ...r, approvedAt: now }
    : { ...r, approvedAt: now, scope: scope === "week" ? "week" : "today", until: spAt(scope === "week" ? mondayOf(today) + 7 : today + 1) };
  return { skips: list.map(x => (x === r ? q : x)), request: q };
}

// Works before and after an approval. Final.
export function refuseSkip(list, { now, token }) {
  const r = byToken(list, token);
  if (!r) return { error: "not-found" };
  const status = skipStatus(r, now);
  if (!["pending", "approved"].includes(status)) return { error: status };
  const q = { ...r, refusedAt: now };
  return { skips: list.map(x => (x === r ? q : x)), request: q, wasApproved: status === "approved" };
}
