// Marcel Deck — the built-in browser view: the pages of a session, or of an organization, shown live, in tabs.
// The server drives the browser (server/browser.mjs) and sends pictures of the page; this view sends back the
// clicks, the wheel and the keys. app.js passes its helpers in `x` (no globals shared between modules).

import { t } from './i18n.js';

let x;
let view = null;   // { el, base, sid, w, h, url }: `base` is a session id or "org:<org>", `sid` the id of the tab on show

export function initBrowser(helpers) { x = helpers; }
export const browserOpen = () => !!view;

const $ = (s, el) => el.querySelector(s);
const send = msg => x.send({ ...msg, sessionId: view.sid });

// ---------- Tabs: several pages for the same session or organization (the same form as the terminals) ----------

// The first tab has the id of the session or "org:<org>"; the others are "<id>~2" … "<id>~8" (the server knows this form).
const MAX_TABS = 8;
const baseOf = id => id.replace(/~[2-8]$/, '');
const numOf = id => +(/~([2-8])$/.exec(id)?.[1] || 1);
const tid = (base, n) => n > 1 ? `${base}~${n}` : base;
const prefs = base => x.state.ui.web?.[base] || {};
function setPrefs(base, patch) {
  const all = x.state.ui.web ||= {};
  all[base] = { ...all[base], ...patch };
  x.saveUi();
}
const tabsOf = base => { const l = prefs(base).tabs; return Array.isArray(l) && l.length ? l : [1]; };
const tabOf = base => { const l = tabsOf(base), n = prefs(base).tab; return l.includes(n) ? n : l[0]; };
const titles = new Map();   // tab id -> the title of its page, as last heard
/** The name of a tab: the one the user gave, else the title of its page, else "Onglet n". */
const nameOf = (base, n) => prefs(base).names?.[n] || titles.get(tid(base, n)) || t('Onglet {n}', { n });
let fresh = 0;

function paintTabs() {
  if (!view) return;
  const base = view.base, box = $('.wv-tabs', view.el), list = tabsOf(base), on = tabOf(base);
  box.innerHTML = `<span class="term-tablist" role="tablist">${list.map(n => `<span class="term-tab${n === on ? ' on' : ''}${n === fresh ? ' new' : ''}" data-n="${n}">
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
    if (view?.base === base) { paintTabs(); if (save !== null) view.el.querySelector('.tt-name[aria-selected=true]')?.focus(); }
  };
  input.onkeydown = e => {
    e.stopPropagation();   // the app's shortcuts do not see what is typed here
    if (e.key === 'Enter') { e.preventDefault(); end(true); }
    else if (e.key === 'Escape') { e.preventDefault(); end(false); }
  };
  input.onblur = () => end(true);
}

/** Shows the tab that the preferences name: the view leaves the page it showed and asks for the other one. */
function show(focusTab = false) {
  const el = view.el, id = tid(view.base, tabOf(view.base));
  if (id !== view.sid) {
    x.send({ type: 'browser.close', sessionId: view.sid });
    view.sid = id; view.url = ''; view.typing = false;
    $('.wv-screen img', el).hidden = true; $('.wv-empty', el).hidden = false; $('.wv-load', el).hidden = true;
    $('.wv-url input', el).value = '';
    if (!view.off) send({ type: 'browser.open', ...room() });
  }
  paintTabs();
  if (focusTab) el.querySelector('.tt-name[aria-selected=true]')?.focus();
  else if (!view.off) $('.wv-url input', el).focus({ preventScroll: true });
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
/** Removes a tab. `kill` also closes its page on the server (the user closed it here); without it the server already did. */
function dropTab(base, n, kill = false) {
  const list = tabsOf(base);
  if (!list.includes(n)) return;
  const id = tid(base, n);
  if (kill) x.send({ type: 'browser.kill', sessionId: id });
  titles.delete(id);
  const names = { ...prefs(base).names }; delete names[n];
  if (list.length < 2) {
    // The only tab: the browser closes. The next opening starts on an empty page.
    setPrefs(base, { tabs: [1], tab: 1, names: {} });
    if (view?.base === base) { view.sid = ''; closeBrowser(); }
    return;
  }
  const rest = list.filter(v => v !== n);
  setPrefs(base, { tabs: rest, tab: tabOf(base) === n ? rest[Math.max(0, list.indexOf(n) - 1)] : tabOf(base), names });
  if (view?.base === base) { if (view.sid === id) view.sid = ''; show(); }
}
/** The room for the page, in CSS pixels. */
const room = () => { const st = $('.wv-stage', view.el); return { w: st.clientWidth, h: st.clientHeight }; };

/** Opens the browser view of a session, or of an organization ("org:<org>", with its name as `title`), over the panes. */
export function openBrowser(base, { title } = {}) {
  const s = x.state.sessions.get(base);
  if (!s && !base.startsWith('org:')) return;
  title ??= s?.title || '';
  x.beforeView?.();
  if (view) closeBrowser();
  const off = x.state.info?.browser === false;
  const el = x.h(`<section class="webview" id="webView" aria-label="${t('Navigateur intégré')}">
    <header class="wv-head">
      <div class="wv-title"><h1>${t('Navigateur')}</h1><span class="wv-s">${x.esc(title)}</span></div>
      <button class="ibtn wv-close" data-a="close" aria-label="${t('Revenir aux sessions')}" data-tip="${t('Revenir aux sessions')}">${x.ico('x')}</button>
      <div class="wv-bar">
        <button class="ibtn" data-a="back" aria-label="${t('Page précédente')}" data-tip="${t('Page précédente')}">${x.ico('arrow-left')}</button>
        <button class="ibtn" data-a="forward" aria-label="${t('Page suivante')}" data-tip="${t('Page suivante')}">${x.ico('arrow-right')}</button>
        <button class="ibtn" data-a="reload" aria-label="${t('Actualiser')}" data-tip="${t('Actualiser')}">${x.ico('arrow-clockwise')}</button>
        <form class="wv-url"><span class="wv-load" hidden></span><input class="field-input" type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go" aria-label="${t('Adresse de la page')}" placeholder="${t('Adresse')}"></form>
      </div>
    </header>
    <div class="wv-tabs term-tabs"></div>
    <div class="wv-stage">
      <div class="wv-screen" tabindex="0" role="application" aria-label="${t('Page affichée. Cliquez pour agir dans la page.')}">
        <img alt="" draggable="false" hidden>
        <div class="wv-empty">${x.ico('globe-hemisphere-west', 'duotone')}<p></p></div>
      </div>
    </div>
    <form class="wv-type">
      <input class="field-input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="send" aria-label="${t('Texte à saisir dans la page')}" placeholder="${t('Texte à saisir dans la page')}">
      <button type="button" class="ibtn" data-a="mask" aria-pressed="false" aria-label="${t('Masquer la saisie')}" data-tip="${t('Masquer la saisie')}">${x.ico('eye')}</button>
      <button type="submit" class="btn">${t('Saisir')}</button>
      <button type="button" class="btn ghost" data-a="enter">${t('Entrée')}</button>
    </form>
  </section>`);
  view = { el, base, sid: tid(base, tabOf(base)), w: 1280, h: 800, url: '', off };
  const screen = $('.wv-screen', el), img = $('img', screen), url = $('.wv-url input', el), type = $('.wv-type input', el);
  $('.wv-empty p', el).textContent = off
    ? t("Le navigateur intégré n'est pas disponible ici. Il lui faut Google Chrome ou Microsoft Edge sur cette machine ; il ne fonctionne pas avec Docker.")
    : t("Saisissez une adresse, ou demandez à Claude d'ouvrir une page. Vos connexions aux sites restent dans le deck, à part de votre navigateur.");

  $('[data-a=close]', el).onclick = closeBrowser;
  $('[data-a=back]', el).onclick = () => send({ type: 'browser.back' });
  $('[data-a=forward]', el).onclick = () => send({ type: 'browser.forward' });
  $('[data-a=reload]', el).onclick = () => send({ type: 'browser.reload' });
  $('.wv-url', el).onsubmit = e => { e.preventDefault(); const v = url.value.trim(); view.typing = false; if (v) { send({ type: 'browser.nav', url: v }); screen.focus({ preventScroll: true }); } };
  url.onfocus = () => url.select();
  // An address being typed is not replaced by the one of the page.
  url.oninput = () => { view.typing = true; };
  url.onblur = () => { if (view) view.typing = false; };

  // The text row: the only way to type on a touch screen, and the way to paste.
  const mask = $('[data-a=mask]', el);
  mask.onclick = () => { const on = type.type !== 'password'; type.type = on ? 'password' : 'text'; mask.setAttribute('aria-pressed', String(on)); mask.innerHTML = x.ico(on ? 'eye-slash' : 'eye'); };
  $('.wv-type', el).onsubmit = e => { e.preventDefault(); if (type.value) { send({ type: 'browser.text', text: type.value }); type.value = ''; } else send({ type: 'browser.press', key: 'Enter' }); };
  $('[data-a=enter]', el).onclick = () => send({ type: 'browser.press', key: 'Enter' });

  // A point of the picture, in pixels of the page.
  const at = e => {
    const r = img.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const px = (e.clientX - r.left) / r.width * view.w, py = (e.clientY - r.top) / r.height * view.h;
    return px < 0 || py < 0 || px > view.w || py > view.h ? null : { x: Math.round(px), y: Math.round(py) };
  };
  // A click is a press and a release at the same place. A finger that moves scrolls the page.
  let down = null;
  screen.onpointerdown = e => { if (e.button !== 0 || img.hidden) return; down = { x: e.clientX, y: e.clientY, lastY: e.clientY, lastX: e.clientX, moved: false, touch: e.pointerType !== 'mouse' }; screen.setPointerCapture?.(e.pointerId); screen.focus({ preventScroll: true }); };
  screen.onpointermove = e => {
    if (!down) return;
    if (!down.moved && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 8) down.moved = true;
    if (down.moved && down.touch) {
      const p = at(e), r = img.getBoundingClientRect();
      if (p) queueWheel(p, (down.lastX - e.clientX) / r.width * view.w, (down.lastY - e.clientY) / r.height * view.h);
      down.lastX = e.clientX; down.lastY = e.clientY;
    }
  };
  screen.onpointerup = e => { const d = down; down = null; if (!d || d.moved) return; const p = at(e); if (p) send({ type: 'browser.click', ...p }); };
  screen.onpointercancel = () => { down = null; };
  let wheel = null;
  const queueWheel = (p, dx, dy) => {
    if (wheel) { wheel.dx += dx; wheel.dy += dy; return; }
    wheel = { ...p, dx, dy };
    setTimeout(() => { const w = wheel; wheel = null; if (view) send({ type: 'browser.wheel', x: w.x, y: w.y, dx: Math.round(w.dx), dy: Math.round(w.dy) }); }, 50);
  };
  screen.addEventListener('wheel', e => { const p = at(e); if (!p) return; e.preventDefault(); queueWheel(p, e.deltaX, e.deltaY); }, { passive: false });
  let hover = 0;
  screen.addEventListener('mousemove', e => { if (down || img.hidden || Date.now() - hover < 80) return; const p = at(e); if (p) { hover = Date.now(); send({ type: 'browser.move', ...p }); } });

  // Keys go to the page while the picture has the focus. Escape too: the close button leaves the view.
  const KEYS = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);
  screen.onkeydown = e => {
    if (img.hidden || e.isComposing) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); send({ type: 'browser.press', key: 'ControlOrMeta+a' }); }
    else if (mod || e.altKey) return;   // the shortcuts of the deck and of the system stay theirs (paste arrives as a paste event)
    else if (e.key.length === 1) { e.preventDefault(); send({ type: 'browser.text', text: e.key }); }
    else if (KEYS.has(e.key)) { e.preventDefault(); e.stopPropagation(); send({ type: 'browser.press', key: (e.shiftKey && e.key === 'Tab' ? 'Shift+' : '') + e.key }); }
  };
  screen.onpaste = e => { const text = e.clipboardData?.getData('text/plain'); if (text) { e.preventDefault(); send({ type: 'browser.text', text: text.slice(0, 2000) }); } };
  el.addEventListener('keydown', e => { if (e.key === 'Escape' && !screen.contains(e.target) && !document.querySelector('.scrim, .popover')) { e.stopPropagation(); closeBrowser(); } });

  document.getElementById('app').append(el);
  document.getElementById('app').classList.add('web-on');
  document.getElementById('stage').inert = true;
  paintTabs();
  if (!off) {
    send({ type: 'browser.open', ...room() });
    // The page follows the room of the view: a turned phone, a resized window, the keyboard of a tablet.
    let timer = 0, last = JSON.stringify(room());
    view.ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => { if (!view) return; const r = room(), k = JSON.stringify(r); if (k !== last && r.w > 0 && r.h > 0) { last = k; send({ type: 'browser.size', ...r }); } }, 250);
    });
    view.ro.observe($('.wv-stage', el));
  }
  (off ? $('[data-a=close]', el) : url).focus({ preventScroll: true });
}

export function closeBrowser() {
  if (!view) return;
  if (view.sid) x.send({ type: 'browser.close', sessionId: view.sid });
  view.ro?.disconnect();
  view.el.remove(); view = null;
  document.getElementById('stage').inert = false;
  document.getElementById('app').classList.remove('web-on');
}

/** The socket is back: ask for the page again. */
export function onBrowserSocket() { if (view?.sid && x.state.info?.browser !== false) send({ type: 'browser.open', ...room() }); }

/** `browser.*` messages from the server. */
export function onBrowserMessage(m) {
  if (m.type === 'browser.used') {
    // Claude works in a tab that this deck does not list yet: it appears.
    const n = m.tab || 1, list = tabsOf(m.sessionId);
    if (!list.includes(n) && x.state.sessions.has(m.sessionId)) { setPrefs(m.sessionId, { tabs: [...list, n].sort((a, b) => a - b) }); if (view?.base === m.sessionId) paintTabs(); }
    return x.noteUsed?.(m.sessionId);
  }
  if (m.type === 'browser.gone') return dropTab(baseOf(String(m.sessionId)), numOf(String(m.sessionId)));
  if (!view || m.sessionId !== view.sid) return;
  const el = view.el, img = $('.wv-screen img', el), empty = $('.wv-empty', el);
  if (m.type === 'browser.frame') {
    img.src = 'data:image/jpeg;base64,' + m.data;
    if (view.url) { img.hidden = false; empty.hidden = true; }
  } else if (m.type === 'browser.state') {
    if (m.closed) { img.hidden = true; empty.hidden = false; view.url = ''; $('.wv-load', el).hidden = true; return; }
    view.w = m.width || view.w; view.h = m.height || view.h; view.url = m.url || '';
    // The title of the page names its tab, unless the user named it.
    const was = titles.get(view.sid) || '', now = m.url ? String(m.title || '').trim().slice(0, 60) : '';
    if (now !== was) { if (now) titles.set(view.sid, now); else titles.delete(view.sid); if (!el.querySelector('.tt-input')) { const lab = el.querySelector('.term-tab.on .tt-name'); if (lab && !prefs(view.base).names?.[numOf(view.sid)]) { const name = nameOf(view.base, numOf(view.sid)); $('span', lab).textContent = name; lab.dataset.tip = name; lab.parentElement.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } } }
    const url = $('.wv-url input', el);
    if (!view.typing) { const sel = document.activeElement === url && url.value !== view.url; url.value = view.url; if (sel) url.select(); }
    $('.wv-load', el).hidden = !m.loading;
    $('.wv-screen', el).style.setProperty('--r', String(view.w / view.h));
    img.hidden = !view.url; empty.hidden = !!view.url;
  } else if (m.type === 'browser.error') {
    x.toast(m.code === 'url' ? t("Cette adresse ne s'ouvre pas dans le navigateur intégré.")
      : m.code === 'missing' ? t("Aucun navigateur trouvé sur cette machine. Installez Google Chrome ou Microsoft Edge.")
        : m.code === 'start' ? t("Le navigateur intégré n'a pas démarré.") : t("La page n'a pas répondu. Réessayez."), 'error');
  }
}

/** The view shows this session or organization. */
export const browserBase = () => view?.base || '';
