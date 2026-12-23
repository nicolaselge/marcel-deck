// Tests of the local launch key (auth.mjs) and of the rule for approvals by a device that follows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalAuth, newLocalKey, sameSecret, cookieOf, localCookie, LOCAL_COOKIE, mayAnswer, mentionsKeyFile } from '../auth.mjs';

const req = headers => ({ headers });

test('the key is compared as a whole, and only strings match', () => {
  const key = newLocalKey();
  assert.ok(key.length >= 40);
  assert.notEqual(key, newLocalKey());
  assert.equal(sameSecret(key, key), true);
  assert.equal(sameSecret(key, key.slice(0, -1)), false);
  assert.equal(sameSecret(key, key + 'x'), false);
  assert.equal(sameSecret(key, ''), false);
  assert.equal(sameSecret(undefined, undefined), false);
  assert.equal(sameSecret(['a'], ['a']), false);
});

test('the key, or a Bearer header with it, opens a local session', () => {
  const la = createLocalAuth({ key: 'secret-key' });
  assert.equal(la.login({ k: 'wrong' }), null);
  assert.equal(la.login({}), null);
  const token = la.login({ k: 'secret-key' });
  assert.ok(token);
  assert.equal(la.valid(req({ cookie: `${LOCAL_COOKIE}=${token}` })), true);
  assert.equal(la.valid(req({ cookie: `a=b; ${LOCAL_COOKIE}=${token}; c=d` })), true);
  assert.equal(la.valid(req({ cookie: `${LOCAL_COOKIE}=nope` })), false);
  assert.equal(la.valid(req({})), false);
  assert.equal(la.valid(req({ authorization: 'Bearer secret-key' })), true);
  assert.equal(la.valid(req({ authorization: 'bearer secret-key' })), true);
  assert.equal(la.valid(req({ authorization: 'Bearer secret-ke' })), false);
  assert.equal(la.valid(req({ authorization: 'Basic secret-key' })), false);
  // The cookie of the remote session is not a local session.
  assert.equal(la.valid(req({ cookie: `deck_session=${token}` })), false);
});

test('a one-time code works once, and not after ten minutes', () => {
  let t = 1000;
  const la = createLocalAuth({ key: 'k', now: () => t });
  const a = la.once();
  assert.ok(la.login({ once: a }));
  assert.equal(la.login({ once: a }), null, 'second use');
  const b = la.once();
  t += 10 * 60e3 + 1;
  assert.equal(la.login({ once: b }), null, 'too old');
  const c = la.once();
  t += 9 * 60e3;
  assert.ok(la.login({ once: c }), 'still valid at nine minutes');
  assert.equal(la.login({ once: 'guess' }), null);
});

test('each login gives its own token, and the number of tokens is bounded', () => {
  const la = createLocalAuth({ key: 'k' });
  const first = la.login({ k: 'k' });
  assert.notEqual(first, la.login({ k: 'k' }));
  for (let i = 0; i < 60; i++) la.login({ k: 'k' });
  assert.equal(la.valid(req({ cookie: `${LOCAL_COOKIE}=${first}` })), false, 'the oldest goes first');
});

test('cookies are read by name', () => {
  assert.equal(cookieOf(req({ cookie: 'a=1; deck_local=xyz; b=2' }), 'deck_local'), 'xyz');
  assert.equal(cookieOf(req({ cookie: 'xdeck_local=1' }), 'deck_local'), null);
  assert.equal(cookieOf(req({}), 'deck_local'), null);
  assert.match(localCookie('tok'), /^deck_local=tok; Path=\/; HttpOnly; SameSite=Strict$/);
});

test('a device that follows answers a question, never an approval', () => {
  const follow = { id: 'p', access: 'follow' }, full = { id: 'q', access: 'full' }, old = { id: 'o' };
  for (const kind of ['approval', 'budget', undefined]) {
    assert.equal(mayAnswer(follow, kind), false, String(kind));
    assert.equal(mayAnswer(full, kind), true);
    assert.equal(mayAnswer(undefined, kind), true, 'the computer');
    assert.equal(mayAnswer(old, kind), true, 'a device from before the rule keeps full access');
  }
  assert.equal(mayAnswer(follow, 'question'), true);
});

test('a tool call that names the key file is spotted', () => {
  assert.equal(mentionsKeyFile({ file_path: '/Users/me/.marcel-deck/local.key' }), true);
  assert.equal(mentionsKeyFile({ command: 'cat ~/.marcel-deck/LOCAL.KEY | pbcopy' }), true);
  assert.equal(mentionsKeyFile({ pattern: 'local\\.key', path: '/tmp' }), true);
  assert.equal(mentionsKeyFile({ command: 'ls -la' }), false);
  assert.equal(mentionsKeyFile(undefined), false);
});
