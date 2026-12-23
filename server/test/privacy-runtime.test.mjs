// Tests of the privacy layer of the server (privacy/runtime.mjs) with fake dependencies: texts that go to Claude, the vault level,
// the reveal tool, the data_write card, the scripts of commands, the options of the query, a conversation that started in the open.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { createPrivacy } from '../privacy/runtime.mjs';
import { WITHHELD_TEXT } from '../privacy/hooks.mjs';
import { DEFAULT_DOMAINS } from '../privacy/guard.mjs';

const EMAIL = 'jean.dupont@acme.fr';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-rt-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const mem = new Map();
const secrets = { peek: k => mem.get(k), get: async k => mem.get(k), set: async (k, v) => { mem.set(k, v); }, del: async k => { mem.delete(k); } };
const noVision = { available: () => false, redactImage: async () => { throw new Error('no'); }, analyze: async () => ({}) };

/** A privacy layer on a temporary folder. `org`: { allowedDomains }, `sources`: the declared sources, `ask`: the answer of a card. */
function make({ sources = [], org = {}, ask = async () => 'once', sessions = new Map() } = {}) {
  const events = [], cards = [];
  const priv = createPrivacy({
    dataDir: path.join(tmp, `d${Math.random().toString(36).slice(2, 8)}`), secrets, sessions, vision: noVision,
    chainOf: s => [s], whoOf: s => ({ session: s }), sourcesFor: () => sources, saveSessions() {}, broadcast: m => events.push(m), port: () => 4000,
    askCard: async (s, ev) => { cards.push(ev); return ask(s, ev); }, askApproval: async () => true, presenceMode: () => 'none', configDirOf: () => null, log() {},
    uploadDir: s => path.join(tmp, 'uploads', s.id), domainsFor: () => org.allowedDomains || [],
  });
  return { priv, events, cards };
}
const session = (extra = {}) => ({ id: `s${Math.random().toString(36).slice(2, 8)}`, cwd: tmp, ...extra });
const tokenOf = (priv, s, kind, value) => priv.vaultOf(s).tokenFor(kind, value);
const post = (priv, s, tool, response) => priv.hooks(s).PostToolUse[0].hooks[0]({ hook_event_name: 'PostToolUse', tool_name: tool, tool_use_id: 't1', tool_input: {}, tool_response: response });
const pre = (priv, s, input, opts = {}) => priv.hooks(s, opts).PreToolUse[0].hooks[0]({ hook_event_name: 'PreToolUse', tool_use_id: 't1', ...input }, 't1', {});

// ---------- 5. what goes to Claude outside a tool output ----------

test('a title, a context, a variable or an answer is masked at protected and above, and left as it is below', () => {
  const text = `Call ${EMAIL} about the invoice`;
  for (const level of ['open', 'discreet']) { const { priv } = make(); assert.equal(priv.forClaude(session({ privacy: level }), text), text); }
  for (const level of ['protected', 'vault']) {
    const { priv } = make(), s = session({ privacy: level });
    const out = priv.forClaude(s, text);
    assert.ok(!out.includes(EMAIL) && /personne\d+@masque\.invalid/.test(out), level);
    // any value: an object of answers keeps its keys and masks its strings
    assert.deepEqual(Object.keys(priv.forClaude(s, { 'Which one?': EMAIL })), ['Which one?']);
    assert.ok(!JSON.stringify(priv.forClaude(s, { 'Which one?': EMAIL })).includes(EMAIL));
  }
  const { priv } = make(), s = session({ privacy: 'protected' });
  assert.equal(priv.forClaude(s, ''), '');
  assert.equal(priv.forClaude(s, undefined), undefined);
});

test('what the user let through is let through at protected, never in a vault', () => {
  const { priv } = make(), s = session({ privacy: 'protected' });
  const tok = tokenOf(priv, s, 'email', EMAIL);
  s.privacyAllow = [tok];
  assert.equal(priv.forClaude(s, `x ${EMAIL}`), `x ${EMAIL}`);
  assert.ok(!priv.forClaude(s, `x ${EMAIL}`, { allow: false }).includes(EMAIL), 'ask_model: no allow-list');
  s.privacy = 'vault';
  assert.ok(!priv.forClaude(s, `x ${EMAIL}`).includes(EMAIL));
});

test('a message in the queue is masked now and again when it is sent, at the level of that moment', () => {
  const { priv } = make(), s = session({ privacy: 'open' });
  assert.equal(priv.maskQueued(s, `to ${EMAIL}`), `to ${EMAIL}`);
  s.privacy = 'protected';
  assert.ok(!priv.userText(s, `to ${EMAIL}`).includes(EMAIL), 'the level rose while it waited');
  assert.ok(!priv.maskQueued(s, `to ${EMAIL}`).includes(EMAIL));
  const twice = priv.userText(s, priv.maskQueued(s, `to ${EMAIL}`));
  assert.ok(!twice.includes(EMAIL) && /personne\d+@masque\.invalid/.test(twice), 'a token stays a token');
});

test('ask_model: the text is masked without the allow-list, and a vault sends nothing', () => {
  const { priv } = make(), s = session({ privacy: 'protected' });
  s.privacyAllow = [tokenOf(priv, s, 'email', EMAIL)];
  assert.ok(!priv.forExternal(s, `ask about ${EMAIL}`).includes(EMAIL));
  assert.equal(priv.forExternal(session({ privacy: 'open' }), `x ${EMAIL}`), `x ${EMAIL}`);
  assert.throws(() => priv.forExternal(session({ privacy: 'vault' }), 'x'), /vault/);
});

// ---------- 4. a vault forgets what was revealed ----------

test('reaching a vault clears what the user let through and what waits to be told; the reveal tool checks again when the card is answered', async () => {
  const { priv } = make(), s = session({ privacy: 'protected' });
  const tok = tokenOf(priv, s, 'email', EMAIL);
  priv.userReveal(s, [tok]);
  assert.deepEqual(s.privacyAllow, [tok]);
  s.privacy = 'vault';
  priv.sync([s]);
  assert.equal(s.privacyAllow, undefined);
  assert.equal(priv.takeNote(s), '');
  // the card waits; the level rises; the answer 'session' shows nothing
  const s2 = session({ privacy: 'protected' });
  let release;
  const { priv: p2 } = make({ ask: () => new Promise(r => { release = r; }) });
  const reveal = tools(p2, s2).reveal;
  const t2 = tokenOf(p2, s2, 'email', EMAIL);
  const pending = reveal.handler({ tokens: [t2], reason: 'needed' }, {});
  s2.privacy = 'vault';
  release('session');
  const res = await pending;
  assert.equal(res.isError, true);
  assert.ok(!JSON.stringify(res).includes(EMAIL));
  assert.equal(s2.privacyAllow, undefined);
});

function tools(priv, s) {
  const out = {};
  const tool = (name, description, schema, handler) => { out[name] = { name, handler, schema }; return out[name]; };
  priv.tools(s, { tool, z, toolText: text => ({ content: [{ type: 'text', text }] }) });
  return out;
}

// ---------- 7. data_write ----------

test('data_write: the card and the log carry the tokenised statement; this computer fetches the real one while the card waits', async () => {
  const db = path.join(tmp, 'w.sqlite');
  const d = new DatabaseSync(db); d.exec(`CREATE TABLE customers (id INTEGER, email TEXT); INSERT INTO customers VALUES (1, '${EMAIL}');`); d.close();
  const source = { id: 'a1', name: 'shop', type: 'sqlite', file: db };
  let seen, release;
  const { priv, cards } = make({ sources: [source], ask: (s, ev) => new Promise(r => { seen = { ev, real: priv.writeSql(s.id, ev.id), other: priv.writeSql('other', ev.id) }; release = r; }) });
  const s = session({ privacy: 'protected' });
  const tok = tokenOf(priv, s, 'email', EMAIL);
  const t = tools(priv, s);
  const call = t.data_write.handler({ source: 'shop', sql: `UPDATE customers SET email = 'x@y.fr' WHERE email = '${tok}'` }, {});
  await new Promise(r => setTimeout(r, 200));
  assert.ok(seen, 'the card was asked');
  assert.ok(!seen.ev.sql.includes(EMAIL) && seen.ev.sql.includes(tok), 'the event holds the tokens');
  assert.ok(seen.real.includes(EMAIL) && !seen.real.includes(tok), 'this computer holds the real statement');
  assert.equal(seen.other, undefined, 'only for its own session');
  assert.ok(!JSON.stringify(cards).includes(EMAIL));
  release('once');
  const res = await call;
  assert.ok(!res.isError, JSON.stringify(res));
  assert.equal(priv.writeSql(s.id, seen.ev.id), undefined, 'gone after the answer');
  const check = new DatabaseSync(db); assert.equal(check.prepare('SELECT email FROM customers').get().email, 'x@y.fr', 'the statement ran with the real value'); check.close();
  // the log keeps the tokens too (cleanEvent does not exempt the card)
  const logged = priv.cleanEvent(s, { kind: 'data_write', id: 'z', source: 'shop', sql: `... '${EMAIL}'` });
  assert.ok(!JSON.stringify(logged).includes(EMAIL));
  priv.close();
});

test('data_query puts the real values back itself: the tool gets tokens', async () => {
  const db = path.join(tmp, 'q.sqlite');
  const d = new DatabaseSync(db); d.exec(`CREATE TABLE customers (id INTEGER, email TEXT); INSERT INTO customers VALUES (1, '${EMAIL}'), (2, 'x@y.fr');`); d.close();
  const { priv } = make({ sources: [{ id: 'q1', name: 'shop', type: 'sqlite', file: db }] });
  const s = session({ privacy: 'protected' });
  const tok = tokenOf(priv, s, 'email', EMAIL);
  const res = await tools(priv, s).data_query.handler({ source: 'shop', sql: `SELECT id FROM customers WHERE email = '${tok}'` }, {});
  assert.ok(!res.isError, JSON.stringify(res));
  assert.deepEqual(JSON.parse(res.content[0].text).rows, [[1]]);
  priv.close();
});

// ---------- 10. scripts of commands ----------

test('a Bash command is written to a script that the hook deletes when the call ends; the approval card shows the command with tokens', async () => {
  const { priv } = make(), s = session({ privacy: 'protected' });
  const tok = tokenOf(priv, s, 'email', EMAIL);
  const r = await pre(priv, s, { tool_name: 'Bash', tool_input: { command: `grep ${tok} data.csv` } }, { sandboxed: true });
  const cmd = r.hookSpecificOutput.updatedInput.command;
  assert.match(cmd, /^bash '.+\/privacy\/run\/.+\/t1\.sh'$/);
  const file = /'(.+)'/.exec(cmd)[1];
  assert.match(fs.readFileSync(file, 'utf8'), /grep jean\.dupont@acme\.fr data\.csv/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(priv.shownInput('Bash', { command: cmd }).command, `grep ${tok} data.csv`);
  assert.equal(priv.shownInput('Bash', { command: 'ls' }).command, 'ls');
  // the output of the call: masked, and the script is gone
  const out = await post(priv, s, 'Bash', { stdout: `${EMAIL}\n[exit 0]\n`, stderr: '' });
  assert.ok(!JSON.stringify(out).includes(EMAIL));
  assert.equal(fs.existsSync(file), false);
  assert.equal(priv.shownInput('Bash', { command: cmd }).command, cmd, 'forgotten');
  // a failed call (PostToolUseFailure) removes the script too
  const r2 = await pre(priv, s, { tool_name: 'Bash', tool_input: { command: 'false' } }, { sandboxed: true });
  const f2 = /'(.+)'/.exec(r2.hookSpecificOutput.updatedInput.command)[1];
  assert.ok(fs.existsSync(f2));
  await priv.hooks(s).PostToolUseFailure[0].hooks[0]({ tool_use_id: 't1' });
  assert.equal(fs.existsSync(f2), false);
  // the end of a turn leaves no script
  const r3 = await pre(priv, s, { tool_name: 'Bash', tool_input: { command: 'sleep 1' } }, { sandboxed: true });
  const f3 = /'(.+)'/.exec(r3.hookSpecificOutput.updatedInput.command)[1];
  priv.endTurn(s);
  assert.equal(fs.existsSync(f3), false);
});

test('the hook of a session that rose to protected while its query runs without the sandbox refuses commands', async () => {
  const { priv } = make(), s = session({ privacy: 'protected' });
  const r = await pre(priv, s, { tool_name: 'Bash', tool_input: { command: 'ls' } }, { sandboxed: false });
  assert.equal(r.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(r.hookSpecificOutput.permissionDecisionReason, /Retry next turn/);
});

// ---------- 12. fail closed ----------

test('a data source whose values are not loaded withholds the outputs', async () => {
  const { priv } = make({ sources: [{ id: 'gone', name: 'x', type: 'csv', file: path.join(tmp, 'missing.csv') }] });
  const s = session({ privacy: 'protected' });
  const r = await post(priv, s, 'Bash', { stdout: 'all good', stderr: '' });
  assert.equal(r.hookSpecificOutput.updatedToolOutput, WITHHELD_TEXT);
  priv.close();
  const { priv: p2 } = make();   // no source: nothing to wait for
  assert.deepEqual(await post(p2, session({ privacy: 'protected' }), 'Bash', { stdout: 'all good' }), {});
});

// ---------- options of the query ----------

test('options of the query: sandbox with the hosts, the folders it may read, and the tools that are off', () => {
  const { priv } = make({ org: { allowedDomains: ['api.example.org'] } });
  const s = session({ privacy: 'protected' });
  const o = priv.queryOptions(s);
  assert.deepEqual(o.sandbox.network.allowedDomains, [...DEFAULT_DOMAINS, 'api.example.org']);
  assert.equal(o.sandbox.network.strictAllowlist, true);
  assert.ok(o.sandbox.filesystem.allowRead.some(p => p.endsWith(path.join('uploads', s.id))), 'the uploads of the session');
  assert.ok(o.sandbox.filesystem.allowRead.some(p => p.endsWith(path.join('privacy', 'run', s.id))), 'its scripts');
  assert.ok(o.disallowedTools.includes('mcp__deck__terminal_run') && !o.disallowedTools.includes('mcp__deck__reveal'));
  assert.ok(o.directories[0].endsWith(path.join('privacy', 'links', s.id)));
  assert.ok(priv.queryOptions(session({ privacy: 'vault' })).disallowedTools.includes('mcp__deck__reveal'));
  for (const level of ['open', 'discreet']) { const x = priv.queryOptions(session({ privacy: level })); assert.equal(x.sandbox, undefined); assert.equal(x.disallowedTools, undefined); }
  // the query restarts when the hosts change
  const { priv: p2 } = make({ org: { allowedDomains: ['other.example.org'] } });
  assert.notEqual(priv.signature(s), p2.signature(s));
});

// ---------- 6. a conversation that started in the open ----------

test('a conversation that started below protected is not resumed once the level rose', () => {
  const { priv, } = make();
  const s = session({ privacy: 'open', sdkSessionId: 'abc' });
  assert.equal(priv.needsFresh(s), false);
  priv.noteStart(s);                      // a turn ran in the open
  assert.equal(s.convRaw, true);
  assert.equal(priv.needsFresh(s), false, 'still open');
  s.privacy = 'protected';
  assert.equal(priv.needsFresh(s), true);
  priv.markFresh(s);
  assert.equal(s.sdkSessionId, null); assert.equal(s.convRaw, undefined); assert.equal(s.privacyFresh, true);
  assert.ok(priv.journal.read(s.id).some(e => e.type === 'fresh'));
  assert.equal(priv.needsFresh(s), false);
  // a conversation that started protected stays
  const t = session({ privacy: 'protected', sdkSessionId: 'def' });
  priv.noteStart(t);
  assert.equal(priv.needsFresh(t), false);
  // an opening (discreet for a while) puts real content in the conversation
  const u = session({ privacy: 'protected', sdkSessionId: 'ghi', privacyOpenUntil: Date.now() + 60e3 });
  priv.noteStart(u);
  assert.equal(u.convRaw, true);
  delete u.privacyOpenUntil;
  assert.equal(priv.needsFresh(u), true);
});

test('an imported event is cleaned like any other at protected', () => {
  const { priv } = make(), s = session({ privacy: 'protected' });
  const e = priv.cleanEvent(s, { kind: 'user', text: `mail ${EMAIL}` });
  assert.ok(!JSON.stringify(e).includes(EMAIL));
  assert.equal(priv.cleanEvent(session({ privacy: 'open' }), { kind: 'user', text: EMAIL }).text, EMAIL);
});
