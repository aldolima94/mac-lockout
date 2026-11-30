// ─────────────────────────────────────────────────────────────────────────────
// Escalation to the accountability partner. Pure functions only.
//
// Out of workout compliance (a workout due and not done, no pass covering it;
// from Dec 7 2026 the daily checks in lib/checks.js decide that):
//   1. a warning to you only, WARN_AFTER_HOURS after compliance ran out;
//   2. emails to both of you from PARTNER_AFTER_HOURS, then every PARTNER_REPEAT_HOURS,
//      until you're back in compliance;
//   3. back in compliance → your partner is told (if he was ever emailed).
// The clock runs from when compliance ran out and is never reset. The first
// day-pass request in a stretch holds the emails while it's pending; when it
// lapses or is cancelled, whatever is overdue goes out at the next check.
// Later requests in the same stretch don't hold anything.
// ─────────────────────────────────────────────────────────────────────────────

import { MIN, HOUR } from "./time.js";

export const WARN_AFTER_HOURS = 0;
// From Dec 7 2026 a missed 20:00 check is often paid the same evening (a workout
// at night), so your warning waits until it's still unpaid the next morning.
export const WARN_AFTER_HOURS_DAILY = 10;
export const PARTNER_AFTER_HOURS = 24;
export const PARTNER_REPEAT_HOURS = 24;
export const WARNING_LEAD_MINUTES = 60;   // the partner is never emailed sooner than this after your warning

// state: { since, warnedAt, partnerStep } | null
// input: { now, compliant, compliantUntil, requests: [{ at, pending }], warnAfterHours? }
// → { state, send: null | { kind: "warning"|"partner"|"back-on-track", to: "me"|"both", since, step } , holding }
export function escalate(prev, { now, compliant, compliantUntil, requests = [], warnAfterHours = WARN_AFTER_HOURS }) {
  if (compliant) {
    const told = prev && prev.partnerStep > 0;
    return { state: null, send: told ? { kind: "back-on-track", to: "both", since: prev.since } : null, holding: false };
  }
  const st = prev ? { ...prev } : { since: compliantUntil ?? now, warnedAt: null, partnerStep: 0 };

  const first = requests.filter(r => r.at >= st.since).sort((a, b) => a.at - b.at)[0];
  if (first && first.pending) return { state: st, send: null, holding: true };

  const elapsed = now - st.since;
  if (!st.warnedAt) {
    if (elapsed < warnAfterHours * HOUR) return { state: st, send: null, holding: false };
    st.warnedAt = now;
    return { state: st, send: { kind: "warning", to: "me", since: st.since }, holding: false };
  }
  const due = elapsed < PARTNER_AFTER_HOURS * HOUR ? 0
    : 1 + Math.floor((elapsed - PARTNER_AFTER_HOURS * HOUR) / (PARTNER_REPEAT_HOURS * HOUR));
  if (due <= st.partnerStep || now - st.warnedAt < WARNING_LEAD_MINUTES * MIN) return { state: st, send: null, holding: false };
  st.partnerStep = due;
  return { state: st, send: { kind: "partner", to: "both", since: st.since, step: due }, holding: false };
}

// When will the partner first hear about this stretch? (for the warning email)
export const partnerFirstAt = (since, warnedAt) =>
  Math.max(since + PARTNER_AFTER_HOURS * HOUR, warnedAt + WARNING_LEAD_MINUTES * MIN);
