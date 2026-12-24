#!/usr/bin/env node
// Prepares what the desktop bundle embeds, for one target:
//   src-tauri/binaries/marcel-deck-node-<triple>[.exe]   the official Node.js binary (checked against SHASUMS256.txt)
//   src-tauri/binaries/marcel-deck-llm-<triple>[.exe], marcel-deck-stt-<triple>[.exe]   local model engines built from source (engines.mjs)
//   src-tauri/resources/server/              server/ with its production dependencies for the target
//   src-tauri/resources/server/vision/deck-vision   macOS only: the image helper compiled from vision/DeckVision.swift
//   src-tauri/resources/web/                 web/ without web/dev/
// Usage: node scripts/prepare.mjs [--target <rust triple>] [--if-missing] [--force]
// Idempotent: a stamp file records what was prepared; nothing is redone when the inputs did not change.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareEngines } from './engines.mjs';

// Node.js 22 LTS. Change this one line to update the bundled Node (or set MARCEL_NODE_VERSION).
const NODE_VERSION = process.env.MARCEL_NODE_VERSION || 'v22.23.5';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, '..');
const repo = path.resolve(desktop, '..');
const tauriDir = path.join(desktop, 'src-tauri');
const cacheDir = path.join(desktop, '.cache');
const binDir = path.join(tauriDir, 'binaries');
const resDir = path.join(tauriDir, 'resources');
const stampFile = path.join(resDir, '.prepared.json');

// Rust target triple -> Node.js download name and npm platform flags.
const TARGETS = {
  'aarch64-apple-darwin':      { node: 'darwin-arm64', os: 'darwin', cpu: 'arm64' },
  'x86_64-apple-darwin':       { node: 'darwin-x64',   os: 'darwin', cpu: 'x64' },
  // One app for Apple Silicon and Intel Macs: every program holds both (lipo), node_modules the packages of both.
  'universal-apple-darwin':    { node: 'darwin-arm64', os: 'darwin', cpu: 'arm64', universal: ['darwin-arm64', 'darwin-x64'] },
  'x86_64-pc-windows-msvc':    { node: 'win-x64',      os: 'win32',  cpu: 'x64', exe: true },
  'aarch64-pc-windows-msvc':   { node: 'win-arm64',    os: 'win32',  cpu: 'arm64', exe: true },
  'x86_64-unknown-linux-gnu':  { node: 'linux-x64',    os: 'linux',  cpu: 'x64', libc: 'glibc' },
  'aarch64-unknown-linux-gnu': { node: 'linux-arm64',  os: 'linux',  cpu: 'arm64', libc: 'glibc' },
};

const args = process.argv.slice(2);
const flag = name => args.includes(name);
const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

// `npm install` runs the "prepare" script by itself: do not download half a gigabyte there.
if (process.env.npm_lifecycle_event === 'prepare' && ['install', 'ci', 'add', 'update'].includes(process.env.npm_command)) {
  console.log('prepare: skipped during npm install. Run "npm run prepare" (or "npm run build") when you need the bundle content.');
  process.exit(0);
}

function hostTriple() {
  const r = spawnSync('rustc', ['-vV'], { encoding: 'utf8' });
  const m = /^host:\s*(\S+)/m.exec(r.stdout || '');
  if (m) return m[1];
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  return process.platform === 'darwin' ? `${arch}-apple-darwin` : process.platform === 'win32' ? `${arch}-pc-windows-msvc` : `${arch}-unknown-linux-gnu`;
}

const triple = option('--target') || process.env.TAURI_ENV_TARGET_TRIPLE || hostTriple();
const target = TARGETS[triple];
if (!target) { console.error(`prepare: unknown target "${triple}". Known: ${Object.keys(TARGETS).join(', ')}`); process.exit(1); }

const log = msg => console.log(`prepare [${triple}]: ${msg}`);
function run(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { stdio: 'inherit', shell: process.platform === 'win32', ...opts });
  if (r.status !== 0) { console.error(`prepare: "${cmd} ${cmdArgs.join(' ')}" failed (${r.status ?? r.error?.message})`); process.exit(1); }
}
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
async function download(url, dest) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest + '.part', Buffer.from(await res.arrayBuffer()));
  fs.renameSync(dest + '.part', dest);
}

// ---------- Inputs: what the stamp compares ----------

// web/dev is the interface audit, for development only: the app does not load it.
const WEB_SKIP = new Set(['dev']);
const SERVER_SKIP = new Set(['node_modules', 'test']);
function listFiles(dir, skip, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.DS_Store' || (dir === base && skip.has(e.name))) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(p, skip, base, out); else out.push(p);
  }
  return out;
}
function digest(files, base) {
  const h = crypto.createHash('sha256');
  for (const f of files.sort()) { h.update(path.relative(base, f)); h.update(fs.readFileSync(f)); }
  return h.digest('hex');
}
const serverSrc = path.join(repo, 'server'), webSrc = path.join(repo, 'web');
const want = {
  triple, node: NODE_VERSION,
  deps: sha256(path.join(serverSrc, 'package-lock.json')),
  server: digest(listFiles(serverSrc, SERVER_SKIP), serverSrc),
  web: digest(listFiles(webSrc, WEB_SKIP), webSrc),
  vision: target.os === 'darwin' ? sha256(path.join(desktop, 'vision', 'DeckVision.swift')) : null,
};
let have = {};
try { have = JSON.parse(fs.readFileSync(stampFile, 'utf8')); } catch { /* first run */ }
if (flag('--force')) have = {};
// Not plain "node": a Linux package installs this program in /usr/bin, next to the system's own node.
const NODE_NAME = 'marcel-deck-node';
const nodeBin = path.join(binDir, `${NODE_NAME}-${triple}${target.exe ? '.exe' : ''}`);

// The engines are optional when MARCEL_ENGINES_OPTIONAL=1 (no cmake): then their absence does not count.
const engineBins = ['marcel-deck-llm', 'marcel-deck-stt'].map(n => path.join(binDir, `${n}-${triple}${target.exe ? '.exe' : ''}`));
const enginesPresent = process.env.MARCEL_ENGINES_OPTIONAL === '1' || engineBins.every(f => fs.existsSync(f));

if (flag('--if-missing') && have.triple === triple && fs.existsSync(nodeBin) && enginesPresent) {
  log('already prepared (use "npm run prepare" to refresh).');
  process.exit(0);
}

// ---------- 1. Node.js binary ----------

async function prepareNode() {
  if (have.triple === triple && have.node === NODE_VERSION && fs.existsSync(nodeBin)) return log(`Node.js ${NODE_VERSION}: up to date`);
  const parts = [];
  for (const node of target.universal || [target.node]) parts.push(await nodeArchive(node));
  fs.mkdirSync(binDir, { recursive: true });
  // One Node binary at a time: remove the ones of other targets (each is 100 MB or more).
  for (const f of fs.readdirSync(binDir)) if (f.startsWith(NODE_NAME + '-')) fs.rmSync(path.join(binDir, f), { force: true });
  if (target.exe) fs.copyFileSync(parts[0], nodeBin);
  else {
    const tmp = path.join(cacheDir, 'extract-' + process.pid);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    const bins = (target.universal || [target.node]).map((node, i) => {
      const inner = `node-${NODE_VERSION}-${node}/bin/node`;
      run('tar', ['-xzf', parts[i], '-C', tmp, inner], { shell: false });
      return path.join(tmp, inner);
    });
    if (bins.length > 1) run('lipo', ['-create', '-output', nodeBin, ...bins], { shell: false });
    else fs.copyFileSync(bins[0], nodeBin);
    fs.chmodSync(nodeBin, 0o755);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  log(`Node.js ${NODE_VERSION} → ${path.relative(desktop, nodeBin)} (${(fs.statSync(nodeBin).size / 1e6).toFixed(0)} MB)`);
}

/** Downloads the Node.js archive (or node.exe) of one platform into the cache, checked against SHASUMS256.txt. */
async function nodeArchive(node) {
  const base = `https://nodejs.org/dist/${NODE_VERSION}`;
  // Windows: the bare node.exe is published. Others: the binary is inside the archive.
  const name = target.exe ? `${node}/node.exe` : `node-${NODE_VERSION}-${node}.tar.gz`;
  const cached = path.join(cacheDir, 'node', NODE_VERSION, name.replace('/', '-'));
  const sumsFile = path.join(cacheDir, 'node', NODE_VERSION, 'SHASUMS256.txt');
  if (!fs.existsSync(sumsFile)) await download(`${base}/SHASUMS256.txt`, sumsFile);
  const line = fs.readFileSync(sumsFile, 'utf8').split('\n').find(l => l.trim().endsWith('  ' + name));
  if (!line) throw new Error(`No checksum for ${name} in SHASUMS256.txt`);
  const expected = line.trim().split(/\s+/)[0];
  if (!fs.existsSync(cached) || sha256(cached) !== expected) {
    log(`downloading ${base}/${name}`);
    await download(`${base}/${name}`, cached);
  }
  const actual = sha256(cached);
  if (actual !== expected) { fs.rmSync(cached, { force: true }); throw new Error(`Checksum mismatch for ${name}: expected ${expected}, got ${actual}`); }
  log(`${name}: checksum ok (${expected.slice(0, 16)}…)`);
  return cached;
}

// ---------- 2. server/ with the dependencies of the target ----------

function copyTree(src, dest, skip) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(src, dest, { recursive: true, filter: s => {
    const rel = path.relative(src, s);
    return path.basename(s) !== '.DS_Store' && !(rel && skip.has(rel.split(path.sep)[0]));
  } });
}
function prepareServer() {
  const dest = path.join(resDir, 'server');
  const depsOk = have.triple === triple && have.deps === want.deps && fs.existsSync(path.join(dest, 'node_modules'));
  if (depsOk && have.server === want.server) return log('server: up to date');
  // Keep node_modules when only the sources changed: npm ci is the slow part.
  const keep = depsOk ? path.join(resDir, '.node_modules.keep') : null;
  if (keep) { fs.rmSync(keep, { recursive: true, force: true }); fs.renameSync(path.join(dest, 'node_modules'), keep); }
  copyTree(serverSrc, dest, SERVER_SKIP);
  if (keep) { fs.renameSync(keep, path.join(dest, 'node_modules')); return log('server: sources copied (dependencies unchanged)'); }
  log(`server: npm ci for ${target.os}/${target.cpu} (this installs the Claude Code binary of the target, about 400 MB)`);
  // --os/--cpu/--libc choose the optional packages of the target (Claude Code binary, native modules with prebuilt binaries).
  // A module that compiles at install time cannot be prepared for another system this way.
  const npmArgs = ['ci', '--omit=dev', '--no-audit', '--no-fund', `--os=${target.os}`, `--cpu=${target.cpu}`];
  if (target.libc) npmArgs.push(`--libc=${target.libc}`);
  run('npm', npmArgs, { cwd: dest });
  if (target.universal) addIntelPackages(dest);
  // Command links are not used at run time, and symbolic links do not belong in a bundle.
  fs.rmSync(path.join(dest, 'node_modules', '.bin'), { recursive: true, force: true });
}

// The universal Mac app: npm ci installed the Apple Silicon packages. A second install for Intel, in a folder
// aside, brings the packages of that processor (the Claude Code binary, the terminal module): they are copied in.
// Each one is chosen at run time by process.arch, so both can sit side by side.
function addIntelPackages(dest) {
  const aside = path.join(resDir, '.server-x64');
  fs.rmSync(aside, { recursive: true, force: true });
  fs.mkdirSync(aside, { recursive: true });
  for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(dest, f), path.join(aside, f));
  log('server: npm ci for darwin/x64 (the Intel packages of the universal app)');
  run('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts', '--os=darwin', '--cpu=x64'], { cwd: aside });
  const names = dir => fs.readdirSync(dir).flatMap(n => n.startsWith('@') ? fs.readdirSync(path.join(dir, n)).map(m => `${n}/${m}`) : n.startsWith('.') ? [] : [n]);
  const mine = new Set(names(path.join(dest, 'node_modules')));
  let added = 0;
  for (const n of names(path.join(aside, 'node_modules'))) {
    if (mine.has(n)) continue;
    fs.cpSync(path.join(aside, 'node_modules', n), path.join(dest, 'node_modules', n), { recursive: true });
    log(`server: + ${n}`);
    added++;
  }
  if (!added) throw new Error('the Intel install added no package: the universal app would not run on an Intel Mac');
  fs.rmSync(aside, { recursive: true, force: true });
}

// ---------- 3. Image helper (macOS) ----------
// Compiled for the target architecture into the server folder, where server/vision/vision.mjs looks for it.
// The signing step of the workflow signs every Mach-O file of resources/server, so this one is covered.
function prepareVision() {
  if (target.os !== 'darwin') return;
  if (process.platform !== 'darwin') return log('vision: skipped (it needs a Mac to build)');
  const dest = path.join(resDir, 'server', 'vision', 'deck-vision');
  if (have.triple === triple && have.vision === want.vision && fs.existsSync(dest)) return log('vision: up to date');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const arches = target.universal ? ['arm64', 'x86_64'] : [target.cpu === 'arm64' ? 'arm64' : 'x86_64'];
  const outs = arches.map(arch => arches.length > 1 ? `${dest}-${arch}` : dest);
  arches.forEach((arch, i) => run('swiftc', ['-O', '-target', `${arch}-apple-macos13.0`, path.join(desktop, 'vision', 'DeckVision.swift'), '-o', outs[i]], { shell: false }));
  if (arches.length > 1) {
    run('lipo', ['-create', '-output', dest, ...outs], { shell: false });
    for (const f of outs) fs.rmSync(f, { force: true });
  }
  log(`vision: compiled for ${arches.join(' + ')}`);
}

function prepareWeb() {
  const dest = path.join(resDir, 'web');
  if (have.web === want.web && fs.existsSync(dest)) return log('web: up to date');
  copyTree(webSrc, dest, WEB_SKIP);
  log('web: copied');
}

// `tauri build --target universal-apple-darwin` compiles each processor on its own first, and each of those
// builds checks that its programs exist under its own name. They are the universal ones: hard links, no copy.
// Only the -universal-apple-darwin files go into the app.
function linkUniversal() {
  for (const name of [NODE_NAME, 'marcel-deck-llm', 'marcel-deck-stt']) {
    const universal = path.join(binDir, `${name}-universal-apple-darwin`);
    if (!fs.existsSync(universal)) continue;   // the engines are optional with MARCEL_ENGINES_OPTIONAL=1
    for (const arch of ['aarch64', 'x86_64']) {
      const link = path.join(binDir, `${name}-${arch}-apple-darwin`);
      fs.rmSync(link, { force: true });
      fs.linkSync(universal, link);
    }
  }
  log('programs linked under the names of both processors (for the two compilations of tauri build)');
}

try {
  fs.mkdirSync(resDir, { recursive: true });
  fs.rmSync(stampFile, { force: true });   // no stamp while the work is in progress
  await prepareNode();
  prepareServer();
  prepareVision();
  prepareWeb();
  // Local model engines: llama.cpp and whisper.cpp built from source (cached, stamped; see engines.mjs).
  prepareEngines({ triple, force: flag('--force'), log });
  if (target.universal) linkUniversal();
  fs.writeFileSync(stampFile, JSON.stringify(want, null, 2));
  log('done');
} catch (e) {
  console.error(`prepare: ${e.message}`);
  process.exit(1);
}
