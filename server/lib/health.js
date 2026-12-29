// ─────────────────────────────────────────────────────────────────────────────
// Is your data getting through? Pure. It only reports: nothing here decides
// whether the Mac opens.
//
//   data      Watch, Oral-B and Hevy: when each last worked, and what's wrong. Shown in
//             the phone status and `maclockout`; the scheduler emails you about problems.
//   profile   the Mac's Chrome profile: a new block list only reaches Chrome once you
//             approve the new version. Not approved after a day → your partner is told.
// ─────────────────────────────────────────────────────────────────────────────

import { MIN, HOUR, DAY, fmtSP, fmtDay, spDayNumber, dayKey } from "./time.js";
import { norm, SOURCES_REQUIRED_FROM } from "./sources.js";
import { hevyAlarm } from "./hevy.js";

// "Tue 07:12" within the last six days, "Sat, Dec 12" before that.
const when = (t, now) => (now - t < 6 * DAY ? fmtSP(t) : fmtDay(spDayNumber(t)));

// What to remember of a post from the phone: { at, named, last }.
//   named: it said where its samples came from; last: the newest sample that counted.
// items: [{ at, source }] as posted. kept: the ones that counted (lib/sources.js sift).
export function noteSource(prev, items, kept, now) {
  if (!items.length) return prev ?? null;
  const newest = kept.filter(x => norm(x.source)).reduce((m, x) => (x.at > m ? x.at : m), 0);   // skips unreadable times
  return { at: now, named: items.some(x => norm(x.source)), last: Math.max(newest, prev?.last ?? 0) || null };
}

const SHORTCUT = { heart: "Report Workout", brush: "Brushing" };
// note: noteSource's record. since: when the first post that named its sources arrived (lib/sources.js).
function phone(what, label, note, since, now) {
  if (note && !note.named) {
    const counts = now < SOURCES_REQUIRED_FROM && !since;
    return { label, ok: false, problem: "no-source", what,
      text: `${label}: the ${SHORTCUT[what]} Shortcut doesn't send the source, so its data ${counts ? "stops counting on Mon Jan 4" : "doesn't count"}` };
  }
  if (note?.last) return { label, ok: true, text: `${label} ${when(note.last, now)}` };
  return { label, ok: true, text: `${label}: ${since ? "source names arrive" : "nothing received yet"}` };
}

function lifts(hevy, now) {
  if (!hevy) return { label: "Hevy", ok: false, problem: "hevy-off", text: "Hevy: not connected, so lifts don't count" };
  const seen = hevy.syncedAt ? when(hevy.syncedAt, now) : "never";
  return hevyAlarm(hevy, now) ? { label: "Hevy", ok: false, problem: "hevy-down", text: `Hevy: no answer since ${when(hevy.failingSince, now)} (${hevy.error}), so new lifts don't count yet` }
    : { label: "Hevy", ok: true, text: `Hevy checked ${seen}` };
}

// → { ok, items: [{ label, ok, text, problem? }], text }   (one line, problems first)
export function dataHealth({ now, heartNote, brushNote, sources, hevy }) {
  const items = [
    phone("heart", "Watch", heartNote, sources?.heart, now),
    phone("brush", "Oral-B", brushNote, sources?.brush, now),
    lifts(hevy, now),
  ];
  const bad = items.filter(x => !x.ok), good = items.filter(x => x.ok);
  return { ok: !bad.length, items, text: [...bad.map(x => `PROBLEM: ${x.text}`), good.map(x => x.text).join(", ")].filter(Boolean).join(". ") };
}

// Emails to you that are due. flags: the list in Redis, shared with lib/sources.js.
//   a Shortcut without a source: once a day, while posts like that keep coming;
//   Hevy down for an hour: once per outage.
// → [{ kind, what?, day? | since? }]  (each is stored as a flag once its email is out)
export function dataWarnings({ now, heartNote, brushNote, hevy, flags = [] }) {
  const day = dayKey(spDayNumber(now)), out = [];
  for (const [what, note] of [["heart", heartNote], ["brush", brushNote]]) {
    if (note && !note.named && now - note.at < DAY && !flags.some(f => f.kind === "no-source" && f.what === what && f.day === day)) out.push({ kind: "no-source", what, day });
  }
  if (hevyAlarm(hevy, now) && !flags.some(f => f.kind === "hevy-down" && f.since === hevy.failingSince)) out.push({ kind: "hevy-down", since: hevy.failingSince });
  return out;
}

// ── the Chrome profile ───────────────────────────────────────────────────────

export const PROFILE = {
  afterHours: 24,        // behind for this long…
  presentMinutes: 60,    // …and you were at the Mac this long meanwhile (it asks every hour)
  repeatHours: 72,       // told again this often while it lasts
  maxGapSeconds: 150,    // two check-ins further apart: the Mac was asleep in between
};

// Called on every Mac check-in. report: "current" | "outdated" | "missing" | "not_needed", or "" (an older daemon).
// state: { state, since, lastAt, presentMs, toldAt } | null.  → { state, sendAlert }
export function trackProfile(prev, { now, report, userPresent }) {
  if (report === "current" || report === "not_needed") return { state: null, sendAlert: false };
  if (report !== "outdated" && report !== "missing") return { state: prev ?? null, sendAlert: false };
  if (!userPresent) return { state: prev ? { ...prev, state: report, lastAt: null } : null, sendAlert: false };   // the clock starts when you can see the dialog
  const st = prev ? { ...prev, state: report } : { state: report, since: now, lastAt: null, presentMs: 0, toldAt: null };
  if (st.lastAt && now > st.lastAt && now - st.lastAt <= PROFILE.maxGapSeconds * 1000) st.presentMs += now - st.lastAt;
  st.lastAt = now;
  const late = now - st.since >= PROFILE.afterHours * HOUR && st.presentMs >= PROFILE.presentMinutes * MIN;
  const sendAlert = late && (!st.toldAt || now - st.toldAt >= PROFILE.repeatHours * HOUR);
  if (sendAlert) st.toldAt = now;
  return { state: st, sendAlert };
}
