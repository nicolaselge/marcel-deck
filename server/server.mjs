// Marcel Deck — backend.
// One HTTP server: REST API + WebSocket + static UI.
// Each deck session drives one Claude Code session through the Claude Agent SDK,
// with the user's own settings, skills, plugins, hooks, MCP servers and CLAUDE.md.

import express from 'express';
import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { query, listSessions, getSessionMessages, createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { initBrowser, setDeckPort, browserAvailable, browserMessage, browserDetach, browserTool, browserToolTab, browserRefLabel, closeBrowserTab, closeBrowsers, removeBrowserProfile } from './browser.mjs';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { gitInfo, gitBrief, gitBranches, gitCheckout, gitDiff, gitFilePatch, gitReflog, userError } from './git.mjs';
import { termMessage, termDetach, killTerminalsWhere, killAllTerminals, terminalAvailable, sessionTerminals, terminalText, terminalRun } from './terminal.mjs';
import { fsTree, fsFind, fsRead, fsWrite, watchSession, unwatchSession, closeWatch, cleanEditor } from './files.mjs';
import { initUsage, ledgerSeed, ensureStats, summary, TurnTracker, ledgerAdd, ledgerData, getRates, DECK_AGENTS, COST_POLICY, family } from './usage.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3737);
const HOST = process.env.HOST || '127.0.0.1';
const WORKSPACE = path.resolve(process.env.WORKSPACE || path.join(os.homedir(), 'Documents'));
// The project was first named after another product: a data folder with the old name is still used when it is the only one.
const LEGACY_DATA = path.join(os.homedir(), '.claude-deck');
const DEFAULT_DATA = path.join(os.homedir(), '.marcel-deck');
const DATA_DIR = path.resolve(process.env.DATA_DIR || (!fs.existsSync(DEFAULT_DATA) && fs.existsSync(LEGACY_DATA) ? LEGACY_DATA : DEFAULT_DATA));
initBrowser({ dataDir: DATA_DIR, port: PORT });
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(__dirname, '..', 'web'));
const RUNTIME = process.env.DECK_RUNTIME || 'native';
const LOG_DIR = path.join(DATA_DIR, 'logs');
// Files the user attaches to a message from a browser: the browser gives no path, so the file is copied here
// and the message names this copy (the desktop app names the original file).
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const UI_FILE = path.join(DATA_DIR, 'ui.json');
const MODES = ['default', 'auto', 'acceptEdits', 'plan', 'bypassPermissions'];
// '' = the model's own default effort. 'max' is session-only in Claude Code.
const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];

fs.mkdirSync(LOG_DIR, { recursive: true });

// ---------- One server per data folder ----------

// The lock file names the server that owns DATA_DIR: { pid, port, runtime, host, at }.
// Two servers on the same folder would overwrite each other's sessions and settings.
const VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version; } catch { return '0.0.0'; } })();
const LOCK_FILE = path.join(DATA_DIR, 'server.lock');
const LOCK_EXIT_CODE = 75;
let lockOwned = false;
// Machine-readable lines for a parent process (the desktop app). writeSync: the line is out before any exit.
const machineLine = (tag, data) => { try { fs.writeSync(1, `${tag} ${JSON.stringify(data)}\n`); } catch { /* stdout closed */ } };
function writeLock(port = 0) {
  const data = JSON.stringify({ pid: process.pid, port, runtime: RUNTIME, host: HOST, at: Date.now() });
  if (!lockOwned) {
    // First write: create the file, never replace one. Two servers that start together cannot both pass.
    // A file that is still here belongs to no live server (lockOwner() said so): remove it and try once more.
    try { fs.writeFileSync(LOCK_FILE, data, { flag: 'wx' }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; fs.rmSync(LOCK_FILE, { force: true }); fs.writeFileSync(LOCK_FILE, data, { flag: 'wx' }); }
    lockOwned = true;
    return;
  }
  const tmp = LOCK_FILE + '.' + process.pid;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, LOCK_FILE);
}
function releaseLock() {
  if (!lockOwned) return;
  lockOwned = false;
  try { if (JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')).pid === process.pid) fs.unlinkSync(LOCK_FILE); } catch { /* already gone */ }
}
/** The live server that owns the data folder, or null (no lock, or a stale one). */
async function lockOwner() {
  let cur; try { cur = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')); } catch { return null; }
  if (!cur || !Number.isInteger(cur.pid) || cur.pid === process.pid) return null;
  try { process.kill(cur.pid, 0); } catch (e) { if (e.code !== 'EPERM') return null; }
  // The pid is alive. After a crash it can belong to another program: ask the server itself.
  if (!cur.port) return Date.now() - (cur.at || 0) < 30e3 ? cur : null;   // port 0 = that server is still starting
  try {
    const r = await fetch(`http://127.0.0.1:${cur.port}/api/health`, { signal: AbortSignal.timeout(2000) });
    return (await r.json()).pid === cur.pid ? cur : null;
  } catch { return null; }
}
{
  const other = await lockOwner();
  if (other) {
    const url = other.port ? `http://${other.runtime === 'docker' ? 'localhost' : '127.0.0.1'}:${other.port}` : null;
    if (RUNTIME === 'desktop') machineLine('MARCEL_DECK_LOCKED', { pid: other.pid, port: other.port, runtime: other.runtime, url });
    console.error(`Marcel Deck already runs on this data folder (${DATA_DIR}): ${other.runtime} mode, process ${other.pid}${url ? `, ${url}` : ''}.\nStop it first, or start this one with another DATA_DIR.`);
    process.exit(LOCK_EXIT_CODE);
  }
  writeLock();
  process.on('exit', releaseLock);
}
const usageInit = initUsage(DATA_DIR);
// Session ids are UUIDs made by the server; keep only safe characters anyway.
const logPath = id => path.join(LOG_DIR, String(id).replace(/[^\w-]/g, '') + '.jsonl');
const uploadDir = id => path.join(UPLOAD_DIR, String(id).replace(/[^\w-]/g, ''));

// ---------- Persistence ----------

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };

/** @type {Map<string, any>} deck session id -> session record */
const sessions = new Map();
for (const s of readJson(SESSIONS_FILE, [])) {
  if (s.status === 'running' || s.status === 'waiting') s.status = 'idle';
  // Messages queued for a turn that the last stop of the server cut: they are kept, the user sends them again.
  if (s.queue?.length) s.queuePaused = 'restart';
  sessions.set(s.id, s);
}
if (usageInit.fresh) ledgerSeed([...sessions.values()]);
/** Writes all session records. Temp file + rename: a crash never leaves a half-written file. */
function saveSessions() {
  const tmp = SESSIONS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify([...sessions.values()], null, 2));
  fs.renameSync(tmp, SESSIONS_FILE);
}

// Organizations: each one has its own projects folder, Claude auth, theme, boards and sessions.
// Auth: 'account' = Claude subscription (local login or CLAUDE_CODE_OAUTH_TOKEN), 'api' = ANTHROPIC_API_KEY.
const store = readJson(SETTINGS_FILE, {});
if (!Array.isArray(store.orgs) || !store.orgs.length) {
  store.orgs = [{
    id: 'default', name: 'Principal', icon: 'planet', root: WORKSPACE,
    auth: store.auth || (process.env.ANTHROPIC_API_KEY ? 'api' : 'account'),
    apiKey: store.apiKey, oauthToken: store.oauthToken, theme: { preset: 'nebula' },
  }];
  delete store.auth; delete store.apiKey; delete store.oauthToken; delete store.lastAuthCheck;
}
function saveSettings() {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(store, null, 2), { mode: 0o600 });
}
saveSettings();
for (const s of sessions.values()) if (!s.orgId || !store.orgs.some(o => o.id === s.orgId)) s.orgId = store.orgs[0].id;

const getOrg = id => { const o = store.orgs.find(x => x.id === id); if (!o) throw new Error('Unknown organization'); return o; };
const expandHome = p => String(p || '').trim().replace(/^~(?=$|[\\/])/, os.homedir());
const inside = (root, p) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
// The same test after links are followed: a symbolic link inside root that points out of it is outside.
const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const realOf = p => { try { return fs.realpathSync(p); } catch { return p; } };
const insideReal = (root, p) => inside(root, p) && inside(realOf(root), realOf(p));
const MAX_CONTEXT = 20000;   // characters of context per organization, space or session
const cleanContext = v => String(v ?? '').replace(/\r\n?/g, '\n').trim().slice(0, MAX_CONTEXT);

// Spaces: the server keeps what a turn needs (folder, context, name). Their layout and panes stay in the interface state.
// space.dir is relative to the organization folder: '' = the organization folder itself.
const getSpace = (org, id) => (org.spaces || []).find(x => x.id === id) || null;
/** Folder of a space (absolute). A space without a folder uses the organization folder. */
function spaceBase(org, spaceId) {
  const root = path.resolve(org.root);
  const sp = getSpace(org, spaceId);
  if (!sp?.dir) return root;
  const dir = path.resolve(root, sp.dir);
  return insideReal(root, dir) && isDir(dir) ? dir : root;   // a folder that is gone: the organization folder
}
/** A folder inside `base`, from a path relative to it or absolute. '' gives base. Throws when it goes out of base or does not exist. */
function folderIn(base, p) {
  base = path.resolve(base);
  const raw = expandHome(p);
  const dir = raw ? path.resolve(base, raw) : base;
  if (!insideReal(base, dir)) throw userError('Ce dossier est en dehors de {path}.', { path: base });
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw userError('Dossier introuvable : {path}', { path: dir });
  return dir;
}

/** Environment for the Claude Code process of one organization. */
// Keys and tokens never contain whitespace. `claude setup-token` prints the token on two lines,
// so a copy-paste often carries a line break and an indent in the middle: remove all of it.
const cleanSecret = v => String(v ?? '').replace(/\s+/g, '');

function claudeEnv(org) {
  const env = { ...process.env };
  if (org.auth === 'api') {
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    if (org.apiKey) env.ANTHROPIC_API_KEY = cleanSecret(org.apiKey);
  } else {
    delete env.ANTHROPIC_API_KEY;
    if (org.oauthToken) env.CLAUDE_CODE_OAUTH_TOKEN = cleanSecret(org.oauthToken);
  }
  if (org.configDir) env.CLAUDE_CONFIG_DIR = org.configDir;
  return env;
}

/** Runs fn with the org's Claude config folder, for the SDK helpers that read it in-process. */
async function withConfigDir(org, fn) {
  const before = process.env.CLAUDE_CONFIG_DIR;
  if (org.configDir) process.env.CLAUDE_CONFIG_DIR = org.configDir;
  try { return await fn(); } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
  }
}

function publicOrg(o) {
  const { apiKey, oauthToken, ...rest } = o;
  return {
    ...rest,
    apiKeySet: !!(apiKey || process.env.ANTHROPIC_API_KEY),
    oauthTokenSet: !!(oauthToken || process.env.CLAUDE_CODE_OAUTH_TOKEN),
    rootOk: fs.existsSync(o.root),
  };
}

// ---------- State ----------

/** deck session id -> { q, abort } */
const running = new Map();
/** request id -> { sessionId, resolve, kind, toolName, input, suggestions } */
const pending = new Map();

const clients = new Set();
function broadcast(msg) {
  const data = JSON.stringify(msg);
  for (const ws of clients) if (ws.readyState === 1) ws.send(data);
}
// Sessions go to every page on each change: send the short live figures, not the full stats
// (those come from GET /api/sessions/:id/stats).
function publicSession(s) {
  const { stats, gitTrail, ...rest } = s;
  return {
    ...rest,
    sum: summary(s),
    pending: [...pending.entries()].filter(([, p]) => p.sessionId === s.id)
      .map(([id, p]) => ({ id, kind: p.kind, toolName: p.toolName })),
  };
}
const allSessions = () => [...sessions.values()].map(publicSession);
const pushSessions = () => broadcast({ type: 'sessions', sessions: allSessions() });
// Live figures of one session during a turn, at most once a second.
const statsTimers = new Map();
function pushStats(s) {
  if (statsTimers.has(s.id)) return;
  statsTimers.set(s.id, setTimeout(() => {
    statsTimers.delete(s.id);
    broadcast({ type: 'stats', sessionId: s.id, sum: summary(s) });
  }, 1000));
}

function update(s, patch) {
  Object.assign(s, patch, { updatedAt: Date.now() });
  saveSessions();
  pushSessions();
}
function emit(s, event) {
  event.ts ??= Date.now();
  fs.appendFile(logPath(s.id), JSON.stringify(event) + '\n', () => {});
  broadcast({ type: 'event', sessionId: s.id, event });
}

// ---------- Projects ----------

async function listProjects(org) {
  const entries = await fsp.readdir(org.root, { withFileTypes: true }).catch(() => []);
  return entries.filter(e => e.isDirectory() && !e.name.startsWith('.'))
    .map(e => e.name).sort((a, b) => a.localeCompare(b));
}
function projectDir(org, name) {
  const root = path.resolve(org.root);
  const dir = path.resolve(root, String(name));
  if (dir !== root && !dir.startsWith(root + path.sep)) throw new Error('Invalid project path');
  return dir;
}

// ---------- Message conversion (live stream and history) ----------

function truncate(v, n = 4000) {
  const str = typeof v === 'string' ? v : (JSON.stringify(v, null, 2) ?? '');
  return str.length > n ? str.slice(0, n) + `\n… (+${str.length - n} characters)` : str;
}
function blockText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(c => c.type === 'text' ? c.text : `[${c.type}]`).join('\n');
  return JSON.stringify(content);
}

/** Turns one SDK/transcript message into deck events. */
function toEvents(m) {
  const out = [];
  const sub = !!m.parent_tool_use_id;
  const content = m.message?.content;
  if (m.type === 'assistant' && Array.isArray(content)) {
    for (const b of content) {
      if (b.type === 'text' && b.text.trim()) out.push({ kind: 'assistant', text: b.text, sub });
      else if (b.type === 'thinking' && b.thinking?.trim()) out.push({ kind: 'thinking', text: truncate(b.thinking, 3000), sub });
      else if (b.type === 'tool_use') out.push({ kind: 'tool', id: b.id, name: b.name, input: truncate(b.input, 3000), sub });
    }
  } else if (m.type === 'user') {
    if (typeof content === 'string') { if (!sub) out.push({ kind: 'user', text: stripNote(content) }); }
    else if (Array.isArray(content)) {
      for (const b of content) {
        if (b.type === 'tool_result') out.push({ kind: 'tool_result', id: b.tool_use_id, error: !!b.is_error, text: truncate(blockText(b.content), 2000) });
        else if (b.type === 'text' && !sub && !m.isSynthetic && !b.text.startsWith('<')) out.push({ kind: 'user', text: b.text });
      }
    }
  }
  return out;
}

// ---------- Git position of a session ----------

// Reads the repository state of the session folder. When HEAD or the branch moved since the last look,
// the move goes to the session log (the transcript shows it) and to the session's trail.
const gitBusy = new Map();
async function refreshGit(s, { quiet = false } = {}) {
  if (gitBusy.has(s.id)) return gitBusy.get(s.id);
  const job = (async () => {
    let info = null;
    try { info = await gitInfo(s.cwd); } catch { /* git missing or folder gone */ }
    const now = gitBrief(info), before = s.git || null;
    if (now && !s.gitStart) s.gitStart = { head: info.headFull, branch: now.branch, at: Date.now() };
    // HEAD's reflog holds every move in order (checkout, commit, reset, merge…): the new entries are what happened.
    const log = now ? await gitReflog(s.cwd).catch(() => null) : null;
    const seen = s.gitLog ?? null;
    if (log) s.gitLog = log.count;
    if (now && before && !quiet && (now.head !== before.head || now.branch !== before.branch)) {
      const fresh = log && seen != null && log.count > seen ? log.entries.slice(0, log.count - seen).reverse() : [];
      const moves = fresh.length ? fresh.map(e => e.action === 'branch'
          ? { kind: 'git', action: 'branch', branch: e.to, from: e.from, head: e.sha, detached: now.detached && e === fresh.at(-1) }
          : { kind: 'git', action: e.action, branch: now.branch, head: e.sha, subject: e.subject })
        : [{ kind: 'git', action: now.branch !== before.branch ? 'branch' : 'commit', branch: now.branch, from: before.branch, head: now.head, subject: now.subject, detached: now.detached }];
      for (const move of moves) { emit(s, move); (s.gitTrail ||= []).push({ ...move, ts: Date.now() }); }
      if (s.gitTrail.length > 300) s.gitTrail.splice(0, s.gitTrail.length - 300);
    }
    if (JSON.stringify(now) !== JSON.stringify(before)) {
      s.git = now;
      saveSessions();
      broadcast({ type: 'git', sessionId: s.id, git: now });
    }
    return info;
  })().finally(() => gitBusy.delete(s.id));
  gitBusy.set(s.id, job);
  return job;
}
// During a turn: look after tool results, at most once every 1.2 s.
const gitTimers = new Map();
function watchGit(s) {
  if (gitTimers.has(s.id)) return;
  gitTimers.set(s.id, setTimeout(() => { gitTimers.delete(s.id); refreshGit(s); }, 1200));
}
const LANG_POLICY = lang => `Response language (set by the user in Marcel Deck, the app that runs this session): write every message to the user in ${lang}, whatever language the user writes in. This is the user's explicit choice: it overrides any other instruction about the response language, including rules from skills, plugins, output styles or CLAUDE.md files that say to answer in the user's language or in another language. Keep code, commands, file names and quoted text as they are.`;

/** The contexts the user wrote for the organization, the space and the session, for the system prompt. */
function contextPolicy(org, s) {
  const sp = getSpace(org, s.spaceId);
  const parts = [
    org.context && `### Organization "${org.name}"\n${org.context}`,
    sp?.context && `### Space "${sp.name || 'space'}"\n${sp.context}`,
    s.context && `### Session "${s.title}"\n${s.context}`,
  ].filter(Boolean);
  if (!parts.length) return '';
  return `Context written by the user in Marcel Deck (the app that runs this session). It applies to the whole session: keep it in mind for every answer. When two parts disagree, the most specific one wins (session, then space, then organization).\n\n${parts.join('\n\n')}`;
}

const LANG_NOTE = lang => `<deck-setting>Response language chosen by the user in Marcel Deck: ${lang}. Write your messages to the user in ${lang}.</deck-setting>`;
const stripNote = t => String(t).replace(/\n*<deck-setting>[\s\S]*?<\/deck-setting>\s*$/, '');

// ---------- Tools of the deck for Claude ----------

const toolText = s => ({ content: [{ type: 'text', text: s }] });
const DECK_READ_TOOLS = ['mcp__deck__terminal_list', 'mcp__deck__terminal_read', 'mcp__deck__browser_snapshot', 'mcp__deck__browser_screenshot', 'mcp__deck__browser_tabs'];

/**
 * The terminal panel of the session, for Claude: the same shells the user sees and types in.
 * Reading is free. `terminal_run` asks the user like any other command (canUseTool), unless the session mode allows it.
 */
function deckTools(s) {
  const idOf = tab => tab === 1 ? s.id : `${s.id}~${tab}`;
  const tab = z.number().int().min(1).max(9).optional().describe('Terminal tab number, 1 by default.');
  // The built-in browser: a tab of its own for this session. The user watches it in the deck and can click and type in it.
  const run = async (name, a) => {
    try {
      const r = await browserTool({ id: s.id, orgId: s.orgId }, name, a);
      if (name !== 'tabs') broadcast({ type: 'browser.used', sessionId: s.id, tab: browserToolTab(s.id) });
      return r.image ? { content: [{ type: 'image', data: r.image, mimeType: 'image/jpeg' }] } : toolText(r.text);
    } catch (e) { return { content: [{ type: 'text', text: e.message }], isError: true }; }
  };
  const ref = z.number().int().min(1).describe('The number of the control, from the last browser_snapshot.');
  const browserTools = !browserAvailable() ? [] : [
    tool('browser_navigate', "Opens an address in the built-in browser of Marcel Deck (this session's own tab) and returns the page: its text and its controls, each with a number. Use the built-in browser to read or use a web page when the claude-in-chrome tools are not available, or when the user asks for it. The user sees the page live in the deck and can sign in there themselves. Sign-ins stay for the sessions of the same organization.",
      { url: z.string().min(1).max(2000).describe('An http or https address.') }, a => run('navigate', a)),
    tool('browser_snapshot', 'Returns what the built-in browser shows now: address, title, text of the page, and its controls with their numbers. Take a new one after the page changed.', {}, () => run('snapshot')),
    tool('browser_screenshot', 'Returns a picture of what the built-in browser shows now. Use it when the layout or an image matters; browser_snapshot is cheaper for text.', {}, () => run('screenshot')),
    tool('browser_click', 'Clicks a control of the page in the built-in browser, then returns the page.', { ref }, a => run('click', a)),
    tool('browser_type', 'Replaces the content of a field of the page in the built-in browser. Never type a password or a payment detail: ask the user to type it themselves in the browser view of the deck.',
      { ref, text: z.string().max(8000), submit: z.boolean().optional().describe('Press Enter after typing.') }, a => run('type', a)),
    tool('browser_select', 'Chooses an option of a select control of the page in the built-in browser.', { ref, option: z.string().max(300).describe('The label of the option.') }, a => run('select', a)),
    tool('browser_press_key', 'Presses a key in the built-in browser, on the focused control: Enter, Escape, Tab, ArrowDown, PageDown…', { key: z.string().regex(/^[\w+]{1,40}$/) }, a => run('press_key', a)),
    tool('browser_scroll', 'Scrolls the page of the built-in browser, then returns it. Positive pixels scroll down; most of one screen by default.', { pixels: z.number().int().min(-20000).max(20000).optional() }, a => run('scroll', a)),
    tool('browser_back', 'Goes back one page in the built-in browser, then returns the page.', {}, () => run('back')),
    tool('browser_tabs', 'Lists the tabs of this session in the built-in browser (the user can open several) and says which one your tools use.', {}, () => run('tabs')),
    tool('browser_use_tab', 'Chooses the tab of the built-in browser that your tools use from now on, and returns its page. A number that is not open yet opens a new tab.', { tab: z.number().int().min(1).max(8) }, a => run('use_tab', a)),
  ];
  return createSdkMcpServer({ name: 'deck', version: '1.0.0', tools: [
    ...browserTools,
    ...(!terminalAvailable() ? [] : [
    tool('terminal_list', "Lists the terminals open in the user's terminal panel for this session (Marcel Deck): tab number, folder, shell, state.", {}, async () => {
      const list = sessionTerminals(s.id);
      return toolText(list.length ? JSON.stringify(list, null, 1) : 'No terminal is open in this session. terminal_run opens one.');
    }),
    tool('terminal_read', "Reads the last lines shown in a terminal of the user's terminal panel for this session. Use it when the user points to something they ran or saw in their terminal (an error, a result), instead of asking them to paste it.",
      { tab, lines: z.number().int().min(1).max(400).optional().describe('How many lines from the end, 80 by default.') }, async a => {
        const out = terminalText(idOf(a.tab || 1), a.lines || 80);
        return toolText(out === null ? `Terminal ${a.tab || 1} is not open in this session.` : out || '(the terminal is empty)');
      }),
    tool('terminal_run', "Types a command in a terminal of the user's terminal panel for this session and returns its output. The user sees the command and its output live, and can type in the same shell (a password, an answer). Use it for a command the user should watch or answer, or one that must share the state of their shell. For your own work, use Bash.",
      { command: z.string().min(1).max(4000).describe('The command line to type, followed by Enter.'), tab,
        wait_seconds: z.number().int().min(1).max(120).optional().describe('How long to wait for the output to stop, 15 by default.') }, async a => {
        const n = a.tab || 1;
        broadcast({ type: 'term.show', sessionId: s.id, tab: n });
        const r = await terminalRun(idOf(n), s.cwd, a.command, (a.wait_seconds || 15) * 1000);
        const note = r.exited ? '\n[the shell exited]' : r.settled ? '' : '\n[still running or waiting for input after the wait: read the terminal again later with terminal_read]';
        return toolText((r.output || '(no output)') + note);
      }),
    ]),
  ] });
}

// ---------- Claude turns ----------

async function runTurn(s, text) {
  if (running.has(s.id)) throw userError('Cette session travaille déjà. Attendez ou arrêtez-la.');
  const abort = new AbortController();
  emit(s, { kind: 'user', text });
  update(s, { status: 'running', lastPrompt: text.slice(0, 140), unread: false });
  const org = getOrg(s.orgId);
  const tracker = new TurnTracker(s, text);
  const smart = org.smartAgents !== false;
  const append = [smart ? COST_POLICY : '', org.claudeLang ? LANG_POLICY(org.claudeLang) : '', contextPolicy(org, s)].filter(Boolean).join('\n\n');
  refreshGit(s, { quiet: true });   // the position before Claude works: moves made outside the turn are not Claude's

  // Every tool that needs the user goes through here, including AskUserQuestion.
  const canUseTool = (toolName, input, { signal, suggestions }) => new Promise(resolve => {
    const id = crypto.randomUUID();
    const kind = toolName === 'AskUserQuestion' ? 'question' : 'approval';
    pending.set(id, { sessionId: s.id, resolve, kind, toolName, input, suggestions });
    emit(s, kind === 'question'
      ? { kind: 'question', id, questions: input.questions || [] }
      // A number of the page says nothing to the user: the card shows the control it stands for.
      : { kind: 'approval', id, toolName, input: truncate(/^mcp__deck__browser_/.test(toolName) && input?.ref ? { ...input, control: browserRefLabel(browserToolTab(s.id) > 1 ? `${s.id}~${browserToolTab(s.id)}` : s.id, input.ref) } : input, 3000), canAlways: !!suggestions?.length });
    update(s, { status: 'waiting' });
    signal.addEventListener('abort', () => {
      if (pending.delete(id)) resolve({ behavior: 'deny', message: 'Interrupted by the user.' });
    }, { once: true });
  });

  const q = query({
    // The language rule also rides with each message: a system prompt rule alone loses against skills or CLAUDE.md that say "answer in the user's language".
    prompt: org.claudeLang ? `${text}\n\n${LANG_NOTE(org.claudeLang)}` : text,
    options: {
      cwd: s.cwd,
      // Files attached from a browser are copied outside the project: Claude may read them without asking.
      ...(fs.existsSync(uploadDir(s.id)) ? { additionalDirectories: [uploadDir(s.id)] } : {}),
      resume: s.sdkSessionId || undefined,
      permissionMode: s.permissionMode,
      allowDangerouslySkipPermissions: s.permissionMode === 'bypassPermissions',
      model: s.model || undefined,
      effort: s.effort || undefined,
      // Ultracode: standing multi-agent orchestration (workflows) for every turn of the session.
      ...(s.ultracode ? { settings: { ultracode: true } } : {}),
      canUseTool,
      abortController: abort,
      env: claudeEnv(org),
      // Same behaviour as Claude Code itself: its system prompt, and user + project + local settings.
      // "Optimise agents": the deck's own sub-agents (cheapest fitting model and effort) and the rule to use them.
      systemPrompt: { type: 'preset', preset: 'claude_code', ...(append ? { append } : {}) },
      ...(smart ? { agents: DECK_AGENTS } : {}),
      settingSources: ['user', 'project', 'local'],
      // The deck's own tools: the terminal panel of the session and the built-in browser. Reading needs no question; acting does.
      mcpServers: { deck: deckTools(s) }, allowedTools: DECK_READ_TOOLS,
      // Claude in Chrome: the CLI leaves its browser tools off unless asked. A container has no Chrome to reach.
      ...(RUNTIME === 'docker' ? {} : { extraArgs: { chrome: null } }),
      stderr: line => process.stderr.write(`[${s.id.slice(0, 8)}] ${line}`),
    },
  });
  const run = { q, abort, stopped: false };
  running.set(s.id, run);

  try {
    for await (const m of q) {
      if (tracker.onMessage(m)) pushStats(s);
      if (m.type === 'rate_limit_event') noteRateLimit(org, m.rate_limit_info);
      if (m.type === 'system' && m.subtype === 'init') {
        update(s, {
          sdkSessionId: m.session_id, activeModel: m.model,
          commands: [...new Set([...(m.slash_commands || []), ...(m.skills || [])])].sort(),
          tools: m.tools?.length || 0, mcp: (m.mcp_servers || []).map(x => ({ name: x.name, status: x.status })),
          authSource: m.apiKeySource,
        });
      } else if (m.type === 'assistant' || m.type === 'user') {
        for (const e of toEvents(m)) if (e.kind !== 'user') emit(s, e);
        if (m.type === 'user') watchGit(s);   // a tool just ran: the branch, HEAD or files may have moved
      } else if (m.type === 'result') {
        // The user stopped the turn: the SDK reports it as an error ("error_during_execution" and a diagnostic line). It is not one.
        const halted = run.stopped && !!m.is_error;
        if (halted) run.saidStopped = true;
        emit(s, { kind: 'result', ok: !m.is_error, stopped: halted || undefined, subtype: m.subtype, cost: m.total_cost_usd, ms: m.duration_ms, turns: m.num_turns,
          text: m.is_error && !halted ? (m.result || (m.errors || []).join('\n')) : undefined });
        if (m.is_error && s.queue?.length && !run.stopped) s.queuePaused = 'error';   // the next messages wait: they would fail the same way
        const spent = tracker.finish(m);
        if (spent) ledgerAdd(s.orgId, spent);
        update(s, { cost: ensureStats(s).cost });
        limitsCache.delete(org.id);   // the plan limits moved
      }
    }
    update(s, { status: 'idle', unread: true });
  } catch (err) {
    const aborted = abort.signal.aborted;
    if (!aborted && !run.stopped && s.queue?.length) s.queuePaused = 'error';   // the next messages wait: they would fail the same way
    // A stop of the user is never a failure, also when the SDK process ends with an error because of it.
    const halted = aborted || run.stopped;
    if (!halted) emit(s, { kind: 'error', text: String(err?.message || err) });
    else if (!run.saidStopped) emit(s, { kind: 'info', text: 'Arrêté.' });   // the result line already says it
    update(s, { status: halted ? 'idle' : 'error', unread: true });
  } finally {
    const spent = tracker.finish(null);   // no result (stopped, error): keep the estimated spend
    if (spent) { ledgerAdd(s.orgId, spent); update(s, { cost: ensureStats(s).cost }); }
    // Questions left of this turn end with it, before a next turn can ask its own.
    for (const [id, p] of pending) if (p.sessionId === s.id) { pending.delete(id); p.resolve({ behavior: 'deny', message: 'Turn ended.' }); }
    running.delete(s.id);
    clearTimeout(gitTimers.get(s.id)); gitTimers.delete(s.id);
    await refreshGit(s).catch(() => {});
    broadcast({ type: 'fs', sessionId: s.id });   // the turn is over: an open editor reads the files again
    // A next turn may already run (a message sent during the git refresh above): its status is its own.
    if (!running.has(s.id) && (s.status === 'waiting' || s.status === 'running')) update(s, { status: 'idle' });
    if (!run.stopped) setTimeout(() => drainQueue(s), 0);
  }
}

// ---------- Message queue ----------

// A message sent while Claude works waits in the session's queue. Each one starts its own turn when the
// previous turn ends. Stopping Claude empties the queue: its messages go back to the composer of the user who stopped.
const MAX_QUEUE = 50;
function enqueue(s, text) {
  s.queue ||= [];
  if (s.queue.length >= MAX_QUEUE) throw userError("La file d'attente est pleine.");
  s.queue.push({ id: crypto.randomUUID(), text, at: Date.now() });
  saveSessions(); pushSessions();
}
function drainQueue(s) {
  if (!sessions.has(s.id) || running.has(s.id) || !s.queue?.length || s.queuePaused) return;
  const next = s.queue.shift();
  runTurn(s, next.text).catch(e => emit(s, { kind: 'error', text: String(e?.message || e) }));
}
/** Sends a message: at once when the session is free, else at the end of the queue. */
function sendMessage(s, text) {
  if (running.has(s.id)) return enqueue(s, text);
  if (s.queue?.length) { enqueue(s, text); s.queuePaused = false; return drainQueue(s); }
  return runTurn(s, text);
}

// keepQueue: the server stops. The queued messages stay on disk; the next start shows them paused ('restart').
async function stopTurn(s, ws, { keepQueue = false } = {}) {
  const r = running.get(s.id);
  if (!r) return;
  r.stopped = true;
  if (s.queue?.length && !keepQueue) {
    const texts = s.queue.map(q => q.text);
    s.queue = []; s.queuePaused = false;
    saveSessions(); pushSessions();
    if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'requeue', sessionId: s.id, texts }));
  }
  try { await Promise.race([r.q.interrupt(), new Promise(res => setTimeout(res, 3000))]); } catch { /* ignore */ }
  if (running.has(s.id)) r.abort.abort();
}

function answer(id, { decision, answers }) {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  const s = sessions.get(p.sessionId);
  if (p.kind === 'question') {
    if (decision === 'deny') p.resolve({ behavior: 'deny', message: 'The user dismissed the question.' });
    else p.resolve({ behavior: 'allow', updatedInput: { ...p.input, answers: answers || {} } });
  } else if (decision === 'deny') {
    p.resolve({ behavior: 'deny', message: 'The user denied this action.' });
  } else {
    p.resolve({ behavior: 'allow', updatedInput: p.input,
      ...(decision === 'always' && p.suggestions?.length ? { updatedPermissions: p.suggestions } : {}) });
  }
  if (s) {
    emit(s, { kind: 'answered', id, decision: decision || 'allow', answers });
    const still = [...pending.values()].some(x => x.sessionId === s.id);
    update(s, { status: still ? 'waiting' : 'running' });
  }
}

// ---------- HTTP API ----------

const app = express();
// DNS rebinding guard: a page of another site can point its own name to 127.0.0.1 and call this server.
// Only requests addressed to this machine by a local name pass. ALLOWED_HOSTS adds names (reverse proxy).
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]',
  ...String(process.env.ALLOWED_HOSTS || '').split(/[\s,]+/).filter(Boolean).map(h => h.toLowerCase().replace(/:\d+$/, ''))]);
const hostAllowed = host => typeof host === 'string' && LOCAL_HOSTS.has(host.trim().toLowerCase().replace(/:\d+$/, ''));
app.use((req, res, next) => hostAllowed(req.headers.host) ? next() : res.status(403).type('text/plain').send('Forbidden: unknown Host header. See ALLOWED_HOSTS in the README.\n'));
app.get('/api/health', (req, res) => res.json({ ok: true, runtime: RUNTIME, version: VERSION, pid: process.pid }));
app.use(express.json({ limit: '2mb' }));
app.use(express.static(PUBLIC_DIR));
// Icons and fonts are served locally: no CDN, works offline and in Docker.
const NM = path.join(__dirname, 'node_modules');
app.use('/vendor/phosphor', express.static(path.join(NM, '@phosphor-icons/web/src')));
app.use('/vendor/unbounded', express.static(path.join(NM, '@fontsource-variable/unbounded')));
app.use('/vendor/instrument-sans', express.static(path.join(NM, '@fontsource/instrument-sans')));
app.use('/vendor/jetbrains-mono', express.static(path.join(NM, '@fontsource/jetbrains-mono')));
app.use('/vendor/monaco', express.static(path.join(NM, 'monaco-editor/min')));
app.use('/vendor/xterm', express.static(path.join(NM, '@xterm/xterm')));
app.use('/vendor/xterm-fit', express.static(path.join(NM, '@xterm/addon-fit/lib')));

const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => res.status(400).json({ error: e.message, key: e.key, vars: e.vars }));
const REPORT_LANGS = ['French', 'English', 'Spanish', 'German', 'Italian', 'Portuguese', 'Dutch', 'Japanese', 'Chinese', 'Korean'];
const getSession = id => { const s = sessions.get(id); if (!s) throw new Error('Unknown session'); return s; };

app.get('/api/info', (req, res) => res.json({
  runtime: RUNTIME, browser: browserAvailable(), modes: MODES, defaultRoot: WORKSPACE, home: os.homedir(), sep: path.sep, orgs: store.orgs.map(publicOrg),
}));

// Per-organization sounds, synthesized in the browser. Orgs saved before this have no `sound`:
// the client then uses the defaults (and the old global sound switch) until the next save.
const SOUND_PACKS = ['cristal', 'orbite', 'bulle', 'neon', 'pulse', 'sourd', 'bois', 'verre', 'retro', 'piano', 'cloche', 'clavier'];
const SOUND_EVENTS = ['waiting', 'done', 'error', 'switch'];
const defaultSound = () => ({ enabled: true, pack: 'cristal', volume: 0.6, events: Object.fromEntries(SOUND_EVENTS.map(k => [k, true])) });
function mergeSound(cur, patch) {
  const base = defaultSound();
  const out = { ...base, ...(cur || {}), events: { ...base.events, ...(cur?.events || {}) } };
  if (typeof patch.enabled === 'boolean') out.enabled = patch.enabled;
  if (patch.pack !== undefined) { if (!SOUND_PACKS.includes(patch.pack)) throw new Error('Unknown sound pack'); out.pack = patch.pack; }
  if (patch.volume !== undefined) {
    const v = Number(patch.volume);
    if (!Number.isFinite(v)) throw new Error('Invalid volume');
    out.volume = Math.round(Math.min(1, Math.max(0, v)) * 100) / 100;
  }
  if (patch.events && typeof patch.events === 'object') for (const k of SOUND_EVENTS) if (typeof patch.events[k] === 'boolean') out.events[k] = patch.events[k];
  return out;
}

function applyOrgPatch(o, body) {
  if (typeof body.name === 'string' && body.name.trim()) o.name = body.name.trim().slice(0, 40);
  if (typeof body.icon === 'string') o.icon = body.icon.replace(/[^a-z0-9-]/g, '');
  if (body.root !== undefined) {
    const root = path.resolve(expandHome(body.root));
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw userError('Dossier introuvable : {path}', { path: root });
    const moved = root !== path.resolve(o.root || '');
    o.root = root;
    // A space keeps its folder only when the same relative folder exists in the new organization folder. If not, it follows its parent.
    if (moved) { closeWatch('org:' + o.id); for (const sp of o.spaces || []) closeWatch(`org:${o.id}:${sp.id}`); }
    if (moved) for (const sp of o.spaces || []) if (sp.dir && !(insideReal(root, path.resolve(root, sp.dir)) && isDir(path.resolve(root, sp.dir)))) sp.dir = '';
  }
  if (body.auth) { if (!['account', 'api'].includes(body.auth)) throw new Error('Unknown auth mode'); o.auth = body.auth; }
  if (body.apiKey === null) delete o.apiKey; else if (typeof body.apiKey === 'string' && cleanSecret(body.apiKey)) o.apiKey = cleanSecret(body.apiKey);
  if (body.oauthToken === null) delete o.oauthToken; else if (typeof body.oauthToken === 'string' && cleanSecret(body.oauthToken)) o.oauthToken = cleanSecret(body.oauthToken);
  if (body.configDir !== undefined) o.configDir = body.configDir ? path.resolve(expandHome(body.configDir)) : undefined;
  if (body.theme && typeof body.theme === 'object') o.theme = { ...o.theme, ...body.theme };
  if (body.sound && typeof body.sound === 'object' && !Array.isArray(body.sound)) o.sound = mergeSound(o.sound, body.sound);
  if (typeof body.smartAgents === 'boolean') o.smartAgents = body.smartAgents;
  if (typeof body.context === 'string') o.context = cleanContext(body.context) || undefined;
  // Code editor that "Open in editor" links target. The link is opened by the browser: no command runs here.
  if (body.editor !== undefined) o.editor = cleanEditor(body.editor);
  // Language Claude answers in. '' = Claude follows the user's language.
  if (typeof body.claudeLang === 'string') { const l = body.claudeLang.trim().slice(0, 40); if (l && !/^[\p{L} ()-]+$/u.test(l)) throw new Error('Invalid language name'); o.claudeLang = l || undefined; }
  // Currency the costs of this organization are shown in.
  if (typeof body.currency === 'string' && /^[A-Za-z]{3}$/.test(body.currency)) o.currency = body.currency.toUpperCase();
  // Monthly budget, in the currency the user typed it in. null removes it.
  if (body.budget === null) delete o.budget;
  else if (body.budget && typeof body.budget === 'object') {
    const amount = Number(body.budget.amount);
    if (!(amount > 0)) throw userError('Budget invalide');
    o.budget = { amount: Math.round(amount * 100) / 100, currency: String(body.budget.currency || 'USD').toUpperCase().slice(0, 3) };
  }
  if (body.auth || body.apiKey !== undefined || body.oauthToken !== undefined || body.configDir !== undefined) o.lastAuthCheck = null;
}
const pushOrgs = () => broadcast({ type: 'orgs', orgs: store.orgs.map(publicOrg) });

app.post('/api/orgs', wrap(async (req, res) => {
  const o = { id: crypto.randomUUID().slice(0, 8), name: 'Nouvelle organisation', icon: 'briefcase', root: WORKSPACE, auth: 'account', theme: { preset: 'aurora' }, sound: defaultSound() };
  applyOrgPatch(o, req.body);
  store.orgs.push(o); saveSettings(); pushOrgs();
  res.json(publicOrg(o));
}));
app.patch('/api/orgs/:id', wrap(async (req, res) => {
  const o = getOrg(req.params.id);
  applyOrgPatch(o, req.body); saveSettings(); pushOrgs();
  modelCache.delete(o.id);
  res.json(publicOrg(o));
}));
app.delete('/api/orgs/:id', wrap(async (req, res) => {
  const o = getOrg(req.params.id);
  if (store.orgs.length === 1) throw userError('Gardez au moins une organisation.');
  // The sessions of the organization and of its spaces go with it, but only when the caller says so
  // (`?sessions=1`, after the interface asked the user): a bare DELETE still refuses.
  const mine = [...sessions.values()].filter(s => s.orgId === o.id), n = mine.length;
  if (n && req.query.sessions !== '1') throw userError(n > 1 ? "Cette organisation a encore {n} sessions. Supprimez-les d'abord." : "Cette organisation a encore {n} session. Supprimez-la d'abord.", { n });
  for (const s of mine) await removeSession(s);
  if (n) { saveSessions(); pushSessions(); }
  store.orgs = store.orgs.filter(x => x !== o); saveSettings(); pushOrgs();
  await removeBrowserProfile(o.id);   // its cookies and sign-ins go with it
  killTerminalsWhere(id => id === 'org:' + o.id || id.startsWith('org:' + o.id + ':') || id.startsWith('org:' + o.id + '~'));
  closeWatch('org:' + o.id);
  res.json({ ok: true });
}));

// Spaces of an organization: folder (inside the organization folder), context and name.
app.put('/api/orgs/:id/spaces/:space', wrap(async (req, res) => {
  const o = getOrg(req.params.id);
  const id = String(req.params.space).replace(/[^\w-]/g, '').slice(0, 40);
  if (!id) throw new Error('Invalid space id');
  o.spaces ||= [];
  let sp = getSpace(o, id);
  if (!sp) { sp = { id }; o.spaces.push(sp); }
  if (typeof req.body.name === 'string' && req.body.name.trim()) sp.name = req.body.name.trim().slice(0, 60);
  if (req.body.dir !== undefined) {
    const root = path.resolve(o.root);
    closeWatch(`org:${o.id}:${sp.id}`);
    sp.dir = req.body.dir ? path.relative(root, folderIn(root, req.body.dir)) : '';
    if (!sp.dir) delete sp.dir;
  }
  if (typeof req.body.context === 'string') { sp.context = cleanContext(req.body.context); if (!sp.context) delete sp.context; }
  saveSettings(); pushOrgs();
  res.json(publicOrg(o));
}));
// A deleted space gives its sessions to another space of the same organization.
app.delete('/api/orgs/:id/spaces/:space', wrap(async (req, res) => {
  const o = getOrg(req.params.id);
  const asked = String(req.query.to || '');
  const to = asked !== req.params.space && getSpace(o, asked) ? asked : '';   // an unknown space: the sessions go back to the organization
  let moved = false;
  for (const s of sessions.values()) if (s.orgId === o.id && s.spaceId === req.params.space) { s.spaceId = to || undefined; moved = true; }
  if (moved) { saveSessions(); pushSessions(); }
  o.spaces = (o.spaces || []).filter(x => x.id !== req.params.space);
  killTerminalsWhere(id => id === `org:${o.id}:${req.params.space}` || id.startsWith(`org:${o.id}:${req.params.space}~`));
  closeWatch(`org:${o.id}:${req.params.space}`);
  saveSettings(); pushOrgs();
  res.json({ ok: true });
}));

/** Opens a Claude Code process that waits for a message, asks it something, then closes it. No turn is sent: no cost. */
async function withIdleQuery(org, fn, ms = 20000) {
  let stop; const idle = new Promise(r => { stop = r; });
  const q = query({ prompt: (async function* () { await idle; })(), options: {
    env: claudeEnv(org), settingSources: [], cwd: DATA_DIR, persistSession: false,
  } });
  try {
    return await Promise.race([fn(q), new Promise((_, no) => setTimeout(() => no(userError('Délai dépassé')), ms))]);
  } finally { stop(); q.close(); }
}

// ---------- Plan limits (5 hours, week, per model) ----------

const limitsCache = new Map();   // org id -> { at, data }
const LIMIT_LABELS = { session: 'Session de 5 h', weekly_all: 'Semaine, tous modèles' };
function normalizeLimits(rl) {
  if (!rl) return [];
  const pct = x => x?.percent_precise ?? x?.utilization_precise ?? x?.percent ?? x?.utilization ?? null;
  if (Array.isArray(rl.limits) && rl.limits.length) {
    return rl.limits.map(l => ({
      key: l.kind + (l.scope?.model?.display_name ? ':' + l.scope.model.display_name : ''), group: l.group,
      label: l.scope?.model?.display_name ? 'Semaine, {model}' : (LIMIT_LABELS[l.kind] || l.kind), model: l.scope?.model?.display_name,
      pct: pct(l), resetsAt: l.resets_at, severity: l.severity, active: !!l.is_active,
    }));
  }
  const out = [];
  if (rl.five_hour) out.push({ key: 'session', group: 'session', label: LIMIT_LABELS.session, pct: pct(rl.five_hour), resetsAt: rl.five_hour.resets_at });
  if (rl.seven_day) out.push({ key: 'weekly_all', group: 'weekly', label: LIMIT_LABELS.weekly_all, pct: pct(rl.seven_day), resetsAt: rl.seven_day.resets_at });
  for (const m of rl.model_scoped || []) out.push({ key: 'weekly_scoped:' + m.display_name, group: 'weekly', label: `Semaine, ${m.display_name}`, pct: pct(m), resetsAt: m.resets_at });
  return out;
}
async function getLimits(org, force = false) {
  if (org.auth === 'api') return { available: false, kind: 'api', at: Date.now() };
  const hit = limitsCache.get(org.id);
  if (!force && hit && Date.now() - hit.at < 60e3) return hit.data;
  let data;
  try {
    const u = await withIdleQuery(org, q => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }));
    const x = u.rate_limits?.extra_usage;
    data = { available: !!u.rate_limits_available, kind: 'account', plan: u.subscription_type, limits: normalizeLimits(u.rate_limits),
      extra: x?.is_enabled ? { used: x.used_credits, limit: x.monthly_limit, currency: x.currency || 'USD' } : null, at: Date.now() };
  } catch (e) { data = { available: false, kind: 'account', error: String(e.message || e), at: Date.now() }; }
  limitsCache.set(org.id, { at: Date.now(), data });
  return data;
}
// A turn that hits a limit says so at once: keep it so the stats view shows it before the next refresh.
function noteRateLimit(org, info) {
  if (!info) return;
  const hit = limitsCache.get(org.id);
  if (hit) hit.data.live = { status: info.status, type: info.rateLimitType, pct: info.utilization != null ? info.utilization * (info.utilization <= 1 ? 100 : 1) : null, resetsAt: info.resetsAt, at: Date.now() };
  if (info.status === 'rejected' || info.status === 'allowed_warning') broadcast({ type: 'limit', orgId: org.id, info });
}

// Models that Claude Code offers to this org's account, with their versions (Fable, Opus 5.5…).
// Read from the SDK without sending a message: an idle session answers in about 300 ms. Cached 10 min per org.
const modelCache = new Map();
// Some accounts get bare names ("Sonnet"): take the version from the model id ("claude-sonnet-5-5" gives "Sonnet 5.5").
function versionedName(name, id) {
  if (/\d/.test(name)) return name;
  const m = String(id).match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? '.' + m[3] : ''}` : name;
}
async function listModels(org) {
  const hit = modelCache.get(org.id);
  if (hit && Date.now() - hit.at < 600e3) return hit.list;
  const raw = await withIdleQuery(org, q => q.supportedModels());
  const list = raw.map(m => ({
    value: m.value === 'default' ? '' : m.value, resolved: m.resolvedModel || m.value,
    name: m.value === 'default' ? m.displayName : versionedName(m.displayName, m.resolvedModel || m.value),
    efforts: m.supportedEffortLevels || [], auto: !!m.supportsAutoMode,
  }));
  modelCache.set(org.id, { at: Date.now(), list });
  return list;
}
app.get('/api/orgs/:id/models', wrap(async (req, res) => {
  res.json(await listModels(getOrg(req.params.id)));
}));

// Small real call to check the org's auth (Haiku, one turn, no tools).
app.post('/api/orgs/:id/check', wrap(async (req, res) => {
  const org = getOrg(req.params.id);
  const started = Date.now();
  let result = { ok: false, message: 'Pas de réponse' };
  try {
    for await (const m of query({ prompt: 'Reply with exactly: OK', options: {
      model: 'haiku', maxTurns: 1, tools: [], env: claudeEnv(org), settingSources: [], cwd: DATA_DIR, persistSession: false,
    } })) {
      if (m.type === 'system' && m.subtype === 'init') result.source = m.apiKeySource;
      if (m.type === 'result') result = { ...result, ok: !m.is_error, message: m.is_error ? (m.result || m.subtype) : 'Connexion OK' };
    }
  } catch (e) { result = { ok: false, message: String(e.message || e) }; }
  if (!result.ok && /not logged in|\/login/i.test(result.message)) {
    result.message = org.auth === 'api'
      ? 'Aucune clé API valide. Collez une clé de console.anthropic.com.'
      : (RUNTIME === 'docker'
        ? 'Pas connecté. Créez un jeton avec « claude setup-token » et collez-le ici.'
        : 'Pas connecté. Lancez « claude » dans un terminal puis /login, ou collez un jeton.');
  } else if (!result.ok && /invalid.*(api.?key|x-api-key)|authentication_error|401/i.test(result.message)) {
    result.message = org.auth === 'api' ? 'Clé API refusée. Vérifiez-la.' : 'Jeton refusé. Créez-en un nouveau avec « claude setup-token ».';
  }
  org.lastAuthCheck = { ...result, at: Date.now(), ms: Date.now() - started };
  saveSettings(); pushOrgs();
  res.json(publicOrg(org));
}));

// Folder browser: an organization's folder (anywhere), or a space or session folder (`root`: never above it).
app.get('/api/fs/dirs', wrap(async (req, res) => {
  const root = req.query.root ? path.resolve(expandHome(req.query.root)) : null;
  let dir = path.resolve(expandHome(req.query.path || root || os.homedir()));
  if (root && !inside(root, dir)) dir = root;
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const up = path.dirname(dir) !== dir && (!root || dir !== root) ? path.dirname(dir) : null;
  res.json({
    path: dir, parent: up, sep: path.sep, root,
    dirs: entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name).sort((a, b) => a.localeCompare(b)),
  });
}));

app.get('/api/ui', (req, res) => res.json(readJson(UI_FILE, {})));
app.put('/api/ui', wrap(async (req, res) => { await fsp.writeFile(UI_FILE, JSON.stringify(req.body)); res.json({ ok: true }); }));

app.get('/api/orgs/:id/projects', wrap(async (req, res) => res.json(await listProjects(getOrg(req.params.id)))));
// New folder inside an organization's folder. `parent`: absolute, or relative to the organization folder.
app.post('/api/orgs/:id/dirs', wrap(async (req, res) => {
  const org = getOrg(req.params.id);
  const name = String(req.body.name || '').trim();
  if (!/^[\w.\- ]+$/.test(name) || /^\.+$/.test(name)) throw userError('Lettres, chiffres, espaces, points, tirets ou _ seulement.');
  const parent = folderIn(org.root, req.body.parent || '');
  const dir = path.join(parent, name);
  await fsp.mkdir(dir, { recursive: true });
  res.json({ path: dir });
}));
app.post('/api/orgs/:id/projects', wrap(async (req, res) => {
  const org = getOrg(req.params.id);
  const name = String(req.body.name || '').trim();
  if (!/^[\w.\- ]+$/.test(name)) throw userError('Lettres, chiffres, espaces, points, tirets ou _ seulement.');
  await fsp.mkdir(projectDir(org, name), { recursive: true });
  res.json(await listProjects(org));
}));

// Existing Claude Code sessions of a folder (from the desktop app, the CLI, …). `path`: absolute or relative to the organization folder.
app.get('/api/orgs/:id/claude-sessions', wrap(async (req, res) => {
  const org = getOrg(req.params.id);
  const dir = folderIn(org.root, String(req.query.path || ''));
  const known = new Set([...sessions.values()].map(s => s.sdkSessionId));
  const list = await withConfigDir(org, () => listSessions({ dir, limit: 30 })).catch(() => []);
  res.json(list.filter(x => !x.archived).map(x => ({
    sessionId: x.sessionId, title: x.customTitle || x.summary || x.firstPrompt || x.sessionId.slice(0, 8),
    lastModified: x.lastModified, gitBranch: x.gitBranch, imported: known.has(x.sessionId),
  })));
}));

app.get('/api/sessions', (req, res) => res.json(allSessions()));

app.post('/api/sessions', wrap(async (req, res) => {
  const { orgId, title, permissionMode = 'default', model = '', effort = '', ultracode = false, resumeId } = req.body;
  const org = getOrg(orgId);
  const spaceId = typeof req.body.spaceId === 'string' ? req.body.spaceId.replace(/[^\w-]/g, '').slice(0, 40) : '';
  // The session folder: inside its space's folder ('' = that folder itself). `project` is the older field (a folder name).
  const base = spaceBase(org, spaceId);
  const cwd = folderIn(base, req.body.dir ?? req.body.project ?? '');
  const root = path.resolve(org.root);
  const project = path.relative(root, cwd).split(path.sep).join('/') || path.basename(root) || root;
  if (!MODES.includes(permissionMode)) throw new Error('Unknown permission mode');
  if (!EFFORTS.includes(effort)) throw new Error('Unknown effort level');
  const s = {
    id: crypto.randomUUID(), orgId: org.id, ...(spaceId ? { spaceId } : {}), title: title?.trim() || 'Nouvelle session', project, cwd,
    ...(cleanContext(req.body.context) ? { context: cleanContext(req.body.context) } : {}),
    permissionMode, model, effort, ultracode: !!ultracode, sdkSessionId: resumeId || null, status: 'idle', unread: false, cost: 0,
    createdAt: Date.now(), updatedAt: Date.now(),
  };
  if (resumeId) {
    // Import the transcript so the history shows in the deck.
    const msgs = await withConfigDir(org, () => getSessionMessages(resumeId, { dir: cwd })).catch(() => []);
    const lines = msgs.flatMap(toEvents).map(e => JSON.stringify({ ...e, imported: true }));
    if (lines.length) await fsp.writeFile(logPath(s.id), lines.join('\n') + '\n');
  }
  sessions.set(s.id, s);
  saveSessions(); pushSessions();
  refreshGit(s, { quiet: true });
  res.json(s);
}));

app.patch('/api/sessions/:id', wrap(async (req, res) => {
  const s = getSession(req.params.id);
  const patch = {};
  if (typeof req.body.title === 'string') patch.title = req.body.title.trim() || s.title;
  if (typeof req.body.pinned === 'boolean') patch.pinned = req.body.pinned;
  if (typeof req.body.context === 'string') patch.context = cleanContext(req.body.context);
  // Moving a session to another space of its organization. Its folder stays: Claude Code's history is tied to it.
  if (typeof req.body.spaceId === 'string') patch.spaceId = req.body.spaceId.replace(/[^\w-]/g, '').slice(0, 40);
  if (typeof req.body.model === 'string') {
    patch.model = req.body.model.trim();
    const r = running.get(s.id);
    if (r) await r.q.setModel(patch.model || undefined).catch(() => {});
  }
  if (req.body.effort !== undefined || req.body.ultracode !== undefined) {
    if (req.body.effort !== undefined) {
      if (!EFFORTS.includes(req.body.effort)) throw new Error('Unknown effort level');
      patch.effort = req.body.effort;
    }
    if (req.body.ultracode !== undefined) patch.ultracode = !!req.body.ultracode;
    // A running turn takes the change at once. Send both keys: a new effort alone would turn ultracode off.
    const r = running.get(s.id);
    const effort = patch.effort ?? s.effort ?? '', ultracode = patch.ultracode ?? !!s.ultracode;
    if (r) await r.q.applyFlagSettings({ effortLevel: effort || null, ultracode }).catch(() => {});
  }
  if (typeof req.body.color === 'string') patch.color = req.body.color;
  if (req.body.permissionMode) {
    if (!MODES.includes(req.body.permissionMode)) throw new Error('Unknown permission mode');
    patch.permissionMode = req.body.permissionMode;
    const r = running.get(s.id);
    if (r) await r.q.setPermissionMode(patch.permissionMode).catch(() => {});
  }
  // The place of the session in the list of its project: the user sorts by hand. It is not an activity.
  const order = typeof req.body.order === 'number' && Number.isFinite(req.body.order) ? req.body.order : undefined;
  if ((typeof req.body.unread === 'boolean' || order !== undefined) && Object.keys(patch).length === 0) {
    if (typeof req.body.unread === 'boolean') s.unread = req.body.unread;   // reading does not reorder
    if (order !== undefined) s.order = order;
    saveSessions(); pushSessions();
  } else update(s, order === undefined ? patch : { ...patch, order });
  res.json(s);
}));

/** Stops a session and removes what the deck keeps of it. The caller saves and pushes the list. */
async function removeSession(s) {
  await stopTurn(s);
  killTerminalsWhere(id => id === s.id || id.startsWith(s.id + '~'));
  await closeBrowserTab(s.id);
  closeWatch(s.id);
  sessions.delete(s.id);
  await fsp.rm(logPath(s.id), { force: true });
  await fsp.rm(uploadDir(s.id), { recursive: true, force: true });
}
app.delete('/api/sessions/:id', wrap(async (req, res) => {
  await removeSession(getSession(req.params.id));
  saveSessions(); pushSessions();
  res.json({ ok: true });
}));

app.get('/api/sessions/:id/log', wrap(async (req, res) => {
  getSession(req.params.id);
  let raw = '';
  try { raw = await fsp.readFile(logPath(req.params.id), 'utf8'); } catch { /* empty */ }
  res.json(raw.split('\n').filter(Boolean).map(l => JSON.parse(l)));
}));

// A file attached to a message from a browser. The body is the raw file (no size limit: it streams to disk).
// Answers with the path of the copy, that the message then names with @.
app.post('/api/sessions/:id/upload', wrap(async (req, res) => {
  const s = getSession(req.params.id);
  const raw = path.basename(String(req.query.name || 'file')).replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').trim() || 'file';
  const name = raw.length > 120 ? raw.slice(0, 60) + '…' + raw.slice(-59) : raw;
  const dir = uploadDir(s.id);
  await fsp.mkdir(dir, { recursive: true });
  const ext = path.extname(name), stem = name.slice(0, name.length - ext.length);
  let file = path.join(dir, name);
  for (let n = 2; fs.existsSync(file); n++) file = path.join(dir, `${stem} (${n})${ext}`);
  try { await pipeline(req, fs.createWriteStream(file, { flags: 'wx' })); }
  catch (e) { await fsp.rm(file, { force: true }); throw e; }
  res.json({ path: file });
}));

// ---------- Git ----------

const diffOpts = (s, q) => ({ scope: ['work', 'branch', 'session', 'commit'].includes(q.scope) ? q.scope : 'work', ref: String(q.ref || ''), start: s.gitStart?.head || '' });
app.get('/api/sessions/:id/git', wrap(async (req, res) => {
  const s = getSession(req.params.id);
  // Idle session: a move seen here was made by the user or another tool, not by Claude in a turn. It still goes to the trail.
  const info = await refreshGit(s);
  res.json({ git: info ? { ...gitBrief(info), root: info.root, headFull: info.headFull, staged: info.staged, unstaged: info.unstaged, untracked: info.untracked } : null,
    start: s.gitStart || null, trail: (s.gitTrail || []).slice(-100), running: running.has(s.id) });
}));
app.get('/api/sessions/:id/git/branches', wrap(async (req, res) => res.json(await gitBranches(getSession(req.params.id).cwd))));
app.post('/api/sessions/:id/git/checkout', wrap(async (req, res) => {
  const s = getSession(req.params.id);
  if (running.has(s.id)) throw userError('Claude travaille dans cette session. Arrêtez-le ou attendez la fin du tour pour changer de branche.');
  // Other sessions of the same folder share this working tree: do not move the branch under a running one.
  const busy = [...sessions.values()].find(o => o.id !== s.id && o.cwd === s.cwd && running.has(o.id));
  if (busy) throw userError('La session « {title} » travaille dans ce même dossier. Attendez la fin de son tour.', { title: busy.title });
  await gitCheckout(s.cwd, { branch: req.body.branch, create: !!req.body.create });
  const info = await refreshGit(s);
  for (const o of sessions.values()) if (o.id !== s.id && o.cwd === s.cwd) refreshGit(o);
  res.json({ git: gitBrief(info) });
}));
app.get('/api/sessions/:id/git/diff', wrap(async (req, res) => { const s = getSession(req.params.id); res.json(await gitDiff(s.cwd, diffOpts(s, req.query))); }));
app.get('/api/sessions/:id/git/file', wrap(async (req, res) => {
  const s = getSession(req.params.id);
  res.json(await gitFilePatch(s.cwd, { ...diffOpts(s, req.query), path: String(req.query.path || ''), oldPath: req.query.oldPath ? String(req.query.oldPath) : '' }));
}));

// ---------- Files (light editor) ----------

// The editor opens the folder of a session, of an organization ("org:<org>") or of a space ("org:<org>:<space>"): the ids of termTarget.
function fsCwd(id) {
  const target = /~\d$/.test(id) ? null : termTarget(id);
  if (!target) throw new Error('Unknown session');
  return target.cwd;
}

app.get('/api/sessions/:id/fs/tree', wrap(async (req, res) => res.json(await fsTree(fsCwd(req.params.id), String(req.query.path || '')))));
app.get('/api/sessions/:id/fs/find', wrap(async (req, res) => res.json(await fsFind(fsCwd(req.params.id), String(req.query.q || '')))));
app.get('/api/sessions/:id/fs/file', wrap(async (req, res) => res.json(await fsRead(fsCwd(req.params.id), String(req.query.path || ''), { statOnly: req.query.stat === '1' }))));
app.put('/api/sessions/:id/fs/file', (req, res) => Promise.resolve().then(() => fsWrite(fsCwd(req.params.id), req.body || {})).then(r => res.json(r),
  // 409: the file changed on disk since the client read it. The editor then offers to reload or to keep its version.
  e => res.status(e.conflict ? 409 : 400).json({ error: e.message, key: e.key, vars: e.vars, conflict: !!e.conflict, mtime: e.mtime })));
// An open editor holds a lease on the watcher of its session and renews it. Changes arrive as { type: 'fs' } messages.
app.post('/api/sessions/:id/fs/watch', wrap(async (req, res) => {
  const id = req.params.id;
  res.json({ ok: watchSession(id, fsCwd(id), String(req.body?.client || ''), id => broadcast({ type: 'fs', sessionId: id })) });
}));
app.delete('/api/sessions/:id/fs/watch', wrap(async (req, res) => { unwatchSession(req.params.id, String(req.query.client || '')); res.json({ ok: true }); }));

// ---------- Stats ----------

app.get('/api/rates', wrap(async (req, res) => res.json(await getRates())));
app.get('/api/stats', wrap(async (req, res) => res.json({ ledger: ledgerData(), rates: await getRates() })));
app.get('/api/orgs/:id/limits', wrap(async (req, res) => res.json(await getLimits(getOrg(req.params.id), req.query.force === '1'))));
app.get('/api/sessions/:id/stats', wrap(async (req, res) => {
  const s = getSession(req.params.id);
  res.json({ ...ensureStats(s), sum: summary(s), report: s.report || null });
}));

// Written summary of what a session did: Haiku reads a digest of the log (no tools, one turn).
app.post('/api/sessions/:id/report', wrap(async (req, res) => {
  const s = getSession(req.params.id);
  const org = getOrg(s.orgId);
  let events = [];
  try { events = (await fsp.readFile(logPath(s.id), 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { /* empty */ }
  const st = ensureStats(s);
  // The report is in the language of Claude for this organization, else in the language of the interface.
  const asked = String(req.body?.lang || '');
  const reportLang = org.claudeLang || (REPORT_LANGS.includes(asked) ? asked : 'French');
  const lines = [];
  for (const e of events.slice(-400)) {
    if (e.kind === 'user') lines.push(`USER: ${String(e.text).slice(0, 500)}`);
    else if (e.kind === 'assistant' && !e.sub) lines.push(`CLAUDE: ${String(e.text).slice(0, 600)}`);
    else if (e.kind === 'tool' && !e.sub) lines.push(`TOOL ${e.name}: ${String(e.input).replace(/\s+/g, ' ').slice(0, 320)}`);
    else if (e.kind === 'error') lines.push(`ERROR: ${String(e.text).slice(0, 200)}`);
  }
  let digest = lines.join('\n');
  if (digest.length > 60000) digest = '…\n' + digest.slice(-60000);
  if (!digest.trim()) throw userError("Rien à résumer : cette session n'a pas encore travaillé.");
  const files = Object.entries(st.files).filter(([, f]) => f.edits).map(([p]) => p).slice(0, 60).join(', ');
  const prompt = `Here is the log of a Claude Code session in the project "${s.project}" (folder: ${s.cwd}).
The log is abridged: long texts are cut on purpose. Do not mention these cuts.
Files changed: ${files || 'none'}.

${digest}

Write a report in ${reportLang} for the person who runs this session. Plain style, short sentences, no greeting.
Markdown sections, in this order, with their titles translated into ${reportLang}:
## Goal
## What is done
## Important files and commands
## Open points
One to five bullets per section. Invent nothing: if the log does not say a thing, do not write it.`;
  let text = '', cost = 0;
  for await (const m of query({ prompt, options: { model: 'haiku', maxTurns: 1, tools: [], systemPrompt: `You write reports of work sessions, in plain ${reportLang}. All the text, section titles included, is in ${reportLang}.`, env: claudeEnv(org), settingSources: [], cwd: fs.existsSync(s.cwd) ? s.cwd : DATA_DIR, persistSession: false } })) {
    if (m.type === 'result') {
      if (m.is_error) throw m.result ? new Error(m.result) : userError('Le compte rendu a échoué.');
      text = m.result || ''; cost = m.total_cost_usd || 0;
      ledgerAdd(org.id, { cost, tokens: 0, byFamily: { haiku: cost } });
    }
  }
  st.overhead = (st.overhead || 0) + cost;
  s.report = { text, at: Date.now(), cost, upTo: events.length };
  saveSessions();
  res.json(s.report);
}));

// ---------- WebSocket ----------

// A terminal opens in a session folder, an organization folder ("org:<org>") or a space folder ("org:<org>:<space>").
// "<id>~<n>" (n = 2 to 8) is one more shell in the same folder: a tab of the terminal.
function termTarget(id) {
  id = String(id).replace(/~[2-8]$/, '');
  const s = sessions.get(id);
  if (s) return { cwd: s.cwd };
  const m = /^org:([\w-]+)(?::([\w-]+))?$/.exec(id);
  const o = m && store.orgs.find(x => x.id === m[1]);
  return o ? { cwd: m[2] ? spaceBase(o, m[2]) : path.resolve(o.root) } : null;
}

// A browser tab belongs to a session or to an organization ("org:<org>"); "<id>~<n>" (n = 2 to 8) is one more tab.
// Either way its pages live in the profile of that one organization: nothing is shared between organizations.
function browserTarget(id) {
  id = String(id);
  const base = id.replace(/~[2-8]$/, '');
  const s = sessions.get(base);
  if (s) return { id, orgId: s.orgId };
  const m = /^org:([\w-]+)$/.exec(base);
  if (m && store.orgs.some(x => x.id === m[1])) return { id, orgId: m[1] };
  throw new Error('Unknown session');
}

const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws',
  // Same Host rule as HTTP, before the upgrade.
  verifyClient: (info, done) => hostAllowed(info.req.headers.host) ? done(true) : done(false, 403, 'Forbidden') });

wss.on('connection', (ws, req) => {
  // Refuse pages from other sites: this server runs shell commands.
  const origin = req.headers.origin;
  // An opaque origin ("null": sandboxed frame, data: page) or a broken one is refused too.
  let originHost = null;
  try { originHost = origin ? new URL(origin).host : null; } catch { /* not a URL */ }
  if (origin && originHost !== req.headers.host) { ws.close(1008, 'Bad origin'); return; }
  clients.add(ws);
  ws.send(JSON.stringify({ type: 'sessions', sessions: allSessions() }));
  ws.on('close', () => { clients.delete(ws); termDetach(ws); browserDetach(ws); });
  ws.on('message', async raw => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    try {
      if (msg.type === 'send') {
        const s = getSession(msg.sessionId);
        const text = String(msg.text || '').trim();
        if (text) Promise.resolve(sendMessage(s, text)).catch(e => ws.send(JSON.stringify({ type: 'toast', level: 'error', text: e.message, key: e.key, vars: e.vars })));
      } else if (msg.type === 'stop') await stopTurn(getSession(msg.sessionId), ws);
      else if (msg.type === 'unqueue') {
        const s = getSession(msg.sessionId);
        s.queue = (s.queue || []).filter(q => q.id !== msg.id);
        if (!s.queue.length) s.queuePaused = false;
        saveSessions(); pushSessions();
      } else if (msg.type === 'queue.resume') {
        const s = getSession(msg.sessionId);
        s.queuePaused = false; saveSessions(); pushSessions(); drainQueue(s);
      }
      else if (msg.type === 'answer') answer(msg.id, msg);
      else if (typeof msg.type === 'string' && msg.type.startsWith('term.')) termMessage(ws, msg, termTarget);
      else if (typeof msg.type === 'string' && msg.type.startsWith('browser.')) await browserMessage(ws, msg, browserTarget);
    } catch (e) {
      ws.send(JSON.stringify({ type: 'toast', level: 'error', text: e.message, key: e.key, vars: e.vars }));
    }
  });
});

// ---------- Shutdown ----------

// Stops the running turns (and their Claude Code processes), removes the lock, closes the server, exits.
// One place for every cleanup: other modules add theirs here (for example killAllTerminals() of terminal.mjs).
let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  setTimeout(() => process.exit(code), 5000).unref();   // never hang on a turn that does not stop
  await killAllTerminals(600);
  await Promise.race([closeBrowsers(), new Promise(r => setTimeout(r, 2500))]);
  await Promise.allSettled([...running.keys()].map(id => stopTurn(sessions.get(id), null, { keepQueue: true })));
  for (const ws of clients) ws.close(1001, 'Server stopped');
  server.close();
  releaseLock();
  process.exit(code);
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => shutdown(0));
process.on('exit', () => { killAllTerminals(); });   // any other way out: no shell is left behind
// The desktop app holds our stdin: when it closes (the app quit or crashed), stop too. Works on Windows, which has no SIGTERM.
if (RUNTIME === 'desktop') { process.stdin.on('end', () => shutdown(0)).on('error', () => shutdown(0)).resume(); }

server.listen(PORT, HOST, () => {
  // PORT=0 lets the system choose a free port: read the real one.
  const PORT = server.address().port;
  writeLock(PORT);
  setDeckPort(PORT);
  machineLine('MARCEL_DECK_READY', { port: PORT, pid: process.pid, runtime: RUNTIME, version: VERSION });
  console.log(`Marcel Deck  →  http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`Projects     →  ${WORKSPACE}`);
  console.log(`Organizations →  ${store.orgs.map(o => `${o.name} (${o.auth === 'api' ? 'API key' : 'Claude account'})`).join(', ')}  [${RUNTIME}]`);
});
