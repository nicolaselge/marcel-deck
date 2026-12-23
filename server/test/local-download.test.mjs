// Tests of the model downloader (local/download.mjs) with an injected fetch: no network, no big file.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../local/store.mjs';
import { createDownloader } from '../local/download.mjs';

const GB = 1024 ** 3;
const DATA = Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 7 + 3) % 251));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const entry = (over = {}) => ({ id: 'tiny', name: 'Tiny', repo: 'o/r', engine: 'llm', role: 'small', files: [{ path: 'tiny.gguf', size: DATA.length, sha256: sha(DATA) }], ...over });

const until = async (pred, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await pred()) return; await new Promise(r => setTimeout(r, 5)); } throw new Error('timeout waiting'); };
/** A response whose body comes in pieces; `hang` leaves the stream open after the pieces until the request is aborted. */
const reply = (buf, { status = 200, hang = false, signal, chunk = 700, headers = {} } = {}) => {
  let i = 0;
  const body = new ReadableStream({
    start(c) { signal?.addEventListener('abort', () => { try { c.error(signal.reason ?? new Error('aborted')); } catch { /* closed */ } }, { once: true }); },
    pull(c) { if (i < buf.length) { c.enqueue(new Uint8Array(buf.subarray(i, i + chunk))); i += chunk; } else if (!hang) c.close(); else return new Promise(() => {}); },
  });
  return new Response(body, { status, headers });
};

function setup(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-ldl-'));
  const store = createStore(dir);
  const events = [];
  const calls = [];
  const fetchFn = over.fetchFn ? (u, o) => { calls.push({ url: u, range: o.headers?.Range }); return over.fetchFn(u, o, calls.length); } : async (u, o) => { calls.push({ url: u, range: o.headers?.Range }); return reply(DATA, { signal: o.signal }); };
  const dl = createDownloader(store, { onChange: v => events.push(v), fetchFn, freeDiskFn: over.freeDiskFn || (() => 100 * GB) });
  const states = () => events.map(e => e.state);
  const last = () => events[events.length - 1];
  return { dir, store, dl, events, calls, states, last, done: () => until(() => ['done', 'error', 'cancelled', 'paused'].includes(last()?.state)), clean: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('full download: written in chunks, SHA-256 checked, installed', async () => {
  const s = setup();
  try {
    s.dl.start(entry());
    await s.done();
    assert.equal(s.last().state, 'done');
    assert.equal(s.last().done, DATA.length);
    const f = path.join(s.store.dirOf('tiny'), 'tiny.gguf');
    assert.ok(fs.readFileSync(f).equals(DATA));
    assert.equal(fs.existsSync(f + '.part'), false);
    assert.ok(s.store.get('tiny'));
    assert.equal(s.calls[0].url, 'https://huggingface.co/o/r/resolve/main/tiny.gguf');
    assert.equal(s.calls[0].range, undefined);
    assert.deepEqual(s.dl.list(), [], 'a finished job leaves the list');
    assert.throws(() => s.dl.start(entry()), /déjà installé/);
  } finally { s.clean(); }
});

test('resume: a .part is continued with a Range request (206), appended and still verified', async () => {
  const s = setup({ fetchFn: async (u, o) => {
    const m = /bytes=(\d+)-/.exec(o.headers.Range || '');
    assert.ok(m, 'a Range header');
    return reply(DATA.subarray(Number(m[1])), { status: 206, signal: o.signal });
  } });
  try {
    fs.mkdirSync(s.store.dirOf('tiny'), { recursive: true });
    fs.writeFileSync(path.join(s.store.dirOf('tiny'), 'tiny.gguf.part'), DATA.subarray(0, 1234));
    s.dl.start(entry());
    await s.done();
    assert.equal(s.last().state, 'done', s.last().error);
    assert.equal(s.calls[0].range, 'bytes=1234-');
    assert.ok(fs.readFileSync(path.join(s.store.dirOf('tiny'), 'tiny.gguf')).equals(DATA));
  } finally { s.clean(); }
});

test('resume with a corrupt .part: the final hash fails, no model is installed', async () => {
  const s = setup({ fetchFn: async (u, o) => reply(DATA.subarray(1000), { status: 206, signal: o.signal }) });
  try {
    fs.mkdirSync(s.store.dirOf('tiny'), { recursive: true });
    fs.writeFileSync(path.join(s.store.dirOf('tiny'), 'tiny.gguf.part'), Buffer.alloc(1000, 9));
    s.dl.start(entry());
    await s.done();
    assert.equal(s.last().state, 'error');
    assert.equal(s.store.get('tiny'), null);
  } finally { s.clean(); }
});

test('a server that answers 200 to a Range request restarts the file cleanly', async () => {
  const s = setup({ fetchFn: async (u, o) => reply(DATA, { status: 200, signal: o.signal }) });
  try {
    fs.mkdirSync(s.store.dirOf('tiny'), { recursive: true });
    fs.writeFileSync(path.join(s.store.dirOf('tiny'), 'tiny.gguf.part'), DATA.subarray(0, 1000));
    s.dl.start(entry());
    await s.done();
    assert.equal(s.last().state, 'done', s.last().error);
    assert.equal(s.calls[0].range, 'bytes=1000-');
    assert.ok(fs.readFileSync(path.join(s.store.dirOf('tiny'), 'tiny.gguf')).equals(DATA), 'no duplicated bytes');
  } finally { s.clean(); }
});

test('SHA-256 mismatch: error, the .part is removed, nothing is installed', async () => {
  const bad = Buffer.from(DATA); bad[10] ^= 1;
  const s = setup({ fetchFn: async (u, o) => reply(bad, { signal: o.signal }) });
  try {
    s.dl.start(entry());
    await s.done();
    assert.equal(s.last().state, 'error');
    assert.match(s.last().error, /empreinte/);
    assert.equal(s.store.get('tiny'), null);
    const d = s.store.dirOf('tiny');
    assert.deepEqual(fs.readdirSync(d), [], 'neither the file nor its .part');
  } finally { s.clean(); }
});

test('a file bigger than announced is refused', async () => {
  const s = setup({ fetchFn: async (u, o) => reply(Buffer.concat([DATA, Buffer.alloc(500)]), { signal: o.signal }) });
  try {
    s.dl.start(entry());
    await s.done();
    assert.equal(s.last().state, 'error');
    assert.equal(s.store.get('tiny'), null);
  } finally { s.clean(); }
});

test('disk too small: start throws a DISK error before any fetch', () => {
  const s = setup({ freeDiskFn: () => 1 * GB });
  try {
    assert.throws(() => s.dl.start(entry()), e => e.code === 'DISK' && /place/.test(e.message));
    assert.equal(s.calls.length, 0);
    assert.deepEqual(s.dl.list(), []);
  } finally { s.clean(); }
});

test('refuses a path outside the repository rules or a missing SHA-256, without fetching', async () => {
  for (const f of [{ path: '../x.gguf', size: 3000, sha256: 'a'.repeat(64) }, { path: 'x.gguf', size: 3000 }, { path: 'x.gguf', size: 3000, sha256: 'xyz' }]) {
    const s = setup();
    try {
      s.dl.start(entry({ files: [f] }));
      await s.done();
      assert.equal(s.last().state, 'error', JSON.stringify(f));
      assert.equal(s.calls.length, 0);
      assert.equal(s.store.get('tiny'), null);
    } finally { s.clean(); }
  }
});

test('cancel while running removes the model folder and the .part', async () => {
  const s = setup({ fetchFn: async (u, o) => reply(DATA, { hang: true, signal: o.signal }) });
  try {
    s.dl.start(entry());
    const part = path.join(s.store.dirOf('tiny'), 'tiny.gguf.part');
    await until(() => fs.existsSync(part) && fs.statSync(part).size > 0);
    await s.dl.cancel('tiny');
    await until(() => s.last().state === 'cancelled');
    assert.equal(fs.existsSync(s.store.dirOf('tiny')), false);
    assert.equal(s.store.get('tiny'), null);
    assert.deepEqual(s.dl.list(), []);
  } finally { s.clean(); }
});

test('cancel of an unknown job cleans its folder', async () => {
  const s = setup();
  try {
    fs.mkdirSync(s.store.dirOf('ghost'), { recursive: true });
    assert.equal(await s.dl.cancel('ghost'), null);
    assert.equal(fs.existsSync(s.store.dirOf('ghost')), false);
  } finally { s.clean(); }
});

test('pause keeps the .part, resume continues with a Range request', async () => {
  let n = 0;
  const s = setup({ fetchFn: async (u, o) => {
    if (n++ === 0) return reply(DATA.subarray(0, 1400), { hang: true, signal: o.signal });
    const have = Number(/bytes=(\d+)-/.exec(o.headers.Range)[1]);
    return reply(DATA.subarray(have), { status: 206, signal: o.signal });
  } });
  try {
    s.dl.start(entry());
    const part = path.join(s.store.dirOf('tiny'), 'tiny.gguf.part');
    await until(() => fs.existsSync(part) && fs.statSync(part).size >= 1400);
    s.dl.pause('tiny');
    await until(() => s.last().state === 'paused');
    assert.equal(fs.statSync(part).size, 1400);
    assert.equal(s.store.get('tiny'), null);
    s.dl.resume('tiny');
    await until(() => s.last().state === 'done');
    assert.equal(s.calls[1].range, 'bytes=1400-');
    assert.ok(fs.readFileSync(path.join(s.store.dirOf('tiny'), 'tiny.gguf')).equals(DATA));
  } finally { s.clean(); }
});

test('HTTP 429 then success: retried (the backoff wait is shortened in the test)', async () => {
  // The module does not take its delays as options: its backoff (4 s) goes through the global setTimeout, shortened here.
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...a) => real(fn, ms >= 1000 && ms <= 30000 ? 1 : ms, ...a);
  let n = 0;
  const s = setup({ fetchFn: async (u, o) => (n++ === 0 ? new Response('slow down', { status: 429 }) : reply(DATA, { signal: o.signal })) });
  try {
    s.dl.start(entry());
    await s.done();
    assert.equal(s.last().state, 'done', s.last().error);
    assert.equal(s.calls.length, 2);
  } finally { globalThis.setTimeout = real; s.clean(); }
});

test('401/403 is a clear error and not retried', async () => {
  const s = setup({ fetchFn: async () => new Response('no', { status: 403 }) });
  try {
    s.dl.start(entry());
    await s.done();
    assert.equal(s.last().state, 'error');
    assert.match(s.last().error, /compte/);
    assert.equal(s.calls.length, 1);
  } finally { s.clean(); }
});

test('several files: all downloaded, progress counts the files already done', async () => {
  const A = DATA.subarray(0, 1000), B = DATA.subarray(1000);
  const files = [{ path: 'a-00001-of-00002.gguf', size: A.length, sha256: sha(A) }, { path: 'a-00002-of-00002.gguf', size: B.length, sha256: sha(B) }];
  const s = setup({ fetchFn: async (u, o) => reply(u.includes('00001') ? A : B, { signal: o.signal }) });
  try {
    s.dl.start(entry({ files }));
    await s.done();
    assert.equal(s.last().state, 'done');
    assert.equal(s.last().files, 2);
    assert.equal(s.calls.length, 2);
    assert.equal(fs.readdirSync(s.store.dirOf('tiny')).length, 2);
  } finally { s.clean(); }
});
