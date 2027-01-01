// Saisie d'un tarif : option, prix et plages d'heures creuses (une ligne par plage, avec la journée dessinée).
// Même composant pour « Mon tarif » (onglet Coût) et pour le tarif testé (onglet Batterie).
// La valeur est un objet de textes { kind, base, hp, hc, ranges }, tel qu'il est gardé sur l'appareil ;
// `rules` s'y ajoute pour un tarif à règles (cf. tariff-rules.js).
import { mountRulesForm } from './rules-form.js';
import { DEFAULT_RANGES, formatRanges, hcMinutesPerDay, hcSegments, normalizeTariff, parseRanges } from './tariff.js';
import { toRules } from './tariff-rules.js';

const HTML = `
  <label data-f="kind">Option tarifaire <select name="kind">
    <option value="base">Base (un seul prix)</option>
    <option value="hchp">Heures creuses / heures pleines</option>
    <option value="rules">Plusieurs prix ou règles</option>
  </select></label>
  <label data-f="base">Prix du kWh (€ TTC) <input name="base" inputmode="decimal" autocomplete="off" placeholder="ex. 0,1952" /></label>
  <label data-f="hp">Heures pleines (€/kWh TTC) <input name="hp" inputmode="decimal" autocomplete="off" placeholder="ex. 0,2146" /></label>
  <label data-f="hc">Heures creuses (€/kWh TTC) <input name="hc" inputmode="decimal" autocomplete="off" placeholder="ex. 0,1696" /></label>
  <div class="hc-ranges" data-f="ranges" role="group" aria-label="Plages d'heures creuses">
    <span class="hc-title">Plages d'heures creuses</span>
    <div class="hc-rows"></div>
    <button type="button" class="ghost small" data-add>+ Ajouter une plage</button>
    <div data-strip></div>
    <small data-help></small>
  </div>
  <div class="rules-form" data-f="rules"></div>`;

const FIELDS = ['kind', 'base', 'hp', 'hc'];

/** Journée de 24 h dessinée : heures creuses en bleu. */
export function rangesStrip(ranges) {
  const el = document.createElement('div');
  el.className = 'hc-strip';
  const h = hcMinutesPerDay(ranges) / 60;
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', `Heures creuses : ${formatRanges(ranges)}`);
  const bar = document.createElement('div');
  bar.className = 'bar';
  for (const [a, b] of hcSegments(ranges)) {
    const i = document.createElement('i');
    i.style.left = `${(a / 1440) * 100}%`; i.style.width = `${((b - a) / 1440) * 100}%`;
    bar.append(i);
  }
  const ticks = document.createElement('div');
  ticks.className = 'ticks';
  for (const t of [0, 6, 12, 18, 24]) { const s = document.createElement('span'); s.textContent = `${t} h`; ticks.append(s); }
  const note = document.createElement('small');
  note.textContent = `${h.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} h d'heures creuses par jour (en bleu), les mêmes tous les jours.`;
  el.append(bar, ticks, note);
  return el;
}

/** Monte la saisie dans `el` ; `onChange(raw)` à chaque modification. */
export function mountTariffForm(el, { onChange }) {
  el.innerHTML = HTML;
  const field = (name) => el.querySelector(`[name=${name}]`);
  const rowsEl = el.querySelector('.hc-rows');
  let rules = null; // tarif à règles en cours, même incomplet
  const rulesForm = mountRulesForm(el.querySelector('.rules-form'), { onChange(t) { rules = t; changed(); } });
  let only = null; // champs affichés, quelle que soit l'option (null : selon l'option)

  const rangesText = () => [...rowsEl.children].map((r) => [...r.querySelectorAll('input')].map((i) => i.value).join('-')).join(' ; ');
  const read = () => ({ ...Object.fromEntries(FIELDS.map((k) => [k, field(k).value.trim()])), ranges: rangesText(), ...(rules ? { rules } : {}) });
  const number = (text) => { const v = Number(String(text).trim().replace(',', '.')); return text && Number.isFinite(v) ? v : null; };
  /** Premier passage à « Plusieurs prix ou règles » : on part de l'option déjà saisie. */
  function startRules() {
    const r = read();
    const from = normalizeTariff({ kind: 'hchp', hp: number(r.hp), hc: number(r.hc), ranges: r.ranges }) ?? normalizeTariff({ kind: 'base', base: number(r.base) });
    rules = from ? toRules(from) : { kind: 'rules', dayStart: 0, rules: [{ label: 'Heures creuses', when: { ranges: parseRanges(DEFAULT_RANGES) }, price: null }], label: 'Heures pleines', price: null };
    rulesForm.set(rules);
  }

  function addRow(start = '', end = '') {
    const row = document.createElement('div');
    row.className = 'hc-row';
    row.innerHTML = '<span>de</span><input type="time" aria-label="Début des heures creuses" /><span>à</span><input type="time" aria-label="Fin des heures creuses" /><button type="button" class="ghost small" aria-label="Retirer cette plage" title="Retirer cette plage">✕</button>';
    const [a, b] = row.querySelectorAll('input');
    a.value = start; b.value = end;
    row.querySelector('button').addEventListener('click', () => { row.remove(); changed(); });
    rowsEl.append(row);
  }
  function refresh() {
    const { kind, ranges } = read();
    if (kind === 'rules' && !rules) startRules();
    const shown = only ?? (kind === 'rules' ? ['kind', 'rules'] : kind === 'hchp' ? ['kind', 'hp', 'hc', 'ranges'] : ['kind', 'base']);
    for (const f of el.querySelectorAll('[data-f]')) f.hidden = !shown.includes(f.dataset.f);
    for (const b of rowsEl.querySelectorAll('button')) b.hidden = rowsEl.children.length < 2;
    const parsed = parseRanges(ranges);
    el.querySelector('[data-strip]').replaceChildren(...(parsed ? [rangesStrip(parsed)] : []));
    const help = el.querySelector('[data-help]');
    help.classList.toggle('error', !parsed);
    help.textContent = parsed ? '' : 'Indique le début et la fin de chaque plage (deux heures différentes).';
  }
  function changed() { refresh(); onChange(read()); }

  el.querySelector('[data-add]').addEventListener('click', () => { addRow('12:30', '14:30'); changed(); });
  el.addEventListener('input', changed);

  const api = {
    read,
    /** Remplit la saisie ; les lignes en cours d'édition ne sont pas reconstruites si rien ne change. */
    set(raw) {
      for (const k of FIELDS) { const v = raw[k] ?? (k === 'kind' ? 'base' : ''); if (field(k).value !== v) field(k).value = v; }
      rules = raw.rules ?? null;
      if (rules) rulesForm.set(rules);
      const text = raw.ranges || DEFAULT_RANGES;
      if (!rowsEl.children.length || text !== rangesText()) {
        rowsEl.replaceChildren();
        const parsed = parseRanges(text);
        if (parsed) for (const r of parsed) addRow(...formatRanges([r]).split('-')); else addRow();
      }
      refresh();
    },
    /** Limite les champs affichés, ou null pour suivre l'option choisie. */
    show(fields) { only = fields; refresh(); },
  };
  return api;
}
