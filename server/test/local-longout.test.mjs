// Tests of long command outputs (local/longout.mjs): when to shorten, what is kept, where the full output goes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isLong, shorten, saveOutput, LONG_LINES, LONG_CHARS } from '../local/longout.mjs';

const posix = process.platform !== 'win32';

test('isLong: over 300 lines or 24000 characters, strings only', () => {
  assert.equal(isLong('short'), false);
  assert.equal(isLong('x\n'.repeat(LONG_LINES - 1)), false);
  assert.equal(isLong('x\n'.repeat(LONG_LINES + 1)), true);
  assert.equal(isLong('x'.repeat(LONG_CHARS)), false);
  assert.equal(isLong('x'.repeat(LONG_CHARS + 1)), true);
  for (const v of [null, undefined, 5, {}, ['a']]) assert.equal(isLong(v), false);
});

test('shorten keeps the head, the tail, the error lines with context, and says where the full output is', () => {
  const lines = Array.from({ length: 1000 }, (_, i) => `line ${i + 1} ok`);
  lines[499] = 'FAILED: test x';
  const out = shorten(lines.join('\n'), '/tmp/out.log');
  assert.match(out, /^\[Marcel Deck: long output, 1000 lines\./);
  assert.ok(out.includes('/tmp/out.log'));
  assert.ok(out.includes('line 1 ok') && out.includes('line 25 ok'), 'head');
  assert.ok(!out.includes('line 26 ok'));
  assert.ok(out.includes('line 1000 ok') && out.includes('line 961 ok'), 'tail');
  assert.ok(out.includes('FAILED: test x'));
  assert.ok(out.includes('line 499 ok') && out.includes('line 501 ok'), 'one line of context on each side');
  assert.ok(!out.includes('line 498 ok') && !out.includes('line 502 ok'));
  assert.match(out, /… \(\d+ lines\)/, 'gaps are counted');
  assert.ok(out.length < 3000);
  // line numbers and gaps add up: shown + skipped = total
  const body = out.split('\n').slice(1);
  const shown = body.filter(l => !l.startsWith('…')).length;
  const skipped = body.filter(l => l.startsWith('…')).reduce((n, l) => n + Number(/\((\d+) lines\)/.exec(l)[1]), 0);
  assert.equal(shown + skipped, 1000);
});

test('shorten caps the error lines and cuts very long lines', () => {
  const lines = Array.from({ length: 2000 }, (_, i) => `error number ${i}`);
  const out = shorten(lines.join('\n'), 'f');
  assert.ok(out.split('\n').length < 2000 * 0.5);
  const long = shorten(['a'.repeat(2000), ...Array(400).fill('b')].join('\n'), 'f');
  assert.ok(!long.includes('a'.repeat(501)));
  assert.ok(long.includes('a'.repeat(500) + '…'));
  // an output shorter than head + tail is shown whole
  const small = shorten(Array.from({ length: 60 }, (_, i) => `l${i}`).join('\n'), 'f');
  assert.ok(small.includes('l0') && small.includes('l59') && !small.includes('… ('));
});

test('saveOutput writes a 0600 file in a 0700 folder and keeps the 20 latest', { skip: !posix && 'no POSIX modes' }, async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-llong-'));
  try {
    const dir = path.join(d, 'outputs');
    const first = saveOutput(dir, 'hello');
    assert.equal(fs.readFileSync(first, 'utf8'), 'hello');
    assert.equal(fs.statSync(first).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.ok(first.endsWith('.log') && path.dirname(first) === dir);
    for (let i = 0; i < 25; i++) { saveOutput(dir, `out ${i}`); await new Promise(r => setTimeout(r, 2)); }
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.log'));
    assert.equal(files.length, 20);
    assert.ok(!files.includes(path.basename(first)), 'the oldest are removed');
    const newest = files.sort().at(-1);
    assert.equal(fs.readFileSync(path.join(dir, newest), 'utf8'), 'out 24');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
