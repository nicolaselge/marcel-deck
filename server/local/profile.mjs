// The machine, as the planner sees it: system, processor, memory, GPU, disk, battery.
// Everything is read with short system commands or files; a failure gives a cautious value, never a throw.

import os from 'node:os';
import fs from 'node:fs';
import { execFile } from 'node:child_process';

const GB = 1024 ** 3;

/** Runs a command and returns its output, or '' after a failure or 3 s. */
export function sh(cmd, args = [], timeout = 3000) {
  return new Promise(resolve => {
    execFile(cmd, args, { timeout, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (err, out) => resolve(err ? '' : String(out || '')));
  });
}

/** Memory the system can give now, in bytes. macOS counts free, inactive, speculative and purgeable pages; Linux reads MemAvailable. */
export async function availableMemory(platform = process.platform, run = sh) {
  if (platform === 'darwin') {
    const out = await run('vm_stat');
    const size = Number(/page size of (\d+)/.exec(out)?.[1] || 16384);
    const pages = k => Number(new RegExp(`Pages ${k}:\\s+(\\d+)`).exec(out)?.[1] || 0);
    const n = pages('free') + pages('inactive') + pages('speculative') + pages('purgeable');
    if (n) return n * size;
  } else if (platform === 'linux') {
    try { const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8')); if (m) return Number(m[1]) * 1024; } catch { /* no /proc */ }
  }
  return os.freemem();
}

/** Battery: { onBattery, percent } or null on a desktop computer. */
export async function battery(platform = process.platform, run = sh) {
  if (platform === 'darwin') {
    const out = await run('pmset', ['-g', 'batt']);
    const pct = /(\d+)%/.exec(out);
    if (!pct) return null;
    return { onBattery: /Battery Power/.test(out), percent: Number(pct[1]) };
  }
  if (platform === 'linux') {
    try {
      const dir = '/sys/class/power_supply';
      const bat = fs.readdirSync(dir).find(n => /^BAT/.test(n));
      if (!bat) return null;
      const percent = Number(fs.readFileSync(`${dir}/${bat}/capacity`, 'utf8'));
      const status = fs.readFileSync(`${dir}/${bat}/status`, 'utf8').trim();
      return { onBattery: status === 'Discharging', percent };
    } catch { return null; }
  }
  if (platform === 'win32') {
    const out = await run('powershell', ['-NoProfile', '-Command', '(Get-CimInstance Win32_Battery | Select-Object -First 1 | ForEach-Object { "$($_.BatteryStatus) $($_.EstimatedChargeRemaining)" })']);
    const m = /(\d+)\s+(\d+)/.exec(out);
    return m ? { onBattery: m[1] === '1', percent: Number(m[2]) } : null;
  }
  return null;
}

/** Free bytes on the disk of a folder. */
export function freeDisk(dir) {
  try { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch { return 0; }
}

/** Performance cores (Apple Silicon has efficiency cores the engines should not wait for). */
async function perfCores(platform, run) {
  if (platform === 'darwin') {
    const n = Number((await run('sysctl', ['-n', 'hw.perflevel0.physicalcpu'])).trim());
    if (n > 0) return n;
    const p = Number((await run('sysctl', ['-n', 'hw.physicalcpu'])).trim());
    if (p > 0) return p;
  }
  // Elsewhere: physical cores are not given by Node; half of the logical ones is a safe guess with SMT.
  return Math.max(1, Math.round(os.cpus().length / 2));
}

/** GPUs: Apple Silicon (unified memory), or the Vulkan/NVIDIA devices of Windows and Linux with their memory. */
async function gpus(platform, arch, totalMem, run) {
  if (platform === 'darwin' && arch === 'arm64') {
    // The GPU shares the memory. macOS lets it wire about 2/3 of it (3/4 above 36 GB), unless iogpu.wired_limit_mb says otherwise.
    const limit = Number((await run('sysctl', ['-n', 'iogpu.wired_limit_mb'])).trim()) || 0;
    const share = totalMem > 36 * GB ? 0.75 : 0.66;
    const usable = limit > 0 ? limit * 1024 * 1024 : Math.round(totalMem * share);
    return [{ kind: 'metal', name: 'Apple GPU', memory: usable, unified: true }];
  }
  const out = [];
  // NVIDIA: nvidia-smi comes with the driver (no extra install). The engine uses Vulkan, or CUDA when it is added.
  const smi = await run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits']);
  for (const line of smi.split('\n')) {
    const m = /^(.+?),\s*(\d+)/.exec(line.trim());
    if (m) out.push({ kind: 'nvidia', name: m[1], memory: Number(m[2]) * 1024 * 1024, unified: false });
  }
  if (out.length) return out;
  if (platform === 'win32') {
    const ps = await run('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_VideoController | ForEach-Object { "$($_.Name)|$($_.AdapterRAM)" }']);
    for (const line of ps.split('\n')) {
      const [name, ram] = line.trim().split('|');
      // AdapterRAM is a 32-bit value (4 GB at most): a floor, not the truth, for big cards.
      if (name && !/basic display|remote/i.test(name)) out.push({ kind: 'gpu', name, memory: Number(ram) || 0, unified: false });
    }
  } else if (platform === 'linux') {
    try {
      for (const card of fs.readdirSync('/sys/class/drm').filter(n => /^card\d+$/.test(n))) {
        const vram = Number(fs.readFileSync(`/sys/class/drm/${card}/device/mem_info_vram_total`, 'utf8'));
        if (vram) out.push({ kind: 'amd', name: card, memory: vram, unified: false });
      }
    } catch { /* no DRM info */ }
  }
  return out;
}

let cached = null;
/**
 * The profile of the machine. The static part is read once; `available`, `battery` and `disk` are read each time.
 * `dir`: the folder of the models (for the free disk).
 */
export async function machineProfile(dir, { platform = process.platform, arch = process.arch, run = sh, fresh = false } = {}) {
  if (!cached || fresh) {
    const total = os.totalmem();
    const cpu = os.cpus()[0]?.model?.trim() || (await run('sysctl', ['-n', 'machdep.cpu.brand_string'])).trim() || 'CPU';
    cached = { platform, arch, cpu, cores: os.cpus().length, perfCores: await perfCores(platform, run), total, gpus: await gpus(platform, arch, total, run) };
  }
  const [available, bat] = await Promise.all([availableMemory(platform, run), battery(platform, run)]);
  const gpu = cached.gpus[0] || null;
  return { ...cached, available, battery: bat, disk: freeDisk(dir), gpu, backend: gpu?.kind === 'metal' ? 'metal' : gpu ? 'vulkan' : 'cpu' };
}

/** One short line for the screen, e.g. "Apple M4 Max · 36 Go · Metal". */
export function profileLine(p) {
  const gb = Math.round(p.total / GB);
  const back = p.backend === 'metal' ? 'Metal' : p.backend === 'vulkan' ? `Vulkan · ${p.gpu?.name || 'GPU'}` : 'CPU';
  return `${p.cpu.replace(/\(R\)|\(TM\)|CPU|@.*$/g, '').replace(/\s+/g, ' ').trim()} · ${gb} Go · ${back}`;
}

export const _test = { reset: () => { cached = null; } };
