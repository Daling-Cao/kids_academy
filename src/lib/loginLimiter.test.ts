import test from 'node:test';
import assert from 'node:assert/strict';
import { createLoginLimiter } from './loginLimiter.ts';

function clock() {
  let t = 1_000_000;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

test('an account is blocked after too many failures and opens again after the window', () => {
  const c = clock();
  const l = createLoginLimiter({ windowMs: 60_000, maxPerAccount: 3, maxPerAddress: 100, now: c.now });
  for (let i = 0; i < 3; i++) {
    assert.equal(l.blockedFor('1.1.1.1', 'anna'), 0);
    l.fail('1.1.1.1', 'anna');
    c.advance(1000);
  }
  assert.ok(l.blockedFor('1.1.1.1', 'anna') > 0);
  assert.ok(l.blockedFor('2.2.2.2', 'anna') > 0, 'another address does not help');
  assert.equal(l.blockedFor('1.1.1.1', 'ben'), 0, 'other accounts are not affected');
  c.advance(58_000); // the first failure ages out
  assert.equal(l.blockedFor('1.1.1.1', 'anna'), 0);
});

test('a correct login clears the account count', () => {
  const c = clock();
  const l = createLoginLimiter({ maxPerAccount: 2, now: c.now });
  l.fail('ip', 'anna');
  l.succeed('anna');
  l.fail('ip', 'anna');
  assert.equal(l.blockedFor('ip', 'anna'), 0);
});

test('one address is blocked after many failures across accounts', () => {
  const c = clock();
  const l = createLoginLimiter({ maxPerAccount: 100, maxPerAddress: 5, now: c.now });
  for (let i = 0; i < 5; i++) l.fail('9.9.9.9', `user${i}`);
  assert.ok(l.blockedFor('9.9.9.9', 'someone') > 0);
  assert.equal(l.blockedFor('8.8.8.8', 'someone'), 0);
});
