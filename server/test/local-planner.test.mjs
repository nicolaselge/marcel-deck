// Tests of the local models planner (local/planner.mjs) and of the catalog (local/catalog.json).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { weightsOf, needOf, capacityOf, marginOf, fitOf, recommend, llmArgs, sttArgs, threadsOf, cacheBytes, FITS } from '../local/planner.mjs';
import { validRepo, validPath } from '../local/hf.mjs';

const GB = 1024 ** 3;
const here = path.dirname(fileURLToPath(import.meta.url));
const catalog = JSON.parse(fs.readFileSync(path.join(here, '..', 'local', 'catalog.json'), 'utf8'));
const byId = id => catalog.models.find(m => m.id === id);

const cpu = (gb, perfCores = 4) => ({ platform: 'linux', arch: 'x64', total: gb * GB, perfCores, gpu: null, backend: 'cpu' });
const apple = (gb, share) => ({ platform: 'darwin', arch: 'arm64', total: gb * GB, perfCores: 8, gpu: { kind: 'metal', memory: Math.round(gb * GB * share), unified: true }, backend: 'metal' });
const nvidia = (vramGb, ramGb) => ({ platform: 'linux', arch: 'x64', total: ramGb * GB, perfCores: 8, gpu: { kind: 'nvidia', memory: vramGb * GB, unified: false }, backend: 'vulkan' });
const MACHINES = {
  'linux 8 GB cpu': cpu(8), 'apple 16 GB': apple(16, 0.66), 'apple 36 GB': apple(36, 0.66), 'apple 128 GB': apple(128, 0.75), 'nvidia 8 GB + 32 GB': nvidia(8, 32),
};

test('weightsOf sums the file sizes; needOf grows with the context', () => {
  const m = byId('qwen3.5-4b');
  assert.equal(weightsOf(m), m.files[0].size);
  assert.equal(weightsOf({ files: [{ size: 5 }, { size: 7 }, {}] }), 12);
  assert.ok(needOf(m, 32768) > needOf(m, 4096));
  assert.ok(needOf(m, 4096) > weightsOf(m));
  assert.ok(cacheBytes({}, 1000) > 0, 'a model without header data gets a cautious cache estimate');
  const stt = byId('whisper-small');
  assert.equal(needOf(stt, 0), Math.round(weightsOf(stt) * 1.3 + 200 * 1024 ** 2));
});

test('capacityOf: unified memory is the GPU share; discrete GPU adds half of the RAM', () => {
  assert.deepEqual(capacityOf(MACHINES['apple 16 GB']), { bytes: MACHINES['apple 16 GB'].gpu.memory, unified: true });
  const n = capacityOf(MACHINES['nvidia 8 GB + 32 GB']);
  assert.equal(n.bytes, 8 * GB + 16 * GB);
  assert.equal(n.unified, false);
  assert.equal(n.vram, 8 * GB);
  assert.deepEqual(capacityOf(MACHINES['linux 8 GB cpu']), { bytes: 4 * GB, unified: false, vram: 0 });
});

test('marginOf is 1.5 GB or 15 %, the larger', () => {
  assert.equal(marginOf(1 * GB), 1.5 * GB);
  assert.equal(marginOf(100 * GB), Math.round(15 * GB));
  assert.equal(marginOf(10 * GB), 1.5 * GB);
});

test('fitOf: values are known, a small model is ideal on a big machine, a huge one too-big on a small one', () => {
  for (const p of Object.values(MACHINES)) for (const m of catalog.models) {
    const f = fitOf(m, p);
    assert.ok(FITS.includes(f.fit), `${m.id}: ${f.fit}`);
    assert.ok(f.need > 0);
  }
  assert.equal(fitOf(byId('qwen3.5-4b'), MACHINES['apple 128 GB']).fit, 'ideal');
  assert.equal(fitOf(byId('qwen3.5-4b'), MACHINES['apple 128 GB']).ctx, 32768);
  assert.equal(fitOf(byId('qwen4-35b-a3b'), MACHINES['linux 8 GB cpu']).fit, 'too-big');
  assert.equal(fitOf(byId('qwen3.8-27b'), MACHINES['apple 16 GB']).fit, 'too-big');
  assert.equal(fitOf(byId('whisper-small'), MACHINES['linux 8 GB cpu']).ctx, 0);
  assert.equal(fitOf(byId('qwen3-embedding-0.6b'), MACHINES['linux 8 GB cpu']).ctx, 8192);
});

test('fitOf: a MoE too big for the GPU runs with its experts in RAM on a discrete GPU, never on unified memory', () => {
  const m = { ...byId('gpt-oss-20b'), experts: 32 };
  const big = { ...nvidia(6, 64) };
  const f = fitOf(m, big);
  assert.ok(f.fit !== 'too-big');
  const small = apple(8, 0.66);
  assert.equal(fitOf({ ...byId('qwen4-35b-a3b') }, small).fit, 'too-big');
});

test('threadsOf is at least 1', () => {
  assert.equal(threadsOf({ perfCores: 1 }), 1);
  assert.equal(threadsOf({ perfCores: 0 }), 1);
  assert.equal(threadsOf({}), 1);
  assert.equal(threadsOf({ perfCores: 8 }), 7);
});

for (const [name, p] of Object.entries(MACHINES)) {
  test(`recommend on ${name}: every pick fits, none is too-big`, () => {
    const r = recommend(catalog, p);
    assert.ok(r.chat, 'a chat (or small) model is recommended');
    assert.ok(r.embed, 'an embedding model is recommended');
    assert.ok(r.voice, 'a voice model is recommended');
    for (const id of Object.values(r)) assert.notEqual(fitOf(byId(id), p).fit, 'too-big', id);
    assert.ok(['chat', 'small'].includes(byId(r.chat).role));
  });
}

test('recommend: voice is turbo on a GPU, small on CPU; a big machine gets a bigger chat model than a small one', () => {
  assert.equal(recommend(catalog, MACHINES['apple 128 GB']).voice, 'whisper-large-v3-turbo');
  assert.equal(recommend(catalog, MACHINES['apple 36 GB']).voice, 'whisper-large-v3-turbo');
  assert.equal(recommend(catalog, MACHINES['nvidia 8 GB + 32 GB']).voice, 'whisper-large-v3-turbo');
  assert.equal(recommend(catalog, MACHINES['linux 8 GB cpu']).voice, 'whisper-small');
  const rank = p => weightsOf(byId(recommend(catalog, p).chat));
  assert.ok(rank(MACHINES['apple 128 GB']) > rank(MACHINES['apple 16 GB']));
  assert.ok(rank(MACHINES['apple 16 GB']) >= rank(MACHINES['linux 8 GB cpu']));
});

test('recommend on a tiny machine gives null rather than a too-big model', () => {
  const r = recommend(catalog, cpu(1));
  for (const id of Object.values(r)) if (id) assert.notEqual(fitOf(byId(id), cpu(1)).fit, 'too-big');
});

test('llmArgs: expected flags, no secret, no option that opens something', () => {
  const m = byId('qwen3.5-4b'), p = MACHINES['apple 36 GB'];
  const args = llmArgs(m, p, { ctx: 16384, parallel: 2, files: ['/x/model.gguf'] });
  const has = (flag, val) => { const i = args.indexOf(flag); return i >= 0 && (val === undefined || args[i + 1] === val); };
  assert.ok(has('-m', '/x/model.gguf'));
  assert.ok(has('--ctx-size', String(16384 * 2)));
  assert.ok(has('--parallel', '2'));
  assert.ok(has('--threads', '7'));
  for (const f of ['--no-webui', '--no-slots', '--offline', '--no-mmproj', '--jinja']) assert.ok(args.includes(f), f);
  assert.ok(has('--cache-type-k', 'q8_0') && has('--cache-type-v', 'q8_0'));
  assert.ok(has('--flash-attn', 'on'));
  assert.ok(!args.includes('--embeddings'));
  assert.ok(!args.some(a => /key|token|secret|--host|--port|--props|--tools|--webui$|--slots$/i.test(a)), 'no secret, no listening option');
  assert.ok(args.every(a => typeof a === 'string'));
});

test('llmArgs for an embedding model: embeddings and pooling, no chat template', () => {
  const args = llmArgs(byId('qwen3-embedding-0.6b'), MACHINES['apple 16 GB'], { ctx: 8192, files: ['/x/e.gguf'] });
  assert.ok(args.includes('--embeddings'));
  assert.ok(args.includes('--pooling'));
  assert.ok(!args.includes('--jinja'));
});

test('llmArgs adds --n-cpu-moe only when the MoE needs its experts in RAM', () => {
  const m = { ...byId('qwen4-35b-a3b') };
  const p = nvidia(6, 64);
  const f = fitOf(m, p);
  const args = llmArgs(m, p, { ctx: 4096, files: ['/x/m.gguf'] });
  assert.equal(args.includes('--n-cpu-moe'), !!f.moeOffload);
  assert.ok(!llmArgs(byId('qwen3.5-4b'), p, { ctx: 4096, files: ['/x/m.gguf'] }).includes('--n-cpu-moe'));
});

test('sttArgs: model, threads in 1..8, language auto', () => {
  const a = sttArgs(byId('whisper-small'), cpu(8, 32), { files: ['/x/w.bin'] });
  assert.equal(a[a.indexOf('-m') + 1], '/x/w.bin');
  assert.equal(a[a.indexOf('--threads') + 1], '8');
  assert.equal(sttArgs(byId('whisper-small'), cpu(8, 1), { files: ['/x/w.bin'] })[3], '1');
  assert.equal(a[a.indexOf('--language') + 1], 'auto');
});

// ---------- catalog ----------

test('catalog: ids are unique, every entry is complete and permissively licensed', () => {
  const ids = catalog.models.map(m => m.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(catalog.models.length > 0);
  for (const m of catalog.models) {
    assert.match(m.id, /^[a-z0-9][a-z0-9._-]*$/, m.id);
    assert.ok(['chat', 'small', 'embed', 'voice'].includes(m.role), `${m.id} role`);
    assert.ok(['llm', 'stt'].includes(m.engine), `${m.id} engine`);
    assert.ok(['apache-2.0', 'mit'].includes(String(m.licence).toLowerCase()), `${m.id} licence ${m.licence}`);
    assert.equal(m.engine, m.role === 'voice' ? 'stt' : 'llm', `${m.id} engine matches role`);
    assert.ok(validRepo(m.repo), `${m.id} repo ${m.repo}`);
    assert.ok(Array.isArray(m.files) && m.files.length > 0, `${m.id} files`);
    for (const f of m.files) {
      assert.ok(validPath(f.path), `${m.id} path ${f.path}`);
      assert.ok(Number.isInteger(f.size) && f.size > 0, `${m.id} size`);
      assert.match(f.sha256, /^[a-f0-9]{64}$/, `${m.id} sha256`);
    }
    if (m.engine === 'llm') assert.ok(m.kv && m.kv.perToken > 0, `${m.id} kv`);
  }
});

test('catalog: every role of the recommended pack exists', () => {
  for (const role of ['chat', 'small', 'embed', 'voice']) assert.ok(catalog.models.some(m => m.role === role), role);
});
