// Cerebro, phases 3 to 5: the budget of a council (360 view), the OpenRouter bridge and the monthly counters.
// Rule: no extra cost without the user's approval, except when the organization accepts automatically, under its monthly cap.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const OPENROUTER = 'https://openrouter.ai/api/v1';
const monthKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

// ---------- Monthly counters (DATA_DIR/cerebro/compteur.json) ----------

let counters = null, countersFile = null, saveTimer = null;
const zeroMonth = () => ({ auto: 0, approved: 0, openrouter: 0, councils: 0, refused: 0, brainHits: 0, brainSearches: 0, ext: {}, local: { calls: 0, tokens: 0 } });

function load(dataDir) {
  const file = path.join(dataDir, 'cerebro', 'compteur.json');
  if (counters && countersFile === file) return counters;
  countersFile = file;
  try { counters = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { counters = {}; }
  return counters;
}
/** Writes the counters now (the server stops, or a test reads the file). */
export function flushCounters() {
  if (!counters || !countersFile) return;
  clearTimeout(saveTimer); saveTimer = null;
  try { fs.mkdirSync(path.dirname(countersFile), { recursive: true, mode: 0o700 }); fs.writeFileSync(countersFile, JSON.stringify(counters, null, 1), { mode: 0o600 }); } catch { /* folder gone */ }
}
const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(flushCounters, 800); saveTimer.unref?.(); };

/** The counters of one organization for a month ('YYYY-MM', this month by default). */
export function month(dataDir, orgId, key = monthKey()) {
  const all = load(dataDir);
  return { ...zeroMonth(), ...(all[orgId]?.[key] || {}) };
}
function bump(dataDir, orgId, fn) {
  const all = load(dataDir), key = monthKey();
  const o = all[orgId] ||= {};
  const m = o[key] = { ...zeroMonth(), ...(o[key] || {}) };
  fn(m);
  // Keep 24 months.
  for (const k of Object.keys(o).sort().slice(0, -24)) delete o[k];
  saveSoon();
  return m;
}
const usd = n => +Number(n || 0).toFixed(6);

/** A brain search: `hit` when it found at least one note (an answer served without a new search). */
export const noteBrainSearch = (dataDir, orgId, hit) => bump(dataDir, orgId, m => { m.brainSearches++; if (hit) m.brainHits++; });
/** A council budget answered: approved (auto or by the user) or refused. */
export const noteBudget = (dataDir, orgId, { approved, auto, estimate }) => bump(dataDir, orgId, m => {
  if (!approved) { m.refused++; return; }
  m.councils++; m.approved = usd(m.approved + estimate); if (auto) m.auto = usd(m.auto + estimate);
});
/** A paid OpenRouter call: its real cost, by model. */
export const noteExternal = (dataDir, orgId, model, cost) => bump(dataDir, orgId, m => {
  m.openrouter = usd(m.openrouter + cost);
  const e = m.ext[model] ||= { calls: 0, cost: 0 };
  e.calls++; e.cost = usd(e.cost + cost);
});

/** A job done by a local model (free, on this device): calls and tokens, the Claude work it saved. */
export const noteLocal = (dataDir, orgId, tokens) => bump(dataDir, orgId, m => {
  m.local = { calls: (m.local?.calls || 0) + 1, tokens: (m.local?.tokens || 0) + Math.max(0, Math.round(Number(tokens) || 0)) };
});

// ---------- Settings ----------

/** Cerebro settings of an organization, with the defaults. */
export const settingsOf = org => ({ autoApprove: false, monthlyCap: null, councilModels: [], ...(org?.cerebro || {}) });

/**
 * Cleans the Cerebro part of an organization update. Returns the fields to merge into org.cerebro.
 * monthlyCap: { amount, currency } in the currency the user typed it in, or null (no automatic approval above 0).
 */
export function cleanCerebro(body) {
  const out = {};
  if (typeof body.on === 'boolean') out.on = body.on;
  if (typeof body.autoApprove === 'boolean') out.autoApprove = body.autoApprove;
  if (body.monthlyCap === null) out.monthlyCap = null;
  else if (body.monthlyCap && typeof body.monthlyCap === 'object') {
    const amount = Number(body.monthlyCap.amount);
    if (!(amount >= 0) || amount > 1e6) throw new Error('Invalid monthly cap');
    out.monthlyCap = { amount: Math.round(amount * 100) / 100, currency: String(body.monthlyCap.currency || 'USD').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3) || 'USD' };
  }
  if (Array.isArray(body.councilModels)) out.councilModels = [...new Set(body.councilModels.map(String).filter(m => /^[\w.-]+\/[\w.:-]+$/.test(m) && m.length <= 120))].slice(0, 4);
  return out;
}

/** The monthly cap in USD, or null when there is none or its currency has no known rate (then nothing is approved alone). */
export function capUsd(org, rates) {
  const cap = settingsOf(org).monthlyCap;
  if (!cap) return null;
  const r = cap.currency === 'USD' ? 1 : rates?.rates?.[cap.currency];
  return r > 0 ? cap.amount / r : null;
}

/**
 * Can this estimate be approved without asking? Only when the organization accepts automatically, has a cap,
 * and the approvals made alone this month plus this one stay under it.
 */
export function autoDecision(dataDir, org, estimate, rates) {
  const st = settingsOf(org);
  if (!st.autoApprove) return { auto: false, reason: 'ask' };
  const cap = capUsd(org, rates);
  if (cap == null) return { auto: false, reason: 'no-cap' };
  const used = month(dataDir, org.id).auto;
  if (used + estimate > cap + 1e-9) return { auto: false, reason: 'cap', used, cap };
  return { auto: true, used, cap };
}

// ---------- OpenRouter ----------

let modelCache = null;
/** Live model list of OpenRouter (public, no key needed), cached one hour. Text models only. The free ones (":free") carry `free: true`. */
export async function listModels({ fetchFn = fetch, force = false } = {}) {
  if (!force && modelCache && Date.now() - modelCache.at < 3600e3) return modelCache.models;
  const r = await fetchFn(`${OPENROUTER}/models`, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`OpenRouter: HTTP ${r.status}`);
  const j = await r.json();
  const models = (j.data || []).filter(m => m?.id && !m.id.startsWith('~'))   // "~" ids are moving aliases: never a stable choice
    .filter(m => { const out = m.architecture?.output_modalities; return !out || (out.length === 1 && out[0] === 'text'); })
    .map(m => ({
      id: m.id, name: String(m.name || m.id).slice(0, 120), vendor: m.id.split('/')[0], created: m.created || 0, context: m.context_length || 0, free: /:free$/.test(m.id),
      // USD per million tokens.
      prompt: +(Number(m.pricing?.prompt || 0) * 1e6).toFixed(4), completion: +(Number(m.pricing?.completion || 0) * 1e6).toFixed(4),
    }));
  modelCache = { at: Date.now(), models };
  return models;
}

// The families of the automatic choice: other views than Claude's. Anthropic models are left out (the council already has them).
const FAMILIES = [['google', ['google']], ['openai', ['openai']], ['autre', ['x-ai', 'deepseek', 'mistralai', 'qwen', 'meta-llama', 'moonshotai', 'z-ai']]];
const PRICE_MAX = 15;   // USD per million output tokens: no luxury model in an automatic choice
// Free models: the known labs only (a free list also holds tiny or tool-only models), and big enough to give a real view.
const FREE_VENDORS = ['google', 'openai', 'z-ai', 'nvidia', 'deepseek', 'qwen', 'meta-llama', 'mistralai', 'moonshotai', 'x-ai'];
const ODD_FREE = /(image|audio|vision-only|embed|guard|moderation|search|preview|beta|alpha|-exp|toolcall|nano|mini|tiny|lightning|omni|-[0-9.]+b$|-[1-9]b-|-a[1-9]b\b)/i;

/**
 * The automatic choice, from the live list, never a list written in the code.
 * Paid: one model per family (Google, OpenAI, other), the newest at a sane price.
 * Free (`free: true`, a free OpenRouter account): free models only, three different labs, the newest first.
 */
export function autoModels(models, { free = false } = {}) {
  const out = [];
  if (free) {
    const seen = new Set();
    for (const m of models.filter(m => m.free && FREE_VENDORS.includes(m.vendor) && !ODD_FREE.test(m.id)).sort((a, b) => b.created - a.created)) {
      if (seen.has(m.vendor)) continue;
      seen.add(m.vendor); out.push(m.id);
      if (out.length === 3) break;
    }
    return out;
  }
  for (const [, vendors] of FAMILIES) {
    const best = models.filter(m => !m.free && vendors.includes(m.vendor) && m.completion > 0 && m.completion <= PRICE_MAX && !/(image|audio|vision-only|embed|guard|moderation|search|preview|beta|alpha|-exp)/i.test(m.id))
      .sort((a, b) => b.created - a.created)[0];
    if (best) out.push(best.id);
  }
  return out;
}

/**
 * The external models of a council: the organization's choice, else the automatic one. [] without a key.
 * A free account (no credit bought) gets free models only: a paid model would be refused by OpenRouter.
 */
export async function councilModels(org, key, opts = {}) {
  if (!key) return [];
  const chosen = settingsOf(org).councilModels;
  if (chosen.length) return chosen;
  const info = typeof key === 'string' ? await keyInfoCached(key, opts) : null;
  try { return autoModels(await listModels(opts), { free: !!info?.freeTier }); } catch { return []; }
}

const keyCache = new Map();
/** keyInfo, kept ten minutes per key (a council does not ask OpenRouter twice). The cache holds a hash, not the key. */
export async function keyInfoCached(key, opts = {}) {
  const id = crypto.createHash('sha256').update(key).digest('hex');
  const c = keyCache.get(id);
  if (c && Date.now() - c.at < 600e3) return c.info;
  const info = await keyInfo(key, opts);
  if (info.ok) keyCache.set(id, { at: Date.now(), info });
  return info;
}

/**
 * One call to a model through OpenRouter. Returns { text, cost, tokens, model }. `cost` is the real cost OpenRouter reports (USD).
 */
export async function askModel(key, { model, system, prompt, maxTokens = 1200 }, { fetchFn = fetch } = {}) {
  if (!key) throw new Error('No OpenRouter key in this organization: add one in the Cerebro settings');
  const messages = [...(system ? [{ role: 'system', content: String(system).slice(0, 8000) }] : []), { role: 'user', content: String(prompt).slice(0, 60000) }];
  const r = await fetchFn(`${OPENROUTER}/chat/completions`, {
    method: 'POST', signal: AbortSignal.timeout(120000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'x-title': 'Marcel Deck' },
    body: JSON.stringify({ model, messages, max_tokens: Math.min(Math.max(Number(maxTokens) || 1200, 64), 4000), usage: { include: true } }),
  });
  let j = null;
  try { j = await r.json(); } catch { /* not JSON */ }
  if (r.status === 402) throw new Error(`OpenRouter: ${model} is a paid model and this account has no credit. Use a free model (":free"), or the user adds credit on openrouter.ai.`);
  if (r.status === 429 && /:free$/.test(model)) throw new Error(`OpenRouter: the daily limit of free requests is reached for ${model}. Continue without this model.`);
  if (!r.ok || j?.error) throw new Error(`OpenRouter: ${j?.error?.message || 'HTTP ' + r.status}`);
  const text = j?.choices?.[0]?.message?.content || '';
  const u = j?.usage || {};
  return { text: String(text), cost: Number(u.cost) || 0, tokens: (u.prompt_tokens || 0) + (u.completion_tokens || 0), model: j?.model || model };
}

/**
 * Checks a key at no cost (GET /key, no model call). Returns { ok, freeTier, limit, remaining, reset, usageMonthly } or { ok:false, error }.
 * The key itself is never part of the answer. `limit` and `remaining` are the cap of this key (null: no cap), not the account balance.
 */
export async function keyInfo(key, { fetchFn = fetch } = {}) {
  if (!key) return { ok: false, error: 'no-key' };
  let r, j = null;
  try { r = await fetchFn(`${OPENROUTER}/key`, { signal: AbortSignal.timeout(10000), headers: { authorization: `Bearer ${key}` } }); }
  catch { return { ok: false, error: 'network' }; }
  try { j = await r.json(); } catch { /* not JSON */ }
  if (r.status === 401 || r.status === 403) return { ok: false, error: 'invalid' };
  if (!r.ok || !j?.data) return { ok: false, error: 'http', status: r.status };
  const d = j.data, num = v => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  return { ok: true, freeTier: !!d.is_free_tier, limit: num(d.limit), remaining: num(d.limit_remaining), reset: d.limit_reset || null, usageMonthly: num(d.usage_monthly) ?? 0 };
}

// ---------- Savings (the stats card) ----------

/**
 * What the sub-agents of these sessions cost, and what the same tokens would have cost on Opus.
 * `priceOf(model)` -> USD per weighted unit; `units(tok)` -> weighted units. Only agents that did not run on Opus or Fable count as delegated.
 */
export function delegation(sessions, { priceOf, units }) {
  const byModel = {};
  let cost = 0, opus = 0;
  for (const s of sessions) for (const a of Object.values(s.stats?.agents || {})) {
    if (a.kind !== 'sub' || !a.model || /opus|fable/i.test(a.model)) continue;
    const u = units(a.tokens || {}), tokens = Object.values(a.tokens || {}).reduce((x, y) => x + (y || 0), 0);
    const m = byModel[a.model] ||= { model: a.model, tokens: 0, cost: 0, agents: 0 };
    m.tokens += tokens; m.cost = usd(m.cost + (a.cost || 0)); m.agents++;
    cost += a.cost || 0; opus += u * priceOf('opus');
  }
  return { byModel: Object.values(byModel).sort((a, b) => b.tokens - a.tokens), cost: usd(cost), opus: usd(opus), saved: usd(Math.max(0, opus - cost)) };
}
