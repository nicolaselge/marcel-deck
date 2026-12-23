// Long command outputs (an option, off by default): Claude gets the start, the end and the error lines; the whole output
// goes to a file it can read (Read, Grep, or local_digest). A long build or test log then costs a few hundred tokens.
import fs from 'node:fs';
import path from 'node:path';

export const LONG_LINES = 300;
export const LONG_CHARS = 24000;
const ERR = /\b(error|errors|failed|failure|fail|fatal|panic|exception|traceback|denied|not found|cannot|unable|segmentation fault|ERR!)\b|✗|✖|❌/i;

/** Is this output long enough to be shortened? */
export const isLong = text => typeof text === 'string' && (text.length > LONG_CHARS || text.split('\n').length > LONG_LINES);

/** The short view: first lines, error lines with one line around, last lines, and where the full output is. */
export function shorten(text, file, { head = 25, tail = 40, maxErr = 80 } = {}) {
  const lines = text.split('\n');
  const n = lines.length, keep = new Set();
  for (let i = 0; i < Math.min(head, n); i++) keep.add(i);
  for (let i = Math.max(0, n - tail); i < n; i++) keep.add(i);
  let errs = 0;
  for (let i = head; i < n - tail && errs < maxErr; i++) if (ERR.test(lines[i])) { for (const j of [i - 1, i, i + 1]) if (j >= 0 && j < n) keep.add(j); errs++; }
  const out = [];
  let last = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (i > last + 1) out.push(`… (${i - last - 1} lines)`);
    const l = lines[i];
    out.push(l.length > 500 ? l.slice(0, 500) + '…' : l);
    last = i;
  }
  if (last < n - 1) out.push(`… (${n - 1 - last} lines)`);
  return `[Marcel Deck: long output, ${n} lines. Start, error lines and end below; the full output is in ${file} (Read with offset, Grep, or mcp__deck__local_digest).]\n${out.join('\n')}`;
}

/** Saves a full output in the session's folder of outputs (0600), keeps the 20 latest. Returns the file. */
export function saveOutput(dir, text) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
  fs.writeFileSync(file, text, { mode: 0o600 });
  try { for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.log')).sort().slice(0, -20)) fs.rmSync(path.join(dir, f), { force: true }); } catch { /* best effort */ }
  return file;
}
