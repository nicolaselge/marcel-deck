// The models on disk: <data>/models/<id>/<file>, and an index (models.json) of what is installed.
// A model is in the index only after every one of its files was checked (size and SHA-256).

import fs from 'node:fs';
import path from 'node:path';

const ID = /^[a-z0-9][a-z0-9._-]{0,119}$/;
export const validId = id => typeof id === 'string' && ID.test(id) && !id.includes('..');
/** The name of a file on disk: the last part of its path in the repository, letters, digits, dot, dash, underscore. */
export const localName = p => { const n = String(p).split('/').pop(); if (!/^[\w.-]{1,200}$/.test(n) || n.startsWith('.')) throw new Error(`Nom de fichier refusé : ${n}`); return n; };

export function createStore(dataDir) {
  const root = path.join(dataDir, 'models');
  const indexFile = path.join(root, 'models.json');
  const settingsFile = path.join(root, 'settings.json');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(root, 0o700); } catch { /* a system without modes */ }

  const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
  const writeJson = (f, v) => { const tmp = f + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(v, null, 1), { mode: 0o600 }); fs.renameSync(tmp, f); };
  let index = readJson(indexFile, { installed: {} });
  if (!index.installed || typeof index.installed !== 'object') index = { installed: {} };

  const dirOf = id => { if (!validId(id)) throw new Error('Identifiant de modèle invalide.'); return path.join(root, id); };
  const filesOf = (id, entry) => entry.files.map(f => path.join(dirOf(id), localName(f.path)));

  // An index entry whose files are gone (deleted by hand) is dropped.
  for (const [id, m] of Object.entries(index.installed)) {
    try { if (!filesOf(id, m.entry).every(f => fs.existsSync(f))) delete index.installed[id]; } catch { delete index.installed[id]; }
  }

  const settings = { roles: {}, idle: { llm: 300, stt: 120 }, mirror: '', dictation: { lang: 'ui' }, ...readJson(settingsFile, {}) };
  // Jobs the local model takes over when it is installed: drafts (reports, commit messages), names in free text (privacy), the brain search.
  settings.jobs = { drafts: true, privacy: true, search: true, longOutput: false, ...(settings.jobs || {}) };

  return {
    root, dirOf, filesOf,
    /** The installed models: { id: { entry, installedAt, verified, source } }. */
    list: () => index.installed,
    get: id => index.installed[id] || null,
    add(entry, { source = 'catalog' } = {}) {
      index.installed[entry.id] = { entry, installedAt: new Date().toISOString(), verified: entry.verified !== false, source };
      writeJson(indexFile, index);
    },
    /** Removes the files and the folder of a model. */
    remove(id) {
      const dir = dirOf(id);
      delete index.installed[id];
      writeJson(indexFile, index);
      fs.rmSync(dir, { recursive: true, force: true });
    },
    /** Bytes used by the models folder (installed files and partial downloads). */
    used() {
      let n = 0;
      const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else { try { n += fs.statSync(p).size; } catch { /* gone */ } } } };
      try { walk(root); } catch { /* empty */ }
      return n;
    },
    settings: () => settings,
    saveSettings(patch) {
      if (patch.roles) settings.roles = { ...settings.roles, ...patch.roles };
      if (patch.idle) settings.idle = { ...settings.idle, ...patch.idle };
      if (patch.dictation) settings.dictation = { ...settings.dictation, ...patch.dictation };
      if (typeof patch.mirror === 'string') settings.mirror = patch.mirror;
      if (patch.jobs) settings.jobs = { ...settings.jobs, ...patch.jobs };
      writeJson(settingsFile, settings);
      return settings;
    },
  };
}
