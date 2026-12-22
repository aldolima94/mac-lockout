// /api/pass — your passes, from the phone. Key: USER_KEY (or ADMIN_KEY). GET or POST.
//
//   (no action)                  today's checks, passes left, what's pending, weekend time
//   ?action=day&reason=sick      request a day pass (only while the Mac is locked for a workout)
//   ?action=cancel-day           cancel the day pass in progress (before it activates)
//   ?action=skip&reason=sick     ask your partner to let you off: every rule but the nightly lockout
//   ?action=credit&type=lift&reason=…   ask your partner to count a workout that didn't register (cardio | lift | any)
//   action=hevy-key, hevy_key=…  connect your Hevy account (POST only, so the key stays out of URLs and logs)
//
// Add &format=text for a plain-text answer (what the iPhone Shortcuts show).

import { decide, inputsFrom, effectivePolicy, workoutEndsFor } from "../lib/rules.js";
import { requestDayPass, cancelDayPass, summaryForApi } from "../lib/passes.js";
import { statusText } from "../lib/status.js";
import { syncHevy } from "../lib/hevy.js";
import { requestSkip } from "../lib/skips.js";
import { workoutsOf, realOn } from "../lib/lifts.js";
import { skipRequest } from "../lib/messages.js";
import { fmtNY } from "../lib/time.js";
import { redis, K, hasKey, deny, readBody, loadState, logEvent, withLock, newId, newToken, mailPartner, partner, appUrl } from "../lib/store.js";

const ACTIONS = ["status", "day", "cancel-day", "skip", "credit", "hevy-key"];

export default async function handler(req, res) {
  if (!hasKey(req, "USER_KEY", "ADMIN_KEY")) return deny(res);
  res.setHeader("Cache-Control", "no-store");
  const input = { ...req.query, ...(req.method === "POST" ? readBody(req) : {}) };
  const action = String(input.action || "status");
  if (!ACTIONS.includes(action)) return reply(res, input, 400, { error: `action must be one of: ${ACTIONS.join(", ")}` });

  const now = Date.now();
  if (action === "hevy-key") {
    const r = await setHevyKey(req, now);
    return reply(res, input, r.error ? 400 : 200, r);
  }
  const run = async () => {
    const st = await loadState();
    const ctx = { now, policy: effectivePolicy(st.policyState, now), workoutEnds: workoutEndsFor(workoutsOf(st), now) };
    const d = decide(inputsFrom(st, { now }));
    let r = {};
    switch (action) {
      case "day": r = requestDayPass(st.passes, ctx, { reason: input.reason, compliance: { ...d.compliance, until: Date.parse(d.compliance.until) }, id: newId(), token: newToken() }); break;
      case "cancel-day": r = cancelDayPass(st.passes, ctx); break;
      case "skip": case "credit": r = await ask(req, st, { now, action, input }); break;
    }
    if (r.skips) return { ...r, d: decide(inputsFrom(st, { now, skips: r.skips })) };
    if (r.passes) {
      await redis().set(K.passes, r.passes);
      await logEvent({ type: `pass-${action}`, reason: input.reason, message: r.message });
    } else if (r.error) {
      await logEvent({ type: `pass-${action}-refused`, error: r.error });
    }
    const after = r.passes ? decide(inputsFrom(st, { now, passes: r.passes })) : d;
    return { ...r, d: after };
  };

  let r;
  try { r = action === "status" ? await run() : await withLock(run); }
  catch (e) { return reply(res, input, 503, { error: String(e?.message || e) }); }
  return reply(res, input, r.error ? 400 : 200, r);
}

// Your Hevy API key. Kept only if Hevy accepts it; never logged or shown again.
async function setHevyKey(req, now) {
  if (req.method !== "POST") return { error: "Send the Hevy key in a POST body, not in the URL." };
  const key = String(readBody(req).hevy_key ?? "").trim();
  if (!key) return { error: "hevy_key is empty." };
  const hevy = await syncHevy(await redis().get(K.hevy), { now, key });
  if (hevy.error) return { error: `The key wasn't saved. ${hevy.error}.` };
  await redis().set(K.hevyKey, key);
  await redis().set(K.hevy, hevy);
  await logEvent({ type: "hevy-key-set", lifts: hevy.lifts.length });
  const last = hevy.lifts.at(-1);
  return { message: `Hevy connected. ${last ? `Lifts on record: ${hevy.lifts.length}. The last one: ${last.title || "untitled"}, ${fmtNY(Date.parse(last.end))}, ${last.durationMin} min.` : "No lifts from the last 14 days yet."}` };
}

// A request your partner answers from an email (lib/skips.js). Stored only once the email is out.
async function ask(req, st, { now, action, input }) {
  const r = requestSkip(st.skips, {
    now, kind: action === "skip" ? "skip" : "workout", type: String(input.type || "any").toLowerCase(), reason: input.reason,
    known: realOn(workoutsOf(st), now), id: newId(), token: newToken(),
  });
  if (r.error) return r;
  const p = partner();
  if (!await mailPartner(skipRequest(r.request, `${appUrl(req)}/api/confirm?t=${r.request.token}`, p))) return { error: `The email to ${p.name} couldn't be sent, so nothing was requested. Try again, or send a message.` };
  await redis().set(K.skips, r.skips);
  await logEvent({ type: `skip-request`, kind: r.request.kind, workout: r.request.type, reason: r.request.reason, id: r.request.id });
  return { skips: r.skips, message: `Sent to ${p.name}. ${action === "skip" ? "The Mac unlocks" : "The workout counts"} once ${p.name} approves; you'll get an email either way.` };
}

function reply(res, input, code, r) {
  const d = r.d;
  const body = {
    ok: !r.error, message: r.message ?? null, error: r.error ?? null,
    ...(d && { allowed: d.allowed, reason: d.reason, compliance: d.compliance, checks: d.checks, skip: d.skip, passes: summaryForApi(d.passes), weekend: d.weekend }),
  };
  if (input.format !== "text") return res.status(code).json(body);
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  return res.status(code).send([r.error ? `NO: ${r.error}` : r.message, d && statusText(d)].filter(Boolean).join("\n\n") + "\n");
}
