// Température moyenne quotidienne par département.
// 1. Stations officielles, publiées par Weathernews et RTE sur ODRÉ : la référence, mise à jour au début de chaque mois.
// 2. Open-Meteo pour les jours qui suivent, à la préfecture, recalé sur les températures officielles des semaines
//    précédentes. Sans lui, les dernières semaines manqueraient. Usage gratuit non commercial, données CC BY 4.0.
// Les deux acceptent les appels directs du navigateur (CORS).

import { isoDay, parseTimestamp } from './data.js';

const URL_EXPORT = 'https://odre.opendatasoft.com/api/explore/v2.1/catalog/datasets/temperature-quotidienne-departementale/exports/json';
const URL_RECENT = 'https://api.open-meteo.com/v1/forecast';
const DAY = 86_400_000;
const RECENT_DAYS = 92; // maximum d'Open-Meteo pour les jours passés
const MIN_COMMON = 14; // jours communs nécessaires pour recaler une source sur l'autre

/** Départements, avec les coordonnées approchées de leur préfecture. */
export const DEPARTMENTS = '01:Ain:46.21,5.23|02:Aisne:49.56,3.62|03:Allier:46.57,3.33|04:Alpes-de-Haute-Provence:44.09,6.24|05:Hautes-Alpes:44.56,6.08|06:Alpes-Maritimes:43.70,7.27|07:Ardèche:44.74,4.60|08:Ardennes:49.77,4.72|09:Ariège:42.97,1.61|10:Aube:48.30,4.07|11:Aude:43.21,2.35|12:Aveyron:44.35,2.57|13:Bouches-du-Rhône:43.30,5.37|14:Calvados:49.18,-0.37|15:Cantal:44.93,2.44|16:Charente:45.65,0.16|17:Charente-Maritime:46.16,-1.15|18:Cher:47.08,2.40|19:Corrèze:45.27,1.77|2A:Corse-du-Sud:41.93,8.74|2B:Haute-Corse:42.70,9.45|21:Côte-d\'Or:47.32,5.04|22:Côtes-d\'Armor:48.51,-2.76|23:Creuse:46.17,1.87|24:Dordogne:45.18,0.72|25:Doubs:47.24,6.02|26:Drôme:44.93,4.89|27:Eure:49.02,1.15|28:Eure-et-Loir:48.45,1.48|29:Finistère:48.00,-4.10|30:Gard:43.84,4.36|31:Haute-Garonne:43.60,1.44|32:Gers:43.65,0.59|33:Gironde:44.84,-0.58|34:Hérault:43.61,3.88|35:Ille-et-Vilaine:48.11,-1.68|36:Indre:46.81,1.69|37:Indre-et-Loire:47.39,0.69|38:Isère:45.19,5.72|39:Jura:46.67,5.55|40:Landes:43.89,-0.50|41:Loir-et-Cher:47.59,1.33|42:Loire:45.44,4.39|43:Haute-Loire:45.04,3.88|44:Loire-Atlantique:47.22,-1.55|45:Loiret:47.90,1.90|46:Lot:44.45,1.44|47:Lot-et-Garonne:44.20,0.62|48:Lozère:44.52,3.50|49:Maine-et-Loire:47.47,-0.55|50:Manche:49.12,-1.09|51:Marne:48.96,4.36|52:Haute-Marne:48.11,5.14|53:Mayenne:48.07,-0.77|54:Meurthe-et-Moselle:48.69,6.18|55:Meuse:48.77,5.16|56:Morbihan:47.66,-2.76|57:Moselle:49.12,6.18|58:Nièvre:46.99,3.16|59:Nord:50.63,3.06|60:Oise:49.43,2.08|61:Orne:48.43,0.09|62:Pas-de-Calais:50.29,2.78|63:Puy-de-Dôme:45.78,3.08|64:Pyrénées-Atlantiques:43.30,-0.37|65:Hautes-Pyrénées:43.23,0.07|66:Pyrénées-Orientales:42.70,2.90|67:Bas-Rhin:48.58,7.75|68:Haut-Rhin:48.08,7.36|69:Rhône:45.76,4.84|70:Haute-Saône:47.62,6.16|71:Saône-et-Loire:46.31,4.83|72:Sarthe:48.00,0.20|73:Savoie:45.57,5.92|74:Haute-Savoie:45.90,6.12|75:Paris:48.86,2.35|76:Seine-Maritime:49.44,1.10|77:Seine-et-Marne:48.54,2.66|78:Yvelines:48.80,2.13|79:Deux-Sèvres:46.32,-0.46|80:Somme:49.89,2.30|81:Tarn:43.93,2.15|82:Tarn-et-Garonne:44.02,1.35|83:Var:43.12,5.93|84:Vaucluse:43.95,4.81|85:Vendée:46.67,-1.43|86:Vienne:46.58,0.34|87:Haute-Vienne:45.83,1.26|88:Vosges:48.17,6.45|89:Yonne:47.80,3.57|90:Territoire de Belfort:47.64,6.86|91:Essonne:48.63,2.43|92:Hauts-de-Seine:48.89,2.21|93:Seine-Saint-Denis:48.91,2.44|94:Val-de-Marne:48.79,2.46|95:Val-d\'Oise:49.04,2.08'
  .split('|').map((x) => { const [code, name, at] = x.split(':'); const [lat, lon] = at.split(',').map(Number); return { code, name, lat, lon }; });

const daily = (rows) => rows
  .map(([d, v]) => ({ t: parseTimestamp(`${d} 00:00`), v }))
  .filter((p) => p.t && Number.isFinite(p.v))
  .map((p) => ({ t: new Date(p.t.getTime() + DAY), v: p.v }))
  .sort((a, b) => a.t - b.t);

/** Enregistrements ODRÉ [{ date_obs, tmoy }] -> série quotidienne { t: fin du jour, v: °C }. */
export const parseTemperatures = (records) => daily((records ?? []).map((r) => [r.date_obs, r.tmoy]));

/** Réponse Open-Meteo -> même série. */
export const parseRecent = (json) => daily((json?.daily?.time ?? []).map((d, i) => [d, json.daily.temperature_2m_mean?.[i]]));

/**
 * Ajoute à la série officielle les jours de `recent` qui la suivent, corrigés de l'écart moyen entre les deux sources
 * sur leurs jours communs. Ces jours portent `estimated: true`. Trop peu de jours communs : série officielle seule.
 */
export function completeTemperatures(official, recent) {
  const known = new Map(official.map((p) => [p.t.getTime(), p.v]));
  const gaps = recent.filter((p) => known.has(p.t.getTime())).map((p) => p.v - known.get(p.t.getTime()));
  if (gaps.length < MIN_COMMON) return official;
  const bias = gaps.reduce((s, v) => s + v, 0) / gaps.length;
  const last = official.at(-1).t;
  return [...official, ...recent.filter((p) => p.t > last).map((p) => ({ t: p.t, v: Math.round((p.v - bias) * 10) / 10, estimated: true }))];
}

/**
 * Température moyenne de chaque jour de [debut, fin[ dans un département.
 * @returns {Promise<{ points: {t: Date, v: number, estimated?: true}[], partial: boolean }>}
 *   partial = Open-Meteo n'a pas répondu, les derniers jours manquent.
 */
export async function fetchTemperature({ code, debut, fin, today = isoDay(new Date()), onProgress = () => {} }) {
  const dept = DEPARTMENTS.find((d) => d.code === code);
  if (!dept) throw new Error('Température : département inconnu.');
  const end = fin < today ? fin : today; // la journée en cours n'est pas terminée
  const recentFrom = isoDay(new Date(Date.parse(today) - RECENT_DAYS * DAY));
  const recent = end > recentFrom;
  const params = new URLSearchParams({
    select: 'date_obs,tmoy',
    where: `code_insee_departement='${code}' and date_obs >= date'${recent && recentFrom < debut ? recentFrom : debut}' and date_obs < date'${fin}'`,
  });
  const total = recent ? 2 : 1; // les derniers jours demandent une seconde source
  onProgress(0, total);
  let res;
  try { res = await fetch(`${URL_EXPORT}?${params}`); }
  catch { throw new Error('Température : le service open data ODRÉ est injoignable.'); }
  if (!res.ok) throw new Error(`Température : le service open data ODRÉ répond une erreur ${res.status}.`);
  let points = parseTemperatures(await res.json());
  onProgress(1, total);
  let partial = false;
  if (recent && points.length && points.at(-1).t < Date.parse(end)) {
    try { points = completeTemperatures(points, await fetchRecent(dept)); }
    catch { partial = true; } // complément facultatif : les jours officiels suffisent pour un calcul partiel
  }
  const from = Date.parse(debut); const to = Date.parse(end);
  return { points: points.filter((p) => p.t > from && p.t <= (p.estimated ? to : Date.parse(fin))), partial };
}

async function fetchRecent({ lat, lon }) {
  const params = new URLSearchParams({ latitude: lat, longitude: lon, past_days: RECENT_DAYS, forecast_days: 1, daily: 'temperature_2m_mean', timezone: 'Europe/Paris' });
  const res = await fetch(`${URL_RECENT}?${params}`, { signal: AbortSignal.timeout?.(10_000) });
  if (!res.ok) throw new Error(`Open-Meteo : erreur ${res.status}`);
  return parseRecent(await res.json());
}
