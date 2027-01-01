import './compat.js';
import './style.css';
import { aggregate, apiRange, isoDay, marginals, mergePoints, stepMinutes, summarize, toCsv } from './data.js';
import { eraseHistory, fetchBudget, fetchHistory, fetchLoadCurve, tokenPrms } from './api.js';
import { absentNote, addDays, countDays, isRecent, missingChunks, nextDay, pointsOf, previousDay, proposeRange, reachableDays, recentDays } from './days.js';
import { COMPARE_COLORS, ECO_COLORS, ECO_LABELS, batteryProfileChart, compareProfileChart, batteryWeekChart, capturedChart, coverageChart, lifetimeChart, sweepChart, dailyCostChart, exportCsv, exportPng, exportSvg, fmtCo2, longHeatmap, monthHeatmap, peakDaysChart, placeholder, profileChart, tensionChart, timelineChart } from './charts.js';
import { demoPoints } from './demo.js';
import { bindFileImport } from './import-form.js';
import { mountDecompose } from './decompose-form.js';
import { keepAppAcrossPages } from './pages.js';
import { compareProfile, comparePoints, demoPointsB } from './compare.js';
import { coverageFlows, explainStrategy, gainThreshold, paybackYears, periodCoverage, pointsBetween } from './battery.js';
import { attachCo2, demoCo2, fetchCo2, summarizeCo2 } from './co2.js';
import { CLOSE_MIN, comparePeaks, fetchNationalLoad, fmtDuration } from './peak.js';
import { DEFAULT_THRESHOLD, attachTension, demoTension, fetchEcowatt, fetchImbalance, monthsBetween, summarizeTension, tensionState, thresholdMax, topTension } from './tension.js';
import { DEFAULT_RANGES, attachTariff, formatRanges, hcMinutesPerDay, normalizeTariff, parseRanges, summarizeTariff } from './tariff.js';
import { mountTariffForm, rangesStrip } from './tariff-form.js';
import { rulesLabel, tariffDetail } from './rules-form.js';
import { renderCheapest, renderPayback } from './ideal-form.js';
import { mountOffers } from './offers-form.js';
import { compareTariffs } from './compare-tariffs.js';
import { calendarMisses, chooseFound, chooseManual, chooseOffer, editOffer, meterRanges, offerName, withoutOffer } from './offer-choice.js';
import { createTracker, statusLine } from './progress.js';
import { attachPrices, capturedBy, capturedUnit, compareOffer, demoLoads, demoPrices, fetchDayAhead, parseEuro, pointsIn, priceRange, summarizeMarket, weekWindows } from './prices.js';

const CAP_OPTIONS = [3, 6, 9, 12, 15, 18, 24, 30, 36];
const STORE_KEY = 'optiwatt.settings';
const BATTERY_KEY = 'optiwatt.batterie'; // derniers paramètres du simulateur de batterie
const VIEW_KEY = 'optiwatt.vue'; // dernier onglet ouvert
const OFFER_KEY = 'optiwatt.offre'; // ancien prix unique du kWh (repris comme tarif base)
const TEST_KEY = 'optiwatt.tarif-teste'; // simulation de batterie : { mode, kind, base, hp, hc, ranges }
const TARIFF_KEY = 'optiwatt.tarif'; // tarif saisi : { kind, base, hp, hc, ranges } (textes), et l'offre choisie (offer-choice.js)
const ALT_KEY = 'optiwatt.tarif-compare'; // tarif comparé au mien dans « Face à une autre offre », même format
const COST_VIEW_KEY = 'optiwatt.vue-cout'; // bloc ouvert dans « Coût de ma consommation » : spot ou offre
const KVA_KEY = 'optiwatt.puissance'; // puissance souscrite (kVA) choisie pour comparer les offres
const TENSION_SORT_KEY = 'optiwatt.tri-tension'; // classement du tableau des demi-heures en tension
const THRESHOLD_KEY = 'optiwatt.seuil'; // seuil de déficit (MW) de la section Tension réseau
const COMPARE_VIEW_KEY = 'optiwatt.vue-comparaison'; // vue de la comparaison de deux PRM (side, delta, profile)
/** Largeur d'un graphique de .battery-grid : une demi-largeur, ou toute la largeur quand la grille passe sur une colonne. */
const pairWidth = (width) => (window.matchMedia('(max-width: 760px)').matches ? width : width / 2);
const ENV_PROXY = import.meta.env.VITE_PROXY_URL ?? '';
/** URL du relais (paramètres avancés du compteur Linky, sinon celle de la configuration du site). */
const relayUrl = () => document.getElementById('api-form')?.proxy.value.trim() || ENV_PROXY;

// ---------- Stockage local (protégé : peut être indisponible) ----------
const store = {
  get(key, fallback = null) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { value == null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
  },
};
const cache = {
  get(key) { try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; } },
  set(key, value) { try { sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* quota */ } },
};

const DAYS_KEY = 'optiwatt.jours|';
/** Jours déjà chargés pour ce PRM, sur l'appareil ou pendant la session. */
const loadedDays = (prm) => ({ ...cache.get(DAYS_KEY + prm), ...store.get(DAYS_KEY + prm) });
/** Jours de l'historique du relais qu'il est inutile de redemander. */
const finalDays = (history) => Object.fromEntries(Object.entries(history?.jours ?? {}).filter(([d]) => !history.provisoires.includes(d)));
/** Efface de l'appareil les mesures gardées par fetchCurve (case « Mémoriser » décochée). */
function forgetDays() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(DAYS_KEY)) localStorage.removeItem(k);
  } catch { /* stockage indisponible */ }
}

/**
 * Courbe de charge d'un PRM sur [dateDebut, dateFin[. Seuls les jours pas encore chargés sont demandés, par
 * tranches de 7 jours au plus, l'une après l'autre : conso.boris.sh n'admet que 1 à 3 appels par jour et par PRM.
 * Si un appel est refusé, on s'arrête là et on renvoie les jours disponibles, avec la raison dans `origin`.
 * Le relais garde chaque jour chargé pour ce couple PRM + token ; on commence donc par lire cet historique.
 * Les jours récents restent aussi sur l'appareil si « Mémoriser » est coché, sinon pendant la session.
 */
async function fetchCurve({ prm, token, proxy, dateDebut, dateFin, onStatus = () => {} }) {
  const key = DAYS_KEY + prm;
  const today = new Date().toLocaleDateString('sv-SE');
  const kept = document.getElementById('api-form').remember.checked ? store : cache;
  onStatus('Lecture de l’historique…', '', [0, 1]);
  const history = await fetchHistory({ prm, token, baseUrl: proxy, dateDebut, dateFin });
  let days = { ...loadedDays(prm), ...finalDays(history) };
  const chunks = missingChunks(days, dateDebut, dateFin);
  // Jours récents incomplets : affichés faute de mieux, mais redemandés
  const series = history ? [pointsOf(Object.fromEntries(history.provisoires.map((d) => [d, history.jours[d]])), dateDebut, dateFin)] : [];
  let calls = 0; let relayHits = 0; let stopped = null;
  const absent = []; // tranches pour lesquelles Enedis n'a pas de courbe
  for (const [i, c] of chunks.entries()) {
    onStatus(chunks.length > 1 ? `Récupération des données… (tranche ${i + 1} sur ${chunks.length})` : 'Récupération des données…', '', [i, chunks.length]);
    try {
      const pts = await fetchLoadCurve({ prm, token, dateDebut: c.dateDebut, dateFin: c.dateFin, baseUrl: proxy });
      calls += 1;
      if (pts.fromRelayCache) relayHits += 1;
      if (!pts.length) absent.push(c);
      series.push(pts);
      days = addDays(days, pts, c, today);
      kept.set(key, recentDays(days));
    } catch (err) {
      if (err.code === 'courbe_absente') { calls += 1; absent.push(c); continue; } // les autres tranches peuvent aboutir
      stopped = err;
      break;
    }
  }
  const missing = absentNote(absent, today);
  const points = mergePoints([pointsOf(days, dateDebut, dateFin), ...series]);
  if (!points.length) throw stopped ?? new Error(missing ? `Aucune donnée à afficher : ${missing}.` : 'Aucune donnée sur cette période (Enedis publie les données de la veille chaque matin).');
  const origin = stopped ? ` — période incomplète : ${stopped.message}`
    : !calls ? ` — déjà ${history ? 'enregistrées' : 'chargées'}, aucun nouvel appel`
    : relayHits === calls ? ' — servies par le cache du relais, sans nouvel appel à Enedis'
    : chunks.length > 1 ? ` — ${calls} appels au relais` : '';
  return { points, origin: missing ? `${origin} — ${missing}` : origin, partial: Boolean(stopped) || absent.some((c) => !isRecent(c, today)) };
}

// ---------- Utilitaires d'affichage ----------
const fmt = (n, d = 0) => n.toLocaleString('fr-FR', { maximumFractionDigits: d, minimumFractionDigits: d });

// ---------- Tarif de l'utilisateur ----------
function tariffRaw() {
  const saved = store.get(TARIFF_KEY, null);
  if (saved) return saved;
  const old = store.get(OFFER_KEY, ''); // ancien champ « prix du kWh de mon offre »
  return { kind: 'base', base: old ?? '', hp: '', hc: '', ranges: '' };
}
/** Tarif complet ({ kind, base | hp, hc, ranges, name }) à partir des textes saisis, ou null s'il est incomplet. */
function toTariff(r) {
  const t = normalizeTariff(r.kind === 'rules' ? { ...r.rules, kind: 'rules' } : { kind: r.kind, base: parseEuro(r.base), hp: parseEuro(r.hp), hc: parseEuro(r.hc), ranges: r.ranges });
  const name = offerName(r); // l'offre du marché choisie garde son nom partout où son tarif sert
  return t && name ? { ...t, name } : t;
}
const currentTariff = () => toTariff(tariffRaw());
const euroKWh = (v) => `${fmt(v, 4)} €`;
/** « ton tarif », suivi du nom de l'offre s'il y en a un. */
const withName = (text, t) => (t?.name ? `${text} « ${t.name} »` : text);
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** Nom du tarif pour un titre : « EDF ZEN », ou « saisi à la main ». */
const tariffTitle = (t) => (!t ? '' : t.name ? `« ${t.name} »` : '(saisi à la main)');
/** Description courte du tarif : « HC/HP : HP 0,2146 €, HC 0,1696 € (22:00-06:00) ». */
function tariffLabel(t) {
  if (!t) return '';
  if (t.kind === 'rules') return rulesLabel(t);
  const name = t.name ? `« ${t.name} » : ` : '';
  if (t.kind === 'base') return `${name}option base à ${euroKWh(t.base)}/kWh`;
  const ranges = t.ranges.map(([a, b]) => `${Math.floor(a / 60)} h${a % 60 ? String(a % 60).padStart(2, '0') : ''} – ${Math.floor(b / 60)} h${b % 60 ? String(b % 60).padStart(2, '0') : ''}`).join(', ');
  return `${name}heures pleines à ${euroKWh(t.hp)}/kWh, heures creuses à ${euroKWh(t.hc)}/kWh (HC ${ranges})`;
}

/** Indicateurs de consommation dans `el`, de prix dans `priceEl` (onglet « Coût de ma consommation »). */
function renderKpis(el, priceEl, s, m, t, tariff) {
  if (!s) { el.replaceChildren(); priceEl.replaceChildren(); return; }
  const at = s.peakAt;
  const peakWhen = `${String(at.getUTCDate()).padStart(2, '0')}/${String(at.getUTCMonth() + 1).padStart(2, '0')} à ${String(at.getUTCHours()).padStart(2, '0')}h${String(at.getUTCMinutes()).padStart(2, '0')}`;
  const tiles = [
    ['Période', `${s.days} j`, `${s.from.split('-').reverse().join('/')} → ${s.to.split('-').reverse().join('/')}`],
    ['Énergie consommée', `${fmt(s.energyKWh, s.energyKWh < 100 ? 1 : 0)} kWh`, `soit ${fmt(s.avgKWhPerDay, 1)} kWh/jour`],
    ['Pic de puissance', `${fmt(s.peakW)} W`, `le ${peakWhen}`],
  ];
  if (m) {
    tiles.push(
      ['Valorisation au prix de gros', `${fmt(m.cost, 2)} €`, 'Σ énergie × prix day-ahead (hors réseau et taxes)'],
      ['Ton prix capté', `${fmt(m.captured)} €/MWh`, 'prix moyen pondéré par ta consommation'],
      [m.marketKind === 'france' ? 'Prix capté par la conso France' : 'Prix moyen du marché', `${fmt(m.market)} €/MWh`,
        m.marketKind === 'france' ? 'même calcul, pondéré par la consommation nationale' : 'moyenne simple (conso France indisponible)'],
      ['Facteur de forme', `× ${fmt(m.shape, 2)}`, m.shape > 1 ? 'ton profil coûte plus cher que le profil moyen français' : 'ton profil coûte moins cher que le profil moyen français'],
    );
  }
  if (t) {
    tiles.push([withName('Valorisation à ton tarif', tariff), `${fmt(t.cost, 2)} €`, t.kind === 'hchp'
      ? `${euroKWh(t.avgPrice)}/kWh en moyenne · ${fmt(t.hcShare * 100)} % en heures creuses`
      : `${euroKWh(t.avgPrice)}/kWh${t.kind === 'rules' ? ' en moyenne' : ' (option base)'}, TTC`]);
  }
  renderTiles(el, tiles.slice(0, 3));
  renderTiles(priceEl, tiles.slice(3));
}

// ---------- Calcul du simulateur de batterie en arrière-plan (Web Worker) ----------
let batteryWorker = null; let jobSeq = 0; const jobs = new Map();
function runInWorker(message, onProgress = () => {}) {
  if (!batteryWorker) {
    batteryWorker = new Worker(new URL('./battery.worker.js', import.meta.url), { type: 'module' });
    batteryWorker.onmessage = ({ data }) => {
      const job = jobs.get(data.id);
      if (!job) return;
      if ('progress' in data) { job.onProgress(data.progress); return; }
      jobs.delete(data.id);
      if (data.error) job.reject(new Error(data.error)); else job.resolve(data.result);
    };
  }
  const id = ++jobSeq;
  return new Promise((resolve, reject) => { jobs.set(id, { resolve, reject, onProgress }); batteryWorker.postMessage({ ...message, id }); });
}
const numIn = (el) => { const v = Number(String(el.value).replace(',', '.')); return Number.isFinite(v) ? v : null; };

/** Tuiles d'indicateurs : [[libellé, valeur, précision], …]. */
function renderTiles(el, tiles) {
  el.replaceChildren(...tiles.map(([label, value, sub]) => {
    const div = document.createElement('div');
    div.className = 'kpi';
    div.innerHTML = `<span class="kpi-label"></span><span class="kpi-value"></span><span class="kpi-sub"></span>`;
    div.children[0].textContent = label;
    div.children[1].textContent = value;
    div.children[2].textContent = sub;
    return div;
  }));
}

/** Zone de résultat : indicateurs, onglets, carte de chaleur et ses réglages. */
function makePanel(panelEl) {
  const state = { points: null, metric: 'power', filePrefix: 'optiwatt', label: 'A', compare: null, chart: null, priced: null, priceError: '', demo: false, loadId: 0, tension: null, tensionError: '', tensionLoadId: 0, battery: null, co2: null, co2Intensity: null, co2Error: '', co2Loading: null };
  const chartEl = panelEl.querySelector('[data-chart]');
  const kpisEl = panelEl.querySelector('[data-kpis]');
  const priceKpisEl = panelEl.querySelector('[data-kpis-price]');
  const exportsEl = panelEl.querySelector('[data-exports]');
  // Avancement des données externes : en haut de tous les onglets, et à la place du graphique pour le CO2
  const sources = createTracker(panelEl.querySelector('[data-sources]'));
  const co2BarEl = document.createElement('div');
  co2BarEl.className = 'progress-rows';
  const co2Source = createTracker(co2BarEl);
  let stopLoading = new AbortController();
  /** Attente de l'intensité CO2, ou raison de son absence. */
  function co2Placeholder() {
    const el = placeholder(state.co2Error || 'Chargement de l’intensité CO₂…');
    if (!state.co2Error) el.append(co2BarEl);
    return el;
  }

  // ---------- Réglages de la carte : vue, pas de temps, agrégation, plafond ----------
  const settings = panelEl.querySelector('[data-settings]').elements;
  settings.cap.add(new Option('automatique', '0'));
  for (const k of CAP_OPTIONS) settings.cap.add(new Option(`${k} kVA`, String(k * 1000)));
  const chosen = new Set(); // réglages choisis à la main : un nouveau chargement n'y touche plus
  for (const name of ['view', 'step', 'agg', 'cap']) {
    settings[name].addEventListener('change', () => {
      chosen.add(name);
      if (name === 'cap') store.set(STORE_KEY, { ...store.get(STORE_KEY, {}), cap: +settings.cap.value });
      panel.render();
      if (name === 'cap') scheduleUpdate(); // le plafond limite aussi la recharge de la batterie
    });
  }
  /** Réglages de départ : une courbe courte et détaillée par l'API, souvent une année entière par fichier. */
  function applyDefaults(kind) {
    const defaults = kind === 'api' ? { view: 'long', agg: 'max', cap: store.get(STORE_KEY, {}).cap ?? 6000 }
      : { view: 'month', agg: 'mean', cap: 0 };
    for (const [name, value] of Object.entries(defaults)) if (!chosen.has(name)) settings[name].value = String(value);
  }
  const getOptions = () => ({ view: settings.view.value, cap: +settings.cap.value, agg: settings.agg.value, step: +settings.step.value, metric: state.metric });

  // ---------- Grandeur affichée : quatre choix sur la carte, consommation ou CO2 sur la comparaison ----------
  const unitRadios = [...panelEl.querySelectorAll('input[name=metric]')];
  const cUnitRadios = [...panelEl.querySelectorAll('[data-compare-unit] input[type=radio]')];
  const co2NoteEl = panelEl.querySelector('[data-co2-note]');
  for (const r of [...unitRadios, ...cUnitRadios]) {
    r.addEventListener('change', () => {
      state.metric = r.value;
      state.co2Error = ''; // un nouveau choix retente un chargement échoué
      panel.render();
    });
  }

  /** Intensité CO2 de la période, chargée au premier affichage en CO2 seulement. */
  async function loadCo2() {
    const { points } = state;
    if (state.co2Loading === points) return;
    state.co2Loading = points;
    let co2 = null; let intensity = null; let error = '';
    try {
      if (state.demo) intensity = demoCo2(points);
      else {
        const { debut, fin } = priceRange(points);
        const key = `optiwatt.co2|${debut}|${fin}`;
        const cached = cache.get(key);
        intensity = cached ? new Map(cached) : await co2Source.track('Intensité CO₂ (RTE)', '', (onProgress) => fetchCo2({ debut, fin, onProgress }));
        if (!cached) cache.set(key, [...intensity]);
      }
      co2 = attachCo2(points, intensity);
      if (!summarizeCo2(co2)) { co2 = null; error = 'Intensité CO₂ : aucune donnée éco2mix sur les créneaux affichés.'; }
    } catch (err) { error = err.message; }
    if (state.points !== points) return; // d'autres mesures ont été chargées entre-temps
    Object.assign(state, { co2, co2Intensity: intensity, co2Error: error, co2Loading: null });
    panel.render();
  }
  function renderCo2Note(show) {
    co2NoteEl.hidden = !show;
    if (!show) return;
    const s = summarizeCo2(state.co2);
    co2NoteEl.textContent = `Total : ${fmtCo2(s.grams)}${s.intensity == null ? '' : `, soit ${fmt(s.intensity)} g par kWh consommé en moyenne`}. ` +
      (state.demo ? 'Intensité fictive (données d’exemple).'
        : 'Énergie de chaque créneau × intensité CO₂ de la production d’électricité en France au même moment (RTE, éco2mix).') +
      (s.coverage < 0.999 ? ` Intensité disponible pour ${fmt(s.coverage * 100)} % des mesures.` : '');
  }

  // Une vue à la fois ; la consommation réunit la carte de chaleur et la comparaison, qui partagent les réglages
  const blocksBar = panelEl.querySelector('[data-blocks-bar]'); // toujours affichée : donne la largeur des graphiques
  const blocks = [...panelEl.querySelectorAll('[data-block]')];
  const viewButtons = [...panelEl.querySelectorAll('[data-view]')];
  const modeRadios = [...panelEl.querySelectorAll('input[name=conso-mode]')];
  const TITLES = { conso: 'Ma consommation', decomposition: 'Décomposer la consommation', prix: 'Coût de ma consommation', tension: 'Tension réseau', batterie: 'Simuler une batterie' };
  const chartWidth = () => blocksBar.clientWidth || 720;
  const emptyEl = panelEl.querySelector('[data-view-empty]');
  let scrolls = {}; // position de lecture de chaque onglet
  let currentView = null;
  const costRadios = [...panelEl.querySelectorAll('input[name=cost-mode]')];
  for (const r of costRadios) r.checked = r.value === store.get(COST_VIEW_KEY, 'spot');
  if (!costRadios.some((r) => r.checked)) costRadios[0].checked = true;
  const checked = (radios) => radios.find((r) => r.checked).value;
  const costBlock = () => `prix-${checked(costRadios)}`;
  function syncBlocks() {
    const shown = currentView === 'conso' ? checked(modeRadios) : currentView === 'prix' ? costBlock() : currentView;
    for (const b of blocks) b.classList.toggle('off', b.dataset.block !== shown);
    for (const el of panelEl.querySelectorAll('[data-in]')) el.classList.toggle('off', ![currentView, shown].includes(el.dataset.in));
  }
  /** Ouvre un des deux blocs du coût : 'spot' (où se saisit mon tarif) ou 'offre'. */
  function showCost(mode) {
    for (const r of costRadios) r.checked = r.value === mode;
    store.set(COST_VIEW_KEY, mode);
    syncBlocks();
    syncEmpty();
  }
  function showView(name) {
    if (name === currentView) { window.scrollTo(0, 0); return; }
    if (currentView) scrolls[currentView] = window.scrollY;
    currentView = name;
    store.set(VIEW_KEY, name);
    syncBlocks();
    for (const v of viewButtons) v.dataset.view === name ? v.setAttribute('aria-current', 'true') : v.removeAttribute('aria-current');
    panelEl.querySelector('[data-view-title]').textContent = TITLES[name];
    syncEmpty();
    if (!state.points) return;
    if (name === 'batterie') scheduleUpdate(); // le tarif a pu changer dans l'onglet « Coût de ma consommation »
    if (name === 'decomposition') decomposition.render(); // calculée seulement quand on la regarde
    window.scrollTo(0, scrolls[name] ?? 0);
  }
  /** Un onglet dont les données n'ont pas (ou pas encore) été reçues le dit au lieu de rester vide. */
  function syncEmpty() {
    const waiting = state.points && blocks.some((b) => b.dataset.block === (currentView === 'prix' ? costBlock() : currentView) && b.hidden);
    emptyEl.hidden = !waiting;
    if (!waiting) return;
    emptyEl.textContent = currentView === 'batterie' && state.priceError
      ? `La simulation a besoin des prix de gros, qui n'ont pas pu être chargés. ${state.priceError}`
      : currentView === 'tension' ? 'Chargement des signaux du réseau…' : 'Chargement des prix de marché…';
  }
  for (const v of viewButtons) v.addEventListener('click', () => showView(v.dataset.view));
  for (const r of modeRadios) r.addEventListener('change', syncBlocks);
  for (const r of costRadios) r.addEventListener('change', () => showCost(r.value));
  store.set('optiwatt.blocs2', null); // état des anciens blocs repliables
  const lastView = store.get(VIEW_KEY);
  showView(lastView in TITLES ? lastView : 'conso');
  const marketEl = panelEl.querySelector('[data-market]');
  const marketNoteEl = panelEl.querySelector('[data-market-note]');
  const profileEl = panelEl.querySelector('[data-profile]');
  const dailyEl = panelEl.querySelector('[data-daily]');
  const timelineEl = panelEl.querySelector('[data-timeline]');
  const weekWrap = panelEl.querySelector('[data-week-wrap]');
  const weekEl = panelEl.querySelector('[data-week]');
  const capturedEl = panelEl.querySelector('[data-captured]');
  const capturedUnitEl = panelEl.querySelector('[data-captured-unit]');
  const offerResultEl = panelEl.querySelector('[data-offer-result]');
  weekEl.addEventListener('change', () => renderTimeline());
  const tariffForm = mountTariffForm(panelEl.querySelector('[data-tariff]'), {
    onChange(raw) { store.set(TARIFF_KEY, editOffer(tariffRaw().offer, raw)); panel.syncTariff(); },
  });
  tariffForm.set(tariffRaw());
  /** Rappel de l'offre choisie dans `el`, avec le retour au tarif d'avant ; renvoie la fonction qui le met à jour. */
  function mountChosen(el, label, getRaw, setRaw, aboNote = ' (non compté dans les coûts ci-dessous)') {
    return () => {
      const raw = getRaw(); const { offer } = raw;
      el.hidden = !offer;
      if (!offer) return;
      const tariff = toTariff(raw);
      const line = document.createElement('p'); const name = document.createElement('strong');
      name.textContent = offerName(raw);
      line.append(`${label} : `, name, offer.abo != null ? ` · ${offer.kva} kVA, abonnement ${fmt(offer.abo, 2)} €/mois${aboNote}` : '');
      const more = document.createElement('p');
      more.textContent = offer.manual && !tariff ? 'Il reste à saisir la part fixe par kWh, TTC (champ « + €/kWh TTC »).'
        : calendarMisses(tariff, state.points) ? 'Les couleurs Tempo gardées avec cette offre ne couvrent pas toutes tes mesures : choisis-la à nouveau dans la liste pour les mettre à jour.' : '';
      const back = document.createElement('button');
      back.type = 'button'; back.className = 'ghost small';
      back.textContent = toTariff(withoutOffer(raw)) ? 'Revenir au tarif précédent' : 'Retirer cette offre';
      back.addEventListener('click', () => setRaw(withoutOffer(raw)));
      el.replaceChildren(line, ...(more.textContent ? [more] : []), back);
    };
  }
  const showChosen = (el, raw) => { el.closest('.tariff-box').scrollIntoView({ block: 'start' }); if (raw.offer) el.focus({ preventScroll: true }); };
  const chosenEl = panelEl.querySelector('[data-offer-chosen]');
  const renderChosen = mountChosen(chosenEl, 'Offre choisie', tariffRaw, setMyTariff);
  function setMyTariff(raw) {
    store.set(TARIFF_KEY, raw);
    tariffForm.set(raw);
    panel.syncTariff();
    showChosen(chosenEl, raw);
  }
  /** Heures creuses du compteur : celles de mon tarif (option ou règle « heures creuses »), sinon les plages par défaut. */
  function getMeterRanges() {
    const own = meterRanges(tariffRaw(), currentTariff(), DEFAULT_RANGES);
    return { ranges: own ?? parseRanges(DEFAULT_RANGES), own: Boolean(own) };
  }
  const offers = mountOffers(panelEl.querySelector('[data-offers]'), {
    getPoints: () => state.priced ?? state.points,
    getRanges: getMeterRanges,
    chosen: () => tariffRaw().offer?.key,
    onChoose: (o) => setMyTariff(chooseOffer(tariffRaw(), o, getMeterRanges())),
    onManual: (name, t) => setMyTariff(chooseManual(tariffRaw(), name, t, getMeterRanges())),
    kva: () => store.get(KVA_KEY, 6),
    onKva: (v) => store.set(KVA_KEY, v),
  });

  // Bloc « Face à une autre offre » : un second tarif, indépendant du mien et de celui de la batterie
  const altChosenEl = panelEl.querySelector('[data-alt-chosen]');
  const altResultEl = panelEl.querySelector('[data-alt-result]');
  let altRaw = store.get(ALT_KEY, null) ?? { kind: 'base', base: '', hp: '', hc: '', ranges: '' };
  const altForm = mountTariffForm(panelEl.querySelector('[data-alt-form]'), {
    onChange(raw) { altRaw = editOffer(altRaw.offer, raw); store.set(ALT_KEY, altRaw); renderAlt(); },
  });
  altForm.set(altRaw);
  const renderAltChosen = mountChosen(altChosenEl, 'Autre tarif', () => altRaw, setAlt, '');
  function setAlt(raw) {
    altRaw = raw;
    store.set(ALT_KEY, raw);
    altForm.set(raw);
    renderAlt();
    showChosen(altChosenEl, raw);
  }
  const altRanges = () => {
    const own = altRaw.offer && meterRanges(altRaw, toTariff(altRaw), DEFAULT_RANGES);
    return own ? { ranges: own, own: true } : getMeterRanges();
  };
  const altOffers = mountOffers(panelEl.querySelector('[data-alt-offers]'), {
    target: 'l\'autre tarif',
    getPoints: () => state.priced ?? state.points,
    getRanges: altRanges,
    chosen: () => altRaw.offer?.key,
    onChoose: (o) => setAlt(chooseOffer(altRaw, o, altRanges())),
    onManual: (name, t) => setAlt(chooseManual(altRaw, name, t, altRanges())),
    kva: () => store.get(KVA_KEY, 6),
    onKva: (v) => store.set(KVA_KEY, v),
  });
  function editMyTariff() { showView('prix'); showCost('spot'); window.scrollTo(0, 0); }
  panelEl.querySelector('[data-my-edit]').addEventListener('click', editMyTariff);
  function renderAlt() {
    const mine = currentTariff(); const other = toTariff(altRaw);
    panelEl.querySelector('[data-my-recap]').textContent = mine ? `${tariffLabel(mine).replace(/^./, (c) => c.toUpperCase())}${mine.name ? '' : ' (saisi à la main)'}.` : 'Il n\'est pas encore renseigné. Il se saisit dans le bloc « Face au prix spot ».';
    panelEl.querySelector('[data-my-edit]').textContent = mine ? 'Modifier mon tarif' : 'Renseigner mon tarif';
    renderAltChosen();
    altOffers.render();
    renderAltResult(mine, other);
  }
  function renderAltResult(mine, other) {
    const points = state.priced ?? state.points;
    const say = (text) => { const p = document.createElement('p'); p.textContent = text; altResultEl.replaceChildren(p); };
    if (!points) { altResultEl.replaceChildren(); return; }
    if (!mine || !other) { say(!mine ? 'Renseigne d\'abord ton tarif (bloc « Face au prix spot »).' : 'Choisis une offre ou saisis ses prix ci-dessus pour comparer.'); return; }
    const c = compareTariffs(points, [mine, other]);
    if (!c) { say(state.priceError || 'Un de ces tarifs suit le prix de gros : la comparaison attend ces prix.'); return; }
    const year = (v) => (v / c.days) * 365;
    const abos = [tariffRaw(), altRaw].map((r) => r.offer?.abo ?? null);
    const full = abos.every((a) => a != null);
    const cells = (f) => c.sides.map((s, i) => `<td>${f(s, i)}</td>`).join('');
    const bills = c.sides.map((s, i) => year(s.cost) + (full ? abos[i] * 12 : 0));
    const gap = bills[1] - bills[0];
    const names = [withName('Ton tarif', mine), withName('L\'autre', other)];
    altResultEl.innerHTML = `<table>
      <tr><th></th>${names.map((n) => `<th>${escapeHtml(n)}</th>`).join('')}</tr>
      <tr><td>Énergie, par an</td>${cells((s) => `${fmt(year(s.cost))} €`)}</tr>
      <tr><td>Abonnement, par an</td>${cells((s, i) => (abos[i] == null ? 'non connu' : `${fmt(abos[i] * 12)} €`))}</tr>
      <tr><td><strong>${full ? 'Facture' : 'Facture hors abonnement'}, par an</strong></td>${cells((s, i) => `<strong>${fmt(bills[i])} €</strong>`)}</tr>
      <tr><td>Prix moyen du kWh</td>${cells((s) => euroKWh(s.avg))}</tr>
      ${c.sides.every((s) => s.fixed != null) ? `<tr><td>dont coût de marché</td>${cells((s) => euroKWh(s.avg - s.fixed))}</tr>
      <tr><td>dont coût fixe ajouté</td>${cells((s) => euroKWh(s.fixed))}</tr>` : ''}
    </table><p></p><p></p>`;
    const [lead, note] = altResultEl.querySelectorAll('p');
    const strong = document.createElement('strong');
    strong.textContent = Math.abs(gap) < 0.5 ? 'Les deux reviennent au même.' : `${names[1]} te coûterait ${fmt(Math.abs(gap))} € de ${gap < 0 ? 'moins' : 'plus'} par an${full ? '' : ', hors abonnement'}.`;
    lead.append(strong);
    note.textContent = `${fmt((c.kwh / c.days) * 365)} kWh par an, sans changer tes habitudes${c.days < 360 ? `. Calcul sur ${fmt(c.days)} jours, étendu à une année : la saison chargée le fausse` : ''}. Le coût fixe ajouté est ce que le tarif prend en plus du prix de gros, TVA comprise : réseau, taxes et marge.${full ? '' : ' Les abonnements sont connus seulement pour les offres de la liste : ajoute la différence toi-même.'}`;
  }

  // ---------- Tension réseau (Ecowatt archivé + déséquilibre et prix des écarts via ENTSO-E + conso nationale éco2mix) ----------
  const tensionEl = panelEl.querySelector('[data-tension]');
  const tensionNoteEl = panelEl.querySelector('[data-tension-note]');
  const tensionKpisEl = panelEl.querySelector('[data-tension-kpis]');
  const peakKpisEl = panelEl.querySelector('[data-peak-kpis]');
  const peakDaysEl = panelEl.querySelector('[data-peak-days]');
  const tensionChartEls = [...panelEl.querySelectorAll('[data-tension-chart]')];
  const tensionTableEl = panelEl.querySelector('[data-tension-table]');
  const tensionWeekWrap = panelEl.querySelector('[data-tension-week-wrap]');
  const tensionWeekEl = panelEl.querySelector('[data-tension-week]');
  const thresholdEl = panelEl.querySelector('[data-threshold]');
  const thresholdValueEl = panelEl.querySelector('[data-threshold-value]');
  const threshold = () => Number(thresholdEl.value);
  const showThreshold = () => {
    const text = `${fmt(threshold())} MW`;
    thresholdValueEl.textContent = text;
    thresholdEl.setAttribute('aria-valuetext', text);
  };
  /** Place le curseur ; la borne haute suit les données, sans jamais couper un seuil déjà choisi. */
  function setThreshold(value) {
    const v = Number(value);
    const mw = Number.isFinite(v) && v >= 0 ? v : DEFAULT_THRESHOLD;
    thresholdEl.max = Math.max(thresholdMax(state.tension ?? []), Math.ceil(mw / 50) * 50);
    thresholdEl.value = mw;
    showThreshold();
  }
  setThreshold(store.get(THRESHOLD_KEY, DEFAULT_THRESHOLD));
  let thresholdFrame = 0;
  thresholdEl.addEventListener('input', () => { // pendant le glissement : une fois par image
    showThreshold();
    cancelAnimationFrame(thresholdFrame);
    thresholdFrame = requestAnimationFrame(() => { if (state.tension) renderTension(chartWidth(), { sliding: true }); });
  });
  thresholdEl.addEventListener('change', () => {
    cancelAnimationFrame(thresholdFrame);
    store.set(THRESHOLD_KEY, threshold());
    panel.syncThreshold(threshold());
  });
  tensionWeekEl.addEventListener('change', () => renderTension(chartWidth()));
  const tensionSortEl = panelEl.querySelector('[data-tension-sort]');
  tensionSortEl.value = store.get(TENSION_SORT_KEY, 'conso');
  if (!tensionSortEl.value) tensionSortEl.value = 'conso';
  tensionSortEl.addEventListener('change', () => {
    store.set(TENSION_SORT_KEY, tensionSortEl.value);
    if (state.tension) renderTension(chartWidth());
  });

  async function loadTension() {
    const id = ++state.tensionLoadId;
    const { signal } = stopLoading;
    const points = state.points;
    const errors = [];
    let data;
    if (state.demo) {
      data = demoTension(points);
      data.load = demoLoads(data.imb); // seuls les horodatages servent
    }
    else {
      const { debut, fin } = priceRange(points);
      const key = `optiwatt.tension3|${debut}|${fin}`; // v3 : avec la consommation nationale
      const cached = cache.get(key);
      if (cached) data = { hours: new Map(cached.h), days: new Set(cached.d), imb: new Map(cached.i), isp: new Map(cached.p), step: cached.s, load: new Map(cached.l) };
      else {
        const [eco, imb, load] = await Promise.allSettled([
          sources.track('Ecowatt', 'mois', (onProgress) => fetchEcowatt(monthsBetween(debut, fin), { onProgress })),
          sources.track('Déséquilibre', 'mois', (onProgress) => fetchImbalance({ baseUrl: relayUrl(), debut, fin, onProgress, signal })),
          sources.track('Conso France', '', (onProgress) => fetchNationalLoad({ debut, fin, onProgress })),
        ]);
        for (const r of [eco, imb, load]) if (r.status === 'rejected') errors.push(r.reason.message);
        data = { hours: eco.value?.hours ?? new Map(), days: eco.value?.days ?? new Set(), imb: imb.value?.imb ?? new Map(), isp: imb.value?.isp ?? new Map(), step: imb.value?.step ?? 15, load: load.value ?? new Map() };
        if (!errors.length) cache.set(key, { h: [...data.hours], d: [...data.days], i: [...data.imb], p: [...data.isp], s: data.step, l: [...data.load] });
      }
    }
    if (id !== state.tensionLoadId) return;
    state.tension = attachTension(points, data);
    state.tensionError = errors.join(' ');
    setThreshold(threshold());
    panel.render();
  }

  /** `sliding` : le curseur de seuil bouge, l'heure du pic (qui n'en dépend pas) n'est pas recalculée. */
  function renderTension(width, { sliding = false } = {}) {
    if (!state.tension) { tensionEl.hidden = true; return; }
    tensionEl.hidden = false;
    const thr = threshold();
    const pts = state.priced ? state.tension.map((pt, i) => ({ ...pt, p: state.priced[i]?.p ?? null })) : state.tension;
    const s = summarizeTension(pts, thr);
    const notes = [];
    if (state.demo) notes.push('Signaux fictifs (données d’exemple) : Ecowatt « archivé » sur les 60 derniers jours.');
    else {
      notes.push(s.ecoDays
        ? `Ecowatt archivé sur ${s.ecoDays} jour${s.ecoDays > 1 ? 's' : ''} de la période : RTE ne publie pas l'historique, l'archive commence à sa mise en service.`
        : 'Aucun jour de la période dans l’archive Ecowatt : RTE ne publie pas l’historique, l’archive commence à sa mise en service.');
      if (s.imbCoverage < 0.999) notes.push(`Déséquilibre disponible pour ${fmt(s.imbCoverage * 100)} % des mesures.`);
    }
    if (state.tensionError) notes.push(state.tensionError);
    tensionNoteEl.textContent = notes.join(' ');
    tensionNoteEl.dataset.kind = state.tensionError ? 'error' : '';
    renderTiles(tensionKpisEl, [
      ['Conso en Ecowatt orange / rouge', s.ecoShare == null ? '—' : `${fmt(s.ecoKWh, 1)} kWh`,
        s.ecoShare == null ? 'aucun jour archivé sur la période' : `${fmt(s.ecoShare * 100, 1)} % · sur les ${s.ecoDays} j archivés`],
      ['Conso en déficit marqué', s.imbCoverage ? `${fmt(s.deficitKWh, 1)} kWh` : '—',
        s.imbCoverage ? `${fmt(s.deficitShare * 100, 1)} % · déficit > ${fmt(thr)} MW` : 'déséquilibre indisponible'],
      ['Heures de tension', `${fmt(s.tensionHours, s.tensionHours < 10 ? 1 : 0)} h`, 'Ecowatt orange / rouge ou déficit marqué'],
      ['Coût spot de ces heures', s.tensionCostShare == null ? '—' : `${fmt(s.tensionCost, 2)} €`,
        s.tensionCostShare == null ? 'prix de gros indisponibles' : `${fmt(s.tensionCostShare * 100)} % de la valorisation`],
    ]);
    if (!sliding) renderPeaks(comparePeaks(state.tension), width);
    const windows = weekWindows(pts);
    const long = windows.length > 1;
    tensionWeekWrap.hidden = !long;
    if (long && tensionWeekEl.options.length !== windows.length) {
      tensionWeekEl.replaceChildren(...windows.map((w, i) => new Option(w.label, String(i))));
    }
    const shown = long ? pointsIn(pts, windows[+tensionWeekEl.value || 0]) : pts;
    const charts = tensionChart(shown, { width, threshold: thr, state: (pt) => tensionState(pt, thr) });
    for (const el of tensionChartEls) el.replaceChildren(charts[el.dataset.tensionChart]);
    renderTensionTable(topTension(pts, thr, 8, tensionSortEl.value), thr);
  }

  /** Heure de son pic face à celle du pic national : journée moyenne de la période, puis chaque jour. */
  function renderPeaks(c, width) {
    const hm = (min) => `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
    const slot = ({ min }) => `${hm(min)}–${hm(min + c.width)}`;
    const plural = (n) => `${n} jour${n > 1 ? 's' : ''}`;
    renderTiles(peakKpisEl, c ? [
      ['Ton pic', slot(c.mine), `${fmt(c.mine.value / 1000, 1)} kW en moyenne sur ce créneau`],
      ['Pic national', slot(c.national), `${fmt(c.national.value / 1000, 1)} GW en moyenne sur ce créneau`],
      ['Ton pic par rapport au pic national', c.gap ? `${fmtDuration(Math.abs(c.gap))} ${c.gap > 0 ? 'après' : 'avant'}` : 'Même créneau',
        c.days ? `pics du jour à ${fmtDuration(CLOSE_MIN)} près : ${plural(c.closeDays)} sur ${c.days}` : 'aucune journée complète à comparer'],
    ] : [['Ton pic par rapport au pic national', '—', 'consommation nationale indisponible ou courbe trop peu détaillée']]);
    peakDaysEl.hidden = !(c?.days > 1); // un seul jour : les tuiles suffisent
    if (!peakDaysEl.hidden) peakDaysEl.querySelector('.chart').replaceChildren(peakDaysChart(c.daily, { width, slot: c.width }));
  }

  function renderTensionTable(rows, thr) {
    if (!rows.length) {
      tensionTableEl.innerHTML = '<p class="market-note">Aucune demi-heure en tension sur la période avec ce seuil.</p>';
      return;
    }
    const step = stepMinutes(state.points);
    const table = document.createElement('table');
    table.innerHTML = '<thead><tr><th>Créneau</th><th>Signal RTE</th><th class="num">Déséquilibre</th><th class="num">Ta conso</th><th class="num">Prix spot</th><th class="num">Prix des écarts</th></tr></thead><tbody></tbody>';
    const body = table.querySelector('tbody');
    for (const pt of rows) {
      const s = new Date(pt.t.getTime() - step * 60_000);
      const day = `${['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'][s.getUTCDay()]} ${String(s.getUTCDate()).padStart(2, '0')}/${String(s.getUTCMonth() + 1).padStart(2, '0')}`;
      const hm = (d) => `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
      const deficit = pt.imb != null && pt.imb < -thr;
      const eco = pt.eco != null && pt.eco >= 2;
      const tr = document.createElement('tr');
      const cells = [
        `${day} · ${hm(s)}–${hm(pt.t)}`,
        [eco ? `Ecowatt ${ECO_LABELS[pt.eco]}` : '', deficit ? 'déficit' : ''].filter(Boolean).join(' + '),
        pt.imb == null ? '—' : `${fmt(pt.imb)} MW`,
        `${fmt((pt.v * step) / 60 / 1000, 2)} kWh`,
        pt.p == null ? '—' : `${fmt(pt.p)} €/MWh`,
        pt.isp == null ? '—' : `${fmt(pt.isp)} €/MWh`,
      ];
      cells.forEach((text, i) => {
        const td = document.createElement('td');
        if (i >= 2) td.className = 'num';
        if (i === 1) {
          const dot = document.createElement('span');
          dot.className = 'dot';
          dot.style.background = eco ? ECO_COLORS[pt.eco] : '#f59e0b';
          td.append(dot);
        }
        td.append(text.charAt(0).toUpperCase() + text.slice(1));
        tr.append(td);
      });
      body.append(tr);
    }
    tensionTableEl.replaceChildren(table);
  }

  // ---------- Simulateur de batterie ----------
  const batteryEl = panelEl.querySelector('[data-battery]');
  const bForm = panelEl.querySelector('[data-battery-form]');
  const bStatus = panelEl.querySelector('[data-battery-status]');
  const bResult = panelEl.querySelector('[data-battery-result]');
  const bWeekEl = panelEl.querySelector('[data-bweek]');
  const bWeekWrap = panelEl.querySelector('[data-bweek-wrap]');
  const sweepBtn = panelEl.querySelector('[data-battery-sweep]');
  const bViewEl = panelEl.querySelector('[data-bview]');
  const bViewWrap = panelEl.querySelector('[data-bview-wrap]');
  bViewEl.addEventListener('change', () => { clearSweep(); renderBattery(chartWidth()); });
  /** Résultat affiché en détail : stratégie optimisée sur le tarif choisi ou sur le prix spot. */
  const shownLife = () => (bViewEl.value === 'tariff' && state.battery?.tariffLife ? state.battery.tariffLife : state.battery?.life);

  // Tarif de la simulation, fixé avant tout le reste : l'actuel, un autre à tester, ou le mode conseil
  const bModes = [...panelEl.querySelectorAll('input[name=bmode]')];
  const bCurrentEl = panelEl.querySelector('[data-bcurrent]');
  const bEditBtn = panelEl.querySelector('[data-bcurrent-edit]');
  const bCopyBtn = panelEl.querySelector('[data-bcopy]');
  const bRunBtn = bForm.querySelector('[data-battery-run]');
  const bTestEl = panelEl.querySelector('[data-btariff-form]');
  let testRaw = store.get(TEST_KEY, null) ?? { mode: 'current' };
  const testForm = mountTariffForm(bTestEl, {
    onChange(raw) { saveTest(editOffer(testRaw.offer, raw)); renderBatteryTariff(); scheduleUpdate(); },
  });
  function saveTest(patch) { testRaw = { ...testRaw, ...patch }; store.set(TEST_KEY, testRaw); }
  /** Copie de mon tarif, comme point de départ du tarif à tester ; en option base, le prix sert aussi d'heures pleines. */
  const fromCurrent = () => { const r = tariffRaw(); return { ...r, hp: r.hp || r.base, offer: r.offer ? { ...r.offer, before: undefined } : null }; };
  if (testRaw.kind) testForm.set(testRaw);

  // Offre testée avec la batterie : indépendante de celle de « Mon tarif »
  const testChosenEl = panelEl.querySelector('[data-boffer-chosen]');
  const testOffersEl = panelEl.querySelector('[data-boffers]');
  const renderTestChosen = mountChosen(testChosenEl, 'Offre testée', () => testRaw, setTestTariff);
  function setTestTariff(raw) {
    saveTest({ ...raw, mode: 'other', rules: raw.rules, offer: raw.offer ?? null });
    testForm.set(testRaw);
    setMode('other');
    showChosen(testChosenEl, testRaw);
  }
  const testRanges = () => {
    const own = testRaw.offer && meterRanges(testRaw, toTariff(testRaw), DEFAULT_RANGES);
    return own ? { ranges: own, own: true } : getMeterRanges();
  };
  const testOffers = mountOffers(testOffersEl, {
    target: 'le tarif testé',
    getPoints: () => state.priced ?? state.points,
    getRanges: testRanges,
    chosen: () => testRaw.offer?.key,
    onChoose: (o) => setTestTariff(chooseOffer(testRaw, o, testRanges())),
    onManual: (name, t) => setTestTariff(chooseManual(testRaw, name, t, testRanges())),
    kva: () => store.get(KVA_KEY, 6),
    onKva: (v) => store.set(KVA_KEY, v),
  });
  function renderTestOffers() {
    renderTestChosen();
    if (testRaw.mode !== 'other') testChosenEl.hidden = true;
    testOffersEl.hidden = testRaw.mode !== 'other';
    if (testRaw.mode === 'other') testOffers.render();
  }

  const MODE_NOTES = {
    other: 'Un tarif à essayer, sans toucher à « Mon tarif » : choisis une offre du marché, ou change l\'option, les prix ou les plages.',
    advice: 'Une batterie se charge en heures creuses et sert en heures pleines : elle ne rapporte que si l\'écart de prix est assez grand. Indique le prix des heures pleines et les plages d\'heures creuses d\'une offre : l\'application donne le prix des heures creuses à ne pas dépasser, d\'abord pour que la batterie rapporte, puis pour qu\'elle soit remboursée. Ce sont des seuils pour trier les offres, pas une offre existante.',
    ideal: 'Quelle forme de tarif rembourse la batterie en s\'écartant le moins possible des prix du marché ? L\'application compare plusieurs plages, saisons et règles liées au prix spot, à facture inchangée sans batterie. Il lui faut ton tarif actuel et le prix de la batterie. Compte 10 à 30 secondes pour un an de données.',
  };
  function renderBatteryTariff() {
    const { mode } = testRaw;
    const t = currentTariff();
    for (const r of bModes) r.checked = r.value === mode;
    panelEl.querySelector('[data-bmode-note]').textContent = mode !== 'current' ? `${mode === 'ideal' && t?.name ? `Tarif actuel : « ${t.name} ». ` : ''}${MODE_NOTES[mode]}`
      : t ? `${tariffLabel(t).replace(/^./, (c) => c.toUpperCase())}.${t.kind === 'base' ? ' Le prix est le même à toute heure : une batterie ne peut rien y gagner, sauf en revendant au réseau. Essaie un autre tarif, ou « Écart à viser ».' : ''}`
        : 'Ton tarif n\'est pas encore renseigné : la simulation se fera au prix spot seulement.';
    bCurrentEl.hidden = mode !== 'current';
    bCurrentEl.replaceChildren(...(t?.kind === 'hchp' ? [rangesStrip(t.ranges)] : t?.kind === 'rules' ? [tariffDetail(t)] : []));
    bTestEl.hidden = mode === 'current' || mode === 'ideal';
    testForm.show(mode === 'advice' ? ['hp', 'ranges'] : null);
    bEditBtn.hidden = mode !== 'current' && !(mode === 'ideal' && !t);
    bEditBtn.textContent = t ? 'Modifier mon tarif' : 'Renseigner mon tarif';
    renderTestOffers();
    bCopyBtn.hidden = mode === 'current' || mode === 'ideal' || !t;
    bRunBtn.textContent = { advice: 'Chercher l\'écart à viser', ideal: 'Chercher le tarif idéal' }[mode] ?? 'Lancer la simulation';
    bResult.hidden = mode === 'advice' || mode === 'ideal' || !state.battery;
    idealEl.hidden = mode !== 'ideal' || !state.ideal;
    adviceEl.hidden = mode !== 'advice' || !state.advice;
  }
  function setMode(mode) {
    if (mode !== 'current' && mode !== 'ideal' && !testRaw.kind) { saveTest(fromCurrent()); testForm.set(testRaw); }
    if (mode === 'advice' && !testRaw.hp && testRaw.base) { saveTest({ hp: testRaw.base }); testForm.set(testRaw); }
    saveTest({ mode });
    bStatus.textContent = '';
    renderBatteryTariff();
    scheduleUpdate();
  }
  /** Reprend un tarif trouvé comme tarif à tester. */
  function testTariff(t) { saveTest({ kind: 'rules', rules: t, offer: null }); testForm.set(testRaw); setMode('other'); }
  for (const r of bModes) r.addEventListener('change', () => setMode(r.value));
  bEditBtn.addEventListener('click', editMyTariff);
  bCopyBtn.addEventListener('click', () => { saveTest(fromCurrent()); testForm.set(testRaw); renderBatteryTariff(); scheduleUpdate(); });
  const adviceEl = panelEl.querySelector('[data-battery-advice]');
  const idealEl = panelEl.querySelector('[data-battery-ideal]');
  renderBatteryTariff();
  const saved = store.get(BATTERY_KEY, {});
  for (const [k, v] of Object.entries(saved)) {
    const el = bForm.elements[k];
    if (!el || k === 'from' || k === 'to') continue;
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
  }
  if (saved.allowExport && !saved.exportMode) bForm.elements.exportMode.value = 'slot'; // ancienne case « Réinjecter au réseau »
  const EXPORT_NOTES = {
    none: 'La batterie ne couvre que ta consommation, rien n\'est revendu. C\'est le cas le plus courant sans panneaux solaires.',
    fixed: 'Chaque kWh revendu est payé ce prix. Au départ : 0,011 €/kWh, le tarif d\'obligation d\'achat du surplus solaire (HT, demandes depuis le 5 juin 2026).',
    spot: 'Chaque kWh revendu est payé au prix de gros du créneau, moins ce que garde l\'acheteur. La commission de départ est un ordre de grandeur, à remplacer par celle de ton contrat.',
    slot: 'Chaque kWh revendu est payé autant qu\'il coûte à l\'achat au même moment. C\'est très optimiste : aucun contrat courant ne le propose, à prendre comme un maximum.',
  };
  function renderExport() {
    const mode = bForm.elements.exportMode.value;
    for (const el of bForm.querySelectorAll('[data-export]')) el.hidden = el.dataset.export !== mode;
    panelEl.querySelector('[data-export-note]').textContent = EXPORT_NOTES[mode]
      + (mode === 'none' ? '' : ' Attention : ici, l\'énergie de la batterie vient du réseau, et l\'obligation d\'achat la refuse. Vérifie que ton contrat accepte de la racheter.');
  }
  renderExport();
  /** Valorisation du surplus en quelques mots. */
  const exportLabel = (p) => ({ none: 'sans réinjection', fixed: `surplus revendu ${euroKWh(p.exportPrice)}/kWh`,
    spot: `surplus revendu au prix spot moins ${euroKWh(p.exportFee)}/kWh`, slot: 'surplus revendu au prix d\'achat du créneau' })[p.exportMode];
  bForm.addEventListener('input', (e) => {
    if (e.target.name === 'from' || e.target.name === 'to') renderCoverage();
    if (e.target.name === 'batteryPrice') applyBatteryPrice();
    if (e.target.name === 'exportMode') renderExport();
    scheduleUpdate();
  });
  bWeekEl.addEventListener('change', () => renderBatteryWeek(chartWidth()));

  function batteryParams() {
    const f = bForm.elements;
    const pct = (el, d) => (numIn(el) ?? d) / 100;
    const { cap } = getOptions();
    const price = numIn(f.batteryPrice);
    const exportMode = f.exportMode.value;
    const params = {
      capacityKWh: numIn(f.capacityKWh) ?? 5, powerKW: numIn(f.powerKW) ?? 2.5, roundTrip: pct(f.roundTrip, 92),
      warrantyYears: numIn(f.warrantyYears) ?? 10, warrantyCycles: numIn(f.warrantyCycles) ?? 0,
      capacityRetention: pct(f.capacityRetention, 100), efficiencyRetention: pct(f.efficiencyRetention, 100),
      socMin: pct(f.socMin, 10), socMax: pct(f.socMax, 100), socInit: pct(f.socInit, 10),
      gridFeeEurPerKWh: numIn(f.gridFeeEurPerKWh) ?? 0, batteryPrice: price > 0 ? price : null,
      exportMode, // les champs masqués restent à 0, pour ne pas relancer le calcul
      exportPrice: exportMode === 'fixed' ? numIn(f.exportPrice) ?? 0 : 0, exportFee: exportMode === 'spot' ? numIn(f.exportFee) ?? 0 : 0,
      maxImportKW: cap > 0 ? cap / 1000 : 0,
    };
    store.set(BATTERY_KEY, Object.fromEntries([...bForm.elements].filter((el) => el.name).map((el) => [el.name, el.type === 'checkbox' ? el.checked : el.value])));
    return params;
  }
  const selectedPoints = () => pointsBetween(state.priced ?? [], bForm.elements.from.value, bForm.elements.to.value).filter((x) => x.p != null);

  function renderCoverage() {
    const c = periodCoverage(selectedPoints());
    const monthsEl = panelEl.querySelector('[data-months]');
    const textEl = panelEl.querySelector('[data-coverage-text]');
    const noteEl = panelEl.querySelector('[data-coverage-note]');
    if (!c) { monthsEl.replaceChildren(); textEl.textContent = 'Aucune donnée valorisée sur cette période.'; noteEl.textContent = ''; return; }
    monthsEl.replaceChildren(...c.months.map((m) => {
      const d = document.createElement('div');
      d.className = m.days >= 20 ? 'on' : m.days > 0 ? 'part' : '';
      d.innerHTML = '<i></i>'; d.append(m.label);
      d.title = `${m.label} : ${m.days} jour${m.days > 1 ? 's' : ''}`;
      return d;
    }));
    const covered = c.months.filter((m) => m.days > 0).map((m) => m.label).join(', ');
    textEl.textContent = `${c.days} jour${c.days > 1 ? 's' : ''}, soit ${fmt(c.share * 100)} % d'une année (${covered})`;
    noteEl.className = c.fullYear ? 'note-box ok' : 'note-box';
    noteEl.innerHTML = c.fullYear
      ? '<strong>Une année complète</strong> : l\'économie annuelle repose sur 12 mois réels de consommation et de prix.'
      : '<strong>Ce que veut dire « sur une année ».</strong> Une année simulée, c\'est la consommation et les prix réels de 12 mois consécutifs. Ici, la période est plus courte : l\'économie annuelle et la durée de vie sont <strong>extrapolées</strong> en supposant que toute l\'année ressemble à cette période, ce qui peut être très différent selon les saisons. Pour une vraie année, chargez 12 mois de consommation, par exemple avec un fichier Enedis (<strong>Changer les données</strong>, en haut de la page) : les prix de la même période se chargent automatiquement.';
  }

  function resetBattery() {
    clearIdealPrice();
    state.battery = null;
    clearRuns();
    delete bForm.dataset.coverageFor; // couverture recalculée quand les prix arrivent
    bResult.hidden = true;
    setBStatus('');
    bWeekEl.replaceChildren();
    clearSweep();
    const pts = state.points ?? [];
    if (!pts.length) return;
    const first = isoDay(new Date(pts[0].t.getTime() - 60_000));
    const last = isoDay(new Date(pts.at(-1).t.getTime() - 60_000));
    for (const name of ['from', 'to']) { const el = bForm.elements[name]; el.min = first; el.max = last; }
    bForm.elements.from.value = first; bForm.elements.to.value = last;
  }

  // ---------- Lancement et mise à jour ----------
  // Après un premier calcul, tout changement de réglage relance le calcul de lui-même s'il est assez rapide sur cet
  // appareil (durée estimée d'après le dernier calcul) ; sinon une barre propose de le lancer ou d'attendre.
  const AUTO_MS = 2000;
  const updateBar = panelEl.querySelector('[data-battery-update]');
  const speed = {}; // durée mesurée (ms) par unité de travail, pour chaque calcul : tariff, spot, advice, ideal
  const runKeys = {}; // réglages du dernier résultat affiché : { sim, advice, ideal }
  let laterKey = null; // réglages pour lesquels l'utilisateur a choisi « Plus tard »
  let running = false; let updateTimer = 0;
  function clearRuns() {
    delete runKeys.sim; delete runKeys.advice; delete runKeys.ideal;
    laterKey = null;
    state.advice = null; state.ideal = null;
    idealEl.hidden = true;
    updateBar.hidden = true;
    adviceEl.hidden = true;
  }
  const defaultSweepNote = panelEl.querySelector('[data-sweep-note]').textContent;
  function clearSweep() {
    panelEl.querySelector('[data-battery-sweep-chart]').replaceChildren();
    panelEl.querySelector('[data-sweep-note]').textContent = defaultSweepNote;
  }

  /** Tout ce dont dépend le calcul demandé, ou { error } si un réglage manque. */
  function batteryRequest() {
    const f = bForm.elements;
    const params = batteryParams();
    const { mode } = testRaw;
    const advice = mode === 'advice';
    const period = [f.from.value, f.to.value];
    const { batteryPrice, ...physical } = params; // le prix de la batterie ne change pas la simulation
    const base = JSON.stringify([physical, period]);
    let tariff = null; let error = '';
    if (mode === 'current') tariff = currentTariff();
    else if (mode === 'ideal') {
      tariff = currentTariff();
      if (!tariff) error = 'Renseigne d\'abord ton tarif actuel (onglet « Coût de ma consommation ») : le tarif idéal garde la même facture sans batterie.';
      else if (!batteryPrice) error = 'Indique le prix de la batterie installée : le tarif idéal est celui qui la rembourse.';
    } else if (advice) {
      tariff = toTariff({ ...testRaw, kind: 'hchp', hc: testRaw.hp });
      if (!tariff) error = 'Indique le prix des heures pleines et les plages d\'heures creuses.';
    } else {
      tariff = toTariff(testRaw);
      if (!tariff) error = 'Complète le tarif à tester : il manque un prix ou une plage.';
    }
    if (!(params.capacityKWh > 0 && params.powerKW > 0 && params.roundTrip > 0 && params.roundTrip <= 1)) error = 'Vérifie la capacité, la puissance et le rendement de la batterie.';
    else if (!(params.warrantyYears >= 1 && params.warrantyYears <= 30)) error = 'La durée de garantie doit être comprise entre 1 et 30 ans.';
    else if (!(params.socMin >= 0 && params.socMax <= 1 && params.socMax > params.socMin)) error = 'La charge maxi doit dépasser la charge mini.';
    else if (params.exportPrice < 0 || params.exportFee < 0) error = 'Le prix de revente et la commission ne peuvent pas être négatifs.';
    const keys = { spot: base, tariff: tariff && JSON.stringify([base, tariff]), advice: JSON.stringify([base, tariff, batteryPrice]) };
    const kind = advice || mode === 'ideal' ? mode : 'sim';
    return { mode, kind, params, tariff, error, keys, key: kind !== 'sim' ? keys.advice : JSON.stringify([keys.spot, keys.tariff, mode]) };
  }
  /** Calculs à refaire pour cette demande : ceux dont les réglages n'ont pas changé sont repris. */
  const todo = (req) => (req.kind !== 'sim' ? [req.kind]
    : ['tariff', 'spot'].filter((k) => req.keys[k] && !(state.battery && state.battery.keys[k] === req.keys[k])));
  /** Durée attendue de la demande (ms), Infinity si rien ne permet de l'estimer. */
  function expectedMs(points, req) {
    const units = workUnits(points, req);
    if (req.kind === 'ideal') return (speed.ideal ?? Infinity) * units;
    if (req.kind !== 'advice') return todo(req).reduce((sum, k) => sum + (speed[k] ?? Infinity) * units, 0);
    if (!req.params.batteryPrice) return 0; // seul le premier seuil est donné, sans simulation
    return (speed.advice ?? (speed.tariff ?? Infinity) * 8) * units; // sinon environ 8 simulations sur la garantie
  }
  const workUnits = (points, { params }) => points.length * params.capacityKWh * (1 + params.powerKW) * params.warrantyYears;

  function scheduleUpdate() { clearTimeout(updateTimer); updateTimer = setTimeout(checkUpdate, 500); }
  function checkUpdate() {
    renderUsed();
    if (running) return; // revérifié à la fin du calcul
    const req = batteryRequest();
    const shown = runKeys[req.kind];
    updateBar.hidden = true;
    if (!shown || !state.priced || currentView !== 'batterie') return;
    if (shown === req.key) { if (bStatus.dataset.kind === 'error') setBStatus(''); return; }
    if (req.error) { setBStatus(req.error, 'error'); return; }
    const points = selectedPoints();
    const ms = expectedMs(points, req);
    if (ms <= AUTO_MS) { runBattery(); return; }
    if (laterKey === req.key) return;
    const wait = Number.isFinite(ms) ? ` (environ ${fmt(Math.max(1, ms / 1000))} s)` : '';
    updateBar.querySelector('span').textContent = `Les réglages ont changé. Relancer le calcul${wait} ?`;
    updateBar.hidden = false;
  }
  updateBar.querySelector('[data-update-now]').addEventListener('click', () => runBattery());
  updateBar.querySelector('[data-update-later]').addEventListener('click', () => { laterKey = batteryRequest().key; updateBar.hidden = true; renderUsed(); });
  function setBStatus(text, kind = '') { bStatus.textContent = text; bStatus.dataset.kind = kind; }

  /** Le prix de la batterie ne change que le temps de retour : pas de nouveau calcul. */
  function applyBatteryPrice() {
    if (!state.battery) return;
    const { batteryPrice } = batteryParams();
    state.battery.params.batteryPrice = batteryPrice;
    for (const l of [state.battery.life, state.battery.tariffLife]) if (l) l.payback = paybackYears(l.byYear, batteryPrice);
    renderBattery(chartWidth());
  }

  async function runBattery() {
    if (running) return;
    clearTimeout(updateTimer);
    updateBar.hidden = true;
    const req = batteryRequest();
    if (req.error) { setBStatus(req.error, 'error'); return; }
    const points = selectedPoints();
    if (points.length < 48) { setBStatus('Choisis au moins un jour avec des prix de marché.', 'error'); return; }
    const source = state.points;
    const { params, tariff, mode } = req;
    running = true;
    bRunBtn.disabled = true;
    setBStatus('Calcul en cours…');
    try {
      const pts = attachTariff(points, tariff).map(({ t, v, p, l, pl, tp }) => ({ t, v, p, l, pl, tp }));
      const jobsTodo = todo(req);
      const results = {};
      for (const [k, name] of jobsTodo.entries()) {
        const started = performance.now();
        results[name] = await runInWorker({
          kind: { advice: 'advice', ideal: 'payback' }[name] ?? 'run', points: pts, tariff,
          params: name === 'spot' ? params : { ...params, pricing: 'tariff' },
        }, (p) => { if (state.points === source) setBStatus(`Calcul en cours… ${fmt(((k + p) / jobsTodo.length) * 100)} %`); });
        if (name !== 'advice' || params.batteryPrice) speed[name] = (performance.now() - started) / workUnits(points, req);
      }
      if (state.points !== source) return; // d'autres mesures ont été chargées entre-temps
      runKeys[req.kind] = req.key;
      const days = periodCoverage(points).days;
      if (req.kind === 'advice') {
        state.advice = { ...results.advice, params, days, points: pts };
        renderAdvice();
        setBStatus(`Recherche terminée sur ${days} jours.`);
      } else if (req.kind === 'ideal') {
        state.ideal = results.ideal;
        renderPayback(idealEl, state.ideal, { days, usual: exportLabel(params) }, async (t) => {
          if (running) return;
          testTariff(t);
          bViewEl.value = 'tariff';
          await runBattery();
          bResult.scrollIntoView({ block: 'start' });
        });
        setBStatus(`Recherche terminée sur ${days} jours.`);
      } else {
        const life = results.spot ?? state.battery.life;
        const tariffLife = tariff ? results.tariff ?? state.battery.tariffLife : null;
        for (const l of [life, tariffLife]) if (l) l.payback = paybackYears(l.byYear, params.batteryPrice);
        const tariffName = withName(mode === 'other' ? 'tarif testé' : 'ton tarif', tariff);
        const samePeriod = state.battery?.points.length === pts.length && +state.battery.points[0].t === +pts[0].t;
        state.battery = { life, tariffLife, tariff, tariffName, mode, params, points: pts, keys: req.keys };
        setBStatus(`Simulation terminée sur ${days} jours${tariff ? `, au ${withName(mode === 'other' ? 'tarif testé' : 'tarif actuel', tariff)} et au prix spot` : ', au prix spot'}.`);
        if (!samePeriod) bWeekEl.replaceChildren();
        clearSweep();
        renderBattery(chartWidth());
      }
    } catch (err) {
      if (state.points === source) setBStatus(`Erreur de calcul : ${err.message}`, 'error');
    } finally {
      running = false;
      bRunBtn.disabled = false;
      renderBatteryTariff();
      if (state.points === source && runKeys[req.kind] === req.key) checkUpdate(); // réglages changés pendant le calcul
    }
  }
  bForm.addEventListener('submit', (e) => { e.preventDefault(); runBattery(); });

  sweepBtn.addEventListener('click', async () => {
    if (!state.battery) return;
    const { points } = state.battery;
    const params = { ...state.battery.params, pricing: shownLife().first.params.pricing };
    const note = panelEl.querySelector('[data-sweep-note]');
    sweepBtn.disabled = true;
    try {
      const sweep = await runInWorker({ kind: 'sweep', points, params, capacities: [2, 4, 6, 8, 10, 12, 15], powerRatio: params.powerKW / params.capacityKWh },
        (p) => { note.textContent = `Calcul en cours… ${fmt(p * 100)} %`; });
      note.textContent = `Économie la 1re année selon la capacité (puissance = ${fmt(params.powerKW / params.capacityKWh, 2)} × capacité), ${params.pricing === 'tariff' ? 'au tarif simulé' : 'au prix spot'}. Pointillés : capacité simulée.`;
      panelEl.querySelector('[data-battery-sweep-chart]').replaceChildren(sweepChart(sweep, { width: pairWidth(chartWidth()), current: params.capacityKWh }));
    } catch (err) { note.textContent = `Erreur de calcul : ${err.message}`; } finally { sweepBtn.disabled = false; }
  });

  function renderBatteryWeek(width) {
    const detail = shownLife()?.first.detail;
    if (!detail) return;
    const windows = weekWindows(detail);
    const long = windows.length > 1;
    bWeekWrap.hidden = !long;
    if (long && bWeekEl.options.length !== windows.length) bWeekEl.replaceChildren(...windows.map((w, i) => new Option(w.label, String(i))));
    const shown = long ? pointsIn(detail, windows[+bWeekEl.value || 0]) : detail;
    panelEl.querySelector('[data-battery-week]').replaceChildren(batteryWeekChart(shown, { width, capacityKWh: state.battery.params.capacityKWh }));
    panelEl.querySelector('[data-battery-cover]').replaceChildren(coverageChart(coverageFlows(shown), { width }));
  }

  function renderBattery(width) {
    batteryEl.hidden = !state.priced;
    if (!state.battery) return;
    bResult.hidden = testRaw.mode === 'advice' || testRaw.mode === 'ideal';
    const { life, tariffLife, tariff, tariffName, params } = state.battery;
    renderUsed();
    panelEl.querySelector('[data-export-legend]').textContent = `décharge (consommation évitée${params.exportMode === 'none' ? '' : ' ou revente'})`;
    bViewWrap.hidden = !tariffLife;
    const shown = shownLife();
    const onTariff = shown === tariffLife;
    const s = shown.first.summary;
    const years = shown.byYear.length;
    const how = tariffLife ? (onTariff ? ` · ${tariffName}` : ' · prix spot') : '';
    renderTiles(panelEl.querySelector('[data-battery-kpis]'), [
      [`Économie la 1re année${how}`, `≈ ${fmt(s.savingsPerYear)} €/an`, `${fmt(s.savings, 2)} € sur ${s.days} jours (${fmt(s.savingsShare * 100, 1)} % du coût ${onTariff ? 'à ce tarif' : 'spot'})`],
      [`Économie sur ${years} ans${how}`, `≈ ${fmt(shown.total)} €`, 'capacité et rendement dégradés selon la garantie'],
      ['Temps de retour', shown.payback != null ? `${fmt(shown.payback, 1)} ans` : params.batteryPrice ? 'non atteint' : '—',
        shown.payback != null ? `pour ${fmt(params.batteryPrice)} € de batterie` : params.batteryPrice ? `sur les ${years} ans de garantie` : 'saisir le prix de la batterie'],
      ['Cycles', fmt(s.cycles, 0), `${fmt(s.cyclesPerDay, 2)} par jour${s.cycleCapPerDay ? ` · garantie : ${fmt(s.cycleCapPerDay, 2)} max` : ''}`],
    ]);
    const sign = (v) => (v >= 0 ? '+ ' : '− ');
    const cols = tariffLife ? [tariffLife, life] : [life];
    const row = (label, f, strong = false) => {
      const cells = cols.map((l) => `<td>${strong ? `<strong>${f(l)}</strong>` : f(l)}</td>`).join('');
      return `<tr><td>${strong ? `<strong>${label}</strong>` : label}</td>${cells}</tr>`;
    };
    const S = (l) => l.first.summary;
    const head = tariffLife ? `<tr><th></th><th>${escapeHtml(tariffName[0].toUpperCase() + tariffName.slice(1))}</th><th>Prix spot</th></tr>` : '';
    panelEl.querySelector('[data-battery-bilan]').innerHTML = `<table>${head}
      ${row('Coût sans batterie', (l) => `${fmt(S(l).baseCost, 2)} €`)}
      ${row("Gain d'arbitrage (pertes comprises)", (l) => `− ${fmt(S(l).savings - S(l).stockAdjustment, 2)} €`)}
      ${row('Coût avec batterie', (l) => `${fmt(S(l).withBattery, 2)} €`)}
      ${row(`Variation du stock (${fmt(s.initialKWh, 1)} → ${fmt(s.finalKWh, 1)} kWh, au prix moyen)`, (l) => `${sign(S(l).stockAdjustment)}${fmt(Math.abs(S(l).stockAdjustment), 2)} €`)}
      ${row('Économie nette', (l) => `${fmt(S(l).savings, 2)} €`, true)}
      ${tariffLife ? row('Économie la 1re année', (l) => `≈ ${fmt(S(l).savingsPerYear)} €/an`) : ''}
      ${tariffLife ? row(`Économie sur ${years} ans`, (l) => `≈ ${fmt(l.total)} €`) : ''}
      ${tariffLife && params.batteryPrice ? row('Temps de retour', (l) => (l.payback != null ? `${fmt(l.payback, 1)} ans` : 'non atteint')) : ''}
      ${tariffLife ? row('Cycles par jour', (l) => fmt(S(l).cyclesPerDay, 2)) : ''}
      ${row('Énergie chargée · restituée · pertes', (l) => `${fmt(S(l).chargedKWh)} · ${fmt(S(l).dischargedKWh)} · ${fmt(S(l).lossesKWh)} kWh`)}
      ${params.exportMode === 'none' ? '' : row('Énergie revendue · recette (comprise dans le gain)', (l) => `${fmt(S(l).exportedKWh, 1)} kWh · ${fmt(S(l).exportRevenue, 2)} €`)}
    </table><p>L'énergie présente au départ n'est pas gratuite : la différence de stock entre le début et la fin est valorisée au prix moyen de la période.${tariffLife
      ? ` Prix spot : prix day-ahead${params.gridFeeEurPerKWh ? ` + ${fmt(params.gridFeeEurPerKWh, 4)} €/kWh de réseau et taxes` : ' seul (réseau et taxes à 0 dans les paramètres)'}. ${escapeHtml(`${tariffName[0].toUpperCase()}${tariffName.slice(1)} : ${tariffLabel({ ...tariff, name: '' })}`)}, TTC. Chaque colonne a sa propre stratégie, optimisée sur ses prix${params.exportMode === 'slot' ? ' ; la revente est payée au prix d\'achat de chaque colonne (spot, ou tarif du créneau)' : params.exportMode === 'none' ? '' : ' ; la revente est payée de la même façon dans les deux'}.` : ''}</p>`;
    const strat = panelEl.querySelector('[data-battery-strategy]');
    strat.replaceChildren(...explainStrategy(shown.first).map((t) => { const p = document.createElement('p'); p.textContent = t; return p; }));
    renderBatteryVs();
    renderBatteryWeek(width);
    panelEl.querySelector('[data-battery-profile]').replaceChildren(batteryProfileChart(shown.first.profile, { width: pairWidth(width) }));
    panelEl.querySelector('[data-battery-life]').replaceChildren(lifetimeChart(shown.byYear, { width: pairWidth(width), price: params.batteryPrice }));
  }

  /** Rappel des réglages du résultat affiché, et s'il n'est plus à jour. */
  function renderUsed() {
    const b = state.battery;
    if (!b) return;
    const el = panelEl.querySelector('[data-battery-used]');
    const strong = document.createElement('strong');
    strong.textContent = !b.tariff ? 'prix spot seulement' : b.mode === 'other' ? 'tarif testé' : 'ton tarif actuel';
    el.replaceChildren('Calculé avec : ', strong, `${b.tariff ? `, ${tariffLabel(b.tariff)}` : ''} ; batterie de ${b.params.capacityKWh.toLocaleString('fr-FR')} kWh, ${exportLabel(b.params)}.`);
    const stale = testRaw.mode !== 'advice' && testRaw.mode !== 'ideal' && runKeys.sim !== batteryRequest().key;
    el.classList.toggle('stale', stale);
    if (stale) el.append(' Les réglages ont changé depuis.');
  }

  /** Facture d'aujourd'hui (tarif actuel, sans batterie) face au tarif testé, sans puis avec la batterie. */
  function renderBatteryVs() {
    const el = panelEl.querySelector('[data-battery-vs]');
    const b = state.battery;
    const now = currentTariff();
    el.hidden = !(b?.mode === 'other' && b.tariffLife && now);
    if (el.hidden) return;
    const s = b.tariffLife.first.summary;
    const year = (v) => (v / s.days) * 365;
    const today = year(summarizeTariff(attachTariff(b.points, now), now)?.cost ?? 0);
    const without = year(s.baseCost); const withB = without - s.savingsPerYear;
    const gap = (v) => (Math.abs(v - today) < 0.5 ? 'identique' : `${v < today ? '−' : '+'} ${fmt(Math.abs(v - today))} €`);
    el.innerHTML = `<h3>Par rapport à ta facture actuelle</h3><table>
      <tr><th>Par an, hors abonnement</th><th>Facture</th><th>Écart</th></tr>
      <tr><td>${escapeHtml(withName('Tarif actuel', now))}, sans batterie</td><td>${fmt(today)} €</td><td></td></tr>
      <tr><td>${escapeHtml(withName('Tarif testé', b.tariff))}, sans batterie</td><td>${fmt(without)} €</td><td>${gap(without)}</td></tr>
      <tr><td><strong>${escapeHtml(withName('Tarif testé', b.tariff))}, avec batterie</strong></td><td>${fmt(withB)} €</td><td>${gap(withB)}</td></tr>
    </table><p>Le prix d'achat de la batterie n'est pas compté ici.</p>`;
  }

  /** Mode conseil : prix maximal des heures creuses pour gagner quelque chose, puis pour rembourser la batterie. */
  function renderAdvice() {
    const a = state.advice;
    if (!a) return;
    const years = Math.round(a.params.warrantyYears);
    const price = a.params.batteryPrice;
    const card = (title, hc, text) => {
      const div = document.createElement('div');
      div.className = 'advice-card';
      div.innerHTML = '<h3></h3><p class="big"></p><p></p>';
      div.children[0].textContent = title;
      if (hc == null) div.children[1].remove();
      else div.children[1].textContent = `Heures creuses à ${euroKWh(hc)}/kWh au plus`;
      div.lastElementChild.textContent = (hc == null ? '' : a.hp - hc < 1e-9 ? 'Même sans écart avec les heures pleines, la revente au réseau suffit. '
        : `Soit au moins ${euroKWh(a.hp - hc)} d'écart avec les heures pleines (${euroKWh(a.hp)}). `) + text;
      if (hc != null) {
        const btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'small'; btn.textContent = 'Simuler ce tarif';
        btn.addEventListener('click', async () => {
          if (running) return;
          saveTest({ kind: 'hchp', hp: fmt(a.hp, 4), hc: fmt(hc, 4), ranges: formatRanges(a.ranges), offer: null });
          testForm.set(testRaw);
          setMode('other');
          bViewEl.value = 'tariff';
          await runBattery();
          bResult.scrollIntoView({ block: 'start' });
        });
        div.append(btn);
      }
      return div;
    };
    const cards = [card('Pour que la batterie commence à rapporter', a.gainHc,
      a.gainHc === a.hp ? `Le prix de revente choisi (${euroKWh(a.params.exportPrice)}) couvre déjà le prix d'achat et les pertes (rendement ${fmt(a.params.roundTrip * 100)} %).`
        : `En dessous, chaque kWh déplacé rapporte plus que les pertes (rendement ${fmt(a.params.roundTrip * 100)} %). ${a.params.exportMode === 'spot' ? 'Au-dessus, seule la revente aux heures où le prix spot est très élevé peut encore rapporter.' : 'Au-dessus, la batterie ne sert à rien.'}`)];
    if (!price) cards.push(card(`Pour rembourser la batterie en ${years} ans`, null, 'Indique le prix de la batterie installée, dans les réglages ci-dessus, pour connaître le tarif qui la rembourse avant la fin de la garantie.'));
    else if (!a.payback.reachable) cards.push(card(`Pour rembourser la batterie en ${years} ans`, null,
      `Impossible avec des heures pleines à ${euroKWh(a.hp)} : même avec des heures creuses gratuites, la batterie rapporterait environ ${fmt(a.payback.total)} € en ${years} ans, pour un prix de ${fmt(price)} €. Il faudrait une batterie moins chère, ou des heures pleines plus chères.`));
    else cards.push(card(`Pour rembourser la batterie en ${years} ans`, a.payback.hc,
      `La batterie rapporte alors environ ${fmt(a.payback.savingsPerYear)} € la première année et ${fmt(a.payback.total)} € en ${years} ans, pour un prix de ${fmt(price)} €.`));
    const grid = document.createElement('div');
    grid.className = 'advice-grid';
    grid.append(...cards);
    const now = currentTariff();
    const note = document.createElement('p');
    note.className = 'market-note';
    const nowText = !now || now.kind === 'rules' ? '' : now.kind === 'base' ? `${withName('Ton tarif actuel', now)} a un prix unique : une batterie n'y rapporte rien, sauf en revendant au réseau. `
      : `${withName('Ton tarif actuel', now)} a ${euroKWh(Math.abs(now.hp - now.hc))} d'écart : ${now.hc < gainThreshold(now.hp, a.params) ? 'c\'est assez pour que la batterie commence à rapporter' : 'pas assez pour que la batterie rapporte'}. `;
    note.textContent = `${nowText}Calcul sur ${a.days} jours de ta consommation${a.days < 360 ? ', étendus à une année' : ''}, ${exportLabel(a.params)}, avec ${fmt(hcMinutesPerDay(a.ranges) / 60, 1)} h d'heures creuses par jour. Compare aussi la facture totale : un tarif favorable à la batterie peut coûter plus cher sur le reste, ou sur l'abonnement.`;
    // L'essentiel en une phrase, avant le détail des deux seuils
    const lead = document.createElement('p');
    lead.className = 'note-box strategy';
    const goal = price && a.payback?.reachable ? a.payback.hc : null;
    lead.textContent = a.gainHc == null ? `Avec des heures pleines à ${euroKWh(a.hp)}/kWh, aucun prix d'heures creuses ne rend la batterie rentable.`
      : `Avec des heures pleines à ${euroKWh(a.hp)}/kWh, cherche une offre dont les heures creuses coûtent moins de ${euroKWh(a.gainHc)}/kWh${goal != null ? `, et au plus ${euroKWh(goal)}/kWh pour rembourser la batterie en ${years} ans` : ''}.`;
    adviceEl.replaceChildren(lead, grid, note);
  }

  /** Chronologie conso × prix ; au-delà de 8 jours, une semaine à la fois (sélecteur). */
  function renderTimeline() {
    if (!state.priced) { timelineEl.replaceChildren(); return; }
    const windows = weekWindows(state.priced);
    const long = windows.length > 1;
    weekWrap.hidden = !long;
    if (long && weekEl.options.length !== windows.length) {
      weekEl.replaceChildren(...windows.map((w, i) => new Option(w.label, String(i))));
    }
    const pts = long ? pointsIn(state.priced, windows[+weekEl.value || 0]) : state.priced;
    timelineEl.replaceChildren(timelineChart(pts, { width: chartWidth() }));
  }

  /** Valorisation au tarif, sur les mesures qui ont un prix spot (pour comparer les deux sur la même énergie). */
  function tariffSummary() {
    const tariff = currentTariff();
    if (!state.priced || !tariff) return null;
    return summarizeTariff(attachTariff(state.priced.filter((x) => x.p != null), tariff), tariff);
  }

  // Tarif idéal pour la consommation : la facture la plus basse, à coût fixe par kWh donné
  const idealPriceEl = panelEl.querySelector('[data-ideal-price]');
  const idealRunBtn = idealPriceEl.querySelector('[data-ideal-run]');
  const idealFixedEl = idealPriceEl.querySelector('[data-ideal-fixed]');
  const setIdealStatus = (text, kind = '') => { const s = idealPriceEl.querySelector('[data-ideal-status]'); s.textContent = text; s.dataset.kind = kind; };
  function clearIdealPrice() { state.idealId = (state.idealId ?? 0) + 1; idealPriceEl.querySelector('[data-ideal-result]').replaceChildren(); setIdealStatus(''); }
  idealFixedEl.addEventListener('input', clearIdealPrice);
  idealRunBtn.addEventListener('click', async () => {
    clearIdealPrice();
    const id = state.idealId;
    const tariff = currentTariff();
    const text = idealFixedEl.value.trim();
    const fixed = text ? numIn(idealFixedEl) : null;
    const points = (state.priced ?? []).filter((x) => x.p != null).map(({ t, v, p, l, pl }) => ({ t, v, p, l, pl }));
    if (text && fixed == null) { setIdealStatus('Le montant est illisible (ex. 0,10).', 'error'); return; }
    if (!state.priced) { setIdealStatus(state.priceError || 'Les prix de marché se chargent encore.', 'error'); return; }
    if (fixed == null && !tariff) { setIdealStatus('Saisis « Mon tarif » (bloc « Face au prix spot »), ou le coût fixe ci-dessus.', 'error'); return; }
    if (points.length < 48) { setIdealStatus('Il faut au moins un jour de mesures avec des prix de marché.', 'error'); return; }
    idealRunBtn.disabled = true;
    setIdealStatus('Calcul en cours…');
    try {
      const r = await runInWorker({ kind: 'cheapest', points, tariff, fixed });
      if (id !== state.idealId) return; // tarif, montant ou mesures changés entre-temps
      setIdealStatus('');
      renderCheapest(idealPriceEl.querySelector('[data-ideal-result]'), r, { current: r.current, deduced: fixed == null, name: withName('ton tarif', tariff) }, [
        ['Comparer à mon tarif', (t) => setAlt(chooseFound(altRaw, `Prix idéal : ${t.name}`, t))],
        ['Tester avec une batterie', (t) => { testTariff(t); showView('batterie'); window.scrollTo(0, 0); }],
      ]);
    } catch (err) { if (id === state.idealId) setIdealStatus(`Erreur de calcul : ${err.message}`, 'error'); } finally { idealRunBtn.disabled = false; }
  });

  function renderOffer(m, t) {
    panelEl.querySelector('[data-my-name]').textContent = tariffTitle(currentTariff());
    const c = t && compareOffer(m, t.avgPrice);
    if (!c) {
      offerResultEl.innerHTML = '<p>Saisis « Mon tarif », en haut de ce bloc, pour valoriser ta consommation à ton tarif et la comparer au prix de gros.</p>';
      return;
    }
    const hchp = t.kind === 'hchp';
    const tariff = currentTariff();
    const detail = hchp
      ? `HP ${fmt(t.hpKWh, 1)} kWh × ${fmt(tariff.hp, 4)} € + HC ${fmt(t.hcKWh, 1)} kWh × ${fmt(tariff.hc, 4)} €`
      : t.byRule ? `${t.byRule.length} prix` : `${fmt(t.energyKWh, 1)} kWh × ${fmt(tariff.base, 4)} €`;
    const byRule = (t.byRule ?? []).filter((r) => r.kwh > 0);
    const captured = hchp && t.capturedHc != null && t.capturedHp != null ? `
      <tr><td>Ton prix capté spot en heures creuses</td><td>${fmt(t.capturedHc)} €/MWh</td></tr>
      <tr><td>Ton prix capté spot en heures pleines</td><td>${fmt(t.capturedHp)} €/MWh</td></tr>` : '';
    offerResultEl.innerHTML = `<table>${tariff.name ? `
      <tr><td>Offre</td><td>${escapeHtml(tariff.name)}</td></tr>` : ''}
      ${hchp ? `<tr><td>Consommation en heures creuses</td><td>${fmt(t.hcShare * 100)} % (${fmt(t.hcKWh, 1)} kWh)</td></tr>` : ''}
      ${byRule.map(() => '<tr><td data-rule></td><td></td></tr>').join('')}
      <tr><td>Coût au prix de gros (énergie seule)</td><td>${fmt(c.spotCost, 2)} €</td></tr>
      <tr><td>${escapeHtml(withName('Coût à mon tarif', tariff))} (${detail})</td><td>${fmt(t.cost, 2)} €</td></tr>
      <tr><td>Prix moyen payé à mon tarif</td><td>${fmt(t.avgPrice, 4)} €/kWh</td></tr>
      <tr><td>Écart</td><td>${fmt(c.gap, 2)} €</td></tr>
      <tr><td>Part du prix de gros dans le coût à mon tarif</td><td>${fmt(c.spotShare * 100)} %</td></tr>${captured}
    </table>
    <p>L'écart couvre l'acheminement (TURPE), les taxes, les coûts et la marge du fournisseur : il ne mesure pas une économie possible. Seul l'abonnement n'est pas compté.${captured
      ? ' Le prix capté spot par plage dit si tes heures creuses tombent vraiment sur les heures où le marché est bon marché.' : ''}</p>`;
    offerResultEl.querySelectorAll('[data-rule]').forEach((td, i) => { // noms saisis par l'utilisateur : en texte
      const r = byRule[i];
      td.textContent = `${r.label} : ${fmt(r.kwh, 1)} kWh à ${fmt(r.cost / r.kwh, 4)} €`;
      td.nextElementSibling.textContent = `${fmt(r.cost, 2)} €`;
    });
  }

  /** Charge les prix couvrant les mesures (fictifs pour les données d'exemple), puis redessine. */
  async function loadPrices() {
    const id = ++state.loadId;
    const { signal } = stopLoading;
    const points = state.points;
    let market;
    try {
      if (state.demo) { const prices = demoPrices(points); market = { prices, loads: demoLoads(prices) }; }
      else {
        const { debut, fin } = priceRange(points);
        const key = `optiwatt.prix2|${debut}|${fin}`; // prix + conso France
        const cached = cache.get(key);
        if (cached) market = { prices: new Map(cached.p), loads: new Map(cached.l) };
        else {
          market = await sources.track('Prix de gros', 'mois', (onProgress) => fetchDayAhead({ baseUrl: relayUrl(), debut, fin, onProgress, signal }));
          cache.set(key, { p: [...market.prices], l: [...market.loads] });
        }
      }
      if (id !== state.loadId) return;
      state.priced = attachPrices(points, market.prices, market.loads);
    } catch (err) {
      if (id !== state.loadId) return;
      state.priceError = err.message;
    }
    panel.render();
  }

  function renderMarket(step, width) {
    const m = state.priced && summarizeMarket(state.priced);
    if (!m) {
      marketEl.hidden = !state.priceError;
      marketNoteEl.textContent = state.priceError;
      marketNoteEl.dataset.kind = 'error';
      profileEl.replaceChildren();
      dailyEl.replaceChildren();
      timelineEl.replaceChildren();
      capturedEl.replaceChildren();
      return null;
    }
    marketEl.hidden = false;
    marketNoteEl.dataset.kind = '';
    marketNoteEl.textContent = (state.demo ? 'Prix et consommation France fictifs (données d’exemple).'
      : 'Prix day-ahead et consommation France réalisée, source ENTSO-E (pas de 15 min, ramenés à chaque mesure).') +
      (m.marketKind === 'simple' ? ' Consommation France indisponible sur une partie de la période : prix de marché en moyenne simple.' : '') +
      (m.coverage < 0.999 ? ` Prix disponibles pour ${fmt(m.coverage * 100)} % des mesures.` : '');
    renderTimeline();
    const nDays = new Set(state.priced.map((p) => isoDay(new Date(p.t.getTime() - 60_000)))).size;
    const unit = capturedUnit(nDays);
    capturedUnitEl.textContent = { day: 'par jour', week: 'par semaine', month: 'par mois' }[unit];
    capturedEl.replaceChildren(capturedChart(capturedBy(state.priced, unit), { width }));
    renderOffer(m, tariffSummary());
    profileEl.replaceChildren(profileChart(
      aggregate(state.priced, { step, metric: 'power', agg: 'mean' }),
      aggregate(state.priced, { step, metric: 'price' }),
      { width },
    ));
    dailyEl.replaceChildren(dailyCostChart(aggregate(state.priced, { step: 60, metric: 'cost' }), { width }));
    return m;
  }

  // ---------- Comparaison de deux PRM (consommation seulement) ----------
  const compareEl = panelEl.querySelector('[data-compare]');
  const cForm = panelEl.querySelector('[data-compare-form]');
  const cStatusEl = panelEl.querySelector('[data-compare-status]');
  const cResultEl = panelEl.querySelector('[data-compare-result]');
  const cNoteEl = panelEl.querySelector('[data-compare-note]');
  const cKpisEl = panelEl.querySelector('[data-compare-kpis]');
  const cChartEl = panelEl.querySelector('[data-compare-chart]');
  const cViewNoteEl = panelEl.querySelector('[data-compare-view-note]');
  const cSourcesEl = panelEl.querySelector('[data-compare-sources]');
  const cModeWrap = panelEl.querySelector('[data-profile-mode-wrap]');
  const cModeEl = panelEl.querySelector('[data-profile-mode]');
  const cDemoBtn = panelEl.querySelector('[data-compare-demo]');
  const cClearBtn = panelEl.querySelector('[data-compare-clear]');
  const cViews = [...panelEl.querySelectorAll('[data-compare-view] input[type=radio]')];
  const cStatus = statusLine(cStatusEl);
  const savedView = store.get(COMPARE_VIEW_KEY, 'side');
  for (const r of cViews) r.checked = r.value === savedView;
  if (!cViews.some((r) => r.checked)) cViews[0].checked = true;
  for (const r of cViews) {
    r.addEventListener('change', () => {
      store.set(COMPARE_VIEW_KEY, r.value);
      panel.syncCompareView(r.value);
    });
  }
  cModeEl.addEventListener('change', () => panel.render());
  function syncSource() {
    for (const el of cForm.querySelectorAll('[data-source]')) el.hidden = el.dataset.source !== cForm.source.value;
  }
  syncSource();
  cForm.source.addEventListener('change', syncSource);
  function setCompare(points, label) {
    state.compare = { points, label };
    panel.render();
  }
  cForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.points) return;
    const prm = cForm.prm.value.trim();
    if (!/^\d{14}$/.test(prm)) { cStatus('Le numéro de PRM compte 14 chiffres.', 'error'); return; }
    const token = cForm.token.value.trim() || document.getElementById('api-form').token.value.trim();
    if (!token) { cStatus('Indique le token conso.boris.sh du PRM B.', 'error'); return; }
    const btn = cForm.querySelector('[type=submit]');
    btn.disabled = true;
    try {
      // Période de B : la fin de la période de A, sur autant de jours que le permettent l'historique de B
      // et les appels restants aujourd'hui pour ce PRM (seuls les jours pas encore chargés sont demandés)
      const s = summarize(state.points);
      const dateFin = isoDay(new Date(Date.parse(`${s.to}T00:00:00Z`) + 86_400_000)); // lendemain du dernier jour de A (exclu)
      let n = Math.min(s.days, 30); // relais qui ne dit pas ce qu'il reste
      cStatus('Lecture de l’historique et des appels restants…', '', [0, 1]);
      const [b, history] = await Promise.all([fetchBudget({ prm, baseUrl: relayUrl() }), fetchHistory({ prm, token, baseUrl: relayUrl() })]);
      if (b) {
        n = reachableDays({ ...loadedDays(prm), ...finalDays(history) }, dateFin, b.possible, s.days);
        if (!n) {
          cStatus(`${b.pause_s ? 'Les appels à conso.boris.sh sont suspendus par précaution pour quelques heures' : "Plus d'appel possible aujourd'hui pour ce PRM"} : importe plutôt le fichier Enedis du PRM B, ou reviens ${b.pause_s ? 'plus tard' : 'demain'}.`, 'error');
          return;
        }
      }
      const { dateDebut } = apiRange(dateFin, n);
      const { points, origin, partial } = await fetchCurve({ prm, token, proxy: relayUrl(), dateDebut, dateFin, onStatus: cStatus });
      setCompare(points, `PRM ${prm}`);
      const shorter = n < s.days ? ` B est chargé sur les ${n} derniers jours de la période de A (ce que permettent son historique et les appels restants aujourd'hui) ; pour comparer toute la période, importe le fichier Enedis de B.` : '';
      cStatus(`PRM B : ${points.length} mesures (${dateDebut} → ${dateFin})${origin}.${shorter}`, partial ? 'error' : 'ok');
    } catch (err) {
      cStatus(err.message, 'error');
    } finally {
      btn.disabled = false;
      refreshBudget();
    }
  });
  bindFileImport(cForm.file, {
    onPoints: (points, name) => setCompare(points, name),
    onStatus: cStatus,
  });
  cDemoBtn.addEventListener('click', () => {
    setCompare(demoPointsB(state.points), 'Exemple B');
    cStatus('Second logement fictif (voiture rechargée la nuit, absent en journée).', 'ok');
  });
  cClearBtn.addEventListener('click', () => {
    state.compare = null;
    cForm.file.value = '';
    cStatus('');
    panel.render();
  });

  const signed = (v, d = 0) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${fmt(Math.abs(v), d)}`;
  const dmy = (iso) => iso.split('-').reverse().join('/');
  function compareHeading(who, label) {
    const h = document.createElement('h4');
    h.textContent = `${who} · ${label}`;
    return h;
  }
  /**
   * Rappel des deux sources en haut de la comparaison. Couleurs (A bleu, B rouge, comme l'écart B − A) sauf en
   * côte à côte, où les deux cartes ont la même échelle de rouges et où une couleur par compteur tromperait.
   */
  function renderSources(labelA, labelB, colored) {
    cSourcesEl.replaceChildren(...[['A', labelA], ['B', labelB]].map(([who, label]) => {
      const span = document.createElement('span');
      if (colored) {
        const i = document.createElement('i');
        i.style.background = COMPARE_COLORS[who];
        span.append(i);
      }
      const b = document.createElement('strong');
      b.textContent = who;
      if (colored) b.style.color = COMPARE_COLORS[who];
      span.append(b, ` · ${label}`);
      return span;
    }));
  }

  function renderCompare(width, { view, cap, agg, step, metric }) {
    const co2 = metric === 'co2'; // prix et coût ne se comparent pas : on reste en consommation
    compareEl.hidden = !state.points;
    cDemoBtn.hidden = !state.demo;
    cClearBtn.hidden = !state.compare;
    if (!state.points || !state.compare) { cResultEl.hidden = true; cChartEl.replaceChildren(); return; }
    cResultEl.hidden = false;
    for (const r of cUnitRadios) r.checked = r.value === (co2 ? 'co2' : 'power');
    if (co2 && !state.co2) {
      cNoteEl.textContent = '';
      cViewNoteEl.textContent = '';
      cKpisEl.replaceChildren();
      cChartEl.replaceChildren(co2Placeholder());
      return;
    }
    // Seuls les créneaux communs comptent : l'intensité chargée pour la période de A suffit à B
    const pointsB = co2 ? attachCo2(state.compare.points, state.co2Intensity) : state.compare.points;
    const c = comparePoints(co2 ? state.co2 : state.points, pointsB, { step, agg, cap, metric: co2 ? 'co2' : 'power' });
    if (!c) {
      cViewNoteEl.textContent = '';
      cNoteEl.textContent = 'Aucun créneau commun entre A et B : charge B sur la même période que A.';
      cNoteEl.dataset.kind = 'error';
      cKpisEl.replaceChildren();
      cChartEl.replaceChildren();
      return;
    }
    const labelA = state.label; const labelB = state.compare.label;
    const extra = [c.onlyA && `${c.onlyA} jour${c.onlyA > 1 ? 's' : ''} présent${c.onlyA > 1 ? 's' : ''} seulement dans A`,
      c.onlyB && `${c.onlyB} jour${c.onlyB > 1 ? 's' : ''} seulement dans B`].filter(Boolean);
    cNoteEl.dataset.kind = '';
    cNoteEl.textContent = `Comparaison sur ${c.days} jour${c.days > 1 ? 's' : ''} commun${c.days > 1 ? 's' : ''}, du ${dmy(c.from)} au ${dmy(c.to)}` +
      (extra.length ? ` (${extra.join(', ')}, non comparé${c.onlyA + c.onlyB > 1 ? 's' : ''}).` : '.');
    const d = c.totalB - c.totalA;
    const digits = (v) => (Math.abs(v) < 100 ? 1 : 0);
    const pct = c.totalA ? `${signed((d / c.totalA) * 100)} % par rapport à A` : '';
    // Pic de puissance de chaque compteur sur les jours communs (mesure Linky la plus forte), aussi en CO2
    const when = (t) => `${String(t.getUTCDate()).padStart(2, '0')}/${String(t.getUTCMonth() + 1).padStart(2, '0')} à ${String(t.getUTCHours()).padStart(2, '0')}h${String(t.getUTCMinutes()).padStart(2, '0')}`;
    const peak = ['Pic de puissance', `A\u00a0${fmt(c.peakA.w / 1000, 1)} · B\u00a0${fmt(c.peakB.w / 1000, 1)}\u00a0kW`,
      `${c.peakA.w ? `B ${signed(((c.peakB.w - c.peakA.w) / c.peakA.w) * 100)} % · ` : ''}A le ${when(c.peakA.t)}, B le ${when(c.peakB.t)}`];
    // Talon, heure de pointe habituelle (puissance, même en CO2) et part du temps où B dépasse A
    const hm = (min) => `${Math.floor(min / 60) % 24}h${min % 60 ? String(min % 60).padStart(2, '0') : ''}`;
    const slotText = (r) => (r ? `${hm(r.slot * r.step)}–${hm((r.slot + 1) * r.step)}` : '—');
    const habits = [
      ['Talon de consommation', `A\u00a0${fmt(c.baseA)} · B\u00a0${fmt(c.baseB)}\u00a0W`, 'puissance dépassée 90 % du temps (veille, froid…)'],
      ['Heure de pointe habituelle', `A\u00a0${slotText(c.rushA)} · B\u00a0${slotText(c.rushB)}`,
        `en moyenne : A\u00a0${fmt((c.rushA?.w ?? 0) / 1000, 1)}\u00a0kW, B\u00a0${fmt((c.rushB?.w ?? 0) / 1000, 1)}\u00a0kW`],
      [`Temps où B ${co2 ? 'émet' : 'consomme'} plus que A`, `${fmt(c.bMoreShare * 100)}\u00a0%`, 'des créneaux communs'],
    ];
    const perKWh = (g, kWh) => (kWh ? fmt(g / kWh, 1) : '—');
    renderTiles(cKpisEl, co2 ? [
      ['Émissions A', fmtCo2(c.totalA), `${labelA} · ${fmtCo2(c.totalA / c.days)}/jour`],
      ['Émissions B', fmtCo2(c.totalB), `${labelB} · ${fmtCo2(c.totalB / c.days)}/jour`],
      ['Écart B − A', `${d > 0 ? '+' : d < 0 ? '−' : ''}${fmtCo2(Math.abs(d))}`, pct],
      ['Intensité moyenne (g/kWh)', `A\u00a0${perKWh(c.totalA, c.energyA)} · B\u00a0${perKWh(c.totalB, c.energyB)}`, 'plus bas : aux heures moins carbonées'],
      peak,
      ...habits,
    ] : [
      ['Énergie A', `${fmt(c.energyA, digits(c.energyA))} kWh`, `${labelA} · ${fmt(c.energyA / c.days, 1)} kWh/jour`],
      ['Énergie B', `${fmt(c.energyB, digits(c.energyB))} kWh`, `${labelB} · ${fmt(c.energyB / c.days, 1)} kWh/jour`],
      ['Écart B − A', `${signed(d, digits(d))} kWh`, pct],
      peak,
      ...habits,
    ]);
    cModeEl.options[0].text = co2 ? 'les émissions moyennes (g CO₂)' : 'la puissance moyenne (kW)';
    cModeEl.options[1].text = `la forme seulement (% ${co2 ? 'des émissions' : "de l'énergie"})`;
    const mode = cViews.find((r) => r.checked)?.value ?? 'side';
    renderSources(labelA, labelB, mode !== 'side');
    cModeWrap.hidden = mode !== 'profile';
    const month = view === 'month';
    if (mode === 'side') {
      cViewNoteEl.textContent = `Les deux cartes partagent la même échelle de couleur : une même teinte correspond ${co2 ? 'aux mêmes émissions' : 'à une même puissance'}.`;
      const stacked = month || width < 820;
      const pair = document.createElement('div');
      pair.className = `compare-pair${stacked ? ' stacked' : ''}`;
      const w = stacked ? width : Math.floor((width - 16) / 2);
      for (const [who, rows, label] of [['A', c.a, labelA], ['B', c.b, labelB]]) {
        const box = document.createElement('div');
        box.append(compareHeading(who, label),
          month ? monthHeatmap(rows, { cap: co2 ? 0 : cap, width: w, colorMax: c.colorMax }) : longHeatmap(rows, { cap: co2 ? 0 : cap, width: w, colorMax: c.colorMax }));
        pair.append(box);
      }
      cChartEl.replaceChildren(pair);
    } else if (mode === 'delta') {
      cViewNoteEl.innerHTML = `Une seule carte : <strong style="color:${COMPARE_COLORS.B}">rouge</strong> quand B ` + (co2 ? 'émet' : 'consomme') + ` plus que A sur le créneau, <strong style="color:${COMPARE_COLORS.A}">bleu</strong> quand il ` + (co2 ? 'émet' : 'consomme') + ' moins.' +
        (month ? '' : ' En marge : écart moyen par créneau (en haut) et écart ' + (co2 ? 'd’émissions' : 'd’énergie') + ' de chaque jour (à droite).');
      cChartEl.replaceChildren(month ? monthHeatmap(c.delta, { width })
        : longHeatmap(c.delta, { width, margins: marginals(c.deltaMean) }));
    } else {
      const share = cModeEl.value === 'share';
      cViewNoteEl.textContent = share
        ? `Chaque créneau en % ${co2 ? 'des émissions totales' : 'de l’énergie totale'} du compteur : compare la forme des journées, indépendamment de la taille des logements.`
        : `Journée moyenne des deux compteurs, ${co2 ? 'émissions moyennes' : 'puissance moyenne'} de chaque créneau sur les jours communs.`;
      cChartEl.replaceChildren(compareProfileChart(compareProfile(c.meanA, c.meanB), { width, mode: share ? 'share' : co2 ? 'g' : 'kw', shareOf: co2 ? 'des émissions' : 'de l’énergie' }));
    }
  }

  const decomposition = mountDecompose(panelEl.querySelector('[data-decompose]'), {
    store, cache, getState: () => state, width: () => chartWidth(), isShown: () => currentView === 'decomposition',
  });

  const panel = {
    state,
    syncCompareView(value) {
      for (const r of cViews) r.checked = r.value === value;
      if (state.compare) panel.render();
    },
    syncThreshold(value) { setThreshold(value); if (state.tension) renderTension(chartWidth()); },
    /** Le tarif actuel a changé : prix, simulation de batterie. */
    syncTariff() {
      clearIdealPrice();
      renderBatteryTariff();
      renderChosen();
      offers.render();
      renderTestOffers();
      renderAlt();
      scheduleUpdate();
      if (!state.priced) return;
      const m = summarizeMarket(state.priced);
      const t = tariffSummary();
      renderOffer(m, t);
      renderKpis(kpisEl, priceKpisEl, summarize(state.points), m, t, currentTariff());
      renderBatteryVs();
    },
    /** `kind` = origine des mesures : 'api' ou 'file'. */
    setPoints(points, { kind, demo = false, label = 'A' }) {
      applyDefaults(kind);
      if (!state.compare) { cForm.source.value = kind === 'api' ? 'api' : 'csv'; syncSource(); }
      panelEl.hidden = false;
      scrolls = {};
      Object.assign(state, { points, filePrefix: kind === 'api' ? 'optiwatt-courbe' : 'optiwatt-enedis', demo, label, priced: null, priceError: '', tension: null, tensionError: '', co2: null, co2Intensity: null, co2Error: '', co2Loading: null });
      stopLoading.abort(); // les données de l'ancienne période ne servent plus
      stopLoading = new AbortController();
      sources.clear();
      co2Source.clear();
      weekEl.replaceChildren();
      tensionWeekEl.replaceChildren();
      resetBattery();
      decomposition.reset();
      panel.render();
      loadPrices();
      loadTension();
    },
    render() {
      if (!state.points) return;
      const { view, cap, agg, step, metric } = getOptions();
      const power = metric === 'power';
      // Agrégation sans effet si chaque case ne contient qu'une mesure (ex. pas de 30 min sur une courbe Linky),
      // ou pour le prix (toujours moyenné), le coût et le CO2 (toujours sommés)
      const single = step <= stepMinutes(state.points);
      settings.agg.disabled = single || !power;
      settings.agg.title = !power ? 'Prix moyenné, coût et CO₂ sommés sur chaque case' : single ? 'Une seule mesure par case à ce pas de temps : rien à agréger' : '';
      settings.cap.disabled = !power;
      const width = chartWidth();
      const market = renderMarket(step, width);
      renderTension(width);
      renderBattery(width);
      const co2 = metric === 'co2';
      if (co2 && !state.co2 && !state.co2Error) loadCo2();
      renderCompare(width, { view, cap, agg, step, metric });
      decomposition.render();
      renderChosen();
      offers.render();
      renderTestOffers();
      renderAlt();
      if (state.priced && !bForm.dataset.coverageFor) { bForm.dataset.coverageFor = '1'; renderCoverage(); }
      renderKpis(kpisEl, priceKpisEl, summarize(state.points), market, market && tariffSummary(), currentTariff());
      syncEmpty();
      for (const r of unitRadios) r.checked = r.value === metric;
      const source = power ? state.points : co2 ? state.co2 : state.priced;
      renderCo2Note(co2 && Boolean(source));
      if (!source) {
        state.chart = null;
        exportsEl.hidden = true;
        chartEl.replaceChildren(co2 ? co2Placeholder() : placeholder(state.priceError || 'Chargement des prix de marché…'));
        return;
      }
      const rows = aggregate(source, { agg, cap, step, metric });
      // Vue « long » : histogrammes en marge (moyenne par créneau, total ou moyenne par jour), calculés
      // sur la moyenne des mesures même si l'agrégation affichée est le maximum
      const marginRows = power && agg !== 'mean' ? aggregate(state.points, { agg: 'mean', step, metric }) : rows;
      state.chart = view === 'month' ? monthHeatmap(rows, { cap: power ? cap : 0, width })
        : longHeatmap(rows, { cap: power ? cap : 0, width, margins: marginals(marginRows) });
      chartEl.replaceChildren(state.chart);
      exportsEl.hidden = false;
    },
  };
  exportsEl.addEventListener('click', (e) => {
    const kind = e.target.dataset.export;
    if (!kind || !state.chart) return;
    const name = `${state.filePrefix}-${new Date().toISOString().slice(0, 10)}`;
    if (kind === 'png') exportPng(state.chart, `${name}.png`);
    if (kind === 'svg') exportSvg(state.chart, `${name}.svg`);
    if (kind === 'csv') exportCsv(toCsv(state.points), `${name}.csv`);
  });
  return panel;
}

const panel = makePanel(document.getElementById('result'));

// ---------- Chargement des données : compteur Linky ou fichier, réduit à une ligne une fois les données affichées ----------
const sourceEl = document.getElementById('source');
const sourceBody = document.getElementById('source-body');
const sourceText = sourceEl.querySelector('[data-source-text]');
const sourceToggle = sourceEl.querySelector('[data-source-toggle]');
const sourceKinds = [...sourceEl.querySelectorAll('input[name=source-kind]')];
const apiForm = document.getElementById('api-form');
const csvForm = document.getElementById('csv-form');

function openSource(open) {
  const hadFocus = sourceBody.contains(document.activeElement);
  sourceBody.hidden = !open;
  sourceToggle.setAttribute('aria-expanded', String(open));
  sourceToggle.textContent = open ? 'Fermer' : 'Changer les données';
  if (!open && hadFocus) sourceToggle.focus();
}
sourceToggle.addEventListener('click', () => openSource(sourceBody.hidden));

function selectSource(kind) {
  for (const r of sourceKinds) r.checked = r.value === kind;
  apiForm.hidden = kind !== 'api';
  csvForm.hidden = kind !== 'file';
  history.replaceState(null, '', kind === 'file' ? '#import' : '#api');
}
for (const r of sourceKinds) r.addEventListener('change', () => selectSource(r.value));

const apiStatus = statusLine(apiForm.querySelector('[data-status]'));
const csvStatus = statusLine(csvForm.querySelector('[data-status]'));

/** Affiche de nouvelles mesures et replie le chargement ; seul un avertissement garde sa couleur dans la ligne restante. */
function showData(points, options) {
  panel.setPoints(points, options);
  sourceEl.querySelector('[data-source-summary]').hidden = false;
  openSource(false);
}
function summarizeSource(msg, kind = '') {
  sourceText.textContent = msg;
  sourceText.dataset.kind = kind === 'error' ? 'error' : '';
}

// ---------- Compteur Linky (API) ----------
(function initApiForm() {
  const saved = store.get(STORE_KEY, {});
  apiForm.prm.value = saved.prm ?? '';
  apiForm.token.value = saved.token ?? '';
  apiForm.remember.checked = Boolean(saved.prm);
  // Les anciennes URL de Worker Cloudflare (bloqué par conso.boris.sh) sont ignorées
  const savedProxy = saved.proxy && !/workers\.dev/.test(saved.proxy) ? saved.proxy : '';
  apiForm.proxy.value = savedProxy || ENV_PROXY;
  apiForm.querySelector('[data-toggle-token]').addEventListener('click', () => {
    apiForm.token.type = apiForm.token.type === 'password' ? 'text' : 'password';
  });
})();

// ---------- Étapes : 1. le couple PRM + token, 2. la période proposée d'après l'historique et les appels restants ----------
const rangeEl = apiForm.querySelector('[data-range]');
const historyEl = apiForm.querySelector('[data-history]');
const budgetEl = apiForm.querySelector('[data-budget]');
const eraseBtn = apiForm.querySelector('[data-history-erase]');
const goBtn = apiForm.querySelector('[data-go]');
const frDay = (d) => d.split('-').reverse().join('/');
const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`;
const credentials = () => ({ prm: apiForm.prm.value.trim(), token: apiForm.token.value.trim(), proxy: apiForm.proxy.value.trim() });
/** Compteur de l'étape 2 : { prm, token, proxy, known, history, budget, plage }, ou null à l'étape 1. */
let meter = null;
let meterRequest = 0;

function backToStep1() {
  meterRequest += 1; // une réponse encore attendue ne concerne plus ce couple
  meter = null;
  apiStatus('');
  rangeEl.hidden = rangeEl.disabled = true;
  goBtn.textContent = 'Continuer';
  goBtn.disabled = false;
}

/** Lit l'historique du relais et les appels restants pour le couple saisi, puis affiche l'étape 2. */
async function loadMeter({ keepRange = false } = {}) {
  const c = credentials();
  const id = ++meterRequest;
  const [history, budget] = await Promise.all([fetchHistory({ ...c, baseUrl: c.proxy }), fetchBudget({ prm: c.prm, baseUrl: c.proxy })]);
  if (id !== meterRequest) return false;
  const today = new Date().toLocaleDateString('sv-SE'); // AAAA-MM-JJ en heure locale
  meter = { ...c, history, budget,
    known: { ...loadedDays(c.prm), ...finalDays(history) },
    plage: history?.plage_api ?? { debut: apiRange(today, 730).dateDebut, fin: today } };
  rangeEl.hidden = rangeEl.disabled = false;
  goBtn.textContent = 'Afficher';
  const oldest = Object.keys(meter.known).sort()[0];
  apiForm.start.min = apiForm.end.min = oldest < meter.plage.debut ? oldest : meter.plage.debut;
  apiForm.start.max = apiForm.end.max = previousDay(meter.plage.fin);
  showHistory();
  if (keepRange) showRange(); else proposePeriod();
  return true;
}

/** Remplit les dates avec la plus longue période affichable aujourd'hui. */
function proposePeriod() {
  const { known, plage, budget } = meter;
  // Sans relais qui compte les appels : 3 au plus, la limite de conso.boris.sh
  const range = proposeRange(known, plage, budget?.possible ?? 3) ?? apiRange(plage.fin, 7);
  apiForm.start.value = range.dateDebut;
  apiForm.end.value = previousDay(range.dateFin);
  showRange();
}

function showHistory() {
  const { history } = meter;
  const stored = Object.keys(history?.jours ?? {}).filter((d) => history.jours[d]).sort();
  eraseBtn.hidden = !Object.keys(history?.jours ?? {}).length;
  if (!history) historyEl.textContent = "Ce relais ne garde pas d'historique : seuls les jours chargés dans ce navigateur sont connus.";
  else if (!stored.length) historyEl.textContent = 'Aucune mesure enregistrée sur le relais pour ce couple PRM et token.';
  else {
    const holes = countDays(stored[0], nextDay(stored.at(-1))) - stored.length;
    historyEl.textContent = `Déjà enregistré sur le relais : ${plural(stored.length, 'jour')}, du ${frDay(stored[0])} au ${frDay(stored.at(-1))}${holes ? ` (${plural(holes, 'jour')} sans mesure ou à charger entre les deux)` : ''}.`;
  }
}

/** Dit ce que coûte la période choisie, au regard des appels restants. */
function showRange() {
  const { known, budget, plage } = meter;
  const start = apiForm.start.value; const end = apiForm.end.value;
  const wrong = start && end && start > end;
  apiForm.end.setCustomValidity(wrong ? 'La fin doit être après le début.' : '');
  if (!start || !end || wrong) { budgetEl.textContent = wrong ? 'La fin doit être après le début.' : 'Choisis un début et une fin.'; budgetEl.dataset.kind = 'error'; return; }
  const dateFin = nextDay(end);
  const total = countDays(start, dateFin);
  const calls = missingChunks(known, start, dateFin).length;
  let toLoad = 0;
  for (let d = start; d < dateFin; d = nextDay(d)) if (!(d in known)) toLoad += 1;
  const parts = [`Période de ${plural(total, 'jour')} : ${!toLoad ? "tout est déjà chargé, aucun appel à l'API"
    : `${toLoad === total ? 'tout est' : `${plural(toLoad, 'jour')} ${toLoad > 1 ? 'sont' : 'est'}`} à demander à l'API, en ${plural(calls, 'appel')}`}.`];
  if (budget) {
    const { possible, pause_s: pause, prm, relais, visiteur } = budget;
    if (pause) parts.push(`Les appels sont suspendus par précaution pendant encore ${Math.ceil(pause / 3600)} h.`);
    else parts.push(`Appels restants aujourd'hui : ${+possible}${possible === prm?.restant ? ` sur ${+prm.limite} pour ce PRM`
      : relais.restant <= visiteur.restant ? ' pour tout le site' : ' pour ta connexion'}.`);
    if (toLoad && calls > possible) {
      parts.push(possible ? "Les jours les plus récents seront chargés d'abord, le reste un autre jour."
        : `${toLoad < total ? "Seuls les jours déjà enregistrés s'afficheront" : 'Rien à afficher pour cette période aujourd’hui'}. Tu peux aussi passer par l'<a href="#import" data-go-import>import d'un fichier Enedis</a>.`);
    }
  }
  if (start < plage.debut && toLoad) parts.push(`L'API ne remonte sans doute pas avant le ${frDay(plage.debut)}.`);
  budgetEl.innerHTML = parts.join(' ');
  budgetEl.dataset.kind = budget && toLoad && calls > budget.possible ? 'error' : '';
}

budgetEl.addEventListener('click', (e) => {
  if (!e.target.closest('[data-go-import]')) return;
  e.preventDefault();
  selectSource('file');
});
for (const name of ['prm', 'token', 'proxy']) apiForm[name].addEventListener('input', backToStep1);
for (const name of ['start', 'end']) apiForm[name].addEventListener('change', showRange);
apiForm.querySelector('[data-range-reset]').addEventListener('click', proposePeriod);
/** Après une comparaison : ce qu'il reste d'appels a pu changer. */
const refreshBudget = () => (meter ? loadMeter({ keepRange: true }) : null);

eraseBtn.addEventListener('click', async () => {
  const { prm, token, proxy } = meter;
  if (!window.confirm(`Effacer du relais, et de ce navigateur, toutes les mesures enregistrées pour le PRM ${prm} ? Les recharger demandera de nouveaux appels, 21 jours par jour au plus.`)) return;
  eraseBtn.disabled = true;
  try {
    await eraseHistory({ prm, token, baseUrl: proxy });
    store.set(DAYS_KEY + prm, null);
    cache.set(DAYS_KEY + prm, null);
    if (await loadMeter()) apiStatus('Historique effacé du relais et de ce navigateur.', 'ok');
  } catch (err) {
    apiStatus(err.message, 'error');
  } finally {
    eraseBtn.disabled = false;
  }
});

function saveSettings() {
  const { prm, token, proxy } = credentials();
  const { cap } = store.get(STORE_KEY, {}); // plafond de la carte, enregistré quand il est choisi
  store.set(STORE_KEY, apiForm.remember.checked ? { prm, token, cap, proxy } : { cap, proxy });
  if (!apiForm.remember.checked) forgetDays();
}

/** Étape 1 : vérifie le couple sans appeler conso.boris.sh, puis propose une période. */
async function openMeter() {
  const { prm, token } = credentials();
  const prms = tokenPrms(token);
  if (prms && !prms.includes(prm)) {
    apiStatus("Ce token ne donne pas accès à ce PRM : vérifie les deux, ou refais le consentement sur conso.boris.sh.", 'error');
    return;
  }
  goBtn.disabled = true;
  apiStatus('Lecture de l’historique et des appels restants…', '', [0, 1]);
  if (!await loadMeter()) return; // le couple a changé entre-temps
  goBtn.disabled = false;
  apiStatus('');
}

apiForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  saveSettings();
  if (!meter) { openMeter(); return; }

  const { prm, token, proxy } = meter;
  const dateDebut = apiForm.start.value;
  const dateFin = nextDay(apiForm.end.value);
  goBtn.disabled = true;
  try {
    const { points, origin, partial } = await fetchCurve({ prm, token, proxy, dateDebut, dateFin, onStatus: apiStatus });
    showData(points, { kind: 'api', label: `PRM ${prm}` });
    const message = `${points.length} mesures (du ${frDay(dateDebut)} au ${frDay(previousDay(dateFin))})${origin}.`;
    summarizeSource(`PRM ${prm} : ${message}`, partial ? 'error' : '');
    apiStatus(message, partial ? 'error' : 'ok');
  } catch (err) {
    apiStatus(err.message, 'error');
  } finally {
    goBtn.disabled = false;
    refreshBudget();
  }
});
if (apiForm.prm.value && apiForm.token.value) openMeter(); // couple mémorisé : l'étape 2 s'ouvre d'elle-même

// ---------- Fichier et données d'exemple ----------
let fileShown = false; // la ligne de résumé décrit le fichier dont la lecture vient d'aboutir
bindFileImport(csvForm.file, {
  onPoints: (points, name) => { showData(points, { kind: 'file', label: name }); fileShown = true; },
  onStatus: (msg, kind) => {
    csvStatus(msg, kind);
    if (fileShown) summarizeSource(msg, kind);
    fileShown = false;
  },
});
// Permet de reprendre le même fichier après avoir affiché d'autres données
csvForm.file.addEventListener('click', () => { csvForm.file.value = ''; });
sourceEl.querySelector('[data-demo]').addEventListener('click', () => {
  showData(demoPoints(), { kind: 'file', demo: true, label: 'Exemple' });
  summarizeSource("Données d'exemple fictives (365 jours).");
});

// ---------- Rendu initial et redimensionnement ----------
let resizeTimer;
let lastWidth = window.innerWidth;
window.addEventListener('resize', () => {
  if (window.innerWidth === lastWidth) return;
  lastWidth = window.innerWidth;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => panel.render(), 200);
});
// Au retour de la documentation, on redessine : des données ont pu arriver, ou la largeur changer, entre-temps
keepAppAcrossPages({ onReturn: () => panel.render() });

selectSource(location.hash === '#import' ? 'file' : 'api');
if (new URLSearchParams(location.search).has('demo')) sourceEl.querySelector('[data-demo]').click();
