// The engines. Every driver has the same small shape:
//   dialect                         'sqlite' | 'postgres' | 'mysql' | 'sqlserver'
//   run(sql, params, {limit, timeoutMs})  -> {columns, rows (arrays), truncated}   read-only at the engine level
//   exec(sql, params)               -> {rowsAffected}                              the write path, one transaction
//   schema()                        -> {tables}
//   sampleSql(table, n)             quoted SELECT for a table of schema()
//   ping()                          -> void, throws when the source cannot be reached
//   close()
// The classifier (sqlguard.mjs) is the first lock; what each run() does to the engine is the second one.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DataSourceError } from './errors.mjs';
import { readCsvFile, inferTypes } from './csv.mjs';

const CONNECT_MS = 10000;
const qDouble = s => `"${String(s).replace(/"/g, '""')}"`;
const qTick = s => `\`${String(s).replace(/`/g, '``')}\``;
const qBracket = s => `[${String(s).replace(/\]/g, ']]')}]`;
const ms = n => Math.max(100, Math.floor(n));

// ---------- SQLite (a file, or the in-memory copy of a CSV) ----------

function sqliteRun(db, sql, params, { limit, timeoutMs }) {
  const stmt = db.prepare(sql);
  stmt.setReturnArrays(true);
  const columns = stmt.columns().map(c => c.name);
  const rows = [];
  let truncated = false;
  const t0 = Date.now();
  // The engine is synchronous: the time is checked between two rows (a single very slow step cannot be interrupted).
  for (const row of stmt.iterate(...params)) {
    if (rows.length >= limit) { truncated = true; break; }
    rows.push(row);
    if (Date.now() - t0 > timeoutMs) throw new Error('timed out');
  }
  return { columns, rows, truncated };
}

function sqliteSchema(db) {
  const tables = [];
  const names = db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  for (const { name } of names) {
    const fks = new Set(db.prepare(`PRAGMA foreign_key_list(${qDouble(name)})`).all().map(f => f.from));
    const columns = db.prepare(`PRAGMA table_info(${qDouble(name)})`).all().map(c => ({
      name: c.name, type: c.type || '', nullable: !c.notnull && !c.pk,
      ...(c.pk ? { pk: true } : {}), ...(fks.has(c.name) ? { fk: true } : {}),
    }));
    let rowsEstimate;
    try { rowsEstimate = Number(db.prepare(`SELECT count(*) AS n FROM ${qDouble(name)}`).get().n); } catch { /* a broken view */ }
    tables.push({ name, columns, ...(rowsEstimate !== undefined ? { rowsEstimate } : {}) });
  }
  return { tables };
}

function sqliteFile(def) {
  if (!def.file) throw new DataSourceError('Fichier introuvable.', 'no file in the definition', 'file');
  const file = path.resolve(def.file);
  let db = null;
  const open = () => {
    if (!db) {
      fs.accessSync(file, fs.constants.R_OK);
      db = new DatabaseSync(file, { readOnly: true });
      db.exec('PRAGMA query_only = ON');
    }
    return db;
  };
  return {
    dialect: 'sqlite',
    async run(sql, params, o) { return sqliteRun(open(), sql, params, o); },
    async exec(sql, params) {
      const w = new DatabaseSync(file);
      try {
        w.exec('BEGIN');
        try {
          const r = w.prepare(sql).run(...params);
          w.exec('COMMIT');
          return { rowsAffected: Number(r.changes) };
        } catch (e) { try { w.exec('ROLLBACK'); } catch { /* already closed */ } throw e; }
      } finally { w.close(); }
    },
    async schema() { return sqliteSchema(open()); },
    sampleSql: (t, n) => `SELECT * FROM ${qDouble(t.name)} LIMIT ${n}`,
    async ping() { open().prepare('SELECT 1').get(); },
    close() { try { db?.close(); } catch { /* already closed */ } db = null; },
  };
}

function csvFile(def) {
  if (!def.file) throw new DataSourceError('Fichier introuvable.', 'no file in the definition', 'file');
  const file = path.resolve(def.file);
  let db = null, table = null;
  const load = () => {
    if (db) return db;
    const { header, rows } = readCsvFile(file);
    const types = inferTypes(header, rows);
    table = path.basename(file, path.extname(file)).replace(/[^A-Za-z0-9_]/g, '_') || 'data';
    if (/^\d/.test(table)) table = 't_' + table;
    const mem = new DatabaseSync(':memory:');
    mem.exec(`CREATE TABLE ${qDouble(table)} (${header.map((h, i) => `${qDouble(h)} ${types[i]}`).join(', ')})`);
    const ins = mem.prepare(`INSERT INTO ${qDouble(table)} VALUES (${header.map(() => '?').join(', ')})`);
    mem.exec('BEGIN');
    for (const r of rows) {
      ins.run(...header.map((_, i) => {
        const v = r[i];
        if (v === undefined || v === '') return null;
        if (types[i] === 'INTEGER') return Number(v);
        if (types[i] === 'REAL') return Number(v.replace(',', '.'));
        return v;
      }));
    }
    mem.exec('COMMIT');
    mem.exec('PRAGMA query_only = ON');
    db = mem;
    return db;
  };
  return {
    dialect: 'sqlite',
    async run(sql, params, o) { return sqliteRun(load(), sql, params, o); },
    async exec() { throw new DataSourceError('Un fichier CSV ne peut pas être modifié.', 'csv is read only', 'unsupported'); },
    async schema() { const s = sqliteSchema(load()); return s; },
    sampleSql: (t, n) => `SELECT * FROM ${qDouble(t.name)} LIMIT ${n}`,
    async ping() { load(); },
    close() { try { db?.close(); } catch { /* already closed */ } db = null; },
  };
}

// ---------- PostgreSQL ----------

async function postgres(def, password) {
  const pg = (await import('pg')).default;
  const { default: Cursor } = await import('pg-cursor');
  const cfg = () => ({
    host: def.host, port: def.port || 5432, database: def.database, user: def.user, password,
    ssl: def.ssl ? { rejectUnauthorized: def.options?.rejectUnauthorized !== false } : false,
    connectionTimeoutMillis: CONNECT_MS, application_name: 'marcel-deck',
  });
  const connect = async () => {
    const c = new pg.Client(cfg());
    c.on('error', () => { /* a lost connection shows up on the running query */ });
    await c.connect();
    return c;
  };
  return {
    dialect: 'postgres',
    async run(sql, params, { limit, timeoutMs }) {
      const c = await connect();
      try {
        await c.query('BEGIN READ ONLY');
        await c.query(`SET LOCAL statement_timeout = ${ms(timeoutMs)}`);
        const cur = c.query(new Cursor(sql, params, { rowMode: 'array' }));
        const got = await cur.read(limit + 1);
        const columns = (cur._result?.fields || []).map(f => f.name);
        await cur.close();
        await c.query('ROLLBACK');
        return { columns, rows: got.slice(0, limit), truncated: got.length > limit };
      } finally { await c.end().catch(() => {}); }
    },
    async exec(sql, params) {
      const c = await connect();
      try {
        await c.query('BEGIN');
        try {
          const r = await c.query(sql, params);
          await c.query('COMMIT');
          return { rowsAffected: r.rowCount ?? 0 };
        } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
      } finally { await c.end().catch(() => {}); }
    },
    async schema() {
      const c = await connect();
      try {
        const cols = (await c.query(`SELECT c.table_schema, c.table_name, c.column_name, c.data_type, c.is_nullable
          FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
          WHERE c.table_schema NOT IN ('pg_catalog', 'information_schema') AND t.table_type IN ('BASE TABLE', 'VIEW')
          ORDER BY c.table_schema, c.table_name, c.ordinal_position`)).rows;
        const keys = (await c.query(`SELECT tc.table_schema, tc.table_name, kcu.column_name, tc.constraint_type
          FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu
            USING (constraint_schema, constraint_name, table_name)
          WHERE tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY') AND tc.table_schema NOT IN ('pg_catalog', 'information_schema')`)).rows;
        const est = (await c.query(`SELECT n.nspname AS s, r.relname AS t, r.reltuples::bigint AS n FROM pg_class r
          JOIN pg_namespace n ON n.oid = r.relnamespace WHERE r.relkind IN ('r', 'p', 'm')`)).rows;
        return groupSchema(cols.map(r => ({ schema: r.table_schema, table: r.table_name, name: r.column_name, type: r.data_type, nullable: r.is_nullable === 'YES' })),
          keys.map(r => ({ schema: r.table_schema, table: r.table_name, name: r.column_name, kind: r.constraint_type })),
          est.map(r => ({ schema: r.s, table: r.t, n: Number(r.n) })));
      } finally { await c.end().catch(() => {}); }
    },
    sampleSql: (t, n) => `SELECT * FROM ${t.schema ? qDouble(t.schema) + '.' : ''}${qDouble(t.name)} LIMIT ${n}`,
    async ping() { const c = await connect(); await c.end().catch(() => {}); },
    close() {},
  };
}

// ---------- MySQL / MariaDB ----------

async function mysql(def, password) {
  const my = (await import('mysql2/promise')).default;
  const connect = () => my.createConnection({
    host: def.host, port: def.port || 3306, database: def.database, user: def.user, password,
    ssl: def.ssl ? { rejectUnauthorized: def.options?.rejectUnauthorized !== false } : undefined,
    connectTimeout: CONNECT_MS, multipleStatements: false, allowPublicKeyRetrieval: def.options?.allowPublicKeyRetrieval === true, dateStrings: true, supportBigNumbers: true, bigNumberStrings: false,
  });
  return {
    dialect: 'mysql',
    async run(sql, params, { limit, timeoutMs }) {
      const c = await connect();
      let destroyed = false;
      try {
        // max_execution_time only exists on MySQL 5.7.8+ (not MariaDB): the engine refusal is not fatal.
        await c.query(`SET SESSION max_execution_time = ${ms(timeoutMs)}`).catch(() => {});
        // The session default too: DDL ends a transaction by itself, and only a read-only session stops it.
        await c.query('SET SESSION TRANSACTION READ ONLY');
        await c.query('START TRANSACTION READ ONLY');
        const q = c.connection.query({ sql, values: params, rowsAsArray: true });
        const out = await new Promise((resolve, reject) => {
          const rows = [];
          let columns = [], truncated = false;
          const s = q.stream({ highWaterMark: 64 });
          q.on('fields', f => { columns = f.map(x => x.name); });
          s.on('data', row => {
            if (truncated) return;
            if (rows.length >= limit) { truncated = true; destroyed = true; c.destroy(); resolve({ columns, rows, truncated }); return; }
            rows.push(row);
          });
          const fail = e => (truncated ? resolve({ columns, rows, truncated }) : reject(e));
          // A statement without a result set (an OK packet) ends the query but not always the stream: listen to both.
          s.on('error', fail);
          q.on('error', fail);
          s.on('end', () => resolve({ columns, rows, truncated }));
          q.on('end', () => resolve({ columns, rows, truncated }));
        });
        if (!destroyed) await c.query('ROLLBACK');
        return out;
      } finally { if (!destroyed) await c.end().catch(() => {}); }
    },
    async exec(sql, params) {
      const c = await connect();
      try {
        await c.query('START TRANSACTION');
        try {
          const [r] = await c.query(sql, params);
          await c.query('COMMIT');
          return { rowsAffected: r.affectedRows ?? 0 };
        } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
      } finally { await c.end().catch(() => {}); }
    },
    async schema() {
      const c = await connect();
      try {
        const [cols] = await c.query(`SELECT c.TABLE_SCHEMA s, c.TABLE_NAME t, c.COLUMN_NAME n, c.DATA_TYPE ty, c.IS_NULLABLE nl, c.COLUMN_KEY k
          FROM information_schema.COLUMNS c JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
          WHERE c.TABLE_SCHEMA = DATABASE() ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`);
        const [fks] = await c.query(`SELECT TABLE_NAME t, COLUMN_NAME n FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL`);
        const [est] = await c.query('SELECT TABLE_NAME t, TABLE_ROWS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()');
        return groupSchema(cols.map(r => ({ table: r.t, name: r.n, type: r.ty, nullable: r.nl === 'YES' })),
          [...cols.filter(r => r.k === 'PRI').map(r => ({ table: r.t, name: r.n, kind: 'PRIMARY KEY' })), ...fks.map(r => ({ table: r.t, name: r.n, kind: 'FOREIGN KEY' }))],
          est.map(r => ({ table: r.t, n: Number(r.n) })));
      } finally { await c.end().catch(() => {}); }
    },
    sampleSql: (t, n) => `SELECT * FROM ${qTick(t.name)} LIMIT ${n}`,
    async ping() { const c = await connect(); await c.end().catch(() => {}); },
    close() {},
  };
}

// ---------- SQL Server ----------
// Not covered by an integration test (no server in the test setup). A login with only read rights is recommended:
// the transaction below is always rolled back, but only the rights of the login really stop a write.

async function sqlserver(def, password) {
  const mssql = (await import('mssql')).default;
  const connect = async timeoutMs => {
    const pool = new mssql.ConnectionPool({
      server: def.host, port: def.port || 1433, database: def.database, user: def.user, password,
      connectionTimeout: CONNECT_MS, requestTimeout: timeoutMs || 30000,
      options: { encrypt: def.ssl !== false, trustServerCertificate: def.options?.trustServerCertificate === true, readOnlyIntent: true },
    });
    pool.on('error', () => { /* shows up on the running query */ });
    await pool.connect();
    return pool;
  };
  return {
    dialect: 'sqlserver',
    async run(sql, params, { limit, timeoutMs }) {
      const pool = await connect(timeoutMs);
      const tx = new mssql.Transaction(pool);
      try {
        await tx.begin();
        await new mssql.Request(tx).batch(`SET LOCK_TIMEOUT ${ms(timeoutMs)}`);
        const req = new mssql.Request(tx);
        req.stream = true;
        req.arrayRowMode = true;
        params.forEach((p, i) => req.input(`p${i + 1}`, p));
        const rows = [];
        let columns = [], truncated = false;
        await new Promise((resolve, reject) => {
          req.on('recordset', cols => {
            columns = Array.isArray(cols) ? cols.map(c => c.name) : Object.values(cols).sort((a, b) => a.index - b.index).map(c => c.name);
          });
          req.on('row', row => {
            if (truncated) return;
            if (rows.length >= limit) { truncated = true; req.cancel(); return; }
            rows.push(row);
          });
          req.on('error', e => (truncated ? resolve() : reject(e)));
          req.on('done', () => resolve());
          req.query(sql);
        });
        return { columns, rows, truncated };
      } finally {
        await tx.rollback().catch(() => {});
        await pool.close().catch(() => {});
      }
    },
    async exec(sql, params) {
      const pool = await connect();
      const tx = new mssql.Transaction(pool);
      try {
        await tx.begin();
        const req = new mssql.Request(tx);
        params.forEach((p, i) => req.input(`p${i + 1}`, p));
        const r = await req.query(sql);
        await tx.commit();
        return { rowsAffected: (r.rowsAffected || []).reduce((a, b) => a + b, 0) };
      } catch (e) { await tx.rollback().catch(() => {}); throw e; }
      finally { await pool.close().catch(() => {}); }
    },
    async schema() {
      const pool = await connect();
      try {
        const q = async s => (await pool.request().query(s)).recordset;
        const cols = await q(`SELECT c.TABLE_SCHEMA s, c.TABLE_NAME t, c.COLUMN_NAME n, c.DATA_TYPE ty, c.IS_NULLABLE nl
          FROM INFORMATION_SCHEMA.COLUMNS c JOIN INFORMATION_SCHEMA.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
          ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION`);
        const keys = await q(`SELECT tc.TABLE_SCHEMA s, tc.TABLE_NAME t, k.COLUMN_NAME n, tc.CONSTRAINT_TYPE ct
          FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k ON k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME AND k.TABLE_SCHEMA = tc.TABLE_SCHEMA
          WHERE tc.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'FOREIGN KEY')`);
        const est = await q(`SELECT s.name s, t.name t, SUM(p.rows) n FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id
          JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0, 1) GROUP BY s.name, t.name`);
        return groupSchema(cols.map(r => ({ schema: r.s, table: r.t, name: r.n, type: r.ty, nullable: r.nl === 'YES' })),
          keys.map(r => ({ schema: r.s, table: r.t, name: r.n, kind: r.ct })), est.map(r => ({ schema: r.s, table: r.t, n: Number(r.n) })));
      } finally { await pool.close().catch(() => {}); }
    },
    sampleSql: (t, n) => `SELECT TOP ${n} * FROM ${t.schema ? qBracket(t.schema) + '.' : ''}${qBracket(t.name)}`,
    async ping() { const p = await connect(); await p.close().catch(() => {}); },
    close() {},
  };
}

/** Builds {tables} from flat lists of columns, keys and row estimates. */
function groupSchema(cols, keys, est) {
  const tables = new Map();
  const id = (s, t) => `${s || ''}\0${t}`;
  for (const c of cols) {
    const k = id(c.schema, c.table);
    if (!tables.has(k)) tables.set(k, { name: c.table, ...(c.schema ? { schema: c.schema } : {}), columns: [] });
    tables.get(k).columns.push({ name: c.name, type: c.type, nullable: c.nullable });
  }
  for (const k of keys) {
    const col = tables.get(id(k.schema, k.table))?.columns.find(c => c.name === k.name);
    if (col) col[k.kind === 'PRIMARY KEY' ? 'pk' : 'fk'] = true;
  }
  for (const e of est) {
    const t = tables.get(id(e.schema, e.table));
    if (t && Number.isFinite(e.n) && e.n >= 0) t.rowsEstimate = e.n;
  }
  return { tables: [...tables.values()] };
}

export async function makeDriver(def, password) {
  switch (def.type) {
    case 'sqlite': return sqliteFile(def);
    case 'csv': return csvFile(def);
    case 'postgres': return postgres(def, password);
    case 'mysql': return mysql(def, password);
    case 'sqlserver': return sqlserver(def, password);
    default: throw new DataSourceError('Type de source inconnu.', `unknown type ${def.type}`, 'unsupported');
  }
}
