// Recherche d'un tarif idéal, avec une définition par onglet :
// - Prix : la facture totale la plus basse, sans changer ses habitudes (cheapestTariffs) ;
// - Batterie : le plus petit écart de prix qui rembourse la batterie pendant sa garantie (paybackTariffs).
//
// Sans contrainte, le meilleur tarif serait gratuit. Les prix sont donc toujours calés sur le marché : pour chaque
// plage, coût = prix spot moyen de la plage, pondéré par la consommation française (moyenne simple si elle manque),
// TVA comprise. On compare des formes de tarif, de la plus simple (un prix) à la plus dynamique (prix spot).
// - Prix : prix d'une plage = coût + fixe, le même `fixe` (€/kWh TTC : réseau, taxes, marge) pour toutes les formes ;
// - Batterie : prix = coût × k + constante. k règle l'écart entre les plages (1 = celui du marché) ; la constante est
//   calculée pour que la facture sans batterie reste celle d'aujourd'hui.

import { stepMinutes } from './data.js';
import { DEFAULT_BATTERY, agedParams, simulateBattery, simulateLifetime } from './battery.js';
import { attachRules, normalizeRules, priceValue, toRules } from './tariff-rules.js';

export const VAT = 1.2; // TVA de 20 % sur l'énergie
const DAY = 86_400_000;
const WINTER = [11, 12, 1, 2, 3]; const SUMMER = [4, 5, 6, 7, 8, 9, 10];
const CRITICAL_PER_YEAR = 22; // comme les jours rouges de Tempo
const round4 = (v) => Math.round(v * 1e4) / 1e4;

// ---------- Formes de tarif ----------

const hoursOf = (mask) => { let n = 0; for (let h = 0; h < 24; h++) n += (mask >> h) & 1; return n; };
/** Masque d'heures (bit h = de h à h + 1) -> plages en minutes. */
export function maskRanges(mask) {
  const on = (h) => (mask >> ((h + 24) % 24)) & 1;
  const out = [];
  for (let h = 0; h < 24; h++) {
    if (!on(h) || on(h - 1)) continue;
    let e = h; while (on(e)) e++;
    out.push([h * 60, (e % 24) * 60]);
  }
  return out;
}
const windowMask = (start, len) => { let m = 0; for (let i = 0; i < len; i++) m |= 1 << ((start + i) % 24); return m; };
/** Toutes les combinaisons d'une ou deux plages de 2 h au moins, de `min` à `max` heures au total. */
function windowSets(min, max) {
  const one = [];
  for (let len = 2; len <= max; len++) for (let s = 0; s < 24; s++) one.push([windowMask(s, len), len, s]);
  const all = new Set(one.filter((w) => w[1] >= min).map((w) => w[0]));
  for (const [a, la, sa] of one) {
    for (const [b, lb, sb] of one) {
      if (sb <= sa || la + lb < min || la + lb > max) continue;
      const m = a | b;
      if (hoursOf(m) === la + lb && maskRanges(m).length === 2) all.add(m);
    }
  }
  return [...all];
}
const CHEAP_SETS = windowSets(3, 10); const PEAK_SETS = windowSets(2, 6);

/** Forme de tarif (prix à calculer) : pour chaque classe de jours, des plages d'heures creuses et de pointe. */
function skeleton(classes, bands) {
  const rules = [];
  const tag = (label, c) => (c.label ? `${label}, ${c.label}` : label);
  let rest = 'Heures pleines';
  classes.forEach((c, i) => {
    const { cheap = 0, peak = 0 } = bands[i];
    if (peak) rules.push({ label: tag('Heures de pointe', c), when: { ...c.when, ranges: maskRanges(peak) }, price: 0 });
    if (cheap) rules.push({ label: tag('Heures creuses', c), when: { ...c.when, ranges: maskRanges(cheap) }, price: 0 });
    if (i < classes.length - 1) rules.push({ label: tag('Heures pleines', c), when: { ...c.when }, price: 0 }); else rest = tag('Heures pleines', c);
  });
  return normalizeRules({ rules, label: rest, price: 0 });
}

const ALL = [{ when: {} }];
const SEASONS = [{ label: 'hiver (novembre à mars)', when: { months: WINTER } }, { label: 'été (avril à octobre)', when: { months: SUMMER } }];
const WEEK = [{ label: 'week-end', when: { days: [6, 7] } }, { label: 'semaine', when: { days: [1, 2, 3, 4, 5] } }];

/** Seuil de prix spot moyen du jour (€/MWh) dépassé environ 22 jours par an, ou null si la période est trop courte. */
function criticalThreshold(points, step) {
  const days = new Map();
  for (const pt of points) {
    const d = Math.floor((pt.t.getTime() - step * 60_000) / DAY);
    const a = days.get(d) ?? { s: 0, n: 0 };
    a.s += pt.p; a.n += 1; days.set(d, a);
  }
  const n = Math.round((CRITICAL_PER_YEAR * days.size) / 365);
  if (n < 2) return null;
  const avg = [...days.values()].map((a) => a.s / a.n).sort((a, b) => b - a);
  return Math.floor((avg[n - 1] + avg[n]) / 2);
}

/** Formes comparées, de la plus simple à la plus complexe ; celles que la période ne permet pas de juger sont écartées. */
function families(points) {
  const step = stepMinutes(points);
  const enough = (classes, minDays) => {
    const n = classes.map(() => 0);
    const x = attachRules(points, normalizeRules({ rules: classes.map((c) => ({ when: c.when, price: 0 })), price: 0 }));
    for (const pt of x) for (const [i, share] of pt.parts) if (i < n.length) n[i] += (share * step) / 1440;
    return n.every((d) => d >= minDays);
  };
  const out = [
    { id: 'base', name: 'Un seul prix', classes: ALL, use: [] },
    { id: 'hchp', name: 'Heures creuses et heures pleines', classes: ALL, use: ['cheap'] },
    { id: 'pointe', name: 'Trois prix : creuses, pleines, pointe', classes: ALL, use: ['cheap', 'peak'] },
  ];
  if (enough(WEEK, 4)) out.push({ id: 'weekend', name: 'Heures creuses différentes le week-end', classes: WEEK, use: ['cheap'] });
  if (enough(SEASONS, 30)) {
    out.push({ id: 'saisons', name: 'Heures creuses différentes selon la saison', classes: SEASONS, use: ['cheap'] });
    out.push({ id: 'saisons-pointe', name: 'Trois prix, différents selon la saison', classes: SEASONS, use: ['cheap', 'peak'] });
  }
  const limit = criticalThreshold(points, step);
  if (limit != null) {
    out.push({ id: 'critiques', name: 'Jours chers annoncés la veille', shared: true, use: ['cheap'],
      classes: [{ label: 'jour cher', when: { spot: { dayAbove: limit } } }, { label: 'jour normal', when: {} }] });
  }
  out.push({ id: 'dynamique', name: 'Heures creuses et pointe choisies chaque jour', dynamic: true });
  out.push({ id: 'spot', name: 'Prix spot heure par heure', spot: true });
  return out;
}

const dynamicSkeleton = (n, m) => normalizeRules({
  rules: [
    { label: `Les ${m} heures les plus chères du jour`, when: { spot: { priciestHours: m } }, price: 0 },
    { label: `Les ${n} heures les moins chères du jour`, when: { spot: { cheapestHours: n } }, price: 0 },
  ],
  label: 'Les autres heures', price: 0,
});

// ---------- Prix calés sur le marché ----------

/** Pour chaque règle : énergie consommée (kWh) et coût de marché (€/kWh TTC). */
export const marketCosts = (points, tariff) => costsOf(points, attachRules(points, tariff), tariff.rules.length + 1);

/** Même chose quand les règles de chaque mesure sont déjà connues (`x` : résultat d'attachRules, `n` : nombre de prix). */
function costsOf(points, x, n) {
  const step = stepMinutes(points);
  const weighted = points.every((pt) => pt.l != null);
  const acc = Array.from({ length: n }, () => ({ kwh: 0, w: 0, c: 0 }));
  for (const pt of x) {
    if (pt.p == null) continue;
    for (const [i, share] of pt.parts) {
      const w = share * (weighted ? pt.l : 1);
      acc[i].kwh += ((pt.v * step) / 60_000) * share; acc[i].w += w; acc[i].c += w * (weighted ? pt.pl ?? pt.p : pt.p);
    }
  }
  return acc.map((a) => ({ kwh: a.kwh, cost: a.w > 0 ? (VAT * a.c) / a.w / 1000 : null }));
}

/** Prix de chaque règle = coût × k + constante ; `add(coût moyen payé)` donne la constante (€/kWh). */
function priced(points, sk, k, add, costs = marketCosts(points, sk)) {
  const kwh = costs.reduce((s, a) => s + a.kwh, 0);
  const mean = costs.reduce((s, a) => s + a.kwh * (a.cost ?? 0), 0) / kwh;
  const constant = add(mean * k);
  const value = (i) => round4((costs[i].cost ?? mean) * k + constant);
  return { ...sk, rules: sk.rules.map((r, i) => ({ ...r, price: value(i) })), price: value(sk.rules.length) };
}
/** Coût moyen payé (€/kWh TTC) au prix spot, heure par heure. */
function spotMean(points) {
  let e = 0; let c = 0;
  for (const pt of points) if (pt.p != null) { e += pt.v; c += pt.v * pt.p; }
  return e > 0 ? (VAT * c) / e / 1000 : 0;
}
const spotTariff = (points, k, add) => normalizeRules({
  rules: [], label: 'Toute la journée', price: { spot: round4(VAT * k), add: round4(add(spotMean(points) * k)) },
});

/** Facture (€) et énergie (kWh) d'un tarif, sur les mesures qui ont un prix spot. */
export function billOf(points, tariff) {
  const step = stepMinutes(points); let kwh = 0; let cost = 0;
  for (const pt of attachRules(points, toRules(tariff))) {
    if (pt.p == null || pt.tp == null) continue;
    const e = (pt.v * step) / 60_000; kwh += e; cost += e * pt.tp;
  }
  return { kwh, cost };
}

/** Ce que le tarif actuel ajoute au coût de marché de ses plages (€/kWh TTC) : réseau, taxes et marge. */
export function fixedPart(points, tariff) {
  const { kwh, cost } = billOf(points, tariff);
  if (!(kwh > 0)) return null;
  const market = marketCosts(points, toRules(tariff)).reduce((s, a) => s + a.kwh * (a.cost ?? 0), 0);
  return (cost - market) / kwh;
}

// ---------- Onglet Prix : la facture la plus basse ----------

/** Par classe de jours et par heure : énergie consommée, et coût de marché (poids et somme). */
function hourProfiles(points, classes) {
  const step = stepMinutes(points);
  const weighted = points.every((pt) => pt.l != null);
  const prof = classes.map(() => ({ e: new Float64Array(24), w: new Float64Array(24), c: new Float64Array(24) }));
  const sk = normalizeRules({ rules: classes.map((c) => ({ when: c.when, price: 0 })), price: 0 });
  for (const pt of attachRules(points, sk)) {
    const h = new Date(pt.t.getTime() - step * 60_000).getUTCHours();
    for (const [i, share] of pt.parts) {
      const q = prof[i]; if (!q) continue;
      const w = share * (weighted ? pt.l : 1);
      q.e[h] += pt.v * share; q.w[h] += w; q.c[h] += w * (weighted ? pt.pl ?? pt.p : pt.p);
    }
  }
  return prof;
}
/** Coût payé avec un prix par groupe d'heures, chacun au coût moyen de marché de son groupe. */
function groupedCost(prof, cheap, peak) {
  let total = 0;
  for (const mask of [cheap, peak, ~(cheap | peak)]) {
    let e = 0; let w = 0; let c = 0;
    for (let h = 0; h < 24; h++) if ((mask >> h) & 1) { e += prof.e[h]; w += prof.w[h]; c += prof.c[h]; }
    if (w > 0) total += (e * c) / w;
  }
  return total;
}
const meanCost = (prof, mask) => { let w = 0; let c = 0; for (let h = 0; h < 24; h++) if ((mask >> h) & 1) { w += prof.w[h]; c += prof.c[h]; } return w > 0 ? c / w : 0; };

/** Plages qui donnent la facture la plus basse pour une ou plusieurs classes de jours qui les partagent. */
function bestBands(profs, use) {
  const cost = (cheap, peak) => profs.reduce((s, q) => s + groupedCost(q, cheap, peak), 0);
  // Chaque plage, prise seule, doit être moins chère (ou plus chère) sur le marché que les heures pleines
  const beats = (m, sign) => maskRanges(m).every(([a, b]) => {
    const one = windowMask(a / 60, ((b - a + 1440) % 1440) / 60);
    return profs.every((q) => sign * (meanCost(q, one) - meanCost(q, ~(cheap | peak | m))) > 0);
  });
  let cheap = 0; let peak = 0;
  const pick = (sets, f, ok) => {
    let best = 0; let bestCost = Infinity;
    for (const m of sets) { if (!ok(m)) continue; const v = f(m); if (v < bestCost - 1e-9) { bestCost = v; best = m; } }
    return best;
  };
  for (let i = 0; i < (use.includes('peak') ? 3 : 1); i++) {
    if (use.includes('cheap')) { cheap = 0; cheap = pick(CHEAP_SETS, (m) => cost(m, peak), (m) => !(m & peak) && beats(m, -1)); }
    if (use.includes('peak')) { peak = 0; peak = pick(PEAK_SETS, (m) => cost(cheap, m), (m) => !(m & cheap) && beats(m, 1)); }
  }
  return { cheap, peak };
}

/**
 * Formes de tarif classées par facture, sans changer sa consommation. `fixed` : part fixe (€/kWh TTC).
 * Renvoie { days, kwh, fixed, items: [{ id, name, tariff, cost }] }, de la moins chère à la plus chère.
 */
export function cheapestTariffs(points, fixed) {
  const pts = points.filter((x) => x.p != null);
  const add = () => fixed;
  const items = families(pts).map((f) => {
    let tariff;
    if (f.spot) tariff = spotTariff(pts, 1, add);
    else if (f.dynamic) {
      const all = [3, 4, 6, 8].flatMap((n) => [2, 3, 4, 6].map((m) => priced(pts, dynamicSkeleton(n, m), 1, add)));
      tariff = all.map((t) => [billOf(pts, t).cost, t]).sort((a, b) => a[0] - b[0])[0][1];
    } else {
      const profs = hourProfiles(pts, f.classes);
      const bands = f.shared ? f.classes.map(((b) => () => b)(bestBands(profs, f.use))) : profs.map((q) => bestBands([q], f.use));
      if (f.use.length && bands.some((b) => f.use.some((u) => !b[u]))) return null; // aucune plage ne convient
      tariff = priced(pts, skeleton(f.classes, bands), 1, add);
    }
    return { id: f.id, name: f.name, tariff: { ...tariff, name: f.name }, cost: billOf(pts, tariff).cost };
  }).filter(Boolean);
  const step = stepMinutes(pts);
  return { days: (pts.length * step) / 1440, kwh: billOf(pts, items[0].tariff).kwh, fixed, items: items.sort((a, b) => a.cost - b.cost) };
}

// ---------- Onglet Batterie : le plus petit écart qui rembourse ----------

/** Plages candidates d'une classe de jours, les moins chères (ou les plus chères) du marché pour chaque durée. */
function marketWindows(prof, kind, avoid = 0) {
  const sign = kind === 'peak' ? -1 : 1;
  const best = new Map();
  for (const m of kind === 'peak' ? PEAK_SETS : CHEAP_SETS) {
    if (m & avoid) continue;
    const hours = hoursOf(m);
    if (!(kind === 'peak' ? [2, 4, 6] : [3, 5, 8]).includes(hours)) continue;
    const key = `${hours}/${maskRanges(m).length}`; const v = sign * meanCost(prof, m);
    if (!best.has(key) || v < best.get(key)[0]) best.set(key, [v, m]);
  }
  return [...best.values()].map((x) => x[1]);
}
const average = (profs) => profs.reduce((s, q) => ({ e: s.e.map((x, h) => x + q.e[h]), w: s.w.map((x, h) => x + q.w[h]), c: s.c.map((x, h) => x + q.c[h]) }));

/**
 * Palier de charge plus grossier, pour comparer vite : entre `from` et `to` paliers, celui où la puissance maximale
 * tombe le plus près d'un nombre entier de paliers (l'arrondi vers le bas briderait la batterie). `h` : durée d'un pas.
 */
function coarseStep(P, h, from, to) {
  const usable = P.capacityKWh * (P.socMax - P.socMin); const eta = Math.sqrt(P.roundTrip);
  const loss = (x) => (x < 1 ? 1 : (x - Math.floor(x + 1e-9)) / x);
  let best = usable / to; let bestLoss = Infinity;
  for (let n = from; n <= to; n++) {
    const dq = usable / n;
    const l = Math.max(loss((P.powerKW * h * eta) / dq), loss((P.powerKW * h) / eta / dq));
    if (l < bestLoss - 1e-9) { bestLoss = l; best = dq; }
  }
  return best;
}

export const MAX_SCALE = 4; // au-delà de 4 fois l'écart du marché, un tarif n'est plus crédible

/**
 * Pour chaque forme de tarif, le plus petit écart (k × celui du marché) qui rembourse la batterie pendant la
 * garantie, à facture sans batterie inchangée. Le prix le plus bas ne descend pas sous 0 (sauf au prix spot).
 * Renvoie { current: facture actuelle, items: [{ id, name, tariff, k, reachable, total, savingsPerYear, spread }] },
 * du plus petit k au plus grand, puis les formes qui ne remboursent pas. Le premier résultat est vérifié année par
 * année ; les autres sont estimés à partir d'une batterie à mi-vie.
 */
export function paybackTariffs(points, params, current, onProgress = () => {}) {
  const P = { ...DEFAULT_BATTERY, ...params, pricing: 'tariff' };
  const pts = points.filter((x) => x.p != null);
  const { cost, kwh } = billOf(pts, current);
  const add = (mean) => cost / kwh - mean; // facture sans batterie inchangée
  const target = P.batteryPrice; const years = Math.max(1, Math.round(P.warrantyYears));
  const step = stepMinutes(pts) / 60;
  const mid = agedParams(P, years / 2);
  const fine = { ...mid, stepKWh: coarseStep(mid, step, 20, 34) };
  const exact = Math.max(P.stepKWh, P.capacityKWh / 50);
  const rough = { ...mid, stepKWh: coarseStep(mid, step, 10, 18) };
  const list = families(pts).filter((f) => f.id !== 'base');

  // Les règles qui s'appliquent à chaque mesure ne dépendent pas des prix : on ne les cherche qu'une fois par forme
  const prepared = new Map();
  const prepare = (sk) => {
    if (!prepared.has(sk)) { const x = attachRules(pts, sk); prepared.set(sk, { x, costs: costsOf(pts, x, sk.rules.length + 1) }); }
    return prepared.get(sk);
  };
  const withPrices = (sk, k) => (sk.spot ? spotTariff(pts, k, add) : priced(pts, sk, k, add, prepare(sk).costs));
  const pointsAt = (sk, k) => {
    const t = withPrices(sk, k);
    if (sk.spot) return attachRules(pts, t);
    const prices = [...t.rules.map((r) => r.price), t.price];
    return prepare(sk).x.map(({ t: at, v, p, parts }) => ({ t: at, v, p, tp: parts.reduce((s, [i, share]) => s + share * prices[i], 0) }));
  };
  // Le coût fictif des cycles suit l'écart de prix : on repart du dernier trouvé, au prorata de k. S'il laisse
  // dépasser les cycles garantis, recherche complète.
  const shadows = {};
  const perYear = (sk, k, setting, key) => {
    const x = pointsAt(sk, k); const last = shadows[key];
    let r = last > 0 && k > 0 ? simulateBattery(x, setting, { shadowGuess: last * k * 1.02 }) : null;
    if (!r || r.summary.cyclesPerDay > r.summary.cycleCapPerDay + 1e-9) r = simulateBattery(x, setting);
    shadows[key] = k > 0 ? r.summary.shadowPrice / k : 0;
    return r.summary.savingsPerYear;
  };
  const best = (skeletons, key) => {
    let out = null;
    for (const s of skeletons) { const v = perYear(s.sk, 1, rough, key); if (!out || v > out.v + 1e-9) out = { ...s, v }; }
    return out;
  };
  /** Forme retenue : à écart de marché, celle où la batterie rapporte le plus. */
  function shape(f) {
    if (f.spot) return { spot: true };
    if (f.dynamic) return best([3, 5, 8].flatMap((n) => [2, 4, 6].map((m) => ({ sk: dynamicSkeleton(n, m) }))), f.id).sk;
    const profs = hourProfiles(pts, f.classes);
    const search = f.shared ? [average(profs)] : profs;
    let bands = search.map((q) => ({ cheap: marketWindows(q, 'cheap')[0], peak: 0 }));
    const full = (b) => (f.shared ? f.classes.map(() => b[0]) : b);
    for (const kind of f.use) {
      search.forEach((q, i) => {
        const options = marketWindows(q, kind, kind === 'peak' ? bands[i].cheap : 0)
          .map((m) => bands.map((b, j) => (j === i ? { ...b, [kind]: m } : b)));
        if (options.length) bands = best(options.map((b) => ({ b, sk: skeleton(f.classes, full(b)) })), f.id).b;
      });
    }
    return skeleton(f.classes, full(bands));
  }
  /** Plus grand écart possible sans prix négatif. */
  function maxScale(sk) {
    if (sk.spot) return MAX_SCALE;
    const mean = cost / kwh;
    const low = (k) => { const t = withPrices(sk, k); return Math.min(t.price, ...t.rules.map((r) => r.price)); };
    const slope = mean - low(1); // le prix le plus bas baisse de `slope` quand k augmente de 1
    return slope > 0 ? Math.min(MAX_SCALE, (mean - 1e-4) / slope) : MAX_SCALE;
  }

  const items = list.map((f, n) => {
    const sk = shape(f);
    onProgress(((n + 0.6) / list.length) * 0.8);
    const kMax = maxScale(sk);
    delete shadows[f.id];
    const total = (k) => years * perYear(sk, k, fine, f.id);
    let hi = kMax; let fHi = total(hi) - target;
    const reachable = fHi >= 0;
    if (reachable) {
      let lo = 0; let fLo = total(0) - target;
      if (fLo >= 0) { hi = 0; fHi = fLo; }
      for (let i = 0; i < 5 && hi - lo > 0.01 && fHi > 0.004 * target; i++) {
        let k = lo + ((hi - lo) * -fLo) / (fHi - fLo); // interpolation, avec un peu de marge des deux côtés
        k = Math.min(hi - 0.02 * (hi - lo), Math.max(lo + 0.02 * (hi - lo), k * 1.003));
        const v = total(k) - target;
        if (v >= 0) { hi = k; fHi = v; } else { lo = k; fLo = v; }
      }
    }
    onProgress(((n + 1) / list.length) * 0.8);
    return { id: f.id, name: f.name, sk, k: hi, kMax, reachable, total: fHi + target };
  });
  items.sort((a, b) => (b.reachable - a.reachable) || (a.reachable ? a.k - b.k : b.total - a.total));

  // Le premier est vérifié avec le vieillissement année par année, et corrigé s'il manque un peu d'écart
  const first = items[0]; let k = first.k; let ok = null;
  for (let i = 0; i < 4; i++) {
    const { total } = simulateLifetime(pointsAt(first.sk, k), { ...P, stepKWh: exact });
    onProgress(Math.min(0.99, 0.8 + 0.06 * (i + 1)));
    if (!ok || (total >= target ? !ok.reachable || k < ok.k : !ok.reachable && total > ok.total)) ok = { k, total, reachable: total >= target };
    if (ok.reachable && (ok.total < 1.01 * target || total < target)) break;
    if (!ok.reachable && k >= first.kMax) break;
    k = Math.min(first.kMax, k * (total > 0 ? Math.min(1.5, 1 + 0.7 * ((1.004 * target) / total - 1)) : 1.5));
  }
  Object.assign(first, ok, { verified: true });
  return {
    params: P, current: { cost, kwh },
    items: items.map(({ sk, ...it }) => {
      const tariff = { ...withPrices(sk, it.k), name: it.name };
      return { ...it, tariff, spread: spreadOf(pts, tariff) };
    }),
  };
}

/** Écart (€/kWh) entre le prix le plus haut et le plus bas ; au prix spot, écart moyen sur une journée. */
export function spreadOf(points, tariff) {
  if (typeof tariff.price === 'number') { const all = [tariff.price, ...tariff.rules.map((r) => r.price)]; return Math.max(...all) - Math.min(...all); }
  const days = new Map(); const step = stepMinutes(points);
  for (const pt of points) {
    const v = priceValue(tariff.price, pt.p); if (v == null) continue;
    const d = Math.floor((pt.t.getTime() - step * 60_000) / DAY); const a = days.get(d) ?? [Infinity, -Infinity];
    days.set(d, [Math.min(a[0], v), Math.max(a[1], v)]);
  }
  return [...days.values()].reduce((s, a) => s + a[1] - a[0], 0) / days.size;
}
