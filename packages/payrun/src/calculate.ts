import type { Db, Queryable } from '@caspally/db';
import { calculateRun as engineCalculate, ENGINE_VERSION, isApproved, type RunInput, type RunResult } from '@caspally/pay-engine';
import { createHash } from 'node:crypto';
import { notify, staffFor, type NewNotification } from '@caspally/notify';
import { PayRunError } from './errors.ts';
import { loadRunInput, type RunRow } from './load.ts';
import { cutoffFor, runIdFor } from './weeks.ts';

export interface ProjectStats {
  contractors: number;
  approvedTasks: number;
  rejectedTasks: number;
  approvedSeconds: number;
  cents: number;
}

/** What is stored in run_calculations.result. */
export interface StoredResult {
  engine: RunResult;
  projectStats: Record<string, ProjectStats>;
  rolledOverOldestDays: number;
}

export const APPROVED_STATUSES = ['approved', 'paying', 'paid', 'closed'] as const;

export async function getRun(db: Queryable, runId: string, lock = false): Promise<RunRow> {
  const { rows } = await db.query<RunRow>(
    `SELECT id, period_start, cutoff, status, current_calculation_id::text AS current_calculation_id, approved_calculation_id::text AS approved_calculation_id
     FROM pay_runs WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
    [runId],
  );
  const run = rows[0];
  if (!run) throw new PayRunError('not_found', `Pay run ${runId} does not exist.`);
  return run;
}

/** Creates the run for a work week if it does not exist yet. Returns its id. */
export async function ensureRun(db: Queryable, periodStart: Date, by: string): Promise<{ runId: string; created: boolean }> {
  const runId = runIdFor(periodStart);
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO pay_runs (id, period_start, cutoff) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id`,
    [runId, periodStart.toISOString(), cutoffFor(periodStart).toISOString()],
  );
  if (rows.length) await audit(db, by, 'run_created', 'pay_run', runId, null, { periodStart: periodStart.toISOString() });
  return { runId, created: rows.length > 0 };
}

/** Earlier runs not yet approved. Their tasks would be counted twice, so a later run cannot be made official first. */
export async function earlierOpenRuns(db: Queryable, run: RunRow): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM pay_runs WHERE period_start < $1 AND status IN ('open', 'calculated') ORDER BY period_start`,
    [new Date(run.period_start).toISOString()],
  );
  return rows.map((r) => r.id);
}

function projectStatsOf(input: RunInput, result: RunResult): Record<string, ProjectStats> {
  const settled = new Set(result.settledTaskIds);
  const stats: Record<string, ProjectStats & { _c: Set<string> }> = {};
  for (const t of input.tasks) {
    if (!settled.has(t.id)) continue;
    const s = (stats[t.projectId] ??= { contractors: 0, approvedTasks: 0, rejectedTasks: 0, approvedSeconds: 0, cents: 0, _c: new Set() });
    s._c.add(t.contractorId);
    if (isApproved(t)) {
      s.approvedTasks += 1;
      s.approvedSeconds += t.trackedSeconds;
    } else s.rejectedTasks += 1;
  }
  for (const [projectId, cents] of Object.entries(result.totals.byProject)) {
    (stats[projectId] ??= { contractors: 0, approvedTasks: 0, rejectedTasks: 0, approvedSeconds: 0, cents: 0, _c: new Set() }).cents = cents;
  }
  for (const p of result.payments) for (const l of p.lines) stats[l.projectId]?._c.add(p.contractorId);
  return Object.fromEntries(Object.entries(stats).map(([id, { _c, ...s }]) => [id, { ...s, contractors: _c.size }]));
}

function oldestRolledOverDays(input: RunInput, result: RunResult, now: Date): number {
  const byId = new Map(input.tasks.map((t) => [t.id, t]));
  let oldest = 0;
  for (const r of result.rolledOver) {
    const t = byId.get(r.taskId);
    if (t) oldest = Math.max(oldest, Math.floor((now.getTime() - Date.parse(t.workedAt)) / 86_400_000));
  }
  return oldest;
}

export interface CalculationOutcome {
  runId: string;
  calculationId: string;
  kind: 'preview' | 'official';
  /** True when nothing changed since the current calculation, so no new one was stored. */
  unchanged: boolean;
  totalCents: number;
  flaggedCount: number;
  blockedBy?: string[];
}

/**
 * Calculates a run from current data and stores the result.
 * Before the review cut-off the result is a preview. After it, the result is official: the run
 * becomes "calculated" and leads can confirm. A recalculation keeps leads' confirmations and
 * finance's resolutions wherever the amounts did not change.
 */
export async function calculate(db: Db, runId: string, opts: { by: string; now?: Date }): Promise<CalculationOutcome> {
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    const run = await getRun(tx, runId, true);
    if (run.status !== 'open' && run.status !== 'calculated') throw new PayRunError('conflict', `Pay run ${runId} is ${run.status}; it can no longer be recalculated.`);

    let kind: 'preview' | 'official' = now.getTime() > new Date(run.cutoff).getTime() ? 'official' : 'preview';
    let blockedBy: string[] | undefined;
    if (kind === 'official') {
      const earlier = await earlierOpenRuns(tx, run);
      if (earlier.length) {
        kind = 'preview';
        blockedBy = earlier;
      }
    }

    const input = await loadRunInput(tx, run);
    const engine = engineCalculate(input);
    const digest = createHash('sha256').update(ENGINE_VERSION).update(JSON.stringify(input)).digest('hex');

    if (run.current_calculation_id) {
      const cur = (await tx.query<{ kind: string; input_digest: string; total_cents: string; flagged_count: number }>(
        `SELECT kind, input_digest, total_cents, flagged_count FROM run_calculations WHERE id = $1`,
        [run.current_calculation_id],
      )).rows[0];
      if (cur && cur.kind === kind && cur.input_digest === digest) {
        const out: CalculationOutcome = { runId, calculationId: run.current_calculation_id, kind, unchanged: true, totalCents: Number(cur.total_cents), flaggedCount: cur.flagged_count };
        if (blockedBy) out.blockedBy = blockedBy;
        return out;
      }
    }

    const stored: StoredResult = { engine, projectStats: projectStatsOf(input, engine), rolledOverOldestDays: oldestRolledOverDays(input, engine, now) };
    const flagged = engine.totals.contractorsFlagged;
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO run_calculations (run_id, kind, calculated_by, calculated_at, engine_version, input_digest, total_cents, contractor_count, flagged_count, result)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id::text AS id`,
      [runId, kind, opts.by, now.toISOString(), ENGINE_VERSION, digest, engine.totals.totalCents, engine.payments.length, flagged, JSON.stringify(stored)],
    );
    const calculationId = (rows[0] as { id: string }).id;
    await tx.query(`UPDATE pay_runs SET current_calculation_id = $2, status = $3, engine_version = $4, total_cents = $5 WHERE id = $1`, [
      runId,
      calculationId,
      kind === 'official' ? 'calculated' : 'open',
      ENGINE_VERSION,
      engine.totals.totalCents,
    ]);

    await refreshExceptions(tx, runId, calculationId, engine);
    await notifyCapsReached(tx, engine);
    const carried = kind === 'official' ? await carryOverConfirmations(tx, runId, calculationId, engine) : [];

    await audit(tx, opts.by, 'run_calculated', 'pay_run', runId, null, {
      calculationId,
      kind,
      totalCents: engine.totals.totalCents,
      contractors: engine.payments.length,
      flagged,
      engineVersion: ENGINE_VERSION,
      inputDigest: digest,
      confirmationsCarriedOver: carried,
    });
    const out: CalculationOutcome = { runId, calculationId, kind, unchanged: false, totalCents: engine.totals.totalCents, flaggedCount: flagged };
    if (blockedBy) out.blockedBy = blockedBy;
    return out;
  });
}

/**
 * Replaces the run's flags with the new calculation's. A finance resolution carries over when the
 * same contractor has the same flag and the same payment amount. Manual holds always stay.
 */
async function refreshExceptions(tx: Queryable, runId: string, calculationId: string, engine: RunResult): Promise<void> {
  const old = (await tx.query<{ contractor_id: string; flag_code: string; payment_cents: string | null; resolution: string | null; resolved_by: string | null; resolved_at: Date | null; note: string | null }>(
    `SELECT contractor_id, flag_code, payment_cents, resolution, resolved_by, resolved_at, note FROM run_exceptions WHERE run_id = $1 AND flag_code <> 'manual_hold' AND resolution IS NOT NULL`,
    [runId],
  )).rows;
  const prior = new Map(old.map((r) => [`${r.contractor_id}|${r.flag_code}|${r.payment_cents}`, r]));
  await tx.query(`DELETE FROM run_exceptions WHERE run_id = $1 AND flag_code <> 'manual_hold'`, [runId]);
  for (const p of engine.payments) {
    for (const f of p.flags) {
      const was = prior.get(`${p.contractorId}|${f.code}|${p.totalCents}`);
      await tx.query(
        `INSERT INTO run_exceptions (run_id, contractor_id, flag_code, message, calculation_id, payment_cents, resolution, resolved_by, resolved_at, note)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [runId, p.contractorId, f.code, f.message, calculationId, p.totalCents, was?.resolution ?? null, was?.resolved_by ?? null, was?.resolved_at ?? null, was?.note ?? null],
      );
    }
  }
  const totals = new Map(engine.payments.map((p) => [p.contractorId, p.totalCents]));
  const holds = (await tx.query<{ id: string; contractor_id: string }>(`SELECT id::text AS id, contractor_id FROM run_exceptions WHERE run_id = $1 AND flag_code = 'manual_hold'`, [runId])).rows;
  for (const h of holds) {
    await tx.query(`UPDATE run_exceptions SET calculation_id = $2, payment_cents = $3 WHERE id = $1`, [h.id, calculationId, totals.get(h.contractor_id) ?? 0]);
  }
}

/** Tells the requesting lead and finance, once per bonus, that a budget cap was reached. */
async function notifyCapsReached(tx: Queryable, engine: RunResult): Promise<void> {
  const capped = engine.notices.filter((n) => n.code === 'bonus_cap_reached' && n.bonusId);
  if (!capped.length) return;
  const finance = await staffFor(tx, { roles: ['finance'] });
  const items: NewNotification[] = [];
  for (const n of capped) {
    const b = (await tx.query<{ requested_by: string; project_id: string; reason: string }>(`SELECT requested_by, project_id, reason FROM bonus_rules WHERE id = $1`, [n.bonusId])).rows[0];
    if (!b) continue;
    const recipients = [{ type: 'staff' as const, id: b.requested_by }, ...finance.filter((f) => f.id !== b.requested_by)];
    for (const r of recipients) {
      items.push({ recipient: r, kind: 'bonus_cap_reached', title: `Bonus ${n.bonusId} reached its budget cap`, body: `${n.message}\nBonus: ${b.reason} (${b.project_id}).`, link: '#bonuses', dedupeKey: `cap:${n.bonusId}:${r.id}` });
    }
  }
  await notify(tx, items);
}

/** Keeps a lead's confirmation when their project's total is exactly what they confirmed. */
async function carryOverConfirmations(tx: Queryable, runId: string, calculationId: string, engine: RunResult): Promise<string[]> {
  const signoffs = (await tx.query<{ project_id: string; confirmed_cents: string }>(`SELECT project_id, confirmed_cents FROM project_signoffs WHERE run_id = $1`, [runId])).rows;
  const carried: string[] = [];
  for (const s of signoffs) {
    if ((engine.totals.byProject[s.project_id] ?? 0) === Number(s.confirmed_cents)) {
      await tx.query(`UPDATE project_signoffs SET calculation_id = $3 WHERE run_id = $1 AND project_id = $2`, [runId, s.project_id, calculationId]);
      carried.push(s.project_id);
    }
  }
  return carried;
}

export async function audit(db: Queryable, actor: string, action: string, recordType: string, recordId: string, before: unknown, after: unknown): Promise<void> {
  await db.query(`INSERT INTO audit_events (actor_id, action, record_type, record_id, before, after) VALUES ($1, $2, $3, $4, $5, $6)`, [
    actor,
    action,
    recordType,
    recordId,
    before === null ? null : JSON.stringify(before),
    after === null ? null : JSON.stringify(after),
  ]);
}

export async function loadStoredResult(db: Queryable, calculationId: string): Promise<{ kind: 'preview' | 'official'; calculatedAt: Date; calculatedBy: string; stored: StoredResult }> {
  const { rows } = await db.query<{ kind: 'preview' | 'official'; calculated_at: Date; calculated_by: string; result: StoredResult | string }>(
    `SELECT kind, calculated_at, calculated_by, result FROM run_calculations WHERE id = $1`,
    [calculationId],
  );
  const r = rows[0];
  if (!r) throw new PayRunError('not_found', `Calculation ${calculationId} does not exist.`);
  return { kind: r.kind, calculatedAt: r.calculated_at, calculatedBy: r.calculated_by, stored: typeof r.result === 'string' ? (JSON.parse(r.result) as StoredResult) : r.result };
}
