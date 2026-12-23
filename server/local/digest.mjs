// "Read it for me": a local model reads a long file and points to the lines that answer a question.
// The tool is extractive: Claude gets the exact lines of the file, with their numbers, never a text the model wrote.
// A small model can miss a line or point to a wrong one; it cannot make up content.
import fs from 'node:fs';
import path from 'node:path';

export const DIGEST_MAX_FILE = 5 * 1024 * 1024;   // 5 MB
export const DIGEST_MAX_LINES = 300;               // lines given back to Claude at most
const CHUNK_CHARS = 14000;                         // one call of the small model (about 4K tokens with the numbers)
const MAX_CHUNKS = 60;                             // the most relevant parts of a very long file only
const LINE_CUT = 400;                              // a very long line is cut in the prompt and in the answer
const MAX_SPAN = 40;                               // a range longer than this is a model that points at everything: ignored
const MAX_PER_CHUNK = 6;

const realish = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const inside = (child, dir) => { const r = path.relative(dir, child); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };

/**
 * Checks the path a tool wants to read. Only a file inside the working folder of the session (links followed),
 * never in the data folder of the app, never a declared data source, never the key of the app. Returns the real path.
 */
export function checkDigestPath(file, { cwd, dataDir, denied = [], keyFile = () => false, also = null }) {
  if (typeof file !== 'string' || !file.trim() || file.includes('\0')) throw new Error('A file path is needed.');
  const abs = path.resolve(cwd, file);
  const real = realish(abs);
  // `also`: one more folder that may be read (the saved long outputs of the session, inside the data folder).
  const extra = also && inside(real, realish(also));
  if (!extra && !inside(real, realish(cwd))) throw new Error('Only a file inside the working folder of this session can be read this way.');
  if (!extra && dataDir && (inside(real, realish(dataDir)) || inside(abs, path.resolve(dataDir)))) throw new Error('This file belongs to Marcel Deck: it is not readable this way.');
  if (denied.some(d => real === d || abs === d)) throw new Error('This file is a declared data source: use the data tools.');
  if (keyFile({ file_path: real }) || keyFile({ file_path: abs })) throw new Error('This file holds the key of the application. It is not for Claude.');
  let st;
  try { st = fs.statSync(real); } catch { throw new Error('File not found.'); }
  if (!st.isFile()) throw new Error('Not a file.');
  if (st.size > DIGEST_MAX_FILE) throw new Error(`File too large (${(st.size / 1048576).toFixed(1)} MB, 5 MB at most). Read a part of it with Read or Grep.`);
  return real;
}

/** The lines of a text file. Refuses a binary file. */
export function linesOf(buf) {
  if (buf.subarray(0, 8192).includes(0)) throw new Error('This looks like a binary file.');
  return buf.toString('utf8').split(/\r?\n/);
}

/** Parts of the file, cut at line ends, each with its first and last line number (1-based). */
export function chunksOf(lines, size = CHUNK_CHARS) {
  const out = [];
  let cur = [], len = 0, start = 1;
  lines.forEach((l, i) => {
    const t = l.length > LINE_CUT ? l.slice(0, LINE_CUT) + '…' : l;
    if (len + t.length > size && cur.length) { out.push({ from: start, to: i, text: cur.join('\n') }); cur = []; len = 0; start = i + 1; }
    cur.push(`${i + 1}: ${t}`); len += t.length + 8;
  });
  if (cur.length) out.push({ from: start, to: lines.length, text: cur.join('\n') });
  return out;
}

const words = q => [...new Set(String(q).toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) || [])];
/** When the file has too many parts: the ones whose words are closest to the question, kept in file order. */
export function pickChunks(chunks, question, max = MAX_CHUNKS) {
  if (chunks.length <= max) return chunks;
  const w = words(question);
  const score = c => { const t = c.text.toLowerCase(); return w.reduce((n, x) => n + (t.includes(x) ? 1 : 0), 0); };
  return chunks.map((c, i) => ({ c, i, s: score(c) })).sort((a, b) => b.s - a.s || a.i - b.i).slice(0, max).sort((a, b) => a.i - b.i).map(x => x.c);
}

/** Line ranges merged, inside [1, n], with `pad` lines of context around each. */
export function mergeRanges(ranges, n, pad = 1) {
  const r = ranges.map(x => [Math.max(1, Math.floor(x.from) - pad), Math.min(n, Math.floor(x.to) + pad)]).filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && a <= b).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [a, b] of r) { const last = out[out.length - 1]; if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b); else out.push([a, b]); }
  return out;
}

const STOP = new Set('the and for with that this from what which where when have does about into lines line file files show find give list more most some there their them they your then than also only very each other les des une que qui dans pour avec sur sont est pas par plus tout tous toutes ligne lignes fichier quelle quelles quels quel'.split(' '));
const fold = w => w.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
/**
 * Lines that share a rare word with the question (its first five letters: "errors" finds "ERROR"). A safety net for
 * a small model that misses the obvious lines. A word found in more than a fifth of the lines says nothing: dropped.
 */
export function wordHits(lines, question, max = 120) {
  const stems = [...new Set((fold(String(question)).match(/[a-z0-9_]{4,}/g) || []).filter(w => !STOP.has(w)).map(w => w.slice(0, 5)))];
  if (!stems.length) return [];
  const per = stems.map(() => []);
  lines.forEach((l, i) => {
    const words = fold(l.slice(0, 2000)).match(/[a-z0-9_]{4,}/g);
    if (!words) return;
    stems.forEach((st, k) => { if (words.some(w => w.startsWith(st))) per[k].push(i + 1); });
  });
  const out = new Set();
  per.forEach(list => { if (list.length && list.length <= Math.max(3, lines.length / 5)) list.forEach(n => out.add(n)); });
  return [...out].sort((a, b) => a - b).slice(0, max).map(n => ({ from: n, to: n }));
}

const SCHEMA = { type: 'object', properties: { ranges: { type: 'array', maxItems: MAX_PER_CHUNK, items: { type: 'object', properties: { from: { type: 'integer' }, to: { type: 'integer' } }, required: ['from', 'to'] } } }, required: ['ranges'] };
const SYSTEM = 'You find the few lines of a numbered file that answer a question. Answer only with JSON: at most 6 short line ranges (from, to), a few lines each, using the numbers shown. Ordinary lines that do not answer the question are not relevant. No relevant line: an empty list.';

/**
 * Reads a file for Claude with a local model. `ask` is the local service's ask().
 * Returns { text, ranges, lines, chunks, scanned, tokens, ms }.
 */
export async function digest(file, question, { ask, maxLines = DIGEST_MAX_LINES, signal } = {}) {
  const t0 = Date.now();
  const lines = linesOf(fs.readFileSync(file));
  const all = chunksOf(lines);
  const chunks = pickChunks(all, question);
  const found = [];
  let tokens = 0;
  for (const c of chunks) {
    if (signal?.aborted) break;
    const r = await ask({ role: 'chat', system: SYSTEM, prompt: `Question: ${question}\n\nLines ${c.from} to ${c.to}:\n${c.text}`, json: SCHEMA, maxTokens: 300, temperature: 0, signal });
    tokens += r.tokens || 0;
    let j;
    try { j = JSON.parse(r.text); } catch { continue; }
    for (const x of Array.isArray(j?.ranges) ? j.ranges : []) {
      const from = Number(x.from), to = Number(x.to);
      // Only lines of this part: a model that points outside it is ignored.
      if (Number.isInteger(from) && Number.isInteger(to) && from >= c.from && to <= c.to && from <= to && to - from < MAX_SPAN) found.push({ from, to });
    }
  }
  const ranges = mergeRanges([...found, ...wordHits(lines, question)], lines.length);
  const out = [];
  let shown = 0, cut = false;
  for (const [a, b] of ranges) {
    if (shown >= maxLines) { cut = true; break; }
    if (out.length) out.push('…');
    for (let i = a; i <= b && shown < maxLines; i++, shown++) {
      const l = lines[i - 1];
      out.push(`${i}: ${l.length > LINE_CUT * 2 ? l.slice(0, LINE_CUT * 2) + '…' : l}`);
    }
    if (shown >= maxLines) cut = true;
  }
  return { text: out.join('\n'), ranges, lines: lines.length, shown, cut, chunks: all.length, scanned: chunks.length, tokens, ms: Date.now() - t0 };
}
