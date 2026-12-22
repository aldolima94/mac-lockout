// ─────────────────────────────────────────────────────────────────────────────
// Weightlifting, from Hevy. Pure: no Redis, no network, no clock reads.
// (lib/hevy.js does the fetching.)
//
// A lift counts when Hevy says it lasted LIFT.minMinutes and it has at least one
// working set with a weight and reps. No heart rate needed.
//
// A lift recorded on the Watch too is still ONE workout: the lift takes its part
// of the heart-rate session (and counts as cardio as well if that part would).
// What's left of the session before or after the lift only counts if it's a
// workout by itself, like 30 minutes on the treadmill afterwards.
// ─────────────────────────────────────────────────────────────────────────────

import { MIN, HOUR, DAY, spDayNumber } from "./time.js";
import { isWorkout } from "./checks.js";
import { creditsOf } from "./skips.js";

export const LIFT = { minMinutes: 30, maxHours: 3 };   // a Hevy timer left running is cut at maxHours
const KEEP_DAYS = 90;
const round1 = x => Math.round(x * 10) / 10;

// A workout from Hevy's API → what we keep, or null if its times are unreadable.
export function readLift(w) {
  const start = Date.parse(w?.start_time), rawEnd = Date.parse(w?.end_time);
  if (!w?.id || isNaN(start) || isNaN(rawEnd) || rawEnd < start) return null;
  const end = Math.min(rawEnd, start + LIFT.maxHours * HOUR);
  let sets = 0, volumeKg = 0;
  for (const ex of w.exercises || []) for (const s of ex.sets || []) {
    if (s.type === "warmup" || !(Number(s.weight_kg) > 0) || !(Number(s.reps) > 0)) continue;
    sets++; volumeKg += Number(s.weight_kg) * Number(s.reps);
  }
  return {
    id: w.id, title: w.title || "", routineId: w.routine_id ?? null,
    start: new Date(start).toISOString(), end: new Date(end).toISOString(),
    durationMin: round1((end - start) / MIN), sets, volumeKg: Math.round(volumeKg),
  };
}

export const isLift = l => Number(l?.durationMin) >= LIFT.minMinutes && Number(l?.sets) > 0;

// Hevy's events (newest first): { type: "updated", workout } or { type: "deleted", id }.
export function applyEvents(lifts, events, now) {
  const byId = new Map((lifts || []).map(l => [l.id, l]));
  const seen = new Set();
  for (const e of events || []) {
    const id = e.type === "deleted" ? e.id : e.workout?.id;
    if (!id || seen.has(id)) continue;   // an older event about the same workout
    seen.add(id);
    const l = e.type === "deleted" ? null : readLift(e.workout);
    if (l) byId.set(id, l); else byId.delete(id);
  }
  return [...byId.values()].filter(l => now - Date.parse(l.end) < KEEP_DAYS * DAY)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

// Minutes above 120 bpm of a heart-rate session inside [a, b).
// Sessions stored before Dec 2026 have no per-minute record: spread evenly.
function elevatedBetween(s, a, b) {
  const start = Date.parse(s.start), end = Date.parse(s.end);
  if (!s.perMin) return end > start ? s.elevatedMin * Math.max(0, Math.min(b, end) - Math.max(a, start)) / (end - start) : 0;
  let sec = 0;
  s.perMin.forEach((v, i) => {
    const m = start + i * MIN;
    sec += v * Math.max(0, Math.min(b, m + MIN) - Math.max(a, m)) / MIN;
  });
  return sec / 60;
}

// Everything that is a workout: heart-rate sessions, Hevy lifts, and workouts
// your partner credited (lib/skips.js), each counted once.
export function allWorkouts(sessions = [], lifts = [], skips = []) {
  const L = [];
  for (const l of (lifts || []).filter(isLift)) {
    const a = Date.parse(l.start), b = Date.parse(l.end);
    if (L.some(x => a < x.b && b > x.a)) continue;   // the same lift logged twice
    L.push({ a, b, l, elevated: 0 });
  }
  const real = [];
  for (const s of sessions || []) {
    let pieces = [[Date.parse(s.start), Date.parse(s.end)]];
    let cut = false;
    for (const x of L) {
      if (!pieces.some(([a, b]) => a < x.b && b > x.a)) continue;
      cut = true;
      x.elevated += elevatedBetween(s, x.a, x.b);
      pieces = pieces.flatMap(([a, b]) => (a < x.b && b > x.a ? [[a, x.a], [x.b, b]].filter(([p, q]) => q > p) : [[a, b]]));
    }
    if (!cut) { real.push(s); continue; }
    for (const [a, b] of pieces) {
      const p = { start: new Date(a).toISOString(), end: new Date(b).toISOString(), durationMin: round1((b - a) / MIN), elevatedMin: round1(elevatedBetween(s, a, b)), ...(s.kind && { kind: s.kind }) };
      if (isWorkout(p)) real.push(p);
    }
  }
  for (const x of L) real.push({ start: x.l.start, end: x.l.end, durationMin: x.l.durationMin, elevatedMin: round1(x.elevated), lift: true, id: x.l.id, title: x.l.title });

  // A credited workout that turns up after all replaces its credit.
  const credits = creditsOf(skips).filter(c => realOn(real, c.at) <= c.known).map(c => {
    const t = new Date(c.at).toISOString();
    return { start: t, end: t, durationMin: LIFT.minMinutes, elevatedMin: c.type === "cardio" ? LIFT.minMinutes : 0, lift: c.type === "lift", credit: true };
  });
  return [...real, ...credits].sort((a, b) => Date.parse(a.end) - Date.parse(b.end));
}

// How many real workouts ended on `at`'s São Paulo day, up to `at`.
export const realOn = (workouts, at) => workouts.filter(w => !w.credit && isWorkout(w) && Date.parse(w.end) <= at && spDayNumber(Date.parse(w.end)) === spDayNumber(at)).length;

// From loadState() (lib/store.js).
export const workoutsOf = st => allWorkouts(st.sessions, st.hevy?.lifts, st.skips);
