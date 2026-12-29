import { formatUsd, prorate, type Cents } from './money.ts';
import type { Iso, PayLine, PayModel, RateVersion, Task } from './types.ts';

export const SECONDS_PER_HOUR = 3600;

export function ms(iso: Iso): number {
  return Date.parse(iso);
}

export function isApproved(task: Task): boolean {
  return task.status === 'approved' || task.status === 'auto_approved';
}

/**
 * Finds the rate version in force for a task when the work happened.
 * A contractor-specific override wins over the project rate.
 */
export function findRate(rates: RateVersion[], task: Task): RateVersion | undefined {
  const at = ms(task.workedAt);
  const inForce = rates.filter(
    (r) =>
      r.projectId === task.projectId &&
      ms(r.effectiveFrom) <= at &&
      (r.effectiveTo === undefined || at < ms(r.effectiveTo)) &&
      (r.contractorId === undefined || r.contractorId === task.contractorId),
  );
  const override = inForce.filter((r) => r.contractorId === task.contractorId);
  const pool = override.length ? override : inForce;
  // Latest effectiveFrom wins if versions overlap.
  return pool.sort((a, b) => ms(b.effectiveFrom) - ms(a.effectiveFrom))[0];
}

function hoursText(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/** Work pay for a task if it is approved, excluding any guaranteed amount. Used for bonuses. */
export function workCents(model: PayModel, task: Task): Cents {
  if (!isApproved(task)) return 0;
  switch (model.type) {
    case 'hourly':
      return prorate(model.hourlyCents, task.trackedSeconds, SECONDS_PER_HOUR);
    case 'per_task':
      return model.perTaskCents;
    case 'hybrid':
      return prorate(model.hourlyCents, task.trackedSeconds, SECONDS_PER_HOUR);
  }
}

/**
 * Prices one reviewed task. Only lines above zero are returned.
 * - hourly: approved → hours × rate; rejected → nothing
 * - per_task: approved → fixed amount; rejected → nothing
 * - hybrid: guaranteed amount whether approved or rejected, plus hours × rate if approved
 */
export function priceTask(task: Task, rate: RateVersion): PayLine[] {
  const base = { contractorId: task.contractorId, projectId: task.projectId, taskId: task.id, rateVersionId: rate.id };
  const lines: PayLine[] = [];
  const model = rate.model;
  const work = workCents(model, task);

  if (model.type === 'hybrid') {
    lines.push({
      ...base,
      type: 'guaranteed',
      amountCents: model.guaranteedCents,
      detail: `Guaranteed ${formatUsd(model.guaranteedCents)} per reviewed task${isApproved(task) ? '' : ' (rejected)'}`,
    });
  }
  if (work > 0) {
    const detail =
      model.type === 'per_task'
        ? `1 approved task × ${formatUsd(model.perTaskCents)}`
        : `${hoursText(task.trackedSeconds)} × ${formatUsd(model.hourlyCents)}/hr`;
    lines.push({ ...base, type: 'work', amountCents: work, detail });
  }
  return lines;
}
