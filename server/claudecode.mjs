// Marcel Deck — the Claude Code that the sessions run.
// The SDK ships a Claude Code binary of its own, and that binary gives the list of the models (with their versions):
// a new model shows up only with a newer Claude Code. At launch, and once a day, the deck asks npm for the newest
// release of the same SDK line; when its Claude Code is newer, the deck downloads the binary of this machine into the
// data folder (never into the application, which is signed), checks it, and the sessions use it from then on.
// Without network, or when anything fails, the sessions keep the Claude Code of the SDK.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const REGISTRY = 'https://registry.npmjs.org';
const SDK = '@anthropic-ai/claude-agent-sdk';

/** The package of the binary for this machine, as the SDK picks it (musl on a Linux without glibc). */
export function platformPackage(platform = process.platform, arch = process.arch) {
  if (platform === 'linux') {
    const report = typeof process.report?.getReport === 'function' ? process.report.getReport() : null;
    const musl = report != null && report.header?.glibcVersionRuntime === undefined;
    return `${SDK}-linux-${arch}${musl ? '-musl' : ''}`;
  }
  return `${SDK}-${platform}-${arch}`;
}
const binName = () => (process.platform === 'win32' ? 'claude.exe' : 'claude');

/** "2.1.357" > "2.1.337". */
export function newer(a, b) {
  const pa = String(a || '').split('.').map(n => parseInt(n, 10) || 0), pb = String(b || '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}
/** Same line of the SDK ("0.3.x"): the binary speaks the protocol of the SDK the deck ships. */
export const sameLine = (a, b) => String(a).split('.').slice(0, 2).join('.') === String(b).split('.').slice(0, 2).join('.');

/** The SDK the deck ships, and its Claude Code: { sdk, cc }. */
export function bundled() {
  // The SDK exports no package.json: from its entry point, up to its folder.
  try {
    let dir = path.dirname(fileURLToPath(import.meta.resolve(SDK)));
    for (let i = 0; i < 4; i++, dir = path.dirname(dir)) {
      const f = path.join(dir, 'package.json');
      if (!fs.existsSync(f)) continue;
      const pkg = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (pkg.name === SDK) return { sdk: pkg.version, cc: pkg.claudeCodeVersion || '' };
    }
  } catch {}
  return { sdk: '', cc: '' };
}

const root = dataDir => path.join(dataDir, 'claude-code');
const currentFile = dataDir => path.join(root(dataDir), 'current.json');

/** The downloaded Claude Code, when it is newer than the SDK's and still there: { sdk, cc, exe } or null. */
export function current(dataDir) {
  try {
    const c = JSON.parse(fs.readFileSync(currentFile(dataDir), 'utf8'));
    const b = bundled();
    if (!c?.exe || !fs.existsSync(c.exe) || !sameLine(c.sdk, b.sdk) || !newer(c.cc, b.cc)) return null;
    return c;
  } catch { return null; }
}
/** For the SDK's `pathToClaudeCodeExecutable`: the downloaded binary, or undefined (the SDK's own). */
export const executable = dataDir => current(dataDir)?.exe;
/** The version of Claude Code the sessions run. */
export const runningVersion = dataDir => current(dataDir)?.cc || bundled().cc;

async function getJson(url, fetchImpl, ms = 15000) {
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(ms), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`npm ${r.status}`);
  return r.json();
}

const run = (cmd, args, ms) => new Promise((resolve, reject) =>
  execFile(cmd, args, { timeout: ms, windowsHide: true, maxBuffer: 1 << 20 }, (e, out) => (e ? reject(e) : resolve(String(out)))));

let busy = null;
/**
 * Looks for a newer Claude Code and installs it. Returns { updated, cc, sdk } or { updated: false, reason }.
 * One check at a time. `fetchImpl` and `extract` are for the tests.
 */
export function checkUpdate(dataDir, { fetchImpl = fetch, extract = extractTgz, verify = verifyBinary } = {}) {
  busy ||= (async () => {
    const b = bundled();
    if (!b.sdk) return { updated: false, reason: 'no-sdk' };
    const latest = await getJson(`${REGISTRY}/${SDK.replace('/', '%2F')}/latest`, fetchImpl);
    const have = runningVersion(dataDir);
    if (!latest?.claudeCodeVersion || !newer(latest.claudeCodeVersion, have)) return { updated: false, reason: 'up-to-date', cc: have };
    if (!sameLine(latest.version, b.sdk)) return { updated: false, reason: 'new-line', cc: have };
    const pkg = platformPackage();
    const meta = await getJson(`${REGISTRY}/${pkg.replace('/', '%2F')}/${latest.version}`, fetchImpl);
    const { tarball, integrity } = meta?.dist || {};
    if (!tarball || !/^sha512-/.test(integrity || '')) throw new Error('npm: no tarball');
    const dir = path.join(root(dataDir), latest.version);
    const tmp = dir + '.part';
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    try {
      // The archive, checked against the integrity npm gives (sha512), before anything of it runs.
      const file = path.join(tmp, 'pkg.tgz');
      const r = await fetchImpl(tarball, { signal: AbortSignal.timeout(15 * 60e3) });
      if (!r.ok || !r.body) throw new Error(`npm ${r.status}`);
      const hash = crypto.createHash('sha512');
      await pipeline(Readable.fromWeb(r.body), async function* (src) { for await (const chunk of src) { hash.update(chunk); yield chunk; } }, fs.createWriteStream(file));
      if (`sha512-${hash.digest('base64')}` !== integrity) throw new Error('npm: integrity');
      await extract(file, tmp);
      fs.rmSync(file, { force: true });
      const exe = path.join(tmp, 'package', binName());
      if (!fs.existsSync(exe)) throw new Error('npm: no binary');
      if (process.platform !== 'win32') fs.chmodSync(exe, 0o755);
      await verify(exe, latest.claudeCodeVersion);
      fs.rmSync(dir, { recursive: true, force: true });
      fs.renameSync(tmp, dir);
    } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
    const exe = path.join(dir, 'package', binName());
    fs.writeFileSync(currentFile(dataDir), JSON.stringify({ sdk: latest.version, cc: latest.claudeCodeVersion, exe, at: Date.now() }, null, 1), { mode: 0o600 });
    // Older downloads go (a session started a moment ago keeps its process: the file is unlinked, not in use by name).
    for (const name of fs.readdirSync(root(dataDir))) {
      if (name !== latest.version && name !== 'current.json') { try { fs.rmSync(path.join(root(dataDir), name), { recursive: true, force: true }); } catch {} }
    }
    return { updated: true, cc: latest.claudeCodeVersion, sdk: latest.version, previous: have };
  })().finally(() => { busy = null; });
  return busy;
}

/** The archive opens with the system's tar (macOS, Linux, Windows 10 and later). */
async function extractTgz(file, dir) { await run('tar', ['-xzf', file, '-C', dir], 10 * 60e3); }

/** The binary answers with its version before the sessions use it. */
async function verifyBinary(exe, version) {
  const out = await run(exe, ['--version'], 60e3);
  if (!out.includes(version)) throw new Error(`claude --version: ${out.trim().slice(0, 80)}`);
}
