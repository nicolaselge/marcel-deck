// Marcel Deck — files of a session's folder, for the light editor: one tree level, read, save, search by name,
// and a watcher that says when the folder changes. Every path from the client stays inside the session folder.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { userError } from './git.mjs';

export const MAX_FILE = 1024 * 1024;
const HIDDEN = new Set(['.git', 'node_modules']);
const MAX_ENTRIES = 2000;
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
const toRel = (root, abs) => path.relative(root, abs).split(path.sep).join('/');
const inside = (root, abs) => abs === root || abs.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/**
 * Resolves a path from the client. Both the folder and the target go through realpath:
 * a symlink that leaves the session folder is refused. Returns { root, abs, rel } (real paths, rel with '/').
 */
export async function resolveInside(cwd, rel) {
  if (typeof rel !== 'string' || rel.includes('\0')) throw new Error('Invalid path');
  let root;
  try { root = await fsp.realpath(cwd); } catch { throw userError('Le dossier de la session est introuvable.'); }
  const wanted = path.resolve(root, rel);
  if (!inside(root, wanted)) throw userError('Ce chemin sort du dossier de la session.');
  let abs;
  try { abs = await fsp.realpath(wanted); } catch { throw userError('Fichier introuvable : {path}', { path: rel }); }
  if (!inside(root, abs)) throw userError('Ce lien pointe hors du dossier de la session.');
  // The real path: a file reached through a link inside the folder has one name only.
  return { root, abs, rel: toRel(root, abs), asked: toRel(root, wanted) };
}

/** One folder level: folders first, then files, by name. `.git` and `node_modules` are left out. */
export async function fsTree(cwd, rel = '') {
  const { root, abs, rel: base } = await resolveInside(cwd, rel);
  let list;
  try { list = await fsp.readdir(abs, { withFileTypes: true }); } catch { throw userError("Ce chemin n'est pas un dossier."); }
  const entries = [];
  for (const e of list) {
    if (HIDDEN.has(e.name)) continue;
    const item = { name: e.name, path: base ? `${base}/${e.name}` : e.name, dir: e.isDirectory() };
    if (e.isSymbolicLink()) {
      item.link = true;
      // A link is followed only when its target stays in the session folder.
      try {
        const real = await fsp.realpath(path.join(abs, e.name));
        if (!inside(root, real)) item.outside = true;
        else item.dir = (await fsp.stat(real)).isDirectory();
      } catch { item.broken = true; }
    } else if (!e.isDirectory() && !e.isFile()) continue;   // sockets, devices
    entries.push(item);
  }
  entries.sort((a, b) => (b.dir - a.dir) || byName(a, b));
  return { path: base, root, entries: entries.slice(0, MAX_ENTRIES), more: entries.length > MAX_ENTRIES };
}

/** Files whose path contains `q`, anywhere under the session folder. Links are not followed. Bounded walk. */
export async function fsFind(cwd, q, { max = 200, budget = 20000 } = {}) {
  const { root } = await resolveInside(cwd, '');
  const needle = String(q || '').trim().toLowerCase();
  const out = [];
  if (!needle) return { q: needle, entries: out, more: false };
  const queue = [''];
  let seen = 0, more = false;
  while (queue.length && !more) {
    const dir = queue.shift();
    const list = await fsp.readdir(path.join(root, dir), { withFileTypes: true }).catch(() => []);
    list.sort(byName);
    for (const e of list) {
      if (HIDDEN.has(e.name)) continue;
      if (++seen > budget) { more = true; break; }
      const p = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) queue.push(p);
      else if (e.isFile() && p.toLowerCase().includes(needle)) {
        if (out.length >= max) { more = true; break; }
        out.push({ name: e.name, path: p, dir: false });
      }
    }
  }
  return { q: needle, entries: out, more };
}

/**
 * Reads a text file. A binary or too large file is not an error: the answer says so and carries no content.
 * { path, name, abs, size, mtime, content, bom, eol } | { …, tooLarge: true } | { …, binary: true }
 */
export async function fsRead(cwd, rel, { statOnly = false } = {}) {
  const { abs, rel: p } = await resolveInside(cwd, rel);
  const st = await fsp.stat(abs);
  if (!st.isFile()) throw userError("Ce chemin n'est pas un fichier.");
  const base = { path: p, name: path.basename(p), abs, size: st.size, mtime: st.mtimeMs };
  if (statOnly) return base;
  if (st.size > MAX_FILE) return { ...base, tooLarge: true };
  const buf = await fsp.readFile(abs);
  if (buf.includes(0)) return { ...base, binary: true };
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  let content;
  // Not valid UTF-8: saving it back would damage the file, so it is treated as binary.
  try { content = new TextDecoder('utf-8', { fatal: true }).decode(bom ? buf.subarray(3) : buf); } catch { return { ...base, binary: true }; }
  return { ...base, content, bom };
}

/**
 * Saves an existing file. `mtime` is the one the client read: when the file changed on disk since,
 * the save is refused with an error that has `conflict` set.
 */
export async function fsWrite(cwd, { path: rel, content, mtime, bom = false }) {
  if (typeof content !== 'string') throw new Error('Missing content');
  const { abs, rel: p } = await resolveInside(cwd, rel);
  const st = await fsp.stat(abs);
  if (!st.isFile()) throw userError("Ce chemin n'est pas un fichier.");
  // Same limits as reading: the editor never saves what it would not open.
  if (st.size > MAX_FILE) throw userError("Fichier trop volumineux pour l'éditeur du deck (limite : 1 Mo).");
  const data = Buffer.from((bom ? '﻿' : '') + content, 'utf8');
  if (data.length > MAX_FILE) throw userError("Fichier trop volumineux pour l'éditeur du deck (limite : 1 Mo).");
  if (!Number.isFinite(Number(mtime)) || Math.abs(st.mtimeMs - Number(mtime)) > 1) {
    const e = userError("Le fichier a changé sur le disque depuis son ouverture. Rechargez-le, ou gardez votre version puis enregistrez de nouveau.");
    e.conflict = true; e.mtime = st.mtimeMs;
    throw e;
  }
  await fsp.writeFile(abs, data);
  const now = await fsp.stat(abs);
  return { path: p, size: now.size, mtime: now.mtimeMs };
}

// ---------- Watchers ----------

// One watcher per session that has an editor open. Each open editor holds a lease and renews it;
// the watcher closes when the last lease ends or expires (a closed tab never says goodbye).
const LEASE_MS = 90e3;
/** session id -> { watcher, leases: Map<client, expiry>, timer } */
const watchers = new Map();
// Native recursive watching is cheap on macOS and Windows. Elsewhere only the top folder is watched:
// the editor also refreshes at the end of each Claude turn and when the window gets the focus again.
const RECURSIVE = process.platform === 'darwin' || process.platform === 'win32';

export function watchSession(id, cwd, client, notify) {
  let w = watchers.get(id);
  if (!w) {
    w = { watcher: null, leases: new Map(), timer: null };
    try {
      w.watcher = fs.watch(cwd, { recursive: RECURSIVE, persistent: false }, (type, file) => {
        if (file && String(file).split(/[\\/]/).some(part => HIDDEN.has(part))) return;
        if (w.timer) return;
        w.timer = setTimeout(() => { w.timer = null; if (watchers.get(id) === w) notify(id); }, 300);
      });
      w.watcher.on('error', () => closeWatch(id));
    } catch { return false; }   // folder gone or no watcher left: the editor still refreshes by itself
    watchers.set(id, w);
  }
  w.leases.set(String(client), Date.now() + LEASE_MS);
  return true;
}
export function unwatchSession(id, client) {
  const w = watchers.get(id);
  if (!w) return;
  w.leases.delete(String(client));
  if (!w.leases.size) closeWatch(id);
}
export function closeWatch(id) {
  const w = watchers.get(id);
  if (!w) return;
  watchers.delete(id);
  clearTimeout(w.timer);
  try { w.watcher?.close(); } catch { /* already closed */ }
}
setInterval(() => {
  const now = Date.now();
  for (const [id, w] of watchers) {
    for (const [c, until] of w.leases) if (until < now) w.leases.delete(c);
    if (!w.leases.size) closeWatch(id);
  }
}, 30e3).unref();

// ---------- "Open in editor" setting ----------

/** Validates the code editor of an organization: { kind: 'vscode' | 'cursor' | 'custom', template? }. */
export function cleanEditor(v) {
  if (!v || typeof v !== 'object' || !['vscode', 'cursor', 'custom'].includes(v.kind)) throw new Error('Unknown editor');
  if (v.kind !== 'custom') return { kind: v.kind };
  const template = String(v.template || '').trim();
  if (!template.includes('{path}')) throw userError("Le lien de l'éditeur doit contenir {path}.");
  if (template.length > 200) throw userError("Le lien de l'éditeur est trop long (200 caractères au plus).");
  const scheme = template.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1].toLowerCase();
  if (!scheme || ['http', 'https', 'javascript', 'data', 'vbscript', 'file', 'blob', 'about'].includes(scheme)) {
    throw userError("Le lien de l'éditeur doit commencer par le protocole d'une application, par exemple zed:// ou windsurf://.");
  }
  return { kind: 'custom', template };
}
