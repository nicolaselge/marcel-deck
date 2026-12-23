// Marcel Deck — Cerebro view: the brain of the active organization (plus the shared profile) as a constellation or a list,
// a note panel to read and edit, and the upkeep tools (to review, duplicates, purge, trash). No session, no token: it talks to /api/orgs/:id/brain.
// app.js passes its helpers in `x` (no globals shared between modules). Colours come from the theme variables only.

import { t, locale, many } from './i18n.js';

/** Same rule as the server and stats.js: Cerebro is one switch; older organizations only have `smartAgents`. */
export const cerebroOn = o => o?.cerebro?.on ?? (o?.smartAgents !== false);

let x;                 // helpers from app.js
let root = null;       // the open view, or null
let orgId = '';
let data = { notes: [], trash: [], proches: [], profil: { size: 0, max: 6000 } };
let loaded = false, failure = '';
let byId = new Map(), back = new Map(), slugs = new Map(), notesView = [];
let branch = 'all';    // all | profil | domaines | domaines/<d> | decisions | lecons | ressources | trash
let mode = 'map';      // map | list
let query = '';
let sortKey = 'recent';
let listLimit = 300;
let sel = null;        // id of the note shown in the panel; null = none
let draft = null, orig = '', tab = 'view', panelState = '';   // panelState: '' | 'gone' | 'stale'
let busy = false, panelError = '';
let pulseId = null, loadTimer = null, loadSeq = 0;
let maint = null;      // the open upkeep dialog: { render, close }
let view = { k: 1, tx: 0, ty: 0 }, fitK = 1, userMoved = false, glideRaf = 0;
let geo = null;        // layout of the constellation
let rovingId = null, tipTimer = 0, mapBuilt = false;
// d3 (force layout): loaded when the view opens. The stars move toward the place layout() gives them, so the map stays readable.
let d3 = null, d3p = null, sim = null, simNodes = [], starEls = [], prevPos = new Map(), bang = true, dragNode = null;
let liveTimer = 0, afterLoad = null;

const MAX_STARS = 600, STALE_DAYS = 180, MAX_BODY = 4000;
const DOMAIN_SLOTS = ['domaines/dev', 'domaines/design', 'domaines/business', 'domaines/3d', 'domaines/science', 'domaines/autre'];
const SLOTS = [...DOMAIN_SLOTS, 'decisions', 'lecons', 'ressources'];
const COLOR = {
  profil: 'var(--wait)', 'domaines/dev': 'var(--run)', 'domaines/design': 'var(--accent)', 'domaines/business': 'var(--done)',
  'domaines/3d': 'var(--accent2)', 'domaines/science': 'color-mix(in oklab, var(--accent) 50%, var(--err))', 'domaines/autre': 'var(--muted)',
  decisions: 'color-mix(in oklab, var(--wait) 60%, var(--err))', lecons: 'var(--err)', ressources: 'color-mix(in oklab, var(--run) 50%, var(--done))',
};
const NAME = {
  profil: t('Profil'), 'domaines/dev': t('Dev'), 'domaines/design': t('Design'), 'domaines/business': t('Business'), 'domaines/3d': t('3D'),
  'domaines/science': t('Science'), 'domaines/autre': t('Autre'), decisions: t('Décisions'), lecons: t('Leçons'), ressources: t('Ressources'),
  domaines: t('Domaines'), all: t('Toutes les notes'), trash: t('Corbeille'),
};
const ICON = { profil: 'user-circle', domaines: 'books', decisions: 'scales', lecons: 'lightbulb', ressources: 'toolbox', trash: 'trash', all: 'brain' };
const CONF = [{ value: 'haute', label: t('Haute') }, { value: 'moyenne', label: t('Moyenne') }, { value: 'faible', label: t('Faible') }];
const nameOf = b => NAME[b] || b;
const fullName = b => b.startsWith('domaines/') ? `${NAME.domaines} · ${NAME[b]}` : nameOf(b);

export function initCerebro(helpers) { x = helpers; }
export const cerebroViewOpen = () => !!root;

const $ = (s, r = root) => r?.querySelector(s);
const $$ = (s, r = root) => [...(r?.querySelectorAll(s) || [])];
const reduced = () => !x.motionOn();
const fmtN = n => Number(n || 0).toLocaleString(locale());
const plural = (n, one, other) => many(n) ? other : one;
const countText = n => t(plural(n, '{n} note', '{n} notes'), { n: fmtN(n) });
const narrow = () => (root?.clientWidth || innerWidth) < 760;
const sheet = () => narrow();

// ---------- Small helpers ----------

const strip = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const daysAgo = s => { const d = Date.parse(s); return Number.isFinite(d) ? (Date.now() - d) / 864e5 : 9999; };
const dateOf = s => { const d = new Date(s + 'T12:00:00'); return Number.isFinite(+d) ? new Intl.DateTimeFormat(locale(), { dateStyle: 'medium' }).format(d) : s || '—'; };
const rel = s => {
  const d = Math.round(daysAgo(s));
  if (d > 9000) return '—';
  const f = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' });
  return d < 1 ? f.format(0, 'day') : d < 31 ? f.format(-d, 'day') : d < 365 ? f.format(-Math.round(d / 30), 'month') : f.format(-Math.round(d / 365), 'year');
};
const hashSign = (a, b) => ((a.length * 31 + b.length * 17 + a.charCodeAt(a.length - 1) + b.charCodeAt(b.length - 1)) & 1) ? 1 : -1;

const SECRET = { 'API key': t('clé API'), 'GitHub token': t('jeton GitHub'), 'AWS key': t('clé AWS'), 'Slack token': t('jeton Slack'), 'private key': t('clé privée'), JWT: 'JWT', 'password or secret': t('mot de passe ou secret') };
/** The server speaks English: the sentences a person can meet are shown in the language of the interface. */
function explain(e) {
  const m = String(e?.message || e || '');
  let r;
  if ((r = /contains a secret \(([^)]+)\)/.exec(m))) return t('Refusé : la note semble contenir un secret ({quoi}). Retirez-le puis réessayez.', { quoi: SECRET[r[1]] || r[1] });
  if (/needs a title/.test(m)) return t('Il faut un titre.');
  if (/needs a body/.test(m)) return t('Il faut un texte.');
  if ((r = /too long \((\d+) characters/.exec(m))) return t('Texte trop long : {n} caractères, {max} au plus.', { n: fmtN(+r[1]), max: fmtN(MAX_BODY) });
  if (/already exists in this branch/.test(m)) return t('Une note porte déjà ce titre dans cette branche.');
  if (/merged note would be too long/.test(m)) return t('La note fusionnée serait trop longue : raccourcissez-en une d’abord.');
  if (/^No note/.test(m) || /No such note/.test(m)) return t('Cette note n’existe plus.');
  if (/Invalid branch/.test(m)) return t('Branche invalide.');
  return m || t('Une erreur est survenue.');
}

/** d3 is a classic script (its ESM build imports bare names): one tag, once. Without it the map stays still, nothing breaks. */
function loadD3() {
  if (d3) return Promise.resolve(d3);
  return d3p ||= new Promise((res, rej) => {
    const sc = document.createElement('script');
    sc.src = '/vendor/d3/d3.min.js'; sc.async = true;
    sc.onload = () => { d3 = window.d3 || null; d3 ? res(d3) : rej(new Error('d3')); };
    sc.onerror = () => { d3p = null; rej(new Error('d3')); };
    document.head.append(sc);
  });
}

// ---------- Data ----------

const base = () => `/api/orgs/${encodeURIComponent(orgId)}/brain`;

async function load() {
  const seq = ++loadSeq;
  try {
    const d = await x.api('GET', base());
    if (!root || seq !== loadSeq) return;
    data = d; failure = '';
  } catch (e) {
    if (!root || seq !== loadSeq) return;
    failure = e.message || t('Une erreur est survenue.');
  }
  loaded = true;
  index();
  paintAll();
  const f = afterLoad; afterLoad = null; f?.();
}
const refreshSoon = () => { clearTimeout(loadTimer); loadTimer = setTimeout(load, 120); };

function index() {
  byId = new Map(data.notes.map(n => [n.id, n]));
  back = new Map(); slugs = new Map();
  for (const n of data.notes) {
    n._hay = strip([n.titre, n.tags.join(' '), n.resume, n.id].join(' '));
    const s = n.id.slice(n.id.lastIndexOf('/') + 1);
    slugs.set(s, [...(slugs.get(s) || []), n.id]);
    for (const l of n.liens || []) back.set(l, [...(back.get(l) || []), n.id]);
  }
  notesView = data.notes;
}
const reviewReasons = n => {
  const r = [];
  if (n.confiance === 'faible') r.push('faible');
  if (n.a_verifier) r.push('verifier');
  if (daysAgo(n.maj || n.cree) > STALE_DAYS && n.vues <= 2) r.push('ancienne');
  return r;
};
const reviewList = () => data.notes.filter(n => reviewReasons(n).length);
const dupList = () => data.proches.filter(p => byId.has(p.a) && byId.has(p.b));
const REASON = { faible: t('Confiance faible'), verifier: t('À vérifier'), ancienne: t('Peu lue, ancienne') };
const inBranch = n => branch === 'all' || branch === 'trash' || n.branche === branch || (branch === 'domaines' && n.branche.startsWith('domaines/'));
const words = () => strip(query).split(/\s+/).filter(Boolean);
const matches = n => { const w = words(); return !w.length || w.every(s => n._hay.includes(s)); };

// ---------- Open and close ----------

export async function openCerebro() {
  if (root) return;
  x.beforeView();
  orgId = x.activeOrg().id;
  const saved = x.state.ui.cerebro?.mode;
  mode = saved === 'list' || saved === 'map' ? saved : innerWidth < 760 ? 'list' : 'map';   // a narrow screen opens the list
  branch = 'all'; query = ''; sel = null; draft = null; loaded = false; failure = ''; userMoved = false; mapBuilt = false; sortKey = 'recent'; listLimit = 300;
  bang = true; prevPos = new Map();
  loadD3().then(() => { if (root && !$('.cb-map').hidden && !sim) buildMap(); }).catch(() => {});
  data = { notes: [], trash: [], proches: [], profil: { size: 0, max: 6000 } };
  root = x.h(`<section class="cerebro" id="cerebroView" aria-label="${x.esc(t('Cerebro'))}">
    <header class="cb-head">
      <div class="cb-top">
        <div class="cb-ttl"><h1>${x.ico('brain', 'duotone')}<span>${t('Cerebro')}</span></h1><span class="cb-count" data-slot="count"></span></div>
        <div class="cb-gauge" data-slot="gauge" role="meter"></div>
        <button class="ibtn" data-a="guide" aria-label="${x.esc(t('Comment ça marche'))}" data-tip="${x.esc(t('Comment ça marche'))}">${x.ico('question')}</button>
        <button class="ibtn" data-a="close" aria-label="${x.esc(t('Revenir aux sessions'))}" data-tip="${x.esc(t('Revenir aux sessions'))}" data-kbd="esc">${x.ico('x')}</button>
      </div>
      <div class="cb-tools">
      <label class="cb-search">${x.ico('magnifying-glass')}<input type="text" data-a="q" autocomplete="off" spellcheck="false" placeholder="${x.esc(t('Chercher une note'))}" aria-label="${x.esc(t('Chercher une note'))}"><span class="cb-hits" data-slot="hits" aria-live="polite"></span><button type="button" class="ibtn sm" data-a="clearq" aria-label="${x.esc(t('Effacer la recherche'))}" hidden>${x.ico('x')}</button></label>
      <div class="cb-tg">
        <div data-slot="mode"></div>
        <button type="button" class="btn cb-maint" data-a="maint" aria-haspopup="menu" aria-label="${x.esc(t('Entretien'))}">${x.ico('wrench')}<span>${t('Entretien')}</span><b class="cb-badge" data-slot="badge" hidden></b></button>
        <button type="button" class="btn accent cb-new" data-a="new" aria-label="${x.esc(t('Nouvelle note'))}">${x.ico('plus')}<span>${t('Nouvelle note')}</span></button>
      </div>
      </div>
    </header>
    <div class="cb-body">
      <nav class="cb-rail" aria-label="${x.esc(t('Branches'))}"></nav>
      <main class="cb-centre">
        <div class="cb-map" hidden>
          <svg class="cb-svg" role="group" aria-label="${x.esc(t('Constellation des notes'))}"></svg>
          <div class="cb-tip" role="tooltip" hidden></div>
          <div class="cb-zoom" role="group" aria-label="${x.esc(t('Zoom'))}">
            <button type="button" class="ibtn" data-z="in" aria-label="${x.esc(t('Zoomer'))}" data-tip="${x.esc(t('Zoomer'))}">${x.ico('plus')}</button>
            <button type="button" class="ibtn" data-z="out" aria-label="${x.esc(t('Dézoomer'))}" data-tip="${x.esc(t('Dézoomer'))}">${x.ico('minus')}</button>
            <button type="button" class="cb-fit" data-z="fit">${x.ico('crosshair')}<span>${t('Recentrer')}</span></button>
          </div>
          <p class="cb-legend">${t('Taille : lectures. Éclat : fraîcheur. Pointillés : à vérifier.')}</p>
          <p class="cb-none" hidden>${t('Aucune note ne correspond.')}</p>
        </div>
        <div class="cb-listv" hidden></div>
        <div class="cb-trashv" hidden></div>
        <div class="cb-state" hidden></div>
        <div class="cb-live" role="status" aria-live="polite" hidden></div>
      </main>
      <div class="cb-scrim" data-a="scrim" hidden></div>
      <aside class="cb-note" hidden aria-label="${x.esc(t('Note'))}" tabindex="-1"></aside>
    </div>
  </section>`);
  $('[data-slot=mode]').replaceWith(x.segmented({ value: mode, label: t('Affichage'), options: [{ value: 'map', label: t('Constellation'), icon: 'planet' }, { value: 'list', label: t('Liste'), icon: 'rows' }], onChange: setMode }));
  for (const b of $$('.seg button')) b.setAttribute('aria-label', b.textContent.trim());
  wire();
  document.getElementById('app').append(root);
  document.getElementById('stage').inert = true;
  document.getElementById('app').classList.add('cerebro-on');
  x.markButton(true);
  paintAll();
  new ResizeObserver(onResize).observe(root);
  $('.cb-rail').addEventListener('scroll', railFade, { passive: true });
  await load();
  // A big brain opens the list too: the constellation is limited to MAX_STARS.
  if (!x.state.ui.cerebro?.mode && data.notes.length > MAX_STARS) setMode('list', true);
  setTimeout(() => (narrow() ? $('[data-a=close]') : $('[data-a=q]'))?.focus({ preventScroll: true }), 60);
}

export function closeCerebro() {
  if (!root) return;
  clearTimeout(loadTimer); cancelAnimationFrame(glideRaf); clearTimeout(tipTimer); clearTimeout(liveTimer);
  stopSim();
  maint?.close(); maint = null;
  root.remove(); root = null; sel = null; draft = null; geo = null;
  document.getElementById('stage').inert = false;
  document.getElementById('app').classList.remove('cerebro-on');
  x.markButton(false);
}

/** The active organization changed (or its Cerebro switch): follow it, or leave when it is off. */
export function onOrg() {
  if (!root) return;
  const o = x.activeOrg();
  if (!cerebroOn(o)) { closeCerebro(); return; }
  if (o.id !== orgId) {
    orgId = o.id; sel = null; draft = null; loaded = false; branch = 'all'; userMoved = false; mapBuilt = false; closePanel();
    stopSim(); bang = true; prevPos = new Map();
    paintAll(); load();
  }
}
/** The server says the brain changed (a session wrote, or this view). The profile is shared by every organization. */
export function onBrain(msg) {
  if (!root || (msg.orgId !== orgId && !msg.shared)) return;
  if (msg.action === 'used') { used(msg.ids || [], msg.how); return; }   // Claude read notes: nothing changed, they light up
  if ((msg.action === 'created' || msg.action === 'updated') && msg.id) { const id = msg.id, how = msg.action === 'created' ? 'new' : 'write'; afterLoad = () => used([id], how); }
  refreshSoon();
}

function setMode(v, silent) {
  mode = v;
  if (!silent) { x.state.ui.cerebro = { ...x.state.ui.cerebro, mode: v }; x.saveUi(); }
  root.querySelector('.seg')?.setValue?.(v);
  paintCentre();
}

// ---------- Events ----------

function wire() {
  $('[data-a=close]').onclick = () => closeCerebro();
  $('[data-a=guide]').onclick = () => openGuide();
  $('[data-a=new]').onclick = () => newNote();
  $('[data-a=maint]').onclick = e => openMaintMenu(e.currentTarget);
  const q = $('[data-a=q]');
  q.oninput = () => { query = q.value; listLimit = 300; paintSearch(); };
  q.onkeydown = e => { if (e.key === 'Escape' && q.value) { e.stopPropagation(); q.value = ''; q.oninput(); } };
  $('[data-a=clearq]').onclick = () => { q.value = ''; q.oninput(); q.focus(); };
  $('[data-a=scrim]').onclick = () => closePanel();
  $('.cb-rail').addEventListener('click', e => { const b = e.target.closest('[data-b]'); if (b) setBranch(b.dataset.b); });
  $('.cb-zoom').addEventListener('click', e => {
    const z = e.target.closest('[data-z]')?.dataset.z;
    if (z === 'fit') { userMoved = false; fitView(true); } else if (z) zoomBy(z === 'in' ? 1.4 : 1 / 1.4);
  });
  wireMap();
  root.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || document.querySelector('.scrim:not(.closing), .popover:not(.closing)')) return;
    e.stopPropagation();
    if (sel !== null || draft) closePanel(); else if (query) { const q2 = $('[data-a=q]'); q2.value = ''; q2.oninput(); } else closeCerebro();
  });
}

function onResize(entries) {
  if (!root) return;
  root.classList.toggle('narrow', narrow());
  compactTools(entries?.[0]?.contentBoxSize?.[0]?.inlineSize ?? root.clientWidth);
  railFade();
  if (!$('.cb-map').hidden && geo) { if (!userMoved) fitView(false); else clampView(); applyView(); }
  syncSheet();
}
/** Under 560 px of view (same threshold as the `cb` container query in cerebro.css) the tools are icon-only: they get the app tooltip. */
function compactTools(w) {
  const on = w < 560;
  for (const b of $$('.cb-tools .seg button, .cb-maint, .cb-new')) {
    if (on) b.dataset.tip = b.getAttribute('aria-label'); else b.removeAttribute('data-tip');
  }
}
/** The rail fades on a side only when something is hidden on that side. */
function railFade() {
  const r = $('.cb-rail'); if (!r) return;
  const max = r.scrollWidth - r.clientWidth, l = r.scrollLeft;
  r.classList.toggle('fade-l', max > 1 && l > 1);
  r.classList.toggle('fade-r', max > 1 && l < max - 1);
}
/** A narrow screen shows the note as a sheet over the rest: the rest is out of reach meanwhile. */
function syncSheet() {
  const open = !!root && !$('.cb-note').hidden, on = open && sheet();
  $('[data-a=scrim]').hidden = !on; $('.cb-centre').inert = on; $('.cb-rail').inert = on;
}

// ---------- Painting ----------

function paintAll() {
  if (!root) return;
  root.classList.toggle('narrow', narrow());
  paintHeader(); paintRail(); paintCentre(); paintPanelState(); maint?.render();
}

function paintHeader() {
  const total = data.notes.length;
  $('[data-slot=count]').textContent = loaded ? countText(total) : '';
  const { size, max } = data.profil, p = Math.min(1, size / (max || 6000));
  const g = $('[data-slot=gauge]');
  const label = t('Profil chargé dans chaque session : {a} / {b} caractères', { a: fmtN(size), b: fmtN(max) });
  g.setAttribute('aria-label', label); g.dataset.tip = label;
  g.setAttribute('aria-valuemin', 0); g.setAttribute('aria-valuemax', max); g.setAttribute('aria-valuenow', Math.min(size, max));
  g.dataset.lv = p >= 1 ? 'full' : p >= .85 ? 'hot' : '';
  g.innerHTML = `<span class="cb-g-l">${t('Profil chargé dans chaque session')}</span><span class="cb-g-bar"><i style="--p:${p.toFixed(3)}"></i></span><span class="cb-g-n">${fmtN(size)} / ${fmtN(max)}</span>`;
  const n = reviewList().length + dupList().length;
  const badge = $('[data-slot=badge]');
  badge.hidden = !n; badge.textContent = fmtN(n);
  const mb = $('[data-a=maint]'), ml = n ? `${t('Entretien')} (${fmtN(n)})` : t('Entretien');
  mb.setAttribute('aria-label', ml); if (mb.dataset.tip) mb.dataset.tip = ml;
  paintSearch();
}

function paintSearch() {
  $('[data-a=clearq]').hidden = !query;
  const hits = $('[data-slot=hits]'), w = words();
  const n = w.length ? data.notes.filter(m => inBranch(m) && matches(m)).length : 0;
  hits.textContent = w.length ? (n ? countText(n) : t('Aucun résultat')) : '';
  hits.classList.toggle('none', !!w.length && !n);
  if (loaded) { paintStarState(); paintList(); }
}

function paintRail() {
  const rail = $('.cb-rail'), keep = rail.scrollLeft, cnt = b => data.notes.filter(n => n.branche === b).length;
  const item = (b, { sub = false, badge = '', n } = {}) => {
    const count = n ?? cnt(b), icon = ICON[b] ? x.ico(ICON[b], b === branch ? 'fill' : undefined) : '<i class="cb-dot"></i>';
    return `<button type="button" class="cb-br ${sub ? 'sub' : ''} ${branch === b ? 'on' : ''}" data-b="${x.esc(b)}" style="--bc:${COLOR[b] || 'var(--accent)'}" ${branch === b ? 'aria-current="true"' : ''}>${sub ? '<i class="cb-dot"></i>' : icon}<span class="cb-bn">${x.esc(nameOf(b))}</span>${badge ? `<small class="cb-bd">${x.esc(badge)}</small>` : ''}<b class="cb-bc ${count ? '' : 'zero'}">${fmtN(count)}</b></button>`;
  };
  const domains = data.notes.filter(n => n.branche.startsWith('domaines/')).length;
  rail.innerHTML = [
    item('all', { n: data.notes.length }),
    item('profil', { badge: t('commun') }),
    `<div class="cb-sep" role="presentation"></div>`,
    item('domaines', { n: domains }),
    ...DOMAIN_SLOTS.map(b => item(b, { sub: true })),
    `<div class="cb-sep" role="presentation"></div>`,
    item('decisions'), item('lecons'), item('ressources'),
    `<div class="cb-sep" role="presentation"></div>`,
    item('trash', { n: data.trash.length }),
  ].join('');
  rail.scrollLeft = keep;
  revealBranch(rail, false);
  railFade();
}
/** The chosen branch stays in view, clear of the fades (row of pills) or of the edges (column). */
function revealBranch(rail, smooth) {
  const on = rail.querySelector('.cb-br.on'); if (!on) return;
  if (getComputedStyle(rail).flexDirection === 'column') { on.scrollIntoView({ block: 'nearest' }); return; }
  const a = on.getBoundingClientRect(), r = rail.getBoundingClientRect(), pad = 36;
  const d = a.left - r.left < pad ? a.left - r.left - pad : a.right > r.right - pad ? a.right - r.right + pad : 0;
  if (d) rail.scrollTo({ left: rail.scrollLeft + d, behavior: smooth && !reduced() ? 'smooth' : 'auto' });
}

function setBranch(b) {
  if (branch === b) return;
  branch = b; listLimit = 300;
  paintRail(); paintCentre(); paintSearch();
  if (mode === 'map' && b !== 'trash') focusBranchView();
}

function paintCentre() {
  if (!root) return;
  const map = $('.cb-map'), list = $('.cb-listv'), trash = $('.cb-trashv'), state = $('.cb-state');
  const empty = loaded && !failure && !data.notes.length && branch !== 'trash';
  let show = '';
  if (!loaded) show = 'wait';
  else if (failure) show = 'error';
  else if (branch === 'trash') show = 'trash';
  else if (empty) show = 'empty';
  else show = mode === 'map' && data.notes.length <= MAX_STARS ? 'map' : 'list';
  map.hidden = show !== 'map' && show !== 'empty'; list.hidden = show !== 'list'; trash.hidden = show !== 'trash'; state.hidden = !['wait', 'error', 'empty'].includes(show);
  root.dataset.view = show;
  root.querySelector('.seg')?.classList.toggle('muted', show === 'trash');
  if (show === 'wait') state.innerHTML = `<div class="cb-msg" role="status">${x.ico('circle-notch')}<span>${t('Chargement…')}</span></div>`;
  else if (show === 'error') {
    state.innerHTML = `<div class="cb-msg err" role="alert">${x.ico('wifi-slash', 'duotone')}<b>${t('Impossible de lire le cerveau')}</b><span>${x.esc(failure)}</span><button type="button" class="btn" data-a="retry">${x.ico('arrow-clockwise')}<span>${t('Réessayer')}</span></button></div>`;
    $('[data-a=retry]').onclick = () => { loaded = false; paintCentre(); load(); };
  } else if (show === 'empty') {
    state.innerHTML = `<div class="cb-msg cb-empty">${x.ico('brain', 'duotone')}<b>${t('Le cerveau est encore vide')}</b>
      <ol class="cb-steps">
        <li><i>1</i><span>${t("Travaillez dans une session, comme d'habitude. Claude note seul ce qu'il apprend : vos préférences, les décisions, les leçons.")}</span></li>
        <li><i>2</i><span>${t('Chaque note devient une étoile dans sa branche. Elle s’allume quand Claude la consulte.')}</span></li>
        <li><i>3</i><span>${t('Cliquez sur une étoile pour lire ou corriger la note.')}</span></li>
      </ol>
      <div class="cb-acts"><button type="button" class="btn accent" data-a="new2">${x.ico('plus')}<span>${t('Créer une note')}</span></button><button type="button" class="btn ghost" data-a="guide2">${x.ico('question')}<span>${t('Comment ça marche')}</span></button></div></div>`;
    $('[data-a=new2]').onclick = () => newNote();
    $('[data-a=guide2]').onclick = () => openGuide();
  }
  if (show === 'map' || show === 'empty') buildMap(); else { stopSim(); if (show === 'list') paintList(); else if (show === 'trash') paintTrash(); }
  $('.cb-body').classList.toggle('has-note', sel !== null || !!draft);
}

// ---------- List ----------

const SORTS = { recent: (a, b) => String(b.maj).localeCompare(String(a.maj)) || a.titre.localeCompare(b.titre), vues: (a, b) => b.vues - a.vues || a.titre.localeCompare(b.titre), titre: (a, b) => a.titre.localeCompare(b.titre, locale()) };

function paintList() {
  const el = $('.cb-listv');
  if (!el || el.hidden) return;
  const rows = data.notes.filter(n => inBranch(n) && matches(n)).sort(SORTS[sortKey]);
  const shown = rows.slice(0, listLimit);
  if (!el.firstElementChild) {
    el.innerHTML = `<div class="cb-lbar"><span class="cb-lc" aria-live="polite"></span><div data-slot="sort"></div></div><p class="cb-cap" hidden>${x.ico('info')}<span>${t('Plus de 600 notes : la constellation est remplacée par la liste.')}</span></p><div class="cb-rows" role="list"></div>`;
    $('[data-slot=sort]', el).replaceWith(x.dropdown({ value: sortKey, label: t('Trier par'), className: 'cb-sort', options: [{ value: 'recent', label: t('Plus récentes') }, { value: 'vues', label: t('Plus lues') }, { value: 'titre', label: t('Titre') }], onChange: v => { sortKey = v; paintList(); } }));
  }
  $('.cb-lc', el).textContent = branch === 'all' && !words().length ? countText(rows.length) : `${nameOf(branch)} · ${countText(rows.length)}`;
  $('.cb-cap', el).hidden = !(mode === 'map' && data.notes.length > MAX_STARS);
  const box = $('.cb-rows', el);
  if (!rows.length) { box.innerHTML = `<p class="cb-emptyrow">${words().length ? t('Aucune note ne correspond.') : t('Aucune note dans cette branche.')}</p>`; return; }
  box.innerHTML = shown.map(rowHtml).join('') + (rows.length > shown.length ? `<button type="button" class="btn cb-more" data-a="more">${t('Afficher la suite')}</button>` : '');
  box.onclick = e => {
    if (e.target.closest('[data-a=more]')) { listLimit += 300; paintList(); return; }
    const r = e.target.closest('.cb-row'); if (r) selectNote(r.dataset.id, { focus: e.detail === 0 });
  };
}

function flagsHtml(n) {
  return `${n.commun ? `<span class="cb-flag shared" data-tip="${x.esc(t('Commune à toutes les organisations'))}">${x.ico('globe-hemisphere-west')}</span>` : ''}${n.a_verifier ? `<span class="cb-flag wait" data-tip="${x.esc(t('À vérifier'))}">${x.ico('seal-warning')}</span>` : ''}${n.confiance === 'faible' ? `<span class="cb-flag err" data-tip="${x.esc(t('Confiance faible'))}">${x.ico('warning')}</span>` : ''}`;
}
function rowHtml(n) {
  const tags = n.tags.slice(0, 3).map(g => `<span class="cb-tag">${x.esc(g)}</span>`).join('') + (n.tags.length > 3 ? `<span class="cb-tag more">+${n.tags.length - 3}</span>` : '');
  return `<button type="button" class="cb-row ${n.id === sel ? 'on' : ''}" role="listitem" data-id="${x.esc(n.id)}" style="--bc:${COLOR[n.branche]}" ${n.id === sel ? 'aria-current="true"' : ''}>
    <i class="cb-dot"></i>
    <span class="cb-rm"><b class="cb-rt">${x.esc(n.titre)}</b><span class="cb-rs">${x.esc(n.resume)}</span><span class="cb-rtags"><span class="cb-rb">${x.esc(fullName(n.branche))}</span>${tags}</span></span>
    <span class="cb-rx">${flagsHtml(n)}<span class="cb-rv" data-tip="${x.esc(t('Lectures'))}">${x.ico('eye')}${fmtN(n.vues)}</span><span class="cb-rd">${x.esc(rel(n.maj))}</span></span>
  </button>`;
}

// ---------- Trash ----------

function paintTrash() {
  const el = $('.cb-trashv'), list = data.trash;
  // html-safe: COLOR is a table of colors
  el.innerHTML = `<div class="cb-lbar"><span class="cb-lc">${t('Corbeille')} · ${countText(list.length)}</span><button type="button" class="btn danger" data-a="empty" ${list.length ? '' : 'disabled'}>${x.ico('trash')}<span>${t('Vider la corbeille')}</span></button></div>
    <div class="cb-rows" role="list">${list.length ? list.map(e => `<div class="cb-row trash" role="listitem" data-id="${x.esc(e.id)}" style="--bc:${COLOR[e.branche]}"><i class="cb-dot"></i>
      <span class="cb-rm"><b class="cb-rt">${x.esc(e.titre || e.noteId)}</b><span class="cb-rs">${x.esc(e.resume)}</span><span class="cb-rtags"><span class="cb-rb">${x.esc(fullName(e.branche))}</span>${e.raison ? `<span class="cb-why">${x.ico('info')}${x.esc(e.raison)}</span>` : ''}<span class="cb-rd">${x.esc(dateOf(e.supprime))}</span></span></span>
      <span class="cb-rx act"><button type="button" class="btn sm" data-a="restore">${x.ico('arrow-counter-clockwise')}<span>${t('Restaurer')}</span></button><button type="button" class="btn sm danger" data-a="drop">${x.ico('trash')}<span>${t('Supprimer')}</span></button></span></div>`).join('') : `<p class="cb-emptyrow">${t('La corbeille est vide.')}</p>`}</div>`;
  $('[data-a=empty]', el).onclick = emptyTrash;
  el.querySelectorAll('.cb-row').forEach(r => {
    const e = list.find(v => v.id === r.dataset.id);
    $('[data-a=restore]', r).onclick = () => restoreEntry(e);
    $('[data-a=drop]', r).onclick = () => dropEntry(e);
  });
}

async function restoreEntry(e) {
  try { const r = await x.api('POST', base() + '/restore', { id: e.id }); x.toast(t('Note restaurée')); await load(); if (r.id) selectNote(r.id); } catch (err) { x.toast(explain(err), 'error'); }
}
async function dropEntry(e) {
  const ok = await x.confirmBox({ title: t('Supprimer pour de bon ?'), text: t('« {titre} » sera supprimée définitivement : 1 note.', { titre: e.titre || e.noteId }), ok: t('Supprimer'), danger: true, icon: 'trash' });
  if (!ok) return;
  try { await x.api('DELETE', base() + '/trash', { id: e.id }); x.toast(t('Note supprimée')); await load(); } catch (err) { x.toast(explain(err), 'error'); }
}
async function emptyTrash() {
  const n = data.trash.length; if (!n) return;
  const ok = await x.confirmBox({ title: t('Vider la corbeille ?'), text: t(plural(n, '{n} note sera supprimée définitivement.', '{n} notes seront supprimées définitivement.'), { n: fmtN(n) }), ok: t('Tout supprimer'), danger: true, icon: 'trash' });
  if (!ok) return;
  try { await x.api('DELETE', base() + '/trash', { all: true }); x.toast(t('Corbeille vidée')); await load(); } catch (err) { x.toast(explain(err), 'error'); }
}

// ---------- Constellation: layout ----------

const GOLD = Math.PI * (3 - Math.sqrt(5));

/** Fixed layout: the profile is the core, every other branch a galaxy on a ring (slot by branch), stars on a golden-angle spiral by reads. */
/** Where each star belongs. `skeleton`: every branch is drawn, even empty (the empty brain shows its shape). */
function layout(notes, skeleton = false) {
  const now = Date.now(), groups = new Map();
  for (const n of notes) groups.set(n.branche, [...(groups.get(n.branche) || []), n]);
  const order = (a, b) => b.vues - a.vues || String(b.maj).localeCompare(String(a.maj)) || a.id.localeCompare(b.id);
  const pos = new Map(), gal = [];
  const place = (list, cx, cy, step, phase) => {
    list.sort(order).forEach((n, k) => {
      const rr = step * Math.sqrt(k + .6), th = k * GOLD + phase;
      const age = (now - Date.parse(n.maj || n.cree || 0)) / 864e5;
      pos.set(n.id, { x: cx + rr * Math.cos(th), y: cy + rr * Math.sin(th), r: 3.4 + 5.2 * Math.sqrt(Math.min(n.vues, 30) / 30), o: .4 + .6 * Math.exp(-Math.max(0, Number.isFinite(age) ? age : 400) / 150) });
    });
  };
  const core = groups.get('profil') || [];
  const coreR = Math.max(48, 20 * Math.sqrt(core.length + 1) + 26);
  place(core, 0, 0, 20, 0);
  const sized = SLOTS.filter(b => skeleton || groups.has(b)).map(b => { const n = groups.get(b)?.length || 0; return { b, n, rad: 22 * Math.sqrt(n + .6) + 22 }; });
  const gmax = Math.max(0, ...sized.map(g => g.rad));
  const ring = sized.length ? Math.max(coreR + gmax + 90, (2 * gmax + 80) / (2 * Math.sin(Math.PI / SLOTS.length))) : 0;
  for (const g of sized) {
    const i = SLOTS.indexOf(g.b), a = -Math.PI / 2 + i * 2 * Math.PI / SLOTS.length;
    g.cx = ring * Math.cos(a); g.cy = ring * Math.sin(a);
    place(groups.get(g.b) || [], g.cx, g.cy, 22, i * .7);
    gal.push(g);
  }
  const ext = ring + gmax + 70, box = { x0: -Math.max(ext, coreR + 40), y0: -Math.max(ext, coreR + 40), x1: Math.max(ext, coreR + 40), y1: Math.max(ext, coreR + 40) };
  // Edges: the [[links]] first, then shared tags (rare tags only), at most 300 and 120.
  const links = [], seen = new Set();
  for (const n of notes) for (const l of n.liens || []) { const key = n.id < l ? n.id + '|' + l : l + '|' + n.id; if (pos.has(l) && !seen.has(key)) { seen.add(key); links.push([n.id, l]); } }
  const byTag = new Map();
  for (const n of notes) for (const g of n.tags) byTag.set(g, [...(byTag.get(g) || []), n.id]);
  const weight = new Map();
  for (const ids of byTag.values()) if (ids.length > 1 && ids.length <= 6) for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
    const key = ids[i] < ids[j] ? ids[i] + '|' + ids[j] : ids[j] + '|' + ids[i];
    if (!seen.has(key)) weight.set(key, (weight.get(key) || 0) + 1);
  }
  const shared = [...weight].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 120).map(([k]) => k.split('|'));
  return { pos, gal, core: { r: coreR, n: core.length }, box, links: links.slice(0, 300), shared };
}

const curve = (a, b, bow) => {
  const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1, off = len * bow;
  return `M${a.x.toFixed(1)} ${a.y.toFixed(1)}Q${((a.x + b.x) / 2 - dy / len * off).toFixed(1)} ${((a.y + b.y) / 2 + dx / len * off).toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
};
const edgesD = (pairs, pos, bow) => pairs.map(([a, b]) => curve(pos.get(a), pos.get(b), bow * hashSign(a, b))).join('');

function buildMap() {
  const svg = $('.cb-svg');
  // The live positions of the last map: a rebuild (a filter, a new note) starts from there, nothing jumps.
  const a0 = sim ? sim.alpha() : 0;
  stopSim();
  const skeleton = !data.notes.length;
  geo = layout(data.notes, skeleton);
  const { pos, gal, core, box } = geo;
  const live = !!d3 && !reduced() && !skeleton, boom = live && bang;
  const centre = new Map([['profil', { x: 0, y: 0 }], ...gal.map(g => [g.b, { x: g.cx, y: g.cy }])]);
  let born = 0;
  for (const n of data.notes) {
    const p = pos.get(n.id);
    p.id = n.id; p.tx = p.x; p.ty = p.y;   // tx, ty: the place the star goes back to
    if (!live) continue;
    const old = boom ? null : prevPos.get(n.id);
    if (old) { p.x = old.x; p.y = old.y; continue; }
    // A new star is born in the core (the first opening) or in the cloud of its branch.
    const c = boom ? { x: 0, y: 0 } : centre.get(n.branche) || { x: 0, y: 0 }, a = Math.random() * 2 * Math.PI, r = Math.random() * (boom ? 14 : 8);
    p.x = c.x + r * Math.cos(a); p.y = c.y + r * Math.sin(a); born++;
  }
  const neb = (id, c1, c2) => `<radialGradient id="${id}"><stop offset="0" style="stop-color:color-mix(in oklab, ${c1} 55%, ${c2});stop-opacity:.42"/><stop offset=".55" style="stop-color:color-mix(in oklab, ${c1} 40%, ${c2});stop-opacity:.14"/><stop offset="1" style="stop-color:${c2};stop-opacity:0"/></radialGradient>`;
  const defs = `<defs>${neb('cb-nb-core', COLOR.profil, 'var(--glow1)')}${gal.map(g => neb('cb-nb-' + SLOTS.indexOf(g.b), COLOR[g.b], 'var(--glow2)')).join('')}</defs>`;
  const nebs = `<circle class="cb-neb" cx="0" cy="0" r="${(core.r * 2.1).toFixed(0)}" fill="url(#cb-nb-core)"/>` + gal.map((g, i) => `<circle class="cb-neb" style="--nd:${(i * -1.3).toFixed(1)}s" cx="${g.cx.toFixed(1)}" cy="${g.cy.toFixed(1)}" r="${(g.rad * 1.7).toFixed(0)}" fill="url(#cb-nb-${SLOTS.indexOf(g.b)})"/>`).join('');
  const labels = [{ b: 'profil', cx: 0, cy: 0, rad: core.r, n: core.n }, ...gal].map(g => `<g class="cb-lab" data-b="${x.esc(g.b)}" data-x="${g.cx.toFixed(1)}" data-y="${(g.cy - g.rad).toFixed(1)}" style="--bc:${COLOR[g.b]}"><text text-anchor="middle" y="-9">${x.esc(nameOf(g.b))}${skeleton ? '' : `<tspan class="cb-ln" dx="6">${fmtN(g.n)}</tspan>`}</text></g>`).join('');
  const stars = data.notes.map((n, i) => {
    const p = pos.get(n.id), warn = n.a_verifier || n.confiance === 'faible';
    // One star in three twinkles, each at its own pace (a still sky looks dead, a sky that all blinks looks cheap).
    const tw = i % 3 === 0 ? ` tw" style="--bc:${COLOR[n.branche]};--o:${p.o.toFixed(2)};--tw:${(-(i * 0.73) % 5).toFixed(2)}s` : `" style="--bc:${COLOR[n.branche]};--o:${p.o.toFixed(2)}`;
    return `<g class="star${tw}" data-id="${x.esc(n.id)}" data-i="${i}" tabindex="-1" role="button" aria-pressed="false" aria-label="${x.esc(n.titre)} — ${x.esc(fullName(n.branche))}" transform="translate(${p.x.toFixed(1)} ${p.y.toFixed(1)})"><circle class="hit" r="${Math.max(p.r + 6, 12).toFixed(1)}"/><circle class="glow" r="${(p.r * 2.6).toFixed(1)}"/>${warn ? `<circle class="halo" r="${(p.r + 5.5).toFixed(1)}"/>` : ''}<circle class="ring" r="${(p.r + 4).toFixed(1)}"/><circle class="dot" r="${p.r.toFixed(1)}"/></g>`;
  }).join('');
  // html-safe: svg built from numbers and the COLOR table, names go through esc()
  svg.innerHTML = `${defs}<g class="cb-world"><g class="cb-nebs">${nebs}</g><circle class="cb-core" r="${core.r.toFixed(0)}"/><path class="e-tag" d="${edgesD(geo.shared, pos, .12)}"/><path class="e-link" d="${edgesD(geo.links, pos, .2)}"/><path class="e-hi"/><g class="cb-syn"></g><g class="cb-labs">${labels}</g><g class="cb-stars">${stars}</g></g>`;
  svg.classList.toggle('bang', boom);
  svg.classList.toggle('skeleton', skeleton);
  starEls = [...svg.querySelectorAll('.cb-stars .star')];
  const first = data.notes.find(n => n.id === rovingId) || data.notes.find(n => n.id === sel) || data.notes[0];
  rovingId = first?.id || null;
  if (first) svg.querySelector(`.star[data-id="${CSS.escape(first.id)}"]`)?.setAttribute('tabindex', '0');
  if (!mapBuilt || !userMoved) { fitView(false); mapBuilt = true; } else { clampView(); applyView(); }
  paintStarState();
  if (live) { startSim(boom ? 1 : Math.max(a0, born ? .45 : 0)); bang = false; }
  if (pulseId) { pulse(pulseId); pulseId = null; }
}

// ---------- Constellation: motion (d3-force) ----------

/**
 * Each star is pulled back to its place (forceX, forceY), pushes its neighbours (collide) and holds its [[links]] (springs).
 * A small alpha only settles; the first opening starts at 1: the stars leave the core and spread to their branches.
 */
function startSim(alpha) {
  simNodes = data.notes.map(n => geo.pos.get(n.id));
  const links = geo.links.map(([a, b]) => ({ source: a, target: b }));
  sim = d3.forceSimulation(simNodes)
    .alpha(alpha).alphaDecay(.028).velocityDecay(.3)
    .force('x', d3.forceX(d => d.tx).strength(.13))
    .force('y', d3.forceY(d => d.ty).strength(.13))
    .force('collide', d3.forceCollide(d => d.r + 2.5).strength(.75))
    .force('link', d3.forceLink(links).id(d => d.id).distance(l => Math.hypot(l.source.tx - l.target.tx, l.source.ty - l.target.ty) || 30).strength(.03))
    .on('tick', paintSim);
  if (alpha < .01) sim.stop();
}
function stopSim() {
  // The live positions are kept: the next map (a filter, a new note, back from the list) starts from there, nothing jumps.
  if (geo && sim) for (const [id, p] of geo.pos) prevPos.set(id, { x: p.x, y: p.y });
  if (dragNode) { dragNode.fx = dragNode.fy = null; dragNode = null; }
  sim?.stop(); sim = null;
}
/** One frame of the simulation: the stars, the edges, the highlighted links. Attributes only, no layout. */
function paintSim() {
  const svg = $('.cb-svg');
  if (!svg || !geo) { stopSim(); return; }
  for (let i = 0; i < starEls.length; i++) { const p = simNodes[i]; starEls[i].setAttribute('transform', `translate(${p.x.toFixed(1)} ${p.y.toFixed(1)})`); }
  svg.querySelector('.e-tag')?.setAttribute('d', edgesD(geo.shared, geo.pos, .12));
  svg.querySelector('.e-link')?.setAttribute('d', edgesD(geo.links, geo.pos, .2));
  if (sel) paintHi(svg);
}

// ---------- Live: Claude uses the brain ----------

/** Claude searched or read these notes (or one was written): a light goes from the core to each star, and one line says it. */
function used(ids, how) {
  if (!root) return;
  const notes = ids.map(id => byId.get(id)).filter(Boolean);
  if (!notes.length) return;
  showLive(notes, how);
  if (root.dataset.view !== 'map' || !geo) { for (const n of notes) flashRow(n.id); return; }
  if (reduced()) { for (const n of notes) pulse(n.id); return; }
  const g = $('.cb-syn'); if (!g) return;
  notes.forEach((n, k) => {
    const p = geo.pos.get(n.id); if (!p) return;
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('class', 'e-syn'); path.setAttribute('pathLength', '1');
    path.setAttribute('d', curve({ x: 0, y: 0 }, p, .26 * hashSign(n.id, how || 'x')));
    path.style.setProperty('--bc', COLOR[n.branche]); path.style.animationDelay = `${k * 140}ms`;
    path.addEventListener('animationend', () => path.remove(), { once: true });
    g.append(path);
    setTimeout(() => pulse(n.id), 620 + k * 140);
  });
}
function flashRow(id) {
  const r = root?.querySelector(`.cb-row[data-id="${CSS.escape(id)}"]`); if (!r) return;
  r.classList.remove('lit'); void r.offsetWidth; r.classList.add('lit');
  setTimeout(() => r.classList.remove('lit'), 1800);
}
function showLive(notes, how) {
  const el = $('.cb-live'); if (!el) return;
  const verb = how === 'new' ? t('Nouvelle note') : how === 'write' ? t('Note mise à jour') : how === 'read' ? t('Claude lit') : t('Claude consulte');
  const more = notes.length - 1;
  el.innerHTML = `${x.ico(how === 'new' || how === 'write' ? 'pencil-simple-line' : 'sparkle', 'fill')}<span><b>${x.esc(verb)}</b> <bdi>${x.esc(notes[0].titre)}</bdi>${more ? ` <em>+${fmtN(more)}</em>` : ''}</span>`;
  el.hidden = false; el.classList.remove('out');
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => { el.classList.add('out'); liveTimer = setTimeout(() => { el.hidden = true; el.classList.remove('out'); }, reduced() ? 0 : 320); }, 5000);
}

// ---------- Guide ----------

function openGuide() {
  const part = (icon, title, text) => `<section><span class="cb-g-ic">${x.ico(icon, 'duotone')}</span><div><h3>${x.esc(title)}</h3><p>${x.esc(text)}</p></div></section>`;
  const { el, close } = x.dialog(x.h(`<div style="display:contents">
    <header><h2>${x.ico('brain', 'duotone')}<span>${t('Comment marche Cerebro')}</span></h2><p>${t('Cerebro est la mémoire durable de Claude. Claude s’en sert seul. Ici, vous la voyez et vous la corrigez.')}</p></header>
    <div class="cb-guide">
      ${part('notebook', t('Une mémoire qui dure'), t("Claude note ce qu'il apprend et le relit avant de chercher ailleurs. Le profil et les notes communes servent à toutes vos organisations, le reste à celle-ci."))}
      ${part('star-four', t('Les étoiles'), t('Une étoile est une note. Sa couleur donne la branche, sa taille le nombre de lectures, son éclat la fraîcheur. Un cercle en pointillés signale une note à vérifier.'))}
      ${part('sparkle', t('En direct'), t('Quand Claude consulte une note, une lueur part du centre vers son étoile. Une nouvelle note naît dans le nuage de sa branche.'))}
      ${part('hand-grabbing', t('Gestes'), t('Glissez pour déplacer la vue. Utilisez la molette ou deux doigts pour zoomer. Tirez une étoile : elle revient à sa place. Au clavier : flèches, Entrée, + et −.'))}
      ${part('users-three', t('Experts et conseil 360'), t('Claude confie chaque tâche au modèle le moins cher qui la fait bien. Pour une grosse décision, il peut réunir plusieurs experts et d’autres modèles, avec votre clé OpenRouter. Une carte vous demande votre accord avant toute dépense.'))}
      ${part('gear-six', t('Réglages'), t('Organisation : onglets Cerebro et OpenRouter. Application : le dossier du cerveau.'))}
    </div>
    <footer><span class="grow"></span><button type="button" class="btn accent" data-a="ok">${t('Compris')}</button></footer>
  </div>`), { className: 'cb-guide-dlg' });
  el.querySelector('[data-a=ok]').onclick = () => close();
  setTimeout(() => el.querySelector('[data-a=ok]')?.focus(), 60);
}

// ---------- Constellation: view ----------

function size() { const r = $('.cb-svg').getBoundingClientRect(); return { w: r.width || 1, h: r.height || 1 }; }
function boundsView(b) {
  const { w, h } = size(), bw = Math.max(1, b.x1 - b.x0), bh = Math.max(1, b.y1 - b.y0);
  const k = Math.min(w / bw, h / bh) * .92;
  return { k, tx: w / 2 - (b.x0 + bw / 2) * k, ty: h / 2 - (b.y0 + bh / 2) * k };
}
function fitView(animate) {
  if (!geo || $('.cb-map').hidden) return;
  const v = boundsView(geo.box);
  fitK = v.k; userMoved = false;
  go(v, animate);
}
const kRange = () => [fitK * .5, Math.max(fitK * 24, 6)];
function clampView() { const [a, b] = kRange(); view.k = Math.min(b, Math.max(a, view.k)); }
function applyView() {
  const w = $('.cb-world'); if (!w) return;
  w.setAttribute('transform', `translate(${view.tx.toFixed(2)} ${view.ty.toFixed(2)}) scale(${view.k.toFixed(4)})`);
  // The branch names keep one size on screen, whatever the zoom.
  for (const l of $$('.cb-lab')) l.setAttribute('transform', `translate(${l.dataset.x} ${l.dataset.y}) scale(${(1 / view.k).toFixed(4)})`);
  $('.cb-svg').style.setProperty('--k', view.k.toFixed(3));
  hideTip();
}
/** Moves the camera to `v`, with a short glide unless motion is reduced. */
function go(v, animate) {
  cancelAnimationFrame(glideRaf);
  if (!animate || reduced()) { view = { ...v }; applyView(); return; }
  const from = { ...view }, t0 = performance.now(), D = 520;
  const step = now => {
    const p = Math.min(1, (now - t0) / D), e = 1 - Math.pow(1 - p, 3);
    view = { k: from.k * Math.pow(v.k / from.k, e), tx: from.tx + (v.tx - from.tx) * e, ty: from.ty + (v.ty - from.ty) * e };
    applyView();
    if (p < 1) glideRaf = requestAnimationFrame(step);
  };
  glideRaf = requestAnimationFrame(step);
}
function zoomAt(px, py, f) {
  cancelAnimationFrame(glideRaf);
  const [a, b] = kRange(), k = Math.min(b, Math.max(a, view.k * f)), r = k / view.k;
  view = { k, tx: px - (px - view.tx) * r, ty: py - (py - view.ty) * r };
  userMoved = true; applyView();
}
function zoomBy(f) { const { w, h } = size(); zoomAt(w / 2, h / 2, f); }
function focusBranchView() {
  if (!geo) return;
  let b = geo.box;
  const g = branch === 'profil' ? { cx: 0, cy: 0, rad: geo.core.r } : geo.gal.find(v => v.b === branch);
  if (branch === 'domaines') { const list = geo.gal.filter(v => v.b.startsWith('domaines/')); if (list.length) b = { x0: Math.min(...list.map(v => v.cx - v.rad)), x1: Math.max(...list.map(v => v.cx + v.rad)), y0: Math.min(...list.map(v => v.cy - v.rad)), y1: Math.max(...list.map(v => v.cy + v.rad)) }; }
  else if (g) b = { x0: g.cx - g.rad - 30, x1: g.cx + g.rad + 30, y0: g.cy - g.rad - 40, y1: g.cy + g.rad + 30 };
  const v = boundsView(b);
  userMoved = branch !== 'all';
  go(branch === 'all' ? boundsView(geo.box) : v, true);
}
function ensureVisible(id) {
  const p = geo?.pos.get(id); if (!p || $('.cb-map').hidden) return;
  const { w, h } = size(), sx = p.x * view.k + view.tx, sy = p.y * view.k + view.ty, m = 48;
  if (sx > m && sx < w - m && sy > m && sy < h - m) return;
  userMoved = true;
  go({ k: view.k, tx: w / 2 - p.x * view.k, ty: h / 2 - p.y * view.k }, true);
}

// ---------- Constellation: interaction ----------

function wireMap() {
  const svg = $('.cb-svg');
  const ptrs = new Map();
  let drag = null, pinch = 0, moved = false, startStar = null;
  svg.addEventListener('wheel', e => {
    e.preventDefault();
    const r = svg.getBoundingClientRect(), dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-dy * (e.ctrlKey ? .012 : .0016)));
  }, { passive: false });
  svg.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    cancelAnimationFrame(glideRaf);
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.size === 1) { drag = { x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty }; moved = false; startStar = e.target.closest('.star'); }
    else { drag = null; moved = true; pinch = dist(); dropStar(); }
  });
  svg.addEventListener('pointermove', e => {
    const p = ptrs.get(e.pointerId);
    if (!p) return;
    p.x = e.clientX; p.y = e.clientY;
    if (ptrs.size >= 2) {
      const d = dist(), r = svg.getBoundingClientRect(), c = center();
      if (pinch && d) zoomAt(c.x - r.left, c.y - r.top, d / pinch);
      pinch = d; return;
    }
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!moved && Math.hypot(dx, dy) > (e.pointerType === 'mouse' ? 4 : 9)) {
      moved = true; svg.setPointerCapture(e.pointerId); svg.classList.add('drag'); hideTip();
      // Pulling a star moves the star (its links follow); anywhere else moves the view.
      if (startStar && sim) { dragNode = simNodes[+startStar.dataset.i] || null; if (dragNode) sim.alphaTarget(.3).restart(); }
    }
    if (moved && dragNode) { const r = svg.getBoundingClientRect(); dragNode.fx = (e.clientX - r.left - view.tx) / view.k; dragNode.fy = (e.clientY - r.top - view.ty) / view.k; }
    else if (moved) { view.tx = drag.tx + dx; view.ty = drag.ty + dy; userMoved = true; applyView(); }
  });
  const up = e => {
    const had = ptrs.delete(e.pointerId);
    if (ptrs.size < 2) pinch = 0;
    if (!had) return;
    svg.classList.remove('drag');
    dropStar();
    if (e.type === 'pointerup' && drag && !moved) {
      if (startStar) { showTipFor(startStar, e.pointerType !== 'mouse'); selectNote(startStar.dataset.id); } else if (sel !== null) closePanel();
    }
    if (!ptrs.size) drag = null;
  };
  svg.addEventListener('pointerup', up); svg.addEventListener('pointercancel', up);
  // A released star goes back to its place, like a spring.
  const dropStar = () => { if (!dragNode) return; dragNode.fx = dragNode.fy = null; dragNode = null; sim?.alphaTarget(0); };
  const dist = () => { const [a, b] = [...ptrs.values()]; return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0; };
  const center = () => { const [a, b] = [...ptrs.values()]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
  // Hover: the title of the star (custom tooltip; a touch has no hover, a tap shows it instead).
  svg.addEventListener('pointerover', e => { if (e.pointerType === 'mouse' && !drag) { const s = e.target.closest('.star'); s ? showTipFor(s) : hideTip(); } });
  svg.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') hideTip(); });
  svg.addEventListener('focusin', e => { const s = e.target.closest('.star'); if (s) { setRoving(s.dataset.id); if (s.matches(':focus-visible')) showTipFor(s); } });
  svg.addEventListener('focusout', hideTip);
  svg.addEventListener('keydown', e => {
    const s = e.target.closest('.star');
    if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomBy(1.3); return; }
    if (e.key === '-') { e.preventDefault(); zoomBy(1 / 1.3); return; }
    if (e.key === '0') { e.preventDefault(); userMoved = false; fitView(true); return; }
    if (!s) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectNote(s.dataset.id, { focus: true }); return; }
    const d = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] }[e.key];
    if (!d) return;
    e.preventDefault();
    const next = nearest(s.dataset.id, d);
    if (next) { setRoving(next); ensureVisible(next); starEl(next)?.focus({ preventScroll: true }); }
  });
}
const starEl = id => $('.cb-svg')?.querySelector(`.star[data-id="${CSS.escape(id)}"]`);
function setRoving(id) {
  if (rovingId === id) return;
  starEl(rovingId)?.setAttribute('tabindex', '-1');
  rovingId = id; starEl(id)?.setAttribute('tabindex', '0');
}
/** The closest star in a direction: ahead of the current one, and the straighter the better. */
function nearest(id, [dx, dy]) {
  const a = geo.pos.get(id); let best = null, bs = Infinity;
  for (const n of data.notes) {
    if (n.id === id || (hasFilter() && !isOn(n))) continue;
    const p = geo.pos.get(n.id), vx = p.x - a.x, vy = p.y - a.y, ahead = vx * dx + vy * dy;
    if (ahead <= 0) continue;
    const side = Math.abs(vx * dy - vy * dx), score = ahead + side * 1.6;
    if (score < bs) { bs = score; best = n.id; }
  }
  return best;
}
function showTipFor(s, autoHide) {
  const n = byId.get(s.dataset.id), p = geo?.pos.get(s.dataset.id), tip = $('.cb-tip');
  if (!n || !p) return;
  // html-safe: COLOR is a table of colors
  tip.innerHTML = `<b>${x.esc(n.titre)}</b><span style="--bc:${COLOR[n.branche]}"><i class="cb-dot"></i>${x.esc(fullName(n.branche))} · ${x.ico('eye')}${fmtN(n.vues)}</span>`;
  tip.hidden = false;
  const W = $('.cb-map').clientWidth, sx = p.x * view.k + view.tx, sy = p.y * view.k + view.ty - (p.r + 5) * Math.min(view.k, 3);
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  tip.style.left = Math.max(8, Math.min(W - tw - 8, sx - tw / 2)) + 'px';
  tip.style.top = Math.max(8, sy - th - 4) + 'px';
  clearTimeout(tipTimer);
  if (autoHide) tipTimer = setTimeout(hideTip, 2600);
}
function hideTip() { clearTimeout(tipTimer); const tip = $('.cb-tip'); if (tip) tip.hidden = true; }

const hasFilter = () => !!words().length || (branch !== 'all' && branch !== 'trash');
const isOn = n => inBranch(n) && matches(n);
/** Search and branch dim the stars that do not match; a chosen star lights its neighbours and its edges. */
function paintStarState() {
  const svg = $('.cb-svg');
  if (!svg || !geo || $('.cb-map').hidden) return;
  const f = hasFilter(), nb = sel ? new Set([...(byId.get(sel)?.liens || []), ...(back.get(sel) || [])]) : null;
  svg.classList.toggle('has-q', f); svg.classList.toggle('has-sel', !!nb);
  let any = false;
  for (const el of svg.querySelectorAll('.star')) {
    const n = byId.get(el.dataset.id); if (!n) continue;
    const on = !f || isOn(n); any ||= on;
    el.classList.toggle('off', !on); el.classList.toggle('sel', el.dataset.id === sel); el.classList.toggle('nb', !!nb?.has(el.dataset.id));
    el.setAttribute('aria-pressed', el.dataset.id === sel);
  }
  $('.cb-none').hidden = any || !data.notes.length;
  paintHi(svg);
}
/** The links of the selected note, drawn bright. */
function paintHi(svg) {
  const pairs = sel ? [...(byId.get(sel)?.liens || []).map(l => [sel, l]), ...(back.get(sel) || []).map(l => [l, sel])].filter(([a, b]) => geo.pos.has(a) && geo.pos.has(b)) : [];
  svg.querySelector('.e-hi')?.setAttribute('d', edgesD(pairs, geo.pos, .2));
}
function pulse(id) {
  if (reduced()) return;
  const el = starEl(id); if (!el) return;
  el.classList.remove('pulse'); void el.getBoundingClientRect();
  el.classList.add('pulse');
  el.addEventListener('animationend', () => el.classList.remove('pulse'), { once: true });
}

// ---------- Note panel ----------

const emptyDraft = () => ({ id: null, titre: '', branche: ['all', 'trash'].includes(branch) || branch === 'domaines' ? 'domaines/dev' : branch, tags: [], source: '', confiance: 'moyenne', a_verifier: false, body: '', commun: false });
const snap = d => JSON.stringify([d.titre, d.branche, d.tags, d.source, d.confiance, d.a_verifier, d.body, !!d.commun]);
const dirty = () => !!draft && snap(draft) !== orig;

/** Leaving the note with unsaved changes asks first. */
async function mayLeave() {
  if (!dirty()) return true;
  return x.confirmBox({ title: t('Abandonner les modifications ?'), text: t('Les changements de cette note ne sont pas enregistrés.'), ok: t('Abandonner'), danger: true, icon: 'warning' });
}

async function selectNote(id, { focus } = {}) {
  if (id === sel && draft) { if (focus) $('.cb-note')?.focus({ preventScroll: true }); return; }
  if (!(await mayLeave())) return;
  sel = id; draft = null; panelState = ''; panelError = ''; tab = 'view';
  paintStarState(); paintListMarks(); $('.cb-body').classList.add('has-note');
  renderPanel(null);
  try {
    const n = await x.api('GET', `${base()}/note?id=${encodeURIComponent(id)}`);
    if (sel !== id || !root) return;
    draft = { id: n.id, titre: n.titre, branche: n.branche, tags: [...n.tags], source: n.source, confiance: n.confiance, a_verifier: n.a_verifier, body: n.body, commun: !!n.commun };
    orig = snap(draft); full = n;
  } catch (e) { if (sel !== id) return; panelState = 'gone'; panelError = explain(e); }
  renderPanel();
  if (focus || narrow()) $('.cb-note')?.focus({ preventScroll: true });
  ensureVisible(id);
}
let full = null;   // the note as the server has it, for the dates and the views

function newNote() {
  mayLeave().then(ok => {
    if (!ok) return;
    sel = null; draft = emptyDraft(); orig = ''; full = null; panelState = ''; panelError = ''; tab = 'edit';
    paintStarState(); paintListMarks(); $('.cb-body').classList.add('has-note');
    renderPanel();
    setTimeout(() => $('.cb-title')?.focus(), 80);
  });
}

async function closePanel() {
  if (!(await mayLeave())) return;
  const had = sel;
  sel = null; draft = null; panelState = '';
  $('.cb-note').hidden = true; $('.cb-body').classList.remove('has-note'); syncSheet();
  paintStarState(); paintListMarks();
  if (had) (starEl(had) || root.querySelector(`.cb-row[data-id="${CSS.escape(had)}"]`))?.focus({ preventScroll: true });
}
function paintListMarks() {
  for (const r of $$('.cb-row[data-id]')) { const on = r.dataset.id === sel; r.classList.toggle('on', on); on ? r.setAttribute('aria-current', 'true') : r.removeAttribute('aria-current'); }
}

/** After a refresh: does the open note still exist, did someone else change it? */
function paintPanelState() {
  if (!root || (sel === null && !draft)) return;
  if (sel === null) return;   // a new note: nothing to compare
  const n = byId.get(sel);
  if (!n) { if (panelState !== 'gone') { panelState = 'gone'; paintBanner(); } return; }
  if (full && n.maj !== full.maj && draft) {
    if (!dirty()) { const id = sel; sel = null; draft = null; selectNote(id); } else if (panelState !== 'stale') { panelState = 'stale'; paintBanner(); }
  }
}

function paintBanner() {
  const el = $('.cb-banner'); if (!el) return;
  el.hidden = !panelState;
  el.className = 'cb-banner ' + panelState;
  if (panelState === 'gone') el.innerHTML = `${x.ico('warning-circle', 'duotone')}<span>${t('Cette note a été supprimée entre-temps.')}</span>`;
  else if (panelState === 'stale') { el.innerHTML = `${x.ico('arrow-clockwise')}<span>${t('Cette note a été modifiée ailleurs.')}</span><button type="button" class="btn sm" data-a="reload">${t('Recharger')}</button>`; $('[data-a=reload]', el).onclick = () => { const id = sel; draft = null; orig = ''; sel = null; selectNote(id); }; }
  for (const b of $$('.cb-note [data-a=save], .cb-note [data-a=move]')) b.disabled = panelState === 'gone' || (b.dataset.a === 'save' && !dirty());
}

const slugOf = id => id.slice(id.lastIndexOf('/') + 1);
const chip = id => { const n = byId.get(id); return n ? `<button type="button" class="cb-link" data-id="${x.esc(id)}" style="--bc:${COLOR[n.branche]}"><i class="cb-dot"></i><span>${x.esc(n.titre)}</span></button>` : ''; };

function renderPanel(d = draft) {
  const el = $('.cb-note');
  el.hidden = false;
  const isSheet = sheet();
  syncSheet();
  if (!d) { el.innerHTML = `<div class="cb-grip" aria-hidden="true"></div><div class="cb-n-load">${x.ico('circle-notch')}</div>`; return; }
  const isNew = !d.id, color = COLOR[d.branche] || 'var(--accent)';
  const out = d.id ? byId.get(d.id)?.liens || [] : [], inn = d.id ? back.get(d.id) || [] : [];
  // html-safe: COLOR is a table of colors
  el.innerHTML = `<div class="cb-grip" data-a="grip" aria-hidden="true"></div>
    <header class="cb-n-head" style="--bc:${color}"><i class="cb-dot"></i><code class="cb-id">${x.esc(d.id || t('Nouvelle note'))}</code>${d.commun && d.id ? `<span class="cb-flag shared" data-tip="${x.esc(t('Commune à toutes les organisations'))}">${x.ico('globe-hemisphere-west')}</span>` : ''}<button type="button" class="ibtn" data-a="closepanel" aria-label="${x.esc(t('Fermer la note'))}" data-tip="${x.esc(t('Fermer la note'))}" data-kbd="esc">${x.ico('x')}</button></header>
    <div class="cb-banner" hidden role="status"></div>
    <div class="cb-n-scroll">
      <textarea class="cb-title" rows="1" maxlength="120" placeholder="${x.esc(t('Titre'))}" aria-label="${x.esc(t('Titre'))}" spellcheck="false"></textarea>
      <div class="cb-fields">
        <div class="cb-f"><label>${t('Branche')}</label><div data-slot="branch"></div></div>
        <div class="cb-f"><label>${t('Confiance')}</label><div data-slot="conf"></div></div>
        <div class="cb-f wide"><div data-slot="verify"></div></div>
        <div class="cb-f wide" data-slot="sharedf"><div data-slot="shared"></div></div>
        <div class="cb-f wide"><label for="cb-tag-in">${t('Étiquettes')}</label><div class="cb-tags" data-slot="tags"></div></div>
        <div class="cb-f wide"><label for="cb-src">${t('Source')}</label><input id="cb-src" class="field-input" type="text" maxlength="300" autocomplete="off" placeholder="${x.esc(t('Une adresse, ou « conversation 2026-12-20 »'))}"></div>
      </div>
      <div class="cb-f wide cb-bodyf">
        <div class="cb-bhead"><label for="cb-body">${t('Texte')}</label><div data-slot="tab"></div></div>
        <textarea id="cb-body" class="cb-body-ta" spellcheck="false" placeholder="${x.esc(t('Texte court, une seule idée. Les liens : [[nom-de-la-note]].'))}"></textarea>
        <div class="cb-prev" tabindex="0" aria-label="${x.esc(t('Aperçu'))}"></div>
        <div class="cb-bfoot"><span class="cb-cnt"></span></div>
      </div>
      ${isNew ? '' : `<dl class="cb-meta">
        <div><dt>${t('Créée')}</dt><dd>${x.esc(dateOf(full?.cree || ''))}</dd></div>
        <div><dt>${t('Modifiée')}</dt><dd>${x.esc(dateOf(full?.maj || ''))}</dd></div>
        <div><dt>${t('Lectures')}</dt><dd class="num">${fmtN(byId.get(d.id)?.vues ?? full?.vues ?? 0)}</dd></div>
      </dl>
      <div class="cb-links"><h3>${x.ico('arrow-bend-up-right')}${t('Liens sortants')} <b>${fmtN(out.length)}</b></h3>${out.length ? `<div class="cb-chips">${out.map(chip).join('')}</div>` : `<p class="cb-none-l">${t('Aucun lien.')}</p>`}
        <h3>${x.ico('arrow-bend-down-left')}${t('Notes qui pointent ici')} <b>${fmtN(inn.length)}</b></h3>${inn.length ? `<div class="cb-chips">${inn.map(chip).join('')}</div>` : `<p class="cb-none-l">${t('Aucune note ne pointe ici.')}</p>`}</div>`}
    </div>
    <footer class="cb-n-foot">
      <p class="cb-err" role="alert" hidden></p>
      <p class="cb-dirty" hidden>${t('Modifications non enregistrées')}</p>
      <div class="cb-acts">
        <button type="button" class="btn accent" data-a="save" disabled>${x.ico('floppy-disk')}<span>${isNew ? t('Créer la note') : t('Enregistrer')}</span></button>
        ${isNew ? '' : `<button type="button" class="btn ghost" data-a="move">${x.ico('arrows-left-right')}<span>${t('Déplacer')}</span></button>
        <button type="button" class="btn danger" data-a="trash" aria-label="${x.esc(t('Mettre à la corbeille'))}" data-tip="${x.esc(t('Mettre à la corbeille'))}">${x.ico('trash')}<span>${t('Mettre à la corbeille')}</span></button>`}</div>
    </footer>`;
  wirePanel(el, isNew);
  paintBanner(); showError(panelError && !panelState ? panelError : '');
  if (isSheet) wireGrip(el);
}

function branchOptions() {
  return [{ value: 'profil', label: NAME.profil, sub: t('commun à toutes les organisations') }, { heading: NAME.domaines },
    ...DOMAIN_SLOTS.map(b => ({ value: b, label: NAME[b] })), { heading: t('Autres branches') },
    ...['decisions', 'lecons', 'ressources'].map(b => ({ value: b, label: NAME[b] }))];
}

function wirePanel(el, isNew) {
  const d = draft, $p = s => el.querySelector(s);
  const title = $p('.cb-title'), body = $p('#cb-body'), src = $p('#cb-src');
  const grow = ta => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight + 2, ta === body ? Math.max(260, innerHeight * .5) : 140) + 'px'; };
  title.value = d.titre; body.value = d.body; src.value = d.source;
  const touch = () => {
    const dt = dirty();
    $p('[data-a=save]').disabled = !dt || panelState === 'gone' || busy || !d.titre.trim() || !d.body.trim();
    $p('.cb-dirty').hidden = !dt;
    const n = d.body.length; const c = $p('.cb-cnt');
    c.textContent = `${fmtN(n)} / ${fmtN(MAX_BODY)}`; c.classList.toggle('over', n > MAX_BODY);
    if (n > MAX_BODY) showError(t('Texte trop long : {n} caractères, {max} au plus.', { n: fmtN(n), max: fmtN(MAX_BODY) })); else if ($p('.cb-err').dataset.kind === 'len') showError('');
    $p('.cb-err').dataset.kind = n > MAX_BODY ? 'len' : '';
    if (n > MAX_BODY) $p('[data-a=save]').disabled = true;
  };
  title.oninput = () => { d.titre = title.value.replace(/\n/g, ' '); grow(title); touch(); };
  title.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); body.focus(); } };
  body.oninput = () => { d.body = body.value; grow(body); touch(); };
  src.oninput = () => { d.source = src.value; touch(); };
  $p('[data-slot=branch]').replaceWith(x.dropdown({ value: d.branche, label: t('Branche'), className: 'cb-dd', options: branchOptions(), onChange: v => { d.branche = v; $p('.cb-n-head').style.setProperty('--bc', COLOR[v]); if (v === 'profil') d.commun = false; paintShared(); touch(); } }));
  $p('[data-slot=conf]').replaceWith(x.segmented({ value: d.confiance, label: t('Confiance'), options: CONF, onChange: v => { d.confiance = v; touch(); } }));
  $p('[data-slot=verify]').replaceWith(x.toggle({ checked: d.a_verifier, label: t('À vérifier'), sub: t('Marque la note d’un halo en pointillés.'), onChange: v => { d.a_verifier = v; touch(); } }));
  // Shared: general knowledge for every organization. The profil is always shared, so it has no switch.
  const sharedf = $p('[data-slot=sharedf]');
  const paintShared = () => { sharedf.hidden = d.branche === 'profil'; sharedf.replaceChildren(x.toggle({ checked: !!d.commun, label: t('Commune'), sub: t('Pour toutes les organisations.'), onChange: v => { d.commun = v; touch(); } })); };
  paintShared();
  $p('[data-slot=tab]').replaceWith(x.segmented({ value: tab, label: t('Texte'), options: [{ value: 'edit', label: t('Édition'), icon: 'pencil-simple' }, { value: 'view', label: t('Aperçu'), icon: 'eye' }], onChange: v => { tab = v; paintTab(); } }));
  const paintTab = () => {
    const edit = tab === 'edit';
    body.hidden = !edit; $p('.cb-prev').hidden = edit;
    if (edit) grow(body); else { const pv = $p('.cb-prev'); pv.innerHTML = d.body.trim() ? md(d.body, d.branche) : `<p class="cb-none-l">${t('Rien à afficher.')}</p>`; }
  };
  $p('.cb-prev').addEventListener('click', e => { const l = e.target.closest('.cb-wl[data-id]'); if (l) selectNote(l.dataset.id); });
  // Tags: chips, Enter or a comma adds one, Backspace on an empty field removes the last.
  const tags = $p('[data-slot=tags]');
  const paintTags = () => {
    tags.innerHTML = d.tags.map((g, i) => `<span class="cb-tagc">${x.esc(g)}<button type="button" data-i="${i}" aria-label="${x.esc(t('Retirer l’étiquette {nom}', { nom: g }))}">${x.ico('x')}</button></span>`).join('') + `<input id="cb-tag-in" type="text" maxlength="40" autocomplete="off" placeholder="${x.esc(d.tags.length ? '' : t('Ajouter une étiquette'))}" ${d.tags.length >= 12 ? 'disabled' : ''}>`;
    const inp = tags.querySelector('input');
    const add = () => { const v = inp.value.replace(/[,\[\]]/g, '').trim().toLowerCase().slice(0, 40); inp.value = ''; if (v && !d.tags.includes(v) && d.tags.length < 12) { d.tags.push(v); paintTags(); tags.querySelector('input').focus(); touch(); } };
    inp.onkeydown = e => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(); } else if (e.key === 'Backspace' && !inp.value && d.tags.length) { d.tags.pop(); paintTags(); tags.querySelector('input').focus(); touch(); } };
    inp.onblur = add;
    tags.onclick = e => { const b = e.target.closest('button[data-i]'); if (b) { d.tags.splice(+b.dataset.i, 1); paintTags(); tags.querySelector('input').focus(); touch(); } else if (e.target === tags) inp.focus(); };
  };
  paintTags(); paintTab(); grow(title); touch();
  $p('[data-a=closepanel]').onclick = closePanel;
  $p('[data-a=save]').onclick = () => save();
  $p('[data-a=move]')?.addEventListener('click', e => x.openMenu(e.currentTarget, [...DOMAIN_SLOTS.map(b => ({ b, label: `${NAME.domaines} · ${NAME[b]}` })), ...['decisions', 'lecons', 'ressources', 'profil'].map(b => ({ b, label: NAME[b] }))]
    .map(o => ({ label: o.label, iconHtml: `<i class="cb-dot" style="--bc:${COLOR[o.b]}"></i>`, selected: o.b === (orig ? JSON.parse(orig)[1] : d.branche), run: () => { d.branche = o.b; save(); } }))));
  $p('[data-a=trash]')?.addEventListener('click', () => trashNote());
  el.querySelector('.cb-links')?.addEventListener('click', e => { const l = e.target.closest('.cb-link'); if (l) selectNote(l.dataset.id); });
  el.onkeydown = e => { if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); if (!$p('[data-a=save]').disabled) save(); } };
}

function showError(msg) {
  const el = $('.cb-err'); if (!el) return;
  el.hidden = !msg; el.innerHTML = msg ? `${x.ico('warning-circle')}<span>${x.esc(msg)}</span>` : '';
}

async function save() {
  if (!draft || busy) return;
  const d = draft, isNew = !d.id, was = orig ? JSON.parse(orig) : null, before = was ? was[1] : d.branche, wasShared = was ? !!was[7] : !!d.commun;
  busy = true; showError(''); const btn = $('[data-a=save]'); if (btn) btn.disabled = true;
  try {
    const r = await x.api('PUT', base() + '/note', { id: d.id || undefined, titre: d.titre, branche: isNew ? d.branche : before, body: d.body, tags: d.tags, source: d.source, confiance: d.confiance, a_verifier: d.a_verifier, ...(isNew && d.commun ? { commun: true } : {}) });
    let id = r.id;
    if (!isNew && (d.branche !== before || !!d.commun !== wasShared)) id = (await x.api('POST', base() + '/move', { id, branche: d.branche, commun: !!d.commun })).id;
    x.toast(isNew ? t('Note créée') : t('Note enregistrée'));
    if (isNew) pulseId = id;
    busy = false; draft = null; orig = ''; sel = null;
    await load();
    await selectNote(id);
  } catch (e) {
    busy = false; panelError = explain(e); showError(panelError);
    if (btn) btn.disabled = !dirty();
  }
}

async function trashNote() {
  const n = draft; if (!n?.id) return;
  const ok = await x.confirmBox({ title: t('Mettre cette note à la corbeille ?'), text: t('« {titre} » : 1 note. Vous pourrez la restaurer depuis la corbeille.', { titre: n.titre }), ok: t('Mettre à la corbeille'), danger: true, icon: 'trash' });
  if (!ok) return;
  try {
    await x.api('POST', base() + '/forget', { id: n.id });
    x.toast(t('Note mise à la corbeille'));
    draft = null; orig = ''; sel = null; $('.cb-note').hidden = true; $('.cb-body').classList.remove('has-note'); syncSheet();
    await load();
  } catch (e) { showError(explain(e)); }
}

/** The sheet of a narrow screen closes by pulling its grip down. */
function wireGrip(el) {
  const grip = el.querySelector('.cb-grip'); let y0 = null, dy = 0;
  grip.onpointerdown = e => { y0 = e.clientY; dy = 0; grip.setPointerCapture(e.pointerId); el.classList.add('pulling'); };
  grip.onpointermove = e => { if (y0 === null) return; dy = Math.max(0, e.clientY - y0); el.style.transform = `translateY(${dy}px)`; };
  const end = () => { if (y0 === null) return; y0 = null; el.classList.remove('pulling'); el.style.transform = ''; if (dy > 90) closePanel(); };
  grip.onpointerup = end; grip.onpointercancel = end;
}

// ---------- Minimal safe Markdown ----------

/** Escapes first, then headings, bold, italic, code, lists, links and [[note links]]. Nothing else gets through. */
function md(src, from = '') {
  const blocks = [];
  src = String(src).replace(/[\u0000\u0001]/g, '').replace(/```[\w-]*\n?([\s\S]*?)```/g, (_, c) => { blocks.push(`<pre><code>${x.esc(c.replace(/\n$/, ''))}</code></pre>`); return `\u0000${blocks.length - 1}\u0000`; });
  const resolve = ref => {
    if (byId.has(ref)) return ref;
    const c = slugs.get(ref) || [];
    return c.find(i => byId.get(i).branche === from) || c[0] || '';
  };
  const inline = s => {
    const codes = [];
    let o = x.esc(s).replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0001${codes.length - 1}\u0001`; });
    o = o.replace(/\[\[([^\]]{1,120})\]\]/g, (_, ref) => { const id = resolve(ref.trim()); return id ? `<button type="button" class="cb-wl" data-id="${x.esc(id)}">${x.esc(byId.get(id).titre)}</button>` : `<span class="cb-wl miss">${ref}</span>`; })
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    return o.replace(/\u0001(\d+)\u0001/g, (_, i) => `<code>${x.esc(codes[+i])}</code>`);
  };
  const out = []; let list = null, para = [];
  const flush = () => {
    if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; }
    if (list) { out.push(`<${list.tag}>${list.items.map(i => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`); list = null; }
  };
  for (const line of src.split('\n')) {
    const code = /^\u0000(\d+)\u0000$/.exec(line);
    if (code) { flush(); out.push(blocks[+code[1]]); continue; }
    const hd = /^(#{1,6})\s+(.*)/.exec(line);
    if (hd) { flush(); const n = Math.min(hd[1].length + 2, 5); out.push(`<h${n}>${inline(hd[2])}</h${n}>`); continue; }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { flush(); out.push('<hr>'); continue; }
    const li = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)/.exec(line);
    if (li) { const tag = li[2] ? 'ol' : 'ul'; if (para.length) flush(); if (list && list.tag !== tag) flush(); list ||= { tag, items: [] }; list.items.push(li[3]); continue; }
    if (!line.trim()) { flush(); continue; }
    if (list) flush();
    para.push(line);
  }
  flush();
  return out.join('').replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[+i] || '');
}

// ---------- Upkeep ----------

function openMaintMenu(anchor) {
  const rv = reviewList().length, dp = dupList().length, tr = data.trash.length;
  x.openMenu(anchor, [
    { label: t('À revoir'), sub: t('Confiance faible, à vérifier, ou ancienne et peu lue'), icon: 'ph ph-magnifying-glass-plus', hint: fmtN(rv), run: () => openMaint('review') },
    { label: t('Doublons'), sub: t('Paires de notes proches, à fusionner'), icon: 'ph ph-copy', hint: fmtN(dp), run: () => openMaint('dups') },
    { label: t('Purger une branche'), sub: t('Tout part à la corbeille'), icon: 'ph ph-broom', run: () => openMaint('purge') },
    { sep: true },
    { label: t('Exporter'), icon: 'ph ph-export', disabled: !data.notes.length, run: () => exportBrain() },
    { label: t('Importer'), sub: t('Fusionne avec les notes actuelles'), icon: 'ph ph-download-simple', run: () => importBrain() },
    { sep: true },
    { label: t('Corbeille'), sub: t('Restaurer ou supprimer pour de bon'), icon: 'ph ph-trash', hint: fmtN(tr), run: () => { setBranch('trash'); } },
  ]);
}

/** Saves every note this organization sees in one file: Downloads in the desktop app, a download in a browser. */
async function exportBrain() {
  try {
    if (window.__MARCEL_DESKTOP__) {
      const r = await x.api('POST', base() + '/export');
      return x.toast(t('{n} notes exportées dans {path}', { n: fmtN(r.count), path: r.path }), 'info', 'export');
    }
    const bundle = await x.api('GET', base() + '/export');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 1) + '\n'], { type: 'application/json' }));
    a.download = `cerebro-${bundle.exported}.json`;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10e3);
    x.toast(t('{n} notes exportées.', { n: fmtN(bundle.notes.length) }), 'info', 'export');
  } catch (e) { x.toast(explain(e), 'error'); }
}

/** Merges an export into the brain: new notes are added, a note in both keeps its most recent text. */
function importBrain() {
  const input = x.h('<input type="file" accept=".json,application/json" hidden>');
  document.body.append(input);
  input.onchange = async () => {
    const file = input.files?.[0]; input.remove();
    if (!file) return;
    try {
      const r = await fetch(base() + '/import', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: await file.text() });
      const out = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(new Error(out.key ? t(out.key, out.vars) : out.error ? t(out.error) : t('Erreur {status}', { status: r.status })), { status: r.status });
      const parts = [t('{n} ajoutées', { n: fmtN(out.created) }), t('{n} mises à jour', { n: fmtN(out.updated) }), ...(out.refused ? [t('{n} refusées', { n: fmtN(out.refused) })] : [])];
      x.toast(parts.join(' · '), 'info', out.refused ? 'warning' : 'download-simple');
      await load();
    } catch (e) { x.toast(explain(e), 'error'); }
  };
  input.click();
}

const miniNote = (n, extra = '') => `<span class="cb-mn" style="--bc:${COLOR[n.branche]}"><i class="cb-dot"></i><span class="cb-mt"><b>${x.esc(n.titre)}</b><small>${x.esc(fullName(n.branche))} · ${x.ico('eye')}${fmtN(n.vues)} · ${x.esc(rel(n.maj))}</small></span>${extra}</span>`;

function openMaint(kind) {
  maint?.close();
  const titles = { review: [t('À revoir'), 'magnifying-glass-plus'], dups: [t('Doublons'), 'copy'], purge: [t('Purger une branche'), 'broom'] };
  const [title, icon] = titles[kind];
  const { el, close } = x.dialog(`<header><h2>${x.ico(icon, 'duotone')} ${x.esc(title)}</h2><p data-slot="sub"></p></header><div class="body cb-dbody"></div><footer><button class="btn ghost" data-a="ok">${t('Fermer')}</button></footer>`, { html: true, className: 'cb-dlg', onClose: () => { if (maint?.el === el) maint = null; } });
  const body = el.querySelector('.cb-dbody'), sub = el.querySelector('[data-slot=sub]');
  el.querySelector('[data-a=ok]').onclick = () => close();
  const open = id => { close(); selectNote(id, { focus: true }); };
  const render = () => {
    if (kind === 'review') {
      const list = reviewList().sort((a, b) => reviewReasons(b).length - reviewReasons(a).length || a.titre.localeCompare(b.titre));
      sub.textContent = t('Notes à relire : confiance faible, « à vérifier », ou plus de six mois sans mise à jour et peu lues.');
      body.innerHTML = list.length ? `<div class="cb-mlist">${list.map(n => `<button type="button" class="cb-mrow" data-id="${x.esc(n.id)}">${miniNote(n, `<span class="cb-why-l">${reviewReasons(n).map(r => `<em class="${r}">${x.esc(REASON[r])}</em>`).join('')}</span>`)}${x.ico('caret-right')}</button>`).join('')}</div>`
        : `<p class="cb-dempty">${x.ico('seal-check', 'duotone')}${t('Rien à revoir : le cerveau est en bonne santé.')}</p>`;
      body.querySelectorAll('.cb-mrow').forEach(r => r.onclick = () => open(r.dataset.id));
    } else if (kind === 'dups') {
      const pairs = dupList();
      sub.textContent = t('Deux notes proches : gardez-en une. Le texte de l’autre est ajouté à la fin, elle part à la corbeille.');
      body.innerHTML = pairs.length ? pairs.map((p, i) => `<div class="cb-pair" data-i="${i}">${[p.a, p.b].map((id, j) => `<div class="cb-pc">${miniNote(byId.get(id))}<p class="cb-pr">${x.esc(byId.get(id).resume)}</p><div class="cb-pa"><button type="button" class="btn sm" data-o="${j}">${x.ico('arrow-square-out')}<span>${t('Ouvrir')}</span></button><button type="button" class="btn sm accent" data-k="${j}">${x.ico('git-merge')}<span>${t('Garder celle-ci')}</span></button></div></div>`).join(`<span class="cb-vs" aria-hidden="true">${x.ico('arrows-merge')}</span>`)}</div>`).join('')
        : `<p class="cb-dempty">${x.ico('seal-check', 'duotone')}${t('Aucun doublon.')}</p>`;
      body.querySelectorAll('.cb-pair').forEach(card => {
        const p = pairs[+card.dataset.i], ids = [p.a, p.b];
        card.querySelectorAll('[data-o]').forEach(b => b.onclick = () => open(ids[+b.dataset.o]));
        card.querySelectorAll('[data-k]').forEach(b => b.onclick = () => mergePair(ids[+b.dataset.k], ids[1 - +b.dataset.k]));
      });
    } else {
      sub.textContent = t('Toutes les notes de la branche choisie vont à la corbeille. Vous pourrez les restaurer.');
      const rows = [['profil'], ['domaines'], ...DOMAIN_SLOTS.map(b => [b, true]), ['decisions'], ['lecons'], ['ressources']].map(([b, subi]) => ({ b, subi, n: b === 'domaines' ? data.notes.filter(n => n.branche.startsWith('domaines/')).length : data.notes.filter(n => n.branche === b).length }));
      body.innerHTML = `<div class="cb-mlist">${rows.map(r => `<div class="cb-prow ${r.subi ? 'sub' : ''}" style="--bc:${COLOR[r.b] || 'var(--accent)'}"><i class="cb-dot"></i><span class="cb-pn">${x.esc(nameOf(r.b))}${r.b === 'profil' ? `<small>${t('commun à toutes les organisations')}</small>` : ''}</span><b class="cb-bc ${r.n ? '' : 'zero'}">${fmtN(r.n)}</b><button type="button" class="btn sm danger" data-p="${x.esc(r.b)}" ${r.n ? '' : 'disabled'}>${x.ico('broom')}<span>${t('Purger')}</span></button></div>`).join('')}</div>`;
      body.querySelectorAll('[data-p]').forEach(b => b.onclick = () => purgeBranch(b.dataset.p, rows.find(r => r.b === b.dataset.p).n));
    }
  };
  maint = { el, render, close };
  render();
  setTimeout(() => el.querySelector('.cb-mrow, [data-k], [data-p]:not(:disabled), [data-a=ok]')?.focus({ preventScroll: true }), 60);
}

async function mergePair(keepId, dropId) {
  const keep = byId.get(keepId), drop = byId.get(dropId);
  if (!keep || !drop) return;
  const ok = await x.confirmBox({ title: t('Fusionner ces deux notes ?'), text: t('Le texte de « {drop} » sera ajouté à « {keep} ». « {drop} » ira à la corbeille : 2 notes deviennent 1.', { keep: keep.titre, drop: drop.titre }), ok: t('Fusionner'), danger: true, icon: 'git-merge' });
  if (!ok) return;
  try { await x.api('POST', base() + '/merge', { keep: keepId, drop: dropId }); x.toast(t('Notes fusionnées')); if (sel === dropId) { sel = null; draft = null; } await load(); } catch (e) { x.toast(explain(e), 'error'); }
}

async function purgeBranch(b, n) {
  if (!n) return;
  const shared = b === 'profil' ? ' ' + t('Le profil est commun à toutes les organisations.') : '';
  const ok = await x.confirmBox({ title: t(plural(n, 'Mettre {n} note à la corbeille ?', 'Mettre {n} notes à la corbeille ?'), { n: fmtN(n) }), text: t('Toutes les notes de « {branche} » : {count}. Vous pourrez les restaurer.', { branche: fullName(b), count: countText(n) }) + shared, ok: t('Purger'), danger: true, icon: 'broom' });
  if (!ok) return;
  try {
    const r = await x.api('POST', base() + '/purge', { branche: b });
    x.toast(t(plural(r.count, '{n} note mise à la corbeille', '{n} notes mises à la corbeille'), { n: fmtN(r.count) }));
    if (sel && !byId.has(sel)) { sel = null; draft = null; }
    sel = null; draft = null; $('.cb-note').hidden = true; $('.cb-body').classList.remove('has-note'); syncSheet();
    await load();
  } catch (e) { x.toast(explain(e), 'error'); }
}
