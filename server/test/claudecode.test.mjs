// The newest Claude Code, downloaded at launch (claudecode.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { newer, sameLine, bundled, current, executable, runningVersion, checkUpdate, platformPackage } from '../claudecode.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deck-cc-'));
const bump = v => v.split('.').map((n, i, a) => (i === a.length - 1 ? Number(n) + 5 : n)).join('.');

test('versions compare part by part, and the SDK line is major.minor', () => {
  assert.equal(newer('2.1.357', '2.1.337'), true);
  assert.equal(newer('2.1.337', '2.1.357'), false);
  assert.equal(newer('2.10.0', '2.9.9'), true);
  assert.equal(newer('2.1.337', '2.1.337'), false);
  assert.equal(sameLine('0.3.357', '0.3.337'), true);
  assert.equal(sameLine('0.4.0', '0.3.337'), false);
  assert.match(platformPackage('darwin', 'arm64'), /claude-agent-sdk-darwin-arm64$/);
  assert.match(platformPackage('win32', 'x64'), /claude-agent-sdk-win32-x64$/);
});

/** A fake npm: `latest` of the SDK, the platform package, and its archive. */
function fakeNpm({ sdk, cc, body = Buffer.from('archive'), integrity } = {}) {
  const calls = [];
  const fetchImpl = async url => {
    calls.push(url);
    if (url.endsWith('/latest')) return new Response(JSON.stringify({ version: sdk, claudeCodeVersion: cc }));
    if (url.endsWith('.tgz')) return new Response(body);
    return new Response(JSON.stringify({ dist: { tarball: 'https://registry.test/x.tgz', integrity: integrity || `sha512-${crypto.createHash('sha512').update(body).digest('base64')}` } }));
  };
  return { fetchImpl, calls };
}
const extract = async (file, dir) => { fs.mkdirSync(path.join(dir, 'package')); fs.writeFileSync(path.join(dir, 'package', process.platform === 'win32' ? 'claude.exe' : 'claude'), '#!/bin/sh\n'); };

test('nothing is downloaded when the SDK already runs the newest Claude Code', async () => {
  const b = bundled(), data = tmp();
  const npm = fakeNpm({ sdk: b.sdk, cc: b.cc });
  const r = await checkUpdate(data, { fetchImpl: npm.fetchImpl, extract, verify: async () => {} });
  assert.equal(r.updated, false); assert.equal(r.reason, 'up-to-date');
  assert.equal(npm.calls.length, 1);
  assert.equal(executable(data), undefined);
});

test('a newer Claude Code of the same SDK line is downloaded, checked, and used', async () => {
  const b = bundled(), data = tmp();
  const sdk = bump(b.sdk), cc = bump(b.cc);
  let verified = '';
  const r = await checkUpdate(data, { fetchImpl: fakeNpm({ sdk, cc }).fetchImpl, extract, verify: async (exe, v) => { verified = v; } });
  assert.deepEqual([r.updated, r.cc, r.previous], [true, cc, b.cc]);
  assert.equal(verified, cc);
  assert.equal(runningVersion(data), cc);
  assert.ok(fs.existsSync(executable(data)));
  assert.equal(current(data).sdk, sdk);
  // The next check finds nothing newer.
  const again = await checkUpdate(data, { fetchImpl: fakeNpm({ sdk, cc }).fetchImpl, extract, verify: async () => {} });
  assert.equal(again.updated, false);
});

test('a new SDK line, a bad archive or a binary that does not answer change nothing', async () => {
  const b = bundled(), data = tmp();
  const [maj, min] = b.sdk.split('.');
  const line = await checkUpdate(data, { fetchImpl: fakeNpm({ sdk: `${maj}.${Number(min) + 1}.0`, cc: bump(b.cc) }).fetchImpl, extract, verify: async () => {} });
  assert.equal(line.reason, 'new-line');
  await assert.rejects(checkUpdate(data, { fetchImpl: fakeNpm({ sdk: bump(b.sdk), cc: bump(b.cc), integrity: 'sha512-AAAA' }).fetchImpl, extract, verify: async () => {} }), /integrity/);
  await assert.rejects(checkUpdate(data, { fetchImpl: fakeNpm({ sdk: bump(b.sdk), cc: bump(b.cc) }).fetchImpl, extract, verify: async () => { throw new Error('no answer'); } }), /no answer/);
  assert.equal(executable(data), undefined);
  assert.deepEqual(fs.readdirSync(path.join(data, 'claude-code')), [], 'the partial downloads are gone');
});
