// /api/pass — your passes, from the phone. Key: USER_KEY (or ADMIN_KEY). GET or POST.
//
//   (no action)                  today's checks, passes left, what's pending, weekend time
//   ?action=day&reason=sick      request a day pass (only while the Mac is locked for a workout)
//   ?action=cancel-day           cancel the day pass in progress (before it activates)
//
// Add &format=text for a plain-text answer (what the iPhone Shortcuts show).

import { decide, inputsFrom, effectivePolicy, workoutEndsFor } from "../lib/rules.js";
import { requestDayPass, cancelDayPass, summaryForApi } from "../lib/passes.js";
import { statusText } from "../lib/status.js";
import { redis, K, hasKey, deny, readBody, loadState, logEvent, withLock, newId, newToken } from "../lib/store.js";

const ACTIONS = ["status", "day", "cancel-day"];

export default async function handler(req, res) {
  if (!hasKey(req, "USER_KEY", "ADMIN_KEY")) return deny(res);
  res.setHeader("Cache-Control", "no-store");
  const input = { ...req.query, ...(req.method === "POST" ? readBody(req) : {}) };
  const action = String(input.action || "status");
  if (!ACTIONS.includes(action)) return reply(res, input, 400, { error: `action must be one of: ${ACTIONS.join(", ")}` });

  const now = Date.now();
  const run = async () => {
    const st = await loadState();
    const ctx = { now, policy: effectivePolicy(st.policyState, now), workoutEnds: workoutEndsFor(st.sessions, now) };
    const d = decide(inputsFrom(st, { now }));
    let r = {};
    switch (action) {
      case "day": r = requestDayPass(st.passes, ctx, { reason: input.reason, compliance: { ...d.compliance, until: Date.parse(d.compliance.until) }, id: newId(), token: newToken() }); break;
      case "cancel-day": r = cancelDayPass(st.passes, ctx); break;
    }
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

function reply(res, input, code, r) {
  const d = r.d;
  const body = {
    ok: !r.error, message: r.message ?? null, error: r.error ?? null,
    ...(d && { allowed: d.allowed, reason: d.reason, compliance: d.compliance, checks: d.checks, passes: summaryForApi(d.passes), weekend: d.weekend }),
  };
  if (input.format !== "text") return res.status(code).json(body);
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  return res.status(code).send([r.error ? `NO: ${r.error}` : r.message, d && statusText(d)].filter(Boolean).join("\n\n") + "\n");
}
