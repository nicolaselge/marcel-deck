// The real server, for lot S2: secrets leave settings.json, critical actions ask for presence.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KEY = 'test-launch-key';

function start(dir, seed) {
  const data = path.join(dir, 'data');
  fs.mkdirSync(data, { recursive: true });
  if (seed) fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify(seed));
  const child = spawn(process.execPath, [path.join(HERE, '..', 'server.mjs')], {
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DATA_DIR: data, WORKSPACE: dir, HOME: dir, ALLOWED_HOSTS: '', REMOTE_AUTH: '', DECK_RUNTIME: '', DECK_SECRETS: 'file', DECK_NO_CLAUDE_UPDATE: '1', MARCEL_DECK_LOCAL_KEY: KEY },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`no start:\n${out}`)); }, 20e3);
    const read = c => { out += c; const m = out.match(/"port":(\d+)/); if (m) { clearTimeout(timer); resolve({ url: `http://127.0.0.1:${m[1]}`, data, stop: () => new Promise(r => { child.once('exit', r); child.kill(); }) }); } };
    child.stdout.on('data', read); child.stderr.on('data', read);
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`stopped (${code}):\n${out}`)); });
  });
}
const call = async (srv, method, p, body, headers = {}) => {
  const r = await fetch(srv.url + p, { method, headers: { authorization: `Bearer ${KEY}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
};

test('secrets leave settings.json at start, and are never sent to the page', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-s2-'));
  const root = path.join(dir, 'ws'); fs.mkdirSync(root);
  const srv = await start(dir, { orgs: [{ id: 'default', name: 'Main', icon: 'planet', root, auth: 'api', apiKey: 'sk-ant-old', oauthToken: 'tok-old', openrouterKey: 'sk-or-old' }],
    security: { on: true, totp: { secret: 'JBSWY3DPEHPK3PXP', backups: [], last: 1 } } });
  try {
    const settings = fs.readFileSync(path.join(srv.data, 'settings.json'), 'utf8');
    for (const v of ['sk-ant-old', 'tok-old', 'sk-or-old', 'JBSWY3DPEHPK3PXP']) assert.ok(!settings.includes(v), `${v} is out of settings.json`);
    const file = path.join(srv.data, 'secrets.json');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(kept['org:default:apiKey'], 'sk-ant-old');
    assert.equal(kept['lock:totp'], 'JBSWY3DPEHPK3PXP');
    const info = (await call(srv, 'GET', '/api/info')).json;
    assert.equal(info.orgs[0].apiKeySet, true); assert.equal(info.orgs[0].openrouterKeySet, true);
    assert.ok(!JSON.stringify(info).includes('sk-ant-old'));
    assert.deepEqual(info.secrets, { store: 'file', fallback: true });
    // A new key goes to the store, not to settings.json.
    assert.equal((await call(srv, 'PATCH', '/api/orgs/default', { apiKey: 'sk-ant-new' })).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))['org:default:apiKey'], 'sk-ant-new');
    assert.ok(!fs.readFileSync(path.join(srv.data, 'settings.json'), 'utf8').includes('sk-ant-new'));
    assert.equal((await call(srv, 'PATCH', '/api/orgs/default', { apiKey: null })).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))['org:default:apiKey'], undefined);
  } finally { await srv.stop(); }
});

test('with the app code on, a critical action asks for it (428), and goes through with it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-s2-'));
  const srv = await start(dir);
  try {
    // Without a lock the action goes on, as before.
    assert.equal((await call(srv, 'PATCH', '/api/orgs/default', { oauthToken: 'tok-1' })).status, 200);
    assert.equal((await call(srv, 'PUT', '/api/lock/code', { code: '2468' })).status, 200);
    assert.equal((await call(srv, 'PUT', '/api/lock', { on: true })).status, 200);

    const need = await call(srv, 'PATCH', '/api/orgs/default', { oauthToken: 'tok-2' });
    assert.equal(need.status, 428);
    assert.deepEqual([need.json.key, need.json.mode, need.json.reason], ['presence', 'code', 'secret']);
    const wrong = await call(srv, 'PATCH', '/api/orgs/default', { oauthToken: 'tok-2' }, { 'x-presence-code': '0000' });
    assert.equal(wrong.status, 428); assert.equal(wrong.json.wrong, true);
    assert.equal((await call(srv, 'PATCH', '/api/orgs/default', { oauthToken: 'tok-2' }, { 'x-presence-code': '2468' })).status, 200);

    // "Allow everything": the application level, a session, a space.
    for (const [m, p, b] of [['PUT', '/api/app', { permissionMode: 'bypassPermissions' }], ['POST', '/api/sessions', { orgId: 'default', permissionMode: 'bypassPermissions' }],
      ['PUT', '/api/orgs/default/spaces/s1', { permissionMode: 'bypassPermissions' }], ['PATCH', '/api/orgs/default', { permissionMode: 'bypassPermissions' }]]) {
      const r = await call(srv, m, p, b);
      assert.equal(r.status, 428, `${m} ${p}`); assert.equal(r.json.reason, 'bypass');
    }
    // A change that does not turn it on needs nothing.
    assert.equal((await call(srv, 'PUT', '/api/app', { permissionMode: 'plan' })).status, 200);
    const ok = await call(srv, 'PUT', '/api/app', { permissionMode: 'bypassPermissions' }, { 'x-presence-code': '2468' });
    assert.equal(ok.status, 200);
    assert.equal((await call(srv, 'PUT', '/api/app', { permissionMode: 'bypassPermissions' })).status, 200, 'already on: nothing changes, nothing to confirm');

    // A pairing and full access.
    assert.equal((await call(srv, 'POST', '/api/auth/pairings', {})).status, 428);
    // Turning the lock off asks the code itself (and no second check, there is no system dialog here).
    assert.equal((await call(srv, 'POST', '/api/lock/off', { code: '0000' })).status, 401);
    assert.equal((await call(srv, 'POST', '/api/lock/off', { code: '2468' })).status, 200);
    assert.equal((await call(srv, 'POST', '/api/auth/pairings', {})).status, 200, 'no lock, no code: as before');
  } finally { await srv.stop(); }
});
