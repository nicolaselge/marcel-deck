// Marcel Deck — the built-in browser, seen from the server: Claude's tools for it.
// The pages themselves live in the desktop app (desktop/src-tauri/src/browser.rs): real Chromium tabs inside the
// app window, which the user sees and uses directly. The app gives the server a socket in the data folder
// (DECK_BROWSER_SOCKET); through it the server opens and closes tabs and sends DevTools commands to a page.
// Without the app (`node server/server.mjs`, for development) there is no built-in browser and no tool for it.

import net from 'node:net';

const SOCKET = process.env.DECK_BROWSER_SOCKET || '';
const ACTION_MS = 10_000;
const NAV_MS = 30_000;

let deckPort = 0;
/** @type {Map<string, number>} session id -> the tab that Claude's tools use (1 by default) */
const toolTab = new Map();
/** @type {Map<string, string[]>} tab id -> what each number of its last snapshot stands for */
const refs = new Map();
const tid = (base, n) => n > 1 ? `${base}~${n}` : base;
const sleep = ms => new Promise(r => setTimeout(r, ms));

export const setDeckPort = port => { deckPort = port; };
export const browserAvailable = () => !!SOCKET;

class BrowserError extends Error {}
const fail = message => { throw new BrowserError(message); };

/** The deck serves its own API on this machine: a page, or Claude, must not reach it through the browser. */
function isDeck(url) {
  try {
    const u = new URL(url);
    return !!deckPort && +u.port === deckPort && ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(u.hostname);
  } catch { return false; }
}

/** A URL given by Claude: http and https only. "example.com" gets https. */
function cleanUrl(input) {
  let s = String(input || '').trim();
  if (!s) fail('The address is empty.');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = (/^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(s) ? 'http://' : 'https://') + s;
  let u;
  try { u = new URL(s); } catch { fail(`Not a valid address: ${s.slice(0, 200)}`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') fail('Only http and https addresses open in the built-in browser.');
  if (isDeck(u.href)) fail('This address is Marcel Deck itself: it does not open in the built-in browser.');
  return u.href;
}

// ---------- The socket of the app: one JSON request per line, one JSON answer per line ----------

let link = null;      // a promise of the connected socket
let nextId = 1;
const waiting = new Map();   // request id -> { resolve, reject, timer }

function connect() {
  if (link) return link;
  const mine = link = new Promise((resolve, reject) => {
    const sock = net.createConnection(SOCKET);
    let buf = '';
    sock.setEncoding('utf8');
    sock.once('connect', () => resolve(sock));
    sock.on('data', chunk => {
      buf += chunk;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        const w = waiting.get(m.id);
        if (!w) continue;
        waiting.delete(m.id); clearTimeout(w.timer);
        if (m.ok) w.resolve(m); else w.reject(new BrowserError(String(m.error || 'The built-in browser refused the request.')));
      }
    });
    const drop = () => {
      if (link === mine) link = null;
      for (const [id, w] of waiting) { waiting.delete(id); clearTimeout(w.timer); w.reject(new BrowserError('The built-in browser stopped answering.')); }
      reject(new BrowserError('The built-in browser is not available: the app does not answer.'));
    };
    sock.on('error', drop);
    sock.on('close', drop);
  });
  mine.catch(() => {});
  return mine;
}

async function ask(request, ms = ACTION_MS) {
  const sock = await connect();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiting.delete(id); reject(new BrowserError('timeout')); }, ms);
    waiting.set(id, { resolve, reject, timer });
    sock.write(JSON.stringify({ ...request, id }) + '\n');
  });
}

/** One DevTools command for the page of a tab. */
const cdp = async (tab, method, params = {}, ms = ACTION_MS) => (await ask({ op: 'cdp', tab, method, params }, ms)).result;

/** Runs an expression in the page and returns its value. */
async function evaluate(tab, expression, ms = ACTION_MS) {
  const r = await cdp(tab, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, ms);
  if (r.exceptionDetails) fail(`The page raised an error: ${String(r.exceptionDetails.exception?.description || r.exceptionDetails.text).split('\n')[0].slice(0, 200)}`);
  return r.result?.value;
}

/** The tab exists and its page answers. A new tab needs a moment before it takes commands.
 *  `org`: the organization of the session, whose Chromium profile holds the tab. */
async function ready(tab, org) {
  await ask({ op: 'open', tab, org });
  for (const end = Date.now() + 8000; ;) {
    try { await cdp(tab, 'Runtime.evaluate', { expression: '1' }, 3000); return; }
    catch (e) {
      if (!/^(no page|timeout)$/.test(e.message)) throw e;
      if (Date.now() > end) fail('The built-in browser did not open the tab.');
    }
    await sleep(150);
  }
}

/** Waits for the page that loads: until it can be read, then a little for its last parts. */
async function settle(tab, from = '') {
  const end = Date.now() + NAV_MS;
  let readable = 0;
  while (Date.now() < end) {
    let st = null;
    try { st = await evaluate(tab, '({ s: document.readyState, u: location.href })', 3000); } catch { /* between two pages */ }
    const moved = st && (!from || st.u !== from);
    if (moved && st.s === 'complete') return;
    if (moved && st.s !== 'loading') { readable ||= Date.now(); if (Date.now() - readable > 4000) return; }
    await sleep(150);
  }
}

// ---------- What Claude reads ----------

const SNAPSHOT = `(() => {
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
    const name = String(label).trim().replace(/\\s+/g, ' ').slice(0, 90);
    let extra = '';
    if (secret) extra = e.value ? ' (filled, hidden)' : ' (empty)';
    else if (tag === 'input' && (e.type === 'checkbox' || e.type === 'radio')) extra = e.checked ? ' (checked)' : ' (not checked)';
    else if (tag === 'select') extra = ' (selected: "' + (e.selectedOptions[0] && e.selectedOptions[0].text || '').slice(0, 40) + '")';
    else if ((tag === 'input' || tag === 'textarea') && e.value) extra = ' (value: "' + String(e.value).slice(0, 60) + '")';
    const off = r.bottom < 0 || r.top > innerHeight ? ' (off screen)' : '';
    els.push('[' + n + '] ' + role + ' "' + name + '"' + extra + off);
  }
  const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n');
  return { els, more, text: text.slice(0, 9000), cut: text.length > 9000, title: document.title, url: location.href, scroll: Math.round(scrollY), max: Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight)) };
})()`;

/** What the page shows: its text, and its controls with a number that the click and type tools take. */
async function snapshot(tab) {
  const snap = await evaluate(tab, SNAPSHOT);
  if (!snap) fail('The page gave nothing to read.');
  refs.set(tab, snap.els);
  return [
    `URL: ${snap.url}`, `Title: ${snap.title}`, `Scroll: ${snap.scroll} of ${snap.max} px`, '',
    `Controls (${snap.els.length}${snap.more ? `, ${snap.more} more not listed` : ''}):`, ...snap.els, '',
    `Text of the page${snap.cut ? ' (first 9000 characters)' : ''}:`, snap.text || '(no text)',
  ].join('\n');
}

/** Runs `body` (JavaScript, with the control as `e`) on the control behind a number of the last snapshot. */
async function onRef(tab, ref, body) {
  if (!Number.isInteger(ref) || ref < 1) fail('`ref` is the number of a control from the last browser_snapshot.');
  const r = await evaluate(tab, `(() => { const e = document.querySelector('[data-deck-ref="${ref}"]'); if (!e) return { gone: true }; ${body} })()`);
  if (!r || r.gone) fail('This control is gone: take a new browser_snapshot.');
  if (r.error) fail(r.error);
  return r;
}

// ---------- Keys ----------

const KEYS = {
  Enter: [13, '\r'], Tab: [9], Escape: [27], Backspace: [8], Delete: [46], Space: [32, ' '],
  ArrowLeft: [37], ArrowUp: [38], ArrowRight: [39], ArrowDown: [40], Home: [36], End: [35], PageUp: [33], PageDown: [34],
};
for (let n = 1; n <= 12; n++) KEYS[`F${n}`] = [111 + n];
const MODS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Command: 4, Cmd: 4, Shift: 8, ControlOrMeta: process.platform === 'darwin' ? 4 : 2 };

/** Presses "Enter", "Shift+Tab", "ControlOrMeta+a"… on the focused control. */
async function press(tab, combo) {
  const parts = String(combo).split('+');
  const key = parts.pop() || '';
  let modifiers = 0;
  for (const p of parts) { if (!MODS[p]) fail(`Unknown modifier key: ${p}`); modifiers |= MODS[p]; }
  let code, text;
  if (KEYS[key]) [code, text] = KEYS[key];
  else if ([...key].length === 1) { code = /[a-z0-9]/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0; text = key; }
  else fail(`Unknown key: ${key}`);
  // With Control, Meta or Alt the key is a shortcut: it types nothing.
  if (modifiers & 7) text = undefined;
  const ev = { modifiers, key: key === 'Space' ? ' ' : key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, ...(KEYS[key] ? { code: key } : {}) };
  await cdp(tab, 'Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...ev, ...(text ? { text, unmodifiedText: text } : {}) });
  await cdp(tab, 'Input.dispatchKeyEvent', { type: 'keyUp', ...ev });
}

// ---------- Tools for Claude ----------

/** The error, in one line that tells Claude what to do next. */
const short = e => e.message === 'timeout' ? 'The page did not answer in time. It may show a dialog, or the control may be gone or covered: take a new browser_snapshot, or ask the user to look at the browser view.'
  : e.message === 'no page' ? 'This tab has no page any more: open an address with browser_navigate.'
    : String(e?.message || e).split('\n')[0].slice(0, 300);

/** The control behind a number of the last snapshot, as `link "Learn more"`; '' when unknown. */
export function browserRefLabel(tabId, ref) {
  const line = refs.get(tabId)?.[ref - 1] || '';
  return line.startsWith(`[${ref}] `) ? line.slice(`[${ref}] `.length) : '';
}

/** Runs one tool for the session `sessionId` of the organization `orgId`. Returns { text } or { image } (base64 JPEG); throws an Error with a short message. */
export async function browserTool(sessionId, name, a = {}, orgId = '') {
  try {
    if (!SOCKET) fail('The built-in browser is not available here: it is part of the Marcel Deck app.');
    if (name === 'tabs') {
      const on = toolTab.get(sessionId) || 1, { tabs } = await ask({ op: 'list' }), rows = [];
      for (let n = 1; n <= 8; n++) {
        const t = tabs.find(v => v.tab === tid(sessionId, n));
        if (t || n === on) rows.push(`${n}${n === on ? ' (the tab your tools use)' : ''}: ${t?.url ? `${t.url} "${String(t.title || '').slice(0, 80)}"` : 'empty'}`);
      }
      return { text: `Tabs of this session in the built-in browser:\n${rows.join('\n')}\nbrowser_use_tab changes the tab your tools use; a number that is not listed opens a new tab.` };
    }
    if (name === 'use_tab') toolTab.set(sessionId, a.tab);
    const tab = tid(sessionId, toolTab.get(sessionId) || 1);
    if (name === 'navigate') {
      const url = cleanUrl(a.url);
      await ready(tab, orgId);
      const from = await evaluate(tab, 'location.href').catch(() => '');
      const r = await cdp(tab, 'Page.navigate', { url }, NAV_MS);
      if (r?.errorText && r.errorText !== 'net::ERR_ABORTED') fail(`The page did not load: ${r.errorText}`);
      await settle(tab, from === url ? '' : from);
      return { text: await snapshot(tab) };
    }
    await ready(tab, orgId);
    if (name === 'use_tab' || name === 'snapshot') return { text: await snapshot(tab) };
    if (name === 'screenshot') {
      // A page that is not on show does not paint: the app lets it paint, unseen, for the time of the picture.
      await ask({ op: 'peek', tab, on: true });
      try { return { image: (await cdp(tab, 'Page.captureScreenshot', { format: 'jpeg', quality: 75 })).data }; }
      finally { await ask({ op: 'peek', tab, on: false }).catch(() => {}); }
    }
    if (name === 'click') {
      const p = await onRef(tab, a.ref, `e.scrollIntoView({ block: 'center', inline: 'center' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
      const at = { x: Math.round(p.x), y: Math.round(p.y), button: 'left', clickCount: 1 };
      await cdp(tab, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
      await cdp(tab, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...at });
      await cdp(tab, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...at });
      await sleep(400); await settle(tab);
      return { text: await snapshot(tab) };
    }
    if (name === 'type') {
      await onRef(tab, a.ref, `e.scrollIntoView({ block: 'center' }); e.focus();
        if (typeof e.select === 'function') e.select();
        else if (e.isContentEditable) { const r = document.createRange(); r.selectNodeContents(e); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
        else return { error: 'This control does not take text.' };
        return { ok: true };`);
      const text = String(a.text ?? '');
      if (text) await cdp(tab, 'Input.insertText', { text }); else await press(tab, 'Delete');
      if (a.submit) { await press(tab, 'Enter'); await sleep(400); await settle(tab); }
      return { text: a.submit ? await snapshot(tab) : 'Typed.' };
    }
    if (name === 'select') {
      await onRef(tab, a.ref, `if (e.tagName !== 'SELECT') return { error: 'This control is not a list of options.' };
        const want = ${JSON.stringify(String(a.option))}, o = [...e.options].find(o => o.text.trim() === want.trim()) || [...e.options].find(o => o.value === want);
        if (!o) return { error: 'No option with this label.' };
        e.value = o.value; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true };`);
      return { text: 'Selected.' };
    }
    if (name === 'press_key') { await press(tab, a.key); await sleep(300); return { text: 'Pressed.' }; }
    if (name === 'scroll') {
      const px = Number.isFinite(a.pixels) ? Math.max(-20000, Math.min(20000, Math.round(a.pixels))) : null;
      await evaluate(tab, `window.scrollBy(0, ${px ?? 'Math.round(innerHeight * 0.8)'})`);
      await sleep(300);
      return { text: await snapshot(tab) };
    }
    if (name === 'back') {
      const h = await cdp(tab, 'Page.getNavigationHistory');
      const entry = h.entries?.[h.currentIndex - 1];
      if (!entry) fail('There is no page before this one.');
      await cdp(tab, 'Page.navigateToHistoryEntry', { entryId: entry.id });
      await sleep(300); await settle(tab);
      return { text: await snapshot(tab) };
    }
    fail(`Unknown browser tool: ${name}`);
  } catch (e) { throw new Error(short(e)); }
}
/** The number of the tab that Claude's tools use in a session. */
export const browserToolTab = sessionId => toolTab.get(sessionId) || 1;

/** The organizations that exist (their ids): the app deletes the Chromium profiles of the others. */
export async function keepBrowserProfiles(orgIds) {
  if (SOCKET && orgIds.length) await ask({ op: 'profiles', keep: orgIds }).catch(() => {});
}

/** Closes every tab of a session, or of an organization ("org:<org>"): it was deleted. */
export async function closeBrowserTabs(base) {
  toolTab.delete(base);
  for (const id of [...refs.keys()]) if (id === base || id.startsWith(`${base}~`)) refs.delete(id);
  if (SOCKET) await ask({ op: 'close', tab: base, all: true }).catch(() => {});
}
