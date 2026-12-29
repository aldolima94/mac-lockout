// ─────────────────────────────────────────────────────────────────────────────
// The rules. Pure functions only: no Redis, no network, no clock reads.
// Everything the server decides comes out of decide(), given the same inputs.
// ─────────────────────────────────────────────────────────────────────────────

import { MIN, HOUR, DAY, TIMEZONE, SP_TZ, nyClock, spClock, spAt, dayFromKey, fmtNY, iso } from "./time.js";
import { passSummary, dayPassWorkouts } from "./passes.js";
import { weekendBank } from "./weekend.js";
import { dailyBrushing } from "./brushing.js";
import { allWorkouts } from "./lifts.js";
import { skipState } from "./skips.js";
import { dataHealth } from "./health.js";
import { weeklyChecks, V5_FROM } from "./week.js";
import { dailyChecks, isWorkout, isCardio, nightStartMinFor, V4_FROM } from "./checks.js";
export { MIN, HOUR, DAY, TIMEZONE, nyClock, fmtNY };

// Until Dec 7 2026: the 48 h workout rule, from Workout Gate v2 (which asked for
// 20 minutes). From Dec 7 the daily checks in lib/checks.js replace it; the
// session detection below stays. Delete the 48 h parts once Dec 7 has passed.
export const RULE = {
  elevatedBpm: 120,   // "elevated" = heart rate above this
  minDurationMin: 25, // a satisfactory workout lasts at least this long…
  minElevatedMin: 5,  // …with at least this many minutes elevated
  maxGapSec: 90,      // readings closer than this belong to the same session
  minSamples: 10,     // ignore tiny bursts of readings
};
// Workouts that started before Nov 1 2026 (midnight São Paulo) needed only 20 minutes.
export const LONGER_WORKOUTS_FROM = spAt(dayFromKey("2026-11-01"));
export const minDurationFor = start => (start < LONGER_WORKOUTS_FROM ? 20 : RULE.minDurationMin);

// Baselines. Settings may be made stricter immediately; making them looser
// (back toward the baseline) waits LOOSEN_DELAY_HOURS; going past the
// baseline is refused.
export const BASELINE = {
  nightStartMinuteSP: { value: 23 * 60 + 30, stricter: "lower", min: 12 * 60 },  // nightly lockout starts, minutes after midnight São Paulo (23:30)
  nightEndHourSP:     { value: 6,  stricter: "higher", max: 12 },  // nightly lockout ends (São Paulo)
  weightGoalKg:       { value: 85, stricter: "lower",  min: 40 },  // at or under this on Friday: no weekend cardio needed
  // Day passes (lib/passes.js). They only ever cover a workout.
  dayPassesMonthly:       { value: 4,  stricter: "lower",  min: 0 },    // per calendar month (NY); 0 = off
  dayPassAskMinutes:      { value: 30, stricter: "higher", max: 720 },  // request → "are you sure?" email
  dayPassActivateMinutes: { value: 30, stricter: "higher", max: 720 },  // confirm → active
  // Until Dec 7 2026 only (then delete):
  workoutWindowHours: { value: 48, stricter: "lower", min: 1 },    // max time between workouts
  nightStartHourSP:   { value: 22, stricter: "lower", min: 12 },   // nightly lockout starts (São Paulo)
  dayPassHours:       { value: 24, stricter: "lower", min: 1 },    // how long a day pass covers you
};
export const LOOSEN_DELAY_HOURS = 72;

// The Mac keeps a server ALLOW for at most this long without hearing from the
// server again (fail closed). Also never past the next moment the answer flips.
export const LEASE_MAX_SECONDS = 15 * 60;

// Email safeguard: someone at the Mac's screen while denied, for this long.
export const IN_USE_ALERT_MINUTES = 5;
export const IN_USE_REPEAT_MINUTES = 30; // …and again every 30 minutes while it continues
export const IN_USE_GAP_MINUTES = 15; // reports further apart than this start a new episode

// ── time ─────────────────────────────────────────────────────────────────────

// Is the nightly lockout active at `now`? São Paulo time. Window always crosses midnight.
export function nightly(now, policy) {
  const { h, m, s } = spClock(now);
  const start = nightStartMinFor(now, policy), end = policy.nightEndHourSP * 60;
  const minOfDay = h * 60 + m;
  const active = minOfDay >= start || minOfDay < end;
  const secOfDay = minOfDay * 60 + s;
  const until = target => ((target * 60 - secOfDay) % 86400 + 86400) % 86400;
  return {
    active,
    window: `${hhmm(start)}–${hhmm(end)} ${SP_TZ}`,
    // São Paulo has no daylight saving time, so this is exact.
    secondsUntilStart: active ? 0 : until(start),
    secondsUntilEnd: active ? until(end) : 0,
  };
}
const pad = n => String(n).padStart(2, "0");
const hhmm = min => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;

// ── workouts: heart-rate readings → sessions (Workout Gate v2, unchanged) ────

export function detectSessions(samples) {
  const sorted = samples
    .map(s => ({ t: Date.parse(s.t), bpm: Number(s.bpm) }))
    .filter(s => !isNaN(s.t) && !isNaN(s.bpm))
    .sort((a, b) => a.t - b.t);

  const sessions = [];
  let cur = null;
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i], prev = sorted[i - 1];
    const gap = prev ? (s.t - prev.t) / 1000 : Infinity;
    if (!cur || gap > RULE.maxGapSec) {
      cur = { start: s.t, end: s.t, elevatedSec: 0, n: 1, maxBpm: s.bpm, perMin: [] };
      sessions.push(cur);
    } else {
      if (prev.bpm > RULE.elevatedBpm) {
        cur.elevatedSec += gap;
        const m = Math.floor((prev.t - cur.start) / MIN);
        cur.perMin[m] = (cur.perMin[m] || 0) + gap;
      }
      cur.end = s.t;
      cur.n++;
      cur.maxBpm = Math.max(cur.maxBpm, s.bpm);
    }
  }

  return sessions.filter(x => x.n >= RULE.minSamples).map(x => {
    const durationMin = (x.end - x.start) / MIN;
    const elevatedMin = x.elevatedSec / 60;
    return {
      start: new Date(x.start).toISOString(),
      end: new Date(x.end).toISOString(),
      durationMin: round1(durationMin),
      elevatedMin: round1(elevatedMin),
      maxBpm: x.maxBpm,
      readings: x.n,
      perMin: Array.from(x.perMin, v => Math.round(v || 0)),   // elevated seconds, minute by minute (lib/lifts.js)
      pass: isSatisfactory({ start: new Date(x.start).toISOString(), durationMin, elevatedMin }),   // the 48 h rule (until Dec 7)
      workout: isWorkout({ durationMin, elevatedMin }),                                            // from Dec 7: counts as a workout…
      cardio: isCardio({ durationMin, elevatedMin }),                                              // …and as cardio
    };
  });
}
const round1 = x => Math.round(x * 10) / 10;

export const isSatisfactory = s =>
  s.durationMin >= minDurationFor(Date.parse(s.start)) && s.elevatedMin >= RULE.minElevatedMin;

// The phone re-sends overlapping windows, so the same workout arrives more than
// once, and a late re-send only has the end of it (the start is no longer in the
// Shortcut's window). Sessions that overlap, or start within 2 minutes of each other,
// are the same one; keep the longest version. Drop anything older than 90 days.
// Stored sessions go through it too, so copies saved before this rule disappear.
export function mergeSessions(existing, found, now) {
  const same = (x, s) => Math.abs(Date.parse(x.start) - Date.parse(s.start)) < 2 * MIN ||
    (Date.parse(x.start) < Date.parse(s.end) && Date.parse(s.start) < Date.parse(x.end));
  let all = [];
  for (const s of [...existing, ...found]) {
    const copies = all.filter(x => same(x, s));
    if (copies.some(x => x.durationMin > s.durationMin)) continue;
    const kind = s.kind ?? copies.find(x => x.kind)?.kind;   // "Run", if you said so
    all = [...all.filter(x => !copies.includes(x)), kind ? { ...s, kind } : s];
  }
  return all
    .filter(x => now - Date.parse(x.end) < 90 * DAY)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

export function compliance(now, sessions, windowHours) {
  const ended = sessions.filter(s => Date.parse(s.end) <= now);
  const passEnds = ended.filter(isSatisfactory).map(s => Date.parse(s.end));
  const lastPass = passEnds.length ? Math.max(...passEnds) : null;
  const until = lastPass ? lastPass + windowHours * HOUR : null;
  const anyEnds = ended.map(s => Date.parse(s.end));
  return {
    compliant: until !== null && now < until,
    windowHours,
    compliantUntil: iso(until),
    lastSatisfactoryWorkout: iso(lastPass),
    lastAnyWorkout: iso(anyEnds.length ? Math.max(...anyEnds) : null),
  };
}

// End times of satisfactory workouts that have finished by `now`.
export const satisfactoryEnds = (sessions, now) =>
  (sessions || []).filter(s => isSatisfactory(s) && Date.parse(s.end) <= now).map(s => Date.parse(s.end));

// ── policy: baseline + active values + delayed loosening ─────────────────────
// Stored state: { values: { key: n }, pending: { key: { value, requestedAt, effectiveAt } } }

export function effectivePolicy(state, now) {
  const out = {};
  for (const k of Object.keys(BASELINE)) {
    out[k] = state?.values?.[k] ?? BASELINE[k].value;
    const p = state?.pending?.[k];
    if (p && p.effectiveAt <= now) out[k] = p.value;
  }
  return out;
}

// What kind of change is setting `key` to `value`, given the current policy?
// → { kind: "stricter" | "looser" | "same" } or { error }
export function classifyChange(current, key, value) {
  const b = BASELINE[key];
  if (!b) return { error: `unknown setting '${key}' (known: ${Object.keys(BASELINE).join(", ")})` };
  if (!Number.isInteger(value)) return { error: "value must be a whole number" };
  const lowerIsStricter = b.stricter === "lower";
  const crossesBaseline = lowerIsStricter ? value > b.value : value < b.value;
  if (crossesBaseline) return { error: `refused: ${key}=${value} is looser than the baseline (${b.value})` };
  if (b.min !== undefined && value < b.min) return { error: `${key} must be at least ${b.min}` };
  if (b.max !== undefined && value > b.max) return { error: `${key} must be at most ${b.max}` };
  const cur = current[key];
  if (value === cur) return { kind: "same" };
  const stricter = lowerIsStricter ? value < cur : value > cur;
  return { kind: stricter ? "stricter" : "looser" };
}

// Apply a requested change; returns the new stored state (or { error }).
export function applyChange(state, key, value, now) {
  const current = effectivePolicy(state, now);
  const c = classifyChange(current, key, value);
  if (c.error) return { error: c.error };
  const values = { ...current };          // fold in any matured pending changes
  const pending = {};
  for (const [k, p] of Object.entries(state?.pending || {})) if (p.effectiveAt > now) pending[k] = p;
  delete pending[key];                    // a new request for a key replaces the old one
  if (c.kind === "looser") {
    pending[key] = { value, requestedAt: now, effectiveAt: now + LOOSEN_DELAY_HOURS * HOUR };
  } else {
    values[key] = value;                  // stricter or same: immediate (also cancels a pending loosening)
  }
  return { state: { values, pending }, kind: c.kind };
}

// ── the decision ─────────────────────────────────────────────────────────────

// End times of the workouts that count (≤ now): before Dec 7 the 48 h rule's
// satisfactory ones, from Dec 7 any 30-minute one (lib/checks.js).
export const workoutEndsFor = (sessions, now) => (sessions || [])
  .filter(s => (Date.parse(s.end) < V4_FROM ? isSatisfactory(s) : isWorkout(s)) && Date.parse(s.end) <= now)
  .map(s => Date.parse(s.end));

// Everything decide() needs from loadState() (lib/store.js), with any overrides.
export const inputsFrom = (st, extra) => ({
  policyState: st.policyState, sessions: st.sessions, override: st.override, passes: st.passes,
  brushes: st.brushes, usage: st.usage, reading: st.reading, weights: st.weights,
  lifts: st.hevy?.lifts, skips: st.skips,
  health: { heartNote: st.heartNote, brushNote: st.brushNote, sources: st.sources, hevy: st.hevy }, ...extra,
});

// inputs: { now, policyState, sessions, override, devRecovery, passes, brushes, usage, reading, weights, lifts, skips, health }
export function decide({ now, policyState, sessions: heart, override, devRecovery, passes, brushes, usage, reading, weights, lifts, skips, health }) {
  const sessions = allWorkouts(heart, lifts, skips);   // heart-rate sessions, Hevy lifts, credited workouts
  const skip = skipState(skips, now);
  const policy = effectivePolicy(policyState, now);
  const night = nightly(now, policy);
  const workoutEnds = workoutEndsFor(sessions, now);
  const passCtx = { now, policy, workoutEnds };
  const pass = passSummary(passes || [], passCtx);
  const brushing = dailyBrushing(now, brushes);   // brushed today? (lib/brushing.js)
  const weekend = weekendBank({ now, policy, workoutEnds: satisfactoryEnds(sessions, now), brushes, usage, reading });

  let checks = null, comp, untilMs = null, workout;
  if (now >= V4_FROM) {
    // The daily checks (lib/checks.js), and from Jan 4 the weekly rules (lib/week.js): a day pass is one workout.
    checks = (now >= V5_FROM ? weeklyChecks : dailyChecks)({ now, policy, sessions, passTimes: dayPassWorkouts(passes, passCtx), brushes, weights, reading, skip });
    comp = checks.compliance;
    workout = { lastWorkout: checks.lastWorkout, lastCardio: checks.lastCardio, lastSatisfactoryWorkout: checks.lastWorkout };
  } else {
    // Until Dec 7: a satisfactory workout in the last 48 h OR a pass covering you.
    workout = compliance(now, sessions || [], policy.workoutWindowHours);   // real workouts only
    const wUntil = workout.compliantUntil ? Date.parse(workout.compliantUntil) : null;
    const cover = pass.cover;
    const compliant = workout.compliant || Boolean(cover);
    untilMs = compliant
      ? Math.max(workout.compliant ? wUntil : 0, cover ? cover.until : 0)
      : (wUntil === null && pass.lastCoverEnd === null ? null : Math.max(wUntil ?? 0, pass.lastCoverEnd ?? 0));
    comp = { compliant, until: iso(untilMs), via: workout.compliant ? "workout" : cover ? cover.kind : null };
  }

  let allowed = true, reason = null;
  if (night.active) { allowed = false; reason = "nightly_lockout"; }
  else if (skip.active) { /* your partner let you off: only the night still applies */ }
  else if (!brushing.met) { allowed = false; reason = "not_brushed_today"; }   // passes don't cover it
  else if (checks?.locks.length) { allowed = false; reason = checks.locks[0].reason; }
  else if (!checks && !comp.compliant) { allowed = false; reason = "workout_noncompliance"; }
  else if (weekend.exhausted) { allowed = false; reason = "weekend_time_used"; }

  // Development recovery only: honored while DEV_RECOVERY=on on the server.
  const overrideActive = Boolean(devRecovery && override && override.until > now);
  const underlying = { allowed, reason };
  if (overrideActive) { allowed = true; reason = null; }

  // How long the Mac may rely on an ALLOW without asking again.
  let leaseSeconds = 0;
  if (allowed) {
    const limits = [LEASE_MAX_SECONDS];
    if (overrideActive) limits.push(Math.floor((override.until - now) / 1000));
    else {
      limits.push(night.secondsUntilStart);
      if (!checks) limits.push(Math.floor((untilMs - now) / 1000));
      if (checks?.nextChangeAt) limits.push(Math.floor((checks.nextChangeAt - now) / 1000));
      if (skip.active) limits.push(Math.floor((skip.active.until - now) / 1000));
      else if (weekend.secondsLeft !== null) limits.push(weekend.secondsLeft);
    }
    leaseSeconds = Math.max(0, Math.min(...limits));
  }

  return {
    allowed,
    reason,
    now: new Date(now).toISOString(),
    leaseSeconds,
    nightly: night,
    compliance: comp,                                      // the workout rule, passes included
    workout,                                               // real workouts only
    checks,                                                // from Dec 7: lib/checks.js; from Jan 4: lib/week.js; null before
    brushing,                                              // the daily brushing rule (lib/brushing.js)
    skip: { active: skip.active && { ...skip.active, until: iso(skip.active.until) },   // lib/skips.js
      pending: skip.pending.map(p => ({ ...p, requestedAt: iso(p.requestedAt) })) },
    passes: pass,                                          // raw (ms) — see summaryForApi
    weekend,                                               // the weekend pool (lib/weekend.js)
    data: health ? dataHealth({ now, ...health }) : null,   // is your data getting through? (lib/health.js; decides nothing)
    policy,
    pendingLoosening: Object.fromEntries(
      Object.entries(policyState?.pending || {}).filter(([, p]) => p.effectiveAt > now)
        .map(([k, p]) => [k, { value: p.value, effectiveAt: iso(p.effectiveAt) }])),
    devOverride: overrideActive
      ? { active: true, until: iso(override.until), wouldOtherwiseBe: underlying }
      : { active: false },
  };
}

// ── email safeguard: track "someone at the screen while denied" ──────────────
// state: { since, lastSeen, lastEmailAt, emails } | null.  Returns { state, sendAlert, to }.
// The first email of an episode goes to you only; later ones to you and your partner.
export function trackInUse(prev, { now, allowed, userPresent }) {
  if (allowed || !userPresent) {
    // An allow ends the episode. A report with nobody at the screen just doesn't extend it.
    if (allowed) return { state: null, sendAlert: false };
    return { state: prev, sendAlert: false };
  }
  let st = prev;
  if (!st || now - st.lastSeen > IN_USE_GAP_MINUTES * MIN) st = { since: now, lastSeen: now, lastEmailAt: null };
  st = { ...st, lastSeen: now };
  const sendAlert = st.lastEmailAt
    ? now - st.lastEmailAt >= IN_USE_REPEAT_MINUTES * MIN
    : now - st.since >= IN_USE_ALERT_MINUTES * MIN;
  if (sendAlert) { st.lastEmailAt = now; st.emails = (st.emails || 0) + 1; }
  return { state: st, sendAlert, to: (st.emails || 0) > 1 ? "both" : "me" };
}
