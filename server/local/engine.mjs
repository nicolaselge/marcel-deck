// One engine process (llama-server or whisper-server) for one role: started on demand, stopped when idle.
// It listens on a Unix socket in a private folder (macOS, Linux), or on 127.0.0.1 with a key (Windows).
// Its environment is clean: nothing of the user's environment can turn on a feature of the engine.

import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { uerr } from './errors.mjs';

const LOG_LINES = 200;
// The deck stops: its engines stop with it, even when it exits without its shutdown (an uncaught error).
const LIVE = new Map();   // process -> pid file
process.once('exit', () => { for (const [p, f] of LIVE) { try { p.kill('SIGKILL'); fs.rmSync(f, { force: true }); } catch { /* gone */ } } });
const KEEP_ENV = ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'ProgramData', 'XDG_RUNTIME_DIR', 'LD_LIBRARY_PATH', 'VK_ICD_FILENAMES', 'VK_DRIVER_FILES'];

/** The environment an engine gets: a few system variables, never LLAMA_*, GGML_* or WHISPER_* of the user. */
export function cleanEnv(src = process.env, extra = {}) {
  const env = {};
  for (const k of KEEP_ENV) if (src[k] !== undefined) env[k] = src[k];
  return { ...env, ...extra };
}

/** A free TCP port on 127.0.0.1. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/** A Unix socket path short enough for the system (104 bytes on macOS), in a folder only this user can open. */
export function socketPath(runDir, name) {
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(runDir, 0o700); } catch { /* no modes */ }
  let p = path.join(runDir, `${name}.sock`);
  if (Buffer.byteLength(p) > 100) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdeck-'));
    fs.chmodSync(dir, 0o700);
    p = path.join(dir, `${name}.sock`);
  }
  try { fs.rmSync(p, { force: true }); } catch { /* none */ }
  return p;
}

/** True when a process runs the program `bin` (its command name is the program's file name). */
function isEngine(pid, bin) {
  try { process.kill(pid, 0); } catch { return false; }
  if (process.platform === 'win32') return true;
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8', timeout: 2000 }).trim();
    return !!out && path.basename(out) === path.basename(bin);
  } catch { return false; }
}

/**
 * Creates an engine. `kind`: 'llm' or 'stt'. `bin`: the program. `runDir`: folder for the socket.
 * `priority`: 0 (normal) or 10 (background, lower).
 */
export function createEngine({ name, kind, bin, runDir, priority = 0, onState = () => {}, platform = process.platform, spawnFn = spawn }) {
  let proc = null, conn = null, model = null, key = null, ready = null, stopping = null;
  let lastUse = 0, active = 0, startedAt = 0, info = {};
  const logs = [];
  const waiting = [];
  let parallel = 1;

  // An engine left by a deck that crashed (its pid file is still there) is stopped: it would hold memory for nothing.
  const pidFile = path.join(runDir, `${name}.pid`);
  try {
    const old = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    if (old.pid && old.bin === bin && isEngine(old.pid, bin)) { try { process.kill(old.pid, 'SIGKILL'); } catch { /* gone */ } }
    fs.rmSync(pidFile, { force: true });
  } catch { /* none */ }

  const pushLog = chunk => {
    for (const line of String(chunk).split('\n')) {
      if (!line.trim()) continue;
      logs.push(line.slice(0, 400));
      if (logs.length > LOG_LINES) logs.shift();
    }
  };
  const state = () => ({ name, kind, model: model?.id || null, running: !!proc, ready: !!proc && !ready?.pending, active, waiting: waiting.length, startedAt, lastUse, pid: proc?.pid || null, ...info });
  const changed = () => onState(state());

  /** One HTTP request to the engine. */
  function request(method, url, body, { timeout = 120000, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (!conn) return reject(new Error('Moteur arrêté.'));
      const data = body === undefined ? null : Buffer.isBuffer(body.buffer) ? body.buffer : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      const headers = { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(data ? { 'Content-Length': data.length } : {}),
        ...(body?.contentType ? { 'Content-Type': body.contentType } : data ? { 'Content-Type': 'application/json' } : {}) };
      const req = http.request({ ...(conn.socket ? { socketPath: conn.socket } : { host: '127.0.0.1', port: conn.port }), method, path: (conn.prefix || '') + url, headers, timeout }, res => {
        const chunks = [];
        let size = 0;
        res.on('data', c => { size += c.length; if (size > 32 << 20) { req.destroy(new Error('Réponse trop longue.')); return; } chunks.push(c); });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
          resolve({ status: res.statusCode, text, json });
        });
      });
      req.on('timeout', () => req.destroy(new Error('Le moteur ne répond pas.')));
      req.on('error', reject);
      signal?.addEventListener('abort', () => req.destroy(new Error('Annulé.')), { once: true });
      if (data) req.write(data);
      req.end();
    });
  }

  async function waitReady(timeoutMs) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (!proc) throw uerr('Le moteur local n\'a pas pu démarrer. Son journal est dans les réglages, Modèles locaux.', {}, 'START');
      try {
        const r = await request('GET', kind === 'stt' ? '/' : '/health', undefined, { timeout: 2000 });
        if (r.status === 200) return;
      } catch { /* not listening yet */ }
      await new Promise(res => setTimeout(res, 250));
    }
    throw uerr('Le moteur local n\'a pas démarré à temps. Son journal est dans les réglages, Modèles locaux.', {}, 'START');
  }

  /** Starts the engine with a model and its options (array). Waits until it answers. */
  async function start(m, args, { parallel: par = 1, timeoutMs = 180000 } = {}) {
    if (stopping) await stopping;
    if (proc && model?.id === m.id) return ready;
    if (proc) await stop();
    if (!bin || !fs.existsSync(bin)) throw uerr('Le moteur local est absent de cette installation.', {}, 'NO_ENGINE');
    model = m; parallel = par; key = kind === 'llm' ? crypto.randomBytes(32).toString('hex') : null; info = {};
    const extra = [];
    if (platform === 'win32') {
      conn = { port: await freePort() };
      extra.push('--host', '127.0.0.1', '--port', String(conn.port));
      // whisper-server has no key: a random path prefix stands for one on Windows.
      if (kind === 'stt') { conn.prefix = '/' + crypto.randomBytes(16).toString('hex'); extra.push('--request-path', conn.prefix); }
    } else {
      conn = { socket: socketPath(runDir, name) };
      extra.push('--host', conn.socket);
    }
    const env = cleanEnv(process.env, key ? { LLAMA_API_KEY: key } : {});
    const p = spawnFn(bin, [...args, ...extra], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    proc = p; startedAt = Date.now(); lastUse = Date.now(); logs.length = 0;
    p.stdout?.on('data', pushLog);
    p.stderr?.on('data', pushLog);
    p.on('exit', (code, sig) => {
      if (proc === p) {
        pushLog(`[exit ${code ?? sig}]`);
        LIVE.delete(p);
        try { fs.rmSync(pidFile, { force: true }); } catch { /* gone */ }
        proc = null; conn = null; model = null; key = null;
        for (const w of waiting.splice(0)) w.reject(new Error('Le moteur s\'est arrêté.'));
        changed();
      }
    });
    p.on('error', e => pushLog(`[error] ${e.message}`));
    if (priority && p.pid) { try { os.setPriority(p.pid, priority); } catch { /* not allowed */ } }
    try { fs.mkdirSync(runDir, { recursive: true, mode: 0o700 }); fs.writeFileSync(pidFile, JSON.stringify({ pid: p.pid, bin }), { mode: 0o600 }); } catch { /* no pid file */ }
    LIVE.set(p, pidFile);
    const r = waitReady(timeoutMs);
    ready = r.then(() => { ready.pending = false; info.loadMs = Date.now() - startedAt; changed(); }, async e => { await stop(); throw e; });
    ready.pending = true;
    changed();
    return ready;
  }

  /** Stops the engine: SIGTERM, then SIGKILL after 5 seconds. */
  function stop() {
    if (!proc) return Promise.resolve();
    if (stopping) return stopping;
    const p = proc, sock = conn?.socket;
    stopping = new Promise(resolve => {
      const done = () => { clearTimeout(t); try { if (sock) fs.rmSync(sock, { force: true }); } catch { /* gone */ } stopping = null; resolve(); };
      p.once('exit', done);
      try { p.kill('SIGTERM'); } catch { done(); }
      const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } }, 5000);
    });
    return stopping;
  }

  /**
   * Runs one job against the running engine, inside the queue: `parallel` at a time, 8 waiting at most.
   * `fn(request)` does the HTTP calls.
   */
  async function use(fn, { maxWaiting = 8 } = {}) {
    if (!proc) throw new Error('Moteur arrêté.');
    await ready;
    if (active >= parallel) {
      if (waiting.length >= maxWaiting) { throw uerr('Le modèle local est occupé : réessayez dans un instant.', {}, 'BUSY'); }
      await new Promise((resolve, reject) => waiting.push({ resolve, reject }));
    }
    active++; lastUse = Date.now(); changed();
    try { return await fn(request); }
    finally {
      active--; lastUse = Date.now();
      waiting.shift()?.resolve();
      changed();
    }
  }

  return {
    name, kind, start, stop, use, state, logs: () => logs.slice(),
    get model() { return model; }, get running() { return !!proc; },
    idleFor: () => (proc && !active && !waiting.length ? Date.now() - lastUse : 0),
    busy: () => active > 0 || waiting.length > 0,
  };
}
