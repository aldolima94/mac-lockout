// POST /api/weight — the Log Weight Shortcut sends the weight you just logged in Apple Health.
// Key: PHONE_KEY.  Body: { "kg": 95.2 }  (or ?kg=95.2). Kilograms, one decimal.
//   "at": when it was measured (ISO time, optional; default: now). Lets you send a reading late.
//   "force": 1 to store a reading more than 5 kg away from the last one (a typo check).
// Readings within a minute of each other are the same one (the later send wins).
// Fridays: the Mac stays locked until a weight from that day arrives. The first
// reading of a Friday is compared with last Friday's (lib/checks.js).
// Add ?format=text (or "format": "text" in the body) for a short plain answer.

import { decide, inputsFrom } from "../lib/rules.js";
import { readWeight, mergeWeights, weightCheck } from "../lib/checks.js";
import { spDayNumber, weekdayOf, fmtDay } from "../lib/time.js";
import { statusText } from "../lib/status.js";
import { redis, K, hasKey, deny, readBody, loadState, logEvent, devRecovery } from "../lib/store.js";

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!hasKey(req, "PHONE_KEY")) return deny(res);

  const body = readBody(req);
  const input = { ...req.query, ...body };
  const text = input.format === "text";
  const now = Date.now();

  const st = await loadState();
  const r = readWeight({ kg: input.kg, at: input.at, now, weights: st.weights, force: ["1", "true", true, 1].includes(input.force) });
  if (r.error) {
    await logEvent({ type: "weight-refused", kg: input.kg, at: input.at, error: r.error });
    if (text) { res.setHeader("Content-Type", "text/plain; charset=utf-8"); return res.status(400).send(`NO: ${r.error}\n`); }
    return res.status(400).json({ error: r.error });
  }
  const weights = mergeWeights(st.weights, r.reading, now);
  await redis().set(K.weights, weights);
  await redis().set(K.phoneLast, now);

  const day = spDayNumber(r.reading.at);
  const d = decide(inputsFrom(st, { now, devRecovery: devRecovery(), weights }));
  // A Friday reading: how it compares (does the weekend need a workout?).
  const friday = weekdayOf(day) === 5 ? weightCheck(weights, day, d.policy.weightGoalKg) : null;
  await logEvent({ type: "weight-post", kg: r.reading.kg, at: new Date(r.reading.at).toISOString(), friday });

  if (text) {
    const cmp = !friday ? "" : friday.friday !== r.reading.kg ? `\nThe first reading today (${friday.friday} kg) is the one that counts.`
      : friday.underGoal ? `\nAt or under ${friday.goalKg} kg: the weekend needs no cardio for your weight.`
      : friday.lost ? `\nDown from ${friday.lastFriday} kg last Friday: the weekend needs no cardio for your weight.`
      : friday.lastFriday !== null ? `\nNot below last Friday (${friday.lastFriday} kg): the weekend needs a cardio workout.`
      : `\nNo reading from last Friday to compare with: the weekend needs a cardio workout.`;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    return res.status(200).send(`Logged ${r.reading.kg} kg (${fmtDay(day)}).${cmp}\n\n${statusText(d)}\n`);
  }
  return res.status(200).json({ logged: { kg: r.reading.kg, at: new Date(r.reading.at).toISOString() }, friday, allowed: d.allowed, reason: d.reason });
}
