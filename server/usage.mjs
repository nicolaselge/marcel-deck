// Marcel Deck — usage tracking: cost, tokens, context, agents, files, spend history, exchange rates.
//
// Exact costs come from Claude Code at the end of each turn (result.modelUsage, per model).
// During a turn, the cost is estimated from each response's token usage, so the deck can show
// live spend and speed; the estimate is replaced by the exact figure when the turn ends.

import fs from 'node:fs';
import path from 'node:path';

let DATA_DIR = '.';
export function initUsage(dataDir) {
  DATA_DIR = dataDir;
  ledger = readJson(path.join(DATA_DIR, 'ledger.json'), null);
  const fresh = !ledger;
  ledger ||= {};
  rates = readJson(path.join(DATA_DIR, 'rates.json'), null);
  const learned = readJson(path.join(DATA_DIR, 'prices.json'), {});
  for (const [k, v] of Object.entries(learned.unit || {})) unitPrice.set(k, v);
  for (const [k, v] of Object.entries(learned.window || {})) ctxWindow.set(k, v);
  return { fresh };
}
const savePrices = () => writeJson(path.join(DATA_DIR, 'prices.json'), { unit: Object.fromEntries(unitPrice), window: Object.fromEntries(ctxWindow) });
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
const writeJson = (file, data) => { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(data)); fs.renameSync(tmp, file); };

// ---------- Tokens and prices ----------

// Relative price of each kind of token. Anthropic uses the same ratios for every model
// (output 5×, cache read 0.1×, cache write 1.25× the input price). Used to share a model's
// exact cost between the agents that used it, and to estimate the cost during a turn.
const W = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };
export const zeroTok = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
export const units = t => t.input * W.input + t.output * W.output + t.cacheRead * W.cacheRead + t.cacheWrite * W.cacheWrite;
export const tokTotal = t => t.input + t.output + t.cacheRead + t.cacheWrite;
const addTok = (a, b) => { for (const k of Object.keys(W)) a[k] += b[k] || 0; return a; };
/** Token usage of one API response (snake_case) or of one model in modelUsage (camelCase). */
export function tok(u = {}) {
  return {
    input: u.input_tokens ?? u.inputTokens ?? 0,
    output: u.output_tokens ?? u.outputTokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? u.cacheReadInputTokens ?? 0,
    cacheWrite: u.cache_creation_input_tokens ?? u.cacheCreationInputTokens ?? 0,
  };
}
export const family = model => (String(model || '').match(/fable|opus|sonnet|haiku/i)?.[0] || 'autre').toLowerCase();

// USD per input-token unit. Starting values by family; each finished turn replaces them
// with the real figure for the exact model (cost ÷ units), so estimates get exact quickly.
const unitPrice = new Map(Object.entries({ fable: 15e-6, opus: 5e-6, sonnet: 3e-6, haiku: 1e-6, autre: 5e-6 }));
// A family takes the price of its last measured model, so a new version starts from a close figure.
const learnPrice = (model, p) => { unitPrice.set(model, p); unitPrice.set(family(model), p); };
const priceOf = model => unitPrice.get(model) ?? unitPrice.get(family(model));
// Context window per model, learned from modelUsage.contextWindow.
const ctxWindow = new Map();
const windowOf = model => ctxWindow.get(model) ?? (/\[1m\]|-1m\b/i.test(model) ? 1_000_000 : 200_000);

// ---------- Session stats ----------

const MAX = { agents: 120, files: 250, turns: 150, spend: 400 };

export function ensureStats(s) {
  s.stats ||= { cost: s.cost || 0, tokens: zeroTok(), models: {}, agents: {}, context: null, spend: [], turns: [], files: {}, commands: 0, overhead: 0 };
  return s.stats;
}
function agentOf(st, key, s) {
  if (!st.agents[key]) {
    const keys = Object.keys(st.agents);
    if (keys.length >= MAX.agents) {   // forget the oldest finished sub-agent
      const old = keys.find(k => k !== 'main' && st.agents[k].status !== 'running');
      if (old) delete st.agents[old];
    }
    st.agents[key] = key === 'main'
      ? { key, kind: 'main', type: 'Claude', model: '', effort: s.effort || '', tokens: zeroTok(), cost: 0, status: 'idle' }
      : { key, kind: 'sub', type: 'general-purpose', model: '', effort: '', tokens: zeroTok(), cost: 0, status: 'running', startedAt: Date.now(), toolUses: 0 };
  }
  return st.agents[key];
}
const rel = (s, p) => { const r = path.relative(s.cwd, String(p)); return r && !r.startsWith('..') ? r : String(p); };
function touchFile(st, s, p, kind) {
  if (!p) return;
  const k = rel(s, p);
  if (!st.files[k]) {
    const keys = Object.keys(st.files);
    if (keys.length >= MAX.files) delete st.files[keys[0]];
    st.files[k] = { edits: 0, reads: 0 };
  }
  st.files[k][kind]++;
  st.files[k].at = Date.now();
}
const pushCapped = (arr, item, max) => { arr.push(item); if (arr.length > max) arr.splice(0, arr.length - max); };

/** Short live figures sent with every session (list, panes, stats view). */
export function summary(s) {
  const st = ensureStats(s);
  const live = st.live || { cost: 0, tokens: zeroTok() };
  const agents = Object.values(st.agents).filter(a => a.kind === 'sub');
  return {
    cost: st.cost + live.cost, tokens: tokTotal(st.tokens) + tokTotal(live.tokens),
    context: st.context, subs: agents.length, subsRunning: agents.filter(a => a.status === 'running').length,
    models: Object.keys(st.models), spend: st.spend.slice(-90), turns: st.turns.length,
    estimated: live.cost > 0,
  };
}

/** Effort known for an agent type (the deck's own agents); other types follow the session. */
export function agentEffort(type) { return DECK_AGENTS[type]?.effort || ''; }

/**
 * Follows one turn. Feed it every SDK message; it updates s.stats and says when the
 * live figures changed (onChange is throttled by the caller).
 */
export class TurnTracker {
  constructor(s, prompt) {
    this.s = s; this.st = ensureStats(s); this.start = Date.now(); this.prompt = prompt.slice(0, 160);
    this.msgs = new Map();   // API response id -> { key, model, t }
    this.spawned = 0; this.done = false; this.lastSample = 0;
    agentOf(this.st, 'main', s).status = 'running';
  }
  liveCost() { let c = 0; for (const x of this.msgs.values()) c += units(x.t) * priceOf(x.model); return c; }
  liveTokens() { const t = zeroTok(); for (const x of this.msgs.values()) addTok(t, x.t); return t; }
  refreshLive() {
    this.st.live = { cost: this.liveCost(), tokens: this.liveTokens() };
    if (Date.now() - this.lastSample > 5000) { this.lastSample = Date.now(); pushCapped(this.st.spend, [Date.now(), +(this.st.cost + this.st.live.cost).toFixed(6)], MAX.spend); }
  }
  /** Returns true when the live figures changed. */
  onMessage(m) {
    const { s, st } = this;
    if (m.type === 'assistant') {
      const key = m.parent_tool_use_id || 'main';
      const ag = agentOf(st, key, s);
      const model = m.message?.model;
      if (model && model !== '<synthetic>') ag.model = model;
      if (m.message?.id && m.message?.usage && model && model !== '<synthetic>') this.msgs.set(m.message.id, { key, model, t: tok(m.message.usage) });
      for (const b of m.message?.content || []) {
        if (b.type !== 'tool_use') continue;
        const inp = b.input || {};
        if (b.name === 'Agent' || b.name === 'Task') {
          const a = agentOf(st, b.id, s);
          Object.assign(a, { type: inp.subagent_type || 'general-purpose', description: String(inp.description || '').slice(0, 120),
            requestedModel: inp.model || '', effort: agentEffort(inp.subagent_type) || '', parent: key, status: 'running', startedAt: Date.now() });
          this.spawned++;
        } else if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(b.name)) touchFile(st, s, inp.file_path || inp.notebook_path, 'edits');
        else if (b.name === 'Read') touchFile(st, s, inp.file_path, 'reads');
        else if (b.name === 'Bash') st.commands++;
        if (key !== 'main') { const a = st.agents[key]; if (a) { a.toolUses = (a.toolUses || 0) + 1; a.lastTool = b.name; } }
      }
      // Context: what the main conversation sends to the model on its latest call.
      if (key === 'main' && m.message?.usage && model && model !== '<synthetic>') {
        const t = tok(m.message.usage);
        const used = t.input + t.cacheRead + t.cacheWrite + t.output, max = windowOf(model);
        st.context = { used, max, pct: Math.min(100, Math.round(used / max * 1000) / 10), model };
      }
      this.refreshLive();
      return true;
    }
    if (m.type === 'system' && /^task_/.test(m.subtype || '')) {
      const a = m.tool_use_id && st.agents[m.tool_use_id];
      if (!a) return false;
      if (m.subtype === 'task_started') { if (m.subagent_type) a.type = m.subagent_type; if (m.description) a.description = String(m.description).slice(0, 120); a.status = 'running'; }
      else if (m.subtype === 'task_progress') { if (m.usage) { a.toolUses = m.usage.tool_uses; a.ms = m.usage.duration_ms; a.reported = m.usage.total_tokens; } if (m.last_tool_name) a.lastTool = m.last_tool_name; }
      else if (m.subtype === 'task_updated' && m.patch?.status) { a.status = m.patch.status; if (m.patch.end_time) a.endedAt = m.patch.end_time; }
      else if (m.subtype === 'task_notification') { a.status = m.status; a.endedAt = Date.now(); if (m.summary) a.summary = String(m.summary).slice(0, 400); if (m.usage) { a.toolUses = m.usage.tool_uses; a.ms = m.usage.duration_ms; } }
      return true;
    }
    if (m.type === 'user' && Array.isArray(m.message?.content)) {
      // The Agent tool's result means the sub-agent is done (when no task message said so).
      let changed = false;
      for (const b of m.message.content) {
        const a = b.type === 'tool_result' && st.agents[b.tool_use_id];
        if (a && a.status === 'running') { a.status = b.is_error ? 'failed' : 'completed'; a.endedAt = Date.now(); changed = true; }
      }
      return changed;
    }
    return false;
  }
  /** End of the turn. Returns { cost, tokens, byFamily } for the ledger. */
  finish(result) {
    if (this.done) return null;
    this.done = true;
    const { st } = this;
    const mu = result?.modelUsage || {};
    // Exact cost per model, shared between agents by their weight in that model's tokens.
    const muFor = model => mu[model] || Object.values(mu).find(u => u.canonicalModel === model)
      || Object.entries(mu).find(([k]) => family(k) === family(model))?.[1];
    const unitsByModel = {};
    for (const x of this.msgs.values()) unitsByModel[x.model] = (unitsByModel[x.model] || 0) + units(x.t);
    const exact = !!result && Object.keys(mu).length > 0;
    const turnTok = zeroTok(), byFamily = {};
    let turnCost = 0;
    if (exact) {
      for (const [model, u] of Object.entries(mu)) {
        const t = tok(u), un = units(t);
        if (un > 0 && u.costUSD > 0) learnPrice(model, u.costUSD / un);
        if (u.contextWindow) ctxWindow.set(model, u.contextWindow);
        const row = st.models[model] ||= { cost: 0, tokens: zeroTok(), contextWindow: 0 };
        row.cost += u.costUSD || 0; addTok(row.tokens, t); row.contextWindow = u.contextWindow || row.contextWindow;
        addTok(turnTok, t);
        byFamily[family(model)] = (byFamily[family(model)] || 0) + (u.costUSD || 0);
      }
      turnCost = result.total_cost_usd ?? Object.values(mu).reduce((a, u) => a + (u.costUSD || 0), 0);
    } else {
      // Stopped or failed before the result: keep the estimate rather than lose the spend.
      for (const x of this.msgs.values()) {
        const c = units(x.t) * priceOf(x.model);
        const row = st.models[x.model] ||= { cost: 0, tokens: zeroTok(), contextWindow: 0 };
        row.cost += c; addTok(row.tokens, x.t); addTok(turnTok, x.t);
        byFamily[family(x.model)] = (byFamily[family(x.model)] || 0) + c;
        turnCost += c;
      }
    }
    for (const x of this.msgs.values()) {
      const a = st.agents[x.key]; if (!a) continue;
      addTok(a.tokens, x.t);
      const u = exact && muFor(x.model);
      a.cost += u && unitsByModel[x.model] ? (u.costUSD || 0) * units(x.t) / unitsByModel[x.model] : units(x.t) * priceOf(x.model);
    }
    if (st.context && exact) { const w = muFor(st.context.model)?.contextWindow; if (w) { st.context.max = w; st.context.pct = Math.min(100, Math.round(st.context.used / w * 1000) / 10); } }
    for (const a of Object.values(st.agents)) if (a.status === 'running') { a.status = a.kind === 'main' ? 'idle' : (result ? 'completed' : 'stopped'); a.endedAt ||= Date.now(); }
    if (exact) savePrices();
    addTok(st.tokens, turnTok);
    st.cost += turnCost;
    st.live = null;
    // Live samples were estimates: replace them with the exact total, so the curve never goes down.
    st.spend = st.spend.filter(([t]) => t < this.start);
    pushCapped(st.spend, [Date.now(), +st.cost.toFixed(6)], MAX.spend);
    pushCapped(st.turns, {
      at: this.start, prompt: this.prompt, cost: turnCost, ms: result?.duration_ms ?? Date.now() - this.start,
      tokens: tokTotal(turnTok), models: Object.keys(byFamily), subs: this.spawned, ok: !!result && !result.is_error, exact,
    }, MAX.turns);
    this.s.cost = st.cost;
    return { cost: turnCost, tokens: tokTotal(turnTok), byFamily };
  }
}

// ---------- Spend history (ledger) ----------

let ledger = {};
let ledgerTimer;
const hourKey = d => d.toISOString().slice(0, 13);   // UTC hour
const dayKey = d => d.toISOString().slice(0, 10);
export function ledgerAdd(orgId, { cost = 0, tokens = 0, byFamily = {} }, at = new Date()) {
  if (!cost && !tokens) return;
  const o = ledger[orgId] ||= { h: {}, d: {} };
  o.h[hourKey(at)] = +((o.h[hourKey(at)] || 0) + cost).toFixed(6);
  const d = o.d[dayKey(at)] ||= { cost: 0, tokens: 0, fam: {} };
  d.cost = +(d.cost + cost).toFixed(6); d.tokens += tokens;
  for (const [f, c] of Object.entries(byFamily)) d.fam[f] = +((d.fam[f] || 0) + c).toFixed(6);
  // Keep 8 days of hours and 400 days of days.
  const hMin = hourKey(new Date(Date.now() - 8 * 864e5)), dMin = dayKey(new Date(Date.now() - 400 * 864e5));
  for (const k of Object.keys(o.h)) if (k < hMin) delete o.h[k];
  for (const k of Object.keys(o.d)) if (k < dMin) delete o.d[k];
  clearTimeout(ledgerTimer);
  ledgerTimer = setTimeout(() => writeJson(path.join(DATA_DIR, 'ledger.json'), ledger), 800);
}
export const ledgerData = () => ledger;
/** First start with a ledger: put the cost of older sessions on their last active day, so totals match. */
export function ledgerSeed(list) {
  for (const s of list) {
    if (!(s.cost > 0)) continue;
    const fam = {};
    for (const [id, m] of Object.entries(s.stats?.models || {})) if (m?.cost) fam[family(id)] = (fam[family(id)] || 0) + m.cost;
    if (!Object.keys(fam).length) fam[family(s.model || '')] = s.cost;
    ledgerAdd(s.orgId, { cost: s.cost, tokens: tokTotal(s.stats?.tokens || zeroTok()), byFamily: fam }, new Date(s.updatedAt || s.createdAt || Date.now()));
  }
}

// ---------- Exchange rates (European Central Bank, through frankfurter.dev) ----------

let rates = null, ratesLoading = null;
export async function getRates() {
  if (rates && Date.now() - rates.fetchedAt < 6 * 3600e3) return rates;
  ratesLoading ||= (async () => {
    try {
      const r = await fetch('https://api.frankfurter.dev/v1/latest?base=USD', { signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      rates = { base: 'USD', date: j.date, rates: { USD: 1, ...j.rates }, fetchedAt: Date.now(), source: 'European Central Bank' };
      writeJson(path.join(DATA_DIR, 'rates.json'), rates);
    } catch {
      // Offline: keep the last known rates; without any, only USD is exact.
      rates ||= { base: 'USD', date: null, rates: { USD: 1 }, fetchedAt: 0, source: null, offline: true };
    } finally { ratesLoading = null; }
    return rates;
  })();
  return ratesLoading;
}

// ---------- Agents chosen for the task ----------

// Sub-agents the deck gives every session when "Optimise agents" is on. Each one has the cheapest
// model and effort that does its job well; the main agent picks one per task.
export const DECK_AGENTS = {
  'deck-scout': {
    description: 'Fast, low-cost research: find files, read code, list, search the web, summarise. Never modifies anything.',
    prompt: 'You are a fast research agent. Find exactly what is asked. Read only what you need. Return short paths and excerpts, never whole files. Do not modify anything.',
    tools: ['Read', 'Grep', 'Glob', 'Bash', 'WebFetch', 'WebSearch'], model: 'haiku', effort: 'low',
  },
  'deck-checker': {
    description: 'Runs tests, lint or builds, reads a diff, checks one precise criterion. Never modifies anything.',
    prompt: 'You verify work. Run the checks you are asked for, read the output, and report pass or fail with the exact evidence (command, error lines). Do not modify anything.',
    tools: ['Read', 'Grep', 'Glob', 'Bash'], model: 'haiku', effort: 'low',
  },
  'deck-builder': {
    description: 'Writes or changes code when the task is clear: implementation, refactor across files, tests.',
    prompt: 'You implement well-specified code changes. Keep them minimal and consistent with the code base. Run the relevant checks. Report what you changed and how you verified it.',
    model: 'sonnet', effort: 'medium',
  },
  'deck-thinker': {
    description: 'Design, choice between solutions, hard debugging. Reads and reasons; does not change code.',
    prompt: 'You are a senior engineer. Analyse the problem, compare the options, and give one clear recommendation with its reasons and risks. Do not modify code.',
    tools: ['Read', 'Grep', 'Glob', 'Bash', 'WebFetch', 'WebSearch'], model: 'opus', effort: 'high',
  },
};
export const COST_POLICY = `Cost policy (set by Marcel Deck, the app that runs this session):
- Do small tasks yourself: a few tool calls do not need a sub-agent.
- When you delegate, choose the cheapest agent that does the job well: deck-scout to search and read, deck-checker to run tests or review, deck-builder for well-defined code changes, deck-thinker only for design decisions or hard debugging.
- When you use any other agent type, set its model to fit the task: haiku for look-ups, sonnet for routine coding, opus only for hard reasoning.
- Never trade quality for cost. If a cheaper agent fails or its answer is weak, do the step again with a stronger one.`;
