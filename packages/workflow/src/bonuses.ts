import type { Db, Queryable } from '@caspally/db';
import { notify, staffFor } from '@caspally/notify';
import { bonusAmountFor, bonusProblems, findRate, formatUsd, workCents, type BonusRule, type BonusRuleBody, type ReviewStatus, type Task } from '@caspally/pay-engine';
import { addDays, audit, latestClosedPeriodStart, PayRunError, type Actor } from '@caspally/payrun';
import { randomBytes } from 'node:crypto';
import { projectRatesFor } from './rates.ts';

export type Template = BonusRuleBody['template'];

export interface BonusRequestInput {
  projectId: string;
  template: Template;
  /** The template's fields, for example { centsPerHour: 400 } for an hourly uplift. */
  params: Record<string, unknown>;
  startsAt: string;
  /** Exclusive. */
  endsAt: string;
  capCents?: number;
  reason: string;
}

export interface BonusEstimate {
  /** The closed work weeks the estimate replays the bonus against (up to 4), oldest first. */
  basisWeeks: Array<{ start: string; cents: number; contractorsWorked: number; contractorsEligible: number }>;
  /** Weeks with reviewed work on the project; weeks before the project had work are not averaged in. */
  weeksWithWork: number;
  /** Average per-week cost over the weeks with work. */
  weeklyCents: number;
  lowestWeekCents: number;
  highestWeekCents: number;
  /** Average contractors per week who would have qualified, and who worked. */
  contractorsEligible: number;
  contractorsWorked: number;
  /** Length of the bonus in weeks (can be fractional). */
  weeks: number;
  /** weeklyCents × weeks, before any cap. One-time bonuses are not scaled. */
  totalCents: number;
  /** totalCents after the budget cap. */
  expectedCents: number;
  note: string;
}

export interface BonusView {
  id: string;
  projectId: string;
  projectName: string;
  template: Template;
  params: Record<string, unknown>;
  summary: string;
  startsAt: string;
  endsAt: string;
  originalEndsAt: string | null;
  capCents: number | null;
  reason: string;
  status: 'requested' | 'approved' | 'declined' | 'withdrawn' | 'ended';
  /** For approved bonuses: where it is in its dates. */
  phase: 'scheduled' | 'running' | 'finished' | null;
  requestedBy: string;
  requestedByName: string | null;
  requestedAt: string;
  decidedBy: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  endedBy: string | null;
  endedAt: string | null;
  estimate: BonusEstimate | null;
  paidCents: number;
  /** What this viewer can do with it now. */
  can: { withdraw: boolean; decide: boolean; end: boolean };
}

const MAX_DAYS = 92;
const WEEK_MS = 7 * 86_400_000;
const iso = (d: Date | string) => new Date(d).toISOString();
const canSee = (a: Actor, projectId: string) => a.projectIds === 'all' || a.projectIds.includes(projectId);

/** One plain sentence describing what a bonus pays, as finance and contractors see it. */
export function describeBonus(template: Template, p: Record<string, unknown>, capCents?: number | null): string {
  const c = (v: unknown) => formatUsd(Number(v ?? 0));
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  let s: string;
  switch (template) {
    case 'hourly_uplift':
      s = `+${c(p.centsPerHour)} per approved hour`;
      break;
    case 'window_multiplier': {
      const parts: string[] = [];
      if (Array.isArray(p.daysUtc)) parts.push((p.daysUtc as number[]).map((d) => days[d]).join(', '));
      const h = p.hoursUtc as { from: number; to: number } | undefined;
      if (h) parts.push(`${String(h.from).padStart(2, '0')}:00–${String(h.to).padStart(2, '0')}:00 UTC`);
      s = `${(Number(p.multiplierBps) / 10000).toFixed(2)}× pay for approved work on ${parts.join(', ') || 'set times'}`;
      break;
    }
    case 'task_count':
      s = `${c(p.cents)} for ${p.threshold} or more approved tasks in a week`;
      break;
    case 'quality':
      s = `+${Number(p.percentBps) / 100}% of work pay at ${Number(p.minApprovalBps) / 100}% or higher approval on ${p.minReviewedTasks}+ reviewed tasks`;
      break;
    case 'one_time':
      s = `${c(p.cents)} once to ${(p.contractorIds as string[] | undefined)?.length ?? 0} named contractor${(p.contractorIds as string[] | undefined)?.length === 1 ? '' : 's'}`;
      break;
  }
  return capCents ? `${s}, capped at ${formatUsd(capCents)} in total` : s;
}

function toRule(id: string, input: BonusRequestInput): BonusRule {
  const rule: BonusRule = { id, projectId: input.projectId, status: 'requested', startsAt: input.startsAt, endsAt: input.endsAt, rule: { ...input.params, template: input.template } as BonusRuleBody };
  if (input.capCents !== undefined) rule.capCents = input.capCents;
  return rule;
}

async function validate(db: Queryable, input: BonusRequestInput): Promise<string[]> {
  const problems = bonusProblems(toRule('new', input));
  if (!input.reason?.trim()) problems.push('give a reason; finance and contractors see it');
  if (input.reason && input.reason.length > 500) problems.push('keep the reason under 500 characters');
  const start = Date.parse(input.startsAt);
  const end = Date.parse(input.endsAt);
  if (end - start > MAX_DAYS * 86_400_000) problems.push(`a bonus can run for at most ${MAX_DAYS} days; request another one after that`);
  if (input.template === 'one_time' && Array.isArray(input.params.contractorIds)) {
    const ids = input.params.contractorIds as string[];
    const found = new Set((await db.query<{ id: string }>(`SELECT id FROM contractors WHERE id = ANY($1)`, [ids])).rows.map((r) => r.id));
    const missing = ids.filter((i) => !found.has(i));
    if (missing.length) problems.push(`no contractor with id ${missing.join(', ')}`);
  }
  return problems;
}

const BASIS_WEEKS = 4;

/**
 * Estimates what a bonus will cost by replaying it against each of the last 4 closed work weeks'
 * reviewed tasks on the project, averaging the weeks that had work, then scaling to the bonus's length
 * and applying the cap. The lowest and highest week show how much it can swing. A guide for finance,
 * not a promise: real cost depends on the work done while the bonus runs.
 */
export async function estimateBonus(db: Queryable, input: BonusRequestInput, now = new Date()): Promise<BonusEstimate> {
  const problems = bonusProblems(toRule('estimate', input));
  if (problems.length) throw new PayRunError('invalid', `Cannot estimate: ${problems.join('; ')}.`);
  const lastStart = latestClosedPeriodStart(now);
  const firstStart = addDays(lastStart, -7 * (BASIS_WEEKS - 1));
  const rows = (
    await db.query<{ id: string; contractor_id: string; work_date: string; status: ReviewStatus; tracked: number }>(
      `SELECT t.id, t.contractor_id, t.work_date::text AS work_date, s.status,
              COALESCE((SELECT sum(ws.tracked_seconds) FROM work_sessions ws WHERE ws.task_id = t.id), 0)::int AS tracked
       FROM tasks t JOIN task_review_status s ON s.task_id = t.id
       WHERE t.project_id = $1 AND t.work_date >= $2::date AND t.work_date < $3::date AND s.status <> 'submitted'`,
      [input.projectId, iso(firstStart).slice(0, 10), iso(addDays(lastStart, 7)).slice(0, 10)],
    )
  ).rows;
  const rates = await projectRatesFor(db, input.projectId);
  const oneTime = input.template === 'one_time';
  const basisWeeks: BonusEstimate['basisWeeks'] = [];
  let workCents4 = 0;
  let taskCount = 0;

  for (let w = 0; w < BASIS_WEEKS; w++) {
    const start = addDays(firstStart, 7 * w);
    const end = addDays(start, 7);
    const tasks: Task[] = rows
      .filter((r) => r.work_date >= iso(start).slice(0, 10) && r.work_date < iso(end).slice(0, 10))
      .map((r) => ({ id: r.id, projectId: input.projectId, contractorId: r.contractor_id, workedAt: `${r.work_date}T12:00:00Z`, trackedSeconds: r.tracked, activityPercent: 100, status: r.status, reviewedAt: `${r.work_date}T12:00:00Z` }));
    if (!tasks.length) continue;
    taskCount += tasks.length;
    workCents4 += tasks.reduce((s, t) => {
      const r = findRate(rates, t);
      return s + (r && t.status !== 'rejected' ? workCents(r.model, t) : 0);
    }, 0);
    // Replay the rule over this week: same template and parameters, dates moved to the week, no cap.
    const replay: BonusRule = { ...toRule('estimate', input), status: 'approved', startsAt: iso(start), endsAt: iso(end) };
    delete replay.capCents;
    const contractors = [...new Set(tasks.map((t) => t.contractorId))].sort();
    const ctx = { rates, periodStart: iso(start), contractorIds: contractors, bonusSpentCents: {}, oneTimePaid: [] };
    let cents = 0;
    let eligible = 0;
    if (!oneTime) {
      for (const c of contractors) {
        const amount = bonusAmountFor(replay, c, { ...ctx, runTasks: tasks.filter((t) => t.contractorId === c) }).cents;
        if (amount > 0) {
          eligible += 1;
          cents += amount;
        }
      }
    }
    basisWeeks.push({ start: iso(start), cents, contractorsWorked: contractors.length, contractorsEligible: eligible });
  }

  const n = basisWeeks.length;
  const avg = (f: (w: BonusEstimate['basisWeeks'][number]) => number) => (n ? Math.round(basisWeeks.reduce((s, w) => s + f(w), 0) / n) : 0);
  const weeks = Math.round(((Date.parse(input.endsAt) - Date.parse(input.startsAt)) / WEEK_MS) * 100) / 100;
  let weeklyCents: number;
  let lowest: number;
  let highest: number;
  let eligible: number;
  let totalCents: number;
  if (oneTime) {
    const ids = (input.params.contractorIds as string[]) ?? [];
    weeklyCents = lowest = highest = totalCents = ids.length * Number(input.params.cents ?? 0);
    eligible = ids.length;
  } else {
    weeklyCents = avg((w) => w.cents);
    lowest = n ? Math.min(...basisWeeks.map((w) => w.cents)) : 0;
    highest = n ? Math.max(...basisWeeks.map((w) => w.cents)) : 0;
    eligible = avg((w) => w.contractorsEligible);
    totalCents = Math.round(weeklyCents * weeks);
  }
  const expectedCents = input.capCents !== undefined ? Math.min(totalCents, input.capCents) : totalCents;
  const capped = input.capCents !== undefined && totalCents > input.capCents ? ', and limited by the cap' : '';
  const note = oneTime
    ? `${eligible} named contractor${eligible === 1 ? '' : 's'} × ${formatUsd(Number(input.params.cents ?? 0))}.`
    : n === 0
      ? 'No reviewed work on this project in the last 4 weeks, so there is nothing to estimate from.'
      : `Average of ${n} week${n === 1 ? '' : 's'} with work (${taskCount} reviewed task${taskCount === 1 ? '' : 's'}, work pay ${formatUsd(workCents4)}), scaled to ${weeks} week${weeks === 1 ? '' : 's'}${capped}.`;
  return {
    basisWeeks,
    weeksWithWork: n,
    weeklyCents,
    lowestWeekCents: lowest,
    highestWeekCents: highest,
    contractorsEligible: eligible,
    contractorsWorked: avg((w) => w.contractorsWorked),
    weeks,
    totalCents,
    expectedCents,
    note,
  };
}

/** A project lead requests a bonus for one of their projects. Finance is notified. */
export async function requestBonus(db: Db, actor: Actor, input: BonusRequestInput, now = new Date()): Promise<BonusView> {
  if (actor.role !== 'lead') throw new PayRunError('forbidden', 'Only project leads request bonuses; finance approves them.');
  if (!canSee(actor, input.projectId)) throw new PayRunError('forbidden', 'You can only request bonuses for your own projects.');
  const problems = await validate(db, input);
  if (problems.length) throw new PayRunError('invalid', `Fix the request: ${problems.join('; ')}.`);
  const estimate = await estimateBonus(db, input, now);
  const id = `B-${randomBytes(4).toString('hex')}`;
  await db.transaction(async (tx) => {
    const project = (await tx.query<{ name: string }>(`SELECT name FROM projects WHERE id = $1`, [input.projectId])).rows[0];
    if (!project) throw new PayRunError('not_found', `Project ${input.projectId} does not exist.`);
    await tx.query(
      `INSERT INTO bonus_rules (id, project_id, template, params, starts_at, ends_at, cap_cents, reason, requested_by, estimate)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [id, input.projectId, input.template, JSON.stringify(input.params), input.startsAt, input.endsAt, input.capCents ?? null, input.reason.trim(), actor.id, JSON.stringify(estimate)],
    );
    await audit(tx, actor.id, 'bonus_requested', 'bonus_rule', id, null, { ...input, estimate });
    const finance = await staffFor(tx, { roles: ['finance'] });
    await notify(
      tx,
      finance.map((f) => ({
        recipient: f,
        kind: 'bonus_requested' as const,
        title: `Bonus request for ${project.name}: about ${formatUsd(estimate.expectedCents)}`,
        body: `${describeBonus(input.template, input.params, input.capCents)}, ${input.startsAt.slice(0, 10)} to ${input.endsAt.slice(0, 10)}.\nReason: ${input.reason.trim()}\nEstimated cost: ${formatUsd(estimate.expectedCents)}. ${estimate.note}`,
        link: '#bonuses',
        dedupeKey: `bonus-requested:${id}:${f.id}`,
      })),
    );
  });
  return getBonus(db, actor, id, now);
}

type Row = {
  id: string; project_id: string; project_name: string; template: Template; params: Record<string, unknown>; starts_at: Date; ends_at: Date; original_ends_at: Date | null;
  cap_cents: string | null; reason: string; status: BonusView['status']; requested_by: string; requested_by_name: string | null; requested_at: Date; decided_by: string | null;
  decided_by_name: string | null; decided_at: Date | null; decision_note: string | null; ended_by: string | null; ended_at: Date | null; estimate: BonusEstimate | null; paid_cents: string;
};

const SELECT = `SELECT b.*, p.name AS project_name, ru.display_name AS requested_by_name, du.display_name AS decided_by_name,
                       COALESCE((SELECT sum(pl.amount_cents) FROM pay_lines pl WHERE pl.bonus_rule_id = b.id), 0) AS paid_cents
                FROM bonus_rules b JOIN projects p ON p.id = b.project_id
                LEFT JOIN staff_users ru ON ru.id = b.requested_by LEFT JOIN staff_users du ON du.id = b.decided_by`;

function view(r: Row, actor: Actor, now: Date): BonusView {
  const start = new Date(r.starts_at).getTime();
  const end = new Date(r.ends_at).getTime();
  const t = now.getTime();
  const phase = r.status === 'approved' ? (t < start ? 'scheduled' : t < end ? 'running' : 'finished') : null;
  const cap = r.cap_cents === null ? null : Number(r.cap_cents);
  return {
    id: r.id,
    projectId: r.project_id,
    projectName: r.project_name,
    template: r.template,
    params: r.params,
    summary: describeBonus(r.template, r.params, cap),
    startsAt: iso(r.starts_at),
    endsAt: iso(r.ends_at),
    originalEndsAt: r.original_ends_at ? iso(r.original_ends_at) : null,
    capCents: cap,
    reason: r.reason,
    status: r.status,
    phase,
    requestedBy: r.requested_by,
    requestedByName: r.requested_by_name,
    requestedAt: iso(r.requested_at),
    decidedBy: r.decided_by,
    decidedByName: r.decided_by_name,
    decidedAt: r.decided_at ? iso(r.decided_at) : null,
    decisionNote: r.decision_note,
    endedBy: r.ended_by,
    endedAt: r.ended_at ? iso(r.ended_at) : null,
    estimate: r.estimate,
    paidCents: Number(r.paid_cents),
    can: {
      withdraw: r.status === 'requested' && r.requested_by === actor.id,
      decide: r.status === 'requested' && actor.role === 'finance' && r.requested_by !== actor.id,
      end: r.status === 'approved' && phase !== 'finished' && (actor.role === 'finance' || r.requested_by === actor.id),
    },
  };
}

export async function getBonus(db: Queryable, actor: Actor, id: string, now = new Date()): Promise<BonusView> {
  const r = (await db.query<Row>(`${SELECT} WHERE b.id = $1`, [id])).rows[0];
  if (!r || actor.role === 'reviewer' || !canSee(actor, r.project_id)) throw new PayRunError('not_found', `Bonus ${id} not found.`);
  return view(r, actor, now);
}

/** Leads see their projects' bonuses; finance and admins see all. Requests waiting for a decision come first. */
export async function listBonuses(db: Queryable, actor: Actor, now = new Date()): Promise<BonusView[]> {
  if (actor.role === 'reviewer') throw new PayRunError('forbidden', 'Bonuses are for project leads and finance.');
  const rows = (
    await db.query<Row>(
      `${SELECT} WHERE ($1::text[] IS NULL OR b.project_id = ANY($1))
       ORDER BY (b.status = 'requested') DESC, b.requested_at DESC LIMIT 300`,
      [actor.projectIds === 'all' ? null : actor.projectIds],
    )
  ).rows;
  return rows.map((r) => view(r, actor, now));
}

async function lock(tx: Queryable, id: string): Promise<{ id: string; project_id: string; status: string; requested_by: string; starts_at: Date; ends_at: Date; reason: string; template: Template; params: Record<string, unknown>; cap_cents: string | null }> {
  const r = (await tx.query<{ id: string; project_id: string; status: string; requested_by: string; starts_at: Date; ends_at: Date; reason: string; template: Template; params: Record<string, unknown>; cap_cents: string | null }>(
    `SELECT id, project_id, status, requested_by, starts_at, ends_at, reason, template, params, cap_cents FROM bonus_rules WHERE id = $1 FOR UPDATE`,
    [id],
  )).rows[0];
  if (!r) throw new PayRunError('not_found', `Bonus ${id} not found.`);
  return r;
}

export async function withdrawBonus(db: Db, actor: Actor, id: string, now = new Date()): Promise<BonusView> {
  await db.transaction(async (tx) => {
    const b = await lock(tx, id);
    if (b.requested_by !== actor.id) throw new PayRunError('forbidden', 'Only the lead who requested this bonus can withdraw it.');
    if (b.status !== 'requested') throw new PayRunError('conflict', `This bonus is already ${b.status}.`);
    await tx.query(`UPDATE bonus_rules SET status = 'withdrawn' WHERE id = $1`, [id]);
    await audit(tx, actor.id, 'bonus_withdrawn', 'bonus_rule', id, { status: 'requested' }, { status: 'withdrawn' });
  });
  return getBonus(db, actor, id, now);
}

/**
 * Finance approves or declines a request. A declined request needs a note. The approver can never be
 * the lead who asked. An approved bonus applies automatically to unpaid work inside its dates from
 * the next calculation; a run already calculated must be recalculated to include it.
 */
export async function decideBonus(db: Db, actor: Actor, id: string, input: { decision: 'approve' | 'decline'; note?: string }, now = new Date()): Promise<BonusView> {
  if (actor.role !== 'finance') throw new PayRunError('forbidden', 'Only finance approves or declines bonuses.');
  const note = input.note?.trim() || null;
  if (input.decision === 'decline' && !note) throw new PayRunError('invalid', 'Say why the bonus is declined. The lead sees your note.');
  await db.transaction(async (tx) => {
    const b = await lock(tx, id);
    if (b.status !== 'requested') throw new PayRunError('conflict', `This bonus is already ${b.status}.`);
    if (b.requested_by === actor.id) throw new PayRunError('forbidden', 'You requested this bonus, so someone else in finance must decide it.');
    if (input.decision === 'approve') {
      const problems = bonusProblems({ id, projectId: b.project_id, status: 'approved', startsAt: iso(b.starts_at), endsAt: iso(b.ends_at), rule: { ...b.params, template: b.template } as BonusRuleBody, ...(b.cap_cents ? { capCents: Number(b.cap_cents) } : {}) });
      if (problems.length) throw new PayRunError('invalid', `This bonus cannot be applied as written: ${problems.join('; ')}. Decline it and ask for a new request.`);
    }
    const status = input.decision === 'approve' ? 'approved' : 'declined';
    await tx.query(`UPDATE bonus_rules SET status = $2, decided_by = $3, decided_at = $4, decision_note = $5 WHERE id = $1`, [id, status, actor.id, now.toISOString(), note]);
    await audit(tx, actor.id, `bonus_${status}`, 'bonus_rule', id, { status: 'requested' }, { status, note });
    await notify(tx, [
      {
        recipient: { type: 'staff', id: b.requested_by },
        kind: 'bonus_decided',
        title: `Your bonus request was ${status}: ${b.reason.slice(0, 80)}`,
        body: status === 'approved' ? `It applies automatically to approved work from ${iso(b.starts_at).slice(0, 10)} to ${iso(b.ends_at).slice(0, 10)}.${note ? `\nFinance’s note: ${note}` : ''}` : `Finance’s note: ${note}`,
        link: '#bonuses',
        dedupeKey: `bonus-decided:${id}`,
      },
    ]);
  });
  return getBonus(db, actor, id, now);
}

/**
 * Ends an approved bonus early: work from now on no longer qualifies; unpaid work already inside its
 * dates is still paid. A bonus that has not started yet simply ends.
 */
export async function endBonus(db: Db, actor: Actor, id: string, input: { note: string }, now = new Date()): Promise<BonusView> {
  const note = input.note?.trim();
  if (!note) throw new PayRunError('invalid', 'Say why the bonus is ending early.');
  await db.transaction(async (tx) => {
    const b = await lock(tx, id);
    if (actor.role !== 'finance' && b.requested_by !== actor.id) throw new PayRunError('forbidden', 'Only finance or the lead who requested this bonus can end it.');
    if (b.status !== 'approved') throw new PayRunError('conflict', `Only an approved bonus can be ended; this one is ${b.status}.`);
    const t = now.getTime();
    if (t >= new Date(b.ends_at).getTime()) throw new PayRunError('conflict', 'This bonus has already finished.');
    if (t <= new Date(b.starts_at).getTime()) {
      await tx.query(`UPDATE bonus_rules SET status = 'ended', ended_by = $2, ended_at = $3 WHERE id = $1`, [id, actor.id, now.toISOString()]);
    } else {
      await tx.query(`UPDATE bonus_rules SET original_ends_at = ends_at, ends_at = $3, ended_by = $2, ended_at = $3 WHERE id = $1`, [id, actor.id, now.toISOString()]);
    }
    await audit(tx, actor.id, 'bonus_ended_early', 'bonus_rule', id, { endsAt: iso(b.ends_at) }, { endsAt: now.toISOString(), note });
  });
  return getBonus(db, actor, id, now);
}
