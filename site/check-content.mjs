// Checks that every language file of the site has the same shape as the French source:
// same keys, same list lengths, same `code` spans, same [[key]] shortcuts and same {placeholders}.
//   node site/check-content.mjs          all languages
//   node site/check-content.mjs de ja    some languages
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'content');
const read = id => JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
const fr = read('fr');
const langs = process.argv.slice(2).length ? process.argv.slice(2) : fs.readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'fr.json').map(f => f.slice(0, -5));

// Values that are identifiers, not text: they must be equal in every language.
const FIXED = new Set(['id', 'state', 'shot', 'code', 'oskeys']);
const tokens = s => [
  ...(s.match(/`[^`]*`/g) || []),
  ...(s.match(/\[\[[^\]]*\]\]/g) || []),
  ...(s.match(/\{\w+\}/g) || []),
].sort().join(' ');
const bolds = s => (s.match(/\*\*/g) || []).length;

function compare(a, b, where, out) {
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return out.push(`${where}: list of ${a.length} expected`);
    a.forEach((x, i) => compare(x, b[i], `${where}[${i}]`, out));
  } else if (a && typeof a === 'object') {
    if (!b || typeof b !== 'object' || Array.isArray(b)) return out.push(`${where}: object expected`);
    for (const k of Object.keys(a)) {
      if (!(k in b)) { out.push(`${where}.${k}: missing`); continue; }
      if (FIXED.has(k)) { if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.push(`${where}.${k}: must stay "${a[k]}"`); continue; }
      compare(a[k], b[k], `${where}.${k}`, out);
    }
    for (const k of Object.keys(b)) if (!(k in a)) out.push(`${where}.${k}: not in the source`);
  } else if (typeof a === 'string') {
    if (typeof b !== 'string') return out.push(`${where}: text expected`);
    if (!b.trim() && a.trim()) out.push(`${where}: empty`);
    if (tokens(a) !== tokens(b)) out.push(`${where}: code, keys or placeholders differ\n      source: ${tokens(a)}\n      here:   ${tokens(b)}`);
    if (bolds(a) !== bolds(b)) out.push(`${where}: ** bold marks differ`);
  } else if (a !== b) out.push(`${where}: must stay ${a}`);
}

let bad = 0;
for (const id of langs) {
  const out = [];
  try { compare(fr, read(id), id, out); } catch (e) { out.push(`${id}: ${e.message}`); }
  console.log(out.length ? `${id}: ${out.length} problem(s)\n  - ${out.join('\n  - ')}` : `${id}: ok`);
  bad += out.length;
}
process.exit(bad ? 1 : 0);
