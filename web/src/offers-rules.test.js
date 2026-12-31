import { describe, expect, it } from 'vitest';
import { DYNAMIC_LIST, SOBRY, blankDynamic, rulesOffers, sobryTariff, splitDynamics, tempoTariff } from './offers-rules.js';
import { rankOffers, yearlyUse } from './offers.js';
import { attachTariff, normalizeTariff } from './tariff.js';

const NIGHT = [[1320, 360]];
/** Deux jours de janvier au pas de 30 min, 1 kW, prix spot constant. */
const points = Array.from({ length: 96 }, (_, i) => ({ t: new Date(Date.UTC(2026, 0, 6, 0, 30) + i * 1_800_000), v: 1000, p: 100 }));
const at = (pts, iso) => pts.find((x) => x.t.toISOString().startsWith(iso)).tp;
const tempo = {
  debut: '2026-01-01', fin: '2026-01-31', jours: { '2026-01-06': 'rouge' }, kva: [6, 9],
  prix: { bleu: { hp: 0.16, hc: 0.13 }, blanc: { hp: 0.19, hc: 0.15 }, rouge: { hp: 0.73, hc: 0.161 } },
};
const data = { offres: [{ f: 'A', o: 'B', kva: 6, opt: 'base', abo: 15, base: 0.2 }], tempo: { 6: 15.8 }, trv: [{ kva: 6, opt: 'hchp', abo: 15, hp: 0.2, hc: 0.2 }] };

describe('Tempo', () => {
  it('suit la couleur du jour, de 6 h à 6 h', () => {
    const p = attachTariff(points, normalizeTariff(tempoTariff(tempo, points)));
    expect(at(p, '2026-01-06T03:00')).toBeCloseTo(0.13); // nuit du 5, bleue
    expect(at(p, '2026-01-06T12:00')).toBeCloseTo(0.73);
    expect(at(p, '2026-01-07T03:00')).toBeCloseTo(0.161); // nuit du 6, rouge
    expect(at(p, '2026-01-07T12:00')).toBeCloseTo(0.16);
  });
  it('n\'est pas proposé si une couleur manque', () => {
    expect(tempoTariff({ ...tempo, fin: '2026-01-06' }, points)).toBeNull();
    expect(tempoTariff({ ...tempo, debut: '2026-01-06' }, points)).toBeNull();
  });
});

describe('fournisseurs dynamiques du Médiateur', () => {
  it('sépare les prix repris ici de ceux à saisir, y compris pour un nouveau venu', () => {
    const split = (names) => splitDynamics({ fournisseurs: names.map((nom) => ({ nom })) });
    expect(split(['FRANK', 'SOBRY', 'NOUVEAU']).manual.map((f) => f.nom)).toEqual(['FRANK', 'NOUVEAU']);
    expect(split(['Sobry Énergie']).manual).toEqual([]);
    expect(splitDynamics(DYNAMIC_LIST).priced).toHaveLength(1);
  });
  it('le tarif à compléter est refusé tant que la part fixe manque', () => {
    const t = blankDynamic('FRANK');
    expect(normalizeTariff(t)).toBeNull();
    expect(normalizeTariff({ ...t, price: { ...t.price, add: 0.14 } })).not.toBeNull();
  });
});

describe('prix dynamique (Sobry)', () => {
  const [soflex, standard] = SOBRY.plans;
  it('ajoute TVA, acheminement, taxes et marge au prix spot', () => {
    const p = attachTariff(points, normalizeTariff(sobryTariff(soflex, NIGHT)));
    expect(at(p, '2026-01-06T12:00')).toBeCloseTo(0.12 + 0.09264 + 0.036744 + 0.024 + 0.012, 6);
    expect(at(p, '2026-01-06T03:00')).toBeCloseTo(0.12 + 0.04908 + 0.036744 + 0.024 + 0.012, 6);
    const july = points.map((x) => ({ ...x, t: new Date(x.t.getTime() + 181 * 86_400_000) }));
    expect(attachTariff(july, normalizeTariff(sobryTariff(standard, NIGHT)))[24].tp).toBeCloseTo(0.12 + 0.02052 + 0.036744 + 0.024, 6);
  });
  it('plafonne SoFlex, pas Standard', () => {
    const peak = points.map((x) => ({ ...x, p: 4000 }));
    expect(attachTariff(peak, normalizeTariff(sobryTariff(soflex, NIGHT)))[24].tp).toBeCloseTo(0.84 + 0.036, 6);
    expect(attachTariff(peak, normalizeTariff(sobryTariff(standard, NIGHT)))[24].tp).toBeGreaterThan(4.8);
  });
});

describe('classement', () => {
  const names = (o) => o.map((x) => x.o);
  it('mêle les offres à règles aux autres', () => {
    const extra = rulesOffers(data, tempo, { kva: 6, ranges: NIGHT, points });
    expect(names(extra)).toEqual(['TEMPO', 'SOFLEX', 'STANDARD']);
    const { offers } = rankOffers(data, { kva: 6, use: yearlyUse(points, NIGHT), extra });
    expect(offers).toHaveLength(4);
    const t = offers.find((o) => o.o === 'TEMPO');
    expect(t.bill.total).toBeCloseTo(24 * 365 * t.avg + 12 * 15.8);
    expect(t.gap).toBeCloseTo(t.bill.total - (24 * 365 * 0.2 + 180)); // face au réglementé heures creuses
    expect(names(rankOffers(data, { kva: 6, use: yearlyUse(points, NIGHT), extra, option: 'rules' }).offers)).not.toContain('B');
  });
  it('omet le dynamique sans prix spot, et Tempo sans calendrier', () => {
    expect(rulesOffers(data, null, { kva: 6, ranges: NIGHT, points: points.map((x) => ({ ...x, p: null })) })).toEqual([]);
  });
});
