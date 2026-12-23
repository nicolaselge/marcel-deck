// Replaces personal data by tokens (redact), puts the real values back (rehydrate), and counts them (scan).
//
// Everything is linear in the size of the text: one pass to find the spans, one pass to build the result.
import { detect } from './detect.mjs';

/** Keys whose strings are structure, not content: paths, ids, types, media data. They are never redacted. */
export const SKIP_KEYS = new Set(['type', 'filePath', 'file_path', 'filenames', 'rawOutputPath', 'backgroundTaskId', 'mediaType', 'media_type', 'mimeType', 'tool_use_id', 'mode', 'base64', 'path', 'cwd', 'task_id', 'cell_id']);

/** Tools whose output lists file names. */
const NAME_TOOLS = new Set(['Glob', 'Grep', 'LS']);

const needVault = opts => { if (!opts?.vault) throw new Error('redact needs a vault'); return opts.vault; };

/**
 * Replaces the personal data of a text by tokens. `opts.allow`: a Set of tokens whose values stay as they are.
 * @returns {{text: string, hits: {kind: string, token: string}[]}}
 */
export function redactText(text, opts = {}) {
  const vault = needVault(opts);
  if (typeof text !== 'string') return { text, hits: [] };
  const spans = detect(text, { dictionary: opts.dictionary, kinds: opts.kinds });
  if (!spans.length) return { text, hits: [] };
  const hits = [], parts = [];
  let at = 0;
  for (const s of spans) {
    if (vault.has(s.value)) continue;   // already a token
    const token = vault.tokenFor(s.kind, s.value);
    if (opts.allow?.has(token)) continue;   // the user let Claude see this value
    parts.push(text.slice(at, s.start), token);
    at = s.end;
    hits.push({ kind: s.kind, token });
  }
  if (!hits.length) return { text, hits };
  parts.push(text.slice(at));
  return { text: parts.join(''), hits };
}

/** Counts the personal data of a text without changing it (level Discret). */
export function scanText(text, opts = {}) {
  const byKind = {};
  let count = 0;
  for (const s of detect(text, { dictionary: opts.dictionary, kinds: opts.kinds })) { byKind[s.kind] = (byKind[s.kind] || 0) + 1; count++; }
  return { count, byKind };
}

// Every shape a token can have. The match is then checked against the vault: only an exact token is replaced.
const TOKEN_RE = new RegExp([
  '[a-z]+\\d+@masque\\.invalid',
  '06 39 98 \\d\\d \\d\\d',
  '\\+999 \\d{9}',
  'FR00 MASQ UE00 0000 0000 \\d{4,}',
  '0000 0000 0000 \\d{4,}',
  '0 00 00 00 \\d{3} \\d{3,} 00',
  '000 001 \\d{3,} \\d{5,}',
  '\\d{3} \\d{3} \\d{3}',
  '\\d{4}-\\d\\d-\\d\\d',
  '192\\.0\\.2\\.\\d{1,3}',
  '\\p{Lu}\\p{L}*\\d+',
].join('|'), 'gu');

/** Puts the real values back in a text. Only exact tokens known to the vault are replaced. */
export function rehydrate(text, vault) {
  if (typeof text !== 'string' || !vault || !vault.size) return text;
  return text.replace(TOKEN_RE, (m, offset, whole) => {
    const before = offset > 0 ? whole[offset - 1] : '';
    if (before && /[\p{L}\p{N}_]/u.test(before)) return m;
    const after = whole[offset + m.length];
    if (after && /\p{L}/u.test(after) && /\d$/.test(m)) return m;
    const real = vault.reveal(m);
    return real === undefined ? m : real;
  });
}

export const isImageBlock = v => v && typeof v === 'object' && (v.type === 'image' || (v.type === 'base64' && typeof v.data === 'string') || typeof v.base64 === 'string');

/** A document that is not text (a PDF): Claude would read it itself, past the filter. */
export const isDocumentBlock = v => !!v && typeof v === 'object' && !isImageBlock(v) && (
  v.type === 'pdf' || (v.type === 'document' && v.source?.type !== 'text') || v.source?.media_type === 'application/pdf' || typeof v.file?.base64 === 'string');
export const DOCUMENT_TEXT = '[document withheld by the privacy filter: extract its text with a command (for example pdftotext); the output of a command is masked]';
/** What stands in the place of a document, in the shape of the output that held it. */
export const documentStandIn = v => (v.file && typeof v.file === 'object'
  ? { type: 'text', file: { filePath: typeof v.file.filePath === 'string' ? v.file.filePath : '', content: DOCUMENT_TEXT, numLines: 1, startLine: 1, totalLines: 1 } }
  : { type: 'text', text: DOCUMENT_TEXT });

/**
 * Redacts every string of a value (objects and arrays, any depth). Keys, numbers and booleans are kept.
 * Image blocks are not touched; they are returned in `images` ({path, block}) so the caller can blur them.
 * Documents (PDF) are replaced by a text block: `docs` counts them. `opts.unskip`: keys that are redacted although they are structure.
 * @returns {{value: any, hits: {kind: string, token: string}[], images: {path: (string|number)[], block: object}[], docs: number}}
 */
export function redactDeep(value, opts = {}) {
  needVault(opts);
  const skip = new Set([...SKIP_KEYS, ...(opts.skipKeys || [])]);
  for (const k of opts.unskip || []) skip.delete(k);
  let docs = 0;
  const hits = [], images = [], seen = new WeakSet();
  const walk = (v, path, depth) => {
    if (typeof v === 'string') {
      const r = redactText(v, opts);
      if (r.hits.length) hits.push(...r.hits);
      return r.text;
    }
    if (!v || typeof v !== 'object' || depth > 64 || seen.has(v)) return v;
    if (isImageBlock(v)) { images.push({ path, block: v }); return v; }
    if (isDocumentBlock(v)) { docs++; return documentStandIn(v); }
    seen.add(v);
    if (Array.isArray(v)) return v.map((x, i) => walk(x, [...path, i], depth + 1));
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = skip.has(k) ? x : walk(x, [...path, k], depth + 1);
    return out;
  };
  const out = walk(value, [], 0);
  return { value: out, hits, images, docs };
}

/**
 * Redacts the output of a tool, keeping its exact shape (Bash {stdout, stderr, interrupted, isImage}, Read {type, file},
 * Grep {content, filenames}, an MCP string or array of blocks). Paths and file names are kept as they are.
 * The file names that Glob, Grep and LS return are redacted too (a file can be named after a person).
 * @returns {{output: any, hits: object[], images: object[], docs: number}}
 */
export function redactToolOutput(toolName, output, opts = {}) {
  needVault(opts);
  if (typeof output === 'string') { const r = redactText(output, opts); return { output: r.text, hits: r.hits, images: [], docs: 0 }; }
  if (!output || typeof output !== 'object') return { output, hits: [], images: [], docs: 0 };
  if (NAME_TOOLS.has(toolName)) opts = { ...opts, unskip: [...(opts.unskip || []), 'filenames'] };
  // Bash with isImage: stdout is the picture itself.
  if (toolName === 'Bash' && output.isImage === true) {
    const r = redactDeep({ ...output, stdout: '' }, opts);
    return { output: { ...r.value, stdout: output.stdout }, hits: r.hits, images: [{ path: ['stdout'], block: output }], docs: 0 };
  }
  const r = redactDeep(output, opts);
  return { output: r.value, hits: r.hits, images: r.images, docs: r.docs };
}

/** Puts the real values back in every string of a value, for the input of a tool that executes (Bash). */
export function rehydrateDeep(value, vault) {
  const seen = new WeakSet();
  const walk = (v, depth) => {
    if (typeof v === 'string') return rehydrate(v, vault);
    if (!v || typeof v !== 'object' || depth > 64 || seen.has(v)) return v;
    seen.add(v);
    if (Array.isArray(v)) return v.map(x => walk(x, depth + 1));
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = walk(x, depth + 1);
    return out;
  };
  return walk(value, 0);
}
