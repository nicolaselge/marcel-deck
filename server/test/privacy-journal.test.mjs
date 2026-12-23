import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJournal, cleanEvent } from '../privacy/journal.mjs';

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'journal-'));

test('an event keeps only safe fields', () => {
  const e = cleanEvent({ type: 'masked', kinds: { email: 2, iban: 1 }, count: 3, tokens: ['Personne1', 'Personne1', 'a@masque.invalid'], value: 'jean@example.com', text: 'secret', who: 'claude' }, 5);
  assert.deepEqual(e, { at: 5, type: 'masked', kinds: { email: 2, iban: 1 }, count: 3, tokens: ['Personne1', 'a@masque.invalid'], who: 'claude' });
  assert.equal(cleanEvent({ type: 'bogus' }), null);
  assert.equal(cleanEvent(null), null);
});

test('the journal is written line by line, read back, and removed', () => {
  const d = dir();
  let t = 100;
  const j = createJournal({ dir: d, now: () => t++ });
  j.add('s-1', { type: 'seen', kinds: { email: 1 }, count: 1, value: 'jean@example.com' });
  j.add('s-1', { type: 'open', count: 15 });
  j.add('s-1', { type: 'nope' });
  j.add('s-2', { type: 'close' });
  const list = j.read('s-1');
  assert.deepEqual(list.map(e => e.type), ['seen', 'open']);
  assert.ok(!fs.readFileSync(path.join(d, 's-1.jsonl'), 'utf8').includes('jean@example.com'));
  assert.equal((fs.statSync(path.join(d, 's-1.jsonl')).mode & 0o777), 0o600);
  assert.equal(j.read('s-1', 1).length, 1);
  assert.deepEqual(j.read('unknown'), []);
  j.remove('s-1');
  assert.deepEqual(j.read('s-1'), []);
  assert.equal(j.read('s-2').length, 1);
  fs.rmSync(d, { recursive: true });
});

test('a tampered line does not break reading', () => {
  const d = dir();
  fs.writeFileSync(path.join(d, 'x.jsonl'), '{"type":"seen","at":1}\n{broken\n{"type":"close","at":2}\n');
  assert.deepEqual(createJournal({ dir: d }).read('x').map(e => e.type), ['seen', 'close']);
  fs.rmSync(d, { recursive: true });
});
