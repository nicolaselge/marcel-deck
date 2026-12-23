import test from 'node:test';
import assert from 'node:assert/strict';
import * as levels from '../levels.mjs';

test('the most specific level that sets a key wins; empty values inherit', () => {
  const app = { model: 'sonnet', effort: 'high', claudeLang: 'French' }, org = { model: 'opus' }, space = { effort: '' }, s = { model: '' };
  const chain = levels.chainOf(app, org, space, s);
  assert.equal(levels.pick(chain, 'model'), 'opus');
  assert.equal(levels.pick(chain, 'effort'), 'high');
  assert.deepEqual(levels.resolve(chain, 'claudeLang'), { value: 'French', at: 3 });
  assert.equal(levels.pick(levels.chainOf(app, null, null, { model: 'haiku' }), 'model'), 'haiku');
});

test('tools merge from the application down, and become Claude Code settings', () => {
  const app = { tools: { mcp: { a: false, b: false }, skills: { x: 'off' }, connectors: false } };
  const org = { tools: { mcp: { a: true }, plugins: { 'p@m': false } } };
  const s = { tools: { skills: { x: 'on', y: 'name-only' }, bundled: false } };
  const t = levels.mergeTools(levels.chainOf(app, org, null, s));
  assert.deepEqual(t.mcp, { a: true, b: false });
  assert.deepEqual(levels.toolSettings(t, ['b']), {
    enabledPlugins: { 'p@m': false }, skillOverrides: { y: 'name-only' }, disableClaudeAiConnectors: true, disableBundledSkills: true,
  });
  assert.deepEqual(levels.toolSettings(t).deniedMcpServers, [{ serverName: 'b' }]);
  assert.deepEqual(levels.toolSettings(levels.mergeTools([])), {});
});

test('applyLevel cleans, validates and clears', () => {
  const o = {};
  levels.applyLevel(o, { model: ' opus ', effort: 'max', permissionMode: 'plan', claudeLang: 'auto', answer: { style: 'custom', text: ' Court. ' }, lightView: true, tools: { mcp: { a: false, '': true }, skills: { k: 'off' } } });
  assert.deepEqual(o, { model: 'opus', effort: 'max', permissionMode: 'plan', claudeLang: 'auto', answer: { style: 'custom', text: 'Court.' }, lightView: true, tools: { mcp: { a: false }, skills: { k: 'off' } } });
  levels.applyLevel(o, { model: '', effort: null, permissionMode: '', claudeLang: '', answer: null, lightView: null, tools: {} });
  assert.deepEqual(o, {});
  assert.throws(() => levels.applyLevel({}, { effort: 'huge' }));
  assert.throws(() => levels.applyLevel({}, { permissionMode: 'god' }));
  assert.throws(() => levels.applyLevel({}, { answer: 'poem' }));
  assert.throws(() => levels.applyLevel({}, { claudeLang: 'Fr<script>' }));
  assert.throws(() => levels.applyLevel({}, { tools: { skills: { a: 'maybe' } } }));
  const s = { permissionMode: 'default' };
  levels.applyLevel(s, { permissionMode: 'plan' }, { session: true });
  assert.equal(s.permissionMode, 'default');   // a session sets its mode elsewhere
});

test('answer style: a rule in the system prompt and a note with each message, none for the standard style', () => {
  assert.equal(levels.answerPolicy(undefined), '');
  assert.equal(levels.answerPolicy({ style: 'standard' }), '');
  assert.equal(levels.answerNote({ style: 'standard' }), '');
  assert.match(levels.answerPolicy({ style: 'synthesis' }), /ASD-STE100/);
  assert.match(levels.answerPolicy({ style: 'custom', text: 'Three lines.' }), /Three lines\./);
  assert.equal(levels.answerNote({ style: 'custom', text: '' }), '');
  assert.match(levels.answerNote({ style: 'concise' }), /^<deck-setting>.*concise/);
});

test('variables: names checked, secrets kept and masked, the most specific level wins', () => {
  const { applyLevel, varsOf, envVars, masked, chainOf } = levels;
  const app = {}, org = {}, sp = {};
  applyLevel(app, { vars: [{ name: 'api_url', value: 'https://a' }, { name: 'TOKEN', value: 's3cret', secret: true }] });
  assert.deepEqual(app.vars.map(v => v.name), ['API_URL', 'TOKEN']);
  for (const bad of ['PATH', 'CLAUDE_X', 'ANTHROPIC_API_KEY', 'DATE', '1A', 'A-B']) assert.throws(() => applyLevel({}, { vars: [{ name: bad, value: 'x' }] }), /Invalid variable name/);
  // A secret sent back without its value keeps it; masked() never shows it
  applyLevel(app, { vars: [{ name: 'API_URL', value: 'https://a' }, { name: 'TOKEN', secret: true }] });
  assert.equal(app.vars[1].value, 's3cret');
  assert.deepEqual(masked(app).vars[1], { name: 'TOKEN', secret: true, set: true });
  assert.equal(JSON.stringify(masked(app)).includes('s3cret'), false);
  assert.equal(app.vars[1].value, 's3cret');   // masked() copies, the level keeps its value
  applyLevel(sp, { vars: [{ name: 'API_URL', value: 'https://space' }] });
  const env = { id: 'prod', name: 'Prod', vars: [{ name: 'API_URL', value: 'https://prod' }] };
  org.envs = [env];
  const session = { envId: 'prod' };
  const chain = chainOf(app, org, sp, session);
  assert.equal(chain[1], env);   // the environment sits just above the session
  assert.equal(varsOf(chain).get('API_URL').value, 'https://prod');
  assert.deepEqual(envVars(chain), { API_URL: 'https://prod', TOKEN: 's3cret' });
  applyLevel(sp, { vars: null });
  assert.equal(sp.vars, undefined);
});

test('environments: cleaned, ids kept, their settings and secrets kept when not sent', () => {
  const { cleanEnvs } = levels;
  const a = cleanEnvs([{ name: ' Prod ', color: 'red', confirm: true, model: 'opus', vars: [{ name: 'DB', value: 'pw', secret: true }] }, { name: '' }, { name: 'Dev', color: 'pink' }]);
  assert.equal(a.length, 2);
  assert.match(a[0].id, /^env-/);
  assert.deepEqual([a[0].name, a[0].color, a[0].confirm, a[0].model], ['Prod', 'red', true, 'opus']);
  assert.equal(a[1].color, 'gray');
  const b = cleanEnvs([{ id: a[0].id, name: 'Production', color: 'red', vars: [{ name: 'DB', secret: true }] }], a);
  assert.deepEqual([b[0].id, b[0].name, b[0].model, b[0].vars[0].value, b[0].confirm], [a[0].id, 'Production', 'opus', 'pw', undefined]);
  assert.equal(cleanEnvs([], a), undefined);
});
