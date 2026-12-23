// Errors of the data gateway. `message` is for the user (French, no host, no code, no stack).
// `detail` is for the logs. `kind` lets the caller react: refused, connect, auth, timeout, readonly, missing, syntax,
// file, toolarge, empty, unsupported, other.

export class DataSourceError extends Error {
  constructor(message, detail = '', kind = 'other') {
    super(message);
    this.name = 'DataSourceError';
    this.detail = String(detail || '');
    this.kind = kind;
  }
}

const RULES = [
  ['connect', /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNRESET|ESOCKET|ETIMEDOUT|Connection terminated|connection timeout|Failed to connect|getaddrinfo|ECONNCLOSED|ENOTOPEN|Can't connect/i, 'Connexion à la source impossible.'],
  ['auth', /PUBLIC_KEY_RETRIEVAL/, 'La source exige une connexion chiffrée : activez SSL.'],
  ['auth', /28P01|28000|ER_ACCESS_DENIED|ELOGIN|password authentication|Access denied|Login failed|no pg_hba/i, 'Identifiants refusés par la source.'],
  ['readonly', /readonly|read-only|read only|25006|ER_CANT_EXECUTE_IN_READ_ONLY/i, 'Cette opération est refusée : la source est en lecture seule.'],
  ['timeout', /57014|ER_QUERY_TIMEOUT|ETIMEOUT|statement timeout|max_execution_time|timed out|interrupted|Lock request time out|execution time exceeded/i, 'La requête a dépassé le temps maximum.'],
  ['missing', /42P01|42703|ER_NO_SUCH_TABLE|ER_BAD_FIELD_ERROR|ER_BAD_DB_ERROR|no such (table|column)|does not exist|Invalid object name|Invalid column name|Unknown (column|table|database)|doesn't exist/i, 'Table ou colonne introuvable.'],
  ['syntax', /42601|ER_PARSE_ERROR|syntax error|incomplete input|You have an error in your SQL|Incorrect syntax|unrecognized token/i, 'La requête est mal écrite.'],
];

/** Turns any error of a driver into a DataSourceError with a plain French message. */
export function toUserError(e) {
  if (e instanceof DataSourceError) return e;
  const msg = String(e?.message ?? e);
  const code = String(e?.code ?? e?.number ?? '');
  const detail = `${code} ${msg}`.trim();
  if (e?.code === 'toolarge') return new DataSourceError('Ce fichier dépasse la taille maximale de 200 Mo.', detail, 'toolarge');
  if (e?.code === 'empty') return new DataSourceError('Ce fichier est vide.', detail, 'empty');
  if (e?.code === 'ENOENT' || e?.code === 'file' || e?.code === 'EISDIR') return new DataSourceError('Fichier introuvable.', detail, 'file');
  if (e?.code === 'EACCES') return new DataSourceError('Le fichier ne peut pas être lu.', detail, 'file');
  if (/file is not a database|SQLITE_NOTADB|unable to open database/i.test(msg)) return new DataSourceError('Ce fichier n\'est pas une base lisible.', detail, 'file');
  for (const [kind, re, text] of RULES) if (re.test(detail)) return new DataSourceError(text, detail, kind);
  return new DataSourceError('La source a refusé la requête.', detail, 'other');
}
