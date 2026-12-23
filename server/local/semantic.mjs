// Search by meaning in the brain (Cerebro): vectors of the notes, made by the local embedding model, on this device.
// The words search stays the base; the meaning search only adds what it finds (fusion by rank). Nothing leaves the device.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const QUERY = 'Instruct: Given a question, find the notes of a knowledge base that answer it\nQuery: ';
const MIN_SIM = 0.3;        // below: not the same subject (with the query instruction, scores are lower than between notes)
const GAP = 0.08;           // a search keeps only the notes close to the best one: the others are noise
const DUP_SIM = 0.86;       // above: probably the same subject (a duplicate to merge)
const BATCH = 16;
const WAIT_MS = 6000;       // a search never waits longer for the model: words only after that

export const noteText = n => `${n.titre}\n${(n.tags || []).join(', ')}\n${String(n.body || '')}`.slice(0, 2400);
const hashOf = n => crypto.createHash('sha1').update(noteText(n)).digest('base64').slice(0, 16);
const toB64 = v => Buffer.from(new Float32Array(v).buffer).toString('base64');
const fromB64 = s => { const b = Buffer.from(s, 'base64'); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };   // a copy: a small Buffer may sit at any offset of its pool
function unit(v) { let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; return v.map(x => x / n); }
export function dot(a, b) { let s = 0; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) s += a[i] * b[i]; return s; }

const withTimeout = (p, ms) => Promise.race([p, new Promise(r => { const t = setTimeout(() => r(null), ms); t.unref?.(); })]);

/**
 * Vectors of the notes of each organization, in <data>/cerebro/vectors/<org>.json (0600).
 * `local`: the local service (embed, jobOn, backgroundAllowed). `notesOf(orgId)`: every note the organization sees.
 */
export function createBrainVectors({ dataDir, local, notesOf, log = console }) {
  const dir = path.join(dataDir, 'cerebro', 'vectors');
  const cache = new Map();   // org -> { model, notes: { id: { h, v } } }
  const busy = new Set();
  const fileOf = orgId => path.join(dir, `${String(orgId).replace(/[^\w-]/g, '_')}.json`);
  function load(orgId) {
    if (cache.has(orgId)) return cache.get(orgId);
    let d = { model: null, notes: {} };
    try { d = JSON.parse(fs.readFileSync(fileOf(orgId), 'utf8')); } catch { /* none yet */ }
    if (!d || typeof d.notes !== 'object') d = { model: null, notes: {} };
    cache.set(orgId, d);
    return d;
  }
  function save(orgId) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = fileOf(orgId) + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(cache.get(orgId)), { mode: 0o600 });
      fs.renameSync(tmp, fileOf(orgId));
    } catch (e) { log.log?.(`[local] brain vectors: ${e.message}`); }
  }
  const on = () => local.jobOn('search', 'embed');

  /** Vectors for the notes that have none or changed. In batches; stops when the machine needs its resources. */
  async function index(orgId, notes, { max = Infinity, background = true } = {}) {
    if (busy.has(orgId)) return 0;
    busy.add(orgId);
    try {
      const d = load(orgId);
      const todo = notes.filter(n => d.notes[n.id]?.h !== hashOf(n)).slice(0, max);
      let done = 0;
      for (let i = 0; i < todo.length; i += BATCH) {
        if (background && !(await local.backgroundAllowed())) break;
        const part = todo.slice(i, i + BATCH);
        const r = await local.embed(part.map(noteText));
        if (d.model && d.model !== r.model) d.notes = {};   // another model: other vectors
        d.model = r.model;
        part.forEach((n, j) => { if (r.vectors[j]) d.notes[n.id] = { h: hashOf(n), v: toB64(unit(r.vectors[j])) }; });
        done += part.length;
      }
      // Notes that are gone.
      const ids = new Set(notes.map(n => n.id));
      for (const id of Object.keys(d.notes)) if (!ids.has(id)) delete d.notes[id];
      if (done || Object.keys(d.notes).length !== ids.size) save(orgId);
      return done;
    } finally { busy.delete(orgId); }
  }

  /** Ids of the notes closest in meaning to a text, best first: [{ id, sim }]. Empty when the model is not there or slow. */
  async function nearest(orgId, text, { query = true, min = MIN_SIM, notes } = {}) {
    if (!on()) return [];
    // The index always covers every note of the organization (a branch search must not drop the vectors of the others).
    const every = notesOf(orgId), all = notes || every;
    const d = load(orgId);
    // Index what is missing: a few notes now, the rest in the background.
    const missing = all.filter(n => d.notes[n.id]?.h !== hashOf(n));
    if (missing.length) {
      await withTimeout(index(orgId, every, { max: 32, background: false }).catch(() => 0), WAIT_MS);
      if (missing.length > 32) index(orgId, every).catch(e => log.log?.(`[local] brain index: ${e.message}`));
    }
    const r = await withTimeout(local.embed([(query ? QUERY : '') + String(text).slice(0, 2000)]).catch(() => null), WAIT_MS);
    if (!r?.vectors?.[0]) return [];
    if (d.model && r.model !== d.model) {
      // Another embedding model: the old vectors mean nothing now. They are made again (a few now, the rest in the background).
      d.notes = {}; d.model = r.model; save(orgId);
      await withTimeout(index(orgId, every, { max: 32, background: false }).catch(() => 0), WAIT_MS);
      if (every.length > 32) index(orgId, every).catch(e => log.log?.(`[local] brain index: ${e.message}`));
    }
    const q = unit(r.vectors[0]);
    const out = [];
    for (const n of all) {
      const e = d.notes[n.id];
      if (!e) continue;
      const sim = dot(q, fromB64(e.v));
      if (sim >= min) out.push({ id: n.id, sim });
    }
    out.sort((a, b) => b.sim - a.sim);
    return query && out.length ? out.filter(h => h.sim >= out[0].sim - GAP) : out;
  }

  /** Notes that say probably the same thing as this one (meaning, not words): [{ id, titre, sim }]. */
  async function duplicates(orgId, note) {
    const all = notesOf(orgId);
    const hits = await nearest(orgId, noteText(note), { query: false, min: DUP_SIM });
    const byId = new Map(all.map(n => [n.id, n]));
    return hits.filter(h => h.id !== note.id).slice(0, 3).map(h => ({ id: h.id, titre: byId.get(h.id)?.titre, sim: Math.round(h.sim * 100) / 100 }));
  }

  return { index, nearest, duplicates, forget: orgId => { cache.delete(orgId); try { fs.rmSync(fileOf(orgId), { force: true }); } catch { /* none */ } } };
}
