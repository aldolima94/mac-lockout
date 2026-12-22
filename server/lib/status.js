// The plain-text status the phone's Shortcuts show (/api/pass, /api/weight).
// Pure: takes decide()'s answer.

import { fmtNY, fmtSP, fmtHM } from "./time.js";
import { weekendText } from "./weekend.js";
import { WORKOUT } from "./checks.js";

const at = iso => fmtSP(Date.parse(iso));
const kind = p => ({ day_pass: "day pass", skip: "skip", credit: "credited by your partner" })[p.via] || (p.lift ? "lift" : p.cardio ? "cardio" : "workout");

export function checksLines(c) {
  const out = [];
  if (c.open) {
    out.push(`Workout: LOCKED since ${at(c.open.since)}: ${c.open.needsCardio ? "a cardio workout" : "a workout"} is due ` +
      `(pay it by ${at(c.open.payableUntil)}, or it's dropped)`);
  }
  if (c.today) {
    const t = c.today;
    out.push(t.paid
      ? `Today's workout: done ${at(t.paid.at)} (${kind(t.paid)})`
      : `Today's workout: NOT yet: ${t.needsCardio ? `cardio (${WORKOUT.minMinutes}+ min, ${WORKOUT.cardioElevatedMinutes}+ above 120 bpm)` : `any workout (${WORKOUT.minMinutes}+ min)`} by ${at(t.checkAt)}`);
  }
  if (c.weekend) {
    const w = c.weekend, wt = w.weight;
    const why = wt.friday === null ? "no Friday weight"
      : wt.underGoal ? `${wt.friday} kg, at or under ${wt.goalKg}`
      : wt.lost ? `${wt.friday} kg, down from ${wt.lastFriday}`
      : `${wt.friday} kg${wt.lastFriday !== null ? ` vs ${wt.lastFriday} last Friday` : ""}`;
    out.push(wt.exempt ? `Weekend workout: not needed (${why})`
      : w.done ? `Weekend workout: done ${at(w.done.at)} (${kind({ ...w.done, cardio: true })})`
      : `Weekend workout: NOT yet: a cardio workout (${why})`);
  }
  if (c.weighIn.needed) out.push(c.weighIn.kg !== null ? `Weigh-in today: ${c.weighIn.kg} kg` : `Weigh-in today: NOT yet: the Mac stays locked until today's weight reaches the server`);
  if (c.readingGate) {
    out.push(c.readingGate.met ? `Reading this week: ${fmtHM(c.readingGate.minutes)} (the weekend gate's ${fmtHM(c.readingGate.needed)}: done)`
      : `Reading this week: ${fmtHM(c.readingGate.minutes)} of ${fmtHM(c.readingGate.needed)}: the Mac stays locked until you've read ${fmtHM(c.readingGate.needed)} since Monday`);
  }
  const e = c.evening;
  out.push(e.met ? `Brushing today: ${e.count} of ${e.needed}${e.checked ? "" : " by 20:00"}`
    : `Brushing today: ${e.count} of ${e.needed}: LOCKED until you brush again (run the Brushing Shortcut)`);
  return out;
}

export function statusText(d) {
  const c = d.compliance, day = d.passes.day;
  const out = [];
  const s = d.skip;
  if (s?.active) out.push(`SKIP approved until ${fmtSP(Date.parse(s.active.until))}: only the nightly lockout applies`);
  for (const p of s?.pending || []) out.push(`Waiting for your partner: ${p.kind === "skip" ? "a skip" : `a workout to count (${p.type})`}, asked ${at(p.requestedAt)}`);
  if (d.checks) out.push(...checksLines(d.checks));
  else out.push(c.compliant
    ? `Workout rule: OK until ${fmtNY(Date.parse(c.until))} (${c.via.replace("_", " ")})`
    : `Workout rule: NOT compliant${c.until ? ` since ${fmtNY(Date.parse(c.until))}` : ""}`);
  const b = d.brushing;
  if (b) out.push(!b.active
    ? `Morning brush: the Mac waits for a brush every day from ${fmtNY(Date.parse(b.from))}`
    : b.brushed ? `Morning brush: done (${fmtNY(Date.parse(b.firstBrushToday))})`
    : `Morning brush: NOT yet: the Mac stays locked until a brush reaches the server (run the Brushing Shortcut)`);
  const cur = day.current;
  const curText = !cur ? "" :
    cur.status === "requested" ? ` — requested; "are you sure?" email ${fmtNY(cur.askAt)}, lapses ${fmtNY(cur.lapsesAt)}` :
    cur.status === "confirmed" ? ` — confirmed; activates ${fmtNY(cur.activatesAt)}` :
    ` — ACTIVE until ${fmtNY(cur.endsAt)}`;
  out.push(`Day passes: ${day.leftThisMonth} of ${day.perMonth} left this month${curText}`);
  if (d.passes.nextPassNeedsWorkoutAfter) out.push(`Next pass needs a workout after ${fmtNY(d.passes.nextPassNeedsWorkoutAfter)}`);
  out.push(weekendText(d.weekend));
  if (d.nightly.active) out.push(`Nightly lockout is on now (${d.nightly.window}) — passes never cover it`);
  return out.join("\n");
}
