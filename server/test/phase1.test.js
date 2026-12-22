// Phase 1 of rules v5: Hevy lifts, data sources, the brushing backup, and skips /
// workout credits through the partner's link. Pure rules first, then the handlers.

import { test } from "node:test";
import assert from "node:assert/strict";
import { clock, emails, resetMemory, mailer } from "./memory.js";
import { decide, detectSessions } from "../lib/rules.js";
import { readLift, applyEvents, allWorkouts } from "../lib/lifts.js";
import { isWatch, isOralB, sift, newFlags } from "../lib/sources.js";
import { mergeBrushes, brushAppEvent, backupWeeks } from "../lib/brushing.js";
import { requestSkip, approveSkip, refuseSkip, skipState, skipStatus } from "../lib/skips.js";

Object.assign(process.env, {
  MAC_KEY: "m", PHONE_KEY: "p", USER_KEY: "u", ADMIN_KEY: "a", CRON_KEY: "c",
  GMAIL_USER: "randy@example.com", GMAIL_APP_PASSWORD: "x",
  PARTNER_EMAIL: "friend@example.com", PARTNER_NAME: "Zé", APP_URL: "https://app.test",
});
delete process.env.CRON_HEALTHCHECK_URL; delete process.env.MAC_HEALTHCHECK_URL;

// A stand-in for Hevy.
const hevy = { events: [], status: 200, calls: [] };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (!String(url).startsWith("https://api.hevyapp.com/")) return realFetch(url, opts);
  hevy.calls.push({ url: String(url), key: opts.headers["api-key"] });
  if (opts.headers["api-key"] !== "h") return new Response("no", { status: 401 });
  if (hevy.status !== 200) return new Response("no", { status: hevy.status });
  const q = new URL(url).searchParams, page = Number(q.get("page")), size = Number(q.get("pageSize"));
  return Response.json({ page, page_count: Math.max(1, Math.ceil(hevy.events.length / size)), events: hevy.events.slice((page - 1) * size, page * size) });
};

const api = {};
for (const n of ["permission", "workout", "brush", "pass", "confirm", "tick", "events"]) api[n] = (await import(`../api/${n}.js`)).default;
async function call(name, { key, query = {}, body, method = body ? "POST" : "GET" } = {}) {
  let status = 200, out;
  const res = { status(s) { status = s; return res; }, setHeader() {}, json(o) { out = o; return res; }, send(s) { out = s; return res; } };
  await api[name]({ method, headers: key ? { authorization: `Bearer ${key}` } : {}, query, body }, res);
  return { status, body: out };
}
const connect = (hevy_key = "h", method = "POST") => call("pass", { key: "u", method, ...(method === "POST" ? { body: { action: "hevy-key", hevy_key, format: "text" } } : { query: { action: "hevy-key", hevy_key } }) });
const MIN = 60_000, HOUR = 60 * MIN;
const sp = s => Date.parse(`${s.replace(" ", "T")}:00-03:00`);
const iso = s => new Date(sp(s)).toISOString();
const field = (txt, k) => txt.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1];
const mac = async s => { clock.set(sp(s)); return (await call("permission", { key: "m", query: { format: "text", user_present: "1", idle_seconds: "0", mode: "enforce" } })).body; };
const mails = i => emails.slice(i).map(e => `${e.to === "friend@example.com" ? "partner" : "me"}: ${e.subject}`);
const WATCH = "Randy’s Apple\u00a0Watch";   // as Apple writes it
const readings = (from, to, bpm, source) => { const out = []; for (let t = sp(from); t <= sp(to); t += 30_000) out.push([new Date(t).toISOString(), bpm, source].filter(x => x !== undefined).join(",")); return out; };
const set = (weight_kg, reps, type = "normal") => ({ type, weight_kg, reps });
const hevyWorkout = (id, from, to, sets = [set(60, 10), set(60, 8)]) => ({ id, title: "Push", routine_id: "r1", start_time: iso(from), end_time: iso(to), updated_at: iso(to), created_at: iso(to), exercises: [{ title: "Bench Press", sets }] });
const updated = workout => ({ type: "updated", workout });
const brushSample = (s, source) => `${iso(s)},${new Date(sp(s) + 130_000).toISOString()}${source === undefined ? "" : `,${source}`}`;
const twoBrushes = d => call("brush", { key: "p", body: { brushes: [`${d} 07:00`, `${d} 07:30`].map(s => ({ start: iso(s), end: new Date(sp(s) + 150_000).toISOString(), source: "Oral-B" })) } });

// ── pure rules ───────────────────────────────────────────────────────────────

test("a Hevy lift: 30+ min and a real working set; a timer left running is cut at 3 h", () => {
  const l = readLift(hevyWorkout("a", "2026-12-23 07:00", "2026-12-23 07:45", [set(40, 12, "warmup"), set(60, 10), set(null, 15)]));
  assert.deepEqual([l.durationMin, l.sets, l.volumeKg, l.routineId], [45, 1, 600, "r1"]);
  assert.equal(readLift(hevyWorkout("a", "2026-12-23 07:00", "2026-12-23 19:00")).durationMin, 180);
  assert.equal(readLift({ id: "x", start_time: "?", end_time: "?" }), null);
  const ends = ls => allWorkouts([], ls, []).length;
  assert.equal(ends([l]), 1);
  assert.equal(ends([readLift(hevyWorkout("b", "2026-12-23 07:00", "2026-12-23 07:29"))]), 0);
  assert.equal(ends([readLift(hevyWorkout("c", "2026-12-23 07:00", "2026-12-23 08:00", [set(null, 10)]))]), 0);
  assert.equal(ends([l, { ...l, id: "copy" }]), 1, "logged twice");
});

test("Hevy events: the newest one per workout wins; deleted ones go", () => {
  const now = sp("2026-12-24 12:00");
  const a = hevyWorkout("a", "2026-12-23 07:00", "2026-12-23 07:45"), b = hevyWorkout("b", "2026-12-22 07:00", "2026-12-22 07:45");
  let ls = applyEvents([], [updated(a), updated(b)], now);
  assert.deepEqual(ls.map(l => l.id), ["b", "a"]);
  ls = applyEvents(ls, [{ type: "deleted", id: "a" }, updated(a), updated({ ...b, title: "Pull" })], now);
  assert.deepEqual(ls.map(l => l.title), ["Pull"]);
});

test("a lift worn on the Watch is one workout; cardio after it needs its own 30 minutes", () => {
  const at = (from, to, bpm) => readings(from, to, bpm).map(l => ({ t: l.split(",")[0], bpm }));
  const l = [readLift(hevyWorkout("a", "2026-12-23 07:00", "2026-12-23 07:45"))];
  const w = samples => allWorkouts(detectSessions(samples), l, []);
  let r = w(at("2026-12-23 06:55", "2026-12-23 07:50", 110));
  assert.deepEqual(r.map(x => [x.lift, x.elevatedMin]), [[true, 0]]);
  // 40 more minutes of cardio straight after: a second workout, with only its own minutes.
  r = w([...at("2026-12-23 07:00", "2026-12-23 07:45", 110), ...at("2026-12-23 07:45", "2026-12-23 08:25", 140).slice(1)]);
  assert.deepEqual(r.map(x => Boolean(x.lift)), [true, false]);
  assert.equal(r[1].durationMin, 40);
  assert.ok(r[1].elevatedMin >= 38 && r[0].elevatedMin <= 1, JSON.stringify(r));
  // 20 minutes isn't enough.
  assert.equal(w([...at("2026-12-23 07:00", "2026-12-23 07:45", 110), ...at("2026-12-23 07:45", "2026-12-23 08:05", 140).slice(1)]).length, 1);
  // A lift with 10+ minutes above 120 also passes as cardio.
  assert.ok(w(at("2026-12-23 07:00", "2026-12-23 07:45", 130))[0].elevatedMin >= 44);
});

test("sources: Apple's own spelling of the Watch; Oral-B; everything else is refused", () => {
  assert.ok(isWatch(WATCH)); assert.ok(isWatch("Randy's Apple Watch"));
  for (const s of ["Health", "Randy's iPhone", "Aldo's Apple Watch", "", null]) assert.equal(isWatch(s), false, String(s));
  assert.ok(isOralB("Oral-B")); assert.ok(isOralB("Oral‑B App")); assert.ok(isOralB("OralB"));
  assert.equal(isOralB("Health"), false);
  const now = sp("2026-12-28 12:00");
  const items = [{ at: now - HOUR, source: "" }, { at: now, source: "Health" }, { at: now, source: WATCH }];
  let r = sift(items, { ok: isWatch, now, since: null });
  assert.deepEqual([r.kept.length, r.refused.length, r.unsourced.length, r.since], [2, 1, 0, now]);
  // Once sources have been seen, samples without one stop counting; from Jan 4 always.
  r = sift([{ at: now, source: "" }], { ok: isWatch, now, since: now - HOUR });
  assert.equal(r.unsourced.length, 1);
  r = sift([{ at: 0, source: "" }], { ok: isWatch, now: sp("2027-01-04 00:00"), since: null });
  assert.equal(r.unsourced.length, 1);
});

test("one email per fake, however often the phone re-sends it", () => {
  const f = { kind: "heart", start: sp("2026-12-23 07:00") };
  const a = newFlags([], [f], sp("2026-12-23 08:00"));
  assert.equal(a.fresh.length, 1);
  assert.equal(newFlags(a.flags, [{ ...f, start: f.start + 5 * MIN }], sp("2026-12-23 09:00")).fresh.length, 0);
  assert.equal(newFlags(a.flags, [{ ...f, start: f.start + 24 * HOUR }], sp("2026-12-24 09:00")).fresh.length, 1);
});

test("the brushing backup: 2–30 minutes of the Oral-B app; the real session replaces it, in either order", () => {
  const t = sp("2026-12-23 07:00");
  assert.equal(brushAppEvent(null, { now: t, event: "close" }).brush, null);
  assert.equal(brushAppEvent(t, { now: t + 119_000, event: "close" }).brush, null);
  assert.equal(brushAppEvent(t, { now: t + 31 * MIN, event: "close" }).brush, null);
  const app = brushAppEvent(t, { now: t + 3 * MIN, event: "close" }).brush;
  assert.equal(app.via, "app");
  const real = { start: new Date(t + 20_000).toISOString(), end: new Date(t + 150_000).toISOString() };
  const now = t + HOUR;
  assert.deepEqual(mergeBrushes([], [app], now).map(b => b.via), ["app"]);
  assert.deepEqual(mergeBrushes([app], [real], now).map(b => b.via), [undefined]);
  assert.deepEqual(mergeBrushes([real], [app], now).map(b => b.via), [undefined]);
  const evening = { start: new Date(t + 12 * HOUR).toISOString(), end: new Date(t + 12 * HOUR + 130_000).toISOString() };
  assert.equal(mergeBrushes([app], [evening], t + 13 * HOUR).length, 2);
  // Three unreplaced ones in a week are too many; the last 12 hours don't count yet.
  const apps = ["21", "22", "23"].map(d => ({ start: iso(`2026-12-${d} 07:00`), end: iso(`2026-12-${d} 07:03`), via: "app" }));
  assert.deepEqual(backupWeeks(apps, sp("2026-12-23 12:00")), []);
  assert.deepEqual(backupWeeks(apps, sp("2026-12-23 20:00")), [{ week: "2026-12-21", count: 3 }]);
});

test("a skip: everything but the night, for today or the week; a refusal ends it for good", () => {
  const ask = (now, kind = "skip", type) => requestSkip([], { now: sp(now), kind, type, reason: "flu", id: "1", token: "t" });
  assert.match(requestSkip([], { now: 0, kind: "skip", reason: "" }).error, /reason/);
  let s = ask("2026-12-23 08:00").skips;                                // a Wednesday
  assert.match(requestSkip(s, { now: sp("2026-12-23 09:00"), kind: "skip", reason: "flu" }).error, /waiting/);
  const why = (now, skips) => { const d = decide({ now: sp(now), skips }); return d.allowed ? "allowed" : d.reason; };
  assert.equal(why("2026-12-23 09:00", s), "not_brushed_today");         // asking isn't enough
  const day = approveSkip(s, { now: sp("2026-12-23 10:00"), token: "t", scope: "today" }).skips;
  assert.equal(why("2026-12-23 09:59", day), "not_brushed_today");
  assert.equal(why("2026-12-23 10:00", day), "allowed");
  assert.equal(why("2026-12-23 21:00", day), "allowed");                 // no workout, no brushes
  assert.equal(why("2026-12-23 23:30", day), "nightly_lockout");
  assert.equal(why("2026-12-24 08:00", day), "not_brushed_today");
  const week = approveSkip(s, { now: sp("2026-12-23 10:00"), token: "t", scope: "week" }).skips;
  assert.equal(why("2026-12-25 08:00", week), "allowed");                // Friday, no weight
  assert.equal(why("2026-12-27 22:00", week), "allowed");                // Sunday, nothing read
  assert.equal(why("2026-12-28 08:00", week), "not_brushed_today");
  assert.equal(decide({ now: sp("2026-12-27 12:00"), skips: week }).leaseSeconds, 900);
  assert.deepEqual([...skipState(week, sp("2026-12-26 12:00")).days.keys()].length, 5);
  const r = refuseSkip(week, { now: sp("2026-12-24 12:00"), token: "t" });
  assert.equal(r.wasApproved, true);
  assert.equal(why("2026-12-24 12:00", r.skips), "not_brushed_today");
  assert.equal(approveSkip(r.skips, { now: sp("2026-12-24 12:01"), token: "t", scope: "week" }).error, "refused");
  // Nobody answers → it lapses.
  assert.equal(skipStatus(s[0], sp("2026-12-24 08:00")), "lapsed");
  assert.equal(approveSkip(s, { now: sp("2026-12-24 08:00"), token: "t" }).error, "lapsed");
});

test("a credited workout counts once, as its type, and gives way to the real one", () => {
  const q = requestSkip([], { now: sp("2026-12-23 09:00"), kind: "workout", type: "lift", reason: "no signal", known: 0, id: "1", token: "t" }).skips;
  assert.equal(allWorkouts([], [], q).length, 0);
  const ok = approveSkip(q, { now: sp("2026-12-23 12:00"), token: "t" }).skips;
  const w = allWorkouts([], [], ok);
  assert.deepEqual([w.length, w[0].end, w[0].elevatedMin, w[0].lift], [1, iso("2026-12-23 09:00"), 0, true]);
  const late = readLift(hevyWorkout("a", "2026-12-23 08:00", "2026-12-23 08:45"));
  assert.deepEqual(allWorkouts([], [late], ok).map(x => Boolean(x.credit)), [false]);
  assert.equal(allWorkouts([], [], refuseSkip(ok, { now: sp("2026-12-23 13:00"), token: "t" }).skips).length, 0);
});

// ── through the handlers ─────────────────────────────────────────────────────

test("a lift from Hevy unlocks the evening, without any heart rate", async () => {
  resetMemory(); hevy.calls.length = 0;
  await (clock.set(sp("2026-12-21 08:00")), call("workout", { key: "p", body: { samples_csv: readings("2026-12-21 07:00", "2026-12-21 07:40", 140, WATCH).join("\n") } }));
  clock.set(sp("2026-12-22 08:00")); await twoBrushes("2026-12-22");
  hevy.events = []; await connect();
  clock.set(sp("2026-12-22 20:01")); await call("tick", { key: "c" });
  assert.equal(field(await mac("2026-12-22 20:02"), "reason"), "workout_due");
  hevy.events = [updated(hevyWorkout("a", "2026-12-22 20:10", "2026-12-22 20:50"))];
  clock.set(sp("2026-12-22 20:55")); await call("tick", { key: "c" });
  const t = await mac("2026-12-22 20:56");
  assert.deepEqual([field(t, "allowed"), field(t, "today_workout_lift"), field(t, "today_workout_via")], ["true", "true", "workout"]);
  assert.match((await call("pass", { key: "u", query: { format: "text" } })).body, /^Today's workout: done Tue 20:50 \(lift\)$/m);
  assert.equal(hevy.calls[0].key, "h");
  assert.match(hevy.calls[0].url, /since=2026-12-08/);
});

test("connecting Hevy from the phone: checked first, never in a URL, never shown again", async () => {
  resetMemory(); hevy.calls.length = 0; clock.set(sp("2026-12-22 12:00"));
  hevy.events = [updated(hevyWorkout("a", "2026-12-22 07:00", "2026-12-22 07:45"))];
  await call("tick", { key: "c" });
  assert.equal(hevy.calls.length, 0);                                    // no key, no calls
  assert.equal((await connect("h", "GET")).status, 400);
  assert.equal((await connect(" ")).status, 400);
  const bad = await connect("typo");
  assert.deepEqual([bad.status, bad.body], [400, "NO: The key wasn't saved. Hevy answered 401.\n"]);
  assert.equal((await call("pass", { key: "p", body: { action: "hevy-key", hevy_key: "h" } })).status, 401);
  hevy.calls.length = 0; await call("tick", { key: "c" });
  assert.equal(hevy.calls.length, 0);
  assert.match((await connect(" h ")).body, /^Hevy connected\. Lifts on record: 1\. The last one: Push, .*, 45 min\.$/m);
  assert.equal((await connect("typo")).status, 400);                     // a bad one doesn't replace a good one
  hevy.calls.length = 0; await call("tick", { key: "c" });
  assert.equal(hevy.calls[0].key, "h");
  assert.doesNotMatch(JSON.stringify((await call("events", { key: "u" })).body), /typo|hevy_key|"h"/);
});

test("Hevy down: lifts already fetched stay; the scheduler only complains after an hour", async () => {
  resetMemory();
  clock.set(sp("2026-12-21 08:00"));                                     // cardio Monday, so a lift will do Tuesday
  await call("workout", { key: "p", body: { samples_csv: readings("2026-12-21 07:00", "2026-12-21 07:40", 140, WATCH).join("\n") } });
  hevy.events = Array.from({ length: 12 }, (_, i) => updated(hevyWorkout(`w${i}`, "2026-12-22 07:00", "2026-12-22 07:45")));
  clock.set(sp("2026-12-22 08:00")); await connect();
  assert.equal((await call("tick", { key: "c" })).body.ok, true);        // two pages
  hevy.status = 401;
  clock.set(sp("2026-12-22 08:05")); assert.equal((await call("tick", { key: "c" })).body.ok, true);
  clock.set(sp("2026-12-22 09:06"));
  assert.match((await call("tick", { key: "c" })).body.problems[0], /Hevy hasn't been reachable .* 401/);
  await twoBrushes("2026-12-22");
  assert.equal(field(await mac("2026-12-22 12:00"), "today_workout_lift"), "true");
  hevy.status = 200; hevy.events = [];
  assert.equal((await call("tick", { key: "c" })).body.ok, true);
});

test("heart rate typed into Health doesn't count, and both of you hear about it once", async () => {
  resetMemory();
  const post = async (when, lines) => { clock.set(sp(when)); return (await call("workout", { key: "p", body: { samples_csv: lines.join("\n") } })).body; };
  // The old Shortcut (no source) still works until the first post with sources.
  assert.equal((await post("2026-12-22 08:00", readings("2026-12-22 07:00", "2026-12-22 07:40", 140))).sessionsFound.length, 1);
  let i = emails.length;
  // First post with sources: an older fake is ignored without an email.
  let r = await post("2026-12-23 08:00", [...readings("2026-12-23 07:00", "2026-12-23 07:40", 140, "Health"), ...readings("2026-12-23 06:00", "2026-12-23 06:35", 140, WATCH)]);
  assert.equal(r.sessionsFound.length, 1);
  assert.match(r.why, /not from the Watch: Health/);
  assert.deepEqual(mails(i), []);
  // From then on a fake is reported, once.
  const fake = readings("2026-12-24 07:00", "2026-12-24 07:40", 140, "Health");
  r = await post("2026-12-24 08:00", fake);
  assert.equal(r.sessionsFound.length, 0);
  assert.deepEqual(mails(i), ["me: Mac Lockout: a workout that didn't count (Zé has been told)", "partner: Randy: um treino que não veio do relógio"]);
  await post("2026-12-24 09:00", fake);
  assert.equal(mails(i).length, 2);
  // A few stray readings aren't worth an email; the old format no longer counts.
  i = emails.length;
  await post("2026-12-28 08:00", readings("2026-12-28 07:00", "2026-12-28 07:05", 140, "Health"));
  assert.match((await post("2026-12-29 08:00", readings("2026-12-29 07:00", "2026-12-29 07:40", 140))).why, /update the Report Workout Shortcut/);
  assert.deepEqual(mails(i), []);
});

test("brushing: Oral-B or the app; typed-in ones don't unlock; three backups in a week tell the partner", async () => {
  resetMemory(); hevy.events = [];
  const post = async (when, body) => { clock.set(sp(when)); return (await call("brush", { key: "p", body: { ...body, format: "text" } })).body; };
  await post("2026-12-20 08:00", { brushes_csv: brushSample("2026-12-20 07:50", "Oral-B") });
  let i = emails.length;
  assert.match(await post("2026-12-21 08:00", { brushes_csv: brushSample("2026-12-21 07:50", "Health") }), /1 ignored: not from Oral-B \(Health\)/);
  assert.deepEqual(mails(i), ["me: Mac Lockout: a brush that didn't count (Zé has been told)", "partner: Randy: uma escovação que não veio da escova"]);
  assert.equal(field(await mac("2026-12-21 08:01"), "reason"), "not_brushed_today");
  for (const d of ["21", "22", "23"]) {
    await post(`2026-12-${d} 08:05`, { event: "open" });
    assert.match(await post(`2026-12-${d} 08:08`, { event: "close" }), /counted as a brush/);
    assert.equal(field(await mac(`2026-12-${d} 08:09`), "brushed_today"), "true");
  }
  i = emails.length;
  for (const t of ["2026-12-23 09:00", "2026-12-23 21:00", "2026-12-23 21:05"]) { clock.set(sp(t)); await call("tick", { key: "c" }); }
  assert.deepEqual(mails(i).filter(s => /Oral-B|escova/.test(s)), ["me: Mac Lockout: 3 brushes this week without an Oral-B session (Zé has been told)", "partner: Randy: escovações sem registro da escova"]);
  assert.equal((await call("brush", { key: "p", body: { event: "nap" } })).status, 400);
});

test("a skip through the partner's link: opening it does nothing, approving unlocks, refusing locks again", async () => {
  resetMemory(); hevy.events = [];
  clock.set(sp("2026-12-23 08:00"));
  let i = emails.length;
  let r = await call("pass", { key: "u", query: { action: "skip", reason: "febre <b>", format: "text" } });
  assert.match(r.body, /^Sent to Zé\. The Mac unlocks once Zé approves/);
  assert.match(r.body, /^Waiting for your partner: a skip, asked Wed 08:00$/m);
  assert.deepEqual(mails(i), ["partner: O Randy pede uma liberação do Mac"]);   // you don't get the link
  const token = emails.at(-1).text.match(/confirm\?t=(\S+)/)[1];
  r = await call("confirm", { query: { t: token } });
  assert.match(r.body, /Aprovar só hoje/); assert.match(r.body, /febre &lt;b&gt;/);
  assert.equal(field(await mac("2026-12-23 08:05"), "reason"), "not_brushed_today");
  i = emails.length;
  r = await call("confirm", { method: "POST", body: { t: token, do: "approve-week" } });
  assert.match(r.body, /Aprovado/); assert.match(r.body, /Recusar/); assert.doesNotMatch(r.body, /Aprovar só hoje/);
  assert.deepEqual(mails(i).map(s => s.replace(/until .*/, "until")), ["me: Mac Lockout: skip approved until", "partner: Liberação do Mac aprovada"]);
  assert.match(emails.at(-1).text, new RegExp(`confirm\\?t=${token}`));    // he can still refuse
  let t = await mac("2026-12-23 21:00");
  assert.deepEqual([field(t, "allowed"), field(t, "skip_until"), field(t, "today_workout_via")], ["true", "2026-12-28T03:00:00.000Z", "skip"]);
  i = emails.length;
  await call("confirm", { method: "POST", body: { t: token, do: "refuse" } });
  assert.deepEqual(mails(i), ["me: Mac Lockout: Zé refused your skip", "partner: Pedido do Randy recusado"]);
  assert.equal(field(await mac("2026-12-23 21:01"), "allowed"), "false");
  i = emails.length;
  r = await call("confirm", { method: "POST", body: { t: token, do: "approve-week" } });
  assert.match(r.body, /Nada mudou/);
  assert.deepEqual(mails(i), []);
  assert.equal(field(await mac("2026-12-23 21:02"), "allowed"), "false");
});

test("a workout credit, and a request whose email fails isn't stored", async () => {
  resetMemory(); hevy.events = [];
  clock.set(sp("2026-12-23 08:00")); await twoBrushes("2026-12-23");
  clock.set(sp("2026-12-23 20:05"));
  mailer.fail = true;
  let r = await call("pass", { key: "u", query: { action: "credit", type: "cardio", reason: "Watch died" } });
  mailer.fail = false;
  assert.equal(r.status, 400); assert.match(r.body.error, /couldn't be sent/);
  assert.equal((await call("pass", { key: "u", query: { action: "credit", type: "yoga", reason: "Watch died" } })).status, 400);
  // A day pass in progress is cancelled when the credit comes through.
  await call("pass", { key: "u", query: { action: "day", reason: "just in case" } });
  r = await call("pass", { key: "u", query: { action: "credit", type: "cardio", reason: "Watch died" } });
  assert.equal(r.status, 200);
  const token = emails.findLast(e => /contar um treino/.test(e.subject)).text.match(/confirm\?t=(\S+)/)[1];
  await call("confirm", { method: "POST", body: { t: token, do: "approve" } });
  const t = await mac("2026-12-23 20:10");
  assert.deepEqual([field(t, "allowed"), field(t, "today_workout_via"), field(t, "day_pass"), field(t, "day_passes_left")], ["true", "credit", "none", "4"]);
});
