// Offre du marché choisie comme tarif : ses prix vont dans « Mon tarif », et son nom suit le tarif partout.
// Elle est gardée avec le tarif saisi : raw.offer = {
//   name: 'EDF ZEN ONLINE', key,         // nom affiché, et repère de la ligne dans la liste
//   abo, kva,                            // abonnement (€/mois TTC) et puissance, pour rappel
//   manual: true,                        // prix à saisir par l'utilisateur (prix dynamique)
//   modified: true,                      // prix ou plages changés depuis le choix
//   ranges: '22:00-06:00' ou null,       // heures creuses du compteur, si l'utilisateur les avait indiquées
//   before: { … },                       // tarif saisi avant la première offre, pour y revenir
// }
import { formatRanges, parseRanges } from './tariff.js';

const EMPTY = { kind: 'base', base: '', hp: '', hc: '', ranges: '' };
const text = (v) => (v == null ? '' : v.toLocaleString('fr-FR', { minimumFractionDigits: 4, maximumFractionDigits: 4 }));

/** Repère d'une offre de la liste : une même offre existe en plusieurs options et puissances. */
export const offerKey = (o) => [o.f, o.o, o.type ?? '', o.opt, o.kva].join('|');

/** Nom à afficher, ou '' sans offre. */
export const offerName = (raw) => (raw?.offer ? `${raw.offer.name}${raw.offer.modified ? ' (modifiée)' : ''}` : '');

/** Tarif saisi après le choix d'une offre ; `ranges` : heures creuses du compteur, `own` si l'utilisateur les a indiquées. */
export function chooseOffer(raw, o, { ranges, own }) {
  const offer = {
    name: `${o.f} ${o.o}`, key: offerKey(o), abo: o.abo, kva: o.kva,
    ranges: own ? formatRanges(ranges) : null, before: raw.offer ? raw.offer.before : raw,
  };
  const prices = o.tariff ? { kind: 'rules', rules: o.tariff } : { kind: o.opt, base: text(o.base), hp: text(o.hp), hc: text(o.hc) };
  return { ...EMPTY, ...prices, ranges: formatRanges(ranges), offer };
}

/** Tarif d'un fournisseur dont les prix sont à saisir : `tariff` est le modèle à compléter. */
export function chooseManual(raw, name, tariff, { ranges, own }) {
  const offer = { name, manual: true, ranges: own ? formatRanges(ranges) : null, before: raw.offer ? raw.offer.before : raw };
  return { ...EMPTY, kind: 'rules', rules: tariff, ranges: formatRanges(ranges), offer };
}

/** Tarif trouvé par l'application (prix idéal), gardé sous son nom comme une offre. */
export const chooseFound = (raw, name, tariff) => ({ ...EMPTY, kind: 'rules', rules: tariff, offer: { name, ranges: raw.offer?.ranges ?? null, before: raw.offer ? raw.offer.before : raw } });

/** Saisie modifiée à la main : l'offre garde son nom, et le dit si ses prix ont changé. */
export const editOffer = (offer, raw) => ({ ...raw, ...(offer ? { offer: offer.manual ? offer : { ...offer, modified: true } } : {}) });

/** Tarif d'avant la première offre choisie. */
export const withoutOffer = (raw) => raw.offer?.before ?? EMPTY;

/** Heures creuses du compteur connues malgré l'offre choisie, ou null ; `tariff` : tarif actuel complet. */
export function meterRanges(raw, tariff, usual) {
  const { offer } = raw;
  if (!offer) return tariff?.kind === 'hchp' ? tariff.ranges : tariff?.kind === 'rules' ? tariff.rules.find((r) => /creuse/i.test(r.label) && r.when.ranges)?.when.ranges ?? null : null;
  // Les plages posées par défaut avec l'offre ne sont pas celles du compteur, sauf si elles ont été changées
  if (tariff?.kind === 'hchp' && (offer.ranges || formatRanges(tariff.ranges) !== formatRanges(parseRanges(usual)))) return tariff.ranges;
  return offer.ranges ? parseRanges(offer.ranges) : null;
}

/** Les mesures sortent-elles du calendrier des couleurs (Tempo) gardé avec le tarif ? */
export function calendarMisses(tariff, points) {
  const c = tariff?.calendar;
  if (!c?.to || !points?.length) return false;
  const iso = (d) => d.toISOString().slice(0, 10);
  return iso(points[0].t) < c.from || iso(new Date(points.at(-1).t.getTime() - 60_000)) > c.to;
}
