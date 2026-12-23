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
