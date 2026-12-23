// Marcel Deck — data privacy levels: Ouvert, Discret, Protégé, Coffre (server/privacy, server/datasources).
// This module draws everything about them: the shield chip of a pane and its popover, the journal, the tokens in the
// messages (chips that show the real value on this screen only), the approval cards (reveal, data_write), the
// level field of the settings and the data sources of an organization (the "Données" tab).
// app.js passes its helpers in `x` (no globals shared between modules).

import { t, many, sep, locale } from './i18n.js';

let x;
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

export function initPrivacy(helpers) { x = helpers; }

// ---------- The levels ----------

export const LEVEL_IDS = ['open', 'discreet', 'protected', 'vault'];
/** One entry per level: a name, an icon (Phosphor) and its style. The colour of a level is in privacy.css. */
export const LEVELS = () => [
  { id: 'open', name: t('Ouvert'), icon: 'shield', style: '' },
  { id: 'discreet', name: t('Discret'), icon: 'shield-chevron', style: '' },
  { id: 'protected', name: t('Protégé'), icon: 'shield-check', style: 'fill' },
  { id: 'vault', name: t('Coffre'), icon: 'lock-key', style: 'fill' },
];
const DESCRIPTIONS = () => ({ open: t('Claude voit tout.'), discreet: t('Télémétrie coupée, données repérées.'), protected: t('Données personnelles masquées pour Claude.'), vault: t('Tout est masqué, rien ne peut être montré.') });
const levelOf = id => LEVELS().find(l => l.id === id) || LEVELS()[0];
const lvIcon = (id, extra = '') => { const l = levelOf(id); return `<i class="${l.style ? `ph-${l.style}` : 'ph'} ph-${l.icon}${extra}"></i>`; };
const rank = id => Math.max(0, LEVEL_IDS.indexOf(id));
const FROM = () => ({ session: t('Session'), space: t('Espace'), org: t('Organisation'), env: t('Environnement'), app: t('Application') });

const KIND_NAMES = () => ({ email: t('E-mail'), phone: t('Téléphone'), iban: 'IBAN', card: t('Carte'), nir: t('N° de sécu'), siren: 'SIREN', siret: 'SIRET', person: t('Nom'), birthdate: t('Naissance'), ipv4: 'IP', secret: t('Secret'), number: t('Nombre'), date: t('Date') });
export const kindLabel = k => KIND_NAMES()[k] || (k ? String(k).charAt(0).toUpperCase() + String(k).slice(1) : '');
/** Counters of kinds, as {kind: n} or [kind…], in one short line. */
const kindsLine = kinds => {
  const pairs = Array.isArray(kinds) ? kinds.map(k => [k, 0]) : Object.entries(kinds || {});
  return pairs.map(([k, n]) => (n ? `${kindLabel(k)} ${n}` : kindLabel(k))).join(sep());
};

const clock = ms => {
  const s = Math.max(0, Math.ceil(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), r = s % 60, p = n => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(r)}` : `${m}:${p(r)}`;
};

// ---------- The state of each session ----------

const states = new Map();      // session id -> the answer of GET /api/sessions/:id/privacy
const inflight = new Map();    // session id -> Promise
const isOpen = st => !!st?.openUntil && st.openUntil > Date.now();
let view = null;               // the open popover: { sid, paint }

export const privacyState = sid => states.get(sid);
/** The level that a session sets itself ('' = inherited), or undefined while its state is not read yet. The session list holds the level that applies, not this one. */
export const ownPrivacy = sid => { const st = states.get(sid); return st ? (st.from === 'session' ? st.level : '') : undefined; };

/** Reads the privacy state of a session. A server without the route leaves the chip hidden. */
export function loadPrivacy(sid, { force = false } = {}) {
  if (!force && states.has(sid)) return Promise.resolve(states.get(sid));
  if (inflight.has(sid)) return inflight.get(sid);
  const p = x.api('GET', `/api/sessions/${sid}/privacy`).then(st => { states.set(sid, st); paintSession(sid); return st; })
    .catch(() => states.get(sid) || null).finally(() => inflight.delete(sid));
  inflight.set(sid, p);
  return p;
}
/** Reads again the state of every session on screen (a level was changed somewhere). */
let again = 0;
export const refreshPrivacy = () => { clearTimeout(again); again = setTimeout(() => { for (const pane of $$('.pane[data-sid]')) loadPrivacy(pane.dataset.sid, { force: true }); }, 400); };
let pushTimer = 0;
/** The server says that the state of a session changed: its level, its opening, its counters. */
export function onPrivacy(msg) {
  const sid = msg.sessionId, st = states.get(sid);
  if (!st) { if ($(`.pane[data-sid="${sid}"]`)) loadPrivacy(sid, { force: true }); return; }
  const grew = (msg.stats?.count ?? 0) !== (st.stats?.count ?? 0), moved = msg.effective !== st.effective || (msg.openUntil || null) !== (st.openUntil || null);
  Object.assign(st, { effective: msg.effective ?? st.effective, openUntil: msg.openUntil ?? null, stats: msg.stats ?? st.stats });
  paintSession(sid);
  // The tokens, the journal and the floor come with the full state.
  if (grew || moved) { clearTimeout(pushTimer); pushTimer = setTimeout(() => loadPrivacy(sid, { force: true }), 250); }
}

function paintSession(sid) {
  for (const pane of $$(`.pane[data-sid="${sid}"]`)) { paintChip(pane); tokenize(pane, sid); }
  if (view?.sid === sid) view.paint();
}

// A second by second clock for the opening: the chip and the popover.
const expired = new Set();
setInterval(() => {
  for (const el of $$('[data-until]')) {
    const left = +el.dataset.until - Date.now();
    if (left > 0) { const v = clock(left); if (el.textContent !== v) el.textContent = v; continue; }
    const sid = el.dataset.sid;
    if (expired.has(sid)) continue;
    expired.add(sid);
    const st = states.get(sid);
    if (st) { st.openUntil = null; paintSession(sid); }
    loadPrivacy(sid, { force: true }).finally(() => expired.delete(sid));
  }
}, 1000);

// ---------- The chip of a pane ----------

/** Wires the chip that sits in the head of a pane. */
export function initChip(pane, s) {
  const b = $('.priv-chip', pane);
  if (!b) return;
  b.onclick = () => (view && view.anchor === b ? x.closePopover() : openPopover(b, s.id));
  paintChip(pane);
  loadPrivacy(s.id);
}
export function paintChip(pane) {
  const b = $('.priv-chip', pane), sid = pane.dataset.sid, st = states.get(sid);
  if (!b) return;
  b.hidden = !st;
  if (!st) return;
  const opened = isOpen(st), eff = st.effective || st.level || 'open';
  const l = levelOf(eff);
  const key = `${eff}|${opened ? st.openUntil : ''}|${st.stats?.count || 0}`;
  if (b.dataset.k === key) return;
  b.dataset.k = key;
  b.dataset.lv = opened ? 'opened' : eff;
  b.innerHTML = `${opened ? '<i class="ph-fill ph-shield-warning"></i>' : lvIcon(eff)}<span class="pc-n">${x.esc(l.name)}</span>${opened ? `<span class="pc-t" data-until="${+st.openUntil}" data-sid="${x.esc(sid)}">${clock(st.openUntil - Date.now())}</span>` : ''}`;
  const label = opened ? t('Ouvert : {time}', { time: clock(st.openUntil - Date.now()) }) : t('Confidentialité : {level}', { level: l.name });
  b.setAttribute('aria-label', label);
  b.dataset.tip = label;
}

// ---------- The popover of the chip ----------

const SANDBOX = () => ({ on: ['cube', t('Bac à sable actif')], off: ['cube', t('Bac à sable coupé')], unavailable: ['warning', t('Bac à sable indisponible')] });

function openPopover(anchor, sid) {
  const box = x.h('<div class="priv-pop" role="dialog"></div>');
  box.setAttribute('aria-label', t('Confidentialité'));
  const paint = () => {
    const st = states.get(sid);
    if (!st) { box.replaceChildren(); return; }
    const opened = isOpen(st), cur = st.level || st.effective || 'open', floor = rank(st.floor), ro = x.following();
    const head = x.h('<div class="pp-levels" role="radiogroup"></div>');
    head.setAttribute('aria-label', t('Confidentialité'));
    for (const l of LEVELS()) {
      const on = l.id === cur, locked = rank(l.id) < floor;
      const r = x.h(`<button type="button" role="radio" class="pp-lv" data-lv="${x.esc(l.id)}" aria-checked="${on}"${locked || ro ? ' disabled' : ''}>${lvIcon(l.id)}<span class="pp-n">${x.esc(l.name)}</span>${on && st.from && st.from !== 'session' ? `<span class="pp-tag">${x.esc(FROM()[st.from] || '')}</span>` : ''}${locked ? x.ico('lock-simple') : on ? x.ico('check') : ''}</button>`);
      r.onclick = async () => {
        if (on || locked) return;
        r.disabled = true;
        try { await x.api('PATCH', `/api/sessions/${sid}`, { privacy: l.id }); await loadPrivacy(sid, { force: true }); }
        catch (e) { if (!e.cancelled) x.toast(e.message, 'error'); paint(); }
      };
      head.append(r);
    }
    const parts = [head];
    // What the session shows: values seen, sandbox, images.
    const info = x.h('<div class="pp-info"></div>');
    const n = st.stats?.count || 0;
    if (opened) info.append(x.h(`<span class="pp-stat open">${x.ico('timer')}<b data-until="${+st.openUntil}" data-sid="${x.esc(sid)}">${clock(st.openUntil - Date.now())}</b></span>`));
    if (cur !== 'open') {
      const seen = x.h(`<span class="pp-stat" data-tip="${x.esc(n ? kindsLine(st.stats?.byKind) : t('Rien repéré'))}">${x.ico('eye')}<b>${n}</b></span>`);
      info.append(seen);
    }
    if (rank(cur) >= 2) {
      const [si, sl] = SANDBOX()[st.sandbox] || SANDBOX().off;
      info.append(x.h(`<span class="pp-stat ${st.sandbox === 'on' ? 'ok' : st.sandbox === 'unavailable' ? 'warn' : 'off'}" data-tip="${x.esc(sl)}" role="img" aria-label="${x.esc(sl)}">${x.ico(si)}</span>`));
      const vl = st.vision ? (cur === 'vault' ? t('Images floutées') : t('Images masquées sur les mots sensibles')) : t('Images remplacées par un texte');
      info.append(x.h(`<span class="pp-stat ${st.vision ? 'ok' : 'warn'}" data-tip="${x.esc(vl)}" role="img" aria-label="${x.esc(vl)}">${x.ico('image')}</span>`));
    }
    if (info.childElementCount) parts.push(info);
    const acts = x.h('<div class="pp-acts"></div>');
    if (opened) {
      const c = x.h(`<button type="button" class="btn sm" data-a="close">${x.ico('lock-key')}<span>${t('Refermer')}</span></button>`);
      c.disabled = ro;
      c.onclick = async () => { c.disabled = true; try { await x.api('DELETE', `/api/sessions/${sid}/privacy/open`); await loadPrivacy(sid, { force: true }); } catch (e) { if (!e.cancelled) x.toast(e.message, 'error'); paint(); } };
      acts.append(c);
    } else if (cur === 'protected') {
      const o = x.h(`<button type="button" class="btn sm warn-soft" data-a="open">${x.ico('lock-key-open')}<span>${t('Ouvrir {n} min', { n: 15 })}</span></button>`);
      o.disabled = ro;
      o.onclick = async () => { o.disabled = true; try { await x.api('POST', `/api/sessions/${sid}/privacy/open`, { minutes: 15 }); await loadPrivacy(sid, { force: true }); } catch (e) { if (!e.cancelled) x.toast(e.message, 'error'); paint(); } };
      acts.append(o);
    }
    const j = x.h(`<button type="button" class="btn sm ghost" data-a="journal">${x.ico('scroll')}<span>${t('Journal')}</span></button>`);
    j.onclick = () => { x.closePopover(); openJournal(anchor, sid); };
    acts.append(j);
    parts.push(acts);
    box.replaceChildren(...parts);
  };
  view = { sid, paint, anchor };
  paint();
  x.popover(anchor, box, { minWidth: 280, onClose: () => { if (view?.sid === sid) view = null; } });
  loadPrivacy(sid, { force: true });
}

// ---------- The journal ----------

const EVENTS = () => ({
  seen: ['eye', t('Repéré')], masked: ['eye-slash', t('Masqué')], reveal: ['hand-pointing', t('Montré')], open: ['lock-key-open', t('Ouvert')], close: ['lock-key', t('Refermé')],
  level: ['shield', t('Niveau')], image: ['image', t('Image')], write: ['database', t('Écriture')], fresh: ['arrow-counter-clockwise', t('Nouvelle conversation')], deny: ['prohibit', t('Refusé')],
});
const when = at => new Date(at).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** The events of a session: what was seen, masked, shown, opened. Never a value. */
export function openJournal(anchor, sid) {
  const box = x.h(`<div class="priv-journal" role="dialog"><h3>${x.ico('scroll')}<span>${t('Journal')}</span></h3><ol class="pj-list"></ol></div>`);
  box.setAttribute('aria-label', t('Journal'));
  const list = $('.pj-list', box);
  const paint = () => {
    const ev = [...(states.get(sid)?.journal || [])].reverse();
    list.replaceChildren();
    if (!ev.length) list.append(x.h(`<li class="pj-empty">${x.ico('check-circle')}<span>${t('Rien pour l’instant')}</span></li>`));
    for (const e of ev) {
      const [ic, label] = EVENTS()[e.type] || ['dot', e.type || ''];
      const lvls = e.type === 'level' && Array.isArray(e.kinds) ? e.kinds.map(k => levelOf(k).name).join(' → ') : '';
      const who = e.who || (e.type === 'close' || e.type === 'open' ? e.note : '');
      const detail = [lvls, e.type === 'open' && e.count ? t('{n} min', { n: e.count }) : '', e.type !== 'level' && e.kinds ? kindsLine(e.kinds) : '', e.count && !e.kinds && e.type !== 'open' ? `×${e.count}` : '', e.tool ? String(e.tool).replace(/^mcp__/, '').replace(/__/g, ' / ') : '', e.tokens?.length ? (many(e.tokens.length) ? t('{n} valeurs', { n: e.tokens.length }) : t('{n} valeur', { n: e.tokens.length })) : '', who === 'user' ? t('par vous') : who === 'claude' ? t('pour Claude') : ''].filter(Boolean).join(sep());
      const li = x.h(`<li class="pj-ev" data-type="${x.esc(e.type)}">${x.ico(ic)}<span class="pj-l"><b>${x.esc(label)}</b>${detail ? `<small>${x.esc(detail)}</small>` : ''}</span><time>${x.esc(when(e.at))}</time></li>`);
      list.append(li);
    }
  };
  paint();
  view = { sid, paint, anchor };
  const pop = x.popover(anchor, box, { minWidth: 300, onClose: () => { if (view?.anchor === anchor) view = null; } });
  loadPrivacy(sid, { force: true }).then(paint);
  return pop;
}

// ---------- Tokens in the messages ----------

let tokenRe = null, tokenSig = '';
/** The regular expression of the tokens of a session (longest first). */
function tokenPattern(map) {
  const keys = Object.keys(map || {}).filter(k => k.length > 2).sort((a, b) => b.length - a.length);
  const sig = keys.join('\u0001');
  if (sig === tokenSig) return tokenRe;
  tokenSig = sig;
  tokenRe = keys.length ? new RegExp(`(?<![\\p{L}\\p{N}@.])(?:${keys.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\p{L}\\p{N}])`, 'gu') : null;
  return tokenRe;
}
const tokenChip = (token, sid) => {
  const c = document.createElement('span');
  c.className = 'tok'; c.tabIndex = 0; c.setAttribute('role', 'button'); c.dataset.t = token;
  c.setAttribute('aria-label', t('Valeur masquée : {token}', { token }));
  c.innerHTML = x.ico('shield-check', 'fill');
  const s = document.createElement('span'); s.textContent = token; c.append(s);
  c.onclick = e => { e.stopPropagation(); openToken(c, token, sid); };
  c.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openToken(c, token, sid); } };
  return c;
};
/** Turns the tokens of the messages of `root` into chips. Text nodes only: a chip is built with the DOM, no markup. */
export function tokenize(root, sid) {
  const st = states.get(sid);
  const re = st && rank(st.level || st.effective) >= 2 ? tokenPattern(st.tokens) : null;
  if (!re) return;
  for (const msg of root.matches?.('.msg') ? [root] : $$('.msg', root)) {
    const walker = document.createTreeWalker(msg, NodeFilter.SHOW_TEXT, { acceptNode: n => n.parentElement?.closest('.tok') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const n of nodes) {
      re.lastIndex = 0;
      if (!re.test(n.data)) continue;
      re.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let last = 0, m;
      while ((m = re.exec(n.data))) {
        if (m.index > last) frag.append(n.data.slice(last, m.index));
        frag.append(tokenChip(m[0], sid));
        last = m.index + m[0].length;
      }
      if (last < n.data.length) frag.append(n.data.slice(last));
      n.replaceWith(frag);
    }
  }
}
/** A text with the real values in place of the tokens of a session. On this computer only: a paired device has no values. */
export function unmask(text, sid) {
  const re = tokenPattern(states.get(sid)?.tokens);
  const map = states.get(sid)?.tokens || {};
  if (!re || typeof text !== 'string') return text;
  re.lastIndex = 0;
  return text.replace(re, m => (map[m] !== undefined && map[m] !== null && map[m] !== '' ? String(map[m]) : m));
}
/** The chips of a message that was just drawn. */
export const tokenizeMessage = (el, sid) => { if (el && sid) tokenize(el, sid); };

const valueOfToken = (token, sid) => {
  const v = states.get(sid)?.tokens?.[token];
  if (v !== undefined || sid) return v;
  for (const st of states.values()) if (st.tokens?.[token] !== undefined) return st.tokens[token];
  return undefined;
};

/** The real value of a token, on this screen only, and the way to show it to Claude. */
function openToken(anchor, token, sid) {
  const st = states.get(sid), value = valueOfToken(token, sid);
  const box = x.h(`<div class="tok-pop"><div class="tp-v">${x.ico('eye')}<span class="tp-val"></span></div><div class="tp-t">${x.ico('shield-check', 'fill')}<code></code></div><div class="pp-acts"></div></div>`);
  const val = $('.tp-val', box);
  if (value === undefined || value === null || value === '') { val.textContent = '••••••'; val.classList.add('none'); } else val.textContent = String(value);
  $('.tp-t code', box).textContent = token;
  if (st && st.level !== 'vault' && !x.following() && value !== undefined) {
    const b = x.h(`<button type="button" class="btn sm" data-a="show">${x.ico('hand-pointing')}<span>${t('Montrer à Claude')}</span></button>`);
    b.onclick = async () => {
      b.disabled = true;
      try { await x.api('POST', `/api/sessions/${sid}/privacy/reveal`, { tokens: [token] }); x.closePopover(); x.toast(t('Claude le verra au prochain message.'), 'info', 'eye'); loadPrivacy(sid, { force: true }); }
      catch (e) { b.disabled = false; if (!e.cancelled) x.toast(e.message, 'error'); }
    };
    $('.pp-acts', box).append(b);
  } else $('.pp-acts', box).remove();
  x.popover(anchor, box, { minWidth: 220 });
}

// ---------- Approval cards: reveal and data_write ----------

// 'session' on a reveal needs presence: with a code of the application, the page asks it and sends it with the answer.
const decide = (card, ev) => $$('[data-d]', card).forEach(b => {
  b.onclick = async () => {
    const msg = { type: 'answer', id: ev.id, decision: b.dataset.d };
    if (ev.kind === 'reveal' && msg.decision === 'session' && ev.presence === 'code') { const code = await x.askAppCode(); if (!code) return; msg.code = code; }
    x.send(msg);
  };
});
const deskNote = card => { if (x.following()) $('.actions', card).replaceChildren(x.h(`<span class="ask-desk">${x.ico('desktop')} ${t("À approuver sur l'ordinateur")}</span>`)); };

/** Claude asks to see masked values: the tokens with their real values (here only), once, for the session, or no. */
export function revealCard(pane, ev, live) {
  const sid = pane?.dataset.sid;
  const card = x.h(`<div class="ask perm reveal" data-id="${x.esc(ev.id)}">
    <h4>${x.ico('eye', 'duotone')} ${t('Claude veut voir')}</h4>
    <ul class="rv-list"></ul>
    ${ev.reason ? `<p class="rv-why">${x.ico('quotes')}<span></span></p>` : ''}
    <div class="actions">
      <button class="btn warn sm" data-d="once">${x.ico('check')} ${t('Une fois')}</button>
      <button class="btn sm" data-d="session">${x.ico('checks')} ${t('Pour la session')}</button>
      <button class="btn danger sm" data-d="deny">${x.ico('x')} ${t('Refuser')}</button>
    </div></div>`);
  const list = $('.rv-list', card);
  for (const tok of ev.tokens || []) {
    const v = valueOfToken(tok, sid);
    const li = x.h(`<li class="rv-i">${x.ico('shield-check', 'fill')}<code class="rv-t"></code>${x.ico('arrow-right')}<span class="rv-v"></span></li>`);
    $('.rv-t', li).textContent = tok;
    const val = $('.rv-v', li);
    if (v === undefined || v === null || v === '') { val.textContent = '••••••'; val.classList.add('none'); } else val.textContent = String(v);
    list.append(li);
  }
  if (ev.reason) $('.rv-why span', card).textContent = ev.reason;
  decide(card, ev); deskNote(card);
  if (pane && !live && !x.isPending(pane, ev.id)) x.closeCard(card, null);
  return card;
}

/**
 * Claude wants to write in a data source: the real statement, shown here and never to Claude. The log and the pages hold the
 * statement as Claude wrote it (tokens); this computer fetches the real one while the card waits.
 */
export function dataWriteCard(pane, ev, live) {
  const card = x.h(`<div class="ask perm dwrite" data-id="${x.esc(ev.id)}">
    <h4>${x.ico('database', 'duotone')} <span class="dw-t"></span></h4>
    ${x.copyable('<pre></pre>')}
    <div class="actions">
      <button class="btn warn sm" data-d="once">${x.ico('check')} ${t('Autoriser')}</button>
      <button class="btn danger sm" data-d="deny">${x.ico('x')} ${t('Refuser')}</button>
    </div></div>`);
  const sid = pane?.dataset.sid, pre = $('pre', card);
  pre.textContent = ev.sql || '';
  $('.dw-t', card).textContent = t('Écrire dans « {source} »', { source: ev.sourceName || ev.source || '' });
  if (sid && live !== false && !x.following()) {
    x.api('GET', `/api/sessions/${sid}/privacy/write/${encodeURIComponent(ev.id)}`).then(r => { if (typeof r?.sql === 'string') pre.textContent = r.sql; }).catch(() => {});
  }
  decide(card, ev); deskNote(card);
  if (pane && !live && !x.isPending(pane, ev.id)) x.closeCard(card, null);
  return card;
}

// ---------- The level in the settings ----------

/**
 * The level of confidentiality of one place of the settings: 4 segments, and from where it comes.
 * draft.privacy: the level of this place ('' = inherited). above: the chain of the levels above ([] for the application).
 */
export function privacyField({ draft, above, pick }) {
  const top = !above.length, inh = pick(above, 'privacy');
  const f = x.h(`<div class="field priv-field"><span class="field-label">${x.ico('shield-check')}<span>${t('Confidentialité')}</span></span><div data-slot="seg"></div>${top ? '' : `<span class="lv-from">${x.ico('arrow-bend-left-up')}<span></span></span>`}</div>`);
  const opts = [...(top ? [] : [{ value: '', label: t('Hérité'), icon: 'arrow-bend-left-up' }]), ...LEVELS().map(l => ({ value: l.id, label: l.name, icon: l.icon }))];
  const seg = x.segmented({ value: draft.privacy || (top ? 'open' : ''), options: opts, label: t('Confidentialité'), onChange: v => { draft.privacy = v; } });
  for (const b of $$('button', seg)) b.dataset.lv = b.dataset.v;
  $('[data-slot=seg]', f).replaceWith(seg);
  const from = $('.lv-from span', f);
  if (from) from.textContent = `${inh.lvl ? FROM()[inh.lvl] || '' : t('Par défaut')} · ${levelOf(inh.value || 'open').name}`;
  const desc = x.h('<p class="priv-desc"></p>');
  const paintDesc = () => { const id = draft.privacy || (top ? 'open' : inh.value || 'open'); desc.dataset.lv = id; desc.innerHTML = `${lvIcon(id)}<span></span>`; $('span', desc).textContent = DESCRIPTIONS()[id]; };
  seg.addEventListener('click', () => setTimeout(paintDesc));
  paintDesc();
  f.append(desc);
  seg.classList.add('priv-seg');
  return f;
}

// ---------- Data sources (organization settings, tab "Données") ----------

const TYPES = () => [
  { value: 'csv', label: 'CSV', icon: 'file-csv', file: true },
  { value: 'sqlite', label: 'SQLite', icon: 'file-sql', file: true },
  { value: 'postgres', label: 'PostgreSQL', icon: 'database', port: 5432 },
  { value: 'mysql', label: 'MySQL', icon: 'database', port: 3306 },
  { value: 'sqlserver', label: 'SQL Server', icon: 'database', port: 1433 },
];
const typeOf = v => TYPES().find(o => o.value === v) || TYPES()[0];
const list = r => Array.isArray(r) ? r : r?.sources || [];

// Hosts that commands reach without a question at 'protected' and above (the same list as server/privacy/guard.mjs).
const DEFAULT_HOSTS = ['registry.npmjs.org', '*.npmjs.org', 'github.com', '*.githubusercontent.com', 'pypi.org', 'files.pythonhosted.org', 'crates.io', 'static.crates.io', 'rubygems.org', 'proxy.golang.org'];

/** The hosts that a command may reach from a protected session: the usual ones of development, and a list of the organization. */
function domainsBlock(org) {
  let list = [...(org.allowedDomains || [])];
  const el = x.h(`<section class="dom-block"><h3 class="pl-sub">${x.ico('globe')}<span>${t('Domaines autorisés')}</span></h3>
    <div class="dom-chips dom-base"></div><div class="dom-chips dom-own"></div>
    <form class="dom-add"><input class="field-input mono" autocomplete="off" spellcheck="false" maxlength="253" placeholder="exemple.com" aria-label="${x.esc(t('Domaine'))}"><button type="submit" class="btn sm">${x.ico('plus')}<span>${t('Ajouter')}</span></button></form></section>`);
  const base = $('.dom-base', el), own = $('.dom-own', el), form = $('.dom-add', el), input = $('input', form);
  for (const d of DEFAULT_HOSTS) { const c = x.h('<span class="dom-chip base"></span>'); c.textContent = d; base.append(c); }
  const save = async next => {
    try { const o = await x.api('PATCH', `/api/orgs/${org.id}`, { allowedDomains: next }); list = [...(o?.allowedDomains || [])]; org.allowedDomains = list; }
    catch (e) { if (!e.cancelled) x.toast(e.message, 'error'); }
    paint();
  };
  function paint() {
    own.replaceChildren();
    for (const d of list) {
      const c = x.h(`<span class="dom-chip"><span></span><button type="button" class="ibtn sm" aria-label="${x.esc(t('Retirer'))}">${x.ico('x')}</button></span>`);
      $('span', c).textContent = d;
      $('button', c).onclick = () => save(list.filter(v => v !== d));
      if (x.following()) $('button', c).hidden = true;
      own.append(c);
    }
  }
  form.onsubmit = e => {
    e.preventDefault();
    const v = input.value.trim().toLowerCase();
    if (!v || list.includes(v) || DEFAULT_HOSTS.includes(v)) { input.value = ''; return; }
    input.value = '';
    save([...list, v]);
  };
  if (x.following()) form.hidden = true;
  paint();
  return el;
}

/** The data sources of an organization: one card each, with its test, its columns, its edit and its removal. */
export function sourcesPane(org, spaceId = '') {
  const base = `/api/orgs/${org.id}${spaceId ? `/spaces/${spaceId}` : ''}/privacy/sources`;
  const el = x.h(`<div class="tab-pane src-pane"><div class="src-top"><h3 class="pl-sub">${x.ico('database')}<span>${t('Sources de données')}</span></h3><button type="button" class="btn sm" data-a="add">${x.ico('plus')}<span>${t('Source')}</span></button></div><div class="src-list"></div></div>`);
  const box = $('.src-list', el);
  if (!spaceId) el.append(domainsBlock(org));
  const status = new Map();   // source id -> 'ok' | 'bad' | 'busy'
  let sources = [];
  const load = async () => {
    try { sources = list(await x.api('GET', base)); } catch (e) { box.innerHTML = `<p class="mcp-load">${x.ico('warning')} ${x.esc(e.message)}</p>`; return; }
    paint();
  };
  const open = src => sourceDialog({ base, src, onDone: load, status });
  $('[data-a=add]', el).onclick = () => open(null);
  if (x.following()) $('[data-a=add]', el).hidden = true;
  function paint() {
    box.replaceChildren();
    if (!sources.length) box.append(x.h(`<p class="src-empty">${x.ico('database')}<span>${t('Aucune source')}</span></p>`));
    for (const s of sources) box.append(card(s));
  }
  function card(s) {
    const ty = typeOf(s.type);
    const where = ty.file ? String(s.file || '').split('/').pop() : [s.host, s.database].filter(Boolean).join(' / ');
    const c = x.h(`<section class="src-card" data-st="${x.esc(status.get(s.id) || '')}">
      <div class="src-head"><span class="src-ic">${x.ico(ty.icon, 'duotone')}</span>
        <div class="src-main"><b><bdi></bdi></b><small></small></div><i class="src-dot" aria-hidden="true"></i>
        <div class="src-acts">
          <button type="button" class="ibtn sm" data-a="test" aria-label="${x.esc(t('Tester'))}" data-tip="${x.esc(t('Tester'))}">${x.ico('plugs-connected')}</button>
          <button type="button" class="ibtn sm" data-a="cols" aria-expanded="false" aria-label="${x.esc(t('Colonnes'))}" data-tip="${x.esc(t('Colonnes'))}">${x.ico('table')}</button>
          <button type="button" class="ibtn sm" data-a="edit" aria-label="${x.esc(t('Modifier'))}" data-tip="${x.esc(t('Modifier'))}">${x.ico('pencil-simple')}</button>
          <button type="button" class="ibtn sm" data-a="del" aria-label="${x.esc(t('Supprimer'))}" data-tip="${x.esc(t('Supprimer'))}">${x.ico('trash')}</button>
        </div></div>
      <div class="src-cls" hidden></div></section>`);
    $('bdi', c).textContent = s.name || ty.label;
    $('small', c).textContent = [ty.label, where].filter(Boolean).join(sep());
    const dot = $('.src-dot', c);
    const paintDot = () => { c.dataset.st = status.get(s.id) || ''; dot.dataset.tip = { ok: t('Connectée'), bad: t('Échec'), busy: t('Test en cours…') }[status.get(s.id)] || t('Pas testée'); };
    paintDot();
    if (x.following()) $('.src-acts', c).hidden = true;
    $('[data-a=test]', c).onclick = async () => {
      status.set(s.id, 'busy'); paintDot();
      try { const r = await x.api('POST', `${base}/${s.id}/test`); status.set(s.id, r.ok === false ? 'bad' : 'ok'); if (r.ok === false) x.toast(r.error || t('Échec'), 'error'); }
      catch (e) { status.set(s.id, 'bad'); x.toast(e.message, 'error'); }
      paintDot();
    };
    $('[data-a=edit]', c).onclick = () => open(s);
    $('[data-a=del]', c).onclick = async () => {
      if (!(await x.confirmBox({ title: t('Supprimer « {name} » ?', { name: s.name || ty.label }), ok: t('Supprimer'), danger: true, icon: 'trash' }))) return;
      try { await x.api('DELETE', `${base}/${s.id}`); status.delete(s.id); load(); } catch (e) { x.toast(e.message, 'error'); }
    };
    const cols = $('[data-a=cols]', c), pane = $('.src-cls', c);
    cols.onclick = () => {
      const open = pane.hidden;
      pane.hidden = !open; cols.setAttribute('aria-expanded', open); cols.classList.toggle('on', open);
      if (open && !pane.firstChild) pane.append(classification({ base, src: s }));
    };
    return c;
  }
  load();
  return el;
}

/** Add or edit a source. A password that is not retyped stays as it is. */
function sourceDialog({ base, src, onDone, status }) {
  const d = { type: src?.type || 'csv', name: src?.name || '', file: src?.file || '', host: src?.host || '', port: src?.port || '', database: src?.database || '', user: src?.user || '', ssl: !!src?.ssl };
  let password, id = src?.id || '';
  const { el, close } = x.dialog(`
    <header><h2>${x.ico('database', 'duotone')} <span>${src ? t('Source') : t('Nouvelle source')}</span></h2></header>
    <div class="body src-form">
      <div class="field"><span class="field-label">${t('Type')}</span><div data-slot="type"></div></div>
      <div class="field"><span class="field-label">${t('Nom')}</span><input class="field-input" data-f="name" maxlength="60" autocomplete="off"></div>
      <div class="field" data-w="file"><span class="field-label">${t('Fichier')}</span><input class="field-input mono" data-f="file" autocomplete="off" spellcheck="false" placeholder="/chemin/clients.csv"></div>
      <div class="field-row" data-w="net"><div class="field"><span class="field-label">${t('Hôte')}</span><input class="field-input mono" data-f="host" autocomplete="off" spellcheck="false" placeholder="localhost"></div>
        <div class="field port"><span class="field-label">${t('Port')}</span><input class="field-input mono" data-f="port" inputmode="numeric" autocomplete="off"></div></div>
      <div class="field" data-w="net"><span class="field-label">${t('Base')}</span><input class="field-input mono" data-f="database" autocomplete="off" spellcheck="false"></div>
      <div class="field-row" data-w="net"><div class="field"><span class="field-label">${t('Utilisateur')}</span><input class="field-input mono" data-f="user" autocomplete="off" spellcheck="false"></div>
        <div class="field"><span class="field-label">${t('Mot de passe')}</span><input class="field-input mono" data-f="password" type="password" autocomplete="new-password" spellcheck="false" placeholder="${src ? '••••••' : ''}"></div></div>
      <div class="field" data-w="net" data-slot="ssl"></div>
      <div class="check-line" role="status" aria-live="polite" hidden></div>
    </div>
    <footer><button class="btn ghost" data-a="test">${x.ico('plugs-connected')}<span>${t('Tester')}</span></button><span class="grow"></span><button class="btn ghost" data-a="cancel">${t('Annuler')}</button><button class="btn accent" data-a="save">${x.ico('floppy-disk')} ${t('Enregistrer')}</button></footer>`, { html: true, className: 'mid' });
  const line = $('.check-line', el);
  const typeDd = x.dropdown({ value: d.type, label: t('Type'), className: 'full', options: TYPES().map(o => ({ value: o.value, label: o.label, icon: `ph ph-${o.icon}` })), onChange: v => { d.type = v; if (!d.port || TYPES().some(o => String(o.port) === String(d.port))) { d.port = typeOf(v).port || ''; $('[data-f=port]', el).value = d.port; } paintType(); } });
  $('[data-slot=type]', el).replaceWith(typeDd);
  $('[data-slot=ssl]', el).append(x.toggle({ checked: d.ssl, label: 'SSL', onChange: v => { d.ssl = v; } }));
  for (const inp of $$('[data-f]', el)) {
    if (inp.dataset.f === 'password') { inp.oninput = () => { password = inp.value; }; continue; }
    inp.value = d[inp.dataset.f] ?? '';
    inp.oninput = () => { d[inp.dataset.f] = inp.value; };
  }
  const paintType = () => { const file = !!typeOf(d.type).file; for (const w of $$('[data-w]', el)) w.hidden = (w.dataset.w === 'file') !== file; };
  paintType();
  const body = () => ({ type: d.type, name: d.name.trim() || typeOf(d.type).label, ...(typeOf(d.type).file ? { file: d.file.trim() } : { host: d.host.trim(), port: d.port ? Number(d.port) : undefined, database: d.database.trim(), user: d.user.trim(), ssl: d.ssl }), ...(password ? { password } : {}) });
  const save = async () => {
    const r = id ? await x.api('PATCH', `${base}/${id}`, body()) : await x.api('POST', base, body());
    id = r?.id || r?.source?.id || id;
    password = undefined;
    return id;
  };
  const show = (kind, msg) => { line.hidden = false; line.className = `check-line ${kind}`; line.innerHTML = `${x.ico(kind === 'ok' ? 'check-circle' : kind === 'bad' ? 'x-circle' : 'circle-notch', kind === 'busy' ? '' : 'fill')}<span>${x.esc(msg)}</span>`; };
  $('[data-a=test]', el).onclick = async e => {
    const b = e.currentTarget; b.disabled = true; show('busy', t('Test en cours…'));
    try {
      await save();
      const r = await x.api('POST', `${base}/${id}/test`);
      status.set(id, r.ok === false ? 'bad' : 'ok');
      r.ok === false ? show('bad', r.error || t('Échec')) : show('ok', t('Connectée'));
    } catch (err) { if (id) status.set(id, 'bad'); show('bad', err.message); }
    b.disabled = false;
  };
  $('[data-a=cancel]', el).onclick = () => { close(); onDone(); };
  $('[data-a=save]', el).onclick = async e => {
    const b = e.currentTarget; b.disabled = true;
    try { await save(); close(); onDone(); } catch (err) { show('bad', err.message); b.disabled = false; }
  };
  setTimeout(() => $('[data-f=name]', el).focus(), 60);
}

const ACTIONS = () => [
  { value: 'mask', label: t('Masquer'), icon: 'eye-slash' },
  { value: 'keep', label: t('Garder'), icon: 'eye' },
  { value: 'drop', label: t('Retirer'), icon: 'prohibit' },
];

/** The columns of a source: one row each, with what Claude gets: masked, kept as is, or removed. */
function classification({ base, src }) {
  const el = x.h(`<div class="cls"><div class="cls-bar"><button type="button" class="btn sm" data-a="run">${x.ico('sparkle')}<span>${t('Analyser')}</span></button><span class="grow"></span><button type="button" class="btn sm accent" data-a="save" hidden>${x.ico('floppy-disk')}<span>${t('Enregistrer')}</span></button></div><div class="cls-body"></div></div>`);
  const body = $('.cls-body', el), runB = $('[data-a=run]', el), saveB = $('[data-a=save]', el);
  let tables = [], cls = {}, dirty = false;
  const setDirty = v => { dirty = v; saveB.hidden = !v; };
  const run = async () => {
    runB.disabled = true;
    body.innerHTML = `<p class="mcp-load">${x.ico('circle-notch')} ${t('Chargement…')}</p>`;
    try {
      const r = await x.api('POST', `${base}/${src.id}/classify`, {});
      tables = r.tables || [];
      cls = {};
      for (const tb of tables) { cls[tb.key] = {}; for (const c of tb.columns) cls[tb.key][c.name] = { action: c.action, kind: c.kind, reason: c.reason }; }
      paint(); setDirty(false);
    } catch (e) { body.innerHTML = `<p class="mcp-load">${x.ico('warning')} ${x.esc(e.message)}</p>`; }
    runB.disabled = false;
  };
  function paint() {
    body.replaceChildren();
    if (!tables.length) body.append(x.h(`<p class="src-empty">${x.ico('table')}<span>${t('Aucune table')}</span></p>`));
    tables.forEach((tb, i) => body.append(tableBlock(tb, i === 0 && tables.length === 1)));
  }
  function tableBlock(tb, openIt) {
    const d = x.h(`<details class="cls-t"${openIt ? ' open' : ''}><summary>${x.ico('caret-right')}${x.ico('table')}<b><bdi></bdi></b><span class="cls-n"></span></summary><div class="cls-rows"></div></details>`);
    $('bdi', d).textContent = tb.name || tb.key;
    const rows = $('.cls-rows', d), n = $('.cls-n', d);
    const count = () => { const m = Object.values(cls[tb.key]).filter(c => c.action === 'mask').length; n.textContent = m ? (many(m) ? t('{n} masquées', { n: m }) : t('{n} masquée', { n: m })) : ''; };
    for (const c of tb.columns) {
      const cur = cls[tb.key][c.name];
      const r = x.h(`<div class="cls-r" data-a="${x.esc(cur.action)}"><span class="cls-c"><code></code><small></small></span><span class="cls-k"></span><span class="cls-seg" role="radiogroup"></span></div>`);
      $('code', r).textContent = c.name;
      $('small', r).textContent = c.type || '';
      const kind = $('.cls-k', r);
      const paintKind = () => { kind.textContent = cur.kind ? kindLabel(cur.kind) : ''; kind.dataset.tip = cur.reason || ''; };
      paintKind();
      const seg = $('.cls-seg', r);
      seg.setAttribute('aria-label', c.name);
      for (const o of ACTIONS()) {
        const b = x.h(`<button type="button" role="radio" data-v="${x.esc(o.value)}" aria-checked="${o.value === cur.action}" aria-label="${x.esc(o.label)}" data-tip="${x.esc(o.label)}">${x.ico(o.icon)}<span>${x.esc(o.label)}</span></button>`);
        b.onclick = () => {
          cur.action = o.value; r.dataset.a = o.value; setDirty(true); count();
          for (const k of $$('button', seg)) k.setAttribute('aria-checked', k === b);
        };
        seg.append(b);
      }
      // A sample of a column that stays as it is: the value is real, shown here only.
      if (c.sample != null && cur.action === 'keep') $('small', r).textContent = [c.type, String(c.sample).slice(0, 24)].filter(Boolean).join(' · ');
      rows.append(r);
    }
    count();
    return d;
  }
  runB.onclick = run;
  saveB.onclick = async () => {
    saveB.disabled = true;
    try { await x.api('PUT', `${base}/${src.id}/classification`, { classification: cls }); setDirty(false); x.toast(t('Colonnes enregistrées.'), 'info', 'check-circle'); }
    catch (e) { if (!e.cancelled) x.toast(e.message, 'error'); }
    saveB.disabled = false;
  };
  if (x.following()) { saveB.remove(); runB.remove(); }
  run();
  return el;
}
