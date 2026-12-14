// Marcel Deck — terminal of a session: the user's shell, in a dock between the transcript and the composer.
// The shell runs on the server (server/terminal.mjs); this module shows it with xterm.js, loaded on first use.
// One xterm instance per session, kept for the life of the page: when app.js rebuilds a pane, the instance's
// element moves into the new dock, so the scrollback and the screen stay as they are.
// app.js passes its helpers in `x` (no globals shared between modules).

import { t } from './i18n.js';
import { isMac } from './keys.js';

let x;
/** session id -> { sid, host, term, fit, gen, got, status, code, signal, shell, joined, dock, wantFocus } */
const terms = new Map();
let lib = null;          // promise of { Terminal, FitAddon }

const MIN_H = 120;       // lowest dock, in px
const MIN_BODY = 72;     // what stays of the transcript above the dock
const DEFAULT_H = 260;
const MAX_COLS = 500, MAX_ROWS = 300;   // same limits as the server
const CHUNK = 32768;     // characters per `term.input` message

const $ = (s, el) => el.querySelector(s);
const clamp = (v, a, b) => Math.min(Math.max(v, a), b);
const panesOf = sid => [...document.querySelectorAll('.pane[data-sid]')].filter(p => p.dataset.sid === sid);

/** The app shortcut that opens the terminal: Alt+T, by key position (same place on every keyboard layout). */
export const termKey = e => e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyT';

const prefs = sid => x.state.ui.term?.[sid] || {};
function setPrefs(sid, patch) {
  const all = x.state.ui.term ||= {};
  all[sid] = { ...all[sid], ...patch };
  x.saveUi();
}
function wsSend(msg) {
  const ws = x.state.ws;
  if (ws?.readyState !== 1) return false;
  ws.send(JSON.stringify(msg));
  return true;
}

export function initTerminal(helpers) {
  x = helpers;
  // The organization theme sets its colours on <html>: follow every change, the live preview in the settings included.
  let last = '';
  new MutationObserver(() => {
    const key = themeKey();
    if (key === last) return;
    last = key;
    const theme = buildTheme();
    for (const T of terms.values()) if (T.term) T.term.options.theme = theme;
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
}

// ---------- Colours ----------

const cx = document.createElement('canvas').getContext('2d');
/** Any CSS colour -> [r, g, b]. */
function rgb(css) {
  cx.fillStyle = '#000'; cx.fillStyle = css;
  const v = cx.fillStyle;
  return v[0] === '#' ? [1, 3, 5].map(i => parseInt(v.slice(i, i + 2), 16)) : v.match(/[\d.]+/g).slice(0, 3).map(Number);
}
const hex = c => '#' + c.map(n => Math.round(clamp(n, 0, 255)).toString(16).padStart(2, '0')).join('');
const mix = (a, b, k) => a.map((n, i) => n + (b[i] - n) * k);
const lum = c => { const [r, g, b] = c.map(n => { n /= 255; return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const contrast = (a, b) => { const la = lum(a), lb = lum(b); return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05); };
/** Moves a colour away from the background until text in that colour is readable on it. */
function readable(c, bg, min = 4.5) {
  const pole = lum(bg) < 0.5 ? [255, 255, 255] : [0, 0, 0];
  let out = c;
  for (let k = 0.04; contrast(out, bg) < min && k <= 1; k += 0.04) out = mix(c, pole, k);
  return out;
}

const VARS = ['sunken', 'text', 'muted', 'accent', 'accent2', 'err', 'done', 'wait', 'line2'];
const readVars = () => { const cs = getComputedStyle(document.documentElement); return Object.fromEntries(VARS.map(k => [k, cs.getPropertyValue('--' + k).trim()])); };
const themeKey = () => Object.values(readVars()).join('|');

/**
 * The xterm theme, from the colours of the organization theme. Red, green and yellow are the theme's own state colours;
 * blue, magenta and cyan keep their hue in every theme. Each text colour is moved until it reads on the terminal
 * background (contrast of 4.5 or more), on dark themes and on the light one.
 */
export function buildTheme() {
  const v = readVars();
  if (!v.sunken || !v.text) return {};
  const bg = rgb(v.sunken), fg = rgb(v.text), dark = lum(bg) < 0.5;
  const white = [255, 255, 255], black = [0, 0, 0];
  const base = {
    red: rgb(v.err), green: rgb(v.done), yellow: rgb(v.wait),
    blue: rgb(dark ? 'hsl(218 92% 72%)' : 'hsl(224 78% 46%)'),
    magenta: rgb(dark ? 'hsl(292 82% 76%)' : 'hsl(292 62% 40%)'),
    cyan: rgb(dark ? 'hsl(187 82% 62%)' : 'hsl(190 92% 30%)'),
  };
  const out = {
    background: hex(bg), foreground: hex(fg), cursor: hex(rgb(v.accent)), cursorAccent: hex(bg),
    selectionBackground: hex(rgb(v.accent)) + (dark ? '59' : '40'), selectionInactiveBackground: hex(rgb(v.muted)) + '40',
    scrollbarSliderBackground: hex(fg) + '26', scrollbarSliderHoverBackground: hex(fg) + '40', scrollbarSliderActiveBackground: hex(fg) + '59',
    // Black is the dark end of the palette: programs use it as a background. xterm's minimumContrastRatio keeps black text readable.
    black: hex(dark ? mix(bg, black, 0.35) : fg),
    white: hex(readable(dark ? mix(fg, bg, 0.14) : mix(bg, fg, 0.45), bg)),
    brightBlack: hex(readable(rgb(v.muted), bg)),
    brightWhite: hex(dark ? mix(fg, white, 0.6) : readable(mix(bg, fg, 0.62), bg)),
  };
  for (const [name, c] of Object.entries(base)) {
    out[name] = hex(readable(c, bg));
    out['bright' + name[0].toUpperCase() + name.slice(1)] = hex(readable(dark ? mix(c, white, 0.28) : mix(c, black, 0.18), bg));
  }
  return out;
}

// ---------- xterm, loaded on first use ----------

function loadLib() {
  lib ||= (async () => {
    const css = href => new Promise((ok, no) => {
      const l = document.createElement('link');
      l.rel = 'stylesheet'; l.href = href; l.onload = ok; l.onerror = () => no(new Error(href));
      document.head.append(l);
    });
    const [core, fit] = await Promise.all([
      import('/vendor/xterm/lib/xterm.mjs'), import('/vendor/xterm-fit/addon-fit.mjs'),
      css('/vendor/xterm/css/xterm.css'), css('/vendor/jetbrains-mono/latin-700.css').catch(() => {}),
    ]);
    // The cell size is measured once, at open: the font must be there before.
    await Promise.all([document.fonts.load('13px "JetBrains Mono"'), document.fonts.load('bold 13px "JetBrains Mono"')]).catch(() => {});
    return { Terminal: core.Terminal, FitAddon: fit.FitAddon };
  })();
  lib.catch(() => { lib = null; });
  return lib;
}

// ---------- Tabs: several shells in the same folder ----------

// The first shell of a session or a folder has its id; the others are "<id>~2" … "<id>~8" (the server knows this form).
const MAX_TABS = 8;
const baseOf = id => id.replace(/~\d$/, '');
const tid = (base, n) => n > 1 ? `${base}~${n}` : base;
const tabsOf = base => { const l = prefs(base).tabs; return Array.isArray(l) && l.length ? l : [1]; };
const tabOf = base => { const l = tabsOf(base), n = prefs(base).tab; return l.includes(n) ? n : l[0]; };
/** The terminal of the tab on show. */
const cur = base => terms.get(tid(base, tabOf(base)));
let fresh = 0;       // number of the tab just added: it gets the entrance animation
let fview = null;   // the view of the terminals of an organization or a space: { id, el, card }

/** Puts the shell of the active tab in a dock (of a pane, or of a folder window) and paints the tabs. */
function plug(base, dock) {
  const T = entry(tid(base, tabOf(base)));
  for (const n of tabsOf(base)) {
    const o = terms.get(tid(base, n));
    if (o && o !== T && o.dock === dock) { o.dock = null; o.host.remove(); }
  }
  T.dock = dock;
  const view = $('.term-view', dock);
  if (T.host.parentElement !== view) {
    view.prepend(T.host);
    if (x.motionOn()) { T.host.classList.remove('swap'); void T.host.offsetWidth; T.host.classList.add('swap'); }
  }
  paintTabs(base, dock);
  paint(T);
  return T;
}

const nameOf = (base, n) => prefs(base).names?.[n] || t('Terminal {n}', { n });

// What runs in a shell now (a dev server, a watcher…), as the server found it: `x.state.procs`, kept by app.js.
const jobsOf = id => x.state.procs?.find(tm => tm.id === id)?.jobs || [];
const jobLine = j => `${j.cmd.length > 70 ? j.cmd.slice(0, 69) + '…' : j.cmd} (${t('Lancé il y a {time}', { time: x.procDur(j.since) })})`;
/** The mark of a tab that has a job: a beating dot; still and grey for a program the user talks to; the warning colour when the branch moved under it. */
function markTab(tab, base, n) {
  const jobs = jobsOf(tid(base, n)), sel = $('.tt-name', tab), name = nameOf(base, n);
  tab.classList.toggle('run', jobs.length > 0);
  tab.classList.toggle('quiet', jobs.length > 0 && jobs.every(j => j.interactive && !j.ports.length));
  tab.classList.toggle('moved', jobs.some(j => j.moved));
  if (sel) sel.dataset.tip = jobs.length ? `${name} · ${jobs.slice(0, 2).map(jobLine).join(' · ')}${jobs.length > 2 ? ' …' : ''}` : name;
}
/** The processes changed: the tabs on screen and the terminal button of each pane say it. */
export function paintTermProcs() {
  for (const tab of document.querySelectorAll('.term-card .term-tab[data-n]')) {
    const dock = tab.closest('.term-dock, .termview'), base = dock?.closest('.pane')?.dataset.sid || (dock?.id === 'termView' ? fview?.id : null);
    if (base) markTab(tab, base, +tab.dataset.n);
  }
  for (const btn of document.querySelectorAll('.pane[data-sid] .term-btn')) markButton(btn, btn.closest('.pane').dataset.sid);
}
/** The terminal button of a pane: how many processes run in the terminals of the session. Seen also when the terminal is closed. */
function markButton(btn, sid) {
  const jobs = (x.state.procs || []).filter(tm => tm.owner?.sessionId === sid).flatMap(tm => tm.jobs), n = jobs.length;
  let badge = $('.badge', btn);
  if (n && !badge) { badge = x.h('<span class="badge procs-badge" aria-hidden="true"></span>'); btn.append(badge); }
  if (badge) { if (n) badge.textContent = n; else badge.remove(); }
  btn.toggleAttribute('data-busy', n > 0);
  btn.classList.toggle('moved', jobs.some(j => j.moved));
  const label = n > 1 ? t('{n} processus en cours', { n }) : n ? t('1 processus en cours') : '';
  btn.setAttribute('aria-label', n ? `${t('Terminal')} · ${label}` : t('Terminal'));
  btn.dataset.tip = n ? `${t('Terminal de la session')} · ${jobs.slice(0, 2).map(jobLine).join(' · ')}${n > 2 ? ' …' : ''}` : t('Terminal de la session');
}
/** Puts a tab of a terminal on show (the tab of a process). A tab this page does not list yet, opened by Claude or another window, is added. */
export function showTerminalTab(base, n) {
  const list = tabsOf(base);
  if (!Number.isInteger(n) || n < 1 || n > MAX_TABS) return;
  setPrefs(base, list.includes(n) ? { tab: n } : { tabs: [...list, n].sort((a, b) => a - b), tab: n });
  replug(base, { focus: true });
}

/** The tabs of a dock: a name, a pencil that renames the tab on show, a cross that closes the tab and stops its shell. */
function paintTabs(base, dock) {
  const box = $('.term-tabs', dock);
  if (!box) return;
  const list = tabsOf(base), on = tabOf(base);
  box.innerHTML = `<span class="term-tablist" role="tablist">${list.map(n => `<span class="term-tab${n === on ? ' on' : ''}${n === fresh ? ' new' : ''}" data-n="${n}">
      <button type="button" class="tt-name" role="tab" aria-selected="${n === on}" tabindex="${n === on ? 0 : -1}"><i class="tt-dot"></i><span></span></button>${n === on ? `<button type="button" class="tt-btn" data-a="rename">${x.ico('pencil-simple')}</button>` : ''}<button type="button" class="tt-btn" data-a="close">${x.ico('x')}</button>
    </span>`).join('')}</span>${list.length < MAX_TABS ? `<button type="button" class="ibtn sm tt-add" data-a="new">${x.ico('plus')}</button>` : ''}`;
  box.querySelectorAll('.term-tab').forEach((tab, i) => {
    const n = +tab.dataset.n, name = nameOf(base, n), sel = $('.tt-name', tab);
    $('span', sel).textContent = name;
    markTab(tab, base, n);
    sel.onclick = () => selectTab(base, n);
    sel.ondblclick = () => renameTab(base, n, dock);
    sel.onkeydown = e => {
      if (e.key === 'F2') { e.preventDefault(); e.stopPropagation(); return renameTab(base, n, dock); }
      const to = { ArrowRight: list[i + 1], ArrowLeft: list[i - 1], Home: list[0], End: list[list.length - 1] }[e.key];
      if (to === undefined) return;
      e.preventDefault(); e.stopPropagation();
      selectTab(base, to, { focusTab: true });
    };
    const ren = $('[data-a=rename]', tab), close = $('[data-a=close]', tab);
    if (ren) { const l = t('Renommer « {name} »', { name }); ren.setAttribute('aria-label', l); ren.dataset.tip = t('Renommer'); ren.onclick = () => renameTab(base, n, dock); }
    const l = t('Fermer « {name} »', { name });
    close.setAttribute('aria-label', l); close.dataset.tip = t("Fermer ce terminal : son shell s'arrête"); close.onclick = () => closeTab(base, n);
  });
  const add = $('[data-a=new]', box);
  if (add) { add.setAttribute('aria-label', t('Nouveau terminal')); add.dataset.tip = t('Nouveau terminal'); add.onclick = () => addTab(base); }
}

/** The name of a tab becomes a field. Enter or leaving the field saves, Escape cancels. An empty name gives back "Terminal n". */
function renameTab(base, n, dock) {
  const tab = dock.querySelector(`.term-tab[data-n="${n}"]`);
  if (!tab || $('input', tab)) return;
  const input = x.h(`<input class="tt-input" type="text" maxlength="24" autocomplete="off" spellcheck="false">`);
  input.value = nameOf(base, n);
  input.setAttribute('aria-label', t('Nom du terminal'));
  tab.classList.add('edit');
  $('.tt-name', tab).after(input);
  input.focus(); input.select();
  let done = false;
  const end = save => {
    if (done) return; done = true;
    if (save) {
      const names = { ...prefs(base).names }, v = input.value.trim().slice(0, 24);
      if (v && v !== t('Terminal {n}', { n })) names[n] = v; else delete names[n];
      setPrefs(base, { names });
    }
    replug(base, { focus: true });
  };
  input.onkeydown = e => {
    e.stopPropagation();   // the app's shortcuts do not see what is typed here
    if (e.key === 'Enter') { e.preventDefault(); end(true); }
    else if (e.key === 'Escape') { e.preventDefault(); end(false); }
  };
  input.onblur = () => end(true);
}

/** Shows the tabs again wherever this session or folder has its terminal on screen. */
function replug(base, { focus = false, focusTab = false } = {}) {
  const docks = [...panesOf(base).filter(p => p._term && !p._term.hidden).map(p => p._term), ...(fview?.id === base ? [fview.card] : [])];
  let T = null;
  for (const dock of docks) { T = plug(base, dock); start(T); }
  for (const pane of panesOf(base)) layout(pane);
  if (!T) return;
  if (focusTab) docks[docks.length - 1].querySelector('.tt-name[aria-selected=true]')?.focus();
  else if (focus) { if (T.term) setTimeout(() => T.term.focus(), 0); else T.wantFocus = true; }
}
function selectTab(base, n, opts = { focus: true }) {
  if (!tabsOf(base).includes(n)) return;
  setPrefs(base, { tab: n });
  replug(base, opts);
}
function addTab(base) {
  const list = tabsOf(base);
  if (list.length >= MAX_TABS) return;
  let n = 1; while (list.includes(n)) n++;
  setPrefs(base, { tabs: [...list, n], tab: n });
  fresh = n;
  replug(base, { focus: true });
  fresh = 0;
}
/** The cross of a tab. A tab that has a running process asks first: closing it stops the process. */
async function closeTab(base, n) {
  const jobs = jobsOf(tid(base, n));
  if (jobs.length) {
    const cmds = jobs.slice(0, 3).map(j => j.cmd.length > 70 ? j.cmd.slice(0, 69) + '…' : j.cmd).join(' · ') + (jobs.length > 3 ? ' …' : '');
    const text = jobs.length > 1 ? t('Ce terminal a {n} processus en cours : {cmds}. Le fermer les arrête.', { n: jobs.length, cmds }) : t("Ce terminal a un processus en cours : {cmd}. Le fermer l'arrête.", { cmd: cmds });
    if (!(await x.confirmBox({ title: t('Fermer « {name} » ?', { name: nameOf(base, n) }), text, ok: t('Fermer et arrêter'), danger: true, icon: 'terminal-window' }))) return;
  }
  dropTab(base, n, { kill: true });
}
/** Removes a tab. `kill` also stops its shell on the server (the user closed it here); without it the server already did. */
function dropTab(base, n, { kill = false } = {}) {
  const list = tabsOf(base);
  if (!list.includes(n)) return;
  const id = tid(base, n), T = terms.get(id);
  if (kill) wsSend({ type: 'term.kill', sessionId: id });
  if (T) { T.term?.dispose(); T.host.remove(); terms.delete(id); }
  const names = { ...prefs(base).names }; delete names[n];
  if (list.length < 2) {
    // The only tab: the terminal closes. The next opening starts a new shell.
    setPrefs(base, { tabs: [1], tab: 1, names: {} });
    if (isFolderTerm(base)) { if (fview?.id === base) closeFolderTerminal(); }
    else if (prefs(base).open) setTerminal(base, false);
    return;
  }
  const rest = list.filter(v => v !== n);
  setPrefs(base, { tabs: rest, tab: tabOf(base) === n ? rest[Math.max(0, list.indexOf(n) - 1)] : tabOf(base), names });
  replug(base, { focus: kill });
}

function entry(sid) {
  let T = terms.get(sid);
  if (!T) {
    T = { sid, host: x.h('<div class="term-host"></div>'), term: null, fit: null, gen: null, got: 0, status: 'loading', joined: false, dock: null };
    terms.set(sid, T);
    new ResizeObserver(() => { cancelAnimationFrame(T.raf); T.raf = requestAnimationFrame(() => fit(T)); }).observe(T.host);
  }
  return T;
}

/** Loads xterm, creates the instance in its host (which must be on screen), then joins the shell on the server. */
async function start(T) {
  if (T.term) { fit(T); if (!T.joined) join(T); paint(T); return; }
  if (T.starting) return;
  T.starting = true; T.status = 'loading'; paint(T);
  let L;
  try { L = await loadLib(); } catch { T.starting = false; T.status = 'broken'; paint(T); return; }
  T.starting = false;
  if (!terms.has(T.sid) || T.term) return;
  if (!T.host.isConnected) return;   // the pane left meanwhile: the next mount starts again
  const term = new L.Terminal({
    fontFamily: '"JetBrains Mono", ui-monospace, Menlo, monospace', fontSize: 13, lineHeight: 1.25, fontWeightBold: '700',
    cursorBlink: x.motionOn(), cursorStyle: 'bar', cursorInactiveStyle: 'outline', scrollback: 5000,
    theme: buildTheme(), minimumContrastRatio: 4.5, allowProposedApi: false,
  });
  T.fit = new L.FitAddon();
  term.loadAddon(T.fit);
  term.open(T.host);
  term.textarea?.setAttribute('aria-label', t('Terminal de la session'));
  T.term = term;
  const resize = debounce(() => { if (T.joined && T.status === 'running') wsSend({ type: 'term.resize', sessionId: T.sid, cols: term.cols, rows: term.rows }); }, 80);
  term.onResize(resize);
  term.onData(data => {
    if (T.status === 'exited') { if (data === '\r') restart(T); return; }
    if (!T.joined || T.status !== 'running') return;
    for (let i = 0; i < data.length; i += CHUNK) wsSend({ type: 'term.input', sessionId: T.sid, data: data.slice(i, i + CHUNK) });
  });
  term.attachCustomKeyEventHandler(e => {
    if (termKey(e)) return false;                       // the app handles it
    if (isMac || e.type !== 'keydown' || !e.ctrlKey || e.altKey) return true;
    const k = e.key.toLowerCase();
    // Windows and Linux: Ctrl+C copies a selection (else it interrupts), Ctrl+V pastes; with Shift they always copy and paste.
    if (k === 'c' && (e.shiftKey || term.hasSelection())) {
      if (term.hasSelection()) { navigator.clipboard?.writeText(term.getSelection()).catch(() => {}); term.clearSelection(); }
      e.preventDefault(); return false;
    }
    if (k === 'v') return false;                        // the browser pastes into xterm
    return true;
  });
  fit(T);
  join(T);
  paint(T);
  if (T.wantFocus) { T.wantFocus = false; term.focus(); }
}

const debounce = (fn, ms) => { let id; return () => { clearTimeout(id); id = setTimeout(fn, ms); }; };

function fit(T) {
  if (!T.term || !T.host.isConnected || T.host.clientWidth < 20 || T.host.clientHeight < 10) return;
  const d = T.fit.proposeDimensions();
  if (!d || !Number.isFinite(d.cols) || !Number.isFinite(d.rows)) return;
  const cols = clamp(d.cols, 2, MAX_COLS), rows = clamp(d.rows, 1, MAX_ROWS);
  if (cols !== T.term.cols || rows !== T.term.rows) T.term.resize(cols, rows);
}

/** Asks the server for the shell. It answers with `term.state`: what this page misses, or the whole tail. */
function join(T, extra) {
  if (!T.term) return;
  T.joined = false;
  wsSend({ type: 'term.open', sessionId: T.sid, cols: T.term.cols, rows: T.term.rows, gen: T.gen, since: T.got, ...extra });
}
function restart(T) {
  if (T.status !== 'exited') return;
  join(T, { restart: true });
  T.term?.focus();
}

/** The socket is back (first connection, or after a cut): join every shell again. */
export function onSocket() {
  for (const T of terms.values()) if (T.term) join(T);
}

/** `term.*` messages from the server. */
export function onTermMessage(m) {
  // Another window closed this tab: its shell is gone.
  if (m.type === 'term.gone') { const base = baseOf(String(m.sessionId)); return dropTab(base, +(/~(\d)$/.exec(m.sessionId)?.[1] || 1)); }
  const T = terms.get(m.sessionId);
  if (!T) return;
  if (m.type === 'term.state') {
    if (m.status === 'unavailable') { T.status = 'unavailable'; paint(T); return; }
    if (!T.term) return;
    if (m.reset) T.term.reset();
    if (m.replay) T.term.write(m.replay);
    Object.assign(T, { gen: m.gen, got: m.total, status: m.status, code: m.code, signal: m.signal, shell: m.shell, cwd: m.cwd || T.cwd, joined: true });
    if (m.status === 'running' && (m.cols !== T.term.cols || m.rows !== T.term.rows)) wsSend({ type: 'term.resize', sessionId: T.sid, cols: T.term.cols, rows: T.term.rows });
    paint(T);
  } else if (m.type === 'term.cwd') {
    T.cwd = m.cwd;   // the shell moved to another folder
    paint(T);
  } else if (m.type === 'term.output') {
    if (!T.term || !T.joined) return;
    T.got += m.data.length;
    T.term.write(m.data);
  } else if (m.type === 'term.exit') {
    if (m.gen !== T.gen) return;
    Object.assign(T, { status: 'exited', code: m.code, signal: m.signal });
    paint(T);
  }
}

/** Sessions changed: forget the terminals of the sessions that are gone. Organization and space terminals stay. */
export function pruneTerminals() {
  const live = x.state.sessions;
  for (const [sid, T] of terms) if (!live.has(baseOf(sid)) && !isFolderTerm(sid)) { T.term?.dispose(); T.host.remove(); terms.delete(sid); }
  const saved = x.state.ui?.term;
  if (saved && live.size) for (const sid of Object.keys(saved)) if (!live.has(sid) && !isFolderTerm(sid)) delete saved[sid];
}

// ---------- Dock in the pane ----------

/** Adds the terminal button and the dock to a pane that app.js just built. */
export function mountTerminal(pane, s) {
  const sid = s.id;
  const btn = x.h(`<button type="button" class="ibtn sm term-btn" aria-pressed="false" data-kbd="alt+T">${x.ico('terminal-window')}</button>`);
  btn.setAttribute('aria-label', t('Terminal'));
  btn.dataset.tip = t('Terminal de la session');
  btn.onclick = () => setTerminal(sid, !prefs(sid).open, { focus: true });
  const head = $('.pane-head', pane), mode = $('.pane-head > .dd', pane);
  if (mode) mode.before(btn); else head.append(btn);
  markButton(btn, sid);

  const dock = x.h(`<section class="term-dock" role="region" hidden>
    <div class="term-grip" role="separator" aria-orientation="horizontal" tabindex="0"><i></i></div>
    <div class="term-card">
      <header class="term-bar">
        ${x.ico('terminal-window')}<span class="term-tabs"></span><span class="term-note"></span>
        <button type="button" class="ibtn sm" data-a="max" aria-pressed="false"></button>
        <button type="button" class="ibtn sm" data-a="hide">${x.ico('caret-down')}</button>
      </header>
      <div class="term-view"><div class="term-over" hidden></div><div class="term-exit" hidden></div></div>
    </div>
  </section>`);
  dock.setAttribute('aria-label', t('Terminal de la session'));
  const grip = $('.term-grip', dock);
  grip.setAttribute('aria-label', t('Hauteur du terminal'));
  grip.dataset.tip = t('Glisser pour changer la hauteur');
  const hide = $('[data-a=hide]', dock);
  hide.setAttribute('aria-label', t('Masquer le terminal'));
  hide.dataset.tip = t('Masquer le terminal'); hide.dataset.kbd = 'alt+T';
  hide.onclick = () => setTerminal(sid, false);
  $('[data-a=max]', dock).onclick = () => { setPrefs(sid, { max: !prefs(sid).max }); layout(pane); cur(sid)?.term?.focus(); };

  // Keys typed in the terminal belong to the shell: the app's shortcuts do not see them
  // (Ctrl+K, Alt+N, Escape…). The terminal shortcut and, on a Mac, the Command shortcuts still work.
  dock.addEventListener('keydown', e => {
    if (!e.target.closest('.term-view') || termKey(e) || (isMac && e.metaKey)) return;
    e.stopPropagation();
  });
  // A click on the dock (not on a button) gives the keyboard to the terminal.
  $('.term-card', dock).addEventListener('click', e => { if (!e.target.closest('button, .xterm')) cur(sid)?.term?.focus(); });
  wireGrip(pane, grip, sid);

  $('.pane-body', pane).after(dock);
  pane._term = dock;
  paneSizes.observe(pane);
  apply(pane);
}

// The pane changes size (window, layout, rail): keep the dock inside it.
const paneSizes = new ResizeObserver(entries => { for (const e of entries) if (e.target.isConnected) layout(e.target); });

/** Shows or hides the dock of a pane from the saved state, and plugs the session's terminal into it. */
function apply(pane) {
  const sid = pane.dataset.sid, dock = pane._term;
  if (!dock) return;
  const open = !!prefs(sid).open;
  const btn = $('.term-btn', pane);
  btn.setAttribute('aria-pressed', open); btn.classList.toggle('on', open);
  const was = !dock.hidden;
  dock.hidden = !open;
  pane.classList.toggle('term-open', open);
  if (open) {
    plug(sid, dock);
    if (!was && x.motionOn()) { dock.classList.remove('in'); void dock.offsetWidth; dock.classList.add('in'); }
  }
  layout(pane);
  if (open) start(cur(sid));
}

/** Height of the dock: the saved one, kept inside the pane. A pane too low, or a phone, gives it the whole body. */
function layout(pane) {
  const dock = pane._term, sid = pane.dataset.sid;
  if (!dock) return;
  const body = $('.pane-body', pane), p = prefs(sid);
  const seen = body.clientHeight > 0;
  const atEnd = seen && body.scrollHeight - body.scrollTop - body.clientHeight < 40;
  if (seen) pane._termScroll = { top: body.scrollTop, atEnd };
  const avail = pane.clientHeight - $('.pane-head', pane).offsetHeight - ($('.composer', pane)?.offsetHeight || 0);
  const forced = !!p.open && (innerWidth <= 760 || avail < MIN_H + MIN_BODY);
  const fill = !!p.open && (forced || !!p.max);
  pane.classList.toggle('term-fill', fill);
  pane.classList.toggle('term-forced', forced);
  const max = Math.max(MIN_H, avail - MIN_BODY);
  const hgt = clamp(p.h || DEFAULT_H, MIN_H, max);
  dock.style.height = fill ? '' : hgt + 'px';
  const grip = $('.term-grip', dock);
  grip.setAttribute('aria-valuemin', MIN_H); grip.setAttribute('aria-valuemax', max); grip.setAttribute('aria-valuenow', hgt);
  const mx = $('[data-a=max]', dock), label = p.max ? t('Réduire le terminal') : t('Agrandir le terminal dans le panneau');
  if (mx.dataset.tip !== label) { mx.innerHTML = x.ico(p.max ? 'arrows-in-simple' : 'arrows-out-simple'); mx.setAttribute('aria-label', label); mx.dataset.tip = label; }
  mx.setAttribute('aria-pressed', !!p.max);
  // The transcript keeps its place: at the end if it was there, else where the reader was before it was hidden.
  if (body.clientHeight > 0) {
    const k = pane._termScroll;
    if (!seen && k) body.scrollTop = k.atEnd ? body.scrollHeight : k.top;
    else if (atEnd) body.scrollTop = body.scrollHeight;
  }
}

function wireGrip(pane, grip, sid) {
  const dock = grip.parentElement;
  const set = (h, save) => {
    const max = +grip.getAttribute('aria-valuemax') || MIN_H;
    const all = x.state.ui.term ||= {};
    all[sid] = { ...all[sid], h: Math.round(clamp(h, MIN_H, max)) };
    layout(pane);
    if (save) x.saveUi();
  };
  let from = null;
  grip.addEventListener('pointerdown', e => {
    if (e.button) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    from = { y: e.clientY, h: dock.offsetHeight };
    grip.classList.add('drag');
  });
  grip.addEventListener('pointermove', e => { if (from) set(from.h + from.y - e.clientY, false); });
  const end = () => { if (!from) return; from = null; grip.classList.remove('drag'); x.saveUi(); };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  grip.addEventListener('lostpointercapture', end);
  grip.addEventListener('dblclick', () => { setPrefs(sid, { max: !prefs(sid).max }); layout(pane); });
  grip.addEventListener('keydown', e => {
    const step = e.shiftKey ? 64 : 16, now = dock.offsetHeight;
    const to = { ArrowUp: now + step, ArrowDown: now - step, Home: MIN_H, End: 1e5 }[e.key];
    if (to === undefined) return;
    e.preventDefault(); e.stopPropagation();
    set(to, true);
  });
}

/** Paints the state of a terminal in its dock: shell name, loading, unavailable, stopped. */
function paint(T) {
  const dock = T.dock;
  if (!dock) return;
  const shell = T.shell ? T.shell.split(/[\\/]/).pop().replace(/\.exe$/i, '') : '';
  $('.term-note', dock).textContent = shell;
  // The folder the shell of this tab is in now: it follows `cd`.
  const where = $('.term-path bdi', dock), dir = T.cwd || fview?.path || '';
  if (where && where.textContent !== dir) {
    const first = !where.textContent;
    where.textContent = dir; where.parentElement.dataset.tip = dir;
    if (!first && x.motionOn()) { where.classList.remove('tick'); void where.offsetWidth; where.classList.add('tick'); }
  }
  const over = $('.term-over', dock), exit = $('.term-exit', dock);
  const msg = {
    loading: `<p class="term-load">${x.ico('circle-notch')}<span>${t('Ouverture du terminal…')}</span></p>`,
    unavailable: `<div class="term-msg">${x.ico('plugs')}<b>${t('Terminal indisponible')}</b><p>${t("Le serveur n'a pas pu charger le module du terminal. Réinstallez ses dépendances (npm install), puis relancez Marcel Deck.")}</p></div>`,
    broken: `<div class="term-msg">${x.ico('warning')}<b>${t('Terminal indisponible')}</b><p>${t("L'affichage du terminal n'a pas pu être chargé.")}</p><button type="button" class="btn sm" data-a="retry">${x.ico('arrow-clockwise')}<span>${t('Réessayer')}</span></button></div>`,
  }[T.status === 'loading' && T.term ? '' : T.status];
  over.hidden = !msg;
  if (over.dataset.k !== T.status) { over.dataset.k = T.status; over.innerHTML = msg || ''; const r = $('[data-a=retry]', over); if (r) r.onclick = () => start(T); }
  T.host.classList.toggle('off', !!msg && T.status !== 'loading');
  const stopped = T.status === 'exited';
  exit.hidden = !stopped;
  if (stopped) {
    const key = `${T.gen}:${T.code}`;
    if (exit.dataset.k !== key) {
      exit.dataset.k = key;
      exit.innerHTML = `<span>${x.esc(T.code ? t("Le shell s'est arrêté (code {code}).", { code: T.code }) : t("Le shell s'est arrêté."))}</span><button type="button" class="btn sm accent" data-a="restart" data-kbd="enter">${x.ico('arrow-clockwise')}<span>${t('Relancer')}</span></button>`;
      $('[data-a=restart]', exit).onclick = () => restart(T);
    }
  }
}

/** Opens or closes the terminal of a session, in every pane that shows it. The choice is saved with the interface state. */
export function setTerminal(sid, open, { focus = false } = {}) {
  setPrefs(sid, { open: !!open });
  const T = open ? entry(tid(sid, tabOf(sid))) : cur(sid);
  if (open && focus) { if (T.term) setTimeout(() => T.term.focus(), 0); else T.wantFocus = true; }
  const inside = !open && T?.dock?.contains(document.activeElement);
  for (const pane of panesOf(sid)) {
    apply(pane);
    if (inside && innerWidth > 760) $('.composer textarea', pane)?.focus();
  }
}

/** The shortcut: opens the terminal, or takes the keyboard to it; closes it when the keyboard is already there. */
export function toggleTerminal(sid) {
  const T = cur(sid);
  const here = !!prefs(sid).open && !!T?.dock?.isConnected && T.dock.contains(document.activeElement);
  setTerminal(sid, !here, { focus: true });
}

export const terminalOpen = sid => !!prefs(sid).open;

// ---------- Terminal of an organization or a space ----------

// Id of the shell: "org:<org>" opens in the organization folder, "org:<org>:<space>" in the space folder.
const isFolderTerm = id => id.startsWith('org:');

/** Opens the terminals of an organization or a space as a view, in place of the panes (like the file editor). The shells keep running when it closes. */
export function openFolderTerminal(id, { title, path }) {
  if (fview?.id === id) { cur(id)?.term?.focus(); return; }
  x.beforeView?.();
  closeFolderTerminal();
  const el = x.h(`<section class="edview termview" id="termView">
      <header class="ed-head">
        <div class="ed-title"><h1>${t('Terminaux')}</h1><span class="ed-s"></span></div>
        <div class="ed-tools"><button type="button" class="ibtn" data-a="close" data-kbd="esc">${x.ico('x')}</button></div>
      </header>
      <div class="term-card term-stage">
        <header class="term-bar">${x.ico('terminal-window')}<span class="term-tabs"></span><span class="term-note"></span></header>
        <div class="term-path"><bdi dir="ltr"></bdi></div>
        <div class="term-view"><div class="term-over" hidden></div><div class="term-exit" hidden></div></div>
      </div>
    </section>`);
  el.setAttribute('aria-label', t('Terminaux de {name}', { name: title }));
  $('.ed-s', el).textContent = title;
  const card = $('.term-card', el), close = $('[data-a=close]', el);
  close.setAttribute('aria-label', t('Revenir aux sessions'));
  close.dataset.tip = t('Revenir aux sessions : les shells continuent');
  close.onclick = () => closeFolderTerminal();
  // Keys typed in the terminal belong to the shell. Outside it, Escape goes back to the sessions.
  el.addEventListener('keydown', e => {
    if (e.target.closest('.term-view')) { if (!(isMac && e.metaKey)) e.stopPropagation(); return; }
    if (e.key === 'Escape' && !document.querySelector('.scrim, .popover') && !e.target.closest('input')) { e.stopPropagation(); closeFolderTerminal(); }
  });
  card.addEventListener('click', e => { if (!e.target.closest('button, input, .xterm')) cur(id)?.term?.focus(); });
  document.getElementById('app').append(el);
  document.getElementById('app').classList.add('editor-on');
  document.getElementById('stage').inert = true;
  if (x.motionOn()) el.classList.add('in');
  fview = { id, el, card, path: path || '' };
  const T = plug(id, card);
  T.wantFocus = !T.term;
  start(T);
  if (T.term) setTimeout(() => T.term.focus(), 30);
}

/** Closes the view of the folder terminals. Their shells keep running on the server. */
export function closeFolderTerminal() {
  const v = fview;
  if (!v) return;
  fview = null;
  for (const n of tabsOf(v.id)) { const T = terms.get(tid(v.id, n)); if (T?.dock === v.card) { T.dock = null; T.host.remove(); } }
  v.el.remove();
  document.getElementById('stage').inert = false;
  document.getElementById('app').classList.remove('editor-on');
}
export const folderTerminalOpen = () => !!fview;
