import { migrate, openPglite, type Db } from '@caspally/db';
import { calculate, ensureRun } from '@caspally/payrun';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { devContractorAuth, devHeaderAuth } from '../src/auth.ts';
import { buildServer } from '../src/server.ts';

let db: Db;
let app: ReturnType<typeof buildServer>;
const staff = (user: string) => ({ 'x-caspally-user': user });
const contractor = (id: string) => ({ 'x-caspally-contractor': id });

before(async () => {
  db = await openPglite();
  await migrate(db);
  await db.exec(`
    INSERT INTO projects (id, name, work_description, lead_user_id, auto_approve_score, spot_check_percent, escalate_after_days) VALUES ('atlas', 'Atlas', 'Rating', 'lead', 90, 0, 14);
    INSERT INTO rate_versions (id, project_id, pay_model, hourly_cents, effective_from, approved_by, created_by) VALUES ('atlas-v1', 'atlas', 'hourly', 2200, '2026-01-01Z', 'fin', 'eng');
    INSERT INTO contractors (id, display_name, country_code, payout_rail, payout_account_ref, payout_verified_at, tax_form_type, tax_form_received_at)
      VALUES ('C-1', 'Ava', 'US', 'paypal', 'pp-1', now(), 'W-9', now());
    INSERT INTO contractors (id, display_name, country_code) VALUES ('C-2', 'Mateo', 'MX');
    INSERT INTO staff_users (id, display_name, email, role) VALUES
      ('rev', 'Reviewer', 'r@example.com', 'reviewer'), ('lead', 'Lead', 'l@example.com', 'lead'), ('fin', 'Finance', 'f@example.com', 'finance');
    INSERT INTO staff_project_access VALUES ('rev', 'atlas'), ('lead', 'atlas');
    INSERT INTO tasks (id, project_id, contractor_id, submitted_at, work_date) VALUES
      ('T-1', 'atlas', 'C-1', '2026-12-08T20:00Z', '2026-12-08'), ('T-2', 'atlas', 'C-1', '2026-12-09T20:00Z', '2026-12-09');
    INSERT INTO work_sessions (id, task_id, contractor_id, started_at, ended_at, tracked_seconds, device_id, device_signature) VALUES
      ('S-1', 'T-1', 'C-1', '2026-12-08T09:00Z', '2026-12-08T10:00Z', 3600, 'h', 'x'), ('S-2', 'T-2', 'C-1', '2026-12-09T09:00Z', '2026-12-09T10:00Z', 3600, 'h', 'x');
    INSERT INTO review_decisions (task_id, decision, reviewer_id, decided_at) VALUES ('T-1', 'approved', 'rev', '2026-12-09T12:00Z');
    INSERT INTO review_decisions (task_id, decision, reviewer_id, reason_code, decided_at) VALUES ('T-2', 'rejected', 'rev', 'quality', now() - interval '1 day');
  `);
  await ensureRun(db, new Date('2026-12-07T00:00:00Z'), 'test');
  await calculate(db, '2026-W50', { by: 'test', now: new Date('2026-12-16T00:00:00Z') });
  app = buildServer({ db, auth: devHeaderAuth(db), contractorAuth: devContractorAuth(db) });
});
after(async () => {
  await app.close();
  await db.close();
});

describe('contractor portal API', () => {
  test('portal routes need a contractor sign-in; a staff sign-in is not enough', async () => {
    assert.equal((await app.inject({ url: '/api/portal/summary' })).statusCode, 401);
    assert.equal((await app.inject({ url: '/api/portal/summary', headers: staff('fin') })).statusCode, 401);
    assert.equal((await app.inject({ url: '/api/portal/summary', headers: contractor('C-404') })).statusCode, 401);
    assert.equal((await app.inject({ url: '/api/bonuses', headers: contractor('C-1') })).statusCode, 401, 'contractors cannot reach staff routes');
  });

  test('a contractor sees their expected payment and only their own data', async () => {
    const s = (await app.inject({ url: '/api/portal/summary', headers: contractor('C-1') })).json();
    assert.equal(s.next.runId, '2026-W50');
    assert.equal(s.next.totalCents, 2200);
    const other = (await app.inject({ url: '/api/portal/summary', headers: contractor('C-2') })).json();
    assert.equal(other.next, null);
    assert.equal(other.actions.length, 2, 'payout account and tax form');
    const tasks = (await app.inject({ url: '/api/portal/tasks?filter=rejected', headers: contractor('C-1') })).json();
    assert.equal(tasks.rows[0].id, 'T-2');
    assert.ok(tasks.rows[0].appealUntil);
    assert.equal((await app.inject({ url: '/api/portal/tasks?filter=nope', headers: contractor('C-1') })).statusCode, 400);
  });

  test('appeals: filed by the contractor, decided by the lead, never by someone else’s contractor id', async () => {
    const bad = await app.inject({ method: 'POST', url: '/api/portal/tasks/T-2/appeal', headers: contractor('C-2'), payload: { message: 'This is not my task at all' } });
    assert.equal(bad.statusCode, 404);
    const extra = await app.inject({ method: 'POST', url: '/api/portal/tasks/T-2/appeal', headers: contractor('C-1'), payload: { message: 'Followed the guideline', contractorId: 'C-2' } });
    assert.equal(extra.statusCode, 400, 'unknown fields are refused');
    const filed = await app.inject({ method: 'POST', url: '/api/portal/tasks/T-2/appeal', headers: contractor('C-1'), payload: { message: 'Followed the v3 guideline exactly' } });
    assert.equal(filed.statusCode, 201);
    assert.equal((await app.inject({ method: 'POST', url: '/api/portal/tasks/T-2/appeal', headers: contractor('C-1'), payload: { message: 'Followed the v3 guideline exactly' } })).statusCode, 409);

    assert.equal((await app.inject({ url: '/api/appeals', headers: staff('rev') })).statusCode, 403);
    const list = (await app.inject({ url: '/api/appeals', headers: staff('lead') })).json();
    assert.equal(list.length, 1);
    const decided = await app.inject({ method: 'POST', url: `/api/appeals/${list[0].id}/decide`, headers: staff('lead'), payload: { outcome: 'upheld', note: 'Labels are still wrong' } });
    assert.equal(decided.statusCode, 200);
    const mine = (await app.inject({ url: '/api/portal/appeals', headers: contractor('C-1') })).json();
    assert.equal(mine[0].status, 'upheld');
    assert.equal(mine[0].decidedBy, null);
    const box = (await app.inject({ url: '/api/portal/notifications', headers: contractor('C-1') })).json();
    assert.match(box.items[0].title, /not accepted/);
    const marked = (await app.inject({ method: 'POST', url: '/api/portal/notifications/read', headers: contractor('C-1'), payload: { ids: 'all' } })).json();
    assert.equal(marked.marked, 1);
  });

  test('notification settings are per person and validated', async () => {
    const put = await app.inject({ method: 'PUT', url: '/api/portal/notifications/preferences', headers: contractor('C-1'), payload: { changes: [{ kind: 'task_reviewed', email: 'off' }] } });
    assert.equal(put.statusCode, 200);
    assert.equal(put.json().find((p: { kind: string }) => p.kind === 'task_reviewed').email, 'off');
    const wrong = await app.inject({ method: 'PUT', url: '/api/portal/notifications/preferences', headers: contractor('C-1'), payload: { changes: [{ kind: 'bonus_requested', email: 'off' }] } });
    assert.equal(wrong.statusCode, 400);
  });
});

describe('bonus API', () => {
  const body = { projectId: 'atlas', template: 'task_count', params: { threshold: 1, cents: 500 }, startsAt: '2026-12-07T00:00:00Z', endsAt: '2026-12-14T00:00:00Z', reason: 'First task bonus' };
  test('leads request, finance approves, reviewers are kept out', async () => {
    assert.equal((await app.inject({ method: 'POST', url: '/api/bonuses', headers: staff('rev'), payload: body })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/bonuses', headers: staff('fin'), payload: body })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/bonuses', headers: staff('lead'), payload: { ...body, template: 'mystery' } })).statusCode, 400);
    const est = await app.inject({ method: 'POST', url: '/api/bonuses/estimate', headers: staff('lead'), payload: body });
    assert.equal(est.statusCode, 200);
    const created = await app.inject({ method: 'POST', url: '/api/bonuses', headers: staff('lead'), payload: body });
    assert.equal(created.statusCode, 201);
    const id = created.json().id;
    assert.equal((await app.inject({ method: 'POST', url: `/api/bonuses/${id}/decide`, headers: staff('lead'), payload: { decision: 'approve' } })).statusCode, 403);
    const ok = await app.inject({ method: 'POST', url: `/api/bonuses/${id}/decide`, headers: staff('fin'), payload: { decision: 'approve' } });
    assert.equal(ok.json().status, 'approved');
    const box = (await app.inject({ url: '/api/notifications', headers: staff('lead') })).json();
    assert.ok(box.items.some((i: { title: string }) => /approved/.test(i.title)));

    // The run was calculated before the approval, so the console says to recalculate.
    const run = (await app.inject({ url: '/api/runs/2026-W50', headers: staff('fin') })).json();
    assert.ok(run.notices.some((n: { code: string }) => n.code === 'bonus_changed'));
  });
});
