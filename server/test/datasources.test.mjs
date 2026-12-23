import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openSource, classifySql, DataSourceError } from '../datasources/index.mjs';
import { classify, applyClassification, dictionaryFor, tableKey } from '../datasources/classify.mjs';
import { parseCsv, sniffDelimiter } from '../datasources/csv.mjs';
import { detect, createVault, redactText } from '../privacy/index.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-ds-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// ---------- Fixtures ----------

const FIRST = ['Jean', 'Marie', 'Pierre', 'Sophie', 'Nicolas', 'Julie', 'Thomas', 'Camille', 'Antoine', 'Claire'];
const LAST = ['Dupont', 'Martin', 'Bernard', 'Durand', 'Lefebvre', 'Moreau', 'Laurent', 'Simon', 'Michel', 'Garcia'];
const mod97 = s => { let r = 0; for (const c of s) r = (r * 10 + Number(c)) % 97; return r; };
function iban(n) {
  const bban = '3000400001' + String(n).padStart(11, '0') + '12';
  const num = s => s.replace(/[A-Z]/g, c => c.charCodeAt(0) - 55);
  const check = String(98 - mod97(num(bban + 'FR00'))).padStart(2, '0');
  const raw = `FR${check}${bban}`;
  return raw.replace(/(.{4})/g, '$1 ').trim();
}

const customers = Array.from({ length: 30 }, (_, i) => ({
  id: i + 1,
  first_name: FIRST[i % 10],
  last_name: LAST[(i * 3 + 1) % 10],
  email: `${FIRST[i % 10].toLowerCase()}.${LAST[(i * 3 + 1) % 10].toLowerCase()}${i}@exemple-societe.fr`,
  phone: `06 12 34 56 ${String(10 + i)}`,
  iban: iban(i + 1),
  amount: 100 + i * 12.5,
  created_at: `2024-0${1 + (i % 9)}-1${i % 9}`,
  notes: i % 3 === 0 ? `Rappeler ${FIRST[i % 10]} ${LAST[(i * 3 + 1) % 10]} demain, dossier en cours de traitement chez le client.` : 'Rien à signaler pour ce dossier.',
  password_hash: `$2b$10$abcdefghijklmnopqrstuv${i}`,
  status: i % 2 ? 'ACTIF' : 'INACTIF',
}));

function makeSqlite() {
  const file = path.join(tmp, `shop-${Math.random().toString(36).slice(2)}.db`);
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, first_name TEXT, last_name TEXT, email TEXT, phone TEXT, iban TEXT,
    amount REAL, created_at TEXT, notes TEXT, password_hash TEXT, status TEXT);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id), total REAL, placed_on DATE);`);
  const ins = db.prepare('INSERT INTO customers VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  for (const c of customers) ins.run(...Object.values(c));
  const o = db.prepare('INSERT INTO orders VALUES (?,?,?,?)');
  for (let i = 1; i <= 10; i++) o.run(i, i, i * 9.9, '2024-05-01');
  db.close();
  return file;
}

function makeCsv(name = 'clients.csv', { delimiter = ';', bom = true } = {}) {
  const head = ['id', 'first_name', 'last_name', 'email', 'phone', 'iban', 'amount', 'notes', 'password_hash'];
  const q = v => (/[";\n,\t]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const lines = [head.join(delimiter), ...customers.map(c => [c.id, c.first_name, c.last_name, c.email, c.phone, c.iban, String(c.amount).replace('.', delimiter === ';' ? ',' : '.'), c.notes, c.password_hash].map(q).join(delimiter))];
  const file = path.join(tmp, name);
  fs.writeFileSync(file, (bom ? '﻿' : '') + lines.join('\r\n') + '\r\n');
  return file;
}

// ---------- The statement classifier ----------

const ACCEPT = [
  ['sqlite', 'SELECT * FROM t'],
  ['sqlite', '  select a, b from t where a = ?;  '],
  ['sqlite', 'WITH x AS (SELECT 1 AS a) SELECT * FROM x'],
  ['sqlite', 'PRAGMA table_info(customers)'],
  ['sqlite', "SELECT 'a;b' AS s, \"weird;name\" FROM t"],
  ['sqlite', "SELECT 'it''s; DROP TABLE x' FROM t"],
  ['sqlite', 'SELECT 1 -- DROP TABLE x'],
  ['sqlite', 'SELECT /* DELETE FROM x; */ 1'],
  ['sqlite', 'SELECT last_update, delete_flag, insert_date FROM t'],
  ['sqlite', 'EXPLAIN QUERY PLAN SELECT * FROM t'],
  ['sqlite', '(SELECT 1) UNION (SELECT 2)'],
  ['sqlite', 'SELECT [update] FROM t'],
  ['postgres', 'SELECT * FROM public.customers WHERE id = $1'],
  ['postgres', 'EXPLAIN SELECT * FROM t'],
  ['postgres', 'SHOW server_version'],
  ['postgres', "SELECT $$ ; DROP TABLE x $$"],
  ['postgres', "SELECT $tag$ ; DELETE FROM x $tag$ AS s"],
  ['postgres', 'SELECT * FROM t /* a /* nested */ b */'],
  ['mysql', 'SHOW TABLES'],
  ['mysql', 'DESCRIBE customers'],
  ['mysql', 'DESC customers'],
  ['mysql', 'SELECT `update` FROM `t`'],
  ['mysql', "SELECT 'a\\'; DROP TABLE x; --' FROM t"],
  ['mysql', 'SELECT 1 # DROP TABLE x'],
  ['sqlserver', 'SELECT TOP 10 * FROM [dbo].[customers]'],
  ['sqlserver', 'WITH c AS (SELECT 1 a) SELECT * FROM c'],
  ['sqlserver', 'SELECT * FROM t WHERE a = @p1'],
];
const REFUSE = [
  ['sqlite', 'SELECT 1; DROP TABLE x'],
  ['sqlite', 'SELECT 1; SELECT 2'],
  ['sqlite', 'DROP TABLE x'],
  ['sqlite', 'DELETE FROM customers'],
  ['sqlite', "UPDATE customers SET email = 'x'"],
  ['sqlite', 'INSERT INTO customers VALUES (1)'],
  ['sqlite', 'REPLACE INTO customers VALUES (1)'],
  ['sqlite', 'CREATE TABLE x (a)'],
  ['sqlite', 'ATTACH DATABASE \'/tmp/x.db\' AS x'],
  ['sqlite', 'PRAGMA journal_mode = DELETE'],
  ['sqlite', 'PRAGMA writable_schema = 1'],
  ['sqlite', "SELECT load_extension('x')"],
  ['sqlite', 'VACUUM'],
  ['sqlite', 'WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x'],
  ['sqlite', 'WITH x AS (SELECT 1) DELETE FROM t'],
  ['sqlite', 'SELECT 1 /* x */ ; /* y */ DELETE FROM t'],
  ['sqlite', 'SELECT 1; -- ok\nDELETE FROM t'],
  ['sqlite', "SELECT 'unclosed"],
  ['sqlite', 'SELECT 1 /* unclosed'],
  ['sqlite', ''],
  ['sqlite', '   ;  '],
  ['sqlite', '-- only a comment'],
  ['postgres', 'SELECT * INTO newtable FROM t'],
  ['postgres', 'SELECT * FROM t FOR UPDATE'],
  ['postgres', 'SELECT * FROM t FOR SHARE'],
  ['postgres', "SELECT lo_import('/etc/passwd')"],
  ['postgres', "SELECT lo_export(1, '/tmp/x')"],
  ['postgres', "SELECT dblink_exec('host=x', 'DROP TABLE t')"],
  ['postgres', "SELECT * FROM dblink('host=x', 'select 1') AS t(a int)"],
  ['postgres', "COPY t TO '/tmp/x'"],
  ['postgres', "COPY (SELECT 1) TO PROGRAM 'rm -rf /'"],
  ['postgres', "SELECT pg_read_file('/etc/passwd')"],
  ['postgres', "SELECT nextval('seq')"],
  ['postgres', "SELECT set_config('x', 'y', false)"],
  ['postgres', 'SELECT pg_terminate_backend(1)'],
  ['postgres', 'SET default_transaction_read_only = off'],
  ['postgres', 'BEGIN READ WRITE'],
  ['postgres', 'COMMIT'],
  ['postgres', 'DO $$ BEGIN DELETE FROM t; END $$'],
  ['postgres', 'EXPLAIN ANALYZE DELETE FROM t'],
  ['postgres', 'SELECT $$ x $$; DROP TABLE t'],
  ['postgres', 'CALL do_things()'],
  ['mysql', "SELECT * FROM t INTO OUTFILE '/tmp/x'"],
  ['mysql', "SELECT 1 INTO DUMPFILE '/tmp/x'"],
  ['mysql', "SELECT LOAD_FILE('/etc/passwd')"],
  ['mysql', 'SELECT * FROM t LOCK IN SHARE MODE'],
  ['mysql', 'SELECT 1 /*!50000 ; DROP TABLE x */'],
  ['mysql', 'SELECT 1 --x; DROP TABLE t'],
  ['mysql', 'SELECT 1; DELETE FROM t'],
  ['mysql', 'LOAD DATA INFILE \'/x\' INTO TABLE t'],
  ['mysql', 'SELECT "a\\" ; DROP TABLE t; --"'.replace('; --', '; -- ') + ' ; DROP TABLE t'],
  ['sqlserver', "EXEC xp_cmdshell 'dir'"],
  ['sqlserver', 'EXEC sp_who'],
  ['sqlserver', 'EXECUTE sp_executesql N\'select 1\''],
  ['sqlserver', "SELECT * FROM OPENROWSET('SQLNCLI', 'x', 'select 1')"],
  ['sqlserver', "SELECT * FROM OPENQUERY(srv, 'select 1')"],
  ['sqlserver', 'SELECT 1; SELECT sp_who()'],
  ['sqlserver', 'SELECT * INTO #tmp FROM t'],
  ['sqlserver', 'DECLARE @a int; SELECT @a'],
  ['sqlserver', 'SELECT 1 DROP TABLE t'],
  ['sqlserver', 'SELECT sp_configure(1)'],
];

test('classifier accepts reads', () => {
  for (const [d, sql] of ACCEPT) assert.equal(classifySql(sql, d).ok, true, `${d}: ${sql}`);
});
test('classifier refuses everything else', () => {
  for (const [d, sql] of REFUSE) {
    const r = classifySql(sql, d);
    assert.equal(r.ok, false, `${d}: ${sql}`);
    assert.ok(r.reason, 'a reason is given');
  }
});
test('classifier refuses a non-string and an unknown dialect', () => {
  assert.equal(classifySql(null, 'sqlite').ok, false);
  assert.equal(classifySql('SELECT 1', 'oracle').ok, false);
  assert.equal(classifySql('SELECT 1\0; DROP TABLE x', 'sqlite').ok, false);
});

// ---------- CSV parsing ----------

test('csv sniffing and parsing', () => {
  assert.equal(sniffDelimiter('a;b;c\n1;2;3'), ';');
  assert.equal(sniffDelimiter('a\tb\tc\n'), '\t');
  assert.equal(sniffDelimiter('"a;b",c,d\n'), ',');
  const { rows } = parseCsv('a,b\r\n"x, y","say ""hi"""\r\n\r\n"multi\nline",z\n');
  assert.deepEqual(rows, [['a', 'b'], ['x, y', 'say "hi"'], ['multi\nline', 'z']]);
});

// ---------- SQLite ----------

test('sqlite: schema, sample, query', async () => {
  const src = openSource({ id: 's1', name: 'Shop', type: 'sqlite', file: makeSqlite() });
  try {
    const s = await src.schema();
    assert.deepEqual(s.tables.map(t => t.name), ['customers', 'orders']);
    const c = s.tables.find(t => t.name === 'customers');
    assert.equal(c.rowsEstimate, 30);
    assert.equal(c.columns.find(x => x.name === 'id').pk, true);
    assert.equal(s.tables[1].columns.find(x => x.name === 'customer_id').fk, true);
    const sm = await src.sample('customers', 5);
    assert.equal(sm.rows.length, 5);
    assert.equal(sm.columns[0], 'id');
    const q = await src.query('SELECT first_name, amount FROM customers WHERE id = ?', [2]);
    assert.deepEqual(q.columns, ['first_name', 'amount']);
    assert.deepEqual(q.rows, [['Marie', 112.5]]);
    assert.equal(q.truncated, false);
    assert.ok(q.ms >= 0);
    const none = await src.query('SELECT id FROM customers WHERE id < 0');
    assert.deepEqual(none.columns, ['id']);
    assert.deepEqual(none.rows, []);
    assert.equal((await src.query('PRAGMA table_info(orders)')).rows.length, 4);
    assert.deepEqual(await src.testConnection().then(r => r.ok), true);
  } finally { await src.close(); }
});

test('sqlite: row limit and truncated', async () => {
  const src = openSource({ type: 'sqlite', file: makeSqlite() });
  try {
    const a = await src.query('SELECT id FROM customers ORDER BY id', [], { limit: 10 });
    assert.equal(a.rows.length, 10);
    assert.equal(a.truncated, true);
    const b = await src.query('SELECT id FROM customers', [], { limit: 30 });
    assert.equal(b.rows.length, 30);
    assert.equal(b.truncated, false);
    const c = await src.query('SELECT id FROM customers');
    assert.equal(c.rows.length, 30);
  } finally { await src.close(); }
});

test('sqlite: the guard refuses writes before the engine', async () => {
  const file = makeSqlite();
  const src = openSource({ type: 'sqlite', file });
  try {
    await assert.rejects(src.query('DELETE FROM customers'), e => e instanceof DataSourceError && e.kind === 'refused' && /lectures/.test(e.message) && Boolean(e.detail));
    await assert.rejects(src.query('SELECT 1; DROP TABLE customers'), e => e.kind === 'refused');
    assert.equal((await src.query('SELECT count(*) FROM customers')).rows[0][0], 30);
  } finally { await src.close(); }
});

test('sqlite: the engine is read only even if the classifier is bypassed', async () => {
  const file = makeSqlite();
  const src = openSource({ type: 'sqlite', file }, { _skipGuard: true });
  try {
    for (const sql of ['DELETE FROM customers', 'DROP TABLE customers', "UPDATE customers SET email = 'x'", 'CREATE TABLE evil (a)', 'INSERT INTO orders VALUES (99, 1, 1, 1)']) {
      await assert.rejects(src.query(sql), e => e instanceof DataSourceError && e.kind === 'readonly', sql);
    }
    assert.equal((await src.query('SELECT count(*) FROM customers')).rows[0][0], 30);
  } finally { await src.close(); }
  const db = new DatabaseSync(file, { readOnly: true });
  assert.equal(db.prepare('SELECT count(*) AS n FROM customers').get().n, 30);
  db.close();
});

test('sqlite: write path, one statement, in a transaction', async () => {
  const file = makeSqlite();
  const src = openSource({ type: 'sqlite', file });
  try {
    assert.deepEqual(await src.write('UPDATE customers SET status = ? WHERE id <= ?', ['X', 3]), { rowsAffected: 3 });
    assert.equal((await src.query("SELECT count(*) FROM customers WHERE status = 'X'")).rows[0][0], 3);
    await assert.rejects(src.write('DELETE FROM customers; DELETE FROM orders'), e => e.kind === 'refused');
    await assert.rejects(src.write('INSERT INTO customers (id) VALUES (1)'), e => e instanceof DataSourceError);   // duplicate key
    assert.equal((await src.query('SELECT count(*) FROM customers')).rows[0][0], 30);
  } finally { await src.close(); }
});

test('errors: French, plain, with a detail for the logs', async () => {
  const src = openSource({ type: 'sqlite', file: makeSqlite() });
  try {
    await assert.rejects(src.query('SELECT * FROM absent_table'), e => e.kind === 'missing' && e.message === 'Table ou colonne introuvable.' && /absent_table/.test(e.detail));
    await assert.rejects(src.query('SELEC 1'), e => e.kind === 'refused');
    await assert.rejects(src.query('SELECT FROM WHERE'), e => e.kind === 'syntax' && !/near/.test(e.message));
    await assert.rejects(src.sample('nope'), e => e.kind === 'missing');
  } finally { await src.close(); }
  const gone = openSource({ type: 'sqlite', file: path.join(tmp, 'absent.db') });
  const t = await gone.testConnection();
  assert.equal(t.ok, false);
  assert.equal(t.error, 'Fichier introuvable.');
  assert.ok(!t.error.includes(tmp));
  assert.ok(t.detail.length > 0);
  const bad = path.join(tmp, 'bad.db');
  fs.writeFileSync(bad, 'this is not a database, at all, not even close to one'.repeat(40));
  const t2 = await openSource({ type: 'sqlite', file: bad }).testConnection();
  assert.equal(t2.ok, false);
  assert.ok(!t2.error.includes(tmp));
  assert.throws(() => openSource({ type: 'oracle' }), e => e instanceof DataSourceError);
});

// ---------- CSV ----------

test('csv: semicolon, BOM, quotes, one table', async () => {
  const src = openSource({ type: 'csv', file: makeCsv('clients.csv') });
  try {
    const s = await src.schema();
    assert.equal(s.tables.length, 1);
    assert.equal(s.tables[0].name, 'clients');
    assert.equal(s.tables[0].rowsEstimate, 30);
    assert.equal(s.tables[0].columns[0].name, 'id');   // no BOM in the name
    const t = Object.fromEntries(s.tables[0].columns.map(c => [c.name, c.type]));
    assert.equal(t.id, 'INTEGER');
    assert.equal(t.amount, 'REAL');   // 112,5 with a decimal comma
    assert.equal(t.phone, 'TEXT');
    const r = await src.query('SELECT first_name, amount, notes FROM clients WHERE id = 2');
    assert.deepEqual(r.rows[0].slice(0, 2), ['Marie', 112.5]);
    const sum = await src.query('SELECT sum(amount) FROM clients');
    assert.equal(sum.rows[0][0], customers.reduce((a, c) => a + c.amount, 0));
    const lim = await src.query('SELECT * FROM clients', [], { limit: 7 });
    assert.equal(lim.rows.length, 7);
    assert.equal(lim.truncated, true);
    assert.equal((await src.sample('clients', 3)).rows.length, 3);
    assert.equal((await src.testConnection()).ok, true);
    await assert.rejects(src.query('DROP TABLE clients'), e => e.kind === 'refused');
    await assert.rejects(src.write('DELETE FROM clients'), e => e.kind === 'unsupported');
  } finally { await src.close(); }
});

test('csv: comma, tab, no BOM, leading zeros and odd headers', async () => {
  for (const [delimiter, ext] of [[',', 'csv'], ['\t', 'tsv']]) {
    const src = openSource({ type: 'csv', file: makeCsv(`d-${ext}.${ext}`, { delimiter, bom: false }) });
    assert.equal((await src.query('SELECT count(*) FROM d_' + ext)).rows[0][0], 30, delimiter);
    await src.close();
  }
  const f = path.join(tmp, '2024 export.csv');
  fs.writeFileSync(f, 'Code postal,,Code postal\n01000,a,b\n75001,c,d\n');
  const src = openSource({ type: 'csv', file: f });
  const s = await src.schema();
  assert.equal(s.tables[0].name, 't_2024_export');
  assert.deepEqual(s.tables[0].columns.map(c => c.name), ['Code postal', 'col2', 'Code postal_2']);
  assert.equal((await src.query('SELECT "Code postal" FROM t_2024_export ORDER BY 1')).rows[0][0], '01000');   // not 1000
  await src.close();
});

test('csv: latin-1 file, empty file, missing file', async () => {
  const f = path.join(tmp, 'latin.csv');
  fs.writeFileSync(f, Buffer.from('nom;ville\nHélène;Metz\n', 'latin1'));
  const src = openSource({ type: 'csv', file: f });
  assert.equal((await src.query('SELECT nom FROM latin')).rows[0][0], 'Hélène');
  const e = path.join(tmp, 'empty.csv');
  fs.writeFileSync(e, '');
  assert.equal((await openSource({ type: 'csv', file: e }).testConnection()).error, 'Ce fichier est vide.');
  assert.equal((await openSource({ type: 'csv', file: path.join(tmp, 'nope.csv') }).testConnection()).error, 'Fichier introuvable.');
});

test('csv: the engine is read only even if the classifier is bypassed', async () => {
  const src = openSource({ type: 'csv', file: makeCsv('ro.csv') }, { _skipGuard: true });
  for (const sql of ['DELETE FROM ro', 'DROP TABLE ro', "UPDATE ro SET email = 'x'", 'CREATE TABLE evil (a)']) {
    await assert.rejects(src.query(sql), e => e.kind === 'readonly', sql);
  }
  assert.equal((await src.query('SELECT count(*) FROM ro')).rows[0][0], 30);
  await src.close();
});

// ---------- Classification ----------

async function proposals(src, mode) {
  const schema = await src.schema();
  const samples = {};
  for (const t of schema.tables) samples[t.name] = await src.sample(t.name, 50);
  return classify(schema, samples, { detect, mode });
}

test('classify: proposals on a customers table', async () => {
  const src = openSource({ type: 'sqlite', file: makeSqlite() });
  const c = await proposals(src);
  const cu = c.customers;
  assert.equal(cu.id.action, 'keep');
  assert.equal(cu.email.action, 'mask'); assert.equal(cu.email.kind, 'email');
  assert.equal(cu.phone.action, 'mask'); assert.equal(cu.phone.kind, 'phone');
  assert.equal(cu.iban.action, 'mask'); assert.equal(cu.iban.kind, 'iban');
  assert.equal(cu.first_name.action, 'mask'); assert.equal(cu.first_name.kind, 'prenom');
  assert.equal(cu.last_name.action, 'mask'); assert.equal(cu.last_name.kind, 'nom');
  assert.equal(cu.password_hash.action, 'drop');
  assert.equal(cu.amount.action, 'keep');
  assert.equal(cu.created_at.action, 'keep');
  assert.equal(cu.status.action, 'keep');
  assert.equal(cu.notes.action, 'keep');   // free text: redacted on the fly
  assert.equal(cu.notes.kind, 'text');
  for (const p of Object.values(cu)) { assert.ok(p.reason); assert.ok(p.confidence > 0 && p.confidence <= 1); }
  assert.equal(c.orders.customer_id.action, 'keep');
  assert.equal(c.orders.total.action, 'keep');
  await src.close();
});

test('classify: a column found by its values, and a birth date kept apart from other dates', async () => {
  const f = path.join(tmp, 'misc.csv');
  const rows = Array.from({ length: 12 }, (_, i) => `${i + 1};${FIRST[i % 10]}.${LAST[i % 10]}${i}@exemple-societe.fr;1985-0${1 + (i % 9)}-1${i % 9};2024-01-1${i % 9};Acme`);
  fs.writeFileSync(f, ['id;contact;date_naissance;created;company', ...rows].join('\n'));
  const src = openSource({ type: 'csv', file: f });
  const c = (await proposals(src)).misc;
  assert.equal(c.contact.action, 'mask'); assert.equal(c.contact.kind, 'email');   // name says nothing, values do
  assert.equal(c.date_naissance.action, 'mask'); assert.equal(c.date_naissance.kind, 'birthdate');
  assert.equal(c.created.action, 'keep');
  assert.equal(c.company.action, 'keep');
  await src.close();
});

test('classify: vault mode masks free text unless it is clearly technical', async () => {
  const src = openSource({ type: 'sqlite', file: makeSqlite() });
  const p = (await proposals(src, 'protected')).customers;
  const v = (await proposals(src, 'vault')).customers;
  assert.equal(p.notes.action, 'keep');
  assert.equal(v.notes.action, 'mask');
  assert.equal(v.status.action, 'keep');   // ACTIF / INACTIF: a code
  assert.equal(v.amount.action, 'keep');
  assert.equal(v.id.action, 'keep');
  assert.equal(v.password_hash.action, 'drop');
  assert.equal(v.email.action, 'mask');
  await src.close();
});

test('classify needs a detector', () => {
  assert.throws(() => classify({ tables: [] }, {}, {}));
});

test('applyClassification hides values, keeps amounts, drops secrets', async () => {
  const src = openSource({ type: 'sqlite', file: makeSqlite() });
  const c = await proposals(src);
  const vault = createVault();
  const r = await src.query('SELECT * FROM customers WHERE id IN (1, 2, 4)');
  const out = applyClassification(r, c, { vault, table: 'customers' });
  assert.ok(!out.columns.includes('password_hash'));
  assert.equal(out.columns.length, r.columns.length - 1);
  const text = JSON.stringify(out);
  for (const bad of [customers[0].email, customers[1].email, customers[0].phone, customers[0].iban, 'abcdefghijklmnopqrstuv', 'Jean', 'Dupont']) {
    assert.ok(!text.includes(bad), `leaked: ${bad}`);
  }
  const idx = n => out.columns.indexOf(n);
  assert.equal(out.rows[0][idx('amount')], 100);   // amounts kept
  assert.equal(out.rows[1][idx('amount')], 112.5);
  assert.equal(out.rows[0][idx('id')], 1);
  assert.match(out.rows[0][idx('email')], /^personne\d+@masque\.invalid$/);
  assert.equal(out.rows[0][idx('email')], applyClassification({ columns: ['email'], rows: [[customers[0].email]] }, c, { vault }).rows[0][0]);   // stable
  assert.equal(vault.reveal(out.rows[0][idx('email')]), customers[0].email);
  // Without a table name: any column called email is masked, a free-text note still passes the detector.
  const free = applyClassification({ columns: ['notes'], rows: [[customers[0].notes]] }, c, { vault });
  assert.ok(!free.rows[0][0].includes('Dupont') || !customers[0].notes.includes('Dupont'));
  assert.ok(!free.rows[0][0].includes(`${customers[0].first_name} ${customers[0].last_name}`));
  // A column the classification does not know is still redacted when it holds personal data.
  const odd = applyClassification({ columns: ['x'], rows: [['write to jean.dupont@exemple-societe.fr'], [null], [3]] }, c, { vault });
  assert.ok(!odd.rows[0][0].includes('jean.dupont@exemple-societe.fr'));
  assert.equal(odd.rows[1][0], null);
  assert.equal(odd.rows[2][0], 3);
  assert.throws(() => applyClassification(r, c, {}));
  await src.close();
});

test('dictionaryFor lists the real values of the masked columns', async () => {
  const src = openSource({ type: 'sqlite', file: makeSqlite() });
  const c = await proposals(src);
  const dict = await dictionaryFor(src, c);
  const values = new Set(dict.map(d => d.value));
  assert.ok(values.has(customers[0].email));
  assert.ok(values.has('Dupont') || values.has('Martin'));
  assert.ok(!values.has('ACTIF'));
  assert.ok(![...values].some(v => v.startsWith('$2b$')));   // the dropped column is not listed
  assert.equal(dict.find(d => d.value === customers[0].email).kind, 'email');
  assert.equal(values.size, dict.length);
  assert.ok((await dictionaryFor(src, c, { cap: 10 })).length <= 10);
  // The dictionary makes the same values vanish in any other text.
  const vault = createVault();
  const out = redactText(`cat export.csv: ${customers[3].email} appelé ${customers[3].last_name}`, { vault, dictionary: dict });
  assert.ok(!out.text.includes(customers[3].email));
  assert.ok(!out.text.includes(customers[3].last_name));
  await src.close();
});

// ---------- PostgreSQL and MySQL (need a server: DECK_TEST_PG, DECK_TEST_MYSQL) ----------

function defFromUrl(url, type) {
  const u = new URL(url);
  return { id: type, name: type, type, host: u.hostname, port: Number(u.port) || undefined, database: u.pathname.slice(1), user: decodeURIComponent(u.username), options: { allowPublicKeyRetrieval: true } };
}

async function serverSuite(type, url, extra) {
  const def = defFromUrl(url, type);
  const password = decodeURIComponent(new URL(url).password);
  const src = openSource(def, { password });
  const loose = openSource(def, { password, _skipGuard: true });
  const id = type === 'postgres' ? n => `$${n}` : () => '?';
  try {
    assert.equal((await src.testConnection()).ok, true);
    await src.write('DROP TABLE IF EXISTS deck_orders');
    await src.write('DROP TABLE IF EXISTS deck_customers');
    await src.write('CREATE TABLE deck_customers (id INTEGER PRIMARY KEY, name VARCHAR(80), email VARCHAR(120), amount NUMERIC(10,2))');
    await src.write('CREATE TABLE deck_orders (id INTEGER PRIMARY KEY, customer_id INTEGER, total NUMERIC(10,2), FOREIGN KEY (customer_id) REFERENCES deck_customers(id))');
    for (let i = 1; i <= 30; i++) await src.write(`INSERT INTO deck_customers VALUES (${id(1)}, ${id(2)}, ${id(3)}, ${id(4)})`, [i, `${FIRST[i % 10]} ${LAST[i % 10]}`, `u${i}@exemple-societe.fr`, i * 1.5]);
    await src.write(`INSERT INTO deck_orders VALUES (1, ${id(1)}, 9.5)`, [1]);

    const s = await src.schema();
    const t = s.tables.find(x => x.name === 'deck_customers');
    assert.ok(t, 'table listed');
    assert.equal(t.columns.find(c => c.name === 'id').pk, true);
    assert.equal(s.tables.find(x => x.name === 'deck_orders').columns.find(c => c.name === 'customer_id').fk, true);
    assert.equal(t.columns.find(c => c.name === 'email').nullable, true);

    const q = await src.query(`SELECT name, amount FROM deck_customers WHERE id = ${id(1)}`, [2]);
    assert.deepEqual(q.columns, ['name', 'amount']);
    assert.equal(q.rows.length, 1);
    assert.equal(Number(q.rows[0][1]), 3);
    const lim = await src.query('SELECT id FROM deck_customers ORDER BY id', [], { limit: 10 });
    assert.equal(lim.rows.length, 10);
    assert.equal(lim.truncated, true);
    const all = await src.query('SELECT id FROM deck_customers', [], { limit: 30 });
    assert.equal(all.truncated, false);
    assert.equal((await src.sample('deck_customers', 4)).rows.length, 4);
    assert.equal((await src.query('EXPLAIN SELECT * FROM deck_customers')).rows.length > 0, true);
    const empty = await src.query('SELECT id FROM deck_customers WHERE id < 0');
    assert.deepEqual(empty.columns, ['id']);

    // Guard first.
    await assert.rejects(src.query('DELETE FROM deck_customers'), e => e.kind === 'refused');
    // Then the engine alone.
    for (const sql of ['DELETE FROM deck_customers', 'UPDATE deck_customers SET name = \'x\'', 'DROP TABLE deck_customers', 'CREATE TABLE evil (a INTEGER)', 'INSERT INTO deck_orders VALUES (5, 1, 1)']) {
      await assert.rejects(loose.query(sql), e => e instanceof DataSourceError && e.kind === 'readonly', sql);
    }
    assert.equal((await src.query('SELECT count(*) FROM deck_customers')).rows[0][0] + '', '30');

    // Timeout.
    await assert.rejects(loose.query(type === 'postgres' ? 'SELECT pg_sleep(5)' : 'SELECT SLEEP(5) FROM deck_customers', [], { timeoutMs: 500 }),
      e => e instanceof DataSourceError && (e.kind === 'timeout' || type === 'mysql'));

    // Write path.
    assert.deepEqual(await src.write(`UPDATE deck_customers SET name = ${id(1)} WHERE id <= 3`, ['Z']), { rowsAffected: 3 });
    await assert.rejects(src.write('DELETE FROM deck_orders; DELETE FROM deck_customers'), e => e.kind === 'refused');
    await assert.rejects(src.write('INSERT INTO deck_customers (id) VALUES (1)'), e => e instanceof DataSourceError);

    // Errors.
    await assert.rejects(src.query('SELECT * FROM missing_table_x'), e => e.kind === 'missing' && !/missing_table_x/.test(e.message));
    const bad = await openSource({ ...def, port: 1 }, { password }).testConnection();
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'Connexion à la source impossible.');
    const wrong = await openSource(def, { password: 'wrong-password' }).testConnection();
    assert.equal(wrong.ok, false);
    assert.equal(wrong.error, 'Identifiants refusés par la source.');
    assert.ok(!wrong.error.includes('127.0.0.1'));

    // Classification and masking end to end.
    const samples = { deck_customers: await src.sample('deck_customers', 50) };
    const key = tableKey(t);
    const c = classify(s, { [key]: samples.deck_customers }, { detect });
    assert.equal(c[key].email.action, 'mask');
    assert.equal(c[key].amount.action, 'keep');
    const vault = createVault();
    const masked = applyClassification(await src.query('SELECT * FROM deck_customers WHERE id = 5'), c, { vault, table: key });
    assert.ok(!JSON.stringify(masked).includes('u5@exemple-societe.fr'));
    assert.ok((await dictionaryFor(src, c)).some(d => d.value === 'u5@exemple-societe.fr'));
    if (extra) await extra(src, loose);
  } finally {
    await src.write('DROP TABLE IF EXISTS deck_orders').catch(() => {});
    await src.write('DROP TABLE IF EXISTS deck_customers').catch(() => {});
    await src.close(); await loose.close();
  }
}

test('postgres integration', { skip: !process.env.DECK_TEST_PG && 'set DECK_TEST_PG' }, async () => {
  await serverSuite('postgres', process.env.DECK_TEST_PG, async (src, loose) => {
    // Even a query that tries to switch the transaction to read-write is stopped by the engine.
    await assert.rejects(loose.query("SELECT set_config('transaction_read_only', 'off', true)"), e => e instanceof DataSourceError);
    assert.equal((await src.query('SELECT count(*) FROM deck_customers')).rows[0][0] + '', '30');
  });
});

test('mysql integration', { skip: !process.env.DECK_TEST_MYSQL && 'set DECK_TEST_MYSQL' }, async () => {
  await serverSuite('mysql', process.env.DECK_TEST_MYSQL);
});

test('sql server: the classifier only (no server in the test setup)', () => {
  assert.equal(classifySql('SELECT TOP 5 * FROM dbo.t', 'sqlserver').ok, true);
  assert.equal(classifySql('EXEC sp_who', 'sqlserver').ok, false);
});
