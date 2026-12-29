import { migrate, openPglite, type Db } from '@caspally/db';
import { calculate, ensureRun } from '@caspally/payrun';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { devHeaderAuth } from '../src/auth.ts';
import { buildServer } from '../src/server.ts';

let db: Db;
let app: ReturnType<typeof buildServer>;
const as = (user: string) => ({ 'x-caspally-user': user });
const RUN = '2026-W50';
let calcId = '';

before(async () => {
  db = await openPglite();
  await migrate(db);
  await db.exec(`
    INSERT INTO projects (id, name, work_description, lead_user_id, auto_approve_score, spot_check_percent, escalate_after_days) VALUES ('atlas', 'Atlas', 'Rating', 'lead', 90, 0, 14);
    INSERT INTO rate_versions (id, project_id, pay_model, hourly_cents, effective_from, approved_by, created_by) VALUES ('atlas-v1', 'atlas', 'hourly', 2200, '2026-01-01Z', 'fin', 'eng');
    INSERT INTO contractors (id, display_name, country_code, payout_rail, payout_account_ref, payout_verified_at, tax_form_type, tax_form_received_at)
      VALUES ('C-1', 'Ava', 'US', 'paypal', 'pp-1', now(), 'W-9', now());
    INSERT INTO staff_users (id, display_name, email, role) VALUES
      ('rev', 'Reviewer', 'r@example.com', 'reviewer'), ('lead', 'Lead', 'l@example.com', 'lead'), ('fin', 'Finance', 'f@example.com', 'finance'), ('adm', 'Admin', 'a@example.com', 'admin');
    INSERT INTO staff_project_access VALUES ('rev', 'atlas'), ('lead', 'atlas');
    INSERT INTO tasks (id, project_id, contractor_id, submitted_at, work_date) VALUES ('T-1', 'atlas', 'C-1', '2026-12-08T20:00Z', '2026-12-08');
    INSERT INTO work_sessions (id, task_id, contractor_id, started_at, ended_at, tracked_seconds, device_id, device_signature) VALUES ('S-1', 'T-1', 'C-1', '2026-12-08T09:00Z', '2026-12-08T10:00Z', 3600, 'h', 'x');
    INSERT INTO review_decisions (task_id, decision, reviewer_id, decided_at) VALUES ('T-1', 'approved', 'rev', '2026-12-09T12:00Z');
  `);
  await ensureRun(db, new Date('2026-12-07T00:00:00Z'), 'test');
  calcId = (await calculate(db, RUN, { by: 'test', now: new Date('2026-12-16T00:00:00Z') })).calculationId;
  app = buildServer({ db, auth: devHeaderAuth(db) });
});
after(async () => {
  await app.close();
  await db.close();
});

describe('pay run API', () => {
  test('reviewers cannot see pay runs; leads, finance and admins can', async () => {
    assert.equal((await app.inject({ url: '/api/runs', headers: as('rev') })).statusCode, 403);
    assert.equal((await app.inject({ url: '/api/runs' })).statusCode, 401);
    for (const u of ['lead', 'fin', 'adm']) assert.equal((await app.inject({ url: `/api/runs/${RUN}`, headers: as(u) })).statusCode, 200, u);
    const view = (await app.inject({ url: `/api/runs/${RUN}`, headers: as('fin') })).json();
    assert.equal(view.totals.totalCents, 2200);
    assert.equal(view.calculation.kind, 'official');
  });

  test('errors map to HTTP status codes', async () => {
    assert.equal((await app.inject({ url: '/api/runs/2026-W01', headers: as('fin') })).statusCode, 404);
    assert.equal((await app.inject({ url: '/api/runs/not-a-run', headers: as('fin') })).statusCode, 400);
    const stale = await app.inject({ method: 'POST', url: `/api/runs/${RUN}/projects/atlas/confirm`, headers: as('lead'), payload: { calculationId: '999' } });
    assert.equal(stale.statusCode, 409);
    const notLead = await app.inject({ method: 'POST', url: `/api/runs/${RUN}/projects/atlas/confirm`, headers: as('fin'), payload: { calculationId: calcId } });
    assert.equal(notLead.statusCode, 403);
    const extra = await app.inject({ method: 'POST', url: `/api/runs/${RUN}/approve`, headers: as('fin'), payload: { calculationId: calcId, force: true } });
    assert.equal(extra.statusCode, 400, 'unknown fields are refused');
    const early = await app.inject({ method: 'POST', url: `/api/runs/${RUN}/approve`, headers: as('fin'), payload: { calculationId: calcId } });
    assert.equal(early.statusCode, 409);
    assert.match(early.json().error, /Waiting for lead confirmation: atlas/);
  });

  test('confirm, export, approve, audit', async () => {
    const ok = await app.inject({ method: 'POST', url: `/api/runs/${RUN}/projects/atlas/confirm`, headers: as('lead'), payload: { calculationId: calcId } });
    assert.equal(ok.statusCode, 200);
    assert.equal((await app.inject({ url: `/api/runs/${RUN}/export.csv`, headers: as('lead') })).statusCode, 403);
    const csv = await app.inject({ url: `/api/runs/${RUN}/export.csv`, headers: as('fin') });
    assert.equal(csv.statusCode, 200);
    assert.match(String(csv.headers['content-type']), /text\/csv/);
    assert.match(csv.body, /C-1,Ava,US,atlas,work,T-1,,22.00/);
    assert.equal((await app.inject({ method: 'POST', url: `/api/runs/${RUN}/calculate`, headers: as('adm') })).statusCode, 403);
    const approved = await app.inject({ method: 'POST', url: `/api/runs/${RUN}/approve`, headers: as('fin'), payload: { calculationId: calcId } });
    assert.equal(approved.statusCode, 200);
    assert.equal(approved.json().paidCents, 2200);
    const audit = (await app.inject({ url: `/api/runs/${RUN}/audit`, headers: as('adm') })).json() as Array<{ action: string; actor_name: string | null }>;
    assert.equal(audit[0]?.action, 'run_approved');
    assert.equal(audit[0]?.actor_name, 'Finance');
  });
});
