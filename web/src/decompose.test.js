import { describe, expect, it } from 'vitest';
import { alignSeries, decompose, decompositionCsv, demoDevice, demoTemperature, fitSignal, fitTemperature, ols, partsByPeriod, partsBySlot } from './decompose.js';
import { demoPoints } from './demo.js';

const T0 = Date.UTC(2026, 0, 1);
const series = (n, step, f) => Array.from({ length: n }, (_, i) => {
  const start = new Date(T0 + i * step * 60_000);
  return { t: new Date(start.getTime() + step * 60_000), v: f(start, i) };
});
const dayOf = (d) => Math.floor((d - T0) / 86_400_000);
const noise = (i) => Math.sin(i * 12.9898) * 43758.5453 % 1; // reproductible, entre -1 et 1
const daily = (n, f) => series(n, 1440, (_, i) => f(i));
const part = (r, key) => r.parts.find((p) => p.key === key);

describe('alignSeries', () => {
  const half = series(4, 30, () => 0);
  it('moyenne un pas plus fin et répète un pas plus long', () => {
    expect(alignSeries(half, series(12, 10, (_, i) => i))).toEqual([1, 4, 7, 10]);
    expect(alignSeries(half, series(2, 60, (_, i) => i * 10))).toEqual([0, 0, 10, 10]);
  });
  it('rend null hors de la période et dans un trou', () => {
    const plug = series(6, 30, (_, i) => i).filter((_, i) => i !== 1);
    expect(alignSeries(series(7, 30, () => 0), plug)).toEqual([0, null, 2, 3, 4, 5, null]);
  });
});

describe('ols', () => {
  it('retrouve une droite et refuse un régresseur constant', () => {
    const f = ols([[0], [1], [2], [3]], [1, 3, 5, 7]);
    expect(f.coef[0]).toBeCloseTo(1); expect(f.coef[1]).toBeCloseTo(2); expect(f.r2).toBeCloseTo(1);
    expect(ols([[2], [2], [2], [2]], [1, 2, 3, 4])).toBeNull();
  });
});

describe('fitTemperature', () => {
  const year = Array.from({ length: 365 }, (_, i) => 13 - 10 * Math.cos((2 * Math.PI * i) / 365) + 2 * noise(i));
  it('retrouve le seuil et la pente du chauffage', () => {
    const f = fitTemperature(year.map((T, i) => ({ T, kWh: 8 + 2 * Math.max(0, 16 - T) + noise(i + 999) })));
    expect(f.heat.limit).toBeCloseTo(16, 0);
    expect(f.heat.slope).toBeCloseTo(2, 1);
    expect(f.base).toBeCloseTo(8, 0);
    expect(f.cool).toBeNull();
    expect(f.heat.assumed).toBe(false);
  });
  it('ajoute la climatisation quand elle se voit', () => {
    const f = fitTemperature(year.map((T, i) => ({ T, kWh: 8 + 2 * Math.max(0, 15 - T) + 1.5 * Math.max(0, T - 21) + 0.5 * noise(i + 999) })));
    expect(f.cool.limit).toBeCloseTo(21, 0);
    expect(f.cool.slope).toBeCloseTo(1.5, 0);
    expect(f.heat.slope).toBeCloseTo(2, 1);
  });
  it("ne prend pas la température maximale d'un hiver pour le seuil de chauffage", () => {
    const winter = Array.from({ length: 52 }, (_, i) => 5 + 7 * Math.sin(i / 4) + noise(i)); // de -3 à 13 °C
    const load = (limit) => winter.map((T, i) => ({ T, kWh: 10 + 2 * Math.max(0, limit - T) + 0.5 * noise(i + 999) }));
    const f = fitTemperature(load(16));
    expect(f.heat.assumed).toBe(true); expect(f.heat.limit).toBe(15); expect(f.heat.spread).toBeGreaterThan(0.1);
    const clear = fitTemperature(load(10.5)); // palier bien visible : le seuil trouvé est gardé
    expect(clear.heat.assumed).toBe(false); expect(Math.abs(clear.heat.limit - 10.5)).toBeLessThan(1);
  });
  it("trouve une petite climatisation malgré un chauffage très variable d'un jour à l'autre", () => {
    const days = year.map((T, i) => ({ T, kWh: 8 + 4 * Math.max(0, 15 - T) * (1 + 0.4 * noise(i + 77)) + Math.max(0, T - 20.5) + 0.5 * noise(i + 999) }));
    const f = fitTemperature(days);
    expect(f.cool.slope).toBeCloseTo(1, 0);
  });
  it('suit le seuil de climatisation imposé, ou son absence', () => {
    const days = year.map((T, i) => ({ T, kWh: 8 + 2 * Math.max(0, 15 - T) + 1.5 * Math.max(0, T - 21) + 0.5 * noise(i + 999) }));
    expect(fitTemperature(days, null, 20).cool.limit).toBe(20);
    const off = fitTemperature(days, null, false);
    expect(off.cool).toBeNull(); expect(off.coolProblem).toBe('off'); expect(off.heat.slope).toBeCloseTo(2, 0);
  });
  it("dit pourquoi aucune climatisation n'est comptée", () => {
    const flat = year.map((T, i) => ({ T, kWh: 8 + 2 * Math.max(0, 15 - T) + noise(i + 999) }));
    expect(fitTemperature(flat).coolProblem).toBe('unclear');
    expect(fitTemperature(flat.slice(0, 60)).coolProblem).toBe('mild');
  });
  it("mesure la climatisation sur un mois d'été seul, avec un seuil supposé", () => {
    const f = fitTemperature(Array.from({ length: 30 }, (_, i) => 26 + 3 * noise(i)).map((T, i) => ({ T, kWh: 8 + 2 * Math.max(0, T - 22) + 0.3 * noise(i + 999) })));
    expect(f.heat).toBeNull();
    expect(f.cool.assumed).toBe(true); expect(f.cool.limit).toBe(22);
    expect(f.cool.slope).toBeCloseTo(2, 0);
  });
  it('ne trouve rien sans lien', () => {
    const f = fitTemperature(year.map((T, i) => ({ T, kWh: 8 + noise(i + 999) })));
    expect(f.heat).toBeNull(); expect(f.cool).toBeNull();
  });
  it("signale un seuil supposé quand il n'y a que des jours froids", () => {
    const f = fitTemperature(year.slice(0, 40).map((T, i) => ({ T, kWh: 8 + 2 * (16 - T) + 0.3 * noise(i + 999) })));
    expect(f.heat.assumed).toBe(true);
    expect(f.heat.limit).toBe(15);
    expect(f.heat.slope).toBeCloseTo(2, 0);
  });
});

describe('decompose', () => {
  const N = 60 * 48;
  const temp = daily(60, (i) => 10 + 9 * Math.sin(i / 6) + noise(i));
  const T = (d) => temp[dayOf(d)].v;
  const heating = (d) => (d.getUTCHours() >= 6 && d.getUTCHours() < 22 ? 100 * Math.max(0, 15 - T(d)) : 0);
  const device = series(N, 30, (d, i) => ([3, 4].includes(d.getUTCHours()) && i % 5 ? 2000 : 0));
  const total = series(N, 30, (d, i) => 300 + heating(d) + device[i].v + 40 * noise(i));
  const kWh = (f) => series(N, 30, f).reduce((s, p) => s + p.v, 0) / 2000;

  it('répartit chauffage et climatisation aux bonnes heures', () => {
    const t = daily(365, (i) => 13 - 12 * Math.cos((2 * Math.PI * i) / 365) + 2 * noise(i));
    const at = (d) => t[dayOf(d)].v;
    const heat = (d) => (d.getUTCHours() < 8 ? 300 * Math.max(0, 15 - at(d)) : 0);
    const cool = (d) => (d.getUTCHours() >= 14 && d.getUTCHours() < 20 ? 400 * Math.max(0, at(d) - 22) : 0);
    const r = decompose(series(365 * 48, 30, (d, i) => 300 + heat(d) + cool(d) + 40 * noise(i)), [], { kind: 'temperature', points: t });
    const sum = (f) => series(365 * 48, 30, f).reduce((s, p) => s + p.v, 0) / 2000;
    expect(part(r, 'heat').kWh / sum(heat)).toBeCloseTo(1, 1);
    expect(part(r, 'cool').kWh / sum(cool)).toBeCloseTo(1, 1);
    expect(r.parts.reduce((s, p) => s + p.kWh, 0)).toBeCloseTo(r.totalKWh);
    const noon = partsBySlot(r)[32].values; const night = partsBySlot(r)[6].values; // 16 h et 3 h
    expect(Math.abs(noon[0])).toBeLessThan(0.02); expect(noon[1]).toBeGreaterThan(0.1);
    expect(Math.abs(night[1])).toBeLessThan(0.02); expect(night[0]).toBeGreaterThan(0.1);
  });
  it('soustrait un appareil mesuré', () => {
    const r = decompose(total, [{ name: 'Ballon', points: device }]);
    expect(part(r, 'device').kWh).toBeCloseTo(kWh((_, i) => device[i].v));
    expect(r.parts.reduce((s, p) => s + p.kWh, 0)).toBeCloseTo(r.totalKWh);
    expect(r.over).toBe(0);
  });
  it('estime la part de la température, à la bonne heure, appareil retiré', () => {
    const r = decompose(total, [{ name: 'Ballon', points: device }], { kind: 'temperature', points: temp });
    const heat = part(r, 'heat');
    const truth = kWh(heating);
    expect(Math.abs(heat.kWh - truth)).toBeLessThan(0.05 * truth);
    expect(heat.margin).toBeGreaterThan(0);
    const profile = partsBySlot(r);
    expect(Math.abs(profile[4].values[1])).toBeLessThan(0.03); // 2 h : pas de chauffage
    expect(profile[24].values[1]).toBeGreaterThan(0.2);
    for (const row of r.rows.slice(0, 100)) expect(row.parts.reduce((s, v) => s + v, 0)).toBeCloseTo(row.v);
  });
  it('garde les appareils quand la température manque ou couvre trop peu de jours', () => {
    const devices = [{ name: 'Ballon', points: device }];
    const none = decompose(total, devices, { kind: 'temperature', points: [] });
    expect(none.model.problem).toBe('none');
    expect(none.rows).toHaveLength(N);
    const short = decompose(total, devices, { kind: 'temperature', points: temp.slice(0, 8) });
    expect(short.model).toMatchObject({ problem: 'short', days: 8 });
    expect(short.rows).toHaveLength(N);
  });
  it('se limite aux jours où le signal est connu', () => {
    const r = decompose(total, [], { kind: 'temperature', points: temp.slice(0, 40) });
    expect(r.days).toBe(40);
    expect(r.model.known).toBeCloseTo(40 / 60);
  });
  it('rend null sans mesure commune et repère un appareil plus fort que le total', () => {
    const later = device.map((p) => ({ ...p, t: new Date(p.t.getTime() + 400 * 86_400_000) }));
    expect(decompose(total, [{ name: 'x', points: later }])).toBeNull();
    expect(decompose(total, [{ name: 'x', points: total.map((p) => ({ ...p, v: p.v * 2 })) }]).over).toBe(1);
  });
  it('estime la part liée à un autre signal', () => {
    const on = series(N, 30, (d) => 5 + (noise(dayOf(d) * 24 + d.getUTCHours()) > 0.5 ? 1 : 0));
    const load = series(N, 30, (d, i) => 300 + (d.getUTCHours() === 19 ? 800 : 0) + 1200 * (on[i].v - 5) + 40 * noise(i));
    const r = decompose(load, [], { kind: 'signal', points: on });
    expect(r.model.fit.slope).toBeCloseTo(1200, -2);
    expect(r.model.fit.floor).toBe(5);
    expect(part(r, 'signal').kWh).toBeCloseTo(kWh((_, i) => 1200 * (on[i].v - 5)), -1);
  });
  it('refuse un signal identique chaque jour, sans lien ou de sens contraire', () => {
    const problem = (f) => decompose(total, [], { kind: 'signal', points: series(N, 30, f) }).model.problem;
    expect(problem((d) => d.getUTCHours())).toBe('constant');
    expect(problem((_, i) => noise(i * 7 + 3))).toBe('unrelated');
    expect(problem((d) => T(d))).toBe('opposite');
  });
  it('regroupe par période et exporte', () => {
    const r = decompose(total, [{ name: 'Ballon', points: device }]);
    const days = partsByPeriod(r, 'day');
    expect(days).toHaveLength(60);
    expect(days.reduce((s, d) => s + d.values[0], 0)).toBeCloseTo(part(r, 'device').kWh);
    const months = partsByPeriod(r, 'month');
    expect(months.map((m) => [m.date, m.days])).toEqual([['2026-01-01', 31], ['2026-02-01', 28], ['2026-03-01', 1]]);
    expect(partsByPeriod(r, 'week')[0].date).toBe('2025-12-29');
    const csv = decompositionCsv(r, ['Ballon; cave', 'Reste']).split('\n');
    expect(csv[0]).toBe('Horodate;Total (W);"Ballon; cave (W)";Reste (W)');
    expect(csv).toHaveLength(N + 2);
  });
});

describe('fitSignal', () => {
  it('ignore ce qui revient chaque jour à la même heure', () => {
    const rows = [];
    for (let day = 0; day < 30; day++) for (let slot = 0; slot < 24; slot++) {
      const x = (slot === 19 ? 10 : 0) + (noise(day * 24 + slot) + 1);
      rows.push({ day: String(day), slot, x, y: 50 * x + (slot === 19 ? 3000 : 0) });
    }
    expect(fitSignal(rows).slope).toBeCloseTo(50);
  });
});

describe('exemple et températures ODRÉ', () => {
  it("donne une décomposition plausible des données d'exemple", () => {
    const points = demoPoints({ days: 365, end: new Date(2026, 0, 1) });
    const r = decompose(points, [{ name: 'Chauffe-eau', points: demoDevice(points) }], { kind: 'temperature', points: demoTemperature(points) });
    expect(part(r, 'device').kWh).toBeCloseTo(365 * 6);
    expect(part(r, 'heat').share).toBeGreaterThan(0.3);
    expect(r.model.fit.r2).toBeGreaterThan(0.7);
  });
});
