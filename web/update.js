// Marcel Deck — updates of the desktop app.
// The native side finds, checks, downloads and installs (desktop/src-tauri/src/lib.rs); this module asks and shows.
// It does nothing in a browser: the bridge of web/desktop.js exists only in the desktop app, and only a build
// with the updater answers `supported`.
// app.js passes its helpers in `x` (no globals shared between modules).

import { t, pct, many, lang } from './i18n.js';

// No server pushes a release to the app, so the app asks, at the moments when a new version is likely to matter:
// at the start, when the user comes back to the window, when the network returns, and every half hour (a timer also
// fires right after the computer wakes up). MIN_GAP keeps these triggers from asking again and again.
const CHECK_EVERY = 30 * 60e3, MIN_GAP = 10 * 60e3;
let asked = 0;
let x, info = null, box = null, poll = 0;

const bridge = () => window.__MARCEL_UPDATE__;
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// What a release says it changes. `note` is text without a kind: it gets no heading.
const KINDS = {
  note: { icon: '', label: () => '' },
  new: { icon: 'sparkle', label: () => t('Nouveau') },
  better: { icon: 'trend-up', label: () => t('Amélioré') },
  fixed: { icon: 'wrench', label: () => t('Corrigé') },
};
const HEADS = { new: 'new', added: 'new', features: 'new', improved: 'better', improvements: 'better', changed: 'better', better: 'better', fixed: 'fixed', fixes: 'fixed', 'bug fixes': 'fixed' };

/**
 * The notes of a release, as [{ kind, text }] in the language of the interface.
 * A release of Marcel Deck carries its notes in every language in a comment of the release text
 * (`<!-- marcel-notes {"items":[{"kind":"new","en":"…","fr":"…"}]} -->`, written by desktop/scripts/release-body.mjs).
 * Any other text is read as plain lines: "New", "Improved" and "Fixed" headings give the kind of the lines under them.
 */
export function parseNotes(raw, id = lang()) {
  raw = String(raw || '').slice(0, 40000);
  const m = /<!--\s*marcel-notes\s+([\s\S]*?)\s*-->/.exec(raw);
  if (m) {
    try {
      const items = JSON.parse(m[1]).items
        .map(it => ({ kind: KINDS[it.kind] ? it.kind : 'note', text: String(it[id] || it.en || '').trim() }))
        .filter(it => it.text);
      if (items.length) return items;
    } catch { /* not ours: read the text */ }
  }
  const out = [];
  let kind = 'note';
  for (let line of raw.replace(/<!--[\s\S]*?-->/g, '').split('\n')) {
    line = line.trim();
    if (!line) continue;
    const bullet = /^[-*•]\s+/.test(line);
    const head = line.replace(/^#+\s*/, '').replace(/[*_:]/g, '').trim().toLowerCase();
    if (!bullet && HEADS[head]) { kind = HEADS[head]; continue; }
    if (!bullet && /^#/.test(line)) continue;   // a title such as "What's new": the dialog has its own
    out.push({ kind, text: line.replace(/^[-*•]\s+/, '').replace(/\*\*|__|`/g, '') });
  }
  return out.slice(0, 40);
}

function notesHtml(items) {
  let i = 0;
  return Object.keys(KINDS).map(kind => {
    const mine = items.filter(it => it.kind === kind);
    if (!mine.length) return '';
    const k = KINDS[kind];
    return `<section class="up-group" data-kind="${kind}">${k.icon ? `<h3>${x.ico(k.icon, 'fill')}<span>${esc(k.label())}</span></h3>` : ''}
      <ul>${mine.map(it => `<li style="--i:${i++}">${esc(it.text)}</li>`).join('')}</ul></section>`;
  }).join('');
}
const $ = (sel, el = document) => el.querySelector(sel);

export function initUpdate(helpers) {
  x = helpers;
  // The tray menu of the app, and the tests, ask for a check with this event.
  window.addEventListener('marcel:update-check', e => check({ manual: !!e.detail?.manual }));
  if (!bridge()) return;
  setTimeout(check, 4000);
  setInterval(auto, CHECK_EVERY);
  window.addEventListener('focus', auto);
  window.addEventListener('online', auto);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) auto(); });
}

/** What the app knows of its updates: { supported, phase, current, version, error } or null before the first check. */
export const updateInfo = () => info;
/** Opens the update window: the notes of the new version, the download and the restart. */
export const openUpdate = () => openBox();
/** True in a desktop app that can update itself: the palette offers "Check for updates". */
export const canUpdate = () => !!bridge() && info?.supported !== false;

/** A check nobody asked for: not while an installation runs, and not more often than MIN_GAP. */
function auto() {
  if (!bridge() || document.hidden || Date.now() - asked < MIN_GAP) return;
  if (info?.phase === 'downloading' || info?.phase === 'installing') return;
  check();
}

/** A version seen for the first time is announced once: the window opens, or a notice shows when the user is busy. */
function announce() {
  let told = '';
  try { told = localStorage.getItem('deck.update.told') || ''; } catch { /* private mode */ }
  if (!info.version || told === info.version) return;
  try { localStorage.setItem('deck.update.told', info.version); } catch { /* private mode */ }
  const a = document.activeElement;
  const busy = !!$('.scrim') || !!a?.closest?.('input, textarea, select, [contenteditable], .term-view, .monaco-editor');
  if (busy) x.toast(t('Mise à jour disponible : version {v}', { v: info.version }), 'info', 'arrow-circle-up');
  else openBox();
}

/** Asks the app for a newer version. manual: the user asked, so the answer is always said. */
export async function check({ manual = false } = {}) {
  if (!bridge()) return;
  asked = Date.now();
  try { info = await bridge().check(); } catch (e) { info = { supported: true, phase: 'idle', error: String(e?.message || e) }; }
  paintButton();
  if (!info.supported) { if (manual) x.toast(t('Cette installation ne se met pas à jour seule. Téléchargez la nouvelle version sur le site.'), 'info', 'arrow-circle-up'); return; }
  if (info.phase === 'downloading' || info.phase === 'installing') return openBox();
  if (info.phase === 'available' || info.phase === 'failed') { if (manual) openBox(); else if (info.phase === 'available') announce(); return; }
  if (!manual) return;
  if (info.error) x.toast(t('La recherche de mise à jour a échoué. Vérifiez la connexion à Internet.'), 'error');
  else x.toast(t('Marcel Deck est à jour (version {v}).', { v: info.current }), 'info', 'check-circle');
}

/** The button of the top bar: shown only while a newer version waits. */
function paintButton() {
  const on = !!info?.supported && ['available', 'downloading', 'installing', 'failed'].includes(info.phase);
  let btn = $('#openUpdate');
  if (!on) { btn?.remove(); return; }
  const label = info.version ? t('Mise à jour disponible : version {v}', { v: info.version }) : t('Mise à jour');
  if (!btn) {
    btn = x.h(`<button type="button" class="ibtn update-btn" id="openUpdate">${x.ico('arrow-circle-up')}</button>`);
    btn.onclick = openBox;
    $('.tb-sep').before(btn);   // beside the mark of the application, whose menu has the updates
  }
  btn.dataset.tip = label; btn.setAttribute('aria-label', label);
}

function openBox() {
  if (box || !info) return paintBox();
  const d = x.dialog(`
    <div class="up-hero" aria-hidden="true">
      <span class="up-aurora"></span><span class="up-stars"></span>
      <span class="up-orb"><span class="up-ring"></span><span class="up-ring r2"></span><span class="up-sat"><i></i></span><span class="up-core"><i></i></span></span>
    </div>
    <header>
      <p class="up-vers" aria-hidden="true"><span class="up-from"></span>${x.ico('arrow-right')}<b class="up-to"></b></p>
      <h2><span class="up-title"></span></h2><p class="up-text"></p>
    </header>
    <div class="up-body">
      <p class="up-warn" hidden>${x.ico('warning')}<span></span></p>
      <div class="up-notes" role="region" aria-label="${esc(t('Nouveautés'))}" tabindex="0" hidden></div>
      <div class="up-progress" hidden>
        <p class="up-meter"><b class="up-pct"></b><span class="up-step" aria-live="polite"></span></p>
        <span class="lbar" role="progressbar" aria-valuemin="0" aria-valuemax="100"><i></i></span>
      </div>
      <p class="up-error" role="alert" hidden></p>
    </div>
    <footer><button type="button" class="btn ghost" data-a="later"></button><button type="button" class="btn accent" data-a="install">${x.ico('download-simple')}<span></span></button></footer>`,
    { html: true, className: 'small update-box', onClose: () => { box = null; clearInterval(poll); poll = 0; } });
  box = d;
  $('[data-a=later]', d.el).onclick = () => d.close();
  $('[data-a=install]', d.el).onclick = install;
  paintBox();
  if (info.phase === 'downloading' || info.phase === 'installing') follow();
  setTimeout(() => $('[data-a=install]', d.el)?.focus(), 30);
}

function paintBox() {
  if (!box || !info) return;
  const el = box.el, busy = info.phase === 'downloading' || info.phase === 'installing', failed = info.phase === 'failed';
  // The phase drives the scene of the top: it waits, flies during the download, and stops on a failure.
  el.dataset.phase = info.phase;
  $('.up-core > i', el).className = failed ? 'ph-fill ph-warning' : 'ph-fill ph-rocket-launch';
  $('.up-vers', el).hidden = !info.version || !info.current;
  $('.up-from', el).textContent = info.current || '';
  $('.up-to', el).textContent = info.version || '';
  $('.up-title', el).textContent = info.version ? t('Version {v} disponible', { v: info.version }) : t('Mise à jour');
  // The name of the app stays on one line.
  $('.up-text', el).textContent = (busy
    ? t("Gardez l'app ouverte. Elle redémarre seule à la fin.")
    : t('Vous avez la version {v}. Marcel Deck redémarre après l\'installation.', { v: info.current })).replace('Marcel Deck', 'Marcel\u00A0Deck');
  // Sessions that work now are stopped by the restart: say how many before the user accepts.
  // The same for what runs in the terminals (a dev server, a watcher).
  const n = busy ? 0 : x.runningCount(), np = busy ? 0 : x.procCount();
  const warn = $('.up-warn', el);
  warn.hidden = !n && !np;
  if (n || np) $('span', warn).textContent = [
    !n ? '' : many(n) ? t("{n} sessions travaillent : le redémarrage arrête leur tour.", { n }) : t('1 session travaille : le redémarrage arrête son tour.'),
    !np ? '' : np > 1 ? t('{n} processus tournent dans les terminaux : le redémarrage les arrête.', { n: np }) : t("1 processus tourne dans un terminal : le redémarrage l'arrête."),
  ].filter(Boolean).join(' ');
  // Painted once for a version and a language: the lines come in one after the other only the first time.
  const notes = $('.up-notes', el), key = `${info.version}|${lang()}`;
  if (notes.dataset.key !== key) { notes.dataset.key = key; notes.innerHTML = notesHtml(parseNotes(info.notes)); }
  notes.hidden = !notes.firstChild || busy;
  fadeNotes(notes); notes.onscroll = () => fadeNotes(notes);
  const prog = $('.up-progress', el);
  prog.hidden = !busy;
  if (busy) {
    const part = info.total ? Math.min(100, info.downloaded / info.total * 100) : 0, bar = $('.lbar', prog);
    bar.classList.toggle('busy', info.phase === 'installing' || !info.total);
    $('i', bar).style.width = `${info.phase === 'installing' || !info.total ? 100 : part}%`;
    bar.setAttribute('aria-valuenow', Math.round(info.phase === 'installing' ? 100 : part));
    bar.setAttribute('aria-label', t('Téléchargement de la mise à jour'));
    const known = info.phase === 'downloading' && !!info.total;
    $('.up-pct', prog).hidden = !known;
    $('.up-pct', prog).textContent = known ? pct(Math.round(part)) : '';
    $('.up-step', prog).textContent = info.phase === 'installing' ? t('Installation…') : t('Téléchargement…');
  }
  const err = $('.up-error', el);
  err.hidden = !failed;
  if (failed) err.textContent = t("L'installation a échoué. Votre version actuelle reste en place.");
  const later = $('[data-a=later]', el), go = $('[data-a=install]', el);
  later.textContent = busy ? t('Masquer') : t('Plus tard');
  go.hidden = busy;
  $('span', go).textContent = failed ? t('Réessayer') : t('Installer et redémarrer');
}

/** The bottom of the notes fades only while more lines wait under it. */
function fadeNotes(el) { el.classList.toggle('more', el.scrollHeight - el.scrollTop - el.clientHeight > 4); }

async function install() {
  const go = $('[data-a=install]', box.el);
  go.disabled = true;
  try {
    // After a failure the app dropped the download: look for the version again, then install it.
    if (info.phase !== 'available') info = await bridge().check();
    if (info.phase !== 'available') throw new Error('no update');
    await bridge().install();
    info = await bridge().status();
  } catch { info = { ...info, phase: 'failed' }; }
  go.disabled = false;
  paintButton(); paintBox();
  if (info.phase !== 'failed') follow();
}

/** Reads the progress until the app restarts (the page then goes away) or the installation fails. */
function follow() {
  clearInterval(poll);
  poll = setInterval(async () => {
    try { info = await bridge().status(); } catch { return; }
    paintButton(); paintBox();
    if (info.phase !== 'downloading' && info.phase !== 'installing') { clearInterval(poll); poll = 0; }
  }, 500);
}
