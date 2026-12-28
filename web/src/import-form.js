// Import d'un ou plusieurs fichiers dans un formulaire : lecture automatique, puis choix des colonnes en cas de
// doute (ou à la demande, avec « Corriger la lecture »). La logique est dans import.js.
import { ImportError, UNITS, analyzeTables, describeResult, groupEntries, mergeGroups, readFiles } from './import.js';

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const DOUBTS = { date: 'la date', value: 'la colonne de consommation', unit: "l'unité" };

/**
 * `signal` = courbe explicative (température…) : pas d'unité à choisir.
 * @param {HTMLInputElement} input champ fichier ; le choix des colonnes s'affiche juste après son étiquette
 * @param {{ onPoints: (points: object[], name: string) => void, onStatus: (msg: string, kind?: string) => void }} handlers
 */
export function bindFileImport(input, { onPoints, onStatus, signal = false }) {
  const label = input.closest('label');
  const box = el('div', { className: 'import-fix', hidden: true });
  if (label.dataset.source) box.dataset.source = label.dataset.source;
  label.after(box);
  let current = 0; // des fichiers choisis pendant la lecture des précédents l'emportent

  const message = (err) => {
    if (err instanceof ImportError) return err.message;
    console.error(err);
    return `Ce fichier n'a pas pu être lu. Détail technique : ${err.message}`;
  };
  const plural = (names) => (names.length === 1 ? names[0] : `${names.length} fichiers`);

  /** Met les fichiers bout à bout et affiche le résultat ; `unread` = fichiers écartés dès la lecture. */
  function deliver(groups, unread) {
    const { result, names, failures } = mergeGroups(groups);
    const skipped = [...unread, ...failures];
    try {
      onPoints(result.points, plural(names));
    } catch (err) {
      console.error(err);
      throw new ImportError(`Le fichier est bien lu (${describeResult(result)}), mais ce navigateur n'arrive pas à l'afficher. Détail technique : ${err.message}`);
    }
    onStatus([
      `${plural(names)} : ${describeResult(result)}.`,
      skipped.length ? `Non importé${skipped.length > 1 ? 's' : ''} : ${skipped.map((f) => `${f.name} (${f.message.replace(/\.$/, '')})`).join(' ; ')}.` : '',
    ].filter(Boolean).join(' '), skipped.length ? 'error' : 'ok');
    const button = el('button', { type: 'button', className: 'ghost small', textContent: 'Corriger la lecture' });
    button.addEventListener('click', () => ask(groups, groups, unread));
    box.replaceChildren(button);
    box.hidden = false;
  }

  /** Demande comment lire chaque groupe de `queue`, l'un après l'autre, puis importe tous les groupes. */
  function ask(queue, groups, unread) {
    const [group, ...rest] = queue;
    const { columns, doubts, entries } = group;
    const layout = { ...group.layout };
    const select = (text, options, value, onChange) => {
      const s = el('select', {}, ...options.map(([v, t]) => el('option', { value: v, textContent: t })));
      s.value = value;
      s.addEventListener('change', () => onChange(s.value));
      return el('label', {}, text, s);
    };
    const named = columns.map((c) => [String(c.index), c.sample ? `${c.label} (ex. ${c.sample})` : c.label]);

    const apply = el('button', { type: 'button', className: 'primary', textContent: rest.length ? 'Continuer' : 'Importer avec ces choix' });
    apply.addEventListener('click', () => {
      try {
        if (!layout.unit && !signal) throw new ImportError("Choisissez l'unité des valeurs.");
        const settled = groups.map((g) => (g === group ? { ...g, layout, doubts: [] } : g));
        if (rest.length) ask(rest, settled, unread);
        else deliver(settled, unread);
      } catch (err) {
        onStatus(message(err), 'error');
      }
    });

    const { rows, guess } = entries[0];
    const preview = rows.slice(guess.first).filter((r) => r.some((c) => String(c).trim())).slice(0, 3);
    const who = groups.length > 1 || entries.length > 1
      ? `${entries[0].name}${entries.length > 1 ? ` et ${entries.length - 1} autre${entries.length > 2 ? 's' : ''} aux mêmes colonnes` : ''}. ` : '';
    box.replaceChildren(
      el('p', { className: 'market-note', textContent: who + (doubts.length
        ? `À vérifier avant l'import : ${doubts.map((d) => (signal && d === 'value' ? 'la colonne à utiliser' : DOUBTS[d])).join(' et ')}.`
        : 'Indiquez comment lire ce fichier.') }),
      el('div', { className: 'import-grid' },
        select('Date', named, String(layout.date), (v) => { layout.date = +v; }),
        select('Heure', [['', 'Dans la même colonne que la date'], ...named], String(layout.time ?? ''), (v) => { layout.time = v === '' ? null : +v; }),
        select(signal ? 'Valeur' : 'Consommation', named, String(layout.value), (v) => { layout.value = +v; }),
        ...(signal ? [] : [select('Unité', [...(layout.unit ? [] : [['', 'À choisir']]), ...UNITS.map((u) => [u, u])], layout.unit ?? '', (v) => { layout.unit = v || null; })]),
        select("L'heure indique", [['end', 'la fin de la mesure'], ['start', 'le début de la mesure']], layout.stamp, (v) => { layout.stamp = v; })),
      el('div', { className: 'table-wrap' }, el('table', {},
        el('thead', {}, el('tr', {}, ...columns.map((c) => el('th', { textContent: c.label })))),
        el('tbody', {}, ...preview.map((r) => el('tr', {}, ...columns.map((c) => el('td', { textContent: r[c.index] ?? '' }))))))),
      el('div', { className: 'actions' }, apply),
    );
    box.hidden = false;
  }

  input.addEventListener('change', async () => {
    const chosen = [...input.files];
    if (!chosen.length) return;
    const turn = ++current;
    box.hidden = true;
    onStatus(`Lecture de ${plural(chosen.map((f) => f.name))}…`);
    const entries = [];
    const unread = [];
    for (const file of chosen) {
      try {
        for (const { name, tables } of await readFiles(new Uint8Array(await file.arrayBuffer()), file.name)) {
          try {
            entries.push({ name, ...analyzeTables(tables, { signal }) });
          } catch (err) {
            unread.push({ name, message: message(err) });
          }
        }
      } catch (err) {
        unread.push({ name: file.name, message: message(err) });
      }
      if (turn !== current) return;
    }
    if (!entries.length) {
      onStatus(unread.length === 1 ? unread[0].message : `Aucun fichier importé. ${unread.map((f) => `${f.name} : ${f.message}`).join(' ')}`, 'error');
      return;
    }
    try {
      const groups = groupEntries(entries);
      const doubtful = groups.filter((g) => g.doubts.length);
      if (doubtful.length) {
        onStatus(`${plural(entries.map((e) => e.name))} : lecture à confirmer.`);
        ask(doubtful, groups, unread);
      } else deliver(groups, unread);
    } catch (err) {
      onStatus(message(err), 'error');
    }
  });
}
