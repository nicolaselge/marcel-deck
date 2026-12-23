// The journal of a session: what the privacy layer did, one JSON line per event, never a value.
// A line holds a type, a time, kinds and counts, and tokens (a token stands for a value, it is not one).
import fs from 'node:fs';
import path from 'node:path';

export const TYPES = ['seen', 'masked', 'reveal', 'open', 'close', 'level', 'image', 'write', 'fresh', 'deny'];
const MAX_TOKENS = 50, KEEP = 200;
const word = v => String(v ?? '').replace(/[^\w.@ -]/g, '').slice(0, 40);

/** Keeps only the fields of an event that are safe to write. Returns null for an unknown type. */
export function cleanEvent(e, now = Date.now()) {
  if (!e || !TYPES.includes(e.type)) return null;
  const out = { at: Number.isFinite(e.at) ? e.at : now, type: e.type };
  if (e.kinds && typeof e.kinds === 'object') {
    out.kinds = Array.isArray(e.kinds) ? e.kinds.map(word).filter(Boolean).slice(0, 30)
      : Object.fromEntries(Object.entries(e.kinds).slice(0, 30).map(([k, n]) => [word(k), Math.max(0, Math.floor(Number(n) || 0))]));
  }
  if (Number.isFinite(e.count)) out.count = Math.max(0, Math.floor(e.count));
  if (Array.isArray(e.tokens)) out.tokens = [...new Set(e.tokens.map(word).filter(Boolean))].slice(0, MAX_TOKENS);
  if (e.who) out.who = word(e.who);
  if (e.tool) out.tool = word(e.tool);
  if (e.note) out.note = word(e.note);
  return out;
}

/** One file per session in `dir`. Writes are synchronous: a line is short and the calls are few. */
export function createJournal({ dir, now = () => Date.now() }) {
  const file = id => path.join(dir, String(id).replace(/[^\w-]/g, '') + '.jsonl');
  return {
    add(id, event) {
      const e = cleanEvent(event, now());
      if (!e) return null;
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.appendFileSync(file(id), JSON.stringify(e) + '\n', { mode: 0o600 });
      } catch { /* a journal that cannot be written never stops Claude */ }
      return e;
    },
    /** The last `n` events, oldest first. */
    read(id, n = KEEP) {
      let raw = '';
      try { raw = fs.readFileSync(file(id), 'utf8'); } catch { return []; }
      const out = [];
      for (const l of raw.split('\n').slice(-n - 1)) { if (l) { try { out.push(JSON.parse(l)); } catch { /* a cut line */ } } }
      return out.slice(-n);
    },
    remove(id) { try { fs.rmSync(file(id), { force: true }); } catch { /* gone */ } },
  };
}
