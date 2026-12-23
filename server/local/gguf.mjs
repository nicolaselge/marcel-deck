// Reads the metadata of a GGUF file: architecture, context, layers, heads, experts, quantization.
// Only the header is read (a few MB at most): from a local file, or from a byte range of a remote one.
// The parser is strict: a value out of bounds stops it with an error, never a huge allocation.

import fs from 'node:fs';

const MAGIC = 0x46554747;   // "GGUF", little endian
const MAX_STRING = 1 << 20; // 1 MB: a longer key or value is not a real header
const MAX_ARRAY = 1 << 22;  // tokenizer vocabularies hold a few hundred thousand entries
const MAX_KV = 4096;

export class NeedMore extends Error {}

/** Parses a header from a buffer. Throws NeedMore when the buffer ends too early (read more and try again). */
export function parseHeader(buf) {
  let o = 0;
  const need = n => { if (o + n > buf.length) throw new NeedMore(`need ${o + n} bytes`); };
  const u32 = () => { need(4); const v = buf.readUInt32LE(o); o += 4; return v; };
  const u64 = () => { need(8); const v = buf.readBigUInt64LE(o); o += 8; if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('GGUF: value too large'); return Number(v); };
  const str = () => { const n = u64(); if (n > MAX_STRING) throw new Error('GGUF: string too long'); need(n); const s = buf.toString('utf8', o, o + n); o += n; return s; };
  const scalar = t => {
    switch (t) {
      case 0: need(1); return buf.readUInt8(o++);
      case 1: need(1); return buf.readInt8(o++);
      case 2: need(2); o += 2; return buf.readUInt16LE(o - 2);
      case 3: need(2); o += 2; return buf.readInt16LE(o - 2);
      case 4: return u32();
      case 5: need(4); o += 4; return buf.readInt32LE(o - 4);
      case 6: need(4); o += 4; return buf.readFloatLE(o - 4);
      case 7: need(1); return buf.readUInt8(o++) !== 0;
      case 8: return str();
      case 10: return u64();
      case 11: need(8); o += 8; return Number(buf.readBigInt64LE(o - 8));
      case 12: need(8); o += 8; return buf.readDoubleLE(o - 8);
      default: throw new Error(`GGUF: unknown type ${t}`);
    }
  };
  if (u32() !== MAGIC) throw new Error('Not a GGUF file');
  const version = u32();
  if (version < 2 || version > 3) throw new Error(`GGUF version ${version} not supported`);
  const tensors = u64(), count = u64();
  if (count > MAX_KV) throw new Error('GGUF: too many keys');
  const kv = {};
  for (let i = 0; i < count; i++) {
    const key = str(), type = u32();
    if (type === 9) {
      const inner = u32(), n = u64();
      if (n > MAX_ARRAY) throw new Error('GGUF: array too long');
      // Big arrays (the vocabulary) are skipped: only their length is kept. Small numeric arrays are kept (layer patterns).
      if (n <= 512 && inner !== 8) { const a = []; for (let j = 0; j < n; j++) a.push(scalar(inner)); kv[key] = a; }
      else { for (let j = 0; j < n; j++) scalar(inner); kv[key] = { length: n }; }
    } else kv[key] = scalar(type);
  }
  return { version, tensors, kv, headerBytes: o };
}

/** Reads the header of a local file, growing the read until the header fits (64 MB at most). */
export function readLocal(file) {
  const fd = fs.openSync(file, 'r');
  try {
    for (let size = 4 << 20; size <= 64 << 20; size *= 2) {
      const buf = Buffer.alloc(size);
      const n = fs.readSync(fd, buf, 0, size, 0);
      try { return parseHeader(buf.subarray(0, n)); } catch (e) { if (!(e instanceof NeedMore) || n < size) throw e; }
    }
    throw new Error('GGUF: header larger than 64 MB');
  } finally { fs.closeSync(fd); }
}

/** Reads the header of a remote file with HTTP ranges. `get(url, start, end)` returns a Buffer. */
export async function readRemote(url, get) {
  for (let size = 4 << 20; size <= 64 << 20; size *= 2) {
    const buf = await get(url, 0, size - 1);
    try { return parseHeader(buf); } catch (e) { if (!(e instanceof NeedMore) || buf.length < size) throw e; }
  }
  throw new Error('GGUF: header larger than 64 MB');
}

/** The facts the planner and the screen need, from the raw keys. */
export function facts(h) {
  const kv = h.kv, arch = kv['general.architecture'];
  const k = name => kv[`${arch}.${name}`];
  const layers = k('block_count') || 0;
  const heads = k('attention.head_count') || 0;
  const kvList = k('attention.head_count_kv');
  const kvAt = i => (Array.isArray(kvList) ? kvList[i % kvList.length] : kvList) || heads;
  const kvHeads = Array.isArray(kvList) ? Math.max(...kvList) : (kvList || heads);
  const emb = k('embedding_length') || 0;
  const keyLen = k('attention.key_length') || (heads ? emb / heads : 0);
  const valLen = k('attention.value_length') || keyLen;
  const keySwa = k('attention.key_length_swa') || keyLen, valSwa = k('attention.value_length_swa') || valLen;
  const window = k('attention.sliding_window') || 0;
  // Which layers keep a cache, and how: recurrent layers (hybrid models) keep a fixed state, sliding-window layers
  // keep `window` tokens, the others keep every token. Layers that share the cache of an earlier one keep none.
  const recurrent = k('attention.recurrent_layers'), interval = k('full_attention_interval');
  const swaPattern = k('attention.sliding_window_pattern');
  const shared = k('attention.shared_kv_layers') || 0;
  let perToken = 0, fixed = 0, fullLayers = 0;
  for (let i = 0; i < layers - shared; i++) {
    if (Array.isArray(recurrent) ? recurrent[i] : interval ? (i + 1) % interval !== 0 : false) continue;
    const swa = Array.isArray(swaPattern) ? !!swaPattern[i % swaPattern.length] : false;
    if (swa && window) fixed += kvAt(i) * (keySwa + valSwa) * 2 * window;
    else { perToken += kvAt(i) * (keyLen + valLen) * 2; fullLayers++; }
  }
  return {
    arch, name: kv['general.name'] || '', sizeLabel: kv['general.size_label'] || '',
    context: k('context_length') || 0, layers, fullLayers, heads, kvHeads, keyLen, valLen, window,
    experts: k('expert_count') || 0, expertsUsed: k('expert_used_count') || 0,
    fileType: kv['general.file_type'], hasTemplate: typeof kv['tokenizer.chat_template'] === 'string',
    pooling: k('pooling_type'), dims: emb,
    // Cache at f16 (2 bytes): bytes per token of context, and the fixed part of the sliding-window layers.
    kvPerTokenF16: perToken, kvFixedF16: fixed,
  };
}
