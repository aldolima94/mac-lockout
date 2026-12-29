/**
 * Workout history: a Google Sheet that fills itself.
 *
 * Paste this whole file into the Sheet's Extensions → Apps Script, save, reload the
 * Sheet, then use the new menu: Workouts → Set up. (README, "Workout history".)
 *
 * Every hour it adds what's new:
 *   lifts                  from Hevy (every exercise and set)
 *   cardio, body weight    from the mac-lockout server (/api/events?view=history)
 *
 * The keys are kept in your own script properties, never in a cell.
 * Your own columns are safe to the right of each table: they move with their row.
 *
 * @OnlyCurrentDoc
 */

var HEVY = 'https://api.hevyapp.com/v1';
var TZ = 'America/Sao_Paulo';            // the days the Mac's rules use
var GOAL_KG = 85;                         // the line in the body weight chart (the server's weightGoalKg)
var GOALS = { all: 5, cardio: 2, lifts: 2 };   // a week, as on the Mac from Jan 4 2027
var CHART_WEEKS = 12;                     // the server's cardio goes back 90 days when the Sheet is new
var LOOK = '1';                           // a new number restyles the tabs once
var MIN = 60000, DAY = 86400000, TZ_MS = 3 * 3600000;

// The last column of each table is its hidden ID.
var TABLES = {
  'Workouts': {
    head: ['Date', 'Start', 'End', 'Minutes', 'Type', 'Name', 'Total kg', 'Sets', 'Min above 120 bpm', 'Top heart rate', 'Counted', 'ID'],
    format: ['ddd, mmm d, yyyy', 'hh:mm', 'hh:mm', '0', '@', '@', '#,##0', '0', '0', '0', '@', '@'],
  },
  'Sets': {
    head: ['Date', 'Workout', 'Exercise', 'Set', 'Kind', 'Weight kg', 'Reps', 'Meters', 'Seconds', 'RPE', 'Notes', 'ID'],
    format: ['ddd, mmm d, yyyy', '@', '@', '0', '@', '0.##', '0', '0', '0', '0.#', '@', '@'],
  },
  'Body weight': {
    head: ['Date', 'Time', 'kg', 'ID'],
    format: ['ddd, mmm d, yyyy', 'hh:mm', '0.0', '@'],
  },
};
var W = { date: 0, start: 1, end: 2, minutes: 3, type: 4, name: 5, kg: 6, sets: 7, above: 8, top: 9, counted: 10 };

// ── menu ─────────────────────────────────────────────────────────────────────

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Workouts')
    .addItem('Update now', 'updateNow')
    .addItem('Set up', 'setUp')
    .addItem('Reload everything from Hevy', 'reloadHevy')
    .addItem('Reset colors and charts', 'resetLook')
    .addToUi();
}

function setUp() {
  var ui = SpreadsheetApp.getUi(), props = PropertiesService.getUserProperties();

  var a = ui.prompt('Hevy (1 of 2)', 'Paste your Hevy API key. Leave it empty to keep the one you already gave.', ui.ButtonSet.OK_CANCEL);
  if (a.getSelectedButton() !== ui.Button.OK) return;
  var key = a.getResponseText().trim();
  if (key) {
    try { getJson(HEVY + '/workouts?page=1&pageSize=1', { 'api-key': key }, 'Hevy'); }
    catch (e) { ui.alert('Not saved. ' + e.message); return; }
    props.setProperty('hevyKey', key);
    props.deleteProperty('hevySince');
  }

  var b = ui.prompt('mac-lockout (2 of 2)', 'Paste your mac-lockout status link (https://…/api/pass?key=…). Leave it empty to skip cardio and body weight for now.', ui.ButtonSet.OK_CANCEL);
  if (b.getSelectedButton() !== ui.Button.OK) return;
  var link = b.getResponseText().trim();
  if (link) {
    var parsed = parseLink(link);
    if (!parsed) { ui.alert("Not saved: that link has no address and key in it. It looks like https://…/api/pass?key=…"); return; }
    props.setProperty('serverUrl', parsed.url);
    props.setProperty('serverKey', parsed.key);
  }

  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'hourlyUpdate') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('hourlyUpdate').timeBased().everyHours(1).create();
  updateNow();
}

function parseLink(link) {
  var url = /^https:\/\/[^\/?#\s]+/.exec(link), key = /[?&]key=([^&#\s]+)/.exec(link);
  return url && key ? { url: url[0], key: decodeURIComponent(key[1]) } : null;
}

function reloadHevy() {
  PropertiesService.getUserProperties().deleteProperty('hevySince');
  updateNow();
}

function resetLook() {
  PropertiesService.getUserProperties().deleteProperty('look');
  updateNow();
}

function updateNow() {
  var r = update();
  SpreadsheetApp.getUi().alert(r.lines.join('\n'));
}

// The hourly run. An error here makes Google email you.
function hourlyUpdate() {
  var r = update();
  if (r.failed) throw new Error(r.lines.join(' '));
}

// ── the update ───────────────────────────────────────────────────────────────

function update() {
  var lock = LockService.getDocumentLock();
  if (!lock.tryLock(30000)) return { failed: false, lines: ['An update is already running.'] };
  try {
    var props = PropertiesService.getUserProperties(), now = Date.now(), failed = false, lines = [];
    var ss = SpreadsheetApp.getActive();
    ss.setSpreadsheetTimeZone(TZ);
    var workouts = readTable(ss, 'Workouts'), sets = readTable(ss, 'Sets'), weights = readTable(ss, 'Body weight');

    var hevyKey = props.getProperty('hevyKey'), hevyDone = false;
    if (!hevyKey) lines.push('Hevy: not set up.');
    else {
      try {
        // No workouts in the Sheet: start over with everything.
        var changes = fetchHevy(hevyKey, workouts.rows.some(isHevy) ? Number(props.getProperty('hevySince')) : 0);
        applyHevy(workouts, sets, changes);
        hevyDone = true;
        lines.push('Hevy: up to date.');
      } catch (e) { failed = true; lines.push('Hevy: ' + e.message); }
    }

    var url = props.getProperty('serverUrl'), key = props.getProperty('serverKey');
    if (!url || !key) lines.push('Cardio and body weight: not set up.');
    else {
      try {
        var h = getJson(url + '/api/events?view=history', { Authorization: 'Bearer ' + key }, 'mac-lockout');
        if (!h.workouts) lines.push("Cardio and body weight: the server doesn't share them yet.");
        else { applyServer(workouts, weights, h); lines.push('Cardio and body weight: up to date.'); }
      } catch (e) { failed = true; lines.push('Cardio and body weight: ' + e.message); }
    }

    writeTable(workouts); writeTable(sets); writeTable(weights);
    writeSummary(ss, workouts.rows, sets.rows, weights.rows, now, lines);
    try {
      var fresh = props.getProperty('look') !== LOOK;
      if (fresh) [workouts, sets, weights].forEach(styleTable);
      writeDashboard(ss, workouts.rows, sets.rows, weights.rows, now, lines, fresh);
      props.setProperty('look', LOOK);
    } catch (e) { failed = true; lines.push('Dashboard: ' + e.message); }
    SpreadsheetApp.flush();
    // Only once it's all written, so a run that stops halfway is done again.
    if (hevyDone) props.setProperty('hevySince', String(now));
    return { failed: failed, lines: lines };
  } finally { lock.releaseLock(); }
}

function getJson(url, headers, who) {
  var why = '';
  for (var i = 0; i < 3; i++) {
    if (i) Utilities.sleep(2000 * i);
    var r;
    try { r = UrlFetchApp.fetch(url, { headers: headers, muteHttpExceptions: true }); }
    catch (e) { why = "couldn't reach " + who + '.'; continue; }
    var code = r.getResponseCode();
    if (code === 200) return JSON.parse(r.getContentText());
    if (code === 401 || code === 403) throw new Error(who + ' refused the key. Run Workouts → Set up again.');
    why = who + ' answered ' + code + '.';
    if (code !== 429 && code < 500) break;
  }
  throw new Error(why);
}

// since 0: every workout. Otherwise what changed since then (with two days to spare).
function fetchHevy(key, since) {
  var out = { updated: [], deleted: [] }, seen = {}, page = 1, pages = 1;
  do {
    var url = since
      ? HEVY + '/workouts/events?page=' + page + '&pageSize=10&since=' + encodeURIComponent(new Date(since - 2 * DAY).toISOString())
      : HEVY + '/workouts?page=' + page + '&pageSize=10';
    var body = getJson(url, { 'api-key': key }, 'Hevy');
    var list = since ? body.events : body.workouts;
    if (!Array.isArray(list)) throw new Error("Hevy's answer has no workouts.");
    list.forEach(function (x) {
      var w = since ? x.workout : x, id = since && x.type === 'deleted' ? x.id : w && w.id;
      if (!id || seen[id]) return;            // newest first: older events about it don't matter
      seen[id] = true;
      if (since && x.type === 'deleted') out.deleted.push(id); else out.updated.push(w);
    });
    pages = Number(body.page_count) || 1;
  } while (++page <= pages);
  return out;
}

// ── rows: { id, v: [the table's columns, without the ID], x: [your own columns] } ─────

function ms(v) { return v === '' || v == null ? NaN : new Date(v).getTime(); }
function num(v) { return v === null || v === undefined || v === '' || isNaN(Number(v)) ? '' : Number(v); }
function text(v) { return String(v == null ? '' : v); }
function isHevy(r) { return r.id !== '' && r.id.indexOf('watch:') !== 0; }
function working(s) { return s.type !== 'warmup' && Number(s.weight_kg) > 0 && Number(s.reps) > 0; }

function applyHevy(workouts, sets, changes) {
  var gone = {}, oldRow = {}, oldSetX = {};
  changes.deleted.forEach(function (id) { gone[id] = true; });
  changes.updated.forEach(function (w) { gone[w.id] = true; });
  workouts.rows.forEach(function (r) { if (gone[r.id]) oldRow[r.id] = r; });
  sets.rows.forEach(function (r) { if (gone[r.id.split('#')[0]]) oldSetX[r.id] = r.x; });
  workouts.rows = workouts.rows.filter(function (r) { return !gone[r.id]; });
  sets.rows = sets.rows.filter(function (r) { return !gone[r.id.split('#')[0]]; });

  changes.updated.forEach(function (w) {
    var start = ms(w.start_time), end = ms(w.end_time);
    if (isNaN(start) || isNaN(end)) return;
    var kg = 0, n = 0;
    (w.exercises || []).forEach(function (ex, i) {
      var notes = ex.pinned_notes ? ex.pinned_notes.map(function (p) { return p.content; }).join(' / ') : ex.notes;
      (ex.sets || []).forEach(function (s, j) {
        if (working(s)) { n++; kg += s.weight_kg * s.reps; }
        var id = w.id + '#' + i + '#' + j;
        sets.rows.push({ id: id, x: oldSetX[id] || [], v: [new Date(start), text(w.title), text(ex.title), j + 1, text(s.type), num(s.weight_kg), num(s.reps),
          num(s.distance_meters), num(s.duration_seconds), num(s.rpe), j ? '' : text(notes)] });
      });
    });
    var old = oldRow[w.id], minutes = Math.round((end - start) / MIN);
    workouts.rows.push({ id: w.id, x: old ? old.x : [], v: [new Date(start), new Date(start), new Date(end), minutes, n ? 'Lift' : 'Other', text(w.title), Math.round(kg) || '', n || '',
      old ? old.v[W.above] : '', '', n && end - start >= 30 * MIN ? 'yes' : 'no'] });
  });
}

// h: { since, workouts: [{ id, lift, start, end, minutes, cardio, kind, above120, maxBpm, counted }],
//      weightsSince, weights: [{ at, kg }] }
function applyServer(workouts, weights, h) {
  var byId = {};
  workouts.rows.forEach(function (r) { byId[r.id] = r; });
  h.workouts.forEach(function (w) { if (w.lift && byId[w.id] && w.above120) byId[w.id].v[W.above] = Math.round(w.above120); });

  var fresh = h.workouts.filter(function (w) { return !w.lift; }).map(function (w) {
    var s = new Date(w.start);
    return { id: 'watch:' + w.start, x: [], v: [s, s, new Date(w.end), Math.round(w.minutes), w.cardio ? 'Cardio' : 'Other', text(w.kind || (w.cardio ? 'Cardio' : 'Watch workout')), '', '',
      Math.round(w.above120), num(w.maxBpm), w.counted ? 'yes' : 'no'] };
  });
  replaceSince(workouts, fresh, ms(h.since), function (r) { return r.id.indexOf('watch:') === 0; },
    function (r) { return r.v[W.minutes] * MIN; });

  var kgs = (h.weights || []).map(function (w) { var d = new Date(w.at); return { id: 'kg:' + d.getTime(), x: [], v: [d, d, w.kg] }; });
  replaceSince(weights, kgs, ms(h.weightsSince), function (r) { return r.id.indexOf('kg:') === 0; }, function () { return 0; });
}

// The server only remembers about three months. From `since` on, its list is the
// truth; everything older stays in the Sheet for good.
function replaceSince(table, fresh, since, mine, length) {
  if (isNaN(since)) return;
  var old = table.rows.filter(function (r) { return mine(r) && ms(r.v[0]) >= since - 1000; });
  fresh.forEach(function (f) {
    var a = ms(f.v[0]);
    var was = old.filter(function (o) { var b = ms(o.v[0]); return o.id === f.id || (a < b + length(o) && b < a + length(f)); })
      .filter(function (o) { return o.x.some(String); })[0];
    if (was && !was.moved) { f.x = was.x; was.moved = true; }
  });
  table.rows = table.rows.filter(function (r) { return old.indexOf(r) < 0; }).concat(fresh);
}

// ── reading and writing the tabs ─────────────────────────────────────────────

function readTable(ss, name) {
  var t = TABLES[name], n = t.head.length, sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.getRange(1, 1, 1, n).setValues([t.head]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    sheet.hideColumns(n);
    styleTable({ name: name, sheet: sheet });
  }
  if (sheet.getRange(1, n).getValue() !== 'ID') throw new Error('The columns of "' + name + '" were moved. Put them back (Undo), and add your own columns to the right.');
  var last = sheet.getLastRow(), width = Math.max(n, sheet.getLastColumn());
  var values = last > 1 ? sheet.getRange(2, 1, last - 1, width).getValues() : [];
  // Rows you typed yourself have no ID. They stay.
  var rows = values.filter(function (r) { return r.some(function (c) { return c !== ''; }); })
    .map(function (r) { return { id: String(r[n - 1]), v: r.slice(0, n - 1), x: r.slice(n) }; });
  return { name: name, sheet: sheet, rows: rows, was: values.length, width: width };
}

function writeTable(t) {
  var spec = TABLES[t.name], n = spec.head.length;
  t.rows.sort(newestFirst);
  var values = t.rows.map(function (r) {
    var row = r.v.concat([r.id], r.x);
    while (row.length < t.width) row.push('');
    return row.map(function (c) { return typeof c === 'string' && c[0] === '=' ? ' ' + c : c; });   // never a formula
  });
  if (values.length) {
    makeRoom(t.sheet, values.length + 1);
    spec.format.forEach(function (f, i) { t.sheet.getRange(2, i + 1, values.length, 1).setNumberFormat(f); });
    t.sheet.getRange(2, 1, values.length, t.width).setValues(values);
  }
  if (t.was > values.length) t.sheet.getRange(2 + values.length, 1, t.was - values.length, t.width).clearContent();
}

function makeRoom(sheet, rows) {
  var max = sheet.getMaxRows();
  if (rows > max) sheet.insertRowsAfter(max, rows - max + 200);
}

// Newest first; the sets of one workout stay in the order you did them.
function newestFirst(a, b) {
  var d = (ms(b.v[0]) || 0) - (ms(a.v[0]) || 0);
  if (d) return d;
  var p = a.id.split('#'), q = b.id.split('#');
  return (p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : 0) || p[1] - q[1] || p[2] - q[2] || 0;
}

// ── the summary ──────────────────────────────────────────────────────────────

// Monday 00:00 (São Paulo) of the week t is in. 1970-01-01 was a Thursday.
function mondayOf(t) {
  var day = Math.floor((t - TZ_MS) / DAY);
  return (day - (day + 3) % 7) * DAY + TZ_MS;
}

function weekRows(workouts, weights) {
  var weeks = {};
  function week(t) { var m = mondayOf(t); return weeks[m] || (weeks[m] = { m: m, all: 0, Cardio: 0, Lift: 0, Other: 0, kg: 0, above: 0, weight: '', at: 0 }); }
  workouts.forEach(function (r) {
    var t = ms(r.v[W.date]);
    if (isNaN(t) || r.v[W.counted] === 'no') return;
    var w = week(t), type = r.v[W.type];
    w.all++; w[type === 'Cardio' || type === 'Lift' ? type : 'Other']++;
    w.kg += Number(r.v[W.kg]) || 0; w.above += Number(r.v[W.above]) || 0;
  });
  weights.forEach(function (r) { var t = ms(r.v[0]); if (isNaN(t)) return; var w = week(t); if (t >= w.at) { w.at = t; w.weight = r.v[2]; } });
  return Object.keys(weeks).map(Number).sort(function (a, b) { return b - a; }).map(function (m) {
    var w = weeks[m];
    return [new Date(m), w.all, w.Cardio, w.Lift, w.Other, w.kg, w.above, w.weight];
  });
}

function exerciseRows(sets) {
  var by = {};
  sets.forEach(function (r) {
    var name = r.v[2], kg = Number(r.v[5]), reps = Number(r.v[6]), t = ms(r.v[0]);
    if (r.v[4] === 'warmup' || !(kg > 0) || !(reps > 0)) return;
    var e = by['x' + name] || (by['x' + name] = { name: name, kg: 0, reps: 0, on: 0, last: 0, n: 0 });
    e.n++; e.last = Math.max(e.last, t);
    if (kg > e.kg || (kg === e.kg && reps > e.reps)) { e.kg = kg; e.reps = reps; e.on = t; }
  });
  return Object.keys(by).map(function (k) { return by[k]; })
    .sort(function (a, b) { return b.last - a.last || (a.name < b.name ? -1 : 1); })
    .map(function (e) { return [e.name, e.kg, e.reps, new Date(e.on), new Date(e.last), e.n]; });
}

function writeSummary(ss, workouts, sets, weights, now, lines) {
  var sheet = ss.getSheetByName('Summary') || ss.insertSheet('Summary', 0);
  if (sheet.getLastRow()) sheet.getRange(1, 1, sheet.getLastRow(), 15).clearContent();
  sheet.getRange(1, 1).setValue('Updated ' + Utilities.formatDate(new Date(now), TZ, 'yyyy-MM-dd HH:mm') + ' (São Paulo). ' + lines.join(' '));
  block(sheet, 1, ['Week of', 'Workouts', 'Cardio', 'Lifts', 'Other', 'Total kg', 'Min above 120 bpm', 'Body weight kg'],
    ['mmm d, yyyy', '0', '0', '0', '0', '#,##0', '0', '0.0'], weekRows(workouts, weights));
  block(sheet, 10, ['Exercise', 'Best weight kg', 'Reps', 'Best on', 'Last done', 'Sets so far'],
    ['@', '0.##', '0', 'mmm d, yyyy', 'mmm d, yyyy', '0'], exerciseRows(sets));
  sheet.getRange(1, 1).setFontColor(INK.soft);
  sheet.getRange(2, 1).setValue('By week').setFontWeight('bold').setFontSize(12);
  sheet.getRange(2, 10).setValue('By exercise').setFontWeight('bold').setFontSize(12);
  styleHead(sheet.getRange(3, 1, 1, 8)); styleHead(sheet.getRange(3, 10, 1, 6));
  [100, 80, 80, 80, 80, 90, 100, 100, 30, 240, 100, 60, 110, 110, 80].forEach(function (w, i) { sheet.setColumnWidth(i + 1, w); });
  sheet.setFrozenRows(3);
}

function block(sheet, col, head, format, rows) {
  sheet.getRange(3, col, 1, head.length).setValues([head]).setFontWeight('bold');
  if (!rows.length) return;
  makeRoom(sheet, rows.length + 3);
  format.forEach(function (f, i) { sheet.getRange(4, col + i, rows.length, 1).setNumberFormat(f); });
  sheet.getRange(4, col, rows.length, head.length).setValues(rows);
}

// ── the look ─────────────────────────────────────────────────────────────────

// Cardio is always blue and lifting always orange.
var INK = { text: '#191919', soft: '#666666', line: '#e7e7e7', head: '#f1f1f1', tile: '#f9f9f9' };
var COLOR = { cardio: '#257de0', lift: '#f47230', other: '#00b894', weight: '#6a4ce2', goal: '#9c9c9c' };
var WIDTHS = {
  'Workouts': [140, 60, 60, 70, 75, 220, 80, 60, 90, 90, 75],
  'Sets': [140, 200, 240, 50, 80, 80, 60, 70, 75, 55, 280],
  'Body weight': [140, 70, 70],
};

function styleHead(range) {
  range.setBackground(INK.head).setFontColor(INK.text).setFontWeight('bold').setWrap(true).setVerticalAlignment('middle');
}

// Once per look, so your own changes to colors and widths stay.
function styleTable(t) {
  var sheet = t.sheet, n = TABLES[t.name].head.length;
  styleHead(sheet.getRange(1, 1, 1, n));
  WIDTHS[t.name].forEach(function (w, i) { sheet.setColumnWidth(i + 1, w); });
  function rule(col, word, back, ink) {
    var r = SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo(word).setFontColor(ink);
    if (back) r.setBackground(back);
    return r.setRanges([sheet.getRange(2, col, sheet.getMaxRows() - 1, 1)]).build();
  }
  if (t.name === 'Workouts') sheet.setConditionalFormatRules([
    rule(5, 'Cardio', '#cce3fd', INK.text), rule(5, 'Lift', '#fde0d0', INK.text), rule(5, 'Other', '#ccf1ea', INK.text), rule(11, 'no', null, '#9c9c9c')]);
  if (t.name === 'Sets') sheet.setConditionalFormatRules([rule(5, 'warmup', null, '#9c9c9c')]);
}

// ── the dashboard ────────────────────────────────────────────────────────────

// Where each chart's numbers are in the hidden "Chart data" tab: [first column, columns, rows].
var DATA = { weeks: [1, 4, CHART_WEEKS + 1], kg: [6, 2, CHART_WEEKS + 1], above: [9, 2, CHART_WEEKS + 1], weight: [12, 3, 501], exercise: [16, 2, 501] };
var PICK_ROW = 40;     // Dashboard!B40: the exercise you pick
var HALF = 476, FULL = 968;

function chartSpecs() {
  function base(title, width, more) {
    var o = {
      title: title, width: width, height: 290, backgroundColor: '#ffffff', titleTextStyle: { color: INK.text, fontSize: 14, bold: true },
      legend: { position: 'none' }, hAxis: { textStyle: { color: INK.soft, fontSize: 10 }, gridlines: { color: 'none' } },
      vAxis: { textStyle: { color: INK.soft, fontSize: 10 }, gridlines: { color: INK.line } },
    };
    Object.keys(more).forEach(function (k) { o[k] = more[k]; });
    return o;
  }
  var fromZero = { textStyle: { color: INK.soft, fontSize: 10 }, gridlines: { color: INK.line }, viewWindow: { min: 0 } };
  var legend = { position: 'top', textStyle: { color: INK.soft, fontSize: 11 } };
  return [
    { data: 'weeks', type: 'COLUMN', row: 8, col: 2, options: base('Workouts each week', HALF, { isStacked: true, legend: legend, colors: [COLOR.cardio, COLOR.lift, COLOR.other], bar: { groupWidth: '60%' }, vAxis: fromZero }) },
    { data: 'weight', type: 'LINE', row: 8, col: 6, options: base('Body weight (kg)', HALF, { legend: legend, colors: [COLOR.weight, COLOR.goal], lineWidth: 2, series: { 0: { pointSize: 6 }, 1: { pointSize: 0, lineDashStyle: [6, 4] } } }) },
    { data: 'kg', type: 'COLUMN', row: 23, col: 2, options: base('Total weight lifted each week (kg)', HALF, { colors: [COLOR.lift], bar: { groupWidth: '60%' }, vAxis: fromZero }) },
    { data: 'above', type: 'COLUMN', row: 23, col: 6, options: base('Minutes above 120 bpm each week', HALF, { colors: [COLOR.cardio], bar: { groupWidth: '60%' }, vAxis: fromZero }) },
    { data: 'exercise', type: 'LINE', row: 42, col: 2, options: base('Heaviest set each time (kg)', FULL, { colors: [COLOR.lift], lineWidth: 2, pointSize: 7 }) },
  ];
}

function put(sheet, key, head, format, rows) {
  var d = DATA[key];
  rows = [head].concat(rows.slice(-(d[2] - 1)));
  while (rows.length < d[2]) rows.push(head.map(function () { return ''; }));
  format.forEach(function (f, i) { sheet.getRange(2, d[0] + i, d[2] - 1, 1).setNumberFormat(f); });
  sheet.getRange(1, d[0], d[2], d[1]).setValues(rows);
}

function day(t, format) { return Utilities.formatDate(new Date(t), TZ, format || 'MMM d'); }

// The heaviest working set of each workout with this exercise, oldest first.
function progress(sets, name) {
  var by = {};
  sets.forEach(function (r) {
    var kg = Number(r.v[5]), t = ms(r.v[0]);
    if (r.v[2] !== name || r.v[4] === 'warmup' || !(kg > 0) || !(Number(r.v[6]) > 0) || isNaN(t)) return;
    by[t] = Math.max(by[t] || 0, kg);
  });
  return Object.keys(by).map(Number).sort(function (a, b) { return a - b; }).map(function (t) { return [new Date(t), by[t]]; });
}

function writeProgress(data, sets, name) {
  put(data, 'exercise', ['Date', 'Heaviest set'], ['mmm d, yyyy', '0.##'], progress(sets, name));
}

// Picking another exercise on the dashboard redraws its chart right away.
function onEdit(e) {
  if (!e || !e.range || e.range.getSheet().getName() !== 'Dashboard' || e.range.getRow() !== PICK_ROW || e.range.getColumn() !== 2) return;
  var ss = SpreadsheetApp.getActive(), data = ss.getSheetByName('Chart data');
  if (data) writeProgress(data, readTable(ss, 'Sets').rows, e.range.getValue());
}

function writeDashboard(ss, workouts, sets, weights, now, lines, fresh) {
  var sheet = ss.getSheetByName('Dashboard'), data = ss.getSheetByName('Chart data');
  if (!data) { data = ss.insertSheet('Chart data', ss.getNumSheets()); data.hideSheet(); }
  if (!sheet) { sheet = ss.insertSheet('Dashboard', 0); fresh = true; }

  // The last weeks, oldest first, with the empty ones.
  var byWeek = {}, monday = mondayOf(now), weeks = [];
  weekRows(workouts, weights).forEach(function (r) { byWeek[r[0].getTime()] = r; });
  for (var i = CHART_WEEKS - 1; i >= 0; i--) weeks.push(byWeek[monday - 7 * i * DAY] || [new Date(monday - 7 * i * DAY), 0, 0, 0, 0, 0, 0, '']);
  function pick(cols) { return weeks.map(function (w) { return [day(w[0])].concat(cols.map(function (c) { return w[c]; })); }); }
  put(data, 'weeks', ['Week of', 'Cardio', 'Lifts', 'Other'], ['@', '0', '0', '0'], pick([2, 3, 4]));
  put(data, 'kg', ['Week of', 'Total kg'], ['@', '#,##0'], pick([5]));
  put(data, 'above', ['Week of', 'Minutes'], ['@', '0'], pick([6]));

  var kgs = weights.map(function (r) { return [ms(r.v[0]), Number(r.v[2])]; }).filter(function (w) { return w[0] && w[1] > 0; }).sort(function (a, b) { return a[0] - b[0]; });
  put(data, 'weight', ['Date', 'Body weight', 'Goal (' + GOAL_KG + ' kg)'], ['mmm d, yyyy', '0.0', '0'], kgs.map(function (w) { return [new Date(w[0]), w[1], GOAL_KG]; }));

  var names = exerciseRows(sets).sort(function (a, b) { return b[5] - a[5]; }).map(function (e) { return e[0]; });
  var cell = sheet.getRange(PICK_ROW, 2), name = cell.getValue();
  if (names.indexOf(name) < 0) { name = names[0] || ''; cell.setValue(name); }
  if (names.length) cell.setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(names.slice(0, 500), true).setAllowInvalid(false).build());
  writeProgress(data, sets, name);

  if (fresh) styleDashboard(sheet, data);
  sheet.getRange(2, 2).setValue('Updated ' + day(now, 'EEE, MMM d, HH:mm') + ' (São Paulo). ' + lines.join(' '));
  var w = weeks[CHART_WEEKS - 1], last = kgs[kgs.length - 1];
  var before = last && kgs.filter(function (k) { return k[0] <= last[0] - 6 * DAY; }).pop();
  var diff = before ? Math.round((last[1] - before[1]) * 10) / 10 : null;
  tile(sheet, 2, 'Workouts this week', w[1], 'Goal: ' + GOALS.all);
  tile(sheet, 4, 'Cardio this week', w[2], 'Goal: ' + GOALS.cardio + ' or more');
  tile(sheet, 6, 'Lifts this week', w[3], 'Goal: ' + GOALS.lifts + ' or more');
  tile(sheet, 8, 'Body weight', last ? last[1].toFixed(1) + ' kg' : 'None yet',
    diff === null ? '' : (diff === 0 ? 'Same as ' : Math.abs(diff).toFixed(1) + ' kg ' + (diff < 0 ? 'less' : 'more') + ' than ') + day(before[0]));
}

function tile(sheet, col, label, value, note) {
  sheet.getRange(4, col, 3, 1).setValues([[label], [value], [note]]);
}

function styleDashboard(sheet, data) {
  sheet.setHiddenGridlines(true);
  [24, 230, 16, 230, 16, 230, 16, 230].forEach(function (w, i) { sheet.setColumnWidth(i + 1, w); });
  makeRoom(sheet, 60);
  sheet.getRange(1, 2).setValue('Workout history').setFontSize(20).setFontWeight('bold').setFontColor(INK.text);
  sheet.getRange(2, 2).setFontColor(INK.soft);
  [2, 4, 6, 8].forEach(function (c) {
    sheet.getRange(4, c, 3, 1).setBackground(INK.tile).setHorizontalAlignment('left').setFontColor(INK.soft);
    sheet.getRange(5, c).setFontSize(26).setFontWeight('bold').setFontColor(INK.text);
  });
  sheet.setRowHeight(5, 44);
  sheet.getRange(PICK_ROW - 1, 2).setValue('Progress by exercise (pick one below)').setFontWeight('bold').setFontSize(12).setFontColor(INK.text);
  sheet.getRange(PICK_ROW, 2).setBackground(INK.head).setFontColor(INK.text);

  sheet.getCharts().forEach(function (c) { sheet.removeChart(c); });
  chartSpecs().forEach(function (c) {
    var d = DATA[c.data], b = sheet.newChart().setChartType(Charts.ChartType[c.type]).addRange(data.getRange(1, d[0], d[2], d[1])).setNumHeaders(1);
    Object.keys(c.options).forEach(function (k) { b.setOption(k, c.options[k]); });
    sheet.insertChart(b.setPosition(c.row, c.col, 0, 0).build());
  });
}
