import { describe, expect, it } from 'vitest';
import { parseTimestamp } from './data.js';
import { attachTariff } from './tariff.js';
import { adviseTariff, agedParams, coverageFlows, cyclesCapPerDay, explainStrategy, mainWindows, paybackYears, periodCoverage, planningEpochs, pointsBetween, simulateBattery, simulateLifetime } from './battery.js';

const T = (s) => parseTimestamp(s);
// Une journée au pas de 30 min : 1 kW de conso constante ; prix 0 €/MWh de 0 h à 6 h, 200 €/MWh de 18 h à 22 h, 100 sinon
function day(date = '2026-11-19', { load = 1000, cheap = 0, dear = 200, mid = 100, loadFn } = {}) {
  const pts = [];
  for (let k = 1; k <= 48; k++) {
    const start = (k - 1) / 2;
    const t = new Date(T(`${date} 00:00`).getTime() + k * 1_800_000);
    const p = start < 6 ? cheap : start >= 18 && start < 22 ? dear : mid;
    pts.push({ t, v: loadFn ? loadFn(start) : load, p });
  }
  return pts;
}
const ideal = { capacityKWh: 1, powerKW: 10, roundTrip: 1, socMin: 0, socMax: 1, wearEurPerKWh: 0, gridFeeEurPerKWh: 0, capacityRetention: 1, efficiencyRetention: 1, warrantyCycles: 0 };

describe('simulateBattery : cas calculables à la main', () => {
  it('batterie idéale de 1 kWh : 1 kWh acheté à 0 €, restitué à la place de 200 €/MWh → 0,20 €', () => {
    const r = simulateBattery(day(), ideal);
    expect(r.summary.savings).toBeCloseTo(0.2, 6);
    expect(r.summary.chargedKWh).toBeCloseTo(1, 6);
    expect(r.summary.avgChargePrice).toBeCloseTo(0, 6);
    expect(r.summary.avgDischargePrice).toBeCloseTo(200, 6);
    expect(r.summary.cycles).toBeCloseTo(1, 6);
  });

  it('rendement de 81 % : 0,9 kWh restitué → 0,18 € ; pertes de 0,19 kWh', () => {
    const r = simulateBattery(day(), { ...ideal, roundTrip: 0.81 });
    expect(r.summary.savings).toBeCloseTo(0.18, 6);
    expect(r.summary.chargedKWh).toBeCloseTo(1 / 0.9, 6);
    expect(r.summary.dischargedKWh).toBeCloseTo(0.9, 6);
    expect(r.summary.lossesKWh).toBeCloseTo(1 / 0.9 - 0.9, 6);
  });

  it('usure plus chère que l’écart de prix : la batterie ne sert pas', () => {
    const r = simulateBattery(day(), { ...ideal, wearEurPerKWh: 0.25 });
    expect(r.summary.savings).toBeCloseTo(0, 9);
    expect(r.summary.chargedKWh).toBe(0);
  });

  it('usure de 0,05 €/kWh : décompte de l’usure dans le bilan', () => {
    const r = simulateBattery(day(), { ...ideal, wearEurPerKWh: 0.05 });
    expect(r.summary.savings).toBeCloseTo(0.15, 6);
    expect(r.summary.wearCost).toBeCloseTo(0.05, 6);
  });

  it('sans réinjection, la décharge est limitée à la conso ; avec, l’énergie est revendue au prix spot', () => {
    const noLoadEvening = day('2026-11-19', { loadFn: (h) => (h >= 18 && h < 22 ? 0 : 1000) });
    expect(simulateBattery(noLoadEvening, ideal).summary.savings).toBeCloseTo(0.1, 6); // décharge à 100 €/MWh hors soirée
    const r = simulateBattery(noLoadEvening, { ...ideal, allowExport: true });
    expect(r.summary.savings).toBeCloseTo(0.2, 6);
    expect(r.summary.exportedKWh).toBeCloseTo(1, 6);
  });

  it('puissance limitée : 1 kWh ne se décharge pas en un seul pas de 30 min à 1 kW', () => {
    const r = simulateBattery(day(), { ...ideal, powerKW: 1 });
    expect(Math.max(...r.detail.map((x) => x.discharge))).toBeLessThanOrEqual(0.5 + 1e-9);
    expect(r.summary.savings).toBeCloseTo(0.2, 6);
  });

  it('soutirage max : pas de charge au-delà de la puissance souscrite', () => {
    const r = simulateBattery(day(), { ...ideal, maxImportKW: 1.5 });
    for (const x of r.detail) expect(x.net).toBeLessThanOrEqual(0.75 + 1e-9);
    expect(r.summary.savings).toBeCloseTo(0.2, 6);
  });

  it('frais de réseau par kWh soutiré : les pertes coûtent aussi ces frais', () => {
    const r = simulateBattery(day(), { ...ideal, roundTrip: 0.81, gridFeeEurPerKWh: 0.1 });
    // 0,9 kWh évités le soir à (0,2 + 0,1) ; 1/0,9 kWh achetés la nuit à (0 + 0,1)
    expect(r.summary.savings).toBeCloseTo(0.9 * 0.3 - (1 / 0.9) * 0.1, 6);
  });

  it('prix inconnu : la batterie reste au repos sur ces créneaux', () => {
    const pts = day().map((x, i) => (i >= 36 ? { ...x, p: null } : x));
    const r = simulateBattery(pts, ideal);
    expect(r.detail.slice(36).every((x) => x.charge === 0 && x.discharge === 0)).toBe(true);
  });
});

describe('mode réaliste (prix du lendemain connus à 13 h)', () => {
  it('replanifie chaque jour à 13 h, horizon jusqu’à la fin du lendemain', () => {
    const starts = []; const d0 = T('2026-11-19 00:00').getTime();
    for (let k = 0; k < 96; k++) starts.push(d0 + k * 1_800_000);
    const ep = planningEpochs(starts, 13);
    expect(ep.map((e) => [e.from, e.commitTo, e.to])).toEqual([[0, 26, 48], [26, 74, 96], [74, 96, 96]]);
  });

  it('un pic de prix le lendemain matin est anticipé grâce à la publication de 13 h', () => {
    const d1 = day('2026-11-19', { cheap: 100, dear: 100, mid: 100 });
    d1.forEach((x, i) => { if (i >= 28 && i < 30) x.p = 0; }); // 14 h – 15 h gratuit
    const d2 = day('2026-11-20', { cheap: 100, dear: 100, mid: 100 });
    d2.forEach((x, i) => { if (i < 2) x.p = 300; }); // 0 h – 1 h très cher le lendemain
    const r = simulateBattery([...d1, ...d2], ideal);
    expect(r.summary.savings).toBeCloseTo(0.3, 6); // 1 kWh pris à 0 € puis restitué à 300 €/MWh
  });

  it('charge au départ : le stock consommé est déduit au prix moyen de la période', () => {
    // pleine au départ : 1 kWh restitué le soir à la place de 200 €/MWh (0,20 €), sans recharge
    // la nuit (déjà pleine) ; stock 1 → 0 kWh valorisé au prix moyen pondéré : (12×0 + 8×200 + 28×100) / 48
    const r = simulateBattery(day(), { ...ideal, socInit: 1 });
    expect(r.summary.initialKWh).toBeCloseTo(1, 9);
    expect(r.summary.finalKWh).toBeCloseTo(0, 9);
    expect(r.summary.stockAdjustment).toBeCloseTo(-(4400 / 48) / 1000, 6);
    expect(r.summary.savings).toBeCloseTo(0.2 - 4400 / 48 / 1000, 6);
    expect(r.detail[0].socKWh).toBeCloseTo(1, 9);
  });

  it('charge au départ bornée à la plage de charge', () => {
    const r = simulateBattery(day(), { ...ideal, socMin: 0.2, socInit: 0 });
    expect(r.summary.initialKWh).toBeCloseTo(0.2, 9);
  });

  it('démarre vide et ne compte pas l’énergie restante comme un gain', () => {
    const r = simulateBattery(day(), ideal);
    expect(r.detail[0].socKWh).toBeGreaterThanOrEqual(0);
    expect(r.summary.withBattery).toBeLessThanOrEqual(r.summary.baseCost);
  });
});

describe('explication', () => {
  it('repère les plages de charge (nuit) et de décharge (soirée)', () => {
    const r = simulateBattery([...day('2026-11-19'), ...day('2026-11-20')], { ...ideal, capacityKWh: 3 });
    const c = mainWindows(r.profile, 'charge');
    const d = mainWindows(r.profile, 'discharge');
    expect(c.every((w) => w.end <= 6 * 60)).toBe(true);
    expect(d.every((w) => w.start >= 18 * 60 && w.end <= 22 * 60)).toBe(true);
  });
});

describe('garantie et durée de vie', () => {
  it('dégradation linéaire de la capacité et du rendement jusqu’aux valeurs garanties', () => {
    const p = { capacityKWh: 5, roundTrip: 0.92, warrantyYears: 10, capacityRetention: 0.9, efficiencyRetention: 0.9 };
    expect(agedParams(p, 0).capacityKWh).toBeCloseTo(5);
    expect(agedParams(p, 5).capacityKWh).toBeCloseTo(4.75);
    expect(agedParams(p, 10).roundTrip).toBeCloseTo(0.828);
    expect(agedParams(p, 15).capacityKWh).toBeCloseTo(4.5); // bornée à la fin de garantie
  });

  it('sans dégradation, le cumul vaut N fois l’économie annuelle', () => {
    const r = simulateLifetime(day(), { ...ideal, warrantyYears: 3, capacityRetention: 1, efficiencyRetention: 1 });
    expect(r.byYear).toHaveLength(3);
    expect(r.total).toBeCloseTo(3 * 0.2 * 365, 6);
  });

  it('avec dégradation, chaque année rapporte un peu moins', () => {
    const r = simulateLifetime(day(), { ...ideal, capacityKWh: 2, stepKWh: 0.05, warrantyYears: 10, capacityRetention: 0.5, efficiencyRetention: 1 });
    for (let i = 1; i < r.byYear.length; i++) expect(r.byYear[i].savings).toBeLessThanOrEqual(r.byYear[i - 1].savings + 1e-9);
    expect(r.byYear.at(-1).savings).toBeLessThan(r.byYear[0].savings);
  });

  it('temps de retour interpolé, ou null si non atteint', () => {
    const years = [{ year: 1, cumul: 100 }, { year: 2, cumul: 190 }, { year: 3, cumul: 270 }];
    expect(paybackYears(years, 145)).toBeCloseTo(1.5);
    expect(paybackYears(years, 500)).toBeNull();
    expect(paybackYears(years, null)).toBeNull();
  });
});

describe('cycles garantis', () => {
  // 4 alternances prix bas / prix haut par jour, écarts décroissants : sans limite, 4 cycles par jour
  function wavy(days = 2) {
    const pts = [];
    for (let d = 0; d < days; d++) for (let k = 1; k <= 48; k++) {
      const t = new Date(T('2026-11-19 00:00').getTime() + d * 86_400_000 + k * 1_800_000);
      const block = Math.floor((k - 1) / 6) % 2; // 3 h bas, 3 h haut
      pts.push({ t, v: 2000, p: block ? 160 - 10 * Math.floor((k - 1) / 12) : 50 }); // écarts de 110, 100, 90, 80 €/MWh
    }
    return pts;
  }
  it('sans limite, la batterie cycle à chaque écart', () => {
    expect(simulateBattery(wavy(), ideal).summary.cyclesPerDay).toBeCloseTo(4, 6);
  });
  it('avec une limite, le plafond moyen de cycles par jour est respecté et expliqué', () => {
    const p = { ...ideal, warrantyYears: 10, warrantyCycles: 3650 * 2 }; // 2 cycles par jour
    expect(cyclesCapPerDay(p)).toBeCloseTo(2);
    const r = simulateBattery(wavy(), p);
    expect(r.summary.cyclesPerDay).toBeLessThanOrEqual(2 + 1e-9);
    expect(r.summary.shadowPrice).toBeGreaterThan(0);
    // les 2 meilleurs écarts par jour (110 et 100 €/MWh) ; le coût fictif ne compte pas dans le bilan
    expect(r.summary.savings).toBeCloseTo(2 * (0.11 + 0.1), 6);
  });
});

describe('période simulée', () => {
  it('couverture d’une année et filtrage par dates', () => {
    const pts = [...day('2026-11-19'), ...day('2026-11-20')];
    const c = periodCoverage(pts);
    expect(c.days).toBe(2);
    expect(c.share).toBeCloseTo(2 / 365);
    expect(c.months[10].days).toBe(2);
    expect(c.fullYear).toBe(false);
    expect(pointsBetween(pts, '2026-11-20', '2026-11-20')).toHaveLength(48);
  });
});

describe('explication et couverture', () => {
  it('phrases de stratégie et flux de couverture cohérents', () => {
    const r = simulateBattery([...day('2026-11-19'), ...day('2026-11-20')], { ...ideal, capacityKWh: 2 });
    const txt = explainStrategy(r).join(' ');
    expect(txt).toMatch(/se charge surtout [0-5] h( [0-5]0)? – /); // n'importe quel créneau de la nuit (prix nul)
    expect(txt).toMatch(/restitue son énergie 18 h – /);
    const f = coverageFlows(r.detail);
    for (const x of f) expect(x.gridToLoad + x.battToLoad).toBeCloseTo(x.load, 9);
    const evening = f.find((x) => x.battToLoad > 0);
    expect(evening.load).toBeCloseTo(1, 9); // 1 kW de conso, en partie couverte par la batterie
  });
  it('batterie au repos : explication dédiée', () => {
    const r = simulateBattery(day('2026-11-19', { cheap: 100, dear: 100 }), ideal);
    expect(explainStrategy(r)[0]).toMatch(/reste au repos/);
  });
});

describe('simulateBattery : valorisation au tarif de l’utilisateur', () => {
  // Tarif HC/HP : 0,15 €/kWh de 22 h à 6 h, 0,25 €/kWh sinon (tp en €/kWh)
  const withTariff = (pts) => pts.map((x) => {
    const start = new Date(x.t.getTime() - 1_800_000).getUTCHours();
    return { ...x, tp: start >= 22 || start < 6 ? 0.15 : 0.25 };
  });

  it('batterie idéale de 1 kWh : chargée en HC, restituée en HP → 0,10 €', () => {
    const r = simulateBattery(withTariff(day()), { ...ideal, pricing: 'tariff' });
    expect(r.summary.savings).toBeCloseTo(0.1, 6);
    expect(r.summary.baseCost).toBeCloseTo(8 * 0.15 + 16 * 0.25, 6);
    expect(r.summary.avgChargePrice).toBeCloseTo(150, 6);
    expect(r.summary.avgDischargePrice).toBeCloseTo(250, 6);
  });

  it('les frais de réseau ne s’ajoutent pas au tarif (déjà TTC)', () => {
    const r = simulateBattery(withTariff(day()), { ...ideal, pricing: 'tariff', gridFeeEurPerKWh: 0.1 });
    expect(r.summary.savings).toBeCloseTo(0.1, 6);
  });

  it('option base : aucun écart de prix, la batterie reste au repos', () => {
    const pts = day().map((x) => ({ ...x, tp: 0.2 }));
    const r = simulateBattery(pts, { ...ideal, roundTrip: 0.9, pricing: 'tariff' });
    expect(r.summary.chargedKWh).toBe(0);
    expect(explainStrategy(r)[0]).toMatch(/option base/);
  });

  it('à ton tarif, la réinjection est payée au tarif du créneau, pas au prix spot', () => {
    // Pas de conso le soir ; tarif plat à 0,10 €/kWh, spot à 200 €/MWh le soir : revendre au tarif
    // ne rapporte rien, la batterie reste au repos
    const evening = day('2026-11-19', { loadFn: (h) => (h >= 18 && h < 22 ? 0 : 1000) });
    const flat = simulateBattery(evening.map((x) => ({ ...x, tp: 0.1 })), { ...ideal, pricing: 'tariff', allowExport: true });
    expect(flat.summary.exportedKWh).toBe(0);
    expect(flat.summary.savings).toBeCloseTo(0, 9);
    // Sans conso, HC à 0,15 (22 h – 6 h), HP à 0,25 : 1 kWh chargé en HC, revendu en HP → 0,10 €
    const r = simulateBattery(withTariff(day('2026-11-19', { loadFn: () => 0 })), { ...ideal, pricing: 'tariff', allowExport: true });
    expect(r.summary.exportedKWh).toBeCloseTo(1, 6);
    expect(r.summary.savings).toBeCloseTo(0.1, 6);
  });
});

describe('adviseTariff : tarif minimum', () => {
  const pts = ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19'].flatMap((d) => day(d));
  const tariff = { hp: 0.25, ranges: [[1320, 360]] };
  const total = (hc, params) => simulateLifetime(attachTariff(pts, { kind: 'hchp', hc, ...tariff }), { ...params, pricing: 'tariff' });

  it('la batterie commence à rapporter juste sous HP × rendement', () => {
    const P = { ...ideal, roundTrip: 0.9 };
    const { gainHc, payback } = adviseTariff(pts, P, tariff);
    expect(gainHc).toBeCloseTo(0.2249, 6); // 0,25 × 0,9 = 0,225, gain nul au seuil
    expect(payback).toBeNull();
    expect(total(gainHc, P).first.summary.chargedKWh).toBeGreaterThan(0);
    expect(total(0.2251, P).first.summary.chargedKWh).toBe(0);
  });

  it('remboursement : le prix trouvé rembourse, un prix un peu plus haut ne rembourse plus', () => {
    const P = { ...ideal, roundTrip: 0.9, efficiencyRetention: 0.9, capacityRetention: 0.9, batteryPrice: 300 };
    const { payback } = adviseTariff(pts, P, tariff);
    expect(payback.reachable).toBe(true);
    expect(payback.total).toBeGreaterThanOrEqual(300);
    expect(total(payback.hc, P).total).toBeCloseTo(payback.total, 6);
    expect(total(payback.hc + 0.0005, P).total).toBeLessThan(300);
  });

  it('batterie trop chère : impossible même avec des heures creuses gratuites', () => {
    const { payback } = adviseTariff(pts, { ...ideal, batteryPrice: 5000 }, tariff);
    expect(payback.reachable).toBe(false);
    expect(payback.total).toBeCloseTo(0.25 * 365 * 10, 0);
  });
});
