import { describe, expect, it } from 'vitest';
import { attachCo2, demoCo2, parseCo2Records, summarizeCo2 } from './co2.js';
import { aggregate, marginals, parseTimestamp } from './data.js';
import { fmtCo2 } from './charts.js';
import { demoPoints } from './demo.js';

const at = (s) => parseTimestamp(s).getTime();
const rec = (date_heure, taux_co2) => ({ date_heure, taux_co2 });

describe('parseCo2Records', () => {
  it('prolonge une valeur à la demi-heure sur ses deux quarts d’heure', () => {
    const m = parseCo2Records([rec('2026-10-20T10:00:00+02:00', 20), rec('2026-10-20T10:30:00+02:00', 30)]);
    expect(m.get(at('2026-10-20 10:15'))).toBe(20);
    expect(m.get(at('2026-10-20 10:45'))).toBe(30);
    expect(m.has(at('2026-10-20 11:00'))).toBe(false);
  });
  it('garde les quarts d’heure publiés et ignore les valeurs absentes', () => {
    const m = parseCo2Records([rec('2026-11-20T10:00:00+01:00', 20), rec('2026-11-20T10:15:00+01:00', 24), rec('2026-11-20T10:30:00+01:00', null)]);
    expect([...m.values()]).toEqual([20, 24]);
  });
  it('moyenne l’heure doublée du passage à l’heure d’hiver', () => {
    const m = parseCo2Records([rec('2026-10-25T02:00:00+02:00', 10), rec('2026-10-25T02:00:00+01:00', 20)]);
    expect(m.get(at('2026-10-25 02:00'))).toBe(15);
  });
});

describe('attachCo2, aggregate et summarizeCo2', () => {
  // mesures Linky (fin d'intervalle) : 2 000 W de 10:00 à 10:30, 1 000 W de 10:30 à 11:00, puis 1 000 W sans intensité
  const points = [['10:30', 2000], ['11:00', 1000], ['11:30', 1000]].map(([h, v]) => ({ t: parseTimestamp(`2026-11-20 ${h}`), v }));
  const co2 = attachCo2(points, parseCo2Records([
    rec('2026-11-20T10:00:00+01:00', 20), rec('2026-11-20T10:15:00+01:00', 40), rec('2026-11-20T10:30:00+01:00', 50),
  ]));
  it('donne à chaque mesure l’intensité de l’intervalle qu’elle termine', () => {
    expect(co2.map((p) => p.g)).toEqual([30, 50, null]);
  });
  it('somme les émissions par case : énergie × intensité', () => {
    const rows = aggregate(co2, { step: 60, metric: 'co2', agg: 'max', cap: 10 });
    expect(rows).toHaveLength(1); // la case sans intensité est omise
    expect(rows[0]).toMatchObject({ slot: 10, metric: 'co2', capped: false });
    expect(rows[0].raw).toBeCloseTo(1 * 30 + 0.5 * 50);
    expect(rows[0].kWh).toBeCloseTo(1.5);
    expect(marginals(rows).byDay[0].value).toBeCloseTo(55);
  });
  it('totalise et pondère l’intensité par la consommation', () => {
    const s = summarizeCo2(co2);
    expect(s.grams).toBeCloseTo(55);
    expect(s.intensity).toBeCloseTo(55 / 1.5);
    expect(s.coverage).toBeCloseTo(2 / 3);
    expect(summarizeCo2(attachCo2(points, new Map()))).toBeNull();
  });
  it('couvre toutes les données d’exemple', () => {
    const pts = demoPoints({ days: 30 });
    expect(summarizeCo2(attachCo2(pts, demoCo2(pts))).coverage).toBe(1);
  });
});

it('fmtCo2 passe en kg à partir de 1 000 g', () => {
  expect(fmtCo2(12.34)).toBe('12,3 g CO₂');
  expect(fmtCo2(640)).toBe('640 g CO₂');
  expect(fmtCo2(1500)).toBe('1,50 kg CO₂');
});
