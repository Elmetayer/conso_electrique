// Heatmaps de consommation avec Observable Plot (https://observablehq.com/plot/)
import * as Plot from '@observablehq/plot';
import { fmtDuration } from './peak.js';

const DAYS31 = Array.from({ length: 31 }, (_, i) => i + 1);
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const WEEKDAYS = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];

const fmtW = (v) => `${Math.round(v).toLocaleString('fr-FR')} W`;
const fmtDay = (iso) => {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]} ${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
};
/** Largeur de graphique (px) sous laquelle on est sur un téléphone tenu droit (deux cartes côte à côte sur ordinateur : 402 au moins). */
const NARROW = 400;
const fmtDayShort = (iso) => fmtDay(iso).slice(0, -5); // sans l'année
const fmtMonth = (ym) => `${MONTHS[+ym.slice(5, 7) - 1]} ${ym.slice(0, 4)}`;

// Échelles de couleur selon la grandeur affichée
// - puissance : séquentielle à une teinte (clair = faible, foncé = forte puissance)
// - prix et coût : divergente centrée sur 0 (bleu = négatif, rouge = positif), les prix pouvant être négatifs
// - CO2 : séquentielle violette, pour ne pas la confondre avec la puissance
// Sans plafond : bornes = 1er et 99e centiles, pour qu'un pic isolé n'écrase pas les contrastes
const fmtNum = (v, d) => v.toLocaleString('fr-FR', { maximumFractionDigits: d, minimumFractionDigits: d });
const quantile = (sorted, q) => sorted[Math.floor((sorted.length - 1) * q)];
/** Masse de CO2 : en g, ou en kg à partir de 1 000 g. */
export const fmtCo2 = (g) => (g >= 1000 ? `${fmtNum(g / 1000, 2)} kg CO₂` : `${fmtNum(g, g < 100 ? 1 : 0)} g CO₂`);
export const METRICS = {
  power: { label: 'Puissance (W)', fmt: (v) => fmtW(v), tick: (v) => v.toLocaleString('fr-FR') },
  price: { label: 'Prix day-ahead (€/MWh)', fmt: (v) => `${fmtNum(v, 1)} €/MWh`, tick: (v) => v.toLocaleString('fr-FR') },
  cost: { label: 'Coût au prix de gros (c€)', fmt: (v) => `${fmtNum(v * 100, 2)} c€`, tick: (v) => fmtNum(v * 100, 1) },
  co2: { label: 'Émissions (g CO₂)', fmt: (v) => fmtCo2(v), tick: (v) => v.toLocaleString('fr-FR') },
  // comparaison de deux PRM : écart de puissance B − A (W)
  delta: { label: 'Écart B − A (W)', fmt: (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${fmtW(Math.abs(v))}`, tick: (v) => v.toLocaleString('fr-FR') },
  deltaCo2: { label: 'Écart B − A (g CO₂)', fmt: (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${fmtCo2(Math.abs(v))}`, tick: (v) => v.toLocaleString('fr-FR') },
};

const isDelta = (metric) => metric === 'delta' || metric === 'deltaCo2';
function colorScale(rows, cap, metric = 'power') {
  const sorted = rows.map((r) => r.value).sort((a, b) => a - b);
  const m = METRICS[metric];
  const common = { legend: true, marginLeft: 12, width: 280, label: m.label, tickFormat: m.tick, clamp: true };
  if (isDelta(metric)) { // écart : divergente symétrique (bleu = B consomme moins, rouge = plus)
    const abs = sorted.map(Math.abs).sort((a, b) => a - b);
    const lim = Math.max(quantile(abs, 0.98) ?? 1, 1);
    return { ...common, type: 'diverging', scheme: 'rdbu', reverse: true, pivot: 0, domain: [-lim, lim] };
  }
  if (metric === 'power') {
    const max = cap > 0 ? cap : quantile(sorted, 0.99) || 1;
    return { ...common, type: 'linear', scheme: 'reds', domain: [0, max] };
  }
  if (metric === 'co2') return { ...common, type: 'linear', scheme: 'purples', domain: [0, cap > 0 ? cap : quantile(sorted, 0.99) || 1] };
  const lo = Math.min(0, quantile(sorted, 0.01) ?? 0);
  const hi = Math.max(quantile(sorted, 0.99) ?? 1, 1e-6);
  return { ...common, type: 'diverging', scheme: 'rdbu', reverse: true, pivot: 0, symmetric: false, domain: [lo, hi] };
}

const pad = (n) => String(n).padStart(2, '0');
const hhmm = (min) => `${pad(Math.floor(min / 60) % 24)}:${pad(min % 60)}`;
/** Créneaux de la journée pour un pas donné : [0, 1, …, 1440/step - 1] */
const slotsFor = (step) => Array.from({ length: 1440 / step }, (_, i) => i);
/** Étiquette d'axe : affichée toutes les `every` heures seulement */
const slotLabel = (step, every) => (slot) => ((slot * step) % (every * 60) === 0 ? `${(slot * step) / 60}h` : '');
const stepOf = (rows) => rows[0]?.step ?? 60;

const tip = {
  format: { x: false, y: false, fx: false, fy: false, fill: false },
};
const TIP_LABELS = { power: 'Puissance', price: 'Prix', cost: 'Coût', co2: 'Émissions', delta: 'Écart B − A', deltaCo2: 'Écart B − A' };
const BASE_OF = { delta: 'power', deltaCo2: 'co2' }; // grandeur comparée par un écart
const tipChannels = (metric = 'power') => ({
  Jour: (d) => fmtDay(d.date),
  Heure: (d) => `${hhmm(d.slot * d.step)} – ${hhmm((d.slot + 1) * d.step)}`,
  ...(isDelta(metric) ? { A: (d) => METRICS[BASE_OF[metric]].fmt(d.a), B: (d) => METRICS[BASE_OF[metric]].fmt(d.b) } : {}),
  ...(metric === 'co2' ? { Énergie: (d) => `${fmtNum(d.kWh, 2)} kWh`, Intensité: (d) => (d.kWh > 0 ? `${fmtNum(d.raw / d.kWh, 0)} g/kWh` : '—') } : {}),
  [TIP_LABELS[metric]]:
    (d) => METRICS[metric].fmt(d.raw) + (d.capped ? ' (plafonnée)' : ''),
});
const metricOf = (rows) => rows[0]?.metric ?? 'power';

/**
 * Heatmap « long » : une ligne par jour (plus récent en haut), une colonne par créneau (1 h ou 30 min).
 * `colorMax` = borne haute imposée de l'échelle de puissance ou de CO2 (deux cartes comparables), sinon plafond ou 99e centile.
 */
export function longHeatmap(rows, { cap, width = 720, margins = null, colorMax = 0 } = {}) {
  const step = stepOf(rows);
  const slots = slotsFor(step);
  const days = [...new Set(rows.map((r) => r.date))].sort().reverse();
  const metric = metricOf(rows);
  const sideW = margins ? 150 : 0; // histogramme des jours, à droite
  // téléphone : la carte prend toute la largeur, l'histogramme des jours se découvre en faisant défiler
  const narrow = width < NARROW;
  const w = Math.min(narrow ? width : width - sideW, 760);
  const marginLeft = narrow ? 68 : 104;
  const cell = Math.max(slots.length > 24 ? (narrow ? 4.5 : 6) : (narrow ? 8 : 10), Math.min(28, (w - marginLeft - 10) / slots.length));
  const rowH = days.length <= 14 ? cell : days.length <= 62 ? Math.min(cell, 16) : 9;
  const ticks = days.length > 62 ? days.filter((d) => d.endsWith('-01') || d.endsWith('-15')) : days;
  const heatW = Math.max(w, marginLeft + 10 + cell * slots.length);
  const heatH = 40 + days.length * rowH;
  // marges explicites et bandes sans espacement : les histogrammes s'alignent case à case
  const frame = { marginLeft, marginRight: 10, marginTop: 28, marginBottom: 12 };
  const xBand = { type: 'band', domain: slots, padding: 0 };
  const yBand = { type: 'band', domain: days, padding: 0 };
  const color = colorScale(rows, cap || colorMax, metric);
  const heat = Plot.plot({
    ...frame,
    width: heatW,
    height: heatH,
    x: { ...xBand, axis: 'top', label: null, tickFormat: slotLabel(step, 3), tickSize: 0 },
    y: { ...yBand, label: null, ticks, tickFormat: narrow ? fmtDayShort : fmtDay, tickSize: 0 },
    color: margins ? { ...color, legend: false } : color,
    marks: [Plot.cell(rows, { x: 'slot', y: 'date', fill: 'value', inset: rowH > 12 && cell > 12 ? 1 : 0.5, rx: rowH > 12 && cell > 12 ? 2 : 1, channels: tipChannels(metric), tip })],
  });
  if (!margins) return heat;

  const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#c2410c';
  const fill = (d) => (d.v < 0 ? '#2563eb' : metric === 'co2' ? CO2_COLOR : isDelta(metric) ? COMPARE_COLORS.B : accent);
  const M = metric === 'co2' || metric === 'deltaCo2' ? co2MarginUnits(margins.byDay, metric === 'deltaCo2') : MARGIN_UNITS[metric];
  const slotData = margins.bySlot.map((d) => ({ ...d, v: M.slot.conv(d.value) }));
  const dayData = margins.byDay.map((d) => ({ ...d, v: M.day.conv(d.value) }));
  const top = Plot.plot({
    ...frame, marginTop: 22, marginBottom: 4,
    width: heatW, height: 110,
    x: { ...xBand, axis: null },
    y: { label: M.slot.label, grid: true, ticks: 3, tickFormat: (v) => fmtNum(v, M.slot.digits) },
    marks: [
      Plot.barY(slotData, { x: 'slot', y: 'v', fill, fillOpacity: 0.75, inset: cell > 8 ? 1 : 0.5,
        channels: { Créneau: (d) => `${hhmm(d.slot * d.step)} – ${hhmm((d.slot + 1) * d.step)}`, [M.slot.tip]: (d) => `${fmtNum(d.v, M.slot.digits + 1)} ${M.slot.unit}` },
        tip: { format: { x: false, y: false, fill: false } } }),
      Plot.ruleY([0]),
    ],
  });
  const right = Plot.plot({
    ...frame, marginLeft: 6, marginRight: 18,
    width: sideW, height: heatH,
    y: { ...yBand, axis: null },
    x: { axis: 'top', label: M.day.label, grid: true, ticks: isDelta(metric) ? 3 : 2, tickSize: 3, tickPadding: 1, tickFormat: (v) => fmtNum(v, M.day.digits), labelAnchor: 'left' },
    marks: [
      Plot.barX(dayData, { y: 'date', x: 'v', fill, fillOpacity: 0.75, inset: rowH > 6 ? 0.5 : 0,
        channels: { Jour: (d) => fmtDay(d.date), [M.day.tip]: (d) => `${fmtNum(d.v, M.day.digits + 1)} ${M.day.unit}` },
        // histogramme étroit : l'infobulle s'ouvre vers la gauche, par-dessus la carte, au lieu d'être coupée
        tip: { anchor: 'right', format: { x: false, y: false, fill: false } } }),
      Plot.ruleX([0]),
    ],
  });
  const div = document.createElement('div');
  div.className = 'heatmap-composite';
  div.style.gridTemplateColumns = `${heatW}px ${sideW}px`;
  const cellOf = (...nodes) => { const c = document.createElement('div'); c.append(...nodes); return c; };
  const legend = cellOf(Plot.legend({ color: { ...color, legend: true }, marginLeft: 16, marginRight: 28, width: 320 }));
  legend.className = 'hm-legend';
  div.append(legend, cellOf(top), cellOf(), cellOf(heat), cellOf(right));
  return div;
}

// Unités des histogrammes en marge de la heatmap, selon la grandeur affichée
const MARGIN_UNITS = {
  power: {
    slot: { label: 'kW moyen', tip: 'Puissance moyenne', unit: 'kW', digits: 1, conv: (w) => w / 1000 },
    day: { label: 'kWh / jour', tip: 'Énergie du jour', unit: 'kWh', digits: 0, conv: (v) => v },
  },
  price: {
    slot: { label: '€/MWh moyen', tip: 'Prix moyen', unit: '€/MWh', digits: 0, conv: (v) => v },
    day: { label: '€/MWh moyen', tip: 'Prix moyen du jour', unit: '€/MWh', digits: 0, conv: (v) => v },
  },
  delta: {
    slot: { label: 'écart moyen (kW)', tip: 'Écart moyen B − A', unit: 'kW', digits: 1, conv: (w) => w / 1000 },
    day: { label: 'kWh / jour', tip: 'Écart du jour B − A', unit: 'kWh', digits: 0, conv: (v) => v },
  },
  cost: {
    slot: { label: 'c€ moyen', tip: 'Coût moyen', unit: 'c€', digits: 1, conv: (v) => v * 100 },
    day: { label: '€ / jour', tip: 'Coût du jour', unit: '€', digits: 1, conv: (v) => v },
  },
};

const CO2_COLOR = '#7c3aed';
/** Émissions : g par créneau ; par jour, kg dès qu'une journée atteint 1 000 g (une seule unité par axe). */
function co2MarginUnits(byDay, delta) {
  const kg = byDay.some((d) => Math.abs(d.value) >= 1000);
  const tip = delta ? 'Écart du jour B − A' : 'Émissions du jour';
  return {
    slot: { label: delta ? 'écart moyen (g CO₂)' : 'g CO₂ moyen', tip: delta ? 'Écart moyen B − A' : 'Émissions moyennes', unit: 'g CO₂', digits: 0, conv: (v) => v },
    day: kg ? { label: 'kg CO₂ / jour', tip, unit: 'kg CO₂', digits: 1, conv: (v) => v / 1000 }
      : { label: 'g CO₂ / jour', tip, unit: 'g CO₂', digits: 0, conv: (v) => v },
  };
}

/** Heatmap « par mois » : petits multiples, un mois = jours (x) × créneaux (y, 0 h en haut). */
export function monthHeatmap(rows, { cap, width = 960, colorMax = 0 } = {}) {
  const step = stepOf(rows);
  const slots = slotsFor(step);
  const months = [...new Set(rows.map((r) => r.month))].sort();
  const cols = width < 560 ? 1 : width < 900 ? 2 : 3;
  const index = new Map(months.map((m, i) => [m, i]));
  const fx = (d) => index.get(d.month) % cols;
  const fy = (d) => Math.floor(index.get(d.month) / cols);
  const nRows = Math.ceil(months.length / cols);
  const marginLeft = 34;
  const facetW = (width - marginLeft - 10) / cols;
  // au pas de 30 min, cases deux fois plus nombreuses mais moins hautes (facette 1,5 fois plus haute)
  const facetH = ((facetW * 0.9 * 24) / 31) * (slots.length > 24 ? 1.5 : 1);
  const labels = months.map((m) => ({ month: m }));

  return Plot.plot({
    width,
    height: nRows * facetH * 1.3 + 40,
    marginLeft,
    marginTop: 24,
    fx: { axis: null, padding: 0.1 },
    fy: { axis: null, padding: 0.28 },
    x: { type: 'band', domain: DAYS31, label: null, tickFormat: (d) => ([1, 10, 20, 31].includes(d) ? d : ''), tickSize: 0 },
    y: { type: 'band', domain: slots, label: null, tickFormat: slotLabel(step, 6), tickSize: 0 },
    color: colorScale(rows, cap || colorMax, metricOf(rows)),
    marks: [
      Plot.cell(rows, { x: 'day', y: 'slot', fx, fy, fill: 'value', inset: slots.length > 24 ? 0.3 : 0.5, channels: tipChannels(metricOf(rows)), tip }),
      Plot.text(labels, { fx, fy, text: (d) => fmtMonth(d.month), frameAnchor: 'top-left', dy: -8, lineAnchor: 'bottom', fontWeight: 600, fontSize: 12 }),
    ],
  });
}

// Graphiques empilés (puissance au-dessus, prix en dessous) : mêmes marges gauche ET droite, sinon
// Plot réduit la marge droite du graphique sans axe des x et les deux échelles horizontales divergent.
const PAIR_MARGIN_RIGHT = 20;
const slotTip = (d) => `${hhmm(d.slot * d.step)} – ${hhmm((d.slot + 1) * d.step)}`;
function slotMeans(rows, slots, step) {
  const acc = new Map();
  for (const r of rows) {
    const a = acc.get(r.slot) ?? { s: 0, n: 0 };
    a.s += r.raw; a.n += 1;
    acc.set(r.slot, a);
  }
  return slots.filter((s) => acc.has(s)).map((s) => ({ slot: s, step, v: acc.get(s).s / acc.get(s).n }));
}

/**
 * Profil journalier moyen : puissance moyenne (barres) au-dessus du prix day-ahead moyen (courbe),
 * sur le même axe horaire. `power` et `price` = lignes d'aggregate() au même pas.
 */
export function profileChart(power, price, { width = 720 } = {}) {
  const step = stepOf(power);
  const slots = slotsFor(step);
  const w = Math.min(width, 960);
  const x = { type: 'band', domain: slots, label: null, tickFormat: slotLabel(step, 3), tickSize: 0, paddingInner: 0.15 };
  const kw = slotMeans(power, slots, step).map((d) => ({ ...d, v: d.v / 1000 }));
  const eur = slotMeans(price, slots, step);
  const top = Plot.plot({
    width: w, height: 150, marginLeft: 56, marginRight: PAIR_MARGIN_RIGHT, marginBottom: 6,
    x: { ...x, axis: null },
    y: { label: 'kW moyen', grid: true, tickFormat: (v) => fmtNum(v, 1) },
    marks: [
      Plot.barY(kw, { x: 'slot', y: 'v', fill: 'var(--accent)', fillOpacity: 0.55, channels: { Heure: slotTip, Puissance: (d) => `${fmtNum(d.v, 2)} kW` }, tip: { format: { x: false, y: false } } }),
      Plot.ruleY([0]),
    ],
  });
  const bottom = Plot.plot({
    width: w, height: 160, marginLeft: 56, marginRight: PAIR_MARGIN_RIGHT,
    x,
    y: { label: '€/MWh moyen', grid: true },
    marks: [
      Plot.ruleY([0], { strokeOpacity: 0.4 }),
      Plot.lineY(eur, { x: 'slot', y: 'v', strokeWidth: 1.8, curve: 'step' }),
      Plot.tip(eur, Plot.pointerX({ x: 'slot', y: 'v', channels: { Heure: slotTip, Prix: (d) => `${fmtNum(d.v, 1)} €/MWh` }, format: { x: false, y: false } })),
    ],
  });
  const div = document.createElement('div');
  div.className = 'profile';
  div.append(top, bottom);
  return div;
}

/** Coût au prix de gros par jour (barres ; bleu si négatif). `cost` = lignes d'aggregate() avec metric 'cost'. */
export function dailyCostChart(cost, { width = 720 } = {}) {
  const byDay = new Map();
  for (const r of cost) byDay.set(r.date, (byDay.get(r.date) ?? 0) + r.raw);
  const data = [...byDay].sort().map(([date, eur]) => ({ date, d: new Date(`${date}T00:00:00Z`), eur }));
  return Plot.plot({
    width: Math.min(width, 960), height: 200, marginLeft: 56,
    x: { type: 'utc', label: null },
    y: { label: '€ / jour', grid: true, tickFormat: (v) => fmtNum(v, 2) },
    marks: [
      Plot.rectY(data, {
        x: 'd', y: 'eur', interval: 'day', inset: data.length > 120 ? 0 : 1,
        fill: (d) => (d.eur < 0 ? '#2563eb' : 'var(--accent)'),
        channels: { Jour: (d) => fmtDay(d.date), Coût: (d) => `${fmtNum(d.eur, 2)} €` },
        tip: { format: { x: false, y: false, fill: false } },
      }),
      Plot.ruleY([0]),
    ],
  });
}


const MONTHS_SHORT = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
const WD = WEEKDAYS;
/** Étiquette d'un jour sur un axe de temps ; sur un écran étroit, la date passe sous le jour pour ne pas se chevaucher. */
const dayTick = (width) => (d) => `${WD[d.getUTCDay()]}${width < NARROW ? '\n' : ' '}${d.getUTCDate()}`;
const fmtWall = (d) => `${WD[d.getUTCDay()]} ${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')} ${hhmm(d.getUTCHours() * 60 + d.getUTCMinutes())}`;

/**
 * Chronologie : puissance moyenne (aire) au-dessus du prix day-ahead (courbe ; prix négatifs en bleu),
 * sur le même axe de temps. `points` = mesures valorisées (t = fin d'intervalle, v en W, p en €/MWh).
 */
export function timelineChart(points, { width = 720 } = {}) {
  const step = stepMinutesOf(points);
  const data = points.map((pt) => ({ t: new Date(pt.t.getTime() - step * 30_000), kw: pt.v / 1000, p: pt.p, end: pt.t }));
  const w = Math.min(width, 960);
  const x = { type: 'utc', label: null, ticks: 'day', tickFormat: dayTick(w), grid: true, domain: timelineDomain(points) };
  const tipFmt = { x: false, y: false };
  const tipCh = { Créneau: (d) => `${fmtWall(new Date(d.end.getTime() - step * 60_000))} – ${hhmm(d.end.getUTCHours() * 60 + d.end.getUTCMinutes())}`,
    Puissance: (d) => `${fmtNum(d.kw, 2)} kW`, Prix: (d) => (d.p == null ? 'non disponible' : `${fmtNum(d.p, 1)} €/MWh`) };
  const top = Plot.plot({
    width: w, height: 170, marginLeft: 56, marginRight: PAIR_MARGIN_RIGHT, marginBottom: 6,
    x: { ...x, axis: null },
    y: { label: 'kW', grid: true, tickFormat: (v) => fmtNum(v, 1) },
    marks: [
      Plot.areaY(data, { x: 't', y: 'kw', fill: 'var(--accent)', fillOpacity: 0.2, curve: 'step' }),
      Plot.lineY(data, { x: 't', y: 'kw', stroke: 'var(--accent)', strokeWidth: 1.2, curve: 'step' }),
      Plot.ruleY([0]),
      Plot.tip(data, Plot.pointerX({ x: 't', y: 'kw', channels: tipCh, format: tipFmt })),
    ],
  });
  const priced = data.filter((d) => d.p != null);
  const bottom = Plot.plot({
    width: w, height: 170, marginLeft: 56, marginRight: PAIR_MARGIN_RIGHT,
    x,
    y: { label: '€/MWh', grid: true },
    marks: [
      Plot.areaY(priced, { x: 't', y1: 0, y2: (d) => Math.min(0, d.p), fill: '#2563eb', fillOpacity: 0.6, curve: 'step' }),
      Plot.ruleY([0], { strokeOpacity: 0.5 }),
      Plot.lineY(data, { x: 't', y: 'p', strokeWidth: 1.2, curve: 'step', defined: (d) => d.p != null }),
      Plot.tip(priced, Plot.pointerX({ x: 't', y: 'p', channels: tipCh, format: tipFmt })),
    ],
  });
  const div = document.createElement('div');
  div.className = 'profile';
  div.append(top, bottom);
  return div;
}
/**
 * Domaine horizontal commun aux deux graphiques de la chronologie : du début du premier jour à la fin
 * du dernier jour couverts par les mesures (t = fin d'intervalle), pour aligner puissance et prix.
 */
export function timelineDomain(points) {
  if (!points.length) return undefined;
  const step = stepMinutesOf(points);
  const first = new Date(points[0].t.getTime() - step * 60_000);
  const last = new Date(points[points.length - 1].t.getTime() - 60_000);
  const day = (d) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return [new Date(day(first)), new Date(day(last) + 86_400_000)];
}
const stepMinutesOf = (points) => (points.length > 1 ? Math.round((points[1].t - points[0].t) / 60_000) || 30 : 30);

/** Libellé d'une ligne de capturedBy(). */
export function periodLabel({ key, unit }) {
  const d = new Date(`${unit === 'month' ? `${key}-01` : key}T00:00:00Z`);
  if (unit === 'month') return `${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  const dm = `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  return unit === 'week' ? `sem. du ${dm}` : `${WD[d.getUTCDay()]} ${dm}`;
}

/**
 * Ton prix capté (point plein : orange si plus cher que la France, bleu sinon) et prix capté par la
 * consommation France (point creux), une ligne par jour, semaine ou mois. `rows` = capturedBy().
 */
export function capturedChart(rows, { width = 720 } = {}) {
  const data = rows.map((r) => ({ ...r, label: periodLabel(r), dear: r.captured > r.market }));
  const color = (d) => (d.dear ? 'var(--accent)' : '#2563eb');
  const ch = { Période: 'label', 'Ton prix capté': (d) => `${fmtNum(d.captured, 1)} €/MWh`,
    [rows[0]?.marketKind === 'simple' ? 'Prix moyen du marché (simple)' : 'Prix capté par la conso France']: (d) => `${fmtNum(d.market, 1)} €/MWh`,
    Énergie: (d) => `${fmtNum(d.energyKWh, 1)} kWh`, Coût: (d) => `${fmtNum(d.cost, 2)} €` };
  return Plot.plot({
    width: Math.min(width, 640), height: 40 + data.length * 22, marginLeft: 92,
    x: { label: '€/MWh', grid: true },
    y: { domain: data.map((d) => d.label), label: null, tickSize: 0 },
    marks: [
      Plot.link(data, { x1: 'market', x2: 'captured', y1: 'label', y2: 'label', stroke: color, strokeWidth: 3, strokeOpacity: 0.45 }),
      Plot.dot(data, { x: 'market', y: 'label', r: 4.5, fill: 'var(--surface, #fff)', stroke: 'currentColor', strokeWidth: 1.5 }),
      Plot.dot(data, { x: 'captured', y: 'label', r: 4.5, fill: color, channels: ch, tip: { format: { x: false, y: false, fill: false } } }),
    ],
  });
}


// ---------- Tension réseau ----------
export const ECO_COLORS = { 0: '#15803d', 1: '#4ade80', 2: '#f59e0b', 3: '#b91c1c' };
export const ECO_LABELS = { 0: 'vert (production décarbonée)', 1: 'vert', 2: 'orange', 3: 'rouge' };
/** Pics de consommation : le sien et le pic national. */
export const PEAK_COLORS = { mine: '#c2410c', national: '#2563eb' };
const STATE_COLORS = { ok: '#d6d3d1', deficit: '#f59e0b', eco: '#b91c1c' };

/**
 * Chronologie de la tension : bande Ecowatt (gris = jour non archivé), déséquilibre du système
 * (bleu = excédent, orange = déficit, seuil en pointillés) et puissance consommée colorée selon
 * l'état du réseau. Trois graphiques { eco, imb, conso } à empiler, chacun avec sa légende : même
 * domaine et mêmes marges.
 * `points` = mesures enrichies par attachTension(), `state(pt)` = 'ok' | 'deficit' | 'eco'.
 */
export function tensionChart(points, { width = 720, threshold = 600, state } = {}) {
  const step = stepMinutesOf(points);
  const data = points.map((pt) => ({ ...pt, x1: new Date(pt.t.getTime() - step * 60_000), x2: pt.t, kw: pt.v / 1000, st: state(pt) }));
  const w = Math.min(width, 960);
  const x = { type: 'utc', label: null, ticks: 'day', tickFormat: dayTick(w), grid: true, domain: timelineDomain(points) };
  const common = { width: w, marginLeft: 56, marginRight: PAIR_MARGIN_RIGHT };
  const slot = (d) => `${fmtWall(d.x1)} – ${hhmm(d.x2.getUTCHours() * 60 + d.x2.getUTCMinutes())}`;
  const tipCh = {
    Créneau: slot,
    Ecowatt: (d) => (d.eco == null ? 'non archivé' : ECO_LABELS[d.eco]),
    Déséquilibre: (d) => (d.imb == null ? 'non publié' : `${fmtNum(d.imb, 0)} MW`),
    'Prix des écarts': (d) => (d.isp == null ? 'non publié' : `${fmtNum(d.isp, 0)} €/MWh`),
    Puissance: (d) => `${fmtNum(d.kw, 2)} kW`,
  };
  const eco = Plot.plot({
    ...common, height: 46, marginTop: 4, marginBottom: 4,
    x: { ...x, axis: null }, y: { axis: null, domain: [0, 1] },
    marks: [Plot.rectY(data, { x1: 'x1', x2: 'x2', y1: 0, y2: 1, fill: (d) => (d.eco == null ? '#e7e5e4' : ECO_COLORS[d.eco]), channels: tipCh, tip: { format: { x1: false, x2: false, y1: false, y2: false, fill: false } } })],
  });
  const withImb = data.filter((d) => d.imb != null);
  const imb = Plot.plot({
    ...common, height: 150, marginBottom: 6,
    x: { ...x, axis: null },
    y: { label: 'MW (+ excédent / − déficit)', grid: true },
    marks: [
      Plot.rectY(withImb, { x1: 'x1', x2: 'x2', y1: 0, y2: 'imb', fill: (d) => (d.imb < 0 ? '#ea580c' : '#3b82f6'), fillOpacity: 0.8 }),
      Plot.ruleY([0]),
      Plot.ruleY([-threshold], { stroke: '#b91c1c', strokeDasharray: '4 3' }),
      Plot.tip(withImb, Plot.pointerX({ x: (d) => d.x1, y: 'imb', channels: tipCh, format: { x: false, y: false } })),
    ],
  });
  const conso = Plot.plot({
    ...common, height: 160,
    x,
    y: { label: 'kW', grid: true, tickFormat: (v) => fmtNum(v, 1) },
    marks: [
      Plot.rectY(data, { x1: 'x1', x2: 'x2', y1: 0, y2: 'kw', fill: (d) => STATE_COLORS[d.st] }),
      Plot.ruleY([0]),
      Plot.tip(data, Plot.pointerX({ x: (d) => d.x1, y: 'kw', channels: tipCh, format: { x: false, y: false } })),
    ],
  });
  return { eco, imb, conso };
}


/**
 * Heure du pic, jour par jour : un point plein pour le sien, un anneau pour le pic national (la forme double
 * la couleur), reliés par un trait tant que les jours sont assez espacés. `daily` et `width` (durée du
 * créneau, min) viennent de comparePeaks().
 */
export function peakDaysChart(daily, { width = 720, slot = 30 } = {}) {
  const w = Math.min(width, 960);
  const margin = { marginLeft: 44, marginRight: PAIR_MARGIN_RIGHT };
  const data = daily.map((d) => ({ ...d, d: new Date(`${d.date}T12:00:00Z`), y1: (d.mine + slot / 2) / 60, y2: (d.national + slot / 2) / 60 }));
  const first = new Date(`${daily[0].date}T00:00:00Z`);
  const last = new Date(new Date(`${daily.at(-1).date}T00:00:00Z`).getTime() + 86_400_000);
  const pxPerDay = (w - margin.marginLeft - margin.marginRight) / ((last - first) / 86_400_000);
  const r = Math.min(4, Math.max(1.8, pxPerDay * 0.35));
  const range = (min) => `${hhmm(min)} – ${hhmm(min + slot)}`;
  const gap = ({ mine, national }) => (mine === national ? 'même créneau' : `${fmtDuration(Math.abs(mine - national))} ${mine > national ? 'après' : 'avant'}`);
  return Plot.plot({
    width: w, height: 260, ...margin,
    x: { type: 'utc', label: null, domain: [first, last], ...(daily.length <= 10 ? { ticks: 'day', tickFormat: dayTick(w) }
      : { ticks: w < NARROW ? 4 : 8, tickFormat: (d) => (daily.length > 120 ? `${MONTHS_SHORT[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}` : `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}`) }) },
    y: { domain: [0, 24], ticks: [0, 6, 12, 18, 24], tickFormat: (h) => `${h}h`, label: null, grid: true },
    marks: [
      ...(pxPerDay >= 6 ? [Plot.ruleX(data, { x: 'd', y1: 'y1', y2: 'y2', stroke: '#a8a29e' })] : []),
      Plot.dot(data, { x: 'd', y: 'y2', r: r + 1, stroke: PEAK_COLORS.national, strokeWidth: 1.5 }),
      Plot.dot(data, { x: 'd', y: 'y1', r, fill: PEAK_COLORS.mine }),
      Plot.tip(data, Plot.pointerX({ x: 'd', y: 'y1',
        channels: { Jour: (d) => fmtDay(d.date), 'Ton pic': (d) => range(d.mine), 'Pic national': (d) => range(d.national), Écart: gap },
        format: { x: false, y: false } })),
    ],
  });
}

// ---------- Simulateur de batterie ----------
const CHG = '#3b82f6'; const DIS = '#ea580c'; const GRID = '#a8a29e';
const accentColor = () => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#c2410c';
const stack3 = (plots) => { const div = document.createElement('div'); div.className = 'profile'; div.append(...plots); return div; };
const xTime = (detail, width) => ({ type: 'utc', label: null, ticks: 'day', tickFormat: dayTick(width), grid: true, domain: timelineDomain(detail) });
const slotOf = (x, step) => `${fmtWall(new Date(x.t.getTime() - step * 60_000))} – ${hhmm(x.t.getUTCHours() * 60 + x.t.getUTCMinutes())}`;

/** Semaine type : prix, charge de la batterie (kWh), charges (vers le haut) et décharges (vers le bas). */
export function batteryWeekChart(detail, { width = 720, capacityKWh = 5 } = {}) {
  const step = stepMinutesOf(detail);
  const data = detail.map((x) => ({ ...x, x1: new Date(x.t.getTime() - step * 60_000), x2: x.t, mid: new Date(x.t.getTime() - step * 30_000) }));
  const x = xTime(detail, width);
  const common = { width: Math.min(width, 960), marginLeft: 56, marginRight: PAIR_MARGIN_RIGHT };
  const tipCh = { Créneau: (d) => slotOf(d, step), Prix: (d) => (d.p == null ? '—' : `${fmtNum(d.p, 1)} €/MWh`), 'Charge de la batterie': (d) => `${fmtNum(d.socKWh, 2)} kWh`,
    Charge: (d) => `${fmtNum(d.charge, 2)} kWh`, Décharge: (d) => `${fmtNum(d.discharge, 2)} kWh` };
  const fmt0 = { format: { x: false, y: false } };
  const price = Plot.plot({ ...common, height: 140, marginBottom: 6, x: { ...x, axis: null }, y: { label: '€/MWh', grid: true },
    marks: [Plot.ruleY([0], { strokeOpacity: 0.4 }), Plot.lineY(data, { x: 'mid', y: 'p', curve: 'step', strokeWidth: 1.2, defined: (d) => d.p != null }),
      Plot.tip(data, Plot.pointerX({ x: 'mid', y: 'p', channels: tipCh, ...fmt0 }))] });
  const soc = Plot.plot({ ...common, height: 120, marginBottom: 6, x: { ...x, axis: null }, y: { label: 'kWh stockés', grid: true, domain: [0, capacityKWh], tickFormat: (v) => fmtNum(v, 1) },
    marks: [Plot.areaY(data, { x: 'x2', y: 'socKWh', curve: 'step-before', fill: CHG, fillOpacity: 0.2, stroke: CHG }),
      Plot.tip(data, Plot.pointerX({ x: 'x2', y: 'socKWh', channels: tipCh, ...fmt0 }))] });
  const flows = Plot.plot({ ...common, height: 150, x, y: { label: 'kWh (+ charge / − décharge)', grid: true, tickFormat: (v) => fmtNum(v, 1) },
    marks: [Plot.rectY(data, { x1: 'x1', x2: 'x2', y1: 0, y2: 'charge', fill: CHG }), Plot.rectY(data, { x1: 'x1', x2: 'x2', y1: 0, y2: (d) => -d.discharge, fill: DIS }), Plot.ruleY([0]),
      Plot.tip(data, Plot.pointerX({ x: 'mid', y: (d) => d.charge - d.discharge, channels: tipCh, ...fmt0 }))] });
  return stack3([price, soc, flows]);
}

/**
 * Couverture de la consommation : à chaque instant, part fournie par le réseau et par la batterie
 * (sous la courbe de conso) ; au-dessus, la charge de la batterie depuis le réseau ; en dessous de 0,
 * la réinjection éventuelle. `flows` = coverageFlows().
 */
export function coverageChart(flows, { width = 720 } = {}) {
  const step = flows.length > 1 ? (flows[1].t - flows[0].t) / 60_000 : 30;
  const series = [['gridToLoad', 'Réseau → ta conso', GRID], ['battToLoad', 'Batterie → ta conso', DIS], ['gridToBatt', 'Réseau → batterie', CHG]];
  const long = flows.flatMap((f) => series.map(([k, label]) => ({ x1: new Date(f.t.getTime() - step * 60_000), x2: f.t, kw: f[k], label, f })));
  const exp = flows.filter((f) => f.battToGrid > 1e-9).map((f) => ({ x1: new Date(f.t.getTime() - step * 60_000), x2: f.t, kw: -f.battToGrid, f }));
  const tipCh = { Créneau: (d) => slotOf(d.f, step), 'Ta conso': (d) => `${fmtNum(d.f.load, 2)} kW`, 'dont réseau': (d) => `${fmtNum(d.f.gridToLoad, 2)} kW`,
    'dont batterie': (d) => `${fmtNum(d.f.battToLoad, 2)} kW`, 'Charge de la batterie': (d) => `${fmtNum(d.f.gridToBatt, 2)} kW` };
  const lineData = flows.map((f) => ({ t: new Date(f.t.getTime() - step * 30_000), load: f.load, f }));
  return Plot.plot({
    width: Math.min(width, 960), height: 240, marginLeft: 56, marginRight: PAIR_MARGIN_RIGHT,
    x: xTime(flows, width), y: { label: 'kW', grid: true, tickFormat: (v) => fmtNum(v, 1) },
    color: exp.length
      ? { domain: [...series.map((s) => s[1]), 'Batterie → réseau'], range: [GRID, DIS, CHG, '#7c3aed'], legend: true }
      : { domain: series.map((s) => s[1]), range: [GRID, DIS, CHG], legend: true },
    marks: [
      Plot.rectY(long, Plot.stackY({ x1: 'x1', x2: 'x2', y: 'kw', fill: 'label', order: series.map((s) => s[1]) })),
      Plot.rectY(exp, { x1: 'x1', x2: 'x2', y1: 0, y2: 'kw', fill: '#7c3aed' }),
      Plot.lineY(lineData, { x: 't', y: 'load', curve: 'step', stroke: 'currentColor', strokeWidth: 1 }),
      Plot.ruleY([0]),
      Plot.tip(lineData, Plot.pointerX({ x: 't', y: 'load', channels: { ...tipCh, Créneau: (d) => slotOf(d.f, step) }, format: { x: false, y: false } })),
    ],
  });
}

/** Charge (vers le haut) et décharge (vers le bas) moyennes par créneau, en kWh par jour. */
export function batteryProfileChart(profile, { width = 480 } = {}) {
  const step = profile[0]?.step ?? 30;
  const slots = profile.map((p) => p.slot);
  const ch = { Créneau: (d) => `${hhmm(d.slot * step)} – ${hhmm((d.slot + 1) * step)}`, Charge: (d) => `${fmtNum(d.charge, 2)} kWh/j`, Décharge: (d) => `${fmtNum(d.discharge, 2)} kWh/j`, Prix: (d) => (d.price == null ? '—' : `${fmtNum(d.price, 0)} €/MWh`) };
  return Plot.plot({
    width: Math.min(width, 480), height: 230, marginLeft: 48,
    x: { type: 'band', domain: slots, label: null, tickFormat: slotLabel(step, 6), tickSize: 0, padding: 0.1 },
    y: { label: 'kWh par jour (+ charge / − décharge)', grid: true, tickFormat: (v) => fmtNum(v, 2) },
    marks: [Plot.barY(profile, { x: 'slot', y: 'charge', fill: CHG }), Plot.barY(profile, { x: 'slot', y: (d) => -d.discharge, fill: DIS }), Plot.ruleY([0]),
      Plot.tip(profile, Plot.pointerX({ x: 'slot', y: (d) => d.charge - d.discharge, channels: ch, format: { x: false, y: false } }))],
  });
}

/** Économie cumulée sur la durée de garantie (barres), prix de la batterie en pointillés. */
export function lifetimeChart(byYear, { width = 480, price = null } = {}) {
  const ch = { Année: (d) => `${d.year}`, 'Économie de l’année': (d) => `${fmtNum(d.savings, 0)} €`, Cumul: (d) => `${fmtNum(d.cumul, 0)} €`,
    Batterie: (d) => `${fmtNum(d.capacityKWh, 2)} kWh · rendement ${fmtNum(d.roundTrip * 100, 1)} %` };
  return Plot.plot({
    width: Math.min(width, 480), height: 230, marginLeft: 56,
    x: { type: 'band', label: 'Année', padding: 0.2 }, y: { label: '€ cumulés', grid: true, domain: [0, Math.max(price ?? 0, byYear.at(-1)?.cumul ?? 0) * 1.08] },
    marks: [Plot.barY(byYear, { x: 'year', y: 'cumul', fill: accentColor(), fillOpacity: 0.75, channels: ch, tip: { format: { x: false, y: false } } }),
      ...(price > 0 ? [Plot.ruleY([price], { stroke: 'currentColor', strokeDasharray: '4 3' }), Plot.text([price], { y: (d) => d, x: byYear[0]?.year, text: () => `prix de la batterie : ${fmtNum(price, 0)} €`, dy: -7, textAnchor: 'start', frameAnchor: 'left' })] : []),
      Plot.ruleY([0])],
  });
}

/** Économie la 1re année selon la capacité. */
export function sweepChart(sweep, { width = 480, current = null } = {}) {
  return Plot.plot({
    width: Math.min(width, 480), height: 230, marginLeft: 56,
    x: { label: 'Capacité utile (kWh)', grid: true }, y: { label: '€ par an (1re année)', grid: true },
    marks: [Plot.lineY(sweep, { x: 'capacityKWh', y: 'perYear', stroke: accentColor(), strokeWidth: 2 }),
      Plot.dot(sweep, { x: 'capacityKWh', y: 'perYear', fill: accentColor(), r: 3.5, channels: { Capacité: (d) => `${fmtNum(d.capacityKWh, 1)} kWh / ${fmtNum(d.powerKW, 1)} kW`, Économie: (d) => `${fmtNum(d.perYear, 0)} €/an`, Cycles: (d) => `${fmtNum(d.cyclesPerDay, 2)} par jour` }, tip: { format: { x: false, y: false } } }),
      ...(current ? [Plot.ruleX([current], { strokeDasharray: '3 3', strokeOpacity: 0.6 })] : []), Plot.ruleY([0])],
  });
}

/** Message affiché à la place d'un graphique. */
// Couleurs des deux compteurs comparés, celles de l'écart B − A : rouge quand B consomme plus, bleu quand
// il consomme moins (A = bleu, B = rouge, dans toutes les vues de la comparaison)
export const COMPARE_COLORS = { A: '#2563eb', B: '#b91c1c' };

/**
 * Profil journalier moyen de deux compteurs superposés (sortie de compareProfile()).
 * mode 'kw' = puissance moyenne (kW) ; 'g' = émissions moyennes par créneau (g CO2) ; 'share' = part du total de chaque compteur (%).
 */
export function compareProfileChart(profile, { width = 720, mode = 'kw', shareOf = 'de l’énergie' } = {}) {
  const step = profile[0]?.step ?? 60;
  const share = mode === 'share';
  const y = mode;
  // créneau prolongé d'un pas pour que la courbe en escalier couvre aussi le dernier créneau
  const data = profile.flatMap((d) => (d.slot === 1440 / step - 1 ? [d, { ...d, slot: d.slot + 1, end: true }] : [d]));
  return Plot.plot({
    width: Math.min(width, 960),
    height: 260,
    marginLeft: 44,
    x: { domain: [0, 1440 / step], label: null, ticks: Array.from({ length: 9 }, (_, i) => (i * 180) / step), tickFormat: (s) => `${(s * step) / 60}h` },
    y: { grid: true, label: share ? `% ${shareOf} du compteur` : mode === 'g' ? 'g CO₂ moyen' : 'kW moyen', tickFormat: (v) => fmtNum(v, mode === 'g' ? 0 : 1) },
    color: { domain: ['A', 'B'], range: [COMPARE_COLORS.A, COMPARE_COLORS.B], legend: true },
    marks: [
      Plot.ruleY([0]),
      Plot.lineY(data, { x: 'slot', y, stroke: 'who', strokeWidth: 2, curve: 'step-after' }),
      Plot.tip(profile, Plot.pointerX({ x: (d) => d.slot + 0.5, y, stroke: 'who',
        channels: { Compteur: 'who', Créneau: (d) => `${hhmm(d.slot * d.step)} – ${hhmm((d.slot + 1) * d.step)}`,
          [share ? 'Part' : mode === 'g' ? 'Émissions moyennes' : 'Puissance moyenne']: (d) => (share ? `${fmtNum(d.share, 1)} %` : mode === 'g' ? fmtCo2(d.g) : `${fmtNum(d.kw, 2)} kW`) },
        format: { x: false, y: false, stroke: false } })),
    ],
  });
}

// ---------- Décomposition de la consommation ----------
/** Couleurs des parts (voir :root dans style.css), vérifiées pour le daltonisme dans l'ordre d'empilement de stackOrder(). */
export const PART_COLORS = { device: ['var(--part-1)', 'var(--part-2)', 'var(--part-3)'], heat: 'var(--part-heat)', cool: 'var(--part-cool)', signal: 'var(--part-heat)', rest: 'var(--part-rest)' };

/** Du bas vers le haut : le reste, les appareils (du dernier au premier), puis les parts estimées. */
function stackOrder(series) {
  const list = series.map((s, i) => ({ ...s, i }));
  return [...list.filter((s) => s.key === 'rest'), ...list.filter((s) => s.key === 'device').reverse(), ...list.filter((s) => s.key !== 'rest' && s.key !== 'device')];
}
function partsLegend(series) {
  const div = document.createElement('div');
  div.className = 'legend';
  div.append(...series.map((s) => {
    const span = document.createElement('span');
    const i = document.createElement('i');
    i.style.background = s.color;
    span.append(i, s.name);
    return span;
  }));
  return div;
}
const partsStack = (series, plot) => { const div = document.createElement('div'); div.append(partsLegend(series), plot); return div; };
/** Infobulle : une ligne par part. Deux parts peuvent porter le même nom, d'où le tableau de textes. */
const partsTitle = (heading, series, d, digits, unit) => [heading, ...series.map((s, i) => `${s.name} : ${fmtNum(d.values[i], digits)} ${unit}`),
  `Total : ${fmtNum(d.values.reduce((a, v) => a + v, 0), digits)} ${unit}`].join('\n');

/** Énergie moyenne par jour de chaque part, par jour, semaine ou mois. `data` = partsByPeriod(), `series` = [{ key, name, color }]. */
export function partsPeriodChart(data, series, { width = 720, unit = 'day' } = {}) {
  const w = Math.min(width, 960);
  const end = (iso) => { const d = new Date(`${iso}T00:00:00Z`); if (unit === 'month') d.setUTCMonth(d.getUTCMonth() + 1); else d.setUTCDate(d.getUTCDate() + (unit === 'week' ? 7 : 1)); return d; };
  const periods = data.map((d) => ({ ...d, x1: new Date(`${d.date}T00:00:00Z`), x2: end(d.date) }));
  // au-delà de deux mois : graduations au 1er du mois, éclaircies selon la largeur
  const months = [];
  for (let d = new Date(periods[0].x1); d < periods.at(-1).x2; d.setUTCDate(d.getUTCDate() + 1)) if (d.getUTCDate() === 1) months.push(new Date(d));
  const every = Math.max(1, Math.ceil(months.length / Math.max(2, Math.floor(w / 75))));
  const ticks = unit === 'day' ? Math.max(2, Math.floor(w / 110)) : months.filter((_, i) => i % every === 0);
  const long = stackOrder(series).flatMap((s) => periods.map((d) => ({ x1: d.x1, x2: d.x2, v: d.values[s.i], color: s.color })));
  const heading = (d) => (unit === 'day' ? fmtDay(d.date) : `${unit === 'week' ? `Semaine du ${fmtDay(d.date)}` : fmtMonth(d.date.slice(0, 7))} (${d.days} jour${d.days > 1 ? 's' : ''})`);
  const tips = periods.map((d) => ({ x: new Date((+d.x1 + +d.x2) / 2), y: d.values.reduce((s, v) => s + Math.max(0, v), 0), text: partsTitle(heading(d), series, d, 1, unit === 'day' ? 'kWh' : 'kWh/jour') }));
  return partsStack(series, Plot.plot({
    width: w, height: 260, marginLeft: 48, marginRight: PAIR_MARGIN_RIGHT,
    x: { type: 'utc', label: null, domain: [periods[0].x1, periods.at(-1).x2], ticks, tickFormat: (d) => (unit === 'day' ? `${d.getUTCDate()} ${MONTHS_SHORT[d.getUTCMonth()]}` : `${MONTHS_SHORT[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}`) },
    y: { label: 'kWh par jour', grid: true },
    marks: [
      Plot.rectY(long, Plot.stackY({ x1: 'x1', x2: 'x2', y: 'v', fill: 'color', insetLeft: 0.5, insetRight: 0.5 })),
      Plot.ruleY([0]),
      Plot.tip(tips, Plot.pointerX({ x: 'x', y: 'y', title: 'text' })),
    ],
    color: { type: 'identity' },
  }));
}

/** Journée moyenne : puissance de chaque part, par créneau. `data` = partsBySlot(). */
export function partsProfileChart(data, series, { width = 720 } = {}) {
  const step = data[0].step;
  const long = stackOrder(series).flatMap((s) => data.map((d) => ({ x1: (d.slot * step) / 60, x2: ((d.slot + 1) * step) / 60, v: d.values[s.i], color: s.color })));
  const tips = data.map((d) => ({ x: ((d.slot + 0.5) * step) / 60, y: d.values.reduce((s, v) => s + Math.max(0, v), 0), text: partsTitle(slotTip(d), series, d, 2, 'kW') }));
  return partsStack(series, Plot.plot({
    width: Math.min(width, 960), height: 240, marginLeft: 48, marginRight: PAIR_MARGIN_RIGHT,
    x: { domain: [0, 24], label: null, ticks: [0, 3, 6, 9, 12, 15, 18, 21, 24], tickFormat: (h) => `${h}h` },
    y: { label: 'kW moyen', grid: true, tickFormat: (v) => fmtNum(v, 1) },
    marks: [
      Plot.rectY(long, Plot.stackY({ x1: 'x1', x2: 'x2', y: 'v', fill: 'color', insetLeft: 0.5, insetRight: 0.5 })),
      Plot.ruleY([0]),
      Plot.tip(tips, Plot.pointerX({ x: 'x', y: 'y', title: 'text' })),
    ],
    color: { type: 'identity' },
  }));
}

/** Énergie de chaque jour selon le signal, et relation estimée. `model` = celui de decompose(). */
export function signalScatter(scatter, model, { width = 720, temperature = true } = {}) {
  const xs = scatter.map((d) => d.x);
  const lo = Math.min(...xs); const hi = Math.max(...xs);
  const { fit, problem } = model;
  let line = [];
  if (!problem && temperature) {
    const at = (T) => fit.base + (fit.heat ? fit.heat.slope * Math.max(0, fit.heat.limit - T) : 0) + (fit.cool ? fit.cool.slope * Math.max(0, T - fit.cool.limit) : 0);
    line = [lo, fit.heat?.limit, fit.cool?.limit, hi].filter((x) => x != null && x >= lo && x <= hi).sort((a, b) => a - b).map((x) => ({ x, y: at(x) }));
  } else if (!problem) { // pente estimée à heure égale, passant par le jour moyen
    const mean = (k) => scatter.reduce((s, d) => s + d[k], 0) / scatter.length;
    line = [lo, hi].map((x) => ({ x, y: mean('kWh') + fit.slope * 0.024 * (x - mean('x')) }));
  }
  return Plot.plot({
    width: Math.min(width, 640), height: 280, marginLeft: 48,
    x: { label: temperature ? 'Température moyenne du jour (°C)' : 'Signal, moyenne du jour', grid: true, nice: true },
    y: { label: 'kWh par jour', grid: true, zero: true },
    marks: [
      Plot.ruleY([0]),
      Plot.dot(scatter, { x: 'x', y: 'kWh', r: 3.5, fill: 'var(--muted)', fillOpacity: 0.55, title: (d) => `${fmtDay(d.date)}\n${temperature ? `${fmtNum(d.x, 1)} °C` : `Signal : ${fmtNum(d.x, 2)}`}\n${fmtNum(d.kWh, 1)} kWh`, tip: true }),
      Plot.line(line, { x: 'x', y: 'y', stroke: PART_COLORS.heat, strokeWidth: 2.5 }),
    ],
  });
}

export function placeholder(message) {
  const div = document.createElement('div');
  div.className = 'placeholder';
  div.textContent = message;
  return div;
}

// ---------- Exports ----------

function download(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function serialize(svg, at = null) {
  const clone = svg.cloneNode(true);
  if (at) { clone.setAttribute('x', at.x); clone.setAttribute('y', at.y); }
  const cs = getComputedStyle(svg);
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.style.fontFamily = cs.fontFamily;
  clone.style.color = cs.color;
  return new XMLSerializer().serializeToString(clone);
}

/** SVG de premier niveau d'un graphique (légende, histogrammes…) et leur position dans le conteneur. */
function layoutOf(chart) {
  const svgs = chart.tagName === 'svg' ? [chart] : [...chart.querySelectorAll('svg')].filter((sv) => !sv.parentElement.closest('svg'));
  const box = chart.getBoundingClientRect();
  const items = svgs.map((sv) => { const r = sv.getBoundingClientRect(); return { svg: sv, x: r.left - box.left, y: r.top - box.top, w: r.width, h: r.height }; });
  return { items, width: Math.max(...items.map((i) => i.x + i.w)), height: Math.max(...items.map((i) => i.y + i.h)) };
}

/** Exporte le graphique (légende et histogrammes compris), à la disposition affichée, en SVG. */
export function exportSvg(chart, filename) {
  const { items, width, height } = layoutOf(chart);
  const pad = 8;
  const parts = items.map(({ svg, x, y }) => serialize(svg, { x: x + pad, y: y + pad }));
  const bg = getComputedStyle(document.body).backgroundColor || '#fff';
  const out = `<svg xmlns="http://www.w3.org/2000/svg" width="${width + 2 * pad}" height="${height + 2 * pad}"><rect width="100%" height="100%" fill="${bg}"/>${parts.join('')}</svg>`;
  download(new Blob([out], { type: 'image/svg+xml' }), filename);
}

/** Exporte le graphique (légende et histogrammes compris), à la disposition affichée, en PNG haute résolution. */
export async function exportPng(chart, filename, scale = 2) {
  const { items, width, height } = layoutOf(chart);
  const pad = 8;
  const canvas = document.createElement('canvas');
  canvas.width = (width + 2 * pad) * scale;
  canvas.height = (height + 2 * pad) * scale;
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  ctx.fillStyle = getComputedStyle(document.body).backgroundColor || '#fff';
  ctx.fillRect(0, 0, width + 2 * pad, height + 2 * pad);
  for (const { svg, x, y, w, h } of items) {
    const img = new Image();
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(serialize(svg));
    await img.decode();
    ctx.drawImage(img, x + pad, y + pad, w, h);
  }
  canvas.toBlob((blob) => download(blob, filename), 'image/png');
}

export function exportCsv(text, filename) {
  download(new Blob([text], { type: 'text/csv;charset=utf-8' }), filename);
}
