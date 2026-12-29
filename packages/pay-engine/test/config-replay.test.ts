import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { calculateRun, compareToExpected, parseProjectConfig, ProjectConfigError, type ProjectConfigFile } from '../src/index.ts';
import { input, task } from './helpers.ts';

const valid = (): ProjectConfigFile => ({
  id: 'delta',
  name: 'Delta',
  work: 'Long-form writing',
  lead: 'Project lead',
  payTerms: [
    { id: 'delta-2026-01', effectiveFrom: '2026-01-01T00:00:00Z', effectiveTo: '2026-12-01T00:00:00Z', model: { type: 'hybrid', guaranteed: '90', hourly: '40' } },
    { id: 'delta-2026-12', effectiveFrom: '2026-12-01T00:00:00Z', model: { type: 'hybrid', guaranteed: '100.00', hourly: '40.00' } },
  ],
  review: { autoApproveScore: 90, spotCheckPercent: 5, escalateAfterDays: 14 },
  tracking: { screenshotWindowMinutes: 5, screenshotRetentionDays: 90 },
  signedOff: { by: null, date: null },
});

describe('project config', () => {
  test('converts finance-entered pay terms to exact rate versions', () => {
    const p = parseProjectConfig(valid());
    assert.equal(p.signedOff, false);
    assert.deepEqual(p.rates[1], { id: 'delta-2026-12', projectId: 'delta', model: { type: 'hybrid', guaranteedCents: 10000, hourlyCents: 4000 }, effectiveFrom: '2026-12-01T00:00:00Z' });
  });

  test('reports every problem in one error', () => {
    const c = valid() as unknown as Record<string, unknown>;
    const terms = (c.payTerms as ProjectConfigFile['payTerms']);
    delete terms[0]!.effectiveTo; // now overlaps the next version
    terms[1]!.model = { type: 'hourly', hourly: '22.505' };
    c.tracking = { screenshotWindowMinutes: 10, screenshotRetentionDays: 90 };
    c.signedOff = { by: 'Finance', date: null };
    assert.throws(
      () => parseProjectConfig(c, 'delta.json'),
      (e: unknown) => {
        assert.ok(e instanceof ProjectConfigError);
        assert.equal(e.problems.length, 3, e.problems.join('\n'));
        assert.ok(e.problems.some((p) => p.includes('22.505')));
        assert.ok(e.problems.some((p) => p.includes('at least one screenshot every 5 minutes')));
        assert.ok(e.problems.some((p) => p.includes('both "by" and "date"')));
        return true;
      },
    );
  });

  test('catches overlapping pay terms', () => {
    const c = valid();
    delete c.payTerms[0]!.effectiveTo;
    assert.throws(() => parseProjectConfig(c), /overlap/);
  });
});

describe('replay against manually checked totals', () => {
  test('matches when every contractor agrees to the cent', () => {
    const r = calculateRun(input({ tasks: [task({ projectId: 'atlas', contractorId: 'C-1' })] }));
    assert.equal(compareToExpected(r, { 'C-1': 2200 }).matches, true);
  });

  test('lists each difference, including contractors only one side has', () => {
    const r = calculateRun(input({ tasks: [task({ projectId: 'atlas', contractorId: 'C-1' })] }));
    const report = compareToExpected(r, { 'C-1': 2000, 'C-9': 500 });
    assert.equal(report.matches, false);
    assert.deepEqual(report.diffs, [
      { contractorId: 'C-1', engineCents: 2200, expectedCents: 2000, diffCents: 200 },
      { contractorId: 'C-9', engineCents: 0, expectedCents: 500, diffCents: -500 },
    ]);
  });
});
