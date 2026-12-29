import { createVerify, X509Certificate, createPublicKey, type KeyObject } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { call, type ItemOutcome, type LookupItem, type PayoutProvider, type ProviderEvent, type SendItem, usd, WebhookError } from './types.ts';

/**
 * PayPal Payouts: one batch per rail and send, up to 15,000 items. The batch's sender_batch_id is
 * derived from the attempts in it, so repeating a send after a timeout repeats the same batch id and
 * PayPal refuses the duplicate instead of paying twice. Each item's sender_item_id is the attempt's key.
 */
export interface PayPalOptions {
  clientId: string;
  clientSecret: string;
  environment: 'sandbox' | 'live';
  fetch?: typeof fetch;
  now?: () => Date;
}

const BASES = { sandbox: 'https://api-m.sandbox.paypal.com', live: 'https://api-m.paypal.com' } as const;

/** Item errors the contractor fixes in their PayPal account. */
const ACCOUNT_ERRORS = new Set(['RECEIVER_UNREGISTERED', 'RECEIVER_ACCOUNT_LOCKED', 'RECEIVER_UNCONFIRMED', 'RECEIVER_COUNTRY_NOT_ALLOWED', 'RECEIVER_YOUTH_ACCOUNT', 'RECEIVABLE_LIMIT_EXCEEDED', 'RECEIVER_ACCOUNT_LIMITATION', 'REGULATORY_BLOCKED', 'RECEIVER_REFUSED', 'NON_HOLDING_CURRENCY', 'ACCOUNT_RESTRICTED', 'BLOCKED_PAYMENT']);

export function paypalProvider(opts: PayPalOptions): PayoutProvider {
  const doFetch = opts.fetch ?? fetch;
  const base = BASES[opts.environment];
  const now = opts.now ?? (() => new Date());
  let token: { value: string; expires: number } | null = null;

  async function auth(): Promise<string | null> {
    if (token && token.expires > now().getTime()) return token.value;
    const res = await call(doFetch, `${base}/v1/oauth2/token`, {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
    });
    if (!res || res.status !== 200) return null;
    const body = res.json as { access_token: string; expires_in: number };
    token = { value: body.access_token, expires: now().getTime() + Math.max(0, body.expires_in - 120) * 1000 };
    return token.value;
  }

  const authed = async (path: string, init: RequestInit) => {
    const t = await auth();
    if (!t) return null;
    return call(doFetch, path.startsWith('http') ? path : `${base}${path}`, { ...init, headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json', ...(init.headers as Record<string, string> | undefined) } });
  };

  function batchBody(items: SendItem[], batchKey: string) {
    return JSON.stringify({
      sender_batch_header: {
        sender_batch_id: batchKey,
        email_subject: 'You have a payment from Caspally',
        email_message: 'Your Caspally payment has been sent. See the itemized lines in Caspally.',
      },
      items: items.map((i) => ({
        recipient_type: i.accountRef.includes('@') ? 'EMAIL' : 'PAYPAL_ID',
        receiver: i.accountRef,
        amount: { value: usd(i.amountCents), currency: 'USD' },
        sender_item_id: i.idempotencyKey,
        note: `Caspally payment for run ${i.runId}`,
      })),
    });
  }

  /** Reads a batch's items (all pages) and maps them by sender_item_id. */
  async function readBatch(batchId: string): Promise<Map<string, ItemOutcome> | null> {
    const out = new Map<string, ItemOutcome>();
    for (let page = 1; page <= 20; page++) {
      const res = await authed(`/v1/payments/payouts/${encodeURIComponent(batchId)}?page=${page}&page_size=1000&total_required=true`, { method: 'GET' });
      if (!res || res.status !== 200) return null;
      const body = res.json as { items?: PayPalItem[]; total_page?: number };
      for (const it of body.items ?? []) {
        const key = it.payout_item?.sender_item_id;
        if (key) out.set(key, itemOutcome(it, batchId));
      }
      if (!body.total_page || page >= body.total_page) break;
    }
    return out;
  }

  async function post(items: SendItem[], batchKey: string): Promise<Map<string, ItemOutcome>> {
    const all = (o: ItemOutcome) => new Map(items.map((i) => [i.idempotencyKey, o]));
    const res = await authed('/v1/payments/payouts', { method: 'POST', headers: { 'paypal-request-id': batchKey }, body: batchBody(items, batchKey) });
    if (!res) return all({ kind: 'uncertain', reason: 'No answer from PayPal.' });
    if (res.status === 201 || res.status === 200) {
      const batchId = (res.json as { batch_header?: { payout_batch_id?: string; batch_status?: string } }).batch_header?.payout_batch_id;
      return all({ kind: 'sent', ...(batchId ? { providerBatchId: batchId } : {}), providerStatus: 'PENDING' });
    }
    const err = (res.json ?? {}) as { name?: string; message?: string; details?: Array<{ issue?: string }>; links?: Array<{ href: string; rel?: string }> };
    const issues = [err.name, ...(err.details ?? []).map((d) => d.issue)].filter(Boolean) as string[];
    if (issues.some((i) => /SENDER_BATCH_ID_ALREADY_USED|DUPLICATE_REQUEST_ID/.test(i))) {
      // This exact batch was already accepted: read what happened to it instead of sending again.
      const link = err.links?.find((l) => /\/v1\/payments\/payouts\/[^/?]+/.test(l.href));
      const batchId = link?.href.match(/\/v1\/payments\/payouts\/([^/?]+)/)?.[1];
      const found = batchId ? await readBatch(batchId) : null;
      if (found) return found;
      return all({ kind: 'uncertain', reason: 'PayPal says this batch was already sent, but did not say where to find it. Check it in PayPal before retrying.' });
    }
    if (issues.includes('INSUFFICIENT_FUNDS')) return all({ kind: 'funding', reason: 'The PayPal balance is too low.' });
    if (res.status === 429 || res.status >= 500) return all({ kind: 'uncertain', reason: `PayPal ${res.status}: ${err.message ?? ''}`.trim() });
    return all({ kind: 'failed', code: issues[0] ?? `http_${res.status}`, reason: (err.message ?? res.text).slice(0, 300), contractorFixable: false });
  }

  return {
    rail: 'paypal',
    maxBatch: 15_000,
    send: post,
    async lookup(items) {
      const out = new Map<string, ItemOutcome>();
      // Batches PayPal acknowledged: read them. Batches with no known PayPal id: repeat the identical
      // request; PayPal either accepts it (it never arrived) or points at the original.
      const byBatchId = new Map<string, LookupItem[]>();
      const byBatchKey = new Map<string, LookupItem[]>();
      for (const i of items) {
        if (i.providerBatchId) byBatchId.set(i.providerBatchId, [...(byBatchId.get(i.providerBatchId) ?? []), i]);
        else if (i.batchKey) byBatchKey.set(i.batchKey, [...(byBatchKey.get(i.batchKey) ?? []), i]);
      }
      for (const [batchId, group] of byBatchId) {
        const found = await readBatch(batchId);
        if (!found) for (const i of group) out.set(i.idempotencyKey, { kind: 'uncertain', reason: 'No answer from PayPal.' });
        else for (const i of group) { const o = found.get(i.idempotencyKey); if (o) out.set(i.idempotencyKey, o); }
      }
      for (const [batchKey, group] of byBatchKey) for (const [k, o] of await post(group, batchKey)) out.set(k, o);
      return out;
    },
    async availableCents() {
      const res = await authed('/v1/reporting/balances?currency_code=USD', { method: 'GET' });
      if (!res || res.status !== 200) return null;
      const b = (res.json as { balances?: Array<{ currency: string; available_balance?: { value: string } }> }).balances?.find((x) => x.currency === 'USD');
      return b?.available_balance ? Math.round(Number(b.available_balance.value) * 100) : 0;
    },
  };
}

interface PayPalItem {
  payout_item_id?: string;
  transaction_status?: string;
  payout_batch_id?: string;
  payout_item?: { sender_item_id?: string };
  errors?: { name?: string; message?: string };
}

/** PayPal item status → Caspally outcome. */
export function itemOutcome(it: PayPalItem, batchId?: string): ItemOutcome {
  const status = (it.transaction_status ?? 'PENDING').toUpperCase();
  const ref = { ...(it.payout_item_id ? { providerReference: it.payout_item_id } : {}), providerStatus: status };
  const bid = batchId ?? it.payout_batch_id;
  switch (status) {
    case 'SUCCESS':
      return { kind: 'paid', ...ref, ...(bid ? { providerBatchId: bid } : {}) };
    case 'UNCLAIMED':
      return { kind: 'unclaimed', ...ref, ...(bid ? { providerBatchId: bid } : {}) };
    case 'RETURNED':
    case 'REFUNDED':
    case 'REVERSED':
      return { kind: 'returned', ...ref, reason: status === 'RETURNED' ? 'The payment was not claimed within 30 days and PayPal returned it.' : `PayPal ${status.toLowerCase()} the payment.` };
    case 'FAILED':
    case 'BLOCKED':
    case 'DENIED':
    case 'CANCELED': {
      const code = it.errors?.name ?? status;
      return { kind: 'failed', code, reason: (it.errors?.message ?? `PayPal marked the payment ${status.toLowerCase()}.`).slice(0, 300), contractorFixable: ACCOUNT_ERRORS.has(code) || status === 'BLOCKED', ...ref };
    }
    default: // PENDING, ONHOLD, NEW
      return { kind: 'sent', ...ref, ...(bid ? { providerBatchId: bid } : {}) };
  }
}

/**
 * Verifies a PayPal webhook locally: the signature is SHA256withRSA over
 * "transmission id|transmission time|webhook id|crc32(body)", checked with PayPal's certificate. The
 * certificate is only fetched from a paypal.com address over HTTPS. This keeps the PayPal API
 * credentials out of the webhook receiver.
 */
export async function verifyPayPalWebhook(
  rawBody: string,
  headers: Record<string, string | string[] | undefined>,
  webhookId: string,
  opts: { fetchCert?: (url: string) => Promise<string>; certCache?: Map<string, KeyObject> } = {},
): Promise<ProviderEvent> {
  const h = (name: string) => {
    const v = headers[name];
    return Array.isArray(v) ? v[0] : v;
  };
  const transmissionId = h('paypal-transmission-id');
  const transmissionTime = h('paypal-transmission-time');
  const sig = h('paypal-transmission-sig');
  const certUrl = h('paypal-cert-url');
  const algo = h('paypal-auth-algo');
  if (!transmissionId || !transmissionTime || !sig || !certUrl) throw new WebhookError('Missing PayPal signature headers.');
  if (algo && algo !== 'SHA256withRSA') throw new WebhookError(`Unsupported PayPal signature algorithm ${algo}.`);
  let url: URL;
  try {
    url = new URL(certUrl);
  } catch {
    throw new WebhookError('Bad PayPal certificate address.');
  }
  if (url.protocol !== 'https:' || !(url.hostname === 'paypal.com' || url.hostname.endsWith('.paypal.com'))) throw new WebhookError('The PayPal certificate must come from paypal.com.');
  const cache = opts.certCache ?? defaultCertCache;
  let key = cache.get(url.href);
  if (!key) {
    const pem = await (opts.fetchCert ?? defaultFetchCert)(url.href);
    key = pem.includes('BEGIN CERTIFICATE') ? new X509Certificate(pem).publicKey : createPublicKey(pem);
    cache.set(url.href, key);
  }
  const message = `${transmissionId}|${transmissionTime}|${webhookId}|${crc32(Buffer.from(rawBody, 'utf8'))}`;
  const ok = createVerify('RSA-SHA256').update(message).verify(key, sig, 'base64');
  if (!ok) throw new WebhookError('PayPal signature does not match.');
  return paypalEvent(JSON.parse(rawBody));
}

const defaultCertCache = new Map<string, KeyObject>();
async function defaultFetchCert(url: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new WebhookError(`Could not fetch the PayPal certificate (${res.status}).`);
  return res.text();
}

export function paypalEvent(e: { id: string; event_type: string; resource?: PayPalItem }): ProviderEvent {
  const base = { provider: 'paypal' as const, eventId: e.id, type: e.event_type, payload: e };
  if (e.event_type.startsWith('PAYMENT.PAYOUTS-ITEM.') && e.resource?.payout_item?.sender_item_id) {
    return { ...base, kind: 'item', idempotencyKey: e.resource.payout_item.sender_item_id, outcome: itemOutcome(e.resource) };
  }
  return { ...base, kind: 'ignored' };
}
