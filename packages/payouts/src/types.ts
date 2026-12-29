export type Rail = 'paypal' | 'stripe';

/** One payout attempt as the provider sees it. */
export interface SendItem {
  payoutId: string;
  attempt: number;
  /** `${payoutId}:${attempt}`. Sent to the provider so a repeated request can never pay twice. */
  idempotencyKey: string;
  runId: string;
  contractorId: string;
  /** PayPal: payer id or email. Stripe: connected account id (acct_…). Never bank details. */
  accountRef: string;
  amountCents: number;
}

/** What is known about an attempt after talking to the provider. */
export type ItemOutcome =
  | { kind: 'sent'; providerReference?: string; providerBatchId?: string; providerStatus?: string }
  | { kind: 'paid'; providerReference?: string; providerBatchId?: string; providerStatus?: string }
  | { kind: 'unclaimed'; providerReference?: string; providerBatchId?: string; providerStatus?: string }
  | { kind: 'returned'; providerReference?: string; providerStatus?: string; reason?: string }
  | { kind: 'failed'; code: string; reason: string; contractorFixable: boolean; providerReference?: string; providerStatus?: string }
  /** The provider's balance is too low. Nothing was sent; the payout waits for funding. */
  | { kind: 'funding'; reason: string }
  /** No answer (timeout, 5xx, rate limit). The same attempt is checked and, if needed, repeated later. */
  | { kind: 'uncertain'; reason: string };

export interface LookupItem extends SendItem {
  batchKey: string | null;
  providerReference: string | null;
  providerBatchId: string | null;
}

export interface PayoutProvider {
  rail: Rail;
  /** Most items one send() call takes. */
  maxBatch: number;
  /** Sends the items. batchKey is the PayPal sender_batch_id (unused by Stripe). Keyed by idempotency key. */
  send(items: SendItem[], batchKey: string): Promise<Map<string, ItemOutcome>>;
  /**
   * Asks the provider what happened to attempts whose result is unknown or pending. A missing key in
   * the result means the provider has no record of that attempt.
   */
  lookup(items: LookupItem[]): Promise<Map<string, ItemOutcome>>;
  /** Available USD balance in cents, or null when the provider will not say. */
  availableCents(): Promise<number | null>;
}

/** A verified webhook event, reduced to what Caspally acts on. */
export type ProviderEvent = { provider: Rail; eventId: string; type: string; payload: unknown } & (
  | { kind: 'item'; idempotencyKey: string; outcome: ItemOutcome }
  | { kind: 'account'; accountRef: string; usable: boolean; reason?: string }
  | { kind: 'ignored' }
);

export class WebhookError extends Error {}

/** fetch with a timeout; network failures surface as null so callers can treat them as "no answer". */
export async function call(doFetch: typeof fetch, url: string, init: RequestInit, timeoutMs = 20_000): Promise<{ status: number; json: unknown; text: string } | null> {
  try {
    const res = await doFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json, text };
  } catch {
    return null;
  }
}

export const usd = (cents: number) => (cents / 100).toFixed(2);
export const centsFromUsd = (value: string) => Math.round(Number(value) * 100);
