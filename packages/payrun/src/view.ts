import type { Queryable } from '@caspally/db';
import { formatUsd, type ContractorPayment } from '@caspally/pay-engine';
import { getRun, loadStoredResult, type ProjectStats, type StoredResult } from './calculate.ts';
import type { Actor } from './errors.ts';
import { shadowExplanations } from './golive.ts';
import { readiness, type Readiness } from './signoff.ts';
import { addDays } from './weeks.ts';

const HOLD_ONLY = new Set(['no_payout_account', 'pricing_error', 'unknown_contractor', 'manual_hold']);
const n = (v: string | number | null | undefined) => (v === null || v === undefined ? null : Number(v));

/** Leads see only their projects' share of a run; finance and admins see all of it. */
function scopeOf(actor: Actor): ((projectId: string) => boolean) | null {
  if (actor.role === 'finance' || actor.role === 'admin') return null;
  const ids = actor.projectIds === 'all' ? null : new Set(actor.projectIds);
  return ids ? (p) => ids.has(p) : null;
}

function scoped(p: ContractorPayment, inScope: ((projectId: string) => boolean) | null): ContractorPayment | null {
  if (!inScope) return p;
  const lines = p.lines.filter((l) => inScope(l.projectId));
  if (!lines.length) return null;
  return { ...p, lines, totalCents: lines.reduce((s, l) => s + l.amountCents, 0) };
}

export async function listRuns(db: Queryable) {
  const { rows } = await db.query(
    `SELECT r.id, r.period_start, r.cutoff, r.status, r.total_cents, r.held_cents, r.approved_by, r.approved_at,
            c.kind AS calculation_kind, c.contractor_count, c.flagged_count
     FROM pay_runs r LEFT JOIN run_calculations c ON c.id = r.current_calculation_id
     ORDER BY r.period_start DESC LIMIT 52`,
  );
  return rows.map((r) => ({ ...r, total_cents: n(r.total_cents as string), held_cents: n(r.held_cents as string) }));
}

async function names(db: Queryable, ids: string[]): Promise<Map<string, { name: string; country: string }>> {
  if (!ids.length) return new Map();
  const { rows } = await db.query<{ id: string; display_name: string; country_code: string }>(`SELECT id, display_name, country_code FROM contractors WHERE id = ANY($1)`, [ids]);
  return new Map(rows.map((r) => [r.id, { name: r.display_name, country: r.country_code }]));
}

export interface RunView {
  run: { id: string; periodStart: string; periodEnd: string; cutoff: string; status: string; approvedBy: string | null; approvedAt: string | null; paidCents: number | null; heldCents: number | null };
  scope: 'all' | 'projects';
  calculation: { id: string; kind: 'preview' | 'official'; calculatedAt: string; calculatedBy: string } | null;
  totals: {
    totalCents: number;
    contractors: number;
    flaggedContractors: number;
    flaggedCents: number;
    heldContractors: number;
    heldCents: number;
    toPayContractors: number;
    toPayCents: number;
    byRail: Record<string, { count: number; cents: number }> | null;
  } | null;
  previous: { runId: string; totalCents: number } | null;
  projects: Array<{
    id: string;
    name: string;
    stats: ProjectStats;
    confirmation: { by: string; byName: string; at: string; cents: number; current: boolean; note: string | null } | null;
    canConfirm: boolean;
  }>;
  exceptions: Array<{
    id: string;
    contractorId: string;
    contractorName: string;
    country: string;
    flag: string;
    message: string;
    paymentCents: number;
    resolution: 'include' | 'hold' | null;
    resolvedBy: string | null;
    resolvedAt: string | null;
    note: string | null;
    holdOnly: boolean;
  }>;
  rolledOver: { count: number; awaitingReview: number; reviewedAfterCutoff: number; oldestDays: number } | null;
  notices: Array<{ code: string; message: string }>;
  readiness: Readiness;
  shadow: { comparisonId: string; uploadedBy: string; uploadedAt: string; sourceName: string | null; matches: boolean; report: unknown; explanations: Array<{ contractorId: string; explanation: string; explainedBy: string; explainedAt: string }> } | null;
}

/** Everything the finance console and the lead confirmation screen show for one run. */
export async function runView(db: Queryable, runId: string, actor: Actor): Promise<RunView> {
  const run = await getRun(db, runId);
  const extra = (await db.query<{ approved_by: string | null; approved_at: Date | null; total_cents: string | null; held_cents: string | null }>(
    `SELECT COALESCE(u.display_name, r.approved_by) AS approved_by, r.approved_at, r.total_cents, r.held_cents FROM pay_runs r LEFT JOIN staff_users u ON u.id = r.approved_by WHERE r.id = $1`,
    [runId],
  )).rows[0];
  const inScope = scopeOf(actor);
  const calcId = run.approved_calculation_id ?? run.current_calculation_id;

  const view: RunView = {
    run: {
      id: run.id,
      periodStart: new Date(run.period_start).toISOString(),
      periodEnd: addDays(new Date(run.period_start), 7).toISOString(),
      cutoff: new Date(run.cutoff).toISOString(),
      status: run.status,
      approvedBy: extra?.approved_by ?? null,
      approvedAt: extra?.approved_at ? new Date(extra.approved_at).toISOString() : null,
      paidCents: run.approved_calculation_id ? n(extra?.total_cents) : null,
      heldCents: run.approved_calculation_id ? n(extra?.held_cents) : null,
    },
    scope: inScope ? 'projects' : 'all',
    calculation: null,
    totals: null,
    previous: null,
    projects: [],
    exceptions: [],
    rolledOver: null,
    notices: [],
    readiness: await readiness(db, runId),
    shadow: null,
  };

  const prev = (await db.query<{ id: string; total_cents: string | null }>(
    `SELECT id, total_cents FROM pay_runs WHERE period_start < $1 AND status IN ('approved', 'paying', 'paid', 'closed') ORDER BY period_start DESC LIMIT 1`,
    [view.run.periodStart],
  )).rows[0];
  if (prev && !inScope) view.previous = { runId: prev.id, totalCents: Number(prev.total_cents ?? 0) };

  if (!calcId) return view;
  const calc = await loadStoredResult(db, calcId);
  const stored: StoredResult = calc.stored;
  view.calculation = { id: calcId, kind: calc.kind, calculatedAt: new Date(calc.calculatedAt).toISOString(), calculatedBy: calc.calculatedBy };

  const exRows = (await db.query<{ id: string; contractor_id: string; flag_code: string; message: string; payment_cents: string | null; resolution: 'include' | 'hold' | null; resolved_by: string | null; resolved_at: Date | null; note: string | null }>(
    `SELECT e.id::text AS id, e.contractor_id, e.flag_code, e.message, e.payment_cents, e.resolution, COALESCE(u.display_name, e.resolved_by) AS resolved_by, e.resolved_at, e.note
     FROM run_exceptions e LEFT JOIN staff_users u ON u.id = e.resolved_by WHERE e.run_id = $1 AND e.calculation_id = $2 ORDER BY e.contractor_id, e.id`,
    [runId, calcId],
  )).rows;
  const held = new Set(exRows.filter((e) => e.resolution === 'hold').map((e) => e.contractor_id));
  const payments = stored.engine.payments.map((p) => scoped(p, inScope)).filter((p): p is ContractorPayment => p !== null);
  const visible = new Set(payments.map((p) => p.contractorId));
  const scopedTotals = new Map(payments.map((p) => [p.contractorId, p.totalCents]));
  const who = await names(db, [...visible]);

  const sum = (ps: ContractorPayment[]) => ps.reduce((s, p) => s + p.totalCents, 0);
  const flagged = payments.filter((p) => p.flags.length);
  const heldPs = payments.filter((p) => held.has(p.contractorId));
  view.totals = {
    totalCents: sum(payments),
    contractors: payments.length,
    flaggedContractors: flagged.length,
    flaggedCents: sum(flagged),
    heldContractors: heldPs.length,
    heldCents: sum(heldPs),
    toPayContractors: payments.length - heldPs.length,
    toPayCents: sum(payments) - sum(heldPs),
    byRail: inScope ? null : stored.engine.totals.byRail,
  };

  const projectRows = (await db.query<{ id: string; name: string }>(`SELECT id, name FROM projects ORDER BY name`)).rows;
  const signoffs = new Map(
    (await db.query<{ project_id: string; confirmed_by: string; display_name: string | null; confirmed_at: Date; confirmed_cents: string; calculation_id: string; note: string | null }>(
      `SELECT s.project_id, s.confirmed_by, u.display_name, s.confirmed_at, s.confirmed_cents, s.calculation_id::text AS calculation_id, s.note
       FROM project_signoffs s LEFT JOIN staff_users u ON u.id = s.confirmed_by WHERE s.run_id = $1`,
      [runId],
    )).rows.map((r) => [r.project_id, r]),
  );
  for (const p of projectRows) {
    const stats = stored.projectStats[p.id];
    if (!stats || (inScope && !inScope(p.id))) continue;
    const s = signoffs.get(p.id);
    view.projects.push({
      id: p.id,
      name: p.name,
      stats,
      confirmation: s ? { by: s.confirmed_by, byName: s.display_name ?? s.confirmed_by, at: new Date(s.confirmed_at).toISOString(), cents: Number(s.confirmed_cents), current: s.calculation_id === calcId, note: s.note } : null,
      canConfirm:
        actor.role === 'lead' && (actor.projectIds === 'all' || actor.projectIds.includes(p.id)) && run.status === 'calculated' && calc.kind === 'official' && stats.cents > 0,
    });
  }

  view.exceptions = exRows
    .filter((e) => visible.has(e.contractor_id))
    .map((e) => ({
      id: e.id,
      contractorId: e.contractor_id,
      contractorName: who.get(e.contractor_id)?.name ?? e.contractor_id,
      country: who.get(e.contractor_id)?.country ?? '',
      flag: e.flag_code,
      message: e.message,
      // A lead sees only their projects' share of the payment.
      paymentCents: inScope ? (scopedTotals.get(e.contractor_id) ?? 0) : Number(e.payment_cents ?? 0),
      resolution: e.resolution,
      resolvedBy: e.resolved_by,
      resolvedAt: e.resolved_at ? new Date(e.resolved_at).toISOString() : null,
      note: e.note,
      holdOnly: HOLD_ONLY.has(e.flag_code),
    }));

  const ro = stored.engine.rolledOver.filter((r) => !inScope || inScope(r.projectId));
  view.rolledOver = {
    count: ro.length,
    awaitingReview: ro.filter((r) => r.reason === 'awaiting_review').length,
    reviewedAfterCutoff: ro.filter((r) => r.reason === 'reviewed_after_cutoff').length,
    oldestDays: stored.rolledOverOldestDays,
  };
  view.notices = stored.engine.notices.map((x) => ({ code: x.code, message: x.message }));
  if (ro.some((r) => r.reason === 'under_appeal')) {
    const n = ro.filter((r) => r.reason === 'under_appeal').length;
    view.notices.push({ code: 'under_appeal', message: `${n} task${n === 1 ? ' is' : 's are'} waiting for an appeal decision and will be paid in the run after it is decided.` });
  }
  // A bonus approved (or ended early) after this calculation is not in it until finance recalculates.
  if (run.status === 'open' || run.status === 'calculated') {
    const changed = (await db.query<{ id: string; reason: string }>(
      `SELECT id, reason FROM bonus_rules
       WHERE status IN ('approved', 'ended') AND GREATEST(decided_at, COALESCE(ended_at, decided_at)) > $1 AND starts_at <= $2 ORDER BY id`,
      [view.calculation?.calculatedAt, view.run.cutoff],
    )).rows;
    for (const b of changed) view.notices.push({ code: 'bonus_changed', message: `Bonus ${b.id} (${b.reason}) was approved or ended after this calculation. Recalculate to include the change.` });
  }

  if (!inScope) {
    const sh = (await db.query<{ id: string; uploaded_by: string; uploaded_at: Date; source_name: string | null; matches: boolean; report: unknown }>(
      `SELECT id::text, uploaded_by, uploaded_at, source_name, matches, report FROM shadow_comparisons WHERE run_id = $1 ORDER BY id DESC LIMIT 1`,
      [runId],
    )).rows[0];
    if (sh) {
      view.shadow = {
        comparisonId: sh.id,
        uploadedBy: sh.uploaded_by,
        uploadedAt: new Date(sh.uploaded_at).toISOString(),
        sourceName: sh.source_name,
        matches: sh.matches,
        report: typeof sh.report === 'string' ? JSON.parse(sh.report) : sh.report,
        explanations: await shadowExplanations(db, sh.id),
      };
    }
  }
  return view;
}

export interface PaymentRow {
  contractorId: string;
  name: string;
  country: string;
  totalCents: number;
  rail: string | null;
  flags: string[];
  held: boolean;
  projects: string[];
}

/** One page of payments, filtered and searched. */
export async function runPayments(db: Queryable, runId: string, actor: Actor, opts: { filter?: 'all' | 'flagged' | 'held' | 'cleared'; q?: string; limit?: number; offset?: number }) {
  const run = await getRun(db, runId);
  const calcId = run.approved_calculation_id ?? run.current_calculation_id;
  if (!calcId) return { total: 0, rows: [] as PaymentRow[] };
  const { stored } = await loadStoredResult(db, calcId);
  const inScope = scopeOf(actor);
  const held = new Set(
    (await db.query<{ contractor_id: string }>(`SELECT DISTINCT contractor_id FROM run_exceptions WHERE run_id = $1 AND calculation_id = $2 AND resolution = 'hold'`, [runId, calcId])).rows.map((r) => r.contractor_id),
  );
  const payments = stored.engine.payments.map((p) => scoped(p, inScope)).filter((p): p is ContractorPayment => p !== null);
  const who = await names(db, payments.map((p) => p.contractorId));
  const q = opts.q?.trim().toLowerCase();
  let rows: PaymentRow[] = payments.map((p) => ({
    contractorId: p.contractorId,
    name: who.get(p.contractorId)?.name ?? p.contractorId,
    country: who.get(p.contractorId)?.country ?? '',
    totalCents: p.totalCents,
    rail: p.rail ?? null,
    flags: p.flags.map((f) => f.code),
    held: held.has(p.contractorId),
    projects: [...new Set(p.lines.map((l) => l.projectId))].sort(),
  }));
  if (opts.filter === 'flagged') rows = rows.filter((r) => r.flags.length);
  if (opts.filter === 'held') rows = rows.filter((r) => r.held);
  if (opts.filter === 'cleared') rows = rows.filter((r) => !r.flags.length && !r.held);
  if (q) rows = rows.filter((r) => r.name.toLowerCase().includes(q) || r.contractorId.toLowerCase().includes(q));
  rows.sort((a, b) => b.totalCents - a.totalCents || a.contractorId.localeCompare(b.contractorId));
  const offset = opts.offset ?? 0;
  return { total: rows.length, rows: rows.slice(offset, offset + (opts.limit ?? 100)) };
}

/** One contractor's lines and flags in the run. */
export async function runPayment(db: Queryable, runId: string, contractorId: string, actor: Actor) {
  const run = await getRun(db, runId);
  const calcId = run.approved_calculation_id ?? run.current_calculation_id;
  if (!calcId) return null;
  const { stored } = await loadStoredResult(db, calcId);
  const p = stored.engine.payments.find((x) => x.contractorId === contractorId);
  const s = p ? scoped(p, scopeOf(actor)) : null;
  if (!s) return null;
  return { contractorId, totalCents: s.totalCents, rail: s.rail ?? null, flags: s.flags, lines: s.lines, trackedSecondsInPeriod: s.trackedSecondsInPeriod };
}

const csvCell = (v: string | number | null | undefined) => {
  const s = v === null || v === undefined ? '' : String(v);
  // Quote, and neutralise leading characters spreadsheets treat as formulas.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) || safe !== s ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** Every pay line in the run as CSV, for finance's records and the shadow comparison. */
export async function runCsv(db: Queryable, runId: string): Promise<string> {
  const run = await getRun(db, runId);
  const calcId = run.approved_calculation_id ?? run.current_calculation_id;
  const header = ['run_id', 'contractor_id', 'contractor_name', 'country', 'project_id', 'line_type', 'task_id', 'bonus_id', 'amount_usd', 'detail', 'payment_status', 'flags'];
  if (!calcId) return header.join(',') + '\n';
  const { stored } = await loadStoredResult(db, calcId);
  const held = new Set(
    (await db.query<{ contractor_id: string }>(`SELECT DISTINCT contractor_id FROM run_exceptions WHERE run_id = $1 AND calculation_id = $2 AND resolution = 'hold'`, [runId, calcId])).rows.map((r) => r.contractor_id),
  );
  const who = await names(db, stored.engine.payments.map((p) => p.contractorId));
  const out = [header.join(',')];
  for (const p of stored.engine.payments) {
    for (const l of p.lines) {
      out.push(
        [runId, p.contractorId, who.get(p.contractorId)?.name, who.get(p.contractorId)?.country, l.projectId, l.type, l.taskId, l.bonusId, formatUsd(l.amountCents).replace(/[$,]/g, ''), l.detail, held.has(p.contractorId) ? 'held' : 'pay', p.flags.map((f) => f.code).join(' ')]
          .map(csvCell)
          .join(','),
      );
    }
  }
  return out.join('\n') + '\n';
}

export async function auditLog(db: Queryable, opts: { recordType?: string; recordId?: string; limit?: number }) {
  const { rows } = await db.query(
    `SELECT a.id::text AS id, a.actor_id, u.display_name AS actor_name, a.action, a.record_type, a.record_id, a.before, a.after, a.at
     FROM audit_events a LEFT JOIN staff_users u ON u.id = a.actor_id
     WHERE ($1::text IS NULL OR a.record_type = $1) AND ($2::text IS NULL OR a.record_id = $2)
     ORDER BY a.at DESC, a.id DESC LIMIT $3`,
    [opts.recordType ?? null, opts.recordId ?? null, opts.limit ?? 100],
  );
  return rows;
}
