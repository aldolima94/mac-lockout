// ─────────────────────────────────────────────────────────────────────────────
// The weekly rules (rules v5, from Mon Jan 4 2027). They replace the daily checks
// in lib/checks.js. Pure: no Redis, no clock reads. All times are São Paulo.
//
// Workouts: 30+ minutes, from lib/lifts.js. Each one is one kind: a lift (from
// Hevy), cardio (10+ of its minutes above 120 bpm), or neither. A day pass or a
// skipped day can stand in for either kind.
//
// Weekdays: one workout by 11:00, or the Mac locks until you do one.
//   • At most two workouts a weekday count. The first is that day's, the second is the
//     next weekday's. If yesterday's second already covered today, today's first is
//     tomorrow's. You're never more than one day ahead.
//   • A Sunday workout the weekend didn't need is Monday's.
//   • A missed weekday is dropped at midnight.
// Reading: a running total since Friday 18:00. 15 min opens the Mac on Monday, 30 on
//   Tuesday, 45 on Wednesday, 60 on Thursday and Friday.
// Fridays: today's weight. Every day: two brushes by 20:00.
//
// The week: 5 workouts, at least 2 cardio and at least 2 lifts. On the weekend you
// owe one workout per workout short, plus a cardio unless Friday's weight excuses it.
//   • Owe one: it opens the whole weekend. Owe two or more: one opens Saturday and one
//     opens Sunday, and the rest is forgiven.
//   • Any workout will do, but when the weight asks for a cardio, one has to be cardio.
// Weekend time is a flat 16 h (lib/weekend.js).
//
// A weekday covered by a skip (lib/skips.js) counts as worked out and read.
// ─────────────────────────────────────────────────────────────────────────────

import { MIN, spAt, spDayNumber, weekdayOf, mondayOf, dayFromKey, dayKey, iso } from "./time.js";
import { WORKOUT, CHECK_HOUR, NOTICE_HOUR, EVENING_BRUSHES, workoutItems, weekdayDues, missedSince, weightCheck, firstWeightOn, countBrushes } from "./checks.js";

export const V5_FROM_DAY = dayFromKey("2027-01-04");   // must be a Monday after the merge
export const V5_FROM = spAt(V5_FROM_DAY);

export const WORKOUT_HOUR = 11;                        // the weekday workout's deadline
export const WEEK = { workouts: 5, cardio: 2, lifts: 2, perDay: 2 };
export const READ_PER_DAY = 15, READ_DAYS = 4;         // 15 minutes more each day, Monday to Thursday
export const READ_WEEK_FROM_HOUR = 18;                 // Friday's reading from here also counts for next week
const LOOKBACK_WEEKS = 4;

export const kindOf = x => (x.via === "day_pass" || x.via === "skip" ? "either" : x.lift ? "lift" : x.cardio ? "cardio" : "other");

// What a week's workouts add up to, and how many are missing.
export function tally(items) {
  const n = { cardio: 0, lift: 0, other: 0, either: 0 };
  for (const x of items) n[kindOf(x)]++;
  let cardio = Math.max(0, WEEK.cardio - n.cardio), lifts = Math.max(0, WEEK.lifts - n.lift);
  for (let k = n.either; k > 0 && cardio + lifts > 0; k--) if (lifts > cardio) lifts--; else cardio--;
  return { total: items.length, ...n, needCardio: cardio, needLifts: lifts, short: Math.max(cardio + lifts, WEEK.workouts - items.length, 0) };
}

// The workouts of weekday n that count: the first two, and any day pass.
function countedOn(items, n) {
  let real = 0;
  return items.filter(x => spDayNumber(x.end) === n && (x.via === "day_pass" || ++real <= WEEK.perDay));
}

// Every week from Jan 4 (at most LOOKBACK_WEEKS back) to this one.
// → { dues: [{ day, deadline, payableUntil, paid }], week: { counted, weekend } }
export function runWeeks({ now, items, skipDays = new Map(), weights, goalKg }) {
  const today = spDayNumber(now), thisMonday = mondayOf(today);
  const skipped = n => (skipDays.has(n) ? { start: skipDays.get(n), end: skipDays.get(n), cardio: true, lift: false, via: "skip" } : null);
  const dues = [];
  const first = Math.max(V5_FROM_DAY, thisMonday - 7 * LOOKBACK_WEEKS);
  let ahead = countedOn(items, first - 1)[0] ?? null;   // a Sunday workout, for Monday
  let week = null;
  for (let monday = first; monday <= thisMonday; monday += 7) {
    const counted = ahead ? [ahead] : [];
    for (let d = monday; d <= Math.min(monday + 4, today); d++) {
      const list = countedOn(items, d);
      counted.push(...list);
      let own = ahead ?? list.shift() ?? null;
      ahead = list.shift() ?? null;
      if (!own && (own = skipped(d))) counted.push(own);
      dues.push({ day: d, deadline: spAt(d, WORKOUT_HOUR), payableUntil: spAt(d + 1), needsCardio: false, paid: own && { at: own.end, via: own.via, cardio: own.cardio, lift: own.lift } });
    }
    const sat = monday + 5, sun = monday + 6;
    let weekend = null;
    if (today >= sat) {
      const { short } = tally(counted);
      const weight = weightCheck(weights, sat - 1, goalKg);
      const wantsCardio = !weight.exempt && !(skipDays.has(sat - 1) && weight.friday === null);
      const owed = Math.min(2, short + (wantsCardio ? 1 : 0));
      // No daily limit here: a third workout can still be the cardio that's owed.
      const on = n => items.filter(x => spDayNumber(x.end) === n);
      const satItems = on(sat), sunItems = on(sun);
      if (!satItems.length && skipped(sat)) satItems.push(skipped(sat));
      const pool = [...satItems, ...sunItems];
      const openers = [];
      const take = (from, ok) => { const x = from.find(y => pool.includes(y) && ok(y)); if (x) { pool.splice(pool.indexOf(x), 1); openers.push(x); } return x ?? null; };
      const any = () => true, needed = x => !wantsCardio || x.cardio || openers.some(o => o.cardio);
      let satOpen = null, sunOpen = null;
      if (owed === 1) satOpen = sunOpen = take([...satItems, ...sunItems], needed);
      if (owed === 2) { satOpen = take(satItems, any); sunOpen = take([...satItems, ...sunItems], needed); }
      weekend = {
        saturday: sat, weight, short, wantsCardio, owed,
        done: openers.map(x => ({ at: x.end, via: x.via, cardio: x.cardio, lift: x.lift })),
        due: owed > 0 && !(today === sat ? satOpen : sunOpen),
        tomorrowToo: owed === 2 && today === sat && !sunOpen,
        // Does the workout that's due have to be cardio?
        dueCardio: wantsCardio && !openers.some(o => o.cardio) && (owed === 1 || today === sun),
      };
      ahead = sunItems.find(x => pool.includes(x)) ?? null;
    }
    week = { monday, counted, weekend };
  }
  return { dues, week };
}

// Reading since Friday 18:00 before `monday`, in minutes.
export function readingFor(monday, reading, now) {
  const from = spAt(monday - 3, READ_WEEK_FROM_HOUR), to = Math.min(now, spAt(monday + 5));
  let ms = 0;
  for (const r of reading?.sessions || []) ms += Math.max(0, Math.min(r.end, to) - Math.max(r.start, from));
  return Math.floor(ms / MIN);
}
// What weekday n needs by then: 15 min per day of the week so far (Friday adds nothing), less the skipped days.
export function readingNeeded(n, skipDays = new Map()) {
  let days = 0;
  for (let d = mondayOf(n); d <= n && d < mondayOf(n) + READ_DAYS; d++) if (!skipDays.has(d)) days++;
  return days * READ_PER_DAY;
}

// Same inputs and answer as dailyChecks (lib/checks.js), plus `week` and `readingNext`.  (now ≥ V5_FROM)
export function weeklyChecks({ now, policy, sessions = [], passTimes = [], brushes = [], weights = [], reading = null, skip = null }) {
  const today = spDayNumber(now), wd = weekdayOf(today), weekday = wd >= 1 && wd <= 5;
  const items = workoutItems(now, sessions, passTimes);
  const { dues, week } = runWeeks({ now, items, skipDays: skip?.days, weights, goalKg: policy.weightGoalKg });
  const todayDue = weekday ? dues.find(d => d.day === today) : null;
  const open = todayDue && !todayDue.paid && now >= todayDue.deadline ? todayDue : null;
  const workoutAt = spAt(today, WORKOUT_HOUR), eveningAt = spAt(today, CHECK_HOUR);
  const w = week.weekend, opensAt = spAt(today, policy.nightEndHourSP);

  const friday = wd === 5, weighedToday = firstWeightOn(weights, today);

  let readingGate = null;
  if (weekday) {
    const minutes = readingFor(mondayOf(today), reading, now), needed = readingNeeded(today, skip?.days);
    readingGate = { minutes, needed, met: minutes >= needed };
  }
  // From Friday 18:00: what's already read for next week.
  const readingNext = now >= spAt(mondayOf(today) + 4, READ_WEEK_FROM_HOUR) ? readingFor(mondayOf(today) + 7, reading, now) : null;

  const count = countBrushes(now, brushes);
  const evening = { count, needed: EVENING_BRUSHES, from: iso(eveningAt), checked: now >= eveningAt, met: now < eveningAt || count >= EVENING_BRUSHES };

  // What locks the Mac right now, most urgent first.
  const locks = [];
  if (friday && !weighedToday) locks.push({ reason: "weight_not_logged" });
  if (readingGate && !readingGate.met) locks.push({ reason: "reading_short" });
  if (open) locks.push({ reason: "workout_due", since: open.deadline });
  if (w?.due && now >= opensAt) locks.push({ reason: w.dueCardio ? "weekend_cardio_due" : "weekend_workout_due", since: opensAt });
  if (!evening.met) locks.push({ reason: "evening_brush_missing" });
  if (skip?.active) locks.length = 0;

  // The workout rule, for passes.
  const workoutLock = locks.find(l => l.since !== undefined) || null;
  let next = today;
  if (!weekday || todayDue.paid || now >= workoutAt) do next++; while ([0, 6].includes(weekdayOf(next)));
  const lastPaid = [...dues].reverse().find(d => d.paid)?.paid ?? null;
  const compliance = workoutLock
    ? { compliant: false, until: iso(workoutLock.since), via: null }
    : { compliant: true, until: iso(spAt(next, WORKOUT_HOUR)), via: (todayDue?.paid || w?.done.at(-1) || lastPaid)?.via ?? "workout" };

  // For the partner's emails: the weekdays of the last weeks, the ones under the old rules included.
  const old = V5_FROM_DAY - today < -21 ? [] : weekdayDues(V5_FROM - 1, items.filter(x => x.end < V5_FROM), skip?.days);
  const missed = missedSince(now, [...old, ...dues], items);
  const owedSince = skip?.active ? null : missed ?? workoutLock?.since ?? null;
  const escalation = { compliant: owedSince === null, since: iso(owedSince), via: compliance.via ?? items.at(-1)?.via ?? null };

  // A heads-up an hour before each check (only while nothing locks the Mac).
  let notice = null;
  if (!locks.length && !skip?.active) {
    if (todayDue && !todayDue.paid && now >= spAt(today, WORKOUT_HOUR - 1) && now < workoutAt) {
      notice = `At ${WORKOUT_HOUR}:00 the Mac locks until you do a workout (${WORKOUT.minMinutes}+ min).`;
    } else if (now >= spAt(today, NOTICE_HOUR) && now < eveningAt && count < EVENING_BRUSHES) {
      notice = `At ${CHECK_HOUR}:00 the Mac locks until you brush your teeth (${count} of ${EVENING_BRUSHES} so far).`;
    }
  }

  const real = items.filter(x => x.via !== "day_pass");
  const paidOut = p => p && { ...p, at: iso(p.at) };
  return {
    v5: true, locks, compliance, escalation,
    today: todayDue && { day: dayKey(today), checkAt: iso(todayDue.deadline), needsCardio: false, paid: paidOut(todayDue.paid) },
    open: open && { day: dayKey(today), since: iso(open.deadline), needsCardio: false, payableUntil: iso(open.payableUntil) },
    week: { monday: dayKey(week.monday), ...tally(week.counted) },
    weekend: w && { ...w, saturday: dayKey(w.saturday), from: iso(opensAt), done: w.done.map(paidOut) },
    weighIn: friday ? { needed: true, kg: weighedToday?.kg ?? null, at: iso(weighedToday?.at ?? null) } : { needed: false },
    readingGate, readingNext, evening, notice,
    lastWorkout: iso(real.at(-1)?.end ?? null),
    lastCardio: iso(real.filter(x => x.cardio).at(-1)?.end ?? null),
    // The answer can change at 11:00 and at 20:00 (for the lease).
    nextChangeAt: [weekday ? workoutAt : 0, eveningAt].find(t => now < t) ?? null,
  };
}
