// Marcel Deck — the commit graph: every branch of the repository, drawn, and what can be done from it.
// Left: branches, tags, stashes, worktrees. Middle: the graph (only the rows on screen are drawn). Right: a commit, or the commit in progress.
// git.js mounts it in its view. The page reads the repository again every few seconds and repaints what moved.

import { t, locale } from './i18n.js';

const $ = (s, el) => el.querySelector(s);
const $$ = (s, el) => [...el.querySelectorAll(s)];
const num = n => new Intl.NumberFormat(locale()).format(n);
const plural = (n, one, many) => n > 1 ? t(many, { n: num(n) }) : t(one, { n: num(n) });
const ROW = () => matchMedia('(pointer: coarse)').matches ? 44 : 30;
const LANE = 15, COLORS = 8, MAX_LANES = 18, PAGE = 400, LIVE = 5000;
const WIP = 'wip';

// ---------- Lanes ----------

/**
 * Gives each commit a lane. A lane keeps its column and its color from the commit that opens it down to the parent it waits for.
 * Row: { c, col, color, top: [[from, color]], pass: [[lane, color]], down: [[to, color]] } — `top` ends on the commit, `down` starts from it.
 */
export function layoutLanes(commits) {
  const lanes = [];   // lanes[i] = { sha, color } the commit this lane goes down to, or null
  let next = 0, width = 1;
  const free = () => { const i = lanes.findIndex(l => !l); return i < 0 ? lanes.length : i; };
  const rows = commits.map(c => {
    const mine = lanes.flatMap((l, i) => l?.sha === c.sha ? [i] : []);
    const col = mine.length ? mine[0] : free();
    const color = mine.length ? lanes[col].color : next++ % COLORS;
    const top = mine.map(i => [i, lanes[i].color]);
    const pass = lanes.flatMap((l, i) => l && l.sha !== c.sha ? [[i, l.color]] : []);
    for (const i of mine) lanes[i] = null;
    const down = [];
    c.parents.forEach((p, n) => {
      if (n === 0) { lanes[col] = { sha: p, color }; down.push([col, color]); return; }
      // The other side of a merge: the lane that already goes to this parent, or a new one.
      let i = lanes.findIndex((l, k) => l?.sha === p && k !== col);
      if (i < 0) { i = free(); lanes[i] = { sha: p, color: next++ % COLORS }; }
      down.push([i, lanes[i].color]);
    });
    while (lanes.length && !lanes.at(-1)) lanes.pop();
    width = Math.max(width, lanes.length, col + 1);
    return { c, col, color, top, pass, down };
  });
  return { rows, width };
}
const cx = i => Math.min(i, MAX_LANES) * LANE + LANE / 2 + 3;
function rowSvg(r, w, H, head) {
  const m = H / 2, x = cx(r.col), dash = r.c.sha === WIP ? ' stroke-dasharray="2.5 3"' : '';
  let s = '';
  for (const [i, k] of r.pass) s += `<path class="g${k}" d="M${cx(i)} 0V${H}"/>`;
  for (const [i, k] of r.top) s += cx(i) === x ? `<path class="g${k}" d="M${x} 0V${m}"/>` : `<path class="g${k}" d="M${cx(i)} 0C${cx(i)} ${m * .9} ${x} ${m * .2} ${x} ${m}"/>`;
  for (const [i, k] of r.down) s += cx(i) === x ? `<path class="g${k}" d="M${x} ${m}V${H}"${dash}/>` : `<path class="g${k}" d="M${x} ${m}C${x} ${m * 1.8} ${cx(i)} ${m * 1.1} ${cx(i)} ${H}"/>`;
  const cls = `g${r.color}`;
  s += r.c.sha === WIP ? `<circle class="n wip ${cls}" cx="${x}" cy="${m}" r="5"/>`
    : r.c.stash ? `<rect class="n ${cls}" x="${x - 4}" y="${m - 4}" width="8" height="8" rx="2"/>`
    : r.c.parents.length > 1 ? `<circle class="n hollow ${cls}" cx="${x}" cy="${m}" r="3.6"/>`
    : `<circle class="n ${cls}" cx="${x}" cy="${m}" r="4.4"/>`;
  if (head) s += `<circle class="ring ${cls}" cx="${x}" cy="${m}" r="7.6"/>`;
  return `<svg width="${w}" height="${H}" viewBox="0 0 ${w} ${H}" aria-hidden="true">${s}</svg>`;
}

// ---------- The view ----------

/** ctx: { x (helpers of app.js), sid, renderPatch, STATUS, STATE_NAMES }. Returns { el, refresh, destroy, escape }. */
export function mountGraph(ctx) {
  const { x, sid, STATUS, STATE_NAMES } = ctx, esc = x.esc, ico = x.ico;
  const url = p => `/api/sessions/${sid}/git/${p}`;
  const session = () => x.state.sessions.get(sid);
  const shut = new Set(x.state.ui.gitShut || ['tag']);
  const bar = [
    ['fetch', 'cloud-arrow-down', 'Fetch', t('Lire le serveur distant sans rien changer ici')],
    ['pull', 'arrow-line-down', 'Pull', t('Récupérer les commits du serveur distant')],
    ['push', 'arrow-line-up', 'Push', t('Envoyer la branche au serveur distant')],
    null,
    ['branch', 'git-branch', t('Branche'), t('Créer une branche ici')],
    ['stash', 'archive', 'Stash', t('Mettre de côté les modifications en cours')],
    ['pop', 'tray-arrow-up', 'Pop', t('Reprendre la dernière mise de côté')],
    null,
    ['pr', 'git-pull-request', 'Pull request', t('Ouvrir une pull request sur GitHub')],
  ];
  const el = x.h(`<div class="gg">
    <div class="gg-bar"><div class="gg-acts" role="toolbar" aria-label="${t('Actions git')}">${bar.map(b => b ? `<button type="button" class="gg-act" data-act="${b[0]}" aria-label="${esc(b[2])}" data-tip="${esc(b[3])}">${ico(b[1])}<span>${esc(b[2])}</span><i class="cnt" hidden></i></button>` : '<span class="sepv"></span>').join('')}</div>
      <div class="search-wrap gg-find">${ico('magnifying-glass')}<input class="field-input" type="text" autocomplete="off" spellcheck="false" placeholder="${t('Commit, auteur, branche')}" aria-label="${t('Chercher dans le graphe')}"><span class="gg-n" role="status"></span></div></div>
    <div class="gg-op" hidden></div>
    <div class="gg-body">
      <nav class="gg-refs" aria-label="${t('Branches et étiquettes')}"></nav>
      <div class="gg-mid">
        <div class="gg-list" tabindex="0" role="listbox" aria-label="${t('Graphe des commits')}"><div class="gg-in"></div></div>
        <section class="gg-diff" hidden><header><button type="button" class="btn sm ghost" data-a="back">${ico('arrow-left')}<span>${t('Graphe')}</span></button><span class="gg-dp"></span><button type="button" class="ibtn sm" data-a="edit" aria-label="${t("Ouvrir dans l'éditeur")}" data-tip="${t("Ouvrir dans l'éditeur")}">${ico('pencil-simple')}</button></header><div class="gg-db gc" tabindex="-1"></div></section>
      </div>
      <aside class="gg-side" aria-label="${t('Détails')}"></aside>
    </div></div>`);
  const refsEl = $('.gg-refs', el), list = $('.gg-list', el), inner = $('.gg-in', el), side = $('.gg-side', el), diffEl = $('.gg-diff', el), find = $('.gg-find input', el);
  let g = null, st = null, rows = [], width = 1, index = new Map(), byRef = new Map();
  let sel = '', limit = PAGE, seq = 0, dead = false, busy = false, gKey = '', sKey = '', hits = null, diff = null, first = true;
  let wip = null;                     // the commit panel: built once, so that the message being written stays
  const details = new Map();          // sha -> what the server said of a commit

  const cur = () => g?.info && !g.info.detached ? g.info.branch : '';
  const dirty = () => !!st && (st.staged.length + st.unstaged.length + st.conflicts.length);
  const short = sha => sha.slice(0, 7);
  const when = d => new Date(d).toLocaleString(locale(), { day: 'numeric', month: 'short', ...(new Date(d).getFullYear() === new Date().getFullYear() ? { hour: '2-digit', minute: '2-digit' } : { year: 'numeric' }) });

  // ---------- Reading ----------

  async function refresh() {
    const n = ++seq;
    let a, b;
    try { [a, b] = await Promise.all([x.api('GET', url(`graph?limit=${limit}`)), x.api('GET', url('status'))]); }
    catch (e) { if (!dead && n === seq && !g) inner.innerHTML = `<p class="gv-note">${ico('warning')} ${esc(e.message)}</p>`; return; }
    if (dead || n !== seq) return;
    const gk = JSON.stringify(a), sk = JSON.stringify(b);
    const moved = gk !== gKey, worked = sk !== sKey;
    if (!moved && !worked) return;
    const headWas = g?.headFull;
    g = a; st = b; gKey = gk; sKey = sk;
    build();
    if (first || (sel !== WIP && !index.has(sel)) || (sel === headWas && headWas !== g.headFull)) sel = dirty() && first ? WIP : index.has(g.headFull) ? g.headFull : rows[0]?.c.sha || WIP;
    paintBar(); paintOp(); if (moved || first) paintRefs();
    search(false); draw(true); paintSide(worked);
    if (first) { first = false; show(sel, 'center'); }
    if (diff?.live && worked) diff.load();
  }
  function build() {
    const commits = [];
    if (dirty()) commits.push({ sha: WIP, parents: g.headFull ? [g.headFull] : [], subject: t('Modifications en cours'), author: '', date: '' });
    const stashes = new Map();
    for (const s of g.stashes) { if (!stashes.has(s.parent)) stashes.set(s.parent, []); stashes.get(s.parent).push(s); }
    for (const c of g.commits) {
      for (const s of stashes.get(c.sha) || []) commits.push({ sha: s.sha, parents: [s.parent], subject: s.subject, author: '', date: s.date, stash: s });
      commits.push(c);
    }
    ({ rows, width } = layoutLanes(commits));
    index = new Map(rows.map((r, i) => [r.c.sha, i]));
    byRef = new Map();
    for (const r of g.refs) { if (!byRef.has(r.sha)) byRef.set(r.sha, []); byRef.get(r.sha).push(r); }
  }

  // ---------- Actions ----------

  /** One git action. Processes running in the folder: the user chooses. Resolves true when it worked. */
  async function act(action, args = {}, done = '') {
    if (busy) return false;
    busy = true; el.classList.add('busy');
    const call = force => x.api('POST', url('act'), { action, ...args, ...(force ? { force: true } : {}) });
    let ok = false, error = null;
    try {
      try { await call(false); }
      catch (e) {
        if (e.status !== 409 || !e.data?.procs?.length) throw e;
        el.classList.remove('busy');
        if (!(await x.branchGuard(e.data.procs))) return false;
        el.classList.add('busy');
        await call(true);
      }
      ok = true;
      if (done) x.toast(done, 'info', 'git-branch');
    } catch (e) { error = e; } finally { busy = false; el.classList.remove('busy'); if (!dead) refresh(); }
    if (error) { if (args.quiet?.(error)) return error; x.toast(error.message, 'error'); }
    return ok;
  }
  /** Small form: one text, an optional switch. Resolves { value, on } or null. */
  function ask({ title, label, value = '', ok, icon = 'git-branch', text = '', option = '', optional = false }) {
    return new Promise(resolve => {
      let out = null;
      const { el: d, close } = x.dialog(`<header><h2>${ico(icon, 'duotone')} ${esc(title)}</h2>${text ? `<p>${esc(text)}</p>` : ''}</header>
        <div class="body"><div class="field"><span class="field-label">${esc(label)}</span><input class="field-input" autocomplete="off" spellcheck="false" value="${esc(value)}" aria-label="${esc(label)}"></div><div data-slot="opt"></div></div>
        <footer><button class="btn ghost" data-a="no">${t('Annuler')}</button><button class="btn accent" data-a="yes">${esc(ok)}</button></footer>`, { className: 'small', onClose: () => resolve(out) });
      const input = $('input', d), yes = $('[data-a=yes]', d);
      let sw = null;
      if (option) { sw = x.toggle({ checked: true, label: option }); $('[data-slot=opt]', d).append(sw); }
      const can = () => { yes.disabled = !optional && !input.value.trim(); };
      const go = () => { if (yes.disabled) return; out = { value: input.value.trim(), on: sw ? sw.getValue() : false }; close(); };
      input.oninput = can; can();
      input.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); go(); } };
      yes.onclick = go; $('[data-a=no]', d).onclick = () => close();
      setTimeout(() => { input.focus(); input.select(); }, 30);
    });
  }
  const checkout = (ref, name = ref) => act('checkout', { ref }, t('Vous êtes sur {b}', { b: name }));
  async function newBranch(ref = 'HEAD', where = '') {
    const r = await ask({ title: t('Nouvelle branche'), text: where ? t('À partir de {b}', { b: where }) : '', label: t('Nom de la branche'), ok: t('Créer'), option: t('Passer sur cette branche') });
    if (!r) return;
    const name = r.value.replace(/\s+/g, '-');
    if (await act('branch', { name, ref }, r.on ? '' : t('Branche {b} créée', { b: name })) === true && r.on) checkout(name);
  }
  async function newTag(ref) {
    const r = await ask({ title: t('Nouvelle étiquette'), text: t('Sur le commit {sha}', { sha: short(ref) }), label: t("Nom de l'étiquette"), ok: t('Créer'), icon: 'tag' });
    if (r) act('tag', { name: r.value, ref }, t('Étiquette {b} créée', { b: r.value }));
  }
  async function renameBranch(name) {
    const r = await ask({ title: t('Renommer la branche'), label: t('Nom de la branche'), value: name, ok: t('Renommer') });
    if (r && r.value !== name) act('branch-rename', { ref: name, name: r.value.replace(/\s+/g, '-') });
  }
  async function deleteBranch(name) {
    if (!(await x.confirmBox({ title: t('Supprimer la branche {b} ?', { b: name }), text: t('Seul le nom disparaît si ses commits existent aussi ailleurs.'), ok: t('Supprimer'), danger: true, icon: 'trash' }))) return;
    const lost = e => /^Cette branche contient des commits/.test(e.data?.key || '');
    const r = await act('branch-delete', { ref: name, quiet: lost }, t('Branche {b} supprimée', { b: name }));
    if (r instanceof Error && await x.confirmBox({ title: t('Des commits seront perdus'), text: t("{b} contient des commits qui n'existent sur aucune autre branche. Les supprimer quand même ?", { b: name }), ok: t('Supprimer quand même'), danger: true, icon: 'trash' }))
      act('branch-delete', { ref: name, hard: true }, t('Branche {b} supprimée', { b: name }));
  }
  async function pushForce(name) {
    if (await x.confirmBox({ title: t('Pousser {b} en force ?', { b: name }), text: t("L'historique du serveur distant est remplacé par le vôtre. Git refuse si quelqu'un d'autre a poussé entre-temps."), ok: t('Pousser en force'), danger: true })) act('push', { ref: name, hard: true }, t('{b} est poussée', { b: name }));
  }
  async function reset(mode, sha) {
    if (mode === 'hard' && !(await x.confirmBox({ title: t('Tout ramener à ce commit ?'), text: t('Les modifications en cours sont perdues. Les commits plus récents quittent la branche {b}.', { b: cur() || 'HEAD' }), ok: t('Tout ramener'), danger: true }))) return;
    act('reset', { mode, ref: sha }, t('{b} est sur {sha}', { b: cur() || 'HEAD', sha: short(sha) }));
  }
  async function stashNow() {
    const r = await ask({ title: t('Mettre de côté les modifications'), label: t('Message (facultatif)'), ok: t('Mettre de côté'), icon: 'archive', optional: true });
    if (r) act('stash', { message: r.value }, t('Modifications mises de côté'));
  }
  async function dropStash(s) {
    if (await x.confirmBox({ title: t('Supprimer cette mise de côté ?'), text: s.subject, ok: t('Supprimer'), danger: true, icon: 'trash' })) act('stash-drop', { ref: s.sha });
  }
  async function pullRequest() {
    const name = cur(), remote = g.remotes.includes('origin') ? 'origin' : g.remotes[0];
    if (!name) return x.toast(t('HEAD est détachée : choisissez une branche à pousser.'), 'error');
    const bases = [...new Set(g.refs.filter(r => r.kind === 'remote' && r.name.startsWith(remote + '/')).map(r => r.name.slice(remote.length + 1)))].filter(b => b !== name);
    let base = bases.find(b => b === (g.info.base || '').replace(/^.*?\//, '')) || ['main', 'master', 'develop'].find(b => bases.includes(b)) || bases[0] || '', draft = false;
    const head = g.commits.find(c => c.sha === g.headFull);
    const { el: d, close } = x.dialog(`<header><h2>${ico('git-pull-request', 'duotone')} ${t('Nouvelle pull request')}</h2><p>${t('La branche {b} est poussée, puis la pull request est créée avec votre compte GitHub (outil gh).', { b: `<b>${esc(name)}</b>` })}</p></header>
      <div class="body"><div class="field"><span class="field-label">${t('Titre')}</span><input class="field-input" value="${esc(head?.subject || name)}" aria-label="${t('Titre')}"></div>
        <div class="field"><span class="field-label">${t('Description')}</span><textarea class="field-input" rows="6" aria-label="${t('Description')}"></textarea></div>
        ${bases.length ? `<div class="field"><span class="field-label">${t('Fusionner dans')}</span><div data-slot="base"></div></div>` : ''}<div data-slot="draft"></div></div>
      <footer><button class="btn ghost" data-a="no">${t('Annuler')}</button><button class="btn accent" data-a="yes">${t('Pousser et créer')}</button></footer>`);
    if (bases.length) $('[data-slot=base]', d).replaceWith(x.dropdown({ value: base, label: t('Fusionner dans'), options: bases.map(b => ({ value: b, label: b })), onChange: v => { base = v; } }));
    $('[data-slot=draft]', d).append(x.toggle({ checked: false, label: t('Brouillon'), onChange: v => { draft = v; } }));
    $('[data-a=no]', d).onclick = () => close();
    $('[data-a=yes]', d).onclick = async e => {
      const b = e.currentTarget; b.disabled = true;
      try {
        const r = await x.api('POST', url('pr'), { title: $('input', d).value, body: $('textarea', d).value, base, draft });
        close(); x.toast(r.existed ? t('Cette branche a déjà une pull request.') : t('Pull request créée'), 'info', 'git-pull-request');
        open(r.url); refresh();
      } catch (err) { b.disabled = false; x.toast(err.message, 'error'); }
    };
  }
  const open = u => x.openWeb(u, session()?.orgId, session()?.spaceId);
  const copy = async v => { if (await x.copyText(v)) x.toast(t('Copié'), 'info', 'copy'); };
  const webCommit = sha => `${g.web}${/gitlab/.test(g.web) ? '/-' : ''}/commit/${sha}`;

  // ---------- Menus ----------

  const mi = (icon, label, run, more = {}) => ({ icon: `ph ph-${icon}`, label, run, ...more });
  function refMenu(at, r) {
    const c = cur(), here = r.name, items = [];
    if (r.kind === 'branch' || r.kind === 'remote') {
      const away = r.worktree && !r.current;
      if (!r.current && !away) items.push(mi('arrow-right', t('Passer sur {b}', { b: here }), () => checkout(here)));
      if (c && !r.current) {
        items.push(mi('git-merge', t('Fusionner {a} dans {b}', { a: here, b: c }), () => act('merge', { ref: here }, t('{a} est fusionnée dans {b}', { a: here, b: c }))));
        items.push(mi('arrows-down-up', t('Rebaser {a} sur {b}', { a: c, b: here }), () => act('rebase', { ref: here }, t('{a} est rebasée sur {b}', { a: c, b: here }))));
      }
      if (items.length) items.push({ sep: true });
      if (r.kind === 'branch') {
        if (r.current && r.upstream) items.push(mi('arrow-line-down', 'Pull', () => act('pull')), mi('arrow-line-down', t('Pull avec rebase'), () => act('pull', { rebase: true })));
        if (g.remotes.length) items.push(mi('arrow-line-up', t('Pousser {b}', { b: here }), () => act('push', { ref: here }, t('{b} est poussée', { b: here }))), mi('warning', t('Pousser en force'), () => pushForce(here)));
        if (r.current && g.remotes.length) items.push(mi('git-pull-request', t('Nouvelle pull request'), pullRequest));
        if (g.remotes.length) items.push({ sep: true });
      }
    } else if (r.kind === 'tag') items.push(mi('crosshair', t('Aller à cette étiquette'), () => checkout(here)));
    items.push(mi('plus', t("Nouvelle branche à partir d'ici"), () => newBranch(r.sha, here)));
    if (r.kind === 'branch') items.push(mi('pencil-simple', t('Renommer'), () => renameBranch(here)));
    items.push(mi('copy', t('Copier le nom'), () => copy(here)));
    if (r.kind === 'branch' && !r.current && !r.worktree) items.push({ sep: true }, mi('trash', t('Supprimer la branche'), () => deleteBranch(here), { danger: true }));
    if (r.kind === 'tag') items.push({ sep: true }, mi('trash', t("Supprimer l'étiquette"), async () => { if (await x.confirmBox({ title: t("Supprimer l'étiquette {b} ?", { b: here }), ok: t('Supprimer'), danger: true, icon: 'trash' })) act('tag-delete', { ref: here }); }, { danger: true }));
    if (r.kind === 'remote') items.push({ sep: true }, mi('trash', t('Supprimer sur le serveur distant'), async () => {
      if (await x.confirmBox({ title: t('Supprimer {b} sur le serveur distant ?', { b: here }), text: t('La branche disparaît pour toutes les personnes qui utilisent ce dépôt.'), ok: t('Supprimer'), danger: true, icon: 'trash' })) act('remote-delete', { ref: here }, t('Branche {b} supprimée', { b: here }));
    }, { danger: true }));
    x.openMenu(at, items);
  }
  const stashMenu = (at, s) => x.openMenu(at, [
    mi('tray-arrow-up', t('Reprendre et retirer de la liste'), () => act('stash-apply', { ref: s.sha, drop: true })),
    mi('copy', t('Reprendre et garder dans la liste'), () => act('stash-apply', { ref: s.sha })),
    { sep: true }, mi('trash', t('Supprimer'), () => dropStash(s), { danger: true })]);
  function commitMenu(at, c) {
    if (c.sha === WIP) return x.openMenu(at, [mi('archive', t('Mettre de côté les modifications'), stashNow), ...(st.unstaged.length ? [mi('plus', t('Tout indexer'), () => act('stage', { paths: st.unstaged.map(f => f.path) }))] : [])]);
    if (c.stash) return stashMenu(at, c.stash);
    const refs = byRef.get(c.sha) || [], b = cur(), mine = c.sha === g.headFull, merge = c.parents.length > 1;
    x.openMenu(at, [
      ...refs.filter(r => !r.current).slice(0, 6).map(r => mi(r.kind === 'tag' ? 'tag' : r.kind === 'remote' ? 'cloud' : 'git-branch', r.name, () => setTimeout(() => refMenu(at, r)), { hint: '›' })),
      ...(refs.some(r => !r.current) ? [{ sep: true }] : []),
      mi('plus', t("Nouvelle branche à partir d'ici"), () => newBranch(c.sha, short(c.sha))),
      mi('tag', t('Nouvelle étiquette ici'), () => newTag(c.sha)),
      ...(mine ? [] : [mi('crosshair', t('Aller à ce commit'), () => checkout(c.sha, short(c.sha)), { sub: t('HEAD détachée') })]),
      { sep: true },
      ...(mine || merge ? [] : [mi('cherries', t('Reprendre ce commit (cherry-pick)'), () => act('cherry-pick', { ref: c.sha }, t('Commit {sha} repris', { sha: short(c.sha) })))]),
      ...(merge ? [] : [mi('arrow-u-up-left', t('Annuler ce commit (revert)'), () => act('revert', { ref: c.sha }, t('Commit {sha} annulé par un nouveau commit', { sha: short(c.sha) })))]),
      ...(mine ? [] : [
        { heading: t('Ramener {b} à ce commit', { b: b || 'HEAD' }) },
        mi('arrow-counter-clockwise', t('Garder les changements, indexés'), () => reset('soft', c.sha), { hint: 'soft' }),
        mi('arrow-counter-clockwise', t('Garder les changements, non indexés'), () => reset('mixed', c.sha), { hint: 'mixed' }),
        mi('warning', t('Tout effacer'), () => reset('hard', c.sha), { hint: 'hard', danger: true })]),
      { sep: true },
      mi('copy', t('Copier le numéro du commit'), () => copy(c.sha)),
      ...(g.web ? [mi('arrow-square-out', t('Voir sur le site du dépôt'), () => open(webCommit(c.sha)))] : []),
    ]);
  }
  /** A branch dropped on another one: what to do with the two. */
  function dropMenu(at, a, b) {
    const items = [];
    const then = async (on, action, ref, msg) => { if (cur() === on || await act('checkout', { ref: on }) === true) act(action, { ref }, msg); };
    const target = b.kind === 'branch' ? b.name : '';
    if (target) items.push(mi('git-merge', t('Fusionner {a} dans {b}', { a: a.name, b: target }), () => then(target, 'merge', a.name, t('{a} est fusionnée dans {b}', { a: a.name, b: target })), cur() === target ? {} : { sub: t('Passe d\'abord sur {b}', { b: target }) }));
    if (a.kind === 'branch') items.push(mi('arrows-down-up', t('Rebaser {a} sur {b}', { a: a.name, b: b.name }), () => then(a.name, 'rebase', b.name, t('{a} est rebasée sur {b}', { a: a.name, b: b.name })), cur() === a.name ? {} : { sub: t('Passe d\'abord sur {b}', { b: a.name }) }));
    if (items.length) x.openMenu(at, items);
  }

  // ---------- Bar, operation in progress ----------

  function paintBar() {
    const i = g.info || {}, set = (a, off, n) => { const b = $(`[data-act=${a}]`, el), c = $('.cnt', b); b.disabled = !!off; c.hidden = !n; c.textContent = n ? num(n) : ''; };
    const far = !g.remotes.length;
    set('fetch', far); set('pull', far || !i.upstream, i.upstream ? i.behind : 0); set('push', far || i.detached, i.upstream ? i.ahead : 0);
    set('branch', !g.headFull); set('stash', !dirty() || !g.headFull); set('pop', !g.stashes.length, g.stashes.length); set('pr', far || i.detached);
  }
  for (const b of $$('[data-act]', el)) b.onclick = () => ({
    fetch: () => act('fetch', {}, t('Serveur distant lu')), pull: () => act('pull', {}, t('Branche à jour')), push: () => act('push', {}, t('{b} est poussée', { b: cur() })),
    branch: () => newBranch('HEAD', cur() || short(g.headFull)), stash: stashNow, pop: () => act('stash-apply', { ref: g.stashes[0].sha, drop: true }), pr: pullRequest,
  })[b.dataset.act]();
  function paintOp() {
    const op = $('.gg-op', el), state = g.info?.state, n = st.conflicts.length;
    op.hidden = !state;
    if (!state) return;
    const can = state !== 'bisect';
    op.innerHTML = `${ico('warning')}<b>${t(STATE_NAMES[state] || state)}</b><span>${n ? plural(n, '{n} fichier en conflit : corrigez-le, puis indexez-le.', '{n} fichiers en conflit : corrigez-les, puis indexez-les.') : t('Aucun conflit restant.')}</span>
      ${can ? `<div class="gg-opb"><button type="button" class="btn sm ghost" data-s="abort">${t('Abandonner')}</button>${state === 'merge' ? '' : `<button type="button" class="btn sm" data-s="skip">${t('Passer ce commit')}</button>`}<button type="button" class="btn sm accent" data-s="continue" ${n ? 'disabled' : ''}>${t('Continuer')}</button></div>` : ''}`;
    for (const b of $$('[data-s]', op)) b.onclick = () => act('operation', { step: b.dataset.s });
  }

  // ---------- Left: refs ----------

  const refIcon = r => r.kind === 'remote' ? 'cloud' : r.kind === 'tag' ? 'tag' : 'git-branch';
  function paintRefs() {
    const top = refsEl.scrollTop, focus = refsEl.contains(document.activeElement) ? document.activeElement.dataset.k : '';
    refsEl.innerHTML = '';
    const sect = (id, title, items, row) => {
      if (!items.length) return;
      const closed = shut.has(id);
      const hd = x.h(`<button type="button" class="gg-sec" data-k="sec:${id}" aria-expanded="${!closed}">${ico('caret-down')}<span>${esc(title)}</span><small>${num(items.length)}</small></button>`);
      hd.onclick = () => { shut.has(id) ? shut.delete(id) : shut.add(id); x.state.ui.gitShut = [...shut]; x.saveUi(); paintRefs(); };
      refsEl.append(hd);
      if (!closed) for (const it of items) refsEl.append(row(it));
    };
    const line = ({ key, icon, name, sub = '', cls = '', sha, menu, dbl, ref, tip = '' }) => {
      const d = x.h(`<div class="rr ${cls}"><button type="button" class="rr-m" data-k="${esc(key)}" ${ref ? 'draggable="true"' : ''}>${ico(icon)}<span class="rr-n">${esc(name)}</span>${sub}</button>${menu ? `<button type="button" class="ibtn sm rr-o" aria-label="${esc(t('Actions : {b}', { b: name }))}" aria-haspopup="menu">${ico('dots-three')}</button>` : ''}</div>`);
      const m = $('.rr-m', d);
      if (tip) m.dataset.tip = tip;
      m.onclick = () => { if (sha) pick(sha, 'center'); };
      if (dbl) m.ondblclick = dbl;
      if (menu) { $('.rr-o', d).onclick = e => menu(e.currentTarget); d.oncontextmenu = e => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }); }; }
      if (ref) { m._ref = ref; }
      return d;
    };
    const branch = r => line({ key: `${r.kind}:${r.name}`, icon: r.current ? 'check-circle' : refIcon(r), name: r.kind === 'remote' ? r.name.slice(r.name.indexOf('/') + 1) : r.name, cls: r.current ? 'cur' : '', sha: r.sha, ref: r, menu: at => refMenu(at, r),
      dbl: r.current || r.worktree ? null : () => checkout(r.name), tip: r.current ? t('Branche actuelle') : r.worktree ? t('Ouverte dans {dir}', { dir: x.shortPath(r.worktree) }) : r.kind === 'tag' ? '' : t('Double-clic : passer sur cette branche'),
      sub: r.kind === 'branch' ? `${r.worktree && !r.current ? ico('tree-structure') : ''}${r.ahead ? `<em>↑${num(r.ahead)}</em>` : ''}${r.behind ? `<em>↓${num(r.behind)}</em>` : ''}${r.gone ? `<em class="gone" data-tip="${t("N'existe plus sur le serveur distant")}">${ico('cloud-slash')}</em>` : ''}` : '' });
    const of = k => g.refs.filter(r => r.kind === k);
    sect('branch', t('Branches'), of('branch').sort((a, b) => b.current - a.current), branch);
    for (const rm of g.remotes) sect('remote:' + rm, rm, of('remote').filter(r => r.name.startsWith(rm + '/')), branch);
    sect('stash', t('Mises de côté'), g.stashes, s => line({ key: 'stash:' + s.sha, icon: 'archive', name: s.subject.replace(/^(WIP on|On) [^:]+: /, ''), sha: s.sha, menu: at => stashMenu(at, s), tip: when(s.date) }));
    if (g.worktrees.length > 1) sect('wt', 'Worktrees', g.worktrees, w => line({ key: 'wt:' + w.path, icon: 'tree-structure', name: w.path.split(/[\\/]/).pop(), cls: w.path === g.root ? 'cur' : '', sha: g.refs.find(r => r.kind === 'branch' && r.name === w.branch)?.sha, tip: `${x.shortPath(w.path)}${w.branch ? ` (${w.branch})` : ''}`,
      menu: at => x.openMenu(at, [mi('plus-circle', t('Nouvelle session dans ce dossier'), () => x.newSession(w.path)), mi('copy', t('Copier le chemin'), () => copy(w.path))]) }));
    sect('tag', t('Étiquettes'), of('tag').reverse(), branch);
    refsEl.scrollTop = top;
    if (focus) $(`[data-k="${CSS.escape(focus)}"]`, refsEl)?.focus({ preventScroll: true });
  }

  // ---------- Middle: the graph ----------

  let drawn = '';
  function draw(force) {
    if (!g) return;
    const H = ROW(), w = cx(Math.min(width - 1, MAX_LANES)) + LANE / 2 + 4;
    inner.style.height = rows.length * H + (g.more ? H : 0) + 'px';
    const from = Math.max(0, Math.floor(list.scrollTop / H) - 12), to = Math.min(rows.length, Math.ceil((list.scrollTop + list.clientHeight) / H) + 12);
    if (g.more && to >= rows.length - 5 && limit < 5000 && limit <= g.commits.length) { limit = Math.min(5000, limit + PAGE); refresh(); }
    const key = `${from}:${to}`;
    if (!force && key === drawn) return;
    drawn = key;
    if (!rows.length) { inner.innerHTML = `<p class="gv-note">${t('Pas encore de commit.')}</p>`; return; }
    let html = '';
    for (let i = from; i < to; i++) {
      const r = rows[i], c = r.c, refs = byRef.get(c.sha) || [], isSel = c.sha === sel;
      html += `<div class="gr ${isSel ? 'sel' : ''} ${c.sha === WIP ? 'wip' : ''} ${c.stash ? 'stash' : ''} ${hits && !hits.has(c.sha) ? 'dim' : ''}" id="gr-${c.sha}" role="option" aria-selected="${isSel}" data-i="${i}" style="top:${i * H}px;height:${H}px">
        ${rowSvg(r, w, H, c.sha === g.headFull)}<span class="gr-s">${chips(refs)}<span class="gr-t">${esc(c.subject || t('(sans message)'))}</span></span>
        <span class="gr-a">${esc(c.author)}</span><time>${c.date ? when(c.date) : c.sha === WIP ? `${num(st.staged.length + st.unstaged.length + st.conflicts.length)} ${ico('file')}` : ''}</time></div>`;
    }
    inner.innerHTML = html;
    list.setAttribute('aria-activedescendant', index.has(sel) ? 'gr-' + sel : '');
  }
  /** Names on a commit. A branch and its twin on the server at the same place make one chip. */
  function chips(refs) {
    const locals = refs.filter(r => r.kind === 'branch');
    const twin = r => refs.some(o => o.kind === 'remote' && o.name === r.upstream);
    const all = [...locals.sort((a, b) => b.current - a.current), ...refs.filter(r => r.kind === 'remote' && !locals.some(l => l.upstream === r.name)), ...refs.filter(r => r.kind === 'tag')];
    const out = all.slice(0, 3).map(r => `<span class="rf ${r.kind} ${r.current ? 'cur' : ''}" data-r="${esc(`${r.kind}:${r.name}`)}" ${r.kind === 'tag' ? '' : 'draggable="true"'}>${ico(r.current ? 'check' : refIcon(r))}<b>${esc(r.name)}</b>${r.kind === 'branch' && twin(r) ? ico('cloud') : ''}</span>`);
    if (all.length > 3) out.push(`<span class="rf more" data-tip="${esc(all.slice(3).map(r => r.name).join(', '))}">+${num(all.length - 3)}</span>`);
    return out.join('');
  }
  const refAt = n => { const c = n.closest?.('.rf[data-r]'); if (c) return g.refs.find(r => `${r.kind}:${r.name}` === c.dataset.r); return n.closest?.('.rr-m')?._ref; };
  const rowAt = n => { const r = n.closest?.('.gr'); return r && rows[+r.dataset.i]?.c; };
  let frame = 0;
  list.onscroll = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (!dead) draw(false); }); };
  list.onclick = e => { const c = rowAt(e.target); if (c) pick(c.sha); };
  list.ondblclick = e => {
    const r = refAt(e.target), c = rowAt(e.target);
    if (r) { if (!r.current && !r.worktree) checkout(r.name); return; }
    const b = c && (byRef.get(c.sha) || []).find(o => o.kind === 'branch' && !o.current && !o.worktree);
    if (b) checkout(b.name);
  };
  list.oncontextmenu = e => {
    const c = rowAt(e.target), r = refAt(e.target); if (!c) return;
    e.preventDefault(); pick(c.sha);
    const at = { x: e.clientX, y: e.clientY };
    r ? refMenu(at, r) : commitMenu(at, c);
  };
  list.onkeydown = e => {
    if (e.target !== list) return;
    const i = index.get(sel) ?? -1, page = Math.max(1, Math.floor(list.clientHeight / ROW()) - 2);
    const to = { ArrowDown: i + 1, ArrowUp: i - 1, PageDown: i + page, PageUp: i - page, Home: 0, End: rows.length - 1 }[e.key];
    if (to !== undefined) { e.preventDefault(); const c = rows[Math.max(0, Math.min(rows.length - 1, to))]?.c; if (c) pick(c.sha, 'near'); }
    else if ((e.key === 'Enter' || e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) && i >= 0) {
      e.preventDefault(); const n = $('.gr.sel', inner); if (!n) return;
      const b = $('.gr-s', n).getBoundingClientRect(); commitMenu({ x: b.left, y: b.bottom }, rows[i].c);
    }
  };
  function show(sha, how) {
    const i = index.get(sha); if (i === undefined) return;
    const H = ROW(), y = i * H, h = list.clientHeight;
    if (y >= list.scrollTop && y + H <= list.scrollTop + h) return;
    list.scrollTop = how === 'center' ? y - h / 2 + H : y < list.scrollTop ? y : y - h + H;
  }
  function pick(sha, how) {
    if (how === 'center' && !index.has(sha)) return x.toast(t('Ce commit est plus ancien que la partie affichée du graphe.'), 'info', 'git-commit');
    const same = sel === sha; sel = sha;
    closeDiff(); if (how) show(sha, how);
    if (!same) { draw(true); paintSide(true); }
  }

  // Drag a branch on another one, in the graph or in the list.
  let drag = null;
  el.addEventListener('dragstart', e => {
    const r = refAt(e.target); if (!r) return;
    drag = r; e.dataTransfer.setData('text/plain', r.name); e.dataTransfer.effectAllowed = 'move'; el.classList.add('dragging');
  });
  el.addEventListener('dragover', e => {
    const r = drag && refAt(e.target), ok = r && r !== drag && r.kind !== 'tag';
    $$('.drop', el).forEach(n => n.classList.remove('drop'));
    if (!ok) return;
    e.preventDefault(); (e.target.closest('.rf') || e.target.closest('.rr')).classList.add('drop');
  });
  el.addEventListener('drop', e => { const r = drag && refAt(e.target); if (!r || r === drag || r.kind === 'tag') return; e.preventDefault(); const a = drag; dropMenu({ x: e.clientX, y: e.clientY }, a, r); });
  el.addEventListener('dragend', () => { drag = null; el.classList.remove('dragging'); $$('.drop', el).forEach(n => n.classList.remove('drop')); });

  // ---------- Search ----------

  function search(move) {
    const q = find.value.trim().toLowerCase(), n = $('.gg-n', el);
    hits = null; n.textContent = '';
    if (q) {
      hits = new Set(rows.filter(({ c }) => c.subject.toLowerCase().includes(q) || c.author.toLowerCase().includes(q) || c.sha.startsWith(q) || (byRef.get(c.sha) || []).some(r => r.name.toLowerCase().includes(q))).map(r => r.c.sha));
      n.textContent = num(hits.size);
    }
    if (move) { draw(true); if (hits?.size && !hits.has(sel)) jump(1); }
  }
  function jump(d) {
    if (!hits?.size) return;
    const at = index.get(sel) ?? -1, n = rows.length;
    for (let k = 1; k <= n; k++) { const c = rows[(at + d * k + n * 2) % n].c; if (hits.has(c.sha)) return pick(c.sha, 'center'); }
  }
  let typing = null;
  find.oninput = () => { clearTimeout(typing); typing = setTimeout(() => search(true), 120); };
  find.onkeydown = e => {
    if (e.key === 'Enter') { e.preventDefault(); jump(e.shiftKey ? -1 : 1); }
    if (e.key === 'Escape' && find.value) { e.stopPropagation(); find.value = ''; search(true); }
  };

  // ---------- Right: a commit, or the work in progress ----------

  const fileRow = (f, acts = '') => {
    const i = f.path.lastIndexOf('/'), s = STATUS[f.status] || [f.status, f.status];
    const d = x.h(`<div class="fr" data-st="${esc(f.status)}"><button type="button" class="fr-m"><span class="gf-st" aria-label="${t(s[1])}">${s[0]}</span><span class="gf-p"><span class="gf-d">${esc(f.path.slice(0, i + 1))}</span><b>${esc(f.path.slice(i + 1))}</b></span>${f.add || f.del ? `<span class="pm"><b class="a">+${num(f.add)}</b><b class="d">−${num(f.del)}</b></span>` : ''}</button>${acts}</div>`);
    $('.fr-m', d).dataset.tip = f.path;
    return d;
  };
  const iconBtn = (a, icon, label) => `<button type="button" class="ibtn sm" data-a="${a}" aria-label="${esc(label)}" data-tip="${esc(label)}">${ico(icon)}</button>`;
  function paintSide(force) {
    if (sel === WIP || !index.has(sel)) return paintWip();
    if (side.dataset.sha === sel && !force && !side.querySelector('.gv-note')) return paintHeadOf();
    if (side.dataset.sha !== sel) paintCommit();
    else paintHeadOf();
  }
  const refsLine = c => chips(byRef.get(c.sha) || []);
  const paintHeadOf = () => { const n = $('.cd-refs', side), c = rows[index.get(sel)]?.c; if (n && c) n.innerHTML = refsLine(c); };
  async function paintCommit() {
    const c = rows[index.get(sel)].c, sha = c.sha;
    side.dataset.sha = sha;
    side.innerHTML = `<div class="cd"><div class="cd-refs">${refsLine(c)}</div><h2>${esc(c.subject)}</h2><p class="cd-body" hidden></p>
      <div class="cd-by"><span>${esc(c.author || (c.stash ? t('Mise de côté') : ''))}</span><time>${when(c.date)}</time></div>
      <div class="cd-id"><button type="button" class="gg-sha" data-a="copy" data-tip="${t('Copier le numéro du commit')}"><code>${short(sha)}</code>${ico('copy')}</button>${c.parents.map(p => `<button type="button" class="gg-sha" data-p="${p}" data-tip="${t('Aller au commit parent')}">${ico('arrow-down')}<code>${short(p)}</code></button>`).join('')}
        <button type="button" class="ibtn sm" data-a="menu" aria-haspopup="menu" aria-label="${t('Actions sur ce commit')}" data-tip="${t('Actions sur ce commit')}">${ico('dots-three')}</button></div></div>
      <div class="cd-files"><p class="gv-note">${ico('circle-notch')} ${t('Lecture…')}</p></div>`;
    $('[data-a=copy]', side).onclick = () => copy(sha);
    $('[data-a=menu]', side).onclick = e => commitMenu(e.currentTarget, c);
    for (const b of $$('[data-p]', side)) b.onclick = () => pick(b.dataset.p, 'center');
    const box = $('.cd-files', side);
    let d = details.get(sha);
    try { if (!d) { d = await x.api('GET', url(`diff?scope=commit&ref=${sha}`)); details.set(sha, d); } }
    catch (e) { if (side.dataset.sha === sha) box.innerHTML = `<p class="gv-note">${ico('warning')} ${esc(e.message)}</p>`; return; }
    if (dead || side.dataset.sha !== sha) return;
    const body = (d.message || '').split('\n').slice(1).join('\n').trim(), p = $('.cd-body', side);
    if (body && !c.stash) { p.hidden = false; p.textContent = body; }
    box.innerHTML = `<h3><span>${plural(d.files.length, '{n} fichier', '{n} fichiers')}</span><span class="pm"><b class="a">+${num(d.add)}</b><b class="d">−${num(d.del)}</b></span></h3>`;
    for (const f of d.files) {
      const r = fileRow(f);
      $('.fr-m', r).onclick = () => openDiff(f, r, () => x.api('GET', url(`file?scope=commit&ref=${sha}&path=${encodeURIComponent(f.path)}${f.oldPath ? `&oldPath=${encodeURIComponent(f.oldPath)}` : ''}`)));
      box.append(r);
    }
  }
  function paintWip() {
    if (!wip) {
      wip = x.h(`<div class="wp"><div class="wp-files"></div>
        <form class="wp-form"><div class="wp-msg"><textarea class="field-input" rows="4" placeholder="${t('Message de commit')}" aria-label="${t('Message de commit')}"></textarea>
          <button type="button" class="btn sm ghost" data-a="write" data-tip="${t('Claude lit les changements et propose un message')}">${ico('sparkle')}<span>${t('Proposer')}</span></button></div>
          <div data-slot="amend"></div>
          <div class="wp-go"><button type="submit" class="btn accent" data-a="commit"><span></span></button><button type="button" class="btn" data-a="push">${ico('arrow-line-up')}<span>${t('Commiter et pousser')}</span></button></div></form></div>`);
      const msg = $('textarea', wip);
      wip.amend = x.toggle({ checked: false, label: t('Corriger le dernier commit'), onChange: async on => {
        if (on && !msg.value.trim()) { const d = await x.api('GET', url(`diff?scope=commit&ref=${g.headFull}`)).catch(() => null); if (wip.amend.getValue() && !msg.value.trim()) msg.value = d?.message || ''; }
        paintWip();
      } });
      $('[data-slot=amend]', wip).append(wip.amend);
      msg.oninput = () => paintWip();
      msg.onkeydown = e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); commit(false); } };
      $('form', wip).onsubmit = e => { e.preventDefault(); commit(false); };
      $('[data-a=push]', wip).onclick = () => commit(true);
      $('[data-a=write]', wip).onclick = async e => {
        const b = e.currentTarget; b.disabled = true; b.classList.add('working');
        try { const r = await x.api('POST', url('message'), {}); if (!dead) msg.value = r.message; } catch (err) { x.toast(err.message, 'error'); }
        b.classList.remove('working'); paintWip();
      };
    }
    if (side.firstElementChild !== wip) { side.innerHTML = ''; side.append(wip); side.dataset.sha = WIP; }
    const box = $('.wp-files', wip), top = side.scrollTop;
    if (box.dataset.k !== sKey) {
      box.dataset.k = sKey; box.innerHTML = '';
      const group = (title, files, kind) => {
        if (!files.length) return;
        const paths = files.map(f => f.path);
        const hd = x.h(`<h3><span>${esc(title)} <small>${num(files.length)}</small></span>${kind === 'un' ? iconBtn('discard', 'trash', t('Tout jeter')) + iconBtn('all', 'plus', t('Tout indexer')) : kind === 'in' ? iconBtn('all', 'minus', t("Tout retirer de l'index")) : ''}</h3>`);
        if (kind !== 'x') $('[data-a=all]', hd).onclick = () => act(kind === 'un' ? 'stage' : 'unstage', { paths });
        if (kind === 'un') $('[data-a=discard]', hd).onclick = () => discard(files);
        box.append(hd);
        for (const f of files.slice(0, 400)) {
          const r = fileRow(f, kind === 'in' ? iconBtn('move', 'minus', t("Retirer de l'index")) : kind === 'un' ? iconBtn('discard', 'trash', t('Jeter les modifications')) + iconBtn('move', 'plus', t('Indexer')) : iconBtn('move', 'check', t('Marquer comme résolu')));
          $('[data-a=move]', r).onclick = () => act(kind === 'in' ? 'unstage' : 'stage', { paths: [f.path, ...(kind === 'in' && f.oldPath ? [f.oldPath] : [])] });
          const dz = $('[data-a=discard]', r); if (dz) dz.onclick = () => discard([f]);
          $('.fr-m', r).onclick = () => openDiff(f, r, () => x.api('GET', url(`index-file?path=${encodeURIComponent(f.path)}${kind === 'in' ? '&staged=1' : ''}`)), true);
          box.append(r);
        }
        if (files.length > 400) box.append(x.h(`<p class="gv-note">${t('Et {n} autres fichiers.', { n: num(files.length - 400) })}</p>`));
      };
      group(t('En conflit'), st.conflicts, 'x');
      group(t('Non indexés'), st.unstaged, 'un');
      group(t('Indexés'), st.staged, 'in');
      if (!dirty()) box.append(x.h(`<div class="wp-clean">${ico('check-circle', 'duotone')}<p>${t('Aucune modification en cours')}</p></div>`));
      side.scrollTop = top;
    }
    const amend = wip.amend.getValue(), any = dirty(), all = !st.staged.length && st.unstaged.length && !amend;
    const go = $('[data-a=commit]', wip), push = $('[data-a=push]', wip), ready = (any || amend) && !st.conflicts.length && !!$('textarea', wip).value.trim();
    $('span', go).textContent = amend ? t('Corriger le commit') : all ? t('Tout indexer et commiter') : t('Commiter');
    go.disabled = !ready; push.disabled = !ready || amend || !g.remotes.length || !cur(); push.hidden = !g.remotes.length;
    $('[data-a=write]', wip).disabled = !any || $('[data-a=write]', wip).classList.contains('working');
    wip.amend.disabled = !g.headFull;
  }
  async function commit(push) {
    if ($('[data-a=commit]', wip).disabled || busy) return;
    const msg = $('textarea', wip), amend = wip.amend.getValue();
    if (!st.staged.length && !amend && await act('stage', { paths: st.unstaged.map(f => f.path) }) !== true) return;
    if (await act('commit', { message: msg.value, amend }, t('Commit créé')) !== true) return;
    msg.value = ''; if (amend) wip.amend.click();
    if (push) await act('push', {}, t('{b} est poussée', { b: cur() }));
    paintWip();
  }
  async function discard(files) {
    const fresh = files.filter(f => f.status === '?').length;
    if (await x.confirmBox({ title: files.length > 1 ? t('Jeter les modifications de {n} fichiers ?', { n: num(files.length) }) : t('Jeter les modifications de {f} ?', { f: files[0].path.split('/').pop() }),
      text: fresh ? t('Ces modifications sont perdues. Les fichiers que git ne suit pas encore sont supprimés.') : t('Ces modifications sont perdues.'), ok: t('Jeter'), danger: true, icon: 'trash' })) act('discard', { paths: files.map(f => f.path) });
  }

  // ---------- Diff of one file, over the graph ----------

  function openDiff(f, row, read, live = false) {
    $$('.fr.on', side).forEach(n => n.classList.remove('on')); row.classList.add('on');
    const body = $('.gg-db', diffEl);
    const me = diff = { live, load: async () => {
      try {
        const r = await read();
        if (diff !== me) return;
        const top = body.scrollTop;
        if (r.tooLarge) body.innerHTML = `<p class="gv-note">${ico('warning')} ${t('Diff trop long pour être affiché ici.')}</p>`;
        else if (r.binary) body.innerHTML = `<p class="gv-note">${ico('file')} ${t('Fichier binaire : pas de diff à afficher.')}</p>`;
        else if (!r.patch.trim()) { if (live) closeDiff(); else body.innerHTML = `<p class="gv-note">${t('Pas de différence de contenu (mode ou renommage seulement).')}</p>`; }
        else ctx.renderPatch(body, r.patch);
        body.scrollTop = top;
      } catch (e) { if (diff === me) body.innerHTML = `<p class="gv-note">${ico('warning')} ${esc(e.message)}</p>`; }
    } };
    body.innerHTML = `<p class="gv-note">${ico('circle-notch')} ${t('Lecture…')}</p>`;
    $('.gg-dp', diffEl).textContent = f.path;
    const edit = $('[data-a=edit]', diffEl);
    edit.hidden = f.status === 'D';
    edit.onclick = () => ctx.openFile(`${g.root}/${f.path}`);
    diffEl.hidden = false; list.inert = true; body.focus({ preventScroll: true });
    me.load();
  }
  function closeDiff() {
    if (!diff) return false;
    diff = null; diffEl.hidden = true; list.inert = false;
    $$('.fr.on', side).forEach(n => n.classList.remove('on'));
    return true;
  }
  $('[data-a=back]', diffEl).onclick = () => { closeDiff(); list.focus({ preventScroll: true }); };

  // ---------- Life ----------

  const size = new ResizeObserver(() => { if (!dead) draw(true); }); size.observe(list);
  const timer = setInterval(() => { if (!document.hidden && !busy) refresh(); }, LIVE);
  inner.innerHTML = `<p class="gv-note">${ico('circle-notch')} ${t('Lecture du dépôt…')}</p>`;
  refresh();
  return {
    el, refresh, wip: () => pick(WIP),
    escape: () => { if (closeDiff()) { list.focus({ preventScroll: true }); return true; } return false; },
    destroy: () => { dead = true; clearInterval(timer); size.disconnect(); cancelAnimationFrame(frame); el.remove(); },
  };
}
