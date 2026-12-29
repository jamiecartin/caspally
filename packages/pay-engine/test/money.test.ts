import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyBps, formatUsd, parseUsd, prorate } from '../src/index.ts';

test('parseUsd converts finance amounts to exact cents', () => {
  assert.equal(parseUsd('22'), 2200);
  assert.equal(parseUsd('22.5'), 2250);
  assert.equal(parseUsd('22.50'), 2250);
  assert.equal(parseUsd('0.07'), 7);
  assert.equal(parseUsd(' 1000.01 '), 100001);
});

test('parseUsd rejects anything that is not a plain USD amount', () => {
  for (const bad of ['', '-5', '22.505', '$22', '1,000', 'abc', '22.']) {
    assert.throws(() => parseUsd(bad), /not a valid USD amount/, bad);
  }
});

test('prorate rounds half up to a whole cent', () => {
  assert.equal(prorate(2200, 23400, 3600), 14300); // 6.5 h × $22
  assert.equal(prorate(4000, 1, 3600), 1); // 1.11¢ → 1¢
  assert.equal(prorate(4500, 1, 3600), 1); // 1.25¢ → 1¢
  assert.equal(prorate(1800, 1, 3600), 1); // 0.5¢ → 1¢ (half up)
  assert.equal(prorate(100, 1, 200), 1); // exactly 0.5 → 1
});

test('applyBps applies basis points', () => {
  assert.equal(applyBps(10000, 2500), 2500);
  assert.equal(applyBps(333, 1000), 33);
  assert.equal(applyBps(335, 1000), 34);
});

test('formatUsd prints dollars with thousands separators', () => {
  assert.equal(formatUsd(14300), '$143.00');
  assert.equal(formatUsd(123456789), '$1,234,567.89');
  assert.equal(formatUsd(5), '$0.05');
  assert.equal(formatUsd(-250), '-$2.50');
});
