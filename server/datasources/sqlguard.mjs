// The statement classifier: the first of the two read-only locks of the data gateway (the second one is the engine).
//
// A statement is accepted only if, once comments and string literals are removed, it is ONE statement that starts with
// SELECT, WITH, EXPLAIN, SHOW, DESCRIBE, a read-only PRAGMA or VALUES, and holds none of the words that write, lock,
// run a procedure or touch the file system. The rule is strict on purpose: a rare false refusal costs a rewrite of the
// query (quote the name), a false acceptance costs data.

const DIALECTS = new Set(['sqlite', 'postgres', 'mysql', 'sqlserver']);

const FIRST = new Set(['select', 'with', 'explain', 'show', 'describe', 'desc', 'pragma', 'values']);
const PRAGMAS = new Set(['table_info', 'table_xinfo', 'table_list', 'index_list', 'index_info', 'index_xinfo', 'foreign_key_list', 'database_list', 'collation_list']);

// Words refused anywhere in the statement (a data-modifying CTE hides after WITH, an INTO after SELECT...).
const FORBIDDEN = new Set([
  'insert', 'update', 'delete', 'drop', 'alter', 'create', 'truncate', 'grant', 'revoke', 'merge', 'into', 'rename',
  'attach', 'detach', 'vacuum', 'reindex', 'call', 'exec', 'execute', 'copy', 'load', 'set', 'lock', 'unlock', 'begin',
  'commit', 'rollback', 'savepoint', 'release', 'use', 'handler', 'prepare', 'deallocate', 'import', 'bulk', 'declare',
  'outfile', 'dumpfile', 'load_file', 'load_extension', 'readfile', 'writefile', 'edit',
  'openrowset', 'opendatasource', 'openquery', 'openxml', 'sysobjects_write',
  'nextval', 'setval', 'set_config', 'pg_terminate_backend', 'pg_cancel_backend', 'pg_reload_conf', 'pg_rotate_logfile',
  'pg_switch_wal', 'pg_create_restore_point', 'pg_logical_emit_message', 'txid_current', 'dblink',
]);
// Prefixes: lo_import, lo_export..., dblink_exec, pg_read_file, pg_ls_dir, sp_executesql, xp_cmdshell, pg_file_*.
const FORBIDDEN_PREFIX = ['lo_', 'dblink', 'pg_read_', 'pg_ls_', 'pg_file_', 'pg_stat_file', 'sp_', 'xp_', 'pg_advisory_'];

export class GuardError extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

const isWord = c => /[A-Za-z0-9_$@#\u0080-￿]/.test(c);

/**
 * Splits a statement into tokens, dropping comments and literals.
 * Tokens: {t:'w', v} word (lowercase), {t:'s'} string, {t:'q'} quoted identifier, {t:'p', v} punctuation.
 * Throws GuardError when a string or a comment is not closed, or when a comment could hide code from us.
 */
export function tokenize(sql, dialect) {
  const out = [];
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql[i], d = sql[i + 1];
    if (/\s/.test(c)) { i++; continue; }
    // Comments.
    const dash = c === '-' && d === '-' && (dialect !== 'mysql' || i + 2 >= n || /[\s\x00-\x1f]/.test(sql[i + 2]));
    if (dash || (c === '#' && dialect === 'mysql')) {
      const e = sql.indexOf('\n', i);
      i = e < 0 ? n : e + 1;
      continue;
    }
    if (c === '/' && d === '*') {
      if (dialect === 'mysql' && (sql[i + 2] === '!' || sql[i + 2] === '+')) throw new GuardError('Commentaire exécutable refusé');
      let depth = 1, j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2; }
        else if (sql[j] === '/' && sql[j + 1] === '*') {
          if (dialect !== 'postgres' && dialect !== 'sqlserver') throw new GuardError('Commentaire imbriqué refusé');
          depth++; j += 2;
        } else j++;
      }
      if (depth > 0) throw new GuardError('Commentaire non fermé');
      i = j;
      continue;
    }
    // Strings and quoted identifiers.
    if (c === "'" || c === '"' || c === '`') {
      const backslash = dialect === 'mysql' || (dialect === 'postgres' && c === "'" && /[eE]/.test(sql[i - 1] || '') && !isWord(sql[i - 2] || ' '));
      let j = i + 1, closed = false;
      while (j < n) {
        if (backslash && sql[j] === '\\') { j += 2; continue; }
        if (sql[j] === c) {
          if (sql[j + 1] === c) { j += 2; continue; }
          closed = true; j++; break;
        }
        j++;
      }
      if (!closed) throw new GuardError('Texte non fermé');
      const isString = c === "'" || (c === '"' && dialect === 'mysql');
      out.push({ t: isString ? 's' : 'q' });
      i = j;
      continue;
    }
    if (c === '[' && (dialect === 'sqlserver' || dialect === 'sqlite')) {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === ']') { if (sql[j + 1] === ']' && dialect === 'sqlserver') { j += 2; continue; } break; }
        j++;
      }
      if (j >= n) throw new GuardError('Identifiant non fermé');
      out.push({ t: 'q' });
      i = j + 1;
      continue;
    }
    if (c === '$' && dialect === 'postgres') {
      const m = /^\$([A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/.exec(sql.slice(i, i + 80));
      if (m) {
        const end = sql.indexOf(m[0], i + m[0].length);
        if (end < 0) throw new GuardError('Texte non fermé');
        out.push({ t: 's' });
        i = end + m[0].length;
        continue;
      }
    }
    if (isWord(c)) {
      let j = i + 1;
      while (j < n && isWord(sql[j])) j++;
      out.push({ t: 'w', v: sql.slice(i, j).toLowerCase() });
      i = j;
      continue;
    }
    out.push({ t: 'p', v: c });
    i++;
  }
  return out;
}

/**
 * Decides if a statement may run on the read path.
 * @returns {{ok: boolean, reason?: string}}
 */
export function classifySql(sql, dialect = 'postgres') {
  try {
    if (typeof sql !== 'string') throw new GuardError('Requête vide');
    if (!DIALECTS.has(dialect)) throw new GuardError('Dialecte inconnu');
    if (sql.includes('\0')) throw new GuardError('Caractère interdit');
    const tokens = tokenize(sql, dialect);
    while (tokens.length && tokens.at(-1).t === 'p' && tokens.at(-1).v === ';') tokens.pop();
    if (!tokens.length) throw new GuardError('Requête vide');
    if (tokens.some(t => t.t === 'p' && t.v === ';')) throw new GuardError('Plusieurs instructions refusées');
    let k = 0;
    while (tokens[k]?.t === 'p' && tokens[k].v === '(') k++;
    const first = tokens[k];
    if (first?.t !== 'w' || !FIRST.has(first.v)) throw new GuardError('Seules les lectures sont permises');
    if (first.v === 'pragma') {
      const name = tokens.slice(k + 1).find(t => t.t === 'w');
      if (!name || !PRAGMAS.has(name.v)) throw new GuardError('PRAGMA refusé');
      if (tokens.some(t => t.t === 'p' && t.v === '=')) throw new GuardError('PRAGMA en écriture refusé');
    }
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.t !== 'w') continue;
      if (FORBIDDEN.has(t.v) || FORBIDDEN_PREFIX.some(p => t.v.startsWith(p))) throw new GuardError(`Mot refusé : ${t.v}`);
      if (t.v === 'for' && tokens[i + 1]?.t === 'w' && ['update', 'share', 'no', 'key'].includes(tokens[i + 1].v)) throw new GuardError('Verrou de lecture refusé');
    }
    return { ok: true };
  } catch (e) {
    if (e instanceof GuardError) return { ok: false, reason: e.reason };
    throw e;
  }
}

/** For the write path: exactly one statement, not empty. Returns the statement without its final semicolon. */
export function singleStatement(sql, dialect = 'postgres') {
  if (typeof sql !== 'string') throw new GuardError('Requête vide');
  const tokens = tokenize(sql, dialect);
  while (tokens.length && tokens.at(-1).t === 'p' && tokens.at(-1).v === ';') tokens.pop();
  if (!tokens.length) throw new GuardError('Requête vide');
  if (tokens.some(t => t.t === 'p' && t.v === ';')) throw new GuardError('Plusieurs instructions refusées');
  return sql.replace(/[\s;]+$/, '');
}
