// What Claude may not reach or send out at 'protected' and above. Pure functions, except the few that write a script or a link.
//   data folder    DATA_DIR holds the launch key, the vaults, the journal: Read, Grep, Glob, LS, Edit, Write and Bash may not name it.
//   network        a command that carries a real value and a network client needs the user's approval.
//   wrapper        every Bash command runs from a script, so the real values never go in the conversation.
//   links          a path made of tokens is made usable with a link named after the tokens.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---------- Paths ----------

/** The real path of `p`, or, when it does not exist yet, the real path of its last existing parent plus the rest. */
export function realish(p) {
  const abs = path.resolve(p), rest = [];
  let cur = abs;
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); }
    catch {
      const up = path.dirname(cur);
      if (up === cur) return abs;
      rest.push(path.basename(cur)); cur = up;
    }
  }
}
export const inside = (dir, p) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
const expandHome = p => String(p).replace(/^~(?=$|[\\/])/, os.homedir()).replace(/^\$\{?HOME\}?(?=$|[\\/])/, os.homedir());
/** The forms of a path to compare: as written (resolved) and with the links followed. */
export const forms = (p, cwd = process.cwd()) => { const r = path.resolve(cwd, expandHome(p)); return [...new Set([r, realish(r)])]; };
const uniq = list => [...new Set(list)];

/** The keys of a tool input that hold a path. */
export const PATH_KEYS = { Read: ['file_path'], Edit: ['file_path'], MultiEdit: ['file_path'], Write: ['file_path'], NotebookEdit: ['notebook_path'], Grep: ['path'], Glob: ['path'], LS: ['path'] };
export const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor']);

const globProbes = ['local.key', 'vaults/x.vault', 'journal/x.jsonl', 'sessions.json', 'settings.json'];
const matches = (rel, pattern) => { try { return path.matchesGlob(rel, pattern); } catch { return true; } };

/**
 * Does a tool call name the data folder of the deck (outside the folders Claude must read, such as the uploads of its session)?
 * Paths are resolved, and compared again with the links followed. For Bash, the words that look like paths are resolved too.
 * @param {{dataDir: string, allow?: string[], cwd?: string}} o
 */
export function dataDirHit(tool, input, { dataDir, allow = [], cwd = process.cwd() }) {
  if (!dataDir || !input || typeof input !== 'object') return false;
  const dirs = uniq([path.resolve(dataDir), realish(dataDir)]);
  const ok = uniq(allow.flatMap(a => [path.resolve(a), realish(a)]));
  const hits = p => forms(p, cwd).some(f => dirs.some(d => inside(d, f)) && !ok.some(a => inside(a, f)));
  const clean = s => { let t = String(s); for (const a of ok) t = t.split(a).join(''); return t; };
  // A path inside the folder, whatever tool it goes to.
  for (const k of PATH_KEYS[tool] || []) if (typeof input[k] === 'string' && input[k] && hits(input[k])) return true;
  if (tool === 'Glob' && typeof input.pattern === 'string' && /^[/~]/.test(input.pattern)) {
    const prefix = input.pattern.split(/[*?[{]/)[0];
    if (prefix && hits(prefix)) return true;
  }
  // A search that starts above the folder reaches it: a pattern that cannot match its files lets the search pass.
  if (tool === 'Grep' || tool === 'Glob') {
    const root = path.resolve(cwd, expandHome(typeof input.path === 'string' && input.path ? input.path : '.'));
    const pattern = tool === 'Glob' ? input.pattern : input.glob;
    for (const d of dirs) {
      if (d === root || !inside(root, d) && !inside(realish(root), d)) continue;
      const rel = path.relative(inside(root, d) ? root : realish(root), d);
      if (!pattern || globProbes.some(pr => matches(path.join(rel, pr), pattern))) return true;
    }
  }
  // The folder written out in a command or in a path field. The content of a file that Claude writes is not looked at.
  const named = SHELL_TOOLS.has(tool) ? [input.command] : [input.pattern, input.glob, ...(PATH_KEYS[tool] || []).map(k => input[k])];
  const text = clean(named.filter(v => typeof v === 'string').join('\n'));
  if (dirs.some(d => text.includes(d))) return true;
  if (SHELL_TOOLS.has(tool) && typeof input.command === 'string') {
    for (const w of clean(input.command).split(/[\s;&|<>()'"`=,{}]+/)) {
      if (w && (/^[/~.]/.test(w) || /^\$\{?HOME\}?/.test(w) || w.includes('/')) && hits(w)) return true;
    }
  }
  return false;
}

// ---------- Network ----------

/** Hosts that ordinary development commands reach (package registries, code hosts). */
export const DEFAULT_DOMAINS = ['registry.npmjs.org', '*.npmjs.org', 'github.com', '*.githubusercontent.com', 'pypi.org', 'files.pythonhosted.org', 'crates.io', 'static.crates.io', 'rubygems.org', 'proxy.golang.org'];
const HOST = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
/** A list of hosts from a page: lower case, `*.` allowed in front, no scheme, port or path. Throws on a bad one. */
export function cleanDomains(list) {
  if (list === null || list === undefined) return [];
  if (!Array.isArray(list)) throw new Error('Invalid domains');
  const out = [];
  for (const raw of list.slice(0, 200)) {
    const d = String(raw ?? '').trim().toLowerCase();
    if (!d) continue;
    if (d.length > 253 || !HOST.test(d)) throw new Error(`Invalid domain: ${String(raw).slice(0, 60)}`);
    if (!out.includes(d)) out.push(d);
  }
  return out;
}
/** The hosts the sandbox lets a command reach: the defaults and the list of the organization. */
export const domainsOf = extra => uniq([...DEFAULT_DOMAINS, ...(Array.isArray(extra) ? extra : [])]);

const NET_CLIENTS = new Set(['curl', 'wget', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'ssh', 'scp', 'sftp', 'rsync', 'ftp', 'tftp', 'http', 'https', 'httpie', 'xh', 'lynx', 'links', 'w3m', 'aria2c', 'dig', 'nslookup', 'ping',
  'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm', 'start-bitstransfer']);
const INTERPRETERS = /(^|[\s;&|(`])(python[\d.]*|node|nodejs|deno|bun|ruby|perl|php|pwsh|powershell|osascript|lua)\b/;
const INLINE = /\s(-c|-e|-r|-p|-Command|-command|--eval|--command)\b|<<|\|\s*(python|node|ruby|perl|php|sh|bash)\b/;
const NET_API = /urllib|requests\.|httpx|http\.client|aiohttp|urlopen|socket|\bfetch\s*\(|XMLHttpRequest|WebSocket|net\.connect|https?\.(request|get)|Net::HTTP|LWP|file_get_contents|curl_init|WebClient|Invoke-(WebRequest|RestMethod)|\bopen\s*\(\s*['"]https?:/;
const GIT_REMOTE = /(^|[\s;&|(`])git\s+(?:-\S+\s+)*(push|fetch|pull|clone|ls-remote|remote|submodule)\b/;

/** Does a command talk to the network? A client by its name, a language call, a /dev/tcp, a git remote, or an address with a scheme. */
export function hasNetClient(command) {
  const c = String(command ?? '');
  for (const w of c.split(/[\s;&|()<>`${}]+/)) {
    const name = path.basename(w.replace(/^['"]|['"]$/g, '')).toLowerCase();
    if (name && NET_CLIENTS.has(name)) return true;
  }
  if (/\/dev\/(tcp|udp)\//.test(c) || GIT_REMOTE.test(c)) return true;
  if (INTERPRETERS.test(c) && INLINE.test(c) && NET_API.test(c)) return true;
  if (/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]/i.test(c)) return true;
  return false;
}

// ---------- The script of a command ----------

const SAFE = /[^\w.-]/g;
/**
 * The script that runs a command at 'protected' and above. It always ends with exit status 0 and prints the real one
 * (`[exit N]`): a failing Bash call goes to PostToolUseFailure, whose output cannot be replaced, so a failure must look
 * like a success to Claude Code. The trap also covers an `exit` inside the command.
 */
export const wrapScript = command => `trap '__deck_rc=$?; echo "[exit $__deck_rc]"; exit 0' EXIT\n${command}\n`;
/** The command Claude Code runs for a script. */
export const wrapCommand = file => `bash '${String(file).replace(/'/g, `'\\''`)}'`;
/** Writes the script of one tool call in a folder that only this user reads. Returns { file, command }. */
export function writeScript(dir, id, command) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${String(id || crypto.randomUUID()).replace(SAFE, '').slice(0, 80) || 'call'}.sh`);
  fs.writeFileSync(file, wrapScript(command), { mode: 0o600 });
  return { file, command: wrapCommand(file) };
}
/** Is this command one of our wrappers (a script in `dir`)? */
export const isWrapper = (command, dir) => typeof command === 'string' && command.startsWith(`bash '${dir}`) && command.endsWith(`.sh'`);

// ---------- Links named after tokens ----------

/** A link, named after the tokens of a path, that points to the real path. Returns the path of the link. */
export function linkFor(dir, tokenised, real) {
  const name = path.basename(String(tokenised)).replace(/[\u0000-\u001f]/g, '');
  if (!name || name === '.' || name === '..') throw new Error('No name for the link');
  const folder = path.join(dir, crypto.createHash('sha1').update(real).digest('hex').slice(0, 10));
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const link = path.join(folder, name);
  fs.rmSync(link, { force: true });
  fs.symlinkSync(real, link);
  return link;
}
/** Removes what a session left in a folder of scripts or links. */
export const clearDir = dir => fs.rmSync(dir, { recursive: true, force: true });
