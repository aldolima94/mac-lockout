// The daily checks (from Dec 7 2026) through the real handlers: in-memory Redis,
// captured emails, fake clock. The weight endpoint, the Mac's text answer, the
// phone's status text, a day pass, and the partner's email.

import { test } from "node:test";
import assert from "node:assert/strict";
import { clock, emails, resetMemory } from "./memory.js";

Object.assign(process.env, {
  MAC_KEY: "m", PHONE_KEY: "p", USER_KEY: "u", ADMIN_KEY: "a", CRON_KEY: "c",
  GMAIL_USER: "randy@example.com", GMAIL_APP_PASSWORD: "x",
  PARTNER_EMAIL: "friend@example.com", PARTNER_NAME: "Zé", APP_URL: "https://app.test",
});
const api = {};
for (const n of ["permission", "workout", "brush", "read", "weight", "pass", "confirm", "tick"]) api[n] = (await import(`../api/${n}.js`)).default;

const MIN = 60_000;
const sp = s => Date.parse(`${s.replace(" ", "T")}:00-03:00`);
async function call(name, { key, query = {}, body, method = body ? "POST" : "GET" } = {}) {
  let status = 200, out;
  const res = { status(s) { status = s; return res; }, setHeader() {}, json(o) { out = o; return res; }, send(s) { out = s; return res; } };
  await api[name]({ method, headers: key ? { authorization: `Bearer ${key}` } : {}, query, body }, res);
  return { status, body: out };
}
const field = (txt, k) => txt.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1];
const mac = async s => { clock.set(sp(s)); return (await call("permission", { key: "m", query: { format: "text", user_present: "1", idle_seconds: "0", mode: "enforce" } })).body; };
// A workout ending at `end` (São Paulo): `minutes` long at `bpm` (130 = all elevated, 100 = none).
async function workout(end, minutes = 35, bpm = 130) {
  clock.set(sp(end) + 5 * MIN);
  const lines = [];
  for (let t = sp(end) - minutes * MIN; t <= sp(end); t += 30_000) lines.push(`${new Date(t).toISOString()},${bpm},Randy's Apple Watch`);
  return call("workout", { key: "p", body: { samples_csv: lines.join("\n") } });
}
async function brush(s) {
  clock.set(sp(s) + 3 * MIN);
  return call("brush", { key: "p", body: { brushes: [{ start: new Date(sp(s)).toISOString(), end: new Date(sp(s) + 150_000).toISOString(), source: "Oral-B" }] } });
}
async function weigh(s, kg, extra = {}) { clock.set(sp(s)); return call("weight", { key: "p", body: { kg, format: "text", ...extra } }); }
const mails = i => emails.slice(i).map(e => `${e.to === "friend@example.com" ? "partner" : "me"}: ${e.subject}`);

test("a week under the daily checks, through the handlers", async () => {
  resetMemory();
  // Last Friday's weight, sent late with its time.
  let r = await weigh("2026-12-07 09:00", 95.6, { at: "2026-12-04T07:00:00-03:00" });
  assert.equal(r.status, 200);
  assert.match(r.body, /^Logged 95\.6 kg \(Fri, Dec 4\)\./);

  // Monday: brush, a run at 07:00. The Mac answer carries today's check.
  await brush("2026-12-07 06:50");
  assert.equal((await workout("2026-12-07 07:40")).body.sessionsFound[0].cardio, true);
  let t = await mac("2026-12-07 08:00");
  assert.equal(field(t, "allowed"), "true");
  assert.equal(field(t, "rules"), "daily");
  assert.equal(field(t, "today_workout_cardio"), "true");
  assert.equal(field(t, "today_check_at"), "2026-12-07T23:00:00.000Z");
  assert.equal(field(t, "night_window"), "23:30–06:00 America/Sao_Paulo");
  assert.equal(field(t, "notice"), "");
  // 19:00 with one brush: the heads-up; 20:00: locked until the second brush.
  t = await mac("2026-12-07 19:05");
  assert.equal(field(t, "notice"), "At 20:00 the Mac locks until you brush your teeth (1 of 2 so far).");
  t = await mac("2026-12-07 20:00");
  assert.equal(field(t, "reason"), "evening_brush_missing");
  await brush("2026-12-07 20:10");
  assert.equal(field(await mac("2026-12-07 20:15"), "allowed"), "true");
  assert.equal(field(await mac("2026-12-07 23:30"), "reason"), "nightly_lockout");

  // Tuesday: no workout by 20:00 → locked; the phone's status says why.
  await brush("2026-12-08 07:00"); await brush("2026-12-08 19:00");
  t = await mac("2026-12-08 20:00");
  assert.equal(field(t, "reason"), "workout_due");
  assert.equal(field(t, "due_since"), "2026-12-08T23:00:00.000Z");
  clock.set(sp("2026-12-08 20:01"));
  let s = (await call("pass", { key: "u", query: { format: "text" } })).body;
  assert.match(s, /^Workout: LOCKED since Tue 20:00: a workout is due \(pay it by Wed 00:00, or it's dropped\)$/m);
  assert.match(s, /^Today's workout: NOT yet: any workout \(30\+ min\) by Tue 20:00$/m);
  assert.match(s, /^Brushing today: 2 of 2$/m);
  assert.match(s, /^Day passes: 4 of 4 left this month$/m);

  // A day pass, through the email link: counts as Tuesday's workout when it activates.
  let i = emails.length;
  await call("tick", { key: "c" });
  assert.deepEqual(mails(i), []);   // no warning email for a night that can still be paid this evening
  r = await call("pass", { key: "u", query: { action: "day", reason: "sick", format: "text" } });
  assert.equal(r.status, 200);
  clock.set(sp("2026-12-08 20:32")); await call("tick", { key: "c" });
  const ask = emails.findLast(e => /are you sure/.test(e.subject));
  assert.match(ask.text, /counts as one workout \(cardio or lift, whichever you need\)/);
  const token = ask.text.match(/confirm\?t=(\S+)/)[1];
  assert.match((await call("confirm", { query: { t: token } })).body, /counts as one workout \(cardio or lift, whichever you need\)/);
  await call("confirm", { method: "POST", body: { t: token, do: "confirm" } });
  assert.equal(field(await mac("2026-12-08 21:01"), "reason"), "workout_due");
  i = emails.length;
  t = await mac("2026-12-08 21:03");
  assert.equal(field(t, "allowed"), "true");
  assert.equal(field(t, "day_passes_left"), "3");
  clock.set(sp("2026-12-08 21:05")); await call("tick", { key: "c" });
  assert.deepEqual(mails(i), ["me: Mac Lockout: day pass used: it counts as one workout"]);

  // Wednesday and Thursday: a lift Wednesday (cardio isn't due: the pass counted as cardio), cardio Thursday.
  await brush("2026-12-09 07:00"); await brush("2026-12-09 19:00");
  await workout("2026-12-09 07:50", 45, 100);
  assert.equal(field(await mac("2026-12-09 20:30"), "allowed"), "true");
  await brush("2026-12-10 07:00"); await brush("2026-12-10 19:00");
  assert.equal(field(await mac("2026-12-10 20:00"), "reason"), "cardio_due");
  await workout("2026-12-10 20:40");
  assert.equal(field(await mac("2026-12-10 20:50"), "allowed"), "true");

  // Friday: locked until today's weight. A typo is refused.
  await brush("2026-12-11 07:00"); await brush("2026-12-11 19:00");
  t = await mac("2026-12-11 07:30");
  assert.equal(field(t, "reason"), "weight_not_logged");
  assert.equal(field(t, "weigh_in_needed"), "true");
  r = await weigh("2026-12-11 07:40", 59.2);
  assert.equal(r.status, 400);
  assert.match(r.body, /^NO: 59\.2 kg is 36\.4 kg away from your last reading \(95\.6 kg\)/);
  r = await weigh("2026-12-11 07:41", 95.6);
  assert.match(r.body, /^Logged 95\.6 kg \(Fri, Dec 11\)\.\nNot below last Friday \(95\.6 kg\): the weekend needs a cardio workout\./);
  assert.match(r.body, /^Weigh-in today: 95\.6 kg$/m);
  t = await mac("2026-12-11 07:45");
  assert.equal(field(t, "allowed"), "true");
  assert.equal(field(t, "weight_today"), "95.6");
  await workout("2026-12-11 18:00", 40, 100);   // Friday's lift (Thursday had cardio)

  // Saturday: no weight loss, no reading yet → reading first, then the weekend cardio.
  await brush("2026-12-12 08:00");
  t = await mac("2026-12-12 08:05");
  assert.equal(field(t, "reason"), "weekend_cardio_due");
  assert.equal(field(t, "weekend_workout"), "due");
  assert.equal(field(t, "weight_friday"), "95.6");
  await workout("2026-12-12 09:00");
  t = await mac("2026-12-12 09:05");
  assert.equal(field(t, "reason"), "reading_short");
  assert.equal(field(t, "reading_week_minutes"), "0");
  clock.set(sp("2026-12-12 09:10")); await call("read", { key: "p", body: { event: "open" } });
  clock.set(sp("2026-12-12 10:11") + 5000); await call("read", { key: "p", body: { event: "close" } });
  t = await mac("2026-12-12 10:12");
  assert.equal(field(t, "allowed"), "true");
  assert.equal(field(t, "weekend_workout"), "done");
  // The hour of reading also earned an hour of weekend time.
  clock.set(sp("2026-12-12 10:13"));
  s = (await call("pass", { key: "u", query: { format: "text" } })).body;
  assert.match(s, /^Weekend workout: done Sat 09:00 \(cardio\)$/m);
  assert.match(s, /^Reading this week: 1h 1m \(the weekend gate's 1h: done\)$/m);
  assert.match(s, /\+ 1h 1m reading$/m);
});

test("a day missed and never paid: your warning the next morning, the partner after 24 h, in Portuguese", async () => {
  resetMemory();
  for (const d of ["07", "08", "09"]) { await brush(`2026-12-${d} 07:00`); await brush(`2026-12-${d} 19:00`); }
  let i = emails.length;
  clock.set(sp("2026-12-07 20:00"));
  for (let t = sp("2026-12-07 20:00"); t <= sp("2026-12-08 21:00"); t += 30 * MIN) { clock.set(t); await call("tick", { key: "c" }); }
  const sent = mails(i);
  assert.deepEqual(sent, [
    "me: Mac Lockout: you're out of workout compliance",          // Tue 06:00: still unpaid in the morning
    "me: Mac Lockout: Zé has been told you're out of compliance", // Tue 20:00: 24 h
    "partner: Randy está sem treinar",
  ]);
  const warn = emails.find(e => /out of workout compliance/.test(e.subject));
  assert.match(warn.text, /A workout was due Mon, Dec 7, 6:00 PM NY and you haven't done one since/);
  assert.match(emails.at(-1).text, /treinar todo dia útil \(segunda a sexta\)/);
  // Missed days don't lock the next morning, but the partner still hears about them.
  // A cardio pays the (Tuesday) check that's open → back on track; the partner is told.
  i = emails.length;
  await workout("2026-12-08 21:30");
  clock.set(sp("2026-12-08 21:40")); await call("tick", { key: "c" });
  assert.deepEqual(mails(i), ["me: Mac Lockout: back in compliance (Zé has been told)", "partner: O Randy voltou a cumprir o combinado"]);
});

test("the weight endpoint: keys, bad input", async () => {
  resetMemory();
  clock.set(sp("2026-12-11 07:00"));
  assert.equal((await call("weight", { key: "u", body: { kg: 95 } })).status, 401);
  assert.equal((await call("weight", { key: "p", query: { kg: "95" } })).status, 405);
  assert.equal((await call("weight", { key: "p", body: { kg: "" } })).status, 400);
  const r = await call("weight", { key: "p", body: { kg: 84.95 } });
  assert.equal(r.body.logged.kg, 85);
  assert.match(r.body.logged.at, /^2026-12-11T10:00:00/);   // now (the test clock drifts a few ms)
  assert.equal(r.body.friday.underGoal, true);
});
