// Marcel Deck — which shell commands change the files of a working tree (git checkout, reset --hard, stash…).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// Used before Claude runs a command while processes run in the same working tree (see guardTool in server.mjs).
// A net, not a proof: an alias or a script that calls git passes. The "branch moved" detector of terminal.mjs is the backstop.

// Marks of a subshell in the output of segments(): `( … )`, `$( … )`. Compared by identity.
const OPEN = ['('], CLOSE = [')'];

/**
 * Splits a command line into segments of words. Quotes and backslashes are honoured; `;`, `&&`, `||`, `|`, `&`, newlines, braces
 * and backticks end a segment. Parentheses end one too and give an OPEN or CLOSE mark. Redirections (`> file`, `2>&1`, `<<< x`)
 * are dropped, with the text of a here-document. A `$(…)` or a backtick command inside double quotes is given after its segment, as an `eval` of its text.
 */
function segments(line, win = false) {
  const out = [];
  let words = [], word = '', has = false, quote = '', skip = false, subs = [], docs = [];
  // `skip`: the word after a redirection operator is its target, not an argument.
  const endWord = () => { if (has) { if (!skip) words.push(word); skip = false; } word = ''; has = false; };
  const endSeg = () => {
    endWord(); skip = false;
    if (words.length) out.push(words);
    words = [];
    for (const body of subs) out.push(OPEN, ['eval', body], CLOSE);
    subs = [];
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && i + 1 < line.length) word += line[++i];
      else if (quote === '"' && (c === '`' || c === '$' && line[i + 1] === '(')) {
        // The text of the substitution, to its closing mark.
        const tick = c === '`', from = i + (tick ? 1 : 2);
        let j = from, n = 1;
        for (; j < line.length; j++) {
          if (line[j] === '\\') j++;
          else if (tick ? line[j] === '`' : line[j] === ')' && !--n) break;
          else if (!tick && line[j] === '(') n++;
        }
        subs.push(line.slice(from, j)); word += line.slice(i, j + 1); i = j;
      } else word += c;
    } else if (c === "'" || c === '"') { quote = c; has = true; }
    else if (c === '\\' && !win && i + 1 < line.length) { if (line[i + 1] === '\n') i++; else { word += line[++i]; has = true; } }
    else if (c === ' ' || c === '\t') endWord();
    else if (c === '<' || c === '>' || c === '&' && line[i + 1] === '>') {
      if (/^\d+$/.test(word)) { word = ''; has = false; } else endWord();   // `2>`: the number is not a word
      const at = i;
      while (i + 1 < line.length && '<>&|'.includes(line[i + 1])) i++;       // `>>`, `>&`, `<<<`, `&>`, `>|`
      if (line.slice(at, i + 1) === '<<') {
        // A here-document: remember its end word, its text starts at the next line.
        const m = /^-?[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([\w.-]+))/.exec(line.slice(i + 1));
        if (m) docs.push(m[1] ?? m[2] ?? m[3]);
      }
      skip = line[i + 1] !== '(';                                            // not `<(…)`
    }
    else if (c === '(' || c === ')') { endSeg(); out.push(c === '(' ? OPEN : CLOSE); }
    else if (c === '\n' && docs.length) {
      // The text of a here-document is not a command, unless a shell reads it (`bash <<EOF`): go to the line after its end word.
      endWord();
      const fed = words.some(a => SHELLS.has(base(a)) && !WIN_SHELLS.has(base(a))), body = [];
      endSeg();
      for (const end of docs.splice(0)) {
        for (;;) {
          const nl = line.indexOf('\n', i + 1), text = line.slice(i + 1, nl < 0 ? line.length : nl);
          i = nl < 0 ? line.length : nl;
          if (text.replace(/^\t+/, '') === end) break;
          body.push(text);
          if (nl < 0) break;
        }
      }
      if (fed && body.length) out.push(OPEN, ['eval', body.join('\n')], CLOSE);
    }
    else if (c === '\n' || c === ';' || c === '|' || c === '&' || c === '{' || c === '}' || c === '`') endSeg();
    else if (c === '$' && line[i + 1] === '(') { endSeg(); out.push(OPEN); i++; }
    else { word += c; has = true; }
  }
  endSeg();
  return out;
}

const PREFIX = new Set(['sudo', 'command', 'exec', 'time', 'nohup', 'env', 'builtin', 'noglob', 'then', 'do', 'else', 'if', 'while', '!']);
// Programs that run the command given in their arguments, after options and values of their own (`timeout 30 git pull`).
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'timeout', 'gtimeout', 'nice', 'ionice', 'xargs', 'caffeinate', 'stdbuf', 'setsid', 'nohup', 'time', 'watch', 'flock', 'find', 'parallel']);
// Programs that only print or search their arguments: `echo git pull` runs nothing.
const QUIET = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'man', 'which', 'type', 'whereis', 'alias']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd']);
const WIN_SHELLS = new Set(['pwsh', 'powershell', 'cmd']);
const base = w => w.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
// Global options of git that take a value in the next word.
const GIT_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env', '--attr-source', '--list-cmds']);
const positional = args => { const i = args.indexOf('--'); return (i < 0 ? args : args.slice(0, i)).filter(a => !a.startsWith('-')).concat(i < 0 ? [] : args.slice(i + 1)); };
const has = (args, ...flags) => args.some(a => flags.includes(a) || flags.some(f => f.startsWith('--') && a.startsWith(f + '=')));
const short = (args, letter) => args.some(a => /^-[A-Za-z]+$/.test(a) && a.includes(letter));

/** Does `git <verb> <args>` change the files of the working tree? Returns the short name of the action, or ''. */
function gitVerb(verb, args) {
  const pos = positional(args);
  switch (verb) {
    case 'checkout':
      if (has(args, '--orphan')) return '';
      if (has(args, '-b', '-B')) return pos.length > 1 ? 'git checkout' : '';   // a new branch at HEAD: no file changes
      return args.length ? 'git checkout' : '';
    case 'switch':
      if (has(args, '--orphan')) return '';
      if (has(args, '-c', '-C', '--create', '--force-create')) return pos.length > 1 ? 'git switch' : '';
      return args.length ? 'git switch' : '';
    case 'restore': return has(args, '--staged') || short(args, 'S') ? (has(args, '--worktree') || short(args, 'W') ? 'git restore' : '') : 'git restore';
    case 'reset': return has(args, '--hard', '--merge', '--keep') ? 'git reset' : '';
    case 'rebase': case 'merge': case 'pull': case 'cherry-pick': case 'revert': case 'am': case 'checkout-index': return `git ${verb}`;
    case 'apply': return has(args, '--check', '--stat', '--numstat', '--summary', '--cached') ? '' : 'git apply';
    case 'stash': {
      const sub = args.find(a => !a.startsWith('-'));
      if (!args.length || args[0].startsWith('-') || ['push', 'save', 'pop', 'apply', 'branch'].includes(sub)) return `git stash${['pop', 'apply'].includes(sub) ? ' ' + sub : ''}`;
      return '';
    }
    case 'clean': return has(args, '-n', '--dry-run') || short(args, 'n') ? '' : 'git clean';
    case 'bisect': return ['start', 'good', 'bad', 'new', 'old', 'reset', 'skip', 'run', 'replay'].includes(pos[0]) ? 'git bisect' : '';
    case 'worktree': return ['remove', 'move'].includes(pos[0]) ? `git worktree ${pos[0]}` : '';   // prune changes no working file
    case 'submodule': return pos[0] === 'update' ? 'git submodule update' : '';
    case 'sparse-checkout': return ['set', 'add', 'reapply', 'disable', 'init'].includes(pos[0]) ? 'git sparse-checkout' : '';
    case 'read-tree': return has(args, '-u', '--reset') || short(args, 'u') ? 'git read-tree' : '';
    case 'lfs': return ['pull', 'checkout'].includes(pos[0]) ? `git lfs ${pos[0]}` : '';
    default: return '';
  }
}

const absolute = p => /^([\\/~]|[A-Za-z]:)/.test(p);
// `b` as seen from folder `a`; both are relative to the caller's folder, which is '.' (or '').
const under = (a, b) => !a || a === '.' || absolute(b) ? b : b === '.' ? a : `${a.replace(/[\\/]+$/, '')}/${b}`;

/**
 * Looks for a command that changes the files of a working tree.
 * Returns null, or { what, dirs, worktree }: `what` is the short name of the first hit ("git checkout"),
 * `dirs` the folders the hits run in, relative to the caller's folder ('.' is that folder; `git -C x` and `cd x && …` are followed),
 * `worktree` the path given to `git worktree remove|move`, when there is one: then only that tree counts for this hit.
 */
export function riskyCommand(line, depth = 0, win = false) {
  if (typeof line !== 'string' || !line.trim() || depth > 3) return null;
  let cd = '', hit = null;
  const stack = [];   // the folder before each open subshell: its `cd` ends with it
  // `dir`: where the hit runs, as the command names it ('' is the current folder); null: no file changes there.
  const add = (what, dir, worktree) => {
    hit ||= { what, dirs: [], worktree: '' };
    if (dir != null) {
      // A folder that only the shell can work out (`cd "$(git rev-parse --show-toplevel)"`): the caller's folder is checked in its place.
      const j = under(cd, dir || '.'), d = /[$`]/.test(j) ? '.' : j;
      if (!hit.dirs.includes(d)) hit.dirs.push(d);
    }
    if (worktree && !hit.worktree) hit.worktree = worktree;
  };
  for (const seg of segments(line, win)) {
    if (seg === OPEN) { stack.push(cd); continue; }
    if (seg === CLOSE) { if (stack.length) cd = stack.pop(); continue; }
    let w = seg.slice(), wrapped = false, feeds = false;
    // Leading `VAR=value` words and wrappers (`sudo`, `env`, `time`…), with their own options.
    for (;;) {
      if (!w.length) break;
      if (/^[A-Za-z_]\w*=/.test(w[0])) { w.shift(); continue; }
      if (PREFIX.has(w[0]) || WRAPPERS.has(base(w[0]))) { wrapped ||= WRAPPERS.has(base(w[0])); feeds ||= ['xargs', 'find', 'parallel'].includes(base(w[0])); w.shift(); while (w.length && w[0].startsWith('-')) w.shift(); continue; }
      break;
    }
    if (!w.length) continue;
    const known = a => ['git', 'gh', 'cd', 'pushd'].includes(a) || a === 'eval' || SHELLS.has(a);
    if (!known(base(w[0])) && !QUIET.has(base(w[0]))) {
      // A value of a wrapper (`timeout 30 git pull`, `sudo -u bob git …`), or a program that is not known: a later `git` word
      // counts as a command. Better one question too many than a checkout under a running server.
      const k = w.findIndex(a => ['git', 'gh'].includes(base(a)) || wrapped && (a === 'eval' || SHELLS.has(base(a))));
      if (k > 0) w = w.slice(k);
    }
    const cmd = base(w[0]);
    if (cmd === 'cd' || cmd === 'pushd') { const to = w.slice(1).find(a => !a.startsWith('-')); if (to) cd = under(cd, to); continue; }
    if (SHELLS.has(cmd) || cmd === 'eval') {
      // `bash -c "git checkout x"`, `eval "…"`, `powershell -Command "…"`, `cmd /c …`: look inside.
      const i = cmd === 'eval' ? 0 : w.findIndex((a, k) => k > 0 && (cmd === 'cmd' ? /^\/[ck]$/i.test(a) : WIN_SHELLS.has(cmd) ? /^-(c|command)$/i.test(a) : /^-[a-z]*c[a-z]*$/.test(a)));
      // `eval`, `cmd /c` and `powershell -Command` take the rest of the line.
      const inner = i >= 0 ? riskyCommand(cmd === 'eval' || WIN_SHELLS.has(cmd) ? w.slice(i + 1).join(' ') : w[i + 1], depth + 1) : null;
      if (inner) { for (const d of inner.dirs) add(inner.what, d); if (inner.worktree) add(inner.what, null, under(cd, inner.worktree)); }
      continue;
    }
    if (cmd === 'gh') {
      let k = 1;
      while (k < w.length && w[k].startsWith('-')) k += w[k] === '-R' || w[k] === '--repo' ? 2 : 1;   // `gh -R owner/repo pr checkout 12`
      if (w[k] === 'pr' && w[k + 1] === 'checkout') add('gh pr checkout', '');
      continue;
    }
    if (cmd !== 'git') continue;
    let i = 1, dir = '';
    for (; i < w.length && w[i].startsWith('-'); i++) {
      if (w[i] === '-C') dir = w[i + 1] || '';
      else if (w[i] === '--work-tree') dir = w[i + 1] || dir;
      else if (w[i].startsWith('--work-tree=')) dir = w[i].slice(12);
      if (GIT_VALUE.has(w[i])) i++;
    }
    // `… | xargs git checkout`: xargs adds the arguments.
    const verb = w[i], args = feeds ? [...w.slice(i + 1), 'x'] : w.slice(i + 1);
    const what = verb ? gitVerb(verb, args) : '';
    if (!what) continue;
    if (verb === 'worktree') {
      // `git worktree remove|move <path>`: no file of the current tree changes, only the tree at <path> counts.
      const wt = positional(args)[1];
      if (wt) add(what, null, under(under(cd, dir || '.'), wt));
      continue;
    }
    add(what, dir);   // `cd x && git -C y …`: y is relative to x, add() joins them
  }
  return hit;
}

const home = p => String(p).replace(/^~(?=$|[\\/])/, os.homedir());

/**
 * The running processes that a tool call of Claude would hit, or null when it hits none.
 * `input` is the PreToolUse hook input (Bash, PowerShell, Monitor or mcp__deck__terminal_run). `ctx`: { sessionId, sessionCwd,
 * terminalCwd(id) -> folder of a shell or null, procRisks(folder, { skip }) -> { same, other } } (see server.mjs).
 * Returns { hit, same, other }: `same` runs in the working tree the command changes (the user is asked),
 * `other` in another worktree of the same repository (Claude is told).
 */
export async function commandRisks(input, ctx) {
  const tin = input?.tool_input || {};
  // PowerShell does not use a backslash to escape: it is part of a Windows path.
  const hit = riskyCommand(tin.command, 0, input?.tool_name === 'PowerShell');
  if (!hit) return null;
  // Where the command runs: Claude's folder for Bash, the folder of the shell for terminal_run, or the one the line names.
  const viaTerm = input.tool_name === 'mcp__deck__terminal_run';
  const termId = !viaTerm ? '' : (tin.tab || 1) === 1 ? ctx.sessionId : `${ctx.sessionId}~${tin.tab}`;
  const from = (viaTerm ? ctx.terminalCwd(termId) : input.cwd) || ctx.sessionCwd;
  // '.' is `from`. A folder that is not there (a variable, a path the matcher read wrongly): `from` is checked in its place.
  const dirs = [...new Set(hit.dirs.map(d => path.resolve(from, home(d))).map(d => (ctx.exists || fs.existsSync)(d) ? d : path.resolve(from)))];
  const same = new Map(), other = new Map(), key = j => `${j.term}:${j.pgid}`;
  for (const dir of dirs) {
    // A program in the foreground of the tab Claude types in gets the text itself: it is not what the command hits.
    const r = await ctx.procRisks(dir, { skip: (t, j) => !!termId && t.id === termId && j.fg === true });
    for (const j of r.same) same.set(key(j), j);
    for (const j of r.other) other.set(key(j), j);
  }
  // `git worktree remove|move <path>`: the tree that goes away is the one that counts.
  if (hit.worktree) for (const j of (await ctx.procRisks(path.resolve(from, home(hit.worktree)), {})).same) same.set(key(j), j);
  for (const k of same.keys()) other.delete(k);
  return same.size || other.size ? { hit, same: [...same.values()], other: [...other.values()] } : null;
}
