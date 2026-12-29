import { createHash } from 'node:crypto';
import type { Db, Queryable } from '@caspally/db';
import { notify, staffFor, type NewNotification } from '@caspally/notify';
import { formatUsd } from '@caspally/pay-engine';
import { audit, getSettings, PayRunError, type Actor } from '@caspally/payrun';
import { attachPendingStripeAccount } from './accounts.ts';
import type { ItemOutcome, LookupItem, PayoutProvider, ProviderEvent, Rail, SendItem } from './types.ts';

/**
 * The payout service. Only this module talks to PayPal and Stripe, and only for payouts of runs
 * approved in live mode.
 *
 * Safety rules:
 * - An attempt is written to the database (status "sending") before the provider is called, so a
 *   crash mid-send leaves a record that is checked with the provider before anything is resent.
 * - A new attempt (new idempotency key) is only made after the previous one definitely failed or was
 *   refused for funding. An attempt with no answer is repeated with the same key, which the provider
 *   treats as the same request.
 * - Status only moves forward: sending → sent → unclaimed → paid → returned, or → failed.
 */

export type Providers = Partial<Record<Rail, PayoutProvider>>;

export interface PassOutcome {
  paused: boolean;
  checked: number;
  sent: number;
  paid: number;
  unclaimed: number;
  failed: number;
  returned: number;
  waiting: number;
  notes: string[];
}

const RANK: Record<string, number> = { queued: -1, sending: 0, sent: 1, unclaimed: 2, paid: 3, failed: 3, returned: 4 };
const MOVABLE = new Set(['sending', 'sent', 'unclaimed', 'paid']);
const railName = (r: Rail) => (r === 'paypal' ? 'PayPal' : 'Stripe');
const blank = (paused = false): PassOutcome => ({ paused, checked: 0, sent: 0, paid: 0, unclaimed: 0, failed: 0, returned: 0, waiting: 0, notes: [] });

interface Change {
  kind: 'sent' | 'paid' | 'unclaimed' | 'failed' | 'returned' | 'funding';
  payoutId: string;
  runId: string;
  contractorId: string;
  rail: Rail;
  amountCents: number;
  code?: string;
  reason?: string;
  fixable?: boolean;
}

/** The PayPal sender_batch_id for a set of attempts: the same attempts always give the same id. */
export function batchKeyFor(keys: string[]): string {
  return `caspally-${createHash('sha256').update([...keys].sort().join('\n')).digest('hex').slice(0, 40)}`;
}

/**
 * Applies one provider answer to an attempt and, when it is the payout's latest attempt, to the
 * payout. Returns what changed, for notifications, or null when nothing did.
 */
export async function recordOutcome(tx: Queryable, payoutId: string, attempt: number, o: ItemOutcome, now: Date = new Date()): Promise<Change | null> {
  const p = (await tx.query<{ status: string; attempts: number; run_id: string; contractor_id: string; amount_cents: string; rail: Rail }>(
    `SELECT status, attempts, run_id, contractor_id, amount_cents, rail FROM payouts WHERE id = $1 FOR UPDATE`,
    [payoutId],
  )).rows[0];
  if (!p) return null;
  const base = { payoutId, runId: p.run_id, contractorId: p.contractor_id, rail: p.rail, amountCents: Number(p.amount_cents) };

  if (o.kind === 'uncertain') {
    await tx.query(`UPDATE payout_attempts SET provider_status = COALESCE(provider_status, 'no answer'), failure_reason = $3 WHERE payout_id = $1 AND attempt = $2 AND outcome IS NULL`, [payoutId, attempt, o.reason]);
    return null;
  }
  if (o.kind === 'funding') {
    // Nothing was sent. The attempt is closed and the payout waits for the balance to be topped up.
    await tx.query(`UPDATE payout_attempts SET outcome = 'failed', failure_code = 'insufficient_funds', failure_reason = $3, finished_at = $4 WHERE payout_id = $1 AND attempt = $2 AND outcome IS NULL`, [payoutId, attempt, o.reason, now]);
    if (attempt === p.attempts && p.status === 'sending') {
      await tx.query(`UPDATE payouts SET status = 'queued', updated_at = $2 WHERE id = $1`, [payoutId, now]);
      return { ...base, kind: 'funding', reason: o.reason };
    }
    return null;
  }

  const terminal = o.kind === 'paid' || o.kind === 'failed' || o.kind === 'returned';
  const code = o.kind === 'failed' ? o.code : o.kind === 'returned' ? 'returned' : null;
  const reason = o.kind === 'failed' ? o.reason : o.kind === 'returned' ? (o.reason ?? 'The provider returned the payment.') : null;
  await tx.query(
    `UPDATE payout_attempts SET
       outcome = CASE WHEN outcome IS NULL OR $3 = 'returned' OR (outcome IN ('sent', 'unclaimed') AND $3 IN ('unclaimed', 'paid', 'failed')) THEN $3 ELSE outcome END,
       provider_reference = COALESCE($4, provider_reference),
       provider_batch_id = COALESCE($5, provider_batch_id),
       provider_status = COALESCE($6, provider_status),
       failure_code = COALESCE($7, failure_code),
       failure_reason = COALESCE($8, failure_reason),
       finished_at = CASE WHEN $9 THEN COALESCE(finished_at, $10) ELSE finished_at END
     WHERE payout_id = $1 AND attempt = $2`,
    [payoutId, attempt, o.kind, o.providerReference ?? null, 'providerBatchId' in o ? (o.providerBatchId ?? null) : null, o.providerStatus ?? null, code, reason, terminal, now],
  );
  if (attempt !== p.attempts) return null; // an older attempt; the payout has moved on
  if (!MOVABLE.has(p.status) || (RANK[o.kind] as number) <= (RANK[p.status] as number)) return null;

  await tx.query(
    `UPDATE payouts SET status = $2, updated_at = $6,
       provider_reference = COALESCE($3, provider_reference),
       sent_at = CASE WHEN $2 IN ('sent', 'unclaimed', 'paid') THEN COALESCE(sent_at, $6) ELSE sent_at END,
       paid_at = CASE WHEN $2 = 'paid' THEN $6 ELSE paid_at END,
       failed_at = CASE WHEN $2 IN ('failed', 'returned') THEN $6 ELSE failed_at END,
       failure_code = CASE WHEN $2 IN ('failed', 'returned') THEN $4 ELSE failure_code END,
       failure_reason = CASE WHEN $2 IN ('failed', 'returned') THEN $5 ELSE failure_reason END
     WHERE id = $1`,
    [payoutId, o.kind, o.providerReference ?? null, code, reason, now],
  );
  return { ...base, kind: o.kind, ...(code ? { code } : {}), ...(reason ? { reason } : {}), ...(o.kind === 'failed' ? { fixable: o.contractorFixable } : {}) };
}

/** Moves live runs along: paying once anything has gone out, paid once every payout is paid or held. */
async function refreshRuns(tx: Queryable, runIds: string[]): Promise<void> {
  if (!runIds.length) return;
  await tx.query(
    `UPDATE pay_runs r SET status = CASE
        WHEN NOT EXISTS (SELECT 1 FROM payouts p WHERE p.run_id = r.id AND p.status NOT IN ('paid', 'held', 'manual')) THEN 'paid'
        WHEN EXISTS (SELECT 1 FROM payouts p WHERE p.run_id = r.id AND p.status NOT IN ('queued', 'held', 'manual')) THEN 'paying'
        ELSE r.status END
     WHERE r.id = ANY($1) AND r.payout_mode = 'live' AND r.status IN ('approved', 'paying', 'paid')`,
    [runIds],
  );
}

/** Tells contractors what happened to their payment and gives finance one summary per run. */
async function announce(tx: Queryable, changes: Change[], now: Date): Promise<void> {
  if (!changes.length) return;
  const items: NewNotification[] = [];
  for (const c of changes) {
    const amount = formatUsd(c.amountCents);
    const rail = railName(c.rail);
    if (c.kind === 'paid') {
      items.push({
        recipient: { type: 'contractor', id: c.contractorId },
        kind: 'payment_sent',
        title: `Your payment of ${amount} has been sent`,
        body: c.rail === 'stripe' ? `${amount} for run ${c.runId} is in your Stripe account. Stripe pays it to your bank on your usual Stripe payout schedule.` : `${amount} for run ${c.runId} is in your PayPal account.`,
        link: '#pay',
        dedupeKey: `sent:${c.payoutId}`,
      });
    } else if (c.kind === 'unclaimed') {
      items.push({
        recipient: { type: 'contractor', id: c.contractorId },
        kind: 'payment_problem',
        title: `Claim your payment of ${amount} in PayPal`,
        body: `PayPal is holding ${amount} for run ${c.runId} because it could not find a PayPal account for your payout address. Sign up or confirm your PayPal account with that address within 30 days, or PayPal returns the money and it is resent after you update your payout account.`,
        link: '#pay',
        dedupeKey: `unclaimed:${c.payoutId}`,
      });
    } else if (c.kind === 'failed' || c.kind === 'returned') {
      // Contractors see the reason only when they can fix it; otherwise that finance is on it.
      const fix = c.fixable || c.kind === 'returned';
      items.push({
        recipient: { type: 'contractor', id: c.contractorId },
        kind: 'payment_problem',
        title: `Your payment of ${amount} could not be delivered`,
        body: fix
          ? `${rail} could not deliver ${amount} for run ${c.runId} to your account. Check that your ${rail} account is verified and can receive payments, then update your payout account in Caspally. Nothing is lost: finance resends it once the account is fixed.`
          : `There was a problem sending ${amount} for run ${c.runId}. Finance has been told and will resend it. Nothing is lost.`,
        link: '#pay',
        dedupeKey: `problem:${c.payoutId}:${c.kind}:${now.toISOString().slice(0, 10)}`,
      });
    }
  }
  // One message per run and problem type for finance, however many contractors are affected.
  const finance = await staffFor(tx, { roles: ['finance'] });
  const groups = new Map<string, Change[]>();
  for (const c of changes) if (c.kind === 'failed' || c.kind === 'returned' || c.kind === 'funding') groups.set(`${c.runId}|${c.kind}|${c.rail}`, [...(groups.get(`${c.runId}|${c.kind}|${c.rail}`) ?? []), c]);
  for (const [key, group] of groups) {
    const [runId, kind, rail] = key.split('|') as [string, Change['kind'], Rail];
    const cents = group.reduce((s, c) => s + c.amountCents, 0);
    const title =
      kind === 'funding'
        ? `${railName(rail)} balance too low for run ${runId}`
        : `${group.length} ${railName(rail)} payout${group.length === 1 ? '' : 's'} ${kind === 'failed' ? 'failed' : 'returned'} in run ${runId}`;
    const body =
      kind === 'funding'
        ? `${group.length} payout${group.length === 1 ? '' : 's'} (${formatUsd(cents)}) are waiting because the ${railName(rail)} balance is too low. Top it up; sending resumes automatically.`
        : `${formatUsd(cents)} in total. Open the run's payouts to retry each one once the account is fixed, or carry it over so the run can close.`;
    for (const r of finance) items.push({ recipient: r, kind: 'payout_issue', title, body, link: `#run/${runId}`, dedupeKey: `payout-issue:${key}:${now.toISOString().slice(0, 13)}` });
  }
  await notify(tx, items);
}

const caspally = (out: PassOutcome, changes: Array<Change | null>) => {
  for (const c of changes) {
    if (!c) continue;
    if (c.kind === 'funding') out.waiting += 1;
    else out[c.kind] += 1;
  }
};

/**
 * Sends every queued payout whose release time has passed. Checks each contractor again right
 * before sending (payout account, tax form, blocked country) and each provider's balance.
 */
export async function sendDue(db: Db, providers: Providers, opts: { now?: Date; limit?: number } = {}): Promise<PassOutcome> {
  const now = opts.now ?? new Date();
  const settings = await getSettings(db);
  if (settings.payoutsPaused) return blank(true);
  const out = blank();

  const due = (await db.query<{ id: string; run_id: string; contractor_id: string; amount_cents: string; attempts: number; payout_rail: Rail | null; payout_account_ref: string | null; payout_verified_at: Date | null; tax_form_received_at: Date | null; country_code: string }>(
    `SELECT p.id, p.run_id, p.contractor_id, p.amount_cents, p.attempts, c.payout_rail, c.payout_account_ref, c.payout_verified_at, c.tax_form_received_at, c.country_code
     FROM payouts p JOIN contractors c ON c.id = p.contractor_id JOIN pay_runs r ON r.id = p.run_id
     WHERE p.status = 'queued' AND p.release_at <= $1 AND r.payout_mode = 'live'
     ORDER BY p.release_at, p.id LIMIT $2`,
    [now, opts.limit ?? 2000],
  )).rows;
  out.checked = due.length;
  if (!due.length) return out;

  // Contractors who can no longer be paid fail now, with a reason they (or finance) can act on.
  const blocked = new Set(settings.blockedCountries.map((c) => c.toUpperCase()));
  const refuse: Array<{ id: string; code: string; reason: string; fixable: boolean }> = [];
  const ready = new Map<Rail, typeof due>();
  for (const d of due) {
    if (blocked.has(d.country_code.toUpperCase())) refuse.push({ id: d.id, code: 'blocked_country', reason: `Caspally does not pay to ${d.country_code}.`, fixable: false });
    else if (!d.payout_rail || !d.payout_account_ref) refuse.push({ id: d.id, code: 'no_payout_account', reason: 'No payout account is connected.', fixable: true });
    else if (!d.payout_verified_at) refuse.push({ id: d.id, code: 'payout_account_unverified', reason: 'The payout account is not verified.', fixable: true });
    else if (!d.tax_form_received_at) refuse.push({ id: d.id, code: 'tax_form_missing', reason: 'The tax form is missing.', fixable: true });
    else ready.set(d.payout_rail, [...(ready.get(d.payout_rail) ?? []), d]);
  }
  if (refuse.length) {
    await db.transaction(async (tx) => {
      const changes: Change[] = [];
      for (const r of refuse) {
        const row = (await tx.query<{ run_id: string; contractor_id: string; amount_cents: string; rail: Rail }>(
          `UPDATE payouts SET status = 'failed', failure_code = $2, failure_reason = $3, failed_at = $4, updated_at = $4 WHERE id = $1 AND status = 'queued' RETURNING run_id, contractor_id, amount_cents, rail`,
          [r.id, r.code, r.reason, now],
        )).rows[0];
        if (row) changes.push({ kind: 'failed', payoutId: r.id, runId: row.run_id, contractorId: row.contractor_id, rail: row.rail, amountCents: Number(row.amount_cents), code: r.code, reason: r.reason, fixable: r.fixable });
      }
      caspally(out, changes);
      await announce(tx, changes, now);
      await refreshRuns(tx, [...new Set(changes.map((c) => c.runId))]);
    });
  }

  for (const [rail, rows] of ready) {
    const provider = providers[rail];
    if (!provider) {
      out.notes.push(`${rows.length} ${railName(rail)} payout${rows.length === 1 ? '' : 's'} waiting: ${railName(rail)} is not set up in the payout service.`);
      out.waiting += rows.length;
      continue;
    }
    // Funding: send what the balance covers, oldest first; the rest wait and finance is told.
    let take = rows;
    const balance = await provider.availableCents();
    if (balance !== null) {
      let left = balance;
      take = [];
      for (const r of rows) {
        const cents = Number(r.amount_cents);
        if (cents <= left) {
          take.push(r);
          left -= cents;
        }
      }
      const short = rows.filter((r) => !take.includes(r));
      if (short.length) {
        out.waiting += short.length;
        out.notes.push(`${short.length} ${railName(rail)} payout${short.length === 1 ? '' : 's'} waiting for the balance to be topped up.`);
        await db.transaction(async (tx) =>
          announce(tx, short.map((r) => ({ kind: 'funding', payoutId: r.id, runId: r.run_id, contractorId: r.contractor_id, rail, amountCents: Number(r.amount_cents) })), now),
        );
      }
    }
    if (!take.length) continue;

    // Claim: write the attempts before calling the provider.
    const claimed = await db.transaction(async (tx) => {
      const got = (await tx.query<{ id: string; attempts: number; run_id: string; contractor_id: string; amount_cents: string }>(
        `UPDATE payouts p SET status = 'sending', attempts = p.attempts + 1, rail = x.rail, updated_at = $2
         FROM jsonb_to_recordset($1::jsonb) AS x(id text, rail text)
         WHERE p.id = x.id AND p.status = 'queued'
         RETURNING p.id, p.attempts, p.run_id, p.contractor_id, p.amount_cents`,
        [JSON.stringify(take.map((r) => ({ id: r.id, rail }))), now],
      )).rows;
      const account = new Map(take.map((r) => [r.id, r.payout_account_ref as string]));
      const items: SendItem[] = got
        .map((g) => ({ payoutId: g.id, attempt: g.attempts, idempotencyKey: `${g.id}:${g.attempts}`, runId: g.run_id, contractorId: g.contractor_id, accountRef: account.get(g.id) as string, amountCents: Number(g.amount_cents) }))
        .sort((a, b) => a.payoutId.localeCompare(b.payoutId));
      const chunks: Array<{ batchKey: string; items: SendItem[] }> = [];
      for (let i = 0; i < items.length; i += provider.maxBatch) {
        const part = items.slice(i, i + provider.maxBatch);
        chunks.push({ batchKey: batchKeyFor(part.map((p) => p.idempotencyKey)), items: part });
      }
      for (const c of chunks) {
        await tx.query(
          `INSERT INTO payout_attempts (payout_id, attempt, rail, account_ref, amount_cents, idempotency_key, batch_key, started_at)
           SELECT x.payout_id, x.attempt, $1, x.account_ref, x.amount_cents, x.idempotency_key, $2, $4
           FROM jsonb_to_recordset($3::jsonb) AS x(payout_id text, attempt smallint, account_ref text, amount_cents bigint, idempotency_key text)`,
          [rail, rail === 'paypal' ? c.batchKey : null, JSON.stringify(c.items.map((i) => ({ payout_id: i.payoutId, attempt: i.attempt, account_ref: i.accountRef, amount_cents: i.amountCents, idempotency_key: i.idempotencyKey }))), now],
        );
      }
      return chunks;
    });

    for (const chunk of claimed) {
      const results = await provider.send(chunk.items, chunk.batchKey);
      await db.transaction(async (tx) => {
        const changes: Array<Change | null> = [];
        for (const item of chunk.items) {
          const o = results.get(item.idempotencyKey) ?? { kind: 'uncertain', reason: 'The provider did not report on this payment.' };
          if (o.kind === 'uncertain') out.waiting += 1;
          changes.push(await recordOutcome(tx, item.payoutId, item.attempt, o, now));
        }
        caspally(out, changes);
        const real = changes.filter((c): c is Change => c !== null);
        await announce(tx, real, now);
        await refreshRuns(tx, [...new Set(chunk.items.map((i) => i.runId))]);
      });
    }
  }
  return out;
}

/**
 * Settles attempts whose result is unknown or still pending: "sending" for longer than staleMinutes
 * (a crash or timeout), and "sent" or "unclaimed" not updated for pollMinutes (a missed webhook).
 */
export async function reconcile(db: Db, providers: Providers, opts: { now?: Date; staleMinutes?: number; pollMinutes?: number } = {}): Promise<PassOutcome> {
  const now = opts.now ?? new Date();
  const out = blank();
  const rows = (await db.query<{ id: string; status: string; run_id: string; contractor_id: string; attempt: number; rail: Rail; account_ref: string; amount_cents: string; idempotency_key: string; batch_key: string | null; provider_reference: string | null; provider_batch_id: string | null }>(
    `SELECT p.id, p.status, p.run_id, p.contractor_id, a.attempt, a.rail, a.account_ref, a.amount_cents, a.idempotency_key, a.batch_key, a.provider_reference, a.provider_batch_id
     FROM payouts p JOIN payout_attempts a ON a.payout_id = p.id AND a.attempt = p.attempts
     WHERE (p.status = 'sending' AND a.started_at < $1) OR (p.status IN ('sent', 'unclaimed') AND p.updated_at < $2)
     ORDER BY p.id LIMIT 5000`,
    [new Date(now.getTime() - (opts.staleMinutes ?? 10) * 60_000), new Date(now.getTime() - (opts.pollMinutes ?? 60) * 60_000)],
  )).rows;
  out.checked = rows.length;
  for (const rail of ['paypal', 'stripe'] as const) {
    const mine = rows.filter((r) => r.rail === rail);
    if (!mine.length) continue;
    const provider = providers[rail];
    if (!provider) {
      out.notes.push(`${mine.length} ${railName(rail)} payout${mine.length === 1 ? '' : 's'} to check, but ${railName(rail)} is not set up in the payout service.`);
      continue;
    }
    const items: LookupItem[] = mine.map((r) => ({
      payoutId: r.id,
      attempt: r.attempt,
      idempotencyKey: r.idempotency_key,
      runId: r.run_id,
      contractorId: r.contractor_id,
      accountRef: r.account_ref,
      amountCents: Number(r.amount_cents),
      batchKey: r.batch_key,
      providerReference: r.provider_reference,
      providerBatchId: r.provider_batch_id,
    }));
    const found = await provider.lookup(items);
    // Stripe has no record of a stale attempt: it never arrived, so repeat it with the same key.
    const resend = rail === 'stripe' ? items.filter((i) => !found.has(i.idempotencyKey) && mine.find((m) => m.idempotency_key === i.idempotencyKey)?.status === 'sending') : [];
    if (resend.length) for (const [k, o] of await provider.send(resend, '')) found.set(k, o);
    await db.transaction(async (tx) => {
      const changes: Array<Change | null> = [];
      for (const i of items) {
        const o = found.get(i.idempotencyKey);
        if (o) changes.push(await recordOutcome(tx, i.payoutId, i.attempt, o, now));
      }
      // Pending items that did not change are checked again after another pollMinutes.
      await tx.query(`UPDATE payouts SET updated_at = $2 WHERE id = ANY($1) AND status IN ('sent', 'unclaimed')`, [items.map((i) => i.payoutId), now]);
      caspally(out, changes);
      await announce(tx, changes.filter((c): c is Change => c !== null), now);
      await refreshRuns(tx, [...new Set(items.map((i) => i.runId))]);
    });
  }
  return out;
}

/**
 * Applies a verified webhook event. A repeated delivery of the same event changes nothing. Events
 * for unknown payouts are kept, marked not applied.
 */
export async function applyEvent(db: Db, ev: ProviderEvent, opts: { now?: Date } = {}): Promise<{ duplicate: boolean; applied: boolean; note?: string }> {
  const now = opts.now ?? new Date();
  const id = `${ev.provider}:${ev.eventId}`;
  return db.transaction(async (tx) => {
    if ((await tx.query(`SELECT 1 FROM provider_events WHERE id = $1`, [id])).rows.length) return { duplicate: true, applied: false };
    let payoutId: string | null = null;
    let applied = false;
    let note: string | undefined;
    if (ev.kind === 'item') {
      const a = (await tx.query<{ payout_id: string; attempt: number; rail: Rail }>(`SELECT payout_id, attempt, rail FROM payout_attempts WHERE idempotency_key = $1`, [ev.idempotencyKey])).rows[0];
      if (!a) note = 'No payout attempt with this key.';
      else if (a.rail !== ev.provider) note = `The attempt was sent by ${a.rail}, not ${ev.provider}.`;
      else {
        payoutId = a.payout_id;
        const change = await recordOutcome(tx, a.payout_id, a.attempt, ev.outcome, now);
        applied = change !== null;
        if (change) {
          await announce(tx, [change], now);
          await refreshRuns(tx, [change.runId]);
        } else note = 'No change: the payout already has this or a later status.';
      }
    } else if (ev.kind === 'account') {
      // The provider says whether the contractor's account can receive money.
      const rows = (await tx.query<{ id: string; payout_verified_at: Date | null }>(`SELECT id, payout_verified_at FROM contractors WHERE payout_rail = $1 AND payout_account_ref = $2`, [ev.provider, ev.accountRef])).rows;
      if (!rows.length) {
        // An Express account finishing onboarding after the contractor left Stripe's page.
        const attached = ev.usable && ev.provider === 'stripe' ? await attachPendingStripeAccount(tx, ev.accountRef, 'stripe-webhook') : null;
        if (attached) applied = true;
        else note = 'No contractor has this account.';
      }
      for (const c of rows) {
        const was = c.payout_verified_at !== null;
        if (was === ev.usable) continue;
        await tx.query(`UPDATE contractors SET payout_verified_at = $2 WHERE id = $1`, [c.id, ev.usable ? now : null]);
        await audit(tx, `${ev.provider}-webhook`, ev.usable ? 'payout_account_verified' : 'payout_account_disabled', 'contractor', c.id, { verified: was }, { verified: ev.usable, reason: ev.reason ?? null, eventId: ev.eventId });
        applied = true;
        if (!ev.usable) {
          await notify(tx, [{
            recipient: { type: 'contractor', id: c.id },
            kind: 'payment_problem',
            title: `Your ${railName(ev.provider)} account needs attention`,
            body: `${railName(ev.provider)} says your account cannot receive payments right now. Sign in to ${railName(ev.provider)} and finish any steps it asks for, so your next payment is not held.`,
            link: '#pay',
            dedupeKey: `account:${ev.provider}:${ev.eventId}:${c.id}`,
          }]);
        }
      }
    }
    await tx.query(`INSERT INTO provider_events (id, provider, event_type, payout_id, applied, note, payload) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
      id,
      ev.provider,
      ev.type,
      payoutId,
      applied,
      note ?? null,
      JSON.stringify(ev.payload),
    ]);
    return { duplicate: false, applied, ...(note ? { note } : {}) };
  });
}

// ---- Finance actions ----

const financeOnly = (actor: Actor, what: string) => {
  if (actor.role !== 'finance') throw new PayRunError('forbidden', `Only finance can ${what}.`);
};
const needNote = (note: string | undefined) => {
  const n = note?.trim();
  if (!n) throw new PayRunError('invalid', 'Add a note saying why.');
  return n.slice(0, 2000);
};

/**
 * Queues a failed, returned or carried-over payout again. It is sent at the next pass to the
 * contractor's current payout account, as a new attempt.
 */
export async function retryPayout(db: Db, actor: Actor, payoutId: string, input: { note: string }) {
  financeOnly(actor, 'retry a payout');
  const note = needNote(input.note);
  return db.transaction(async (tx) => {
    const p = (await tx.query<{ status: string; run_id: string; failure_code: string | null }>(`SELECT status, run_id, failure_code FROM payouts WHERE id = $1 FOR UPDATE`, [payoutId])).rows[0];
    if (!p) throw new PayRunError('not_found', 'No such payout.');
    if (!['failed', 'returned', 'carried_over'].includes(p.status)) {
      throw new PayRunError('conflict', p.status === 'unclaimed' ? 'PayPal is still holding this payment for the contractor to claim. It can be resent once PayPal returns it.' : `This payout is ${p.status}, so there is nothing to retry.`);
    }
    await tx.query(`UPDATE payouts SET status = 'queued', release_at = now(), updated_at = now() WHERE id = $1`, [payoutId]);
    await audit(tx, actor.id, 'payout_retried', 'payout', payoutId, { status: p.status, failureCode: p.failure_code }, { status: 'queued', note });
    await refreshRuns(tx, [p.run_id]);
    return { payoutId, status: 'queued' as const };
  });
}

/** Lets a run close without one failed or returned payout. The payout stays retryable. */
export async function carryOverPayout(db: Db, actor: Actor, payoutId: string, input: { note: string }) {
  financeOnly(actor, 'carry over a payout');
  const note = needNote(input.note);
  return db.transaction(async (tx) => {
    const p = (await tx.query<{ status: string }>(`SELECT status FROM payouts WHERE id = $1 FOR UPDATE`, [payoutId])).rows[0];
    if (!p) throw new PayRunError('not_found', 'No such payout.');
    if (!['failed', 'returned'].includes(p.status)) throw new PayRunError('conflict', 'Only a failed or returned payout can be carried over.');
    await tx.query(`UPDATE payouts SET status = 'carried_over', updated_at = now() WHERE id = $1`, [payoutId]);
    await audit(tx, actor.id, 'payout_carried_over', 'payout', payoutId, { status: p.status }, { status: 'carried_over', note });
    return { payoutId, status: 'carried_over' as const };
  });
}

const OPEN = ['queued', 'sending', 'sent', 'unclaimed'];

/** Closes a run once every payout is paid, held, carried over, or (shadow mode) paid outside Caspally. */
export async function closeRun(db: Db, actor: Actor, runId: string, input: { note?: string }) {
  financeOnly(actor, 'close a run');
  return db.transaction(async (tx) => {
    const run = (await tx.query<{ status: string }>(`SELECT status FROM pay_runs WHERE id = $1 FOR UPDATE`, [runId])).rows[0];
    if (!run) throw new PayRunError('not_found', `No pay run ${runId}.`);
    if (!['approved', 'paying', 'paid'].includes(run.status)) throw new PayRunError('conflict', run.status === 'closed' ? 'This run is already closed.' : 'Approve the run before closing it.');
    const blockers = await closeBlockers(tx, runId);
    if (blockers.length) throw new PayRunError('conflict', `Not ready to close: ${blockers.join(' ')}`);
    await tx.query(`UPDATE pay_runs SET status = 'closed', closed_by = $2, closed_at = now(), close_note = $3 WHERE id = $1`, [runId, actor.id, input.note?.trim() || null]);
    await audit(tx, actor.id, 'run_closed', 'pay_run', runId, { status: run.status }, { status: 'closed', note: input.note?.trim() || null });
    return { runId, status: 'closed' as const };
  });
}

async function closeBlockers(db: Queryable, runId: string): Promise<string[]> {
  const counts = new Map((await db.query<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM payouts WHERE run_id = $1 GROUP BY status`, [runId])).rows.map((r) => [r.status, r.n]));
  const out: string[] = [];
  const open = OPEN.reduce((s, k) => s + (counts.get(k) ?? 0), 0);
  const problems = (counts.get('failed') ?? 0) + (counts.get('returned') ?? 0);
  if (open) out.push(`${open} payout${open === 1 ? ' is' : 's are'} still being sent or confirmed.`);
  if (problems) out.push(`${problems} failed or returned payout${problems === 1 ? ' needs' : 's need'} a retry or to be carried over.`);
  return out;
}

// ---- Views ----

export interface RunPayouts {
  runId: string;
  runStatus: string;
  mode: 'shadow' | 'live' | null;
  paused: boolean;
  releaseAt: Partial<Record<Rail, string>>;
  rails: Array<{ rail: Rail; counts: Record<string, { count: number; cents: number }>; approvedCents: number; paidCents: number; inProgressCents: number; problemCents: number }>;
  problems: Array<{ payoutId: string; contractorId: string; name: string; rail: Rail; amountCents: number; status: string; failureCode: string | null; failureReason: string | null; attempts: number; updatedAt: string }>;
  canClose: boolean;
  closeBlockers: string[];
  closed: { by: string; at: string; note: string | null } | null;
}

export async function runPayouts(db: Queryable, runId: string, actor: Actor): Promise<RunPayouts> {
  if (actor.role !== 'finance' && actor.role !== 'admin') throw new PayRunError('forbidden', 'Only finance and admins can see payouts.');
  const run = (await db.query<{ status: string; payout_mode: 'shadow' | 'live' | null; closed_by: string | null; closed_at: Date | null; close_note: string | null }>(
    `SELECT status, payout_mode, closed_by, closed_at, close_note FROM pay_runs WHERE id = $1`,
    [runId],
  )).rows[0];
  if (!run) throw new PayRunError('not_found', `No pay run ${runId}.`);
  const settings = await getSettings(db);
  const groups = (await db.query<{ rail: Rail; status: string; n: number; cents: string; release_at: Date | null }>(
    `SELECT rail, status, count(*)::int AS n, sum(amount_cents)::bigint AS cents, min(release_at) AS release_at FROM payouts WHERE run_id = $1 GROUP BY rail, status ORDER BY rail, status`,
    [runId],
  )).rows;
  const rails: RunPayouts['rails'] = [];
  const releaseAt: RunPayouts['releaseAt'] = {};
  for (const rail of ['paypal', 'stripe'] as const) {
    const mine = groups.filter((g) => g.rail === rail);
    if (!mine.length) continue;
    const counts: Record<string, { count: number; cents: number }> = {};
    for (const g of mine) counts[g.status] = { count: g.n, cents: Number(g.cents) };
    const sum = (ks: string[]) => ks.reduce((s, k) => s + (counts[k]?.cents ?? 0), 0);
    rails.push({ rail, counts, approvedCents: sum(Object.keys(counts)), paidCents: sum(['paid', 'manual']), inProgressCents: sum(OPEN), problemCents: sum(['failed', 'returned', 'carried_over']) });
    const rel = mine.map((g) => g.release_at).filter((d): d is Date => d !== null).sort((a, b) => +a - +b)[0];
    if (rel) releaseAt[rail] = new Date(rel).toISOString();
  }
  const problems = (await db.query<{ id: string; contractor_id: string; display_name: string; rail: Rail; amount_cents: string; status: string; failure_code: string | null; failure_reason: string | null; attempts: number; updated_at: Date }>(
    `SELECT p.id, p.contractor_id, c.display_name, p.rail, p.amount_cents, p.status, p.failure_code, p.failure_reason, p.attempts, p.updated_at
     FROM payouts p JOIN contractors c ON c.id = p.contractor_id
     WHERE p.run_id = $1 AND p.status IN ('failed', 'returned', 'carried_over', 'unclaimed', 'sending')
     ORDER BY p.status, p.contractor_id LIMIT 500`,
    [runId],
  )).rows.map((r) => ({ payoutId: r.id, contractorId: r.contractor_id, name: r.display_name, rail: r.rail, amountCents: Number(r.amount_cents), status: r.status, failureCode: r.failure_code, failureReason: r.failure_reason, attempts: r.attempts, updatedAt: new Date(r.updated_at).toISOString() }));
  const blockers = ['approved', 'paying', 'paid'].includes(run.status) ? await closeBlockers(db, runId) : [run.status === 'closed' ? 'The run is closed.' : 'The run is not approved yet.'];
  return {
    runId,
    runStatus: run.status,
    mode: run.payout_mode,
    paused: settings.payoutsPaused,
    releaseAt,
    rails,
    problems,
    canClose: ['approved', 'paying', 'paid'].includes(run.status) && blockers.length === 0,
    closeBlockers: run.status === 'closed' ? [] : blockers,
    closed: run.closed_by && run.closed_at ? { by: run.closed_by, at: new Date(run.closed_at).toISOString(), note: run.close_note } : null,
  };
}

/** One payout with every attempt, for finance. */
export async function payoutDetail(db: Queryable, payoutId: string, actor: Actor) {
  if (actor.role !== 'finance' && actor.role !== 'admin') throw new PayRunError('forbidden', 'Only finance and admins can see payouts.');
  const p = (await db.query<{ id: string; run_id: string; contractor_id: string; rail: Rail; amount_cents: string; status: string; provider_reference: string | null; failure_code: string | null; failure_reason: string | null; release_at: Date | null; sent_at: Date | null; paid_at: Date | null }>(
    `SELECT id, run_id, contractor_id, rail, amount_cents, status, provider_reference, failure_code, failure_reason, release_at, sent_at, paid_at FROM payouts WHERE id = $1`,
    [payoutId],
  )).rows[0];
  if (!p) throw new PayRunError('not_found', 'No such payout.');
  const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
  const attempts = (await db.query<{ attempt: number; rail: Rail; account_ref: string; amount_cents: string; started_at: Date; outcome: string | null; provider_reference: string | null; provider_status: string | null; failure_code: string | null; failure_reason: string | null; finished_at: Date | null }>(
    `SELECT attempt, rail, account_ref, amount_cents, started_at, outcome, provider_reference, provider_status, failure_code, failure_reason, finished_at FROM payout_attempts WHERE payout_id = $1 ORDER BY attempt`,
    [payoutId],
  )).rows;
  return {
    payoutId: p.id,
    runId: p.run_id,
    contractorId: p.contractor_id,
    rail: p.rail,
    amountCents: Number(p.amount_cents),
    status: p.status,
    providerReference: p.provider_reference,
    failureCode: p.failure_code,
    failureReason: p.failure_reason,
    releaseAt: iso(p.release_at),
    sentAt: iso(p.sent_at),
    paidAt: iso(p.paid_at),
    attempts: attempts.map((a) => ({
      attempt: a.attempt,
      rail: a.rail,
      // Only the end of the account reference is shown.
      account: a.account_ref.length > 6 ? `…${a.account_ref.slice(-6)}` : a.account_ref,
      amountCents: Number(a.amount_cents),
      startedAt: iso(a.started_at),
      outcome: a.outcome,
      providerReference: a.provider_reference,
      providerStatus: a.provider_status,
      failureCode: a.failure_code,
      failureReason: a.failure_reason,
      finishedAt: iso(a.finished_at),
    })),
  };
}
