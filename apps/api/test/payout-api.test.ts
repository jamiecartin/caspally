import { migrate, openPglite, type Db } from '@caspally/db';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { devHeaderAuth } from '../src/auth.ts';
import { buildServer } from '../src/server.ts';

let db: Db;
let app: ReturnType<typeof buildServer>;
const as = (user: string) => ({ 'x-caspally-user': user });

before(async () => {
  db = await openPglite();
  await migrate(db);
  await db.exec(`
    INSERT INTO staff_users (id, display_name, email, role) VALUES ('lead', 'Lead', 'l@example.com', 'lead'), ('fin', 'Finance', 'f@example.com', 'finance'), ('fin2', 'Finance 2', 'f2@example.com', 'finance');
    INSERT INTO contractors (id, display_name, country_code, payout_rail, payout_account_ref, payout_verified_at, tax_form_type, tax_form_received_at) VALUES ('C-3', 'Lena', 'DE', 'stripe', 'acct_3', now(), 'W-8BEN', now());
    INSERT INTO pay_runs (id, period_start, cutoff) VALUES ('2026-W50', '2026-12-07T00:00Z', '2026-12-15T23:59:59.999Z');
  `);
  const calc = (await db.query<{ id: string }>(`INSERT INTO run_calculations (run_id, kind, calculated_by, engine_version, input_digest, total_cents, contractor_count, flagged_count, result) VALUES ('2026-W50', 'official', 'fin', 't', 'd', 0, 0, 0, '{}') RETURNING id::text`)).rows[0]?.id;
  await db.query(`UPDATE pay_runs SET status = 'paying', approved_by = 'fin', approved_at = now(), approved_calculation_id = $1, payout_mode = 'live' WHERE id = '2026-W50'`, [calc]);
  await db.exec(`INSERT INTO payouts (id, run_id, contractor_id, rail, amount_cents, status, attempts, failure_code, failure_reason) VALUES ('2026-W50:C-3', '2026-W50', 'C-3', 'stripe', 2200, 'failed', 1, 'account_invalid', 'No such destination')`);
  app = buildServer({ db, auth: devHeaderAuth(db) });
});
after(async () => {
  await app.close();
  await db.close();
});

describe('payouts in the finance console', () => {
  test('payout status and run payouts are for finance and admins only', async () => {
    assert.equal((await app.inject({ url: '/api/payouts/status', headers: as('lead') })).statusCode, 403);
    const s = await app.inject({ url: '/api/payouts/status', headers: as('fin') });
    assert.equal(s.json().settings.payoutMode, 'shadow');
    assert.equal(s.json().goLive.needed, 3);
    const run = await app.inject({ url: '/api/runs/2026-W50/payouts', headers: as('fin') });
    assert.equal(run.json().problems[0].failureCode, 'account_invalid');
    assert.equal(run.json().canClose, false);
  });

  test('retry, then carry over and close', async () => {
    const id = encodeURIComponent('2026-W50:C-3');
    assert.equal((await app.inject({ method: 'POST', url: `/api/payouts/${id}/retry`, headers: as('fin'), payload: {} })).statusCode, 400, 'a note is required');
    const r = await app.inject({ method: 'POST', url: `/api/payouts/${id}/retry`, headers: as('fin'), payload: { note: 'Account fixed' } });
    assert.equal(r.json().status, 'queued');
    await db.query(`UPDATE payouts SET status = 'failed'`);
    assert.equal((await app.inject({ method: 'POST', url: `/api/payouts/${id}/carry-over`, headers: as('fin'), payload: { note: 'Waiting' } })).json().status, 'carried_over');
    assert.equal((await app.inject({ method: 'POST', url: '/api/runs/2026-W50/close', headers: as('fin'), payload: {} })).json().status, 'closed');
    const detail = await app.inject({ url: `/api/payouts/${id}`, headers: as('fin') });
    assert.equal(detail.json().status, 'carried_over');
  });

  test('pause, schedule, and the go-live gate', async () => {
    assert.equal((await app.inject({ method: 'POST', url: '/api/payouts/pause', headers: as('fin'), payload: { paused: true, note: 'Check' } })).json().payoutsPaused, true);
    const bad = await app.inject({ method: 'PUT', url: '/api/payouts/schedule', headers: as('fin'), payload: { schedule: { paypal: { weekday: 9, time: '16:00' }, stripe: { weekday: 5, time: '16:00' } } } });
    assert.equal(bad.statusCode, 400);
    const g = await app.inject({ method: 'POST', url: '/api/go-live/requests', headers: as('fin'), payload: {} });
    assert.equal(g.statusCode, 409);
    assert.match(g.json().error, /3 approved runs in a row/);
  });
});
