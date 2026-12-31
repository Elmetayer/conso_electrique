// Tempo, dont le prix change selon le jour, devient un tarif à règles (tariff-rules.js), valorisé mesure par mesure.
// Ses couleurs et son barème sont copiés chaque jour dans la branche « donnees » (server/tempo_archive.py).
//
// Offres à prix dynamique : les noms des fournisseurs viennent chaque semaine de la fiche du Médiateur national de
// l'énergie, qui n'en donne pas les prix. Aucun prix n'est recopié à la main ici : l'application cite ces fournisseurs
// et propose à l'utilisateur de saisir leurs prix.

import { attachTariff, summarizeTariff } from './tariff.js';

const VAT = 1.2;

/**
 * Fournisseurs d'offres dynamiques « pures » selon le Médiateur. Copie de secours : la liste à jour est lue chaque
 * semaine sur sa fiche (server/dynamiques_archive.py) et chargée par fetchDynamics, au même format.
 */
export const DYNAMIC_LIST = {
  url: 'https://www.energie-info.fr/fiche_pratique/quest-ce-quune-offre-a-tarification-dynamique/',
  maj: '2026-02-10', lu: '2026-12-31',
  fournisseurs: [
    { nom: 'FRANK', site: 'https://www.frankenergie.fr/fr/tarification-dynamique' },
    { nom: 'SOBRY', site: 'https://www.sobry.co/particulier' },
  ],
};

/** Tarif de départ d'une offre dynamique à saisir : prix spot + TVA, et la part fixe laissée vide (donc incomplet). */
export const blankDynamic = (name) => ({
  kind: 'rules', name, dayStart: 0, rules: [], label: 'Tout le temps', price: { spot: VAT, add: '' },
});

const iso = (d) => d.toISOString().slice(0, 10);
const DAY = 86_400_000;

/** Tarif Tempo sur la période des mesures, ou null si le calendrier ne la couvre pas. */
export function tempoTariff(tempo, points) {
  // La nuit appartient à la couleur de la veille : il faut aussi le jour d'avant
  const from = iso(new Date(points[0].t.getTime() - DAY)); const to = iso(new Date(points.at(-1).t.getTime() - 60_000));
  if (from < tempo.debut || to > tempo.fin) return null;
  const night = [[1320, 360]]; // heures creuses Tempo : 22 h - 6 h partout
  const p = tempo.prix;
  return {
    kind: 'rules', name: 'Tempo', dayStart: 360,
    calendar: { default: 'bleu', days: Object.fromEntries(Object.entries(tempo.jours).filter(([d]) => d >= from && d <= to)) },
    rules: [
      { label: 'Rouge, heures creuses', when: { colors: ['rouge'], ranges: night }, price: p.rouge.hc },
      { label: 'Rouge, heures pleines', when: { colors: ['rouge'] }, price: p.rouge.hp },
      { label: 'Blanc, heures creuses', when: { colors: ['blanc'], ranges: night }, price: p.blanc.hc },
      { label: 'Blanc, heures pleines', when: { colors: ['blanc'] }, price: p.blanc.hp },
      { label: 'Bleu, heures creuses', when: { ranges: night }, price: p.bleu.hc },
    ],
    label: 'Bleu, heures pleines', price: p.bleu.hp,
  };
}

/**
 * Offres à règles pour une puissance : { f, o, kva, opt: 'rules', abo, avg, detail, tariff }, où `avg` est le prix
 * moyen du kWh sur les mesures. Aujourd'hui, Tempo seulement.
 */
export function rulesOffers(data, tempo, { kva, points }) {
  const out = [];
  const add = (o, tariff) => {
    const s = summarizeTariff(attachTariff(points, tariff), tariff);
    if (s) out.push({ kva, opt: 'rules', vert: false, ...o, avg: s.avgPrice, tariff: { ...tariff, subscription: o.abo } });
  };
  const abo = data.tempo?.[kva];
  const calendar = tempo?.kva.includes(kva) && abo && tempoTariff(tempo, points);
  if (calendar) add({ f: 'EDF', o: 'TEMPO', abo, detail: 'prix selon la couleur du jour' }, calendar);
  return out;
}
