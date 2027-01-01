import { describe, expect, it } from 'vitest';
import { calendarMisses, chooseManual, chooseOffer, editOffer, meterRanges, offerName, withoutOffer } from './offer-choice.js';
import { blankDynamic } from './offers-rules.js';
import { normalizeTariff, parseRanges } from './tariff.js';

const USUAL = '22:00-06:00';
const mine = { kind: 'base', base: '0,2', hp: '', hc: '', ranges: '' };
const night = { ranges: parseRanges(USUAL), own: false };
const hchp = { f: 'EDF', o: 'ZEN', kva: 6, opt: 'hchp', abo: 15.9, hp: 0.2059, hc: 0.1531 };
const base = { f: 'B', o: 'UN', kva: 6, opt: 'base', abo: 15, base: 0.19 };
const tariffOf = (r) => ({ kind: 'hchp', hp: 1, hc: 1, ranges: parseRanges(r.ranges) });

describe('offre choisie comme tarif', () => {
  it('reprend prix, plages et nom', () => {
    const r = chooseOffer(mine, hchp, night);
    expect(r).toMatchObject({ kind: 'hchp', hp: '0,2059', hc: '0,1531', ranges: USUAL });
    expect(offerName(r)).toBe('EDF ZEN');
    expect(offerName(mine)).toBe('');
  });
  it('revient au tarif saisi, même après plusieurs offres', () => {
    expect(withoutOffer(chooseOffer(chooseOffer(mine, hchp, night), base, night))).toEqual(mine);
  });
  it('garde le nom si les prix sont changés, et le signale', () => {
    const r = chooseOffer(mine, hchp, night);
    expect(offerName(editOffer(r.offer, { ...r, hp: '0,3' }))).toBe('EDF ZEN (modifiée)');
    const m = chooseManual(mine, 'FRANK', blankDynamic('FRANK'), night);
    expect(normalizeTariff(m.rules)).toBeNull();
    expect(offerName(editOffer(m.offer, m))).toBe('FRANK');
    expect(editOffer(undefined, mine)).toEqual(mine);
  });
  it('ne prend pas les plages par défaut ou de Tempo pour celles du compteur', () => {
    const r = chooseOffer(mine, hchp, night);
    expect(meterRanges(r, tariffOf(r), USUAL)).toBeNull();
    const edited = { ...r, ranges: '23:00-07:00' };
    expect(meterRanges(edited, tariffOf(edited), USUAL)).toEqual([[1380, 420]]);
    const tempo = chooseOffer(edited, { ...base, opt: 'rules', tariff: { kind: 'rules', rules: [{ label: 'Bleu, heures creuses', when: { ranges: [[1320, 360]] }, price: 1 }], price: 1 } }, { ranges: [[1380, 420]], own: true });
    expect(meterRanges(tempo, tempo.rules, USUAL)).toEqual([[1380, 420]]);
  });
  it('signale des mesures hors du calendrier Tempo', () => {
    const points = [{ t: new Date('2026-01-02T00:30Z') }, { t: new Date('2026-01-04T00:00Z') }];
    const t = (to) => ({ calendar: { from: '2026-01-01', to } });
    expect(calendarMisses(t('2026-01-03'), points)).toBe(false);
    expect(calendarMisses(t('2026-01-02'), points)).toBe(true);
    expect(calendarMisses({ kind: 'base' }, points)).toBe(false);
  });
});
