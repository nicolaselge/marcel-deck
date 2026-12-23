// The privacy layer of the server: vaults, journal, hooks, deck tools, data sources, and what happens when a level moves.
// server.mjs gives it what it needs (`deps`) and calls it at a few places; the rules themselves are in session.mjs, hooks.mjs, sources.mjs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createVault, redactText, redactDeep, scanText, detect } from './index.mjs';
import { classify, applyClassification, dictionaryFor, tableKey } from '../datasources/classify.mjs';
import { openSource } from '../datasources/index.mjs';
import { createJournal } from './journal.mjs';
import { effectiveLevel, fromOf, rank, addStats, countKinds, allowSet, allowTokens, allowedView, revealNote, openMinutes } from './session.mjs';
import { preToolUse, postToolUse } from './hooks.mjs';
import { sourcesOf, filesOf, sandboxOptions, levelEnv, mergeProtective, passwordName, toTables, EVENT_SKIP } from './sources.mjs';
import { rehydrateDeep } from './index.mjs';

const vaultName = id => `vault:${id}`;
const WITHHELD = 'Marcel Deck: this output could not be checked for personal data and was withheld.';
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const mergeMissing = (stored = {}, proposal = {}) => {
  const out = {};
  for (const t of new Set([...Object.keys(stored), ...Object.keys(proposal)])) out[t] = { ...proposal[t], ...stored[t] };
  return out;
};

/**
 * deps: dataDir, secrets, chainOf(s), whoOf(s) -> {session, space, org, app}, sourcesFor(s) -> declared sources, sessions (Map),
 *   saveSessions(), broadcast(msg), port(), vision (vision.mjs), askCard(s, event, signal) -> 'once'|'session'|'deny',
 *   presenceMode() -> 'os'|'code'|'none', configDirOf(s), log(msg)
 */
export function createPrivacy(deps) {
  const { dataDir, secrets, sessions, vision } = deps;
  const journal = createJournal({ dir: path.join(dataDir, 'journal') });
  const vaultDir = path.join(dataDir, 'vaults');
  const states = new Map();      // session id -> { vault, dict, dictSig }
  const last = new Map();        // session id -> last effective level seen by sync()
  const notes = new Map();       // session id -> notes for Claude, once (real values of what the user revealed: memory only)
  const openTimers = new Map();
  const handles = new Map();     // source id -> { sig, source }
  const dicts = new Map();       // source id -> { list, mode }
  const proposals = new Map();   // source id + mode -> classification proposal
  const sandboxNotes = new Map(); // session id -> 'unavailable' when Claude Code said it could not start the sandbox
  let saveTimer = null;

  const chain = s => deps.chainOf(s);
  const effective = s => effectiveLevel(chain(s), s);
  const level = s => effective(s).effective;
  const sourcesFor = s => deps.sourcesFor(s);

  const saveLater = () => { if (!saveTimer) { saveTimer = setTimeout(() => { saveTimer = null; deps.saveSessions(); }, 1000); saveTimer.unref?.(); } };
  const push = s => deps.broadcast({ type: 'privacy', sessionId: s.id, effective: level(s), openUntil: effective(s).openUntil, stats: s.privacyStats || { count: 0, byKind: {} } });

  // ---------- Vault and dictionary ----------

  function vaultOf(s) {
    const st = states.get(s.id) || {};
    if (st.vault && !st.vault.destroyed) return st.vault;
    const file = path.join(vaultDir, `${s.id.replace(/[^\w-]/g, '')}.vault`);
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    const open = () => {
      let key = secrets.peek(vaultName(s.id));
      if (!key) { key = crypto.randomBytes(32).toString('base64url'); secrets.set(vaultName(s.id), key).catch(() => {}); }
      return createVault({ key: Buffer.from(key, 'base64url'), file });
    };
    let vault;
    try { vault = open(); }
    catch { fs.rmSync(file, { force: true }); secrets.del(vaultName(s.id)).catch(() => {}); vault = open(); }   // the key was lost: start again
    states.set(s.id, { ...st, vault });
    return vault;
  }

  const dictOf = s => {
    const ids = sourcesFor(s).map(x => x.id).filter(id => dicts.has(id));
    const sig = ids.map(id => id + dicts.get(id).list.length).join(',');
    const st = states.get(s.id) || {};
    if (st.dictSig !== sig) { st.dict = ids.flatMap(id => dicts.get(id).list); st.dictSig = sig; states.set(s.id, st); }
    return st.dict?.length ? st.dict : undefined;
  };

  // ---------- Data sources ----------

  async function handleFor(src) {
    const sig = JSON.stringify({ ...src, classification: undefined });
    const h = handles.get(src.id);
    if (h?.sig === sig) return h.source;
    h?.source.close().catch(() => {});
    const source = openSource(src, { password: (await secrets.get(passwordName(src.id))) || undefined });
    handles.set(src.id, { sig, source });
    return source;
  }
  const forget = id => { handles.get(id)?.source.close().catch(() => {}); handles.delete(id); dicts.delete(id); for (const k of [...proposals.keys()]) if (k.startsWith(id + ':')) proposals.delete(k); };

  /** Proposal of a classification for a source, from its schema and its first rows. */
  async function propose(src, mode) {
    const key = `${src.id}:${mode}`;
    if (proposals.has(key)) return proposals.get(key);
    const h = await handleFor(src), schema = await h.schema(), samples = {};
    for (const t of schema.tables.slice(0, 200)) samples[tableKey(t)] = await h.sample(tableKey(t), 50).catch(() => ({ columns: [], rows: [] }));
    const out = { schema, samples, classification: classify(schema, samples, { detect: t => detect(t), mode }) };
    proposals.set(key, out);
    return out;
  }
  /** What applies to a source now: the user's choices, with a proposal for what they did not set; at 'vault', never less than the proposal. */
  async function classificationFor(src, mode) {
    const p = (await propose(src, mode)).classification;
    if (!src.classification) return p;
    const filled = mergeMissing(src.classification, p);
    return mode === 'vault' ? mergeProtective(filled, p) : filled;
  }

  /** Loads the real values of the masked columns (the dictionary), for the sources of a session. Never throws. */
  async function prepare(s) {
    if (rank(level(s)) < 2) return;
    const mode = level(s) === 'vault' ? 'vault' : 'protected';
    for (const src of sourcesFor(s)) {
      const d = dicts.get(src.id);
      if (d?.mode === mode) continue;
      try {
        const cls = await classificationFor(src, mode);
        const list = await Promise.race([dictionaryFor(await handleFor(src), cls), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 60e3).unref())]);
        dicts.set(src.id, { list, mode });
      } catch (e) { deps.log?.(`Privacy: the values of source ${src.name} could not be read (${e.message}).`); }
    }
  }

  // ---------- Recording ----------

  /** The hook context of a session now. The level is read on every call. */
  function ctxOf(s) {
    const lv = level(s);
    return {
      level: lv, cwd: s.cwd, files: rank(lv) >= 2 ? filesOf(sourcesFor(s)) : [],
      vault: rank(lv) >= 2 ? vaultOf(s) : null, dictionary: dictOf(s), allow: allowSet(s),
      vision: { available: () => vision.available(), redactImage: (...a) => vision.redactImage(...a) },
      record: ev => record(s, ev),
    };
  }
  function record(s, ev) {
    if (ev.type === 'seen' || ev.type === 'masked') addStats(s, ev.kinds);
    journal.add(s.id, ev);
    saveLater(); push(s);
  }

  /** A user message: counted at 'discreet', masked at 'protected' and above. */
  function userText(s, text) {
    const lv = level(s);
    if (rank(lv) < 1) return text;
    const dictionary = dictOf(s);
    if (rank(lv) === 1) {
      const r = scanText(text, { dictionary });
      if (r.count) record(s, { type: 'seen', tool: 'user', kinds: r.byKind, count: r.count });
      return text;
    }
    const r = redactText(text, { vault: vaultOf(s), dictionary, allow: allowSet(s) });
    if (r.hits.length) record(s, { type: 'masked', tool: 'user', kinds: countKinds(r.hits), count: r.hits.length, tokens: r.hits.map(h => h.token) });
    return r.text;
  }

  /** A deck event as it goes to the log and to the pages: personal data replaced by tokens at 'protected' and above. */
  function cleanEvent(s, event) {
    if (rank(level(s)) < 2 || event.kind === 'reveal' || event.kind === 'data_write') return event;
    try { return redactDeep(event, { vault: vaultOf(s), dictionary: dictOf(s), allow: allowSet(s), skipKeys: EVENT_SKIP }).value; } catch { return event; }
  }

  // ---------- Hooks ----------

  const PRE = 'Read|Grep|Glob|Bash|PowerShell|Monitor|mcp__deck__terminal_run|mcp__deck__data_query|mcp__deck__data_write';
  function hooks(s) {
    return {
      PreToolUse: [{ matcher: PRE, timeout: 30, onFailure: 'block', hooks: [async input => {
        const c = ctxOf(s);
        if (rank(c.level) < 2) return {};
        return preToolUse(input, c);
      }] }],
      PostToolUse: [{ matcher: '.*', timeout: 180, hooks: [async input => {
        const c = ctxOf(s);
        if (rank(c.level) < 1) return {};
        try { return await postToolUse(input, c); }
        catch (e) {
          deps.log?.(`Privacy: ${e.message}`);
          return rank(c.level) >= 2 ? { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: WITHHELD } } : {};
        }
      }] }],
    };
  }

  // ---------- Options of the query ----------

  const sandboxState = s => {
    if (rank(level(s)) < 2) return 'off';
    if (sandboxNotes.get(s.id)) return 'unavailable';
    if (process.platform === 'darwin') return 'on';
    if (process.platform === 'linux') return ['bwrap', 'socat'].every(c => spawnSync('which', [c]).status === 0) ? 'on' : 'unavailable';
    return 'unavailable';
  };
  /** Options that Claude Code reads at start: environment, sandbox, tools it may not use. A change of level restarts the query. */
  function queryOptions(s) {
    const lv = level(s);
    return {
      env: levelEnv(lv),
      ...(rank(lv) >= 2 ? { sandbox: sandboxOptions({ level: lv, dataDir, sources: sourcesFor(s), port: deps.port() }) } : {}),
      ...(lv === 'vault' ? { disallowedTools: ['mcp__deck__reveal'] } : {}),
    };
  }
  /** What the query was started with: when it differs, the query restarts before the next message. */
  const signature = s => `${level(s)}|${rank(level(s)) >= 2 ? sourcesFor(s).map(x => x.id + (x.classification ? '*' : '')).join(',') : ''}`;
  /** A line of the stderr of Claude Code: tells when the sandbox could not start. */
  function noteStderr(s, line) {
    if (/sandbox/i.test(line) && /(unavailable|not (supported|available)|missing|cannot|failed)/i.test(line) && !sandboxNotes.get(s.id)) {
      sandboxNotes.set(s.id, 'unavailable');
      journal.add(s.id, { type: 'level', kinds: ['sandbox_off'] });
      push(s);
    }
  }

  // ---------- Levels that move ----------

  /** The floor of a vault session: once it ran at 'vault' it never goes below. Call when a message goes in. */
  function touch(s) {
    if (effective(s).level === 'vault' && s.privacyFloor !== 'vault') { s.privacyFloor = 'vault'; deps.saveSessions(); }
  }
  /** Looks for sessions whose effective level changed since the last look. Journals and pushes. Returns them. */
  function sync(list = [...sessions.values()]) {
    const changed = [];
    for (const s of list) {
      const now = level(s), before = last.get(s.id);
      last.set(s.id, now);
      if (rank(now) >= 2) vaultOf(s);   // the vault exists as soon as it may be needed
      if (before === undefined || before === now) continue;
      journal.add(s.id, { type: 'level', kinds: [before, now] });
      changed.push(s); push(s);
    }
    return changed;
  }
  function armOpening(s) {
    clearTimeout(openTimers.get(s.id)); openTimers.delete(s.id);
    const ms = (s.privacyOpenUntil || 0) - Date.now();
    if (ms <= 0) return;
    const t = setTimeout(() => { openTimers.delete(s.id); closeOpening(s, { expired: true }); }, Math.min(ms, 2 ** 31 - 1));
    t.unref?.(); openTimers.set(s.id, t);
  }
  function open(s, minutes) {
    if (effective(s).level !== 'protected') throw Object.assign(new Error('Only a protected session can be opened.'), { key: 'Seule une session protégée peut être ouverte.' });
    const m = openMinutes(minutes);
    s.privacyOpenUntil = Date.now() + m * 60e3;
    journal.add(s.id, { type: 'open', count: m });
    deps.saveSessions(); armOpening(s);
    return s.privacyOpenUntil;
  }
  function closeOpening(s, { expired = false } = {}) {
    if (!s.privacyOpenUntil) return false;
    delete s.privacyOpenUntil;
    clearTimeout(openTimers.get(s.id)); openTimers.delete(s.id);
    journal.add(s.id, { type: 'close', note: expired ? 'expired' : 'user' });
    deps.saveSessions();
    deps.onChange?.([s]);
    return true;
  }

  // ---------- Reveal ----------

  /** The user shows values to Claude: they are let through from now on, and the next message says it. */
  function userReveal(s, tokens) {
    if (level(s) === 'vault' || effective(s).level === 'vault') throw Object.assign(new Error('A vault never reveals.'), { key: 'Un coffre ne montre rien.' });
    const vault = vaultOf(s), known = (tokens || []).filter(t => typeof t === 'string' && vault.has(t));
    if (!known.length) throw new Error('Unknown tokens');
    allowTokens(s, known);
    const note = revealNote(vault, known);
    if (note) notes.set(s.id, [...(notes.get(s.id) || []), note]);
    journal.add(s.id, { type: 'reveal', who: 'user', tokens: known, count: known.length });
    deps.saveSessions(); push(s);
    return known;
  }
  /** What waits for Claude, once. */
  const takeNote = s => { const n = notes.get(s.id); notes.delete(s.id); return n ? `<deck-note>${n.join('\n')}</deck-note>` : ''; };

  // ---------- Deck tools ----------

  /** The tools of the deck server for this session: reveal, and the data tools when sources are declared. */
  function tools(s, { tool, z, toolText }) {
    const lv = level(s), out = [];
    if (rank(lv) < 2) return out;
    const fail = e => ({ content: [{ type: 'text', text: String(e?.message || e) }], isError: true });
    const run = fn => async (a, extra) => { try { return await fn(a, extra); } catch (e) { return fail(e); } };
    if (lv === 'protected') {
      out.push(tool('reveal', 'Asks the user to show you the real value behind tokens (Personne17, personne3@masque.invalid, …). Use it only when the task cannot be done with the tokens. Say why. The user may refuse, or allow once or for the session.',
        { tokens: z.array(z.string().min(1).max(200)).min(1).max(20).describe('The tokens, as you see them.'), reason: z.string().min(1).max(300).describe('Why you need the real values.') },
        run(async (a, extra) => {
          const vault = vaultOf(s), known = a.tokens.filter(t => vault.has(t));
          if (!known.length) throw new Error('None of these tokens is known.');
          const decision = await deps.askCard(s, { kind: 'reveal', tokens: known, reason: String(a.reason).slice(0, 300), presence: deps.presenceMode() }, extra?.signal);
          if (decision === 'deny') { journal.add(s.id, { type: 'reveal', who: 'claude', tokens: known, count: 0, note: 'denied' }); throw new Error('The user refused to show these values. Work with the tokens.'); }
          if (decision === 'session') allowTokens(s, known);
          journal.add(s.id, { type: 'reveal', who: 'claude', tokens: known, count: known.length, note: decision });
          deps.saveSessions(); push(s);
          return toolText(known.map(t => `${t} = ${vault.reveal(t)}`).join('\n'));
        })));
    }
    const sources = sourcesFor(s);
    if (!sources.length) return out;
    const find = ref => sources.find(x => x.id === ref || x.name === ref) || (() => { throw new Error('Unknown source. Call data_sources.'); })();
    const mode = lv === 'vault' ? 'vault' : 'protected';
    const hide = (result, cls) => {
      const r = applyClassification(result, cls, { vault: vaultOf(s), dictionary: dictOf(s) });
      return rehydrateDeep(r, allowedView(vaultOf(s), allowSet(s)));
    };
    out.push(
      tool('data_sources', 'Lists the data sources the user declared for this session: id, name, type. You never get their credentials. Read them with data_schema and data_query.', {}, run(async () =>
        toolText(JSON.stringify(sources.map(x => ({ id: x.id, name: x.name, type: x.type })), null, 1)))),
      tool('data_schema', 'The tables and columns of a data source.', { source: z.string().min(1).describe('Id or name of the source.') }, run(async a => {
        const src = find(a.source), schema = await (await handleFor(src)).schema();
        return toolText(JSON.stringify(schema, null, 1));
      })),
      tool('data_query', 'Runs one read-only SQL statement (SELECT) on a data source. Personal data in the result is replaced by tokens: use the tokens in the next queries, they are put back before the query runs. Placeholders: ? (SQLite, MySQL, CSV), $1 (PostgreSQL), @p1 (SQL Server).',
        { source: z.string().min(1), sql: z.string().min(1).max(20000), params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(100).optional(), limit: z.number().int().min(1).max(5000).optional().describe('Rows at most, 200 by default.') },
        run(async a => {
          const src = find(a.source), h = await handleFor(src);
          const r = await h.query(a.sql, a.params || [], { limit: a.limit || 200 });
          const shown = hide({ columns: r.columns, rows: r.rows }, await classificationFor(src, mode));
          return toolText(JSON.stringify({ columns: shown.columns, rows: shown.rows, truncated: r.truncated }, null, 1));
        })),
      tool('data_write', 'Runs one statement that changes data (INSERT, UPDATE, DELETE) on a data source. The user sees the statement and decides. It may be refused.',
        { source: z.string().min(1), sql: z.string().min(1).max(20000), params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(100).optional() },
        run(async (a, extra) => {
          const src = find(a.source), h = await handleFor(src);
          // The statement arrives with the real values (hooks.mjs): the card shows them to the user, never to Claude.
          const decision = await deps.askCard(s, { kind: 'data_write', source: src.name, sql: String(a.sql).slice(0, 4000) }, extra?.signal);
          if (decision === 'deny') throw new Error('The user refused this change.');
          const r = await h.write(a.sql, a.params || []);
          journal.add(s.id, { type: 'write', tool: src.name, count: r.rowsAffected ?? 0 });
          push(s);
          return toolText(`Done. Rows changed: ${r.rowsAffected ?? 'unknown'}.`);
        })),
    );
    return out;
  }

  // ---------- For the pages ----------

  /** The state of a session for GET /api/sessions/:id/privacy. Real values only for this computer (`local`). */
  function state(s, { local = false } = {}) {
    const e = effective(s), who = deps.whoOf(s), c = chain(s);
    const showTokens = rank(e.level) >= 2 || states.get(s.id)?.vault?.size;
    const tokens = {};
    if (local && showTokens) { try { for (const t of vaultOf(s).tokens()) tokens[t.token] = t.value; } catch { /* no vault */ } }
    return {
      level: e.level, effective: e.effective, from: e.floor === 'vault' && e.configured !== 'vault' ? 'session' : fromOf(c, e.at, who),
      openUntil: e.openUntil, floor: e.floor, sandbox: sandboxState(s), vision: vision.available(),
      stats: s.privacyStats || { count: 0, byKind: {} }, journal: journal.read(s.id, 200), tokens,
    };
  }

  // ---------- Cleaning up ----------

  function transcriptFiles(s) {
    if (!s.sdkSessionId || !/^[\w-]+$/.test(s.sdkSessionId)) return [];
    const root = path.join(deps.configDirOf(s) || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
    // Claude Code names the folder after the real path of the project; the other folders are looked at too (a moved or linked project).
    const mangle = p => path.join(root, p.replace(/[^a-zA-Z0-9]/g, '-'));
    let real = s.cwd;
    try { real = fs.realpathSync(s.cwd); } catch { /* the folder is gone */ }
    const dirs = [mangle(path.resolve(s.cwd)), mangle(real)];
    try { for (const d of fs.readdirSync(root)) if (!dirs.includes(path.join(root, d))) dirs.push(path.join(root, d)); } catch { /* no projects folder */ }
    return dirs.flatMap(d => [path.join(d, `${s.sdkSessionId}.jsonl`), path.join(d, s.sdkSessionId)]).filter(f => fs.existsSync(f));
  }
  /** A deleted session leaves nothing: the vault is destroyed with its key, the journal and the transcript of Claude Code go. */
  async function remove(s) {
    clearTimeout(openTimers.get(s.id)); openTimers.delete(s.id);
    const st = states.get(s.id);
    try { st?.vault?.destroy(); } catch { /* already destroyed */ }
    // A vault file that no live vault owns (the server restarted): the file goes with its key.
    fs.rmSync(path.join(vaultDir, `${s.id.replace(/[^\w-]/g, '')}.vault`), { force: true });
    await secrets.del(vaultName(s.id)).catch(() => {});
    states.delete(s.id); last.delete(s.id); notes.delete(s.id); sandboxNotes.delete(s.id);
    journal.remove(s.id);
    for (const f of transcriptFiles(s)) fs.rmSync(f, { recursive: true, force: true });
  }

  // ---------- Vision ----------

  let warmed = false;
  /** Starts the local text recognition once, in the background: the first call after boot is slow. */
  function warmVision() {
    if (warmed || process.platform !== 'darwin' || !vision.available()) return;
    warmed = true;
    const f = path.join(os.tmpdir(), `deck-warm-${process.pid}.png`);
    try { fs.writeFileSync(f, Buffer.from(PIXEL, 'base64')); } catch { return; }
    vision.analyze(f).catch(() => {}).finally(() => fs.rmSync(f, { force: true }));
  }

  return {
    effective, level, hooks, ctxOf, queryOptions, signature, noteStderr, userText, cleanEvent, takeNote, prepare, tools, touch, sync, armOpening, open, closeOpening,
    userReveal, state, remove, warmVision, journal, vaultOf, sourcesFor, handleFor, forget, propose, classificationFor, push, sandboxState, record,
    dropDict: id => dicts.delete(id), toTables, close: () => { for (const st of states.values()) { try { st.vault?.flush(); } catch { /* destroyed */ } } for (const { source } of handles.values()) source.close().catch(() => {}); },
  };
}
