// Reads a CSV file: delimiter sniffed, quotes, UTF-8 with or without BOM, header row.
import fs from 'node:fs';

export const MAX_CSV_BYTES = 200 * 1024 * 1024;

/** Decodes the bytes: UTF-8 (BOM dropped), or Windows-1252 when the file is not valid UTF-8 (old Excel exports). */
export function decode(buf) {
  let start = 0;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) start = 3;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(start)); }
  catch { return new TextDecoder('windows-1252').decode(buf.subarray(start)); }
}

/** The delimiter used by the first line, ignoring what is inside quotes. */
export function sniffDelimiter(text) {
  const counts = { ',': 0, ';': 0, '\t': 0, '|': 0 };
  let quoted = false;
  for (let i = 0; i < text.length && i < 65536; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    else if (!quoted && (c === '\n' || c === '\r')) break;
    else if (!quoted && c in counts) counts[c]++;
  }
  let best = ',', max = 0;
  for (const d of [',', ';', '\t', '|']) if (counts[d] > max) { best = d; max = counts[d]; }
  return best;
}

/** Parses the text into an array of rows (arrays of strings). Empty lines are skipped. */
export function parseCsv(text, delimiter = sniffDelimiter(text)) {
  const rows = [];
  let row = [], field = '', quoted = false, wasQuoted = false;
  const endField = () => { row.push(field); field = ''; wasQuoted = false; };
  const endRow = () => {
    endField();
    if (!(row.length === 1 && row[0] === '' && !wasQuoted)) rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') { quoted = true; wasQuoted = true; }
    else if (c === delimiter) endField();
    else if (c === '\n') endRow();
    else if (c === '\r') { if (text[i + 1] === '\n') i++; endRow(); }
    else field += c;
  }
  if (field !== '' || row.length) endRow();
  return { rows, delimiter };
}

/** Reads a file: {header, rows, delimiter}. Throws an Error with .code 'toolarge' or 'empty'. */
export function readCsvFile(file) {
  const st = fs.statSync(file);
  if (!st.isFile()) throw Object.assign(new Error('Not a file'), { code: 'file' });
  if (st.size > MAX_CSV_BYTES) throw Object.assign(new Error(`CSV file too large: ${st.size} bytes`), { code: 'toolarge' });
  const { rows, delimiter } = parseCsv(decode(fs.readFileSync(file)));
  if (!rows.length) throw Object.assign(new Error('Empty CSV file'), { code: 'empty' });
  const width = Math.max(...rows.map(r => r.length));
  const seen = new Set();
  const header = Array.from({ length: width }, (_, i) => {
    let name = String(rows[0][i] ?? '').trim() || `col${i + 1}`, k = name, n = 1;
    while (seen.has(k.toLowerCase())) k = `${name}_${++n}`;
    seen.add(k.toLowerCase());
    return k;
  });
  return { header, rows: rows.slice(1), delimiter };
}

const INT = /^-?(0|[1-9]\d{0,14})$/;
const DEC = /^-?(0|[1-9]\d*)[.,]\d+$/;

/** The SQLite type of every column: INTEGER, REAL or TEXT. Values like 0612345678 stay text (leading zero). */
export function inferTypes(header, rows) {
  return header.map((_, i) => {
    let int = true, real = true, seen = 0;
    for (const r of rows) {
      const v = r[i];
      if (v === undefined || v === '') continue;
      seen++;
      if (!INT.test(v)) int = false;
      if (!INT.test(v) && !DEC.test(v)) real = false;
      if (!int && !real) break;
    }
    if (!seen) return 'TEXT';
    return int ? 'INTEGER' : real ? 'REAL' : 'TEXT';
  });
}
