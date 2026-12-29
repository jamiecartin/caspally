import { createHmac, timingSafeEqual } from 'node:crypto';
import { stripeAccountUsable, type StripeAccount } from './onboarding.ts';
import { call, type ItemOutcome, type LookupItem, type PayoutProvider, type ProviderEvent, type SendItem, WebhookError } from './types.ts';

/**
 * Stripe Connect: one transfer per payout from Caspally's platform balance to the contractor's
 * connected account. The Idempotency-Key header is the attempt's key; the transfer also carries it in
 * metadata so an attempt can be found again after Stripe's 24-hour idempotency window.
 */
export interface StripeOptions {
  secretKey: string;
  /** Pinned so a Stripe-side default change cannot alter responses. */
  apiVersion?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Transfers sent at once. Stripe's live limit is 100 requests a second. */
  concurrency?: number;
}

const API_VERSION = '2024-06-20';

/** Stripe error codes that the contractor fixes by repairing their connected account. */
const ACCOUNT_CODES = new Set(['account_invalid', 'resource_missing', 'account_closed', 'transfers_not_allowed', 'payouts_not_allowed', 'account_country_invalid_address', 'insufficient_capabilities_for_transfer']);

export function stripeProvider(opts: StripeOptions): PayoutProvider {
  if (!/^(sk|rk)_(test|live)_/.test(opts.secretKey)) throw new Error('The Stripe key must be a secret or restricted key (sk_… or rk_…).');
  const doFetch = opts.fetch ?? fetch;
  const base = opts.baseUrl ?? 'https://api.stripe.com';
  const headers = (extra: Record<string, string> = {}) => ({
    authorization: `Bearer ${opts.secretKey}`,
    'stripe-version': opts.apiVersion ?? API_VERSION,
    ...extra,
  });

  async function transfer(item: SendItem): Promise<ItemOutcome> {
    const form = new URLSearchParams({
      amount: String(item.amountCents),
      currency: 'usd',
      destination: item.accountRef,
      transfer_group: item.runId,
      description: `Caspally payment for run ${item.runId}`,
      'metadata[payout_id]': item.payoutId,
      'metadata[idempotency_key]': item.idempotencyKey,
      'metadata[contractor_id]': item.contractorId,
    });
    const res = await call(doFetch, `${base}/v1/transfers`, {
      method: 'POST',
      headers: headers({ 'content-type': 'application/x-www-form-urlencoded', 'idempotency-key': item.idempotencyKey }),
      body: form.toString(),
    });
    return outcomeOf(res);
  }

  return {
    rail: 'stripe',
    maxBatch: 500,
    async send(items) {
      const out = new Map<string, ItemOutcome>();
      const queue = [...items];
      const workers = Array.from({ length: Math.min(opts.concurrency ?? 8, queue.length) }, async () => {
        for (let item = queue.shift(); item; item = queue.shift()) out.set(item.idempotencyKey, await transfer(item));
      });
      await Promise.all(workers);
      return out;
    },
    async lookup(items) {
      // Transfers are listed by run (transfer_group) and matched on the idempotency key in metadata.
      const out = new Map<string, ItemOutcome>();
      const wanted = new Set(items.map((i) => i.idempotencyKey));
      for (const runId of new Set(items.map((i) => i.runId))) {
        let after: string | undefined;
        for (let page = 0; page < 200; page++) {
          const q = new URLSearchParams({ transfer_group: runId, limit: '100', ...(after ? { starting_after: after } : {}) });
          const res = await call(doFetch, `${base}/v1/transfers?${q}`, { method: 'GET', headers: headers() });
          if (!res || res.status !== 200) {
            // No answer: report nothing for this run, so the attempts stay unresolved and are checked again.
            for (const i of items) if (i.runId === runId) out.delete(i.idempotencyKey);
            break;
          }
          const body = res.json as { data: StripeTransfer[]; has_more: boolean };
          for (const t of body.data) {
            const key = t.metadata?.idempotency_key;
            if (key && wanted.has(key)) out.set(key, transferOutcome(t));
          }
          if (!body.has_more || !body.data.length) break;
          after = body.data[body.data.length - 1]?.id;
        }
      }
      return out;
    },
    async availableCents() {
      const res = await call(doFetch, `${base}/v1/balance`, { method: 'GET', headers: headers() });
      if (!res || res.status !== 200) return null;
      const usd = (res.json as { available?: Array<{ currency: string; amount: number }> }).available?.find((b) => b.currency === 'usd');
      return usd ? usd.amount : 0;
    },
  };
}

interface StripeTransfer {
  id: string;
  amount: number;
  amount_reversed?: number;
  reversed?: boolean;
  metadata?: Record<string, string>;
}

function transferOutcome(t: StripeTransfer): ItemOutcome {
  if (t.reversed || (t.amount_reversed ?? 0) > 0) return { kind: 'returned', providerReference: t.id, providerStatus: 'reversed', reason: 'Stripe reversed the transfer.' };
  // A transfer lands in the connected account's balance at once; Stripe then pays it out to their bank.
  return { kind: 'paid', providerReference: t.id, providerStatus: 'transferred' };
}

function outcomeOf(res: Awaited<ReturnType<typeof call>>): ItemOutcome {
  if (!res) return { kind: 'uncertain', reason: 'No answer from Stripe.' };
  if (res.status === 200) return transferOutcome(res.json as StripeTransfer);
  const err = (res.json as { error?: { code?: string; message?: string; type?: string } } | null)?.error ?? {};
  const code = err.code ?? `http_${res.status}`;
  const reason = (err.message ?? res.text).slice(0, 300);
  if (res.status === 429 || res.status >= 500 || code === 'idempotency_key_in_use' || code === 'lock_timeout') return { kind: 'uncertain', reason: `Stripe ${res.status}: ${reason}` };
  if (code === 'balance_insufficient') return { kind: 'funding', reason: 'The Stripe platform balance is too low.' };
  return { kind: 'failed', code, reason, contractorFixable: ACCOUNT_CODES.has(code) };
}

/**
 * Checks the Stripe-Signature header (HMAC-SHA256 of "timestamp.body" with the endpoint secret) and
 * returns the event. Events older than the tolerance are refused so a captured request cannot be replayed.
 */
export function verifyStripeWebhook(rawBody: string, signatureHeader: string | undefined, secret: string, opts: { now?: Date; toleranceSeconds?: number } = {}): ProviderEvent {
  if (!signatureHeader) throw new WebhookError('Missing Stripe-Signature header.');
  const parts = signatureHeader.split(',').map((p) => p.trim().split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  const sigs = parts.filter(([k]) => k === 'v1').map(([, v]) => v ?? '');
  if (!t || !sigs.length) throw new WebhookError('Malformed Stripe-Signature header.');
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`, 'utf8').digest();
  const ok = sigs.some((s) => {
    const got = Buffer.from(s, 'hex');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
  if (!ok) throw new WebhookError('Stripe signature does not match.');
  const age = Math.abs((opts.now ?? new Date()).getTime() / 1000 - Number(t));
  if (!(age <= (opts.toleranceSeconds ?? 300))) throw new WebhookError('Stripe event is too old.');
  return stripeEvent(JSON.parse(rawBody));
}

export function stripeEvent(e: { id: string; type: string; account?: string; data: { object: Record<string, unknown> } }): ProviderEvent {
  const base = { provider: 'stripe' as const, eventId: e.id, type: e.type, payload: e };
  const obj = e.data.object;
  if (e.type === 'transfer.created' || e.type === 'transfer.reversed' || e.type === 'transfer.updated') {
    const t = obj as unknown as StripeTransfer;
    const key = t.metadata?.idempotency_key;
    if (!key) return { ...base, kind: 'ignored' };
    return { ...base, kind: 'item', idempotencyKey: key, outcome: transferOutcome(t) };
  }
  if (e.type === 'account.updated') {
    const a = obj as unknown as StripeAccount;
    const { usable, reason } = stripeAccountUsable(a);
    return { ...base, kind: 'account', accountRef: a.id, usable, ...(reason ? { reason } : {}) };
  }
  return { ...base, kind: 'ignored' };
}
