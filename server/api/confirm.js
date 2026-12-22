// /api/confirm?t=TOKEN — the link in the "are you sure?" email. No key: the
// token in the link is the key, and it only works for that one day pass.
// GET shows the question with two buttons; the buttons POST back here.
// (Two steps so that an email scanner opening the link can't confirm anything.)
// Your partner's links (skips and workout credits) open here too: lib/skip-page.js.

import { effectivePolicy, workoutEndsFor } from "../lib/rules.js";
import { V4_FROM } from "../lib/checks.js";
import { dayStatus, confirmDayPass, cancelDayPass, lapseAt } from "../lib/passes.js";
import { fmtNY } from "../lib/time.js";
import { workoutsOf } from "../lib/lifts.js";
import { findSkip } from "../lib/skips.js";
import { skipPage } from "../lib/skip-page.js";
import { page, form, esc } from "../lib/page.js";
import { redis, K, readBody, loadState, logEvent, withLock } from "../lib/store.js";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const input = { ...req.query, ...(req.method === "POST" ? readBody(req) : {}) };
  const token = String(input.t || "");
  const now = Date.now();
  const ctxOf = st => ({ now, policy: effectivePolicy(st.policyState, now), workoutEnds: workoutEndsFor(workoutsOf(st), now) });

  const first = await loadState();
  if (findSkip(first.skips, token)) return skipPage(req, res, input);

  if (req.method !== "POST") {
    const st = first;
    const p = token && st.passes.find(x => x.kind === "day" && x.token === token);
    if (!p) return page(res, 404, "Link not valid", "This link doesn't match any day pass.");
    const status = dayStatus(p, ctxOf(st));
    const facts = `<p>Requested ${fmtNY(p.requestedAt)}<br>Reason: <b>${esc(p.reason)}</b></p>`;
    if (status === "requested") {
      const pol = ctxOf(st).policy;
      return page(res, 200, "Are you sure?", facts +
        (now + pol.dayPassActivateMinutes * 60_000 >= V4_FROM
          ? `<p>If you confirm, the day pass activates ${pol.dayPassActivateMinutes} minutes from now and counts as one workout (cardio or lift, whichever you need). `
          : `<p>If you confirm, the day pass activates ${pol.dayPassActivateMinutes} minutes from now and covers the workout rule for ${pol.dayPassHours} h. `) +
        `It's spent once it activates. This link works until ${fmtNY(lapseAt(p))}.</p>` +
        form(token, "confirm", "Yes, I'm sure") + form(token, "cancel", "No, cancel it", true));
    }
    if (status === "confirmed") {
      return page(res, 200, "Confirmed", facts + `<p>It activates ${fmtNY(p.activatesAt)}. You can still cancel it until then.</p>` +
        form(token, "cancel", "Cancel it", true));
    }
    return page(res, 200, `This day pass is ${status}`, facts);
  }

  const what = input.do === "confirm" ? "confirm" : input.do === "cancel" ? "cancel" : null;
  if (!what) return page(res, 400, "Nothing done", "Unknown action.");
  let r;
  try {
    r = await withLock(async () => {
      const st = await loadState();
      const out = what === "confirm" ? confirmDayPass(st.passes, ctxOf(st), token) : cancelDayPass(st.passes, ctxOf(st), token);
      if (out.passes) await redis().set(K.passes, out.passes);
      await logEvent({ type: `pass-${what}${out.error ? "-refused" : ""}`, via: "email link", message: out.message, error: out.error });
      return out;
    });
  } catch (e) { return page(res, 503, "Try again", esc(String(e?.message || e))); }
  return page(res, r.error ? 400 : 200, r.error ? "Nothing done" : what === "confirm" ? "Confirmed" : "Cancelled", esc(r.error || r.message));
}
