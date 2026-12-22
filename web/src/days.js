// Mesures déjà chargées par l'API, rangées par jour, pour ne redemander que les jours manquants
import { apiRange, isoDay, parseTimestamp, splitRange, stepMinutes } from './data.js';

const DAY = 86_400_000;
export const MAX_DAYS_KEPT = 100; // par PRM, les plus récents
const SETTLED_DAYS = 3; // au-delà, un jour incomplet le restera : inutile de le redemander

const midnight = (day) => parseTimestamp(`${day} 00:00`).getTime();
const listDays = (dateDebut, dateFin) => splitRange(dateDebut, dateFin, 1).map((c) => c.dateDebut);

/**
 * Plus petites tranches (7 jours au plus) couvrant les jours de [dateDebut, dateFin[ absents de `days`,
 * de la plus récente à la plus ancienne : si le quota du jour s'arrête en route, on a les jours récents.
 */
export function missingChunks(days, dateDebut, dateFin, maxDays = 7) {
  const missing = listDays(dateDebut, dateFin).filter((d) => !(d in days));
  const chunks = [];
  while (missing.length) {
    const end = midnight(missing.at(-1)) + DAY;
    let first;
    while (missing.length && midnight(missing.at(-1)) >= end - maxDays * DAY) first = missing.pop();
    chunks.push({ dateDebut: first, dateFin: isoDay(new Date(end)) });
  }
  return chunks;
}

/**
 * Range les mesures d'une tranche dans `days` ({ 'AAAA-MM-JJ': [[minute de fin, W], …] }) et renvoie le résultat.
 * Un jour récent encore incomplet n'est pas gardé : il sera redemandé.
 */
export function addDays(days, points, { dateDebut, dateFin }, today) {
  const out = { ...days };
  const fresh = Object.fromEntries(listDays(dateDebut, dateFin).map((d) => [d, []]));
  for (const { t, v } of points) {
    const day = isoDay(new Date(t.getTime() - 60_000)); // l'horodatage est la fin de l'intervalle
    fresh[day]?.push([(t.getTime() - midnight(day)) / 60_000, v]);
  }
  const expected = 1440 / stepMinutes(points);
  for (const [day, list] of Object.entries(fresh)) {
    // 0,9 : le jour du passage à l'heure d'été n'a que 23 heures
    const complete = list.length >= 0.9 * expected && list.at(-1)[0] === 1440;
    if (complete || midnight(day) <= midnight(today) - SETTLED_DAYS * DAY) out[day] = list;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)).slice(-MAX_DAYS_KEPT));
}

/** Mesures des jours gardés sur [dateDebut, dateFin[. */
export function pointsOf(days, dateDebut, dateFin) {
  return listDays(dateDebut, dateFin).flatMap((d) =>
    (days[d] ?? []).map(([min, v]) => ({ t: new Date(midnight(d) + min * 60_000), v })));
}

/**
 * Plus longue période finissant à dateFin (exclue) que l'on peut afficher en entier avec `calls` appels,
 * compte tenu des jours déjà chargés : 7 jours par appel au départ, jusqu'à `limit` ensuite. 0 si aucune.
 */
export function reachableDays(days, dateFin, calls, limit = 30) {
  for (let n = limit; n > 0; n--) {
    if (missingChunks(days, apiRange(dateFin, n).dateDebut, dateFin).length <= calls) return n;
  }
  return 0;
}
