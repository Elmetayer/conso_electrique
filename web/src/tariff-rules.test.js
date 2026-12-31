import { describe, expect, it } from 'vitest';
import { parseTimestamp } from './data.js';
import { attachTariff, normalizeTariff, summarizeTariff } from './tariff.js';
import { frenchHolidays, toRules } from './tariff-rules.js';

const T = (s) => parseTimestamp(s).getTime();
/** Mesures de 1 kW, pas de `step` min, à partir d'un minuit ; prix spot spotFn(heure, jour) en €/MWh. */
function days(from, n, { step = 30, spotFn = () => 100 } = {}) {
  const pts = [];
  for (let k = 0; k < (n * 1440) / step; k++) {
    const start = T(`${from} 00:00`) + k * step * 60_000; const h = ((k * step) % 1440) / 60;
    pts.push({ t: new Date(start + step * 60_000), v: 1000, p: spotFn(h, Math.floor((k * step) / 1440)) });
  }
  return pts;
}
const rules = (t) => { const r = normalizeTariff({ kind: 'rules', ...t }); expect(r).not.toBeNull(); return r; };
/** Prix du créneau qui commence à l'instant donné. */
const at = (pts, when, step = 30) => pts.find((x) => x.t.getTime() === T(when) + step * 60_000).tp;

describe('tarif à règles', () => {
  it('la première règle qui convient gagne, sinon le prix par défaut ; plage passant minuit', () => {
    const t = rules({ price: 0.2, rules: [{ when: { ranges: [[1080, 1200]] }, price: 0.3 }, { when: { ranges: [[1320, 360], [1140, 1260]] }, price: 0.1 }] });
    const x = attachTariff(days('2026-11-18', 1), t);
    expect(at(x, '2026-11-18 02:00')).toBe(0.1);
    expect(at(x, '2026-11-18 12:00')).toBe(0.2);
    expect(at(x, '2026-11-18 19:30')).toBe(0.3);
    expect(at(x, '2026-11-18 20:30')).toBe(0.1);
  });
  it('créneau à cheval sur une limite : prorata, comme en HC / HP', () => {
    const hchp = { kind: 'hchp', hp: 0.25, hc: 0.15, ranges: [[1335, 375]] };
    const pts = days('2026-11-18', 2, { step: 60 });
    const a = attachTariff(pts, hchp); const b = attachTariff(pts, toRules(hchp));
    a.forEach((x, i) => expect(b[i].tp).toBeCloseTo(x.tp, 12));
    expect(summarizeTariff(b, toRules(hchp)).cost).toBeCloseTo(summarizeTariff(a, hchp).cost, 9);
  });
  it('semaine, week-end, jours fériés et mois', () => {
    const t = rules({ price: 0.2, rules: [{ when: { days: [6, 7], holidays: true }, price: 0.1 }, { when: { months: [11] }, price: 0.15 }] });
    const x = attachTariff(days('2026-11-09', 25), t);
    expect(at(x, '2026-11-11 12:00')).toBe(0.1); // mercredi férié
    expect(at(x, '2026-11-12 12:00')).toBe(0.15);
    expect(at(x, '2026-11-14 12:00')).toBe(0.1); // samedi
    expect(at(x, '2026-12-01 12:00')).toBe(0.2);
    const no = attachTariff(days('2026-11-09', 5), rules({ price: 0.2, rules: [{ when: { holidays: false }, price: 0.1 }] }));
    expect(at(no, '2026-11-11 12:00')).toBe(0.2);
    expect(at(no, '2026-11-12 12:00')).toBe(0.1);
  });
  it('Tempo : la nuit appartient à la couleur de la veille', () => {
    const t = rules({ dayStart: 360, calendar: { default: 'bleu', days: { '2026-01-06': 'rouge' } }, price: 0.16,
      rules: [{ when: { colors: ['rouge'], ranges: [[360, 1320]] }, price: 0.7 }, { when: { colors: ['rouge'] }, price: 0.15 }, { when: { ranges: [[1320, 360]] }, price: 0.13 }] });
    const x = attachTariff(days('2026-01-05', 3), t);
    expect(at(x, '2026-01-06 05:30')).toBe(0.13);
    expect(at(x, '2026-01-06 06:00')).toBe(0.7);
    expect(at(x, '2026-01-07 05:30')).toBe(0.15);
    expect(at(x, '2026-01-07 06:00')).toBe(0.16);
  });
  it('prix spot : formule, plafond, et prix manquant', () => {
    const pts = days('2026-11-18', 1, { spotFn: (h) => (h === 0 ? null : h < 12 ? 50 : 900) });
    const x = attachTariff(pts, rules({ price: { spot: 1.2, add: 0.1, max: 0.5 }, rules: [] }));
    expect(at(x, '2026-11-18 00:00')).toBeNull();
    expect(at(x, '2026-11-18 03:00')).toBeCloseTo(0.16, 12);
    expect(at(x, '2026-11-18 15:00')).toBe(0.5);
  });
  it('heures les moins et les plus chères du jour, jours chers', () => {
    const pts = days('2026-11-18', 2, { spotFn: (h, d) => (d ? 200 : 0) + (d ? 24 - Math.floor(h) : Math.floor(h)) });
    const t = rules({ price: 0.2, rules: [{ when: { spot: { priciestHours: 2, dayAbove: 100 } }, price: 0.9 }, { when: { spot: { cheapestHours: 3 } }, price: 0.1 }] });
    const x = attachTariff(pts, t);
    expect(['00:00', '02:30', '03:00', '23:00'].map((h) => at(x, `2026-11-18 ${h}`))).toEqual([0.1, 0.1, 0.2, 0.2]);
    expect(['00:00', '01:30', '02:00', '21:00'].map((h) => at(x, `2026-11-19 ${h}`))).toEqual([0.9, 0.9, 0.2, 0.1]);
  });
  it('bilan par prix : les parts se somment', () => {
    const t = rules({ price: 0.2, rules: [{ label: 'Nuit', when: { ranges: [[0, 345]] }, price: 0.1 }] });
    const s = summarizeTariff(attachTariff(days('2026-11-18', 1), t), t);
    expect(s.byRule.map((r) => r.kwh)).toEqual([expect.closeTo(5.75, 9), expect.closeTo(18.25, 9)]);
    expect(s.byRule[0].cost + s.byRule[1].cost).toBeCloseTo(s.cost, 9);
  });
  it('refuse un tarif incomplet', () => {
    const bad = (t) => expect(normalizeTariff({ kind: 'rules', ...t })).toBeNull();
    bad({ rules: [] });
    bad({ price: 0.2, rules: [{ when: { ranges: [[60, 60]] }, price: 0.1 }] });
    bad({ price: 0.2, rules: [{ when: { days: [0] }, price: 0.1 }] });
    bad({ price: 0.2, rules: [{ when: { colors: ['rouge'] }, price: 0.1 }] });
    bad({ price: 0.2, rules: [{ when: { spot: { inconnu: 2 } }, price: 0.1 }] });
  });
  it('jours fériés mobiles', () => {
    for (const d of ['2026-04-06', '2026-05-14', '2026-05-25']) expect(frenchHolidays(2026).has(T(`${d} 00:00`))).toBe(true);
    expect(frenchHolidays(2026).size).toBe(11);
  });
});
