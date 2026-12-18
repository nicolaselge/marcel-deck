// Marcel Deck — the host of a repository: GitHub, GitLab or another one. Its pages, its pull requests and issues, and the account that acts on it.
// Nothing is guessed: a host that is not recognised gets no link and no list. Lists come from the user's own tools (`gh`, `glab`) with their own sign-in.
// No token is stored or sent to the page: `gh` keeps them, and gives one to a single command when a repository uses another account than the active one.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { git, line, userError } from './git.mjs';
import { branchNameOk, cleanLine, rootOf } from './gitops.mjs';

const KINDS = [
  ['github', /(^|\.)github\./],
  ['gitlab', /(^|\.)gitlab\./],
  ['bitbucket', /(^|\.)bitbucket\./],
  ['azure', /(^|\.)dev\.azure\.com$|\.visualstudio\.com$/],
  ['gitea', /(^|\.)(gitea|forgejo)\.|^codeberg\.org$/],
];
// Pages of each kind of host. {base} and {head} are branch names, already encoded.
const PAGES = {
  github: { commit: '/commit/{sha}', pr: '/compare/{base}...{head}?expand=1' },
  gitlab: { commit: '/-/commit/{sha}', pr: '/-/merge_requests/new?merge_request%5Bsource_branch%5D={head}&merge_request%5Btarget_branch%5D={base}' },
  bitbucket: { commit: '/commits/{sha}', pr: '/pull-requests/new?source={head}&dest={base}' },
  gitea: { commit: '/commit/{sha}', pr: '/compare/{base}...{head}' },
  azure: { commit: '/commit/{sha}', pr: '/pullrequestcreate?sourceRef={head}&targetRef={base}' },
};
const ACCOUNT_KEY = 'marceldeck.account';   // local git config of the repository: the gh account it uses

/** Runs a tool of the user. Resolves { code, out, err, missing }; never rejects. */
function tool(cmd, args, { cwd, env, timeout = 20000 } = {}) {
  return new Promise(resolve => execFile(cmd, args, { cwd, timeout, maxBuffer: 8 * 1024 * 1024, env: env || { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } },
    (e, out, err) => resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: out || '', err: String(err || '').trim(), missing: e?.code === 'ENOENT' })));
}
function whereIs(cmd) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) for (const x of exts) {
    const p = path.join(dir, cmd + x);
    try { if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return '';
}
const short = (r, n = 300) => String(r.err || r.out || '').replace(/^(gh|glab|error|fatal): ?/gim, '').trim().split('\n').slice(0, 2).join(' ').slice(0, n);

// ---------- Accounts of the tools ----------

let ghSeen = { at: 0, hosts: null };
/** Accounts `gh` is signed in with: { host: [{ login, active }] }. null when gh is not installed. Never reads a token. */
async function ghHosts(fresh) {
  if (!fresh && Date.now() - ghSeen.at < 15000) return ghSeen.hosts;
  const r = await tool('gh', ['auth', 'status', '--json', 'hosts']);
  let hosts = r.missing ? null : {};
  if (hosts) {
    try {
      for (const [h, list] of Object.entries(JSON.parse(r.out).hosts || {})) hosts[h] = list.filter(a => a.state === 'success' && a.login).map(a => ({ login: a.login, active: !!a.active }));
    } catch {
      // An older gh has no --json: its text names the hosts and the accounts.
      const t = await tool('gh', ['auth', 'status']);
      for (const m of `${t.out}\n${t.err}`.matchAll(/Logged in to (\S+) (?:account|as) (\S+)[^\n]*(?:\n\s+- Active account: (true|false))?/g)) (hosts[m[1]] ||= []).push({ login: m[2], active: m[3] !== 'false' });
    }
  }
  ghSeen = { at: Date.now(), hosts };
  return hosts;
}
let glabSeen = { at: 0, hosts: null };
/** Hosts `glab` is signed in to: { host: login }. null when glab is not installed. */
async function glabHosts() {
  if (Date.now() - glabSeen.at < 15000) return glabSeen.hosts;
  const r = await tool('glab', ['auth', 'status']);
  const hosts = r.missing ? null : Object.fromEntries([...`${r.out}\n${r.err}`.matchAll(/Logged in to (\S+) as (\S+)/g)].map(m => [m[1], m[2]]));
  glabSeen = { at: Date.now(), hosts };
  return hosts;
}

// ---------- The host ----------

function parseRemote(raw) {
  const m = /^(?:(https?|ssh|git):\/\/(?:[^@/]+@)?|[\w.-]+@)([\w.-]+)(?::(\d+)(?=\/))?[:/](.+?)(?:\.git)?\/?$/.exec(String(raw || '').trim());
  if (!m) return null;
  const http = m[1] === 'http' || m[1] === 'https';
  let name = m[2].toLowerCase(), p = m[4].replace(/^\/+/, '');
  if (name === 'ssh.dev.azure.com') { const [, org, project, repo] = /^v3\/([^/]+)\/([^/]+)\/(.+)$/.exec(p) || []; if (!repo) return null; name = 'dev.azure.com'; p = `${org}/${project}/_git/${repo}`; }
  const origin = `${m[1] === 'http' ? 'http' : 'https'}://${name}${http && m[3] ? ':' + m[3] : ''}`;
  return { name, path: p, ssh: !http, origin };
}
/**
 * Where the repository lives: { remote, name, path, ssh, kind, web, commit, pr, mr }. null without a remote that names a host.
 * kind: github | gitlab | bitbucket | azure | gitea | other. `web`, `commit` and `pr` are empty for a host that is not recognised.
 */
export async function gitHost(cwd) {
  const remotes = (await line(cwd, ['remote'])).split('\n').filter(Boolean);
  const remote = remotes.includes('origin') ? 'origin' : remotes[0];
  if (!remote) return null;
  const at = parseRemote(await line(cwd, ['remote', 'get-url', remote]));
  if (!at) return null;
  let kind = KINDS.find(([, re]) => re.test(at.name))?.[0] || '';
  // A company's own server: the tool that is signed in to it tells what it is.
  if (!kind && (await ghHosts())?.[at.name]?.length) kind = 'github';
  if (!kind && (await glabHosts())?.[at.name]) kind = 'gitlab';
  const pages = PAGES[kind], web = pages ? `${at.origin}/${at.path}` : '';
  return { remote, ...at, kind: kind || 'other', web, commit: pages ? web + pages.commit : '', pr: pages ? web + pages.pr : '', mr: kind === 'gitlab' };
}
/** For the page: no path of the pull request form, only what it shows. */
export const hostBrief = h => h && { kind: h.kind, name: h.name, ssh: h.ssh, web: h.web, commit: h.commit, mr: h.mr, remote: h.remote, canPr: !!h.pr };

/** The environment of a `gh` call for this repository: the account it was given, when that is not the active one. */
async function ghEnv(root, host) {
  const env = { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_HOST: host.name };
  const want = await line(root, ['config', '--local', '--get', ACCOUNT_KEY]);
  const acc = want && (await ghHosts())?.[host.name]?.find(a => a.login === want);
  if (!acc || acc.active) return env;
  const r = await tool('gh', ['auth', 'token', '--hostname', host.name, '--user', want]);
  const token = r.code ? '' : r.out.trim();
  return token ? { ...env, [host.name === 'github.com' ? 'GH_TOKEN' : 'GH_ENTERPRISE_TOKEN']: token } : env;
}

// ---------- Pull requests, issues, rights ----------

const QUERY = `query($owner:String!,$name:String!){viewer{login} repository(owner:$owner,name:$name){viewerPermission hasIssuesEnabled
pullRequests(states:OPEN,first:60,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title url isDraft headRefName baseRefName isCrossRepository author{login}}}
issues(states:OPEN,first:60,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title url author{login}}}}}`;
const PERMS = { ADMIN: 'admin', MAINTAIN: 'admin', WRITE: 'write', TRIAGE: 'read', READ: 'read' };
const signedOut = r => /auth login|not logged|authentication|401|token/i.test(`${r.err}${r.out}`);

async function github(root, host, out) {
  const hosts = await ghHosts();
  out.tool = 'gh';
  if (!hosts) { out.state = 'no-tool'; return; }
  const accounts = hosts[host.name] || [];
  out.accounts = accounts.map(a => a.login);
  out.active = accounts.find(a => a.active)?.login || '';
  if (!accounts.length) { out.state = 'signed-out'; return; }
  const [owner, ...rest] = host.path.split('/');
  const r = await tool('gh', ['api', 'graphql', '--hostname', host.name, '-f', `query=${QUERY}`, '-f', `owner=${owner}`, '-f', `name=${rest.join('/')}`], { cwd: root, env: await ghEnv(root, host) });
  let d = null;
  try { d = JSON.parse(r.out).data; } catch { /* not JSON: an error text */ }
  out.account = d?.viewer?.login || '';
  if (!d?.repository) { out.state = signedOut(r) ? 'signed-out' : 'error'; out.error = short(r) || 'No answer'; return; }
  const repo = d.repository;
  out.state = 'ok';
  out.perm = PERMS[repo.viewerPermission] || 'read';
  out.prs = repo.pullRequests.nodes.map(p => ({ n: p.number, title: p.title, url: p.url, draft: p.isDraft, head: p.headRefName, base: p.baseRefName, fork: p.isCrossRepository, author: p.author?.login || '' }));
  out.issues = repo.hasIssuesEnabled ? repo.issues.nodes.map(i => ({ n: i.number, title: i.title, url: i.url, author: i.author?.login || '' })) : null;
}
async function gitlab(root, host, out) {
  const hosts = await glabHosts();
  out.tool = 'glab';
  if (!hosts) { out.state = 'no-tool'; return; }
  if (!hosts[host.name]) { out.state = 'signed-out'; return; }
  out.account = hosts[host.name]; out.accounts = [out.account];
  const id = encodeURIComponent(host.path);
  const api = async p => { const r = await tool('glab', ['api', '--hostname', host.name, p], { cwd: root }); try { return r.code ? { fail: r } : JSON.parse(r.out); } catch { return { fail: r }; } };
  const [project, mrs, issues] = await Promise.all([api(`projects/${id}`), api(`projects/${id}/merge_requests?state=opened&per_page=60&order_by=updated_at`), api(`projects/${id}/issues?state=opened&per_page=60&order_by=updated_at`)]);
  if (project.fail) { out.state = signedOut(project.fail) ? 'signed-out' : 'error'; out.error = short(project.fail) || 'No answer'; return; }
  const level = Math.max(project.permissions?.project_access?.access_level || 0, project.permissions?.group_access?.access_level || 0);
  out.state = 'ok';
  out.perm = level >= 40 ? 'admin' : level >= 30 ? 'write' : 'read';
  out.prs = Array.isArray(mrs) ? mrs.map(p => ({ n: p.iid, title: p.title, url: p.web_url, draft: !!(p.draft ?? p.work_in_progress), head: p.source_branch, base: p.target_branch, fork: p.source_project_id !== p.target_project_id, author: p.author?.username || '' })) : [];
  out.issues = project.issues_enabled === false || !Array.isArray(issues) ? null : issues.map(i => ({ n: i.iid, title: i.title, url: i.web_url, author: i.author?.username || '' }));
}

const seen = new Map();   // root -> { at, data }: the host is asked once in a while, not at every paint
/**
 * What the host says of the repository, and who acts on it:
 * { host, tool, state (ok | no-tool | signed-out | error | none), error, account, accounts, chosen, perm (admin | write | read | ''), prs, issues, name, email, localName, localEmail }.
 * `prs` and `issues` are null when the host cannot list them.
 */
export async function gitForge(cwd, { fresh = false } = {}) {
  const root = await rootOf(cwd);
  const hit = seen.get(root);
  if (!fresh && hit && Date.now() - hit.at < 20000) return hit.data;
  const host = await gitHost(root);
  const [name, email, localName, localEmail, chosen] = await Promise.all([
    line(root, ['config', '--get', 'user.name']), line(root, ['config', '--get', 'user.email']),
    line(root, ['config', '--local', '--get', 'user.name']), line(root, ['config', '--local', '--get', 'user.email']), line(root, ['config', '--local', '--get', ACCOUNT_KEY])]);
  const out = { host: hostBrief(host), tool: '', state: 'none', error: '', account: '', accounts: [], active: '', chosen, perm: '', prs: null, issues: null, name, email, localName, localEmail };
  if (host?.kind === 'github') await github(root, host, out);
  else if (host?.kind === 'gitlab') await gitlab(root, host, out);
  if (seen.size > 40) seen.clear();
  seen.set(root, { at: Date.now(), data: out });
  return out;
}

// ---------- Identity and account of a repository ----------

/**
 * Sets, for this repository only (its local git config): the name and the e-mail of the commits, and the gh account its network commands use.
 * An empty value gives the setting back to the user's global configuration.
 */
export async function setIdentity(cwd, { name, email, account } = {}) {
  const root = await rootOf(cwd);
  const set = async (key, value) => { const r = value ? await git(root, ['config', '--local', key, value]) : await git(root, ['config', '--local', '--unset-all', key]); if (r.code && value) throw new Error(short(r) || 'git config failed'); };
  if (name !== undefined) await set('user.name', cleanLine(name, 120).replace(/[<>]/g, ''));
  if (email !== undefined) {
    const v = cleanLine(email, 200).replace(/[<>]/g, '');
    if (v && !/^[^\s@]+@[^\s@]+$/.test(v)) throw userError('Adresse e-mail non valide.');
    await set('user.email', v);
  }
  if (account !== undefined) {
    const host = await gitHost(root), login = cleanLine(account, 80), was = await line(root, ['config', '--local', '--get', ACCOUNT_KEY]);
    if (login) {
      if (host?.kind !== 'github' || host.ssh) throw userError("Le compte se choisit ici pour un dépôt GitHub en HTTPS seulement.");
      if (!/^[\w.-]+$/.test(login) || !(await ghHosts(true))?.[host.name]?.some(a => a.login === login)) throw userError("Ce compte n'est pas connecté dans l'outil gh.");
      // git asks this helper for the password: gh answers with the token of the chosen account. The token itself is never written anywhere.
      const gh = whereIs('gh').replace(/\\/g, '/'), bin = gh && !gh.includes("'") ? `'${gh}'` : 'gh';
      const key = `credential.${host.origin}.helper`;
      await git(root, ['config', '--local', '--replace-all', key, '']);
      await git(root, ['config', '--local', '--add', key, `!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$(${bin} auth token --hostname ${host.name} --user ${login})"; }; f`]);
      await set(ACCOUNT_KEY, login);
    } else if (was) {
      if (host) await git(root, ['config', '--local', '--unset-all', `credential.${host.origin}.helper`]);
      await set(ACCOUNT_KEY, '');
    }
  }
  seen.delete(root);
  return gitForge(root, { fresh: true });
}

// ---------- A new pull request ----------

/**
 * The pull request (merge request on GitLab) of a branch that is already pushed. With the tool of the host and the user's sign-in when there is one;
 * otherwise the page of the host that creates it: { url, existed?, web? }.
 */
export async function openPullRequest(cwd, { title, body = '', base = '', draft = false, head = '' } = {}) {
  const root = await rootOf(cwd), host = await gitHost(root);
  const source = head ? await branchNameOk(root, head) : await line(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const target = base ? await branchNameOk(root, base) : '';
  if (!source) throw userError('HEAD est détachée : choisissez une branche à pousser.');
  const page = () => {
    if (!host?.pr) throw userError("Cet hébergeur n'est pas reconnu : créez la pull request sur son site.");
    return { url: target ? host.pr.replace('{base}', encodeURIComponent(target)).replace('{head}', encodeURIComponent(source)) : host.web, web: true };
  };
  const name = cleanLine(title, 250), text = String(body).slice(0, 60000);
  let r, found;
  if (host?.kind === 'github') {
    if (!name) throw userError('Donnez un titre à la pull request.');
    r = await tool('gh', ['pr', 'create', `--title=${name}`, `--body=${text}`, `--head=${source}`, ...(target ? [`--base=${target}`] : []), ...(draft ? ['--draft'] : [])], { cwd: root, env: await ghEnv(root, host), timeout: 60000 });
    found = /https?:\/\/\S+\/pull\/\d+/;
  } else if (host?.kind === 'gitlab') {
    if (!name) throw userError('Donnez un titre à la pull request.');
    r = await tool('glab', ['mr', 'create', '--title', name, '--description', text, '--source-branch', source, ...(target ? ['--target-branch', target] : []), ...(draft ? ['--draft'] : []), '--yes'], { cwd: root, timeout: 60000 });
    found = /https?:\/\/\S+\/merge_requests\/\d+/;
  } else return page();
  if (r.missing) return page();
  seen.delete(root);
  const url = found.exec(`${r.out}\n${r.err}`)?.[0];
  if (url) return { url, existed: !!r.code };   // a branch that already has one: the tool names it
  throw r.code ? new Error(short(r)) : userError('Pull request non créée.');
}
