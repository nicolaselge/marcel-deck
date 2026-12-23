// Tests of the HTTP routes and WebSocket dictation messages of the local models (local/routes.mjs), with real express.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { registerLocalRoutes, dictationMessage } from '../local/routes.mjs';
import { uerr } from '../local/errors.mjs';

async function serve(local) {
  const app = express();
  app.set('env', 'test');   // no error log on stderr
  app.use(express.json());
  registerLocalRoutes(app, { local });
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (method, url, body) => {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = { html: text.slice(0, 200) }; }
    return { status: r.status, body: json };
  };
  return { call, close: () => new Promise(r => { srv.closeAllConnections?.(); srv.close(r); }) };
}

test('routes: results are JSON, errors are 400 with the sentence, its key, vars and code', async () => {
  const calls = [];
  const local = {
    state: async () => ({ ok: 'state' }),
    download: async id => { calls.push(['download', id]); throw uerr('Il faut {need} Go.', { need: 3 }, 'DISK'); },
    pause: id => ({ paused: id }), cancel: async () => undefined,
    setRoles: roles => { calls.push(['roles', roles]); return roles; },
    logs: role => [role],
  };
  const s = await serve(local);
  try {
    assert.deepEqual(await s.call('GET', '/api/local'), { status: 200, body: { ok: 'state' } });
    const e = await s.call('POST', '/api/local/models/qwen3.5-4b/download');
    assert.equal(e.status, 400);
    assert.deepEqual(e.body, { error: 'Il faut 3 Go.', key: 'Il faut {need} Go.', vars: { need: 3 }, code: 'DISK' });
    assert.deepEqual(calls[0], ['download', 'qwen3.5-4b']);
    assert.deepEqual((await s.call('POST', '/api/local/models/m1/pause')).body, { paused: 'm1' });
    assert.deepEqual((await s.call('POST', '/api/local/models/m1/cancel')).body, { ok: true }, 'undefined gives { ok: true }');
    assert.equal((await s.call('PUT', '/api/local/roles', { roles: { chat: 'a' } })).status, 200);
    assert.deepEqual(calls[1], ['roles', { chat: 'a' }]);
    await s.call('PUT', '/api/local/roles', {});
    assert.deepEqual(calls[2], ['roles', {}]);
    assert.deepEqual((await s.call('GET', '/api/local/logs/chat')).body, { lines: ['chat'] });
  } finally { await s.close(); }
});

const SYNC = 'bug: routes.mjs line 9-10, route(): fn(req, res) is called outside the promise chain, so a synchronous throw (idOf() on a bad id, an invalid repo, local.download() throwing DISK or "unknown model" synchronously, local.pause...) escapes the .catch and becomes an HTML 500 from express instead of the JSON 400 { error, key, vars, code }';

test('routes: a synchronous error is a JSON 400 too (bad id, invalid repo, service throwing synchronously)', async () => {
  const local = { download: () => { throw uerr('Il faut {need} Go.', { need: 3 }, 'DISK'); }, pause: () => ({}), hfRepo: async () => ({}) };
  const s = await serve(local);
  try {
    const bad = await s.call('POST', '/api/local/models/BAD%20ID/download');
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /invalide/);
    const d = await s.call('POST', '/api/local/models/m1/download');
    assert.equal(d.status, 400);
    assert.equal(d.body.code, 'DISK');
    assert.equal((await s.call('GET', '/api/local/hf/repo?repo=..%2Fx')).status, 400);
    assert.equal((await s.call('POST', '/api/local/hf/download', { repo: '../x', quant: 'Q4' })).status, 400);
  } finally { await s.close(); }
});

test('routes: a busy engine is 503, other errors 400', async () => {
  const local = { ask: async () => { throw uerr('Le modèle local est occupé.', {}, 'BUSY'); }, embed: async () => { throw new Error('plain'); } };
  const s = await serve(local);
  try {
    const b = await s.call('POST', '/api/local/test/chat', {});
    assert.equal(b.status, 503);
    assert.equal(b.body.code, 'BUSY');
    const e = await s.call('POST', '/api/local/test/embed', {});
    assert.equal(e.status, 400);
    assert.equal(e.body.error, 'plain');
    assert.equal(e.body.key, 'plain');
    const r = await s.call('POST', '/api/local/test/voice', {});
    assert.equal(r.status, 400);
    assert.match(r.body.error, /Rôle inconnu/);
  } finally { await s.close(); }
});

test('routes: the test route sends a bounded prompt', async () => {
  let seen;
  const local = { ask: async o => { seen = o; return { text: 'OK', model: 'm', ms: 1, tokens: 2 }; } };
  const s = await serve(local);
  try {
    const r = await s.call('POST', '/api/local/test/small', { prompt: 'x'.repeat(5000) });
    assert.equal(r.body.ok, true);
    assert.equal(seen.prompt.length, 2000);
    assert.equal(seen.role, 'small');
    assert.equal(seen.maxTokens, 64);
  } finally { await s.close(); }
});

test('routes: hf download needs confirm === true and a valid repo; the confirm flag is passed on as is', async () => {
  const seen = [];
  const local = { hfDownload: async (repo, quant, o) => { seen.push([repo, quant, o]); return { started: true }; }, hfRepo: async r => ({ r }), hfSearch: async q => [q] };
  const s = await serve(local);
  try {
    await s.call('POST', '/api/local/hf/download', { repo: 'o/r', quant: 'Q4_K_M' });
    await s.call('POST', '/api/local/hf/download', { repo: 'o/r', quant: 'Q4_K_M', confirm: 'true' });
    await s.call('POST', '/api/local/hf/download', { repo: 'o/r', quant: 'Q4_K_M', confirm: true });
    assert.deepEqual(seen.map(x => x[2].confirm), [false, false, true]);
    for (const body of [{ repo: '../x', quant: 'Q4' }, { repo: 'o/r' }, { repo: 'o/r', quant: 'x'.repeat(61) }, {}]) {
      const r = await s.call('POST', '/api/local/hf/download', body);
      assert.ok(r.status >= 400, JSON.stringify(body));
    }
    assert.equal(seen.length, 3, 'an invalid request never reaches the service');
    assert.ok((await s.call('GET', '/api/local/hf/repo?repo=..%2Fx')).status >= 400);
    assert.deepEqual((await s.call('GET', '/api/local/hf/repo?repo=o/r')).body, { r: 'o/r' });
    assert.deepEqual((await s.call('GET', '/api/local/hf/search?q=qwen')).body, ['qwen']);
  } finally { await s.close(); }
});

test('routes: with the real service, a download from Hugging Face without confirm is refused', async () => {
  const { createLocal } = await import('../local/index.mjs');
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-lrt-'));
  const local = createLocal({ dataDir: dir, bins: { llm: null, stt: null }, profileFn: async () => ({ total: 8 * 1024 ** 3, gpu: null, backend: 'cpu', cpu: 'x', perfCores: 2 }), log: { log() {} } });
  const s = await serve(local);
  try {
    const r = await s.call('POST', '/api/local/hf/download', { repo: 'o/r', quant: 'Q4_K_M' });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /Confirmation/);
  } finally { await s.close(); await local.stopAll(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- dictationMessage ----------

function fakeWs() {
  const ws = { readyState: 1, sent: [], handlers: {}, send(m) { ws.sent.push(JSON.parse(m)); }, on(ev, fn) { ws.handlers[ev] = fn; } };
  return ws;
}
function fakeLocal({ hasVoice = true, lang = 'ui' } = {}) {
  const l = { started: 0, ended: 0, warmed: [], transcribed: 0,
    store: { settings: () => ({ dictation: { lang } }) },
    dictationStart() { l.started++; }, dictationEnd() { l.ended++; },
    has: async () => hasVoice, warm: async r => { l.warmed.push(r); return true; },
    transcribe: async () => { l.transcribed++; return { text: 'x' }; } };
  return l;
}
const tick = () => new Promise(r => setTimeout(r, 20));

test('dictationMessage: a message that is not a dictation one returns false', () => {
  const ws = fakeWs(), local = fakeLocal();
  for (const m of [{ type: 'send' }, { type: 5 }, {}, { type: 'dictation.start' }]) assert.equal(dictationMessage(ws, m, { local }), false, JSON.stringify(m));
  assert.equal(local.started, 0);
});

test('dictationMessage: a dictate.* message without a dictation is handled and ignored', () => {
  const ws = fakeWs();
  assert.equal(dictationMessage(ws, { type: 'dictate.chunk', id: 'a', pcm: 'AAAA' }, { local: fakeLocal() }), true);
  assert.equal(dictationMessage(ws, { type: 'dictate.whatever', id: 'a' }, { local: fakeLocal() }), true);
  assert.deepEqual(ws.sent, []);
});

test('dictationMessage: start without a voice model sends dictate.error NO_MODEL then ends', async () => {
  const ws = fakeWs(), local = fakeLocal({ hasVoice: false });
  assert.equal(dictationMessage(ws, { type: 'dictate.start', id: 'd1' }, { local }), true);
  await tick();
  const err = ws.sent.find(m => m.type === 'dictate.error');
  assert.equal(err.code, 'NO_MODEL');
  assert.equal(err.id, 'd1');
  assert.deepEqual(ws.sent.filter(m => m.type === 'dictate.end').map(m => m.reason), ['cancel']);
  assert.equal(local.started, 1);
  assert.equal(local.ended, 1, 'the dictation counter is released');
  assert.equal(ws.dictation, null);
  assert.deepEqual(local.warmed, []);
});

test('dictationMessage: start with a model sends ready with the language and warms the voice engine', async () => {
  for (const [pref, asked, expected] of [['ui', 'en', 'en'], ['ui', undefined, 'fr'], ['ui', 'EN!', 'fr'], ['auto', 'en', 'auto'], ['de', 'en', 'de']]) {
    const ws = fakeWs(), local = fakeLocal({ lang: pref });
    dictationMessage(ws, { type: 'dictate.start', id: 'd1', lang: asked }, { local, uiLang: () => 'fr' });
    await tick();
    assert.deepEqual(ws.sent.map(m => m.type), ['dictate.ready'], pref);
    assert.equal(ws.sent[0].lang, expected, `${pref}/${asked}`);
    assert.deepEqual(local.warmed, ['voice']);
    ws.dictation.cancel();
  }
});

test('dictationMessage: a second start replaces the first; close cancels; stop ends; bad chunk errors and cancels', async () => {
  const ws = fakeWs(), local = fakeLocal();
  dictationMessage(ws, { type: 'dictate.start', id: 'a' }, { local });
  const first = ws.dictation;
  dictationMessage(ws, { type: 'dictate.start', id: 'b' }, { local });
  await tick();
  assert.equal(first.ended, true);
  assert.notEqual(ws.dictation, first);
  assert.equal(local.started, 2);
  assert.equal(local.ended, 1);
  // a bad chunk
  ws.sent.length = 0;
  dictationMessage(ws, { type: 'dictate.chunk', id: 'b', pcm: 'AAA' }, { local });   // 2 bytes... valid? 'AAA' is 2 bytes: even, so use an odd one next
  dictationMessage(ws, { type: 'dictate.chunk', id: 'b', pcm: 'AAAA' }, { local });   // 3 bytes: odd
  await tick();
  assert.ok(ws.sent.some(m => m.type === 'dictate.error'));
  assert.ok(ws.sent.some(m => m.type === 'dictate.end' && m.reason === 'cancel'));
  assert.equal(local.ended, 2);
  // stop
  dictationMessage(ws, { type: 'dictate.start', id: 'c' }, { local });
  await tick();
  dictationMessage(ws, { type: 'dictate.stop', id: 'c' }, { local });
  await tick();
  assert.ok(ws.sent.some(m => m.type === 'dictate.end' && m.reason === 'stop'));
  // close
  dictationMessage(ws, { type: 'dictate.start', id: 'd' }, { local });
  const d = ws.dictation;
  ws.handlers.close();
  assert.equal(d.ended, true);
});

test('dictationMessage: the id is cut to 40 characters and a closed socket is not written to', async () => {
  const ws = fakeWs(), local = fakeLocal();
  dictationMessage(ws, { type: 'dictate.start', id: 'x'.repeat(100) }, { local });
  await tick();
  assert.equal(ws.sent[0].id.length, 40);
  ws.readyState = 3;
  const n = ws.sent.length;
  ws.dictation.cancel();
  assert.equal(ws.sent.length, n);
});
