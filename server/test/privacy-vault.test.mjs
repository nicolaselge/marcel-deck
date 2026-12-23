import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVault, detect } from '../privacy/index.mjs';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vault-')), 'sub', 'vault.bin');

test('same value gives the same token, normalised', () => {
  const v = createVault();
  assert.equal(v.tokenFor('email', 'Jean@Dupont.fr'), v.tokenFor('email', ' jean@dupont.fr '));
  assert.equal(v.tokenFor('person', 'Jean Dupont'), v.tokenFor('person', 'DUPONT Jean'));
  assert.equal(v.tokenFor('person', 'Jean Dupont'), v.tokenFor('person', 'jean  dupont'));
  assert.notEqual(v.tokenFor('person', 'Jean Dupont'), v.tokenFor('person', 'Marie Dupont'));
  assert.equal(v.tokenFor('phone', '06 12 34 56 78'), v.tokenFor('phone', '+33 6 12 34 56 78'));
  assert.equal(v.tokenFor('phone', '06 12 34 56 78'), v.tokenFor('phone', '06.12.34.56.78'));
  assert.equal(v.tokenFor('iban', 'FR76 3000 6000 0112 3456 7890 189'), v.tokenFor('iban', 'FR7630006000011234567890189'));
  assert.equal(v.tokenFor('birthdate', '12/03/1985'), v.tokenFor('birthdate', '1985-03-12'));
  assert.equal(v.tokenFor('Client', 'Acme'), v.tokenFor('Client', 'ACME'));
});

test('token formats', () => {
  const v = createVault();
  for (let i = 0; i < 16; i++) v.tokenFor('person', `Jean Nom${i}`);
  assert.equal(v.tokenFor('person', 'Jean Nom0'), 'Personne1');
  assert.equal(v.tokenFor('person', 'Jean Nom15'), 'Personne16');
  const w = createVault();
  const t = {};
  for (let i = 1; i <= 17; i++) for (const k of ['email', 'phone', 'iban', 'card', 'nir', 'siren', 'siret', 'birthdate', 'Client', 'dictionary']) t[k] = w.tokenFor(k, `v${k}${i}`);
  assert.equal(t.email, 'personne17@masque.invalid');
  assert.equal(t.phone, '06 39 98 00 17');
  assert.equal(t.iban, 'FR00 MASQ UE00 0000 0000 0017');
  assert.equal(t.card, '0000 0000 0000 0017');
  assert.equal(t.nir, '0 00 00 00 000 017 00');
  assert.equal(t.siren, '000 000 017');
  assert.equal(t.siret, '000 001 017 00017');
  assert.equal(t.birthdate, '1900-01-17');
  assert.equal(t.Client, 'Client17');
  assert.equal(t.dictionary, 'Valeur17');
});

test('tokens are not detected again (a phone token looks like a phone: the redaction skips it by checking the vault)', () => {
  const v = createVault();
  const all = [];
  for (let i = 1; i <= 300; i++) for (const k of ['email', 'phone', 'iban', 'card', 'nir', 'siren', 'siret', 'birthdate', 'person']) all.push(v.tokenFor(k, `x${k}${i}`));
  const text = all.join('\nSIREN ');
  assert.ok(all.filter(x => /^06 39 98/.test(x)).every(x => v.has(x)));
  assert.deepEqual(detect(text, { kinds: ['iban', 'card', 'nir', 'siren', 'siret', 'person', 'birthdate'] }).map(s => s.value).filter(x => !x.includes('@')), []);
});

test('tokens are unique and reveal gives the value back', () => {
  const v = createVault();
  const toks = new Set();
  for (let i = 0; i < 500; i++) toks.add(v.tokenFor('email', `a${i}@b.fr`));
  assert.equal(toks.size, 500);
  assert.equal(v.reveal(v.tokenFor('email', 'Zed@Mail.fr')), 'Zed@Mail.fr');
  assert.equal(v.reveal('nope'), undefined);
  const list = v.tokens();
  assert.equal(list.length, 501);
  assert.deepEqual(Object.keys(list[0]).sort(), ['at', 'kind', 'token', 'value']);
});

test('encrypted file: no plaintext, reload, wrong key, mode, destroy', () => {
  const file = tmp(), key = crypto.randomBytes(32);
  const v = createVault({ key, file });
  const secret = 'marie.curie@radium.fr';
  const tok = v.tokenFor('email', secret);
  v.tokenFor('person', 'Pierre Dupondt');
  v.flush();
  const raw = fs.readFileSync(file);
  assert.ok(!raw.includes(secret) && !raw.includes('Dupondt') && !raw.includes('radium'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['vault.bin']);   // no temp file left

  const again = createVault({ key, file });
  assert.equal(again.reveal(tok), secret);
  assert.equal(again.tokenFor('email', secret), tok);
  assert.equal(again.tokenFor('email', 'new@x.fr'), 'personne2@masque.invalid');   // counters survive

  assert.throws(() => createVault({ key: crypto.randomBytes(32), file }), /wrong key/);
  assert.throws(() => createVault({ file }), /32-byte key/);
  const bad = Buffer.from(raw); bad[bad.length - 1] ^= 1;
  fs.writeFileSync(file, bad);
  assert.throws(() => createVault({ key, file }), /wrong key|damaged/);

  fs.writeFileSync(file, raw);
  const keyCopy = Buffer.from(key);
  const w = createVault({ key: keyCopy, file });
  w.destroy();
  assert.ok(!fs.existsSync(file));
  assert.throws(() => w.reveal(tok), /destroyed/);
  assert.throws(() => w.tokenFor('email', 'a@b.fr'), /destroyed/);
  assert.ok(w.destroyed);
  assert.ok(!fs.existsSync(file), 'a destroyed vault does not write again');
});

test('autosave writes the file by itself', async () => {
  const file = tmp(), key = crypto.randomBytes(32);
  const v = createVault({ key, file });
  const tok = v.tokenFor('email', 'late@save.fr');
  await new Promise(r => setTimeout(r, 400));
  assert.equal(createVault({ key, file }).reveal(tok), 'late@save.fr');
});
