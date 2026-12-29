import type { Queryable } from '@caspally/db';
import type { Adjustment, BonusRule, BonusRuleBody, Contractor, PayModel, RateVersion, ReviewStatus, RunInput, Task } from '@caspally/pay-engine';
import { addDays } from './weeks.ts';

export interface RunRow {
  id: string;
  period_start: Date;
  cutoff: Date;
  status: 'open' | 'calculated' | 'approved' | 'paying' | 'paid' | 'closed';
  current_calculation_id: string | null;
  approved_calculation_id: string | null;
}

const iso = (d: Date | string) => new Date(d).toISOString();
const n = (v: string | number | null | undefined) => Number(v ?? 0);

/**
 * Reads everything the pay engine needs for a run, straight from the database:
 * - every unpaid task, plus paid tasks worked in the run's week (for the weekly hours check)
 * - all pay terms, approved bonuses and contractors
 * - bonus amounts already paid (for caps and one-time bonuses) and each contractor's recent average (for spikes)
 */
export async function loadRunInput(db: Queryable, run: Pick<RunRow, 'id' | 'period_start' | 'cutoff'>): Promise<RunInput> {
  const periodStart = new Date(run.period_start);
  const periodEnd = addDays(periodStart, 7);

  const taskRows = (
    await db.query<{
      id: string;
      project_id: string;
      contractor_id: string;
      work_date: string | null;
      submitted_at: Date;
      claimed_seconds: number | null;
      paid_in_run_id: string | null;
      status: ReviewStatus;
      decided_at: Date | null;
      tracked: number;
      activity: string | number | null;
      under_appeal: boolean;
    }>(
      `SELECT t.id, t.project_id, t.contractor_id, t.work_date::text AS work_date, t.submitted_at, t.claimed_seconds, t.paid_in_run_id,
              s.status, s.decided_at,
              COALESCE((SELECT sum(ws.tracked_seconds) FROM work_sessions ws WHERE ws.task_id = t.id), 0)::int AS tracked,
              (SELECT avg(ab.activity_percent) FROM activity_blocks ab JOIN work_sessions ws ON ws.id = ab.session_id WHERE ws.task_id = t.id) AS activity,
              EXISTS (SELECT 1 FROM appeals a WHERE a.task_id = t.id AND a.status = 'open') AS under_appeal
       FROM tasks t JOIN task_review_status s ON s.task_id = t.id
       WHERE t.paid_in_run_id IS NULL
          OR (COALESCE(t.work_date, (t.submitted_at AT TIME ZONE 'UTC')::date) >= $1::date
              AND COALESCE(t.work_date, (t.submitted_at AT TIME ZONE 'UTC')::date) < $2::date)
       ORDER BY t.id`,
      [iso(periodStart).slice(0, 10), iso(periodEnd).slice(0, 10)],
    )
  ).rows;

  const tasks: Task[] = taskRows.map((r) => {
    const t: Task = {
      id: r.id,
      projectId: r.project_id,
      contractorId: r.contractor_id,
      // Noon UTC on the work date, so a rate change at midnight never splits a day.
      workedAt: r.work_date ? `${r.work_date}T12:00:00Z` : iso(r.submitted_at),
      trackedSeconds: r.tracked,
      // No activity data (for example per-task work with no tracked time) is not low activity.
      activityPercent: r.activity === null ? 100 : Math.round(Number(r.activity)),
      status: r.status,
    };
    if (r.decided_at && r.status !== 'submitted') t.reviewedAt = iso(r.decided_at);
    if (r.claimed_seconds !== null) t.claimedSeconds = r.claimed_seconds;
    if (r.paid_in_run_id) t.paidInRunId = r.paid_in_run_id;
    if (r.under_appeal && !r.paid_in_run_id) t.underAppeal = true;
    return t;
  });

  const rates: RateVersion[] = (
    await db.query<{ id: string; project_id: string; contractor_id: string | null; pay_model: PayModel['type']; hourly_cents: string | null; per_task_cents: string | null; guaranteed_cents: string | null; effective_from: Date; effective_to: Date | null }>(
      `SELECT * FROM rate_versions ORDER BY id`,
    )
  ).rows.map((r) => {
    const model: PayModel =
      r.pay_model === 'hourly'
        ? { type: 'hourly', hourlyCents: n(r.hourly_cents) }
        : r.pay_model === 'per_task'
          ? { type: 'per_task', perTaskCents: n(r.per_task_cents) }
          : { type: 'hybrid', guaranteedCents: n(r.guaranteed_cents), hourlyCents: n(r.hourly_cents) };
    const rate: RateVersion = { id: r.id, projectId: r.project_id, model, effectiveFrom: iso(r.effective_from) };
    if (r.contractor_id) rate.contractorId = r.contractor_id;
    if (r.effective_to) rate.effectiveTo = iso(r.effective_to);
    return rate;
  });

  const bonusRows = (
    await db.query<{ id: string; project_id: string; template: BonusRuleBody['template']; params: Record<string, unknown>; starts_at: Date; ends_at: Date; cap_cents: string | null }>(
      `SELECT id, project_id, template, params, starts_at, ends_at, cap_cents FROM bonus_rules WHERE status = 'approved' ORDER BY id`,
    )
  ).rows;
  const bonuses: BonusRule[] = bonusRows.map((b) => {
    const rule: BonusRule = { id: b.id, projectId: b.project_id, status: 'approved', startsAt: iso(b.starts_at), endsAt: iso(b.ends_at), rule: { ...b.params, template: b.template } as BonusRuleBody };
    if (b.cap_cents !== null) rule.capCents = n(b.cap_cents);
    return rule;
  });

  const spentRows = (
    await db.query<{ bonus_rule_id: string; contractor_id: string; template: string; cents: string }>(
      `SELECT pl.bonus_rule_id, pl.contractor_id, br.template, sum(pl.amount_cents) AS cents
       FROM pay_lines pl JOIN bonus_rules br ON br.id = pl.bonus_rule_id
       WHERE pl.line_type = 'bonus' GROUP BY 1, 2, 3`,
    )
  ).rows;
  const bonusSpentCents: Record<string, number> = {};
  const oneTimePaid: Array<{ bonusId: string; contractorId: string }> = [];
  for (const r of spentRows) {
    bonusSpentCents[r.bonus_rule_id] = (bonusSpentCents[r.bonus_rule_id] ?? 0) + n(r.cents);
    if (r.template === 'one_time') oneTimePaid.push({ bonusId: r.bonus_rule_id, contractorId: r.contractor_id });
  }

  // Average per-run pay over the last four approved runs before this one, counting only runs the contractor was paid in.
  const averages = new Map(
    (
      await db.query<{ contractor_id: string; avg: string }>(
        `SELECT contractor_id, round(avg(total)) AS avg FROM (
           SELECT pl.contractor_id, pl.run_id, sum(pl.amount_cents) AS total FROM pay_lines pl
           WHERE pl.run_id IN (SELECT id FROM pay_runs WHERE status IN ('approved', 'paying', 'paid', 'closed') AND period_start < $1 ORDER BY period_start DESC LIMIT 4)
           GROUP BY 1, 2) x
         GROUP BY 1`,
        [iso(periodStart)],
      )
    ).rows.map((r) => [r.contractor_id, n(r.avg)]),
  );

  const contractors: Contractor[] = (
    await db.query<{ id: string; payout_rail: 'paypal' | 'stripe' | null; payout_verified_at: Date | null; tax_form_received_at: Date | null }>(
      `SELECT id, payout_rail, payout_verified_at, tax_form_received_at FROM contractors ORDER BY id`,
    )
  ).rows.map((c) => {
    const out: Contractor = { id: c.id, taxFormComplete: c.tax_form_received_at !== null };
    if (c.payout_rail) out.payout = { rail: c.payout_rail, verified: c.payout_verified_at !== null };
    const avg = averages.get(c.id);
    if (avg !== undefined) out.fourWeekAverageCents = avg;
    return out;
  });

  // Corrections approved by the run's cut-off and not yet paid (for example an appeal overturned after the task was paid).
  const adjustments: Adjustment[] = (
    await db.query<{ id: string; contractor_id: string; project_id: string; amount_cents: string; reason: string; approved_by: string; task_id: string | null }>(
      `SELECT id::text, contractor_id, project_id, amount_cents, reason, approved_by, task_id FROM adjustments WHERE paid_in_run_id IS NULL AND created_at <= $1 ORDER BY id`,
      [iso(run.cutoff)],
    )
  ).rows.map((a) => {
    const out: Adjustment = { id: a.id, contractorId: a.contractor_id, projectId: a.project_id, amountCents: n(a.amount_cents), reason: a.reason, approvedBy: a.approved_by };
    if (a.task_id) out.taskId = a.task_id;
    return out;
  });

  return { runId: run.id, periodStart: iso(periodStart), cutoff: iso(run.cutoff), tasks, rates, bonuses, contractors, bonusSpentCents, oneTimePaid, adjustments };
}
