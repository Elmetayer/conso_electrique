import { describe, expect, it } from 'vitest';
import { parseTimestamp } from './data.js';
import { attachTension, demoTension, monthsBetween, parseEcowatt, parseImbalance, summarizeTension, tensionState, thresholdMax, topTension } from './tension.js';

const T = (s) => parseTimestamp(s);
const ms = (s) => T(s).getTime();
const h24 = (f) => Array.from({ length: 24 }, (_, h) => f(h));

describe('archive Ecowatt', () => {
  it('lit les fichiers mensuels, heure par heure', () => {
    const { hours, days } = parseEcowatt([{ jours: { '2026-11-19': { d: 3, h: h24((h) => (h === 18 ? 3 : h === 8 ? 2 : 1)) } } }]);
    expect(days.has('2026-11-19')).toBe(true);
    expect(hours.get(ms('2026-11-19 18:00'))).toBe(3);
    expect(hours.get(ms('2026-11-19 08:00'))).toBe(2);
    expect(hours.size).toBe(24);
  });
  it('gère les jours de changement d’heure (23 et 25 valeurs)', () => {
    const spring = parseEcowatt([{ jours: { '2026-03-29': { h: Array.from({ length: 23 }, (_, i) => i) } } }]).hours;
    expect(spring.get(ms('2026-03-29 03:00'))).toBe(2); // 2 h n'existe pas : l'index 2 est 3 h
    expect(spring.has(ms('2026-03-29 02:00'))).toBe(false);
    const fall = parseEcowatt([{ jours: { '2026-10-25': { h: Array.from({ length: 25 }, (_, i) => (i === 3 ? 3 : 1)) } } }]).hours;
    expect(fall.get(ms('2026-10-25 02:00'))).toBe(3); // 2 h doublée : on garde le pire
    expect(fall.get(ms('2026-10-25 23:00'))).toBe(1);
  });
  it('mois couverts', () => {
    expect(monthsBetween('2026-10-26', '2026-12-01')).toEqual(['2026-10', '2026-11']);
  });
});

describe('croisement avec la courbe de charge', () => {
  const eco = parseEcowatt([{ jours: { '2026-11-19': { h: h24((h) => (h === 18 ? 3 : 1)) } } }]);
  const { imb, step } = parseImbalance({ points: [['2026-11-19T18:00', -900], ['2026-11-19T18:15', -700], ['2026-11-19T18:30', 200], ['2026-11-19T18:45', 100]] });
  const pts = attachTension([
    { t: T('2026-11-19 18:30'), v: 3000, p: 400 }, // 18:00-18:30 : rouge, déficit moyen 800 MW
    { t: T('2026-11-19 19:00'), v: 1000, p: 100 }, // 18:30-19:00 : rouge, excédent
    { t: T('2026-11-19 19:30'), v: 500, p: 50 }, // 19:00-19:30 : vert, pas de déséquilibre publié
  ], { ...eco, imb, step });

  it('signal et déséquilibre par mesure', () => {
    expect(step).toBe(15);
    expect(pts.map((p) => [p.eco, p.imb])).toEqual([[3, -800], [3, 150], [1, null]]);
    const other = attachTension([{ t: T('2026-11-20 00:30'), v: 1 }, { t: T('2026-11-20 01:00'), v: 1 }], { ...eco, imb, step });
    expect(other.map((p) => p.eco)).toEqual([null, null]); // jour non archivé
    expect(pts.map((p) => tensionState(p, 600))).toEqual(['eco', 'eco', 'ok']);
    expect(tensionState({ eco: 1, imb: -800 }, 600)).toBe('deficit');
    expect(tensionState({ eco: 1, imb: -800 }, 900)).toBe('ok');
  });

  it('prix des écarts (3e colonne du relais), moyenné sur la mesure', () => {
    const r = parseImbalance({ points: [['2026-11-19T18:00', -900, 210], ['2026-11-19T18:15', -700, 190], ['2026-11-19T18:30', 200, null], ['2026-11-19T18:45', 100]] });
    expect([...r.isp.values()]).toEqual([210, 190]);
    const withIsp = attachTension([{ t: T('2026-11-19 18:30'), v: 1 }, { t: T('2026-11-19 19:00'), v: 1 }], { ...eco, ...r });
    expect(withIsp.map((p) => [p.imb, p.isp])).toEqual([[-800, 200], [150, null]]);
  });

  it('indicateurs et classement', () => {
    const s = summarizeTension(pts, 600);
    expect(s.ecoDays).toBe(1);
    expect(s.ecoKWh).toBeCloseTo(2); // 1,5 + 0,5 kWh en rouge
    expect(s.ecoShare).toBeCloseTo(2 / 2.25); // 2 kWh en rouge sur 2,25 kWh archivés
    expect(s.deficitKWh).toBeCloseTo(1.5);
    expect(s.tensionHours).toBe(1);
    expect(s.tensionCost).toBeCloseTo(1.5 * 0.4 + 0.5 * 0.1);
    expect(topTension(pts, 600).map((p) => p.v)).toEqual([3000, 1000]);
    const rows = [{ v: 1, imb: -2000, p: 50 }, { v: 3, imb: -700, p: 300 }, { v: 2, imb: null, p: null }].map((r) => ({ ...r, eco: 2 }));
    expect(topTension(rows, 600, 8, 'deficit').map((p) => p.v)).toEqual([1, 3, 2]); // déficit le plus fort d'abord, sans valeur en dernier
    expect(topTension(rows, 600, 8, 'spot').map((p) => p.v)).toEqual([3, 1, 2]);
    expect(topTension(rows, 600, 2, 'conso').map((p) => p.v)).toEqual([3, 2]);
  });
});

describe('curseur de seuil', () => {
  it('va au moins à 2 000 MW et couvre le plus fort déficit', () => {
    expect(thresholdMax([])).toBe(2000);
    expect(thresholdMax([{ imb: null }, { imb: 4000 }, { imb: -800 }])).toBe(2000);
    expect(thresholdMax([{ imb: -2620 }, { imb: -100 }])).toBe(3000);
  });
});

describe('données fictives', () => {
  it('archive les 60 derniers jours et couvre tout le déséquilibre', () => {
    const pts = [{ t: T('2026-01-01 00:30'), v: 1 }, { t: T('2026-03-31 00:00'), v: 1 }];
    const d = demoTension(pts);
    expect(d.days.size).toBe(60);
    expect(d.imb.size).toBe(89 * 96); // du 01/01 au 30/03 (la mesure de 00:00 le 31 clôt le 30)
  });
});
