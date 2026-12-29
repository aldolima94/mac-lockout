// POST /api/brush — toothbrushing, from the iPhone. Key: PHONE_KEY. Two kinds of post:
//
//   { "brushes_csv": "2026-10-19T07:58:02-03:00,2026-10-19T08:00:05-03:00,Oral-B\n..." }
//       the Brushing Shortcut: recent sessions from Apple Health (one per line:
//       start,end,source), or { "brushes": [{ start, end, source }] }. Only Oral-B's
//       count; ones typed into Health don't, and your partner is told.
//   { "event": "open" } / { "event": "close" }
//       the Oral-B app opened or closed: the backup (lib/brushing.js).
//
// Re-sending the same days is fine: sessions starting within a minute of each other are the same one.
// Add ?format=text (or "format": "text" in the body) for a short plain answer with your status.

import { decide, inputsFrom } from "../lib/rules.js";
import { mergeBrushes, brushAppEvent, BRUSH } from "../lib/brushing.js";
import { sift, isOralB, countSources, newFlags, norm } from "../lib/sources.js";
import { noteSource } from "../lib/health.js";
import { flagged } from "../lib/messages.js";
import { afterText } from "../lib/status.js";
import { redis, K, hasKey, deny, readBody, loadState, logEvent, mailTo, partner, devRecovery } from "../lib/store.js";

function parseCsv(text) {
  return String(text).split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(line => {
    const [start, end, ...source] = line.split(",").map(x => x.trim());
    return { start, end, source: source.join(",") };
  });
}
const longEnough = b => Date.parse(b.end) - Date.parse(b.start) >= BRUSH.minMinutes * 60_000;

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!hasKey(req, "PHONE_KEY")) return deny(res);

  const body = readBody(req);
  const now = Date.now();
  const text = (req.query.format || body.format) === "text";
  const send = (msg, json) => {
    if (!text) return res.status(200).json(json);
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    return res.status(200).send(msg);
  };
  const st = await loadState();
  const answer = brushes => decide(inputsFrom(st, { now, devRecovery: devRecovery(), brushes }));

  // The Oral-B app opened or closed.
  const event = String(body.event || req.query.event || "").toLowerCase();
  if (event) {
    if (event !== "open" && event !== "close") return res.status(400).json({ error: "event must be open or close" });
    const r = brushAppEvent(st.brushApp?.open ?? null, { now, event });
    await redis().set(K.brushApp, { open: r.open });
    await redis().set(K.phoneLast, now);
    const brushes = r.brush ? mergeBrushes(st.brushes, [r.brush], now) : st.brushes;
    if (r.brush) await redis().set(K.brushes, brushes);
    await logEvent({ type: `brush-app-${event}`, result: r.result });
    return send(`${r.result}.\n`, { event, result: r.result, allowed: answer(brushes).allowed });
  }

  const found = (body.brushes || (body.brushes_csv ? parseCsv(body.brushes_csv) : [])).map(b => ({ ...b, at: Date.parse(b.start) }));
  const prevSince = st.sources?.brush ?? null;
  const { kept, refused, unsourced, since } = sift(found, { ok: isOralB, now, since: prevSince });
  if (since !== prevSince) await redis().set(K.sources, { ...st.sources, brush: since });

  st.brushNote = noteSource(st.brushNote, found, kept, now);
  if (found.length) await redis().set(K.brushNote, st.brushNote);

  const brushes = mergeBrushes(st.brushes, kept.map(({ start, end }) => ({ start, end })), now);
  await redis().set(K.brushes, brushes);
  await redis().set(K.phoneLast, now);

  // Typed in by hand (after the first post that named its sources), and long enough to have counted.
  const fakes = prevSince === null ? [] : refused.filter(b => b.at >= prevSince && longEnough(b))
    .map(b => ({ kind: "brush", start: b.at, end: Date.parse(b.end), source: b.source }));
  const { flags, fresh } = newFlags(st.flags, fakes, now);
  if (fresh.length) {
    await redis().set(K.flags, flags);
    for (const f of fresh) {
      await logEvent({ type: "flagged", ...f });
      await mailTo("both", flagged(f, partner()));
    }
  }

  const d = answer(brushes);
  const counted = kept.filter(longEnough).length;
  await logEvent({ type: "brush-post", received: found.length, sources: countSources(found), longEnough: counted, weekendTotalMin: d.weekend.totalMin });

  const ignored = [
    refused.length && `${refused.length} ignored: not from Oral-B (${Object.keys(countSources(refused)).join(", ")}).`,
    kept.some(b => !norm(b.source)) && "No source sent: from Mon Jan 4 these stop counting. Update the Brushing Shortcut (README, step 4b).",
    unsourced.length && `${unsourced.length} ignored: no source. Update the Brushing Shortcut.`,
  ].filter(Boolean);
  return send(
    [`Got ${found.length} brushing session${found.length === 1 ? "" : "s"} (${counted} of ${BRUSH.minMinutes}+ min).`, ...ignored].join("\n") + `\n\n${afterText(d)}\n`,
    { received: found.length, longEnough: counted, ignored: refused.length + unsourced.length, stored: brushes.length, weekend: d.weekend });
}
