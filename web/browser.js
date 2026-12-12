// Marcel Deck — the built-in browser view: the pages of a session, or of an organization, in tabs.
// The pages are real Chromium tabs that the desktop app holds (desktop/src-tauri/src/browser.rs). This view gives
// each one a name and a room: the app puts the page of the tab on show exactly over `.wv-stage`, with its own
// toolbar (address, back, extensions). A native page is always above the interface, so the view takes it away
// while a dialog or a menu of the deck covers its room. app.js passes its helpers in `x`.

import { t } from './i18n.js';

let x;
let view = null;   // { el, base, sid, off, dock }: `base` is a session id or "org:<org>", `sid` the id of the tab on show
let toolsOf = '';  // the tab whose developer tools are open
let asked = null;  // { tab, tries, timer }: the tab that asked for its developer tools, until their window exists
/** @type {Map<string, {url: string, title: string, loading: boolean}>} tab id -> its page in the app; a tab without one is empty */
const pages = new Map();

/** The app's side (web/desktop.js); undefined in a plain browser. */
const native = () => window.__MARCEL_DESKTOP__?.browser ? window.__MARCEL_BROWSER__ : undefined;

export function initBrowser(helpers) {
  x = helpers;
  window.addEventListener('marcel:browser', e => onNative(e.detail || {}));
  // After a reload of the interface the app may still show a page: take it away, then ask what exists.
  const hello = () => { const n = native(); if (n) { n.place(null, null); n.tabs(); sendTheme(); } };
  if (window.__MARCEL_DESKTOP__?.ready) window.__MARCEL_DESKTOP__.ready.then(hello);
}
export const browserOpen = () => !!view;

// ---------- Colors: Chromium takes the theme of the organization on show ----------

let theme = null, themeTimer = 0;
/** Called by app.js each time a theme applies (also while a theme is previewed in the settings), with its
 *  colors (`v` of resolveTheme). Chromium gets a theme of its own made from them. */
export function browserTheme(dark, v) {
  const colors = {};
  for (const k of ['bg', 'deck', 'deck2', 'sunken', 'line', 'text', 'muted', 'accent']) { const c = hexOf(v?.[k]); if (c) colors[k] = c; }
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
}
const tabsOf = base => { const l = prefs(base).tabs; return Array.isArray(l) && l.length ? l : [1]; };
const tabOf = base => { const l = tabsOf(base), n = prefs(base).tab; return l.includes(n) ? n : l[0]; };
/** The name of a tab: the one the user gave, else the title of its page, else "Onglet n". */
const nameOf = (base, n) => prefs(base).names?.[n] || pages.get(tid(base, n))?.title?.trim().slice(0, 60) || t('Onglet {n}', { n });
/** A tab that the app or Claude opened joins the list of its session. */
function listTab(id) {
  const base = baseOf(id), n = numOf(id), list = tabsOf(base);
  if (list.includes(n) || !known(base)) return false;
  setPrefs(base, { tabs: [...list, n].sort((a, b) => a - b) });
  return true;
}
let fresh = 0;

function paintTabs() {
  if (!view) return;
  const base = view.base, box = $('.wv-tabs', view.el), list = tabsOf(base), on = tabOf(base);
  box.innerHTML = `<span class="term-tablist" role="tablist">${list.map(n => `<span class="term-tab${n === on ? ' on' : ''}${n === fresh ? ' new' : ''}${pages.get(tid(base, n))?.loading ? ' busy' : ''}" data-n="${n}">
      <button type="button" class="tt-name" role="tab" aria-selected="${n === on}" tabindex="${n === on ? 0 : -1}"><i class="tt-dot"></i><span></span></button>${n === on ? `<button type="button" class="tt-btn" data-a="rename">${x.ico('pencil-simple')}</button>` : ''}<button type="button" class="tt-btn" data-a="close">${x.ico('x')}</button>
    </span>`).join('')}</span>${list.length < MAX_TABS ? `<button type="button" class="ibtn sm tt-add" data-a="new">${x.ico('plus')}</button>` : ''}`;
  box.querySelectorAll('.term-tab').forEach((tab, i) => {
    const n = +tab.dataset.n, name = nameOf(base, n), sel = $('.tt-name', tab);
    $('span', sel).textContent = name;
    sel.dataset.tip = name;
    sel.onclick = () => selectTab(n);
    sel.ondblclick = () => renameTab(n);
    sel.onkeydown = e => {
      if (e.key === 'F2') { e.preventDefault(); e.stopPropagation(); return renameTab(n); }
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
  if (add) { add.setAttribute('aria-label', t('Nouvel onglet')); add.dataset.tip = t('Nouvel onglet'); add.onclick = addTab; }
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

/** Shows the tab that the preferences name: its page, or the empty tab with its address field. */
function show(focusTab = false) {
  const el = view.el;
  view.sid = tid(view.base, tabOf(view.base));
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
  else if (!live && !view.off) {
    // An empty tab offers its last address again (the pages do not outlive the app).
    const go = $('.wv-go input', el);
    go.value = prefs(view.base).urls?.[tabOf(view.base)] || '';
    go.focus({ preventScroll: true }); go.select();
  }
}
function selectTab(n, focusTab = false) {
  if (!tabsOf(view.base).includes(n)) return;
  setPrefs(view.base, { tab: n });
  show(focusTab);
}
function addTab() {
  const list = tabsOf(view.base);
  if (list.length >= MAX_TABS) return;
  let n = 1; while (list.includes(n)) n++;
  setPrefs(view.base, { tabs: [...list, n], tab: n });
  fresh = n; show(); fresh = 0;
}
/** Removes a tab. `kill` also closes its page in the app (the user closed it here); without it the page is already gone. */
function dropTab(base, n, kill = false) {
  const list = tabsOf(base);
  if (!list.includes(n)) return;
  const id = tid(base, n);
  if (kill) { native()?.close(id); pages.delete(id); }
  const names = { ...prefs(base).names }, urls = { ...prefs(base).urls }; delete names[n]; delete urls[n];
  if (list.length < 2) {
    // The only tab: it stays, empty. When the user closed it, the view closes too.
    setPrefs(base, { tabs: [1], tab: 1, names: {}, urls: kill ? {} : prefs(base).urls });
    if (view?.base === base) { if (kill) closeBrowser(); else show(); }
    return;
  }
  const rest = list.filter(v => v !== n);
  setPrefs(base, { tabs: rest, tab: tabOf(base) === n ? rest[Math.max(0, list.indexOf(n) - 1)] : tabOf(base), names, urls });
  if (view?.base === base) show();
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
    if (el && !stage.contains(el)) return true;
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
  const key = JSON.stringify(want);
  if (key === sync.last) return;
  sync.last = key;
  n.place(want?.tab ?? null, want?.room ?? null, null, want?.tools ?? null, want ? orgOf(baseOf(want.tab)) : null);
}
const box = r => [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
/** Chromium shows a new window (a page, the developer tools) a moment after it exists, and repaints them all
 *  when its colors change: it can leave them hidden. The view places them again a few times. */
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
  dock.querySelectorAll('button').forEach(d => { const sel = d.dataset.v === view.dock; d.classList.toggle('on', sel); d.setAttribute('aria-checked', String(sel)); });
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
    if (asked.tries++ >= 4) { stopAsk(); if (view) paintTools(); return; }
    n.devtools('open', tab);
    asked.timer = setTimeout(ask, 1500);   // a page that just opened has no tools yet: ask again
  };
  ask();
  paintTools();
}
function stopAsk() { if (asked) clearTimeout(asked.timer); asked = null; }

// ---------- The empty tab ----------

/** The pages this session or organization had: one press opens one again. */
function paintRecent() {
  const p = prefs(view.base), list = [...(Array.isArray(p.recent) ? p.recent : []), ...Object.values(p.urls || {})];
  const hosts = new Map();
  for (const u of list) if (typeof u === 'string' && cleanUrl(u)) { const host = new URL(u).host; if (!hosts.has(host)) hosts.set(host, u); }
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
  native()?.place(view.sid, box($('.wv-room', view.el).getBoundingClientRect()), url, null, orgOf(view.base));
}

// ---------- The view ----------

/** An address typed by a person: "example.com" gets https. Returns '' when it is not a web address. */
function cleanUrl(input) {
  let s = String(input || '').trim();
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = (/^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(s) ? 'http://' : 'https://') + s;
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname && !/\s/.test(input.trim()) && !(u.port === location.port && ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(u.hostname)) ? u.href : '';
  } catch { return ''; }
}

/** Opens the browser view of a session, or of an organization ("org:<org>", with its name as `title`), over the panes. */
export function openBrowser(base, { title } = {}) {
  const s = x.state.sessions.get(base);
  if (!s && !base.startsWith('org:')) return;
  title ??= s?.title || '';
  x.beforeView?.();
  if (view) closeBrowser();
  const off = !native();
  const el = x.h(`<section class="webview" id="webView" aria-label="${t('Navigateur intégré')}${title ? ' — ' + x.esc(title) : ''}">
    <header class="wv-bar">
      <div class="wv-tabs term-tabs"></div>
      <div class="wv-tools">
        <div class="wv-dock" role="radiogroup" aria-label="${t('Position de la console')}" hidden>${DOCKS.map(([v, label, turn]) => `<button type="button" role="radio" data-v="${v}" aria-label="${t(label)}" data-tip="${t(label)}" style="--turn:${turn}deg">${x.ico('square-half-bottom')}</button>`).join('')}</div>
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
            <form class="wv-go">${x.ico('magnifying-glass')}<input type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go" aria-label="${t('Adresse de la page')}" placeholder="exemple.com"><button type="submit" class="btn accent">${t('Ouvrir')}</button></form>
            <div class="wv-recent" role="group" aria-label="${t('Pages récentes')}" hidden></div>
            <p></p>
          </div>
        </div>
        <div class="wv-split" role="separator" tabindex="0" aria-valuemin="${SHARE_MIN * 100}" aria-valuemax="${SHARE_MAX * 100}" aria-label="${t('Taille de la console')}" data-tip="${t('Glisser pour changer la taille')}" hidden></div>
        <div class="wv-console" hidden><div class="wv-wait">${x.ico('bug-beetle')}<i></i><i></i><i></i></div></div>
      </div>
    </div>
  </section>`);
  view = { el, base, sid: tid(base, tabOf(base)), off, dock: prefs(base).dock || 'bottom' };
  $('.wv-empty h2', el).textContent = off ? t('Navigateur intégré') : t('Ouvrir une page');
  $('.wv-empty p', el).textContent = off
    ? t("Le navigateur intégré fait partie de l'application Marcel Deck pour macOS. Il n'est pas disponible ici.")
    : t("Saisissez une adresse, ou demandez à Claude d'ouvrir une page. Vos connexions aux sites restent dans le deck, à part de votre navigateur.");
  $('.wv-go', el).hidden = off;

  $('[data-a=close]', el).onclick = closeBrowser;
  $('[data-a=note]', el).onclick = () => { $('.wv-note', el).hidden = true; resync(); };
  const go = $('.wv-go input', el);
  $('.wv-go', el).onsubmit = e => {
    e.preventDefault();
    const url = cleanUrl(go.value);
    if (!url) return x.toast(t("Cette adresse ne s'ouvre pas dans le navigateur intégré."), 'error');
    openUrl(url);
    go.value = '';
  };
  $('[data-a=tools]', el).onclick = toggleTools;
  $('.wv-dock', el).querySelectorAll('button').forEach(d => { d.onclick = () => { view.dock = d.dataset.v; setPrefs(base, { dock: view.dock }); paintTools(); }; });
  initSplit(el);
  el.addEventListener('keydown', e => { if (e.key === 'Escape' && !document.querySelector('.scrim, .popover')) { e.stopPropagation(); closeBrowser(); } });

  document.getElementById('app').append(el);
  document.getElementById('app').classList.add('web-on');
  document.getElementById('stage').inert = true;
  // The page follows its room: a resized window, the side panel that opens, a dialog that comes over it.
  view.ro = new ResizeObserver(sync);
  for (const part of ['.wv-room', '.wv-console']) view.ro.observe($(part, el));
  view.timer = setInterval(sync, 120);
  show();
  if (off) $('[data-a=close]', el).focus({ preventScroll: true });
}

export function closeBrowser() {
  if (!view) return;
  view.ro?.disconnect();
  clearInterval(view.timer);
  stopAsk();
  if (toolsOf) native()?.devtools('close', toolsOf);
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
  if (m.type === 'tabs' || m.type === 'opened' || (m.type === 'state' && m.loading === false)) resync();
  if (m.type === 'tabs') {
    pages.clear();
    for (const p of m.tabs || []) { pages.set(p.tab, { url: p.url || '', title: p.title || '', loading: !!p.loading }); listTab(p.tab); }
    if (view) show();
  } else if (m.type === 'opened' || m.type === 'state') {
    const had = pages.has(id), was = pages.get(id);
    pages.set(id, { url: m.url ?? was?.url ?? '', title: m.title ?? was?.title ?? '', loading: m.type === 'opened' ? true : !!m.loading });
    listTab(id);
    if (m.url && known(base) && prefs(base).urls?.[numOf(id)] !== m.url) {
      // The last address of each tab, and the last sites of the session (they outlive their tabs).
      // The pages of Chrome (settings, history…) are not sites.
      const site = u => { try { return new URL(u).host; } catch { return u; } }, old = Array.isArray(prefs(base).recent) ? prefs(base).recent : [];
      const recent = /^https?:/.test(m.url) ? [m.url, ...old.filter(u => site(u) !== site(m.url))].slice(0, 6) : old;
      setPrefs(base, { urls: { ...prefs(base).urls, [numOf(id)]: m.url }, recent });
    }
    if (m.select && known(base)) setPrefs(base, { tab: numOf(id) });
    if (view?.base !== base) return;
    if (!had || m.select) return show();
    // The title of the page names its tab, unless the user is typing a name.
    if (!view.el.querySelector('.tt-input')) paintTabs();
    if (id === view.sid) $('.wv-load', view.el).hidden = !pages.get(id).loading;
  } else if (m.type === 'closed') {
    if (asked?.tab === id) stopAsk();
    if (!pages.delete(id)) return;
    if (tabsOf(base).length > 1) dropTab(base, numOf(id));
    else if (view?.base === base) show();
  } else if (m.type === 'google-refused') {
    // The page covers the toasts: the note goes above it, in the view.
    const text = t('Google refuse la connexion dans les navigateurs intégrés aux applications. Connectez-vous à ce site avec une autre méthode, ou ouvrez-le dans votre navigateur.');
    const note = view?.base === base && $('.wv-note', view.el);
    if (!note) return x.toast(text, 'error');
    $('span', note).textContent = text;
    note.hidden = false;
    resync();
  } else if (m.type === 'devtools') {
    if (m.open) { toolsOf = id; if (asked?.tab === id) stopAsk(); } else if (toolsOf === id) toolsOf = '';
    if (view) paintTools();
    if (m.open) resync();
  }
}

/** `browser.*` messages from the server: Claude used the browser of a session. */
export function onBrowserMessage(m) {
  if (m.type !== 'browser.used' || !x) return;
  if (listTab(tid(m.sessionId, m.tab || 1)) && view?.base === m.sessionId) paintTabs();
  x.noteUsed?.(m.sessionId);
}
