// Mesures déjà chargées par l'API, rangées par jour, pour ne redemander que les jours manquants
import { apiRange, isoDay, parseTimestamp, splitRange, stepMinutes } from './data.js';

const DAY = 86_400_000;
const MAX_DAYS_KEPT = 100; // dans le navigateur, par PRM : les plus récents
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
 * Un jour récent encore incomplet n'est pas gardé : il sera redemandé (même règle que server/historique.py).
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
  return out;
}

/** Jours à garder dans le navigateur, dont la place est limitée. */
export const recentDays = (days) =>
  Object.fromEntries(Object.entries(days).sort(([a], [b]) => (a < b ? -1 : 1)).slice(-MAX_DAYS_KEPT));

/** Mesures des jours gardés sur [dateDebut, dateFin[. */
export function pointsOf(days, dateDebut, dateFin) {
  return listDays(dateDebut, dateFin).flatMap((d) =>
    (days[d] ?? []).map(([min, v]) => ({ t: new Date(midnight(d) + min * 60_000), v })));
}

const shift = (day, n) => isoDay(new Date(midnight(day) + n * DAY));
export const nextDay = (day) => shift(day, 1);
export const previousDay = (day) => shift(day, -1);
export const countDays = (dateDebut, dateFin) => Math.round((midnight(dateFin) - midnight(dateDebut)) / DAY);

/**
 * Plus longue période finissant à dateFin (exclue) que l'on peut afficher en entier avec `calls` appels,
 * compte tenu des jours déjà chargés : 7 jours par appel au départ, jusqu'à `limit` ensuite. 0 si aucune.
 */
export function reachableDays(days, dateFin, calls, limit = 30) {
  const end = midnight(dateFin);
  let used = 0;
  let covered = Infinity; // début de la tranche en cours, comme dans missingChunks
  for (let n = 1; n <= limit; n++) {
    const t = end - n * DAY;
    if (t >= covered || isoDay(new Date(t)) in days) continue;
    if (used === calls) return n - 1;
    used += 1;
    covered = t - 6 * DAY;
  }
  return limit;
}

/** Premier jour utile : au-delà d'une semaine entière sans mesure avant lui, la collecte n'avait pas commencé. */
function firstUsefulDay(days, min) {
  const empty = (d) => d in days && !(days[d].length ?? days[d]);
  const first = Object.keys(days).filter((d) => !empty(d)).sort()[0];
  if (!first) return min;
  for (let i = 1; i <= 7; i++) if (!empty(shift(first, -i))) return min;
  return first;
}

/**
 * Plus longue période [dateDebut, dateFin[ que l'on peut afficher en entier aujourd'hui, avec les jours connus et
 * `calls` appels. Elle finit à `fin` ; à défaut d'appel possible, au dernier jour connu. null si aucune.
 * @param {Object} days jours connus : mesures, ou leur nombre
 * @param {{debut: string, fin: string}} plage ce que l'API peut fournir (fin exclue)
 */
export function proposeRange(days, plage, calls) {
  const known = Object.keys(days).sort();
  const oldest = known[0] < plage.debut ? known[0] : plage.debut;
  const min = firstUsefulDay(days, oldest);
  const last = known.length ? nextDay(known.at(-1)) : null;
  for (const dateFin of [plage.fin, last]) {
    const n = dateFin && reachableDays(days, dateFin, calls, countDays(min, dateFin));
    if (n > 0) return { dateDebut: shift(dateFin, -n), dateFin };
  }
  return null;
}

/** Explique les tranches sans aucune courbe : veille pas encore publiée, ou jours plus anciens. '' s'il n'y en a pas. */
export function absentNote(chunks, today) {
  const fr = (d) => d.split('-').reverse().join('/');
  const label = ({ dateDebut, dateFin }) => {
    const last = previousDay(dateFin);
    return last === dateDebut ? `du ${fr(last)}` : `du ${fr(dateDebut)} au ${fr(last)}`;
  };
  return chunks.map((c) => (isRecent(c, today)
    ? `la courbe ${label(c)} n'est pas encore publiée par Enedis, réessaie plus tard dans la journée`
    : `Enedis ne fournit pas de courbe ${label(c)}`)).join(' ; ');
}
/** Vrai si toute la tranche est récente : l'absence de mesures y est normale pendant quelque temps. */
export const isRecent = ({ dateDebut }, today) => dateDebut > shift(today, -SETTLED_DAYS);
