// Finds personal data in a text. Pure functions, no dependency.
//
// detect(text, {dictionary, kinds}) gives sorted, non-overlapping spans {start, end, kind, value}.
// Precision matters more than recall: source code, JSON, SQL and logs must not be flooded with false hits.
// So every number is checked (Luhn, mod 97, NIR key), and a name needs a first name AND a surname.
import fs from 'node:fs';

/** Kinds found by default. 'ipv4' is optional and off by default. */
export const DEFAULT_KINDS = ['email', 'phone', 'iban', 'card', 'nir', 'siren', 'siret', 'person', 'birthdate'];
export const ALL_KINDS = [...DEFAULT_KINDS, 'ipv4'];

// When two spans overlap, the one with the higher priority wins, then the longer one.
const PRIORITY = { dictionary: 100, iban: 90, nir: 85, card: 80, siret: 75, siren: 70, email: 65, phone: 60, birthdate: 55, person: 50, ipv4: 40 };

// ---------- Folding (lowercase, no accents, same length as the input) ----------

const FOLD_ONE = new Map([['œ', 'o'], ['æ', 'a'], ['ß', 's'], ['ø', 'o'], ['đ', 'd'], ['ł', 'l']]);
const foldChar = c => {
  let r = FOLD_ONE.get(c);
  if (r === undefined) { r = c.normalize('NFD')[0].toLowerCase(); if (r.length !== 1) r = c; FOLD_ONE.set(c, r); }
  return r;
};
/** Lowercase and strip accents. The result always has the same length as the input, so offsets stay valid. */
export function fold(s) {
  s = String(s);
  let l = s.toLowerCase();
  if (l.length !== s.length) l = s;
  return /[^\x00-\x7f]/.test(l) ? l.replace(/[^\x00-\x7f]/g, foldChar) : l;
}

// ---------- Checks on numbers ----------

const luhn = d => {
  let sum = 0, alt = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = d.charCodeAt(i) - 48;
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n; alt = !alt;
  }
  return sum % 10 === 0;
};
const allSame = d => /^(\d)\1*$/.test(d);

/** mod 97 on a string of digits and letters (letters count as 10..35). */
function mod97(s) {
  let r = 0;
  for (const ch of s) {
    const c = ch.charCodeAt(0);
    const v = c >= 65 ? String(c - 55) : ch;
    for (const x of v) r = (r * 10 + (x.charCodeAt(0) - 48)) % 97;
  }
  return r;
}

// IBAN length per country (ISO 13616 registry).
const IBAN_LEN = Object.fromEntries(('AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DK18 DO28 EE20 EG29 ES24 FI18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 LU20 LV21 LY25 MC27 MD24 ME22 MK19 MR27 MT31 MU30 NL18 NO15 PK24 PL28 PS29 PT25 QA29 RO24 RS22 SA24 SC31 SE24 SI19 SK24 SM27 ST25 SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20').split(' ').map(x => [x.slice(0, 2), +x.slice(2)]));

/** NIR: 13 digits then a 2-digit key. Corsica: 2A counts as 19 and 2B as 18. */
function nirValid(s) {
  if (!/^[12]\d{2}(0[1-9]|1[0-2]|[2-9]\d)(\d{2}|2[AB])\d{6}\d{2}$/.test(s)) return false;
  const base = s.slice(0, 13).replace('2A', '19').replace('2B', '18');
  return 97 - (Number(base) % 97) === Number(s.slice(13));
}

function cardBrandOk(d) {
  const n = d.length;
  if (d[0] === '4') return n === 13 || n === 16 || n === 19;
  if (/^(5[1-5]|222[1-9]|22[3-9]|2[3-6]|27[01]|2720)/.test(d)) return n === 16;
  if (/^3[47]/.test(d)) return n === 15;
  if (d[0] === '6') return n >= 16 && n <= 19;
  if (/^35/.test(d)) return n >= 16 && n <= 19;
  return false;
}

function sirenValid(d) { return d.length === 9 && !allSame(d) && !d.startsWith('00') && luhn(d); }
function siretValid(d) {
  if (d.length !== 14 || allSame(d) || d.startsWith('00')) return false;
  // La Poste: the sum of the digits is a multiple of 5.
  if (d.startsWith('356000000')) return [...d].reduce((a, c) => a + +c, 0) % 5 === 0;
  return luhn(d);
}

// ---------- Simple kinds ----------

const NOT_EMAIL_TLD = new Set('png jpg jpeg gif svg webp ico bmp tif tiff avif js ts mjs css map json html vue md txt woff woff2 ttf eot mp3 mp4 webm mov pdf zip gz wasm'.split(' '));
const NOT_EMAIL_DOMAIN = /(^|\.)(example\.(com|org|net)|noreply\.github\.com|localhost|masque\.invalid|test|invalid|local)$/;
const isAlnum = c => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isLocal = c => isAlnum(c) || c === 46 || c === 95 || c === 37 || c === 43 || c === 45;
const isDomain = c => isAlnum(c) || c === 46 || c === 45;

function findEmails(text, out) {
  let at = text.indexOf('@');
  while (at !== -1) {
    let a = at, b = at + 1;
    while (a > 0 && isLocal(text.charCodeAt(a - 1))) a--;
    while (b < text.length && isDomain(text.charCodeAt(b))) b++;
    while (a < at && !isAlnum(text.charCodeAt(a))) a++;
    while (b > at + 1 && !isAlnum(text.charCodeAt(b - 1))) b--;
    const local = text.slice(a, at), domain = text.slice(at + 1, b).toLowerCase();
    const labels = domain.split('.');
    const tld = labels[labels.length - 1];
    if (local && local !== 'git' && labels.length >= 2 && labels.every(Boolean) && /^[a-z]{2,24}$/.test(tld)
      && !NOT_EMAIL_TLD.has(tld) && !NOT_EMAIL_DOMAIN.test(domain) && !local.includes('..')) {
      out.push({ start: a, end: b, kind: 'email', value: text.slice(a, b) });
    }
    at = text.indexOf('@', at + 1);
  }
}

const PHONE_RE = new RegExp(
  '(?<![\\w.+\\-/])(?:' +
  '0[1-9]([ .\\-]?)\\d{2}(?:\\1\\d{2}){3}' +                              // 06 12 34 56 78, 06.12.34.56.78, 0612345678
  '|(?:\\+|00)33[ .\\-]?(?:\\(0\\)[ .\\-]?)?[1-9](?:[ .\\-]?\\d{2}){4}' + // +33 6 12 34 56 78, +33 (0)6 ...
  '|\\+[1-9](?:[ .\\-]?\\d){7,14}' +                                      // E.164: + then 8 to 15 digits
  ')(?![\\w]|[.\\-/]\\d)', 'g');

function findPhones(text, out) {
  if (!/\d/.test(text)) return;
  for (const m of text.matchAll(PHONE_RE)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15 || allSame(digits.replace(/^(\+|00)/, ''))) continue;
    out.push({ start: m.index, end: m.index + m[0].length, kind: 'phone', value: m[0] });
  }
}

const IPV4_RE = /(?<![\d.\w])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d\w]|\.\d)/g;
function findIps(text, out) {
  for (const m of text.matchAll(IPV4_RE)) {
    if (m[0] === '0.0.0.0' || m[0].startsWith('127.') || m[0] === '255.255.255.255') continue;
    out.push({ start: m.index, end: m.index + m[0].length, kind: 'ipv4', value: m[0] });
  }
}

// ---------- IBAN ----------

const IBAN_START = /(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?=[ ]?[A-Z0-9])/g;
function findIbans(text, out) {
  for (const m of text.matchAll(IBAN_START)) {
    const len = IBAN_LEN[m[0].slice(0, 2)];
    if (!len) continue;
    // Walk the text, taking letters and digits (one space allowed between them), until the country length is reached.
    let i = m.index, got = '', end = i;
    while (i < text.length && got.length < len) {
      const c = text.charCodeAt(i);
      if (isAlnum(c) && !(c >= 97)) { got += text[i]; end = ++i; }
      else if (c === 32 && i + 1 < text.length && got.length >= 4 && isAlnum(text.charCodeAt(i + 1))) i++;
      else break;
    }
    if (got.length !== len || (end < text.length && isAlnum(text.charCodeAt(end)))) continue;
    if (mod97(got.slice(4) + got.slice(0, 4)) !== 1) continue;
    out.push({ start: m.index, end, kind: 'iban', value: text.slice(m.index, end) });
  }
}

// ---------- Numbers with 9 to 19 digits: card, NIR, SIRET, SIREN ----------

const NUM_RE = /(?<![\w.\-+/])\d(?:[ .\-]?\d){8,18}(?![\w]|[.\-/]\d)/g;
const NIR_CORSICA_RE = /(?<![\w.\-+/])[12][ .]?\d{2}[ .]?\d{2}[ .]?2[AB][ .]?\d{3}[ .]?\d{3}(?:[ .]?\d{2})?(?![\w])/g;
const SIREN_WORDS = /siren|siret|\brcs\b|entreprise|soci[eé]t[eé]|\bsa[rs]u?\b|company/i;

function numberKind(raw, text, start, want) {
  const sep = raw.match(/[ .\-]/g);
  if (sep && new Set(sep).size > 1) return null;
  const groups = raw.split(/[ .\-]/);
  const shape = groups.map(g => g.length).join(',');
  const d = groups.join('');
  if (allSame(d)) return null;
  if (d.length === 15 && want.nir && ['15', '13,2', '1,2,2,2,3,3,2'].includes(shape) && nirValid(d)) return 'nir';
  if (d.length === 14 && want.siret && ['14', '3,3,3,5', '9,5'].includes(shape) && siretValid(d)) return 'siret';
  if (want.card && d.length >= 13 && d.length <= 19 && d.length !== 14 && (groups.length > 1 || d.length <= 16) && cardBrandOk(d) && luhn(d)
    && (groups.length === 1 || shape === '4,6,5' || (groups.slice(0, -1).every(g => g.length === 4) && groups[groups.length - 1].length <= 4))) return 'card';
  if (d.length === 9 && want.siren && ['9', '3,3,3'].includes(shape) && sirenValid(d)
    && (groups.length > 1 || SIREN_WORDS.test(text.slice(Math.max(0, start - 40), start)))) return 'siren';
  return null;
}

function findNumbers(text, out, want) {
  if (!(want.nir || want.siret || want.card || want.siren)) return;
  for (const m of text.matchAll(NUM_RE)) {
    const kind = numberKind(m[0], text, m.index, want);
    if (kind) out.push({ start: m.index, end: m.index + m[0].length, kind, value: m[0] });
  }
  if (want.nir) {
    for (const m of text.matchAll(NIR_CORSICA_RE)) {
      const d = m[0].replace(/[ .]/g, '');
      if (d.length === 15 && nirValid(d)) out.push({ start: m.index, end: m.index + m[0].length, kind: 'nir', value: m[0] });
    }
  }
}

// ---------- Birth dates ----------

const MONTHS = 'janvier|f[ée]vrier|mars|avril|mai|juin|juillet|ao[uû]t|septembre|octobre|novembre|d[ée]cembre|january|february|march|april|may|june|july|august|september|october|november|december';
const DATE = `(\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}[/.\\-]\\d{1,2}[/.\\-]\\d{2,4}|\\d{1,2}(?:er)?\\s+(?:${MONTHS})\\s+\\d{4})`;
const BIRTH_RE = new RegExp(
  '(?<![\\p{L}])(?:n[ée]e?\\s+(?:(?:à|a)\\s+\\p{L}[\\p{L}\\-]*(?:\\s\\p{L}[\\p{L}\\-]*){0,2}\\s+)?le|date\\s+de\\s+naissance|date\\s+of\\s+birth|born(?:\\s+on)?|birth\\s?date|birth\\s?day|birth|dob|naissance)'
  + `[\\s:="'\\-]{0,6}${DATE}(?![\\d])`, 'giu');

function findBirthdates(text, out) {
  if (!/\d/.test(text)) return;
  for (const m of text.matchAll(BIRTH_RE)) {
    const value = m[1], end = m.index + m[0].length, start = end - value.length;
    out.push({ start, end, kind: 'birthdate', value });
  }
}

// ---------- First names and surnames ----------

let FIRST = null;
function firstNames() {
  if (!FIRST) {
    const file = new URL('./data/prenoms.txt', import.meta.url);
    FIRST = new Set(fs.readFileSync(file, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean));
  }
  return FIRST;
}
const FIRST_KEY = new Map();
const nameKey = w => { let k = FIRST_KEY.get(w); if (k === undefined) { k = fold(w); if (FIRST_KEY.size > 50000) FIRST_KEY.clear(); FIRST_KEY.set(w, k); } return k; };
/** True when the word (or each part of a hyphenated word) is a known first name. */
function isFirst(word) {
  const set = firstNames(), k = nameKey(word);
  if (set.has(k)) return true;
  return k.includes('-') && k.split('-').every(p => set.has(p));
}

// Words that are also common first names but, after a first name, are far more likely to be a surname.
const SURNAME_TOO = new Set('martin bernard thomas robert richard michel andre david simon laurent paul henri vincent lucas marc leon denis blanc petit roux fabre'.split(' '));
// Capitalised words that are not a surname: function words, months, and the words that follow a name in code and SQL.
const NOT_SURNAME = new Set(('le la les un une des du de et ou est dans pour par avec sans sur sous que qui mais donc ce cette ces il elle ils elles nous vous on je tu si en au aux mon ton son ma ta sa mes tes ses leur notre votre ' +
  'the and or of in on to for with is it this that from by at as an not null true false none nil void saint sainte monsieur madame mademoiselle ' +
  'janvier fevrier mars avril mai juin juillet aout septembre octobre novembre decembre lundi mardi mercredi jeudi vendredi samedi dimanche ' +
  'value values size length count number name id type data test tests config error result status time date user users file files path string object array list map set default init index main handler service controller model view client server factory manager builder helper utils util class interface function method key keys code app api web page text title label button input output message request response session token password email phone address city country state street event action item items node root parent child group role admin ' +
  'select from where and or not null insert into update delete create table drop alter join left right inner outer order group having limit offset values set like between exists union all distinct case when then else end as on primary foreign references unique default check constraint index view begin commit rollback ' +
  'agent desktop deck county st street avenue road university institute company corp inc ltd llc foundation software project team bank cloud sonnet opus haiku mobile web ' +
  'get post put patch head options info warn warning debug trace fatal todo fixme note hack xxx').split(' '));

const SURNAME = "(\\p{Lu}\\p{Ll}+(?:['’\\-]\\p{Lu}?\\p{Ll}+)*|Mc\\p{Lu}\\p{Ll}+|\\p{Lu}{2,}(?:['’\\-]\\p{Lu}{2,})*)(?![\\p{L}\\p{N}_@])";
const PARTICLE = "(?:(?:de[ \\u00a0]la|de|du|des|del|della|di|da|van[ \\u00a0]der|van[ \\u00a0]den|van|von|der|[Ll]e|[Ll]a|el|al|ben)[ \\u00a0]+|[dl]['’])*";
const NEXT_SURNAME_RE = new RegExp(`[ \\u00a0]${PARTICLE}${SURNAME}`, 'uy');
const NEXT_FIRST_RE = /[  ](\p{Lu}\p{Ll}+(?:-\p{Lu}\p{Ll}+)?)(?![\p{L}\p{N}_@'’])/uy;
// A name after a slash counts (a file or a folder named after a person: "./Jean Dupont notes.txt"). Findings are always two words or more.
const CAP_WORD_RE = /(?<![\p{L}\p{N}_@.\-$#%])\p{Lu}[\p{L}'’\-]*/gu;
const TITLE_RE = new RegExp(`(?<![\\p{L}\\p{N}])(?:M\\.|Mme\\.?|Mlle\\.?|Mr\\.?|Mrs\\.?|Ms\\.?|Monsieur|Madame|Mademoiselle)[ \\u00a0]+(?=\\p{Lu})`, 'gu');

const isUpper = w => w.length >= 2 && w === w.toUpperCase() && w !== w.toLowerCase();
const trimWord = w => w.replace(/['’\-]+$/, '');
const surnameOk = (s, prevUp) => {
  const word = trimWord(s);
  if (word.length < 2) return false;
  const up = isUpper(word);
  if (up && word.length < 3) return false;
  if (prevUp === true && !up) return false;
  const k = nameKey(word);
  return !NOT_SURNAME.has(k) && !NOT_SURNAME.has(k.split(/['’\-]/)[0]) && !/^\d/.test(k);
};

function matchNext(re, text, pos) { re.lastIndex = pos; return re.exec(text); }

function findPersons(text, out) {
  let lastEnd = -1;
  for (const m of text.matchAll(CAP_WORD_RE)) {
    if (m.index < lastEnd) continue;
    const word = trimWord(m[0]);
    if (word.length < 2) continue;
    const up = isUpper(word);
    const first = isFirst(word);
    // Form 1: Jean Dupont, Jean DUPONT, Jean Pierre Dupont, JEAN DUPONT, Jean de La Fontaine.
    if (first) {
      let end = m.index + word.length, got = null;
      for (let n = 0; n < 3; n++) {
        const s = matchNext(NEXT_SURNAME_RE, text, end);
        if (!s) break;
        const sw = trimWord(s[1]);
        const nextEnd = s.index + s[0].length - (s[1].length - sw.length);
        if (!surnameOk(sw, up)) break;
        // A second first name ("Jean Pierre") goes on, unless it is also a usual surname ("Jean Martin").
        if (isFirst(sw) && !SURNAME_TOO.has(nameKey(sw)) && !s[0].match(/^[  ](de|du|d'|van|von)/i)) { end = nextEnd; continue; }
        got = nextEnd;
        break;
      }
      if (got) { out.push({ start: m.index, end: got, kind: 'person', value: text.slice(m.index, got) }); lastEnd = got; continue; }
    }
    // Form 2: DUPONT Jean.
    if (up && word.length >= 3 && !NOT_SURNAME.has(nameKey(word))) {
      const e = m.index + word.length;
      const f = matchNext(NEXT_FIRST_RE, text, e);
      if (f && isFirst(f[1])) {
        const end = f.index + f[0].length;
        out.push({ start: m.index, end, kind: 'person', value: text.slice(m.index, end) });
        lastEnd = end;
      }
    }
  }
  // Form 3: a title and a name, "M. Dupont", "Mme Jean Martin" (the title stays outside of the span).
  if (/M\.|Mme|Mlle|Mr|Mrs|Ms|Monsieur|Madame|Mademoiselle/.test(text)) {
    for (const t of text.matchAll(TITLE_RE)) {
      const from = t.index + t[0].length;
      const s = matchNext(NEXT_SURNAME_RE, ' ' + text.slice(from, from + 80), 0);
      if (!s) continue;
      let end = from + s[0].length - 1;
      const w = trimWord(s[1]);
      end -= s[1].length - w.length;
      if (!surnameOk(w)) continue;
      if (isFirst(w) && !SURNAME_TOO.has(nameKey(w))) {
        // "M. Jean Dupont": take the surname too, when there is one. After a title a lone word is a name anyway.
        const s2 = matchNext(NEXT_SURNAME_RE, text, end);
        if (s2 && surnameOk(trimWord(s2[1]), isUpper(w))) end = s2.index + s2[0].length - (s2[1].length - trimWord(s2[1]).length);
      }
      out.push({ start: from, end, kind: 'person', value: text.slice(from, end) });
    }
  }
}

// ---------- Dictionary (exact values given by the caller) ----------

const isWordCode = c => (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || c > 127;
const WORD_RE = /[a-z0-9\u0080-￿]+/g;
const sepOf = s => s.replace(/\s+/g, ' ');

/**
 * An index over many exact values: a trie of words. A match costs a few hash lookups per word of the text, whatever
 * the number of values (100k values are fine). Between two words the separator must be the same as in the value
 * (any white space counts as one space).
 * `values` is a Map (value -> kind), an array of {value, kind}, or an array of strings.
 */
export class DictionaryIndex {
  constructor(values) {
    this.root = new Map();   // first word -> node {next: Map(sep + word -> node), ends: [{lead, tail, kind}]}
    this.size = 0;
    const add = (value, kind) => {
      const s = fold(String(value ?? '')).trim();
      const words = [...s.matchAll(WORD_RE)];
      if (!words.length || s.length < 2) return;
      const first = words[0], last = words[words.length - 1];
      let node = this.root.get(first[0]);
      if (!node) this.root.set(first[0], node = { next: null, ends: null });
      for (let i = 1; i < words.length; i++) {
        const prev = words[i - 1];
        const key = sepOf(s.slice(prev.index + prev[0].length, words[i].index)) + '\u0001' + words[i][0];
        if (!node.next) node.next = new Map();
        let nx = node.next.get(key);
        if (!nx) node.next.set(key, nx = { next: null, ends: null });
        node = nx;
      }
      (node.ends ||= []).push({ lead: s.slice(0, first.index), tail: s.slice(last.index + last[0].length), kind: kind || 'dictionary' });
      this.size++;
    };
    if (values instanceof Map) for (const [v, k] of values) add(v, k);
    else for (const v of values || []) typeof v === 'string' ? add(v) : add(v?.value, v?.kind);
  }

  /** Spans of the values found in the text, case and accent insensitive, on word boundaries, longest first. */
  find(text, out) {
    if (!this.size) return;
    const f = fold(text);
    const words = [];
    for (const m of f.matchAll(WORD_RE)) words.push(m.index, m.index + m[0].length, m[0]);
    for (let i = 0; i < words.length; i += 3) {
      let node = this.root.get(words[i + 2]);
      if (!node) continue;
      let best = null, j = i;
      for (;;) {
        if (node.ends) {
          const wEnd = words[j + 1];
          for (const e of node.ends) {
            const start = words[i] - e.lead.length;
            if (start < 0 || (e.lead && f.slice(start, words[i]) !== e.lead) || (e.tail && !f.startsWith(e.tail, wEnd))) continue;
            const end = wEnd + e.tail.length;
            if (!best || end - start > best.end - best.start) best = { start, end, kind: e.kind };
          }
        }
        if (!node.next || j + 3 >= words.length) break;
        const sep = sepOf(f.slice(words[j + 1], words[j + 3]));
        node = node.next.get(sep + '\u0001' + words[j + 5]);
        if (!node) break;
        j += 3;
      }
      if (best) out.push({ start: best.start, end: best.end, kind: best.kind, value: text.slice(best.start, best.end), source: 'dictionary' });
    }
  }
}

const DICT_CACHE = new WeakMap();
/** Builds the index once for a given Map or array, so repeated calls with the same object are cheap. */
export function buildDictionary(dictionary) {
  if (!dictionary) return null;
  if (dictionary instanceof DictionaryIndex) return dictionary;
  let idx = DICT_CACHE.get(dictionary);
  if (!idx || idx.n !== (dictionary.size ?? dictionary.length)) {
    idx = new DictionaryIndex(dictionary);
    idx.n = dictionary.size ?? dictionary.length;
    DICT_CACHE.set(dictionary, idx);
  }
  return idx;
}

// ---------- Putting it together ----------

/** Keeps the best span of every group of overlapping spans. */
function resolve(spans) {
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  let i = 0;
  while (i < spans.length) {
    let j = i + 1, max = spans[i].end;
    while (j < spans.length && spans[j].start < max) { max = Math.max(max, spans[j].end); j++; }
    if (j - i === 1) out.push(spans[i]);
    else {
      const group = spans.slice(i, j).sort((a, b) => (PRIORITY[b.source || b.kind] ?? PRIORITY.person) - (PRIORITY[a.source || a.kind] ?? PRIORITY.person) || (b.end - b.start) - (a.end - a.start));
      const kept = [];
      for (const s of group) if (kept.every(k => s.end <= k.start || s.start >= k.end)) kept.push(s);
      out.push(...kept);
    }
    i = j;
  }
  return out.sort((a, b) => a.start - b.start);
}

/**
 * Finds personal data in a text.
 * @param {string} text
 * @param {{dictionary?: Map|Array|DictionaryIndex, kinds?: string[]}} [opts]
 * @returns {{start:number, end:number, kind:string, value:string}[]} sorted, without overlap
 */
export function detect(text, opts = {}) {
  if (typeof text !== 'string' || text.length < 3) return [];
  const kinds = new Set(opts.kinds || DEFAULT_KINDS);
  const spans = [];
  const dict = buildDictionary(opts.dictionary);
  if (dict) dict.find(text, spans);
  if (kinds.has('email')) findEmails(text, spans);
  if (kinds.has('phone')) findPhones(text, spans);
  if (kinds.has('iban')) findIbans(text, spans);
  findNumbers(text, spans, { card: kinds.has('card'), nir: kinds.has('nir'), siren: kinds.has('siren'), siret: kinds.has('siret') });
  if (kinds.has('birthdate')) findBirthdates(text, spans);
  if (kinds.has('person')) findPersons(text, spans);
  if (kinds.has('ipv4')) findIps(text, spans);
  return resolve(spans);
}
