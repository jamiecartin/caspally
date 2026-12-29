import { migrate, openPglite, type Db } from '@caspally/db';
import { PayRunError } from '@caspally/payrun';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  accountRefProblem,
  applyEvent,
  completePaypalConnect,
  completeStripeConnect,
  devOnboarding,
  importAccounts,
  paypalLogin,
  parseAccountCsv,
  startPaypalConnect,
  startStripeConnect,
  stripeOnboarding,
  type Onboarding,
} from '../src/index.ts';

async function rejects(p: Promise<unknown>, kind: PayRunError['kind'], pattern?: RegExp) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof PayRunError, String(e));
    assert.equal(e.kind, kind, e.message);
    if (pattern) assert.match(e.message, pattern);
    return true;
  });
}

describe('payout account references', () => {
  test('only PayPal and Stripe ids; bank details are refused', () => {
    assert.equal(accountRefProblem('paypal', 'ava@example.com'), null);
    assert.equal(accountRefProblem('paypal', 'ABCDEFGHJK123'), null);
    assert.equal(accountRefProblem('stripe', 'acct_1Nv0FGQ9RKHgCVdK'), null);
    assert.match(accountRefProblem('stripe', 'ava@example.com') ?? '', /acct_/);
    assert.match(accountRefProblem('paypal', '4111 1111 1111 1111') ?? '', /bank or card/);
    assert.match(accountRefProblem('paypal', 'DE89 3704 0044 0532 0130 00') ?? '', /IBAN/);
    assert.match(accountRefProblem('paypal', 'short1') ?? '', /payer id/);
  });
});

describe('account import and connecting accounts', () => {
  let db: Db;
  before(async () => {
    db = await openPglite();
    await migrate(db);
    await db.exec(`
      INSERT INTO contractors (id, display_name, country_code, email) VALUES
        ('C-1', 'Ava', 'US', 'ava@example.com'), ('C-2', 'Mateo', 'MX', 'mateo@example.com'), ('C-3', 'Lena', 'DE', 'lena@example.com'),
        ('C-4', 'Noor', 'AE', 'noor@example.com'), ('C-5', 'Kofi', 'GH', 'kofi@example.com');
    `);
  });
  after(() => db.close());
  const contractor = async (id: string) => (await db.query<{ payout_rail: string | null; payout_account_ref: string | null; payout_verified_at: Date | null }>(`SELECT payout_rail, payout_account_ref, payout_verified_at FROM contractors WHERE id = $1`, [id])).rows[0];
  const contractors = async () => (await db.query<{ id: string; email: string | null }>(`SELECT id, email FROM contractors`)).rows;

  test('the CSV: ids or emails, rails, problems by line, duplicates caught', async () => {
    const csv = [
      'Contractor,Provider,Account,Verified',
      'C-1,PayPal,ava@example.com,yes',
      'mateo@example.com,stripe,acct_1Nv0FGQ9RKHgCVdK,',
      'C-3,paypal,DE89370400440532013000,yes',
      'C-9,paypal,x@example.com,yes',
      'C-4,venmo,noor,yes',
      'C-5,paypal,shared@example.com,no',
      'C-4,paypal,shared@example.com,no',
    ].join('\n');
    const { rows, problems } = parseAccountCsv(csv, await contractors());
    assert.deepEqual(rows.map((r) => [r.contractorId, r.rail, r.verified]), [['C-1', 'paypal', true], ['C-2', 'stripe', true]]);
    assert.equal(problems.length, 5);
    assert.match(problems[0] ?? '', /^Line 4: .*bank/);
    assert.match(problems.join('\n'), /Line 5: no contractor C-9/);
    assert.match(problems.join('\n'), /Line 6: rail must be paypal or stripe/);
    assert.match(problems.join('\n'), /the same account is listed for C-5 and C-4/);
  });

  test('a dry run writes nothing; applying adds; a second run changes nothing; existing accounts need --replace', async () => {
    const { rows } = parseAccountCsv('contractor,rail,account\nC-1,paypal,ava@example.com\nC-2,stripe,acct_1Nv0FGQ9RKHgCVdK\n', await contractors());
    assert.deepEqual(await importAccounts(db, rows, { by: 'fin', dryRun: true }), { added: 2, unchanged: 0, replaced: 0, skipped: [] });
    assert.equal((await contractor('C-1'))?.payout_rail, null, 'dry run rolled back');
    assert.deepEqual(await importAccounts(db, rows, { by: 'fin' }), { added: 2, unchanged: 0, replaced: 0, skipped: [] });
    assert.equal((await contractor('C-1'))?.payout_account_ref, 'ava@example.com');
    assert.ok((await contractor('C-1'))?.payout_verified_at);
    assert.deepEqual(await importAccounts(db, rows, { by: 'fin' }), { added: 0, unchanged: 2, replaced: 0, skipped: [] });
    const changed = parseAccountCsv('contractor,rail,account\nC-1,paypal,ava.new@example.com\n', await contractors()).rows;
    assert.match((await importAccounts(db, changed, { by: 'fin' })).skipped[0]?.reason ?? '', /--replace/);
    assert.equal((await importAccounts(db, changed, { by: 'fin', replace: true })).replaced, 1);
    const hist = (await db.query<{ source: string; previous_ref: string | null }>(`SELECT source, previous_ref FROM payout_account_changes WHERE contractor_id = 'C-1' ORDER BY id`)).rows;
    assert.deepEqual(hist, [{ source: 'import', previous_ref: null }, { source: 'import', previous_ref: 'ava@example.com' }]);
    assert.equal((await db.query(`SELECT 1 FROM notifications WHERE recipient_id = 'C-1'`)).rows.length, 0, 'imports do not email anyone');
  });

  test('one account cannot belong to two contractors', async () => {
    const { rows } = parseAccountCsv('contractor,rail,account\nC-3,stripe,acct_1Nv0FGQ9RKHgCVdK\n', await contractors());
    assert.match((await importAccounts(db, rows, { by: 'fin' })).skipped[0]?.reason ?? '', /another contractor/);
  });

  test('Stripe Express: start, come back, connected; the contractor is told', async () => {
    const ob = devOnboarding();
    const { url } = await startStripeConnect(db, ob, 'C-3', { portalUrl: 'http://localhost:5173/' });
    const state = new URL(url.replace('#settings?', '?')).searchParams.get('stripe') as string;
    assert.match(state, /^[0-9a-f]{48}$/);
    await rejects(completeStripeConnect(db, ob, 'C-4', state), 'not_found', /not yours/);
    const done = await completeStripeConnect(db, ob, 'C-3', state);
    assert.equal(done.status, 'connected');
    const c = await contractor('C-3');
    assert.equal(c?.payout_rail, 'stripe');
    assert.match(c?.payout_account_ref ?? '', /^acct_dev/);
    await rejects(completeStripeConnect(db, ob, 'C-3', state), 'conflict', /already finished/);
    const n = (await db.query<{ title: string }>(`SELECT title FROM notifications WHERE recipient_id = 'C-3'`)).rows;
    assert.match(n[0]?.title ?? '', /payout account is now Stripe/);
  });

  test('Stripe still checking: pending now, attached later by the account webhook', async () => {
    const slow: Onboarding = { ...devOnboarding(), stripeStatus: async () => ({ usable: false, reason: 'Stripe is still checking your details.' }) };
    const { url } = await startStripeConnect(db, slow, 'C-4', { portalUrl: 'http://localhost:5173' });
    const state = new URL(url.replace('#settings?', '?')).searchParams.get('stripe') as string;
    assert.equal((await completeStripeConnect(db, slow, 'C-4', state)).status, 'pending');
    assert.equal((await contractor('C-4'))?.payout_rail, null);
    const ref = (await db.query<{ account_ref: string }>(`SELECT account_ref FROM onboarding_sessions WHERE id = $1`, [state])).rows[0]?.account_ref as string;
    // Starting again reuses the same Express account.
    await startStripeConnect(db, slow, 'C-4', { portalUrl: 'http://localhost:5173' });
    assert.equal((await db.query(`SELECT DISTINCT account_ref FROM onboarding_sessions WHERE contractor_id = 'C-4'`)).rows.length, 1);
    const out = await applyEvent(db, { provider: 'stripe', eventId: 'evt_acct', type: 'account.updated', payload: {}, kind: 'account', accountRef: ref, usable: true });
    assert.equal(out.applied, true);
    assert.equal((await contractor('C-4'))?.payout_account_ref, ref);
  });

  test('Log in with PayPal: verified connects; unverified connects but cannot be paid yet', async () => {
    const ob = devOnboarding();
    const { url } = await startPaypalConnect(db, ob, 'C-5', { redirectUri: 'http://localhost:5173/?paypal=return' });
    const u = new URL(url);
    const done = await completePaypalConnect(db, ob, 'C-5', { state: u.searchParams.get('state') as string, code: u.searchParams.get('code') as string, redirectUri: 'http://localhost:5173/?paypal=return' });
    assert.equal(done.status, 'connected');
    assert.equal((await contractor('C-5'))?.payout_rail, 'paypal');

    const unverified: Onboarding = { ...ob, paypalComplete: async () => ({ payerId: 'UNVERIFIED123', email: null, verified: false }) };
    const s2 = new URL((await startPaypalConnect(db, unverified, 'C-5', { redirectUri: 'http://x/?paypal=return' })).url).searchParams.get('state') as string;
    assert.equal((await completePaypalConnect(db, unverified, 'C-5', { state: s2, code: 'c', redirectUri: 'http://x/?paypal=return' })).status, 'unverified');
    assert.equal((await contractor('C-5'))?.payout_verified_at, null);
  });

  test('an expired connection link is refused', async () => {
    const ob = devOnboarding();
    const s = new URL((await startPaypalConnect(db, ob, 'C-2', { redirectUri: 'http://x/?paypal=return' })).url).searchParams.get('state') as string;
    await db.query(`UPDATE onboarding_sessions SET expires_at = now() - interval '1 minute' WHERE id = $1`, [s]);
    await rejects(completePaypalConnect(db, ob, 'C-2', { state: s, code: 'c', redirectUri: 'http://x/?paypal=return' }), 'conflict', /expired/);
  });
});

describe('provider onboarding clients', () => {
  type Call = { url: string; body: string; headers: Record<string, string> };
  const fake = (answer: (c: Call) => unknown) => {
    const calls: Call[] = [];
    const f = (async (url: string | URL, init: RequestInit = {}) => {
      const c = { url: String(url), body: String(init.body ?? ''), headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])) };
      calls.push(c);
      return new Response(JSON.stringify(answer(c)), { status: 200 });
    }) as typeof fetch;
    return { f, calls };
  };

  test('Stripe: an Express account (recipient agreement outside the US), then an onboarding link', async () => {
    const { f, calls } = fake((c) => (c.url.endsWith('/v1/accounts') ? { id: 'acct_123456789' } : { url: 'https://connect.stripe.com/setup/e/abc' }));
    const s = stripeOnboarding({ secretKey: 'sk_test_x', fetch: f });
    const out = await s.stripeStart({ contractorId: 'C-3', country: 'de', email: 'lena@example.com', existingAccount: null, returnUrl: 'https://caspally/#settings?stripe=s', refreshUrl: 'https://caspally/#settings', idempotencyKey: 'onboard:C-3' });
    assert.deepEqual(out, { accountRef: 'acct_123456789', url: 'https://connect.stripe.com/setup/e/abc' });
    const acct = new URLSearchParams(calls[0]?.body);
    assert.deepEqual([acct.get('type'), acct.get('country'), acct.get('tos_acceptance[service_agreement]'), acct.get('capabilities[transfers][requested]')], ['express', 'DE', 'recipient', 'true']);
    assert.equal(calls[0]?.headers['idempotency-key'], 'onboard:C-3');
    assert.equal(new URLSearchParams(calls[1]?.body).get('type'), 'account_onboarding');
    const us = fake((c) => (c.url.endsWith('/v1/accounts') ? { id: 'acct_987654321' } : { url: 'u' }));
    await stripeOnboarding({ secretKey: 'sk_test_x', fetch: us.f }).stripeStart({ contractorId: 'C-1', country: 'US', email: null, existingAccount: null, returnUrl: 'r', refreshUrl: 'r', idempotencyKey: 'k' });
    assert.equal(new URLSearchParams(us.calls[0]?.body).get('tos_acceptance[service_agreement]'), null);
  });

  test('Stripe status follows the transfers capability', async () => {
    const pending = fake(() => ({ id: 'acct_1', capabilities: { transfers: 'pending' }, requirements: { currently_due: ['individual.dob.day'] } }));
    assert.deepEqual(await stripeOnboarding({ secretKey: 'sk_test_x', fetch: pending.f }).stripeStatus('acct_1'), { usable: false, reason: 'Stripe still needs some details from you.' });
    const active = fake(() => ({ id: 'acct_1', capabilities: { transfers: 'active' } }));
    assert.deepEqual(await stripeOnboarding({ secretKey: 'sk_test_x', fetch: active.f }).stripeStatus('acct_1'), { usable: true });
  });

  test('PayPal: authorize URL, then code for token for payer id and verification', async () => {
    const { f, calls } = fake((c) => (c.url.includes('/oauth2/token') ? { access_token: 'T' } : { payer_id: 'PAYERID123456', verified_account: 'true', emails: [{ value: 'ava@example.com', primary: true }] }));
    const p = paypalLogin({ clientId: 'cid', clientSecret: 'sec', environment: 'sandbox', fetch: f });
    const url = new URL(await p.paypalAuthorizeUrl({ state: 'st', redirectUri: 'https://caspally/?paypal=return' }));
    assert.equal(url.origin, 'https://www.sandbox.paypal.com');
    assert.deepEqual([url.searchParams.get('client_id'), url.searchParams.get('state'), url.searchParams.get('redirect_uri')], ['cid', 'st', 'https://caspally/?paypal=return']);
    assert.deepEqual(await p.paypalComplete({ code: 'abc', redirectUri: 'https://caspally/?paypal=return' }), { payerId: 'PAYERID123456', email: 'ava@example.com', verified: true });
    assert.equal(new URLSearchParams(calls[0]?.body).get('grant_type'), 'authorization_code');
    assert.equal(calls[1]?.headers.authorization, 'Bearer T');
  });
});
