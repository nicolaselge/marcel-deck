#!/usr/bin/env node
// Builds the two local model engines of the bundle, for one target, from source at a pinned commit:
//   src-tauri/binaries/marcel-deck-llm-<triple>[.exe]   llama.cpp `llama-server`  (text models)
//   src-tauri/binaries/marcel-deck-stt-<triple>[.exe]   whisper.cpp `whisper-server` (dictation)
// Usage: node scripts/engines.mjs [--target <rust triple>] [--force]
// Environment:
//   MARCEL_ENGINES_GPU=cpu       build without GPU support (no Vulkan SDK needed; on macOS: no Metal)
//   MARCEL_ENGINES_OPTIONAL=1    when cmake or git is missing, warn and exit 0 instead of failing
// Each program is one static file that depends only on the system (Metal on macOS, Vulkan on Windows and Linux).
// Idempotent: a stamp records tag, commit, triple and flags; nothing is rebuilt when they did not change.
// prepare.mjs imports prepareEngines() from here.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, '..');
const binDir = path.join(desktop, 'src-tauri', 'binaries');
const cacheDir = path.join(desktop, '.cache', 'engines');

// The commit is checked after the clone: a moved tag cannot change what is shipped.
// To update an engine, change tag and commit together.
export const ENGINES = [
  {
    name: 'marcel-deck-llm', project: 'llama.cpp', repo: 'https://github.com/ggml-org/llama.cpp.git',
    tag: 'v1.2.0', commit: '7b923e60af99239b876f33c192b736623ab573cf',
    target: 'llama-server',
    flags: [
      '-DLLAMA_OPENSSL=OFF', '-DLLAMA_BUILD_TESTS=OFF', '-DLLAMA_BUILD_EXAMPLES=OFF',
      '-DLLAMA_BUILD_TOOLS=ON', '-DLLAMA_BUILD_SERVER=ON', '-DLLAMA_BUILD_UI=OFF',
    ],
  },
  {
    name: 'marcel-deck-stt', project: 'whisper.cpp', repo: 'https://github.com/ggml-org/whisper.cpp.git',
    tag: 'v1.9.6', commit: '96ec4d9823e9d0211944172da35f9f29134af990',
    target: 'whisper-server',
    flags: [
      '-DWHISPER_BUILD_TESTS=OFF', '-DWHISPER_BUILD_EXAMPLES=ON', '-DWHISPER_BUILD_SERVER=ON',
      '-DWHISPER_SDL2=OFF', '-DWHISPER_CURL=OFF',
    ],
  },
];

function hostTriple() {
  const r = spawnSync('rustc', ['-vV'], { encoding: 'utf8' });
  const m = /^host:\s*(\S+)/m.exec(r.stdout || '');
  if (m) return m[1];
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  return process.platform === 'darwin' ? `${arch}-apple-darwin` : process.platform === 'win32' ? `${arch}-pc-windows-msvc` : `${arch}-unknown-linux-gnu`;
}

const jobs = os.availableParallelism ? os.availableParallelism() : os.cpus().length;
const has = (cmd, args = ['--version']) => spawnSync(cmd, args, { stdio: 'ignore', shell: process.platform === 'win32' }).status === 0;

// Flags shared by the two engines, for one target. GGML_NATIVE=OFF everywhere: the program must run on other machines than the build one.
function platformFlags(triple, cpuOnly) {
  const flags = ['-DCMAKE_BUILD_TYPE=Release', '-DBUILD_SHARED_LIBS=OFF', '-DGGML_NATIVE=OFF'];
  if (triple.endsWith('-apple-darwin')) {
    flags.push(`-DCMAKE_OSX_ARCHITECTURES=${triple.startsWith('aarch64') ? 'arm64' : 'x86_64'}`, '-DCMAKE_OSX_DEPLOYMENT_TARGET=13.0');
    // Metal also works on Intel Macs that have a GPU; the Metal library is embedded in the program.
    flags.push(cpuOnly ? '-DGGML_METAL=OFF' : '-DGGML_METAL=ON', '-DGGML_METAL_EMBED_LIBRARY=ON');
  } else {
    flags.push(cpuOnly ? '-DGGML_VULKAN=OFF' : '-DGGML_VULKAN=ON');
  }
  return flags;
}

/**
 * Builds both engines for `triple` and copies them to src-tauri/binaries.
 * Returns true when the programs are in place, false when skipped (MARCEL_ENGINES_OPTIONAL=1 and no cmake).
 * Throws on any other problem.
 */
export function prepareEngines({ triple = hostTriple(), force = false, log = m => console.log(`engines [${triple}]: ${m}`) } = {}) {
  const isMac = triple.endsWith('-apple-darwin'), isWin = triple.includes('-windows-');
  if (!isMac && !isWin && !triple.includes('-linux-')) throw new Error(`unknown target "${triple}"`);
  const ext = isWin ? '.exe' : '';
  const cpuOnly = (process.env.MARCEL_ENGINES_GPU || '').toLowerCase() === 'cpu';
  const optional = process.env.MARCEL_ENGINES_OPTIONAL === '1';
  const outputs = ENGINES.map(e => path.join(binDir, `${e.name}-${triple}${ext}`));
  // The universal Mac app: each engine is built for both processors, then the two programs become one (lipo).
  const arches = triple === 'universal-apple-darwin' ? ['aarch64-apple-darwin', 'x86_64-apple-darwin'] : [triple];
  const want = ENGINES.map(e => ({ name: e.name, tag: e.tag, commit: e.commit, triple, flags: arches.map(a => [...platformFlags(a, cpuOnly), ...e.flags]) }));
  const stampFile = path.join(cacheDir, `stamp-${triple}.json`);

  let have = null;
  try { have = JSON.parse(fs.readFileSync(stampFile, 'utf8')); } catch { /* first run */ }
  if (!force && have && JSON.stringify(have) === JSON.stringify(want) && outputs.every(f => fs.existsSync(f))) {
    log('up to date');
    return true;
  }

  for (const tool of ['git', 'cmake']) {
    if (has(tool)) continue;
    const msg = `${tool} is not installed. It is needed to build the local model engines (set MARCEL_ENGINES_OPTIONAL=1 to build the app without them).`;
    if (optional) { console.warn(`engines [${triple}]: WARNING: ${msg} Skipped.`); return false; }
    throw new Error(msg);
  }

  const run = (cmd, args, opts = {}) => {
    const r = spawnSync(cmd, args, { stdio: 'inherit', shell: false, ...opts });
    if (r.status !== 0) throw new Error(`"${cmd} ${args.join(' ')}" failed (${r.status ?? r.error?.message})`);
  };
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.rmSync(stampFile, { force: true });   // no stamp while the work is in progress
  // Windows keeps the default Visual Studio generator: Ninja would need the MSVC environment of a developer prompt.
  const generator = !isWin && has('ninja') ? ['-G', 'Ninja'] : [];

  ENGINES.forEach((e, i) => {
    const src = path.join(cacheDir, `${e.project}-${e.tag}`);
    if (!fs.existsSync(path.join(src, '.git'))) {
      log(`cloning ${e.project} ${e.tag}`);
      fs.rmSync(src, { recursive: true, force: true });
      run('git', ['clone', '--depth', '1', '--branch', e.tag, e.repo, src]);
    }
    const head = spawnSync('git', ['-C', src, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    if (head !== e.commit) throw new Error(`${e.project} ${e.tag}: the commit is ${head || 'unknown'}, expected ${e.commit}. Delete ${src} and check the pin.`);
    log(`${e.project} ${e.tag} commit ${head.slice(0, 12)} verified`);

    // Windows: MSBuild cannot write files past 260 characters, and the Vulkan shader tool of whisper.cpp nests
    // deep. A short folder next to the sources, named after the pinned commit, keeps its paths under the limit.
    const builts = arches.map((arch, j) => {
      const build = isWin
        ? path.join(cacheDir, `b-${e.name.slice(-3)}-${e.commit.slice(0, 8)}`)
        : path.join(src, `build-${arch}`);
      run('cmake', ['-S', src, '-B', build, ...generator, ...want[i].flags[j]]);
      run('cmake', ['--build', build, '--target', e.target, '--config', 'Release', '-j', String(jobs)]);
      // Single-config generators write build/bin, Visual Studio writes build/bin/Release.
      const built = [path.join(build, 'bin', e.target + ext), path.join(build, 'bin', 'Release', e.target + ext)].find(f => fs.existsSync(f));
      if (!built) throw new Error(`${e.target}${ext} not found under ${path.join(build, 'bin')}`);
      return built;
    });
    // One program of each engine at a time: remove the ones of other targets.
    for (const f of fs.readdirSync(binDir)) if (f.startsWith(e.name + '-')) fs.rmSync(path.join(binDir, f), { force: true });
    if (builts.length > 1) run('lipo', ['-create', '-output', outputs[i], ...builts]);
    else fs.copyFileSync(builts[0], outputs[i]);
    fs.chmodSync(outputs[i], 0o755);
    log(`${e.name} → ${path.relative(desktop, outputs[i])} (${(fs.statSync(outputs[i]).size / 1e6).toFixed(1)} MB)`);
  });

  fs.writeFileSync(stampFile, JSON.stringify(want, null, 2));
  return true;
}

// Run directly (not imported by prepare.mjs).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--target');
  try {
    prepareEngines({ triple: i >= 0 ? args[i + 1] : process.env.TAURI_ENV_TARGET_TRIPLE || hostTriple(), force: args.includes('--force') });
  } catch (e) {
    console.error(`engines: ${e.message}`);
    process.exit(1);
  }
}
