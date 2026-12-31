import { describe, expect, it } from 'vitest';
import { parseTimestamp } from './data.js';
import { attachTariff, formatRanges, hcMinutesPerDay, hcSegments, normalizeTariff, parseRanges, summarizeTariff } from './tariff.js';

const T = (s) => parseTimestamp(s);
// Une journée au pas de 30 min, 1 kW constant ; prix spot 50 €/MWh la nuit (0 h – 6 h), 150 sinon
function day(date = '2026-11-19') {
  const pts = [];
  for (let k = 1; k <= 48; k++) {
    const start = (k - 1) / 2;
    pts.push({ t: new Date(T(`${date} 00:00`).getTime() + k * 1_800_000), v: 1000, p: start < 6 ? 50 : 150 });
  }
  return pts;
}

describe('parseRanges', () => {
  it('lit les formats courants, plages passant minuit comprises', () => {
    expect(parseRanges('22:00-06:00')).toEqual([[1320, 360]]);
    expect(parseRanges('1h30 - 7h30 ; 12h30-14h30')).toEqual([[90, 450], [750, 870]]);
    expect(parseRanges('22h à 6h')).toEqual([[1320, 360]]);
    expect(parseRanges('23-24')).toEqual([[1380, 0]]);
  });
  it('refuse une plage illisible ou vide', () => {
    expect(parseRanges('')).toBeNull();
    expect(parseRanges('22:00')).toBeNull();
    expect(parseRanges('25:00-06:00')).toBeNull();
    expect(parseRanges('06:00-06:00')).toBeNull();
  });
  it('formate et compte les minutes', () => {
    expect(formatRanges([[1320, 360], [750, 870]])).toBe('22:00-06:00 ; 12:30-14:30');
    expect(hcMinutesPerDay([[1320, 360]])).toBe(480);
    expect(hcMinutesPerDay([[90, 450], [750, 870]])).toBe(480);
  });
});

describe('normalizeTariff', () => {
  it('base ou HC/HP complets, sinon null', () => {
    expect(normalizeTariff({ kind: 'base', base: 0.2 })).toEqual({ kind: 'base', base: 0.2, ranges: [] });
    expect(normalizeTariff({ kind: 'hchp', hp: 0.25, hc: 0.18, ranges: '22-6' })).toEqual({ kind: 'hchp', hp: 0.25, hc: 0.18, ranges: [[1320, 360]] });
    expect(normalizeTariff({ kind: 'hchp', hp: 0.25, hc: null, ranges: '22-6' })).toBeNull();
    expect(normalizeTariff({ kind: 'base', base: null })).toBeNull();
  });
});

describe('attachTariff et summarizeTariff', () => {
  const hchp = { kind: 'hchp', hp: 0.25, hc: 0.15, ranges: [[1320, 360]] };

  it('prix de chaque demi-heure selon la plage (fin d’intervalle)', () => {
    const pts = attachTariff(day(), hchp);
    expect(pts[0].tp).toBe(0.15); // 0 h – 0 h 30
    expect(pts[11].tp).toBe(0.15); // 5 h 30 – 6 h
    expect(pts[12].tp).toBe(0.25); // 6 h – 6 h 30
    expect(pts[44].tp).toBe(0.15); // 22 h – 22 h 30
    expect(pts[43].hc).toBe(0);
  });

  it('demi-heure à cheval sur une limite : au prorata', () => {
    const pts = attachTariff(day(), { ...hchp, ranges: [[1335, 375]] }); // 22 h 15 – 6 h 15
    expect(pts[44].hc).toBeCloseTo(0.5, 9);
    expect(pts[44].tp).toBeCloseTo(0.2, 9);
    expect(pts[12].tp).toBeCloseTo(0.2, 9);
  });

  it('bilan : 8 h en HC sur 24 h de conso constante', () => {
    const t = summarizeTariff(attachTariff(day(), hchp), hchp);
    expect(t.energyKWh).toBeCloseTo(24, 9);
    expect(t.hcKWh).toBeCloseTo(8, 9);
    expect(t.cost).toBeCloseTo(8 * 0.15 + 16 * 0.25, 9);
    expect(t.avgPrice).toBeCloseTo(t.cost / 24, 9);
    expect(t.hcShare).toBeCloseTo(1 / 3, 9);
    // prix capté spot : HC = 6 h à 50 + 2 h à 150 ; HP = 150
    expect(t.capturedHc).toBeCloseTo((6 * 50 + 2 * 150) / 8, 9);
    expect(t.capturedHp).toBeCloseTo(150, 9);
  });

  it('option base : un seul prix', () => {
    const base = { kind: 'base', base: 0.2, ranges: [] };
    const t = summarizeTariff(attachTariff(day(), base), base);
    expect(t.cost).toBeCloseTo(24 * 0.2, 9);
    expect(t.hcKWh).toBe(0);
  });

  it('sans tarif : rien', () => {
    expect(summarizeTariff(attachTariff(day(), null), null)).toBeNull();
  });
});

describe('hcSegments', () => {
  it('coupe à minuit et fusionne les plages qui se touchent', () => {
    expect(hcSegments([[1320, 360]])).toEqual([[0, 360], [1320, 1440]]);
    expect(hcSegments([[750, 870], [840, 900]])).toEqual([[750, 900]]);
  });
});
