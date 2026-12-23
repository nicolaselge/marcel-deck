// Marcel Deck — local models (server/local): the "Modèles locaux" tab of the application settings, and the voice
// dictation of the composer (the microphone button).
// app.js passes its helpers in `x` (no globals shared between modules). The server pushes { type: 'local' } (a download
// moved, an engine started or stopped) and { type: 'dictate.*' } (the text of the voice) through the WebSocket.

import { t, locale, many, LANGS, lang } from './i18n.js';

let x;
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

export function initLocal(helpers) { x = helpers; }

// ---------- Words and numbers ----------

const GB = 1024 ** 3, MB = 1024 ** 2;
const nf = (n, d = 1) => Number(n).toLocaleString(locale(), { maximumFractionDigits: d });
const bytes = n => n >= GB ? t('{n} Go', { n: nf(n / GB, n / GB >= 10 ? 0 : 1) }) : t('{n} Mo', { n: nf(n / MB, 0) });
const nb = v => v >= 1 ? t('{n} Md', { n: nf(v, v >= 10 ? 0 : 1) }) : t('{n} M', { n: nf(v * 1000, 0) });
const paramsOf = p => !p ? '' : p.active ? t('{total} dont {active} actifs', { total: nb(p.total), active: nb(p.active) }) : nb(p.total);
const ctxOf = n => n >= 1048576 ? `${nf(n / 1048576, 0)} M` : `${Math.round(n / 1024)} K`;
const sizeOf = m => m.size ?? (m.files || []).reduce((n, f) => n + (f.size || 0), 0);

const ROLES = ['chat', 'small', 'embed', 'voice'];
const ROLE_NAMES = () => ({ chat: t('Discussion'), small: t('Petit'), embed: t('Recherche'), voice: t('Voix') });
const ROLE_ICONS = { chat: 'chat-circle-text', small: 'lightning', embed: 'magnifying-glass', voice: 'microphone' };
const FIT_NAMES = () => ({ ideal: t('Idéal'), ok: t('Convient'), tight: t('Juste'), 'too-big': t('Trop lourd') });
const TAGS = () => ({
  fast: t('Rapide'), multilingual: t('Multilingue'), light: t('Léger'), shallow: t('Réflexion légère'), 'long-context': t('Long contexte'),
  reasoning: t('Raisonnement'), writing: t('Rédaction'), tools: t('Outils'), code: t('Code'), heavy: t('Lourd'), slow: t('Lent'),
  'english-first': t('Surtout anglais'), accurate: t('Précis'), approximate: t('Approximatif'),
});
const LIMIT_TAGS = new Set(['shallow', 'heavy', 'slow', 'english-first', 'approximate']);
const tagLabel = k => TAGS()[k] || k;
const debounce = (fn, ms) => { let id; return (...a) => { clearTimeout(id); id = setTimeout(() => fn(...a), ms); }; };

// ---------- State of the tab ----------

let data = null;          // the last answer of GET /api/local
let pane = null;          // the root of the tab, while it is on screen
let parts = null;         // its sections, drawn again when the data changes
let filter = 'all';
const adv = { open: false };

const fail = e => x.toast(e.message, 'error');
const downloadOf = id => (data?.downloads || []).find(d => d.id === id);
const activeIds = () => new Set(Object.values(data?.roles || {}).filter(Boolean));

async function load() {
  data = await x.api('GET', '/api/local');
  return data;
}
const refresh = debounce(async () => {
  if (!pane?.isConnected) { pane = null; return; }
  try { await load(); paint(); } catch { /* the next message tries again */ }
}, 300);

/** A download or an engine changed. A progress alone moves its bar; anything else reads the state again. */
export function onLocal(msg) {
  if (msg.download) {
    const d = msg.download;
    offerProgress(d);
    if (!data) { if (pane?.isConnected) refresh(); return; }
    const list = data.downloads || (data.downloads = []);
    const at = list.findIndex(j => j.id === d.id), before = list[at];
    if (at >= 0) list[at] = d; else list.push(d);
    if (!pane?.isConnected) return;
    if (!before || before.state !== d.state) refresh();
    else $$(`[data-dl="${CSS.escape(d.id)}"]`, pane).forEach(el => paintProgress(el, d));
    return;
  }
  if (pane?.isConnected) refresh();
}

// ---------- The tab ----------

export function localPane() {
  const root = x.h('<div class="lm"><p class="help lm-load">' + x.esc(t('Chargement…')) + '</p></div>');
  pane = root; parts = null;
  load().then(() => { if (root.isConnected || pane === root) build(root); }).catch(e => { root.innerHTML = `<p class="help">${x.esc(e.message)}</p>`; });
  return root;
}

function build(root) {
  root.replaceChildren();
  parts = {
    top: x.h('<section class="lm-top"></section>'),
    installed: x.h('<section class="lm-sec"></section>'),
    catalog: x.h('<section class="lm-sec"></section>'),
    roles: x.h('<section class="lm-sec"></section>'),
    jobs: x.h('<section class="lm-sec"></section>'),
    dict: x.h('<section class="lm-sec"></section>'),
    adv: advanced(),
  };
  buildCatalogHead();
  root.append(...Object.values(parts));
  paint();
  paintJobs(); paintDictation();
}

function paint() {
  if (!parts) return;
  paintTop(); paintInstalled(); paintCatalog(); paintRoles();
}

const section = (title, extra = '') => `<h3 class="lm-h">${x.esc(title)}${extra}</h3>`;

function gauge(label, value, frac, cls = '') {
  return x.h(`<div class="lm-gauge ${cls}"><div class="lm-gl"><span>${x.esc(label)}</span><b>${x.esc(value)}</b></div><span class="lbar" style="--p:${Math.min(1, Math.max(0, frac)).toFixed(3)}"><i></i></span></div>`);
}

function paintTop() {
  const m = data.machine || {}, el = parts.top;
  el.replaceChildren(x.h(`<p class="lm-machine">${x.ico('cpu', 'duotone')}<span>${x.esc(m.line || '')}</span></p>`));
  const gauges = x.h('<div class="lm-gauges"></div>');
  // The server gives the free bytes of the disk of the models (a number); an object { free, total } is read too.
  const used = data.used || 0, free = typeof m.disk === 'number' ? m.disk : m.disk?.free;
  if (free != null) gauges.append(gauge(t('Disque'), t('{used} utilisés, {free} libres', { used: bytes(used), free: bytes(free) }), used / ((m.disk?.total) || (used + free) || 1), 'disk'));
  else gauges.append(gauge(t('Disque'), t('{used} utilisés', { used: bytes(used) }), 0));
  if (m.total) gauges.append(gauge(t('Mémoire'), t('{free} libres sur {total}', { free: bytes(m.available || 0), total: bytes(m.total) }), 1 - (m.available || 0) / m.total, 'mem'));
  el.append(gauges);
  const miss = [];
  if (!data.engines?.llm) miss.push(t('Le moteur de texte est absent de cette version.'));
  if (!data.engines?.stt) miss.push(t('Le moteur de voix est absent de cette version.'));
  for (const line of miss) el.append(x.h(`<p class="lm-warn">${x.ico('warning')}<span>${x.esc(line)}</span></p>`));
  // The recommended pack.
  const rec = Object.values(data.recommended || {}).filter(Boolean);
  const todo = rec.filter(id => !(data.installed || []).some(m => m.id === id) && !downloadOf(id));
  if (todo.length) {
    const total = todo.reduce((n, id) => n + sizeOf((data.catalog || []).find(m => m.id === id) || {}), 0);
    const b = x.h(`<button type="button" class="btn accent lm-pack">${x.ico('download-simple')}<span>${x.esc(t('Installer le pack conseillé'))}</span><small>${x.esc(bytes(total))}</small></button>`);
    b.onclick = async () => {
      b.disabled = true;
      try { await x.api('POST', '/api/local/pack'); await load(); paint(); } catch (e) { fail(e); b.disabled = false; }
    };
    el.append(b);
  }
}

// ---------- Cards ----------

/** A licence as people write it: Apache 2.0, MIT. */
const licenceName = l => ({ 'apache-2.0': 'Apache 2.0', mit: 'MIT' })[String(l || '').toLowerCase()] || String(l || '');
function badge(text, cls = '', icon = '') { return `<span class="lm-badge ${cls}">${icon ? x.ico(icon) : ''}${x.esc(text)}</span>`; }

function paintInstalled() {
  const el = parts.installed, list = data.installed || [], active = activeIds();
  el.replaceChildren(x.h(section(t('Installés'))));
  if (!list.length) { el.append(x.h(`<p class="help">${x.esc(t('Aucun modèle installé.'))}</p>`)); return; }
  const names = ROLE_NAMES();
  const box = x.h('<div class="lm-list"></div>');
  for (const m of list) {
    const on = active.has(m.id), testable = on && data.roles[m.role] === m.id && m.role !== 'voice';
    const row = x.h(`<article class="lm-card lm-inst">
      <span class="lm-ic">${x.ico(ROLE_ICONS[m.role] || 'cube', 'duotone')}</span>
      <div class="lm-main"><b class="lm-name">${x.esc(m.name)}</b>
        <div class="lm-meta">${badge(names[m.role] || m.role)}${on ? badge(t('Actif'), 'on', 'check') : ''}${m.verified === false ? badge(t('Non vérifié'), 'warn') : ''}<span>${x.esc(bytes(sizeOf(m)))}</span></div></div>
      <div class="lm-acts">${testable ? `<button type="button" class="btn sm" data-a="test">${x.ico('play')}<span>${x.esc(t('Tester'))}</span></button>` : ''}<button type="button" class="ibtn lm-del" data-a="del" aria-label="${x.esc(t('Supprimer'))}" data-tip="${x.esc(t('Supprimer'))}">${x.ico('trash')}</button></div>
    </article>`);
    const test = $('[data-a=test]', row);
    if (test) test.onclick = async () => {
      test.disabled = true; test.classList.add('busy');
      try {
        const r = await x.api('POST', `/api/local/test/${encodeURIComponent(m.role)}`, {});
        x.toast(r.ms ? t('{model} répond en {ms} ms', { model: m.name, ms: nf(r.ms, 0) }) : t('{model} fonctionne', { model: m.name }));
      } catch (e) { fail(e); }
      test.disabled = false; test.classList.remove('busy');
    };
    $('[data-a=del]', row).onclick = async () => {
      if (!await x.confirmBox({ title: t('Supprimer ce modèle ?'), text: m.name, ok: t('Supprimer'), danger: true, icon: 'trash' })) return;
      try { await x.api('DELETE', `/api/local/models/${encodeURIComponent(m.id)}`); await load(); paint(); } catch (e) { fail(e); }
    };
    box.append(row);
  }
  el.append(box);
}

/** The bar and the line of a download, drawn in place. */
function progressEl(job) {
  const el = x.h(`<div class="lm-prog" data-dl="${x.esc(job.id)}"><span class="lbar"><i></i></span><span class="lm-pl"></span></div>`);
  paintProgress(el, job);
  return el;
}
function paintProgress(el, job) {
  const p = job.total ? Math.min(1, job.done / job.total) : 0;
  el.style.setProperty('--p', p.toFixed(4));
  const state = job.state;
  const txt = state === 'waiting' ? t('En attente…') : state === 'paused' ? t('En pause') : state === 'pausing' ? t('Mise en pause…') : state === 'cancelling' ? t('Annulation…')
    : state === 'error' ? t('Interrompu') : `${nf(p * 100, 0)} %${job.speed ? ' · ' + t('{n}/s', { n: bytes(job.speed) }) : ''}`;
  const line = $('.lm-pl', el);
  if (line) line.textContent = `${bytes(job.done)} / ${bytes(job.total)} · ${txt}`;
  el.classList.toggle('paused', state === 'paused' || state === 'error');
}

function actionArea(m) {
  const job = downloadOf(m.id), box = x.h('<div class="lm-dl"></div>');
  const api = (verb) => async () => { try { await x.api('POST', `/api/local/models/${encodeURIComponent(m.id)}/${verb}`); await load(); paint(); } catch (e) { fail(e); } };
  const btn = (verb, icon, label, cls = '') => { const b = x.h(`<button type="button" class="ibtn lm-ctl ${cls}" aria-label="${x.esc(label)}" data-tip="${x.esc(label)}">${x.ico(icon)}</button>`); b.onclick = api(verb); return b; };
  if (job) {
    box.append(progressEl(job));
    if (job.state === 'error') box.append(x.h(`<p class="lm-err">${x.esc(job.error || '')}</p>`));
    const ctl = x.h('<div class="lm-ctls"></div>');
    if (job.state === 'paused' || job.state === 'error') ctl.append(btn('resume', 'play', job.state === 'error' ? t('Réessayer') : t('Reprendre')));
    else if (job.state === 'running' || job.state === 'waiting') ctl.append(btn('pause', 'pause', t('Pause')));
    if (job.state !== 'cancelling') ctl.append(btn('cancel', 'x', t('Annuler'), 'danger'));
    box.append(ctl);
    return box;
  }
  if (m.installed) { box.append(x.h(`<span class="lm-done">${x.ico('check-circle', 'fill')}${x.esc(t('Installé'))}</span>`)); return box; }
  const b = x.h(`<button type="button" class="btn sm lm-get">${x.ico('download-simple')}<span>${x.esc(t('Télécharger'))}</span><small>${x.esc(bytes(sizeOf(m)))}</small></button>`);
  if (m.fit === 'too-big') { b.disabled = true; b.dataset.tip = t('Trop lourd pour cet ordinateur'); }
  b.onclick = async () => { b.disabled = true; try { await x.api('POST', `/api/local/models/${encodeURIComponent(m.id)}/download`); await load(); paint(); } catch (e) { fail(e); b.disabled = false; } };
  box.append(b);
  return box;
}

function buildCatalogHead() {
  const el = parts.catalog;
  el.append(x.h(section(t('Catalogue'))));
  const names = ROLE_NAMES();
  el.append(x.segmented({ value: filter, label: t('Catalogue'), options: [{ value: 'all', label: t('Tous') }, ...ROLES.map(r => ({ value: r, label: names[r] }))], onChange: v => { filter = v; paintCatalog(); } }));
  el.append(x.h('<div class="lm-list lm-cat"></div>'));
}

function paintCatalog() {
  const box = $('.lm-cat', parts.catalog);
  box.replaceChildren();
  const names = ROLE_NAMES(), fits = FIT_NAMES();
  for (const m of (data.catalog || []).filter(c => filter === 'all' || c.role === filter)) {
    const langs = Array.isArray(m.languages) ? m.languages.length : +m.languages || 0;
    const facts = [paramsOf(m.params), m.context ? t('Contexte {n}', { n: ctxOf(m.context) }) : '', bytes(sizeOf(m)),
      langs ? (many(langs) ? t('{n} langues', { n: langs }) : t('{n} langue', { n: langs })) : '', licenceName(m.licence)].filter(Boolean);
    const strengths = (m.strengths || []).map(k => `<span class="lm-tag">${x.esc(tagLabel(k))}</span>`).join('');
    const limits = (m.limits || []).map(k => `<span class="lm-tag mute">${x.esc(tagLabel(k))}</span>`).join('');
    const card = x.h(`<article class="lm-card lm-cat-card" data-fit="${x.esc(m.fit)}">
      <div class="lm-main">
        <div class="lm-title"><b class="lm-name">${x.esc(m.name)}</b><span class="lm-vendor">${x.esc(m.vendor || '')}</span></div>
        <div class="lm-meta">${badge(names[m.role] || m.role)}<span class="lm-fit ${x.esc(m.fit)}">${x.esc(fits[m.fit] || m.fit)}</span>${m.recommended ? badge(t('Conseillé'), 'rec', 'sparkle') : ''}</div>
        <p class="lm-facts">${facts.map(f => `<span>${x.esc(f)}</span>`).join('')}</p>
        ${strengths || limits ? `<div class="lm-tags">${strengths}${limits}</div>` : ''}
      </div></article>`);
    card.append(actionArea(m));
    box.append(card);
  }
}

// ---------- Roles, tasks, dictation ----------

const suits = (role, m) => role === 'voice' ? m.engine === 'stt' : role === 'embed' ? m.role === 'embed' : m.engine === 'llm' && m.role !== 'embed';

function paintRoles() {
  const el = parts.roles, names = ROLE_NAMES();
  el.replaceChildren(x.h(section(t('Rôles'))));
  const rows = x.h('<div class="lm-rows"></div>');
  for (const role of ROLES) {
    const options = [{ value: '', label: t('Automatique') }, ...(data.installed || []).filter(m => suits(role, m)).map(m => ({ value: m.id, label: m.name }))];
    const dd = x.dropdown({
      value: data.choice?.[role] || '', options, label: names[role], className: 'full',
      onChange: async v => {
        try { await x.api('PUT', '/api/local/roles', { roles: { [role]: v || null } }); await load(); paint(); } catch (e) { fail(e); await load().catch(() => {}); paint(); }
      },
    });
    const row = x.h(`<div class="lm-row"><span class="lm-rl">${x.ico(ROLE_ICONS[role])}<span>${x.esc(names[role])}</span></span><span data-slot="dd"></span></div>`);
    $('[data-slot=dd]', row).replaceWith(dd);
    rows.append(row);
  }
  el.append(rows);
}

function saveSettings(patch) {
  return x.api('PUT', '/api/local/settings', patch).then(s => { if (data) data.settings = { ...data.settings, ...s }; return s; });
}

function paintJobs() {
  const el = parts.jobs, jobs = data.settings?.jobs || {};
  el.replaceChildren(x.h(section(t('Tâches locales'))));
  const list = [['drafts', t('Comptes rendus et commits')], ['privacy', t('Noms et adresses masqués')], ['search', t('Recherche par le sens')], ['longOutput', t('Sorties longues résumées')]];
  for (const [key, label] of list) {
    el.append(x.toggle({ checked: jobs[key] !== false && (key !== 'longOutput' || jobs[key] === true), label, onChange: async v => {
      try { await saveSettings({ jobs: { [key]: v } }); } catch (e) { fail(e); try { await load(); paintJobs(); } catch { /* offline */ } }
    } }));
  }
}

function paintDictation() {
  const el = parts.dict;
  el.replaceChildren(x.h(section(t('Dictée'))));
  const options = [{ value: 'ui', label: t("Langue de l'interface") }, { value: 'auto', label: t('Détection automatique') }, ...LANGS.map(l => ({ value: l.id, label: l.name }))];
  el.append(x.dropdown({ value: data.settings?.dictation?.lang || 'ui', options, label: t('Dictée'), className: 'full',
    onChange: v => saveSettings({ dictation: { lang: v } }).catch(fail) }));
}

// ---------- Advanced ----------

function advanced() {
  const det = x.h(`<details class="lm-adv"><summary>${x.ico('caret-right')}<span>${x.esc(t('Avancé'))}</span></summary><div class="lm-adv-body"></div></details>`);
  det.open = adv.open;
  det.addEventListener('toggle', () => { adv.open = det.open; if (det.open) readLog(); });
  const body = $('.lm-adv-body', det);
  const idle = data.settings?.idle || { llm: 300, stt: 120 };

  // Idle minutes of the engines.
  const num = (label, value, max, onChange) => {
    const f = x.h(`<label class="field lm-num"><span class="field-label">${x.esc(label)}</span><input class="field-input" type="number" inputmode="numeric" min="0" max="${max}" step="1"></label>`);
    const i = $('input', f); i.value = String(value);
    i.onchange = () => { const v = Math.max(0, Math.min(max, Math.round(+i.value) || 0)); i.value = String(v); onChange(v); };
    return f;
  };
  const cur = { llm: Math.round(idle.llm / 60), stt: Math.round(idle.stt / 60) };
  const saveIdle = () => saveSettings({ idle: { llm: cur.llm * 60, stt: cur.stt * 60 } }).catch(fail);
  const pair = x.h('<div class="lm-pair"></div>');
  pair.append(num(t('Arrêt du texte après (min)'), cur.llm, 120, v => { cur.llm = v; saveIdle(); }), num(t('Arrêt de la voix après (min)'), cur.stt, 60, v => { cur.stt = v; saveIdle(); }));
  body.append(pair);

  // Mirror.
  const mir = x.h(`<label class="field"><span class="field-label">${x.esc(t('Miroir de téléchargement'))}</span><input class="field-input" type="url" spellcheck="false" autocomplete="off" placeholder="https://"></label>`);
  const mi = $('input', mir); mi.value = data.settings?.mirror || '';
  mi.onchange = () => saveSettings({ mirror: mi.value.trim() }).then(() => x.toast(t('Enregistré.'), 'info', 'check-circle')).catch(e => { fail(e); mi.value = data.settings?.mirror || ''; });
  body.append(mir);

  // Logs.
  let logRole = 'chat';
  const names = ROLE_NAMES();
  const pre = x.h('<pre class="lm-log" tabindex="0"></pre>');
  const readLog = async () => {
    try { const r = await x.api('GET', `/api/local/logs/${logRole}`); pre.textContent = (r.lines || []).join('\n') || t('Aucun journal.'); pre.scrollTop = pre.scrollHeight; } catch (e) { pre.textContent = e.message; }
  };
  const logHead = x.h(`<div class="field"><span class="field-label">${x.esc(t('Journal du moteur'))}</span><div class="lm-logbar"><span data-slot="dd"></span><button type="button" class="ibtn" aria-label="${x.esc(t('Actualiser'))}" data-tip="${x.esc(t('Actualiser'))}">${x.ico('arrow-clockwise')}</button></div></div>`);
  $('[data-slot=dd]', logHead).replaceWith(x.dropdown({ value: logRole, options: ROLES.map(r => ({ value: r, label: names[r] })), label: t('Journal du moteur'), onChange: v => { logRole = v; readLog(); } }));
  $('.ibtn', logHead).onclick = readLog;
  logHead.append(pre);
  body.append(logHead);

  body.append(hfBlock());
  return det;
}

/** Hugging Face: search, pick a repository, pick a quantization, download after a warning. */
function hfBlock() {
  const box = x.h(`<div class="field lm-hf"><span class="field-label">Hugging Face</span>
    <form class="lm-hfbar"><input class="field-input" type="search" spellcheck="false" autocomplete="off" placeholder="${x.esc(t('Chercher un modèle GGUF'))}" aria-label="${x.esc(t('Chercher un modèle GGUF'))}"><button type="submit" class="btn sm">${x.ico('magnifying-glass')}<span>${x.esc(t('Chercher'))}</span></button></form>
    <div class="lm-hfout"></div></div>`);
  const out = $('.lm-hfout', box), input = $('input', box);
  const busy = on => { out.classList.toggle('busy', on); };
  const choose = async repo => {
    busy(true);
    try {
      const r = await x.api('GET', `/api/local/hf/repo?repo=${encodeURIComponent(repo)}`);
      out.replaceChildren();
      const back = x.h(`<button type="button" class="btn ghost sm lm-back">${x.ico('arrow-left')}<span>${x.esc(repo)}</span></button>`);
      back.onclick = () => search();
      out.append(back);
      if (r.gated) out.append(x.h(`<p class="lm-warn">${x.ico('lock-simple')}<span>${x.esc(t('Ce dépôt demande un compte Hugging Face.'))}</span></p>`));
      const fits = FIT_NAMES();
      for (const c of r.choices || []) {
        const row = x.h(`<div class="lm-hfrow"><b>${x.esc(c.quant)}</b><span>${x.esc(bytes(c.size))}</span><span class="lm-fit ${x.esc(c.fit)}">${x.esc(fits[c.fit] || c.fit)}</span><button type="button" class="btn sm"${r.gated || c.fit === 'too-big' ? ' disabled' : ''}>${x.ico('download-simple')}</button></div>`);
        $('button', row).onclick = async () => {
          if (!await x.confirmBox({ title: t('Non vérifié par Marcel Deck'), text: t('{repo} ({quant}) ne vient pas du catalogue. Télécharger quand même ?', { repo, quant: c.quant }), ok: t('Télécharger'), icon: 'warning' })) return;
          try { await x.api('POST', '/api/local/hf/download', { repo, quant: c.quant, confirm: true }); x.toast(t('Téléchargement lancé.')); await load(); paint(); } catch (e) { fail(e); }
        };
        out.append(row);
      }
      if (!(r.choices || []).length) out.append(x.h(`<p class="help">${x.esc(t('Aucun fichier GGUF utilisable.'))}</p>`));
    } catch (e) { fail(e); }
    busy(false);
  };
  const search = async () => {
    const q = input.value.trim();
    if (!q) { out.replaceChildren(); return; }
    busy(true);
    try {
      const list = await x.api('GET', `/api/local/hf/search?q=${encodeURIComponent(q)}`);
      out.replaceChildren();
      if (!list.length) out.append(x.h(`<p class="help">${x.esc(t('Aucun résultat.'))}</p>`));
      for (const r of list) {
        const row = x.h(`<button type="button" class="lm-hfres"><span class="lm-hfn">${x.esc(r.repo)}</span><span class="lm-hfm">${r.gated ? x.ico('lock-simple') : ''}<span>${x.ico('download-simple')}${x.esc(nf(r.downloads, 0))}</span></span></button>`);
        row.onclick = () => choose(r.repo);
        out.append(row);
      }
    } catch (e) { fail(e); }
    busy(false);
  };
  $('form', box).onsubmit = e => { e.preventDefault(); search(); };
  return box;
}

// ---------- The voice offer: first dictation without a voice model ----------

let offer = null;   // { id, el, close }
function offerProgress(job) {
  if (!offer || offer.id !== job.id) return;
  if (job.state === 'done') { const o = offer; offer = null; o.close(); x.toast(t('Voix installée. Touchez le micro pour dicter.'), 'info', 'microphone'); return; }
  if (job.state === 'cancelled') { offer.show(null); return; }
  offer.show(job);
}

async function voiceOffer(anchor) {
  let info;
  // A device that only follows cannot reach /api/local: the voice is installed on the computer.
  if (x.following?.()) {
    const box = x.h(`<div class="lm-offer"><b>${x.ico('microphone', 'duotone')}<span>${x.esc(t('Dictée locale'))}</span></b><p class="help">${x.esc(t('Installez la voix sur l’ordinateur.'))}</p></div>`);
    x.popover(anchor, box, { minWidth: 240 });
    return;
  }
  try { info = await x.api('GET', '/api/local'); data = info; } catch (e) { return fail(e); }
  const id = info.recommended?.voice, m = (info.catalog || []).find(c => c.id === id);
  const box = x.h(`<div class="lm-offer"><b>${x.ico('microphone', 'duotone')}<span>${x.esc(t('Dictée locale'))}</span></b><p class="help">${x.esc(t('Reste sur cet appareil'))}</p><div class="lm-offer-body"></div></div>`);
  const body = $('.lm-offer-body', box);
  const show = job => {
    body.replaceChildren();
    if (!info.engines?.stt) { body.append(x.h(`<p class="lm-warn">${x.ico('warning')}<span>${x.esc(t('Le moteur de voix est absent de cette version.'))}</span></p>`)); return; }
    if (!m) { body.append(x.h(`<p class="lm-warn">${x.ico('warning')}<span>${x.esc(t('Aucune voix adaptée à cet ordinateur.'))}</span></p>`)); return; }
    if (job) { body.append(progressEl(job)); return; }
    const b = x.h(`<button type="button" class="btn accent">${x.ico('download-simple')}<span>${x.esc(t('Installer la voix ({size})', { size: bytes(sizeOf(m)) }))}</span></button>`);
    b.onclick = async () => { b.disabled = true; try { const j = await x.api('POST', `/api/local/models/${encodeURIComponent(m.id)}/download`); show(j?.id ? j : { id: m.id, state: 'waiting', done: 0, total: sizeOf(m) }); } catch (e) { fail(e); b.disabled = false; } };
    body.append(b);
  };
  const running = (info.downloads || []).find(j => j.id === id);
  show(running || null);
  x.popover(anchor, box, { minWidth: 260, onClose: () => { if (offer?.el === box) offer = null; } });
  offer = { id, el: box, show, close: () => x.closePopover() };
}

// ---------- Dictation ----------

let cur = null;   // the dictation of this page (one at a time: the server keeps one per socket)

// The worklet is a file (dictate-worklet.js): the content security policy of the page refuses a script made in memory.
const WORKLET_URL = '/dictate-worklet.js';

const CJK = /[　-鿿＀-￯가-힯]/;
/** Joins two pieces of text with a space when the writing needs one. */
function glue(a, b) {
  if (!a || !b) return a + b;
  if (/\s$/.test(a) || /^[\s.,;:!?)\]»”’…]/.test(b) || CJK.test(a.at(-1)) || CJK.test(b[0])) return a + b;
  return a + ' ' + b;
}
const b64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 4096) s += String.fromCharCode(...u8.subarray(i, i + 4096)); return btoa(s); };
const supported = () => !!(navigator.mediaDevices?.getUserMedia && window.AudioContext && window.AudioWorklet);

/**
 * The microphone of a composer: returns the element to put after the attach button, or null when this page cannot
 * dictate (no microphone API). A device that only follows may dictate too. Tap: start or stop. Hold: push to talk.
 */
export function micButton(ta, s) {
  if (!supported()) return null;
  const wrap = x.h(`<span class="mic-wrap"><button type="button" class="ibtn mic" aria-pressed="false" aria-label="${x.esc(t('Dicter'))}" data-tip="${x.esc(t('Dicter (maintenir pour parler)'))}">${x.ico('microphone')}</button><span class="dict-wave" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i></span></span>`);
  const btn = $('.mic', wrap), bars = $$('.dict-wave i', wrap);
  const paintBtn = on => {
    btn.setAttribute('aria-pressed', on);
    btn.classList.toggle('on', on);
    btn.innerHTML = x.ico(on ? 'stop' : 'microphone', on ? 'fill' : '');
    btn.setAttribute('aria-label', on ? t('Arrêter la dictée') : t('Dicter'));
    btn.dataset.tip = on ? t('Arrêter la dictée') : t('Dicter (maintenir pour parler)');   // the tip follows the state
  };

  let hold = 0, ptt = false, wasLive = false, pointer = false;
  btn.addEventListener('pointerdown', e => {
    if (e.button > 0) return;
    pointer = true; ptt = false; wasLive = !!cur;
    e.preventDefault();   // the text field keeps its caret
    try { btn.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    if (!wasLive) hold = setTimeout(() => { hold = 0; ptt = true; start(); }, 350);
  });
  const release = e => {
    if (!pointer) return;
    pointer = false;
    if (hold) { clearTimeout(hold); hold = 0; if (e.type === 'pointerup') { wasLive ? stop() : start(); } return; }
    if (ptt) { ptt = false; stop(); return; }
    if (wasLive && e.type === 'pointerup') stop();
  };
  btn.addEventListener('pointerup', release);
  btn.addEventListener('pointercancel', release);
  btn.addEventListener('contextmenu', e => e.preventDefault());
  btn.addEventListener('click', e => { if (e.detail === 0) cur?.btn === btn ? stop() : start(); });   // the keyboard

  const comp = () => ta.closest('.composer');

  async function start() {
    if (cur) { if (cur.btn === btn) return; cancel(cur, true); }
    const d = { id: Math.random().toString(36).slice(2, 10), ta, btn, paintBtn, bars, comp: comp(), state: 'starting', base: '', tail: '', finals: '', partial: '', shown: null, detached: false, stopped: false, timer: 0 };
    const a = ta.selectionStart ?? ta.value.length, b = ta.selectionEnd ?? a;
    d.base = ta.value.slice(0, a); d.tail = ta.value.slice(b);
    cur = d;
    d.comp?.classList.add('dictating', 'starting'); paintBtn(true);
    document.addEventListener('keydown', d.onKey = e => keydown(d, e), true);
    try {
      d.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
    } catch (e) {
      finish(d, { silent: true });
      x.toast(e?.name === 'NotFoundError' ? t('Aucun micro trouvé.') : t('Micro refusé. Autorisez-le dans les réglages du système.'), 'error', 'microphone-slash');
      return;
    }
    if (cur !== d || d.stopped) { stopTracks(d); if (cur === d) finish(d, { silent: true }); return; }
    try {
      d.ctx = new AudioContext();
      await d.ctx.audioWorklet.addModule(WORKLET_URL);
      if (cur !== d || d.stopped) { if (cur === d) finish(d, { silent: true }); else teardown(d); return; }
      d.src = d.ctx.createMediaStreamSource(d.stream);
      d.node = new AudioWorkletNode(d.ctx, 'dictate-pcm', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      d.mute = d.ctx.createGain(); d.mute.gain.value = 0;
      d.src.connect(d.node); d.node.connect(d.mute); d.mute.connect(d.ctx.destination);
      d.node.port.onmessage = ev => chunk(d, ev.data);
      if (d.ctx.state === 'suspended') await d.ctx.resume().catch(() => {});
    } catch (e) {
      finish(d, { silent: true });
      x.toast(t('La dictée ne démarre pas : {message}', { message: e?.message || String(e) }), 'error');
      return;
    }
    if (cur !== d) return;
    if (!link()) { finish(d, { silent: true }); x.toast(t('Connexion au serveur perdue. Nouvelle tentative…'), 'error'); return; }
    x.send({ type: 'dictate.start', id: d.id, lang: lang() });
    d.started = true;
    d.comp?.classList.remove('starting');
  }

  function stop() {
    const d = cur;
    if (!d || d.btn !== btn || d.stopped) return;
    d.stopped = true;
    if (!d.started) { finish(d, { silent: true }); return; }   // still asking for the microphone
    teardown(d);
    d.state = 'ending'; d.comp?.classList.add('ending');
    if (link()) x.send({ type: 'dictate.stop', id: d.id });
    d.timer = setTimeout(() => { if (cur === d) finish(d); }, 8000);   // the server always ends; this is a safety
  }
  wrap.stopDictation = stop;
  return wrap;
}

const link = () => x.state.ws?.readyState === 1;

function stopTracks(d) { try { d.stream?.getTracks().forEach(tr => tr.stop()); } catch { /* stopped */ } d.stream = null; }
/** Releases the microphone and the audio graph. Safe to call twice. */
function teardown(d) {
  if (d.node) { d.node.port.onmessage = null; try { d.node.disconnect(); } catch { /* gone */ } d.node = null; }
  try { d.src?.disconnect(); d.mute?.disconnect(); } catch { /* gone */ }
  d.src = d.mute = null;
  stopTracks(d);
  if (d.ctx) { const c = d.ctx; d.ctx = null; c.close().catch(() => {}); }
  d.bars?.forEach(b => b.style.setProperty('--l', 0));
}

function chunk(d, m) {
  if (cur !== d || d.stopped) return;
  if (!d.ta.isConnected || !link()) { cancel(d, true); return; }
  if (d.started) x.send({ type: 'dictate.chunk', id: d.id, pcm: b64(new Uint8Array(m.pcm)) });
  const lv = Math.min(1, Math.sqrt(m.rms) * 2.2);
  d.bars.forEach((b, i) => b.style.setProperty('--l', Math.min(1, lv * (0.55 + 0.45 * Math.abs(Math.sin((d.n = (d.n || 0) + 1) * 0.9 + i * 1.3))))));
}

function keydown(d, e) {
  if (cur !== d) return;
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(d, false); return; }
  // Typing by hand ends the dictation (the text of the voice is kept).
  if (e.target === d.ta && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.length === 1 || (e.target === d.ta && /^(Enter|Backspace|Delete)$/.test(e.key))) {
    if (!d.stopped) d.btn.closest('.mic-wrap')?.stopDictation?.();
  }
}

/** The text of the field: what was before, the finished phrases, the phrase in progress, what was after. */
function render(d) {
  if (d.detached) return;
  const ta = d.ta;
  if (d.shown !== null && ta.value !== d.shown) { d.detached = true; return; }   // the person typed: the text is theirs
  const head = glue(glue(d.base, d.finals), d.partial);
  const text = d.tail ? glue(head, d.tail) : head;
  d.shown = text;
  ta.value = text;
  const at = head.length;
  try { ta.setSelectionRange(at, at); } catch { /* not focusable */ }
  ta.dispatchEvent(new Event('input'));
  ta.scrollTop = ta.scrollHeight;
}

/** Esc: the phrase in progress goes away, the finished ones stay. */
function cancel(d, quiet) {
  if (cur !== d) return;
  if (link() && d.started) x.send({ type: 'dictate.cancel', id: d.id });
  d.partial = '';
  finish(d, { silent: quiet });
}

function finish(d, { silent = false } = {}) {
  if (cur !== d) return;
  cur = null;
  clearTimeout(d.timer);
  document.removeEventListener('keydown', d.onKey, true);
  teardown(d);
  d.stopped = true;
  d.comp?.classList.remove('dictating', 'starting', 'ending');
  d.paintBtn(false);
  if (d.ta.isConnected && (d.finals || d.partial || d.shown !== null)) {
    if (d.detached) {
      // The person typed meanwhile: what the voice wrote goes in at the caret.
      if (d.finals) {
        const a = d.ta.selectionStart ?? d.ta.value.length, b = d.ta.selectionEnd ?? a;
        const left = glue(d.ta.value.slice(0, a), d.finals);
        d.ta.value = glue(left, d.ta.value.slice(b)) ? left + (/^\s/.test(d.ta.value.slice(b)) || !d.ta.value.slice(b) ? '' : ' ') + d.ta.value.slice(b) : left;
        d.ta.setSelectionRange(left.length, left.length); d.ta.dispatchEvent(new Event('input'));
      }
    } else {
      d.partial = '';
      const head = glue(d.base, d.finals);
      // A space after the last phrase, so the next word does not stick to it.
      const text = d.finals && !/\s$/.test(head) && !/^\s/.test(d.tail) ? head + ' ' + d.tail : head + d.tail;
      const at = d.finals && !/\s$/.test(head) ? head.length + 1 : head.length;
      if (d.ta.value !== text) { d.ta.value = text; d.ta.dispatchEvent(new Event('input')); }
      try { d.ta.setSelectionRange(at, at); } catch { /* not focusable */ }
    }
  }
  if (!silent && d.finals && matchMedia('(pointer: fine)').matches) d.ta.focus({ preventScroll: true });
}

/** The messages of the server for the dictation of this page. */
export function onDictate(msg) {
  const d = cur;
  if (!d || msg.id !== d.id) return;
  if (msg.type === 'dictate.ready') { d.state = 'live'; return; }
  if (msg.type === 'dictate.partial') { d.partial = String(msg.text || '').trim(); render(d); return; }
  if (msg.type === 'dictate.final') {
    const text = String(msg.text || '').trim();
    d.partial = '';
    if (text) d.finals = glue(d.finals, text);
    render(d);
    return;
  }
  if (msg.type === 'dictate.error') {
    const anchor = d.btn;
    d.partial = '';
    finish(d, { silent: true });
    if (msg.code === 'NO_MODEL') voiceOffer(anchor);
    else x.toast(msg.key ? t(msg.key, msg.vars) : msg.message || t('La dictée a échoué.'), 'error');
    return;
  }
  if (msg.type === 'dictate.end') finish(d);
}
