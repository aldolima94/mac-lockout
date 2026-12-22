// ─────────────────────────────────────────────────────────────────────────────
// Your workout history, for the Google Sheet (sheet/workout-history.gs). Pure.
// It only reports: nothing here decides whether the Mac opens.
//
// The server keeps cardio for 90 days and weights for 120. The Sheet keeps them for good.
// ─────────────────────────────────────────────────────────────────────────────

import { DAY } from "./time.js";
import { isWorkout, isCardio, WORKOUT } from "./checks.js";
import { allWorkouts } from "./lifts.js";

// Shorter than a workout, but hard enough to be worth seeing (counted: false).
const worthShowing = s => isWorkout(s) || s.elevatedMin >= WORKOUT.cardioElevatedMinutes;

// st: loadState(). `since`: from when on this list is complete.
export function historyOf(st) {
  const workouts = allWorkouts(st.sessions, st.hevy?.lifts, []).filter(s => s.lift || worthShowing(s)).map(s => ({
    ...(s.lift && { id: s.id, lift: true }),
    start: s.start, end: s.end, minutes: s.durationMin,
    cardio: !s.lift && isCardio(s), kind: s.kind ?? null, above120: s.elevatedMin, maxBpm: s.maxBpm ?? null, counted: isWorkout(s),
  }));
  const at = ts => (ts.length ? new Date(Math.min(...ts)).toISOString() : null);
  return {
    since: at((st.sessions || []).map(s => Date.parse(s.start))), workouts,
    weightsSince: at((st.weights || []).map(w => w.at)),
    weights: (st.weights || []).map(w => ({ at: new Date(w.at).toISOString(), kg: w.kg })),
  };
}

// "Run" → on your latest cardio of the last 24 hours (or the latest workout, if none was cardio).
export function nameLatest(sessions, kind, now) {
  const k = String(kind).replace(/\s+/g, " ").trim().slice(0, 40);
  const recent = (sessions || []).filter(s => worthShowing(s) && now - Date.parse(s.end) < DAY);
  const target = k && (recent.filter(isCardio).at(-1) || recent.at(-1));
  if (!target) return { sessions, kind: k, named: null };
  return { sessions: sessions.map(s => (s === target ? { ...s, kind: k } : s)), kind: k, named: target.start };
}
