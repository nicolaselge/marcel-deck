// Marcel Deck — git: where each session stands (repository, branch, HEAD), the moves Claude makes during a turn,
// the branch switch, and the diff view (uncommitted work, whole branch, whole session, one commit).
// app.js passes its helpers in `x` (no globals shared between modules).

import { t, locale } from './i18n.js';
import { openInEditor } from './external.js';
import { mountGraph } from './gitgraph.js';

let x;
let view = null;      // the open diff view: { el, sid, scope, ref, commit, data, collapsed, filter, seq }
let reloadTimer = null;

export function initGit(helpers) {
  x = helpers;
  // Idle sessions: git can move without Claude (terminal, editor). Look at the visible ones from time to time.
  setInterval(() => {
    if (document.hidden) return;
    for (const id of x.visibleSessions()) if (x.status(x.state.sessions.get(id)) !== 'running') x.api('GET', `/api/sessions/${id}/git`).catch(() => {});
  }, 12000);
}
export const gitOpen = () => !!view;

const $ = (s, el) => el.querySelector(s);
const num = n => new Intl.NumberFormat(locale()).format(n);
const plural = (n, one, many) => n > 1 ? t(many, { n: num(n) }) : t(one, { n: num(n) });
const branchName = g => g.detached ? t('HEAD détachée') : (g.branch || t('Pas encore de commit'));
const ACTIONS = { commit: 'Commit', amend: 'Commit corrigé', reset: 'Retour en arrière (reset)', merge: 'Fusion', rebase: 'Rebase', pull: 'Pull', 'cherry-pick': 'Cherry-pick', revert: 'Annulation (revert)', other: 'Déplacement de HEAD' };
const actIcon = a => a === 'branch' ? 'git-branch' : a === 'merge' || a === 'pull' ? 'git-merge' : a === 'reset' || a === 'revert' ? 'arrow-counter-clockwise' : 'git-commit';
/** Opens a file of the repository in the code editor of the session's organization (a link: no command runs). */
function openOutside(sid, path, line) {
  const s = x.state.sessions.get(sid);
  if (!openInEditor(x.state.orgs.find(o => o.id === s?.orgId)?.editor, path, line)) x.toast(t("Le lien de l'éditeur de code n'est pas valide. Corrigez-le dans les réglages de l'organisation."), 'error');
}
/** A file of the repository in the editor of the deck. It shows the folder of the session: a file above it goes to the code editor. */
function openFile(sid, path) {
  const cwd = (x.state.sessions.get(sid)?.cwd || '').replace(/[\\/]+$/, '');
  path.startsWith(cwd + '/') ? x.openEditor(sid, { path: path.slice(cwd.length + 1) }) : openOutside(sid, path);
}
const STATE_NAMES = { rebase: 'Rebase en cours', merge: 'Fusion en cours', 'cherry-pick': 'Cherry-pick en cours', revert: 'Annulation en cours (revert)', bisect: 'Bisect en cours' };

// ---------- Chip in the pane header ----------

/** Paints (or removes) the git chip of a pane. `s.git` comes with the session list and with live `git` messages. */
export function paintGit(pane, s) {
  const bar = $('.pane-acts', pane);
  if (!bar) return;
  let chip = $('.git-chip', bar);
  const g = s?.git;
  if (!g) { chip?.remove(); return; }
  if (!chip) {
    chip = x.h('<button type="button" class="git-chip"></button>');
    chip.onclick = () => gitPanel(chip, pane.dataset.sid);
    bar.prepend(chip);
  }
  const key = JSON.stringify(g);
  if (chip.dataset.k === key) return;
  const moved = chip.dataset.k && (JSON.parse(chip.dataset.k).head !== g.head || JSON.parse(chip.dataset.k).branch !== g.branch);
  chip.dataset.k = key;
  chip.classList.toggle('detached', !!g.detached);
  chip.classList.toggle('warn', !!(g.conflicts || g.state));
  const label = `${t('Git')} : ${branchName(g)}${g.head ? `, ${g.head}` : ''}${g.changed ? `, ${plural(g.changed, '{n} fichier modifié', '{n} fichiers modifiés')}` : ''}`;
  chip.setAttribute('aria-label', label);
  chip.dataset.tip = t('Branche, commits et modifications');
  chip.innerHTML = `${x.ico(g.detached ? 'git-commit' : 'git-branch')}<span class="gb">${x.esc(g.detached ? g.head : (g.branch || '∅'))}</span>${g.changed ? `<span class="gd" aria-hidden="true">${num(g.changed)}</span>` : ''}`;
  if (moved) { chip.classList.remove('moved'); void chip.offsetWidth; chip.classList.add('moved'); }
}

/** Live message from the server: the git state of a session changed. */
export function onGit(id, git) {
  const s = x.state.sessions.get(id);
  if (s) s.git = git;
  for (const pane of document.querySelectorAll(`.pane[data-sid="${id}"]`)) paintGit(pane, s);
  if (view?.sid === id) { clearTimeout(reloadTimer); reloadTimer = setTimeout(() => view.graph ? view.graph.refresh() : loadView(true), 400); }
}

// ---------- Line in the transcript when HEAD or the branch moves ----------

export function gitEvent(ev, sid) {
  const short = `<code>${x.esc(ev.head || '')}</code>`;
  let text;
  if (ev.action === 'branch') {
    text = ev.detached ? t('HEAD détachée sur {sha}', { sha: short })
      : ev.from ? t('Branche {to}, depuis {from}', { to: `<b>${x.esc(ev.branch)}</b>`, from: `<b>${x.esc(ev.from)}</b>` })
      : t('Branche {to}', { to: `<b>${x.esc(ev.branch)}</b>` });
  } else text = `${t(ACTIONS[ev.action] || 'Commit')} ${short} <span class="gs">${x.esc(ev.subject || '')}</span>`;
  const el = x.h(`<button type="button" class="ev-git" data-a="${x.esc(ev.action)}">${x.ico(actIcon(ev.action))}<span class="gt">${text}</span>${ev.action === 'branch' ? short : ''}</button>`);
  el.dataset.tip = ev.action === 'commit' || ev.action === 'amend' ? t('Voir ce commit') : t('Voir les modifications de la branche');
  const one = ev.action === 'commit' || ev.action === 'amend';
  el.onclick = () => one ? openGitView(sid, { scope: 'commit', ref: ev.head }) : openGitView(sid, { scope: 'branch' });
  return el;
}

// ---------- Panel under the chip ----------

async function gitPanel(anchor, sid) {
  const box = x.h(`<div class="git-pop"><p class="gp-load">${x.ico('circle-notch')} ${t('Lecture du dépôt…')}</p></div>`);
  const pop = x.popover(anchor, box, { minWidth: 340 });
  let d;
  try { d = await x.api('GET', `/api/sessions/${sid}/git`); } catch (e) { box.innerHTML = `<p class="gp-load">${x.esc(e.message)}</p>`; return; }
  const g = d.git;
  if (!g) { box.innerHTML = `<p class="gp-load">${t('Ce dossier n\'est plus un dépôt git.')}</p>`; return; }
  const rel = [];
  if (g.base && g.base !== g.branch) rel.push(`<span class="gp-rel"><b>↑${num(g.aheadBase)}</b> <b>↓${num(g.behindBase)}</b> ${t('par rapport à {b}', { b: `<i>${x.esc(g.base)}</i>` })}</span>`);
  if (g.upstream && g.upstream !== g.base) rel.push(`<span class="gp-rel"><b>↑${num(g.ahead)}</b> <b>↓${num(g.behind)}</b> ${t('par rapport à {b}', { b: `<i>${x.esc(g.upstream)}</i>` })}</span>`);
  const trail = (d.trail || []).slice(-8).reverse();
  box.innerHTML = `
    <div class="gp-repo">${x.ico('git-fork')}<b>${x.esc(g.name)}</b>${g.state ? `<span class="gp-state">${x.ico('warning')}${t(STATE_NAMES[g.state] || g.state)}</span>` : ''}</div>
    <div class="gp-head">
      <div class="gp-branch">${x.ico(g.detached ? 'git-commit' : 'git-branch')}<b>${x.esc(branchName(g))}</b></div>
      ${g.head ? `<div class="gp-commit"><code>${x.esc(g.head)}</code><span>${x.esc(g.subject || '')}</span></div>` : ''}
      ${rel.length ? `<div class="gp-rels">${rel.join('')}</div>` : ''}
    </div>
    <div class="gp-work ${g.changed ? '' : 'clean'}">${g.changed
      ? `<span>${plural(g.changed, '{n} fichier modifié', '{n} fichiers modifiés')}</span><span class="pm"><b class="a">+${num(g.add)}</b><b class="d">−${num(g.del)}</b></span>${g.conflicts ? `<span class="gp-state">${x.ico('warning')}${plural(g.conflicts, '{n} conflit', '{n} conflits')}</span>` : ''}`
      : `${x.ico('check-circle')}<span>${t('Aucune modification en cours')}</span>`}</div>
    <div class="gp-acts">
      <button type="button" class="btn sm" data-a="graph">${x.ico('graph')}<span>${t('Graphe')}</span></button>
      <button type="button" class="btn sm" data-a="switch">${x.ico('swap')}<span>${t('Changer de branche')}</span></button>
      <button type="button" class="btn sm accent" data-a="diff">${x.ico('git-diff')}<span>${t('Voir les modifications')}</span></button>
    </div>
    ${trail.length || d.start ? `<div class="gp-trail"><h4>${t('Parcours de la session')}</h4><ol>
      ${trail.map(m => `<li data-a="${x.esc(m.action)}">${x.ico(actIcon(m.action))}<span class="gt">${m.action === 'branch' ? `<b>${x.esc(m.detached ? t('HEAD détachée') : m.branch)}</b>` : x.esc(m.action === 'commit' ? (m.subject || '') : `${t(ACTIONS[m.action] || 'Commit')} ${m.subject || ''}`)}</span><code>${x.esc(m.head)}</code><time>${new Date(m.ts).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })}</time></li>`).join('')}
      ${d.start ? `<li data-a="start">${x.ico('flag')}<span class="gt">${t('Début de la session')}${d.start.branch ? ` : <b>${x.esc(d.start.branch)}</b>` : ''}</span><code>${x.esc((d.start.head || '').slice(0, 7))}</code><time>${new Date(d.start.at).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })}</time></li>` : ''}
    </ol></div>` : ''}`;
  $('[data-a=diff]', box).onclick = () => { pop.close(); openGitView(sid, { scope: g.changed ? 'work' : 'branch' }); };
  $('[data-a=graph]', box).onclick = () => { pop.close(); openGitView(sid, { scope: 'graph' }); };
  $('[data-a=switch]', box).onclick = () => branchPicker(anchor, sid);
}

/** List of branches with a search field. Typing a new name offers to create the branch. */
export async function branchPicker(anchor, sid) {
  const box = x.h(`<div class="git-pop pick">
    <div class="search-wrap">${x.ico('magnifying-glass')}<input class="field-input" type="text" autocomplete="off" spellcheck="false" aria-label="${t('Chercher ou créer une branche')}" placeholder="${t('Chercher ou créer une branche')}"></div>
    <div class="gb-list" role="listbox" aria-label="${t('Branches')}"><p class="gp-load">${x.ico('circle-notch')} ${t('Lecture des branches…')}</p></div>
  </div>`);
  const pop = x.popover(anchor, box, { minWidth: 340 });
  const input = $('input', box), list = $('.gb-list', box);
  let data = { local: [], remote: [] };
  const go = async (branch, create) => {
    list.inert = true;
    const done = () => x.toast(create ? t('Branche {b} créée', { b: branch }) : t('Branche {b}', { b: branch }), 'info', 'git-branch');
    try {
      await x.api('POST', `/api/sessions/${sid}/git/checkout`, { branch, create });
      pop.close();
      done();
    } catch (e) {
      list.inert = false;
      if (e.status !== 409 || !e.data?.procs?.length) return x.toast(e.message, 'error');
      // Processes run in this working tree (a dev server, a watcher): the files would change under them. The user chooses.
      pop.close();
      if (!(await x.branchGuard(e.data.procs))) return;
      try { await x.api('POST', `/api/sessions/${sid}/git/checkout`, { branch, create, force: true }); done(); }
      catch (err) { x.toast(err.message, 'error'); }
    }
  };
  const row = (b, remote) => {
    const el = x.h(`<button type="button" class="gb-row ${b.current ? 'on' : ''}" role="option" aria-selected="${!!b.current}">
      ${x.ico(b.current ? 'check' : remote ? 'cloud' : 'git-branch')}<span class="gb-n"><b>${x.esc(b.name)}</b><small>${x.esc(b.subject || '')}</small></span><code>${x.esc(b.head)}</code></button>`);
    if (b.current) el.disabled = true; else el.onclick = () => go(b.name, false);
    return el;
  };
  const paint = () => {
    const q = input.value.trim().toLowerCase();
    const hit = b => !q || b.name.toLowerCase().includes(q);
    const local = data.local.filter(hit), remote = data.remote.filter(hit);
    list.innerHTML = '';
    const typed = input.value.trim();
    if (typed && ![...data.local, ...data.remote].some(b => b.name === typed)) {
      const mk = x.h(`<button type="button" class="gb-row new" role="option" aria-selected="false">${x.ico('plus')}<span class="gb-n"><b>${t('Créer la branche {b}', { b: x.esc(typed) })}</b><small>${t('À partir de la position actuelle')}</small></span></button>`);
      mk.onclick = () => go(typed, true);
      list.append(mk);
    }
    for (const b of local) list.append(row(b, false));
    if (remote.length) { list.append(x.h(`<div class="menu-label">${t('Branches distantes')}</div>`)); for (const b of remote) list.append(row(b, true)); }
    if (!list.children.length) list.append(x.h(`<p class="gp-load">${t('Aucune branche ne correspond.')}</p>`));
  };
  input.oninput = paint;
  input.onkeydown = e => {
    if (e.key === 'Enter') { e.preventDefault(); list.querySelector('.gb-row:not(:disabled)')?.click(); }
    if (e.key === 'ArrowDown') { e.preventDefault(); list.querySelector('.gb-row:not(:disabled)')?.focus(); }
  };
  list.onkeydown = e => {
    const rows = [...list.querySelectorAll('.gb-row:not(:disabled)')], i = rows.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); rows[Math.min(i + 1, rows.length - 1)]?.focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); i <= 0 ? input.focus() : rows[i - 1].focus(); }
  };
  if (matchMedia('(pointer: fine)').matches) input.focus({ preventScroll: true });
  try { data = await x.api('GET', `/api/sessions/${sid}/git/branches`); paint(); }
  catch (e) { list.innerHTML = `<p class="gp-load">${x.esc(e.message)}</p>`; }
}

// ---------- Diff view ----------

const SCOPES = () => [
  { value: 'graph', label: t('Graphe'), icon: 'ph ph-graph' },
  { value: 'work', label: t('En cours'), icon: 'ph ph-pencil-simple-line' },
  { value: 'branch', label: t('Branche'), icon: 'ph ph-git-branch' },
  { value: 'session', label: t('Session'), icon: 'ph ph-chats-circle' },
];
const STATUS = { M: ['M', 'Modifié'], A: ['A', 'Ajouté'], D: ['D', 'Supprimé'], R: ['R', 'Renommé'], C: ['C', 'Copié'], T: ['T', 'Type changé'], U: ['!', 'Conflit'], '?': ['N', 'Nouveau, pas encore suivi'] };

export function openGitView(sid, { scope = 'work', ref = '', file = '' } = {}) {
  const s = x.state.sessions.get(sid);
  if (!s) return;
  x.beforeView?.();
  if (!view) {
    const el = x.h(`<section class="gitview" id="gitView" aria-label="${t('Modifications')}">
      <header class="gv-head">
        <div class="gv-title"><h1>${t('Modifications')}</h1><div class="gv-where"></div></div>
        <div class="gv-tools"><div data-slot="scope"></div><div data-slot="base"></div>
          <button class="ibtn" data-a="reload" aria-label="${t('Actualiser')}" data-tip="${t('Actualiser')}">${x.ico('arrow-clockwise')}</button>
          <button class="ibtn" data-a="close" aria-label="${t('Revenir aux sessions')}" data-tip="${t('Revenir aux sessions')}" data-kbd="esc">${x.ico('x')}</button></div>
      </header>
      <div class="gv-sum"></div>
      <div class="gv-body">
        <aside class="gv-side" aria-label="${t('Fichiers modifiés')}">
          <div class="search-wrap">${x.ico('funnel')}<input class="field-input" type="text" autocomplete="off" spellcheck="false" aria-label="${t('Filtrer les fichiers')}" placeholder="${t('Filtrer les fichiers')}"></div>
          <div class="gv-files" role="list"></div>
          <div class="gv-commits" hidden></div>
        </aside>
        <div class="gv-patches" tabindex="-1"></div>
      </div>
    </section>`);
    view = { el, collapsed: new Set(), filter: '', seq: 0 };
    $('[data-a=close]', el).onclick = closeGitView;
    $('[data-a=reload]', el).onclick = () => view.graph ? view.graph.refresh() : loadView(true);
    $('.gv-side input', el).oninput = e => { view.filter = e.target.value.trim().toLowerCase(); paintFiles(); };
    el.addEventListener('keydown', e => { if (e.key === 'Escape' && !document.querySelector('.scrim, .popover')) { e.stopPropagation(); if (view.graph?.escape()) return; view.scope === 'commit' ? setScope(view.back || 'branch') : closeGitView(); } });
    document.getElementById('app').append(el);
    document.getElementById('app').classList.add('git-on');
    document.getElementById('stage').inert = true;
  }
  Object.assign(view, { sid, scope, ref, back: scope === 'commit' ? (view.scope && view.scope !== 'commit' ? view.scope : 'branch') : null, data: null, want: file });
  view.collapsed.clear();
  paintHead();
  loadView(false);
  (view.graph ? $('.gg-list', view.el) : $('.gv-patches', view.el)).focus({ preventScroll: true });
}

export function closeGitView() {
  if (!view) return;
  clearTimeout(reloadTimer);
  view.io?.disconnect();
  view.graph?.destroy();
  view.el.remove(); view = null;
  document.getElementById('stage').inert = false;
  document.getElementById('app').classList.remove('git-on');
}

function setScope(scope, ref = '') {
  Object.assign(view, { scope, ref, back: scope === 'commit' ? (view.scope !== 'commit' ? view.scope : view.back) : null, data: null });
  view.collapsed.clear();
  paintHead();
  loadView(false);
}

function paintHead() {
  const el = view.el, s = x.state.sessions.get(view.sid), g = s?.git;
  const where = $('.gv-where', el);
  where.innerHTML = `<span class="gv-s">${x.esc(s?.title || '')}</span>${g ? `<button type="button" class="git-chip in-view">${x.ico(g.detached ? 'git-commit' : 'git-branch')}<span class="gb">${x.esc(g.detached ? g.head : (g.branch || '∅'))}</span>${x.ico('caret-down')}</button>` : ''}`;
  const chip = $('.git-chip', where);
  if (chip) { chip.setAttribute('aria-label', t('Changer de branche')); chip.dataset.tip = t('Changer de branche'); chip.onclick = () => branchPicker(chip, view.sid); }
  const tools = $('.gv-tools', el);
  const old = $('.seg, [data-slot=scope], .gv-back', tools);
  if (view.scope === 'commit') {
    const back = x.h(`<button type="button" class="btn sm ghost gv-back">${x.ico('arrow-left')}<span>${t('Tous les commits')}</span></button>`);
    back.onclick = () => setScope(view.back || 'branch');
    old.replaceWith(back);
  } else {
    const seg = x.segmented({ value: view.scope, label: t('Ce que vous comparez'), options: SCOPES(), onChange: v => setScope(v) });
    old.replaceWith(seg);
  }
}

/** The graph takes the place of the file list and the patches; the other scopes give it back. */
function paintMode() {
  const on = view.scope === 'graph';
  if (view.graph && (!on || view.graphSid !== view.sid)) { view.graph.destroy(); view.graph = null; }
  $('.gv-body', view.el).hidden = on; $('.gv-sum', view.el).hidden = on;
  $('h1', view.el).textContent = on ? t('Dépôt') : t('Modifications');
  if (!on || view.graph) return;
  const slot = $('[data-slot=base], .dd.base', view.el); if (slot?.classList.contains('dd')) slot.replaceWith(x.h('<div data-slot="base"></div>'));
  view.seq++;
  view.graph = mountGraph({ x, sid: view.sid, renderPatch, STATUS, STATE_NAMES, openFile: p => openFile(view.sid, p) });
  view.graphSid = view.sid;
  view.el.append(view.graph.el);
}

async function loadView(keep) {
  if (!view) return;
  paintMode();
  if (view.graph) return;
  const seq = ++view.seq, el = view.el;
  const patches = $('.gv-patches', el);
  const top = keep ? patches.scrollTop : 0;
  if (!keep) { $('.gv-sum', el).innerHTML = ''; $('.gv-files', el).innerHTML = ''; patches.innerHTML = `<p class="gv-note">${x.ico('circle-notch')} ${t('Lecture des modifications…')}</p>`; }
  $('[data-a=reload]', el).classList.add('spin');
  let d;
  try {
    d = await x.api('GET', `/api/sessions/${view.sid}/git/diff?scope=${view.scope}${view.ref ? `&ref=${encodeURIComponent(view.ref)}` : ''}`);
  } catch (e) {
    if (seq !== view?.seq) return;
    $('[data-a=reload]', el).classList.remove('spin');
    patches.innerHTML = `<p class="gv-note">${x.ico('warning')} ${x.esc(e.message)}</p>`;
    return;
  }
  if (seq !== view?.seq) return;
  $('[data-a=reload]', el).classList.remove('spin');
  view.data = d;
  paintHead();
  paintSummary();
  paintBase();
  paintFiles();
  paintCommits();
  paintPatches();
  patches.scrollTop = top;
  // Opened for one file (from the editor): go to its card.
  // The patches above it load as they come near the screen and push it down: go to it again once they are in.
  if (view.want) {
    const id = fileId(view.want), v = view; view.want = '';
    const go = () => { if (view === v) v.el.querySelector('#' + id)?.scrollIntoView({ block: 'start' }); };
    go(); setTimeout(go, 450); setTimeout(go, 1100);
  }
}

function paintSummary() {
  const d = view.data, el = $('.gv-sum', view.el);
  const what = view.scope === 'work' ? t('Travail pas encore validé (commit), par rapport à {sha}', { sha: `<code>${x.esc(d.from || 'HEAD')}</code>` })
    : view.scope === 'session' ? t('Tout ce qui a changé depuis le début de la session ({sha})', { sha: `<code>${x.esc(d.from)}</code>` })
    : view.scope === 'commit' ? `${t('Commit')} <code>${x.esc(d.to)}</code>`
    : d.noBase ? t('Aucune branche de référence trouvée : seul le travail en cours est affiché.')
    : t('Tout ce que la branche apporte par rapport à {base}, travail en cours compris', { base: `<b>${x.esc(d.base)}</b>` });
  // html-safe: built above from t() and esc()
  el.innerHTML = `<span class="gv-what">${what}</span>
    <span class="gv-tot"><b>${plural(d.files.length, '{n} fichier', '{n} fichiers')}</b><span class="pm"><b class="a">+${num(d.add)}</b><b class="d">−${num(d.del)}</b></span>${d.commits.length ? `<span>${plural(d.commits.length, '{n} commit', '{n} commits')}</span>` : ''}</span>`;
}

/** In the "branch" scope: the branch that the work is compared to. */
async function paintBase() {
  const slot = $('.gv-tools .dd.base, .gv-tools [data-slot=base]', view.el);
  if (view.scope !== 'branch') { if (slot.classList.contains('dd')) slot.replaceWith(x.h('<div data-slot="base"></div>')); return; }
  const seq = view.seq;
  let br;
  try { br = await x.api('GET', `/api/sessions/${view.sid}/git/branches`); } catch { return; }
  if (seq !== view?.seq) return;
  const cur = view.data.info?.branch;
  const options = [...br.local, ...br.remote].filter(b => b.name !== cur).map(b => ({ value: b.name, label: b.name }));
  if (!options.length) return;
  const value = view.ref || view.data.base || options[0].value;
  const dd = x.dropdown({ value, label: t('Comparer à la branche'), className: 'compact base', options, onChange: v => setScope('branch', v) });
  dd.dataset.tip = t('Branche de référence');
  $('.gv-tools .dd.base, .gv-tools [data-slot=base]', view.el).replaceWith(dd);
}

const splitPath = p => { const i = p.lastIndexOf('/'); return i < 0 ? ['', p] : [p.slice(0, i + 1), p.slice(i + 1)]; };
const fileId = p => 'gf-' + btoa(unescape(encodeURIComponent(p))).replace(/[^a-zA-Z0-9]/g, '');

function paintFiles() {
  const d = view.data, box = $('.gv-files', view.el);
  if (!d) return;
  const files = d.files.filter(f => !view.filter || f.path.toLowerCase().includes(view.filter));
  const max = Math.max(1, ...d.files.map(f => f.add + f.del));
  box.innerHTML = '';
  if (!files.length) { box.append(x.h(`<p class="gv-empty">${d.files.length ? t('Aucun fichier ne correspond.') : t('Aucun fichier modifié.')}</p>`)); return; }
  for (const f of files) {
    const [dir, name] = splitPath(f.path), st = STATUS[f.status] || [f.status, f.status];
    const row = x.h(`<button type="button" class="gf" role="listitem" data-st="${x.esc(f.status)}">
      <span class="gf-st" aria-label="${t(st[1])}" data-tip="${t(st[1])}">${st[0]}</span>
      <span class="gf-p"><span class="gf-d">${x.esc(dir)}</span><b>${x.esc(name)}</b></span>
      <span class="pm">${f.binary ? `<span class="bin">${t('binaire')}</span>` : `<b class="a">+${num(f.add)}</b><b class="d">−${num(f.del)}</b>`}</span>
      <span class="gf-bar" aria-hidden="true"><i class="a" style="flex:${f.add}"></i><i class="d" style="flex:${f.del}"></i><i style="flex:${Math.max(0, max - f.add - f.del)}"></i></span>
    </button>`);
    row.onclick = () => {
      const card = view.el.querySelector('#' + fileId(f.path));
      if (!card) return;
      if (view.collapsed.delete(f.path)) { card.classList.remove('shut'); card.querySelector('.gc-h').setAttribute('aria-expanded', 'true'); loadPatch(card, f); }
      card.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      card.classList.remove('flash'); void card.offsetWidth; card.classList.add('flash');
    };
    box.append(row);
  }
}

function paintCommits() {
  const d = view.data, box = $('.gv-commits', view.el);
  box.hidden = !d.commits.length;
  if (!d.commits.length) return;
  box.innerHTML = `<h4>${x.ico('git-commit')} ${t('Commits')}<small>${num(d.commits.length)}</small></h4>`;
  for (const c of d.commits) {
    const row = x.h(`<button type="button" class="gcm"><code>${x.esc(c.short)}</code><span class="gcm-s">${x.esc(c.subject)}</span><time>${new Date(c.date).toLocaleDateString(locale(), { day: 'numeric', month: 'short' })}</time></button>`);
    row.dataset.tip = t('Voir ce commit');
    row.onclick = () => setScope('commit', c.sha);
    box.append(row);
  }
}

function paintPatches() {
  const d = view.data, box = $('.gv-patches', view.el);
  view.io?.disconnect();
  box.innerHTML = '';
  if (!d.files.length) {
    box.append(x.h(`<div class="gv-clean">${x.ico('check-circle', 'duotone')}<h3>${view.scope === 'work' ? t('Rien en cours') : t('Aucune différence')}</h3><p>${view.scope === 'work' ? t('Tout le travail est validé. Regardez « Branche » pour voir ce que la branche apporte.') : t('Ces deux positions ont le même contenu.')}</p></div>`));
    return;
  }
  // A patch loads when its card comes near the screen: a big branch stays light.
  view.io = new IntersectionObserver(entries => { for (const e of entries) if (e.isIntersecting) loadPatch(e.target, e.target._file); }, { root: box, rootMargin: '600px 0px' });
  for (const f of d.files) {
    const [dir, name] = splitPath(f.path), st = STATUS[f.status] || [f.status, f.status];
    const shut = view.collapsed.has(f.path);
    const card = x.h(`<article class="gc ${shut ? 'shut' : ''}" id="${fileId(f.path)}" data-st="${x.esc(f.status)}">
      <div class="gc-hd"><button type="button" class="gc-h" aria-expanded="${!shut}">
        ${x.ico('caret-down')}<span class="gf-st" aria-label="${t(st[1])}">${st[0]}</span>
        <span class="gf-p">${f.oldPath ? `<span class="gf-old">${x.esc(f.oldPath)} → </span>` : ''}<span class="gf-d">${x.esc(dir)}</span><b>${x.esc(name)}</b></span>
        <span class="pm">${f.binary ? `<span class="bin">${t('binaire')}</span>` : `<b class="a">+${num(f.add)}</b><b class="d">−${num(f.del)}</b>`}</span>
      </button>${f.status === 'D' ? '' : `<button type="button" class="ibtn sm gc-ext" aria-label="${t("Ouvrir ce fichier dans l'éditeur de code")}" data-tip="${t("Ouvrir ce fichier dans l'éditeur de code")}">${x.ico('arrow-square-out')}</button>`}</div>
      <div class="gc-b"><p class="gv-note">${x.ico('circle-notch')} ${t('Lecture…')}</p></div>
    </article>`);
    card._file = f;
    // The file as it is on disk now, at the first changed line once the patch is read.
    const ext = $('.gc-ext', card);
    if (ext) ext.onclick = () => openOutside(view.sid, `${d.root}/${f.path}`, card._line);
    $('.gc-h', card).onclick = () => {
      const now = card.classList.toggle('shut');
      now ? view.collapsed.add(f.path) : view.collapsed.delete(f.path);
      $('.gc-h', card).setAttribute('aria-expanded', String(!now));
      if (!now) loadPatch(card, f);
    };
    box.append(card);
    view.io.observe(card);
  }
}

async function loadPatch(card, f) {
  if (card._loaded || card.classList.contains('shut')) return;
  card._loaded = true;
  const body = $('.gc-b', card), seq = view.seq;
  if (f.binary) { body.innerHTML = `<p class="gv-note">${x.ico('file')} ${t('Fichier binaire : pas de diff à afficher.')}</p>`; return; }
  try {
    const q = `scope=${view.scope}${view.ref ? `&ref=${encodeURIComponent(view.ref)}` : ''}&path=${encodeURIComponent(f.path)}${f.oldPath ? `&oldPath=${encodeURIComponent(f.oldPath)}` : ''}`;
    const r = await x.api('GET', `/api/sessions/${view.sid}/git/file?${q}`);
    if (seq !== view?.seq) return;
    if (r.tooLarge) body.innerHTML = `<p class="gv-note">${x.ico('warning')} ${t('Diff trop long pour être affiché ici.')}</p>`;
    else if (r.binary) body.innerHTML = `<p class="gv-note">${x.ico('file')} ${t('Fichier binaire : pas de diff à afficher.')}</p>`;
    else if (!r.patch.trim()) body.innerHTML = `<p class="gv-note">${t('Pas de différence de contenu (mode ou renommage seulement).')}</p>`;
    else card._line = renderPatch(body, r.patch);
  } catch (e) { card._loaded = false; body.innerHTML = `<p class="gv-note">${x.ico('warning')} ${x.esc(e.message)}</p>`; }
}

/** Unified patch text -> hunks of lines { k: ' ' | '+' | '-' | '\\', o, n, s }. */
function parsePatch(text) {
  const hunks = [];
  let cur = null, o = 0, n = 0;
  for (const raw of text.split('\n')) {
    const m = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (m) { cur = { head: raw, ctx: m[3].trim(), lines: [] }; hunks.push(cur); o = +m[1]; n = +m[2]; continue; }
    if (!cur) continue;
    const k = raw[0];
    if (k === '+') cur.lines.push({ k, n: n++, s: raw.slice(1) });
    else if (k === '-') cur.lines.push({ k, o: o++, s: raw.slice(1) });
    else if (k === ' ') cur.lines.push({ k, o: o++, n: n++, s: raw.slice(1) });
    else if (k === '\\') cur.lines.push({ k, s: raw.slice(2) });
  }
  // Inside a line: mark the part that changed, when a removed block is followed by an added block of the same size.
  for (const hk of hunks) {
    const L = hk.lines;
    for (let i = 0; i < L.length; i++) {
      if (L[i].k !== '-') continue;
      let a = i; while (a < L.length && L[a].k === '-') a++;
      let b = a; while (b < L.length && L[b].k === '+') b++;
      if (a - i === b - a) for (let j = 0; j < a - i; j++) markChange(L[i + j], L[a + j]);
      i = b - 1;
    }
  }
  return hunks;
}
function markChange(del, add) {
  const A = del.s, B = add.s;
  let p = 0; while (p < A.length && p < B.length && A[p] === B[p]) p++;
  let q = 0; while (q < A.length - p && q < B.length - p && A[A.length - 1 - q] === B[B.length - 1 - q]) q++;
  if (p + q < 3 || (A.length - p - q) + (B.length - p - q) > (A.length + B.length) * 0.7) return;
  del.hl = [p, A.length - q]; add.hl = [p, B.length - q];
}
const codeHtml = l => l.hl && l.hl[1] > l.hl[0] ? `${x.esc(l.s.slice(0, l.hl[0]))}<mark>${x.esc(l.s.slice(l.hl[0], l.hl[1]))}</mark>${x.esc(l.s.slice(l.hl[1]))}` : x.esc(l.s);

const MAX_LINES = 1500;
function renderPatch(body, text) {
  const hunks = parsePatch(text);
  let shown = 0, html = '', cut = false;
  for (const hk of hunks) {
    if (shown >= MAX_LINES) { cut = true; break; }
    html += `<div class="dh"><span class="ln"></span><span class="ln"></span><span class="sg"></span><code>${x.esc(hk.ctx || '…')}</code></div>`;
    for (const l of hk.lines) {
      if (shown++ >= MAX_LINES) { cut = true; break; }
      if (l.k === '\\') { html += `<div class="dl meta"><span class="ln"></span><span class="ln"></span><span class="sg"></span><code>${t('Pas de saut de ligne à la fin du fichier')}</code></div>`; continue; }
      html += `<div class="dl ${l.k === '+' ? 'add' : l.k === '-' ? 'del' : ''}"><span class="ln">${l.o ?? ''}</span><span class="ln">${l.n ?? ''}</span><span class="sg">${l.k === ' ' ? '' : l.k === '-' ? '−' : '+'}</span><code>${codeHtml(l) || ' '}</code></div>`;
    }
  }
  const first = hunks.flatMap(hk => hk.lines).find(l => l.k === '+') || hunks[0]?.lines.find(l => l.n);
  // html-safe: each line goes through codeHtml(), which escapes
  body.innerHTML = `<div class="dp" tabindex="0" role="group" aria-label="${t('Diff du fichier')}"><div class="dp-in">${html}</div></div>${cut ? `<p class="gv-note">${t('Diff coupé après {n} lignes.', { n: num(MAX_LINES) })}</p>` : ''}`;
  return first?.n;   // first changed line, for "open in editor"
}
