// ─────────────────────────────────────────────────────────────────────────────
// Day passes. Pure functions only, like rules.js. A pass only ever covers a
// WORKOUT. Brushing, the Friday weigh-in, reading and the nightly lockout have
// no exceptions.
//
// Day pass       request (only while a workout is due and the Mac is locked for
//                it, with a reason)
//                → "are you sure?" email dayPassAskMinutes later
//                → confirm from that email (link works CONFIRM_WINDOW_MIN)
//                → active dayPassActivateMinutes after confirming.
//                From Dec 7 2026 (lib/checks.js) it counts as one workout, cardio
//                included, at the moment it activates. Before that it covered
//                the 48 h workout rule for dayPassHours.
//                Not confirmed → lapses, not spent. Cancel any time before it's
//                active. A workout before it's active cancels it.
//                No pass may follow another pass without a workout after the
//                previous pass started.
// (Vacation passes were removed in Nov 2026: the rules apply on vacation too.)
//
// Stored as one array of records:
//   day       { id, kind:"day", token, reason, month, requestedAt, askAt, askedAt?,
//               confirmedAt?, activatesAt?, endsAt?, activatedAt?, lapsedAt?,
//               cancelledAt?, cancelledBy? }
// Status is derived from timestamps; settlePasses() (run by the scheduler)
// writes the outcome down once it's final.
//
// ctx = { now, policy, workoutEnds }  workoutEnds: end times of workouts (≤ now)
// ─────────────────────────────────────────────────────────────────────────────

import { MIN, HOUR, DAY, iso, nyMonth, fmtNY } from "./time.js";
import { V4_FROM } from "./checks.js";

export const CONFIRM_WINDOW_MIN = 120;   // the "are you sure?" link works this long after it's sent
export const REASON_MIN = 3, REASON_MAX = 200;
export const HISTORY_DAYS = 400;         // finished records older than this are dropped

const isDay = p => p.kind === "day";
const replace = (list, old, neu) => list.map(p => (p === old ? neu : p));
const about = m => (m % 60 === 0 ? `${m / 60} hour${m === 60 ? "" : "s"}` : `${m} minutes`);

// ── day pass ─────────────────────────────────────────────────────────────────

export const lapseAt = p => (p.askedAt ?? p.askAt) + CONFIRM_WINDOW_MIN * MIN;

// requested | confirmed | active | used | lapsed | cancelled
export function dayStatus(p, { now, workoutEnds }) {
  if (p.cancelledAt) return "cancelled";
  if (p.lapsedAt) return "lapsed";
  if (!p.activatedAt) {
    // A real workout before the pass activated → cancelled, not spent.
    const until = p.confirmedAt ? Math.min(now, p.activatesAt) : Math.min(now, lapseAt(p));
    if (workoutEnds.some(t => t >= p.requestedAt && t < until)) return "cancelled";
  }
  if (!p.confirmedAt) return now >= lapseAt(p) ? "lapsed" : "requested";
  if (now < p.activatesAt) return "confirmed";
  return now < p.endsAt ? "active" : "used";
}

// When each spent day pass activated: from Dec 7 each one counts as a workout (lib/checks.js).
export const dayPassWorkouts = (passes, ctx) =>
  (passes || []).filter(p => isDay(p) && ["active", "used"].includes(dayStatus(p, ctx))).map(p => p.activatesAt);

// When did the latest pass that was actually used start (before `before`)?
export function lastPassStart(passes, ctx, before = Infinity) {
  let last = null;
  for (const p of passes) {
    if (!isDay(p) || !["active", "used"].includes(dayStatus(p, ctx))) continue;
    const s = p.activatesAt;
    if (s < before && (last === null || s > last)) last = s;
  }
  return last;
}
const firstWorkoutAfter = (ctx, t) => ctx.workoutEnds.filter(e => e > t).sort((a, b) => a - b)[0] ?? null;

// ── everything at once: coverage, counts, what's in progress ─────────────────

export function passSummary(passes, ctx) {
  const { now, policy } = ctx;
  passes = passes || [];
  const days = passes.filter(isDay).map(p => ({ p, status: dayStatus(p, ctx) }));
  // Before Dec 7 an active pass covers the 48 h rule until it ends.
  const covers = days.filter(x => x.status === "active").map(x => ({ kind: "day_pass", until: x.p.endsAt })).sort((a, b) => b.until - a.until);
  const ended = days.filter(x => x.status === "used").map(x => x.p.endsAt);

  const month = nyMonth(now);
  const perMonth = policy.dayPassesMonthly;
  const usedThisMonth = days.filter(x => x.p.month === month && !["cancelled", "lapsed"].includes(x.status)).length;
  const curDay = days.filter(x => ["requested", "confirmed", "active"].includes(x.status)).at(-1);

  const last = lastPassStart(passes, ctx, now + 1);
  const needsWorkoutAfter = last !== null && firstWorkoutAfter(ctx, last) === null ? last : null;

  return {
    cover: covers[0] || null,                                  // { kind, until } while a pass covers you (before Dec 7)
    lastCoverEnd: ended.length ? Math.max(...ended) : null,    // when the last finished pass ended
    nextPassNeedsWorkoutAfter: needsWorkoutAfter,
    day: {
      perMonth,
      leftThisMonth: Math.max(0, perMonth - usedThisMonth),
      current: curDay ? {
        id: curDay.p.id, status: curDay.status, reason: curDay.p.reason,
        requestedAt: curDay.p.requestedAt, askAt: curDay.p.askAt,
        lapsesAt: curDay.status === "requested" ? lapseAt(curDay.p) : null,
        activatesAt: curDay.p.activatesAt ?? null, endsAt: curDay.p.endsAt ?? null,
      } : null,
    },
  };
}

// JSON-friendly copy (ISO times) for the API.
export function summaryForApi(s) {
  const t = o => o && Object.fromEntries(Object.entries(o).map(([k, v]) =>
    [k, /(At|After|^start)$/.test(k) && typeof v === "number" ? iso(v) : v]));
  return {
    cover: s.cover && { kind: s.cover.kind, until: iso(s.cover.until) },
    nextPassNeedsWorkoutAfter: iso(s.nextPassNeedsWorkoutAfter),
    day: { ...s.day, current: t(s.day.current) },
  };
}

// ── actions (each returns { passes, message } or { error }) ──────────────────

// compliance = the overall answer from decide(): { compliant, until }
export function requestDayPass(passes, ctx, { reason, compliance, id, token }) {
  const { now, policy } = ctx;
  reason = String(reason ?? "").trim();
  if (policy.dayPassesMonthly <= 0) return { error: "Day passes are switched off." };
  if (reason.length < REASON_MIN) return { error: "Give a short reason (reason=…)." };
  if (reason.length > REASON_MAX) return { error: `Keep the reason under ${REASON_MAX} characters.` };
  if (compliance.compliant) {
    return { error: now >= V4_FROM
      ? `No workout is due right now (next check ${fmtNY(compliance.until)}). A day pass can only be requested while the Mac is locked for a workout.`
      : `You're in compliance until ${fmtNY(compliance.until)}. A day pass can only be requested once you're out of compliance.` };
  }
  const s = passSummary(passes, ctx);
  if (s.day.current) return { error: `You already have a day pass in progress (${s.day.current.status}).` };
  if (s.day.leftThisMonth <= 0) return { error: `No day passes left this month (${policy.dayPassesMonthly} per month).` };
  if (s.nextPassNeedsWorkoutAfter !== null) return { error: `No pass right after another pass: you need a workout after ${fmtNY(s.nextPassNeedsWorkoutAfter)} first.` };

  const ask = policy.dayPassAskMinutes, act = policy.dayPassActivateMinutes;
  const p = { id, kind: "day", token, reason, month: nyMonth(now), requestedAt: now, askAt: now + ask * MIN };
  return {
    passes: [...passes, p], pass: p,
    message: `Day pass requested. The pass will unlock in about ${about(ask + act)}. ` +
      `In ${about(ask)} you'll get an email asking "are you sure?" Confirm from that email (the link works for ${about(CONFIRM_WINDOW_MIN)}); ` +
      `the pass activates ${about(act)} after you confirm. If you don't confirm, it's not spent. A workout before then cancels it.`,
  };
}

export function confirmDayPass(passes, ctx, token) {
  const { now, policy } = ctx;
  const p = token && passes.find(x => isDay(x) && x.token === token);
  if (!p) return { error: "This link isn't valid." };
  const st = dayStatus(p, ctx);
  if (st !== "requested") return { error: `This day pass can't be confirmed: it's ${st}.` };
  if (now < p.askAt) return { error: "Too early: wait for the email." };
  const activatesAt = now + policy.dayPassActivateMinutes * MIN;
  // From Dec 7 a pass is one workout at the moment it activates, not a stretch of time.
  const v4 = activatesAt >= V4_FROM;
  const q = { ...p, confirmedAt: now, activatesAt, endsAt: activatesAt + (v4 ? 0 : policy.dayPassHours * HOUR) };
  return {
    passes: replace(passes, p, q), pass: q,
    message: v4
      ? `Confirmed. Your day pass counts as one workout (cardio or lift, whichever you need) at ${fmtNY(activatesAt)}. You can still cancel it until then.`
      : `Confirmed. Your day pass activates ${fmtNY(activatesAt)} and lasts until ${fmtNY(q.endsAt)}. You can still cancel it until it activates.`,
  };
}

// By email token, or (no token) the day pass in progress.
export function cancelDayPass(passes, ctx, token = null) {
  const p = token
    ? passes.find(x => isDay(x) && x.token === token)
    : passes.filter(x => isDay(x) && ["requested", "confirmed"].includes(dayStatus(x, ctx))).at(-1);
  if (!p) return { error: token ? "This link isn't valid." : "No day pass in progress to cancel." };
  const st = dayStatus(p, ctx);
  if (!["requested", "confirmed"].includes(st)) return { error: `Too late to cancel: this day pass is ${st}.` };
  return { passes: replace(passes, p, { ...p, cancelledAt: ctx.now, cancelledBy: "you" }), message: "Day pass cancelled. It wasn't spent." };
}

// ── scheduler: write down final outcomes, and say what to email about ───────

export function settlePasses(passes, ctx) {
  const { now } = ctx;
  // Old vacation records are dropped: vacation passes no longer exist.
  let out = (passes || []).filter(isDay).map(p => ({ ...p }));
  const notices = [];

  for (const p of out) {
    if (p.cancelledAt || p.lapsedAt) continue;
    const st = dayStatus(p, ctx);
    if (st === "cancelled") {
      Object.assign(p, { cancelledAt: now, cancelledBy: "workout" });
      notices.push({ type: "day-cancelled-workout", pass: p });
    } else if (st === "lapsed") {
      p.lapsedAt = lapseAt(p);
      notices.push({ type: "day-lapsed", pass: p });
    } else if ((st === "active" || st === "used") && !p.activatedAt) {
      p.activatedAt = p.activatesAt;
      notices.push({ type: "day-active", pass: p });
    }
  }

  const old = now - HISTORY_DAYS * DAY;
  out = out.filter(p => {
    const finished = p.cancelledAt || p.lapsedAt || (p.endsAt && p.endsAt < now);
    return !(p.requestedAt < old && finished);
  });
  return { passes: out, notices };
}

// Day passes whose "are you sure?" email is due.
export const asksDue = (passes, ctx) =>
  (passes || []).filter(p => isDay(p) && !p.askedAt && ctx.now >= p.askAt && dayStatus(p, ctx) === "requested");

// For escalation: every day-pass request, and whether it's still pending.
export const dayRequests = (passes, ctx) =>
  (passes || []).filter(isDay).map(p => ({ at: p.requestedAt, pending: ["requested", "confirmed"].includes(dayStatus(p, ctx)) }));
