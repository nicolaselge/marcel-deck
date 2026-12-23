// Tests of the presence check: the choice of the way (pure), the grants, the code, the dialog of the system.
import test from 'node:test';
import assert from 'node:assert/strict';
import { presenceMode, turnsOnBypass, createPresence, PresenceError } from '../presence.mjs';

test('the way follows what the computer has', () => {
  assert.equal(presenceMode({ os: true, code: true }), 'os');
  assert.equal(presenceMode({ os: true }), 'os');
  assert.equal(presenceMode({ code: true }), 'code');
  assert.equal(presenceMode({}), 'none');
  assert.equal(presenceMode(), 'none');
});

test('only a change to "allow everything" counts', () => {
  assert.equal(turnsOnBypass('default', 'bypassPermissions'), true);
  assert.equal(turnsOnBypass(undefined, 'bypassPermissions'), true);
  assert.equal(turnsOnBypass('bypassPermissions', 'bypassPermissions'), false);
  assert.equal(turnsOnBypass('bypassPermissions', 'plan'), false);
  assert.equal(turnsOnBypass('default', 'plan'), false);
});

test('none: the action goes on', () => {
  const p = createPresence({ mode: () => 'none' });
  assert.equal(p.require('bypass'), true);
});

test('code: asked, wrong code asked again, right code passes', () => {
  const p = createPresence({ mode: () => 'code', checkCode: c => { if (c !== '1234') throw Object.assign(new Error('Wrong code.'), { key: 'code' }); } });
  assert.throws(() => p.require('secret'), e => e instanceof PresenceError && e.status === 428 && e.mode === 'code' && !e.wrong);
  assert.throws(() => p.require('secret', { code: '0000' }), e => e.status === 428 && e.wrong === true);
  assert.equal(p.require('secret', { code: '1234' }), true);
});

test('code: too many tries are not turned into a new question', () => {
  const p = createPresence({ mode: () => 'code', checkCode: () => { throw Object.assign(new Error('Too many tries.'), { key: 'wait', status: 429 }); } });
  assert.throws(() => p.require('secret', { code: 'x' }), e => e.status === 429);
});

test('os: the system says yes, the grant works once, for its reason only', async () => {
  const lines = [];
  const p = createPresence({ mode: () => 'os', emit: l => lines.push(l) });
  assert.throws(() => p.require('bypass'), e => e.status === 428 && e.mode === 'os');
  const asking = p.confirmPresence({ reason: 'bypass', who: 'Phone' });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].reason, 'bypass'); assert.equal(lines[0].who, 'Phone');
  p.answer(lines[0].id, true);
  assert.equal(await asking, true);
  const g = p.issue('bypass');
  assert.throws(() => p.require('full', { grant: g }), e => e.status === 428);   // another reason
  assert.equal(p.require('bypass', { grant: g }), true);
  assert.throws(() => p.require('bypass', { grant: g }), e => e.status === 428);  // once
});

test('os: a no, a timeout, an unknown reason, and a second dialog at the same time are all a no', async () => {
  const lines = [];
  const p = createPresence({ mode: () => 'os', emit: l => lines.push(l), askTtl: 20 });
  const a = p.confirmPresence({ reason: 'pair' });
  assert.equal(await p.confirmPresence({ reason: 'pair' }), false, 'one at a time');
  p.answer(lines[0].id, false);
  assert.equal(await a, false);
  assert.equal(await p.confirmPresence({ reason: 'nope' }), false);
  assert.equal(await p.confirmPresence({ reason: 'secret' }), false, 'nobody answers');
});

test('a grant ends after a minute', () => {
  let t = 0;
  const p = createPresence({ mode: () => 'os', now: () => t });
  const g = p.issue('lock');
  t = 61e3;
  assert.throws(() => p.require('lock', { grant: g }), e => e.status === 428);
});
