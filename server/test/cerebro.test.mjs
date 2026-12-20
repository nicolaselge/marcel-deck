// Tests of the Cerebro brain (cerebro.mjs): notes, search, isolation between organizations, secrets, paths, trash, index.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { write, read, readQuiet, search, forget, profileText, slugify, brainPolicy, listAll, move, restore, merge, purge, deleteFromTrash, emptyTrash, plain, importClaudeMemory } from '../cerebro.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deck-cerebro-'));
const note = (titre, body, extra = {}) => ({ titre, branche: 'domaines/dev', body, ...extra });

test('write creates, then updates the same id and keeps cree and tags', () => {
  const d = tmp();
  const a = write(d, 'a', note('Supabase — limites du plan gratuit', '500 Mo de base.', { tags: ['supabase'], source: 'https://supabase.com' }));
  assert.equal(a.action, 'created');
  assert.equal(a.id, 'domaines/dev/supabase-limites-du-plan-gratuit');
  const b = write(d, 'a', note('Supabase — limites du plan gratuit', 'Mise à jour.', { tags: ['coûts'] }));
  assert.equal(b.action, 'updated');
  assert.equal(b.id, a.id);
  const n = read(d, 'a', a.id);
  assert.equal(n.body, 'Mise à jour.');
  assert.deepEqual(n.tags, ['supabase', 'coûts']);
  assert.equal(n.source, 'https://supabase.com');
  assert.match(n.cree, /^\d{4}-\d\d-\d\d$/);
});

test('slugify strips accents and limits length', () => {
  assert.equal(slugify('Été — Ça va ?'), 'ete-ca-va');
  assert.ok(slugify('x'.repeat(200)).length <= 60);
  assert.equal(slugify('???'), 'note');
});

test('read counts views and rewrites the file', () => {
  const d = tmp();
  const { id } = write(d, 'a', note('Vues', 'texte'));
  assert.equal(read(d, 'a', id).vues, 1);
  assert.equal(read(d, 'a', id).vues, 2);
  assert.match(fs.readFileSync(path.join(d, 'cerebro/orgs/a/domaines/dev/vues.md'), 'utf8'), /vues: 2\n/);
  assert.throws(() => read(d, 'a', 'decisions/absente'), /No note/);
});

test('search ranks title over body, returns at most 5, and only lexical hits', () => {
  const d = tmp();
  write(d, 'a', note('Déploiement Vercel', 'Procédure courte.'));
  write(d, 'a', note('Autre sujet', 'On parle du déploiement ici, une fois.'));
  for (let i = 0; i < 6; i++) write(d, 'a', note('Bruit numéro ' + 'abcdefg'[i], 'déploiement partout ' + i));
  const r = search(d, 'a', 'déploiement');
  assert.equal(r.length, 5);
  assert.equal(r[0].titre, 'Déploiement Vercel');
  assert.deepEqual(Object.keys(r[0]).sort(), ['branche', 'confiance', 'id', 'maj', 'resume', 'titre']);
  assert.deepEqual(search(d, 'a', 'zzzzqq'), []);
  assert.deepEqual(search(d, 'a', 'a b'), []);   // 1-2 letter words are dropped
  assert.equal(search(d, 'a', 'déploiement', 'decisions').length, 0);
  assert.ok(search(d, 'a', 'déploiement', 'domaines').length > 0);
});

test('an organization never sees the notes of another, both see profil', () => {
  const d = tmp();
  write(d, 'a', note('Secret de famille A', 'savoir exclusif alpha'));
  write(d, 'b', note('Savoir de B', 'savoir exclusif beta'));
  write(d, 'a', { titre: 'Écrit en français', branche: 'profil', body: 'savoir commun gamma' });
  assert.deepEqual(search(d, 'a', 'beta'), []);
  assert.deepEqual(search(d, 'b', 'alpha'), []);
  assert.equal(search(d, 'a', 'alpha').length, 1);
  assert.equal(search(d, 'b', 'gamma')[0].branche, 'profil');
  assert.equal(search(d, 'a', 'gamma')[0].branche, 'profil');
  assert.throws(() => read(d, 'b', 'domaines/dev/secret-de-famille-a'), /No note/);
  assert.ok(fs.existsSync(path.join(d, 'cerebro/profil/ecrit-en-francais.md')));
});

test('write returns close notes: similar title, or related title with two shared tags', () => {
  const d = tmp();
  const a = write(d, 'a', note('Limites du plan Supabase', 'x', { tags: ['db', 'cout'] }));
  const b = write(d, 'a', note('Limites plan Supabase gratuit', 'y'));
  assert.deepEqual(b.proches, [{ id: a.id, titre: 'Limites du plan Supabase' }]);
  const c = write(d, 'a', note('Tout autre chose', 'z', { tags: ['db', 'cout'] }));
  assert.ok(!c.proches.some(p => p.id === a.id), 'two shared tags alone are not the same subject');
  const f = write(d, 'a', note('Supabase limites quotas mensuels', 'v', { tags: ['db', 'cout'] }));
  assert.ok(f.proches.some(p => p.id === a.id), 'related title + two shared tags');
  const e = write(d, 'a', note('Rien à voir ici', 'w', { tags: ['db'] }));
  assert.deepEqual(e.proches, []);
  assert.ok(!write(d, 'a', note('Limites du plan Supabase', 'again')).proches.some(p => p.id === a.id));
});

test('secrets are refused, in the body, title, source and tags', () => {
  const d = tmp();
  const bad = [
    'clé sk-ant-api03-abcdefghijklmnopqrstuvwx', 'sk-abcdefghijklmnopqrstuvwx', 'ghp_' + 'a'.repeat(30), 'github_pat_' + 'A1'.repeat(15),
    'AKIAABCDEFGHIJKLMNOP', 'xoxb-1234567890-abcdef', '-----BEGIN RSA PRIVATE KEY-----\nMIIE', 'eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0NTY3',
    'password: hunter22', 'Mot de passe = azerty123', 'token=abcdef1234', 'SECRET: s3cr3t!!',
  ];
  for (const s of bad) assert.throws(() => write(d, 'a', note('Titre', 'avant ' + s + ' après')), /secret/, s);
  assert.throws(() => write(d, 'a', note('Titre', 'ok', { source: 'password: hunter22' })), /secret/);
  assert.throws(() => write(d, 'a', note('token: abcdef1234', 'ok')), /secret/);
  write(d, 'a', note('Rotation', 'On change le mot de passe chaque mois.'));   // the word alone is fine
  assert.equal(fs.existsSync(path.join(d, 'cerebro/orgs/a/domaines/dev/titre.md')), false);
});

test('body over 4000 characters is refused', () => {
  const d = tmp();
  assert.throws(() => write(d, 'a', note('Long', 'x'.repeat(4001))), /too long/);
  write(d, 'a', note('Long', 'x'.repeat(4000)));
});

test('paths cannot leave the brain folder, branches are checked', () => {
  const d = tmp();
  for (const id of ['../../etc/passwd', 'profil/../../x', 'domaines/dev/../../../x', 'domaines/../x', '/etc/passwd', 'domaines/jeux/x', 'autre/x', 'decisions/a/b', 'decisions/..'])
    assert.throws(() => read(d, 'a', id), /Invalid note id/, id);
  assert.throws(() => read(d, '../b', 'decisions/x'), /Invalid organization/);
  assert.throws(() => write(d, 'a', { titre: 'T', branche: '../x', body: 'b' }), /Invalid branch/);
  assert.throws(() => write(d, 'a', { titre: 'T', branche: 'domaines/jeux', body: 'b' }), /Invalid branch/);
  assert.throws(() => write(d, 'a', note('T', 'b', { id: 'domaines/dev/../../../evil' })), /Invalid note id/);
  assert.throws(() => forget(d, 'a', '../../x', 'r'), /Invalid note id/);
  // a title full of dots and slashes only gives a plain slug
  const r = write(d, 'a', { titre: '../../évasion', branche: 'decisions', body: 'b' });
  assert.equal(r.id, 'decisions/evasion');
});

test('forget moves the note to .corbeille with the reason, and out of search', () => {
  const d = tmp();
  const { id } = write(d, 'a', note('Périmée', 'ancienne info unique'));
  const r = forget(d, 'a', id, 'faux depuis la v2');
  assert.deepEqual(search(d, 'a', 'ancienne'), []);
  assert.equal(fs.existsSync(path.join(d, 'cerebro/orgs/a/domaines/dev/perimee.md')), false);
  const trashed = fs.readFileSync(path.join(d, 'cerebro', r.trash), 'utf8');
  assert.match(trashed, /ancienne info unique/);
  assert.match(trashed, /faux depuis la v2/);
  assert.ok(r.trash.includes('.corbeille'));
  assert.throws(() => forget(d, 'a', id, 'again'), /No note/);
  // a profil note goes to the shared trash
  const p = write(d, 'a', { titre: 'Pref', branche: 'profil', body: 'x' });
  assert.ok(forget(d, 'a', p.id, 'r').trash.startsWith('profil/.corbeille'));
});

test('profileText orders by views, truncates, and is empty without notes', () => {
  const d = tmp();
  assert.equal(profileText(d), '');
  write(d, 'a', { titre: 'Peu lue', branche: 'profil', body: 'premier' });
  const b = write(d, 'a', { titre: 'Très lue', branche: 'profil', body: 'second' });
  read(d, 'a', b.id);
  const t = profileText(d);
  assert.ok(t.indexOf('Très lue') < t.indexOf('Peu lue'));
  assert.match(t, /## Très lue\nsecond/);
  assert.equal(profileText(d, 20).length, 20);
  write(d, 'a', note('Savoir', 'pas dans le profil'));
  assert.ok(!profileText(d).includes('Savoir'));
});

test('index.md is regenerated after write, read-then-write and forget', () => {
  const d = tmp(), idx = path.join(d, 'cerebro/orgs/a/index.md');
  const x = write(d, 'a', note('Un', 'a'));
  write(d, 'a', { titre: 'Deux', branche: 'decisions', body: 'b' });
  write(d, 'a', { titre: 'Trois', branche: 'decisions', body: 'c' });
  read(d, 'a', x.id);
  write(d, 'a', note('Quatre', 'd'));
  let text = fs.readFileSync(idx, 'utf8');
  assert.match(text, /- decisions : 2 notes/);
  assert.match(text, /- domaines\/dev : 2 notes/);
  assert.match(text, new RegExp(`- ${x.id} : Un \\(1 vue\\)`));
  forget(d, 'a', 'decisions/deux', 'test');
  text = fs.readFileSync(idx, 'utf8');
  assert.match(text, /- decisions : 1 note\n/);
  assert.ok(!fs.existsSync(path.join(d, 'cerebro/orgs/b/index.md')));
});

test('brainPolicy appends the profile only when there is one', () => {
  assert.ok(!brainPolicy('').includes('What the brain knows'));
  assert.ok(brainPolicy('## A\nb').endsWith('What the brain knows about the user:\n## A\nb'));
});

// ---------- Management (interface) ----------

test('readQuiet does not count a view', () => {
  const d = tmp();
  const { id } = write(d, 'a', note('Calme', 'texte'));
  assert.equal(readQuiet(d, 'a', id).vues, 0);
  assert.equal(readQuiet(d, 'a', id).vues, 0);
  assert.equal(read(d, 'a', id).vues, 1);
  assert.equal(readQuiet(d, 'a', id).vues, 1);
  assert.throws(() => readQuiet(d, 'a', '../x/y'), /Invalid note id/);
});

test('listAll: notes without body, links resolved, trash, close pairs, profile size', () => {
  const d = tmp();
  write(d, 'a', note('Supabase auth', 'Voir [[supabase-limites]] et [[decisions/choix-db]] et [[inconnue]] et [[supabase-auth]].', { tags: ['supabase', 'auth'] }));
  write(d, 'a', note('Supabase limites', 'rien', { tags: ['supabase', 'auth'] }));
  write(d, 'a', { titre: 'Choix db', branche: 'decisions', body: 'Postgres.' });
  write(d, 'a', { titre: 'Goût', branche: 'profil', body: 'x'.repeat(100) });
  write(d, 'b', note('Autre org', 'invisible'));
  forget(d, 'a', 'decisions/choix-db', 'périmée');
  write(d, 'a', { titre: 'Choix db', branche: 'decisions', body: 'Postgres.' });
  const r = listAll(d, 'a');
  assert.equal(r.notes.length, 4);
  assert.ok(r.notes.every(n => !('body' in n) && typeof n.resume === 'string'));
  assert.deepEqual(r.notes.find(n => n.titre === 'Supabase auth').liens.sort(), ['decisions/choix-db', 'domaines/dev/supabase-limites']);
  assert.deepEqual(r.proches, [{ a: 'domaines/dev/supabase-auth', b: 'domaines/dev/supabase-limites' }]);
  assert.equal(r.trash.length, 1);
  assert.equal(r.trash[0].raison, 'périmée');
  assert.equal(r.trash[0].noteId, 'decisions/choix-db');
  assert.equal(r.profil.max, 6000);
  assert.equal(r.profil.size, 100 + '## Goût\n'.length);
  assert.equal(listAll(d, 'b').notes.length, 2);
  assert.equal(listAll(d, 'b').trash.length, 0);
});

test('move changes the branch, keeps the content, avoids a clash', () => {
  const d = tmp();
  const { id } = write(d, 'a', note('Déplacée', 'texte', { tags: ['t'] }));
  const r = move(d, 'a', id, 'lecons');
  assert.equal(r.id, 'lecons/deplacee');
  assert.throws(() => readQuiet(d, 'a', id), /No note/);
  const n = readQuiet(d, 'a', r.id);
  assert.equal(n.branche, 'lecons');
  assert.equal(n.body, 'texte');
  assert.deepEqual(n.tags, ['t']);
  assert.equal(move(d, 'a', r.id, 'lecons').id, r.id);
  write(d, 'a', { titre: 'Déplacée', branche: 'decisions', body: 'autre' });
  assert.equal(move(d, 'a', 'decisions/deplacee', 'lecons').id, 'lecons/deplacee-2');
  assert.equal(move(d, 'a', 'lecons/deplacee-2', 'profil').id, 'profil/deplacee-2');
  assert.ok(fs.existsSync(path.join(d, 'cerebro/profil/deplacee-2.md')));
  assert.throws(() => move(d, 'a', r.id, '../evil'), /Invalid branch/);
  assert.throws(() => move(d, 'a', r.id, 'domaines/zzz'), /Invalid branch/);
});

test('restore puts a trashed note back (free id), delete and empty remove for good', () => {
  const d = tmp();
  const { id } = write(d, 'a', note('Revient', 'corps', { tags: ['x'] }));
  forget(d, 'a', id, 'test');
  const [e] = listAll(d, 'a').trash;
  const back = restore(d, 'a', e.id);
  assert.equal(back.id, id);
  const n = readQuiet(d, 'a', id);
  assert.equal(n.body, 'corps');
  assert.ok(!n.body.includes('Oubliée'));
  assert.equal(listAll(d, 'a').trash.length, 0);
  // The id is taken again: restored under another id.
  forget(d, 'a', id, 'encore');
  write(d, 'a', note('Revient', 'nouvelle'));
  assert.equal(restore(d, 'a', listAll(d, 'a').trash[0].id).id, id + '-2');
  // Delete one, then empty all.
  forget(d, 'a', id, 'un'); forget(d, 'a', id + '-2', 'deux');
  const t = listAll(d, 'a').trash;
  assert.equal(t.length, 2);
  deleteFromTrash(d, 'a', t[0].id);
  assert.equal(listAll(d, 'a').trash.length, 1);
  assert.throws(() => deleteFromTrash(d, 'a', t[0].id), /No such note/);
  assert.equal(emptyTrash(d, 'a').count, 1);
  assert.equal(listAll(d, 'a').trash.length, 0);
  for (const bad of ['../x', 'org/../../etc/passwd', 'org/a.b', 'zzz/a', '']) assert.throws(() => restore(d, 'a', bad), /Invalid trash id/);
});

test('trash of the shared profile is seen by every organization', () => {
  const d = tmp();
  write(d, 'a', { titre: 'Pref', branche: 'profil', body: 'x' });
  forget(d, 'a', 'profil/pref', 'test');
  assert.equal(listAll(d, 'b').trash[0].id.split('/')[0], 'profil');
  assert.equal(restore(d, 'b', listAll(d, 'b').trash[0].id).id, 'profil/pref');
});

test('merge appends the text, merges tags, keeps the best confidence, trashes the other', () => {
  const d = tmp();
  const a = write(d, 'a', note('Garde', 'texte A', { tags: ['a', 'c'], confiance: 'faible', a_verifier: false }));
  const b = write(d, 'a', note('Jette', 'texte B', { tags: ['b', 'c'], confiance: 'haute', a_verifier: true, source: 'src' }));
  read(d, 'a', b.id);
  const r = merge(d, 'a', a.id, b.id);
  assert.equal(r.id, a.id);
  const n = readQuiet(d, 'a', a.id);
  assert.match(n.body, /^texte A\n\n---\nJette\ntexte B$/);
  assert.deepEqual(n.tags, ['a', 'c', 'b']);
  assert.equal(n.confiance, 'haute');
  assert.equal(n.a_verifier, true);
  assert.equal(n.source, 'src');
  assert.equal(n.vues, 1);
  assert.throws(() => readQuiet(d, 'a', b.id), /No note/);
  const [e] = listAll(d, 'a').trash;
  assert.equal(e.raison, `fusionnée dans ${a.id}`);
  assert.throws(() => merge(d, 'a', a.id, a.id), /itself/);
  assert.throws(() => merge(d, 'a', a.id, 'decisions/absente'), /No note/);
  const big1 = write(d, 'a', note('Gros un', 'x'.repeat(3000))), big2 = write(d, 'a', note('Gros deux', 'y'.repeat(3000)));
  assert.throws(() => merge(d, 'a', big1.id, big2.id), /too long/);
  assert.equal(readQuiet(d, 'a', big2.id).body.length, 3000);
});

test('purge sends a branch to the trash and counts; domaines covers every domain', () => {
  const d = tmp();
  write(d, 'a', note('Un', 'a')); write(d, 'a', note('Deux', 'b'));
  write(d, 'a', { titre: 'Trois', branche: 'domaines/design', body: 'c' });
  write(d, 'a', { titre: 'Quatre', branche: 'lecons', body: 'd' });
  assert.equal(purge(d, 'a', 'domaines/dev'), 2);
  assert.equal(purge(d, 'a', 'domaines/dev'), 0);
  assert.equal(listAll(d, 'a').notes.length, 2);
  assert.equal(purge(d, 'a', 'domaines'), 1);
  assert.equal(listAll(d, 'a').trash.length, 3);
  assert.equal(purge(d, 'a', 'lecons'), 1);
  assert.throws(() => purge(d, 'a', '../..'), /Invalid branch/);
  assert.throws(() => purge(d, 'a', ''), /Invalid branch/);
});

test('the interface write path still refuses secrets', () => {
  const d = tmp();
  assert.throws(() => write(d, 'a', note('Clé', 'sk-ant-abcdefghijklmnopqrstuvwxyz')), /secret/);
  assert.equal(listAll(d, 'a').notes.length, 0);
});

test('write with replace sets tags and source as given; create refuses an existing note', () => {
  const d = tmp();
  const a = write(d, 'a', note('Formulaire', 'texte', { tags: ['un', 'deux'], source: 'src' }));
  write(d, 'a', { ...note('Formulaire', 'texte', { tags: ['deux'], source: '' }), id: a.id, replace: true });
  const n = readQuiet(d, 'a', a.id);
  assert.deepEqual(n.tags, ['deux']);
  assert.equal(n.source, '');
  // Without replace (a session), tags merge and the source stays.
  write(d, 'a', { ...note('Formulaire', 'texte', { tags: ['trois'] }), id: a.id });
  assert.deepEqual(readQuiet(d, 'a', a.id).tags, ['deux', 'trois']);
  assert.throws(() => write(d, 'a', { ...note('Formulaire', 'autre'), create: true }), /already exists/);
  assert.equal(write(d, 'a', { ...note('Nouvelle', 'autre'), create: true }).action, 'created');
});

test('plain: summaries carry no Markdown marks', () => {
  assert.equal(plain('# Titre\n- Court. **Important** : `code`, *x*, voir [[domaines/dev/csp-stricte]] et [doc](https://a.b).', 200),
    'Titre Court. Important : code, x, voir csp stricte et doc.');
  assert.equal(plain('a'.repeat(300), 160).length, 160);
});

test('importClaudeMemory: copies Claude Code memory notes once, by kind, and skips secrets', () => {
  const d = tmp(), mem = tmp();
  fs.writeFileSync(path.join(mem, 'MEMORY.md'), '- [A](a.md) — index, not a note\n');
  fs.writeFileSync(path.join(mem, 'reponses-courtes.md'), '---\nname: reponses-courtes\ndescription: Réponses courtes et en français\nmetadata:\n  type: feedback\n---\n\nRépondre court.\n\n**Why:** lit sur mobile.\n');
  fs.writeFileSync(path.join(mem, 'projet-x.md'), '---\nname: projet-x\ndescription: Projet X livré le 2027-01-15\ntype: project\n---\nLivraison le 2027-01-15.\n');
  fs.writeFileSync(path.join(mem, 'tableau.md'), '---\nname: tableau\ndescription: Tableau de bord Grafana\nmetadata:\n  type: reference\n---\nhttps://grafana.example/d/abc\n');
  fs.writeFileSync(path.join(mem, 'cle.md'), '---\nname: cle\ndescription: Clé\ntype: reference\n---\nsk-ant-api03-' + 'a'.repeat(40) + '\n');
  const r = importClaudeMemory(d, 'a', mem);
  assert.deepEqual(r, { imported: 3, skipped: 1 });
  const p = read(d, 'a', 'profil/reponses-courtes');
  assert.equal(p.titre, 'Réponses courtes et en français');
  assert.ok(p.tags.includes('memoire-claude') && p.tags.includes('feedback'));
  assert.match(p.body, /Répondre court/);
  assert.ok(readQuiet(d, 'a', 'decisions/projet-x'));
  assert.ok(readQuiet(d, 'a', 'ressources/tableau'));
  assert.throws(() => readQuiet(d, 'a', 'ressources/cle'));
  assert.match(profileText(d), /Répondre court/);
  // Same files: nothing to do. A changed file is copied again.
  assert.deepEqual(importClaudeMemory(d, 'a', mem), { imported: 0, skipped: 0 });
  const f = path.join(mem, 'projet-x.md');
  fs.writeFileSync(f, '---\nname: projet-x\ndescription: Projet X livré le 2027-02-01\ntype: project\n---\nLivraison repoussée.\n');
  fs.utimesSync(f, new Date(), new Date(Date.now() + 5000));
  assert.deepEqual(importClaudeMemory(d, 'a', mem), { imported: 1, skipped: 0 });
  assert.match(read(d, 'a', 'decisions/projet-x').body, /repoussée/);
  // No folder: nothing, no error.
  assert.deepEqual(importClaudeMemory(d, 'a', path.join(mem, 'absent')), { imported: 0, skipped: 0 });
});
