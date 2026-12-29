import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { bonusProblems, calculateRun, RunInputError } from '../src/index.ts';
import { bonus, input, task } from './helpers.ts';

describe('appeals and adjustments', () => {
  test('an hourly or per-task task under appeal rolls over and is not settled', () => {
    const hourly = task({ projectId: 'atlas', contractorId: 'C-1', status: 'rejected', underAppeal: true });
    const perTask = task({ projectId: 'cedar', contractorId: 'C-1', status: 'rejected', underAppeal: true });
    const r = calculateRun(input({ tasks: [hourly, perTask] }));
    assert.deepEqual(r.settledTaskIds, []);
    assert.deepEqual(r.rolledOver.map((x) => x.reason), ['under_appeal', 'under_appeal']);
  });

  test('a rejected hybrid task under appeal still pays its guaranteed amount on time', () => {
    const appealed = task({ projectId: 'delta', contractorId: 'C-1', status: 'rejected', underAppeal: true });
    const r = calculateRun(input({ tasks: [appealed] }));
    assert.deepEqual(r.settledTaskIds, [appealed.id]);
    assert.equal(r.payments[0]?.totalCents, 10000, 'guaranteed amount only; the hourly part waits for the appeal');
    assert.deepEqual(r.rolledOver, []);
  });

  test('an adjustment is paid as its own line and never feeds a bonus', () => {
    const t = task({ projectId: 'atlas', contractorId: 'C-1', trackedSeconds: 3600 });
    const quality = bonus({ projectId: 'atlas', rule: { template: 'quality', minApprovalBps: 9000, minReviewedTasks: 1, percentBps: 1000 } });
    const r = calculateRun(
      input({
        tasks: [t],
        bonuses: [quality],
        adjustments: [{ id: 'A-1', contractorId: 'C-1', projectId: 'atlas', amountCents: 4000, reason: 'Appeal overturned for T-9', approvedBy: 'lead-dana', taskId: 'T-9' }],
      }),
    );
    const p = r.payments.find((x) => x.contractorId === 'C-1');
    assert.equal(p?.totalCents, 2200 + 220 + 4000, 'work + 10% of work only + adjustment');
    const adj = p?.lines.find((l) => l.type === 'adjustment');
    assert.equal(adj?.adjustmentId, 'A-1');
    assert.equal(adj?.taskId, 'T-9');
    assert.deepEqual(r.settledAdjustmentIds, ['A-1']);
  });

  test('a contractor with only an adjustment is still paid and checked', () => {
    const r = calculateRun(input({ tasks: [], adjustments: [{ id: 'A-2', contractorId: 'C-2', projectId: 'cedar', amountCents: 1800, reason: 'Correction', approvedBy: 'lead-ravi' }] }));
    assert.equal(r.payments[0]?.contractorId, 'C-2');
    assert.equal(r.payments[0]?.rail, 'stripe');
  });

  test('zero, negative or reasonless adjustments are refused', () => {
    for (const bad of [{ amountCents: 0, reason: 'x' }, { amountCents: -5, reason: 'x' }, { amountCents: 10, reason: ' ' }]) {
      assert.throws(() => calculateRun(input({ adjustments: [{ id: 'A', contractorId: 'C-1', projectId: 'atlas', approvedBy: 'x', ...bad }] })), RunInputError);
    }
  });
});

describe('bonus rule validation', () => {
  const base = { id: 'B', projectId: 'atlas', status: 'requested' as const, startsAt: '2026-12-14T00:00:00Z', endsAt: '2026-12-21T00:00:00Z' };
  test('valid rules for every template have no problems', () => {
    assert.deepEqual(bonusProblems({ ...base, rule: { template: 'hourly_uplift', centsPerHour: 400 } }), []);
    assert.deepEqual(bonusProblems({ ...base, rule: { template: 'window_multiplier', multiplierBps: 12500, daysUtc: [0, 6] } }), []);
    assert.deepEqual(bonusProblems({ ...base, rule: { template: 'task_count', threshold: 12, cents: 7500 } }), []);
    assert.deepEqual(bonusProblems({ ...base, rule: { template: 'quality', minApprovalBps: 9500, minReviewedTasks: 20, percentBps: 1000 } }), []);
    assert.deepEqual(bonusProblems({ ...base, capCents: 50000, rule: { template: 'one_time', contractorIds: ['C-1'], cents: 5000 } }), []);
  });
  test('problems are explained in plain words', () => {
    assert.match(bonusProblems({ ...base, endsAt: base.startsAt, rule: { template: 'hourly_uplift', centsPerHour: 400 } }).join(), /end must be after/);
    assert.match(bonusProblems({ ...base, rule: { template: 'window_multiplier', multiplierBps: 12500 } }).join(), /choose days, hours/);
    assert.match(bonusProblems({ ...base, rule: { template: 'window_multiplier', multiplierBps: 10000, hoursUtc: { from: 18, to: 24 } } }).join(), /more than 1×/);
    assert.match(bonusProblems({ ...base, rule: { template: 'one_time', contractorIds: ['C-1', 'C-1'], cents: 5000 } }).join(), /more than once/);
    assert.match(bonusProblems({ ...base, capCents: 0, rule: { template: 'task_count', threshold: 0, cents: 1 } }).join(), /budget cap.*threshold|threshold.*budget cap/s);
  });
});
