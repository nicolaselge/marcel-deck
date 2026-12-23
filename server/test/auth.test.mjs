// Tests of the access rule: `node --test` in server/.
// The first part tests auth.mjs alone. The second part starts the real server on a throwaway data folder and talks to it
// as the computer itself, then as another machine (a proxy header makes a request "remote").
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createAuth, challengeText, pairDigits, isLocal, tokenOf, followMay, followMaySay } from '../auth.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deck-auth-'));

/** A device: a P-256 key pair, as a phone keeps one. */
function device() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    sign: (id, nonce, dsaEncoding = 'der') => crypto.sign('sha256', Buffer.from(challengeText(id, nonce)), { key: privateKey, dsaEncoding }).toString('base64url'),
  };
}

/** Pairs and accepts at once: what a sign-in test needs. */
function pairNow(auth, { name = 'Phone', publicKey }) {
  const { id } = auth.pair({ code: auth.startPairing().code, name, publicKey });
  return auth.accept(id);
}

// ---------- auth.mjs ----------

test('a device pairs once, signs in, and is refused after it is removed', () => {
  let t = 1e12; const gone = [];
  const file = path.join(tmp(), 'devices.json');
  const auth = createAuth({ file, now: () => t, onRevoke: id => gone.push(id) });
  const phone = device();

  const { code } = auth.startPairing();
  const waiting = auth.pair({ code, name: '  My\nphone ', publicKey: phone.publicKey });
  const d = auth.accept(waiting.id);
  assert.equal(d.name, 'My phone');
  assert.throws(() => auth.pair({ code, name: 'again', publicKey: device().publicKey }), /unknown or too old/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(code));

  for (const enc of ['der', 'ieee-p1363']) {
    const { nonce } = auth.challenge(d.id);
    const { token } = auth.signIn({ deviceId: d.id, nonce, signature: phone.sign(d.id, nonce, enc) });
    assert.equal(auth.check(token).id, d.id);
    // A challenge works once.
    assert.throws(() => auth.signIn({ deviceId: d.id, nonce, signature: phone.sign(d.id, nonce, enc) }), /refused/);
  }

  // The list is read again from the file by a new start: sessions are not kept, devices are.
  const again = createAuth({ file, now: () => t });
  assert.equal(again.list().length, 1);
  const c = again.challenge(d.id);
  const s = again.signIn({ deviceId: d.id, nonce: c.nonce, signature: phone.sign(d.id, c.nonce) });
  t += 25 * 3600e3;
  assert.equal(again.check(s.token), null, 'a session ends after a day');

  const live = auth.challenge(d.id);
  const { token } = auth.signIn({ deviceId: d.id, nonce: live.nonce, signature: phone.sign(d.id, live.nonce) });
  auth.revoke(d.id);
  assert.deepEqual(gone, [d.id]);
  assert.equal(auth.check(token), null);
  const late = auth.challenge(d.id);
  assert.throws(() => auth.signIn({ deviceId: d.id, nonce: late.nonce, signature: phone.sign(d.id, late.nonce) }), /refused/);
});

test('a pairing waits for the person: refused, accepted, or too old', () => {
  let t = 1e12; const told = [];
  const file = path.join(tmp(), 'devices.json');
  const auth = createAuth({ file, now: () => t, onWaiting: () => told.push(auth.waiting().length) });
  const phone = device(), thief = device();
  const { code } = auth.startPairing();
  // Someone who read the code sends a key first: the computer shows digits that the real device does not show.
  const w = auth.pair({ code, name: 'Not me', publicKey: thief.publicKey });
  assert.deepEqual(auth.pairState(w.id), { state: 'pending' });
  assert.equal(auth.list().length, 0, 'not paired yet');
  assert.equal(auth.waiting()[0].digits, pairDigits(code, thief.publicKey));
  assert.notEqual(auth.waiting()[0].digits, pairDigits(code, phone.publicKey));
  assert.match(auth.waiting()[0].digits, /^\d{6}$/);
  const c = auth.challenge('x');
  assert.throws(() => auth.signIn({ deviceId: 'x', nonce: c.nonce, signature: thief.sign('x', c.nonce) }), /refused/);
  auth.refuse(w.id);
  assert.deepEqual(auth.pairState(w.id), { state: 'refused' });
  assert.equal(auth.waiting().length, 0);
  assert.throws(() => auth.accept(w.id), /too old/, 'a refusal is final');
  assert.deepEqual(told, [1, 0]);
  // Five minutes without an answer: gone.
  const w2 = auth.pair({ code: auth.startPairing().code, name: 'Phone', publicKey: phone.publicKey });
  t += 5 * 60e3 + 1;
  assert.deepEqual(auth.pairState(w2.id), { state: 'gone' });
  assert.throws(() => auth.accept(w2.id), /too old/);
  assert.deepEqual(auth.pairState('guess'), { state: 'gone' });
  assert.equal(auth.list().length, 0);
});

test('the same digits come out of the same code and key, and change with either', () => {
  assert.equal(pairDigits('c', 'k'), pairDigits('c', 'k'));
  assert.notEqual(pairDigits('c', 'k'), pairDigits('c2', 'k'));
  assert.notEqual(pairDigits('c', 'k'), pairDigits('c', 'k2'));
  // A fixed value, so that the phone side (mobile/src-tauri) can check its own code against it.
  assert.equal(pairDigits('code', 'key'), '615729');
});

test('a flood of sign-in requests does not keep a paired device out', () => {
  const auth = createAuth({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'deck-auth-')), 'devices.json') });
  const phone = device();
  const d = pairNow(auth, { name: 'Phone', publicKey: phone.publicKey });
  for (let i = 0; i < 500; i++) auth.challenge('stranger');
  const c = auth.challenge(d.id);
  assert.ok(auth.signIn({ deviceId: d.id, nonce: c.nonce, signature: phone.sign(d.id, c.nonce) }).token);
});

test('wrong keys, wrong signatures and old codes are refused', () => {
  let t = 1e12;
  const auth = createAuth({ file: path.join(tmp(), 'devices.json'), now: () => t });
  const phone = device(), thief = device();

  assert.throws(() => auth.pair({ code: 'guess', name: 'x', publicKey: phone.publicKey }), /unknown or too old/);
  const old = auth.startPairing(); t += 6 * 60e3;
  assert.throws(() => auth.pair({ code: old.code, name: 'x', publicKey: phone.publicKey }), /unknown or too old/);

  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  assert.throws(() => auth.pair({ code: auth.startPairing().code, name: 'x', publicKey: rsa }), /P-256/);
  assert.throws(() => auth.pair({ code: auth.startPairing().code, name: 'x', publicKey: 'not a key' }), /Unreadable/);

  const d = pairNow(auth, { name: 'phone', publicKey: phone.publicKey });
  assert.throws(() => auth.pair({ code: auth.startPairing().code, name: 'twice', publicKey: phone.publicKey }), /already paired/);

  const a = auth.challenge(d.id);
  assert.throws(() => auth.signIn({ deviceId: d.id, nonce: a.nonce, signature: thief.sign(d.id, a.nonce) }), /refused/);
  const b = auth.challenge('someone-else');
  assert.throws(() => auth.signIn({ deviceId: d.id, nonce: b.nonce, signature: phone.sign(d.id, b.nonce) }), /refused/, 'a challenge belongs to one device');
  const c = auth.challenge(d.id); t += 61e3;
  assert.throws(() => auth.signIn({ deviceId: d.id, nonce: c.nonce, signature: phone.sign(d.id, c.nonce) }), /refused/, 'a challenge lives a minute');
  assert.equal(auth.check('nothing'), null);
  assert.equal(auth.check(null), null);
});

test('a ticket opens the interface once', () => {
  let t = 1e12;
  const auth = createAuth({ file: path.join(tmp(), 'devices.json'), now: () => t });
  const phone = device();
  const d = pairNow(auth, { name: 'phone', publicKey: phone.publicKey });
  const { nonce } = auth.challenge(d.id);
  const { token } = auth.signIn({ deviceId: d.id, nonce, signature: phone.sign(d.id, nonce) });
  assert.throws(() => auth.ticket('nothing'), /Sign in first/);
  const { ticket } = auth.ticket(token);
  assert.equal(auth.redeem(ticket).token, token);
  assert.throws(() => auth.redeem(ticket), /too old/);
  const late = auth.ticket(token); t += 31e3;
  assert.throws(() => auth.redeem(late.ticket), /too old/);
});

test('a request is local only from this machine and without a proxy header', () => {
  const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });
  assert.equal(isLocal(req('127.0.0.1')), true);
  assert.equal(isLocal(req('::1')), true);
  assert.equal(isLocal(req('::ffff:127.0.0.1')), true);
  assert.equal(isLocal(req('192.168.1.20')), false);
  assert.equal(isLocal(req('127.0.0.1', { 'x-forwarded-for': '203.0.113.9' })), false);
  assert.equal(isLocal(req('127.0.0.1', { forwarded: 'for=203.0.113.9' })), false);
  assert.equal(tokenOf(req('', { authorization: 'Bearer abc' })), 'abc');
  assert.equal(tokenOf(req('', { cookie: 'a=1; deck_session=xyz; b=2' })), 'xyz');
  assert.equal(tokenOf(req('', { cookie: 'not_deck_session=xyz' })), null);
});

test('a device that follows reads and answers, and nothing else', () => {
  // Reading the sessions and their changes, its own layout, writing to Claude.
  for (const p of ['/api/sessions', '/api/info', '/api/pending', '/api/ui', '/api/sessions/abc/log', '/api/sessions/abc/git/diff', '/api/orgs/o1/limits', '/', '/app.js', '/vendor/xterm/lib/xterm.js'])
    assert.equal(followMay('GET', p), true, p);
  assert.equal(followMay('PUT', '/api/ui', {}), true);
  assert.equal(followMay('POST', '/api/sessions/abc/tasks/t1/stop'), true);
  for (const type of ['send', 'answer', 'stop']) assert.equal(followMaySay(type), true, type);
  // Of a session, only what changes its display.
  assert.equal(followMay('PATCH', '/api/sessions/abc', { unread: false }), true);
  assert.equal(followMay('PATCH', '/api/sessions/abc', { title: 'x', pinned: true }), true);
  for (const body of [{ permissionMode: 'bypassPermissions' }, { model: 'x' }, { title: 'x', permissionMode: 'acceptEdits' }, { context: 'x' }, { spaceId: 's' }, {}, null])
    assert.equal(followMay('PATCH', '/api/sessions/abc', body), false, JSON.stringify(body));
  // Everything else is closed: new sessions, settings, files, git actions, the terminal, and any route nobody listed.
  for (const [m, p] of [['POST', '/api/sessions'], ['DELETE', '/api/sessions/abc'], ['POST', '/api/sessions/abc/fork'], ['POST', '/api/sessions/abc/rewind'], ['POST', '/api/sessions/abc/upload'],
    ['POST', '/api/sessions/abc/git/act'], ['POST', '/api/sessions/abc/git/checkout'], ['GET', '/api/sessions/abc/fs/file'], ['PUT', '/api/sessions/abc/fs/file'], ['GET', '/api/fs/dirs'],
    ['POST', '/api/orgs'], ['PATCH', '/api/orgs/o1'], ['GET', '/api/orgs/o1/mcp'], ['POST', '/api/open-url'], ['POST', '/api/procs/stop'], ['GET', '/api/auth/devices'], ['PATCH', '/api/auth/devices/d1'],
    ['GET', '/api/something-new'], ['GET', '/API/sessions/abc/fs/file'], ['GET', '//api/fs/dirs'], ['GET', '/Api'], ['GET', '/api/sessions/abc/log/'], ['GET', '/api/sessions/a/b/log'], ['POST', '/app.js'], ['DELETE', '/']])
    assert.equal(followMay(m, p, { title: 'x' }), false, `${m} ${p}`);
  for (const type of ['term.open', 'term.input', 'proc.stop', 'anything', undefined]) assert.equal(followMaySay(type), false, String(type));
});

test('a new device follows; the computer gives full access, and takes it back', () => {
  let t = 1e12;
  const file = path.join(tmp(), 'devices.json');
  const auth = createAuth({ file, now: () => t });
  const phone = device();
  const d = pairNow(auth, { name: 'Phone', publicKey: phone.publicKey });
  assert.equal(d.access, 'follow');
  const { nonce } = auth.challenge(d.id);
  const { token } = auth.signIn({ deviceId: d.id, nonce, signature: phone.sign(d.id, nonce) });
  assert.equal(auth.check(token).access, 'follow');
  assert.equal(auth.setAccess(d.id, 'full').access, 'full');
  assert.equal(auth.check(token).access, 'full', 'the open session follows at once');
  assert.equal(createAuth({ file, now: () => t }).list()[0].access, 'full', 'kept on disk');
  assert.throws(() => auth.setAccess(d.id, 'admin'), /Unknown access/);
  assert.throws(() => auth.setAccess('nobody', 'full'), /Unknown device/);
  // A device paired before this rule has no access written: it keeps full access.
  const old = path.join(tmp(), 'devices.json');
  fs.writeFileSync(old, JSON.stringify({ devices: [{ id: 'old', name: 'Old phone', publicKey: phone.publicKey, createdAt: 1, lastSeen: null }] }));
  assert.equal(createAuth({ file: old, now: () => t }).list()[0].access, 'full');
});

// ---------- The real server ----------

const KEY = 'test-launch-key';
function startServer(env = {}) {
  const dir = tmp();
  const child = spawn(process.execPath, [path.join(HERE, '..', 'server.mjs')], {
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DATA_DIR: path.join(dir, 'data'), WORKSPACE: dir, HOME: dir, ALLOWED_HOSTS: '', REMOTE_AUTH: '', DECK_RUNTIME: '', DECK_SECRETS: 'file', MARCEL_DECK_LOCAL_KEY: KEY, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`the server did not start:\n${out}`)); }, 20e3);
    const read = chunk => {
      out += chunk;
      const m = out.match(/"port":(\d+)/);
      if (m) { clearTimeout(timer); resolve({ url: `http://127.0.0.1:${m[1]}`, port: m[1], dir, stop: () => new Promise(r => { child.once('exit', r); child.kill(); }) }); }
    };
    child.stdout.on('data', read); child.stderr.on('data', read);
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`the server stopped (${code}):\n${out}`)); });
  });
}
const REMOTE = { 'x-forwarded-for': '203.0.113.9' };
// node:http, not fetch: fetch does not let a test choose the Host header.
// A call from this machine carries the launch key, as the interface does with its cookie; `{ keyless: true }` leaves it out.
const withKey = (headers, keyless) => keyless || headers.authorization || headers['x-forwarded-for'] ? headers : { ...headers, authorization: `Bearer ${KEY}` };
const call = (url, { method = 'GET', headers = {}, body, keyless } = {}) => new Promise((resolve, reject) => {
  headers = withKey(headers, keyless);
  const data = body ? JSON.stringify(body) : null;
  const req = http.request(url, { method, headers: { ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, res => {
    let text = ''; res.setEncoding('utf8'); res.on('data', c => { text += c; });
    res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, json, text, headers: { get: k => [].concat(res.headers[k] || []).join(', ') || null } }); });
  });
  req.on('error', reject); req.end(data || undefined);
});
const socket = (port, headers, host = '127.0.0.1') => new Promise(resolve => {
  const ws = new WebSocket(`ws://${host}:${port}/ws`, { headers: withKey(headers || {}) });
  ws.once('message', () => resolve({ ok: true, ws }));
  ws.once('unexpected-response', (req, res) => resolve({ ok: false, status: res.statusCode }));
  ws.once('error', () => resolve({ ok: false, status: 0 }));
});

test('the server: this machine passes, another machine needs a paired device', async () => {
  const srv = await startServer();
  try {
    const { url, port } = srv;
    // This machine: as before.
    assert.equal((await call(`${url}/api/health`)).status, 200);
    assert.equal((await call(`${url}/api/sessions`)).status, 200);
    assert.equal((await call(`${url}/`)).status, 200);
    assert.equal((await call(`${url}/api/health`, { headers: { host: 'evil.example' } })).status, 403, 'the DNS rebinding guard stays');
    const local = await socket(port); assert.equal(local.ok, true); local.ws.close();

    // Another machine, no session: nothing but the auth doors.
    for (const p of ['/api/health', '/api/sessions', '/api/ui', '/api/auth/devices', '/api/auth/me', '/', '/app.js', '/vendor/xterm/lib/xterm.js'])
      assert.equal((await call(url + p, { headers: REMOTE })).status, 401, p);
    assert.equal((await call(`${url}/api/auth/pairings`, { method: 'POST', headers: REMOTE })).status, 401, 'a remote machine cannot start a pairing');
    assert.deepEqual(await socket(port, REMOTE), { ok: false, status: 401 });
    assert.equal((await call(`${url}/api/auth/hello`, { headers: REMOTE })).json.app, 'marcel-deck');
    assert.equal((await call(`${url}/api/sessions`, { headers: { ...REMOTE, authorization: 'Bearer guess' } })).status, 401);

    // Pair, on the computer then on the device.
    const phone = device();
    const { code } = (await call(`${url}/api/auth/pairings`, { method: 'POST' })).json;
    const paired = await call(`${url}/api/auth/pair`, { method: 'POST', headers: REMOTE, body: { code, name: 'Test phone', publicKey: phone.publicKey } });
    assert.equal(paired.status, 200);
    // It waits: the computer sees the name and the six digits, the device is not in yet.
    const wid = paired.json.pairing.id;
    assert.deepEqual((await call(`${url}/api/auth/pair/state`, { method: 'POST', headers: REMOTE, body: { id: wid } })).json, { state: 'pending' });
    const card0 = (await call(`${url}/api/auth/waiting`)).json.waiting;
    assert.equal(card0.length, 1); assert.equal(card0[0].name, 'Test phone');
    assert.equal(card0[0].digits, pairDigits(code, phone.publicKey), 'the device computes the same six digits');
    assert.equal((await call(`${url}/api/auth/waiting`, { headers: REMOTE })).status, 401);
    assert.equal((await call(`${url}/api/auth/waiting/${wid}/accept`, { method: 'POST', headers: REMOTE })).status, 401, 'only the computer accepts');
    const early = (await call(`${url}/api/auth/challenge`, { method: 'POST', headers: REMOTE, body: { deviceId: 'nobody' } })).json;
    assert.equal((await call(`${url}/api/auth/session`, { method: 'POST', headers: REMOTE, body: { deviceId: 'nobody', nonce: early.nonce, signature: phone.sign('nobody', early.nonce) } })).status, 401, 'no sign-in before the accept');
    const accepted = await call(`${url}/api/auth/waiting/${wid}/accept`, { method: 'POST' });
    assert.equal(accepted.status, 200);
    const id = accepted.json.device.id;
    assert.deepEqual((await call(`${url}/api/auth/pair/state`, { method: 'POST', headers: REMOTE, body: { id: wid } })).json, { state: 'accepted', device: { id } });
    const { nonce } = (await call(`${url}/api/auth/challenge`, { method: 'POST', headers: REMOTE, body: { deviceId: id } })).json;
    const signed = await call(`${url}/api/auth/session`, { method: 'POST', headers: REMOTE, body: { deviceId: id, nonce, signature: phone.sign(id, nonce) } });
    assert.equal(signed.status, 200);
    const bearer = { ...REMOTE, authorization: `Bearer ${signed.json.token}` };

    // The device is in.
    assert.equal((await call(`${url}/api/sessions`, { headers: bearer })).status, 200);
    assert.equal((await call(`${url}/api/auth/me`, { headers: bearer })).json.device.name, 'Test phone');
    assert.equal((await call(`${url}/api/sessions`, { headers: { ...bearer, host: '192.168.1.5:3737' } })).status, 200, 'a device reaches the computer by its network address');
    // It cannot manage devices.
    assert.equal((await call(`${url}/api/auth/devices`, { headers: bearer })).status, 403);
    assert.equal((await call(`${url}/api/auth/pairings`, { method: 'POST', headers: bearer })).status, 403);
    assert.equal((await call(`${url}/api/auth/devices/${id}`, { method: 'DELETE', headers: bearer })).status, 403);

    // Its layout is its own: it starts from the layout of the computer, then the two no longer touch.
    await call(`${url}/api/ui`, { method: 'PUT', body: { railHidden: true } });
    assert.equal((await call(`${url}/api/info`)).json.device, null);
    assert.equal((await call(`${url}/api/info`, { headers: bearer })).json.device.id, id);
    assert.deepEqual((await call(`${url}/api/ui`, { headers: bearer })).json, { railHidden: true });
    await call(`${url}/api/ui`, { method: 'PUT', headers: bearer, body: { railHidden: false, phone: 1 } });
    assert.deepEqual((await call(`${url}/api/ui`)).json, { railHidden: true });
    assert.deepEqual((await call(`${url}/api/ui`, { headers: bearer })).json, { railHidden: false, phone: 1 });
    assert.equal(fs.existsSync(path.join(srv.dir, 'data', `ui-${id}.json`)), true);

    // A new device only follows: the server refuses the rest, whatever the interface shows.
    assert.equal(accepted.json.device.access, 'follow');
    const refused = await call(`${url}/api/fs/dirs`, { headers: bearer });
    assert.equal(refused.status, 403); assert.equal(refused.json.code, 'follow');
    assert.equal((await call(`${url}/api/sessions`, { method: 'POST', headers: bearer, body: { orgId: 'x' } })).status, 403);
    for (const p of ['/API/fs/dirs', '/Api/Fs/Dirs', '//api/fs/dirs', '/api/fs/dirs/', '/api//fs/dirs', '/%61pi/fs/dirs', '/api/fs/dirs%2F', '/./api/fs/dirs', '/x/../api/fs/dirs'])
      assert.notEqual((await call(url + p, { headers: bearer })).status, 200, `no way around: ${p}`);
    assert.equal((await call(`${url}/api/open-url`, { method: 'POST', headers: bearer, body: { url: 'https://example.com' } })).status, 403);
    assert.equal((await call(`${url}/api/sessions/none`, { method: 'PATCH', headers: bearer, body: { permissionMode: 'bypassPermissions' } })).status, 403);
    assert.notEqual((await call(`${url}/api/sessions/none`, { method: 'PATCH', headers: bearer, body: { unread: false } })).status, 403, 'its display is its own');
    assert.equal((await call(`${url}/api/auth/devices/${id}`, { method: 'PATCH', headers: bearer, body: { access: 'full' } })).status, 403, 'a device cannot raise itself');
    const follower = await socket(port, bearer);
    const said = new Promise(r => follower.ws.on('message', raw => { const m = JSON.parse(raw); if (m.type === 'toast') r(m); }));
    follower.ws.send(JSON.stringify({ type: 'term.open', id: 'x' }));
    assert.equal((await said).code, 'follow', 'no terminal for a device that follows');
    // A message that is valid JSON but not an object does not stop the server.
    for (const odd of ['null', '7', '"x"', '[]']) follower.ws.send(odd);
    await new Promise(r => setTimeout(r, 150));
    assert.equal((await call(`${url}/api/health`)).status, 200, 'the server is still there');
    follower.ws.close();
    // A page of another site cannot act through the browser of the user: the browser names its origin.
    assert.equal((await call(`${url}/api/ui`, { method: 'PUT', headers: { origin: 'https://evil.example' }, body: { stolen: 1 } })).status, 403);
    assert.equal((await call(`${url}/api/ui`, { method: 'PUT', headers: { origin: 'null' }, body: { stolen: 1 } })).status, 403);
    assert.equal((await call(`${url}/api/ui`, { method: 'PUT', headers: { origin: url }, body: { railHidden: true } })).status, 200, 'its own pages pass');
    // Full access is given on the computer, and taken back there.
    assert.equal((await call(`${url}/api/auth/devices/${id}`, { method: 'PATCH', body: { access: 'full' } })).json.device.access, 'full');
    assert.equal((await call(`${url}/api/fs/dirs`, { headers: bearer })).status, 200);
    // Taking rights back closes what the device had open.
    const stillOpen = await socket(port, bearer);
    const lowered = new Promise(r => stillOpen.ws.on('close', code => r(code)));
    assert.equal((await call(`${url}/api/auth/devices/${id}`, { method: 'PATCH', body: { access: 'follow' } })).json.device.name, 'Test phone', 'the name stays');
    assert.equal(await lowered, 1012, 'its connection ends when its rights go down');
    assert.equal((await call(`${url}/api/fs/dirs`, { headers: bearer })).status, 403);

    // The web view: a ticket becomes a cookie, once.
    const { ticket } = (await call(`${url}/api/auth/ticket`, { method: 'POST', headers: bearer })).json;
    const enter = await call(`${url}/api/auth/enter?ticket=${ticket}`, { headers: REMOTE });
    assert.equal(enter.status, 200);
    assert.match(enter.text, /http-equiv="refresh" content="0;url=\/"/, 'the page goes to the interface by itself: a redirect would lose the Strict cookie');
    const cookie = enter.headers.get('set-cookie');
    assert.match(cookie, /^deck_session=[\w-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
    assert.equal((await call(`${url}/api/auth/enter?ticket=${ticket}`, { headers: REMOTE })).status, 401);
    const withCookie = { ...REMOTE, cookie: cookie.split(';')[0] };
    assert.equal((await call(`${url}/`, { headers: withCookie })).status, 200);
    const live = await socket(port, withCookie);
    assert.equal(live.ok, true);

    // Removed on the computer: the session ends and the open socket is closed.
    const closed = new Promise(r => live.ws.once('close', code => r(code)));
    assert.equal((await call(`${url}/api/auth/devices`)).json.devices.length, 1);
    assert.equal((await call(`${url}/api/auth/devices/${id}`, { method: 'DELETE' })).status, 200);
    assert.equal(await closed, 1008);
    assert.equal((await call(`${url}/api/sessions`, { headers: bearer })).status, 401);
    assert.deepEqual(await socket(port, withCookie), { ok: false, status: 401 });
    await new Promise(r => setTimeout(r, 100));
    assert.equal(fs.existsSync(path.join(srv.dir, 'data', `ui-${id}.json`)), false, 'its layout goes with it');
  } finally { await srv.stop(); }
});

test('the server: REMOTE_AUTH=off keeps the old rule', async () => {
  const srv = await startServer({ REMOTE_AUTH: 'off' });
  try {
    assert.equal((await call(`${srv.url}/api/sessions`, { headers: REMOTE })).status, 200);
    assert.equal((await call(`${srv.url}/api/sessions`, { headers: { ...REMOTE, host: 'evil.example' } })).status, 403);
  } finally { await srv.stop(); }
});

test('the server: remote access opens a second door, for paired devices only', async () => {
  const srv = await startServer();
  try {
    const { url } = srv;
    const lan = Object.values(os.networkInterfaces()).flat().find(i => i && !i.internal && i.family === 'IPv4')?.address;
    const free = await new Promise(r => { const s = http.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });

    assert.equal((await call(`${url}/api/auth/devices`)).json.remote.listening, false);
    assert.equal((await call(`${url}/api/auth/remote`, { method: 'PUT', headers: REMOTE, body: { enabled: true } })).status, 401, 'only the computer turns it on');
    assert.equal((await call(`${url}/api/auth/remote`, { method: 'PUT', body: { enabled: true, port: 80 } })).status, 400);
    const on = (await call(`${url}/api/auth/remote`, { method: 'PUT', body: { enabled: true, port: free, awake: false } })).json.remote;
    assert.equal(on.listening, true); assert.equal(on.error, '');

    const card = (await call(`${url}/api/auth/pairings`, { method: 'POST' })).json;
    assert.match(card.link, /^marceldeck:\/\/pair#[\w-]+$/);
    const told = JSON.parse(Buffer.from(card.link.split('#')[1], 'base64url').toString());
    assert.equal(told.code, card.code); assert.equal(told.v, 1);
    assert.ok(card.qr.size >= 21 && card.qr.path.startsWith('M'));

    if (lan) {
      // A request to the network address of this computer does not come from 127.0.0.1: it is a real remote request.
      const door = `http://${lan}:${free}`;
      assert.ok(told.urls.includes(door));
      assert.equal((await call(`${door}/api/sessions`)).status, 401);
      assert.equal((await call(`${door}/`)).status, 401);
      assert.deepEqual(await socket(free, undefined, lan), { ok: false, status: 401 });
      const phone = device();
      const wid = (await call(`${door}/api/auth/pair`, { method: 'POST', body: { code: card.code, name: 'Phone', publicKey: phone.publicKey } })).json.pairing.id;
      const id = (await call(`${url}/api/auth/waiting/${wid}/accept`, { method: 'POST' })).json.device.id;
      const { nonce } = (await call(`${door}/api/auth/challenge`, { method: 'POST', body: { deviceId: id } })).json;
      const { token } = (await call(`${door}/api/auth/session`, { method: 'POST', body: { deviceId: id, nonce, signature: phone.sign(id, nonce) } })).json;
      const bearer = { authorization: `Bearer ${token}` };
      assert.equal((await call(`${door}/api/sessions`, { headers: bearer })).status, 200);
      const live = await socket(free, bearer, lan);
      assert.equal(live.ok, true);
      const closed = new Promise(r => live.ws.once('close', r));
      // Turned off: the door closes and the device is cut.
      assert.equal((await call(`${url}/api/auth/remote`, { method: 'PUT', body: { enabled: false } })).json.remote.listening, false);
      await closed;
      await assert.rejects(call(`${door}/api/auth/hello`));
    }
    // The setting is kept: a new start opens the door again.
    const kept = JSON.parse(fs.readFileSync(path.join(srv.dir, 'data', 'settings.json'), 'utf8')).remote;
    assert.deepEqual(kept, { enabled: false, port: free, awake: false });
  } finally { await srv.stop(); }
});
