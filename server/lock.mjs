// The lock of the application: while it is locked, the server answers nobody (desktop, browser on this computer,
// paired devices) but the lock screen. Claude keeps working: only the interface is closed.
//
// First factor: the code of the application (asked to turn the lock on, so a phone can always unlock), or the system
// (Touch ID or the password of the Mac session) in the desktop app, which tells the server on its own stdin.
// Second factor, optional: a TOTP code from an authenticator app, asked when the application opens and before a new
// device is paired. 8 backup codes, each usable once, replace the app when it is lost.
// Only hashes are stored, except the TOTP secret, which the server needs to check a code: it goes to `secret` (the
// keychain, see secrets.mjs). Without a `secret` store it stays in the settings, as in older versions.
import crypto from 'node:crypto';

/** Minutes without activity before the lock closes. 0: never. */
export const IDLE = [0, 5, 15, 30, 60, 240];
/** Minutes the window may stay in the background before the lock asks again. 0: never. */
export const AWAY = [0, 1, 5, 15, 60];
const ALNUM = 'abcdefghjkmnpqrstuvwxyz23456789';   // 31 signs that cannot be mistaken for one another (no i, l, o, 0, 1)
const CODE_MIN = 4, CODE_MAX = 64, BACKUPS = 8, STEP = 30;
const MAX_FAILS = 5, BLOCK_BASE = 30e3, BLOCK_MAX = 15 * 60e3;

const b64u = buf => Buffer.from(buf).toString('base64url');
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const hashCode = (code, salt) => crypto.scryptSync(String(code), Buffer.from(salt, 'base64url'), 32).toString('base64url');
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

export class LockError extends Error {
  constructor(message, status = 400, key = '') { super(message); this.status = status; this.key = key; }
}

// ---------- TOTP (RFC 6238, SHA-1, 6 digits, 30 s: what every authenticator app reads) ----------

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) { value = (value << 8) | byte; bits += 8; while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function unbase32(s) {
  const clean = String(s).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0, value = 0; const out = [];
  for (const c of clean) {
    const i = B32.indexOf(c);
    if (i < 0) throw new LockError('Bad base32');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
/** The code of a step (a counter of 30 s periods). */
export function hotp(secret, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', unbase32(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1e6).padStart(6, '0');
}
export const stepOf = t => Math.floor(t / 1000 / STEP);
/** The step a code belongs to (now, or one step before or after for a clock a little off), or -1. */
export function totpStep(secret, code, t) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return -1;
  const now = stepOf(t);
  for (const s of [now, now - 1, now + 1]) if (same(hotp(secret, s), c)) return s;
  return -1;
}
/** The link an authenticator app reads from a QR code. */
export const otpUri = (secret, label = 'Marcel Deck') =>
  `otpauth://totp/${encodeURIComponent(label)}?secret=${secret}&issuer=${encodeURIComponent('Marcel Deck')}&algorithm=SHA1&digits=6&period=${STEP}`;

// ---------- The lock ----------

/**
 * get(): the security settings ({ on, code: {salt, hash}, onOpen, idleMin, awayMin, totp: {secret, backups, last} }).
 * save(next): keeps them. os: true when a desktop app can unlock with the system (it runs the server).
 * secret: { get(): string|null, set(value), del() } for the TOTP secret. set and del may be asynchronous: the caller waits for them.
 */
export function createLock({ get, save, now = () => Date.now(), os = false, onChange = () => {}, secret = null }) {
  const cfg = () => get() || {};
  const ready = () => !!(cfg().on && cfg().code?.hash);
  let locked = ready() && !!cfg().onOpen;
  let opening = locked;              // locked when the application opened: the second factor is asked too
  let lastActive = now(), fails = 0, blockedUntil = 0;
  let pending = null;                // a TOTP secret shown but not confirmed yet

  const set = patch => { const next = { ...cfg(), ...patch }; save(next); return next; };
  const secretOf = () => secret ? secret.get() : cfg().totp?.secret || null;
  const totpOn = () => !!secretOf();
  const change = () => onChange(status());

  function status() {
    const c = cfg();
    return { on: ready(), locked, needOtp: locked && opening && totpOn(), code: !!c.code?.hash, os, totp: totpOn(),
      backups: (c.totp?.backups || []).length, onOpen: !!c.onOpen, idleMin: c.idleMin || 0, awayMin: c.awayMin || 0 };
  }
  function lock() {
    if (!ready() || locked) return false;
    locked = true; opening = false; change();
    return true;
  }
  function throttle() {
    const t = now();
    if (t < blockedUntil) throw new LockError('Too many tries. Wait a moment.', 429, 'wait');
  }
  function failed(key) {
    if (++fails >= MAX_FAILS) blockedUntil = now() + Math.min(BLOCK_MAX, BLOCK_BASE * 2 ** (fails - MAX_FAILS));
    throw new LockError('Wrong code.', 401, key);
  }
  /** A second factor: a TOTP code of a step not used yet, or a backup code (spent). */
  function checkOtp(otp) {
    const c = cfg(), tp = c.totp;
    const step = totpStep(secretOf(), otp, now());
    if (step >= 0 && step > (tp?.last ?? -1)) { set({ totp: { ...tp, last: step } }); return true; }
    const b = String(otp || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (b.length === 10) {
      const h = sha(b), i = (tp?.backups || []).findIndex(x => same(x, h));
      if (i >= 0) { set({ totp: { ...tp, backups: tp.backups.filter((_, k) => k !== i) } }); return true; }
    }
    return false;
  }
  const codeOk = code => { const c = cfg().code; return !!c?.hash && same(hashCode(code, c.salt), c.hash); };

  /** { code } or { os: true } (only from the desktop app), with { otp } when the application has just opened. */
  function unlock({ code, otp, os: bySystem } = {}) {
    if (!locked) return status();
    throttle();
    if (bySystem ? !os : !codeOk(code)) failed('code');
    if (opening && totpOn() && !checkOtp(otp)) failed('otp');
    fails = 0; locked = false; opening = false; lastActive = now(); change();
    return status();
  }
  /** A person did something in a window: the idle clock starts again. */
  const active = () => { if (!locked) lastActive = now(); };
  /** Called every few seconds: closes the lock after the idle time. */
  function tick() {
    const m = cfg().idleMin || 0;
    if (m && !locked && ready() && now() - lastActive >= m * 60e3) lock();
  }

  // ---------- Settings (the server lets only this computer, unlocked, change them) ----------

  /** The code of the application. Changing it asks for the one in place. */
  function setCode({ code, old }) {
    const c = cfg();
    if (c.code?.hash) { throttle(); if (!codeOk(old)) failed('code'); fails = 0; }
    const s = String(code || '');
    if (s.length < CODE_MIN || s.length > CODE_MAX) throw new LockError(`The code takes ${CODE_MIN} to ${CODE_MAX} characters.`, 400, 'short');
    const salt = b64u(crypto.randomBytes(16));
    set({ code: { salt, hash: hashCode(s, salt) } });
    change();
    return status();
  }
  function settings(body = {}) {
    const patch = {};
    if ('on' in body) {
      if (body.on && !cfg().code?.hash) throw new LockError('Choose a code first.', 400, 'nocode');
      patch.on = !!body.on;
    }
    if ('onOpen' in body) patch.onOpen = !!body.onOpen;
    if ('idleMin' in body) { if (!IDLE.includes(body.idleMin)) throw new LockError('Unknown idle time.'); patch.idleMin = body.idleMin; }
    if ('awayMin' in body) { if (!AWAY.includes(body.awayMin)) throw new LockError('Unknown delay.'); patch.awayMin = body.awayMin; }
    set(patch); change();
    return status();
  }
  /** Turning the lock off forgets the code and the second factor: nothing stays that could lock the user out later. */
  function turnOff({ code }) {
    throttle();
    if (cfg().code?.hash && !codeOk(code)) failed('code');
    fails = 0;
    save({ idleMin: cfg().idleMin || 0, awayMin: cfg().awayMin || 0, onOpen: !!cfg().onOpen });
    secret?.del();
    locked = false; opening = false; pending = null; change();
    return status();
  }

  // ---------- Second factor ----------

  function totpStart() {
    pending = { secret: base32(crypto.randomBytes(20)), at: now() };
    return { secret: pending.secret, uri: otpUri(pending.secret) };
  }
  /** The first code the app shows proves the secret was read: the second factor is on, and the backup codes are given once. */
  function totpConfirm({ otp }) {
    if (!pending || now() - pending.at > 10 * 60e3) throw new LockError('Start again.', 400, 'expired');
    throttle();
    const step = totpStep(pending.secret, otp, now());
    if (step < 0) failed('otp');
    fails = 0;
    const codes = Array.from({ length: BACKUPS }, () => Array.from(crypto.randomBytes(10), b => ALNUM[b % ALNUM.length]).join(''));
    if (secret) secret.set(pending.secret);
    set({ totp: { ...(secret ? {} : { secret: pending.secret }), last: step, backups: codes.map(sha) } });
    pending = null; change();
    return { ...status(), backupCodes: codes.map(c => `${c.slice(0, 5)}-${c.slice(5)}`) };
  }
  function totpOff({ otp }) {
    if (!totpOn()) return status();
    throttle();
    if (!checkOtp(otp)) failed('otp');
    fails = 0;
    const c = { ...cfg() }; delete c.totp; save(c); secret?.del(); change();
    return status();
  }
  /** Before a new device is paired: the second factor, when it is on. */
  function pairing({ otp }) {
    if (!totpOn()) return true;
    throttle();
    if (!checkOtp(otp)) failed('otp');
    fails = 0;
    return true;
  }

  /** The code of the application, checked with the same limits as a sign-in (a wrong one counts). Throws LockError. */
  function checkCode(code) {
    if (!ready()) return true;
    throttle();
    if (!codeOk(code)) failed('code');
    fails = 0;
    return true;
  }

  return { status, lock, unlock, checkCode, active, tick, setCode, settings, turnOff, totpStart, totpConfirm, totpOff, pairing, isLocked: () => locked };
}
