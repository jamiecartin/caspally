import { migrate, openPglite, type Db } from '@caspally/db';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { devOnboarding } from '@caspally/payouts';
import { buildPayoutServer } from '../src/server.ts';

describe('payout service webhooks', () => {
  let db: Db;
  let app: ReturnType<typeof buildPayoutServer>;
  const secret = 'whsec_test';
  const now = new Date('2026-12-17T17:00:00Z');
  before(async () => {
    db = await openPglite();
    await migrate(db);
    await db.exec(`
      INSERT INTO contractors (id, display_name, country_code, payout_rail, payout_account_ref, payout_verified_at, tax_form_type, tax_form_received_at) VALUES ('C-2', 'Mateo', 'MX', 'stripe', 'acct_2', now(), 'W-8BEN', now());
      INSERT INTO pay_runs (id, period_start, cutoff) VALUES ('2026-W50', '2026-12-07T00:00Z', '2026-12-15T23:59:59.999Z');
    `);
    const calc = (await db.query<{ id: string }>(`INSERT INTO run_calculations (run_id, kind, calculated_by, engine_version, input_digest, total_cents, contractor_count, flagged_count, result) VALUES ('2026-W50', 'official', 'fin', 't', 'd', 0, 0, 0, '{}') RETURNING id::text`)).rows[0]?.id;
    await db.query(`UPDATE pay_runs SET status = 'paying', approved_by = 'fin', approved_at = now(), approved_calculation_id = $1, payout_mode = 'live' WHERE id = '2026-W50'`, [calc]);
    await db.exec(`
      INSERT INTO payouts (id, run_id, contractor_id, rail, amount_cents, status, attempts, release_at) VALUES ('2026-W50:C-2', '2026-W50', 'C-2', 'stripe', 10000, 'paid', 1, now());
      INSERT INTO payout_attempts (payout_id, attempt, rail, account_ref, amount_cents, idempotency_key, outcome, provider_reference) VALUES ('2026-W50:C-2', 1, 'stripe', 'acct_2', 10000, '2026-W50:C-2:1', 'paid', 'tr_1');
    `);
    app = buildPayoutServer({ db, stripeSecret: secret, now: () => now });
  });
  after(async () => {
    await app.close();
    await db.close();
  });

  const sign = (body: string, t = Math.floor(now.getTime() / 1000)) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;

  test('a signed Stripe event is applied once; a repeat or bad signature changes nothing', async () => {
    const body = JSON.stringify({ id: 'evt_9', type: 'transfer.reversed', data: { object: { id: 'tr_1', amount: 10000, reversed: true, metadata: { idempotency_key: '2026-W50:C-2:1' } } } });
    const bad = await app.inject({ method: 'POST', url: '/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': sign(body).replace(/.$/, '0') }, payload: body });
    assert.equal(bad.statusCode, 400);
    const ok = await app.inject({ method: 'POST', url: '/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': sign(body) }, payload: body });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().applied, true);
    const again = await app.inject({ method: 'POST', url: '/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': sign(body) }, payload: body });
    assert.equal(again.json().duplicate, true);
    assert.equal((await db.query<{ status: string }>(`SELECT status FROM payouts`)).rows[0]?.status, 'returned');
  });

  test('internal onboarding needs the service token', async () => {
    const svc = buildPayoutServer({ db, serviceToken: 'tok-123', onboarding: devOnboarding() });
    const body = JSON.stringify({ accountRef: 'acct_123' });
    assert.equal((await svc.inject({ method: 'POST', url: '/internal/onboarding/stripe/status', headers: { 'content-type': 'application/json' }, payload: body })).statusCode, 401);
    assert.equal((await svc.inject({ method: 'POST', url: '/internal/onboarding/stripe/status', headers: { 'content-type': 'application/json', authorization: 'Bearer tok-124' }, payload: body })).statusCode, 401);
    const ok = await svc.inject({ method: 'POST', url: '/internal/onboarding/stripe/status', headers: { 'content-type': 'application/json', authorization: 'Bearer tok-123' }, payload: body });
    assert.deepEqual(ok.json(), { usable: true });
    const none = buildPayoutServer({ db, serviceToken: 'tok-123' });
    assert.equal((await none.inject({ method: 'POST', url: '/internal/onboarding/paypal/url', headers: { 'content-type': 'application/json', authorization: 'Bearer tok-123' }, payload: '{}' })).statusCode, 503);
    await svc.close();
    await none.close();
  });

  test('a provider that is not set up answers 404', async () => {
    const r = await app.inject({ method: 'POST', url: '/webhooks/paypal', headers: { 'content-type': 'application/json' }, payload: '{}' });
    assert.equal(r.statusCode, 404);
  });
});
