// Lecture minimale d'un classeur Excel (.xlsx) ou d'une archive .zip, dans le navigateur.
// Chargé à la demande par import.js : seul un fichier compressé en a besoin.
import { strFromU8, unzipSync } from 'fflate';

const pad = (n) => String(n).padStart(2, '0');

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s) => s.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) => {
  if (hex) return String.fromCodePoint(parseInt(hex, 16));
  if (dec) return String.fromCodePoint(+dec);
  return ENTITIES[name] ?? all;
});
const attr = (tag, name) => tag.match(new RegExp(`(?:^|\\s)(?:\\w+:)?${name}="([^"]*)"`))?.[1];
/** Texte d'un <si> ou d'un <is> : les morceaux <t> mis bout à bout, sans les annotations phonétiques. */
const richText = (xml) => [...xml.replace(/<rPh[\s\S]*?<\/rPh>/g, '').matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)]
  .map((m) => unescapeXml(m[1])).join('');

/** Un format de nombre Excel affiche-t-il une date et/ou une heure ? */
export function dateFormat(id, code) {
  if (code == null) {
    if (id >= 14 && id <= 17) return { date: true, time: false };
    if (id === 22) return { date: true, time: true };
    if ((id >= 18 && id <= 21) || (id >= 45 && id <= 47)) return { date: false, time: true };
    return null;
  }
  // Sans les textes entre guillemets, les caractères échappés et les [couleurs] ; [h] (durée) reste une heure.
  const c = code.replace(/"[^"]*"|\\.|_.|\*./g, '').replace(/\[(h+|m+|s+)\]/gi, '$1').replace(/\[[^\]]*\]/g, '').split(';')[0].toLowerCase();
  const date = /[yjda]/.test(c) && !/general|standard/.test(c);
  const time = /[hs]/.test(c) && !/general|standard/.test(c);
  return date || time ? { date, time } : null;
}

/** Numéro de série Excel -> "2025-11-18T00:30:00", "2025-11-18" ou "00:30:00", selon le format de la cellule. */
export function serialToText(serial, { date, time }, date1904 = false) {
  const s = Math.round(serial * 86_400);
  const d = new Date(Date.UTC(1899, 11, 30) + (s + (date1904 ? 1462 * 86_400 : 0)) * 1000);
  const hms = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  if (!date && serial < 1) return hms;
  const ymd = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return time || s % 86_400 ? `${ymd}T${hms}` : ymd;
}

const columnIndex = (ref) => {
  let n = 0;
  for (const ch of ref) {
    const c = ch.charCodeAt(0) - 64;
    if (c < 1 || c > 26) break;
    n = n * 26 + c;
  }
  return n - 1;
};

function readWorkbook(files) {
  // Certains outils préfixent toutes les balises (<x:row>) : on retire le préfixe.
  const xml = (path) => (files[path] ? strFromU8(files[path]).replace(/<(\/?)\w+:(?=\w)/g, '<$1') : '');
  const workbook = xml('xl/workbook.xml');
  const date1904 = /^(1|true)$/.test(attr(workbook.match(/<workbookPr[^>]*>/)?.[0] ?? '', 'date1904') ?? '');
  const targets = new Map([...xml('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\s[^>]*>/g)]
    .map(([tag]) => [attr(tag, 'Id'), attr(tag, 'Target')]));
  const strings = [...xml('xl/sharedStrings.xml').matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>|<si\s*\/>/g)].map((m) => richText(m[1] ?? ''));
  const styles = xml('xl/styles.xml');
  const codes = new Map([...styles.matchAll(/<numFmt\s[^>]*>/g)].map(([tag]) => [+attr(tag, 'numFmtId'), unescapeXml(attr(tag, 'formatCode') ?? '')]));
  const formats = [...(styles.match(/<cellXfs[\s\S]*?<\/cellXfs>/)?.[0] ?? '').matchAll(/<xf[\s/>][^>]*>?/g)]
    .map(([tag]) => { const id = +(attr(tag, 'numFmtId') ?? 0); return dateFormat(id, codes.get(id)); });

  const tables = [];
  for (const [tag] of workbook.matchAll(/<sheet\s[^>]*>/g)) {
    // attr() accepte un préfixe d'espace de noms : "id" trouve r:id (sheetId est un autre nom).
    const target = targets.get(attr(tag, 'id'));
    if (!target) continue;
    const sheet = xml(target.startsWith('/') ? target.slice(1) : `xl/${target}`);
    const rows = [];
    for (const [, body] of sheet.matchAll(/<row(?:\s[^>]*[^/>])?>([\s\S]*?)<\/row>/g)) {
      const row = [];
      for (const [, open, inner = ''] of body.matchAll(/<c((?:\s[^>]*?)?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = attr(open, 'r');
        const col = ref ? columnIndex(ref) : row.length;
        while (row.length < col) row.push('');
        const type = attr(open, 't');
        const raw = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/)?.[1];
        let text = '';
        if (type === 'inlineStr') text = richText(inner);
        else if (raw == null || type === 'e') text = '';
        else if (type === 's') text = strings[+raw] ?? '';
        else if (type === 'str' || type === 'd') text = unescapeXml(raw);
        else {
          const format = formats[+(attr(open, 's') ?? 0)];
          text = format && Number.isFinite(+raw) ? serialToText(+raw, format, date1904) : raw;
        }
        row[col] = text;
      }
      rows.push(row);
    }
    tables.push({ name: unescapeXml(attr(tag, 'name') ?? ''), rows });
  }
  return tables;
}

/**
 * Ouvre un fichier compressé. Un classeur donne ses feuilles, une archive .zip ses fichiers.
 * @returns {{ tables: {name: string, rows: string[][]}[] } | { files: {name: string, bytes: Uint8Array}[] }}
 */
export function openZip(bytes) {
  const files = unzipSync(bytes, {
    filter: ({ name }) => !/(^|\/)(__MACOSX|\.)|^xl\/(media|drawings|charts|theme)\/|\/$/.test(name) || /^_rels/.test(name),
  });
  if (files['xl/workbook.xml']) return { tables: readWorkbook(files) };
  return { files: Object.entries(files).map(([name, content]) => ({ name, bytes: content })) };
}
