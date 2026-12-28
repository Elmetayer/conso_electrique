import { describe, expect, it } from 'vitest';
import { parseTimestamp } from './data.js';
import { parseRecords } from './eco2mix.js';
import { comparePeaks } from './peak.js';
import { attachTension } from './tension.js';

/** Un jour de mesures au pas `step` : v = 100 W sauf `peak`, nat = 50 GW sauf `nat` (heures décimales de début de créneau). */
function day(iso, { peak, nat, step = 30, w = 3000 }) {
  const t0 = parseTimestamp(`${iso} 00:00`).getTime();
  return Array.from({ length: 1440 / step }, (_, i) => {
    const h = (i * step) / 60;
    return { t: new Date(t0 + (i + 1) * step * 60_000), v: h === peak ? w : 100, nat: h === nat ? 80_000 : 50_000 };
  });
}

describe('comparePeaks', () => {
  it('donne le créneau de chaque pic et le décalage', () => {
    const c = comparePeaks(day('2026-12-01', { peak: 20.5, nat: 19 }));
    expect(c).toEqual({ width: 30, mine: { min: 1230, value: 3000 }, national: { min: 1140, value: 80_000 }, gap: 90, days: 1, closeDays: 0,
      daily: [{ date: '2026-12-01', mine: 1230, national: 1140 }] });
    expect(comparePeaks(day('2026-12-01', { peak: 8, nat: 19 })).gap).toBe(-660);
  });
  it('prend le décalage le plus court sur 24 heures', () => {
    expect(comparePeaks(day('2026-12-01', { peak: 1, nat: 19 })).gap).toBe(360);
    expect(comparePeaks(day('2026-12-01', { peak: 23.5, nat: 0 })).gap).toBe(-30);
    expect(comparePeaks(day('2026-12-01', { peak: 7, nat: 19 })).gap).toBe(720);
  });
  it('retient le pic habituel, pas un pic isolé, et compte les jours à 1 h près', () => {
    const c = comparePeaks([
      ...day('2026-12-01', { peak: 20, nat: 19 }),
      ...day('2026-12-02', { peak: 20, nat: 19 }),
      ...day('2026-12-03', { peak: 12, nat: 19, w: 5000 }),
    ]);
    expect(c.mine.min).toBe(1200);
    expect([c.days, c.closeDays]).toEqual([3, 2]);
    expect(c.daily.map((d) => [d.date.slice(8), d.mine, d.national])).toEqual([['01', 1200, 1140], ['02', 1200, 1140], ['03', 720, 1140]]);
  });
  it('ignore les mesures sans consommation nationale et les journées incomplètes', () => {
    const pts = [...day('2026-12-01', { peak: 19, nat: 19 }), ...day('2026-12-02', { peak: 3, nat: 19, w: 9000 }).map((p) => ({ ...p, nat: null })),
      ...day('2026-12-03', { peak: 19, nat: 19 }).slice(0, 40)];
    const c = comparePeaks(pts);
    expect([c.gap, c.days, c.closeDays]).toEqual([0, 1, 1]);
    expect(comparePeaks(pts.map((p) => ({ ...p, nat: null })))).toBeNull();
    expect(comparePeaks(pts.map((p) => ({ ...p, v: 0 })))).toBeNull(); // logement sans consommation
  });
  it('regroupe les pas fins par demi-heure et garde le pas horaire', () => {
    expect(comparePeaks(day('2026-12-01', { peak: 20.5, nat: 19, step: 10 }))).toMatchObject({ width: 30, gap: 90 });
    expect(comparePeaks(day('2026-12-01', { peak: 20, nat: 19, step: 60 }))).toMatchObject({ width: 60, gap: 60, closeDays: 1 });
  });
});

it('attachTension moyenne la consommation nationale sur l’intervalle que la mesure termine', () => {
  const load = parseRecords([
    { date_heure: '2026-12-01T18:00:00+01:00', consommation: 60_000 }, { date_heure: '2026-12-01T18:15:00+01:00', consommation: 62_000 },
    { date_heure: '2026-12-01T18:30:00+01:00', consommation: null },
  ], 'consommation');
  const pts = ['18:30', '19:00'].map((h) => ({ t: parseTimestamp(`2026-12-01 ${h}`), v: 1 }));
  expect(attachTension(pts, { load }).map((p) => p.nat)).toEqual([61_000, null]);
});
