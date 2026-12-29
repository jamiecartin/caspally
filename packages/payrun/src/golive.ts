import type { Db, Queryable } from '@caspally/db';
import { audit } from './calculate.ts';
import { PayRunError, type Actor } from './errors.ts';
import { getSettings, putSetting, type PayoutMode } from './settings.ts';

/** Shadow runs in a row that must match (or have every difference explained) before going live. */
export const SHADOW_RUNS_NEEDED = 3;

export type ShadowRunStatus = 'matched' | 'explained' | 'differs' | 'not_compared';

export interface ShadowRun {
  runId: string;
  status: ShadowRunStatus;
  comparisonId: string | null;
  differences: number;
  explained: number;
  problems: number;
  comparedAt: string | null;
}

export interface GoLiveStatus {
  mode: PayoutMode;
  needed: number;
  /** Approved runs in a row, newest first, that meet the gate. */
  streak: number;
  ready: boolean;
  runs: ShadowRun[];
  request: { id: string; requestedBy: string; requestedAt: string; note: string | null } | null;
  wentLive: { by: string; confirmedBy: string; at: string } | null;
}

interface Report {
  matches: boolean;
  diffs: Array<{ contractorId: string }>;
  problems?: string[];
}

/**
 * Each approved run's latest comparison against the calculation finance approved. A run meets the
 * gate when the totals match to the cent, or when every difference has a written explanation and no
 * CSV row was unreadable.
 */
export async function shadowRuns(db: Queryable, limit = 12): Promise<ShadowRun[]> {
  const rows = (await db.query<{ id: string; comparison_id: string | null; report: unknown; uploaded_at: Date | null; explained: string[] | null }>(
    `SELECT r.id, sc.id::text AS comparison_id, sc.report, sc.uploaded_at,
            (SELECT array_agg(e.contractor_id) FROM shadow_explanations e WHERE e.comparison_id = sc.id) AS explained
     FROM pay_runs r
     LEFT JOIN LATERAL (
       SELECT id, report, uploaded_at FROM shadow_comparisons s
       WHERE s.run_id = r.id AND s.calculation_id = r.approved_calculation_id ORDER BY s.id DESC LIMIT 1
     ) sc ON true
     WHERE r.approved_calculation_id IS NOT NULL
     ORDER BY r.period_start DESC LIMIT $1`,
    [limit],
  )).rows;
  return rows.map((r) => {
    if (!r.comparison_id) return { runId: r.id, status: 'not_compared', comparisonId: null, differences: 0, explained: 0, problems: 0, comparedAt: null };
    const rep = (typeof r.report === 'string' ? JSON.parse(r.report) : r.report) as Report;
    const explained = new Set(r.explained ?? []);
    const diffs = rep.diffs.length;
    const done = rep.diffs.filter((d) => explained.has(d.contractorId)).length;
    const problems = rep.problems?.length ?? 0;
    const status: ShadowRunStatus = diffs === 0 && problems === 0 ? 'matched' : done === diffs && problems === 0 ? 'explained' : 'differs';
    return { runId: r.id, status, comparisonId: r.comparison_id, differences: diffs, explained: done, problems, comparedAt: r.uploaded_at ? new Date(r.uploaded_at).toISOString() : null };
  });
}

export async function goLiveStatus(db: Queryable): Promise<GoLiveStatus> {
  const settings = await getSettings(db);
  const runs = await shadowRuns(db);
  let streak = 0;
  for (const r of runs) {
    if (r.status === 'matched' || r.status === 'explained') streak += 1;
    else break;
  }
  const open = (await db.query<{ id: string; requested_by: string; requested_at: Date; note: string | null }>(
    `SELECT id::text, requested_by, requested_at, note FROM go_live_requests WHERE confirmed_by IS NULL AND cancelled_by IS NULL`,
  )).rows[0];
  const last = (await db.query<{ requested_by: string; confirmed_by: string; confirmed_at: Date }>(
    `SELECT requested_by, confirmed_by, confirmed_at FROM go_live_requests WHERE confirmed_by IS NOT NULL ORDER BY confirmed_at DESC LIMIT 1`,
  )).rows[0];
  return {
    mode: settings.payoutMode,
    needed: SHADOW_RUNS_NEEDED,
    streak,
    ready: streak >= SHADOW_RUNS_NEEDED,
    runs,
    request: open ? { id: open.id, requestedBy: open.requested_by, requestedAt: new Date(open.requested_at).toISOString(), note: open.note } : null,
    wentLive: settings.payoutMode === 'live' && last ? { by: last.requested_by, confirmedBy: last.confirmed_by, at: new Date(last.confirmed_at).toISOString() } : null,
  };
}

/** Finance writes down why one contractor's engine total differs from the manual total. */
export async function explainDifference(db: Db, actor: Actor, input: { comparisonId: string; contractorId: string; explanation: string }) {
  if (actor.role !== 'finance') throw new PayRunError('forbidden', 'Only finance can explain shadow differences.');
  const explanation = input.explanation?.trim();
  if (!explanation) throw new PayRunError('invalid', 'Write what caused the difference.');
  return db.transaction(async (tx) => {
    const c = (await tx.query<{ run_id: string; report: unknown }>(`SELECT run_id, report FROM shadow_comparisons WHERE id = $1`, [input.comparisonId])).rows[0];
    if (!c) throw new PayRunError('not_found', 'No such shadow comparison.');
    const rep = (typeof c.report === 'string' ? JSON.parse(c.report) : c.report) as Report;
    if (!rep.diffs.some((d) => d.contractorId === input.contractorId)) throw new PayRunError('invalid', 'That contractor has no difference in this comparison.');
    const done = await tx.query(
      `INSERT INTO shadow_explanations (comparison_id, contractor_id, explanation, explained_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING 1`,
      [input.comparisonId, input.contractorId, explanation.slice(0, 2000), actor.id],
    );
    if (!done.rows.length) throw new PayRunError('conflict', 'That difference is already explained.');
    await audit(tx, actor.id, 'shadow_difference_explained', 'pay_run', c.run_id, null, { comparisonId: input.comparisonId, contractorId: input.contractorId, explanation });
    return { comparisonId: input.comparisonId, contractorId: input.contractorId };
  });
}

export async function shadowExplanations(db: Queryable, comparisonId: string): Promise<Array<{ contractorId: string; explanation: string; explainedBy: string; explainedAt: string }>> {
  return (await db.query<{ contractor_id: string; explanation: string; explained_by: string; explained_at: Date }>(
    `SELECT contractor_id, explanation, explained_by, explained_at FROM shadow_explanations WHERE comparison_id = $1 ORDER BY contractor_id`,
    [comparisonId],
  )).rows.map((r) => ({ contractorId: r.contractor_id, explanation: r.explanation, explainedBy: r.explained_by, explainedAt: new Date(r.explained_at).toISOString() }));
}

/** Step one of going live: finance asks, once the last 3 approved runs meet the gate. */
export async function requestGoLive(db: Db, actor: Actor, input: { note?: string }) {
  if (actor.role !== 'finance') throw new PayRunError('forbidden', 'Only finance can ask to go live.');
  return db.transaction(async (tx) => {
    const s = await goLiveStatus(tx);
    if (s.mode === 'live') throw new PayRunError('conflict', 'Caspally already pays contractors.');
    if (s.request) throw new PayRunError('conflict', `${s.request.requestedBy} already asked to go live; confirm or cancel that first.`);
    if (!s.ready) throw new PayRunError('conflict', `Going live needs ${SHADOW_RUNS_NEEDED} approved runs in a row that match the manual totals or have every difference explained; there ${s.streak === 1 ? 'is' : 'are'} ${s.streak}.`);
    const basis = s.runs.slice(0, SHADOW_RUNS_NEEDED);
    const row = (await tx.query<{ id: string }>(`INSERT INTO go_live_requests (requested_by, basis, note) VALUES ($1, $2, $3) RETURNING id::text`, [actor.id, JSON.stringify(basis), input.note?.trim() || null])).rows[0] as { id: string };
    await audit(tx, actor.id, 'go_live_requested', 'platform', 'payouts', null, { requestId: row.id, basis: basis.map((b) => `${b.runId}:${b.status}`), note: input.note?.trim() || null });
    return { requestId: row.id };
  });
}

/**
 * Step two: a second person confirms, and runs approved from then on are paid by Caspally. Who may
 * confirm is GO_LIVE_CONFIRMERS (finance or admin, never the person who asked).
 */
export const GO_LIVE_CONFIRMERS: ReadonlyArray<Actor['role']> = ['finance', 'admin'];

export async function confirmGoLive(db: Db, actor: Actor, requestId: string) {
  if (!GO_LIVE_CONFIRMERS.includes(actor.role)) throw new PayRunError('forbidden', 'Only finance or an admin can confirm going live.');
  return db.transaction(async (tx) => {
    const r = (await tx.query<{ requested_by: string }>(`SELECT requested_by FROM go_live_requests WHERE id = $1 AND confirmed_by IS NULL AND cancelled_by IS NULL FOR UPDATE`, [requestId])).rows[0];
    if (!r) throw new PayRunError('not_found', 'That go-live request is not open.');
    if (r.requested_by === actor.id) throw new PayRunError('forbidden', 'Someone other than the person who asked must confirm.');
    const s = await goLiveStatus(tx);
    if (!s.ready) throw new PayRunError('conflict', 'The shadow runs no longer meet the gate. Cancel this request and check the latest comparison.');
    await tx.query(`UPDATE go_live_requests SET confirmed_by = $2, confirmed_at = now() WHERE id = $1`, [requestId, actor.id]);
    await putSetting(tx, 'payout_mode', 'live', actor.id);
    await audit(tx, actor.id, 'payout_mode_changed', 'platform', 'payouts', { mode: 'shadow' }, { mode: 'live', requestId, requestedBy: r.requested_by });
    return { mode: 'live' as const };
  });
}

export async function cancelGoLive(db: Db, actor: Actor, requestId: string) {
  if (!GO_LIVE_CONFIRMERS.includes(actor.role)) throw new PayRunError('forbidden', 'Only finance or an admin can cancel a go-live request.');
  return db.transaction(async (tx) => {
    const done = await tx.query(`UPDATE go_live_requests SET cancelled_by = $2, cancelled_at = now() WHERE id = $1 AND confirmed_by IS NULL AND cancelled_by IS NULL RETURNING 1`, [requestId, actor.id]);
    if (!done.rows.length) throw new PayRunError('not_found', 'That go-live request is not open.');
    await audit(tx, actor.id, 'go_live_cancelled', 'platform', 'payouts', null, { requestId });
    return { cancelled: true };
  });
}
