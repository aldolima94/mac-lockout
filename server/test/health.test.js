// Is your data getting through (Watch, Oral-B, Hevy), and does Chrome have the
// current block list? Pure rules first, then the handlers.

import { test } from "node:test";
import assert from "node:assert/strict";
import { clock, emails, resetMemory, mailer } from "./memory.js";
import { noteSource, dataHealth, dataWarnings, trackProfile } from "../lib/health.js";

Object.assign(process.env, {
  MAC_KEY: "m", PHONE_KEY: "p", USER_KEY: "u", ADMIN_KEY: "a", CRON_KEY: "c",
  GMAIL_USER: "randy@example.com", GMAIL_APP_PASSWORD: "x",
  PARTNER_EMAIL: "friend@example.com", PARTNER_NAME: "Zé", APP_URL: "https://app.test",
});
delete process.env.CRON_HEALTHCHECK_URL; delete process.env.MAC_HEALTHCHECK_URL;

let hevyStatus = 200;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => !String(url).startsWith("https://api.hevyapp.com/") ? realFetch(url, opts)
  : hevyStatus === 200 ? Response.json({ page: 1, page_count: 1, events: [] }) : new Response("no", { status: hevyStatus });

const api = {};
for (const n of ["permission", "workout", "brush", "pass", "tick"]) api[n] = (await import(`../api/${n}.js`)).default;
async function call(name, { key, query = {}, body, method = body ? "POST" : "GET" } = {}) {
  let status = 200, out;
  const res = { status(s) { status = s; return res; }, setHeader() {}, json(o) { out = o; return res; }, send(s) { out = s; return res; } };
  await api[name]({ method, headers: key ? { authorization: `Bearer ${key}` } : {}, query, body }, res);
  return { status, body: out };
}
const MIN = 60_000, HOUR = 60 * MIN;
const sp = s => Date.parse(`${s.replace(" ", "T")}:00-03:00`);
const mails = i => emails.slice(i).map(e => `${e.to === "friend@example.com" ? "partner" : "me"}: ${e.subject}`);
const tickAt = s => { clock.set(sp(s)); return call("tick", { key: "c" }); };
const brush = (s, source, format) => { clock.set(sp(s) + 3 * MIN); return call("brush", { key: "p", body: { ...(format && { format }), brushes: [{ start: new Date(sp(s)).toISOString(), end: new Date(sp(s) + 150_000).toISOString(), ...(source && { source }) }] } }); };
const dataLine = async () => (await call("pass", { key: "u", query: { format: "text" } })).body.match(/^Your data: (.*)$/m)?.[1];

// ── pure ─────────────────────────────────────────────────────────────────────

test("a post is remembered: whether it named its source, and the newest sample that counted", () => {
  const now = 1000;
  assert.equal(noteSource(null, [], [], now), null);                    // an empty post says nothing
  const a = { at: 500, source: "Oral-B" }, b = { at: 700, source: "Health" }, c = { at: 800, source: "" };
  assert.deepEqual(noteSource(null, [a, b], [a], now), { at: now, named: true, last: 500 });
  assert.deepEqual(noteSource({ at: 1, named: true, last: 900 }, [a], [a], now).last, 900);   // an old re-send
  assert.deepEqual(noteSource(null, [c], [c], now), { at: now, named: false, last: null });
  assert.equal(noteSource(null, [{ at: NaN, source: "Oral-B" }], [{ at: NaN, source: "Oral-B" }], now).last, null);
});

test("the status line: problems first, then when each source last worked", () => {
  const now = sp("2026-12-30 12:00"), hevy = { syncedAt: sp("2026-12-30 11:55"), failingSince: null };
  const good = { at: now, named: true, last: sp("2026-12-30 07:02") };
  assert.deepEqual(dataHealth({ now, heartNote: { ...good, last: sp("2026-12-12 08:00") }, brushNote: good, sources: {}, hevy }).text,
    "Watch Sat, Dec 12, Oral-B Wed 07:02, Hevy checked Wed 11:55");
  let d = dataHealth({ now, heartNote: { at: now, named: false, last: null }, brushNote: null, sources: null, hevy: null });
  assert.equal(d.ok, false);
  assert.equal(d.text, "PROBLEM: Watch: the Report Workout Shortcut doesn't send the source, so its data stops counting on Mon Jan 4. PROBLEM: Hevy: not connected, so lifts don't count. Oral-B: nothing received yet");
  // Once sources have been seen, or from Jan 4, data without one already doesn't count.
  for (const x of [{ now, sources: { heart: 1 } }, { now: sp("2027-01-04 09:00"), sources: null }]) {
    assert.match(dataHealth({ ...x, heartNote: { at: x.now, named: false, last: null }, hevy }).text, /so its data doesn't count/);
  }
  // Hevy: a short failure isn't a problem yet.
  assert.ok(dataHealth({ now, heartNote: good, brushNote: good, hevy: { ...hevy, failingSince: now - 59 * MIN, error: "x" } }).ok);
  assert.match(dataHealth({ now, heartNote: good, brushNote: good, hevy: { ...hevy, failingSince: now - 60 * MIN, error: "Hevy answered 500" } }).text, /^PROBLEM: Hevy: no answer since Wed 11:00 \(Hevy answered 500\)/);
});

test("warnings: a Shortcut without a source once a day while it keeps posting; Hevy once per outage", () => {
  const now = sp("2026-12-30 12:00"), note = { at: now - HOUR, named: false, last: null };
  let w = dataWarnings({ now, heartNote: note, brushNote: { ...note, named: true } });
  assert.deepEqual(w, [{ kind: "no-source", what: "heart", day: "2026-12-30" }]);
  assert.equal(dataWarnings({ now, heartNote: note, flags: w }).length, 0);
  assert.equal(dataWarnings({ now: now + 13 * HOUR, heartNote: note, flags: w }).length, 1);    // the next day
  assert.equal(dataWarnings({ now: now + 24 * HOUR, heartNote: note, flags: w }).length, 0);    // no posts for a day
  const hevy = { failingSince: now - HOUR };
  w = dataWarnings({ now, hevy });
  assert.deepEqual(w, [{ kind: "hevy-down", since: hevy.failingSince }]);
  assert.equal(dataWarnings({ now, hevy, flags: w }).length, 0);
  assert.equal(dataWarnings({ now, hevy: { failingSince: now - 2 * HOUR }, flags: w }).length, 1);
});

test("the Chrome profile: told after a day and an hour at the Mac, again every 3 days, cleared once approved", () => {
  const t0 = sp("2026-12-30 12:00");
  const go = (st, from, minutes, report = "outdated", userPresent = true) => {
    const alerts = [];
    for (let m = 0; m <= minutes; m++) { const r = trackProfile(st, { now: from + m * MIN, report, userPresent }); st = r.state; if (r.sendAlert) alerts.push(m); }
    return { st, alerts };
  };
  // Nobody at the Mac: the clock doesn't start. An older daemon reports nothing: no change.
  assert.equal(go(null, t0, 60, "outdated", false).st, null);
  assert.equal(trackProfile(null, { now: t0, report: "", userPresent: true }).state, null);
  // Half an hour, then the lid stays closed for two days: not told until an hour at the Mac.
  let r = go(null, t0, 30);
  assert.deepEqual([r.alerts, r.st.presentMs], [[], 30 * MIN]);
  r = go(r.st, t0 + 48 * HOUR, 60);
  assert.deepEqual(r.alerts, [30]);
  assert.deepEqual(go(r.st, t0 + 72 * HOUR, 60).alerts, []);
  assert.equal(go(r.st, t0 + 48 * HOUR + 72 * HOUR, 60).alerts.length, 1);
  // An hour at the Mac on the first day isn't enough by itself.
  assert.deepEqual(go(null, t0, 300, "missing").alerts, []);
  assert.equal(trackProfile(r.st, { now: t0, report: "current", userPresent: true }).state, null);
});

// ── through the handlers ─────────────────────────────────────────────────────

test("a Brushing Shortcut without a source: said in its answer, in the status, and by email once a day", async () => {
  resetMemory();
  let i = emails.length;
  const r = await brush("2026-12-30 07:00", null, "text");
  assert.match(r.body, /No source sent: from Mon Jan 4 these stop counting\. Update the Brushing Shortcut/);
  assert.match(await dataLine(), /^PROBLEM: Oral-B: the Brushing Shortcut doesn't send the source, so its data stops counting on Mon Jan 4\./);
  await tickAt("2026-12-30 07:05"); await tickAt("2026-12-30 07:10");
  assert.deepEqual(mails(i).filter(m => /Shortcut/.test(m)), ["me: Mac Lockout: the Brushing Shortcut needs a change before Mon Jan 4"]);
  assert.match(emails.find(e => /Brushing Shortcut/.test(e.subject)).text, /README, step 4b/);
  // Fixed: the status says so, and the emails stop.
  i = emails.length;
  assert.doesNotMatch((await brush("2026-12-31 07:00", "Oral-B", "text")).body, /No source/);
  assert.match(await dataLine(), /Oral-B Thu 07:00/);
  await tickAt("2026-12-31 07:05");
  assert.deepEqual(mails(i).filter(m => /Shortcut/.test(m)), []);
});

test("the workout answer warns about a missing source, and the Mac gets the data line", async () => {
  resetMemory(); clock.set(sp("2026-12-30 08:00"));
  const post = source => call("workout", { key: "p", body: { samples_csv: `${new Date(sp("2026-12-30 07:59")).toISOString()},100${source}` } });
  assert.match((await post("")).body.warning, /from Mon Jan 4 these stop counting/);
  assert.equal((await post(",Randy's Apple Watch")).body.warning, undefined);
  const t = (await call("permission", { key: "m", query: { format: "text" } })).body;
  assert.match(t, /^data_text=PROBLEM: Hevy: not connected, so lifts don't count\. Watch Wed 07:59, Oral-B: nothing received yet$/m);
});

test("Hevy down for an hour: you get one email per outage, and a failed email is tried again", async () => {
  resetMemory(); hevyStatus = 200;
  clock.set(sp("2026-12-30 08:00"));
  assert.equal((await call("pass", { key: "u", body: { action: "hevy-key", hevy_key: "h" } })).status, 200);
  hevyStatus = 401;
  const i = emails.length, hevyMails = () => mails(i).filter(m => /Hevy/.test(m));
  await tickAt("2026-12-30 08:05"); await tickAt("2026-12-30 09:00");
  assert.deepEqual(hevyMails(), []);
  mailer.fail = true; await tickAt("2026-12-30 09:06"); mailer.fail = false;
  await tickAt("2026-12-30 09:11"); await tickAt("2026-12-30 09:16");
  assert.deepEqual(hevyMails(), ["me: Mac Lockout: Hevy isn't answering, so new lifts don't count yet"]);
  assert.match(emails.find(e => /Hevy isn't/.test(e.subject)).text, /Error: Hevy answered 401/);
  hevyStatus = 200; await tickAt("2026-12-30 09:21");
  assert.match(await dataLine(), /Hevy checked Wed 09:21/);
});

test("a block list you never approve: you and your partner hear about it after a day", async () => {
  resetMemory();
  const i = emails.length, told = () => mails(i).filter(m => /Chrome|bloqueios/.test(m));
  const at = (s, profile) => { clock.set(sp(s)); return call("permission", { key: "m", query: { format: "text", user_present: "1", idle_seconds: "0", mode: "dryrun", ...(profile && { profile }) } }); };
  const hourFrom = async (day, h, profile) => { for (let m = 0; m < 60; m += 2) await at(`${day} ${h}:${String(m).padStart(2, "0")}`, profile); };
  await hourFrom("2026-12-30", "10", "outdated"); await at("2026-12-30 11:00", "outdated"); await at("2026-12-30 11:02", "outdated");
  assert.deepEqual(told(), []);
  await at("2026-12-31 10:01", "outdated"); await at("2026-12-31 10:03", "outdated");
  assert.deepEqual(told(), ["me: Mac Lockout: the Chrome profile isn't up to date (Zé has been told)", "partner: Randy: falta aprovar os bloqueios de sites no Mac"]);
  await at("2026-12-31 10:05", "current");
  assert.equal(await globalThis.__TEST_REDIS__.get("ml:chromeProfile"), null);
});
