import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEPARTMENTS, completeTemperatures, fetchTemperature, parseRecent, parseTemperatures } from './temperature.js';

const DAY = 86_400_000;
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const days = (from, n) => Array.from({ length: n }, (_, i) => iso(Date.parse(from) + i * DAY));
const real = (d) => 10 + (Date.parse(d) / DAY) % 7; // température « vraie » d'un jour
const odre = (list) => list.map((d) => ({ date_obs: d, tmoy: real(d) }));
const meteo = (list, bias) => ({ daily: { time: list, temperature_2m_mean: list.map((d) => real(d) + bias) } });

describe('températures par département', () => {
  it('lit les enregistrements ODRÉ', () => {
    expect(parseTemperatures([{ date_obs: '2026-11-30', tmoy: 2.1 }, { date_obs: '2026-11-29', tmoy: 3 }, { date_obs: '2026-11-28', tmoy: null }])
      .map((p) => [p.t.toISOString().slice(0, 10), p.v])).toEqual([['2026-11-30', 3], ['2026-12-01', 2.1]]);
  });

  it('donne à chaque département des coordonnées en France', () => {
    expect(DEPARTMENTS).toHaveLength(96);
    for (const { lat, lon, name } of DEPARTMENTS) {
      expect(lat > 41 && lat < 51.2 && lon > -5.2 && lon < 9.7, name).toBe(true);
    }
  });
  it('complète la série officielle en corrigeant l\'écart entre les deux sources', () => {
    const all = days('2026-11-01', 58);
    const r = completeTemperatures(parseTemperatures(odre(all.slice(0, 30))), parseRecent(meteo(all, 2)));
    expect(r).toHaveLength(58);
    expect(r.filter((p) => p.estimated)).toHaveLength(28);
    r.forEach((p, i) => expect(p.v).toBeCloseTo(real(all[i]), 1));
  });
  it('ne complète rien sans assez de jours communs', () => {
    const all = days('2026-11-01', 40);
    const official = parseTemperatures(odre(all.slice(0, 10)));
    expect(completeTemperatures(official, parseRecent(meteo(all, 2)))).toEqual(official);
  });
});

describe('fetchTemperature', () => {
  afterEach(() => vi.unstubAllGlobals());
  /** ODRÉ publié jusqu'au 30/11 ; Open-Meteo jusqu'à la journée en cours. */
  function stub({ down = false } = {}) {
    const calls = [];
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      calls.push(new URL(url));
      if (url.includes('open-meteo')) return down ? { ok: false, status: 429 } : { ok: true, json: async () => meteo(days('2026-09-28', 93), -1.5) };
      const [, from, to] = /date_obs >= date'(.+?)' and date_obs < date'(.+?)'/.exec(new URL(url).searchParams.get('where'));
      return { ok: true, json: async () => odre(days('2026-01-01', 334).filter((d) => d >= from && d < to)) };
    }));
    return calls;
  }
  const ask = { code: '69', debut: '2026-11-29', fin: '2026-12-30', today: '2026-12-29' };

  it('complète les 30 derniers jours, sans la journée en cours', async () => {
    const calls = stub();
    const { points, partial } = await fetchTemperature(ask);
    expect(calls).toHaveLength(2);
    expect(partial).toBe(false);
    expect(points.map((p) => iso(p.t - 1))).toEqual(days('2026-11-29', 30));
    expect(points.filter((p) => !p.estimated)).toHaveLength(2);
    points.forEach((p) => expect(p.v).toBeCloseTo(real(iso(p.t - 1)), 1));
    expect([...calls[1].searchParams.keys()].sort()).toEqual(['daily', 'forecast_days', 'latitude', 'longitude', 'past_days', 'timezone']);
  });
  it('garde les jours officiels si Open-Meteo ne répond pas', async () => {
    stub({ down: true });
    const { points, partial } = await fetchTemperature(ask);
    expect(partial).toBe(true);
    expect(points).toHaveLength(2);
  });
  it('n\'appelle pas Open-Meteo pour une période déjà publiée', async () => {
    const calls = stub();
    const { points } = await fetchTemperature({ ...ask, debut: '2026-01-01', fin: '2026-12-01' });
    expect(calls).toHaveLength(1);
    expect(points).toHaveLength(334);
    expect(points.some((p) => p.estimated)).toBe(false);
  });
});
