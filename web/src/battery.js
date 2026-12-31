// Simulation d'une batterie domestique pilotée sur le prix spot (day-ahead).
//
// Algorithme : programmation dynamique sur l'état de charge, discrétisé par paliers (0,1 kWh par
// défaut). À chaque pas de temps, la batterie peut se charger, rester au repos ou se décharger ;
// on cherche la suite de décisions qui minimise le coût total sur un horizon donné, en tenant
// compte du rendement, de la puissance maximale, de l'usure, du soutirage maximal et, si l'option
// est active, de la réinjection au réseau.
//
// Mode réaliste : les prix day-ahead du lendemain sont connus vers 13 h. On replanifie donc chaque
// jour à 13 h sur l'horizon des prix connus (jusqu'à la fin du lendemain) et on n'applique les
// décisions que jusqu'au 13 h suivant. Avant le premier 13 h, l'horizon s'arrête à la fin du jour.
// Charge au départ réglable (socInit, vide par défaut). Pour ne pas créer de gain artificiel, la
// variation du stock entre le début et la fin est valorisée au prix spot moyen de la période
// (énergie restituable, donc après pertes de décharge) et intégrée à l'économie.
//
// Conventions (cf. data.js) : mesures horodatées en FIN d'intervalle (heure murale stockée en UTC),
// v = puissance moyenne en W, p = prix day-ahead en €/MWh (null si inconnu), tp = prix au tarif de
// l'utilisateur en €/kWh (cf. tariff.js).
//
// Deux valorisations (paramètre pricing) :
// - 'spot' : contrat dont le prix suit le day-ahead (+ réseau et taxes par kWh soutiré) ;
// - 'tariff' : tarif de l'utilisateur (base ou heures creuses / heures pleines, TTC) ; la batterie
//   est alors optimisée sur ce tarif, qui s'applique à la charge comme à la décharge.
//
// Énergie réinjectée au réseau (paramètre exportMode), avec les mêmes choix pour les deux valorisations :
// - 'none' : pas de réinjection, la batterie ne couvre que la consommation ;
// - 'fixed' : prix fixe (exportPrice) ;
// - 'spot' : prix spot du créneau moins une commission (exportFee) ;
// - 'slot' : prix d'achat du créneau (tarif, ou prix spot hors réseau et taxes), l'hypothèse la plus favorable.

import { stepMinutes } from './data.js';
import { attachTariff } from './tariff.js';

export const DEFAULT_BATTERY = {
  capacityKWh: 5, // capacité utile
  powerKW: 2.5, // puissance max de charge et de décharge (côté réseau)
  roundTrip: 0.92, // rendement : part de l'énergie chargée qui est restituée
  socMin: 0.1, // plage de charge utilisable
  socMax: 1,
  socInit: null, // charge au départ (fraction de la capacité) ; null = minimum de la plage (vide)
  wearEurPerKWh: 0, // coût par kWh restitué (facultatif ; l'usure passe par la garantie ci-dessous)
  warrantyYears: 10, // durée garantie par le constructeur
  warrantyCycles: 6000, // cycles garantis sur cette durée (0 = pas de limite)
  capacityRetention: 0.9, // capacité garantie en fin de garantie (part de la capacité initiale)
  efficiencyRetention: 0.9, // rendement garanti en fin de garantie (part du rendement initial)
  batteryPrice: null, // prix de la batterie installée (€), pour le temps de retour
  gridFeeEurPerKWh: 0, // réseau + taxes par kWh soutiré (s'ajoute au prix spot)
  maxImportKW: 0, // soutirage max (puissance souscrite), 0 = sans limite
  exportMode: 'none', // valorisation de l'énergie réinjectée : 'none', 'fixed', 'spot' ou 'slot'
  exportPrice: 0, // €/kWh réinjecté, en mode 'fixed'
  exportFee: 0, // €/kWh retenu par l'acheteur sur le prix spot, en mode 'spot'
  pricing: 'spot', // 'spot' ou 'tariff' (prix tp de chaque mesure)
  replanHour: 13, // heure de publication des prix du lendemain
  stepKWh: 0.1, // finesse de la discrétisation
};

const H = 3_600_000;
const TIE_BREAK = 1e-7; // € par palier déplacé, sans effet sur le bilan
const DAY = 86_400_000;

/** Débuts de planification (index de pas) et fin d'horizon associée, en mode réaliste. */
export function planningEpochs(starts, replanHour = 13) {
  const n = starts.length;
  const epochs = [];
  const dayEnd = (ms, extraDays) => Math.floor(ms / DAY) * DAY + (1 + extraDays) * DAY;
  let i = 0;
  while (i < n) {
    const t = starts[i];
    const hour = (t % DAY) / H;
    const horizonEnd = dayEnd(t, hour >= replanHour ? 1 : 0);
    const nextReplan = hour >= replanHour ? Math.floor(t / DAY) * DAY + DAY + replanHour * H : Math.floor(t / DAY) * DAY + replanHour * H;
    let commit = i; while (commit < n && starts[commit] < nextReplan) commit++;
    let end = i; while (end < n && starts[end] < horizonEnd) end++;
    epochs.push({ from: i, commitTo: Math.max(commit, i + 1), to: Math.max(end, commit, i + 1) });
    i = Math.max(commit, i + 1);
  }
  return epochs;
}

/**
 * Optimise un horizon [from, to[ à partir de l'état s0 (index de palier) ; renvoie les décisions
 * (variation de palier par pas) de from à to.
 */
function optimizeHorizon(steps, from, to, s0, m) {
  const len = to - from;
  const S = m.nStates;
  const INF = Infinity;
  let next = new Float64Array(S); // coût futur, nul à la fin de l'horizon
  let cur = new Float64Array(S);
  const choice = new Int16Array(len * S);
  const costs = new Float64Array(m.kDis + m.kChg + 1); // coût de chaque décision, le même quel que soit l'état de charge
  for (let k = len - 1; k >= 0; k--) {
    const st = steps[from + k];
    const down = st.p == null ? 0 : m.kDis; const up = st.p == null ? 0 : m.kChg;
    for (let d = -down; d <= up; d++) {
      // coût fictif par kWh restitué (respect des cycles garantis) : guide le choix, hors bilan ;
      // départage des égalités : à coût égal, le moins d'énergie déplacée (donc le moins de cycles)
      const shadow = d < 0 ? -d * m.dq * m.etaD * m.shadow : 0;
      costs[d + m.kDis] = stepCost(st, d, m) + shadow + TIE_BREAK * Math.abs(d);
    }
    for (let s = 0; s < S; s++) {
      let best = INF; let bestD = 0;
      const lo = Math.max(-s, -down); const hi = Math.min(S - 1 - s, up);
      for (let d = lo; d <= hi; d++) {
        const total = costs[d + m.kDis] + next[s + d];
        if (total < best - 1e-12) { best = total; bestD = d; }
      }
      cur[s] = best; choice[k * S + s] = bestD;
    }
    [cur, next] = [next, cur];
  }
  const out = new Int16Array(len);
  let s = s0;
  for (let k = 0; k < len; k++) { const d = choice[k * S + s]; out[k] = d; s += d; }
  return out;
}

/** Prix d'achat (€/MWh) d'une mesure : tarif de l'utilisateur ou prix spot, hors réseau et taxes ; null si inconnu. */
const buyPriceAt = (pt, P) => (P.pricing === 'tariff' ? (pt.tp == null ? null : pt.tp * 1000) : (pt.p ?? null));

/** Prix (€/MWh) d'un kWh réinjecté sur une mesure ; null si la réinjection est exclue. `buy` : prix d'achat du créneau. */
function exportPriceAt(pt, buy, P) {
  if (P.exportMode === 'fixed') return P.exportPrice * 1000;
  if (P.exportMode === 'spot') return pt.p == null ? null : pt.p - P.exportFee * 1000;
  return P.exportMode === 'slot' ? buy : null;
}

/** Coût (€) d'un pas pour une variation de d paliers ; Infinity si la décision est interdite. */
function stepCost(st, d, m) {
  const dE = d * m.dq; // énergie stockée (kWh), > 0 en charge
  const charge = dE > 0 ? dE / m.etaC : 0; // kWh pris au réseau pour charger
  const discharge = dE < 0 ? -dE * m.etaD : 0; // kWh restitués
  const net = st.load + charge - discharge; // kWh soutirés (< 0 : réinjectés)
  if (net < -1e-9 && st.sell == null) return Infinity;
  if (m.maxImport > 0 && charge > 0 && net > Math.max(m.maxImport, st.load) + 1e-9) return Infinity;
  if (st.p == null) return 0;
  const price = st.p / 1000;
  const grid = net >= 0 ? net * (price + m.fee) : net * (st.sell / 1000);
  return grid + discharge * m.wear;
}

/**
 * Simule la batterie sur des mesures valorisées (v en W, p en €/MWh).
 * Renvoie le bilan, le détail par pas et les éléments d'explication de la stratégie.
 */
export function simulateBattery(points, params = {}, { shadowGuess = null } = {}) {
  const P = { ...DEFAULT_BATTERY, ...params };
  const cap = cyclesCapPerDay(P);
  if (P._shadowEurPerMWh != null || !cap) return runBattery(points, P);
  // Cycles garantis : plus petit coût fictif par kWh restitué qui respecte le plafond de cycles par jour
  // (relaxation lagrangienne)
  const run = (shadow) => runBattery(points, { ...P, _shadowEurPerMWh: shadow });
  const fits = (r) => r.summary.cyclesPerDay <= cap + 1e-9;
  let lo; let hi; let best; let tol = 0.25;
  if (shadowGuess == null) {
    const r = run(0);
    if (fits(r)) return r;
    const prices = points.flatMap((x) => { const buy = buyPriceAt(x, P); return [buy, exportPriceAt(x, buy, P)]; }).filter((x) => x != null);
    lo = 0; hi = Math.max(1, Math.max(...prices) - Math.min(...prices));
    best = run(hi);
  } else {
    // coût fictif d'une batterie un peu plus neuve : on le garde s'il utilise bien le plafond, sinon on cherche juste en dessous
    hi = shadowGuess; best = run(hi); tol = 1;
    for (let width = 4; ; width *= 4) {
      if (hi === 0 || best.summary.cyclesPerDay >= 0.9 * cap) return best;
      lo = Math.max(0, hi - width);
      const r = run(lo);
      if (!fits(r)) break;
      hi = lo; best = r;
    }
  }
  for (let i = 0; i < 14 && hi - lo > tol; i++) {
    const mid = (lo + hi) / 2;
    const rm = run(mid);
    if (fits(rm)) { hi = mid; best = rm; } else lo = mid;
  }
  // Écarts de prix identiques (deux plages d'heures creuses, revente à prix fixe) : au même coût fictif, tous
  // les cycles sont lancés ou aucun. On garde alors les deux coûts qui encadrent le plafond, et chaque plan
  // utilise le plus bas tant que le budget de cycles le permet.
  if (best.summary.cyclesPerDay < 0.95 * cap) {
    const mixed = runBattery(points, { ...P, _shadowEurPerMWh: hi, _shadowLowEurPerMWh: lo });
    if (fits(mixed) && mixed.summary.savings > best.summary.savings) best = mixed;
  }
  return best;
}

/** Plafond moyen de cycles par jour autorisé par la garantie (0 = sans limite). */
export const cyclesCapPerDay = (P) => (P.warrantyCycles > 0 && P.warrantyYears > 0 ? P.warrantyCycles / (P.warrantyYears * 365) : 0);

function runBattery(points, P) {
  const tariffMode = P.pricing === 'tariff';
  const fee = tariffMode ? 0 : P.gridFeeEurPerKWh; // le tarif est TTC
  const stepMin = stepMinutes(points);
  const h = stepMin / 60;
  const etaC = Math.sqrt(P.roundTrip); const etaD = Math.sqrt(P.roundTrip);
  const usable = P.capacityKWh * (P.socMax - P.socMin);
  const nStates = Math.max(1, Math.round(usable / P.stepKWh)) + 1;
  const dq = usable / (nStates - 1 || 1);
  const m = {
    nStates, dq, etaC, etaD,
    kChg: Math.floor((P.powerKW * h * etaC) / dq + 1e-9), // palier max en charge (puissance côté réseau)
    kDis: Math.floor((P.powerKW * h) / etaD / dq + 1e-9), // palier max en décharge
    wear: P.wearEurPerKWh, fee, maxImport: P.maxImportKW * h,
    shadow: (P._shadowEurPerMWh ?? 0) / 1000,
  };
  const socInit = Math.min(P.socMax, Math.max(P.socMin, P.socInit ?? P.socMin));
  const s0 = Math.round(((socInit - P.socMin) * P.capacityKWh) / dq);
  // p : prix de décision (€/MWh), spot ou tarif ; sell : prix de la réinjection (€/MWh), null si exclue
  const steps = points.map((pt) => {
    const p = buyPriceAt(pt, P);
    return { t: pt.t, start: pt.t.getTime() - stepMin * 60_000, load: (pt.v * h) / 1000, p, sell: exportPriceAt(pt, p, P) };
  });
  const decisions = new Int16Array(steps.length);
  let s = s0;
  const mLow = P._shadowLowEurPerMWh == null ? null : { ...m, shadow: P._shadowLowEurPerMWh / 1000 };
  const budgetPerStep = (cyclesCapPerDay(P) * (nStates - 1) * h) / 24; // budget de décharge par pas, en paliers
  let used = 0; // paliers déchargés depuis le début
  const planDischarge = (plan, ep) => { let q = 0; for (let k = 0; k < ep.commitTo - ep.from; k++) q += Math.max(0, -plan[k]); return q; };
  for (const ep of planningEpochs(steps.map((x) => x.start), P.replanHour)) {
    let plan = optimizeHorizon(steps, ep.from, ep.to, s, mLow ?? m);
    if (mLow && used + planDischarge(plan, ep) > budgetPerStep * ep.commitTo + 1e-9) plan = optimizeHorizon(steps, ep.from, ep.to, s, m);
    used += planDischarge(plan, ep);
    for (let k = 0; k < ep.commitTo - ep.from; k++) { decisions[ep.from + k] = plan[k]; s += plan[k]; }
  }
  // Bilan détaillé
  let soc = s0;
  const detail = steps.map((st, i) => {
    const d = decisions[i];
    const dE = d * dq;
    const charge = dE > 0 ? dE / etaC : 0;
    const discharge = dE < 0 ? -dE * etaD : 0;
    soc += d;
    const net = st.load + charge - discharge;
    const priced = st.p != null;
    const price = priced ? st.p / 1000 : 0;
    const base = priced ? st.load * (price + fee) : 0;
    const grid = priced ? (net >= 0 ? net * (price + fee) : net * ((st.sell ?? 0) / 1000)) : 0;
    return { t: st.t, p: st.p, sell: st.sell, load: st.load, charge, discharge, net, socKWh: P.capacityKWh * P.socMin + soc * dq, base, cost: grid + discharge * P.wearEurPerKWh, wear: discharge * P.wearEurPerKWh };
  });
  const sum = (f) => detail.reduce((a, x) => a + f(x), 0);
  const charged = sum((x) => x.charge); const discharged = sum((x) => x.discharge);
  const baseCost = sum((x) => x.base); const withBattery = sum((x) => x.cost);
  const wavg = (w) => { const tw = sum(w); return tw > 0 ? sum((x) => w(x) * (x.p ?? 0)) / tw : null; };
  const exportedKWh = sum((x) => Math.max(0, -x.net));
  const exportRevenue = sum((x) => (x.net < 0 ? (-x.net * (x.sell ?? 0)) / 1000 : 0));
  const days = new Set(detail.map((x) => Math.floor((x.t.getTime() - 60_000) / DAY))).size;
  // Variation du stock (fin − début), valorisée au prix spot moyen pondéré par la conso, après pertes
  const initialKWh = s0 * dq; const finalKWh = soc * dq;
  const refPrice = (wavg((x) => x.load) ?? 0) / 1000;
  const stockAdjustment = (finalKWh - initialKWh) * etaD * refPrice;
  const savings = baseCost - withBattery + stockAdjustment;
  return {
    params: P,
    detail,
    summary: {
      days,
      baseCost,
      withBattery,
      savings,
      savingsShare: baseCost > 0 ? savings / baseCost : 0,
      savingsPerYear: days ? (savings / days) * 365 : 0,
      initialKWh: P.capacityKWh * P.socMin + initialKWh,
      finalKWh: P.capacityKWh * P.socMin + finalKWh,
      stockAdjustment,
      wearCost: sum((x) => x.wear),
      chargedKWh: charged,
      dischargedKWh: discharged,
      lossesKWh: charged - discharged - (finalKWh - initialKWh),
      exportedKWh,
      exportRevenue, // €
      avgExportPrice: exportedKWh > 1e-9 ? (exportRevenue / exportedKWh) * 1000 : null, // €/MWh
      cycles: usable > 0 ? discharged / (usable * etaD) : 0,
      cyclesPerDay: usable > 0 && days ? discharged / (usable * etaD) / days : 0,
      cycleCapPerDay: cyclesCapPerDay(P),
      shadowPrice: P._shadowEurPerMWh ?? 0, // €/MWh : écart minimal implicite pour lancer un cycle
      shadowLow: P._shadowLowEurPerMWh ?? null, // €/MWh : coût fictif bas, si les cycles sont rationnés à écart égal
      avgChargePrice: wavg((x) => x.charge),
      avgDischargePrice: wavg((x) => Math.min(x.discharge, x.load)), // électricité évitée, hors réinjection
      avgPrice: wavg((x) => x.load),
    },
    profile: slotProfile(detail, stepMin),
  };
}

/** Charge et décharge moyennes par créneau de la journée (kWh par jour), pour expliquer la stratégie. */
export function slotProfile(detail, stepMin) {
  const n = Math.round(1440 / stepMin);
  const acc = Array.from({ length: n }, () => ({ charge: 0, discharge: 0, price: 0, np: 0 }));
  const days = new Set();
  for (const x of detail) {
    const start = new Date(x.t.getTime() - stepMin * 60_000);
    days.add(Math.floor(start.getTime() / DAY));
    const slot = Math.floor((start.getUTCHours() * 60 + start.getUTCMinutes()) / stepMin);
    acc[slot].charge += x.charge; acc[slot].discharge += x.discharge;
    if (x.p != null) { acc[slot].price += x.p; acc[slot].np += 1; }
  }
  const nd = days.size || 1;
  return acc.map((a, slot) => ({ slot, step: stepMin, charge: a.charge / nd, discharge: a.discharge / nd, price: a.np ? a.price / a.np : null }));
}

/**
 * Plages horaires (début, fin en minutes) qui concentrent `share` de la charge ou de la décharge ;
 * deux plages séparées de `gap` minutes au plus sont fusionnées, pour une explication lisible.
 */
export function mainWindows(profile, key, share = 0.8, gap = 60) {
  const total = profile.reduce((a, x) => a + x[key], 0);
  if (total <= 0) return [];
  const ranked = [...profile].sort((a, b) => b[key] - a[key]);
  const keep = new Set(); let acc = 0;
  for (const x of ranked) { if (acc >= share * total || x[key] <= 0) break; keep.add(x.slot); acc += x[key]; }
  const step = profile[0].step;
  const windows = [];
  for (const x of profile) {
    if (!keep.has(x.slot)) continue;
    const last = windows.at(-1);
    if (last && x.slot * step - last.end <= gap) last.end = (x.slot + 1) * step; else windows.push({ start: x.slot * step, end: (x.slot + 1) * step });
  }
  return windows;
}

/** Paramètres d'une batterie d'âge `age` (années) : capacité et rendement baissent linéairement jusqu'aux valeurs garanties. */
export function agedParams(params, age) {
  const P = { ...DEFAULT_BATTERY, ...params };
  const f = P.warrantyYears > 0 ? Math.min(age, P.warrantyYears) / P.warrantyYears : 0;
  return { ...P, capacityKWh: P.capacityKWh * (1 - (1 - P.capacityRetention) * f), roundTrip: P.roundTrip * (1 - (1 - P.efficiencyRetention) * f) };
}

/**
 * Économie sur la durée garantie : la période chargée est rejouée pour chaque année, avec la batterie
 * à mi-année (0,5 an, 1,5 an…), ramenée à 12 mois puis cumulée. Hypothèse : chaque année ressemble à
 * la période chargée (conso et prix) ; idéalement, charger un an complet.
 */
export function simulateLifetime(points, params = {}, onProgress = () => {}) {
  const P = { ...DEFAULT_BATTERY, ...params };
  const years = Math.max(1, Math.round(P.warrantyYears));
  const first = simulateBattery(points, agedParams(P, 0.5));
  let shadowGuess = first.summary.shadowPrice; // règle de cyclage de l'année précédente, recalée si le rendement en baisse bloque les cycles
  const byYear = [];
  let cumul = 0;
  for (let y = 0; y < years; y++) {
    const r = y === 0 ? first : simulateBattery(points, agedParams(P, y + 0.5), { shadowGuess });
    shadowGuess = r.summary.shadowPrice;
    const age = y + 0.5;
    cumul += r.summary.savingsPerYear;
    onProgress((y + 1) / years);
    byYear.push({ year: y + 1, capacityKWh: agedParams(P, age).capacityKWh, roundTrip: agedParams(P, age).roundTrip, savings: r.summary.savingsPerYear, cumul });
  }
  return { first, byYear, total: cumul, payback: paybackYears(byYear, P.batteryPrice) };
}

/** Prix des heures creuses (€/kWh) sous lequel la batterie commence à rapporter, à prix des heures pleines `hp` donné. */
export function gainThreshold(hp, params) {
  const P = { ...DEFAULT_BATTERY, ...params };
  const best = P.exportMode === 'fixed' ? Math.max(hp, P.exportPrice) : hp;
  return Math.min(hp, (best - P.wearEurPerKWh) * P.roundTrip);
}

/**
 * Mode conseil : à prix des heures pleines `hp` et plages d'heures creuses donnés, prix maximal des
 * heures creuses (donc plus petit écart HP − HC) à partir duquel la batterie fait faire des économies.
 * - gainHc : la batterie commence à rapporter. Chaque kWh pris en heures creuses en évite `roundTrip`
 *   en heures pleines, il faut donc hc < hp × rendement (moins l'usure éventuelle) ;
 * - payback : l'économie cumulée sur la garantie atteint le prix de la batterie (batteryPrice), ou null
 *   sans prix. L'économie décroît quand hc monte : on encadre le seuil, en ne gardant qu'un prix vérifié.
 *   { reachable: false, total } si même des heures creuses gratuites ne suffisent pas.
 * Avec une réinjection mieux payée que les heures pleines, la batterie peut rapporter au-delà de ces seuils :
 * le prix fixe remplace alors `hp` dans le premier, et la recherche du second va jusqu'à hc = hp
 * (au-delà, ce ne seraient plus des heures creuses).
 */
export function adviseTariff(points, params, { hp, ranges }, onProgress = () => {}) {
  const P = { ...DEFAULT_BATTERY, ...params, pricing: 'tariff' };
  const floor4 = (v) => Math.floor(v * 1e4 + 1e-6) / 1e4;
  const limit = gainThreshold(hp, P);
  let gainHc = floor4(limit);
  if (limit === hp) gainHc = hp; // la revente rapporte même sans écart de prix
  else if (limit - gainHc < 1e-6) gainHc = floor4(limit - 1e-4); // au seuil exact, le gain est nul
  const out = { hp, ranges, gainHc: gainHc > 0 ? gainHc : null, payback: null };
  const price = P.batteryPrice;
  if (!(price > 0)) return out;
  const MAX_RUNS = 10; let runs = 0;
  const run = (hc) => {
    const life = simulateLifetime(attachTariff(points, { kind: 'hchp', hp, hc, ranges }), P);
    onProgress(++runs / (MAX_RUNS + 1));
    return life;
  };
  const free = run(0);
  if (free.total < price) return { ...out, payback: { reachable: false, total: free.total } };
  let lo = 0; let fLo = free.total - price; let best = free;
  let hi = Math.max(limit, 0); let fHi = -price;
  if (P.exportMode === 'spot' || (P.exportMode === 'fixed' && P.exportPrice > hp)) {
    hi = hp;
    const flat = run(hp);
    fHi = flat.total - price;
    if (fHi >= 0) { lo = hp; best = flat; } // remboursée même sans écart entre heures creuses et heures pleines
  }
  while (runs <= MAX_RUNS && hi - lo > 2e-4) {
    // interpolation (économie presque linéaire en hc), visée un peu en dessous du seuil
    const hc = Math.min(hi - 1e-4, Math.max(lo + 1e-4, floor4(lo + ((hi - lo) * fLo) / (fLo - fHi) - 1e-4)));
    const life = run(hc);
    const f = life.total - price;
    if (f >= 0) { lo = hc; fLo = f; best = life; } else { hi = hc; fHi = f; }
  }
  const { savingsPerYear, days, baseCost } = best.first.summary;
  return { ...out, payback: { reachable: true, hc: lo, total: best.total, savingsPerYear, basePerYear: (baseCost / days) * 365 } };
}

/** Années (décimales) pour que le cumul des économies atteigne le prix ; null si non atteint sur la garantie. */
export function paybackYears(byYear, price) {
  if (!(price > 0)) return null;
  let prev = 0;
  for (const y of byYear) {
    if (y.cumul >= price) return y.year - 1 + (price - prev) / (y.cumul - prev);
    prev = y.cumul;
  }
  return null;
}

const MONTHS_FR = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];

/** Couverture d'une période par rapport à une année : jours, part de l'année, mois couverts. */
export function periodCoverage(points) {
  if (!points.length) return null;
  const dayKeys = new Set(points.map((x) => Math.floor((x.t.getTime() - 60_000) / DAY)));
  const byMonth = new Map();
  for (const d of dayKeys) { const m = new Date(d * DAY).getUTCMonth(); byMonth.set(m, (byMonth.get(m) ?? 0) + 1); }
  const days = dayKeys.size;
  return {
    days,
    share: Math.min(1, days / 365),
    fullYear: days >= 360,
    months: MONTHS_FR.map((label, m) => ({ month: m, label, days: byMonth.get(m) ?? 0 })),
  };
}

/** Mesures comprises entre deux jours inclus ('AAAA-MM-JJ'), selon le début d'intervalle. */
export function pointsBetween(points, from, to) {
  return points.filter((x) => { const d = new Date(x.t.getTime() - 60_000).toISOString().slice(0, 10); return (!from || d >= from) && (!to || d <= to); });
}

const hm = (min) => { const h = Math.floor(min / 60); const m = min % 60; return m ? `${h} h ${String(m).padStart(2, '0')}` : `${h} h`; };
const listFr = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} et ${xs.at(-1)}`);
const num = (v, d = 0) => v.toLocaleString('fr-FR', { maximumFractionDigits: d, minimumFractionDigits: d });

/** Stratégie expliquée en quelques phrases, à partir du bilan et du profil par créneau. */
export function explainStrategy(result) {
  const { summary: s, profile, params: P } = result;
  const tariff = P.pricing === 'tariff';
  const price = (v) => (tariff ? `${num(v / 1000, 4)} €/kWh` : `${num(v)} €/MWh`);
  if (s.chargedKWh < 1e-6) {
    return [tariff
      ? 'À ce tarif, aucun écart de prix ne couvre les pertes : la batterie reste au repos (avec l\'option base, le prix du kWh est le même à toute heure).'
      : 'Sur cette période, aucun cycle ne rapporte assez pour couvrir les pertes : la batterie reste au repos.'];
  }
  const charge = mainWindows(profile, 'charge').map((w) => `${hm(w.start)} – ${hm(w.end)}`);
  const discharge = mainWindows(profile, 'discharge').map((w) => `${hm(w.start)} – ${hm(w.end)}`);
  const out = [
    `La batterie se charge surtout ${listFr(charge)}, quand le prix est bas (${price(s.avgChargePrice)} en moyenne${tariff ? ' à ce tarif' : ''}), `
    + `et restitue son énergie ${listFr(discharge)}${s.avgDischargePrice == null ? '' : `, à la place d'une électricité à ${price(s.avgDischargePrice)} en moyenne`}.`,
  ];
  if (s.shadowLow != null) {
    out.push(`Beaucoup de cycles rapporteraient autant les uns que les autres : pour rester dans les ${num(P.warrantyCycles)} cycles garantis sur ${num(P.warrantyYears)} ans `
      + `(${num(s.cycleCapPerDay, 2)} par jour en moyenne), la batterie n'en lance qu'une partie.`);
  } else if (s.cycleCapPerDay > 0 && s.shadowPrice > 0.5) {
    out.push(`Pour rester dans les ${num(P.warrantyCycles)} cycles garantis sur ${num(P.warrantyYears)} ans (${num(s.cycleCapPerDay, 2)} par jour en moyenne), `
      + `un cycle n'est lancé que si l'écart de prix dépasse environ ${price(s.shadowPrice)}, en plus des pertes (rendement ${num(P.roundTrip * 100)} %).`);
  } else {
    out.push(`Un cycle est lancé dès que l'écart de prix couvre les pertes (rendement ${num(P.roundTrip * 100)} %)`
      + (s.cycleCapPerDay > 0 ? ` : la limite de ${num(P.warrantyCycles)} cycles garantis n'est pas atteinte.` : '.'));
  }
  if (s.exportedKWh > 0.01) out.push(`${num(s.exportedKWh, 1)} kWh sont revendus au réseau, à ${price(s.avgExportPrice)} en moyenne.`);
  else if (P.exportMode !== 'none') out.push('Rien n\'est revendu au réseau : au prix de revente choisi, il vaut mieux garder l\'énergie pour ta consommation.');
  return out;
}

/** Puissances (kW) de chaque pas : réseau → conso, batterie → conso, réseau → batterie, batterie → réseau. */
export function coverageFlows(detail) {
  if (!detail.length) return [];
  const h = detail.length > 1 ? (detail[1].t - detail[0].t) / 3_600_000 : 0.5;
  return detail.map((x) => {
    const toLoad = Math.min(x.discharge, x.load);
    return { t: x.t, step: h, load: x.load / h, gridToLoad: (x.load - toLoad) / h, battToLoad: toLoad / h, gridToBatt: x.charge / h, battToGrid: (x.discharge - toLoad) / h };
  });
}
