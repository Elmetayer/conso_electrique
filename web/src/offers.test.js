import { describe, expect, it } from 'vitest';
import { offerCondition, offerPowers, offerTariff, rankOffers, yearlyBill, yearlyUse } from './offers.js';

const RANGES = [[1320, 360]]; // 22 h - 6 h
/** Deux jours au pas de 30 min : 2 000 W en heures creuses, 1 000 W sinon (mesures en fin d'intervalle). */
const points = Array.from({ length: 96 }, (_, i) => {
  const t = new Date(Date.UTC(2026, 0, 5, 0, 30) + i * 1_800_000);
  const start = new Date(t.getTime() - 1_800_000).getUTCHours();
  return { t, v: start >= 22 || start < 6 ? 2000 : 1000 };
});
const data = {
  offres: [
    { f: 'A', o: 'Chère', kva: 6, opt: 'base', abo: 15, base: 0.25 },
    { f: 'B', o: 'Nuit', kva: 6, opt: 'hchp', abo: 16, hp: 0.2, hc: 0.1 },
    { f: 'C', o: 'Neuf', kva: 9, opt: 'base', abo: 19, base: 0.1 },
  ],
  trv: [{ kva: 6, opt: 'base', abo: 15, base: 0.2 }],
};

describe('offres du marché', () => {
  const use = yearlyUse(points, RANGES);
  it('ramène la consommation à une année', () => {
    expect(use.days).toBeCloseTo(2);
    expect(use.kwh).toBeCloseTo(32 * 365); // 8 h × 2 kW + 16 h × 1 kW par jour
    expect(use.hcShare).toBeCloseTo(0.5);
  });
  it('compte l\'abonnement dans la facture', () => {
    expect(yearlyBill(data.offres[1], use)).toEqual({ energy: expect.closeTo(32 * 365 * 0.15), subscription: 192, total: expect.closeTo(1752 + 192) });
  });
  it('classe les offres de la puissance choisie et donne l\'écart au tarif réglementé', () => {
    const { offers } = rankOffers(data, { kva: 6, use });
    expect(offers.map((o) => o.o)).toEqual(['Nuit', 'Chère']);
    expect(offers[1].gap).toBeCloseTo(32 * 365 * 0.05);
    expect(offers[0].gap).toBeNull(); // pas de barème HC/HP dans l'exemple
    expect(rankOffers(data, { kva: 6, use, option: 'base' }).offers).toHaveLength(1);
    expect(offerPowers(data)).toEqual([6, 9]);
  });
  it('écarte par défaut les offres à conditions particulières', () => {
    const cond = (o) => offerCondition({ o });
    expect(cond('FLEXIBILITE - NUIT & WEEK-END')).toMatch(/heures creuses/);
    expect(cond("ELEC'CAR 1 AN")).toMatch(/véhicule/);
    expect(cond('PARTICULIER AVEC CENTRALE PHOTOVOLTAÏQUE')).toMatch(/solaires/);
    expect(cond('OFFRE HEURES ECO ELECTRICITÉ')).toBe('');
    const more = { ...data, offres: [...data.offres, { f: 'D', o: 'VERT ÉLECTRIQUE AUTO', kva: 6, opt: 'base', abo: 1, base: 0.01 }] };
    expect(rankOffers(more, { kva: 6, use }).offers).toHaveLength(2);
    expect(rankOffers(more, { kva: 6, use, special: true }).offers).toHaveLength(3);
  });
  it('donne un tarif utilisable par le reste de l\'application', () => {
    expect(offerTariff(data.offres[0], RANGES)).toEqual({ kind: 'base', base: 0.25, ranges: [] });
    expect(offerTariff(data.offres[1], RANGES)).toEqual({ kind: 'hchp', hp: 0.2, hc: 0.1, ranges: RANGES });
  });
});
