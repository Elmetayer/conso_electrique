// Appel de l'API conso.boris.sh via le relais OptiWatt (server/), ou directement
import { parseApiResponse } from './data.js';

export const DEFAULT_API = 'https://conso.boris.sh';

/**
 * Récupère la courbe de charge (puissance moyenne par pas de 30 min, en W).
 * Tableau vide si Enedis n'a pas de mesure sur la période.
 * @param {{prm: string, token: string, dateDebut: string, dateFin: string, baseUrl?: string}} p
 */
export async function fetchLoadCurve({ prm, token, dateDebut, dateFin, baseUrl }) {
  const base = (baseUrl || DEFAULT_API).replace(/\/+$/, '');
  const url = `${base}/api/courbe_de_charge_consommation?` +
    new URLSearchParams({ pointId: prm, dateDebut, dateFin });

  let res;
  try {
    res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  } catch {
    throw new Error(
      baseUrl
        ? "Le relais est injoignable. Vérifiez son URL dans les paramètres avancés, ou réessayez dans quelques minutes."
        : "L'appel direct à conso.boris.sh est bloqué par le navigateur (CORS). Renseignez l'URL du relais dans les paramètres avancés (voir la documentation)."
    );
  }

  let body = null;
  try { body = await res.json(); } catch { /* corps non JSON */ }

  if (!res.ok) {
    if (body?.code) throw Object.assign(new Error(body.message), { code: body.code }); // le message du relais suffit
    const reason = body?.error?.error_description ?? body?.message; // le motif d'Enedis, s'il est transmis
    const detail = reason ? ` (${reason})` : '';
    const messages = {
      400: 'Requête invalide : vérifiez le PRM (14 chiffres) et les dates',
      401: "Token invalide ou sans accès à ce PRM",
      403: 'Accès refusé',
      429: 'Trop de requêtes',
    };
    throw new Error((messages[res.status] ?? `Erreur ${res.status} côté Enedis ou conso.boris.sh, réessayez plus tard`) + detail);
  }

  const { points } = parseApiResponse(body);
  points.fromRelayCache = res.headers.get('X-OptiWatt-Cache') === 'HIT';
  return points;
}

/**
 * Appels à conso.boris.sh encore possibles aujourd'hui, ou null si le relais ne le dit pas (relais absent,
 * injoignable ou d'une version antérieure).
 * @returns {Promise<{possible: number, pause_s: number, relais: {restant: number, limite: number},
 *   visiteur: {restant: number, limite: number}, prm?: {restant: number, limite: number}} | null>}
 */
export async function fetchBudget({ prm, baseUrl }) {
  if (!baseUrl) return null;
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/budget${prm ? `?pointId=${prm}` : ''}`);
    const body = res.ok ? await res.json() : null;
    return Number.isInteger(body?.possible) ? body : null;
  } catch { return null; }
}

/**
 * Historique que le relais garde pour ce couple PRM + token, ou null s'il n'en tient pas (relais absent,
 * injoignable, sans volume ou d'une version antérieure). N'appelle jamais conso.boris.sh.
 * Sans période, `jours` donne le nombre de mesures par jour ; avec une période, les mesures [[minute de fin, W], …].
 * `provisoires` : jours récents incomplets, à redemander. Les dates de fin sont exclues.
 * @returns {Promise<{jours: Object, provisoires: string[], plage_api: {debut: string, fin: string}} | null>}
 */
export async function fetchHistory({ prm, token, baseUrl, dateDebut, dateFin }) {
  if (!baseUrl) return null;
  try {
    const params = new URLSearchParams({ pointId: prm, ...(dateDebut ? { dateDebut, dateFin } : {}) });
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/historique?${params}`, { headers: { Authorization: `Bearer ${token}` } });
    const body = res.ok ? await res.json() : null;
    return body?.actif && body.jours ? body : null;
  } catch { return null; }
}

/** Efface du relais l'historique de ce couple PRM + token. */
export async function eraseHistory({ prm, token, baseUrl }) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/historique?pointId=${prm}`, {
    method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
  }).catch(() => null);
  if (!res?.ok) throw new Error("L'historique n'a pas pu être effacé du relais, réessaie dans quelques minutes.");
}

/**
 * PRM couverts par un token conso.boris.sh, lus dans le token lui-même (JWT, champ `sub`), sans appel.
 * null si le token n'a pas la forme attendue : on laisse alors conso.boris.sh en juger.
 */
export function tokenPrms(token) {
  try {
    const { sub } = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    const prms = [sub].flat().map(String);
    return prms.length && prms.every((p) => /^\d{14}$/.test(p)) ? prms : null;
  } catch { return null; }
}
