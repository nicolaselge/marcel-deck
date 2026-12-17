// Marcel Deck — git actions: the commit graph, the branches, the index, the stashes, the remotes and the worktrees.
// Every call runs the user's own git in the folder of a session. Reading lives in git.mjs; what changes a repository lives here.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git, line, resolveRef, gitInfo, userError } from './git.mjs';

const NET = { timeout: 120000 };   // fetch, pull, push: the network decides
const cleanLine = (v, n = 200) => String(v ?? '').replace(/[\r\n\0]+/g, ' ').trim().slice(0, n);

/** The message of a failed git command, short enough for a toast. */
function fail(r, key) {
  const raw = [r.err, r.out].filter(Boolean).join('\n');
  if (/CONFLICT|fix conflicts|could not apply|after resolving/i.test(raw)) return userError('Conflit : corrigez les fichiers marqués, indexez-les, puis continuez.');
  if (/would be overwritten|local changes|unstaged changes|uncommitted changes/i.test(raw)) return userError("Des modifications locales bloquent cette action. Validez-les (commit) ou mettez-les de côté (stash) d'abord.");
  if (/not fully merged/i.test(raw)) return userError("Cette branche contient des commits qui n'existent nulle part ailleurs.");
  if (/Permission denied|could not read Username|Authentication failed|terminal prompts disabled/i.test(raw)) return userError("Le serveur distant a refusé la connexion. Connectez-vous d'abord dans un terminal.");
  if (/non-fast-forward|fetch first|\[rejected\]/i.test(raw)) return userError('Le serveur distant a des commits que vous n\'avez pas. Récupérez-les (pull) avant de pousser.');
  const text = raw.replace(/^(fatal|error|hint): ?/gm, '').split('\n').filter(l => l.trim()).slice(0, 3).join(' ').slice(0, 400);
  return text ? new Error(text) : userError(key || 'Git a refusé cette action.');
}
async function run(cwd, args, opts, key) {
  const r = await git(cwd, args, opts);
  if (r.code) throw fail(r, key);
  return r.out;
}
async function rootOf(cwd) {
  const root = await line(cwd, ['rev-parse', '--show-toplevel']);
  if (!root) throw userError("Ce dossier n'est pas un dépôt git.");
  return root;
}
async function branchNameOk(cwd, name) {
  const n = cleanLine(name);
  if (!n || n.startsWith('-')) throw userError('Nom de branche vide ou non valide.');
  if ((await git(cwd, ['check-ref-format', '--branch', n])).code) throw userError("« {name} » n'est pas un nom de branche valide.", { name: n });
  return n;
}
/** Paths of a request: relative to the repository, inside it, never an option. */
function pathsOf(root, list) {
  const out = (Array.isArray(list) ? list : []).map(String).filter(p => {
    const abs = path.resolve(root, p);
    return p && abs !== root && abs.startsWith(root + path.sep);
  });
  if (!out.length) throw new Error('No valid path');
  return out.slice(0, 5000);
}
const literal = paths => paths.map(p => `:(literal)${p}`);

// ---------- Graph ----------

/** Commits of every branch, newest first, with their parents and the refs on them. Stashes come apart: they are not history. */
export async function gitGraph(cwd, { limit = 300, only = '' } = {}) {
  const root = await rootOf(cwd);
  const n = Math.min(5000, Math.max(50, Number(limit) || 300));
  const ref = only ? await resolveRef(root, only) : '';
  const [log, info, stash, refs, remotes, wt] = await Promise.all([
    git(root, ['log', ...(ref ? [ref] : ['--branches', '--remotes', '--tags', 'HEAD']), '--topo-order', '-n', String(n + 1), '--format=%H%x1f%P%x1f%an%x1f%aI%x1f%s'], { max: 16 * 1024 * 1024 }),
    gitInfo(root),
    git(root, ['stash', 'list', '--format=%gd%x1f%H%x1f%P%x1f%cI%x1f%gs']),
    git(root, ['for-each-ref', '--format=%(refname)%1f%(objectname)%1f%(*objectname)%1f%(upstream:short)%1f%(upstream:track,nobracket)%1f%(HEAD)%1f%(worktreepath)', 'refs/heads', 'refs/remotes', 'refs/tags']),
    line(root, ['remote']),
    git(root, ['worktree', 'list', '--porcelain', '-z']),
  ]);
  const lines = log.code ? [] : log.out.split('\n').filter(Boolean);
  const commits = lines.slice(0, n).map(l => { const [sha, parents, author, date, subject] = l.split('\x1f'); return { sha, parents: parents ? parents.split(' ') : [], author, date, subject }; });
  const list = [];
  for (const l of refs.out.split('\n').filter(Boolean)) {
    const [full, obj, peeled, upstream, track = '', cur, worktree] = l.split('\x1f');
    if (/^refs\/remotes\/[^/]+\/HEAD$/.test(full)) continue;
    const kind = full.startsWith('refs/heads/') ? 'branch' : full.startsWith('refs/remotes/') ? 'remote' : 'tag';
    list.push({ kind, name: full.replace(/^refs\/(heads|remotes|tags)\//, ''), sha: peeled || obj, ...(kind === 'branch' ? {
      upstream, gone: track === 'gone', ahead: +(track.match(/ahead (\d+)/)?.[1] || 0), behind: +(track.match(/behind (\d+)/)?.[1] || 0), current: cur === '*', worktree: worktree || '' } : {}) });
  }
  return {
    root, info, more: lines.length > n, commits, refs: list, remotes: remotes.split('\n').filter(Boolean),
    stashes: stash.code ? [] : stash.out.split('\n').filter(Boolean).map(l => { const [name, sha, parents, date, subject] = l.split('\x1f'); return { name, sha, parent: parents.split(' ')[0], date, subject }; }),
    worktrees: wt.code ? [] : parseWorktrees(wt.out),
  };
}
function parseWorktrees(out) {
  const list = [];
  for (const f of out.split('\0')) {
    if (f.startsWith('worktree ')) list.push({ path: f.slice(9), branch: '', main: !list.length });
    else if (f.startsWith('branch ') && list.length) list.at(-1).branch = f.slice(7).replace('refs/heads/', '');
  }
  return list;
}

/** Files of the working tree in two lists, as the commit panel shows them: the index and what is not in it. */
export async function gitStatus(cwd) {
  const root = await rootOf(cwd);
  const r = await git(root, ['status', '--porcelain=v2', '-z', '--untracked-files=all']);
  if (r.code) throw fail(r);
  const staged = [], unstaged = [], conflicts = [];
  const parts = r.out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p[0] === '1' || p[0] === '2') {
      const xy = p.slice(2, 4), skip = p[0] === '1' ? 8 : 9;
      const file = p.split(' ').slice(skip).join(' ');
      const oldPath = p[0] === '2' ? parts[++i] : undefined;
      if (xy[0] !== '.') staged.push({ path: file, oldPath, status: xy[0] });
      if (xy[1] !== '.') unstaged.push({ path: file, status: xy[1] });
    } else if (p[0] === 'u') conflicts.push({ path: p.split(' ').slice(10).join(' '), status: 'U' });
    else if (p[0] === '?') unstaged.push({ path: p.slice(2), status: '?' });
  }
  return { root, staged, unstaged: unstaged.slice(0, 3000), conflicts };
}
/** Patch of one file: in the index (`staged`) or in the working tree. */
export async function gitIndexPatch(cwd, { path: file, staged }) {
  const root = await rootOf(cwd), [p] = pathsOf(root, [file]);
  let r = await git(root, ['diff', ...(staged ? ['--cached'] : []), '--no-color', '-U3', '--', ...literal([p])], { max: 600 * 1024 });
  if (!r.out && !r.overflow && !staged) r = await git(root, ['diff', '--no-index', '--no-color', '-U3', '--', '/dev/null', p], { max: 600 * 1024 });
  if (r.overflow) return { path: p, tooLarge: true, patch: '' };
  return { path: p, patch: r.out, binary: /^Binary files /m.test(r.out) };
}

// ---------- Actions ----------

// `tree`: the action changes the files of the working tree. The server then checks that no session and no process works on them.
// `bare`: it can also run while Claude works (it touches refs or the network only).
export const GIT_ACTIONS = {
  stage: { run: async (root, a) => run(root, ['add', '-A', '--', ...literal(pathsOf(root, a.paths))]) },
  unstage: { run: async (root, a) => {
    const paths = literal(pathsOf(root, a.paths));
    const head = await line(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    return head ? run(root, ['reset', '-q', 'HEAD', '--', ...paths]) : run(root, ['rm', '-q', '--cached', '-r', '--', ...paths]);
  } },
  // Throws the working-tree changes of files away: files git does not know are deleted.
  discard: { tree: true, run: async (root, a) => {
    const paths = pathsOf(root, a.paths);
    const known = new Set((await run(root, ['ls-files', '-z', '--', ...literal(paths)], { max: 32 * 1024 * 1024 })).split('\0').filter(Boolean));
    const tracked = paths.filter(p => known.has(p)), fresh = paths.filter(p => !known.has(p));
    if (tracked.length) await run(root, ['restore', '--worktree', '--', ...literal(tracked)]);
    if (fresh.length) await run(root, ['clean', '-f', '-q', '--', ...literal(fresh)]);
  } },
  commit: { run: async (root, a) => {
    const msg = String(a.message || '').trim();
    if (!msg && !a.amend) throw userError('Écrivez un message de commit.');
    return run(root, ['commit', ...(a.amend ? ['--amend'] : []), ...(msg ? ['-m', msg] : ['--no-edit'])], { timeout: 180000 });   // hooks can take time
  } },
  branch: { bare: true, run: async (root, a) => {
    const name = await branchNameOk(root, a.name), at = await resolveRef(root, a.ref || 'HEAD');
    if (!at) throw userError('Commit introuvable.');
    return run(root, ['branch', '--no-track', name, at]);
  } },
  'branch-rename': { run: async (root, a) => run(root, ['branch', '-m', await branchNameOk(root, a.ref), await branchNameOk(root, a.name)]) },
  'branch-delete': { bare: true, run: async (root, a) => run(root, ['branch', a.force ? '-D' : '-d', await branchNameOk(root, a.ref)]) },
  'remote-delete': { bare: true, net: true, run: async (root, a) => { const [remote, name] = await splitRemote(root, a.ref); return run(root, ['push', remote, '--delete', `refs/heads/${name}`], NET); } },
  // Switches to a commit or a branch from the graph. A remote branch gets its local one.
  checkout: { tree: true, run: async (root, a) => {
    const name = cleanLine(a.ref);
    if (await line(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${name}`])) return run(root, ['switch', '--end-of-options', name]);
    if (await line(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/remotes/${name}`])) {
      const [, short] = await splitRemote(root, name);
      const local = await line(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${short}`]);
      return run(root, local ? ['switch', '--end-of-options', short] : ['switch', '--track', '--end-of-options', name]);
    }
    return run(root, ['switch', '--detach', await must(root, name)]);
  } },
  merge: { tree: true, run: async (root, a) => run(root, ['merge', '--no-edit', ...(a.noFf ? ['--no-ff'] : []), await named(root, a.ref)]) },
  rebase: { tree: true, run: async (root, a) => run(root, ['rebase', await named(root, a.ref)], { timeout: 120000 }) },
  'cherry-pick': { tree: true, run: async (root, a) => {
    const r = await git(root, ['cherry-pick', await must(root, a.ref)]);
    if (!r.code) return r.out;
    if (/cherry-pick is now empty/.test(r.err + r.out)) { await git(root, ['cherry-pick', '--skip']); throw userError('Les changements de ce commit sont déjà dans la branche.'); }
    throw fail(r);
  } },
  revert: { tree: true, run: async (root, a) => run(root, ['revert', '--no-edit', await must(root, a.ref)]) },
  reset: { tree: true, run: async (root, a) => {
    if (!['soft', 'mixed', 'hard'].includes(a.mode)) throw new Error('Unknown reset mode');
    return run(root, ['reset', '-q', `--${a.mode}`, await must(root, a.ref)]);
  } },
  tag: { bare: true, run: async (root, a) => {
    const name = cleanLine(a.name);
    if (!name || name.startsWith('-') || (await git(root, ['check-ref-format', `refs/tags/${name}`])).code) throw userError("« {name} » n'est pas un nom d'étiquette valide.", { name });
    return run(root, ['tag', name, await must(root, a.ref || 'HEAD')]);
  } },
  'tag-delete': { bare: true, run: async (root, a) => run(root, ['tag', '-d', '--', cleanLine(a.ref)]) },
  // Continue, skip or abort the operation in progress (merge, rebase, cherry-pick, revert).
  operation: { tree: true, run: async (root, a) => {
    const state = (await gitInfo(root))?.state;
    if (!['merge', 'rebase', 'cherry-pick', 'revert'].includes(state)) throw userError('Aucune opération en cours.');
    if (!['continue', 'abort', 'skip'].includes(a.step) || (a.step === 'skip' && state === 'merge')) throw new Error('Unknown step');
    return run(root, ['-c', 'core.editor=true', state, `--${a.step}`], { timeout: 120000 });
  } },
  stash: { tree: true, run: async (root, a) => { const m = cleanLine(a.message); return run(root, ['stash', 'push', '--include-untracked', ...(m ? ['-m', m] : [])]); } },
  'stash-apply': { tree: true, run: async (root, a) => run(root, ['stash', a.drop ? 'pop' : 'apply', await stashAt(root, a)]) },
  'stash-drop': { bare: true, run: async (root, a) => run(root, ['stash', 'drop', await stashAt(root, a)]) },
  fetch: { bare: true, net: true, run: async root => run(root, ['fetch', '--all', '--prune'], NET) },
  pull: { tree: true, net: true, run: async (root, a) => run(root, ['pull', a.rebase ? '--rebase' : '--ff-only'], NET, 'Impossible de récupérer les commits.') },
  push: { bare: true, net: true, run: async (root, a) => {
    const info = await gitInfo(root);
    const name = a.ref ? await branchNameOk(root, a.ref) : info?.branch;
    if (!name) throw userError('HEAD est détachée : choisissez une branche à pousser.');
    const up = await line(root, ['for-each-ref', '--format=%(upstream:remotename)%1f%(upstream:remoteref)', `refs/heads/${name}`]);
    const [remote, target] = up.split('\x1f');
    const remotes = (await line(root, ['remote'])).split('\n').filter(Boolean);
    const to = remote || (remotes.includes('origin') ? 'origin' : remotes[0]);
    if (!to) throw userError("Ce dépôt n'a pas de serveur distant.");
    // --force-with-lease: never over commits that were not seen here.
    return run(root, ['push', ...(a.force ? ['--force-with-lease'] : []), ...(remote ? [] : ['--set-upstream']), to, `refs/heads/${name}:${target || `refs/heads/${name}`}`], NET);
  } },
};
async function must(root, ref) { const sha = await resolveRef(root, String(ref || '')); if (!sha) throw userError('Commit introuvable.'); return sha; }
/** A branch name stays a name (git writes it in the merge message); anything else becomes a sha. */
async function named(root, ref) {
  const sha = await must(root, ref), name = String(ref);
  return (await line(root, ['rev-parse', '--symbolic-full-name', '--end-of-options', name])) ? name : sha;
}
async function splitRemote(root, ref) {
  const name = cleanLine(ref);
  const remote = (await line(root, ['remote'])).split('\n').filter(Boolean).sort((a, b) => b.length - a.length).find(r => name.startsWith(r + '/'));
  if (!remote) throw new Error('Unknown remote branch');
  return [remote, name.slice(remote.length + 1)];
}
/** stash@{n} moves when another stash is made: the sha the user saw must still be there. */
async function stashAt(root, a) {
  const list = (await line(root, ['stash', 'list', '--format=%gd %H'])).split('\n').map(l => l.split(' '));
  const hit = list.find(([, sha]) => sha === a.ref);
  if (!hit) throw userError("Cette mise de côté n'existe plus.");
  return hit[0];
}

export async function gitAction(cwd, name, args = {}) {
  const act = Object.hasOwn(GIT_ACTIONS, name) ? GIT_ACTIONS[name] : null;
  if (!act) throw new Error('Unknown git action');
  const out = await act.run(await rootOf(cwd), args);
  return String(out || '').trim().slice(0, 2000);
}

/** What a commit message is written from: the staged changes, or everything when nothing is staged. Cut to stay cheap. */
export async function commitSource(cwd) {
  const root = await rootOf(cwd);
  const staged = !(await git(root, ['diff', '--cached', '--quiet'])).code ? [] : ['--cached'];
  const head = await line(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const from = staged.length ? staged : head ? ['HEAD'] : [];
  const [stat, diff, log, fresh] = await Promise.all([
    line(root, ['diff', ...from, '--stat=120']), git(root, ['diff', ...from, '--no-color', '-U1'], { max: 8 * 1024 * 1024 }),
    line(root, ['log', '-12', '--format=%s']), staged.length ? '' : line(root, ['ls-files', '--others', '--exclude-standard']),
  ]);
  if (!stat && !fresh) throw userError('Aucune modification à décrire.');
  return { stat: stat.slice(0, 4000), diff: diff.out.slice(0, 24000), log, fresh: fresh.slice(0, 2000) };
}

/** The pull request of a branch, through the GitHub command line of the user (`gh`), with their own sign-in. */
export async function openPullRequest(cwd, { title, body = '', base = '', draft = false }) {
  const root = await rootOf(cwd);
  const name = cleanLine(title, 250);
  if (!name) throw userError('Donnez un titre à la pull request.');
  const args = ['pr', 'create', `--title=${name}`, `--body=${String(body).slice(0, 60000)}`, ...(base ? [`--base=${await branchNameOk(root, base)}`] : []), ...(draft ? ['--draft'] : [])];
  return new Promise((resolve, reject) => execFile('gh', args, { cwd: root, timeout: 60000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } }, (e, out, err) => {
    if (e?.code === 'ENOENT') return reject(userError("L'outil « gh » de GitHub n'est pas installé."));
    const url = /https:\/\/\S+\/pull\/\d+/.exec(`${out}\n${err}`)?.[0];
    if (url) return resolve({ url, existed: !!e });   // a branch that already has one: gh names it
    reject(e ? new Error(String(err || e.message).trim().split('\n').slice(0, 2).join(' ').slice(0, 300)) : userError('Pull request non créée.'));
  }));
}
/** The address of the repository's page, from its origin: for a link to the commit or to the new pull request. */
export async function webUrl(cwd) {
  const raw = await line(cwd, ['remote', 'get-url', 'origin']);
  const m = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[\w.-]+@)([\w.-]+)(?::\d+(?=\/))?[:/](.+?)(?:\.git)?\/?$/.exec(raw);
  return m ? `https://${m[1]}/${m[2]}` : '';
}

// ---------- Worktrees ----------

// Where the worktree of a session goes and how it is named. Both are formats with {words}.
// The folder is relative to the folder that holds the repository, unless it is absolute or starts with ~.
export const WORKTREE_DEFAULT = { dir: '{repo}.worktrees', name: '{session}' };
const slug = v => String(v || '').normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
const expandHome = p => String(p || '').trim().replace(/^~(?=$|[\\/])/, os.homedir());
const fill = (format, words) => String(format).replace(/\{(\w+)\}/g, (m, k) => k in words ? words[k] : m);

/** The repository of a folder and the worktree it would get: { repo, main, rel, path, name, branch, base }. null outside git. */
export async function worktreePlan(cwd, { dir, name, title, org, space, branch } = {}) {
  const info = await gitInfo(cwd);
  if (!info?.headFull) return null;   // not a repository, or one without a commit: no worktree is possible
  // The main folder of the repository: a session started from a worktree makes its neighbour, not a child.
  const main = path.basename(info.common) === '.git' ? path.dirname(info.common) : info.common;
  const repo = path.basename(main).replace(/\.git$/, '');
  const d = new Date(), pad = n => String(n).padStart(2, '0');
  const words = { repo, session: slug(title) || 'session', org: slug(org) || 'org', space: slug(space) || 'space', branch: slug(info.branch || info.head),
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, time: `${pad(d.getHours())}${pad(d.getMinutes())}` };
  const parent = path.resolve(path.dirname(main), expandHome(fill(dir || WORKTREE_DEFAULT.dir, words)));
  // Slashes make a branch such as feat/login; the folder takes the last part only when the name has them.
  const raw = fill(name || WORKTREE_DEFAULT.name, words).trim().replace(/\s+/g, '-').replace(/^[-/.]+|[/.]+$/g, '') || 'session';
  const taken = async (p, b) => fs.existsSync(p) || !!(await line(main, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${b}`]));
  let n = raw;
  const folder = v => v.replace(/[\\/:*?"<>|]+/g, '-');
  for (let i = 2; i < 100 && await taken(path.join(parent, folder(n)), branch || n); i++) { n = `${raw}-${i}`; if (branch) break; }
  return { repo, main, root: info.root, rel: path.relative(fs.realpathSync(info.root), fs.realpathSync(cwd)), parent, name: n, path: path.join(parent, folder(n)), branch: branch || n, base: info.branch || info.head };
}

/** Makes the worktree on a new branch. Returns { path, branch, base, main }. */
export async function worktreeAdd(plan, { branch, base } = {}) {
  const b = await branchNameOk(plan.main, branch || plan.branch);
  const from = await resolveRef(plan.main, base || '') || await line(plan.root, ['rev-parse', 'HEAD']);
  if (fs.existsSync(plan.path)) throw userError('Ce dossier existe déjà : {path}', { path: plan.path });
  if (path.resolve(plan.path).startsWith(path.join(plan.main, '.git') + path.sep)) throw new Error('A worktree cannot live in .git');
  await fsp.mkdir(plan.parent, { recursive: true });
  const exists = await line(plan.main, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${b}`]);
  const r = await git(plan.main, ['worktree', 'add', ...(exists ? [] : ['-b', b, '--no-track']), '--', plan.path, exists ? b : from], { timeout: 180000 });
  if (r.code) throw fail(r, 'Git a refusé de créer le worktree.');
  await copyIncluded(plan.root, plan.path);
  return { path: plan.path, branch: b, base: base || plan.base, main: plan.main };
}
/** Files git ignores but the project needs (.env…): the ones `.worktreeinclude` names, as Claude Code does. */
async function copyIncluded(from, to) {
  if (!fs.existsSync(path.join(from, '.worktreeinclude'))) return;
  const list = async args => (await git(from, ['ls-files', '--others', '--ignored', '-z', ...args], { max: 32 * 1024 * 1024 })).out.split('\0').filter(Boolean);
  const ignored = new Set(await list(['--exclude-standard']));
  for (const p of (await list(['--exclude-from=.worktreeinclude'])).filter(p => ignored.has(p)).slice(0, 2000)) {
    try { await fsp.mkdir(path.dirname(path.join(to, p)), { recursive: true }); await fsp.copyFile(path.join(from, p), path.join(to, p), fs.constants.COPYFILE_EXCL); } catch { /* unreadable, or already there */ }
  }
}
/** Removes the folder of a worktree. Git refuses when it holds changes that are not committed: nothing is lost. The branch stays. */
export async function worktreeRemove(main, dir) {
  const r = await git(main, ['worktree', 'remove', '--', dir], { timeout: 60000 });
  if (r.code) throw /modified or untracked/.test(r.err) ? userError('Le worktree a des modifications non validées : son dossier est gardé.') : fail(r);
}
