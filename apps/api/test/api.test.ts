import { migrate, openPglite, type Db } from '@caspally/db';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { devHeaderAuth } from '../src/auth.ts';
import { autoQaOutcome, isSpotCheck } from '../src/autoqa.ts';
import { buildServer } from '../src/server.ts';

let db: Db;
let app: ReturnType<typeof buildServer>;
const TOKEN = 'test-service-token';
const as = (user: string) => ({ 'x-caspally-user': user });
const service = { authorization: `Bearer ${TOKEN}` };

before(async () => {
  db = await openPglite();
  await migrate(db);
  await db.exec(`
    INSERT INTO projects (id, name, work_description, lead_user_id, auto_approve_score, spot_check_percent, escalate_after_days) VALUES
      ('atlas', 'Atlas', 'Rating', 'lead', 90, 0, 14),
      ('delta', 'Delta', 'Writing', 'lead', 90, 100, 14);
    INSERT INTO rate_versions (id, project_id, pay_model, hourly_cents, effective_from, approved_by, created_by) VALUES ('atlas-v1', 'atlas', 'hourly', 2200, '2026-01-01Z', 'fin', 'eng');
    INSERT INTO rate_versions (id, project_id, pay_model, hourly_cents, guaranteed_cents, effective_from, approved_by, created_by) VALUES ('delta-v1', 'delta', 'hybrid', 4000, 10000, '2026-01-01Z', 'fin', 'eng');
    INSERT INTO contractors (id, display_name, country_code) VALUES ('C-1', 'Ava', 'US'), ('C-2', 'Mateo', 'MX');
    INSERT INTO staff_users (id, display_name, email, role) VALUES
      ('rev-atlas', 'Atlas reviewer', 'ra@example.com', 'reviewer'),
      ('fin', 'Finance', 'fin@example.com', 'finance'),
      ('gone', 'Former reviewer', 'gone@example.com', 'reviewer');
    UPDATE staff_users SET active = false WHERE id = 'gone';
    INSERT INTO staff_project_access VALUES ('rev-atlas', 'atlas');
    INSERT INTO tasks (id, project_id, contractor_id, submitted_at, work_date, claimed_seconds) VALUES
      ('T-old', 'atlas', 'C-1', '2026-12-01T20:00Z', '2026-12-01', 7200),
      ('T-new', 'atlas', 'C-1', '2026-12-15T20:00Z', '2026-12-15', 3600),
      ('T-delta', 'delta', 'C-2', '2026-12-10T20:00Z', '2026-12-10', 10800),
      ('T-qa-low', 'atlas', 'C-2', '2026-12-16T20:00Z', '2026-12-16', 3600),
      ('T-qa-high', 'atlas', 'C-2', '2026-12-16T21:00Z', '2026-12-16', 3600),
      ('T-qa-spot', 'delta', 'C-2', '2026-12-16T22:00Z', '2026-12-16', 3600);
    INSERT INTO work_sessions (id, task_id, contractor_id, started_at, ended_at, tracked_seconds, device_id, device_signature)
      VALUES ('S-1', 'T-old', 'C-1', '2026-12-01T09:00Z', '2026-12-01T10:30Z', 5400, 'hubstaff', 'x');
    INSERT INTO activity_blocks VALUES ('S-1', '2026-12-01T09:00Z', 60), ('S-1', '2026-12-01T09:10Z', 80);
  `);
  app = buildServer({ db, auth: devHeaderAuth(db), serviceToken: TOKEN });
});
after(async () => {
  await app.close();
  await db.close();
});

describe('sign-in and access', () => {
  test('requests without a signed-in staff member are refused', async () => {
    assert.equal((await app.inject({ url: '/api/review/queue' })).statusCode, 401);
    assert.equal((await app.inject({ url: '/api/review/queue', headers: as('nobody') })).statusCode, 401);
    assert.equal((await app.inject({ url: '/api/review/queue', headers: as('gone') })).statusCode, 401, 'deactivated staff cannot sign in');
  });

  test('a reviewer only sees their own projects', async () => {
    const queue = (await app.inject({ url: '/api/review/queue', headers: as('rev-atlas') })).json() as Array<{ project_id: string }>;
    assert.ok(queue.length > 0);
    assert.ok(queue.every((t) => t.project_id === 'atlas'));
    assert.equal((await app.inject({ url: '/api/review/queue?projectId=delta', headers: as('rev-atlas') })).statusCode, 403);
    assert.equal((await app.inject({ url: '/api/tasks/T-delta', headers: as('rev-atlas') })).statusCode, 404);
  });

  test('finance sees every project but cannot make review decisions', async () => {
    const queue = (await app.inject({ url: '/api/review/queue', headers: as('fin') })).json() as Array<{ project_id: string }>;
    assert.deepEqual([...new Set(queue.map((t) => t.project_id))].sort(), ['atlas', 'delta']);
    const res = await app.inject({ method: 'POST', url: '/api/tasks/T-new/decisions', headers: as('fin'), payload: { decision: 'approved' } });
    assert.equal(res.statusCode, 403);
  });
});

describe('review queue and task detail', () => {
  test('the queue lists the oldest work first, with tracked time and activity', async () => {
    const queue = (await app.inject({ url: '/api/review/queue?projectId=atlas', headers: as('rev-atlas') })).json() as Array<Record<string, unknown>>;
    assert.equal(queue[0]?.id, 'T-old');
    assert.equal(queue[0]?.tracked_seconds, 5400);
    assert.equal(queue[0]?.claimed_seconds, 7200);
    assert.equal(queue[0]?.activity_percent, 70);
  });

  test('task detail shows sessions, activity and what the task pays either way', async () => {
    const body = (await app.inject({ url: '/api/tasks/T-old', headers: as('rev-atlas') })).json();
    assert.equal(body.trackedSeconds, 5400);
    assert.equal(body.blocks.length, 2);
    assert.deepEqual([body.pay.ifApprovedCents, body.pay.ifRejectedCents], [3300, 0]);
    const delta = (await app.inject({ url: '/api/tasks/T-delta', headers: as('fin') })).json();
    assert.deepEqual([delta.pay.ifApprovedCents, delta.pay.ifRejectedCents], [10000, 10000], 'hybrid pays the guaranteed amount when rejected');
  });
});

describe('review decisions', () => {
  test('a rejection needs a valid reason code', async () => {
    let res = await app.inject({ method: 'POST', url: '/api/tasks/T-new/decisions', headers: as('rev-atlas'), payload: { decision: 'rejected' } });
    assert.equal(res.statusCode, 400);
    res = await app.inject({ method: 'POST', url: '/api/tasks/T-new/decisions', headers: as('rev-atlas'), payload: { decision: 'rejected', reasonCode: 'made-up' } });
    assert.equal(res.statusCode, 400);
  });

  test('a decision is recorded with an audit event, and removes the task from the queue', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/tasks/T-new/decisions', headers: as('rev-atlas'), payload: { decision: 'rejected', reasonCode: 'quality', note: 'Missed two rating rules' } });
    assert.equal(res.statusCode, 201);
    const audit = await db.query(`SELECT * FROM audit_events WHERE record_id = 'T-new' AND actor_id = 'rev-atlas'`);
    assert.equal(audit.rows.length, 1);
    const queue = (await app.inject({ url: '/api/review/queue', headers: as('rev-atlas') })).json() as Array<{ id: string }>;
    assert.ok(!queue.some((t) => t.id === 'T-new'));
  });

  test('a second decision on the same task is refused', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/tasks/T-new/decisions', headers: as('rev-atlas'), payload: { decision: 'approved' } });
    assert.equal(res.statusCode, 409);
  });

  test('a paid task cannot be decided', async () => {
    await db.exec(`INSERT INTO pay_runs (id, period_start, cutoff) VALUES ('2026-W49', '2026-11-30Z', '2026-12-08T23:59:59Z'); UPDATE tasks SET paid_in_run_id = '2026-W49' WHERE id = 'T-old';`);
    const res = await app.inject({ method: 'POST', url: '/api/tasks/T-old/decisions', headers: as('rev-atlas'), payload: { decision: 'approved' } });
    assert.equal(res.statusCode, 409);
  });

  test('unexpected fields are rejected', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/tasks/T-qa-low/decisions', headers: as('rev-atlas'), payload: { decision: 'approved', reviewerId: 'someone-else' } });
    assert.equal(res.statusCode, 400);
  });
});

describe('auto-QA', () => {
  test('needs the service token', async () => {
    assert.equal((await app.inject({ method: 'POST', url: '/api/auto-qa/results', payload: { taskId: 'T-qa-low', score: 50 } })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/api/auto-qa/results', headers: { authorization: 'Bearer wrong' }, payload: { taskId: 'T-qa-low', score: 50 } })).statusCode, 401);
  });

  test('below the threshold the task stays in the queue for a person', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auto-qa/results', headers: service, payload: { taskId: 'T-qa-low', score: 72 } });
    assert.equal(res.json().outcome, 'needs_review');
  });

  test('at or above the threshold the task is auto-approved', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auto-qa/results', headers: service, payload: { taskId: 'T-qa-high', score: 90 } });
    assert.equal(res.json().outcome, 'auto_approved');
    const s = await db.query<{ status: string }>(`SELECT status FROM task_review_status WHERE task_id = 'T-qa-high'`);
    assert.equal(s.rows[0]?.status, 'auto_approved');
  });

  test('a spot-checked task stays in the queue, marked as a spot check', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auto-qa/results', headers: service, payload: { taskId: 'T-qa-spot', score: 99 } });
    assert.equal(res.json().outcome, 'spot_check');
    const queue = (await app.inject({ url: '/api/review/queue?projectId=delta', headers: as('fin') })).json() as Array<{ id: string; spot_check: boolean }>;
    assert.equal(queue.find((t) => t.id === 'T-qa-spot')?.spot_check, true);
  });

  test('spot-check sampling is deterministic and close to the configured rate', () => {
    assert.equal(isSpotCheck('T-1', 5), isSpotCheck('T-1', 5));
    const picked = Array.from({ length: 10000 }, (_, i) => isSpotCheck(`T-${i}`, 5)).filter(Boolean).length;
    assert.ok(picked > 400 && picked < 600, `picked ${picked} of 10000 at 5%`);
    assert.equal(autoQaOutcome('T-1', 89, 90, 0), 'needs_review');
    assert.equal(autoQaOutcome('T-1', 90, 90, 0), 'auto_approved');
  });
});

describe('task intake', () => {
  test('creates a task once, and repeating the same submission is harmless', async () => {
    const payload = { externalRef: 'ext-55', projectId: 'atlas', contractorId: 'C-1', workDate: '2026-12-17', claimedSeconds: 5400 };
    const first = await app.inject({ method: 'POST', url: '/api/intake/tasks', headers: service, payload });
    const again = await app.inject({ method: 'POST', url: '/api/intake/tasks', headers: service, payload });
    assert.deepEqual([first.statusCode, again.statusCode], [201, 200]);
    assert.equal(again.json().created, false);
  });

  test('unknown contractors are rejected', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/intake/tasks', headers: service, payload: { externalRef: 'ext-56', projectId: 'atlas', contractorId: 'C-404', workDate: '2026-12-17' } });
    assert.equal(res.statusCode, 400);
  });
});
