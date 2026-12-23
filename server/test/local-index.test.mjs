// Tests of the local models service (local/index.mjs): state, model choice, governor rules, settings, jobs through a fake engine.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocal, loadCatalog, wavOf, cleanTranscript, findBinaries, ROLES } from '../local/index.mjs';

const GB = 1024 ** 3;
const posix = process.platform !== 'win32';

const FAKE = `#!${process.execPath}
const http = require('http');
const a = process.argv.slice(2);
const sock = a[a.indexOf('--host') + 1];
const key = process.env.LLAMA_API_KEY;
http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') { res.end('{"status":"ok"}'); return; }
  if (key && req.headers.authorization !== 'Bearer ' + key) { res.statusCode = 401; res.end('{}'); return; }
  let b = ''; req.on('data', c => b += c); req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    let j = {}; try { j = JSON.parse(b); } catch {}
    if (req.url === '/v1/chat/completions') res.end(JSON.stringify({ choices: [{ message: { content: '<think>hmm</think>\\n  Bonjour le monde, voici un brouillon.' } }], usage: { prompt_tokens: 3, completion_tokens: 4 } }));
    else if (req.url === '/v1/embeddings') res.end(JSON.stringify({ data: j.input.map((t, i) => ({ index: i, embedding: [t.length, 1, 0] })).reverse() }));
    else if (req.url === '/inference') res.end(JSON.stringify({ text: ' Bonjour [BLANK_AUDIO] ' }));
    else { res.statusCode = 404; res.end('{}'); }
  });
}).listen(sock);
process.on('SIGTERM', () => process.exit(0));
`;

const full = loadCatalog();
const subset = ids => ({ ...full, models: full.models.filter(m => ids.includes(m.id)) });
const IDS = ['qwen3.5-0.8b', 'qwen3.5-4b', 'qwen3-embedding-0.6b', 'whisper-small', 'whisper-large-v3-turbo'];
const mac = { platform: 'darwin', arch: 'arm64', cpu: 'Apple M4 Pro', cores: 12, perfCores: 8, total: 36 * GB, available: 30 * GB, battery: null, disk: 500 * GB, gpu: { kind: 'metal', name: 'Apple GPU', memory: 24 * GB, unified: true }, backend: 'metal' };

function setup(o = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-lidx-'));
  const bin = path.join(dir, 'fake'); fs.writeFileSync(bin, FAKE); fs.chmodSync(bin, 0o755);
  const sent = [];
  const env = { avail: 30 * GB, battery: null };
  const local = createLocal({
    dataDir: path.join(dir, 'data'), broadcast: m => sent.push(m), bins: o.bins || { llm: bin, stt: bin }, catalog: subset(IDS),
    profileFn: async () => mac, availableFn: async () => env.avail, batteryFn: async () => env.battery, log: { log() {} },
  });
  const install = id => { const e = local.catalog.models.find(m => m.id === id); local.store.add(e); return e; };
  return { dir, bin, local, sent, env, install, clean: async () => { await local.stopAll(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('state() has the shape the screen needs', async () => {
  const s = setup();
  try {
    s.install('qwen3.5-4b');
    const st = await s.local.state();
    for (const k of ['engines', 'machine', 'used', 'catalog', 'installed', 'recommended', 'roles', 'choice', 'downloads', 'running', 'settings', 'fits']) assert.ok(k in st, k);
    assert.deepEqual(st.engines, { llm: true, stt: true });
    assert.equal(st.catalog.length, IDS.length);
    assert.ok(st.catalog.every(m => typeof m.size === 'number' && m.fit && 'installed' in m && 'recommended' in m));
    assert.equal(st.catalog.find(m => m.id === 'qwen3.5-4b').installed, true);
    assert.equal(st.installed.length, 1);
    assert.equal(st.installed[0].source, 'catalog');
    assert.match(st.machine.line, /Apple M4 Pro · 36 Go · Metal/);
    assert.deepEqual(Object.keys(st.roles).sort(), [...ROLES].sort());
    assert.equal(st.roles.chat, 'qwen3.5-4b');
    assert.equal(st.recommended.voice, 'whisper-large-v3-turbo');
    assert.deepEqual(st.settings.jobs.drafts, true);
    assert.deepEqual(st.running, []);
  } finally { await s.clean(); }
});

test('state() says an engine is missing when its program is', async () => {
  const s = setup({ bins: { llm: null, stt: null } });
  try {
    assert.deepEqual((await s.local.state()).engines, { llm: false, stt: false });
    assert.equal(await s.local.has('chat'), false);
  } finally { await s.clean(); }
});

test('modelFor: nothing installed, then fallbacks between roles, then the user choice', async () => {
  const s = setup();
  try {
    for (const r of ROLES) assert.equal(await s.local.modelFor(r), null, r);
    s.install('qwen3.5-0.8b');
    assert.equal((await s.local.modelFor('small')).id, 'qwen3.5-0.8b');
    assert.equal((await s.local.modelFor('chat')).id, 'qwen3.5-0.8b', 'chat falls back to the small model');
    assert.equal(await s.local.modelFor('embed'), null);
    s.install('qwen3.5-4b');
    assert.equal((await s.local.modelFor('chat')).id, 'qwen3.5-4b', 'the recommended chat model wins');
    assert.equal((await s.local.modelFor('small')).id, 'qwen3.5-0.8b', 'the lightest for small');
    s.install('whisper-small');
    assert.equal((await s.local.modelFor('voice')).id, 'whisper-small', 'an installed voice model, even when not the recommended one');
    s.local.setRoles({ chat: 'qwen3.5-0.8b' });
    assert.equal((await s.local.modelFor('chat')).id, 'qwen3.5-0.8b', 'the choice of the user');
    s.local.setRoles({ chat: null });
    assert.equal((await s.local.modelFor('chat')).id, 'qwen3.5-4b');
  } finally { await s.clean(); }
});

test('backgroundAllowed: false on a low battery, with little memory, while dictating', async () => {
  const s = setup();
  try {
    assert.equal(await s.local.backgroundAllowed(), true);
    s.env.battery = { onBattery: true, percent: 15 };
    assert.equal(await s.local.backgroundAllowed(), false);
    s.env.battery = { onBattery: true, percent: 80 };
    assert.equal(await s.local.backgroundAllowed(), true);
    s.env.battery = { onBattery: false, percent: 5 };
    assert.equal(await s.local.backgroundAllowed(), true, 'plugged in');
    s.env.battery = null;
    s.env.avail = 2 * GB;
    assert.equal(await s.local.backgroundAllowed(), false);
    s.env.avail = 30 * GB;
    s.local.dictationStart();
    assert.equal(await s.local.backgroundAllowed(), false);
    s.local.dictationEnd(); s.local.dictationEnd();   // never below zero
    assert.equal(await s.local.backgroundAllowed(), true);
    s.local.dictationStart();
    assert.equal(await s.local.backgroundAllowed(), false, 'one start after two extra ends still counts');
  } finally { await s.clean(); }
});

test('hasSync and jobOn follow what is installed and the jobs settings', async () => {
  const s = setup();
  try {
    for (const k of ['text', 'embed', 'voice']) assert.equal(s.local.hasSync(k), false, k);
    assert.equal(s.local.jobOn('drafts'), false);
    s.install('qwen3.5-4b');
    assert.equal(s.local.hasSync('text'), true);
    assert.equal(s.local.hasSync('embed'), false);
    assert.equal(s.local.hasSync('voice'), false);
    assert.equal(s.local.jobOn('drafts'), true);
    assert.equal(s.local.jobOn('search', 'embed'), false);
    s.install('qwen3-embedding-0.6b'); s.install('whisper-small');
    assert.equal(s.local.hasSync('embed'), true);
    assert.equal(s.local.hasSync('voice'), true);
    assert.equal(s.local.jobOn('search', 'embed'), true);
    s.local.saveSettings({ jobs: { search: false } });
    assert.equal(s.local.jobOn('search', 'embed'), false);
    assert.equal(s.local.jobOn('drafts'), true);
  } finally { await s.clean(); }
});

test('hasSync is false without the program of the engine', async () => {
  const s = setup({ bins: { llm: null, stt: '/x' } });
  try { s.install('qwen3.5-4b'); assert.equal(s.local.hasSync('text'), false); assert.equal(s.local.jobOn('drafts'), false); } finally { await s.clean(); }
});

test('saveSettings: https mirror only, jobs only booleans of known names, clamps', async () => {
  const s = setup();
  try {
    for (const m of ['http://mirror.example.org', 'ftp://x', 'javascript:alert(1)', 'https://a.example/b/c', 'https://user@a.example', 'mirror.example.org', 'https://']) {
      assert.throws(() => s.local.saveSettings({ mirror: m }), /https/, m);
    }
    assert.equal(s.local.saveSettings({ mirror: 'https://mirror.example.org:8443/' }).mirror, 'https://mirror.example.org:8443');
    assert.equal(s.local.saveSettings({ mirror: '' }).mirror, '');
    const j = s.local.saveSettings({ jobs: { drafts: 'yes', privacy: false, search: 1, evil: true, __proto__: { x: 1 } } }).jobs;
    assert.equal(j.drafts, true);
    assert.equal(j.privacy, false);
    assert.equal(j.search, true);
    assert.equal('evil' in j, false);
    const st = s.local.saveSettings({ idle: { llm: 99999, stt: -5 }, dictation: { lang: 'xx-bad' } });
    assert.deepEqual(st.idle, { llm: 7200, stt: 0 });
    assert.equal(st.dictation.lang, 'ui');
    assert.equal(s.local.saveSettings({ dictation: { lang: 'fr' } }).dictation.lang, 'fr');
    assert.deepEqual(s.local.saveSettings({ idle: { llm: 'abc' } }).idle, { llm: 300, stt: 120 });
  } finally { await s.clean(); }
});

test('setRoles rejects a model of the wrong kind, an unknown model; null resets', async () => {
  const s = setup();
  try {
    s.install('qwen3.5-4b'); s.install('whisper-small'); s.install('qwen3-embedding-0.6b');
    assert.throws(() => s.local.setRoles({ chat: 'whisper-small' }), /ne convient pas/);
    assert.throws(() => s.local.setRoles({ chat: 'qwen3-embedding-0.6b' }), /ne convient pas/);
    assert.throws(() => s.local.setRoles({ voice: 'qwen3.5-4b' }), /ne convient pas/);
    assert.throws(() => s.local.setRoles({ embed: 'qwen3.5-4b' }), /ne convient pas/);
    assert.throws(() => s.local.setRoles({ chat: 'not-installed' }), /pas install/);
    assert.deepEqual(s.local.setRoles({ chat: 'qwen3.5-4b', voice: 'whisper-small', unknown: 'x' }), { chat: 'qwen3.5-4b', voice: 'whisper-small' });
    assert.equal(s.local.setRoles({ chat: '' }).chat, null);
  } finally { await s.clean(); }
});

test('download refuses a bad or unknown id; hfDownload needs confirm', async () => {
  const s = setup();
  try {
    assert.throws(() => s.local.download('../x'), /invalide/);
    assert.throws(() => s.local.download('not-in-catalog'), /inconnu/);
    await assert.rejects(s.local.hfDownload('a/b', 'Q4_K_M'), /Confirmation/);
    await assert.rejects(s.local.hfDownload('a/b', 'Q4_K_M', { confirm: false }), /Confirmation/);
    await assert.rejects(s.local.remove('../x'), /invalide/);
  } finally { await s.clean(); }
});

test('draft() is null without a model, with a small model, with the job off; never throws', { skip: !posix }, async () => {
  const s = setup();
  try {
    assert.equal(await s.local.draft({ prompt: 'write' }), null);
    s.install('qwen3.5-0.8b');
    assert.equal(await s.local.draft({ prompt: 'write' }), null, 'a model under 3B parameters');
    assert.equal(s.local.engines.chat.running || s.local.engines.small.running, false, 'no engine was started for that');
    s.install('qwen3.5-4b');
    s.local.saveSettings({ jobs: { drafts: false } });
    assert.equal(await s.local.draft({ prompt: 'write' }), null, 'job off');
    s.local.saveSettings({ jobs: { drafts: true } });
    const r = await s.local.draft({ prompt: 'write' });
    assert.ok(r, 'a draft from the 4B model');
    assert.equal(r.text, 'Bonjour le monde, voici un brouillon.', '<think> removed');
    assert.equal(r.tokens, 7);
    assert.equal(r.model, 'qwen3.5-4b');
  } finally { await s.clean(); }
});

test('draft() is null (not a throw) when the engine cannot start', { skip: !posix }, async () => {
  const s = setup({ bins: { llm: '/nonexistent/engine', stt: null } });
  try { s.install('qwen3.5-4b'); assert.equal(await s.local.draft({ prompt: 'x' }), null); } finally { await s.clean(); }
});

test('ask, embed and transcribe through a fake engine; background engines show in state(); remove stops them', { skip: !posix }, async () => {
  const s = setup();
  try {
    s.install('qwen3.5-4b'); s.install('qwen3-embedding-0.6b'); s.install('whisper-small');
    await assert.rejects(s.local.ask({ prompt: 'x', role: 'embed' }), /Rôle inconnu/);
    const a = await s.local.ask({ prompt: 'hello', system: 'sys' });
    assert.match(a.text, /^Bonjour/);
    const e = await s.local.embed(['a', 'abcd']);
    assert.deepEqual(e.vectors.map(v => v[0]), [1, 4], 'vectors come back in input order');
    assert.equal(e.dims, 3);
    const t = await s.local.transcribe(new Int16Array(1600));
    assert.equal(t.text, 'Bonjour', 'markers removed');
    const st = await s.local.state();
    assert.deepEqual(st.running.map(r => r.name).sort(), ['chat', 'embed', 'voice']);
    await s.local.remove('qwen3.5-4b');
    assert.equal(s.local.engines.chat.running, false);
    assert.equal(s.local.store.get('qwen3.5-4b'), null);
    assert.ok(s.sent.some(m => m.type === 'local' && m.removed === 'qwen3.5-4b'));
    assert.ok(s.sent.some(m => m.engine));
  } finally { await s.clean(); }
});

test('not enough free memory: MEMORY error and no engine started', { skip: !posix }, async () => {
  const s = setup();
  try {
    s.install('qwen3.5-4b');
    s.env.avail = 1 * GB;
    await assert.rejects(s.local.ask({ prompt: 'x' }), e => e.code === 'MEMORY');
    assert.equal(s.local.engines.chat.running, false);
    const empty = setup();
    try { await assert.rejects(empty.local.ask({ prompt: 'x' }), e => e.code === 'NO_MODEL'); } finally { await empty.clean(); }
  } finally { await s.clean(); }
});

test('wavOf: 44-byte header, 16 kHz mono 16 bits', () => {
  const pcm = Int16Array.from([1, -2, 3, 4]);
  const w = wavOf(pcm);
  assert.equal(w.length, 44 + 8);
  assert.equal(w.toString('ascii', 0, 4), 'RIFF');
  assert.equal(w.readUInt32LE(4), 36 + 8);
  assert.equal(w.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(w.readUInt32LE(16), 16);
  assert.equal(w.readUInt16LE(20), 1, 'PCM');
  assert.equal(w.readUInt16LE(22), 1, 'mono');
  assert.equal(w.readUInt32LE(24), 16000);
  assert.equal(w.readUInt32LE(28), 32000);
  assert.equal(w.readUInt16LE(32), 2);
  assert.equal(w.readUInt16LE(34), 16);
  assert.equal(w.toString('ascii', 36, 40), 'data');
  assert.equal(w.readUInt32LE(40), 8);
  assert.equal(w.readInt16LE(46), -2);
  assert.equal(wavOf(Buffer.alloc(10)).length, 54, 'a Buffer works too');
  // a subarray view of a bigger buffer keeps only its own bytes
  const big = new Int16Array(10); big[3] = 7;
  assert.equal(wavOf(big.subarray(3, 5)).readInt16LE(44), 7);
});

test('cleanTranscript removes whisper markers and tidies spaces', () => {
  assert.equal(cleanTranscript(' [BLANK_AUDIO] '), '');
  assert.equal(cleanTranscript('Bonjour (music) tout   le monde [Musique]'), 'Bonjour tout le monde');
  assert.equal(cleanTranscript('(Applause) merci (rires)'), 'merci');
  assert.equal(cleanTranscript('[ ] [x]'), '', 'short bracketed markers go, even checkbox-like ones');
  assert.equal(cleanTranscript('a\n\nb'), 'a b');
  assert.equal(cleanTranscript('Il a dit (peut-être) oui'), 'Il a dit (peut-être) oui', 'other parentheses stay');
});

test('findBinaries reads the environment variables only when the file exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-lbin-'));
  try {
    const f = path.join(dir, 'llm'); fs.writeFileSync(f, '');
    const r = findBinaries({ MARCEL_DECK_LLM: f, MARCEL_DECK_STT: path.join(dir, 'absent') }, 'no-such-triple');
    assert.equal(r.llm, f);
    assert.equal(r.stt, null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
