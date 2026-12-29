import { migrate, openPglite, type Db } from '@caspally/db';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  approveRun,
  cancelGoLive,
  confirmGoLive,
  confirmProject,
  explainDifference,
  getSettings,
  goLiveStatus,
  PayRunError,
  requestGoLive,
  returnToShadow,
  runWeeklyJob,
  setPayoutSchedule,
  setPayoutsPaused,
  type Actor,
} from '../src/index.ts';

const fin: Actor = { id: 'fin', role: 'finance', projectIds: 'all' };
const fin2: Actor = { id: 'fin2', role: 'finance', projectIds: 'all' };
const admin: Actor = { id: 'admin', role: 'admin', projectIds: 'all' };
const lead: Actor = { id: 'lead-a', role: 'lead', projectIds: ['atlas'] };

async function rejects(p: Promise<unknown>, kind: PayRunError['kind'], pattern?: RegExp) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof PayRunError, String(e));
    assert.equal(e.kind, kind, e.message);
    if (pattern) assert.match(e.message, pattern);
    return true;
  });
}

describe('shadow mode and going live', () => {
  let db: Db;
  before(async () => {
    db = await openPglite();
    await migrate(db);
    await db.exec(`
      INSERT INTO projects (id, name, work_description, lead_user_id, auto_approve_score, spot_check_percent, escalate_after_days) VALUES ('atlas', 'Atlas', 'Rating', 'lead-a', 90, 0, 14);
      INSERT INTO rate_versions (id, project_id, pay_model, hourly_cents, effective_from, approved_by, created_by) VALUES ('atlas-v1', 'atlas', 'hourly', 2200, '2026-01-01Z', 'fin', 'eng');
      INSERT INTO contractors (id, display_name, country_code, email, payout_rail, payout_account_ref, payout_verified_at, tax_form_type, tax_form_received_at) VALUES
        ('C-1', 'Ava', 'US', 'ava@example.com', 'paypal', 'pp-1', now(), 'W-9', now());
      INSERT INTO staff_users (id, display_name, email, role) VALUES ('lead-a', 'Atlas Lead', 'la@example.com', 'lead'), ('fin', 'Finance', 'f@example.com', 'finance'), ('fin2', 'Finance 2', 'f2@example.com', 'finance');
    `);
  });
  after(() => db.close());

  /** One task of one hour in the week starting `monday`, approved before the cut-off, then the run approved. */
  async function approveWeek(monday: string, taskId: string) {
    const day = new Date(`${monday}T00:00:00Z`);
    const work = new Date(day.getTime() + 86_400_000);
    await db.query(`INSERT INTO tasks (id, project_id, contractor_id, submitted_at, work_date, claimed_seconds) VALUES ($1, 'atlas', 'C-1', $2, $3, 3600)`, [taskId, work, work.toISOString().slice(0, 10)]);
    await db.query(`INSERT INTO work_sessions (id, task_id, contractor_id, started_at, ended_at, tracked_seconds, device_id, device_signature, source) VALUES ($1, $2, 'C-1', $3, $4, 3600, 'hubstaff', 'x', 'hubstaff_import')`, [`S-${taskId}`, taskId, work, new Date(work.getTime() + 3600_000)]);
    await db.query(`INSERT INTO review_decisions (task_id, decision, reviewer_id, decided_at, source) VALUES ($1, 'approved', 'rev', $2, 'reviewer')`, [taskId, new Date(work.getTime() + 2 * 86_400_000)]);
    const out = await runWeeklyJob(db, new Date(day.getTime() + 9 * 86_400_000 + 3600_000));
    const calculationId = out.calculation?.calculationId as string;
    await confirmProject(db, lead, out.runId, 'atlas', { calculationId });
    const approved = await approveRun(db, fin, out.runId, { calculationId });
    return { runId: out.runId, calculationId, approved };
  }

  async function compare(runId: string, calculationId: string, cents: number) {
    const report = { matches: cents === 2200, diffs: cents === 2200 ? [] : [{ contractorId: 'C-1', engineCents: 2200, expectedCents: cents, diffCents: 2200 - cents }], problems: [] };
    return (await db.query<{ id: string }>(`INSERT INTO shadow_comparisons (run_id, calculation_id, uploaded_by, matches, report) VALUES ($1, $2, 'fin', $3, $4) RETURNING id::text`, [runId, calculationId, report.matches, JSON.stringify(report)])).rows[0]?.id as string;
  }

  test('shadow approval records the run but sends nothing and tells no contractor', async () => {
    assert.equal((await getSettings(db)).payoutMode, 'shadow');
    const w = await approveWeek('2026-11-23', 'T-1');
    assert.equal(w.approved.payoutMode, 'shadow');
    const p = (await db.query<{ status: string; release_at: Date | null }>(`SELECT status, release_at FROM payouts WHERE run_id = $1`, [w.runId])).rows;
    assert.deepEqual(p, [{ status: 'manual', release_at: null }]);
    assert.equal((await db.query(`SELECT 1 FROM notifications WHERE recipient_type = 'contractor'`)).rows.length, 0);
    assert.equal((await db.query<{ paid_in_run_id: string }>(`SELECT paid_in_run_id FROM tasks WHERE id = 'T-1'`)).rows[0]?.paid_in_run_id, w.runId, 'the work is settled so the next run does not pay it again');
    await compare(w.runId, w.calculationId, 2200);
  });

  test('the gate: 3 approved runs in a row, matched or with every difference explained', async () => {
    const w2 = await approveWeek('2026-11-30', 'T-2');
    const c2 = await compare(w2.runId, w2.calculationId, 2000);
    let s = await goLiveStatus(db);
    assert.deepEqual([s.streak, s.ready, s.runs[0]?.status], [0, false, 'differs']);
    await rejects(explainDifference(db, lead, { comparisonId: c2, contractorId: 'C-1', explanation: 'x' }), 'forbidden');
    await rejects(explainDifference(db, fin, { comparisonId: c2, contractorId: 'C-9', explanation: 'x' }), 'invalid');
    await explainDifference(db, fin, { comparisonId: c2, contractorId: 'C-1', explanation: 'Manual sheet used last week’s rate' });
    await rejects(explainDifference(db, fin, { comparisonId: c2, contractorId: 'C-1', explanation: 'again' }), 'conflict');
    s = await goLiveStatus(db);
    assert.deepEqual([s.streak, s.runs[0]?.status], [2, 'explained']);
    await rejects(requestGoLive(db, fin, {}), 'conflict', /there are 2/);

    const w3 = await approveWeek('2026-12-07', 'T-3');
    s = await goLiveStatus(db);
    assert.deepEqual([s.streak, s.runs[0]?.status], [0, 'not_compared'], 'the newest run must be compared too: the streak counts back from it');
    await compare(w3.runId, w3.calculationId, 2200);
    assert.equal((await goLiveStatus(db)).ready, true);
  });

  test('going live takes two people; only then are payouts queued for Thursday', async () => {
    await rejects(requestGoLive(db, admin, {}), 'forbidden');
    const { requestId } = await requestGoLive(db, fin, { note: 'Three clean weeks' });
    await rejects(requestGoLive(db, fin2, {}), 'conflict', /already asked/);
    await rejects(confirmGoLive(db, fin, requestId), 'forbidden', /other than/);
    await rejects(confirmGoLive(db, lead, requestId), 'forbidden');
    await cancelGoLive(db, admin, requestId);
    const again = await requestGoLive(db, fin, {});
    await confirmGoLive(db, fin2, again.requestId);
    const s = await goLiveStatus(db);
    assert.equal(s.mode, 'live');
    assert.deepEqual(s.wentLive && [s.wentLive.by, s.wentLive.confirmedBy], ['fin', 'fin2']);

    const w4 = await approveWeek('2026-12-14', 'T-4');
    assert.equal(w4.approved.payoutMode, 'live');
    const p = (await db.query<{ status: string; release_at: Date }>(`SELECT status, release_at FROM payouts WHERE run_id = $1`, [w4.runId])).rows[0];
    assert.equal(p?.status, 'queued');
    assert.ok(p && new Date(p.release_at) >= new Date('2026-12-24T16:00:00Z'), 'released Thursday 16:00 UTC after the cut-off, or at once if approved later');
    assert.match((await db.query<{ title: string }>(`SELECT title FROM notifications WHERE recipient_id = 'C-1'`)).rows[0]?.title ?? '', /is approved/);
  });

  test('finance can pause sending, change the schedule, and go back to shadow mode', async () => {
    await rejects(setPayoutsPaused(db, lead, { paused: true, note: 'x' }), 'forbidden');
    await rejects(setPayoutsPaused(db, fin, { paused: true, note: '' }), 'invalid');
    assert.equal((await setPayoutsPaused(db, fin, { paused: true, note: 'Checking a PayPal alert' })).payoutsPaused, true);
    await rejects(setPayoutSchedule(db, fin, { schedule: { paypal: { weekday: 7, time: '16:00' }, stripe: { weekday: 5, time: '9:00' } } }), 'invalid', /weekday.*HH:MM/s);
    const s = await setPayoutSchedule(db, fin, { schedule: { paypal: { weekday: 4, time: '16:00' }, stripe: { weekday: 5, time: '16:00' } } });
    assert.equal(s.payoutSchedule.stripe.weekday, 5);
    assert.equal((await returnToShadow(db, fin, { note: 'Pausing go-live' })).payoutMode, 'shadow');
    await rejects(returnToShadow(db, fin, { note: 'again' }), 'conflict');
  });
});
