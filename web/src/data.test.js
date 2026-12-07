import { describe, expect, it } from 'vitest';
import { aggregate, aggregateHourly, apiRange, marginals, mergePoints, parseApiResponse, parseEnedisCsv, parseTimestamp, splitRange, summarize, toCsv } from './data.js';

const CSV = `Identifiant PRM;Type de donnees;Date de debut;Date de fin;Grandeur physique;Grandeur metier;Etape metier;Unite;Pas en minutes
12345678901234;Courbe de charge;01/04/2026;02/04/2026;Energie active;Consommation;Comptage Brut;W;
Horodate;Valeur
2026-04-01T00:30:00+02:00;400
2026-04-01T01:00:00+02:00;600
2026-04-01T01:30:00+02:00;13000
2026-04-01T02:00:00+02:00;1000
2026-04-01T02:30:00+02:00;
`;

describe('parseTimestamp', () => {
  it('lit les formats ISO, API et français en heure murale', () => {
    expect(parseTimestamp('2026-04-01T00:30:00+02:00').toISOString()).toBe('2026-04-01T00:30:00.000Z');
    expect(parseTimestamp('2026-04-01 00:30:00').toISOString()).toBe('2026-04-01T00:30:00.000Z');
    expect(parseTimestamp('01/04/2026 23:00').toISOString()).toBe('2026-04-01T23:00:00.000Z');
    expect(parseTimestamp('n/a')).toBeNull();
  });
});

describe('parseEnedisCsv', () => {
  it("ignore l'en-tête et les valeurs vides", () => {
    const pts = parseEnedisCsv(CSV);
    expect(pts).toHaveLength(4);
    expect(pts[0].v).toBe(400);
  });
  it('rejette un fichier sans mesures', () => {
    expect(() => parseEnedisCsv('a;b\nc;d')).toThrow(/Aucune mesure/);
  });
});

describe('aggregateHourly', () => {
  const pts = parseEnedisCsv(CSV);
  it("rattache la mesure de fin d'intervalle à l'heure de début (moyenne)", () => {
    const rows = aggregateHourly(pts, { agg: 'mean' });
    expect(rows.map((r) => [r.hour, r.value])).toEqual([[0, 500], [1, 7000]]);
  });
  it('applique le plafond et le signale', () => {
    const rows = aggregateHourly(pts, { agg: 'max', cap: 6000 });
    expect(rows[1]).toMatchObject({ hour: 1, raw: 13000, value: 6000, capped: true });
    expect(rows[0]).toMatchObject({ value: 600, capped: false });
  });
  it('gère le passage de minuit', () => {
    const rows = aggregateHourly([{ t: parseTimestamp('2026-04-02 00:00'), v: 1 }]);
    expect(rows[0]).toMatchObject({ date: '2026-04-01', hour: 23, month: '2026-04', day: 1 });
  });
});

describe('aggregate au pas de 30 min', () => {
  const pts = parseEnedisCsv(CSV);
  it('garde une case par mesure Linky', () => {
    const rows = aggregate(pts, { step: 30 });
    expect(rows.map((r) => [r.slot, r.hour, r.minute, r.value])).toEqual([
      [0, 0, 0, 400], [1, 0, 30, 600], [2, 1, 0, 13000], [3, 1, 30, 1000],
    ]);
  });
  it('regroupe les pas plus fins (15 min) par moyenne ou maximum', () => {
    const fine = ['00:15', '00:30', '00:45', '01:00'].map((h, i) => ({ t: parseTimestamp(`2026-04-01 ${h}`), v: (i + 1) * 100 }));
    expect(aggregate(fine, { step: 30 }).map((r) => r.value)).toEqual([150, 350]);
    expect(aggregate(fine, { step: 30, agg: 'max' }).map((r) => r.value)).toEqual([200, 400]);
  });
});

describe('parseApiResponse', () => {
  it('lit le format conso.boris.sh 2026', () => {
    const { unit, points } = parseApiResponse({
      grandeur: [{ unite: 'W', points: [{ d: '2026-04-01 01:00:00', v: '250' }, { d: '2026-04-01 00:30:00', v: '200' }, { d: '2026-04-01 01:30:00', v: null }] }],
    });
    expect(unit).toBe('W');
    expect(points.map((p) => p.v)).toEqual([200, 250]);
  });
  it("accepte l'ancien format interval_reading", () => {
    expect(parseApiResponse({ interval_reading: [{ date: '2026-04-01 00:30:00', value: '10' }] }).points).toHaveLength(1);
  });
});

describe('summarize / toCsv / apiRange', () => {
  it("calcule l'énergie à partir du pas", () => {
    const s = summarize(parseEnedisCsv(CSV));
    expect(s.step).toBe(30);
    expect(s.energyKWh).toBeCloseTo((400 + 600 + 13000 + 1000) * 0.5 / 1000);
    expect(s.peakW).toBe(13000);
    expect(s.days).toBe(1);
  });
  it('produit un CSV réimportable', () => {
    const pts = parseEnedisCsv(CSV);
    expect(parseEnedisCsv(toCsv(pts))).toEqual(pts);
  });
  it('calcule les bornes de requête', () => {
    expect(apiRange('2026-11-22', 7)).toEqual({ dateDebut: '2026-11-15', dateFin: '2026-11-22' });
  });
});

describe('splitRange / mergePoints', () => {
  it('découpe 30 jours en tranches de 7 jours au plus, depuis la fin', () => {
    const chunks = splitRange('2026-10-26', '2026-11-25');
    expect(chunks).toHaveLength(5);
    expect(chunks[0]).toEqual({ dateDebut: '2026-10-26', dateFin: '2026-10-28' });
    expect(chunks.at(-1)).toEqual({ dateDebut: '2026-11-18', dateFin: '2026-11-25' });
    expect(splitRange('2026-11-18', '2026-11-25')).toEqual([{ dateDebut: '2026-11-18', dateFin: '2026-11-25' }]);
  });
  it('fusionne, trie et dédoublonne', () => {
    const a = [{ t: parseTimestamp('2026-11-20 01:00'), v: 2 }, { t: parseTimestamp('2026-11-20 00:30'), v: 1 }];
    const b = [{ t: parseTimestamp('2026-11-20 01:00'), v: 3 }];
    expect(mergePoints([a, b]).map((p) => p.v)).toEqual([1, 3]);
  });
});

describe('marginals', () => {
  // 2 jours × 2 créneaux d'1 h : puissances moyennes en W
  const rows = [
    { date: '2026-11-19', slot: 18, step: 60, raw: 2000, metric: 'power' },
    { date: '2026-11-19', slot: 19, step: 60, raw: 1000, metric: 'power' },
    { date: '2026-11-20', slot: 18, step: 60, raw: 1000, metric: 'power' },
  ];
  it('puissance : moyenne par créneau (W), énergie par jour (kWh)', () => {
    const m = marginals(rows);
    expect(m.bySlot).toEqual([{ slot: 18, step: 60, value: 1500 }, { slot: 19, step: 60, value: 1000 }]);
    expect(m.byDay).toEqual([{ date: '2026-11-19', value: 3 }, { date: '2026-11-20', value: 1 }]);
  });
  it('prix : moyennes ; coût : moyenne par créneau et total par jour', () => {
    const price = marginals(rows.map((r) => ({ ...r, metric: 'price', raw: r.raw / 10 })));
    expect(price.byDay[0].value).toBe(150);
    const cost = marginals(rows.map((r) => ({ ...r, metric: 'cost', raw: r.raw / 10000 })));
    expect(cost.byDay[0].value).toBeCloseTo(0.3);
    expect(cost.bySlot[0].value).toBeCloseTo(0.15);
  });
});
