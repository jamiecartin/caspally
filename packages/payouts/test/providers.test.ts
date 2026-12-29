import assert from 'node:assert/strict';
import { createHmac, createSign, generateKeyPairSync } from 'node:crypto';
import { describe, test } from 'node:test';
import { crc32 } from 'node:zlib';
import { itemOutcome, paypalProvider, stripeProvider, verifyPayPalWebhook, verifyStripeWebhook, WebhookError, type SendItem } from '../src/index.ts';

type Call = { url: string; method: string; headers: Record<string, string>; body: string };
function fakeFetch(handler: (c: Call) => { status: number; body: unknown } | 'network') {
  const calls: Call[] = [];
  const f = (async (url: string | URL, init: RequestInit = {}) => {
    const c: Call = { url: String(url), method: init.method ?? 'GET', headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])), body: String(init.body ?? '') };
    calls.push(c);
    const r = handler(c);
    if (r === 'network') throw new TypeError('fetch failed');
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { f, calls };
}

const item = (over: Partial<SendItem> = {}): SendItem => ({ payoutId: '2026-W50:C-1', attempt: 1, idempotencyKey: '2026-W50:C-1:1', runId: '2026-W50', contractorId: 'C-1', accountRef: 'acct_123', amountCents: 4400, ...over });

describe('Stripe Connect transfers', () => {
  test('a transfer carries the attempt key as Idempotency-Key and in metadata', async () => {
    const { f, calls } = fakeFetch(() => ({ status: 200, body: { id: 'tr_1', amount: 4400, metadata: { idempotency_key: '2026-W50:C-1:1' } } }));
    const s = stripeProvider({ secretKey: 'sk_test_x', fetch: f });
    const out = await s.send([item()], '');
    assert.deepEqual(out.get('2026-W50:C-1:1'), { kind: 'paid', providerReference: 'tr_1', providerStatus: 'transferred' });
    const c = calls[0] as Call;
    assert.equal(c.url, 'https://api.stripe.com/v1/transfers');
    assert.equal(c.headers['idempotency-key'], '2026-W50:C-1:1');
    assert.equal(c.headers.authorization, 'Bearer sk_test_x');
    const form = new URLSearchParams(c.body);
    assert.deepEqual([form.get('amount'), form.get('currency'), form.get('destination'), form.get('transfer_group'), form.get('metadata[idempotency_key]')], ['4400', 'usd', 'acct_123', '2026-W50', '2026-W50:C-1:1']);
  });

  test('errors: account problems, funding, and no answer are told apart', async () => {
    const answers: Record<string, { status: number; body: unknown } | 'network'> = {
      'acct_bad': { status: 400, body: { error: { code: 'account_invalid', message: 'No such destination' } } },
      'acct_poor': { status: 400, body: { error: { code: 'balance_insufficient', message: 'Insufficient funds' } } },
      'acct_slow': { status: 503, body: { error: { message: 'Try again' } } },
      'acct_gone': 'network',
      'acct_odd': { status: 400, body: { error: { code: 'parameter_invalid_integer', message: 'Bad amount' } } },
    };
    const { f } = fakeFetch((c) => answers[new URLSearchParams(c.body).get('destination') as string] as { status: number; body: unknown });
    const s = stripeProvider({ secretKey: 'sk_test_x', fetch: f });
    const out = await s.send(Object.keys(answers).map((a, i) => item({ accountRef: a, idempotencyKey: `k${i}` })), '');
    assert.deepEqual(['k0', 'k1', 'k2', 'k3', 'k4'].map((k) => out.get(k)?.kind), ['failed', 'funding', 'uncertain', 'uncertain', 'failed']);
    const first = out.get('k0');
    assert.ok(first?.kind === 'failed' && first.contractorFixable);
    const last = out.get('k4');
    assert.ok(last?.kind === 'failed' && !last.contractorFixable);
  });

  test('lookup finds transfers by run and key across pages, including reversed ones', async () => {
    const { f, calls } = fakeFetch((c) =>
      c.url.includes('starting_after')
        ? { status: 200, body: { has_more: false, data: [{ id: 'tr_9', amount: 100, reversed: true, metadata: { idempotency_key: 'b' } }] } }
        : { status: 200, body: { has_more: true, data: [{ id: 'tr_8', amount: 100, metadata: { idempotency_key: 'a' } }, { id: 'tr_7', amount: 1, metadata: { idempotency_key: 'other' } }] } },
    );
    const s = stripeProvider({ secretKey: 'sk_test_x', fetch: f });
    const base = { batchKey: null, providerReference: null, providerBatchId: null };
    const out = await s.lookup([{ ...item({ idempotencyKey: 'a' }), ...base }, { ...item({ idempotencyKey: 'b' }), ...base }, { ...item({ idempotencyKey: 'c' }), ...base }]);
    assert.equal(out.get('a')?.kind, 'paid');
    assert.equal(out.get('b')?.kind, 'returned');
    assert.equal(out.has('c'), false, 'not found means Stripe has no record');
    assert.match(calls[1]?.url ?? '', /starting_after=tr_7/);
  });

  test('webhook signature: valid, tampered, and replayed too late', () => {
    const secret = 'whsec_test';
    const body = JSON.stringify({ id: 'evt_1', type: 'transfer.reversed', data: { object: { id: 'tr_1', amount: 4400, reversed: true, metadata: { idempotency_key: '2026-W50:C-1:1' } } } });
    const t = 1797800000;
    const sig = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
    const now = new Date(t * 1000 + 60_000);
    const ev = verifyStripeWebhook(body, `t=${t},v1=${sig}`, secret, { now });
    assert.ok(ev.kind === 'item' && ev.idempotencyKey === '2026-W50:C-1:1' && ev.outcome.kind === 'returned');
    assert.throws(() => verifyStripeWebhook(body.replace('4400', '9999'), `t=${t},v1=${sig}`, secret, { now }), WebhookError);
    assert.throws(() => verifyStripeWebhook(body, `t=${t},v1=${sig}`, secret, { now: new Date(t * 1000 + 3600_000) }), /too old/);
    assert.throws(() => verifyStripeWebhook(body, undefined, secret), WebhookError);
  });
});

describe('PayPal Payouts', () => {
  const token = { status: 200, body: { access_token: 'A21', expires_in: 32400 } };

  test('one batch per send: token once, sender_batch_id and item keys, amounts in dollars', async () => {
    const { f, calls } = fakeFetch((c) => (c.url.endsWith('/v1/oauth2/token') ? token : { status: 201, body: { batch_header: { payout_batch_id: 'PB-1', batch_status: 'PENDING' } } }));
    const p = paypalProvider({ clientId: 'id', clientSecret: 'secret', environment: 'sandbox', fetch: f });
    const out = await p.send([item({ accountRef: 'ava@example.com' }), item({ idempotencyKey: 'k2', accountRef: 'PAYERID42', amountCents: 10005 })], 'caspally-abc');
    assert.deepEqual(out.get('k2'), { kind: 'sent', providerBatchId: 'PB-1', providerStatus: 'PENDING' });
    await p.send([item({ idempotencyKey: 'k3' })], 'caspally-def');
    assert.equal(calls.filter((c) => c.url.endsWith('/oauth2/token')).length, 1, 'the token is reused');
    const post = calls[1] as Call;
    assert.equal(post.url, 'https://api-m.sandbox.paypal.com/v1/payments/payouts');
    assert.equal(post.headers['paypal-request-id'], 'caspally-abc');
    const body = JSON.parse(post.body);
    assert.equal(body.sender_batch_header.sender_batch_id, 'caspally-abc');
    assert.deepEqual(body.items.map((i: { recipient_type: string; amount: { value: string }; sender_item_id: string }) => [i.recipient_type, i.amount.value, i.sender_item_id]), [['EMAIL', '44.00', '2026-W50:C-1:1'], ['PAYPAL_ID', '100.05', 'k2']]);
  });

  test('a repeated batch id reads the original batch instead of paying again', async () => {
    const { f, calls } = fakeFetch((c) => {
      if (c.url.endsWith('/oauth2/token')) return token;
      if (c.method === 'POST') return { status: 400, body: { name: 'USER_BUSINESS_ERROR', details: [{ issue: 'SENDER_BATCH_ID_ALREADY_USED' }], links: [{ href: 'https://api-m.sandbox.paypal.com/v1/payments/payouts/PB-7', rel: 'self' }] } };
      return { status: 200, body: { total_page: 1, items: [{ payout_item_id: 'IT-1', transaction_status: 'SUCCESS', payout_item: { sender_item_id: '2026-W50:C-1:1' } }] } };
    });
    const p = paypalProvider({ clientId: 'id', clientSecret: 'secret', environment: 'live', fetch: f });
    const out = await p.send([item()], 'caspally-abc');
    assert.deepEqual(out.get('2026-W50:C-1:1'), { kind: 'paid', providerReference: 'IT-1', providerStatus: 'SUCCESS', providerBatchId: 'PB-7' });
    assert.equal(calls.filter((c) => c.method === 'POST' && c.url.endsWith('/payouts')).length, 1);
    assert.match(calls.at(-1)?.url ?? '', /api-m\.paypal\.com\/v1\/payments\/payouts\/PB-7/);
  });

  test('insufficient funds and no answer', async () => {
    const poor = fakeFetch((c) => (c.url.endsWith('/oauth2/token') ? token : { status: 422, body: { name: 'INSUFFICIENT_FUNDS', message: 'Sender does not have sufficient funds.' } }));
    assert.equal((await paypalProvider({ clientId: 'i', clientSecret: 's', environment: 'sandbox', fetch: poor.f }).send([item()], 'b')).get(item().idempotencyKey)?.kind, 'funding');
    const down = fakeFetch((c) => (c.url.endsWith('/oauth2/token') ? token : 'network'));
    assert.equal((await paypalProvider({ clientId: 'i', clientSecret: 's', environment: 'sandbox', fetch: down.f }).send([item()], 'b')).get(item().idempotencyKey)?.kind, 'uncertain');
  });

  test('item statuses map to Caspally outcomes', () => {
    const k = (s: string, err?: string) => itemOutcome({ transaction_status: s, ...(err ? { errors: { name: err, message: 'x' } } : {}) }).kind;
    assert.deepEqual(['SUCCESS', 'PENDING', 'ONHOLD', 'UNCLAIMED', 'RETURNED', 'REVERSED', 'FAILED', 'BLOCKED'].map((s) => k(s)), ['paid', 'sent', 'sent', 'unclaimed', 'returned', 'returned', 'failed', 'failed']);
    const f = itemOutcome({ transaction_status: 'FAILED', errors: { name: 'RECEIVER_UNREGISTERED', message: 'No account' } });
    assert.ok(f.kind === 'failed' && f.contractorFixable && f.code === 'RECEIVER_UNREGISTERED');
  });

  test('webhook signature is checked with the certificate, which must come from paypal.com', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
    const body = JSON.stringify({ id: 'WH-1', event_type: 'PAYMENT.PAYOUTS-ITEM.SUCCEEDED', resource: { payout_item_id: 'IT-1', transaction_status: 'SUCCESS', payout_batch_id: 'PB-1', payout_item: { sender_item_id: '2026-W50:C-1:1' } } });
    const headers = {
      'paypal-transmission-id': 'tx-1',
      'paypal-transmission-time': '2026-12-17T16:00:00Z',
      'paypal-cert-url': 'https://api-m.paypal.com/v1/notifications/certs/CERT-1',
      'paypal-auth-algo': 'SHA256withRSA',
      'paypal-transmission-sig': createSign('RSA-SHA256').update(`tx-1|2026-12-17T16:00:00Z|WEBHOOK-9|${crc32(Buffer.from(body))}`).sign(privateKey, 'base64'),
    };
    const opts = { fetchCert: async () => pem, certCache: new Map() };
    const ev = await verifyPayPalWebhook(body, headers, 'WEBHOOK-9', opts);
    assert.ok(ev.kind === 'item' && ev.outcome.kind === 'paid' && ev.idempotencyKey === '2026-W50:C-1:1');
    await assert.rejects(verifyPayPalWebhook(body, headers, 'OTHER-WEBHOOK', opts), /does not match/);
    await assert.rejects(verifyPayPalWebhook(body.replace('SUCCESS', 'FAILED'), headers, 'WEBHOOK-9', opts), /does not match/);
    await assert.rejects(verifyPayPalWebhook(body, { ...headers, 'paypal-cert-url': 'https://evil.example/cert' }, 'WEBHOOK-9', opts), /paypal\.com/);
    await assert.rejects(verifyPayPalWebhook(body, { ...headers, 'paypal-cert-url': 'https://paypal.com.evil.example/cert' }, 'WEBHOOK-9', opts), /paypal\.com/);
  });
});
