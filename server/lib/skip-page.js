// The page behind the link in your partner's email (/api/confirm?t=…), in
// Portuguese: approve or refuse a skip or a workout credit (lib/skips.js).
// GET shows it; only the buttons (POST) change anything, so an email scanner
// that opens the link can't approve.

import { skipStatus, findSkip, approveSkip, refuseSkip } from "./skips.js";
import { effectivePolicy, workoutEndsFor } from "./rules.js";
import { workoutsOf } from "./lifts.js";
import { cancelDayPass } from "./passes.js";
import { skipAnswered, TIPO_PT } from "./messages.js";
import { fmtPT } from "./time.js";
import { redis, K, loadState, logEvent, withLock, mailTo, partner, appUrl } from "./store.js";
import { page, form, esc } from "./page.js";

const STATUS_PT = {
  pending: "Aguardando sua resposta", approved: "Aprovado", ended: "Aprovado (já terminou)",
  refused: "Recusado", lapsed: "Expirado sem resposta",
};

export async function skipPage(req, res, input) {
  const token = String(input.t), now = Date.now(), who = partner();
  const show = (r, note = "") => {
    const status = skipStatus(r, now), w = r.kind === "workout";
    const facts = `<p>${w ? `O Randy diz que fez <b>${TIPO_PT[r.type]}</b> que não foi registrado, e pede para contar.`
      : "O Randy pede para liberar o Mac, sem cumprir as regras (menos o horário de dormir)."}</p>` +
      `<p>Motivo: <b>${esc(r.reason)}</b><br>Pedido: ${fmtPT(r.requestedAt, who.tz)}` +
      (r.until && status === "approved" ? `<br>Vale até: ${fmtPT(r.until, who.tz)}` : "") + `</p>`;
    const buttons = status === "pending"
      ? (w ? form(token, "approve", "Aprovar: contar o treino")
        : form(token, "approve-today", "Aprovar só hoje") + form(token, "approve-week", "Aprovar até domingo")) + form(token, "refuse", "Recusar", true)
      : status === "approved" ? `<p>Se você não aprovou isto, ou mudou de ideia, recuse. A recusa vale na hora e é definitiva.</p>` + form(token, "refuse", "Recusar", true) : "";
    return page(res, 200, STATUS_PT[status], (note ? `<p><b>${note}</b></p>` : "") + facts + buttons, "pt-BR");
  };

  if (req.method !== "POST") return show(findSkip((await loadState()).skips, token));

  const act = String(input.do || "");
  if (!["approve", "approve-today", "approve-week", "refuse"].includes(act)) return page(res, 400, "Nada foi feito", "Ação desconhecida.", "pt-BR");
  let out;
  try {
    out = await withLock(async () => {
      const st = await loadState();
      const r = act === "refuse" ? refuseSkip(st.skips, { now, token })
        : approveSkip(st.skips, { now, token, scope: act === "approve-week" ? "week" : "today" });
      if (r.error) return { ...r, request: findSkip(st.skips, token) };
      await redis().set(K.skips, r.skips);
      // An approved request makes a day pass in progress pointless: don't spend it.
      if (act !== "refuse") {
        const c = cancelDayPass(st.passes, { now, policy: effectivePolicy(st.policyState, now), workoutEnds: workoutEndsFor(workoutsOf(st), now) });
        if (c.passes) await redis().set(K.passes, c.passes);
      }
      await logEvent({ type: act === "refuse" ? "skip-refused" : "skip-approved", kind: r.request.kind, id: r.request.id, scope: r.request.scope, wasApproved: r.wasApproved });
      return r;
    });
  } catch { return page(res, 503, "Tente de novo", "O servidor está ocupado. Tente de novo em alguns segundos.", "pt-BR"); }
  if (out.error) return show(out.request, "Nada mudou: este pedido já foi respondido ou expirou.");
  await mailTo("both", skipAnswered(out.request, { approved: act !== "refuse", wasApproved: out.wasApproved, link: `${appUrl(req)}/api/confirm?t=${token}`, partner: who }));
  return show(out.request);
}
