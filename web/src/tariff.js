// Tarif de l'utilisateur (option base ou heures creuses / heures pleines) et valorisation de la
// consommation à ce tarif, en plus de la valorisation au prix spot.
//
// Tarif : { kind: 'base' | 'hchp', base, hp, hc } en €/kWh TTC, et ranges : plages d'heures creuses
// [[début, fin], …] en minutes depuis minuit (heure murale), une plage peut passer minuit (22 h – 6 h).
// Les mêmes plages s'appliquent tous les jours. Au-delà (plusieurs prix, saisons, couleurs, prix spot), un tarif
// { kind: 'rules', … } est décrit et calculé dans tariff-rules.js ; les fonctions ci-dessous acceptent les trois.
//
// Conventions (cf. data.js) : mesures horodatées en FIN d'intervalle (heure murale stockée en UTC).
// Une mesure à cheval sur une limite HC / HP est valorisée au prorata des minutes de chaque plage.

import { stepMinutes } from './data.js';
import { attachRules, normalizeRules, sumByRule } from './tariff-rules.js';

export const DEFAULT_RANGES = '22:00-06:00';

/** "22:00-06:00 ; 12h30-14h30" -> [[1320, 360], [750, 870]] ; null si une plage est illisible. */
export function parseRanges(text) {
  const parts = String(text ?? '').split(/[;,/\n]|\bet\b/).map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  const time = (s) => {
    const m = /^(\d{1,2})(?:\s*[:hH]\s*(\d{2})?)?$/.exec(s.trim());
    if (!m) return null;
    const h = Number(m[1]); const min = Number(m[2] ?? 0);
    if (h > 24 || min > 59 || (h === 24 && min)) return null;
    return h * 60 + min;
  };
  const out = [];
  for (const p of parts) {
    const m = /^(.+?)\s*(?:-|–|à|a)\s*(.+)$/.exec(p);
    if (!m) return null;
    const a = time(m[1]); const b = time(m[2]);
    if (a == null || b == null || a % 1440 === b % 1440) return null;
    out.push([a % 1440, b % 1440]);
  }
  return out;
}

const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
/** [[1320, 360]] -> "22:00-06:00" */
export const formatRanges = (ranges) => ranges.map(([a, b]) => `${hhmm(a)}-${hhmm(b)}`).join(' ; ');

/** Masque des 1 440 minutes de la journée : 1 en heures creuses. */
function hcMask(ranges) {
  const day = new Uint8Array(1440);
  for (const [a, b] of ranges) for (let m = a; m !== b; m = (m + 1) % 1440) day[m] = 1;
  return day;
}

/** Minutes d'heures creuses par jour. */
export const hcMinutesPerDay = (ranges) => hcMask(ranges).reduce((s, x) => s + x, 0);

/** Heures creuses de la journée, plages fusionnées et coupées à minuit : [[0, 360], [1320, 1440]]. */
export function hcSegments(ranges) {
  const day = hcMask(ranges); const out = [];
  for (let m = 0; m < 1440; m++) {
    if (!day[m]) continue;
    if (m && day[m - 1]) out.at(-1)[1] = m + 1; else out.push([m, m + 1]);
  }
  return out;
}

/**
 * Tarif complet et cohérent à partir des champs saisis, ou null s'il manque un prix ou une plage.
 * Entrée : { kind, base, hp, hc, ranges (texte) } ; prix en €/kWh (nombres > 0) ; ou un tarif à règles.
 */
export function normalizeTariff(raw) {
  if (!raw) return null;
  if (raw.kind === 'rules') return normalizeRules(raw);
  const ok = (v) => Number.isFinite(v) && v > 0;
  if (raw.kind === 'hchp') {
    const ranges = parseRanges(raw.ranges);
    if (!ok(raw.hp) || !ok(raw.hc) || !ranges) return null;
    return { kind: 'hchp', hp: raw.hp, hc: raw.hc, ranges };
  }
  return ok(raw.base) ? { kind: 'base', base: raw.base, ranges: [] } : null;
}

/**
 * Ajoute à chaque mesure son prix au tarif `tp` (€/kWh) et sa part en heures creuses `hc` (0 à 1).
 */
export function attachTariff(points, tariff) {
  if (!tariff) return points.map((pt) => ({ ...pt, tp: null, hc: 0 }));
  if (tariff.kind === 'rules') return attachRules(points, tariff);
  if (tariff.kind === 'base') return points.map((pt) => ({ ...pt, tp: tariff.base, hc: 0 }));
  const step = stepMinutes(points);
  const mask = hcMask(tariff.ranges);
  return points.map((pt) => {
    const end = pt.t.getUTCHours() * 60 + pt.t.getUTCMinutes();
    let n = 0;
    for (let k = 1; k <= step; k++) n += mask[(end - k + 1440 * 2) % 1440];
    const hc = n / step;
    return { ...pt, tp: hc * tariff.hc + (1 - hc) * tariff.hp, hc };
  });
}

/**
 * Valorisation au tarif des mesures valorisées (tp connu) ; avec `p` (prix spot), ton prix capté
 * au prix spot en heures creuses et en heures pleines.
 */
export function summarizeTariff(points, tariff) {
  if (!tariff) return null;
  const step = stepMinutes(points);
  let kwh = 0; let cost = 0; let hcKWh = 0; let hcCost = 0;
  let hcSpot = 0; let hcSpotKWh = 0; let hpSpot = 0; let hpSpotKWh = 0;
  for (const pt of points) {
    if (pt.tp == null) continue;
    const e = (pt.v * step) / 60 / 1000; // kWh
    const eh = e * pt.hc;
    kwh += e; cost += e * pt.tp; hcKWh += eh;
    if (tariff.kind === 'hchp') hcCost += eh * tariff.hc;
    if (pt.p != null) { hcSpot += eh * pt.p; hcSpotKWh += eh; hpSpot += (e - eh) * pt.p; hpSpotKWh += e - eh; }
  }
  if (kwh <= 0) return null;
  return {
    kind: tariff.kind,
    energyKWh: kwh,
    cost,
    avgPrice: cost / kwh, // €/kWh
    hcKWh,
    hpKWh: kwh - hcKWh,
    hcShare: hcKWh / kwh,
    hcCost,
    hpCost: cost - hcCost,
    capturedHc: hcSpotKWh > 0 ? hcSpot / hcSpotKWh : null, // €/MWh
    capturedHp: hpSpotKWh > 0 ? hpSpot / hpSpotKWh : null,
    ...(tariff.kind === 'rules' ? { byRule: sumByRule(points, tariff) } : {}),
  };
}
