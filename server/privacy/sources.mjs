// Declared data sources: how they are stored, what they forbid to Claude, and the sandbox that goes with them.
// A source lives in the settings of an organization or of a space (key `dataSources`). Its password lives in the
// secrets (`source:<id>:password`), never in the settings. Pure functions.
import crypto from 'node:crypto';
import path from 'node:path';
import { SKIP_KEYS } from './redact.mjs';
import { realish, forms, PATH_KEYS } from './guard.mjs';

export const SOURCE_TYPES = ['sqlite', 'csv', 'postgres', 'mysql', 'sqlserver'];
const FILE_TYPES = ['sqlite', 'csv'];
const ACTIONS = ['mask', 'keep', 'drop'];
const RANK = { keep: 0, mask: 1, drop: 2 };
export const passwordName = id => `source:${id}:password`;
export const isFileType = t => FILE_TYPES.includes(t);

const text = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n);

/** A source as the user sent it, cleaned. `prev`: the source before (its id and classification stay). Throws on a bad one. */
export function cleanSource(body, prev = null, { base = process.cwd() } = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const type = b.type !== undefined ? b.type : prev?.type;
  if (!SOURCE_TYPES.includes(type)) throw new Error('Unknown source type');
  const name = text(b.name ?? prev?.name, 60);
  if (!name) throw new Error('A source needs a name');
  const def = { id: prev?.id || crypto.randomBytes(4).toString('hex'), name, type };
  if (isFileType(type)) {
    const file = text(b.file ?? prev?.file, 1000);
    if (!file) throw new Error('A file source needs a file');
    def.file = path.resolve(base, file);
  } else {
    const host = text(b.host ?? prev?.host, 253);
    if (!host || /[\s/\\]/.test(host)) throw new Error('A server source needs a host');
    def.host = host.toLowerCase();
    const port = Number(b.port ?? prev?.port);
    if (Number.isInteger(port) && port > 0 && port < 65536) def.port = port;
    for (const k of ['database', 'user']) { const v = text(b[k] ?? prev?.[k], 200); if (v) def[k] = v; }
    const ssl = b.ssl ?? prev?.ssl;
    if (typeof ssl === 'boolean') def.ssl = ssl;
  }
  const opts = b.options ?? prev?.options;
  if (opts && typeof opts === 'object' && !Array.isArray(opts)) {
    const o = {};
    for (const [k, v] of Object.entries(opts).slice(0, 20)) if (/^\w{1,40}$/.test(k) && ['string', 'number', 'boolean'].includes(typeof v)) o[k] = typeof v === 'string' ? v.slice(0, 200) : v;
    if (Object.keys(o).length) def.options = o;
  }
  const cls = prev?.classification;
  if (cls) def.classification = cls;
  return def;
}

/** The sources a session sees: those of its organization, then those of its space (the same id: the space wins). */
export function sourcesOf(org, space) {
  const map = new Map();
  for (const s of [...(org?.dataSources || []), ...(space?.dataSources || [])]) map.set(s.id, s);
  return [...map.values()];
}

/** Absolute paths of the file sources: Claude never reads them. Each file is listed as written and with its links followed. */
export const filesOf = sources => [...new Set(sources.filter(s => isFileType(s.type) && s.file).flatMap(s => [path.resolve(s.file), realish(s.file)]))];
/** Hosts of the server sources. */
export const hostsOf = sources => [...new Set(sources.filter(s => s.host).map(s => s.host))];
/** Names of environment variables that hold credentials of a source (option `envVars`: "A,B"). */
export const envNamesOf = sources => [...new Set(sources.flatMap(s => String(s.options?.envVars || '').split(/[\s,]+/)).filter(n => /^[A-Za-z_]\w{0,63}$/.test(n)))];

// ---------- What Claude may not name ----------

const stringsOf = (v, out = [], depth = 0) => {
  if (typeof v === 'string') out.push(v);
  else if (v && typeof v === 'object' && depth < 8) for (const x of Object.values(v)) stringsOf(x, out, depth + 1);
  return out;
};
const inside = (dir, p) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/**
 * Does the input of a tool name one of the declared files? For Read, Grep, Glob, Bash.
 * Read, Grep and Glob are compared by path: resolved, and again with the links followed (a file of the same name elsewhere
 * is not the source). A search is refused when its folder holds a declared file that its pattern can match.
 * Bash is compared by text (the full path or the file name); the sandbox is its real guard.
 */
export function namesFile(toolName, input, files, cwd = process.cwd()) {
  if (!files?.length || !input) return false;
  if (toolName === 'Read' || toolName === 'Grep' || toolName === 'Glob') {
    const named = [];
    for (const k of PATH_KEYS[toolName] || []) if (typeof input[k] === 'string' && input[k]) named.push(...forms(input[k], cwd));
    if (toolName === 'Glob' && typeof input.pattern === 'string' && path.isAbsolute(input.pattern)) named.push(...forms(input.pattern.split(/[*?[{]/)[0] || '/', cwd));
    if (named.some(p => files.some(f => p === f))) return true;
    if (toolName === 'Read') return false;
    const root = typeof input.path === 'string' && input.path ? input.path : '.';
    const pattern = toolName === 'Glob' ? input.pattern : input.glob;
    return forms(root, cwd).some(dir => files.some(f => {
      if (!inside(dir, f)) return false;
      if (!pattern) return true;
      try { return path.matchesGlob(path.relative(dir, f), pattern) || path.matchesGlob(path.basename(f), pattern); } catch { return true; }
    }));
  }
  const strings = stringsOf(input);
  return files.some(f => { const base = path.basename(f); return strings.some(s => s.includes(f) || s.includes(base)); });
}

// ---------- The sandbox ----------

/**
 * The `sandbox` option of the Agent SDK for a level, or undefined below 'protected'.
 * Network: only `domains` are reachable (strictAllowlist: a host that is not listed is refused in every permission mode,
 * also when the mode asks nothing). `readable`: folders inside the data folder that a command may read (the uploads of the
 * session, its scripts). Paths are given as written and with their links followed: the sandbox compares real paths.
 */
export function sandboxOptions({ level, dataDir, sources = [], port, domains = [], readable = [] } = {}) {
  if (level !== 'protected' && level !== 'vault') return undefined;
  const names = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', ...envNamesOf(sources)];
  const denied = [...hostsOf(sources)];
  if (port) denied.push(`127.0.0.1:${port}`, `localhost:${port}`);
  const both = list => [...new Set(list.flatMap(p => [path.resolve(p), realish(p)]))];
  return {
    enabled: true,
    failIfUnavailable: false,
    allowUnsandboxedCommands: false,
    filesystem: { denyRead: [...new Set([...both([dataDir]), ...filesOf(sources)])], ...(readable.length ? { allowRead: both(readable) } : {}) },
    credentials: { envVars: names.map(name => ({ name, mode: 'deny' })) },
    network: { allowedDomains: domains, strictAllowlist: true, ...(denied.length ? { deniedDomains: denied } : {}) },
  };
}

/** The environment a level adds for Claude Code: no telemetry, no error report, no feedback command (it sends the whole conversation). */
export const levelEnv = level => (level === 'open' ? {} : { DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_FEEDBACK_COMMAND: '1' });

// ---------- Classification ----------

/** Keeps, for every column, the more protective of two classifications (drop > mask > keep). */
export function mergeProtective(a = {}, b = {}) {
  const out = {};
  for (const t of new Set([...Object.keys(a), ...Object.keys(b)])) {
    out[t] = {};
    for (const c of new Set([...Object.keys(a[t] || {}), ...Object.keys(b[t] || {})])) {
      const x = a[t]?.[c], y = b[t]?.[c];
      out[t][c] = !x ? y : !y ? x : RANK[y.action] > RANK[x.action] ? y : x;
    }
  }
  return out;
}

/** A classification from the page: {tables: [{key, columns: [{name, action, kind}]}]} or the stored map. Throws on a bad action. */
export function parseClassification(v) {
  if (!v || typeof v !== 'object') throw new Error('Invalid classification');
  const rows = Array.isArray(v.tables) ? Object.fromEntries(v.tables.map(t => [String(t.key ?? t.name), Object.fromEntries((t.columns || []).map(c => [c.name, c]))])) : v;
  const out = {};
  for (const [t, cols] of Object.entries(rows).slice(0, 500)) {
    if (!cols || typeof cols !== 'object') continue;
    out[t] = {};
    for (const [c, p] of Object.entries(cols).slice(0, 2000)) {
      if (!ACTIONS.includes(p?.action)) throw new Error(`Invalid action for ${t}.${c}`);
      out[t][c] = { action: p.action, kind: text(p.kind, 40) || 'valeur', reason: text(p.reason, 200), confidence: Number.isFinite(p.confidence) ? p.confidence : 1 };
    }
  }
  return out;
}

/**
 * Does a new classification protect less than the one before? A column that was masked and is not masked now (kept, dropped or gone):
 * its real values no longer feed the detector. A dropped column that is kept or gone is shown.
 * Both are maps {table: {column: {action}}}.
 */
export function classificationLowers(before = {}, after = {}) {
  for (const [t, cols] of Object.entries(before)) {
    for (const [c, p] of Object.entries(cols || {})) {
      const next = after?.[t]?.[c]?.action;
      if (p?.action === 'mask' && next !== 'mask') return true;
      if (p?.action === 'drop' && next !== 'drop' && next !== 'mask') return true;
    }
  }
  return false;
}

/** A stored classification (or a proposal) as the page reads it. `schema` gives the column types, `samples` the first values. */
export function toTables(classification, schema, samples = {}) {
  const types = new Map();
  for (const t of schema?.tables || []) types.set(t.schema ? `${t.schema}.${t.name}` : t.name, { name: t.name, cols: new Map(t.columns.map(c => [c.name, c.type])) });
  return Object.entries(classification || {}).map(([key, cols]) => ({
    key, name: types.get(key)?.name || key,
    columns: Object.entries(cols).map(([name, p]) => {
      const s = samples[key]?.[name];
      return { name, type: types.get(key)?.cols.get(name) || '', action: p.action, kind: p.kind, reason: p.reason, ...(s !== undefined ? { sample: s } : {}) };
    }),
  }));
}

/** The skipped keys of a source event, so that a log line never holds more than names. */
export const EVENT_SKIP = [...SKIP_KEYS, 'kind', 'id', 'uuid', 'name', 'toolName', 'sub', 'ts', 'decision', 'source', 'canAlways', 'guard', 'net'];
