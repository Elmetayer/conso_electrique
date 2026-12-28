import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { analyzeTables, decodeText, describeResult, extractPoints, groupEntries, importText, mergeGroups, parseDelimited, readFiles, readNumber, readWhen } from './import.js';
import { dateFormat, serialToText } from './xlsx.js';

const analyze = (text) => analyzeTables([{ name: '', rows: parseDelimited(text) }]);
const read = (text) => importText(text).map((p) => [p.t.toISOString().slice(0, 16), p.v]);
const EXPECTED = [['2025-11-18T00:30', 412], ['2025-11-18T01:00', 512], ['2025-11-18T01:30', 300]];

describe('formats reconnus sans confirmation', () => {
  const cases = {
    'Enedis, ancien CSV': 'Horodate;Valeur\n2025-11-18T00:30:00+01:00;412\n2025-11-18T01:00:00+01:00;512\n2025-11-18T01:30:00+01:00;300',
    'Enedis, onglet « Consommation Horaire »': 'Début,Fin,Valeur (en kW)\n18/11/2025 00:00:00,18/11/2025 00:30:00,"0,412"\n18/11/2025 00:30:00,18/11/2025 01:00:00,"0,512"\n18/11/2025 01:00:00,18/11/2025 01:30:00,"0,300"',
    'EDF, un bloc par jour': 'Récapitulatif de mes puissances atteintes en W\n\nDate et heure de relève par le distributeur;Puissance atteinte (W);Nature de la donnée\n18/11/2025;;\n00:30:00;412;Réelle\n01:00:00;512;Réelle\n01:30:00;300;Réelle',
    'Enedis R63': `Identifiant PRM;Date de début;Date de fin;Grandeur physique;Grandeur métier;Etape métier;Unité;Horodate;Valeur;Nature;Pas\n${['00:30:00;412', '01:00:00;512', '01:30:00;300'].map((x) => `12345678901234;2025-11-18;2025-11-19;PA;CONS;BRUT;W;2025-11-18 ${x};B;PT30M`).join('\n')}`,
    'date et heure séparées': 'Date de la mesure;Heure de la mesure;Valeur;Unité\n18-11-2025;00:30;412;W\n18-11-2025;01:00;512;W\n18-11-2025;01:30;300;W',
    'énergie en kWh': '"Date";"kWh"\n"18/11/2025 00:30";"0,206"\n"18/11/2025 01:00";"0,256"\n"18/11/2025 01:30";"0,15"',
    'colonnes inversées, tabulations': 'Puissance (W)\tHorodatage\n412\t18/11/2025 00:30\n512\t18/11/2025 01:00\n300\t18/11/2025 01:30',
    'heure de début seule': 'Début;Puissance (W)\n18/11/2025 0:00;412\n18/11/2025 0:30;512\n18/11/2025 1:00;300',
    'unité dans chaque cellule': 'Énergie;Date;Consommation\nÉlectricité;"18/11/2025 00:30:00";"0.206 kWh"\nÉlectricité;"18/11/2025 01:00:00";"256 Wh"\nÉlectricité;"18/11/2025 01:30:00";"0.15 kWh"',
    'heure UTC': 'Horodate;Valeur\n2025-11-17T23:30:00Z;412\n2025-11-18T00:00:00Z;512\n2025-11-18T00:30:00Z;300',
    'sans en-tête': '18/11/2025 00:30;412\n18/11/2025 01:00;512\n18/11/2025 01:30;300',
    'dates Excel en nombres': 'Horodate;Valeur;Unité\n45979,0208333333;0,412;Kilowatt\n45979,0416666667;0,512;Kilowatt\n45979,0625;0,3;Kilowatt',
  };
  for (const [name, text] of Object.entries(cases)) {
    it(name, () => {
      expect(analyze(text).guess.doubts).toEqual([]);
      expect(read(text)).toEqual(EXPECTED);
    });
  }
});

describe('lecture', () => {
  it("lit l'unité dans le préambule Enedis", () => {
    const text = 'Identifiant PRM;Type de donnees;Date de debut;Date de fin;Unite\n12345678901234;Courbe de charge;18/11/2025;19/11/2025;kW\nHorodate;Valeur\n2025-11-18T00:30:00;0,412\n2025-11-18T01:00:00;0,512';
    expect(read(text)).toEqual(EXPECTED.slice(0, 2));
  });
  it('rattache le minuit de fin de journée au lendemain', () => {
    expect(read('Date;Heure;Puissance (W)\n18/11/2025;23:30;1\n18/11/2025;00:00;2\n19/11/2025;00:30;3').map((r) => r[0]))
      .toEqual(['2025-11-18T23:30', '2025-11-19T00:00', '2025-11-19T00:30']);
    // Minuit en tête de journée reste où il est.
    expect(read('Date;Heure;Puissance (W)\n18/11/2025;23:30;1\n19/11/2025;00:00;2\n19/11/2025;00:30;3')[1][0]).toBe('2025-11-19T00:00');
  });
  it('déduit que des journées complètes de 0 h à 23 h 30 sont datées du début', () => {
    const lines = Array.from({ length: 48 }, (_, i) => `18/11/2025 ${Math.floor(i / 2)}:${i % 2 ? '30' : '00'};100`);
    const { result } = analyze(`Date;Puissance (W)\n${lines.join('\n')}`);
    expect(result.stamp).toBe('start');
    expect(result.points.at(-1).t.toISOString()).toBe('2025-11-19T00:00:00.000Z');
  });
  it('garde la consommation, pas la production ni le bloc suivant', () => {
    const rows = ['00:30', '01:00', '01:30'];
    const r63 = ['PROD;9', 'CONS;5'].flatMap((x) => rows.map((h) => `${x.split(';')[0]};W;2025-11-18 ${h};${x.split(';')[1]}`));
    expect(read(`Grandeur métier;Unité;Horodate;Valeur\n${r63.join('\n')}`).map((r) => r[1])).toEqual([5, 5, 5]);
    const block = (v) => `Horodate;Valeur\n${rows.map((h) => `2025-11-18 ${h};${v}`).join('\n')}\n`;
    expect(read(block(100) + block(900)).map((r) => r[1])).toEqual([100, 100, 100]);
  });
  it('réunit des exports mis bout à bout', () => {
    const day = (d) => `Horodate;Valeur\n${d}T00:30:00;100\n${d}T01:00:00;200\n`;
    expect(read(day('2025-11-18') + day('2025-11-19'))).toHaveLength(4);
  });
  it('compte les lignes sans valeur', () => {
    expect(describeResult(analyze('Horodate;Valeur (kW)\n18/11/2025 00:30;0,412\n18/11/2025 01:00;0,5\n18/11/2025 01:30;').result))
      .toBe('2 mesures, pas de 30 min, kW convertis en W, 1 ligne sans valeur ignorée');
  });
  it('décode Windows-1252 et UTF-16', () => {
    expect(decodeText(Uint8Array.from([0x44, 0xe9, 0x62, 0x75, 0x74]))).toBe('Début');
    expect(decodeText(Uint8Array.from([0xff, 0xfe, 0x44, 0, 0xe9, 0]))).toContain('Dé');
  });
  it('lit dates et nombres', () => {
    expect(readWhen('31/02/2025 00:30')).toBeNull();
    expect(readWhen('04/13/2025')).toBeNull();
    expect(readWhen('1/4/26 0h30')).toEqual({ day: Date.UTC(2026, 3, 1), ms: 1_800_000, utc: false });
    expect(['1 234,5', '1.234,5', '1,234.5', '412 W', '', 'n/a'].map(readNumber)).toEqual([1234.5, 1234.5, 1234.5, 412, NaN, NaN]);
  });
});

describe('doutes et refus', () => {
  it("demande l'unité quand rien ne l'indique", () => {
    const { guess, rows } = analyze('Horodate;Valeur\n18/11/2025 00:30;0,412\n18/11/2025 01:00;0,512');
    expect(guess.doubts).toEqual(['unit']);
    expect(guess.layout.unit).toBeNull();
    expect(extractPoints(rows, guess, { ...guess.layout, unit: 'kWh' }).points.map((p) => p.v)).toEqual([824, 1024]);
  });
  it('demande la colonne quand plusieurs conviennent', () => {
    expect(analyze('Date;Conso HP (kWh);Conso HC (kWh)\n18/11/2025 00:30;0,1;0\n18/11/2025 01:00;0,2;0').guess.doubts).toEqual(['value']);
  });
  it('explique les refus', () => {
    expect(() => importText('a;b\nc;d')).toThrow(/Aucune mesure/);
    expect(() => importText('Date;Valeur (en kWh)\n18/11/2025;12,3\n19/11/2025;10,1')).toThrow(/journaliers/);
    expect(() => importText('Horodate;Valeur\n2025-11-18T00:00:00;12300\n2025-11-19T00:00:00;10100')).toThrow(/journaliers/);
    expect(() => importText('Horodate;Type de releve;EAS F1;EAS F2\n2025-11-18T00:00:00;Arrete quotidien;12300;4\n2025-11-19T00:00:00;Arrete quotidien;12400;5')).toThrow(/index/);
    const two = ['00:30', '01:00', '01:30'].flatMap((h, i) => [`111;18/11/2025 ${h};${100 + i}`, `222;18/11/2025 ${h};${200 + i}`]);
    expect(() => importText(`PRM;Horodate;Valeur\n${two.join('\n')}`)).toThrow(/plusieurs séries/);
  });
  it('refuse les fichiers illisibles', async () => {
    await expect(readFiles(Uint8Array.from([]))).rejects.toThrow(/vide/);
    await expect(readFiles(Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0]))).rejects.toThrow(/ancien format/);
    await expect(readFiles(strToU8('PK\x03\x04abîmé'))).rejects.toThrow(/illisible/);
    await expect(readFiles(zipSync({ 'photo.png': strToU8('x') }))).rejects.toThrow(/aucun fichier/);
  });
});

describe('Excel et ZIP', () => {
  const sheet = (rows) => strToU8(`<worksheet><sheetData>${rows}</sheetData></worksheet>`);
  const workbook = zipSync({
    'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="Consommation Journalière" sheetId="1" r:id="rId1"/><sheet name="Consommation Horaire" sheetId="2" r:id="rId2"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>'),
    'xl/sharedStrings.xml': strToU8('<sst><si><t>Début</t></si><si><r><t>Va</t></r><r><t>leur (en kW)</t></r></si></sst>'),
    'xl/styles.xml': strToU8('<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd/mm/yyyy\\ hh:mm"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164" applyNumberFormat="1"><alignment/></xf><xf numFmtId="14"/></cellXfs></styleSheet>'),
    'xl/worksheets/sheet1.xml': sheet('<row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="str"><v>Valeur (en kWh)</v></c></row><row r="2"><c r="A2" s="2"><v>45979</v></c><c r="B2"><v>12.3</v></c></row><row r="3"><c r="A3" s="2"><v>45980</v></c><c r="B3"><v>9</v></c></row>'),
    'xl/worksheets/sheet2.xml': sheet('<row r="1" spans="3:5"/><row r="16"><c r="C16" t="s"><v>0</v></c><c r="D16" s="1"/><c r="E16" t="s"><v>1</v></c></row><row r="17"><c r="C17" s="1"><v>45979</v></c><c r="E17"><v>0.412</v></c></row><row r="18"><c r="C18" s="1"><v>45979.020833333336</v></c><c r="E18"><v>0.512</v></c></row>'),
  });
  const points = async (bytes) => analyzeTables((await readFiles(bytes))[0].tables).result.points.map((p) => [p.t.toISOString().slice(0, 16), p.v]);

  it('choisit la feuille horaire du classeur', async () => {
    expect(await points(workbook)).toEqual(EXPECTED.slice(0, 2));
  });
  it('ouvre un CSV ou un classeur placé dans un ZIP', async () => {
    expect(await points(zipSync({ 'export.xlsx': workbook }))).toEqual(EXPECTED.slice(0, 2));
    expect(await points(zipSync({ 'a.csv': strToU8('Horodate;Valeur\n18/11/2025 00:30;412\n18/11/2025 01:00;512') }))).toEqual(EXPECTED.slice(0, 2));
  });
  it('reconnaît les formats de date', () => {
    expect(dateFormat(0)).toBeNull();
    expect(dateFormat(165, '0.00')).toBeNull();
    expect(dateFormat(165, '[Red]0.00')).toBeNull();
    expect(dateFormat(165, '[$-40C]dd/mm/yyyy')).toEqual({ date: true, time: false });
    expect(serialToText(0.5, { date: false, time: true })).toBe('12:00:00');
  });
});

describe('plusieurs fichiers', () => {
  const entry = (name, text) => ({ name, ...analyze(text) });
  const merge = (...entries) => mergeGroups(groupEntries(entries));
  const file = (day, values, { title = 'Horodate;Valeur (W)', step = 30 } = {}) => `${title}\n${values
    .map((v, i) => { const m = (i + 1) * step; return `${day}/11/2025 ${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')};${v}`; }).join('\n')}`;

  it('met les périodes bout à bout, dans le désordre, sans compter deux fois une mesure', () => {
    const { result, names, failures } = merge(
      entry('b', file('19', [300, 400])), entry('a', file('18', [100, 200])), entry('a bis', file('18', [100, 200, 250])));
    expect(result.points.map((p) => p.v)).toEqual([100, 200, 250, 300, 400]);
    expect(result.duplicates).toBe(2);
    expect(names).toHaveLength(3);
    expect(failures).toEqual([]);
  });
  it("réunit des formats et des unités différents", () => {
    const { result } = merge(entry('w', file('18', [100, 200])), entry('kw', 'Date;Puissance (kW)\n19/11/2025 00:30;0,3\n19/11/2025 01:00;0,4'));
    expect(result.points.map((p) => p.v)).toEqual([100, 200, 300, 400]);
    expect(describeResult(result)).toContain('unités converties en W');
  });
  it('ramène un pas de 60 min à 30 min sans changer l\'énergie', () => {
    const { result } = merge(entry('60', file('18', [100, 200], { step: 60 })), entry('30', file('19', [300, 400])));
    expect(result.step).toBe(30);
    expect(result.points.map((p) => [p.t.toISOString().slice(8, 16), p.v])).toEqual(
      [['18T00:30', 100], ['18T01:00', 100], ['18T01:30', 200], ['18T02:00', 200], ['19T00:30', 300], ['19T01:00', 400]]);
  });
  it('écarte un fichier d\'un autre compteur, et le dit', () => {
    const { result, names, failures } = merge(entry('a', file('18', [100, 200, 300, 400])), entry('b', file('18', [900, 800, 700, 600])));
    expect(names).toEqual(['a']);
    expect(result.points).toHaveLength(4);
    expect(failures[0]).toMatchObject({ name: 'b', message: expect.stringMatching(/« a ».*autre compteur/) });
  });
  it('lit un fichier douteux comme ceux qui ont les mêmes colonnes', () => {
    const title = 'Horodate;Valeur';
    const groups = groupEntries([entry('absence', file('18', [20, 30], { title })), entry('normal', file('19', [300, 400], { title }))]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ doubts: [], layout: { unit: 'W' } });
  });
  it('lit chaque fichier d\'une archive ZIP', async () => {
    const zip = zipSync({ 'export/s1.csv': strToU8(file('18', [100, 200])), 'export/s2.csv': strToU8(file('19', [300, 400])) });
    const files = await readFiles(zip, 'export.zip');
    expect(files.map((f) => f.name)).toEqual(['s1.csv', 's2.csv']);
    expect(mergeGroups(groupEntries(files.map((f) => ({ name: f.name, ...analyzeTables(f.tables) })))).result.points).toHaveLength(4);
  });
});

describe('courbe explicative (mode signal)', () => {
  const signal = (text) => analyzeTables([{ name: '', rows: parseDelimited(text) }], { signal: true });
  const values = (r) => r.result.points.map((p) => [p.t.toISOString().slice(0, 16), p.v]);
  it('lit une température par jour, sans conversion ni doute', () => {
    const r = signal('Date;Tmin;Tmax;Température moyenne (°C)\n18/11/2025;-2;4;1,5\n19/11/2025;-3;2;-0,5 °C\n20/11/2025;0;6;3');
    expect(r.guess.doubts).toEqual([]);
    expect(values(r)).toEqual([['2025-11-19T00:00', 1.5], ['2025-11-20T00:00', -0.5], ['2025-11-21T00:00', 3]]);
    expect(describeResult(r.result)).toBe('3 mesures, une par jour, heures de début recalées sur la fin de mesure');
  });
  it('lit une température horaire et demande la colonne si plusieurs conviennent', () => {
    expect(values(signal('time,temperature_2m (°C)\n2025-11-18T00:00,3.2\n2025-11-18T01:00,3\n2025-11-18T02:00,2.8'))).toHaveLength(3);
    expect(signal('Date;Humidité;Vent\n18/11/2025;80;12\n19/11/2025;70;20\n20/11/2025;75;9').guess.doubts).toEqual(['value']);
  });
  it('garde le refus des totaux journaliers pour une consommation', () => {
    expect(() => analyze('Date;Consommation (kWh)\n18/11/2025;12\n19/11/2025;14\n20/11/2025;13')).toThrow(/totaux journaliers/);
  });
});

describe("fichiers d'appareils et de capteurs", () => {
  const T0 = Date.UTC(2026, 10, 1);
  const at = (min) => new Date(T0 + min * 60_000).toISOString();
  const lines = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('\n');
  const kWh = ({ result: r }) => r.points.reduce((s, p) => s + p.v, 0) * r.step / 60_000;
  const signal = (text) => analyzeTables([{ name: '', rows: parseDelimited(text) }], { signal: true });

  it('convertit un index cumulé, remise à zéro comprise', () => {
    const r = analyze(`Date;Compteur (kWh)\n${lines(200, (i) => `${at(i * 60).slice(0, 16)};${(i < 150 ? 1200 + i * 0.2 : (i - 150) * 0.2).toFixed(1)}`)}`);
    expect(r.result.index).toBe(true);
    expect(r.result.points[0]).toEqual({ t: new Date(T0 + 3_600_000), v: 200 });
    expect(kWh(r)).toBeCloseTo(198 * 0.2);
  });
  it("ne prend pas pour un index un appareil qui sert une seule fois", () => {
    const r = analyze(`Date;Énergie (kWh)\n${lines(300, (i) => `${at(i * 60).slice(0, 16)};${i === 100 ? 1.5 : 0}`)}`);
    expect(r.result.index).toBe(false);
    expect(kWh(r)).toBeCloseTo(1.5);
  });
  it("demande l'unité d'un index qui ne la donne pas", () => {
    expect(analyze(`Date;Consommation\n${lines(48, (i) => `${at(i * 60).slice(0, 16)};${1200 + i}`)}`).guess.doubts).toEqual(['unit']);
  });
  it('tient la dernière valeur d’un capteur irrégulier, sauf quand il est indisponible', () => {
    const rows = lines(40, (i) => `sensor.prise,${i % 2 ? '0.0' : '2000.0'},${at(i * 700 + (i % 2 ? 183 : 0)).replace('.000Z', '.123Z')}`);
    const text = `entity_id,state,last_changed\n${rows}`;
    const r = analyze(text);
    expect(r.result).toMatchObject({ irregular: true, step: 10, unit: 'W' });
    expect(kWh(r)).toBeCloseTo((20 * 883 * 2) / 60, 0);
    // coupé une heure après le premier allumage
    const cut = analyze(text.replace('sensor.prise,0.0', `sensor.prise,unavailable,${at(60)}\nsensor.prise,0.0`));
    expect(kWh(r) - kWh(cut)).toBeCloseTo((823 * 2) / 60, 0);
  });
  it('refuse plusieurs capteurs et des énergies à pas irrégulier', () => {
    expect(() => analyze(`entity_id,state,last_changed\n${lines(30, (i) => `sensor.${i % 2},${i},${at(i * 30)}`)}`)).toThrow(/plusieurs capteurs/);
    expect(() => analyze(`Date;Énergie (kWh)\n${lines(40, (i) => `${at(i * 37 + (i * i) % 23)};${i % 3}`)}`)).toThrow(/instants irréguliers/);
  });
  it("garde un compteur dont le pas passe de 60 à 30 minutes", () => {
    const text = `Horodate;Valeur\n${lines(48, (i) => `${at(i * 60)};${100 + (i % 5)}`)}\n${lines(96, (i) => `${at(48 * 60 + i * 30)};${200 + (i % 5)}`)}`;
    expect(analyze(text).result).toMatchObject({ step: 30, irregular: false });
  });
  it('lit les dates Unix, compactes et américaines', () => {
    const first = (r) => r.result.points[0].t.toISOString().slice(0, 16);
    expect(first(analyze(`Timestamp,Power (W)\n${lines(48, (i) => `${T0 / 1000 + i * 1800 + 1800},${100 + (i % 7)}`)}`))).toBe('2026-11-01T01:30');
    expect(first(analyze(`time,power\n${lines(48, (i) => `${T0 + i * 1_800_000},${100 + (i % 7)}`)}`))).toBe('2026-11-01T01:00');
    expect(signal(`NUM_POSTE;AAAAMMJJ;RR;TN;TX;TM\n${lines(20, (i) => `69029001;202611${String(i + 1).padStart(2, '0')};0;1;9;${i}`)}`).result.points[3])
      .toEqual({ t: new Date(Date.UTC(2026, 10, 5)), v: 3 });
    expect(readWhen('11/18/2025 12:30 AM')).toMatchObject({ day: Date.UTC(2025, 10, 18), ms: 30 * 60_000 });
    expect(readWhen('11/18/2025 1:00 PM').ms).toBe(13 * 3_600_000);
  });
});
