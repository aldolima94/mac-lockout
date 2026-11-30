// ─────────────────────────────────────────────────────────────────────────────
// Time at the Mac. Pure functions only: no Redis, no network, no clock reads.
//
// The Mac checks in about once a minute. The stretch between two check-ins is
// use when both say you're using it: logged in, a screen on, and you touched the
// keyboard or trackpad in the last 2 minutes (or a video is keeping the screen
// on). A Mac that's asleep, shut down or out of reach doesn't check in, so that
// time is never use.
//
// Recorded per São Paulo day:
//   • saturdays / sundays: use on a limited weekend day (what the weekend pool spends);
//   • used.daytime: use between 10:00 and the nightly lockout (23:30 from Dec 7
//     2026, 22:00 before). The weekend pool (lib/weekend.js) turns the rest of
//     that window, Monday–Friday, into minutes earned for being off the Mac.
// ─────────────────────────────────────────────────────────────────────────────

import { spDayNumber, spAt, weekdayOf, dayKey } from "./time.js";
import { nightStartMinFor } from "./checks.js";

// Touched within this long (or a video playing) and a screen on = using the Mac.
export const IDLE_LIMIT_SECONDS = 120;
// Two Mac check-ins further apart than this: it was asleep in between, so the gap isn't counted.
export const USAGE_MAX_GAP_SECONDS = 150;
// Weeks from this Monday earn into one weekend pool (lib/weekend.js).
export const WEEKEND_POOL_FROM = "2026-11-09";
export const DAYTIME_FROM_HOUR = 10;
const KEEP_DAYS = 21;

// A check-in { userPresent, idleSeconds }: is someone using the Mac? Older daemons send no idle time.
export const isUsing = c => Boolean(c?.userPresent) && (Number(c.idleSeconds) || 0) < IDLE_LIMIT_SECONDS;

// The earning window on day n, as [start, end) timestamps: 10:00 to the nightly lockout.
export function daytimeWindow(n, policy) {
  const end = nightStartMinFor(spAt(n), policy);
  return [spAt(n, DAYTIME_FROM_HOUR), spAt(n, Math.floor(end / 60), end % 60)];
}

// ms off the Mac in a window by `now`: the part that has passed, less what was use.
export const offMs = ([a, b], now, usedMs = 0) => Math.max(0, Math.min(b, now) - a - (usedMs || 0));
const overlap = (a, b, [s, e]) => Math.max(0, Math.min(b, e) - Math.max(a, s));

// Called on every Mac check-in. `last` is the previous check-in { at, userPresent, idleSeconds }.
// spending: today is a limited weekend day and the Mac was allowed.
// state: { saturdays: { day: ms }, sundays: { day: ms }, used: { day: { daytime } } }
export function trackUsage(prev, { now, userPresent, idleSeconds = 0, last, spending, policy }) {
  const today = spDayNumber(now), k = dayKey(today);
  const st = { saturdays: { ...(prev?.saturdays || {}) }, sundays: { ...(prev?.sundays || {}) }, used: { ...(prev?.used || {}) } };

  // The time since the last check-in is use if you were using the Mac both times
  // and it didn't sleep in between.
  if (isUsing({ userPresent, idleSeconds }) && isUsing(last) && last.at < now &&
      now - last.at <= USAGE_MAX_GAP_SECONDS * 1000 && spDayNumber(last.at) === today) {
    if (spending) {
      const spent = weekdayOf(today) === 6 ? st.saturdays : st.sundays;
      spent[k] = (spent[k] || 0) + (now - last.at);
    }
    const daytime = overlap(last.at, now, daytimeWindow(today, policy));
    if (daytime) st.used[k] = { daytime: (st.used[k]?.daytime || 0) + daytime };
  }

  const oldest = dayKey(today - KEEP_DAYS);
  for (const m of [st.saturdays, st.sundays, st.used]) for (const d of Object.keys(m)) if (d < oldest) delete m[d];
  return st;
}
