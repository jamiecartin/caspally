import { isWholeCents } from './money.ts';
import type { BonusRule, BonusRuleBody, RunInput } from './types.ts';

export class RunInputError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Pay run input is invalid:\n- ${problems.join('\n- ')}`);
    this.name = 'RunInputError';
    this.problems = problems;
  }
}

const validDate = (s: string | undefined): boolean => s !== undefined && /Z$|[+-]\d\d:\d\d$/.test(s) && !Number.isNaN(Date.parse(s));

/** Rejects input the engine cannot price safely. Throws RunInputError listing every problem. */
export function validateRunInput(input: RunInput): void {
  const problems: string[] = [];
  if (!validDate(input.periodStart)) problems.push(`periodStart "${input.periodStart}" is not a UTC timestamp`);
  if (!validDate(input.cutoff)) problems.push(`cutoff "${input.cutoff}" is not a UTC timestamp`);
  if (validDate(input.periodStart) && validDate(input.cutoff) && Date.parse(input.cutoff) < Date.parse(input.periodStart)) {
    problems.push('cutoff is before periodStart');
  }

  const seen = new Set<string>();
  for (const t of input.tasks) {
    if (seen.has(t.id)) problems.push(`task ${t.id} appears more than once`);
    seen.add(t.id);
    if (!validDate(t.workedAt)) problems.push(`task ${t.id}: workedAt "${t.workedAt}" is not a UTC timestamp`);
    if (!Number.isSafeInteger(t.trackedSeconds) || t.trackedSeconds < 0) problems.push(`task ${t.id}: trackedSeconds must be a whole number of seconds, 0 or more`);
    if (!(t.activityPercent >= 0 && t.activityPercent <= 100)) problems.push(`task ${t.id}: activityPercent must be between 0 and 100`);
    if (t.claimedSeconds !== undefined && (!Number.isSafeInteger(t.claimedSeconds) || t.claimedSeconds < 0)) problems.push(`task ${t.id}: claimedSeconds must be a whole number of seconds, 0 or more`);
    if (t.status !== 'submitted' && !validDate(t.reviewedAt)) problems.push(`task ${t.id}: status "${t.status}" needs a reviewedAt timestamp`);
  }

  for (const r of input.rates) {
    const m = r.model;
    const amounts = m.type === 'hourly' ? [m.hourlyCents] : m.type === 'per_task' ? [m.perTaskCents] : [m.guaranteedCents, m.hourlyCents];
    if (!amounts.every(isWholeCents)) problems.push(`rate ${r.id}: amounts must be whole cents, 0 or more`);
    if (!validDate(r.effectiveFrom)) problems.push(`rate ${r.id}: effectiveFrom is not a UTC timestamp`);
    if (r.effectiveTo !== undefined && !validDate(r.effectiveTo)) problems.push(`rate ${r.id}: effectiveTo is not a UTC timestamp`);
  }

  for (const b of input.bonuses) problems.push(...bonusProblems(b).map((p) => `bonus ${b.id}: ${p}`));

  const adjustmentIds = new Set<string>();
  for (const a of input.adjustments ?? []) {
    if (adjustmentIds.has(a.id)) problems.push(`adjustment ${a.id} appears more than once`);
    adjustmentIds.add(a.id);
    if (!isWholeCents(a.amountCents) || a.amountCents <= 0) problems.push(`adjustment ${a.id}: amountCents must be whole cents, more than 0`);
    if (!a.reason?.trim()) problems.push(`adjustment ${a.id}: a reason is required`);
  }

  if (problems.length) throw new RunInputError(problems);
}

const isInt = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/**
 * Everything wrong with a bonus rule, in words a project lead can act on. Empty when the rule is valid.
 * Used by the engine and by the bonus request form, so a request can never be approved and then fail in a run.
 */
export function bonusProblems(b: BonusRule): string[] {
  const problems: string[] = [];
  if (!validDate(b.startsAt) || !validDate(b.endsAt)) problems.push('start and end must be UTC timestamps');
  else if (Date.parse(b.endsAt) <= Date.parse(b.startsAt)) problems.push('the end must be after the start');
  if (b.capCents !== undefined && (!isWholeCents(b.capCents) || b.capCents <= 0)) problems.push('the budget cap must be whole cents, more than 0');
  const r = b.rule as BonusRuleBody & Record<string, unknown>;
  switch (r.template) {
    case 'hourly_uplift':
      if (!isInt(r.centsPerHour, 1)) problems.push('the hourly uplift must be at least 1 cent');
      break;
    case 'window_multiplier':
      if (!isInt(r.multiplierBps, 10001, 50000)) problems.push('the multiplier must be more than 1× and at most 5×');
      if (r.daysUtc !== undefined && (!Array.isArray(r.daysUtc) || r.daysUtc.length === 0 || !r.daysUtc.every((d) => isInt(d, 0, 6)))) problems.push('days must be UTC weekdays 0 (Sunday) to 6 (Saturday)');
      if (r.hoursUtc !== undefined && !(isInt(r.hoursUtc.from, 0, 23) && isInt(r.hoursUtc.to, 1, 24) && r.hoursUtc.to > r.hoursUtc.from)) problems.push('hours must be a UTC range such as 18 to 24');
      if (r.daysUtc === undefined && r.hoursUtc === undefined) problems.push('choose days, hours or both for the multiplier');
      break;
    case 'task_count':
      if (!isInt(r.threshold, 1, 10000)) problems.push('the task threshold must be a whole number, 1 or more');
      if (!isInt(r.cents, 1)) problems.push('the amount must be at least 1 cent');
      break;
    case 'quality':
      if (!isInt(r.minApprovalBps, 1, 10000)) problems.push('the approval rate must be between 0.01% and 100%');
      if (!isInt(r.minReviewedTasks, 1, 10000)) problems.push('the minimum number of reviewed tasks must be 1 or more');
      if (!isInt(r.percentBps, 1, 10000)) problems.push('the percentage must be between 0.01% and 100%');
      break;
    case 'one_time':
      if (!Array.isArray(r.contractorIds) || r.contractorIds.length === 0 || !r.contractorIds.every((c) => typeof c === 'string' && c.length > 0)) problems.push('name at least one contractor');
      else if (new Set(r.contractorIds).size !== r.contractorIds.length) problems.push('a contractor is named more than once');
      if (!isInt(r.cents, 1)) problems.push('the amount must be at least 1 cent');
      break;
    default:
      problems.push(`unknown template "${String((r as { template: unknown }).template)}"`);
  }
  return problems;
}
