import type { Queryable } from '@caspally/db';
import { findRate, priceTask, type PayLine, type ReviewStatus, type Task } from '@caspally/pay-engine';
import { addDays, loadStoredResult, PayRunError } from '@caspally/payrun';
import { APPEAL_WINDOW_DAYS } from './appeals.ts';
import { projectRatesFor } from './rates.ts';

/**
 * What a contractor sees in the portal. Every query is scoped to one contractor id, which comes from
 * their sign-in, never from the request. Reviewer and finance names are never shown; hold reasons
 * are shown only when the contractor can fix them (payout account, tax form).
 */

const iso = (d: Date | string | number) => new Date(d).toISOString();
const n = (v: string | number | null | undefined) => Number(v ?? 0);

export interface PortalProfile {
  id: string;
  displayName: string;
  country: string;
  status: string;
  email: string | null;
  payout: { rail: 'paypal' | 'stripe' | null; verified: boolean };
  taxForm: { type: string | null; received: boolean };
  projects: Array<{ id: string; name: string }>;
}

export async function portalProfile(db: Queryable, contractorId: string): Promise<PortalProfile | null> {
  const c = (await db.query<{ id: string; display_name: string; country_code: string; status: string; email: string | null; payout_rail: 'paypal' | 'stripe' | null; payout_verified_at: Date | null; tax_form_type: string | null; tax_form_received_at: Date | null }>(
    `SELECT id, display_name, country_code, status, email, payout_rail, payout_verified_at, tax_form_type, tax_form_received_at FROM contractors WHERE id = $1`,
    [contractorId],
  )).rows[0];
  if (!c) return null;
  const projects = (await db.query<{ id: string; name: string }>(`SELECT p.id, p.name FROM project_members m JOIN projects p ON p.id = m.project_id WHERE m.contractor_id = $1 ORDER BY p.name`, [contractorId])).rows;
  return {
    id: c.id,
    displayName: c.display_name,
    country: c.country_code,
    status: c.status,
    email: c.email,
    payout: { rail: c.payout_rail, verified: c.payout_verified_at !== null },
    taxForm: { type: c.tax_form_type, received: c.tax_form_received_at !== null },
    projects,
  };
}

export interface PortalLine {
  projectId: string;
  projectName: string;
  type: PayLine['type'];
  amountCents: number;
  taskId: string | null;
  bonusId: string | null;
  detail: string;
}

export interface NextPayment {
  runId: string;
  week: { start: string; end: string };
  cutoff: string;
  /** Thursday after the cut-off; Friday is kept for retries. */
  payday: string;
  /**
   * estimate: the week's review cut-off has not passed, so more tasks may be added.
   * pending_signoff: the cut-off passed; leads and finance sign off on Wednesday.
   * checking: finance is checking this payment before it is sent.
   * approved: approved and waiting to be sent.
   */
  state: 'estimate' | 'pending_signoff' | 'checking' | 'approved';
  totalCents: number;
  workCents: number;
  bonusCents: number;
  adjustmentCents: number;
  lines: PortalLine[];
  /** Things the contractor must do before they can be paid. */
  actions: string[];
  calculatedAt: string;
}

export interface PortalSummary {
  next: NextPayment | null;
  /** Approved payments not yet sent. */
  approved: Array<{ runId: string; totalCents: number; rail: string; status: string; payday: string }>;
  /** Reviewed tasks that will be paid in a run after the next one, priced from current pay terms. */
  later: { tasks: number; cents: number; firstCutoff: string | null };
  waiting: { tasks: number; oldestDays: number; underAppeal: number };
  actions: string[];
}

function paydayFor(cutoff: Date | string): string {
  // The cut-off is Tuesday 23:59:59.999 UTC; payouts go out on Thursday.
  return iso(addDays(new Date(new Date(cutoff).getTime() + 1), 1)).slice(0, 10);
}

function accountActions(p: PortalProfile): string[] {
  const out: string[] = [];
  if (!p.payout.rail) out.push('Connect a PayPal or Stripe account so we can pay you.');
  else if (!p.payout.verified) out.push(`Finish verifying your ${p.payout.rail === 'stripe' ? 'Stripe' : 'PayPal'} account so we can pay you.`);
  if (!p.taxForm.received) out.push('Submit your tax form (W-9 if you are a US person, W-8BEN otherwise).');
  return out;
}

export async function portalSummary(db: Queryable, contractorId: string, now = new Date()): Promise<PortalSummary> {
  const profile = await portalProfile(db, contractorId);
  if (!profile) throw new PayRunError('not_found', 'Contractor not found.');
  const projectNames = new Map((await db.query<{ id: string; name: string }>(`SELECT id, name FROM projects`)).rows.map((r) => [r.id, r.name]));
  const actions = accountActions(profile);

  // The earliest run not yet approved that has a calculation including this contractor.
  const runs = (await db.query<{ id: string; period_start: Date; cutoff: Date; status: string; current_calculation_id: string | null }>(
    `SELECT id, period_start, cutoff, status, current_calculation_id::text FROM pay_runs WHERE status IN ('open', 'calculated') AND current_calculation_id IS NOT NULL ORDER BY period_start`,
  )).rows;
  let next: NextPayment | null = null;
  const inNext = new Set<string>();
  for (const run of runs) {
    const calc = await loadStoredResult(db, run.current_calculation_id as string);
    for (const id of calc.stored.engine.settledTaskIds) inNext.add(id);
    if (next) continue;
    const pay = calc.stored.engine.payments.find((p) => p.contractorId === contractorId);
    if (!pay) continue;
    const exceptions = (await db.query<{ flag_code: string; resolution: string | null }>(
      `SELECT flag_code, resolution FROM run_exceptions WHERE run_id = $1 AND contractor_id = $2 AND calculation_id = $3`,
      [run.id, contractorId, run.current_calculation_id],
    )).rows;
    const held = exceptions.some((e) => e.resolution === 'hold' || e.flag_code === 'manual_hold');
    const fixable: string[] = [];
    if (exceptions.some((e) => e.flag_code === 'no_payout_account')) fixable.push('Connect and verify a payout account, or this payment will wait for a later run.');
    if (exceptions.some((e) => e.flag_code === 'tax_form_missing')) fixable.push('Submit your tax form, or this payment may wait for a later run.');
    const sum = (types: PayLine['type'][]) => pay.lines.filter((l) => types.includes(l.type)).reduce((s, l) => s + l.amountCents, 0);
    next = {
      runId: run.id,
      week: { start: iso(run.period_start), end: iso(addDays(new Date(run.period_start), 7)) },
      cutoff: iso(run.cutoff),
      payday: paydayFor(run.cutoff),
      state: held ? 'checking' : calc.kind === 'preview' ? 'estimate' : 'pending_signoff',
      totalCents: pay.totalCents,
      workCents: sum(['work', 'guaranteed']),
      bonusCents: sum(['bonus']),
      adjustmentCents: sum(['adjustment']),
      lines: pay.lines.map((l) => ({ projectId: l.projectId, projectName: projectNames.get(l.projectId) ?? l.projectId, type: l.type, amountCents: l.amountCents, taskId: l.taskId ?? null, bonusId: l.bonusId ?? null, detail: l.detail })),
      actions: fixable,
      calculatedAt: iso(calc.calculatedAt),
    };
  }

  const approved = (await db.query<{ run_id: string; amount_cents: string; rail: string; status: string; cutoff: Date }>(
    `SELECT po.run_id, po.amount_cents, po.rail, po.status, r.cutoff FROM payouts po JOIN pay_runs r ON r.id = po.run_id
     WHERE po.contractor_id = $1 AND po.status IN ('queued', 'sending', 'sent', 'unclaimed', 'failed', 'returned', 'carried_over', 'held') ORDER BY r.period_start DESC LIMIT 5`,
    [contractorId],
  )).rows.map((r) => ({ runId: r.run_id, totalCents: n(r.amount_cents), rail: r.rail, status: r.status, payday: paydayFor(r.cutoff) }));

  // Reviewed, unpaid tasks not in any calculated run yet: they go into the first run whose cut-off is after their review.
  const pending = (await db.query<{ id: string; project_id: string; work_date: string | null; submitted_at: Date; status: ReviewStatus; decided_at: Date | null; tracked: number; under_appeal: boolean }>(
    `SELECT t.id, t.project_id, t.work_date::text AS work_date, t.submitted_at, s.status, s.decided_at,
            COALESCE((SELECT sum(ws.tracked_seconds) FROM work_sessions ws WHERE ws.task_id = t.id), 0)::int AS tracked,
            EXISTS (SELECT 1 FROM appeals a WHERE a.task_id = t.id AND a.status = 'open') AS under_appeal
     FROM tasks t JOIN task_review_status s ON s.task_id = t.id
     WHERE t.contractor_id = $1 AND t.paid_in_run_id IS NULL`,
    [contractorId],
  )).rows;
  const rates = await projectRatesFor(db, [...new Set(pending.map((t) => t.project_id))]);
  let laterTasks = 0;
  let laterCents = 0;
  let waitingTasks = 0;
  let oldest = 0;
  let underAppeal = 0;
  for (const t of pending) {
    const workedAt = t.work_date ? `${t.work_date}T12:00:00Z` : iso(t.submitted_at);
    if (t.under_appeal) {
      underAppeal += 1;
      continue;
    }
    if (t.status === 'submitted') {
      waitingTasks += 1;
      oldest = Math.max(oldest, Math.floor((now.getTime() - Date.parse(workedAt)) / 86_400_000));
      continue;
    }
    if (inNext.has(t.id)) continue;
    const task: Task = { id: t.id, projectId: t.project_id, contractorId, workedAt, trackedSeconds: t.tracked, activityPercent: 100, status: t.status, reviewedAt: iso(t.decided_at as Date) };
    const rate = findRate(rates, task);
    laterTasks += 1;
    if (rate) laterCents += priceTask(task, rate).reduce((s, l) => s + l.amountCents, 0);
  }
  // The next cut-off after now: Tuesday 23:59:59.999 UTC.
  const d = new Date(now);
  const daysToTue = (2 - d.getUTCDay() + 7) % 7;
  let cut = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + daysToTue, 23, 59, 59, 999);
  if (cut < now.getTime()) cut += 7 * 86_400_000;

  return {
    next,
    approved,
    later: { tasks: laterTasks, cents: laterCents, firstCutoff: laterTasks ? iso(cut) : null },
    waiting: { tasks: waitingTasks, oldestDays: oldest, underAppeal },
    actions,
  };
}

export interface PortalTask {
  id: string;
  projectId: string;
  projectName: string;
  workDate: string | null;
  submittedAt: string;
  trackedSeconds: number;
  claimedSeconds: number | null;
  status: ReviewStatus;
  decidedAt: string | null;
  decidedBy: 'auto-qa' | 'reviewer' | null;
  reasonLabel: string | null;
  note: string | null;
  paidInRunId: string | null;
  paidCents: number;
  waitingDays: number | null;
  appeal: { id: string; status: string; decisionNote: string | null; filedAt: string } | null;
  appealUntil: string | null;
}

export async function portalTasks(db: Queryable, contractorId: string, opts: { filter?: 'all' | 'waiting' | 'approved' | 'rejected'; limit?: number; offset?: number } = {}, now = new Date()): Promise<{ total: number; rows: PortalTask[] }> {
  const filter = opts.filter ?? 'all';
  const where = `t.contractor_id = $1 AND ($2 = 'all' OR ($2 = 'waiting' AND s.status = 'submitted') OR ($2 = 'approved' AND s.status IN ('approved', 'auto_approved')) OR ($2 = 'rejected' AND s.status = 'rejected'))`;
  const total = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM tasks t JOIN task_review_status s ON s.task_id = t.id WHERE ${where}`, [contractorId, filter])).rows[0]?.n ?? 0;
  const rows = (await db.query<{
    id: string; project_id: string; project_name: string; work_date: string | null; submitted_at: Date; tracked: number; claimed_seconds: number | null; status: ReviewStatus;
    decided_at: Date | null; reviewer_id: string | null; reason_label: string | null; note: string | null; paid_in_run_id: string | null; paid_cents: string;
    appeal_id: string | null; appeal_status: string | null; appeal_note: string | null; appeal_filed: Date | null;
  }>(
    `SELECT t.id, t.project_id, p.name AS project_name, t.work_date::text AS work_date, t.submitted_at, t.claimed_seconds,
            COALESCE((SELECT sum(ws.tracked_seconds) FROM work_sessions ws WHERE ws.task_id = t.id), 0)::int AS tracked,
            s.status, s.decided_at, s.reviewer_id, rc.label AS reason_label, s.note, t.paid_in_run_id,
            COALESCE((SELECT sum(pl.amount_cents) FROM pay_lines pl WHERE pl.task_id = t.id), 0) AS paid_cents,
            a.id::text AS appeal_id, a.status AS appeal_status, a.decision_note AS appeal_note, a.filed_at AS appeal_filed
     FROM tasks t JOIN task_review_status s ON s.task_id = t.id JOIN projects p ON p.id = t.project_id
     LEFT JOIN reason_codes rc ON rc.code = s.reason_code LEFT JOIN appeals a ON a.task_id = t.id
     WHERE ${where}
     ORDER BY COALESCE(t.work_date, t.submitted_at::date) DESC, t.id DESC
     LIMIT $3 OFFSET $4`,
    [contractorId, filter, Math.min(opts.limit ?? 50, 200), opts.offset ?? 0],
  )).rows;
  return {
    total,
    rows: rows.map((r) => {
      const workedAt = r.work_date ? `${r.work_date}T12:00:00Z` : iso(r.submitted_at);
      const deadline = r.status === 'rejected' && r.decided_at ? new Date(r.decided_at).getTime() + APPEAL_WINDOW_DAYS * 86_400_000 : null;
      return {
        id: r.id,
        projectId: r.project_id,
        projectName: r.project_name,
        workDate: r.work_date,
        submittedAt: iso(r.submitted_at),
        trackedSeconds: r.tracked,
        claimedSeconds: r.claimed_seconds,
        status: r.status,
        decidedAt: r.decided_at ? iso(r.decided_at) : null,
        decidedBy: r.status === 'submitted' ? null : r.reviewer_id === 'auto-qa' ? 'auto-qa' : 'reviewer',
        reasonLabel: r.reason_label,
        // A note added when an appeal overturned the decision is shown through the appeal instead.
        note: r.note,
        paidInRunId: r.paid_in_run_id,
        paidCents: n(r.paid_cents),
        waitingDays: r.status === 'submitted' ? Math.floor((now.getTime() - Date.parse(workedAt)) / 86_400_000) : null,
        appeal: r.appeal_id ? { id: r.appeal_id, status: r.appeal_status as string, decisionNote: r.appeal_note, filedAt: iso(r.appeal_filed as Date) } : null,
        appealUntil: deadline !== null && !r.appeal_id && now.getTime() <= deadline ? iso(deadline) : null,
      };
    }),
  };
}

export interface PortalPaymentRow {
  runId: string;
  week: { start: string; end: string };
  totalCents: number;
  rail: string | null;
  payoutStatus: string | null;
  approvedAt: string | null;
}

/** Approved runs the contractor was paid in, newest first. */
export async function portalPayments(db: Queryable, contractorId: string): Promise<PortalPaymentRow[]> {
  const rows = (await db.query<{ run_id: string; period_start: Date; total: string; rail: string | null; status: string | null; approved_at: Date | null }>(
    `SELECT r.id AS run_id, r.period_start, sum(pl.amount_cents) AS total, po.rail, po.status, r.approved_at
     FROM pay_lines pl JOIN pay_runs r ON r.id = pl.run_id LEFT JOIN payouts po ON po.run_id = r.id AND po.contractor_id = pl.contractor_id
     WHERE pl.contractor_id = $1 GROUP BY r.id, r.period_start, po.rail, po.status, r.approved_at ORDER BY r.period_start DESC LIMIT 104`,
    [contractorId],
  )).rows;
  return rows.map((r) => ({ runId: r.run_id, week: { start: iso(r.period_start), end: iso(addDays(new Date(r.period_start), 7)) }, totalCents: n(r.total), rail: r.rail, payoutStatus: r.status, approvedAt: r.approved_at ? iso(r.approved_at) : null }));
}

export async function portalPayment(db: Queryable, contractorId: string, runId: string): Promise<{ runId: string; totalCents: number; lines: PortalLine[] }> {
  const lines = (await db.query<{ project_id: string; project_name: string; line_type: PayLine['type']; amount_cents: string; task_id: string | null; bonus_rule_id: string | null; detail: string }>(
    `SELECT pl.project_id, p.name AS project_name, pl.line_type, pl.amount_cents, pl.task_id, pl.bonus_rule_id, pl.detail
     FROM pay_lines pl JOIN projects p ON p.id = pl.project_id WHERE pl.contractor_id = $1 AND pl.run_id = $2 ORDER BY pl.id`,
    [contractorId, runId],
  )).rows;
  if (!lines.length) throw new PayRunError('not_found', 'No payment for you in this run.');
  const out = lines.map((l) => ({ projectId: l.project_id, projectName: l.project_name, type: l.line_type, amountCents: n(l.amount_cents), taskId: l.task_id, bonusId: l.bonus_rule_id, detail: l.detail }));
  return { runId, totalCents: out.reduce((s, l) => s + l.amountCents, 0), lines: out };
}
