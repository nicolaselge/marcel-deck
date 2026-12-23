// Tests of the models store (local/store.mjs): index, settings, file modes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore, validId, localName } from '../local/store.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deck-lstore-'));
const entry = (id = 'm1', files = [{ path: 'sub/m1.gguf', size: 3, sha256: 'a'.repeat(64) }]) => ({ id, name: id, files });
const mode = p => fs.statSync(p).mode & 0o777;
const posix = process.platform !== 'win32';

test('validId and localName', () => {
  for (const id of ['a', 'qwen3.5-4b', 'hf-x--y-q4_k_m']) assert.equal(validId(id), true, id);
  for (const id of ['', '../x', 'a/b', 'A', '.a', 'a..b', 'a b', null, 'x'.repeat(121), 'a\\b']) assert.equal(validId(id), false, String(id));
  assert.equal(localName('dir/file.gguf'), 'file.gguf');
  for (const bad of ['a/.hidden', 'a/b c', '', 'a/..']) assert.throws(() => localName(bad), /refus/, bad);
});

test('add, get, list, used, remove', () => {
  const d = tmp();
  try {
    const s = createStore(d);
    assert.deepEqual(s.list(), {});
    assert.equal(s.used(), 0);
    const e = entry();
    fs.mkdirSync(s.dirOf('m1'), { recursive: true });
    fs.writeFileSync(path.join(s.dirOf('m1'), 'm1.gguf'), 'abc');
    fs.writeFileSync(path.join(s.dirOf('m1'), 'x.gguf.part'), 'zz');
    s.add(e);
    assert.equal(s.get('m1').entry.id, 'm1');
    assert.equal(s.get('m1').source, 'catalog');
    assert.equal(s.get('m1').verified, true);
    assert.equal(s.get('nope'), null);
    // the two files, the index and the settings folder content all count: at least the 5 bytes of the model files
    const used = s.used();
    assert.ok(used >= 5, 'installed files and partial downloads count');
    fs.writeFileSync(path.join(s.dirOf('m1'), 'more.part'), 'x'.repeat(1000));
    assert.equal(s.used(), used + 1000);
    assert.deepEqual(s.filesOf('m1', e), [path.join(s.root, 'm1', 'm1.gguf')]);
    // survives a restart
    assert.ok(createStore(d).get('m1'));
    s.remove('m1');
    assert.equal(s.get('m1'), null);
    assert.equal(fs.existsSync(s.dirOf('m1')), false);
    assert.equal(createStore(d).get('m1'), null);
    assert.equal(s.add({ ...entry('hf1'), verified: false }, { source: 'hf' }), undefined);
    assert.equal(s.get('hf1').verified, false);
    assert.equal(s.get('hf1').source, 'hf');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('an index entry whose files are gone is dropped at start', () => {
  const d = tmp();
  try {
    const s = createStore(d);
    fs.mkdirSync(s.dirOf('m1'), { recursive: true });
    fs.writeFileSync(path.join(s.dirOf('m1'), 'm1.gguf'), 'abc');
    s.add(entry());
    fs.rmSync(path.join(s.dirOf('m1'), 'm1.gguf'));
    assert.equal(createStore(d).get('m1'), null);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('dirOf and remove refuse a bad id (no path traversal)', () => {
  const d = tmp();
  try {
    const s = createStore(d);
    assert.throws(() => s.dirOf('../x'), /invalide/);
    assert.throws(() => s.remove('../../etc'), /invalide/);
    assert.ok(fs.existsSync(d));
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('a corrupt index file gives an empty store', () => {
  const d = tmp();
  try {
    fs.mkdirSync(path.join(d, 'models'), { recursive: true });
    fs.writeFileSync(path.join(d, 'models', 'models.json'), '{ nope');
    assert.deepEqual(createStore(d).list(), {});
    fs.writeFileSync(path.join(d, 'models', 'models.json'), JSON.stringify({ installed: 5 }));
    assert.deepEqual(createStore(d).list(), {});
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('settings defaults, including the three jobs on', () => {
  const d = tmp();
  try {
    const st = createStore(d).settings();
    assert.partialDeepStrictEqual?.(st.jobs, { drafts: true, privacy: true, search: true });
    for (const k of ['drafts', 'privacy', 'search']) assert.equal(st.jobs[k], true, k);
    assert.deepEqual(st.roles, {});
    assert.deepEqual(st.idle, { llm: 300, stt: 120 });
    assert.equal(st.mirror, '');
    assert.deepEqual(st.dictation, { lang: 'ui' });
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('saveSettings merges, persists, and keeps the other jobs', () => {
  const d = tmp();
  try {
    const s = createStore(d);
    s.saveSettings({ jobs: { search: false } });
    s.saveSettings({ roles: { chat: 'a' }, idle: { llm: 10 }, mirror: 'https://m.example.org' });
    s.saveSettings({ roles: { voice: 'w' } });
    const st = createStore(d).settings();
    assert.deepEqual([st.jobs.drafts, st.jobs.privacy, st.jobs.search], [true, true, false]);
    assert.deepEqual(st.roles, { chat: 'a', voice: 'w' });
    assert.deepEqual(st.idle, { llm: 10, stt: 120 });
    assert.equal(st.mirror, 'https://m.example.org');
    // a stored file without jobs still gets the defaults
    fs.writeFileSync(path.join(d, 'models', 'settings.json'), JSON.stringify({ jobs: { drafts: false } }));
    { const j = createStore(d).settings().jobs; assert.deepEqual([j.drafts, j.privacy, j.search], [false, true, true]); }
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('files are 0600 and the folder is 0700', { skip: !posix && 'no POSIX modes' }, () => {
  const d = tmp();
  try {
    const s = createStore(d);
    s.saveSettings({ mirror: '' });
    fs.mkdirSync(s.dirOf('m1'), { recursive: true });
    fs.writeFileSync(path.join(s.dirOf('m1'), 'm1.gguf'), 'abc');
    s.add(entry());
    assert.equal(mode(s.root), 0o700);
    assert.equal(mode(path.join(s.root, 'settings.json')), 0o600);
    assert.equal(mode(path.join(s.root, 'models.json')), 0o600);
    assert.equal(fs.existsSync(path.join(s.root, 'settings.json.tmp')), false);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
