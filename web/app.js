// Marcel Deck — interface. Vanilla JS, no build step, no native browser widgets.

import { t, lang, locale, LANGS, setLang, many, comma, pct, sep } from './i18n.js';
import { kbd, keyText, isMac } from './keys.js';
import { initLock, lockGate, lockedNow, noteLock, lockState, securityPane } from './lock.js';
import { sc, hit, setCustom, paintShortcuts, SHORTCUTS, FIXED, comboOf, usable, takenBy, defaultOf } from './shortcuts.js';
import { initGit, paintGit, onGit, gitEvent, openGitView, closeGitView, gitOpen, branchPicker } from './git.js';
import { initTerminal, mountTerminal, onTermMessage, onSocket as termSocket, pruneTerminals, setTerminal, toggleTerminal, terminalOpen, termKey, openFolderTerminal, closeFolderTerminal, folderTerminalOpen, showTerminalTab, paintTermProcs } from './terminal.js';
import { openInEditor } from './external.js';
import { initUpdate, check as checkUpdate, canUpdate, updateInfo, openUpdate } from './update.js';
import { initEditor, openEditor, openFolderEditor, closeEditor, requestClose, editorOpen, editorButton, onFs, openOutside } from './editor.js';
import { initWork, openInbox, refreshInbox, waitingSessions, paintTasks, openTasks, undoFrom, forkSession, worktreeOf, worktreeFields, worktreeChoice, promptsEditor, promptsOf, promptScopeTag, openPromptLibrary, PLACEHOLDER, PROMPT_SIGN, promptSlug, skillsEditor } from './work.js';
import { ownPrivacy, initPrivacy, initChip, paintChip, onPrivacy, refreshPrivacy, tokenizeMessage, unmask, revealCard, dataWriteCard, privacyField, sourcesPane } from './privacy.js';
import { initLevels, chainOf, valueOf, pickFrom, claudeFields, viewField, levelPatch, toolsEditor, toolsDisclosure, LEVEL_NAMES, varsEditor, varsDisclosure, varsDraft, varsFrom, envsEditor, envsDraft, envsPatch, envOf, BUILTIN_VARS } from './levels.js';
import { initStats, cerebroOn, openStats, closeStats, statsOpen, onLive as statsLive, onSessions as statsSessions, onMoney as statsMoney, refreshLedger, ctxRing, speedOf, onLimits as statsLimits, limitRows, limitHead, limLevel, pctTxt as limPct, ago } from './stats.js';
import { initLocal, localPane, micButton, onLocal, onDictate } from './local.js';
import { initCerebro, openCerebro, closeCerebro, cerebroViewOpen, onBrain, onOrg as cerebroOrg } from './cerebro.js';

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const h = html => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const uid = () => Math.random().toString(36).slice(2, 10);
const ico = (name, style) => `<i class="${style ? 'ph-' + style : 'ph'} ph-${name}"></i>`;
const wait = ms => new Promise(r => setTimeout(r, ms));
const debounce = (fn, ms = 120) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const motionOn = () => document.documentElement.dataset.motion !== 'calm' && document.documentElement.dataset.perf !== 'lite' && !matchMedia('(prefers-reduced-motion: reduce)').matches;
const sessionsLabel = n => many(n) ? t('{n} sessions', { n }) : t('{n} session', { n });
const subsLabel = (n, running) => (many(n) ? t('{n} sous-agents', { n }) : t('{n} sous-agent', { n })) + (running ? sep() + t('{n} au travail', { n: running }) : '');
const pctTxt = pct;

// ---------- Static data ----------

const MODES = [
  { value: 'default', label: t('Demander'), icon: 'ph ph-hand-palm', sub: t('Claude demande avant d\'agir') },
  { value: 'auto', label: t('Auto'), icon: 'ph ph-shield-check', sub: t('Claude juge chaque action et demande en cas de doute') },
  { value: 'acceptEdits', label: t('Accepter les modifs'), icon: 'ph ph-pencil-simple-line', sub: t('Modifie les fichiers sans demander, demande pour le reste') },
  { value: 'plan', label: t('Plan'), icon: 'ph ph-map-trifold', sub: t('Prépare un plan, sans rien modifier') },
  { value: 'bypassPermissions', label: t('Tout autoriser'), icon: 'ph ph-lightning', sub: t('Claude agit sans jamais demander') },
];
// Models: Claude Code gives the list for each org, with versions (GET /api/orgs/:id/models).
// FALLBACK_MODELS is used only while the list loads or when the call fails.
const FAMILY = {
  fable: { icon: 'ph ph-star-four', sub: t('Le plus capable, pour les tâches longues et difficiles') },
  opus: { icon: 'ph ph-brain', sub: t('Pour les tâches complexes du quotidien') },
  sonnet: { icon: 'ph ph-lightning', sub: t('Efficace pour les tâches courantes') },
  haiku: { icon: 'ph ph-feather', sub: t('Le plus rapide, le moins cher') },
};
const FALLBACK_MODELS = ['', 'opus', 'sonnet', 'haiku'].map(v => ({ value: v, name: v ? v[0].toUpperCase() + v.slice(1) : t('Défaut'), resolved: v }));
const familyOf = name => String(name).split(' ')[0].toLowerCase();
// Effort: how much Claude thinks before answering. '' = the model's own default.
const EFFORTS = [
  { value: '', label: t('Auto'), icon: 'ph ph-gauge', sub: t("L'effort par défaut du modèle") },
  { value: 'low', label: t('Faible'), icon: 'ph ph-gauge', sub: t('Réponses rapides, peu de réflexion') },
  { value: 'medium', label: t('Moyen'), icon: 'ph ph-gauge', sub: t('Un bon équilibre') },
  { value: 'high', label: t('Élevé'), icon: 'ph ph-gauge', sub: t('Réfléchit plus, répond moins vite') },
  { value: 'xhigh', label: t('Très élevé'), short: t('Très élevé'), icon: 'ph ph-gauge', sub: t('Pour les tâches difficiles') },
  { value: 'max', label: t('Maximum'), short: t('Max'), icon: 'ph ph-gauge', sub: t('Le plus approfondi, le plus lent et le plus coûteux') },
];
const ULTRACODE_SUB = t('Claude découpe le travail et lance plusieurs agents en parallèle. Plus lent et plus coûteux : pour les grosses tâches.');

// Grids: the standard ones, then wide ones for 21:9 and 32:9 screens.
const LAYOUTS = [
  { id: '1', cols: 1, rows: 1 }, { id: '2', cols: 2, rows: 1 }, { id: '3', cols: 3, rows: 1 },
  { id: '4', cols: 2, rows: 2 }, { id: '6', cols: 3, rows: 2 },
  { id: '4c', cols: 4, rows: 1, wide: true }, { id: '8', cols: 4, rows: 2, wide: true },
  { id: '5c', cols: 5, rows: 1, wide: true }, { id: '10', cols: 5, rows: 2, wide: true },
  { id: '6c', cols: 6, rows: 1, wide: true }, { id: '12', cols: 6, rows: 2, wide: true },
  { id: '8c', cols: 8, rows: 1, wide: true }, { id: '16', cols: 8, rows: 2, wide: true },
];
// Language Claude answers in (value = its English name, as the server expects it). '' follows the user's own language.
const CLAUDE_LANGS = () => [{ value: '', label: t('Automatique (suit votre langue)') }, ...[['French', 'Français'], ['English', 'English'], ['Spanish', 'Español'], ['German', 'Deutsch'], ['Italian', 'Italiano'], ['Portuguese', 'Português'], ['Dutch', 'Nederlands'], ['Japanese', '日本語'], ['Chinese', '中文'], ['Korean', '한국어']].map(([value, label]) => ({ value, label }))];
const MIN_PANE = 360;      // narrowest usable pane, in px
const MIN_PANE_H = 300;    // lowest usable pane: header, a few lines, composer
const ORG_ICONS = ['planet', 'briefcase', 'house', 'rocket', 'code', 'flask', 'game-controller', 'palette', 'buildings', 'coffee', 'heart', 'graduation-cap', 'wrench', 'globe', 'cube', 'atom', 'lightbulb', 'robot', 'shooting-star', 'sparkle'];

const THEMES = {
  nebula: { name: t('Nébuleuse'), dark: true, ambiance: 'stars', v: { bg: '#0d0f24', glow1: '#2a1f66', glow2: '#0f3f5a', deck: '#151936', deck2: '#1b2045', sunken: '#0e1129', line: '#272c56', line2: '#363c70', text: '#e7e9ff', muted: '#8a90bd', faint: '#5a6091', accent: '#a68bff', accent2: '#67e4ff', 'on-accent': '#140e33', run: '#67e4ff', wait: '#ffc56b', done: '#5ff0b4', err: '#ff6f92' } },
  aurora: { name: t('Aurore'), dark: true, ambiance: 'stars', v: { bg: '#061619', glow1: '#0c4d45', glow2: '#1a2f6b', deck: '#0c2226', deck2: '#112c31', sunken: '#071a1d', line: '#1b3d41', line2: '#285257', text: '#e3fbf6', muted: '#85b3ab', faint: '#4f7a74', accent: '#3ee6c1', accent2: '#7aa7ff', 'on-accent': '#042019', run: '#7aa7ff', wait: '#ffd166', done: '#9cf27a', err: '#ff6b81' } },
  synthwave: { name: t('Synthwave'), dark: true, ambiance: 'grid', v: { bg: '#12081f', glow1: '#5a1370', glow2: '#0d2e5c', deck: '#1b0f2e', deck2: '#24143b', sunken: '#0f0719', line: '#36204f', line2: '#4a2d69', text: '#fbeaff', muted: '#b48fc9', faint: '#75568c', accent: '#ff4fd8', accent2: '#4fd1ff', 'on-accent': '#2a0322', run: '#4fd1ff', wait: '#ffd24f', done: '#5cf2b0', err: '#ff5e7e' } },
  magma: { name: t('Magma'), dark: true, ambiance: 'dots', v: { bg: '#170b0c', glow1: '#5a1a12', glow2: '#3d1640', deck: '#22100f', deck2: '#2c1513', sunken: '#140808', line: '#43211d', line2: '#5a2d27', text: '#ffece6', muted: '#c2948a', faint: '#7f5a53', accent: '#ff7a45', accent2: '#ffcc66', 'on-accent': '#2a0c02', run: '#ffb04a', wait: '#f5e663', done: '#7ee8a2', err: '#ff5c7a' } },
  graphite: { name: t('Graphite'), dark: true, ambiance: 'none', v: { bg: '#0f1113', glow1: '#2a2f36', glow2: '#1b2a33', deck: '#171a1d', deck2: '#1e2226', sunken: '#0c0e10', line: '#2a2f34', line2: '#3a4046', text: '#eceef0', muted: '#9aa3ab', faint: '#626b73', accent: '#c8d3dd', accent2: '#8fd3ff', 'on-accent': '#111417', run: '#8fd3ff', wait: '#ffcc66', done: '#6fe3a8', err: '#ff6b7a' } },
  porcelain: { name: t('Porcelaine'), dark: false, ambiance: 'dots', v: { bg: '#eceef6', glow1: '#cfc8ff', glow2: '#bfe7f2', deck: '#ffffff', deck2: '#f6f7fc', sunken: '#f0f1f8', line: '#dcdff0', line2: '#c5c9e0', text: '#191b33', muted: '#5d6283', faint: '#9196b5', accent: '#5b4bff', accent2: '#0ea5c6', 'on-accent': '#ffffff', run: '#0ea5c6', wait: '#d98a00', done: '#12a36b', err: '#e0355d' } },
  abyss: { name: t('Abysse'), dark: true, ambiance: 'fireflies', v: { bg: '#04101c', glow1: '#06385a', glow2: '#0a4a44', deck: '#0a1b2b', deck2: '#0f2436', sunken: '#051320', line: '#17344a', line2: '#224863', text: '#e2f4ff', muted: '#84a8bf', faint: '#4e7088', accent: '#2fd6d0', accent2: '#7dffa8', 'on-accent': '#02201f', run: '#4fb8ff', wait: '#ffcf6b', done: '#7dffa8', err: '#ff6b88' } },
  forest: { name: t('Forêt'), dark: true, ambiance: 'relief', v: { bg: '#0b130e', glow1: '#1f4a2a', glow2: '#4a3a12', deck: '#121d16', deck2: '#17251c', sunken: '#09100b', line: '#24382a', line2: '#324c3a', text: '#ecf5e8', muted: '#98ae9a', faint: '#5f7663', accent: '#8fd16a', accent2: '#f0b24a', 'on-accent': '#11210a', run: '#7fd0c0', wait: '#f0b24a', done: '#8fe38a', err: '#ff7566' } },
  midnight: { name: t('Minuit'), dark: true, ambiance: 'constellations', v: { bg: '#000000', glow1: '#0a1a3a', glow2: '#101018', deck: '#0a0a0c', deck2: '#111114', sunken: '#000000', line: '#222228', line2: '#33333c', text: '#f4f6fa', muted: '#9aa0ad', faint: '#5e6470', accent: '#4d8dff', accent2: '#e8eefc', 'on-accent': '#00112e', run: '#4d8dff', wait: '#ffc857', done: '#5fe3a1', err: '#ff5d73' } },
  sand: { name: t('Sable'), dark: false, ambiance: 'relief', v: { bg: '#f3ece0', glow1: '#f2cfa8', glow2: '#e9d9a8', deck: '#fffdf8', deck2: '#faf5ea', sunken: '#f1e9da', line: '#e4d8c2', line2: '#d1c2a6', text: '#2b2118', muted: '#6f5f4d', faint: '#a39480', accent: '#c2512b', accent2: '#a8730a', 'on-accent': '#ffffff', run: '#1f7f9c', wait: '#b97a00', done: '#2f8f5b', err: '#cc3344' } },
  mint: { name: t('Menthe'), dark: false, ambiance: 'dots', v: { bg: '#e9f4f0', glow1: '#b9ecd9', glow2: '#b8dff0', deck: '#ffffff', deck2: '#f4faf8', sunken: '#ecf5f2', line: '#d5e6e0', line2: '#bcd4cc', text: '#10302a', muted: '#4d6b64', faint: '#7c978f', accent: '#087a62', accent2: '#0e7fa6', 'on-accent': '#ffffff', run: '#0e7fa6', wait: '#c98600', done: '#1c9a55', err: '#d93a5b' } },
  lavender: { name: t('Lavande'), dark: false, ambiance: 'waves', v: { bg: '#f0edf7', glow1: '#dcc9ff', glow2: '#ffd0e4', deck: '#ffffff', deck2: '#f8f6fc', sunken: '#f1eef8', line: '#e0daee', line2: '#cbc2df', text: '#241b3a', muted: '#665c82', faint: '#9c93b6', accent: '#7a45e0', accent2: '#c93f85', 'on-accent': '#ffffff', run: '#3f7fd6', wait: '#cf8400', done: '#16a070', err: '#dc3558' } },
};
// The canvas draws every ambiance but `dots` (style sheet) and `none`.
const AMBIANCES = [
  { value: 'stars', label: t('Étoiles'), icon: 'shooting-star' }, { value: 'constellations', label: t('Constellations'), icon: 'graph' },
  { value: 'aurora', label: t('Aurores'), icon: 'rainbow' }, { value: 'fireflies', label: t('Lucioles'), icon: 'star-four' },
  { value: 'rain', label: t('Pluie'), icon: 'cloud-rain' }, { value: 'waves', label: t('Vagues'), icon: 'waves' },
  { value: 'grid', label: t('Grille'), icon: 'grid-four' }, { value: 'dots', label: t('Points'), icon: 'dots-nine' },
  { value: 'relief', label: t('Relief'), icon: 'mountains' }, { value: 'none', label: t('Sobre'), icon: 'square' },
];
const STILL_AMBIANCES = ['none', 'dots'];
// Ambiances that were removed, and the one that took their place.
const OLD_AMBIANCES = { grain: 'relief' };

// ---------- State ----------

const state = {
  info: null,
  orgs: [],
  sessions: new Map(),
  logs: new Map(),
  loading: new Map(),
  prev: new Map(),
  limits: new Map(),      // org id -> plan limits pushed by the server
  procs: [],              // terminals that have a running job, pushed by the server: [{ id, tab, owner, title, jobs }]
  ui: null,
  ws: null,
  draftTheme: null,       // theme being edited, previewed live
  draftSound: null,       // { orgId, sound } being edited, used live by chime()
};

const org = id => state.orgs.find(o => o.id === id);
const activeOrg = () => org(state.ui.activeOrg) || state.orgs[0];
const status = s => !s ? 'idle' : (s.status === 'idle' && s.unread ? 'unread' : s.status);
const orgSessions = (id = activeOrg().id) => [...state.sessions.values()].filter(s => s.orgId === id);

function orgUi(id = activeOrg().id) {
  state.ui.orgs ||= {};
  const u = state.ui.orgs[id] ||= {};
  if (!u.boards?.length) { const b = { id: uid(), name: t('Principal'), layout: '2', panes: [null, null] }; u.boards = [b]; u.active = b.id; }
  u.focus ??= 0; u.closed ||= [];
  if (!u.boards.some(b => b.id === u.active)) u.active = u.boards[0].id;
  return u;
}
const board = () => { const u = orgUi(); return u.boards.find(b => b.id === u.active); };
const MAX_COLS = 8, MAX_ROWS = 2;   // a third row leaves no room to read and write
/** A layout by its id: one of LAYOUTS, or any grid picked in the top bar ("5x2"). */
const layoutOf = id => {
  const known = LAYOUTS.find(l => l.id === id), m = !known && /^([1-8])x([1-2])$/.exec(id || '');
  return known || (m ? { id, cols: +m[1], rows: +m[2] } : LAYOUTS[1]);
};
const layoutId = (cols, rows) => LAYOUTS.find(l => l.cols === cols && l.rows === rows)?.id || `${cols}x${rows}`;

let uiTimer;
function saveUi() {
  localStorage.setItem('deck.ui', JSON.stringify(state.ui));
  clearTimeout(uiTimer);
  uiTimer = setTimeout(() => api('PUT', '/api/ui', state.ui).catch(() => {}), 400);
}

const modelLists = new Map(); // orgId -> list, or the Promise that loads it
function loadModels(orgId) {
  const have = modelLists.get(orgId);
  if (Array.isArray(have)) return Promise.resolve(have);
  if (have) return have;
  const p = api('GET', `/api/orgs/${orgId}/models`)
    .then(list => { modelLists.set(orgId, list); $$('.pane[data-sid]').forEach(pane => updatePane(pane, state.sessions.get(pane.dataset.sid))); return list; })
    .catch(() => { modelLists.set(orgId, FALLBACK_MODELS); setTimeout(() => modelLists.delete(orgId), 60e3); return FALLBACK_MODELS; });
  modelLists.set(orgId, p);
  return p;
}
function onModels(msg) {
  if (!msg.orgId) return;
  modelLists.delete(msg.orgId);
  loadModels(msg.orgId);
  if (msg.cc && msg.orgId === activeOrg()?.id) toast(t('Claude Code {version} : modèles à jour', { version: msg.cc }), 'info', 'sparkle');
}
const modelsNow = orgId => { const v = modelLists.get(orgId); return Array.isArray(v) ? v : FALLBACK_MODELS; };
// Name of the model a session uses: 'opus' gives 'Opus 5.5'; '' gives the model behind the default.
function modelName(orgId, value = '') {
  const list = modelsNow(orgId), row = list.find(m => m.value === value);
  if (!row) return value;
  return value === '' ? (list.find(m => m.value && m.resolved === row.resolved)?.name || t('Défaut')) : row.name;
}
/** The levels of a session, most specific first: the session, its space, its organization, the application (levels.js). */
const sessionChain = s => { const o = org(s.orgId); return chainOf({ session: s, space: o && spaceOf(o, s.spaceId || ''), org: o }); };
// Dropdown options: the default, the newest model of each family, then the older versions.
function modelOptions(list, current = '') {
  const def = list.find(m => m.value === '');
  const defName = def && list.find(m => m.value && m.resolved === def.resolved)?.name;
  const order = ['fable', 'opus', 'sonnet', 'haiku'], rank = m => (order.indexOf(familyOf(m.name)) + 1) || 9;
  const latest = [], older = [], fams = new Set(), ids = new Set();
  for (const m of list) {
    if (m.value === '' || ids.has(m.resolved)) continue;
    ids.add(m.resolved);
    (fams.has(familyOf(m.name)) ? older : latest).push(m);
    fams.add(familyOf(m.name));
  }
  const ver = m => parseFloat(String(m.name).split(' ')[1]) || 0;
  latest.sort((a, b) => rank(a) - rank(b));
  older.sort((a, b) => rank(a) - rank(b) || ver(b) - ver(a));
  const opt = (m, sub = true) => ({ value: m.value, label: m.name, icon: FAMILY[familyOf(m.name)]?.icon || 'ph ph-cpu', sub: sub ? FAMILY[familyOf(m.name)]?.sub : undefined });
  const out = [{ value: '', label: defName ? t('Par défaut ({name})', { name: defName }) : t('Par défaut'), icon: 'ph ph-cpu', sub: t('Le choix recommandé par Claude Code') }, ...latest.map(m => opt(m))];
  if (older.length) out.push({ heading: t('Versions précédentes') }, ...older.map(m => opt(m, false)));
  if (current && !out.some(o => o.value === current)) out.push({ value: current, label: current, icon: 'ph ph-cpu' });
  return out;
}

// ---------- Money and tokens ----------

// Claude Code gives costs in US dollars. They are shown in the chosen currency at the day's
// European Central Bank rate (fetched by the server, refreshed every 6 hours).
const CURRENCIES = [
  ['EUR', t('Euro')], ['USD', t('Dollar américain')], ['GBP', t('Livre sterling')], ['CHF', t('Franc suisse')], ['CAD', t('Dollar canadien')],
  ['AUD', t('Dollar australien')], ['JPY', t('Yen')], ['CNY', t('Yuan')], ['INR', t('Roupie indienne')], ['BRL', t('Réal brésilien')],
  ['SEK', t('Couronne suédoise')], ['NOK', t('Couronne norvégienne')], ['DKK', t('Couronne danoise')], ['PLN', t('Złoty')], ['MXN', t('Peso mexicain')],
];
let fx = { rates: { USD: 1 } };
// The currency is a setting of the organization. An older version kept one choice for the whole app: it stays the fallback.
const currency = () => (state.orgs?.length && activeOrg()?.currency) || state.ui?.currency || 'USD';
const money = (usd, { digits } = {}) => {
  const c = fx.rates[currency()] ? currency() : 'USD';
  const v = (usd || 0) * (fx.rates[c] || 1);
  const d = digits ?? (c === 'JPY' ? 0 : v !== 0 && Math.abs(v) < 0.1 ? 3 : 2);
  // « $ » rather than « $US »: shorter.
  return new Intl.NumberFormat(locale(), { style: 'currency', currency: c, currencyDisplay: c === 'USD' ? 'narrowSymbol' : 'symbol', minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
};
// The unit changes where the rounded figure does ("999,6 k" would read "1000 k"); the space before it never breaks.
const fmtTok = n => !n ? '0' : n >= 999_500 ? `${(n / 1e6).toFixed(n >= 9_950_000 ? 0 : 1).replace('.', comma() ? ',' : '.')} M` : n >= 999.5 ? `${Math.round(n / 1e3)} k` : String(Math.round(n));
// A subscription is not billed per token: its amounts are what the same use would cost at the API price.
const planOrg = orgId => { const o = org(orgId); return !!o && o.auth !== 'api'; };
const PLAN_TIP = () => t("Équivalent au tarif de l'API : votre forfait n'est pas facturé au token.");
/** The cost of a session or of a turn as the user reads it: "≈" before an estimate, "éq." on a subscription. */
const costText = (usd, orgId, approx) => { const v = `${approx ? '≈ ' : ''}${money(usd)}`; return planOrg(orgId) ? t('éq. {amount}', { amount: v }) : v; };
/** The same as HTML for the usage pill: the "éq." part is an element of its own, lighter, and dropped in a very narrow pane. */
const costHtml = (usd, orgId, approx) => { const v = esc(`${approx ? '≈ ' : ''}${money(usd)}`); return planOrg(orgId) ? esc(t('éq. {amount}', { amount: '\u0001' })).split('\u0001').map(p => p ? `<span class="eq">${p}</span>` : '').join(v) : v; };
const effortLabel = v => (EFFORTS.find(e => e.value === (v || '')) || EFFORTS[0]).label;
/** Name of an exact model id ('claude-opus-5-5' gives 'Opus 5.5'). */
function modelLabel(orgId, id) {
  const row = modelsNow(orgId).find(m => m.value && (m.resolved === id || m.value === id));
  if (row) return row.name;
  const m = String(id).match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?/);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? '.' + m[3] : ''}` : String(id);
}
async function loadRates() {
  try { fx = await api('GET', '/api/rates'); } catch { /* keep the last rates */ }
  repaintMoney();
}
function repaintMoney() {
  if (!state.ui) return;
  renderRail();
  for (const pane of $$('.pane[data-sid]')) { const s = state.sessions.get(pane.dataset.sid); paintUsage(pane, s); $$('.result-line [data-usd]', pane).forEach(el => { el.textContent = costText(+el.dataset.usd, s?.orgId, el.dataset.approx != null); }); }
  statsMoney();
}
setInterval(loadRates, 6 * 3600e3);

async function api(method, url, body, proof) {
  const r = await fetch(url, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...proof }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  // A critical action asks to be sure that a person is at the computer: prove it, then send the request again.
  if (r.status === 428 && data.key === 'presence') {
    const next = await presenceProof(data);
    if (!next) throw Object.assign(new Error(t('Confirmation annulée.')), { status: 428, data, cancelled: true });
    return api(method, url, body, next);
  }
  // `status` and `data` ride on the error: a 409 carries what the caller shows (a file conflict, running processes).
  if (r.status === 423 && data.code === 'locked') lockedNow(true);   // the deck was locked meanwhile: the lock screen
  if (r.status === 401 && data.key === 'auth') { signedOut(); throw Object.assign(new Error(t("Cet appareil n'est plus connecté à l'ordinateur.")), { status: 401, data }); }
  if (!r.ok) throw Object.assign(new Error(data.key ? t(data.key, data.vars) : data.error ? t(data.error) : t('Erreur {status}', { status: r.status })), { status: r.status, data });
  return data;
}
/**
 * The headers that prove a person is there, or null when the person gives up. `data`: the answer 428 of the server.
 * 'os': Touch ID or the password of the Mac. The system dialog shows on the computer; there is nothing to show here.
 * 'code': the code of the application, asked in a small dialog (it asks again after a wrong one).
 */
async function presenceProof(data) {
  if (data.mode === 'os') {
    const r = await fetch('/api/presence/os', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: data.reason }) });
    const d = await r.json().catch(() => ({}));
    return r.ok ? { 'x-presence-grant': d.grant } : null;
  }
  if (data.wrong) toast(t('Code incorrect.'), 'error');
  const code = await askAppCode();
  return code ? { 'x-presence-code': code } : null;
}
/** The code of the application, in a small dialog. Resolves to the code, or null when cancelled. */
function askAppCode() {
  return new Promise(resolve => {
    let given = null;
    const { el, close } = dialog(`<header><h2>${ico('shield-check')} ${t("Code de l'application")}</h2></header><div class="body"><input class="field-input" type="password" autocomplete="off" maxlength="64" aria-label="${t("Code de l'application")}"></div><footer><button class="btn ghost" data-a="no">${t('Annuler')}</button><button class="btn accent" data-a="ok">${t('Continuer')}</button></footer>`, { html: true, className: 'small', onClose: () => resolve(given) });
    const input = $('input', el);
    const ok = () => { if (!input.value) return input.focus(); given = input.value; close(); };
    $('[data-a=ok]', el).onclick = ok;
    $('[data-a=no]', el).onclick = close;
    input.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); ok(); } };
    setTimeout(() => input.focus(), 60);
  });
}

// ---------- A device that waits to be paired ----------
// The computer shows the name and six digits; the device shows the same six digits. The person accepts or refuses here.
const pairCards = new Map();   // id of the waiting pairing -> its dialog
function onPairing(list) {
  const ids = new Set(list.map(w => w.id));
  for (const [id, close] of pairCards) if (!ids.has(id)) { pairCards.delete(id); close(); }   // decided elsewhere, or too old
  for (const w of list) if (!pairCards.has(w.id)) pairCard(w);
}
function pairCard(w) {
  const { el, close } = dialog(`<header><h2>${ico('device-mobile')} ${t('Nouvel appareil')}</h2><p>${esc(w.name)}</p></header>
    <div class="body"><div class="pair-digits" aria-live="polite">${esc(w.digits.slice(0, 3))} ${esc(w.digits.slice(3))}</div><p class="help">${t('Le même code s’affiche sur l’appareil.')}</p></div>
    <footer><button class="btn ghost" data-a="no">${t('Refuser')}</button><button class="btn accent" data-a="ok">${t('Accepter')}</button></footer>`,
  { html: true, className: 'small', onClose: () => pairCards.delete(w.id) });
  pairCards.set(w.id, close);
  const decide = (verb) => api('POST', `/api/auth/waiting/${w.id}/${verb}`).then(() => { close(); if (verb === 'accept') toast(t('Appareil appairé : {name}', { name: w.name }), 'success'); }).catch(e => { close(); toast(e.message, 'error'); });
  $('[data-a=ok]', el).onclick = () => decide('accept');
  $('[data-a=no]', el).onclick = () => decide('refuse');
}

// The interface runs on a paired device (a phone), not on the computer of the deck.
const onDevice = () => !!state.info?.device;
// A device that only follows: the server refuses what is not reading the sessions and answering Claude (server/auth.mjs).
const following = () => state.info?.device?.access === 'follow';
// The mobile app shows this interface in its own web view: its first page pairs and signs in.
const inShell = !!window.__MARCEL_DECK_MOBILE__;   // set by the app on every page (mobile/src-tauri/src/lib.rs)
const toShell = why => { location.href = `marceldeck://shell${why ? `?${why}` : ''}`; };   // the app catches this link
// The session of a device ends after a day, or when the computer removes the device.
let signedOutShown = false;
function signedOut() {
  if (signedOutShown) return;
  signedOutShown = true;
  if (inShell) return toShell('ended');
  toast(t("Cet appareil n'est plus connecté à l'ordinateur."), 'error');
}

// ---------- Theme ----------

function resolveTheme(t = {}) {
  const p = THEMES[t.preset] || THEMES.nebula;
  const v = { ...p.v };
  if (Number.isFinite(t.hue)) {
    v.accent = p.dark ? `hsl(${t.hue} 90% 72%)` : `hsl(${t.hue} 78% 48%)`;
    v['on-accent'] = p.dark ? `hsl(${t.hue} 70% 9%)` : '#ffffff';
  }
  return { v, dark: p.dark, ambiance: OLD_AMBIANCES[t.ambiance] || t.ambiance || p.ambiance, motion: t.motion || 'full' };
}

function applyTheme(t) {
  const r = resolveTheme(t);
  const root = document.documentElement;
  for (const [k, val] of Object.entries(r.v)) root.style.setProperty('--' + k, val);
  root.style.colorScheme = r.dark ? 'dark' : 'light';
  root.dataset.motion = r.motion;
  root.dataset.amb = r.ambiance;
  $('meta[name=theme-color]').content = r.v.bg;
  bg.set(r);
}

const tileVars = o => { const r = resolveTheme(o?.theme); return `--t-a:${r.v.accent};--t-b:${r.v.accent2};--t-on:${r.v['on-accent']}`; };
const miniTile = (o, style = '') => `<span class="mini-tile" style="${tileVars(o)};${style}">${ico(o.icon || 'planet', 'fill')}</span>`;

// ---------- Animated background (stars, perspective grid) ----------

const bg = (() => {
  const c = $('#bg'), ctx = c.getContext('2d');
  let mode = 'stars', motion = 'full', col = {}, w = 0, h = 0, stars = [], parts = [], field = null, raf = 0, last = 0, t = 0, shoot = null, nextShoot = 5;
  const rnd = (a, b) => a + Math.random() * (b - a);
  const clamp = (n, a, b) => Math.max(a, Math.min(b, Math.round(n)));
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  let dpr = 1;

  function resize() {
    dpr = Math.min(devicePixelRatio || 1, 2);
    w = innerWidth; h = innerHeight; c.width = w * dpr; c.height = h * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    stars = Array.from({ length: Math.round(w * h / 6500) }, () => ({ x: Math.random() * w, y: Math.random() * h, z: Math.random() * .85 + .15, p: Math.random() * 6.28 }));
    seed();
    draw(0);
  }
  /** The moving things of the current ambiance, for the current size. */
  function seed() {
    const area = w * h, make = (n, f) => Array.from({ length: n }, f);
    if (mode === 'rain') parts = make(clamp(area / 16000, 30, 260), () => ({ x: rnd(0, w), y: rnd(0, h), z: rnd(.3, 1) }));
    else if (mode === 'fireflies') parts = make(clamp(area / 36000, 12, 60), () => ({ x: rnd(0, w), y: rnd(0, h), a: rnd(0, 6.28), v: rnd(6, 18), p: rnd(0, 6.28), f: rnd(.5, 1.3), r: rnd(1.4, 2.8), k: Math.random() }));
    else if (mode === 'constellations') parts = make(clamp(area / 20000, 18, 110), () => ({ x: rnd(0, w), y: rnd(0, h), vx: rnd(-5, 5), vy: rnd(-5, 5), p: rnd(0, 6.28) }));
    else parts = [];
  }
  function drawAurora() {
    // Three curtains of light: columns whose top and height follow slow waves.
    const step = 6, bands = [[col.accent, .2, .26, 0], [col.accent2, .32, .22, 2.1], [col.accent, .12, .16, 4.2]];
    for (const [color, top, tall, ph] of bands) {
      const g = ctx.createLinearGradient(0, 0, 0, 1);
      g.addColorStop(0, 'transparent'); g.addColorStop(.35, color); g.addColorStop(1, 'transparent');
      ctx.fillStyle = g;
      for (let x = 0; x < w; x += step) {
        const k = x / w * 6.28;
        const y = h * (top + .07 * Math.sin(k * 1.3 + t * .16 + ph) + .04 * Math.sin(k * 3.1 - t * .11 + ph));
        const hh = h * tall * (1 + .35 * Math.sin(k * 2.2 + t * .21 + ph * 2));
        ctx.globalAlpha = col.starA * (.11 + .1 * (1 + Math.sin(k * 1.7 + t * .3 + ph)) / 2);
        ctx.setTransform(dpr, 0, 0, dpr * hh, x * dpr, y * dpr); ctx.fillRect(0, 0, step, 1);
      }
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function drawRain(dt) {
    ctx.strokeStyle = col.star; ctx.lineWidth = 1; ctx.lineCap = 'round';
    for (const d of parts) {
      d.y += (260 + 420 * d.z) * dt; d.x -= 40 * d.z * dt;
      if (d.y > h + 20) { d.y = -20; d.x = rnd(0, w + 60); }
      const len = 8 + 18 * d.z;
      ctx.globalAlpha = col.starA * (.06 + .2 * d.z);
      ctx.beginPath(); ctx.moveTo(d.x, d.y); ctx.lineTo(d.x + len * .1, d.y - len); ctx.stroke();
    }
  }
  function drawFireflies(dt) {
    for (const f of parts) {
      f.a += rnd(-1.2, 1.2) * dt; f.x += Math.cos(f.a) * f.v * dt; f.y += Math.sin(f.a) * f.v * dt;
      if (f.x < -10) f.x = w + 10; else if (f.x > w + 10) f.x = -10;
      if (f.y < -10) f.y = h + 10; else if (f.y > h + 10) f.y = -10;
      const on = Math.max(0, Math.sin(t * f.f + f.p)) ** 2;
      if (on < .02) continue;
      const color = f.k > .7 ? col.accent : col.accent2, halo = f.r * 9;
      const g = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, halo);
      g.addColorStop(0, color); g.addColorStop(1, 'transparent');
      ctx.fillStyle = g; ctx.globalAlpha = col.starA * on * .28; ctx.fillRect(f.x - halo, f.y - halo, halo * 2, halo * 2);
      ctx.fillStyle = color; ctx.globalAlpha = col.starA * on * .9; ctx.beginPath(); ctx.arc(f.x, f.y, f.r, 0, 6.29); ctx.fill();
    }
  }
  function drawWaves() {
    ctx.lineWidth = 1.2;
    for (let i = 0; i < 6; i++) {
      const base = h * (.5 + i * .085), amp = 14 + i * 5;
      ctx.strokeStyle = i % 2 ? col.accent2 : col.accent; ctx.globalAlpha = col.starA * (.1 + i * .03);
      ctx.beginPath();
      for (let x = -20; x <= w + 20; x += 16) {
        const y = base + Math.sin(x * .0042 + t * (.32 + i * .05) + i * 1.7) * amp + Math.sin(x * .011 - t * .22 + i) * amp * .35;
        if (x === -20) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  }
  // The four edges of a cell crossed by a contour, for each of the 16 cases of marching squares
  // (corners: top left 8, top right 4, bottom right 2, bottom left 1; edges: top 0, right 1, bottom 2, left 3).
  const CROSS = [[], [3, 2], [2, 1], [3, 1], [0, 1], [3, 0, 2, 1], [0, 2], [3, 0], [3, 0], [0, 2], [0, 1, 3, 2], [0, 1], [3, 1], [2, 1], [3, 2], []];
  function drawRelief() {
    // Contour lines of a slow, folded landscape, as on a survey map: every fifth line is stronger.
    const cell = Math.max(12, Math.sqrt(w * h / 12000)), cols = Math.ceil(w / cell) + 1, rows = Math.ceil(h / cell) + 1;
    if (!field || field.length !== cols * rows) field = new Float32Array(cols * rows);
    const s = t * .06, unit = Math.max(320, Math.min(w, h) * .55);
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
      const x = i * cell / unit, y = j * cell / unit;
      const wx = x + .5 * Math.sin(y * 1.7 + s * 1.3), wy = y + .5 * Math.cos(x * 1.4 - s);
      field[j * cols + i] = Math.sin(wx * 2.1 + s) + Math.sin(wy * 2.6 - s * .7) + .55 * Math.sin((wx + wy) * 3.3 + s * 1.2) + .35 * Math.sin((wx - wy) * 4.4 - s * .9);
    }
    const at = (v0, v1, l) => (l - v0) / (v1 - v0);
    // Each cell adds its own piece of line: round caps close the joins between pieces.
    ctx.lineWidth = 1; ctx.lineCap = 'round';
    for (let k = -12; k <= 12; k++) {
      const level = k * .2, major = k % 5 === 0;
      ctx.strokeStyle = major ? col.accent : col.star;
      ctx.globalAlpha = col.starA * (major ? .2 : .085);
      ctx.beginPath();
      for (let j = 0; j < rows - 1; j++) for (let i = 0; i < cols - 1; i++) {
        const a = field[j * cols + i], b = field[j * cols + i + 1], c = field[(j + 1) * cols + i + 1], d = field[(j + 1) * cols + i];
        const cross = CROSS[(a > level) << 3 | (b > level) << 2 | (c > level) << 1 | (d > level)];
        if (!cross.length) continue;
        const x0 = i * cell, y0 = j * cell;
        for (let n = 0; n < cross.length; n += 2) for (let m = 0; m < 2; m++) {
          const e = cross[n + m];
          const px = e === 0 ? x0 + at(a, b, level) * cell : e === 2 ? x0 + at(d, c, level) * cell : e === 1 ? x0 + cell : x0;
          const py = e === 3 ? y0 + at(a, d, level) * cell : e === 1 ? y0 + at(b, c, level) * cell : e === 2 ? y0 + cell : y0;
          if (m) ctx.lineTo(px, py); else ctx.moveTo(px, py);
        }
      }
      ctx.stroke();
    }
    // A low light crosses the map: the lines it passes over take the second color.
    const lx = w * (.5 + .42 * Math.sin(t * .07)), ly = h * (.45 + .3 * Math.sin(t * .05 + 1.3)), lr = Math.max(w, h) * .38;
    const light = ctx.createRadialGradient(lx, ly, 0, lx, ly, lr);
    light.addColorStop(0, col.accent2); light.addColorStop(1, 'transparent');
    ctx.globalCompositeOperation = 'source-atop'; ctx.globalAlpha = .75;
    ctx.fillStyle = light; ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'source-over';
  }
  function drawConstellations(dt) {
    const far = 165;
    for (const n of parts) {
      n.x += n.vx * dt; n.y += n.vy * dt;
      if (n.x < -20) n.x = w + 20; else if (n.x > w + 20) n.x = -20;
      if (n.y < -20) n.y = h + 20; else if (n.y > h + 20) n.y = -20;
    }
    ctx.strokeStyle = col.accent; ctx.lineWidth = 1;
    for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
      const a = parts[i], b = parts[j], dx = a.x - b.x, dy = a.y - b.y, d2 = dx * dx + dy * dy;
      if (d2 > far * far) continue;
      ctx.globalAlpha = col.starA * .28 * (1 - Math.sqrt(d2) / far);
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }
    ctx.fillStyle = col.star;
    for (const n of parts) { ctx.globalAlpha = col.starA * (.45 + .4 * Math.sin(t * 1.1 + n.p)); ctx.beginPath(); ctx.arc(n.x, n.y, 1.6, 0, 6.29); ctx.fill(); }
  }
  function drawStars(dt, maxY = h) {
    for (const s of stars) {
      if (s.y > maxY) continue;
      s.x -= s.z * dt * 7;
      if (s.x < -2) { s.x = w + 2; s.y = Math.random() * maxY; }
      ctx.globalAlpha = col.starA * (.2 + .6 * s.z) * (.55 + .45 * Math.sin(t * 1.3 + s.p));
      ctx.fillStyle = s.z > .82 ? col.accent2 : col.star;
      const r = s.z * 1.6; ctx.fillRect(s.x, s.y, r, r);
    }
  }
  function drawShoot(dt) {
    nextShoot -= dt;
    if (nextShoot <= 0 && !shoot) { shoot = { x: w * (.35 + Math.random() * .6), y: Math.random() * h * .35, vx: -(520 + Math.random() * 300), vy: 170 + Math.random() * 120, life: 1 }; nextShoot = 7 + Math.random() * 10; }
    if (!shoot) return;
    shoot.x += shoot.vx * dt; shoot.y += shoot.vy * dt; shoot.life -= dt * 1.2;
    const tx = shoot.x - shoot.vx * .14, ty = shoot.y - shoot.vy * .14;
    const g = ctx.createLinearGradient(shoot.x, shoot.y, tx, ty); g.addColorStop(0, col.accent); g.addColorStop(1, 'transparent');
    ctx.globalAlpha = Math.max(shoot.life, 0); ctx.strokeStyle = g; ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.moveTo(shoot.x, shoot.y); ctx.lineTo(tx, ty); ctx.stroke();
    if (shoot.life <= 0) shoot = null;
  }
  function drawGrid() {
    const hz = h * .6, cx = w / 2;
    const glow = ctx.createRadialGradient(cx, hz, 0, cx, hz, Math.max(w, h) * .5);
    glow.addColorStop(0, col.accent); glow.addColorStop(1, 'transparent');
    ctx.globalAlpha = .13; ctx.fillStyle = glow; ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = col.accent; ctx.lineWidth = 1;
    const N = 20, off = (t * .22) % 1;
    for (let i = 0; i < N; i++) {
      const z = (i + off) / N, y = hz + (h - hz) * z * z;
      ctx.globalAlpha = .03 + .22 * z; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }
    const M = 18;
    for (let k = -M; k <= M; k++) { ctx.globalAlpha = .1; ctx.beginPath(); ctx.moveTo(cx + k * 10, hz); ctx.lineTo(cx + k * (w / M) * 1.2, h); ctx.stroke(); }
    const fade = ctx.createLinearGradient(0, hz - 1, 0, hz + (h - hz) * .4);
    fade.addColorStop(0, col.bg); fade.addColorStop(1, 'transparent');
    ctx.globalAlpha = 1; ctx.fillStyle = fade; ctx.fillRect(0, hz - 1, w, (h - hz) * .4 + 1);
  }
  function draw(dt) {
    ctx.clearRect(0, 0, w, h);
    if (mode === 'stars') { drawStars(dt); if (dt) drawShoot(dt); }
    else if (mode === 'grid') { drawStars(dt, h * .58); drawGrid(); }
    else if (mode === 'aurora') { drawStars(dt); drawAurora(); }
    else if (mode === 'rain') drawRain(dt);
    else if (mode === 'fireflies') drawFireflies(dt);
    else if (mode === 'waves') drawWaves();
    else if (mode === 'relief') drawRelief();
    else if (mode === 'constellations') drawConstellations(dt);
    ctx.globalAlpha = 1;
  }
  function loop(now) {
    raf = requestAnimationFrame(loop);
    if (now - last < 33) return;
    const dt = Math.min((now - last) / 1000, .1); last = now; t += dt; draw(dt);
  }
  function start() {
    cancelAnimationFrame(raf); raf = 0;
    if (STILL_AMBIANCES.includes(mode)) { ctx.clearRect(0, 0, w, h); return; }
    if (document.documentElement.dataset.perf === 'lite') { ctx.clearRect(0, 0, w, h); return; }
    if (motion === 'calm' || reduce.matches || document.hidden) { draw(0); return; }
    last = performance.now(); raf = requestAnimationFrame(loop);
  }
  function set(r) {
    if (mode !== r.ambiance) { mode = r.ambiance; seed(); }
    motion = r.motion;
    col = { accent: r.v.accent, accent2: r.v.accent2, star: r.dark ? r.v.text : r.v.muted, bg: r.v.bg, starA: r.dark ? 1 : .55 };
    start();
  }
  addEventListener('resize', debounce(resize, 150));
  document.addEventListener('visibilitychange', start);
  resize();
  return { set, start };
})();

// ---------- Light rendering on slow machines ----------

// state.ui.perf: 'auto' (default), 'lite' or 'full'. In auto, the first seconds tell: a machine that cannot draw 40 images
// per second, or that draws without a graphics card, gets no blur, no moving background and no endless animation.
const perfMode = () => state.ui?.perf || 'auto';
function applyPerf() {
  const lite = perfMode() === 'lite' || (perfMode() === 'auto' && !!state.ui?.slow);
  if ((document.documentElement.dataset.perf === 'lite') === lite) return;
  if (lite) document.documentElement.dataset.perf = 'lite'; else delete document.documentElement.dataset.perf;
  bg.start();
}
function softwareDrawn() {
  try {
    const gl = document.createElement('canvas').getContext('webgl'), ext = gl?.getExtension('WEBGL_debug_renderer_info');
    const name = gl ? String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : '';
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return /llvmpipe|softpipe|swiftshader|software/i.test(name);
  } catch { return false; }
}
/** Measures the time between images for three seconds, once the first screen is drawn. Slow three times out of four: light rendering. */
async function measurePerf() {
  if (perfMode() !== 'auto' || state.ui.slow || document.hidden) return;
  let slow = softwareDrawn();
  if (!slow) {
    const gaps = [];
    await new Promise(done => {
      let last = performance.now();
      const end = last + 3000;
      const step = now => { gaps.push(now - last); last = now; now < end && !document.hidden ? requestAnimationFrame(step) : done(); };
      requestAnimationFrame(step);
    });
    if (document.hidden || gaps.length < 8) return;   // the window went to the back: the figures mean nothing
    gaps.sort((a, b) => a - b);
    slow = gaps[Math.floor(gaps.length / 4)] > 25;   // also the fast quarter is under 40 images per second
  }
  if (!slow || perfMode() !== 'auto') return;
  state.ui.slow = true; saveUi(); applyPerf();
  toast(t('Cette machine dessine lentement : le deck passe en affichage léger. Réglage dans Thème.'), 'info', 'feather');
}

// ---------- Small effects ----------

const GLYPHS = '▖▘▝▗▚▞░▒<>/\\_=+*#';
function scramble(el, text, dur = 650) {
  if (!motionOn()) { el.textContent = text; return; }
  const start = performance.now();
  const step = now => {
    const p = Math.min((now - start) / dur, 1);
    const shown = Math.floor(p * text.length);
    el.textContent = text.slice(0, shown) + [...text.slice(shown)].map(ch => ch === ' ' ? ' ' : GLYPHS[Math.floor(Math.random() * GLYPHS.length)]).join('');
    if (p < 1) requestAnimationFrame(step); else el.textContent = text;
  };
  requestAnimationFrame(step);
}

function sparks(el, color = 'var(--done)') {
  if (!el || !motionOn()) return;
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2 + Math.random() * .4, d = 22 + Math.random() * 26;
    const s = h(`<i class="spark" style="left:${cx}px;top:${cy}px;--c:${color};--dx:${Math.cos(a) * d}px;--dy:${Math.sin(a) * d}px"></i>`);
    document.body.append(s); setTimeout(() => s.remove(), 900);
  }
}

// ---------- Toasts, sound, notifications ----------

// French typography: a no-break space before ? ! : ; and inside « », so a lone « ? » never wraps
// to the next line. Applied to the interface itself, never to code, fields or Claude's messages.
const FR_SKIP = 'code, pre, textarea, input, [contenteditable=true], .pane-body, .result, .arg';
function frTypo(root) {
  if (lang() !== 'fr' || !root || root.nodeType !== 1 && root.nodeType !== 3) return;
  const fix = n => {
    if (n.parentElement?.closest(FR_SKIP)) return;
    const v = n.nodeValue.replace(/ ([?!:;»])/g, '\u00A0$1').replace(/« /g, '«\u00A0');
    if (v !== n.nodeValue) n.nodeValue = v;
  };
  if (root.nodeType === 3) return fix(root);
  if (root.closest?.(FR_SKIP)) return;
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) if (/ [?!:;»]|« /.test(n.nodeValue)) fix(n);
}
if (lang() === 'fr') new MutationObserver(list => { for (const m of list) { if (m.type === 'characterData') frTypo(m.target); else m.addedNodes.forEach(frTypo); } })
  .observe(document.body, { childList: true, subtree: true, characterData: true });
frTypo(document.body);

function toast(text, level = 'info', icon) {
  const el = h(`<div class="toast ${level}">${ico(icon || (level === 'error' ? 'warning-circle' : 'check-circle'))}<span>${esc(text)}</span></div>`);
  $('#toasts').append(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 260); }, level === 'error' ? 6500 : 3200);
}

// Sounds are per organization and fully synthesized (WebAudio, no files).
// A pack is a function (kind, play) that schedules short voices; play.tone / play.noise do the work.
const SOUND_DEFAULT = { enabled: true, pack: 'cristal', volume: 0.6, events: { waiting: true, done: true, error: true, switch: true } };
const SOUND_MAX = 0.12;   // peak gain of one voice at volume 1
const SOUND_LEN = 0.8;    // every node stops within this many seconds

const SOUND_PACKS = {
  cristal: { name: t('Cristal'), icon: 'diamond', bars: [3, 6, 9, 6, 4, 7, 3], play(kind, p) {
    const notes = kind === 'waiting' ? [660, 880] : kind === 'error' ? [330, 247] : kind === 'switch' ? [392, 587, 784] : [523, 659, 784];
    notes.forEach((f, i) => p.tone({ f, at: i * 0.1, d: 0.5, g: kind === 'switch' ? 0.5 : 0.8 }));
  } },
  orbite: { name: t('Orbite'), icon: 'planet', bars: [8, 5, 7, 3, 6, 2, 4], play(kind, p) {
    const bell = (f, at, g = 0.8, d = 0.62) => p.tone({ f, at, d, g, fm: { ratio: 1.4, depth: 2.2 } });
    if (kind === 'waiting') { bell(659, 0); bell(880, 0.14); }
    else if (kind === 'done') { bell(523, 0); bell(784, 0.08, 0.7); bell(1047, 0.16, 0.55, 0.55); }
    else if (kind === 'error') { p.tone({ f: 220, at: 0, d: 0.55, g: 0.9, fm: { ratio: 2, depth: 1.4 } }); p.tone({ f: 165, at: 0.14, d: 0.55, g: 0.8, fm: { ratio: 2, depth: 1.2 } }); }
    else [1175, 1568, 2093].forEach((f, i) => bell(f, i * 0.06, 0.35, 0.45));
  } },
  bulle: { name: t('Bulle'), icon: 'drop', bars: [2, 7, 3, 8, 2, 6, 2], play(kind, p) {
    const pop = (f, at, up = 1.6, g = 0.9) => p.tone({ f, to: f * up, glide: 0.06, at, a: 0.004, d: 0.14, g });
    if (kind === 'waiting') { pop(520, 0); pop(700, 0.13); }
    else if (kind === 'done') { pop(440, 0); pop(587, 0.09); pop(880, 0.18); }
    else if (kind === 'error') { p.tone({ f: 320, to: 160, glide: 0.22, at: 0, a: 0.005, d: 0.26, g: 0.9 }); p.tone({ f: 240, to: 120, glide: 0.22, at: 0.16, a: 0.005, d: 0.28, g: 0.8 }); }
    else { p.noise({ at: 0, d: 0.36, from: 600, to: 2600, g: 0.5 }); [523, 698, 932].forEach((f, i) => pop(f, 0.08 + i * 0.06, 1.5, 0.45)); }
  } },
  neon: { name: t('Néon'), icon: 'lightning', bars: [5, 9, 6, 9, 5, 8, 4], play(kind, p) {
    const syn = (f, at, d = 0.4, g = 0.42) => { p.tone({ f, at, d, g, type: 'sawtooth', lp: [3200, 500] }); p.tone({ f: f * 1.006, at, d, g: g * 0.6, type: 'sawtooth', lp: [3200, 500] }); };
    if (kind === 'waiting') { syn(440, 0); syn(659, 0.14); }
    else if (kind === 'done') [523, 659, 784, 1047].forEach((f, i) => syn(f, i * 0.07, 0.36, 0.36));
    else if (kind === 'error') { p.tone({ f: 165, at: 0, d: 0.5, g: 0.55, type: 'sawtooth', lp: [1200, 200] }); p.tone({ f: 131, at: 0.16, d: 0.5, g: 0.5, type: 'sawtooth', lp: [1000, 180] }); }
    else { p.noise({ at: 0, d: 0.42, from: 400, to: 3200, g: 0.55 }); p.tone({ f: 330, to: 990, glide: 0.25, at: 0.04, d: 0.36, g: 0.28, type: 'sawtooth', lp: [2400, 600] }); }
  } },
  pulse: { name: t('Pulse'), icon: 'game-controller', bars: [6, 6, 2, 6, 6, 2, 6], play(kind, p) {
    const blip = (f, at, d = 0.14, g = 0.38) => p.tone({ f, at, a: 0.003, d, g, type: 'square', lp: [2600, 1800] });
    if (kind === 'waiting') { blip(784, 0); blip(1175, 0.12); }
    else if (kind === 'done') [523, 659, 784, 1047].forEach((f, i) => blip(f, i * 0.06, i === 3 ? 0.3 : 0.12));
    else if (kind === 'error') { blip(392, 0, 0.16, 0.42); p.tone({ f: 294, to: 147, glide: 0.25, at: 0.13, a: 0.003, d: 0.3, g: 0.4, type: 'square', lp: [1600, 900] }); }
    else p.tone({ f: 400, to: 1200, glide: 0.14, at: 0, a: 0.004, d: 0.2, g: 0.32, type: 'square', lp: [2600, 1800] });
  } },
  sourd: { name: t('Sourd'), icon: 'feather', bars: [9, 7, 5, 4, 3, 2, 2], play(kind, p) {
    // Felt marimba: a warm fundamental plus a quick 4th partial, through a soft lowpass.
    const mallet = (f, at, g = 1, d = 0.55) => { p.tone({ f, at, a: 0.006, d, g: g * 0.8, lp: [1800, 900] }); p.tone({ f: f * 4, at, a: 0.003, d: 0.08, g: g * 0.2, lp: [1800, 900] }); };
    if (kind === 'waiting') { mallet(392, 0); mallet(523, 0.15); }
    else if (kind === 'done') { mallet(262, 0); mallet(392, 0.1); mallet(523, 0.2, 0.9); }
    else if (kind === 'error') { mallet(147, 0, 1, 0.6); mallet(110, 0.16, 1, 0.6); }
    else [330, 392, 494].forEach((f, i) => mallet(f, i * 0.07, 0.6, 0.4));
  } },
  bois: { name: t('Bois'), icon: 'tree', bars: [8, 3, 7, 2, 6, 3, 5], play(kind, p) {
    // Wood block: a short triangle, a dry upper partial and a tick of noise for the stick.
    const knock = (f, at, g = 1) => { p.tone({ f, at, a: 0.002, d: 0.2, g: g * 0.9, type: 'triangle', lp: [2600, 700] }); p.tone({ f: f * 2.76, at, a: 0.002, d: 0.05, g: g * 0.3 }); p.noise({ at, d: 0.03, from: 3200, to: 1400, g: g * 0.35 }); };
    if (kind === 'waiting') { knock(587, 0); knock(784, 0.13); }
    else if (kind === 'done') { knock(392, 0); knock(523, 0.09); knock(659, 0.18); knock(784, 0.27, 0.8); }
    else if (kind === 'error') { knock(196, 0); knock(185, 0.12); knock(147, 0.24); }
    else [523, 659, 587].forEach((f, i) => knock(f, i * 0.06, 0.6));
  } },
  verre: { name: t('Verre'), icon: 'wine', bars: [2, 4, 3, 6, 4, 8, 5], play(kind, p) {
    // A wet finger on a glass: high, thin, long.
    const ring = (f, at, g = 0.5, d = 0.7) => { p.tone({ f, at, a: 0.02, d, g, fm: { ratio: 3.5, depth: 0.25 } }); p.tone({ f: f * 2.01, at, a: 0.03, d: d * 0.6, g: g * 0.18 }); };
    if (kind === 'waiting') { ring(1319, 0); ring(1760, 0.16, 0.42); }
    else if (kind === 'done') { ring(1047, 0); ring(1568, 0.1, 0.42); ring(2093, 0.2, 0.34); }
    else if (kind === 'error') { ring(831, 0, 0.5, 0.6); ring(784, 0.05, 0.5, 0.6); }
    else [1568, 2093, 2637].forEach((f, i) => ring(f, i * 0.05, 0.26, 0.45));
  } },
  retro: { name: t('Rétro'), icon: 'joystick', bars: [7, 2, 7, 2, 9, 2, 9], play(kind, p) {
    // Old console: bare square waves, very fast arpeggios, a triangle for the bass.
    const bit = (f, at, d = 0.06, g = 0.3) => p.tone({ f, at, a: 0.001, d, g, type: 'square' });
    const arp = (notes, at, gap = 0.035, g = 0.3) => notes.forEach((f, i) => bit(f, at + i * gap, i === notes.length - 1 ? 0.16 : 0.05, g));
    if (kind === 'waiting') { arp([659, 988], 0, 0.07); arp([659, 988], 0.22, 0.07, 0.22); }
    else if (kind === 'done') { arp([523, 659, 784, 1047, 1319], 0); p.tone({ f: 131, at: 0, a: 0.002, d: 0.3, g: 0.5, type: 'triangle' }); }
    else if (kind === 'error') { p.tone({ f: 220, to: 55, glide: 0.3, at: 0, a: 0.001, d: 0.34, g: 0.34, type: 'square' }); p.noise({ at: 0.02, d: 0.2, from: 900, to: 200, g: 0.4 }); }
    else arp([392, 523, 784], 0, 0.03, 0.24);
  } },
  piano: { name: t('Piano'), icon: 'piano-keys', bars: [9, 6, 5, 7, 4, 3, 2], play(kind, p) {
    // Felt piano: a triangle body, its octave, and a detuned twin for the width of a string pair.
    const key = (f, at, g = 0.8, d = 0.72) => { p.tone({ f, at, a: 0.005, d, g: g * 0.75, type: 'triangle', lp: [3200, 600] }); p.tone({ f: f * 1.004, at, a: 0.005, d: d * 0.9, g: g * 0.35, lp: [2400, 500] }); p.tone({ f: f * 2, at, a: 0.004, d: d * 0.35, g: g * 0.14 }); };
    if (kind === 'waiting') { key(440, 0); key(659, 0.16, 0.7); }
    else if (kind === 'done') { key(262, 0, 0.7); key(330, 0.02, 0.6); key(392, 0.04, 0.6); key(523, 0.2, 0.75); }
    else if (kind === 'error') { key(208, 0, 0.8); key(196, 0.02, 0.8); key(147, 0.2, 0.8); }
    else { key(392, 0, 0.5, 0.45); key(587, 0.08, 0.5, 0.45); }
  } },
  cloche: { name: t('Cloche'), icon: 'bell-simple', bars: [9, 8, 7, 6, 5, 4, 3], play(kind, p) {
    // Singing bowl: three partials that are not harmonics, slow attack, long tail.
    const bowl = (f, at, g = 0.7, d = 0.78) => { p.tone({ f, at, a: 0.02, d, g }); p.tone({ f: f * 2.4, at, a: 0.015, d: d * 0.7, g: g * 0.3 }); p.tone({ f: f * 5.4, at, a: 0.008, d: d * 0.3, g: g * 0.1 }); };
    if (kind === 'waiting') { bowl(440, 0); bowl(554, 0.2, 0.5, 0.58); }
    else if (kind === 'done') { bowl(294, 0); bowl(440, 0.12, 0.55, 0.66); }
    else if (kind === 'error') { bowl(196, 0, 0.8); bowl(207, 0.03, 0.6); }
    else bowl(587, 0, 0.4, 0.5);
  } },
  clavier: { name: t('Clavier'), icon: 'keyboard', bars: [5, 2, 6, 2, 5, 2, 7], play(kind, p) {
    // Mechanical keys: a click of noise and the low thud of the key that lands. Almost no melody.
    const tap = (at, g = 1, low = 170) => { p.noise({ at, d: 0.035, from: 4200, to: 1600, g: g * 0.9 }); p.tone({ f: low, to: low * 0.55, glide: 0.04, at: at + 0.004, a: 0.002, d: 0.07, g: g * 0.7, lp: [900, 300] }); };
    if (kind === 'waiting') { tap(0); tap(0.11, 0.8, 190); }
    else if (kind === 'done') { tap(0, 0.7); tap(0.07, 0.7, 185); tap(0.14, 0.8, 200); tap(0.3, 1, 120); }
    else if (kind === 'error') { tap(0, 1, 110); tap(0.06, 1, 100); tap(0.12, 1, 90); }
    else { tap(0, 0.6, 200); tap(0.05, 0.5, 230); }
  } },
};

/** Sound settings of an org: the draft being edited if any, else its saved settings, else the defaults. */
function orgSound(o) {
  const s = state.draftSound && o && state.draftSound.orgId === o.id ? state.draftSound.sound : o?.sound;
  const base = { ...SOUND_DEFAULT, enabled: state.ui?.sound !== false };   // migration from the old global switch
  return { ...base, ...(s || {}), events: { ...SOUND_DEFAULT.events, ...(s?.events || {}) } };
}

let audio, noiseBuf;
// WebKit (Safari, the web view of the desktop app on macOS) starts an AudioContext only inside a user gesture:
// one made when a session ends stays silent for ever. The first click or key opens it; a later one reopens it
// when the system interrupted it (sleep, a call).
function unlockAudio(e) {
  if (!e.isTrusted) return;   // a real gesture only: a scripted one opens nothing
  try {
    audio ||= new AudioContext();
    if (audio.state === 'running') return;
    audio.resume();
    const src = audio.createBufferSource();
    src.buffer = audio.createBuffer(1, 1, 22050); src.connect(audio.destination); src.start(0);
  } catch { /* no audio on this machine */ }
}
for (const ev of ['pointerdown', 'keydown', 'touchend']) addEventListener(ev, unlockAudio, { capture: true, passive: true });
/** Plays one event for an org. preview: ignores the on/off switches (settings buttons). pack/volume: overrides. */
function chime(kind, o, { preview = false, pack, volume } = {}) {
  const cfg = orgSound(o);
  if (!preview && (!cfg.enabled || !cfg.events[kind])) return;
  const def = SOUND_PACKS[pack || cfg.pack] || SOUND_PACKS.cristal;
  const vol = Math.max(0, Math.min(1, volume ?? cfg.volume));
  if (!vol) return;
  try {
    audio ||= new AudioContext();
    if (audio.state === 'suspended') audio.resume();
    const t0 = audio.currentTime + 0.02, end = t0 + SOUND_LEN, peak = SOUND_MAX * vol;
    const out = audio.createGain();
    out.connect(audio.destination);
    const env = (g, at, a, d, level) => {
      g.gain.setValueAtTime(0, at); g.gain.linearRampToValueAtTime(level, at + a);
      g.gain.exponentialRampToValueAtTime(0.0001, Math.min(at + d, end - 0.01));
    };
    const lowpass = (lp, at, d) => {
      const f = audio.createBiquadFilter(); f.type = 'lowpass'; f.Q.value = 0.7;
      f.frequency.setValueAtTime(lp[0], at); f.frequency.exponentialRampToValueAtTime(lp[1], Math.min(at + d, end));
      return f;
    };
    const play = {
      tone({ f, to, glide = 0.1, at = 0, a = 0.012, d = 0.5, g = 1, type = 'sine', fm, lp }) {
        const t = t0 + at, stop = Math.min(t + d + 0.03, end);
        const osc = audio.createOscillator(), amp = audio.createGain();
        osc.type = type; osc.frequency.setValueAtTime(f, t);
        if (to) osc.frequency.exponentialRampToValueAtTime(to, Math.min(t + glide, stop));
        env(amp, t, a, d, peak * Math.min(1, g));
        if (fm) {
          const mod = audio.createOscillator(), depth = audio.createGain();
          mod.frequency.value = f * fm.ratio;
          depth.gain.setValueAtTime(f * fm.depth, t); depth.gain.exponentialRampToValueAtTime(f * 0.05, Math.min(t + d * 0.7, stop));
          mod.connect(depth).connect(osc.frequency); mod.start(t); mod.stop(stop);
        }
        let node = osc;
        if (lp) { const flt = lowpass(lp, t, d); osc.connect(flt); node = flt; }
        node.connect(amp).connect(out); osc.start(t); osc.stop(stop);
      },
      noise({ at = 0, d = 0.4, from = 500, to = 2500, g = 0.5 }) {
        if (!noiseBuf) {
          noiseBuf = audio.createBuffer(1, audio.sampleRate * SOUND_LEN, audio.sampleRate);
          const ch = noiseBuf.getChannelData(0);
          for (let i = 0; i < ch.length; i++) ch[i] = Math.random() * 2 - 1;
        }
        const t = t0 + at, stop = Math.min(t + d + 0.03, end);
        const src = audio.createBufferSource(), bp = audio.createBiquadFilter(), amp = audio.createGain();
        src.buffer = noiseBuf; bp.type = 'bandpass'; bp.Q.value = 1.2;
        bp.frequency.setValueAtTime(from, t); bp.frequency.exponentialRampToValueAtTime(to, stop);
        amp.gain.setValueAtTime(0, t); amp.gain.linearRampToValueAtTime(peak * Math.min(1, g), t + d * 0.45);
        amp.gain.exponentialRampToValueAtTime(0.0001, Math.min(t + d, end - 0.01));
        src.connect(bp).connect(amp).connect(out); src.start(t); src.stop(stop);
      },
    };
    def.play(kind, play);
    setTimeout(() => out.disconnect(), (SOUND_LEN + 0.2) * 1000);
  } catch { /* audio needs a first user gesture */ }
}

function notify(s, kind) {
  const text = kind === 'waiting' ? t('attend votre réponse') : kind === 'error' ? t('a rencontré une erreur') : t('a terminé');
  chime(kind, org(s.orgId));
  // Desktop app: desktop.js says when the window is in the background (closed to the tray, or not the front window).
  if (state.ui.notify && (window.__MARCEL_BACKGROUND__ ? window.__MARCEL_BACKGROUND__() : document.hidden) && 'Notification' in window && Notification.permission === 'granted') {
    const o = org(s.orgId);
    const n = new Notification(`${s.title} ${text}`, { body: `${o?.name || ''} / ${s.project}`, tag: s.id, silent: true });
    n.onclick = () => { window.focus(); openSession(s.id); n.close(); };
  }
}

// ---------- Tooltips (replace the native title attribute) ----------

const tip = h('<div class="tip" role="tooltip"></div>');
document.body.append(tip);
let tipTimer, tipFor = null;
function hideTip() { clearTimeout(tipTimer); tip.classList.remove('on'); tipFor = null; }
function showTip(el) {
  if (!el.isConnected) return;
  // Only for an element that is really on top (not under a dialog, a menu or the drawer).
  const rr = el.getBoundingClientRect();
  const hit = document.elementFromPoint(rr.left + rr.width / 2, rr.top + rr.height / 2);
  if (!hit || !(el === hit || el.contains(hit))) return;
  tip.innerHTML = esc(el.dataset.tip) + (el.dataset.kbd ? kbd(el.dataset.kbd) : '');
  const r = el.getBoundingClientRect();
  tip.style.left = '0px'; tip.style.top = '0px';
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  // In the browser view the native page is above everything under its header: the tip goes over the control.
  let top = r.bottom + 8; if (top + th > innerHeight - 8 || el.closest('.webview.live')) top = r.top - th - 8;
  const left = Math.max(8, Math.min(r.left + r.width / 2 - tw / 2, innerWidth - tw - 8));
  tip.style.left = left + 'px'; tip.style.top = top + 'px';
  tip.classList.add('on');
}
document.addEventListener('pointerover', e => {
  if (e.pointerType === 'touch') return;
  const t = e.target.closest?.('[data-tip]');
  if (t === tipFor) return;
  hideTip();
  if (!t) return;
  tipFor = t; tipTimer = setTimeout(() => showTip(t), 380);
});
document.addEventListener('focusin', e => { const t = e.target.closest?.('[data-tip]'); if (t && t.matches(':focus-visible')) { tipFor = t; showTip(t); } });
document.addEventListener('focusout', hideTip);
document.addEventListener('keydown', e => { if (e.key === 'Escape') hideTip(); }, true);
document.addEventListener('pointerdown', hideTip, true);
document.addEventListener('scroll', hideTip, true);

// ---------- Popovers and menus ----------

let openPop = null;
function closePopover() { openPop?.close(); }

function popover(anchor, content, { onClose, minWidth } = {}) {
  closePopover(); hideTip();
  const pop = h('<div class="popover"></div>');
  pop.append(content);
  document.body.append(pop);
  if (minWidth) pop.style.minWidth = `min(${minWidth}px, calc(100vw - 16px))`;   // never wider than a narrow screen
  if (innerWidth <= 760) pop.classList.add('sheet');
  const place = () => {
    const r = !(anchor instanceof Element) ? { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y } : anchor.isConnected ? anchor.getBoundingClientRect() : null;
    if (!r) return;   // the anchor was drawn again: the popover stays where it is
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    let left = r.left, top = r.bottom + 6, oy = 'top', ox = 'left';
    if (left + pw > innerWidth - 8) { left = Math.max(8, r.right - pw); ox = 'right'; }
    if (top + ph > innerHeight - 8 && r.top - ph - 6 > 8) { top = r.top - ph - 6; oy = 'bottom'; }
    pop.style.left = Math.max(8, Math.min(left, innerWidth - pw - 8)) + 'px';
    pop.style.top = Math.max(8, Math.min(top, innerHeight - ph - 8)) + 'px';
    pop.style.setProperty('--ox', `${oy} ${ox}`);
  };
  // Content that arrives later changes the size: placed again, above the anchor when there is no room below.
  const sized = new ResizeObserver(place);
  if (!pop.classList.contains('sheet')) { place(); sized.observe(pop); }
  let closed = false;
  const onDown = e => { if (!pop.contains(e.target) && !(anchor instanceof Element && anchor.contains(e.target))) close(); };
  const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close(); if (anchor instanceof Element) anchor.focus(); } };
  // A scroll that moves the anchor closes the popover; a conversation that scrolls by itself elsewhere does not.
  const onScroll = e => { if (!pop.contains(e.target) && (!(anchor instanceof Element) || e.target.contains(anchor))) close(); };
  setTimeout(() => document.addEventListener('pointerdown', onDown, true));
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('scroll', onScroll, true);
  addEventListener('resize', close, { once: true });
  function close() {
    if (closed) return; closed = true;
    sized.disconnect();
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('scroll', onScroll, true);
    pop.classList.add('closing'); setTimeout(() => pop.remove(), 140);
    if (openPop?.el === pop) openPop = null;
    onClose?.();
  }
  openPop = { el: pop, close };
  return openPop;
}

/** items: { label, sub, icon (class string) | iconHtml, hint, hintHtml, run, danger, selected } | { sep } | { heading } */
function openMenu(anchor, items, opts = {}) {
  const box = h('<div role="menu"></div>');
  let pop;
  for (const it of items) {
    if (it.sep) { box.append(h('<div class="menu-sep"></div>')); continue; }
    if (it.heading) { box.append(h(`<div class="menu-label">${esc(it.heading)}</div>`)); continue; }
    const iconHtml = it.iconHtml || (it.icon ? `<i class="${it.icon}"></i>` : '');
    const b = h(`<button class="mi ${it.danger ? 'danger' : ''}" role="menuitem">${iconHtml}<span class="lbl">${esc(it.label)}${it.sub ? `<small>${esc(it.sub)}</small>` : ''}</span>${it.hintHtml || (it.keys ? kbd(it.keys) : it.hint ? `<span class="hint">${esc(it.hint)}</span>` : '')}${it.selected ? ico('check') : ''}</button>`);
    b.onclick = () => { pop.close(); it.run?.(); };
    b.disabled = !!it.disabled;
    box.append(b);
  }
  pop = popover(anchor, box, opts);
  const btns = $$('.mi:not(:disabled)', box);
  box.addEventListener('keydown', e => {
    const i = btns.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); btns[(i + 1) % btns.length]?.focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); btns[(i - 1 + btns.length) % btns.length]?.focus(); }
    if (e.key === 'Home') { e.preventDefault(); btns[0]?.focus(); }
    if (e.key === 'End') { e.preventDefault(); btns.at(-1)?.focus(); }
  });
  if (opts.focus !== false) (btns.find(b => b.querySelector('.ph-check')) || btns[0])?.focus({ preventScroll: true });
  return pop;
}

// ---------- Custom controls ----------

/** Replaces <select>. options: [{ value, label, icon, sub }] */
function dropdown({ value, options, onChange, label = '', className = '' }) {
  const btn = h(`<button type="button" class="dd ${className}" aria-haspopup="listbox" aria-label="${esc(label)}"><span class="dd-v"></span><i class="ph ph-caret-down dd-c"></i></button>`);
  const paint = () => {
    const o = options.find(x => !x.heading && x.value === value) || options.find(x => !x.heading);
    btn.dataset.v = o.value;
    $('.dd-v', btn).innerHTML = (o.iconHtml || (o.icon ? `<i class="${o.icon}"></i>` : '')) + `<span>${esc(o.label)}</span>`;
  };
  const open = () => {
    btn.classList.add('open');
    openMenu(btn, options.map(o => o.heading ? { heading: o.heading } : ({ label: o.label, sub: o.sub, icon: o.icon, iconHtml: o.iconHtml, selected: o.value === value, run: () => { if (o.value !== value) { value = o.value; paint(); onChange?.(value); } } })),
      { onClose: () => btn.classList.remove('open'), minWidth: btn.offsetWidth });
  };
  btn.onclick = () => btn.classList.contains('open') ? closePopover() : open();
  btn.onkeydown = e => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); open(); } };
  btn.setValue = v => { value = v; paint(); };
  btn.setOptions = list => { options = list; paint(); };
  btn.getValue = () => value;
  paint();
  return btn;
}

/** Replaces <input type=checkbox>. */
function toggle({ checked, onChange, label, sub }) {
  const el = h(`<button type="button" role="switch" class="toggle" aria-checked="${!!checked}"><span class="track"><span class="knob"></span></span><span class="tl">${esc(label)}${sub ? `<small>${esc(sub)}</small>` : ''}</span></button>`);
  el.onclick = () => { checked = !checked; el.setAttribute('aria-checked', checked); onChange?.(checked); };
  el.getValue = () => checked;
  return el;
}

/** Segmented control with a sliding thumb. options: [{ value, label, icon }] */
/** One choice among many, as a grid of buttons that wraps: for lists too long for `segmented`. */
function choiceGrid({ value, options, onChange, label = '' }) {
  const el = h(`<div class="choice-grid" role="radiogroup" aria-label="${esc(label)}"></div>`);
  const paint = () => $$('button', el).forEach(b => { const on = b.dataset.v === value; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); b.tabIndex = on ? 0 : -1; });
  for (const o of options) {
    const b = h(`<button type="button" role="radio" data-v="${esc(o.value)}">${o.icon ? ico(o.icon) : ''}<span>${esc(o.label)}</span></button>`);
    b.onclick = () => { value = o.value; paint(); onChange?.(value); };
    el.append(b);
  }
  // Arrow keys move the choice, as in a group of radio buttons.
  el.addEventListener('keydown', e => {
    const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!d) return;
    e.preventDefault();
    const list = $$('button', el), i = list.findIndex(b => b.dataset.v === value);
    const b = list[(i + d + list.length) % list.length];
    b.click(); b.focus();
  });
  el.setValue = v => { value = v; paint(); };
  paint();
  return el;
}

function segmented({ value, options, onChange, label = '' }) {
  const el = h(`<div class="seg" role="radiogroup" aria-label="${esc(label)}"><span class="thumb"></span></div>`);
  const paint = () => {
    $$('button', el).forEach(b => { const on = b.dataset.v === value; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
    const on = $(`button[data-v="${CSS.escape(value)}"]`, el);
    if (on && on.offsetWidth) { $('.thumb', el).style.left = on.offsetLeft + 'px'; $('.thumb', el).style.width = on.offsetWidth + 'px'; }
  };
  for (const o of options) {
    const b = h(`<button type="button" role="radio" data-v="${esc(o.value)}">${o.icon ? ico(o.icon) : ''}<span>${esc(o.label)}</span></button>`);
    b.onclick = () => { value = o.value; paint(); onChange?.(value); };
    el.append(b);
  }
  // Long words side by side do not fit a phone: the choices go one under the other there.
  if (options.length > 2 && options.reduce((n, o) => n + o.label.length, 0) > 30) el.classList.add('wordy');
  el.setValue = v => { value = v; paint(); };
  requestAnimationFrame(paint);
  new ResizeObserver(paint).observe(el);
  return el;
}

/** Effort picker: a notched slider. Auto at the left, then Faible to Maximum. Tap or drag snaps to a notch;
 *  arrow keys, Home and End move between notches. The caption says what the level does. */
// first: { label, sub } of the first notch when it means "as the level above" (levels.js), not the model's default.
function effortMeter({ value, onChange, first = null }) {
  const n = EFFORTS.length - 1;
  const stops = first ? [{ ...EFFORTS[0], ...first, short: first.label }, ...EFFORTS.slice(1)] : EFFORTS;
  const el = h(`<div class="effort" style="--n:${n}">
    <div class="effort-track" role="slider" tabindex="0" aria-label="${esc(t('Effort'))}" aria-valuemin="0" aria-valuemax="${n}">
      <span class="effort-rail"><span class="effort-fill"></span></span>
      ${EFFORTS.map((o, i) => `<span class="effort-stop${i ? '' : ' auto'}" style="--i:${i}"></span>`).join('')}
      <span class="effort-thumb"></span>
      ${stops.map((o, i) => `<span class="effort-lbl${i === 0 || i === n ? ' end' : ''}" style="--i:${i}" aria-hidden="true">${esc(o.short || o.label)}</span>`).join('')}
    </div>
    <div class="effort-cap" aria-live="polite"></div></div>`);
  const track = $('.effort-track', el), cap = $('.effort-cap', el);
  const at = () => Math.max(0, EFFORTS.findIndex(o => o.value === value));
  const set = (i, fire = true) => {
    i = Math.max(0, Math.min(n, i));
    const changed = EFFORTS[i].value !== value;
    value = EFFORTS[i].value; paint();
    if (fire && changed) onChange?.(value);
  };
  const paint = () => {
    const i = at();
    el.style.setProperty('--at', i);
    el.toggleAttribute('data-auto', i === 0);
    $$('.effort-stop', el).forEach((s, k) => s.classList.toggle('lit', i > 0 && k > 0 && k <= i));
    $$('.effort-lbl', el).forEach((s, k) => s.classList.toggle('on', k === i));
    track.setAttribute('aria-valuenow', i);
    track.setAttribute('aria-valuetext', stops[i].label);
    cap.textContent = stops[i].sub;
  };
  // The notches sit between the two inner paddings of the rail: read them from the rail itself.
  const fromX = x => {
    const r = $('.effort-rail', el).getBoundingClientRect();
    set(Math.round((x - r.left) / r.width * n));
  };
  track.onpointerdown = e => {
    track.setPointerCapture(e.pointerId); track.classList.add('drag'); fromX(e.clientX);
    track.onpointermove = ev => fromX(ev.clientX);
  };
  track.onpointerup = track.onpointercancel = () => { track.onpointermove = null; track.classList.remove('drag'); };
  track.onkeydown = e => {
    const moves = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 };
    if (e.key in moves) { e.preventDefault(); set(at() + moves[e.key]); }
    if (e.key === 'Home') { e.preventDefault(); set(0); }
    if (e.key === 'End') { e.preventDefault(); set(n); }
  };
  el.setValue = v => { value = v; paint(); };
  paint();
  return el;
}

/** Session agent settings: model, effort, ultracode. Opened from the pill under the composer. */
function agentPanel(anchor, sid) {
  const s0 = state.sessions.get(sid);
  if (!s0) return;
  const patch = body => api('PATCH', `/api/sessions/${sid}`, body).catch(e => toast(e.message, 'error'));
  const box = h(`<div class="agent-panel">
    <div class="ap-sec"><span class="ap-h">${ico('cpu')} ${t('Modèle')}</span><div data-slot="model"></div></div>
    <div class="ap-sec"><span class="ap-h">${ico('gauge')} ${t('Effort')}</span><div data-slot="effort"></div></div>
    <div class="ap-sec" data-slot="ultra"></div>
    <p class="ap-note" hidden>${ico('hourglass')} ${t("Claude travaille : le changement s'applique au prochain message.")}</p>
  </div>`);
  // The model and the effort of the session, or those of its space, organization or application.
  const fields = claudeFields({ draft: new Proxy({ model: s0.model || '', effort: s0.effort || '' }, { set: (d, k, v) => { d[k] = v; patch({ [k]: v || '' }); return true; } }),
    above: sessionChain(s0).slice(1), orgId: s0.orgId, keys: ['model', 'effort'] });
  const [mf, ef] = $$('.field', fields);
  $('[data-slot=model]', box).replaceWith(mf.lastElementChild);
  $('[data-slot=effort]', box).replaceWith(ef.lastElementChild);
  $('[data-slot=ultra]', box).append(toggle({ checked: !!s0.ultracode, label: t('Ultracode'), sub: ULTRACODE_SUB, onChange: v => patch({ ultracode: v }) }));
  $('.ap-note', box).hidden = !(s0.status === 'running' || s0.status === 'waiting');
  popover(anchor, box, { minWidth: 320 });
}

/** Replaces <input type=range> for the accent hue. */
function hueSlider({ value, onChange }) {
  const el = h(`<div class="hue" role="slider" tabindex="0" aria-label="${esc(t("Teinte de la couleur d'accent"))}" aria-valuemin="0" aria-valuemax="360"><span class="hue-thumb"></span></div>`);
  const thumb = $('.hue-thumb', el);
  const set = (v, fire = true) => {
    value = Math.round(Math.max(0, Math.min(360, v)));
    thumb.style.left = (value / 360 * 100) + '%'; thumb.style.background = `hsl(${value} 90% 65%)`;
    el.setAttribute('aria-valuenow', value);
    if (fire) onChange?.(value);
  };
  const fromX = x => { const r = el.getBoundingClientRect(); set((x - r.left) / r.width * 360); };
  el.onpointerdown = e => { el.setPointerCapture(e.pointerId); fromX(e.clientX); el.onpointermove = ev => fromX(ev.clientX); };
  el.onpointerup = () => { el.onpointermove = null; };
  el.onkeydown = e => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); set(value + (e.shiftKey ? 20 : 4)); }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { e.preventDefault(); set(value - (e.shiftKey ? 20 : 4)); }
  };
  set(value ?? 260, false);
  el.setValue = v => set(v, false);
  return el;
}

/** Replaces <input type=range>. Values from min to max; format() gives the spoken and shown text. */
function rangeSlider({ value, min = 0, max = 100, step = 1, label = '', format = v => String(v), onChange }) {
  const el = h(`<div class="range" role="slider" tabindex="0" aria-label="${esc(label)}" aria-valuemin="${min}" aria-valuemax="${max}"><span class="range-fill"></span><span class="range-thumb"></span></div>`);
  const fill = $('.range-fill', el), thumb = $('.range-thumb', el);
  const set = (v, fire = true) => {
    const next = Math.max(min, Math.min(max, Math.round(v / step) * step));
    const changed = next !== value;
    value = next;
    const pct = (value - min) / (max - min) * 100;
    thumb.style.left = pct + '%'; fill.style.width = pct + '%';
    el.setAttribute('aria-valuenow', value); el.setAttribute('aria-valuetext', format(value));
    if (fire && changed) onChange?.(value);
  };
  const fromX = x => { const r = el.getBoundingClientRect(); set(min + (x - r.left) / r.width * (max - min)); };
  el.onpointerdown = e => { el.setPointerCapture(e.pointerId); fromX(e.clientX); el.onpointermove = ev => fromX(ev.clientX); };
  el.onpointerup = () => { el.onpointermove = null; };
  el.onkeydown = e => {
    const big = (max - min) / 10;
    const moves = { ArrowRight: step, ArrowUp: step, ArrowLeft: -step, ArrowDown: -step, PageUp: big, PageDown: -big };
    if (e.key in moves) { e.preventDefault(); set(value + moves[e.key] * (e.shiftKey && step < big ? big / step : 1)); }
    if (e.key === 'Home') { e.preventDefault(); set(min); }
    if (e.key === 'End') { e.preventDefault(); set(max); }
  };
  const init = value ?? min; value = null; set(init, false);
  el.setValue = v => set(v, false);
  el.getValue = () => value;
  return el;
}

// ---------- Dialogs ----------

// `inner`: a node, or a string. A string is shown as plain text unless `html` is set: then the caller made it with esc() and t().
function dialog(inner, { className = '', onClose, scrimClass = '', html = false } = {}) {
  hideTip(); closePopover();
  const scrim = h(`<div class="scrim ${scrimClass}"><div class="dialog ${className}" role="dialog" aria-modal="true"></div></div>`);
  const el = $('.dialog', scrim);
  if (typeof inner === 'string' && html) el.innerHTML = inner; else el.append(inner);
  let closed = false;
  const close = () => {
    if (closed) return; closed = true;
    document.removeEventListener('keydown', onKey, true);
    scrim.classList.add('closing'); setTimeout(() => scrim.remove(), 200);
    onClose?.();
  };
  const onKey = e => {
    if (e.key !== 'Escape' || openPop) return;
    if (e.target.closest?.('.term-view, .sc-rec')) return;   // Escape belongs to the program in the terminal, or gives up recording a shortcut
    if (scrim !== $$('.scrim:not(.closing)').at(-1)) return;   // only the top dialog
    e.stopPropagation(); close();
  };
  scrim.addEventListener('pointerdown', e => { if (e.target === scrim) close(); });
  document.addEventListener('keydown', onKey, true);
  scrim.closeDialog = close;   // for the back button of Android (see deckBack)
  document.body.append(scrim);
  return { el, close, scrim };
}

/** Replaces window.confirm(). Resolves to true or false. */
function confirmBox({ title, text, ok = t('Confirmer'), danger = false, icon = 'warning', detail = null }) {
  return new Promise(resolve => {
    let answered = false;
    const { el, close } = dialog(`
      <header><h2>${ico(icon, 'duotone')} ${esc(title)}</h2>${text ? `<p>${esc(text)}</p>` : ''}</header>
      <footer><button class="btn ghost" data-a="no">${t('Annuler')}</button><button class="btn ${danger ? 'danger solid' : 'accent'}" data-a="yes">${esc(ok)}</button></footer>`,
      { html: true, className: 'small', onClose: () => { if (!answered) resolve(false); } });
    if (detail) $('header', el).after(detail);   // a list under the text (the processes that a deletion stops)
    $('[data-a=no]', el).onclick = () => close();
    $('[data-a=yes]', el).onclick = () => { answered = true; resolve(true); close(); };
    setTimeout(() => $('[data-a=yes]', el).focus(), 30);
  });
}

// ---------- WebSocket ----------

// The link to the server must stay true on a phone that changes network: a socket can die without closing (Wi-Fi
// left, app in the background). The page hears from the server at least every 25 s (it asks with a ping), else the
// socket is dropped and made again. Back on screen or online, it checks at once.
// In the mobile app, a server that stays out of reach sends the app back to its first page, which tries every
// address of the computer again (the Wi-Fi one is gone, the private network one answers).
const link = { heard: 0, opened: false, fails: 0, timer: 0 };
function dropSocket(ws) {
  if (!ws || state.ws !== ws) return;
  ws.onopen = ws.onmessage = ws.onclose = null;
  try { ws.close(); } catch { /* already closed */ }
  socketClosed(ws);
}
function socketClosed(ws) {
  if (state.ws !== ws) return;
  state.ws = null;
  clearTimeout(link.timer);
  if (!ws._opened) link.fails++;
  paintQuota();   // no server: the rings say their figures are old
  if (onDevice()) api('GET', '/api/auth/me').catch(() => {});
  if (signedOutShown || document.documentElement.classList.contains('locked')) return;   // the lock screen loads the page again
  if (!ws._opened) lockedNow();   // a socket refused at once: maybe the lock (lockedNow asks the server, and does nothing when it is open)
  if (inShell && link.fails >= 3 && state.info?.device?.id) return toShell(`reconnect=${encodeURIComponent(state.info.device.id)}`);
  setTimeout(connect, link.fails ? 1500 : 300);
}
function checkLink() {
  const ws = state.ws;
  if (ws?.readyState !== 1) return;
  const asked = Date.now();
  try { ws.send('{"type":"ping"}'); } catch { return dropSocket(ws); }
  setTimeout(() => { if (state.ws === ws && link.heard < asked) dropSocket(ws); }, 6000);
}
setInterval(() => {
  const ws = state.ws;
  if (ws?.readyState !== 1) return;
  const quiet = Date.now() - link.heard;
  if (quiet > 45e3) dropSocket(ws);
  else if (quiet > 20e3) { try { ws.send('{"type":"ping"}'); } catch { dropSocket(ws); } }
}, 10e3);
for (const ev of ['online', 'focus']) window.addEventListener(ev, checkLink);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkLink(); });

function connect() {
  if (state.ws) return;
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  state.ws = ws;
  // An address that no longer answers (the Wi-Fi of the house, from the street) can wait a minute before it fails.
  link.timer = setTimeout(() => { if (state.ws === ws && ws.readyState !== 1) dropSocket(ws); }, 8000);
  ws.onmessage = e => {
    link.heard = Date.now();
    const msg = JSON.parse(e.data);
    if (msg.type === 'pong') return;
    if (msg.type === 'sessions') onSessions(msg.sessions);
    else if (msg.type === 'event') onEvent(msg.sessionId, msg.event);
    else if (msg.type === 'orgs') { refreshPrivacy(); browserWins.clear(); onOrgs(msg.orgs); const o = activeOrg(); if (o) loadWin(o.id, board().id); }   // the browser of an organization may have changed
    else if (msg.type === 'prompts') state.prompts = msg.prompts || [];   // the library shared by every organization
    else if (msg.type === 'local') onLocal(msg);   // a model download moved, an engine started or stopped
    else if (typeof msg.type === 'string' && msg.type.startsWith('dictate.')) onDictate(msg);   // the text of the voice
    else if (msg.type === 'privacy') onPrivacy(msg);   // the level, the opening or the counters of a session changed
    else if (msg.type === 'locked') lockedNow(true);
    else if (msg.type === 'pairing') onPairing(msg.waiting || []);   // a device waits for the person to accept (computer only)
    else if (msg.type === 'lock') noteLock(msg.lock);   // the lock was turned on or off, or its settings changed
    else if (msg.type === 'app') { refreshPrivacy(); state.app = msg.app || {}; setCustom(state.app.keys); paintShortcuts(); $$('.pane[data-sid]').forEach(pane => { const s = state.sessions.get(pane.dataset.sid); if (s) { updatePane(pane, s); paintLight(pane, s); } }); }   // settings of the application
    else if (msg.type === 'toast') toast(msg.key ? t(msg.key, msg.vars) : t(msg.text), msg.level);
    else if (msg.type === 'stats') onStats(msg.sessionId, msg.sum);
    else if (msg.type === 'brain') onBrain(msg);   // a note was written, moved or removed: an open Cerebro view reads the brain again
    else if (msg.type === 'ledger') refreshLedger();   // a spend was added to the history: an open stats view reads it again
    else if (msg.type === 'limit') onLimit(msg.orgId, msg.info);
    else if (msg.type === 'browserwin') onBrowserWin(msg);   // the window of an organization opened, closed, or Claude works in it
    else if (msg.type === 'models') onModels(msg);   // the model lists were read again at launch (a newer Claude Code brings new models)
    else if (msg.type === 'limits') onLimits(msg.orgId, msg.limits);
    else if (msg.type === 'git') onGit(msg.sessionId, msg.git);
    else if (msg.type === 'procs') onProcs(msg.terms);
    else if (msg.type === 'fs') onFs(msg.sessionId);
    else if (msg.type === 'requeue') onRequeue(msg.sessionId, msg.texts);
    else if (msg.type === 'term.show') { if (state.sessions.has(msg.sessionId) && !terminalOpen(msg.sessionId)) setTerminal(msg.sessionId, true); }   // Claude types in the terminal: show it
    else if (msg.type.startsWith('term.')) onTermMessage(msg);
  };
  ws.onopen = () => {
    clearTimeout(link.timer);
    ws._opened = true; link.heard = Date.now(); link.fails = 0;
    if (browserWins.size) { const keys = [...browserWins.keys()]; browserWins.clear(); for (const k of keys) { const [o, sp] = k.split(':'); loadWin(o, sp); } }   // the window may have changed while the link was down
    const again = link.opened; link.opened = true;
    termSocket(); watchLimits(); paintQuota();   // open terminals join their shell again; the server learns which account is on screen
    if (again) catchUp();   // what the sessions said while the link was down
  };
  ws.onclose = e => { if (e.code === 4423) lockedNow(true); socketClosed(ws); };
}
// After a cut, the conversations on screen get the events they missed. The server writes every event to the log of
// its session before it sends it, so the log has them all: the page draws those after the last one it has.
async function catchUp() {
  for (const [id, log] of [...state.logs]) {
    if (!state.sessions.has(id)) { state.logs.delete(id); continue; }
    let fresh;
    try { fresh = await api('GET', `/api/sessions/${id}/log`); } catch { continue; }
    if (state.logs.get(id) !== log) continue;   // read again meanwhile
    const last = log[log.length - 1];
    const at = last ? fresh.findLastIndex(e => e.ts === last.ts && e.kind === last.kind) : -1;
    if (last && at < 0) {   // not found (log rewritten): the panes of the session draw it again, the text being typed stays
      state.logs.delete(id);
      for (const pane of $$(`.pane[data-sid="${id}"]`)) {
        const typed = $('.composer textarea', pane)?.value || '';
        const next = buildPane(id, +pane.dataset.idx);
        pane.replaceWith(next);
        const ta = $('.composer textarea', next);
        if (ta && typed) { ta.value = typed; ta.dispatchEvent(new Event('input')); }
      }
      continue;
    }
    for (const ev of fresh.slice(at + 1)) onEvent(id, ev);
  }
}
const send = msg => state.ws?.readyState === 1 ? state.ws.send(JSON.stringify(msg)) : toast(t('Connexion au serveur perdue. Nouvelle tentative…'), 'error');

function onOrgs(list) {
  state.orgs = list;
  list.forEach(learnSpaces);
  if (!org(state.ui.activeOrg)) state.ui.activeOrg = list[0].id;
  if (!state.draftTheme) applyTheme(activeOrg().theme);
  for (const id of state.limits.keys()) if (!org(id)) state.limits.delete(id);
  renderOrgSwitch(); paintQuota(); repaintMoney();
}

function onSessions(list) {
  const visible = visibleIds();
  const next = new Map(list.map(s => [s.id, s]));
  for (const s of list) {
    const before = state.prev.get(s.id), now = status(s);
    if (before && before !== now) {
      const seen = visible.has(s.id) && !document.hidden;
      if (now === 'waiting') notify(s, 'waiting');
      else if ((now === 'unread' || now === 'idle') && (before === 'running' || before === 'waiting')) { celebrate(s.id); if (!seen) notify(s, 'done'); }
      else if (now === 'error') notify(s, 'error');
    }
    state.prev.set(s.id, now);
  }
  for (const u of Object.values(state.ui.orgs || {})) for (const b of u.boards || []) b.panes = b.panes.map(id => id && next.has(id) ? id : null);
  const hadNone = orgSessions().length === 0;
  state.sessions = next;
  adoptSessions();
  pruneTerminals();
  renderOrgSwitch(); renderTop(); renderRail();
  if (hadNone !== (orgSessions().length === 0) || !$('.grid')) renderStage(true); else syncPanes();
  markVisibleRead();
  refreshInbox();
  statsSessions();
}

// Live figures of a session during a turn (cost, tokens, context, agents).
function onStats(id, sum) {
  const s = state.sessions.get(id);
  if (!s) return;
  s.sum = sum;
  for (const pane of $$(`.pane[data-sid="${id}"]`)) paintUsage(pane, s);
  statsLive(id);
}
function onLimit(orgId, info) {
  const o = org(orgId);
  if (!o || !info) return;
  const what = { five_hour: t('la limite de 5 heures'), seven_day: t('la limite de la semaine'), seven_day_opus: t('la limite Opus de la semaine'), seven_day_sonnet: t('la limite Sonnet de la semaine'), seven_day_overage_included: t('la limite par modèle de la semaine'), overage: t('la limite des crédits en plus') }[info.rateLimitType] || t('une limite du forfait');
  toast(info.status === 'rejected' ? t('{name} a atteint {what}.', { name: o.name, what }) : t('{name} approche de {what}.', { name: o.name, what }), info.status === 'rejected' ? 'error' : 'info', 'hourglass-medium');
}

function onEvent(id, ev) {
  const log = state.logs.get(id);
  if (!log) return;
  log.push(ev);
  for (const pane of $$(`.pane[data-sid="${id}"]`)) {
    if (!pane._ready) continue;   // its conversation is being drawn: it reads the log, this event included
    appendEvent(pane, ev, true);
    if (ev.kind === 'result') trimPane(pane);
  }
}

function celebrate(id) {
  for (const el of $$(`.srow[data-id="${id}"], .pane[data-sid="${id}"]`)) {
    el.classList.remove('ripple'); void el.offsetWidth; el.classList.add('ripple');
    setTimeout(() => el.classList.remove('ripple'), 1300);
  }
  sparks($(`.pane[data-sid="${id}"] .pane-head .orb`) || $(`.srow[data-id="${id}"] .orb`));
}

// ---------- Processes that run in the terminals ----------

// The server finds what runs in each shell of the deck (a dev server, a watcher…) and pushes the list (`procs`).
// It is shown on the terminal tabs, on the terminal button of a pane, in the session list and in the top bar,
// and it guards what would change the files under a process: a branch switch, a deletion, a restart.

/** The running processes as one list: each job with its terminal (`term`, `tab`), its owner and the owner's title. */
const procList = test => state.procs.filter(tm => !test || test(tm)).flatMap(tm => tm.jobs.map(j => ({ ...j, term: tm.id, tab: tm.tab, owner: tm.owner, title: tm.title })));
/** A program the user talks to (an editor, ssh, a REPL) and that serves nothing: shown, but in a neutral colour. */
const procQuiet = p => !!p.interactive && !p.ports?.length;
const procCountLabel = n => n > 1 ? t('{n} processus en cours', { n }) : t('1 processus en cours');
/** A length of time in the words of the interface language: "45 s", "12 min", "1 h 5 min" ("12 分", "12 Min."). */
const procUnit = (n, unit) => new Intl.NumberFormat(locale(), { style: 'unit', unit, unitDisplay: 'short' }).format(n);
const procDur = since => { const ms = Math.max(0, Date.now() - since); if (ms < 59_500) return procUnit(Math.max(1, Math.round(ms / 1000)), 'second'); const m = Math.round(ms / 60e3); return m < 60 ? procUnit(m, 'minute') : procUnit(Math.floor(m / 60), 'hour') + (m % 60 ? ' ' + procUnit(m % 60, 'minute') : ''); };
const procPorts = p => !p.ports?.length ? '' : p.ports.length > 1 ? t('ports {ports}', { ports: p.ports.join(', ') }) : t('port {port}', { port: p.ports[0] });
/** Where a process runs, in words: the terminal of a session, of a space or of the organization. */
function procWhere(p) {
  const o = p.owner || {};
  const name = o.kind === 'session' ? t('Terminal de la session « {title} »', { title: state.sessions.get(o.sessionId)?.title || p.title || '' })
    : o.kind === 'space' ? t("Terminal de l'espace « {name} »", { name: spaceOf(org(o.orgId), o.spaceId)?.name || orgUi(o.orgId).boards.find(b => b.id === o.spaceId)?.name || p.title || '' })
      : t("Terminal de l'organisation");
  return p.tab > 1 ? `${name}${sep()}${t('Terminal {n}', { n: p.tab })}` : name;
}
const procTip = list => list.slice(0, 3).map(p => [p.cmd.length > 60 ? p.cmd.slice(0, 59) + '…' : p.cmd, procPorts(p)].filter(Boolean).join(sep())).join(' · ') + (list.length > 3 ? ' …' : '');

/** Shows the terminal a process runs in: the session and its terminal tab, or the terminals of the organization or the space. */
async function showProc(p) {
  closePopover();
  const o = p.owner || {}, base = String(p.term).replace(/~\d$/, '');
  if (o.kind === 'session') {
    if (!state.sessions.has(o.sessionId)) return;
    await openSession(o.sessionId);
    showTerminalTab(base, p.tab || 1);
    setTerminal(base, true, { focus: true });
  } else {
    const target = org(o.orgId);
    if (!target) return;
    if (target.id !== activeOrg().id) await switchOrg(target.id);
    const f = folderScope(target, o.spaceId || undefined);
    showTerminalTab(base, p.tab || 1);
    openFolderTerminal(base, { title: f.title, path: f.path });
  }
}
/** Stops one process (its shell stays). Resolves true when it is gone. */
async function stopProc(p, { quiet = false } = {}) {
  try {
    await api('POST', '/api/procs/stop', { id: p.term, pgid: p.pgid, since: p.since });
    if (!quiet) toast(t('Processus arrêté.'), 'info', 'stop-circle');
    return true;
  } catch (e) { toast(e.message, 'error'); return false; }
}

/** One process: command, ports, age, folder, branch at start, the warning when the branch moved, and its two actions. */
function procRow(p, { where = false, acts = true } = {}) {
  const bits = [procPorts(p), t('Lancé il y a {time}', { time: procDur(p.since) }), p.fg === false ? t('en arrière-plan') : '', p.suspended ? t('suspendu') : ''].filter(Boolean);
  const branch = p.repo?.branch ?? p.branch ?? '';
  const el = h(`<div class="pp-row${procQuiet(p) ? ' quiet' : ''}${p.moved ? ' moved' : ''}">
    <div class="pp-main">
      ${where ? `<div class="pp-where">${esc(procWhere(p))}</div>` : ''}
      <code class="pp-cmd">${esc(p.cmd)}</code>
      <div class="pp-meta">${bits.map(b => `<span>${esc(b)}</span>`).join('')}</div>
      <div class="pp-at"><span class="pp-dir">${ico('folder-simple')}<bdi dir="ltr">${esc(shortPath(p.cwd))}</bdi></span>${branch ? `<span class="pp-br">${ico('git-branch')}<bdi dir="ltr">${esc(branch)}</bdi></span>` : ''}</div>
      ${p.moved ? `<div class="pp-warn">${ico('warning')}<span>${esc(t('La branche est passée de {from} à {to} depuis le lancement.', p.moved))}</span></div>` : ''}
    </div>
    ${acts ? `<div class="pp-acts">${(p.ports || []).slice(0, 3).map(n => `<button type="button" class="btn sm accent" data-port="${+n}" data-tip="${esc(t('Ouvrir http://localhost:{port} dans le navigateur', { port: n }))}">${ico('arrow-square-out')}<span>${p.ports.length > 1 ? `${t('Ouvrir')} :${+n}` : t('Ouvrir')}</span></button>`).join('')}<button type="button" class="btn sm" data-a="show">${ico('eye')}<span>${t('Afficher')}</span></button><button type="button" class="btn sm danger" data-a="stop">${ico('stop')}<span>${t('Arrêter')}</span></button></div>` : ''}
  </div>`);
  el.dataset.k = `${p.term}:${p.pgid}:${p.since}`;
  if (acts) {
    $$('[data-port]', el).forEach(b => { b.onclick = () => openWeb(`http://localhost:${b.dataset.port}`, p.owner?.orgId, p.owner?.spaceId); });
    $('[data-a=show]', el).onclick = () => { el.dispatchEvent(new CustomEvent('proc-show', { bubbles: true })); showProc(p); };
    $('[data-a=stop]', el).onclick = async e => {
      const b = e.currentTarget;
      b.disabled = true;
      if (await stopProc(p)) { el.classList.add('gone'); $$('button', el).forEach(x => { x.disabled = true; }); } else if (el.isConnected) b.disabled = false;
    };
  }
  return el;
}
/** A plain list of processes, for a confirmation: no action. */
function procListEl(list, opts = {}) {
  const box = h('<div class="pp-list in-dialog"></div>');
  box.append(...list.slice(0, 20).map(p => procRow(p, { acts: false, ...opts })));
  return box;
}

// The count in the top bar (hidden at zero), on the list button and in the list when the bar has no room for it.
/** Agents at work in the background in this organization (sub-agents, workflows, shells): one chip, a menu of their sessions. */
function paintAgentChip() {
  const list = orgSessions(activeOrg().id).filter(s => s.tasks?.length), n = list.reduce((k, s) => k + s.tasks.length, 0);
  const chip = $('#agentChip');
  chip.hidden = !n;
  if (!n) { chip.innerHTML = ''; return; }
  const label = many(n) ? t('{n} tâches de fond', { n }) : t('{n} tâche de fond', { n });
  chip.innerHTML = `${ico('stack')}<b>${n}</b>`;
  chip.setAttribute('aria-label', label); chip.dataset.tip = label;
  chip.onclick = () => chip.classList.contains('open') ? closePopover() : openMenu(chip, [{ heading: label },
    ...list.map(s => ({ icon: 'ph ph-stack', label: s.title, sub: many(s.tasks.length) ? t('{n} tâches de fond', { n: s.tasks.length }) : t('{n} tâche de fond', { n: s.tasks.length }), run: () => openSession(s.id) }))],
    { minWidth: 240, onClose: () => chip.classList.remove('open') }) && chip.classList.add('open');
}

/** The menu of the application: what belongs to no organization. */
function openAppMenu() {
  const btn = $('#appMenu');
  if (btn.classList.contains('open')) return closePopover();
  const up = updateInfo(), waiting = up?.supported && ['available', 'downloading', 'installing', 'failed'].includes(up.phase);
  btn.classList.add('open');
  openMenu(btn, [
    { heading: 'Marcel Deck' },
    { icon: 'ph ph-sliders-horizontal', label: t("Réglages de l'application"), keys: sc('appSettings'), run: () => appSettingsDialog() },
    { icon: 'ph ph-chart-line-up', label: t("Statistiques de l'application"), sub: t('Toutes les organisations'), run: () => { closeGitView(); closeEditor(); closeFolderTerminal(); openStats(null, 'all'); } },
    ...(noKeyboard() ? [] : [{ icon: 'ph ph-keyboard', label: t('Raccourcis clavier'), run: () => appSettingsDialog({ tab: 'keys' }) }]),
    ...(canUpdate() ? [waiting ? { icon: 'ph ph-arrow-circle-up', label: t('Mise à jour disponible : version {v}', { v: up.version || '' }), run: openUpdate }
      : { icon: 'ph ph-arrow-circle-up', label: t('Rechercher une mise à jour'), run: () => checkUpdate({ manual: true }) }] : []),
    ...(lockAvailable() ? [{ sep: true }, { icon: 'ph ph-lock-simple', label: t('Verrouiller'), keys: sc('lock'), run: () => lockNow() }] : []),
  ], { minWidth: 260, onClose: () => btn.classList.remove('open') });
}
// A phone or a tablet without a keyboard: no shortcut to show or to change.
const noKeyboard = () => matchMedia('(hover: none) and (pointer: coarse)').matches;
// The lock comes with the security settings (lock screen): until then, nothing to lock.
const lockAvailable = () => typeof window.__deckLock === 'function';
const lockNow = () => window.__deckLock?.();

function paintProcChip() {
  const list = procList(tm => tm.owner.orgId === activeOrg().id), n = list.length;
  const label = n ? procCountLabel(n) : '';
  const tone = list.some(p => p.moved) ? ' moved' : list.length && list.every(procQuiet) ? ' quiet' : '';
  const chip = $('#procChip'), row = $('#railProcs'), rail = $('#toggleRail');
  chip.hidden = row.hidden = !n;
  chip.className = `chip procs${tone}`; row.className = `rail-procs${tone}`;
  chip.innerHTML = n ? `${ico('terminal-window')}<b>${n}</b>` : '';
  row.innerHTML = n ? `${ico('terminal-window')}<span>${esc(label)}</span>${ico('caret-right')}` : '';
  if (n) { chip.setAttribute('aria-label', label); chip.dataset.tip = t('{label} dans les terminaux de {name}', { label, name: activeOrg().name }); }
  let badge = $('.procs-badge', rail);
  if (n && !badge) { badge = h('<span class="badge procs-badge" aria-hidden="true"></span>'); rail.append(badge); }
  if (badge) { if (n) badge.textContent = n; else badge.remove(); }
}

let procPop = null;   // the open list: { fill }
function openProcs(anchor) {
  if (procPop) return closePopover();
  const box = h(`<div class="procs-panel" role="dialog"></div>`);
  box.setAttribute('aria-label', t('Processus en cours'));
  const fill = () => {
    const o = activeOrg();
    // The keyboard stays on the same action of the same process when the list is painted again.
    const held = box.contains(document.activeElement) ? document.activeElement.closest('.pp-row')?.dataset.k + '|' + document.activeElement.dataset.a : '';
    const terms = state.procs.filter(tm => tm.owner.orgId === o.id).sort((a, b) => ['org', 'space', 'session'].indexOf(a.owner.kind) - ['org', 'space', 'session'].indexOf(b.owner.kind) || a.id.localeCompare(b.id));
    box.innerHTML = `<h3>${ico('terminal-window')}<span>${t('Processus en cours')}</span></h3>${terms.length ? '' : `<p class="pp-empty">${t('Aucun processus en cours.')}</p>`}`;
    for (const tm of terms) {
      const list = procList(x => x === tm);
      const g = h(`<section class="pp-group"><h4>${esc(procWhere(list[0]))}</h4></section>`);
      g.append(...list.map(p => procRow(p)));
      box.append(g);
    }
    if (held) { const [k, act] = held.split('|'); [...box.querySelectorAll('.pp-row')].find(r => r.dataset.k === k)?.querySelector(`[data-a="${act}"]`)?.focus({ preventScroll: true }); }
    box.append(h(`<p class="pp-note">${esc(t('Seuls les programmes lancés dans les terminaux du deck sont vus. Un service du système, un conteneur Docker ou une commande lancée ailleurs ne le sont pas.'))}</p>`));
  };
  fill();
  const clock = setInterval(fill, 30e3);   // "Lancé il y a 12 min": the words follow the time while the list is open
  $('#procChip').setAttribute('aria-expanded', 'true');
  popover(anchor, box, { minWidth: 380, onClose: () => { clearInterval(clock); procPop = null; $('#procChip').setAttribute('aria-expanded', 'false'); } });
  procPop = { fill };
  $('button', box)?.focus({ preventScroll: true });
}

// A job the user chose to keep under a branch switch: no second warning for it.
const movedOk = new Set();
const movedTold = new Set();
let procsKnown = false;
function onProcs(terms) {
  state.procs = Array.isArray(terms) ? terms : [];
  // The branch of a working tree moved under a running process: say it once per tree and branch, loudly.
  const moved = new Map();
  for (const p of procList()) {
    const key = `${p.term}:${p.pgid}:${p.since}:${p.moved?.to || ''}`;
    if (!p.moved || procQuiet(p)) continue;
    if (movedTold.has(key) || movedOk.has(`${p.term}:${p.pgid}:${p.since}`)) continue;
    movedTold.add(key);
    if (!procsKnown) continue;   // already moved when the page opened: the lists show it, no alarm
    const k = `${p.repo?.tree}\n${p.moved.to}`;
    if (!moved.has(k)) moved.set(k, []);
    moved.get(k).push(p);
  }
  procsKnown = true;
  for (const list of moved.values()) {
    const p = list[0], vars = { repo: (p.repo?.tree || p.cwd).split(/[\\/]/).filter(Boolean).pop() || '', from: p.moved.from, to: p.moved.to };
    const text = list.length > 1 ? t('La branche de {repo} est passée de {from} à {to} alors que {n} processus y tournent.', { ...vars, n: list.length })
      : t('La branche de {repo} est passée de {from} à {to} alors que « {cmd} » tourne dans {where}.', { ...vars, cmd: p.cmd.length > 80 ? p.cmd.slice(0, 79) + '…' : p.cmd, where: procWhere(p) });
    toast(text, 'error', 'git-branch');
    chime('error', org(p.owner.orgId));
    if (state.ui.notify && (window.__MARCEL_BACKGROUND__ ? window.__MARCEL_BACKGROUND__() : document.hidden) && 'Notification' in window && Notification.permission === 'granted') {
      const n = new Notification(t('Branche changée sous un processus en cours'), { body: text, tag: `procs:${vars.repo}:${vars.to}`, silent: true });
      n.onclick = () => { window.focus(); showProc(p); n.close(); };
    }
  }
  renderTop(); renderRail(); paintTermProcs();
  procPop?.fill();
}

/**
 * The branch switch of the deck found processes in the working tree (409 of the checkout route): the user chooses.
 * Resolves 'force' (switch anyway), 'stopped' (the processes were stopped: switch), or null (cancelled, or a stop failed).
 */
function branchGuard(procs) {
  return new Promise(resolve => {
    let choice = null;
    const one = procs.length === 1;
    const { el, close } = dialog(`
      <header><h2>${ico('warning', 'duotone')} ${t('Des processus tournent dans ce dossier')}</h2>
        <p>${esc(one ? t('Changer de branche maintenant modifie les fichiers sous ce processus : il peut relancer ses migrations et écraser sa base de données.') : t('Changer de branche maintenant modifie les fichiers sous ces processus : ils peuvent relancer leurs migrations et écraser leur base de données.'))}</p></header>
      <div class="pp-list in-dialog"></div>
      <footer class="stack"><button class="btn ghost" data-a="no">${t('Annuler')}</button><button class="btn" data-a="force">${t('Changer quand même')}</button><button class="btn accent" data-a="stop">${ico('stop')}<span>${t('Arrêter puis changer de branche')}</span></button></footer>`,
      { html: true, className: 'guard', onClose: () => resolve(choice) });
    const rows = procs.map(p => procRow(p, { where: true }));
    $('.pp-list', el).append(...rows);
    // "Afficher" leaves the question: the user goes to look, the branch does not move.
    el.addEventListener('proc-show', () => close());
    $('[data-a=no]', el).onclick = () => close();
    $('[data-a=force]', el).onclick = () => { for (const p of procs) movedOk.add(`${p.term}:${p.pgid}:${p.since}`); choice = 'force'; close(); };
    $('[data-a=stop]', el).onclick = async () => {
      $$('footer .btn', el).forEach(x => { x.disabled = true; });
      const done = await Promise.all(procs.map((p, i) => rows[i].classList.contains('gone') ? true : stopProc(p, { quiet: true }).then(ok => { if (ok) rows[i].classList.add('gone'); return ok; })));
      if (done.every(Boolean)) { choice = 'stopped'; return close(); }
      $$('footer .btn', el).forEach(x => { x.disabled = false; });
    };
    setTimeout(() => $('[data-a=no]', el).focus(), 30);
  });
}

// ---------- Organizations ----------

function orgCounts(id) {
  const c = { waiting: 0, running: 0, unread: 0, total: 0 };
  for (const s of orgSessions(id)) { c.total++; const st = status(s); if (st in c) c[st]++; }
  return c;
}

const shortPath = p => (state.info?.home && p?.startsWith(state.info.home)) ? '~' + p.slice(state.info.home.length) : (p || '');

// ---------- Spaces: folder, context, sessions ----------

// A space is a tab of the organization (layout and panes, in the interface state) and, on the server,
// a folder inside the organization folder and a context. Each session belongs to one space.
const pathSep = () => state.info?.sep || '/';
const joinPath = (a, b) => b ? a.replace(/[\\/]+$/, '') + pathSep() + b : a;
const spaceOf = (o, id) => (o?.spaces || []).find(x => x.id === id) || null;
/** Folder of a space: its own, else the organization folder. */
const spaceBase = (o, id) => { const sp = spaceOf(o, id); return sp?.dir ? joinPath(o.root, sp.dir) : o.root; };
/** Sessions of the active space. */
// A session whose space this page does not know (made in another window since it loaded) shows in the first space.
const spaceSessions = () => {
  const u = orgUi(), id = board().id, first = u.boards[0].id === id;
  return orgSessions().filter(s => s.spaceId === id || (first && !u.boards.some(b => b.id === s.spaceId)));
};
const boardOfSession = s => s && orgUi(s.orgId).boards.find(b => b.id === s.spaceId);

// Sessions made before spaces had sessions: each goes to the space that shows it, else to the first space.
// Only sessions without a space: another window may know spaces this page does not have yet.
const adopting = new Set();
function adoptSessions() {
  for (const s of state.sessions.values()) {
    if (s.spaceId || !org(s.orgId) || adopting.has(s.id)) continue;
    const u = orgUi(s.orgId);
    const to = (u.boards.find(b => b.panes.includes(s.id)) || u.boards[0]).id;
    s.spaceId = to;
    adopting.add(s.id);
    api('PATCH', `/api/sessions/${s.id}`, { spaceId: to }).catch(() => {}).finally(() => adopting.delete(s.id));
  }
}

/** Saves the name of a space on the server too: Claude reads it with the space's context. */
const syncSpaceName = (b, o = activeOrg()) => api('PUT', `/api/orgs/${o.id}/spaces/${b.id}`, { name: b.name }).then(upsertOrg).catch(() => {});

// ---------- Copy to the clipboard ----------

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* not a secure page (http on the network): old way */ }
  const ta = h('<textarea style="position:fixed;left:-9999px;top:0" aria-hidden="true"></textarea>');
  ta.value = text; document.body.append(ta); ta.select();
  let ok = false; try { ok = document.execCommand('copy'); } catch { /* refused */ }
  ta.remove();
  return ok;
}
const copyBtn = (cls = '') => `<button type="button" class="copy-btn ${cls}" aria-label="${t('Copier')}" data-tip="${t('Copier')}">${ico('copy')}</button>`;
// One handler for every copy button: a code block copies its code, a message copies its text as written.
document.addEventListener('click', async e => {
  const b = e.target.closest?.('.copy-btn:not(.act)');
  if (!b) return;
  e.preventDefault(); e.stopPropagation();
  const host = b.closest('.msg-wrap');
  const text = b.classList.contains('msg-copy') ? (host?._raw ?? '') : (b.parentElement.querySelector('pre')?.textContent ?? '');
  const ok = await copyText(text);
  if (!ok) return toast(t('Copie impossible.'), 'error');
  b.classList.add('done'); b.innerHTML = ico('check'); b.dataset.tip = t('Copié');
  setTimeout(() => { b.classList.remove('done'); b.innerHTML = ico('copy'); b.dataset.tip = t('Copier'); }, 1400);
});
/** A block of text or code with a copy button. */
const copyable = (preHtml, cls = '') => `<div class="code ${cls}">${preHtml}${copyBtn()}</div>`;

// ---------- Folders: terminal, file manager, code editor ----------

/** Where the folder actions act: the organization folder, or a space folder. */
function folderScope(o, spaceId) {
  const sp = spaceId && spaceOf(o, spaceId);
  const path = spaceId ? spaceBase(o, spaceId) : o.root;
  const b = spaceId && orgUi(o.id).boards.find(x => x.id === spaceId);
  return { path, term: spaceId && sp?.dir ? `org:${o.id}:${spaceId}` : `org:${o.id}`, title: b && sp?.dir ? `${o.name} / ${b.name}` : o.name };
}
function folderItems(o, spaceId) {
  const f = folderScope(o, spaceId);
  return [
    { icon: 'ph ph-terminal-window', label: t('Ouvrir un terminal ici'), sub: shortPath(f.path), run: () => openFolderTerminal(f.term, { title: f.title, path: f.path }) },
    { icon: 'ph ph-code', label: t("Ouvrir l'éditeur de fichiers"), run: () => openFolderEditor(f.term, { title: f.title, path: f.path, orgId: o.id }) },
    ...browserItems(o, spaceId),
    { icon: 'ph ph-arrow-square-out', label: t("Ouvrir dans l'éditeur de code"), run: () => openIde(o, f.path) },
  ];
}
/** The browsers installed on this machine (server: browsers.mjs), for the names and the settings. */
let browsers = [];
const loadBrowsers = () => api('GET', '/api/browsers').then(list => { browsers = Array.isArray(list) ? list : []; return browsers; }).catch(() => browsers);
/** The browser of a space, else of its organization: its id, or '' for the system's default browser. */
const browserId = (o, spaceId) => (o.spaces || []).find(x => x.id === spaceId)?.browser || o.browser?.id || '';
const browserName = (o, spaceId) => { const id = browserId(o, spaceId); return id ? browsers.find(b => b.id === id)?.name || id : t('Navigateur par défaut du système'); };
/** Opens a web address (or, without one, the browser itself) in the browser of the space or of the organization. */
async function openWeb(url, orgId, spaceId) {
  try { await api('POST', '/api/open-url', { url: url || '', orgId, spaceId: spaceId || '' }); }
  catch (e) { toast(e.message, 'error'); }
}
const openBrowserApp = (orgId, spaceId) => openWeb('', orgId, spaceId);

// ---------- The browser window of the organization (server: browserwin.mjs) ----------
// One window per organization (and per browser), shared by its sessions, kept reduced. The browser button shows it
// and reduces it again; a dot tells its state: off, ready, Claude at work, or in sign-in mode.
const browserWins = new Map();   // `${orgId}:${spaceId}` -> { drive, key, name, state, ext }
const winKey = (orgId, spaceId) => `${orgId}:${spaceId || ''}`;
const winOf = (orgId, spaceId) => browserWins.get(winKey(orgId, spaceId));
const WIN_LABEL = { off: () => t('Afficher la fenêtre de Claude'), on: () => t('Afficher ou réduire la fenêtre de Claude'), busy: () => t('Claude travaille dans la fenêtre'), signin: () => t('Terminer la connexion') };
function loadWin(orgId, spaceId) {
  return api('GET', `/api/orgs/${orgId}/browser-window?spaceId=${encodeURIComponent(spaceId || '')}`)
    .then(r => { browserWins.set(winKey(orgId, spaceId), r); paintWinButtons(); return r; }).catch(() => null);
}
/** The browser buttons follow the window: icon, dot and label. The others stay "Open the browser". */
function paintWinButtons() {
  for (const b of $$('button[data-win]')) {
    const w = browserWins.get(b.dataset.win);
    const drive = !!w?.drive, st = drive ? w.state || 'off' : '';
    const label = drive ? WIN_LABEL[st]?.() || WIN_LABEL.on() : t('Ouvrir le navigateur');
    b.classList.toggle('win-btn', drive);
    if (st) b.dataset.state = st; else delete b.dataset.state;
    b.setAttribute('aria-label', label); b.dataset.tip = label;
    b.innerHTML = `${ico(drive ? 'browser' : 'globe-hemisphere-west')}${drive ? '<span class="win-dot" aria-hidden="true"></span>' : ''}`;
  }
}
async function winAction(orgId, spaceId, action) {
  try {
    const r = await api('POST', `/api/orgs/${orgId}/browser-window`, { spaceId: spaceId || '', action });
    const w = winOf(orgId, spaceId);
    if (w && r.state) { w.state = r.state; paintWinButtons(); }
    if (action === 'signin') toast(t('Connectez-vous, puis cliquez sur le bouton du navigateur.'), 'info', 'sign-in');
    return r;
  } catch (e) { toast(e.message, 'error'); }
}
/** The browser button: the window of Claude when the browser can be driven, else the user's own browser. */
function browserButton(orgId, spaceId) {
  const w = winOf(orgId, spaceId);
  if (!w?.drive) return openBrowserApp(orgId, spaceId);
  return winAction(orgId, spaceId, w.state === 'signin' ? 'signin-done' : 'toggle');
}
/**
 * The browser items of the menus of the organization, of a space and of a session. When Claude can drive the
 * browser, the window of Claude takes the place of "Open the browser": show or reduce it, sign in there, close it.
 * Sign-in mode also opens Claude in Chrome when the profile does not have it yet.
 */
function browserItems(o, spaceId, keys) {
  const w = winOf(o.id, spaceId);
  if (!w) loadWin(o.id, spaceId);   // ready for the next opening of the menu
  if (!w?.drive) return [{ icon: 'ph ph-globe-hemisphere-west', label: t('Ouvrir le navigateur'), sub: browserName(o, spaceId), ...(keys ? { keys } : {}), run: () => openBrowserApp(o.id, spaceId) }];
  const run = a => () => winAction(o.id, spaceId, a);
  if (w.state === 'signin') return [{ icon: 'ph ph-check-circle', label: t('Terminer la connexion'), sub: w.name, ...(keys ? { keys } : {}), run: run('signin-done') }];
  return [
    { icon: 'ph ph-browser', label: t('Fenêtre de Claude'), ...(keys ? { keys } : {}), run: run('toggle') },
    { icon: 'ph ph-sign-in', label: t('Se connecter dans la fenêtre'), run: run('signin') },
    ...(w.state !== 'off' ? [{ icon: 'ph ph-x-circle', label: t('Fermer la fenêtre de Claude'), run: run('close') }] : []),
  ];
}
function onBrowserWin(msg) {
  let hit = false;
  for (const w of browserWins.values()) if (w.key === msg.key) { w.state = msg.state; w.ext = msg.ext; hit = true; }
  if (hit) paintWinButtons();
  if (msg.offered && (!msg.orgId || msg.orgId === activeOrg()?.id)) toast(t("Installez l'extension Claude dans la fenêtre de Claude."), 'info', 'puzzle-piece');
}
// Every web link of the interface (desktop.js): the browser of the session's space when the link comes from a session.
window.__MARCEL_OPEN_WEB__ = url => {
  const id = board()?.panes?.[orgUi().focus], s = id && state.sessions.get(id), o = activeOrg();
  return api('POST', '/api/open-url', { url, orgId: s?.orgId || o?.id, spaceId: s ? s.spaceId || '' : board()?.id || '' });
};
function openIde(o, path) {
  if (!openInEditor(o.editor, path)) toast(t("Le lien de l'éditeur de code n'est pas valide. Corrigez-le dans les réglages de l'organisation."), 'error');
}

/** The Cerebro button shows only for an organization that has Cerebro on. */
function paintCerebroBtn() {
  const b = $('#openCerebro'), on = cerebroOn(activeOrg());
  if (b) b.hidden = !on;
  cerebroOrg();
}
// The prompt library of the organization, from the top bar. A click inserts the prompt in the session in focus, at
// the caret of its message box; with no session open, it copies the prompt.
function openPrompts() {
  const sp = board(), id = sp.panes[orgUi().focus], cur = id && state.sessions.get(id);
  const ta = cur && $(`.pane[data-sid="${id}"] .composer textarea`);
  openPromptLibrary({ orgId: activeOrg().id, spaceId: sp.id, spaceName: sp.name },
    ta?._insertPrompt ? { insert: ta._insertPrompt, target: cur.title || t('Session'), draft: ta.value } : {});
}

function toggleCerebro() {
  if (cerebroViewOpen()) { closeCerebro(); return; }
  if (cerebroOn(activeOrg())) openCerebro();
}
function renderOrgSwitch() {
  const o = activeOrg();
  paintCerebroBtn();
  const btn = $('#orgSwitch');
  const others = state.orgs.filter(x => x.id !== o.id).reduce((n, x) => n + orgCounts(x.id).waiting, 0);
  const c = orgCounts(o.id);
  // html-safe: a count
  btn.innerHTML = `<span class="org-tile">${ico(o.icon || 'planet', 'fill')}</span>
    <span class="org-meta"><span class="org-name">${esc(o.name)}</span><span class="org-sub">${sessionsLabel(c.total)}${o.auth === 'api' ? sep() + t('clé API') : ''}</span></span>
    ${ico('caret-up-down')}${others ? `<span class="badge">${others}</span>` : ''}`;
  btn.dataset.tip = others ? (many(others) ? t("{n} sessions en attente dans d'autres organisations", { n: others }) : t("{n} session en attente dans d'autres organisations", { n: others })) : t("Changer d'organisation");
  btn.dataset.kbd = ORG_KEYS;
}

function openOrgMenu() {
  const btn = $('#orgSwitch');
  btn.classList.add('open');
  const items = [{ heading: t('Organisations') }];
  state.orgs.forEach((o, i) => {
    const c = orgCounts(o.id);
    const np = procList(tm => tm.owner.orgId === o.id).length;
    const pills = (np ? `<span class="proc-pill" data-tip="${esc(procCountLabel(np))}">${ico('terminal-window')}${np}</span>` : '') + (c.waiting ? `<span class="badge">${c.waiting}</span>` : '') + (i < 9 ? kbd(`alt+${i + 1}`) : '');
    items.push({ iconHtml: miniTile(o), label: o.name, sub: `${o.root.split(/[\\/]/).filter(Boolean).pop() || o.root}, ${o.auth === 'api' ? t('clé API') : t('compte Claude')}`, hintHtml: `<span style="display:flex;gap:6px;align-items:center">${pills}</span>`, selected: o.id === activeOrg().id, run: () => switchOrg(o.id) });
  });
  items.push({ sep: true }, { heading: t('Dossier de « {name} »', { name: activeOrg().name }) }, ...folderItems(activeOrg()),
    { sep: true },
    { icon: 'ph ph-plus-circle', label: t('Nouvelle organisation'), run: createOrg },
    { icon: 'ph ph-gear-six', label: t('Réglages de « {name} »', { name: activeOrg().name }), run: () => settingsDialog() });
  openMenu(btn, items, { onClose: () => btn.classList.remove('open'), minWidth: 320 });
}

async function switchOrg(id) {
  if (id === activeOrg().id) return;
  const target = org(id);
  if (!target) return;
  closePopover(); closeDrawer();
  // The terminals, the browser and the files on show belong to the organization that is left: they do not follow into the other one.
  closeFolderTerminal(); closeEditor(); closeGitView();
  const run = () => {
    state.ui.activeOrg = id; saveUi();
    applyTheme(target.theme);
    $('#railFilter').value = '';
    renderAll(true);
    watchLimits();
  };
  const r = $('#orgSwitch').getBoundingClientRect();
  document.documentElement.style.setProperty('--vt-x', `${r.left + 20}px`);
  document.documentElement.style.setProperty('--vt-y', `${r.top + 20}px`);
  if (document.startViewTransition && motionOn()) {
    document.documentElement.classList.add('vt-org');
    const vt = document.startViewTransition(run);
    await vt.updateCallbackDone;
    vt.finished.finally(() => document.documentElement.classList.remove('vt-org'));
  } else run();
  chime('switch', target);
  flashOrg(target);
}

function flashOrg(o) {
  if (!motionOn()) return;
  $('.org-flash')?.remove();
  const c = orgCounts(o.id);
  const el = h(`<div class="org-flash"><div class="n"></div><div class="s">${sessionsLabel(c.total)}${c.waiting ? sep() + t('{n} en attente', { n: c.waiting }) : ''}</div></div>`);
  document.body.append(el);
  scramble($('.n', el), o.name, 700);
  setTimeout(() => el.remove(), 1700);
}

async function createOrg() {
  const used = new Set(state.orgs.map(o => o.theme?.preset));
  const preset = Object.keys(THEMES).find(k => !used.has(k)) || 'aurora';
  try {
    const o = await api('POST', '/api/orgs', { name: t('Nouvelle organisation'), icon: ORG_ICONS[state.orgs.length % ORG_ICONS.length], root: state.info.defaultRoot, theme: { preset } });
    upsertOrg(o);
    await switchOrg(o.id);
    settingsDialog({ isNew: true });
  } catch (e) { toast(e.message, 'error'); }
}

function upsertOrg(o) {
  const i = state.orgs.findIndex(x => x.id === o.id);
  if (i >= 0) state.orgs[i] = o; else state.orgs.push(o);
  learnSpaces(o);
}
// A paired device keeps its own layout: it learns here the spaces made on the computer since its last visit.
function learnSpaces(o) {
  if (!state.info?.device || !state.ui) return;
  const own = (state.ui.orgs ||= {})[o.id] ||= {};
  const boards = own.boards ||= [];
  let added = false;
  for (const sp of o.spaces || []) if (!boards.some(b => b.id === sp.id)) { boards.push({ id: sp.id, name: sp.name || t('Principal'), layout: '2', panes: [null, null] }); added = true; }
  if (added) saveUi();
}

// ---------- Topbar ----------

function renderAll(enter) { renderOrgSwitch(); paintQuota(false); renderTop(); renderRail(); renderStage(enter); }

function renderTop() {
  const quota = $('#quota'), bar = $('.topbar'), nav = $('#boards');
  quota.classList.remove('compact');   // all the rings first; see the end
  $('#app').classList.remove('procs-fold', 'quota-fold');
  paintProcChip();
  paintAgentChip();
  renderBoards();
  const c = { ...orgCounts(activeOrg().id), waiting: waitingSessions().length };   // what waits is counted in every organization
  const radar = $('#radar');
  radar.innerHTML = '';
  for (const [k, label, tipText] of [['waiting', t('attendent'), t('Répondre à ce qui attend, dans toutes les sessions')], ['running', t('travaillent'), t('Aller à une session au travail')], ['unread', t('à lire'), t('Aller à la prochaine réponse non lue')]]) {
    const b = h(`<button class="chip ${c[k] ? 'on' : 'zero'}" data-k="${k}" data-tip="${tipText}" ${k === 'waiting' ? `data-sc="inbox" data-kbd="${sc('inbox')}" aria-haspopup="dialog"` : ''}><span class="orb" data-s="${c[k] ? k : 'idle'}"></span>${c[k]}<span class="lbl"> ${label}</span></button>`);
    b.onclick = () => k === 'waiting' ? openInbox($('#radar')) : jumpTo(k);
    radar.append(b);
  }
  renderLayoutPick();
  // The plan rings give way before the tabs: when all of them would fold the tabs or push the bar over its edge, only the fullest one stays.
  const tight = () => bar.scrollWidth > bar.clientWidth + 1 || nav.scrollWidth > nav.clientWidth + 1;
  if (!quota.hidden && quota.childElementCount > 1 && (nav.classList.contains('folded') || tight())) {
    quota.classList.add('compact'); renderBoards();
    // The tabs fold anyway (many spaces): the rings come back when they fit beside the folded tabs.
    if (nav.classList.contains('folded')) { quota.classList.remove('compact'); if (tight()) quota.classList.add('compact'); }
  }
  // Still no room: the count of running processes leaves the bar. It stays on the list button and in the list.
  if (!$('#procChip').hidden && tight()) $('#app').classList.add('procs-fold');
  // Last resort: the rings leave the bar (the statistics keep the limits) and the tabs are laid out again.
  if (!quota.hidden && !quota.classList.contains('off') && tight()) { $('#app').classList.add('quota-fold'); renderBoards(); }
}
function renderBoards() {
  const u = orgUi();
  const nav = $('#boards');
  nav.innerHTML = '';
  for (const b of u.boards) {
    const dots = b.panes.filter(Boolean).map(id => `<i data-s="${status(state.sessions.get(id))}"></i>`).join('');
    const el = h(`<button class="board-tab ${b.id === u.active ? 'active' : ''}" data-id="${b.id}" data-tip="${t("Double-clic pour renommer, clic droit pour plus d'options")}"><span class="nm">${esc(b.name)}</span><span class="dots">${dots}</span></button>`);
    // Touch: no reliable right-click or double-click, so a tap on the active tab opens its menu.
    el.onclick = e => (b.id === orgUi().active && (e.pointerType === 'touch' || matchMedia('(hover: none)').matches)) ? boardMenu(el, b, el) : selectBoard(b.id);
    el.ondblclick = () => renameBoard(el, b);
    el.oncontextmenu = e => { e.preventDefault(); boardMenu({ x: e.clientX, y: e.clientY }, b, el); };
    nav.append(el);
  }
  const add = h(`<button class="ibtn sm" data-tip="${t('Nouvel espace')}" aria-label="${t('Nouvel espace')}">${ico('plus')}</button>`);
  add.onclick = newBoard;
  nav.append(add);
  fitBoards();
}

// When the tabs do not fit, they fold into one button that names the current space and opens a menu.
// A tab is never cut in half.
function fitBoards() {
  const nav = $('#boards'), u = orgUi();
  nav.classList.remove('folded');
  if (nav.scrollWidth <= nav.clientWidth + 1 || u.boards.length < 2) return;
  const b = board();
  const waiting = u.boards.filter(x => x.panes.some(id => status(state.sessions.get(id)) === 'waiting')).length;
  nav.classList.add('folded');
  nav.innerHTML = '';
  const btn = h(`<button class="board-tab active board-fold" aria-haspopup="menu" data-tip="${t("Changer d'espace")}">${ico('squares-four')}<span class="nm">${esc(b.name)}</span>${waiting ? `<span class="badge">${waiting}</span>` : ''}${ico('caret-down')}</button>`);
  btn.onclick = () => openMenu(btn, [
    { heading: t('Espaces') },
    ...u.boards.map(x => ({ icon: 'ph ph-squares-four', label: x.name, sub: (n => many(n) ? t('{n} sessions affichées', { n }) : t('{n} session affichée', { n }))(x.panes.filter(Boolean).length), selected: x.id === b.id, run: () => selectBoard(x.id) })),
    { sep: true },
    { icon: 'ph ph-plus', label: t('Nouvel espace'), run: newBoard },
    { icon: 'ph ph-pencil-simple', label: t('Renommer « {name} »', { name: b.name }), run: () => renameBoard(null, b) },
    { icon: 'ph ph-sliders-horizontal', label: t('Réglages de « {name} »', { name: b.name }), run: () => spaceDialog(b) },
  ], { minWidth: 240 });
  nav.append(btn);
}

// ---------- Plan limits in the top bar ----------

// One ring per limit of the Claude account of the organization: the 5-hour session ("5"), the week ("7"),
// and one per model that has its own limit (its initial, "F" for Fable). The server pushes the figures
// (`limits` messages). The nodes stay in place, so a ring moves instead of blinking.
const RING_LEN = 2 * Math.PI * 6;
const quotaGlyph = r => r.key === 'session' ? '5' : r.key === 'weekly_all' ? '7' : (String(r.model || '').trim()[0] || '?').toUpperCase();
let quotaPop = null;   // the open detail: { fill }

function onLimits(orgId, l) {
  if (!l) {   // the account changed and is not read yet: back to the waiting rings
    if (!state.limits.delete(orgId)) return;
    statsLimits(orgId, null);
    if (state.ui && orgId === activeOrg()?.id) { paintQuota(); quotaPop?.fill(); }
    return;
  }
  // When the figures were read, on the clock of this machine (the server may be another one).
  l.seen = l.at ? Date.now() - Math.max(0, (l.now || l.at) - l.at) : null;
  state.limits.set(orgId, l);
  statsLimits(orgId, l);
  if (state.ui && orgId === activeOrg()?.id) { paintQuota(); quotaPop?.fill(); }
}
/** Tells the server which organization is on screen: its account is then read every minute. `now`: the detail was opened. */
function watchLimits(now) {
  if (state.ws?.readyState === 1 && state.ui) state.ws.send(JSON.stringify({ type: 'limits.watch', orgId: activeOrg()?.id, visible: !document.hidden, now: now || undefined }));
}
document.addEventListener('visibilitychange', () => watchLimits());
/** The limits of the organization on screen; nothing for an API key (no plan), or before the first answer. */
function quotaData(o) {
  const l = o.auth === 'api' ? null : state.limits.get(o.id);
  return l && l.kind !== 'api' ? l : null;
}
// Old figures: the last read failed, the server is gone, or nothing came for 6 minutes (a read comes every 5 at the latest).
const quotaOld = l => !!l && (!!l.stale || state.ws?.readyState !== 1 || (!!l.seen && Date.now() - l.seen > 360e3));

function paintQuota(refit = true) {
  const btn = $('#quota'), o = activeOrg();
  if (!btn || !o || !state.ui) return;
  const shape = () => btn.hidden ? '' : `${btn.classList.contains('off')}${btn.childElementCount}`;
  const before = shape();
  const l = quotaData(o);
  // Before the first answer: two empty rings hold the place of the two limits every plan has.
  const rows = o.auth === 'api' ? null : !l ? [{ key: 'session' }, { key: 'weekly_all' }] : (l.limits || []);
  btn.hidden = !rows;
  if (!rows) { btn.replaceChildren(); closeQuota(); if (refit && before !== shape()) renderTop(); return; }
  const off = !!l && !rows.length;   // nothing to show: the account does not give its limits
  btn.classList.toggle('off', off);
  btn.classList.toggle('wait', !l);
  btn.classList.toggle('stale', quotaOld(l));
  btn.setAttribute('aria-busy', !l);
  const name = t('Limites du forfait de {name}', { name: o.name });
  if (off) {
    const why = l.error ? t("Limites illisibles pour l'instant. Vérifiez la connexion dans les réglages.") : t('Ce jeton ne donne pas accès aux limites du forfait. Le deck affiche une limite dès que Claude la signale proche.');
    if (!btn.querySelector(':scope > i')) btn.innerHTML = ico('hourglass-medium');
    btn.setAttribute('aria-label', `${name}. ${why}`); btn.dataset.tip = why;
  } else {
    btn.querySelector(':scope > i')?.remove();
    const have = new Map([...btn.children].map(el => [el.dataset.k, el]));
    const rank = r => ({ hot: 2, warm: 1 }[limLevel(r)] || 0) * 1000 + (r.full ? 100 : r.pct || 0);
    const worst = rows.reduce((a, r) => rank(r) > rank(a) ? r : a, rows[0]);
    rows.forEach((r, i) => {
      let el = have.get(r.key);
      have.delete(r.key);
      if (!el) el = h(`<svg class="ring zero" data-k="${esc(r.key)}" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" class="trk"/><circle cx="8" cy="8" r="6" class="val" stroke-dasharray="0 ${RING_LEN.toFixed(2)}" transform="rotate(-90 8 8)"/><text x="8" y="8"></text></svg>`);
      if (btn.children[i] !== el) btn.insertBefore(el, btn.children[i] || null);
      const v = Math.max(0, Math.min(100, r.full ? 100 : r.pct || 0));
      el.setAttribute('class', `ring ${l ? limLevel(r) : ''} ${v < 0.5 ? 'zero' : ''} ${r === worst ? 'worst' : ''}`);
      el.querySelector('.val').setAttribute('stroke-dasharray', `${(v / 100 * RING_LEN).toFixed(2)} ${RING_LEN.toFixed(2)}`);
      el.querySelector('text').textContent = quotaGlyph(r);
    });
    for (const el of have.values()) el.remove();
    // The label and the tip name each ring: the colour and the glyph alone say too little.
    const lines = l ? rows.map(r => t('{label} : {pct}', { label: t(r.label, { model: r.model }), pct: limPct(r.pct) })).join(' · ') : t('Lecture des limites…');
    const old = l && (l.stale || state.ws?.readyState !== 1) ? ` ${t('Chiffres peut-être anciens : la dernière lecture a échoué.')}` : '';
    btn.setAttribute('aria-label', `${name}. ${lines}.${old}`); btn.dataset.tip = lines + (old ? '.' + old : '');
  }
  if (refit && before !== shape()) renderTop();   // more or fewer rings: the room left for the tabs changed
}
setInterval(() => paintQuota(), 60e3);   // figures that get old without a message (server gone) must look old

function closeQuota() { if (quotaPop) closePopover(); }
function openQuota() {
  const btn = $('#quota'), o = activeOrg();
  const box = h(`<div class="quota-panel" role="dialog" aria-label="${esc(t('Limites du forfait'))}"></div>`);
  let busy = false;
  const fill = () => {
    const cur = org(o.id) || o, l = quotaData(cur), held = box.contains(document.activeElement) ? document.activeElement.dataset.a : null;
    const note = l && !l.stale && state.ws?.readyState !== 1 ? `<p class="lim-note warn">${ico('warning')} ${t('Chiffres peut-être anciens : la dernière lecture a échoué.')}</p>` : '';
    // html-safe: a note made two lines above, with t() and ico() only
    box.innerHTML = `${limitHead(cur, l)}${limitRows(l)}${note}
      <div class="quota-foot"><span>${l?.seen ? esc(t('Mis à jour {when}', { when: ago(l.seen) })) : ''}</span><button type="button" class="ibtn sm ${busy ? 'busy' : ''}" data-a="refresh" aria-label="${t('Actualiser les limites')}" data-tip="${t('Actualiser les limites')}" ${busy ? 'aria-busy="true"' : ''}>${ico('arrow-clockwise')}</button></div>
      <button type="button" class="linkish" data-a="stats">${ico('chart-line-up')}${t('Ouvrir les statistiques')}</button>`;
    $('[data-a=refresh]', box).onclick = refresh;
    $('[data-a=stats]', box).onclick = () => { closePopover(); closeGitView(); closeEditor(); closeFolderTerminal(); openStats(); };
    if (held) $(`[data-a=${held}]`, box)?.focus({ preventScroll: true });
  };
  const refresh = async () => {
    if (busy) return;
    busy = true; fill();
    try { onLimits(o.id, await api('GET', `/api/orgs/${o.id}/limits?force=1`)); } catch (e) { toast(e.message, 'error'); }
    busy = false; if (quotaPop?.fill === fill) fill();
  };
  fill();
  const clock = setInterval(fill, 30e3);   // "in 12 min", "3 min ago": the words follow the time while the detail is open
  btn.classList.add('open'); btn.setAttribute('aria-expanded', 'true');
  popover(btn, box, { minWidth: 280, onClose: () => { clearInterval(clock); quotaPop = null; btn.classList.remove('open'); btn.setAttribute('aria-expanded', 'false'); } });
  quotaPop = { fill };
  $('[data-a=refresh]', box).focus({ preventScroll: true });
  watchLimits(true);   // a read older than 10 s is done again
}

function maxCols() {
  const stage = $('#stage');
  const w = (stage?.clientWidth || innerWidth) - 24;
  return Math.max(1, Math.floor((w + 12) / (MIN_PANE + 12)));
}

function layoutIcon(l) {
  const gw = 18, gh = 12, g = 1.2;
  const cw = (gw - g * (l.cols - 1)) / l.cols, ch = (gh - g * (l.rows - 1)) / l.rows;
  let r = '';
  for (let y = 0; y < l.rows; y++) for (let x = 0; x < l.cols; x++) r += `<rect x="${(x * (cw + g)).toFixed(2)}" y="${(y * (ch + g)).toFixed(2)}" width="${cw.toFixed(2)}" height="${ch.toFixed(2)}" rx="1.2"/>`;
  return `<svg viewBox="0 0 18 12" width="18" height="12" fill="currentColor">${r}</svg>`;
}

function renderLayoutPick() {
  const lp = $('#layoutPick');
  const cur = board().layout;
  const l = layoutOf(cur), key = `${l.cols}x${l.rows}`;
  if (lp.dataset.k === key && lp.firstChild) return;   // an open grid keeps its button
  lp.dataset.k = key;
  const b = h(`<button type="button" aria-haspopup="dialog" data-tip="${t('Choisir la disposition des panneaux')}" aria-label="${esc(`${t('Disposition')} : ${gridLabel(l.cols, l.rows)}`)}">${layoutIcon(l)}<span>${l.cols} × ${l.rows}</span></button>`);
  b.onclick = () => b.classList.contains('open') ? closePopover() : openLayoutGrid(b, l);
  lp.replaceChildren(b);
}
const gridLabel = (c, r) => `${many(c) ? t('{n} colonnes', { n: c }) : t('{n} colonne', { n: c })} × ${many(r) ? t('{n} lignes', { n: r }) : t('{n} ligne', { n: r })}`;
/** The layout as a grid to point at, like a table in a word processor: columns to the right, rows down. */
function openLayoutGrid(btn, cur) {
  const fit = maxCols();
  const box = h(`<div class="layout-grid"><div class="lg-cells" role="grid" aria-label="${t('Disposition des panneaux')}" style="--c:${MAX_COLS}"></div><p class="lg-say" aria-live="polite"><b></b><span></span></p></div>`);
  const cells = $('.lg-cells', box), say = $('.lg-say', box);
  let at = { c: cur.cols, r: cur.rows }, pop;
  const paint = () => {
    $$('button', cells).forEach(b => {
      const c = +b.dataset.c, r = +b.dataset.r, on = c <= at.c && r <= at.r;
      b.classList.toggle('on', on); b.tabIndex = c === at.c && r === at.r ? 0 : -1;
    });
    const n = at.c * at.r;
    $('b', say).textContent = gridLabel(at.c, at.r);
    $('span', say).textContent = [many(n) ? t('{n} panneaux', { n }) : t('{n} panneau', { n }), at.c > fit ? t('défilement horizontal') : ''].filter(Boolean).join(sep());
  };
  for (let r = 1; r <= MAX_ROWS; r++) for (let c = 1; c <= MAX_COLS; c++) {
    const b = h(`<button type="button" role="gridcell" data-c="${c}" data-r="${r}" class="${c === cur.cols && r === cur.rows ? 'cur' : ''}${c > fit ? ' over' : ''}" aria-label="${esc(gridLabel(c, r))}"></button>`);
    b.onpointerenter = () => { at = { c, r }; paint(); };
    b.onclick = () => { pop.close(); setLayout(layoutId(c, r)); };
    cells.append(b);
  }
  cells.onpointerleave = () => { at = { c: cur.cols, r: cur.rows }; paint(); };
  cells.onkeydown = e => {
    const d = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] }[e.key];
    if (!d) return;
    e.preventDefault();
    at = { c: Math.max(1, Math.min(MAX_COLS, at.c + d[0])), r: Math.max(1, Math.min(MAX_ROWS, at.r + d[1])) };
    paint(); $(`[data-c="${at.c}"][data-r="${at.r}"]`, cells).focus();
  };
  btn.classList.add('open');
  pop = popover(btn, box, { onClose: () => btn.classList.remove('open') });
  paint();
  $('button[tabindex="0"]', cells).focus({ preventScroll: true });
}

function selectBoard(id) {
  const u = orgUi();
  if (u.active === id) return;
  u.active = id; u.focus = 0; saveUi();
  renderTop(); renderRail(); renderStage(true);
}

function boardMenu(anchor, b, el) {
  openMenu(anchor, [
    { icon: 'ph ph-pencil-simple', label: t('Renommer'), run: () => renameBoard(el || $(`.board-tab[data-id="${b.id}"]`), b) },
    { icon: 'ph ph-sliders-horizontal', label: t("Réglages de l'espace"), sub: t('Dossier, navigateur et contexte'), run: () => spaceDialog(b) },
    { sep: true }, ...folderItems(activeOrg(), b.id),
    { sep: true },
    { icon: 'ph ph-trash', label: t("Supprimer l'espace"), danger: true, run: () => deleteBoard(b) },
  ]);
}

async function deleteBoard(b) {
  const u = orgUi(), o = activeOrg();
  if (u.boards.length === 1) return toast(t('Gardez au moins un espace.'), 'info', 'info');
  const heir = u.boards.find(x => x !== b);
  const n = orgSessions().filter(s => s.spaceId === b.id).length;
  // The terminals of the space stop with it, and what runs in them.
  const procs = procList(tm => tm.owner.kind === 'space' && tm.owner.orgId === o.id && tm.owner.spaceId === b.id);
  const text = [!n ? '' : many(n) ? t('Ses {n} sessions passent dans « {name} ».', { n, name: heir.name }) : t('Sa session passe dans « {name} ».', { name: heir.name }),
    !procs.length ? '' : procs.length > 1 ? t('{n} processus tournent dans les terminaux de cet espace. Ils sont arrêtés avec lui.', { n: procs.length }) : t('1 processus tourne dans le terminal de cet espace. Il est arrêté avec lui.')].filter(Boolean).join(' ');
  if (!(await confirmBox({ title: t('Supprimer « {name} » ?', { name: b.name }), text, ok: t('Supprimer'), danger: true, icon: 'trash', detail: procs.length ? procListEl(procs) : null }))) return;
  try { await api('DELETE', `/api/orgs/${o.id}/spaces/${b.id}?to=${encodeURIComponent(heir.id)}`); }
  catch (e) { return toast(e.message, 'error'); }
  for (const s of orgSessions()) if (s.spaceId === b.id) s.spaceId = heir.id;
  for (const id of b.panes) if (id && !heir.panes.includes(id)) { const free = heir.panes.indexOf(null); if (free >= 0) heir.panes[free] = id; }
  u.boards = u.boards.filter(x => x !== b); u.active = heir.id; saveUi(); renderTop(); renderRail(); renderStage(true);
}

function renameBoard(el, b) {
  if (!el || innerWidth <= 760) {
    const { el: d, close } = dialog(`<header><h2>${ico('pencil-simple', 'duotone')} ${t("Renommer l'espace")}</h2></header><div class="body"><input class="field-input" value="${esc(b.name)}" aria-label="${t("Nom de l'espace")}"></div><footer><button class="btn ghost" data-a="no">${t('Annuler')}</button><button class="btn accent" data-a="ok">${t('Renommer')}</button></footer>`, { html: true, className: 'small' });
    const input = $('input', d); setTimeout(() => { input.focus(); input.select(); }, 30);
    const ok = () => { b.name = input.value.trim() || b.name; saveUi(); syncSpaceName(b); renderTop(); renderRail(); close(); };
    $('[data-a=ok]', d).onclick = ok; $('[data-a=no]', d).onclick = close;
    input.onkeydown = e => { if (e.key === 'Enter') ok(); };
    return;
  }
  el.innerHTML = '';
  const input = h(`<input value="${esc(b.name)}" aria-label="${t("Nom de l'espace")}">`);
  el.append(input); input.focus(); input.select();
  const done = () => { b.name = input.value.trim() || b.name; saveUi(); syncSpaceName(b); renderTop(); renderRail(); };
  input.onblur = done;
  input.onkeydown = e => { e.stopPropagation(); if (e.key === 'Enter') input.blur(); if (e.key === 'Escape') { input.value = b.name; input.blur(); } };
}

function newBoard() {
  const u = orgUi();
  const b = { id: uid(), name: t('Espace {n}', { n: u.boards.length + 1 }), layout: '2', panes: [null, null] };
  u.boards.push(b); u.active = b.id; u.focus = 0;
  saveUi(); renderTop(); renderRail(); renderStage(true);
  setTimeout(() => renameBoard(innerWidth <= 760 ? null : $(`.board-tab[data-id="${b.id}"]`), b), 50);
}

function setLayout(id) {
  const b = board(), l = layoutOf(id), n = l.cols * l.rows;
  const kept = b.panes.filter(Boolean);
  b.panes = Array.from({ length: n }, (_, i) => b.panes[i] ?? null);
  for (const sid of kept) if (!b.panes.includes(sid)) { const free = b.panes.indexOf(null); if (free >= 0) b.panes[free] = sid; }
  b.layout = id; orgUi().focus = Math.min(orgUi().focus, n - 1);
  saveUi(); renderTop(); renderRail(); renderStage(true);
}

function jumpTo(kind) {
  const visible = visibleIds();
  const here = orgSessions().filter(s => status(s) === kind);
  const list = here.length ? here : [...state.sessions.values()].filter(s => status(s) === kind);
  if (!list.length) return toast(kind === 'waiting' ? t("Aucune session n'attend.") : kind === 'unread' ? t('Tout est lu.') : t('Aucune session ne travaille.'), 'info', 'check-circle');
  openSession((list.find(s => !visible.has(s.id)) || list[0]).id);
}

// ---------- Rail ----------

function renderRail() {
  const o = activeOrg();
  const filter = $('#railFilter').value.trim().toLowerCase();
  const visible = visibleIds();
  const list = spaceSessions().filter(s => !filter || (s.title + ' ' + s.project).toLowerCase().includes(filter)).sort(byPlace);
  const groups = new Map();
  const pinned = list.filter(s => s.pinned);
  if (pinned.length) groups.set('__pinned', pinned);
  for (const s of list) { if (!groups.has(s.project)) groups.set(s.project, []); groups.get(s.project).push(s); }
  const keys = [...groups.keys()].sort((a, b) => a === '__pinned' ? -1 : b === '__pinned' ? 1 : a.localeCompare(b));
  const u = orgUi();

  const root = $('#railList');
  root.innerHTML = '';
  if (!list.length) root.append(h(`<p class="rail-empty">${filter ? t('Aucune session ne correspond.') : t('Aucune session dans {name}. Créez-en une avec « Nouvelle ».', { name: esc(board().name) })}</p>`));
  for (const key of keys) {
    const items = groups.get(key);
    const closed = u.closed.includes(key) && !filter;
    const label = key === '__pinned' ? t('Épinglées') : key;
    const g = h(`<section class="group ${closed ? 'closed' : ''}">
      <div class="group-head"><button class="fold" aria-expanded="${!closed}">${ico('caret-down')}<span class="name">${esc(label)}</span><span class="count">${items.length}</span></button>
      ${key === '__pinned' ? '' : `<button class="ibtn sm add" data-tip="${esc(t('Nouvelle session dans {name}', { name: key }))}" aria-label="${esc(t('Nouvelle session dans {name}', { name: key }))}">${ico('plus')}</button>`}</div>
      <div class="group-body"><div></div></div></section>`);
    $('.fold', g).onclick = () => { u.closed = closed ? u.closed.filter(x => x !== key) : [...u.closed, key]; saveUi(); renderRail(); };
    const add = $('.add', g); if (add) add.onclick = () => newSessionDialog({ cwd: items[0].cwd });
    const body = $('.group-body > div', g);
    for (const s of items) body.append(sessionRow(s, visible.has(s.id)));
    if (!filter) sortableRows(body, items);
    root.append(g);
  }

  const rb = $('#railBoards');
  rb.innerHTML = '';
  for (const b of u.boards) {
    const on = b.id === u.active;
    const c = h(`<button class="chip ${on ? 'on' : ''}" ${on ? 'aria-haspopup="menu"' : ''}>${ico('squares-four')}${esc(b.name)}${on ? ico('caret-down') : ''}</button>`);
    // The active space opens its menu (rename, delete): it is the only way in on touch.
    c.onclick = () => on ? boardMenu(c, b) : (selectBoard(b.id), closeDrawer());
    c.oncontextmenu = e => { e.preventDefault(); boardMenu(c, b); };
    rb.append(c);
  }
  const addB = h(`<button class="chip" aria-label="${t('Nouvel espace')}">${ico('plus')}</button>`);
  addB.onclick = newBoard; rb.append(addB);

  // The folder of the active space (the organization folder when the space has none), and what opens it.
  const f = folderScope(o, board().id);
  const foot = $('#railFoot');
  foot.innerHTML = `${ico(o.rootOk === false ? 'warning' : 'folder-simple')}<span class="path" data-tip="${esc(f.path)}"><bdi dir="ltr">${esc(shortPath(f.path))}</bdi></span>
    <span class="foot-acts"></span>`;
  // The same tools sit in the top bar, so they stay in reach when the list is hidden.
  // Opening the folder in the code editor of the machine stays in the organization menu only.
  const tools = [
    ['term', 'terminal-window', t('Ouvrir un terminal ici'), () => openFolderTerminal(f.term, { title: f.title, path: f.path })],
    ['web', 'globe-hemisphere-west', t('Ouvrir le navigateur'), () => browserButton(o.id, board().id)],
    ['files', 'code', t("Ouvrir l'éditeur de fichiers"), () => openFolderEditor(f.term, { title: f.title, path: f.path, orgId: o.id })],
  ];
  for (const [box, cls] of [[$('.foot-acts', foot), 'ibtn sm'], [$('#orgTools'), 'ibtn']]) {
    box.replaceChildren(...tools.map(([a, icon, label, run]) => {
      const b = h(`<button class="${cls}" data-a="${a}" aria-label="${label}" data-tip="${label}"${a === 'web' ? ` data-win="${esc(winKey(o.id, board().id))}"` : ''}>${ico(icon)}</button>`);
      b.onclick = () => { closeDrawer(); run(); };
      return b;
    }));
  }
  paintWinButtons();
  if (!winOf(o.id, board().id)) loadWin(o.id, board().id);
  if (!winOf(o.id, '')) loadWin(o.id, '');   // the menu of the organization
}

/** The name of a tool in a permission request: the deck's own tools in plain words, "server / tool" for an MCP tool. */
function toolLabel(name) {
  if (name === 'mcp__deck__terminal_run') return t('votre terminal');
  if (name === 'mcp__deck__open_in_browser' || /^mcp__browser__/.test(name || '')) return t('votre navigateur');
  const m = /^mcp__(.+?)__(.+)$/.exec(name || '');
  return m ? `${m[1]} / ${m[2]}` : name || '';
}

// The place of a session in its list. The user sorts by hand (`order`); a session never moved sorts by its date,
// newest first. Both share one scale, so a moved session takes a value between its two neighbours.
const place = s => s.order ?? -s.createdAt;
const byPlace = (a, b) => place(a) - place(b);
let dragSid = null;
/**
 * Moves a session with the pointer: from the header of its pane, or from its row in the list.
 * Not the drag and drop of the browser: the desktop app keeps that one for files, and nothing of it can be drawn. Here a card follows the pointer,
 * the place it would take shows itself, and Escape puts everything back.
 */
function sessionDrag(handle, s, pane = null) {
  handle.addEventListener('pointerdown', e => {
    if (e.button || e.pointerType === 'touch' || e.target.closest('button, input, textarea, a, .dd, [contenteditable=true]') || $('[contenteditable=true]', handle)) return;
    const x0 = e.clientX, y0 = e.clientY;
    let live = null;
    const move = m => { if (!live && Math.hypot(m.clientX - x0, m.clientY - y0) > 6) live = startSessionDrag(s, handle, pane); live?.move(m); };
    const stop = ok => { for (const [k, f] of [['pointermove', move], ['pointerup', up], ['pointercancel', cancel], ['keydown', key]]) removeEventListener(k, f, true); live?.end(ok); };
    const up = () => stop(true), cancel = () => stop(false);
    const key = k => { if (k.key === 'Escape' && live) { k.preventDefault(); k.stopPropagation(); stop(false); } };
    addEventListener('pointermove', move, true); addEventListener('pointerup', up, true); addEventListener('pointercancel', cancel, true); addEventListener('keydown', key, true);
  });
}
function startSessionDrag(s, handle, pane) {
  dragSid = s.id; hideTip(); closePopover();
  const row = handle.closest('.srow'), grid = $('.grid'), stage = $('#stage'), home = handle.getBoundingClientRect();
  const ghost = h(`<div class="drag-ghost"><div><span class="orb" data-s="${status(s)}"></span><b>${esc(s.title)}</b><em hidden></em></div></div>`);
  document.body.append(ghost); document.body.classList.add('moving');
  getSelection()?.removeAllRanges();
  pane?.classList.add('dragging'); row?.classList.add('dragging'); grid?.classList.add('arranging');
  let hit = null, frame = 0, at = null;
  const marks = ['drop-target', 'drop-before', 'drop-after'];
  const clear = () => $$('.pane.drop-target, .pane.drop-before, .pane.drop-after, .srow.drop-before, .srow.drop-after').forEach(n => n.classList.remove(...marks));
  /** What a drop here would do: { el, cls, label, run }, or null. */
  const find = (x, y) => {
    const under = document.elementFromPoint(x, y), p = under?.closest('.grid > .pane');
    if (p && p !== pane) {
      const r = p.getBoundingClientRect(), idx = +p.dataset.idx, from = board().panes.indexOf(s.id), edge = Math.min(r.width * .24, 110);
      // Near the left or right edge of a pane: the session goes between two panes and the others shift. In the middle: the two swap.
      const side = from >= 0 && p.dataset.sid ? (x < r.left + edge ? 'before' : x > r.right - edge ? 'after' : '') : '';
      const to = side === 'before' ? (from > idx ? idx : idx - 1) : side === 'after' ? (from > idx ? idx + 1 : idx) : -1;
      if (side && to !== from) return { el: p, cls: `drop-${side}`, label: t('Insérer ici'), run: () => insertSession(s.id, to) };
      return { el: p, cls: 'drop-target', label: !p.dataset.sid ? t('Placer ici') : from >= 0 ? t('Échanger') : t('Remplacer'), run: () => placeSession(s.id, idx) };
    }
    for (let n = under; n; n = n.parentElement) if (n._sort) {
      const t0 = n._sort.target({ target: under, clientY: y });
      if (!t0 || t0.row.dataset.id === s.id) return null;
      const items = n._sort.items, rest = items.filter(i => i.id !== s.id);
      return { el: t0.row, cls: t0.after ? 'drop-after' : 'drop-before', label: '', run: () => moveSessionTo(s, items, rest.findIndex(i => i.id === t0.row.dataset.id) + (t0.after ? 1 : 0)) };
    }
    return null;
  };
  const paint = () => {
    frame = 0;
    const { x, y } = at;
    // A grid wider or taller than the stage scrolls when the card nears an edge.
    if (stage && grid) { const r = stage.getBoundingClientRect(), near = 48; stage.scrollBy((x > r.right - near ? 14 : x < r.left + near && x > r.left ? -14 : 0), (y > r.bottom - near ? 14 : y < r.top + near && y > r.top ? -14 : 0)); }
    const next = find(x, y);
    if (next?.el !== hit?.el || next?.cls !== hit?.cls) { clear(); next?.el.classList.add(next.cls); const em = $('em', ghost); em.hidden = !next?.label; em.textContent = next?.label || ''; ghost.classList.toggle('ok', !!next); }
    hit = next;
    ghost.style.transform = `translate(${Math.max(8, Math.min(x + 14, innerWidth - ghost.offsetWidth - 8))}px, ${Math.min(y + 16, innerHeight - ghost.offsetHeight - 8)}px)`;
  };
  return {
    move: m => { at = { x: m.clientX, y: m.clientY }; if (!frame) frame = requestAnimationFrame(paint); },
    end: ok => {
      cancelAnimationFrame(frame);
      if (ok && at) paint();   // a quick drop: the place is read where the pointer is now
      clear();
      dragSid = null; document.body.classList.remove('moving');
      pane?.classList.remove('dragging'); row?.classList.remove('dragging'); grid?.classList.remove('arranging');
      // The click that ends a drag is not a click on what is under the pointer.
      const mute = c => { c.stopPropagation(); c.preventDefault(); };
      addEventListener('click', mute, true); setTimeout(() => removeEventListener('click', mute, true), 60);
      const done = ok && hit;
      if (done) hit.run();
      if (!motionOn()) return ghost.remove();
      // Dropped: the card melts into its place. Given up: it goes back where it came from.
      const back = handle.isConnected ? handle.getBoundingClientRect() : home;
      const a = done ? ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: 'ease-out' })
        : ghost.animate([{ transform: ghost.style.transform, opacity: 1 }, { transform: `translate(${back.left + 8}px, ${back.top + 4}px)`, opacity: 0 }], { duration: 300, easing: 'cubic-bezier(.2, .9, .25, 1)' });
      a.onfinish = a.oncancel = () => ghost.remove();
    },
  };
}

/** Puts session `s` at index `to` of `items` (the sorted list it is shown in), and saves its place. */
function moveSessionTo(s, items, to) {
  const rest = items.filter(x => x.id !== s.id);
  to = Math.max(0, Math.min(rest.length, to));
  if (rest.length === items.length - 1 && items.indexOf(s) === to) return false;
  const before = rest[to - 1], after = rest[to];
  const order = before && after ? (place(before) + place(after)) / 2 : before ? place(before) + 1000 : after ? place(after) - 1000 : place(s);
  s.order = order;
  renderRail();
  api('PATCH', `/api/sessions/${s.id}`, { order }).catch(e => toast(e.message, 'error'));
  return true;
}

/** The sessions of the project of `s` in the active space, in the order of the rail. */
const projectSessions = s => spaceSessions().filter(x => x.project === s.project).sort(byPlace);

/** Moves a session one place up (-1) or down (+1) in its project, and keeps the focus on its row. */
function nudgeSession(s, delta, { focus = false } = {}) {
  const items = projectSessions(s);
  const moved = moveSessionTo(s, items, items.indexOf(s) + delta);
  if (focus) [...document.querySelectorAll(`#railList .srow[data-id="${s.id}"]`)].pop()?.focus();
  return moved;
}

/** Drag and drop inside one group of the rail: a line shows where the row lands. */
function sortableRows(body, items) {
  const clear = () => body.querySelectorAll('.drop-before, .drop-after').forEach(r => r.classList.remove('drop-before', 'drop-after'));
  const target = e => {
    if (!dragSid || !items.some(x => x.id === dragSid)) return null;
    if (e.target && !body.contains(e.target)) return null;
    const rows = [...body.querySelectorAll('.srow')];
    if (!rows.length) return null;
    let row = e.target.closest?.('.srow');
    if (!row || !body.contains(row)) row = e.clientY < rows[0].getBoundingClientRect().top ? rows[0] : rows[rows.length - 1];
    const r = row.getBoundingClientRect();
    return { row, after: e.clientY > r.top + r.height / 2 };
  };
  body._sort = { items, target };
}

function sessionRow(s, isVisible) {
  const st = status(s);
  const p = s.pending?.[0];
  const sub = st === 'waiting' ? (p?.kind === 'question' ? t('Vous pose une question') : t('Demande : {tool}', { tool: toolLabel(p?.toolName) || t('autorisation') }))
    : st === 'running' ? t('Travaille…') : st === 'error' ? t('Erreur') : (s.lastPrompt || t('Pas encore de message'));
  const el = h(`<div class="srow ${isVisible ? 'visible' : ''}" data-s="${st}" data-id="${s.id}" tabindex="0" role="button">
    <span class="orb" data-s="${st}"></span>
    <div class="t"><div class="title">${esc(s.title)}</div><div class="sub">${esc(sub)}</div></div>
    <div class="end">${s.pinned ? ico('push-pin', 'fill') : ((s.sum?.cost ?? s.cost) ? `<span class="meta">${costText(s.sum?.cost ?? s.cost, s.orgId, s.sum?.estimated)}</span>` : '')}<button class="ibtn sm more" aria-label="${t('Options de la session')}">${ico('dots-three')}</button></div>
  </div>`);
  // What runs in the terminals of the session: a count, and the way to it.
  const procs = procList(tm => tm.owner.sessionId === s.id);
  if (procs.length) {
    const b = h(`<button type="button" class="pbadge${procs.some(p => p.moved) ? ' moved' : procs.every(procQuiet) ? ' quiet' : ''}">${ico('terminal-window')}${procs.length}</button>`);
    b.setAttribute('aria-label', procCountLabel(procs.length));
    b.dataset.tip = procTip(procs);
    b.onclick = e => { e.stopPropagation(); closeDrawer(); showProc(procs[0]); };
    $('.end', el).prepend(b);
  }
  el.onclick = e => { if (!e.target.closest('.more, .pbadge, input')) { openSession(s.id); closeDrawer(); } };
  el.onkeydown = e => {
    if (e.target !== el) return;
    if (e.key === 'Enter') openSession(s.id);
    else if (hit(e, 'listUp') || hit(e, 'listDown')) { e.preventDefault(); nudgeSession(s, hit(e, 'listUp') ? -1 : 1, { focus: true }); }
  };
  $('.more', el).onclick = e => { e.stopPropagation(); sessionMenu($('.more', el), s); };
  el.oncontextmenu = e => { e.preventDefault(); sessionMenu({ x: e.clientX, y: e.clientY }, s); };
  sessionDrag(el, s);
  return el;
}

/** Only the messages, the questions and the approvals: as the session says, else its space, its organization, the application. */
const lightOf = s => !!valueOf(sessionChain(s), 'lightView');
function setLight(s, on) {
  const cur = state.sessions.get(s.id) || s;
  const above = !!valueOf(sessionChain(cur).slice(1), 'lightView');
  cur.lightView = on === above ? undefined : on;   // the same as the levels above: nothing to keep on the session
  for (const p of $$(`.pane[data-sid="${s.id}"]`)) paintLight(p, cur);
  api('PATCH', `/api/sessions/${s.id}`, { lightView: on === above ? null : on }).catch(e => toast(e.message, 'error'));
}
function paintLight(pane, s) {
  const on = lightOf(s);
  if (pane.classList.contains('light') === on) return;
  const body = $('.pane-body', pane), low = body.scrollHeight - body.scrollTop - body.clientHeight < 160;
  pane.classList.toggle('light', on);
  $('.pane-light', pane).hidden = !on;
  if (low) body.scrollTop = body.scrollHeight;
  fillPane(pane);
}
/** Swaps a session with the pane before or after it. */
function shiftPane(id, d) {
  const i = board().panes.indexOf(id), to = i + d;
  if (i >= 0 && to >= 0 && to < board().panes.length) placeSession(id, to);
}

function sessionMenu(anchor, s) {
  const visible = visibleIds().has(s.id);
  const mates = projectSessions(s), at = mates.indexOf(s);
  openMenu(anchor, [
    { icon: 'ph ph-arrow-square-out', label: visible ? t('Aller au panneau') : t('Ouvrir dans un panneau'), run: () => openSession(s.id) },
    { icon: 'ph ph-pencil-simple', label: t('Renommer'), run: () => renameSession(s) },
    { icon: 'ph ph-sliders-horizontal', label: t('Réglages de la session'), sub: t('Titre, affichage et contexte'), run: () => sessionDialog(s) },
    { icon: lightOf(s) ? 'ph ph-list' : 'ph ph-funnel', label: lightOf(s) ? t('Afficher toutes les étapes') : t('Afficher seulement les messages'), run: () => setLight(s, !lightOf(s)) },
    ...(s.sdkSessionId ? [{ icon: 'ph ph-copy-simple', label: t('Dupliquer la session'), run: () => forkSession(s) }] : []),
    ...(orgUi(s.orgId).boards.length > 1 ? [{ icon: 'ph ph-arrows-left-right', label: t("Déplacer vers l'espace…"), run: () => moveSessionMenu(anchor, s) }] : []),
    { icon: 'ph ph-code', label: t("Ouvrir l'éditeur de fichiers"), keys: sc('editor'), run: () => openEditor(s.id) },
    { icon: 'ph ph-arrow-square-out', label: t("Ouvrir le dossier dans l'éditeur de code"), run: () => openOutside(s.id, s.cwd) },
    ...(s.git ? [{ icon: 'ph ph-git-diff', label: t('Voir les modifications'), keys: sc('git'), run: () => openGitView(s.id, { scope: s.git.changed ? 'work' : 'branch' }) }, { icon: 'ph ph-git-fork', label: t('Graphe des branches'), run: () => openGitView(s.id, { scope: 'graph' }) }, { icon: 'ph ph-swap', label: t('Changer de branche'), run: () => branchPicker(anchor, s.id) }] : []),
    ...browserItems(org(s.orgId) || activeOrg(), s.spaceId, sc('browser')),
    { icon: 'ph ph-terminal-window', label: terminalOpen(s.id) ? t('Masquer le terminal') : t('Ouvrir le terminal'), keys: sc('terminal'), run: () => { const open = !terminalOpen(s.id); if (open && !visible) openSession(s.id); setTerminal(s.id, open, { focus: true }); } },
    ...(at > 0 ? [{ icon: 'ph ph-arrow-up', label: t('Monter dans la liste'), keys: sc('listUp'), run: () => nudgeSession(s, -1) }] : []),
    ...(at >= 0 && at < mates.length - 1 ? [{ icon: 'ph ph-arrow-down', label: t('Descendre dans la liste'), keys: sc('listDown'), run: () => nudgeSession(s, 1) }] : []),
    { icon: s.pinned ? 'ph ph-push-pin-slash' : 'ph ph-push-pin', label: s.pinned ? t('Désépingler') : t('Épingler'), run: () => api('PATCH', `/api/sessions/${s.id}`, { pinned: !s.pinned }) },
    ...(visible && board().panes.indexOf(s.id) > 0 ? [{ icon: 'ph ph-arrow-left', label: t('Échanger avec le panneau précédent'), keys: sc('paneLeft'), run: () => shiftPane(s.id, -1) }] : []),
    ...(visible && board().panes.indexOf(s.id) < board().panes.length - 1 ? [{ icon: 'ph ph-arrow-right', label: t('Échanger avec le panneau suivant'), keys: sc('paneRight'), run: () => shiftPane(s.id, 1) }] : []),
    ...(visible ? [{ icon: 'ph ph-x', label: t('Libérer le panneau'), run: () => { const b = board(); b.panes = b.panes.map(x => x === s.id ? null : x); saveUi(); syncPanes(); renderRail(); renderTop(); } }] : []),
    { sep: true },
    { icon: 'ph ph-trash', label: t('Supprimer la session'), danger: true, run: () => deleteSession(s) },
  ]);
}

/** Moves a session to another space of its organization: it leaves the panes of its old space. */
function moveSessionMenu(anchor, s) {
  const u = orgUi(s.orgId);
  openMenu(anchor, [{ heading: t("Déplacer vers l'espace…") }, ...u.boards.map(b => ({ icon: 'ph ph-squares-four', label: b.name, selected: b.id === s.spaceId, run: async () => {
    if (b.id === s.spaceId) return;
    try { await api('PATCH', `/api/sessions/${s.id}`, { spaceId: b.id }); } catch (e) { return toast(e.message, 'error'); }
    const cur = state.sessions.get(s.id); if (cur) cur.spaceId = b.id;
    for (const x of u.boards) if (x !== b) x.panes = x.panes.map(id => id === s.id ? null : id);
    saveUi(); renderTop(); renderRail(); syncPanes();
    toast(t('« {title} » est maintenant dans « {name} ».', { title: s.title, name: b.name }), 'info', 'arrows-left-right');
  } }))], { minWidth: 220 });
}

/** Edits a session title in place in its pane header. */
function editPaneTitle(pane, s) {
  const title = $('.pane-title .t', pane);
  if (!title) return false;
  hideTip();
  title.contentEditable = 'true'; title.focus();
  document.getSelection().selectAllChildren(title);
  let done = false;
  const save = () => {
    if (done) return; done = true;
    title.contentEditable = 'false';
    const v = title.textContent.trim(), cur = state.sessions.get(s.id)?.title ?? s.title;
    if (v && v !== cur) api('PATCH', `/api/sessions/${s.id}`, { title: v }).catch(e => toast(e.message, 'error'));
    else title.textContent = cur;
  };
  title.onblur = save;
  title.onkeydown = e => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); title.blur(); } if (e.key === 'Escape') { title.textContent = s.title; title.blur(); } };
  return true;
}
const onScreen = el => { if (!el?.isConnected) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight; };
const railShown = () => !state.ui.railHidden && (!isDrawerMode() || $('#app').classList.contains('drawer-open'));

// Rename where the user looks: the pane title when the session is on screen, else the rail row when the rail
// is shown, else a small dialog. Never in a place that is hidden.
function renameSession(s) {
  const pane = $$(`.grid > .pane[data-sid="${s.id}"]`).find(p => onScreen($('.pane-title .t', p)));
  if (pane && editPaneTitle(pane, s)) return;
  const row = railShown() && $(`.srow[data-id="${s.id}"] .title`);
  if (!row || !onScreen(row)) {
    const { el: d, close } = dialog(`<header><h2>${ico('pencil-simple', 'duotone')} ${t('Renommer la session')}</h2></header><div class="body"><input class="field-input" value="${esc(s.title)}" aria-label="${t('Titre de la session')}"></div><footer><button class="btn ghost" data-a="no">${t('Annuler')}</button><button class="btn accent" data-a="ok">${t('Renommer')}</button></footer>`, { html: true, className: 'small' });
    const input = $('input', d); setTimeout(() => { input.focus(); input.select(); }, 30);
    const ok = () => { const t = input.value.trim(); if (t) api('PATCH', `/api/sessions/${s.id}`, { title: t }); close(); };
    $('[data-a=ok]', d).onclick = ok; $('[data-a=no]', d).onclick = close;
    input.onkeydown = e => { if (e.key === 'Enter') ok(); };
    return;
  }
  row.innerHTML = '';
  const input = h(`<input value="${esc(s.title)}" aria-label="${t('Titre de la session')}">`);
  row.append(input); input.focus(); input.select();
  let done = false;
  const save = () => { if (done) return; done = true; const t = input.value.trim(); if (t && t !== s.title) api('PATCH', `/api/sessions/${s.id}`, { title: t }); else renderRail(); };
  input.onblur = save;
  input.onkeydown = e => { e.stopPropagation(); if (e.key === 'Enter') input.blur(); if (e.key === 'Escape') { input.value = s.title; input.blur(); } };
}

async function deleteSession(s) {
  // Its terminals stop with it, and what runs in them: say what before the user accepts.
  const procs = procList(tm => tm.owner.sessionId === s.id);
  const more = !procs.length ? '' : ' ' + (procs.length > 1 ? t('{n} processus tournent dans les terminaux de cette session. Ils sont arrêtés avec elle.', { n: procs.length }) : t('1 processus tourne dans le terminal de cette session. Il est arrêté avec elle.'));
  let wt = false;
  const detail = procs.length || s.worktree ? h('<div class="confirm-more"></div>') : null;
  if (procs.length) detail.append(procListEl(procs));
  if (s.worktree) detail.append(toggle({ checked: false, label: t('Supprimer aussi le dossier du worktree'), sub: t('{path}. La branche {branch} reste. Un dossier avec du travail non validé est gardé.', { path: shortPath(s.worktree.path), branch: s.worktree.branch }), onChange: v => { wt = v; } }));
  if (await confirmBox({ title: t('Supprimer « {name} » ?', { name: s.title }), text: t('La session quitte le deck. Son historique Claude Code reste sur le disque.') + more, ok: t('Supprimer'), danger: true, icon: 'trash', detail })) {
    api('DELETE', `/api/sessions/${s.id}${wt ? '?worktree=1' : ''}`).then(r => r.kept ? toast(r.kept.key ? t(r.kept.key, r.kept.vars) : r.kept.error, 'error') : toast(t('Session supprimée.'), 'info', 'trash')).catch(e => toast(e.message, 'error'));
  }
}

// ---------- Drawer (small screens) ----------

const isDrawerMode = () => innerWidth <= 1100;
function toggleRail() {
  const app = $('#app');
  if (isDrawerMode()) { app.classList.contains('drawer-open') ? closeDrawer() : openDrawer(); return; }
  state.ui.railHidden = !state.ui.railHidden;
  app.classList.toggle('rail-collapsed', state.ui.railHidden);
  saveUi();
}
function openDrawer() {
  if ($('#app').classList.contains('drawer-open')) return;
  $('#app').classList.add('drawer-open');
  const scrim = h('<div class="drawer-scrim"></div>');
  scrim.onclick = closeDrawer;
  $('#app').append(scrim);
}
function closeDrawer() { $('#app').classList.remove('drawer-open'); $('.drawer-scrim')?.remove(); }

// The rail's width: drag its right edge (or use the arrow keys on it). Double-click gives the default back.
const RAIL_W = 276, RAIL_MIN = 220;
const railMax = () => Math.max(RAIL_MIN, Math.min(560, Math.round(innerWidth * 0.45)));
function setRailWidth(w, save = true) {
  const v = w ? Math.round(Math.min(Math.max(w, RAIL_MIN), railMax())) : null;
  if (v && v !== RAIL_W) $('#app').style.setProperty('--rail-w', v + 'px'); else $('#app').style.removeProperty('--rail-w');
  const g = $('.rail-grip');
  if (g) { g.setAttribute('aria-valuenow', v || RAIL_W); g.setAttribute('aria-valuemax', railMax()); }
  state.ui.railWidth = v && v !== RAIL_W ? v : undefined;
  if (save) saveUi();
}
function initRailGrip() {
  const grip = h(`<div class="rail-grip" role="separator" aria-orientation="vertical" tabindex="0" aria-valuemin="${RAIL_MIN}" aria-label="${t('Largeur du panneau latéral')}" data-tip="${t('Glisser pour changer la largeur')}"></div>`);
  $('#app').append(grip);   // not in the rail: the rail clips its overflow, and the touch handle overlaps the stage
  let from = null;
  grip.addEventListener('pointerdown', e => {
    if (e.button) return;
    e.preventDefault(); grip.setPointerCapture(e.pointerId);
    from = { x: e.clientX, w: $('#rail').offsetWidth };
    $('#app').classList.add('rail-resizing');
  });
  grip.addEventListener('pointermove', e => { if (from) setRailWidth(from.w + e.clientX - from.x, false); });
  const end = () => { if (!from) return; from = null; $('#app').classList.remove('rail-resizing'); saveUi(); };
  grip.addEventListener('pointerup', end); grip.addEventListener('pointercancel', end); grip.addEventListener('lostpointercapture', end);
  grip.addEventListener('dblclick', () => setRailWidth(null));
  grip.addEventListener('keydown', e => {
    const step = e.shiftKey ? 48 : 16, now = state.ui.railWidth || RAIL_W;   // not offsetWidth: it moves during the transition
    const to = { ArrowRight: now + step, ArrowLeft: now - step, Home: RAIL_MIN, End: railMax() }[e.key];
    if (to === undefined) return;
    e.preventDefault(); setRailWidth(to);
  });
  setRailWidth(state.ui.railWidth, false);
}

// ---------- Stage & panes ----------

const visibleIds = () => new Set(board().panes.filter(Boolean));

function applyGrid() {
  const grid = $('.grid');
  if (!grid) return;
  const l = layoutOf(board().layout);
  const n = board().panes.length;
  // The grid keeps its shape. Panes never get smaller than MIN_PANE × MIN_PANE_H:
  // when the grid does not fit, the stage scrolls (sideways, down, or both).
  const cols = Math.max(1, Math.min(l.cols, n)), rows = Math.ceil(n / cols);
  const stage = $('#stage'), cs = getComputedStyle(stage);
  const availH = stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  grid.classList.toggle('scroll-x', cols > maxCols());
  grid.classList.toggle('scroll-y', rows * MIN_PANE_H + (rows - 1) * 12 > availH);
  grid.style.setProperty('--cols', cols);
  grid.style.setProperty('--rows', rows);
  grid.style.setProperty('--pane-min', MIN_PANE + 'px');
  grid.style.setProperty('--pane-min-h', MIN_PANE_H + 'px');
}

function renderStage(enter) {
  const stage = $('#stage');
  stage.innerHTML = '';
  const o = activeOrg();
  if (!orgSessions().length) {
    stage.append(h(`<div class="welcome"><div>
      <svg class="big-orbit" viewBox="0 0 150 150" aria-hidden="true">
        <defs><linearGradient id="wo" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="var(--accent)"/><stop offset="1" stop-color="var(--accent2)"/></linearGradient></defs>
        <g class="r1"><ellipse cx="75" cy="75" rx="66" ry="26" fill="none" stroke="var(--line2)" stroke-width="1.2" transform="rotate(-24 75 75)"/><circle cx="134" cy="48" r="5" fill="var(--accent2)"/></g>
        <g class="r2"><circle cx="75" cy="75" r="46" fill="none" stroke="var(--line)" stroke-dasharray="2 6"/><circle cx="29" cy="75" r="3.5" fill="var(--wait)"/></g>
        <circle cx="75" cy="75" r="17" fill="url(#wo)"/>
      </svg>
      <h1>${t('{name},<br>prête au décollage.', { name: esc(o.name) })}</h1>
      <p>${o.rootOk === false ? t('Le dossier de projets est introuvable : {path}. Choisissez-en un dans les réglages.', { path: esc(o.root) }) : t('Lancez une session Claude Code par tâche. Chaque panneau montre ce que fait son agent, et vous prévient quand il a besoin de vous.')}</p>
      <div class="acts"><button class="btn accent" data-a="new">${ico('rocket-launch')} ${t('Lancer une session')}</button><button class="btn ghost" data-a="set">${ico('gear-six')} ${t("Réglages de l'organisation")}</button></div>
    </div></div>`));
    $('[data-a=new]', stage).onclick = () => newSessionDialog();
    $('[data-a=set]', stage).onclick = () => settingsDialog();
    return;
  }
  const b = board();
  const grid = h(`<div class="grid"></div>`);
  b.panes.forEach((sid, idx) => { const p = buildPane(sid, idx); if (enter && motionOn()) { p.classList.add('enter'); p.style.setProperty('--i', idx); } grid.append(p); });
  stage.append(grid);
  applyGrid();
  // Only the pane list scrolls; the "+" button always stays visible beside it.
  const dock = h(`<nav class="dock" aria-label="${t('Panneaux')}"><div class="dock-list"></div></nav>`);
  const list = $('.dock-list', dock);
  b.panes.forEach((sid, idx) => {
    const s = sid && state.sessions.get(sid);
    const c = h(`<button class="${idx === orgUi().focus ? 'on' : ''}" data-idx="${idx}"><span class="orb" data-s="${status(s)}"></span><span class="t">${esc(s ? s.title : t('Libre'))}</span></button>`);
    c.onclick = () => focusPane(idx);
    list.append(c);
  });
  const add = h(`<button class="add" aria-label="${t('Nouvelle session')}">${ico('plus')}</button>`);
  add.onclick = () => newSessionDialog(null, orgUi().focus);
  dock.append(add);
  stage.append(dock);
}

function syncPanes() {
  const b = board();
  const panes = $$('.grid > .pane');
  if (!$('.grid') || panes.length !== b.panes.length) return renderStage();
  b.panes.forEach((sid, idx) => {
    const pane = panes[idx];
    if ((pane.dataset.sid || null) !== (sid || null)) pane.replaceWith(buildPane(sid, idx));
    else if (sid) updatePane(pane, state.sessions.get(sid));
  });
  $$('.dock button[data-idx]').forEach(c => {
    const s = state.sessions.get(b.panes[+c.dataset.idx]);
    $('.orb', c).dataset.s = status(s); $('.t', c).textContent = s ? s.title : t('Libre');
  });
}

function buildPane(sid, idx) {
  const s = sid && state.sessions.get(sid);
  const focused = idx === orgUi().focus;
  const pane = h(`<section class="pane ${focused ? 'focused' : ''}" data-idx="${idx}" ${s ? `data-sid="${s.id}"` : ''} data-s="${status(s)}"></section>`);
  pane.addEventListener('pointerdown', () => focusPane(idx), true);
  const filesIn = e => !!s && e.dataTransfer.types.includes('Files');
  pane.ondragover = e => {
    if (filesIn(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; pane.classList.add('drop-files'); }
  };
  pane.ondragleave = e => { if (!pane.contains(e.relatedTarget)) pane.classList.remove('drop-files'); };
  pane.ondrop = e => {
    e.preventDefault(); pane.classList.remove('drop-files');
    if (filesIn(e) && !window.__MARCEL_NATIVE_DROP__) attachFiles(pane, droppedFiles(e.dataTransfer));   // the desktop app gives real paths itself
  };

  if (!s) {
    pane.append(h(`<div class="pane-empty"><div>
      <svg class="ghost-orbit" viewBox="0 0 70 70" aria-hidden="true"><circle cx="35" cy="35" r="26" fill="none" stroke="var(--line2)" stroke-dasharray="3 5"/><circle class="sat" cx="61" cy="35" r="3" fill="var(--accent)"/><circle cx="35" cy="35" r="7" fill="var(--line)"/></svg>
      <h3>${t('Panneau libre')}</h3><p class="lead">${t('Glissez une session ici, ou cliquez sur une session dans la liste.')}</p>
      <div class="acts"><button class="btn ghost sm" data-a="new">${ico('plus')} ${t('Nouvelle session')}</button></div>
    </div></div>`));
    $('[data-a=new]', pane).onclick = () => newSessionDialog(null, idx);
    return pane;
  }

  const head = h(`<header class="pane-head">
      <span class="orb" data-s="${status(s)}"></span>
      <div class="pane-title"><div class="t" data-tip="${t('Double-clic pour renommer')}">${esc(s.title)}</div><div class="p"></div></div>
      <span class="env-chip" hidden></span>
      <button type="button" class="priv-chip" hidden aria-haspopup="dialog"></button>
      <button type="button" class="ibtn sm pane-light" hidden aria-label="${t('Afficher toutes les étapes')}" data-tip="${t('Seuls les messages sont affichés. Afficher toutes les étapes')}">${ico('funnel', 'fill')}</button>
    </header>`);
  $('.pane-light', head).onclick = () => setLight(s, false);
  // The header is the handle of the pane: the session follows the pointer to another pane.
  sessionDrag(head, s, pane);
  const mode = dropdown({ value: s.permissionMode, options: MODES, label: t('Mode de permission'), className: 'compact', onChange: async v => {
    if (v === 'bypassPermissions' && !(await confirmBox({ title: t('Tout autoriser ?'), text: t('Claude pourra lancer toute commande sur cette machine sans vous demander.'), ok: t('Tout autoriser'), danger: true, icon: 'lightning' }))) {
      mode.setValue(state.sessions.get(s.id).permissionMode); return;
    }
    api('PATCH', `/api/sessions/${s.id}`, { permissionMode: v }).catch(e => toast(e.message, 'error'));
  } });
  mode.dataset.tip = t('Ce que Claude peut faire sans vous demander');
  const more = h(`<button class="ibtn sm" aria-label="${t('Options de la session')}" data-tip="${t('Options')}">${ico('dots-three-vertical')}</button>`);
  more.onclick = () => sessionMenu(more, state.sessions.get(s.id));
  const close = h(`<button class="ibtn sm" aria-label="${t('Libérer le panneau')}" data-tip="${t('Libérer le panneau')}">${ico('x')}</button>`);
  close.onclick = () => { board().panes[idx] = null; saveUi(); syncPanes(); renderRail(); renderTop(); };
  head.append(more, close);
  pane.append(head);
  pane._mode = mode;
  initChip(pane, s);

  const body = h(`<div class="pane-body" role="log" aria-live="polite"></div>`);
  pane.append(body);
  // Everything the user presses is at the bottom, beside the message: the header keeps the title and the session menu.
  pane.append(buildComposer(s));
  $('.composer-meta', pane).prepend(mode);
  mountTerminal(pane, s);
  $('.pane-acts', pane).append(editorButton(s.id));

  $('.pane-title .t', pane).ondblclick = () => editPaneTitle(pane, state.sessions.get(s.id) || s);

  updatePane(pane, s);
  loadLog(s.id).then(events => {
    if (!pane.isConnected) return;
    drawLog(pane, events);
    if (!events.length) body.append(h(`<div class="pane-hint">${t('<b>Prêt.</b> Claude travaillera dans <code>{project}</code>. Écrivez votre premier message, ou tapez <code>/</code> pour voir les commandes et skills.', { project: esc(s.project) })}</div>`));
    updatePane(pane, state.sessions.get(s.id));
    body.scrollTop = body.scrollHeight;
    fillPane(pane);
  });
  return pane;
}

// ---------- Long conversations ----------

// A pane draws the end of its conversation, and the older part as the user scrolls up: a session of a thousand steps opens
// as fast as a new one. `pane._from` is the first event drawn; `pane._late` holds results that came before their older half.
const LOG_PART = 120;
/** Where a part can start: at a message of the user when there is one near, so a turn is not cut. */
function partStart(events, end) {
  const from = Math.max(0, end - LOG_PART);
  for (let i = from; i > Math.max(0, from - 40); i--) if (events[i].kind === 'user') return i;
  return from;
}
function drawLog(pane, events) {
  const body = $('.pane-body', pane);
  body.innerHTML = '';
  pane._tools = new Map(); pane._late = new Map();
  pane._from = partStart(events, events.length);
  for (const ev of events.slice(pane._from)) appendEvent(pane, ev, false);
  pane._ready = true;
  body.onscroll = () => { if (body.scrollTop < 500) drawOlder(pane); };
}
function drawOlder(pane) {
  const events = state.logs.get(pane.dataset.sid), body = $('.pane-body', pane);
  if (!events || !pane._from || !body.clientHeight) return false;
  const start = partStart(events, pane._from), box = document.createDocumentFragment();
  for (const ev of events.slice(start, pane._from)) appendEvent(pane, ev, false, box);
  pane._from = start;
  const low = body.scrollHeight - body.scrollTop;
  body.prepend(box);
  body.scrollTop = body.scrollHeight - low;   // what the user reads does not move
  return true;
}
/** Draws older parts until the pane can scroll: with the steps hidden, one part can be a few lines only. */
function fillPane(pane) {
  const body = $('.pane-body', pane);
  for (let i = 0; i < 60 && body.scrollHeight < body.clientHeight + 600 && drawOlder(pane); i++);
}
/** At the end of a turn, a pane that grew very long goes back to the end of the conversation only. */
function trimPane(pane) {
  const body = $('.pane-body', pane), s = state.sessions.get(pane.dataset.sid);
  if (body.childElementCount < 600 || s?.pending?.length || body.scrollHeight - body.scrollTop - body.clientHeight > 160 || String(getSelection())) return;
  drawLog(pane, state.logs.get(s.id));
  updatePane(pane, s);
  body.scrollTop = body.scrollHeight;
  fillPane(pane);
}

function updatePane(pane, s) {
  if (!s) return;
  if (!modelLists.has(s.orgId)) loadModels(s.orgId);
  const st = status(s);
  pane.dataset.s = st;
  $('.pane-head .orb', pane).dataset.s = st;
  const ttl = $('.pane-title .t', pane);
  if (ttl.contentEditable !== 'true' && ttl.textContent !== s.title) scramble(ttl, s.title, 450);
  $('.pane-title .p', pane).textContent = [s.project, s.activeModel || s.model].filter(Boolean).join('  /  ');
  const env = envOf(org(s.orgId), s), chip = $('.env-chip', pane);
  if (chip) { chip.hidden = !env; if (env && chip.textContent !== env.name) { chip.textContent = env.name; chip.dataset.color = env.color; chip.dataset.tip = env.confirm ? t('Environnement {name} : chaque envoi est confirmé', { name: env.name }) : t('Environnement {name}', { name: env.name }); } else if (env) chip.dataset.color = env.color; }
  pane._mode?.setValue(s.permissionMode);
  paintChip(pane);
  const busy = s.status === 'running' || s.status === 'waiting';
  // While Claude works, a message goes to the queue: the send button stays, the stop button comes beside it.
  $('.stop', pane).hidden = !busy;
  const sendB = $('.send', pane), qLabel = busy ? t("Mettre en file d'attente") : t('Envoyer');
  if (sendB.dataset.tip !== qLabel) { sendB.dataset.tip = qLabel; sendB.setAttribute('aria-label', qLabel); }
  paintQueue(pane, s);
  paintUsage(pane, s);
  paintTasks(pane, s);
  paintGit(pane, s);
  paintLight(pane, s);
  const ch = sessionChain(s), eff = valueOf(ch, 'effort') || '';
  const lv = Math.max(0, EFFORTS.findIndex(o => o.value === eff));
  // html-safe: an index into the list of efforts
  $('.composer-meta .agent-pill', pane).innerHTML = `${ico('cpu')}<span class="m">${esc(modelName(s.orgId, valueOf(ch, 'model') || ''))}</span><span class="lv" role="img" aria-label="${esc(t('Effort {level}', { level: EFFORTS[lv].label }))}" style="--at:${lv}"><i></i></span>${s.ultracode ? `<span class="u">${ico('tree-structure')}Ultracode</span>` : ''}`;
  const body = $('.pane-body', pane);
  let typing = $('.typing', body);
  if (s.status === 'running') {
    if (!typing) { typing = h(`<div class="typing" aria-label="${t('Claude travaille')}"><span class="dots"><i></i><i></i><i></i></span><span class="what"></span></div>`); body.append(typing); stickBottom(body); }
    else body.append(typing);
    $('.what', typing).textContent = pane._activity || t('Claude réfléchit…');
  } else typing?.remove();
  const live = new Set((s.pending || []).map(p => p.id));
  for (const card of $$('.ask:not(.done)', body)) if (card.dataset.id && !live.has(card.dataset.id)) closeCard(card, null);
}

/** Cost, tokens, context and sub-agents under the composer. */
function paintUsage(pane, s) {
  const u = pane && s && $('.composer-meta .usage', pane);
  if (!u) return;
  const sm = s.sum || { cost: s.cost || 0 };
  const ctx = sm.context;
  u.hidden = !sm.cost && !sm.tokens && !ctx;
  // Tokens: read and written by the model. The cache is counted apart (detail in the statistics).
  const cost = costText(sm.cost || 0, s.orgId, sm.estimated);
  u.innerHTML = `${ctx ? `<span class="ctx ${ctx.pct >= 85 ? 'hot' : ctx.pct >= 70 ? 'warm' : ''}">${ctxRing(ctx.pct, 14)}${pctTxt(Math.round(ctx.pct))}</span>` : ''}${sm.tokens ? `<span class="tk">${fmtTok(sm.tokens)}</span>` : ''}<span class="cost">${costHtml(sm.cost || 0, s.orgId, sm.estimated)}</span>`;
  u.setAttribute('aria-label', t('Consommation : {cost}{tokens}{ctx}. Ouvrir le détail.', { cost, tokens: sm.tokens ? sep() + t('{n} tokens', { n: fmtTok(sm.tokens) }) : '', ctx: ctx ? sep() + t('contexte à {pct}', { pct: pctTxt(Math.round(ctx.pct)) }) : '' }));
  u.dataset.tip = planOrg(s.orgId) ? t("Équivalent au tarif de l'API (votre forfait n'est pas facturé au token), tokens et contexte. Ouvre le détail dans les statistiques.") : t('Coût, tokens et contexte. Ouvre le détail dans les statistiques.');
  const sp = $('.composer-meta .subs-pill.agents', pane);
  sp.hidden = !sm.subs;
  if (sm.subs) {
    // html-safe: a count
    sp.innerHTML = `${ico('users-three')}<span>${sm.subs}</span>${sm.subsRunning ? `<i class="live" aria-hidden="true"></i>` : ''}`;
    sp.setAttribute('aria-label', `${subsLabel(sm.subs, sm.subsRunning)}. ${t('Voir leurs modèles et leurs coûts.')}`);
    sp.dataset.tip = subsLabel(sm.subs, sm.subsRunning);
  }
}

function focusPane(idx) {
  const u = orgUi();
  if (u.focus === idx) return;
  u.focus = idx; saveUi();
  paintFocus(idx);
}
function paintFocus(idx) {
  $$('.grid > .pane').forEach((p, i) => { p.classList.toggle('focused', i === idx); if (i === idx && p.parentElement.classList.contains('scroll-x')) p.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: motionOn() ? 'smooth' : 'auto' }); });
  $$('.dock button[data-idx]').forEach(c => { const on = +c.dataset.idx === idx; c.classList.toggle('on', on); if (on) c.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' }); });
}

/** Changes the panes of the board, then lets each session slide from where it was to where it is. */
function arrangePanes(change, focus) {
  const was = new Map($$('.grid > .pane[data-sid]').map(p => [p.dataset.sid, p.getBoundingClientRect()]));
  change(board().panes);
  orgUi().focus = focus;
  saveUi(); syncPanes(); paintFocus(focus); renderRail(); renderTop(); markVisibleRead();
  if (!motionOn()) return;
  for (const p of $$('.grid > .pane[data-sid]')) {
    const a = was.get(p.dataset.sid), b = p.getBoundingClientRect();
    if (!a) { p.animate([{ opacity: 0, transform: 'scale(.96)' }, { opacity: 1, transform: 'none' }], { duration: 320, easing: 'cubic-bezier(.2, .9, .25, 1)' }); continue; }
    if (Math.abs(a.left - b.left) < 1 && Math.abs(a.top - b.top) < 1) continue;
    p.style.zIndex = 3;
    p.animate([{ transform: `translate(${a.left - b.left}px, ${a.top - b.top}px) scale(${a.width / b.width}, ${a.height / b.height})`, transformOrigin: '0 0' }, { transform: 'none', transformOrigin: '0 0' }],
      { duration: 460, easing: 'cubic-bezier(.2, .9, .25, 1)' }).onfinish = () => { p.style.zIndex = ''; };
  }
}
/** Moves a session of the board to another place: the panes between the two shift by one. */
function insertSession(id, to) {
  arrangePanes(panes => { const at = panes.indexOf(id); if (at < 0) return; panes.splice(at, 1); panes.splice(to, 0, id); }, to);
}
function placeSession(id, idx) {
  arrangePanes(panes => {
    const at = panes.indexOf(id);
    if (at >= 0 && at !== idx) panes[at] = panes[idx];
    panes[idx] = id;
  }, idx);
  setTimeout(() => { if (innerWidth > 760) $('.pane.focused .composer textarea')?.focus(); }, 60);
}

async function openSession(id) {
  const s = state.sessions.get(id);
  if (!s) return;
  if (statsOpen()) closeStats();
  closeCerebro();
  if (gitOpen()) closeGitView();
  closeEditor(); closeFolderTerminal();
  if (s.orgId !== activeOrg().id) await switchOrg(s.orgId);
  const u = orgUi();
  // A session opens in its own space.
  const home = boardOfSession(s);
  if (home && home.id !== u.active) {
    u.active = home.id; saveUi();
    const at = home.panes.indexOf(id);
    if (at >= 0) { u.focus = at; saveUi(); renderTop(); renderRail(); renderStage(true); markVisibleRead(); return; }
    renderTop(); renderRail(); renderStage(true);
  }
  const b = board();
  let idx = b.panes.indexOf(id);
  if (idx < 0) {
    idx = b.panes.indexOf(null);
    if (idx < 0) idx = u.focus;
  }
  placeSession(id, idx);
}

function markVisibleRead() {
  if (document.hidden) return;
  for (const id of visibleIds()) {
    const s = state.sessions.get(id);
    if (s?.unread && s.status === 'idle') { s.unread = false; api('PATCH', `/api/sessions/${id}`, { unread: false }).catch(() => {}); }
  }
}
document.addEventListener('visibilitychange', markVisibleRead);

async function loadLog(id) {
  if (state.logs.has(id)) return state.logs.get(id);
  if (!state.loading.has(id)) state.loading.set(id, api('GET', `/api/sessions/${id}/log`).then(ev => { state.logs.set(id, ev); state.loading.delete(id); return ev; }));
  return state.loading.get(id);
}

// Spotlight: the pane under the pointer lights up.
let spotRaf = 0;
document.addEventListener('pointermove', e => {
  if (spotRaf || e.pointerType === 'touch') return;
  spotRaf = requestAnimationFrame(() => {
    spotRaf = 0;
    const pane = e.target.closest?.('.pane');
    $$('.pane.lit').forEach(p => { if (p !== pane) { p.classList.remove('lit'); p.style.setProperty('--mx', '-999px'); p.style.setProperty('--my', '-999px'); } });
    if (!pane) return;
    const r = pane.getBoundingClientRect();
    pane.classList.add('lit');
    pane.style.setProperty('--mx', `${e.clientX - r.left}px`);
    pane.style.setProperty('--my', `${e.clientY - r.top}px`);
  });
});

// ---------- Messages ----------

function stickBottom(body, force) {
  const near = body.scrollHeight - body.scrollTop - body.clientHeight < 160;
  if (near || force) requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; });
}
function parseInput(input) { try { return typeof input === 'string' ? JSON.parse(input) : input; } catch { return null; } }
function toolArg(input) {
  const i = parseInput(input);
  if (!i) return String(input).slice(0, 120);
  const v = i.command ?? i.file_path ?? i.notebook_path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? i.skill ?? i.prompt ?? Object.values(i).find(x => typeof x === 'string');
  return String(v ?? '').split('\n')[0].slice(0, 160);
}
const TOOL_ICONS = { Bash: 'terminal-window', Read: 'file-text', Edit: 'pencil-simple-line', MultiEdit: 'pencil-simple-line', Write: 'file-plus', Grep: 'magnifying-glass', Glob: 'files', WebFetch: 'globe', WebSearch: 'globe-hemisphere-west', Task: 'robot', Agent: 'robot', Skill: 'sparkle', TodoWrite: 'list-checks', AskUserQuestion: 'question' };

/** Draws one event at the end of the conversation, or in `into` (an older part, see drawOlder). */
function appendEvent(pane, ev, live, into) {
  const body = $('.pane-body', pane);
  if (!body) return;
  pane._tools ||= new Map();
  const late = (id, then) => { const old = into && pane._late?.get(id); if (old) then(old); };
  if (!into) $('.pane-hint', body)?.remove();
  const typing = $('.typing', body);
  const add = el => { if (into) return into.append(el); if (live) el.classList.add('live'); typing ? body.insertBefore(el, typing) : body.append(el); stickBottom(body, ev.kind === 'user' || ev.kind === 'approval' || ev.kind === 'question' || ev.kind === 'budget' || ev.kind === 'reveal' || ev.kind === 'data_write'); };

  switch (ev.kind) {
    case 'user': { const w = msgWrap('user', `<div class="msg user">${esc(ev.text)}</div>`, ev.text, ev.uuid && actBtn('arrow-counter-clockwise', t('Annuler les modifications depuis ce message'), b => undoFrom(pane.dataset.sid, ev.uuid, b))); tokenizeMessage(w, pane.dataset.sid); add(w); break; }
    case 'rewind': add(h(`<div class="msg info">${ico('arrow-counter-clockwise')} ${many(ev.files.length) ? t('{n} fichiers remis en état.', { n: ev.files.length }) : t('{n} fichier remis en état.', { n: ev.files.length })}</div>`)); break;
    case 'git': add(gitEvent(ev, pane.dataset.sid)); break;
    case 'assistant': { const w = msgWrap(`assistant ${ev.sub ? 'sub' : ''}`, `<div class="msg assistant ${ev.sub ? 'sub' : ''}">${md(ev.text)}</div>`, ev.text, ev.uuid && !ev.sub && actBtn('copy-simple', t("Dupliquer la session jusqu'ici"), () => forkSession(state.sessions.get(pane.dataset.sid), ev.uuid))); tokenizeMessage(w, pane.dataset.sid); add(w); pane._activity = t('Claude écrit…'); break; }
    case 'thinking': add(h(`<details class="fold-block thinking"><summary>${ico('caret-right')}${ico('brain')}<span>${t('Réflexion')}</span></summary>${copyable(`<pre>${esc(ev.text)}</pre>`)}</details>`)); pane._activity = t('Claude réfléchit…'); break;
    case 'tool': {
      const arg = toolArg(ev.input);
      const el = h(`<details class="fold-block tool ${ev.imported ? '' : 'pending'} ${ev.sub ? 'sub' : ''}"><summary>${ico('caret-right')}<span class="st"></span>${ico(TOOL_ICONS[ev.name] || (ev.name.startsWith('mcp__') ? 'plugs-connected' : 'wrench'))}<span class="name">${esc(ev.name.replace(/^mcp__/, '').replace(/__/g, ' / '))}</span><span class="arg">${esc(arg)}</span></summary>${copyable(`<pre>${esc(ev.input)}</pre>`)}</details>`);
      pane._tools.set(ev.id, el);
      if (!into) pane._activity = `${ev.name.replace(/^mcp__/, '')}  ${arg}`;
      add(el);
      late(ev.id, r => appendEvent(pane, r, false));
      break;
    }
    case 'tool_result': {
      const el = pane._tools.get(ev.id);
      if (!el) { pane._late?.set(ev.id, ev); break; }
      el.classList.remove('pending'); el.classList.add(ev.error ? 'err' : 'ok');
      if (ev.text) el.append(h(copyable(`<pre class="result">${esc(ev.text)}</pre>`, 'result')));
      break;
    }
    case 'approval': case 'question': case 'budget': case 'reveal': case 'data_write': {
      const card = askCardOf(ev)(pane, ev, live);
      add(card);
      late(ev.id, r => closeCard(card, r));
      break;
    }
    case 'answered': { const card = $(`.ask[data-id="${ev.id}"]`, into || body); if (card) closeCard(card, ev); else pane._late?.set(ev.id, ev); break; }
    case 'result': {
      // A turn the user stopped is not a failure: no red line, no error text.
      const parts = [ev.stopped ? ['stop-circle', t('Arrêté.')] : [ev.ok ? 'check-circle' : 'x-circle', ev.ok ? t('Terminé') : t('Échec : {reason}', { reason: ev.subtype })]];
      if (ev.ms) parts.push(['timer', `${(ev.ms / 1000).toFixed(1)} s`]);
      // Lines written before `v: 2` hold the cost of the whole conversation, not of the turn: it is not shown.
      const oid = state.sessions.get(pane.dataset.sid)?.orgId;
      if (ev.cost && ev.v >= 2) parts.push(['coins', costText(ev.cost, oid, ev.estimated), ev.cost]);
      add(h(`<div class="result-line ${ev.ok || ev.stopped ? '' : 'bad'}">${parts.map(([i, p, usd]) => `<span ${usd != null && planOrg(oid) ? `data-tip="${esc(PLAN_TIP())}"` : ''}>${ico(i)}<span ${usd != null ? `data-usd="${usd}"${ev.estimated ? ' data-approx' : ''}` : ''}>${esc(p)}</span></span>`).join('')}</div>`));
      if (!ev.ok && !ev.stopped && ev.text) add(h(`<div class="msg error">${esc(ev.text)}</div>`));
      pane._activity = null;
      break;
    }
    case 'error': add(h(`<div class="msg error">${esc(t(ev.text))}</div>`)); break;
    case 'info': add(h(`<div class="msg info">${esc(t(ev.text))}</div>`)); break;
  }
  if (live && pane._activity) { const w = $('.typing .what', body); if (w) w.textContent = pane._activity; }
}

const actBtn = (icon, label, run) => {
  const b = h(`<button type="button" class="copy-btn act" aria-label="${esc(label)}" data-tip="${esc(label)}">${ico(icon)}</button>`);
  b.onclick = () => run(b);
  return b;
};
/** A message of the transcript, with its actions under it (copy the text as written). */
function msgWrap(kind, inner, raw, more) {
  const el = h(`<div class="msg-wrap ${kind}">${inner}<div class="msg-actions">${copyBtn('msg-copy')}</div></div>`);
  if (more) $('.msg-actions', el).append(more);
  el._raw = raw;
  return el;
}

function isPending(pane, id) { return !!state.sessions.get(pane.dataset.sid)?.pending?.some(p => p.id === id); }

function approvalCard(pane, ev, live) {
  const i = parseInput(ev.input) || {};
  let detail = ev.input;
  if (ev.toolName === 'Bash' && i.command) detail = (i.description ? `# ${i.description}\n` : '') + i.command;
  else if ((ev.toolName === 'Edit' || ev.toolName === 'MultiEdit') && i.file_path) detail = `${i.file_path}\n\n− ${String(i.old_string ?? '').slice(0, 600)}\n+ ${String(i.new_string ?? '').slice(0, 600)}`;
  else if (/^mcp__deck__browser_/.test(ev.toolName || '') && (i.control || i.url || i.key)) detail = [i.url, i.control, i.text != null ? `→ ${String(i.text).slice(0, 600)}` : '', i.option != null ? `→ ${i.option}` : '', i.key].filter(Boolean).join('\n');
  else if (ev.toolName === 'Write' && i.file_path) detail = `${i.file_path}\n\n${String(i.content ?? '').slice(0, 900)}`;
  // Data privacy: the command carries real values and talks to the network. The real command, on this computer only.
  if (ev.net && pane) detail = unmask(detail, pane.dataset.sid);
  const card = h(`<div class="ask perm${ev.guard ? ' guard' : ''}" data-id="${ev.id}">
    <h4>${ico('shield-warning', 'duotone')} ${t('Claude veut utiliser {tool}', { tool: esc(toolLabel(ev.toolName)) })}</h4>
    ${copyable(`<pre>${esc(detail)}</pre>`)}
    ${ev.net ? `<p class="ask-net">${ico('warning')}<span>${esc(t('Cette commande contient des valeurs réelles et utilise le réseau. Elle peut les envoyer à l’extérieur.'))}</span></p>` : ''}
    ${ev.guard ? `<div class="ask-guard"><p>${ico('warning')}<span>${esc(t('Claude veut lancer une commande qui modifie les fichiers alors que des processus tournent dans ce dossier.'))}</span></p><div class="pp-list"></div><p class="pp-note">${esc(t('Marcel Deck pose cette question dans tous les modes de permission, même ceux qui ne demandent rien.'))}</p></div>` : ''}
    <div class="actions">
      <button class="btn warn sm" data-d="allow">${ico('check')} ${t('Autoriser')}</button>
      ${ev.canAlways ? `<button class="btn sm" data-d="always">${ico('checks')} ${t('Toujours pour cette session')}</button>` : ''}
      <button class="btn danger sm" data-d="deny">${ico('x')} ${t('Refuser')}</button>
    </div></div>`);
  $$('[data-d]', card).forEach(b => b.onclick = () => send({ type: 'answer', id: ev.id, decision: b.dataset.d }));
  // A device that only follows answers questions, but approves nothing: the buttons give way to a note (the server refuses too).
  if (following()) $('.actions', card).replaceChildren(h(`<span class="ask-desk">${ico('desktop')} ${t("À approuver sur l'ordinateur")}</span>`));
  // The processes the command would hit, as they were when Claude asked. Each one can be shown or stopped from here.
  if (ev.guard) $('.pp-list', card).append(...(ev.guard.procs || []).map(p => procRow(p, { where: true })));
  if (!live && !isPending(pane, ev.id)) closeCard(card, null);
  return card;
}

const askCardOf = ev => ev.kind === 'question' ? questionCard : ev.kind === 'budget' ? budgetCard : ev.kind === 'reveal' ? revealCard : ev.kind === 'data_write' ? dataWriteCard : approvalCard;

/** Cerebro asks for the budget of a council (360 view): what it is for, who takes part, the external models, the cost, the text that leaves Claude. */
function budgetCard(pane, ev, live) {
  const oid = pane ? state.sessions.get(pane.dataset.sid)?.orgId : activeOrg().id;
  const why = ev.why === 'cap' ? t('Le plafond des acceptations automatiques de ce mois est atteint ({used} sur {cap}).', { used: money(ev.used), cap: money(ev.cap) })
    : ev.why === 'no-cap' ? t("L'acceptation automatique est active, mais sans plafond mensuel : Marcel Deck demande à chaque fois.") : '';
  const card = h(`<div class="ask perm budget" data-id="${ev.id}">
    <h4>${ico('brain', 'duotone')} ${t('Cerebro propose un conseil 360')}</h4>
    <p class="bg-purpose">${esc(ev.purpose)}</p>
    <div class="bg-grid">
      <span class="bg-k">${t('Participants')}</span><ul class="bg-list">${(ev.participants || []).map(p => `<li>${esc(p)}</li>`).join('')}</ul>
      ${ev.models?.length ? `<span class="bg-k">${t('Modèles externes')}</span><ul class="bg-list">${ev.models.map(m => `<li><bdi>${esc(m)}</bdi></li>`).join('')}</ul>` : ''}
      <span class="bg-k">${t('Coût estimé')}</span><span class="bg-cost" data-usd="${Number(ev.estimate) || 0}" data-approx>${esc(costText(ev.estimate, oid, true))}</span>
    </div>
    ${ev.shared ? `<span class="bg-k">${t('Texte envoyé hors de Claude')}</span>${copyable(`<pre>${esc(ev.shared)}</pre>`)}` : ''}
    ${ev.external && !ev.keySet ? `<p class="bg-note">${ico('info')}<span>${esc(t("Aucune clé OpenRouter dans cette organisation : le conseil se fera avec les experts de Claude seulement."))}</span></p>` : ''}
    ${why ? `<p class="bg-note">${ico('info')}<span>${esc(why)}</span></p>` : ''}
    <div class="actions">
      <button class="btn warn sm" data-d="allow">${ico('check')} ${t('Accepter')}</button>
      <button class="btn danger sm" data-d="deny">${ico('x')} ${t('Refuser')}</button>
    </div></div>`);
  $$('[data-d]', card).forEach(b => b.onclick = () => send({ type: 'answer', id: ev.id, decision: b.dataset.d }));
  // A device that only follows answers questions, but approves nothing: the buttons give way to a note (the server refuses too).
  if (following()) $('.actions', card).replaceChildren(h(`<span class="ask-desk">${ico('desktop')} ${t("À approuver sur l'ordinateur")}</span>`));
  if (pane && !live && !isPending(pane, ev.id)) closeCard(card, null);
  return card;
}

function questionCard(pane, ev, live) {
  const card = h(`<div class="ask" data-id="${ev.id}"><h4>${ico('chat-circle-dots', 'duotone')} ${ev.questions.length > 1 ? t('Claude vous pose des questions') : t('Claude vous pose une question')}</h4></div>`);
  const picks = ev.questions.map(() => new Set());
  ev.questions.forEach((q, qi) => {
    const block = h(`<div class="q"><div class="q-title">${esc(q.question)}</div><div class="opts"></div></div>`);
    const opts = $('.opts', block);
    q.options.forEach(o => {
      const b = h(`<button class="opt ${q.multiSelect ? 'multi' : ''}" role="${q.multiSelect ? 'checkbox' : 'radio'}" aria-checked="false"><span class="mark">${ico('check', 'bold')}</span><span><b>${esc(o.label)}</b>${o.description ? `<span class="d">${esc(o.description)}</span>` : ''}</span></button>`);
      b.onclick = () => {
        if (!q.multiSelect) { picks[qi].clear(); $$('.opt', opts).forEach(x => { x.classList.remove('sel'); x.setAttribute('aria-checked', 'false'); }); }
        const on = !picks[qi].has(o.label);
        on ? picks[qi].add(o.label) : picks[qi].delete(o.label);
        b.classList.toggle('sel', on); b.setAttribute('aria-checked', on);
      };
      opts.append(b);
    });
    const other = h(`<input class="field-input" placeholder="${t('Autre réponse…')}" aria-label="${t('Autre réponse')}">`);
    other.oninput = () => { if (other.value && !q.multiSelect) { picks[qi].clear(); $$('.opt', opts).forEach(x => x.classList.remove('sel')); } };
    opts.append(other);
    block._other = other;
    card.append(block);
  });
  const actions = h(`<div class="actions"><button class="btn warn sm">${ico('paper-plane-tilt')} ${t('Répondre')}</button><button class="btn ghost sm">${t('Ignorer')}</button></div>`);
  card.append(actions);
  const [ok, skip] = $$('button', actions);
  ok.onclick = () => {
    const answers = {};
    $$('.q', card).forEach((block, qi) => {
      const vals = [...picks[qi]];
      if (block._other.value.trim()) vals.push(block._other.value.trim());
      if (vals.length) answers[ev.questions[qi].question] = vals.join(', ');
    });
    if (!Object.keys(answers).length) return toast(t('Choisissez au moins une réponse.'), 'info', 'hand-pointing');
    send({ type: 'answer', id: ev.id, answers });
  };
  skip.onclick = () => send({ type: 'answer', id: ev.id, decision: 'deny' });
  if (!live && !isPending(pane, ev.id)) closeCard(card, null);
  return card;
}

function closeCard(card, ev) {
  if (card.classList.contains('done') && !ev) return;
  card.classList.add('done');
  $$('button, input', card).forEach(b => { b.disabled = true; });
  $('.actions', card)?.remove();
  $('.verdict', card)?.remove();
  let text = t('Plus en attente'), icon = 'clock';
  if (ev?.answers && Object.keys(ev.answers).length) { text = t('Réponse : {answers}', { answers: Object.values(ev.answers).join(' / ') }); icon = 'chat-circle-text'; }
  else if (ev?.decision === 'deny') { text = t('Refusé'); icon = 'x-circle'; }
  else if (ev?.decision === 'always') { text = t('Autorisé pour la session'); icon = 'checks'; }
  else if (ev?.decision === 'allow') { text = t('Autorisé'); icon = 'check-circle'; }
  else if (ev?.decision === 'once') { text = t('Une fois'); icon = 'check-circle'; }
  else if (ev?.decision === 'session') { text = t('Pour la session'); icon = 'checks'; }
  card.append(h(`<div class="verdict">${ico(icon)}${esc(text)}</div>`));
}

// Small Markdown renderer: code blocks, headings, lists, tables, inline code, bold, italic, links.
function md(src) {
  const blocks = [];
  src = src.replace(/```(\w*)\n?([\s\S]*?)```/g, (_, lang, code) => { blocks.push(copyable(`<pre><code>${esc(code.replace(/\n$/, ''))}</code></pre>`)); return `\u0000${blocks.length - 1}\u0000`; });
  const inline = t => esc(t)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  const out = [];
  let list = null, para = [], table = null;
  const flush = () => {
    if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; }
    if (list) { out.push(`<${list.tag}>${list.items.map(i => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`); list = null; }
    if (table) { out.push(`<table>${table.map((r, i) => `<tr>${r.map((c, j) => i === 0 ? `<th>${inline(c)}</th>` : `<td data-h="${esc((table[0][j] || '').replace(/[*_`]/g, ''))}">${inline(c)}</td>`).join('')}</tr>`).join('')}</table>`); table = null; }
  };
  for (const line of src.split('\n')) {
    const code = line.match(/^\u0000(\d+)\u0000$/);
    if (code) { flush(); out.push(blocks[+code[1]]); continue; }
    const hd = line.match(/^(#{1,6})\s+(.*)/);
    if (hd) { flush(); const n = Math.min(hd[1].length, 3); out.push(`<h${n}>${inline(hd[2])}</h${n}>`); continue; }
    const li = line.match(/^\s*(?:([-*+])|(\d+)[.)])\s+(.*)/);
    if (li) { const tag = li[2] ? 'ol' : 'ul'; if (para.length || table) { const l = list; list = null; flush(); list = l; } if (list && list.tag !== tag) flush(); list ||= { tag, items: [] }; list.items.push(li[3]); continue; }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) continue;
      if (!table) { flush(); table = []; }
      table.push(line.trim().slice(1, -1).split('|').map(c => c.trim())); continue;
    }
    if (!line.trim()) { flush(); continue; }
    if (list || table) flush();
    para.push(line);
  }
  flush();
  return out.join('').replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[+i]);
}

// ---------- Composer ----------

/** The messages that wait for Claude, above the composer. A sent one is already with Claude Code: it reads it at its next step. */
function paintQueue(pane, s) {
  const box = $('.queue', pane);
  if (!box) return;
  const q = s.queue || [];
  const key = JSON.stringify([q.map(x => x.id + (x.sent ? '+' : '')), s.queuePaused || false]);
  if (box.dataset.k === key) return;
  box.dataset.k = key;
  box.hidden = !q.length;
  const allSent = q.length && q.every(x => x.sent);
  box.innerHTML = q.length ? `<div class="queue-head">${ico(s.queuePaused ? 'pause-circle' : 'clock-countdown')}<span>${s.queuePaused ? (s.queuePaused === 'restart' ? t('En pause : le deck a redémarré') : t('En pause : le tour précédent a échoué')) : allSent ? t('Transmis à Claude : il le lira à sa prochaine étape') : many(q.length) ? t('{n} messages en attente', { n: q.length }) : t('{n} message en attente', { n: q.length })}</span>${s.queuePaused ? `<button type="button" class="btn sm" data-a="resume">${ico('play')} ${t('Reprendre')}</button>` : ''}</div>` : '';
  for (const item of q) {
    const row = h(item.sent
      ? `<div class="queue-item sent"><span class="qt"></span><span class="q-sent" data-tip="${t('Claude a reçu ce message : il ne peut plus être retiré')}">${ico('paper-plane-tilt')}</span></div>`
      : `<div class="queue-item"><span class="qt"></span><button type="button" class="ibtn sm" aria-label="${t('Retirer de la file')}" data-tip="${t('Retirer de la file')}">${ico('x')}</button></div>`);
    $('.qt', row).textContent = item.text;
    if (!item.sent) $('button', row).onclick = () => send({ type: 'unqueue', sessionId: s.id, id: item.id });
    box.append(row);
  }
  const resume = $('[data-a=resume]', box);
  if (resume) resume.onclick = () => send({ type: 'queue.resume', sessionId: s.id });
}

/** Claude was stopped: the queued messages come back into the composer of the page that stopped it. */
function onRequeue(sid, texts) {
  if (!texts?.length) return;
  const ta = $(`.pane[data-sid="${sid}"] .composer textarea`);
  if (!ta) return;
  ta.value = [...texts, ta.value.trim()].filter(Boolean).join('\n\n');
  ta.dispatchEvent(new Event('input'));
  ta.focus();
  toast(many(texts.length) ? t('Les {n} messages en attente sont revenus dans la zone de saisie.', { n: texts.length }) : t('Le message en attente est revenu dans la zone de saisie.'), 'info', 'arrow-u-up-left');
}

// ---------- Attached files ----------

// A file is never sent as such: the message names it with @ and its path, and Claude reads it. Same rule for
// every file, whatever its size. The desktop app gives the real path; a browser gives none, so the file is
// first copied to the deck's data folder (server) and the message names the copy.
const atRef = p => /[\s"'`]/.test(p) ? `@"${p.replace(/"/g, '\\"')}"` : `@${p}`;
function insertRefs(ta, paths) {
  if (!paths.length) return;
  const refs = paths.map(atRef).join(' ');
  const a = ta.selectionStart ?? ta.value.length, b = ta.selectionEnd ?? a;
  const before = ta.value.slice(0, a), after = ta.value.slice(b);
  const pre = before && !/\s$/.test(before) ? ' ' : '', post = after && /^\S/.test(after) ? ' ' : ' ';
  ta.value = before + pre + refs + post + after;
  const at = (before + pre + refs + post).length;
  ta.setSelectionRange(at, at);
  ta.dispatchEvent(new Event('input'));
  ta.focus();
}
async function attachFiles(pane, files) {
  const sid = pane?.dataset.sid, ta = pane && $('.composer textarea', pane);
  if (!sid || !ta || !files?.length) return;
  const pill = $('.upload-pill', pane);
  pane._uploads = (pane._uploads || 0) + files.length;
  // html-safe: a count
  const paintPill = () => { pill.hidden = !pane._uploads; pill.innerHTML = `${ico('circle-notch')}<span>${many(pane._uploads) ? t('{n} fichiers en cours de copie', { n: pane._uploads }) : t('{n} fichier en cours de copie', { n: pane._uploads })}</span>`; };
  paintPill();
  const paths = [];
  for (const f of files) {
    try {
      const r = await fetch(`/api/sessions/${sid}/upload?name=${encodeURIComponent(f.name || 'file')}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: f });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.key ? t(data.key, data.vars) : data.error || t('Erreur {status}', { status: r.status }));
      paths.push(data.path);
    } catch (e) { toast(t('« {name} » : {message}', { name: f.name, message: e.message }), 'error'); }
    pane._uploads--; paintPill();
  }
  insertRefs(ta, paths);
}
/** The paths a drop or a paste carries: the desktop app gives them, a browser gives files. */
const droppedFiles = dt => [...(dt?.files || [])].filter(f => f.size > 0 || f.type);

function buildComposer(s) {
  const c = h(`<div class="composer">
    <div class="queue" hidden></div>
    <div class="composer-box">
      <div class="composer-tools"><button type="button" class="attach" aria-label="${t('Joindre des fichiers')}" data-tip="${t('Joindre des fichiers (par leur chemin)')}">${ico('paperclip')}</button></div>
      <div class="ta-wrap"><div class="ta-ghost" aria-hidden="true" hidden></div><textarea rows="1" writingsuggestions="false" placeholder="${t('Écrivez à Claude…')}" aria-label="${t('Message pour Claude')}"></textarea></div>
      <button class="send" aria-label="${t('Envoyer')}" data-tip="${t('Envoyer')}" data-kbd="enter" disabled>${ico('paper-plane-tilt', 'fill')}</button>
      <button class="stop" aria-label="${t('Arrêter')}" data-tip="${t('Arrêter Claude')}" data-kbd="esc" hidden>${ico('stop', 'fill')}</button>
    </div>
    <div class="composer-meta"><button type="button" class="agent-pill" aria-haspopup="dialog" data-tip="${t('Modèle, effort et ultracode de cette session')}"></button><span class="fields-hint" hidden></span><span class="grow"></span><span class="upload-pill" hidden></span><button type="button" class="tasks-pill subs-pill" aria-haspopup="dialog" hidden></button><button type="button" class="subs-pill agents" hidden></button><button type="button" class="usage" aria-label="${t('Consommation de la session')}" data-tip="${t('Coût, tokens et contexte. Ouvre le détail dans les statistiques.')}"></button><span class="pane-acts"></span></div>
  </div>`);
  const ta = $('textarea', c), sendBtn = $('.send', c), stopBtn = $('.stop', c);
  { const mic = micButton(ta, s); if (mic) $('.attach', c).after(mic); }   // voice dictation (local.js)
  $('.agent-pill', c).onclick = e => agentPanel(e.currentTarget, s.id);
  $('.usage', c).onclick = () => { closeGitView(); closeEditor(); closeFolderTerminal(); openStats(s.id); };
  $('.tasks-pill', c).onclick = e => openTasks(e.currentTarget, s.id);
  $('.subs-pill.agents', c).onclick = () => { closeGitView(); closeEditor(); closeFolderTerminal(); openStats(s.id); };
  let menu = null, sel = 0, matches = [], tok = null, dismissed = -1, composing = false;
  const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 200) + 'px'; sendBtn.disabled = !ta.value.trim(); };
  const closeMenu = () => { menu?.remove(); menu = null; };
  // The word under the caret that opens a menu: "/" for the commands and skills of Claude Code, "&" for the prompts of
  // the library, "$" for the variables. At the start of the message or after a space, anywhere in the text, while the
  // caret stays at its end.
  // `head`: nothing before it, the only place where Claude Code runs its own commands.
  const menuToken = () => {
    const pos = ta.selectionStart;
    if (pos !== ta.selectionEnd) return null;
    const m = ta.value.slice(0, pos).match(/(?:^|\s)([/&$])([^\s/&$]*)$/);
    if (!m || /^\S/.test(ta.value.slice(pos))) return null;
    const start = pos - m[2].length - 1;
    return { sign: m[1], start, end: pos, q: m[2], head: !ta.value.slice(0, start).trim() };
  };
  const paintMenu = (label, head, spin) => {
    sel = Math.min(sel, Math.max(matches.length - 1, 0));
    if (!menu) { menu = h('<div class="slash-menu" role="listbox"></div>'); c.prepend(menu); }
    menu.setAttribute('aria-label', label);
    // html-safe: built by the callers with t() and esc()
    menu.innerHTML = `<p class="slash-head">${spin ? ico('circle-notch') : ''}${head}</p>` + matches.map((x, i) => `
      <div role="option" class="slash-opt${i === sel ? ' sel' : ''}" aria-selected="${i === sel}" data-i="${i}">
        <span class="slash-name">${x.prompt ? PROMPT_SIGN : x.isVar ? '$' : '/'}${esc(x.name)}${x.hint ? ` <i>${esc(x.hint)}</i>` : ''}</span>
        ${x.isVar ? `<span class="slash-tag${x.secret ? '' : ' mine'}">${x.secret ? `${ico('lock-simple')} ${t('Secrète')}` : esc(x.tag)}</span>` : x.prompt ? `<span class="slash-tag mine">${esc(promptScopeTag(x.scope))}</span>` : x.builtin ? '' : `<span class="slash-tag">${t('Skill')}</span>`}
        ${x.desc ? `<span class="slash-desc">${esc(x.desc)}</span>` : ''}
      </div>`).join('');
    $$('.slash-opt', menu).forEach(d => d.onmousedown = e => { e.preventDefault(); pick(+d.dataset.i); });
    $('.sel', menu)?.scrollIntoView({ block: 'nearest' });
  };
  const showMenu = () => {
    tok = menuToken();
    if (!tok) dismissed = -1;
    const cur = state.sessions.get(s.id);
    if (!tok || tok.start === dismissed || !cur) return closeMenu();
    const q = tok.q.toLowerCase();
    // "$": the variables of the levels of the session, then those the deck fills itself.
    if (tok.sign === '$') {
      const all = varsOfSession(cur);
      const qq = q.toUpperCase();
      matches = all.filter(v => !qq || v.name.includes(qq)).sort((a, b) => (a.name.startsWith(qq) ? 0 : 1) - (b.name.startsWith(qq) ? 0 : 1)).slice(0, 60);
      if (q && !matches.length) return closeMenu();   // "$5", a price: no empty menu
      return paintMenu(t('Variables'), many(all.length) ? t('{n} variables', { n: all.length }) : t('{n} variable', { n: all.length }), false);
    }
    // "&": the prompts of the space, of the organization and of every organization, by their short name.
    if (tok.sign === PROMPT_SIGN) {
      const all = promptsOf(cur).map(p => ({ name: p.slug, title: p.name, desc: `${p.name} — ${p.text.replace(/\s+/g, ' ').slice(0, 200)}`, prompt: p.text, scope: p.scope }));
      const rank = p => !q ? 0 : p.name.startsWith(q) || p.title.toLowerCase().startsWith(q) ? 0 : p.name.includes(q) || p.title.toLowerCase().includes(q) ? 1 : p.prompt.toLowerCase().includes(q) ? 2 : 3;
      matches = all.map(p => ({ p, r: rank(p) })).filter(v => v.r < 3).sort((a, b) => a.r - b.r).slice(0, 60).map(v => v.p);
      if (q && !matches.length) return closeMenu();   // "R&D", "a&b": a word with "&" in a sentence, no empty menu
      const head = !all.length ? t('La bibliothèque est vide : ajoutez des prompts depuis le bouton de la barre du haut.')
        : many(all.length) ? t('{n} prompts de la bibliothèque', { n: all.length }) : t('{n} prompt de la bibliothèque', { n: all.length });
      return paintMenu(t('Prompts de la bibliothèque'), head, false);
    }
    // "/": the commands and skills of the session, with their descriptions. A session without a list asks the server
    // for one (Claude Code reads it without a turn); until it comes, the names from the last turn show, if any.
    const loading = !cur.commandInfo;
    if (loading) loadCommands(s.id);
    // In the middle of a text, Claude reads a skill by its name; the built-in commands work only at the start.
    const all = (cur.commandInfo || (cur.commands || []).map(name => ({ name, desc: '' }))).filter(x => tok.head || !x.builtin);
    const rank = x => { const n = x.name.toLowerCase(); return n.startsWith(q) ? 0 : n.includes(q) ? 1 : x.desc.toLowerCase().includes(q) ? 2 : 3; };
    matches = all.map(x => ({ x, r: rank(x) })).filter(v => v.r < 3)
      .sort((a, b) => a.r - b.r || (a.x.builtin ? 1 : 0) - (b.x.builtin ? 1 : 0) || a.x.name.localeCompare(b.x.name))
      .slice(0, 60).map(v => v.x);
    if (!tok.head && !matches.length && !loading) return closeMenu();   // a path or a word with "/" in a sentence: no empty menu
    const skills = all.filter(x => !x.builtin).length;
    const head = loading && !all.length ? t('Chargement des commandes et skills…')
      : !cur.commandInfo ? t('Liste du dernier tour, mise à jour en cours…')
      : !matches.length ? t('Aucune commande ni skill pour « {q} »', { q: esc(tok.q) })
      : t('{skills} skills et {commands} commandes chargées', { skills, commands: all.length - skills });
    paintMenu(t('Commandes et skills'), head, loading && !all.length);
  };

  // ---- Prompts with {{fields}}: the first field is selected at insertion, Tab and Shift+Tab go from one to the next.
  const fieldsHint = $('.fields-hint', c);
  const fields = () => [...ta.value.matchAll(PLACEHOLDER)].map(m => [m.index, m.index + m[0].length]);
  const paintFields = () => {
    const n = fields().length;
    fieldsHint.hidden = !n;
    if (n) fieldsHint.innerHTML = `${ico('textbox')}<span>${many(n) ? t('{n} champs à remplir', { n }) : t('{n} champ à remplir', { n })}</span><kbd>Tab</kbd>`;
  };
  /** Puts text in place of [from, to), with the undo of the field kept. A prompt with fields: its first field is selected. */
  const putText = (text, from = ta.selectionStart, to = ta.selectionEnd) => {
    ta.focus();
    ta.setSelectionRange(from, to);
    if (!document.execCommand('insertText', false, text)) { ta.setRangeText(text, from, to, 'end'); ta.dispatchEvent(new Event('input')); }
    const f = fields().find(([a, b]) => a >= from && b <= from + text.length);
    if (f) ta.setSelectionRange(f[0], f[1]);
    grow(); paintFields(); paintGhost();
  };
  /** A prompt of the library, at the caret: a space keeps it apart from a word just before. */
  const insertPrompt = text => {
    const a = ta.selectionStart ?? ta.value.length;
    putText((a && /\S$/.test(ta.value.slice(0, a)) ? ' ' : '') + text);
  };
  const pick = i => {
    const m = matches[i];
    if (!m || !tok) return;
    closeMenu();
    putText(m.isVar ? `$${m.name} ` : m.prompt || `/${m.name} `, tok.start, tok.end);
  };
  ta._insertPrompt = insertPrompt;   // the library of the top bar inserts in the session in focus
  // A prompt called by its short name and not picked from the menu ("&relire-le-ticket" typed in full) becomes its
  // text before the message leaves, in the field, so that its {{fields}} can still be filled.
  const expandCalls = () => {
    const cur = state.sessions.get(s.id);
    if (!cur || !ta.value.includes(PROMPT_SIGN)) return 0;
    const bySlug = new Map(promptsOf(cur).map(p => [p.slug, p]));
    let n = 0;
    const next = ta.value.replace(/(^|\s)&([\p{L}\p{N}_-]+)(?=\s|$)/gu, (m, sp, slug) => { const p = bySlug.get(promptSlug(slug)); if (!p) return m; n++; return sp + p.text; });
    if (n) { ta.focus(); ta.select(); if (!document.execCommand('insertText', false, next)) { ta.value = next; ta.dispatchEvent(new Event('input')); } }
    return n;
  };

  // ---- End of the word being typed. The system's own suggestion is off (writingsuggestions="false"): it took a word
  // as the user went on typing it. The deck's comes from the words of this conversation, of the prompts and of the
  // messages the user sent, shows in grey after the caret, and only the right arrow takes it.
  const ghost = $('.ta-ghost', c);
  let sug = '', tookAt = -1;   // tookAt: where an ending was just taken; none shows there until the user types
  const finePointer = matchMedia('(any-pointer: fine)');
  const paintGhost = () => {
    sug = '';
    const pos = ta.selectionStart, before = ta.value.slice(0, pos), after = ta.value.slice(pos);
    if (pos !== tookAt && !menu && !composing && pos === ta.selectionEnd && document.activeElement === ta && finePointer.matches && /^(\n|$)/.test(after)) {
      const m = before.match(/[\p{L}\p{N}][\p{L}\p{N}_-]{2,}$/u);
      if (m) sug = completeWord(s.id, m[0]);
    }
    if (!sug) { ghost.hidden = true; return; }
    const cs = getComputedStyle(ta);
    for (const k of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) ghost.style[k] = cs[k];
    ghost.style.width = ta.clientWidth + 'px';
    ghost.innerHTML = `<span class="ghost-pre">${esc(before)}</span><span class="ghost-sug">${esc(sug)}</span><kbd>→</kbd>`;
    ghost.hidden = false;
    ghost.scrollTop = ta.scrollTop;
  };
  const takeGhost = () => {
    const rest = sug, at = ta.selectionStart;
    putText(rest, at, at);
    tookAt = ta.selectionStart; sug = ''; ghost.hidden = true;
  };

  let fieldsWarned = 0;
  const submit = () => {
    if (!ta.value.trim()) return;
    if (c.closest('.pane')?._uploads) return toast(t('Attendez la fin de la copie des fichiers.'), 'info', 'hourglass');
    expandCalls();
    const text = ta.value.trim();
    // A prompt with fields still to fill: one warning, a second Enter sends it as it is.
    const n = fields().length;
    if (n && Date.now() - fieldsWarned > 5000) {
      fieldsWarned = Date.now();
      const f = fields()[0]; ta.setSelectionRange(f[0], f[1]); paintGhost();
      return toast(many(n) ? t('Il reste {n} champs {{…}} à remplir. Envoyez de nouveau pour les laisser tels quels.', { n }) : t('Il reste 1 champ {{…}} à remplir. Envoyez de nouveau pour le laisser tel quel.'), 'info', 'textbox');
    }
    fieldsWarned = 0;
    const cur = state.sessions.get(s.id) || s, env = envOf(org(cur.orgId), cur);
    if (env?.confirm && !c._envOk) {   // a sensitive environment (Prod): the user says yes to each message
      confirmBox({ title: t('Envoyer dans « {env} » ?', { env: env.name }), text: text.length > 160 ? text.slice(0, 160) + '…' : text, ok: t('Envoyer'), icon: 'traffic-signal' })
        .then(ok => { if (ok) { c._envOk = true; submit(); c._envOk = false; } else ta.focus(); });
      return;
    }
    // While Claude works, the server puts the message in the session's queue. $NAME becomes its value; a secret stays
    // $NAME: Claude reads it from its environment, never from the conversation.
    send({ type: 'send', sessionId: s.id, text: fillVars(text, cur) });
    learnWords(text);
    sendBtn.classList.remove('burst'); void sendBtn.offsetWidth; sendBtn.classList.add('burst');
    ta.value = ''; grow(); closeMenu(); paintFields(); paintGhost();
  };
  ta.oninput = () => { tookAt = -1; grow(); sel = 0; showMenu(); paintFields(); paintGhost(); };
  ta.addEventListener('compositionstart', () => { composing = true; paintGhost(); });
  ta.addEventListener('compositionend', () => { composing = false; });
  // The caret moves without input: the "/" menu and the grey ending follow it.
  ta.addEventListener('keyup', e => { if (/^(Arrow|Home|End|Page)/.test(e.key)) { showMenu(); paintGhost(); } });
  ta.addEventListener('click', () => { showMenu(); paintGhost(); });
  ta.addEventListener('focus', paintGhost);
  ta.addEventListener('scroll', () => { ghost.scrollTop = ta.scrollTop; });
  ta.onkeydown = e => {
    if (menu) {
      if (e.key === 'ArrowDown' && matches.length) { e.preventDefault(); sel = (sel + 1) % matches.length; showMenu(); return; }
      if (e.key === 'ArrowUp' && matches.length) { e.preventDefault(); sel = (sel - 1 + matches.length) % matches.length; showMenu(); return; }
      if ((e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) && matches.length) { e.preventDefault(); pick(sel); return; }
      if (e.key === 'Escape') { dismissed = tok?.start ?? -1; closeMenu(); return; }
    }
    if (e.key === 'ArrowRight' && sug && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) { e.preventDefault(); takeGhost(); return; }
    if (e.key === 'Tab' && !e.altKey && !e.metaKey && !e.ctrlKey) {
      const list = fields();
      if (list.length) {
        e.preventDefault();
        const a = ta.selectionStart, b = ta.selectionEnd;
        const f = e.shiftKey ? list.findLast(([x]) => x < a) || list.at(-1) : list.find(([x]) => x >= b) || list[0];
        ta.setSelectionRange(f[0], f[1]); paintGhost();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && innerWidth > 760) { e.preventDefault(); submit(); }
    if (e.key === 'Escape') { const cur = state.sessions.get(s.id); if (cur?.status === 'running' || cur?.status === 'waiting') send({ type: 'stop', sessionId: s.id }); }
  };
  ta.onblur = () => setTimeout(() => { closeMenu(); if (document.activeElement !== ta) ghost.hidden = true; }, 100);
  sendBtn.onclick = submit;
  stopBtn.onclick = () => send({ type: 'stop', sessionId: s.id });
  // Files: the clip button, a paste of files, a drop on the pane (see buildPane).
  $('.attach', c).onclick = async () => {
    const pane = c.closest('.pane');
    if (window.__MARCEL_PICK_FILES__) {   // desktop app: the system chooser gives real paths
      try { insertRefs(ta, (await window.__MARCEL_PICK_FILES__()) || []); } catch (e) { toast(String(e?.message || e), 'error'); }
      return;
    }
    const input = h('<input type="file" multiple hidden>');
    input.onchange = () => { attachFiles(pane, [...input.files]); input.remove(); };
    document.body.append(input); input.click();
    setTimeout(() => input.remove(), 60e3);
  };
  ta.addEventListener('paste', e => {
    const files = droppedFiles(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    attachFiles(c.closest('.pane'), files);
  });
  return c;
}

// ---------- End of the word being typed ----------

// The words the user sent, with how often, on this device: they weigh more than those of the conversation.
const WORDS_KEY = 'deck.words', WORD = /[\p{L}\p{N}][\p{L}\p{N}_-]{3,40}/gu;
const typedWords = () => { try { return JSON.parse(localStorage.getItem(WORDS_KEY) || '{}'); } catch { return {}; } };
function learnWords(text) {
  const all = typedWords();
  for (const w of String(text).match(WORD) || []) all[w] = (all[w] || 0) + 1;
  const keep = Object.entries(all).sort((a, b) => b[1] - a[1]).slice(0, 3000);
  try { localStorage.setItem(WORDS_KEY, JSON.stringify(Object.fromEntries(keep))); } catch { /* storage full or blocked: the words of the conversation stay */ }
  vocab.key = '';
}
/** The words a session knows: lower case -> { w, n }. Read again when its conversation or the library grows. */
const vocab = { key: '', words: new Map() };
function wordsOf(sid) {
  const log = state.logs.get(sid) || [], s = state.sessions.get(sid);
  const lib = s ? promptsOf(s) : [];
  const key = `${sid}:${log.length}:${lib.length}`;
  if (vocab.key === key) return vocab.words;
  const words = new Map();
  const add = (text, weight) => { for (const w of String(text || '').match(WORD) || []) { const k = w.toLowerCase(), e = words.get(k); if (e) e.n += weight; else words.set(k, { w, n: weight }); } };
  for (const ev of log.slice(-400)) if (ev.kind === 'user' || ev.kind === 'assistant') add(ev.text, 1);
  for (const p of lib) add(p.name + ' ' + p.text, 1);
  for (const [w, n] of Object.entries(typedWords())) add(w, n * 2);
  vocab.key = key; vocab.words = words;
  return words;
}
/** The end of the word that starts with `prefix`, or ''. The most used word wins; at least two letters must be left to type. */
function completeWord(sid, prefix) {
  const k = prefix.toLowerCase();
  let best = null;
  for (const [key, e] of wordsOf(sid)) {
    if (key.length < k.length + 2 || !key.startsWith(k)) continue;
    if (!best || e.n > best.n || (e.n === best.n && key.length < best.w.length)) best = e;
  }
  if (!best) return '';
  const rest = best.w.slice(prefix.length);
  return prefix.length > 1 && prefix === prefix.toUpperCase() && prefix !== prefix.toLowerCase() ? rest.toUpperCase() : rest;
}

/** Asks the server for the "/" menu of a session, once per page: the list arrives with the sessions. */
const commandAsks = new Set();
function loadCommands(id) {
  if (commandAsks.has(id)) return;
  commandAsks.add(id);
  api('POST', `/api/sessions/${id}/commands`).catch(e => { commandAsks.delete(id); toast(t('Impossible de lire les commandes et skills : {error}', { error: e.message }), 'error'); });
}

// ---------- New session ----------

/** A folder of a session: `preset.cwd` preselects one. The folder is chosen inside the folder of the active space. */
/** The variables a session can use: those of its levels, then those the deck fills itself. For the "$" menu. */
function varsOfSession(s) {
  const own = varsFrom(sessionChain(s)), names = LEVEL_NAMES();
  const builtin = builtinValues(s);
  return [...[...own].map(([name, v]) => ({ name, isVar: true, secret: !!v.secret, tag: names[v.lvl] || '', desc: v.secret ? '' : String(v.value || '').slice(0, 200) })),
    ...BUILTIN_VARS().filter(([n]) => !own.has(n)).map(([name, label]) => ({ name, isVar: true, tag: t('Intégrée'), desc: `${label}${builtin[name] ? ' — ' + builtin[name] : ''}` }))].filter(v => v.name);
}
/** The values of the variables the deck fills itself, now. */
function builtinValues(s) {
  const o = org(s.orgId), now = new Date(), pad = n => String(n).padStart(2, '0');
  return { DATE: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`, HEURE: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
    SESSION: s.title || '', ESPACE: (o && (spaceOf(o, s.spaceId || '')?.name || orgUi(o.id)?.boards?.find(b => b.id === (s.spaceId || ''))?.name)) || '',
    ORGANISATION: o?.name || '', DOSSIER: s.cwd || '', BRANCHE: s.git?.branch || '', ENVIRONNEMENT: envOf(o, s)?.name || '' };
}
/** $NAME in a message becomes its value. Secrets and unknown names stay as they are ($PATH in a command, a price…). */
function fillVars(text, s) {
  if (!text.includes('$')) return text;
  const vars = varsFrom(sessionChain(s)), builtin = builtinValues(s);
  return text.replace(/\$([A-Z][A-Z0-9_]{0,39})(?![A-Za-z0-9_])/g, (m, name) => {
    const v = vars.get(name);
    if (v) return v.secret || v.value === undefined ? m : v.value;
    return name in builtin && builtin[name] ? builtin[name] : m;
  });
}

/** The environment of a session (Dev, Prod…), among those of its organization. '' = none. */
function envField(o, value, onChange) {
  const f = h(`<div class="field"><span class="field-label">${t('Environnement')}</span><div></div></div>`);
  f.lastElementChild.replaceWith(dropdown({ value, label: t('Environnement'), className: 'full', onChange,
    options: [{ value: '', label: t('Aucun'), icon: 'ph ph-circle-dashed' }, ...o.envs.map(e => ({ value: e.id, label: e.name, iconHtml: `<span class="env-dot" data-color="${esc(e.color)}" aria-hidden="true"></span>` }))] }));
  return f;
}

async function newSessionDialog(preset, paneIdx) {
  if (following()) return toast(t("Cet appareil suit seulement les sessions. Donnez-lui l'accès complet sur l'ordinateur : Réglages, Appareils."), 'error');   // the shortcut and the palette lead here too
  const o = activeOrg(), b = board();
  const base = spaceBase(o, b.id);
  const last = JSON.parse(localStorage.getItem('deck.last.' + o.id) || '{}');
  const under = p => p && (p === base || p.startsWith(base.replace(/[\\/]+$/, '') + pathSep()));
  // The folder starts on its parent, the folder of the space. Only an explicit preset ("new session in this folder") moves it:
  // a remembered folder would go stale as soon as the folder of the space or of the organization changes.
  // The folder browser stays closed: the folder of the space is the usual choice, "Browse" changes it.
  let dir = under(preset?.cwd) ? preset.cwd : '';
  const { el, close } = dialog(`
    <header><h2>${miniTile(o)} ${t('Nouvelle session')}</h2><p>${t('Un agent Claude Code dans l\'espace « {space} » de {name}.', { space: esc(b.name), name: esc(o.name) })}</p></header>
    <div class="body">
      <div class="field"><span class="field-label">${t('Dossier')}</span><div data-slot="folder"></div></div>
      <div class="field"><span class="field-label">${t('Titre')}</span><input class="field-input" id="ns-title" placeholder="${t('Par exemple : corriger la connexion')}"><span class="help">${t('Claude lit le titre : mettez-y la tâche, le ticket ou le client.')}</span></div>
      <div data-slot="worktree"></div>
      <div data-slot="env"></div>
      <div class="row2">
        <div class="field"><span class="field-label">${t('Permissions')}</span><div data-slot="mode"></div></div>
        <div class="field"><span class="field-label">${t('Modèle')}</span><div data-slot="model"></div></div>
      </div>
      <div class="field"><span class="field-label">${t('Effort')}</span><div data-slot="effort"></div></div>
      <div class="field" data-slot="ultra"></div>
      <div class="field"><span class="field-label">${t('Contexte de la session (facultatif)')}</span><textarea class="field-input context-input" id="ns-context" rows="3" placeholder="${t('Ce que Claude doit savoir pendant toute cette session')}"></textarea></div>
      <div class="field" id="ns-resume-f" hidden><span class="field-label">${t('Reprendre une conversation')}</span><div id="ns-resume"></div></div>
    </div>
    <footer><button class="btn ghost" data-a="cancel">${t('Annuler')}</button><button class="btn accent" data-a="create">${ico('rocket-launch')} ${t('Lancer la session')}</button></footer>`, { html: true });
  const title = $('#ns-title', el);
  let resumeId = null;
  const loadResume = async () => {
    resumeId = null;
    // The field shows only when Claude Code has conversations for this folder (from any tool): nothing to read otherwise.
    const box = $('#ns-resume', el), field = $('#ns-resume-f', el), asked = dir;
    field.hidden = true; box.innerHTML = '';
    const list = await api('GET', `/api/orgs/${o.id}/claude-sessions?path=${encodeURIComponent(dir || base)}`).catch(() => []);
    if (asked !== dir || !list.length) return;
    field.hidden = false;
    box.className = 'resume-list';
    box.setAttribute('role', 'radiogroup');
    box.setAttribute('aria-label', t('Session à reprendre'));
    // The first choice is "nothing to resume": one tap undoes a wrong pick, no need to cancel the dialog.
    let autoTitle = '';
    const choose = (b, x) => {
      $$('.opt', box).forEach(i => { i.classList.remove('sel'); i.setAttribute('aria-checked', 'false'); });
      b.classList.add('sel'); b.setAttribute('aria-checked', 'true');
      resumeId = x ? x.sessionId : null;
      if (x && (!title.value || title.value === autoTitle)) title.value = autoTitle = x.title.slice(0, 80);
      if (!x && autoTitle && title.value === autoTitle) { title.value = ''; autoTitle = ''; }
    };
    const none = h(`<button type="button" class="opt pick sel" role="radio" aria-checked="true"><span class="mark">${ico('check', 'bold')}</span><span style="min-width:0;flex:1"><b>${t('Nouvelle conversation')}</b><span class="d">${t('Ne rien reprendre')}</span></span></button>`);
    none.onclick = () => choose(none, null);
    box.append(none);
    for (const x of list) {
      const b = h(`<button type="button" class="opt pick" role="radio" aria-checked="false" ${x.imported ? 'disabled' : ''}><span class="mark">${ico('check', 'bold')}</span><span style="min-width:0;flex:1"><b style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(x.title)}</b><span class="d">${x.imported ? t('Déjà dans le deck') : new Date(x.lastModified).toLocaleString(locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}${x.gitBranch ? `  /  ${esc(x.gitBranch)}` : ''}</span></span></button>`);
      // A second tap on the chosen session also goes back to "nothing to resume".
      b.onclick = () => resumeId === x.sessionId ? choose(none, null) : choose(b, x);
      box.append(b);
    }
  };
  const wt = worktreeChoice({ o, sp: spaceOf(o, b.id) || { id: b.id }, ctx: () => ({ dir, title: title.value }) });
  $('[data-slot=worktree]', el).replaceWith(wt);
  wt.refresh();
  title.addEventListener('input', wt.refresh);
  $('[data-slot=folder]', el).replaceWith(dirPicker({ orgId: o.id, root: base, value: dir, noneLabel: t("Dossier de l'espace"), onChange: v => { dir = v; loadResume(); wt.refresh(); } }));
  // Permissions, model and effort: those of the space, the organization or the application (levels.js). The session keeps
  // its own permission mode; an empty model or effort follows the levels above, also when they change later.
  // An environment of the organization (Dev, Prod…) sits between the space and the session: it changes what is inherited.
  let envId = o.envs?.some(e => e.id === last.envId) ? last.envId : '';
  const aboveNow = () => chainOf({ env: o.envs?.find(e => e.id === envId) || null, space: spaceOf(o, b.id), org: o });
  const modeDd = dropdown({ value: valueOf(aboveNow(), 'permissionMode') || 'default', options: MODES, label: t('Permissions'), className: 'full' });
  $('[data-slot=mode]', el).replaceWith(modeDd);
  const agent = { model: '', effort: '' };
  const slots = { model: $('[data-slot=model]', el), effort: $('[data-slot=effort]', el) };
  const paintAgent = () => {
    const [mf, ef] = $$('.field', claudeFields({ draft: agent, above: aboveNow(), orgId: o.id, keys: ['model', 'effort'] }));
    for (const [k, f] of [['model', mf], ['effort', ef]]) { const n = f.lastElementChild; slots[k].replaceWith(n); slots[k] = n; }
  };
  paintAgent();
  if (o.envs?.length) $('[data-slot=env]', el).replaceWith(envField(o, envId, v => { envId = v; modeDd.setValue(valueOf(aboveNow(), 'permissionMode') || 'default'); paintAgent(); }));
  else $('[data-slot=env]', el).remove();
  let ultracode = !!last.ultracode;
  $('[data-slot=ultra]', el).append(toggle({ checked: ultracode, label: t('Ultracode'), sub: ULTRACODE_SUB, onChange: v => ultracode = v }));
  loadResume();
  setTimeout(() => title.focus(), 60);
  $('[data-a=cancel]', el).onclick = close;
  const create = async () => {
    try {
      const s = await api('POST', '/api/sessions', { orgId: o.id, spaceId: b.id, dir: dir || '', title: title.value, context: $('#ns-context', el).value, permissionMode: modeDd.getValue(), model: agent.model || '', effort: agent.effort || '', ultracode, resumeId, envId, worktree: resumeId ? null : wt.value() });
      localStorage.setItem('deck.last.' + o.id, JSON.stringify({ ultracode, envId }));
      close();
      state.sessions.set(s.id, s);
      if (!$('.grid')) renderStage(true);
      const bb = board();
      const idx = paneIdx ?? (bb.panes.indexOf(null) >= 0 ? bb.panes.indexOf(null) : orgUi().focus);
      placeSession(s.id, idx);
    } catch (e) { toast(e.message, 'error'); }
  };
  $('[data-a=create]', el).onclick = create;
  el.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.id === 'ns-title') create(); });
}

/**
 * Chooses a folder inside `root`: the browser never goes above it, and goes down into any subfolder.
 * value: an absolute path, or '' for "no folder of its own" (the parent's folder, `noneLabel`).
 * The browser can also make a new folder. onChange(value) gets the absolute path, or ''.
 */
function dirPicker({ orgId, root, value = '', noneLabel, open = false, onChange }) {
  const wrap = h(`<div class="dir-picker"><div class="folder-field"><div class="path">${ico('folder-simple', 'fill')}<span></span></div>
    ${noneLabel ? `<button class="ibtn sm" type="button" data-a="none" aria-label="${esc(noneLabel)}" data-tip="${esc(t('Aucun dossier : {label}', { label: noneLabel }))}">${ico('x')}</button>` : ''}
    <button class="btn" type="button" data-a="browse">${ico('folder-open')} <span>${t('Parcourir')}</span></button></div><div class="browser-slot"></div></div>`);
  const rel = p => { const r = p.slice(root.replace(/[\\/]+$/, '').length).replace(/^[\\/]+/, ''); return r; };
  const paint = () => {
    const span = $('.path span', wrap);
    span.innerHTML = value && value !== root
      ? `<bdi dir="ltr">${esc(rel(value))}</bdi>`
      : `<em>${esc(noneLabel || '')}</em> <bdi dir="ltr" class="dim">${esc(shortPath(root))}</bdi>`;
    const n = $('[data-a=none]', wrap); if (n) n.hidden = !value || value === root;
  };
  const set = v => { value = v === root ? '' : v; paint(); onChange?.(value); };
  paint();
  const slot = $('.browser-slot', wrap);
  const none = $('[data-a=none]', wrap); if (none) none.onclick = () => set('');
  const browse = () => {
    if (slot.firstChild) { slot.innerHTML = ''; return; }
    const br = h(`<div class="browser"><div class="browser-head"><button class="ibtn sm" type="button" data-a="up" aria-label="${t('Dossier parent')}" data-tip="${t('Dossier parent')}">${ico('arrow-up')}</button><span></span></div><div class="browser-list"></div>
      <div class="browser-foot"><button class="btn ghost sm" type="button" data-a="mk">${ico('folder-plus')} <span>${t('Nouveau dossier')}</span></button><span class="grow"></span><button class="btn ghost sm" type="button" data-a="no">${t('Annuler')}</button><button class="btn accent sm" type="button" data-a="ok">${ico('check')} ${t('Choisir ce dossier')}</button></div></div>`);
    slot.append(br);
    let cur = value || root, parent = null;
    const go = async p => {
      try {
        const d = await api('GET', `/api/fs/dirs?root=${encodeURIComponent(root)}&path=${encodeURIComponent(p)}`);
        cur = d.path; parent = d.parent;
        $('[data-a=up]', br).disabled = !parent;
        $('.browser-head span', br).innerHTML = `<bdi dir="ltr">${cur === root ? esc(shortPath(root)) : `<span class="dim">${esc(shortPath(root))}</span>${esc(pathSep() + rel(cur))}`}</bdi>`;
        const list = $('.browser-list', br);
        list.innerHTML = d.dirs.length ? '' : `<p class="help" style="padding:8px;margin:0">${t('Aucun sous-dossier.')}</p>`;
        for (const name of d.dirs) {
          const full = cur.replace(/[\\/]$/, '') + (d.sep || '/') + name;
          const row = h(`<div class="browser-row"><button type="button" class="enter">${ico('folder-simple', 'fill')}<span>${esc(name)}</span>${ico('caret-right')}</button><button type="button" class="ibtn sm pick" aria-label="${esc(t('Choisir {name}', { name }))}" data-tip="${t('Choisir ce dossier')}">${ico('check')}</button></div>`);
          $('.enter', row).onclick = () => go(full);
          $('.pick', row).onclick = () => { set(full); slot.innerHTML = ''; };
          list.append(row);
        }
      } catch (e) { toast(e.message, 'error'); }
    };
    $('[data-a=up]', br).onclick = () => parent && go(parent);
    $('[data-a=no]', br).onclick = () => { slot.innerHTML = ''; };
    $('[data-a=ok]', br).onclick = () => { set(cur); slot.innerHTML = ''; };
    $('[data-a=mk]', br).onclick = () => {
      const foot = $('.browser-foot', br);
      if ($('.mk-row', br)) return $('.mk-row input', br).focus();
      const row = h(`<div class="mk-row"><input class="field-input" placeholder="${t('Nom du nouveau dossier')}" aria-label="${t('Nom du nouveau dossier')}"><button class="btn sm accent" type="button">${ico('folder-plus')} ${t('Créer')}</button></div>`);
      foot.before(row);
      const input = $('input', row);
      const make = async () => {
        const name = input.value.trim();
        if (!name) return input.focus();
        try { const r = await api('POST', `/api/orgs/${orgId}/dirs`, { parent: cur, name }); row.remove(); await go(r.path); }
        catch (e) { toast(e.message, 'error'); }
      };
      $('button', row).onclick = make;
      input.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); make(); } if (e.key === 'Escape') { e.stopPropagation(); row.remove(); } };
      input.focus();
    };
    go(cur).then(() => br.scrollIntoView({ block: 'nearest', behavior: motionOn() ? 'smooth' : 'auto' }));
  };
  $('[data-a=browse]', wrap).onclick = browse;
  if (open) setTimeout(browse, 0);
  wrap.setRoot = r => { root = r; if (value && !value.startsWith(r)) value = ''; slot.innerHTML = ''; paint(); };
  return wrap;
}

// ---------- Space and session settings ----------

/** Settings of a space: name, folder (inside the organization folder) and context for all its sessions. */
function spaceDialog(b) {
  const o = activeOrg();
  const sp = spaceOf(o, b.id) || {};
  let dir = sp.dir ? joinPath(o.root, sp.dir) : '', browser = sp.browser || '';
  const { el, close } = dialog(`
    <header><h2>${ico('squares-four', 'duotone')} <span class="dn"></span></h2><p>${t("Le dossier et le contexte de l'espace valent pour toutes ses sessions.")}</p></header>
    <div class="body">
      <div class="field"><span class="field-label">${t('Nom')}</span><input class="field-input" id="sp-name" value="${esc(b.name)}"></div>
      <div class="field"><span class="field-label">${t("Dossier de l'espace")}</span><div data-slot="folder"></div><span class="help">${t("Les nouvelles sessions de l'espace choisissent leur dossier à l'intérieur. Sans dossier, l'espace utilise celui de l'organisation.")}</span></div>
      <div class="field"><span class="field-label">${t('Navigateur')}</span><div data-slot="browser"></div><span class="help">${t("Les liens de cet espace s'ouvrent dans ce navigateur, et Claude s'en sert s'il est de la famille Chromium.")}</span></div>
      <div class="field"><span class="field-label">${t("Contexte de l'espace")}</span><textarea class="field-input context-input" id="sp-context" rows="7" placeholder="${t("Par exemple : le client, les règles du projet, les noms à connaître…")}">${esc(sp.context || '')}</textarea><span class="help">${t("Claude le lit au début de chaque message, dans toutes les sessions de l'espace. Il s'ajoute au contexte de l'organisation.")}</span></div>
      <div data-slot="worktree"></div>
      <div class="field"><span class="field-label">${t('Prompts')}</span><div data-slot="prompts"></div></div>
      <h3 class="pl-sub">${ico('sparkle')}<span>${t('Claude')}</span></h3>
      <div data-slot="claude"></div>
      <div data-slot="sources"></div>
    </div>
    <footer><button class="btn ghost" data-a="cancel">${t('Annuler')}</button><button class="btn accent" data-a="save">${ico('floppy-disk')} ${t('Enregistrer')}</button></footer>`, { html: true, className: 'mid' });
  $('.dn', el).textContent = t('Réglages de « {name} »', { name: b.name });
  // The sources belong to a space that the server knows: one that was never saved has none yet.
  if (spaceOf(o, b.id)) $('[data-slot=sources]', el).replaceWith(sourcesPane(o, b.id)); else $('[data-slot=sources]', el).remove();
  // What the space sets for Claude, over the organization and the application.
  const lv = { privacy: sp.privacy, model: sp.model, effort: sp.effort, permissionMode: sp.permissionMode, claudeLang: sp.claudeLang, answer: sp.answer, lightView: sp.lightView, tools: structuredClone(sp.tools || {}), vars: varsDraft(sp.vars) };
  const above = chainOf({ org: o });
  const claude = h('<div class="lv-block"></div>');
  claude.append(claudeFields({ draft: lv, above, orgId: o.id }), privacyField({ draft: lv, above, pick: pickFrom }), viewField({ draft: lv, above }), toolsDisclosure({ orgId: o.id, spaceId: b.id, own: lv.tools, above }), varsDisclosure({ list: lv.vars, above }));
  $('[data-slot=claude]', el).replaceWith(claude);
  $('[data-slot=folder]', el).replaceWith(dirPicker({ orgId: o.id, root: o.root, value: dir, noneLabel: t("Dossier de l'organisation"), onChange: v => { dir = v; } }));
  const wtree = { ...sp.worktree }, prompts = (sp.prompts || []).map(p => ({ ...p }));
  $('[data-slot=worktree]', el).replaceWith(worktreeFields(wtree, worktreeOf(o), { follow: true }));
  $('[data-slot=prompts]', el).replaceWith(promptsEditor(prompts, { help: t("Ils s'ajoutent à ceux de l'organisation dans le menu « {sign} » des sessions de cet espace.", { sign: PROMPT_SIGN }) }));
  // '' = the browser of the organization.
  const browserOptions = () => [{ value: '', label: t("Celui de l'organisation ({name})", { name: browserName(o, '') }) }, ...browsers.map(x => ({ value: x.id, label: x.name })),
    ...(browser && !browsers.some(x => x.id === browser) ? [{ value: browser, label: t('{name} (introuvable sur cette machine)', { name: browser }) }] : [])];
  const brDd = dropdown({ value: browser, options: browserOptions(), label: t('Navigateur'), className: 'full', onChange: v => { browser = v; } });
  $('[data-slot=browser]', el).replaceWith(brDd);
  loadBrowsers().then(() => brDd.setOptions(browserOptions()));
  $('[data-a=cancel]', el).onclick = close;
  $('[data-a=save]', el).onclick = async () => {
    const name = $('#sp-name', el).value.trim() || b.name;
    try {
      const r = await api('PUT', `/api/orgs/${o.id}/spaces/${b.id}`, { name, dir, browser, context: $('#sp-context', el).value, worktree: wtree, prompts, ...levelPatch(lv) });
      upsertOrg(r); refreshPrivacy();
      b.name = name; saveUi();
      close(); renderTop(); renderRail();
      toast(t('{name} est enregistré.', { name }), 'info', 'check-circle');
    } catch (e) { toast(e.message, 'error'); }
  };
  setTimeout(() => $('#sp-name', el).focus(), 60);
}

/** Settings of a session: title and context. Its folder is fixed: Claude Code's history is tied to it. */
function sessionDialog(s0) {
  const s = state.sessions.get(s0.id) || s0;
  const { el, close } = dialog(`
    <header><h2>${ico('sliders-horizontal', 'duotone')} ${t('Réglages de la session')}</h2></header>
    <div class="body">
      <div class="field"><span class="field-label">${t('Titre')}</span><input class="field-input" id="ss-title" value="${esc(s.title)}"></div>
      <div class="field"><span class="field-label">${t('Dossier')}</span><div class="folder-field"><div class="path">${ico('folder-simple', 'fill')}<span><bdi dir="ltr">${esc(shortPath(s.cwd))}</bdi></span></div></div><span class="help">${t('Le dossier d\'une session ne change pas : son historique Claude Code y est lié.')}</span></div>
      ${s.worktree ? `<div class="field"><span class="field-label">${t('Worktree')}</span><span class="help">${t('Branche {to}, depuis {from}', { to: `<b>${esc(s.worktree.branch)}</b>`, from: `<b>${esc(s.worktree.base)}</b>` })}</span></div>` : ''}
      <div class="field"><span class="field-label">${t('Contexte de la session')}</span><textarea class="field-input context-input" id="ss-context" rows="7" placeholder="${t('Ce que Claude doit savoir pendant toute cette session')}">${esc(s.context || '')}</textarea><span class="help">${t("Claude le lit au début de chaque message de cette session, en plus des contextes de l'organisation et de l'espace.")}</span></div>
      <h3 class="pl-sub">${ico('sparkle')}<span>${t('Claude')}</span></h3>
      <div data-slot="claude"></div>
    </div>
    <footer><button class="btn ghost" data-a="cancel">${t('Annuler')}</button><button class="btn accent" data-a="save">${ico('floppy-disk')} ${t('Enregistrer')}</button></footer>`, { html: true, className: 'mid' });
  // Language, answer style, view and tools of the session, over its space, its organization and the application.
  const lv = { ...(ownPrivacy(s.id) !== undefined ? { privacy: ownPrivacy(s.id) } : {}), claudeLang: s.claudeLang, answer: s.answer, lightView: s.lightView, tools: structuredClone(s.tools || {}), vars: varsDraft(s.vars) };
  let envId = s.envId || '';
  const so = org(s.orgId);
  // The inherited values follow the chosen environment: the block is painted again when it changes.
  const paint = () => {
    const above = sessionChain({ ...s, envId }).slice(1);
    const claude = h('<div class="lv-block" data-slot="claude"></div>');
    if (so?.envs?.length) claude.append(envField(so, envId, v => { envId = v; paint(); }));
    claude.append(claudeFields({ draft: lv, above, orgId: s.orgId, keys: ['claudeLang', 'answer'] }), privacyField({ draft: lv, above, pick: pickFrom }), viewField({ draft: lv, above }), toolsDisclosure({ orgId: s.orgId, spaceId: s.spaceId || '', own: lv.tools, above }), varsDisclosure({ list: lv.vars, above }));
    $('[data-slot=claude]', el).replaceWith(claude);
  };
  paint();
  $('[data-a=cancel]', el).onclick = close;
  $('[data-a=save]', el).onclick = async () => {
    try {
      await api('PATCH', `/api/sessions/${s.id}`, { title: $('#ss-title', el).value.trim() || s.title, context: $('#ss-context', el).value, ...levelPatch(lv), ...(so?.envs?.length ? { envId } : {}) });
      refreshPrivacy(); close();
      toast(t('Session enregistrée.'), 'info', 'check-circle');
    } catch (e) { toast(e.message, 'error'); }
  };
  setTimeout(() => $('#ss-context', el).focus(), 60);
}

// ---------- Organization settings ----------

function folderField(initial, onPick) {
  const wrap = h(`<div><div class="folder-field"><div class="path">${ico('folder-simple', 'fill')}<span></span></div><button class="btn" type="button">${ico('folder-open')} ${t('Parcourir')}</button></div><div class="browser-slot"></div></div>`);
  let value = initial;
  const paint = ok => { $('.path span', wrap).innerHTML = `<bdi dir="ltr">${esc(shortPath(value))}</bdi>`; $('.path', wrap).classList.toggle('bad', ok === false); };
  paint();
  const slot = $('.browser-slot', wrap);
  $('.folder-field .btn', wrap).onclick = () => {
    // Desktop app: the system's own folder chooser (desktop.js).
    if (window.__MARCEL_PICK_FOLDER__) { window.__MARCEL_PICK_FOLDER__(value).then(dir => { if (dir) { value = dir; paint(true); onPick(dir); } }).catch(e => toast(String(e?.message || e), 'error')); return; }
    if (slot.firstChild) { slot.innerHTML = ''; return; }
    const br = h(`<div class="browser"><div class="browser-head"><button class="ibtn sm" type="button" aria-label="${t('Dossier parent')}" data-tip="${t('Dossier parent')}">${ico('arrow-up')}</button><span></span></div><div class="browser-list"></div><div class="browser-foot"><button class="btn ghost sm" type="button" data-a="no">${t('Annuler')}</button><button class="btn accent sm" type="button" data-a="ok">${ico('check')} ${t('Choisir ce dossier')}</button></div></div>`);
    slot.append(br);
    let cur = value, parent = null;
    const go = async p => {
      try {
        const d = await api('GET', '/api/fs/dirs?path=' + encodeURIComponent(p));
        cur = d.path; parent = d.parent;
        $('.browser-head span', br).innerHTML = `<bdi dir="ltr">${esc(shortPath(cur))}</bdi>`;
        const list = $('.browser-list', br);
        list.innerHTML = d.dirs.length ? '' : `<p class="help" style="padding:8px;margin:0">${t('Aucun sous-dossier.')}</p>`;
        for (const name of d.dirs) { const b = h(`<button type="button">${ico('folder-simple', 'fill')}<span>${esc(name)}</span></button>`); b.onclick = () => go(cur.replace(/[\\/]$/, '') + (d.sep || '/') + name); list.append(b); }
      } catch (e) { toast(e.message, 'error'); }
    };
    $('.browser-head .ibtn', br).onclick = () => parent && go(parent);
    $('[data-a=no]', br).onclick = () => { slot.innerHTML = ''; };
    $('[data-a=ok]', br).onclick = () => { value = cur; paint(true); onPick(cur); slot.innerHTML = ''; };
    go(value || state.info.home).then(() => br.scrollIntoView({ block: 'nearest', behavior: motionOn() ? 'smooth' : 'auto' }));
  };
  wrap.paint = paint;
  return wrap;
}

function secretField({ label, placeholder, isSet, onInput, onClear }) {
  const f = h(`<div class="field"><span class="field-label">${esc(label)}</span>
    <div class="secret"><input class="field-input" type="password" autocomplete="off" spellcheck="false" placeholder="${esc(placeholder)}" aria-label="${esc(label)}"><button class="ibtn sm" type="button" aria-label="${t('Afficher ou masquer')}" data-tip="${t('Afficher ou masquer')}">${ico('eye')}</button></div>
    <div class="row-set" style="display:flex;align-items:center;gap:10px">${isSet ? `<span class="set-pill">${ico('check-circle', 'fill')} ${t('Enregistré')}</span>${state.info?.secrets?.fallback ? `<span class="set-file" data-tip="${t('Stocké dans un fichier, pas dans le trousseau.')}" aria-label="${t('Stocké dans un fichier, pas dans le trousseau.')}">${ico('file-lock')}</span>` : ''}<button class="btn danger sm" type="button" data-a="clear">${ico('trash')} ${t('Effacer')}</button>` : ''}</div></div>`);
  const input = $('input', f);
  input.oninput = () => onInput(input.value);
  const eye = $('.secret .ibtn', f);
  eye.onclick = () => { const show = input.type === 'password'; input.type = show ? 'text' : 'password'; eye.innerHTML = ico(show ? 'eye-slash' : 'eye'); };
  const clr = $('[data-a=clear]', f);
  if (clr) clr.onclick = () => { onClear(); $('.row-set', f).innerHTML = `<span class="help">${t("Sera effacé à l'enregistrement.")}</span>`; };
  return f;
}

/** The code of the authenticator app, before a new device is paired. Resolves to the code, or null when cancelled. */
function askOtp() {
  return new Promise(resolve => {
    let given = null;
    const { el, close } = dialog(`<header><h2>${ico('shield-check')} ${t('Code de vérification')}</h2></header><div class="body"><input class="field-input" inputmode="numeric" autocomplete="one-time-code" maxlength="11" placeholder="000000" aria-label="${t('Code de vérification')}"></div><footer><button class="btn ghost" data-a="no">${t('Annuler')}</button><button class="btn accent" data-a="ok">${t('Continuer')}</button></footer>`, { html: true, className: 'small', onClose: () => resolve(given) });
    const input = $('input', el);
    const ok = () => { if (!input.value.trim()) return input.focus(); given = input.value.trim(); close(); };
    $('[data-a=ok]', el).onclick = ok;
    $('[data-a=no]', el).onclick = close;
    input.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); ok(); } };
    setTimeout(() => input.focus(), 60);
  });
}

/** Shows the QR code of a pairing code until a device answers it, the code gets too old, or the dialog is closed. */
async function pairDialog(onDone) {
  let card, before;
  let otp;
  if (lockState()?.totp) { otp = await askOtp(); if (!otp) return onDone?.(); }   // a new device: the second factor first
  try { before = (await api('GET', '/api/auth/devices')).devices.map(d => d.id); card = await api('POST', '/api/auth/pairings', { otp }); }
  catch (e) { return toast(e.data?.code === 'otp' ? t('Code de vérification incorrect.') : e.message, 'error'); }
  const n = card.qr.size, pad = 3;
  // 100.64.0.0/10 is the range private networks such as Tailscale give their devices: with one, the phone connects from anywhere.
  const away = (card.addresses || []).some(u => { const m = /\/\/100\.(\d+)\./.exec(u); return m && m[1] >= 64 && m[1] <= 127; });
  const { el, close } = dialog(h(`<div style="display:contents">
    <header><h2>${ico('qr-code')}<span>${t('Appairer un appareil')}</span></h2><p>${t("Scannez ce code avec l'app mobile Marcel Deck. Il sert une seule fois.")}</p></header>
    <div class="pair-body">
      <svg class="pair-qr" viewBox="${-pad} ${-pad} ${n + 2 * pad} ${n + 2 * pad}" role="img" aria-label="${t("Code QR d'appairage")}" shape-rendering="crispEdges"><rect x="${-pad}" y="${-pad}" width="${n + 2 * pad}" height="${n + 2 * pad}" rx="1.5" fill="#fff"/><path d="${card.qr.path}" fill="#000"/></svg>
      <p class="pair-left" aria-live="polite"></p>
      <p class="pair-net">${ico(away ? 'globe-hemisphere-west' : 'wifi-high')}<span>${away ? t("Réseau privé détecté : le téléphone pourra aussi se connecter hors de votre Wi‑Fi.") : t("Ce code fonctionne sur le même Wi‑Fi. Ailleurs, installez un réseau privé comme Tailscale sur les deux appareils, puis affichez un nouveau code.")}</span></p>
    </div>
    <footer><button type="button" class="btn ghost" data-a="copy">${ico('link')} ${t('Copier le lien')}</button><span class="grow"></span><button type="button" class="btn ghost" data-a="close">${t('Fermer')}</button></footer>
  </div>`), { onClose: () => { clearInterval(timer); api('DELETE', '/api/auth/pairings').catch(() => {}); onDone?.(); } });
  $('[data-a=close]', el).onclick = close;
  // For a phone without a camera at hand: the app takes the link as text too.
  $('[data-a=copy]', el).onclick = async () => toast(...(await copyText(card.link) ? [t('Copié'), 'success'] : [t('Copie impossible.'), 'error']));
  const left = $('.pair-left', el);
  const tick = async () => {
    const s = Math.max(0, Math.round((card.expiresAt - Date.now()) / 1000));
    left.textContent = s ? t('Valable encore {time}', { time: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }) : t('Ce code est trop ancien. Fermez et recommencez.');
    el.classList.toggle('pair-old', !s);
    if (s % 2) return;
    const now = await api('GET', '/api/auth/devices').catch(() => null);
    const added = now?.devices.find(d => !before.includes(d.id));
    if (added) close();   // the card of the new device says it (pairCard)
  };
  const timer = setInterval(tick, 1000); tick();
}

// ---------- Application settings ----------

/** The keyboard shortcuts, grouped by where they act. A tap on the keys records new ones. `keys`: the user's choices, changed in place. */
function shortcutsEditor(keys) {
  const el = h(`<div class="sc-edit"><div class="sc-head"><span class="sc-msg" role="status" aria-live="polite"></span><button type="button" class="btn ghost sm" data-a="reset">${ico('arrow-counter-clockwise')} <span>${t('Tout rétablir')}</span></button></div><div class="sc-list"></div></div>`);
  const list = $('.sc-list', el), msg = $('.sc-msg', el);
  const now = id => (id in keys ? keys[id] : defaultOf(id));
  const say = (text, bad) => { msg.textContent = text; msg.classList.toggle('bad', !!bad); };
  const groups = [['app', t('Application'), 'app-window'], ['org', t('Organisation'), 'buildings'], ['session', t('Session'), 'chat-circle']];
  const paint = () => {
    list.innerHTML = '';
    $('[data-a=reset]', el).hidden = !Object.keys(keys).some(id => keys[id] !== defaultOf(id));
    for (const [g, name, icon] of groups) {
      list.append(h(`<h3 class="pl-sub">${ico(icon)}<span>${esc(name)}</span></h3>`));
      for (const sh of SHORTCUTS.filter(x => x.group === g)) {
        const k = now(sh.id), changed = k !== defaultOf(sh.id);
        const row = h(`<div class="sc-row${changed ? ' changed' : ''}"><span class="sc-name">${esc(sh.label())}</span>
          <button type="button" class="sc-keys" aria-label="${esc(t('Changer le raccourci : {name}', { name: sh.label() }))}">${k ? kbd(k) : `<span class="sc-off">${t('Aucun')}</span>`}</button>
          <button type="button" class="ibtn sm" data-a="def" aria-label="${esc(t('Rétablir'))}" data-tip="${esc(t('Rétablir'))}" ${changed ? '' : 'hidden'}>${ico('arrow-counter-clockwise')}</button></div>`);
        const btn = $('.sc-keys', row);
        btn.onclick = () => record(btn, sh);
        $('[data-a=def]', row).onclick = () => { delete keys[sh.id]; say(''); paint(); };
        list.append(row);
      }
      for (const f of FIXED().filter(x => x.group === g)) list.append(h(`<div class="sc-row fixed"><span class="sc-name">${esc(f.label)}</span><span class="sc-keys">${kbd(f.keys)}</span><span class="ibtn sm" aria-hidden="true"></span></div>`));
    }
  };
  // Recording: the next keys pressed. Esc gives up, Backspace or Delete turns the shortcut off.
  function record(btn, sh) {
    btn.classList.add('sc-rec');
    btn.innerHTML = `<span class="sc-wait">${t('Appuyez sur les touches…')}</span>`;
    say('');
    const stop = () => { btn.removeEventListener('keydown', onKey); btn.removeEventListener('blur', onBlur); };
    const onBlur = () => { stop(); paint(); };
    const onKey = e => {
      e.preventDefault(); e.stopPropagation();
      if (e.key === 'Escape') { stop(); paint(); return; }
      if ((e.key === 'Backspace' || e.key === 'Delete') && !e.metaKey && !e.ctrlKey && !e.altKey) { keys[sh.id] = ''; stop(); paint(); return; }
      const combo = comboOf(e);
      if (!combo) return;   // only modifiers so far
      if (!usable(combo)) { say(t('Ajoutez une touche de modification (⌘, Ctrl ou Alt).'), true); return; }
      setCustom(keys);
      const other = takenBy(combo, sh.id);
      setCustom(state.app.keys);
      if (other) { say(t('Déjà pris par « {name} ».', { name: other.label }), true); return; }
      if (combo === defaultOf(sh.id)) delete keys[sh.id]; else keys[sh.id] = combo;
      stop(); paint();
    };
    btn.addEventListener('keydown', onKey);
    btn.addEventListener('blur', onBlur);
    btn.focus();
  }
  $('[data-a=reset]', el).onclick = () => { for (const k of Object.keys(keys)) delete keys[k]; say(''); paint(); };
  paint();
  return el;
}

/** The version of the application, and its updates when the desktop app can install them. */
function updatesPane() {
  const up = updateInfo();
  const el = h(`<div class="up-pane"><div class="up-ver"><span class="app-mark big" aria-hidden="true"><svg viewBox="0 0 32 32"><circle class="am-ring" cx="16" cy="16" r="10.5"/><circle class="am-sat" cx="24.5" cy="8.5" r="3.6"/></svg></span>
    <div><b>Marcel Deck</b><span>${esc(t('Version {v}', { v: state.info.version || '?' }))}</span></div></div><p class="up-state" role="status" aria-live="polite"></p><div class="up-acts"></div></div>`);
  const st = $('.up-state', el), acts = $('.up-acts', el);
  if (!canUpdate()) return el;   // a browser, or a build without the updater: the version is all there is to say
  const waiting = up?.supported && ['available', 'downloading', 'installing', 'failed'].includes(up.phase);
  const fresh = up?.supported && !waiting && !up.error && up.current;
  st.innerHTML = waiting ? esc(t('Mise à jour disponible : version {v}', { v: up.version || '' })) : fresh ? `${ico('check-circle')} <span>${esc(t('À jour'))}</span>` : '';
  st.classList.toggle('ok', !!fresh);
  const b = h(waiting ? `<button type="button" class="btn accent">${ico('arrow-circle-up')} <span>${t('Voir la mise à jour')}</span></button>` : `<button type="button" class="btn">${ico('arrow-clockwise')} <span>${t('Rechercher une mise à jour')}</span></button>`);
  b.onclick = async () => {
    if (waiting) return openUpdate();
    b.disabled = true;
    await checkUpdate({ manual: true });
    if (el.isConnected) el.replaceWith(updatesPane());
  };
  acts.append(b);
  return el;
}

/** Settings of the application: every organization, space and session takes them, unless it sets its own (levels.js). */
function appSettingsDialog({ tab = 'general' } = {}) {
  if (following()) return;
  const a = state.app || {}, o = activeOrg();
  const draft = { privacy: a.privacy, model: a.model, effort: a.effort, permissionMode: a.permissionMode, claudeLang: a.claudeLang, answer: a.answer, lightView: a.lightView, tools: structuredClone(a.tools || {}), vars: varsDraft(a.vars) };
  let context = a.context || '';
  const keys = { ...(a.keys || {}) };
  const shell = h(`<div style="display:contents">
    <header><h2><span class="org-tile app-tile" style="width:30px;height:30px;font-size:15px">${ico('app-window', 'fill')}</span><span>${t('Application')}</span></h2><p>${t('Pour toutes les organisations.')}</p></header>
    <div class="settings"><nav class="settings-nav" aria-label="${t('Rubriques')}"></nav><div class="body"></div></div>
    <footer><span class="grow"></span><button class="btn ghost" data-a="cancel">${t('Annuler')}</button><button class="btn accent iconable" data-a="save" aria-label="${t('Enregistrer')}">${ico('floppy-disk')}<span class="lbl">${t('Enregistrer')}</span></button></footer>
  </div>`);
  const { el, close } = dialog(shell, { className: 'wide' });
  const body = $('.settings .body', el), nav = $('.settings-nav', el);
  const panes = {
    claude: () => claudeFields({ draft, above: [], orgId: o.id }),
    privacy: () => privacyField({ draft, above: [], pick: pickFrom }),
    context: () => {
      const p = h(`<div class="field"><span class="field-label">${t('Contexte commun')}</span><textarea class="field-input context-input" rows="12" placeholder="${t('Ce que Claude doit savoir dans toutes vos organisations')}"></textarea></div>`);
      const ta = $('textarea', p); ta.value = context; ta.oninput = () => { context = ta.value; };
      return p;
    },
    tools: () => toolsEditor({ orgId: o.id, own: draft.tools, above: [] }),
    vars: () => varsEditor({ list: draft.vars }),
    view: () => viewField({ draft, above: [] }),
    general: () => {
      // The language of the interface belongs to the application: every organization shows it.
      const p = h(`<div class="field"><span class="field-label">${t("Langue de l'interface")}</span><div data-slot="uilang"></div></div>`);
      $('[data-slot=uilang]', p).replaceWith(dropdown({ value: lang(), options: LANGS.map(l => ({ value: l.id, label: l.name })), label: t("Langue de l'interface"), className: 'full', onChange: v => setLang(v) }));
      const box = h('<div style="display:contents"></div>');
      box.append(p, updatesPane());
      return box;
    },
    keys: () => shortcutsEditor(keys),
    cerebro: () => brainFolderPane(),
    local: () => localPane(),
    security: () => securityPane(),
  };
  const tabs = [['general', t('Général'), 'app-window'], ['claude', t('Claude'), 'sparkle'], ['privacy', t('Confidentialité'), 'shield-check'], ['context', t('Contexte'), 'note-pencil'], ['tools', t('Outils'), 'plugs'], ['vars', t('Variables'), 'brackets-curly'], ['view', t('Affichage'), 'eye'], ...(noKeyboard() ? [] : [['keys', t('Raccourcis'), 'keyboard']]), ...(onDevice() ? [] : [['cerebro', t('Cerebro'), 'brain'], ['local', t('Modèles locaux'), 'cpu'], ['security', t('Sécurité'), 'lock-simple']])];
  const show = id => {
    $$('button', nav).forEach(b => b.classList.toggle('on', b.dataset.t === id));
    body.innerHTML = '';
    const pane = h('<div class="tab-pane"></div>'); pane.append(panes[id]()); body.append(pane);
  };
  for (const [id, label, icon] of tabs) {
    const b = h(`<button type="button" data-t="${id}">${ico(icon)}<span>${label}</span></button>`);
    b.onclick = () => show(id);
    nav.append(b);
  }
  show(tab);
  $('[data-a=cancel]', el).onclick = close;
  $('[data-a=save]', el).onclick = async () => {
    try {
      state.app = await api('PUT', '/api/app', { ...levelPatch(draft), context, keys }); refreshPrivacy();
      setCustom(state.app.keys); paintShortcuts();
      close();
      $$('.pane[data-sid]').forEach(pane => { const s = state.sessions.get(pane.dataset.sid); if (s) { updatePane(pane, s); paintLight(pane, s); } });
      toast(t('Réglages enregistrés.'), 'info', 'check-circle');
    } catch (e) { toast(e.message, 'error'); }
  };
}

/** Where the brain lives (Cerebro): a folder of Markdown notes, for every organization. A change applies at once. */
function brainFolderPane() {
  const p = h(`<div class="field brain-dir"><span class="field-label">${t('Dossier du cerveau')}</span><div data-slot="dir"><p class="help">${t('Chargement…')}</p></div><div class="brain-dir-foot"><span class="help" data-slot="count"></span><button type="button" class="btn ghost sm" data-a="reset" hidden>${ico('arrow-counter-clockwise')}<span>${t('Par défaut')}</span></button></div></div>`);
  const paint = info => {
    const f = folderField(info.dir, dir => change(dir));
    $('[data-slot=dir]', p).replaceChildren(f);
    $('[data-slot=count]', p).textContent = t(many(info.notes) ? '{n} notes' : '{n} note', { n: info.notes });
    $('[data-a=reset]', p).hidden = !info.custom;
  };
  const load = () => api('GET', '/api/cerebro').then(paint).catch(e => toast(e.message, 'error'));
  const change = async dir => {
    try {
      const info = await api('PUT', '/api/cerebro', { dir });
      paint(info);
      toast(info.copied ? t(many(info.copied) ? '{n} notes copiées dans ce dossier.' : '{n} note copiée dans ce dossier.', { n: info.copied }) : t('Dossier du cerveau changé.'), 'info', 'check-circle');
    } catch (e) { toast(e.message, 'error'); load(); }
  };
  $('[data-a=reset]', p).onclick = () => change(null);
  load();
  return p;
}

function settingsDialog({ tab = 'general', isNew = false } = {}) {
  const o = activeOrg();
  const draft = { name: o.name, icon: o.icon || 'planet', root: o.root, auth: o.auth, configDir: o.configDir || '', cerebro: { on: cerebroOn(o), autoApprove: !!o.cerebro?.autoApprove, monthlyCap: o.cerebro?.monthlyCap ? { ...o.cerebro.monthlyCap } : null, councilModels: [...(o.cerebro?.councilModels || [])] }, currency: currency(), editor: { kind: o.editor?.kind || 'vscode', template: o.editor?.template || '' }, browser: { id: o.browser?.id || '', newWindow: !!o.browser?.newWindow }, context: o.context || '', theme: { ...(o.theme || { preset: 'nebula' }) }, worktree: { ...o.worktree }, prompts: (o.prompts || []).map(p => ({ ...p })),
    // Inherited from the application (levels.js): empty = as the application.
    lv: { privacy: o.privacy, model: o.model, effort: o.effort, permissionMode: o.permissionMode, claudeLang: o.claudeLang, answer: o.answer, lightView: o.lightView, tools: structuredClone(o.tools || {}), vars: varsDraft(o.vars) },
    envs: envsDraft(o.envs) };
  // The prompts of every organization are kept apart from this one: saved with it only when they changed.
  const sharedPrompts = (state.prompts || []).map(p => ({ ...p }));
  let sharedBefore = JSON.stringify(sharedPrompts);
  { const cur = orgSound(o); draft.sound = { ...cur, events: { ...cur.events } }; }
  const secrets = {};
  let saved = false;
  state.draftTheme = draft.theme;
  state.draftSound = { orgId: o.id, sound: draft.sound };

  const shell = h(`<div style="display:contents">
    <header><h2><span class="org-tile" style="width:30px;height:30px;font-size:15px">${ico(draft.icon, 'fill')}</span><span class="dn"></span></h2><p>${t('Chaque organisation a ses projets, sa connexion, son thème, ses espaces et ses sessions.')}</p></header>
    <div class="settings"><nav class="settings-nav" aria-label="${t('Rubriques')}"></nav><div class="body"></div></div>
    <footer>${state.orgs.length > 1 ? `<button class="btn danger sm iconable" data-a="delete" aria-label="${t("Supprimer l'organisation")}">${ico('trash')}<span class="lbl">${t("Supprimer l'organisation")}</span></button>` : ''}<span class="grow"></span><button class="btn ghost" data-a="cancel">${t('Annuler')}</button><button class="btn accent iconable" data-a="save" aria-label="${t('Enregistrer')}">${ico('floppy-disk')}<span class="lbl">${t('Enregistrer')}</span></button></footer>
  </div>`);
  $('.dn', shell).textContent = draft.name;
  const { el, close } = dialog(shell, { className: 'wide', onClose: () => { state.draftTheme = null; state.draftSound = null; if (!saved) applyTheme(activeOrg().theme); } });
  const body = $('.settings .body', el), nav = $('.settings-nav', el);
  const tabs = [['general', t('Général'), 'buildings'], ['claude', t('Claude'), 'sparkle'], ['privacy', t('Confidentialité'), 'shield-check'], ['data', t('Données'), 'database'], ['context', t('Contexte'), 'note-pencil'], ['work', t('Sessions'), 'git-branch'], ['prompts', t('Prompts'), 'chat-text'], ['tools', t('Outils'), 'plugs'], ['vars', t('Variables'), 'brackets-curly'], ['envs', t('Environnements'), 'traffic-signal'], ['cerebro', t('Cerebro'), 'brain'], ['openrouter', 'OpenRouter', 'globe-hemisphere-west'], ['auth', t('Connexion'), 'key'], ['theme', t('Thème'), 'palette'], ['alerts', t('Alertes'), 'bell-ringing'], ['devices', t('Appareils'), 'device-mobile']]
    .filter(([id]) => !following() || id === 'devices');   // the settings of the computer are not for a device that follows
  for (const [id, label, icon] of tabs) {
    const b = h(`<button type="button" data-t="${id}">${ico(icon)}<span>${label}</span></button>`);
    b.onclick = () => show(id);
    nav.append(b);
  }
  // The level above: the settings of every organization.
  if (!following()) {
    const up = h(`<button type="button" class="nav-up">${ico('app-window')}<span>${t('Application')}</span>${ico('arrow-up-right')}</button>`);
    up.onclick = () => { close(); appSettingsDialog(); };
    nav.append(up);
  }

  const panes = {
    general() {
      const p = h(`<div class="tab-pane">
        <div class="field"><span class="field-label">${t('Nom')}</span><input class="field-input" id="og-name" value="${esc(draft.name)}" placeholder="${t('Par exemple : Pro, Perso, Freelance')}"></div>
        <div class="field"><span class="field-label">${t('Icône')}</span><div class="icon-grid"></div></div>
        <div class="field"><span class="field-label">${t('Dossier des projets')}</span><div data-slot="folder"></div><span class="help">${t('Chaque sous-dossier est un projet.')}</span></div>
        <div class="field"><span class="field-label">${t('Dossier de configuration Claude (facultatif)')}</span><input class="field-input" id="og-cfg" value="${esc(draft.configDir)}" placeholder="${t("Vide : ~/.claude, comme d'habitude")}">
          <span class="help">${t('Pour séparer complètement cette organisation : ses propres skills, plugins, réglages et historique (variable <code>CLAUDE_CONFIG_DIR</code>).')}</span></div>
        <div class="field"><span class="field-label">${t('Monnaie')}</span><div data-slot="currency"></div><span class="help">${t("Les coûts de cette organisation s'affichent dans cette monnaie, au taux du jour.")}</span></div>
        <div class="field"><span class="field-label">${t('Éditeur de code')}</span><div data-slot="editor"></div>
          <input class="field-input" id="og-edtpl" value="${esc(draft.editor.template)}" autocomplete="off" spellcheck="false" aria-label="${t("Lien de l'éditeur de code")}" placeholder="zed://file/{path}:{line}">
          <span class="help" id="og-edhelp"></span></div>
        <div class="field"><span class="field-label">${t('Navigateur')}</span><div data-slot="browser"></div><span class="help" id="og-brhelp"></span></div>
        <div class="field" data-slot="newwin"></div>
      </div>`);
      // The interface language is global to the deck: picking one reloads the page.
      $('[data-slot=currency]', p).replaceWith(dropdown({ value: draft.currency, options: CURRENCIES.map(([c, n]) => ({ value: c, label: `${n} (${c})` })), label: t('Monnaie'), className: 'full', onChange: v => { draft.currency = v; if (!fx.rates[v]) toast(t('Taux de change indisponible pour cette monnaie : les montants restent en dollars.'), 'info', 'currency-circle-dollar'); } }));
      // The code editor that the "Open in editor" buttons target. Only a link is opened: no command runs.
      const edTpl = $('#og-edtpl', p);
      const paintEditor = () => {
        edTpl.hidden = draft.editor.kind !== 'custom';
        $('#og-edhelp', p).innerHTML = draft.editor.kind === 'custom'
          ? t('Écrivez le lien de votre éditeur, avec <code>{path}</code> pour le chemin et <code>{line}</code> pour la ligne. Exemples : {examples}.', { examples: ['windsurf://file/{path}:{line}', 'zed://file/{path}:{line}', 'idea://open?file={path}&line={line}'].map(e => `<code>${esc(e)}</code>`).join(sep()) })
          : t("Les boutons « Ouvrir dans l'éditeur » ouvrent le dossier ou le fichier dans cette application. Aucune commande n'est lancée.");
      };
      $('[data-slot=editor]', p).replaceWith(dropdown({ value: draft.editor.kind, label: t('Éditeur de code'), className: 'full', onChange: v => { draft.editor.kind = v; paintEditor(); if (v === 'custom') edTpl.focus(); },
        options: [{ value: 'vscode', label: 'VS Code' }, { value: 'cursor', label: 'Cursor' }, { value: 'custom', label: t('Autre éditeur (lien personnalisé)') }] }));
      edTpl.oninput = () => { draft.editor.template = edTpl.value; };
      paintEditor();
      // The browser that links open in, and that Claude drives when it is of the Chromium family (server: browsers.mjs).
      const paintBrowser = () => {
        const b = browsers.find(x => x.id === draft.browser.id);
        $('#og-brhelp', p).textContent = !draft.browser.id
          ? t("Les liens s'ouvrent dans le navigateur par défaut du système. Choisissez un navigateur de la famille Chromium (Chrome, Edge, Brave…) pour que Claude puisse aussi s'en servir.")
          : b?.drive ? t("Les liens s'ouvrent dans {name}. Claude peut aussi s'en servir : il l'ouvre avec un profil propre à cette organisation, où vos connexions restent d'une session à l'autre.", { name: b.name })
          : t("Les liens s'ouvrent dans {name}. Claude ne peut pas piloter ce navigateur : choisissez-en un de la famille Chromium (Chrome, Edge, Brave…) pour cela.", { name: b?.name || draft.browser.id });
      };
      const browserOptions = () => [{ value: '', label: t('Navigateur par défaut du système') }, ...browsers.map(b => ({ value: b.id, label: b.name })),
        ...(draft.browser.id && !browsers.some(b => b.id === draft.browser.id) ? [{ value: draft.browser.id, label: t('{name} (introuvable sur cette machine)', { name: draft.browser.id }) }] : [])];
      const brDd = dropdown({ value: draft.browser.id, options: browserOptions(), label: t('Navigateur'), className: 'full', onChange: v => { draft.browser.id = v; paintBrowser(); } });
      $('[data-slot=browser]', p).replaceWith(brDd);
      loadBrowsers().then(() => { brDd.setOptions(browserOptions()); paintBrowser(); });
      $('[data-slot=newwin]', p).append(toggle({ checked: draft.browser.newWindow, label: t('Ouvrir les liens dans une nouvelle fenêtre'), sub: t('Sinon, dans un nouvel onglet de la fenêtre ouverte.'), onChange: v => { draft.browser.newWindow = v; } }));
      paintBrowser();
      const name = $('#og-name', p);
      name.oninput = () => { draft.name = name.value; $('.dn', el).textContent = name.value || o.name; };
      $('#og-cfg', p).oninput = e => { draft.configDir = e.target.value; };
      const grid = $('.icon-grid', p);
      for (const ic of ORG_ICONS) {
        const b = h(`<button type="button" class="${ic === draft.icon ? 'on' : ''}" aria-label="${esc(t('Icône {name}', { name: ic }))}">${ico(ic, 'fill')}</button>`);
        b.onclick = () => { draft.icon = ic; $$('button', grid).forEach(x => x.classList.toggle('on', x === b)); $('header .org-tile', el).innerHTML = ico(ic, 'fill'); };
        grid.append(b);
      }
      const ff = folderField(draft.root, v => { draft.root = v; });
      $('[data-slot=folder]', p).replaceWith(ff);
      if (o.rootOk === false) ff.paint(false);
      if (isNew) setTimeout(() => { name.focus(); name.select(); }, 80);
      return p;
    },
    claude() {
      const p = h('<div class="tab-pane"></div>');
      p.append(claudeFields({ draft: draft.lv, above: chainOf({}), orgId: o.id }));
      return p;
    },
    privacy() {
      const p = h('<div class="tab-pane"></div>');
      p.append(privacyField({ draft: draft.lv, above: chainOf({}), pick: pickFrom }));
      return p;
    },
    data() { return sourcesPane(o); },
    context() {
      const p = h(`<div class="tab-pane">
        <div class="field"><span class="field-label">${t("Contexte de l'organisation")}</span><textarea class="field-input context-input" id="og-context" rows="12" placeholder="${t('Par exemple : qui vous êtes, vos clients, vos conventions de code, ce que Claude doit toujours savoir…')}"></textarea>
          <span class="help">${t("Claude le lit au début de chaque message, dans toutes les sessions de tous les espaces de l'organisation. Chaque espace et chaque session peut ajouter le sien.")}</span></div>
      </div>`);
      const ta = $('#og-context', p);
      ta.value = draft.context;
      ta.oninput = () => { draft.context = ta.value; };
      return p;
    },
    work() {
      const p = h('<div class="tab-pane"></div>');
      p.append(viewField({ draft: draft.lv, above: chainOf({}) }), worktreeFields(draft.worktree, worktreeOf(null)));
      return p;
    },
    prompts() {
      const p = h('<div class="tab-pane"></div>');
      p.append(h(`<h3 class="pl-sub">${ico('buildings')}<span>${t('Pour cette organisation')}</span></h3>`),
        promptsEditor(draft.prompts, { help: t("Tapez « {sign} » dans une session, ou ouvrez la bibliothèque dans la barre du haut, pour les insérer. Ceux-ci valent pour toute l'organisation ; chaque espace peut avoir les siens.", { sign: PROMPT_SIGN }) }),
        h(`<h3 class="pl-sub">${ico('globe-hemisphere-west')}<span>${t('Pour toutes les organisations')}</span></h3>`),
        promptsEditor(sharedPrompts, { help: t('Une bibliothèque commune : ces prompts sont proposés dans les sessions de toutes vos organisations.') }));
      return p;
    },
    tools() {
      // What Claude loads in this organization, then the skills it adds to every session.
      const p = h('<div class="tab-pane"></div>');
      p.append(toolsEditor({ orgId: o.id, own: draft.lv.tools, above: chainOf({}) }),
        h(`<h3 class="pl-sub">${ico('puzzle-piece')}<span>${t("Skills ajoutées à l'organisation")}</span></h3>`), skillsEditor(o));
      return p;
    },
    vars() { return varsEditor({ list: draft.lv.vars, above: chainOf({}) }); },
    envs() { return envsEditor({ list: draft.envs, org: o }); },
    cerebro() {
      const c = draft.cerebro, cur = draft.currency;
      const p = h(`<div class="tab-pane cb-set">
        <div class="field" data-slot="on"></div>
        <div class="cb-set-more">
          <h3 class="pl-sub">${ico('users-three')}<span>${t('Conseil 360')}</span></h3>
          <div class="field" data-slot="auto"></div>
          <div class="field cb-set-cap"><label class="field-label" for="cb-cap">${t('Plafond mensuel')}</label>
            <div class="cb-cap-in"><input class="field-input" id="cb-cap" inputmode="decimal" autocomplete="off" placeholder="${t('Aucun')}" value="${c.monthlyCap ? esc(String(c.monthlyCap.amount)) : ''}"><span class="cb-cap-cur">${esc(c.monthlyCap?.currency || cur)}</span></div>
            <span class="help" id="cb-cap-help"></span></div>
          <div class="field cb-set-stats" data-slot="stats"></div>
        </div>
      </div>`);
      const more = $('.cb-set-more', p);
      const paintOn = () => { more.hidden = !c.on; };   // Cerebro off: its settings have no effect, they are not shown
      $('[data-slot=on]', p).append(toggle({ checked: c.on, label: t('Cerebro'), sub: t('Mémoire durable, agents économes, experts à la demande.'), onChange: v => { c.on = v; paintOn(); } }));
      paintOn();
      $('[data-slot=auto]', p).append(toggle({ checked: c.autoApprove, label: t('Accepter automatiquement'), sub: t('Sous le plafond mensuel. Sinon, Marcel Deck demande.'), onChange: v => { c.autoApprove = v; paintCap(); } }));
      const capIn = $('#cb-cap', p), capHelp = $('#cb-cap-help', p);
      const paintCap = () => {
        const v = capIn.value.trim().replace(',', '.');
        capHelp.textContent = !v ? (c.autoApprove ? t('Sans plafond, aucune acceptation automatique.') : '') : !(Number(v) >= 0) ? t('Montant invalide.') : '';
        capHelp.hidden = !capHelp.textContent;
      };
      capIn.oninput = () => {
        const v = capIn.value.trim().replace(',', '.');
        c.monthlyCap = !v ? null : Number(v) >= 0 ? { amount: Number(v), currency: c.monthlyCap?.currency || cur } : c.monthlyCap;
        paintCap();
      };
      paintCap();
      // This month, in one line.
      api('GET', `/api/orgs/${o.id}/cerebro/stats`).then(r => {
        const m = r.month;
        $('[data-slot=stats]', p).innerHTML = `<span class="field-label">${t('Ce mois-ci')}</span><span class="help">${esc(t('{councils} conseils acceptés, {refused} refusés · OpenRouter : {ext} · cerveau : {hits} réponses sur {searches} recherches', { councils: m.councils, refused: m.refused, ext: money(m.openrouter), hits: m.brainHits, searches: m.brainSearches }))}</span>`;
      }).catch(() => {});
      return p;
    },
    openrouter() {
      const c = draft.cerebro;
      const p = h(`<div class="tab-pane cb-set">
        <div data-slot="key"></div>
        <div class="field"><span class="field-label">${t('Modèles du conseil')}</span>
          <div class="cb-models-on mcp-list"></div>
          <div class="search-wrap">${ico('magnifying-glass')}<input class="field-input" type="text" data-a="mfilter" placeholder="${t('Filtrer les modèles…')}" aria-label="${t('Filtrer les modèles…')}"></div>
          <div class="cb-models-all mcp-list"></div></div>
      </div>`);
      const keyField = secretField({ label: t('Clé OpenRouter (facultatif)'), isSet: o.openrouterKeySet, placeholder: 'sk-or-…',
        onInput: v => { secrets.openrouterKey = v; }, onClear: () => { secrets.openrouterKey = null; } });
      $('[data-slot=key]', p).replaceWith(keyField);
      // Free check of the key: no model is called. The typed key first, else the saved one.
      const kt = h(`<div class="cb-key-test"><button class="btn" type="button" data-a="ktest">${ico('plugs-connected')} ${t('Tester la clé')}</button><div class="check-line" role="status" aria-live="polite"><span class="help">${t("Gratuit : aucun modèle n'est appelé.")}</span></div></div>`);
      keyField.append(kt);
      const kline = $('.check-line', kt);
      const kpaint = (ok, msg) => { kline.className = `check-line ${ok ? 'ok' : 'bad'}`; kline.innerHTML = `${ico(ok ? 'check-circle' : 'x-circle', 'fill')}<span>${esc(msg)}</span>`; };
      $('[data-a=ktest]', kt).onclick = async e => {
        const b = e.currentTarget, typed = typeof secrets.openrouterKey === 'string' ? secrets.openrouterKey.trim() : '';
        if (!typed && (!o.openrouterKeySet || secrets.openrouterKey === null)) return kpaint(false, t("Saisissez d'abord une clé."));
        b.disabled = true;
        kline.className = 'check-line'; kline.innerHTML = `${ico('circle-notch')}<span>${t('Test en cours…')}</span>`;
        try {
          const r = await api('POST', `/api/orgs/${o.id}/openrouter/check`, typed ? { key: typed } : {});
          if (!r.ok) kpaint(false, r.error === 'invalid' ? t('Clé refusée par OpenRouter.') : r.error === 'network' ? t('OpenRouter injoignable. Réessayez.') : t('Erreur OpenRouter ({status}).', { status: r.status || '?' }));
          else kpaint(true, [t('Clé valide.'), t('Ce mois-ci : {used}.', { used: money(r.usageMonthly) }),
            r.limit == null ? t('Aucune limite sur cette clé.') : t('Limite de la clé : {left} restants sur {limit}.', { left: money(r.remaining), limit: money(r.limit) }),
            r.freeTier ? t("Compte gratuit : le conseil utilise les modèles gratuits d'OpenRouter, en nombre limité par jour.") : ''].filter(Boolean).join(' '));
        } catch (err) { kpaint(false, err.status === 404 ? t('Le serveur de Marcel Deck a une version plus ancienne que la page. Redémarrez Marcel Deck, puis réessayez.') : err.message); }
        b.disabled = false;
      };
      // Council models: the chosen ones, then the live list to add from.
      const onList = $('.cb-models-on', p), allList = $('.cb-models-all', p), mfilter = $('[data-a=mfilter]', p);
      let live = null, auto = [];
      const price = m => !m ? '' : m.free ? t('Gratuit, nombre de requêtes limité par jour') : t('{in} / {out} par million de jetons', { in: money(m.prompt), out: money(m.completion) });
      const row = (m, id, btn) => { const r = h(`<div class="mcp-row skill-row"><div class="skill-main"><b class="skill-name"><bdi dir="ltr">${esc(id)}</bdi></b><small class="skill-desc">${esc(m ? `${m.name} · ${price(m)}` : '')}</small></div><div class="skill-acts"></div></div>`); $('.skill-acts', r).append(btn); return r; };
      const paintModels = () => {
        const byId = new Map((live || []).map(m => [m.id, m]));
        onList.innerHTML = '';
        if (!c.councilModels.length) onList.append(h(`<p class="mcp-load">${esc(live === null ? t('Chargement…') : auto.length ? t('Automatique : {list}', { list: auto.join(', ') }) : t('Automatique.'))}</p>`));
        for (const id of c.councilModels) {
          const b = h(`<button type="button" class="btn sm danger" aria-label="${esc(t('Retirer'))} ${esc(id)}">${ico('x')} <span>${t('Retirer')}</span></button>`);
          b.onclick = () => { c.councilModels = c.councilModels.filter(x => x !== id); paintModels(); };
          onList.append(row(byId.get(id), id, b));
        }
        const q = mfilter.value.trim().toLowerCase();
        allList.innerHTML = '';
        if (live === null) return;
        if (!live.length) { allList.append(h(`<p class="mcp-load">${esc(t('Liste des modèles indisponible.'))}</p>`)); return; }
        const list = live.filter(m => !c.councilModels.includes(m.id) && (!q || `${m.id} ${m.name}`.toLowerCase().includes(q))).slice(0, q ? 40 : 12);
        if (!list.length) allList.append(h(`<p class="mcp-load">${esc(t('Aucun résultat.'))}</p>`));
        for (const m of list) {
          const b = h(`<button type="button" class="btn sm" aria-label="${esc(t('Ajouter'))} ${esc(m.id)}">${ico('plus')} <span>${t('Ajouter')}</span></button>`);
          b.disabled = c.councilModels.length >= 4;
          b.onclick = () => { c.councilModels = [...c.councilModels, m.id].slice(0, 4); paintModels(); };
          allList.append(row(m, m.id, b));
        }
      };
      mfilter.oninput = paintModels;
      paintModels();
      api('GET', `/api/orgs/${o.id}/openrouter/models`).then(r => { live = (r.models || []).sort((a, b) => b.created - a.created); auto = r.auto || []; paintModels(); }).catch(() => { live = []; paintModels(); });
      return p;
    },
    auth() {
      const p = h(`<div class="tab-pane">
        <div class="field"><span class="field-label">${t('Mode de connexion')}</span><div data-slot="seg"></div></div>
        <div data-slot="fields"></div>
        <div class="field"><div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap"><button class="btn" type="button" data-a="test">${ico('plugs-connected')} ${t('Tester la connexion')}</button><div class="check-line" id="og-check"></div></div></div>
      </div>`);
      const renderFields = () => {
        const slot = $('[data-slot=fields]', p);
        slot.innerHTML = '';
        if (draft.auth === 'account') {
          slot.append(secretField({ label: t('Jeton du compte Claude (facultatif)'), isSet: o.oauthTokenSet,
            placeholder: t('Collez le jeton ici'),
            onInput: v => { secrets.oauthToken = v; }, onClear: () => { secrets.oauthToken = null; } }));
          slot.append(h(`<p class="help" style="margin:-8px 0 16px">${t('Sans jeton, le deck utilise la connexion de Claude Code de cette machine. Pour un autre compte Claude, collez un jeton créé avec <code>claude setup-token</code> depuis ce compte.')}</p>`));
          // Proven with Claude Code 2.1: CLAUDE_CODE_OAUTH_TOKEN turns the Chrome tools and the claude.ai connectors off.
          slot.append(h(`<ul class="help auth-modes">
            <li><b>${t('Sans jeton')}</b> ${t("Le deck utilise la connexion Claude de cette machine. L'extension Claude dans Chrome et les connecteurs claude.ai fonctionnent.")}</li>
            <li><b>${t('Avec un jeton')}</b> ${t("Le deck utilise le compte du jeton. Claude Code coupe alors l'extension Chrome et les connecteurs claude.ai : Claude pilote à la place le navigateur choisi plus bas, s'il est de la famille Chromium (Chrome, Edge, Brave…).")}</li>
          </ul>`));
        } else {
          slot.append(secretField({ label: t('Clé API Anthropic'), isSet: o.apiKeySet, placeholder: 'sk-ant-…',
            onInput: v => { secrets.apiKey = v; }, onClear: () => { secrets.apiKey = null; } }));
          slot.append(h(`<p class="help" style="margin:-8px 0 16px">${t("Facturation à l'usage, sur console.anthropic.com. Chaque panneau affiche le coût des réponses.")}</p>`));
        }
      };
      $('[data-slot=seg]', p).replaceWith(segmented({ value: draft.auth, label: t('Mode de connexion'), options: [{ value: 'account', label: t('Compte Claude'), icon: 'user-circle' }, { value: 'api', label: t('Clé API'), icon: 'key' }], onChange: v => { draft.auth = v; renderFields(); } }));
      renderFields();
      const line = $('#og-check', p);
      const paintCheck = c => { line.className = 'check-line' + (c ? (c.ok ? ' ok' : ' bad') : ''); line.innerHTML = c ? `${ico(c.ok ? 'check-circle' : 'x-circle', 'fill')}<span>${esc(t(c.message))}</span>` : ''; };
      paintCheck(activeOrg().lastAuthCheck);
      $('[data-a=test]', p).onclick = async e => {
        const b = e.currentTarget; b.disabled = true;
        line.className = 'check-line'; line.innerHTML = `${ico('circle-notch')}<span>${t('Test en cours…')}</span>`;
        try { await save(false); const r = await api('POST', `/api/orgs/${o.id}/check`); upsertOrg(r); paintCheck(r.lastAuthCheck); renderOrgSwitch(); }
        catch (err) { paintCheck({ ok: false, message: err.message }); }
        b.disabled = false;
      };
      return p;
    },
    theme() {
      const p = h(`<div class="tab-pane">
        <div class="field"><span class="field-label">${t('Thème')}</span><div class="theme-grid"></div></div>
        <div class="field"><div data-slot="hue-toggle"></div><div data-slot="hue"></div></div>
        <div class="field"><span class="field-label">${t('Ambiance du fond')}</span><div data-slot="amb"></div></div>
        <div class="field"><span class="field-label">${t('Animations')}</span><div data-slot="motion"></div></div>
        <div class="field"><span class="field-label">${t('Rendu')}</span><div data-slot="perf"></div><span class="help">${t("Léger retire les flous, le fond animé et les animations en boucle. Automatique le fait seulement sur une machine lente. S'applique à tout le deck.")}</span></div>
      </div>`);
      const preview = () => applyTheme(draft.theme);
      const grid = $('.theme-grid', p);
      const paintCards = () => $$('.theme-card', grid).forEach(c => { const on = c.dataset.k === draft.theme.preset; c.classList.toggle('on', on); $('.nm i', c).className = on ? 'ph-fill ph-check-circle' : 'ph'; });
      for (const [k, th] of Object.entries(THEMES)) {
        const v = th.v;
        const card = h(`<button type="button" class="theme-card" data-k="${k}" aria-label="${esc(t('Thème {name}', { name: th.name }))}">
          <div class="pv" style="background:radial-gradient(120px 80px at 90% 0%, ${v.glow1}, transparent), ${v.bg}">
            <i style="background:${v.deck};box-shadow:inset 0 0 0 1px ${v.accent}"></i><i style="background:${v.deck};box-shadow:inset 0 0 0 1px ${v.line}"></i>
            <span class="sw"><b style="background:${v.accent}"></b><b style="background:${v.accent2}"></b><b style="background:${v.wait}"></b><b style="background:${v.done}"></b></span>
          </div><div class="nm"><span>${th.name}</span><i class="ph"></i></div></button>`);
        card.onclick = () => { draft.theme.preset = k; draft.theme.ambiance = null; paintCards(); ambSeg.setValue(resolveTheme(draft.theme).ambiance); preview(); };
        grid.append(card);
      }
      paintCards();
      const hasHue = Number.isFinite(draft.theme.hue);
      const hue = hueSlider({ value: draft.theme.hue ?? 260, onChange: v => { draft.theme.hue = v; preview(); } });
      if (!hasHue) { hue.classList.add('off'); hue.inert = true; }
      $('[data-slot=hue-toggle]', p).replaceWith(toggle({ checked: hasHue, label: t("Couleur d'accent personnalisée"), sub: t('Remplace la couleur principale du thème'), onChange: on => {
        hue.classList.toggle('off', !on); hue.inert = !on;
        if (on) { draft.theme.hue = 260; hue.setValue(260); } else draft.theme.hue = null;   // null: the server removes it
        preview();
      } }));
      $('[data-slot=hue]', p).replaceWith(hue);
      const ambSeg = choiceGrid({ value: resolveTheme(draft.theme).ambiance, label: t('Ambiance'), options: AMBIANCES, onChange: v => { draft.theme.ambiance = v; preview(); } });
      $('[data-slot=amb]', p).replaceWith(ambSeg);
      $('[data-slot=motion]', p).replaceWith(segmented({ value: draft.theme.motion || 'full', label: t('Animations'), options: [{ value: 'full', label: t('Complètes'), icon: 'sparkle' }, { value: 'calm', label: t('Calmes'), icon: 'feather' }], onChange: v => { draft.theme.motion = v; preview(); } }));
      $('[data-slot=perf]', p).replaceWith(segmented({ value: perfMode(), label: t('Rendu'), options: [{ value: 'auto', label: t('Automatique'), icon: 'gauge' }, { value: 'lite', label: t('Léger'), icon: 'feather' }, { value: 'full', label: t('Complet'), icon: 'sparkle' }], onChange: v => { state.ui.perf = v; saveUi(); applyPerf(); } }));
      return p;
    },
    // Remote access and paired devices. Not part of the draft: each change is sent at once, and it is for the whole deck.
    devices() {
      if (onDevice()) {
        // On a paired device: who it is, and the way out. Devices are managed on the computer only.
        const p = h(`<div class="tab-pane">
          <div class="field"><span class="field-label">${t('Cet appareil')}</span>
            <p class="this-device">${ico('device-mobile')} <b></b></p>
            <span class="help">${t("Cet appareil reste appairé après une déconnexion. Pour le retirer, ouvrez ces réglages sur l'ordinateur.")}</span></div>
          <div class="this-device-acts">${inShell ? `<button type="button" class="btn sm" data-a="switch">${ico('swap')} ${t("Changer d'ordinateur")}</button>` : ''}<button type="button" class="btn sm" data-a="signout">${ico('sign-out')} ${t('Se déconnecter')}</button></div>
        </div>`);
        $('.this-device b', p).textContent = state.info.device.name;
        if (following()) $('.field', p).append(h(`<span class="help">${t("Accès : Suivi. Vous lisez les sessions, écrivez à Claude et répondez à ses questions. Les validations se font sur l'ordinateur.")}</span>`));
        if (inShell) $('[data-a=switch]', p).onclick = () => toShell('switch');
        $('[data-a=signout]', p).onclick = () => api('POST', '/api/auth/signout').catch(() => {}).then(() => { signedOutShown = true; if (inShell) toShell('out'); else location.reload(); });
        return p;
      }
      const p = h(`<div class="tab-pane">
        <div class="field" data-slot="remote"><p class="mcp-load">${ico('circle-notch')} ${t('Chargement…')}</p></div>
        <div class="remote-sub" hidden>
          <div class="field"><span class="field-label">${t('Adresse de cet ordinateur')}</span><div class="remote-addr"></div>
            <span class="help">${t("La connexion n'est pas chiffrée (HTTP). Activez l'accès à distance sur un réseau de confiance, ou passez par un réseau privé chiffré.")}</span></div>
          <div class="field"><span class="field-label">${t('Port')}</span><input class="field-input remote-port" inputmode="numeric" autocomplete="off" spellcheck="false" aria-label="${t('Port')}"></div>
          <div class="field" data-slot="awake"></div>
        </div>
        <div class="field"><span class="field-label">${t('Appareils appairés')}</span><div class="mcp-list dev-list"></div>
          <div><button type="button" class="btn sm" data-a="pair" disabled>${ico('qr-code')} ${t('Appairer un appareil')}</button></div>
          <span class="help">${t("Suivi : lire les sessions, écrire à Claude et répondre à ses demandes. Complet : tout, comme sur cet ordinateur. Ces réglages valent pour toutes les organisations.")}</span></div>
      </div>`);
      const list = $('.dev-list', p), sub = $('.remote-sub', p), addr = $('.remote-addr', p), port = $('.remote-port', p), pairBtn = $('[data-a=pair]', p);
      const day = at => new Date(at).toLocaleDateString(document.documentElement.lang || undefined, { day: 'numeric', month: 'short', year: 'numeric' });
      const fail = e => toast(e.message, 'error');
      let built = false;
      const setRemote = patch => api('PUT', '/api/auth/remote', patch).then(r => paintRemote(r.remote)).catch(e => { fail(e); load(); });
      function paintRemote(r) {
        if (!built) {
          built = true;
          const slot = $('[data-slot=remote]', p); slot.innerHTML = '';
          if (r.available) slot.append(toggle({ checked: r.enabled, label: t('Accès à distance'), sub: t('Vos appareils appairés peuvent ouvrir ce deck depuis le réseau.'), onChange: v => setRemote({ enabled: v }) }));
          else slot.append(h(`<span class="help">${t("L'accès à distance est désactivé sur ce serveur (REMOTE_AUTH=off).")}</span>`));
          if (r.canStayAwake) $('[data-slot=awake]', p).append(toggle({ checked: r.awake, label: t("Garder l'ordinateur éveillé"), sub: t("L'ordinateur ne se met pas en veille tant que l'accès à distance est actif."), onChange: v => setRemote({ awake: v }) }));
          port.onchange = () => setRemote({ port: Number(port.value) });
        }
        sub.hidden = !r.enabled;
        if (document.activeElement !== port) port.value = r.port;
        const err = r.error === 'port-used' ? t('Ce port est déjà utilisé par un autre programme. Choisissez-en un autre.') : r.error === 'port-refused' ? t('Le système refuse ce port. Choisissez-en un autre.') : r.error;
        addr.innerHTML = err ? `<span class="remote-err">${ico('warning')} ${esc(err)}</span>`
          : r.addresses.length ? r.addresses.map(a => `<code>${esc(a)}</code>`).join('') : `<span class="remote-err">${ico('warning')} ${t('Aucun réseau trouvé. Connectez cet ordinateur à un réseau.')}</span>`;
        pairBtn.disabled = !(r.enabled && r.listening && r.addresses.length);
      }
      function paintDevices(devices, waiting = []) {
        list.innerHTML = '';
        for (const w of waiting) {
          const row = h(`<div class="mcp-row dev-row" data-s="warn"><span class="mcp-dot"></span><div class="dev-main"><b></b><small>${t('Nouvel appareil')}</small></div><button type="button" class="btn sm accent">${t('Accepter')}</button></div>`);
          $('b', row).textContent = w.name;
          $('button', row).onclick = () => { pairCards.get(w.id)?.(); pairCard(w); };   // the card again, with its six digits
          list.append(row);
        }
        if (!devices.length && !waiting.length) list.append(h(`<p class="mcp-load">${t('Aucun appareil appairé.')}</p>`));
        for (const d of devices) {
          const row = h(`<div class="mcp-row dev-row" data-s="${d.online ? 'ok' : ''}"><span class="mcp-dot" data-tip="${d.online ? t('Connecté') : t('Hors ligne')}"></span>
            <div class="dev-main"><input class="dev-name" autocomplete="off" spellcheck="false" maxlength="60" aria-label="${t("Nom de l'appareil")}">
              <small>${t('Appairé le {date}', { date: esc(day(d.createdAt)) })}${d.lastSeen ? ` · ${t('Dernière connexion le {date}', { date: esc(day(d.lastSeen)) })}` : ''}</small></div>
            <span data-slot="access"></span><button type="button" class="ibtn sm" data-a="remove" aria-label="${t('Retirer cet appareil')}" data-tip="${t('Retirer cet appareil')}">${ico('trash')}</button></div>`);
          const name = $('.dev-name', row); name.value = d.name;
          name.onchange = () => api('PATCH', `/api/auth/devices/${d.id}`, { name: name.value }).then(r => { d.name = name.value = r.device.name; }).catch(e => { name.value = d.name; fail(e); });
          name.onkeydown = e => { if (e.key === 'Enter') name.blur(); };
          // Full access opens the terminal, the settings and the files to this device: the computer asks first.
          $('[data-slot=access]', row).replaceWith(dropdown({ value: d.access, className: 'compact dev-access', label: t("Accès de {name}", { name: d.name }), options: [{ value: 'follow', label: t("Suivi") }, { value: 'full', label: t('Accès complet') }],
            onChange: async v => {
              if (v === 'full' && !(await confirmBox({ title: t("Donner l'accès complet à {name} ?", { name: d.name }), text: t("Cet appareil pourra ouvrir un terminal, changer les réglages et modifier des fichiers sur cet ordinateur."), ok: t("Donner l'accès complet"), danger: true, icon: 'device-mobile' }))) return load();
              api('PATCH', `/api/auth/devices/${d.id}`, { access: v }).then(load).catch(e => { fail(e); load(); });
            } }));
          $('[data-a=remove]', row).onclick = async () => {
            if (!(await confirmBox({ title: t('Retirer {name} ?', { name: d.name }), text: t('Cet appareil est déconnecté tout de suite. Pour revenir, il doit être appairé de nouveau.'), ok: t('Retirer'), danger: true, icon: 'device-mobile-slash' }))) return;
            api('DELETE', `/api/auth/devices/${d.id}`).then(load).catch(fail);
          };
          list.append(row);
        }
      }
      const load = () => api('GET', '/api/auth/devices').then(r => { if (p.isConnected || !built) { paintRemote(r.remote); paintDevices(r.devices, r.waiting); } return r; }).catch(fail);
      pairBtn.onclick = () => pairDialog(load);
      load();
      return p;
    },
    alerts() {
      const p = h(`<div class="tab-pane">
        <div class="field" data-slot="master"></div>
        <div class="sound-sub">
          <div class="field"><span class="field-label">${t('Style de son')}</span><div class="sound-grid"></div></div>
          <div class="field"><span class="field-label sound-vol-label">${t('Volume')} <b></b></span><div data-slot="vol"></div></div>
          <div class="field"><span class="field-label">${t('Quand jouer un son')}</span><div class="sound-events"></div></div>
        </div>
        <div class="field sound-notify"><div data-slot="notify"></div><span class="help">${t('Ce réglage vaut pour toutes les organisations.')}</span></div>
      </div>`);
      const snd = draft.sound;
      const sub = $('.sound-sub', p);
      const paintSub = () => { sub.classList.toggle('off', !snd.enabled); sub.inert = !snd.enabled; };
      $('[data-slot=master]', p).replaceWith(toggle({ checked: snd.enabled, label: t('Sons de cette organisation'), sub: t('Quand une session attend, termine ou échoue'), onChange: v => {
        snd.enabled = v; paintSub();
        if (v) chime('done', o, { preview: true });
      } }));
      const grid = $('.sound-grid', p);
      const paintCards = () => $$('.sound-card', grid).forEach(c => { const on = c.dataset.k === snd.pack; c.classList.toggle('on', on); c.setAttribute('aria-pressed', on); $('.nm i', c).className = on ? 'ph-fill ph-check-circle' : 'ph'; });
      for (const [k, pk] of Object.entries(SOUND_PACKS)) {
        const card = h(`<button type="button" class="sound-card" data-k="${k}" aria-label="${esc(t('Son {name}', { name: pk.name }))}">
          <div class="pv">${ico(pk.icon)}<span class="bars">${pk.bars.map((v, i) => `<b style="--h:${v};--i:${i}"></b>`).join('')}</span></div>
          <div class="nm"><span>${esc(pk.name)}</span><i class="ph"></i></div></button>`);
        card.onclick = () => {
          snd.pack = k; paintCards();
          chime('done', o, { preview: true });
          card.classList.remove('playing'); void card.offsetWidth; card.classList.add('playing');
          setTimeout(() => card.classList.remove('playing'), 700);
        };
        grid.append(card);
      }
      paintCards();
      const volText = v => pctTxt(v);
      const volLabel = $('.sound-vol-label b', p);
      volLabel.textContent = volText(Math.round(snd.volume * 100));
      const previewVol = debounce(() => chime('done', o, { preview: true }), 260);
      $('[data-slot=vol]', p).replaceWith(rangeSlider({ value: Math.round(snd.volume * 100), min: 0, max: 100, step: 5, label: t('Volume'), format: volText, onChange: v => {
        snd.volume = v / 100; volLabel.textContent = volText(v); previewVol();
      } }));
      const events = [
        ['waiting', t('Session en attente'), t('Elle attend votre réponse')],
        ['done', t('Session terminée'), t('Elle a fini sa réponse')],
        ['error', t('Erreur'), t('Une session a échoué')],
        ['switch', t("Arrivée dans l'organisation"), t('Quand vous passez à celle-ci')],
      ];
      const list = $('.sound-events', p);
      for (const [k, label, hint] of events) {
        const row = h(`<div class="sound-event"><button type="button" class="ibtn sm" data-tip="${t('Écouter')}" aria-label="${esc(t('Écouter : {name}', { name: label }))}">${ico('play', 'fill')}</button></div>`);
        row.prepend(toggle({ checked: snd.events[k], label, sub: hint, onChange: v => { snd.events[k] = v; } }));
        $('.ibtn', row).onclick = () => chime(k, o, { preview: true });
        list.append(row);
      }
      paintSub();
      $('[data-slot=notify]', p).replaceWith(toggle({ checked: state.ui.notify, label: t('Notifications du système'), sub: t("Quand l'onglet du deck est en arrière-plan"), onChange: async v => {
        if (v && 'Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
        state.ui.notify = v && 'Notification' in window && Notification.permission === 'granted';
        if (v && !state.ui.notify) toast(t('Le navigateur refuse les notifications pour ce site.'), 'error');
        saveUi();
      } }));
      return p;
    },
  };
  function show(id) {
    $$('button', nav).forEach(b => b.classList.toggle('on', b.dataset.t === id));
    body.innerHTML = '';
    body.append(panes[id]());
  }
  show(following() ? 'devices' : tab);
  if (following()) $('footer [data-a=cancel]', el).textContent = t('Fermer');   // nothing to save here

  async function save(closeAfter = true) {
    const patch = { name: draft.name.trim() || o.name, icon: draft.icon, root: draft.root, auth: draft.auth, configDir: draft.configDir.trim(), cerebro: draft.cerebro, currency: draft.currency, context: draft.context, editor: draft.editor.kind === 'custom' ? { kind: 'custom', template: draft.editor.template.trim() } : { kind: draft.editor.kind }, browser: draft.browser.id || draft.browser.newWindow ? { ...draft.browser } : null, theme: draft.theme, sound: draft.sound, worktree: draft.worktree, prompts: draft.prompts, ...levelPatch(draft.lv), envs: envsPatch(draft.envs), ...secrets };
    const r = await api('PATCH', `/api/orgs/${o.id}`, patch);
    if (JSON.stringify(sharedPrompts) !== sharedBefore) { state.prompts = (await api('PUT', '/api/prompts', { prompts: sharedPrompts })).prompts; sharedBefore = JSON.stringify(sharedPrompts); }
    modelLists.delete(o.id);
    upsertOrg(r); refreshPrivacy();
    for (const k of Object.keys(secrets)) delete secrets[k];
    if (closeAfter) { saved = true; close(); applyTheme(r.theme); renderAll(); repaintMoney(); toast(t('{name} est enregistrée.', { name: r.name }), 'info', 'check-circle'); }
  }
  $('[data-a=save]', el).onclick = () => save().catch(e => toast(e.message, 'error'));
  $('[data-a=cancel]', el).onclick = close;
  const del = $('[data-a=delete]', el);
  if (del) del.onclick = async () => {
    // The sessions of the organization and of its spaces are closed with it: say how many before the user accepts.
    const n = orgSessions(o.id).length;
    const text = !n ? t('Les espaces de cette organisation disparaissent.')
      : many(n) ? t('Cette organisation a {n} sessions. Elles sont fermées et retirées du deck, avec les espaces. Les fichiers des projets restent en place.', { n })
        : t('Cette organisation a 1 session. Elle est fermée et retirée du deck, avec les espaces. Les fichiers des projets restent en place.');
    // Every terminal of the organization, of its spaces and of its sessions stops with it.
    const procs = procList(tm => tm.owner.orgId === o.id);
    const more = !procs.length ? '' : ' ' + (procs.length > 1 ? t('{n} processus tournent dans les terminaux de cette organisation. Ils sont arrêtés avec elle.', { n: procs.length }) : t('1 processus tourne dans un terminal de cette organisation. Il est arrêté avec elle.'));
    if (!(await confirmBox({ title: t('Supprimer « {name} » ?', { name: o.name }), text: text + more, ok: n ? t('Tout supprimer') : t('Supprimer'), danger: true, icon: 'trash', detail: procs.length ? procListEl(procs, { where: true }) : null }))) return;
    try {
      await api('DELETE', `/api/orgs/${o.id}${n ? '?sessions=1' : ''}`);
      for (const x of orgSessions(o.id)) state.sessions.delete(x.id);
      state.orgs = state.orgs.filter(x => x.id !== o.id);
      delete state.ui.orgs[o.id];
      saved = true; close();
      state.ui.activeOrg = state.orgs[0].id; saveUi();
      applyTheme(activeOrg().theme); renderAll(true);
    } catch (e) { toast(e.message, 'error'); }
  };
}

// ---------- Palette ----------

function palette() {
  if ($('.scrim.palette:not(.closing)')) return $('.scrim.palette input')?.focus();
  const inner = h(`<div style="display:contents"><div class="palette-input">${ico('magnifying-glass')}<input placeholder="${t('Rechercher')}…" aria-label="${t('Session, organisation, espace ou action…')}" autocomplete="off"></div><div class="items" role="listbox"></div></div>`);
  const { el, close } = dialog(inner, { scrimClass: 'palette' });
  const input = $('input', el), box = $('.items', el);
  let sel = 0, items = [];
  const actions = [
    { t: t('Nouvelle session'), keys: sc('newSession'), ic: ico('plus'), run: () => newSessionDialog() },
    { t: t('Nouvel espace'), ic: ico('squares-four'), run: newBoard },
    { t: t('Réglages de « {name} »', { name: board().name }), ic: ico('sliders-horizontal'), run: () => spaceDialog(board()) },
    ...folderItems(activeOrg()).map(i => ({ t: `${i.label} (${activeOrg().name})`, ic: `<i class="${i.icon}"></i>`, run: i.run })),
    ...(cerebroOn(activeOrg()) ? [{ t: t("Cerebro, le cerveau de l'organisation"), keys: sc('cerebro'), ic: ico('brain'), run: () => openCerebro() }] : []),
    { t: t('Bibliothèque de prompts'), keys: sc('prompts'), ic: ico('books'), run: openPrompts },
    { t: t("Statistiques de l'organisation"), keys: sc('stats'), ic: ico('chart-line-up'), run: () => { closeGitView(); closeEditor(); closeFolderTerminal(); openStats(null, 'org'); } },
    ...(following() ? [] : [{ t: t("Statistiques de l'application"), ic: ico('chart-line-up'), run: () => { closeGitView(); closeEditor(); closeFolderTerminal(); openStats(null, 'all'); } }]),
    { t: t('Nouvelle organisation'), ic: ico('plus-circle'), run: createOrg },
    { t: t('À vous de jouer'), keys: sc('inbox'), ic: ico('bell-ringing'), run: () => openInbox($('#radar')) },
    { t: t('Aller à la prochaine session qui attend'), keys: sc('jump'), ic: ico('bell-ringing'), run: () => jumpTo('waiting') },
    { t: t('Réglages de « {name} »', { name: activeOrg().name }), ic: ico('gear-six'), run: () => settingsDialog() },
    ...(following() ? [] : [{ t: t("Réglages de l'application"), keys: sc('appSettings'), ic: ico('app-window'), run: () => appSettingsDialog() }]),
    { t: t('Changer le thème'), ic: ico('palette'), run: () => settingsDialog({ tab: 'theme' }) },
    ...(canUpdate() ? [{ t: t('Rechercher une mise à jour'), ic: ico('arrow-circle-up'), run: () => checkUpdate({ manual: true }) }] : []),
    ...(following() ? [] : [{ t: t("Langue de l'interface"), ic: ico('translate'), run: () => appSettingsDialog({ tab: 'general' }) }]),
    ...LAYOUTS.filter(l => l.cols <= maxCols()).map(l => ({ t: t('Disposition : {n} panneaux ({cols} × {rows})', { n: l.cols * l.rows, cols: l.cols, rows: l.rows }), ic: layoutIcon(l), run: () => setLayout(l.id) })),
  ];
  const render = () => {
    const q = input.value.trim().toLowerCase();
    const a = activeOrg().id;
    const sessions = [...state.sessions.values()].sort((x, y) => (x.orgId === a ? 0 : 1) - (y.orgId === a ? 0 : 1) || y.updatedAt - x.updatedAt)
      .map(s => ({ g: t('Sessions'), t: s.title, k: s.orgId === a ? s.project : `${org(s.orgId)?.name} / ${s.project}`, ic: `<span class="orb" data-s="${status(s)}"></span>`, run: () => openSession(s.id) }));
    const orgs = state.orgs.map(o => ({ g: t('Organisations'), t: o.name, k: o.id === a ? t('actuelle') : '', ic: miniTile(o, 'width:22px;height:22px;font-size:12px;border-radius:7px'), run: () => switchOrg(o.id) }));
    const boards = orgUi().boards.map(b => ({ g: t('Espaces'), t: b.name, ic: ico('squares-four'), run: () => selectBoard(b.id) }));
    items = [...sessions, ...orgs, ...boards, ...actions.map(x => ({ ...x, g: t('Actions') }))].filter(i => !q || (i.t + ' ' + (i.k || keyText(i.keys))).toLowerCase().includes(q)).slice(0, 40);
    sel = Math.min(sel, Math.max(items.length - 1, 0));
    box.innerHTML = items.length ? '' : `<p class="empty">${t('Aucun résultat.')}</p>`;
    let g = null;
    items.forEach((it, i) => {
      if (it.g !== g) { g = it.g; box.append(h(`<div class="section">${esc(g)}</div>`)); }
      const row = h(`<div class="item ${i === sel ? 'sel' : ''}" role="option"><span class="ic">${it.ic}</span><span class="t">${esc(it.t)}</span><span class="k">${it.keys ? kbd(it.keys) : esc(it.k || '')}</span></div>`);
      row.onmousemove = () => { if (sel !== i) { $('.item.sel', box)?.classList.remove('sel'); row.classList.add('sel'); sel = i; } };
      row.onclick = () => { close(); it.run(); };
      box.append(row);
    });
    $('.item.sel', box)?.scrollIntoView({ block: 'nearest' });
  };
  input.oninput = () => { sel = 0; render(); };
  input.onkeydown = e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(sel + 1, items.length - 1); render(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(sel - 1, 0); render(); }
    if (e.key === 'Enter' && items[sel]) { close(); items[sel].run(); }
  };
  render();
  setTimeout(() => input.focus(), 30);
}

// ---------- Shortcuts ----------

// Organization 1 to 9: Option+Command+digit on a Mac, Ctrl+Shift+digit elsewhere. Alt alone types characters on a
// Mac (Option+1 is "¡"), and Ctrl+Alt is AltGr on many keyboards (AltGr+3 is "#" on a French one).
const ORG_KEYS = isMac ? 'alt+mod+1…9' : 'mod+shift+1…9';
const orgKey = e => /^Digit[1-9]$/.test(e.code) && (isMac
  ? e.metaKey && e.altKey && !e.ctrlKey && !e.shiftKey
  : e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey);

document.addEventListener('keydown', e => {
  if (!state.ui) return;
  const mod = isMac ? e.metaKey : e.ctrlKey;
  // Each shortcut takes its exact keys: Cmd+Shift+B (Chrome's bookmarks bar) is not Cmd+B, Cmd+Alt+B not Alt+B.
  // The keys of each action come from the list the user may change (shortcuts.js).
  if (e.target.closest?.('.sc-rec')) return;   // a shortcut being recorded in the settings
  const typing = !!e.target.closest?.('input, textarea, [contenteditable=true]');
  if (hit(e, 'palette')) { e.preventDefault(); palette(); }
  else if (hit(e, 'jump')) { e.preventDefault(); jumpTo([...state.sessions.values()].some(s => status(s) === 'waiting') ? 'waiting' : 'unread'); }
  else if (hit(e, 'inbox')) { e.preventDefault(); openInbox($('#radar')); }
  else if (hit(e, 'rail')) { e.preventDefault(); toggleRail(); }
  else if (hit(e, 'appSettings')) { e.preventDefault(); appSettingsDialog(); }
  else if (hit(e, 'lock')) { if (lockAvailable()) { e.preventDefault(); lockNow(); } }
  else if ((hit(e, 'paneLeft') || hit(e, 'paneRight')) && !typing) { const id = board().panes[orgUi().focus]; if (id) { e.preventDefault(); shiftPane(id, hit(e, 'paneLeft') ? -1 : 1); } }
  else if (hit(e, 'newSession')) { e.preventDefault(); newSessionDialog(); }
  else if (hit(e, 'cerebro')) { if (cerebroOn(activeOrg())) { e.preventDefault(); toggleCerebro(); } }
  else if (hit(e, 'prompts')) { e.preventDefault(); openPrompts(); }
  else if (hit(e, 'stats')) { e.preventDefault(); closeGitView(); closeEditor(); closeFolderTerminal(); statsOpen() ? closeStats() : openStats(null, 'org'); }
  else if (termKey(e)) { const id = board().panes[orgUi().focus]; if (id && state.sessions.get(id) && !statsOpen() && !gitOpen() && !editorOpen() && !folderTerminalOpen()) { e.preventDefault(); toggleTerminal(id); } }
  else if (hit(e, 'editor')) { const id = board().panes[orgUi().focus]; if (editorOpen()) { e.preventDefault(); requestClose(); } else if (id && state.sessions.get(id)) { e.preventDefault(); openEditor(id); } }
  else if (hit(e, 'browser')) { const s = state.sessions.get(board().panes[orgUi().focus]); e.preventDefault(); browserButton(s?.orgId || activeOrg().id, s ? s.spaceId : board().id); }
  else if (hit(e, 'git')) { const id = board().panes[orgUi().focus]; if (id && state.sessions.get(id)?.git) { e.preventDefault(); gitOpen() ? closeGitView() : openGitView(id); } }
  else if (orgKey(e)) { const o = state.orgs[+e.code.slice(5) - 1]; if (o) { e.preventDefault(); switchOrg(o.id); } }
  else if (mod && /^[1-9]$/.test(e.key)) {
    const idx = +e.key - 1;
    if (idx < board().panes.length) { e.preventDefault(); focusPane(idx); $(`.pane[data-idx="${idx}"] .composer textarea`)?.focus(); }
  }
});

addEventListener('resize', debounce(() => { if (state.ui && !isDrawerMode()) closeDrawer(); if (state.ui) { renderTop(); if (state.ui.railWidth) setRailWidth(state.ui.railWidth, false); } }, 120));
// The stage changes size with the window and with the rail: refit the grid each time.
new ResizeObserver(debounce(() => { if (state.ui) { renderLayoutPick(); applyGrid(); } }, 60)).observe($('#stage'));

// ---------- Boot ----------

// The static markup of index.html is French. Its attributes and the one label are translated here;
// the French text doubles as the key, so an attribute is looked up as it is written.
function localizeStatic() {
  if (lang() === 'fr') return;
  for (const attr of ['aria-label', 'data-tip', 'placeholder']) for (const el of $$(`[${attr}]`)) el.setAttribute(attr, t(el.getAttribute(attr)));
  const nw = $('#newSession span'); if (nw) nw.textContent = t('Nouvelle');
}

async function boot() {
  localizeStatic();
  const sub = $('#bootSub');
  const started = performance.now();
  scramble(sub, t('Connexion au moteur Claude Code'), 700);
  initLock({ h, ico, state, toast, dialog, dropdown, toggle, copyText, presenceProof });
  await lockGate();   // locked: the lock screen first, nothing of the deck is read before it opens
  const [info, ui] = await Promise.all([api('GET', '/api/info'), api('GET', '/api/ui').catch(() => ({}))]);
  state.info = info;
  if (!info.device) api('GET', '/api/auth/waiting').then(r => onPairing(r.waiting)).catch(() => {});
  state.prompts = info.prompts || [];
  state.app = info.app || {};
  setCustom(state.app.keys); paintShortcuts();
  document.documentElement.toggleAttribute('data-follow', following());   // work.css hides what this device may not do
  state.orgs = info.orgs;
  const local = JSON.parse(localStorage.getItem('deck.ui') || 'null');
  let u = ui && Object.keys(ui).length ? ui : (local || {});
  if (u.boards && !u.orgs) u = { sound: u.sound, notify: u.notify, railHidden: u.railHidden, orgs: { [info.orgs[0].id]: { boards: u.boards, active: u.active, focus: u.focus, closed: u.closed } } };  // old format
  state.ui = { sound: true, notify: false, railHidden: false, ...u, orgs: u.orgs || {} };
  if (!org(state.ui.activeOrg)) state.ui.activeOrg = info.orgs[0].id;
  info.orgs.forEach(learnSpaces);
  applyTheme(activeOrg().theme);
  applyPerf();
  setTimeout(() => scramble(sub, activeOrg().name, 450), 450);

  $('#app').classList.toggle('rail-collapsed', !!state.ui.railHidden);
  $('#toggleRail').onclick = toggleRail;
  $('#railFilter').oninput = renderRail;
  $('#newSession').onclick = () => newSessionDialog();
  $('#openPalette').onclick = palette;
  $('#procChip').onclick = () => openProcs($('#procChip'));
  $('#railProcs').onclick = () => { closeDrawer(); if (!procPop) openProcs($('#toggleRail')); };
  $('#openSettings').onclick = () => settingsDialog();
  $('#appMenu').onclick = () => following() ? toast(t("Cet appareil suit seulement les sessions. Donnez-lui l'accès complet sur l'ordinateur : Réglages, Appareils."), 'error') : openAppMenu();
  $('#orgSwitch').onclick = () => $('#orgSwitch').classList.contains('open') ? closePopover() : openOrgMenu();
  $('#quota').onclick = () => $('#quota').classList.contains('open') ? closePopover() : openQuota();
  $('#openCerebro').onclick = toggleCerebro;
  $('#openPrompts').onclick = openPrompts;
  $('#openStats').onclick = () => { closeGitView(); closeEditor(); closeFolderTerminal(); statsOpen() ? closeStats() : openStats(null, 'org'); };
  initTerminal({ h, esc, ico, state, saveUi, motionOn, confirmBox, procDur, beforeView: () => { if (statsOpen()) closeStats(); closeCerebro(); closeGitView(); closeEditor(); closePopover(); } });
  initRailGrip();
  // Desktop app: files dropped on the window come with their real path (desktop.js). The pane under the pointer takes them.
  addEventListener('marcel:drop-paths', e => {
    const { paths, x, y } = e.detail || {};
    $$('.pane.drop-files').forEach(p => p.classList.remove('drop-files'));
    const pane = document.elementFromPoint(x, y)?.closest('.pane[data-sid]') || $('.pane.focused[data-sid]');
    const ta = pane && $('.composer textarea', pane);
    if (ta && Array.isArray(paths)) insertRefs(ta, paths.map(String));
  });
  addEventListener('marcel:drag-over', e => {
    const { x, y } = e.detail || {};
    const pane = document.elementFromPoint(x, y)?.closest('.pane[data-sid]');
    $$('.pane.drop-files').forEach(p => { if (p !== pane) p.classList.remove('drop-files'); });
    pane?.classList.add('drop-files');
  });
  addEventListener('marcel:drag-leave', () => $$('.pane.drop-files').forEach(p => p.classList.remove('drop-files')));
  // Desktop app: it opens web links and the links of known code editors only.
  addEventListener('marcel:open-refused', e => toast(t("L'app de bureau n'ouvre pas les liens « {scheme} ».", { scheme: String(e.detail?.scheme || '').slice(0, 30) }), 'error'));
  initLocal({ h, esc, ico, api, state, toast, dialog, confirmBox, dropdown, segmented, toggle, send, popover, closePopover, following });
  initPrivacy({ h, esc, ico, api, state, toast, askAppCode, popover, closePopover, dialog, confirmBox, dropdown, segmented, toggle, following, send, copyable, isPending, closeCard });
  initLevels({ h, esc, ico, api, state, dropdown, segmented, toggle, effortMeter, effortLabel, modelOptions, modelName, modelsNow, loadModels, MODES, CLAUDE_LANGS });
  initWork({ h, esc, ico, uid, api, state, org, toast, popover, closePopover, confirmBox, segmented, toggle, miniTile, shortPath, procDur, openSession, dialog, following, upsertOrg, boardOfSession, askCard: ev => askCardOf(ev)(null, ev, true) });
  initUpdate({ h, ico, dialog, toast, runningCount: () => [...state.sessions.values()].filter(s => s.status === 'running').length, procCount: () => procList().length });
  initGit({ copyText, openEditor, newSession: cwd => { closeGitView(); newSessionDialog({ cwd }); }, h, esc, ico, api, state, status, toast, popover, branchGuard, segmented, dropdown, toggle, openMenu, confirmBox, dialog, openWeb, shortPath, saveUi, visibleSessions: () => [...visibleIds()], beforeView: () => { if (statsOpen()) closeStats(); closeCerebro(); closeEditor(); closeFolderTerminal(); closePopover(); } });
  initEditor({ h, esc, ico, api, state, toast, confirmBox, openGitView, beforeView: () => { if (statsOpen()) closeStats(); closeCerebro(); closeGitView(); closeFolderTerminal(); closePopover(); } });
  initCerebro({
    h, esc, ico, api, state, activeOrg, saveUi, toast, dialog, dropdown, segmented, toggle, openMenu, confirmBox, motionOn,
    beforeView: () => { if (statsOpen()) closeStats(); closeGitView(); closeEditor(); closeFolderTerminal(); closePopover(); },
    markButton: on => { $('#openCerebro').classList.toggle('on', on); $('#openCerebro').setAttribute('aria-pressed', on); },
  });
  initStats({
    h, esc, ico, api, state, org, activeOrg, status, saveUi, toast, dialog, dropdown, segmented, md, shortPath, beforeView: closeCerebro, miniTile, onLimits,
    money, fmtTok, costText, planOrg, planTip: PLAN_TIP, currency, CURRENCIES, modelName, modelLabel, effortLabel,
    // The model and the effort a session works with: its own, else those of its space, organization or application.
    agentOf: s => ({ model: valueOf(sessionChain(s), 'model') || '', effort: valueOf(sessionChain(s), 'effort') || '' }),
    openSession: id => openSession(id),
    markStatsButton: on => { $('#openStats').classList.toggle('on', on); $('#openStats').setAttribute('aria-pressed', on); },
  });
  loadRates();

  // Sessions arrive by WebSocket; wait for the first list before the first render.
  await new Promise(resolve => {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.type === 'sessions') { state.sessions = new Map(m.sessions.map(s => [s.id, s])); for (const s of m.sessions) state.prev.set(s.id, status(s)); ws.close(); resolve(); } };
    ws.onerror = () => resolve();
    setTimeout(resolve, 3000);
  });
  await wait(Math.max(0, 1000 - (performance.now() - started)));
  adoptSessions();
  loadBrowsers();
  renderOrgSwitch(); paintQuota(false); renderTop(); renderRail();
  $('#boot').classList.add('gone');
  setTimeout(() => $('#boot')?.remove(), 700);
  renderStage(true);
  connect();
  // In the mobile app: the way back to the list of computers, at the foot of the session list.
  if (inShell) {
    const sw = h(`<button type="button" class="rail-switch">${ico('swap')}<span>${t("Changer d'ordinateur")}</span>${ico('caret-right')}</button>`);
    sw.onclick = () => toShell('switch');
    $('#railFoot').before(sw);
    // The back button of Android (mobile/scripts/android-patch.mjs) asks this first. It closes the top layer:
    // a menu, a dialog, the drawer. False when nothing is open: the app then goes to the background.
    window.__marcelDeckBack = () => {
      if (openPop) { closePopover(); return true; }
      const top = $$('.scrim:not(.closing)').at(-1);
      if (top?.closeDialog) { top.closeDialog(); return true; }
      if ($('#app').classList.contains('drawer-open')) { closeDrawer(); return true; }
      return false;
    };
  }
  // A phone opens on the session that waits for an answer.
  if (onDevice() && innerWidth <= 760 && [...state.sessions.values()].some(s => status(s) === 'waiting')) jumpTo('waiting');
  setTimeout(measurePerf, 2500);   // the entrance is over
}
boot().catch(e => { $('#bootSub').textContent = t('Impossible de joindre le serveur : {message}', { message: e.message }); });
