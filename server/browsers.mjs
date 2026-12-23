// Marcel Deck — the user's own web browsers.
// The deck has no browser of its own: links open in the browser chosen for the organization (or for the space),
// in a new tab or a new window, and Claude can drive that browser when it belongs to the Chromium family
// (Chrome, Edge, Brave, Vivaldi, Opera, Chromium) through the Chrome DevTools MCP server, with a profile of the
// organization's own, apart from the user's everyday profile. Firefox and Safari only open links.
// Without a choice, links open in the system's default browser, as before.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const PLATFORM = process.platform;
const HOME = os.homedir();

/**
 * The browsers the deck knows, per system. `kind`: chromium (opens links, Claude can drive it), firefox or
 * safari (opens links only). `drive: false` for a Chromium browser that does not take a profile of its own.
 * mac: app names under /Applications (or ~/Applications). win: paths under the program folders.
 * linux: commands on the PATH.
 */
const KNOWN = [
  { id: 'chrome', name: 'Google Chrome', kind: 'chromium', mac: 'Google Chrome', win: ['Google/Chrome/Application/chrome.exe'], linux: ['google-chrome', 'google-chrome-stable'] },
  { id: 'edge', name: 'Microsoft Edge', kind: 'chromium', mac: 'Microsoft Edge', win: ['Microsoft/Edge/Application/msedge.exe'], linux: ['microsoft-edge', 'microsoft-edge-stable'] },
  { id: 'brave', name: 'Brave', kind: 'chromium', mac: 'Brave Browser', win: ['BraveSoftware/Brave-Browser/Application/brave.exe'], linux: ['brave-browser', 'brave'] },
  { id: 'vivaldi', name: 'Vivaldi', kind: 'chromium', mac: 'Vivaldi', win: ['Vivaldi/Application/vivaldi.exe'], linux: ['vivaldi', 'vivaldi-stable'] },
  { id: 'opera', name: 'Opera', kind: 'chromium', mac: 'Opera', win: ['Programs/Opera/opera.exe', 'Opera/opera.exe'], linux: ['opera'] },
  { id: 'arc', name: 'Arc', kind: 'chromium', drive: false, mac: 'Arc', win: [], linux: [] },
  { id: 'chromium', name: 'Chromium', kind: 'chromium', mac: 'Chromium', win: ['Chromium/Application/chrome.exe'], linux: ['chromium', 'chromium-browser'] },
  { id: 'firefox', name: 'Firefox', kind: 'firefox', mac: 'Firefox', win: ['Mozilla Firefox/firefox.exe'], linux: ['firefox', 'firefox-esr'] },
  { id: 'firefox-dev', name: 'Firefox Developer Edition', kind: 'firefox', mac: 'Firefox Developer Edition', win: ['Firefox Developer Edition/firefox.exe'], linux: ['firefox-developer-edition'] },
  { id: 'zen', name: 'Zen', kind: 'firefox', mac: 'Zen', win: ['Zen Browser/zen.exe'], linux: ['zen-browser', 'zen'] },
  { id: 'safari', name: 'Safari', kind: 'safari', mac: 'Safari', win: [], linux: [] },
];

/** The executable inside a macOS app: the CFBundleExecutable of its Info.plist, else the app's name. */
function macExecutable(app) {
  const plist = path.join(app, 'Contents', 'Info.plist');
  try {
    const xml = fs.readFileSync(plist, 'utf8');
    const m = xml.match(/<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/);
    if (m) return path.join(app, 'Contents', 'MacOS', m[1]);
  } catch {}
  return path.join(app, 'Contents', 'MacOS', path.basename(app, '.app'));
}

function onPath(cmd) {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, cmd);
    try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch {}
  }
  return '';
}

function locate(b) {
  if (PLATFORM === 'darwin') {
    if (!b.mac) return null;
    for (const root of ['/Applications', path.join(HOME, 'Applications'), '/System/Applications', '/System/Volumes/Preboot/Cryptexes/App/System/Applications']) {
      const app = path.join(root, b.mac + '.app');
      if (fs.existsSync(app)) return { app, exe: macExecutable(app) };
    }
    return null;
  }
  if (PLATFORM === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
    for (const rel of b.win || []) for (const root of roots) {
      const exe = path.join(root, rel);
      if (fs.existsSync(exe)) return { exe };
    }
    return null;
  }
  for (const cmd of b.linux || []) { const exe = onPath(cmd); if (exe) return { exe }; }
  return null;
}

let cache = null, cacheAt = 0;
/** The browsers installed on this machine: [{ id, name, kind, drive }]. Looked up again after a minute. */
export function installedBrowsers() {
  if (!cache || Date.now() - cacheAt > 60_000) {
    cache = KNOWN.map(b => ({ b, at: locate(b) })).filter(x => x.at).map(({ b, at }) => ({ ...b, ...at }));
    cacheAt = Date.now();
  }
  return cache.map(({ id, name, kind, drive }) => ({ id, name, kind, drive: kind === 'chromium' && drive !== false }));
}
const find = id => { installedBrowsers(); return cache.find(b => b.id === id) || null; };

/** The browser of a space, else of its organization: { id, name, kind, drive, newWindow } or null (system default). */
export function browserFor(org, space) {
  const id = space?.browser || org?.browser?.id || '';
  const b = id ? find(id) : null;
  if (!b) return null;
  return { id: b.id, name: b.name, kind: b.kind, drive: b.kind === 'chromium' && b.drive !== false, newWindow: !!org?.browser?.newWindow };
}

/** Only web addresses leave the deck. */
export function webUrl(raw) {
  let u;
  try { u = new URL(String(raw || '')); } catch { return ''; }
  return ['http:', 'https:'].includes(u.protocol) ? u.href : '';
}

function detached(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

// The system's default browser, as an id of KNOWN, from its macOS bundle id, Windows ProgId or Linux desktop file.
const DEFAULT_IDS = [
  [/^com\.google\.chrome$|^ChromeHTML|^google-chrome/i, 'chrome'], [/^com\.microsoft\.edgemac$|^MSEdgeHTM|^microsoft-edge/i, 'edge'],
  [/^com\.brave\.browser$|^BraveHTML|^brave/i, 'brave'], [/^com\.vivaldi\.vivaldi$|^VivaldiHTM|^vivaldi/i, 'vivaldi'],
  [/^com\.operasoftware\.opera$|^Opera|^opera/i, 'opera'], [/^company\.thebrowser\.browser$/i, 'arc'],
  [/^org\.chromium\.chromium$|^ChromiumHTM|^chromium/i, 'chromium'], [/^org\.mozilla\.firefoxdeveloperedition$|^firefox-developer/i, 'firefox-dev'],
  [/^org\.mozilla\.firefox$|^FirefoxURL|^firefox/i, 'firefox'], [/^app\.zen-browser\.zen$|^zen/i, 'zen'], [/^com\.apple\.safari$/i, 'safari'],
];
const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); } catch { return ''; } };

export function systemDefaultId() {
  let key = '';
  if (PLATFORM === 'darwin') {
    const plist = path.join(HOME, 'Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist');
    try {
      const handlers = JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', plist]) || '{}').LSHandlers || [];
      key = handlers.find(h => h.LSHandlerURLScheme === 'https')?.LSHandlerRoleAll || '';
    } catch {}
    key ||= 'com.apple.safari';   // macOS without a choice
  } else if (PLATFORM === 'win32') {
    key = (run('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice', '/v', 'ProgId']).match(/ProgId\s+REG_SZ\s+(\S+)/) || [])[1] || 'MSEdgeHTM';
  } else {
    key = run('xdg-settings', ['get', 'default-web-browser']).trim();
  }
  return DEFAULT_IDS.find(([re]) => re.test(key))?.[1] || '';
}

/** Brings the browser itself to the front, in a new window when `win` (the "Open the browser" buttons). */
async function openApp(b, win) {
  if (b.kind === 'safari') {
    return detached('osascript', ['-e', 'tell application "Safari"', '-e', win ? 'make new document' : 'activate', '-e', 'activate', '-e', 'end tell']);
  }
  if (PLATFORM === 'darwin' && !win) return detached('open', ['-a', b.app]);
  await detached(b.exe, [b.kind === 'firefox' ? '-new-window' : '--new-window']);
  if (PLATFORM === 'darwin') detached('open', ['-a', b.app]).catch(() => {});
}

/**
 * Opens a web address in the chosen browser (a new tab, or a new window when `newWindow`), or in the
 * system's default browser when none is chosen or it is gone. Without an address, the browser itself opens.
 * The address is one argument of the program, never a command line read by a shell.
 */
export async function openUrl(raw, choice) {
  const empty = !String(raw || '').trim();
  const url = empty ? '' : webUrl(raw);
  if (!empty && !url) throw new Error("Seules les adresses http et https s'ouvrent dans un navigateur.");
  let b = choice?.id ? find(choice.id) : null;
  const win = !!choice?.newWindow;
  if (empty) {
    b ||= find(systemDefaultId()) || (installedBrowsers(), cache[0]) || null;
    if (!b) throw new Error('Aucun navigateur trouvé sur cette machine.');
    return openApp(b, true);
  }
  if (!b) {
    if (PLATFORM === 'darwin') return detached('open', [url]);
    if (PLATFORM === 'win32') return detached('rundll32', ['url.dll,FileProtocolHandler', url]);
    return detached('xdg-open', [url]);
  }
  if (b.kind === 'safari') {
    if (!win) return detached('open', ['-a', b.app, url]);
    // Safari has no option for it: a new window is a new document.
    return detached('osascript', ['-e', 'on run argv', '-e', 'tell application "Safari" to make new document with properties {URL:item 1 of argv}', '-e', 'tell application "Safari" to activate', '-e', 'end run', url]);
  }
  if (PLATFORM === 'darwin' && !win) return detached('open', ['-a', b.app, url]);
  const flag = b.kind === 'firefox' ? (win ? '-new-window' : '-new-tab') : (win ? '--new-window' : '');
  await detached(b.exe, flag ? [flag, url] : [url]);
  // macOS: the browser comes to the front, as `open -a` does.
  if (PLATFORM === 'darwin') detached('open', ['-a', b.app]).catch(() => {});
}

// ---------- Claude drives the browser ----------

let devtoolsBin;
/** The script of the Chrome DevTools MCP server, shipped with the deck. '' when it is missing. */
function devtoolsScript() {
  if (devtoolsBin !== undefined) return devtoolsBin;
  devtoolsBin = '';
  try {
    const require = createRequire(import.meta.url);
    const pkg = require.resolve('chrome-devtools-mcp/package.json');
    const bin = JSON.parse(fs.readFileSync(pkg, 'utf8')).bin;
    const rel = typeof bin === 'string' ? bin : bin?.['chrome-devtools-mcp'];
    if (rel) devtoolsBin = path.join(path.dirname(pkg), rel);
  } catch {}
  return devtoolsBin;
}

/** The folder of the organization's profile for the browser Claude drives (one per browser: they do not share). */
export const driveProfile = (dataDir, orgId, browserId) => path.join(dataDir, 'browser-profiles', `${orgId}-${browserId}`.replace(/[^\w-]/g, ''));

/**
 * The window of the organization for a drivable browser (browserwin.mjs): the program, its macOS app and the profile.
 * null when Claude cannot drive the browser.
 */
export function windowOf(choice, dataDir, orgId) {
  if (!choice?.drive) return null;
  const b = find(choice.id);
  if (!b) return null;
  return { exe: b.exe, app: b.app || '', profile: driveProfile(dataDir, orgId, b.id), browserId: b.id, name: b.name };
}

/**
 * The MCP server that lets Claude drive the chosen browser, for the SDK's `mcpServers`, or null.
 * It does not start a browser: it joins the window of the organization (browserwin.mjs), which the deck starts
 * before the first browser tool. It finds the window through the port file of the profile, also after the window
 * was closed and started again. No data goes to Google: the usage statistics and the CrUX look-ups are off.
 */
export function driveServer(choice, dataDir, orgId) {
  const w = windowOf(choice, dataDir, orgId);
  const script = devtoolsScript();
  if (!w || !script) return null;
  try { fs.mkdirSync(w.profile, { recursive: true, mode: 0o700 }); } catch {}
  return {
    type: 'stdio',
    command: process.execPath,
    args: [script, '--autoConnect', '--userDataDir', w.profile, '--no-usage-statistics', '--no-performance-crux'],
    env: { ...process.env, CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1' },
  };
}

/** The profiles of deleted organizations go with them. */
export function keepDriveProfiles(dataDir, orgIds) {
  const root = path.join(dataDir, 'browser-profiles');
  let names = [];
  try { names = fs.readdirSync(root); } catch { return; }
  for (const name of names) {
    if (!orgIds.some(id => name.startsWith(id.replace(/[^\w-]/g, '') + '-'))) fs.rmSync(path.join(root, name), { recursive: true, force: true });
  }
}
