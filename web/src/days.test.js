import { describe, expect, it } from 'vitest';
import { apiRange, parseTimestamp } from './data.js';
import { absentNote, addDays, missingChunks, pointsOf, proposeRange, reachableDays } from './days.js';

const TODAY = '2026-12-22';
const curve = ({ dateDebut, dateFin }) => {
  const out = [];
  const end = parseTimestamp(`${dateFin} 00:00`).getTime();
  for (let t = parseTimestamp(`${dateDebut} 00:00`).getTime() + 1_800_000; t <= end; t += 1_800_000) out.push({ t: new Date(t), v: 100 });
  return out;
};

describe('missingChunks', () => {
  it('30 jours : 3 appels le premier jour, 3 le lendemain, puis 1 par jour', () => {
    let days = {};
    const load = (today) => {
      const { dateDebut, dateFin } = apiRange(today, 30);
      const chunks = missingChunks(days, dateDebut, dateFin).slice(0, 3); // quota du relais
      for (const c of chunks) days = addDays(days, curve(c), c, today);
      return { calls: chunks.length, left: missingChunks(days, dateDebut, dateFin).length };
    };
    expect(load('2026-12-22')).toEqual({ calls: 3, left: 2 });
    expect(Object.keys(days)).toHaveLength(21);
    expect(load('2026-12-23')).toEqual({ calls: 3, left: 0 });
    expect(load('2026-12-23')).toEqual({ calls: 0, left: 0 });
    expect(load('2026-12-24')).toEqual({ calls: 1, left: 0 });
  });
  it('commence par la tranche la plus récente, sans dépasser 7 jours', () => {
    expect(missingChunks({}, '2026-12-12', '2026-12-22')).toEqual([
      { dateDebut: '2026-12-15', dateFin: '2026-12-22' },
      { dateDebut: '2026-12-12', dateFin: '2026-12-15' },
    ]);
  });
});

describe('addDays / pointsOf', () => {
  const range = { dateDebut: '2026-12-20', dateFin: '2026-12-22' };
  it('restitue les mesures à l’identique', () => {
    const pts = curve(range);
    expect(pointsOf(JSON.parse(JSON.stringify(addDays({}, pts, range, TODAY))), range.dateDebut, range.dateFin)).toEqual(pts);
  });
  it('ne garde pas la veille si elle est incomplète, mais garde un vieux jour troué', () => {
    expect(Object.keys(addDays({}, curve(range).slice(0, 60), range, TODAY))).toEqual(['2026-12-20']);
    const old = { dateDebut: '2026-12-01', dateFin: '2026-12-03' };
    expect(Object.keys(addDays({}, curve(old).slice(0, 48), old, TODAY))).toEqual(['2026-12-01', '2026-12-02']);
  });
});

describe('reachableDays', () => {
  it('7 jours par appel, davantage avec les jours déjà chargés', () => {
    expect([0, 1, 2, 3].map((calls) => reachableDays({}, TODAY, calls))).toEqual([0, 7, 14, 21]);
    const range = { dateDebut: '2026-12-01', dateFin: TODAY };
    const days = addDays({}, curve(range), range, TODAY);
    expect(reachableDays(days, TODAY, 0)).toBe(21);
    expect(reachableDays(days, '2026-12-23', 0)).toBe(0);
    expect(reachableDays(days, '2026-12-23', 1)).toBe(22);
    expect(reachableDays(days, '2026-12-23', 3)).toBe(30);
  });
});

describe('proposeRange', () => {
  const plage = { debut: '2024-12-22', fin: TODAY };
  const known = (dateDebut, dateFin, n = 48) => Object.fromEntries(Object.keys(addDays({}, curve({ dateDebut, dateFin }), { dateDebut, dateFin }, TODAY)).map((d) => [d, n]));
  it('sans historique : 7 jours par appel jusqu’à la veille', () => {
    expect(proposeRange({}, plage, 3)).toEqual({ dateDebut: '2026-12-01', dateFin: TODAY });
    expect(proposeRange({}, plage, 0)).toBeNull();
  });
  it('ajoute à l’historique les jours manquants que permettent les appels', () => {
    const days = known('2026-10-01', '2026-12-20');
    expect(proposeRange(days, plage, 1)).toEqual({ dateDebut: '2026-10-01', dateFin: TODAY });
    expect(proposeRange(days, plage, 3)).toEqual({ dateDebut: '2026-09-17', dateFin: TODAY });
  });
  it('sans appel possible : l’historique seul, jusqu’à son dernier jour', () => {
    expect(proposeRange({ ...known('2026-10-01', '2026-10-05'), ...known('2026-11-01', '2026-12-20') }, plage, 0))
      .toEqual({ dateDebut: '2026-11-01', dateFin: '2026-12-20' });
  });
  it('garde un historique plus ancien que l’API, sans demander plus loin', () => {
    expect(proposeRange(known('2024-12-01', TODAY), plage, 3)).toEqual({ dateDebut: '2024-12-01', dateFin: TODAY });
  });
  it('s’arrête au début de la collecte, reconnu à une semaine vide', () => {
    const days = { ...known('2026-11-01', '2026-11-08', 0), ...known('2026-11-08', '2026-12-20') };
    expect(proposeRange(days, plage, 3)).toEqual({ dateDebut: '2026-11-08', dateFin: TODAY });
  });
});

describe('reachableDays et missingChunks comptent pareil', () => {
  it('avec des trous', () => {
    const range = { dateDebut: '2026-11-20', dateFin: '2026-12-15' };
    const days = addDays({}, curve(range), range, TODAY);
    for (const d of ['2026-11-25', '2026-12-01', '2026-12-08']) delete days[d];
    for (let calls = 0; calls < 6; calls++) {
      const n = reachableDays(days, TODAY, calls, 60);
      const cost = (k) => (k ? missingChunks(days, apiRange(TODAY, k).dateDebut, TODAY).length : 0);
      expect(cost(n)).toBeLessThanOrEqual(calls);
      if (n < 60) expect(cost(n + 1)).toBe(calls + 1);
    }
  });
});

describe('absentNote', () => {
  it('distingue la veille, pas encore publiée, des jours plus anciens', () => {
    expect(absentNote([], TODAY)).toBe('');
    expect(absentNote([{ dateDebut: '2026-12-21', dateFin: TODAY }], TODAY)).toMatch(/^la courbe du 21\/12\/2026 n'est pas encore publiée/);
    expect(absentNote([{ dateDebut: '2026-12-01', dateFin: '2026-12-08' }], TODAY)).toBe('Enedis ne fournit pas de courbe du 01/12/2026 au 07/12/2026');
  });
});
