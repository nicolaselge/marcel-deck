// Tests of the Cerebro network (lot G): shared notes, the map, the upkeep, export and import, the brain folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { write, read, search, forget, listAll, move, restore, brainMap, brainPolicy, upkeep, exportBundle, importBundle, countFiles, setRoot, rootOf } from '../cerebro.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deck-cerebro-g-'));

test('a shared note is seen by every organization; an org note only by its own', () => {
  const d = tmp();
  const c = write(d, 'a', { titre: 'Vitesse du son dans l’air', branche: 'domaines/science', body: '343 m/s à 20 °C.', commun: true });
  assert.equal(c.id, 'commun/domaines/science/vitesse-du-son-dans-l-air');
  write(d, 'a', { titre: 'Client X préfère le bleu', branche: 'decisions', body: 'Charte bleue.' });
  assert.ok(fs.existsSync(path.join(d, 'cerebro', 'commun', 'domaines', 'science', 'vitesse-du-son-dans-l-air.md')));
  assert.equal(search(d, 'b', 'vitesse son')[0]?.id, c.id);
  assert.equal(search(d, 'b', 'vitesse son')[0]?.commun, true);
  assert.equal(search(d, 'b', 'client bleu').length, 0);
  assert.equal(read(d, 'b', c.id).commun, true);
  assert.ok(listAll(d, 'b').notes.find(n => n.id === c.id)?.commun);
  // An update by id stays shared; the profil cannot be "commun".
  assert.equal(write(d, 'b', { id: c.id, titre: 'Vitesse du son dans l’air', body: '343 m/s.' }).id, c.id);
  assert.throws(() => read(d, 'a', 'commun/profil/x'));
});

test('move switches a note between the organization and the shared notes', () => {
  const d = tmp();
  const { id } = write(d, 'a', { titre: 'Technique de cache', branche: 'domaines/dev', body: 'ETag.' });
  const s = move(d, 'a', id, null, true);
  assert.equal(s.id, 'commun/domaines/dev/technique-de-cache');
  assert.ok(search(d, 'b', 'cache etag').length);
  const back = move(d, 'b', s.id, 'ressources', false);
  assert.equal(back.id, 'ressources/technique-de-cache');
  assert.equal(search(d, 'a', 'cache etag').length, 0);
  assert.equal(search(d, 'b', 'cache etag').length, 1);
});

test('a shared note goes to the shared trash and comes back shared', () => {
  const d = tmp();
  const { id } = write(d, 'a', { titre: 'Loi d’Ohm', branche: 'domaines/science', body: 'U = R·I', commun: true });
  forget(d, 'a', id, 'test');
  const t = listAll(d, 'b').trash;
  assert.equal(t.length, 1);
  assert.equal(t[0].noteId, id);
  assert.equal(restore(d, 'b', t[0].id).id, id);
});

test('brainMap counts the branches, lists the most read notes, and is empty without notes', () => {
  const d = tmp();
  assert.equal(brainMap(d, 'a'), '');
  const { id } = write(d, 'a', { titre: 'Choix de la base', branche: 'decisions', body: 'Postgres.' });
  write(d, 'a', { titre: 'Unité SI', branche: 'domaines/science', body: 'Mètre.', commun: true, confiance: 'faible' });
  read(d, 'a', id); read(d, 'a', id);
  const m = brainMap(d, 'a');
  assert.match(m, /decisions 1/);
  assert.match(m, /domaines\/science 1 \(1 shared\)/);
  assert.ok(m.indexOf(id) < m.indexOf('commun/domaines/science/unite-si'));
  assert.match(m, /1 note to check again/);
  assert.match(brainPolicy('', m), /Map of the brain/);
  assert.ok(!brainPolicy('', '').includes('Map of the brain'));
});

test('upkeep merges exact duplicates and empties trash older than 90 days', () => {
  const d = tmp();
  write(d, 'a', { titre: 'Note A', branche: 'lecons', body: 'Même texte.', tags: ['x'] });
  write(d, 'a', { titre: 'Note B', branche: 'lecons', body: 'Même  texte.', tags: ['y'] });
  write(d, 'a', { titre: 'Note C', branche: 'decisions', body: 'Même texte.' });   // another branch: kept
  const r = upkeep(d, 'a');
  assert.equal(r.merged, 1);
  const lecons = listAll(d, 'a').notes.filter(n => n.branche === 'lecons');
  assert.equal(lecons.length, 1);
  assert.deepEqual(lecons[0].tags.sort(), ['x', 'y']);
  assert.equal(listAll(d, 'a').notes.length, 2);
  assert.equal(upkeep(d, 'a', { now: Date.now() + 91 * 864e5 }).purged, 1);
  assert.equal(listAll(d, 'a').trash.length, 0);
});

test('export then import into another brain: created, then same; a newer text wins; secrets refused', () => {
  const a = tmp(), b = tmp();
  write(a, 'o', { titre: 'Préférence', branche: 'profil', body: 'Peu de texte.' });
  write(a, 'o', { titre: 'Fait', branche: 'domaines/science', body: 'g = 9,81 m/s²', commun: true });
  write(a, 'o', { titre: 'Projet', branche: 'decisions', body: 'Choix A.', tags: ['a'] });
  const bundle = JSON.parse(JSON.stringify(exportBundle(a, 'o')));
  assert.equal(bundle.notes.length, 3);
  assert.deepEqual(importBundle(b, 'p', bundle), { created: 3, updated: 0, same: 0, refused: 0 });
  assert.deepEqual(importBundle(b, 'p', bundle), { created: 0, updated: 0, same: 3, refused: 0 });
  assert.ok(search(b, 'p', 'projet choix').length, 'org notes land in the importing organization');
  // A newer version of one note, an older one of another, and a secret.
  const notes = bundle.notes.map(n => n.id === 'decisions/projet' ? { ...n, text: n.text.replace('Choix A.', 'Choix B.').replace(/maj: .*/, 'maj: 2999-01-01').replace('tags: [a]', 'tags: [b]') } : n);
  notes.push({ id: 'lecons/fuite', text: '---\ntitre: Fuite\nbranche: lecons\n---\ntoken: abcdefghijkl' });
  notes.push({ id: '../../etc/passwd', text: '---\ntitre: x\n---\ny' });
  const r = importBundle(b, 'p', { ...bundle, notes });
  assert.deepEqual(r, { created: 0, updated: 1, same: 2, refused: 2 });
  const n = read(b, 'p', 'decisions/projet');
  assert.equal(n.body, 'Choix B.');
  assert.deepEqual(n.tags.sort(), ['a', 'b']);
  assert.throws(() => importBundle(b, 'p', { notes: [] }), /Not a Cerebro export/);
});

test('setRoot moves the whole brain to another folder', () => {
  const d = tmp(), other = tmp();
  try {
    setRoot(other);
    assert.equal(rootOf(d), path.resolve(other));
    write(d, 'a', { titre: 'Ailleurs', branche: 'lecons', body: 'Dans le dossier choisi.' });
    assert.ok(fs.existsSync(path.join(other, 'orgs', 'a', 'lecons', 'ailleurs.md')));
    assert.ok(!fs.existsSync(path.join(d, 'cerebro')));
    assert.equal(countFiles(other), 1);
  } finally { setRoot(null); }
  assert.equal(rootOf(d), path.join(d, 'cerebro'));
});
