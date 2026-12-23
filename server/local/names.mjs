// Names and postal addresses in free text, found by the small local model (privacy, levels 'protected' and 'vault').
// The rules (privacy/detect.mjs) stay the base: they find emails, phones, numbers and most names. The model adds what
// rules miss in prose (a name alone in a sentence, an address). It only adds values to mask: it can never unmask one.
// A value it gives must appear as it is in the text, so a wrong answer cannot inject anything.
import crypto from 'node:crypto';

export const NER_MAX_CHARS = 8000;     // a longer text: its start only (the rules still see all of it)
const TIMEOUT_MS = 4000;
const CACHE = 400;

const SCHEMA = {
  type: 'object',
  properties: {
    people: { type: 'array', maxItems: 40, items: { type: 'string' } },
    addresses: { type: 'array', maxItems: 20, items: { type: 'string' } },
  },
  required: ['people', 'addresses'],
};
const SYSTEM = 'You find personal data in a text. List, copied exactly as written: "people" = full names or surnames of real private persons (not companies, products, places, famous people, code identifiers or user names); "addresses" = postal addresses (number and street, with the town when present). Answer only with JSON. Nothing found: empty lists.';

/** Does this text deserve a look? Prose or records with capitalised words, not code or numbers only. */
export function worthALook(text) {
  if (typeof text !== 'string' || text.length < 12) return false;
  const sample = text.slice(0, NER_MAX_CHARS);
  const caps = sample.match(/(?:^|[\s,;:("'«])\p{Lu}\p{Ll}{1,}/gu)?.length || 0;
  if (caps < 1) return false;
  // Mostly code: many braces, semicolons and operators per line.
  const code = (sample.match(/[{};=<>]|=>|\(\)/g) || []).length;
  return code < sample.length / 25;
}

/** Keeps only plausible values that appear as they are in the text. */
export function cleanFound(text, list, kind) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const v = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (v.length < 3 || v.length > 120 || !text.includes(v)) continue;
    if (!/\p{L}/u.test(v)) continue;
    // A token of the vault, or a placeholder: never a value.
    if (/^(Personne|Adresse|Valeur)\d+$/.test(v) || /@masque\.invalid$/.test(v)) continue;
    if (kind === 'person' && (!/^\p{Lu}/u.test(v) || v.split(' ').length > 5)) continue;
    if (kind === 'Adresse' && !/\d/.test(v)) continue;
    out.push({ value: v, kind });
  }
  return out;
}

/**
 * The finder: `ask` is the local service's ask(). Returns async (text) => [{ value, kind }] (empty on any failure or
 * timeout: the rules still apply). Results are cached by text.
 */
export function createNameFinder({ ask, enabled = () => true, log = console, timeoutMs = TIMEOUT_MS }) {
  const cache = new Map();
  let failures = 0, pausedUntil = 0;
  return async function find(text) {
    if (!enabled() || !worthALook(text) || Date.now() < pausedUntil) return [];
    const t = text.slice(0, NER_MAX_CHARS);
    const key = crypto.createHash('sha1').update(t).digest('base64');
    if (cache.has(key)) return cache.get(key);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs); timer.unref?.();
    let found = [];
    try {
      // The timeout also covers the wait in the queue of the engine.
      const stop = new Promise((_, rej) => ctl.signal.addEventListener('abort', () => rej(Object.assign(new Error('timeout'), { name: 'AbortError' })), { once: true }));
      const r = await Promise.race([ask({ role: 'small', system: SYSTEM, prompt: t, json: SCHEMA, maxTokens: 400, temperature: 0, signal: ctl.signal }), stop]);
      const j = JSON.parse(r.text);
      found = [...cleanFound(t, j.people, 'person'), ...cleanFound(t, j.addresses, 'Adresse')];
      failures = 0;
    } catch (e) {
      // Several failures in a row (no model, busy, slow machine): rules only for a minute.
      if (++failures >= 3) { pausedUntil = Date.now() + 60000; failures = 0; }
      log.log?.(`[local] names: ${e.name === 'AbortError' ? 'timeout' : e.message}`);
      return [];
    } finally { clearTimeout(timer); }
    cache.set(key, found);
    if (cache.size > CACHE) cache.delete(cache.keys().next().value);
    return found;
  };
}
