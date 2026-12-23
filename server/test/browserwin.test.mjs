// The browser window of an organization (browserwin.mjs) and the MCP server that joins it (browsers.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readActivePort, copyClaudeHosts, launchArgs, hasExtension, EXTENSION_ID, windowState, signingIn } from '../browserwin.mjs';
import { driveServer, windowOf, installedBrowsers } from '../browsers.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deck-bw-'));

test('the port file of the profile gives the port and the path', () => {
  const p = tmp();
  assert.equal(readActivePort(p), null);
  fs.writeFileSync(path.join(p, 'DevToolsActivePort'), '53111\n/devtools/browser/abc-123\n');
  assert.deepEqual(readActivePort(p), { port: 53111, path: '/devtools/browser/abc-123' });
  fs.writeFileSync(path.join(p, 'DevToolsActivePort'), '99999\n/devtools/browser/x\n');
  assert.equal(readActivePort(p), null);
  fs.writeFileSync(path.join(p, 'DevToolsActivePort'), '9222\n/elsewhere\n');
  assert.equal(readActivePort(p), null);
});

test('only the native hosts of Claude are copied into the profile', () => {
  const src = tmp(), src2 = tmp(), profile = tmp();
  fs.writeFileSync(path.join(src, 'com.anthropic.claude_code_browser_extension.json'), '{"a":1}');
  fs.writeFileSync(path.join(src, 'me.proton.pass.nm.json'), '{}');
  fs.writeFileSync(path.join(src2, 'com.anthropic.claude_code_browser_extension.json'), '{"a":2}');
  fs.writeFileSync(path.join(src2, 'com.anthropic.claude_browser_extension.json'), '{}');
  assert.equal(copyClaudeHosts(profile, [path.join(profile, 'missing'), src, src2]), 2);
  const dest = path.join(profile, 'NativeMessagingHosts');
  assert.deepEqual(fs.readdirSync(dest).sort(), ['com.anthropic.claude_browser_extension.json', 'com.anthropic.claude_code_browser_extension.json']);
  assert.equal(fs.readFileSync(path.join(dest, 'com.anthropic.claude_code_browser_extension.json'), 'utf8'), '{"a":1}');   // the first folder wins
});

test('the window starts on its profile, with a debugging port, without the automation bar; sign-in mode has no port', () => {
  const a = launchArgs('/p', 'https://x.test/');
  assert.ok(a.includes('--user-data-dir=/p') && a.includes('--remote-debugging-port=0') && a.includes('--silent-debugger-extension-api'));
  assert.ok(!a.some(x => /enable-automation/.test(x)));
  assert.equal(a.at(-1), 'https://x.test/');
  assert.equal(launchArgs('/p').at(-1), 'about:blank');
  assert.ok(!launchArgs('/p', '', { debug: false }).some(x => x.startsWith('--remote-debugging')));
});

test('Claude in Chrome is found in the profile', () => {
  const p = tmp();
  assert.equal(hasExtension(p), false);
  fs.mkdirSync(path.join(p, 'Default', 'Extensions', EXTENSION_ID), { recursive: true });
  assert.equal(hasExtension(p), true);
});

test('a profile without a browser is off, and not in sign-in mode', async () => {
  const p = tmp();
  assert.equal(await windowState(p), 'off');
  assert.equal(signingIn(p), false);
  fs.writeFileSync(path.join(p, 'DevToolsActivePort'), '1\n/devtools/browser/gone\n');   // a stale file: nothing answers
  assert.equal(await windowState(p), 'off');
});

test('the MCP server joins the window of the organization instead of starting a browser', () => {
  const chromium = installedBrowsers().find(b => b.drive);
  assert.equal(driveServer(null, '/d', 'o1'), null);
  assert.equal(driveServer({ id: 'firefox', drive: false }, '/d', 'o1'), null);
  if (!chromium) return;   // no Chromium browser on this machine
  const data = tmp();
  const cfg = driveServer({ id: chromium.id, drive: true }, data, 'org-1');
  const w = windowOf({ id: chromium.id, drive: true }, data, 'org-1');
  assert.equal(w.profile, path.join(data, 'browser-profiles', `org-1-${chromium.id}`));
  assert.ok(cfg.args.includes('--autoConnect'));
  assert.equal(cfg.args[cfg.args.indexOf('--userDataDir') + 1], w.profile);
  assert.ok(!cfg.args.includes('--executablePath'), 'the server must not start a browser of its own');
});
