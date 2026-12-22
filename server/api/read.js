// POST /api/read — the iPhone's Books Shortcuts: one runs when Apple Books opens, one when it closes.
// Key: PHONE_KEY.  Body: { "event": "open" } or { "event": "close" }  (or ?event=open|close)
// Each finished session counts toward the week's reading, which opens the Mac on weekdays
// (lib/week.js). Until Jan 3 2027 it earned weekend time instead. The server's clock is the time of each event.
// Add ?format=text (or "format": "text" in the body) for a short plain answer with your status.

import { decide, inputsFrom } from "../lib/rules.js";
import { afterText } from "../lib/status.js";
import { readingEvent } from "../lib/weekend.js";
import { redis, K, hasKey, deny, readBody, loadState, logEvent, devRecovery } from "../lib/store.js";

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!hasKey(req, "PHONE_KEY")) return deny(res);

  const body = readBody(req);
  const event = String(body.event || req.query.event || "").toLowerCase();
  if (event !== "open" && event !== "close") return res.status(400).json({ error: "event must be open or close" });
  const now = Date.now();

  const st = await loadState();
  const r = readingEvent(st.reading, { now, event });
  await redis().set(K.reading, r.state);
  await redis().set(K.phoneLast, now);
  await logEvent({ type: `read-${event}`, result: r.result, minutes: r.minutes });

  const d = decide(inputsFrom(st, { now, devRecovery: devRecovery(), reading: r.state }));
  if ((req.query.format || body.format) === "text") {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    return res.status(200).send(`Reading: ${r.result}.\n\n${afterText(d)}\n`);
  }
  return res.status(200).json({ event, result: r.result, minutes: r.minutes, weekend: d.weekend });
}
