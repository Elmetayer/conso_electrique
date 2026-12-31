import { describe, expect, it } from 'vitest';
import { parseTimestamp } from './data.js';
import { billOf, cheapestTariffs, fixedPart, maskRanges, paybackTariffs } from './ideal.js';
import { simulateLifetime } from './battery.js';
import { attachTariff } from './tariff.js';
import { dayPatterns } from './rules-form.js';
import { normalizeRules } from './tariff-rules.js';

// `n` jours au pas d'une heure ; marché à 0 €/MWh de 1 h à 5 h, 200 de 18 h à 22 h, 100 sinon (conso France constante)
function days(n, loadFn) {
  const pts = []; const from = parseTimestamp('2026-11-02 00:00').getTime();
  for (let k = 0; k < n * 24; k++) {
    const h = k % 24; const p = h >= 1 && h < 5 ? 0 : h >= 18 && h < 22 ? 200 : 100;
    pts.push({ t: new Date(from + (k + 1) * 3_600_000), v: loadFn(h), p, l: 50_000, pl: p });
  }
  return pts;
}
const flat = { kind: 'base', base: 0.2 };

describe('facture la plus basse', () => {
  it('consommation de nuit : un tarif à plages bat le prix unique, avec les heures creuses du marché', () => {
    const r = cheapestTariffs(days(10, (h) => (h >= 1 && h < 5 ? 3000 : 300)), 0.1);
    const base = r.items.find((i) => i.id === 'base'); const hchp = r.items.find((i) => i.id === 'hchp');
    expect(base.tariff.price).toBeCloseTo(1.2 * 0.1 + 0.1, 4); // marché moyen (100 €/MWh) TVA comprise + part fixe
    expect(hchp.tariff.rules[0]).toMatchObject({ when: { ranges: [[60, 300]] }, price: 0.1 });
    expect(hchp.cost).toBeLessThan(base.cost);
    expect(r.items[0].cost).toBe(Math.min(...r.items.map((i) => i.cost)));
  });
  it('consommation du soir seulement : le prix spot est le plus cher', () => {
    const r = cheapestTariffs(days(10, (h) => (h >= 18 && h < 22 ? 3000 : 0)), 0.1);
    expect(r.items.at(-1).id).toBe('spot');
    expect(r.items.at(-1).cost / r.kwh).toBeCloseTo(0.34, 3); // payer 200 €/MWh + TVA + part fixe
  });
  it('la part fixe déduite d’un prix unique le redonne à l’identique', () => {
    const pts = days(5, (h) => 200 + 50 * h);
    const fixed = fixedPart(pts, flat);
    expect(cheapestTariffs(pts, fixed).items.find((i) => i.id === 'base').cost).toBeCloseTo(billOf(pts, flat).cost, 2);
  });
});

describe('batterie remboursée', () => {
  const pts = days(8, () => 1000);
  const battery = { capacityKWh: 2, powerKW: 2, batteryPrice: 700, warrantyCycles: 0 };
  const life = (t) => simulateLifetime(attachTariff(pts, t), { ...battery, pricing: 'tariff' }).total;

  it('le premier rembourse vraiment, avec peu de marge, à facture inchangée sans batterie', () => {
    const r = paybackTariffs(pts, battery, flat);
    const best = r.items[0];
    expect(best).toMatchObject({ reachable: true, verified: true });
    expect(best.k).toBe(Math.min(...r.items.filter((i) => i.reachable).map((i) => i.k)));
    expect(life(best.tariff)).toBeGreaterThanOrEqual(700 * 0.995); // prix arrondis à 0,0001 €
    expect(life(best.tariff)).toBeLessThan(700 * 1.05);
    for (const i of r.items) {
      expect(billOf(pts, i.tariff).cost / r.current.cost).toBeCloseTo(1, 2);
      if (i.reachable) expect(life(i.tariff) / 700).toBeGreaterThan(0.93); // estimation à mi-vie
    }
  });
  it('batterie trop chère : aucune forme ne rembourse, sans prix négatif', () => {
    const r = paybackTariffs(pts, { ...battery, batteryPrice: 50_000 }, flat);
    expect(r.items.every((i) => !i.reachable)).toBe(true);
    for (const i of r.items) for (const x of [...i.tariff.rules, i.tariff]) if (typeof x.price === 'number') expect(x.price).toBeGreaterThanOrEqual(0);
  });
});

describe('dessin', () => {
  it('masque d’heures en plages, minuit compris', () => {
    expect(maskRanges(0b11 | (0b11 << 22))).toEqual([[1320, 120]]);
    expect(maskRanges(0)).toEqual([]);
  });
  it('journées types regroupées par saison et par jour', () => {
    const t = normalizeRules({ price: 0.2, rules: [{ when: { months: [11, 12, 1, 2, 3], days: [6, 7] }, price: 0.1 }] });
    expect(dayPatterns(t).map((p) => p.label)).toEqual(expect.arrayContaining(['Nov. à mars, samedi et dimanche'.toLowerCase()]));
  });
});
