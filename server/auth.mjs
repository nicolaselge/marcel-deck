// Who may talk to the server from another machine.
//
// A request from this machine itself (loopback, with no proxy header) passes as before: it is the desktop app or a browser
// on the same computer. Every other request must come from a paired device:
//   1. Pairing. The computer shows a one-time code (a QR code). The device sends it with a P-256 public key; its private
//      key stays in the device (Secure Enclave, Android Keystore, or a non-extractable WebCrypto key).
//      A new device may only follow the sessions (see followMay below); the computer can give it full access.
//      The device then waits: the computer shows its name and a short code (pairDigits), the device shows the same digits,
//      and the person accepts on the computer. Someone who read the pairing code on the same network can send a key
//      first, but cannot make the digits match what the person's own device shows, and the person refuses.
//   2. Sign-in. The device asks for a challenge, signs it, and gets a session token that lives for a day.
// No password and no secret of a device is stored here: only public keys, and the hash of live session tokens in memory.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const PAIR_TTL = 5 * 60e3, CHALLENGE_TTL = 60e3, SESSION_TTL = 24 * 3600e3, TICKET_TTL = 30e3;
const MAX_DEVICES = 20, MAX_PENDING = 200, DECIDED_TTL = 60e3;
const CONTEXT = 'marcel-deck-auth-v1';
const PAIR_CONTEXT = 'marcel-deck-pair-v1';
export const COOKIE = 'deck_session';
export const LOCAL_COOKIE = 'deck_local';

const b64u = buf => Buffer.from(buf).toString('base64url');
const rand = (n = 32) => b64u(crypto.randomBytes(n));
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

class AuthError extends Error {
  constructor(message, status = 401) { super(message); this.status = status; }
}

/**
 * The six digits the computer and the device both show while a pairing waits for the person: the first four bytes of
 * SHA-256("marcel-deck-pair-v1\n" + pairing code + "\n" + public key as sent), as a number, modulo 10^6.
 * The device computes them from its own key; the computer from the key it received.
 */
export function pairDigits(code, publicKey) {
  const h = crypto.createHash('sha256').update(`${PAIR_CONTEXT}\n${code}\n${publicKey}`).digest();
  return String(h.readUInt32BE(0) % 1e6).padStart(6, '0');
}

/** The text a device signs to sign in. */
export const challengeText = (deviceId, nonce) => `${CONTEXT}\n${deviceId}\n${nonce}`;

/** Reads a P-256 public key sent as SPKI (DER, base64url). Throws on anything else. */
function readKey(spki) {
  let key;
  try { key = crypto.createPublicKey({ key: Buffer.from(String(spki), 'base64url'), format: 'der', type: 'spki' }); }
  catch { throw new AuthError('Unreadable public key', 400); }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new AuthError('The key must be a P-256 key', 400);
  return key;
}

// ---------- What a device may do ----------

/** 'follow': read the sessions, write to Claude, answer its questions, stop a turn. 'full': everything but the devices. */
export const ACCESS = ['follow', 'full'];
// A device paired before this rule existed has no `access`: it keeps what it had, full access.
const accessOf = d => d.access === 'follow' ? 'follow' : 'full';

const ID = '[^/]+';
const FOLLOW = {
  GET: new RegExp(`^/api/(?:health|lock|info|ui|browsers|sessions|pending|procs|rates|stats|auth/me|orgs/${ID}/(?:limits|models)|sessions/${ID}/(?:log|stats|git|git/(?:branches|graph|status|index-file|forge|diff|file)))$`),
  POST: new RegExp(`^/api/(?:auth/(?:ticket|signout)|lock/(?:lock|unlock)|sessions/${ID}/(?:commands|tasks/${ID}/stop))$`),
  PUT: /^\/api\/ui$/,              // its own layout, kept apart from the layout of the computer
  PATCH: new RegExp(`^/api/sessions/${ID}$`),
};
// Of a session, a device that follows may change what only changes its display: not the model, the mode, the context or the space.
const FOLLOW_PATCH = new Set(['unread', 'pinned', 'title', 'order', 'lightView']);
// Dictation: a device that may write a message may dictate it (the text comes back to its own page only).
const FOLLOW_SOCKET = new Set(['send', 'stop', 'unqueue', 'queue.resume', 'answer', 'limits.watch', 'dictate.start', 'dictate.chunk', 'dictate.stop', 'dictate.cancel']);

/**
 * True when a device that only follows may make this request. Everything that is not listed is refused:
 * a new route is closed to these devices until someone opens it here.
 */
export function followMay(method, pathname, body) {
  const m = String(method).toUpperCase(), p = String(pathname);
  // The files of the interface. The router does not mind the case of a path, so neither does this test: /API/... is the API.
  if (!/^\/+api(?:\/|$)/i.test(p)) return m === 'GET' || m === 'HEAD';
  if (!FOLLOW[m]?.test(p)) return false;
  if (m === 'PATCH') { const keys = Object.keys(body && typeof body === 'object' ? body : {}); return keys.length > 0 && keys.every(k => FOLLOW_PATCH.has(k)); }
  return true;
}
/** The same for a message of the live connection. */
export const followMaySay = type => FOLLOW_SOCKET.has(type);

/**
 * True when this device may answer a pending item of Claude. A device that only follows may answer a question
 * (kind 'question'), never approve a tool, answer "always" or approve a plan: that stays with the computer.
 * `device`: the paired device, or a falsy value for the computer itself.
 */
export const mayAnswer = (device, kind) => !device || accessOf(device) !== 'follow' || kind === 'question';

const cleanName = name => String(name || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60) || 'Device';

export function createAuth({ file, now = () => Date.now(), onRevoke = () => {}, onWaiting = () => {} }) {
  let devices = [];
  try { devices = JSON.parse(fs.readFileSync(file, 'utf8')).devices || []; } catch { /* first start, or a broken file: no device */ }
  const pairings = new Map();     // sha(code) -> { exp }
  const waiting = new Map();      // poll id -> { device, digits, state: 'pending'|'accepted'|'refused', exp }
  const challenges = new Map();   // nonce -> { deviceId, exp }
  const sessions = new Map();     // sha(token) -> { deviceId, exp }
  const tickets = new Map();      // sha(ticket) -> { token, exp }

  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ devices }, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const sweep = () => {
    const t = now();
    for (const m of [pairings, challenges, sessions, tickets, waiting]) for (const [k, v] of m) if (v.exp <= t) m.delete(k);
  };
  const room = (m, what) => { sweep(); if (m.size >= MAX_PENDING) throw new AuthError(`Too many ${what} at once. Try again in a minute.`, 429); };
  const view = d => ({ id: d.id, name: d.name, access: accessOf(d), createdAt: d.createdAt, lastSeen: d.lastSeen || null, online: [...sessions.values()].some(s => s.deviceId === d.id && s.exp > now()) });
  const find = id => devices.find(d => d.id === id);

  return {
    /** A one-time code for a new device. Only the computer itself may ask for one. */
    startPairing() {
      room(pairings, 'pairing codes');
      const code = rand();
      pairings.set(sha(code), { exp: now() + PAIR_TTL });
      return { code, expiresAt: now() + PAIR_TTL };
    },
    cancelPairings() { pairings.clear(); },   // the codes not used yet; a device that already waits stays

    /**
     * A device answers a pairing code with its name and its public key. It is not paired yet: it waits, five minutes at most,
     * for the person to accept on the computer. Returns { id, expiresAt }: the id is how the device asks where it stands.
     */
    pair({ code, name, publicKey }) {
      room(waiting, 'pairings');   // before the code is spent: a full list must not burn it
      const k = sha(String(code || ''));
      if (!pairings.has(k)) throw new AuthError('This pairing code is unknown or too old. Show a new one on the computer.');
      pairings.delete(k);   // one use, whatever comes next
      readKey(publicKey);
      if (devices.some(d => d.publicKey === publicKey)) throw new AuthError('This device is already paired.', 409);
      if (devices.length >= MAX_DEVICES) throw new AuthError('Too many paired devices. Remove one on the computer first.', 409);
      const id = rand(18);
      const device = { id: rand(9), name: cleanName(name), publicKey: String(publicKey), access: 'follow', createdAt: now(), lastSeen: null };
      waiting.set(id, { device, digits: pairDigits(String(code), String(publicKey)), state: 'pending', exp: now() + PAIR_TTL });
      onWaiting();
      return { id, expiresAt: now() + PAIR_TTL };
    },
    /** What a device that waits is told: 'pending', 'accepted' (with its device id), 'refused', or 'gone' (too old, or unknown). */
    pairState(id) {
      sweep();
      const w = waiting.get(String(id || ''));
      if (!w) return { state: 'gone' };
      return w.state === 'accepted' ? { state: 'accepted', device: { id: w.device.id } } : { state: w.state };
    },
    /** The pairings that wait for the person, for the computer: the name and the six digits. */
    waiting() {
      sweep();
      return [...waiting].filter(([, w]) => w.state === 'pending').map(([id, w]) => ({ id, name: w.device.name, digits: w.digits, expiresAt: w.exp }));
    },
    /** The person accepts on the computer: the device is paired (it only follows, until the computer says more). */
    accept(id) {
      sweep();
      const w = waiting.get(String(id || ''));
      if (!w || w.state !== 'pending') throw new AuthError('This pairing is too old.', 404);
      if (devices.some(d => d.publicKey === w.device.publicKey)) throw new AuthError('This device is already paired.', 409);
      if (devices.length >= MAX_DEVICES) throw new AuthError('Too many paired devices. Remove one on the computer first.', 409);
      devices.push(w.device); save();
      w.state = 'accepted'; w.exp = now() + DECIDED_TTL;
      onWaiting();
      return view(w.device);
    },
    refuse(id) {
      const w = waiting.get(String(id || ''));
      if (!w || w.state !== 'pending') throw new AuthError('This pairing is too old.', 404);
      w.state = 'refused'; w.exp = now() + DECIDED_TTL;
      onWaiting();
    },

    /** First half of a sign-in. An unknown device gets a challenge too: the answer never says which ids exist. */
    challenge(deviceId) {
      // Anyone on the network may ask: a full list drops its oldest entry rather than refuse, or a stranger could
      // keep every device out by asking all the time.
      sweep();
      while (challenges.size >= MAX_PENDING) challenges.delete(challenges.keys().next().value);
      const nonce = rand();
      challenges.set(nonce, { deviceId: String(deviceId || ''), exp: now() + CHALLENGE_TTL });
      return { nonce, expiresAt: now() + CHALLENGE_TTL };
    },

    /** Second half: the signature of challengeText(deviceId, nonce), DER or raw (r||s), base64url. */
    signIn({ deviceId, nonce, signature }) {
      sweep();
      const c = challenges.get(String(nonce || ''));
      challenges.delete(String(nonce || ''));
      const d = find(String(deviceId || ''));
      const bad = new AuthError('Sign-in refused.');
      if (!c || c.deviceId !== String(deviceId || '') || !d) throw bad;
      let ok = false;
      try {
        const sig = Buffer.from(String(signature || ''), 'base64url');
        ok = crypto.verify('sha256', Buffer.from(challengeText(d.id, nonce)), { key: readKey(d.publicKey), dsaEncoding: sig.length === 64 ? 'ieee-p1363' : 'der' }, sig);
      } catch { ok = false; }
      if (!ok) throw bad;
      const token = rand();
      sessions.set(sha(token), { deviceId: d.id, exp: now() + SESSION_TTL });
      d.lastSeen = now(); save();
      return { token, expiresAt: now() + SESSION_TTL, device: view(d) };
    },

    /** The device behind a session token, or null. */
    check(token) {
      if (!token) return null;
      const s = sessions.get(sha(String(token)));
      if (!s || s.exp <= now()) return null;
      const d = find(s.deviceId);
      return d ? { id: d.id, name: d.name, access: accessOf(d) } : null;
    },
    signOut(token) { if (token) sessions.delete(sha(String(token))); },

    /** A code that works once, for 30 s: it lets a web view of the device open the interface with its session (see /api/auth/enter). */
    ticket(token) {
      if (!this.check(token)) throw new AuthError('Sign in first.');
      room(tickets, 'tickets');
      const t = rand();
      tickets.set(sha(t), { token: String(token), exp: now() + TICKET_TTL });
      return { ticket: t, expiresAt: now() + TICKET_TTL };
    },
    redeem(ticket) {
      sweep();
      const k = sha(String(ticket || '')), t = tickets.get(k);
      tickets.delete(k);
      if (!t || !this.check(t.token)) throw new AuthError('This link is too old. Open the app again.');
      const s = sessions.get(sha(t.token));
      return { token: t.token, maxAge: Math.max(0, Math.floor((s.exp - now()) / 1000)) };
    },

    list: () => devices.map(view),
    rename(id, name) {
      const d = find(id); if (!d) throw new AuthError('Unknown device', 404);
      d.name = cleanName(name); save();
      return view(d);
    },
    /** What a device may do from now on. Its open sessions follow at once: each request reads this again. */
    setAccess(id, access) {
      const d = find(id); if (!d) throw new AuthError('Unknown device', 404);
      if (!ACCESS.includes(access)) throw new AuthError('Unknown access', 400);
      d.access = access; save();
      return view(d);
    },
    /** Removes a device: its sessions end now, and its open connections are closed by the caller (onRevoke). */
    revoke(id) {
      if (!find(id)) throw new AuthError('Unknown device', 404);
      devices = devices.filter(d => d.id !== id); save();
      for (const [k, s] of sessions) if (s.deviceId === id) sessions.delete(k);
      for (const [k, c] of challenges) if (c.deviceId === id) challenges.delete(k);
      onRevoke(id);
    },
  };
}

// ---------- The local launch key ----------

const ONCE_TTL = 10 * 60e3, MAX_LOCAL_SESSIONS = 50;

/** A random key for the launch key of the server. */
export const newLocalKey = () => rand(32);

/** True when two strings are equal, in a time that does not depend on where they differ. */
export function sameSecret(a, b) {
  const x = crypto.createHash('sha256').update(String(a ?? '')).digest(), y = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(x, y) && typeof a === 'string' && typeof b === 'string';
}

/**
 * What proves that a request on this machine comes from the person who started the server, not from a program that
 * only reaches 127.0.0.1. The key is known to the app that launched the server. It is traded for a cookie (a local
 * session, in memory), or for one-time codes that can be shown in a link.
 */
export function createLocalAuth({ key, now = () => Date.now() }) {
  const onces = new Map();      // sha(code) -> { exp }
  const sessions = new Set();   // tokens of the cookie
  const sweep = () => { const t = now(); for (const [k, v] of onces) if (v.exp <= t) onces.delete(k); };
  const open = () => {
    const token = rand(32);
    if (sessions.size >= MAX_LOCAL_SESSIONS) sessions.delete(sessions.values().next().value);
    sessions.add(token);
    return token;
  };
  return {
    /** A code that opens the interface once, for ten minutes. */
    once() {
      sweep();
      if (onces.size >= MAX_PENDING) onces.delete(onces.keys().next().value);
      const code = rand(24);
      onces.set(sha(code), { exp: now() + ONCE_TTL });
      return code;
    },
    /** Trades the key, or a one-time code, for a local session token. Null when neither is right. */
    login({ k, once } = {}) {
      if (k !== undefined && sameSecret(k, key)) return open();
      if (once !== undefined) {
        sweep();
        const h = sha(String(once));
        if (onces.delete(h)) return open();   // one use
      }
      return null;
    },
    /** True when the request carries a live local session cookie, or the key as a Bearer token. */
    valid(req) {
      const h = req.headers.authorization;
      if (typeof h === 'string' && /^Bearer\s+\S+$/i.test(h) && sameSecret(h.replace(/^Bearer\s+/i, '').trim(), key)) return true;
      const c = cookieOf(req, LOCAL_COOKIE);
      return !!c && sessions.has(c);
    },
  };
}
/** True when a tool call of Claude names the file of the launch key (see guardKeyFile in server.mjs). */
export const mentionsKeyFile = toolInput => /local\\*\.key/i.test(JSON.stringify(toolInput ?? {}));
export const localCookie = (token) => `${LOCAL_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict`;

// ---------- Reading a request ----------

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PROXY_HEADERS = ['x-forwarded-for', 'forwarded', 'x-real-ip', 'x-forwarded-host'];
/**
 * True when the request was made on this machine and no proxy relayed it. A local reverse proxy (a tunnel, `tailscale serve`)
 * connects from 127.0.0.1 too, but it adds one of these headers: what it relays is a remote request.
 */
export const isLocal = req => LOOPBACK.has(req.socket?.remoteAddress || '') && !PROXY_HEADERS.some(h => req.headers[h] !== undefined);

/** The session token of a request: `Authorization: Bearer`, or the cookie the interface got from /api/auth/enter. */
export function tokenOf(req) {
  const h = req.headers.authorization;
  if (typeof h === 'string' && /^Bearer\s+\S+$/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim();
  return cookieOf(req, COOKIE);
}

/** The value of one cookie of a request, or null. */
export function cookieOf(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export const isHttps = req => !!req.socket?.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
export const sessionCookie = (req, token, maxAge) =>
  `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;
