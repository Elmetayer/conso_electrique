// Offres d'électricité du marché (options base et HC/HP), classées par facture annuelle sur la
// consommation chargée.
//
// Source : comparateur du Médiateur national de l'énergie, relevé chaque semaine par Boncourant
// (Licence Ouverte 2.0) et copié par GitHub Actions dans la branche « donnees » (server/offres_archive.py).
// Prix TTC. Les plages d'heures creuses ne dépendent pas de l'offre mais du compteur : on prend celles
// du tarif de l'utilisateur.

import { stepMinutes } from './data.js';
import { attachTariff, summarizeTariff } from './tariff.js';

export const OFFERS_URL = import.meta.env?.VITE_OFFRES_URL
  ?? 'https://raw.githubusercontent.com/Elmetayer/conso_electrique/donnees/offres/particuliers.json';

export const TEMPO_URL = OFFERS_URL.replace(/[^/]+$/, 'tempo.json');

/** Couleurs et prix Tempo, ou null : la liste reste utilisable sans eux. */
export async function fetchTempo(url = TEMPO_URL) {
  try { const res = await fetch(url); return res.ok ? await res.json() : null; } catch { return null; }
}

/** Fournisseurs d'offres dynamiques cités par le Médiateur, ou null si le fichier manque ou est vide. */
export async function fetchDynamics(url = OFFERS_URL.replace(/[^/]+$/, 'dynamiques.json')) {
  const list = await fetchTempo(url);
  return list?.fournisseurs?.length ? list : null;
}

export async function fetchOffers(url = OFFERS_URL) {
  let res;
  try { res = await fetch(url); } catch { throw new Error('Liste des offres injoignable : vérifie ta connexion.'); }
  if (!res.ok) throw new Error(`Liste des offres indisponible (erreur ${res.status}).`);
  const data = await res.json();
  if (!Array.isArray(data?.offres) || !data.offres.length) throw new Error('Liste des offres vide.');
  return data;
}

/**
 * Condition particulière lue dans le nom de l'offre, ou '' : ces offres ne s'adressent pas à tout le monde, ou
 * leurs heures creuses ne sont pas celles du compteur (nuit et week-end). Le relevé source ne le précise pas.
 */
export function offerCondition(o) {
  if (/week-?\s?end/i.test(o.o)) return 'heures creuses propres à l\'offre';
  if (/\b(auto|car|drive|v[ée]hicule|voiture)\b/i.test(o.o)) return 'liée à un véhicule électrique';
  if (/photovolta|solaire|mylight/i.test(o.o)) return 'liée à des panneaux solaires';
  return '';
}

/** Puissances (kVA) proposées dans le relevé, croissantes. */
export const offerPowers = (data) => [...new Set(data.offres.map((o) => o.kva))].sort((a, b) => a - b);

/** Offre -> tarif utilisable partout dans l'application ; `ranges` : heures creuses du compteur. */
export const offerTariff = (o, ranges) => (o.opt === 'base'
  ? { kind: 'base', base: o.base, ranges: [] }
  : { kind: 'hchp', hp: o.hp, hc: o.hc, ranges });

/** Consommation ramenée à une année : { days, kwh, hcShare }. */
export function yearlyUse(points, ranges) {
  const s = summarizeTariff(attachTariff(points, { kind: 'hchp', hp: 1, hc: 1, ranges }), { kind: 'hchp', hp: 1, hc: 1 });
  if (!s) return null;
  const days = (points.length * stepMinutes(points)) / 1440;
  return { days, kwh: (s.energyKWh / days) * 365, hcShare: s.hcShare };
}

/** Facture annuelle TTC, abonnement compris. */
export function yearlyBill(o, use) {
  const energy = o.avg != null ? use.kwh * o.avg : o.opt === 'base' ? use.kwh * o.base : use.kwh * (use.hcShare * o.hc + (1 - use.hcShare) * o.hp);
  return { energy, subscription: o.abo * 12, total: energy + o.abo * 12 };
}

/**
 * Offres d'une puissance classées de la moins chère à la plus chère, avec leur facture et l'écart au
 * tarif réglementé de la même option (heures creuses pour les offres à règles, `extra`, cf. offers-rules.js). `special` : garde aussi les offres à conditions particulières. `ref` : factures au tarif réglementé, par option.
 */
export function rankOffers(data, { kva, use, option = 'all', special = false, extra = [] }) {
  const keep = (o) => o.kva === kva && (option === 'all' || o.opt === option);
  const ref = Object.fromEntries((data.trv ?? []).filter((o) => o.kva === kva).map((o) => [o.opt, yearlyBill(o, use)]));
  const offers = [...data.offres, ...extra].filter((o) => keep(o) && (special || !offerCondition(o)))
    .map((o) => { const bill = yearlyBill(o, use); const r = ref[o.opt === 'rules' ? 'hchp' : o.opt]; return { ...o, bill, gap: r ? bill.total - r.total : null }; })
    .sort((a, b) => a.bill.total - b.bill.total);
  return { offers, ref };
}
