// Bloc « Décomposer la consommation » : appareils mesurés, courbe explicative, résultats.
// Les calculs sont dans decompose.js, les graphiques dans charts.js.
import { isoDay } from './data.js';
import { bindFileImport } from './import-form.js';
import { COOLING_FROM, decompose, decompositionCsv, demoDevice, demoTemperature, partsByPeriod, partsBySlot } from './decompose.js';
import { statusLine } from './progress.js';
import { DEPARTMENTS, fetchTemperature } from './temperature.js';
import { priceRange } from './prices.js';
import { PART_COLORS, exportCsv, partsPeriodChart, partsProfileChart, signalScatter } from './charts.js';

const MAX_DEVICES = PART_COLORS.device.length;
const DEPT_KEY = 'optiwatt.departement';
const LABELS = { heat: 'Lié au froid (chauffage…)', cool: 'Lié à la climatisation', signal: 'Lié au signal', rest: 'Reste' };
const fmt = (n, d = 0) => n.toLocaleString('fr-FR', { maximumFractionDigits: d, minimumFractionDigits: d });
const dmy = (iso) => iso.split('-').reverse().join('/');
const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`;

/**
 * @param {HTMLElement} root section issue du index.html
 * @param {{ store: object, cache: object, getState: () => { points: object[]|null, demo: boolean, filePrefix: string }, width: () => number, isShown: () => boolean }} ctx
 * @returns {{ render: () => void, reset: () => void }} reset = d'autres mesures ont été chargées
 */
export function mountDecompose(root, { store, cache, getState, width, isShown }) {
  const $ = (name) => root.querySelector(`[data-d-${name}]`);
  const deviceInput = $('device-file');
  const signalInput = $('signal-file');
  const source = $('source');
  const dept = $('dept');
  const threshold = $('threshold');
  const cooling = $('cooling'); // seuil de climatisation : '' = cherché, 'none' = pas de climatisation
  const devices = []; // { id, name, points }
  let importId = 0;
  let file = null; // courbe importée { name, points }
  let temperature = null; // { key, points }
  let temperatureError = '';
  let pending = null; // clé de la demande de température en cours
  let last = null; // dernier résultat { deps, result }

  const deviceStatus = statusLine($('device-status'));
  const signalStatus = statusLine($('signal-status'));

  dept.append(new Option('À choisir', ''), ...DEPARTMENTS.map((d) => new Option(`${d.code} · ${d.name}`, d.code)));
  dept.value = store.get(DEPT_KEY, '');
  if (dept.selectedIndex < 0) dept.value = '';
  threshold.append(new Option('Automatique', ''), ...Array.from({ length: 11 }, (_, i) => new Option(`${i + 10} °C`, String(i + 10))));
  cooling.append(new Option('Automatique', ''), ...Array.from({ length: 10 }, (_, i) => new Option(`${i + 18} °C`, String(i + 18))), new Option('Pas de climatisation', 'none'));

  // ---------- Appareils mesurés ----------
  // Chaque choix de fichier ajoute un appareil ; « Corriger la lecture » remplace celui du dernier fichier.
  deviceInput.addEventListener('change', () => { if (deviceInput.files.length) importId += 1; });
  bindFileImport(deviceInput, {
    onPoints: (points, name) => {
      const found = devices.find((d) => d.id === importId);
      if (found) found.points = points;
      else devices.push({ id: importId, name: name.replace(/\.[a-z]{2,4}$/i, ''), points });
      renderDevices();
      render();
    },
    onStatus: deviceStatus,
  });
  function hideCorrection(input) {
    const box = input.closest('label').nextElementSibling;
    if (box?.classList.contains('import-fix')) box.hidden = true;
  }
  function renderDevices() {
    $('devices').replaceChildren(...devices.map((d, i) => {
      const li = document.createElement('li');
      const dot = document.createElement('i');
      dot.style.background = PART_COLORS.device[i];
      const name = document.createElement('input');
      name.value = d.name;
      name.setAttribute('aria-label', "Nom de l'appareil");
      name.addEventListener('change', () => { d.name = name.value.trim() || `Appareil ${i + 1}`; name.value = d.name; last = null; render(); });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'ghost small';
      remove.textContent = 'Retirer';
      remove.setAttribute('aria-label', `Retirer ${d.name}`);
      remove.addEventListener('click', () => {
        devices.splice(devices.indexOf(d), 1);
        if (d.id === importId) { deviceInput.value = ''; hideCorrection(deviceInput); deviceStatus(''); }
        renderDevices();
        render();
      });
      li.append(dot, name, remove);
      return li;
    }));
    deviceInput.disabled = devices.length >= MAX_DEVICES;
  }

  // ---------- Courbe explicative ----------
  const isFile = () => source.value === 'temperature-file' || source.value === 'signal-file';
  const isTemperature = () => source.value === 'temperature' || source.value === 'temperature-file';
  function syncSource() {
    $('dept-wrap').hidden = source.value !== 'temperature' || getState().demo;
    $('signal-file-wrap').hidden = !isFile();
    if (!isFile()) hideCorrection(signalInput);
    for (const name of ['threshold-wrap', 'cooling-wrap', 'cooling-hint']) $(name).hidden = !isTemperature();
  }
  source.addEventListener('change', () => {
    // un fichier de température et un autre signal ne se remplacent pas l'un l'autre
    file = null; signalInput.value = ''; hideCorrection(signalInput); signalStatus('');
    temperatureError = '';
    syncSource();
    render();
  });
  dept.addEventListener('change', () => { store.set(DEPT_KEY, dept.value || null); temperatureError = ''; render(); });
  threshold.addEventListener('change', () => render());
  cooling.addEventListener('change', () => render());
  bindFileImport(signalInput, {
    signal: true,
    onPoints: (points, name) => { file = { name, points }; render(); },
    onStatus: signalStatus,
  });

  /** Température du département sur la période affichée : la série, ou null tant qu'elle n'est pas chargée. */
  function departmentSeries({ points, demo }) {
    const { debut, fin } = priceRange(points);
    const key = demo ? `demo|${debut}|${fin}` : `optiwatt.temperature|${dept.value}|${debut}|${fin}`;
    if (temperature?.key === key) return temperature.points;
    if (demo) { temperature = { key, points: demoTemperature(points) }; return temperature.points; }
    const saved = cache.get(key);
    if (saved) { temperature = { key, points: saved.map(([t, v, estimated]) => ({ t: new Date(t), v, estimated: Boolean(estimated) })) }; return temperature.points; }
    if (temperatureError) return null;
    if (pending === key) return null;
    pending = key;
    const onProgress = (done, total) => { if (pending === key) signalStatus('Chargement des températures…', '', [done, total]); };
    fetchTemperature({ code: dept.value, debut, fin, onProgress }).then(({ points: series, partial }) => {
      if (pending !== key) return;
      pending = null;
      temperature = { key, points: series, partial };
      if (series.length && !partial) cache.set(key, series.map((p) => [p.t.getTime(), p.v, +Boolean(p.estimated)]));
      signalStatus('');
      render();
    }, (err) => {
      if (pending !== key) return;
      pending = null;
      temperatureError = err.message;
      signalStatus(err.message, 'error');
    });
    return null;
  }

  function currentSignal(state) {
    const limits = { threshold: threshold.value ? +threshold.value : null, cooling: cooling.value === 'none' ? false : cooling.value ? +cooling.value : null };
    if (isFile()) return file && { kind: isTemperature() ? 'temperature' : 'signal', points: file.points, ...limits };
    if (source.value !== 'temperature' || !(dept.value || state.demo)) return null;
    const points = departmentSeries(state);
    return points && { kind: 'temperature', points, ...limits };
  }

  // ---------- Exemple ----------
  $('demo').addEventListener('click', () => {
    importId += 1;
    devices.splice(0, devices.length, { id: importId, name: 'Chauffe-eau', points: demoDevice(getState().points) });
    source.value = 'temperature';
    file = null;
    deviceStatus('Appareil et température fictifs.', 'ok');
    signalStatus('');
    renderDevices();
    syncSource();
    render();
  });

  // ---------- Résultats ----------
  /** Ce que l'estimation dit, ou pourquoi elle ne dit rien. */
  function modelNote({ model, days }) {
    if (!model) return null;
    const what = isTemperature() ? 'la température' : 'ce signal';
    const official = source.value === 'temperature' && !getState().demo;
    const latest = !official ? '' : temperature?.partial
      ? " Les températures officielles sont publiées au début du mois suivant, et Open-Meteo, qui complète les dernières semaines, n'a pas répondu : recharge la page plus tard ou importe un fichier de température."
      : ' Pour les jours sans température, importe un fichier.';
    const estimated = official ? (temperature?.points ?? []).filter((p) => p.estimated) : [];
    const completed = estimated.length
      ? ` Les températures officielles ne sont pas encore publiées à partir du ${dmy(isoDay(new Date(estimated[0].t.getTime() - 1)))} : ${plural(estimated.length, 'jour')} estimé${estimated.length > 1 ? 's' : ''} avec Open-Meteo.` : '';
    const text = {
      none: `Aucune valeur ${isTemperature() ? 'de température' : 'du signal'} sur la période affichée.${latest}`,
      short: `Pas assez de jours pour estimer l'effet de ${what} : ${model.days} jour${model.days > 1 ? 's complets' : ' complet'} en commun, il en faut ${model.needed}.${latest}`,
      unrelated: `Pas de lien net entre ta consommation et ${what} : aucune part ne lui est attribuée.`,
      constant: "Ce signal est presque identique tous les jours aux mêmes heures : impossible de distinguer son effet de tes habitudes. S'il s'agit de la consommation d'un appareil, ajoute-le plutôt comme appareil mesuré.",
      opposite: 'Ta consommation baisse quand ce signal monte : aucune part ne lui est attribuée.',
    }[model.problem];
    const { fit } = model;
    if (text) return { text, kind: 'error' };
    const partial = model.known < 0.999 ? ` Calcul limité aux ${days} jours où ${isTemperature() ? 'la température' : 'le signal'} est connu${isTemperature() ? 'e' : ''}.${latest}` : '';
    if (!isTemperature()) {
      return { text: `Quand le signal augmente de 1, ta puissance augmente d'environ ${fmt(fit.slope, Math.abs(fit.slope) < 10 ? 2 : 0)} W. Il explique ${fmt(fit.r2 * 100)} % des variations de consommation à heure égale. Sa part est comptée à partir de son niveau le plus bas (${fmt(fit.floor, 1)}).${partial}` };
    }
    const bits = [];
    if (fit.heat) bits.push(`Sous ${fmt(fit.heat.limit, 1)} °C, chaque degré de moins ajoute environ ${fmt(fit.heat.slope, 1)} kWh par jour.`);
    if (fit.cool) bits.push(`Au-dessus de ${fmt(fit.cool.limit, 1)} °C, chaque degré de plus ajoute environ ${fmt(fit.cool.slope, 1)} kWh par jour.`);
    const without = fit.heat && fit.cool ? 'chauffage ni climatisation' : fit.heat ? 'chauffage' : 'climatisation';
    bits.push(`Un jour sans ${without}, tu consommes environ ${fmt(fit.base, 1)} kWh${devices.length ? ', appareils mesurés déduits' : ''}.`);
    bits.push(`La température explique ${fmt(fit.r2 * 100)} % des variations d'un jour à l'autre.`);
    return {
      text: bits.join(' ') + completed + partial,
      warning: [fit.heat?.assumed ? `La période compte trop peu de jours doux pour trouver le seuil de chauffage : ${fmt(fit.heat.limit)} °C est supposé, et la part du chauffage en dépend beaucoup. Charge une période avec des jours au-dessus de 18 °C, ou choisis le seuil toi-même.` : '',
        fit.cool?.assumed ? `Presque tous les jours de la période sont chauds : le seuil de climatisation (${fmt(fit.cool.limit)} °C) est supposé. Charge une période avec des jours plus doux, ou choisis le seuil toi-même.` : ''].filter(Boolean).join(' '),
    };
  }

  /** Chauffage et climatisation figurent toujours dans le tableau : lignes de ceux qui ne sont pas comptés, avec la raison. */
  function missingParts({ model }) {
    if (!isTemperature() || !model?.fit) return [];
    const { fit, scatter } = model;
    const row = (key, why, kWh = null) => ({ key, name: LABELS[key], color: PART_COLORS[key], kWh, share: kWh, why });
    const rows = [];
    if (!fit.heat) rows.push(row('heat', 'non détectée : pas de hausse nette les jours froids'));
    if (!fit.cool && fit.coolProblem !== 'off') {
      rows.push(!scatter.some((d) => d.x > (+cooling.value || COOLING_FROM)) ? row('cool', 'aucun jour chaud dans la période', 0)
        : fit.coolProblem === 'mild' ? row('cool', 'non mesurable : trop peu de jours chauds')
          : row('cool', `non détectée : pas de hausse nette ${cooling.value ? `au-dessus de ${cooling.value} °C` : 'les jours chauds'}`));
    }
    return rows;
  }

  function renderTable(series, total) {
    const table = document.createElement('table');
    table.innerHTML = '<thead><tr><th>Part</th><th class="num">Énergie</th><th class="num">Du total</th><th>Origine</th></tr></thead><tbody></tbody>';
    const origin = { device: 'mesurée', rest: 'non attribuée' };
    for (const p of series) {
      const tr = document.createElement('tr');
      const cells = [p.name, p.kWh == null ? '–' : `${p.margin ? '≈ ' : ''}${fmt(p.kWh, total < 100 ? 1 : 0)} kWh`, p.share == null ? '–' : `${fmt(p.share * 100)} %`,
        p.why ?? origin[p.key] ?? `estimée, à ± ${fmt(p.margin, p.margin < 10 ? 1 : 0)} kWh`];
      cells.forEach((text, i) => {
        const td = document.createElement('td');
        if (i === 1 || i === 2) td.className = 'num';
        if (!i) { const dot = document.createElement('span'); dot.className = 'dot'; dot.style.background = p.color; td.append(dot); }
        td.append(text);
        tr.append(td);
      });
      table.querySelector('tbody').append(tr);
    }
    $('table').replaceChildren(table);
  }

  function setNote(el, text, kind = '') { el.hidden = !text; el.textContent = text ?? ''; el.dataset.kind = kind; }

  function compute(state) {
    const signal = currentSignal(state);
    const deps = [state.points, signal?.points, signal?.kind, signal?.threshold, signal?.cooling, ...devices.map((d) => d.points)];
    if (!last || last.deps.length !== deps.length || deps.some((d, i) => d !== last.deps[i])) {
      last = { deps, result: devices.length || signal ? decompose(state.points, devices, signal) : undefined };
    }
    return last.result;
  }

  function named(result) {
    let d = 0;
    return result.parts.map((p) => (p.key === 'device'
      ? { ...p, name: devices[d].name, color: PART_COLORS.device[d++] }
      : { ...p, name: p.key === 'rest' && result.parts.length === 1 ? 'Consommation' : LABELS[p.key], color: PART_COLORS[p.key] }));
  }

  function render() {
    const state = getState();
    root.hidden = !state.points;
    if (!state.points) return;
    $('demo').hidden = !state.demo;
    syncSource();
    const box = $('result');
    if (!isShown()) return; // redessiné à l'ouverture de l'onglet
    const result = compute(state);
    box.hidden = result === undefined;
    if (result === undefined) return;
    const content = $('content');
    content.hidden = !result;
    if (!result) {
      setNote($('period'), 'Aucune mesure commune entre ta consommation et les appareils ajoutés : vérifie que les fichiers couvrent la même période.', 'error');
      setNote($('model'), ''); setNote($('warning'), '');
      return;
    }
    const series = named(result);
    const note = modelNote(result);
    setNote($('period'), `Sur ${plural(result.days, 'jour')}, du ${dmy(result.from)} au ${dmy(result.to)} : ${fmt(result.totalKWh, result.totalKWh < 100 ? 1 : 0)} kWh au total.`
      + (result.rows.length < 0.999 * state.points.length && devices.length && !(result.model?.known < 0.999) ? ' Seules les mesures communes à tous les appareils sont prises en compte.' : ''));
    setNote($('model'), note?.text, note?.kind);
    setNote($('warning'), [
      note?.warning,
      result.over > 0.05 ? `Sur ${fmt(result.over * 100)} % des mesures, les appareils consomment plus que le compteur : vérifie l'unité et l'heure de leurs fichiers.` : '',
    ].filter(Boolean).join(' '));
    const order = ['device', 'heat', 'cool', 'signal', 'rest'];
    renderTable([...series, ...missingParts(result)].sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)), result.totalKWh);

    const w = width();
    const scatter = result.model?.scatter;
    $('scatter-wrap').hidden = !scatter?.length;
    if (scatter?.length) {
      $('scatter-note').textContent = `Un point par jour${devices.length ? ', appareils mesurés déduits' : ''}.${result.model.problem ? '' : ' Trait : la relation estimée.'}`;
      $('scatter').replaceChildren(signalScatter(scatter, result.model, { width: w, temperature: isTemperature() }));
    }
    const unit = result.days <= 62 ? 'day' : result.days <= 400 ? 'week' : 'month';
    $('unit').textContent = { day: 'par jour', week: 'par semaine', month: 'par mois' }[unit];
    $('periods').replaceChildren(partsPeriodChart(partsByPeriod(result, unit), series, { width: w, unit }));
    $('profile').replaceChildren(partsProfileChart(partsBySlot(result), series, { width: w }));
  }

  $('csv').addEventListener('click', () => {
    if (!last?.result) return;
    exportCsv(decompositionCsv(last.result, named(last.result).map((p) => p.name)), `${getState().filePrefix}-decomposition-${new Date().toISOString().slice(0, 10)}.csv`);
  });

  renderDevices();
  syncSource();
  return {
    render,
    reset() {
      pending = null; // une réponse en cours concerne l'ancienne période
      temperatureError = '';
      signalStatus('');
    },
  };
}
