import { migrate, openPglite, type Db } from '@caspally/db';
import { PayRunError, releaseAt, type Actor } from '@caspally/payrun';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { applyEvent, carryOverPayout, closeRun, devProvider, payoutDetail, reconcile, retryPayout, runPayouts, sendDue, type ItemOutcome, type PayoutProvider } from '../src/index.ts';

const fin: Actor = { id: 'fin', role: 'finance', projectIds: 'all' };
const lead: Actor = { id: 'lead-a', role: 'lead', projectIds: ['atlas'] };
const RUN = '2026-W50';
const RELEASE = new Date('2026-12-17T16:00:00Z');
const AFTER = new Date('2026-12-17T16:05:00Z');

async function rejects(p: Promise<unknown>, kind: PayRunError['kind'], pattern?: RegExp) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof PayRunError, String(e));
    assert.equal(e.kind, kind, e.message);
    if (pattern) assert.match(e.message, pattern);
    return true;
  });
}

/** An approved live run with one payout per contractor, released at RELEASE. */
async function setup(db: Db, payouts: Array<[contractor: string, rail: 'paypal' | 'stripe', cents: number]>, mode: 'live' | 'shadow' = 'live') {
  await db.exec(`
    INSERT INTO staff_users (id, display_name, email, role) VALUES ('fin', 'Finance', 'f@example.com', 'finance'), ('fin2', 'Finance 2', 'f2@example.com', 'finance');
    INSERT INTO contractors (id, display_name, country_code, email, payout_rail, payout_account_ref, payout_verified_at, tax_form_type, tax_form_received_at) VALUES
      ('C-1', 'Ava', 'US', 'ava@example.com', 'paypal', 'ava@example.com', now(), 'W-9', now()),
      ('C-2', 'Mateo', 'MX', 'mateo@example.com', 'stripe', 'acct_2', now(), 'W-8BEN', now()),
      ('C-3', 'Lena', 'DE', 'lena@example.com', 'stripe', 'fail_acct_3', now(), 'W-8BEN', now()),
      ('C-4', 'Noor', 'AE', 'noor@example.com', 'paypal', 'noor@example.com', now(), NULL, NULL),
      ('C-5', 'Kofi', 'GH', 'kofi@example.com', 'stripe', 'acct_5', now(), 'W-8BEN', now());
    INSERT INTO pay_runs (id, period_start, cutoff) VALUES ('${RUN}', '2026-12-07T00:00Z', '2026-12-15T23:59:59.999Z');
  `);
  const calc = (await db.query<{ id: string }>(`INSERT INTO run_calculations (run_id, kind, calculated_by, engine_version, input_digest, total_cents, contractor_count, flagged_count, result) VALUES ($1, 'official', 'fin', 't', 'd', 0, 0, 0, '{}') RETURNING id::text`, [RUN])).rows[0]?.id;
  await db.query(`UPDATE pay_runs SET status = 'approved', approved_by = 'fin', approved_at = $2, approved_calculation_id = $3, current_calculation_id = $3, payout_mode = $4 WHERE id = $1`, [RUN, '2026-12-16T20:00Z', calc, mode]);
  for (const [c, rail, cents] of payouts) {
    await db.query(`INSERT INTO payouts (id, run_id, contractor_id, rail, amount_cents, status, release_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [`${RUN}:${c}`, RUN, c, rail, cents, mode === 'live' ? 'queued' : 'manual', mode === 'live' ? RELEASE : null]);
  }
}

const payout = async (db: Db, c: string) => (await db.query<{ status: string; attempts: number; failure_code: string | null; provider_reference: string | null }>(`SELECT status, attempts, failure_code, provider_reference FROM payouts WHERE id = $1`, [`${RUN}:${c}`])).rows[0];
const runStatus = async (db: Db) => (await db.query<{ status: string }>(`SELECT status FROM pay_runs WHERE id = $1`, [RUN])).rows[0]?.status;
const inbox = async (db: Db, who: string) => (await db.query<{ kind: string; title: string }>(`SELECT kind, title FROM notifications WHERE recipient_id = $1 ORDER BY id`, [who])).rows;

describe('release times', () => {
  test('the slot after the cut-off: Thursday 16:00 UTC by default, at once if approved late', () => {
    const cutoff = new Date('2026-12-15T23:59:59.999Z');
    const wed = new Date('2026-12-16T20:00:00Z');
    assert.equal(releaseAt(cutoff, { weekday: 4, time: '16:00' }, wed).toISOString(), '2026-12-17T16:00:00.000Z');
    assert.equal(releaseAt(cutoff, { weekday: 5, time: '09:30' }, wed).toISOString(), '2026-12-18T09:30:00.000Z', 'Stripe on Friday, for example');
    const late = new Date('2026-12-17T18:00:00Z');
    assert.equal(releaseAt(cutoff, { weekday: 4, time: '16:00' }, late).toISOString(), late.toISOString());
  });
});

describe('payout service', () => {
  let db: Db;
  let paypal: ReturnType<typeof devProvider>;
  let stripe: ReturnType<typeof devProvider>;
  beforeEach(async () => {
    db = await openPglite();
    await migrate(db);
    paypal = devProvider('paypal');
    stripe = devProvider('stripe');
  });

  test('nothing is sent before the release time, while paused, or for shadow runs', async () => {
    await setup(db, [['C-2', 'stripe', 10000]]);
    assert.equal((await sendDue(db, { stripe }, { now: new Date('2026-12-17T15:59:00Z') })).checked, 0);
    await db.query(`UPDATE platform_settings SET value = 'true' WHERE key = 'payouts_paused'`);
    assert.equal((await sendDue(db, { stripe }, { now: AFTER })).paused, true);
    await db.query(`UPDATE platform_settings SET value = 'false' WHERE key = 'payouts_paused'`);
    await db.query(`UPDATE pay_runs SET payout_mode = 'shadow'`);
    assert.equal((await sendDue(db, { stripe }, { now: AFTER })).checked, 0);
    assert.equal(stripe.sends, 0);
  });

  test('a full run: Stripe paid at once, PayPal confirmed on the next check, the run becomes paid', async () => {
    await setup(db, [['C-1', 'paypal', 4400], ['C-2', 'stripe', 10000]]);
    const first = await sendDue(db, { paypal, stripe }, { now: AFTER });
    assert.deepEqual([first.checked, first.paid, first.sent], [2, 1, 1]);
    assert.equal((await payout(db, 'C-2'))?.status, 'paid');
    assert.equal((await payout(db, 'C-1'))?.status, 'sent');
    assert.equal(await runStatus(db), 'paying');
    assert.deepEqual(await inbox(db, 'C-2'), [{ kind: 'payment_sent', title: 'Your payment of $100.00 has been sent' }]);

    const later = await reconcile(db, { paypal, stripe }, { now: new Date(AFTER.getTime() + 2 * 3600_000) });
    assert.equal(later.paid, 1);
    assert.equal((await payout(db, 'C-1'))?.status, 'paid');
    assert.equal(await runStatus(db), 'paid');
    const detail = await payoutDetail(db, `${RUN}:C-1`, fin);
    assert.equal(detail.attempts.length, 1);
    assert.equal(detail.attempts[0]?.account, '…le.com', 'only the end of the account is shown');
    assert.match(detail.attempts[0]?.providerReference ?? '', /^DEVPP_/);

    await closeRun(db, fin, RUN, { note: 'All paid' });
    assert.equal(await runStatus(db), 'closed');
  });

  test('contractors who can no longer be paid fail before sending, with a reason', async () => {
    await setup(db, [['C-4', 'paypal', 5000], ['C-5', 'stripe', 7000]]);
    await db.query(`UPDATE platform_settings SET value = '["GH"]' WHERE key = 'blocked_countries'`).then(async (r) => {
      if (!r.rows.length) await db.query(`INSERT INTO platform_settings (key, value, updated_by) VALUES ('blocked_countries', '["GH"]', 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    });
    const out = await sendDue(db, { paypal, stripe }, { now: AFTER });
    assert.equal(out.failed, 2);
    assert.equal((await payout(db, 'C-4'))?.failure_code, 'tax_form_missing');
    assert.equal((await payout(db, 'C-5'))?.failure_code, 'blocked_country');
    assert.equal(paypal.sends + stripe.sends, 0);
    assert.match((await inbox(db, 'C-4'))[0]?.title ?? '', /could not be delivered/);
    assert.deepEqual((await inbox(db, 'fin')).map((n) => n.kind), ['payout_issue', 'payout_issue']);
  });

  test('a refused account: finance retries after it is fixed, as a new attempt with a new key', async () => {
    await setup(db, [['C-3', 'stripe', 2200]]);
    await sendDue(db, { stripe }, { now: AFTER });
    assert.deepEqual(await payout(db, 'C-3'), { status: 'failed', attempts: 1, failure_code: 'account_invalid', provider_reference: null });
    await rejects(closeRun(db, fin, RUN, {}), 'conflict', /retry or to be carried over/);
    await rejects(retryPayout(db, lead, `${RUN}:C-3`, { note: 'x' }), 'forbidden');
    await rejects(retryPayout(db, fin, `${RUN}:C-3`, { note: ' ' }), 'invalid');

    await db.query(`UPDATE contractors SET payout_account_ref = 'acct_3_new' WHERE id = 'C-3'`);
    await retryPayout(db, fin, `${RUN}:C-3`, { note: 'Contractor reconnected Stripe' });
    // A retry is due at once (it uses the clock, as finance acts in real time).
    await sendDue(db, { stripe }, { now: new Date(Date.now() + 1000) });
    assert.equal((await payout(db, 'C-3'))?.status, 'paid');
    const keys = (await db.query<{ idempotency_key: string; account_ref: string; outcome: string }>(`SELECT idempotency_key, account_ref, outcome FROM payout_attempts ORDER BY attempt`)).rows;
    assert.deepEqual(keys, [
      { idempotency_key: `${RUN}:C-3:1`, account_ref: 'fail_acct_3', outcome: 'failed' },
      { idempotency_key: `${RUN}:C-3:2`, account_ref: 'acct_3_new', outcome: 'paid' },
    ]);
  });

  test('carry over lets the run close; the payout can still be retried later', async () => {
    await setup(db, [['C-2', 'stripe', 10000], ['C-3', 'stripe', 2200]]);
    await sendDue(db, { stripe }, { now: AFTER });
    await rejects(carryOverPayout(db, fin, `${RUN}:C-2`, { note: 'x' }), 'conflict');
    await carryOverPayout(db, fin, `${RUN}:C-3`, { note: 'Waiting for the contractor' });
    const view = await runPayouts(db, RUN, fin);
    assert.equal(view.canClose, true);
    assert.equal(view.rails[0]?.paidCents, 10000);
    assert.equal(view.rails[0]?.problemCents, 2200);
    await closeRun(db, fin, RUN, {});
    await retryPayout(db, fin, `${RUN}:C-3`, { note: 'Account fixed' });
    assert.equal((await payout(db, 'C-3'))?.status, 'queued');
    assert.equal(await runStatus(db), 'closed', 'a closed run stays closed');
  });

  test('no answer after Stripe made the transfer: the check finds it, nothing is paid twice', async () => {
    await setup(db, [['C-2', 'stripe', 10000]]);
    // Stripe makes the transfer, then the connection drops before Caspally hears back.
    const flaky: PayoutProvider = { ...stripe, send: async (items, key) => { await stripe.send(items, key); return new Map(items.map((i) => [i.idempotencyKey, { kind: 'uncertain', reason: 'timeout' } as ItemOutcome])); } };
    await sendDue(db, { stripe: flaky }, { now: AFTER });
    assert.equal((await payout(db, 'C-2'))?.status, 'sending');
    assert.equal((await sendDue(db, { stripe }, { now: AFTER })).checked, 0, 'a payout being sent is not picked up again');
    assert.equal((await reconcile(db, { stripe }, { now: new Date(AFTER.getTime() + 5 * 60_000) })).checked, 0, 'too soon to check');
    const out = await reconcile(db, { stripe }, { now: new Date(AFTER.getTime() + 15 * 60_000) });
    assert.equal(out.paid, 1);
    assert.equal(stripe.sends, 1, 'one transfer only');
    assert.equal((await payout(db, 'C-2'))?.attempts, 1);
  });

  test('no answer and Stripe has no record: the same attempt is repeated with the same key', async () => {
    await setup(db, [['C-2', 'stripe', 10000]]);
    const down: PayoutProvider = { ...stripe, send: async (items) => new Map(items.map((i) => [i.idempotencyKey, { kind: 'uncertain', reason: 'timeout' } as ItemOutcome])) };
    await sendDue(db, { stripe: down }, { now: AFTER });
    await reconcile(db, { stripe }, { now: new Date(AFTER.getTime() + 15 * 60_000) });
    assert.equal((await payout(db, 'C-2'))?.status, 'paid');
    assert.deepEqual([...stripe.store.keys()], [`${RUN}:C-2:1`]);
  });

  test('a low balance sends what it covers and tells finance; the rest goes out once topped up', async () => {
    await setup(db, [['C-2', 'stripe', 10000], ['C-5', 'stripe', 7000]]);
    const poor = devProvider('stripe', { balanceCents: 12000 });
    const out = await sendDue(db, { stripe: poor }, { now: AFTER });
    assert.deepEqual([out.paid, out.waiting], [1, 1]);
    assert.equal((await payout(db, 'C-5'))?.status, 'queued');
    assert.match((await inbox(db, 'fin'))[0]?.title ?? '', /Stripe balance too low/);
    await sendDue(db, { stripe: devProvider('stripe', { balanceCents: 100000 }) }, { now: AFTER });
    assert.equal((await payout(db, 'C-5'))?.status, 'paid');
  });

  test('a rail with no provider set up waits and says why', async () => {
    await setup(db, [['C-1', 'paypal', 4400]]);
    const out = await sendDue(db, { stripe }, { now: AFTER });
    assert.equal(out.waiting, 1);
    assert.match(out.notes[0] ?? '', /PayPal is not set up/);
    assert.equal((await payout(db, 'C-1'))?.status, 'queued');
  });

  test('webhooks: repeats are ignored, status only moves forward, a return reopens the run', async () => {
    await setup(db, [['C-2', 'stripe', 10000]]);
    await sendDue(db, { stripe }, { now: AFTER });
    assert.equal(await runStatus(db), 'paid');
    const key = `${RUN}:C-2:1`;
    const created = { provider: 'stripe' as const, eventId: 'evt_1', type: 'transfer.created', payload: {}, kind: 'item' as const, idempotencyKey: key, outcome: { kind: 'paid', providerReference: 'tr_dev_1' } as ItemOutcome };
    assert.deepEqual(await applyEvent(db, created), { duplicate: false, applied: false, note: 'No change: the payout already has this or a later status.' });
    const reversed = { ...created, eventId: 'evt_2', type: 'transfer.reversed', outcome: { kind: 'returned', providerReference: 'tr_dev_1', reason: 'Reversed' } as ItemOutcome };
    assert.deepEqual(await applyEvent(db, reversed), { duplicate: false, applied: true });
    assert.deepEqual(await applyEvent(db, reversed), { duplicate: true, applied: false });
    assert.equal((await payout(db, 'C-2'))?.status, 'returned');
    assert.equal(await runStatus(db), 'paying');
    // A late "paid" event cannot undo the return.
    await applyEvent(db, { ...created, eventId: 'evt_3' });
    assert.equal((await payout(db, 'C-2'))?.status, 'returned');
    assert.deepEqual((await inbox(db, 'C-2')).map((n) => n.kind), ['payment_sent', 'payment_problem']);
    const unknown = await applyEvent(db, { ...created, eventId: 'evt_4', idempotencyKey: 'nope' });
    assert.equal(unknown.applied, false);
    assert.equal((await db.query(`SELECT 1 FROM provider_events`)).rows.length, 4, 'every event is kept once, the repeat is not stored again');
  });

  test('an account webhook marks the payout account unusable and tells the contractor', async () => {
    await setup(db, []);
    const out = await applyEvent(db, { provider: 'stripe', eventId: 'evt_a', type: 'account.updated', payload: {}, kind: 'account', accountRef: 'acct_2', usable: false, reason: 'requirements.past_due' });
    assert.equal(out.applied, true);
    const c = (await db.query<{ payout_verified_at: Date | null }>(`SELECT payout_verified_at FROM contractors WHERE id = 'C-2'`)).rows[0];
    assert.equal(c?.payout_verified_at, null);
    assert.match((await inbox(db, 'C-2'))[0]?.title ?? '', /Stripe account needs attention/);
  });

  test('shadow runs close without any sending', async () => {
    await setup(db, [['C-2', 'stripe', 10000]], 'shadow');
    const view = await runPayouts(db, RUN, fin);
    assert.equal(view.mode, 'shadow');
    assert.equal(view.rails[0]?.paidCents, 10000);
    await closeRun(db, fin, RUN, { note: 'Paid manually' });
    assert.equal(await runStatus(db), 'closed');
  });

  after(async () => {
    await db?.close();
  });
});
