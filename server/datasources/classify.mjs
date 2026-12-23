// Decides what Claude may see of a data source, column by column, and applies the decision to query results.
//
// classify(schema, samples, {detect, mode}) gives a proposal for every column. The user can change it; then
// applyClassification() hides the dropped and masked columns in every result, and dictionaryFor() lists the real values
// of the masked columns so that the same values are also hidden anywhere else (a file read in Bash, a log).
//
// A classification is {[tableKey]: {[column]: {action: 'mask'|'keep'|'drop', kind, reason, confidence}}}.
// tableKey is "schema.name", or "name" when the table has no schema.
// The proposals are a help, not a guarantee: strings of columns that are kept still go through the detector.
import { redactText, fold } from '../privacy/index.mjs';

export const tableKey = t => (t.schema ? `${t.schema}.${t.name}` : t.name);

const NUMERIC = /int|numeric|decimal|float|double|real|money|number|serial|bool|bit/i;
const TEMPORAL = /date|time|year/i;
const PERSONAL_TABLE = /client|customer|user|utilisateur|contact|person|personne|employ|patient|member|membre|adherent|salarie|prospect|lead|candidat/;
const TECHNICAL_NAME = /^(code|status|statut|etat|state|type|currency|devise|country|pays|lang|langue|role|categorie|category|unit|unite|priority|priorite|level|niveau|flag|version|format|mode|kind)$/;

const words = name => String(name).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).filter(Boolean);

/** Name hints: [kind, tokens that must be a whole word, substrings that may be part of a word]. */
const HINTS = [
  ['email', ['email', 'mail', 'courriel'], ['email', 'courriel']],
  ['phone', ['tel', 'phone', 'mobile', 'portable', 'gsm', 'telephone', 'fax', 'cell'], ['phone', 'telephone']],
  ['iban', ['iban', 'rib'], ['iban']],
  ['bic', ['bic', 'swift'], ['swift']],
  ['nir', ['nir', 'secu', 'ssn', 'insee'], ['securitesociale', 'socialsecurity']],
  ['siret', ['siret'], ['siret']],
  ['siren', ['siren'], ['siren']],
  ['birthdate', ['birth', 'birthdate', 'naissance', 'dob', 'born', 'birthday'], ['birth', 'naissance']],
  ['prenom', ['prenom', 'firstname', 'first', 'forename', 'givenname'], ['firstname', 'prenom']],
  ['nom', ['lastname', 'surname', 'lname', 'famille', 'patronyme'], ['lastname', 'surname']],
  ['person', ['fullname', 'identite', 'realname'], ['fullname']],
  ['adresse', ['adresse', 'address', 'rue', 'street', 'postal', 'zip', 'cp', 'zipcode', 'voie'], ['adresse', 'address', 'postal']],
  ['ipv4', ['ip'], []],
];
const SECRET = new Set(['password', 'passwd', 'pwd', 'hash', 'token', 'secret', 'salt', 'apikey', 'passphrase', 'mdp', 'motdepasse']);

function nameHint(name) {
  const w = words(name), joined = w.join('');
  if (w.some(x => SECRET.has(x)) || /password|apikey|secret|motdepasse/.test(joined)) return { kind: 'secret', action: 'drop' };
  for (const [kind, whole, part] of HINTS) {
    if (w.some(x => whole.includes(x)) || part.some(p => joined.includes(p))) return { kind, action: 'mask' };
  }
  // "name" and "nom" alone: a person in some tables, a product or a company in others.
  if (w.length === 1 && (w[0] === 'name' || w[0] === 'nom')) return { kind: 'name', action: 'maybe' };
  if (w.at(-1) === 'name' || w.at(-1) === 'nom') return { kind: 'name', action: 'maybe' };
  return null;
}

const isKey = (col, w) => col.pk || col.fk || ['id', 'uuid', 'guid'].includes(w.at(-1) || '');

const asText = v => (v === null || v === undefined || v === '' ? null : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** The share of the values in which each kind of personal data is found: {email: 0.98, ...}. */
function shares(values, detect) {
  const found = {};
  for (const v of values) {
    const seen = new Set();
    for (const s of detect(v)) seen.add(s.kind);
    for (const k of seen) found[k] = (found[k] || 0) + 1;
  }
  const out = {};
  for (const k in found) out[k] = found[k] / values.length;
  return out;
}

const proposal = (action, kind, reason, confidence) => ({ action, kind, reason, confidence: Math.round(confidence * 100) / 100 });

function proposeColumn(table, col, rows, idx, { detect, mode }) {
  const w = words(col.name), type = String(col.type || '');
  const values = rows.map(r => asText(r[idx])).filter(v => v !== null);
  const numericValues = rows.map(r => r[idx]).filter(v => v !== null && v !== undefined && v !== '');
  const allNumbers = numericValues.length > 0 && numericValues.every(v => typeof v === 'number' || typeof v === 'bigint');
  const numeric = NUMERIC.test(type) || (!type && allNumbers);
  const temporal = TEMPORAL.test(type);
  const hint = nameHint(col.name);

  if (hint?.action === 'drop') return proposal('drop', 'secret', 'Secret (mot de passe, jeton ou empreinte)', 0.95);
  if (isKey(col, w) && !hint) return proposal('keep', 'id', 'Clé ou identifiant technique', 0.9);
  if (/bool|bit/i.test(type)) return proposal('keep', 'flag', 'Valeur vrai ou faux', 0.9);

  if (hint?.action === 'mask') {
    if (hint.kind === 'birthdate' || !(temporal || numeric) || ['phone', 'nir', 'siret', 'siren'].includes(hint.kind)) {
      if (hint.kind === 'ipv4' && numeric) return proposal('keep', 'number', 'Nombre', 0.7);
      return proposal('mask', hint.kind, `Le nom de la colonne indique : ${hint.kind}`, 0.85);
    }
    return proposal('keep', temporal ? 'date' : 'number', 'Date ou nombre sans lien avec la personne', 0.7);
  }

  if (numeric) return proposal('keep', 'number', 'Montant ou nombre', 0.85);
  if (temporal) return proposal('keep', 'date', 'Date ou heure', 0.85);

  // Long text is free text: a few names inside do not make the whole column a column of names.
  const long = values.length > 0 && values.reduce((a, v) => a + v.length, 0) / values.length > 40;
  if (long) {
    if (mode === 'vault') return proposal('mask', 'texte', 'Coffre : tout texte est masqué par défaut', 0.6);
    return proposal('keep', 'text', 'Texte libre : les données détectées seront remplacées à la volée', 0.6);
  }

  // Free of any hint in the name: look at the values.
  const found = values.length ? shares(values, detect) : {};
  let topKind = null, top = 0;
  for (const k in found) if (found[k] > top) { top = found[k]; topKind = k; }
  if (topKind && top >= 0.3) return proposal('mask', topKind, `${Math.round(top * 100)} % des valeurs ressemblent à : ${topKind}`, Math.min(0.95, 0.5 + top / 2));

  if (hint?.action === 'maybe') {
    if (PERSONAL_TABLE.test(fold(table.name))) return proposal('mask', 'nom', 'Nom dans une table de personnes', 0.6);
    if (mode !== 'vault') return proposal('keep', 'text', 'Nom d\'un objet, pas d\'une personne', 0.5);
  }

  if (mode === 'vault') {
    const distinct = new Set(values).size;
    const codeLike = values.length > 0 && values.every(v => /^([A-Z0-9][A-Z0-9_\-]{0,15}|\d{1,8})$/.test(v));
    if (TECHNICAL_NAME.test(w.join('_')) || w.some(x => TECHNICAL_NAME.test(x))) return proposal('keep', 'code', 'Colonne technique (code, statut, type)', 0.7);
    if (codeLike) return proposal('keep', 'code', 'Codes courts en majuscules ou nombres', 0.65);
    if (values.length >= 20 && distinct <= 8) return proposal('keep', 'enum', `Peu de valeurs différentes (${distinct})`, 0.65);
    const label = words(col.name).join('') || 'valeur';
    return proposal('mask', label, 'Coffre : tout texte est masqué par défaut', 0.6);
  }

  if (topKind) return proposal('keep', 'text', 'Texte libre avec quelques données détectées : elles seront remplacées à la volée', 0.6);
  return proposal('keep', 'text', 'Aucune donnée personnelle détectée', 0.6);
}

/**
 * @param {{tables: object[]}} schema as given by source.schema()
 * @param {Object<string, {columns: string[], rows: any[][]}>} samples by table key, as given by source.sample()
 * @param {{detect: Function, mode?: 'protected'|'vault'}} opts `detect(text)` returns spans {kind}; `mode` 'vault' is level Coffre
 * @returns {Object<string, Object<string, {action, kind, reason, confidence}>>}
 */
export function classify(schema, samples = {}, { detect, mode = 'protected' } = {}) {
  if (typeof detect !== 'function') throw new Error('classify needs a detect function');
  const out = {};
  for (const t of schema.tables) {
    const key = tableKey(t);
    const sample = samples[key] || samples[t.name] || { columns: [], rows: [] };
    const cols = {};
    for (const col of t.columns) {
      const idx = sample.columns.indexOf(col.name);
      cols[col.name] = proposeColumn(t, col, idx < 0 ? [] : sample.rows, idx, { detect, mode });
    }
    out[key] = cols;
  }
  return out;
}

const RANK = { keep: 0, mask: 1, drop: 2 };

/** For a result that does not say which table it comes from: the most protective choice for each column name. */
function byColumn(classification, table) {
  if (table) return classification[table] || {};
  const merged = {};
  for (const cols of Object.values(classification || {})) {
    for (const [name, p] of Object.entries(cols)) {
      const k = name.toLowerCase();
      if (!merged[k] || RANK[p.action] > RANK[merged[k].action]) merged[k] = p;
    }
  }
  return merged;
}

/**
 * Hides what the classification says in a result {columns, rows}: dropped columns are removed, masked columns are
 * replaced by tokens of the vault, and every other string goes through redactText (free text, aliased columns).
 * @param {{columns: string[], rows: any[][]}} result
 * @param {object} classification the whole classification, or with `table` just one table
 * @param {{vault: object, dictionary?: any, table?: string}} opts
 */
export function applyClassification(result, classification, { vault, dictionary, table } = {}) {
  if (!vault) throw new Error('applyClassification needs a vault');
  const map = byColumn(classification, table);
  const plan = result.columns.map(name => {
    const p = table ? map[name] : map[String(name).toLowerCase()];
    return p?.action === 'drop' ? { drop: true } : p?.action === 'mask' ? { mask: p.kind || 'valeur' } : {};
  });
  const keepIdx = plan.map((p, i) => (p.drop ? -1 : i)).filter(i => i >= 0);
  const redact = v => redactText(v, { vault, dictionary }).text;
  const cell = (v, p) => {
    if (v === null || v === undefined) return v;
    if (p.mask) return v === '' ? v : vault.tokenFor(p.mask, typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v));
    return typeof v === 'string' ? redact(v) : v;
  };
  return {
    ...result,
    columns: keepIdx.map(i => result.columns[i]),
    rows: result.rows.map(r => keepIdx.map(i => cell(r[i], plan[i]))),
  };
}

const quoteFor = type => (type === 'mysql' ? s => `\`${s.replace(/`/g, '``')}\`` : type === 'sqlserver' ? s => `[${s.replace(/\]/g, ']]')}]` : s => `"${s.replace(/"/g, '""')}"`);

/**
 * The real values of the masked columns, to feed the detector's dictionary: [{value, kind}], distinct, at most `cap`.
 * Values shorter than 3 characters and short numbers are left out (they would be found everywhere).
 */
export async function dictionaryFor(source, classification, { cap = 200000 } = {}) {
  const q = quoteFor(source.type);
  const schema = await source.schema();
  const seen = new Map();
  for (const t of schema.tables) {
    const cols = classification?.[tableKey(t)];
    if (!cols) continue;
    for (const [name, p] of Object.entries(cols)) {
      if (p.action !== 'mask' || !t.columns.some(c => c.name === name)) continue;
      if (seen.size >= cap) return [...seen].map(([value, kind]) => ({ value, kind }));
      const from = (t.schema ? q(t.schema) + '.' : '') + q(t.name);
      const r = await source.query(`SELECT DISTINCT ${q(name)} FROM ${from} WHERE ${q(name)} IS NOT NULL`, [], { limit: cap - seen.size, timeoutMs: 120000 });
      for (const [v] of r.rows) {
        const s = typeof v === 'string' ? v.trim() : v === null || v === undefined ? '' : String(v);
        if (s.length < 3 || (/^\d+$/.test(s) && s.length < 5) || seen.has(s)) continue;
        seen.set(s, p.kind || 'valeur');
      }
    }
  }
  return [...seen].map(([value, kind]) => ({ value, kind }));
}
