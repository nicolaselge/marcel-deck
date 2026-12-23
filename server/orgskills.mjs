// Skills of an organization: found in the Claude config folders, copied into DATA_DIR/org-plugins/<orgId>/, and loaded
// as a local plugin by every session of the organization. A copy no longer depends on the Claude account it came from.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { userError } from './git.mjs';

export const MAX_FILES = 500;
export const MAX_BYTES = 20 * 1024 * 1024;
const MAX_DEPTH = 3;
const SKIP_DIRS = new Set(['.trash', 'node_modules']);
const SECRET_NAME = /^(\.env(\..*)?|.*\.pem|.*\.key|credentials.*\.json|id_rsa.*)$/i;

export const pluginDir = (dataDir, orgId) => path.join(dataDir, 'org-plugins', String(orgId).replace(/[^\w-]/g, ''));
export const slugOf = name => String(name || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

/** Reads name and description from the front matter of a SKILL.md (single line, quoted, or block scalar). */
export function parseSkillFile(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8').slice(0, 20000); } catch { return {}; }
  const m = text.replace(/^﻿/, '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const lines = m[1].split(/\r?\n/), out = {};
  for (let i = 0; i < lines.length; i++) {
    const k = lines[i].match(/^(name|description):\s*(.*)$/);
    if (!k) continue;
    let v = k[2].trim();
    if (/^[>|][+-]?$/.test(v)) {
      const parts = [];
      while (i + 1 < lines.length && /^\s+\S|^\s*$/.test(lines[i + 1])) parts.push(lines[++i].trim());
      v = parts.join(' ');
    } else {
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) v += ' ' + lines[++i].trim();
      if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    }
    out[k[1]] = v.replace(/\s+/g, ' ').trim();
  }
  return out;
}

/**
 * Lists the files of a skill folder, refusing what must not be copied. Symlinks are never followed.
 * Returns [{ rel, abs, size }] sorted by path.
 */
export function scanSkill(dir) {
  const files = [];
  let bytes = 0;
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, e.name), r = rel ? rel + '/' + e.name : e.name;
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) throw userError('Cette skill contient un lien symbolique : {file}', { file: r });
      if (st.isDirectory()) { walk(abs, r); continue; }
      if (!st.isFile()) continue;
      if (SECRET_NAME.test(e.name)) throw userError('Cette skill contient un fichier secret : {file}', { file: r });
      files.push({ rel: r, abs, size: st.size });
      bytes += st.size;
      if (files.length > MAX_FILES) throw userError('Cette skill est trop grosse : plus de {n} fichiers.', { n: MAX_FILES });
      if (bytes > MAX_BYTES) throw userError('Cette skill est trop grosse : plus de {n} Mo.', { n: MAX_BYTES / 1024 / 1024 });
    }
  };
  walk(dir, '');
  return files.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

/** sha256 over the relative paths and the contents, so a change at the source can be detected. */
export function hashSkill(dir, files = scanSkill(dir)) {
  const h = crypto.createHash('sha256');
  for (const f of files) { h.update(f.rel + '\0'); h.update(fs.readFileSync(f.abs)); h.update('\0'); }
  return h.digest('hex');
}

/** Describes the skill folder at `dir` (must hold SKILL.md). Throws a user error when it does not. */
export function describeSkill(dir, origin = '') {
  let abs;
  try { abs = fs.realpathSync(dir); } catch { throw userError('Dossier introuvable : {path}', { path: dir }); }
  if (!fs.statSync(abs).isDirectory()) throw userError('Dossier introuvable : {path}', { path: dir });
  const file = path.join(abs, 'SKILL.md');
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw userError("Ce dossier ne contient pas de fichier SKILL.md : {path}", { path: abs });
  const fm = parseSkillFile(file);
  const name = fm.name || path.basename(abs);
  return { name, description: (fm.description || '').slice(0, 300), source: abs, origin };
}

/**
 * Finds the skills in the given roots [{ dir, origin }]. A skill is a folder with a SKILL.md, up to 3 levels under
 * a root. .trash, node_modules and dot-folders are skipped; symlinks are not followed. A source seen twice is listed once.
 */
export function discover(roots) {
  const found = [], seen = new Set();
  const visit = (dir, origin, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      const sub = path.join(dir, e.name);
      if (fs.existsSync(path.join(sub, 'SKILL.md'))) {
        let real; try { real = fs.realpathSync(sub); } catch { continue; }
        if (seen.has(real)) continue;
        seen.add(real);
        let info; try { info = describeSkill(real, origin); } catch { continue; }
        let hash = ''; try { hash = hashSkill(real); } catch { /* refused: listed anyway, adding it explains why */ }
        found.push({ ...info, hash });
      } else if (depth < MAX_DEPTH) visit(sub, origin, depth + 1);
    }
  };
  for (const r of roots) if (r?.dir) visit(r.dir, r.origin, 1);
  return found.sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source));
}

/** The folders to look in: ~/.claude/skills, then the skills folder of each organization's configDir. */
export function skillRoots(home, orgs) {
  const roots = [{ dir: path.join(home, '.claude', 'skills'), origin: '~/.claude' }];
  for (const o of orgs) if (o.configDir) roots.push({ dir: path.join(o.configDir, 'skills'), origin: o.name });
  return roots;
}

function writeManifest(root) {
  const dir = path.join(root, '.claude-plugin');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ name: 'organisation', version: '1.0.0', description: 'Skills added to this organization in Marcel Deck.' }, null, 2) + '\n', { mode: 0o600 });
}

function copyInto(dest, files) {
  const tmp = dest + '.tmp-' + process.pid + '-' + Date.now();
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    for (const f of files) {
      const to = path.join(tmp, f.rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(f.abs, to);
    }
    if (!files.length) fs.mkdirSync(tmp, { recursive: true });
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(tmp, dest);
  } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
}

/** Adds the skill at `source` to the organization (copy + record in org.skills). The caller saves the settings. */
export function addSkill(dataDir, org, source) {
  const info = describeSkill(source);
  const slug = slugOf(info.name);
  if (!slug) throw userError('Cette skill n\'a pas de nom utilisable.');
  org.skills ||= [];
  const clash = org.skills.find(s => s.slug === slug);
  if (clash) throw userError(clash.source === info.source ? 'Cette skill est déjà ajoutée.' : 'Une autre skill ajoutée porte déjà le nom « {name} ».', { name: info.name });
  const files = scanSkill(info.source), hash = hashSkill(info.source, files);
  const root = pluginDir(dataDir, org.id);
  fs.mkdirSync(path.join(root, 'skills'), { recursive: true });
  copyInto(path.join(root, 'skills', slug), files);
  writeManifest(root);
  const entry = { name: info.name, slug, description: info.description, source: info.source, hash, addedAt: new Date().toISOString() };
  org.skills.push(entry);
  return entry;
}

const entryOf = (org, slug) => {
  const e = (org.skills || []).find(s => s.slug === slug);
  if (!e) throw new Error('Unknown skill');
  return e;
};

/** Copies the skill again from its source. */
export function updateSkill(dataDir, org, slug) {
  const e = entryOf(org, slug);
  let info;
  try { info = describeSkill(e.source); } catch { throw userError('La source de cette skill est introuvable.'); }
  const files = scanSkill(info.source), hash = hashSkill(info.source, files);
  const root = pluginDir(dataDir, org.id);
  copyInto(path.join(root, 'skills', e.slug), files);
  writeManifest(root);
  Object.assign(e, { description: info.description, hash });
  return e;
}

/** Removes the copy and the record. */
export function removeSkill(dataDir, org, slug) {
  const e = entryOf(org, slug);
  const root = pluginDir(dataDir, org.id);
  fs.rmSync(path.join(root, 'skills', e.slug), { recursive: true, force: true });
  org.skills = org.skills.filter(s => s !== e);
  if (!org.skills.length) { delete org.skills; fs.rmSync(root, { recursive: true, force: true }); }
}

/** The added skills with sourceChanged / sourceMissing, and the discovered ones that are not added yet. */
export function listSkills(org, found) {
  const added = (org.skills || []).map(e => {
    let sourceMissing = false, sourceChanged = false;
    try {
      const info = describeSkill(e.source);
      sourceChanged = hashSkill(info.source) !== e.hash;
    } catch (err) { if (err.key === 'Dossier introuvable : {path}' || err.key?.startsWith('Ce dossier ne contient')) sourceMissing = true; else sourceChanged = true; }
    return { ...e, origin: found.find(f => f.source === e.source)?.origin || '', sourceChanged, sourceMissing };
  });
  const have = new Set((org.skills || []).map(s => s.source));
  return { added, available: found.filter(f => !have.has(f.source)) };
}

/** The plugin folder to load in a session of this organization, or null. */
export function pluginFor(dataDir, org) {
  if (!org.skills?.length) return null;
  const dir = pluginDir(dataDir, org.id);
  return fs.existsSync(path.join(dir, '.claude-plugin', 'plugin.json')) ? dir : null;
}
