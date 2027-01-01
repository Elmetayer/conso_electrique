import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchMonths, monthRanges } from './relay.js';
import { fetchDayAhead } from './prices.js';
import { progressShare } from './progress.js';

afterEach(() => vi.unstubAllGlobals());

it('monthRanges découpe par mois civil, fins exclues', () => {
  expect(monthRanges('2026-11-15', '2027-01-02')).toEqual([
    { debut: '2026-11-15', fin: '2026-12-01' }, { debut: '2026-12-01', fin: '2027-01-01' }, { debut: '2027-01-01', fin: '2027-01-02' },
  ]);
  expect(monthRanges('2026-11-01', '2026-12-01')).toHaveLength(1);
  expect(monthRanges('2026-11-01', '2026-11-01')).toEqual([]);
});

it('progressShare : part reçue, ou null pour une demande d’un seul tenant', () => {
  expect(progressShare(3, 12)).toBe(0.25);
  expect(progressShare(0, 1)).toBeNull();
});

describe('fetchMonths', () => {
  const ask = { baseUrl: 'https://relais/', path: '/api/prix_day_ahead', debut: '2026-10-20', fin: '2026-12-05', label: 'Prix de marché' };
  const stub = (answer) => { const f = vi.fn(async (url) => answer(new URL(url).searchParams.get('debut'))); vi.stubGlobal('fetch', f); return f; };
  const ok = (debut) => ({ ok: true, json: async () => ({ points: [[`${debut}T00:00`, 50, 60000]] }) });

  it('réunit les mois et compte ceux qui sont reçus', async () => {
    stub(ok);
    const steps = [];
    const { points } = await fetchMonths({ ...ask, onProgress: (...s) => steps.push(s) });
    expect(points.map((p) => p[0])).toEqual(['2026-10-20T00:00', '2026-11-01T00:00', '2026-12-01T00:00']);
    expect(steps).toEqual([[0, 3], [1, 3], [2, 3], [3, 3]]);
    expect((await fetchDayAhead(ask)).prices.size).toBe(3);
  });
  it('s’arrête au premier refus, avec le message du relais', async () => {
    const f = stub((d) => (d === '2026-11-01' ? { ok: false, status: 429, json: async () => ({ message: 'Limite atteinte' }) } : ok(d)));
    await expect(fetchMonths(ask)).rejects.toThrow('Prix de marché : Limite atteinte');
    expect(f).toHaveBeenCalledTimes(2);
  });
  it('ne demande pas les mois suivants après une annulation', async () => {
    const stop = new AbortController();
    const f = stub((d) => { stop.abort(); return ok(d); });
    await expect(fetchMonths({ ...ask, signal: stop.signal })).rejects.toThrow();
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('refuse plus de 3 ans, comme le relais, sans rien demander', async () => {
    const f = stub(ok);
    await expect(fetchMonths({ ...ask, debut: '2020-01-01' })).rejects.toThrow('3 ans maximum');
    expect(f).not.toHaveBeenCalled();
  });
});
