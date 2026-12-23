// Marcel Deck — stats view: live spend, speed, plan limits, history, and the full detail of each session
// (models, agents, turns, files, written summary), with advice to spend less without losing quality.
// app.js passes its helpers in `x` (no globals shared between modules).

import { t, lang, locale, many, comma, pct, langName, sep } from './i18n.js';

/** Same rule as the server: Cerebro is one switch; older organizations only have `smartAgents`. */
export const cerebroOn = o => o?.cerebro?.on ?? (o?.smartAgents !== false);

let x;            // helpers from app.js
let root = null;  // the open view, or null
let sel = null;   // id of the session shown in the detail panel
let detail = null, detailFor = null, detailTimer = null;
let stats = { ledger: {}, rates: null, tz: null };
const limits = new Map();   // org id -> limits answer
let tick = null;
let sortKey = 'speed';
let range = '24h';
let chartHour = '';   // the hour the chart was painted in: it moves on when the hour changes

const FAM_COLORS = { fable: 'var(--accent2)', opus: 'var(--accent)', sonnet: 'var(--run)', haiku: 'var(--done)', autre: 'var(--muted)' };
const FAM_NAMES = { fable: 'Fable', opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', autre: t('Non détaillé') };
const plural = (n, one, other) => many(n) ? other : one;
const family = m => (String(m || '').match(/fable|opus|sonnet|haiku/i)?.[0] || 'autre').toLowerCase();
// Speed levels, in US dollars per hour (converted for display).
const SPEED = [
  { max: 1, key: 'calm', label: t('Calme') },
  { max: 5, key: 'steady', label: t('Soutenue') },
  { max: 15, key: 'fast', label: t('Rapide') },
  { max: Infinity, key: 'runaway', label: t('Emballée') },
];
const AGENT_NAMES = {
  'deck-scout': t('Éclaireur'), 'deck-checker': t('Vérificateur'), 'deck-builder': t('Bâtisseur'), 'deck-thinker': t('Architecte'),
  'general-purpose': t('Polyvalent'), Explore: t('Exploration'), Plan: t('Plan'), Claude: t('Agent principal'),
};
const STATUS = { running: t('au travail'), completed: t('terminé'), failed: t('échec'), stopped: t('arrêté'), killed: t('arrêté'), idle: t('en attente'), pending: t('en file'), paused: t('en pause') };

export function initStats(helpers) { x = helpers; }
export const statsOpen = () => !!root;

// ---------- Figures ----------

/** Spend speed in USD per hour over the last 10 minutes (with the live cost of a running turn). */
export function speedOf(s, now = Date.now()) {
  const sum = s.sum || {};
  const pts = [...(sum.spend || [])];
  if (!pts.length) return 0;   // no measured spend (older session): no speed to show
  if (s.status === 'running' || s.status === 'waiting' || pts.at(-1)[1] !== sum.cost) pts.push([now, sum.cost || 0]);
  const from = now - 10 * 60e3;
  let base = null;
  for (const p of pts) { if (p[0] <= from) base = p; else break; }
  const first = pts.find(p => p[0] > from);
  if (!first) return 0;
  // Before the first point of the window the session had the total of the point before. With no point
  // before: a session born in the window started at 0, an older one at its first known total.
  const b = base || [Math.max(from, (s.createdAt || first[0]) - 1), s.createdAt > from ? 0 : first[1]];
  // Over the time up to now, not up to the last point: the speed of an idle session goes down as its last turn ages.
  const dt = Math.max(60e3, now - Math.max(b[0], from));
  return Math.max(0, (pts.at(-1)[1] - b[1]) / dt * 3600e3);
}
const speedLevel = usdH => SPEED.find(l => usdH < l.max);
/** Spend per minute over the last 30 minutes, for the pulse bars. */
function pulse(s, now = Date.now()) {
  const pts = [...(s.sum?.spend || [])];
  if (s.status === 'running' || s.status === 'waiting') pts.push([now, s.sum?.cost || 0]);
  const bins = new Array(30).fill(0);
  for (let i = 1; i < pts.length; i++) {
    const age = now - pts[i][0];
    if (age < 0 || age >= 30 * 60e3) continue;
    bins[29 - Math.floor(age / 60e3)] += Math.max(0, pts[i][1] - pts[i - 1][1]);
  }
  return bins;
}
// Days and hours of the ledger are those of the clock of the server (`stats.tz`), which is the user's
// machine in the app. The page counts in the same zone, so "today" is the same day on both sides.
let clock = null, clockTz;
function clockParts(ts) {
  if (!clock || clockTz !== stats.tz) {
    clockTz = stats.tz;
    const opt = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' };
    try { clock = new Intl.DateTimeFormat('en-CA', { ...opt, timeZone: stats.tz || undefined }); } catch { clock = new Intl.DateTimeFormat('en-CA', opt); }
  }
  const p = {};
  for (const { type, value } of clock.formatToParts(ts)) p[type] = value;
  return p;
}
const dayKey = (ts = Date.now()) => { const p = clockParts(ts); return `${p.year}-${p.month}-${p.day}`; };
const hourKey = (ts = Date.now()) => { const p = clockParts(ts); return `${p.year}-${p.month}-${p.day}T${p.hour}`; };
/** The calendar day `n` days before the day `key`. */
const dayBack = (key, n) => new Date(Date.parse(key + 'T12:00:00Z') - n * 864e5).toISOString().slice(0, 10);
/** Spend of the last `n` calendar days, today included: exactly `n` day buckets, as in the chart. */
function spendDays(orgIds, n) {
  const to = dayKey(), from = dayBack(to, n - 1);
  let total = 0;
  for (const id of orgIds) for (const [k, v] of Object.entries(stats.ledger[id]?.d || {})) if (k >= from && k <= to) total += v.cost || 0;
  return total;
}
function spendMonth(orgId) {
  const m = dayKey().slice(0, 7);
  return Object.entries(stats.ledger[orgId]?.d || {}).filter(([k]) => k.startsWith(m)).reduce((a, [, v]) => a + v.cost, 0);
}
/**
 * Tokens of today: `io` read and written by the model, `cache` apart. A day written before the kinds
 * were kept holds one count for all of them: `known` is false when today has nothing else.
 */
function tokensToday(orgIds) {
  const out = { io: 0, cache: 0, known: false }, today = dayKey();
  let old = 0;
  for (const id of orgIds) {
    const d = stats.ledger[id]?.d?.[today];
    if (!d) continue;
    if (!d.tok) { old += d.tokens || 0; continue; }
    const io = (d.tok.input || 0) + (d.tok.output || 0);
    out.known = true; out.io += io; out.cache += Math.max(0, (d.tokens || 0) - io);
  }
  // A count without its kinds is nearly all cache: it goes there when the rest is known, else it is the figure.
  if (out.known || !old) { out.known = true; out.cache += old; } else out.io = old;
  return out;
}
/** True when an organization shown is on a subscription: its amounts are an API-price equivalent, not money spent. */
const anyPlan = () => x.state.orgs.some(o => scopeOrgs().includes(o.id) && o.auth !== 'api');
const allPlan = () => x.state.orgs.filter(o => scopeOrgs().includes(o.id)).every(o => o.auth !== 'api');
const tokIo = tk => (tk?.input || 0) + (tk?.output || 0);
const tokLine = (tk = {}) => t('{in} lus, {out} écrits ; cache : {cw} écrits, {cr} relus', { in: x.fmtTok(tk.input || 0), out: x.fmtTok(tk.output || 0), cw: x.fmtTok(tk.cacheWrite || 0), cr: x.fmtTok(tk.cacheRead || 0) });
const scopeOrgs = () => x.state.ui.statsScope === 'org' ? [x.activeOrg().id] : x.state.orgs.map(o => o.id);
const scopeSessions = () => [...x.state.sessions.values()].filter(s => scopeOrgs().includes(s.orgId));
export const ago = ts => {
  const d = Math.round((Date.now() - ts) / 60e3);
  return d < 1 ? t("à l'instant") : d < 60 ? t('il y a {n} min', { n: d }) : d < 1440 ? t('il y a {n} h', { n: Math.round(d / 60) }) : new Date(ts).toLocaleDateString(locale(), { day: 'numeric', month: 'short' });
};
const until = iso => {
  if (!iso) return '';
  const m = Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60e3));
  if (m < 60) return t('dans {n} min', { n: m });
  if (m < 1440) return t('dans {h} h {min}', { h: Math.floor(m / 60), min: String(m % 60).padStart(2, '0') });
  return new Date(iso).toLocaleDateString(locale(), { weekday: 'long', hour: '2-digit', minute: '2-digit' });
};
// Rounded to the minute first, then split: 1 h 59 min 40 s is "2 h 00", not "1 h 60".
const dur = ms => { if (ms < 59_500) return `${Math.round(ms / 1000)} s`; const m = Math.round(ms / 60e3); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`; };
export const pctTxt = v => v == null ? '—' : pct(comma() ? String(Math.round(v * 10) / 10).replace('.', ',') : Math.round(v * 10) / 10);
// Hour of the day: "09 h" in French, "09:00" in English.
const hourTxt = (hr, pad = true) => lang() === 'fr' ? `${pad ? String(hr).padStart(2, '0') : hr} h` : `${String(hr).padStart(2, '0')}:00`;

// ---------- Advice ----------

function adviceFor(s, st) {
  const out = [];
  const sm = s.sum || {};
  const fam = family(s.activeModel || s.model);
  const o = x.org(s.orgId);
  if (sm.context?.pct >= 70) out.push({ level: sm.context.pct >= 85 ? 'warn' : 'info', icon: 'stack', text: t('Le contexte est rempli à {pct}. Chaque message relit tout ce contexte. Tapez /compact, ou ouvrez une nouvelle session pour la tâche suivante.', { pct: pctTxt(sm.context.pct) }) });
  if (speedOf(s) >= 15) out.push({ level: 'warn', icon: 'gauge', text: t("Cette session dépense très vite. Vérifiez qu'elle ne tourne pas en boucle (mêmes erreurs, mêmes commandes).") });
  const subs = st ? Object.values(st.agents).filter(a => a.kind === 'sub') : [];
  const heavySubs = subs.filter(a => /opus|fable/.test(family(a.model)) && !/^deck-/.test(a.type));
  if (heavySubs.length && o && !cerebroOn(o)) out.push({ level: 'info', icon: 'users-three', text: (many(heavySubs.length) ? t('{n} sous-agents ont tourné sur {model}. Activez « Cerebro » dans les réglages de {org} : les recherches passeront sur Haiku.', { n: heavySubs.length, model: FAM_NAMES[family(heavySubs[0].model)], org: o.name }) : t('{n} sous-agent a tourné sur {model}. Activez « Cerebro » dans les réglages de {org} : les recherches passeront sur Haiku.', { n: heavySubs.length, model: FAM_NAMES[family(heavySubs[0].model)], org: o.name })) });
  // A short turn: few tokens written and no sub-agent. The count of all tokens says nothing here: each call reads the whole context again.
  const sized = st ? st.turns.filter(tn => tn.out != null) : [];
  if (/opus|fable/.test(fam) && sized.length >= 4) {
    const small = sized.filter(tn => tn.out < 3000 && !tn.subs).length;
    if (small / sized.length > 0.6) out.push({ level: 'info', icon: 'lightning', text: t('La plupart des tours sont courts et simples. Sonnet ferait ce travail pour environ trois à cinq fois moins cher. Changez le modèle depuis la pastille sous la zone de saisie.') });
  }
  if (st && (s.effort === 'max' || s.effort === 'xhigh') && st.turns.length >= 3) out.push({ level: 'info', icon: 'gauge', text: t("L'effort est réglé sur « {level} ». Gardez ce niveau pour les tâches difficiles ; « Auto » suffit au quotidien.", { level: s.effort === 'max' ? t('Maximum') : t('Très élevé') }) });
  return out;
}
function globalAdvice() {
  const out = [];
  for (const o of x.state.orgs.filter(o => scopeOrgs().includes(o.id))) {
    if (!cerebroOn(o)) out.push({ level: 'info', icon: 'users-three', text: t('« Cerebro » est coupé pour {name}. Les sous-agents prennent alors le modèle de la session, souvent le plus cher.', { name: o.name }) });
    const l = limits.get(o.id);
    for (const li of l?.limits || []) if (li.pct >= 80) out.push({ level: 'warn', icon: 'warning', text: t('{name} : limite « {limit} » à {pct}. Réinitialisation {when}.', { name: o.name, limit: t(li.label, { model: li.model }), pct: pctTxt(li.pct), when: until(li.resetsAt) }) });
    if (o.budget && o.auth === 'api') {
      const used = spendMonth(o.id) * rate(o.budget.currency);
      if (used >= o.budget.amount * 0.8) out.push({ level: 'warn', icon: 'wallet', text: t('{name} a utilisé {pct} de son budget du mois.', { name: o.name, pct: pct(Math.round(used / o.budget.amount * 100)) }) });
    }
  }
  const runaway = scopeSessions().filter(s => speedOf(s) >= 15);
  if (runaway.length) out.push({ level: 'warn', icon: 'gauge', text: many(runaway.length) ? t('{n} sessions dépensent plus de {amount} par heure.', { n: runaway.length, amount: x.money(15) }) : t('{n} session dépense plus de {amount} par heure.', { n: runaway.length, amount: x.money(15) }) });
  return out;
}
const rate = cur => stats.rates?.rates?.[cur] || 1;
const adviceHtml = list => list.length ? list.map(a => `<li class="adv ${a.level}">${x.ico(a.icon)}<span>${x.esc(a.text)}</span></li>`).join('') : '';

// ---------- Small graphics ----------

function pulseSvg(bins, level) {
  const max = Math.max(...bins, 1e-9);
  const bars = bins.map((v, i) => { const hgt = v ? Math.max(2, v / max * 18) : 1; return `<rect x="${i * 3}" y="${20 - hgt}" width="2" height="${hgt}" rx="1"/>`; }).join('');
  return `<svg class="pulse ${level}" viewBox="0 0 90 20" preserveAspectRatio="none" aria-hidden="true">${bars}</svg>`;
}
/** A small dial: the needle shows the speed, the coloured arc the level. */
function dial(usdH, big = false) {
  const lv = speedLevel(usdH);
  const pos = Math.min(1, Math.log10(1 + usdH) / Math.log10(1 + 30));   // 0 → 30 $/h, log scale
  const a = Math.PI * (1 - pos), r = 14, cx = 18, cy = 18;
  const nx = cx + Math.cos(a) * (r - 3), ny = cy - Math.sin(a) * (r - 3);
  const arc = (from, to) => { const p = q => [cx + Math.cos(Math.PI * (1 - q)) * r, cy - Math.sin(Math.PI * (1 - q)) * r]; const [x1, y1] = p(from), [x2, y2] = p(to); return `M${x1.toFixed(1)} ${y1.toFixed(1)} A${r} ${r} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`; };
  return `<svg class="dial ${lv.key} ${big ? 'big' : ''}" viewBox="0 0 36 21" aria-hidden="true"><path class="trk" d="${arc(0, 1)}"/><path class="val" d="${arc(0, Math.max(0.02, pos))}"/><line x1="${cx}" y1="${cy}" x2="${nx.toFixed(1)}" y2="${ny.toFixed(1)}"/><circle cx="${cx}" cy="${cy}" r="2"/></svg>`;
}
export function ctxRing(pct, size = 16) {
  const r = 6, c = 2 * Math.PI * r, v = Math.max(0, Math.min(100, pct || 0));
  const lv = v >= 85 ? 'hot' : v >= 70 ? 'warm' : '';
  return `<svg class="ring ${lv}" width="${size}" height="${size}" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="${r}" class="trk"/><circle cx="8" cy="8" r="${r}" class="val" stroke-dasharray="${(v / 100 * c).toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 8 8)"/></svg>`;
}

// ---------- View ----------

// scope: 'org' from the tools of an organization, 'all' from the menu of the application. Unset: as the user left it.
let scopeSeg = null;
export async function openStats(sessionId, scope) {
  if (sessionId) sel = sessionId;
  if (scope && scope !== x.state.ui.statsScope) { x.state.ui.statsScope = scope; x.saveUi(); if (root) { scopeSeg?.setValue(scope); paint(); loadLimits(); } }
  if (!root) {
    x.beforeView?.();   // another full view (Cerebro) gives way
    root = x.h(`<section class="stats" id="statsView" aria-label="${t('Statistiques')}">
      <header class="st-head">
        <div class="st-title"><h1>${t('Statistiques')}</h1><span class="st-live"><span class="orb" data-s="running"></span>${t('en direct')}</span></div>
        <div class="st-tools"><div data-slot="scope"></div>
          <button class="ibtn" data-a="close" aria-label="${t('Revenir aux sessions')}" data-tip="${t('Revenir aux sessions')}" data-kbd="esc">${x.ico('x')}</button></div>
      </header>
      <div class="st-body">
        <div class="st-main">
          <div class="st-kpis" role="list"></div>
          <p class="st-note" hidden></p>
          <div class="st-cols">
            <section class="st-card st-sessions"><div class="st-card-h"><h2>${x.ico('rows')} ${t('Sessions')}</h2><div data-slot="sort"></div></div><div class="st-table" role="table" aria-label="${t('Sessions')}"></div></section>
            <div class="st-side">
              <section class="st-card st-limits"><div class="st-card-h"><h2>${x.ico('hourglass-medium')} ${t('Limites et budgets')}</h2><button class="ibtn sm" data-a="relimit" aria-label="${t('Actualiser les limites')}" data-tip="${t('Actualiser les limites')}">${x.ico('arrow-clockwise')}</button></div><div class="st-limits-b"></div></section>
              <section class="st-card st-history"><div class="st-card-h"><h2>${x.ico('chart-bar')} <span data-slot="spend-title">${t('Dépenses')}</span></h2><div data-slot="range"></div></div><div class="st-chart"></div></section>
              <section class="st-card st-cerebro" hidden><div class="st-card-h"><h2>${x.ico('brain')} ${t('Cerebro')}</h2></div><div class="st-cerebro-b"></div></section>
              <section class="st-card st-advice" hidden><div class="st-card-h"><h2>${x.ico('lightbulb')} <span data-slot="advice-title">${t('Pour dépenser moins')}</span></h2></div><ul class="advice"></ul></section>
            </div>
          </div>
        </div>
        <aside class="st-detail" hidden aria-label="${t('Détail de la session')}"></aside>
      </div>
    </section>`);
    $('[data-a=close]').onclick = () => closeStats();
    $('[data-a=relimit]').onclick = () => loadLimits(true);
    $('[data-slot=scope]').replaceWith(scopeSeg = x.segmented({ value: x.state.ui.statsScope || 'all', label: t('Périmètre'), options: [{ value: 'all', label: t('Toutes') }, { value: 'org', label: x.activeOrg().name }], onChange: v => { x.state.ui.statsScope = v; x.saveUi(); paint(); loadLimits(); } }));
    $('[data-slot=sort]').replaceWith(x.segmented({ value: sortKey, label: t('Trier par'), options: [{ value: 'speed', label: t('Célérité') }, { value: 'cost', label: t('Coût') }, { value: 'recent', label: t('Récent') }], onChange: v => { sortKey = v; paintTable(); } }));
    $('[data-slot=range]').replaceWith(x.segmented({ value: range, label: t('Période'), options: [{ value: '24h', label: t('24 h') }, { value: '30d', label: t('30 jours') }], onChange: v => { range = v; paintChart(); } }));
    root.addEventListener('keydown', e => { if (e.key === 'Escape' && !document.querySelector('.scrim, .pop')) { e.stopPropagation(); sel && !wide() ? closeDetail() : closeStats(); } });
    document.getElementById('app').append(root);
    document.getElementById('stage').inert = true;
    document.getElementById('app').classList.add('stats-on');
    x.markStatsButton(true);
  }
  try { stats = await x.api('GET', '/api/stats'); } catch { /* keep the last figures */ }
  paint();
  loadLimits();
  if (sel) openDetail(sel);
  clearInterval(tick);
  tick = setInterval(() => { if (root) { paintKpis(); paintTable(); if (chartHour !== hourKey()) paintChart(); } }, 5000);
  setTimeout(() => $('[data-a=close]')?.focus({ preventScroll: true }), 50);
}
export function closeStats() {
  if (!root) return;
  clearInterval(tick); clearTimeout(detailTimer);
  root.remove(); root = null; sel = null; detail = null;
  document.getElementById('stage').inert = false;
  document.getElementById('app').classList.remove('stats-on');
  x.markStatsButton(false);
}
const $ = s => root?.querySelector(s);
const wide = () => innerWidth >= 1280;

function paint() { if (!root) return; paintWording(); paintKpis(); paintTable(); paintLimits(); paintChart(); paintAdvice(); loadCerebro(); }
/** On a subscription the amounts are an equivalent, not a spend: the titles and one note say it. */
function paintWording() {
  const plan = anyPlan();
  $('[data-slot=spend-title]').textContent = plan ? t('Consommation') : t('Dépenses');
  $('[data-slot=advice-title]').textContent = plan ? t('Pour consommer moins') : t('Pour dépenser moins');
  const note = $('.st-note');
  note.hidden = !plan;
  note.innerHTML = plan ? `${x.ico('info')}<span>${t("Pour un forfait Claude, les montants sont un équivalent au tarif de l'API : rien n'est facturé au token. Ils servent à comparer, pas à prévoir une facture.")}</span>` : '';
}

/** Live figures of one session changed (WebSocket). */
export function onLive(id) {
  if (!root) return;
  paintKpis(); paintTable();
  if (sel === id) { clearTimeout(detailTimer); detailTimer = setTimeout(() => openDetail(id, true), 1500); }
}
/** The session list changed. */
export function onSessions() { if (root) { paintWording(); paintKpis(); paintTable(); paintAdvice(); if (sel && !x.state.sessions.has(sel)) closeDetail(); } }
/** Currency or rates changed. */
export function onMoney() { if (root) { paint(); if (sel && detail) paintDetail(); } }
export async function refreshLedger() { if (!root) return; try { stats = await x.api('GET', '/api/stats'); paintKpis(); paintChart(); paintLimits(); } catch { /* ignore */ } }

function paintKpis() {
  const orgs = scopeOrgs(), list = scopeSessions();
  const active = list.filter(s => s.status === 'running' || s.status === 'waiting');
  const flow = list.reduce((a, s) => a + speedOf(s), 0);
  const tk = tokensToday(orgs);
  // The cost of a running turn is not in the ledger yet: the session carries it (its total less what is stored).
  const live = list.reduce((a, s) => a + (s.sum?.estimated ? Math.max(0, (s.sum.cost || 0) - (s.cost || 0)) : 0), 0);
  const tokSub = !tk.known ? t('{n} tokens, cache compris', { n: x.fmtTok(tk.io) }) : t('{n} tokens', { n: x.fmtTok(tk.io) }) + (tk.cache ? sep() + t('{n} en cache', { n: x.fmtTok(tk.cache) }) : '');
  const items = [
    { k: t("Aujourd'hui"), v: x.money(spendDays(orgs, 1) + live), sub: tokSub, tip: t('Tokens lus et écrits par le modèle. Les tokens du cache sont comptés à part.') },
    { k: t('7 jours'), v: x.money(spendDays(orgs, 7) + live) },
    { k: t('30 jours'), v: x.money(spendDays(orgs, 30) + live) },
    { k: t('Débit actuel'), v: `${x.money(flow)}/h`, sub: dialLabel(flow), dial: flow },
    { k: t('Sessions actives'), v: String(active.length), sub: t('{n} au total', { n: list.length }) },
  ];
  $('.st-kpis').innerHTML = items.map(i => `<div class="kpi" role="listitem"><span class="k">${x.esc(i.k)}</span><span class="v">${i.dial != null ? dial(i.dial, true) : ''}<b>${x.esc(i.v)}</b></span>${i.sub ? `<span class="s"${i.tip ? ` data-tip="${x.esc(i.tip)}"` : ''}>${x.esc(i.sub)}</span>` : ''}</div>`).join('');
}
const dialLabel = usdH => speedLevel(usdH).label;

function sortedSessions() {
  const list = scopeSessions().map(s => ({ s, speed: speedOf(s) }));
  if (sortKey === 'cost') list.sort((a, b) => (b.s.sum?.cost || 0) - (a.s.sum?.cost || 0));
  else if (sortKey === 'recent') list.sort((a, b) => (b.s.updatedAt || 0) - (a.s.updatedAt || 0));
  else list.sort((a, b) => b.speed - a.speed || (b.s.updatedAt || 0) - (a.s.updatedAt || 0));
  return list;
}
function paintTable() {
  const box = $('.st-table');
  const list = sortedSessions();
  if (!list.length) { box.innerHTML = `<p class="st-empty">${x.ico('rocket-launch')} ${t("Aucune session pour l'instant. Les chiffres apparaissent dès le premier message.")}</p>`; return; }
  const multi = scopeOrgs().length > 1;
  const top = list[0]?.speed >= 1 && sortKey === 'speed' ? list[0].s.id : null;
  const plan = anyPlan();
  box.innerHTML = `<div class="st-row st-th" role="row"><span role="columnheader">${t('Session')}</span><span role="columnheader">${t('Modèle')}</span><span role="columnheader">${t('Agents')}</span><span role="columnheader">${t('Contexte')}</span><span role="columnheader" data-tip="${x.esc(t('Tokens lus et écrits par le modèle. Les tokens du cache sont comptés à part.'))}">${t('Tokens')}</span><span role="columnheader"${plan ? ` data-tip="${x.esc(x.planTip())}"` : ''}>${plan ? t('Éq. API') : t('Coût')}</span><span role="columnheader">${t('Célérité')}</span></div>`
    + list.map(({ s, speed }) => {
      const sm = s.sum || {}, lv = speedLevel(speed), st = x.status(s);
      const o = x.org(s.orgId);
      const cost = `${sm.estimated ? '≈ ' : ''}${x.money(sm.cost || 0)}`;
      return `<button type="button" class="st-row ${sel === s.id ? 'on' : ''} ${s.id === top ? 'top' : ''}" role="row" data-id="${s.id}" aria-label="${x.esc(t('{title}, {cost}, célérité {level}', { title: s.title, cost: x.costText(sm.cost || 0, s.orgId, sm.estimated), level: lv.label }))}">
        <span class="c-name" role="cell"><span class="orb" data-s="${st}"></span><span class="nm"><b>${x.esc(s.title)}</b><small>${multi ? `${x.esc(o?.name || '')} / ` : ''}${x.esc(s.project)}</small></span></span>
        <span class="c-model" role="cell">${x.esc(x.modelName(s.orgId, x.agentOf(s).model))}${x.agentOf(s).effort ? `<small>${x.esc(x.effortLabel(x.agentOf(s).effort))}</small>` : ''}</span>
        <span class="c-agents" role="cell">${sm.subs ? `${x.ico('users-three')}${sm.subs}${sm.subsRunning ? `<i class="live">${sm.subsRunning}</i>` : ''}` : '<span class="dim">—</span>'}</span>
        <span class="c-ctx" role="cell">${sm.context ? `${ctxRing(sm.context.pct)}${pctTxt(sm.context.pct)}` : '<span class="dim">—</span>'}</span>
        <span class="c-tok" role="cell">${sm.tokens ? x.fmtTok(sm.tokens) : '<span class="dim">—</span>'}</span>
        <span class="c-cost" role="cell">${cost}${sm.estimated ? `<small>${t('estimé')}</small>` : ''}</span>
        <span class="c-speed ${lv.key}" role="cell">${pulseSvg(pulse(s), lv.key)}<span class="sp">${dial(speed)}<span>${speed >= 0.005 ? `${x.money(speed)}/h` : lv.label}</span></span></span>
      </button>`;
    }).join('');
  for (const b of box.querySelectorAll('.st-row[data-id]')) b.onclick = () => openDetail(b.dataset.id);
}

// ---------- Limits ----------

async function loadLimits(force) {
  const orgs = x.state.orgs.filter(o => scopeOrgs().includes(o.id));
  await Promise.all(orgs.map(async o => {
    // The answer goes through the app: the rings of the top bar and this view hold the same figures.
    try { x.onLimits(o.id, await x.api('GET', `/api/orgs/${o.id}/limits${force ? '?force=1' : ''}`)); } catch (e) { if (!limits.has(o.id)) limits.set(o.id, { available: false, error: e.message, limits: [] }); }
  }));
  paintLimits(); paintAdvice();
}
/** Limits pushed by the server (or just read): an open view shows them at once. */
export function onLimits(orgId, data) {
  if (data) limits.set(orgId, data); else limits.delete(orgId);   // nothing: the account changed and is not read yet
  if (root) { paintLimits(); paintAdvice(); }
}
/** 'hot', 'warm' or '' for one limit. Claude's own level first; a reached limit is hot even when the figure reads 99. */
export const limLevel = r => r.severity === 'critical' || r.full || r.status === 'rejected' || r.pct >= 90 ? 'hot' : r.severity === 'warning' || r.status === 'allowed_warning' || r.pct >= 70 ? 'warm' : '';
function bar(pct, cls = '', lv) {
  const v = Math.max(0, Math.min(100, pct || 0));
  lv ??= v >= 90 ? 'hot' : v >= 70 ? 'warm' : '';
  return `<span class="lbar ${lv} ${cls}" role="img" aria-label="${pctTxt(v)}"><i style="width:${v}%"></i></span>`;
}
/** Head of one organization in a list of limits: tile, name, plan. */
export const limitHead = (o, l) => `<div class="lim-org">${x.miniTile(o, 'width:22px;height:22px;font-size:12px;border-radius:7px')}<b>${x.esc(o.name)}</b><small>${o.auth === 'api' ? t('Clé API') : (l?.plan ? t('Forfait {plan}', { plan: x.esc(l.plan[0].toUpperCase() + l.plan.slice(1)) }) : t('Compte Claude'))}</small></div>`;
/** The limits of one Claude account: one row per limit, the extra credits, and a note when the figures are missing or old. */
export function limitRows(l) {
  if (!l) return `<p class="lim-note">${x.ico('circle-notch')} ${t('Lecture des limites…')}</p>`;
  const rows = (l.limits || []).map(li => {
    const done = li.full || li.status === 'rejected', when = li.resetsAt ? until(li.resetsAt) : '';
    return `<div class="lim"><span class="lim-l">${x.esc(t(li.label, { model: li.model }))}</span>${bar(done ? 100 : li.pct, '', limLevel(li))}<span class="lim-v">${pctTxt(li.pct)}</span>${done && when ? `<span class="lim-r warn">${t('Limite atteinte. Remise à zéro {when}.', { when })}</span>` : when ? `<span class="lim-r">${t('Remise à zéro {when}', { when })}</span>` : ''}</div>`;
  }).join('');
  const extra = l.extra ? `<div class="lim"><span class="lim-l">${t('Crédits en plus')}</span>${bar(l.extra.limit ? l.extra.used / l.extra.limit * 100 : 0)}<span class="lim-v">${l.extra.used ?? 0} / ${l.extra.limit ?? '∞'} ${x.esc(l.extra.currency)}</span></div>` : '';
  // A setup token (CLAUDE_CODE_OAUTH_TOKEN) can run sessions but cannot read the plan limits.
  // Claude still reports a limit that comes near during a turn: the rows above then hold that one.
  const note = !l.available ? `<p class="lim-note">${l.error ? t("Limites illisibles pour l'instant. Vérifiez la connexion dans les réglages.") : t('Ce jeton ne donne pas accès aux limites du forfait. Le deck affiche une limite dès que Claude la signale proche.')}</p>`
    : l.stale ? `<p class="lim-note warn">${x.ico('warning')} ${t('Chiffres peut-être anciens : la dernière lecture a échoué.')}</p>` : '';
  return rows + extra + note;
}
function paintLimits() {
  const box = $('.st-limits-b');
  if (!box) return;
  const orgs = x.state.orgs.filter(o => scopeOrgs().includes(o.id));
  box.innerHTML = orgs.map(o => {
    const l = limits.get(o.id);
    const head = limitHead(o, l);
    let body = '';
    if (o.auth === 'api') {
      const month = spendMonth(o.id);
      if (o.budget) {
        const used = month * rate(o.budget.currency), pct = used / o.budget.amount * 100;
        const fmt = v => new Intl.NumberFormat(locale(), { style: 'currency', currency: o.budget.currency }).format(v);
        body = `<div class="lim"><span class="lim-l">${t('Budget du mois')}</span>${bar(pct)}<span class="lim-v">${t('{used} sur {total}', { used: fmt(used), total: fmt(o.budget.amount) })}</span></div><button type="button" class="linkish" data-budget="${o.id}">${x.ico('pencil-simple')}${t('Changer le budget')}</button>`;
      } else {
        body = `<div class="lim"><span class="lim-l">${t('Ce mois')}</span><span class="lim-v solo">${x.money(month)}</span></div><p class="lim-note">${t("Une clé API n'a pas de limite de forfait : elle paie chaque token.")}</p><button type="button" class="linkish" data-budget="${o.id}">${x.ico('wallet')}${t('Fixer un budget mensuel')}</button>`;
      }
    } else body = limitRows(l);
    return `<div class="lim-block">${head}${body}</div>`;
  }).join('');
  for (const b of box.querySelectorAll('[data-budget]')) b.onclick = () => budgetDialog(x.org(b.dataset.budget));
}
// ---------- Cerebro: what delegation saved, the brain, the councils, OpenRouter ----------

const cerebroStats = new Map();   // org id -> figures of /api/orgs/:id/cerebro/stats
let cerebroAt = 0;
async function loadCerebro(force = false) {
  const orgs = x.state.orgs.filter(o => scopeOrgs().includes(o.id) && cerebroOn(o));
  paintCerebro();
  if (!force && Date.now() - cerebroAt < 30e3 && orgs.every(o => cerebroStats.has(o.id))) return;
  cerebroAt = Date.now();
  await Promise.all(orgs.map(o => x.api('GET', `/api/orgs/${o.id}/cerebro/stats`).then(r => cerebroStats.set(o.id, r)).catch(() => {})));
  paintCerebro();
}
function paintCerebro() {
  const card = $('.st-cerebro'), box = $('.st-cerebro-b');
  if (!card || !box) return;
  const orgs = x.state.orgs.filter(o => scopeOrgs().includes(o.id) && cerebroOn(o));
  card.hidden = !orgs.length;
  box.innerHTML = orgs.map(o => {
    const r = cerebroStats.get(o.id);
    if (!r) return `<div class="lim-block">${limitHead(o)}<p class="lim-note">${x.ico('circle-notch')} ${t('Lecture…')}</p></div>`;
    const m = r.month, d = r.delegation;
    const rows = [];
    // Delegation: what the sub-agents off Opus cost, and the same tokens on Opus.
    rows.push(d.byModel.length
      ? `<div class="lim"><span class="lim-l">${t('Économie estimée')}</span><span class="lim-v solo">${x.money(d.saved)}</span><span class="lim-r">${t('{cost} au lieu de {opus} sur Opus, pour {n} tokens délégués', { cost: x.money(d.cost), opus: x.money(d.opus), n: x.fmtTok(d.byModel.reduce((a, b) => a + b.tokens, 0)) })}</span></div>`
      : `<div class="lim"><span class="lim-l">${t('Économie estimée')}</span><span class="lim-v">—</span><span class="lim-r">${t("Aucun travail délégué pour l'instant.")}</span></div>`);
    if (d.byModel.length) rows.push(`<ul class="cb-st-models">${d.byModel.slice(0, 4).map(b => `<li><span>${x.esc(x.modelLabel?.(o.id, b.model) || b.model)}</span><span>${t('{n} tokens', { n: x.fmtTok(b.tokens) })} · ${x.money(b.cost)}</span></li>`).join('')}</ul>`);
    rows.push(m.brainSearches
      ? `<div class="lim"><span class="lim-l">${t('Cerveau')}</span><span class="lim-v solo">${t('{hits} sur {n}', { hits: m.brainHits, n: m.brainSearches })}</span><span class="lim-r">${t('recherches du mois servies par le cerveau, sans nouvelle recherche')}</span></div>`
      : `<div class="lim"><span class="lim-l">${t('Cerveau')}</span><span class="lim-v">—</span><span class="lim-r">${t('Aucune recherche dans le cerveau ce mois-ci.')}</span></div>`);
    rows.push(`<div class="lim"><span class="lim-l">${t('Conseils 360')}</span><span class="lim-v solo">${t('{n} acceptés', { n: m.councils })}${m.refused ? ` · ${t('{n} refusés', { n: m.refused })}` : ''}</span></div>`);
    if (r.keySet || m.openrouter) rows.push(`<div class="lim"><span class="lim-l">${t('OpenRouter ce mois')}</span><span class="lim-v solo">${x.money(m.openrouter)}</span></div>`);
    if (r.autoApprove) rows.push(r.capUsd != null
      ? `<div class="lim"><span class="lim-l">${t('Acceptations automatiques')}</span>${bar(r.capUsd ? m.auto / r.capUsd * 100 : 100)}<span class="lim-v">${t('{used} sur {total}', { used: x.money(m.auto), total: x.money(r.capUsd) })}</span></div>`
      : `<p class="lim-note">${t('Acceptation automatique sans plafond : Marcel Deck demande à chaque fois.')}</p>`);
    return `<div class="lim-block">${limitHead(o)}${rows.join('')}</div>`;
  }).join('');
}

function budgetDialog(o) {
  const cur = o.budget?.currency || x.currency();
  const { el, close } = x.dialog(`<header><h2>${x.ico('wallet')} ${t('Budget mensuel')}</h2><p>${t('{name} : le deck vous prévient à 80 % du budget.', { name: x.esc(o.name) })}</p></header>
    <div class="body"><div class="row2"><div class="field"><span class="field-label">${t('Montant')}</span><input class="field-input" id="bd-amt" inputmode="decimal" placeholder="${t('Par exemple : 50')}" value="${o.budget ? (comma() ? String(o.budget.amount).replace('.', ',') : String(o.budget.amount)) : ''}"></div><div class="field"><span class="field-label">${t('Monnaie')}</span><div data-slot="c"></div></div></div></div>
    <footer>${o.budget ? `<button class="btn danger iconable" data-a="rm" aria-label="${t('Retirer le budget')}">${x.ico('trash')}<span class="lbl">${t('Retirer')}</span></button><span class="grow"></span>` : ''}<button class="btn ghost" data-a="no">${t('Annuler')}</button><button class="btn accent" data-a="ok">${x.ico('check')} ${t('Enregistrer')}</button></footer>`, { html: true });
  const dd = x.dropdown({ value: cur, label: t('Monnaie'), className: 'full', options: x.CURRENCIES.map(([c, n]) => ({ value: c, label: `${c}, ${n}` })) });
  el.querySelector('[data-slot=c]').replaceWith(dd);
  const save = async budget => { try { await x.api('PATCH', `/api/orgs/${o.id}`, { budget }); close(); setTimeout(paintLimits, 200); } catch (e) { x.toast(e.message, 'error'); } };
  el.querySelector('[data-a=no]').onclick = close;
  el.querySelector('[data-a=rm]')?.addEventListener('click', () => save(null));
  el.querySelector('[data-a=ok]').onclick = () => {
    const amount = Number(el.querySelector('#bd-amt').value.replace(/\s/g, '').replace(',', '.'));
    if (!(amount > 0)) return x.toast(t('Entrez un montant supérieur à zéro.'), 'info', 'wallet');
    save({ amount, currency: dd.getValue() });
  };
  setTimeout(() => el.querySelector('#bd-amt').focus(), 60);
}

// ---------- History chart ----------

function paintChart() {
  const box = $('.st-chart');
  if (!box) return;
  const orgs = scopeOrgs();
  let cols = [];
  const now = Date.now();
  chartHour = hourKey(now);
  if (range === '24h') {
    const seen = new Set();
    for (let i = 23; i >= 0; i--) {
      const k = hourKey(now - i * 3600e3), hr = +k.slice(11);
      if (seen.has(k)) continue;   // the hour the clocks go back comes twice: one column
      seen.add(k);
      const v = orgs.reduce((a, id) => a + (stats.ledger[id]?.h?.[k] || 0), 0);
      cols.push({ v, label: hourTxt(hr), tip: `${hourTxt(hr, false)} : ${x.money(v)}`, tick: (23 - i) % 6 === 0 });
    }
  } else {
    const today = dayKey(now);
    for (let i = 29; i >= 0; i--) {
      const k = dayBack(today, i);
      const d = new Date(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10));   // the same calendar day, for its name
      const fam = {}; let v = 0;
      for (const id of orgs) { const day = stats.ledger[id]?.d?.[k]; if (!day) continue; v += day.cost; for (const [f, c] of Object.entries(day.fam || {})) fam[f] = (fam[f] || 0) + c; }
      cols.push({ v, fam, label: d.toLocaleDateString(locale(), { day: 'numeric', month: 'short' }), tip: `${d.toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' })} : ${x.money(v)}`, tick: [1, 8, 15, 22].includes(29 - i) });
    }
  }
  const max = Math.max(...cols.map(c => c.v), 1e-9);
  const total = cols.reduce((a, c) => a + c.v, 0);
  const fams = range === '30d' ? [...new Set(cols.flatMap(c => Object.keys(c.fam || {})))] : [];
  const plan = anyPlan(), cur = x.currency();
  // The history holds the sessions deleted since, and it is converted at the rate of today.
  const notes = [t('Sessions supprimées comprises.')];
  if (cur !== 'USD' && stats.rates?.date && stats.rates.rates?.[cur]) notes.push(t('Converti au taux de la BCE du {date}.', { date: new Date(stats.rates.date + 'T12:00:00').toLocaleDateString(locale(), { day: 'numeric', month: 'long', year: 'numeric' }) }));
  // html-safe: numbers, and tables of colors and names
  box.innerHTML = `<div class="ch-total"><b>${x.money(total)}</b><span>${range === '24h' ? t('sur 24 heures') : t('sur 30 jours')}${allPlan() ? sep() + t('en équivalent API') : ''}</span></div>
    <div class="ch-bars" role="img" aria-label="${plan ? (range === '24h' ? t('Consommation par heure') : t('Consommation par jour')) : (range === '24h' ? t('Dépenses par heure') : t('Dépenses par jour'))}">${cols.map(c => {
      const hgt = c.v ? Math.max(3, c.v / max * 100) : 0;
      const segs = c.fam && c.v ? Object.entries(c.fam).sort((a, b) => b[1] - a[1]).map(([f, v]) => `<i style="flex:${v};background:${FAM_COLORS[f] || FAM_COLORS.autre}"></i>`).join('') : '<i></i>';
      return `<span class="col" data-tip="${x.esc(c.tip)}"><span class="b" style="height:${hgt}%">${segs}</span></span>`;
    }).join('')}</div>
    <div class="ch-axis" aria-hidden="true">${cols.map(c => `<span>${c.tick ? x.esc(c.label) : ''}</span>`).join('')}</div>
    ${fams.length ? `<div class="ch-legend">${fams.map(f => `<span><i style="background:${FAM_COLORS[f] || FAM_COLORS.autre}"></i>${FAM_NAMES[f] || f}</span>`).join('')}</div>` : ''}
    <p class="ch-note">${x.esc(notes.join(' '))}</p>`;
}

function paintAdvice() {
  const card = $('.st-advice');
  if (!card) return;
  const list = globalAdvice();
  card.hidden = !list.length;
  card.querySelector('.advice').innerHTML = adviceHtml(list);
}

// ---------- Detail of one session ----------

async function openDetail(id, quiet) {
  sel = id;
  const s = x.state.sessions.get(id);
  const aside = $('.st-detail');
  if (!s || !aside) return;
  if (!quiet) { root.classList.add('has-detail'); aside.hidden = false; root.querySelectorAll('.st-row').forEach(r => r.classList.toggle('on', r.dataset.id === id)); }
  if (!quiet && detailFor !== id) aside.innerHTML = `<p class="st-empty">${x.ico('circle-notch')} ${t('Chargement…')}</p>`;
  try { detail = await x.api('GET', `/api/sessions/${id}/stats`); detailFor = id; } catch (e) { aside.innerHTML = `<p class="st-empty">${x.esc(e.message)}</p>`; return; }
  if (sel !== id) return;
  paintDetail();
  if (!quiet && !wide()) aside.querySelector('[data-a=back]')?.focus({ preventScroll: true });
}
function closeDetail() {
  sel = null; detail = null; detailFor = null;
  root?.classList.remove('has-detail');
  const aside = $('.st-detail'); if (aside) { aside.hidden = true; aside.innerHTML = ''; }
  root?.querySelectorAll('.st-row.on').forEach(r => r.classList.remove('on'));
}
function paintDetail() {
  const s = x.state.sessions.get(sel), st = detail, aside = $('.st-detail');
  if (!s || !st || !aside) return;
  const scroll = aside.scrollTop;
  const sm = s.sum || st.sum || {};
  const speed = speedOf(s), lv = speedLevel(speed);
  const o = x.org(s.orgId);
  const agents = Object.values(st.agents || {}).sort((a, b) => (a.kind === 'main' ? -1 : b.kind === 'main' ? 1 : (b.startedAt || 0) - (a.startedAt || 0)));
  const models = Object.entries(st.models || {}).sort((a, b) => b[1].cost - a[1].cost);
  const mTotal = models.reduce((a, [, m]) => a + m.cost, 0) || 1;
  const files = Object.entries(st.files || {}).sort((a, b) => (b[1].edits - a[1].edits) || (b[1].at || 0) - (a[1].at || 0));
  const edited = files.filter(([, f]) => f.edits), read = files.filter(([, f]) => !f.edits && f.reads);
  const active = (st.turns || []).reduce((a, t) => a + (t.ms || 0), 0);
  // The four kinds with the running turn (`sum.tok`), so the line under the figure adds up to it.
  const tk = sm.tok || st.tokens || {};
  const plan = x.planOrg(s.orgId);
  const tokCell = v => `<small data-tip="${x.esc(tokLine(v))}">${x.fmtTok(tokIo(v))}</small>`;
  const advice = adviceFor(s, st);
  const agentName = a => a.kind === 'main' ? t('Agent principal') : (AGENT_NAMES[a.type] || a.type);
  const modelOf = m => m ? x.modelLabel(s.orgId, m) : '—';

  // html-safe: numbers and the tables of families
  aside.innerHTML = `
    <header class="dt-head">
      <button class="ibtn sm" data-a="back" aria-label="${t('Fermer le détail')}" data-tip="${t('Fermer le détail')}">${x.ico(wide() ? 'x' : 'arrow-left')}</button>
      <div class="dt-t"><span class="orb" data-s="${x.status(s)}"></span><div><h2>${x.esc(s.title)}</h2><small><bdi dir="ltr">${x.esc(x.shortPath(s.cwd))}</bdi>  /  ${x.esc(o?.name || '')}</small></div></div>
      <button class="btn sm ghost" data-a="open">${x.ico('arrow-square-out')} ${t('Ouvrir')}</button>
    </header>
    <div class="dt-kpis">
      <div${plan ? ` data-tip="${x.esc(x.planTip())}"` : ''}><span class="k">${plan ? t('Équivalent API') : t('Coût')}</span><b>${sm.estimated ? '≈ ' : ''}${x.money(sm.cost || 0)}</b>${sm.estimated ? `<small>${t('dont une part estimée')}</small>` : st.overhead ? `<small>${t('+ {amount} de compte rendu', { amount: x.money(st.overhead) })}</small>` : ''}</div>
      <div><span class="k">${t('Célérité')}</span><b class="sp ${lv.key}">${dial(speed)}${speed >= 0.005 ? `${x.money(speed)}/h` : lv.label}</b></div>
      <div><span class="k">${t('Contexte')}</span><b>${sm.context ? `${ctxRing(sm.context.pct, 18)}${pctTxt(sm.context.pct)}` : '—'}</b>${sm.context ? `<small>${t('{used} sur {total}', { used: x.fmtTok(sm.context.used), total: x.fmtTok(sm.context.max) })}</small>` : ''}</div>
      <div><span class="k">${t('Tokens')}</span><b>${x.fmtTok(tokIo(tk))}</b><small>${x.esc(tokLine(tk))}</small></div>
      <div><span class="k">${t('Temps de travail')}</span><b>${active ? dur(active) : '—'}</b><small>${plural((st.turns || []).length, t('{n} tour', { n: (st.turns || []).length }), t('{n} tours', { n: (st.turns || []).length }))}</small></div>
      <div><span class="k">${t('Réglages')}</span><b class="sm">${x.esc(x.modelName(s.orgId, x.agentOf(s).model))}</b><small>${x.esc(t('Effort {level}', { level: x.effortLabel(x.agentOf(s).effort) }))}${s.ultracode ? ', Ultracode' : ''}</small></div>
    </div>
    ${advice.length ? `<ul class="advice">${adviceHtml(advice)}</ul>` : ''}
    <section class="dt-sec"><h3>${x.ico('users-three')} ${t('Agents')} <small>${agents.length}</small></h3>
      <div class="ag-list">${agents.map(a => `<div class="ag ${a.kind}">
        <span class="ag-dot" data-s="${a.status === 'running' ? 'running' : a.status === 'failed' ? 'error' : 'idle'}"></span>
        <span class="ag-n"><b>${x.esc(agentName(a))}</b><small>${x.esc(a.description || (a.kind === 'main' ? t('Conversation de la session') : ''))}</small></span>
        <span class="ag-m">${x.esc(modelOf(a.model))}<small>${a.kind === 'main' ? t('effort {level}', { level: x.esc(x.effortLabel(x.agentOf(s).effort)) }) : a.effort ? t('effort {level}', { level: x.esc(x.effortLabel(a.effort)) }) : (a.requestedModel ? t('demandé : {model}', { model: x.esc(a.requestedModel) }) : t('réglages de la session'))}</small></span>
        <span class="ag-s">${x.esc(STATUS[a.status] || a.status || '')}<small>${a.toolUses ? plural(a.toolUses, t('{n} outil', { n: a.toolUses }), t('{n} outils', { n: a.toolUses })) : ''}${a.ms ? `, ${dur(a.ms)}` : ''}</small></span>
        <span class="ag-c">${x.money(a.cost || 0)}${tokCell(a.tokens)}</span>
        ${a.summary ? `<p class="ag-sum">${x.esc(a.summary)}</p>` : ''}
      </div>`).join('')}</div>
    </section>
    ${models.length ? `<section class="dt-sec"><h3>${x.ico('cpu')} ${t('Modèles')}</h3>${models.map(([m, v]) => `<div class="mdl"><span class="mdl-n"><i style="background:${FAM_COLORS[family(m)] || FAM_COLORS.autre}"></i>${x.esc(modelOf(m))}</span><span class="lbar"><i style="width:${(v.cost / mTotal * 100).toFixed(1)}%;background:${FAM_COLORS[family(m)] || FAM_COLORS.autre}"></i></span><span class="mdl-v">${x.money(v.cost)}${tokCell(v.tokens)}</span></div>`).join('')}</section>` : ''}
    <section class="dt-sec dt-report"><h3>${x.ico('note')} ${t('Compte rendu')}</h3>
      ${st.report ? `<div class="md">${x.md(st.report.text)}</div><p class="dt-note">${st.report.by === 'local' ? `<span class="lm-badge rec">${x.ico('cpu')}${t('Local')}</span> ${t('Rédigé {when} sur cet ordinateur.', { when: ago(st.report.at) })}` : t('Rédigé {when} par Haiku, pour {cost}.', { when: ago(st.report.at), cost: x.money(st.report.cost || 0) })}</p>` : `<p class="dt-note">${t('Un résumé écrit de ce que la session a fait : objectif, travail fait, fichiers, points ouverts. Haiku le rédige en quelques secondes, pour environ un centime.')}</p>`}
      <button class="btn sm" data-a="report">${x.ico(st.report ? 'arrow-clockwise' : 'sparkle')} ${st.report ? t('Mettre à jour') : t('Rédiger le compte rendu')}</button>
    </section>
    <section class="dt-sec"><h3>${x.ico('clock-counter-clockwise')} ${t('Historique')} <small>${(st.turns || []).length}</small></h3>
      ${(st.turns || []).length ? `<ol class="turns">${[...st.turns].reverse().slice(0, 60).map(tn => `<li class="${tn.ok ? '' : 'bad'}"><span class="tt">${new Date(tn.at).toLocaleString(locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span><span class="tp">${x.esc(tn.prompt)}</span><span class="tm">${dur(tn.ms || 0)}${tn.subs ? sep() + plural(tn.subs, t('{n} agent', { n: tn.subs }), t('{n} agents', { n: tn.subs })) : ''}, ${tn.models.map(f => FAM_NAMES[f] || f).join(' + ') || '—'}</span><span class="tc">${tn.exact === false ? '≈ ' : ''}${x.money(tn.cost)}${tn.exact === false ? `<small>${t('estimé')}</small>` : ''}</span></li>`).join('')}</ol>` : `<p class="dt-note">${t("Aucun tour mesuré pour l'instant.")}</p>`}
    </section>
    <section class="dt-sec"><h3>${x.ico('folder-open')} ${t('Chemins')} <small>${plural(edited.length, t('{n} modifié', { n: edited.length }), t('{n} modifiés', { n: edited.length }))}, ${plural(read.length, t('{n} lu', { n: read.length }), t('{n} lus', { n: read.length }))}, ${plural(st.commands || 0, t('{n} commande', { n: st.commands || 0 }), t('{n} commandes', { n: st.commands || 0 }))}</small></h3>
      <p class="dt-path">${x.ico('folder-simple', 'fill')}<span class="pth"><bdi dir="ltr">${x.esc(x.shortPath(s.cwd))}</bdi></span></p>
      ${edited.length ? `<ul class="files">${edited.slice(0, 40).map(([p, f]) => `<li><span class="fp"><bdi dir="ltr">${x.esc(p)}</bdi></span><span class="fc">${t('{n} modif.', { n: f.edits })}${f.reads ? sep() + t('{n} lect.', { n: f.reads }) : ''}</span></li>`).join('')}</ul>` : ''}
      ${read.length ? `<details class="files-more"><summary>${x.ico('caret-right')} ${t('Fichiers lus seulement ({n})', { n: read.length })}</summary><ul class="files">${read.slice(0, 80).map(([p, f]) => `<li><span class="fp"><bdi dir="ltr">${x.esc(p)}</bdi></span><span class="fc">${t('{n} lect.', { n: f.reads })}</span></li>`).join('')}</ul></details>` : ''}
    </section>`;
  aside.scrollTop = scroll;
  aside.querySelector('[data-a=back]').onclick = () => closeDetail();
  aside.querySelector('[data-a=open]').onclick = () => { const id = sel; closeStats(); x.openSession(id); };
  aside.querySelector('[data-a=report]').onclick = async e => {
    const b = e.currentTarget; b.disabled = true; b.innerHTML = `${x.ico('circle-notch')} ${t('Rédaction…')}`;
    try { const r = await x.api('POST', `/api/sessions/${s.id}/report`, { lang: langName() }); detail.report = r; paintDetail(); refreshLedger(); }
    catch (err) { x.toast(err.message, 'error'); b.disabled = false; b.innerHTML = `${x.ico('sparkle')} ${t('Rédiger le compte rendu')}`; }
  };
}
