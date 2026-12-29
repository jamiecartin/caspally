import { migrate, openPglite, type Db } from '@caspally/db';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  addHold,
  approveRun,
  calculate,
  compareShadow,
  confirmProject,
  cutoffFor,
  ensureRun,
  latestClosedPeriodStart,
  parseManualTotals,
  PayRunError,
  readiness,
  releaseHold,
  resolveException,
  runCsv,
  runIdFor,
  runPayments,
  runView,
  runWeeklyJob,
  type Actor,
} from '../src/index.ts';

const fin: Actor = { id: 'fin', role: 'finance', projectIds: 'all' };
const admin: Actor = { id: 'admin', role: 'admin', projectIds: 'all' };
const leadAtlas: Actor = { id: 'lead-a', role: 'lead', projectIds: ['atlas'] };
const leadDelta: Actor = { id: 'lead-d', role: 'lead', projectIds: ['delta'] };
const reviewer: Actor = { id: 'rev', role: 'reviewer', projectIds: ['atlas'] };

const W50 = '2026-W50';
const beforeCutoff = new Date('2026-12-14T10:00:00Z');
const afterCutoff = new Date('2026-12-16T01:00:00Z');

async function rejects(p: Promise<unknown>, kind: PayRunError['kind'], pattern?: RegExp) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof PayRunError, `expected PayRunError, got ${String(e)}`);
    assert.equal(e.kind, kind, e.message);
    if (pattern) assert.match(e.message, pattern);
    return true;
  });
}

const one = async <T>(db: Db, sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0] as T;

describe('pay weeks', () => {
  test('runs are named by ISO week, cut off Tuesday 23:59:59.999 UTC after the week', () => {
    assert.equal(runIdFor(new Date('2026-12-07T00:00:00Z')), '2026-W50');
    assert.equal(runIdFor(new Date('2026-12-28T00:00:00Z')), '2026-W53');
    assert.equal(runIdFor(new Date('2027-01-04T00:00:00Z')), '2027-W01');
    assert.equal(runIdFor(new Date('2025-12-29T00:00:00Z')), '2026-W01');
    assert.equal(cutoffFor(new Date('2026-12-07T00:00:00Z')).toISOString(), '2026-12-15T23:59:59.999Z');
  });

  test('the latest closed week ends the Sunday before', () => {
    assert.equal(latestClosedPeriodStart(new Date('2026-12-20T23:59:00Z')).toISOString(), '2026-12-07T00:00:00.000Z');
    assert.equal(latestClosedPeriodStart(new Date('2026-12-21T00:00:01Z')).toISOString(), '2026-12-14T00:00:00.000Z');
  });
});

describe('weekly pay run', () => {
  let db: Db;
  let calcId: string;

  before(async () => {
    db = await openPglite();
    await migrate(db);
    await db.exec(`
      INSERT INTO projects (id, name, work_description, lead_user_id, auto_approve_score, spot_check_percent, escalate_after_days) VALUES
        ('atlas', 'Atlas', 'Rating', 'lead-a', 90, 0, 14), ('delta', 'Delta', 'Writing', 'lead-d', 90, 0, 14);
      INSERT INTO rate_versions (id, project_id, pay_model, hourly_cents, effective_from, approved_by, created_by) VALUES ('atlas-v1', 'atlas', 'hourly', 2200, '2026-01-01Z', 'fin', 'eng');
      INSERT INTO rate_versions (id, project_id, pay_model, hourly_cents, guaranteed_cents, effective_from, approved_by, created_by) VALUES ('delta-v1', 'delta', 'hybrid', 4000, 10000, '2026-01-01Z', 'fin', 'eng');
      INSERT INTO contractors (id, display_name, country_code, email, payout_rail, payout_account_ref, payout_verified_at, tax_form_type, tax_form_received_at) VALUES
        ('C-1', 'Ava', 'US', 'ava@example.com', 'paypal', 'pp-1', now(), 'W-9', now()),
        ('C-2', 'Mateo', 'MX', 'mateo@example.com', 'stripe', 'acct-2', now(), 'W-8BEN', now());
      INSERT INTO contractors (id, display_name, country_code, tax_form_type, tax_form_received_at) VALUES ('C-3', '=Lena', 'DE', 'W-8BEN', now());
      INSERT INTO staff_users (id, display_name, email, role) VALUES
        ('lead-a', 'Atlas Lead', 'la@example.com', 'lead'), ('lead-d', 'Delta Lead', 'ld@example.com', 'lead'), ('fin', 'Finance', 'f@example.com', 'finance');
      INSERT INTO tasks (id, project_id, contractor_id, submitted_at, work_date, claimed_seconds) VALUES
        ('T-1', 'atlas', 'C-1', '2026-12-08T20:00Z', '2026-12-08', 7200),
        ('T-2', 'delta', 'C-2', '2026-12-09T20:00Z', '2026-12-09', 3600),
        ('T-3', 'atlas', 'C-3', '2026-12-09T20:00Z', '2026-12-09', 3600),
        ('T-4', 'atlas', 'C-1', '2026-12-10T20:00Z', '2026-12-10', 3600),
        ('T-5', 'atlas', 'C-1', '2026-12-11T20:00Z', '2026-12-11', 3600);
      INSERT INTO work_sessions (id, task_id, contractor_id, started_at, ended_at, tracked_seconds, device_id, device_signature, source) VALUES
        ('S-1', 'T-1', 'C-1', '2026-12-08T09:00Z', '2026-12-08T11:00Z', 7200, 'hubstaff', 'x', 'hubstaff_import'),
        ('S-2', 'T-2', 'C-2', '2026-12-09T09:00Z', '2026-12-09T10:00Z', 3600, 'hubstaff', 'x', 'hubstaff_import'),
        ('S-3', 'T-3', 'C-3', '2026-12-09T09:00Z', '2026-12-09T10:00Z', 3600, 'hubstaff', 'x', 'hubstaff_import'),
        ('S-5', 'T-5', 'C-1', '2026-12-11T09:00Z', '2026-12-11T10:00Z', 3600, 'hubstaff', 'x', 'hubstaff_import');
      INSERT INTO activity_blocks VALUES ('S-1', '2026-12-08T09:00Z', 70), ('S-3', '2026-12-09T09:00Z', 65);
      INSERT INTO review_decisions (task_id, decision, reviewer_id, reason_code, decided_at, source) VALUES
        ('T-1', 'approved', 'rev', NULL, '2026-12-09T12:00Z', 'reviewer'),
        ('T-2', 'rejected', 'rev', 'quality', '2026-12-10T12:00Z', 'reviewer'),
        ('T-3', 'approved', 'rev', NULL, '2026-12-10T12:00Z', 'reviewer'),
        ('T-5', 'approved', 'rev', NULL, '2026-12-16T12:00Z', 'reviewer');
    `);
  });
  after(() => db.close());

  test('before the cut-off the job creates the run and keeps a preview up to date', async () => {
    const out = await runWeeklyJob(db, beforeCutoff);
    assert.equal(out.runId, W50);
    assert.equal(out.created, true);
    assert.equal(out.calculation?.kind, 'preview');
    const run = await one<{ status: string }>(db, `SELECT status FROM pay_runs WHERE id = $1`, [W50]);
    assert.equal(run.status, 'open');
    const again = await runWeeklyJob(db, beforeCutoff);
    assert.equal(again.created, false);
    assert.equal(again.calculation?.unchanged, true, 'no new calculation when nothing changed');
    await rejects(confirmProject(db, leadAtlas, W50, 'atlas', { calculationId: out.calculation?.calculationId as string }), 'conflict', /after the review cut-off/);
  });

  test('after the cut-off the job makes the official calculation once', async () => {
    const out = await runWeeklyJob(db, afterCutoff);
    assert.equal(out.calculation?.kind, 'official');
    calcId = out.calculation?.calculationId as string;
    // T-1 2h × $22 = $44; T-2 rejected hybrid = $100 guaranteed; T-3 1h = $22. T-4 unreviewed and T-5 reviewed after the cut-off roll over.
    assert.equal(out.calculation?.totalCents, 4400 + 10000 + 2200);
    const run = await one<{ status: string }>(db, `SELECT status FROM pay_runs WHERE id = $1`, [W50]);
    assert.equal(run.status, 'calculated');
    assert.equal((await runWeeklyJob(db, afterCutoff)).skipped, 'official calculation already made');

    const view = await runView(db, W50, fin);
    assert.equal(view.rolledOver?.awaitingReview, 1);
    assert.equal(view.rolledOver?.reviewedAfterCutoff, 1);
    assert.deepEqual(view.exceptions.map((e) => [e.contractorId, e.flag]), [['C-3', 'no_payout_account']]);
    assert.deepEqual(view.projects.map((p) => [p.id, p.stats.cents, p.stats.approvedTasks, p.stats.rejectedTasks]), [['atlas', 6600, 2, 0], ['delta', 10000, 0, 1]]);
  });

  test('only the project lead confirms, and only the calculation they saw', async () => {
    await rejects(confirmProject(db, reviewer, W50, 'atlas', { calculationId: calcId }), 'forbidden');
    await rejects(confirmProject(db, fin, W50, 'atlas', { calculationId: calcId }), 'forbidden');
    await rejects(confirmProject(db, leadAtlas, W50, 'delta', { calculationId: calcId }), 'forbidden');
    await rejects(confirmProject(db, leadAtlas, W50, 'atlas', { calculationId: '999' }), 'conflict', /recalculated/);
    const ok = await confirmProject(db, leadAtlas, W50, 'atlas', { calculationId: calcId, note: 'Hours match the tracker' });
    assert.equal(ok.confirmedCents, 6600);

    const r = await readiness(db, W50);
    assert.equal(r.ready, false);
    assert.equal(r.projectsConfirmed, 1);
    assert.ok(r.blockers.some((b) => /delta/.test(b)));
    assert.ok(r.blockers.some((b) => /1 flagged payment still needs a decision/.test(b)));
  });

  test('a lead sees only their projects', async () => {
    const view = await runView(db, W50, leadAtlas);
    assert.deepEqual(view.projects.map((p) => p.id), ['atlas']);
    assert.equal(view.totals?.totalCents, 6600);
    assert.equal(view.totals?.byRail, null);
    assert.equal(view.shadow, null);
    const pays = await runPayments(db, W50, leadAtlas, {});
    assert.deepEqual(pays.rows.map((p) => p.contractorId).sort(), ['C-1', 'C-3']);
    assert.deepEqual(view.exceptions.map((e) => [e.contractorId, e.paymentCents]), [['C-3', 2200]]);
    assert.deepEqual((await runView(db, W50, leadDelta)).exceptions, [], 'a lead does not see flags on other projects’ contractors');
  });

  test('finance resolves flags with a note; some problems can only be held', async () => {
    const ex = (await runView(db, W50, fin)).exceptions[0];
    assert.ok(ex);
    await rejects(resolveException(db, leadAtlas, W50, ex.id, { resolution: 'hold', note: 'x' }), 'forbidden');
    await rejects(resolveException(db, fin, W50, ex.id, { resolution: 'include', note: 'pay anyway' }), 'invalid', /payout account/);
    await rejects(resolveException(db, fin, W50, ex.id, { resolution: 'hold', note: '   ' }), 'invalid');
    await resolveException(db, fin, W50, ex.id, { resolution: 'hold', note: 'Waiting for PayPal details' });
  });

  test('approval waits for every lead', async () => {
    await rejects(approveRun(db, leadAtlas, W50, { calculationId: calcId }), 'forbidden');
    await rejects(approveRun(db, admin, W50, { calculationId: calcId }), 'forbidden');
    await rejects(approveRun(db, fin, W50, { calculationId: calcId }), 'conflict', /delta/);
    await confirmProject(db, leadDelta, W50, 'delta', { calculationId: calcId });
  });

  test('recalculating keeps confirmations and resolutions whose amounts did not change', async () => {
    await db.query(`UPDATE contractors SET tax_form_received_at = NULL WHERE id = 'C-2'`);
    const out = await calculate(db, W50, { by: 'fin', now: afterCutoff });
    assert.equal(out.unchanged, false);
    assert.notEqual(out.calculationId, calcId);
    await rejects(approveRun(db, fin, W50, { calculationId: calcId }), 'conflict', /recalculated/);
    calcId = out.calculationId;

    const r = await readiness(db, W50);
    assert.equal(r.projectsConfirmed, 2, 'totals did not change, so both confirmations carry over');
    assert.equal(r.exceptionsOpen, 1, 'only the new tax form flag needs a decision');
    assert.deepEqual(r.heldContractors, ['C-3'], 'the hold carried over');

    const ex = (await runView(db, W50, fin)).exceptions.find((e) => e.flag === 'tax_form_missing');
    assert.ok(ex);
    await resolveException(db, fin, W50, ex.id, { resolution: 'include', note: 'Form received by email; upload pending' });
    assert.equal((await readiness(db, W50)).ready, true);
  });

  test('a manual hold: leads only for their contractors, finance releases', async () => {
    await rejects(addHold(db, leadAtlas, W50, { contractorId: 'C-2', note: 'not mine' }), 'forbidden');
    await rejects(addHold(db, reviewer, W50, { contractorId: 'C-1', note: 'x' }), 'forbidden');
    await addHold(db, leadAtlas, W50, { contractorId: 'C-1', note: 'Checking hours with the contractor' });
    await rejects(addHold(db, fin, W50, { contractorId: 'C-1', note: 'again' }), 'conflict', /already on hold/);
    assert.deepEqual((await readiness(db, W50)).heldContractors, ['C-1', 'C-3']);
    await rejects(releaseHold(db, leadAtlas, W50, { contractorId: 'C-1', note: 'ok' }), 'forbidden');
    await releaseHold(db, fin, W50, { contractorId: 'C-1', note: 'Lead confirmed hours are right' });
    assert.deepEqual((await readiness(db, W50)).heldContractors, ['C-3']);
  });

  test('finance approves the batch: lines, settled tasks and payouts, except held contractors', async () => {
    await db.query(`UPDATE platform_settings SET value = '"live"' WHERE key = 'payout_mode'`);
    const out = await approveRun(db, fin, W50, { calculationId: calcId, note: 'Weekly batch' });
    assert.deepEqual(out, { runId: W50, paidCents: 14400, paidContractors: 2, heldCents: 2200, heldContractors: 1, settledTasks: 2, payoutMode: 'live' });

    const run = await one<{ status: string; approved_by: string; total_cents: string }>(db, `SELECT status, approved_by, total_cents FROM pay_runs WHERE id = $1`, [W50]);
    assert.deepEqual([run.status, run.approved_by, Number(run.total_cents)], ['approved', 'fin', 14400]);
    const lines = (await db.query<{ contractor_id: string; line_type: string; amount_cents: string }>(`SELECT contractor_id, line_type, amount_cents FROM pay_lines WHERE run_id = $1 ORDER BY contractor_id`, [W50])).rows;
    assert.deepEqual(lines.map((l) => [l.contractor_id, l.line_type, Number(l.amount_cents)]), [['C-1', 'work', 4400], ['C-2', 'guaranteed', 10000]]);
    const paid = (await db.query<{ id: string; paid_in_run_id: string | null }>(`SELECT id, paid_in_run_id FROM tasks ORDER BY id`)).rows;
    assert.deepEqual(paid.map((t) => [t.id, t.paid_in_run_id]), [['T-1', W50], ['T-2', W50], ['T-3', null], ['T-4', null], ['T-5', null]]);
    const payouts = (await db.query<{ id: string; rail: string; status: string }>(`SELECT id, rail, status FROM payouts ORDER BY id`)).rows;
    assert.deepEqual(payouts.map((p) => [p.id, p.rail, p.status]), [[`${W50}:C-1`, 'paypal', 'queued'], [`${W50}:C-2`, 'stripe', 'queued']]);
    const audit = (await db.query<{ action: string }>(`SELECT action FROM audit_events WHERE record_id = $1 ORDER BY id`, [W50])).rows.map((a) => a.action);
    assert.deepEqual([...new Set(audit)].sort(), ['exception_resolved', 'hold_added', 'hold_released', 'project_confirmed', 'run_approved', 'run_calculated', 'run_created']);
  });

  test('an approved run is locked', async () => {
    await rejects(calculate(db, W50, { by: 'fin', now: afterCutoff }), 'conflict');
    await rejects(approveRun(db, fin, W50, { calculationId: calcId }), 'conflict');
    await assert.rejects(db.query(`INSERT INTO review_decisions (task_id, decision, reviewer_id, reason_code, source) VALUES ('T-1', 'rejected', 'rev', 'quality', 'reviewer')`), /already paid/);
    await assert.rejects(db.query(`INSERT INTO pay_lines (run_id, contractor_id, project_id, line_type, amount_cents, adjustment_reason, adjustment_approved_by, detail) VALUES ($1, 'C-1', 'atlas', 'adjustment', 100, 'x', 'fin', 'x')`, [W50]), /approved/);
    await assert.rejects(db.query(`UPDATE run_calculations SET total_cents = 0`), /append-only/);
  });

  test('held and late-reviewed work is paid in the next run', async () => {
    const out = await runWeeklyJob(db, new Date('2026-12-23T01:00:00Z'));
    assert.equal(out.runId, '2026-W51');
    assert.equal(out.calculation?.kind, 'official');
    const view = await runView(db, '2026-W51', fin);
    const pays = await runPayments(db, '2026-W51', fin, {});
    // T-3 (held last week) and T-5 (reviewed after last week's cut-off). T-4 is still waiting for review.
    assert.deepEqual(pays.rows.map((p) => [p.contractorId, p.totalCents]).sort(), [['C-1', 2200], ['C-3', 2200]]);
    assert.equal(view.rolledOver?.awaitingReview, 1);
  });

  test('a later run cannot become official while an earlier one is unapproved', async () => {
    await ensureRun(db, new Date('2026-12-21T00:00:00Z'), 'test');
    const out = await calculate(db, '2026-W52', { by: 'fin', now: new Date('2026-12-30T10:00:00Z') });
    assert.equal(out.kind, 'preview');
    assert.deepEqual(out.blockedBy, ['2026-W51']);
    const r = await readiness(db, '2026-W52');
    assert.ok(r.blockers.some((b) => /2026-W51/.test(b)));
  });

  test('shadow comparison against finance’s manual totals', async () => {
    await rejects(compareShadow(db, leadAtlas, W50, { csv: 'x' }), 'forbidden');
    await rejects(compareShadow(db, fin, W50, { csv: 'name,value\na,1' }), 'invalid', /contractor column/);
    const report = await compareShadow(db, fin, W50, { csv: 'Contractor ID,Amount\nC-1,$44.00\nmateo@example.com,99.00\nnobody@example.com,5\n', sourceName: 'manual-w50.csv' });
    assert.equal(report.matches, false);
    assert.deepEqual(report.diffs.map((d) => [d.contractorId, d.diffCents]), [['C-2', 100]], 'C-3 was held, so like the manual sheet the approved run does not pay them');
    assert.equal(report.engineTotalCents, 14400);
    assert.equal(report.diffs[0]?.name, 'Mateo');
    assert.deepEqual(report.problems, ['Row 4: no contractor with email nobody@example.com']);
    const view = await runView(db, W50, fin);
    assert.equal(view.shadow?.matches, false);
    assert.equal(view.shadow?.sourceName, 'manual-w50.csv');
  });

  test('manual totals: several rows per contractor add up; bad amounts are reported', () => {
    const r = parseManualTotals('email,total\nA@example.com,10\na@example.com,"1,250.50"\nC-9,abc\n', new Map([['a@example.com', 'C-1']]));
    assert.deepEqual(r.expected, { 'C-1': 126050 });
    assert.deepEqual(r.problems, ['Row 4: "abc" is not an amount']);
  });

  test('CSV export lists every line and neutralises spreadsheet formulas', async () => {
    const csv = await runCsv(db, W50);
    const rows = csv.trim().split('\n');
    assert.equal(rows[0], 'run_id,contractor_id,contractor_name,country,project_id,line_type,task_id,bonus_id,amount_usd,detail,payment_status,flags');
    assert.equal(rows.length, 4);
    assert.ok(rows.some((r) => r.startsWith(`${W50},C-3,"'=Lena",DE,atlas,work,T-3,,22.00,`) && r.includes(',held,no_payout_account')));
  });
});
