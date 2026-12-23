// The privacy level of a session: which level counts now, and what changes when it moves. Pure functions.
//
// The level comes from the chain of settings (app > org > space > session, key `privacy`). Two things change it:
//   floor    a session that ran at 'vault' keeps session.privacyFloor = 'vault' and never goes below it.
//   opening  session.privacyOpenUntil (ms): while it lasts, a 'protected' session works as 'discreet'. Never in a vault.
export const LEVELS = ['open', 'discreet', 'protected', 'vault'];
export const rank = l => Math.max(0, LEVELS.indexOf(l));
export const levelOf = v => (LEVELS.includes(v) ? v : 'open');
export const OPEN_MINUTES = 15, MAX_OPEN_MINUTES = 120;

const highest = (a, b) => (rank(a) >= rank(b) ? a : b);

/** The level a list of settings gives (the first that sets it). */
export function configured(chain) {
  for (let i = 0; i < chain.length; i++) {
    const v = chain[i]?.privacy;
    if (LEVELS.includes(v)) return { level: v, at: i };
  }
  return { level: 'open', at: -1 };
}

/** Which level of the chain gave a value: 'session', 'space', 'org' or 'app'. `who`: { session, space, org, app }. */
export function fromOf(chain, at, who = {}) {
  const o = chain[at];
  if (!o) return 'app';
  for (const k of ['session', 'space', 'org', 'app']) if (who[k] === o) return k;
  return 'org';   // an environment of the organization
}

/**
 * @param {object[]} chain settings, most specific first
 * @param {{privacyFloor?: string, privacyOpenUntil?: number}} session
 * @returns {{level: string, effective: string, at: number, floor: string, openUntil: number}}
 *   level: what the settings say, with the floor. effective: what applies now (opening counted). openUntil: 0 when not open.
 */
export function effectiveLevel(chain, session = {}, now = Date.now()) {
  const c = configured(chain);
  const floor = session.privacyFloor === 'vault' ? 'vault' : 'open';
  const level = highest(c.level, floor);
  const open = level === 'protected' && Number(session.privacyOpenUntil) > now;
  return { level, configured: c.level, at: c.at, floor, effective: open ? 'discreet' : level, openUntil: open ? session.privacyOpenUntil : 0 };
}

/** True when `after` protects less than `before`. */
export const lowers = (before, after) => rank(after) < rank(before);

/**
 * Does a change of the `privacy` key of one settings object lower the level it gives?
 * `at`: the index of that object in the chain. `body`: the patch ('' or null: the object inherits again).
 */
export function privacyLowers(chain, at, body) {
  if (!body || body.privacy === undefined) return false;
  const before = configured(chain.slice(at)).level;
  const next = LEVELS.includes(body.privacy) ? { privacy: body.privacy } : {};
  return lowers(before, configured([next, ...chain.slice(at + 1)]).level);
}

/** Minutes of an opening: 15 by default, 1 to 120. */
export const openMinutes = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.min(MAX_OPEN_MINUTES, Math.max(1, Math.floor(Number(v)))) : OPEN_MINUTES);

/** Adds counts of personal data found to the stats of a session ({count, byKind}). Returns the stats. */
export function addStats(session, byKind = {}) {
  const st = (session.privacyStats ||= { count: 0, byKind: {} });
  for (const [k, n] of Object.entries(byKind)) if (n > 0) { st.byKind[k] = (st.byKind[k] || 0) + n; st.count += n; }
  return st;
}

/** The kinds of a list of hits as {kind: count}. */
export function countKinds(hits = []) {
  const out = {};
  for (const h of hits) out[h.kind] = (out[h.kind] || 0) + 1;
  return out;
}

/** The tokens a user let Claude see (a Set, kept in session.privacyAllow as an array). */
export const allowSet = session => new Set(Array.isArray(session.privacyAllow) ? session.privacyAllow : []);
export function allowTokens(session, tokens) {
  const set = allowSet(session);
  for (const t of tokens || []) if (typeof t === 'string') set.add(t);
  session.privacyAllow = [...set];
  return set;
}

/** A vault that gives back only the allowed tokens: rehydrate() on it unmasks what the user let Claude see. */
export const allowedView = (vault, allow) => ({ get size() { return allow?.size ? vault.size : 0; }, reveal: t => (allow?.has(t) ? vault.reveal(t) : undefined) });

/** The note that tells Claude, once, what the user revealed. Values are real: it goes to Claude on purpose. */
export function revealNote(vault, tokens) {
  const lines = [];
  for (const t of tokens) { const v = vault.reveal(t); if (v !== undefined) lines.push(`${t} = ${v}`); }
  return lines.length ? `Revealed by the user: ${lines.join('; ')}` : '';
}

/** The fields of a PATCH of a session that change the settings it inherits: its space, its environment and its own level. */
export function sessionPatch(body = {}) {
  const patch = {};
  if (typeof body.spaceId === 'string') patch.spaceId = body.spaceId.replace(/[^\w-]/g, '').slice(0, 40) || undefined;
  if (body.envId !== undefined) patch.envId = String(body.envId || '') || undefined;
  if (body.privacy !== undefined) patch.privacy = LEVELS.includes(body.privacy) ? body.privacy : undefined;
  return patch;
}
/**
 * Would a session work at a lower level with other settings? `chainFor(session)`: the chain of settings of a session, most specific first.
 * Compared on the level that applies now (an opening counts), not on what a body says.
 */
export function wouldLower(chainFor, session, patch) {
  if (!patch || !Object.keys(patch).length) return false;
  const next = { ...session, ...patch };
  return lowers(effectiveLevel(chainFor(session), session).effective, effectiveLevel(chainFor(next), next).effective);
}
