// Offres dont le prix change selon le jour ou le marché : Tempo et prix dynamique. Elles deviennent des
// tarifs à règles (tariff-rules.js), valorisés mesure par mesure.
//
// Tempo : couleurs et barème copiés chaque jour dans la branche « donnees » (server/tempo_archive.py).
// Prix dynamique : les noms des fournisseurs viennent chaque semaine de la fiche du Médiateur national de l'énergie,
// qui tient ces offres à part de son comparateur et n'en donne pas les prix. Les prix de Sobry sont relevés à la main
// dans sa grille officielle, avec sa date : à mettre à jour quand il en publie une nouvelle. Ceux des autres
// fournisseurs de la liste ne sont pas repris : l'application les cite et propose de les saisir.

import { attachTariff, summarizeTariff } from './tariff.js';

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
/** Fournisseurs dont les prix sont repris ici (SOBRY, plus bas). */
const PRICED = ['sobry'];

/** Sépare les fournisseurs de la liste : prix repris ici, ou à saisir à la main. */
export function splitDynamics(list) {
  const known = (f) => PRICED.some((n) => f.nom.toLowerCase().split(/[^a-z0-9]+/).includes(n));
  return { priced: list.fournisseurs.filter(known), manual: list.fournisseurs.filter((f) => !known(f)) };
}

/** Tarif de départ d'une offre dynamique à saisir : prix spot + TVA, et la part fixe laissée vide (donc incomplet). */
export const blankDynamic = (name) => ({
  kind: 'rules', name, dayStart: 0, rules: [], label: 'Tout le temps', price: { spot: VAT, add: '' },
});

const VAT = 1.2;
const WINTER = [11, 12, 1, 2, 3]; // saison haute du TURPE

/** Grille Sobry « Particuliers », €/kWh et €/mois TTC, acheminement CU4 (4 plages). */
export const SOBRY = {
  effet: '2026-11-01',
  url: 'https://asset.sobry.co/sobry-legal-documents/grille-tarifaire/grille-tarifaire-sobry.pdf',
  turpe: { winterHp: 0.09264, winterHc: 0.04908, summerHp: 0.02052, summerHc: 0.0144 },
  excise: 0.036744,
  compliance: 0.018 + 0.006, // certificats d'économies d'énergie + mécanisme de capacité, hors plafond
  plans: [
    { o: 'SOFLEX', margin: 0.0096 + 0.0024, cap: 0.84, abo: { 3: 11.9, 6: 19.84, 9: 26.05, 12: 31.66, 15: 36.91, 18: 41.94, 24: 51.5, 30: 60.64, 36: 69.48 } },
    { o: 'STANDARD', margin: 0, cap: null, abo: { 3: 12.5, 6: 21.04, 9: 29.56, 12: 38.09, 15: 46.61, 18: 55.14 } },
  ],
};

/** Tarif à règles d'une offre Sobry ; `ranges` : heures creuses du compteur. */
export function sobryTariff(plan, ranges) {
  // Spot (HT, donc + TVA) + acheminement + accise, plafonnés ensemble ; conformité et marge s'ajoutent toujours
  const extra = SOBRY.compliance + plan.margin;
  const price = (turpe) => ({
    spot: VAT, add: +(turpe + SOBRY.excise + extra).toFixed(6),
    ...(plan.cap ? { max: +(plan.cap + extra).toFixed(6) } : {}),
  });
  const t = SOBRY.turpe;
  return {
    kind: 'rules', name: `Sobry ${plan.o}`, dayStart: 0,
    rules: [
      { label: 'Hiver, heures creuses', when: { months: WINTER, ranges }, price: price(t.winterHc) },
      { label: 'Hiver, heures pleines', when: { months: WINTER }, price: price(t.winterHp) },
      { label: 'Été, heures creuses', when: { ranges }, price: price(t.summerHc) },
    ],
    label: 'Été, heures pleines', price: price(t.summerHp),
  };
}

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
 * moyen du kWh sur les mesures. Le prix dynamique demande le prix spot (`p`) d'au moins 90 % des mesures.
 */
export function rulesOffers(data, tempo, { kva, ranges, points }) {
  const out = [];
  const add = (o, tariff) => {
    const s = summarizeTariff(attachTariff(points, tariff), tariff);
    if (s) out.push({ kva, opt: 'rules', vert: false, ...o, avg: s.avgPrice, tariff: { ...tariff, subscription: o.abo } });
  };
  const abo = data.tempo?.[kva];
  const calendar = tempo?.kva.includes(kva) && abo && tempoTariff(tempo, points);
  if (calendar) add({ f: 'EDF', o: 'TEMPO', abo, detail: 'prix selon la couleur du jour' }, calendar);
  if (points.filter((x) => x.p != null).length >= 0.9 * points.length) {
    for (const plan of SOBRY.plans) {
      if (plan.abo[kva]) add({ f: 'Sobry', o: plan.o, abo: plan.abo[kva], detail: 'prix dynamique, hors CTA' }, sobryTariff(plan, ranges));
    }
  }
  return out;
}
