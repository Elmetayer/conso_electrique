// Décomposition de la consommation (fonctions pures, testées dans decompose.test.js).
//
// 1. Appareils mesurés : leur courbe de charge est soustraite du total, mesure par mesure.
// 2. Courbe explicative : sur ce qui reste, une régression estime la part qui varie avec un signal.
//    - température : l'énergie du jour augmente sous un seuil (chauffage) et, si c'est net, au-dessus d'un autre
//      (climatisation). C'est la méthode des degrés-jours. Le seuil est cherché dans les données.
//    - autre signal : à heure de la journée égale, la puissance varie proportionnellement au signal.
// 3. Le reste n'est attribué à rien.
//
// La part estimée n'est jamais bornée mesure par mesure : la borner fausserait son total. Le reste d'un créneau
// peut donc être légèrement négatif.
//
// Conventions (cf. data.js) : mesures { t: FIN de l'intervalle, v }, heures murales stockées en UTC.

import { isoDay, parseTimestamp, stepMinutes } from './data.js';

const MINUTE = 60_000;
const DAY = 86_400_000;
const MIN_DAYS = 14; // en dessous, une régression par jour ne dit rien
const SIDE_DAYS = 5; // jours nécessaires de part et d'autre d'un seuil de température
const DEFAULT_THRESHOLD = 15; // °C, si les données ne permettent pas de le trouver
const T_MIN = 2.5; // une part n'est retenue que si sa pente dépasse 2,5 fois son erreur type
const T_MIN_COOLING = 3.5; // plus strict : le seuil haut est cherché en plus

/** Moyenne de `series` sur l'intervalle de chaque mesure, ou null si moins de la moitié en est couverte. */
export function alignSeries(points, series, stepMin = stepMinutes(points)) {
  if (!points.length || !series.length) return points.map(() => null);
  const step = stepMin * MINUTE;
  const len = stepMinutes(series) * MINUTE;
  let j = 0;
  return points.map(({ t }) => {
    const end = t.getTime();
    const start = end - step;
    while (j < series.length && series[j].t.getTime() <= start) j++;
    let covered = 0; let sum = 0;
    for (let k = j; k < series.length && series[k].t.getTime() - len < end; k++) {
      const e = series[k].t.getTime();
      const overlap = Math.min(end, e) - Math.max(start, e - len);
      if (overlap > 0) { covered += overlap; sum += overlap * series[k].v; }
    }
    return covered >= step / 2 ? sum / covered : null;
  });
}

/** Moindres carrés avec constante. `X` = lignes de régresseurs. Renvoie { coef, se, sse, r2 } (constante en premier) ou null. */
export function ols(X, y) {
  const n = y.length;
  const p = (X[0]?.length ?? 0) + 1;
  if (n <= p) return null;
  const rows = X.map((x) => [1, ...x]);
  // [X'X | I] réduit par Gauss-Jordan
  const A = Array.from({ length: p }, (_, i) => Array.from({ length: 2 * p }, (_, j) =>
    (j < p ? rows.reduce((s, r) => s + r[i] * r[j], 0) : +(j - p === i))));
  const scale = A.map((row, i) => row[i]);
  for (let c = 0; c < p; c++) {
    let best = c;
    for (let r = c + 1; r < p; r++) if (Math.abs(A[r][c]) > Math.abs(A[best][c])) best = r;
    if (Math.abs(A[best][c]) <= 1e-10 * Math.abs(scale[c] || 1)) return null; // régresseurs constants ou liés
    [A[c], A[best]] = [A[best], A[c]];
    const d = A[c][c];
    for (let j = 0; j < 2 * p; j++) A[c][j] /= d;
    for (let r = 0; r < p; r++) {
      if (r === c) continue;
      const f = A[r][c];
      for (let j = 0; j < 2 * p; j++) A[r][j] -= f * A[c][j];
    }
  }
  const inv = A.map((row) => row.slice(p));
  const xty = Array.from({ length: p }, (_, i) => rows.reduce((s, r, k) => s + r[i] * y[k], 0));
  const coef = inv.map((row) => row.reduce((s, v, j) => s + v * xty[j], 0));
  const res = rows.map((r, k) => y[k] - r.reduce((s, v, j) => s + v * coef[j], 0));
  const sse = res.reduce((s, e) => s + e * e, 0);
  const mean = y.reduce((s, v) => s + v, 0) / n;
  const sst = y.reduce((s, v) => s + (v - mean) ** 2, 0);
  // Deux jours voisins se ressemblent : l'incertitude est élargie selon l'autocorrélation des écarts.
  let lag = 0;
  for (let k = 1; k < n; k++) lag += res[k] * res[k - 1];
  const rho = Math.min(0.9, Math.max(0, sse > 0 ? lag / sse : 0));
  const widen = Math.sqrt((1 + rho) / (1 - rho));
  const se = inv.map((row, i) => Math.sqrt(Math.max(0, (row[i] * sse) / (n - p))) * widen);
  return { coef, se, sse, r2: sst > 0 ? 1 - sse / sst : 0 };
}

const below = (T, limit) => Math.max(0, limit - T);
const above = (T, limit) => Math.max(0, T - limit);
const range = (from, to, by) => Array.from({ length: Math.floor((to - from) / by) + 1 }, (_, i) => from + i * by);
const significant = (coef, se, min = T_MIN) => coef > 0 && coef > min * se;

/**
 * Énergie du jour selon la température moyenne.
 * @param {{ T: number, kWh: number }[]} days
 * @param {number|null} threshold seuil de chauffage imposé (°C), null = cherché dans les données
 * @returns {{ heat: null|{limit, slope, se, spread}, cool: null|{limit, slope, se}, base, r2, assumed }}
 *   slope = kWh par jour et par °C ; spread = incertitude relative du total due au choix du seuil ; base = énergie d'un jour sans chauffage ni climatisation ;
 *   assumed = le seuil est une hypothèse, faute de jours assez doux pour le trouver.
 */
export function fitTemperature(days, threshold = null) {
  const y = days.map((d) => d.kWh);
  const bothSides = (limit) => days.filter((d) => d.T < limit).length >= SIDE_DAYS && days.filter((d) => d.T >= limit).length >= SIDE_DAYS;
  const candidates = threshold != null ? [threshold] : range(10, 20, 0.5).filter(bothSides);
  const assumed = threshold == null && !candidates.length;
  let heat = null;
  for (const limit of assumed ? [DEFAULT_THRESHOLD] : candidates) {
    if (days.filter((d) => d.T < limit).length < SIDE_DAYS) continue;
    const fit = ols(days.map((d) => [below(d.T, limit)]), y);
    if (fit && (!heat || fit.sse < heat.fit.sse)) heat = { limit, fit };
  }
  if (heat && !significant(heat.fit.coef[1], heat.fit.se[1])) heat = null;

  // Seuils presque aussi bons que le meilleur (vraisemblance, 95 %) : l'écart de total qu'ils donnent s'ajoute à la marge.
  let spread = 0;
  if (heat && candidates.length > 1) {
    const total = (limit, fit) => days.reduce((s, d) => s + fit.coef[1] * below(d.T, limit), 0);
    const best = total(heat.limit, heat.fit);
    for (const limit of candidates) {
      const fit = ols(days.map((d) => [below(d.T, limit)]), y);
      if (fit && fit.sse <= heat.fit.sse * (1 + 3.84 / (days.length - 3))) spread = Math.max(spread, Math.abs(total(limit, fit) / best - 1));
    }
  }

  let cool = null;
  for (const limit of range(20, 27, 0.5)) {
    if (!bothSides(limit) || (heat && limit < heat.limit)) continue;
    const fit = ols(days.map((d) => (heat ? [below(d.T, heat.limit), above(d.T, limit)] : [above(d.T, limit)])), y);
    if (fit && (!cool || fit.sse < cool.fit.sse)) cool = { limit, fit };
  }
  if (cool) {
    const i = cool.fit.coef.length - 1;
    if (!significant(cool.fit.coef[i], cool.fit.se[i], T_MIN_COOLING) || (heat && !significant(cool.fit.coef[1], cool.fit.se[1]))) cool = null;
  }
  // Le seuil de chauffage avait été cherché sans la climatisation : on le réajuste.
  if (cool && heat && threshold == null && !assumed) {
    for (const limit of candidates.filter((c) => c <= cool.limit)) {
      const fit = ols(days.map((d) => [below(d.T, limit), above(d.T, cool.limit)]), y);
      if (fit && fit.sse < cool.fit.sse && significant(fit.coef[1], fit.se[1]) && significant(fit.coef[2], fit.se[2], T_MIN_COOLING)) {
        heat = { ...heat, limit }; cool = { ...cool, fit };
      }
    }
  }

  const fit = cool?.fit ?? heat?.fit;
  const part = (limit, i) => ({ limit, slope: fit.coef[i], se: fit.se[i] });
  return {
    heat: heat && { ...part(heat.limit, 1), spread },
    cool: cool && part(cool.limit, fit.coef.length - 1),
    base: fit ? fit.coef[0] : y.reduce((s, v) => s + v, 0) / (y.length || 1),
    r2: fit ? fit.r2 : 0,
    assumed: Boolean(heat) && assumed,
  };
}

/**
 * Pente entre la puissance et un signal, à créneau de la journée égal : ce qui revient tous les jours à la même
 * heure n'est pas attribué au signal. Erreur type groupée par jour.
 * @param {{ slot: number, day: string, x: number, y: number }[]} rows
 * @returns {{ slope, se, r2, varies }} varies = false si le signal est le même tous les jours (rien à estimer)
 */
export function fitSignal(rows) {
  const slots = new Map();
  for (const r of rows) {
    const s = slots.get(r.slot) ?? { n: 0, x: 0, y: 0 };
    s.n += 1; s.x += r.x; s.y += r.y; slots.set(r.slot, s);
  }
  const mx = rows.reduce((s, r) => s + r.x, 0) / (rows.length || 1);
  let sxx = 0; let sxy = 0; let syy = 0; let total = 0;
  const centered = rows.map((r) => {
    const s = slots.get(r.slot);
    const x = r.x - s.x / s.n; const y = r.y - s.y / s.n;
    sxx += x * x; sxy += x * y; syy += y * y; total += (r.x - mx) ** 2;
    return { x, y, day: r.day };
  });
  if (!(total > 0) || sxx < 0.01 * total) return { slope: 0, se: 0, r2: 0, varies: false };
  const slope = sxy / sxx;
  const byDay = new Map();
  for (const { x, y, day } of centered) byDay.set(day, (byDay.get(day) ?? 0) + x * (y - slope * x));
  const g = byDay.size;
  const meat = [...byDay.values()].reduce((s, v) => s + v * v, 0) * (g / Math.max(1, g - 1));
  return { slope, se: Math.sqrt(meat) / sxx, r2: syy > 0 ? (sxy * sxy) / (sxx * syy) : 0, varies: true };
}

/**
 * Décompose une courbe de charge.
 * @param {{t: Date, v: number}[]} points total (W)
 * @param {{ name: string, points: {t: Date, v: number}[] }[]} devices appareils mesurés (W)
 * @param {null|{ kind: 'temperature'|'signal', points: {t: Date, v: number}[], threshold?: number|null }} signal
 * @returns {null | { rows, parts, step, days, from, to, totalKWh, model, over }}
 *   rows = [{ t, v, x, parts: number[] }] en W, sur les mesures communes au total et aux appareils ;
 *   parts = [{ key: 'device'|'heat'|'cool'|'signal'|'rest', name, kWh, share, margin }], dans l'ordre de rows.parts,
 *     margin = demi-intervalle de confiance à 95 % (kWh) d'une part estimée ;
 *   model = résultat de l'estimation, { problem } si elle n'a rien donné ;
 *   over = part des mesures où les appareils dépassent nettement le total ;
 *   null si aucune mesure n'est commune.
 */
export function decompose(points, devices = [], signal = null) {
  const step = stepMinutes(points);
  const loads = devices.map((d) => alignSeries(points, d.points, step));
  let rows = points.map((p, i) => ({
    t: p.t, v: p.v,
    start: new Date(p.t.getTime() - step * MINUTE),
    device: loads.map((l) => l[i]),
  })).filter((r) => r.device.every((v) => v != null));
  if (!rows.length) return null;

  let model = null;
  if (signal) {
    const x = alignSeries(rows, signal.points, step);
    const known = rows.map((r, i) => ({ ...r, x: x[i] })).filter((r) => r.x != null);
    model = known.length ? (signal.kind === 'temperature' ? temperatureModel(known, step, signal.threshold ?? null) : signalModel(known, step)) : { problem: 'none' };
    model.known = known.length / rows.length;
    // Sans estimation, les appareils gardent toute leur période. Sinon, on se limite aux mesures où le signal est connu.
    if (!model.problem) rows = known;
  }

  const estimated = model && !model.problem ? model.parts : [];
  const out = rows.map((r) => {
    const parts = [...r.device, ...estimated.map((p) => p.power(r))];
    return { t: r.t, v: r.v, x: r.x ?? null, parts: [...parts, r.v - parts.reduce((s, v) => s + v, 0)] };
  });
  const kWh = (watts) => (watts * step) / 60_000;
  const totalKWh = kWh(out.reduce((s, r) => s + r.v, 0));
  const meta = [...devices.map((d) => ({ key: 'device', name: d.name })), ...estimated.map(({ key, relative }) => ({ key, relative })), { key: 'rest' }];
  const parts = meta.map(({ relative, ...m }, i) => {
    const e = kWh(out.reduce((s, r) => s + r.parts[i], 0));
    return { ...m, kWh: e, share: totalKWh ? e / totalKWh : 0, ...(relative != null ? { margin: relative * Math.abs(e) } : {}) };
  });
  const dayKeys = new Set(rows.map((r) => isoDay(r.start)));
  const over = rows.filter((r) => r.device.reduce((s, v) => s + v, 0) > r.v * 1.05 + 50).length / rows.length;
  return { rows: out, parts, step, days: dayKeys.size, from: isoDay(rows[0].start), to: isoDay(rows.at(-1).start), totalKWh, model, over: devices.length ? over : 0 };
}

const slotOf = (r, step) => Math.floor((r.start.getUTCHours() * 60 + r.start.getUTCMinutes()) / step);
const restOf = (r) => r.v - r.device.reduce((s, v) => s + v, 0);

function temperatureModel(rows, step, threshold) {
  const byDay = new Map();
  for (const r of rows) {
    const key = isoDay(r.start);
    const d = byDay.get(key) ?? { date: key, n: 0, w: 0, T: 0, rows: [] };
    d.n += 1; d.w += restOf(r); d.T += r.x; d.rows.push(r);
    byDay.set(key, d);
  }
  const all = [...byDay.values()].map((d) => ({ ...d, T: d.T / d.n, kWh: (d.w / d.n) * 0.024 }));
  const temps = new Map(all.map((d) => [d.date, d.T]));
  const days = all.filter((d) => d.n >= (0.9 * 1440) / step); // au changement d'heure, un jour compte 23 h
  const scatter = days.map(({ date, T, kWh }) => ({ date, x: T, kWh }));
  if (days.length < MIN_DAYS) return { problem: 'short', days: days.length, needed: MIN_DAYS };
  const fit = fitTemperature(days, threshold);
  if (!fit.heat && !fit.cool) return { problem: 'unrelated', scatter, fit };

  // Répartition dans la journée : la même régression, créneau par créneau. Leur somme redonne la pente du jour.
  const regressors = (T) => [...(fit.heat ? [below(T, fit.heat.limit)] : []), ...(fit.cool ? [above(T, fit.cool.limit)] : [])];
  const bySlot = new Map();
  for (const d of days) for (const r of d.rows) {
    const s = slotOf(r, step);
    const g = bySlot.get(s) ?? { X: [], y: [] };
    g.X.push(regressors(d.T)); g.y.push(restOf(r)); bySlot.set(s, g);
  }
  const slopes = new Map([...bySlot].map(([s, g]) => [s, ols(g.X, g.y)?.coef.slice(1)]));
  const part = (key, i) => ({
    key,
    relative: Math.hypot(1.96 * fit[key].se / fit[key].slope, fit[key].spread ?? 0),
    power: (r) => (slopes.get(slotOf(r, step))?.[i] ?? 0) * regressors(temps.get(isoDay(r.start)))[i],
  });
  return { fit, scatter, days: days.length, parts: [fit.heat && part('heat', 0), fit.cool && part('cool', fit.heat ? 1 : 0)].filter(Boolean) };
}

function signalModel(rows, step) {
  const data = rows.map((r) => ({ slot: slotOf(r, step), day: isoDay(r.start), x: r.x, y: restOf(r) }));
  const days = new Map();
  for (const d of data) {
    const a = days.get(d.day) ?? { date: d.day, n: 0, x: 0, w: 0 };
    a.n += 1; a.x += d.x; a.w += d.y; days.set(d.day, a);
  }
  if (days.size < MIN_DAYS) return { problem: 'short', days: days.size, needed: MIN_DAYS };
  const scatter = [...days.values()].filter((d) => d.n >= (0.9 * 1440) / step).map((d) => ({ date: d.date, x: d.x / d.n, kWh: (d.w / d.n) * 0.024 }));
  const fit = fitSignal(data);
  if (!fit.varies) return { problem: 'constant', scatter };
  if (Math.abs(fit.slope) <= T_MIN * fit.se) return { problem: 'unrelated', scatter, fit };
  if (fit.slope < 0) return { problem: 'opposite', scatter, fit };
  // La part liée au signal se compte à partir de son niveau le plus bas (1er centile).
  const sorted = data.map((d) => d.x).sort((a, b) => a - b);
  const floor = sorted[Math.floor((sorted.length - 1) * 0.01)];
  return { fit: { ...fit, floor }, scatter, days: days.size, parts: [{ key: 'signal', relative: (1.96 * fit.se) / fit.slope, power: (r) => fit.slope * (r.x - floor) }] };
}

/** Énergie moyenne par jour (kWh) de chaque part, par jour, semaine (du lundi) ou mois : [{ key, date, days, values }]. */
export function partsByPeriod({ rows, step }, unit = 'day') {
  const acc = new Map();
  for (const r of rows) {
    const s = new Date(r.t.getTime() - step * MINUTE);
    const day = isoDay(s);
    const key = unit === 'month' ? `${day.slice(0, 7)}-01` : unit === 'week' ? isoDay(new Date(s.getTime() - ((s.getUTCDay() + 6) % 7) * DAY)) : day;
    const a = acc.get(key) ?? { date: key, days: new Set(), values: r.parts.map(() => 0) };
    a.days.add(day);
    r.parts.forEach((w, i) => { a.values[i] += (w * step) / 60_000; });
    acc.set(key, a);
  }
  return [...acc.values()].map((a) => ({ date: a.date, days: a.days.size, values: a.values.map((v) => v / a.days.size) }));
}

/** Journée moyenne : puissance moyenne (kW) de chaque part, par créneau. */
export function partsBySlot({ rows, step }) {
  const acc = new Map();
  for (const r of rows) {
    const s = new Date(r.t.getTime() - step * MINUTE);
    const slot = Math.floor((s.getUTCHours() * 60 + s.getUTCMinutes()) / step);
    const a = acc.get(slot) ?? { slot, step, n: 0, values: r.parts.map(() => 0) };
    a.n += 1;
    r.parts.forEach((w, i) => { a.values[i] += w / 1000; });
    acc.set(slot, a);
  }
  return [...acc.values()].sort((a, b) => a.slot - b.slot).map(({ n, ...a }) => ({ ...a, values: a.values.map((v) => v / n) }));
}

/** CSV de la décomposition : une ligne par mesure (fin de l'intervalle), une colonne par part (W). */
export function decompositionCsv({ rows }, names) {
  const cell = (s) => (/[;"\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);
  const stamp = (t) => t.toISOString().slice(0, 19);
  return [['Horodate', 'Total (W)', ...names.map((n) => `${n} (W)`)].map(cell).join(';'),
    ...rows.map((r) => [stamp(r.t), r.v, ...r.parts.map((v) => Math.round(v))].join(';'))].join('\n') + '\n';
}

// ---------- Exemple ----------

/** Appareil fictif des données d'exemple : le chauffe-eau, de 1 h à 4 h. */
export function demoDevice(points) {
  return points.map(({ t }) => ({ t, v: [1, 2, 3].includes(new Date(t.getTime() - MINUTE).getUTCHours()) ? 2000 : 0 }));
}

/** Température fictive des données d'exemple : une valeur par jour, cohérente avec leur chauffage. */
export function demoTemperature(points) {
  if (!points.length) return [];
  const first = parseTimestamp(`${isoDay(new Date(points[0].t.getTime() - MINUTE))} 00:00`).getTime();
  const out = [];
  let s = 11;
  const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  for (let t = first; t < points.at(-1).t.getTime(); t += DAY) {
    const d = new Date(t);
    const season = Math.cos((2 * Math.PI * ((t - Date.UTC(d.getUTCFullYear(), 0, 1)) / DAY - 15)) / 365);
    out.push({ t: new Date(t + DAY), v: Math.round((16 - (season > 0 ? 12 : 7) * season + 3 * (rand() - 0.5)) * 10) / 10 });
  }
  return out;
}
