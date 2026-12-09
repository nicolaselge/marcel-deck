// Marcel Deck — light editor: the tree of a session's folder and Monaco (the editor of VS Code) to read, edit and save a file.
// It follows the disk: the tree and the open file refresh when a file changes and at the end of each Claude turn.
// app.js passes its helpers in `x` (no globals shared between modules).

import { t, lang, locale } from './i18n.js';
import { openInEditor } from './external.js';
import { isMac } from './keys.js';

let x;
let view = null;       // the open view: { el, sid, root, nodes, open, marks, file, editor, states, found, cursor, … }
let monaco = null;     // the Monaco API, loaded on the first use
let loading = null;
let stash = null;      // unsaved text of a view that another view closed: { sid, path, content }
const memory = new Map();   // session id -> { open: [folders], path } of the last visit
const CLIENT = Math.random().toString(36).slice(2) + Date.now().toString(36);
const MONACO = '/vendor/monaco/vs';
// Languages that Monaco has texts for. The others get English.
const MONACO_LANGS = { fr: 'fr', es: 'es', de: 'de', it: 'it', pt: 'pt-br', ja: 'ja', zh: 'zh-cn', ko: 'ko' };

export function initEditor(helpers) {
  x = helpers;
  // The window comes back: files may have changed where no watcher looks (Linux watches the top folder only).
  addEventListener('focus', () => { if (view) refreshSoon(); });
  addEventListener('beforeunload', e => { if (isDirty()) e.preventDefault(); });
}
export const editorOpen = () => !!view;

const $ = (s, el) => el.querySelector(s);
const num = n => new Intl.NumberFormat(locale()).format(n);
const norm = p => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
const splitPath = p => { const i = p.lastIndexOf('/'); return i < 0 ? ['', p] : [p.slice(0, i + 1), p.slice(i + 1)]; };
const narrow = () => !!view && view.el.clientWidth <= 860;
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.motion === 'calm';
// What the editor shows: the folder of a session, or a folder of an organization or a space (openFolderEditor).
const folders = new Map();   // "org:<org>[:<space>]" -> { title, path, orgId }
const srcOf = sid => {
  const s = x.state.sessions.get(sid);
  if (s) return { title: `${s.title}  /  ${s.project}`, cwd: s.cwd, orgId: s.orgId, git: s.git, session: true };
  const f = folders.get(sid);
  return f ? { title: f.title, cwd: f.path, orgId: f.orgId, git: null, session: false } : null;
};
const orgOf = sid => x.state.orgs.find(o => o.id === srcOf(sid)?.orgId);
const editorName = o => o?.editor?.kind === 'cursor' ? 'Cursor' : o?.editor?.kind === 'custom' ? '' : 'VS Code';
const extLabel = sid => { const n = editorName(orgOf(sid)); return n ? t('Ouvrir dans {editor}', { editor: n }) : t("Ouvrir dans l'éditeur de code"); };
const size = n => n >= 1048576 ? t('{n} Mo', { n: num(Math.round(n / 104857.6) / 10) }) : t('{n} ko', { n: num(Math.max(1, Math.round(n / 1024))) });

const FILE_ICONS = { js: 'file-js', mjs: 'file-js', cjs: 'file-js', jsx: 'file-jsx', ts: 'file-ts', tsx: 'file-tsx', css: 'file-css', scss: 'file-css', less: 'file-css',
  html: 'file-html', htm: 'file-html', vue: 'file-vue', py: 'file-py', md: 'file-md', mdx: 'file-md', rs: 'file-rs', c: 'file-c', h: 'file-c', sql: 'file-sql', csv: 'file-csv',
  ini: 'file-ini', toml: 'file-ini', env: 'file-ini', json: 'brackets-curly', jsonc: 'brackets-curly', yml: 'file-code', yaml: 'file-code', sh: 'file-code', go: 'file-code',
  java: 'file-code', rb: 'file-code', php: 'file-code', swift: 'file-code', kt: 'file-code', xml: 'file-code', txt: 'file-text', log: 'file-text', lock: 'file-lock',
  svg: 'file-svg', png: 'file-png', jpg: 'file-image', jpeg: 'file-image', gif: 'file-image', webp: 'file-image', ico: 'file-image', pdf: 'file-pdf', zip: 'file-zip', gz: 'file-zip' };
const fileIcon = name => FILE_ICONS[name.includes('.') ? name.split('.').pop().toLowerCase() : ''] || 'file';
// Extensions that Monaco does not know by itself.
const EXTRA_LANGS = { vue: 'html', svelte: 'html', jsonc: 'json', jsonl: 'json', webmanifest: 'json', mdx: 'markdown', zsh: 'shell', env: 'ini', toml: 'ini', conf: 'ini' };
const STATUS = { M: ['M', 'Modifié'], A: ['A', 'Ajouté'], D: ['D', 'Supprimé'], R: ['R', 'Renommé'], C: ['C', 'Copié'], T: ['T', 'Type changé'], U: ['!', 'Conflit'], '?': ['N', 'Nouveau, pas encore suivi'] };

// ---------- "Open in editor" (the user's own code editor) ----------

/** Opens a path of this machine in the code editor of the session's organization. */
export function openOutside(sid, path, line) {
  if (!openInEditor(orgOf(sid)?.editor, path, line)) x.toast(t("Le lien de l'éditeur de code n'est pas valide. Corrigez-le dans les réglages de l'organisation."), 'error');
}

/** Buttons of a pane header: the light editor, and the session folder in the user's code editor. */
export function editorButtons(sid) {
  const ed = x.h(`<button type="button" class="ibtn sm pane-ed" aria-label="${t("Ouvrir l'éditeur de fichiers")}" data-tip="${t("Ouvrir l'éditeur de fichiers")}" data-kbd="alt+E">${x.ico('code')}</button>`);
  ed.onclick = () => openEditor(sid);
  const ext = x.h(`<button type="button" class="ibtn sm pane-ed ext" aria-label="${t("Ouvrir le dossier dans l'éditeur de code")}" data-tip="${t("Ouvrir le dossier dans l'éditeur de code")}">${x.ico('arrow-square-out')}</button>`);
  ext.onclick = () => { const s = x.state.sessions.get(sid); if (s) openOutside(sid, s.cwd); };
  return [ed, ext];
}

// ---------- Monaco ----------

function loadMonaco() {
  const script = src => new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error(t("L'éditeur n'a pas pu se charger.")));
    document.head.append(s);
  });
  return loading ||= (async () => {
    // Monaco's own texts (menus, search): a plain script that must run before the editor. Without it, English.
    const ui = MONACO_LANGS[lang()];
    if (ui) await script(`${MONACO}/nls/lang/${ui}.js`).catch(() => {});
    await script(`${MONACO}/loader.js`);
    // Other scripts of the deck must not take this loader for theirs: a UMD script would register here and never show up.
    try { delete window.define.amd; } catch { /* read-only: nothing to do */ }
    window.require.config({ paths: { vs: MONACO } });
    const m = await new Promise((resolve, reject) => window.require(['vs/editor/editor.main'], resolve, () => reject(new Error(t("L'éditeur n'a pas pu se charger.")))));
    monaco = window.monaco || m;
    setupMonaco();
    return monaco;
  })().catch(e => { loading = null; throw e; });
}

function setupMonaco() {
  // No project is loaded: a type check would underline every import. Syntax errors stay.
  const ts = monaco.languages.typescript || monaco.typescript;
  for (const d of [ts?.javascriptDefaults, ts?.typescriptDefaults]) d?.setDiagnosticsOptions({ noSemanticValidation: true, noSuggestionDiagnostics: true });
  applyMonacoTheme();
  // The organization theme lives in CSS variables on <html>: follow each change (settings preview included).
  let timer = 0;
  new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(applyMonacoTheme, 60); }).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
}

// Colors: Monaco wants #rrggbb, the theme gives hex or hsl(). A 1 px canvas converts any CSS color.
let px = null;
function rgb(color) {
  px ||= Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
  px.clearRect(0, 0, 1, 1); px.fillStyle = '#000'; px.fillStyle = color; px.fillRect(0, 0, 1, 1);
  return [...px.getImageData(0, 0, 1, 1).data.slice(0, 3)];
}
const hex = c => '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
const mix = (a, b, p) => a.map((v, i) => v + (b[i] - v) * p);
const lum = c => { const [r, g, b] = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((m, n) => n - m); return (hi + 0.05) / (lo + 0.05); };
/** Moves a color towards the text color until it reads on the background (WCAG AA). */
function legible(fg, bg, text, min = 4.5) {
  let c = fg;
  for (let i = 1; i <= 10 && contrast(c, bg) < min; i++) c = mix(fg, text, i / 10);
  return c;
}

function applyMonacoTheme() {
  if (!monaco) return;
  const cs = getComputedStyle(document.documentElement);
  const v = n => rgb(cs.getPropertyValue('--' + n).trim() || '#888');
  const bg = v('deck'), deck2 = v('deck2'), sunken = v('sunken'), line = v('line'), line2 = v('line2'), text = v('text');
  const dark = lum(bg) < 0.4;
  const ink = n => legible(v(n), bg, text);
  const muted = ink('muted'), accent = ink('accent'), accent2 = ink('accent2'), done = ink('done'), wait = ink('wait'), err = ink('err');
  const tok = (token, c, fontStyle) => ({ token, foreground: hex(c).slice(1), ...(fontStyle ? { fontStyle } : {}) });
  const clear = '#00000000';
  monaco.editor.defineTheme('deck', {
    base: dark ? 'vs-dark' : 'vs', inherit: true,
    rules: [
      tok('', text), tok('comment', muted, 'italic'), tok('keyword', accent), tok('keyword.json', wait), tok('string', done), tok('string.key.json', accent2), tok('string.value.json', done),
      tok('number', wait), tok('constant', wait), tok('regexp', err), tok('type', accent2), tok('type.identifier', accent2), tok('tag', accent), tok('metatag', muted),
      tok('attribute.name', accent2), tok('attribute.value', done), tok('attribute.value.number.css', wait), tok('attribute.value.unit.css', wait), tok('delimiter', mix(text, muted, .5)),
      tok('annotation', accent2), tok('variable', text), tok('variable.predefined', accent2), tok('identifier', text), tok('operator', mix(text, muted, .5)), tok('invalid', err),
      tok('emphasis', text, 'italic'), tok('strong', text, 'bold'),
    ],
    colors: {
      'editor.background': hex(bg), 'editor.foreground': hex(text), 'editorGutter.background': hex(bg), 'minimap.background': hex(bg),
      'editorLineNumber.foreground': hex(muted), 'editorLineNumber.activeForeground': hex(text),
      'editorCursor.foreground': hex(v('accent')), 'editor.selectionBackground': hex(mix(bg, v('accent'), .3)), 'editor.inactiveSelectionBackground': hex(mix(bg, v('accent'), .16)),
      'editor.selectionHighlightBackground': hex(mix(bg, v('accent'), .14)), 'editor.wordHighlightBackground': hex(mix(bg, v('accent2'), .16)), 'editor.wordHighlightStrongBackground': hex(mix(bg, v('accent2'), .24)),
      'editor.lineHighlightBackground': hex(mix(bg, text, .045)), 'editor.lineHighlightBorder': clear,
      'editor.findMatchBackground': hex(mix(bg, v('wait'), .5)), 'editor.findMatchHighlightBackground': hex(mix(bg, v('wait'), .24)),
      'editorBracketMatch.background': hex(mix(bg, v('accent'), .2)), 'editorBracketMatch.border': hex(v('accent')),
      'editorBracketHighlight.foreground1': hex(accent), 'editorBracketHighlight.foreground2': hex(accent2), 'editorBracketHighlight.foreground3': hex(wait),
      'editorIndentGuide.background1': hex(line), 'editorIndentGuide.activeBackground1': hex(line2), 'editorWhitespace.foreground': hex(line2), 'editorRuler.foreground': hex(line),
      'editorWidget.background': hex(deck2), 'editorWidget.foreground': hex(text), 'editorWidget.border': hex(line2), 'editorHoverWidget.background': hex(deck2), 'editorHoverWidget.border': hex(line2),
      'editorSuggestWidget.background': hex(deck2), 'editorSuggestWidget.border': hex(line2), 'editorSuggestWidget.foreground': hex(text), 'editorSuggestWidget.selectedBackground': hex(mix(deck2, v('accent'), .22)),
      'editorSuggestWidget.highlightForeground': hex(legible(v('accent'), deck2, text)), 'editorStickyScroll.background': hex(bg), 'editorStickyScrollHover.background': hex(mix(bg, text, .05)),
      'input.background': hex(sunken), 'input.foreground': hex(text), 'input.border': hex(line2), 'input.placeholderForeground': hex(legible(v('muted'), sunken, text)), 'inputOption.activeBorder': hex(v('accent')),
      'inputOption.activeBackground': hex(mix(sunken, v('accent'), .3)), 'inputOption.activeForeground': hex(text), 'focusBorder': hex(v('accent')),
      'menu.background': hex(deck2), 'menu.foreground': hex(text), 'menu.selectionBackground': hex(mix(deck2, v('accent'), .22)), 'menu.selectionForeground': hex(text), 'menu.border': hex(line2), 'menu.separatorBackground': hex(line),
      'list.hoverBackground': hex(mix(deck2, text, .06)), 'list.activeSelectionBackground': hex(mix(deck2, v('accent'), .22)), 'list.activeSelectionForeground': hex(text), 'list.focusBackground': hex(mix(deck2, v('accent'), .22)),
      'list.highlightForeground': hex(legible(v('accent'), deck2, text)), 'quickInput.background': hex(deck2), 'quickInput.foreground': hex(text), 'quickInputList.focusBackground': hex(mix(deck2, v('accent'), .22)),
      'dropdown.background': hex(deck2), 'dropdown.border': hex(line2), 'dropdown.foreground': hex(text), 'widget.shadow': dark ? '#00000066' : '#00000022', 'scrollbar.shadow': clear,
      'scrollbarSlider.background': hex(mix(bg, text, .14)) + 'cc', 'scrollbarSlider.hoverBackground': hex(mix(bg, text, .24)) + 'cc', 'scrollbarSlider.activeBackground': hex(mix(bg, text, .32)) + 'cc',
      'editorOverviewRuler.border': clear, 'editorError.foreground': hex(v('err')), 'editorWarning.foreground': hex(v('wait')), 'editorInfo.foreground': hex(v('accent2')),
      'editorLink.activeForeground': hex(accent), 'textLink.foreground': hex(legible(v('accent'), deck2, text)), 'keybindingLabel.foreground': hex(text), 'descriptionForeground': hex(legible(v('muted'), deck2, text)),
    },
  });
  monaco.editor.setTheme('deck');
}

function languageOf(name) {
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  return EXTRA_LANGS[ext];   // undefined: Monaco chooses from the file name
}

// ---------- View ----------

/** Opens the editor on the folder of an organization or a space. `id` is the id of its terminal: "org:<org>" or "org:<org>:<space>". */
export function openFolderEditor(id, { title, path, orgId }) {
  const was = folders.get(id);
  // The folder of the organization or the space changed since the last visit: the remembered tree is of another folder.
  if (was && was.path !== path) { memory.delete(id); if (view?.sid === id) dropView(); }
  folders.set(id, { title, path, orgId });
  return openEditor(id);
}

export async function openEditor(sid, { path = '', line = 0 } = {}) {
  const s = srcOf(sid);
  if (!s) return;
  if (view && view.sid !== sid && !(await leaveFile())) return;
  x.beforeView?.();
  if (view && view.sid !== sid) dropView();
  if (!view) {
    const el = x.h(`<section class="edview" id="editorView" aria-label="${t('Éditeur de fichiers')}">
      <header class="ed-head">
        <button type="button" class="ibtn" data-a="tree" aria-label="${t('Afficher ou masquer les fichiers')}" data-tip="${t('Afficher ou masquer les fichiers')}" aria-expanded="true">${x.ico('tree-view')}</button>
        <div class="ed-title"><h1>${t('Éditeur')}</h1><span class="ed-s"></span></div>
        <div class="ed-tools">
          <button type="button" class="btn sm accent" data-a="save" disabled aria-label="${t('Enregistrer le fichier')}" data-tip="${t('Enregistrer le fichier')}" data-kbd="mod+S">${x.ico('floppy-disk')}<span>${t('Enregistrer')}</span></button>
          <button type="button" class="ibtn" data-a="diff" hidden aria-label="${t('Voir le diff de ce fichier')}" data-tip="${t('Voir le diff de ce fichier')}">${x.ico('git-diff')}</button>
          <button type="button" class="ibtn" data-a="ext">${x.ico('arrow-square-out')}</button>
          <button type="button" class="ibtn" data-a="reload" aria-label="${t('Actualiser')}" data-tip="${t('Actualiser')}">${x.ico('arrow-clockwise')}</button>
          <button type="button" class="ibtn" data-a="close" aria-label="${t('Revenir aux sessions')}" data-tip="${t('Revenir aux sessions')}" data-kbd="esc">${x.ico('x')}</button>
        </div>
      </header>
      <div class="ed-body">
        <button type="button" class="ed-scrim" data-a="scrim" tabindex="-1" aria-label="${t('Fermer la liste des fichiers')}"></button>
        <aside class="ed-side" aria-label="${t('Fichiers')}">
          <div class="search-wrap">${x.ico('magnifying-glass')}<input class="field-input" type="text" autocomplete="off" spellcheck="false" aria-label="${t('Chercher un fichier')}" placeholder="${t('Chercher un fichier')}"></div>
          <div class="ed-tree" role="tree" aria-label="${t('Fichiers du dossier de la session')}"></div>
        </aside>
        <div class="ed-main">
          <div class="ed-file" hidden>
            <span class="ed-dot" hidden role="img" aria-label="${t('Modifications non enregistrées')}" data-tip="${t('Modifications non enregistrées')}"></span>
            <span class="ed-path"></span><span class="ed-state" aria-live="polite"></span><span class="ed-pos"></span><span class="ed-lang"></span>
          </div>
          <div class="ed-banner" hidden role="status"></div>
          <div class="ed-host"><div class="ed-code" hidden></div><div class="ed-msg"></div></div>
        </div>
      </div>
    </section>`);
    view = { el, sid, root: '', nodes: new Map(), open: new Set(), marks: new Map(), dirMarks: new Set(), file: null, editor: null, model: null, states: new Map(),
      found: null, filter: '', cursor: '', seq: 0, fileSeq: 0, saving: false, disk: null, lease: 0, marksAt: 0 };
    const v = view;
    $('[data-a=close]', el).onclick = () => requestClose();
    $('[data-a=reload]', el).onclick = () => refresh(true);
    $('[data-a=save]', el).onclick = () => save();
    $('[data-a=diff]', el).onclick = () => { if (v.file) x.openGitView(v.sid, { scope: 'work', file: v.marks.get(v.file.path)?.repoPath || '' }); };
    $('[data-a=ext]', el).onclick = () => {
      const cur = srcOf(v.sid);
      if (v.file?.abs) openOutside(v.sid, v.file.abs, v.editor && v.model ? v.editor.getPosition()?.lineNumber : undefined);
      else if (cur) openOutside(v.sid, cur.cwd);
    };
    $('[data-a=tree]', el).onclick = () => toggleTree();
    $('[data-a=scrim]', el).onclick = () => toggleTree(false);
    const input = $('.ed-side input', el);
    input.oninput = () => { clearTimeout(v.findTimer); v.findTimer = setTimeout(() => find(input.value), 180); };
    input.onkeydown = e => {
      if (e.key === 'ArrowDown') { e.preventDefault(); $('.ed-row', v.el)?.focus(); }
      else if (e.key === 'Enter') { e.preventDefault(); $('.ed-row:not(.dir):not(.out)', v.el)?.click(); }
      else if (e.key === 'Escape' && input.value) { e.stopPropagation(); input.value = ''; find(''); }
    };
    $('.ed-tree', el).addEventListener('keydown', treeKeys);
    el.addEventListener('keydown', e => {
      const mod = isMac ? e.metaKey : e.ctrlKey;
      if (mod && !e.altKey && e.key.toLowerCase() === 's') { e.preventDefault(); e.stopPropagation(); save(); }
    }, true);
    el.addEventListener('keydown', e => {
      // Inside the code, Escape belongs to Monaco (it closes its search, its suggestions…).
      if (e.key !== 'Escape' || document.querySelector('.scrim, .popover') || e.target.closest?.('.ed-code')) return;
      e.stopPropagation();
      if (narrow() && el.classList.contains('tree-show') && v.file) toggleTree(false); else requestClose();
    });
    document.getElementById('app').append(el);
    document.getElementById('app').classList.add('editor-on');
    document.getElementById('stage').inert = true;
    v.ro = new ResizeObserver(() => fitEditor());
    v.ro.observe(el);
    // The watcher of this session stays alive while this view holds its lease.
    const hold = () => x.api('POST', `/api/sessions/${v.sid}/fs/watch`, { client: CLIENT }).catch(() => {});
    hold(); v.lease = setInterval(hold, 40e3);
  }
  const v = view;
  $('.ed-s', v.el).textContent = s.title;
  const ext = $('[data-a=ext]', v.el);
  ext.setAttribute('aria-label', extLabel(sid)); ext.dataset.tip = extLabel(sid);
  $('[data-a=diff]', v.el).hidden = !s.git;
  const first = !v.nodes.size;
  if (first) {
    const mem = memory.get(sid);
    for (const d of mem?.open || []) v.open.add(d);
    showMessage('folder-open', t('Choisissez un fichier'), s.session ? t('La liste montre le dossier de la session. Les dossiers .git et node_modules sont masqués.') : t('La liste montre ce dossier. Les dossiers .git et node_modules sont masqués.'));
    // On a narrow screen the list is a drawer: it starts open, there is nothing else to see yet.
    v.el.classList.add('tree-show');
    paintTreeButton();
    await refresh(true);
    if (view !== v) return;
    const want = path || (stash?.sid === sid ? stash.path : '') || mem?.path || '';
    if (want) await openFile(want, { line, quiet: true });
    else $('.ed-row', v.el)?.focus({ preventScroll: true });
  } else if (path) await openFile(path, { line });
}

/** Closes the view at once, for another view that takes the stage. Unsaved text is kept for the next visit. */
export function closeEditor() {
  if (!view) return;
  if (isDirty()) {
    stash = { sid: view.sid, path: view.file.path, content: view.model.getValue() };
    x.toast(t('Les modifications non enregistrées de {name} sont gardées. Rouvrez l\'éditeur pour les retrouver.', { name: view.file.name }), 'info', 'floppy-disk');
  }
  dropView();
}

/** Closes the view on the user's request: asks first when there are unsaved changes. */
export async function requestClose() {
  if (!view) return true;
  if (!(await leaveFile())) return false;
  dropView();
  return true;
}

function dropView() {
  const v = view;
  if (!v) return;
  memory.set(v.sid, { open: [...v.open], path: v.file?.kind === 'text' ? v.file.path : '' });
  clearInterval(v.lease); clearTimeout(v.findTimer); clearTimeout(v.refreshTimer); clearTimeout(v.stateTimer);
  fetch(`/api/sessions/${v.sid}/fs/watch?client=${CLIENT}`, { method: 'DELETE', keepalive: true }).catch(() => {});
  v.ro?.disconnect();
  v.editor?.dispose(); v.model?.dispose();
  v.el.remove(); view = null;
  document.getElementById('stage').inert = false;
  document.getElementById('app').classList.remove('editor-on');
}

const isDirty = () => !!(view?.file?.kind === 'text' && view.model && view.model.getAlternativeVersionId() !== view.file.saved);

/** Before the open file goes away: true when there is nothing to lose or the user accepts to lose it. */
async function leaveFile() {
  if (!isDirty()) return true;
  const v = view;
  const ok = await x.confirmBox({ title: t('Abandonner les modifications ?'), text: t('{name} a des modifications non enregistrées. Elles seront perdues.', { name: v.file.name }), ok: t('Abandonner'), danger: true, icon: 'warning' });
  if (ok && view === v && v.file) v.file.saved = v.model.getAlternativeVersionId();
  return ok && view === v;
}

function toggleTree(on) {
  const v = view, cls = narrow() ? 'tree-show' : 'tree-hide';
  const shown = narrow() ? v.el.classList.contains('tree-show') : !v.el.classList.contains('tree-hide');
  const next = on ?? !shown;
  v.el.classList.toggle(cls, narrow() ? next : !next);
  paintTreeButton();
  if (next) (v.el.querySelector('.ed-row[tabindex="0"]') || $('.ed-row', v.el))?.focus({ preventScroll: true });
  else if (v.file?.kind === 'text') v.editor?.focus();
}
function paintTreeButton() {
  const v = view;
  if (!v) return;
  const shown = narrow() ? v.el.classList.contains('tree-show') : !v.el.classList.contains('tree-hide');
  $('[data-a=tree]', v.el).setAttribute('aria-expanded', String(shown));
  $('[data-a=tree]', v.el).classList.toggle('on', shown);
}
function fitEditor() {
  if (!view) return;
  paintTreeButton();
  view.editor?.updateOptions({ minimap: { enabled: view.el.clientWidth >= 1500 }, wordWrap: narrow() ? 'on' : 'off', lineNumbersMinChars: narrow() ? 3 : 4, folding: !narrow() });
}

// ---------- Tree ----------

async function loadDir(dir) {
  const v = view;
  const d = await x.api('GET', `/api/sessions/${v.sid}/fs/tree?path=${encodeURIComponent(dir)}`);
  if (view !== v) return;
  v.root = d.root;
  v.nodes.set(dir, { entries: d.entries, more: d.more });
}

/** Reads again every folder that shows, the git marks and the open file. `now`: no wait (first paint, Refresh button). */
async function refresh(now = false) {
  const v = view;
  if (!v) return;
  const seq = ++v.seq;
  const btn = $('[data-a=reload]', v.el);
  btn.classList.add('spin');
  const dirs = ['', ...v.open];
  await Promise.all(dirs.map(d => loadDir(d).catch(e => {
    if (view !== v) return;
    if (d) { v.nodes.delete(d); v.open.delete(d); }   // the folder is gone
    else { v.nodes.set('', { entries: [], error: e.message }); }
  })));
  if (view !== v) return;
  if (seq === v.seq) btn.classList.remove('spin');
  // A folder whose parent closed or vanished no longer shows.
  for (const d of [...v.open]) { const [parent] = splitPath(d); if (parent && !v.open.has(parent.slice(0, -1))) v.open.delete(d); }
  paintTree();
  if (v.found) find(v.filter, true);
  loadMarks(now);
  checkDisk();
}
function refreshSoon() {
  if (!view) return;
  clearTimeout(view.refreshTimer);
  view.refreshTimer = setTimeout(() => refresh(), 250);
}

/** Live message from the server: files of a session changed on disk, or a Claude turn ended. */
export function onFs(sid) {
  if (view?.sid === sid) refreshSoon();
}

/** Files that git sees as changed, from the diff of the working tree. At most one read every 1.5 s. */
async function loadMarks(now) {
  const v = view, s = srcOf(v.sid);
  if (!s?.git) { if (v.marks.size) { v.marks = new Map(); v.dirMarks = new Set(); paintTree(); } return; }
  if (!now && Date.now() - v.marksAt < 1500) { clearTimeout(v.marksTimer); v.marksTimer = setTimeout(() => view === v && loadMarks(true), 1500); return; }
  v.marksAt = Date.now();
  let d;
  try { d = await x.api('GET', `/api/sessions/${v.sid}/git/diff?scope=work`); } catch { return; }
  if (view !== v) return;
  // The session folder can be a subfolder of the repository: git paths start at the repository root.
  const repo = norm(d.root), root = norm(v.root);
  const prefix = root === repo ? '' : root.startsWith(repo + '/') ? root.slice(repo.length + 1) + '/' : null;
  const marks = new Map(), dirs = new Set();
  if (prefix !== null) for (const f of d.files) {
    if (!f.path.startsWith(prefix)) continue;
    const p = f.path.slice(prefix.length);
    marks.set(p, { st: f.status, repoPath: f.path });
    for (let i = p.indexOf('/'); i > 0; i = p.indexOf('/', i + 1)) dirs.add(p.slice(0, i));
  }
  const key = JSON.stringify([...marks]);
  if (key === v.marksKey) return;
  v.marksKey = key; v.marks = marks; v.dirMarks = dirs;
  paintTree();
}

function rowHtml(e, depth, flat) {
  const v = view, m = v.marks.get(e.path), st = m && (STATUS[m.st] || [m.st, m.st]);
  const open = e.dir && v.open.has(e.path), off = e.outside || e.broken;
  const icon = off ? 'link-break' : e.dir ? (open ? 'folder-open' : 'folder-simple') : fileIcon(e.name);
  const [dir] = flat ? splitPath(e.path) : [''];
  const note = e.outside ? t('Lien vers un emplacement hors du dossier de la session') : e.broken ? t('Lien cassé') : '';
  return `<div class="ed-row ${e.dir ? 'dir' : ''} ${off ? 'out' : ''} ${v.file?.path === e.path ? 'on' : ''}" role="treeitem" tabindex="-1" data-path="${x.esc(e.path)}" aria-level="${depth + 1}"
      ${e.dir ? `aria-expanded="${open}"` : `aria-selected="${v.file?.path === e.path}"`} ${off ? 'aria-disabled="true"' : ''} style="--d:${depth}">
    ${e.dir ? x.ico('caret-right') : '<i class="ed-nc" aria-hidden="true"></i>'}<i class="${e.dir ? 'ph-fill' : 'ph'} ph-${icon} ed-ic" aria-hidden="true"></i>
    <span class="ed-n">${flat && dir ? `<span class="ed-d">${x.esc(dir)}</span>` : ''}<b>${x.esc(e.name)}</b></span>
    ${note ? `<span class="ed-note" role="img" aria-label="${x.esc(note)}" data-tip="${x.esc(note)}">${x.ico(e.broken ? 'warning' : 'prohibit')}</span>` : ''}
    ${st ? `<span class="ed-mk" data-st="${x.esc(m.st)}" role="img" aria-label="${t(st[1])}" data-tip="${t(st[1])}">${st[0]}</span>` : ''}
    ${!st && e.dir && v.dirMarks.has(e.path) ? `<span class="ed-mk dot" role="img" aria-label="${t('Contient des fichiers modifiés')}" data-tip="${t('Contient des fichiers modifiés')}"></span>` : ''}
  </div>`;
}

function paintTree() {
  const v = view;
  if (!v) return;
  const box = $('.ed-tree', v.el);
  const had = box.contains(document.activeElement) ? document.activeElement.dataset.path : null;
  const top = box.scrollTop;
  let html = '';
  if (v.found) {
    html = v.found.entries.map(e => rowHtml(e, 0, true)).join('');
    if (!v.found.entries.length) html = `<p class="ed-empty">${t('Aucun fichier ne correspond.')}</p>`;
    else if (v.found.more) html += `<p class="ed-empty">${t('Résultats limités : précisez la recherche.')}</p>`;
  } else {
    const walk = (dir, depth) => {
      const n = v.nodes.get(dir);
      if (!n) { html += `<p class="ed-empty" style="--d:${depth}">${x.ico('circle-notch')} ${t('Lecture…')}</p>`; return; }
      if (n.error) { html += `<p class="ed-empty">${x.ico('warning')} ${x.esc(n.error)}</p>`; return; }
      if (!n.entries.length) html += `<p class="ed-empty" style="--d:${depth}">${t('Dossier vide')}</p>`;
      for (const e of n.entries) { html += rowHtml(e, depth, false); if (e.dir && v.open.has(e.path)) walk(e.path, depth + 1); }
      if (n.more) html += `<p class="ed-empty" style="--d:${depth}">${t('Liste coupée : ce dossier a trop de fichiers.')}</p>`;
    };
    walk('', 0);
  }
  box.innerHTML = html;
  for (const row of box.querySelectorAll('.ed-row')) row.onclick = () => activate(row);
  // One row takes the Tab key; the arrows move between rows.
  const rows = [...box.querySelectorAll('.ed-row')];
  const cur = rows.find(r => r.dataset.path === (had ?? v.cursor)) || rows.find(r => r.classList.contains('on')) || rows[0];
  if (cur) { cur.tabIndex = 0; v.cursor = cur.dataset.path; if (had != null) cur.focus({ preventScroll: true }); }
  box.scrollTop = top;
}

function setCursor(row) {
  const v = view;
  for (const r of v.el.querySelectorAll('.ed-row[tabindex="0"]')) r.tabIndex = -1;
  row.tabIndex = 0; v.cursor = row.dataset.path;
  row.focus({ preventScroll: true });
  row.scrollIntoView({ block: 'nearest' });
}

async function toggleDir(path, on) {
  const v = view;
  const next = on ?? !v.open.has(path);
  if (next) v.open.add(path); else { for (const d of [...v.open]) if (d === path || d.startsWith(path + '/')) v.open.delete(d); }
  v.cursor = path;
  paintTree();
  v.el.querySelector(`.ed-row[data-path="${CSS.escape(path)}"]`)?.focus({ preventScroll: true });
  if (next) {
    try { await loadDir(path); } catch (e) { if (view === v) { v.open.delete(path); x.toast(e.message, 'error'); } }
    if (view === v) paintTree();
  }
}

function activate(row) {
  const v = view, path = row.dataset.path;
  setCursor(row);
  if (row.classList.contains('out')) {
    const broken = !!row.querySelector('.ph-warning');
    return showBlocked(path, broken ? t('Ce lien ne mène nulle part') : t('Ce lien sort du dossier de la session'),
      broken ? t("Sa cible n'existe plus.") : t("Le deck n'ouvre que les fichiers du dossier de la session. Ouvrez la cible dans votre éditeur de code."));
  }
  if (row.classList.contains('dir')) return toggleDir(path);
  if (v.file?.path === path && !v.file.failed) { if (narrow()) toggleTree(false); else if (v.file.kind === 'text') v.editor?.focus(); return; }
  openFile(path);
}

function treeKeys(e) {
  const row = e.target.closest?.('.ed-row');
  if (!row || e.altKey || e.ctrlKey || e.metaKey) return;
  const rows = [...view.el.querySelectorAll('.ed-row')], i = rows.indexOf(row);
  const go = r => { if (r) setCursor(r); };
  const dir = row.classList.contains('dir'), open = row.getAttribute('aria-expanded') === 'true';
  if (e.key === 'ArrowDown') go(rows[i + 1]);
  else if (e.key === 'ArrowUp') { if (i === 0) $('.ed-side input', view.el).focus(); else go(rows[i - 1]); }
  else if (e.key === 'Home') go(rows[0]);
  else if (e.key === 'End') go(rows.at(-1));
  else if (e.key === 'ArrowRight') { if (dir && !open) toggleDir(row.dataset.path, true); else if (dir) go(rows[i + 1]); }
  else if (e.key === 'ArrowLeft') {
    if (dir && open) toggleDir(row.dataset.path, false);
    else { const lv = +row.getAttribute('aria-level'); go(rows.slice(0, i).reverse().find(r => +r.getAttribute('aria-level') === lv - 1)); }
  } else if (e.key === 'Enter' || e.key === ' ') activate(row);
  else return;
  e.preventDefault();
}

/** Search by name in the whole folder (the tree only knows the folders that were opened). */
async function find(q, keep = false) {
  const v = view;
  if (!v) return;
  v.filter = q.trim();
  if (!v.filter) { v.found = null; paintTree(); return; }
  const seq = v.findSeq = (v.findSeq || 0) + 1;
  let d;
  try { d = await x.api('GET', `/api/sessions/${v.sid}/fs/find?q=${encodeURIComponent(v.filter)}`); } catch (e) { if (!keep) x.toast(e.message, 'error'); return; }
  if (view !== v || seq !== v.findSeq || !v.filter) return;
  v.found = d;
  paintTree();
}

// ---------- File ----------

function showMessage(icon, title, text, actions = '') {
  const v = view, box = $('.ed-msg', v.el);
  box.innerHTML = `<div class="ed-card">${x.ico(icon, 'duotone')}<h3>${x.esc(title)}</h3><p>${x.esc(text)}</p>${actions ? `<div class="ed-acts">${actions}</div>` : ''}</div>`;
  box.hidden = false;
  $('.ed-code', v.el).hidden = true;
  return box;
}

function paintFile() {
  const v = view, f = v.file, bar = $('.ed-file', v.el);
  bar.hidden = !f;
  for (const r of v.el.querySelectorAll('.ed-row')) { const on = !!f && r.dataset.path === f.path; r.classList.toggle('on', on); if (!r.classList.contains('dir')) r.setAttribute('aria-selected', String(on)); }
  if (!f) { paintDirty(); return; }
  const [dir, name] = splitPath(f.path);
  $('.ed-path', bar).innerHTML = `<i class="ph ph-${fileIcon(name)}" aria-hidden="true"></i><span class="ed-d">${x.esc(dir)}</span><b>${x.esc(name)}</b>`;
  $('.ed-lang', bar).textContent = f.kind === 'text' && v.model ? (monaco.languages.getLanguages().find(l => l.id === v.model.getLanguageId())?.aliases?.[0] || v.model.getLanguageId()) : '';
  paintPos(); paintDirty();
}
function paintPos() {
  const v = view, p = v?.file?.kind === 'text' && v.editor?.getPosition();
  $('.ed-pos', v.el).textContent = p ? t('Ligne {l}, colonne {c}', { l: num(p.lineNumber), c: num(p.column) }) : '';
}
function paintDirty() {
  const v = view;
  if (!v) return;
  const dirty = isDirty();
  $('.ed-dot', v.el).hidden = !dirty;
  $('[data-a=save]', v.el).disabled = !dirty || v.saving;
  v.el.classList.toggle('dirty', dirty);
}
function flashState(text) {
  const v = view, el = $('.ed-state', v.el);
  el.textContent = text;
  clearTimeout(v.stateTimer);
  v.stateTimer = setTimeout(() => { if (view === v) el.textContent = ''; }, 2500);
}

/** A file that the deck does not open (binary, too large, link to the outside): says why, in the editor area. */
function showBlocked(path, title, text, abs) {
  const v = view;
  const [, name] = splitPath(path);
  v.file = { path, name, abs, kind: 'blocked' };
  setBanner(null);
  const box = showMessage('file-x', title, text, abs ? `<button type="button" class="btn sm" data-a="out">${x.ico('arrow-square-out')}<span>${x.esc(extLabel(v.sid))}</span></button>` : '');
  const out = $('[data-a=out]', box);
  if (out) out.onclick = () => openOutside(v.sid, abs);
  paintFile();
  if (narrow()) toggleTree(false);
}

async function openFile(path, { line = 0, quiet = false } = {}) {
  const v = view;
  if (!v) return;
  if (v.file?.path !== path && !(await leaveFile())) return;
  if (view !== v) return;
  const seq = ++v.fileSeq;
  if (v.file?.kind === 'text' && v.editor && v.model) v.states.set(v.file.path, v.editor.saveViewState());
  let d;
  try {
    [d] = await Promise.all([x.api('GET', `/api/sessions/${v.sid}/fs/file?path=${encodeURIComponent(path)}`), loadMonaco()]);
  } catch (e) {
    if (view !== v || seq !== v.fileSeq) return;
    if (quiet) return;   // a remembered file that is gone: stay on the list
    const [, name] = splitPath(path);
    v.file = { path, name, kind: 'blocked', failed: true };
    setBanner(null);
    showMessage('warning', t('Ouverture impossible'), e.message);
    paintFile();
    return;
  }
  if (view !== v || seq !== v.fileSeq) return;
  if (d.tooLarge) return showBlocked(d.path, t('Fichier trop volumineux'), t("Ce fichier pèse {size}. L'éditeur du deck ouvre les fichiers de 1 Mo au plus.", { size: size(d.size) }), d.abs);
  if (d.binary) return showBlocked(d.path, t('Fichier binaire'), t("Ce fichier n'est pas du texte : le deck ne peut pas l'afficher."), d.abs);
  await ensureEditor();
  if (view !== v || seq !== v.fileSeq) return;
  setBanner(null);
  // One model at a time: the old one goes first, two models cannot share a name.
  v.editor.setModel(null); v.model?.dispose();
  v.model = monaco.editor.createModel(d.content, languageOf(d.name), monaco.Uri.file(`/${v.sid}/${d.path}`));
  v.file = { path: d.path, name: d.name, abs: d.abs, mtime: d.mtime, bom: d.bom, kind: 'text', saved: v.model.getAlternativeVersionId() };
  v.model.onDidChangeContent(() => paintDirty());
  $('.ed-msg', v.el).hidden = true;
  $('.ed-code', v.el).hidden = false;
  v.editor.setModel(v.model);
  const state = v.states.get(d.path);
  if (state) v.editor.restoreViewState(state);
  if (line > 0) { v.editor.setPosition({ lineNumber: line, column: 1 }); v.editor.revealLineInCenter(line); }
  // Unsaved text that another view pushed aside comes back as an edit: Undo returns to the file on disk.
  if (stash && stash.sid === v.sid && stash.path === d.path) {
    if (stash.content !== d.content) v.model.pushEditOperations([], [{ range: v.model.getFullModelRange(), text: stash.content }], () => null);
    stash = null;
  }
  paintFile();
  v.editor.layout();
  if (narrow()) toggleTree(false);
  if (!quiet || !narrow()) v.editor.focus();
}

async function ensureEditor() {
  const v = view;
  await loadMonaco();
  if (view !== v || v.editor) return;
  // Monaco measures its font once: JetBrains Mono must be there before.
  await document.fonts.load('13px "JetBrains Mono"').catch(() => {});
  if (view !== v || v.editor) return;
  v.editor = monaco.editor.create($('.ed-code', v.el), {
    model: null, theme: 'deck', automaticLayout: true, fontFamily: "'JetBrains Mono', ui-monospace, Menlo, monospace", fontSize: 13, lineHeight: 21, fontLigatures: false,
    minimap: { enabled: v.el.clientWidth >= 1500, renderCharacters: false }, wordWrap: narrow() ? 'on' : 'off', lineNumbersMinChars: narrow() ? 3 : 4, folding: !narrow(),
    scrollBeyondLastLine: false, smoothScrolling: !reduced(), cursorBlinking: reduced() ? 'solid' : 'smooth', cursorSmoothCaretAnimation: 'off', renderLineHighlight: 'line',
    padding: { top: 12, bottom: 12 }, fixedOverflowWidgets: true, stickyScroll: { enabled: false }, bracketPairColorization: { enabled: true }, guides: { indentation: true },
    scrollbar: { verticalScrollbarSize: 12, horizontalScrollbarSize: 12, useShadows: false }, overviewRulerBorder: false, renderWhitespace: 'selection', tabSize: 2, detectIndentation: true,
    unicodeHighlight: { ambiguousCharacters: false }, ariaLabel: t('Contenu du fichier'),
  });
  monaco.editor.remeasureFonts();
  v.editor.onDidChangeCursorPosition(() => paintPos());
}

async function save() {
  const v = view, f = v?.file;
  if (!isDirty() || v.saving) return;
  v.saving = true; paintDirty();
  const version = v.model.getAlternativeVersionId();
  let r, data = {};
  try {
    r = await fetch(`/api/sessions/${v.sid}/fs/file`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: f.path, content: v.model.getValue(), mtime: f.mtime, bom: !!f.bom }) });
    data = await r.json().catch(() => ({}));
  } catch { data = { error: 'Connexion au serveur perdue. Nouvelle tentative…' }; }
  if (view !== v) return;
  v.saving = false;
  if (v.file !== f) return paintDirty();
  if (r?.ok) {
    f.mtime = data.mtime; f.saved = version;
    setBanner(null);
    flashState(t('Enregistré'));
  } else if (r?.status === 409) {
    setBanner({ mtime: data.mtime });   // the file changed on disk: the banner offers the two ways out
  } else x.toast(data.key ? t(data.key, data.vars) : t(data.error || 'Erreur {status}', { status: r?.status }), 'error');
  paintDirty();
  checkDisk();
}

/** Compares the open file with the disk. Clean text follows the disk; unsaved text gets a banner. */
async function checkDisk() {
  const v = view, f = v?.file;
  if (!f || f.kind !== 'text' || v.saving) return;
  let st;
  try { st = await x.api('GET', `/api/sessions/${v.sid}/fs/file?path=${encodeURIComponent(f.path)}&stat=1`); }
  catch { if (view === v && v.file === f && !v.saving) setBanner({ gone: true }); return; }
  if (view !== v || v.file !== f || v.saving) return;
  if (Math.abs(st.mtime - f.mtime) <= 1) { if (v.disk?.gone) setBanner(null); return; }
  if (v.disk && v.disk.mtime === st.mtime) return;   // already said
  if (isDirty()) setBanner({ mtime: st.mtime });
  else reloadFile();
}

/** Takes the text of the disk again, in place: the cursor and the scroll stay where they are. */
async function reloadFile() {
  const v = view, f = v?.file;
  if (!f || f.kind !== 'text') return;
  let d;
  try { d = await x.api('GET', `/api/sessions/${v.sid}/fs/file?path=${encodeURIComponent(f.path)}`); }
  catch { if (view === v && v.file === f) setBanner({ gone: true }); return; }
  if (view !== v || v.file !== f) return;
  if (d.tooLarge || d.binary) { f.saved = v.model.getAlternativeVersionId(); return openFile(f.path); }
  const state = v.editor.saveViewState();
  if (d.content !== v.model.getValue()) v.model.setValue(d.content);
  v.editor.restoreViewState(state);
  Object.assign(f, { mtime: d.mtime, bom: d.bom, saved: v.model.getAlternativeVersionId() });
  setBanner(null);
  paintDirty();
}

/** disk: null | { mtime } (changed on disk while the text has unsaved changes) | { gone: true } */
function setBanner(disk) {
  const v = view, el = $('.ed-banner', v.el);
  v.disk = disk;
  el.hidden = !disk;
  if (!disk) { el.innerHTML = ''; return; }
  el.innerHTML = disk.gone
    ? `${x.ico('warning')}<span>${t("Ce fichier n'existe plus sur le disque. Votre texte reste ici tant que la vue est ouverte.")}</span>`
    : `${x.ico('warning')}<span>${t('Ce fichier a changé sur le disque.')}</span><span class="ed-acts"><button type="button" class="btn sm" data-a="take">${x.ico('arrow-clockwise')}<span>${t('Recharger')}</span></button><button type="button" class="btn sm ghost" data-a="mine">${t('Garder ma version')}</button></span>`;
  if (disk.gone) return;
  $('[data-a=take]', el).onclick = () => reloadFile();
  // Keeping the text of the view: the next save replaces what is on disk.
  $('[data-a=mine]', el).onclick = () => { if (v.file) v.file.mtime = disk.mtime; setBanner(null); v.editor?.focus(); };
}
