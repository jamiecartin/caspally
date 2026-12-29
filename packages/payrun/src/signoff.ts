import type { Db, Queryable } from '@caspally/db';
import { formatUsd } from '@caspally/pay-engine';
import { notify, type NewNotification } from '@caspally/notify';
import { audit, earlierOpenRuns, getRun, loadStoredResult } from './calculate.ts';
import { PayRunError, type Actor } from './errors.ts';
import { getSettings, releaseAt } from './settings.ts';

const HOLD_ONLY = new Set(['no_payout_account', 'pricing_error', 'unknown_contractor', 'manual_hold']);
const canSee = (a: Actor, projectId: string) => a.projectIds === 'all' || a.projectIds.includes(projectId);
const cleanNote = (note: string | undefined) => note?.trim() || null;

async function officialCalculation(tx: Queryable, runId: string, calculationId?: string) {
  const run = await getRun(tx, runId, true);
  if (run.status !== 'calculated') {
    throw new PayRunError('conflict', run.status === 'open' ? `Pay run ${runId} has no official calculation yet. It is calculated after the review cut-off.` : `Pay run ${runId} is already ${run.status}.`);
  }
  const current = run.current_calculation_id as string;
  if (calculationId !== undefined && calculationId !== current) {
    throw new PayRunError('conflict', 'The run was recalculated since you loaded it. Refresh and check the new numbers.');
  }
  return { run, calculationId: current, ...(await loadStoredResult(tx, current)) };
}

/** A project lead confirms their project's hours and total for the current official calculation. */
export async function confirmProject(db: Db, actor: Actor, runId: string, projectId: string, input: { calculationId: string; note?: string }) {
  if (actor.role !== 'lead' || !canSee(actor, projectId)) throw new PayRunError('forbidden', 'Only the project lead can confirm this project’s totals.');
  return db.transaction(async (tx) => {
    const { calculationId, stored } = await officialCalculation(tx, runId, input.calculationId);
    const cents = stored.engine.totals.byProject[projectId];
    if (cents === undefined) throw new PayRunError('invalid', `Project ${projectId} has nothing to pay in this run.`);
    const before = (await tx.query(`SELECT confirmed_by, confirmed_cents, calculation_id::text AS calculation_id FROM project_signoffs WHERE run_id = $1 AND project_id = $2`, [runId, projectId])).rows[0] ?? null;
    await tx.query(
      `INSERT INTO project_signoffs (run_id, project_id, confirmed_by, confirmed_cents, calculation_id, note, confirmed_at) VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (run_id, project_id) DO UPDATE SET confirmed_by = EXCLUDED.confirmed_by, confirmed_cents = EXCLUDED.confirmed_cents,
         calculation_id = EXCLUDED.calculation_id, note = EXCLUDED.note, confirmed_at = now()`,
      [runId, projectId, actor.id, cents, calculationId, cleanNote(input.note)],
    );
    await audit(tx, actor.id, 'project_confirmed', 'pay_run', runId, before, { projectId, confirmedCents: cents, calculationId, note: cleanNote(input.note) });
    return { projectId, confirmedCents: cents, calculationId };
  });
}

/** Finance includes or holds one flagged payment, with a note. */
export async function resolveException(db: Db, actor: Actor, runId: string, exceptionId: string, input: { resolution: 'include' | 'hold'; note: string }) {
  if (actor.role !== 'finance') throw new PayRunError('forbidden', 'Only finance can resolve exceptions.');
  const note = cleanNote(input.note);
  if (!note) throw new PayRunError('invalid', 'Add a note explaining the decision.');
  return db.transaction(async (tx) => {
    const { calculationId } = await officialCalculation(tx, runId);
    const ex = (await tx.query<{ id: string; contractor_id: string; flag_code: string; calculation_id: string; resolution: string | null; note: string | null }>(
      `SELECT id::text AS id, contractor_id, flag_code, calculation_id::text AS calculation_id, resolution, note FROM run_exceptions WHERE id = $1 AND run_id = $2 FOR UPDATE`,
      [exceptionId, runId],
    )).rows[0];
    if (!ex || ex.calculation_id !== calculationId) throw new PayRunError('not_found', 'That exception is not part of the current calculation. Refresh.');
    if (ex.flag_code === 'manual_hold') throw new PayRunError('invalid', 'A manual hold is released, not resolved.');
    // Once Caspally pays contractors, payouts only go to contractors whose tax form is in (design plan, Payouts).
    if (input.resolution === 'include' && ex.flag_code === 'tax_form_missing' && (await getSettings(tx)).payoutMode === 'live') {
      throw new PayRunError('invalid', 'Caspally only pays contractors whose tax form is in, so this payment can only be held.');
    }
    if (input.resolution === 'include' && HOLD_ONLY.has(ex.flag_code)) {
      throw new PayRunError('invalid', ex.flag_code === 'no_payout_account' ? 'This contractor has no verified payout account, so the payment can only be held.' : 'This problem must be fixed before the payment can go out, so it can only be held.');
    }
    await tx.query(`UPDATE run_exceptions SET resolution = $2, resolved_by = $3, resolved_at = now(), note = $4 WHERE id = $1`, [exceptionId, input.resolution, actor.id, note]);
    await audit(tx, actor.id, 'exception_resolved', 'pay_run', runId, { exceptionId, resolution: ex.resolution, note: ex.note }, { exceptionId, contractorId: ex.contractor_id, flag: ex.flag_code, resolution: input.resolution, note });
    return { exceptionId, resolution: input.resolution };
  });
}

/**
 * Holds one contractor's payment in this run. Their reviewed work stays unpaid and moves to the
 * next run. Finance can hold anyone; a lead can hold contractors paid on their projects.
 */
export async function addHold(db: Db, actor: Actor, runId: string, input: { contractorId: string; note: string }) {
  const note = cleanNote(input.note);
  if (!note) throw new PayRunError('invalid', 'Add a note explaining the hold.');
  if (actor.role !== 'finance' && actor.role !== 'lead') throw new PayRunError('forbidden', 'Only finance or a project lead can hold a payment.');
  return db.transaction(async (tx) => {
    const run = await getRun(tx, runId, true);
    if (run.status !== 'open' && run.status !== 'calculated') throw new PayRunError('conflict', `Pay run ${runId} is already ${run.status}.`);
    if (!run.current_calculation_id) throw new PayRunError('conflict', 'Calculate the run first.');
    const { stored } = await loadStoredResult(tx, run.current_calculation_id);
    const payment = stored.engine.payments.find((p) => p.contractorId === input.contractorId);
    if (!payment) throw new PayRunError('not_found', `${input.contractorId} has no payment in this run.`);
    if (actor.role === 'lead' && !payment.lines.some((l) => canSee(actor, l.projectId))) throw new PayRunError('forbidden', 'You can only hold contractors paid on your projects.');
    const name = (await tx.query<{ display_name: string }>(`SELECT display_name FROM staff_users WHERE id = $1`, [actor.id])).rows[0]?.display_name ?? actor.id;
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO run_exceptions (run_id, contractor_id, flag_code, message, calculation_id, payment_cents, resolution, resolved_by, resolved_at, note)
       VALUES ($1, $2, 'manual_hold', $3, $4, $5, 'hold', $6, now(), $7) ON CONFLICT DO NOTHING RETURNING id::text AS id`,
      [runId, input.contractorId, `Held by ${name}`, run.current_calculation_id, payment.totalCents, actor.id, note],
    );
    if (!rows.length) throw new PayRunError('conflict', 'This payment is already on hold.');
    await audit(tx, actor.id, 'hold_added', 'pay_run', runId, null, { contractorId: input.contractorId, cents: payment.totalCents, note });
    return { exceptionId: (rows[0] as { id: string }).id };
  });
}

/** Finance releases a manual hold. */
export async function releaseHold(db: Db, actor: Actor, runId: string, input: { contractorId: string; note: string }) {
  if (actor.role !== 'finance') throw new PayRunError('forbidden', 'Only finance can release a hold.');
  const note = cleanNote(input.note);
  if (!note) throw new PayRunError('invalid', 'Add a note explaining why the hold is released.');
  return db.transaction(async (tx) => {
    const run = await getRun(tx, runId, true);
    if (run.status !== 'open' && run.status !== 'calculated') throw new PayRunError('conflict', `Pay run ${runId} is already ${run.status}.`);
    const { rows } = await tx.query<{ resolved_by: string; note: string }>(
      `DELETE FROM run_exceptions WHERE run_id = $1 AND contractor_id = $2 AND flag_code = 'manual_hold' RETURNING resolved_by, note`,
      [runId, input.contractorId],
    );
    if (!rows.length) throw new PayRunError('not_found', 'There is no manual hold on this payment.');
    await audit(tx, actor.id, 'hold_released', 'pay_run', runId, { heldBy: rows[0]?.resolved_by, note: rows[0]?.note }, { contractorId: input.contractorId, note });
    return { released: true };
  });
}

export interface Readiness {
  ready: boolean;
  blockers: string[];
  projectsConfirmed: number;
  projectsTotal: number;
  exceptionsOpen: number;
  heldContractors: string[];
}

/** What still stands between the run and finance approval. */
export async function readiness(db: Queryable, runId: string): Promise<Readiness> {
  const run = await getRun(db, runId);
  const out: Readiness = { ready: false, blockers: [], projectsConfirmed: 0, projectsTotal: 0, exceptionsOpen: 0, heldContractors: [] };
  if (run.status !== 'open' && run.status !== 'calculated') {
    out.blockers.push(`The run is ${run.status}.`);
    return out;
  }
  const earlier = await earlierOpenRuns(db, run);
  if (earlier.length) out.blockers.push(`Approve the earlier run${earlier.length > 1 ? 's' : ''} first: ${earlier.join(', ')}.`);
  if (run.status === 'open' || !run.current_calculation_id) {
    out.blockers.push(`The official calculation runs after the review cut-off (${new Date(run.cutoff).toISOString().slice(0, 16).replace('T', ' ')} UTC).`);
    return out;
  }
  const calc = run.current_calculation_id;
  const { stored, calculatedAt } = await loadStoredResult(db, calc);
  // An appeal overturned after this calculation changes what a task in it pays (a hybrid task's
  // hourly part). Approving the old numbers would settle the task short, so recalculate first.
  const overturned = (await db.query<{ task_id: string }>(
    `SELECT task_id FROM appeals WHERE status = 'overturned' AND decided_at > $1 AND task_id = ANY($2) ORDER BY task_id`,
    [new Date(calculatedAt).toISOString(), stored.engine.settledTaskIds],
  )).rows.map((r) => r.task_id);
  if (overturned.length) out.blockers.push(`An appeal was overturned after this calculation (task ${overturned.join(', ')}). Recalculate before approving.`);
  const projects = Object.keys(stored.engine.totals.byProject);
  const confirmed = new Set(
    (await db.query<{ project_id: string }>(`SELECT project_id FROM project_signoffs WHERE run_id = $1 AND calculation_id = $2`, [runId, calc])).rows.map((r) => r.project_id),
  );
  out.projectsTotal = projects.length;
  out.projectsConfirmed = projects.filter((p) => confirmed.has(p)).length;
  const waiting = projects.filter((p) => !confirmed.has(p));
  if (waiting.length) out.blockers.push(`Waiting for lead confirmation: ${waiting.join(', ')}.`);

  const ex = (await db.query<{ contractor_id: string; resolution: string | null }>(`SELECT contractor_id, resolution FROM run_exceptions WHERE run_id = $1 AND calculation_id = $2`, [runId, calc])).rows;
  out.exceptionsOpen = ex.filter((e) => e.resolution === null).length;
  if (out.exceptionsOpen) out.blockers.push(`${out.exceptionsOpen} flagged payment${out.exceptionsOpen > 1 ? 's' : ''} still need${out.exceptionsOpen > 1 ? '' : 's'} a decision.`);
  out.heldContractors = [...new Set(ex.filter((e) => e.resolution === 'hold').map((e) => e.contractor_id))].sort();
  out.ready = out.blockers.length === 0;
  return out;
}

export interface ApprovalOutcome {
  runId: string;
  paidCents: number;
  paidContractors: number;
  heldCents: number;
  heldContractors: number;
  settledTasks: number;
  /** shadow: recorded, paid outside Caspally. live: queued for the payout service. */
  payoutMode: 'shadow' | 'live';
}

/**
 * Finance approves the whole batch in one step. In one transaction:
 * writes pay lines for every contractor not held, marks their tasks paid in this run, queues
 * their payouts, and records the approval. Held contractors' work stays unpaid and is picked up
 * by the next run. The approver cannot be someone who confirmed a project in this run.
 */
export async function approveRun(db: Db, actor: Actor, runId: string, input: { calculationId: string; note?: string }): Promise<ApprovalOutcome> {
  if (actor.role !== 'finance') throw new PayRunError('forbidden', 'Only finance can approve a pay run.');
  return db.transaction(async (tx) => {
    const { run, calculationId, stored } = await officialCalculation(tx, runId, input.calculationId);
    const ready = await readiness(tx, runId);
    if (!ready.ready) throw new PayRunError('conflict', `Not ready to approve: ${ready.blockers.join(' ')}`);
    const confirmers = (await tx.query<{ confirmed_by: string }>(`SELECT DISTINCT confirmed_by FROM project_signoffs WHERE run_id = $1`, [runId])).rows.map((r) => r.confirmed_by);
    if (confirmers.includes(actor.id)) throw new PayRunError('forbidden', 'You confirmed a project in this run, so someone else must approve it.');

    // Shadow mode: the run is recorded (lines, settled tasks) but the money is paid the usual way, so
    // payouts are marked manual and contractors are not told Caspally is paying them.
    const settings = await getSettings(tx);
    const live = settings.payoutMode === 'live';
    const approvedAt = new Date();
    const held = new Set(ready.heldContractors);
    const engine = stored.engine;
    const paying = engine.payments.filter((p) => !held.has(p.contractorId));
    const heldPayments = engine.payments.filter((p) => held.has(p.contractorId));

    // Adjustments in this calculation, re-read so a line can never pay one twice.
    const adjustmentIds = engine.settledAdjustmentIds ?? [];
    const adjustmentsById = new Map(
      (await tx.query<{ id: string; contractor_id: string; reason: string; approved_by: string }>(`SELECT id::text, contractor_id, reason, approved_by FROM adjustments WHERE id = ANY($1::bigint[]) AND paid_in_run_id IS NULL`, [adjustmentIds])).rows.map((a) => [a.id, a]),
    );

    const lineRows: Array<Record<string, unknown>> = [];
    const payoutRows: Array<Record<string, unknown>> = [];
    for (const p of paying) {
      if (!p.rail) throw new PayRunError('conflict', `${p.contractorId} has no payout rail; hold the payment instead.`);
      for (const l of p.lines) {
        const adj = l.adjustmentId ? adjustmentsById.get(l.adjustmentId) : undefined;
        if (l.adjustmentId && !adj) throw new PayRunError('conflict', `Adjustment ${l.adjustmentId} is no longer unpaid. Recalculate before approving.`);
        lineRows.push({
          contractor_id: p.contractorId,
          project_id: l.projectId,
          line_type: l.type,
          amount_cents: l.amountCents,
          task_id: l.taskId ?? null,
          rate_version_id: l.rateVersionId ?? null,
          bonus_rule_id: l.bonusId ?? null,
          adjustment_id: l.adjustmentId ?? null,
          adjustment_reason: adj?.reason ?? null,
          adjustment_approved_by: adj?.approved_by ?? null,
          detail: l.detail,
        });
      }
      payoutRows.push({
        id: `${runId}:${p.contractorId}`,
        contractor_id: p.contractorId,
        rail: p.rail,
        amount_cents: p.totalCents,
        status: live ? 'queued' : 'manual',
        release_at: live ? releaseAt(new Date(run.cutoff), settings.payoutSchedule[p.rail], approvedAt).toISOString() : null,
      });
    }
    // Batched inserts: thousands of contractors means tens of thousands of lines.
    for (const chunk of chunks(lineRows, 5000)) {
      await tx.query(
        `INSERT INTO pay_lines (run_id, calculation_id, contractor_id, project_id, line_type, amount_cents, task_id, rate_version_id, bonus_rule_id, adjustment_id, adjustment_reason, adjustment_approved_by, detail)
         SELECT $1, $2, x.contractor_id, x.project_id, x.line_type, x.amount_cents, x.task_id, x.rate_version_id, x.bonus_rule_id, x.adjustment_id, x.adjustment_reason, x.adjustment_approved_by, x.detail
         FROM jsonb_to_recordset($3::jsonb) AS x(contractor_id text, project_id text, line_type text, amount_cents bigint, task_id text, rate_version_id text, bonus_rule_id text, adjustment_id bigint, adjustment_reason text, adjustment_approved_by text, detail text)`,
        [runId, calculationId, JSON.stringify(chunk)],
      );
    }
    for (const chunk of chunks(payoutRows, 5000)) {
      await tx.query(
        `INSERT INTO payouts (id, run_id, contractor_id, rail, amount_cents, status, release_at)
         SELECT x.id, $1, x.contractor_id, x.rail, x.amount_cents, x.status, x.release_at
         FROM jsonb_to_recordset($2::jsonb) AS x(id text, contractor_id text, rail text, amount_cents bigint, status text, release_at timestamptz)`,
        [runId, JSON.stringify(chunk)],
      );
    }

    // Settle every task in the run except held contractors'. This includes $0 tasks (for example a
    // rejected hourly task), which locks their review decision for good.
    const heldTaskIds = new Set<string>();
    if (held.size) {
      const owners = (await tx.query<{ id: string; contractor_id: string }>(`SELECT id, contractor_id FROM tasks WHERE id = ANY($1)`, [engine.settledTaskIds])).rows;
      for (const o of owners) if (held.has(o.contractor_id)) heldTaskIds.add(o.id);
    }
    const settleIds = engine.settledTaskIds.filter((id) => !heldTaskIds.has(id));
    const settled = (await tx.query<{ id: string }>(`UPDATE tasks SET paid_in_run_id = $1 WHERE id = ANY($2) AND paid_in_run_id IS NULL RETURNING id`, [runId, settleIds])).rows;
    if (settled.length !== settleIds.length) throw new PayRunError('conflict', 'Some tasks in this run were already paid in another run. Recalculate before approving.');

    // Adjustments for contractors who are paid now are settled; held contractors' wait with their work.
    const settleAdjustments = [...adjustmentsById.values()].filter((a) => !held.has(a.contractor_id)).map((a) => a.id);
    if (settleAdjustments.length) {
      const done = (await tx.query<{ id: string }>(`UPDATE adjustments SET paid_in_run_id = $1 WHERE id = ANY($2::bigint[]) AND paid_in_run_id IS NULL RETURNING id`, [runId, settleAdjustments])).rows;
      if (done.length !== settleAdjustments.length) throw new PayRunError('conflict', 'An adjustment in this run was already paid. Recalculate before approving.');
    }

    // Tell every contractor what happened to their payment. Held contractors see that it is being
    // checked, not which flag was raised, unless it is something they can fix themselves.
    const fixable = new Map<string, string>();
    for (const e of (await tx.query<{ contractor_id: string; flag_code: string }>(`SELECT contractor_id, flag_code FROM run_exceptions WHERE run_id = $1 AND resolution = 'hold'`, [runId])).rows) {
      if (e.flag_code === 'no_payout_account') fixable.set(e.contractor_id, 'Connect and verify a payout account in Caspally so we can pay you.');
      if (e.flag_code === 'tax_form_missing' && !fixable.has(e.contractor_id)) fixable.set(e.contractor_id, 'Your tax form is missing. Submit it in Caspally so we can pay you.');
    }
    if (live) await notify(tx, [
      ...paying.map((p): NewNotification => ({
        recipient: { type: 'contractor', id: p.contractorId },
        kind: 'payment_approved',
        title: `Your payment of ${formatUsd(p.totalCents)} is approved`,
        body: `Your payment of ${formatUsd(p.totalCents)} for run ${runId} is approved and will be sent by ${p.rail === 'stripe' ? 'Stripe' : 'PayPal'} by Friday. See the itemized lines in Caspally.`,
        link: '#pay',
        dedupeKey: `approved:${runId}:${p.contractorId}`,
      })),
      ...heldPayments.map((p): NewNotification => ({
        recipient: { type: 'contractor', id: p.contractorId },
        kind: 'payment_held',
        title: `Your payment for run ${runId} is on hold`,
        body: fixable.get(p.contractorId) ?? 'Finance is checking your payment before it is sent. Nothing is lost: it will be paid in a later run once the check is done.',
        link: '#pay',
        dedupeKey: `held:${runId}:${p.contractorId}`,
      })),
    ]);

    const paidCents = paying.reduce((s, p) => s + p.totalCents, 0);
    const heldCents = heldPayments.reduce((s, p) => s + p.totalCents, 0);
    await tx.query(
      `UPDATE pay_runs SET status = 'approved', approved_by = $2, approved_at = now(), approved_calculation_id = $3, total_cents = $4, held_cents = $5, paid_contractors = $6, held_contractors = $7, payout_mode = $8
       WHERE id = $1`,
      [runId, actor.id, calculationId, paidCents, heldCents, paying.length, heldPayments.length, settings.payoutMode],
    );
    const outcome: ApprovalOutcome = { runId, paidCents, paidContractors: paying.length, heldCents, heldContractors: heldPayments.length, settledTasks: settled.length, payoutMode: settings.payoutMode };
    await audit(tx, actor.id, 'run_approved', 'pay_run', runId, { status: run.status }, { ...outcome, calculationId, note: cleanNote(input.note), held: [...held] });
    return outcome;
  });
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
