import type { Db, Queryable } from '@caspally/db';
import { notify, staffFor } from '@caspally/notify';
import { findRate, formatUsd, priceTask, type Task } from '@caspally/pay-engine';
import { audit, PayRunError, type Actor } from '@caspally/payrun';
import { projectRatesFor } from './rates.ts';

/** How long after a rejection the contractor can appeal it. */
export const APPEAL_WINDOW_DAYS = 14;

export interface AppealView {
  id: string;
  taskId: string;
  contractorId: string;
  contractorName: string;
  projectId: string;
  projectName: string;
  workDate: string | null;
  message: string;
  filedAt: string;
  status: 'open' | 'overturned' | 'upheld' | 'withdrawn';
  rejection: { reasonCode: string | null; reasonLabel: string | null; note: string | null; decidedAt: string; reviewerId: string; reviewerName: string };
  decidedBy: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  /** Set when an overturn was paid as a correction because the task had already been settled. */
  adjustment: { id: string; amountCents: number; paidInRunId: string | null } | null;
  taskPaidInRunId: string | null;
  /** What an overturn would add, from the pay terms in force on the work date. */
  overturnValueCents: number | null;
  can: { decide: boolean; reason?: string };
}

const iso = (d: Date | string | number) => new Date(d).toISOString();
const canSee = (a: Actor, projectId: string) => a.projectIds === 'all' || a.projectIds.includes(projectId);

/** What the task pays approved minus what it pays rejected: the amount an overturn is worth. */
async function overturnValue(db: Queryable, taskId: string): Promise<number | null> {
  const t = (await db.query<{ id: string; project_id: string; contractor_id: string; work_date: string | null; submitted_at: Date; tracked: number }>(
    `SELECT t.id, t.project_id, t.contractor_id, t.work_date::text AS work_date, t.submitted_at,
            COALESCE((SELECT sum(ws.tracked_seconds) FROM work_sessions ws WHERE ws.task_id = t.id), 0)::int AS tracked
     FROM tasks t WHERE t.id = $1`,
    [taskId],
  )).rows[0];
  if (!t) return null;
  const workedAt = t.work_date ? `${t.work_date}T12:00:00Z` : iso(t.submitted_at);
  const base: Task = { id: t.id, projectId: t.project_id, contractorId: t.contractor_id, workedAt, trackedSeconds: t.tracked, activityPercent: 100, status: 'approved', reviewedAt: workedAt };
  const rate = findRate(await projectRatesFor(db, t.project_id), base);
  if (!rate) return null;
  const sum = (x: Task) => priceTask(x, rate).reduce((s, l) => s + l.amountCents, 0);
  return sum(base) - sum({ ...base, status: 'rejected' });
}

type Row = {
  id: string; task_id: string; contractor_id: string; contractor_name: string; project_id: string; project_name: string; work_date: string | null; message: string; filed_at: Date;
  status: AppealView['status']; reason_code: string | null; reason_label: string | null; rejection_note: string | null; rejected_at: Date; reviewer_id: string; reviewer_name: string; decided_by: string | null;
  decided_by_name: string | null; decided_at: Date | null; decision_note: string | null; adjustment_id: string | null; adjustment_cents: string | null; adjustment_run: string | null; paid_in_run_id: string | null;
};

const SELECT = `SELECT a.id::text, a.task_id, a.contractor_id, c.display_name AS contractor_name, a.project_id, p.name AS project_name, t.work_date::text AS work_date,
                       a.message, a.filed_at, a.status, d.reason_code, rc.label AS reason_label, d.note AS rejection_note, d.decided_at AS rejected_at, d.reviewer_id, COALESCE(ru.display_name, d.reviewer_id) AS reviewer_name,
                       a.decided_by, du.display_name AS decided_by_name, a.decided_at, a.decision_note,
                       adj.id::text AS adjustment_id, adj.amount_cents AS adjustment_cents, adj.paid_in_run_id AS adjustment_run, t.paid_in_run_id
                FROM appeals a
                JOIN tasks t ON t.id = a.task_id JOIN contractors c ON c.id = a.contractor_id JOIN projects p ON p.id = a.project_id
                JOIN review_decisions d ON d.id = a.decision_id LEFT JOIN reason_codes rc ON rc.code = d.reason_code
                LEFT JOIN staff_users du ON du.id = a.decided_by LEFT JOIN staff_users ru ON ru.id = d.reviewer_id LEFT JOIN adjustments adj ON adj.id = a.adjustment_id`;

/** Active leads on the project who did not make the rejection. */
async function otherLeads(db: Queryable, projectId: string, reviewerId: string): Promise<string[]> {
  return (await staffFor(db, { projectId, roles: ['lead'] })).map((r) => r.id).filter((id) => id !== reviewerId);
}

/**
 * Who may decide: a lead on the project who did not make the rejection. When no such lead exists
 * (the only lead made it), finance decides instead, so no appeal is left waiting. Admins never decide.
 */
function decideBlock(r: Row, actor: Actor | null, leadsAvailable: boolean): AppealView['can'] {
  if (!actor || r.status !== 'open') return { decide: false };
  if (r.reviewer_id === actor.id) return { decide: false, reason: 'You made the original decision, so someone else must decide the appeal.' };
  if (actor.role === 'lead' && canSee(actor, r.project_id)) return { decide: true };
  if (actor.role === 'finance') {
    return leadsAvailable ? { decide: false, reason: 'A project lead decides this appeal. Finance decides only when the project’s only lead made the rejection.' } : { decide: true };
  }
  return { decide: false, reason: 'Project leads decide appeals on their projects.' };
}

async function toView(db: Queryable, r: Row, actor: Actor | null): Promise<AppealView> {
  return {
    id: r.id,
    taskId: r.task_id,
    contractorId: r.contractor_id,
    contractorName: r.contractor_name,
    projectId: r.project_id,
    projectName: r.project_name,
    workDate: r.work_date,
    message: r.message,
    filedAt: iso(r.filed_at),
    status: r.status,
    rejection: { reasonCode: r.reason_code, reasonLabel: r.reason_label, note: r.rejection_note, decidedAt: iso(r.rejected_at), reviewerId: r.reviewer_id, reviewerName: r.reviewer_name },
    decidedBy: r.decided_by,
    decidedByName: r.decided_by_name,
    decidedAt: r.decided_at ? iso(r.decided_at) : null,
    decisionNote: r.decision_note,
    adjustment: r.adjustment_id ? { id: r.adjustment_id, amountCents: Number(r.adjustment_cents), paidInRunId: r.adjustment_run } : null,
    taskPaidInRunId: r.paid_in_run_id,
    overturnValueCents: r.status === 'open' ? await overturnValue(db, r.task_id) : null,
    can: decideBlock(r, actor, r.status === 'open' && actor ? (await otherLeads(db, r.project_id, r.reviewer_id)).length > 0 : true),
  };
}

/**
 * A contractor appeals a rejection, within 14 days of it. One appeal per task. While the appeal is
 * open, an unpaid task waits instead of being settled, so the outcome can still change its pay.
 */
export async function fileAppeal(db: Db, contractorId: string, taskId: string, message: string, now = new Date()): Promise<{ id: string }> {
  const text = message?.trim() ?? '';
  if (text.length < 10) throw new PayRunError('invalid', 'Explain why the rejection is wrong (at least 10 characters).');
  if (text.length > 4000) throw new PayRunError('invalid', 'Keep the appeal under 4,000 characters.');
  return db.transaction(async (tx) => {
    const t = (await tx.query<{ contractor_id: string; project_id: string; project_name: string; status: string; decided_at: Date | null; decision_id: string | null }>(
      `SELECT t.contractor_id, t.project_id, p.name AS project_name, s.status, s.decided_at,
              (SELECT d.id::text FROM review_decisions d WHERE d.task_id = t.id ORDER BY d.decided_at DESC, d.id DESC LIMIT 1) AS decision_id
       FROM tasks t JOIN task_review_status s ON s.task_id = t.id JOIN projects p ON p.id = t.project_id
       WHERE t.id = $1 FOR UPDATE OF t`,
      [taskId],
    )).rows[0];
    if (!t || t.contractor_id !== contractorId) throw new PayRunError('not_found', 'Task not found.');
    if (t.status !== 'rejected' || !t.decision_id || !t.decided_at) throw new PayRunError('conflict', 'Only a rejected task can be appealed.');
    const existing = (await tx.query(`SELECT 1 FROM appeals WHERE task_id = $1`, [taskId])).rows.length;
    if (existing) throw new PayRunError('conflict', 'This task has already been appealed. Each task can be appealed once.');
    const deadline = new Date(t.decided_at).getTime() + APPEAL_WINDOW_DAYS * 86_400_000;
    if (now.getTime() > deadline) throw new PayRunError('conflict', `The ${APPEAL_WINDOW_DAYS}-day appeal window for this task closed on ${iso(deadline).slice(0, 10)}.`);
    const id = (await tx.query<{ id: string }>(
      `INSERT INTO appeals (task_id, contractor_id, project_id, decision_id, message, filed_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text`,
      [taskId, contractorId, t.project_id, t.decision_id, text, now.toISOString()],
    )).rows[0]?.id as string;
    await audit(tx, contractorId, 'appeal_filed', 'appeal', id, null, { taskId, message: text });
    // The leads who can decide it; if the only lead made the rejection, finance instead.
    const reviewer = (await tx.query<{ reviewer_id: string }>(`SELECT reviewer_id FROM review_decisions WHERE id = $1`, [t.decision_id])).rows[0]?.reviewer_id ?? '';
    const leadIds = await otherLeads(tx, t.project_id, reviewer);
    const deciders = leadIds.length ? leadIds.map((id) => ({ type: 'staff' as const, id })) : (await staffFor(tx, { roles: ['finance'] })).filter((f) => f.id !== reviewer);
    await notify(
      tx,
      deciders.map((l) => ({ recipient: l, kind: 'appeal_filed' as const, title: `Appeal on ${t.project_name} task ${taskId}`, body: text.slice(0, 600), link: '#appeals', dedupeKey: `appeal-filed:${id}:${l.id}` })),
    );
    return { id };
  });
}

export async function withdrawAppeal(db: Db, contractorId: string, appealId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const a = (await tx.query<{ contractor_id: string; status: string }>(`SELECT contractor_id, status FROM appeals WHERE id = $1 FOR UPDATE`, [appealId])).rows[0];
    if (!a || a.contractor_id !== contractorId) throw new PayRunError('not_found', 'Appeal not found.');
    if (a.status !== 'open') throw new PayRunError('conflict', `This appeal is already ${a.status}.`);
    await tx.query(`UPDATE appeals SET status = 'withdrawn' WHERE id = $1`, [appealId]);
    await audit(tx, contractorId, 'appeal_withdrawn', 'appeal', appealId, { status: 'open' }, { status: 'withdrawn' });
  });
}

export async function listAppeals(db: Queryable, actor: Actor, opts: { status?: 'open' | 'decided' | 'all' } = {}): Promise<AppealView[]> {
  if (actor.role === 'reviewer') throw new PayRunError('forbidden', 'Appeals are decided by project leads.');
  const status = opts.status ?? 'open';
  const rows = (
    await db.query<Row>(
      `${SELECT} WHERE ($1::text[] IS NULL OR a.project_id = ANY($1))
         AND ($2 = 'all' OR ($2 = 'open' AND a.status = 'open') OR ($2 = 'decided' AND a.status <> 'open'))
       ORDER BY a.filed_at ${status === 'open' ? 'ASC' : 'DESC'} LIMIT 300`,
      [actor.projectIds === 'all' ? null : actor.projectIds, status],
    )
  ).rows;
  return Promise.all(rows.map((r) => toView(db, r, actor)));
}

export async function contractorAppeals(db: Queryable, contractorId: string): Promise<AppealView[]> {
  const rows = (await db.query<Row>(`${SELECT} WHERE a.contractor_id = $1 ORDER BY a.filed_at DESC LIMIT 200`, [contractorId])).rows;
  // Contractors do not see who reviewed or decided, only the outcome and the note.
  return (await Promise.all(rows.map((r) => toView(db, r, null)))).map((v) => ({ ...v, rejection: { ...v.rejection, reviewerId: '', reviewerName: '' }, decidedBy: null, decidedByName: null }));
}

/**
 * A project lead decides an appeal, with a note the contractor sees; finance decides when the
 * project's only lead made the rejection. The decider is never the person who made the original decision.
 * - Overturned, task not yet paid: a new "approved" decision; the task is paid in the next run.
 * - Overturned, task already settled as rejected: its decision is locked, so the difference is paid
 *   as an adjustment line in the next run.
 * - Upheld: the rejection stands and the task is settled in the next run.
 */
export async function decideAppeal(db: Db, actor: Actor, appealId: string, input: { outcome: 'overturned' | 'upheld'; note: string }, now = new Date()): Promise<AppealView> {
  const note = input.note?.trim();
  if (!note) throw new PayRunError('invalid', 'Write a note explaining the decision. The contractor sees it.');
  await db.transaction(async (tx) => {
    const a = (await tx.query<{ id: string; task_id: string; contractor_id: string; project_id: string; status: string; reviewer_id: string; paid_in_run_id: string | null }>(
      `SELECT a.id::text, a.task_id, a.contractor_id, a.project_id, a.status, d.reviewer_id, t.paid_in_run_id
       FROM appeals a JOIN review_decisions d ON d.id = a.decision_id JOIN tasks t ON t.id = a.task_id WHERE a.id = $1 FOR UPDATE OF a, t`,
      [appealId],
    )).rows[0];
    if (!a || actor.role === 'reviewer' || !canSee(actor, a.project_id)) throw new PayRunError('not_found', 'Appeal not found.');
    if (a.reviewer_id === actor.id) throw new PayRunError('forbidden', 'You made the original decision, so someone else must decide the appeal.');
    if (actor.role === 'finance') {
      if ((await otherLeads(tx, a.project_id, a.reviewer_id)).length) throw new PayRunError('forbidden', 'A project lead decides this appeal. Finance decides only when the project’s only lead made the rejection.');
    } else if (actor.role !== 'lead') {
      throw new PayRunError('forbidden', 'Project leads decide appeals.');
    }
    if (a.status !== 'open') throw new PayRunError('conflict', `This appeal is already ${a.status}.`);

    let adjustmentId: string | null = null;
    let outcomeText: string;
    if (input.outcome === 'overturned') {
      if (!a.paid_in_run_id) {
        await tx.query(`INSERT INTO review_decisions (task_id, decision, reviewer_id, note, source, decided_at) VALUES ($1, 'approved', $2, $3, 'reviewer', $4)`, [a.task_id, actor.id, `Overturned on appeal: ${note}`, now.toISOString()]);
        outcomeText = 'The task is now approved and will be paid in the next weekly run.';
      } else {
        const value = await overturnValue(tx, a.task_id);
        if (value === null) throw new PayRunError('conflict', 'No pay terms are in force for this task’s work date, so the correction cannot be calculated. Ask finance.');
        if (value > 0) {
          adjustmentId = (await tx.query<{ id: string }>(
            `INSERT INTO adjustments (contractor_id, project_id, task_id, appeal_id, amount_cents, reason, approved_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id::text`,
            [a.contractor_id, a.project_id, a.task_id, appealId, value, `Appeal overturned for task ${a.task_id}`, actor.id, now.toISOString()],
          )).rows[0]?.id as string;
          outcomeText = `The task had already been settled as rejected, so ${formatUsd(value)} will be paid as a correction in the next weekly run.`;
        } else {
          outcomeText = 'The task was already paid in full, so there is nothing more to pay.';
        }
      }
    } else {
      outcomeText = 'The rejection stands.';
    }
    await tx.query(`UPDATE appeals SET status = $2, decided_by = $3, decided_at = $4, decision_note = $5, adjustment_id = $6 WHERE id = $1`, [appealId, input.outcome, actor.id, now.toISOString(), note, adjustmentId]);
    await audit(tx, actor.id, `appeal_${input.outcome}`, 'appeal', appealId, { status: 'open' }, { status: input.outcome, note, adjustmentId });
    await notify(tx, [
      {
        recipient: { type: 'contractor', id: a.contractor_id },
        kind: 'appeal_decided',
        title: `Your appeal on task ${a.task_id} was ${input.outcome === 'overturned' ? 'accepted' : 'not accepted'}`,
        body: `${outcomeText}\nNote from the project lead: ${note}`,
        link: '#tasks',
        dedupeKey: `appeal-decided:${appealId}`,
      },
    ]);
  });
  const r = (await db.query<Row>(`${SELECT} WHERE a.id = $1`, [appealId])).rows[0] as Row;
  return toView(db, r, actor);
}
