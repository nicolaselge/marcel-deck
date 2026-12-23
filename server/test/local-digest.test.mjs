// Tests of "read it for me" (local/digest.mjs): path checks, chunks, ranges, and an extractive digest with a fake model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkDigestPath, linesOf, chunksOf, pickChunks, mergeRanges, wordHits, digest, DIGEST_MAX_FILE } from '../local/digest.mjs';
import { mentionsKeyFile } from '../auth.mjs';

const posix = process.platform !== 'win32';
function world() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deck-ldg-')));
  const cwd = path.join(root, 'project'), dataDir = path.join(root, 'data'), outside = path.join(root, 'outside');
  for (const d of [cwd, dataDir, outside]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'one\ntwo\n');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope');
  fs.writeFileSync(path.join(dataDir, 'settings.json'), '{}');
  return { root, cwd, dataDir, outside, clean: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('checkDigestPath accepts a file inside the working folder (relative or absolute)', () => {
  const w = world();
  try {
    const opts = { cwd: w.cwd, dataDir: w.dataDir, keyFile: mentionsKeyFile };
    assert.equal(checkDigestPath('a.txt', opts), path.join(w.cwd, 'a.txt'));
    assert.equal(checkDigestPath(path.join(w.cwd, 'a.txt'), opts), path.join(w.cwd, 'a.txt'));
  } finally { w.clean(); }
});

test('checkDigestPath refuses ../, an absolute path elsewhere, the data folder, bad input', () => {
  const w = world();
  try {
    const opts = { cwd: w.cwd, dataDir: w.dataDir, keyFile: mentionsKeyFile };
    assert.throws(() => checkDigestPath('../outside/secret.txt', opts), /inside the working folder/);
    assert.throws(() => checkDigestPath(path.join(w.outside, 'secret.txt'), opts), /inside the working folder/);
    assert.throws(() => checkDigestPath('/etc/passwd', opts), /inside the working folder/);
    assert.throws(() => checkDigestPath(path.join(w.dataDir, 'settings.json'), opts), /inside the working folder|Marcel Deck/);
    for (const bad of ['', '   ', 'a\0.txt', null, undefined, 5]) assert.throws(() => checkDigestPath(bad, opts), /path is needed/);
    assert.throws(() => checkDigestPath('missing.txt', opts), /not found/i);
    assert.throws(() => checkDigestPath('.', opts), /Not a file/);
  } finally { w.clean(); }
});

test('checkDigestPath refuses a data folder inside the working folder, and allows `also` there only', () => {
  const w = world();
  try {
    const data = path.join(w.cwd, '.deck-data'), outs = path.join(data, 'outputs');
    fs.mkdirSync(outs, { recursive: true });
    fs.writeFileSync(path.join(data, 'settings.json'), '{}');
    fs.writeFileSync(path.join(outs, 'x.log'), 'log');
    const opts = { cwd: w.cwd, dataDir: data };
    assert.throws(() => checkDigestPath(path.join(data, 'settings.json'), opts), /belongs to Marcel Deck/);
    assert.throws(() => checkDigestPath(path.join(outs, 'x.log'), opts), /belongs to Marcel Deck/);
    assert.equal(checkDigestPath(path.join(outs, 'x.log'), { ...opts, also: outs }), path.join(outs, 'x.log'));
    assert.throws(() => checkDigestPath(path.join(data, 'settings.json'), { ...opts, also: outs }), /belongs to Marcel Deck/, '`also` opens one folder only');
    // `also` outside cwd and the data folder
    const elsewhere = path.join(w.outside, 'saved');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'o.log'), 'x');
    assert.equal(checkDigestPath(path.join(elsewhere, 'o.log'), { cwd: w.cwd, dataDir: w.dataDir, also: elsewhere }), path.join(elsewhere, 'o.log'));
    assert.throws(() => checkDigestPath(path.join(w.outside, 'secret.txt'), { cwd: w.cwd, dataDir: w.dataDir, also: elsewhere }), /inside the working folder/);
  } finally { w.clean(); }
});

test('checkDigestPath refuses a symlink that points outside the working folder', { skip: !posix }, () => {
  const w = world();
  try {
    fs.symlinkSync(path.join(w.outside, 'secret.txt'), path.join(w.cwd, 'link.txt'));
    fs.symlinkSync(w.outside, path.join(w.cwd, 'dirlink'));
    fs.symlinkSync(path.join(w.dataDir, 'settings.json'), path.join(w.cwd, 'datalink.json'));
    const opts = { cwd: w.cwd, dataDir: w.dataDir };
    assert.throws(() => checkDigestPath('link.txt', opts), /inside the working folder/);
    assert.throws(() => checkDigestPath('dirlink/secret.txt', opts), /inside the working folder/);
    assert.throws(() => checkDigestPath('datalink.json', opts), /inside the working folder|Marcel Deck/);
    // a link that stays inside is fine
    fs.symlinkSync(path.join(w.cwd, 'a.txt'), path.join(w.cwd, 'ok.txt'));
    assert.equal(checkDigestPath('ok.txt', opts), path.join(w.cwd, 'a.txt'));
  } finally { w.clean(); }
});

test('checkDigestPath refuses a denied data source, the key file, > 5 MB, a directory', () => {
  const w = world();
  try {
    const src = path.join(w.cwd, 'db.sqlite'); fs.writeFileSync(src, 'x');
    assert.throws(() => checkDigestPath('db.sqlite', { cwd: w.cwd, dataDir: w.dataDir, denied: [src] }), /data source/);
    const keyPath = path.join(w.cwd, 'local.key'); fs.writeFileSync(keyPath, 'k');
    assert.throws(() => checkDigestPath('local.key', { cwd: w.cwd, dataDir: w.dataDir, keyFile: mentionsKeyFile }), /key of the application/);
    assert.throws(() => checkDigestPath('a.txt', { cwd: w.cwd, dataDir: w.dataDir, keyFile: () => true }), /key of the application/, 'a stub works too');
    const big = path.join(w.cwd, 'big.log'); fs.writeFileSync(big, Buffer.alloc(DIGEST_MAX_FILE + 1, 97));
    assert.throws(() => checkDigestPath('big.log', { cwd: w.cwd, dataDir: w.dataDir }), /too large/);
    fs.writeFileSync(big, Buffer.alloc(DIGEST_MAX_FILE, 97));
    assert.equal(checkDigestPath('big.log', { cwd: w.cwd, dataDir: w.dataDir }), big, 'exactly 5 MB is allowed');
    fs.mkdirSync(path.join(w.cwd, 'sub'));
    assert.throws(() => checkDigestPath('sub', { cwd: w.cwd, dataDir: w.dataDir }), /Not a file/);
  } finally { w.clean(); }
});

test('linesOf splits on LF and CRLF and refuses binary', () => {
  assert.deepEqual(linesOf(Buffer.from('a\r\nb\nc')), ['a', 'b', 'c']);
  assert.deepEqual(linesOf(Buffer.from('a\n')), ['a', '']);
  assert.throws(() => linesOf(Buffer.from([65, 0, 66])), /binary/);
  assert.deepEqual(linesOf(Buffer.alloc(0)), ['']);
});

test('chunksOf: numbered lines, contiguous 1-based boundaries covering every line once', () => {
  const lines = Array.from({ length: 50 }, (_, i) => `line ${i} ` + 'x'.repeat(20));
  const chunks = chunksOf(lines, 300);
  assert.ok(chunks.length > 3);
  assert.equal(chunks[0].from, 1);
  assert.equal(chunks.at(-1).to, 50);
  for (let i = 1; i < chunks.length; i++) assert.equal(chunks[i].from, chunks[i - 1].to + 1);
  for (const c of chunks) {
    const rows = c.text.split('\n');
    assert.equal(rows.length, c.to - c.from + 1);
    assert.ok(rows[0].startsWith(`${c.from}: `));
    assert.ok(rows.at(-1).startsWith(`${c.to}: `));
  }
  assert.deepEqual(chunksOf(['only']), [{ from: 1, to: 1, text: '1: only' }]);
  // a long line is cut in the prompt
  assert.ok(chunksOf(['y'.repeat(5000)])[0].text.length < 500);
  assert.equal(chunksOf(['a', 'b'], 1).length, 2, 'a line bigger than the size still goes in a chunk');
});

test('pickChunks keeps file order and prefers chunks with the words of the question', () => {
  const chunks = Array.from({ length: 10 }, (_, i) => ({ from: i * 10 + 1, to: i * 10 + 10, text: i === 7 ? 'needle here' : i === 2 ? 'needle also' : 'hay' }));
  assert.equal(pickChunks(chunks, 'x', 20), chunks, 'under the max: untouched');
  const p = pickChunks(chunks, 'where is the needle', 4);
  assert.equal(p.length, 4);
  assert.deepEqual(p.map(c => c.from), [...p.map(c => c.from)].sort((a, b) => a - b), 'file order');
  assert.ok(p.includes(chunks[7]) && p.includes(chunks[2]));
  assert.deepEqual(pickChunks(chunks, 'nothing matches zzz', 3).map(c => c.from), [1, 11, 21], 'ties: earliest first');
});

test('mergeRanges merges, pads, clamps and drops garbage', () => {
  assert.deepEqual(mergeRanges([{ from: 5, to: 6 }, { from: 8, to: 9 }], 100), [[4, 10]], 'padded ranges that touch merge');
  assert.deepEqual(mergeRanges([{ from: 5, to: 5 }, { from: 20, to: 21 }], 100, 0), [[5, 5], [20, 21]]);
  assert.deepEqual(mergeRanges([{ from: 1, to: 1 }], 10), [[1, 2]], 'clamped at 1');
  assert.deepEqual(mergeRanges([{ from: 9, to: 12 }], 10), [[8, 10]], 'clamped at n');
  assert.deepEqual(mergeRanges([{ from: 10, to: 20 }, { from: 12, to: 14 }], 100, 0), [[10, 20]], 'nested');
  assert.deepEqual(mergeRanges([{ from: 'a', to: 3 }, { from: 5, to: 4 }, { from: NaN, to: 1 }], 10, 0), []);
  assert.deepEqual(mergeRanges([{ from: 20, to: 22 }, { from: 1, to: 2 }], 100, 0), [[1, 2], [20, 22]], 'sorted');
  assert.deepEqual(mergeRanges([], 10), []);
  assert.deepEqual(mergeRanges([{ from: 3.7, to: 4.2 }], 10, 0), [[3, 4]]);
});

test('wordHits finds lines with a rare word of the question (stem of 5 letters), not common ones', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `ordinary line ${i}`);
  lines[10] = 'ERROR connection refused'; lines[30] = 'an error again';
  assert.deepEqual(wordHits(lines, 'which errors happened?').map(r => r.from), [11, 31]);
  assert.deepEqual(wordHits(lines, 'ordinary'), [], 'a word in every line says nothing');
  assert.deepEqual(wordHits(lines, 'the and what'), [], 'stop words and short words');
  assert.deepEqual(wordHits(lines, ''), []);
});

// ---------- digest() ----------

const LINES = Array.from({ length: 120 }, (_, i) => `row ${i + 1} ${i % 7 === 0 ? 'alpha' : 'beta'}`);
function fileWith(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-ldg2-'));
  const f = path.join(dir, 'f.txt'); fs.writeFileSync(f, lines.join('\n'));
  return { f, clean: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const QUESTION = 'xyz';   // no word of 4+ letters: the lexical safety net stays out of these cases
const answer = ranges => async () => ({ text: JSON.stringify({ ranges }), tokens: 10 });
const expectedText = (ranges, lines) => ranges.flatMap(([a, b], k) => [...(k ? ['…'] : []), ...lines.slice(a - 1, b).map((l, i) => `${a + i}: ${l}`)]).join('\n');

test('digest returns exactly the original lines with their numbers', async () => {
  const t = fileWith(LINES);
  try {
    const asked = [];
    const r = await digest(t.f, QUESTION, { ask: async o => { asked.push(o); return { text: JSON.stringify({ ranges: [{ from: 10, to: 12 }, { from: 50, to: 50 }] }), tokens: 7 }; } });
    assert.deepEqual(r.ranges, [[9, 13], [49, 51]]);
    assert.equal(r.text, expectedText(r.ranges, LINES));
    assert.equal(r.lines, 120);
    assert.equal(r.shown, 5 + 3);
    assert.equal(r.cut, false);
    assert.equal(r.tokens, 7 * asked.length);
    assert.equal(asked[0].temperature, 0);
    assert.match(asked[0].prompt, /^Question: xyz\n\nLines 1 to \d+:\n1: row 1 alpha/);
  } finally { t.clean(); }
});

test('digest ignores ranges outside the chunk, reversed, non-integer, too long, and invalid JSON', async () => {
  const t = fileWith(LINES);
  try {
    const r1 = await digest(t.f, QUESTION, { ask: answer([{ from: 500, to: 510 }, { from: 0, to: 3 }, { from: 9, to: 5 }, { from: 1.5, to: 2 }, { from: 'x', to: 2 }, { from: 5, to: 500 }, {}]) });
    assert.equal(r1.text, '');
    assert.deepEqual(r1.ranges, []);
    const bad = ['not json', '', '[]', 'null', '{"ranges": null}', '{"ranges": []}'];
    for (const text of bad) assert.equal((await digest(t.f, QUESTION, { ask: async () => ({ text }) })).text, '', text);
    const wide = fileWith(Array.from({ length: 200 }, (_, i) => `l${i}`));
    try { assert.equal((await digest(wide.f, QUESTION, { ask: answer([{ from: 1, to: 100 }]) })).text, '', 'a range of 100 lines is a model pointing at everything'); } finally { wide.clean(); }
  } finally { t.clean(); }
});

test('digest survives a model answer whose "ranges" is not an array', async () => {
  const t = fileWith(LINES);
  try { for (const text of ['{"ranges": 5}', '{"ranges": {}}', '{"ranges": "1-3"}']) assert.equal((await digest(t.f, QUESTION, { ask: async () => ({ text }) })).text, '', text); } finally { t.clean(); }
});

test('digest cuts at maxLines and says so; lines stay exact', async () => {
  const lines = Array.from({ length: 200 }, (_, i) => `n${i + 1}`);
  const t = fileWith(lines);
  try {
    const r = await digest(t.f, QUESTION, { maxLines: 10, ask: answer([{ from: 20, to: 40 }]) });
    assert.equal(r.cut, true);
    assert.equal(r.shown, 10);
    assert.equal(r.text, lines.slice(18, 28).map((l, i) => `${19 + i}: ${l}`).join('\n').replace(/^/, ''));
    // uncut when it fits exactly
    const r2 = await digest(t.f, QUESTION, { maxLines: 3, ask: answer([{ from: 5, to: 5 }]) });
    assert.equal(r2.shown, 3);
    assert.equal(r2.text, '4: n4\n5: n5\n6: n6');
  } finally { t.clean(); }
});

test('digest adds the lexical hits to the ranges of the model, still exact lines', async () => {
  const lines = Array.from({ length: 100 }, (_, i) => `plain ${i + 1}`);
  lines[59] = 'FATAL crash in module';
  const t = fileWith(lines);
  try {
    const r = await digest(t.f, 'what crash happened', { ask: answer([]) });
    assert.equal(r.text, expectedText(r.ranges, lines));
    assert.ok(r.text.includes('60: FATAL crash in module'));
  } finally { t.clean(); }
});

test('digest works on a multi-chunk file, scans every chunk, and stops on abort', async () => {
  const lines = Array.from({ length: 3000 }, (_, i) => `entry number ${i + 1} ${'p'.repeat(20)}`);
  const t = fileWith(lines);
  try {
    let n = 0;
    const r = await digest(t.f, QUESTION, { ask: async () => { n++; return { text: '{"ranges":[]}' }; } });
    assert.ok(r.chunks > 3);
    assert.equal(r.scanned, n);
    const ac = new AbortController(); ac.abort();
    n = 0;
    await digest(t.f, QUESTION, { signal: ac.signal, ask: async () => { n++; return { text: '{}' }; } });
    assert.equal(n, 0);
    // each chunk's range is accepted only in its own chunk: the answer for the last chunk is in 2900..2905
    const r2 = await digest(t.f, QUESTION, { ask: async o => { const m = /Lines (\d+) to (\d+):/.exec(o.prompt); return { text: JSON.stringify({ ranges: 2902 >= +m[1] && 2902 <= +m[2] ? [{ from: 2902, to: 2903 }] : [] }) }; } });
    assert.equal(r2.text, expectedText(r2.ranges, lines));
    assert.deepEqual(r2.ranges, [[2901, 2904]]);
  } finally { t.clean(); }
});

test('digest refuses a binary file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-ldg3-'));
  try {
    const f = path.join(dir, 'b.bin'); fs.writeFileSync(f, Buffer.from([1, 2, 0, 3]));
    await assert.rejects(digest(f, 'q', { ask: answer([]) }), /binary/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
