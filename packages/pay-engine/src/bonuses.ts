import { applyBps, formatUsd, prorate, type Cents } from './money.ts';
import { findRate, isApproved, ms, SECONDS_PER_HOUR, workCents } from './pricing.ts';
import type { BonusRule, Iso, PayLine, RateVersion, RunNotice, Task } from './types.ts';

const WEEK_MS = 7 * 24 * 3600 * 1000;

export interface BonusContext {
  /** Tasks settled in this run (reviewed by the cut-off, not yet paid). */
  runTasks: Task[];
  rates: RateVersion[];
  periodStart: Iso;
  contractorIds: string[];
  bonusSpentCents: Record<string, Cents>;
  oneTimePaid: Array<{ bonusId: string; contractorId: string }>;
}

function inWindow(bonus: BonusRule, task: Task): boolean {
  const at = ms(task.workedAt);
  return ms(bonus.startsAt) <= at && at < ms(bonus.endsAt);
}

/** Uncapped amount one contractor earns from one bonus in this run. */
export function bonusAmountFor(bonus: BonusRule, contractorId: string, ctx: BonusContext): { cents: Cents; detail: string } {
  const rule = bonus.rule;

  if (rule.template === 'one_time') {
    const overlaps = ms(bonus.startsAt) < ms(ctx.periodStart) + WEEK_MS && ms(bonus.endsAt) > ms(ctx.periodStart);
    const alreadyPaid = ctx.oneTimePaid.some((p) => p.bonusId === bonus.id && p.contractorId === contractorId);
    const eligible = overlaps && !alreadyPaid && rule.contractorIds.includes(contractorId);
    return { cents: eligible ? rule.cents : 0, detail: `One-time bonus ${formatUsd(rule.cents)}` };
  }

  const tasks = ctx.runTasks.filter((t) => t.contractorId === contractorId && t.projectId === bonus.projectId && inWindow(bonus, t));
  const approved = tasks.filter(isApproved);
  const work = (t: Task): Cents => {
    const rate = findRate(ctx.rates, t);
    return rate ? workCents(rate.model, t) : 0;
  };

  switch (rule.template) {
    case 'hourly_uplift': {
      const seconds = approved.reduce((s, t) => s + t.trackedSeconds, 0);
      return {
        cents: prorate(rule.centsPerHour, seconds, SECONDS_PER_HOUR),
        detail: `+${formatUsd(rule.centsPerHour)}/hr on ${(seconds / 3600).toFixed(2)} approved hours`,
      };
    }
    case 'window_multiplier': {
      const matching = approved.filter((t) => {
        const d = new Date(t.workedAt);
        const dayOk = !rule.daysUtc || rule.daysUtc.includes(d.getUTCDay());
        const h = d.getUTCHours();
        const hourOk = !rule.hoursUtc || (h >= rule.hoursUtc.from && h < rule.hoursUtc.to);
        return dayOk && hourOk;
      });
      const extra = matching.reduce((s, t) => s + applyBps(work(t), rule.multiplierBps - 10000), 0);
      return { cents: extra, detail: `${(rule.multiplierBps / 10000).toFixed(2)}× on ${matching.length} qualifying approved tasks` };
    }
    case 'task_count': {
      const n = approved.length;
      return { cents: n >= rule.threshold ? rule.cents : 0, detail: `${formatUsd(rule.cents)} for ${rule.threshold}+ approved tasks (${n} this week)` };
    }
    case 'quality': {
      const reviewed = tasks.length;
      const meets = reviewed >= rule.minReviewedTasks && approved.length * 10000 >= rule.minApprovalBps * reviewed;
      const base = approved.reduce((s, t) => s + work(t), 0);
      return {
        cents: meets ? applyBps(base, rule.percentBps) : 0,
        detail: `${rule.percentBps / 100}% quality bonus (${approved.length}/${reviewed} approved)`,
      };
    }
  }
}

/**
 * Applies every approved bonus to every contractor. Caps are enforced in contractor-id order,
 * so the result is deterministic; a cap reached mid-run produces a notice.
 */
export function computeBonuses(bonuses: BonusRule[], ctx: BonusContext): { lines: PayLine[]; notices: RunNotice[] } {
  const lines: PayLine[] = [];
  const notices: RunNotice[] = [];
  const active = bonuses.filter((b) => b.status === 'approved').sort((a, b) => a.id.localeCompare(b.id));
  const contractors = [...ctx.contractorIds].sort();
  // Each contractor only needs their own tasks; grouping keeps large runs linear.
  const tasksBy = new Map<string, Task[]>();
  for (const t of ctx.runTasks) {
    const list = tasksBy.get(t.contractorId);
    if (list) list.push(t);
    else tasksBy.set(t.contractorId, [t]);
  }

  for (const bonus of active) {
    let spent = ctx.bonusSpentCents[bonus.id] ?? 0;
    let capped = false;
    for (const contractorId of contractors) {
      const own = tasksBy.get(contractorId);
      if (!own && bonus.rule.template !== 'one_time') continue;
      const { cents, detail } = bonusAmountFor(bonus, contractorId, { ...ctx, runTasks: own ?? [] });
      if (cents <= 0) continue;
      let amount = cents;
      if (bonus.capCents !== undefined) {
        amount = Math.max(0, Math.min(cents, bonus.capCents - spent));
        if (amount < cents) capped = true;
      }
      if (amount <= 0) continue;
      spent += amount;
      lines.push({
        contractorId,
        projectId: bonus.projectId,
        type: 'bonus',
        amountCents: amount,
        bonusId: bonus.id,
        detail: amount < cents ? `${detail}, reduced to ${formatUsd(amount)} by the budget cap` : detail,
      });
    }
    if (capped) {
      notices.push({
        code: 'bonus_cap_reached',
        bonusId: bonus.id,
        message: `Bonus ${bonus.id} reached its ${formatUsd(bonus.capCents ?? 0)} cap; later amounts were reduced or not paid.`,
      });
    }
  }
  return { lines, notices };
}
