import test from 'node:test';
import assert from 'node:assert/strict';
import { detect } from '../privacy/index.mjs';

const kinds = (text, opts) => detect(text, opts).map(s => [s.kind, s.value]);
const one = (text, kind, opts) => { const r = detect(text, opts).filter(s => s.kind === kind); return r.map(s => s.value); };

// Helpers to build valid numbers.
const luhnDigit = body => { let sum = 0, alt = true; for (let i = body.length - 1; i >= 0; i--) { let n = +body[i]; if (alt) { n *= 2; if (n > 9) n -= 9; } sum += n; alt = !alt; } return (10 - sum % 10) % 10; };
const withLuhn = body => body + luhnDigit(body);
const nirWithKey = base => base + String(97 - (Number(base.replace('2A', '19').replace('2B', '18')) % 97)).padStart(2, '0');

test('email: found, trimmed, and not confused with code', () => {
  assert.deepEqual(one('Écrire à jean.dupont+pro@sub.example-corp.fr, merci.', 'email'), ['jean.dupont+pro@sub.example-corp.fr']);
  assert.deepEqual(one('"mail": "Marie@Gmail.com"', 'email'), ['Marie@Gmail.com']);
  assert.deepEqual(one('import x from "@types/node"; icon@2x.png logo@3x.webp', 'email'), []);
  assert.deepEqual(one('git clone git@github.com:owner/repo.git', 'email'), []);
  assert.deepEqual(one('contact: user@example.com, a@b, @decorator, x@localhost', 'email'), []);
  assert.deepEqual(one('npm i foo@1.2.3 bar@^2.0.0', 'email'), []);
});

test('phone: French and international formats', () => {
  for (const p of ['06 12 34 56 78', '06.12.34.56.78', '06-12-34-56-78', '0612345678', '+33 6 12 34 56 78', '+33612345678', '+33 (0)6 12 34 56 78', '0033 6 12 34 56 78', '01 42 68 53 00', '+44 20 7946 0958', '+1 415 555 2671', '+212612345678']) {
    assert.deepEqual(one(`Appelez le ${p} demain.`, 'phone'), [p], p);
  }
});

test('phone: dates, versions, timestamps and ids are not phones', () => {
  const text = [
    'date 2024-01-15 10:30:45', 'le 01/02/2024', '01.02.2024', 'version 10.15.7.19', 'v1.2.3', 'ts=1700000000', 'ms 1700000000000',
    'port 8080', 'id 123456', '0.1.2', 'ip 192.168.1.10', 'sha 0123456789abcdef', 'rgb(255, 255, 255)', '#0a1b2c3d', '1234567890123456',
    'tel 0000000000', 'phone +0000000000',
  ].join('\n');
  assert.deepEqual(one(text, 'phone'), []);
});

test('iban: valid with and without spaces, any country, invalid ones rejected', () => {
  assert.deepEqual(one('IBAN FR76 3000 6000 0112 3456 7890 189 merci', 'iban'), ['FR76 3000 6000 0112 3456 7890 189']);
  assert.deepEqual(one('FR7630006000011234567890189', 'iban'), ['FR7630006000011234567890189']);
  assert.deepEqual(one('DE89 3704 0044 0532 0130 00.', 'iban'), ['DE89 3704 0044 0532 0130 00']);
  assert.deepEqual(one('GB82WEST12345698765432', 'iban'), ['GB82WEST12345698765432']);
  assert.deepEqual(one('FR76 3000 6000 0112 3456 7890 188', 'iban'), []);   // bad check digits
  assert.deepEqual(one('XX00 1234 5678 9012 3456', 'iban'), []);
  assert.deepEqual(one('US10 const PO12345', 'iban'), []);
});

test('card: Luhn, brand, separators; random numbers rejected', () => {
  assert.deepEqual(one('carte 4111 1111 1111 1111 exp', 'card'), ['4111 1111 1111 1111']);
  assert.deepEqual(one('4111-1111-1111-1111', 'card'), ['4111-1111-1111-1111']);
  assert.deepEqual(one('5555555555554444', 'card'), ['5555555555554444']);
  assert.deepEqual(one('3782 822463 10005', 'card'), ['3782 822463 10005']);
  assert.deepEqual(one('4111 1111 1111 1112', 'card'), []);       // Luhn fails
  assert.deepEqual(one('1111111111111111 4444444444444444', 'card'), []);   // all the same digit
  assert.deepEqual(one('1700000000000 1234567890123456', 'card'), []);
});

test('nir: key validated, Corsica', () => {
  const nir = nirWithKey('1850578006084');
  assert.equal(nir.length, 15);
  assert.deepEqual(one(`NIR ${nir}`, 'nir'), [nir]);
  const spaced = `${nir[0]} ${nir.slice(1, 3)} ${nir.slice(3, 5)} ${nir.slice(5, 7)} ${nir.slice(7, 10)} ${nir.slice(10, 13)} ${nir.slice(13)}`;
  assert.deepEqual(one(`sécu : ${spaced}`, 'nir'), [spaced]);
  const wrong = nir.slice(0, 13) + String((+nir.slice(13) + 1) % 97).padStart(2, '0');
  assert.deepEqual(one(wrong, 'nir'), []);
  const corse = nirWithKey('2750320012345'.replace('20012', '2A012'));
  assert.deepEqual(one(`n° ${corse}`, 'nir'), [corse]);
  const corseB = nirWithKey('190052B123456');
  assert.deepEqual(one(corseB, 'nir'), [corseB]);
});

test('siren and siret', () => {
  const siren = withLuhn('73282932');
  const siret = withLuhn('7328293200001'.slice(0, 13));
  assert.equal(siren.length, 9); assert.equal(siret.length, 14);
  const g = `${siren.slice(0, 3)} ${siren.slice(3, 6)} ${siren.slice(6)}`;
  assert.deepEqual(one(`SIREN ${siren}`, 'siren'), [siren]);
  assert.deepEqual(one(`société ${g}`, 'siren'), [g]);
  assert.deepEqual(one(`ref ${siren}`, 'siren'), []);              // contiguous, no keyword
  assert.deepEqual(one(`SIRET ${siret}`, 'siret'), [siret]);
  assert.deepEqual(one(`${siren} ${siret.slice(9)}`.replace(' ', ''), 'siret'), [siret]);
  assert.deepEqual(one(`SIRET ${siret.slice(0, 13)}${(+siret[13] + 1) % 10}`, 'siret'), []);
  // La Poste: digits sum to a multiple of 5.
  const poste = '35600000000001';
  assert.deepEqual(one(poste, 'siret'), [poste]);
});

test('ipv4 is optional', () => {
  assert.deepEqual(kinds('serveur 203.0.113.42 ok'), []);
  assert.deepEqual(one('serveur 203.0.113.42 ok, 127.0.0.1, 0.0.0.0, 999.1.1.1', 'ipv4', { kinds: ['ipv4'] }), ['203.0.113.42']);
});

test('person: first name and surname, any order', () => {
  assert.deepEqual(one('Rendez-vous avec Jean Dupont demain', 'person'), ['Jean Dupont']);
  assert.deepEqual(one('DUPONT Jean est là', 'person'), ['DUPONT Jean']);
  assert.deepEqual(one('Jean DUPONT', 'person'), ['Jean DUPONT']);
  assert.deepEqual(one('JEAN DUPONT', 'person'), ['JEAN DUPONT']);
  assert.deepEqual(one('Marie-Claire Lefèvre-Dubois a écrit', 'person'), ['Marie-Claire Lefèvre-Dubois']);
  assert.deepEqual(one('Jean Pierre Durand', 'person'), ['Jean Pierre Durand']);
  assert.deepEqual(one('Jean de La Fontaine', 'person'), ['Jean de La Fontaine']);
  assert.deepEqual(one('Hélène Müller et Éric Martin', 'person'), ['Hélène Müller', 'Éric Martin']);
  assert.deepEqual(one('Paul Martin', 'person'), ['Paul Martin']);
  assert.deepEqual(one('M. Dupont a appelé; Mme Lambert aussi', 'person'), ['Dupont', 'Lambert']);
  assert.deepEqual(one('Monsieur Jean Dupont', 'person'), ['Jean Dupont']);
});

test('person: a lone first name or a common sentence is not flagged', () => {
  assert.deepEqual(one('Jean est parti. Marie arrive. Pierre dit oui.', 'person'), []);
  assert.deepEqual(one('Jean Pierre', 'person'), []);
  assert.deepEqual(one('Jean et Marie', 'person'), []);
  assert.deepEqual(one('Marie Le Pen? Non: Louis dans la rue', 'person'), ['Marie Le Pen']);
  assert.deepEqual(one('SELECT Name FROM users WHERE Jean = 1; Jean FROM t', 'person'), []);
  assert.deepEqual(one('const jeanDupont = 1; Jean_Dupont; JeanDupont; jean.dupont', 'person'), []);
  assert.deepEqual(one('Paris Saint-Germain, Max Value, Thomas Value, Julien Test', 'person'), []);
  assert.deepEqual(one('M. et Mme, M. Le directeur, Mme Est', 'person'), []);
});

test('birthdate: only next to a birth keyword', () => {
  assert.deepEqual(one('né le 12/03/1985 à Lyon', 'birthdate'), ['12/03/1985']);
  assert.deepEqual(one('Née le 3 mars 1990', 'birthdate'), ['3 mars 1990']);
  assert.deepEqual(one('née à Saint-Étienne le 12.03.1985', 'birthdate'), ['12.03.1985']);
  assert.deepEqual(one('Date de naissance : 1985-03-12', 'birthdate'), ['1985-03-12']);
  assert.deepEqual(one('{"birthdate": "1985-03-12"}', 'birthdate'), ['1985-03-12']);
  assert.deepEqual(one('DOB: 12/03/1985, born on 12 March 1985', 'birthdate'), ['12/03/1985', '12 March 1985']);
  assert.deepEqual(one('créé le 12/03/2024, modifié 2024-03-12', 'birthdate'), []);
});

test('dictionary: case and accent insensitive, word boundaries, longest first', () => {
  const dictionary = new Map([['Société Générale', 'Client'], ['Générale', 'Lieu'], ['Éloïse', 'Client'], ['acme', 'Client']]);
  const r = detect('Chez societe generale, ELOISE et Acme (pas acmeCorp ni Éloïsette).', { dictionary });
  assert.deepEqual(r.map(s => [s.kind, s.value]), [['Client', 'societe generale'], ['Client', 'ELOISE'], ['Client', 'Acme']]);
  const arr = detect('réf +33 6 11 22 33 44!', { dictionary: [{ value: '+33 6 11 22 33 44', kind: 'Mobile' }] });
  assert.equal(arr[0].kind, 'phone' === arr[0].kind ? 'Mobile' : arr[0].kind);
  assert.deepEqual(detect('Jean   Dupont', { dictionary: ['jean dupont'] }).map(s => s.value), ['Jean   Dupont']);
});

test('dictionary: 100k values are quick', () => {
  const dictionary = new Map();
  for (let i = 0; i < 100000; i++) dictionary.set(`Client Numéro ${i} SARL`, 'Client');
  dictionary.set('Zorglub Industries', 'Client');
  let t = Date.now();
  const text = ('Le client Numéro 5 SARL appelle. Voir Zorglub industries et Client Numéro 99999 SARL. ' + 'lorem ipsum dolor sit amet '.repeat(10)).repeat(2000);
  const r = detect(text, { dictionary });
  const ms = Date.now() - t;
  assert.equal(r.filter(s => s.value.toLowerCase().includes('zorglub')).length, 2000);
  assert.equal(r.filter(s => /99999/.test(s.value)).length, 2000);
  assert.ok(ms < 3000, `took ${ms} ms`);
  t = Date.now();
  detect('Zorglub Industries', { dictionary });   // cached index
  assert.ok(Date.now() - t < 50);
});

test('spans are sorted, do not overlap, and the best kind wins', () => {
  const text = 'Jean Dupont: jean@dupont.fr, 06 12 34 56 78, FR76 3000 6000 0112 3456 7890 189, 4111 1111 1111 1111';
  const r = detect(text);
  assert.deepEqual(r.map(s => s.kind), ['person', 'email', 'phone', 'iban', 'card']);
  for (let i = 1; i < r.length; i++) assert.ok(r[i].start >= r[i - 1].end);
  for (const s of r) assert.equal(text.slice(s.start, s.end), s.value);
  assert.deepEqual(detect('Jean Dupont 06 12 34 56 78', { kinds: ['phone'] }).map(s => s.kind), ['phone']);
});
