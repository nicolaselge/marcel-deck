// Tests of the names finder (local/names.mjs): which texts are looked at, what is kept, timeouts and pauses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { worthALook, cleanFound, createNameFinder, NER_MAX_CHARS } from '../local/names.mjs';

const PROSE = 'Bonjour, je suis Jean Dupont et j\'habite au 12 rue des Lilas à Lyon avec Marie Martin.';
const quiet = { log() {} };

test('worthALook: prose yes; code, numbers, short or lowercase text no', () => {
  assert.equal(worthALook(PROSE), true);
  assert.equal(worthALook('Jean Dupont'), false, 'under 12 characters... 11 chars');
  assert.equal(worthALook(''), false);
  assert.equal(worthALook(null), false);
  assert.equal(worthALook(42), false);
  assert.equal(worthALook('1234567890 1234567890 12345'), false, 'no capitalised word');
  assert.equal(worthALook('tout est en minuscules, sans aucune majuscule ici'), false);
  const code = 'function Foo(a, b) { const X = a + b; if (X > 1) { return Bar(X); } for (let i = 0; i < 3; i++) { run(); } }';
  assert.equal(worthALook(code), false, 'code');
  assert.equal(worthALook('Il a écrit : "Éric Léon est venu"'), true, 'accented capitals count');
});

test('cleanFound keeps only values present in the text', () => {
  const r = cleanFound(PROSE, ['Jean Dupont', 'Marie Martin', 'Inventé Personne', 'jean dupont'], 'person');
  assert.deepEqual(r, [{ value: 'Jean Dupont', kind: 'person' }, { value: 'Marie Martin', kind: 'person' }]);
});

test('cleanFound drops vault tokens and placeholders', () => {
  const text = 'Voir Personne3 et Adresse12 et Valeur7 puis a@masque.invalid et Jean Dupont.';
  assert.deepEqual(cleanFound(text, ['Personne3', 'Adresse12', 'Valeur7', 'a@masque.invalid', 'Jean Dupont'], 'person').map(x => x.value), ['Jean Dupont']);
  assert.deepEqual(cleanFound('Personne3', ['Personne3'], 'person'), []);
});

test('cleanFound: an address needs a digit; a person starts with a capital and is at most 5 words', () => {
  assert.deepEqual(cleanFound(PROSE, ['12 rue des Lilas', 'rue des Lilas', 'Lyon'], 'Adresse').map(x => x.value), ['12 rue des Lilas']);
  const t = 'chez jean et Anne Marie De La Cruz Sanchez et Éric';
  assert.deepEqual(cleanFound(t, ['jean', 'Anne Marie De La Cruz Sanchez', 'Éric'], 'person').map(x => x.value), ['Éric']);
});

test('cleanFound: length, letters, whitespace, non-arrays, junk entries', () => {
  assert.deepEqual(cleanFound('Al is here 123456', ['Al', '123456', 'x'.repeat(130)], 'person'), [], 'too short, no letter, too long');
  assert.deepEqual(cleanFound('Jean   Dupont est là', ['Jean   Dupont'], 'person').map(x => x.value), [], 'spaces are normalised, then it is no longer in the text');
  for (const bad of [null, undefined, 'Jean', 5, {}]) assert.deepEqual(cleanFound(PROSE, bad, 'person'), []);
  assert.deepEqual(cleanFound(PROSE, [null, undefined, 5, {}, ['x']], 'person'), []);
});

const reply = (people = [], addresses = []) => async () => ({ text: JSON.stringify({ people, addresses }) });

test('the finder returns the values, with their kind, and caches by text', async () => {
  let calls = 0, seen;
  const find = createNameFinder({ ask: async o => { calls++; seen = o; return reply(['Jean Dupont', 'Fantôme Inconnu'], ['12 rue des Lilas'])(); }, log: quiet });
  const r = await find(PROSE);
  assert.deepEqual(r, [{ value: 'Jean Dupont', kind: 'person' }, { value: '12 rue des Lilas', kind: 'Adresse' }]);
  assert.deepEqual(await find(PROSE), r);
  assert.equal(calls, 1, 'second call from the cache');
  assert.equal(seen.role, 'small');
  assert.equal(seen.temperature, 0);
  assert.ok(seen.signal);
  await find(PROSE + ' Autre texte.');
  assert.equal(calls, 2);
});

test('the finder only sees the start of a long text', async () => {
  let prompt;
  const find = createNameFinder({ ask: async o => { prompt = o.prompt; return { text: '{"people":[],"addresses":[]}' }; }, log: quiet });
  await find('Jean Dupont ' + 'a'.repeat(NER_MAX_CHARS * 2));
  assert.equal(prompt.length, NER_MAX_CHARS);
});

test('disabled, or not worth a look: no call, empty list', async () => {
  let calls = 0;
  const ask = async () => { calls++; return { text: '{}' }; };
  assert.deepEqual(await createNameFinder({ ask, enabled: () => false, log: quiet })(PROSE), []);
  assert.deepEqual(await createNameFinder({ ask, log: quiet })('tiny'), []);
  assert.deepEqual(await createNameFinder({ ask, log: quiet })('function Foo() { return 1; } if (a) { b = { c: 1 }; } x = y;'), []);
  assert.equal(calls, 0);
});

test('a model that never answers: [] within the timeout, and the request is aborted', async () => {
  let signal;
  const find = createNameFinder({ ask: o => { signal = o.signal; return new Promise(() => {}); }, timeoutMs: 40, log: quiet });
  const t0 = Date.now();
  assert.deepEqual(await find(PROSE), []);
  const ms = Date.now() - t0;
  assert.ok(ms >= 30 && ms < 1000, `took ${ms} ms`);
  assert.equal(signal.aborted, true);
});

test('an answer that is not JSON, or an error, gives [] and is not cached', async () => {
  let n = 0;
  const find = createNameFinder({ ask: async () => (n++ === 0 ? { text: 'oops' } : { text: '{"people":["Jean Dupont"],"addresses":[]}' }), log: quiet });
  assert.deepEqual(await find(PROSE), []);
  assert.deepEqual((await find(PROSE)).map(x => x.value), ['Jean Dupont']);
});

test('answers with wrong shapes never throw and never inject', async () => {
  for (const text of ['{"people":"Jean Dupont"}', '{"people":[1,null,{"a":1}],"addresses":5}', 'null', '[]', '{}']) {
    const find = createNameFinder({ ask: async () => ({ text }), log: quiet });
    assert.deepEqual(await find(PROSE), [], text);
  }
});

test('three failures in a row pause the finder; a success resets the count', async () => {
  let calls = 0, mode = 'fail';
  const find = createNameFinder({ ask: async () => { calls++; if (mode === 'fail') throw new Error('no model'); return { text: '{"people":["Jean Dupont"],"addresses":[]}' }; }, log: quiet });
  const t = i => `${PROSE} variante ${i}`;
  await find(t(1)); await find(t(2));
  mode = 'ok';
  assert.equal((await find(t(3))).length, 1, 'still working after two failures');
  mode = 'fail';
  await find(t(4)); await find(t(5));
  assert.equal(calls, 5);
  await find(t(6));   // third in a row: pause
  assert.equal(calls, 6);
  mode = 'ok';
  assert.deepEqual(await find(t(7)), [], 'paused');
  assert.equal(calls, 6, 'no call while paused');
});
