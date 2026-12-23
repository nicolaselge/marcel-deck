// Marcel Deck — settings by level: application > organization > space > session.
// A level that leaves a setting empty takes it from the level above; the most specific level wins (server/levels.mjs).
// This module draws the inherited fields: each one shows what the level above gives, and can take it back.
// app.js passes its helpers in `x` (no globals shared between modules).

import { t, many, sep } from './i18n.js';

let x;
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

export function initLevels(helpers) { x = helpers; }

export const LEVEL_NAMES = () => ({ app: t('Application'), org: t('Organisation'), space: t('Espace'), env: t('Environnement'), session: t('Session') });
const LEVEL_ICONS = { app: 'app-window', org: 'buildings', space: 'squares-four', env: 'traffic-signal', session: 'chat-circle' };

/** The environment a session chose, from those of its organization. */
export const envOf = (org, session) => (session?.envId && org?.envs?.find(e => e.id === session.envId)) || null;
/** The levels above or at a place, most specific first: [{ lvl, obj }]. Missing levels are skipped. */
export function chainOf({ session, env, space, org } = {}) {
  const e = env === undefined ? envOf(org, session) : env;
  return [['session', session], ['env', e], ['space', space], ['org', org], ['app', x.state.app || {}]].filter(([, o]) => o).map(([lvl, obj]) => ({ lvl, obj }));
}
/** The value of `key` from the first level of `chain` that sets it: { value, lvl } (lvl null: nothing set). */
export function pickFrom(chain, key) {
  for (const { lvl, obj } of chain) {
    const v = obj?.[key];
    if (v !== undefined && v !== null && v !== '') return { value: v, lvl };
  }
  return { value: undefined, lvl: null };
}
export const valueOf = (chain, key) => pickFrom(chain, key).value;

/** The tools of the levels of `chain` merged, from the application down. */
export function mergedTools(chain) {
  const out = { mcp: {}, plugins: {}, skills: {}, from: { mcp: {}, plugins: {}, skills: {} } };
  for (const { lvl, obj } of [...chain].reverse()) {
    const tl = obj?.tools;
    if (!tl) continue;
    for (const k of ['mcp', 'plugins', 'skills']) for (const [n, v] of Object.entries(tl[k] || {})) { out[k][n] = v; out.from[k][n] = lvl; }
    for (const k of ['connectors', 'bundled']) if (typeof tl[k] === 'boolean') { out[k] = tl[k]; out.from[k] = lvl; }
  }
  return out;
}

const fromTag = lvl => lvl ? LEVEL_NAMES()[lvl] : t('Par défaut');

// ---------- Fields ----------

/** The first option of a field below the application: what the level above gives, and from where. */
const inheritOption = (label, lvl, icon = 'ph ph-arrow-bend-left-up') => ({ value: '', label: t('Hérité · {value}', { value: label }), sub: fromTag(lvl), icon });

export const ANSWER_STYLES = () => [
  { value: 'standard', label: t('Standard'), icon: 'ph ph-chat-text' },
  { value: 'concise', label: t('Concis'), icon: 'ph ph-text-align-left' },
  { value: 'synthesis', label: t('Synthèse'), icon: 'ph ph-list-checks' },
  { value: 'detailed', label: t('Détaillé'), icon: 'ph ph-article' },
  { value: 'custom', label: t('Personnalisé'), icon: 'ph ph-pencil-simple-line' },
];
const styleLabel = v => (ANSWER_STYLES().find(s => s.value === v) || ANSWER_STYLES()[0]).label;
const langLabel = v => !v || v === 'auto' ? t('Votre langue') : (x.CLAUDE_LANGS().find(l => l.value === v)?.label || v);

/**
 * The Claude settings of one level: model, effort, permissions, language, answer style.
 * draft: the level's own values (changed in place). above: the chain of the levels above ([] for the application).
 * keys: the fields to show.
 */
export function claudeFields({ draft, above, orgId, keys = ['model', 'effort', 'permissionMode', 'claudeLang', 'answer'] }) {
  const top = !above.length;
  const el = x.h('<div class="lv-fields"></div>');
  const field = (label, icon) => { const f = x.h(`<div class="field"><span class="field-label">${x.ico(icon)}<span>${x.esc(label)}</span></span></div>`); el.append(f); return f; };

  if (keys.includes('model')) {
    const inh = pickFrom(above, 'model');
    const opts = list => {
      const base = x.modelOptions(list, draft.model || '');
      if (top) return base;
      return [inheritOption(inh.value ? x.modelName(orgId, inh.value) : x.modelName(orgId, ''), inh.lvl, 'ph ph-cpu'), ...base.filter(o => o.heading || o.value !== '')];
    };
    const dd = x.dropdown({ value: draft.model || '', options: opts(x.modelsNow(orgId)), label: t('Modèle'), className: 'full', onChange: v => { draft.model = v; } });
    x.loadModels(orgId).then(list => dd.setOptions(opts(list)));
    field(t('Modèle'), 'cpu').append(dd);
  }
  if (keys.includes('effort')) {
    const inh = pickFrom(above, 'effort');
    field(t('Effort'), 'gauge').append(x.effortMeter({ value: draft.effort || '', onChange: v => { draft.effort = v; },
      first: top ? null : { label: t('Hérité'), sub: t('{level} : {value}', { level: fromTag(inh.lvl), value: x.effortLabel(inh.value) }) } }));
  }
  if (keys.includes('permissionMode')) {
    const inh = pickFrom(above, 'permissionMode');
    const modes = x.MODES;
    const cur = m => modes.find(o => o.value === (m || 'default'));
    const opts = top ? modes : [inheritOption(cur(inh.value).label, inh.lvl, cur(inh.value).icon), ...modes];
    field(t('Permissions'), 'shield-check').append(x.dropdown({ value: draft.permissionMode || (top ? 'default' : ''), options: opts, label: t('Permissions'), className: 'full', onChange: v => { draft.permissionMode = v; } }));
  }
  if (keys.includes('claudeLang')) {
    const inh = pickFrom(above, 'claudeLang');
    const langs = x.CLAUDE_LANGS().map(l => l.value === '' ? { ...l, value: 'auto' } : l);
    const opts = top ? langs : [inheritOption(langLabel(inh.value), inh.lvl, 'ph ph-translate'), ...langs];
    const v = draft.claudeLang || (top ? 'auto' : '');
    field(t('Langue de Claude'), 'translate').append(x.dropdown({ value: v, options: opts, label: t('Langue de Claude'), className: 'full', onChange: v => { draft.claudeLang = v; } }));
  }
  if (keys.includes('answer')) {
    const inh = pickFrom(above, 'answer');
    const f = field(t('Style des réponses'), 'chat-text');
    const opts = top ? ANSWER_STYLES() : [inheritOption(styleLabel(inh.value?.style), inh.lvl, 'ph ph-chat-text'), ...ANSWER_STYLES()];
    const text = x.h(`<textarea class="field-input context-input" rows="4" placeholder="${x.esc(t('Par exemple : réponds en trois phrases au plus, avec un exemple'))}" aria-label="${x.esc(t('Style personnalisé'))}"></textarea>`);
    text.value = draft.answer?.text || '';
    const paint = () => { text.hidden = draft.answer?.style !== 'custom'; };
    text.oninput = () => { draft.answer = { style: 'custom', text: text.value }; };
    f.append(x.dropdown({ value: draft.answer?.style || (top ? 'standard' : ''), options: opts, label: t('Style des réponses'), className: 'full',
      onChange: v => { draft.answer = v ? { style: v, ...(v === 'custom' ? { text: text.value } : {}) } : null; paint(); if (v === 'custom') text.focus(); } }), text);
    paint();
  }
  return el;
}

/** The view of the conversations: all of it, or the messages only. '' = inherited. */
export function viewField({ draft, above }) {
  const top = !above.length, inh = pickFrom(above, 'lightView');
  const opts = [...(top ? [] : [{ value: '', label: t('Hérité') }]), { value: 'all', label: t('Tout') }, { value: 'light', label: t('Messages') }];
  const v = draft.lightView === true ? 'light' : draft.lightView === false ? 'all' : top ? 'all' : '';
  const f = x.h(`<div class="field"><span class="field-label">${x.ico('eye')}<span>${t('Affichage des conversations')}</span></span><div data-slot="seg"></div>${top ? '' : `<span class="lv-from">${x.ico('arrow-bend-left-up')}<span></span></span>`}</div>`);
  $('[data-slot=seg]', f).replaceWith(x.segmented({ value: v, options: opts, label: t('Affichage des conversations'), onChange: v => { draft.lightView = v === '' ? null : v === 'light'; } }));
  const from = $('.lv-from span', f);
  if (from) from.textContent = `${fromTag(inh.lvl)} · ${inh.value ? t('Messages') : t('Tout')}`;
  return f;
}

/** What a level sends to the server for the fields of claudeFields and viewField: '' and null go back to inheriting. */
export function levelPatch(draft) {
  const out = {};
  for (const k of ['model', 'effort', 'permissionMode', 'claudeLang']) if (k in draft) out[k] = draft[k] || null;
  if ('answer' in draft) out.answer = draft.answer?.style ? draft.answer : null;
  if ('lightView' in draft) out.lightView = typeof draft.lightView === 'boolean' ? draft.lightView : null;
  if ('privacy' in draft) out.privacy = draft.privacy || null;
  if ('tools' in draft) out.tools = draft.tools;
  // A secret the user did not retype goes without its value: the server keeps the one it has.
  if ('vars' in draft) out.vars = draft.vars?.length ? draft.vars.filter(v => v.name).map(v => ({ name: v.name, ...(v.secret ? { secret: true } : {}), ...(v.value !== undefined ? { value: v.value } : {}) })) : null;
  return out;
}

// ---------- Variables ----------

/** Variables the deck writes itself in a message: $DATE, $SESSION… (web/app.js fills them). */
export const BUILTIN_VARS = () => [
  ['DATE', t('Date du jour')], ['HEURE', t('Heure')], ['SESSION', t('Titre de la session')], ['ESPACE', t("Nom de l'espace")],
  ['ORGANISATION', t("Nom de l'organisation")], ['DOSSIER', t('Dossier de la session')], ['BRANCHE', t('Branche Git')], ['ENVIRONNEMENT', t('Environnement de la session')],
];
const RESERVED = /^(PATH|HOME|SHELL|USER|LOGNAME|PWD|TMPDIR|TERM|LANG|LC_\w*|(CLAUDE|ANTHROPIC|NODE|NPM|DECK|MARCEL|LD|DYLD|SSH|GIT)_\w*)$/;
const cleanVarName = v => String(v).toUpperCase().replace(/[^A-Z0-9_]/g, '_').replace(/^[^A-Z]+/, '').slice(0, 40);
/** The variables of a chain merged: name -> { value, secret, set, lvl }, the most specific level winning. */
export function varsFrom(chain) {
  const out = new Map();
  for (const { lvl, obj } of [...chain].reverse()) for (const v of obj?.vars || []) out.set(v.name, { ...v, lvl });
  return out;
}
/** A draft of the variables of a level: secrets come without their value (undefined: keep it). */
export const varsDraft = list => (list || []).map(v => v.secret ? { name: v.name, secret: true, set: !!v.set } : { name: v.name, value: v.value ?? '' });

/**
 * The variables of one level: a name, a value, a lock for a secret. `list` (a draft) changes in place.
 * `above`: the chain over this level; its variables show below, and one tap overrides one of them here.
 */
export function varsEditor({ list, above = [], onChange = () => {} }) {
  const el = x.h(`<div class="vars-ed"><div class="vars-own"></div><button type="button" class="btn ghost sm vars-add">${x.ico('plus')} <span>${t('Variable')}</span></button><div class="vars-inh"></div></div>`);
  const own = $('.vars-own', el), inh = $('.vars-inh', el);
  const taken = (name, me) => list.some(v => v !== me && v.name === name);
  const paint = () => {
    own.innerHTML = '';
    for (const v of list) own.append(row(v));
    const up = [...varsFrom(above)].filter(([n]) => !list.some(v => v.name === n));
    inh.innerHTML = up.length ? `<h4 class="vars-h">${x.ico('arrow-bend-left-up')}<span>${t('Hérités')}</span></h4>` : '';
    for (const [name, v] of up) {
      const r = x.h(`<div class="var-row inherited"><code class="var-n">$${x.esc(name)}</code><span class="var-v">${v.secret ? `${x.ico('lock-simple')} ••••••` : x.esc(v.value || '')}</span><span class="lv-from">${x.esc(LEVEL_NAMES()[v.lvl] || '')}</span>
        <button type="button" class="ibtn sm" aria-label="${x.esc(t('Remplacer ici : {name}', { name }))}" data-tip="${x.esc(t('Remplacer ici'))}">${x.ico('pencil-simple')}</button></div>`);
      $('button', r).onclick = () => { list.push(v.secret ? { name, secret: true, value: '' } : { name, value: v.value || '' }); onChange(); paint(); own.lastChild?.querySelector('.var-v')?.focus(); };
      inh.append(r);
    }
    onChange();
  };
  function row(v) {
    const kept = v.secret && v.value === undefined && v.set;
    const r = x.h(`<div class="var-row${v.secret ? ' secret' : ''}">
      <span class="var-name"><b aria-hidden="true">$</b><input class="field-input mono var-n" maxlength="40" spellcheck="false" autocapitalize="characters" autocomplete="off" placeholder="${t('NOM')}" aria-label="${t('Nom de la variable')}"></span>
      <input class="field-input var-v${v.secret ? ' mono' : ''}" type="${v.secret ? 'password' : 'text'}" autocomplete="off" spellcheck="false" maxlength="4000" placeholder="${kept ? '••••••' : t('Valeur')}" aria-label="${t('Valeur')}">
      <button type="button" class="ibtn sm var-lock" aria-pressed="${!!v.secret}" aria-label="${t('Secrète')}" data-tip="${v.secret ? t('Secrète : Claude connaît son nom, jamais sa valeur') : t('Rendre secrète')}">${x.ico(v.secret ? 'lock-simple' : 'lock-simple-open')}</button>
      <button type="button" class="ibtn sm var-del" aria-label="${t('Supprimer')}" data-tip="${t('Supprimer')}">${x.ico('x')}</button></div>`);
    const n = $('.var-n', r), val = $('.var-v', r);
    n.value = v.name; if (!kept) val.value = v.value ?? '';
    n.oninput = () => { const c = cleanVarName(n.value); if (c !== n.value) n.value = c; v.name = c; r.classList.toggle('bad', !!c && (RESERVED.test(c) || BUILTIN_VARS().some(([b]) => b === c) || taken(c, v))); onChange(); };
    val.oninput = () => { v.value = val.value; onChange(); };
    $('.var-lock', r).onclick = () => { v.secret = !v.secret; if (!v.secret && v.value === undefined) v.value = ''; delete v.set; paint(); };
    $('.var-del', r).onclick = () => { list.splice(list.indexOf(v), 1); paint(); };
    return r;
  }
  $('.vars-add', el).onclick = () => { list.push({ name: '', value: '' }); paint(); own.lastChild?.querySelector('.var-n')?.focus(); };
  paint();
  return el;
}
/** The variables, folded: the count of this level's own. */
export function varsDisclosure(opts) {
  const el = x.h(`<div class="field lv-tools"><button type="button" class="lv-open" aria-expanded="false">${x.ico('brackets-curly')}<span class="field-label">${t('Variables')}</span><span class="lv-count"></span>${x.ico('caret-down')}</button><div class="lv-tools-body" hidden></div></div>`);
  const count = () => { const n = opts.list.filter(v => v.name).length; $('.lv-count', el).textContent = n ? (many(n) ? t('{n} variables', { n }) : t('{n} variable', { n })) : t('Héritées'); };
  count();
  const btn = $('.lv-open', el), body = $('.lv-tools-body', el);
  btn.onclick = () => {
    const open = body.hidden;
    body.hidden = !open; btn.setAttribute('aria-expanded', open);
    if (open && !body.firstChild) body.append(varsEditor({ ...opts, onChange: count }));
  };
  return el;
}

// ---------- Environments ----------

export const ENV_COLORS = ['green', 'blue', 'violet', 'amber', 'red', 'gray'];
const COLOR_NAMES = () => ({ green: t('Vert'), blue: t('Bleu'), violet: t('Violet'), amber: t('Ambre'), red: t('Rouge'), gray: t('Gris') });
/** A draft of the environments of an organization. */
export const envsDraft = list => (list || []).map(e => ({ id: e.id, name: e.name, color: e.color, confirm: !!e.confirm, model: e.model, effort: e.effort, permissionMode: e.permissionMode, vars: varsDraft(e.vars) }));
/** What goes to the server for the environments of a draft. */
export const envsPatch = list => list.filter(e => e.name.trim()).map(e => ({ id: e.id, name: e.name.trim(), color: e.color, confirm: !!e.confirm, ...levelPatch({ model: e.model, effort: e.effort, permissionMode: e.permissionMode, vars: e.vars }) }));

/** The environments of an organization (Dev, Staging, Prod…): one card each. `list` (a draft) changes in place. */
export function envsEditor({ list, org }) {
  const el = x.h(`<div class="envs-ed"><div class="envs-list"></div><button type="button" class="btn vars-add">${x.ico('plus')} <span>${t('Environnement')}</span></button></div>`);
  const box = $('.envs-list', el);
  const above = chainOf({ org });
  const paint = () => { box.innerHTML = ''; for (const e of list) box.append(card(e)); };
  function card(e) {
    const c = x.h(`<section class="env-card" data-color="${e.color}">
      <div class="env-head"><span class="env-dot" aria-hidden="true"></span><input class="field-input env-name" maxlength="40" placeholder="${t('Nom')}" aria-label="${t("Nom de l'environnement")}">
        <span class="env-colors" role="radiogroup" aria-label="${t('Couleur')}">${ENV_COLORS.map(k => `<button type="button" role="radio" class="env-c" data-c="${k}" aria-checked="${k === e.color}" aria-label="${COLOR_NAMES()[k]}" data-tip="${COLOR_NAMES()[k]}"></button>`).join('')}</span>
        <button type="button" class="ibtn sm env-del" aria-label="${t('Supprimer')}" data-tip="${t('Supprimer')}">${x.ico('trash')}</button></div>
      <div data-slot="confirm"></div><div data-slot="claude"></div><div data-slot="vars"></div></section>`);
    const name = $('.env-name', c); name.value = e.name;
    name.oninput = () => { e.name = name.value; };
    for (const b of c.querySelectorAll('.env-c')) b.onclick = () => { e.color = b.dataset.c; c.dataset.color = e.color; for (const o of c.querySelectorAll('.env-c')) o.setAttribute('aria-checked', o === b); };
    $('.env-del', c).onclick = () => { list.splice(list.indexOf(e), 1); paint(); };
    $('[data-slot=confirm]', c).replaceWith(x.toggle({ checked: e.confirm, label: t('Confirmer chaque envoi'), onChange: v => { e.confirm = v; } }));
    $('[data-slot=claude]', c).replaceWith(claudeFields({ draft: e, above, orgId: org.id, keys: ['model', 'effort', 'permissionMode'] }));
    $('[data-slot=vars]', c).replaceWith(varsDisclosure({ list: e.vars, above }));
    return c;
  }
  $('.vars-add', el).onclick = () => { list.push({ id: '', name: '', color: ENV_COLORS[list.length % ENV_COLORS.length], confirm: false, vars: [] }); paint(); box.lastChild?.querySelector('.env-name')?.focus(); };
  paint();
  return el;
}

// ---------- Tools sent to Claude ----------

const MCP_STATE = { connected: t('Connecté'), failed: t('Échec'), 'needs-auth': t('Connexion à faire'), pending: t('Démarrage…'), disabled: t('Coupé dans Claude Code') };
const inventories = new Map();   // orgId:space -> Promise of { mcp, plugins, skills }
export function loadTools(orgId, spaceId = '', fresh = false) {
  const k = `${orgId}:${spaceId}`;
  if (fresh || !inventories.has(k)) {
    const p = x.api('GET', `/api/orgs/${orgId}/tools?space=${encodeURIComponent(spaceId)}`);
    p.catch(() => inventories.delete(k));
    inventories.set(k, p);
  }
  return inventories.get(k);
}

/**
 * The tools Claude loads, for one level. own: the level's tools (changed in place, a name left out inherits).
 * above: the chain of the levels above ([] for the application). Each row: inherit, on, (name only,) off.
 */
export function toolsEditor({ orgId, spaceId = '', own, above, onChange }) {
  const top = !above.length;
  for (const k of ['mcp', 'plugins', 'skills']) own[k] ||= {};
  const up = mergedTools(above);
  const el = x.h(`<div class="tools">
    <div class="tools-head"><div data-slot="tabs"></div>
      <div class="search-wrap">${x.ico('magnifying-glass')}<input class="field-input" type="search" data-a="filter" placeholder="${x.esc(t('Filtrer…'))}" aria-label="${x.esc(t('Filtrer…'))}"></div>
      <button type="button" class="ibtn sm" data-a="again" aria-label="${x.esc(t('Actualiser'))}" data-tip="${x.esc(t('Actualiser'))}">${x.ico('arrow-clockwise')}</button></div>
    <div class="tools-sum" aria-live="polite"></div>
    <div class="mcp-list tools-list"><p class="mcp-load">${x.ico('circle-notch')} ${t('Chargement…')}</p></div></div>`);
  const list = $('.tools-list', el), filter = $('[data-a=filter]', el), sum = $('.tools-sum', el);
  let data = null, tab = 'mcp';

  // The value of a row: own (this level), else above, else the default of Claude Code.
  const states = kind => kind === 'skills' ? ['on', 'name-only', 'off'] : [true, false];
  const ownOf = (kind, name) => kind === 'connectors' || kind === 'bundled' ? own[kind] : own[kind][name];
  const upOf = (kind, name) => kind === 'connectors' || kind === 'bundled' ? { v: up[kind], lvl: up.from[kind] } : { v: up[kind][name], lvl: up.from[kind][name] };
  const def = (kind, item) => kind === 'skills' ? 'on' : kind === 'plugins' ? !!item?.enabled : kind === 'mcp' ? item?.status !== 'disabled' : true;
  const effective = (kind, name, item) => ownOf(kind, name) ?? upOf(kind, name).v ?? def(kind, item);
  const setOwn = (kind, name, v) => {
    if (kind === 'connectors' || kind === 'bundled') { if (v === undefined) delete own[kind]; else own[kind] = v; onChange?.(); return; }
    if (v === undefined) delete own[kind][name]; else own[kind][name] = v;
    onChange?.();
  };
  const isOff = v => v === false || v === 'off';
  const label = v => v === 'name-only' ? t('Nom seul') : isOff(v) ? t('Coupé') : t('Activé');

  /** The control of one row: inherit (below the application), then each state. */
  function tri(kind, name, item, onPaint) {
    const box = x.h(`<div class="lv-tri" role="radiogroup" aria-label="${x.esc(name)}"></div>`);
    const opts = [...(top ? [] : [{ v: undefined, icon: 'arrow-bend-left-up', tip: () => { const u = upOf(kind, name); return t('Hérité · {value}', { value: `${label(u.v ?? def(kind, item))} (${fromTag(u.lvl)})` }); } }]),
      ...states(kind).map(v => ({ v, icon: v === 'name-only' ? 'text-aa' : isOff(v) ? 'prohibit' : 'check', tip: () => label(v) }))];
    const paint = () => {
      const cur = ownOf(kind, name);
      $$('button', box).forEach((b, i) => {
        const o = opts[i], on = top ? (o.v === (cur ?? def(kind, item))) : o.v === cur;
        b.classList.toggle('on', on); b.setAttribute('aria-checked', on); b.tabIndex = on ? 0 : -1; b.dataset.tip = o.tip();
        b.setAttribute('aria-label', o.tip());
      });
      onPaint?.();
    };
    for (const o of opts) {
      const b = x.h(`<button type="button" role="radio" data-v="${String(o.v)}">${x.ico(o.icon)}</button>`);
      // At the top, the default of Claude Code is not written: the setting stays empty.
      b.onclick = () => { setOwn(kind, name, top && o.v === def(kind, item) ? undefined : o.v); paint(); paintSum(); };
      box.append(b);
    }
    box.addEventListener('keydown', e => {
      const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (!d) return;
      e.preventDefault();
      const bs = $$('button', box), i = bs.findIndex(b => b.classList.contains('on'));
      const b = bs[(i + d + bs.length) % bs.length]; b.click(); b.focus();
    });
    paint();
    return box;
  }
  function row(kind, name, title, sub, item) {
    const r = x.h(`<div class="mcp-row tool-row"><i class="mcp-dot" aria-hidden="true"></i><div class="tool-main"><b><bdi dir="ltr"></bdi></b><small></small></div></div>`);
    $('bdi', r).textContent = title;
    const small = $('small', r);
    const paint = () => {
      const v = effective(kind, name, item);
      r.dataset.s = isOff(v) ? '' : v === 'name-only' ? 'warn' : (item?.status === 'failed' ? 'bad' : item?.status === 'needs-auth' ? 'warn' : 'ok');
      r.classList.toggle('off', isOff(v));
      small.textContent = sub || '';
    };
    r.append(tri(kind, name, item, paint));
    if (item?.error) r.dataset.tip = item.error;
    return r;
  }

  const TABS = () => [
    { value: 'mcp', label: t('MCP'), icon: 'plugs' },
    { value: 'plugins', label: t('Plugins'), icon: 'puzzle-piece' },
    { value: 'skills', label: t('Skills'), icon: 'lightning' },
  ];
  $('[data-slot=tabs]', el).replaceWith(x.segmented({ value: tab, options: TABS(), label: t('Outils'), onChange: v => { tab = v; paint(); } }));

  function paintSum() {
    if (!data) return;
    const n = kind => (data[kind] || []).filter(i => isOff(effective(kind, i.name ?? i.id, i))).length;
    const parts = [['mcp', t('MCP')], ['plugins', t('Plugins')], ['skills', t('Skills')]].map(([k, l]) => n(k) ? `${l} ${n(k)}` : '').filter(Boolean);
    sum.textContent = parts.length ? t('Coupés : {list}', { list: parts.join(sep()) }) : '';
  }
  function paint() {
    if (!data) return;
    const q = filter.value.trim().toLowerCase(), match = s => !q || s.toLowerCase().includes(q);
    list.innerHTML = '';
    if (tab === 'mcp') {
      list.append(row('connectors', '', t('Connecteurs claude.ai'), t('Tous'), null));
      const items = data.mcp.filter(m => match(m.name));
      for (const m of items) list.append(row('mcp', m.name, m.name.replace(/^plugin:/, '').replace(/:/g, ' / '),
        [MCP_STATE[m.status] || m.status, m.tools ? (many(m.tools) ? t('{n} outils', { n: m.tools }) : t('{n} outil', { n: m.tools })) : ''].filter(Boolean).join(sep()), m));
      if (!items.length) list.append(x.h(`<p class="mcp-load">${x.esc(data.mcp.length ? t('Aucun résultat.') : t('Aucun serveur MCP.'))}</p>`));
    } else if (tab === 'plugins') {
      const items = data.plugins.filter(p => match(p.id));
      for (const p of items) list.append(row('plugins', p.id, p.id.replace(/@.*$/, ''), [p.id.split('@')[1], p.version].filter(Boolean).join(sep()), p));
      if (!items.length) list.append(x.h(`<p class="mcp-load">${x.esc(data.plugins.length ? t('Aucun résultat.') : t('Aucun plugin installé.'))}</p>`));
    } else {
      list.append(row('bundled', '', t('Skills intégrées à Claude Code'), t('Toutes'), null));
      const items = data.skills.filter(s => match(`${s.name} ${s.desc}`));
      for (const s of items) list.append(row('skills', s.name, s.name, s.desc, s));
      if (!items.length) list.append(x.h(`<p class="mcp-load">${x.esc(data.skills.length ? t('Aucun résultat.') : t('Aucune skill trouvée.'))}</p>`));
    }
    paintSum();
  }
  const load = async fresh => {
    list.innerHTML = `<p class="mcp-load">${x.ico('circle-notch')} ${t('Chargement…')}</p>`;
    try { data = await loadTools(orgId, spaceId, fresh); paint(); }
    catch (e) { list.innerHTML = `<p class="mcp-load">${x.ico('warning')} ${x.esc(e.message)}</p>`; }
  };
  filter.oninput = paint;
  $('[data-a=again]', el).onclick = () => load(true);
  load(false);
  return el;
}

/** A tools editor that opens on demand: reading the tools starts Claude Code, a few seconds. */
export function toolsDisclosure(opts) {
  const el = x.h(`<div class="field lv-tools"><button type="button" class="lv-open" aria-expanded="false">${x.ico('plugs')}<span class="field-label">${t('Outils')}</span><span class="lv-count"></span>${x.ico('caret-down')}</button><div class="lv-tools-body" hidden></div></div>`);
  const count = () => {
    const n = ['mcp', 'plugins', 'skills'].reduce((s, k) => s + Object.keys(opts.own[k] || {}).length, 0) + ['connectors', 'bundled'].filter(k => typeof opts.own[k] === 'boolean').length;
    $('.lv-count', el).textContent = n ? (many(n) ? t('{n} réglages', { n }) : t('{n} réglage', { n })) : t('Hérités');
  };
  count();
  const btn = $('.lv-open', el), body = $('.lv-tools-body', el);
  btn.onclick = () => {
    const open = body.hidden;
    body.hidden = !open; btn.setAttribute('aria-expanded', open);
    if (open && !body.firstChild) body.append(toolsEditor({ ...opts, onChange: count }));
  };
  return el;
}
