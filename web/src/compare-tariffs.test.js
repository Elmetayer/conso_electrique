import { describe, expect, it } from 'vitest';
import { compareTariffs } from './compare-tariffs.js';

/** Deux jours au pas de 30 min, 1 kW, prix spot 100 €/MWh. */
const points = Array.from({ length: 96 }, (_, i) => ({ t: new Date(Date.UTC(2026, 0, 6, 0, 30) + i * 1_800_000), v: 1000, p: 100 }));
const base = { kind: 'base', base: 0.2, ranges: [] };
const spot = { kind: 'rules', dayStart: 0, rules: [], label: 'x', price: { spot: 1.2, add: 0.1 } };

describe('comparaison de deux tarifs', () => {
  it('même énergie, factures et part fixe de chacun', () => {
    const r = compareTariffs(points, [base, spot]);
    expect(r).toMatchObject({ days: 2, kwh: 48 });
    expect(r.sides[0].cost).toBeCloseTo(9.6);
    expect(r.sides[1].avg).toBeCloseTo(0.22);
    expect(r.sides[0].fixed).toBeCloseTo(0.08); // 0,20 − 0,10 € de marché × 1,2 de TVA
    expect(r.sides[1].fixed).toBeCloseTo(0.1);
  });
  it('écarte pour les deux les mesures qu\'un seul sait chiffrer', () => {
    const holes = points.map((x, i) => (i < 48 ? { ...x, p: null } : x));
    const r = compareTariffs(holes, [base, spot]);
    expect(r.kwh).toBe(24);
    expect(r.sides[0].cost).toBeCloseTo(4.8);
    const none = points.map((x) => ({ ...x, p: null }));
    expect(compareTariffs(none, [base, spot])).toBeNull();
    expect(compareTariffs(none, [base, base]).sides[0].fixed).toBeNull();
  });
});
