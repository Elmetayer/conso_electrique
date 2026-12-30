// Tension sur le réseau électrique : deux signaux publiés par RTE, croisés avec la courbe de charge.
//
// - Ecowatt (signal par heure : 0 et 1 = vert, 2 = orange, 3 = rouge). RTE ne publie pas son
//   historique : une tâche GitHub Actions l'archive dans la branche « donnees » du dépôt
//   (ecowatt/AAAA-MM.json), lue directement ici. Les jours non archivés valent null.
// - Déséquilibre du système (MW, + excédent / − déficit) et prix de règlement des écarts (€/MWh),
//   publiés par RTE sur la plateforme ENTSO-E et lus à la demande par le relais.
//
// Conventions (cf. data.js) : heures murales stockées en UTC dans des Date ; mesures Linky
// horodatées en FIN d'intervalle, signaux RTE en DÉBUT d'intervalle.

import { isoDay, parseTimestamp, stepMinutes } from './data.js';

const H = 3_600_000;
const DAY = 86_400_000;
export const ECOWATT_BASE = import.meta.env?.VITE_ECOWATT_URL
  ?? 'https://raw.githubusercontent.com/Elmetayer/conso_electrique/donnees/ecowatt/';
export const DEFAULT_THRESHOLD = 600; // MW de déficit au-delà desquels on parle de tension

/** Mois 'AAAA-MM' couvrant [debut, fin[. */
export function monthsBetween(debut, fin) {
  const out = [];
  let [y, m] = debut.split('-').map(Number);
  while (`${y}-${String(m).padStart(2, '0')}-01` < fin) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    [y, m] = m === 12 ? [y + 1, 1] : [y, m + 1];
  }
  return out;
}

/**
 * Fichiers mensuels Ecowatt -> { hours: Map(ms début d'heure -> signal), days: Set('AAAA-MM-JJ') }.
 * Jours de changement d'heure : 23 valeurs (2 h sautée) ou 25 (2 h doublée, on garde le pire).
 */
export function parseEcowatt(files) {
  const hours = new Map();
  const days = new Set();
  for (const file of files) {
    for (const [day, { h }] of Object.entries(file?.jours ?? {})) {
      if (!Array.isArray(h) || !h.length) continue;
      days.add(day);
      const base = parseTimestamp(`${day} 00:00`).getTime();
      h.forEach((v, i) => {
        const hour = h.length === 25 ? (i <= 2 ? i : i - 1) : h.length === 23 ? (i < 2 ? i : i + 1) : i;
        const k = base + hour * H;
        hours.set(k, Math.max(hours.get(k) ?? -1, v));
      });
    }
  }
  return { hours, days };
}

/** Réponse du relais -> { imb: Map(ms début -> MW), isp: Map(ms début -> €/MWh), step: minutes }. */
export function parseImbalance(json) {
  const imb = new Map();
  const isp = new Map();
  for (const [ts, mw, price] of json?.points ?? []) {
    const t = parseTimestamp(ts);
    if (t && Number.isFinite(mw)) imb.set(t.getTime(), mw);
    if (t && Number.isFinite(price)) isp.set(t.getTime(), price);
  }
  const keys = [...imb.keys()].sort((a, b) => a - b);
  let step = 30;
  for (let i = 1; i < keys.length; i++) step = Math.min(step, (keys[i] - keys[i - 1]) / 60_000);
  return { imb, isp, step: Math.max(5, step) };
}

/**
 * Ajoute à chaque mesure :
 * - eco : pire signal Ecowatt des heures couvertes, null si le jour n'est pas archivé ;
 * - imb : déséquilibre moyen (MW) sur l'intervalle, null s'il manque ;
 * - isp : prix de règlement des écarts moyen (€/MWh) sur l'intervalle, null s'il manque ;
 * - nat : consommation nationale moyenne (MW) sur l'intervalle, null si elle manque (voir peak.js).
 */
export function attachTension(points, { hours = new Map(), imb = new Map(), isp = new Map(), step: imbStep = 15, load = new Map() } = {}) {
  const step = stepMinutes(points);
  const sub = imbStep * 60_000;
  return points.map((pt) => {
    const start = pt.t.getTime() - step * 60_000;
    const end = pt.t.getTime();
    let eco = -1;
    for (let h = Math.floor(start / H) * H; h < end; h += H) {
      const v = hours.get(h);
      if (v === undefined) { eco = null; break; }
      eco = Math.max(eco, v);
    }
    return { ...pt, eco, imb: meanOver(imb, start, end, sub), isp: meanOver(isp, start, end, sub), nat: meanOver(load, start, end, 15 * 60_000) };
  });
}

/** Moyenne des valeurs de `map` (pas de `sub` ms) sur [start, end[, null s'il en manque une. */
function meanOver(map, start, end, sub) {
  let sum = 0; let n = 0;
  for (let s = Math.floor(start / sub) * sub; s < end; s += sub) {
    const v = map.get(s);
    if (v === undefined) return null;
    sum += v; n += 1;
  }
  return n ? sum / n : null;
}

/** Borne haute du curseur de seuil : le plus fort déficit des mesures, arrondi à 500 MW, 2 000 MW au moins. */
export function thresholdMax(points) {
  const worst = points.reduce((m, pt) => (pt.imb == null ? m : Math.max(m, -pt.imb)), 0);
  return Math.max(2000, Math.ceil(worst / 500) * 500);
}

/** 'eco' (Ecowatt orange ou rouge), 'deficit' (déficit au-delà du seuil) ou 'ok'. */
export function tensionState(pt, threshold = DEFAULT_THRESHOLD) {
  if (pt.eco != null && pt.eco >= 2) return 'eco';
  if (pt.imb != null && pt.imb < -threshold) return 'deficit';
  return 'ok';
}

const energyMWh = (pt, step) => (pt.v * (step / 60)) / 1e6;

/** Indicateurs de la section. `p` (€/MWh) facultatif sur les mesures, pour le coût spot. */
export function summarizeTension(points, threshold = DEFAULT_THRESHOLD) {
  const step = stepMinutes(points);
  const ecoDays = new Set();
  let total = 0; let ecoBase = 0; let ecoE = 0; let defE = 0; let imbN = 0; let tensionN = 0; let tensionCost = 0; let cost = 0;
  for (const pt of points) {
    const e = energyMWh(pt, step);
    total += e;
    if (pt.p != null) cost += e * pt.p;
    if (pt.eco != null) { ecoBase += e; ecoDays.add(isoDay(new Date(pt.t.getTime() - 60_000))); if (pt.eco >= 2) ecoE += e; }
    if (pt.imb != null) { imbN += 1; if (pt.imb < -threshold) defE += e; }
    if (tensionState(pt, threshold) !== 'ok') { tensionN += 1; if (pt.p != null) tensionCost += e * pt.p; }
  }
  return {
    totalKWh: total * 1000,
    ecoDays: ecoDays.size,
    ecoKWh: ecoE * 1000,
    ecoShare: ecoBase ? ecoE / ecoBase : null,
    deficitKWh: defE * 1000,
    deficitShare: total ? defE / total : 0,
    imbCoverage: points.length ? imbN / points.length : 0,
    tensionHours: (tensionN * step) / 60,
    tensionCost,
    tensionCostShare: cost ? tensionCost / cost : null,
  };
}

/** Critères de classement du tableau des demi-heures en tension. Valeur absente : en dernier. */
export const TENSION_SORTS = {
  conso: (pt) => pt.v, // ta consommation, la plus forte d'abord
  deficit: (pt) => (pt.imb == null ? null : -pt.imb), // déficit du réseau, le plus fort d'abord
  spot: (pt) => pt.p, // prix spot, le plus cher d'abord
};

/** Les `n` mesures en tension, classées selon `sort` ('conso', 'deficit' ou 'spot'). */
export function topTension(points, threshold = DEFAULT_THRESHOLD, n = 8, sort = 'conso') {
  const key = TENSION_SORTS[sort] ?? TENSION_SORTS.conso;
  const val = (pt) => { const v = key(pt); return v == null || !Number.isFinite(v) ? -Infinity : v; };
  return points.filter((pt) => tensionState(pt, threshold) !== 'ok').sort((a, b) => val(b) - val(a) || b.v - a.v).slice(0, n);
}

/** Récupère l'archive Ecowatt (fichiers mensuels) ; un mois absent n'est pas une erreur. */
export async function fetchEcowatt(months, base = ECOWATT_BASE) {
  const files = await Promise.all(months.map(async (m) => {
    let res;
    try { res = await fetch(`${base}${m}.json`, { cache: 'no-cache' }); }
    catch { throw new Error('Ecowatt : archive injoignable.'); }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Ecowatt : erreur ${res.status} sur l'archive.`);
    return res.json();
  }));
  return parseEcowatt(files.filter(Boolean));
}

/** Récupère le déséquilibre et le prix des écarts auprès du relais (source ENTSO-E). */
export async function fetchImbalance({ baseUrl, debut, fin }) {
  if (!baseUrl) throw new Error("Déséquilibre : aucune URL de relais n'est configurée.");
  const url = `${baseUrl.replace(/\/+$/, '')}/api/desequilibre?${new URLSearchParams({ debut, fin })}`;
  let res;
  try { res = await fetch(url, { headers: { Accept: 'application/json' } }); }
  catch { throw new Error('Déséquilibre : le relais est injoignable.'); }
  let body = null;
  try { body = await res.json(); } catch { /* corps non JSON */ }
  if (!res.ok) throw new Error(`Déséquilibre : ${body?.message ?? `erreur ${res.status}`}`);
  return parseImbalance(body);
}

/** Signaux fictifs pour les données d'exemple : Ecowatt archivé sur les 60 derniers jours. */
export function demoTension(points) {
  const hours = new Map(); const days = new Set(); const imb = new Map(); const isp = new Map();
  if (!points.length) return { hours, days, imb, isp, step: 15 };
  let s = 11;
  const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const first = Math.floor((points[0].t.getTime() - 60_000) / DAY) * DAY;
  const last = Math.floor((points.at(-1).t.getTime() - 60_000) / DAY) * DAY;
  const archiveFrom = Math.max(first, last - 59 * DAY);
  let level = 0;
  for (let d = first; d <= last; d += DAY) {
    const date = new Date(d);
    const doy = (d - Date.UTC(date.getUTCFullYear(), 0, 1)) / DAY;
    const winter = Math.max(0, Math.cos((2 * Math.PI * (doy - 15)) / 365));
    const weekday = ![0, 6].includes(date.getUTCDay());
    const tense = weekday && winter > 0.75 && rand() < 0.12;
    const red = tense && rand() < 0.25;
    if (d >= archiveFrom) {
      days.add(isoDay(date));
      for (let h = 0; h < 24; h++) {
        let v = h < 6 ? 0 : 1;
        if (tense && ((h >= 8 && h < 10) || (h >= 17 && h < 21))) v = 2;
        if (red && h >= 18 && h < 20) v = 3;
        hours.set(d + h * H, v);
      }
    }
    for (let q = 0; q < 96; q++) {
      const h = q / 4;
      level = 0.85 * level + 280 * (rand() - 0.5) * 2;
      const dip = tense && ((h >= 8 && h < 10) || (h >= 17 && h < 21)) ? -(red ? 1400 : 800) : 0;
      const mw = Math.round(level + dip);
      imb.set(d + q * 15 * 60_000, mw);
      isp.set(d + q * 15 * 60_000, Math.round(90 - mw * 0.09 + 20 * (rand() - 0.5)));
    }
  }
  return { hours, days, imb, isp, step: 15 };
}
