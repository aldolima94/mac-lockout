// Email texts. Yours are in English (New York time); your partner's are in
// Portuguese, in his time zone (PARTNER_TIMEZONE, default America/Sao_Paulo).
// Each function returns { subject, text }, or { me, partner } when both get one.

import { fmtNY, fmtPT, HOUR } from "./time.js";
import { CONFIRM_WINDOW_MIN, lapseAt } from "./passes.js";
import { PARTNER_REPEAT_HOURS } from "./escalation.js";
import { RULE, minDurationFor } from "./rules.js";
import { V4_FROM, WORKOUT } from "./checks.js";
import { V5_FROM } from "./week.js";
import { SOURCES_REQUIRED_FROM } from "./sources.js";
import { PROFILE } from "./health.js";

const hours = ms => Math.max(0, Math.floor(ms / HOUR));
const when = t => (t ? fmtNY(t) : "none on record");
const quando = (t, tz) => (t ? fmtPT(t, tz) : "nenhum registrado");
const viaEN = { workout: "a qualifying workout", day_pass: "a day pass", credit: "a workout your partner credited", skip: "a skip your partner approved" };
const viaPT = {
  workout: "fez um treino válido",
  day_pass: "usou um passe de 1 dia (ele tem poucos por mês)",
  credit: "teve um treino contado por você",
  skip: "teve uma liberação aprovada por você",
};
const MOTIVOS_PT = {
  nightly_lockout: "é horário noturno, quando o Mac fica bloqueado sem exceções",
  weekend_time_used: "ele já usou todo o tempo de Mac do fim de semana",
  not_brushed_today: "ele ainda não escovou os dentes hoje, e o Mac só desbloqueia depois disso",
  evening_brush_missing: "ele ainda não escovou os dentes pela segunda vez hoje, e depois das 20h o Mac só desbloqueia com isso",
  weight_not_logged: "é sexta-feira e ele ainda não registrou o peso",
  reading_short: "ele ainda não leu o combinado desta semana",
  workout_due: "ele ainda não treinou hoje",
  cardio_due: "ele ainda não fez o treino aeróbico de hoje",
  weekend_workout_due: "ele ainda não fez o treino que está devendo neste fim de semana",
  weekend_cardio_due: "ele ainda não fez o treino aeróbico do fim de semana",
};
const motivoPT = r => MOTIVOS_PT[r] || "ele está sem treino em dia";
const v4 = now => now >= V4_FROM;
const v5 = now => now >= V5_FROM;
const workoutEN = `a workout (${WORKOUT.minMinutes}+ min; cardio when it's due: ${WORKOUT.cardioElevatedMinutes}+ of them above ${RULE.elevatedBpm} bpm)`;
const sign = "\n\n— Mac Lockout (e-mail automático)";

// ── day passes (you only) ────────────────────────────────────────────────────

export const dayAsk = (p, base, policy, now = Date.now()) => ({
  subject: "Mac Lockout: are you sure you want a day pass?",
  text:
    `You asked for a day pass ${fmtNY(p.requestedAt)}.\nReason: ${p.reason}\n\n` +
    `Are you sure? Open this link to confirm (or cancel):\n${base}/api/confirm?t=${p.token}\n\n` +
    `The link works for ${CONFIRM_WINDOW_MIN / 60} hours (until ${fmtNY(lapseAt(p))}). ` +
    (v4(now)
      ? `The pass activates ${policy.dayPassActivateMinutes} minutes after you confirm and counts as one workout (cardio or lift, whichever you need). `
      : `The pass activates ${policy.dayPassActivateMinutes} minutes after you confirm and lasts ${policy.dayPassHours} h. `) +
    `If you don't confirm, nothing is spent. A workout before it activates cancels it.`,
});

export function notice(n) {
  const p = n.pass;
  switch (n.type) {
    case "day-active": return p.endsAt > p.activatesAt
      ? { subject: `Mac Lockout: day pass active until ${fmtNY(p.endsAt)}`,
          text: `Your day pass is active from ${fmtNY(p.activatesAt)} until ${fmtNY(p.endsAt)}. It covers the workout rule only; the nightly lockout still applies.\nAfter it ends you need a real workout before any other pass.` }
      : { subject: "Mac Lockout: day pass used: it counts as one workout",
          text: `Your day pass counted as one workout (cardio or lift, whichever you need) at ${fmtNY(p.activatesAt)}. It covers that workout only: brushing, the Friday weigh-in, reading and the nightly lockout still apply.\nYou need a real workout before any other pass.` };
    case "day-lapsed": return { subject: "Mac Lockout: day pass request lapsed (not spent)",
      text: `You didn't confirm the day pass you asked for ${fmtNY(p.requestedAt)}, so it was never used and isn't spent.` };
    case "day-cancelled-workout": return { subject: "Mac Lockout: workout received, day pass cancelled (not spent)",
      text: `A workout arrived before your day pass activated, so the pass was cancelled. It isn't spent.` };
    default: return { subject: `Mac Lockout: ${n.type}`, text: JSON.stringify(n) };
  }
}

// ── escalation ───────────────────────────────────────────────────────────────

export const warning = ({ now, since, partnerAt, partnerName, dayLeft, passNeedsWorkoutAfter }) => ({
  subject: "Mac Lockout: you're out of workout compliance",
  text:
    (v4(now)
      ? `A workout was due ${when(since)} and you haven't done one since. Do ${v5(now) ? `a workout (${WORKOUT.minMinutes}+ min)` : workoutEN}`
      : `Your workout compliance ran out ${when(since)}. The Mac stays locked until you do a qualifying workout ` +
        `(≥${minDurationFor(now)} min with ≥${RULE.minElevatedMin} min above ${RULE.elevatedBpm} bpm)`) +
    (passNeedsWorkoutAfter ? ` (no pass is possible until you've worked out: your last pass started ${fmtNY(passNeedsWorkoutAfter)}).\n\n` : ` or a day pass activates.\n\n`) +
    `If nothing changes, ${partnerName} gets an email ${fmtNY(partnerAt)}, and every ${PARTNER_REPEAT_HOURS} h after that until you're back in compliance.\n` +
    `Day passes left this month: ${dayLeft}. Requesting one holds the emails while it's pending (once per stretch); it doesn't reset the clock.`,
});

export const partnerAlert = ({ since, now, partner, lastWorkout, windowHours }) => ({
  me: {
    subject: `Mac Lockout: ${partner.name} has been told you're out of compliance`,
    text: `You've been out of workout compliance since ${when(since)} (${hours(now - since)} h). ${partner.name} was emailed just now, ` +
      `and will be again every ${PARTNER_REPEAT_HOURS} h until you're back in compliance.\nLast qualifying workout: ${when(lastWorkout)}.`,
  },
  partner: {
    subject: "Randy está sem treinar",
    text:
      `Oi ${partner.name},\n\n` +
      (v5(now)
        ? `Este é um aviso automático do compromisso que o Randy fez com você: treinar todo dia útil até as 11h, e repor no fim de semana se faltar treino na semana ou se não tiver perdido peso.\n\n`
        : v4(now)
        ? `Este é um aviso automático do compromisso que o Randy fez com você: treinar todo dia útil (segunda a sexta), e no fim de semana se não tiver perdido peso.\n\n`
        : `Este é um aviso automático do compromisso que o Randy fez com você: treinar pelo menos a cada ${windowHours} horas.\n\n`) +
      `Ele está sem treino em dia desde ${quando(since, partner.tz)} (há ${hours(now - since)} horas).\n` +
      `Último treino válido: ${quando(lastWorkout, partner.tz)}.\n\n` +
      `O que fazer: mande uma mensagem para ele e cobre. Você não precisa fazer nada técnico.\n\n` +
      `Você vai receber este aviso de novo a cada ${PARTNER_REPEAT_HOURS} horas enquanto ele não voltar a treinar, ` +
      `e um e-mail avisando quando ele voltar.` + sign,
  },
});

export const backOnTrack = ({ since, now, via, partner }) => ({
  me: {
    subject: `Mac Lockout: back in compliance (${partner.name} has been told)`,
    text: `You're back in compliance through ${viaEN[via] || via}, after ${hours(now - since)} h out. ${partner.name} has been told.`,
  },
  partner: {
    subject: "O Randy voltou a cumprir o combinado",
    text: `Oi ${partner.name},\n\nBoa notícia: o Randy ${viaPT[via] || "voltou a cumprir o combinado"}. ` +
      `Ele ficou ${hours(now - since)} horas sem treino em dia.\n\nObrigado por cobrar! Não haverá mais avisos até a próxima vez.` + sign,
  },
});

export const inUse = ({ reason, minutes, since, mode, lastWorkout, partner }) => ({
  me: {
    subject: `Mac Lockout: MacBook in use while denied (${reason})`,
    text: `Your MacBook has reported someone logged in for ${minutes} minutes while access is denied.\n\n` +
      `Reason: ${reason}\nSince: ${fmtNY(since)}\nMac mode: ${mode}` +
      (mode === "enforce" ? " — the logout isn't working." : " — the daemon is in dry-run mode, so it isn't logging you out.") +
      `\nLast satisfactory workout: ${when(lastWorkout)}\n`,
  },
  partner: {
    subject: "Randy está usando o Mac quando deveria estar bloqueado",
    text: `Oi ${partner.name},\n\nO Mac do Randy está sendo usado há ${minutes} minutos num momento em que deveria estar bloqueado ` +
      `(${motivoPT(reason)}), desde ${fmtPT(since, partner.tz)}.\n\n` +
      `Isso pode significar que o bloqueio foi desligado ou contornado. Vale perguntar a ele o que aconteceu.` + sign,
  },
});

// ── skips and credits (lib/skips.js) ─────────────────────────────────────────

export const TIPO_PT = { cardio: "um treino aeróbico", lift: "um treino de musculação", any: "um treino" };
const TYPE_EN = { cardio: "cardio workout", lift: "lift", any: "workout" };

export const skipRequest = (r, link, partner) => ({
  subject: r.kind === "skip" ? "O Randy pede uma liberação do Mac" : "O Randy pede para contar um treino",
  text: `Oi ${partner.name},\n\n` +
    (r.kind === "skip"
      ? `O Randy pede para usar o Mac sem cumprir as regras de hoje (o horário de dormir continua valendo).`
      : `O Randy diz que fez ${TIPO_PT[r.type]} que não foi registrado, e pede para contar.`) +
    `\n\nMotivo dele: ${r.reason}\n\nAbra este link para aprovar ou recusar:\n${link}\n\n` +
    `Sem resposta em 24 horas, o pedido expira e nada muda.` + sign,
});

export function skipAnswered(r, { approved, wasApproved, link, partner }) {
  const skip = r.kind === "skip", what = skip ? "skip" : TYPE_EN[r.type];
  return {
    me: approved
      ? { subject: `Mac Lockout: ${skip ? `skip approved until ${fmtNY(r.until)}` : `your ${what} was credited`}`,
          text: `${partner.name} approved it. ${skip ? "Everything but the nightly lockout is off until then." : "It counts as one workout."}\nReason you gave: ${r.reason}\n\n${partner.name} can still refuse it, and that's final.` }
      : { subject: `Mac Lockout: ${partner.name} refused your ${skip ? "skip" : "workout credit"}`,
          text: `${wasApproved ? "It had been approved; the refusal ends it now." : "Nothing changes: the rules apply."}\nReason you gave: ${r.reason}` },
    partner: approved
      ? { subject: skip ? "Liberação do Mac aprovada" : "Treino do Randy contado",
          text: `Oi ${partner.name},\n\n${skip ? `A liberação do Mac do Randy foi aprovada e vale até ${fmtPT(r.until, partner.tz)}.` : `${TIPO_PT[r.type][0].toUpperCase()}${TIPO_PT[r.type].slice(1)} do Randy foi contado.`}\n` +
            `Motivo dele: ${r.reason}\n\nNão foi você, ou mudou de ideia? Recuse aqui, e a recusa vale na hora:\n${link}` + sign }
      : { subject: "Pedido do Randy recusado",
          text: `Oi ${partner.name},\n\n${wasApproved ? "A aprovação foi cancelada" : "O pedido foi recusado"}. As regras continuam valendo para o Randy. Você não precisa fazer mais nada.` + sign },
  };
}

// ── data that didn't come from the Watch or the toothbrush (lib/sources.js) ──

export function flagged(f, partner) {
  const heart = f.kind === "heart", from = f.source || "unknown";
  return {
    me: {
      subject: `Mac Lockout: ${heart ? "a workout" : "a brush"} that didn't count (${partner.name} has been told)`,
      text: `${heart ? `${f.count} heart-rate readings` : "A toothbrushing session"} from ${fmtNY(f.start)} came from "${from}", not from ${heart ? "your Apple Watch" : "Oral-B"}, so ${heart ? "they don't" : "it doesn't"} count.\n\n` +
        `If ${heart ? "a real workout" : "a real brush"} didn't register, ${heart ? 'ask for a credit instead ("my workout didn\'t register")' : "keep the Oral-B app open for 2 minutes while you brush"}.`,
    },
    partner: {
      subject: heart ? "Randy: um treino que não veio do relógio" : "Randy: uma escovação que não veio da escova",
      text: `Oi ${partner.name},\n\n` +
        (heart ? `O Mac Lockout recebeu batimentos de ${quando(f.start, partner.tz)} que pareciam um treino, mas não vieram do Apple Watch do Randy (origem: "${from}").`
          : `O Mac Lockout recebeu uma escovação de ${quando(f.start, partner.tz)} que não veio da escova do Randy (origem: "${from}").`) +
        ` ${heart ? "Eles não contaram" : "Ela não contou"}.\n\nPode ter sido digitado à mão. Ele pediu para você ser avisado nesses casos. Vale perguntar a ele.` + sign,
    },
  };
}

export const manyBackups = (w, partner) => ({
  me: {
    subject: `Mac Lockout: ${w.count} brushes this week without an Oral-B session (${partner.name} has been told)`,
    text: `In the week of ${w.week}, ${w.count} brushes counted only because the Oral-B app was open. The sessions themselves never reached Apple Health.`,
  },
  partner: {
    subject: "Randy: escovações sem registro da escova",
    text: `Oi ${partner.name},\n\nNa semana de ${w.week.split("-").reverse().join("/")}, ${w.count} escovações do Randy contaram só porque o aplicativo da escova estava aberto; a escova não registrou nada. ` +
      `Pode ser uma falha de sincronização, ou ele pode não ter escovado. Vale perguntar.` + sign,
  },
});

// ── is your data getting through? (lib/health.js) ────────────────────────────

// To you only. w: from dataWarnings(); st: loadState().
export function dataProblem(w, st, now) {
  if (w.kind === "hevy-down") return {
    subject: "Mac Lockout: Hevy isn't answering, so new lifts don't count yet",
    text: `The server hasn't been able to read your Hevy workouts since ${fmtNY(st.hevy.failingSince)}.\nError: ${st.hevy.error}\nLast time it worked: ${when(st.hevy.syncedAt)}.\n\n` +
      `It keeps trying every 5 minutes, and lifts you log in the meantime count once it works again. ` +
      `If the error is 401 or 403, send your Hevy key again (README, step 4e). If a lift locks you out before then, ask for a workout credit.`,
  };
  const heart = w.what === "heart", name = heart ? "Report Workout" : "Brushing", since = st.sources?.[w.what];
  const counts = now < SOURCES_REQUIRED_FROM && !since;
  return {
    subject: `Mac Lockout: the ${name} Shortcut ${counts ? "needs a change before Mon Jan 4" : "sends data that doesn't count"}`,
    text: `The ${name} Shortcut sends your ${heart ? "heart rate" : "brushing"} without saying which device recorded it. ` +
      (counts ? `That still counts today, but it stops counting on Mon Jan 4, 2027.` : `Data like that doesn't count.`) +
      `\n\nAdd the source to the Shortcut: README, step ${heart ? "3" : "4b"}. Then run it once: "Your data" in your status shows ${heart ? "the Watch" : "Oral-B"} with a time once it works.`,
  };
}

export const profileBehind = (s, partner) => ({
  me: {
    subject: `Mac Lockout: the Chrome profile isn't ${s.state === "missing" ? "installed" : "up to date"} (${partner.name} has been told)`,
    text: `${s.state === "missing" ? "The Mac Lockout Chrome profile isn't installed" : "The block list changed, and Chrome still has the old one"}. The Mac has been asking since ${fmtNY(s.since)}.\n\n` +
      `Open /Users/Shared/Mac Lockout Chrome.mobileconfig, then approve it in System Settings > General > Device Management. ${partner.name} hears about it again every ${PROFILE.repeatHours / 24} days until then.`,
  },
  partner: {
    subject: "Randy: falta aprovar os bloqueios de sites no Mac",
    text: `Oi ${partner.name},\n\n` +
      (s.state === "missing" ? `O perfil que mantém os sites bloqueados no Chrome do Randy não está instalado no Mac dele`
        : `A lista de sites bloqueados do Randy mudou, mas ele ainda não aprovou a nova versão no Mac, então os sites novos ainda abrem no Chrome`) +
      `. O Mac está pedindo isso desde ${quando(s.since, partner.tz)}.\n\nÉ só ele aprovar o perfil nos Ajustes do Sistema. Vale cobrar. Você recebe este aviso de novo a cada ${PROFILE.repeatHours / 24} dias enquanto isso não for feito.` + sign,
  },
});

export const testEmail = partner => ({
  me: { subject: "Mac Lockout: test email", text: "If you're reading this, Mac Lockout can email you." },
  partner: {
    subject: "Teste: avisos do Mac Lockout do Randy",
    text: `Oi ${partner.name},\n\nEste é só um teste. A partir de agora você pode receber avisos automáticos ` +
      `quando o Randy ficar sem treinar ou burlar o bloqueio do computador dele. Não precisa responder.` + sign,
  },
});
