// ─────────────────────────────────────────────────────────────────────────────
// The daily checks (rules v4, Mon Dec 7 2026 to Sun Jan 3 2027; from Jan 4
// lib/week.js replaces them, using the helpers here). Pure: no Redis, no clock reads.
// All times are São Paulo.
//
// Workouts (heart-rate sessions from the Watch, lib/rules.js detectSessions; lifts
// from Hevy and credited workouts, lib/lifts.js):
//   • a workout lasts at least 30 minutes, of any kind;
//   • a cardio workout also has at least 10 of those minutes above 120 bpm.
//
// Weekdays: each weekday needs one workout of its own.
//   • A workout counts for weekday d if it ends after 20:00 the day before
//     (Monday: Sunday 20:00). At 20:00 on d, no workout for d → the Mac locks
//     until you do one.
//   • One workout counts for one weekday. A workout after 20:00 first pays for
//     that night if it was missed; otherwise it counts for the next weekday.
//   • A missed night can be paid until midnight. Then it's dropped: the lockout
//     was its cost. You never owe two workouts on one day.
//   • Cardio every other weekday: a weekday whose previous weekday (Monday:
//     Friday) had no cardio needs a cardio workout. Weekend workouts never count
//     as Monday's cardio, but one after Sunday 20:00 is Monday's workout.
//   • A day pass counts as one workout, cardio included, from when it activates.
//   • A weekday covered by a skip (lib/skips.js) counts as worked out, cardio included.
//
// Every day: two brushes by 20:00 (the morning brush is lib/brushing.js).
// Fridays: the Mac stays locked until today's weight reaches the server.
// Weekends (Sat and Sun):
//   • a cardio workout started Saturday 00:00 or later, unless this Friday's
//     weight is at or under the goal (85 kg) or below last Friday's.
//   • reading gate: the week's Apple Books reading (since Monday 00:00, the
//     weekend included) must reach 1 h.
// ─────────────────────────────────────────────────────────────────────────────

import { MIN, spAt, spDayNumber, spClock, weekdayOf, mondayOf, dayFromKey, dayKey, iso } from "./time.js";
import { BRUSH } from "./brushing.js";

export const V4_FROM_DAY = dayFromKey("2026-12-07");
export const V4_FROM = spAt(V4_FROM_DAY);
export const isV4 = now => now >= V4_FROM;

export const WORKOUT = { minMinutes: 30, cardioElevatedMinutes: 10 };
export const CHECK_HOUR = 20;           // the evening check
export const NOTICE_HOUR = 19;          // the heads-up on the Mac an hour before
export const EVENING_BRUSHES = 2;       // brushes needed by the evening check, every day
export const READING_GATE_MINUTES = 60; // Books reading needed in the week before the weekend opens
export const WEIGHT = { minKg: 30, maxKg: 300, maxJumpKg: 5 };
const LOOKBACK_DAYS = 21;

// When the nightly lockout starts, in minutes after midnight São Paulo: 23:30 from
// Dec 7 2026 (policy nightStartMinuteSP); before that 22:00 (nightStartHourSP).
export const nightStartMinFor = (ts, policy) => (ts >= V4_FROM ? policy.nightStartMinuteSP : policy.nightStartHourSP * 60);

export const isWorkout = s => Number(s?.durationMin) >= WORKOUT.minMinutes;
export const isCardio = s => isWorkout(s) && Number(s?.elevatedMin) >= WORKOUT.cardioElevatedMinutes;

const isWeekday = n => { const w = weekdayOf(n); return w >= 1 && w <= 5; };
const prevWeekday = n => (weekdayOf(n) === 1 ? n - 3 : n - 1);
const nextWeekday = n => (weekdayOf(n) === 5 ? n + 3 : n + 1);

// Finished workouts and day passes, oldest end first: { start, end, cardio, lift, via }.
// passTimes: when each spent day pass activated (lib/passes.js dayPassWorkouts).
export function workoutItems(now, sessions = [], passTimes = []) {
  const real = (sessions || []).filter(isWorkout)
    .map(s => ({ start: Date.parse(s.start), end: Date.parse(s.end), cardio: isCardio(s), lift: Boolean(s.lift), via: s.credit ? "credit" : "workout" }))
    .filter(x => !isNaN(x.start) && !isNaN(x.end) && x.end <= now);
  const passes = (passTimes || []).filter(t => t <= now).map(t => ({ start: t, end: t, cardio: true, via: "day_pass" }));
  return [...real, ...passes].sort((a, b) => a.end - b.end);
}

// Every weekday from Dec 7 (at most 3 weeks back) to today, and what paid for it.
// skipDays: Map of day number → when a skip covering it was approved (lib/skips.js).
// → [{ day, windowStart, deadline, payableUntil, needsCardio, paid: { at, via, cardio, lift } | null }]
export function weekdayDues(now, items, skipDays = new Map()) {
  const today = spDayNumber(now);
  const used = new Set();
  const out = [];
  let prevCardio = null;
  for (let d = Math.max(V4_FROM_DAY, today - LOOKBACK_DAYS); d <= today; d++) {
    if (!isWeekday(d)) continue;
    // The first weekday looked at: did its previous weekday have any cardio?
    if (prevCardio === null) prevCardio = items.some(x => x.cardio && spDayNumber(x.end) === prevWeekday(d));
    const windowStart = spAt(d - 1, CHECK_HOUR), deadline = spAt(d, CHECK_HOUR), payableUntil = spAt(d + 1);
    const needsCardio = !prevCardio;
    if (skipDays.has(d)) {
      prevCardio = true;
      out.push({ day: d, windowStart, deadline, payableUntil, needsCardio, paid: { at: skipDays.get(d), via: "skip", cardio: true, lift: false } });
      continue;
    }
    const eligible = items.map((x, i) => ({ x, i }))
      .filter(({ x, i }) => !used.has(i) && x.end > windowStart && x.end < payableUntil && (!needsCardio || x.cardio));
    // On time: prefer a cardio (it covers tomorrow's cardio too). Late: the first one unlocks soonest.
    const pick = eligible.filter(({ x }) => x.end <= deadline).find(({ x }) => x.cardio) || eligible[0] || null;
    if (pick) used.add(pick.i);
    prevCardio = pick ? pick.x.cardio : false;
    out.push({ day: d, windowStart, deadline, payableUntil, needsCardio,
      paid: pick ? { at: pick.x.end, via: pick.x.via, cardio: pick.x.cardio, lift: pick.x.lift } : null });
  }
  return out;
}

// For the partner's emails: missed days are dropped at midnight, but he should
// still hear about them. The clock runs from the first missed check of an unbroken
// run of missed weekdays, until you work out (or a pass or a skip counts).
export function missedSince(now, dues, items) {
  let since = null;
  for (const d of dues.filter(d => d.deadline <= now).reverse()) {
    if (d.paid) break;
    since = d.deadline;
  }
  return since !== null && items.some(x => x.end > since) ? null : since;
}

// ── weight ───────────────────────────────────────────────────────────────────

// weights: [{ at: ms, kg }]. The first reading of São Paulo day n.
export const firstWeightOn = (weights, n) =>
  (weights || []).filter(w => spDayNumber(w.at) === n).sort((a, b) => a.at - b.at)[0] ?? null;

// Does Friday `fri`'s weight excuse the weekend workout?
export function weightCheck(weights, fri, goalKg) {
  const thisFri = firstWeightOn(weights, fri), lastFri = firstWeightOn(weights, fri - 7);
  const underGoal = Boolean(thisFri && thisFri.kg <= goalKg);
  const lost = Boolean(thisFri && lastFri && thisFri.kg < lastFri.kg);
  return { friday: thisFri?.kg ?? null, lastFriday: lastFri?.kg ?? null, goalKg, underGoal, lost, exempt: underGoal || lost };
}

// Merge a new reading in (readings within a minute of each other are the same one); keep 120 days.
export function mergeWeights(existing, w, now) {
  const all = (existing || []).filter(x => Math.abs(x.at - w.at) >= MIN);
  all.push(w);
  return all.filter(x => now - x.at < 120 * 86_400_000).sort((a, b) => a.at - b.at);
}

// Check a reading before it's stored. → { reading } or { error }
export function readWeight({ kg, at, now, weights, force = false }) {
  const v = Math.round(Number(String(kg ?? "").replace(",", ".")) * 10) / 10;
  if (!Number.isFinite(v) || v < WEIGHT.minKg || v > WEIGHT.maxKg) return { error: `kg must be a number between ${WEIGHT.minKg} and ${WEIGHT.maxKg} (like 95.2)` };
  const t = at === undefined || at === null || at === "" ? now : Date.parse(at);
  if (isNaN(t)) return { error: "at must be a time like 2026-12-11T07:30:00-03:00" };
  if (t > now + 5 * MIN) return { error: "at is in the future" };
  if (t < now - 30 * 86_400_000) return { error: "at is more than 30 days ago" };
  const before = (weights || []).filter(x => x.at < t).at(-1);
  if (!force && before && Math.abs(before.kg - v) > WEIGHT.maxJumpKg) {
    return { error: `${v} kg is ${Math.round(Math.abs(before.kg - v) * 10) / 10} kg away from your last reading (${before.kg} kg). Check the number, or send force=1 if it's right.` };
  }
  return { reading: { at: t, kg: v } };
}

// Brushes of 2+ minutes today.
export const countBrushes = (now, brushes) => (brushes || []).filter(b => {
  const s = Date.parse(b.start), e = Date.parse(b.end);
  return !isNaN(s) && !isNaN(e) && s <= now && e - s >= BRUSH.minMinutes * MIN && spDayNumber(s) === spDayNumber(now);
}).length;

// ── everything at once ───────────────────────────────────────────────────────

// inputs: { now, policy, sessions, passTimes, brushes, weights, reading, skip }  (now ≥ V4_FROM)
// skip: skipState() from lib/skips.js. While one is in force nothing here locks the Mac.
export function dailyChecks({ now, policy, sessions = [], passTimes = [], brushes = [], weights = [], reading = null, skip = null }) {
  const today = spDayNumber(now), wd = weekdayOf(today), monday = mondayOf(today);
  const { h } = spClock(now);
  const items = workoutItems(now, sessions, passTimes);
  const dues = weekdayDues(now, items, skip?.days);
  const open = dues.find(d => !d.paid && d.deadline <= now && now < d.payableUntil) || null;
  const todayDue = isWeekday(today) ? dues.find(d => d.day === today) || null : null;
  const checkAt = spAt(today, CHECK_HOUR);

  // Weekend: a cardio from Saturday 00:00, unless the weight excuses it.
  let weekend = null;
  if (wd === 6 || wd === 0) {
    const sat = wd === 6 ? today : today - 1;
    if (sat > V4_FROM_DAY) {
      const weight = weightCheck(weights, sat - 1, policy.weightGoalKg);
      const done = items.find(x => x.cardio && x.start >= spAt(sat)) || null;
      // Due once the Mac opens on Saturday (the night is locked anyway).
      const from = spAt(sat, policy.nightEndHourSP);
      weekend = { saturday: dayKey(sat), weight, done: done && { at: done.end, via: done.via }, due: !weight.exempt && !done && now >= from, from };
    }
  }

  // Friday weigh-in.
  const friday = wd === 5;
  const weighedToday = firstWeightOn(weights, today);

  // Reading gate: the weekend opens once the week's reading reaches 1 h.
  let readingGate = null;
  if ((wd === 6 || wd === 0) && monday >= V4_FROM_DAY) {
    const from = spAt(monday);
    let ms = 0;
    for (const r of reading?.sessions || []) ms += Math.max(0, Math.min(r.end, now) - Math.max(r.start, from));
    const minutes = Math.floor(ms / MIN);
    readingGate = { minutes, needed: READING_GATE_MINUTES, met: minutes >= READING_GATE_MINUTES };
  }

  // Evening brushing: two brushes today by 20:00.
  const brushesToday = countBrushes(now, brushes);
  const evening = { count: brushesToday, needed: EVENING_BRUSHES, from: iso(checkAt), checked: now >= checkAt, met: now < checkAt || brushesToday >= EVENING_BRUSHES };

  // What locks the Mac right now, most urgent first.
  const locks = [];
  if (friday && !weighedToday) locks.push({ reason: "weight_not_logged" });
  if (open) locks.push({ reason: open.needsCardio ? "cardio_due" : "workout_due", since: open.deadline });
  if (weekend?.due) locks.push({ reason: "weekend_cardio_due", since: weekend.from });
  if (readingGate && !readingGate.met) locks.push({ reason: "reading_short" });
  if (!evening.met) locks.push({ reason: "evening_brush_missing" });
  if (skip?.active) locks.length = 0;

  // The workout rule, for passes and the partner's emails: a workout due and not done.
  const workoutLock = locks.find(l => ["workout_due", "cardio_due", "weekend_cardio_due"].includes(l.reason));
  const nextCheck = todayDue && !todayDue.paid && now < checkAt ? checkAt : spAt(nextWeekday(isWeekday(today) ? today : today + (wd === 6 ? 1 : 0)), CHECK_HOUR);
  const lastPaid = [...dues].reverse().find(d => d.paid)?.paid ?? null;
  const compliance = workoutLock
    ? { compliant: false, until: iso(workoutLock.since), via: null }
    : { compliant: true, until: iso(nextCheck), via: (todayDue?.paid || weekend?.done || lastPaid)?.via ?? "workout" };

  // What the partner's emails go by (lib/escalation.js): locked for a workout now, or
  // no workout since a missed day.
  const missed = missedSince(now, dues, items);
  const owedSince = skip?.active ? null : missed ?? (workoutLock ? workoutLock.since : null);
  const escalation = { compliant: owedSince === null, since: iso(owedSince), via: compliance.via ?? items.at(-1)?.via ?? null };

  // The heads-up an hour before the evening check (only while nothing locks the Mac).
  let notice = null;
  if (!locks.length && !skip?.active && h >= NOTICE_HOUR && now < checkAt) {
    const missing = [];
    if (todayDue && !todayDue.paid) missing.push(todayDue.needsCardio
      ? `do a cardio workout (${WORKOUT.minMinutes}+ min, ${WORKOUT.cardioElevatedMinutes}+ of them above 120 bpm)`
      : `do a workout (${WORKOUT.minMinutes}+ min)`);
    if (brushesToday < EVENING_BRUSHES) missing.push(`brush your teeth (${brushesToday} of ${EVENING_BRUSHES} so far)`);
    if (missing.length) notice = `At 20:00 the Mac locks until you ${missing.join(" and ")}.`;
  }

  const done = items.filter(x => x.via !== "day_pass");
  const lastWorkout = done.at(-1) || null;
  const lastCardio = done.filter(x => x.cardio).at(-1) || null;
  return {
    locks,
    compliance,
    escalation,
    today: todayDue && {
      day: dayKey(todayDue.day), checkAt: iso(todayDue.deadline), needsCardio: todayDue.needsCardio,
      paid: todayDue.paid && { at: iso(todayDue.paid.at), via: todayDue.paid.via, cardio: todayDue.paid.cardio, lift: todayDue.paid.lift },
    },
    open: open && { day: dayKey(open.day), since: iso(open.deadline), needsCardio: open.needsCardio, payableUntil: iso(open.payableUntil) },
    weekend: weekend && { ...weekend, from: iso(weekend.from), done: weekend.done && { at: iso(weekend.done.at), via: weekend.done.via } },
    weighIn: friday ? { needed: true, kg: weighedToday?.kg ?? null, at: iso(weighedToday?.at ?? null) } : { needed: false },
    readingGate,
    evening,
    notice,
    lastWorkout: iso(lastWorkout?.end ?? null),
    lastCardio: iso(lastCardio?.end ?? null),
    // The answer can change at 20:00 today (for the lease).
    nextChangeAt: now < checkAt ? checkAt : null,
  };
}
