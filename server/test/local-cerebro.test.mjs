// Tests of the hybrid brain search (cerebro.mjs search with `meaning`), notesOf, and the local counters (council.mjs noteLocal).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { write, search, notesOf } from '../cerebro.mjs';
import { noteLocal, month, flushCounters } from '../council.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deck-lcer-'));
const note = (titre, body, extra = {}) => ({ titre, branche: 'domaines/dev', body, ...extra });

function brain() {
  const d = tmp();
  const ids = {};
  for (let i = 1; i <= 6; i++) ids[`b${i}`] = write(d, 'o', note(`Budget report ${i}`, `The budget of project ${i} covers servers and licences.`)).id;
  ids.spend = write(d, 'o', note('Quarterly spending plan', 'Where the money goes: salaries, rent, hardware.')).id;
  ids.other = write(d, 'o', note('Garden notes', 'Tomatoes need sun.', { branche: 'lecons' })).id;
  return { d, ids };
}

test('search without meaning is unchanged: words only', () => {
  const { d, ids } = brain();
  const a = search(d, 'o', 'budget');
  assert.equal(a.length, 5);
  assert.ok(!a.some(n => n.id === ids.spend));
  assert.deepEqual(search(d, 'o', 'budget', undefined, {}), a);
  assert.deepEqual(search(d, 'o', 'budget', undefined, { meaning: [] }), a);
  assert.deepEqual(search(d, 'o', '   '), []);
  assert.deepEqual(search(d, 'o', 'zzzunknown'), []);
  fs.rmSync(d, { recursive: true, force: true });
});

test('search with meaning brings a note with no word in common into the top 5', () => {
  const { d, ids } = brain();
  const hits = search(d, 'o', 'budget', undefined, { meaning: [ids.spend] });
  assert.equal(hits.length, 5);
  assert.ok(hits.some(n => n.id === ids.spend), 'the spending plan comes up');
  assert.ok(hits.every(n => n.id && n.titre && n.branche && 'resume' in n));
  // the strongest word hit stays near the top
  assert.ok(hits.slice(0, 2).some(n => /^domaines\/dev\/budget-report/.test(n.id)));
  fs.rmSync(d, { recursive: true, force: true });
});

test('search with meaning: ids that are not notes of this search are ignored; empty query still answers by meaning', () => {
  const { d, ids } = brain();
  const base = search(d, 'o', 'budget');
  assert.deepEqual(search(d, 'o', 'budget', undefined, { meaning: ['nope/none', 'domaines/dev/ghost'] }).map(n => n.id).sort(), base.map(n => n.id).sort());
  assert.deepEqual(search(d, 'o', '', undefined, { meaning: [ids.spend] }).map(n => n.id), [ids.spend]);
  // another organization never sees these notes, even by id
  assert.deepEqual(search(d, 'other-org', 'budget', undefined, { meaning: [ids.spend] }), []);
  // a branch filter keeps the meaning hits inside the branch
  assert.ok(!search(d, 'o', 'budget', 'lecons', { meaning: [ids.spend] }).some(n => n.id === ids.spend));
  assert.ok(search(d, 'o', 'tomatoes', 'lecons', { meaning: [ids.other] }).some(n => n.id === ids.other));
  fs.rmSync(d, { recursive: true, force: true });
});

test('search with meaning does not duplicate a note found by both, and stays at 5 results', () => {
  const { d, ids } = brain();
  const hits = search(d, 'o', 'budget', undefined, { meaning: [ids.b3, ids.spend, ids.b1] });
  assert.equal(new Set(hits.map(n => n.id)).size, hits.length);
  assert.ok(hits.length <= 5);
  assert.ok(hits.slice(0, 3).some(n => n.id === ids.b3));
  fs.rmSync(d, { recursive: true, force: true });
});

test('notesOf lists the notes of one organization, optionally in a branch', () => {
  const { d, ids } = brain();
  assert.equal(notesOf(d, 'o').length, 8);
  assert.deepEqual(notesOf(d, 'o', 'lecons').map(n => n.id), [ids.other]);
  assert.equal(notesOf(d, 'o', 'domaines').length, 7, 'a parent branch includes its children');
  assert.deepEqual(notesOf(d, 'nobody'), []);
  fs.rmSync(d, { recursive: true, force: true });
});

test('council.noteLocal counts calls and tokens, ignores junk, and survives a flush', () => {
  const d = tmp();
  try {
    assert.deepEqual(month(d, 'o').local, { calls: 0, tokens: 0 });
    noteLocal(d, 'o', 120);
    noteLocal(d, 'o', 30.6);
    noteLocal(d, 'o', -5);
    noteLocal(d, 'o', 'abc');
    noteLocal(d, 'o');
    assert.deepEqual(month(d, 'o').local, { calls: 5, tokens: 151 });
    assert.deepEqual(month(d, 'p').local, { calls: 0, tokens: 0 }, 'per organization');
    flushCounters();
    const saved = JSON.parse(fs.readFileSync(path.join(d, 'cerebro', 'compteur.json'), 'utf8'));
    const m = Object.values(saved.o)[0];
    assert.deepEqual(m.local, { calls: 5, tokens: 151 });
    assert.equal(m.openrouter, 0, 'the paid counters are untouched');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
