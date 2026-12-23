// Tests of the search by meaning (local/semantic.mjs) with a fake local service whose vectors count words.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBrainVectors, noteText, dot } from '../local/semantic.mjs';

const posix = process.platform !== 'win32';
const VOCAB = ['apple', 'pear', 'car', 'engine', 'sky', 'sea', 'tax', 'money', 'garden', 'oil'];
const vecOf = text => { const w = String(text).toLowerCase().match(/[a-z]+/g) || []; return VOCAB.map(v => w.filter(x => x === v).length); };
const note = (id, titre, body, tags = []) => ({ id, titre, body, tags });

function setup(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-lsem-'));
  const st = { model: 'm1', on: true, allowed: true, embeds: 0, texts: [], notes: [] };
  const local = {
    jobOn: () => st.on, backgroundAllowed: async () => st.allowed,
    embed: async texts => { st.embeds++; st.texts.push(...texts); if (st.fail) throw new Error('down'); return { model: st.model, vectors: texts.map(vecOf) }; },
  };
  const bv = createBrainVectors({ dataDir: dir, local, notesOf: () => st.notes, log: { log() {} }, ...over });
  return { dir, st, bv, file: path.join(dir, 'cerebro', 'vectors', 'org.json'), clean: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const NOTES = () => [note('a', 'Fruit', 'apple pear'), note('b', 'Motors', 'car engine oil'), note('c', 'Weather', 'sky sea'), note('d', 'Fruit basket', 'apple pear garden')];

test('dot and noteText', () => {
  assert.equal(dot([1, 2, 3], [4, 5, 6]), 32);
  assert.equal(dot([1, 2], [1]), 1, 'the shorter length wins');
  assert.equal(noteText({ titre: 'T', tags: ['x', 'y'], body: 'B' }), 'T\nx, y\nB');
  assert.equal(noteText({ titre: 'T', body: 'x'.repeat(5000) }).length, 2400);
});

test('nearest ranks the right note first and drops what is not close', async () => {
  const s = setup();
  try {
    s.st.notes = NOTES();
    const hits = await s.bv.nearest('org', 'apple pear');
    assert.equal(hits[0].id, 'a');
    assert.ok(hits.every(h => h.sim >= 0.3));
    assert.ok(!hits.some(h => h.id === 'b' || h.id === 'c'), 'unrelated notes are not returned');
    const engine = await s.bv.nearest('org', 'engine');
    assert.deepEqual(engine.map(h => h.id), ['b']);
    assert.deepEqual(await s.bv.nearest('org', 'tax money'), [], 'nothing close: empty');
  } finally { s.clean(); }
});

test('a search keeps only the hits close to the best one; duplicates search does not', async () => {
  const s = setup();
  try {
    s.st.notes = [note('x', 'One', 'apple'), note('y', 'Two', 'apple pear car engine sky')];
    const q = await s.bv.nearest('org', 'apple');
    assert.deepEqual(q.map(h => h.id), ['x'], 'y is far below the best');
    const raw = await s.bv.nearest('org', 'apple', { query: false, min: 0.3 });
    assert.deepEqual(raw.map(h => h.id), ['x', 'y']);
  } finally { s.clean(); }
});

test('the query instruction is added to the question, not to the notes', async () => {
  const s = setup();
  try {
    s.st.notes = [note('a', 'Fruit', 'apple')];
    await s.bv.nearest('org', 'apple');
    assert.ok(s.st.texts.some(t => t.startsWith('Instruct:') && t.endsWith('apple')));
    assert.ok(s.st.texts.includes(noteText(s.st.notes[0])));
  } finally { s.clean(); }
});

test('duplicates finds a near-identical note, not itself, not a different one', async () => {
  const s = setup();
  try {
    const a = note('a', 'Fruit', 'apple pear garden'), twin = note('twin', 'Fruit', 'apple pear garden'), other = note('o', 'Motors', 'car engine');
    s.st.notes = [a, twin, other, note('close', 'Fruit', 'apple pear garden sky sea car engine')];
    const d = await s.bv.duplicates('org', a);
    assert.deepEqual(d.map(x => x.id), ['twin']);
    assert.equal(d[0].titre, 'Fruit');
    assert.equal(d[0].sim, 1);
    assert.deepEqual(await s.bv.duplicates('org', note('new', 'Taxes', 'tax money')), []);
  } finally { s.clean(); }
});

test('the vectors file is 0600 in a 0700 folder, holds the model, and is reloaded', { skip: !posix }, async () => {
  const s = setup();
  try {
    s.st.notes = NOTES();
    await s.bv.nearest('org', 'apple');
    assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(s.file)).mode & 0o077, 0);
    const j = JSON.parse(fs.readFileSync(s.file, 'utf8'));
    assert.equal(j.model, 'm1');
    assert.deepEqual(Object.keys(j.notes).sort(), ['a', 'b', 'c', 'd']);
    // a new service on the same folder does not embed the notes again
    const s2 = setup({ dataDir: s.dir });
    s2.st.notes = NOTES();
    await s2.bv.nearest('org', 'apple');
    assert.equal(s2.st.texts.filter(t => !t.startsWith('Instruct')).length, 0, 'no note re-embedded');
    s2.clean();
    // a changed note is embedded again, a deleted note is dropped
    s.st.notes = [note('a', 'Fruit', 'apple pear changed'), ...NOTES().slice(1, 3)];
    assert.equal(await s.bv.index('org', s.st.notes), 1);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(s.file, 'utf8')).notes).sort(), ['a', 'b', 'c']);
    assert.ok(!fs.existsSync(s.file + '.tmp'));
  } finally { s.clean(); }
});

test('jobOn false gives [] and never calls the model', async () => {
  const s = setup();
  try {
    s.st.notes = NOTES(); s.st.on = false;
    assert.deepEqual(await s.bv.nearest('org', 'apple'), []);
    assert.deepEqual(await s.bv.duplicates('org', NOTES()[0]), []);
    assert.equal(s.st.embeds, 0);
  } finally { s.clean(); }
});

test('an embedding model that is down gives [] and not an error', async () => {
  const s = setup();
  try { s.st.notes = NOTES(); s.st.fail = true; assert.deepEqual(await s.bv.nearest('org', 'apple'), []); } finally { s.clean(); }
});

test('index(background) stops when the machine needs its resources', async () => {
  const s = setup();
  try {
    s.st.notes = NOTES(); s.st.allowed = false;
    assert.equal(await s.bv.index('org', s.st.notes), 0);
    assert.equal(s.st.embeds, 0);
    assert.equal(await s.bv.index('org', s.st.notes, { background: false }), 4);
  } finally { s.clean(); }
});

test('changing the model id resets the vectors: changed notes are re-embedded with the new model only', async () => {
  const s = setup();
  try {
    s.st.notes = NOTES();
    await s.bv.index('org', s.st.notes);
    s.st.model = 'm2';
    s.st.notes[0] = note('a', 'Fruit', 'apple pear and more');
    await s.bv.index('org', s.st.notes);
    const j = JSON.parse(fs.readFileSync(s.file, 'utf8'));
    assert.equal(j.model, 'm2');
    assert.deepEqual(Object.keys(j.notes), ['a'], 'the vectors of the old model are gone');
  } finally { s.clean(); }
});

test('after a model change with unchanged notes, search works again (old vectors re-made)', async () => {
  const s = setup();
  try {
    s.st.notes = NOTES();
    assert.equal((await s.bv.nearest('org', 'apple pear'))[0].id, 'a');
    s.st.model = 'm2';
    const hits = await s.bv.nearest('org', 'apple pear');
    assert.equal(hits[0]?.id, 'a');
  } finally { s.clean(); }
});

test('forget removes the vectors and the file', async () => {
  const s = setup();
  try { s.st.notes = NOTES(); await s.bv.nearest('org', 'apple'); s.bv.forget('org'); assert.equal(fs.existsSync(s.file), false); } finally { s.clean(); }
});
