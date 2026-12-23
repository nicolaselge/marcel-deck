import test from 'node:test';
import assert from 'node:assert/strict';
import { createVault, detect, redactText, scanText, rehydrate, rehydrateDeep, redactDeep, redactToolOutput } from '../privacy/index.mjs';

const SAMPLE = `Client : Jean Dupont, né le 12/03/1985, jean.dupont@mail.fr, tél 06 12 34 56 78,
IBAN FR76 3000 6000 0112 3456 7890 189, carte 4111 1111 1111 1111. Rappeler DUPONT Jean ou jean.dupont@mail.fr.`;

test('redactText: replaced, consistent, round trip', () => {
  const vault = createVault();
  const r = redactText(SAMPLE, { vault });
  for (const real of ['Jean Dupont', 'jean.dupont@mail.fr', '06 12 34 56 78', 'FR76', '4111', '12/03/1985', 'DUPONT Jean']) assert.ok(!r.text.includes(real), real);
  assert.equal((r.text.match(/personne1@masque\.invalid/g) || []).length, 2);
  assert.equal((r.text.match(/Personne1\b/g) || []).length, 2);   // "Jean Dupont" and "DUPONT Jean"
  assert.deepEqual([...new Set(r.hits.map(h => h.kind))].sort(), ['birthdate', 'card', 'email', 'iban', 'person', 'phone']);
  assert.equal(rehydrate(r.text, vault).replace('DUPONT Jean', 'Jean Dupont'), SAMPLE.replace('DUPONT Jean', 'Jean Dupont'));
  // The second pass over the redacted text changes nothing.
  assert.equal(redactText(r.text, { vault }).text, r.text);
  // The same value in another call gives the same token.
  assert.equal(redactText('écrire à JEAN.DUPONT@MAIL.FR', { vault }).text, 'écrire à personne1@masque.invalid');
});

test('rehydrate: exact tokens only', () => {
  const vault = createVault();
  const t = vault.tokenFor('person', 'Jean Dupont');
  assert.equal(rehydrate(`${t} et Personne99 et X${t} et ${t}s`, vault), `Jean Dupont et Personne99 et X${t} et ${t}s`);
  assert.equal(rehydrate('Personne10', vault), 'Personne10');
  const c = vault.tokenFor('Client', 'Acme SARL');
  assert.equal(rehydrate(`SELECT * FROM t WHERE nom = '${c}'`, vault), "SELECT * FROM t WHERE nom = 'Acme SARL'");
  const p = vault.tokenFor('phone', '06 12 34 56 78'), b = vault.tokenFor('birthdate', '12/03/1985'), s = vault.tokenFor('siret', '73282932000074');
  assert.equal(rehydrate(`${p} | ${b} | ${s}`, vault), '06 12 34 56 78 | 12/03/1985 | 73282932000074');
  assert.equal(rehydrate('rien', createVault()), 'rien');
});

test('redactText with a dictionary and its labels', () => {
  const vault = createVault();
  const dictionary = new Map([['Acme Industries', 'Client'], ['Globex', 'Client'], ['Lyon-Part-Dieu', 'Site']]);
  const r = redactText('Contrat Acme Industries (acme industries) et GLOBEX, agence Lyon-Part-Dieu.', { vault, dictionary });
  assert.equal(r.text, 'Contrat Client1 (Client1) et Client2, agence Site1.');
  assert.equal(rehydrate(r.text, vault), 'Contrat Acme Industries (Acme Industries) et GLOBEX, agence Lyon-Part-Dieu.');
});

test('scanText counts without changing anything', () => {
  const r = scanText(SAMPLE);
  assert.equal(r.count, 8);
  assert.deepEqual(r.byKind, { person: 2, birthdate: 1, email: 2, phone: 1, iban: 1, card: 1 });
  assert.deepEqual(scanText('Rien à signaler ici.'), { count: 0, byKind: {} });
});

test('redactDeep: shape kept, keys and numbers kept, images listed', () => {
  const vault = createVault();
  const input = { a: 'mail jean@x.fr', n: 42, ok: true, nul: null, list: ['06 12 34 56 78', 7, { deep: 'Jean Dupont' }], jean: 'x',
    blocks: [{ type: 'text', text: 'écrire à jean@x.fr' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA06 12 34 56 78' } }] };
  const r = redactDeep(input, { vault });
  assert.deepEqual(Object.keys(r.value), Object.keys(input));
  assert.equal(r.value.n, 42); assert.equal(r.value.ok, true); assert.equal(r.value.nul, null);
  assert.equal(r.value.a, 'mail personne1@masque.invalid');
  assert.equal(r.value.list[1], 7);
  assert.equal(r.value.list[2].deep, 'Personne1');
  assert.equal(r.value.blocks[0].text, 'écrire à personne1@masque.invalid');
  assert.equal(r.value.blocks[1], input.blocks[1]);
  assert.deepEqual(r.images.map(i => i.path), [['blocks', 1]]);
  assert.equal(input.a, 'mail jean@x.fr');   // the input is not modified
  const cyc = { x: 'a' }; cyc.self = cyc;
  assert.doesNotThrow(() => redactDeep(cyc, { vault }));
});

test('redactToolOutput: Bash, Read, Grep, MCP shapes', () => {
  const vault = createVault();
  const bash = { stdout: 'nom;email\nJean Dupont;jean@x.fr\n', stderr: 'warn 06 12 34 56 78', interrupted: false, isImage: false, backgroundTaskId: 'b1' };
  const rb = redactToolOutput('Bash', bash, { vault });
  assert.deepEqual(Object.keys(rb.output), Object.keys(bash));
  assert.equal(rb.output.stdout, 'nom;email\nPersonne1;personne1@masque.invalid\n');
  assert.equal(rb.output.interrupted, false); assert.equal(rb.output.backgroundTaskId, 'b1');
  assert.equal(rb.hits.length, 3);

  const img = { stdout: 'iVBORw0KGgo06 12 34 56 78', stderr: 'jean@x.fr', interrupted: false, isImage: true };
  const ri = redactToolOutput('Bash', img, { vault });
  assert.equal(ri.output.stdout, img.stdout); assert.equal(ri.output.stderr, 'personne1@masque.invalid');
  assert.equal(ri.images.length, 1);

  const read = { type: 'text', file: { filePath: '/clients/Jean Dupont.csv', content: 'Jean Dupont,jean@x.fr', numLines: 1, startLine: 1, totalLines: 1 } };
  const rr = redactToolOutput('Read', read, { vault });
  assert.equal(rr.output.file.filePath, read.file.filePath);
  assert.equal(rr.output.file.content, 'Personne1,personne1@masque.invalid');
  assert.equal(rr.output.file.numLines, 1); assert.equal(rr.output.type, 'text');

  const png = { type: 'image', file: { base64: 'iVBOR', type: 'image/png', originalSize: 5 } };
  const rp = redactToolOutput('Read', png, { vault });
  assert.deepEqual(rp.output, png); assert.equal(rp.images.length, 1);

  const grep = { mode: 'content', numFiles: 1, filenames: ['/a/Jean Dupont.txt'], content: '/a/Jean Dupont.txt:3:jean@x.fr', numLines: 1 };
  const rg = redactToolOutput('Grep', grep, { vault });
  // A file can be named after a person: the names of Grep, Glob and LS are redacted too (the paths of a Read are not).
  assert.deepEqual(rg.output.filenames, ['/a/Personne1.txt']);
  assert.equal(rg.output.content, '/a/Personne1.txt:3:personne1@masque.invalid');

  assert.equal(redactToolOutput('mcp__x__y', 'mail jean@x.fr', { vault }).output, 'mail personne1@masque.invalid');
  const mcp = [{ type: 'text', text: 'Jean Dupont' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }];
  const rm = redactToolOutput('mcp__x__y', mcp, { vault });
  assert.ok(Array.isArray(rm.output));
  assert.equal(rm.output[0].text, 'Personne1'); assert.equal(rm.output[1], mcp[1]); assert.equal(rm.images.length, 1);
  assert.equal(redactToolOutput('X', null, { vault }).output, null);
  assert.throws(() => redactToolOutput('Bash', bash, {}), /vault/);
});

test('rehydrateDeep: the input of a command gets the real values', () => {
  const vault = createVault();
  const t = vault.tokenFor('email', 'jean@x.fr');
  const input = { command: `mail -s hi ${t}`, timeout: 5, env: { A: t } };
  assert.deepEqual(rehydrateDeep(input, vault), { command: 'mail -s hi jean@x.fr', timeout: 5, env: { A: 'jean@x.fr' } });
});

test('performance: 5 MB of text and of code in well under a second', () => {
  const vault = createVault();
  const prose = 'Le dossier de Jean Dupont (jean.dupont@mail.fr, 06 12 34 56 78) a été revu par Marie Curie le 3 mai. Rien d\'autre à signaler ici, voir page 12.\n';
  const code = 'const a = require("./lib"); // id 1700000000000 sha a94a8fe5ccb19ba61c4c0873d391e987982fbbd3 v1.2.3 2024-01-15T10:30:00Z port 8080 #ff00aa\n';
  const text = prose.repeat(Math.ceil(5e6 / 2 / prose.length)) + code.repeat(Math.ceil(5e6 / 2 / code.length));
  assert.ok(text.length > 4.9e6);
  let t = performance.now();
  const r = redactText(text, { vault });
  const ms = performance.now() - t;
  assert.ok(r.hits.length > 30000);
  assert.ok(!r.text.includes('jean.dupont@mail.fr'));
  assert.ok(ms < 1000, `redact took ${Math.round(ms)} ms`);
  t = performance.now();
  rehydrate(r.text, vault);
  const ms2 = performance.now() - t;
  assert.ok(ms2 < 1000, `rehydrate took ${Math.round(ms2)} ms`);
  t = performance.now();
  scanText('x'.repeat(5e6) + ' @ '.repeat(1000) + '1234 '.repeat(100000));
  assert.ok(performance.now() - t < 1000, 'pathological text');
});

test('false positives: code, JSON, SQL and logs stay untouched', () => {
  const corpus = [
    // package-lock
    `"node_modules/@anthropic-ai/sdk": { "version": "0.2.1", "resolved": "https://registry.npmjs.org/@anthropic-ai/sdk/-/sdk-0.2.1.tgz", "integrity": "sha512-Q0xH3pCw9uJmBqG1cN2LzEj3EaRwFNb7yq6n5mV4k8QjkdVv+0gT1s0BzLq2m1O8yVQ6cZ1bQ0pBLmkdVGJ0Zg==", "engines": {"node": ">=18.0.0"} }`,
    // git
    `commit a94a8fe5ccb19ba61c4c0873d391e987982fbbd3\nAuthor: Dev <dev@users.noreply.github.com>\nDate:   Mon Dec 22 10:11:12 2026 +0100\n\n    fix: bump 1.2.3 -> 1.2.4 (#123)`,
    // ids and timestamps
    `id=550e8400-e29b-41d4-a716-446655440000 ts=1766400000 ms=1766400000123 at 2026-12-23T20:18:00.123Z uptime 00:12:34 build 20261223.1`,
    // css, ports, urls
    `a { color: #1a2b3c; margin: 0 0 12px 24px; background: rgba(255, 255, 255, 0.5); width: 100.5%; } http://localhost:3000/api/v1/items?id=12345678 server listening on 0.0.0.0:8080`,
    // sql
    `SELECT u.id, u.Name, COUNT(*) FROM Users u JOIN Orders o ON o.user_id = u.id WHERE o.total > 1000 AND u.status = 'ACTIVE' GROUP BY u.id ORDER BY 3 DESC LIMIT 10;\nINSERT INTO t (a, b) VALUES (1, 'x'), (2, 'y');`,
    // code
    `export function getUserByName(firstName, lastName) { return db.users.find(u => u.firstName === firstName && u.lastName === lastName); }\nconst Jean_Dupont = new User(); class JeanDupont extends Base {}`,
    // logs
    `2026-12-23 20:18:00,123 INFO  [main] c.e.App - Started in 3.456 seconds (JVM running for 4.2)\n2026-12-23 20:18:01 WARN  retry 3/5 after 1500ms status=503 bytes=123456789`,
    // numbers
    `total: 1 234 567,89 €; 12 345 678; matrix [[1, 2, 3], [4, 5, 6]]; pi 3.14159265358979; big 9007199254740993; hex 0xDEADBEEF; version 10.15.7.19`,
    // docs
    `# Marcel Deck\n\nClaude Code runs in the Agent SDK. See Max Value, Will Smith? No. Paris Saint-Germain. Frank Lloyd. Open Source.\n`,
  ].join('\n');
  const hits = detect(corpus);
  assert.deepEqual(hits.map(h => [h.kind, h.value]).filter(([k, v]) => !(k === 'person' && /^(Will Smith|Frank Lloyd)$/.test(v))), []);
});
