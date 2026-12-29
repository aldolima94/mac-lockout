// GET /api/permission — "Is Randy permitted to use the MacBook right now?"
//
// Key: MAC_KEY (the daemon), or USER_KEY / ADMIN_KEY (a read-only look).
// Query from the daemon:  user_present=1|0   idle_seconds=N   mode=dryrun|enforce   profile=current|outdated|missing   format=text
// ?now=<ISO time> pretends it's another time (ADMIN_KEY + DEV_RECOVERY=on only; nothing is recorded).

import { decide, inputsFrom, trackInUse } from "../lib/rules.js";
import { trackUsage } from "../lib/usage.js";
import { summaryForApi } from "../lib/passes.js";
import { inUse as inUseMail, profileBehind } from "../lib/messages.js";
import { trackProfile } from "../lib/health.js";
import { weekText, weekendWorkoutText } from "../lib/status.js";
import { iso } from "../lib/time.js";
import { BLOCKED_SITES, ALLOWED_BROWSERS, ADULT_FILTER } from "../lib/sites.js";
import { redis, K, hasKey, deny, loadState, logEvent, mailTo, partner, devRecovery } from "../lib/store.js";

export default async function handler(req, res) {
  const isMac = hasKey(req, "MAC_KEY");
  if (!isMac && !hasKey(req, "USER_KEY", "ADMIN_KEY")) return deny(res);
  res.setHeader("Cache-Control", "no-store");

  let now = Date.now(), simulated = false;
  if (hasKey(req, "ADMIN_KEY") && req.query.now && devRecovery()) {
    const t = Date.parse(req.query.now);
    if (!isNaN(t)) { now = t; simulated = true; }
  }

  const st = await loadState();
  const inputs = inputsFrom(st, { now, devRecovery: devRecovery() });
  let d = decide(inputs);

  if (isMac) {
    const userPresent = req.query.user_present === "1";
    const idleSeconds = Math.max(0, Number(req.query.idle_seconds) || 0);   // older daemons don't send it → 0
    const mode = req.query.mode === "enforce" ? "enforce" : "dryrun";
    await redis().set(K.macLast, { at: now, userPresent, idleSeconds, mode });

    // The banks: count time in use (spent on a limited weekend; earning windows on other days).
    const usage = trackUsage(st.usage, {
      now, userPresent, idleSeconds, last: st.macLast, policy: d.policy,
      spending: d.allowed && d.weekend.limited && d.weekend.isWeekend,
    });
    if (JSON.stringify(usage) !== JSON.stringify(st.usage)) {
      await redis().set(K.usage, usage);
      d = decide({ ...inputs, usage });
    }

    // Dead man's switch: every Mac check-in pings Healthchecks.io ("success").
    // The daemon itself sends "start" when it's stopped (see mac/maclockoutd.sh).
    if (process.env.MAC_HEALTHCHECK_URL) {
      try { await fetch(process.env.MAC_HEALTHCHECK_URL, { signal: AbortSignal.timeout(3000) }); } catch {}
    }

    // Log every change of answer, with the facts behind it.
    const key = `${d.allowed}:${d.reason}:${d.devOverride.active}:${d.compliance.via}`;
    if (!st.last || st.last.key !== key) {
      await redis().set(K.last, { key, at: now });
      await logEvent({
        type: "decision", allowed: d.allowed, reason: d.reason, devOverride: d.devOverride.active,
        nightActive: d.nightly.active, compliant: d.compliance.compliant, compliantVia: d.compliance.via,
        compliantUntil: d.compliance.until, lastSatisfactoryWorkout: d.workout.lastSatisfactoryWorkout,
      });
    }

    // Safeguard: someone keeps using the Mac while the answer is "no".
    // First email of an episode → you; later ones → you and your partner.
    const t = trackInUse(st.inUse, { now, allowed: d.allowed, userPresent });
    if (JSON.stringify(t.state) !== JSON.stringify(st.inUse ?? null)) await redis().set(K.inUse, t.state);
    if (t.sendAlert) {
      const minutes = Math.round((now - t.state.since) / 60000);
      await logEvent({ type: "in-use-while-denied", reason: d.reason, minutes, mode, to: t.to });
      const last = d.workout.lastSatisfactoryWorkout ? Date.parse(d.workout.lastSatisfactoryWorkout) : null;
      await mailTo(t.to, inUseMail({ reason: d.reason, minutes, since: t.state.since, mode, lastWorkout: last, partner: partner() }));
    }

    // The Chrome profile is missing or has an old block list, a day after you were first asked → you and your partner.
    const p = trackProfile(st.profile, { now, report: String(req.query.profile || ""), userPresent });
    if (JSON.stringify(p.state) !== JSON.stringify(st.profile ?? null)) await redis().set(K.profile, p.state);
    if (p.sendAlert) {
      await logEvent({ type: "chrome-profile-behind", state: p.state.state, since: iso(p.state.since) });
      await mailTo("both", profileBehind(p.state, partner()));
    }
  }

  const body = {
    ...d, passes: summaryForApi(d.passes), simulated,
    macLastSeen: st.macLast ? { ...st.macLast, at: iso(st.macLast.at) } : null,
  };
  if (req.query.format === "text") {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    return res.status(200).send(toText(body));
  }
  return res.status(200).json(body);
}

// Flat key=value lines for the Mac daemon (no JSON parser needed in bash).
function toText(d) {
  const v = x => (x === null || x === undefined ? "" : String(x).replace(/[\r\n]/g, " "));
  const day = d.passes.day, c = d.checks;
  return [
    ["allowed", d.allowed],
    ["reason", d.reason],
    ["lease_seconds", d.leaseSeconds],
    ["server_time", d.now],
    ["night_active", d.nightly.active],
    ["night_window", d.nightly.window],
    ["rules", c ? "daily" : "48h"],
    ["compliant", d.compliance.compliant],
    ["compliant_via", d.compliance.via],
    ["compliant_until", d.compliance.until],
    ["last_satisfactory_workout", d.workout.lastSatisfactoryWorkout],
    ["workout_window_hours", c ? "" : d.workout.windowHours],
    // From Dec 7 2026: the daily checks (lib/checks.js).
    ["today_check_at", c?.today?.checkAt],
    ["today_needs_cardio", c?.today?.needsCardio],
    ["today_workout_at", c?.today?.paid?.at],
    ["today_workout_via", c?.today?.paid?.via],
    ["today_workout_cardio", c?.today?.paid?.cardio],
    ["today_workout_lift", c?.today?.paid?.lift],
    ["due_since", c?.open?.since],
    ["due_cardio", c?.open?.needsCardio],
    ["due_until", c?.open?.payableUntil],
    ["last_cardio", c?.lastCardio],
    ["brushes_today", c?.evening.count],
    ["brushes_needed", c?.evening.needed],
    ["weigh_in_needed", c?.weighIn.needed],
    ["weight_today", c?.weighIn.kg],
    ["weekend_workout", !c?.weekend ? "" : c.v5 ? (!c.weekend.owed ? "exempt" : c.weekend.due ? "due" : "done") : c.weekend.weight.exempt ? "exempt" : c.weekend.done ? "done" : "due"],
    ["weight_friday", c?.weekend?.weight.friday],
    ["weight_last_friday", c?.weekend?.weight.lastFriday],
    ["weight_goal_kg", d.policy.weightGoalKg],
    ["reading_week_minutes", c?.readingGate?.minutes],
    ["reading_needed_minutes", c?.readingGate?.needed],
    // From Jan 4 2027: the weekly rules (lib/week.js), as text.
    ["week_text", c?.v5 ? weekText(c.week) : ""],
    ["weekend_text", c?.v5 && c.weekend ? weekendWorkoutText(c.weekend) : ""],
    ["weekend_flat", d.weekend.flat],
    // A heads-up the Mac shows once, up to an hour before a check that isn't met yet.
    ["notice", c?.notice],
    ["day_passes_left", day.leftThisMonth],
    ["day_passes_per_month", day.perMonth],
    ["day_pass", day.current?.status ?? "none"],
    ["day_pass_lapses_at", day.current?.lapsesAt],
    ["day_pass_activates_at", day.current?.activatesAt],
    ["day_pass_ends_at", day.current?.endsAt],
    ["next_pass_needs_workout_after", d.passes.nextPassNeedsWorkoutAfter],
    // A skip your partner approved, and requests still unanswered (lib/skips.js).
    ["skip_until", d.skip.active?.until],
    ["skip_pending", d.skip.pending.map(p => p.kind).join(" ")],
    ["brush_daily", d.brushing.active],
    ["brush_daily_from", d.brushing.from],
    ["brushed_today", d.brushing.brushed],
    ["first_brush_today", d.brushing.firstBrushToday],
    ["weekend", d.weekend.saturday],
    ["weekend_limited", d.weekend.limited],
    ["weekend_now", d.weekend.isWeekend],
    ["weekend_total_minutes", d.weekend.totalMin],
    ["weekend_earned_minutes", d.weekend.earnedMin],
    ["weekend_used_minutes", d.weekend.usedMin],
    ["weekend_left_minutes", d.weekend.leftMin],
    // Watch, Oral-B and Hevy: when each last worked (lib/health.js).
    ["data_text", d.data?.text],
    ["dev_override", d.devOverride.active],
    ["dev_override_until", d.devOverride.until],
    // Always blocked on the Mac, whatever the answer above (lib/sites.js).
    ["blocked_sites", BLOCKED_SITES.join(" ")],
    // Chrome's adult-site filter and family DNS.
    ["adult_filter", ADULT_FILTER],
    // Any other browser is quit on sight.
    ["allowed_browsers", ALLOWED_BROWSERS.join(" ")],
  ].map(([k, x]) => `${k}=${v(x)}`).join("\n") + "\n";
}
