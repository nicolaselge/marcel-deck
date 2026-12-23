import test from 'node:test';
import assert from 'node:assert/strict';
import { effectiveLevel, privacyLowers, openMinutes, allowTokens, allowSet, allowedView, addStats, fromOf, lowers } from '../privacy/session.mjs';
import { rehydrate, createVault } from '../privacy/index.mjs';
import * as levels from '../levels.mjs';

test('the level comes from the most specific setting; unset means open', () => {
  assert.equal(effectiveLevel([{}, {}], {}).effective, 'open');
  const chain = levels.chainOf({ privacy: 'discreet' }, { privacy: 'protected' }, null, {});
  const e = effectiveLevel(chain, {});
  assert.deepEqual([e.level, e.effective, e.at], ['protected', 'protected', 1]);
  assert.equal(effectiveLevel([{ privacy: 'nonsense' }], {}).level, 'open');
});

test('the floor of a vault session holds whatever the settings say', () => {
  const e = effectiveLevel([{ privacy: 'open' }], { privacyFloor: 'vault' });
  assert.deepEqual([e.level, e.effective, e.floor], ['vault', 'vault', 'vault']);
});

test('an opening makes a protected session discreet until it ends, never a vault', () => {
  const s = { privacyOpenUntil: 1000 };
  assert.equal(effectiveLevel([{ privacy: 'protected' }], s, 500).effective, 'discreet');
  assert.equal(effectiveLevel([{ privacy: 'protected' }], s, 500).openUntil, 1000);
  assert.equal(effectiveLevel([{ privacy: 'protected' }], s, 1000).effective, 'protected');
  assert.equal(effectiveLevel([{ privacy: 'vault' }], s, 500).effective, 'vault');
  assert.equal(effectiveLevel([{ privacy: 'protected' }], { ...s, privacyFloor: 'vault' }, 500).effective, 'vault');
  assert.equal(effectiveLevel([{ privacy: 'discreet' }], s, 500).openUntil, 0);
});

test('lowering is found at any level of the chain', () => {
  const app = { privacy: 'protected' }, org = {}, sp = { privacy: 'vault' }, s = {};
  const chain = levels.chainOf(app, org, sp, s);
  assert.equal(privacyLowers([app], 0, { privacy: 'open' }), true);
  assert.equal(privacyLowers([app], 0, { privacy: 'discreet' }), true);
  assert.equal(privacyLowers([app], 0, { privacy: 'vault' }), false);
  assert.equal(privacyLowers([app], 0, { privacy: 'protected' }), false);
  assert.equal(privacyLowers([app], 0, { model: 'x' }), false);
  // the organization inherits 'protected': setting 'open' there lowers; the space clearing its own 'vault' lowers to 'protected'
  // chain: session 0, space 1 ('vault'), organization 2, app 3
  assert.equal(privacyLowers(chain, 1, { privacy: '' }), true);
  assert.equal(privacyLowers(chain, 1, { privacy: null }), true);
  assert.equal(privacyLowers(chain, 2, { privacy: 'open' }), true);
  assert.equal(privacyLowers(chain, 2, { privacy: 'vault' }), false);
  assert.equal(privacyLowers(chain, 2, { privacy: '' }), false);
  // a session with its own 'open' that goes back to inherit rises
  assert.equal(privacyLowers([{ privacy: 'open' }, { privacy: 'protected' }], 0, { privacy: '' }), false);
  assert.equal(lowers('vault', 'protected'), true);
});

test('the key privacy is validated by applyLevel', () => {
  const o = {};
  levels.applyLevel(o, { privacy: 'vault' });
  assert.equal(o.privacy, 'vault');
  levels.applyLevel(o, { privacy: '' });
  assert.equal('privacy' in o, false);
  assert.throws(() => levels.applyLevel({}, { privacy: 'secret' }));
});

test('an opening lasts 15 minutes by default, 1 to 120', () => {
  assert.equal(openMinutes(undefined), 15);
  assert.equal(openMinutes(0), 15);
  assert.equal(openMinutes(5), 5);
  assert.equal(openMinutes(9999), 120);
  assert.equal(openMinutes('30'), 30);
});

test('allow-list: only allowed tokens are unmasked', () => {
  const vault = createVault();
  const t1 = vault.tokenFor('email', 'jean@example.com'), t2 = vault.tokenFor('email', 'marie@example.org');
  const s = {};
  const allow = allowTokens(s, [t1, 42]);
  assert.deepEqual(s.privacyAllow, [t1]);
  assert.ok(allowSet(s).has(t1));
  const view = allowedView(vault, allow);
  assert.equal(rehydrate(`${t1} and ${t2}`, view), `jean@example.com and ${t2}`);
  assert.equal(rehydrate(t1, allowedView(vault, new Set())), t1);
});

test('stats add up by kind', () => {
  const s = {};
  addStats(s, { email: 2 }); addStats(s, { email: 1, iban: 1 }); addStats(s, {});
  assert.deepEqual(s.privacyStats, { count: 4, byKind: { email: 3, iban: 1 } });
});

test('fromOf names the level that gave the value', () => {
  const app = {}, org = {}, sp = {}, s = {}, env = {};
  const chain = [s, env, sp, org, app];
  const who = { session: s, space: sp, org, app };
  assert.deepEqual([0, 1, 2, 3, 4].map(i => fromOf(chain, i, who)), ['session', 'org', 'space', 'org', 'app']);
  assert.equal(fromOf(chain, -1, who), 'app');
});
