// Where the secrets of the deck live: API keys, tokens, the secret of the second factor.
//
// They go to the keychain of the system when there is one, and stay out of settings.json:
//   macOS    the login keychain, through /usr/bin/security. The secret goes on its stdin (`security -i`), never in argv.
//   Windows  DPAPI (the key of the user account), through PowerShell. The secret goes on stdin; the ciphertext is a
//            file in DATA_DIR/secrets/<name>.dpapi, mode 600.
//   Linux    `secret-tool` (libsecret) when it is installed and a keyring answers. The secret goes on stdin.
//   Else     DATA_DIR/secrets.json, mode 600: the file the settings used before. `status().fallback` says it.
// A value is read once at start (init) and kept in memory: `peek` is synchronous, `get`, `set` and `del` are not.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const SERVICE = 'Marcel Deck';
const TIMEOUT = 10e3;
const enc = v => Buffer.from(String(v), 'utf8').toString('base64url');
const dec = v => Buffer.from(String(v).trim(), 'base64url').toString('utf8');
// A name is a path in a file name and a word in a command line: letters, digits and a few signs only.
const goodName = n => typeof n === 'string' && /^[\w:.@-]{1,120}$/.test(n);

/** Runs a program with `input` on its stdin. Resolves { code, out }; never rejects (a program that is missing gives code -1). */
export function run(cmd, args, input = '') {
  return new Promise(resolve => {
    let out = '', done = false;
    const end = r => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    let p;
    try { p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }); } catch { return resolve({ code: -1, out: '' }); }
    const timer = setTimeout(() => { try { p.kill(); } catch { /* gone */ } end({ code: -1, out: '' }); }, TIMEOUT);
    p.on('error', () => end({ code: -1, out: '' }));
    p.stdout.on('data', d => { out += d; });
    p.on('close', code => end({ code: code ?? -1, out }));
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}

// ---------- Backends: { name, get(n) -> string|null, set(n, v), del(n) }. They throw when the store does not work. ----------

/** macOS. `security -i` reads its commands from stdin, so the secret is not in the list of processes. */
export function macBackend({ service = SERVICE, exec = run } = {}) {
  return {
    name: 'keychain',
    async get(n) {
      const r = await exec('/usr/bin/security', ['find-generic-password', '-s', service, '-a', n, '-w']);
      if (r.code === 44) return null;   // not found
      if (r.code !== 0) throw new Error('keychain read failed');
      return dec(r.out);
    },
    async set(n, v) {
      // The value is base64url: no quote, no space, nothing the command line of `security` would read as syntax.
      const r = await exec('/usr/bin/security', ['-i'], `add-generic-password -U -s "${service}" -a "${n}" -w "${enc(v)}"\n`);
      if (r.code !== 0) throw new Error('keychain write failed');
    },
    async del(n) { await exec('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', n]); },
  };
}

const PS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];
const PS_PROTECT = "Add-Type -AssemblyName System.Security; $s=[Console]::In.ReadToEnd(); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($s),$null,'CurrentUser'))";
const PS_UNPROTECT = "Add-Type -AssemblyName System.Security; $s=[Console]::In.ReadToEnd().Trim(); [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($s),$null,'CurrentUser'))";

/** Windows. DPAPI ties the ciphertext to the user account of Windows. */
export function winBackend({ dir, exec = run } = {}) {
  const file = n => path.join(dir, 'secrets', `${n.replace(/[^\w.@-]/g, '_')}.dpapi`);
  return {
    name: 'dpapi',
    async get(n) {
      let cipher; try { cipher = fs.readFileSync(file(n), 'utf8'); } catch { return null; }
      const r = await exec('powershell.exe', [...PS, PS_UNPROTECT], cipher);
      if (r.code !== 0) throw new Error('DPAPI read failed');
      return r.out.replace(/\r?\n$/, '');
    },
    async set(n, v) {
      const r = await exec('powershell.exe', [...PS, PS_PROTECT], String(v));
      if (r.code !== 0 || !r.out.trim()) throw new Error('DPAPI write failed');
      fs.mkdirSync(path.join(dir, 'secrets'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file(n), r.out.trim(), { mode: 0o600 });
    },
    async del(n) { fs.rmSync(file(n), { force: true }); },
  };
}

/** Linux. `secret-tool` is the command of libsecret (GNOME Keyring, KWallet). */
export function linuxBackend({ service = SERVICE, exec = run } = {}) {
  const attrs = n => ['service', service, 'account', n];
  return {
    name: 'secret-tool',
    async get(n) {
      const r = await exec('secret-tool', ['lookup', ...attrs(n)]);
      if (r.code === -1) throw new Error('secret-tool is missing');
      return r.code === 0 && r.out ? r.out : null;
    },
    async set(n, v) {
      const r = await exec('secret-tool', ['store', `--label=${service}`, ...attrs(n)], String(v));
      if (r.code !== 0) throw new Error('secret-tool store failed');
    },
    async del(n) { await exec('secret-tool', ['clear', ...attrs(n)]); },
  };
}

/** The file of last resort: DATA_DIR/secrets.json, mode 600. */
export function fileBackend({ dir }) {
  const file = path.join(dir, 'secrets.json');
  const read = () => { try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };
  const write = v => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(v, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  return {
    name: 'file',
    async get(n) { const v = read()[n]; return typeof v === 'string' ? v : null; },
    async set(n, v) { write({ ...read(), [n]: String(v) }); },
    async del(n) { const all = read(); if (n in all) { delete all[n]; if (Object.keys(all).length) write(all); else fs.rmSync(file, { force: true }); } },
    has: n => typeof read()[n] === 'string',
  };
}

/** The backend of this system, or null when it has none (the file then holds everything). */
export function systemBackend({ dir, platform = process.platform, service = SERVICE } = {}) {
  if (platform === 'darwin') return macBackend({ service });
  if (platform === 'win32') return winBackend({ dir });
  if (platform === 'linux') return linuxBackend({ service });
  return null;
}

/**
 * `service`: the name in the keychain (another data folder, another name, so two folders never share a secret).
 * `primary`: a backend (tests inject a fake one), or null for the file only. The file backs it up: a write the system store
 * refuses goes to the file, and a read the system store does not know goes to the file too.
 */
export function createSecrets({ dir, service = SERVICE, primary = systemBackend({ dir, service }) } = {}) {
  const file = fileBackend({ dir });
  const cache = new Map();   // name -> string | null
  let broken = !primary;      // the system store failed: the file holds what could not be written

  const check = n => { if (!goodName(n)) throw new Error('Bad secret name'); };
  async function load(n) {
    let v = null;
    if (primary) { try { v = await primary.get(n); } catch { broken = true; } }
    if (v === null) v = await file.get(n);
    cache.set(n, v);
    return v;
  }
  const api = {
    /** Reads these names into memory, so that `peek` can answer. */
    async init(names = []) { await Promise.all(names.filter(goodName).map(load)); },
    /** The value in memory, or null. Synchronous: only what init, get or set touched. */
    peek: n => cache.get(n) ?? null,
    async get(n) { check(n); return cache.has(n) ? cache.get(n) : load(n); },
    /** Stores a value. The memory changes first, so a caller that does not wait still sees it. */
    async set(n, v) {
      check(n);
      v = String(v ?? '');
      if (!v) return this.del(n);
      cache.set(n, v);
      if (primary) {
        try { await primary.set(n, v); await file.del(n); return; }
        catch { broken = true; }
      }
      await file.set(n, v);
    },
    async del(n) {
      check(n);
      cache.set(n, null);
      if (primary) { try { await primary.del(n); } catch { broken = true; } }
      await file.del(n);
    },
    /** `fallback`: some secret sits in the file, not in the keychain. `store`: where new secrets go. */
    status: () => ({ store: primary && !broken ? primary.name : 'file', fallback: !primary || broken || [...cache].some(([n, v]) => v !== null && file.has(n)) }),
  };
  // A caller that cannot wait (lock.mjs is synchronous) calls `settled()` before it answers.
  const inflight = new Set();
  for (const k of ['set', 'del']) {
    const f = api[k];
    api[k] = (...a) => { const p = f.apply(api, a); inflight.add(p); p.then(() => inflight.delete(p), () => inflight.delete(p)); return p; };
  }
  api.settled = () => Promise.allSettled([...inflight]);
  return api;
}
