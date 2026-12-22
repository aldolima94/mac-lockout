// The daily checks from Mon Dec 7 2026 (lib/checks.js), through decide().

import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, effectivePolicy, workoutEndsFor, MIN, HOUR } from "../lib/rules.js";
import { readWeight, mergeWeights, weightCheck, V4_FROM } from "../lib/checks.js";
import { requestDayPass, confirmDayPass, settlePasses } from "../lib/passes.js";
import { weekendBank, weekendText } from "../lib/weekend.js";
import { trackUsage } from "../lib/usage.js";
import { spDayNumber } from "../lib/time.js";

// São Paulo wall-clock time → ms (UTC-3 all year).  sp("2026-12-08 07:00")
const sp = s => Date.parse(`${s.replace(" ", "T")}:00-03:00`);
const iso = s => new Date(sp(s)).toISOString();
const policy = effectivePolicy(null, 0);
// Week of Mon Dec 7 2026; the Friday before is Dec 4, the next Monday Dec 14.
const [MON, TUE, WED, THU, FRI, SAT, SUN, MON2] = ["07", "08", "09", "10", "11", "12", "13", "14"].map(d => `2026-12-${d}`);
const PREV_FRI = "2026-12-04";
const DAYS = [MON, TUE, WED, THU, FRI, SAT, SUN, MON2];

// A session ending at `end` (São Paulo), `minutes` long, `elevated` of them above 120 bpm.
const session = (end, minutes = 35, elevated = 0) =>
  ({ start: new Date(sp(end) - minutes * MIN).toISOString(), end: iso(end), durationMin: minutes, elevatedMin: elevated });
const cardio = end => session(end, 35, 15);
const lift = end => session(end, 45, 3);
const brush = s => ({ start: iso(s), end: new Date(sp(s) + 150_000).toISOString() });
// Two brushes every day (07:30 and 19:00), so brushing never gets in the way unless a test wants it to.
const BRUSHES = DAYS.flatMap(d => [brush(`${d} 07:30`), brush(`${d} 19:00`)]);
const weight = (s, kg) => ({ at: sp(s), kg });
// Friday weigh-ins: down from last Friday unless a test says otherwise.
const WEIGHTS = [weight(`${PREV_FRI} 07:00`, 95.6), weight(`${FRI} 07:00`, 95.2)];
// An hour of Books reading on Monday (the weekend's reading gate).
const READING = { sessions: [{ start: sp(`${MON} 12:00`), end: sp(`${MON} 13:00`) }] };

// A normal start to the week: cardio Monday and Wednesday, a lift Tuesday.
const MON_WED = [cardio(`${MON} 07:00`), lift(`${TUE} 07:00`), cardio(`${WED} 07:00`)];

const D = (now, o = {}) => decide({
  now: sp(now), sessions: o.sessions || [], passes: o.passes || [],
  brushes: o.brushes || BRUSHES, weights: o.weights || WEIGHTS, reading: o.reading || READING, usage: o.usage || null,
});
const why = (now, o) => { const d = D(now, o); return d.allowed ? "allowed" : d.reason; };

test("the daily checks start Mon Dec 7 2026 at 00:00 São Paulo", () => {
  assert.equal(new Date(V4_FROM).toISOString(), "2026-12-07T03:00:00.000Z");
  assert.equal(D("2026-12-06 12:00", { sessions: [cardio("2026-12-06 09:00")] }).checks, null);   // still the 48 h rule
  const d = D(`${MON} 12:00`);
  assert.ok(d.checks);
  assert.equal(d.allowed, true);                       // no workout needed before 20:00
  assert.equal(d.checks.today.needsCardio, true);      // no cardio on Fri Dec 4
});

test("a workout of any kind lasts 30+ min; cardio has 10+ of them above 120 bpm", () => {
  const at = `${TUE} 20:00`;
  const prior = [cardio(`${MON} 07:00`)];
  assert.equal(why(at, { sessions: [...prior, session(`${TUE} 07:00`, 29, 20)] }), "workout_due");
  assert.equal(why(at, { sessions: [...prior, session(`${TUE} 07:00`, 30, 0)] }), "allowed");
  assert.equal(why(`${MON} 20:00`, { sessions: [session(`${MON} 07:00`, 40, 9.9)] }), "cardio_due");
  assert.equal(why(`${MON} 20:00`, { sessions: [session(`${MON} 07:00`, 30, 10)] }), "allowed");
});

test("no workout by 20:00 → locked until one; cardio when it's due", () => {
  assert.equal(why(`${MON} 19:59`), "allowed");
  const d = D(`${MON} 20:00`);
  assert.equal(d.reason, "cardio_due");
  assert.deepEqual(d.compliance, { compliant: false, until: iso(`${MON} 20:00`), via: null });
  assert.equal(why(`${MON} 21:30`, { sessions: [lift(`${MON} 21:00`)] }), "cardio_due");   // a lift doesn't do when cardio is due
  assert.equal(why(`${MON} 22:00`, { sessions: [lift(`${MON} 21:00`), cardio(`${MON} 21:50`)] }), "allowed");
});

test("one workout counts for one weekday: training only at night locks every evening at 20:00", () => {
  const sessions = [cardio(`${MON} 21:00`), lift(`${TUE} 21:00`), cardio(`${WED} 21:00`)];
  assert.equal(why(`${MON} 21:10`, { sessions }), "allowed");          // Monday's, paid late
  assert.equal(why(`${TUE} 12:00`, { sessions }), "allowed");
  assert.equal(why(`${TUE} 20:00`, { sessions }), "workout_due");      // Monday's 21:00 workout isn't Tuesday's too
  assert.equal(why(`${TUE} 21:10`, { sessions }), "allowed");
  assert.equal(why(`${WED} 20:00`, { sessions }), "cardio_due");       // Tuesday was a lift
  assert.equal(why(`${WED} 21:10`, { sessions }), "allowed");
});

test("a workout after 20:00 counts for the next weekday when tonight was already done", () => {
  const sessions = [cardio(`${MON} 07:00`), lift(`${MON} 21:00`)];
  const d = D(`${TUE} 20:00`, { sessions });
  assert.equal(d.allowed, true);
  assert.equal(d.checks.today.paid.at, iso(`${MON} 21:00`));
  // …but one before 20:00 never counts for tomorrow.
  assert.equal(why(`${TUE} 20:00`, { sessions: [cardio(`${MON} 07:00`), lift(`${MON} 09:00`)] }), "workout_due");
});

test("a missed night can be paid until midnight, then it's dropped: never two workouts on one day", () => {
  assert.equal(why(`${MON} 23:00`), "cardio_due");
  assert.equal(why(`${TUE} 07:45`), "allowed");                        // Monday is gone
  const d = D(`${TUE} 12:00`, { sessions: [cardio(`${TUE} 07:50`)] });
  assert.equal(d.checks.open, null);
  assert.equal(d.checks.today.paid.at, iso(`${TUE} 07:50`));            // the morning run is Tuesday's own
  assert.equal(why(`${TUE} 20:00`, { sessions: [cardio(`${TUE} 07:50`)] }), "allowed");
  assert.equal(why(`${TUE} 20:00`), "cardio_due");
});

test("the partner's clock keeps running over missed days until a workout, a pass or a skip", () => {
  const e = (now, o) => D(now, o).checks.escalation;
  assert.equal(e(`${MON} 19:00`).compliant, true);
  assert.deepEqual([e(`${MON} 20:00`).compliant, e(`${MON} 20:00`).since], [false, iso(`${MON} 20:00`)]);
  assert.equal(e(`${TUE} 07:00`).since, iso(`${MON} 20:00`));           // unlocked, still counted
  assert.equal(e(`${WED} 09:00`).since, iso(`${MON} 20:00`));           // two in a row: from the first
  assert.equal(e(`${WED} 09:00`, { sessions: [lift(`${WED} 08:00`)] }).compliant, true);
});

test("cardio every other weekday: M/W/F cardio, Tu/Th lifting never locks", () => {
  const sessions = [cardio(`${MON} 07:00`), lift(`${TUE} 07:00`), cardio(`${WED} 07:00`), lift(`${THU} 07:00`), cardio(`${FRI} 07:00`),
    cardio(`${SAT} 09:00`), lift(`${MON2} 07:00`)];
  for (const d of [MON, TUE, WED, THU, FRI, MON2]) assert.equal(why(`${d} 21:00`, { sessions }), "allowed", d);
  // Two lifts in a row: the second day needs cardio.
  assert.equal(why(`${WED} 20:00`, { sessions: [cardio(`${MON} 07:00`), lift(`${TUE} 07:00`), lift(`${WED} 07:00`)] }), "cardio_due");
});

test("weekend cardio never counts as Monday's cardio", () => {
  const week = [...MON_WED, cardio(`${THU} 07:00`), lift(`${FRI} 07:00`)];
  const sessions = [...week, cardio(`${SAT} 09:00`), cardio(`${SUN} 09:00`), lift(`${MON2} 07:00`)];
  assert.equal(why(`${MON2} 20:00`, { sessions }), "cardio_due");     // Friday had no cardio
  assert.equal(why(`${MON2} 20:00`, { sessions: [...sessions, cardio(`${MON2} 18:00`)] }), "allowed");
  // A workout after Sunday 20:00 is Monday's workout (cardio or not).
  assert.equal(why(`${MON2} 20:00`, { sessions: [...week, cardio(`${SAT} 09:00`), cardio(`${SUN} 21:00`)] }), "allowed");
});

test("Friday: locked until today's weight reaches the server", () => {
  const sessions = [...MON_WED, cardio(`${THU} 07:00`)];
  assert.equal(why(`${FRI} 08:00`, { sessions, weights: [WEIGHTS[0]] }), "weight_not_logged");
  assert.equal(why(`${FRI} 08:00`, { sessions }), "allowed");
  assert.equal(why(`${THU} 08:00`, { sessions: MON_WED, weights: [] }), "allowed");   // only Fridays
  // The morning brush still comes first.
  assert.equal(why(`${FRI} 08:00`, { sessions, weights: [], brushes: [] }), "not_brushed_today");
});

test("weekend: a cardio from Saturday 00:00, unless Friday's weight is under 85 kg or below last Friday's", () => {
  const week = [...MON_WED, cardio(`${THU} 07:00`), lift(`${FRI} 07:00`)];
  const w = (fri, last) => [...(last === null ? [] : [weight(`${PREV_FRI} 07:00`, last)]), weight(`${FRI} 07:00`, fri)];
  assert.equal(why(`${SAT} 09:00`, { sessions: week, weights: w(95.2, 95.6) }), "allowed");       // down 0.4
  assert.equal(why(`${SAT} 09:00`, { sessions: week, weights: w(95.6, 95.2) }), "weekend_cardio_due");
  assert.equal(why(`${SAT} 09:00`, { sessions: week, weights: w(95.2, 95.2) }), "weekend_cardio_due");   // the same isn't a loss
  assert.equal(why(`${SAT} 09:00`, { sessions: week, weights: w(85.0, null) }), "allowed");        // at the goal
  assert.equal(why(`${SAT} 09:00`, { sessions: week, weights: w(85.1, null) }), "weekend_cardio_due");
  // The first reading of a Friday counts.
  assert.equal(why(`${SAT} 09:00`, { sessions: week, weights: [...w(95.8, 95.6), weight(`${FRI} 21:00`, 95.0)] }), "weekend_cardio_due");
  // Friday-night cardio doesn't count for the weekend; one from Saturday does, for Sunday too.
  const heavy = w(96, 95);
  assert.equal(why(`${SAT} 09:00`, { sessions: [...week, cardio(`${FRI} 23:00`)], weights: heavy }), "weekend_cardio_due");
  assert.equal(why(`${SUN} 09:00`, { sessions: [...week, cardio(`${SAT} 08:00`)], weights: heavy }), "allowed");
  assert.equal(why(`${SAT} 09:00`, { sessions: [...week, lift(`${SAT} 08:00`)], weights: heavy }), "weekend_cardio_due");
  const d = D(`${SAT} 09:00`, { sessions: week, weights: heavy });
  assert.equal(d.compliance.compliant, false);                         // the partner's emails cover the weekend too
  assert.equal(d.compliance.until, iso(`${SAT} 06:00`));               // from when the Mac opens
  assert.equal(D(`${SAT} 03:00`, { sessions: week, weights: heavy }).compliance.compliant, true);
});

test("a missed Friday doesn't carry into the weekend; no weight loss still needs a cardio", () => {
  const sessions = [...MON_WED, cardio(`${THU} 07:00`)];
  const weights = [weight(`${PREV_FRI} 07:00`, 95), weight(`${FRI} 07:00`, 96)];
  assert.equal(why(`${FRI} 21:00`, { sessions, weights }), "workout_due");
  assert.equal(why(`${SAT} 08:00`, { sessions, weights }), "weekend_cardio_due");
  assert.equal(why(`${SAT} 09:00`, { sessions: [...sessions, cardio(`${SAT} 08:30`)], weights }), "allowed");
  assert.equal(why(`${SAT} 09:00`, { sessions }), "allowed");           // weight down: nothing owed
  assert.equal(why(`${MON2} 08:00`, { sessions }), "allowed");
});

test("reading gate: 1 h of Books since Monday 00:00, the weekend included", () => {
  const sessions = [...MON_WED, cardio(`${THU} 07:00`), lift(`${FRI} 07:00`)];
  const r = (...s) => ({ sessions: s });
  const wed40 = { start: sp(`${WED} 21:00`), end: sp(`${WED} 21:40`) };
  assert.equal(why(`${SAT} 09:00`, { sessions, reading: r(wed40) }), "reading_short");
  assert.equal(why(`${SAT} 09:30`, { sessions, reading: r(wed40, { start: sp(`${SAT} 09:00`), end: sp(`${SAT} 09:20`) }) }), "allowed");
  // Last week's reading doesn't count.
  assert.equal(why(`${SAT} 09:00`, { sessions, reading: r({ start: sp("2026-12-05 10:00"), end: sp("2026-12-05 12:00") }) }), "reading_short");
  // Weekdays have no gate.
  assert.equal(why(`${FRI} 09:00`, { sessions, reading: r() }), "allowed");
  assert.deepEqual(D(`${SAT} 09:00`, { sessions, reading: r(wed40) }).checks.readingGate, { minutes: 40, needed: 60, met: false });
});

test("two brushes by 20:00, every day", () => {
  const sessions = [...MON_WED, cardio(`${THU} 07:00`), cardio(`${FRI} 07:00`), cardio(`${SAT} 09:00`)];
  const one = d => [brush(`${d} 07:30`)];
  assert.equal(why(`${MON} 19:59`, { sessions, brushes: one(MON) }), "allowed");
  assert.equal(why(`${MON} 20:00`, { sessions, brushes: one(MON) }), "evening_brush_missing");
  assert.equal(why(`${MON} 20:10`, { sessions, brushes: [...one(MON), brush(`${MON} 20:05`)] }), "allowed");
  assert.equal(why(`${SAT} 20:00`, { sessions, brushes: one(SAT) }), "evening_brush_missing");
  // A brush under 2 minutes doesn't count; a workout lock comes first.
  assert.equal(why(`${MON} 20:10`, { sessions, brushes: [...one(MON), { start: iso(`${MON} 20:05`), end: iso(`${MON} 20:06`) }] }), "evening_brush_missing");
  assert.equal(why(`${TUE} 20:00`, { sessions: [cardio(`${MON} 07:00`)], brushes: one(TUE) }), "workout_due");
});

test("a day pass counts as one workout, cardio included, from when it activates", () => {
  const sessions = [];
  const ctx = now => ({ now, policy, workoutEnds: workoutEndsFor(sessions, now) });
  // Not while nothing is due.
  let d = D(`${MON} 12:00`);
  let r = requestDayPass([], ctx(sp(`${MON} 12:00`)), { reason: "sick", compliance: { ...d.compliance, until: Date.parse(d.compliance.until) }, id: "a", token: "t" });
  assert.match(r.error, /No workout is due right now \(next check Mon, Dec 7, 6:00 PM NY\)/);
  // Monday 20:00, locked: request → confirm → active an hour later.
  d = D(`${MON} 20:00`);
  r = requestDayPass([], ctx(sp(`${MON} 20:00`)), { reason: "sick", compliance: { ...d.compliance, until: Date.parse(d.compliance.until) }, id: "a", token: "t" });
  assert.equal(r.error, undefined);
  const c = confirmDayPass(r.passes, ctx(sp(`${MON} 20:35`)), "t");
  assert.match(c.message, /counts as one workout \(cardio or lift, whichever you need\) at Mon, Dec 7, 7:05 PM NY/);
  assert.equal(c.pass.endsAt, c.pass.activatesAt);
  assert.equal(why(`${MON} 21:04`, { passes: c.passes }), "cardio_due");
  assert.equal(why(`${MON} 21:05`, { passes: c.passes }), "allowed");
  // It counted as cardio: Tuesday doesn't need cardio, but needs its own workout.
  d = D(`${TUE} 12:00`, { passes: c.passes });
  assert.equal(d.checks.today.needsCardio, false);
  assert.equal(why(`${TUE} 20:00`, { passes: c.passes }), "workout_due");
  assert.equal(why(`${TUE} 20:00`, { passes: c.passes, sessions: [lift(`${TUE} 07:00`)] }), "allowed");
  // The scheduler tells you once.
  const s = settlePasses(c.passes, ctx(sp(`${MON} 21:10`)));
  assert.deepEqual(s.notices.map(n => n.type), ["day-active"]);
});

test("the heads-up at 19:00, and the lease stops at 20:00", () => {
  const sessions = [cardio(`${MON} 07:00`)];
  const one = [brush(`${TUE} 07:30`)];
  assert.equal(D(`${TUE} 18:59`, { sessions, brushes: one }).checks.notice, null);
  assert.equal(D(`${TUE} 19:00`, { sessions, brushes: one }).checks.notice,
    "At 20:00 the Mac locks until you do a workout (30+ min) and brush your teeth (1 of 2 so far).");
  assert.equal(D(`${WED} 19:30`, { sessions: [...sessions, lift(`${TUE} 07:00`)], brushes: [brush(`${WED} 07:30`), brush(`${WED} 12:00`)] }).checks.notice,
    "At 20:00 the Mac locks until you do a cardio workout (30+ min, 10+ of them above 120 bpm).");
  assert.equal(D(`${TUE} 19:30`, { sessions: [...sessions, lift(`${TUE} 07:00`)] }).checks.notice, null);   // nothing missing
  assert.equal(D(`${TUE} 19:50`, { sessions, brushes: one }).leaseSeconds, 600);
  assert.equal(D(`${TUE} 12:00`, { sessions }).leaseSeconds, 15 * 60);
});

test("the dev override, the night and the morning brush still come first", () => {
  assert.equal(why(`${MON} 23:30`), "nightly_lockout");
  assert.equal(why(`${TUE} 08:00`, { brushes: [] }), "not_brushed_today");
  const d = decide({ now: sp(`${MON} 21:00`), sessions: [], brushes: BRUSHES, devRecovery: true, override: { until: sp(`${MON} 22:00`) } });
  assert.equal(d.allowed, true);
  assert.equal(d.devOverride.wouldOtherwiseBe.reason, "cardio_due");
});

test("weights: checked before they're stored", () => {
  const now = sp(`${FRI} 07:00`);
  assert.deepEqual(readWeight({ kg: "95,24", now, weights: [] }).reading, { at: now, kg: 95.2 });
  assert.match(readWeight({ kg: "abc", now, weights: [] }).error, /between 30 and 300/);
  assert.match(readWeight({ kg: 95, at: new Date(now + HOUR).toISOString(), now, weights: [] }).error, /future/);
  const prev = [weight(`${PREV_FRI} 07:00`, 95.6)];
  assert.match(readWeight({ kg: 59.2, now, weights: prev }).error, /36\.4 kg away from your last reading \(95\.6 kg\)/);
  assert.equal(readWeight({ kg: 59.2, now, weights: prev, force: true }).reading.kg, 59.2);
  const merged = mergeWeights(prev, { at: now, kg: 95.2 }, now);
  assert.equal(merged.length, 2);
  assert.equal(mergeWeights(merged, { at: now + 30_000, kg: 95.1 }, now).length, 2);   // same reading, resent
  assert.deepEqual(weightCheck(merged, spDayNumber(now), 85), { friday: 95.2, lastFriday: 95.6, goalKg: 85, underGoal: false, lost: true, exempt: true });
});

test("weekend time from Dec 7: off the Mac 10:00–23:30 and reading, nothing for brushing or streaks", () => {
  const pool = (now, o = {}) => weekendBank({ now: sp(now), policy, workoutEnds: o.ends || [], brushes: o.brushes || [], usage: o.usage || null, reading: o.reading || null });
  let w = pool(`${MON} 23:59`);
  assert.equal(w.offMin, 13 * 60 + 30);                          // 10:00–23:30
  w = pool(`${SAT} 08:00`, { brushes: BRUSHES, ends: [MON, TUE, WED].map(d => sp(`${d} 07:00`)) });
  assert.deepEqual([w.brushMin, w.streakMin, w.totalMin], [0, 0, 16 * 60]);
  // At the Mac every weekday 10:00–23:30: reading is all there is, and the weekend's reading adds to it.
  let u = null;
  for (const d of [MON, TUE, WED, THU, FRI]) {
    let last = null;
    for (let t = sp(`${d} 10:00`); t <= sp(`${d} 23:30`); t += MIN) {
      u = trackUsage(u, { now: t, userPresent: true, idleSeconds: 0, last, spending: false, policy });
      last = { at: t, userPresent: true, idleSeconds: 0 };
    }
  }
  w = pool(`${SAT} 13:00`, { usage: u, reading: { sessions: [{ start: sp(`${MON} 12:00`), end: sp(`${MON} 13:00`) }, { start: sp(`${SAT} 12:00`), end: sp(`${SAT} 12:30`) }] } });
  assert.deepEqual([w.offMin, w.readMin, w.totalMin], [0, 90, 90]);
  assert.equal(weekendText(w), "Weekend time: 1h 30m left\n  used 0m of 1h 30m (at most 16h)\n  0m off the Mac + 1h 30m reading");
});
