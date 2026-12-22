// Workout history: the server's side (lib/history.js) and the Google Sheet's script
// (sheet/workout-history.gs), which runs here against a stand-in for Google's services.

import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { clock, resetMemory } from "./memory.js";
import { decide, detectSessions, mergeSessions } from "../lib/rules.js";

Object.assign(process.env, { MAC_KEY: "m", PHONE_KEY: "p", USER_KEY: "u", ADMIN_KEY: "a", CRON_KEY: "c" });
const api = {};
for (const n of ["workout", "events", "weight"]) api[n] = (await import(`../api/${n}.js`)).default;
const { redis, K } = await import("../lib/store.js");

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const sp = s => Date.parse(`${s.replace(" ", "T")}:00-03:00`);
const iso = s => new Date(sp(s)).toISOString();
const hr = (from, to, bpm = 130) => { const o = []; for (let t = sp(from); t <= sp(to); t += 30_000) o.push({ t: new Date(t).toISOString(), bpm, source: "Randy's Apple Watch" }); return o; };
async function call(name, when, { key, query = {}, body }) {
  clock.set(sp(when));
  let status = 200, out;
  const res = { status(s) { status = s; return res; }, setHeader() {}, json(o) { out = o; return res; }, send(s) { out = s; return res; } };
  await api[name]({ method: body ? "POST" : "GET", headers: { authorization: `Bearer ${key}` }, query, body }, res);
  return { status, body: out };
}
const history = async (when, key = "u") => (await call("events", when, { key, query: { view: "history" } })).body;

test("one run sent twice is one workout, even when the re-send has only its end", () => {
  const run = hr("2027-01-11 08:00", "2027-01-11 09:10"), late = run.filter(x => Date.parse(x.t) >= sp("2027-01-11 08:30"));
  const now = sp("2027-01-12 08:30");
  const both = mergeSessions(mergeSessions([], detectSessions(run), now), detectSessions(late), now);
  assert.deepEqual(both.map(s => s.durationMin), [70]);
  assert.equal(decide({ now, sessions: both }).checks.week.total, 1);
  // A copy stored before this rule goes at the next post, whatever the order.
  for (const old of [[run, late], [late, run]]) assert.deepEqual(mergeSessions(old.flatMap(x => detectSessions(x)), [], now).map(s => s.durationMin), [70]);
  // Two real workouts stay two, also when a piece touching both is sent.
  const a = detectSessions(hr("2027-01-11 08:00", "2027-01-11 10:00")), b = detectSessions(hr("2027-01-11 10:10", "2027-01-11 10:45"));
  assert.equal(mergeSessions([...a, ...b], [], now).length, 2);
  assert.equal(mergeSessions([...a, ...b], detectSessions(hr("2027-01-11 09:30", "2027-01-11 10:20")), now).length, 2);
});

test("the server's history: cardio with its name, lifts with their heart rate, weights; USER_KEY only", async () => {
  resetMemory();
  await call("workout", "2027-01-12 09:00", { key: "p", body: { samples: [...hr("2027-01-12 07:00", "2027-01-12 07:40"), ...hr("2027-01-12 08:00", "2027-01-12 08:12", 95)] } });
  assert.deepEqual((await call("workout", "2027-01-12 09:01", { key: "p", body: { kind: "  Run " } })).body, { named: iso("2027-01-12 07:00"), kind: "Run" });
  // Sent again without a name: the name stays.
  await call("workout", "2027-01-12 09:05", { key: "p", body: { samples: hr("2027-01-12 07:00", "2027-01-12 07:40") } });
  // A lift worn on the Watch, then 35 minutes on the bike.
  await redis().set(K.hevy, { lifts: [{ id: "L1", title: "Push", start: iso("2027-01-13 07:00"), end: iso("2027-01-13 08:00"), durationMin: 60, sets: 12, volumeKg: 5000 }] });
  await call("workout", "2027-01-13 09:00", { key: "p", body: { kind: "Bike", samples: hr("2027-01-13 07:00", "2027-01-13 08:35") } });
  await call("weight", "2027-01-13 09:10", { key: "p", body: { kg: 95.2 } });

  const h = await history("2027-01-13 10:00");
  assert.equal(h.since, iso("2027-01-12 07:00"));
  assert.deepEqual(h.workouts.map(w => [w.lift ? w.id : "watch", w.minutes, w.cardio, w.kind, w.above120, w.maxBpm, w.counted]), [
    ["watch", 40, true, "Run", 40, 130, true], ["L1", 60, false, null, 60, null, true], ["watch", 35, true, "Bike", 35, null, true]]);
  assert.deepEqual(h.weights.map(w => w.kg), [95.2]);
  assert.equal((await call("events", "2027-01-13 10:00", { key: "p", query: { view: "history" } })).status, 401);
  assert.ok(Array.isArray((await call("events", "2027-01-13 10:00", { key: "u" })).body.events));   // the event log is as before
  assert.match((await call("workout", "2027-01-15 10:00", { key: "p", body: { kind: "Run" } })).body.error, /no cardio in the last 24 hours/);
});

// ── the Sheet's script ───────────────────────────────────────────────────────

// Enough of a Google Sheet: cells, its row limit, and setValues' size check.
class FakeSheet {
  constructor(name) { this.name = name; this.cells = []; this.max = 1000; this.hidden = []; }
  getLastRow() { for (let i = this.cells.length; i > 0; i--) if ((this.cells[i - 1] || []).some(c => c !== "" && c !== undefined)) return i; return 0; }
  getLastColumn() { return Math.max(0, ...this.cells.map(r => (r || []).reduce((m, c, i) => (c !== "" && c !== undefined ? i + 1 : m), 0))); }
  getMaxRows() { return this.max; }
  insertRowsAfter(_, n) { this.max += n; }
  setFrozenRows() {} hideColumns(n) { this.hidden.push(n); } hideSheet() { this.hidden = true; } getName() { return this.name; }
  setColumnWidth(c) { assert.ok(c >= 1); } setRowHeight() {} setHiddenGridlines() {} setConditionalFormatRules(r) { this.rules = r; this.styled = (this.styled || 0) + 1; }
  charts = [];
  getCharts() { return this.charts.slice(); } insertChart(c) { this.charts.push(c); } removeChart(c) { this.charts.splice(this.charts.indexOf(c), 1); }
  newChart() {
    const c = { options: {} }, b = { setChartType(t) { assert.ok(t); c.type = t; return b; }, addRange(r) { c.range = r; return b; }, setNumHeaders: () => b,
      setOption(k, v) { c.options[k] = v; return b; }, setPosition(row, col) { Object.assign(c, { row, col }); return b; }, build: () => c };
    return b;
  }
  getRange(r, c, h = 1, w = 1) {
    assert.ok(r >= 1 && h >= 1 && w >= 1 && r + h - 1 <= this.max, `${this.name}: range outside the sheet`);
    const s = this, range = {
      getValues: () => Array.from({ length: h }, (_, i) => Array.from({ length: w }, (_, j) => s.cells[r - 1 + i]?.[c - 1 + j] ?? "")),
      getValue: () => range.getValues()[0][0],
      setValues(v) { assert.equal(v.length, h); v.forEach((row, i) => { assert.equal(row.length, w); row.forEach((x, j) => { (s.cells[r - 1 + i] ||= [])[c - 1 + j] = x; }); }); return range; },
      setValue(x) { return range.setValues([[x]]); },
      clearContent() { return range.setValues(Array.from({ length: h }, () => Array(w).fill(""))); },
      getSheet: () => s, getRow: () => r, getColumn: () => c, setDataValidation(v) { s.choices = v; return range; },
    };
    for (const f of ["setFontWeight", "setNumberFormat", "setFontColor", "setFontSize", "setBackground", "setWrap", "setVerticalAlignment", "setHorizontalAlignment"]) range[f] = () => range;
    return range;
  }
}
// Google's builders: every call returns the builder, build() returns what was asked for.
const builder = () => { const got = {}, b = new Proxy({}, { get: (_, k) => (k === "build" ? () => got : (...a) => { got[k] = a; return b; }) }); return b; };

const source = readFileSync(new URL("../../sheet/workout-history.gs", import.meta.url), "utf8");
function google() {
  const g = { sheets: [], props: {}, triggers: [], alerts: [], answers: [], hevy: [], events: null, status: {}, calls: [], server: async () => ({ events: [] }), history: { events: [] } };
  const reply = (code, body) => ({ getResponseCode: () => code, getContentText: () => JSON.stringify(body) });
  const ui = { ButtonSet: {}, Button: { OK: "ok" }, alert: t => g.alerts.push(t), prompt: () => { const a = g.answers.shift(); return { getSelectedButton: () => (a === null ? "cancel" : "ok"), getResponseText: () => a }; } };
  const store = { getProperty: k => g.props[k] ?? null, setProperty: (k, v) => { g.props[k] = v; }, deleteProperty: k => { delete g.props[k]; } };
  const ss = { setSpreadsheetTimeZone() {}, getSheetByName: n => g.sheets.find(s => s.name === n) || null, insertSheet: (n, i = g.sheets.length) => { const s = new FakeSheet(n); g.sheets.splice(i, 0, s); return s; }, getNumSheets: () => g.sheets.length };
  g.ctx = vm.createContext({
    Date, console,
    SpreadsheetApp: { getActive: () => ss, getUi: () => ui, flush() {}, newDataValidation: builder, newConditionalFormatRule: builder },
    Charts: { ChartType: { COLUMN: "COLUMN", LINE: "LINE" } },
    PropertiesService: { getUserProperties: () => store },
    LockService: { getDocumentLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    Utilities: { sleep() {}, formatDate: (d, _tz, f) => { const x = new Date(d - 3 * HOUR); return f === "MMM d" ? x.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) : x.toISOString(); } },
    ScriptApp: { getProjectTriggers: () => g.triggers.slice(), deleteTrigger: t => g.triggers.splice(g.triggers.indexOf(t), 1),
      newTrigger: f => ({ timeBased: () => ({ everyHours: () => ({ create: () => g.triggers.push({ getHandlerFunction: () => f }) }) }) }) },
    UrlFetchApp: { fetch(url, { headers }) {
      const u = new URL(url); g.calls.push(u.pathname);
      if (g.status[u.host]) return reply(g.status[u.host], {});
      if (u.host === "app.test") return headers.Authorization === "Bearer u" ? reply(200, g.history) : reply(401, {});
      if (headers["api-key"] !== "h") return reply(401, {});
      const list = u.pathname.endsWith("/events") ? g.events : g.hevy, page = Number(u.searchParams.get("page")), size = Number(u.searchParams.get("pageSize"));
      return reply(200, { page, page_count: Math.ceil(list.length / size), [u.pathname.endsWith("/events") ? "events" : "workouts"]: list.slice((page - 1) * size, page * size) });
    } },
  });
  vm.runInContext(source, g.ctx);
  g.tab = n => g.sheets.find(s => s.name === n).cells;
  g.rows = n => g.tab(n).slice(1).filter(r => r.some(c => c !== ""));
  return g;
}
const set = (kg, reps, type = "normal") => ({ index: 0, type, weight_kg: kg, reps, distance_meters: null, duration_seconds: null, rpe: null });
const workout = (id, start, title = "Push", sets = [set(20, 10, "warmup"), set(60, 8), set(62.5, 6)]) =>
  ({ id, title, start_time: iso(start), end_time: new Date(sp(start) + 45 * MIN).toISOString(), exercises: [{ title: "Bench Press (Barbell)", pinned_notes: [{ content: "elbows in" }], sets }] });
const setUp = (g, link = "") => { g.answers = ["h", link]; g.ctx.setUp(); };
const LINK = "https://app.test/api/pass?key=u&format=text";

test("Sheet: set up loads every lift and set, then checks once an hour", () => {
  const g = google();
  g.hevy = Array.from({ length: 23 }, (_, i) => workout(`w${i}`, `2027-01-${String(28 - i).padStart(2, "0")} 07:00`));
  setUp(g); setUp(g);
  assert.equal(g.triggers.length, 1);
  assert.deepEqual(g.alerts.at(-1).split("\n"), ["Hevy: up to date.", "Cardio and body weight: not set up."]);
  assert.equal(g.rows("Workouts").length, 23);
  assert.equal(g.rows("Sets").length, 69);
  const [w] = g.rows("Workouts");
  assert.deepEqual([w[0].toISOString(), ...w.slice(3, 8), w[10], w[11]], [iso("2027-01-28 07:00"), 45, "Lift", "Push", 855, 2, "yes", "w0"]);
  assert.deepEqual(g.rows("Sets").slice(0, 3).map(r => r.slice(2, 7).concat(r[10])), [
    ["Bench Press (Barbell)", 1, "warmup", 20, 10, "elbows in"], ["Bench Press (Barbell)", 2, "normal", 60, 8, ""], ["Bench Press (Barbell)", 3, "normal", 62.5, 6, ""]]);
  assert.ok(!JSON.stringify(g.sheets.map(s => s.cells)).includes('"h"'), "the key is never in a cell");
});

test("Sheet: a wrong Hevy key or link isn't saved", () => {
  const g = google();
  g.answers = ["wrong"]; g.ctx.setUp();
  assert.match(g.alerts[0], /Not saved\. Hevy refused the key/);
  g.answers = ["h", "https://app.test/"]; g.ctx.setUp();
  assert.match(g.alerts[1], /no address and key/);
  assert.deepEqual([g.props.serverKey, g.triggers.length], [undefined, 0]);
});

test("Sheet: edits and deletions in Hevy follow; your own columns and rows stay", () => {
  const g = google();
  g.hevy = [workout("b", "2027-01-13 07:00"), workout("a", "2027-01-11 07:00")];
  setUp(g);
  g.tab("Workouts")[0][12] = "My notes"; g.tab("Workouts")[1][12] = "note b"; g.tab("Workouts")[2][12] = "note a";
  g.tab("Workouts").push(["", "", "", "", "", "typed by hand", "", "", "", "", "", "", ""]);
  g.events = [{ type: "updated", workout: workout("c", "2027-01-14 07:00", "=5x5") }, { type: "updated", workout: workout("a", "2027-01-11 07:00", "Pull", [set(80, 5)]) }, { type: "deleted", id: "b" }, { type: "updated", workout: workout("b", "2027-01-13 07:00") }];
  g.ctx.hourlyUpdate();
  assert.deepEqual(g.rows("Workouts").map(r => [r[5], r[11], r[12]]), [[" =5x5", "c", ""], ["Pull", "a", "note a"], ["typed by hand", "", ""]]);
  assert.deepEqual(g.rows("Sets").map(r => r[11]), ["c#0#0", "c#0#1", "c#0#2", "a#0#0"]);
  const before = JSON.stringify(g.sheets.map(s => s.cells));
  g.ctx.hourlyUpdate();
  assert.equal(JSON.stringify(g.sheets.map(s => s.cells)).replace(/Updated [^ ]+/g, ""), before.replace(/Updated [^ ]+/g, ""));
});

test("Sheet: cardio and weight from the real server; kept after the server forgets them", async () => {
  resetMemory();
  const g = google();
  g.hevy = [workout("L1", "2027-01-13 07:00")]; g.events = [];
  g.history = { events: [] };
  setUp(g, LINK);
  assert.match(g.alerts.at(-1), /the server doesn't share them yet/);   // before the server has the change: no error
  g.ctx.hourlyUpdate();

  await call("workout", "2027-01-12 08:00", { key: "p", body: { kind: "Run", samples: hr("2027-01-12 07:00", "2027-01-12 07:40") } });
  await call("weight", "2027-01-12 08:10", { key: "p", body: { kg: 95.2 } });
  await redis().set(K.hevy, { lifts: [{ id: "L1", title: "Push", start: iso("2027-01-13 07:00"), end: iso("2027-01-13 07:45"), durationMin: 45, sets: 2, volumeKg: 855 }] });
  await call("workout", "2027-01-13 08:00", { key: "p", body: { samples: hr("2027-01-13 07:00", "2027-01-13 07:45") } });
  g.history = await history("2027-01-13 09:00");
  g.ctx.hourlyUpdate();
  const seen = () => g.rows("Workouts").map(r => [r[3], r[4], r[5], r[8], r[9], r[12]]);
  assert.deepEqual(seen(), [[45, "Lift", "Push", 45, "", undefined], [40, "Cardio", "Run", 40, 130, undefined]]);
  assert.deepEqual(g.rows("Body weight").map(r => r[2]), [95.2]);

  // More of the same run arrives, from an earlier start: still one row, and your note stays with it.
  g.tab("Workouts")[2][12] = "felt good";
  await call("workout", "2027-01-13 09:10", { key: "p", body: { samples: hr("2027-01-12 06:50", "2027-01-12 07:40") } });
  // An edit in Hevy keeps the lift's heart-rate minutes.
  g.events = [{ type: "updated", workout: workout("L1", "2027-01-13 07:00", "Push day") }];
  g.history = { ...(await history("2027-01-13 09:15")) };
  g.ctx.hourlyUpdate();
  assert.deepEqual(seen(), [[45, "Lift", "Push day", 45, "", ""], [50, "Cardio", "Run", 50, 130, "felt good"]]);

  // Four months later the server has only a new run. The old rows stay.
  g.events = [];
  await call("workout", "2027-05-20 08:00", { key: "p", body: { samples: hr("2027-05-20 07:00", "2027-05-20 07:40") } });
  await call("weight", "2027-05-21 08:00", { key: "p", body: { kg: 91 } });
  g.history = await history("2027-05-21 09:00");
  assert.equal(g.history.weights.length, 1);
  g.ctx.hourlyUpdate(); g.ctx.hourlyUpdate();
  assert.deepEqual(g.rows("Workouts").map(r => r[5]), ["Cardio", "Push day", "Run"]);
  assert.deepEqual(g.rows("Body weight").map(r => r[2]), [91, 95.2]);
  // A server that lost its data deletes nothing either.
  resetMemory(); g.history = await history("2027-05-21 10:00");
  g.ctx.hourlyUpdate();
  assert.equal(g.rows("Workouts").length, 3);
});

test("Sheet: one source failing doesn't stop the other, and Google hears about it", () => {
  const g = google();
  g.hevy = [workout("a", "2027-01-11 07:00")]; g.events = [];
  setUp(g, LINK);
  const since = g.props.hevySince;
  g.status["api.hevyapp.com"] = 503;
  g.history = { since: iso("2027-01-12 07:00"), workouts: [{ start: iso("2027-01-12 07:00"), end: iso("2027-01-12 07:40"), minutes: 40, cardio: true, kind: null, above120: 30, maxBpm: 150, counted: true }], weightsSince: null, weights: [] };
  assert.throws(() => g.ctx.hourlyUpdate(), /Hevy answered 503/);
  assert.equal(g.rows("Workouts").length, 2);
  assert.equal(g.props.hevySince, since, "the next run asks Hevy from the same point");
  g.tab("Workouts")[0].splice(3, 0, "Mine");
  assert.throws(() => g.ctx.hourlyUpdate(), /columns of "Workouts" were moved/);
});

test("Sheet: the summary by week and by exercise, and room for more than 1,000 sets", () => {
  const g = google();
  g.hevy = Array.from({ length: 60 }, (_, i) => workout(`w${i}`, new Date(sp("2027-06-13 23:30") - i * DAY - 3 * HOUR).toISOString().slice(0, 16).replace("T", " "), "Push", Array.from({ length: 20 }, () => set(60 - i / 2, 8))));
  setUp(g);
  assert.equal(g.rows("Sets").length, 1200);
  const s = g.tab("Summary");
  // Jun 13 2027 23:30 in São Paulo is still Sunday: it belongs to the week of Mon Jun 7.
  assert.deepEqual(s[3].slice(0, 6).map(x => (x.toISOString ? x.toISOString() : x)), [iso("2027-06-07 00:00"), 7, 0, 7, 0, 7 * 20 * 8 * 58.5]);
  assert.deepEqual(s[3].slice(9, 12), ["Bench Press (Barbell)", 60, 8]);
  assert.equal(s[3][14], 1200);
});

test("Sheet: the dashboard: this week, 12 weeks of charts, and an exercise you pick", () => {
  const g = google();
  clock.set(sp("2027-02-05 10:00"));   // a Friday
  g.events = [];
  const squat = (id, day, kg) => { const w = workout(id, day, "Legs", [set(200, 1, "warmup"), set(kg, 5), set(kg - 5, 8)]); w.exercises[0].title = "Squat"; return w; };
  g.hevy = [workout("a", "2027-02-01 07:00"), squat("b", "2027-01-20 07:00", 100), squat("c", "2027-01-27 07:00", 105), workout("d", "2027-01-25 07:00"), workout("e", "2027-01-22 07:00")];
  g.history = { since: iso("2027-01-20 07:00"), weightsSince: iso("2027-01-22 07:00"), weights: [{ at: iso("2027-01-22 07:00"), kg: 95 }, { at: iso("2027-01-29 07:00"), kg: 94.6 }, { at: iso("2027-02-05 07:00"), kg: 94.2 }],
    workouts: [{ start: iso("2027-02-03 07:00"), end: iso("2027-02-03 07:40"), minutes: 40, cardio: true, kind: "Run", above120: 32, maxBpm: 150, counted: true }] };
  setUp(g, LINK);
  assert.deepEqual(g.alerts.at(-1).split("\n"), ["Hevy: up to date.", "Cardio and body weight: up to date."]);
  assert.deepEqual(g.sheets.map(s => s.name), ["Dashboard", "Summary", "Workouts", "Sets", "Body weight", "Chart data"]);
  const dash = g.tab("Dashboard"), data = g.tab("Chart data"), sheet = g.sheets[0];
  assert.deepEqual([1, 3, 5, 7].map(c => [3, 4, 5].map(r => dash[r][c])), [["Workouts this week", 2, "Goal: 5"], ["Cardio this week", 1, "Goal: 2 or more"], ["Lifts this week", 1, "Goal: 2 or more"], ["Body weight", "94.2 kg", "0.4 kg less than Jan 29"]]);
  // Twelve weeks, oldest first, empty ones included; this week last.
  assert.deepEqual([data[1].slice(0, 4), data[11].slice(0, 4), data[12].slice(0, 4), data[13]?.[0] || ""], [["Nov 16", 0, 0, 0], ["Jan 25", 0, 2, 0], ["Feb 1", 1, 1, 0], ""]);
  assert.deepEqual([data[12][6], data[12][9]], [855, 32]);
  assert.deepEqual(data.slice(1, 4).map(r => r.slice(12, 14)), [[95, 85], [94.6, 85], [94.2, 85]]);
  const lifted = () => data.slice(1).filter(r => r[16]).map(r => r[16]);
  assert.equal(dash[39][1], "Bench Press (Barbell)");
  assert.deepEqual(lifted(), [62.5, 62.5, 62.5]);

  // Picking another exercise redraws only that chart, and the hourly update keeps the pick.
  dash[39][1] = "Squat";
  g.ctx.onEdit({ range: sheet.getRange(40, 2) });
  assert.deepEqual(lifted(), [100, 105]);   // warm-ups don't count
  assert.equal(sheet.charts.length, 5);
  const kept = sheet.charts[0];
  g.ctx.hourlyUpdate();
  assert.deepEqual([dash[39][1], lifted()], ["Squat", [100, 105]]);
  // The look is applied once: your own changes stay until you ask for a reset.
  assert.equal(sheet.charts[0], kept);
  const table = g.sheets.find(s => s.name === "Workouts"), styled = table.styled;
  g.ctx.hourlyUpdate(); assert.equal(table.styled, styled);
  g.ctx.resetLook(); assert.notEqual(sheet.charts[0], kept); assert.equal(sheet.charts.length, 5);
});

test("Sheet: an empty one gets a dashboard too, and a broken dashboard doesn't stop the data", () => {
  const g = google();
  setUp(g);
  assert.deepEqual([g.tab("Dashboard")[4][1], g.tab("Dashboard")[4][7]], [0, "None yet"]);
  g.hevy = [workout("a", "2027-01-11 07:00")];
  g.ctx.writeDashboard = () => { throw new Error("no charts today"); };
  assert.throws(() => g.ctx.hourlyUpdate(), /Dashboard: no charts today/);
  assert.equal(g.rows("Workouts").length, 1);
});
