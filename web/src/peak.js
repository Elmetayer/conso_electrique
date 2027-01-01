// Heure du pic de sa consommation, comparée à l'heure du pic de la consommation nationale (RTE éco2mix).
//
// Le pic est celui de la journée moyenne : un appareil lancé une fois ne déplace pas l'heure habituelle du pic.
// Les deux courbes sont moyennées sur les mêmes mesures, par créneau de 30 minutes (pas des données
// consolidées de RTE), ou d'une heure si la courbe importée est au pas horaire.

import { isoDay, stepMinutes } from './data.js';
import { fetchEco2mix } from './eco2mix.js';

const DAY_MIN = 1440;
export const CLOSE_MIN = 60; // écart (minutes) jusqu'auquel deux pics du même jour sont dits « à la même heure »

/** Durée en minutes -> « 30 min », « 6 h », « 1 h 30 ». */
export const fmtDuration = (min) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60}` : ''}`);

/** Consommation nationale (MW) sur [debut, fin[ : Map(ms du début du quart d'heure -> MW). */
export const fetchNationalLoad = ({ debut, fin, onProgress }) => fetchEco2mix({ debut, fin, onProgress, field: 'consommation', label: 'Consommation nationale' });

/** Créneau du maximum des moyennes { slot, value }, ou null si tout est nul ; à égalité, le premier de la journée. */
function peakOf(slots, key) {
  let best = null;
  for (const [slot, a] of [...slots].sort(([a], [b]) => a - b)) {
    const value = a[key] / a.n;
    if (value > (best?.value ?? 0)) best = { slot, value };
  }
  return best;
}

function add(slots, slot, pt) {
  const a = slots.get(slot) ?? { v: 0, nat: 0, n: 0 };
  a.v += pt.v; a.nat += pt.nat; a.n += 1;
  slots.set(slot, a);
}

/**
 * Compare les heures de pic. `points` = mesures portant `nat` (MW, consommation nationale), voir attachTension().
 * @returns {{ width: number, mine: {min: number, value: number}, national: {min: number, value: number},
 *   gap: number, days: number, closeDays: number, daily: {date: string, mine: number, national: number}[] } | null}
 *   width = durée du créneau (min) ; min = début du créneau, en minutes depuis minuit ; value en W et en MW ;
 *   gap = décalage de son pic (min) dans ]-720, 720], positif s'il vient après le pic national ;
 *   daily = début des deux pics de chaque journée complète, en minutes depuis minuit ; days = leur nombre,
 *   closeDays = celles où les deux pics du jour sont à CLOSE_MIN près.
 */
export function comparePeaks(points) {
  const step = stepMinutes(points);
  if (step > 60) return null; // pas trop large pour parler d'une heure de pic
  const width = Math.max(30, step);
  const profile = new Map();
  const byDay = new Map();
  for (const pt of points) {
    if (pt.nat == null) continue;
    const s = new Date(pt.t.getTime() - step * 60_000); // début d'intervalle
    const slot = Math.floor((s.getUTCHours() * 60 + s.getUTCMinutes()) / width);
    const day = isoDay(s);
    if (!byDay.has(day)) byDay.set(day, new Map());
    add(profile, slot, pt);
    add(byDay.get(day), slot, pt);
  }
  const mine = peakOf(profile, 'v');
  const national = peakOf(profile, 'nat');
  if (!mine || !national) return null;

  const daily = [];
  for (const [date, slots] of byDay) {
    if (slots.size < 0.9 * (DAY_MIN / width)) continue; // journée incomplète (celle du passage à l'heure d'été compte)
    const a = peakOf(slots, 'v');
    const b = peakOf(slots, 'nat');
    if (!a || !b) continue;
    daily.push({ date, mine: a.slot * width, national: b.slot * width });
  }
  // Journée moyenne = cycle : un pic à 1 h du matin est 6 h après un pic à 19 h, pas 18 h avant
  let gap = (mine.slot - national.slot) * width;
  if (gap > DAY_MIN / 2) gap -= DAY_MIN;
  if (gap <= -DAY_MIN / 2) gap += DAY_MIN;
  const at = ({ slot, value }) => ({ min: slot * width, value });
  return { width, mine: at(mine), national: at(national), gap, days: daily.length, closeDays: daily.filter((d) => Math.abs(d.mine - d.national) <= CLOSE_MIN).length, daily };
}
