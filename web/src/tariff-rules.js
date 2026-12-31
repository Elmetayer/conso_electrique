// Tarif à règles : autant de prix que nécessaire, selon le mois, le jour, l'heure, la couleur du jour ou le prix spot.
//
// {
//   kind: 'rules',
//   name: 'Mon tarif à 3 prix',          // facultatif
//   subscription: 15.2,                  // facultatif, abonnement en €/mois TTC (hors du calcul par kWh)
//   dayStart: 0,                         // début de la journée tarifaire, en minutes (Tempo : 360, soit 6 h)
//   calendar: { default: 'bleu', days: { '2026-01-05': 'rouge' } },  // facultatif, couleur de chaque journée tarifaire
//   rules: [{ label: 'Heures creuses', when: { … }, price }],        // la première règle qui convient donne le prix
//   price, label,                        // le reste du temps
// }
//
// Prix (€/kWh TTC) : un nombre, ou { spot: a, add: b, min, max } = a × prix spot + b, borné par min et max (facultatifs).
//
// Conditions de `when`, toutes facultatives et cumulées (« et ») :
// - months: [11, 12, 1, 2, 3] ; days: [1…7] (1 = lundi) ;
// - holidays: true (les jours fériés conviennent aussi, en plus de `days`) ou false (jamais un jour férié) ;
// - colors: ['rouge'] (couleurs du calendrier) ;
// - ranges: [[1320, 360]], en minutes depuis minuit (heure murale), une plage peut passer minuit ;
// - spot, une ou plusieurs clés, toutes connues la veille vers 13 h :
//   cheapestHours: n / priciestHours: n  les n heures les moins chères / les plus chères de la journée ;
//   dayAbove / dayBelow : prix spot moyen de la journée, en €/MWh ; above / below : prix spot du créneau, en €/MWh.
// Mois, jour, jour férié, couleur et moyenne du jour s'entendent pour la journée tarifaire (cf. dayStart) ;
// le classement des heures se fait sur la journée civile, celle du marché.

import { stepMinutes } from './data.js';

const MIN = 60_000; const HOUR = 60 * MIN; const DAY = 24 * HOUR;
const isoOf = (dayMs) => new Date(dayMs).toISOString().slice(0, 10);
const num = (v) => typeof v === 'number' && Number.isFinite(v);

/** Jours fériés nationaux d'une année, en ms (minuit). */
export function frenchHolidays(year) {
  // Pâques (algorithme de Meeus)
  const a = year % 19; const b = Math.floor(year / 100); const c = year % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  const easter = Date.UTC(year, Math.floor(n / 31) - 1, (n % 31) + 1);
  const fixed = [[1, 1], [5, 1], [5, 8], [7, 14], [8, 15], [11, 1], [11, 11], [12, 25]].map(([mo, d]) => Date.UTC(year, mo - 1, d));
  return new Set([...fixed, easter + DAY, easter + 39 * DAY, easter + 50 * DAY]);
}

const validPrice = (p) => num(p) || (p != null && typeof p === 'object' && num(p.spot) && (p.add == null || num(p.add))
  && (p.min == null || num(p.min)) && (p.max == null || num(p.max)));
const listOf = (xs, ok) => xs == null || (Array.isArray(xs) && xs.length > 0 && xs.every(ok));
const isInt = (a, b) => (x) => Number.isInteger(x) && x >= a && x <= b;
const SPOT_KEYS = ['cheapestHours', 'priciestHours', 'dayAbove', 'dayBelow', 'above', 'below'];

function validWhen(w = {}) {
  return listOf(w.months, isInt(1, 12)) && listOf(w.days, isInt(1, 7)) && listOf(w.colors, (x) => typeof x === 'string')
    && listOf(w.ranges, (r) => Array.isArray(r) && r.length === 2 && r.every(isInt(0, 1439)) && r[0] !== r[1])
    && (w.spot == null || Object.entries(w.spot).every(([k, v]) => SPOT_KEYS.includes(k) && num(v)
      && (!k.endsWith('Hours') || isInt(1, 23)(v))));
}

/** Tarif à règles valide et complété de ses valeurs par défaut, ou null. */
export function normalizeRules(raw) {
  if (!raw || !validPrice(raw.price) || !Array.isArray(raw.rules)) return null;
  if (!raw.rules.every((r) => r && validPrice(r.price) && validWhen(r.when))) return null;
  const dayStart = raw.dayStart ?? 0;
  if (!isInt(0, 1439)(dayStart)) return null;
  if (raw.rules.some((r) => r.when?.colors) && !raw.calendar) return null;
  return {
    ...raw, kind: 'rules', dayStart, label: raw.label || 'Le reste du temps',
    rules: raw.rules.map((r, i) => ({ ...r, label: r.label || `Prix ${i + 1}`, when: r.when ?? {} })),
  };
}

/** Le tarif dépend-il du prix spot (par ses conditions ou ses prix) ? */
export const usesSpot = (t) => [...t.rules, t].some((r) => typeof r.price === 'object' || r.when?.spot);

/** Prix (€/kWh) pour un prix spot p (€/MWh) ; null si le prix spot manque. */
export function priceValue(price, p) {
  if (num(price)) return price;
  if (p == null) return null;
  const v = (price.spot * p) / 1000 + (price.add ?? 0);
  return Math.min(price.max ?? Infinity, Math.max(price.min ?? -Infinity, v));
}

/** Prix spot moyen par heure et par jour civil, et rang de chaque heure dans sa journée (0 = la moins chère). */
function spotDays(points, stepMin) {
  const days = new Map();
  for (const pt of points) {
    if (pt.p == null) continue;
    const start = pt.t.getTime() - stepMin * MIN;
    const day = Math.floor(start / DAY) * DAY;
    let d = days.get(day);
    if (!d) days.set(day, d = { sum: new Float64Array(24), n: new Uint8Array(24) });
    const h = Math.floor((start - day) / HOUR);
    d.sum[h] += pt.p; d.n[h] += 1;
  }
  for (const d of days.values()) {
    const hours = []; let total = 0; let count = 0;
    for (let h = 0; h < 24; h++) if (d.n[h]) { hours.push([d.sum[h] / d.n[h], h]); total += d.sum[h]; count += d.n[h]; }
    hours.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    d.avg = total / count; d.hours = hours.length;
    d.rank = new Int8Array(24).fill(-1);
    hours.forEach(([, h], i) => { d.rank[h] = i; });
  }
  return days;
}

/** Prépare un tarif à règles : (début en ms, prix spot du créneau) -> index de la règle (rules.length = prix par défaut). */
function compile(tariff, points, stepMin) {
  const needSpot = tariff.rules.some((r) => r.when.spot);
  const spot = needSpot ? spotDays(points, stepMin) : null;
  const holidays = new Map();
  const isHoliday = (day) => {
    const y = new Date(day).getUTCFullYear();
    if (!holidays.has(y)) holidays.set(y, frenchHolidays(y));
    return holidays.get(y).has(day);
  };
  const rules = tariff.rules.map(({ when: w }) => {
    let mask = null;
    if (w.ranges) {
      mask = new Uint8Array(1440);
      for (const [a, b] of w.ranges) for (let m = a; m !== b; m = (m + 1) % 1440) mask[m] = 1;
    }
    return { ...w, mask };
  });
  // Ce qui ne dépend que de la journée tarifaire est calculé une fois par jour
  const perDay = new Map();
  const dayRules = (day) => {
    let ok = perDay.get(day);
    if (ok) return ok;
    const d = new Date(day); const month = d.getUTCMonth() + 1; const weekday = d.getUTCDay() || 7;
    const color = tariff.calendar ? tariff.calendar.days?.[isoOf(day)] ?? tariff.calendar.default ?? null : null;
    ok = rules.map((w) => {
      if (w.months && !w.months.includes(month)) return false;
      const holiday = w.holidays != null && isHoliday(day);
      if (w.holidays === false && holiday) return false;
      if (w.days ? !(w.days.includes(weekday) || (w.holidays && holiday)) : w.holidays && !holiday) return false;
      if (w.colors && !w.colors.includes(color)) return false;
      if (w.spot && (w.spot.dayAbove != null || w.spot.dayBelow != null)) {
        const avg = spot.get(day)?.avg;
        if (avg == null || (w.spot.dayAbove != null && !(avg > w.spot.dayAbove)) || (w.spot.dayBelow != null && !(avg < w.spot.dayBelow))) return false;
      }
      return true;
    });
    perDay.set(day, ok);
    return ok;
  };
  const spotOk = (s, ms, p) => {
    if (s.above != null && !(p != null && p > s.above)) return false;
    if (s.below != null && !(p != null && p < s.below)) return false;
    if (s.cheapestHours == null && s.priciestHours == null) return true;
    const civil = Math.floor(ms / DAY) * DAY; const d = spot.get(civil);
    const rank = d ? d.rank[Math.floor((ms - civil) / HOUR)] : -1;
    if (rank < 0) return false;
    return (s.cheapestHours == null || rank < s.cheapestHours) && (s.priciestHours == null || rank >= d.hours - s.priciestHours);
  };
  const shift = tariff.dayStart * MIN;
  return (ms, p) => {
    const ok = dayRules(Math.floor((ms - shift) / DAY) * DAY);
    const minute = Math.floor((ms % DAY) / MIN);
    for (let i = 0; i < rules.length; i++) {
      const w = rules[i];
      if (ok[i] && (!w.mask || w.mask[minute]) && (!w.spot || spotOk(w.spot, ms, p))) return i;
    }
    return rules.length;
  };
}

/**
 * Ajoute à chaque mesure son prix `tp` (€/kWh) et `parts` : [[index de règle, part du créneau], …].
 * Un créneau à cheval sur une limite est valorisé au prorata.
 */
export function attachRules(points, tariff) {
  const stepMin = stepMinutes(points);
  const ruleAt = compile(tariff, points, stepMin);
  const priceOf = [...tariff.rules.map((r) => r.price), tariff.price];
  // Coupures possibles dans une journée : bornes des plages, début de journée tarifaire, heures pleines si on les classe
  const cuts = new Set([0, tariff.dayStart]);
  for (const r of tariff.rules) {
    for (const [a, b] of r.when.ranges ?? []) { cuts.add(a); cuts.add(b); }
    if (r.when.spot?.cheapestHours || r.when.spot?.priciestHours) for (let h = 0; h < 24; h++) cuts.add(h * 60);
  }
  const sorted = [...cuts].sort((a, b) => a - b);
  return points.map((pt) => {
    const end = pt.t.getTime(); const start = end - stepMin * MIN;
    const m0 = Math.floor((start % DAY) / MIN);
    const edges = [0, ...sorted.flatMap((c) => [c - m0, c + 1440 - m0]).filter((x) => x > 0 && x < stepMin), stepMin].sort((a, b) => a - b);
    const p = pt.p ?? null;
    const shares = new Map(); let tp = 0;
    for (let k = 1; k < edges.length; k++) {
      const len = edges[k] - edges[k - 1];
      if (!len) continue;
      const i = ruleAt(start + edges[k - 1] * MIN, p);
      const v = priceValue(priceOf[i], p);
      tp = tp == null || v == null ? null : tp + (v * len) / stepMin;
      shares.set(i, (shares.get(i) ?? 0) + len / stepMin);
    }
    return { ...pt, tp, hc: 0, parts: [...shares] };
  });
}

/** Énergie, coût et prix spot capté pour chaque prix du tarif (dans l'ordre des règles, puis le reste du temps). */
export function sumByRule(points, tariff) {
  const stepMin = stepMinutes(points);
  const out = [...tariff.rules, tariff].map(({ label, price }) => ({ label, price, kwh: 0, cost: 0, spotKWh: 0, spotCost: 0, hours: 0 }));
  for (const pt of points) {
    if (pt.tp == null) continue;
    for (const [i, share] of pt.parts) {
      const e = ((pt.v * stepMin) / 60_000) * share; const a = out[i];
      a.kwh += e; a.cost += e * priceValue(a.price, pt.p ?? null); a.hours += (share * stepMin) / 60;
      if (pt.p != null) { a.spotKWh += e; a.spotCost += (e * pt.p) / 1000; }
    }
  }
  return out;
}

/** Même tarif, écrit avec des règles : point de départ pour enrichir une option base ou HC / HP. */
export function toRules(t) {
  if (!t || t.kind === 'rules') return t;
  return normalizeRules(t.kind === 'hchp'
    ? { rules: [{ label: 'Heures creuses', when: { ranges: t.ranges }, price: t.hc }], label: 'Heures pleines', price: t.hp }
    : { rules: [], label: 'Toute la journée', price: t.base });
}
