import { describe, expect, it } from 'vitest';
import { marginals, parseTimestamp } from './data.js';
import { compareProfile, comparePoints, deltaRows, isNight } from './compare.js';

// Courbe au pas de 30 min : `fn(heure)` donne la puissance (W) ; mesures horodatées en fin d'intervalle
function curve(day, nDays, fn) {
  const pts = [];
  const t0 = parseTimestamp(`${day} 00:00`).getTime();
  for (let i = 1; i <= nDays * 48; i++) {
    const t = new Date(t0 + i * 30 * 60_000);
    pts.push({ t, v: fn(((i - 1) % 48) / 2) });
  }
  return pts;
}

describe('comparePoints', () => {
  it('ne garde que les créneaux communs et compte les jours d’un seul côté', () => {
    const a = curve('2026-01-01', 3, () => 1000);
    const b = curve('2026-01-02', 3, () => 1500);
    const c = comparePoints(a, b, { step: 60 });
    expect(c.days).toBe(2);
    expect(c.from).toBe('2026-01-02');
    expect(c.to).toBe('2026-01-03');
    expect(c.onlyA).toBe(1);
    expect(c.onlyB).toBe(1);
    expect(c.a).toHaveLength(48);
    expect(c.b).toHaveLength(48);
    expect(c.energyA).toBeCloseTo(48); // 1 kW × 48 h
    expect(c.energyB).toBeCloseTo(72);
    expect(c.delta.every((r) => r.raw === 500 && r.a === 1000 && r.b === 1500)).toBe(true);
  });

  it('renvoie null sans créneau commun', () => {
    expect(comparePoints(curve('2026-01-01', 1, () => 1), curve('2026-02-01', 1, () => 1))).toBeNull();
  });

  it('calcule la part de nuit (22 h – 6 h) et une échelle de couleur commune', () => {
    const a = curve('2026-01-01', 2, (h) => (h >= 22 || h < 6 ? 3000 : 1000));
    const b = curve('2026-01-01', 2, () => 2000);
    const c = comparePoints(a, b, { step: 60 });
    expect(c.nightA).toBeCloseTo((8 * 3) / (8 * 3 + 16 * 1));
    expect(c.nightB).toBeCloseTo(8 / 24);
    expect(c.peakA.w).toBe(3000);
    expect(c.peakA.t.toISOString()).toBe('2026-01-01T00:30:00.000Z'); // première mesure à 3 000 W
    expect(c.peakB.w).toBe(2000);
    expect(c.baseA).toBe(1000);
    expect(c.baseB).toBe(2000);
    expect(c.rushA).toMatchObject({ slot: 0, step: 60, w: 3000 }); // premier créneau à 3 000 W
    expect(c.bMoreShare).toBeCloseTo(16 / 24); // B (2 kW) dépasse A le jour (1 kW), pas la nuit (3 kW)
    expect(c.colorMax).toBe(3000);
    expect(comparePoints(a, b, { step: 60, cap: 2500 }).colorMax).toBe(2500);
  });

  it('énergies et écart moyen calculés en moyenne même si la heatmap affiche le maximum', () => {
    const a = curve('2026-01-01', 1, (h) => (h % 1 ? 2000 : 0)); // 0 puis 2000 W dans chaque heure
    const b = curve('2026-01-01', 1, () => 1000);
    const c = comparePoints(a, b, { step: 60, agg: 'max' });
    expect(c.a[0].raw).toBe(2000);
    expect(c.meanA[0].raw).toBe(1000);
    expect(c.energyA).toBeCloseTo(24);
    expect(c.deltaMean.every((r) => r.raw === 0)).toBe(true);
    expect(c.delta.every((r) => r.raw === -1000)).toBe(true);
  });
});

describe('comparePoints en CO2', () => {
  // 1 kW pour A et 2 kW pour B toute la journée ; 50 g/kWh la nuit de A, 20 sinon ; pas d'intensité le 3 janvier
  const g = (pts) => pts.map((p) => {
    const s = new Date(p.t.getTime() - 60_000);
    return { ...p, g: s.getUTCDate() === 3 ? null : s.getUTCHours() < 6 ? 50 : 20 };
  });
  const a = g(curve('2026-01-01', 3, () => 1000));
  const b = g(curve('2026-01-02', 3, (h) => (h < 6 ? 0 : 2000)));
  const c = comparePoints(a, b, { step: 60, agg: 'max', cap: 10, metric: 'co2' });
  it('totalise en grammes sur les créneaux communs qui ont une intensité', () => {
    expect(c.days).toBe(1); // le 2 janvier
    expect(c.totalA).toBeCloseTo(6 * 50 + 18 * 20);
    expect(c.totalB).toBeCloseTo(18 * 2 * 20);
    expect(c.energyA).toBeCloseTo(24);
    expect(c.energyB).toBeCloseTo(36);
    expect(c.nightA).toBeCloseTo((6 * 50 + 2 * 20) / 660);
  });
  it('ignore agrégation et plafond, et compte les jours d’un seul côté sur les mesures', () => {
    expect(c.colorMax).toBe(50);
    expect(c.a.some((r) => r.capped)).toBe(false);
    expect([c.onlyA, c.onlyB]).toEqual([1, 1]);
  });
  it('écart et profil en grammes', () => {
    expect(c.delta[0]).toMatchObject({ metric: 'deltaCo2', raw: -50, a: 50, b: 0 });
    expect(marginals(c.deltaMean).byDay[0].value).toBeCloseTo(60);
    expect(compareProfile(c.meanA, c.meanB).find((x) => x.who === 'B' && x.slot === 12).g).toBeCloseTo(40);
  });
});

describe('deltaRows et compareProfile', () => {
  const row = (date, slot, raw) => ({ date, slot, step: 60, raw, value: raw });
  it('écart B − A case par case', () => {
    const d = deltaRows([row('2026-01-01', 0, 100), row('2026-01-01', 1, 50)], [row('2026-01-01', 1, 80)]);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ slot: 1, raw: 30, metric: 'delta', a: 50, b: 80 });
  });
  it('profil : kW moyen et part de l’énergie par créneau', () => {
    const p = compareProfile([row('d1', 0, 1000), row('d2', 0, 3000), row('d1', 1, 2000), row('d2', 1, 2000)], [row('d1', 0, 500)]);
    const a0 = p.find((x) => x.who === 'A' && x.slot === 0);
    expect(a0.kw).toBe(2);
    expect(a0.share).toBe(50);
    expect(p.find((x) => x.who === 'B').share).toBe(100);
  });
  it('isNight', () => {
    expect(isNight({ slot: 22, step: 60 })).toBe(true);
    expect(isNight({ slot: 5, step: 60 })).toBe(true);
    expect(isNight({ slot: 12, step: 30 })).toBe(false); // 6 h
  });
});
