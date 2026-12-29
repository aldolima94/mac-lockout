// POST /api/workout — the iPhone Shortcut sends recent heart-rate readings here.
// Key: PHONE_KEY.  Body: { "samples_csv": "2026-09-30T18:44:05-03:00,103,Randy's Apple Watch\n..." }
//   (one reading per line: time,bpm,source)  or  { "samples": [{ t, bpm, source }] }
//   "kind": "Run" (optional) names your latest cardio, for the workout history. It can come
//   alone, after the readings: { "kind": "Run" }. It changes nothing about what counts.
// Only readings from the Watch count (lib/sources.js). If others would have made a
// workout, you and your partner get an email.

import { detectSessions, mergeSessions, decide, inputsFrom } from "../lib/rules.js";
import { isWorkout } from "../lib/checks.js";
import { nameLatest } from "../lib/history.js";
import { sift, isWatch, countSources, newFlags, norm } from "../lib/sources.js";
import { noteSource } from "../lib/health.js";
import { flagged } from "../lib/messages.js";
import { redis, K, hasKey, deny, readBody, loadState, logEvent, mailTo, partner, devRecovery } from "../lib/store.js";

function parseCsv(text) {
  return String(text).split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(line => {
    const [t, bpm, ...rest] = line.split(",");
    if (/^\d+$/.test(rest[0]?.trim() ?? "")) rest.shift();   // a decimal comma: 103,5
    return { t: t.trim(), bpm: parseFloat(bpm), source: rest.join(",").trim() };
  });
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!hasKey(req, "PHONE_KEY")) return deny(res);

  const body = readBody(req);
  const samples = (body.samples || (body.samples_csv ? parseCsv(body.samples_csv) : [])).map(s => ({ ...s, at: Date.parse(s.t) }));
  const now = Date.now();

  const st = await loadState();
  if (body.kind && !samples.length) {
    const r = nameLatest(st.sessions, body.kind, now);
    if (r.named) await redis().set(K.sessions, r.sessions);
    await logEvent({ type: "workout-kind", kind: r.kind, workout: r.named });
    return res.status(200).json(r.named ? { named: r.named, kind: r.kind } : { error: "no cardio in the last 24 hours to name" });
  }
  const before = decide(inputsFrom(st, { now, devRecovery: devRecovery() }));

  const prevSince = st.sources?.heart ?? null;
  const { kept, refused, unsourced, since } = sift(samples, { ok: isWatch, now, since: prevSince });
  if (since !== prevSince) await redis().set(K.sources, { ...st.sources, heart: since });

  st.heartNote = noteSource(st.heartNote, samples, kept, now);
  if (samples.length) await redis().set(K.heartNote, st.heartNote);

  const found = detectSessions(kept);
  let sessions = mergeSessions(st.sessions, found, now);
  if (body.kind) sessions = nameLatest(sessions, body.kind, now).sessions;
  await redis().set(K.sessions, sessions);
  await redis().set(K.phoneLast, now);

  // Readings from elsewhere that would have been a workout. Only those after the
  // first post that named its sources: older ones came before this rule.
  const fakes = prevSince === null ? [] : detectSessions(refused.filter(x => x.at >= prevSince)).filter(isWorkout)
    .map(s => ({ kind: "heart", start: Date.parse(s.start), end: Date.parse(s.end), count: s.readings,
      source: refused.find(x => x.at >= Date.parse(s.start))?.source ?? "" }));
  const { flags, fresh } = newFlags(st.flags, fakes, now);
  if (fresh.length) {
    await redis().set(K.flags, flags);
    for (const f of fresh) {
      await logEvent({ type: "flagged", ...f });
      await mailTo("both", flagged(f, partner()));
    }
  }

  const after = decide(inputsFrom({ ...st, sessions }, { now, devRecovery: devRecovery() }));
  const slim = found.map(({ perMin, ...s }) => s);
  await logEvent({
    type: "workout-post", samples: samples.length, sources: countSources(samples), sessionsFound: slim,
    compliantBefore: before.compliance.compliant, compliantAfter: after.compliance.compliant,
    compliantUntil: after.compliance.until, via: after.compliance.via,
  });

  const ignored = refused.length + unsourced.length;
  return res.status(200).json({
    samplesReceived: samples.length,
    ...(ignored && { ignored, why: refused.length ? `not from the Watch: ${Object.keys(countSources(refused)).join(", ")}` : "no source: update the Report Workout Shortcut" }),
    ...(kept.some(x => !norm(x.source)) && { warning: "no source: from Mon Jan 4 these stop counting. Update the Report Workout Shortcut (README, step 3)" }),
    sessionsFound: slim,
    allowed: after.allowed,
    reason: after.reason,
    compliance: after.compliance,
    workout: after.workout,
    dayPass: after.passes.day.current?.status ?? "none",
  });
}
