import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOUR, sinceWednesday, skip } from '../src/clock.ts';

test('goes back to the latest Wednesday at 15:00 UTC', () => {
  const latest = (now: string) => new Date(Date.parse(now) - sinceWednesday(Date.parse(now))).toISOString();
  assert.equal(latest('2026-12-29T12:00:00Z'), '2026-12-23T15:00:00.000Z');
  assert.equal(latest('2026-12-30T14:59:59Z'), '2026-12-23T15:00:00.000Z');
  assert.equal(latest('2026-12-30T15:00:00Z'), '2026-12-30T15:00:00.000Z');
  assert.equal(latest('2027-01-01T00:00:00Z'), '2026-12-30T15:00:00.000Z');
});

test('sets every clock in the page, and can move it forward', () => {
  assert.equal(new Date().getUTCDay(), 3);
  assert.equal(new Date(Date.now()).getUTCHours(), 15);
  assert.equal(new Date('2026-01-02T03:04:05Z').getUTCDate(), 2, 'a given date is left alone');
  skip(26 * HOUR);
  assert.equal(new Date().getUTCDay(), 4);
  assert.ok(new Date() instanceof Date);
});
