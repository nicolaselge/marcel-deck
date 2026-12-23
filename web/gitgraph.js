// Marcel Deck — the commit graph: every branch of the repository, drawn, and what can be done from it.
// Left: a tree of branches, worktrees, pull requests, tags, stashes and issues. Middle: the graph in columns (only the rows on screen are drawn).
// Right: a commit, or the commit in progress. The two side panels are resized and hidden by the user.
// git.js mounts it in its view. The page reads the repository again every few seconds and repaints what moved.

import { t, locale } from './i18n.js';

const $ = (s, el) => el.querySelector(s);
const $$ = (s, el) => [...el.querySelectorAll(s)];
const num = n => new Intl.NumberFormat(locale()).format(n);
const plural = (n, one, many) => n > 1 ? t(many, { n: num(n) }) : t(one, { n: num(n) });
const coarse = () => matchMedia('(pointer: coarse)').matches;
const ROW = () => coarse() ? 44 : 34;
const LANE = 20, COLORS = 12, MAX_LANES = 16, PAGE = 400, LIVE = 5000, FORGE = 90000;
const WIP = 'wip';
// Branches the others start from. Each keeps one color in every repository, and no other branch takes it. The user changes them from the menu of a branch.
const PINS = { main: 0, master: 0, develop: 1, dev: 1, 'release/*': 2, preprod: 4, staging: 4, prod: 3, production: 3 };
// Columns of the graph: [default width, smallest, largest]. The message takes the room that is left.
const COLS = { refs: [160, 70, 420], graph: [0, 40, 480], msg: [0, 0, 0], author: [150, 44, 320], date: [124, 70, 240], sha: [86, 66, 150] };
const FIELDS = ['msg', 'author', 'refs', 'sha'];
const hash = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** What a subject says it is, by the usual conventions: { type, scope, bang, rest }, or null. */
export function commitType(s) {
  const m = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\(([^)]*)\))?(!)?:\s+/i.exec(s);
  if (m) return { type: m[1].toLowerCase(), scope: m[2] || '', bang: !!m[3], rest: s.slice(m[0].length) };
  if (/^Merged? (branch|pull request|remote-tracking|tag|commit|in |.+ into )/i.test(s)) return { type: 'merge', scope: '', bang: false, rest: s };
  if (/^Revert "/.test(s)) return { type: 'revert', scope: '', bang: false, rest: s };
  if (/^(Release|Bump version)\b|^v?\d+\.\d+\.\d+\b/i.test(s)) return { type: 'release', scope: '', bang: false, rest: s };
  return null;
}

// ---------- Lanes ----------

/**
 * Gives each commit a lane. A lane keeps its column and its color from the commit that opens it down to the parent it waits for.
 * `tint(sha)` names the color of a commit that carries a branch: { color, pinned: true } is kept whatever happens, { seed } picks in `pool` (the colors nothing reserved).
 * Row: { c, col, color, top: [[from, color]], pass: [[lane, color]], down: [[to, color]] } — `top` ends on the commit, `down` starts from it.
 */
export function layoutLanes(commits, tint = () => null, pool = [...Array(COLORS).keys()]) {
  const lanes = [];   // lanes[i] = { sha, color } the commit this lane goes down to, or null
  let next = 0, width = 1;
  const free = () => { const i = lanes.findIndex(l => !l); return i < 0 ? lanes.length : i; };
  // A color no lane beside uses now: the same branch name gives the same color when it can.
  const fresh = sha => {
    const tn = tint(sha);
    if (tn?.pinned) return tn.color;
    const used = new Set(lanes.filter(Boolean).map(l => l.color)), start = tn ? tn.seed : next++;
    for (let k = 0; k < pool.length; k++) { const c = pool[(start + k) % pool.length]; if (!used.has(c)) return c; }
    return pool[start % pool.length];
  };
  const rows = commits.map(c => {
    const mine = lanes.flatMap((l, i) => l?.sha === c.sha ? [i] : []);
    const col = mine.length ? mine[0] : free();
    const pin = tint(c.sha);
    const top = mine.map(i => [i, lanes[i].color]);
    for (const i of mine) lanes[i] = null;
    const color = pin?.pinned ? pin.color : top.length ? top[0][1] : fresh(c.sha);
    const pass = lanes.flatMap((l, i) => l ? [[i, l.color]] : []);
    const down = [];
    c.parents.forEach((p, n) => {
      if (n === 0) { lanes[col] = { sha: p, color }; down.push([col, color]); return; }
      // The other side of a merge: the lane that already goes to this parent, or a new one.
      let i = lanes.findIndex((l, k) => l?.sha === p && k !== col);
      if (i < 0) { i = free(); lanes[i] = { sha: p, color: fresh(p) }; }
      down.push([i, lanes[i].color]);
    });
    while (lanes.length && !lanes.at(-1)) lanes.pop();
    width = Math.max(width, lanes.length, col + 1);
    return { c, col, color, top, pass, down };
  });
  return { rows, width };
}
const cx = i => Math.min(i, MAX_LANES) * LANE + LANE / 2 + 2;
function rowSvg(r, w, H, head) {
  const m = H / 2, x = cx(r.col), dash = r.c.sha === WIP ? ' stroke-dasharray="2.5 3.5"' : '', rest = H - m;
  let s = '';
  for (const [i, k] of r.pass) s += `<path class="g${k}" d="M${cx(i)} 0V${H}"/>`;
  for (const [i, k] of r.top) s += cx(i) === x ? `<path class="g${k}" d="M${x} 0V${m}"/>` : `<path class="g${k}" d="M${cx(i)} 0C${cx(i)} ${m * .75} ${x} ${m * .25} ${x} ${m}"/>`;
  for (const [i, k] of r.down) s += cx(i) === x ? `<path class="g${k}" d="M${x} ${m}V${H}"${dash}/>` : `<path class="g${k}" d="M${x} ${m}C${x} ${m + rest * .75} ${cx(i)} ${m + rest * .25} ${cx(i)} ${H}"/>`;
  const cls = `g${r.color}`;
  if (head) s += `<circle class="ring ${cls}" cx="${x}" cy="${m}" r="8.6"/>`;
  s += r.c.sha === WIP ? `<circle class="n wip ${cls}" cx="${x}" cy="${m}" r="5.4"/>`
    : r.c.stash ? `<rect class="n ${cls}" x="${x - 4.5}" y="${m - 4.5}" width="9" height="9" rx="2.5"/>`
    : r.c.parents.length > 1 ? `<circle class="n hollow ${cls}" cx="${x}" cy="${m}" r="4"/>`
    : `<circle class="n ${cls}" cx="${x}" cy="${m}" r="5"/>`;
  return `<svg width="${w}" height="${H}" viewBox="0 0 ${w} ${H}" aria-hidden="true">${s}</svg>`;
}

// ---------- The view ----------

/** ctx: { x (helpers of app.js), sid, renderPatch, STATUS, STATE_NAMES }. Returns { el, refresh, destroy, escape }. */
export function mountGraph(ctx) {
  const { x, sid, STATUS, STATE_NAMES } = ctx, esc = x.esc, ico = x.ico;
  const url = p => `/api/sessions/${sid}/git/${p}`;
  const session = () => x.state.sessions.get(sid);
  // What the user arranged: sizes of the panels, columns, colors, closed folders. One object for every repository.
  const ui = x.state.ui.git ||= {};
  const save = () => x.saveUi();
  const shut = new Set(ui.shut || x.state.ui.gitShut || ['tag', 'issue']);
  const bar = [
    ['fetch', 'cloud-arrow-down', 'Fetch', t('Lire le serveur distant sans rien changer ici')],
    ['pull', 'arrow-line-down', 'Pull', t('Récupérer les commits du serveur distant')],
    ['push', 'arrow-line-up', 'Push', t('Envoyer la branche au serveur distant')],
    null,
    ['branch', 'git-branch', t('Branche'), t('Créer une branche ici')],
    ['stash', 'archive', 'Stash', t('Mettre de côté les modifications en cours')],
    ['pop', 'tray-arrow-up', 'Pop', t('Reprendre la dernière mise de côté')],
    null,
    ['pr', 'git-pull-request', 'Pull request', ''],
  ];
  const ib = (a, icon, label, more = '') => `<button type="button" class="ibtn sm" data-a="${a}" aria-label="${esc(label)}" data-tip="${esc(label)}" ${more}>${ico(icon)}</button>`;
  const el = x.h(`<div class="gg">
    <div class="gg-bar"><div class="gg-acts" role="toolbar" aria-label="${t('Actions git')}">${bar.map(b => b ? `<button type="button" class="gg-act" data-act="${b[0]}" aria-label="${esc(b[2])}" data-tip="${esc(b[3])}">${ico(b[1])}<span>${esc(b[2])}</span><i class="cnt" hidden></i></button>` : '<span class="sepv"></span>').join('')}</div>
      <div class="gg-end"><button type="button" class="gg-who" data-a="who" hidden></button>${ib('left', 'sidebar-simple', t('Afficher ou masquer la liste des branches'), 'aria-pressed="true" data-pan')}${ib('right', 'sidebar-simple', t('Afficher ou masquer les détails'), 'aria-pressed="true" data-pan')}</div></div>
    <div class="gg-op" hidden></div>
    <div class="gg-body">
      <nav class="gg-refs" aria-label="${t('Branches et étiquettes')}">
        <div class="search-wrap gg-rf">${ico('magnifying-glass')}<input class="field-input" type="text" autocomplete="off" spellcheck="false" placeholder="${t('Filtrer')}" aria-label="${t('Filtrer les branches, étiquettes et demandes')}"></div>
        <div class="gg-tree"></div></nav>
      <div class="gg-rz" data-rz="left" role="separator" aria-orientation="vertical" tabindex="0" aria-label="${t('Largeur de la liste des branches')}"></div>
      <div class="gg-mid">
        <div class="gg-top"><div class="search-wrap gg-find">${ico('magnifying-glass')}<input class="field-input" type="text" autocomplete="off" spellcheck="false" placeholder="${t('Rechercher')}" aria-label="${t('Chercher dans le graphe')}"><span class="gg-n" role="status"></span></div>
          ${ib('prev', 'caret-up', t('Résultat précédent'))}${ib('next', 'caret-down', t('Résultat suivant'))}${ib('in', 'funnel', t('Colonnes où chercher'), 'aria-haspopup="menu"')}<span class="sepv"></span>${ib('cols', 'columns', t('Colonnes affichées'), 'aria-haspopup="menu"')}</div>
        <div class="gg-head" role="row"></div>
        <div class="gg-list" tabindex="0" role="listbox" aria-label="${t('Graphe des commits')}"><div class="gg-in"></div></div>
        <section class="gg-diff" hidden><header><button type="button" class="btn sm ghost" data-a="back">${ico('arrow-left')}<span>${t('Graphe')}</span></button><span class="gg-dp"></span><button type="button" class="ibtn sm" data-a="edit" aria-label="${t("Ouvrir dans l'éditeur")}" data-tip="${t("Ouvrir dans l'éditeur")}">${ico('pencil-simple')}</button></header><div class="gg-db gc" tabindex="-1"></div></section>
      </div>
      <div class="gg-rz" data-rz="right" role="separator" aria-orientation="vertical" tabindex="0" aria-label="${t('Largeur des détails')}"></div>
      <aside class="gg-side" aria-label="${t('Détails')}"></aside>
    </div></div>`);
  const body = $('.gg-body', el), refsEl = $('.gg-refs', el), tree = $('.gg-tree', el), mid = $('.gg-mid', el), head = $('.gg-head', el), list = $('.gg-list', el), inner = $('.gg-in', el);
  const side = $('.gg-side', el), diffEl = $('.gg-diff', el), find = $('.gg-find input', el), rfind = $('.gg-rf input', el);
  let g = null, st = null, rows = [], width = 1, index = new Map(), byRef = new Map();
  let sel = '', limit = PAGE, seq = 0, dead = false, busy = false, gKey = '', sKey = '', hits = null, diff = null, first = true, intro = false;
  let forge = null, fKey = '', forgeAt = 0, forgeBusy = false;   // what the host says: pull requests, issues, account, rights
  let wip = null;                     // the commit panel: built once, so that the message being written stays
  const details = new Map();          // sha -> what the server said of a commit

  const cur = () => g?.info && !g.info.detached ? g.info.branch : '';
  const dirty = () => !!st && (st.staged.length + st.unstaged.length + st.conflicts.length);
  const short = sha => sha.slice(0, 7);
  const when = d => new Date(d).toLocaleString(locale(), { day: 'numeric', month: 'short', ...(new Date(d).getFullYear() === new Date().getFullYear() ? { hour: '2-digit', minute: '2-digit' } : { year: 'numeric' }) });
  /** The name of a branch without its remote: origin/feat/a and feat/a are one branch. */
  const bare = r => r.kind === 'remote' ? r.name.slice((g.remotes.find(m => r.name.startsWith(m + '/')) || r.name.split('/')[0]).length + 1) : r.name;
  /** The color the user (or the defaults) gave to a branch name, or undefined. */
  const pinOf = name => {
    const p = { ...PINS, ...(ui.pins || {}) };
    const v = name in p ? p[name] : Object.entries(p).find(([k]) => k.endsWith('/*') && name.startsWith(k.slice(0, -1)))?.[1];
    return v >= 0 ? v : undefined;
  };
  const hl = (s, q) => { const i = q ? s.toLowerCase().indexOf(q) : -1; return i < 0 ? esc(s) : `${esc(s.slice(0, i))}<mark>${esc(s.slice(i, i + q.length))}</mark>${esc(s.slice(i + q.length))}`; };
  const initials = n => { const p = n.trim().split(/[\s._@-]+/).filter(Boolean).map(w => [...w]); return ((p[0]?.[0] || '?') + (p.length > 1 ? p.at(-1)[0] : p[0]?.[1] || '')).toUpperCase(); };
  const avatar = n => `<i class="av" style="--c:var(--g${hash(n) % COLORS})" aria-hidden="true">${esc(initials(n))}</i>`;
  const badge = (ty, q = '') => `<i class="ct ct-${ty.type}">${hl(ty.type, q)}${ty.bang ? '!' : ''}</i>${ty.scope ? `<i class="cs">${hl(ty.scope, q)}</i>` : ''}`;
  const mrWord = () => g?.host?.mr ? 'Merge request' : 'Pull request';

  // ---------- Reading ----------

  async function refresh() {
    const n = ++seq;
    let a, b;
    try { [a, b] = await Promise.all([x.api('GET', url(`graph?limit=${limit}`)), x.api('GET', url('status'))]); }
    catch (e) { if (!dead && n === seq && !g) inner.innerHTML = `<p class="gv-note">${ico('warning')} ${esc(e.message)}</p>`; return; }
    if (dead || n !== seq) return;
    if (a.host && Date.now() - forgeAt > FORGE) readForge(false);
    const gk = JSON.stringify(a), sk = JSON.stringify(b);
    const moved = gk !== gKey, worked = sk !== sKey;
    if (!moved && !worked) return;
    const headWas = g?.headFull;
    g = a; st = b; gKey = gk; sKey = sk;
    build();
    if (first || (sel !== WIP && !index.has(sel)) || (sel === headWas && headWas !== g.headFull)) sel = dirty() && first ? WIP : index.has(g.headFull) ? g.headFull : rows[0]?.c.sha || WIP;
    paintBar(); paintOp(); if (moved || first) paintRefs();
    if (first) { intro = true; setTimeout(() => { intro = false; }, 700); }
    layoutCols(); search(false); draw(true); paintSide(worked);
    if (first) { first = false; show(sel, 'center'); }
    if (diff?.live && worked) diff.load();
  }
  /** Pull requests, issues, account and rights. The host answers slowly: asked apart, and less often. */
  async function readForge(fresh) {
    if (forgeBusy) return;
    forgeBusy = true; forgeAt = Date.now();
    try {
      const f = await x.api('GET', url(`forge${fresh ? '?fresh=1' : ''}`)), k = JSON.stringify(f);
      if (!dead && k !== fKey) { fKey = k; forge = f; paintWho(); if (g) { paintBar(); paintRefs(); } }
    } catch { /* the graph works without it */ } finally { forgeBusy = false; }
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
    byRef = new Map();
    for (const r of g.refs) { if (!byRef.has(r.sha)) byRef.set(r.sha, []); byRef.get(r.sha).push(r); }
    // Colors: a pinned branch keeps its own, and that color leaves the pool of the others.
    const tints = new Map(), reserved = new Set();
    for (const r of g.refs) {
      if (r.kind === 'tag') continue;
      const name = bare(r), pin = pinOf(name), was = tints.get(r.sha);
      if (pin !== undefined) reserved.add(pin);
      if (!was || (pin !== undefined && !was.pinned) || (was.far && !was.pinned && r.kind === 'branch')) tints.set(r.sha, pin !== undefined ? { color: pin, pinned: true } : { seed: hash(name), far: r.kind === 'remote' });
    }
    if (tints.has(g.headFull)) tints.set(WIP, tints.get(g.headFull));   // the work in progress is on the line of its branch
    ({ rows, width } = layoutLanes(commits, sha => tints.get(sha), [...Array(COLORS).keys()].filter(i => !reserved.has(i))));
    index = new Map(rows.map((r, i) => [r.c.sha, i]));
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
        <footer><button class="btn ghost" data-a="no">${t('Annuler')}</button><button class="btn accent" data-a="yes">${esc(ok)}</button></footer>`, { html: true, className: 'small', onClose: () => resolve(out) });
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
  async function newBranch(ref = 'HEAD', where = '', value = '') {
    const r = await ask({ title: t('Nouvelle branche'), text: where ? t('À partir de {b}', { b: where }) : '', label: t('Nom de la branche'), value, ok: t('Créer'), option: t('Passer sur cette branche') });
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
  /** A pull request (merge request on GitLab) from `head` to a branch of the server. */
  async function pullRequest(head = cur(), want = '') {
    const remote = g.host?.remote || (g.remotes.includes('origin') ? 'origin' : g.remotes[0]), word = mrWord();
    if (!head) return x.toast(t('HEAD est détachée : choisissez une branche à pousser.'), 'error');
    if (!g.host?.canPr) return x.toast(t("Cet hébergeur n'est pas reconnu : créez la pull request sur son site."), 'error');
    const bases = [...new Set(g.refs.filter(r => r.kind === 'remote' && r.name.startsWith(remote + '/')).map(r => r.name.slice(remote.length + 1)))].filter(b => b !== head);
    let base = (bases.includes(want) && want) || bases.find(b => b === (g.info.base || '').replace(/^.*?\//, '')) || ['main', 'master', 'develop'].find(b => bases.includes(b)) || bases[0] || '', draft = false;
    if (forge?.state !== 'ok') {
      // No tool of the host here: its own page creates the request.
      if (!(await x.confirmBox({ title: t('Pousser {b} et ouvrir le site ?', { b: head }), text: t("La branche est poussée, puis la page de {host} s'ouvre pour créer la demande.", { host: g.host.name }), ok: t('Pousser et ouvrir'), icon: 'git-pull-request' }))) return;
      try { const r = await x.api('POST', url('pr'), { head, base }); open(r.url); refresh(); } catch (err) { x.toast(err.message, 'error'); }
      return;
    }
    const tip = g.refs.find(r => r.kind === 'branch' && r.name === head), subject = g.commits.find(c => c.sha === (tip?.sha || g.headFull))?.subject;
    const { el: d, close } = x.dialog(`<header><h2>${ico('git-pull-request', 'duotone')} ${esc(g.host.mr ? t('Nouvelle merge request') : t('Nouvelle pull request'))}</h2><p>${t('La branche {b} est poussée, puis la demande est créée avec le compte {account}.', { b: `<b>${esc(head)}</b>`, account: `<b>${esc(forge.account)}</b>` })}</p></header>
      <div class="body"><div class="field"><span class="field-label">${t('Titre')}</span><input class="field-input" value="${esc(subject || head)}" aria-label="${t('Titre')}"></div>
        <div class="field"><span class="field-label">${t('Description')}</span><textarea class="field-input" rows="6" aria-label="${t('Description')}"></textarea></div>
        ${bases.length ? `<div class="field"><span class="field-label">${t('Fusionner dans')}</span><div data-slot="base"></div></div>` : ''}<div data-slot="draft"></div></div>
      <footer><button class="btn ghost" data-a="no">${t('Annuler')}</button><button class="btn accent" data-a="yes">${t('Pousser et créer')}</button></footer>`, { html: true });
    if (bases.length) $('[data-slot=base]', d).replaceWith(x.dropdown({ value: base, label: t('Fusionner dans'), options: bases.map(b => ({ value: b, label: b })), onChange: v => { base = v; } }));
    $('[data-slot=draft]', d).append(x.toggle({ checked: false, label: t('Brouillon'), onChange: v => { draft = v; } }));
    $('[data-a=no]', d).onclick = () => close();
    $('[data-a=yes]', d).onclick = async e => {
      const b = e.currentTarget; b.disabled = true;
      try {
        const r = await x.api('POST', url('pr'), { title: $('input', d).value, body: $('textarea', d).value, base, draft, head });
        close(); x.toast(r.web ? t('{b} est poussée', { b: head }) : r.existed ? t('Cette branche a déjà une demande ouverte.') : t('{word} créée', { word }), 'info', 'git-pull-request');
        open(r.url); refresh(); readForge(true);
      } catch (err) { b.disabled = false; x.toast(err.message, 'error'); }
    };
  }
  const open = u => x.openWeb(u, session()?.orgId, session()?.spaceId);
  const copy = async v => { if (await x.copyText(v)) x.toast(t('Copié'), 'info', 'copy'); };
  const webCommit = sha => g.host.commit.replace('{sha}', sha);

  // ---------- Who acts: the git identity, the account of the host and its rights ----------

  const HOSTS = { github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket', azure: 'Azure DevOps', gitea: 'Gitea / Forgejo' };
  const PERMS = { admin: ['shield-check', 'Administration'], write: ['pencil-simple', 'Écriture'], read: ['eye', 'Lecture seule'] };
  const canWrite = () => forge?.perm !== 'read';
  function paintWho() {
    const b = $('[data-a=who]', el);
    b.hidden = !forge;
    if (!forge) return;
    const who = forge.account || forge.name || '', p = PERMS[forge.perm];
    // html-safe: perm is a key of PERMS (p is set)
    b.innerHTML = `${who ? avatar(who) : ico('user-circle')}<span class="gw-n">${esc(who || t('Identité'))}</span>${p ? `<em class="gw-p ${forge.perm}">${ico(p[0])}<span>${t(p[1])}</span></em>` : ''}`;
    b.dataset.tip = t('Identité et compte de ce dépôt');
    b.setAttribute('aria-label', `${t('Identité et compte de ce dépôt')} : ${who}`);
  }
  function whoBox() {
    const f = forge, h = f.host, kind = h ? HOSTS[h.kind] || h.name : '', cmd = `${f.tool} auth login`;
    const pick = h?.kind === 'github' && !h.ssh && f.accounts.length > 0;
    const p = PERMS[f.perm];
    const note = !h ? t("Ce dépôt n'a pas de serveur distant.")
      : h.ssh ? t('Ce dépôt utilise SSH : le compte est celui de votre clé SSH.')
      : f.state === 'no-tool' ? t("Installez l'outil {tool} pour voir ici les demandes, les issues et vos droits.", { tool: f.tool })
      : f.state === 'signed-out' ? t('Connectez-vous avec « {cmd} » dans un terminal.', { cmd })
      : f.state === 'error' ? f.error
      : pick ? t("Git demande le mot de passe à l'outil gh pour ce compte. Marcel Deck n'enregistre aucun jeton.")
      : t('Git utilise les identifiants enregistrés sur cet ordinateur.');
    let account = f.chosen && f.accounts.includes(f.chosen) ? f.chosen : '';
    const { el: d, close } = x.dialog(`<header><h2>${ico('user-circle', 'duotone')} ${t('Identité et compte')}</h2><p>${t('Ces réglages valent pour ce dépôt seulement.')}</p></header>
      <div class="body gw">
        <div class="field"><span class="field-label">${t('Nom des commits')}</span><input class="field-input" data-f="name" autocomplete="off" spellcheck="false" value="${esc(f.localName)}" placeholder="${esc(f.name)}" aria-label="${t('Nom des commits')}"></div>
        <div class="field"><span class="field-label">${t('E-mail des commits')}</span><input class="field-input" data-f="email" type="email" autocomplete="off" spellcheck="false" value="${esc(f.localEmail)}" placeholder="${esc(f.email)}" aria-label="${t('E-mail des commits')}"></div>
        <p class="gw-hint">${t('Un champ vide reprend votre configuration git globale.')}</p>
        ${h ? `<div class="gw-host">${ico(h.kind === 'github' ? 'github-logo' : h.kind === 'gitlab' ? 'gitlab-logo' : 'cloud')}<b>${esc(kind)}</b><span>${esc(h.name)}</span><em>${h.ssh ? 'SSH' : 'HTTPS'}</em>${p ? `<em class="gw-p ${f.perm}">${ico(p[0])}<span>${t(p[1])}</span></em>` : ''}</div>` : ''}
        ${pick ? `<div class="field"><span class="field-label">${t('Compte utilisé pour ce dépôt')}</span><div data-slot="acc"></div></div>` : ''}
        <p class="gw-hint">${esc(note)}</p>
      </div>
      <footer><button class="btn ghost" data-a="no">${t('Annuler')}</button><button class="btn accent" data-a="yes">${t('Enregistrer')}</button></footer>`, { html: true, className: 'small' });
    if (pick) $('[data-slot=acc]', d).replaceWith(x.dropdown({ value: account, label: t('Compte utilisé pour ce dépôt'), onChange: v => { account = v; },
      options: [{ value: '', label: t('Compte actif de gh'), sub: f.active }, ...f.accounts.map(a => ({ value: a, label: a }))] }));
    $('[data-a=no]', d).onclick = () => close();
    $('[data-a=yes]', d).onclick = async e => {
      const b = e.currentTarget; b.disabled = true;
      try {
        const r = await x.api('PUT', url('identity'), { name: $('[data-f=name]', d).value, email: $('[data-f=email]', d).value, ...(pick && account !== (f.chosen || '') ? { account } : {}) });
        forge = r; fKey = JSON.stringify(r); close(); paintWho(); paintBar(); paintRefs();
        x.toast(t('Identité enregistrée pour ce dépôt'), 'info', 'user-circle');
      } catch (err) { b.disabled = false; x.toast(err.message, 'error'); }
    };
  }
  $('[data-a=who]', el).onclick = () => { if (forge) whoBox(); };

  /** The color of a branch name. It is then kept for this branch in every repository, and taken away from the others. */
  function colorBox(name) {
    const now = pinOf(name);
    const { el: d, close } = x.dialog(`<header><h2>${ico('palette', 'duotone')} ${t('Couleur de {b}', { b: esc(name) })}</h2><p>${t('La couleur choisie est réservée à cette branche, dans tous vos dépôts.')}</p></header>
      <div class="body"><div class="gsw" role="radiogroup" aria-label="${t('Couleur')}">${[...Array(COLORS).keys()].map(i => `<button type="button" role="radio" aria-checked="${now === i}" aria-label="${t('Couleur {n}', { n: i + 1 })}" data-c="${i}" style="--c:var(--g${i})">${ico('check')}</button>`).join('')}</div></div>
      <footer><button class="btn ghost" data-c="-1">${ico('magic-wand')}<span>${t('Couleur automatique')}</span></button><button class="btn" data-a="no">${t('Fermer')}</button></footer>`, { html: true, className: 'small' });
    $('[data-a=no]', d).onclick = () => close();
    for (const b of $$('[data-c]', d)) b.onclick = () => {
      ui.pins = { ...(ui.pins || {}), [name]: +b.dataset.c }; save(); close();
      build(); draw(true); paintRefs();
    };
  }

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
        if (g.remotes.length && canWrite()) items.push(mi('arrow-line-up', t('Pousser {b}', { b: here }), () => act('push', { ref: here }, t('{b} est poussée', { b: here }))), mi('warning', t('Pousser en force'), () => pushForce(here)));
        if (g.remotes.length && g.host?.canPr) items.push(mi('git-pull-request', g.host.mr ? t('Nouvelle merge request') : t('Nouvelle pull request'), () => pullRequest(here)));
        if (g.remotes.length) items.push({ sep: true });
      }
    } else if (r.kind === 'tag') items.push(mi('crosshair', t('Aller à cette étiquette'), () => checkout(here)));
    items.push(mi('plus', t("Nouvelle branche à partir d'ici"), () => newBranch(r.sha, here)));
    if (r.kind === 'branch') items.push(mi('pencil-simple', t('Renommer'), () => renameBranch(here)));
    if (r.kind !== 'tag') items.push(mi('palette', t('Couleur de la branche'), () => colorBox(bare(r))));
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
      ...(g.host?.commit ? [mi('arrow-square-out', t('Voir sur le site du dépôt'), () => open(webCommit(c.sha)))] : []),
    ]);
  }
  /** A name dropped on another one: what git can do with the two, by its own rules. `a` is the name that was moved, `b` the one it was dropped on. */
  function dropItems(a, b) {
    if (b.kind === 'tag') return [];
    const items = [], same = a.sha === b.sha, away = r => r.worktree && !r.current, names = { a: a.name, b: b.name };
    const then = async (on, action, args, msg) => { if (cur() === on || await act('checkout', { ref: on }) === true) act(action, args, msg); };
    const firstOn = on => cur() === on ? {} : { sub: t('Passe d\'abord sur {b}', { b: on }) };
    if (b.kind === 'branch' && !away(b) && !same) items.push(
      mi('fast-forward', t("Avancer {b} jusqu'à {a} (fast-forward)", names), () => then(b.name, 'merge', { ref: a.name, ff: true }, t("{b} est avancée jusqu'à {a}", names)), firstOn(b.name)),
      mi('git-merge', t('Fusionner {a} dans {b}', names), () => then(b.name, 'merge', { ref: a.name }, t('{a} est fusionnée dans {b}', names)), firstOn(b.name)));
    if (a.kind === 'branch' && !away(a) && !same) items.push(mi('arrows-down-up', t('Rebaser {a} sur {b}', names), () => then(a.name, 'rebase', { ref: b.name }, t('{a} est rebasée sur {b}', names)), firstOn(a.name)));
    if (a.kind === 'branch' && g.remotes.length) {
      if (b.kind === 'remote' && a.upstream === b.name) { if (canWrite()) items.push(mi('arrow-line-up', t('Pousser {b}', { b: a.name }), () => act('push', { ref: a.name }, t('{b} est poussée', { b: a.name })))); }
      else if (g.host?.canPr) {
        const base = b.kind === 'remote' ? bare(b) : b.upstream ? b.upstream.slice(b.upstream.indexOf('/') + 1) : '';
        if (base && base !== a.name) items.push(mi('git-pull-request', t('{word} de {a} vers {b}', { word: mrWord(), a: a.name, b: base }), () => pullRequest(a.name, base)));
      }
    }
    return items;
  }

  // ---------- Bar, operation in progress ----------

  function paintBar() {
    const i = g.info || {}, set = (a, off, n) => { const b = $(`[data-act=${a}]`, el), c = $('.cnt', b); b.disabled = !!off; c.hidden = !n; c.textContent = n ? num(n) : ''; };
    const far = !g.remotes.length;
    set('fetch', far); set('pull', far || !i.upstream, i.upstream ? i.behind : 0); set('push', far || i.detached || !canWrite(), i.upstream ? i.ahead : 0);
    set('branch', !g.headFull); set('stash', !dirty() || !g.headFull); set('pop', !g.stashes.length, g.stashes.length); set('pr', far || i.detached || !g.host?.canPr);
    const pr = $('[data-act=pr]', el), push = $('[data-act=push]', el), word = mrWord();
    $('span', pr).textContent = word; pr.setAttribute('aria-label', word);
    pr.dataset.tip = g.host?.canPr ? t('Ouvrir une demande de fusion sur {host}', { host: g.host.name }) : far ? '' : t("Cet hébergeur n'est pas reconnu : créez la pull request sur son site.");
    push.dataset.tip = canWrite() ? t('Envoyer la branche au serveur distant') : t("Ce compte n'a pas le droit d'écrire sur ce dépôt.");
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

  // ---------- Left: the tree of branches, worktrees, pull requests, tags, stashes and issues ----------

  const refIcon = r => r.kind === 'remote' ? 'cloud' : r.kind === 'tag' ? 'tag' : 'git-branch';
  const flip = id => { shut.has(id) ? shut.delete(id) : shut.add(id); ui.shut = [...shut]; save(); paintRefs(); };
  function paintRefs() {
    if (!g) return;
    const top = tree.scrollTop, focus = tree.contains(document.activeElement) ? document.activeElement.dataset.k : '';
    const q = rfind.value.trim().toLowerCase();
    tree.innerHTML = '';
    const line = ({ key, icon, label, sub = '', cls = '', sha, menu, dbl, ref, tip = '', depth = 0, color, run }) => {
      const d = x.h(`<div class="rr ${cls}" style="--d:${depth}"><button type="button" class="rr-m" data-k="${esc(key)}" ${ref ? 'draggable="true"' : ''}>${ico(icon)}<span class="rr-n">${hl(label, q)}</span>${sub}${color === undefined ? '' : `<i class="rr-c" style="--c:var(--g${color})"></i>`}</button>${menu ? `<button type="button" class="ibtn sm rr-o" aria-label="${esc(t('Actions : {b}', { b: label }))}" aria-haspopup="menu">${ico('dots-three')}</button>` : ''}</div>`);
      const m = $('.rr-m', d);
      if (tip) m.dataset.tip = tip;
      m.onclick = () => { if (run) run(m); else if (sha) pick(sha, 'center'); };
      if (dbl) m.ondblclick = dbl;
      if (menu) { $('.rr-o', d).onclick = e => menu(e.currentTarget); d.oncontextmenu = e => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }); }; }
      if (ref) m._ref = ref;
      return d;
    };
    /** Rows in folders, by the parts of their name: feat/login/form goes in feat, then login. */
    const grow = (items, at, depth, id) => {
      const dirs = new Map(), leaves = [];
      for (const it of items) { if (it.segs.length - at > 1) { const k = it.segs[at]; if (!dirs.has(k)) dirs.set(k, []); dirs.get(k).push(it); } else leaves.push(it); }
      for (const [name, kids] of dirs) {
        const fid = `f:${id}/${name}`, open = !!q || !shut.has(fid);
        const b = x.h(`<button type="button" class="gg-dir" data-k="${esc(fid)}" aria-expanded="${open}" style="--d:${depth}">${ico('caret-down')}${ico(open ? 'folder-open' : 'folder-simple')}<span>${esc(name)}</span><small>${num(kids.length)}</small></button>`);
        b.onclick = () => flip(fid);
        tree.append(b);
        if (open) grow(kids, at + 1, depth + 1, fid);
      }
      for (const it of leaves) tree.append(it.row(depth, it.segs.slice(at).join('/')));
    };
    let shown = 0;
    /** items: [{ text (what the filter reads), segs (parts of the name), row(depth, label) }] */
    const sect = (id, icon, title, items, note = '') => {
      const hit = q ? items.filter(it => it.text.toLowerCase().includes(q)) : items;
      if (!hit.length && (q || !note)) return;
      shown++;
      const open = !!q || !shut.has(id);
      const hd = x.h(`<button type="button" class="gg-sec" data-k="sec:${id}" aria-expanded="${open}">${ico('caret-down')}${ico(icon)}<span>${esc(title)}</span><small>${num(hit.length)}</small></button>`);
      hd.onclick = () => flip(id);
      tree.append(hd);
      if (!open) return;
      if (hit.length) grow(hit, 0, 0, id); else tree.append(x.h(`<p class="gg-none">${esc(note)}</p>`));
    };
    const branch = r => ({ text: r.name, segs: r.name.split('/'), row: (depth, label) => line({ key: `${r.kind}:${r.name}`, icon: r.current ? 'check-circle' : refIcon(r), label, depth, cls: r.current ? 'cur' : '', sha: r.sha, ref: r, menu: at => refMenu(at, r),
      color: r.kind === 'tag' ? undefined : pinOf(bare(r)),
      dbl: r.current || r.worktree || r.kind === 'tag' ? null : () => checkout(r.name), tip: r.current ? t('Branche actuelle') : r.worktree ? t('Ouverte dans {dir}', { dir: x.shortPath(r.worktree) }) : r.kind === 'tag' ? '' : t('Double-clic : passer sur cette branche'),
      sub: r.kind === 'branch' ? `${r.worktree && !r.current ? ico('tree-structure') : ''}${r.ahead ? `<em>↑${num(r.ahead)}</em>` : ''}${r.behind ? `<em>↓${num(r.behind)}</em>` : ''}${r.gone ? `<em class="gone" data-tip="${t("N'existe plus sur le serveur distant")}">${ico('cloud-slash')}</em>` : ''}` : '' }) });
    const of = k => g.refs.filter(r => r.kind === k);
    sect('branch', 'laptop', t('Local'), of('branch').map(branch));
    sect('remote', 'cloud', t('Distant'), of('remote').map(branch));
    if (g.worktrees.length > 1) sect('wt', 'tree-structure', 'Worktrees', g.worktrees.map(w => { const name = w.path.split(/[\\/]/).pop(); return { text: `${name} ${w.branch}`, segs: [name], row: depth => line({ key: 'wt:' + w.path, icon: 'tree-structure', label: name, depth, cls: w.path === g.root ? 'cur' : '',
      sha: g.refs.find(r => r.kind === 'branch' && r.name === w.branch)?.sha, tip: `${x.shortPath(w.path)}${w.branch ? ` (${w.branch})` : ''}`,
      menu: at => x.openMenu(at, [mi('plus-circle', t('Nouvelle session dans ce dossier'), () => x.newSession(w.path)), mi('copy', t('Copier le chemin'), () => copy(w.path))]) }) }; }));
    // Pull requests and issues exist on GitHub and GitLab only, and come from the tool of the host.
    if (forge?.tool) {
      const why = forge.state === 'no-tool' ? t("Installez l'outil {tool} pour voir cette liste.", { tool: forge.tool }) : forge.state === 'signed-out' ? t('Connectez-vous avec « {cmd} » dans un terminal.', { cmd: `${forge.tool} auth login` }) : forge.state === 'error' ? forge.error : '';
      const remote = g.host?.remote || 'origin';
      sect('pr', 'git-pull-request', `${mrWord()}s`, (forge.prs || []).map(p => {
        const at = g.refs.find(r => !p.fork && r.kind === 'branch' && r.name === p.head) || g.refs.find(r => !p.fork && r.kind === 'remote' && r.name === `${remote}/${p.head}`);
        const menu = a => x.openMenu(a, [mi('arrow-square-out', t('Ouvrir sur le site'), () => open(p.url)), ...(at && !at.current ? [mi('arrow-right', t('Passer sur {b}', { b: p.head }), () => checkout(at.name, p.head))] : []), mi('copy', t('Copier le lien'), () => copy(p.url))]);
        return { text: `#${p.n} ${p.title} ${p.head} ${p.author}`, segs: [''], row: depth => line({ key: 'pr:' + p.n, icon: 'git-pull-request', label: `#${p.n} ${p.title}`, depth, cls: p.draft ? 'draft' : '', sha: at?.sha, run: at ? null : menu, menu,
          tip: `${p.head} → ${p.base}${p.author ? ` · ${p.author}` : ''}${p.draft ? ` · ${t('Brouillon')}` : ''}` }) };
      }), why || t('Aucune demande ouverte'));
      if (forge.issues) sect('issue', 'record', 'Issues', forge.issues.map(i => {
        const menu = a => x.openMenu(a, [mi('arrow-square-out', t('Ouvrir sur le site'), () => open(i.url)), mi('git-branch', t('Nouvelle branche pour cette issue'), () => newBranch('HEAD', cur() || short(g.headFull), `issue-${i.n}`)), mi('copy', t('Copier le lien'), () => copy(i.url))]);
        return { text: `#${i.n} ${i.title} ${i.author}`, segs: [''], row: depth => line({ key: 'issue:' + i.n, icon: 'record', label: `#${i.n} ${i.title}`, depth, run: menu, menu, tip: i.author }) };
      }), t('Aucune issue ouverte'));
    }
    sect('tag', 'tag', t('Étiquettes'), of('tag').reverse().map(branch));
    sect('stash', 'archive', t('Mises de côté'), g.stashes.map(s => { const label = s.subject.replace(/^(WIP on|On) [^:]+: /, ''); return { text: label, segs: [''], row: depth => line({ key: 'stash:' + s.sha, icon: 'archive', label, depth, sha: s.sha, menu: at => stashMenu(at, s), tip: when(s.date) }) }; }));
    if (!shown) tree.append(x.h(`<p class="gg-none">${q ? t('Aucun résultat') : ''}</p>`));
    tree.scrollTop = top;
    if (focus) $(`[data-k="${CSS.escape(focus)}"]`, tree)?.focus({ preventScroll: true });
  }
  let rTyping = null;
  rfind.oninput = () => { clearTimeout(rTyping); rTyping = setTimeout(paintRefs, 90); };
  rfind.onkeydown = e => { if (e.key === 'Escape' && rfind.value) { e.stopPropagation(); rfind.value = ''; paintRefs(); } };

  // ---------- Middle: the columns ----------

  const LABELS = { refs: 'Branche / étiquette', graph: 'Graphe', msg: 'Message', author: 'Auteur', date: 'Date', sha: 'Commit' };
  let cols = Object.keys(COLS);   // the columns on screen, in their order
  const order = () => [...new Set([...(ui.cols || []).filter(k => k in COLS), ...Object.keys(COLS)])];
  const natural = () => cx(Math.min(width - 1, MAX_LANES)) + LANE / 2 + 4;
  const colW = k => k === 'graph' ? Math.round(clamp(ui.colW?.graph || Math.min(natural(), 260), COLS.graph[1], COLS.graph[2])) : clamp(ui.colW?.[k] || COLS[k][0], COLS[k][1], COLS[k][2]);
  /** Which columns fit, and how wide. In a narrow panel the least useful ones leave first: the message keeps its room. */
  function layoutCols() {
    const room = list.clientWidth - 12, off = new Set(ui.colsOff || []);
    let on = order().filter(k => k === 'msg' || !off.has(k));
    const need = () => on.reduce((s, k) => s + (k === 'msg' ? 170 : colW(k)) + 10, 0);
    if (room > 0) for (const k of ['sha', 'author', 'date', 'refs']) { if (need() <= room) break; on = on.filter(c => c !== k); }
    const gw = on.includes('graph') && room > 0 ? Math.max(COLS.graph[1], Math.min(colW('graph'), room - (need() - colW('graph')))) : colW('graph');
    cols = on;
    mid.style.setProperty('--cols', on.map(k => k === 'msg' ? 'minmax(0, 1fr)' : `${k === 'graph' ? gw : colW(k)}px`).join(' '));
    mid.dataset.gw = gw;
    const at = on.indexOf('msg');
    head.innerHTML = on.map((k, i) => `<div class="gh-c" role="columnheader" data-c="${k}" draggable="true" tabindex="0" aria-haspopup="menu"><span>${t(LABELS[k])}</span>${k === 'msg' ? '' : `<i class="gh-z ${i > at ? 'before' : ''}" data-z="${k}"></i>`}</div>`).join('');
  }
  function moveCol(k, to) {
    const o = order().filter(c => c !== k);
    o.splice(clamp(to, 0, o.length), 0, k);
    ui.cols = o; save(); layoutCols(); draw(true);
  }
  function colsMenu(at, k) {
    const off = new Set(ui.colsOff || []), o = order(), i = o.indexOf(k);
    x.openMenu(at, [
      ...(k ? [{ heading: t(LABELS[k]) }, ...(i > 0 ? [mi('arrow-left', t('Déplacer à gauche'), () => moveCol(k, i - 1))] : []), ...(i < o.length - 1 ? [mi('arrow-right', t('Déplacer à droite'), () => moveCol(k, i + 1))] : []), { sep: true }] : []),
      { heading: t('Colonnes affichées') },
      ...o.filter(c => c !== 'msg').map(c => ({ label: t(LABELS[c]), selected: !off.has(c), run: () => { off.has(c) ? off.delete(c) : off.add(c); ui.colsOff = [...off]; save(); layoutCols(); draw(true); } })),
      { sep: true }, mi('arrow-counter-clockwise', t('Rétablir les colonnes'), () => { delete ui.cols; delete ui.colW; delete ui.colsOff; save(); layoutCols(); draw(true); }),
    ]);
  }
  head.oncontextmenu = e => { const c = e.target.closest('.gh-c'); if (!c) return; e.preventDefault(); colsMenu({ x: e.clientX, y: e.clientY }, c.dataset.c); };
  head.onkeydown = e => { const c = e.target.closest('.gh-c'); if (c && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); colsMenu(c, c.dataset.c); } };
  // The edge of a column header changes its width; a double-click gives the default back.
  head.onpointerdown = e => {
    const z = e.target.closest('.gh-z'); if (!z || e.button) return;
    e.preventDefault(); z.setPointerCapture(e.pointerId);
    const k = z.dataset.z, from = e.clientX, w0 = k === 'graph' ? +mid.dataset.gw : colW(k), dir = z.classList.contains('before') ? -1 : 1;
    let raf = 0;
    z.onpointermove = m => {
      ui.colW = { ...(ui.colW || {}), [k]: Math.round(clamp(w0 + dir * (m.clientX - from), COLS[k][1], COLS[k][2])) };
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; const cells = on => on.map(c => c === 'msg' ? 'minmax(0, 1fr)' : `${colW(c)}px`).join(' '); mid.style.setProperty('--cols', cells(cols)); mid.dataset.gw = colW('graph'); draw(true); });
    };
    z.onpointerup = z.onpointercancel = () => { z.onpointermove = null; save(); layoutCols(); draw(true); };
  };
  head.ondblclick = e => { const z = e.target.closest('.gh-z'); if (!z || !ui.colW) return; delete ui.colW[z.dataset.z]; save(); layoutCols(); draw(true); };

  // ---------- Middle: the graph ----------

  const findIn = () => { const s = new Set((ui.findIn || FIELDS).filter(f => FIELDS.includes(f))); return s.size ? s : new Set(FIELDS); };
  let drawn = '';
  function draw(force) {
    if (!g) return;
    const H = ROW(), w = +mid.dataset.gw || colW('graph');
    inner.style.height = rows.length * H + (g.more ? H : 0) + 'px';
    const from = Math.max(0, Math.floor(list.scrollTop / H) - 12), to = Math.min(rows.length, Math.ceil((list.scrollTop + list.clientHeight) / H) + 12);
    if (g.more && to >= rows.length - 5 && limit < 5000 && limit <= g.commits.length) { limit = Math.min(5000, limit + PAGE); refresh(); }
    const key = `${from}:${to}`;
    if (!force && key === drawn) return;
    drawn = key;
    if (!rows.length) { inner.innerHTML = `<p class="gv-note">${t('Pas encore de commit.')}</p>`; return; }
    const q = hits ? find.value.trim().toLowerCase() : '', fin = findIn(), loose = !cols.includes('refs');
    const mk = (s, f) => q && fin.has(f) ? hl(s, q) : esc(s);
    let html = '';
    for (let i = from; i < to; i++) {
      const r = rows[i], c = r.c, refs = byRef.get(c.sha) || [], isSel = c.sha === sel, plain = c.sha === WIP || c.stash;
      const ty = plain ? null : commitType(c.subject || '');
      const cell = {
        refs: () => `<span class="gk gk-refs">${chips(refs, r.color, fin.has('refs') ? q : '')}</span>`,
        graph: () => `<span class="gk gk-graph">${rowSvg(r, w, H, c.sha === g.headFull)}</span>`,
        msg: () => `<span class="gk gk-msg">${loose ? chips(refs, r.color, fin.has('refs') ? q : '') : ''}${ty ? badge(ty, fin.has('msg') ? q : '') : ''}<span class="gr-t">${mk(ty ? ty.rest : c.subject || t('(sans message)'), 'msg')}</span></span>`,
        author: () => `<span class="gk gk-by">${c.author ? `${avatar(c.author)}<span>${mk(c.author, 'author')}</span>` : ''}</span>`,
        date: () => `<time class="gk">${c.date ? when(c.date) : c.sha === WIP ? `${num(st.staged.length + st.unstaged.length + st.conflicts.length)} ${ico('file')}` : ''}</time>`,
        sha: () => plain ? '<span class="gk"></span>' : `<span class="gk gk-id" data-copy="${c.sha}" data-tip="${t('Copier le numéro du commit')}"><code>${q && fin.has('sha') && c.sha.startsWith(q) ? `<mark>${short(c.sha).slice(0, q.length)}</mark>${short(c.sha).slice(q.length)}` : short(c.sha)}</code>${ico('copy')}</span>`,
      };
      html += `<div class="gr ${isSel ? 'sel' : ''} ${c.sha === WIP ? 'wip' : ''} ${c.stash ? 'stash' : ''} ${hits && !hits.has(c.sha) ? 'dim' : ''} ${intro ? 'in' : ''}" id="gr-${c.sha}" role="option" aria-selected="${isSel}" data-i="${i}" style="top:${i * H}px;height:${H}px;--c:var(--g${r.color})${intro ? `;--i:${i - from}` : ''}">${cols.map(k => cell[k]()).join('')}</div>`;
    }
    inner.innerHTML = html;
    list.setAttribute('aria-activedescendant', index.has(sel) ? 'gr-' + sel : '');
  }
  /** Names on a commit, in the color of its line. A branch and its twin on the server at the same place make one chip. */
  function chips(refs, color = 0, q = '') {
    const locals = refs.filter(r => r.kind === 'branch');
    const twin = r => refs.some(o => o.kind === 'remote' && o.name === r.upstream);
    const all = [...locals.sort((a, b) => b.current - a.current), ...refs.filter(r => r.kind === 'remote' && !locals.some(l => l.upstream === r.name)), ...refs.filter(r => r.kind === 'tag')];
    const tint = r => r.kind === 'tag' ? '' : ` style="--c:var(--g${pinOf(bare(r)) ?? color})"`;
    const out = all.slice(0, 3).map(r => `<span class="rf ${r.kind} ${r.current ? 'cur' : ''}" data-r="${esc(`${r.kind}:${r.name}`)}" draggable="true"${tint(r)}>${ico(r.current ? 'check' : refIcon(r))}<b>${hl(r.name, q)}</b>${r.kind === 'branch' && twin(r) ? ico('cloud') : ''}</span>`);
    if (all.length > 3) out.push(`<span class="rf more" data-tip="${esc(all.slice(3).map(r => r.name).join(', '))}">+${num(all.length - 3)}</span>`);
    return out.join('');
  }
  const refAt = n => { const c = n.closest?.('.rf[data-r]'); if (c) return g.refs.find(r => `${r.kind}:${r.name}` === c.dataset.r); return n.closest?.('.rr-m')?._ref; };
  const rowAt = n => { const r = n.closest?.('.gr'); return r && rows[+r.dataset.i]?.c; };
  let frame = 0;
  list.onscroll = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (!dead) draw(false); }); };
  list.onclick = e => {
    const c = rowAt(e.target); if (!c) return;
    const id = e.target.closest('[data-copy]');
    if (id) copy(id.dataset.copy);
    pick(c.sha);
  };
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
      const b = $('.gk-msg', n).getBoundingClientRect(); commitMenu({ x: b.left, y: b.bottom }, rows[i].c);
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

  // Drag: a name on another name (in the graph or in the tree) proposes what git can do with the two; a column header on another one moves the column.
  let drag = null, colDrag = '';
  const clearDrop = () => $$('.drop, .drop-a, .drop-b', el).forEach(n => n.classList.remove('drop', 'drop-a', 'drop-b'));
  el.addEventListener('dragstart', e => {
    const hc = e.target.closest?.('.gh-c');
    if (hc) {
      if (e.target.closest('.gh-z')) return e.preventDefault();
      colDrag = hc.dataset.c; e.dataTransfer.setData('text/plain', hc.textContent); e.dataTransfer.effectAllowed = 'move'; hc.classList.add('drag'); return;
    }
    const r = refAt(e.target); if (!r) return;
    drag = r; e.dataTransfer.setData('text/plain', r.name); e.dataTransfer.effectAllowed = 'move'; el.classList.add('dragging');
  });
  const colSide = (e, hc) => { const b = hc.getBoundingClientRect(); return e.clientX < b.left + b.width / 2; };
  el.addEventListener('dragover', e => {
    clearDrop();
    if (colDrag) { const hc = e.target.closest?.('.gh-c'); if (!hc || hc.dataset.c === colDrag) return; e.preventDefault(); hc.classList.add(colSide(e, hc) ? 'drop-b' : 'drop-a'); return; }
    const r = drag && refAt(e.target);
    if (!r || r === drag || !dropItems(drag, r).length) return;
    e.preventDefault(); (e.target.closest('.rf') || e.target.closest('.rr')).classList.add('drop');
  });
  el.addEventListener('drop', e => {
    if (colDrag) {
      const hc = e.target.closest?.('.gh-c'); if (!hc || hc.dataset.c === colDrag) return;
      e.preventDefault();
      const o = order().filter(c => c !== colDrag); moveCol(colDrag, o.indexOf(hc.dataset.c) + (colSide(e, hc) ? 0 : 1)); return;
    }
    const r = drag && refAt(e.target); if (!r || r === drag) return;
    const items = dropItems(drag, r); if (!items.length) return;
    e.preventDefault(); x.openMenu({ x: e.clientX, y: e.clientY }, [{ heading: `${drag.name} → ${r.name}` }, ...items]);
  });
  el.addEventListener('dragend', () => { drag = null; colDrag = ''; el.classList.remove('dragging'); clearDrop(); $$('.gh-c.drag', el).forEach(n => n.classList.remove('drag')); });

  // ---------- Search ----------

  function search(move) {
    const q = find.value.trim().toLowerCase(), n = $('.gg-n', el), fin = findIn();
    hits = null; n.textContent = '';
    if (q) {
      const test = { msg: c => c.subject.toLowerCase().includes(q), author: c => c.author.toLowerCase().includes(q), sha: c => c.sha.startsWith(q), refs: c => (byRef.get(c.sha) || []).some(r => r.name.toLowerCase().includes(q)) };
      const on = FIELDS.filter(f => fin.has(f));
      hits = new Set(rows.filter(({ c }) => on.some(f => test[f](c))).map(r => r.c.sha));
      n.textContent = num(hits.size);
    }
    for (const a of ['prev', 'next']) $(`[data-a=${a}]`, mid).disabled = !hits?.size;
    $('[data-a=in]', mid).classList.toggle('on', fin.size < FIELDS.length);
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
  $('[data-a=prev]', mid).onclick = () => jump(-1);
  $('[data-a=next]', mid).onclick = () => jump(1);
  $('[data-a=cols]', mid).onclick = e => colsMenu(e.currentTarget, '');
  $('[data-a=in]', mid).onclick = e => {
    const fin = findIn(), names = { msg: 'Message', author: 'Auteur', refs: 'Branche / étiquette', sha: 'Commit' };
    x.openMenu(e.currentTarget, [{ heading: t('Chercher dans') }, ...FIELDS.map(f => ({ label: t(names[f]), selected: fin.has(f), run: () => {
      fin.has(f) ? fin.delete(f) : fin.add(f);
      ui.findIn = fin.size ? [...fin] : [...FIELDS]; save(); search(true);
    } }))]);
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
  const refsLine = c => chips(byRef.get(c.sha) || [], rows[index.get(c.sha)]?.color);
  const paintHeadOf = () => { const n = $('.cd-refs', side), c = rows[index.get(sel)]?.c; if (n && c) n.innerHTML = refsLine(c); };
  async function paintCommit() {
    const c = rows[index.get(sel)].c, sha = c.sha, ty = c.stash ? null : commitType(c.subject || '');
    side.dataset.sha = sha;
    side.innerHTML = `<div class="cd"><div class="cd-refs">${refsLine(c)}</div><h2>${ty ? `${badge(ty)} ` : ''}${esc(ty ? ty.rest : c.subject)}</h2><p class="cd-body" hidden></p>
      <div class="cd-by"><span>${c.author ? avatar(c.author) : ''}${esc(c.author || (c.stash ? t('Mise de côté') : ''))}</span><time>${when(c.date)}</time></div>
      <div class="cd-id"><button type="button" class="gg-sha" data-a="copy" data-tip="${t('Copier le numéro du commit')}"><code>${short(sha)}</code>${ico('copy')}</button>${c.parents.map(p => `<button type="button" class="gg-sha" data-p="${esc(p)}" data-tip="${t('Aller au commit parent')}">${ico('arrow-down')}<code>${short(p)}</code></button>`).join('')}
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

  // ---------- Panels: their width, and whether they show ----------

  const PANELS = { left: [150, 560, '--gl', 'hideLeft'], right: [260, 760, '--gr', 'hideRight'] };
  function setPanel(k, w) {
    const [lo, hi, v] = PANELS[k], other = (k === 'left' ? side : refsEl).offsetWidth;
    ui[k] = Math.round(clamp(w, lo, Math.max(lo, Math.min(hi, body.clientWidth - other - 300))));
    el.style.setProperty(v, ui[k] + 'px');
  }
  for (const z of $$('.gg-rz', el)) {
    const k = z.dataset.rz, panel = k === 'left' ? refsEl : side, dir = k === 'left' ? 1 : -1;
    z.onpointerdown = e => {
      if (e.button) return;
      e.preventDefault(); z.setPointerCapture(e.pointerId); z.classList.add('on'); el.classList.add('sizing');
      const from = e.clientX, w0 = panel.offsetWidth;
      z.onpointermove = m => setPanel(k, w0 + dir * (m.clientX - from));
      z.onpointerup = z.onpointercancel = () => { z.onpointermove = null; z.classList.remove('on'); el.classList.remove('sizing'); save(); };
    };
    z.onkeydown = e => { const d = { ArrowLeft: -16, ArrowRight: 16 }[e.key]; if (!d) return; e.preventDefault(); setPanel(k, panel.offsetWidth + dir * d); save(); };
    z.ondblclick = () => { delete ui[k]; el.style.removeProperty(PANELS[k][2]); save(); };
  }
  function paintPanels() {
    for (const [k, [, , v, off]] of Object.entries(PANELS)) {
      el.classList.toggle(`no-${k}`, !!ui[off]);
      $(`[data-pan][data-a=${k}]`, el).setAttribute('aria-pressed', String(!ui[off]));
      if (ui[k]) el.style.setProperty(v, ui[k] + 'px');
    }
  }
  for (const [k, [, , , off]] of Object.entries(PANELS)) $(`[data-pan][data-a=${k}]`, el).onclick = () => { ui[off] = !ui[off]; save(); paintPanels(); };
  paintPanels();

  // ---------- Life ----------

  // On a phone the details toggle would hold a row of its own: it joins the search row instead.
  const panBtn = $('[data-pan][data-a=right]', el), panHome = $('.gg-end', el), panRow = $('.gg-top', el);
  const placePan = () => { const inRow = el.offsetWidth <= 520; if (inRow === (panBtn.parentNode === panRow)) return; (inRow ? panRow : panHome).append(panBtn); el.classList.toggle('pan-in', inRow); };
  const size = new ResizeObserver(() => { if (dead) return; placePan(); if (g) { layoutCols(); draw(true); } }); size.observe(list);
  const timer = setInterval(() => { if (!document.hidden && !busy) refresh(); }, LIVE);
  inner.innerHTML = `<p class="gv-note">${ico('circle-notch')} ${t('Lecture du dépôt…')}</p>`;
  layoutCols(); search(false);
  refresh();
  return {
    el, refresh, wip: () => { if (ui.hideRight) { ui.hideRight = false; save(); paintPanels(); } pick(WIP); },
    escape: () => { if (closeDiff()) { list.focus({ preventScroll: true }); return true; } return false; },
    destroy: () => { dead = true; clearInterval(timer); clearTimeout(typing); clearTimeout(rTyping); size.disconnect(); cancelAnimationFrame(frame); el.remove(); },
  };
}
