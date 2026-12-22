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
var MIN = 60000, DAY = 86400000, TZ_MS = 3 * 3600000;

// The last column of each table is its hidden ID.
var TABLES = {
  'Workouts': {
    head: ['Date', 'Start', 'End', 'Minutes', 'Type', 'Name', 'Total kg', 'Sets', 'Min above 120 bpm', 'Top heart rate', 'Counted', 'ID'],
    format: ['yyyy-mm-dd ddd', 'hh:mm', 'hh:mm', '0', '@', '@', '#,##0', '0', '0', '0', '@', '@'],
  },
  'Sets': {
    head: ['Date', 'Workout', 'Exercise', 'Set', 'Kind', 'Weight kg', 'Reps', 'Meters', 'Seconds', 'RPE', 'Notes', 'ID'],
    format: ['yyyy-mm-dd ddd', '@', '@', '0', '@', '0.##', '0', '0', '0', '0.#', '@', '@'],
  },
  'Body weight': {
    head: ['Date', 'Time', 'kg', 'ID'],
    format: ['yyyy-mm-dd ddd', 'hh:mm', '0.0', '@'],
  },
};
var W = { date: 0, start: 1, end: 2, minutes: 3, type: 4, name: 5, kg: 6, sets: 7, above: 8, top: 9, counted: 10 };

// ── menu ─────────────────────────────────────────────────────────────────────

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Workouts')
    .addItem('Update now', 'updateNow')
    .addItem('Set up', 'setUp')
    .addItem('Reload everything from Hevy', 'reloadHevy')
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
    ['yyyy-mm-dd', '0', '0', '0', '0', '#,##0', '0', '0.0'], weekRows(workouts, weights));
  block(sheet, 10, ['Exercise', 'Best weight kg', 'Reps', 'Best on', 'Last done', 'Sets so far'],
    ['@', '0.##', '0', 'yyyy-mm-dd', 'yyyy-mm-dd', '0'], exerciseRows(sets));
  sheet.setFrozenRows(3);
}

function block(sheet, col, head, format, rows) {
  sheet.getRange(3, col, 1, head.length).setValues([head]).setFontWeight('bold');
  if (!rows.length) return;
  makeRoom(sheet, rows.length + 3);
  format.forEach(function (f, i) { sheet.getRange(4, col + i, rows.length, 1).setNumberFormat(f); });
  sheet.getRange(4, col, rows.length, head.length).setValues(rows);
}
