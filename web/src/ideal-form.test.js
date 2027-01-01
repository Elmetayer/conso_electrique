import { describe, expect, it } from 'vitest';
import { EXCISE, fixedLines } from './ideal-form.js';
import { chooseFound } from './offer-choice.js';

describe('détail du coût fixe ajouté', () => {
  it('prix payé − marché = coût fixe, puis sa répartition', () => {
    const l = fixedLines({ days: 365, kwh: 1000, fixed: 0.12 }, 200);
    expect(l.map((x) => +x.perKWh.toFixed(4))).toEqual([0.2, -0.08, 0.12, 0.0367, 0.0833]);
    expect(l[2].perYear).toBeCloseTo(120);
    expect(l[3].perKWh + l[4].perKWh).toBeCloseTo(0.12);
  });
  it('saisi : pas de déduction ; trop bas : pas de répartition', () => {
    expect(fixedLines({ days: 10, kwh: 100, fixed: 0.1 }, null)).toHaveLength(3);
    expect(fixedLines({ days: 10, kwh: 100, fixed: EXCISE.value / 2 }, null)).toHaveLength(1);
  });
});

describe('prix idéal repris comme tarif', () => {
  const t = { kind: 'rules', rules: [], price: 0.2 };
  it('garde le nom et la saisie d\'avant, même après deux reprises', () => {
    const before = { kind: 'base', base: '0,2' };
    const a = chooseFound(chooseFound(before, 'A', t), 'B', t);
    expect(a).toMatchObject({ kind: 'rules', rules: t, offer: { name: 'B', before } });
  });
});
