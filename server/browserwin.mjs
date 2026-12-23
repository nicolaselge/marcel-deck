// Marcel Deck — the browser window of an organization.
// One window of the chosen Chromium browser per organization (and per browser), on the organization's own profile.
// Every session of the organization works in it, each in its own tabs, through the Chrome DevTools MCP server, which
// joins the window already open (it reads the port in the profile) instead of starting a browser of its own.
// The deck starts the window when Claude first needs it, or when the user asks to see it, and reduces it at once:
// it does not get in the way. The user can bring it up, reduce it again or close it from the deck.
// The window outlives a restart of the deck: the deck finds it again through the port file of the profile.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const PLATFORM = process.platform;
const HOME = os.homedir();

/** Claude in Chrome: its id in the Chrome Web Store, and the page that installs it. */
export const EXTENSION_ID = 'fcoeoabgfenejglbffodgkkbkcdhcgfn';
export const EXTENSION_URL = `https://chromewebstore.google.com/detail/claude/${EXTENSION_ID}`;

/**
 * The folders where Chromium browsers look for native messaging hosts, for the user (macOS and Linux).
 * A browser started on a profile of its own looks in `<profile>/NativeMessagingHosts` instead: the deck copies there
 * the hosts of Claude (com.anthropic.*), so that Claude in Chrome reaches Claude Code from this window too.
 * Windows keeps them in the registry, for every profile: nothing to copy.
 */
function hostDirs() {
  if (PLATFORM === 'darwin') {
    const base = path.join(HOME, 'Library', 'Application Support');
    return ['Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome Canary', 'Chromium', 'Microsoft Edge', 'BraveSoftware/Brave-Browser', 'Vivaldi', 'com.operasoftware.Opera']
      .map(d => path.join(base, d, 'NativeMessagingHosts'));
  }
  if (PLATFORM === 'linux') {
    const base = process.env.XDG_CONFIG_HOME || path.join(HOME, '.config');
    return ['google-chrome', 'google-chrome-beta', 'chromium', 'microsoft-edge', 'BraveSoftware/Brave-Browser', 'vivaldi', 'opera']
      .map(d => path.join(base, d, 'NativeMessagingHosts'));
  }
  return [];
}

/** Copies the native messaging hosts of Claude into the profile. Returns how many. Never throws. */
export function copyClaudeHosts(profile, dirs = hostDirs()) {
  const dest = path.join(profile, 'NativeMessagingHosts');
  const seen = new Set();
  for (const dir of dirs) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!/^com\.anthropic\.[\w.-]+\.json$/.test(name) || seen.has(name)) continue;
      try {
        fs.mkdirSync(dest, { recursive: true });
        fs.copyFileSync(path.join(dir, name), path.join(dest, name));
        seen.add(name);
      } catch {}
    }
  }
  return seen.size;
}

/** The port of the browser running on this profile, from its DevToolsActivePort file: { port, path } or null. */
export function readActivePort(profile) {
  try {
    const [rawPort, rawPath] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n').map(x => x.trim()).filter(Boolean);
    const port = parseInt(rawPort, 10);
    if (!(port > 0 && port < 65536) || !rawPath?.startsWith('/devtools/browser/')) return null;
    return { port, path: rawPath };
  } catch { return null; }
}

/** Claude in Chrome is installed in the profile. */
export const hasExtension = profile => {
  try { return fs.readdirSync(path.join(profile, 'Default', 'Extensions')).includes(EXTENSION_ID); } catch { return false; }
};

/** The command line of the window. No --enable-automation: no "controlled by automated test software" bar. */
export function launchArgs(profile, url, { debug = true } = {}) {
  return [`--user-data-dir=${profile}`, ...(debug ? ['--remote-debugging-port=0'] : []),
    // No "started debugging this browser" bar when Claude in Chrome acts on a tab.
    '--silent-debugger-extension-api',
    '--no-first-run', '--no-default-browser-check', url || 'about:blank'];
}

/** A small Chrome DevTools Protocol client over the browser's own socket. */
class Cdp {
  constructor(url, onClose) {
    this.ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
    this.next = 1; this.wait = new Map(); this.closed = false;
    this.ws.on('message', data => {
      let m; try { m = JSON.parse(data); } catch { return; }
      const w = m.id && this.wait.get(m.id);
      if (!w) return;
      this.wait.delete(m.id);
      m.error ? w.reject(new Error(m.error.message || 'CDP')) : w.resolve(m.result || {});
    });
    this.ws.on('close', () => {
      this.closed = true;
      for (const w of this.wait.values()) w.reject(new Error('Fenêtre fermée.'));
      this.wait.clear();
      onClose?.();
    });
    this.ws.on('error', () => {});
  }
  open(ms = 5000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Délai dépassé')), ms);
      this.ws.once('open', () => { clearTimeout(t); resolve(this); });
      this.ws.once('close', () => { clearTimeout(t); reject(new Error('Fenêtre fermée.')); });
    });
  }
  send(method, params = {}, sessionId, ms = 8000) {
    if (this.closed) return Promise.reject(new Error('Fenêtre fermée.'));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.wait.delete(id); reject(new Error('Délai dépassé')); }, ms);
      this.wait.set(id, { resolve: r => { clearTimeout(t); resolve(r); }, reject: e => { clearTimeout(t); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  close() { try { this.ws.close(); } catch {} }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * The windows the deck knows, by profile folder: { cdp, pid, starting, usedAt }.
 * `onChange(profile)` tells the server when a window opens, closes, or Claude starts or stops using it.
 */
const wins = new Map();
let onChange = () => {};
export function watchWindows(fn) { onChange = fn; }
const changed = profile => { try { onChange(profile); } catch {} };

/** Joins the browser already running on the profile, if any. Returns the entry or null. */
async function attach(profile) {
  const cur = wins.get(profile);
  if (cur?.cdp && !cur.cdp.closed) return cur;
  const at = readActivePort(profile);
  if (!at) return null;
  const entry = { usedAt: cur?.usedAt || 0 };
  try {
    entry.cdp = await new Cdp(`ws://127.0.0.1:${at.port}${at.path}`, () => {
      if (wins.get(profile) === entry) { wins.delete(profile); changed(profile); }
    }).open(2500);
  } catch { return null; }
  try {
    const info = await entry.cdp.send('SystemInfo.getProcessInfo');
    entry.pid = (info.processInfo || []).find(p => p.type === 'browser')?.id || 0;
  } catch {}
  wins.set(profile, entry);
  changed(profile);
  return entry;
}

/** The first tab of the window, or a new one when it has none (macOS keeps a browser without windows). */
async function firstPage(cdp, create = true) {
  const { targetInfos = [] } = await cdp.send('Target.getTargets');
  const page = targetInfos.find(t => t.type === 'page' && !t.url.startsWith('devtools://'));
  if (page || !create) return page?.targetId || '';
  return (await cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true })).targetId;
}

async function setWindow(cdp, windowState, targetId) {
  targetId ||= await firstPage(cdp);
  const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId });
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState } });
  return targetId;
}

/**
 * The window of the profile, started when it is not running: { pid, started }.
 * `show`: it stays up (the user asked to see it); otherwise it is reduced at once.
 * The first time, and while Claude in Chrome is missing when the user asks to see the window, a tab of the
 * Chrome Web Store opens on Claude in Chrome: the user installs it once and signs in once, the profile keeps both.
 */
export async function ensureWindow({ exe, app, profile, show = false }) {
  const cur = wins.get(profile);
  if (cur?.starting) return cur.starting;
  if (signingIn(profile)) throw new Error('La fenêtre est en mode connexion. Terminez la connexion dans Marcel Deck.');
  const live = await attach(profile);
  if (live) return { pid: live.pid, started: false };
  const entry = { usedAt: cur?.usedAt || 0 };
  entry.starting = (async () => {
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
    copyClaudeHosts(profile);
    const first = !fs.existsSync(path.join(profile, 'Local State'));
    const offer = !hasExtension(profile) && (first || show);
    try { fs.rmSync(path.join(profile, 'DevToolsActivePort'), { force: true }); } catch {}
    const args = launchArgs(profile, offer ? EXTENSION_URL : '');
    // macOS: a second instance (-n) that starts behind the window in use (-g). Elsewhere, the program itself.
    const [cmd, argv] = PLATFORM === 'darwin' && app ? ['open', ['-n', '-g', '-a', app, '--args', ...args]] : [exe, args];
    await new Promise((resolve, reject) => {
      const child = spawn(cmd, argv, { detached: true, stdio: 'ignore', windowsHide: true });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
    for (let i = 0; i < 100; i++) {   // up to 20 s: a first start writes the whole profile
      await sleep(200);
      const live = await attach(profile);
      if (live) {
        if (!show && !offer) await setWindow(live.cdp, 'minimized').catch(() => {});
        return { pid: live.pid, started: true, offered: offer };
      }
    }
    throw new Error("La fenêtre du navigateur n'a pas démarré.");
  })();
  wins.set(profile, entry);
  try { return await entry.starting; }
  finally { if (wins.get(profile) === entry) wins.delete(profile); }
}

// ---------- Sign-in mode ----------
// Google refuses to sign in a browser whose remote debugging port is open ("this browser may not be secure"),
// and that port is what lets Claude drive the window. To sign in, the window starts again without it, in front,
// on Google's sign-in page (or on Claude in Chrome when it is missing). The deck cannot drive it meanwhile.
// When the user is done, the deck closes it and starts the usual window again, reduced: the profile keeps the sign-ins.
const signins = new Map();   // profile -> { pid, child }
const alivePid = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
export const signingIn = profile => {
  const x = signins.get(profile);
  if (x && alivePid(x.pid)) return true;
  signins.delete(profile);
  // After a restart of the deck: a browser runs on the profile without its debugging port (the sign-in window
  // left open). Chrome writes "host-pid" in the SingletonLock link of the profile (macOS, Linux).
  if (readActivePort(profile)) return false;
  try {
    const pid = parseInt(fs.readlinkSync(path.join(profile, 'SingletonLock')).split('-').pop(), 10);
    if (pid > 0 && alivePid(pid)) { signins.set(profile, { pid }); return true; }
  } catch {}
  return false;
};
export const SIGNIN_URL = 'https://accounts.google.com/';

export async function signInWindow({ exe, profile }) {
  if (signingIn(profile)) return;
  await closeWindow(profile);
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  copyClaudeHosts(profile);
  try { fs.rmSync(path.join(profile, 'DevToolsActivePort'), { force: true }); } catch {}
  const url = hasExtension(profile) ? SIGNIN_URL : EXTENSION_URL;
  // The program itself, not `open`: the deck needs its process to close it at the end.
  const child = await new Promise((resolve, reject) => {
    const c = spawn(exe, launchArgs(profile, url, { debug: false }), { detached: true, stdio: 'ignore', windowsHide: true });
    c.once('error', reject);
    c.once('spawn', () => { c.unref(); resolve(c); });
  });
  const entry = { pid: child.pid, child };
  signins.set(profile, entry);
  child.once('exit', () => { if (signins.get(profile) === entry) { signins.delete(profile); changed(profile); } });
  changed(profile);
  if (PLATFORM === 'darwin') setTimeout(() => activateMac(child.pid), 800);
}

/** The end of the sign-in: the window closes, then starts again as usual, reduced. */
export async function endSignIn(opts) {
  const x = signins.get(opts.profile);
  if (x) {
    try { process.kill(x.pid); } catch {}
    for (let i = 0; i < 50 && alivePid(x.pid); i++) await sleep(100);
    if (alivePid(x.pid)) { try { process.kill(x.pid, 'SIGKILL'); } catch {} await sleep(300); }
    signins.delete(opts.profile);
  }
  await ensureWindow({ ...opts, show: false });
  changed(opts.profile);
}

/** Brings the window up, in front of the others. */
export async function showWindow(opts) {
  await ensureWindow({ ...opts, show: true });
  const w = wins.get(opts.profile);
  const targetId = await setWindow(w.cdp, 'normal');
  const { sessionId } = await w.cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await w.cdp.send('Page.bringToFront', {}, sessionId).catch(() => {});
  await w.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
  // macOS: the window comes up, the application in front stays in front; this brings the browser instance forward.
  if (PLATFORM === 'darwin' && w.pid) activateMac(w.pid);
}

// AppKit, not System Events: no accessibility permission to ask for. 3 = all windows | ignoring other apps.
function activateMac(pid) {
  const script = `ObjC.import('AppKit'); const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${Number(pid)}); if (a) a.activateWithOptions(3);`;
  try { spawn('osascript', ['-l', 'JavaScript', '-e', script], { stdio: 'ignore', detached: true }).unref(); } catch {}
}

/** Reduces the window. Nothing to do when it is not running. */
export async function hideWindow(profile) {
  const w = await attach(profile);
  if (w) await setWindow(w.cdp, 'minimized', await firstPage(w.cdp, false) || undefined).catch(() => {});
}

/** Up when reduced (or not running), reduced when up. Returns the new state: 'shown' or 'hidden'. */
export async function toggleWindow(opts) {
  const w = await attach(opts.profile);
  if (w) {
    const targetId = await firstPage(w.cdp, false);
    if (targetId) {
      const { bounds } = await w.cdp.send('Browser.getWindowForTarget', { targetId });
      if (bounds?.windowState !== 'minimized') { await hideWindow(opts.profile); return 'hidden'; }
    }
  }
  await showWindow(opts);
  return 'shown';
}

/** Closes the window (the browser instance of the profile). The profile, its sign-ins and Claude in Chrome stay. */
export async function closeWindow(profile) {
  const x = signingIn(profile) && signins.get(profile);
  if (x) { try { process.kill(x.pid); } catch {} for (let i = 0; i < 50 && alivePid(x.pid); i++) await sleep(100); signins.delete(profile); changed(profile); }
  const w = await attach(profile);
  if (!w) return;
  await w.cdp.send('Browser.close').catch(() => {});
  for (let i = 0; i < 25 && !w.cdp.closed; i++) await sleep(100);
  if (!w.cdp.closed && w.pid) { try { process.kill(w.pid); } catch {} }
}

/** Claude uses the window now: "in use" for a short while after each browser tool. */
const BUSY_MS = 15_000;
export function markUsed(profile) {
  const w = wins.get(profile);
  if (!w) return;
  const was = Date.now() - w.usedAt < BUSY_MS;
  w.usedAt = Date.now();
  if (!was) changed(profile);
  clearTimeout(w.busyTimer);
  w.busyTimer = setTimeout(() => changed(profile), BUSY_MS + 50);
  w.busyTimer.unref?.();
}

/** 'off', 'on' or 'busy'. Asks the profile's port file when the deck does not know the window yet (after a restart). */
export async function windowState(profile) {
  if (signingIn(profile)) return 'signin';
  const w = wins.get(profile)?.starting ? wins.get(profile) : await attach(profile);
  if (!w) return 'off';
  return Date.now() - (w.usedAt || 0) < BUSY_MS ? 'busy' : 'on';
}

/** The window known right now, without asking: for the broadcasts. */
export function knownState(profile) {
  if (signingIn(profile)) return 'signin';
  const w = wins.get(profile);
  if (!w) return 'off';
  return Date.now() - (w.usedAt || 0) < BUSY_MS ? 'busy' : 'on';
}

/** When the deck stops: the windows it knows close with it (a window is tied to the deck that drives it). */
export function killWindows() {
  for (const w of [...wins.values(), ...signins.values()]) { if (w.pid) { try { process.kill(w.pid); } catch {} } }
}
