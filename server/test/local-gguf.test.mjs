// Tests of the GGUF header parser (local/gguf.mjs): a valid header, malformed ones, and a small fuzz.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseHeader, NeedMore, facts, readLocal, readRemote } from '../local/gguf.mjs';

const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = s => { const d = Buffer.from(s); return Buffer.concat([u64(d.length), d]); };
const kvStr = (k, v) => Buffer.concat([str(k), u32(8), str(v)]);
const kvU32 = (k, v) => Buffer.concat([str(k), u32(4), u32(v)]);
const kvArr = (k, inner, items) => Buffer.concat([str(k), u32(9), u32(inner), u64(items.length), ...items]);
const header = (kvs, { version = 3, tensors = 7, count = kvs.length } = {}) => Buffer.concat([Buffer.from('GGUF'), u32(version), u64(tensors), u64(count), ...kvs]);

const valid = () => header([
  kvStr('general.architecture', 'llama'), kvStr('general.name', 'Tiny'),
  kvU32('llama.context_length', 4096), kvU32('llama.block_count', 4), kvU32('llama.embedding_length', 256),
  kvU32('llama.attention.head_count', 8), kvU32('llama.attention.head_count_kv', 2),
  kvArr('tokenizer.ggml.tokens', 8, [str('a'), str('b'), str('c')]),
  kvArr('llama.some.pattern', 4, [u32(1), u32(0), u32(1)]),
]);

test('parseHeader reads strings, uint32, arrays and the header size', () => {
  const buf = valid();
  const h = parseHeader(buf);
  assert.equal(h.version, 3);
  assert.equal(h.tensors, 7);
  assert.equal(h.kv['general.architecture'], 'llama');
  assert.equal(h.kv['llama.context_length'], 4096);
  assert.deepEqual(h.kv['tokenizer.ggml.tokens'], { length: 3 }, 'string arrays keep their length only');
  assert.deepEqual(h.kv['llama.some.pattern'], [1, 0, 1]);
  assert.equal(h.headerBytes, buf.length);
  // trailing tensor data does not matter
  assert.equal(parseHeader(Buffer.concat([buf, Buffer.alloc(100)])).headerBytes, buf.length);
});

test('facts: architecture, layers, cache size per token', () => {
  const f = facts(parseHeader(valid()));
  assert.equal(f.arch, 'llama');
  assert.equal(f.name, 'Tiny');
  assert.equal(f.context, 4096);
  assert.equal(f.layers, 4);
  assert.equal(f.heads, 8);
  assert.equal(f.kvHeads, 2);
  assert.equal(f.keyLen, 32);
  // 4 layers * 2 kv heads * (32 + 32) * 2 bytes
  assert.equal(f.kvPerTokenF16, 4 * 2 * 64 * 2);
  assert.equal(f.kvFixedF16, 0);
  assert.equal(f.experts, 0);
  assert.equal(f.hasTemplate, false);
});

test('parseHeader: truncated at every length is NeedMore (never another error)', () => {
  const buf = valid();
  for (let n = 0; n < buf.length; n++) {
    assert.throws(() => parseHeader(buf.subarray(0, n)), e => e instanceof NeedMore, `length ${n}`);
  }
});

test('parseHeader: bad magic, bad version, too many keys, huge string, huge array, unknown type', () => {
  const bad = valid(); bad.write('GGUX', 0);
  assert.throws(() => parseHeader(bad), /Not a GGUF/);
  assert.throws(() => parseHeader(header([], { version: 9 })), /version/);
  assert.throws(() => parseHeader(header([], { version: 1 })), /version/);
  assert.throws(() => parseHeader(header([], { count: 5000 })), /too many keys/);
  assert.throws(() => parseHeader(header([Buffer.concat([u64(2 ** 30)])], { count: 1 })), /string too long/);
  assert.throws(() => parseHeader(header([Buffer.concat([str('k'), u32(9), u32(4), u64(2 ** 40)])], { count: 1 })), /array too long|too large/);
  assert.throws(() => parseHeader(header([Buffer.concat([str('k'), u32(99), u32(0)])], { count: 1 })), /unknown type/);
  assert.throws(() => parseHeader(header([Buffer.concat([u64(2n ** 63n)])], { count: 1 })), /too large|too long/);
});

test('parseHeader: a huge claimed array of a valid size fails fast instead of looping on missing data', () => {
  const t0 = Date.now();
  const buf = header([Buffer.concat([str('k'), u32(9), u32(4), u64(1 << 22)])], { count: 1 });
  assert.throws(() => parseHeader(buf), e => e instanceof NeedMore);
  assert.ok(Date.now() - t0 < 1000);
});

test('parseHeader: fuzz, random mutations only ever throw Error, quickly', () => {
  const base = valid();
  let seed = 12345;
  const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const t0 = Date.now();
  for (let i = 0; i < 600; i++) {
    const b = Buffer.from(base);
    const edits = 1 + rnd(4);
    for (let e = 0; e < edits; e++) b[rnd(b.length)] = rnd(256);
    const cut = rnd(3) === 0 ? b.subarray(0, rnd(b.length)) : b;
    try { parseHeader(cut); } catch (e) { assert.ok(e instanceof Error, 'an Error'); assert.ok(!(e instanceof RangeError) || /too large|out of range/i.test(e.message), `unexpected RangeError: ${e.message}`); }
  }
  assert.ok(Date.now() - t0 < 5000, 'fuzz stays fast');
});

test('readLocal reads a file; a short file that is not GGUF throws', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-gguf-'));
  try {
    const f = path.join(d, 'a.gguf');
    fs.writeFileSync(f, valid());
    assert.equal(readLocal(f).kv['general.name'], 'Tiny');
    const g = path.join(d, 'b.gguf');
    fs.writeFileSync(g, 'not a model at all, really');
    assert.throws(() => readLocal(g), /Not a GGUF/);
    const h = path.join(d, 'c.gguf');
    fs.writeFileSync(h, valid().subarray(0, 30));
    assert.throws(() => readLocal(h), e => e instanceof NeedMore);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('readRemote asks a range and parses what it gets', async () => {
  const calls = [];
  const h = await readRemote('https://x/y.gguf', async (url, s, e) => { calls.push([url, s, e]); return valid(); });
  assert.equal(h.kv['general.architecture'], 'llama');
  assert.deepEqual(calls[0], ['https://x/y.gguf', 0, (4 << 20) - 1]);
});
