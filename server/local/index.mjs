// Local models: the screen's state, the downloads, the engines and the jobs (ask, embed, transcribe).
// One governor owns the memory: an engine starts only when its model fits in the memory free now,
// after stopping the idle engines used least recently if needed. The computer never goes to swap because of the deck.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { machineProfile, availableMemory, battery, profileLine } from './profile.mjs';
import { fitOf, recommend, needOf, llmArgs, sttArgs, weightsOf, FITS } from './planner.mjs';
import { createStore, validId } from './store.mjs';
import { createDownloader } from './download.mjs';
import { createEngine } from './engine.mjs';
import * as hf from './hf.mjs';
import { readLocal, facts } from './gguf.mjs';
import { uerr } from './errors.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const GB = 1024 ** 3;
export const ROLES = ['chat', 'small', 'embed', 'voice'];
const ENGINE_OF_ROLE = { chat: 'llm', small: 'llm', embed: 'llm', voice: 'stt' };

export function loadCatalog(file = path.join(here, 'catalog.json')) {
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const m of c.models) m.verified = true;
  return c;
}

/** The programs of the engines: environment (desktop app), then the binaries folder of a source checkout. */
export function findBinaries(env = process.env, triple = defaultTriple()) {
  const dev = path.resolve(here, '..', '..', 'desktop', 'src-tauri', 'binaries');
  const exe = process.platform === 'win32' ? '.exe' : '';
  const pick = (v, n) => [v, path.join(dev, `${n}-${triple}${exe}`)].find(p => p && fs.existsSync(p)) || null;
  return { llm: pick(env.MARCEL_DECK_LLM, 'marcel-deck-llm'), stt: pick(env.MARCEL_DECK_STT, 'marcel-deck-stt') };
}
function defaultTriple() {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  return process.platform === 'darwin' ? `${arch}-apple-darwin` : process.platform === 'win32' ? `${arch}-pc-windows-msvc` : `${arch}-unknown-linux-gnu`;
}

/**
 * createLocal({ dataDir, broadcast }): the local models service of the deck.
 * Options for tests: `bins`, `catalog`, `profileFn`, `availableFn`, `fetchFn`, `spawnFn`.
 */
export function createLocal({ dataDir, broadcast = () => {}, bins = findBinaries(), catalog = loadCatalog(), profileFn, availableFn = availableMemory, batteryFn = battery, fetchFn, spawnFn, log = console } = {}) {
  const store = createStore(dataDir);
  const runDir = path.join(dataDir, 'run');
  const profile = () => (profileFn ? profileFn() : machineProfile(store.root));
  const send = msg => { try { broadcast({ type: 'local', ...msg }); } catch { /* no listener */ } };
  const downloads = createDownloader(store, { onChange: d => send({ download: d }), ...(fetchFn ? { fetchFn } : {}) });

  // One engine per role: a chat model, a small model, the embeddings and the voice can run side by side when they fit.
  const engines = {};
  for (const role of ROLES) {
    const kind = ENGINE_OF_ROLE[role];
    engines[role] = createEngine({ name: role, kind, bin: bins[kind], runDir, priority: role === 'embed' ? 10 : 0, onState: s => send({ engine: s }), ...(spawnFn ? { spawnFn } : {}) });
  }
  let dictating = 0;   // open dictations: background work waits

  const entryOf = id => catalog.models.find(m => m.id === id) || store.get(id)?.entry || null;
  const installedIds = () => Object.keys(store.list());

  /** The model a role uses: the user's choice, else the recommended one when installed, else the best installed of the role. */
  async function modelFor(role) {
    const s = store.settings().roles[role];
    if (s && store.get(s)) return store.get(s).entry;
    const p = await profile();
    const rec = recommend(catalog, p);
    const wanted = role === 'small' ? null : rec[role];
    if (wanted && store.get(wanted)) return store.get(wanted).entry;
    const fallbackRoles = role === 'small' ? ['small', 'chat'] : role === 'chat' ? ['chat', 'small'] : [role === 'embed' ? 'embed' : 'voice'];
    for (const r of fallbackRoles) {
      const list = installedIds().map(id => store.get(id).entry).filter(e => e.role === r && fitOf(e, p).fit !== 'too-big');
      // The lightest for "small", the best (last in the catalog order) for the others.
      if (list.length) return r === 'small' ? list.sort((a, b) => weightsOf(a) - weightsOf(b))[0] : list.sort((a, b) => weightsOf(a) - weightsOf(b)).pop();
    }
    return null;
  }

  /**
   * Makes room for a model: stops idle engines (least recently used first) until the model fits in the free memory.
   * Throws a clear error when it cannot fit.
   */
  async function makeRoom(role, need) {
    const margin = 1.5 * GB;
    let free = await availableFn();
    if (need + margin <= free) return;
    const others = Object.values(engines).filter(e => e.name !== role && e.running && !e.busy()).sort((a, b) => b.idleFor() - a.idleFor());
    for (const e of others) {
      const m = e.model;
      await e.stop();
      log.log?.(`[local] stopped ${e.name} (${m?.id}) to make room`);
      free = await availableFn();
      if (need + margin <= free) return;
    }
    throw uerr('Pas assez de mémoire libre pour ce modèle : il lui faut {need} Go, il en reste {free} Go. Fermez des applications ou choisissez un modèle plus léger.',
      { need: (need / GB).toFixed(1), free: (Math.max(0, free - margin) / GB).toFixed(1) }, 'MEMORY');
  }

  /** The engine of a role, running with its model. */
  async function ensure(role) {
    const e = engines[role];
    const m = await modelFor(role);
    if (!m) throw uerr(role === 'voice' ? 'Aucun modèle de voix installé.' : 'Aucun modèle local installé pour cette tâche.', {}, 'NO_MODEL');
    if (e.running && e.model?.id === m.id) { await e.start(m, []); return e; }
    const p = await profile();
    const plan = fitOf(m, p);
    const files = store.filesOf(m.id, m);
    // The header of the file on disk is the truth for the cache size (a model from Hugging Face has no catalog data).
    let model = m;
    if (m.engine === 'llm' && !m.kv) { try { const f = facts(readLocal(files[0])); model = { ...m, kv: { perToken: f.kvPerTokenF16, fixed: f.kvFixedF16 }, experts: f.experts }; } catch { /* estimate */ } }
    let ctx = role === 'embed' ? 8192 : role === 'small' ? Math.min(plan.ctx, 8192) : plan.ctx;
    for (let attempt = 0; attempt < 2; attempt++) {
      const need = needOf(model, ctx);
      await makeRoom(role, need);
      const args = model.engine === 'stt' ? sttArgs(model, p, { files }) : llmArgs(model, p, { ctx, parallel: role === 'chat' ? 2 : 1, files });
      try {
        await e.start(model, args, { parallel: role === 'chat' ? 2 : 1 });
        return e;
      } catch (err) {
        // A refused context (not enough memory for the cache): once more with half of it.
        if (attempt === 0 && model.engine === 'llm' && ctx > 4096) { ctx = Math.max(4096, ctx / 2); continue; }
        throw err;
      }
    }
    return e;
  }

  // Idle engines stop by themselves (5 minutes for text, 2 for voice by default).
  const idleTimer = setInterval(() => {
    const idle = store.settings().idle;
    for (const e of Object.values(engines)) {
      const limit = (e.kind === 'stt' ? idle.stt : idle.llm) * 1000;
      if (e.running && limit > 0 && e.idleFor() > limit) e.stop().then(() => log.log?.(`[local] ${e.name} stopped after ${limit / 1000} s idle`));
    }
  }, 15000);
  idleTimer.unref?.();

  /** May background work run now? Not on a low battery, not while the user dictates, not with little free memory. */
  async function backgroundAllowed() {
    if (dictating > 0) return false;
    const b = await batteryFn();
    if (b?.onBattery && b.percent < 20) return false;
    return (await availableFn()) > 3 * GB;
  }

  // ---------- Jobs ----------

  /**
   * Asks a local model. `role`: 'chat' (default) or 'small'. Returns { text, model, ms, tokens }.
   * Thinking is off: these are small tasks. `json`: a JSON schema the answer must follow.
   */
  async function ask({ system, prompt, role = 'chat', maxTokens = 1200, temperature = 0.2, json, signal } = {}) {
    if (!['chat', 'small'].includes(role)) throw uerr('Rôle inconnu.');
    const e = await ensure(role);
    const t0 = Date.now();
    const body = {
      messages: [...(system ? [{ role: 'system', content: String(system).slice(0, 8000) }] : []), { role: 'user', content: String(prompt).slice(0, 200000) }],
      max_tokens: Math.min(Math.max(Number(maxTokens) || 1200, 16), 8192), temperature, stream: false,
      chat_template_kwargs: { enable_thinking: false }, reasoning_format: 'deepseek',
      ...(json ? { response_format: { type: 'json_schema', json_schema: { name: 'answer', schema: json } } } : {}),
    };
    const r = await e.use(req => req('POST', '/v1/chat/completions', body, { timeout: 300000, signal }));
    if (r.status !== 200) throw uerr('Modèle local : {detail}', { detail: r.json?.error?.message || 'HTTP ' + r.status });
    const text = String(r.json?.choices?.[0]?.message?.content || '').replace(/^\s*<think>[\s\S]*?<\/think>\s*/, '').trim();
    const u = r.json?.usage || {};
    return { text, model: e.model?.id, ms: Date.now() - t0, tokens: (u.prompt_tokens || 0) + (u.completion_tokens || 0) };
  }

  /** Vectors of texts with the embedding model: { vectors, model, dims }. */
  async function embed(texts, { signal } = {}) {
    const list = (Array.isArray(texts) ? texts : [texts]).map(t => String(t).slice(0, 16000));
    const e = await ensure('embed');
    const r = await e.use(req => req('POST', '/v1/embeddings', { input: list }, { timeout: 120000, signal }));
    if (r.status !== 200) throw uerr('Modèle local : {detail}', { detail: r.json?.error?.message || 'HTTP ' + r.status });
    const vectors = (r.json?.data || []).sort((a, b) => a.index - b.index).map(d => d.embedding);
    return { vectors, model: e.model?.id, dims: vectors[0]?.length || 0 };
  }

  /** Text of 16 kHz mono PCM (Int16 samples). `lang`: a code ('fr') or 'auto'. */
  async function transcribe(pcm, { lang = 'auto', prompt = '', signal } = {}) {
    const e = await ensure('voice');
    const wav = wavOf(pcm);
    const boundary = '----deck' + Math.random().toString(16).slice(2);
    const field = (name, value) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
    const parts = [
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n`), wav, Buffer.from('\r\n'),
      field('response_format', 'json'), field('temperature', '0'), field('no_timestamps', 'true'),
      field('language', /^[a-z]{2,3}$/.test(lang) ? lang : 'auto'),
      ...(prompt ? [field('prompt', String(prompt).slice(-400).replace(/[\r\n]+/g, ' '))] : []),
      Buffer.from(`--${boundary}--\r\n`),
    ];
    const t0 = Date.now();
    const r = await e.use(req => req('POST', '/inference', { buffer: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` }, { timeout: 60000, signal }), { maxWaiting: 2 });
    if (r.status !== 200) throw uerr('Dictée : {detail}', { detail: r.json?.error || 'HTTP ' + r.status });
    return { text: cleanTranscript(r.json?.text || ''), ms: Date.now() - t0, model: e.model?.id };
  }

  // ---------- The screen ----------

  async function state() {
    const p = await profile();
    const rec = recommend(catalog, p);
    const view = m => ({ ...m, size: weightsOf(m), ...fitOf(m, p), installed: !!store.get(m.id), recommended: Object.values(rec).includes(m.id) });
    const installed = Object.values(store.list()).map(x => ({ ...view(x.entry), installedAt: x.installedAt, verified: x.verified, source: x.source }));
    const roles = {};
    for (const r of ROLES) roles[r] = (await modelFor(r))?.id || null;
    return {
      engines: { llm: !!bins.llm, stt: !!bins.stt },
      machine: { line: profileLine(p), total: p.total, available: p.available, gpu: p.gpu, backend: p.backend, perfCores: p.perfCores, battery: p.battery, disk: p.disk, platform: p.platform },
      used: store.used(),
      catalog: catalog.models.map(view),
      installed, recommended: rec, roles, choice: store.settings().roles,
      downloads: downloads.list(),
      running: Object.values(engines).map(e => e.state()).filter(s => s.running),
      settings: { idle: store.settings().idle, dictation: store.settings().dictation, mirror: store.settings().mirror, jobs: store.settings().jobs },
      fits: FITS,
    };
  }

  function download(id) {
    if (!validId(id)) throw uerr('Identifiant de modèle invalide.');
    const m = catalog.models.find(x => x.id === id);
    if (!m) throw uerr('Modèle inconnu du catalogue.');
    return downloads.start(m);
  }

  /** Downloads the recommended pack (what is not installed yet). */
  async function downloadPack() {
    const rec = recommend(catalog, await profile());
    const out = [];
    for (const id of Object.values(rec)) if (id && !store.get(id) && !downloads.busy(id)) out.push(download(id));
    return out;
  }

  async function remove(id) {
    if (!validId(id)) throw uerr('Identifiant de modèle invalide.');
    for (const e of Object.values(engines)) if (e.model?.id === id) await e.stop();
    if (downloads.busy(id)) await downloads.cancel(id);
    if (store.get(id)) store.remove(id);
    // A role that used it goes back to the automatic choice.
    const roles = store.settings().roles, patch = {};
    for (const [r, v] of Object.entries(roles)) if (v === id) patch[r] = null;
    if (Object.keys(patch).length) store.saveSettings({ roles: patch });
    send({ removed: id });
    return true;
  }

  function setRoles(roles) {
    const patch = {};
    for (const r of ROLES) {
      if (!(r in (roles || {}))) continue;
      const id = roles[r];
      if (id === null || id === '') { patch[r] = null; continue; }
      const x = store.get(id);
      if (!x) throw uerr('Ce modèle n\'est pas installé.');
      const ok = r === 'voice' ? x.entry.engine === 'stt' : r === 'embed' ? x.entry.role === 'embed' : x.entry.engine === 'llm' && x.entry.role !== 'embed';
      if (!ok) throw uerr('Ce modèle ne convient pas à ce rôle.');
      patch[r] = id;
    }
    store.saveSettings({ roles: patch });
    // The engine of a changed role restarts at its next job.
    for (const r of Object.keys(patch)) if (engines[r].running) engines[r].stop();
    return store.settings().roles;
  }

  function saveSettings(s = {}) {
    const patch = {};
    if (s.idle) patch.idle = { llm: clampInt(s.idle.llm, 0, 7200, 300), stt: clampInt(s.idle.stt, 0, 3600, 120) };
    if (s.dictation) patch.dictation = { lang: /^(ui|auto|[a-z]{2})$/.test(s.dictation.lang) ? s.dictation.lang : 'ui' };
    if (s.jobs && typeof s.jobs === 'object') { patch.jobs = {}; for (const k of ['drafts', 'privacy', 'search', 'longOutput']) if (typeof s.jobs[k] === 'boolean') patch.jobs[k] = s.jobs[k]; }
    if (typeof s.mirror === 'string') {
      const m = s.mirror.trim();
      if (m && (!/^https:\/\/[\w.-]+(:\d+)?\/?$/.test(m))) throw uerr('Miroir : une adresse https://hôte seulement.');
      patch.mirror = m.replace(/\/+$/, '');
    }
    return store.saveSettings(patch);
  }

  // ---------- Hugging Face (advanced) ----------

  const hfOpts = () => ({ mirror: store.settings().mirror, ...(fetchFn ? { fetchFn } : {}) });
  async function hfSearch(q) { return hf.search(q, hfOpts()); }
  async function hfRepo(repo) {
    const [meta, files] = await Promise.all([hf.info(repo, hfOpts()), hf.tree(repo, hfOpts())]);
    const p = await profile();
    const list = hf.choices(files).map(c => ({ ...c, fit: fitOf({ engine: 'llm', role: 'chat', files: c.files, context: 32768 }, p).fit }));
    return { ...meta, choices: list };
  }
  /** Downloads a model found on Hugging Face. Needs `confirm`: it is not verified by the deck. */
  async function hfDownload(repo, quant, { confirm } = {}) {
    if (!confirm) throw uerr('Confirmation requise : ce modèle n\'est pas vérifié par Marcel Deck.');
    const meta = await hf.info(repo, hfOpts());
    if (meta.gated) throw uerr('Ce dépôt demande un compte Hugging Face.');
    const choice = hf.choices(await hf.tree(repo, hfOpts())).find(c => c.quant === quant);
    if (!choice) throw uerr('Version introuvable dans ce dépôt.');
    if (choice.files.some(f => !f.sha256)) throw uerr('Hugging Face ne donne pas l\'empreinte de ce fichier : téléchargement refusé.');
    const f = await hf.remoteFacts(repo, choice.files[0].path, hfOpts());
    const entry = hf.entryFrom(repo, choice, f, meta);
    return downloads.start(entry, { source: 'hf' });
  }

  const api = {
    state, download, downloadPack, remove, setRoles, saveSettings,
    pause: id => downloads.pause(id), resume: id => downloads.resume(id), cancel: id => downloads.cancel(id),
    hfSearch, hfRepo, hfDownload,
    ask, embed, transcribe, backgroundAllowed,
    /** Starts the engine of a role ahead of a job (dictation: the first words do not wait). */
    warm: role => ensure(role).then(() => true),
    has: async role => !!(await modelFor(role)) && !!bins[ENGINE_OF_ROLE[role]],
    /** Is a job of this kind on ('drafts', 'privacy', 'search'), with a model to do it? */
    jobOn: (job, kind = 'text') => store.settings().jobs?.[job] !== false && api.hasSync(kind),
    /**
     * A draft for the user (a report, a commit message) written by the local model when it is good enough (3 billion
     * parameters or more), else null: the caller then asks Claude. Never throws.
     */
    async draft(opts) {
      try {
        if (!api.jobOn('drafts')) return null;
        const m = await modelFor('chat');
        if (!m || m.role === 'small' || (m.params?.effective || m.params?.total || 0) < 3) return null;
        const r = await ask({ ...opts, role: 'chat' });
        return r.text.trim().length >= 8 ? r : null;
      } catch (e) { log.log?.(`[local] draft: ${e.message}`); return null; }
    },
    /** Quick check, without the machine profile: is a model of this kind installed, with its engine? 'text' = chat or small. */
    hasSync: kind => {
      const eng = kind === 'voice' ? 'stt' : 'llm';
      if (!bins[eng]) return false;
      return installedIds().some(id => { const e = store.get(id).entry; return kind === 'voice' ? e.engine === 'stt' : kind === 'embed' ? e.role === 'embed' : e.engine === 'llm' && e.role !== 'embed'; });
    },
    modelFor, engines, store, catalog,
    logs: role => engines[role]?.logs() || [],
    dictationStart: () => { dictating++; }, dictationEnd: () => { dictating = Math.max(0, dictating - 1); },
    async stopAll() { clearInterval(idleTimer); await Promise.all(Object.values(engines).map(e => e.stop())); },
  };
  return api;
}

const clampInt = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };

/** A WAV file (16 kHz, mono, 16 bits) around PCM samples. */
export function wavOf(pcm) {
  const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** Whisper's text without its markers: [BLANK_AUDIO], (music), [Musique]… */
export function cleanTranscript(t) {
  return String(t).replace(/\[[^\]]{1,40}\]|\((?:music|musique|applause|applaudissements|silence|rires?|laughs?)\)/gi, ' ').replace(/\s+/g, ' ').trim();
}
