// Comparaison de la consommation de deux compteurs (PRM A et PRM B) sur leurs créneaux communs.
import { aggregate, isoDay } from './data.js';

const key = (r) => `${r.date}|${r.slot}`;
const quantile = (sorted, q) => sorted[Math.floor((sorted.length - 1) * q)];
/** Créneau « de nuit » : commence entre 22 h et 6 h. */
export const isNight = (r) => { const m = r.slot * r.step; return m >= 22 * 60 || m < 6 * 60; };
/** Total des lignes : g pour le CO2 (déjà sommé par case), kWh pour la puissance. */
const total = (rows) => rows.reduce((s, r) => s + (r.metric === 'co2' ? r.raw : (r.raw * r.step) / 60 / 1000), 0);
const kWh = (rows) => rows.reduce((s, r) => s + (r.metric === 'co2' ? r.kWh : (r.raw * r.step) / 60 / 1000), 0);

/**
 * Lignes d'écart B − A (grandeur 'delta' en W, ou 'deltaCo2' en g), case par case, sur les créneaux présents dans les deux séries.
 * `a` et `b` = lignes d'aggregate() (puissance ou CO2, même pas).
 */
export function deltaRows(a, b) {
  const byKey = new Map(a.map((r) => [key(r), r]));
  const out = [];
  for (const rb of b) {
    const ra = byKey.get(key(rb));
    if (!ra) continue;
    const v = rb.raw - ra.raw;
    out.push({ ...rb, metric: rb.metric === 'co2' ? 'deltaCo2' : 'delta', raw: v, value: v, capped: false, a: ra.raw, b: rb.raw });
  }
  return out;
}

/**
 * Profil journalier moyen des deux compteurs, par créneau : puissance moyenne (kW) ou émissions
 * moyennes (g), et part du total du compteur (%). `a` et `b` = lignes d'aggregate() en moyenne.
 */
export function compareProfile(a, b) {
  const out = [];
  for (const [who, rows] of [['A', a], ['B', b]]) {
    const sum = rows.reduce((s, r) => s + r.raw, 0) || 1;
    const acc = new Map();
    for (const r of rows) {
      const x = acc.get(r.slot) ?? { s: 0, n: 0 };
      x.s += r.raw; x.n += 1; acc.set(r.slot, x);
    }
    for (const [slot, { s, n }] of [...acc].sort(([x], [y]) => x - y)) {
      out.push({ who, slot, step: rows[0].step, kw: s / n / 1000, g: s / n, share: (s / sum) * 100 });
    }
  }
  return out;
}

/**
 * Compare deux courbes de charge ({t, v} en W) au pas `step`, sur leurs créneaux communs.
 * @param {{t: Date, v: number}[]} pa
 * @param {{t: Date, v: number}[]} pb
 * @param {{step?: number, agg?: 'mean'|'max', cap?: number, metric?: 'power'|'co2'}} opts options de la heatmap ;
 *   en 'co2', les mesures portent une intensité `g` (attachCo2), chaque case est une somme (g) et agg et cap sont sans effet
 * @returns {null | {a, b, delta, deltaMean, meanA, meanB, colorMax, days, from, to, onlyA, onlyB,
 *   energyA, energyB, totalA, totalB, nightA, nightB, peakA, peakB, baseA, baseB, rushA, rushB, bMoreShare}}
 *   a, b = lignes affichées (agrégation et plafond de la heatmap) ; delta = écart B − A de ces lignes ;
 *   deltaMean, meanA, meanB = mêmes calculs en moyenne (histogrammes, énergies, profil) ;
 *   colorMax = borne commune de l'échelle de couleur ; onlyA / onlyB = jours présents d'un seul côté ;
 *   energy = kWh ; total = kWh ou g de CO2 selon la grandeur ; night = part de ce total la nuit ;
 *   peak = mesure de puissance la plus forte sur les jours communs ({ w, t }, t = fin de l'intervalle) ;
 *   base = talon (W) : puissance dépassée 90 % du temps (10e centile des mesures des jours communs) ;
 *   rush = heure de pointe habituelle : créneau (au pas `step`) de plus forte puissance moyenne ({ slot, step, w }) ;
 *   bMoreShare = part des créneaux communs où B dépasse A (consommation, ou émissions en 'co2') ;
 *   null s'il n'y a aucun créneau commun.
 */
export function comparePoints(pa, pb, { step = 60, agg = 'mean', cap: capW = 0, metric = 'power' } = {}) {
  const co2 = metric === 'co2';
  const cap = co2 ? 0 : capW;
  const both = (rowsA, rowsB) => {
    const kb = new Set(rowsB.map(key));
    const ka = new Set(rowsA.map(key));
    return [rowsA.filter((r) => kb.has(key(r))), rowsB.filter((r) => ka.has(key(r)))];
  };
  const fullA = aggregate(pa, { step, agg, cap, metric });
  const fullB = aggregate(pb, { step, agg, cap, metric });
  const [a, b] = both(fullA, fullB);
  if (!a.length) return null;
  const [meanA, meanB] = co2 || (agg === 'mean' && !(cap > 0)) ? [a, b]
    : both(aggregate(pa, { step, agg: 'mean' }), aggregate(pb, { step, agg: 'mean' }));
  // jours mesurés, même sans intensité CO2 publiée
  const daysOf = (pts, rows) => new Set((co2 ? aggregate(pts, { step }) : rows).map((r) => r.date));
  const daysA = daysOf(pa, fullA);
  const daysB = daysOf(pb, fullB);
  const days = [...new Set(a.map((r) => r.date))].sort();
  const sorted = a.concat(b).map((r) => r.raw).sort((x, y) => x - y);
  const totalA = total(meanA);
  const totalB = total(meanB);
  const common = new Set(days);
  const peakOf = (pts) => {
    let best = null;
    for (const p of pts) if (common.has(isoDay(new Date(p.t.getTime() - 60_000))) && (!best || p.v > best.v)) best = p;
    return best && { w: best.v, t: best.t };
  };
  const onCommon = (pts) => pts.filter((p) => common.has(isoDay(new Date(p.t.getTime() - 60_000))));
  const baseOf = (pts) => quantile(onCommon(pts).map((p) => p.v).sort((x, y) => x - y), 0.1) ?? 0;
  const rushOf = (pts) => {
    const acc = new Map();
    for (const r of aggregate(onCommon(pts), { step, agg: 'mean' })) {
      const x = acc.get(r.slot) ?? { s: 0, n: 0 };
      x.s += r.raw; x.n += 1; acc.set(r.slot, x);
    }
    let best = null;
    for (const [slot, { s, n }] of acc) if (!best || s / n > best.w) best = { slot, step, w: s / n };
    return best;
  };
  const deltaMean = deltaRows(meanA, meanB);
  return {
    a, b, meanA, meanB,
    delta: deltaRows(a, b),
    deltaMean,
    colorMax: cap > 0 ? cap : quantile(sorted, 0.99) || 1,
    days: days.length,
    from: days[0],
    to: days[days.length - 1],
    onlyA: [...daysA].filter((d) => !daysB.has(d)).length,
    onlyB: [...daysB].filter((d) => !daysA.has(d)).length,
    energyA: kWh(meanA),
    energyB: kWh(meanB),
    totalA,
    totalB,
    nightA: totalA ? total(meanA.filter(isNight)) / totalA : 0,
    nightB: totalB ? total(meanB.filter(isNight)) / totalB : 0,
    peakA: peakOf(pa),
    peakB: peakOf(pb),
    baseA: baseOf(pa),
    baseB: baseOf(pb),
    rushA: rushOf(pa),
    rushB: rushOf(pb),
    bMoreShare: deltaMean.length ? deltaMean.filter((r) => r.raw > 0).length / deltaMean.length : 0,
  };
}

// Données d'exemple : un second logement fictif, dérivé du premier (pompe à chaleur plus sobre,
// voiture électrique rechargée de 23 h à 2 h, logement vide en journée, pas de chauffe-eau de nuit)
export function demoPointsB(points) {
  return points.map(({ t, v }, i) => {
    const s = new Date(t.getTime() - 60_000);
    const h = s.getUTCHours() + s.getUTCMinutes() / 60;
    let w = v * 0.55;
    if (h >= 1 && h < 4) w -= 1100;
    if (h >= 23 || h < 2) w += 2600 + 400 * Math.sin(i);
    if (h >= 9 && h < 17 && ![0, 6].includes(s.getUTCDay())) w *= 0.6;
    return { t, v: Math.max(150, Math.round(w)) };
  });
}
