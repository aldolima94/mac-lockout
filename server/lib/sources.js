// ─────────────────────────────────────────────────────────────────────────────
// Where the phone's data came from. Pure.
//
// Apple Health names the source of every sample. Heart rate only counts from the
// Watch, brushing only from Oral-B (or the app-open backup in lib/brushing.js).
// Samples typed into the Health app have another source and are ignored. If they
// would have counted, your partner is told (api/workout, api/brush).
//
// Samples with no source at all come from the old Shortcuts. They count until the
// first post that names its sources, and never from SOURCES_REQUIRED_FROM.
// ─────────────────────────────────────────────────────────────────────────────

import { MIN, HOUR, DAY, spAt, dayFromKey } from "./time.js";

export const WATCH_SOURCE = "Randy's Apple Watch";
export const SOURCES_REQUIRED_FROM = spAt(dayFromKey("2027-01-04"));

// Apple writes curly apostrophes, non-breaking spaces and hyphens in names.
export const norm = s => String(s ?? "").normalize("NFKC").replace(/[’‘ʼ`´]/g, "'").replace(/[\u2010-\u2015]/g, "-").replace(/\s+/g, " ").trim().toLowerCase();
export const isWatch = source => norm(source) === norm(WATCH_SOURCE);
export const isOralB = source => /\boral[- ]?b\b/.test(norm(source));

// items: [{ at: ms, source }]. since: when the first post with sources arrived (or null).
// → { kept, refused (wrong source), unsourced (dropped: no source), since }
export function sift(items, { ok, now, since }) {
  const kept = [], refused = [], unsourced = [];
  for (const x of items) {
    if (norm(x.source)) (ok(x.source) ? kept : refused).push(x);
    else if (now < SOURCES_REQUIRED_FROM && (!since || x.at < since)) kept.push(x);
    else unsourced.push(x);
  }
  return { kept, refused, unsourced, since: since ?? (items.some(x => norm(x.source)) ? now : null) };
}

// How many samples each source sent, for the event log.
export function countSources(items) {
  const out = {};
  for (const x of items) { const k = String(x.source || "(none)"); out[k] = (out[k] || 0) + 1; }
  return out;
}

// The phone re-sends the last few days, so the same fake arrives more than once.
// One email each: new when nothing of that kind was flagged close to it.
const SAME = { heart: 6 * HOUR, brush: 10 * MIN };
export function newFlags(flags, found, now) {
  const all = (flags || []).filter(f => now - f.at < 30 * DAY);
  const fresh = [];
  for (const f of found) {
    if (all.some(x => x.kind === f.kind && Math.abs(x.start - f.start) < SAME[f.kind])) continue;
    const g = { ...f, at: now };
    all.push(g); fresh.push(g);
  }
  return { flags: all, fresh };
}
