// Marcel Deck — one terminal per session, organization or space: the user's shell in a pty, in that folder.
// The pty lives on the server: a page reload or a second window joins the same shell and gets the tail of its output.
// Messages ride on the deck's WebSocket (`term.*`). Output goes only to the sockets that opened the terminal.
// The module also knows what runs in each shell (the jobs: a dev server, a watcher…), so the deck can show it and warn.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { userError, gitRepoOf, gitHeadOf } from './git.mjs';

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
  const file = [process.env.SHELL, '/bin/bash', '/bin/sh'].find(f => f && fs.existsSync(f));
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

function spawn(t, cwd, cols, rows, vars = t.vars) {
  if (!fs.existsSync(cwd)) throw userError('Dossier introuvable : {path}', { path: cwd });
  const { file, args } = shellOf();
  let proc;
  try {
    proc = pty.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd, env: { ...shellEnv(), ...vars } });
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
    arm(t);
  });
  proc.onExit(({ exitCode, signal }) => {
    if (t.proc !== proc) return;
    flush(t);
    clearInterval(t.drain); t.drain = null; clearTimeout(t.hard); t.hard = null;
    t.exit = { code: exitCode ?? null, signal: signal || null };
    t.track = null; t.jobs = []; emitProcs();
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
  const s = { id: msg.sessionId, cwd: target.cwd, vars: target.env || {} };
  if (!pty) { if (msg.type === 'term.open') sendTo(ws, { type: 'term.state', sessionId: s.id, status: 'unavailable' }); return; }
  let t = terms.get(s.id);

  if (msg.type === 'term.open') {
    const sized = validSize(msg.cols, msg.rows);
    const cols = sized ? msg.cols : 80, rows = sized ? msg.rows : 24;
    if (!t) { t = { id: s.id, subs: new Set(), vars: s.vars }; spawn(t, s.cwd, cols, rows); terms.set(s.id, t); }
    else if (t.exit && msg.restart) {
      spawn(t, s.cwd, cols, rows, t.vars = s.vars);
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
    if (msg.data.includes('\r')) arm(t, true);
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
    .map(t => ({ tab: +(/~(\d+)$/.exec(t.id)?.[1] || 1), cwd: t.cwd, shell: path.basename(t.shell || ''), status: t.exit ? 'exited' : 'running',
      // What runs in this shell now (a dev server, a watcher…): Claude must not change the files under it without the user's word.
      ...(t.jobs?.length ? { jobs: t.jobs.map(j => ({ command: j.cmd, folder: j.cwd, ...(j.fg === false ? { background: true } : {}), ...(j.suspended ? { suspended: true } : {}), ...(j.ports.length ? { ports: j.ports } : {}), running_for_seconds: Math.round((Date.now() - j.since) / 1000), ...(j.repo?.branch ? { branch_at_start: j.repo.branch } : {}) })) } : {}) }))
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
export async function terminalRun(id, cwd, command, waitMs = 15000, vars = {}) {
  if (!pty) throw new Error('The terminal is not available on this machine.');
  let t = terms.get(id);
  const fresh = !t || !!t.exit;
  if (!t) { t = { id, subs: new Set(), vars }; spawn(t, cwd, 120, 30); terms.set(id, t); }
  else if (t.exit) { spawn(t, cwd, t.cols || 120, t.rows || 30, t.vars = vars); for (const ws of t.subs) sendTo(ws, state(t)); }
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
  arm(t, true);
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
  t.armed = false; t.track = null; t.jobs = [];
  emitProcs();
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

// ---------- What runs in the terminals ----------

// One process snapshot serves every terminal, and only while a terminal is "armed": something was typed in it,
// it printed something, or its last sample had a job. An idle deck takes no snapshot at all.
// macOS and Linux: one `ps`. The foreground job is the process group the tty points to (`tpgid`); the background jobs
// are the other groups on the same tty, so a disowned or `nohup` process is still found. Never read from the output:
// a prompt redraw is output too. Not seen: what left the tty (`setsid`, `docker compose up -d`, pm2, services), and what
// runs on another machine (ssh) or under a tmux server.
// Windows has no process groups: one PowerShell CIM snapshot, at a slower pace; a job is a child of the shell with its tree.
const WIN = process.platform === 'win32';
const POLL_MS = WIN ? 5000 : 2000;
const MIN_AGE = 3000;            // a job counts after two samples or this age: `ls` and the prompt's own git calls do not
const PORT_AGES = [3000, 15000]; // listening ports are read at these ages, then every PORT_EVERY
const PORT_EVERY = 30000;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'tcsh', 'csh', 'nu', 'pwsh', 'powershell', 'cmd', 'login']);
// Programs the user talks to: a true job, but not "a server on a branch". Shown apart, and no warning unless they listen on a port.
const TALKERS = new Set(['ssh', 'mosh', 'telnet', 'sftp', 'ftp', 'vim', 'nvim', 'vi', 'view', 'nano', 'pico', 'emacs', 'hx', 'micro', 'less', 'more', 'most', 'man', 'top', 'htop', 'btop', 'tmux', 'screen', 'zellij', 'claude', 'psql', 'mysql', 'sqlite3', 'redis-cli', 'mongosh', 'gdb', 'lldb', 'fzf']);
const REPLS = /^(python[\d.]*|node|deno|bun|irb|ruby|php|lua|ghci|iex|julia|r|ipython[\d.]*|bc)$/;
// Helpers a prompt keeps in the background.
const HELPERS = /^(gitstatusd|ssh-agent|gpg-agent|direnv|starship|fsmonitor)/;
const WIN_HOSTS = new Set(['conhost', 'openconsole']);

let procsListener = null, pollTimer = null, polling = false, pollAgain = false, lastProcs = '[]';
// Windows: a snapshot is a PowerShell start. Once the jobs are the same for 3 samples, one tick in 6 takes one (every 30 s).
let winStable = 0, winTick = 0, winKey = '';

/** `fn(list)` is called with terminalJobs() each time the jobs of a terminal change. */
export function setProcsListener(fn) { procsListener = fn; }

/** The terminals that have a job, as the pages get them: [{ id, cwd, jobs: [{ pid, pgid, name, cmd, fg, suspended, interactive, since, cwd, ports, repo, moved? }] }]. */
export function terminalJobs() {
  return [...terms.values()].filter(t => !t.exit && t.jobs?.length).map(t => ({ id: t.id, cwd: t.cwd, jobs: t.jobs }));
}
export const hasJobs = () => { for (const t of terms.values()) if (!t.exit && t.jobs?.length) return true; return false; };
/** The folder the shell of a terminal is in, or null. */
export const terminalCwd = id => terms.get(id)?.cwd || null;

function emitProcs() {
  const list = terminalJobs(), key = JSON.stringify(list);
  if (key === lastProcs) return;
  lastProcs = key;
  try { procsListener?.(list); } catch (e) { console.warn(`procs listener: ${e?.message || e}`); }
}

function arm(t, typed = false) {
  if (typed || !t.armed) winStable = 0;   // a command was typed, or an idle terminal woke up: full pace again
  t.armed = true; t.quiet = 0;
  if (pollTimer || !pty) return;
  pollTimer = setInterval(() => poll(true), POLL_MS);
  pollTimer.unref?.();
}

const run = (file, args, opts = {}) => new Promise(res => execFile(file, args, { timeout: 4000, maxBuffer: 32 * 1024 * 1024, windowsHide: true, ...opts }, (err, out) => res({ ok: !err, out: String(out || '') })));

/** Every process of the machine: { byPid, rows: [{ pid, ppid, pgid, tpgid, tty, state, start, cmd }] }, or null when it cannot be read. */
async function snapshot() {
  if (WIN) return winSnapshot();
  // One `-o` per column: BSD ps takes everything after `=` as the header. LC_ALL=C: `lstart` is then "Mon Dec 14 15:00:00 2026".
  const cols = ['pid', 'ppid', 'pgid', 'tpgid', 'tty', 'state', 'lstart', 'command'].flatMap(c => ['-o', `${c}=`]);
  const r = await run('ps', ['-A', '-ww', ...cols], { env: { ...process.env, LC_ALL: 'C' } });
  if (!r.ok) return null;
  const rows = [], byPid = new Map();
  for (const line of r.out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
    if (!m) continue;
    const row = { pid: +m[1], ppid: +m[2], pgid: +m[3], tpgid: +m[4], tty: m[5], state: m[6], start: Date.parse(m[7]) || 0, cmd: m[8] };
    rows.push(row); byPid.set(row.pid, row);
  }
  return { rows, byPid };
}

// Windows: processes and listening ports in one PowerShell call (wmic is gone from Windows 11, tasklist has no parent pid).
// Written for Windows PowerShell 5.1 and PowerShell 7. Not run on the machine this was written on.
const WIN_SCRIPT = "$ErrorActionPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;"
  + "$p=@(Get-CimInstance Win32_Process|ForEach-Object{[pscustomobject]@{i=[int]$_.ProcessId;p=[int]$_.ParentProcessId;n=[string]$_.Name;c=[string]$_.CommandLine;s=$(if($_.CreationDate){[DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds()}else{0})}});"
  + "$l=@(Get-NetTCPConnection -State Listen|ForEach-Object{[pscustomobject]@{o=[int]$_.OwningProcess;t=[int]$_.LocalPort}});"
  + "[pscustomobject]@{p=$p;l=$l}|ConvertTo-Json -Compress -Depth 3";
async function winSnapshot() {
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', WIN_SCRIPT], { timeout: 15000 });
  let data = null;
  try { data = JSON.parse(r.out.slice(r.out.indexOf('{'))); } catch { /* no output, or cut */ }
  if (!data) return null;
  const rows = [], byPid = new Map(), ports = new Map();
  for (const x of [].concat(data.p || [])) {
    if (!x || !Number.isInteger(x.i)) continue;
    const row = { pid: x.i, ppid: x.p || 0, pgid: x.i, tpgid: 0, tty: '', state: 'R', start: +x.s || 0, cmd: String(x.c || x.n || ''), exe: String(x.n || '') };
    rows.push(row); byPid.set(row.pid, row);
  }
  for (const x of [].concat(data.l || [])) if (x && x.o && x.t) (ports.get(x.o) || ports.set(x.o, new Set()).get(x.o)).add(x.t);
  return { rows, byPid, ports };
}

/** The pids of a process tree. A child older than its parent is not one: the parent's pid was used again. */
function treeOf(snap, roots) {
  const kids = snap.kids ||= (() => { const m = new Map(); for (const r of snap.rows) (m.get(r.ppid) || m.set(r.ppid, []).get(r.ppid)).push(r); return m; })();
  const out = new Set(roots), todo = [...roots];
  while (todo.length) {
    const pid = todo.pop(), parent = snap.byPid.get(pid);
    for (const k of kids.get(pid) || []) if (!out.has(k.pid) && (!parent?.start || !k.start || k.start >= parent.start - 2000)) { out.add(k.pid); todo.push(k.pid); }
  }
  return [...out];
}

// "/usr/local/bin/node server.js" -> "node"; "-zsh" (a login shell) -> "zsh". Windows quotes a path that has a space:
// `"C:\Program Files\nodejs\node.exe" server.js` -> "node".
const PROG = /^\s*(?:"([^"]+)"|(\S+))/;
const progOf = cmd => { const m = PROG.exec(cmd); return (m ? m[1] ?? m[2] : '').replace(/^-/, '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase(); };
const bare = cmd => cmd.replace(PROG, '').trim().split(/\s+/).filter(Boolean).every(a => a.startsWith('-'));   // no script, no command: the program waits for the user
// A command line can hold a secret: it goes to the pages and to Claude cut and masked.
const mask = cmd => {
  const out = cmd.replace(/\s+/g, ' ').trim()
    .replace(/^"([^"]+)"/, (m, p) => p.replace(/^.*[\\/]/, '')).replace(/^\S*[\\/](?=\S)/, '')   // the program by its name, not its whole path
    .replace(/((?:token|secret|password|passwd|pwd|api[-_]?key|key|auth)[\w-]*\s*[=:]\s*)(?:(?:Bearer|Basic|Token|Digest)\s+)?(\S+)/gi, '$1***')   // `Authorization: Bearer x`: the value is after the scheme
    .replace(/(--?(?:token|secret|password|api[-_]?key|key|auth)[\w-]*\s+)(\S+)/gi, '$1***')
    .replace(/(:\/\/[^\s:/@]+:)[^\s@/]+@/g, '$1***@');
  // `mysql -psecret`: only for these programs, `-p` has another sense elsewhere (`mkdir -pv`, `ssh -p2222`).
  return (/^(mysql|mysqldump|mysqladmin|mariadb|mariadb-dump)(\.exe)?\s/i.test(out) ? out.replace(/(\s-p)\S+/g, '$1***') : out).slice(0, 200);
};

/** The process groups that run in a shell now, from a snapshot: [{ key, pid, pgid, start, cmd, fg, suspended, pids }]. */
function groupsOf(t, snap) {
  const sh = snap.byPid.get(t.proc.pid);
  if (!sh) return [];
  if (WIN) {
    // No groups: each child of the shell, with its tree, is a job. Foreground and background cannot be told apart.
    return snap.rows.filter(r => r.ppid === sh.pid && r.pid !== sh.pid && (!sh.start || !r.start || r.start >= sh.start - 2000) && !WIN_HOSTS.has(progOf(r.exe || r.cmd)))
      .map(r => ({ key: `${r.pid}:${r.start}`, pid: r.pid, pgid: r.pid, start: r.start, cmd: r.cmd, exe: r.exe, fg: null, suspended: false, pids: treeOf(snap, [r.pid]) }));
  }
  if (!sh.tty || sh.tty.startsWith('?')) return [];
  const groups = new Map();
  for (const r of snap.rows) {
    if (r.tty !== sh.tty || r.pgid === sh.pgid || r.pgid <= 1 || r.state.startsWith('Z')) continue;
    (groups.get(r.pgid) || groups.set(r.pgid, []).get(r.pgid)).push(r);
  }
  const out = [];
  for (const [pgid, rows] of groups) {
    rows.sort((a, b) => a.start - b.start || a.pid - b.pid);
    const leader = rows.find(r => r.pid === pgid) || rows[0];
    const fg = pgid === sh.tpgid;
    // `( … ) &`: the leader is a copy of the shell. Name the job after what it runs.
    const shown = SHELLS.has(progOf(leader.cmd)) && bare(leader.cmd) ? rows.find(r => !(SHELLS.has(progOf(r.cmd)) && bare(r.cmd))) || leader : leader;
    // A copy of the shell alone in the background is a prompt worker, or a shell inside the shell that waits behind its own job.
    if (!fg && (shown === leader && SHELLS.has(progOf(leader.cmd)) && bare(leader.cmd) || HELPERS.test(progOf(shown.cmd)) || /fsmonitor--daemon/.test(shown.cmd))) continue;
    out.push({ key: `${pgid}:${leader.start}`, pid: leader.pid, pgid, start: leader.start, cmd: shown.cmd, fg, suspended: rows.every(r => r.state.startsWith('T')), pids: treeOf(snap, rows.map(r => r.pid)) });
  }
  return out;
}

/** The folder of each pid, read once per job: Map pid -> path. Windows has no cheap way. */
async function cwdsOf(pids) {
  const out = new Map();
  if (!pids.length || WIN) return out;
  if (process.platform === 'linux') {
    await Promise.all(pids.map(pid => fs.promises.readlink(`/proc/${pid}/cwd`).then(d => out.set(pid, d), () => {})));
  } else if (process.platform === 'darwin') {
    const r = await run('lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', pids.join(',')]);
    let pid = 0;
    for (const l of r.out.split('\n')) { if (l[0] === 'p') pid = +l.slice(1); else if (l[0] === 'n' && pid) out.set(pid, l.slice(1)); }
  }
  return out;
}

/** The TCP ports each pid listens on: Map pid -> Set of ports. */
async function portsOf(pids, snap) {
  const out = new Map(), add = (pid, port) => { if (port > 0 && port < 65536) (out.get(pid) || out.set(pid, new Set()).get(pid)).add(port); };
  if (!pids.length) return out;
  if (WIN) { for (const pid of pids) for (const port of snap.ports?.get(pid) || []) add(pid, port); return out; }
  if (process.platform === 'darwin') {
    const r = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', pids.join(','), '-Fpn']);
    let pid = 0;
    for (const l of r.out.split('\n')) { if (l[0] === 'p') pid = +l.slice(1); else if (l[0] === 'n' && pid) add(pid, +l.slice(l.lastIndexOf(':') + 1)); }
  } else {
    const want = new Set(pids), r = await run('ss', ['-ltnpH']);
    for (const l of r.out.split('\n')) {
      const local = l.trim().split(/\s+/)[3] || '', port = +local.slice(local.lastIndexOf(':') + 1);
      for (const m of l.matchAll(/pid=(\d+)/g)) if (want.has(+m[1])) add(+m[1], port);
    }
  }
  return out;
}

async function poll(tick = false) {
  // Windows: a timer tick that finds a snapshot still running does not ask for another one right after it.
  if (polling) { if (!(WIN && tick)) pollAgain = true; return; }
  if (WIN && tick && winStable >= 3 && ++winTick % 6) return;
  polling = true;
  try {
    const live = [...terms.values()].filter(t => t.armed && t.proc && !t.exit);
    if (!live.length) { clearInterval(pollTimer); pollTimer = null; return; }
    const snap = await snapshot();
    if (!snap) return;
    const now = Date.now(), fresh = [], listen = [];
    for (const t of live) {
      if (t.exit || terms.get(t.id) !== t) continue;
      const before = t.track || new Map(), track = new Map();
      for (const g of groupsOf(t, snap)) {
        const j = before.get(g.key) || { key: g.key, pid: g.pid, pgid: g.pgid, since: g.start || now, samples: 0, checks: 0 };
        j.samples++;
        const prog = progOf(g.exe || g.cmd);   // Windows gives the name of the program apart
        Object.assign(j, { name: prog, cmd: mask(g.cmd), fg: g.fg, suspended: g.suspended, pids: g.pids,
          interactive: TALKERS.has(prog) || (REPLS.test(prog) || SHELLS.has(prog)) && bare(g.cmd) });
        j.on = j.samples >= 2 || now - j.since >= MIN_AGE;
        if (j.on && j.cwd === undefined) { j.cwd = null; fresh.push([t, j]); }
        const age = now - j.since;
        if (j.on && (j.checks < PORT_AGES.length ? age >= PORT_AGES[j.checks] : now - j.portsAt >= PORT_EVERY)) listen.push(j);
        track.set(g.key, j);
      }
      t.track = track;
      // A busy terminal stays armed, so a silent end is seen. An idle one is left alone after two samples without input or output.
      if (track.size) t.quiet = 0; else if (++t.quiet >= 2) t.armed = false;
    }
    // The folder and the working tree of each new job, read once.
    if (fresh.length) {
      const dirs = await cwdsOf(fresh.map(([, j]) => j.pid)), repos = new Map();
      for (const [t, j] of fresh) {
        j.cwd = dirs.get(j.pid) || t.cwd;
        if (!repos.has(j.cwd)) repos.set(j.cwd, await gitRepoOf(j.cwd).catch(() => null));
        j.repo = repos.get(j.cwd);
      }
    }
    if (WIN) { const k = live.map(t => `${t.id}=${[...(t.track?.keys() || [])].join()}`).join('|'); winStable = k === winKey ? winStable + 1 : 0; winKey = k; }
    if (listen.length) {
      const found = await portsOf([...new Set(listen.flatMap(j => j.pids))], snap);
      for (const j of listen) { j.checks++; j.portsAt = now; j.ports = [...new Set(j.pids.flatMap(pid => [...(found.get(pid) || [])]))].sort((a, b) => a - b); }
    }
    // Did the branch of a working tree move under a job? One small file read per git folder, no process.
    const heads = new Map();
    for (const t of live) for (const j of t.track?.values() || []) {
      if (!j.on || !j.repo?.gitDir) continue;
      if (!heads.has(j.repo.gitDir)) heads.set(j.repo.gitDir, await gitHeadOf(j.repo.gitDir).catch(() => null));
      const at = heads.get(j.repo.gitDir);
      if (!at || at.busy || !at.branch && !at.head) continue;   // a rebase or a bisect moves HEAD on its way: wait for its end
      const was = j.repo.branch || j.repo.head, is = at.branch || at.head;
      if (was === is) delete j.moved; else j.moved = { from: was, to: is, detached: !at.branch };
    }
    for (const t of live) {
      if (t.exit || terms.get(t.id) !== t) continue;
      t.jobs = [...t.track.values()].filter(j => j.on).sort((a, b) => a.since - b.since).map(j => ({
        pid: j.pid, pgid: j.pgid, name: j.name, cmd: j.cmd, fg: j.fg, suspended: j.suspended, interactive: j.interactive, since: j.since, cwd: j.cwd || t.cwd, ports: j.ports || [],
        repo: j.repo ? { tree: j.repo.tree, common: j.repo.common, branch: j.repo.branch, head: j.repo.head } : null, ...(j.moved ? { moved: j.moved } : {}),
      }));
    }
    emitProcs();
  } catch (e) {
    console.warn(`Process detection: ${String(e?.message || e).split('\n')[0]}`);
  } finally {
    polling = false;
    if (pollAgain) { pollAgain = false; setTimeout(poll, 50).unref?.(); }
  }
}

/**
 * Stops one job of a terminal; the shell stays. `pgid` is the job's id in terminalJobs(); `since` (optional) is its start, so an old
 * list cannot name a newer job that took the same id.
 * Foreground job: Ctrl-C first, as the user would. Then SIGTERM to the group, then SIGKILL. Windows: taskkill on the tree.
 * Resolves { ok }: true when the job is gone (also when it was already gone).
 */
export async function stopJob(id, pgid, since) {
  const t = terms.get(id);
  if (!t || t.exit || !t.proc || !Number.isInteger(pgid) || pgid <= 1) return { ok: false };
  // Only a job seen in this terminal, and seen again now: a pid can be used again by another program.
  const known = [...(t.track?.values() || [])].find(j => j.pgid === pgid && (since == null || j.since === since));
  if (!known) return { ok: true };
  const snap = await snapshot();
  const g = snap && groupsOf(t, snap).find(x => x.key === known.key);
  if (!g) { arm(t, true); poll(); return { ok: true }; }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  if (WIN) {
    let r = await run('taskkill', ['/PID', String(g.pid), '/T'], { timeout: 8000 });
    await sleep(1500);
    const again = await snapshot();
    if (!again || groupsOf(t, again).some(x => x.key === known.key)) r = await run('taskkill', ['/PID', String(g.pid), '/T', '/F'], { timeout: 8000 });
    arm(t, true); setTimeout(poll, 300).unref?.();
    return { ok: r.ok };
  }
  if (pgid === snap.byPid.get(t.proc.pid)?.pgid || pgid === snap.byPid.get(process.pid)?.pgid) return { ok: false };
  const alive = () => { try { process.kill(-pgid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
  const signal = sig => { try { process.kill(-pgid, sig); } catch { /* gone */ } };
  const gone = async ms => { for (const end = Date.now() + ms; Date.now() < end && alive();) await sleep(80); return !alive(); };
  let done = false;
  if (g.fg && !g.suspended) { try { t.proc.write('\x03'); } catch { /* gone */ } done = await gone(2000); }
  if (!done) { signal('SIGTERM'); if (g.suspended) signal('SIGCONT'); done = await gone(3000); }
  if (!done) { signal('SIGKILL'); done = await gone(1000); }
  arm(t, true); setTimeout(poll, 150).unref?.();
  return { ok: done };
}
