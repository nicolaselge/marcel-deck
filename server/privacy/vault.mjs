// The vault of a session: a two-way map between real values and tokens.
//
// The same value always gets the same token for the whole session. A token keeps the shape of what it replaces, so
// Claude can still reason about it and write queries:
//   email      personne17@masque.invalid
//   person     Personne17                      (one token per distinct full name, "Jean Dupont" = "DUPONT Jean")
//   phone      06 39 98 00 17                  (06 39 98 xx xx is a range reserved by ARCEP for fiction: no real line)
//   iban       FR00 MASQ UE00 0000 0000 0017   (not a valid IBAN: wrong length and wrong check digits)
//   card       0000 0000 0000 0017             (starts with 0: no card network uses it)
//   nir        0 00 00 00 000 017 00           (a NIR starts with 1 or 2)
//   siren      000 000 017                     (a SIREN does not start with 00)
//   siret      000 001 017 00017
//   birthdate  1900-01-17                      (day 17 after 1 January 1900)
//   other      <Kind>17, with the kind given by the caller (Client17), or Valeur17 for the generic dictionary kind
//
// On disk: AES-256-GCM, a 32-byte key given by the caller (the server keeps it in the OS keychain), file mode 0600,
// atomic write. destroy() deletes the file and wipes the key: without the key nothing can be read again (crypto-shredding).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fold } from './detect.mjs';

const MAGIC = Buffer.from('MDV1');
const SAVE_DELAY = 150;

const pad = (n, w) => String(n).padStart(w, '0');

/** The label of a token for a kind that has no format of its own: "client" gives "Client". */
export function labelOf(kind) {
  const s = fold(String(kind || '')).replace(/[^a-z]/g, '');
  if (!s || s === 'dictionary') return 'Valeur';
  return s[0].toUpperCase() + s.slice(1);
}

function isoDay(n) {
  const d = new Date(Date.UTC(1900, 0, 1) + (n - 1) * 86400e3);
  return d.toISOString().slice(0, 10);
}

const FORMATS = {
  email: n => `personne${n}@masque.invalid`,
  person: n => `Personne${n}`,
  phone: n => { const s = pad(n, 4); return s.length === 4 ? `06 39 98 ${s.slice(0, 2)} ${s.slice(2)}` : `+999 ${pad(n, 9)}`; },
  iban: n => `FR00 MASQ UE00 0000 0000 ${pad(n, 4)}`,
  card: n => `0000 0000 0000 ${pad(n, 4)}`,
  nir: n => { const s = pad(n, 6); return `0 00 00 00 ${s.slice(0, 3)} ${s.slice(3)} 00`; },
  siren: n => { const s = pad(n, 9); return `${s.slice(0, 3)} ${s.slice(3, 6)} ${s.slice(6)}`; },
  siret: n => `000 001 ${pad(n, 3)} ${pad(n, 5)}`,
  birthdate: n => isoDay(n),
  ipv4: n => `192.0.2.${((n - 1) % 254) + 1}`,
};

// ---------- Normalising a value, so that the same thing gets the same token ----------

const digits = v => v.replace(/\D/g, '');
function normalise(kind, value) {
  const v = String(value).trim();
  switch (kind) {
    case 'email': return v.toLowerCase();
    case 'person': return fold(v).replace(/[.,]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');
    case 'phone': {
      const d = digits(v);
      if (v.startsWith('+33') || v.startsWith('0033')) return '0' + d.replace(/^(00)?33/, '').replace(/^0/, '');
      return v.startsWith('+') || v.startsWith('00') ? '+' + d : d;
    }
    case 'iban': return v.replace(/\s/g, '').toUpperCase();
    case 'card': case 'nir': case 'siren': case 'siret': return v.replace(/[\s.\-]/g, '').toUpperCase();
    case 'birthdate': {
      let m = v.match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})$/);
      if (m) return `${m[3]}-${pad(m[2], 2)}-${pad(m[1], 2)}`;
      m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
      return m ? `${m[1]}-${pad(m[2], 2)}-${pad(m[3], 2)}` : fold(v).replace(/\s+/g, ' ');
    }
    default: return fold(v).replace(/\s+/g, ' ');
  }
}

// ---------- Encryption ----------

function seal(key, obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), body]);
}
function unseal(key, buf) {
  if (buf.length < 32 || !buf.subarray(0, 4).equals(MAGIC)) throw new Error('This is not a vault file');
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(4, 16));
  d.setAuthTag(buf.subarray(16, 32));
  try { return JSON.parse(Buffer.concat([d.update(buf.subarray(32)), d.final()]).toString('utf8')); }
  catch { throw new Error('The vault cannot be opened: wrong key or damaged file'); }
}

/**
 * @param {{key?: Buffer, file?: string}} [opts] `file` needs a 32-byte `key`. Without `file` the vault lives in memory only.
 */
export function createVault({ key, file } = {}) {
  if (file && !(Buffer.isBuffer(key) && key.length === 32)) throw new Error('A vault file needs a 32-byte key');
  const k = file ? Buffer.from(key) : null;   // a copy, wiped by destroy()
  const byToken = new Map();                  // token -> {kind, value, token, at}
  const byValue = new Map();                  // kind + NUL + normalised value -> entry
  const counters = {};
  let dead = false, timer = null, dirty = false;

  const load = () => {
    if (!file || !fs.existsSync(file)) return;
    const data = unseal(k, fs.readFileSync(file));
    Object.assign(counters, data.counters);
    for (const e of data.entries) { byToken.set(e.token, e); byValue.set(e.kind + '\0' + normalise(e.kind, e.value), e); }
  };

  const save = () => {
    if (!file || dead) return;
    dirty = false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, seal(k, { v: 1, counters, entries: [...byToken.values()] }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const later = () => {
    if (!file) return;
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => { timer = null; try { if (dirty) save(); } catch { /* the next change tries again */ } }, SAVE_DELAY);
    timer.unref?.();
  };
  const alive = () => { if (dead) throw new Error('This vault was destroyed'); };

  load();

  const api = {
    /** The token of a value. The same value gives the same token. `kind` is a built-in kind or a label (Client). */
    tokenFor(kind, value) {
      alive();
      kind = String(kind || 'dictionary');
      const norm = normalise(kind, value);
      const id = kind + '\0' + norm;
      let e = byValue.get(id);
      if (e) return e.token;
      const fmt = FORMATS[kind], label = fmt ? kind : labelOf(kind);
      let n = counters[label] || 0, token;
      do { n++; token = fmt ? fmt(n) : `${label}${n}`; } while (byToken.has(token));
      counters[label] = n;
      e = { kind, value: String(value).trim(), token, at: Date.now() };
      byToken.set(token, e); byValue.set(id, e);
      later();
      return token;
    },
    /** The real value behind a token, or undefined. */
    reveal(token) { alive(); return byToken.get(token)?.value; },
    has(token) { return !dead && byToken.has(token); },
    /** The list of tokens, for the journal of the interface. */
    tokens() { alive(); return [...byToken.values()].map(e => ({ token: e.token, kind: e.kind, value: e.value, at: e.at })); },
    get size() { return byToken.size; },
    /** Writes the file now. */
    flush() { alive(); if (timer) { clearTimeout(timer); timer = null; } if (file && (dirty || !fs.existsSync(file))) save(); },
    /** Deletes the file and forgets everything, key included. */
    destroy() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (file) { try { fs.rmSync(file, { force: true }); } catch { /* already gone */ } }
      byToken.clear(); byValue.clear();
      if (k) k.fill(0);
      dead = true;
    },
    get destroyed() { return dead; },
  };
  return api;
}
