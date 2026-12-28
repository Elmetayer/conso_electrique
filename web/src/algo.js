// Page pédagogique : explication animée de l'algorithme du simulateur de batterie.
// Étapes 1 à 4 : une journée jouet (8 créneaux de 3 h) calculée ici, pour montrer le raisonnement.
// Étapes 5 à 7 : le vrai moteur (battery.js) sur deux semaines de données d'exemple.
import './compat.js';
import './style.css';
import './algo.css';
import { demoPoints } from './demo.js';
import { attachPrices, demoPrices } from './prices.js';
import { DEFAULT_BATTERY, agedParams, cyclesCapPerDay, simulateBattery, simulateLifetime } from './battery.js';

const REDUCED = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const wait = (ms) => new Promise((r) => setTimeout(r, REDUCED ? 0 : ms));
const root = document.querySelector('main.algo'); // l'application peut être dans le même document (voir pages.js)
const $ = (sel) => root.querySelector(sel);
const NS = 'http://www.w3.org/2000/svg';
const fmt = (x, d = 1) => x.toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d });
const eur = (x) => `${fmt(x, 2)} €`;

function svg(tag, attrs = {}, parent = null, text = null) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  if (parent) parent.appendChild(n);
  return n;
}

// ---------------------------------------------------------------- journée jouet
const TOY = {
  hours: ['0 h', '3 h', '6 h', '9 h', '12 h', '15 h', '18 h', '21 h'],
  price: [60, 45, 40, 90, 70, 50, 140, 110], // €/MWh
  load: [1.0, 0.8, 0.8, 2.0, 1.4, 1.2, 3.0, 2.0], // kWh par créneau
  levels: 5, // 0 ; 0,5 ; 1 ; 1,5 ; 2 kWh
  dq: 0.5,
  maxSteps: 2, // 1 kWh par créneau
};
const T = TOY.price.length;
const centsOf = (kwh, price) => (kwh * price) / 10; // kWh × €/MWh → centimes
const baseToy = TOY.load.reduce((s, l, i) => s + centsOf(l, TOY.price[i]), 0);

/** Coût (centimes) du créneau t pour une variation de d paliers ; Infinity si impossible (sans réinjection). */
function toyCost(t, d) {
  const net = TOY.load[t] + d * TOY.dq;
  return net < -1e-9 ? Infinity : centsOf(net, TOY.price[t]);
}

/** Programmation dynamique complète sur la journée jouet. */
function solveToy() {
  const V = Array.from({ length: T + 1 }, () => new Array(TOY.levels).fill(0));
  const best = Array.from({ length: T }, () => new Array(TOY.levels).fill(0));
  for (let t = T - 1; t >= 0; t--) {
    for (let s = 0; s < TOY.levels; s++) {
      let bv = Infinity; let bd = 0;
      for (let d = -TOY.maxSteps; d <= TOY.maxSteps; d++) {
        const s2 = s + d;
        if (s2 < 0 || s2 >= TOY.levels) continue;
        const v = toyCost(t, d) + V[t + 1][s2] + Math.abs(d) * 1e-6; // départage : le moins de mouvement
        if (v < bv) { bv = v; bd = d; }
      }
      V[t][s] = bv; best[t][s] = bd;
    }
  }
  const path = [0];
  for (let t = 0; t < T; t++) path.push(path[t] + best[t][path[t]]);
  return { V, best, path };
}
const SOL = solveToy();

// ---------------------------------------------------------------- étape 1 : la journée
function dayChart() {
  const host = $('[data-day-chart]');
  const W = 560; const H = 230; const x0 = 36; const cw = (W - x0 - 8) / T;
  const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'viz', role: 'img', 'aria-label': 'Prix spot et consommation sur 8 créneaux de 3 heures' }, host);
  const pMax = 150; const lMax = 3.2;
  TOY.price.forEach((p, i) => {
    const x = x0 + i * cw;
    const h = (p / pMax) * 110;
    const bar = svg('rect', { x: x + cw * 0.18, width: cw * 0.64, y: 130 - h, height: h, rx: 3, class: 'price-bar grow', style: `--d:${i * 70}ms` }, s);
    if (p >= 110) bar.classList.add('hot');
    svg('text', { x: x + cw / 2, y: 124 - h, class: 'v' }, s, String(p));
    const lh = (TOY.load[i] / lMax) * 60;
    svg('rect', { x: x + cw * 0.3, width: cw * 0.4, y: 140, height: lh, rx: 2, class: 'load-bar grow-down', style: `--d:${300 + i * 70}ms` }, s);
    svg('text', { x: x + cw / 2, y: 140 + lh + 12, class: 'v small' }, s, fmt(TOY.load[i]));
    svg('text', { x: x + cw / 2, y: H - 2, class: 'axis' }, s, TOY.hours[i]);
  });
  svg('line', { x1: x0, x2: W - 8, y1: 135, y2: 135, class: 'baseline' }, s);
  $('[data-day-cost]').textContent = eur(baseToy / 100);
}

// ---------------------------------------------------------------- étape 2 : coût d'un créneau
function costWidget() {
  const sel = $('[data-cost-slot]'); const range = $('[data-cost-range]'); const loss = $('[data-cost-loss]');
  TOY.hours.forEach((h, i) => sel.add(new Option(`${h} · ${TOY.price[i]} €/MWh · conso ${fmt(TOY.load[i])} kWh`, i)));
  sel.value = 6;
  const update = () => {
    const t = +sel.value; const dE = +range.value; // kWh stockés (> 0) ou déstockés (< 0)
    const eta = loss.checked ? Math.sqrt(0.92) : 1;
    const charge = dE > 0 ? dE / eta : 0; const discharge = dE < 0 ? -dE * eta : 0;
    const net = TOY.load[t] + charge - discharge; const lossK = dE > 0 ? charge - dE : (dE < 0 ? -dE - discharge : 0);
    $('[data-cost-label]').textContent = dE > 0 ? `charger ${fmt(dE, 2)} kWh` : dE < 0 ? `décharger ${fmt(-dE, 2)} kWh` : 'repos';
    const flow = $('[data-cost-flow]');
    flow.innerHTML = '';
    const W = 520; const H = 150;
    const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'viz flow' }, flow);
    const node = (x, y, label, val, cls) => {
      svg('rect', { x: x - 62, y: y - 26, width: 124, height: 52, rx: 10, class: `node ${cls}` }, s);
      svg('text', { x, y: y - 5, class: 'node-label' }, s, label);
      svg('text', { x, y: y + 14, class: 'node-val' }, s, val);
    };
    const arrow = (x1, y1, x2, y2, w, label) => {
      if (w <= 1e-9) return;
      const sw = Math.max(1.5, Math.min(10, w * 4));
      svg('line', { x1, y1, x2, y2, class: 'flow-line', 'stroke-width': sw, 'marker-end': 'url(#arr)' }, s);
      svg('text', { x: (x1 + x2) / 2, y: (y1 + y2) / 2 - 8, class: 'flow-label' }, s, label);
    };
    const defs = svg('defs', {}, s);
    const m = svg('marker', { id: 'arr', viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: 4, markerHeight: 4, orient: 'auto-start-reverse' }, defs);
    svg('path', { d: 'M0,0 L10,5 L0,10 z', class: 'arrow-head' }, m);
    node(80, 75, 'Réseau', net < -1e-9 ? 'réinjection !' : `${fmt(Math.max(0, net), 2)} kWh`, net < -1e-9 ? 'bad' : '');
    node(440, 40, 'Maison', `${fmt(TOY.load[t], 2)} kWh`, '');
    node(440, 115, 'Batterie', dE ? `${dE > 0 ? '+' : '−'}${fmt(Math.abs(dE), 2)} kWh` : 'repos', 'bat');
    const toHouse = Math.max(0, Math.min(net, TOY.load[t]));
    arrow(144, 66, 370, 44, toHouse, `${fmt(toHouse, 2)} kWh`);
    if (charge) arrow(144, 86, 370, 110, charge, `${fmt(charge, 2)} kWh`);
    if (discharge) arrow(440, 89, 440, 68, discharge, `${fmt(discharge, 2)}`);
    const res = $('[data-cost-result]');
    if (net < -1e-9) {
      res.innerHTML = `<span class="bad">Décision impossible</span> : la batterie restituerait plus que la consommation du créneau, et la réinjection est désactivée.`;
      return;
    }
    const cost = (net * TOY.price[t]) / 1000; const base = (TOY.load[t] * TOY.price[t]) / 1000;
    res.innerHTML = `Coût du créneau : <strong>${eur(cost)}</strong> (sans batterie : ${eur(base)})`
      + (lossK > 1e-9 ? ` · pertes : ${fmt(lossK, 3)} kWh` : '')
      + `<br><span class="muted">Ce coût seul ne dit pas si la décision est bonne : charger coûte maintenant mais évite d'acheter plus tard. C'est l'objet de l'étape suivante.</span>`;
  };
  [sel, range, loss].forEach((n) => n.addEventListener('input', update));
  update();
}

// ---------------------------------------------------------------- étape 3 : la grille de programmation dynamique
function dpWidget() {
  const host = $('[data-dp-grid]'); const caption = $('[data-dp-caption]'); const count = $('[data-dp-count]');
  const W = 900; const x0 = 122; const cw = (W - x0 - 6) / (T + 1); const y0 = 92; const rh = 50;
  const H = y0 + rh * TOY.levels + 12;
  const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'viz dp', role: 'img', 'aria-label': 'Tableau : heure de la journée en colonnes, énergie stockée dans la batterie en lignes' }, host);
  const cx = (t) => x0 + t * cw + cw / 2;
  const cy = (lv) => y0 + (TOY.levels - 1 - lv) * rh + rh / 2;
  /** Sur téléphone le tableau défile dans son cadre : garde la colonne t en vue (sans effet s'il tient en entier). */
  const follow = (t) => { host.scrollTo({ left: (cx(t) / W) * s.getBoundingClientRect().width - host.clientWidth / 2, behavior: REDUCED ? 'auto' : 'smooth' }); };
  // en-têtes : heure, prix spot et consommation de chaque créneau
  svg('text', { x: x0 - 8, y: 16, class: 'axis end head' }, s, 'créneau');
  svg('text', { x: x0 - 8, y: 34, class: 'axis end head' }, s, 'prix spot (€/MWh)');
  svg('text', { x: x0 - 8, y: 52, class: 'axis end head' }, s, 'ta conso (kWh)');
  for (let t = 0; t <= T; t++) {
    svg('text', { x: cx(t), y: 16, class: 'axis' }, s, t < T ? TOY.hours[t] : 'fin');
    if (t < T) {
      svg('text', { x: cx(t), y: 34, class: 'axis price' + (TOY.price[t] >= 110 ? ' hot' : '') }, s, String(TOY.price[t]));
      svg('text', { x: cx(t), y: 52, class: 'axis load' }, s, fmt(TOY.load[t]));
    }
  }
  svg('line', { x1: 6, x2: W - 6, y1: 60, y2: 60, class: 'grid' }, s);
  svg('text', { x: 6, y: 78, class: 'axis start head' }, s, 'énergie stockée');
  svg('text', { x: x0 + 4, y: 78, class: 'axis start' }, s, '↓ dans chaque case : coût minimal (centimes) d\'ici la fin de la journée, puis la meilleure décision');
  for (let lv = 0; lv < TOY.levels; lv++) {
    const tag = lv === TOY.levels - 1 ? ' (pleine)' : lv === 0 ? ' (vide)' : '';
    svg('text', { x: x0 - 8, y: cy(lv) + 4, class: 'axis end' }, s, `${fmt(lv * TOY.dq)} kWh${tag}`);
  }
  const links = svg('g', {}, s);
  const pathG = svg('g', {}, s);
  const cells = [];
  for (let t = 0; t <= T; t++) {
    cells[t] = [];
    for (let lv = 0; lv < TOY.levels; lv++) {
      const g = svg('g', { class: 'cell' + (t === T ? ' filled' : '') }, s);
      svg('rect', { x: cx(t) - cw / 2 + 3, y: cy(lv) - rh / 2 + 3, width: cw - 6, height: rh - 6, rx: 6 }, g);
      const val = svg('text', { x: cx(t), y: cy(lv) + 1, class: 'val' }, g, t === T ? '0' : '');
      const dec = svg('text', { x: cx(t), y: cy(lv) + 15, class: 'dec' }, g, '');
      cells[t][lv] = { g, val, dec };
    }
  }
  const arrowOf = (d) => (d > 0 ? `↗ charge ${fmt(d * TOY.dq)}` : d < 0 ? `↘ décharge ${fmt(-d * TOY.dq)}` : '→ repos');
  const order = [];
  for (let t = T - 1; t >= 0; t--) for (let lv = TOY.levels - 1; lv >= 0; lv--) order.push([t, lv]);
  let k = 0; let running = false; let forwardDone = false;

  const detail = $('[data-dp-detail]');
  const kwh = (x) => `${fmt(x)} kWh`;
  const decisionOf = (d) => (d > 0 ? `charger ${kwh(d * TOY.dq)}` : d < 0 ? `décharger ${kwh(-d * TOY.dq)}` : 'repos');
  const clearTargets = () => { for (const col of cells) for (const c of col) c.g.classList.remove('target', 'target-best', 'current'); };

  /** Toutes les décisions envisagées pour la case (t, lv), avec leur coût détaillé. */
  const candidates = (t, lv) => {
    const out = [];
    for (let d = TOY.maxSteps; d >= -TOY.maxSteps; d--) {
      const l2 = lv + d; const net = TOY.load[t] + d * TOY.dq;
      const row = { d, l2, net };
      if (l2 < 0) row.why = `batterie à ${kwh(lv * TOY.dq)} seulement : on ne peut pas en retirer ${kwh(-d * TOY.dq)}`;
      else if (l2 >= TOY.levels) row.why = `la batterie dépasserait sa capacité de ${kwh((TOY.levels - 1) * TOY.dq)}`;
      else if (net < -1e-9) row.why = `la batterie fournirait ${kwh(-d * TOY.dq)} pour ${kwh(TOY.load[t])} consommés : il faudrait réinjecter ${kwh(-net)}`;
      else { row.slot = centsOf(net, TOY.price[t]); row.next = SOL.V[t + 1][l2]; row.total = row.slot + row.next; }
      out.push(row);
    }
    return out;
  };

  const netFormula = (d, t) => {
    const l = fmt(TOY.load[t]);
    if (d > 0) return `${l} + ${fmt(d * TOY.dq)}`;
    if (d < 0) return `${l} − ${fmt(-d * TOY.dq)}`;
    return l;
  };

  const renderDetail = (t, lv) => {
    const p = TOY.price[t]; const best = SOL.best[t][lv];
    const rows = candidates(t, lv).map((r) => {
      if (r.why) return `<tr class="ko"><td><b class="ln none"></b>${decisionOf(r.d)}</td><td colspan="4">impossible : ${r.why}</td></tr>`;
      const isBest = r.d === best; const fail = r.d < 0 && r.net < -1e-9;
      return `<tr class="${isBest ? 'best' : ''}${fail ? ' ko' : ''}"><td><b class="ln ${isBest ? 'best' : 'cand'}"></b>${decisionOf(r.d)}</td>`
        + `<td>${netFormula(r.d, t)} = <strong>${fmt(r.net)}</strong> kWh</td>`
        + `<td>${fmt(r.net)} × ${fmt(p / 10)} c = <strong>${fmt(r.slot)} c</strong></td>`
        + `<td>case ${TOY.hours[t + 1] ?? 'fin'}, ${kwh(r.l2 * TOY.dq)} : <strong>${fmt(r.next)} c</strong></td>`
        + `<td><strong>${fmt(r.total)} c</strong>${isBest ? ' ✓' : ''}</td></tr>`;
    }).join('');
    const nextLabel = t + 1 < T ? TOY.hours[t + 1] : 'fin';
    detail.innerHTML = `<p class="detail-head"><strong>Calcul de la case ${TOY.hours[t]}, batterie à ${kwh(lv * TOY.dq)}</strong> · prix ${p} €/MWh, soit ${fmt(p / 10)} c/kWh · conso ${kwh(TOY.load[t])}</p>`
      + `<div class="table-scroll"><table><thead><tr><th>Décision</th><th>Réseau = conso + charge − décharge</th><th>Coût du créneau = réseau × prix</th><th>+ Coût de la suite (colonne ${nextLabel})</th><th>= Total</th></tr></thead><tbody>${rows}</tbody></table></div>`
      + `<p class="muted">La case reçoit le plus petit total, <strong>${fmt(SOL.V[t][lv])} c</strong> : c'est ce que coûtera au minimum la fin de la journée si l'on arrive à ${TOY.hours[t]} avec ${kwh(lv * TOY.dq)} en batterie.</p>`;
  };

  const fillOne = () => {
    const [t, lv] = order[k++];
    follow(t);
    links.innerHTML = '';
    clearTargets();
    for (const r of candidates(t, lv)) {
      if (r.l2 < 0 || r.l2 >= TOY.levels) continue; // pas de case d'arrivée : rien à tracer
      const isBest = r.d === SOL.best[t][lv]; const ko = r.why != null;
      svg('line', { x1: cx(t) + cw / 2 - 6, y1: cy(lv), x2: cx(t + 1) - cw / 2 + 6, y2: cy(r.l2), class: 'cand' + (isBest ? ' best' : '') + (ko ? ' ko' : '') }, links);
      if (!ko) cells[t + 1][r.l2].g.classList.add(isBest ? 'target-best' : 'target');
    }
    const c = cells[t][lv];
    c.g.classList.add('filled', 'pop', 'current');
    c.val.textContent = `${fmt(SOL.V[t][lv])} c`;
    c.dec.textContent = arrowOf(SOL.best[t][lv]);
    caption.innerHTML = `<strong>${TOY.hours[t]}, batterie à ${kwh(lv * TOY.dq)}</strong> : chaque trait part vers la case où mène une décision. Pour chacune, on additionne le coût du créneau et le chiffre de la case d'arrivée. La moins chère (trait bleu plein) : <strong>${decisionOf(SOL.best[t][lv])}</strong>, ${fmt(SOL.V[t][lv])} c jusqu'à la fin de la journée.`;
    renderDetail(t, lv);
    count.textContent = `${k} / ${order.length} cases`;
  };

  const renderPathTable = () => {
    let withB = 0; let without = 0;
    const rows = [];
    for (let t = 0; t < T; t++) {
      const d = SOL.path[t + 1] - SOL.path[t]; const net = TOY.load[t] + d * TOY.dq;
      const cw2 = centsOf(net, TOY.price[t]); const cb = centsOf(TOY.load[t], TOY.price[t]);
      withB += cw2; without += cb;
      const gain = cb - cw2;
      rows.push(`<tr${d ? ' class="active"' : ''}><td>${TOY.hours[t]}</td><td>${TOY.price[t]} €</td><td>${decisionOf(d)}</td><td>${kwh(SOL.path[t + 1] * TOY.dq)}</td><td>${netFormula(d, t)} = ${fmt(net)} kWh</td><td>${fmt(net)} × ${fmt(TOY.price[t] / 10)} = <strong>${fmt(cw2)} c</strong></td><td>${fmt(cb)} c</td><td class="${gain < -1e-9 ? 'neg' : gain > 1e-9 ? 'pos' : ''}">${gain > 1e-9 ? '+' : ''}${fmt(gain)} c</td></tr>`);
    }
    detail.innerHTML = `<p class="detail-head"><strong>Le chemin retenu, créneau par créneau</strong></p>`
      + `<div class="table-scroll"><table><thead><tr><th>Créneau</th><th>Prix</th><th>Décision</th><th>Niveau après</th><th>Réseau</th><th>Coût avec batterie</th><th>Sans batterie</th><th>Gain</th></tr></thead><tbody>${rows.join('')}</tbody>`
      + `<tfoot><tr><td colspan="5">Total de la journée</td><td><strong>${fmt(withB)} c</strong></td><td>${fmt(without)} c</td><td class="pos">+${fmt(without - withB)} c</td></tr></tfoot></table></div>`
      + `<p class="muted">Charger coûte plus cher sur le moment (gain négatif) : c'est le prix payé pour éviter d'acheter aux pointes. Le total avec batterie est exactement le chiffre de la case « 0 h, 0 kWh ».</p>`;
  };

  const forward = async () => {
    links.innerHTML = '';
    clearTargets();
    detail.innerHTML = '';
    caption.innerHTML = 'Tableau rempli. On repart du début, batterie vide, et on suit les meilleures décisions…';
    const pts = [];
    for (let t = 0; t <= T; t++) {
      const lv = SOL.path[t];
      follow(t);
      cells[t][lv].g.classList.add('on-path');
      pts.push(`${cx(t)},${cy(lv)}`);
      pathG.innerHTML = '';
      svg('polyline', { points: pts.join(' '), class: 'path' }, pathG);
      await wait(350);
    }
    const total = SOL.V[0][0];
    caption.innerHTML = `<strong>Résultat :</strong> ${fmt(total)} centimes avec la batterie, contre ${fmt(baseToy)} sans, soit <strong>${fmt(baseToy - total)} centimes d'économie</strong> sur la journée. La batterie se remplit quand le prix est bas (nuit, 15 h) et se vide aux pointes de 9 h et 18 h–21 h. La case en haut à gauche contient directement le coût optimal : pas besoin d'essayer les ${(36210).toLocaleString('fr-FR')} chemins possibles.`;
    renderPathTable();
    forwardDone = true;
  };

  const play = async () => {
    if (running) return;
    running = true;
    $('[data-dp-play]').disabled = true;
    while (k < order.length && running) { fillOne(); await wait(k < 6 ? 900 : 260); }
    if (running && k === order.length && !forwardDone) await forward();
    running = false;
    $('[data-dp-play]').disabled = forwardDone;
  };
  const reset = () => {
    running = false; k = 0; forwardDone = false;
    links.innerHTML = ''; pathG.innerHTML = '';
    for (let t = 0; t < T; t++) for (const c of cells[t]) { c.g.classList.remove('filled', 'pop', 'on-path'); c.val.textContent = ''; c.dec.textContent = ''; }
    for (const c of cells[T]) c.g.classList.remove('on-path');
    clearTargets(); detail.innerHTML = '';
    count.textContent = '';
    caption.textContent = 'Cliquez sur « Lancer » pour remplir tout le tableau de droite à gauche, ou sur « Case suivante » pour avancer case par case avec le détail des calculs.';
    $('[data-dp-play]').disabled = false;
  };
  $('[data-dp-play]').addEventListener('click', play);
  $('[data-dp-step]').addEventListener('click', () => {
    running = false;
    if (k < order.length) fillOne(); else if (!forwardDone) forward();
    $('[data-dp-play]').disabled = forwardDone;
  });
  $('[data-dp-reset]').addEventListener('click', reset);
}

// ---------------------------------------------------------------- données d'exemple (vrai moteur)
const ENGINE = (() => {
  const raw = demoPoints({ days: 14, end: new Date(Date.UTC(2026, 0, 29)) });
  return attachPrices(raw, demoPrices(raw));
})();
const P = { ...DEFAULT_BATTERY };

// ---------------------------------------------------------------- étape 4 : l'horloge de 13 h
function clockWidget() {
  const days = 4; const hours = days * 24;
  const hourly = [];
  for (let h = 0; h < hours; h++) hourly.push((ENGINE[h * 2].p + ENGINE[h * 2 + 1].p) / 2);
  const W = 560; const H = 210; const x0 = 10; const x1 = W - 10;
  const X = (h) => x0 + (h / hours) * (x1 - x0);
  const pMax = Math.max(...hourly) * 1.05; const pMin = Math.min(...hourly) * 0.9;
  const Y = (p) => 120 - ((p - pMin) / (pMax - pMin)) * 100;
  const host = $('[data-clock-chart]');
  const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'viz clock-viz' }, host);
  const known = svg('rect', { x: x0, y: 14, height: 110, width: 0, class: 'known' }, s);
  for (let d = 0; d <= days; d++) {
    svg('line', { x1: X(d * 24), x2: X(d * 24), y1: 14, y2: 190, class: 'grid' }, s);
    if (d < days) {
      svg('text', { x: X(d * 24 + 12), y: 205, class: 'axis' }, s, ['lun.', 'mar.', 'mer.', 'jeu.'][d]);
      svg('line', { x1: X(d * 24 + 13), x2: X(d * 24 + 13), y1: 14, y2: 190, class: 'grid h13' }, s);
    }
  }
  svg('path', { d: hourly.map((p, h) => `${h ? 'L' : 'M'}${X(h + 0.5)},${Y(p)}`).join(''), class: 'price-line' }, s);
  svg('text', { x: x0 + 4, y: 140, class: 'axis start' }, s, 'plan calculé');
  svg('text', { x: x0 + 4, y: 170, class: 'axis start' }, s, 'plan appliqué');
  const plan = svg('rect', { x: x0, y: 144, height: 12, width: 0, rx: 3, class: 'plan' }, s);
  const applied = svg('g', {}, s);
  const cursor = svg('line', { x1: x0, x2: x0, y1: 10, y2: 192, class: 'cursor' }, s);
  const label = $('[data-clock-label]');
  let running = false;
  const draw = (h) => {
    // prix connus : fin de la journée en cours, ou fin du lendemain après 13 h
    const day = Math.floor(h / 24); const afterPub = h % 24 >= 13;
    const knownEnd = Math.min(hours, (day + (afterPub ? 2 : 1)) * 24);
    known.setAttribute('width', X(knownEnd) - x0);
    const lastPlan = afterPub ? day * 24 + 13 : (day > 0 ? (day - 1) * 24 + 13 : 0);
    plan.setAttribute('x', X(lastPlan)); plan.setAttribute('width', Math.max(0, X(knownEnd) - X(lastPlan)));
    applied.innerHTML = '';
    // segments appliqués : chaque plan s'applique jusqu'au 13 h suivant
    const starts = [0]; for (let d = 0; d < days; d++) starts.push(d * 24 + 13);
    starts.forEach((a, i) => {
      if (a >= h) return;
      const b = Math.min(h, starts[i + 1] ?? hours);
      svg('rect', { x: X(a), y: 174, width: Math.max(0, X(b) - X(a) - 1), height: 12, rx: 3, class: 'applied' + (i % 2 ? ' alt' : '') }, applied);
    });
    cursor.setAttribute('x1', X(h)); cursor.setAttribute('x2', X(h));
    const hh = h % 24;
    label.textContent = `${['lun.', 'mar.', 'mer.', 'jeu.', 'ven.'][day]} ${String(Math.floor(hh)).padStart(2, '0')}:00` + (hh === 13 ? ' · nouveaux prix publiés, nouveau plan' : '');
    label.classList.toggle('flash', hh === 13);
  };
  draw(0);
  $('[data-clock-play]').addEventListener('click', async () => {
    if (running) return;
    running = true;
    for (let h = 0; h <= hours - 1; h++) { draw(h); await wait(h % 24 === 13 ? 1400 : 90); }
    running = false;
  });
}

// ---------------------------------------------------------------- étape 5 : cycles garantis
function cyclesWidget() {
  const cap = cyclesCapPerDay(P);
  const grid = [];
  for (let x = 0; x <= 100; x += 2) {
    const r = simulateBattery(ENGINE, { ...P, _shadowEurPerMWh: x });
    grid.push({ x, cycles: r.summary.cyclesPerDay, savings: r.summary.savings });
  }
  const W = 520; const H = 200; const x0 = 40; const x1 = W - 10;
  const X = (x) => x0 + (x / 100) * (x1 - x0);
  const cMax = Math.max(2.2, ...grid.map((g) => g.cycles)) * 1.05;
  const Y = (c) => 170 - (c / cMax) * 150;
  const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'viz' }, $('[data-shadow-chart]'));
  const band = svg('rect', { x: x0, y: 20, width: 0, height: 150, class: 'bisect-band' }, s);
  for (const c of [0, 1, 2]) { svg('line', { x1: x0, x2: x1, y1: Y(c), y2: Y(c), class: 'grid' }, s); svg('text', { x: x0 - 6, y: Y(c) + 4, class: 'axis end' }, s, String(c)); }
  for (const x of [0, 20, 40, 60, 80, 100]) svg('text', { x: X(x), y: 188, class: 'axis' }, s, `${x}`);
  svg('text', { x: x1, y: 200, class: 'axis end' }, s, 'coût fictif (€/MWh restitué)');
  svg('text', { x: x0 - 34, y: 14, class: 'axis start' }, s, 'cycles / jour');
  svg('line', { x1: x0, x2: x1, y1: Y(cap), y2: Y(cap), class: 'cap' }, s);
  svg('text', { x: x1 - 2, y: Y(cap) - 6, class: 'axis end cap-label' }, s, `garantie : ${fmt(cap, 2)} / jour`);
  svg('path', { d: grid.map((g, i) => `${i ? 'L' : 'M'}${X(g.x)},${Y(g.cycles)}`).join(''), class: 'curve' }, s);
  const dot = svg('circle', { r: 6, class: 'dot' }, s);
  const range = $('[data-shadow-range]');
  const show = (x, r) => {
    const c = r ? r.summary.cyclesPerDay : grid[Math.round(x / 2)].cycles;
    const sv = r ? r.summary.savings : grid[Math.round(x / 2)].savings;
    dot.setAttribute('cx', X(x)); dot.setAttribute('cy', Y(c));
    dot.classList.toggle('over', c > cap + 1e-9);
    $('[data-shadow-label]').textContent = `${fmt(x, x % 1 ? 1 : 0)} €/MWh`;
    $('[data-shadow-result]').innerHTML = `<strong>${fmt(c, 2)} cycles par jour</strong> ${c > cap + 1e-9 ? '<span class="bad">· au-delà de la garantie</span>' : '<span class="good">· dans la garantie</span>'}<br>Économie réelle sur les 2 semaines : <strong>${eur(sv)}</strong> <span class="muted">(le coût fictif n'est pas retiré)</span>`;
  };
  range.addEventListener('input', () => show(+range.value));
  show(0);
  const log = $('[data-bisect-log]');
  $('[data-bisect]').addEventListener('click', async (ev) => {
    ev.target.disabled = true; range.disabled = true;
    log.innerHTML = '';
    const line = (html) => { const p = document.createElement('div'); p.innerHTML = html; log.appendChild(p); log.scrollTop = log.scrollHeight; };
    const r0 = simulateBattery(ENGINE, { ...P, _shadowEurPerMWh: 0 });
    show(0, r0);
    line(`Sans coût fictif : ${fmt(r0.summary.cyclesPerDay, 2)} cycles/jour → trop. On cherche entre 0 et ${fmt(Math.min(100, 100))} €/MWh.`);
    let lo = 0; let hi = 100; let best = null;
    for (let i = 0; i < 14 && hi - lo > 0.25; i++) {
      const mid = (lo + hi) / 2;
      band.setAttribute('x', X(lo)); band.setAttribute('width', X(hi) - X(lo));
      await wait(650);
      const rm = simulateBattery(ENGINE, { ...P, _shadowEurPerMWh: mid });
      show(mid, rm);
      const ok = rm.summary.cyclesPerDay <= cap + 1e-9;
      line(`Essai ${i + 1} : ${fmt(mid, 2)} €/MWh → ${fmt(rm.summary.cyclesPerDay, 2)} cycles/jour → ${ok ? '<span class="good">respecté</span>, on essaie plus bas' : '<span class="bad">trop</span>, on monte'}`);
      if (ok) { hi = mid; best = { x: mid, r: rm }; } else lo = mid;
    }
    band.setAttribute('x', X(lo)); band.setAttribute('width', X(hi) - X(lo));
    if (best) { show(best.x, best.r); line(`<strong>Retenu : ${fmt(best.x, 1)} €/MWh.</strong> Un cycle n'est lancé que si l'écart de prix dépasse les pertes plus ce coût.`); range.value = Math.round(best.x); }
    ev.target.disabled = false; range.disabled = false;
  });
}

// ---------------------------------------------------------------- étape 6 : vieillissement
function agingWidget() {
  const life = simulateLifetime(ENGINE, P);
  const W = 520; const H = 180; const x0 = 40; const x1 = W - 10; const n = life.byYear.length;
  const bw = (x1 - x0) / n;
  const vMax = Math.max(...life.byYear.map((y) => y.savings)) * 1.15;
  const Y = (v) => 150 - (v / vMax) * 130;
  const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'viz' }, $('[data-life-chart]'));
  svg('text', { x: x0 - 34, y: 12, class: 'axis start' }, s, 'économie (€/an, extrapolée)');
  const bars = life.byYear.map((y, i) => {
    const r = svg('rect', { x: x0 + i * bw + 3, width: bw - 6, y: Y(y.savings), height: 150 - Y(y.savings), rx: 3, class: 'life-bar grow', style: `--d:${i * 60}ms` }, s);
    svg('text', { x: x0 + i * bw + bw / 2, y: 166, class: 'axis' }, s, `an ${y.year}`);
    svg('text', { x: x0 + i * bw + bw / 2, y: Y(y.savings) - 4, class: 'v small' }, s, fmt(y.savings, 0));
    return r;
  });
  svg('text', { x: x1, y: 180, class: 'axis end' }, s, `cumul sur ${n} ans : ${fmt(life.total, 0)} €`);
  const range = $('[data-age-range]');
  const update = () => {
    const age = +range.value; const a = agedParams(P, age);
    $('[data-age-label]').textContent = `${fmt(age, age % 1 ? 1 : 0)} an${age >= 2 ? 's' : ''}`;
    $('[data-gauge-cap]').style.width = `${(a.capacityKWh / P.capacityKWh) * 100}%`;
    $('[data-gauge-eta]').style.width = `${(a.roundTrip / P.roundTrip) * 100}%`;
    $('[data-gauge-cap-label]').textContent = `${fmt(a.capacityKWh, 2)} kWh`;
    $('[data-gauge-eta-label]').textContent = `${fmt(a.roundTrip * 100, 1)} %`;
    const idx = Math.min(n - 1, Math.floor(age));
    bars.forEach((b, i) => b.classList.toggle('active', i === idx));
  };
  range.addEventListener('input', update);
  update();
}

// ---------------------------------------------------------------- étape 7 : stock de départ
function stockWidget() {
  const box = $('[data-full-start]');
  const update = () => {
    const r = simulateBattery(ENGINE, { ...P, socInit: box.checked ? 1 : null }).summary;
    const apparent = r.baseCost - r.withBattery;
    $('[data-stock-result]').innerHTML = `<table class="mini">
      <tr><td>Batterie au départ → à la fin</td><td>${fmt(r.initialKWh, 1)} kWh → ${fmt(r.finalKWh, 1)} kWh</td></tr>
      <tr><td>Facture sans batterie</td><td>${eur(r.baseCost)}</td></tr>
      <tr><td>Facture avec batterie</td><td>${eur(r.withBattery)}</td></tr>
      <tr><td>Gain apparent</td><td>${eur(apparent)}</td></tr>
      <tr class="${Math.abs(r.stockAdjustment) > 0.005 ? 'hl' : ''}"><td>Correction du stock</td><td>${r.stockAdjustment >= 0 ? '+' : '−'}${eur(Math.abs(r.stockAdjustment))}</td></tr>
      <tr class="total"><td>Économie retenue</td><td>${eur(r.savings)}</td></tr></table>
      <p class="muted">${box.checked ? 'L’énergie déjà stockée au départ a servi : elle est déduite du gain, au prix moyen de la période.' : 'Au départ, la batterie est au minimum de sa plage : rien à corriger, ou presque (stock final valorisé).'}</p>`;
  };
  box.addEventListener('change', update);
  update();
}

// ---------------------------------------------------------------- lancement
dayChart();
costWidget();
dpWidget();
clockWidget();

// Les widgets du vrai moteur sont calculés à l'approche de leur section (≈ 1 s en tout)
const lazy = [['#cycles', cyclesWidget], ['#vieillissement', agingWidget], ['#bilan', stockWidget]];
const reveal = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    e.target.classList.add('visible');
    const job = lazy.find(([sel]) => e.target.matches(sel));
    if (job && !e.target.dataset.ready) { e.target.dataset.ready = '1'; setTimeout(job[1], 0); }
    reveal.unobserve(e.target);
  }
}, { rootMargin: '200px 0px' });
root.querySelectorAll('.algo-step').forEach((n) => reveal.observe(n));
