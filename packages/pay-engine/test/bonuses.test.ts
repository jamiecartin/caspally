import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { calculateRun, type RunResult } from '../src/index.ts';
import { bonus, input, task } from './helpers.ts';

const bonusLines = (r: RunResult) => r.payments.flatMap((p) => p.lines.filter((l) => l.type === 'bonus').map((l) => [p.contractorId, l.amountCents]));

describe('bonus templates', () => {
  test('hourly uplift pays extra per approved hour inside the window only', () => {
    const tasks = [
      task({ projectId: 'atlas', contractorId: 'C-1', trackedSeconds: 2.5 * 3600 }),
      task({ projectId: 'atlas', contractorId: 'C-1', status: 'rejected' }),
      task({ projectId: 'atlas', contractorId: 'C-1', workedAt: '2026-12-07T10:00:00Z' }), // before the window
    ];
    const r = calculateRun(input({ tasks, bonuses: [bonus({ projectId: 'atlas', rule: { template: 'hourly_uplift', centsPerHour: 400 } })] }));
    assert.deepEqual(bonusLines(r), [['C-1', 1000]]);
  });

  test('window multiplier applies to approved weekend work (UTC days)', () => {
    const tasks = [
      task({ projectId: 'atlas', contractorId: 'C-1', workedAt: '2026-12-19T10:00:00Z', trackedSeconds: 4 * 3600 }), // Saturday
      task({ projectId: 'atlas', contractorId: 'C-1', workedAt: '2026-12-18T10:00:00Z', trackedSeconds: 4 * 3600 }), // Friday
    ];
    const r = calculateRun(input({ tasks, bonuses: [bonus({ projectId: 'atlas', rule: { template: 'window_multiplier', multiplierBps: 12500, daysUtc: [0, 6] } })] }));
    assert.deepEqual(bonusLines(r), [['C-1', 2200]]); // 25% of 4 h × $22
  });

  test('window multiplier on a hybrid project multiplies the hourly part, not the guaranteed amount', () => {
    const tasks = [task({ projectId: 'delta', contractorId: 'C-1', workedAt: '2026-12-20T10:00:00Z', trackedSeconds: 2 * 3600 })]; // Sunday
    const r = calculateRun(input({ tasks, bonuses: [bonus({ projectId: 'delta', rule: { template: 'window_multiplier', multiplierBps: 15000, daysUtc: [0] } })] }));
    assert.deepEqual(bonusLines(r), [['C-1', 4000]]);
  });

  test('window multiplier can target UTC hours', () => {
    const tasks = [
      task({ projectId: 'atlas', contractorId: 'C-1', workedAt: '2026-12-15T23:00:00Z' }),
      task({ projectId: 'atlas', contractorId: 'C-1', workedAt: '2026-12-15T12:00:00Z' }),
    ];
    const r = calculateRun(input({ tasks, bonuses: [bonus({ projectId: 'atlas', rule: { template: 'window_multiplier', multiplierBps: 12000, hoursUtc: { from: 22, to: 24 } } })] }));
    assert.deepEqual(bonusLines(r), [['C-1', 440]]);
  });

  test('task-count threshold pays once the contractor reaches it', () => {
    const make = (count: number, contractorId: string) => Array.from({ length: count }, () => task({ projectId: 'cedar', contractorId }));
    const r = calculateRun(input({ tasks: [...make(12, 'C-1'), ...make(11, 'C-2')], bonuses: [bonus({ projectId: 'cedar', rule: { template: 'task_count', threshold: 12, cents: 7500 } })] }));
    assert.deepEqual(bonusLines(r), [['C-1', 7500]]);
  });

  test('quality bonus pays a percentage of work pay at or above the approval rate', () => {
    const tasks = [
      ...Array.from({ length: 19 }, () => task({ projectId: 'cedar', contractorId: 'C-1' })),
      task({ projectId: 'cedar', contractorId: 'C-1', status: 'rejected' }),
      ...Array.from({ length: 18 }, () => task({ projectId: 'cedar', contractorId: 'C-2' })),
      task({ projectId: 'cedar', contractorId: 'C-2', status: 'rejected' }),
      task({ projectId: 'cedar', contractorId: 'C-2', status: 'rejected' }),
    ];
    const rule = { template: 'quality' as const, minApprovalBps: 9500, minReviewedTasks: 20, percentBps: 1000 };
    const r = calculateRun(input({ tasks, bonuses: [bonus({ projectId: 'cedar', rule })] }));
    assert.deepEqual(bonusLines(r), [['C-1', 3420]]); // 95% approved → 10% of 19 × $18; C-2 is at 90%
  });

  test('one-time bonus pays named contractors once', () => {
    const b = bonus({ projectId: 'atlas', rule: { template: 'one_time', contractorIds: ['C-2'], cents: 5000 } });
    assert.deepEqual(bonusLines(calculateRun(input({ bonuses: [b] }))), [['C-2', 5000]]);
    assert.deepEqual(bonusLines(calculateRun(input({ bonuses: [b], oneTimePaid: [{ bonusId: 'B-1', contractorId: 'C-2' }] }))), []);
  });

  test('only approved bonuses are applied', () => {
    const tasks = [task({ projectId: 'atlas', contractorId: 'C-1' })];
    const rule = { template: 'hourly_uplift' as const, centsPerHour: 400 };
    for (const status of ['requested', 'declined', 'ended'] as const) {
      assert.deepEqual(bonusLines(calculateRun(input({ tasks, bonuses: [bonus({ projectId: 'atlas', status, rule })] }))), [], status);
    }
  });
});

describe('bonus caps', () => {
  test('a cap reduces the last payment and stops further ones, with a notice', () => {
    const tasks = ['C-1', 'C-2', 'C-3'].map((id) => task({ projectId: 'atlas', contractorId: id, trackedSeconds: 10 * 3600 }));
    const b = bonus({ projectId: 'atlas', capCents: 5000, rule: { template: 'hourly_uplift', centsPerHour: 400 } });
    const r = calculateRun(input({ tasks, bonuses: [b] }));
    assert.deepEqual(bonusLines(r), [['C-1', 4000], ['C-2', 1000]]);
    assert.equal(r.notices[0]?.code, 'bonus_cap_reached');
  });

  test('amounts paid in earlier runs count toward the cap', () => {
    const tasks = [task({ projectId: 'atlas', contractorId: 'C-1', trackedSeconds: 10 * 3600 })];
    const b = bonus({ projectId: 'atlas', capCents: 5000, rule: { template: 'hourly_uplift', centsPerHour: 400 } });
    assert.deepEqual(bonusLines(calculateRun(input({ tasks, bonuses: [b], bonusSpentCents: { 'B-1': 4500 } }))), [['C-1', 500]]);
  });
});
