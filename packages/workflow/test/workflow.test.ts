import { migrate, openPglite, type Db } from '@caspally/db';
import { deliverDigests, deliverPending, inbox, markRead, notifyReviewDecisions, preferences, setPreferences, type EmailMessage } from '@caspally/notify';
import { approveRun, calculate, confirmProject, ensureRun, PayRunError, type Actor } from '@caspally/payrun';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { contractorAppeals, decideAppeal, decideBonus, endBonus, estimateBonus, fileAppeal, listAppeals, listBonuses, portalPayment, portalPayments, portalSummary, portalTasks, requestBonus, withdrawBonus } from '../src/index.ts';

const fin: Actor = { id: 'fin', role: 'finance', projectIds: 'all' };
const admin: Actor = { id: 'admin', role: 'admin', projectIds: 'all' };
const leadA: Actor = { id: 'lead-a', role: 'lead', projectIds: ['atlas'] };
const leadD: Actor = { id: 'lead-d', role: 'lead', projectIds: ['delta'] };
const leadD2: Actor = { id: 'lead-d2', role: 'lead', projectIds: ['delta'] };
const reviewer: Actor = { id: 'rev', role: 'reviewer', projectIds: ['atlas'] };

async function rejects(p: Promise<unknown>, kind: PayRunError['kind'], pattern?: RegExp) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof PayRunError, `expected PayRunError, got ${String(e)}`);
    assert.equal(e.kind, kind, e.message);
    if (pattern) assert.match(e.message, pattern);
    return true;
  });
}
const at = (s: string) => new Date(s);

describe('bonuses, appeals, portal and notifications', () => {
  let db: Db;
  const sent: EmailMessage[] = [];
  const mailer = { send: async (m: EmailMessage) => void sent.push(m) };
  let bonusId = '';

  before(async () => {
    db = await openPglite();
    await migrate(db);
    // These tests cover what contractors see once Caspally pays them.
    await db.query(`UPDATE platform_settings SET value = '"live"' WHERE key = 'payout_mode'`);
    await db.exec(`
      INSERT INTO projects (id, name, work_description, lead_user_id, auto_approve_score, spot_check_percent, escalate_after_days) VALUES
        ('atlas', 'Atlas', 'Rating', 'lead-a', 90, 0, 14), ('delta', 'Delta', 'Writing', 'lead-d', 90, 0, 14);
      INSERT INTO rate_versions (id, project_id, pay_model, hourly_cents, effective_from, approved_by, created_by) VALUES ('atlas-v1', 'atlas', 'hourly', 2200, '2026-01-01Z', 'fin', 'eng');
      INSERT INTO rate_versions (id, project_id, pay_model, hourly_cents, guaranteed_cents, effective_from, approved_by, created_by) VALUES ('delta-v1', 'delta', 'hybrid', 4000, 10000, '2026-01-01Z', 'fin', 'eng');
      INSERT INTO contractors (id, display_name, country_code, status, email, payout_rail, payout_account_ref, payout_verified_at, tax_form_type, tax_form_received_at) VALUES
        ('C-1', 'Ava', 'US', 'active', 'ava@example.com', 'paypal', 'pp-1', now(), 'W-9', now()),
        ('C-2', 'Mateo', 'MX', 'active', 'mateo@example.com', 'stripe', 'acct-2', now(), 'W-8BEN', now());
      INSERT INTO project_members (project_id, contractor_id) VALUES ('atlas', 'C-1'), ('delta', 'C-2');
      INSERT INTO staff_users (id, display_name, email, role) VALUES
        ('lead-a', 'Atlas Lead', 'la@example.com', 'lead'), ('lead-d', 'Delta Lead', 'ld@example.com', 'lead'), ('lead-d2', 'Delta Lead Two', 'ld2@example.com', 'lead'),
        ('fin', 'Finance', 'f@example.com', 'finance'), ('rev', 'Reviewer', 'r@example.com', 'reviewer'), ('admin', 'Admin', 'a@example.com', 'admin');
      INSERT INTO staff_project_access VALUES ('lead-a', 'atlas'), ('lead-d', 'delta'), ('lead-d2', 'delta'), ('rev', 'atlas');
      INSERT INTO tasks (id, project_id, contractor_id, submitted_at, work_date) VALUES
        ('T-1', 'atlas', 'C-1', '2026-12-08T20:00Z', '2026-12-08'),
        ('T-2', 'atlas', 'C-1', '2026-12-09T20:00Z', '2026-12-09'),
        ('T-3', 'delta', 'C-2', '2026-12-09T20:00Z', '2026-12-09'),
        ('T-4', 'atlas', 'C-1', '2026-12-10T20:00Z', '2026-12-10');
      INSERT INTO work_sessions (id, task_id, contractor_id, started_at, ended_at, tracked_seconds, device_id, device_signature, source) VALUES
        ('S-1', 'T-1', 'C-1', '2026-12-08T09:00Z', '2026-12-08T11:00Z', 7200, 'hubstaff', 'x', 'hubstaff_import'),
        ('S-2', 'T-2', 'C-1', '2026-12-09T09:00Z', '2026-12-09T10:00Z', 3600, 'hubstaff', 'x', 'hubstaff_import'),
        ('S-3', 'T-3', 'C-2', '2026-12-09T09:00Z', '2026-12-09T10:00Z', 3600, 'hubstaff', 'x', 'hubstaff_import'),
        ('S-4', 'T-4', 'C-1', '2026-12-10T09:00Z', '2026-12-10T10:00Z', 3600, 'hubstaff', 'x', 'hubstaff_import');
    `);
    // Starting the notifier before any decision means history never notifies.
    assert.equal(await notifyReviewDecisions(db), 0);
    await db.exec(`
      INSERT INTO review_decisions (task_id, decision, reviewer_id, source, decided_at) VALUES ('T-1', 'approved', 'rev', 'reviewer', '2026-12-09T12:00Z');
      INSERT INTO review_decisions (task_id, decision, reviewer_id, reason_code, note, source, decided_at) VALUES
        ('T-2', 'rejected', 'rev', 'quality', 'Labels were inconsistent', 'reviewer', '2026-12-10T12:00Z'),
        ('T-3', 'rejected', 'lead-d', 'incomplete', NULL, 'reviewer', '2026-12-10T12:00Z');
    `);
  });
  after(async () => db.close());

  test('review decisions notify the contractor once, with the reason and how to appeal', async () => {
    assert.equal(await notifyReviewDecisions(db), 3);
    assert.equal(await notifyReviewDecisions(db), 0, 'each decision notifies once');
    const box = await inbox(db, { type: 'contractor', id: 'C-1' });
    assert.equal(box.unread, 2);
    const rejected = box.items.find((i) => i.title.includes('T-2'));
    assert.match(rejected?.title ?? '', /rejected: Quality below the bar/);
    assert.match(rejected?.body ?? '', /Labels were inconsistent[\s\S]*appeal/);
    assert.equal(await markRead(db, { type: 'contractor', id: 'C-2' }, [rejected?.id as string]), 0, 'cannot mark someone else’s notification');
    assert.equal(await markRead(db, { type: 'contractor', id: 'C-1' }, 'all'), 2);
  });

  test('a lead requests a bonus with an estimate; finance is notified', async () => {
    const input = { projectId: 'atlas', template: 'hourly_uplift' as const, params: { centsPerHour: 400 }, startsAt: '2026-12-07T00:00:00Z', endsAt: '2026-12-14T00:00:00Z', reason: 'Holiday push' };
    await rejects(requestBonus(db, fin, input), 'forbidden', /leads request/);
    await rejects(requestBonus(db, leadD, input), 'forbidden', /own projects/);
    await rejects(requestBonus(db, leadA, { ...input, params: { centsPerHour: 0 } }), 'invalid', /at least 1 cent/);
    await rejects(requestBonus(db, leadA, { ...input, reason: ' ' }), 'invalid', /reason/);

    const est = await estimateBonus(db, input, at('2026-12-14T09:00:00Z'));
    assert.equal(est.weeksWithWork, 1, 'weeks before the project had work are not averaged in');
    assert.equal(est.basisWeeks[0]?.start, '2026-12-07T00:00:00.000Z');
    assert.equal(est.weeklyCents, 800, '2 approved hours × $4');
    assert.equal(est.expectedCents, 800);

    const b = await requestBonus(db, leadA, input, at('2026-12-14T09:00:00Z'));
    bonusId = b.id;
    assert.equal(b.status, 'requested');
    assert.equal(b.summary, '+$4.00 per approved hour');
    assert.deepEqual(b.can, { withdraw: true, decide: false, end: false });
    const finBox = await inbox(db, { type: 'staff', id: 'fin' });
    assert.match(finBox.items[0]?.title ?? '', /Bonus request for Atlas: about \$8\.00/);

    await rejects(listBonuses(db, reviewer), 'forbidden');
    assert.equal((await listBonuses(db, leadD)).length, 0, 'leads only see their projects');
    assert.equal((await listBonuses(db, fin))[0]?.can.decide, true);
  });

  test('finance decides; a decline needs a note; the lead hears back', async () => {
    await rejects(decideBonus(db, leadA, bonusId, { decision: 'approve' }), 'forbidden');
    const declineMe = await requestBonus(db, leadA, { projectId: 'atlas', template: 'task_count', params: { threshold: 5, cents: 2500 }, startsAt: '2026-12-14T00:00:00Z', endsAt: '2026-12-21T00:00:00Z', reason: 'Speed' }, at('2026-12-14T09:00:00Z'));
    await rejects(decideBonus(db, fin, declineMe.id, { decision: 'decline' }), 'invalid', /why/);
    assert.equal((await decideBonus(db, fin, declineMe.id, { decision: 'decline', note: 'Budget is used up' })).status, 'declined');
    await rejects(withdrawBonus(db, leadA, declineMe.id), 'conflict');

    const approved = await decideBonus(db, fin, bonusId, { decision: 'approve', note: 'OK for the holidays' }, at('2026-12-14T10:00:00Z'));
    assert.equal(approved.status, 'approved');
    assert.equal(approved.decidedBy, 'fin');
    const leadBox = await inbox(db, { type: 'staff', id: 'lead-a' });
    assert.ok(leadBox.items.some((i) => /was approved/.test(i.title)));
    assert.ok(leadBox.items.some((i) => /was declined/.test(i.title) && /Budget is used up/.test(i.body)));
  });

  test('contractors appeal rejections once, within the window', async () => {
    await rejects(fileAppeal(db, 'C-1', 'T-1', 'This was approved anyway'), 'conflict', /Only a rejected task/);
    await rejects(fileAppeal(db, 'C-2', 'T-2', 'Not my task but trying'), 'not_found');
    await rejects(fileAppeal(db, 'C-1', 'T-2', 'short'), 'invalid');
    await rejects(fileAppeal(db, 'C-1', 'T-2', 'Labels followed the v3 guideline', at('2026-12-25T12:00:01Z')), 'conflict', /window/);
    await fileAppeal(db, 'C-1', 'T-2', 'Labels followed the v3 guideline exactly', at('2026-12-11T09:00:00Z'));
    await rejects(fileAppeal(db, 'C-1', 'T-2', 'Trying a second time'), 'conflict', /once/);
    const leadBox = await inbox(db, { type: 'staff', id: 'lead-a' });
    assert.ok(leadBox.items.some((i) => /Appeal on Atlas task T-2/.test(i.title)));
  });

  test('a task under appeal waits; the approved bonus is paid; the portal shows expected pay', async () => {
    const { runId } = await ensureRun(db, at('2026-12-07T00:00:00Z'), 'test');
    const calc = await calculate(db, runId, { by: 'test', now: at('2026-12-16T01:00:00Z') });
    assert.equal(calc.kind, 'official');
    assert.equal(calc.totalCents, 4400 + 800 + 10000, 'T-1 work + $4/hr bonus + T-3 guaranteed; T-2 waits for its appeal');

    const s = await portalSummary(db, 'C-1', at('2026-12-16T02:00:00Z'));
    assert.equal(s.next?.runId, '2026-W50');
    assert.equal(s.next?.state, 'pending_signoff');
    assert.equal(s.next?.payday, '2026-12-17');
    assert.equal(s.next?.totalCents, 5200);
    assert.equal(s.next?.bonusCents, 800);
    assert.equal(s.next?.lines.find((l) => l.type === 'bonus')?.detail, '+$4.00/hr on 2.00 approved hours');
    assert.deepEqual(s.waiting, { tasks: 1, oldestDays: 5, underAppeal: 1 });
    assert.deepEqual(s.actions, []);

    const tasks = await portalTasks(db, 'C-1', {}, at('2026-12-16T02:00:00Z'));
    assert.equal(tasks.total, 3);
    const t2 = tasks.rows.find((t) => t.id === 'T-2');
    assert.equal(t2?.appeal?.status, 'open');
    assert.equal(t2?.appealUntil, null, 'already appealed');
    assert.equal(t2?.reasonLabel, 'Quality below the bar');
    assert.equal((await portalTasks(db, 'C-1', { filter: 'waiting' })).rows[0]?.id, 'T-4');
    assert.equal((await portalTasks(db, 'C-2', {}, at('2026-12-16T02:00:00Z'))).rows[0]?.appealUntil, '2026-12-24T12:00:00.000Z');

    await confirmProject(db, leadA, runId, 'atlas', { calculationId: calc.calculationId });
    await confirmProject(db, leadD, runId, 'delta', { calculationId: calc.calculationId });
    const out = await approveRun(db, fin, runId, { calculationId: calc.calculationId });
    assert.equal(out.paidCents, 15200);
    const c2box = await inbox(db, { type: 'contractor', id: 'C-2' });
    assert.match(c2box.items[0]?.title ?? '', /Your payment of \$100\.00 is approved/);
    assert.match(c2box.items[0]?.body ?? '', /Stripe/);

    const history = await portalPayments(db, 'C-1');
    assert.equal(history[0]?.totalCents, 5200);
    assert.equal(history[0]?.payoutStatus, 'queued');
    assert.equal((await portalPayment(db, 'C-1', runId)).lines.length, 2);
    await rejects(portalPayment(db, 'C-2', '2026-W49'), 'not_found');
  });

  test('appeals are decided by a lead who did not make the original decision', async () => {
    const [open] = await listAppeals(db, leadA);
    assert.equal(open?.taskId, 'T-2');
    assert.equal(open?.overturnValueCents, 2200);
    assert.deepEqual(open?.can, { decide: true });
    await rejects(listAppeals(db, reviewer), 'forbidden');
    await rejects(decideAppeal(db, leadD, open?.id as string, { outcome: 'overturned', note: 'x' }), 'not_found');
    await rejects(decideAppeal(db, fin, open?.id as string, { outcome: 'overturned', note: 'x' }), 'forbidden');
    await rejects(decideAppeal(db, leadA, open?.id as string, { outcome: 'overturned', note: ' ' }), 'invalid');

    // Unpaid task: the overturn is a new approval, paid in the next run.
    const decided = await decideAppeal(db, leadA, open?.id as string, { outcome: 'overturned', note: 'Guideline v3 allows this' }, at('2026-12-17T09:00:00Z'));
    assert.equal(decided.status, 'overturned');
    assert.equal(decided.adjustment, null);
    assert.equal(await notifyReviewDecisions(db), 1, 'the new approval notifies like any decision');
    const box = await inbox(db, { type: 'contractor', id: 'C-1' });
    assert.ok(box.items.some((i) => /appeal on task T-2 was accepted/.test(i.title) && /Guideline v3/.test(i.body)));

    // Settled task (T-3 was paid as rejected in W50): the overturn becomes an adjustment.
    const filed = await fileAppeal(db, 'C-2', 'T-3', 'The work was complete; see the second file', at('2026-12-17T10:00:00Z'));
    await rejects(decideAppeal(db, leadD, filed.id, { outcome: 'overturned', note: 'x' }), 'forbidden', /original decision/);
    const [d2view] = await listAppeals(db, leadD2);
    assert.equal(d2view?.overturnValueCents, 4000, 'approved pays $100 + 1h × $40; rejected already paid $100');
    const viaAdj = await decideAppeal(db, leadD2, filed.id, { outcome: 'overturned', note: 'Second file was there' }, at('2026-12-17T11:00:00Z'));
    assert.equal(viaAdj.adjustment?.amountCents, 4000);
    assert.equal(viaAdj.adjustment?.paidInRunId, null);

    const mine = await contractorAppeals(db, 'C-2');
    assert.equal(mine[0]?.decidedBy, null, 'contractors do not see who decided');
    assert.equal(mine[0]?.rejection.reviewerId, '');
    assert.equal(mine[0]?.rejection.reviewerName, '');
  });

  test('finance decides an appeal when the project’s only lead made the rejection', async () => {
    await db.exec(`
      INSERT INTO tasks (id, project_id, contractor_id, submitted_at, work_date) VALUES ('T-9', 'atlas', 'C-1', '2026-12-16T20:00Z', '2026-12-16');
      INSERT INTO review_decisions (task_id, decision, reviewer_id, reason_code, source, decided_at) VALUES ('T-9', 'rejected', 'lead-a', 'quality', 'reviewer', '2026-12-17T08:00Z');
    `);
    const { id } = await fileAppeal(db, 'C-1', 'T-9', 'The lead rejected this but it matches the guide', at('2026-12-17T09:00:00Z'));
    const finBox = await inbox(db, { type: 'staff', id: 'fin' });
    assert.ok(finBox.items.some((i) => /Appeal on Atlas task T-9/.test(i.title)), 'finance is told, since no other lead can decide');
    const view = (await listAppeals(db, fin)).find((a) => a.id === id);
    assert.deepEqual(view?.can, { decide: true });
    assert.equal((await listAppeals(db, leadA)).find((a) => a.id === id)?.can.decide, false);
    await rejects(decideAppeal(db, leadA, id, { outcome: 'upheld', note: 'mine' }), 'forbidden', /original decision/);
    await rejects(decideAppeal(db, admin, id, { outcome: 'upheld', note: 'x' }), 'forbidden');
    const done = await decideAppeal(db, fin, id, { outcome: 'upheld', note: 'Checked against the guide; the rejection stands' }, at('2026-12-17T10:00:00Z'));
    assert.equal(done.status, 'upheld');
  });

  test('the next run pays the overturned task, its bonus, and the adjustment', async () => {
    const { runId } = await ensureRun(db, at('2026-12-14T00:00:00Z'), 'test');
    const calc = await calculate(db, runId, { by: 'test', now: at('2026-12-23T01:00:00Z') });
    assert.equal(calc.totalCents, 2200 + 400 + 4000, 'T-2 work + bonus on its approved hour (worked inside the bonus dates) + adjustment');
    await confirmProject(db, leadA, runId, 'atlas', { calculationId: calc.calculationId });
    await confirmProject(db, leadD, runId, 'delta', { calculationId: calc.calculationId });
    await approveRun(db, fin, runId, { calculationId: calc.calculationId });
    const adj = (await db.query<{ paid_in_run_id: string }>(`SELECT paid_in_run_id FROM adjustments`)).rows[0];
    assert.equal(adj?.paid_in_run_id, runId);
    const line = (await db.query<{ adjustment_reason: string; adjustment_approved_by: string }>(`SELECT adjustment_reason, adjustment_approved_by FROM pay_lines WHERE line_type = 'adjustment'`)).rows[0];
    assert.deepEqual(line, { adjustment_reason: 'Appeal overturned for task T-3', adjustment_approved_by: 'lead-d2' });
    await assert.rejects(db.query(`UPDATE adjustments SET amount_cents = 1`), /cannot be edited/);
  });

  test('a hybrid task under appeal pays its guaranteed amount now; an overturn after the calculation blocks approval until recalculated', async () => {
    await db.exec(`
      INSERT INTO tasks (id, project_id, contractor_id, submitted_at, work_date) VALUES ('T-20', 'delta', 'C-2', '2026-12-22T20:00Z', '2026-12-22');
      INSERT INTO work_sessions (id, task_id, contractor_id, started_at, ended_at, tracked_seconds, device_id, device_signature, source) VALUES
        ('S-20', 'T-20', 'C-2', '2026-12-22T09:00Z', '2026-12-22T11:00Z', 7200, 'hubstaff', 'x', 'hubstaff_import');
      INSERT INTO review_decisions (task_id, decision, reviewer_id, reason_code, source, decided_at) VALUES ('T-20', 'rejected', 'lead-d', 'incomplete', 'reviewer', '2026-12-23T08:00Z');
    `);
    const { id } = await fileAppeal(db, 'C-2', 'T-20', 'Both files were uploaded on time, please check', at('2026-12-24T09:00:00Z'));
    const { runId } = await ensureRun(db, at('2026-12-21T00:00:00Z'), 'test');
    const calc = await calculate(db, runId, { by: 'test', now: at('2026-12-30T01:00:00Z') });
    assert.equal(calc.totalCents, 10000, 'guaranteed amount paid on time while the appeal is open');
    await confirmProject(db, leadD, runId, 'delta', { calculationId: calc.calculationId });

    await decideAppeal(db, leadD2, id, { outcome: 'overturned', note: 'Files were there' }, at('2026-12-30T09:00:00Z'));
    await rejects(approveRun(db, fin, runId, { calculationId: calc.calculationId }), 'conflict', /overturned after this calculation/);

    // Recalculating moves the now-approved task to the next run, where it is paid in full.
    const again = await calculate(db, runId, { by: 'test', now: at('2026-12-30T10:00:00Z') });
    assert.equal(again.totalCents, 0);
    const { runId: next } = await ensureRun(db, at('2026-12-28T00:00:00Z'), 'test');
    const nextCalc = await calculate(db, next, { by: 'test', now: at('2027-01-06T01:00:00Z') });
    assert.equal(nextCalc.totalCents, 10000 + 8000, 'guaranteed + 2h × $40 once approved');
  });

  test('ending a bonus early keeps unpaid work inside its dates', async () => {
    const b = await requestBonus(db, leadA, { projectId: 'atlas', template: 'hourly_uplift', params: { centsPerHour: 100 }, startsAt: '2026-12-14T00:00:00Z', endsAt: '2026-12-28T00:00:00Z', reason: 'Two weeks' }, at('2026-12-14T09:00:00Z'));
    await rejects(endBonus(db, leadA, b.id, { note: 'stop' }), 'conflict', /approved/);
    await decideBonus(db, fin, b.id, { decision: 'approve' });
    await rejects(endBonus(db, leadD, b.id, { note: 'stop' }), 'forbidden');
    await rejects(endBonus(db, admin, b.id, { note: 'stop' }), 'forbidden');
    const ended = await endBonus(db, leadA, b.id, { note: 'Backlog cleared' }, at('2026-12-20T12:00:00Z'));
    assert.equal(ended.endsAt, '2026-12-20T12:00:00.000Z');
    assert.equal(ended.originalEndsAt, '2026-12-28T00:00:00.000Z');
    assert.equal(ended.status, 'approved', 'still approved, so unpaid work before the new end is paid');
  });

  test('email: immediate items now, review outcomes in a daily digest, settings respected', async () => {
    const prefs = await preferences(db, { type: 'contractor', id: 'C-1' });
    assert.equal(prefs.find((p) => p.kind === 'task_reviewed')?.email, 'digest');
    assert.ok(prefs.every((p) => !p.kind.startsWith('bonus')), 'contractors only see their own kinds');
    await assert.rejects(setPreferences(db, { type: 'contractor', id: 'C-1' }, [{ kind: 'bonus_requested', email: 'off' }]));
    await setPreferences(db, { type: 'contractor', id: 'C-2' }, [{ kind: 'payment_approved', email: 'off' }]);

    const now = await deliverPending(db, mailer);
    assert.ok(now.sent > 0);
    assert.equal(now.failed, 0);
    assert.ok(sent.some((m) => m.to === 'ava@example.com' && /payment of \$52\.00 is approved/.test(m.subject)));
    assert.ok(!sent.some((m) => m.to === 'ava@example.com' && /Task T-1 was approved/.test(m.subject)), 'review outcomes wait for the digest');

    const digests = await deliverDigests(db, mailer);
    const ava = sent.filter((m) => m.to === 'ava@example.com' && /update/.test(m.subject));
    assert.equal(ava.length, 1);
    assert.match(ava[0]?.text ?? '', /Task T-1 was approved/);
    assert.ok(digests.sent >= 2);
    assert.deepEqual(await deliverPending(db, mailer), { sent: 0, failed: 0, noAddress: 0 }, 'nothing is sent twice');

    // A provider failure is retried with back-off, then stops after 5 attempts.
    const failing = { send: async () => { throw new Error('provider down'); } };
    await db.query(`INSERT INTO notifications (recipient_type, recipient_id, kind, title, body) VALUES ('contractor', 'C-1', 'payment_sent', 'Sent', 'Sent')`);
    let t = Date.parse('2027-01-01T00:00:00Z');
    assert.equal((await deliverPending(db, failing, { now: new Date(t) })).failed, 1);
    assert.equal((await deliverPending(db, failing, { now: new Date(t + 30_000) })).failed, 0, 'waits a minute before the first retry');
    for (const minutes of [1, 5, 30, 120]) {
      t += minutes * 60_000;
      assert.equal((await deliverPending(db, failing, { now: new Date(t) })).failed, 1);
    }
    assert.equal((await deliverPending(db, failing, { now: new Date(t + 86_400_000) })).failed, 0, 'gives up after 5 attempts');
    const row = (await db.query<{ email_attempts: number; email_error: string }>(`SELECT email_attempts, email_error FROM notifications WHERE kind = 'payment_sent'`)).rows[0];
    assert.deepEqual(row, { email_attempts: 5, email_error: 'provider down' });
    // A retry that succeeds is sent once.
    await db.query(`INSERT INTO notifications (recipient_type, recipient_id, kind, title, body) VALUES ('contractor', 'C-1', 'payment_sent', 'Again', 'Again')`);
    await deliverPending(db, failing, { now: new Date(t) });
    sent.length = 0;
    assert.equal((await deliverPending(db, mailer, { now: new Date(t + 120_000) })).sent, 1);
    assert.equal((await deliverPending(db, mailer, { now: new Date(t + 999_000) })).sent, 0);
  });
});

describe('bonus estimate', () => {
  test('averages the last 4 closed weeks that had work, shows the range, and applies the cap', async () => {
    const db = await openPglite();
    await migrate(db);
    await db.exec(`
      INSERT INTO projects (id, name, work_description, lead_user_id, auto_approve_score, spot_check_percent, escalate_after_days) VALUES ('atlas', 'Atlas', 'Rating', 'lead-a', 90, 0, 14);
      INSERT INTO rate_versions (id, project_id, pay_model, hourly_cents, effective_from, approved_by, created_by) VALUES ('atlas-v1', 'atlas', 'hourly', 2200, '2026-01-01Z', 'fin', 'eng');
      INSERT INTO contractors (id, display_name, country_code) VALUES ('C-1', 'Ava', 'US');
      INSERT INTO tasks (id, project_id, contractor_id, submitted_at, work_date) VALUES
        ('T-a', 'atlas', 'C-1', '2026-12-08T20:00Z', '2026-12-08'), ('T-b', 'atlas', 'C-1', '2026-12-01T20:00Z', '2026-12-01'), ('T-old', 'atlas', 'C-1', '2026-11-02T20:00Z', '2026-11-02');
      INSERT INTO work_sessions (id, task_id, contractor_id, started_at, ended_at, tracked_seconds, device_id, device_signature) VALUES
        ('S-a', 'T-a', 'C-1', '2026-12-08T09:00Z', '2026-12-08T11:00Z', 7200, 'h', 'x'),
        ('S-b', 'T-b', 'C-1', '2026-12-01T09:00Z', '2026-12-01T10:00Z', 3600, 'h', 'x'),
        ('S-old', 'T-old', 'C-1', '2026-11-02T09:00Z', '2026-11-02T19:00Z', 36000, 'h', 'x');
      INSERT INTO review_decisions (task_id, decision, reviewer_id, decided_at) VALUES
        ('T-a', 'approved', 'rev', '2026-12-09T12:00Z'), ('T-b', 'approved', 'rev', '2026-12-02T12:00Z'), ('T-old', 'approved', 'rev', '2026-11-03T12:00Z');
    `);
    const input = { projectId: 'atlas', template: 'hourly_uplift' as const, params: { centsPerHour: 400 }, startsAt: '2026-12-14T00:00:00Z', endsAt: '2026-12-28T00:00:00Z', capCents: 1000, reason: 'Push' };
    const est = await estimateBonus(db, input, at('2026-12-14T09:00:00Z'));
    assert.equal(est.weeksWithWork, 2, 'Nov 2 is outside the 4 weeks; weeks with no work are not averaged in');
    assert.deepEqual([est.weeklyCents, est.lowestWeekCents, est.highestWeekCents], [600, 400, 800]);
    assert.equal(est.totalCents, 1200, '2 weeks × $6');
    assert.equal(est.expectedCents, 1000, 'limited by the cap');
    assert.match(est.note, /Average of 2 weeks.*limited by the cap/);
    await db.close();
  });
});
