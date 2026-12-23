// Marcel Deck — what a session needs around the conversation: the inbox of everything that waits for the user,
// the background tasks, undoing a turn, copying a session, its worktree, the prompt library, the MCP servers.
// app.js passes its helpers in `x` (no globals shared between modules).

import { t, many, sep } from './i18n.js';

let x;
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

export function initWork(helpers) { x = helpers; }

// ---------- Inbox: every question and approval, of every session ----------

let inbox = null;   // the open list: { fill }
/** Sessions that wait for the user, in every organization. */
export const waitingSessions = () => [...x.state.sessions.values()].filter(s => s.pending?.length);

export function openInbox(anchor) {
  if (inbox) return x.closePopover();
  const box = x.h(`<div class="inbox" role="dialog"><h3>${x.ico('bell-ringing')}<span>${t('À vous de jouer')}</span></h3><div class="inbox-list"></div></div>`);
  box.setAttribute('aria-label', t('À vous de jouer'));
  const list = $('.inbox-list', box), cards = new Map();   // request id -> card: an answer half written stays when the list is read again
  const fill = async () => {
    const items = await x.api('GET', '/api/pending').catch(() => null);
    if (!items || !box.isConnected) return;
    const live = new Set(items.map(i => i.event.id));
    for (const [id, el] of cards) if (!live.has(id)) { el.remove(); cards.delete(id); }
    for (const { sessionId, event } of items) {
      if (cards.has(event.id)) continue;
      const s = x.state.sessions.get(sessionId), o = s && x.org(s.orgId);
      if (!s) continue;
      const el = x.h(`<section class="inbox-item"><button type="button" class="inbox-from">${x.miniTile(o, 'width:20px;height:20px;font-size:11px;border-radius:6px')}<b></b><small></small>${x.ico('arrow-right')}</button></section>`);
      $('b', el).textContent = s.title;
      $('small', el).textContent = [o?.name, s.project].filter(Boolean).join(sep());
      $('.inbox-from', el).onclick = () => { x.closePopover(); x.openSession(s.id); };
      el.append(x.askCard(event));
      cards.set(event.id, el);
      list.append(el);
    }
    $('.inbox-empty', list)?.remove();
    if (!cards.size) list.append(x.h(`<p class="inbox-empty">${x.ico('check-circle')} ${t('Rien ne vous attend.')}</p>`));
  };
  inbox = { fill };
  x.popover(anchor, box, { minWidth: 380, onClose: () => { inbox = null; } });
  fill();
}
/** The sessions changed: an open inbox follows. */
export const refreshInbox = () => inbox?.fill();

// ---------- Background tasks of a session ----------

const TASKS = { local_bash: ['terminal', 'Commande'], bash: ['terminal', 'Commande'], shell: ['terminal', 'Commande'], monitor: ['binoculars', 'Surveillance'], local_agent: ['robot', 'Sous-agent'], remote_agent: ['cloud', 'Sous-agent'], local_workflow: ['tree-structure', 'Workflow'] };
/** The count under the composer. Hidden when nothing runs in the background. */
export function paintTasks(pane, s) {
  const b = $('.tasks-pill', pane);
  if (!b) return;
  const n = s.tasks?.length || 0;
  b.hidden = !n;
  b._fill?.();
  if (!n) return;
  b.innerHTML = `${x.ico('stack')}<span>${n}</span><i class="live" aria-hidden="true"></i>`;
  const label = many(n) ? t('{n} tâches de fond', { n }) : t('{n} tâche de fond', { n });
  b.setAttribute('aria-label', label); b.dataset.tip = label;
}
export function openTasks(anchor, sid) {
  if (anchor._fill) return x.closePopover();
  const box = x.h('<div class="tasks-panel" role="dialog"></div>');
  box.setAttribute('aria-label', t('Tâches de fond'));
  const fill = () => {
    const list = x.state.sessions.get(sid)?.tasks || [];
    const key = JSON.stringify(list.map(k => k.id));
    if (box.dataset.k === key) return;
    box.dataset.k = key;
    box.innerHTML = `<h3>${x.ico('stack')}<span>${t('Tâches de fond')}</span></h3>${list.length ? '' : `<p class="pp-empty">${t('Aucune tâche de fond.')}</p>`}`;
    for (const k of list) {
      const [icon, name] = TASKS[k.type] || ['gear-six', 'Tâche'];
      const row = x.h(`<div class="pp-row"><div class="pp-main"><code class="pp-cmd"></code><div class="pp-meta"><span>${x.ico(icon)} ${x.esc(k.agent || t(name))}</span><span>${t('Lancé il y a {time}', { time: x.procDur(k.since) })}</span></div></div>
        <div class="pp-acts"><button type="button" class="btn sm danger">${x.ico('stop')}<span>${t('Arrêter')}</span></button></div></div>`);
      $('.pp-cmd', row).textContent = k.desc || k.id;
      $('button', row).onclick = async e => {
        const b = e.currentTarget; b.disabled = true;
        try { await x.api('POST', `/api/sessions/${sid}/tasks/${encodeURIComponent(k.id)}/stop`); x.toast(t('Tâche arrêtée.'), 'info', 'stop-circle'); }
        catch (err) { b.disabled = false; x.toast(err.message, 'error'); }
      };
      box.append(row);
    }
    box.append(x.h(`<p class="pp-note">${t('Ce que Claude a lancé en arrière-plan. Vous pouvez lui écrire pendant ce temps.')}</p>`));
  };
  fill();
  anchor._fill = fill;
  x.popover(anchor, box, { minWidth: 340, onClose: () => { anchor._fill = null; } });
}

// ---------- Undo a turn, copy a session ----------

const fileList = files => {
  const el = x.h('<ul class="undo-files"></ul>');
  for (const f of files.slice(0, 40)) { const li = document.createElement('li'); li.textContent = f; el.append(li); }
  if (files.length > 40) el.append(x.h(`<li class="more">${t('et {n} autres', { n: files.length - 40 })}</li>`));
  return el;
};
/** Puts the files back as they were at one message of the user, after a look at what would change. */
export async function undoFrom(sid, uuid, btn) {
  btn.disabled = true;
  try {
    const r = await x.api('POST', `/api/sessions/${sid}/rewind`, { uuid, dryRun: true });
    if (!r.files.length) return x.toast(t("Claude n'a modifié aucun fichier depuis ce message."), 'info', 'check-circle');
    const ok = await x.confirmBox({ title: t('Remettre les fichiers en état ?'), icon: 'arrow-counter-clockwise', danger: true, ok: t('Remettre en état'), detail: fileList(r.files),
      text: t("Ces fichiers reviennent à leur état d'avant ce message. Les modifications faites ensuite sont perdues, dans ce tour et les suivants. Ce que Claude a changé avec une commande (Bash) n'est pas annulé.") });
    if (!ok) return;
    await x.api('POST', `/api/sessions/${sid}/rewind`, { uuid });
    x.toast(many(r.files.length) ? t('{n} fichiers remis en état.', { n: r.files.length }) : t('{n} fichier remis en état.', { n: r.files.length }), 'info', 'arrow-counter-clockwise');
  } catch (e) { x.toast(e.message, 'error'); } finally { btn.disabled = false; }
}
/** A copy of the session: the whole conversation, or up to one answer. */
export async function forkSession(s, uuid) {
  try {
    const r = await x.api('POST', `/api/sessions/${s.id}/fork`, { uuid, title: t('{title} (copie)', { title: s.title }) });
    x.state.sessions.set(r.id, r);
    x.openSession(r.id);
    x.toast(t('Session dupliquée. Les deux travaillent dans le même dossier.'), 'info', 'copy-simple');
  } catch (e) { x.toast(e.message, 'error'); }
}

// ---------- Worktrees ----------

export const WORDS = ['session', 'repo', 'org', 'space', 'branch', 'date', 'time'];
const wordsHelp = () => t('Mots remplacés : {words}.', { words: WORDS.map(w => `<code>{${w}}</code>`).join(' ') });
export const WT_DEFAULT = { dir: '{repo}.worktrees', name: '{session}' };
/** The worktree settings that apply: the space's, then the organization's, then the defaults. */
export const worktreeOf = (o, sp) => ({ on: false, ...WT_DEFAULT, ...o?.worktree, ...sp?.worktree });

/**
 * Worktree settings of an organization or a space. `value`: { on?, dir?, name? }, changed in place.
 * `parent`: what applies when a field is empty. A space can also follow its organization.
 */
export function worktreeFields(value, parent, { follow = false } = {}) {
  const el = x.h(`<div class="wt-fields">
    <div class="field"><span class="field-label">${t('Un worktree par session')}</span><div data-slot="on"></div><span class="help">${t("Chaque nouvelle session reçoit son propre dossier et sa propre branche git. Plusieurs sessions travaillent alors sur le même projet sans se gêner. Vous pouvez changer d'avis à chaque création.")}</span></div>
    <div class="row2">
      <div class="field"><span class="field-label">${t('Dossier des worktrees')}</span><input class="field-input mono" data-k="dir" autocomplete="off" spellcheck="false"></div>
      <div class="field"><span class="field-label">${t('Nom du worktree et de la branche')}</span><input class="field-input mono" data-k="name" autocomplete="off" spellcheck="false"></div>
    </div>
    <p class="help">${t('Le dossier part de celui qui contient le dépôt, sauf s\'il commence par <code>/</code> ou <code>~</code>.')} ${wordsHelp()}</p></div>`);
  const opts = [...(follow ? [{ value: 'same', label: t("Comme l'organisation ({value})", { value: parent.on ? t('oui') : t('non') }) }] : []), { value: 'yes', label: t('Oui, par défaut') }, { value: 'no', label: t('Non') }];
  $('[data-slot=on]', el).replaceWith(x.segmented({ value: value.on === true ? 'yes' : value.on === false || !follow ? 'no' : 'same', label: t('Un worktree par session'), options: opts, onChange: v => { if (v === 'same') delete value.on; else value.on = v === 'yes'; } }));
  for (const i of $$('input', el)) {
    i.value = value[i.dataset.k] || '';
    i.placeholder = parent[i.dataset.k];
    i.setAttribute('aria-label', i.previousElementSibling.textContent);
    i.oninput = () => { value[i.dataset.k] = i.value.trim(); };
  }
  return el;
}

/** The worktree part of the "new session" dialog: a switch, the name, and the folder and branch it gives. `ctx()`: { dir, title }. */
export function worktreeChoice({ o, sp, ctx }) {
  const def = worktreeOf(o, sp);
  const el = x.h(`<div class="field wt-new" hidden><div data-slot="on"></div><div class="wt-more" hidden>
    <div class="row2"><div class="field"><span class="field-label">${t('Nom')}</span><input class="field-input mono" data-k="name" autocomplete="off" spellcheck="false" aria-label="${t('Nom du worktree')}"></div>
    <div class="field"><span class="field-label">${t('Dossier')}</span><input class="field-input mono" data-k="dir" autocomplete="off" spellcheck="false" aria-label="${t('Dossier des worktrees')}"></div></div>
    <p class="wt-plan help" aria-live="polite"></p></div></div>`);
  let on = def.on, plan = null, seq = 0, timer, typed = false;
  const name = $('[data-k=name]', el), dir = $('[data-k=dir]', el), more = $('.wt-more', el), note = $('.wt-plan', el);
  dir.value = def.dir;
  const paint = () => { more.hidden = !on; };
  const read = async () => {
    const my = ++seq, c = ctx();
    const r = await x.api('POST', `/api/orgs/${o.id}/worktree-plan`, { spaceId: sp?.id || '', dir: c.dir, title: c.title, worktree: { dir: dir.value, ...(typed && name.value.trim() ? { name: name.value } : {}) } }).catch(e => ({ error: e.message }));
    if (my !== seq || !el.isConnected) return;
    plan = r.plan || null;
    el.hidden = !plan && !r.error;   // not a git repository: nothing to offer
    if (plan && !typed) name.value = plan.name;
    note.innerHTML = plan ? `${x.ico('folder-simple')} <bdi dir="ltr"></bdi><br>${x.ico('git-branch')} ${t('Branche {to}, depuis {from}', { to: `<b>${x.esc(plan.branch)}</b>`, from: `<b>${x.esc(plan.base)}</b>` })}` : x.esc(r.error || '');
    if (plan) $('bdi', note).textContent = x.shortPath(plan.path);
  };
  const soon = () => { clearTimeout(timer); timer = setTimeout(read, 220); };
  $('[data-slot=on]', el).replaceWith(x.toggle({ checked: on, label: t('Worktree séparé'), sub: t('Un dossier et une branche git pour cette session seule'), onChange: v => { on = v; paint(); } }));
  name.oninput = () => { typed = !!name.value.trim(); soon(); };
  dir.oninput = soon;
  paint();
  el.refresh = soon;
  el.value = () => on && !el.hidden ? { on: true, dir: dir.value, ...(typed && name.value.trim() ? { name: name.value } : {}) } : null;
  return el;
}

// ---------- Prompts the user keeps ----------

/** List editor of prompts. `list`: [{ id, name, text }], changed in place. */
export function promptsEditor(list, { help }) {
  const el = x.h(`<div class="prompts"><p class="help">${help}</p><div class="prompt-list"></div><button type="button" class="btn sm" data-a="add">${x.ico('plus')} <span>${t('Ajouter un prompt')}</span></button></div>`);
  const box = $('.prompt-list', el);
  const row = (p, open) => {
    const r = x.h(`<details class="prompt-item" ${open ? 'open' : ''}><summary>${x.ico('caret-right')}<b></b><button type="button" class="ibtn sm" aria-label="${t('Supprimer ce prompt')}" data-tip="${t('Supprimer ce prompt')}">${x.ico('trash')}</button></summary>
      <input class="field-input" placeholder="${t('Nom, ex. Relire avant commit')}" aria-label="${t('Nom du prompt')}"><textarea class="field-input" rows="5" placeholder="${t('Le texte que Claude recevra')}" aria-label="${t('Texte du prompt')}"></textarea></details>`);
    const name = $('input', r), text = $('textarea', r), title = $('summary b', r);
    const paint = () => { title.textContent = p.name || t('Sans nom'); };
    name.value = p.name; text.value = p.text; paint();
    name.oninput = () => { p.name = name.value; paint(); };
    text.oninput = () => { p.text = text.value; };
    $('summary .ibtn', r).onclick = e => { e.preventDefault(); list.splice(list.indexOf(p), 1); r.remove(); };
    return r;
  };
  box.append(...list.map(p => row(p, false)));
  $('[data-a=add]', el).onclick = () => { const p = { id: x.uid(), name: '', text: '' }; list.push(p); const r = row(p, true); box.append(r); $('input', r).focus(); };
  return el;
}

// ---------- Prompt library ----------

// Three shelves: the space, its organization, and every organization ("all", kept by the server apart from the
// organizations). The library and the "&" menu of a session show them in this order. A context `c` is
// { orgId, spaceId, spaceName }: a session fits, the top bar gives the active organization and space.
const SCOPES = ['space', 'org', 'all'];
const scopeName = k => ({ space: t('Cet espace'), org: t('Cette organisation'), all: t('Toutes les organisations') })[k];
const scopeTag = k => ({ space: t('Espace'), org: t('Organisation'), all: t('Commun') })[k];
const SCOPE_ICON = { space: 'squares-four', org: 'buildings', all: 'globe-hemisphere-west' };
const spaceOf = c => (x.org(c.orgId)?.spaces || []).find(v => v.id === c.spaceId);
/** The list kept at one shelf, as the server has it. */
const shelf = (c, scope) => scope === 'all' ? (x.state.prompts || []) : scope === 'org' ? (x.org(c.orgId)?.prompts || []) : (spaceOf(c)?.prompts || []);
/** Every prompt a context can insert, with its shelf and its short name: its space, its organization, then every organization.
 *  `slug`: the short name in use, chosen by hand (`ownSlug`) or made from the name. */
export const promptsOf = c => SCOPES.flatMap(scope => shelf(c, scope).map(p => ({ ...p, scope, ownSlug: p.slug || '', slug: p.slug ? promptSlug(p.slug) : promptSlug(p.name) })));
export const promptScopeTag = scopeTag;

// A prompt is called in a message with "&" and its short name: "&relire-le-ticket". "/" stays for the commands and
// skills of Claude Code, "@" for files (Claude Code reads them), "$" is kept for the variables to come.
export const PROMPT_SIGN = '&';
/** The short name of a prompt: its name in lower case, without accents, words joined by "-". */
export function promptSlug(name) {
  return String(name || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'prompt';
}

/** Writes one shelf. The server sends the new lists to every page. */
async function saveShelf(c, scope, list) {
  const prompts = list.map(({ id, name, text, slug }) => ({ id, name, text, ...(slug ? { slug } : {}) }));
  if (scope === 'all') { const r = await x.api('PUT', '/api/prompts', { prompts }); x.state.prompts = r.prompts; return; }
  if (scope === 'org') { x.upsertOrg(await x.api('PATCH', `/api/orgs/${c.orgId}`, { prompts })); return; }
  // A space the server does not know yet is made with its name.
  x.upsertOrg(await x.api('PUT', `/api/orgs/${c.orgId}/spaces/${c.spaceId}`, { prompts, ...(c.spaceName ? { name: c.spaceName } : {}) }));
}

/** The fields to fill in a prompt: {{like this}}. */
export const PLACEHOLDER = /\{\{[^{}\n]{0,80}\}\}/g;
const hasFields = text => /\{\{[^{}\n]{0,80}\}\}/.test(text);

// ---- Files: a JSON export of the deck (or a plain list), or one prompt in a Markdown or text file.
const EXPORT_FORMAT = 'marcel-deck-prompts';
/** The prompts a file holds: [{ name, text, scope? }]. Throws a readable error when there is none. */
export function parsePromptFile(name, content) {
  const clean = list => list.map(p => ({
    name: String(p?.name || p?.title || '').replace(/\s+/g, ' ').trim().slice(0, 80),
    text: String(p?.text ?? p?.prompt ?? p?.content ?? '').replace(/\r\n?/g, '\n').trim().slice(0, 20000),
    ...(p?.slug ? { slug: promptSlug(p.slug) } : {}),
    ...(SCOPES.includes(p?.scope) ? { scope: p.scope } : {}),
  })).filter(p => p.name && p.text);
  if (/\.json$/i.test(name) || /^\s*[[{]/.test(content)) {
    let data;
    try { data = JSON.parse(content); } catch { throw new Error(t('« {name} » n’est pas un fichier JSON valide.', { name })); }
    const list = clean(Array.isArray(data) ? data : Array.isArray(data?.prompts) ? data.prompts : []);
    if (!list.length) throw new Error(t('« {name} » ne contient aucun prompt.', { name }));
    return list;
  }
  // Markdown or text: one prompt. Its name is the first "# Title", else the name of the file.
  const text = content.replace(/\r\n?/g, '\n').trim();
  const h1 = text.match(/^#\s+(.+)\n+/);
  const list = clean([{ name: h1 ? h1[1] : name.replace(/\.[^.]+$/, ''), text: h1 ? text.slice(h1[0].length) : text }]);
  if (!list.length) throw new Error(t('« {name} » ne contient aucun prompt.', { name }));
  return list;
}
/** Saves the prompts in a file: the Downloads folder of the computer in the desktop app, a download in a browser. */
async function exportPrompts(list) {
  const prompts = list.map(({ name, text, scope, ownSlug }) => ({ name, ...(ownSlug ? { slug: ownSlug } : {}), text, scope }));
  if (window.__MARCEL_DESKTOP__) {
    const r = await x.api('POST', '/api/prompts/export', { prompts });
    return x.toast(t('{n} prompts exportés dans {path}', { n: prompts.length, path: r.path }), 'info', 'export');
  }
  const data = JSON.stringify({ format: EXPORT_FORMAT, version: 1, exportedAt: new Date().toISOString(), prompts }, null, 2) + '\n';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
  a.download = `marcel-deck-prompts-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10e3);
  x.toast(t('{n} prompts exportés.', { n: prompts.length }), 'info', 'export');
}

/**
 * The library of an organization and a space: find a prompt and insert it, write a new one (or keep the message being
 * written), change one, move it to another shelf, remove it, import and export them.
 * `insert(text)` puts a prompt in the composer of the session in focus, `target` names it; without a session the
 * prompt is copied. `draft` is the text of that composer, for "keep this message".
 */
export function openPromptLibrary(c, { insert = null, target = '', draft = '' } = {}) {
  const ro = x.following();   // a device that only follows inserts, it does not change the library
  const hasSpace = !!c.spaceId;
  const scopes = SCOPES.filter(k => k !== 'space' || hasSpace);
  const { el, close } = x.dialog(`
    <header><h2>${x.ico('books', 'duotone')} ${t('Bibliothèque de prompts')}</h2><p></p></header>
    <div class="body pl-body"></div>
    <footer></footer>`, { className: 'pl-dlg' });
  const body = $('.pl-body', el), foot = $('footer', el);
  $('header p', el).textContent = insert
    ? t('Un clic insère le prompt dans « {name} ». Dans une session, tapez aussi {sign} suivi de son nom court.', { name: target, sign: PROMPT_SIGN })
    : t('Aucune session ouverte : un clic copie le prompt. Dans une session, tapez {sign} suivi de son nom court.', { sign: PROMPT_SIGN });
  let q = '', sel = 0, items = [];

  const list = () => {
    body.innerHTML = `<div class="search-wrap pl-search">${x.ico('magnifying-glass')}<input class="field-input" type="text" autocomplete="off" spellcheck="false" placeholder="${t('Chercher un prompt')}" aria-label="${t('Chercher un prompt')}"></div>
      <div class="pl-list" role="listbox" aria-label="${t('Prompts')}"></div>
      <p class="help pl-tip">${t('Dans un prompt, écrivez {{un champ}} pour ce qui change à chaque fois : après l’insertion, Tab passe d’un champ à l’autre.')}</p>`;
    const any = promptsOf(c).length;
    // Import and export: icons with their name in a tooltip, so the footer keeps one row. On a phone the two
    // other actions keep only their icon too.
    const act = (a, cls, icon, label, extra = '') => `<button type="button" class="btn ${cls} iconable" data-a="${a}" aria-label="${label}" ${extra}>${x.ico(icon)}<span class="lbl">${label}</span></button>`;
    const io = (a, icon, label, extra = '') => `<button type="button" class="ibtn pl-io" data-a="${a}" aria-label="${label}" data-tip="${label}" ${extra}>${x.ico(icon)}</button>`;
    foot.innerHTML = `${ro ? '' : act('new', '', 'plus', t('Nouveau prompt')) + act('keep', 'ghost', 'floppy-disk', t('Garder le message en cours'), draft.trim() ? '' : 'hidden')}
      <span class="grow"></span>${ro ? '' : io('import', 'download-simple', t('Importer'))}${io('export', 'export', t('Exporter'), any ? '' : 'disabled')}
      <button type="button" class="btn ghost" data-a="close">${t('Fermer')}</button>`;
    const input = $('input', body), box = $('.pl-list', body);
    input.value = q;
    const paint = () => {
      const k = q.toLowerCase().replace(/^&/, '');
      const rank = p => { const n = p.name.toLowerCase(); return !k ? 0 : n.startsWith(k) || p.slug.startsWith(k) ? 0 : n.includes(k) || p.slug.includes(k) ? 1 : p.text.toLowerCase().includes(k) ? 2 : 3; };
      items = promptsOf(c).map(p => ({ p, r: rank(p) })).filter(v => v.r < 3).sort((a, b) => a.r - b.r).map(v => v.p);
      sel = Math.min(sel, Math.max(items.length - 1, 0));
      if (!items.length) {
        box.innerHTML = `<div class="pl-empty">${x.ico('books', 'duotone')}<p>${q ? t('Aucun prompt pour « {q} ».', { q: x.esc(q) }) : t('La bibliothèque est vide. Créez un prompt, importez un fichier, ou gardez le message que vous écrivez.')}</p></div>`;
        return;
      }
      // Grouped by shelf, in the order of SCOPES, when nothing is searched.
      let last = null;
      box.innerHTML = items.map((p, i) => {
        const head = !q && p.scope !== last ? `<p class="pl-group">${x.esc(scopeName(p.scope))}</p>` : '';
        last = p.scope;
        return `${head}<div class="pl-item${i === sel ? ' sel' : ''}" role="option" aria-selected="${i === sel}" data-i="${i}">
          <div class="pl-main"><b>${x.esc(p.name)}</b><code class="pl-slug">${PROMPT_SIGN}${x.esc(p.slug)}</code>${q ? `<span class="slash-tag">${x.esc(scopeTag(p.scope))}</span>` : ''}${hasFields(p.text) ? `<span class="slash-tag mine" data-tip="${t('Contient des champs à remplir')}">{{ }}</span>` : ''}</div>
          <p class="pl-text"></p>
          ${ro ? '' : `<span class="pl-acts"><button type="button" class="ibtn sm" data-a="edit" aria-label="${t('Modifier ce prompt')}" data-tip="${t('Modifier')}">${x.ico('pencil-simple')}</button><button type="button" class="ibtn sm" data-a="del" aria-label="${t('Supprimer ce prompt')}" data-tip="${t('Supprimer')}">${x.ico('trash')}</button></span>`}
        </div>`;
      }).join('');
      $$('.pl-item', box).forEach(row => {
        const p = items[+row.dataset.i];
        $('.pl-text', row).textContent = p.text.replace(/\s+/g, ' ').slice(0, 240);
        row.onclick = e => {
          const a = e.target.closest('[data-a]')?.dataset.a;
          if (a === 'edit') return edit(p);
          if (a === 'del') return remove(p);
          use(p);
        };
      });
      $('.pl-item.sel', box)?.scrollIntoView({ block: 'nearest' });
    };
    input.oninput = () => { q = input.value.trim(); sel = 0; paint(); };
    input.onkeydown = e => {
      if (e.key === 'ArrowDown' && items.length) { e.preventDefault(); sel = (sel + 1) % items.length; paint(); }
      else if (e.key === 'ArrowUp' && items.length) { e.preventDefault(); sel = (sel - 1 + items.length) % items.length; paint(); }
      else if (e.key === 'Enter' && items[sel]) { e.preventDefault(); use(items[sel]); }
    };
    const on = (a, fn) => { const b = $(`[data-a=${a}]`, foot); if (b) b.onclick = fn; };
    on('close', close);
    on('new', () => edit(null));
    on('keep', () => edit(null, draft.trim()));
    on('import', pickFile);
    on('export', () => exportPrompts(promptsOf(c)).catch(e => x.toast(e.message, 'error')));
    paint();
    input.focus();
    body._repaint = paint;
  };

  const use = async p => {
    close();
    if (insert) return insert(p.text);
    try { await navigator.clipboard.writeText(p.text); x.toast(t('« {name} » est copié : collez-le dans une session.', { name: p.name }), 'info', 'copy'); }
    catch { x.toast(t('Impossible de copier le prompt.'), 'error'); }
  };

  const remove = async p => {
    if (!(await x.confirmBox({ title: t('Supprimer « {name} » ?', { name: p.name }), text: t('Ce prompt disparaît de la bibliothèque ({shelf}).', { shelf: scopeName(p.scope) }), ok: t('Supprimer'), danger: true, icon: 'trash' }))) return;
    try { await saveShelf(c, p.scope, shelf(c, p.scope).filter(v => v.id !== p.id)); body._repaint?.(); }
    catch (e) { x.toast(e.message, 'error'); }
  };

  const scopePicker = (value, onChange, extra = []) => x.segmented({ value, label: t('Rangé dans'), onChange,
    options: [...extra, ...scopes.map(k => ({ value: k, label: scopeName(k), icon: SCOPE_ICON[k] }))] });

  // The form: a new prompt (p null, text maybe from the composer) or a change to one. The shelf can change.
  const edit = (p, text = '') => {
    let scope = p?.scope || (hasSpace ? 'space' : 'org');
    body.innerHTML = `<div class="row2 pl-names">
        <div class="field"><span class="field-label">${t('Nom')}</span><input class="field-input" data-f="name" maxlength="80" autocomplete="off" placeholder="${t('Nom, ex. Relire avant commit')}"></div>
        <label class="field"><span class="field-label">${t('Nom court')}</span><span class="pl-short"><b aria-hidden="true">${PROMPT_SIGN}</b><input class="field-input mono" data-f="slug" maxlength="60" autocomplete="off" spellcheck="false" autocapitalize="off"></span></label>
      </div>
      <span class="help pl-short-help" data-slot="slug" aria-live="polite"></span>
      <div class="field"><span class="field-label">${t('Texte')}</span><textarea class="field-input pl-ta" data-f="text" rows="9" placeholder="${t('Le texte que Claude recevra')}"></textarea>
        <span class="help">${t('Écrivez {{un champ}} pour ce qui change à chaque fois, par exemple {{numéro du ticket}}.')}</span></div>
      <div class="field"><span class="field-label">${t('Rangé dans')}</span><div data-slot="scope"></div><span class="help" data-slot="scope-help"></span></div>`;
    const name = $('[data-f=name]', body), area = $('[data-f=text]', body), help = $('[data-slot=scope-help]', body), slug = $('[data-slot=slug]', body);
    const short = $('[data-f=slug]', body);
    name.value = p?.name || ''; area.value = p?.text || text; short.value = p?.ownSlug || '';
    // Empty short name: it follows the name (shown as the placeholder). Two prompts of the same context cannot share one.
    const slugNow = () => short.value.trim() ? promptSlug(short.value) : promptSlug(name.value);
    const taken = () => { const s = slugNow(); return promptsOf(c).find(v => v.id !== p?.id && v.slug === s); };
    const paintSlug = () => {
      short.placeholder = promptSlug(name.value || t('Nom court'));
      const other = (name.value.trim() || short.value.trim()) && taken();
      slug.textContent = other ? t('« {call} » sert déjà à « {name} ».', { call: PROMPT_SIGN + slugNow(), name: other.name }) : '';
      short.closest('.pl-short').classList.toggle('bad', !!other);
    };
    short.oninput = paintSlug;
    short.onblur = () => { if (short.value.trim()) short.value = promptSlug(short.value); paintSlug(); };
    const paintHelp = () => {
      help.textContent = scope === 'all' ? t('Proposé dans les sessions de toutes vos organisations.')
        : scope === 'org' ? t('Proposé dans les sessions de {name}.', { name: x.org(c.orgId)?.name || '' })
        : t('Proposé seulement dans les sessions de l’espace « {name} ».', { name: c.spaceName || '' });
    };
    name.oninput = paintSlug;
    $('[data-slot=scope]', body).replaceWith(scopePicker(scope, v => { scope = v; paintHelp(); }));
    paintHelp(); paintSlug();
    foot.innerHTML = `<span class="grow"></span><button type="button" class="btn ghost" data-a="back">${t('Annuler')}</button><button type="button" class="btn accent" data-a="save">${x.ico('check')}<span>${t('Enregistrer')}</span></button>`;
    $('[data-a=back]', foot).onclick = list;
    const save = async () => {
      const item = { id: p?.id || x.uid(), name: name.value.replace(/\s+/g, ' ').trim(), text: area.value.trim(), ...(short.value.trim() ? { slug: promptSlug(short.value) } : {}) };
      if (!item.name) { name.focus(); return x.toast(t('Donnez un nom au prompt.'), 'info'); }
      if (taken()) { short.focus(); return x.toast(t('Ce nom court sert déjà : choisissez-en un autre.'), 'info'); }
      if (!item.text) { area.focus(); return x.toast(t('Le prompt est vide.'), 'info'); }
      const btn = $('[data-a=save]', foot); btn.disabled = true;
      try {
        if (p && p.scope !== scope) await saveShelf(c, p.scope, shelf(c, p.scope).filter(v => v.id !== p.id));   // moved: out of the old shelf first
        const cur = shelf(c, scope), i = cur.findIndex(v => v.id === item.id);
        await saveShelf(c, scope, i >= 0 ? cur.map(v => v.id === item.id ? item : v) : [...cur, item]);
        x.toast(t('« {name} » est dans la bibliothèque.', { name: item.name }), 'info', 'check-circle');
        q = ''; list();
      } catch (e) { btn.disabled = false; x.toast(e.message, 'error'); }
    };
    $('[data-a=save]', foot).onclick = save;
    area.onkeydown = e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); } };
    name.focus();
  };

  // Import: choose files, then see what they hold, pick the prompts and the shelf.
  const pickFile = () => {
    const input = x.h('<input type="file" accept=".json,.md,.markdown,.txt,application/json,text/markdown,text/plain" multiple hidden>');
    input.onchange = async () => {
      const found = [];
      for (const f of input.files) {
        try { found.push(...parsePromptFile(f.name, await f.text())); } catch (e) { x.toast(e.message, 'error'); }
      }
      input.remove();
      if (found.length) importView(found);
    };
    document.body.append(input); input.click();
    setTimeout(() => input.remove(), 60e3);
  };
  const importView = found => {
    const fromFile = found.some(p => p.scope && scopes.includes(p.scope));
    let target = fromFile ? 'file' : (hasSpace ? 'space' : 'org'), replace = true;
    const picked = new Set(found.map((_, i) => i));
    body.innerHTML = `<div class="field"><span class="field-label">${t('Prompts trouvés')}</span><div class="pl-import"></div></div>
      <div class="field"><span class="field-label">${t('Rangé dans')}</span><div data-slot="scope"></div></div>
      <div class="field" data-slot="replace"></div>`;
    const box = $('.pl-import', body);
    box.innerHTML = found.map((p, i) => `<label class="pl-imp"><input type="checkbox" data-i="${i}" checked><span><b></b><small></small></span></label>`).join('');
    $$('.pl-imp', box).forEach((row, i) => { $('b', row).textContent = found[i].name; $('small', row).textContent = found[i].text.replace(/\s+/g, ' ').slice(0, 140); });
    $$('input', box).forEach(cb => cb.onchange = () => { cb.checked ? picked.add(+cb.dataset.i) : picked.delete(+cb.dataset.i); paintBtn(); });
    const pick = scopePicker(target, v => { target = v; }, fromFile ? [{ value: 'file', label: t('Comme dans le fichier'), icon: 'file' }] : []);
    pick.classList.toggle('pl-seg-grid', fromFile);   // four long choices: two by two
    $('[data-slot=scope]', body).replaceWith(pick);
    $('[data-slot=replace]', body).replaceWith(x.toggle({ checked: replace, label: t('Remplacer les prompts de même nom'), sub: t('Sinon, un prompt dont le nom existe déjà sur l’étagère est laissé de côté.'), onChange: v => { replace = v; } }));
    foot.innerHTML = `<span class="grow"></span><button type="button" class="btn ghost" data-a="back">${t('Annuler')}</button><button type="button" class="btn accent" data-a="go">${x.ico('download-simple')}<span></span></button>`;
    const go = $('[data-a=go]', foot);
    const paintBtn = () => { $('span', go).textContent = t('Importer ({n})', { n: picked.size }); go.disabled = !picked.size; };
    paintBtn();
    $('[data-a=back]', foot).onclick = list;
    go.onclick = async () => {
      go.disabled = true;
      // Grouped by shelf: one save per shelf. A name already on the shelf is replaced (same id) or left out.
      const byShelf = new Map();
      for (const i of picked) {
        const p = found[i], scope = target === 'file' ? (scopes.includes(p.scope) ? p.scope : (hasSpace ? 'space' : 'org')) : target;
        if (!byShelf.has(scope)) byShelf.set(scope, []);
        byShelf.get(scope).push(p);
      }
      let added = 0, replaced = 0, skipped = 0;
      try {
        for (const [scope, incoming] of byShelf) {
          const cur = shelf(c, scope).map(v => ({ ...v }));
          for (const p of incoming) {
            const same = cur.find(v => v.name.toLowerCase() === p.name.toLowerCase());
            if (same && !replace) { skipped++; continue; }
            if (same) { same.text = p.text; if (p.slug) same.slug = p.slug; replaced++; } else { cur.push({ id: x.uid(), name: p.name, text: p.text, ...(p.slug ? { slug: p.slug } : {}) }); added++; }
          }
          await saveShelf(c, scope, cur);
        }
        x.toast(t('Import : {added} ajoutés, {replaced} remplacés, {skipped} laissés de côté.', { added, replaced, skipped }), 'info', 'check-circle');
        q = ''; list();
      } catch (e) { go.disabled = false; x.toast(e.message, 'error'); }
    };
  };

  list();
}

// ---------- MCP servers ----------

const MCP = { connected: ['ok', 'Connecté'], failed: ['bad', 'Échec'], 'needs-auth': ['warn', 'Connexion à faire'], pending: ['', 'Démarrage…'], disabled: ['', 'Coupé dans Claude Code'], off: ['', 'Coupé ici'] };
/** The servers Claude Code starts for an organization. `off`: the names that stay off there, changed in place. */
export function mcpEditor(o, off) {
  const el = x.h(`<div class="mcp"><p class="help">${t("Ces serveurs viennent de votre configuration Claude Code. Coupez ici ceux dont cette organisation n'a pas besoin : Claude répond plus vite et consomme moins de contexte.")}</p>
    <div class="mcp-list"><p class="mcp-load">${x.ico('circle-notch')} ${t('Démarrage des serveurs…')}</p></div>
    <button type="button" class="btn sm" data-a="again">${x.ico('arrow-clockwise')} <span>${t('Actualiser')}</span></button></div>`);
  const box = $('.mcp-list', el), again = $('[data-a=again]', el);
  const load = async () => {
    again.disabled = true;
    box.innerHTML = `<p class="mcp-load">${x.ico('circle-notch')} ${t('Démarrage des serveurs…')}</p>`;
    try {
      const list = await x.api('GET', `/api/orgs/${o.id}/mcp`);
      box.innerHTML = list.length ? '' : `<p class="mcp-load">${t('Aucun serveur MCP.')}</p>`;
      for (const m of list) {
        const [cls, label] = MCP[m.status] || ['', m.status];
        const name = m.name.replace(/^plugin:/, '').replace(/:/g, ' / ');
        const sub = () => off.includes(m.name) ? t('Coupé ici') : [t(m.status === 'off' ? 'Activé à la prochaine réponse' : label), m.tools ? (many(m.tools) ? t('{n} outils', { n: m.tools }) : t('{n} outil', { n: m.tools })) : ''].filter(Boolean).join(sep());
        const row = x.h(`<div class="mcp-row" data-s="${cls}"><i class="mcp-dot" aria-hidden="true"></i></div>`);
        const tg = x.toggle({ checked: !off.includes(m.name), label: name, sub: sub(), onChange: v => {
          if (v) off.splice(off.indexOf(m.name), 1); else off.push(m.name);
          const small = $('small', row); if (small) small.textContent = sub();
          row.classList.toggle('off', !v);
        } });
        row.classList.toggle('off', off.includes(m.name));
        if (m.error) row.dataset.tip = m.error;
        row.append(tg); box.append(row);
      }
    } catch (e) { box.innerHTML = `<p class="mcp-load">${x.ico('warning')} ${x.esc(e.message)}</p>`; }
    again.disabled = false;
  };
  again.onclick = load;
  load();
  return el;
}

// ---------- Skills of the organization ----------

/** Skills added to every session of an organization. Each change goes to the server at once (a copy of the skill), not with "Enregistrer". */
export function skillsEditor(o) {
  const el = x.h(`<div class="skills"><p class="help">${t("Ajoutez des skills à toutes les sessions de cette organisation, quel que soit son compte Claude. Chaque skill est copiée ici : elle reste disponible même si le compte d'origine change.")}</p>
    <p class="help">${t("Les changements s'appliquent aux prochaines sessions.")}</p>
    <div class="field"><span class="field-label">${t('Ajoutées')}</span><div class="skill-added mcp-list"></div></div>
    <div class="field"><span class="field-label">${t('Disponibles')}</span>
      <div class="search-wrap">${x.ico('magnifying-glass')}<input class="field-input" type="text" data-a="filter" placeholder="${t('Filtrer les skills…')}" aria-label="${t('Filtrer les skills…')}"></div>
      <div class="skill-avail mcp-list"></div></div>
    <div class="field"><span class="field-label">${t('Ajouter depuis un dossier…')}</span>
      <div class="skill-path"><input class="field-input" type="text" data-a="path" placeholder="${t('Dossier de la skill, par exemple ~/mes-skills/ma-skill')}" aria-label="${t('Dossier de la skill')}" spellcheck="false" autocomplete="off">
      <button type="button" class="btn sm" data-a="addpath">${x.ico('plus')} <span>${t('Ajouter')}</span></button></div></div></div>`);
  const added = $('.skill-added', el), avail = $('.skill-avail', el), filter = $('[data-a=filter]', el), pathIn = $('[data-a=path]', el);
  let data = { added: [], available: [] };
  const where = s => s.origin || x.shortPath?.(s.source) || s.source;
  const say = (text, icon = '') => `<p class="mcp-load">${icon ? x.ico(icon) + ' ' : ''}${x.esc(text)}</p>`;
  const act = async fn => {
    let ok = true;
    try { await fn(); } catch (e) { ok = false; x.toast(e.message, 'error'); }
    await load();
    return ok;
  };
  const addFrom = source => act(() => x.api('POST', `/api/orgs/${o.id}/skills`, { source }).then(r => { x.toast(t('Skill ajoutée : {name}', { name: r.skill.name }), 'info', 'check-circle'); }));
  const desc = s => `<small class="skill-desc">${x.esc(s.description || '')}</small>`;
  const paintAdded = () => {
    added.innerHTML = data.added.length ? '' : say(t('Aucune skill ajoutée.'));
    for (const s of data.added) {
      const row = x.h(`<div class="mcp-row skill-row"><div class="skill-main"><b class="skill-name">${x.esc(s.name)}</b>${desc(s)}
        <span class="skill-meta"><span class="skill-origin">${x.ico('folder-simple')}<bdi dir="ltr">${x.esc(where(s))}</bdi></span>${s.sourceChanged ? `<span class="skill-tag wait">${t('Modifiée à la source')}</span>` : ''}${s.sourceMissing ? `<span class="skill-tag bad">${t('Source introuvable')}</span>` : ''}</span></div>
        <div class="skill-acts"></div></div>`);
      const acts = $('.skill-acts', row);
      if (s.sourceChanged && !s.sourceMissing) {
        const b = x.h(`<button type="button" class="btn sm">${x.ico('arrow-clockwise')} <span>${t('Mettre à jour')}</span></button>`);
        b.onclick = () => { b.disabled = true; act(() => x.api('POST', `/api/orgs/${o.id}/skills/${encodeURIComponent(s.slug)}/update`).then(() => x.toast(t('Skill mise à jour : {name}', { name: s.name }), 'info', 'check-circle'))); };
        acts.append(b);
      }
      const rm = x.h(`<button type="button" class="btn sm danger" aria-label="${t('Retirer')} ${x.esc(s.name)}">${x.ico('trash')} <span>${t('Retirer')}</span></button>`);
      rm.onclick = async () => {
        if (!(await x.confirmBox({ title: t('Retirer « {name} » ?', { name: s.name }), text: t("Cela retire seulement la copie de cette organisation. La skill d'origine reste en place."), ok: t('Retirer'), danger: true, icon: 'trash' }))) return;
        act(() => x.api('DELETE', `/api/orgs/${o.id}/skills/${encodeURIComponent(s.slug)}`));
      };
      acts.append(rm); added.append(row);
    }
  };
  const paintAvail = () => {
    const q = filter.value.trim().toLowerCase();
    const list = data.available.filter(s => !q || `${s.name} ${s.description} ${s.origin}`.toLowerCase().includes(q));
    avail.innerHTML = list.length ? '' : say(data.available.length ? t('Aucun résultat.') : t('Aucune skill trouvée.'));
    let last = null;
    for (const s of list) {
      if (s.origin !== last) { last = s.origin; avail.append(x.h(`<h4 class="skill-group">${x.ico('folder-simple')} <bdi dir="ltr">${x.esc(s.origin)}</bdi></h4>`)); }
      const row = x.h(`<div class="mcp-row skill-row"><div class="skill-main"><b class="skill-name">${x.esc(s.name)}</b>${desc(s)}</div><div class="skill-acts"></div></div>`);
      const b = x.h(`<button type="button" class="btn sm" aria-label="${t('Ajouter')} ${x.esc(s.name)}">${x.ico('plus')} <span>${t('Ajouter')}</span></button>`);
      b.onclick = () => { b.disabled = true; addFrom(s.source); };
      $('.skill-acts', row).append(b); avail.append(row);
    }
  };
  async function load() {
    try { data = await x.api('GET', `/api/orgs/${o.id}/skills`); }
    catch (e) { added.innerHTML = say(e.message, 'warning'); return; }
    paintAdded(); paintAvail();
  }
  filter.oninput = paintAvail;
  const addPath = async () => { const v = pathIn.value.trim(); if (v && await addFrom(v)) pathIn.value = ''; };
  $('[data-a=addpath]', el).onclick = addPath;
  pathIn.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); addPath(); } };
  added.innerHTML = say(t('Chargement…'), 'circle-notch'); avail.innerHTML = '';
  load();
  return el;
}
