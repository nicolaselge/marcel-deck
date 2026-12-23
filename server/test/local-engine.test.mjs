// Tests of the engine supervisor (local/engine.mjs) with a fake engine program: a small Node script that serves HTTP
// on the Unix socket it is given (--host <path>) and checks the Bearer key it gets in LLAMA_API_KEY.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createEngine, cleanEnv } from '../local/engine.mjs';

const posix = process.platform !== 'win32';
const opts = { skip: !posix && 'Unix sockets and signals' };

const SCRIPT = `#!${process.execPath}
const http = require('http'), fs = require('fs');
const a = process.argv.slice(2);
const val = f => a[a.indexOf(f) + 1];
const sock = val('--host'), out = val('--out');
if (a.includes('--die')) process.exit(3);
if (out) fs.writeFileSync(out, JSON.stringify({ argv: a, env: process.env, pid: process.pid }));
const key = process.env.LLAMA_API_KEY;
http.createServer((req, res) => {
  if (req.url === '/health') { res.end('{"status":"ok"}'); return; }
  if (!key || req.headers.authorization !== 'Bearer ' + key) { res.statusCode = 401; res.end('{"error":"auth"}'); return; }
  let b = ''; req.on('data', c => b += c); req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, url: req.url, body: b })); });
}).listen(sock);
process.on('SIGTERM', () => process.exit(0));
`;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-leng-'));
  const bin = path.join(dir, 'fake-llm');
  fs.writeFileSync(bin, SCRIPT); fs.chmodSync(bin, 0o755);
  const runDir = path.join(dir, 'run');
  const out = path.join(dir, 'seen.json');
  const states = [];
  const make = (o = {}) => createEngine({ name: 'chat', kind: 'llm', bin, runDir, onState: s => states.push(s), ...o });
  return { dir, bin, runDir, out, make, states, seen: () => JSON.parse(fs.readFileSync(out, 'utf8')), clean: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (pred, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await pred()) return; await new Promise(r => setTimeout(r, 10)); } throw new Error('timeout waiting'); };
const MODEL = { id: 'm' };

test('cleanEnv keeps a few system variables and nothing else', () => {
  const e = cleanEnv({ PATH: '/bin', HOME: '/h', LLAMA_ARG_FOO: '1', SECRET_X: 's', GGML_X: '1', WHISPER_Y: '1', ANTHROPIC_API_KEY: 'k' }, { LLAMA_API_KEY: 'abc' });
  assert.deepEqual(e, { PATH: '/bin', HOME: '/h', LLAMA_API_KEY: 'abc' });
});

test('the child gets a clean environment and a key; the engine sends the key; a request without it is refused', opts, async () => {
  const s = setup(), eng = s.make();
  process.env.LLAMA_ARG_FOO = 'leak'; process.env.SECRET_X = 'leak'; process.env.GGML_BAR = 'leak';
  try {
    await eng.start(MODEL, ['--out', s.out]);
    const seen = s.seen();
    for (const k of ['LLAMA_ARG_FOO', 'SECRET_X', 'GGML_BAR']) assert.equal(seen.env[k], undefined, `${k} must not reach the engine`);
    assert.match(seen.env.LLAMA_API_KEY, /^[a-f0-9]{64}$/);
    assert.ok(!seen.argv.join(' ').includes(seen.env.LLAMA_API_KEY), 'the key is not on the command line');
    const sock = seen.argv[seen.argv.indexOf('--host') + 1];
    // through the engine: the key is sent
    const r = await eng.use(req => req('POST', '/v1/x', { a: 1 }));
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.body, JSON.stringify({ a: 1 }));
    // straight to the socket without the key: refused
    const raw = await new Promise((resolve, reject) => http.get({ socketPath: sock, path: '/v1/x' }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject));
    assert.equal(raw, 401);
    // the socket is private
    assert.equal(fs.statSync(path.dirname(sock)).mode & 0o077, 0, 'folder of the socket is private');
  } finally { await eng.stop(); delete process.env.LLAMA_ARG_FOO; delete process.env.SECRET_X; delete process.env.GGML_BAR; s.clean(); }
});

test('stop() kills the child, removes the pid file and the socket', opts, async () => {
  const s = setup(), eng = s.make();
  try {
    await eng.start(MODEL, ['--out', s.out]);
    const pid = eng.state().pid;
    assert.ok(alive(pid));
    const pidFile = path.join(s.runDir, 'chat.pid');
    assert.equal(JSON.parse(fs.readFileSync(pidFile, 'utf8')).pid, pid);
    const sock = s.seen().argv[s.seen().argv.indexOf('--host') + 1];
    await eng.stop();
    await until(() => !alive(pid));
    assert.equal(fs.existsSync(pidFile), false);
    assert.equal(fs.existsSync(sock), false);
    assert.equal(eng.running, false);
    assert.equal(eng.state().ready, false);
    await assert.rejects(eng.use(async () => 1), /arrêté/);
  } finally { await eng.stop(); s.clean(); }
});

test('starting the same model again reuses the process; another model restarts it', opts, async () => {
  const s = setup(), eng = s.make();
  try {
    await eng.start(MODEL, ['--out', s.out]);
    const pid = eng.state().pid;
    await eng.start(MODEL, ['--out', s.out]);
    assert.equal(eng.state().pid, pid);
    await eng.start({ id: 'other' }, ['--out', s.out]);
    assert.notEqual(eng.state().pid, pid);
    await until(() => !alive(pid));
    assert.equal(eng.model.id, 'other');
  } finally { await eng.stop(); s.clean(); }
});

test('queue: parallel jobs run, the waiting ones queue, past maxWaiting the error is BUSY', opts, async () => {
  const s = setup(), eng = s.make();
  try {
    await eng.start(MODEL, ['--out', s.out], { parallel: 1 });
    let release;
    const gate = new Promise(r => { release = r; });
    const order = [];
    const first = eng.use(async () => { order.push('first'); await gate; return 1; }, { maxWaiting: 1 });
    await until(() => eng.state().active === 1);
    const second = eng.use(async () => { order.push('second'); return 2; }, { maxWaiting: 1 });
    await until(() => eng.state().waiting === 1);
    await assert.rejects(eng.use(async () => 3, { maxWaiting: 1 }), e => e.code === 'BUSY');
    assert.equal(eng.busy(), true);
    release();
    assert.deepEqual([await first, await second], [1, 2]);
    assert.deepEqual(order, ['first', 'second']);
    assert.equal(eng.busy(), false);
    assert.equal(eng.state().active, 0);
    assert.equal(eng.state().waiting, 0);
  } finally { await eng.stop(); s.clean(); }
});

test('a failing job frees its slot', opts, async () => {
  const s = setup(), eng = s.make();
  try {
    await eng.start(MODEL, ['--out', s.out]);
    await assert.rejects(eng.use(async () => { throw new Error('boom'); }), /boom/);
    assert.equal(eng.state().active, 0);
    assert.equal(await eng.use(async () => 'ok'), 'ok');
  } finally { await eng.stop(); s.clean(); }
});

test('a missing program is NO_ENGINE; a program that dies at once is START', opts, async () => {
  const s = setup();
  try {
    const none = createEngine({ name: 'x', kind: 'llm', bin: path.join(s.dir, 'absent'), runDir: s.runDir });
    await assert.rejects(none.start(MODEL, []), e => e.code === 'NO_ENGINE');
    const eng = s.make();
    await assert.rejects(eng.start(MODEL, ['--die']), e => e.code === 'START');
    assert.equal(eng.running, false);
    assert.ok(eng.logs().some(l => /exit 3/.test(l)));
    assert.equal(fs.existsSync(path.join(s.runDir, 'chat.pid')), false);
  } finally { s.clean(); }
});

test('an orphan pid file whose process is not the engine is not killed; the file is dropped', opts, async () => {
  const s = setup();
  const victim = spawn('sleep', ['30'], { stdio: 'ignore' });
  const exited = new Promise(r => victim.once('exit', r));
  try {
    fs.mkdirSync(s.runDir, { recursive: true });
    const pidFile = path.join(s.runDir, 'chat.pid');
    fs.writeFileSync(pidFile, JSON.stringify({ pid: victim.pid, bin: s.bin }));   // the pid belongs to `sleep`, not to the engine program
    s.make();
    assert.equal(alive(victim.pid), true, 'a process that is not the engine survives');
    assert.equal(fs.existsSync(pidFile), false);
    // another bin recorded: also left alone
    fs.writeFileSync(pidFile, JSON.stringify({ pid: victim.pid, bin: '/somewhere/else' }));
    s.make();
    assert.equal(alive(victim.pid), true);
    // garbage pid file: ignored
    fs.writeFileSync(pidFile, 'not json');
    s.make();
  } finally { victim.kill('SIGKILL'); await exited; s.clean(); }
});

test('an orphan pid file whose process runs the engine program is stopped', opts, async () => {
  const s = setup();
  const sleepBin = spawnSync('which', ['sleep'], { encoding: 'utf8' }).stdout.trim();
  const orphan = spawn(sleepBin, ['30'], { stdio: 'ignore' });
  const exited = new Promise(r => orphan.once('exit', r));
  try {
    fs.mkdirSync(s.runDir, { recursive: true });
    const pidFile = path.join(s.runDir, 'chat.pid');
    fs.writeFileSync(pidFile, JSON.stringify({ pid: orphan.pid, bin: sleepBin }));
    createEngine({ name: 'chat', kind: 'llm', bin: sleepBin, runDir: s.runDir });
    await Promise.race([exited, new Promise((_, rej) => setTimeout(() => rej(new Error('orphan still alive')), 3000))]);
    assert.equal(fs.existsSync(pidFile), false);
  } finally { orphan.kill('SIGKILL'); s.clean(); }
});
