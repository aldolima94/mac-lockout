// The daily brushing rule: each day the Mac stays locked until you've brushed.
// A brush counts for the São Paulo calendar day it started in, and must last
// BRUSH.minMinutes (2 min), like every other brushing rule. It only counts
// once the Brushing Shortcut has sent it, so it has to reach Health and then
// the server before the Mac unlocks (within a minute of the server having it).
// Pure: no Redis, no clock reads.
//
// Brushes come from Oral-B through Apple Health (lib/sources.js). Its sync to Health
// fails sometimes, so there's a backup: the Oral-B app being open for 2+ minutes
// counts as a brush (via "app") until the real session turns up and replaces it.
// More than BACKUP.perWeek left unreplaced in a week → your partner is told.

import { spDayNumber, spAt, dayFromKey, dayKey, mondayOf, iso, MIN, HOUR } from "./time.js";

// What counts as a brush, and what one earns for the weekend (lib/weekend.js).
export const BRUSH = { minMinutes: 2, earnMinutes: 30, perDay: 2 };
export const BACKUP = {
  maxMinutes: 30,       // open longer than this: left open, not brushing
  replaceMinutes: 10,   // a real session this close to it is the same brush
  settleHours: 12,      // how long the real session gets to turn up before the backup counts as unreplaced
  perWeek: 2,           // unreplaced ones a week (Mon–Sun) before your partner is told
};
const KEEP_DAYS = 21;

// The first day the rule applies (from 00:00 São Paulo). Must be after the merge.
export const BRUSH_DAILY_FROM = spAt(dayFromKey("2026-11-16"));

// inputs: now (ms), brushes: [{ start, end }]
export function dailyBrushing(now, brushes = []) {
  const today = spDayNumber(now);
  let first = null;
  for (const b of brushes || []) {
    const start = Date.parse(b.start), end = Date.parse(b.end);
    if (isNaN(start) || isNaN(end) || start > now || end - start < BRUSH.minMinutes * MIN) continue;
    if (spDayNumber(start) === today && (first === null || start < first)) first = start;
  }
  const active = now >= BRUSH_DAILY_FROM;
  return {
    active,                          // the rule applies today
    brushed: first !== null,         // a brush today has reached the server
    met: !active || first !== null,  // nothing stops the Mac on brushing grounds
    firstBrushToday: iso(first),
    from: iso(BRUSH_DAILY_FROM),
  };
}

// The brushing Shortcut re-sends the last few days, so the same session arrives
// more than once. Sessions starting within a minute of each other are the same one.
export function mergeBrushes(existing, found, now) {
  const all = [...(existing || [])];
  for (const b of found) {
    const s = Date.parse(b.start), e = Date.parse(b.end);
    if (isNaN(s) || isNaN(e) || e < s) continue;
    const x = { start: new Date(s).toISOString(), end: new Date(e).toISOString(), ...(b.via && { via: b.via }) };
    const i = all.findIndex(y => (y.via === "app") === (x.via === "app") && Math.abs(Date.parse(y.start) - s) < MIN);
    if (i === -1) all.push(x);
    else if (e - s > Date.parse(all[i].end) - Date.parse(all[i].start)) all[i] = x;
  }
  const real = all.filter(x => x.via !== "app");
  const near = BACKUP.replaceMinutes * MIN;
  const replaced = x => x.via === "app" && real.some(r => Date.parse(r.start) <= Date.parse(x.end) + near && Date.parse(r.end) >= Date.parse(x.start) - near);
  return all
    .filter(x => !replaced(x))
    .filter(x => now - Date.parse(x.start) < KEEP_DAYS * 86_400_000)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

// The Oral-B app's "opened" and "closed" automations. → { open: ms | null, brush | null, result }
export function brushAppEvent(open, { now, event }) {
  if (event === "open") return { open: now, brush: null, result: "Oral-B opened" };
  if (!open) return { open: null, brush: null, result: "Oral-B closed, but it was never opened: nothing counted" };
  const min = (now - open) / MIN;
  if (min < BRUSH.minMinutes) return { open: null, brush: null, result: `Oral-B was open for less than ${BRUSH.minMinutes} minutes: nothing counted` };
  if (min > BACKUP.maxMinutes) return { open: null, brush: null, result: `Oral-B was open for more than ${BACKUP.maxMinutes} minutes: nothing counted` };
  return { open: null, brush: { start: new Date(open).toISOString(), end: new Date(now).toISOString(), via: "app" }, result: "counted as a brush" };
}

// Weeks (this one and the last) with too many unreplaced backups: [{ week: "2026-12-28", count }]
export function backupWeeks(brushes, now) {
  const monday = mondayOf(spDayNumber(now));
  const settled = (brushes || []).filter(b => b.via === "app" && now - Date.parse(b.end) >= BACKUP.settleHours * HOUR);
  return [monday - 7, monday]
    .map(m => ({ week: dayKey(m), count: settled.filter(b => mondayOf(spDayNumber(Date.parse(b.start))) === m).length }))
    .filter(w => w.count > BACKUP.perWeek);
}
