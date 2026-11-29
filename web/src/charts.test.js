import { describe, expect, it } from 'vitest';
import { parseTimestamp } from './data.js';
import { timelineDomain } from './charts.js';

describe('timelineDomain', () => {
  it('couvre des jours entiers, du début du premier jour à la fin du dernier', () => {
    const pts = [
      { t: parseTimestamp('2026-11-16 00:30'), v: 1 },
      { t: parseTimestamp('2026-11-16 01:00'), v: 1 },
      { t: parseTimestamp('2026-11-23 00:00'), v: 1 }, // fin du dernier créneau du 22/11
    ];
    const [d0, d1] = timelineDomain(pts);
    expect(d0.toISOString()).toBe('2026-11-16T00:00:00.000Z');
    expect(d1.toISOString()).toBe('2026-11-23T00:00:00.000Z');
  });
});
