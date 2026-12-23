// Marcel Deck — git view of a session's project.
// Read-only, except `checkout` (switch or create a branch): the other actions are in gitops.mjs. Every call runs the user's own git in the session folder.
// `gitRepoOf` and `gitHeadOf` also serve the terminals (which working tree a running process is in).

import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';

/**
 * An error whose message is shown to the user in the interface. `key` is the French source text,
 * which the interface translates; `vars` fills its {name} placeholders. Errors about a wrong call
 * (unknown id, bad parameter) are plain Error objects with an English message.
 */
export function userError(key, vars) {
  const e = new Error(key.replace(/\{(\w+)\}/g, (m, k) => vars && k in vars ? String(vars[k]) : m));
  e.key = key; e.vars = vars;
  return e;
}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_PATCH = 600 * 1024;

/** Runs git in `cwd`. Resolves { code, out, err }; never rejects on a non-zero exit. */
export function git(cwd, args, { max = 8 * 1024 * 1024, timeout = 15000 } = {}) {
  return new Promise(resolve => {
    // safe.directory: a repo (on a shared or external disk) can belong to another user. No pager, no prompts, no optional locks, and no fsmonitor (a repo can name a program to run there).
    execFile('git', ['-c', 'safe.directory=*', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', '--no-pager', '--no-optional-locks', ...args],
      { cwd, maxBuffer: max, timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } },
      (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: stdout || '', err: (stderr || '').trim(), overflow: error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }));
  });
}
export const line = async (cwd, args) => { const r = await git(cwd, args); return r.code ? '' : r.out.trim(); };

/** A ref from the client: a branch, tag or sha. Never an option. */
export async function resolveRef(cwd, ref) {
  if (typeof ref !== 'string' || !ref || ref.startsWith('-') || /[\s~^:?*\[\\]|\.\./.test(ref)) return '';
  return line(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
}

/** The branch that work is compared to: origin's default branch, else main / master / develop. */
async function baseBranch(cwd, current) {
  const remote = await line(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  const short = remote.replace(/^origin\//, '');
  const candidates = [short, remote, 'main', 'master', 'develop', 'origin/main', 'origin/master'].filter(Boolean);
  for (const c of candidates) {
    if (c === current) continue;
    if (await line(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${c}^{commit}`])) return c;
  }
  return '';
}

/**
 * State of the repository that holds `cwd`, or null when `cwd` is not in a repository.
 * { root, common, name, branch, detached, head, headFull, subject, upstream, ahead, behind,
 *   base, aheadBase, behindBase, staged, unstaged, untracked, conflicts, changed, add, del, state }
 */
export async function gitInfo(cwd) {
  const top = await git(cwd, ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir']);
  if (top.code) return null;
  const [root, gitDirRaw, commonRaw] = top.out.trim().split('\n');
  const gitDir = path.resolve(cwd, gitDirRaw || '.git');
  const st = await git(cwd, ['status', '--porcelain=v2', '--branch', '-z']);
  if (st.code) return null;
  // `common`: the repository this working tree belongs to (the same for every worktree of one repository).
  const info = { root, common: path.resolve(cwd, commonRaw || gitDirRaw || '.git'), name: path.basename(root), branch: '', detached: false, head: '', headFull: '', subject: '', upstream: '', ahead: 0, behind: 0,
    base: '', aheadBase: 0, behindBase: 0, staged: 0, unstaged: 0, untracked: 0, conflicts: 0, changed: 0, add: 0, del: 0, state: '' };
  const parts = st.out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p.startsWith('# branch.oid ')) info.headFull = p.slice(13) === '(initial)' ? '' : p.slice(13);
    else if (p.startsWith('# branch.head ')) { const b = p.slice(14); if (b === '(detached)') info.detached = true; else info.branch = b; }
    else if (p.startsWith('# branch.upstream ')) info.upstream = p.slice(18);
    else if (p.startsWith('# branch.ab ')) { const m = p.match(/\+(\d+) -(\d+)/); if (m) { info.ahead = +m[1]; info.behind = +m[2]; } }
    else if (p[0] === '1' || p[0] === '2') {
      const xy = p.slice(2, 4);
      if (xy[0] !== '.') info.staged++;
      if (xy[1] !== '.') info.unstaged++;
      info.changed++;
      if (p[0] === '2') i++; // a rename carries its old path in the next field
    } else if (p[0] === 'u') { info.conflicts++; info.changed++; }
    else if (p[0] === '?') { info.untracked++; info.changed++; }
  }
  info.head = info.headFull.slice(0, 7);
  if (info.headFull) {
    info.subject = await line(cwd, ['log', '-1', '--format=%s']);
    const stat = await line(cwd, ['diff', '--shortstat', 'HEAD']);
    info.add = +(stat.match(/(\d+) insertion/)?.[1] || 0);
    info.del = +(stat.match(/(\d+) deletion/)?.[1] || 0);
    info.base = await baseBranch(cwd, info.branch);
    if (info.base) {
      const ab = await line(cwd, ['rev-list', '--left-right', '--count', `${info.base}...HEAD`]);
      const m = ab.match(/(\d+)\s+(\d+)/);
      if (m) { info.behindBase = +m[1]; info.aheadBase = +m[2]; }
    }
  }
  // An operation in progress changes what a checkout would do: say so.
  const has = f => fsp.access(path.join(gitDir, f)).then(() => true, () => false);
  if (await has('rebase-merge') || await has('rebase-apply')) info.state = 'rebase';
  else if (await has('MERGE_HEAD')) info.state = 'merge';
  else if (await has('CHERRY_PICK_HEAD')) info.state = 'cherry-pick';
  else if (await has('REVERT_HEAD')) info.state = 'revert';
  else if (await has('BISECT_LOG')) info.state = 'bisect';
  return info;
}

/**
 * Where a git folder points now, read from its HEAD file (no git process): { branch, head, busy }.
 * `branch` is '' on a detached HEAD (`head` is then the short sha). `busy`: a rebase or a bisect moves HEAD on its own.
 */
export async function gitHeadOf(gitDir) {
  const raw = (await fsp.readFile(path.join(gitDir, 'HEAD'), 'utf8').catch(() => '')).trim();
  const ref = /^ref: refs\/heads\/(.+)$/.exec(raw)?.[1] || '';
  const has = f => fsp.access(path.join(gitDir, f)).then(() => true, () => false);
  return { branch: ref, head: ref || !/^[0-9a-f]{7,}$/.test(raw) ? '' : raw.slice(0, 7), busy: await has('rebase-merge') || await has('rebase-apply') || await has('BISECT_LOG') };
}

/**
 * The working tree that holds `cwd`, or null outside a repository: { tree, common, gitDir, branch, head }.
 * Two folders with the same `tree` share their files. The same `common` with another `tree` is another worktree of one repository.
 */
export async function gitRepoOf(cwd) {
  const r = await git(cwd, ['rev-parse', '--show-toplevel', '--git-common-dir', '--git-dir'], { timeout: 5000 });
  const [top, common, dir] = r.code ? [] : r.out.trim().split('\n');
  if (!top || !common || !dir) return null;
  const real = p => fsp.realpath(path.resolve(cwd, p)).catch(() => path.resolve(cwd, p));
  const gitDir = await real(dir), at = await gitHeadOf(gitDir);
  return { tree: await real(top), common: await real(common), gitDir, branch: at.branch, head: at.head };
}

/** What the session list and the pane header need: a small part of gitInfo. */
export const gitBrief = g => g && { name: g.name, branch: g.branch, detached: g.detached, head: g.head, changed: g.changed, add: g.add, del: g.del,
  ahead: g.ahead, behind: g.behind, upstream: g.upstream, base: g.base, aheadBase: g.aheadBase, behindBase: g.behindBase, conflicts: g.conflicts, state: g.state, subject: g.subject };

/** Local branches (most recent first) and remote branches that have no local branch yet. */
export async function gitBranches(cwd) {
  const fmt = '%(refname)%1f%(refname:short)%1f%(objectname:short)%1f%(committerdate:iso-strict)%1f%(subject)%1f%(upstream:short)%1f%(upstream:track,nobracket)%1f%(HEAD)%1f%(worktreepath)';
  const r = await git(cwd, ['for-each-ref', '--sort=-committerdate', `--format=${fmt}`, 'refs/heads', 'refs/remotes']);
  if (r.code) throw r.err ? new Error(r.err) : userError('Lecture des branches impossible.');
  const local = [], remote = [];
  for (const l of r.out.split('\n').filter(Boolean)) {
    const [full, name, head, date, subject, upstream, track, cur, worktree] = l.split('\x1f');
    if (full.startsWith('refs/heads/')) local.push({ name, head, date, subject, upstream, ahead: +(track.match(/ahead (\d+)/)?.[1] || 0), behind: +(track.match(/behind (\d+)/)?.[1] || 0), current: cur === '*', worktree: worktree || '' });
    else if (!name.endsWith('/HEAD')) remote.push({ name, head, date, subject });
  }
  const names = new Set(local.map(b => b.name));
  return { local, remote: remote.filter(b => !names.has(b.name.replace(/^[^/]+\//, ''))) };
}

/** Switches to a branch, or creates it from HEAD. Git itself refuses when local changes would be lost. */
export async function gitCheckout(cwd, { branch, create = false }) {
  const name = String(branch || '').trim();
  if (!name || name.startsWith('-')) throw userError('Nom de branche vide ou non valide.');
  if (create) {
    const ok = await git(cwd, ['check-ref-format', '--branch', name]);
    if (ok.code) throw userError("« {name} » n'est pas un nom de branche valide.", { name });
    const r = await git(cwd, ['switch', '-c', name]);
    if (r.code) throw cleanErr(r.err);
    return;
  }
  // A remote branch without a local one: git creates the local branch and tracks the remote.
  const remoteOnly = !(await line(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${name}`])) && await line(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/remotes/${name}`]);
  const r = remoteOnly ? await git(cwd, ['switch', '--track', name]) : await git(cwd, ['switch', '--end-of-options', name]);
  if (r.code) throw cleanErr(r.err);
}
function cleanErr(err) {
  if (/would be overwritten by checkout|overwritten by merge/.test(err)) {
    const files = err.split('\n').filter(l => /^\s+\S/.test(l)).map(l => l.trim()).slice(0, 6);
    return userError("Des modifications locales bloquent le changement de branche : {files}. Validez-les (commit) ou mettez-les de côté (stash) d'abord.", { files: files.join(', ') });
  }
  if (/already exists/.test(err)) return userError('Une branche porte déjà ce nom.');
  if (/is already (checked out|used by worktree)/.test(err)) return userError('Cette branche est déjà ouverte dans un autre dossier de travail (worktree).');
  const raw = err.replace(/^(fatal|error): /gm, '').split('\n').filter(Boolean).slice(0, 3).join(' ');
  return raw ? new Error(raw) : userError('Git a refusé le changement de branche.');
}

/**
 * What a scope compares. Returns { from, to, label } where `to` is '' for the working tree.
 * scope: 'work' (uncommitted) | 'branch' (since the branch left `ref` or the base branch) | 'session' (since `start`) | 'commit' (one commit, `ref`).
 */
async function range(cwd, { scope = 'work', ref = '', start = '' }) {
  const head = await line(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!head) return { from: EMPTY_TREE, to: '' };
  if (scope === 'commit') {
    const sha = await resolveRef(cwd, ref);
    if (!sha) throw userError('Commit introuvable.');
    const parent = await line(cwd, ['rev-parse', '--verify', '--quiet', `${sha}^`]);
    return { from: parent || EMPTY_TREE, to: sha };
  }
  if (scope === 'session') {
    const sha = await resolveRef(cwd, start);
    return { from: sha || head, to: '' };
  }
  if (scope === 'branch') {
    const info = await gitInfo(cwd);
    const base = ref ? await resolveRef(cwd, ref) : (info?.base ? await resolveRef(cwd, info.base) : '');
    if (!base) return { from: head, to: '', noBase: true };
    const mb = await line(cwd, ['merge-base', base, 'HEAD']);
    return { from: mb || base, to: '', baseName: ref || info.base };
  }
  return { from: head, to: '' };
}

/** Files that differ in a scope, with line counts, plus the commits of that scope. */
export async function gitDiff(cwd, opts = {}) {
  const info = await gitInfo(cwd);
  if (!info) throw userError("Ce dossier n'est pas un dépôt git.");
  const root = info.root;
  const rg = await range(root, opts);
  const span = rg.to ? [rg.from, rg.to] : [rg.from];
  const [num, names] = await Promise.all([
    git(root, ['diff', '--numstat', '-z', '-M', ...span, '--']),
    git(root, ['diff', '--name-status', '-z', '-M', ...span, '--']),
  ]);
  if (num.code || names.code) throw (num.err || names.err) ? new Error(num.err || names.err) : userError('Lecture du diff impossible.');
  const files = new Map();
  const ns = names.out.split('\0');
  for (let i = 0; i < ns.length - 1; i++) {
    const code = ns[i][0];
    if (code === 'R' || code === 'C') { files.set(ns[i + 2], { path: ns[i + 2], oldPath: ns[i + 1], status: code, add: 0, del: 0 }); i += 2; }
    else { files.set(ns[i + 1], { path: ns[i + 1], status: code, add: 0, del: 0 }); i += 1; }
  }
  const nm = num.out.split('\0');
  for (let i = 0; i < nm.length - 1; i++) {
    const [a, d, p] = nm[i].split('\t');
    let file = p;
    if (p === '') { file = nm[i + 2]; i += 2; }
    const f = files.get(file);
    if (f) { if (a === '-') f.binary = true; else { f.add = +a; f.del = +d; } }
  }
  // New files that git does not track yet are part of the working tree changes.
  if (!rg.to) {
    const un = await git(root, ['ls-files', '--others', '--exclude-standard', '-z']);
    for (const p of un.out.split('\0').filter(Boolean).slice(0, 500)) {
      const f = { path: p, status: '?', add: 0, del: 0 };
      try {
        const st = await fsp.stat(path.join(root, p));
        if (st.size > 1024 * 1024) f.binary = true;
        else { const buf = await fsp.readFile(path.join(root, p)); if (buf.includes(0)) f.binary = true; else f.add = buf.length ? buf.toString('utf8').split('\n').length - (buf[buf.length - 1] === 10 ? 1 : 0) : 0; }
      } catch { /* unreadable: listed without counts */ }
      files.set(p, f);
    }
  }
  const list = [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
  let commits = [];
  if (opts.scope === 'branch' || opts.scope === 'session') {
    const lg = await git(root, ['log', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI', '-n', '200', `${rg.from}..HEAD`]);
    commits = lg.out.split('\n').filter(Boolean).map(l => { const [sha, short, subject, author, date] = l.split('\x1f'); return { sha, short, subject, author, date }; });
  }
  const message = opts.scope === 'commit' && rg.to ? (await git(root, ['show', '-s', '--format=%B', rg.to])).out.trim().slice(0, 20000) : undefined;
  return { message, info: gitBrief(info), root, scope: opts.scope || 'work', from: rg.from === EMPTY_TREE ? '' : rg.from.slice(0, 7), to: rg.to ? rg.to.slice(0, 7) : '', base: rg.baseName || '', noBase: !!rg.noBase,
    files: list, add: list.reduce((n, f) => n + f.add, 0), del: list.reduce((n, f) => n + f.del, 0), commits };
}

/** Unified patch of one file in a scope. */
export async function gitFilePatch(cwd, opts = {}) {
  const info = await gitInfo(cwd);
  if (!info) throw userError("Ce dossier n'est pas un dépôt git.");
  const root = info.root;
  const file = String(opts.path || '');
  const abs = path.resolve(root, file);
  if (!file || (abs !== root && !abs.startsWith(root + path.sep))) throw new Error('Path outside the repository');
  const rg = await range(root, opts);
  const span = rg.to ? [rg.from, rg.to] : [rg.from];
  const paths = opts.oldPath ? [String(opts.oldPath), file] : [file];
  let r = await git(root, ['diff', '-M', '--no-color', '-U3', ...span, '--', ...paths], { max: MAX_PATCH });
  if (!r.overflow && !r.out && !rg.to) {
    // Not tracked yet: compare with nothing. `--no-index` exits with 1 when the files differ.
    r = await git(root, ['diff', '--no-index', '--no-color', '-U3', '--', '/dev/null', file], { max: MAX_PATCH });
  }
  if (r.overflow) return { path: file, tooLarge: true, patch: '' };
  return { path: file, patch: r.out, binary: /^Binary files /m.test(r.out) };
}

/**
 * The newest entries of HEAD's reflog: every move of HEAD (commit, checkout, reset, merge, rebase…), newest first.
 * Returns { count, entries: [{ sha, action, subject, from, to }] } where count is the total number of entries.
 */
export async function gitReflog(cwd, n = 20) {
  const [c, r] = await Promise.all([line(cwd, ['rev-list', '-g', '--count', 'HEAD']), git(cwd, ['reflog', '-n', String(n), '--format=%h%x1f%gs'])]);
  const entries = r.code ? [] : r.out.split('\n').filter(Boolean).map(l => {
    const [sha, gs = ''] = l.split('\x1f');
    const mv = gs.match(/^checkout: moving from (\S+) to (\S+)/);
    if (mv) return { sha, action: 'branch', from: mv[1], to: mv[2] };
    const kind = gs.split(/[ :(]/)[0];
    const action = kind === 'commit' ? (/^commit \(amend\)/.test(gs) ? 'amend' : 'commit') : ['reset', 'merge', 'rebase', 'pull', 'cherry-pick', 'revert'].includes(kind) ? kind : 'other';
    return { sha, action, subject: gs.replace(/^[^:]*:\s*/, '') };
  });
  return { count: Number(c) || 0, entries };
}
