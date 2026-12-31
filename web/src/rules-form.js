// Tarif à règles : saisie (une carte par règle) et dessin (couleur de chaque heure, prix).
// Le modèle édité est l'objet décrit dans tariff-rules.js ; un prix manquant ou illisible y vaut null.
import { formatRanges, parseRanges } from './tariff.js';
import { normalizeRules, usesSpot } from './tariff-rules.js';

const fmt = (n, d = 0) => n.toLocaleString('fr-FR', { maximumFractionDigits: d, minimumFractionDigits: d });
const DAY_LETTERS = ['L', 'M', 'M', 'J', 'V', 'S', 'D'];
const DAY_NAMES = ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
const MONTH_LETTERS = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
const MONTH_NAMES = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const MONTHS_SHORT = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
const SPOT_OPTIONS = [
  ['', 'Aucune'], ['cheapestHours', 'Heures les moins chères du jour'], ['priciestHours', 'Heures les plus chères du jour'],
  ['dayAbove', 'Jour où le prix moyen dépasse'], ['dayBelow', 'Jour où le prix moyen est sous'],
  ['above', 'Moment où le prix dépasse'], ['below', 'Moment où le prix est sous'],
];

/** « 0,1952 », ou « 1,2 × prix spot + 0,0982 » ; en €/kWh. */
export function priceText(price) {
  if (typeof price === 'number') return `${fmt(price, 4)} €`;
  const add = price.add ?? 0;
  return `${price.spot.toLocaleString('fr-FR', { maximumFractionDigits: 4 })} × prix spot ${add < 0 ? '−' : '+'} ${fmt(Math.abs(add), 4)} €`
    + (price.max != null ? ` (plafond ${fmt(price.max, 4)} €)` : '');
}
/** Description en une phrase, pour les rappels. */
export function rulesLabel(t) {
  const all = [...t.rules, t];
  const nums = all.map((r) => r.price).filter((p) => typeof p === 'number');
  const name = t.name ? `« ${t.name} » : ` : '';
  if (all.length <= 3) return `${name}${all.map((r) => `${r.label[0].toLowerCase()}${r.label.slice(1)} à ${priceText(r.price)}/kWh`).join(', ')}`;
  return `${name}${all.length} prix${nums.length ? `, de ${fmt(Math.min(...nums), 4)} à ${fmt(Math.max(...nums), 4)} €/kWh` : ''}`;
}

// ---------- Dessin ----------

const mix = (a, b, x) => `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * x)).join(' ')})`;
/** Couleur de chaque prix : du bleu (le moins cher) au gris puis à l'orange (le plus cher). */
function priceColors(t) {
  const prices = [...t.rules, t].map((r) => (typeof r.price === 'number' ? r.price : null));
  const known = prices.filter((p) => p != null); const lo = Math.min(...known); const hi = Math.max(...known);
  return prices.map((p) => {
    if (p == null) return '#a78bfa'; // prix qui suit le spot
    const x = hi > lo ? (p - lo) / (hi - lo) : 0.5;
    return x < 0.5 ? mix([59, 130, 246], [214, 211, 209], x * 2) : mix([214, 211, 209], [234, 88, 12], x * 2 - 1);
  });
}
const span = (xs, names, n) => {
  if (xs.length === n) return '';
  const on = (i) => xs.includes(((i + n) % n));
  const starts = xs.filter((i) => !on(i - 1));
  return starts.map((s) => { let e = s; while (on(e + 1)) e++; return e === s ? names[s] : `${names[s]} ${e === s + 1 ? 'et' : 'à'} ${names[e % n]}`; }).join(', ');
};

/** Journées types : même suite de prix heure par heure, regroupées. Les heures choisies chaque jour ne se dessinent pas. */
export function dayPatterns(t) {
  const rules = t.rules.map((r) => ({ ...r.when, hourly: Object.keys(r.when.spot ?? {}).some((k) => !k.startsWith('day')) }));
  const hasDear = rules.some((w) => w.spot?.dayAbove != null || w.spot?.dayBelow != null);
  const colors = rules.some((w) => w.colors) ? [...new Set([t.calendar.default, ...Object.values(t.calendar.days ?? {})])].filter((c) => c != null) : [null];
  const groups = new Map();
  for (const color of colors) {
    for (const dear of hasDear ? [true, false] : [null]) {
      for (let month = 1; month <= 12; month++) {
        for (let day = 1; day <= 7; day++) {
          const segs = [];
          for (let q = 0; q < 96; q++) {
            const minute = q * 15; const before = minute < t.dayStart; // nuit de la journée tarifaire commencée la veille
            const d = before ? ((day + 5) % 7) + 1 : day;
            let i = rules.findIndex((w) => !w.hourly && (!w.months || w.months.includes(month)) && (!(w.days || w.holidays) || w.days?.includes(d))
              && (!w.colors || w.colors.includes(color)) && (w.spot?.dayAbove == null || dear) && (w.spot?.dayBelow == null || !dear)
              && (!w.ranges || w.ranges.some(([a, b]) => (a < b ? minute >= a && minute < b : minute >= a || minute < b))));
            if (i < 0) i = rules.length;
            if (segs.length && segs.at(-1).rule === i) segs.at(-1).to = minute + 15; else segs.push({ from: minute, to: minute + 15, rule: i });
          }
          const key = `${color}|${dear}|${JSON.stringify(segs)}`;
          const g = groups.get(key) ?? { segs, color, dear, months: new Set(), days: new Set() };
          g.months.add(month - 1); g.days.add(day - 1); groups.set(key, g);
        }
      }
    }
  }
  return [...groups.values()].map((g) => {
    const parts = [g.color && `jour ${g.color}`, g.dear && 'jour cher', g.dear === false && 'jour normal',
      span([...g.months], MONTHS_SHORT, 12), span([...g.days], DAY_NAMES, 7)].filter(Boolean);
    return { segs: g.segs, label: parts.join(', ') || 'Tous les jours' };
  });
}

/** Prix du tarif avec leur couleur, puis les journées types. */
export function tariffDetail(t) {
  const el = document.createElement('div');
  el.className = 'rules-view';
  const colors = priceColors(t);
  const list = document.createElement('ul');
  [...t.rules, t].forEach((r, i) => {
    const li = document.createElement('li'); const dot = document.createElement('i'); const b = document.createElement('strong');
    dot.style.background = colors[i]; b.textContent = priceText(r.price);
    li.append(dot, `${r.label} : `, b); list.append(li);
  });
  el.append(list);
  const patterns = dayPatterns(t);
  const drawable = patterns.some((p) => p.segs.length > 1) || patterns.length > 1;
  if (drawable) {
    const MAX = 8;
    for (const p of patterns.slice(0, MAX)) {
      const row = document.createElement('div'); row.className = 'rules-day';
      const name = document.createElement('span'); name.textContent = p.label[0].toUpperCase() + p.label.slice(1);
      const bar = document.createElement('div'); bar.className = 'bar';
      bar.setAttribute('role', 'img');
      bar.setAttribute('aria-label', p.segs.map((s) => `${s.from / 60} h à ${s.to / 60} h : ${priceText([...t.rules, t][s.rule].price)}`).join(', '));
      for (const s of p.segs) {
        const i = document.createElement('i');
        i.style.left = `${(s.from / 1440) * 100}%`; i.style.width = `${((s.to - s.from) / 1440) * 100}%`; i.style.background = colors[s.rule];
        bar.append(i);
      }
      row.append(name, bar); el.append(row);
    }
    const ticks = document.createElement('div'); ticks.className = 'rules-day';
    const tk = document.createElement('div'); tk.className = 'ticks';
    for (const h of [0, 6, 12, 18, 24]) { const s = document.createElement('span'); s.textContent = `${h} h`; tk.append(s); }
    ticks.append(document.createElement('span'), tk); el.append(ticks);
    if (patterns.length > MAX) { const s = document.createElement('small'); s.textContent = `Et ${patterns.length - MAX} autres journées types.`; el.append(s); }
  }
  const hourly = t.rules.some((r) => Object.keys(r.when.spot ?? {}).some((k) => !k.startsWith('day')));
  if (hourly) { const s = document.createElement('small'); s.textContent = `Les heures concernées changent chaque jour, selon le prix spot publié la veille${drawable ? ' : elles ne sont pas dessinées' : ''}.`; el.append(s); }
  return el;
}

// ---------- Saisie ----------

const parse = (text) => { const s = String(text).trim().replace(',', '.').replace('−', '-'); const v = Number(s); return s && Number.isFinite(v) ? v : null; };
const show = (v) => (v == null ? '' : v.toLocaleString('fr-FR', { maximumFractionDigits: 5, useGrouping: false }));

const chips = (kind, letters, names, title, extra = '') => `<div class="chips" role="group" aria-label="${title}"><span>${title}</span>
  ${letters.map((l, i) => `<label title="${names[i]}"><input type="checkbox" data-${kind}="${i + 1}" aria-label="${names[i]}" /><b>${l}</b></label>`).join('')}${extra}</div>`;
const PRICE = `<div class="rule-price">
  <label>Prix <select data-k="mode"><option value="fixed">Fixe</option><option value="spot">Suit le prix spot</option></select></label>
  <label data-for="fixed">€/kWh TTC <input data-k="value" inputmode="decimal" autocomplete="off" placeholder="ex. 0,1696" /></label>
  <label data-for="spot">Prix spot × <input data-k="spot" inputmode="decimal" autocomplete="off" /></label>
  <label data-for="spot">+ €/kWh TTC <input data-k="add" inputmode="decimal" autocomplete="off" /></label>
  <label data-for="spot">Plafond €/kWh <input data-k="max" inputmode="decimal" autocomplete="off" placeholder="aucun" /></label>
</div>`;

/** Monte la saisie des règles dans `el` ; `onChange(modèle)` à chaque modification. */
export function mountRulesForm(el, { onChange }) {
  el.innerHTML = `<p class="market-note">La première règle qui convient donne le prix, de haut en bas. Rien de coché : tous les jours, tous les mois.</p>
    <div data-rules></div><button type="button" class="ghost small" data-add-rule>+ Ajouter une règle</button>
    <div class="rule-card" data-rest></div><small data-rules-help></small><div data-rules-view></div>`;
  const listEl = el.querySelector('[data-rules]'); const restEl = el.querySelector('[data-rest]');
  let model = { rules: [], price: null, label: 'Le reste du temps' };

  /** Prix : sélecteur et champs reliés à target.price. */
  function bindPrice(box, target) {
    const k = (name) => box.querySelector(`[data-k=${name}]`);
    const p = target.price; const spot = p != null && typeof p === 'object';
    k('mode').value = spot ? 'spot' : 'fixed';
    k('value').value = spot ? '' : show(p);
    k('spot').value = show(spot ? p.spot : 1.2); k('add').value = show(spot ? p.add ?? 0 : 0.1); k('max').value = show(spot ? p.max : null);
    const sync = () => { for (const l of box.querySelectorAll('[data-for]')) l.hidden = l.dataset.for !== k('mode').value; };
    box.addEventListener('input', (e) => {
      if (!e.target.dataset.k) return;
      sync();
      if (k('mode').value === 'fixed') { target.price = parse(k('value').value); return; }
      const add = parse(k('add').value); const a = parse(k('spot').value); const max = parse(k('max').value);
      target.price = a == null || add == null ? null : { spot: a, add, ...(max == null ? {} : { max }), ...(spot && p.min != null ? { min: p.min } : {}) };
    });
    sync();
  }

  function card(rule, i) {
    const w = rule.when;
    const colors = model.calendar ? [...new Set([model.calendar.default, ...Object.values(model.calendar.days ?? {})])].filter((c) => c != null) : [];
    const box = document.createElement('div');
    box.className = 'rule-card';
    box.innerHTML = `<div class="rule-head"><label>Nom <input data-label autocomplete="off" /></label>
        <button type="button" class="ghost small" data-up aria-label="Monter cette règle" title="Monter">↑</button>
        <button type="button" class="ghost small" data-down aria-label="Descendre cette règle" title="Descendre">↓</button>
        <button type="button" class="ghost small" data-del aria-label="Retirer cette règle" title="Retirer">✕</button></div>${PRICE}
      <label>Heures <input data-ranges autocomplete="off" placeholder="toute la journée, ou 22:00-06:00 ; 12:00-14:00" /></label>
      ${chips('day', DAY_LETTERS, DAY_NAMES, 'Jours', '<label title="Jours fériés"><input type="checkbox" data-holidays /><b>Fériés</b></label>')}
      ${chips('month', MONTH_LETTERS, MONTH_NAMES, 'Mois')}
      ${colors.length ? '<div class="chips" data-colors role="group" aria-label="Couleur du jour"><span>Couleur</span></div>' : ''}
      <div class="rule-spot"><label>Condition sur le prix spot <select data-spot>${SPOT_OPTIONS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>
        <label data-spot-wrap><span></span><input data-spot-value inputmode="decimal" autocomplete="off" /></label></div>`;
    const q = (s) => box.querySelector(s);
    q('[data-label]').value = rule.label ?? '';
    q('[data-label]').addEventListener('input', (e) => { rule.label = e.target.value; });
    bindPrice(box, rule);
    q('[data-ranges]').value = Array.isArray(w.ranges) ? formatRanges(w.ranges) : '';
    q('[data-ranges]').addEventListener('input', (e) => {
      const text = e.target.value.trim();
      if (!text) delete w.ranges; else w.ranges = parseRanges(text) ?? 'illisible';
      e.target.setAttribute('aria-invalid', String(w.ranges === 'illisible'));
    });
    const group = (attr, key) => {
      const boxes = [...box.querySelectorAll(`[data-${attr}]`)];
      for (const b of boxes) {
        b.checked = Boolean(w[key]?.includes(+b.dataset[attr]));
        b.addEventListener('input', () => { const on = boxes.filter((x) => x.checked).map((x) => +x.dataset[attr]); if (on.length) w[key] = on; else delete w[key]; });
      }
    };
    group('day', 'days'); group('month', 'months');
    q('[data-holidays]').checked = w.holidays === true;
    q('[data-holidays]').addEventListener('input', (e) => { if (e.target.checked) w.holidays = true; else delete w.holidays; });
    for (const c of colors) {
      const l = document.createElement('label'); const input = document.createElement('input'); const b = document.createElement('b');
      input.type = 'checkbox'; input.checked = Boolean(w.colors?.includes(c)); b.textContent = c; l.append(input, b);
      input.addEventListener('input', () => { const on = new Set(w.colors); if (input.checked) on.add(c); else on.delete(c); if (on.size) w.colors = [...on]; else delete w.colors; });
      q('[data-colors]').append(l);
    }
    const sel = q('[data-spot]'); const val = q('[data-spot-value]');
    const [key = '', value = null] = Object.entries(w.spot ?? {})[0] ?? [];
    sel.value = key; val.value = show(value);
    const unit = () => { q('[data-spot-wrap]').hidden = !sel.value; q('[data-spot-wrap] span').textContent = sel.value.endsWith('Hours') ? 'Nombre d\'heures' : '€/MWh'; };
    const readSpot = () => { unit(); if (sel.value) w.spot = { [sel.value]: parse(val.value) }; else delete w.spot; };
    sel.addEventListener('input', () => { val.value = sel.value.endsWith('Hours') ? '4' : sel.value ? '100' : ''; readSpot(); });
    val.addEventListener('input', readSpot);
    unit();
    const move = (to) => { const [r] = model.rules.splice(i, 1); if (to != null) model.rules.splice(to, 0, r); draw(); changed(); };
    q('[data-up]').disabled = i === 0; q('[data-down]').disabled = i === model.rules.length - 1;
    q('[data-up]').addEventListener('click', () => move(i - 1));
    q('[data-down]').addEventListener('click', () => move(i + 1));
    q('[data-del]').addEventListener('click', () => move(null));
    return box;
  }

  function draw() {
    listEl.replaceChildren(...model.rules.map(card));
    const rest = document.createElement('div');
    rest.innerHTML = `<div class="rule-head"><label>Le reste du temps, nommé <input data-label autocomplete="off" /></label></div>${PRICE}`;
    rest.querySelector('[data-label]').value = model.label ?? '';
    rest.querySelector('[data-label]').addEventListener('input', (e) => { model.label = e.target.value; });
    bindPrice(rest, model);
    restEl.replaceChildren(rest);
    refresh();
  }
  function refresh() {
    const t = normalizeRules(model);
    const help = el.querySelector('[data-rules-help]');
    help.classList.toggle('error', !t);
    help.textContent = t ? (usesSpot(t) ? 'Le prix spot de chaque créneau est celui de la période chargée.' : '') : 'Il manque un prix, ou une plage d\'heures est illisible (ex. 22:00-06:00).';
    el.querySelector('[data-rules-view]').replaceChildren(...(t ? [tariffDetail(t)] : []));
  }
  function changed() { refresh(); onChange(structuredClone(model)); }
  // Les écouteurs des champs (sur les cartes) mettent le modèle à jour avant que l'événement n'arrive ici
  el.addEventListener('input', (e) => { e.stopPropagation(); changed(); });
  el.querySelector('[data-add-rule]').addEventListener('click', () => { model.rules.push({ label: '', when: {}, price: null }); draw(); changed(); });

  return {
    /** Remplit la saisie, sauf si elle montre déjà ce tarif (pour ne pas perdre le champ en cours d'édition). */
    set(tariff) {
      if (JSON.stringify(tariff) === JSON.stringify(model)) return;
      const t = structuredClone(tariff);
      model = { ...t, rules: (t.rules ?? []).map((r) => ({ ...r, when: r.when ?? {} })) };
      draw();
    },
    get: () => structuredClone(model),
  };
}
