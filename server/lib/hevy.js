// Fetches your workouts from Hevy (needs Hevy Pro). You send the API key once from
// your phone (api/pass, action=hevy-key). The scheduler calls this every 5 minutes. What counts is decided in lib/lifts.js.

import { MIN, DAY } from "./time.js";
import { applyEvents } from "./lifts.js";

const URL_EVENTS = "https://api.hevyapp.com/v1/workouts/events";
const LOOKBACK_DAYS = 14, MAX_PAGES = 10;
export const HEVY_ALARM_MINUTES = 60;   // report a failure once it has lasted this long

// state: { lifts, syncedAt, failingSince, error } → the new state. Never throws.
export async function syncHevy(prev, { now, key }) {
  const st = { lifts: [], syncedAt: null, ...prev };
  try {
    const events = [];
    const since = new Date(now - LOOKBACK_DAYS * DAY).toISOString();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await fetch(`${URL_EVENTS}?page=${page}&pageSize=10&since=${encodeURIComponent(since)}`,
        { headers: { "api-key": key, accept: "application/json" }, signal: AbortSignal.timeout(6000) });
      if (!r.ok) throw new Error(`Hevy answered ${r.status}`);
      const body = await r.json();
      if (!Array.isArray(body?.events)) throw new Error("Hevy's answer has no events");
      events.push(...body.events);
      if (page >= (Number(body.page_count) || 1)) break;
    }
    return { lifts: applyEvents(st.lifts, events, now), syncedAt: now, failingSince: null, error: null };
  } catch (e) {
    return { ...st, failingSince: st.failingSince ?? now, error: String(e?.message || e) };
  }
}

export const hevyAlarm = (st, now) => Boolean(st?.failingSince) && now - st.failingSince >= HEVY_ALARM_MINUTES * MIN;
