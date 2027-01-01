// Lecture d'éco2mix (RTE) en open data sur ODRÉ : un champ, sur une période.
//
// Conventions (cf. data.js) : heures murales de Paris stockées en UTC dans des Date ; horodatage = DÉBUT
// de l'intervalle (quart d'heure en temps réel, demi-heure en consolidé).
// ODRÉ accepte les appels directs du navigateur (CORS) : le relais n'est pas utilisé.

import { parseTimestamp } from './data.js';

const Q = 15 * 60_000;
const API = 'https://odre.opendatasoft.com/api/explore/v2.1/catalog/datasets';
// Consolidé et définitif depuis 2012, puis temps réel pour les dernières semaines : les deux se suivent.
const DATASETS = ['eco2mix-national-cons-def', 'eco2mix-national-tr'];

/**
 * Enregistrements ODRÉ [{ date_heure (heure de Paris), [field] }] -> Map(ms du début du quart d'heure -> valeur).
 * Une valeur vaut jusqu'à la suivante si elle est à la demi-heure ; doublons (heure d'hiver) moyennés.
 */
export function parseRecords(records, field) {
  const acc = new Map();
  for (const r of records ?? []) {
    const t = parseTimestamp(r.date_heure);
    const v = r[field];
    if (!t || !Number.isFinite(v)) continue;
    const a = acc.get(t.getTime()) ?? { sum: 0, n: 0 };
    a.sum += v; a.n += 1;
    acc.set(t.getTime(), a);
  }
  const out = new Map([...acc].map(([t, a]) => [t, a.sum / a.n]));
  for (const t of acc.keys()) {
    if (t % (2 * Q) === 0 && !out.has(t + Q)) out.set(t + Q, out.get(t));
  }
  return out;
}

/** Champ `field` sur [debut, fin[ (jours de Paris) : Map(ms du début du quart d'heure -> valeur). `label` préfixe les erreurs. */
export async function fetchEco2mix({ debut, fin, field, label, onProgress = () => {} }) {
  let done = 0;
  onProgress(0, DATASETS.length);
  const params = new URLSearchParams({
    select: `date_heure,${field}`,
    where: `date_heure >= date'${debut}' and date_heure < date'${fin}' and ${field} is not null`,
    timezone: 'Europe/Paris',
  });
  const parts = await Promise.all(DATASETS.map(async (id) => {
    let res;
    try { res = await fetch(`${API}/${id}/exports/json?${params}`); }
    catch { throw new Error(`${label} : le service open data de RTE (ODRÉ) est injoignable.`); }
    if (!res.ok) throw new Error(`${label} : le service open data de RTE (ODRÉ) répond une erreur ${res.status}.`);
    const records = await res.json();
    onProgress(++done, DATASETS.length);
    return records;
  }));
  const values = parseRecords(parts.flat(), field);
  if (!values.size) throw new Error(`${label} : aucune donnée éco2mix sur cette période.`);
  return values;
}
