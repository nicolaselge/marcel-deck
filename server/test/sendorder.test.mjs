import test from 'node:test';
import assert from 'node:assert/strict';
import { orderedSender } from '../sendorder.mjs';

const tick = () => new Promise(r => setTimeout(r, 5));
const s = { id: 'a' };

test('a message sent during a turn goes out before the turn ends', async () => {
  const out = [];
  let endTurn;
  const send = orderedSender({ prepare: async () => {}, starting: new Map(),
    deliver: (_, text) => { out.push(text); if (text === 'one') return new Promise(r => { endTurn = r; }); } });
  const first = send(s, 'one');
  await send(s, 'two');
  assert.deepEqual(out, ['one', 'two']);
  endTurn('done');
  assert.equal(await first, 'done');
});

test('messages keep their order when the async step of the first is slower', async () => {
  const out = [];
  const send = orderedSender({ prepare: (_, text) => new Promise(r => setTimeout(r, text === 'one' ? 20 : 0)), starting: new Map(),
    deliver: (_, text) => { out.push(text); } });
  await Promise.all([send(s, 'one'), send(s, 'two')]);
  assert.deepEqual(out, ['one', 'two']);
});

test('a message waits for a turn that is still starting', async () => {
  const out = [], starting = new Map();
  let ready;
  starting.set('a', new Promise(r => { ready = r; }));
  const send = orderedSender({ prepare: async () => {}, starting, deliver: (_, text) => { out.push(text); } });
  const p = send(s, 'one');
  await tick();
  assert.deepEqual(out, []);
  starting.delete('a'); ready();
  await p;
  assert.deepEqual(out, ['one']);
});

test('an error reaches its sender and does not block the next message', async () => {
  const out = [];
  const send = orderedSender({ prepare: async () => {}, starting: new Map(),
    deliver: (_, text) => { if (text === 'bad') throw new Error('full'); out.push(text); } });
  const bad = send(s, 'bad'), good = send(s, 'good');
  await assert.rejects(bad, /full/);
  await good;
  assert.deepEqual(out, ['good']);
});
