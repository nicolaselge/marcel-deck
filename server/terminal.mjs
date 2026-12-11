// Marcel Deck — one terminal per session, organization or space: the user's shell in a pty, in that folder.
// The pty lives on the server: a page reload or a second window joins the same shell and gets the tail of its output.
// Messages ride on the deck's WebSocket (`term.*`). Output goes only to the sockets that opened the terminal.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { userError } from './git.mjs';

// Native module (prebuilt binaries, no compiler). When it is missing or does not load, the server still runs
// and the interface says that the terminal is unavailable.
let pty = null;
try {
  const m = await import('@lydell/node-pty');
  pty = typeof m.spawn === 'function' ? m : m.default;
  if (typeof pty?.spawn !== 'function') throw new Error('spawn() not found');
} catch (e) {
  pty = null;
  console.warn(`Terminal unavailable: ${String(e?.message || e).split('\n')[0]}`);
}
export const terminalAvailable = () => !!pty;

const MAX_TAIL = 200_000;        // characters of output kept for a reload
const MAX_INPUT = 65_536;        // characters per `term.input` message
const FLUSH_MS = 16;             // output is sent in batches
const HIGH_WATER = 1024 * 1024;  // bytes waiting in a socket above which the pty is paused
const validSize = (cols, rows) => Number.isInteger(cols) && Number.isInteger(rows) && cols >= 2 && cols <= 500 && rows >= 1 && rows <= 300;

/** @type {Map<string, any>} terminal id (a session id, or "org:<org>" / "org:<org>:<space>") -> terminal */
const terms = new Map();

function shellOf() {
  if (process.platform === 'win32') return { file: 'powershell.exe', args: [] };
  const wanted = process.env.DECK_RUNTIME === 'docker' ? '/bin/bash' : process.env.SHELL;
  const file = [wanted, '/bin/bash', '/bin/sh'].find(f => f && fs.existsSync(f));
  // macOS terminals start a login shell: an app started from the Finder has a short PATH, the profile completes it.
  return { file, args: process.platform === 'darwin' ? ['-l'] : [] };
}

const sendTo = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };

function flush(t) {
  clearTimeout(t.timer); t.timer = null;
  if (!t.out) return;
  const data = JSON.stringify({ type: 'term.output', sessionId: t.id, data: t.out });
  t.out = '';
  let waiting = 0;
  for (const ws of t.subs) if (ws.readyState === 1) { ws.send(data); waiting = Math.max(waiting, ws.bufferedAmount); }
  // A page that reads slower than the command writes: stop reading the pty until the socket drains.
  if (waiting > HIGH_WATER && !t.paused && !t.exit) { t.paused = true; try { t.proc.pause(); } catch { /* gone */ } t.drain = setInterval(() => drain(t), 50); }
}
function drain(t) {
  if (!t.exit && [...t.subs].some(ws => ws.readyState === 1 && ws.bufferedAmount > HIGH_WATER / 4)) return;
  clearInterval(t.drain); t.drain = null; t.paused = false;
  if (!t.exit) try { t.proc.resume(); } catch { /* gone */ }
}

// The folder a shell is in now (it moves with `cd`). Linux reads it from /proc, macOS asks lsof; Windows has no cheap way: the start folder stays.
function readCwd(pid) {
  if (process.platform === 'linux') return fs.promises.readlink(`/proc/${pid}/cwd`).catch(() => null);
  if (process.platform !== 'darwin') return Promise.resolve(null);
  return new Promise(res => execFile('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { timeout: 1500 }, (err, out) => {
    const line = err ? null : String(out).split('\n').find(l => l.startsWith('n'));
    res(line ? line.slice(1) : null);
  }));
}
// Asked a moment after the shell wrote something (a command just ended, the prompt is back), once per second at most.
function watchCwd(t, proc) {
  if (t.cwdTimer) return;
  t.cwdTimer = setTimeout(async () => {
    const dir = await readCwd(proc.pid);
    setTimeout(() => { t.cwdTimer = null; }, 600);
    if (t.proc !== proc || t.exit || !dir || dir === t.cwd) return;
    t.cwd = dir;
    if (terms.get(t.id) === t) for (const ws of t.subs) sendTo(ws, { type: 'term.cwd', sessionId: t.id, cwd: dir });
  }, 400);
  t.cwdTimer.unref?.();
}

function spawn(t, cwd, cols, rows) {
  if (!fs.existsSync(cwd)) throw userError('Dossier introuvable : {path}', { path: cwd });
  const { file, args } = shellOf();
  let proc;
  try {
    proc = pty.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd, env: shellEnv() });
  } catch (e) {
    throw userError('Le terminal ne démarre pas : {message}', { message: String(e?.message || e) });
  }
  Object.assign(t, { proc, cwd, gen: Math.random().toString(36).slice(2, 10), shell: file, cols, rows, tail: '', total: 0, out: '', exit: null, paused: false });
  proc.onData(data => {
    if (t.proc !== proc) return;
    t.total += data.length;
    t.tail += data;
    if (t.tail.length > MAX_TAIL * 1.5) {
      let cut = t.tail.length - MAX_TAIL;
      const c = t.tail.charCodeAt(cut);
      if (c >= 0xdc00 && c <= 0xdfff) cut++;   // not in the middle of a character
      t.tail = t.tail.slice(cut);
    }
    t.out += data;
    t.timer ||= setTimeout(() => flush(t), FLUSH_MS);
    watchCwd(t, proc);
  });
  proc.onExit(({ exitCode, signal }) => {
    if (t.proc !== proc) return;
    flush(t);
    clearInterval(t.drain); t.drain = null; clearTimeout(t.hard); t.hard = null;
    t.exit = { code: exitCode ?? null, signal: signal || null };
    if (terms.get(t.id) === t) for (const ws of t.subs) sendTo(ws, { type: 'term.exit', sessionId: t.id, gen: t.gen, ...t.exit });
  });
}

/** Stops the shell and what runs in it. The shell leads its own process group. */
function stop(t) {
  clearTimeout(t.timer); clearInterval(t.drain); t.timer = t.drain = null;
  if (!t.proc || t.exit) return;
  const pid = t.proc.pid, proc = t.proc;
  if (process.platform !== 'win32') try { process.kill(-pid, 'SIGHUP'); } catch { /* gone */ }
  try { proc.kill(); } catch { /* gone */ }
  // A program that ignores the hangup does not keep the pty alive.
  if (process.platform !== 'win32') {
    t.hard = setTimeout(() => { if (t.proc === proc && !t.exit) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } try { proc.kill('SIGKILL'); } catch { /* gone */ } } }, 1500);
    t.hard.unref?.();
  }
}

function state(t, since, gen) {
  // The page says what it already has: send only what it missed, when the tail still holds it.
  const missed = t.total - since;
  const partial = gen === t.gen && Number.isInteger(since) && missed >= 0 && missed <= t.tail.length;
  return {
    type: 'term.state', sessionId: t.id, status: t.exit ? 'exited' : 'running', gen: t.gen, shell: t.shell, cwd: t.cwd, cols: t.cols, rows: t.rows,
    reset: !partial, replay: partial ? t.tail.slice(t.tail.length - missed) : t.tail, total: t.total, ...(t.exit || {}),
  };
}

// The shell gets the server's environment, without the deck's own settings: a dev server started
// in the terminal must not take PORT or HOST from the deck.
const DECK_VARS = ['PORT', 'HOST', 'DATA_DIR', 'PUBLIC_DIR', 'DECK_RUNTIME', 'ALLOWED_HOSTS'];
/**
 * The folder of the Claude Code binary that comes with the Agent SDK, or null.
 * It goes at the end of the terminal's PATH: `claude` then works in the terminal (to log in, for example) on a machine
 * where Claude Code was never installed, and the user's own `claude` still wins.
 */
let bundledClaude;
function bundledClaudeDir() {
  if (bundledClaude !== undefined) return bundledClaude;
  bundledClaude = null;
  try {
    const scope = path.join(path.dirname(fileURLToPath(import.meta.url)), 'node_modules', '@anthropic-ai');
    const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
    for (const name of fs.readdirSync(scope)) {
      if (name.startsWith('claude-agent-sdk-') && fs.existsSync(path.join(scope, name, exe))) { bundledClaude = path.join(scope, name); break; }
    }
  } catch { /* no bundled binary */ }
  return bundledClaude;
}

function shellEnv() {
  const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  for (const k of DECK_VARS) delete env[k];
  const dir = bundledClaudeDir();
  const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') || 'PATH';
  if (dir && !String(env[key] || '').split(path.delimiter).includes(dir)) env[key] = [env[key], dir].filter(Boolean).join(path.delimiter);
  return env;
}

/**
 * Handles one `term.*` message of a socket. Messages for an unknown target, with a wrong size or too long are ignored.
 * `resolve(id)` gives { cwd } for a terminal id, or null. Throws a userError when the shell cannot start.
 */
export function termMessage(ws, msg, resolve) {
  const target = typeof msg.sessionId === 'string' ? resolve(msg.sessionId) : null;
  if (!target) return;
  const s = { id: msg.sessionId, cwd: target.cwd };
  if (!pty) { if (msg.type === 'term.open') sendTo(ws, { type: 'term.state', sessionId: s.id, status: 'unavailable' }); return; }
  let t = terms.get(s.id);

  if (msg.type === 'term.open') {
    const sized = validSize(msg.cols, msg.rows);
    const cols = sized ? msg.cols : 80, rows = sized ? msg.rows : 24;
    if (!t) { t = { id: s.id, subs: new Set() }; spawn(t, s.cwd, cols, rows); terms.set(s.id, t); }
    else if (t.exit && msg.restart) {
      spawn(t, s.cwd, cols, rows);
      for (const other of t.subs) if (other !== ws) sendTo(other, state(t));
    } else {
      flush(t);   // the others get what is pending now; the newcomer gets it in the replay
      if (sized && !t.exit && (cols !== t.cols || rows !== t.rows)) { try { t.proc.resize(cols, rows); t.cols = cols; t.rows = rows; } catch { /* gone */ } }
    }
    t.subs.add(ws);
    sendTo(ws, state(t, msg.since, msg.gen));
    return;
  }
  if (!t || !t.subs.has(ws)) return;
  if (msg.type === 'term.close') { t.subs.delete(ws); return; }
  // The user closed this tab: its shell stops, for every window that shows it.
  if (msg.type === 'term.kill') { for (const other of t.subs) if (other !== ws) sendTo(other, { type: 'term.gone', sessionId: t.id }); killTerminal(t.id); return; }
  if (t.exit) return;
  if (msg.type === 'term.input') {
    if (typeof msg.data !== 'string' || !msg.data || msg.data.length > MAX_INPUT) return;
    t.proc.write(msg.data);
  } else if (msg.type === 'term.resize') {
    if (!validSize(msg.cols, msg.rows) || (msg.cols === t.cols && msg.rows === t.rows)) return;
    try { t.proc.resize(msg.cols, msg.rows); t.cols = msg.cols; t.rows = msg.rows; } catch { /* gone */ }
  }
}

// ---------- Claude reads and uses the terminals of its session (tools of the deck, see server.mjs) ----------

/** Output as the user reads it: no colour or cursor codes, and a line redrawn with \r keeps its last state. */
function plain(text) {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')          // OSC (window title, hyperlinks)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')                       // CSI (colours, cursor moves)
    .replace(/\x1b[@-Z\\^_=>]|\x1b[()][0-9A-Za-z]/g, '')
    .replace(/[^\n]*\x08+/g, m => m.replace(/.\x08/g, ''))         // backspaces
    .split('\n').map(line => { const parts = line.replace(/\r+$/, '').split('\r'); return parts[parts.length - 1]; }).join('\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}
const lastLines = (text, lines) => text.replace(/\n+$/, '').split('\n').slice(-lines).join('\n');

/** The terminals of a session: tab 1 is the session id, tab N is "<id>~N". */
export function sessionTerminals(sessionId) {
  return [...terms.values()].filter(t => t.id === sessionId || t.id.startsWith(sessionId + '~'))
    .map(t => ({ tab: +(/~(\d+)$/.exec(t.id)?.[1] || 1), cwd: t.cwd, shell: path.basename(t.shell || ''), status: t.exit ? 'exited' : 'running' }))
    .sort((a, b) => a.tab - b.tab);
}

/** The last lines shown in a terminal, or null when it does not exist. */
export function terminalText(id, lines = 80) {
  const t = terms.get(id);
  return t ? lastLines(plain(t.tail), lines) : null;
}

/**
 * Types a command in a terminal and returns what it printed. The terminal is created when the session has none:
 * the interface joins it later and shows the same lines. Waits until the output is quiet, at most `waitMs`.
 */
export async function terminalRun(id, cwd, command, waitMs = 15000) {
  if (!pty) throw new Error('The terminal is not available on this machine.');
  let t = terms.get(id);
  const fresh = !t || !!t.exit;
  if (!t) { t = { id, subs: new Set() }; spawn(t, cwd, 120, 30); terms.set(id, t); }
  else if (t.exit) { spawn(t, cwd, t.cols || 120, t.rows || 30); for (const ws of t.subs) sendTo(ws, state(t)); }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  if (fresh) {   // the shell prints its prompt first: a command typed before it shows twice
    const born = Date.now();
    let seen = -1, quiet = Date.now();
    while (Date.now() - born < 5000 && !t.exit) {
      await sleep(100);
      if (t.total !== seen) { seen = t.total; quiet = Date.now(); }
      else if (t.total > 0 && Date.now() - quiet >= 500) break;
    }
  }
  const proc = t.proc, mark = t.total;
  proc.write(command.replace(/\r?\n/g, '\r') + '\r');
  const start = Date.now();
  let seen = t.total, quietSince = Date.now();
  while (t.proc === proc && !t.exit && Date.now() - start < waitMs) {
    await sleep(150);
    if (t.total !== seen) { seen = t.total; quietSince = Date.now(); }
    else if (Date.now() - quietSince >= 1200 && Date.now() - start >= 400) break;
  }
  const settled = t.proc !== proc || !!t.exit || Date.now() - start < waitMs;
  const added = Math.min(t.total - mark, t.tail.length);
  return { output: lastLines(plain(t.tail.slice(t.tail.length - added)), 400).slice(-12000), settled, exited: !!t.exit };
}

/** A socket closed: it no longer gets output. The shells keep running. */
export function termDetach(ws) {
  for (const t of terms.values()) t.subs.delete(ws);
}

/** Stops the terminals whose id passes the test (an organization is deleted). */
export function killTerminalsWhere(test) {
  for (const id of [...terms.keys()]) if (test(id)) killTerminal(id);
}

/** Stops the terminal of a session (the session is deleted). */
export function killTerminal(sessionId) {
  const t = terms.get(sessionId);
  if (!t) return;
  terms.delete(sessionId);
  stop(t);
  t.subs.clear();
}

/**
 * Stops every terminal (the server stops).
 * `grace` (ms): time left to each shell after SIGHUP to stop its own jobs. A job started with `&` or in the foreground
 * has its own process group: only the shell can reach it, so a SIGKILL sent too early leaves that job behind.
 * Without `grace` (the 'exit' event, where nothing can wait) the kill is immediate.
 */
export async function killAllTerminals(grace = 0) {
  const pids = process.platform === 'win32' ? [] : [...terms.values()].filter(t => t.proc?.pid && !t.exit).map(t => t.proc.pid);
  const signal = (pid, sig) => { try { process.kill(-pid, sig); return true; } catch { return false; } };
  for (const pid of pids) signal(pid, 'SIGHUP');
  const end = Date.now() + grace;
  while (grace > 0 && Date.now() < end && pids.some(pid => signal(pid, 0))) await new Promise(r => setTimeout(r, 25));
  for (const pid of pids) signal(pid, 'SIGKILL');
  for (const id of [...terms.keys()]) killTerminal(id);
}
