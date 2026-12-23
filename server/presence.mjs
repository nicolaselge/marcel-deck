// Presence check: before a critical action, the person must be at the computer, not only a page that is open.
//
// Three ways, by what the computer has (presenceMode):
//   'os'    the desktop app can ask the system (Touch ID, or the password of the Mac session). The server writes a line on
//           stdout, the app shows the system dialog and answers on stdin: `confirm <id> yes|no`. A yes gives a one-time
//           grant, which the page sends again with the request.
//   'code'  no system dialog, but the lock has a code of the application: the request carries that code.
//   'none'  neither: the action goes on, as before (the page confirms with its own dialog where it matters).
// The server decides: a request that lacks the proof gets 428 { key: 'presence', mode, reason } and the page asks, then sends it again.
import crypto from 'node:crypto';

/** What the dialog says, by reason. The desktop app has a localised sentence for each (desktop/src-tauri/src/i18n.rs). */
export const REASONS = ['bypass', 'full', 'pair', 'secret', 'lock', 'privacy'];

/** The way to check presence. `os`: a system dialog is available. `code`: the lock has a code. */
export const presenceMode = ({ os = false, code = false } = {}) => os ? 'os' : code ? 'code' : 'none';

/** True when a change of permission mode turns "allow everything" on where it was not. */
export const turnsOnBypass = (before, after) => after === 'bypassPermissions' && before !== 'bypassPermissions';

export class PresenceError extends Error {
  constructor(mode, reason, extra = {}) {
    super('Confirm that you are at the computer.');
    this.status = 428; this.key = 'presence'; this.mode = mode; this.reason = reason; Object.assign(this, extra);
  }
}

const GRANT_TTL = 60e3, ASK_TTL = 2 * 60e3;

/**
 * mode(): the current way (a function: the lock can be turned on or off). emit(line): writes the machine line.
 * checkCode(code): throws when the code is wrong (the lock counts the tries).
 */
export function createPresence({ mode, emit = () => {}, checkCode = () => true, now = () => Date.now(), askTtl = ASK_TTL }) {
  const asks = new Map();     // id -> { resolve, timer }
  const grants = new Map();   // token -> { reason, exp }
  const sweep = () => { for (const [k, v] of grants) if (v.exp <= now()) grants.delete(k); };

  /** Shows the system dialog and waits for the answer. True on a yes. A timeout, or no answer, is a no. */
  function confirmPresence({ reason, who = '' }) {
    if (!REASONS.includes(reason)) return Promise.resolve(false);
    if (asks.size) return Promise.resolve(false);   // one dialog at a time: a page cannot pile them up
    const id = crypto.randomBytes(8).toString('hex');
    return new Promise(resolve => {
      const timer = setTimeout(() => { asks.delete(id); resolve(false); }, askTtl);
      asks.set(id, { resolve, timer });
      emit({ id, reason, who: String(who).slice(0, 60) });
    });
  }
  /** The app answered `confirm <id> yes|no`. */
  function answer(id, yes) {
    const a = asks.get(id);
    if (!a) return;
    clearTimeout(a.timer); asks.delete(id); a.resolve(!!yes);
  }
  /** A yes of the system dialog, as a one-time grant for this reason. */
  const issue = reason => { sweep(); const t = crypto.randomBytes(24).toString('base64url'); grants.set(t, { reason, exp: now() + GRANT_TTL }); return t; };
  const take = (token, reason) => {
    sweep();
    const g = grants.get(String(token || ''));
    if (!g || g.reason !== reason) return false;
    grants.delete(token);
    return true;
  };

  /**
   * Throws PresenceError (428) when the request has not proved presence. `proof`: { grant, code } from the request headers.
   * With the code, a wrong one answers 428 again with `wrong: true`; too many tries pass the error of the lock through.
   */
  function require(reason, proof = {}) {
    const m = mode();
    if (m === 'none') return true;
    if (m === 'os') { if (take(proof.grant, reason)) return true; throw new PresenceError(m, reason); }
    if (proof.code === undefined || proof.code === '') throw new PresenceError(m, reason);
    try { checkCode(String(proof.code)); return true; }
    catch (e) { if (e.key === 'code') throw new PresenceError(m, reason, { wrong: true }); throw e; }
  }
  return { mode, confirmPresence, answer, issue, require };
}
