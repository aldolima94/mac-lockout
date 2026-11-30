// The weekend pool through the real handlers (in-memory Redis, fake clock), in
// the weeks before the daily checks (Dec 7 2026). From Dec 7: test/checks-api.test.js.

import { test } from "node:test";
import assert from "node:assert/strict";
import { clock, resetMemory } from "./memory.js";

Object.assign(process.env, {
  MAC_KEY: "m", PHONE_KEY: "p", USER_KEY: "u", ADMIN_KEY: "a", CRON_KEY: "c",
  GMAIL_USER: "randy@example.com", GMAIL_APP_PASSWORD: "x", APP_URL: "https://app.test",
});
const api = {};
for (const n of ["permission", "workout", "pass", "brush", "read"]) api[n] = (await import(`../api/${n}.js`)).default;

const MIN = 60_000;
const sp = s => Date.parse(`${s.replace(" ", "T")}:00-03:00`);
async function call(name, { key, query = {}, body } = {}) {
  let status = 200, out;
  const res = { status(s) { status = s; return res; }, setHeader() {}, json(o) { out = o; return res; }, send(s) { out = s; return res; } };
  await api[name]({ method: body ? "POST" : "GET", headers: { authorization: `Bearer ${key}` }, query, body }, res);
  return { status, body: out };
}
const field = (txt, k) => txt.match(new RegExp(`^${k}=(.*)$`, "m"))[1];
async function mac(from, to = from) {
  let r;
  for (let t = sp(from); t <= sp(to); t += MIN) {
    clock.set(t);
    r = await call("permission", { key: "m", query: { user_present: "1", idle_seconds: "0", mode: "enforce", format: "text" } });
  }
  return r;
}
async function workoutAt(s) {
  clock.set(sp(s));
  const lines = [];
  for (let t = Date.now() - 26 * MIN; t <= Date.now(); t += 30_000) lines.push(`${new Date(t).toISOString()},130`);
  return call("workout", { key: "p", body: { samples_csv: lines.join("\n") } });
}
// plusMs: the test clock drifts a few ms per request, so a close lands a little after the minute.
const read = async (s, event, plusMs = 0) => { clock.set(sp(s) + plusMs); return (await call("read", { key: "p", body: { event, format: "text" } })).body; };

test("a week under the Nov 16 rules: brush to unlock each morning, 10:00–22:00 off the Mac, no gate", async () => {
  resetMemory();
  const brushAt = async (s) => {
    clock.set(sp(s) + 3 * MIN);
    const start = new Date(sp(s)).toISOString(), end = new Date(sp(s) + 130_000).toISOString();
    return call("brush", { key: "p", body: { brushes: [{ start, end }], format: "text" } });
  };
  await workoutAt("2026-11-15 18:00");                     // Sunday: compliant through Tuesday evening
  // Monday morning: locked until the brush reaches the server, then allowed.
  let r = await mac("2026-11-16 07:00");
  assert.equal(field(r.body, "reason"), "not_brushed_today");
  assert.equal(field(r.body, "brushed_today"), "false");
  await brushAt("2026-11-16 07:10");
  r = await mac("2026-11-16 07:15");
  assert.equal(field(r.body, "allowed"), "true");
  assert.equal(field(r.body, "brushed_today"), "true");
  // At the Mac 07:15–10:00 costs nothing; 10:00–12:00 costs 2 h of the 12 h window.
  r = await mac("2026-11-16 07:16", "2026-11-16 12:00");
  clock.set(sp("2026-11-16 23:00"));
  let s = (await call("pass", { key: "u", query: { format: "text" } })).body;
  // 10 h off + 30 m brushing; no early nights, no gate line.
  assert.match(s, /Weekend time banked for the weekend of Sat, Nov 21: 10h 30m \(at most 16h\)\n  10h off the Mac \+ 0m streaks \+ 30m brushing \+ 0m reading/);
  assert.match(s, /Morning brush: done/);
  assert.doesNotMatch(s, /needed Mon–Fri|early nights/);
  // Tuesday: yesterday's brush doesn't unlock today.
  r = await mac("2026-11-17 08:00");
  assert.equal(field(r.body, "reason"), "not_brushed_today");
});
