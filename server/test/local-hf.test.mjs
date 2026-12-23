// Tests of the Hugging Face client (local/hf.mjs): allowed hosts, names, choices, redirects and the token.
import test from 'node:test';
import assert from 'node:assert/strict';
import { allowedHost, validRepo, validPath, choices, safeFetch, fileUrl, entryFrom, tree, info, search, _test } from '../local/hf.mjs';

test('allowedHost: Hugging Face hosts, hf.co, the mirror; nothing else', () => {
  for (const u of ['https://huggingface.co/a/b', 'https://cdn-lfs.huggingface.co/x', 'https://cdn-lfs-us-1.hf.co/x', 'https://hf.co/x', 'https://HUGGINGFACE.co/x']) assert.equal(allowedHost(u), true, u);
  for (const u of ['https://evil.com/x', 'https://huggingface.co.evil.com/x', 'https://evilhuggingface.co/x', 'http://huggingface.co/x', 'https://user:pw@huggingface.co/x',
    'https://huggingface.co@evil.com/x', 'ftp://huggingface.co/x', 'not a url', '', 'https://nothf.co/x']) assert.equal(allowedHost(u), false, u);
  assert.equal(allowedHost('https://models.example.org/x', 'https://models.example.org'), true);
  assert.equal(allowedHost('https://other.example.org/x', 'https://models.example.org'), false);
  assert.equal(allowedHost('http://models.example.org/x', 'http://models.example.org'), false, 'a mirror must be https');
  assert.equal(allowedHost('https://models.example.org/x', 'garbage'), false);
});

test('validRepo', () => {
  for (const r of ['Qwen/Qwen3-Embedding-0.6B-GGUF', 'a/b', 'unsloth/gemma-4-E4B-it-GGUF']) assert.equal(validRepo(r), true, r);
  for (const r of ['', 'a', 'a/b/c', '../b', 'a/..', 'a/b..c', '/a/b', 'a b/c', 'a/b\\c', 'a/b\0', null, undefined, 42, '-a/b', 'a/' + 'x'.repeat(100)]) assert.equal(validRepo(r), false, String(r));
});

test('validPath: GGUF or .bin, no "..", no absolute path, no backslash, no NUL', () => {
  for (const p of ['model.gguf', 'dir/model-Q4_K_M.gguf', 'ggml-small.bin', 'a/b/c.GGUF']) assert.equal(validPath(p), true, p);
  for (const p of ['../a.gguf', 'a/../b.gguf', '/etc/a.gguf', 'a\\b.gguf', 'a\0.gguf', 'a.txt', 'a.gguf.sh', '', 'a//b.gguf', './a.gguf', 'a b.gguf', null, 'x'.repeat(300) + '.gguf']) assert.equal(validPath(p), false, String(p));
});

const f = (path, size = 100, sha256 = 'a'.repeat(64)) => ({ path, size, sha256 });

test('choices groups split shards, excludes mmproj/imatrix, sorts by size', () => {
  const files = [
    f('m-Q8_0.gguf', 800), f('m-Q4_K_M.gguf', 400),
    f('m-Q6_K-00001-of-00002.gguf', 300), f('m-Q6_K-00002-of-00002.gguf', 300),
    f('m-Q2_K-00001-of-00003.gguf', 50), f('m-Q2_K-00002-of-00003.gguf', 50),   // incomplete: dropped
    f('mmproj-F16.gguf', 10), f('sub/mmproj-m.gguf', 10), f('imatrix.gguf', 10), f('m.imatrix.gguf', 10),
    f('README.md', 1), f('../evil.gguf', 5), f('config.json', 1),
  ];
  const c = choices(files);
  assert.deepEqual(c.map(x => x.quant), ['Q4_K_M', 'Q6_K', 'Q8_0']);
  assert.deepEqual(c.map(x => x.size), [400, 600, 800]);
  assert.equal(c[1].files.length, 2);
  assert.deepEqual(c[1].files.map(x => x.path), ['m-Q6_K-00001-of-00002.gguf', 'm-Q6_K-00002-of-00002.gguf']);
});

test('safeFetch follows a redirect inside the allowed hosts and sends the token to huggingface.co only', async () => {
  const seen = [];
  const fetchFn = async (url, o) => {
    seen.push({ url, auth: o.headers.Authorization, redirect: o.redirect });
    if (url.startsWith('https://huggingface.co/')) return new Response(null, { status: 302, headers: { location: 'https://cdn-lfs.huggingface.co/file' } });
    return new Response('ok', { status: 200 });
  };
  const r = await safeFetch('https://huggingface.co/a/b/resolve/main/x.gguf', { headers: { Authorization: 'Bearer SECRET' }, fetchFn });
  assert.equal(r.status, 200);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].auth, 'Bearer SECRET');
  assert.equal(seen[1].auth, undefined, 'the CDN never sees the token');
  assert.ok(seen.every(s => s.redirect === 'manual'));
});

test('safeFetch refuses a redirect to a forbidden host and never sends it anything', async () => {
  const seen = [];
  const fetchFn = async (url, o) => {
    seen.push({ url, auth: o.headers.Authorization });
    return new Response(null, { status: 302, headers: { location: 'https://evil.com/steal' } });
  };
  await assert.rejects(safeFetch('https://huggingface.co/x', { headers: { Authorization: 'Bearer SECRET' }, fetchFn }), /refus/i);
  assert.deepEqual(seen.map(s => s.url), ['https://huggingface.co/x']);
  // http downgrade and lookalike host
  for (const loc of ['http://huggingface.co/x', 'https://huggingface.co.evil.com/x']) {
    const fn = async () => new Response(null, { status: 301, headers: { location: loc } });
    await assert.rejects(safeFetch('https://huggingface.co/x', { fetchFn: fn }), /refus/i, loc);
  }
  // a relative redirect stays on the same host
  let n = 0;
  const rel = async url => (n++ === 0 ? new Response(null, { status: 307, headers: { location: '/other' } }) : new Response(url, { status: 200 }));
  assert.equal(await (await safeFetch('https://huggingface.co/x', { fetchFn: rel })).text(), 'https://huggingface.co/other');
});

test('safeFetch: Authorization goes to a mirror host? no, only to huggingface.co', async () => {
  const seen = [];
  const fetchFn = async (url, o) => { seen.push(o.headers.Authorization); return new Response('x'); };
  await safeFetch('https://models.example.org/x', { headers: { Authorization: 'Bearer SECRET' }, mirror: 'https://models.example.org', fetchFn });
  assert.deepEqual(seen, [undefined]);
});

test('safeFetch stops after too many redirects', async () => {
  const fetchFn = async () => new Response(null, { status: 302, headers: { location: 'https://huggingface.co/loop' } });
  await assert.rejects(safeFetch('https://huggingface.co/loop', { fetchFn }), /redirections/);
});

test('fileUrl encodes each path part', () => {
  assert.equal(fileUrl('a/b', 'dir/x y.gguf'), 'https://huggingface.co/a/b/resolve/main/dir/x%20y.gguf');
  assert.equal(fileUrl('a/b', 'x.gguf', 'https://m.example.org/'), 'https://m.example.org/a/b/resolve/main/x.gguf');
});

test('tree, info and search validate names, map answers and map HTTP errors', async () => {
  _test.clear();
  const json = (body, status = 200) => async () => new Response(JSON.stringify(body), { status });
  await assert.rejects(tree('../x', {}), /invalide/);
  await assert.rejects(info('nope', {}), /invalide/);
  const files = await tree('o/r', { fetchFn: json([{ type: 'file', path: 'a.gguf', size: 5, lfs: { oid: 'f'.repeat(64) } }, { type: 'directory', path: 'd' }]) });
  assert.deepEqual(files, [{ path: 'a.gguf', size: 5, sha256: 'f'.repeat(64) }]);
  const i = await info('o/r', { fetchFn: json({ gated: false, tags: ['license:apache-2.0', 'gguf'], downloads: 3 }) });
  assert.equal(i.licence, 'apache-2.0');
  assert.equal(i.downloads, 3);
  _test.clear();
  await assert.rejects(tree('o/r', { fetchFn: json({}, 404) }), /introuvable/);
  _test.clear();
  await assert.rejects(tree('o/r', { fetchFn: json({}, 403) }), /compte/);
  _test.clear();
  await assert.rejects(tree('o/r', { fetchFn: json({}, 429) }), /limite/);
  _test.clear();
  const s = await search('qwen', { fetchFn: json([{ id: 'a/b', downloads: 9, tags: ['license:mit'] }, { id: '../bad' }]) });
  assert.deepEqual(s.map(x => x.repo), ['a/b']);
  assert.deepEqual(await search('   ', {}), []);
  _test.clear();
});

test('entryFrom builds an unverified catalog-like entry', () => {
  const e = entryFrom('Some/Model-GGUF', { quant: 'Q4_K_M', files: [f('m-Q4_K_M.gguf', 10)] }, { arch: 'llama', context: 4096, kvPerTokenF16: 1, kvFixedF16: 0, experts: 0 }, { licence: 'mit' });
  assert.equal(e.verified, false);
  assert.equal(e.role, 'chat');
  assert.equal(e.engine, 'llm');
  assert.match(e.id, /^hf-some--model-gguf-q4_k_m$/);
  assert.equal(e.licence, 'mit');
  assert.equal(entryFrom('o/embed-x', { quant: 'F16', files: [f('a.gguf')] }, { pooling: 1 }).role, 'embed');
});
