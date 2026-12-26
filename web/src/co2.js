// Intensité CO2 de l'électricité produite en France (RTE éco2mix, publié en open data sur ODRÉ).
//
// Conventions (cf. data.js) : heures murales de Paris stockées en UTC dans des Date.
// - Intensité : horodatage = DÉBUT de l'intervalle (quart d'heure en temps réel, demi-heure en consolidé).
// - Courbe Linky : horodatage = FIN de l'intervalle (t - pas → t).
// ODRÉ accepte les appels directs du navigateur (CORS) : le relais n'est pas utilisé.

import { parseTimestamp, stepMinutes } from './data.js';

const Q = 15 * 60_000;
const API = 'https://odre.opendatasoft.com/api/explore/v2.1/catalog/datasets';
// Consolidé et définitif depuis 2012, puis temps réel pour les dernières semaines : les deux se suivent.
const DATASETS = ['eco2mix-national-cons-def', 'eco2mix-national-tr'];

/**
 * Enregistrements ODRÉ [{ date_heure (heure de Paris), taux_co2 }] -> Map(ms du début du quart d'heure -> g/kWh).
 * Une valeur vaut jusqu'à la suivante si elle est à la demi-heure ; doublons (heure d'hiver) moyennés.
 */
export function parseCo2Records(records) {
  const acc = new Map();
  for (const { date_heure: ts, taux_co2: g } of records ?? []) {
    const t = parseTimestamp(ts);
    if (!t || !Number.isFinite(g)) continue;
    const a = acc.get(t.getTime()) ?? { sum: 0, n: 0 };
    a.sum += g; a.n += 1;
    acc.set(t.getTime(), a);
  }
  const out = new Map([...acc].map(([t, a]) => [t, a.sum / a.n]));
  for (const t of acc.keys()) {
    if (t % (2 * Q) === 0 && !out.has(t + Q)) out.set(t + Q, out.get(t));
  }
  return out;
}

/** Ajoute à chaque mesure l'intensité CO2 moyenne `g` (g/kWh) de son intervalle, ou null s'il en manque une partie. */
export function attachCo2(points, intensity) {
  const step = stepMinutes(points);
  const quarters = Math.max(1, Math.ceil(step / 15));
  return points.map((pt) => {
    const start = Math.floor((pt.t.getTime() - step * 60_000) / Q) * Q;
    let sum = 0;
    for (let i = 0; i < quarters; i++) {
      const v = intensity.get(start + i * Q);
      if (v === undefined) return { ...pt, g: null };
      sum += v;
    }
    return { ...pt, g: sum / quarters };
  });
}

/** Total émis (g), intensité moyenne pondérée par la consommation (g/kWh) et part des mesures converties. */
export function summarizeCo2(points) {
  const step = stepMinutes(points);
  let grams = 0; let kWh = 0; let n = 0;
  for (const { v, g } of points) {
    if (g == null) continue;
    const e = (v * step) / 60_000;
    grams += e * g; kWh += e; n += 1;
  }
  return n ? { grams, intensity: kWh > 0 ? grams / kWh : null, coverage: n / points.length } : null;
}

/** Intensité sur [debut, fin[ (jours de Paris) : Map(ms du début du quart d'heure -> g/kWh). */
export async function fetchCo2({ debut, fin }) {
  const params = new URLSearchParams({
    select: 'date_heure,taux_co2',
    where: `date_heure >= date'${debut}' and date_heure < date'${fin}' and taux_co2 is not null`,
    timezone: 'Europe/Paris',
  });
  const parts = await Promise.all(DATASETS.map(async (id) => {
    let res;
    try { res = await fetch(`${API}/${id}/exports/json?${params}`); }
    catch { throw new Error('Intensité CO₂ : le service open data de RTE (ODRÉ) est injoignable.'); }
    if (!res.ok) throw new Error(`Intensité CO₂ : le service open data de RTE (ODRÉ) répond une erreur ${res.status}.`);
    return res.json();
  }));
  const intensity = parseCo2Records(parts.flat());
  if (!intensity.size) throw new Error('Intensité CO₂ : aucune donnée éco2mix sur cette période.');
  return intensity;
}

/** Intensité fictive (données d'exemple) : plus forte l'hiver et le soir, plus faible en milieu de journée. */
export function demoCo2(points) {
  const out = new Map();
  if (!points.length) return out;
  const step = stepMinutes(points);
  const first = Math.floor((points[0].t.getTime() - step * 60_000) / Q) * Q;
  for (let t = first; t < points.at(-1).t.getTime(); t += Q) {
    const d = new Date(t);
    const h = d.getUTCHours() + d.getUTCMinutes() / 60;
    const doy = (t - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86_400_000;
    const winter = Math.max(0, Math.cos((2 * Math.PI * (doy - 15)) / 365));
    const windy = 1 + 0.4 * Math.sin(doy * 0.9) * Math.cos(doy * 0.37);
    const evening = Math.exp(-(((h - 19.5) / 2) ** 2));
    const noon = Math.exp(-(((h - 13.5) / 3) ** 2));
    out.set(t, Math.round((14 + 26 * winter) * windy * (1 + 0.35 * evening - 0.3 * noon)));
  }
  return out;
}
