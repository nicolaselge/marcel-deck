// Tests of live dictation (local/dictation.mjs): voice detector, phrases, cancel, chunk decoding.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rms, createVad, createDictation, decodeChunk } from '../local/dictation.mjs';

const FRAME = 320;   // 20 ms at 16 kHz
const speech = ms => Int16Array.from({ length: FRAME * (ms / 20) }, (_, i) => (i % 2 ? 8000 : -8000));
const silence = ms => new Int16Array(FRAME * (ms / 20));
const until = async (pred, ms = 2000) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return; await new Promise(r => setTimeout(r, 5)); } throw new Error('timeout waiting'); };

test('rms: 0 for silence and empty, near 1 at full scale', () => {
  assert.equal(rms(new Int16Array(0)), 0);
  assert.equal(rms(new Int16Array(100)), 0);
  assert.ok(Math.abs(rms(Int16Array.from([32767, -32768, 32767, -32768])) - 1) < 0.001);
  assert.ok(Math.abs(rms(Int16Array.from([16384, 16384])) - 0.5) < 0.001);
});

test('createVad: speech above the floor, silence and low noise below', () => {
  const vad = createVad();
  for (let i = 0; i < 20; i++) assert.equal(vad(new Int16Array(FRAME)), false);
  assert.equal(vad(speech(20)), true);
  const noisy = createVad();
  const hiss = Int16Array.from({ length: FRAME }, (_, i) => (i % 2 ? 100 : -100));
  for (let i = 0; i < 50; i++) assert.equal(noisy(hiss), false, 'steady quiet noise is not speech');
  assert.equal(noisy(speech(20)), true);
});

function make(over = {}) {
  const sent = [], calls = [];
  const d = createDictation({
    id: 'd1', lang: 'fr', now: () => 1e6, send: m => sent.push(m),
    transcribe: over.transcribe || (async (pcm, o) => { calls.push({ n: pcm.length, o }); return { text: 'bonjour' }; }), onEnd: () => sent.push({ type: 'onEnd' }),
  });
  return { d, sent, calls, types: () => sent.map(m => m.type) };
}

test('speech then 700 ms of silence sends a final; stop ends with reason stop', async () => {
  const { d, sent, calls, types } = make();
  d.push(speech(600));
  d.push(silence(720));
  await until(() => types().includes('dictate.final'));
  const fin = sent.find(m => m.type === 'dictate.final');
  assert.equal(fin.id, 'd1');
  assert.equal(fin.text, 'bonjour');
  assert.ok(calls.some(c => c.n >= FRAME * 30), 'the whole phrase was transcribed');
  assert.equal(calls[0].o.lang, 'fr');
  await d.stop();
  const end = sent.find(m => m.type === 'dictate.end');
  assert.equal(end.reason, 'stop');
  assert.ok(types().indexOf('dictate.final') < types().indexOf('dictate.end'));
  assert.equal(types().at(-1), 'onEnd');
  assert.equal(d.ended, true);
  // nothing after the end
  const n = sent.length;
  d.push(speech(400)); d.push(silence(800));
  assert.equal(sent.length, n);
});

test('the next phrase gets the previous text as context', async () => {
  const { d, calls, types } = make();
  d.push(speech(600)); d.push(silence(720));
  await until(() => types().includes('dictate.final'));
  d.push(speech(600)); d.push(silence(720));
  await until(() => types().filter(t => t === 'dictate.final').length === 2);
  assert.ok(calls.some(c => c.o.prompt === 'bonjour'));
  await d.stop();
});

test('cancel ends with reason cancel, sends nothing more, transcribes nothing more', async () => {
  const { d, sent, calls } = make();
  d.push(speech(600));
  const before = calls.length;
  d.cancel();
  assert.equal(sent.at(-1).type, 'onEnd');
  assert.deepEqual(sent.filter(m => m.type === 'dictate.end').map(m => m.reason), ['cancel']);
  const n = sent.length;
  d.push(speech(600)); d.push(silence(900));
  await d.stop();
  d.cancel();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(sent.length, n, 'no message after a cancel');
  assert.ok(calls.length <= before + 1, 'at most the preview that was already running');
});

test('a partial that finishes after a cancel is dropped', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const { d, sent } = make({ transcribe: async () => { await gate; return { text: 'late' }; } });
  d.push(speech(400));
  d.cancel();
  release();
  await new Promise(r => setTimeout(r, 30));
  assert.ok(!sent.some(m => m.type === 'dictate.partial' || m.type === 'dictate.final'));
});

test('silence only: nothing is transcribed; 30 s without a word ends with reason silence', async () => {
  const { d, sent, calls } = make();
  for (let i = 0; i < 31; i++) d.push(silence(1000));
  await until(() => sent.some(m => m.type === 'dictate.end'));
  assert.equal(sent.find(m => m.type === 'dictate.end').reason, 'silence');
  assert.equal(calls.length, 0);
});

test('a chunk that is not a whole number of frames is carried over', async () => {
  const { d, types } = make();
  const all = Int16Array.from([...speech(600), ...silence(720)]);
  for (let i = 0; i < all.length; i += 777) d.push(all.subarray(i, i + 777));
  await until(() => types().includes('dictate.final'));
  await d.stop();
});

test('a transcription error is sent as dictate.error with its key and code; BUSY only skips a preview', async () => {
  const err = Object.assign(new Error('Pas de modèle'), { key: 'Pas de modèle', code: 'NO_MODEL' });
  const a = make({ transcribe: async () => { throw err; } });
  a.d.push(speech(600)); a.d.push(silence(720));
  await until(() => a.types().includes('dictate.error'));
  const m = a.sent.find(x => x.type === 'dictate.error');
  assert.equal(m.code, 'NO_MODEL');
  assert.equal(m.key, 'Pas de modèle');
  await a.d.stop();
  const busy = Object.assign(new Error('busy'), { code: 'BUSY' });
  const b = make({ transcribe: async () => { throw busy; } });
  b.d.push(speech(400));
  await new Promise(r => setTimeout(r, 30));
  assert.ok(!b.types().includes('dictate.error'), 'a busy preview is silent');
  b.d.cancel();
});

test('decodeChunk: Int16 little endian; refuses odd length, oversize and non-strings', () => {
  const buf = Buffer.alloc(6); buf.writeInt16LE(1, 0); buf.writeInt16LE(-2, 2); buf.writeInt16LE(32767, 4);
  assert.deepEqual([...decodeChunk(buf.toString('base64'))], [1, -2, 32767]);
  assert.equal(decodeChunk('').length, 0);
  assert.throws(() => decodeChunk(Buffer.alloc(3).toString('base64')), /invalide/);
  assert.throws(() => decodeChunk('A'.repeat(1.4e6 + 4)), /invalide/);
  for (const bad of [null, undefined, 42, {}, ['AAAA']]) assert.throws(() => decodeChunk(bad), /invalide/);
  assert.equal(decodeChunk('A'.repeat(1.4e6 - 8)).length, 524997, 'just under the limit is accepted');
});

test('decodeChunk refuses a string that is not base64', () => {
  assert.throws(() => decodeChunk('not base64!'), /invalide/);
  assert.throws(() => decodeChunk('@@@@'), /invalide/);
});
