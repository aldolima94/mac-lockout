// GET /api/events — what happened, newest first (decisions, workouts, overrides, emails). Key: USER_KEY or ADMIN_KEY.
// ?n=100 for more (max 300).
// ?view=history: your workouts and body weight instead, for the Google Sheet (sheet/workout-history.gs).

import { redis, K, hasKey, deny, loadState } from "../lib/store.js";
import { historyOf } from "../lib/history.js";

export default async function handler(req, res) {
  if (!hasKey(req, "USER_KEY", "ADMIN_KEY")) return deny(res);
  res.setHeader("Cache-Control", "no-store");
  if (req.query.view === "history") return res.status(200).json(historyOf(await loadState()));
  const n = Math.min(300, Math.max(1, Number(req.query.n) || 50));
  const raw = await redis().lrange(K.events, 0, n - 1);
  return res.status(200).json({ events: raw.map(e => (typeof e === "string" ? JSON.parse(e) : e)) });
}
