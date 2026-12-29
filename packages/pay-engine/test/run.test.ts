import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { calculateRun, RunInputError, type RunResult } from '../src/index.ts';
import { contractor, input, task } from './helpers.ts';

const totalFor = (r: RunResult, id: string): number => r.payments.find((p) => p.contractorId === id)?.totalCents ?? 0;

describe('pay models', () => {
  test('hourly: approved hours × rate; rejected pays nothing', () => {
    const approved = task({ projectId: 'atlas', contractorId: 'C-1', trackedSeconds: 6.5 * 3600 });
    const rejected = task({ projectId: 'atlas', contractorId: 'C-1', status: 'rejected' });
    const r = calculateRun(input({ tasks: [approved, rejected] }));
    assert.equal(totalFor(r, 'C-1'), 14300);
    assert.deepEqual(r.settledTaskIds.sort(), [approved.id, rejected.id].sort(), 'both reviewed tasks are settled');
    assert.equal(r.payments[0]?.lines[0]?.detail, '6h 30m × $22.00/hr');
  });

  test('auto-approved tasks are paid like approved ones', () => {
    const t = task({ projectId: 'atlas', contractorId: 'C-1', status: 'auto_approved' });
    assert.equal(totalFor(calculateRun(input({ tasks: [t] })), 'C-1'), 2200);
  });

  test('per task: fixed amount per approved task regardless of hours', () => {
    const tasks = [
      task({ projectId: 'cedar', contractorId: 'C-1', trackedSeconds: 600 }),
      task({ projectId: 'cedar', contractorId: 'C-1', trackedSeconds: 7200 }),
      task({ projectId: 'cedar', contractorId: 'C-1', status: 'rejected' }),
    ];
    assert.equal(totalFor(calculateRun(input({ tasks })), 'C-1'), 3600);
  });

  test('hybrid: guaranteed amount plus hourly when approved', () => {
    const t = task({ projectId: 'delta', contractorId: 'C-1', trackedSeconds: 3 * 3600 });
    const r = calculateRun(input({ tasks: [t] }));
    assert.equal(totalFor(r, 'C-1'), 22000);
    assert.deepEqual(r.payments[0]?.lines.map((l) => [l.type, l.amountCents]), [['guaranteed', 10000], ['work', 12000]]);
  });

  test('hybrid: a rejected task still earns the guaranteed amount', () => {
    const t = task({ projectId: 'delta', contractorId: 'C-1', trackedSeconds: 3 * 3600, status: 'rejected' });
    const r = calculateRun(input({ tasks: [t] }));
    assert.equal(totalFor(r, 'C-1'), 10000);
    assert.equal(r.payments[0]?.lines[0]?.detail, 'Guaranteed $100.00 per reviewed task (rejected)');
  });

  test('hybrid: nothing is paid before review, not even the guaranteed amount', () => {
    const t = task({ projectId: 'delta', contractorId: 'C-1', status: 'submitted' });
    delete t.reviewedAt;
    const r = calculateRun(input({ tasks: [t] }));
    assert.equal(r.payments.length, 0);
    assert.deepEqual(r.rolledOver, [{ taskId: t.id, contractorId: 'C-1', projectId: 'delta', reason: 'awaiting_review' }]);
  });
});

describe('review gating and rollover', () => {
  test('a task reviewed after the cut-off rolls over to the next run', () => {
    const t = task({ projectId: 'atlas', contractorId: 'C-1', reviewedAt: '2026-12-23T00:00:00Z' });
    const r = calculateRun(input({ tasks: [t] }));
    assert.equal(r.payments.length, 0);
    assert.equal(r.rolledOver[0]?.reason, 'reviewed_after_cutoff');
  });

  test('a decision exactly at the cut-off is in the run', () => {
    const t = task({ projectId: 'atlas', contractorId: 'C-1', reviewedAt: '2026-12-22T23:59:59Z' });
    assert.equal(totalFor(calculateRun(input({ tasks: [t] })), 'C-1'), 2200);
  });

  test('work from an earlier week reviewed this week is paid now', () => {
    const t = task({ projectId: 'atlas', contractorId: 'C-1', workedAt: '2026-12-02T10:00:00Z', reviewedAt: '2026-12-21T09:00:00Z' });
    assert.equal(totalFor(calculateRun(input({ tasks: [t] })), 'C-1'), 2200);
  });

  test('a task already paid in an earlier run is never paid again', () => {
    const t = task({ projectId: 'atlas', contractorId: 'C-1', paidInRunId: '2026-W50' });
    const r = calculateRun(input({ tasks: [t] }));
    assert.equal(r.payments.length, 0);
    assert.equal(r.settledTaskIds.length, 0);
  });
});

describe('rate versions', () => {
  test('the rate in force when the work happened is used', () => {
    const rates = [
      { id: 'atlas-v1', projectId: 'atlas', model: { type: 'hourly' as const, hourlyCents: 2200 }, effectiveFrom: '2026-01-01T00:00:00Z', effectiveTo: '2026-12-17T00:00:00Z' },
      { id: 'atlas-v2', projectId: 'atlas', model: { type: 'hourly' as const, hourlyCents: 2500 }, effectiveFrom: '2026-12-17T00:00:00Z' },
    ];
    const before = task({ projectId: 'atlas', contractorId: 'C-1', workedAt: '2026-12-16T23:00:00Z' });
    const after = task({ projectId: 'atlas', contractorId: 'C-1', workedAt: '2026-12-17T01:00:00Z' });
    const r = calculateRun(input({ rates, tasks: [before, after] }));
    assert.equal(totalFor(r, 'C-1'), 4700);
    assert.deepEqual(r.payments[0]?.lines.map((l) => l.rateVersionId), ['atlas-v1', 'atlas-v2']);
  });

  test('a contractor override wins over the project rate', () => {
    const rates = [
      { id: 'atlas-v1', projectId: 'atlas', model: { type: 'hourly' as const, hourlyCents: 2200 }, effectiveFrom: '2026-01-01T00:00:00Z' },
      { id: 'atlas-c2', projectId: 'atlas', contractorId: 'C-2', model: { type: 'hourly' as const, hourlyCents: 3000 }, effectiveFrom: '2026-06-01T00:00:00Z' },
    ];
    const r = calculateRun(input({ rates, tasks: [task({ projectId: 'atlas', contractorId: 'C-1' }), task({ projectId: 'atlas', contractorId: 'C-2' })] }));
    assert.equal(totalFor(r, 'C-1'), 2200);
    assert.equal(totalFor(r, 'C-2'), 3000);
  });

  test('missing pay terms flag the contractor and leave the task unsettled', () => {
    const t = task({ projectId: 'unknown', contractorId: 'C-1' });
    const r = calculateRun(input({ tasks: [t] }));
    assert.equal(r.payments[0]?.flags[0]?.code, 'pricing_error');
    assert.equal(r.notices[0]?.code, 'missing_rate');
    assert.deepEqual(r.settledTaskIds, []);
  });
});

describe('exception flags', () => {
  test('flags more than 50 tracked hours in the pay week, but not exactly 50', () => {
    const fifty = Array.from({ length: 10 }, () => task({ projectId: 'atlas', contractorId: 'C-1', trackedSeconds: 5 * 3600 }));
    assert.deepEqual(calculateRun(input({ tasks: fifty })).payments[0]?.flags, []);
    const more = [...fifty, task({ projectId: 'atlas', contractorId: 'C-1', trackedSeconds: 60 })];
    assert.equal(calculateRun(input({ tasks: more })).payments[0]?.flags[0]?.code, 'high_hours');
  });

  test('hours count every task worked in the week, including ones still waiting for review', () => {
    const waiting = task({ projectId: 'atlas', contractorId: 'C-1', trackedSeconds: 25 * 3600, status: 'submitted' });
    delete waiting.reviewedAt;
    const tasks = [task({ projectId: 'atlas', contractorId: 'C-1', trackedSeconds: 30 * 3600 }), waiting];
    const p = calculateRun(input({ tasks })).payments[0];
    assert.equal(p?.trackedSecondsInPeriod, 55 * 3600);
    assert.equal(p?.flags[0]?.code, 'high_hours');
  });

  test('flags pay above 3× the 4-week average', () => {
    const contractors = [contractor('C-1', { fourWeekAverageCents: 1000 })];
    const tasks = [task({ projectId: 'atlas', contractorId: 'C-1', trackedSeconds: 2 * 3600 })]; // $44 > 3 × $10
    const flag = calculateRun(input({ contractors, tasks })).payments[0]?.flags[0];
    assert.equal(flag?.code, 'pay_spike');
    assert.match(flag?.message ?? '', /4\.4× the 4-week average of \$10\.00/);
  });

  test('flags approved sessions under 20% activity, not rejected ones', () => {
    const tasks = [
      task({ projectId: 'atlas', contractorId: 'C-1', activityPercent: 12 }),
      task({ projectId: 'atlas', contractorId: 'C-1', activityPercent: 5, status: 'rejected' }),
      task({ projectId: 'atlas', contractorId: 'C-1', activityPercent: 20 }),
    ];
    const flags = calculateRun(input({ tasks })).payments[0]?.flags ?? [];
    assert.equal(flags.length, 1);
    assert.match(flags[0]?.message ?? '', /^1 approved session under 20% activity/);
  });

  test('flags a missing or unverified payout account and a missing tax form', () => {
    const contractors = [contractor('C-1', { taxFormComplete: false }), { id: 'C-2', taxFormComplete: true }, contractor('C-3', { payout: { rail: 'stripe', verified: false } })];
    const tasks = ['C-1', 'C-2', 'C-3'].map((id) => task({ projectId: 'atlas', contractorId: id }));
    const r = calculateRun(input({ contractors, tasks }));
    assert.deepEqual(r.payments.map((p) => p.flags.map((f) => f.code)), [['tax_form_missing'], ['no_payout_account'], ['no_payout_account']]);
  });

  test('a contractor with no record is flagged, not dropped', () => {
    const r = calculateRun(input({ tasks: [task({ projectId: 'atlas', contractorId: 'C-404' })] }));
    assert.equal(r.payments[0]?.flags[0]?.code, 'unknown_contractor');
  });

  test('custom thresholds override the defaults', () => {
    const tasks = [task({ projectId: 'atlas', contractorId: 'C-1', trackedSeconds: 11 * 3600 })];
    const r = calculateRun(input({ tasks, thresholds: { maxWeeklyHours: 10 } }));
    assert.equal(r.payments[0]?.flags[0]?.code, 'high_hours');
  });
});

describe('totals', () => {
  test('splits cleared and flagged money, by rail and by project', () => {
    const contractors = [contractor('C-1'), contractor('C-2', { payout: { rail: 'stripe', verified: true }, taxFormComplete: false })];
    const tasks = [task({ projectId: 'atlas', contractorId: 'C-1' }), task({ projectId: 'cedar', contractorId: 'C-2' })];
    const t = calculateRun(input({ contractors, tasks })).totals;
    assert.equal(t.totalCents, 4000);
    assert.equal(t.clearedCents, 2200);
    assert.equal(t.flaggedCents, 1800);
    assert.deepEqual([t.contractorsCleared, t.contractorsFlagged], [1, 1]);
    assert.deepEqual(t.byRail, { paypal: { count: 1, cents: 2200 }, stripe: { count: 1, cents: 1800 }, none: { count: 0, cents: 0 } });
    assert.deepEqual(t.byProject, { atlas: 2200, cedar: 1800 });
  });

  test('the same input in any order gives the same result', () => {
    const tasks = Array.from({ length: 30 }, (_, i) =>
      task({ projectId: ['atlas', 'cedar', 'delta'][i % 3] as string, contractorId: `C-${(i % 2) + 1}`, trackedSeconds: 1000 + i * 137, status: i % 5 === 0 ? 'rejected' : 'approved' }),
    );
    const a = calculateRun(input({ tasks }));
    const b = calculateRun(input({ tasks: [...tasks].reverse() }));
    assert.deepEqual(a.totals, b.totals);
    assert.deepEqual(a.payments.map((p) => [p.contractorId, p.totalCents]), b.payments.map((p) => [p.contractorId, p.totalCents]));
  });
});

describe('input validation', () => {
  test('lists every problem at once', () => {
    const bad = [
      task({ projectId: 'atlas', contractorId: 'C-1', id: 'T-dup' }),
      task({ projectId: 'atlas', contractorId: 'C-1', id: 'T-dup', trackedSeconds: -5, activityPercent: 140 }),
      { ...task({ projectId: 'atlas', contractorId: 'C-1', status: 'approved' }), reviewedAt: 'yesterday' },
    ];
    assert.throws(
      () => calculateRun(input({ tasks: bad, cutoff: '2026-12-01T00:00:00Z' })),
      (e: unknown) => {
        assert.ok(e instanceof RunInputError);
        assert.equal(e.problems.length, 5);
        return true;
      },
    );
  });

  test('rejects fractional cents in pay terms', () => {
    const rates = [{ id: 'x', projectId: 'atlas', model: { type: 'hourly' as const, hourlyCents: 22.5 }, effectiveFrom: '2026-01-01T00:00:00Z' }];
    assert.throws(() => calculateRun(input({ rates })), /whole cents/);
  });
});

describe('claimed vs tracked time', () => {
  const flagsOf = (r: RunResult, id: string) => r.payments.find((p) => p.contractorId === id)?.flags.map((f) => f.code) ?? [];

  test('flags approved hourly work when the claim differs by more than 10 minutes or 5%', () => {
    const t = task({ projectId: 'atlas', contractorId: 'C-1', trackedSeconds: 3600, claimedSeconds: 3600 + 1800 });
    const r = calculateRun(input({ tasks: [t] }));
    assert.deepEqual(flagsOf(r, 'C-1'), ['hours_mismatch']);
    assert.equal(totalFor(r, 'C-1'), 2200, 'pay follows tracked time');
    assert.match(r.payments[0]?.flags[0]?.message ?? '', /claimed 1h 30m, tracked 1h 00m/);
  });

  test('small differences, per-task work and rejected tasks are not flagged', () => {
    const tasks = [
      task({ projectId: 'atlas', contractorId: 'C-1', trackedSeconds: 3600, claimedSeconds: 3600 + 600 }),
      task({ projectId: 'atlas', contractorId: 'C-1', trackedSeconds: 8 * 3600, claimedSeconds: 8 * 3600 + 1200 }), // 1200 s < 5% of 8 h
      task({ projectId: 'cedar', contractorId: 'C-1', trackedSeconds: 600, claimedSeconds: 7200 }),
      task({ projectId: 'atlas', contractorId: 'C-1', status: 'rejected', trackedSeconds: 600, claimedSeconds: 7200 }),
    ];
    assert.deepEqual(flagsOf(calculateRun(input({ tasks })), 'C-1'), []);
  });

  test('hybrid work is checked too, and under-claims count', () => {
    const t = task({ projectId: 'delta', contractorId: 'C-2', trackedSeconds: 3 * 3600, claimedSeconds: 3600 });
    assert.deepEqual(flagsOf(calculateRun(input({ tasks: [t] })), 'C-2'), ['hours_mismatch']);
  });

  test('a negative or fractional claim is rejected as invalid input', () => {
    const t = task({ projectId: 'atlas', contractorId: 'C-1', claimedSeconds: -5 });
    assert.throws(() => calculateRun(input({ tasks: [t] })), RunInputError);
  });
});
