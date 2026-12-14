// Marcel Deck — the built-in browser view: the pages of a session, or of an organization, in tabs.
// The pages are real Chromium tabs that the desktop app holds (desktop/src-tauri/src/browser.rs). This view gives
// each one a name and a room: the app puts the page of the tab on show exactly over `.wv-stage`, with its own
// toolbar (address, back, extensions). A native page is always above the interface, so the view takes it away
// while a dialog or a menu of the deck covers its room. app.js passes its helpers in `x`.

import { t, lang } from './i18n.js';
import { isMac } from './keys.js';

let x;
let view = null;   // { el, base, org, sid, off, dock }: `base` is a session id or "org:<org>", `sid` the id of the tab on show
let toolsOf = '';  // the tab whose developer tools are open
let asked = null;  // { tab, tries, timer }: the tab that asked for its developer tools, until their window exists
/** @type {Map<string, {url: string, title: string, loading: boolean, from?: string}>} tab id -> its page in the app; a tab without
 *  one is empty. `from`: the tab whose page opened it (a sign-in pop-up, a link): it comes back on show when this one closes. */
const pages = new Map();
/** The tabs whose page ended its first load. */
const settled = new Set();
/** The tabs the user closed whose page may still ask "Leave site?": they go once the app says the page closed. */
const closing = new Set();
/** tab id -> 'dialog' or 'permission': its page waits for an answer (alert, confirm, a permission). The tab is
 *  marked in the strip until the question goes; a permission prompt says nothing when it closes, so its mark
 *  goes once the tab is on show. */
const asking = new Map();
/** id -> { tab, kind, text, value, origin, reload, box }: the questions of the pages (alert, confirm, prompt,
 *  "Leave site?") that wait for the user. The deck asks them over the tab (see askPage); `box` is the open dialog. */
const questions = new Map();

/** The app's side (web/desktop.js); undefined in a plain browser. */
const native = () => window.__MARCEL_DESKTOP__?.browser ? window.__MARCEL_BROWSER__ : undefined;

export function initBrowser(helpers) {
  x = helpers;
  window.addEventListener('marcel:browser', e => onNative(e.detail || {}));
  // After a reload of the interface the app may still show a page: take it away, then ask what exists.
  const hello = () => { const n = native(); if (n) { n.place(null, null); n.tabs(); sendTheme(); for (const base of Object.keys(x.state.ui?.web || {})) sendHeld(base); } };
  if (window.__MARCEL_DESKTOP__?.ready) window.__MARCEL_DESKTOP__.ready.then(hello);
}
export const browserOpen = () => !!view;

// ---------- Colors: Chromium takes the theme of the organization on show ----------

let theme = null, themeTimer = 0;
/** Called by app.js each time a theme applies (also while a theme is previewed in the settings), with its
 *  colors (`v` of resolveTheme). Chromium gets a theme of its own made from them. */
export function browserTheme(dark, v) {
  const colors = {};
  for (const k of ['bg', 'deck', 'deck2', 'sunken', 'line', 'line2', 'text', 'muted', 'faint', 'accent', 'on-accent', 'err']) { const c = hexOf(v?.[k]); if (c) colors[k] = c; }
  theme = { dark: !!dark, colors };
  clearTimeout(themeTimer);
  themeTimer = setTimeout(sendTheme, 600);   // the hue slider sends many: Chromium installs one theme
}
function sendTheme() {
  const n = native();
  // The organization on show when it is sent: at start the theme comes before this view is ready.
  if (n?.theme && theme) { n.theme(theme.dark, theme.colors, x?.orgId?.() || ''); resync(); }
}
/** Any CSS color ("hsl(…)", "#abc", a name) as "#rrggbb", or '' when it is not one. */
function hexOf(color) {
  const c = document.createElement('canvas').getContext('2d');
  c.fillStyle = '#000'; c.fillStyle = String(color || '').trim();
  return /^#[0-9a-f]{6}$/i.test(c.fillStyle) ? c.fillStyle : '';
}

const $ = (s, el) => el.querySelector(s);

// ---------- Tabs: several pages for the same session or organization (the same form as the terminals) ----------

// The first tab has the id of the session or "org:<org>"; the others are "<id>~2" … "<id>~8" (the app and the server know this form).
const MAX_TABS = 8;
const baseOf = id => id.replace(/~[2-8]$/, '');
const numOf = id => +(/~([2-8])$/.exec(id)?.[1] || 1);
const tid = (base, n) => n > 1 ? `${base}~${n}` : base;
const known = base => base.startsWith('org:') || x.state.sessions.has(base);
/** The organization of a session or of "org:<org>": its Chromium profile holds the tabs. */
const orgOf = base => base.startsWith('org:') ? base.slice(4) : x.state.sessions.get(base)?.orgId || '';
const prefs = base => x.state.ui.web?.[base] || {};
function setPrefs(base, patch) {
  const all = x.state.ui.web ||= {};
  all[base] = { ...all[base], ...patch };
  x.saveUi();
  if ('tabs' in patch || 'urls' in patch) sendHeld(base);
}
/** Tells the app which tabs of `base` wait for their page (restored at start, not shown yet): a page that
 *  opens (a link in a new tab) takes another place. */
function sendHeld(base) {
  const p = prefs(base), held = tabsOf(base).filter(n => p.urls?.[n] && !pages.has(tid(base, n)));
  native()?.held?.(base, held);
}
const tabsOf = base => { const l = prefs(base).tabs; return Array.isArray(l) && l.length ? l : [1]; };
const tabOf = base => { const l = tabsOf(base), n = prefs(base).tab; return l.includes(n) ? n : l[0]; };
/** The name of a tab: the one the user gave, else the title of its page, else "Onglet n". */
const nameOf = (base, n) => prefs(base).names?.[n] || pages.get(tid(base, n))?.title?.trim().slice(0, 60) || prefs(base).titles?.[n]?.slice(0, 60) || t('Onglet {n}', { n });
/** A tab that the app or Claude opened joins the list of its session. */
function listTab(id) {
  const base = baseOf(id), n = numOf(id), list = tabsOf(base);
  if (list.includes(n) || !known(base)) return false;
  // As in Chrome, a tab opened from a page (a link, Cmd+click) comes right after it, and after the tabs
  // that page already opened; the others come last.
  const from = pages.get(id)?.from, o = from && baseOf(from) === base ? list.indexOf(numOf(from)) : -1;
  let at = o < 0 ? list.length : o + 1;
  while (o >= 0 && at < list.length && pages.get(tid(base, list[at]))?.from === from) at++;
  setPrefs(base, { tabs: [...list.slice(0, at), n, ...list.slice(at)] });
  return true;
}
let fresh = 0;
let focusNext = false;   // the next placement gives the keyboard to the page (a tab the user chose)
let keepNext = false;    // the next placement leaves the keyboard in the deck (the user moves along the tabs with the arrows)
let pageTimer = 0;
const DOUBLE_CLICK_MS = 280;

function paintTabs() {
  if (!view) return;
  const base = view.base, box = $('.wv-tabs', view.el), list = tabsOf(base), on = tabOf(base);
  // The strip is drawn again: the keyboard goes back to the same control (a title that changes must not take it away).
  const had = box.contains(document.activeElement) ? document.activeElement : null;
  const keep = had && { n: had.closest('.term-tab')?.dataset.n, a: had.dataset.a || (had.classList.contains('tt-name') ? 'name' : '') };
  // A tab in the background whose page waits for an answer (alert, "Leave site?", a permission) carries a bell, as Chrome marks it.
  const ask = n => n !== on && asking.has(tid(base, n));
  box.innerHTML = `<span class="term-tablist" role="tablist">${list.map(n => `<span class="term-tab${n === on ? ' on' : ''}${n === fresh ? ' new' : ''}${pages.get(tid(base, n))?.loading ? ' busy' : ''}${ask(n) ? ' ask' : ''}" data-n="${n}">
      <button type="button" class="tt-name" role="tab" aria-selected="${n === on}" tabindex="${n === on ? 0 : -1}"><i class="tt-dot"></i><img class="tt-icon" alt="" hidden><span></span>${ask(n) ? `<b class="tt-ask" role="img" aria-label="${t('Attend votre réponse')}">${x.ico('bell-ringing')}</b>` : ''}</button>${n === on ? `<button type="button" class="tt-btn" data-a="rename">${x.ico('pencil-simple')}</button>` : ''}<button type="button" class="tt-btn" data-a="close">${x.ico('x')}</button>
    </span>`).join('')}</span>${list.length < MAX_TABS ? `<button type="button" class="ibtn sm tt-add" data-a="new">${x.ico('plus')}</button>` : ''}`;
  box.querySelectorAll('.term-tab').forEach((tab, i) => {
    const n = +tab.dataset.n, name = nameOf(base, n), sel = $('.tt-name', tab);
    $('span', sel).textContent = name;
    sel.dataset.tip = ask(n) ? `${name} — ${t('Attend votre réponse')}` : name;
    // The icon of the site, as in Chrome; the dot while there is none. The icon kept from the last run shows
    // until the page is back, and only then: a page that has no icon shows none.
    const page = pages.get(tid(base, n)), icon = page ? page.icon || (!page.url ? prefs(base).icons?.[n] : '') : prefs(base).icons?.[n];
    if (icon && /^data:image\//.test(icon)) { const img = $('.tt-icon', sel); img.src = icon; img.hidden = false; tab.classList.add('has-icon'); }
    // The middle button closes the tab, and the secondary one offers what Chrome's tab menu offers.
    tab.addEventListener('auxclick', e => { if (e.button === 1) { e.preventDefault(); dropTab(base, n, true); } });
    tab.addEventListener('mousedown', e => { if (e.button === 1) e.preventDefault(); });
    tab.addEventListener('contextmenu', e => { e.preventDefault(); tabMenu(n, { x: e.clientX, y: e.clientY }); });
    dragTab(tab, sel, n);
    // A click (or Enter) gives the keyboard to the page, as in Chrome. A mouse click waits a moment: the second
    // click of a double click (which renames) would not reach the deck once the page has the keyboard.
    sel.onclick = e => {
      clearTimeout(pageTimer);
      selectTab(n);
      if (e.detail < 2) pageTimer = setTimeout(() => focusPage(n), e.detail ? DOUBLE_CLICK_MS : 0);
    };
    sel.ondblclick = () => { clearTimeout(pageTimer); renameTab(n); };
    sel.onkeydown = e => {
      if (e.key === 'F2') { e.preventDefault(); e.stopPropagation(); return renameTab(n); }
      if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); e.stopPropagation(); const r = sel.getBoundingClientRect(); return tabMenu(n, { x: r.left, y: r.bottom }); }
      const to = { ArrowRight: list[i + 1], ArrowLeft: list[i - 1], Home: list[0], End: list[list.length - 1] }[e.key];
      if (to === undefined) return;
      e.preventDefault(); e.stopPropagation();
      selectTab(to, true);
    };
    const ren = $('[data-a=rename]', tab), close = $('[data-a=close]', tab);
    if (ren) { ren.setAttribute('aria-label', t('Renommer « {name} »', { name })); ren.dataset.tip = t('Renommer'); ren.onclick = () => renameTab(n); }
    close.setAttribute('aria-label', t('Fermer « {name} »', { name })); close.dataset.tip = t('Fermer cet onglet : sa page se ferme'); close.onclick = () => dropTab(base, n, true);
  });
  box.querySelector('.term-tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const add = $('[data-a=new]', box);
  if (add) { add.setAttribute('aria-label', t('Nouvel onglet')); add.dataset.tip = t('Nouvel onglet'); add.onclick = () => addTab(); }
  if (keep) {
    const again = keep.a === 'new' ? add : box.querySelector(`.term-tab[data-n="${keep.n}"] ${keep.a === 'name' ? '.tt-name' : `[data-a="${keep.a}"]`}`);
    (again || box.querySelector('.tt-name[aria-selected=true]'))?.focus({ preventScroll: true });
  }
}

/** Chrome's tab menu, for the tab `n`. Shift+F10 or the menu key opens it from the keyboard. */
function tabMenu(n, at) {
  if (!view || !x.menu) return;
  const base = view.base, list = tabsOf(base), url = pages.get(tid(base, n))?.url || prefs(base).urls?.[n];
  x.menu(at, [
    { label: t('Nouvel onglet à droite'), icon: 'ph ph-plus', run: () => addTab(undefined, n) },
    ...(url ? [{ label: t('Dupliquer'), icon: 'ph ph-copy', run: () => addTab(url, n) }] : []),
    { label: t('Renommer'), icon: 'ph ph-pencil-simple', run: () => { selectTab(n); renameTab(n); } },
    { sep: true },
    { label: t('Fermer'), icon: 'ph ph-x', run: () => dropTab(base, n, true) },
    ...(list.length > 1 ? [{ label: t('Fermer les autres onglets'), run: () => list.filter(v => v !== n).forEach(v => dropTab(base, v, true)) }] : []),
    ...(list.indexOf(n) < list.length - 1 ? [{ label: t('Fermer les onglets à droite'), run: () => list.slice(list.indexOf(n) + 1).forEach(v => dropTab(base, v, true)) }] : []),
    { sep: true },
    { label: t('Rouvrir l\'onglet fermé'), icon: 'ph ph-arrow-counter-clockwise', run: () => native()?.reopen?.(view.sid) },
  ]);
}

/** A tab moves along the strip when it is dragged (mouse, pen or finger), as in Chrome. */
function dragTab(tab, sel, n) {
  let start = null, moved = false;
  sel.addEventListener('pointerdown', e => {
    if (e.button || !view) return;
    start = { x: e.clientX, id: e.pointerId }; moved = false;
  });
  sel.addEventListener('pointermove', e => {
    if (!start || e.pointerId !== start.id || !view) return;
    if (!moved && Math.abs(e.clientX - start.x) < 8) return;
    if (!moved) { moved = true; sel.setPointerCapture(e.pointerId); tab.classList.add('drag'); }
    tab.style.transform = `translateX(${e.clientX - start.x}px)`;
  });
  const end = e => {
    if (!start || !view) { start = null; return; }
    const dx = e.clientX - start.x; start = null;
    if (!moved) return;
    tab.classList.remove('drag'); tab.style.transform = '';
    // The click that ends a drag does not choose the tab.
    const eat = ev => { ev.stopImmediatePropagation(); ev.preventDefault(); };
    sel.addEventListener('click', eat, { capture: true, once: true });
    setTimeout(() => { moved = false; sel.removeEventListener('click', eat, { capture: true }); }, 300);
    const base = view.base, list = tabsOf(base), others = [...view.el.querySelectorAll('.term-tab')].filter(el => el !== tab);
    const mid = tab.getBoundingClientRect().left + tab.offsetWidth / 2 + dx;
    let at = others.findIndex(el => { const r = el.getBoundingClientRect(); return mid < r.left + r.width / 2; });
    if (at < 0) at = others.length;
    const rest = list.filter(v => v !== n);
    rest.splice(at, 0, n);
    if (rest.join() !== list.join()) { setPrefs(base, { tabs: rest }); paintTabs(); }
  };
  sel.addEventListener('pointerup', end); sel.addEventListener('pointercancel', end);
}

/** The name of a tab becomes a field. Enter or leaving the field saves, Escape cancels. An empty name gives back the title of the page. */
function renameTab(n) {
  const base = view.base, tab = view.el.querySelector(`.term-tab[data-n="${n}"]`);
  if (!tab || $('input', tab)) return;
  const input = x.h(`<input class="tt-input" type="text" maxlength="24" autocomplete="off" spellcheck="false">`);
  input.value = nameOf(base, n).slice(0, 24);
  input.setAttribute('aria-label', t("Nom de l'onglet"));
  tab.classList.add('edit');
  $('.tt-name', tab).after(input);
  input.focus(); input.select();
  const before = input.value;
  let done = false;
  const end = save => {
    if (done) return; done = true;
    if (save && input.value !== before) {
      const names = { ...prefs(base).names }, v = input.value.trim().slice(0, 24);
      if (v) names[n] = v; else delete names[n];
      setPrefs(base, { names });
    }
    if (view?.base === base) { paintTabs(); view.el.querySelector('.tt-name[aria-selected=true]')?.focus(); }
  };
  input.onkeydown = e => {
    e.stopPropagation();   // the app's shortcuts do not see what is typed here
    if (e.key === 'Enter') { e.preventDefault(); end(true); }
    else if (e.key === 'Escape') { e.preventDefault(); end(false); }
  };
  input.onblur = () => end(true);
}

/** Asks the question `qid` of a page in a dialog of the deck, over its tab, as Chrome does in the tab. */
function askPage(qid) {
  const q = questions.get(qid);
  if (!q || q.box || !x.dialog) return;
  const leave = q.kind === 'leave';
  let host = '';
  try { const u = new URL(q.origin); host = u.protocol === 'file:' ? t('Ce fichier') : u.host; } catch { /* no address */ }
  const title = leave ? (q.reload ? t('Actualiser ce site ?') : t('Quitter le site ?')) : host ? t('{host} indique', { host }) : t('Cette page indique');
  const text = leave ? t('Les modifications que vous avez apportées ne seront peut-être pas enregistrées.') : q.text;
  const ok = leave ? (q.reload ? t('Actualiser') : t('Quitter')) : t('OK');
  let answered = false;
  const answer = (yes, value) => {
    if (answered) return; answered = true;
    questions.delete(qid);
    if (![...questions.values()].some(o => o.tab === q.tab)) onNative({ type: 'attention', tab: q.tab, on: false, kind: 'dialog' });
    native()?.answer?.(qid, yes, value);
    // The page takes the keyboard back once the dialog has gone, as in Chrome (not a page that leaves).
    if (!(leave && yes)) setTimeout(() => { if (view?.sid === q.tab) focusPage(numOf(q.tab)); }, 260);
  };
  q.box = x.dialog(`
    <header><h2>${x.ico(leave ? 'warning' : 'globe-simple', 'duotone')} <span class="wv-qtitle"></span></h2>${text ? '<p class="wv-qtext"></p>' : ''}</header>
    ${q.kind === 'prompt' ? `<div class="body"><input class="field-input wv-qinput" type="text" spellcheck="false" aria-label="${x.esc(t('Votre réponse'))}"></div>` : ''}
    <footer>${q.kind === 'alert' ? '' : `<button class="btn ghost" data-a="no">${x.esc(t('Annuler'))}</button>`}<button class="btn accent" data-a="yes">${x.esc(ok)}</button></footer>`,
    { className: 'small wv-question', onClose: () => answer(q.kind === 'alert', '') });
  const el = q.box.el;
  $('.wv-qtitle', el).textContent = title;
  if (text) $('.wv-qtext', el).textContent = text;
  el.setAttribute('aria-label', title);
  const input = $('.wv-qinput', el);
  if (input) {
    input.value = q.value;
    input.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); answer(true, input.value); q.box.close(); } };
  }
  $('[data-a=no]', el)?.addEventListener('click', () => q.box.close());
  $('[data-a=yes]', el).onclick = () => { answer(true, input ? input.value : ''); q.box.close(); };
  setTimeout(() => (input || $('[data-a=yes]', el)).focus(), 30);
  if (input) setTimeout(() => input.select(), 40);
}

/** Shows the tab that the preferences name: its page, or the empty tab with its address field. */
function show(focusTab = false) {
  const el = view.el;
  view.sid = tid(view.base, tabOf(view.base));
  // The user now sees the permission prompt of this tab: its mark goes.
  if (asking.get(view.sid) === 'permission') asking.delete(view.sid);
  // A question of its page waits: it shows now.
  for (const [qid, q] of questions) if (q.tab === view.sid && !q.box) setTimeout(() => askPage(qid), 0);
  // A tab that comes back after a restart opens its page again, as Chrome restores its tabs (once: a page that
  // does not open leaves the empty tab).
  const saved = prefs(view.base).urls?.[tabOf(view.base)];
  if (!pages.has(view.sid) && !view.off && saved && cleanUrl(saved) && !restored.has(view.sid) && native()) {
    restored.add(view.sid);
    openUrl(saved);
  }
  const changed = view.shown !== view.sid;
  view.shown = view.sid;
  const page = pages.get(view.sid), live = !!page && !view.off;
  el.classList.toggle('live', live);
  $('.wv-empty', el).hidden = live;
  if (!live) paintRecent();
  $('.wv-load', el).hidden = !(live && page.loading);
  // The developer tools belong to one page.
  const tools = $('[data-a=tools]', el);
  tools.disabled = !live;
  paintTools();
  paintTabs();
  sync();
  if (focusTab) el.querySelector('.tt-name[aria-selected=true]')?.focus();
  else if (!live && !view.off && changed) {
    // An empty tab that comes on show offers its last address. A tab that stays on show keeps what the user types.
    const go = $('.wv-go input', el);
    go.value = saved || '';
    go.focus({ preventScroll: true }); go.select();
  }
}
/** The tabs whose page the view opened again after a restart. */
const restored = new Set();
/** `focusTab`: the keyboard stays on the tab list (arrows). */
function selectTab(n, focusTab = false) {
  if (!tabsOf(view.base).includes(n)) return;
  setPrefs(view.base, { tab: n });
  keepNext = focusTab;
  show(focusTab);
  keepNext = false;
}
/** The page of the tab `n`, still on show, takes the keyboard (nothing for an empty tab: its address field has it). */
function focusPage(n) {
  if (!view || tabOf(view.base) !== n || view.el.querySelector('.tt-input')) return;
  focusNext = true;
  sync();
  focusNext = false;
}
/** The tab that a shortcut chooses from the tab `n`, as in Chrome: its number (1…8), 'last', or 'next' and 'prev'
 *  round the list. Its page takes the keyboard. */
function selectBy(base, n, to) {
  const list = tabsOf(base), i = Math.max(0, list.indexOf(n));
  const next = to === 'next' ? list[(i + 1) % list.length] : to === 'prev' ? list[(i - 1 + list.length) % list.length]
    : to === 'last' ? list[list.length - 1] : list[Number(to) - 1];
  if (next === undefined || next === tabOf(base)) return;
  setPrefs(base, { tab: next });
  if (view?.base !== base) return;
  show();
  focusPage(next);
}
/** The tab shortcuts of Chrome, for the keyboard in the view (an empty tab, the address field of the view): the
 *  page of a tab takes them itself (browser.rs). Returns 'new', 'reopen', a number (1…8), 'last', 'next', 'prev',
 *  'close', 'close-all', 'address', 'bar', a chrome:// address to open in a new tab, or undefined.
 *  Digits and brackets are read from their place on the keyboard, as Chrome reads them. */
function tabKey(e) {
  const mod = isMac ? e.metaKey : e.ctrlKey, digit = /^(Digit|Numpad)([1-9])$/.exec(e.code);
  if (mod && !e.shiftKey && !e.altKey && digit) return digit[2] === '9' ? 'last' : Number(digit[2]);
  if (mod && !e.shiftKey && !e.altKey && e.code === 'KeyT') return 'new';
  if (mod && e.shiftKey && !e.altKey && e.code === 'KeyT') return 'reopen';
  if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab') return e.shiftKey ? 'prev' : 'next';
  if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && (e.key === 'PageDown' || e.key === 'PageUp')) return e.key === 'PageDown' ? 'next' : 'prev';
  if (isMac && e.metaKey && e.shiftKey && !e.altKey && (e.code === 'BracketRight' || e.code === 'BracketLeft')) return e.code === 'BracketRight' ? 'next' : 'prev';
  if (isMac && e.metaKey && e.altKey && !e.shiftKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) return e.key === 'ArrowRight' ? 'next' : 'prev';
  // Chrome's other commands, for an empty tab (a page takes them itself).
  const only = (shift, alt) => mod && !!e.shiftKey === shift && !!e.altKey === alt && !(isMac && e.ctrlKey);
  if (only(false, false) && e.code === 'KeyW') return 'close';
  if (only(true, false) && e.code === 'KeyW') return 'close-all';
  if (only(false, false) && e.code === 'KeyN') return 'new';
  if (only(false, false) && e.code === 'KeyL') return 'address';
  if (!isMac && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyD') return 'address';
  if (isMac ? only(false, false) && e.code === 'KeyY' : only(false, false) && e.code === 'KeyH') return 'chrome://history/';
  if (isMac ? only(false, true) && e.code === 'KeyB' : only(true, false) && e.code === 'KeyO') return 'chrome://bookmarks/';
  if (isMac ? only(true, false) && e.code === 'KeyJ' || only(false, true) && e.code === 'KeyL' : only(false, false) && e.code === 'KeyJ') return 'chrome://downloads/';
  if (only(true, false) && (e.key === 'Delete' || e.key === 'Backspace')) return 'chrome://settings/clearBrowserData';
  if (isMac && only(false, false) && e.key === ',') return 'chrome://settings/';
  if (only(true, false) && e.code === 'KeyB') return 'bar';
  return undefined;
}
/** A new tab, right after the tab `after` (the one on show), as in Chrome. With `url`, its page opens. */
function addTab(url, after = tabOf(view.base)) {
  const list = tabsOf(view.base);
  if (list.length >= MAX_TABS) return notice(view.base, t('Les {n} onglets sont ouverts : fermez-en un pour ouvrir cette page.', { n: MAX_TABS }), 'error', 'full');
  let n = 1; while (list.includes(n)) n++;
  const rest = [...list]; rest.splice(Math.max(0, rest.indexOf(after)) + 1, 0, n);
  setPrefs(view.base, { tabs: rest, tab: n });
  fresh = n; show(); fresh = 0;
  if (url) openUrl(url);
}
/** Removes a tab. `kill` also closes its page in the app (the user closed it here); without it the page is already gone.
 *  `opener`: the tab whose page opened it (see `pages`), when its page is already gone from `pages`. */
function dropTab(base, n, kill = false, opener, closed = false) {
  const list = tabsOf(base);
  if (!list.includes(n)) return;
  // A tab is free again: the note that all tabs were open no longer holds.
  clearNote(base, 'full');
  const id = tid(base, n);
  // The page may ask first ("Leave site?"), as in Chrome: its tab goes once the app says the page closed, and
  // stays when the user keeps the page.
  if (kill && pages.has(id) && native()) { closing.add(id); native().close(id); return; }
  opener ??= pages.get(id)?.from;
  // A tab restored at start and never shown has no page yet: its address is kept for Cmd+Shift+T all the same.
  // (`closed`: its page just closed, and the app kept it already.)
  if (kill && !closed && !pages.has(id) && reopenable(prefs(base).urls?.[n])) native()?.remember?.(id, prefs(base).urls[n]);
  if (kill) pages.delete(id);
  asking.delete(id);
  const p = prefs(base), names = { ...p.names }, urls = { ...p.urls }, titles = { ...p.titles }, icons = { ...p.icons };
  for (const o of [names, urls, titles, icons]) delete o[n];
  restored.delete(id);
  if (list.length < 2) {
    // The only tab: it stays, empty. When the user closed it, the view closes too.
    setPrefs(base, { tabs: [1], tab: 1, names: {}, urls: kill ? {} : p.urls, titles: kill ? {} : p.titles, icons: kill ? {} : p.icons });
    if (view?.base === base) { if (kill) closeBrowser(); else show(); }
    return;
  }
  const rest = list.filter(v => v !== n);
  // The tab whose page opened it comes back on show (a sign-in pop-up that closes itself), else the tab on its right,
  // as in Chrome (the one on its left for the last tab).
  const back = opener && baseOf(opener) === base && rest.includes(numOf(opener)) ? numOf(opener) : undefined;
  const next = back ?? rest[Math.min(list.indexOf(n), rest.length - 1)];
  setPrefs(base, { tabs: rest, tab: tabOf(base) === n ? next : tabOf(base), names, urls, titles, icons });
  if (view?.base === base) show();
}
/** Cmd+Shift+W, as Chrome closes its window: every tab of `base` closes, then the view. Cmd+Shift+T opens their pages again.
 *  The tab on show closes last, so that no other page comes on show meanwhile. */
function dropAll(base) {
  const on = tabOf(base), all = [...tabsOf(base).filter(v => v !== on), on];
  // Only the tabs with a page come back (an empty tab leaves nothing to reopen).
  // Their pages, in the order of the tabs: the app keeps each one as its tab closes, and gives back those it kept.
  const urlOf = v => pages.get(tid(base, v))?.url || prefs(base).urls?.[v];
  const order = tabsOf(base).filter(v => reopenable(urlOf(v)));
  // The place of the tab on show among them.
  const at = order.indexOf(on);
  shut = order.length ? { base, urls: order.map(urlOf), at: at < 0 ? undefined : at, title: view?.base === base ? view.title : undefined } : null;
  for (const v of all) dropTab(base, v, true);
}
/** An address that the app keeps when its tab closes (see remember_closed in browser.rs). */
const reopenable = url => !!url && url !== 'about:blank' && /^(https?|file|chrome|chrome-extension|view-source):/.test(url);
/** The view that Cmd+Shift+W closed last, and its pages. */
let shut = null;
/** Cmd+Shift+T in the deck, as Chrome reopens the window closed last: the view closed by Cmd+Shift+W
 *  opens again with its pages. False when there is none to reopen. */
export function reopenView() {
  if (!shut || view || !native()) return false;
  const { base, urls, at, title } = shut;
  shut = null;
  if (!known(base)) return false;
  openBrowser(base, { title });
  if (!view) return false;
  // The first page fills the empty tab left on show.
  native().reopen(tid(base, 1), urls, at);
  return true;
}

// ---------- The room of the page ----------

// The floating layers of the deck. The page is a native window above the deck: a layer that only
// touches its room (a menu opened beside it) must hide it too.
const LAYERS = '.popover, [role=dialog], [role=menu], [role=listbox]';

/** Something of the deck (a dialog, a menu, the palette) is over the room of the page. */
function covered(stage, r) {
  for (const el of document.querySelectorAll(LAYERS)) {
    if (stage.contains(el) || el.closest('.closing')) continue;
    const o = el.getBoundingClientRect();
    if (o.width && o.height && o.left < r.right && o.right > r.left && o.top < r.bottom && o.bottom > r.top) return true;
  }
  for (const fx of [.12, .5, .88]) for (const fy of [.1, .5, .9]) {
    const el = document.elementFromPoint(r.left + r.width * fx, r.top + r.height * fy);
    // The toasts and the tooltips of the deck pass: a toast under the page is not seen anyway, and the page
    // must not go (with the keyboard) while the user types in it.
    if (el && !stage.contains(el) && !el.closest('#toasts, .tip')) return true;
  }
  return false;
}

/** Tells the app which page to show and where; nothing when the tab is empty or its room is covered. */
function sync() {
  const n = native();
  if (!n) return;
  let want = null;
  if (view && !view.off && pages.has(view.sid)) {
    const stage = $('.wv-stage', view.el), r = $('.wv-room', stage).getBoundingClientRect();
    const side = $('.wv-console', stage), c = side.hidden ? null : side.getBoundingClientRect();
    const hide = covered(stage, r) || (!!c && covered(stage, c));
    stage.classList.toggle('veiled', hide);
    if (!hide && r.width >= 80 && r.height >= 80) want = { tab: view.sid, room: box(r), tools: c && c.width >= 80 && c.height >= 80 ? box(c) : null };
  }
  const side = sideBox();
  const focus = !want ? null : focusNext ? true : keepNext ? false : null;
  const current = view && !view.off ? view.sid : null;
  const key = JSON.stringify([want, focus, side, current]);
  if (key === sync.last) return;
  sync.last = key;
  n.place(want?.tab ?? null, want?.room ?? null, null, want?.tools ?? null, want ? orgOf(baseOf(want.tab)) : null, focus, side, current);
}
const box = r => [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
/** The room of the side panel. It shows with or without a page, and hides only while something of the deck covers it. */
function sideBox() {
  if (!view || view.off || !sideOn()) return null;
  const aside = $('.wv-side', view.el), s = $('.wv-sroom', aside).getBoundingClientRect();
  const hide = covered(aside, s);
  aside.classList.toggle('veiled', hide);
  return !hide && s.width >= 80 && s.height >= 80 ? box(s) : null;
}
/** Chromium shows a new window (a page, the developer tools) a moment after it exists, and repaints them all
 *  when its colors change: it can leave them hidden. The view places them again a few times. The app only
 *  moves a window that is not where it should be, so the pop-ups of a page stay open. */
function resync() {
  for (const ms of [0, 120, 400, 1000]) setTimeout(() => { sync.last = ''; sync(); }, ms);
}

// ---------- Developer tools ----------

// The developer tools are a second native window. The view gives it a room beside the page, on the side the user
// chose, with a grip between the two to share the place.
const DOCKS = [['bottom', 'En bas', 0], ['left', 'À gauche', 90], ['top', 'En haut', 180], ['right', 'À droite', 270]];
const SHARE = .42, SHARE_MIN = .15, SHARE_MAX = .85, ROOM_MIN = 140;
const toolsOn = () => !!view && pages.has(view.sid) && (toolsOf === view.sid || asked?.tab === view.sid);
function paintTools() {
  const el = view.el, on = toolsOn(), b = $('[data-a=tools]', el), label = on ? t('Fermer la console de développement') : t('Ouvrir la console de développement');
  b.setAttribute('aria-pressed', String(on)); b.setAttribute('aria-label', label); b.dataset.tip = label;
  const dock = $('.wv-dock', el);
  dock.hidden = !on;
  dock.querySelectorAll('button').forEach(d => { const sel = d.dataset.v === view.dock; d.classList.toggle('on', sel); d.setAttribute('aria-checked', String(sel)); d.tabIndex = sel ? 0 : -1; });
  const stage = $('.wv-stage', el), split = $('.wv-split', el), side = $('.wv-console', el);
  stage.dataset.dock = view.dock;
  split.hidden = side.hidden = !on || view.off;
  side.classList.toggle('wait', toolsOf !== view.sid);
  split.setAttribute('aria-orientation', view.dock === 'left' || view.dock === 'right' ? 'vertical' : 'horizontal');
  setShare(prefs(view.base).share, false);
  sync();
}
/** The part of the room that the developer tools take. Each side keeps a usable size. */
function setShare(v, save = true) {
  const stage = $('.wv-stage', view.el), r = stage.getBoundingClientRect();
  const size = view.dock === 'left' || view.dock === 'right' ? r.width : r.height;
  const least = size > ROOM_MIN * 2 ? ROOM_MIN / size : .5;
  const share = Math.min(Math.max(Number.isFinite(v) ? v : SHARE, Math.max(SHARE_MIN, least)), Math.min(SHARE_MAX, 1 - least));
  stage.style.setProperty('--share', share.toFixed(4));
  $('.wv-split', stage).setAttribute('aria-valuenow', Math.round(share * 100));
  if (save) setPrefs(view.base, { share: Math.abs(share - SHARE) < .005 ? undefined : +share.toFixed(4) });
  return share;
}
const shareNow = () => +$('.wv-stage', view.el).style.getPropertyValue('--share') || SHARE;
function initSplit(el) {
  const stage = $('.wv-stage', el), split = $('.wv-split', el);
  let drag = false;
  split.addEventListener('pointerdown', e => {
    if (e.button) return;
    e.preventDefault(); split.setPointerCapture(e.pointerId);
    drag = true; stage.classList.add('resizing');
  });
  split.addEventListener('pointermove', e => {
    if (!drag) return;
    const r = stage.getBoundingClientRect();
    setShare({ bottom: (r.bottom - e.clientY) / r.height, top: (e.clientY - r.top) / r.height, left: (e.clientX - r.left) / r.width, right: (r.right - e.clientX) / r.width }[view.dock], false);
    sync();
  });
  const end = () => { if (!drag) return; drag = false; stage.classList.remove('resizing'); setShare(shareNow()); sync(); };
  split.addEventListener('pointerup', end); split.addEventListener('pointercancel', end); split.addEventListener('lostpointercapture', end);
  split.addEventListener('dblclick', () => { setShare(SHARE); sync(); });
  split.addEventListener('keydown', e => {
    const step = e.shiftKey ? .1 : .03, now = shareNow();
    // The arrow that points to the page makes the console larger.
    const grow = { bottom: 'ArrowUp', top: 'ArrowDown', left: 'ArrowRight', right: 'ArrowLeft' }[view.dock], less = { ArrowUp: 'ArrowDown', ArrowDown: 'ArrowUp', ArrowLeft: 'ArrowRight', ArrowRight: 'ArrowLeft' }[grow];
    const to = e.key === grow ? now + step : e.key === less ? now - step : e.key === 'Home' ? SHARE_MIN : e.key === 'End' ? SHARE_MAX : undefined;
    if (to === undefined) return;
    e.preventDefault(); e.stopPropagation(); setShare(to); sync();
  });
}
/** Opens or closes the developer tools of the tab on show. Their room shows at once; the window comes when Chromium has it. */
function toggleTools() {
  const n = native(), tab = view.sid;
  if (!n || !pages.has(tab)) return;
  if (toolsOn()) { stopAsk(); n.devtools('close', tab); if (toolsOf !== tab) paintTools(); return; }
  stopAsk();
  asked = { tab, tries: 0, timer: 0 };
  const ask = () => {
    if (!asked || asked.tab !== tab) return;
    if (asked.tries++ >= 4) { stopAsk(); if (view) { paintTools(); notice(view.base, t("La console de développement ne s'ouvre pas pour cette page. Rechargez la page, puis réessayez.")); } return; }
    n.devtools('open', tab);
    asked.timer = setTimeout(ask, 1500);   // a page that just opened has no tools yet: ask again
  };
  ask();
  paintTools();
}
function stopAsk() { if (asked) clearTimeout(asked.timer); asked = null; }

// ---------- The side panel ----------

// Chrome's own side panel never shows in a tab of the app: the app has its own, a third native window at the right of
// the page. It shows the bookmarks, the history, or the side panel of an extension. Each organization keeps whether it
// is open, what it shows and its width. Too narrow for both, it covers the page (the page hides under it).
const SIDE_W = 360, SIDE_MIN = 260, PAGE_MIN = 320, SIDE_GRIP = 10;
const SIDE_PAGES = [['bookmarks', 'chrome://bookmarks/', 'bookmarks-simple', 'Favoris'], ['history', 'chrome://history/', 'clock-counter-clockwise', 'Historique']];
let sideList = [];    // the extensions of the organization on show that have a side panel: [{ id, name, path, icon }]
let sideReady = '';   // the organization whose side panel window exists
const sideOf = org => x.state.ui.webSide?.[org] || {};
function setSide(org, patch) {
  const all = x.state.ui.webSide ||= {};
  all[org] = { ...all[org], ...patch };
  x.saveUi();
}
const sideOn = () => !!view && !view.off && !!view.org && !!sideOf(view.org).on;
/** What the panel can show: Chrome's pages, then the extensions. */
function sideChoices() {
  return [
    ...SIDE_PAGES.map(([key, url, icon, label]) => ({ key, url, icon, name: t(label) })),
    ...sideList.map(e => ({ key: `ext:${e.id}`, url: `chrome-extension://${e.id}/${e.path}`, img: e.icon, name: e.name })),
  ];
}
/** What the panel shows: the choice of the organization, while it exists (the list of the extensions may still be on its way). */
function sideChoice() {
  const p = sideOf(view.org), all = sideChoices();
  return all.find(c => c.key === p.src) || (String(p.src).startsWith('ext:') && p.url ? { key: p.src, url: p.url, name: '' } : all[0]);
}
/** Asks the app for the panel of the view. `focus`: it takes the keyboard (opened from the keyboard, or from Chrome). */
function askSide(focus = false) {
  if (!sideOn()) return;
  native()?.side(view.base, view.org, sideChoice().url, focus);
  sync.last = '';
  sync();
}
function openSide(key, focus = false) {
  if (!view?.org) return;
  // The extension kept for the organization while its list is on its way (`loadSides` checks it).
  const p = sideOf(view.org), kept = key && key === p.src && p.url ? { key, url: p.url } : null;
  const c = sideChoices().find(c => c.key === key) || kept || sideChoices()[0];
  setSide(view.org, { on: true, src: c.key, url: c.url });
  askSide(focus);
  paintSide();
  loadSides();
}
function closeSide(keep = false) {
  if (!view?.org) return;
  setSide(view.org, { on: false });
  native()?.side(view.base, view.org, null);
  sideReady = '';
  paintSide();
  sync();
  if (!keep) $('[data-a=side]', view.el).focus({ preventScroll: true });
}
/** A second reading of the list after a change of the extensions (see 'extensions' in `onNative`). */
let sidesTimer = 0;
/** The extensions of the organization that have a side panel: read again each time the panel opens, or one is added. */
function loadSides() {
  const n = native(), org = view?.org;
  if (!n?.sidePanels || !org) return;
  n.sidePanels(org, lang()).then(list => {
    if (view?.org !== org) return;
    sideList = Array.isArray(list) ? list : [];
    // An extension that is gone or turned off gives its place to the bookmarks.
    const src = sideOf(org).src;
    if (sideOn() && String(src).startsWith('ext:') && !sideList.some(e => `ext:${e.id}` === src)) return openSide('bookmarks');
    paintSide();
  });
}

function paintSide() {
  if (!view) return;
  const el = view.el, on = sideOn(), btn = $('[data-a=side]', el), label = on ? t('Fermer le panneau latéral') : t('Ouvrir le panneau latéral');
  btn.hidden = view.off || !view.org;
  btn.setAttribute('aria-pressed', String(on)); btn.setAttribute('aria-label', label); btn.dataset.tip = label;
  const aside = $('.wv-side', el);
  aside.hidden = $('.wv-sgrip', el).hidden = !on;
  aside.classList.toggle('wait', on && sideReady !== view.org);
  if (on) paintPicks();
  layoutSide();
}
/** The choices of the panel: one tab each, the chosen one with its name. */
function paintPicks() {
  const box = $('.wv-spick', view.el), now = sideChoice(), all = sideChoices();
  box.replaceChildren(...all.map(c => {
    const on = c.key === now.key;
    const b = x.h(`<button type="button" class="wv-stab${on ? ' on' : ''}" role="tab" aria-selected="${on}" tabindex="${on ? 0 : -1}">${c.img ? '<img alt="">' : x.ico(c.icon || 'puzzle-piece')}<span></span></button>`);
    if (c.img) $('img', b).src = c.img;
    $('span', b).textContent = c.name;
    b.setAttribute('aria-label', c.name); b.dataset.tip = c.name;
    b.onclick = e => openSide(c.key, e.detail === 0);
    b.onkeydown = e => {
      const tabs = [...box.children], i = tabs.indexOf(b);
      const to = { ArrowRight: tabs[i + 1], ArrowLeft: tabs[i - 1], Home: tabs[0], End: tabs[tabs.length - 1] }[e.key];
      if (!to) return;
      e.preventDefault(); e.stopPropagation();
      to.focus();
    };
    return b;
  }));
  // The list keeps one place in the order of the keys, even while the chosen extension is still on its way.
  if (!box.querySelector('[tabindex="0"]')) box.firstElementChild?.setAttribute('tabindex', '0');
  box.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
/** The width of the panel, kept for the organization. Too narrow for the page and the panel: the panel covers the page. */
function layoutSide(w = view.sideDrag ?? sideOf(view.org).width, save = false) {
  const frame = $('.wv-frame', view.el), grip = $('.wv-sgrip', view.el), room = frame.clientWidth, g = sideGrip(frame);
  const over = room < SIDE_MIN + g + PAGE_MIN;
  frame.classList.toggle('side-over', over && sideOn());
  const most = Math.max(SIDE_MIN, room - g - PAGE_MIN);
  const width = Math.round(Math.min(Math.max(Number.isFinite(w) ? w : SIDE_W, SIDE_MIN), most));
  frame.style.setProperty('--side-w', `${width}px`);
  grip.setAttribute('aria-valuemin', SIDE_MIN); grip.setAttribute('aria-valuemax', most); grip.setAttribute('aria-valuenow', width);
  if (save && view.org) setSide(view.org, { width: width === SIDE_W ? undefined : width });
  return width;
}
/** The width of the grip (wider for a finger), from the style: it does not change when the grip hides. */
const sideGrip = frame => parseFloat(getComputedStyle(frame).getPropertyValue('--grip')) || SIDE_GRIP;
function initSideGrip(el) {
  const frame = $('.wv-frame', el), grip = $('.wv-sgrip', el);
  const now = () => +grip.getAttribute('aria-valuenow') || SIDE_W;
  let drag = false;
  grip.addEventListener('pointerdown', e => {
    if (e.button) return;
    e.preventDefault(); grip.setPointerCapture(e.pointerId);
    drag = true; frame.classList.add('resizing');
  });
  grip.addEventListener('pointermove', e => {
    if (!drag || !view) return;
    // Kept while the grip moves: the rooms that change size lay the panel out again meanwhile.
    view.sideDrag = frame.getBoundingClientRect().right - e.clientX - sideGrip(frame) / 2;
    layoutSide();
    sync();
  });
  const end = () => { if (!drag || !view) return; drag = false; view.sideDrag = null; frame.classList.remove('resizing'); layoutSide(now(), true); sync(); };
  grip.addEventListener('pointerup', end); grip.addEventListener('pointercancel', end); grip.addEventListener('lostpointercapture', end);
  grip.addEventListener('dblclick', () => { layoutSide(SIDE_W, true); sync(); });
  grip.addEventListener('keydown', e => {
    // The panel is at the right: the arrow that points to the page makes it wider.
    const step = e.shiftKey ? 64 : 16, w = now();
    const to = { ArrowLeft: w + step, ArrowRight: w - step, Home: SIDE_MIN, End: 1e6 }[e.key];
    if (to === undefined) return;
    e.preventDefault(); e.stopPropagation(); layoutSide(to, true); sync();
  });
}

// ---------- The empty tab ----------

/** The pages this session or organization had: one press opens one again. */
function paintRecent() {
  const p = prefs(view.base), list = [...(Array.isArray(p.recent) ? p.recent : []), ...Object.values(p.urls || {})];
  const hosts = new Map();
  // Sites only: the pages of Chrome (settings, history…) are not offered again.
  for (const u of list) if (typeof u === 'string' && /^https?:/i.test(u) && cleanUrl(u)) { const host = new URL(u).host; if (!hosts.has(host)) hosts.set(host, u); }
  const urls = [...hosts.values()].slice(0, 4), el = $('.wv-recent', view.el);
  el.hidden = view.off || !urls.length;
  el.replaceChildren(...urls.map((u, i) => {
    const b = x.h(`<button type="button" class="wv-chip" style="--i:${i}">${x.ico('clock-counter-clockwise')}<span></span></button>`);
    const host = new URL(u).host.replace(/^www\./, '');
    $('span', b).textContent = host; b.dataset.tip = u; b.setAttribute('aria-label', t('Ouvrir {name}', { name: host }));
    b.onclick = () => openUrl(u);
    return b;
  }));
}
function openUrl(url) {
  sync.last = '';
  native()?.place(view.sid, box($('.wv-room', view.el).getBoundingClientRect()), url, null, orgOf(view.base), null, sideBox(), view.sid);
}

// ---------- The view ----------

/** An address typed by a person: "example.com" gets https. A page of Chrome ("chrome://settings", "about:history")
 *  and the source of a page ("view-source:example.com") open as in Chrome; the app refuses the pages that act on
 *  the whole browser. Returns '' when it is none of these. */
function cleanUrl(input) {
  let s = String(input || '').trim();
  if (!s || /\s/.test(s)) return '';
  // A single word is a search, as in Chrome ("localhost" and "host:port" stay addresses).
  if (!/[.:/\[]/.test(s) && !/^localhost$/i.test(s)) return '';
  const own = /^(?:chrome|about):(?:\/\/)?([a-z0-9-]+)(.*)$/i.exec(s);
  if (own) return own[1].toLowerCase() === 'blank' ? '' : `chrome://${own[1].toLowerCase()}${own[2] || '/'}`;
  // A file of this Mac (a PDF that Chrome opened after its download), as in Chrome's address field.
  if (/^file:\/\//i.test(s)) { try { return new URL(s).href; } catch { return ''; } }
  const source = /^view-source:(.+)$/i.exec(s);
  if (source) { const page = cleanUrl(source[1]); return page ? `view-source:${page}` : ''; }
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = (/^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(s) ? 'http://' : 'https://') + s;
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname && !/\s/.test(input.trim()) && !(u.port === location.port && ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(u.hostname)) ? u.href : '';
  } catch { return ''; }
}

/** A search for what the user typed, when it is not an address (words, a single word without a dot), with
 *  Chrome's default search engine. */
function searchUrl(input) {
  const s = String(input || '').trim();
  if (!s || /^[a-z][a-z0-9+.-]*:/i.test(s) && !/\s/.test(s)) return '';
  return `https://www.google.com/search?q=${encodeURIComponent(s)}`;
}

/** Opens the browser view of a session, or of an organization ("org:<org>", with its name as `title`), over the panes. */
export function openBrowser(base, { title } = {}) {
  const s = x.state.sessions.get(base);
  if (!s && !base.startsWith('org:')) return;
  title ??= s?.title || '';
  // A view opened again by any way: Cmd+Shift+T in the deck no longer brings back the one closed before.
  shut = null;
  x.beforeView?.();
  if (view) closeBrowser();
  const off = !native();
  const el = x.h(`<section class="webview" id="webView" aria-label="${t('Navigateur intégré')}${title ? ' — ' + x.esc(title) : ''}">
    <header class="wv-bar">
      <div class="wv-tabs term-tabs"></div>
      <div class="wv-tools">
        <div class="wv-dock" role="radiogroup" aria-label="${t('Position de la console')}" hidden>${DOCKS.map(([v, label, turn]) => `<button type="button" role="radio" data-v="${v}" aria-label="${t(label)}" data-tip="${t(label)}" style="--turn:${turn}deg">${x.ico('square-half-bottom')}</button>`).join('')}</div>
        <button class="ibtn wv-sbtn" data-a="side" aria-pressed="false" hidden>${x.ico('sidebar-simple')}</button>
        <button class="ibtn" data-a="tools" aria-pressed="false">${x.ico('bug-beetle')}</button>
        <button class="ibtn wv-close" data-a="close" aria-label="${t('Revenir aux sessions')}" data-tip="${t('Revenir aux sessions')}">${x.ico('x')}</button>
      </div>
    </header>
    <div class="wv-note" role="alert" hidden>${x.ico('warning-circle')}<span></span><button type="button" class="ibtn sm" data-a="note" aria-label="${t('Fermer')}" data-tip="${t('Fermer')}">${x.ico('x')}</button></div>
    <div class="wv-frame">
      <span class="wv-load" hidden></span>
      <div class="wv-stage" data-dock="bottom">
        <div class="wv-room">
          <div class="wv-veil">${x.ico('globe-hemisphere-west', 'duotone')}</div>
          <div class="wv-empty">
            <div class="wv-orbit" aria-hidden="true"><i class="r1"></i><i class="r2"></i><i class="glow"></i>${x.ico('globe-hemisphere-west', 'duotone')}</div>
            <h2></h2>
            <form class="wv-go">${x.ico('magnifying-glass')}<input type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go" aria-label="${t('Adresse de la page')}" placeholder="${t('exemple.com')}"><button type="submit" class="btn accent">${t('Ouvrir')}</button></form>
            <div class="wv-recent" role="group" aria-label="${t('Pages récentes')}" hidden></div>
            <p></p>
          </div>
        </div>
        <div class="wv-split" role="separator" tabindex="0" aria-valuemin="${SHARE_MIN * 100}" aria-valuemax="${SHARE_MAX * 100}" aria-label="${t('Taille de la console')}" data-tip="${t('Glisser pour changer la taille')}" hidden></div>
        <div class="wv-console" hidden><div class="wv-wait">${x.ico('bug-beetle')}<i></i><i></i><i></i></div></div>
      </div>
      <div class="wv-sgrip" role="separator" tabindex="0" aria-orientation="vertical" aria-label="${t('Largeur du panneau latéral')}" data-tip="${t('Glisser pour changer la taille')}" hidden></div>
      <aside class="wv-side" aria-label="${t('Panneau latéral')}" hidden>
        <div class="wv-shead">
          <div class="wv-spick" role="tablist" aria-label="${t('Contenu du panneau latéral')}"></div>
          <button type="button" class="ibtn sm" data-a="side-close" aria-label="${t('Fermer le panneau latéral')}" data-tip="${t('Fermer le panneau latéral')}">${x.ico('x')}</button>
        </div>
        <div class="wv-sroom"><div class="wv-wait">${x.ico('sidebar-simple')}<i></i><i></i><i></i></div></div>
      </aside>
    </div>
  </section>`);
  view = { el, base, title, org: orgOf(base), sid: tid(base, tabOf(base)), off, dock: prefs(base).dock || 'bottom' };
  $('.wv-empty h2', el).textContent = off ? t('Navigateur intégré') : t('Ouvrir une page');
  $('.wv-empty p', el).textContent = off
    ? t("Le navigateur intégré fait partie de l'application Marcel Deck pour macOS. Il n'est pas disponible ici.")
    : t("Saisissez une adresse, ou demandez à Claude d'ouvrir une page. Vos connexions aux sites restent dans le deck, à part de votre navigateur.");
  $('.wv-go', el).hidden = off;

  $('[data-a=close]', el).onclick = closeBrowser;
  $('[data-a=note]', el).onclick = () => { $('.wv-note', el).hidden = true; resync(); };
  const go = $('.wv-go input', el);
  // As Chrome's address field: the click that gives it the keyboard (or brings the window back) selects all
  // its text, so that typing replaces the address offered; a later click places the caret.
  let fresh = false;
  go.addEventListener('focus', () => { fresh = true; go.select(); });
  go.addEventListener('mousedown', () => { if (!document.hasFocus() || document.activeElement !== go) fresh = true; });
  go.addEventListener('mouseup', e => { if (fresh && go.selectionStart === go.selectionEnd) { e.preventDefault(); go.select(); } fresh = false; });
  go.addEventListener('blur', () => { fresh = false; });
  go.addEventListener('keydown', () => { fresh = false; });
  $('.wv-go', el).onsubmit = e => {
    e.preventDefault();
    const url = cleanUrl(go.value) || searchUrl(go.value);
    if (!url) return notice(view.base, t("Cette adresse ne s'ouvre pas dans le navigateur intégré."), 'error', 'refused');
    openUrl(url);
    go.value = '';
  };
  // Escape in the field gives back the address it offered, as in Chrome; it does not close the view.
  go.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || document.querySelector('.scrim, .popover')) return;
    e.stopPropagation();
    const offer = prefs(view.base).urls?.[tabOf(view.base)] || '';
    if (go.value !== offer) { e.preventDefault(); go.value = offer; go.select(); }
    else go.blur();
  });
  $('[data-a=tools]', el).onclick = toggleTools;
  $('.wv-dock', el).querySelectorAll('button').forEach(d => { d.onclick = () => { view.dock = d.dataset.v; setPrefs(base, { dock: view.dock }); paintTools(); }; });
  // Arrow keys move the choice, as in a group of radio buttons.
  $('.wv-dock', el).addEventListener('keydown', e => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault(); e.stopPropagation();
    const all = [...$('.wv-dock', el).querySelectorAll('button')], i = all.findIndex(b => b.dataset.v === view.dock);
    const b = all[(i + step + all.length) % all.length];
    b.click(); b.focus();
  });
  initSplit(el);
  $('[data-a=side]', el).onclick = e => sideOn() ? closeSide() : openSide(sideOf(view.org).src, e.detail === 0);
  $('[data-a=side-close]', el).onclick = () => closeSide();
  initSideGrip(el);
  el.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !document.querySelector('.scrim, .popover') && !e.target.closest?.('input, textarea, [contenteditable]')) { e.stopPropagation(); closeBrowser(); return; }
    const to = tabKey(e);
    if (to === undefined || document.querySelector('.scrim, .popover')) return;
    e.preventDefault(); e.stopPropagation();
    if (to === 'new') addTab();
    else if (to === 'reopen') native()?.reopen?.(view.sid);
    else if (to === 'close') dropTab(view.base, tabOf(view.base), true);
    else if (to === 'close-all') dropAll(view.base);
    else if (to === 'address') { const go = $('.wv-go input', el); if (!go.closest('[hidden]') && !el.classList.contains('live')) { go.focus(); go.select(); } }
    else if (to === 'bar') native()?.bar?.(view.base, view.org);
    else if (typeof to === 'string' && to.startsWith('chrome://')) addTab(to);
    else selectBy(view.base, tabOf(view.base), to);
  });

  document.getElementById('app').append(el);
  document.getElementById('app').classList.add('web-on');
  document.getElementById('stage').inert = true;
  // The page follows its room: a resized window, the side panel that opens, a dialog that comes over it.
  // The side panel takes its width again when the window changes (it may then cover the page, or stop covering it).
  view.ro = new ResizeObserver(() => { if (view) { layoutSide(); if (toolsOn()) setShare(prefs(view.base).share, false); sync(); } });
  for (const part of ['.wv-frame', '.wv-room', '.wv-console', '.wv-sroom']) view.ro.observe($(part, el));
  view.timer = setInterval(sync, 120);
  sideReady = ''; sideList = [];
  paintSide();
  show();
  if (sideOn()) askSide();
  loadSides();
  if (off) $('[data-a=close]', el).focus({ preventScroll: true });
}

export function closeBrowser() {
  if (!view) return;
  view.ro?.disconnect();
  clearInterval(view.timer);
  stopAsk();
  if (toolsOf) native()?.devtools('close', toolsOf);
  // The panel stays open for the organization: it comes back with the view.
  if (sideOn()) native()?.side(view.base, view.org, null);
  sideReady = ''; sideList = [];
  view.el.remove(); view = null;
  document.getElementById('stage').inert = false;
  document.getElementById('app').classList.remove('web-on');
  sync();
}

/** The view shows this session or organization. */
export const browserBase = () => view?.base || '';

// ---------- What the app and the server tell ----------

/** `marcel:browser` events from the app: the life of the pages. */
function onNative(m) {
  const id = String(m.tab || ''), base = baseOf(id);
  // A page that ends its first load may come late on screen; later loads change nothing to the windows.
  if (m.type === 'opened') { settled.delete(id); closing.delete(id); }
  const first = m.type === 'state' && m.loading === false && !settled.has(id);
  if (first) settled.add(id);
  if (m.type === 'tabs' || m.type === 'opened' || first) resync();
  if (m.type === 'tabs') {
    const before = new Map(pages);
    pages.clear();
    for (const p of m.tabs || []) { pages.set(p.tab, { url: p.url || '', title: p.title || '', icon: p.icon || '', loading: !!p.loading, from: before.get(p.tab)?.from }); listTab(p.tab); }
    if (view) show();
  } else if (m.type === 'opened' || m.type === 'state') {
    const had = pages.has(id), was = pages.get(id);
    pages.set(id, { url: m.url ?? was?.url ?? '', title: m.title ?? was?.title ?? '', icon: m.icon ?? was?.icon ?? '', loading: m.type === 'opened' ? true : !!m.loading, from: m.type === 'opened' ? m.from || undefined : was?.from });
    listTab(id);
    // The title and the icon of each tab are kept too: a tab shows them after a restart, before its page is back.
    const n = numOf(id), p = prefs(base);
    if (known(base) && m.title && p.titles?.[n] !== m.title) setPrefs(base, { titles: { ...p.titles, [n]: String(m.title).slice(0, 120) } });
    if (known(base) && m.icon && p.icons?.[n] !== m.icon && m.icon.length < 12000) setPrefs(base, { icons: { ...p.icons, [n]: m.icon } });
    // A page with no icon: none is kept for it either (a page that has said so, not one still on its way).
    else if (known(base) && m.url && m.icon === '' && m.iconDone === true && p.icons?.[n]) { const icons = { ...p.icons }; delete icons[n]; setPrefs(base, { icons }); }
    if (m.url && known(base) && prefs(base).urls?.[numOf(id)] !== m.url) {
      // The last address of each tab, and the last sites of the session (they outlive their tabs).
      // The pages of Chrome (settings, history…) are not sites.
      const site = u => { try { return new URL(u).host; } catch { return u; } }, old = Array.isArray(prefs(base).recent) ? prefs(base).recent : [];
      const recent = /^https?:/.test(m.url) ? [m.url, ...old.filter(u => site(u) !== site(m.url))].slice(0, 6) : old;
      setPrefs(base, { urls: { ...prefs(base).urls, [numOf(id)]: m.url }, recent });
    }
    if (m.select && known(base)) setPrefs(base, { tab: numOf(id) });
    if (view?.base !== base) return;
    // The page went elsewhere: the note that an address was refused no longer holds.
    if (m.url && had && was?.url !== m.url) clearNote(base, 'refused');
    if (!had || m.select) return show();
    // The title of the page names its tab, unless the user is typing a name.
    if (!view.el.querySelector('.tt-input')) paintTabs();
    if (id === view.sid) $('.wv-load', view.el).hidden = !pages.get(id).loading;
  } else if (m.type === 'closed') {
    if (asked?.tab === id) stopAsk();
    settled.delete(id);
    asking.delete(id);
    const from = pages.get(id)?.from, mine = closing.delete(id);
    if (!pages.delete(id)) return;
    // The user closed it (the page agreed): the tab goes as the user asked, with the view after the last tab.
    if (mine) dropTab(base, numOf(id), true, from, true);
    else if (tabsOf(base).length > 1) dropTab(base, numOf(id), false, from);
    else if (view?.base === base) show();
  } else if (m.type === 'close-all') {
    // Cmd+Shift+W in a page, its side panel or its developer tools.
    if (known(base)) dropAll(base);
  } else if (m.type === 'select') {
    if (!known(base)) return;
    // A shortcut typed in the page of `id` (Cmd+1…9, Ctrl+Tab…) chooses another tab.
    if (m.to !== undefined) return selectBy(base, numOf(id), m.to);
    // A page that Chrome keeps once (settings, history…) is already open: its tab comes on show. So does a tab
    // that a page brought forward (`popup.focus()`, a click on a notification of the site): the view shows its
    // session or organization if it showed another one.
    listTab(id);
    setPrefs(base, { tab: numOf(id) });
    if (view?.base === base) show();
    else if (m.surfaced && view) openBrowser(base, { title: base.startsWith('org:') ? x.state.orgs?.find(o => o.id === base.slice(4))?.name : undefined });
  } else if (m.type === 'question') {
    // alert(), confirm(), prompt() or "Leave site?": the deck asks over the tab, once the tab is on show.
    questions.set(m.id, { tab: id, kind: m.kind, text: m.text || '', value: m.value || '', origin: m.origin || '', reload: !!m.reload });
    if (view?.sid === id) askPage(m.id);
    else onNative({ type: 'attention', tab: id, on: true, kind: 'dialog' });
  } else if (m.type === 'question-gone') {
    const q = questions.get(m.id);
    if (!q) return;
    questions.delete(m.id);
    q.box?.close();
    if (![...questions.values()].some(o => o.tab === q.tab)) onNative({ type: 'attention', tab: q.tab, on: false, kind: 'dialog' });
  } else if (m.type === 'attention') {
    // A page waits for an answer, or no longer does (see `asking`).
    const was = asking.has(id);
    if (m.on) asking.set(id, m.kind === 'permission' ? 'permission' : 'dialog'); else if (asking.get(id) === 'dialog') asking.delete(id);
    if (was === asking.has(id) || !known(base)) return;
    if (view?.base === base) return paintTabs();
    // The page is in another view, or the view is closed: a toast says which page asks.
    if (m.on) x.toast(t('La page « {name} » attend votre réponse.', { name: nameOf(base, numOf(id)) }), 'info', 'bell-ringing');
  } else if (m.type === 'full') {
    notice(base, t('Les {n} onglets sont ouverts : fermez-en un pour ouvrir cette page.', { n: MAX_TABS }), 'error', 'full');
  } else if (m.type === 'refused') {
    notice(base, t("Cette adresse ne s'ouvre pas dans le navigateur intégré."), 'error', 'refused');
  } else if (m.type === 'profile-failed') {
    // The browser profile of the organization did not open: the page is not there. The next try opens the profile again.
    if (pages.has(id)) onNative({ type: 'closed', tab: id });
    notice(base, t("Le profil de navigateur de cette organisation ne s'ouvre pas. Réessayez, ou redémarrez Marcel Deck."), 'error', 'profile');
  } else if (m.type === 'side') {
    if (m.src) {
      // A command of Chrome (Bookmarks and lists > Show all bookmarks…) asks for the side panel.
      if (view?.base === base) openSide(m.src, true);
      return;
    }
    if (m.open) { sideReady = String(m.org || ''); if (view?.org === sideReady) { paintSide(); resync(); } return; }
    // The panel closed itself (Cmd+W in it): it stays closed for its organization.
    if (sideReady === m.org) sideReady = '';
    if (m.org && sideOf(m.org).on) setSide(m.org, { on: false });
    if (view) { paintSide(); sync(); }
  } else if (m.type === 'side-link') {
    // A link of the side panel opened in the tab beside it: that tab comes on show, and a panel that covers the page goes.
    if (view?.base !== base) return;
    if (m.here && tabsOf(base).includes(numOf(id)) && tabOf(base) !== numOf(id)) selectTab(numOf(id));
    if ($('.wv-frame', view.el).classList.contains('side-over')) closeSide(true);
  } else if (m.type === 'extensions') {
    // An extension was added, removed, turned on or off: the side panel's list is read again, and once more
    // when Chromium has written its files (some seconds later), for a new extension's panel.
    if (view?.org !== m.org) return;
    loadSides();
    clearTimeout(sidesTimer);
    sidesTimer = setTimeout(loadSides, 12000);
  } else if (m.type === 'installed') {
    loadSides();
    // Chrome confirms a new extension in a window of its own, which the app closes: the view says it.
    notice(view?.base || '', t('Extension « {name} » ajoutée : elle est dans le menu Extensions de la barre de la page.', { name: String(m.name || '') }), 'info');
  } else if (m.type === 'google-refused') {
    notice(base, t('Google refuse la connexion dans les navigateurs intégrés aux applications. Connectez-vous à ce site avec une autre méthode, ou ouvrez-le dans votre navigateur.'));
  } else if (m.type === 'devtools') {
    if (m.open) { toolsOf = id; if (asked?.tab === id) stopAsk(); } else if (toolsOf === id) toolsOf = '';
    if (view) paintTools();
    if (m.open) resync();
  }
}

/** A message for the user about the pages of `base`. The page covers the toasts: when the view shows `base`,
 *  the note goes above the page, in the view. `level`: 'error' or 'info'; `kind` names a note that a later event clears. */
let noteTimer = 0;
function notice(base, text, level = 'error', kind = '') {
  const note = view && view.base === base && $('.wv-note', view.el);
  if (!note) return x.toast(text, level);
  note.dataset.kind = kind;
  note.firstElementChild.replaceWith(x.h(x.ico(level === 'error' ? 'warning-circle' : 'check-circle')));
  note.classList.toggle('info', level !== 'error');
  $('span', note).textContent = text;
  note.hidden = false;
  // A confirmation goes by itself; a problem stays until the user closes it.
  clearTimeout(noteTimer);
  if (level !== 'error') noteTimer = setTimeout(() => { if (!note.hidden && note.classList.contains('info')) { note.hidden = true; resync(); } }, 6500);
  resync();
}

/** Hides the note of `kind` (see `notice`) when the view shows `base`. */
function clearNote(base, kind) {
  const note = view?.base === base && $(`.wv-note[data-kind="${kind}"]`, view.el);
  if (note && !note.hidden) { note.hidden = true; resync(); }
}

/** `browser.*` messages from the server: Claude used the browser of a session. */
export function onBrowserMessage(m) {
  if (m.type !== 'browser.used' || !x) return;
  if (listTab(tid(m.sessionId, m.tab || 1)) && view?.base === m.sessionId) paintTabs();
  x.noteUsed?.(m.sessionId);
}
