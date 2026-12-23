import test from 'node:test';
import assert from 'node:assert/strict';
import { createLock, hotp, stepOf, base32, unbase32, totpStep } from '../lock.mjs';

const SECRET = base32(Buffer.from('12345678901234567890'));   // the key of RFC 6238

function rig(start = {}, os = false) {
  let cfg = start, t = 1_000_000_000_000;
  const lock = createLock({ get: () => cfg, save: c => { cfg = c; }, now: () => t, os });
  return { lock, cfg: () => cfg, wait: ms => { t += ms; }, now: () => t };
}

test('TOTP gives the codes of RFC 6238', () => {
  assert.equal(SECRET, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.equal(unbase32(SECRET).toString(), '12345678901234567890');
  assert.equal(hotp(SECRET, stepOf(59e3)), '287082');
  assert.equal(hotp(SECRET, stepOf(1111111109e3)), '081804');
  assert.equal(hotp(SECRET, stepOf(20000000000e3)), '353130');
  assert.equal(totpStep(SECRET, '287082', 59e3), 1);
  assert.equal(totpStep(SECRET, '287082', 89e3), 1);     // one step late still passes
  assert.equal(totpStep(SECRET, '287082', 150e3), -1);
});

test('the lock cannot be turned on without a code', () => {
  const r = rig();
  assert.throws(() => r.lock.settings({ on: true }), /code first/);
  assert.equal(r.lock.lock(), false);
});

test('code: too short is refused, the right one unlocks, the wrong one does not', () => {
  const r = rig();
  assert.throws(() => r.lock.setCode({ code: '12' }), /4 to 64/);
  r.lock.setCode({ code: '2468' });
  assert.equal(r.cfg().code.hash.length > 20, true);
  assert.equal(JSON.stringify(r.cfg()).includes('2468'), false);   // only a hash is kept
  r.lock.settings({ on: true });
  assert.equal(r.lock.lock(), true);
  assert.equal(r.lock.status().locked, true);
  assert.throws(() => r.lock.unlock({ code: '0000' }), /Wrong code/);
  assert.equal(r.lock.unlock({ code: '2468' }).locked, false);
  // Changing the code asks for the old one
  assert.throws(() => r.lock.setCode({ code: '1357', old: 'nope' }), /Wrong code/);
  r.lock.setCode({ code: '1357', old: '2468' });
  r.lock.lock();
  assert.equal(r.lock.unlock({ code: '1357' }).locked, false);
});

test('five wrong codes block the next tries for a while', () => {
  const r = rig();
  r.lock.setCode({ code: '2468' }); r.lock.settings({ on: true }); r.lock.lock();
  for (let i = 0; i < 5; i++) assert.throws(() => r.lock.unlock({ code: 'bad' }), /Wrong code/);
  assert.throws(() => r.lock.unlock({ code: '2468' }), /Too many tries/);
  r.wait(31e3);
  assert.equal(r.lock.unlock({ code: '2468' }).locked, false);
});

test('the system unlocks only when a desktop app runs the server', () => {
  const r = rig({}, false);
  r.lock.setCode({ code: '2468' }); r.lock.settings({ on: true }); r.lock.lock();
  assert.throws(() => r.lock.unlock({ os: true }), /Wrong code/);
  const d = rig({}, true);
  d.lock.setCode({ code: '2468' }); d.lock.settings({ on: true }); d.lock.lock();
  assert.equal(d.lock.unlock({ os: true }).locked, false);
});

test('idle time closes the lock; activity keeps it open', () => {
  const r = rig();
  r.lock.setCode({ code: '2468' }); r.lock.settings({ on: true, idleMin: 5 });
  r.wait(4 * 60e3); r.lock.active(); r.wait(4 * 60e3); r.lock.tick();
  assert.equal(r.lock.status().locked, false);
  r.wait(60e3); r.lock.tick();
  assert.equal(r.lock.status().locked, true);
  assert.throws(() => r.lock.settings({ idleMin: 7 }), /Unknown/);
});

test('second factor: asked at opening, each code once, backup codes spent', () => {
  const r = rig();
  r.lock.setCode({ code: '2468' }); r.lock.settings({ on: true, onOpen: true });
  const { secret } = r.lock.totpStart();
  assert.throws(() => r.lock.totpConfirm({ otp: '000000' }), /Wrong code/);
  const done = r.lock.totpConfirm({ otp: hotp(secret, stepOf(r.now())) });
  assert.equal(done.backupCodes.length, 8);
  assert.match(done.backupCodes[0], /^[a-z2-9]{5}-[a-z2-9]{5}$/);
  // The application opens again: a new lock on the same settings.
  const saved = r.cfg();
  let cfg = saved, t = r.now() + 60e3;
  const again = createLock({ get: () => cfg, save: c => { cfg = c; }, now: () => t });
  assert.deepEqual([again.status().locked, again.status().needOtp], [true, true]);
  assert.throws(() => again.unlock({ code: '2468' }), /Wrong code/);                  // no second factor
  assert.throws(() => again.unlock({ code: '2468', otp: hotp(secret, stepOf(t) - 2) }), /Wrong code/);   // the step was used at confirm
  assert.equal(again.unlock({ code: '2468', otp: done.backupCodes[0] }).locked, false);
  assert.equal(cfg.totp.backups.length, 7);
  // A lock after idle asks the code only
  again.lock();
  assert.equal(again.status().needOtp, false);
  assert.equal(again.unlock({ code: '2468' }).locked, false);
  // Pairing a device asks the second factor
  assert.throws(() => again.pairing({ otp: '' }), /Wrong code/);
  assert.equal(again.pairing({ otp: hotp(secret, stepOf(t) + 1) }), true);
  assert.throws(() => again.pairing({ otp: hotp(secret, stepOf(t) + 1) }), /Wrong code/);   // not twice
});

test('turning the lock off needs the code and forgets the secrets', () => {
  const r = rig();
  r.lock.setCode({ code: '2468' }); r.lock.settings({ on: true, idleMin: 15 });
  assert.throws(() => r.lock.turnOff({ code: 'x' }), /Wrong code/);
  r.lock.turnOff({ code: '2468' });
  assert.equal(r.cfg().code, undefined);
  assert.equal(r.cfg().idleMin, 15);
  assert.equal(r.lock.lock(), false);
});
