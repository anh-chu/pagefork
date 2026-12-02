import { test } from 'node:test';
import assert from 'node:assert/strict';
import { delayFor, nextAttempt } from '../extension/lib/backoff.js';

test('delays 1,2,4,8,16,30,30s with jitter inside +-20%', () => {
  const want = [1, 2, 4, 8, 16, 30, 30].map((s) => s * 1000);
  want.forEach((base, attempt) => {
    assert.equal(delayFor(attempt, { rand: () => 0.5 }), base);
    assert.equal(delayFor(attempt, { rand: () => 0 }), Math.round(base * 0.8));
    assert.equal(delayFor(attempt, { rand: () => 1 }), Math.round(base * 1.2));
  });
});

test('reset after a connection held 10s, otherwise keep climbing', () => {
  assert.equal(nextAttempt(5, 10000), 0);
  assert.equal(nextAttempt(5, 9999), 6);
  assert.equal(nextAttempt(0, 0), 1);
});

test('after auth failure the delay stays at 30s', () => {
  for (const attempt of [0, 1, 4, 9]) assert.equal(delayFor(attempt, { slow: true, rand: () => 0.5 }), 30000);
});
