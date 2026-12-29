import type { BonusRule, Contractor, RateVersion, RunInput, Task } from '../src/index.ts';

export const PERIOD_START = '2026-12-14T00:00:00Z'; // Monday
export const CUTOFF = '2026-12-22T23:59:59Z'; // Tuesday 23:59:59 UTC

export const RATES: RateVersion[] = [
  { id: 'atlas-v1', projectId: 'atlas', model: { type: 'hourly', hourlyCents: 2200 }, effectiveFrom: '2026-01-01T00:00:00Z' },
  { id: 'cedar-v1', projectId: 'cedar', model: { type: 'per_task', perTaskCents: 1800 }, effectiveFrom: '2026-01-01T00:00:00Z' },
  { id: 'delta-v1', projectId: 'delta', model: { type: 'hybrid', guaranteedCents: 10000, hourlyCents: 4000 }, effectiveFrom: '2026-01-01T00:00:00Z' },
];

let n = 0;
export function task(over: Partial<Task> & Pick<Task, 'projectId' | 'contractorId'>): Task {
  n += 1;
  return {
    id: `T-${1000 + n}`,
    workedAt: '2026-12-15T10:00:00Z', // Tuesday
    trackedSeconds: 3600,
    activityPercent: 70,
    status: 'approved',
    reviewedAt: '2026-12-16T12:00:00Z',
    ...over,
  };
}

export function contractor(id: string, over: Partial<Contractor> = {}): Contractor {
  return { id, payout: { rail: 'paypal', verified: true }, taxFormComplete: true, ...over };
}

export function input(over: Partial<RunInput> = {}): RunInput {
  return {
    runId: '2026-W51',
    periodStart: PERIOD_START,
    cutoff: CUTOFF,
    tasks: [],
    rates: RATES,
    bonuses: [],
    contractors: [contractor('C-1'), contractor('C-2', { payout: { rail: 'stripe', verified: true } })],
    ...over,
  };
}

export function bonus(over: Partial<BonusRule> & Pick<BonusRule, 'rule' | 'projectId'>): BonusRule {
  return { id: 'B-1', status: 'approved', startsAt: PERIOD_START, endsAt: '2026-12-21T00:00:00Z', ...over };
}
