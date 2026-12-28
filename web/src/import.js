// Import d'un fichier de consommation (fonctions pures, testées dans import.test.js).
//
// 1. readFiles : fichier -> tableaux de textes (CSV quel que soit le séparateur ou l'encodage, .xlsx, .zip) ;
// 2. guessLayout : repère la ligne d'en-tête, les colonnes de date et de valeur, l'unité ;
//    ce qui n'est pas certain est listé dans `doubts`, et l'interface demande confirmation (import-form.js) ;
// 3. extractPoints : applique ces choix et rend des puissances moyennes en W, datées de la FIN de
//    l'intervalle, comme le reste de l'application l'attend (voir data.js) ;
//    (sauf en mode « signal » : température ou autre courbe explicative, valeurs gardées telles quelles, un jour au plus) ;
// 4. groupEntries et mergeGroups : plusieurs fichiers, lus de la même façon s'ils ont les mêmes colonnes.
import { stepMinutes } from './data.js';

export const UNITS = ['W', 'kW', 'Wh', 'kWh'];

/** Erreur dont le message s'adresse à l'utilisateur. */
export class ImportError extends Error {}

const LOAD_CURVE_HINT = 'Il faut la courbe de charge (consommation horaire), avec une mesure toutes les 60 minutes au plus.';
const NOTHING = 'Aucune mesure reconnue. Le fichier doit contenir une colonne de date et heure et une colonne de consommation.';

// ---------- 1. Lecture du fichier ----------

/** Texte d'un fichier : UTF-8, UTF-16 (« Texte Unicode » d'Excel) ou, à défaut, Windows-1252. */
export function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

function splitRows(text, sep) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const endRow = () => { row.push(cell); rows.push(row); row = []; cell = ''; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (ch === '"' && cell.trim() === '') { quoted = true; cell = ''; }
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n') endRow();
    else if (ch !== '\r') cell += ch;
  }
  if (cell !== '' || row.length) endRow();
  return rows;
}

/** Découpe un texte en lignes et cellules. La virgule vient en dernier : elle peut être une décimale. */
export function parseDelimited(text) {
  const clean = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const head = clean.split('\n', 300).join('\n');
  let best = { sep: ';', share: 0 };
  for (const sep of [';', '\t', '|', ',']) {
    const rows = splitRows(head, sep).filter((r) => r.some((c) => c.trim()));
    const share = rows.filter((r) => r.length > 1).length / (rows.length || 1);
    if (share >= 0.6) { best = { sep, share }; break; }
    if (share > best.share) best = { sep, share };
  }
  return splitRows(clean, best.sep);
}

const startsWith = (bytes, ...sig) => sig.every((b, i) => bytes[i] === b);

/**
 * Fichier -> [{ name, tables }], un tableau par feuille de classeur, un seul pour un CSV.
 * Une archive .zip donne un élément par fichier CSV ou Excel qu'elle contient.
 */
export async function readFiles(bytes, name = '', nested = false) {
  if (!bytes.length) throw new ImportError('Ce fichier est vide.');
  if (startsWith(bytes, 0x50, 0x4b)) {
    const { openZip } = await import('./xlsx.js');
    let content;
    try {
      content = openZip(bytes);
    } catch {
      throw new ImportError('Ce fichier Excel ou ZIP est illisible. Téléchargez-le à nouveau.');
    }
    if (content.tables) return [{ name, tables: content.tables }];
    const files = content.files.filter((f) => /\.(csv|txt|tsv|xlsx)$/i.test(f.name));
    if (nested || !files.length) throw new ImportError('Cette archive ZIP ne contient aucun fichier CSV ou Excel.');
    const read = [];
    for (const f of files) read.push(...await readFiles(f.bytes, f.name.split('/').pop(), true));
    return read;
  }
  if (startsWith(bytes, 0xd0, 0xcf, 0x11, 0xe0)) {
    throw new ImportError("Ce fichier est à l'ancien format Excel (.xls) ou protégé par mot de passe. Enregistrez-le en .xlsx ou en CSV, puis réessayez.");
  }
  if (startsWith(bytes, 0x25, 0x50, 0x44, 0x46)) throw new ImportError('Les fichiers PDF ne peuvent pas être importés. Choisissez un export CSV ou Excel.');
  return [{ name, tables: [{ name, rows: parseDelimited(decodeText(bytes)) }] }];
}

// ---------- Dates et nombres ----------

const DATE_RE = /^(?:(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})|(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2}))(?:(?:\s*T\s*|\s+(?:à\s+)?)(.+))?$/i;
const TIME_RE = /^(\d{1,2})\s*[:h]\s*(\d{2})?(?:\s*[:m]\s*(\d{2})(?:[.,]\d+)?)?\s*([ap]m)?\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2})?$/i;

const lastSunday = (year, month) => {
  const d = new Date(Date.UTC(year, month + 1, 0));
  return d.getTime() - d.getUTCDay() * 86_400_000;
};
/** Décalage de l'heure française avec UTC, en minutes (l'heure change à 1 h UTC, le dernier dimanche de mars et d'octobre). */
function parisOffset(ms) {
  const y = new Date(ms).getUTCFullYear();
  return ms >= lastSunday(y, 2) + 3_600_000 && ms < lastSunday(y, 9) + 3_600_000 ? 120 : 60;
}

function readTime(raw) {
  const m = String(raw).trim().match(TIME_RE);
  if (!m || +m[1] > 24 || +(m[2] ?? 0) > 59 || (+m[1] === 24 && +(m[2] ?? 0) > 0)) return null;
  if (m[4] && (+m[1] < 1 || +m[1] > 12)) return null;
  const hour = m[4] ? (+m[1] % 12) + (/p/i.test(m[4]) ? 12 : 0) : +m[1];
  // Z ou +00:00 : heure UTC, à ramener en heure française. Les autres décalages accompagnent une heure déjà locale.
  return { ms: ((hour * 60 + +(m[2] ?? 0)) * 60 + +(m[3] ?? 0)) * 1000, utc: /^(z|utc|gmt|[+-]00:?00)$/i.test(m[5] ?? '') };
}

/** Lit une cellule de date et/ou d'heure -> { day?: ms, ms?: ms depuis minuit, utc?: boolean } ou null. Jour avant mois, sauf avec AM / PM (format américain). */
export function readWhen(raw) {
  const s = String(raw ?? '').trim();
  const time = readTime(s);
  if (time) return time;
  const m = s.match(DATE_RE);
  if (!m) return null;
  const us = /\d\s*[ap]m\b/i.test(m[7] ?? '');
  const [y, mo, d] = m[1] ? [+m[1], +m[2], +m[3]] : [+m[6] + (m[6].length === 2 ? 2000 : 0), us ? +m[4] : +m[5], us ? +m[5] : +m[4]];
  const day = Date.UTC(y, mo - 1, d);
  if (mo < 1 || mo > 12 || new Date(day).getUTCDate() !== d) return null;
  if (m[7] == null) return { day };
  const t = readTime(m[7]);
  return t && { day, ...t };
}

/** "1 234,5", "1.234,5", "1234.5", "412 W" -> nombre ou NaN. */
export function readNumber(raw) {
  let s = String(raw ?? '').replace(/[\s'’]/g, '').replace(/(k?wh?|°c?)$/i, '');
  if (s.includes(',') && s.includes('.')) s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replaceAll('.', '') : s.replaceAll(',', '');
  s = s.replace(',', '.');
  return /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s) ? Number(s) : NaN;
}

/** Mesure d'une cellule, dans l'unité de la colonne : « 850 Wh » vaut 0,85 dans une colonne en kWh. */
function readValue(raw, unit) {
  const cell = unitOf(raw);
  const kilo = (u) => (u?.startsWith('k') ? 1000 : 1);
  return readNumber(raw) * (cell && unit ? kilo(cell) / kilo(unit) : 1);
}

/** Date écrite comme un nombre : jours d'Excel (45658,003472), AAAAMMJJ, AAAAMMJJHH ou AAAAMMJJHHMM, secondes ou millisecondes Unix. */
function readSerial(raw) {
  const s = String(raw ?? '').trim();
  const c = s.match(/^(20\d{2})(\d{2})(\d{2})(?:(\d{2})(\d{2})?)?$/);
  if (c) return readWhen(`${c[1]}-${c[2]}-${c[3]}${c[4] ? ` ${c[4]}:${c[5] ?? '00'}` : ''}`);
  const n = readNumber(raw);
  const unix = n > 1e12 && n < 2e12 ? Math.round(n / 1000) * 1000 : n > 1e9 && n < 2e9 ? Math.round(n) * 1000 : null;
  if (unix) return { day: unix - (unix % 86_400_000), ms: unix % 86_400_000, utc: true };
  if (!(n > 30_000 && n < 80_000)) return null;
  const ms = Date.UTC(1899, 11, 30) + Math.round(n * 86_400) * 1000;
  const inDay = ms % 86_400_000;
  return { day: ms - inDay, ms: inDay };
}

// ---------- 2. Reconnaissance des colonnes ----------

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[_\s]+/g, ' ').trim();

const isStart = (n) => /\b(debut|start|from|depuis)\b/.test(n);
/** Ressemblance d'un titre (normalisé) avec une colonne de date : 0 = aucune. */
function dateScore(n) {
  if (/horodat|timestamp|datetime|^aaaammjj/.test(n)) return 5;
  if (/\b(fin|end)\b/.test(n)) return 4;
  if (isStart(n)) return 2;
  if (/^last (changed|updated)$/.test(n)) return 3; // Home Assistant
  return /\b(date|jour|heure|time|day|hour|periode)\b/.test(n) ? 3 : 0;
}
/** Ressemblance d'un titre (normalisé) avec une colonne de consommation : 0 = aucune. */
function valueScore(n) {
  if (/\b(prm|pdl|id|identifiant|nature|type|statut|pas|index|indice|grandeur|etape|unite|unit|prix|price|cout|cost|temperature|tarif)\b|€|euro/.test(n)) return 0;
  if (/\b(production|produit|injection|injectee?|surplus|export)\b/.test(n)) return 0;
  if (/\b(valeur|value|puissances?|power|consommations?|conso|consumption|energie|energy|soutiree?)\b/.test(n)) return 3;
  return unitOf(n) || /^(state|mean|moyenne)$/.test(n) ? 2 : 0; // state, mean : Home Assistant
}
/** Même ressemblance pour un signal explicatif : une température ou une valeur de n'importe quelle nature. */
function signalScore(n) {
  if (/\b(temperatures?|temp|t ?moy(enne)?)\b|°c/.test(n)) return /\b(min|max|minimales?|maximales?)\b/.test(n) ? 3 : 4;
  if (/^(t|tm)$/.test(n)) return 4; // Météo-France
  if (/\b(signal|mesure)\b/.test(n)) return 3;
  return valueScore(n);
}
/** Unité citée dans un titre ou une cellule (« Valeur (en kW) », « Watt ») ou null. */
export function unitOf(text) {
  const n = norm(text);
  if (/\b(kwh|kilowatts?[- ]?heures?)\b/.test(n)) return 'kWh';
  if (/\b(wh|watts?[- ]?heures?)\b/.test(n)) return 'Wh';
  if (/\b(kw|kilowatts?)\b/.test(n)) return 'kW';
  return /\b(w|watts?)\b/.test(n) ? 'W' : null;
}

const filled = (row) => row.some((c) => String(c ?? '').trim());
const isData = (row) => {
  const when = row.findIndex((c) => readWhen(c) || false);
  return when !== -1 && row.some((c, i) => i !== when && !Number.isNaN(readNumber(c)));
};

/** Ligne d'en-tête : { header: index ou -1, first: première ligne de données } ou null. */
function findHeader(rows, score) {
  const limit = Math.min(rows.length, 100);
  // Le bon titre est le dernier avant les données : un préambule peut contenir « Période » et « Consommation ».
  let titles = -1;
  for (let i = 0; i < limit; i++) {
    const names = rows[i].map(norm);
    const value = names.findIndex((n) => score(n) > 0);
    if (value !== -1 && names.some((n, j) => j !== value && dateScore(n) > 0)) titles = i;
    else if (titles !== -1 && isData(rows[i])) break;
  }
  if (titles !== -1) return { header: titles, first: titles + 1 };
  // Titres inconnus ou absents : deux lignes de données de suite, et la ligne de textes juste au-dessus.
  for (let i = 0; i < limit; i++) {
    if (!isData(rows[i]) || (rows[i + 1] && filled(rows[i + 1]) && !isData(rows[i + 1]))) continue;
    const above = rows[i - 1];
    const titled = above && above.filter((c) => String(c).trim()).length > 1 && above.every((c) => !readWhen(c) && Number.isNaN(readNumber(c)));
    return { header: titled ? i - 1 : -1, first: i };
  }
  return null;
}

/** Unité donnée dans le préambule : « Unité » avec sa valeur dessous (Enedis) ou à droite. */
function preambleUnit(rows, header) {
  for (let i = 0; i < header; i++) {
    const j = rows[i].findIndex((c) => /^unite?\b/.test(norm(c)));
    if (j !== -1) return unitOf(rows[i + 1]?.[j]) ?? unitOf(rows[i][j + 1]) ?? null;
  }
  return null;
}

/** Nature de chaque colonne, d'après ses premières cellules remplies. */
function describeColumns(rows, header, first) {
  const names = header === -1 ? [] : rows[header];
  const sample = rows.slice(first, first + 400).filter(filled);
  const width = Math.max(names.length, ...sample.map((r) => r.length));
  return Array.from({ length: width }, (_, index) => {
    const label = String(names[index] ?? '').trim();
    const n = norm(label);
    const cells = sample.map((r) => String(r[index] ?? '').trim()).filter(Boolean);
    const count = { full: 0, day: 0, time: 0, number: 0 };
    for (const c of cells) {
      const w = readWhen(c) ?? (dateScore(n) ? readSerial(c) : null);
      if (w) count[w.day == null ? 'time' : w.ms == null ? 'day' : 'full']++;
      else if (!Number.isNaN(readNumber(c))) count.number++;
    }
    const most = (k) => cells.length > 0 && count[k] / cells.length >= 0.8;
    let kind = 'text';
    if (count.full && (count.full + count.day) / cells.length >= 0.8) kind = 'full';
    else if (count.day && count.time > count.day) kind = 'blocks'; // EDF : le jour seul sur une ligne, puis ses heures
    else if (most('day')) kind = 'day';
    else if (most('time')) kind = 'time';
    else if (most('number')) kind = 'number';
    // Un identifiant (PRM à 14 chiffres) n'est pas une mesure.
    if (kind === 'number' && cells.every((c) => /^\d{11,}$/.test(c))) kind = 'text';
    return { index, label: label || `Colonne ${index + 1}`, name: n, kind, sample: cells[0] ?? '', cells };
  });
}

/** Meilleure colonne selon `score` ; `tie` signale une autre colonne aussi bonne. */
function pick(columns, score) {
  const ranked = columns.map((c) => ({ c, s: score(c) })).sort((a, b) => b.s - a.s);
  return { column: ranked[0]?.c ?? null, score: ranked[0]?.s ?? 0, tie: ranked.length > 1 && ranked[0].s === ranked[1].s };
}

/**
 * Devine comment lire un tableau.
 * @returns {{ header: number, first: number, columns: object[], doubts: ('date'|'value'|'unit')[],
 *   layout: { date: number, time: number|null, value: number, unit: string|null, stamp: 'start'|'end'|null } }}
 *   stamp = l'horodatage marque le début ou la fin de la mesure ; null = à déduire des données.
 * `signal` = courbe explicative : ni unité ni conversion, et une valeur par jour est acceptée.
 */
export function guessLayout(rows, { signal = false } = {}) {
  const scoreOf = signal ? signalScore : valueScore;
  const found = findHeader(rows, scoreOf);
  if (!signal && rows.slice(0, 100).some((r) => r.some((c) => dateScore(norm(c))) && r.some((c) => /^(ea[si] [ftd]\d*|index\b)/.test(norm(c))))
    && !(found?.header >= 0 && rows[found.header].some((c) => valueScore(norm(c))))) {
    throw new ImportError(`Ce fichier contient des relevés d'index, pas des mesures. ${LOAD_CURVE_HINT}`);
  }
  if (!found) throw new ImportError(NOTHING);
  const { header, first } = found;
  const columns = describeColumns(rows, header, first);
  const doubts = [];
  const sensor = columns.find((c) => /^(entity id|statistic id|num poste)$/.test(c.name));
  if (sensor && new Set(rows.slice(first).map((r) => String(r[sensor.index] ?? '').trim()).filter(Boolean)).size > 1) {
    throw new ImportError(`Ce fichier mélange plusieurs capteurs (colonne « ${sensor.label} »). Gardez-en un seul.`);
  }

  let date = pick(columns.filter((c) => c.kind === 'full' || c.kind === 'blocks'), (c) => dateScore(c.name));
  let time = null;
  if (!date.column) {
    const days = columns.filter((c) => c.kind === 'day');
    const times = columns.filter((c) => c.kind === 'time');
    if (!days.length) throw new ImportError(NOTHING);
    if (!times.length && !signal) throw new ImportError(`Ce fichier contient des totaux journaliers, sans heure. ${LOAD_CURVE_HINT}`);
    date = pick(days, (c) => dateScore(c.name));
    if (times.length) time = pick(times, (c) => dateScore(c.name));
  }
  if (date.tie || time?.tie) doubts.push('date');

  const numbers = columns.filter((c) => c.kind === 'number' && c !== date.column);
  if (!numbers.length) throw new ImportError(NOTHING);
  const value = pick(numbers, (c) => scoreOf(c.name));
  if (value.tie || (value.score === 0 && numbers.length > 1)) doubts.push('value');

  // Unité : les cellules (« 0.763 kWh »), le titre, une colonne « Unité », puis le préambule. Sinon, des centaines ne peuvent être que des watts.
  const unitColumn = columns.find((c) => /^unite?\b/.test(c.name));
  let unit = unitOf(value.column.cells.find(unitOf)) ?? unitOf(value.column.label) ?? unitOf(unitColumn?.cells[0]) ?? preambleUnit(rows, header);
  if (signal) unit = null;
  else if (!unit) {
    const max = Math.max(...value.column.cells.map(readNumber).filter(Number.isFinite));
    const index = isIndex(value.column.cells.map(readNumber).filter(Number.isFinite)); // kWh ou Wh, à demander
    if (max >= 50 && !index) unit = 'W';
    if (max < 50 || index || /energie|energy|conso/.test(value.column.name)) doubts.push('unit');
  }

  const when = time?.column ?? date.column;
  let stamp = null;
  if (/horodat|\b(fin|end)\b|releve/.test(when.name)) stamp = 'end';
  else if (isStart(when.name)) stamp = 'start';
  if (signal && when.kind === 'day') stamp = 'start'; // une valeur par jour vaut pour ce jour
  return {
    header, first, columns, doubts, signal,
    layout: { date: date.column.index, time: time?.column.index ?? null, value: value.column.index, unit, stamp },
  };
}

// ---------- 3. Extraction des mesures ----------

const MINUTE = 60_000;
const DAY = 86_400_000;

/** Compteur qui ne fait que monter (index), à de rares remises à zéro près. Une courbe de charge monte et descend. */
function isIndex(values) {
  if (values.length < 24) return false;
  let up = 0; let down = 0;
  for (let i = 1; i < values.length; i++) { if (values[i] > values[i - 1]) up++; else if (values[i] < values[i - 1]) down++; }
  return up >= Math.max(3, 10 * down) && down <= values.length * 0.01;
}

/** Relevés à des instants quelconques : un capteur qui n'écrit que lorsque sa valeur change, par exemple. */
function isIrregular(points, step) {
  if (points.length < 24) return false;
  let regular = 0;
  for (let i = 1; i < points.length; i++) if (Math.abs((points[i].t - points[i - 1].t) / MINUTE - step) <= step * 0.1) regular++;
  // Des heures rondes à pas variable viennent d'un compteur qui a changé de pas, pas d'un capteur.
  const offGrid = points.filter((p) => p.t.getTime() % (5 * MINUTE)).length;
  return regular < (points.length - 1) * 0.8 && offGrid > points.length * 0.2;
}

const IRREGULAR_STEP = 10; // minutes
const MAX_HOLD = 2 * DAY; // sans nouvelle d'un capteur au-delà, sa valeur n'est plus connue

/** Moyenne, au pas `step`, de valeurs tenues chacune de `from` à `to` (ms), triées et sans recouvrement. */
function resample(segments, step) {
  const size = step * MINUTE;
  const cells = new Map();
  for (const { from, to, v } of segments) {
    for (let c = Math.floor(from / size); c * size < to; c++) {
      const len = Math.min(to, (c + 1) * size) - Math.max(from, c * size);
      const a = cells.get(c) ?? { len: 0, sum: 0 };
      a.len += len; a.sum += len * v;
      cells.set(c, a);
    }
  }
  return [...cells].filter(([, a]) => a.len >= size / 2).map(([c, a]) => ({ t: new Date((c + 1) * size), v: a.sum / a.len }));
}

/** Durées entre deux relevés voisins ; celles qui contiennent une ligne sans valeur (capteur indisponible) s'arrêtent là. */
function spans(points, breaks) {
  const stops = [...breaks].sort((a, b) => a - b);
  let k = 0;
  return points.slice(1).map((p, i) => {
    const from = points[i].t.getTime(); const end = p.t.getTime();
    while (k < stops.length && stops[k] <= from) k++;
    const to = k < stops.length && stops[k] < end ? stops[k] : end;
    return { from, to, end, before: points[i].v, after: p.v };
  }).filter((s) => s.to > s.from && s.end - s.from <= MAX_HOLD);
}

/** Mesures brutes d'un bloc de lignes, dans l'ordre du fichier. */
function readBlock(rows, { date, time, value, unit }) {
  const items = [];
  let empty = 0;
  const breaks = [];
  let current = null; // jour en cours, quand il est seul sur sa ligne
  for (const row of rows) {
    const cell = row[date];
    let w = readWhen(cell) ?? readSerial(cell);
    if (!w) continue;
    if (time != null) {
      const t = readWhen(row[time]);
      if (w.day == null || t?.ms == null) continue;
      w = { day: w.day, ms: t.ms, utc: t.utc };
    }
    const v = readValue(row[value], unit);
    if (w.day == null) {
      if (current == null) continue;
      w = { ...w, day: current };
    } else if (w.ms == null) {
      current = w.day;
      if (Number.isNaN(v)) continue;
      w = { ...w, ms: 0 }; // minuit, écrit sans heure par certains tableurs
    }
    if (Number.isNaN(v)) { empty++; breaks.push(w.day + w.ms + (w.utc ? parisOffset(w.day + w.ms) * MINUTE : 0)); continue; }
    items.push({ day: w.day, ms: w.ms, utc: w.utc, v });
  }
  // « 18/11 00:00 » à côté de « 18/11 23:30 » : ce minuit termine la journée, il appartient au lendemain.
  items.forEach((it, i) => {
    const late = (o) => o && o.day === it.day && o.ms >= 23 * 60 * MINUTE;
    if (it.ms === 0 && (late(items[i - 1]) || late(items[i + 1]))) it.nextDay = true;
  });
  const points = items.map((it) => {
    let t = it.day + it.ms + (it.nextDay ? DAY : 0);
    if (it.utc) t += parisOffset(t) * MINUTE;
    return { t: new Date(t), v: it.v };
  }).sort((a, b) => a.t - b.t);
  return { points, empty, breaks };
}

/** Sépare la consommation du reste quand un fichier mélange plusieurs grandeurs (colonne « Grandeur métier »). */
function keepConsumption(rows, columns) {
  const c = columns.find((x) => x.name === 'grandeur metier');
  if (!c) return rows;
  const isConso = (r) => /^conso?/.test(norm(r[c.index]));
  return rows.some(isConso) ? rows.filter((r) => isConso(r) || !filled(r) || norm(r[c.index]) === c.name) : rows;
}

/**
 * Deux sortes de fichiers d'appareil ou de capteur qui ne sont pas une valeur par intervalle : index d'énergie
 * cumulée, et relevés irréguliers. Rend le résultat d'extractPoints, ou null pour un fichier ordinaire.
 */
function readSpecial({ points, empty, breaks }, step, guess, layout) {
  const unit = guess.signal ? null : layout.unit ?? 'W';
  const kilo = unit?.startsWith('k') ? 1000 : 1;
  const energy = Boolean(unit?.endsWith('h'));
  const irregular = isIrregular(points, step);
  const index = energy && isIndex(points.map((p) => p.v));
  if (!irregular && !(index && step <= 60)) return null;
  if (energy && !index) throw new ImportError("Ce fichier donne des énergies à des instants irréguliers : la durée de chaque mesure est inconnue. Choisissez un export en puissance (W), ou à pas fixe.");
  const held = spans(points, breaks);
  const segments = index
    // énergie entre deux relevés -> puissance moyenne ; une baisse est une remise à zéro
    ? held.filter((s) => s.after >= s.before).map((s) => ({ from: s.from, to: s.end, v: ((s.after - s.before) * kilo * 3_600_000) / (s.end - s.from) }))
    : held.map((s) => ({ from: s.from, to: s.to, v: s.before * kilo }));
  const size = irregular ? IRREGULAR_STEP : step;
  const out = resample(segments, size).map((p) => ({ t: p.t, v: Math.round(p.v * 1000) / 1000 }));
  if (!out.length) throw new ImportError(NOTHING);
  return { points: out, step: size, unit, stamp: 'end', empty, signal: Boolean(guess.signal), index, irregular };
}

/**
 * Applique des choix de lecture (ceux de guessLayout, ou ceux de l'utilisateur).
 * @returns {{ points: {t: Date, v: number}[], step: number, unit: string, stamp: 'start'|'end', empty: number }}
 *   points = puissances moyennes en W, datées de la fin de l'intervalle ; empty = lignes datées sans valeur.
 */
export function extractPoints(rows, guess, layout = guess.layout) {
  // Un fichier peut enchaîner plusieurs blocs, avec le même en-tête répété : exports mis bout à bout, ou
  // consommation puis production puis puissance maximale. On ajoute au plus long ceux qui le prolongent.
  const title = guess.header === -1 ? null : rows[guess.header].map(norm).join('|');
  const blocks = [[]];
  for (const row of keepConsumption(rows.slice(guess.first), guess.columns)) {
    if (title && row.map(norm).join('|') === title) blocks.push([]);
    else blocks.at(-1).push(row);
  }
  const read = blocks.map((b) => readBlock(b, layout)).filter((b) => b.points.length);
  if (!read.length) throw new ImportError(NOTHING);
  const main = read.reduce((a, b) => (b.points.length > a.points.length ? b : a));
  const step = stepMinutes(main.points.filter((p, i, all) => !i || +p.t !== +all[i - 1].t));
  const special = readSpecial(main, step, guess, layout);
  if (special) return special;
  const seen = new Map(main.points.map((p) => [+p.t, p.v]));
  let points = main.points;
  let empty = main.empty;
  for (const b of read) {
    if (b === main || (b.points.length > 1 && stepMinutes(b.points) !== step)) continue;
    const fresh = b.points.filter((p) => !seen.has(+p.t));
    if (fresh.length < b.points.length / 2) continue;
    for (const p of fresh) seen.set(+p.t, p.v);
    points = points.concat(fresh);
    empty += b.empty;
  }
  points = [...points].sort((a, b) => a.t - b.t);

  if (guess.signal) {
    if (step > 1440) throw new ImportError('Ce fichier contient moins d\'une valeur par jour. Il en faut au moins une par jour.');
  } else if (step >= 1440) throw new ImportError(`Ce fichier contient des totaux journaliers. ${LOAD_CURVE_HINT}`);
  else if (step > 60) throw new ImportError(`Ce fichier contient une mesure toutes les ${String(Math.round(step / 6) / 10).replace('.', ',')} heures. ${LOAD_CURVE_HINT}`);

  // Le changement d'heure d'octobre répète quelques horodatages ; au-delà, plusieurs séries sont mélangées.
  const repeated = points.filter((p, i) => i && +p.t === +points[i - 1].t);
  if (repeated.length > points.length * 0.05) {
    const conflicts = points.filter((p, i) => i && +p.t === +points[i - 1].t && p.v !== points[i - 1].v);
    if (conflicts.length > points.length * 0.05) {
      throw new ImportError('Ce fichier mélange plusieurs séries aux mêmes dates (plusieurs compteurs, ou consommation et production). Gardez-en une seule.');
    }
    points = points.filter((p, i) => !i || +p.t !== +points[i - 1].t);
  }

  // Sans indication, des journées complètes de 0 h à 23 h 30 sont datées du début de chaque mesure.
  const minuteOf = (p) => p.t.getUTCHours() * 60 + p.t.getUTCMinutes();
  const stamp = layout.stamp
    ?? (step === 1440 || (points.length > 1 && minuteOf(points[0]) === 0 && minuteOf(points.at(-1)) === 1440 - step) ? 'start' : 'end');
  const shift = stamp === 'start' ? step * MINUTE : 0;
  const unit = guess.signal ? null : layout.unit ?? 'W';
  const factor = !unit ? 1 : (unit.startsWith('k') ? 1000 : 1) * (unit.endsWith('h') ? 60 / step : 1);
  // Arrondi au millième de watt : 0,412 × 1000 ne doit pas donner 411,99999.
  points = points.map((p) => ({ t: new Date(p.t.getTime() + shift), v: Math.round(p.v * factor * 1000) / 1000 }));
  return { points, step, unit, stamp, empty, signal: Boolean(guess.signal), index: false, irregular: false };
}

/**
 * Choisit le tableau à importer (la feuille de courbe de charge d'un classeur).
 * @returns {{ rows: string[][], guess: object, result: object }}
 */
export function analyzeTables(tables, options) {
  let best = null;
  let failure = null;
  for (const { rows } of tables) {
    try {
      const guess = guessLayout(rows, options);
      const result = extractPoints(rows, guess);
      if (!best || result.points.length > best.result.points.length) best = { rows, guess, result };
    } catch (err) {
      if (!(err instanceof ImportError)) throw err;
      // « Totaux journaliers » renseigne mieux que « aucune mesure », venu d'une feuille de présentation.
      if (!failure || failure.message === NOTHING) failure = err;
    }
  }
  if (!best) throw failure ?? new ImportError(NOTHING);
  return best;
}

/** Mesures d'un texte CSV, sans confirmation. */
export const importText = (text) => analyzeTables([{ name: '', rows: parseDelimited(text) }]).result.points;

// ---------- 4. Plusieurs fichiers ----------

/**
 * Réunit les fichiers qui ont les mêmes colonnes, pour ne poser chaque question qu'une fois. Un fichier douteux
 * (semaine d'absence sous 50 W, unité absente…) est lu comme ceux de son groupe qui ne le sont pas.
 * @param {{ name: string, rows: string[][], guess: object, result: object }[]} entries
 * @returns {{ entries: object[], columns: object[], doubts: string[], layout: object }[]}
 */
export function groupEntries(entries) {
  const groups = new Map();
  for (const e of entries) {
    const key = e.guess.columns.map((c) => c.name || c.label).join('|');
    if (groups.has(key)) groups.get(key).push(e);
    else groups.set(key, [e]);
  }
  return [...groups.values()].map((list) => {
    const model = list.find((e) => !e.guess.doubts.length) ?? list[0];
    const { layout, doubts, columns } = model.guess;
    // Une journée incomplète ne permet pas de voir que les heures sont celles du début : les autres fichiers le disent.
    const stamp = layout.stamp ?? (list.some((e) => e.result.stamp === 'start') ? 'start' : 'end');
    return { entries: list, columns, doubts, layout: { ...layout, stamp } };
  });
}

/** Découpe chaque mesure en mesures plus courtes de même puissance : l'énergie ne change pas. */
function refine(points, from, to) {
  const n = from / to;
  return points.flatMap((p) => Array.from({ length: n }, (_, i) => ({ t: new Date(p.t.getTime() - (n - 1 - i) * to * MINUTE), v: p.v })));
}

/**
 * Lit les fichiers de chaque groupe et les met bout à bout, au pas le plus fin.
 * Une mesure déjà donnée par un autre fichier n'est comptée qu'une fois.
 * @returns {{ result: object, names: string[], failures: { name: string, message: string }[] }}
 */
export function mergeGroups(groups) {
  const failures = [];
  const read = [];
  for (const { entries, layout } of groups) {
    for (const { name, rows, guess } of entries) {
      try {
        read.push({ name, ...extractPoints(rows, guess, layout) });
      } catch (err) {
        if (!(err instanceof ImportError)) throw err;
        failures.push({ name, message: err.message });
      }
    }
  }
  if (!read.length) throw new ImportError(failures[0]?.message ?? NOTHING);

  read.sort((a, b) => a.step - b.step); // au même instant, la mesure la plus fine l'emporte
  const { step } = read[0];
  const seen = new Map(); // instant -> { v, step, name }
  const kept = [];
  let points = [];
  let duplicates = 0;
  for (const file of read) {
    if (file.step % step) {
      failures.push({ name: file.name, message: `Son pas de ${file.step} min ne se combine pas avec celui de ${step} min des autres fichiers.` });
      continue;
    }
    const all = file.step === step ? file.points : refine(file.points, file.step, step);
    // Deux exports du même compteur donnent les mêmes valeurs, à l'arrondi des kW près.
    const clash = all.map((p) => [p, seen.get(+p.t)])
      .filter(([p, o]) => o && o.step === file.step && Math.abs(o.v - p.v) > Math.max(10, 0.02 * o.v));
    if (clash.length > Math.max(2, all.length * 0.05)) {
      failures.push({ name: file.name, message: `Ses valeurs diffèrent de celles de « ${clash[0][1].name} » aux mêmes dates : il vient sans doute d'un autre compteur.` });
      continue;
    }
    const fresh = all.filter((p) => !seen.has(+p.t));
    duplicates += all.length - fresh.length;
    for (const p of fresh) seen.set(+p.t, { v: p.v, step: file.step, name: file.name });
    points = points.concat(fresh);
    kept.push(file);
  }
  const same = (key) => (kept.every((f) => f[key] === kept[0][key]) ? kept[0][key] : null);
  return {
    names: kept.map((f) => f.name),
    failures,
    result: {
      points: points.sort((a, b) => a.t - b.t),
      step,
      unit: same('unit'),
      stamp: kept.some((f) => f.stamp === 'start') ? 'start' : 'end',
      empty: kept.reduce((n, f) => n + f.empty, 0),
      duplicates,
      signal: kept[0].signal,
      index: kept.some((f) => f.index),
      irregular: kept.some((f) => f.irregular),
    },
  };
}

/** « 1 440 mesures, pas de 30 min, kW convertis en W » (unit null = unités différentes selon les fichiers) */
export function describeResult({ points, step, unit, stamp, empty, duplicates = 0, signal = false, index = false, irregular = false }) {
  const n = (x) => x.toLocaleString('fr-FR');
  const s = (x) => (x > 1 ? 's' : '');
  return [
    `${n(points.length)} mesure${s(points.length)}`,
    step === 1440 ? 'une par jour' : `pas de ${n(Math.round(step))} min`,
    signal ? '' : unit === 'W' ? 'valeurs en W' : unit ? `${unit} convertis en W` : 'unités converties en W',
    index ? "index cumulé converti en consommation de chaque intervalle" : '',
    irregular ? 'relevés irréguliers ramenés à un pas fixe' : '',
    stamp === 'start' ? 'heures de début recalées sur la fin de mesure' : '',
    empty ? `${n(empty)} ligne${s(empty)} sans valeur ignorée${s(empty)}` : '',
    duplicates ? `${n(duplicates)} mesure${s(duplicates)} en double ignorée${s(duplicates)}` : '',
  ].filter(Boolean).join(', ');
}
