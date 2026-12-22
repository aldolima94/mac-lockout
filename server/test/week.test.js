// The weekly rules from Mon Jan 4 2027 (lib/week.js): through decide(), then the handlers.

import { test } from "node:test";
import assert from "node:assert/strict";
import { clock, emails, resetMemory } from "./memory.js";
import { decide, effectivePolicy, MIN } from "../lib/rules.js";
import { V5_FROM, tally, readingNeeded } from "../lib/week.js";
import { statusText } from "../lib/status.js";
import { requestDayPass, confirmDayPass } from "../lib/passes.js";
import { dayFromKey } from "../lib/time.js";

const sp = s => Date.parse(`${s.replace(" ", "T")}:00-03:00`);
const iso = s => new Date(sp(s)).toISOString();
const policy = effectivePolicy(null, 0);
// The second week under the new rules, so the week before is a normal one.
const [MON, TUE, WED, THU, FRI, SAT, SUN, MON2] = [11, 12, 13, 14, 15, 16, 17, 18].map(d => `2027-01-${d}`);
const PREV_FRI = "2027-01-08", PREV_SUN = "2027-01-10";

const session = (end, minutes, elevatedMin, o = {}) => ({ start: new Date(sp(end) - minutes * MIN).toISOString(), end: iso(end), durationMin: minutes, elevatedMin, ...o });
const cardio = end => session(end, 35, 15);
const walk = end => session(end, 35, 0);                       // a workout, neither cardio nor a lift
const lift = end => ({ id: end, start: new Date(sp(end) - 45 * MIN).toISOString(), end: iso(end), durationMin: 45, sets: 9 });
const brush = s => ({ start: iso(s), end: new Date(sp(s) + 150_000).toISOString() });
const BRUSHES = [MON, TUE, WED, THU, FRI, SAT, SUN, MON2].flatMap(d => [brush(`${d} 06:10`), brush(`${d} 19:00`)]);
const weight = (d, kg) => ({ at: sp(`${d} 07:00`), kg });
const LOST = [weight(PREV_FRI, 95.6), weight(FRI, 95.2)], GAINED = [weight(PREV_FRI, 95.2), weight(FRI, 95.6)];
const read = (from, minutes) => ({ start: sp(from), end: sp(from) + minutes * MIN });
const READ = { sessions: [read(`${PREV_SUN} 15:00`, 60), read(`${SUN} 20:00`, 60)] };

const D = (now, o = {}) => decide({ now: sp(now), sessions: o.s || [], lifts: o.l || [], passes: o.passes || [], skips: o.skips || [],
  brushes: BRUSHES, weights: o.weights || LOST, reading: o.reading || READ, usage: o.usage || null });
const why = (now, o) => { const d = D(now, o); return d.allowed ? "allowed" : d.reason; };
const skipOf = (at, until) => ({ id: "s", token: "t", kind: "skip", reason: "flu", requestedAt: sp(at), approvedAt: sp(at), until: sp(until) });
// Pads the week out: cardio Mon and Wed, lifts Tue and Thu, all early.
const FOUR = { s: [cardio(`${MON} 08:00`), cardio(`${WED} 08:00`)], l: [lift(`${TUE} 08:00`), lift(`${THU} 08:00`)] };
const FULL = { s: [...FOUR.s, walk(`${FRI} 08:00`)], l: FOUR.l };

test("the weekly rules start Mon Jan 4 2027 at 00:00 São Paulo", () => {
  assert.equal(new Date(V5_FROM).toISOString(), "2027-01-04T03:00:00.000Z");
  assert.equal(D("2027-01-03 12:00").checks.v5, undefined);
  assert.equal(D("2027-01-04 12:00").checks.v5, true);
});

test("weekdays: one workout by 11:00 or locked until one; dropped at midnight", () => {
  assert.equal(why(`${TUE} 10:59`), "allowed");
  assert.ok(D(`${TUE} 10:50`).leaseSeconds <= 600);
  const d = D(`${TUE} 11:00`);
  assert.deepEqual([d.reason, d.compliance], ["workout_due", { compliant: false, until: iso(`${TUE} 11:00`), via: null }]);
  for (const o of [{ s: [cardio(`${TUE} 12:00`)] }, { s: [walk(`${TUE} 12:00`)] }, { l: [lift(`${TUE} 12:00`)] }]) assert.equal(why(`${TUE} 12:05`, o), "allowed");
  assert.equal(why(`${TUE} 12:05`, { s: [session(`${TUE} 12:00`, 29, 20)] }), "workout_due");
  assert.equal(why(`${WED} 08:00`), "allowed");
  // Wednesday owes one workout, not two.
  assert.equal(why(`${WED} 11:30`, { s: [cardio(`${WED} 07:00`)] }), "allowed");
});

test("two workouts a day count: the second is tomorrow's, never further ahead", () => {
  const two = [cardio(`${MON} 07:00`), walk(`${MON} 18:00`)];
  assert.equal(why(`${TUE} 13:00`, { s: two }), "allowed");
  assert.equal(why(`${WED} 11:00`, { s: two }), "workout_due");
  assert.equal(why(`${WED} 11:00`, { s: [...two, walk(`${MON} 20:00`)] }), "workout_due");       // a third doesn't count
  assert.equal(D(`${MON} 21:00`, { s: [...two, walk(`${MON} 20:00`)] }).checks.week.total, 2);
  // One ahead, one workout a day keeps you one ahead.
  assert.equal(why(`${WED} 13:00`, { s: [...two, cardio(`${TUE} 18:00`)] }), "allowed");
  // An evening workout is today's own if today had none.
  assert.equal(why(`${TUE} 11:00`, { s: [cardio(`${MON} 19:00`)] }), "workout_due");
});

test("Sunday can cover Monday", () => {
  const s = [...FULL.s, walk(`${SUN} 17:00`)];
  assert.equal(why(`${MON2} 12:00`, { ...FULL, s }), "allowed");
  assert.equal(D(`${MON2} 12:00`, { ...FULL, s }).checks.week.total, 1);
  assert.equal(why(`${MON2} 12:00`, { ...FULL, s: [...FULL.s, walk(`${SAT} 17:00`)] }), "workout_due");   // Saturday doesn't
  // Not when the weekend needed it; a second one then does.
  const owed = { weights: GAINED, l: FULL.l };
  assert.equal(why(`${MON2} 12:00`, { ...owed, s: [...FULL.s, cardio(`${SUN} 10:00`)] }), "workout_due");
  assert.equal(why(`${MON2} 12:00`, { ...owed, s: [...FULL.s, cardio(`${SUN} 10:00`), walk(`${SUN} 17:00`)] }), "allowed");
});

test("the week's count: 5 workouts, 2+ cardio, 2+ lifts; passes and skips fill either", () => {
  const x = (kinds) => tally(kinds.split("").map(k => ({ c: { cardio: true, via: "workout" }, l: { lift: true, cardio: true, via: "workout" }, o: { via: "workout" }, p: { via: "day_pass", cardio: true } })[k]));
  const short = Object.fromEntries(["", "ccllo", "ccccc", "lllll", "cclll", "ccpco", "cclp", "ppppp", "cppll", "cl", "ccll", "ooooo", "ccccccc", "pp"].map(k => [k, x(k).short]));
  assert.deepEqual(short, { "": 5, ccllo: 0, ccccc: 2, lllll: 2, cclll: 0, ccpco: 1, cclp: 1, ppppp: 0, cppll: 0, cl: 3, ccll: 1, ooooo: 4, ccccccc: 2, pp: 3 });
  const o = x("ccpco");
  assert.deepEqual([o.needCardio, o.needLifts], [0, 1]);
  // A miss made up within the week owes nothing.
  assert.equal(D(`${SAT} 08:00`, { s: [cardio(`${MON} 08:00`), cardio(`${WED} 08:00`), walk(`${WED} 18:00`)], l: [lift(`${THU} 08:00`), lift(`${FRI} 08:00`)] }).checks.weekend.owed, 0);
});

test("weekend: nothing owed → open, no reading or cardio needed", () => {
  assert.equal(why(`${SAT} 07:00`, { ...FULL, reading: { sessions: [read(`${PREV_SUN} 15:00`, 60)] } }), "allowed");
  assert.equal(why(`${SUN} 12:00`, FULL), "allowed");
});

test("weekend, owe one: any workout opens both days; for the weight it has to be cardio", () => {
  assert.equal(why(`${SAT} 07:00`, FOUR), "weekend_workout_due");
  const did = { ...FOUR, l: [...FOUR.l, lift(`${SAT} 09:00`)] };
  assert.equal(why(`${SAT} 09:05`, did), "allowed");
  assert.equal(why(`${SUN} 12:00`, did), "allowed");
  assert.equal(why(`${SUN} 12:00`, FOUR), "weekend_workout_due");
  const w = { ...FULL, weights: GAINED };
  assert.equal(why(`${SAT} 19:00`, { ...w, s: [...w.s, walk(`${SAT} 08:00`), walk(`${SAT} 12:00`), cardio(`${SAT} 18:00`)] }), "allowed");   // the third is the cardio
  assert.equal(why(`${SAT} 07:00`, w), "weekend_cardio_due");
  assert.equal(why(`${SAT} 10:00`, { ...w, l: [...w.l, lift(`${SAT} 09:00`)] }), "weekend_cardio_due");
  assert.equal(why(`${SUN} 10:00`, { ...w, s: [...w.s, cardio(`${SAT} 09:00`)] }), "allowed");
  assert.equal(why(`${SAT} 07:00`, { ...FULL, weights: [weight(PREV_FRI, 84), weight(FRI, 85)] }), "allowed");
});

test("weekend, owe two or more: one opens Saturday, one opens Sunday, the rest is forgiven", () => {
  const none = { s: [], weights: LOST };
  assert.equal(D(`${SAT} 07:00`, none).checks.weekend.owed, 2);
  const sat = { s: [walk(`${SAT} 08:00`)] };
  assert.equal(why(`${SAT} 09:00`, sat), "allowed");
  assert.equal(why(`${SUN} 07:00`, sat), "weekend_workout_due");
  assert.equal(why(`${SUN} 09:00`, { s: [...sat.s, walk(`${SUN} 08:00`)] }), "allowed");
  assert.equal(why(`${SUN} 07:00`, { s: [...sat.s, walk(`${SAT} 18:00`)] }), "allowed");       // Saturday's second is Sunday's
  assert.equal(why(`${SUN} 09:00`, { s: [walk(`${SUN} 08:00`)] }), "allowed");                  // Saturday lost, not carried over
  // With no weight loss, one of the two has to be cardio.
  const g = { ...FOUR, weights: GAINED };
  assert.equal(why(`${SAT} 09:00`, { ...g, s: [...g.s, walk(`${SAT} 08:00`)] }), "allowed");
  assert.equal(why(`${SUN} 09:00`, { ...g, s: [...g.s, walk(`${SAT} 08:00`), walk(`${SUN} 08:00`)] }), "weekend_cardio_due");
  assert.equal(why(`${SUN} 09:00`, { ...g, s: [...g.s, cardio(`${SAT} 08:00`), walk(`${SUN} 08:00`)] }), "allowed");
});

test("reading: a running total since Friday 18:00 opens each weekday", () => {
  const at = (now, ...sessions) => why(now, { s: [cardio(`${MON} 06:50`), cardio(`${TUE} 06:50`), cardio(`${WED} 06:50`)], reading: { sessions } });
  assert.equal(at(`${MON} 07:00`), "reading_short");
  assert.equal(at(`${MON} 07:00`, read(`${PREV_FRI} 18:00`, 15)), "allowed");                   // Friday night covers Monday
  assert.equal(at(`${MON} 07:00`, read(`${PREV_FRI} 17:50`, 24)), "reading_short");             // 10 of those were before 18:00
  assert.equal(at(`${MON} 07:20`, read(`${MON} 07:00`, 17)), "allowed");
  assert.equal(at(`${TUE} 07:20`, read(`${MON} 07:00`, 17), read(`${TUE} 07:00`, 12)), "reading_short");
  assert.equal(at(`${TUE} 07:20`, read(`${MON} 07:00`, 17), read(`${TUE} 07:00`, 13)), "allowed");
  const hour = read(`${MON} 07:00`, 60);
  const s = [MON, TUE, WED, THU, FRI].map(d => cardio(`${d} 06:50`));
  for (const d of [TUE, WED, THU, FRI]) assert.equal(why(`${d} 09:00`, { s, reading: { sessions: [hour] } }), "allowed", d);
  assert.equal(why(`${MON2} 09:00`, { s, reading: { sessions: [hour] } }), "reading_short");    // a new week
  assert.deepEqual([MON, TUE, WED, THU, FRI].map(d => readingNeeded(dayFromKey(d))), [15, 30, 45, 60, 60]);
});

test("Friday's weight and the second brush still lock; the night always does", () => {
  assert.equal(why(`${FRI} 08:00`, { ...FOUR, weights: [weight(PREV_FRI, 95)] }), "weight_not_logged");
  const d = o => decide({ now: sp(`${MON} 20:00`), sessions: [cardio(`${MON} 07:00`)], brushes: o, reading: READ, weights: LOST });
  assert.equal(d([brush(`${MON} 06:10`)]).reason, "evening_brush_missing");
  assert.equal(d(BRUSHES).allowed, true);
  assert.equal(why(`${MON} 23:30`, FULL), "nightly_lockout");
});

test("a flat 16 h weekend, whatever was earned", () => {
  const usage = (h, day = "saturdays") => ({ saturdays: {}, sundays: {}, used: {}, [day]: { [day === "saturdays" ? SAT : SUN]: h * 60 * MIN } });
  const w = D(`${SAT} 07:00`, FULL).weekend;
  assert.deepEqual([w.totalMin, w.leftMin, w.flat], [960, 960, true]);
  assert.equal(D(`${SUN} 12:00`, { ...FULL, usage: usage(6) }).weekend.leftMin, 600);
  assert.equal(why(`${SUN} 12:00`, { ...FULL, usage: usage(16) }), "weekend_time_used");
  assert.equal(D("2027-01-02 12:00").weekend.flat, false);
});

test("a day pass counts from when it activates, for either kind", () => {
  const ctx = now => ({ now: sp(now), policy, workoutEnds: [] });
  assert.match(requestDayPass([], ctx(`${TUE} 10:00`), { reason: "sick", compliance: { compliant: true, until: sp(`${TUE} 11:00`) }, id: "1", token: "t" }).error, /No workout is due/);
  const r = requestDayPass([], ctx(`${TUE} 11:00`), { reason: "sick", compliance: { compliant: false }, id: "1", token: "t" });
  const { passes } = confirmDayPass(r.passes, ctx(`${TUE} 11:30`), "t");
  assert.equal(why(`${TUE} 11:59`, { passes }), "workout_due");
  assert.equal(why(`${TUE} 12:00`, { passes }), "allowed");
  const w = D(`${TUE} 12:00`, { passes }).checks.week;
  assert.deepEqual([w.total, w.either, w.short], [1, 1, 4]);
});

test("skipped weekdays count as worked out and read", () => {
  const skips = [skipOf(`${TUE} 07:00`, `${WED} 00:00`)];
  assert.equal(why(`${TUE} 15:00`, { skips, reading: { sessions: [] } }), "allowed");
  const reading = { sessions: [read(`${MON} 06:15`, 30)] };
  assert.equal(why(`${WED} 08:00`, { skips, reading }), "allowed");                             // 30 instead of 45
  assert.equal(D(`${WED} 08:00`, { skips }).checks.week.either, 1);
  // The whole week off: nothing owed on the next Monday, and the weekend is open.
  const week = [skipOf(`${MON} 07:00`, `${MON2} 00:00`)];
  assert.equal(why(`${SUN} 15:00`, { skips: week, weights: [] }), "allowed");
  assert.equal(D(`${SAT} 15:00`, { skips: week, weights: [] }).checks.weekend.owed, 0);
  // Worked out before the skip that day: one, not two.
  assert.equal(D(`${TUE} 15:00`, { skips, s: [cardio(`${TUE} 06:50`)] }).checks.week.total, 1);
});

test("heads-ups on the Mac at 10:00 for the workout and 19:00 for the brush", () => {
  const n = (now, o) => D(now, o).checks.notice;
  assert.equal(n(`${TUE} 09:59`), null);
  assert.equal(n(`${TUE} 10:00`), "At 11:00 the Mac locks until you do a workout (30+ min).");
  assert.equal(n(`${TUE} 10:30`, { s: [cardio(`${TUE} 07:00`)] }), null);
  const d = decide({ now: sp(`${TUE} 19:10`), sessions: [cardio(`${TUE} 07:00`)], brushes: [brush(`${TUE} 06:10`)], reading: READ });
  assert.equal(d.checks.notice, "At 20:00 the Mac locks until you brush your teeth (1 of 2 so far).");
});

test("the partner's clock: from the first missed 11:00, across midnight and the switch on Jan 4", () => {
  const e = (now, o) => D(now, o).checks.escalation;
  assert.equal(e(`${TUE} 08:00`, { s: [cardio(`${MON} 07:00`)] }).compliant, true);
  assert.equal(e(`${WED} 08:00`, { s: [cardio(`${MON} 07:00`)] }).since, iso(`${TUE} 11:00`));
  assert.equal(e(`${WED} 08:00`, { s: [cardio(`${MON} 07:00`), walk(`${WED} 07:30`)] }).compliant, true);
  // Missed Friday Jan 1 under the old rules and nothing since: still counting on Monday morning.
  assert.equal(e("2027-01-04 07:00", { s: [cardio("2026-12-31 07:00")] }).since, iso("2027-01-01 20:00"));
});

test("the phone's status text", () => {
  const t = (now, o) => statusText(D(now, o));
  const mon = t(`${MON} 09:00`);
  assert.match(mon, /^Today's workout: NOT yet: any workout \(30\+ min\) by Mon 11:00$/m);
  assert.match(mon, /^This week: 0 of 5 workouts\. Still needed: 5, including 2 cardio and 2 lifts$/m);
  assert.match(mon, /^Reading this week: 1h of 15m for today: done$/m);
  assert.match(mon, /^Weekend time: 16h for Sat, Jan 16 and Sunday together$/m);
  assert.match(t(`${SAT} 08:00`, { s: FOUR.s, l: FOUR.l, weights: GAINED }), /^Weekend workout: NOT yet: any workout opens today \(1 workout short, no weight loss\)$/m);
  assert.match(t(`${SAT} 09:00`, { s: [...FOUR.s, walk(`${SAT} 08:30`)], l: FOUR.l, weights: GAINED }), /^Weekend workout: done Sat 08:30 \(workout\); tomorrow needs one too$/m);
  assert.match(t(`${SUN} 09:00`, { s: [walk(`${SUN} 08:30`)] }), /^Weekend workout: done Sun 08:30 \(workout\)$/m);
  assert.match(t(`${FRI} 19:00`, { ...FULL, reading: { sessions: [read(`${MON} 07:00`, 60), read(`${FRI} 18:10`, 20)] } }), /^This week: 5 of 5 workouts \(2 cardio, 2 lifts, 1 other\)\. Complete$[\s\S]*^Reading for next week: 20m$/m);
});

// ── through the handlers ─────────────────────────────────────────────────────

Object.assign(process.env, { MAC_KEY: "m", PHONE_KEY: "p", USER_KEY: "u", ADMIN_KEY: "a", CRON_KEY: "c", GMAIL_USER: "randy@example.com", GMAIL_APP_PASSWORD: "x", PARTNER_EMAIL: "friend@example.com", PARTNER_NAME: "Zé", APP_URL: "https://app.test" });
const api = {};
for (const n of ["permission", "workout", "brush", "read", "weight", "pass", "tick"]) api[n] = (await import(`../api/${n}.js`)).default;
async function call(name, when, { key, query = {}, body } = {}) {
  clock.set(sp(when) + 2000);
  let out;
  const res = { status() { return res; }, setHeader() {}, json(o) { out = o; return res; }, send(s) { out = s; return res; } };
  await api[name]({ method: body ? "POST" : "GET", headers: { authorization: `Bearer ${key}` }, query, body }, res);
  return out;
}
const mac = async when => { const t = await call("permission", when, { key: "m", query: { format: "text", user_present: "0" } }); return k => t.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]; };

test("the first Monday, through the handlers: brush, read, 11:00, and the partner's email", async () => {
  resetMemory();
  // Friday Jan 1's workout, still under the old rules.
  const hr = Array.from({ length: 71 }, (_, i) => ({ t: new Date(sp("2027-01-01 08:00") + i * 30_000).toISOString(), bpm: 130, source: "Randy's Apple Watch" }));
  await call("workout", "2027-01-01 09:00", { key: "p", body: { samples: hr } });
  let f = await mac("2027-01-04 06:30");
  assert.equal(f("reason"), "not_brushed_today");
  const brushed = d => call("brush", `${d} 07:00`, { key: "p", body: { brushes: [{ ...brush(`${d} 06:50`), source: "Oral-B" }], format: "text" } });
  assert.match(await brushed("2027-01-04"), /Reading this week: 0m of 15m for today: the Mac stays locked until then/);
  f = await mac("2027-01-04 07:01");
  assert.equal(f("reason"), "reading_short");
  await call("read", "2027-01-04 07:05", { key: "p", body: { event: "open" } });
  assert.match(await call("read", "2027-01-04 07:21", { key: "p", body: { event: "close", format: "text" } }), /^Reading: counted 1[56]m\.[\s\S]*^Reading this week: 1[56]m of 15m for today: done$/m);
  f = await mac("2027-01-04 07:22");
  assert.deepEqual([f("allowed"), f("rules"), f("weekend_flat"), f("today_check_at")], ["true", "daily", "true", iso("2027-01-04 11:00")]);
  assert.equal(f("week_text"), "0 of 5 workouts. Still needed: 5, including 2 cardio and 2 lifts");
  assert.match((await mac("2027-01-04 10:15"))("notice"), /^At 11:00/);
  assert.equal((await mac("2027-01-04 11:01"))("reason"), "workout_due");
  // Nothing all day: your warning in the evening, the partner's email at 11:00 the next day.
  const i = emails.length;
  for (const t of ["2027-01-04 11:05", "2027-01-04 20:55", "2027-01-04 21:05", "2027-01-05 10:55", "2027-01-05 11:05"]) await call("tick", t, { key: "c" });
  const sent = emails.slice(i);
  assert.deepEqual(sent.map(e => e.to === "friend@example.com" ? "partner" : "me"), ["me", "me", "partner"]);
  assert.match(sent[0].text, /A workout was due Mon, Jan 4, 9:00 AM NY and you haven't done one since\. Do a workout \(30\+ min\) or a day pass activates/);
  assert.match(sent[2].text, /treinar todo dia útil até as 11h/);
});
