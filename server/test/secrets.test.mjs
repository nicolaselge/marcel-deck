// Tests of the secret store: a fake backend, the file fallback, and one round trip with the real keychain on macOS.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSecrets, macBackend, fileBackend } from '../secrets.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deck-secrets-'));
const fake = () => { const m = new Map(); return { name: 'fake', m, get: async n => m.get(n) ?? null, set: async (n, v) => { m.set(n, v); }, del: async n => { m.delete(n); } }; };

test('a secret goes to the backend, not to the file, and peek reads the memory', async () => {
  const dir = tmp(), be = fake(), s = createSecrets({ dir, primary: be });
  await s.set('org:a:apiKey', 'sk-1');
  assert.equal(be.m.get('org:a:apiKey'), 'sk-1');
  assert.equal(s.peek('org:a:apiKey'), 'sk-1');
  assert.ok(!fs.existsSync(path.join(dir, 'secrets.json')));
  assert.deepEqual(s.status(), { store: 'fake', fallback: false });
  // A new start reads it again.
  const again = createSecrets({ dir, primary: be });
  assert.equal(again.peek('org:a:apiKey'), null);
  await again.init(['org:a:apiKey']);
  assert.equal(again.peek('org:a:apiKey'), 'sk-1');
  await again.del('org:a:apiKey');
  assert.equal(again.peek('org:a:apiKey'), null);
  assert.equal(be.m.size, 0);
});

test('a backend that fails sends the secret to the file (mode 600) and the status says it', async () => {
  const dir = tmp(), be = { name: 'broken', get: async () => { throw new Error('no'); }, set: async () => { throw new Error('no'); }, del: async () => { throw new Error('no'); } };
  const s = createSecrets({ dir, primary: be });
  await s.set('lock:totp', 'ABC');
  const f = path.join(dir, 'secrets.json');
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8'))['lock:totp'], 'ABC');
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.equal(s.status().fallback, true);
  assert.equal(await s.get('lock:totp'), 'ABC');
  await s.del('lock:totp');
  assert.ok(!fs.existsSync(f));
});

test('no backend: the file holds everything', async () => {
  const dir = tmp(), s = createSecrets({ dir, primary: null });
  await s.set('a', 'x'); await s.set('b', 'y');
  assert.deepEqual(s.status(), { store: 'file', fallback: true });
  const again = createSecrets({ dir, primary: null });
  await again.init(['a', 'b']);
  assert.equal(again.peek('b'), 'y');
});

test('a secret left in the file by an older start is read, and moves to the backend when it is set again', async () => {
  const dir = tmp(), be = fake();
  await fileBackend({ dir }).set('k', 'old');
  const s = createSecrets({ dir, primary: be });
  assert.equal(await s.get('k'), 'old');
  await s.set('k', 'new');
  assert.equal(be.m.get('k'), 'new');
  assert.ok(!fs.existsSync(path.join(dir, 'secrets.json')));
});

test('names are checked and an empty value removes the secret', async () => {
  const s = createSecrets({ dir: tmp(), primary: fake() });
  await assert.rejects(() => s.set('bad name"; rm', 'x'), /Bad secret name/);
  await s.set('ok', 'v'); await s.set('ok', '');
  assert.equal(s.peek('ok'), null);
});

test('the macOS backend puts the secret on stdin, never in the arguments', async () => {
  const calls = [];
  const be = macBackend({ service: 'Test', exec: async (cmd, args, input) => { calls.push({ cmd, args, input }); return { code: 0, out: '' }; } });
  await be.set('org:a:apiKey', 'sk-secret value');
  assert.deepEqual(calls[0].args, ['-i']);
  assert.ok(!JSON.stringify(calls[0].args).includes('sk-secret'));
  assert.ok(!calls[0].input.includes('sk-secret'), 'the value is encoded, not in the clear');
});

test('real keychain round trip (macOS, test service, deleted at the end)', { skip: process.platform !== 'darwin' }, async () => {
  const service = `Marcel Deck test ${process.pid}`, name = 'test:roundtrip', value = 'sk-ant-"quoted" \'x\' é\nline2';
  const be = macBackend({ service });
  try {
    await be.set(name, value);
    assert.equal(await be.get(name), value);
    await be.set(name, value + '2');   // an update
    assert.equal(await be.get(name), value + '2');
  } finally {
    await be.del(name);
  }
  assert.equal(await be.get(name), null);
});
