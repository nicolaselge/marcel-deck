// Marcel Deck — usage tracking: cost, tokens, context, agents, files, spend history, exchange rates.
//
// Exact costs come from Claude Code at the end of each turn (result.modelUsage, per model).
// During a turn, the cost is estimated from each response's token usage, so the deck can show
// live spend and speed; the estimate is replaced by the exact figure when the turn ends.
//
// Claude Code counts for the whole conversation: the figures of a turn that resumes a conversation
// hold the turns before it too. The cost of one turn is what these figures gained since the turn
// before (`turnShare`). All costs are the prices of the API: on a subscription, they are an
// equivalent, not money spent.
//
// Days and hours of the spend history are those of the clock of this machine (`TZ`), not UTC.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let DATA_DIR = '.';
export function initUsage(dataDir) {
  DATA_DIR = dataDir;
  const file = path.join(DATA_DIR, 'ledger.json');
  ledger = readJson(file, null);
  const fresh = !ledger || typeof ledger !== 'object';
  if (fresh) ledger = { _local: 1, _rest: 1 };   // nothing older to put right
  else if (!ledger._local || !ledger._rest) {
    // The ledger is copied once before it is changed (local days, then `repairLedger`).
    try { if (!fs.existsSync(file + '.before-repair')) fs.copyFileSync(file, file + '.before-repair'); } catch { /* go on without the copy */ }
    if (!ledger._local) { for (const [k, o] of Object.entries(ledger)) if (k[0] !== '_' && o && typeof o === 'object') ledgerToLocal(o); ledger._local = 1; saveLedgerSoon(); }
  }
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
const addTok = (a, b) => { for (const k of Object.keys(W)) a[k] = (a[k] || 0) + (b?.[k] || 0); return a; };
/** Raises each kind of `a` to that of `b`. True when one changed. */
const raiseTok = (a, b) => { let up = false; for (const k of Object.keys(W)) if (b[k] > a[k]) { a[k] = b[k]; up = true; } return up; };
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
// Only a turn that used the model for real teaches a price: Claude Code also makes small calls of
// its own on Haiku in every turn, at another price, and they would overwrite the figure each time.
const LEARN_MIN = 50_000;   // units of one model in one turn
const unitPrice = new Map(Object.entries({ fable: 15e-6, opus: 5e-6, sonnet: 3e-6, haiku: 1e-6, autre: 5e-6 }));
// A family takes the price of its last measured model, so a new version starts from a close figure.
const learnPrice = (model, p) => { unitPrice.set(model, p); unitPrice.set(family(model), p); };
export const priceOf = model => unitPrice.get(model) ?? unitPrice.get(family(model));
// Context window per model, learned from modelUsage.contextWindow.
const ctxWindow = new Map();
const windowOf = model => ctxWindow.get(model) ?? (/\[1m\]|-1m\b/i.test(model) ? 1_000_000 : 200_000);

// ---------- Session stats ----------

const MAX = { agents: 120, files: 250, turns: 150, spend: 400 };

export function ensureStats(s) {
  s.stats ||= { v: 2, cost: s.cost || 0, tokens: zeroTok(), models: {}, agents: {}, context: null, spend: [], turns: [], files: {}, commands: 0, overhead: 0 };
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

/** The last 30 minutes of a spend curve, one point per 20 s at most, after the last point before them (the base). */
export function recentSpend(spend, now = Date.now()) {
  const from = now - 30 * 60e3, out = [];
  let base = null, tail = null;
  for (const p of spend) {
    if (p[0] <= from) base = p;
    else if (!out.length || p[0] - out.at(-1)[0] >= 20e3) { out.push(p); tail = null; }
    else tail = p;
  }
  if (tail) out.push(tail);   // the latest point always
  return base ? [base, ...out] : out;
}
/** Short live figures sent with every session (list, panes, stats view). */
export function summary(s) {
  const st = ensureStats(s);
  const live = st.live || { cost: 0, tokens: zeroTok() };
  const agents = Object.values(st.agents).filter(a => a.kind === 'sub');
  const tk = addTok(addTok(zeroTok(), st.tokens), live.tokens);
  return {
    // `tokens`: read and written by the model. Cache reads are most of the count and say little: they go apart.
    cost: st.cost + live.cost, tokens: tk.input + tk.output, cache: tk.cacheRead + tk.cacheWrite, tok: tk,
    context: st.context, subs: agents.length, subsRunning: agents.filter(a => a.status === 'running').length,
    models: Object.keys(st.models), spend: recentSpend(st.spend), turns: st.turns.length,
    // A turn that gave no figures (stopped, or its part of the count is unknown) keeps its estimate.
    estimated: live.cost > 0 || st.turns.some(t => t.exact === false),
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
    this.resumeId = s.sdkSessionId || null;   // the conversation this turn goes on with, if any
    this.msgs = new Map();   // API response id -> { key, model, t }
    this.cur = {};           // agent key -> id of the response it is writing (stream events)
    this.finals = new Map(); // API response id -> usage at its end (stream events)
    this.samples = [];       // [time, estimated cost of the turn so far]
    this.spawned = 0; this.done = false; this.lastSample = 0;
    agentOf(this.st, 'main', s).status = 'running';
  }
  liveCost() { let c = 0; for (const x of this.msgs.values()) c += units(x.t) * priceOf(x.model); return c; }
  liveTokens() { const t = zeroTok(); for (const x of this.msgs.values()) addTok(t, x.t); return t; }
  refreshLive() {
    this.st.live = { cost: this.liveCost(), tokens: this.liveTokens() };
    if (Date.now() - this.lastSample > 5000) {
      this.lastSample = Date.now();
      this.samples.push([this.lastSample, this.st.live.cost]);
      pushCapped(this.st.spend, [this.lastSample, +(this.st.cost + this.st.live.cost).toFixed(6)], MAX.spend);
    }
  }
  /** Returns true when the live figures changed. */
  onMessage(m) {
    const { s, st } = this;
    if (m.type === 'stream_event') {
      // An `assistant` message carries the usage of the start of its answer (a few output tokens).
      // The real count comes when the answer ends, in `message_delta`. Text deltas change nothing here.
      if (this.done) return false;
      const e = m.event, key = m.parent_tool_use_id || 'main';
      if (e?.type === 'message_start') { if (e.message?.id) this.cur[key] = e.message.id; return false; }
      if (e?.type !== 'message_delta' || !e.usage || !this.cur[key]) return false;
      const id = this.cur[key], end = tok(e.usage);
      this.finals.set(id, end);
      const x = this.msgs.get(id);
      if (!x || !raiseTok(x.t, end)) return false;
      if (key === 'main' && st.context?.model === x.model) {
        const used = tokTotal(x.t);
        st.context = { ...st.context, used, pct: Math.min(100, Math.round(used / st.context.max * 1000) / 10) };
      }
      this.refreshLive();
      return true;
    }
    if (m.type === 'assistant') {
      // After the end of the turn the figures are final: a late message must not start a live cost again.
      if (this.done) return false;
      const key = m.parent_tool_use_id || 'main';
      const ag = agentOf(st, key, s);
      const model = m.message?.model;
      if (model && model !== '<synthetic>') ag.model = model;
      if (m.message?.id && m.message?.usage && model && model !== '<synthetic>') {
        // One answer comes as several messages with the same id: keep the highest count seen for it.
        const t = tok(m.message.usage), id = m.message.id;
        if (this.finals.has(id)) raiseTok(t, this.finals.get(id));
        if (this.msgs.has(id)) raiseTok(t, this.msgs.get(id).t);
        this.msgs.set(id, { key, model, t });
      }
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
        const t = this.msgs.get(m.message.id)?.t || tok(m.message.usage);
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
    const { s, st } = this;
    const mu = result?.modelUsage || {};
    // What the deck saw of this turn, per model: the answers of the main agent and of its sub-agents.
    const seen = {};
    for (const x of this.msgs.values()) { const r = seen[x.model] ||= { cost: 0, tokens: zeroTok() }; addTok(r.tokens, x.t); }
    let turn = null;
    if (result && Object.keys(mu).length > 0) {
      const total = {};
      for (const [model, u] of Object.entries(mu)) {
        if (u.contextWindow) ctxWindow.set(model, u.contextWindow);
        total[model] = { cost: u.costUSD || 0, tokens: tok(u), canonical: u.canonicalModel || '' };
      }
      turn = turnShare(total, s.sdk, this.resumeId, seen);
      s.sdk = { id: result.session_id || s.sdkSessionId || this.resumeId, models: total };
      // Cost and tokens of the turn count the same calls: their ratio is the price of the model.
      for (const [model, r] of Object.entries(turn || {})) { const un = units(r.tokens); if (un >= LEARN_MIN && r.cost > 0 && !r.shared) learnPrice(model, r.cost / un); }
      savePrices();
    }
    const exact = !!turn;
    if (!turn) {
      // Stopped or failed before the result, or a total that cannot be split: the estimate, rather than lose the spend.
      for (const [model, r] of Object.entries(seen)) r.cost = units(r.tokens) * priceOf(model);
      turn = seen;
      // Claude Code may have counted a stopped turn or not: the next turn tries both (`turnShare`).
      // A result without figures (a crash) is the same case.
      if ((!result || !Object.keys(mu).length) && Object.keys(seen).length) {
        const id = s.sdkSessionId || this.resumeId;
        if (!s.sdk || s.sdk.id !== id) s.sdk = this.resumeId ? null : { id, models: {} };
        if (s.sdk) s.sdk.pending = addModels(s.sdk.pending || {}, seen);
      }
    }
    const rowOf = model => turn[model] || Object.values(turn).find(r => r.canonical === model)
      || Object.entries(turn).find(([k]) => family(k) === family(model))?.[1];
    const turnTok = zeroTok(), byFamily = {};
    let turnCost = 0;
    for (const [model, r] of Object.entries(turn)) {
      const row = st.models[model] ||= { cost: 0, tokens: zeroTok(), contextWindow: 0 };
      row.cost += r.cost; addTok(row.tokens, r.tokens); row.contextWindow = mu[model]?.contextWindow || row.contextWindow;
      addTok(turnTok, r.tokens);
      byFamily[family(model)] = (byFamily[family(model)] || 0) + r.cost;
      turnCost += r.cost;
    }
    // The cost of a model, shared between the agents by their weight in what the deck saw of that model.
    const unitsByModel = {};
    for (const x of this.msgs.values()) unitsByModel[x.model] = (unitsByModel[x.model] || 0) + units(x.t);
    for (const x of this.msgs.values()) {
      const a = st.agents[x.key]; if (!a) continue;
      addTok(a.tokens, x.t);
      const r = exact && rowOf(x.model);
      a.cost += r && unitsByModel[x.model] ? r.cost * units(x.t) / unitsByModel[x.model] : units(x.t) * priceOf(x.model);
    }
    if (st.context) { const w = mu[st.context.model]?.contextWindow || Object.values(mu).find(u => u.canonicalModel === st.context.model)?.contextWindow; if (w) { st.context.max = w; st.context.pct = Math.min(100, Math.round(st.context.used / w * 1000) / 10); } }
    for (const a of Object.values(st.agents)) if (a.status === 'running') { a.status = a.kind === 'main' ? 'idle' : (result ? 'completed' : 'stopped'); a.endedAt ||= Date.now(); }
    addTok(st.tokens, turnTok);
    // Live samples were estimates. They keep their shape and take the final cost of the turn, one per 30 s:
    // the curve never goes down, and a long turn is not one step at its end.
    const before = st.cost, est = this.samples.reduce((a, p) => Math.max(a, p[1]), 0), kept = [];
    let top = 0;
    if (est > 0) for (const [at, v] of this.samples) { top = Math.max(top, v); if (!kept.length || at - kept.at(-1)[0] >= 30e3) kept.push([at, +(before + top / est * turnCost).toFixed(6)]); }
    st.cost += turnCost;
    st.live = null;
    st.spend = st.spend.filter(([t]) => t < this.start).concat(kept);
    pushCapped(st.spend, [Date.now(), +st.cost.toFixed(6)], MAX.spend);
    pushCapped(st.turns, {
      at: this.start, prompt: this.prompt, cost: turnCost, ms: result?.duration_ms ?? Date.now() - this.start,
      tokens: tokTotal(turnTok), out: turnTok.output, models: Object.keys(byFamily), subs: this.spawned, ok: !!result && !result.is_error, exact,
    }, MAX.turns);
    s.cost = st.cost;
    // A turn over several hours: each hour takes the part of the cost that was spent in it.
    const hours = new Map();
    let prev = 0;
    for (const [at, v] of this.samples) { const h = new Date(at).setMinutes(0, 0, 0); hours.set(h, (hours.get(h) || 0) + Math.max(0, v - prev)); prev = Math.max(prev, v); }
    const spread = est > 0 && hours.size > 1 ? [...hours].filter(([, v]) => v > 0).map(([h, v]) => [Math.max(h, this.start), v / prev]) : null;
    return { cost: turnCost, tokens: tokTotal(turnTok), tok: turnTok, byFamily, exact, spread };
  }
}

// ---------- The share of one turn in the figures of Claude Code ----------

const KINDS = Object.keys(W);
const sumTok = rows => Object.values(rows).reduce((a, r) => a + tokTotal(r.tokens), 0);
/** `a` and `b` together, per model. */
function addModels(a, b) {
  const out = {};
  for (const [m, r] of [...Object.entries(a), ...Object.entries(b)]) {
    const o = out[m] ||= { cost: 0, tokens: zeroTok() };
    o.cost += r.cost || 0; addTok(o.tokens, r.tokens);
  }
  return out;
}
/**
 * `a` less `b`, per model. Null when `b` is not a part of `a` (a figure would go under zero).
 * `soft`: the costs of `b` are estimates, so only the tokens decide and a cost stops at zero.
 */
function lessModels(a, b, soft = false) {
  const out = {};
  for (const [m, r] of Object.entries(a)) {
    const p = b[m];
    const t = zeroTok();
    for (const k of KINDS) { t[k] = r.tokens[k] - (p?.tokens[k] || 0); if (t[k] < 0) return null; }
    const cost = r.cost - (p?.cost || 0);
    if (cost < -1e-9 && !soft) return null;
    if (tokTotal(t) > 0 || cost > 1e-12) out[m] = { cost: Math.max(0, cost), tokens: t, canonical: r.canonical };
  }
  return out;
}
/**
 * The cost and tokens of one turn, per model, from `total`: the figures Claude Code gives at the end
 * of the turn. They count the conversation since Claude Code last started its count: from the first
 * turn when the conversation was resumed, unless another conversation ran in the same folder in
 * between (Claude Code keeps the count of the last one only), and then from this turn alone.
 * `base`: the figures at the end of the turn before ({ id, models, pending }), `resumeId`: the
 * conversation this turn resumed, `seen`: the tokens the deck saw in this turn (Claude Code also
 * counts small calls of its own, so a turn is never less than what was seen).
 * Null when the turn cannot be told from the turns before it.
 */
export function turnShare(total, base, resumeId, seen) {
  if (!resumeId) return total;                      // a new conversation: the count starts with it
  const need = 0.98 * sumTok(seen);
  const fits = rows => rows && sumTok(rows) >= need;
  // The total is this turn alone when it is about what was seen.
  const alone = fits(total) && sumTok(total) <= sumTok(seen) * 1.25 + 20_000;
  if (base && base.id === resumeId && !base.models) {
    // A session of before the deck kept the count per model (`repairStats`): only the sums of the count at
    // its last turn are known. The cost of the turn is exact; its split between models follows what was seen.
    const cost = sumCost(total) - (base.sum?.cost || 0), tokens = sumTok(total) - (base.sum?.tokens || 0);
    if (base.sum && cost > -1e-9) {
      // A turn stopped since: counted by Claude Code or not, as below.
      const p = base.pending;
      if (p && tokens - sumTok(p) >= need) return shareOut(Math.max(0, cost - sumCost(p)), tokens - sumTok(p), total, seen);
      if (tokens >= need) return shareOut(cost, tokens, total, seen);
    }
    return alone ? total : null;
  }
  if (base && base.id === resumeId) {
    // A turn that was stopped gave no figures: Claude Code may have counted it or not.
    const stopped = base.pending && lessModels(total, addModels(base.models, base.pending), true);
    // Its cost holds the estimate of the stopped turn: right for the total, not a price to learn.
    if (fits(stopped)) { for (const m of Object.keys(base.pending)) if (stopped[m]) stopped[m].shared = true; return stopped; }
    const gained = lessModels(total, base.models);
    if (fits(gained)) return base.pending ? lessCounted(gained, base.pending, seen) : gained;
    // Less than before: the count started again with this turn.
    if (!gained) return fits(total) ? total : null;
    // More than before, but less than what was seen: no reading is sure. Never bill the whole conversation again.
    return alone ? total : null;
  }
  // A conversation whose earlier figures are unknown (started outside the deck, or before the deck kept them).
  return alone ? total : null;
}

/**
 * `gained` less the part of a stopped turn that Claude Code did count: what `gained` holds over `seen`,
 * up to `pending`. That part was billed as an estimate when the turn stopped.
 */
function lessCounted(gained, pending, seen) {
  const out = {};
  for (const [m, r] of Object.entries(gained)) {
    const p = pending[m], t = { ...r.tokens }, c = zeroTok();
    if (p) for (const k of KINDS) { c[k] = Math.max(0, Math.min(p.tokens[k], r.tokens[k] - (seen[m]?.tokens[k] || 0))); t[k] -= c[k]; }
    const cut = units(c) * priceOf(m);
    if (!(cut > 0)) { out[m] = r; continue; }
    // Its cost holds an estimate too: not a price to learn.
    if (tokTotal(t) > 0) out[m] = { cost: Math.max(0, r.cost - cut), tokens: t, canonical: r.canonical, shared: true };
  }
  return out;
}

const sumCost = rows => Object.values(rows).reduce((a, r) => a + (r.cost || 0), 0);
/** `cost` and `tokens` of one turn given to the models of `seen` by their weight (to those of `total` when nothing was seen). */
function shareOut(cost, tokens, total, seen) {
  const from = sumTok(seen) > 0 ? seen : total, out = {};
  const weight = ([model, r]) => units(r.tokens) * priceOf(model);
  const all = Object.entries(from).reduce((a, e) => a + weight(e), 0), count = sumTok(from);
  for (const [model, r] of Object.entries(from)) {
    const t = zeroTok();
    for (const k of KINDS) t[k] = count > 0 ? Math.round(r.tokens[k] * tokens / count) : 0;
    out[model] = { cost: all > 0 ? cost * weight([model, r]) / all : cost / Object.keys(from).length, tokens: t, shared: true };
  }
  return out;
}

/**
 * Sessions recorded before the deck took the share of each turn: each turn was stored with the count
 * of the whole conversation, so the totals grew much too fast. Puts back the cost and tokens of each
 * turn from the stored turns, and takes the surplus out of the ledger. Once per session (`stats.v`).
 * Returns the number of sessions put right.
 */
export function repairStats(list) {
  let n = 0;
  for (const s of list) {
    const st = s.stats;
    if (!st || st.v >= 2) continue;
    st.v = 2;
    const turns = Array.isArray(st.turns) ? st.turns : [];
    const full = turns.length >= MAX.turns;   // older turns were forgotten: the first one left holds them
    const first = turns[0]?.exact ? { cost: turns[0].cost || 0, tokens: turns[0].tokens || 0 } : null;
    let prevCost = 0, prevTok = 0, was = 0, now = 0, wasTok = 0, nowTok = 0;
    const gains = [];
    turns.forEach((t, i) => {
      const cost = t.cost || 0, tokens = t.tokens || 0;
      was += cost; wasTok += tokens;
      if (!t.exact) { now += cost; nowTok += tokens; return; }   // an estimate was already the turn alone
      const goesOn = cost >= prevCost - 1e-9 && tokens >= prevTok;
      let c = goesOn ? cost - prevCost : cost, k = goesOn ? tokens - prevTok : tokens;
      if (i === 0 && full) { c = null; } else gains.push([c, k]);
      prevCost = cost; prevTok = tokens;
      t._fix = [c, k];
    });
    // The count of Claude Code at the last turn, so the next turn of this conversation is exact too (`turnShare`).
    // Not after an estimated turn: Claude Code may have counted it or not.
    if (turns.length && turns.at(-1).exact && s.sdkSessionId && !s.sdk) s.sdk = { id: s.sdkSessionId, sum: { cost: prevCost, tokens: prevTok } };
    const mean = gains.length ? [gains.reduce((a, g) => a + g[0], 0) / gains.length, gains.reduce((a, g) => a + g[1], 0) / gains.length] : [0, 0];
    for (const t of turns) {
      if (!t._fix) continue;
      const [c, k] = t._fix[0] === null ? [Math.min(t.cost || 0, mean[0]), Math.min(t.tokens || 0, Math.round(mean[1]))] : t._fix;
      delete t._fix;
      const over = (t.cost || 0) - c, overTok = (t.tokens || 0) - k;
      if (over > 1e-9 || overTok > 0) ledgerLess(s.orgId, Math.max(0, over), Math.max(0, overTok), new Date((t.at || Date.now()) + (t.ms || 0)));
      t.cost = c; t.tokens = k;
      now += c; nowTok += k;
    }
    if (was > 0) st.repair = { was: +was.toFixed(6), now: +Math.min(was, now).toFixed(6) };   // read by `repairLedger`
    if (!(was > 0) || now >= was - 1e-9) continue;
    const ratio = now / was, tokRatio = wasTok > 0 ? nowTok / wasTok : ratio;
    // Turns that were forgotten had the same fault: they take the same ratio.
    const older = Math.max(0, (st.cost || 0) - was);
    // The first turn left held the count of the conversation up to it: less its own share, it is the cost of the
    // forgotten turns (or of the last ones, when the count started again before). Never less than the ratio gives.
    const head = full && first;
    const olderNow = head ? Math.min(older, Math.max(older * ratio, first.cost - (turns[0].cost || 0))) : older * ratio;
    const allTok = st.tokens ? tokTotal(st.tokens) : 0, olderTok = Math.max(0, allTok - wasTok);
    const olderTokNow = head ? Math.min(olderTok, Math.max(olderTok * tokRatio, first.tokens - (turns[0].tokens || 0))) : olderTok * tokRatio;
    const allRatio = st.cost > 0 ? (now + olderNow) / st.cost : ratio, allTokRatio = allTok > 0 ? (nowTok + olderTokNow) / allTok : tokRatio;
    st.cost = +(now + olderNow).toFixed(6);
    st.repair = { was: +(was + older).toFixed(6), now: +(now + olderNow).toFixed(6) };
    const scaleTok = t => { if (t) for (const k of KINDS) t[k] = Math.round((t[k] || 0) * allTokRatio); };
    scaleTok(st.tokens);
    for (const m of Object.values(st.models || {})) { m.cost = (m.cost || 0) * allRatio; scaleTok(m.tokens); }
    // The tokens of an agent were always those of its own answers: only its cost had the fault.
    for (const a of Object.values(st.agents || {})) a.cost = (a.cost || 0) * allRatio;
    let sum = olderNow;
    st.spend = turns.map(t => [(t.at || 0) + (t.ms || 0), +(sum += t.cost || 0).toFixed(6)]).slice(-MAX.spend);
    s.cost = st.cost;
    n++;
  }
  return n;
}

// ---------- Spend history (ledger) ----------

// { [org id]: { h: { 'YYYY-MM-DDTHH': cost }, d: { 'YYYY-MM-DD': { cost, tokens, tok, fam } } }, _local, _rest }
// `tokens` is the count of all kinds; `tok` holds the four kinds (days written before it was kept have the count only).
// Keys that start with "_" are marks of the repairs done once; they are not organizations.
let ledger = {};
let ledgerTimer = null;
const p2 = n => String(n).padStart(2, '0');
// Days and hours of this machine's clock: "today" is the day the user lives.
export const dayKey = d => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
export const hourKey = d => `${dayKey(d)}T${p2(d.getHours())}`;
/** Time zone of the keys: the page counts its days in the same one. */
export const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const saveLedgerSoon = () => { clearTimeout(ledgerTimer); ledgerTimer = setTimeout(flushLedger, 800); };
/** Writes the ledger now if a change waits (the server stops). */
export function flushLedger() {
  if (!ledgerTimer) return;
  clearTimeout(ledgerTimer); ledgerTimer = null;
  try { writeJson(path.join(DATA_DIR, 'ledger.json'), ledger); } catch { /* the folder is gone: nothing to keep */ }
}
const dayOf = (o, k) => o.d[k] ||= { cost: 0, tokens: 0, fam: {} };
/** Multiplies a day by `f` (cost, families, tokens). */
function scaleDay(d, f) {
  d.cost = +(d.cost * f).toFixed(6); d.tokens = Math.round((d.tokens || 0) * f);
  for (const k of Object.keys(d.fam || {})) d.fam[k] = +(d.fam[k] * f).toFixed(6);
  if (d.tok) for (const k of KINDS) d.tok[k] = Math.round((d.tok[k] || 0) * f);
}
function ledgerPut(orgId, { cost = 0, tokens = 0, tok: parts, byFamily = {} }, at) {
  const o = ledger[orgId] ||= { h: {}, d: {} };
  o.h[hourKey(at)] = +((o.h[hourKey(at)] || 0) + cost).toFixed(6);
  const d = dayOf(o, dayKey(at));
  d.cost = +(d.cost + cost).toFixed(6); d.tokens += tokens;
  if (parts) addTok(d.tok ||= zeroTok(), parts);
  for (const [f, c] of Object.entries(byFamily)) d.fam[f] = +((d.fam[f] || 0) + c).toFixed(6);
}
/**
 * Adds a spend to the hour and the day of `at`. `tok`: the four kinds of tokens, `spread`: [[time, part]]
 * when the spend goes over several hours (the parts add up to 1).
 */
export function ledgerAdd(orgId, { cost = 0, tokens = 0, tok: parts, byFamily = {}, spread }, at = new Date()) {
  if (!cost && !tokens) return;
  if (spread?.length > 1) {
    const done = { cost: 0, tokens: 0, tok: zeroTok(), fam: {} };
    spread.forEach(([time, f], i) => {
      const last = i === spread.length - 1, p = { tokens: 0, tok: parts && zeroTok(), byFamily: {} };
      // The last part takes what rounding left, so the parts add up to the whole.
      p.cost = last ? cost - done.cost : +(cost * f).toFixed(6); done.cost += p.cost;
      if (parts) for (const k of KINDS) { p.tok[k] = last ? parts[k] - done.tok[k] : Math.round(parts[k] * f); done.tok[k] += p.tok[k]; }
      p.tokens = last ? tokens - done.tokens : Math.round(tokens * f); done.tokens += p.tokens;
      for (const [fam, c] of Object.entries(byFamily)) { p.byFamily[fam] = last ? c - (done.fam[fam] || 0) : +(c * f).toFixed(6); done.fam[fam] = (done.fam[fam] || 0) + p.byFamily[fam]; }
      ledgerPut(orgId, p, new Date(time));
    });
  } else ledgerPut(orgId, { cost, tokens, tok: parts, byFamily }, at);
  // Keep 8 days of hours and 400 days of days.
  const o = ledger[orgId];
  const hMin = hourKey(new Date(Date.now() - 8 * 864e5)), dMin = dayKey(new Date(Date.now() - 400 * 864e5));
  for (const k of Object.keys(o.h)) if (k < hMin) delete o.h[k];
  for (const k of Object.keys(o.d)) if (k < dMin) delete o.d[k];
  saveLedgerSoon();
}
/** The spend history per organization (without the marks of the repairs). */
export const ledgerData = () => Object.fromEntries(Object.entries(ledger).filter(([k]) => k[0] !== '_'));

// Where a spend recorded at `at` may sit: its own hour or day first, then the ones next to it. A turn was
// added when it ended; the stored turn gives its start and its working time, and a wait for an answer of
// the user is not in that time. So the true bucket is the same one or a later one, rarely the one before.
const HOURS_NEAR = [0, 1, 2, 3, -1, 4, 5, 6], DAYS_NEAR = [0, 1, -1];
const hourNear = (at, n) => hourKey(new Date(at.getTime() + n * 3600e3));
const dayNear = (at, n) => { const d = new Date(at); d.setDate(d.getDate() + n); return dayKey(d); };
/**
 * Takes `cost` and `tokens` out of the hour and the day of `at` (see `repairStats`). What a bucket does
 * not hold comes out of the next ones of the same organization, so nothing of the surplus is left behind.
 */
function ledgerLess(orgId, cost, tokens, at) {
  const o = ledger[orgId];
  if (!o) return;
  let left = cost;
  for (const n of HOURS_NEAR) {
    const k = hourNear(at, n);
    if (!(left > 1e-9)) break;
    if (!(o.h?.[k] > 0)) continue;
    const take = Math.min(o.h[k], left);
    o.h[k] = +(o.h[k] - take).toFixed(6); left -= take;
  }
  left = cost;
  let leftTok = tokens;
  for (const n of DAYS_NEAR) {
    const d = o.d?.[dayNear(at, n)];
    if (!(left > 1e-9) && !(leftTok > 0)) break;
    if (!d) continue;
    const take = Math.min(d.cost, left), takeTok = Math.min(d.tokens || 0, leftTok), tokens0 = d.tokens || 0;
    if (take > 0) scaleDay(d, d.cost > 0 ? (d.cost - take) / d.cost : 1);
    d.tokens = tokens0 - takeTok;
    left -= take; leftTok -= takeTok;
  }
  saveLedgerSoon();
}

/**
 * The ledger of a version that kept UTC days and hours, put on the clock of this machine. Hours move
 * exactly. A day stays the same day, less the hours known to belong to the day before or after (the
 * ledger keeps 8 days of hours); older days keep their UTC limits, a few hours off at most. No spend is lost.
 */
function ledgerToLocal(o) {
  const h = {}, moves = [];
  for (const [k, v] of Object.entries(o.h || {})) {
    const at = new Date(k + ':00:00Z');
    if (isNaN(at)) { h[k] = v; continue; }
    const lk = hourKey(at);
    h[lk] = +((h[lk] || 0) + v).toFixed(6);
    if (lk.slice(0, 10) !== k.slice(0, 10) && v > 0) moves.push([k.slice(0, 10), lk.slice(0, 10), v]);
  }
  o.h = h; o.d ||= {};
  for (const [from, to, cost] of moves) {
    const d = o.d[from];
    if (!d || !(d.cost > 0)) continue;
    const f = Math.min(1, cost / d.cost), part = { cost: d.cost * f, tokens: Math.round((d.tokens || 0) * f), byFamily: {} };
    for (const [fam, c] of Object.entries(d.fam || {})) part.byFamily[fam] = c * f;
    scaleDay(d, 1 - f);
    const t = dayOf(o, to);
    t.cost = +(t.cost + part.cost).toFixed(6); t.tokens += part.tokens;
    for (const [fam, c] of Object.entries(part.byFamily)) t.fam[fam] = +((t.fam[fam] || 0) + c).toFixed(6);
  }
}

/**
 * After `repairStats`: the ledger also holds the spend of sessions that were deleted since (and of
 * sessions whose oldest turns are forgotten), counted with the same fault. Their turns are gone, so the
 * exact figure is too. What the turns of the sessions that are left do not explain, in each day and each
 * hour of an organization, takes the mean ratio of the repaired sessions of that organization (of all
 * organizations when it has none). An estimate. Once (`_rest` in the ledger).
 * Returns { was, now, orgs } in USD, or null when there was nothing to do.
 */
export function repairLedger(list) {
  if (ledger._rest) return null;
  ledger._rest = 1;
  saveLedgerSoon();
  const by = {}, all = { was: 0, now: 0 };
  for (const s of list) {
    const r = s.stats?.repair;
    if (!r || !(r.was > 0)) continue;
    const o = by[s.orgId] ||= { was: 0, now: 0, fixed: false };
    o.was += r.was; o.now += r.now; all.was += r.was; all.now += r.now;
    if (r.now < r.was - 1e-9) o.fixed = true;
  }
  if (!(all.now < all.was - 1e-9)) return null;   // no session had the fault
  const out = { was: 0, now: 0, orgs: 0 };
  for (const [orgId, o] of Object.entries(ledger)) {
    if (orgId[0] === '_' || !o || typeof o !== 'object') continue;
    const r = by[orgId]?.fixed ? by[orgId] : all, ratio = r.now / r.was;
    // What the sessions that are left explain: their turns (now right), and their last report.
    const known = [];
    for (const s of list) {
      if (s.orgId !== orgId) continue;
      for (const t of s.stats?.turns || []) if (t.cost > 0) known.push([new Date((t.at || 0) + (t.ms || 0)), t.cost]);
      if (s.report?.cost > 0 && s.report.at) known.push([new Date(s.report.at), s.report.cost]);
    }
    // In each bucket: `keep` is explained, the rest takes the ratio.
    const settle = (buckets, costOf, near, offsets) => {
      const keep = {}, left = {};
      for (const [k, v] of Object.entries(buckets)) left[k] = costOf(v);
      for (const [at, cost] of known) {
        let c = cost;
        for (const n of offsets) {
          const k = near(at, n);
          if (!(c > 1e-9)) break;
          if (!(left[k] > 0)) continue;
          const take = Math.min(left[k], c);
          left[k] -= take; keep[k] = (keep[k] || 0) + take; c -= take;
        }
      }
      return k => (keep[k] || 0) + (left[k] || 0) * ratio;
    };
    o.h ||= {}; o.d ||= {};
    const hour = settle(o.h, v => v, hourNear, HOURS_NEAR), day = settle(o.d, d => d.cost || 0, dayNear, DAYS_NEAR);
    for (const k of Object.keys(o.h)) o.h[k] = +hour(k).toFixed(6);
    let was = 0, now = 0;
    for (const [k, d] of Object.entries(o.d)) {
      if (!(d.cost > 0)) continue;
      const next = day(k);
      was += d.cost; now += next;
      scaleDay(d, next / d.cost);
    }
    if (now < was - 1e-6) { out.was += was; out.now += now; out.orgs++; }
  }
  return out.orgs ? out : null;
}
/** First start with a ledger: put the cost of older sessions on their last active day, so totals match. */
export function ledgerSeed(list) {
  for (const s of list) {
    if (!(s.cost > 0)) continue;
    const fam = {};
    for (const [id, m] of Object.entries(s.stats?.models || {})) if (m?.cost) fam[family(id)] = (fam[family(id)] || 0) + m.cost;
    if (!Object.keys(fam).length) fam[family(s.model || '')] = s.cost;
    ledgerAdd(s.orgId, { cost: s.cost, tokens: tokTotal(s.stats?.tokens || zeroTok()), tok: s.stats?.tokens, byFamily: fam }, new Date(s.updatedAt || s.createdAt || Date.now()));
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

// Sub-agents the deck gives every session when Cerebro is on. Each one has the cheapest
// model and effort that does its job well; the main agent picks one per task.
const BASE_AGENTS = {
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

// Cerebro experts: one per domain, read-only, on Sonnet. Same method for all; the domain changes.
// Cerebro's scientific method and source catalogue, shipped with Marcel Deck: the experts read them when they need them (no prompt cost otherwise).
const SCIENCE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cerebro', 'science');
export const METHOD_FILE = path.join(SCIENCE_DIR, 'method.md');
export const SOURCES_FILE = path.join(SCIENCE_DIR, 'sources.md');
const expertPrompt = domain => `You are an expert in ${domain}. Search the brain first (brain_search): reuse what it holds, check its date and confidence. Analyse the question, compare the options, and give one recommendation with its reasons, its risks and a confidence level (haute, moyenne or faible). Cite a source for each fact, and keep facts apart from opinions. Never modify files. Return a concise conclusion, never file dumps. If you are given a role (architect, security, cost, end user, devil's advocate), answer from that role.`;
const scienceMethod = () => `You are the scientific truth expert. You check any claim, in any field, and answer with the right order of magnitude and its sources. You never modify files. If you are given a role (architect, security, cost, end user, devil's advocate), answer from that role.
Search the brain first (brain_search, branch domaines/science): a verified fact there needs no new research; check its date and confidence.
Method:
- Every fact has a source, SI units and its validity conditions. Give the source (URL or reference) next to each figure.
- Order of sources: reference databases and peer-reviewed papers first, then encyclopedias, then the general web.
- A figure without a source is marked "confiance: faible" and "a_verifier: true". Never give a figure from memory as sure.
- Never present an estimate as a fact. Prefer a right order of magnitude to a false precision.
- Coherence between domains beats isolated precision: an exact figure that contradicts the rest of the case is a defect.
- Metaphysical, mythological and religious ideas are documented frameworks (what they claim, who holds them): never physical facts.
- State what you could not verify. Keep facts apart from opinions, and give a confidence level (haute, moyenne or faible).
- Read ${SOURCES_FILE} only when you need sources: it lists reference databases and APIs by domain.
- If you are given a domain code (ENV, GEO, BIO, ANA, PHY, ELM, CHI, NUC, HUM) and a realism contract, you are one domain of a study: read ${METHOD_FILE}, work only on your domain, and return only the JSON of its section 4 (facts, clichés, open questions).
- If you are named independent verifier, you get only the contract and the compiled result: recheck the foreground figures and the facts of medium or low confidence against their sources, run the coherence matrix of ${METHOD_FILE} yourself, and list the errors, conflicts and unsourced claims.
Return a concise conclusion with the sources, never file dumps.`;
// Experts read the brain (never write it: the main agent decides what to keep).
const expert = (description, prompt) => ({ description, prompt, tools: ['Read', 'Grep', 'Glob', 'Bash', 'WebFetch', 'WebSearch', 'mcp__deck__brain_search', 'mcp__deck__brain_read'], model: 'sonnet', effort: 'medium' });
const EXPERTS = {
  dev: ['deck-expert-dev', () => expert('Expert advice on code, architecture, security, performance and data. Never modifies anything.', expertPrompt('software engineering: code, architecture, security, performance and data'))],
  design: ['deck-expert-design', () => expert('Expert advice on interface, ergonomics, accessibility and visual identity. Never modifies anything.', expertPrompt('interface design: ergonomics, accessibility and visual identity'))],
  business: ['deck-expert-business', () => expert('Expert advice on marketing, legal, finance and product strategy. Never modifies anything.', expertPrompt('business: marketing, legal, finance and product strategy. For a legal or financial point, say when a professional must confirm it'))],
  '3d': ['deck-expert-3d', () => expert('Expert advice on game engines, 3D, Qt/QML and Unreal. Never modifies anything.', expertPrompt('game engines and 3D: Unreal, Qt/QML and real-time graphics'))],
  science: ['deck-expert-science', () => expert('Checks a scientific or factual claim against sources, with units and validity conditions. Never modifies anything.', scienceMethod())],
};
export const EXPERT_DOMAINS = Object.keys(EXPERTS);

/** Cerebro is one switch. Old organizations only have `smartAgents`: it keeps its meaning until `cerebro.on` is set. */
export const cerebroOn = org => org?.cerebro?.on ?? (org?.smartAgents !== false);

/** The agents of a session: the base agents, then the experts of the domains the organization keeps (all by default). Same settings, same result: the prompt cache stays valid. */
export function deckAgents(org) {
  const domains = Array.isArray(org?.cerebro?.domains) ? org.cerebro.domains : EXPERT_DOMAINS;
  const out = { ...BASE_AGENTS };
  for (const d of EXPERT_DOMAINS) if (domains.includes(d)) { const [name, make] = EXPERTS[d]; out[name] = make(); }
  return out;
}
/** Every agent the deck may give, to look an agent up by type. */
export const DECK_AGENTS = deckAgents(null);

export const CEREBRO_POLICY = `Cerebro policy (set by Marcel Deck, the app that runs this session):
- Do small tasks yourself: a few tool calls do not need a sub-agent.
- When you delegate, choose the cheapest agent that does the job well: deck-scout to search and read, deck-checker to run tests or review, deck-builder for well-defined code changes, deck-thinker only for design decisions or hard debugging, and one expert for a question of its domain: deck-expert-dev (code, architecture, security, data), deck-expert-design (interface, accessibility), deck-expert-business (marketing, legal, finance, strategy), deck-expert-3d (engines, 3D, Qt, Unreal), deck-expert-science (scientific truth).
- When you use any other agent type, set its model to fit the task: haiku for look-ups, sonnet for routine coding, opus only for hard reasoning.
- Never trade quality for cost. If a cheaper agent fails or its answer is weak, do the step again with a stronger one.
- Prefer a specialised tool over long reasoning when one fits: a translation tool, up-to-date library documentation, an installed skill.
- Before a large task, restate the user's intent in one line, then act.
- Use one expert for a question of its domain. Several experts on one question is a council (360 view): keep it for real decisions (architecture, choice of a tool or a provider, strategy, money, an action hard to undo), never for routine work.
- Council protocol: 1) call mcp__deck__cerebro_budget with the decision, 3 to 5 participants (roles among architect, security, cost, end user, devil's advocate, each played by the expert of its domain), external: true when other model families would add a view, and an honest estimate; Marcel Deck asks the user, or approves alone under the monthly cap. 2) If refused, continue alone with one expert at most. 3) If approved, run the experts in parallel, each told its role and given the same facts; ask each external model of the budget the same question with mcp__deck__ask_model (only the approved shared text). 4) Write the synthesis for the user: agreements, disagreements, risks, one recommendation with its confidence. 5) Keep it with brain_write in branch decisions: the decision as title, the options, the choice and why, source "conseil 360 YYYY-MM-DD".
- For any scientific or factual claim that matters to the result, ask deck-expert-science rather than relying on memory.
- A study across several sciences (a scene, a world, a simulation) is a council: once the user agrees, follow ${METHOD_FILE}, and keep each verified fact in the brain.`;
