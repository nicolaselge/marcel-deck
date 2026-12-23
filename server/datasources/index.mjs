// The data gateway: lets the deck read real databases and data files for Claude, so that Claude never holds a
// credential and never sees a real value (the caller pseudonymises the result, see classify.mjs and ../privacy).
//
// Read path: query() and sample() are read only, locked twice.
//   1. sqlguard.mjs accepts one SELECT / WITH / EXPLAIN / SHOW / DESCRIBE / read-only PRAGMA and nothing else.
//   2. The engine itself refuses writes: SQLite opened read only; PostgreSQL BEGIN READ ONLY; MySQL a read-only session and START TRANSACTION READ ONLY;
//      SQL Server a transaction that is always rolled back. For SQL Server (and for any server), a login that has only
//      read rights is recommended: it is the one lock that does not depend on this code.
// Write path: write() runs one statement in a transaction. The caller asks the user first.
//
// Placeholders in `params`: ? for SQLite, MySQL and CSV; $1, $2... for PostgreSQL; @p1, @p2... for SQL Server.
import { makeDriver } from './drivers.mjs';
import { classifySql, singleStatement, GuardError } from './sqlguard.mjs';
import { DataSourceError, toUserError } from './errors.mjs';

export { DataSourceError, classifySql };

const DIALECT = { sqlite: 'sqlite', csv: 'sqlite', postgres: 'postgres', mysql: 'mysql', sqlserver: 'sqlserver' };
const clamp = (n, lo, hi, d) => (Number.isFinite(Number(n)) ? Math.min(hi, Math.max(lo, Math.floor(Number(n)))) : d);

/** A value that can travel as JSON and be read by a person. */
function plain(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (v instanceof Uint8Array) return `<binaire ${v.length} octets>`;
  return v;
}

/**
 * Opens a data source. Nothing connects until the first call.
 * @param {{id?, name?, type: 'sqlite'|'postgres'|'mysql'|'sqlserver'|'csv', file?, host?, port?, database?, user?, ssl?, options?}} def
 * @param {{password?: string, _skipGuard?: boolean}} [opts] `_skipGuard` is for tests only: it turns off the classifier so that
 *   the engine lock can be tested alone.
 */
export function openSource(def, { password, _skipGuard = false } = {}) {
  if (!def || !DIALECT[def.type]) throw new DataSourceError('Type de source inconnu.', `unknown type ${def?.type}`, 'unsupported');
  const dialect = DIALECT[def.type];
  let driverP = null, schemaP = null;
  const driver = () => (driverP ||= makeDriver(def, password).catch(e => { driverP = null; throw e; }));
  const guarded = async fn => { try { return await fn(); } catch (e) { throw toUserError(e); } };

  const read = async (sql, params, { limit = 500, timeoutMs = 30000 } = {}) => {
    const d = await driver();
    const t0 = Date.now();
    const r = await d.run(sql, params, { limit: clamp(limit, 1, 100000, 500), timeoutMs: clamp(timeoutMs, 100, 600000, 30000) });
    return { columns: r.columns, rows: r.rows.map(row => Array.from(row, plain)), truncated: r.truncated, ms: Date.now() - t0 };
  };

  const self = {
    id: def.id, name: def.name, type: def.type,

    /** {tables: [{name, schema?, columns: [{name, type, nullable, pk?, fk?}], rowsEstimate?}]} */
    schema() {
      return guarded(async () => (schemaP ||= (await driver()).schema().catch(e => { schemaP = null; throw e; })));
    },

    /** The first rows of a table: {columns, rows}. The table must exist in schema(). */
    sample(table, n = 50) {
      return guarded(async () => {
        const name = typeof table === 'string' ? table : table?.name;
        const tables = (await self.schema()).tables;
        const t = tables.find(x => x.name === name || (x.schema && `${x.schema}.${x.name}` === name));
        if (!t) throw new DataSourceError('Table introuvable.', `unknown table ${name}`, 'missing');
        const r = await read((await driver()).sampleSql(t, clamp(n, 1, 1000, 50)), [], { limit: 1000 });
        return { columns: r.columns, rows: r.rows };
      });
    },

    /** Runs one read-only statement. {columns, rows (arrays), truncated, ms}. `limit` rows at most, fetched as limit + 1. */
    query(sql, params = [], opts = {}) {
      return guarded(async () => {
        if (!_skipGuard) {
          const c = classifySql(sql, dialect);
          if (!c.ok) throw new DataSourceError('Requête refusée : seules les lectures (SELECT) sont permises.', c.reason, 'refused');
        }
        return read(sql, Array.isArray(params) ? params : [], opts);
      });
    },

    /** Runs one statement that changes data, in a transaction. The caller must have the user's consent before. */
    write(sql, params = []) {
      return guarded(async () => {
        let one;
        try { one = singleStatement(sql, dialect); } catch (e) {
          if (e instanceof GuardError) throw new DataSourceError('Une seule instruction à la fois est permise.', e.reason, 'refused');
          throw e;
        }
        const r = await (await driver()).exec(one, Array.isArray(params) ? params : []);
        schemaP = null;
        return { rowsAffected: r.rowsAffected };
      });
    },

    /** {ok, error?, ms}. Never throws. */
    async testConnection() {
      const t0 = Date.now();
      try { await (await driver()).ping(); return { ok: true, ms: Date.now() - t0 }; }
      catch (e) { const u = toUserError(e); return { ok: false, error: u.message, detail: u.detail, ms: Date.now() - t0 }; }
    },

    async close() {
      const p = driverP;
      driverP = null; schemaP = null;
      try { (await p)?.close(); } catch { /* nothing to close */ }
    },
  };
  return self;
}
