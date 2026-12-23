// Hugging Face, read only: the files of a repository, a search, the header of a GGUF file.
// Every address is checked: only Hugging Face hosts (or the mirror the user set), over HTTPS.

import { readRemote, facts } from './gguf.mjs';

export const HF = 'https://huggingface.co';

/** Hosts a request may reach, redirects included. `mirror`: an extra base URL set by the user. */
export function allowedHost(url, mirror = '') {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  if (h === 'huggingface.co' || h.endsWith('.huggingface.co') || h === 'hf.co' || h.endsWith('.hf.co')) return true;
  if (mirror) { try { const m = new URL(mirror); return m.protocol === 'https:' && h === m.hostname.toLowerCase(); } catch { return false; } }
  return false;
}

/** A repository name: owner/name, letters, digits, dot, dash, underscore. */
export const validRepo = r => typeof r === 'string' && /^[A-Za-z0-9][\w.-]{0,95}\/[A-Za-z0-9][\w.-]{0,95}$/.test(r) && !r.includes('..');
/** A file path inside a repository: folders allowed, no "..", no absolute path, GGUF or whisper .bin only. */
export const validPath = p => typeof p === 'string' && p.length < 300 && /^[\w./-]+$/.test(p) && !p.split('/').some(s => s === '..' || s === '' || s === '.') && /\.(gguf|bin)$/i.test(p);

/**
 * fetch that follows redirects by hand, so each hop is checked against the allowed hosts.
 * The Authorization header (a token) goes to huggingface.co only, never to a file host.
 */
export async function safeFetch(url, { headers = {}, signal, mirror = '', fetchFn = fetch, method = 'GET' } = {}) {
  let current = url;
  for (let hop = 0; hop < 6; hop++) {
    if (!allowedHost(current, mirror)) throw new Error(`Adresse refusée : ${new URL(current).hostname}`);
    const h = { ...headers };
    if (new URL(current).hostname !== 'huggingface.co') delete h.Authorization;
    const r = await fetchFn(current, { method, headers: h, signal, redirect: 'manual' });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      try { await r.body?.cancel(); } catch { /* nothing to drop */ }
      current = new URL(r.headers.get('location'), current).toString();
      continue;
    }
    return r;
  }
  throw new Error('Trop de redirections');
}

const base = mirror => (mirror || HF).replace(/\/+$/, '');
export const fileUrl = (repo, path, mirror) => `${base(mirror)}/${repo}/resolve/main/${path.split('/').map(encodeURIComponent).join('/')}`;

async function json(url, opts) {
  const r = await safeFetch(url, { ...opts, signal: opts?.signal || AbortSignal.timeout(15000) });
  if (r.status === 401 || r.status === 403) throw new Error('Ce dépôt demande un compte Hugging Face.');
  if (r.status === 404) throw new Error('Dépôt introuvable.');
  if (r.status === 429) throw new Error('Hugging Face limite les requêtes : réessayez dans une minute.');
  if (!r.ok) throw new Error(`Hugging Face : HTTP ${r.status}`);
  return r.json();
}

const cache = new Map();   // url -> { at, value }: one day
async function cached(url, opts, ttl = 24 * 3600e3) {
  const c = cache.get(url);
  if (c && Date.now() - c.at < ttl) return c.value;
  const value = await json(url, opts);
  cache.set(url, { at: Date.now(), value });
  return value;
}

/** The files of a repository: [{ path, size, sha256 }]. */
export async function tree(repo, opts = {}) {
  if (!validRepo(repo)) throw new Error('Nom de dépôt invalide.');
  const list = await cached(`${base(opts.mirror)}/api/models/${repo}/tree/main?recursive=true`, opts);
  return (Array.isArray(list) ? list : []).filter(f => f.type === 'file').map(f => ({ path: f.path, size: f.size, sha256: f.lfs?.oid || null }));
}

/** Facts about a repository: licence, gated, downloads, tags. */
export async function info(repo, opts = {}) {
  if (!validRepo(repo)) throw new Error('Nom de dépôt invalide.');
  const j = await cached(`${base(opts.mirror)}/api/models/${repo}?expand[]=gated&expand[]=tags&expand[]=downloads&expand[]=likes&expand[]=cardData`, opts);
  const licence = (j.tags || []).find(t => t.startsWith('license:'))?.slice(8) || j.cardData?.license || '';
  return { repo, gated: !!j.gated, licence, downloads: j.downloads || 0, likes: j.likes || 0, tags: (j.tags || []).slice(0, 40) };
}

/** Searches GGUF repositories, the most downloaded first. */
export async function search(q, opts = {}) {
  const term = String(q || '').trim().slice(0, 80);
  if (!term) return [];
  const url = `${base(opts.mirror)}/api/models?search=${encodeURIComponent(term)}&filter=gguf&sort=downloads&limit=20&expand[]=gated&expand[]=downloads&expand[]=likes&expand[]=tags`;
  const list = await cached(url, opts, 600e3);
  return (Array.isArray(list) ? list : []).filter(m => validRepo(m.id)).map(m => ({
    repo: m.id, gated: !!m.gated, downloads: m.downloads || 0, likes: m.likes || 0,
    licence: (m.tags || []).find(t => t.startsWith('license:'))?.slice(8) || '',
  }));
}

// Not models: projectors, drafts, importance matrices, MTP heads.
const EXTRA = /(^|\/)(mmproj|imatrix|MTP\/|dflash|engram)|imatrix/i;

/**
 * The GGUF choices of a repository, one per quantization; split files (-00001-of-00003) are grouped.
 * [{ quant, files: [{ path, size, sha256 }], size }]
 */
export function choices(files) {
  const groups = new Map();
  for (const f of files) {
    if (!/\.gguf$/i.test(f.path) || EXTRA.test(f.path) || !validPath(f.path)) continue;
    const split = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i.exec(f.path);
    const key = split ? split[1] : f.path.replace(/\.gguf$/i, '');
    const g = groups.get(key) || { key, files: [], parts: split ? Number(split[3]) : 1 };
    g.files.push(f);
    groups.set(key, g);
  }
  return [...groups.values()].filter(g => g.files.length === g.parts).map(g => {
    g.files.sort((a, b) => a.path.localeCompare(b.path));
    const name = g.key.split('/').pop();
    const quant = /(UD-)?(I?Q\d[\w]*|F16|BF16|F32)$/i.exec(name)?.[0] || name;
    return { quant, files: g.files, size: g.files.reduce((n, f) => n + f.size, 0) };
  }).sort((a, b) => a.size - b.size);
}

/** Header facts of a remote GGUF file (a few MB read with ranges). */
export async function remoteFacts(repo, path, opts = {}) {
  if (!validRepo(repo) || !validPath(path)) throw new Error('Fichier invalide.');
  const get = async (url, start, end) => {
    const r = await safeFetch(url, { ...opts, headers: { Range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  };
  return facts(await readRemote(fileUrl(repo, path, opts.mirror), get));
}

/** A catalog-like entry for a model found on Hugging Face ("not verified"). */
export function entryFrom(repo, choice, f, meta = {}) {
  const role = f.pooling !== undefined || /embed/i.test(repo) ? 'embed' : 'chat';
  const id = ('hf-' + repo.replace('/', '--') + '-' + choice.quant).toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 120);
  return {
    id, name: `${repo.split('/')[1].replace(/-GGUF$/i, '')} ${choice.quant}`, vendor: repo.split('/')[0], role, engine: 'llm', repo, quant: choice.quant,
    files: choice.files.map(x => ({ path: x.path, size: x.size, sha256: x.sha256 })),
    params: {}, context: f.context || 0, arch: f.arch, kv: { perToken: f.kvPerTokenF16, fixed: f.kvFixedF16 }, ...(f.experts ? { experts: f.experts } : {}),
    ...(role === 'embed' ? { pooling: ['none', 'mean', 'cls', 'last', 'rank'][f.pooling] || 'mean', dims: f.dims } : {}),
    languages: 0, licence: meta.licence || '', commercial: null, strengths: [], limits: [], uses: [], verified: false,
  };
}

export const _test = { clear: () => cache.clear() };
