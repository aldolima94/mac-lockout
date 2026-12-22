// ─────────────────────────────────────────────────────────────────────────────
// The weekend pool. Pure functions only: no Redis, no network, no clock reads.
//
// Saturday and Sunday (São Paulo) share one budget, earned that week (Monday–
// Sunday) with no base, at most 16 h:
//   • off the Mac: every minute Monday–Friday between 10:00 and the nightly
//     lockout (23:30 from Dec 7 2026, 22:00 before) that you aren't using it
//     earns a minute;
//   • reading in Apple Books: a minute for every minute, whenever it happens,
//     Saturday and Sunday included (readingEvent below). On weekdays it counts on
//     top of being off the Mac.
// Reading on the weekend adds to the weekend you're in, up to the 16 h cap. Only
// time actually used is spent (lib/usage.js); it can all go on Saturday. What's
// left is gone when the week ends.
//
// From the week of Jan 4 2027 nothing is earned: every weekend is a flat 16 h.
//
// Weeks before Dec 7 2026 also earned 1 h per workout streak day and 30 min per
// brush (2 a day). Delete that once the week of Nov 30 is over.
// ─────────────────────────────────────────────────────────────────────────────

import { MIN, spDayNumber, spAt, mondayOf, dayKey, dayFromKey, fmtDay, fmtHM } from "./time.js";
import { WEEKEND_POOL_FROM, daytimeWindow, offMs } from "./usage.js";
import { BRUSH } from "./brushing.js";
import { V4_FROM_DAY } from "./checks.js";
import { V5_FROM_DAY } from "./week.js";
export { WEEKEND_POOL_FROM };

export const WEEKEND_MAX_MINUTES = 16 * 60;
export const STREAK_EARN_MINUTES = 60;   // weeks before Dec 7 only
// A Books session longer than this is dropped, not counted: the phone was most
// likely locked or put down with Books still open.
export const READ_MAX_SESSION_MINUTES = 180;
const KEEP_DAYS = 21;

// inputs: { now, policy, workoutEnds: [ms], brushes: [{ start, end }], usage, reading: { sessions } }
export function weekendBank({ now, policy, workoutEnds = [], brushes = [], usage = null, reading = null }) {
  const today = spDayNumber(now);
  const monday = mondayOf(today), friday = monday + 4, saturday = monday + 5, sunday = monday + 6;
  const limited = monday >= dayFromKey(WEEKEND_POOL_FROM);
  const flat = monday >= V5_FROM_DAY;   // from the week of Jan 4: 16 h, nothing to earn
  const v4 = monday >= V4_FROM_DAY;   // from the week of Dec 7: no streaks, nothing for brushing

  // Off the Mac, Monday–Friday daytime.
  let offTotal = 0;
  for (let n = monday; n <= friday; n++) offTotal += offMs(daytimeWindow(n, policy), now, usage?.used?.[dayKey(n)]?.daytime);

  // Workout streaks (before Dec 7): every day that continues a run of workout days earns.
  let streakDays = 0;
  if (!v4) {
    const workoutDays = new Set(workoutEnds.filter(t => t <= now).map(spDayNumber));
    let run = 0;
    for (let n = monday; n <= Math.min(today, sunday); n++) {
      run = workoutDays.has(n) ? run + 1 : 0;
      if (run >= 2) streakDays++;
    }
  }

  // Brushing (before Dec 7): sessions of ≥ 2 min, by São Paulo day, at most 2 a day.
  let brushCount = 0;
  if (!v4) {
    const perDay = {};
    for (const b of brushes || []) {
      const start = Date.parse(b.start), end = Date.parse(b.end);
      if (isNaN(start) || isNaN(end) || start > now || end - start < BRUSH.minMinutes * MIN) continue;
      const n = spDayNumber(start);
      if (n >= monday && n <= sunday) perDay[n] = Math.min(BRUSH.perDay, (perDay[n] || 0) + 1);
    }
    brushCount = Object.values(perDay).reduce((a, c) => a + c, 0);
  }

  // Reading: finished Books sessions, the part inside this week.
  const [weekStart, weekEnd] = [spAt(monday), spAt(monday + 7)];
  let readTotal = 0;
  for (const r of reading?.sessions || []) readTotal += Math.max(0, Math.min(r.end, weekEnd, now) - Math.max(r.start, weekStart));

  const offMin = Math.floor(offTotal / MIN);
  const streakMin = streakDays * STREAK_EARN_MINUTES;
  const brushMin = brushCount * BRUSH.earnMinutes;
  const readMin = Math.floor(readTotal / MIN);
  const earnedMin = offMin + streakMin + brushMin + readMin;
  const totalMin = flat ? WEEKEND_MAX_MINUTES : Math.min(WEEKEND_MAX_MINUTES, earnedMin);

  const usedMs = (usage?.saturdays?.[dayKey(saturday)] || 0) + (usage?.sundays?.[dayKey(sunday)] || 0);
  const isWeekend = today >= saturday;
  const leftMs = Math.max(0, totalMin * MIN - usedMs);

  return {
    saturday: dayKey(saturday), saturdayDay: saturday, sunday: dayKey(sunday), limited, isWeekend, v4, flat,
    offMin, streakMin, brushMin, readMin, earnedMin, totalMin, maxMin: WEEKEND_MAX_MINUTES, streakDays,
    usedMin: Math.floor(usedMs / MIN),
    leftMin: Math.floor(leftMs / MIN),
    // Only on a limited weekend: seconds of use left (for the lease), and whether it's all spent.
    secondsLeft: limited && isWeekend ? Math.floor(leftMs / 1000) : null,
    exhausted: limited && isWeekend && leftMs === 0,
  };
}

// The Books Shortcuts: "open" when Books opens, "close" when it closes. A closed
// session counts. An open with no close (a second open, or one older than
// READ_MAX_SESSION_MINUTES) is dropped, and so is a close with nothing open.
// state: { open: ms | null, sessions: [{ start, end }] } → { state, result, minutes }
export function readingEvent(prev, { now, event }) {
  const sessions = (prev?.sessions || []).filter(r => now - r.start < KEEP_DAYS * 86_400_000);
  const open = prev?.open ?? null;
  if (event === "open") {
    return { state: { open: now, sessions }, result: open === null ? "started" : "started (an earlier open never closed: dropped)", minutes: 0 };
  }
  const minutes = open === null ? 0 : Math.floor((now - open) / MIN);
  if (open === null) return { state: { open: null, sessions }, result: "no open session: nothing counted", minutes: 0 };
  if (now - open > READ_MAX_SESSION_MINUTES * MIN) {
    return { state: { open: null, sessions }, result: `dropped: open ${fmtHM(minutes)}, longer than ${fmtHM(READ_MAX_SESSION_MINUTES)}`, minutes: 0 };
  }
  return { state: { open: null, sessions: [...sessions, { start: open, end: now }] }, result: `counted ${fmtHM(minutes)}`, minutes };
}

// For the phone and the Mac: two or three readable lines.
export function weekendText(w) {
  if (!w.limited) {
    const first = dayFromKey(WEEKEND_POOL_FROM);
    return `Weekend time: one pool for Saturday and Sunday from the week of ${fmtDay(first)} (first weekend ${fmtDay(first + 5)}).`;
  }
  if (w.flat) {
    return !w.isWeekend ? `Weekend time: ${fmtHM(w.totalMin)} for ${fmtDay(w.saturdayDay)} and Sunday together`
      : `Weekend time: ${w.leftMin > 0 ? `${fmtHM(w.leftMin)} left` : "all used up"} (used ${fmtHM(w.usedMin)} of ${fmtHM(w.totalMin)})`;
  }
  const parts = w.v4
    ? `  ${fmtHM(w.offMin)} off the Mac + ${fmtHM(w.readMin)} reading`
    : `  ${fmtHM(w.offMin)} off the Mac + ${fmtHM(w.streakMin)} streaks + ${fmtHM(w.brushMin)} brushing + ${fmtHM(w.readMin)} reading`;
  if (w.isWeekend) {
    return [
      w.leftMin > 0 ? `Weekend time: ${fmtHM(w.leftMin)} left` : `Weekend time: all used up`,
      `  used ${fmtHM(w.usedMin)} of ${fmtHM(w.totalMin)} (at most ${fmtHM(w.maxMin)})`,
      parts,
    ].join("\n");
  }
  return [`Weekend time banked for the weekend of ${fmtDay(w.saturdayDay)}: ${fmtHM(w.totalMin)} (at most ${fmtHM(w.maxMin)})`, parts].join("\n");
}
