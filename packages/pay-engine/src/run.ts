import { computeBonuses } from './bonuses.ts';
import { formatUsd, type Cents } from './money.ts';
import { findRate, isApproved, ms, priceTask } from './pricing.ts';
import type {
  Contractor,
  ContractorPayment,
  ExceptionThresholds,
  Flag,
  PayLine,
  Rail,
  RolledOverTask,
  RunInput,
  RunNotice,
  RunResult,
  Task,
} from './types.ts';
import { validateRunInput } from './validate.ts';

/** What counts as unusual enough for finance to look at. */
export const DEFAULT_THRESHOLDS: ExceptionThresholds = {
  maxWeeklyHours: 50,
  spikeMultiple: 3,
  minActivityPercent: 20,
  // Same tolerance the review tool uses, so timesheet rounding does not create work.
  claimToleranceSeconds: 600,
  claimTolerancePercent: 5,
};

/** True when claimed time differs from tracked time by more than the tolerance. */
export function claimMismatch(claimedSeconds: number, trackedSeconds: number, t: Pick<ExceptionThresholds, 'claimToleranceSeconds' | 'claimTolerancePercent'> = DEFAULT_THRESHOLDS): boolean {
  const tolerance = Math.max(t.claimToleranceSeconds, (trackedSeconds * t.claimTolerancePercent) / 100);
  return Math.abs(claimedSeconds - trackedSeconds) > tolerance;
}

const WEEK_MS = 7 * 24 * 3600 * 1000;

/**
 * Calculates one weekly pay run. Pure: same input, same output, no I/O.
 *
 * A task is in the run when it has a review decision made at or before the cut-off and has not
 * been paid before. Tasks still waiting for review, or reviewed after the cut-off, roll over.
 */
export function calculateRun(input: RunInput): RunResult {
  validateRunInput(input);
  const thresholds: ExceptionThresholds = { ...DEFAULT_THRESHOLDS, ...input.thresholds };
  const cutoff = ms(input.cutoff);
  const periodStart = ms(input.periodStart);
  const periodEnd = periodStart + WEEK_MS;

  const runTasks: Task[] = [];
  const rolledOver: RolledOverTask[] = [];
  for (const t of input.tasks) {
    if (t.paidInRunId !== undefined) continue;
    const ref = { taskId: t.id, contractorId: t.contractorId, projectId: t.projectId };
    if (t.status === 'submitted') rolledOver.push({ ...ref, reason: 'awaiting_review' });
    // While an appeal is open, the task waits, except a rejected hybrid task: its guaranteed amount is
    // owed whatever the appeal decides, so it is paid on time. An overturn then pays the hourly part
    // as an adjustment, because the task is settled.
    else if (t.underAppeal && !(t.status === 'rejected' && findRate(input.rates, t)?.model.type === 'hybrid')) rolledOver.push({ ...ref, reason: 'under_appeal' });
    else if (ms(t.reviewedAt as string) > cutoff) rolledOver.push({ ...ref, reason: 'reviewed_after_cutoff' });
    else runTasks.push(t);
  }

  const notices: RunNotice[] = [];
  const lines: PayLine[] = [];
  const pricingErrors = new Map<string, string[]>();
  const settledTaskIds: string[] = [];
  // Approved hourly or hybrid work where claimed and tracked time disagree. Pay follows tracked time.
  const mismatches = new Map<string, Task[]>();

  for (const t of runTasks) {
    const rate = findRate(input.rates, t);
    if (!rate) {
      const msg = `No pay terms in force for project ${t.projectId} on ${t.workedAt} (task ${t.id})`;
      notices.push({ code: 'missing_rate', taskId: t.id, message: msg });
      pricingErrors.set(t.contractorId, [...(pricingErrors.get(t.contractorId) ?? []), msg]);
      continue;
    }
    lines.push(...priceTask(t, rate));
    settledTaskIds.push(t.id);
    if (rate.model.type !== 'per_task' && isApproved(t) && t.claimedSeconds !== undefined && claimMismatch(t.claimedSeconds, t.trackedSeconds, thresholds)) {
      mismatches.set(t.contractorId, [...(mismatches.get(t.contractorId) ?? []), t]);
    }
  }

  const contractorsById = new Map<string, Contractor>(input.contractors.map((c) => [c.id, c]));
  const involved = new Set<string>([...runTasks.map((t) => t.contractorId), ...input.contractors.map((c) => c.id)]);

  const settled = new Set(settledTaskIds);
  const bonus = computeBonuses(input.bonuses, {
    runTasks: runTasks.filter((t) => settled.has(t.id)),
    rates: input.rates,
    periodStart: input.periodStart,
    contractorIds: [...involved],
    bonusSpentCents: input.bonusSpentCents ?? {},
    oneTimePaid: input.oneTimePaid ?? [],
  });
  lines.push(...bonus.lines);
  notices.push(...bonus.notices);

  // Adjustments come last so they never feed into bonuses (a quality bonus is a share of work pay).
  const settledAdjustmentIds: string[] = [];
  for (const a of input.adjustments ?? []) {
    const line: PayLine = { contractorId: a.contractorId, projectId: a.projectId, type: 'adjustment', amountCents: a.amountCents, adjustmentId: a.id, detail: a.reason };
    if (a.taskId) line.taskId = a.taskId;
    lines.push(line);
    settledAdjustmentIds.push(a.id);
    involved.add(a.contractorId);
  }

  // Group once, so a run with thousands of contractors stays linear.
  const group = <T extends { contractorId: string }>(items: T[]) => {
    const m = new Map<string, T[]>();
    for (const item of items) m.set(item.contractorId, [...(m.get(item.contractorId) ?? []), item]);
    return m;
  };
  const linesBy = new Map<string, PayLine[]>();
  for (const l of lines) {
    const list = linesBy.get(l.contractorId);
    if (list) list.push(l);
    else linesBy.set(l.contractorId, [l]);
  }
  const periodTasksBy = group(input.tasks.filter((t) => ms(t.workedAt) >= periodStart && ms(t.workedAt) < periodEnd));
  const runTasksBy = group(runTasks);

  const payments: ContractorPayment[] = [];
  for (const contractorId of [...involved].sort()) {
    const own = linesBy.get(contractorId) ?? [];
    const totalCents = own.reduce((s, l) => s + l.amountCents, 0);
    const errors = pricingErrors.get(contractorId) ?? [];
    if (totalCents === 0 && errors.length === 0) continue;

    const contractor = contractorsById.get(contractorId);
    const trackedSecondsInPeriod = (periodTasksBy.get(contractorId) ?? []).reduce((s, t) => s + t.trackedSeconds, 0);
    const lowActivity = (runTasksBy.get(contractorId) ?? []).filter((t) => isApproved(t) && t.activityPercent < thresholds.minActivityPercent);

    const flags: Flag[] = errors.map((message) => ({ code: 'pricing_error', message }));
    if (!contractor) {
      flags.push({ code: 'unknown_contractor', message: `Contractor ${contractorId} has no record` });
    } else {
      if (!contractor.payout || !contractor.payout.verified) flags.push({ code: 'no_payout_account', message: 'No verified payout account' });
      if (!contractor.taxFormComplete) flags.push({ code: 'tax_form_missing', message: 'Tax form not on file' });
      const avg = contractor.fourWeekAverageCents;
      if (avg !== undefined && avg > 0 && totalCents > thresholds.spikeMultiple * avg) {
        flags.push({ code: 'pay_spike', message: `${formatUsd(totalCents)} is ${(totalCents / avg).toFixed(1)}× the 4-week average of ${formatUsd(avg)}` });
      }
    }
    if (trackedSecondsInPeriod > thresholds.maxWeeklyHours * 3600) {
      flags.push({ code: 'high_hours', message: `${(trackedSecondsInPeriod / 3600).toFixed(1)} h tracked this week (limit ${thresholds.maxWeeklyHours} h)` });
    }
    if (lowActivity.length) {
      flags.push({
        code: 'low_activity',
        message: `${lowActivity.length} approved session${lowActivity.length > 1 ? 's' : ''} under ${thresholds.minActivityPercent}% activity: ${lowActivity.map((t) => t.id).join(', ')}`,
      });
    }

    const mismatched = mismatches.get(contractorId) ?? [];
    if (mismatched.length) {
      flags.push({
        code: 'hours_mismatch',
        message: `Claimed time differs from tracked time on ${mismatched.length} approved task${mismatched.length > 1 ? 's' : ''} (paid on tracked time): ${mismatched
          .map((t) => `${t.id} claimed ${hoursText(t.claimedSeconds as number)}, tracked ${hoursText(t.trackedSeconds)}`)
          .join('; ')}`,
      });
    }

    const payment: ContractorPayment = { contractorId, totalCents, lines: own, flags, trackedSecondsInPeriod };
    if (contractor?.payout) payment.rail = contractor.payout.rail;
    payments.push(payment);
  }

  return { runId: input.runId, payments, rolledOver, notices, settledTaskIds, settledAdjustmentIds, totals: totalsOf(payments, lines) };
}

function hoursText(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

function totalsOf(payments: ContractorPayment[], lines: PayLine[]): RunResult['totals'] {
  const byRail: Record<Rail | 'none', { count: number; cents: Cents }> = {
    paypal: { count: 0, cents: 0 },
    stripe: { count: 0, cents: 0 },
    none: { count: 0, cents: 0 },
  };
  const byProject: Record<string, Cents> = {};
  for (const l of lines) byProject[l.projectId] = (byProject[l.projectId] ?? 0) + l.amountCents;
  let clearedCents = 0;
  let flaggedCents = 0;
  let contractorsCleared = 0;
  let contractorsFlagged = 0;
  for (const p of payments) {
    const rail = byRail[p.rail ?? 'none'];
    rail.count += 1;
    rail.cents += p.totalCents;
    if (p.flags.length) {
      flaggedCents += p.totalCents;
      contractorsFlagged += 1;
    } else {
      clearedCents += p.totalCents;
      contractorsCleared += 1;
    }
  }
  return { totalCents: clearedCents + flaggedCents, clearedCents, flaggedCents, contractorsCleared, contractorsFlagged, byRail, byProject };
}
