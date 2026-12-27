// Import d'un fichier dans un formulaire : lecture automatique, puis choix des colonnes en cas de doute
// (ou à la demande, avec « Corriger la lecture »). La logique est dans import.js.
import { ImportError, UNITS, analyzeTables, describeResult, extractPoints, readTables } from './import.js';

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const DOUBTS = { date: 'la date', value: 'la colonne de consommation', unit: "l'unité" };

/**
 * @param {HTMLInputElement} input champ fichier ; le choix des colonnes s'affiche juste après son étiquette
 * @param {{ onPoints: (points: object[], name: string) => void, onStatus: (msg: string, kind?: string) => void }} handlers
 */
export function bindFileImport(input, { onPoints, onStatus }) {
  const box = el('div', { className: 'import-fix', hidden: true });
  if (input.closest('label').dataset.source) box.dataset.source = input.closest('label').dataset.source;
  input.closest('label').after(box);
  let current = 0; // un second fichier choisi pendant la lecture du premier l'emporte

  const message = (err) => {
    if (err instanceof ImportError) return err.message;
    console.error(err);
    return "Ce fichier n'a pas pu être lu.";
  };
  const deliver = (name, result) => {
    onPoints(result.points, name);
    onStatus(`${name} : ${describeResult(result)}.`, 'ok');
  };

  function showFixButton(name, found) {
    const button = el('button', { type: 'button', className: 'ghost small', textContent: 'Corriger la lecture' });
    button.addEventListener('click', () => showChoices(name, found));
    box.replaceChildren(button);
    box.hidden = false;
  }

  function showChoices(name, { rows, guess, result }) {
    const { columns, doubts } = guess;
    const layout = { ...guess.layout };
    const select = (label, options, value, onChange) => {
      const s = el('select', {}, ...options.map(([v, text]) => el('option', { value: v, textContent: text })));
      s.value = value;
      s.addEventListener('change', () => onChange(s.value));
      return el('label', {}, label, s);
    };
    const named = columns.map((c) => [String(c.index), c.sample ? `${c.label} (ex. ${c.sample})` : c.label]);
    const index = (v) => (v === '' ? null : +v);

    const apply = el('button', { type: 'button', className: 'primary', textContent: 'Importer avec ces choix' });
    apply.addEventListener('click', () => {
      try {
        if (!layout.unit) throw new ImportError("Choisissez l'unité des valeurs.");
        const fixed = extractPoints(rows, guess, layout);
        deliver(name, fixed);
        showFixButton(name, { rows, guess: { ...guess, layout: { ...layout }, doubts: [] }, result: fixed });
      } catch (err) {
        onStatus(message(err), 'error');
      }
    });

    const preview = rows.slice(guess.first).filter((r) => r.some((c) => String(c).trim())).slice(0, 3);
    box.replaceChildren(
      el('p', { className: 'market-note', textContent: doubts.length
        ? `À vérifier avant l'import : ${doubts.map((d) => DOUBTS[d]).join(' et ')}.`
        : 'Indiquez comment lire ce fichier.' }),
      el('div', { className: 'import-grid' },
        select('Date', named, String(layout.date), (v) => { layout.date = +v; }),
        select('Heure', [['', 'Dans la même colonne que la date'], ...named], String(layout.time ?? ''), (v) => { layout.time = index(v); }),
        select('Consommation', named, String(layout.value), (v) => { layout.value = +v; }),
        select('Unité', [...(layout.unit ? [] : [['', 'À choisir']]), ...UNITS.map((u) => [u, u])], layout.unit ?? '', (v) => { layout.unit = v || null; }),
        select("L'heure indique", [['end', 'la fin de la mesure'], ['start', 'le début de la mesure']], layout.stamp ?? result.stamp, (v) => { layout.stamp = v; })),
      el('div', { className: 'table-wrap' }, el('table', {},
        el('thead', {}, el('tr', {}, ...columns.map((c) => el('th', { textContent: c.label })))),
        el('tbody', {}, ...preview.map((r) => el('tr', {}, ...columns.map((c) => el('td', { textContent: r[c.index] ?? '' }))))))),
      el('div', { className: 'actions' }, apply),
    );
    box.hidden = false;
  }

  input.addEventListener('change', async () => {
    const file = input.files[0];
    if (!file) return;
    const turn = ++current;
    box.hidden = true;
    onStatus(`Lecture de ${file.name}…`);
    try {
      const tables = await readTables(new Uint8Array(await file.arrayBuffer()), file.name);
      if (turn !== current) return;
      const found = analyzeTables(tables);
      if (found.guess.doubts.length) {
        onStatus(`${file.name} : lecture à confirmer.`);
        showChoices(file.name, found);
      } else {
        deliver(file.name, found.result);
        showFixButton(file.name, found);
      }
    } catch (err) {
      if (turn === current) onStatus(message(err), 'error');
    }
  });
}
