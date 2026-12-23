import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createVault } from '../privacy/index.mjs';
import { preToolUse, postToolUse, scanDeep, DENY_SOURCE } from '../privacy/hooks.mjs';
import { decideBoxes, maskImage, MASKED_TEXT } from '../privacy/images.mjs';
import { sandboxOptions, levelEnv, cleanSource, mergeProtective, parseClassification, sourcesOf } from '../privacy/sources.mjs';

const EMAIL = 'jean.dupont@acme.fr';
const noVision = { available: () => false, redactImage: async () => { throw new Error('no'); } };
const post = (tool, response, ctx) => postToolUse({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: {}, tool_response: response }, ctx);
const updated = r => r.hookSpecificOutput?.updatedToolOutput;
const mk = (level, extra = {}) => { const events = []; return { level, vault: createVault(), vision: noVision, record: e => events.push(e), events, ...extra }; };

test('open: nothing happens', async () => {
  const c = mk('open');
  assert.deepEqual(await post('Bash', { stdout: EMAIL }, c), {});
  assert.deepEqual(c.events, []);
});

test('discreet counts what it sees and changes nothing', async () => {
  const c = mk('discreet');
  assert.deepEqual(await post('Bash', { stdout: `mail ${EMAIL}`, stderr: '' }, c), {});
  assert.equal(c.events.length, 1);
  assert.deepEqual([c.events[0].type, c.events[0].count, c.events[0].kinds], ['seen', 1, { email: 1 }]);
  assert.ok(!JSON.stringify(c.events).includes(EMAIL), 'the journal event holds no value');
  assert.deepEqual(await post('Bash', { stdout: 'nothing here' }, mk('discreet')), {});
  assert.deepEqual(scanDeep({ a: [EMAIL, { b: EMAIL }], filePath: EMAIL }), { count: 2, byKind: { email: 2 } });
});

test('protected: the output of a tool keeps its shape and holds tokens', async () => {
  const c = mk('protected');
  const r = await post('Bash', { stdout: `a ${EMAIL}\n`, stderr: '', interrupted: false, isImage: false }, c);
  assert.equal(r.hookSpecificOutput.hookEventName, 'PostToolUse');
  const out = updated(r);
  assert.deepEqual(Object.keys(out), ['stdout', 'stderr', 'interrupted', 'isImage']);
  assert.match(out.stdout, /^a personne\d+@masque\.invalid\n$/);
  assert.ok(!JSON.stringify(r).includes(EMAIL));
  assert.equal(c.events[0].type, 'masked');
  assert.equal(c.events[0].tokens.length, 1);
  assert.ok(!JSON.stringify(c.events).includes(EMAIL));
  // an MCP result: blocks, and a plain string
  const m = updated(await post('mcp__x__y', [{ type: 'text', text: EMAIL }], mk('protected')));
  assert.equal(m[0].type, 'text'); assert.doesNotMatch(m[0].text, /acme\.fr/);
  assert.match(updated(await post('mcp__x__y', `x ${EMAIL}`, mk('vault'))), /masque\.invalid/);
  // nothing found: no rewrite
  assert.deepEqual(await post('Read', { type: 'text', file: { filePath: '/a/b', content: 'hello' } }, mk('protected')), {});
});

test('the same value always gets the same token, and the allow-list lets a value through', async () => {
  const c = mk('protected');
  const a = updated(await post('Bash', { stdout: EMAIL }, c)).stdout, b = updated(await post('Bash', { stdout: `x ${EMAIL}` }, c)).stdout;
  assert.ok(b.endsWith(a));
  const c2 = mk('protected', { vault: c.vault, allow: new Set([a]) });
  assert.deepEqual(await post('Bash', { stdout: EMAIL }, c2), {});
});

test('the reveal tool output is never masked', async () => {
  assert.deepEqual(await post('mcp__deck__reveal', [{ type: 'text', text: `Personne1 = ${EMAIL}` }], mk('protected')), {});
});

test('an image without a vision helper becomes a text block', async () => {
  const block = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } };
  const r = updated(await post('mcp__browser__screenshot', [block, { type: 'text', text: 'ok' }], mk('protected')));
  assert.deepEqual(r[0], { type: 'text', text: MASKED_TEXT });
  assert.equal(r[1].text, 'ok');
  const read = updated(await post('Read', { type: 'image', file: { base64: 'iVBORw0KGgo=', type: 'image/png', originalSize: 3 } }, mk('protected')));
  assert.deepEqual(read, { type: 'text', file: { filePath: '', content: MASKED_TEXT, numLines: 1, startLine: 1, totalLines: 1 } });
  const bash = updated(await post('Bash', { stdout: 'iVBORw0KGgo=', stderr: '', isImage: true }, mk('protected')));
  assert.deepEqual([bash.stdout, bash.isImage], [MASKED_TEXT, false]);
});

test('with vision: the helper gets the picture; at vault it blurs everything', async () => {
  const calls = [];
  const vision = { available: () => true, redactImage: async (img, opts) => { calls.push(opts); return { buffer: Buffer.from('blurred'), mediaType: 'image/png', blurred: {} }; } };
  const block = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: Buffer.from('raw').toString('base64') } };
  const r = updated(await post('mcp__x__shot', [block], mk('protected', { vision })));
  assert.equal(r[0].source.data, Buffer.from('blurred').toString('base64'));
  assert.equal(r[0].source.media_type, 'image/png');
  assert.equal(calls[0].all, false);
  const v = mk('vault', { vision });
  await post('mcp__x__shot', [block], v);
  assert.equal(calls[1].all, true);
  assert.equal(v.events.at(-1).type, 'image');
});

test('which words of a picture are blurred', () => {
  const box = (x) => ({ x, y: 0, w: 10, h: 5 });
  const lines = [
    { text: 'Facture 2024', box: box(0), words: [{ text: 'Facture', box: box(0) }, { text: '2024', box: box(20) }] },
    { text: `Jean Dupont ${EMAIL}`, box: box(100), words: [{ text: 'Jean', box: box(100) }, { text: 'Dupont', box: box(120) }, { text: EMAIL, box: box(140) }] },
    { text: EMAIL, box: box(300), words: [] },
  ];
  assert.deepEqual(decideBoxes(lines).map(b => b.x), [100, 120, 140, 300]);
});

test('PreToolUse: a Bash command runs from a script, the input never holds a real value', async () => {
  const vault = createVault();
  const t = vault.tokenFor('email', EMAIL);
  const scripts = [];
  const script = (id, real, orig) => { scripts.push({ id, real, orig }); return `bash '/run/${id}.sh'`; };
  const call = (tool, input, level = 'protected') => preToolUse({ hook_event_name: 'PreToolUse', tool_name: tool, tool_use_id: 'u1', tool_input: input }, { level, vault, files: [], cwd: '/w', script });
  const b = await call('Bash', { command: `grep ${t} data.csv`, description: 'find' });
  assert.deepEqual(b.hookSpecificOutput.updatedInput, { command: `bash '/run/u1.sh'`, description: 'find' });
  assert.deepEqual(scripts[0], { id: 'u1', real: `grep ${EMAIL} data.csv`, orig: `grep ${t} data.csv` });
  assert.ok(!JSON.stringify(b).includes(EMAIL), 'no real value in what goes to Claude Code');
  // every Bash command is wrapped at protected and above, with or without a token
  assert.equal((await call('Bash', { command: 'ls' })).hookSpecificOutput.updatedInput.command, `bash '/run/u1.sh'`);
  // the data tools get tokens: they put the real values back themselves
  for (const tool of ['mcp__deck__data_query', 'mcp__deck__data_write', 'Edit', 'Write', 'NotebookEdit', 'mcp__deck__reveal', 'mcp__x__y']) assert.deepEqual(await call(tool, { file_path: '/a', content: t, new_string: t, tokens: [t], sql: t }), {}, tool);
  assert.deepEqual(await call('Bash', { command: `echo ${t}` }, 'discreet'), {});
  assert.deepEqual(await call('Bash', { command: `echo ${t}` }, 'open'), {});
});

test('PreToolUse: a declared data file is refused', async () => {
  const files = ['/w/data/clients.csv'];
  const call = async (tool, input) => preToolUse({ tool_name: tool, tool_input: input }, { level: 'protected', vault: createVault(), files, cwd: '/w' });
  const denied = r => r.hookSpecificOutput?.permissionDecision === 'deny' && r.hookSpecificOutput.permissionDecisionReason === DENY_SOURCE;
  assert.ok(denied(await call('Read', { file_path: '/w/data/clients.csv' })));
  assert.ok(denied(await call('Bash', { command: 'cat clients.csv | head' })));
  assert.ok(denied(await call('Grep', { pattern: 'jean', path: '/w/data' })));
  assert.ok(denied(await call('Grep', { pattern: 'jean' , path: '/w' })));
  assert.ok(denied(await call('Glob', { pattern: '**/*.csv' })));
  assert.ok(!denied(await call('Glob', { pattern: '**/*.js' })));
  assert.ok(!denied(await call('Grep', { pattern: 'x', path: '/elsewhere' })));
  assert.ok(!denied(await call('Read', { file_path: '/w/readme.md' })));
  assert.ok(!denied(await call('Bash', { command: 'ls -la' })));
  assert.ok(!denied(await call('Edit', { file_path: '/w/data/clients.csv' })), 'only tools that read are guarded');
});

test('sandbox and environment per level', () => {
  assert.equal(sandboxOptions({ level: 'discreet', dataDir: '/d' }), undefined);
  assert.deepEqual(levelEnv('open'), {});
  assert.deepEqual(Object.keys(levelEnv('discreet')), ['DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'DISABLE_FEEDBACK_COMMAND']);
  const sources = [{ id: 'a', type: 'csv', file: '/w/a.csv' }, { id: 'b', type: 'postgres', host: 'db.example.com', options: { envVars: 'PGPASSWORD, DB_URL' } }];
  const o = sandboxOptions({ level: 'protected', dataDir: '/d', sources, port: 3737 });
  assert.equal(o.enabled, true); assert.equal(o.failIfUnavailable, false);
  assert.deepEqual(o.filesystem.denyRead, ['/d', '/w/a.csv']);
  assert.equal(o.network.strictAllowlist, true); assert.equal(o.allowUnsandboxedCommands, false);
  assert.deepEqual(o.credentials.envVars.map(e => e.name), ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'PGPASSWORD', 'DB_URL']);
  assert.deepEqual(o.network.deniedDomains, ['db.example.com', '127.0.0.1:3737', 'localhost:3737']);
});

test('sources: cleaning, merging by id, protective merge of classifications', () => {
  const s = cleanSource({ name: ' Clients ', type: 'csv', file: 'x.csv' }, null, { base: '/w' });
  assert.equal(s.file, path.resolve('/w/x.csv')); assert.equal(s.name, 'Clients'); assert.match(s.id, /^[0-9a-f]{8}$/);
  assert.throws(() => cleanSource({ name: 'a', type: 'oracle' }));
  assert.throws(() => cleanSource({ name: 'a', type: 'postgres' }));
  assert.throws(() => cleanSource({ name: '', type: 'csv', file: 'x' }));
  const pg = cleanSource({ name: 'p', type: 'postgres', host: 'DB.Example.com', port: '5432', user: 'u', password: 'secret' });
  assert.equal(pg.host, 'db.example.com'); assert.equal(pg.port, 5432); assert.ok(!JSON.stringify(pg).includes('secret'));
  assert.deepEqual(sourcesOf({ dataSources: [{ id: 'a', name: 'org' }, { id: 'b' }] }, { dataSources: [{ id: 'a', name: 'space' }] }).map(x => x.name), ['space', undefined]);
  const keep = { t: { c: { action: 'keep' }, d: { action: 'drop' } } }, mask = { t: { c: { action: 'mask' }, d: { action: 'keep' }, e: { action: 'mask' } } };
  assert.deepEqual(Object.fromEntries(Object.entries(mergeProtective(keep, mask).t).map(([k, v]) => [k, v.action])), { c: 'mask', d: 'drop', e: 'mask' });
  assert.throws(() => parseClassification({ t: { c: { action: 'maybe' } } }));
  assert.deepEqual(parseClassification({ tables: [{ key: 't', columns: [{ name: 'c', action: 'mask', kind: 'email' }] }] }).t.c.action, 'mask');
});
