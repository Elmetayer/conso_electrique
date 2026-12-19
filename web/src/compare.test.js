import { describe, expect, it } from 'vitest';
import { parseTimestamp } from './data.js';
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
