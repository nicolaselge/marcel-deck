// Marcel Deck — the built-in browser: one tab per session, in a Chrome that the server drives.
// It uses the Chrome (or Edge, or Chromium) installed on the machine, headless, with one profile per organization:
// the sign-ins made in a session stay for the other sessions of that organization, and never touch the user's own
// browser profile. Claude gets tools for it (server.mjs); the interface shows the page live and passes clicks and
// keys (`browser.*` messages on the deck's WebSocket).
// It replaces the Claude in Chrome extension where Claude Code turns it off (sign-in with a token), and in general
// when the user wants pages kept apart from their own browser.

import fs from 'node:fs';
import path from 'node:path';

// The driver has no browser of its own. When it does not load, the server still runs and the tools say why.
let chromium = null;
try { chromium = (await import('playwright-core')).chromium; } catch (e) {
  console.warn(`Built-in browser unavailable: ${String(e?.message || e).split('\n')[0]}`);
}

const VIEW = { width: 1280, height: 800 };   // the page of a tab that no view sized yet
const SIZE = { minW: 360, maxW: 1600, minH: 280, maxH: 1400 };
const CHANNELS = ['chrome', 'msedge', 'chromium'];
const ACTION_MS = 10_000;
const NAV_MS = 30_000;

let dataDir = '';
let deckPort = 0;
let found = null;             // the channel that started once: tried first afterwards
let missing = false;          // no browser of CHANNELS on this machine
/** @type {Map<string, Promise<any>>} organization id -> its browser context (a persistent profile) */
const contexts = new Map();
/** @type {Map<string, any>} tab id -> { page, cdp, orgId, subs, casting, note, last }.
 * A tab id is a session id or "org:<org>" (the browser of an organization), then "~2" … "~8" for the other tabs. */
const tabs = new Map();
/** @type {Map<string, {url: string, title: string, orgId: string}>} tabs put to sleep: their page is closed, their address is kept */
const parked = new Map();
/** @type {Map<string, number>} session id -> the tab that Claude's tools use (1 by default) */
const toolTab = new Map();
const baseOf = id => id.replace(/~[2-8]$/, '');
const numOf = id => +(/~([2-8])$/.exec(id)?.[1] || 1);
const tid = (base, n) => n > 1 ? `${base}~${n}` : base;
// A tab that nobody watches and that Claude does not use holds a Chrome process for nothing: it sleeps after a while.
const IDLE_MS = +process.env.DECK_BROWSER_IDLE_MS || 10 * 60_000;
const BLANK_MS = 30_000;

export function initBrowser(opts) { dataDir = opts.dataDir; deckPort = opts.port || 0; }
export const setDeckPort = port => { deckPort = port; };
export const browserAvailable = () => !!chromium && process.env.DECK_RUNTIME !== 'docker' && !missing;

class BrowserError extends Error { constructor(message, code) { super(message); this.code = code; } }
const fail = (message, code) => { throw new BrowserError(message, code); };

/** The deck serves its own API on this machine: a page, or Claude, must not reach it through the browser. */
function isDeck(url) {
  try {
    const u = new URL(url);
    return !!deckPort && +u.port === deckPort && ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(u.hostname);
  } catch { return false; }
}

/** A URL typed by a person or given by Claude: http and https only. "example.com" gets https. */
function cleanUrl(input) {
  let s = String(input || '').trim();
  if (!s) fail('The address is empty.', 'url');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = (/^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(s) ? 'http://' : 'https://') + s;
  let u;
  try { u = new URL(s); } catch { fail(`Not a valid address: ${s.slice(0, 200)}`, 'url'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') fail('Only http and https addresses open in the built-in browser.', 'url');
  if (isDeck(u.href)) fail('This address is Marcel Deck itself: it does not open in the built-in browser.', 'url');
  return u.href;
}

async function launch(orgId) {
  if (!chromium) fail('The built-in browser is not available: its driver did not load.');
  if (process.env.DECK_RUNTIME === 'docker') fail('The built-in browser is not available with Docker: the container has no browser.');
  const dir = path.join(dataDir, 'browser', orgId.replace(/[^\w-]/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  let last;
  for (const channel of found ? [found] : CHANNELS) {
    try {
      const ctx = await chromium.launchPersistentContext(dir, {
        channel, headless: true, viewport: VIEW, acceptDownloads: false,
        args: ['--disable-features=Translate', '--no-default-browser-check'],
      });
      found = channel; missing = false;
      ctx.setDefaultTimeout(ACTION_MS);
      ctx.setDefaultNavigationTimeout(NAV_MS);
      await ctx.route(url => isDeck(url.href), route => route.abort());
      ctx.on('close', () => {
        contexts.delete(orgId);
        for (const [sid, tab] of tabs) if (tab.orgId === orgId) { tabs.delete(sid); notify(tab, { type: 'browser.state', sessionId: sid, closed: true }); }
      });
      return ctx;
    } catch (e) {
      last = e;
      // "Chromium distribution 'chrome' is not found": try the next one. Anything else is a real failure.
      if (!/is not found|not installed|Executable doesn't exist/i.test(String(e?.message))) break;
    }
  }
  if (/is not found|not installed|Executable doesn't exist/i.test(String(last?.message))) {
    missing = true;
    fail('No browser found on this machine. Install Google Chrome (or Microsoft Edge) to use the built-in browser.', 'missing');
  }
  fail(`The built-in browser did not start: ${String(last?.message || last).split('\n')[0]}`);
}

function contextOf(orgId) {
  let p = contexts.get(orgId);
  if (!p) {
    p = launch(orgId);
    contexts.set(orgId, p);
    p.catch(() => { if (contexts.get(orgId) === p) contexts.delete(orgId); });
  }
  return p;
}

const sendTo = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const notify = (tab, msg) => { for (const ws of tab.subs) sendTo(ws, msg); };

function stateOf(sid, tab) {
  let url = '';
  try { url = tab.page.url(); } catch { /* closed */ }
  return { type: 'browser.state', sessionId: sid, url: url === 'about:blank' ? '' : url, title: tab.title || '', loading: !!tab.loading, width: tab.view.width, height: tab.view.height };
}

/** The tab of a session, created on first use. `s` is { id, orgId }. */
async function tabOf(s) {
  let tab = tabs.get(s.id);
  if (tab && !tab.page.isClosed()) { tab.last = Date.now(); return tab; }
  const ctx = await contextOf(s.orgId);
  // A persistent profile opens with one blank page: the first session takes it.
  const spare = ctx.pages().find(p => p.url() === 'about:blank' && ![...tabs.values()].some(t => t.page === p));
  const page = spare || await ctx.newPage();
  tab = { page, orgId: s.orgId, subs: tab?.subs || new Set(), casting: false, cdp: null, title: '', loading: false, note: '', view: tab?.view || { ...VIEW }, last: Date.now() };
  if (tab.view.width !== VIEW.width || tab.view.height !== VIEW.height || page.viewportSize()?.width !== VIEW.width) await page.setViewportSize(tab.view).catch(() => {});
  tabs.set(s.id, tab);
  const push = () => notify(tab, stateOf(s.id, tab));
  page.on('framenavigated', async f => { if (f === page.mainFrame()) { tab.title = await page.title().catch(() => ''); push(); } });
  page.on('load', async () => { tab.loading = false; tab.title = await page.title().catch(() => ''); push(); });
  page.on('domcontentloaded', async () => { tab.title = await page.title().catch(() => ''); push(); });
  page.on('request', r => { if (r.isNavigationRequest() && r.frame() === page.mainFrame()) { tab.loading = true; push(); } });
  // One tab per session: a link that opens a new window loads in this tab instead.
  page.on('popup', async popup => {
    const url = popup.url();
    await popup.close().catch(() => {});
    if (/^https?:/.test(url) && !isDeck(url)) page.goto(url).catch(() => {});
  });
  // A dialog would block the page with nobody to answer it.
  page.on('dialog', d => { tab.note = `A ${d.type()} dialog was dismissed: "${d.message().slice(0, 200)}"`; d.dismiss().catch(() => {}); });
  page.on('close', () => { if (tabs.get(s.id) === tab) { tabs.delete(s.id); notify(tab, { type: 'browser.state', sessionId: s.id, closed: true }); } });
  if (tab.subs.size) await startCast(s.id, tab);
  // The tab slept: it comes back at its address (its history is gone).
  const was = parked.get(s.id);
  parked.delete(s.id);
  if (was?.url) await page.goto(was.url, { waitUntil: 'commit' }).catch(() => {});
  return tab;
}

/** Closes the Chrome of an organization when no tab of it is left: no process stays for nothing. */
async function release(orgId) {
  if ([...tabs.values()].some(t => t.orgId === orgId)) return;
  const p = contexts.get(orgId);
  contexts.delete(orgId);
  if (p) await p.then(ctx => ctx.close()).catch(() => {});
}

/** Puts a tab to sleep: its page closes, its address stays for the next time. */
async function park(id, tab) {
  let url = '';
  try { url = tab.page.url(); } catch { /* closed */ }
  tabs.delete(id);
  if (url && url !== 'about:blank') parked.set(id, { url, title: tab.title || '', orgId: tab.orgId });
  await tab.page.close().catch(() => {});
  await release(tab.orgId);
}

const sweep = setInterval(() => {
  const now = Date.now();
  for (const [id, tab] of tabs) {
    if (tab.subs.size || tab.busy) continue;
    let blank = true;
    try { blank = tab.page.url() === 'about:blank'; } catch { /* closed */ }
    if (now - tab.last > (blank ? BLANK_MS : IDLE_MS)) park(id, tab).catch(() => {});
  }
}, 20_000);
sweep.unref?.();

// ---------- Live view ----------

async function startCast(sid, tab) {
  if (tab.casting || tab.page.isClosed()) return;
  tab.casting = true;
  try {
    tab.cdp ||= await tab.page.context().newCDPSession(tab.page);
    if (!tab.wired) {
      tab.wired = true;
      tab.cdp.on('Page.screencastFrame', f => {
        tab.cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
        // A page that reads slower than the browser paints: skip the frame for that socket.
        const msg = JSON.stringify({ type: 'browser.frame', sessionId: sid, data: f.data });
        for (const ws of tab.subs) if (ws.readyState === 1 && ws.bufferedAmount < 2_000_000) ws.send(msg);
      });
    }
    await tab.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: tab.view.width, maxHeight: tab.view.height, everyNthFrame: 1 });
  } catch { tab.casting = false; }
}
async function stopCast(tab) {
  if (!tab.casting) return;
  tab.casting = false;
  await tab.cdp?.send('Page.stopScreencast').catch(() => {});
}

/** The view tells the room it has: the page takes that shape, so that it fills the view, on a phone too. */
async function resize(sid, tab, msg) {
  const w = +msg.w, h = +msg.h;
  if (!(w > 0) || !(h > 0)) return;
  const width = Math.round(Math.max(SIZE.minW, Math.min(SIZE.maxW, w)));
  const height = Math.round(Math.max(SIZE.minH, Math.min(SIZE.maxH, h * width / w)));
  if (width === tab.view.width && height === tab.view.height) return;
  tab.view = { width, height };
  await stopCast(tab);
  await tab.page.setViewportSize(tab.view);
  notify(tab, stateOf(sid, tab));
  if (tab.subs.size) await startCast(sid, tab);
}

/** `browser.*` messages from a page of the deck. `getSession` returns { id, orgId } or throws. */
export async function browserMessage(ws, msg, getSession) {
  const s = getSession(String(msg.sessionId || ''));
  const sid = s.id;
  try {
    if (msg.type === 'browser.open') {
      const tab = await tabOf(s);
      tab.subs.add(ws);
      await resize(sid, tab, msg);
      sendTo(ws, stateOf(sid, tab));
      await startCast(sid, tab);
      // The screencast sends a frame only when the page paints: give the newcomer the current picture.
      const shot = await tab.page.screenshot({ type: 'jpeg', quality: 70 }).catch(() => null);
      if (shot) sendTo(ws, { type: 'browser.frame', sessionId: sid, data: shot.toString('base64') });
      return;
    }
    const tab = tabs.get(sid);
    if (msg.type === 'browser.kill') {
      // The user closed the tab: its page closes, the other views of it drop it.
      parked.delete(sid);
      if (tab) { for (const other of tab.subs) if (other !== ws) sendTo(other, { type: 'browser.gone', sessionId: sid }); tab.subs.clear(); tabs.delete(sid); await tab.page.close().catch(() => {}); await release(tab.orgId); }
      return;
    }
    if (tab) tab.last = Date.now();
    if (msg.type === 'browser.close') { if (tab) { tab.subs.delete(ws); if (!tab.subs.size) await stopCast(tab); } return; }
    if (!tab || tab.page.isClosed() || !tab.subs.has(ws)) return;
    const page = tab.page;
    const inView = (x, y) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x <= tab.view.width && y <= tab.view.height;
    if (msg.type === 'browser.size') await resize(sid, tab, msg);
    else if (msg.type === 'browser.nav') await page.goto(cleanUrl(msg.url), { waitUntil: 'commit' });
    else if (msg.type === 'browser.back') await page.goBack({ waitUntil: 'commit' });
    else if (msg.type === 'browser.forward') await page.goForward({ waitUntil: 'commit' });
    else if (msg.type === 'browser.reload') await page.reload({ waitUntil: 'commit' });
    else if (msg.type === 'browser.click') { if (inView(msg.x, msg.y)) await page.mouse.click(msg.x, msg.y); }
    else if (msg.type === 'browser.move') { if (inView(msg.x, msg.y)) await page.mouse.move(msg.x, msg.y); }
    else if (msg.type === 'browser.wheel') { if (inView(msg.x, msg.y)) { await page.mouse.move(msg.x, msg.y); await page.mouse.wheel(Math.max(-2000, Math.min(2000, +msg.dx || 0)), Math.max(-2000, Math.min(2000, +msg.dy || 0))); } }
    else if (msg.type === 'browser.text') { if (typeof msg.text === 'string' && msg.text && msg.text.length <= 2000) await page.keyboard.insertText(msg.text); }
    else if (msg.type === 'browser.press') { if (typeof msg.key === 'string' && /^[\w+]{1,40}$/.test(msg.key)) await page.keyboard.press(msg.key); }
  } catch (e) {
    sendTo(ws, { type: 'browser.error', sessionId: sid, code: e instanceof BrowserError ? e.code || 'start' : 'page', text: e instanceof BrowserError ? e.message : String(e?.message || e).split('\n')[0].slice(0, 300) });
  }
}

/** A socket closed: it no longer gets frames. The tabs stay open. */
export function browserDetach(ws) {
  for (const tab of tabs.values()) if (tab.subs.delete(ws) && !tab.subs.size) stopCast(tab);
}

// ---------- Tools for Claude ----------

const settle = page => page.waitForLoadState('load', { timeout: 4000 }).catch(() => {});

/** What the page shows: its text, and its controls with a number that the click and type tools take. */
async function snapshot(tab) {
  const page = tab.page;
  const snap = await page.evaluate(() => {
    document.querySelectorAll('[data-deck-ref]').forEach(e => e.removeAttribute('data-deck-ref'));
    const sel = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[contenteditable=""],[contenteditable=true],[onclick]';
    const els = [];
    let n = 0, more = 0;
    for (const e of document.querySelectorAll(sel)) {
      const r = e.getBoundingClientRect(), st = getComputedStyle(e);
      if (r.width < 2 || r.height < 2 || st.visibility === 'hidden' || st.display === 'none' || e.disabled || e.type === 'hidden') continue;
      if (n >= 250) { more++; continue; }
      n++;
      e.setAttribute('data-deck-ref', String(n));
      const tag = e.tagName.toLowerCase();
      const secret = tag === 'input' && e.type === 'password';
      const role = e.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? (e.type || 'text') + ' field' : tag === 'textarea' ? 'text area' : tag);
      const label = e.getAttribute('aria-label') || (e.labels && e.labels[0] && e.labels[0].innerText) || e.placeholder || e.title || e.alt || (tag === 'input' || tag === 'textarea' || tag === 'select' ? e.name : e.innerText) || '';
      const name = String(label).trim().replace(/\s+/g, ' ').slice(0, 90);
      let extra = '';
      if (secret) extra = e.value ? ' (filled, hidden)' : ' (empty)';
      else if (tag === 'input' && (e.type === 'checkbox' || e.type === 'radio')) extra = e.checked ? ' (checked)' : ' (not checked)';
      else if (tag === 'select') extra = ` (selected: "${(e.selectedOptions[0] && e.selectedOptions[0].text || '').slice(0, 40)}")`;
      else if ((tag === 'input' || tag === 'textarea') && e.value) extra = ` (value: "${String(e.value).slice(0, 60)}")`;
      const off = r.bottom < 0 || r.top > innerHeight ? ' (off screen)' : '';
      els.push(`[${n}] ${role} "${name}"${extra}${off}`);
    }
    const text = (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n');
    return { els, more, text: text.slice(0, 9000), cut: text.length > 9000, title: document.title, url: location.href, scroll: Math.round(scrollY), height: Math.round(document.documentElement.scrollHeight) };
  });
  tab.refs = snap.els;   // what each number stands for: shown to the user when Claude asks to click one
  const note = tab.note; tab.note = '';
  return [
    `URL: ${snap.url}`, `Title: ${snap.title}`, `Scroll: ${snap.scroll} of ${Math.max(0, snap.height - tab.view.height)} px`,
    ...(note ? [`Note: ${note}`] : []), '',
    `Controls (${snap.els.length}${snap.more ? `, ${snap.more} more not listed` : ''}):`, ...snap.els, '',
    `Text of the page${snap.cut ? ' (first 9000 characters)' : ''}:`, snap.text || '(no text)',
  ].join('\n');
}

const byRef = (tab, ref) => {
  if (!Number.isInteger(ref) || ref < 1) fail('`ref` is the number of a control from the last browser_snapshot.');
  return tab.page.locator(`[data-deck-ref="${ref}"]`).first();
};
/** The driver's error, in one line that tells Claude what to do next. */
const short = e => e instanceof BrowserError ? e.message
  : /Timeout .* exceeded/i.test(String(e?.message)) ? 'The page did not answer in time. The control may be gone or covered: take a new browser_snapshot.'
    : String(e?.message || e).split('\n')[0].slice(0, 300);

/** The control behind a number of the last snapshot, as `link "Learn more"`; '' when unknown. */
export function browserRefLabel(sessionId, ref) {
  const line = tabs.get(sessionId)?.refs?.[ref - 1] || '';
  return line.startsWith(`[${ref}] `) ? line.slice(`[${ref}] `.length) : '';
}

/** Runs one tool. Returns { text } or { image } (base64 JPEG); throws an Error with a short message. */
export async function browserTool(s, name, a = {}) {
  let tab = null;
  try {
    if (name === 'tabs') {
      const on = toolTab.get(s.id) || 1, rows = [];
      for (let n = 1; n <= 8; n++) {
        const id = tid(s.id, n), t = tabs.get(id), z = parked.get(id);
        let url = z?.url || '';
        try { if (t) url = t.page.url(); } catch { /* closed */ }
        if (t || z || n === on) rows.push(`${n}${n === on ? ' (the tab your tools use)' : ''}: ${url && url !== 'about:blank' ? `${url} "${(t?.title || z?.title || '').slice(0, 80)}"` : 'empty'}`);
      }
      return { text: `Tabs of this session in the built-in browser:\n${rows.join('\n')}\nbrowser_use_tab changes the tab your tools use; a number that is not listed opens a new tab.` };
    }
    if (name === 'use_tab') { toolTab.set(s.id, a.tab); }
    tab = await tabOf({ id: tid(s.id, toolTab.get(s.id) || 1), orgId: s.orgId });
    tab.busy = (tab.busy || 0) + 1;
    const page = tab.page;
    if (name === 'use_tab') return { text: await snapshot(tab) };
    if (name === 'navigate') { await page.goto(cleanUrl(a.url), { waitUntil: 'domcontentloaded' }); await settle(page); return { text: await snapshot(tab) }; }
    if (name === 'snapshot') return { text: await snapshot(tab) };
    if (name === 'screenshot') return { image: (await page.screenshot({ type: 'jpeg', quality: 75 })).toString('base64') };
    if (name === 'click') { await byRef(tab, a.ref).click(); await page.waitForTimeout(400); await settle(page); return { text: await snapshot(tab) }; }
    if (name === 'type') {
      const el = byRef(tab, a.ref);
      await el.fill(String(a.text ?? ''));
      if (a.submit) { await el.press('Enter'); await page.waitForTimeout(400); await settle(page); }
      return { text: a.submit ? await snapshot(tab) : 'Typed.' };
    }
    if (name === 'select') { await byRef(tab, a.ref).selectOption({ label: String(a.option) }).catch(() => byRef(tab, a.ref).selectOption(String(a.option))); return { text: 'Selected.' }; }
    if (name === 'press_key') { await page.keyboard.press(String(a.key)); await page.waitForTimeout(300); return { text: 'Pressed.' }; }
    if (name === 'scroll') { await page.mouse.wheel(0, Math.max(-20000, Math.min(20000, Math.round(a.pixels ?? tab.view.height * 0.8)))); await page.waitForTimeout(300); return { text: await snapshot(tab) }; }
    if (name === 'back') { await page.goBack({ waitUntil: 'domcontentloaded' }); await settle(page); return { text: await snapshot(tab) }; }
    fail(`Unknown browser tool: ${name}`);
  } catch (e) { throw new Error(short(e)); }
  finally { if (tab) { tab.busy--; tab.last = Date.now(); } }
}
/** The number of the tab that Claude's tools use in a session. */
export const browserToolTab = sessionId => toolTab.get(sessionId) || 1;

/** Closes every tab of a session (the session is deleted). The Chrome of the organization closes with its last tab. */
export async function closeBrowserTab(sessionId) {
  toolTab.delete(sessionId);
  for (const id of [...parked.keys()]) if (baseOf(id) === sessionId) parked.delete(id);
  for (const [id, tab] of [...tabs]) {
    if (baseOf(id) !== sessionId) continue;
    tabs.delete(id);
    notify(tab, { type: 'browser.state', sessionId: id, closed: true });
    tab.subs.clear();
    await tab.page.close().catch(() => {});
    await release(tab.orgId);
  }
}

/** Closes every browser (the server stops, or an organization is deleted when `orgId` is given). */
export async function closeBrowsers(orgId) {
  const ids = orgId ? [orgId] : [...contexts.keys()];
  for (const [sid, tab] of tabs) if (ids.includes(tab.orgId)) tabs.delete(sid);
  await Promise.allSettled(ids.map(id => { const p = contexts.get(id); contexts.delete(id); return p ? p.then(ctx => ctx.close()) : null; }));
}

/** Removes the profile of an organization (its cookies and sign-ins), after its browser closed. */
export async function removeBrowserProfile(orgId) {
  for (const [id, z] of [...parked]) if (z.orgId === orgId) parked.delete(id);
  await closeBrowsers(orgId);
  await fs.promises.rm(path.join(dataDir, 'browser', orgId.replace(/[^\w-]/g, '_')), { recursive: true, force: true }).catch(() => {});
}
