import { appendFileSync } from 'node:fs';
import type { ItemOutcome, PayoutProvider, Rail } from './types.ts';

/**
 * A stand-in provider for development and tests. No money moves. Accounts whose reference starts
 * with "fail" are refused; Stripe transfers are paid at once; PayPal items are accepted and become
 * paid on the next lookup, as with the real PayPal.
 */
export function devProvider(rail: Rail, opts: { logFile?: string; balanceCents?: number | null } = {}): PayoutProvider & { store: Map<string, ItemOutcome>; sends: number } {
  const store = new Map<string, ItemOutcome>();
  const self = {
    rail,
    maxBatch: rail === 'paypal' ? 15_000 : 500,
    store,
    sends: 0,
    async send(items: Parameters<PayoutProvider['send']>[0], batchKey: string) {
      const out = new Map<string, ItemOutcome>();
      for (const i of items) {
        const existing = store.get(i.idempotencyKey);
        if (existing) {
          out.set(i.idempotencyKey, existing);
          continue;
        }
        self.sends += 1;
        const ref = `${rail === 'paypal' ? 'DEVPP' : 'tr_dev'}_${self.sends}`;
        const o: ItemOutcome = i.accountRef.startsWith('fail')
          ? { kind: 'failed', code: rail === 'paypal' ? 'RECEIVER_UNREGISTERED' : 'account_invalid', reason: 'The development provider refuses accounts starting with "fail".', contractorFixable: true }
          : rail === 'stripe'
            ? { kind: 'paid', providerReference: ref }
            : { kind: 'sent', providerReference: ref, providerBatchId: `DEVBATCH_${batchKey.slice(-8)}` };
        store.set(i.idempotencyKey, o);
        out.set(i.idempotencyKey, o);
        if (opts.logFile) appendFileSync(opts.logFile, `${JSON.stringify({ at: new Date().toISOString(), rail, batchKey, ...i, outcome: o })}\n`);
      }
      return out;
    },
    async lookup(items: Parameters<PayoutProvider['lookup']>[0]) {
      const out = new Map<string, ItemOutcome>();
      for (const i of items) {
        const o = store.get(i.idempotencyKey);
        if (!o) continue;
        const next: ItemOutcome = o.kind === 'sent' ? { ...o, kind: 'paid', providerStatus: 'SUCCESS' } : o;
        store.set(i.idempotencyKey, next);
        out.set(i.idempotencyKey, next);
      }
      return out;
    },
    async availableCents() {
      return opts.balanceCents === undefined ? null : opts.balanceCents;
    },
  };
  return self;
}
