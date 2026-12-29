import { randomBytes } from 'node:crypto';
import type { Db, Queryable } from '@caspally/db';
import { parseCsv } from '@caspally/importers';
import { notify } from '@caspally/notify';
import { audit, PayRunError } from '@caspally/payrun';
import { OnboardingError, type Onboarding } from './onboarding.ts';
import type { Rail } from './types.ts';

export type AccountSource = 'import' | 'stripe_onboarding' | 'paypal_login' | 'provider_webhook';
const RAIL: Record<Rail, string> = { paypal: 'PayPal', stripe: 'Stripe' };

/** What a payout account reference may look like. Anything resembling bank details is refused. */
export function accountRefProblem(rail: Rail, ref: string): string | null {
  const r = ref.trim();
  if (!r) return 'The account is empty.';
  const compact = r.replace(/\s/g, '');
  if (/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/i.test(compact) && /\d{6,}/.test(compact)) return 'This looks like an IBAN. Caspally only stores PayPal or Stripe account ids, never bank details.';
  if (/^\d[\d\s-]{5,}$/.test(r)) return 'This looks like a bank or card number. Caspally only stores PayPal or Stripe account ids, never bank details.';
  if (rail === 'stripe') return /^acct_[A-Za-z0-9]{8,}$/.test(r) ? null : 'A Stripe account id starts with acct_.';
  if (r.includes('@')) return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r) ? null : 'That is not a valid PayPal email.';
  return /^[A-Z0-9]{13}$/.test(r) ? null : 'A PayPal account is an email or a 13-character payer id.';
}

const mask = (ref: string) => (ref.includes('@') ? `${ref[0]}…@${ref.split('@')[1]}` : ref.length > 6 ? `…${ref.slice(-4)}` : ref);

/**
 * Sets a contractor's payout account. Every change is kept, audited, and the contractor is told, so
 * a change they did not make is noticed. One account can only belong to one contractor.
 */
export async function setPayoutAccount(tx: Queryable, input: { contractorId: string; rail: Rail; accountRef: string; verified: boolean; source: AccountSource; by: string; now?: Date }): Promise<{ changed: boolean }> {
  const problem = accountRefProblem(input.rail, input.accountRef);
  if (problem) throw new PayRunError('invalid', problem);
  const ref = input.accountRef.trim();
  const now = input.now ?? new Date();
  const c = (await tx.query<{ payout_rail: Rail | null; payout_account_ref: string | null; payout_verified_at: Date | null }>(`SELECT payout_rail, payout_account_ref, payout_verified_at FROM contractors WHERE id = $1 FOR UPDATE`, [input.contractorId])).rows[0];
  if (!c) throw new PayRunError('not_found', `No contractor ${input.contractorId}.`);
  const owner = (await tx.query<{ id: string }>(`SELECT id FROM contractors WHERE payout_rail = $1 AND payout_account_ref = $2 AND id <> $3`, [input.rail, ref, input.contractorId])).rows[0];
  if (owner) throw new PayRunError('conflict', `This ${RAIL[input.rail]} account already belongs to another contractor.`);
  const same = c.payout_rail === input.rail && c.payout_account_ref === ref;
  if (same && (c.payout_verified_at !== null) === input.verified) return { changed: false };

  await tx.query(`UPDATE contractors SET payout_rail = $2, payout_account_ref = $3, payout_verified_at = $4 WHERE id = $1`, [input.contractorId, input.rail, ref, input.verified ? (same && c.payout_verified_at ? c.payout_verified_at : now) : null]);
  await tx.query(
    `INSERT INTO payout_account_changes (contractor_id, rail, account_ref, verified, source, changed_by, changed_at, previous_rail, previous_ref) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [input.contractorId, input.rail, ref, input.verified, input.source, input.by, now, c.payout_rail, c.payout_account_ref],
  );
  await audit(tx, input.by, 'payout_account_set', 'contractor', input.contractorId, c.payout_rail ? { rail: c.payout_rail, account: mask(c.payout_account_ref ?? '') } : null, { rail: input.rail, account: mask(ref), verified: input.verified, source: input.source });
  if (!same && input.source !== 'import') {
    await notify(tx, [{
      recipient: { type: 'contractor', id: input.contractorId },
      kind: 'payment_problem',
      title: `Your payout account is now ${RAIL[input.rail]} (${mask(ref)})`,
      body: `Payments from Caspally will go to your ${RAIL[input.rail]} account ${mask(ref)}${input.verified ? '' : ' once it is verified'}. If you did not make this change, contact Caspally support straight away.`,
      link: '#settings',
      dedupeKey: `account:${input.contractorId}:${input.rail}:${ref}`,
    }]);
  }
  return { changed: true };
}

// ---- One-time import from Caspally's current payout records ----

export interface AccountImportRow {
  line: number;
  contractorId: string;
  rail: Rail;
  accountRef: string;
  verified: boolean;
}

const COLS = {
  contractor: ['contractor_id', 'contractor', 'id', 'email', 'contractor_email'],
  rail: ['rail', 'provider', 'method', 'payout_method'],
  account: ['account', 'account_ref', 'account_id', 'payout_account', 'paypal_email', 'paypal_payer_id', 'stripe_account', 'stripe_account_id'],
  verified: ['verified', 'is_verified'],
};

/**
 * Reads a CSV with a contractor column (Caspally id or email), a rail column (paypal or stripe) and an
 * account column (PayPal email or payer id, or Stripe acct_ id), plus an optional verified column
 * (yes or no; default yes, since these accounts are being paid today). Problems are reported by line.
 */
export function parseAccountCsv(csv: string, contractors: Array<{ id: string; email: string | null }>): { rows: AccountImportRow[]; problems: string[] } {
  const { headers, rows } = parseCsv(csv);
  const norm = (h: string) => h.trim().toLowerCase().replace(/[\s-]+/g, '_');
  const find = (names: string[]) => headers.find((h) => names.includes(norm(h)));
  const cCol = find(COLS.contractor);
  const rCol = find(COLS.rail);
  const aCol = find(COLS.account);
  const vCol = find(COLS.verified);
  if (!cCol || !rCol || !aCol) throw new PayRunError('invalid', `The CSV needs a contractor column (${COLS.contractor.join(', ')}), a rail column (${COLS.rail.join(', ')}) and an account column (${COLS.account.join(', ')}).`);
  const ids = new Set(contractors.map((c) => c.id));
  const byEmail = new Map(contractors.filter((c) => c.email).map((c) => [(c.email as string).toLowerCase(), c.id]));
  const out: AccountImportRow[] = [];
  const problems: string[] = [];
  rows.forEach((r, i) => {
    const line = i + 2;
    const who = (r[cCol] ?? '').trim();
    const railRaw = (r[rCol] ?? '').trim().toLowerCase();
    const ref = (r[aCol] ?? '').trim();
    if (!who && !railRaw && !ref) return;
    const contractorId = who.includes('@') ? byEmail.get(who.toLowerCase()) : ids.has(who) ? who : undefined;
    if (!contractorId) return void problems.push(`Line ${line}: no contractor ${who || '(empty)'}`);
    const rail = railRaw.startsWith('paypal') ? 'paypal' : railRaw.startsWith('stripe') ? 'stripe' : null;
    if (!rail) return void problems.push(`Line ${line}: rail must be paypal or stripe, not "${railRaw}"`);
    const p = accountRefProblem(rail, ref);
    if (p) return void problems.push(`Line ${line}: ${p}`);
    const v = vCol ? (r[vCol] ?? '').trim().toLowerCase() : '';
    out.push({ line, contractorId, rail, accountRef: ref, verified: !['no', 'n', 'false', '0'].includes(v) });
  });
  // The same account for two contractors, or two accounts for one contractor, is a mistake in the file.
  const byAccount = new Map<string, AccountImportRow[]>();
  const byContractor = new Map<string, AccountImportRow[]>();
  for (const r of out) {
    byAccount.set(`${r.rail}:${r.accountRef.toLowerCase()}`, [...(byAccount.get(`${r.rail}:${r.accountRef.toLowerCase()}`) ?? []), r]);
    byContractor.set(r.contractorId, [...(byContractor.get(r.contractorId) ?? []), r]);
  }
  const bad = new Set<number>();
  for (const group of byAccount.values()) if (new Set(group.map((g) => g.contractorId)).size > 1) for (const g of group) { bad.add(g.line); problems.push(`Line ${g.line}: the same account is listed for ${[...new Set(group.map((x) => x.contractorId))].join(' and ')}`); }
  for (const group of byContractor.values()) if (group.length > 1) for (const g of group) { bad.add(g.line); problems.push(`Line ${g.line}: ${g.contractorId} has ${group.length} accounts in the file`); }
  return { rows: out.filter((r) => !bad.has(r.line)), problems: problems.sort((a, b) => Number(a.match(/\d+/)?.[0]) - Number(b.match(/\d+/)?.[0])) };
}

export interface AccountImportResult {
  added: number;
  unchanged: number;
  replaced: number;
  skipped: Array<{ line: number; contractorId: string; reason: string }>;
}

/**
 * Applies parsed rows. A contractor who already has a different account is skipped unless replace is
 * set. With dryRun nothing is written (the whole import runs in a transaction that is rolled back).
 */
export async function importAccounts(db: Db, rows: AccountImportRow[], opts: { by: string; replace?: boolean; dryRun?: boolean }): Promise<AccountImportResult> {
  const result: AccountImportResult = { added: 0, unchanged: 0, replaced: 0, skipped: [] };
  const DRY = new Error('dry run');
  try {
    await db.transaction(async (tx) => {
      for (const r of rows) {
        const c = (await tx.query<{ payout_rail: Rail | null; payout_account_ref: string | null }>(`SELECT payout_rail, payout_account_ref FROM contractors WHERE id = $1`, [r.contractorId])).rows[0];
        const had = c?.payout_account_ref ? `${c.payout_rail}:${c.payout_account_ref}` : null;
        if (had === `${r.rail}:${r.accountRef}`) {
          result.unchanged += 1;
          continue;
        }
        if (had && !opts.replace) {
          result.skipped.push({ line: r.line, contractorId: r.contractorId, reason: `already has a ${RAIL[c?.payout_rail as Rail]} account; use --replace to overwrite` });
          continue;
        }
        try {
          await setPayoutAccount(tx, { contractorId: r.contractorId, rail: r.rail, accountRef: r.accountRef, verified: r.verified, source: 'import', by: opts.by });
          if (had) result.replaced += 1;
          else result.added += 1;
        } catch (e) {
          if (e instanceof PayRunError) result.skipped.push({ line: r.line, contractorId: r.contractorId, reason: e.message });
          else throw e;
        }
      }
      if (opts.dryRun) throw DRY;
    });
  } catch (e) {
    if (e !== DRY) throw e;
  }
  return result;
}

// ---- Connect step in the portal ----

const STRIPE_SESSION_HOURS = 24;
const PAYPAL_SESSION_MINUTES = 30;

async function session(db: Queryable, contractorId: string, state: string, rail: Rail) {
  const s = (await db.query<{ contractor_id: string; account_ref: string | null; expires_at: Date; completed_at: Date | null }>(`SELECT contractor_id, account_ref, expires_at, completed_at FROM onboarding_sessions WHERE id = $1 AND rail = $2`, [state, rail])).rows[0];
  // Another contractor's state is reported as not found, never as theirs.
  if (!s || s.contractor_id !== contractorId) throw new PayRunError('not_found', 'That connection link is not yours or has gone. Start again from Settings.');
  if (s.completed_at) throw new PayRunError('conflict', 'That connection is already finished.');
  if (new Date(s.expires_at) < new Date()) throw new PayRunError('conflict', 'That connection link has expired. Start again from Settings.');
  return s;
}

const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof OnboardingError) throw new PayRunError(e.retryable ? 'conflict' : 'invalid', e.message);
    throw e;
  }
};

/**
 * Starts (or resumes) Stripe Express onboarding and returns Stripe's page to send the contractor to.
 * An Express account started earlier and not finished is reused, so a contractor never ends up with two.
 */
export async function startStripeConnect(db: Db, onboarding: Onboarding, contractorId: string, opts: { portalUrl: string }): Promise<{ url: string }> {
  const c = (await db.query<{ country_code: string; email: string | null }>(`SELECT country_code, email FROM contractors WHERE id = $1`, [contractorId])).rows[0];
  if (!c) throw new PayRunError('not_found', 'No such contractor.');
  const pending = (await db.query<{ account_ref: string }>(`SELECT account_ref FROM onboarding_sessions WHERE contractor_id = $1 AND rail = 'stripe' AND account_ref IS NOT NULL ORDER BY created_at DESC LIMIT 1`, [contractorId])).rows[0];
  const state = randomBytes(24).toString('hex');
  const base = opts.portalUrl.replace(/\/$/, '');
  const out = await wrap(() =>
    onboarding.stripeStart({
      contractorId,
      country: c.country_code,
      email: c.email,
      existingAccount: pending?.account_ref ?? null,
      returnUrl: `${base}/#settings?stripe=${state}`,
      refreshUrl: `${base}/#settings?stripe-again=1`,
      idempotencyKey: `onboard:${contractorId}`,
    }),
  );
  await db.query(`INSERT INTO onboarding_sessions (id, contractor_id, rail, account_ref, expires_at) VALUES ($1, $2, 'stripe', $3, now() + make_interval(hours => $4))`, [state, contractorId, out.accountRef, STRIPE_SESSION_HOURS]);
  return { url: out.url };
}

/** Back from Stripe: connects the account if Stripe says it can receive transfers, otherwise says what is pending. */
export async function completeStripeConnect(db: Db, onboarding: Onboarding, contractorId: string, state: string): Promise<{ status: 'connected' | 'pending'; message: string }> {
  const s = await session(db, contractorId, state, 'stripe');
  const ref = s.account_ref as string;
  const st = await wrap(() => onboarding.stripeStatus(ref));
  if (!st.usable) {
    await db.query(`UPDATE onboarding_sessions SET outcome = 'pending' WHERE id = $1`, [state]);
    return { status: 'pending', message: `${st.reason ?? 'Stripe is still checking your details.'} Caspally connects the account as soon as Stripe confirms it.` };
  }
  await db.transaction(async (tx) => {
    await setPayoutAccount(tx, { contractorId, rail: 'stripe', accountRef: ref, verified: true, source: 'stripe_onboarding', by: contractorId });
    await tx.query(`UPDATE onboarding_sessions SET completed_at = now(), outcome = 'connected' WHERE id = $1`, [state]);
  });
  return { status: 'connected', message: 'Your Stripe account is connected. Payments go there from the next payout.' };
}

/** Starts Log in with PayPal. redirectUri must be the portal address registered with PayPal. */
export async function startPaypalConnect(db: Db, onboarding: Onboarding, contractorId: string, opts: { redirectUri: string }): Promise<{ url: string }> {
  const state = randomBytes(24).toString('hex');
  await db.query(`INSERT INTO onboarding_sessions (id, contractor_id, rail, expires_at) VALUES ($1, $2, 'paypal', now() + make_interval(mins => $3))`, [state, contractorId, PAYPAL_SESSION_MINUTES]);
  return { url: await wrap(() => onboarding.paypalAuthorizeUrl({ state, redirectUri: opts.redirectUri })) };
}

export async function completePaypalConnect(db: Db, onboarding: Onboarding, contractorId: string, input: { state: string; code: string; redirectUri: string }): Promise<{ status: 'connected' | 'unverified'; message: string }> {
  await session(db, contractorId, input.state, 'paypal');
  const who = await wrap(() => onboarding.paypalComplete({ code: input.code, redirectUri: input.redirectUri }));
  await db.transaction(async (tx) => {
    await setPayoutAccount(tx, { contractorId, rail: 'paypal', accountRef: who.payerId, verified: who.verified, source: 'paypal_login', by: contractorId });
    await tx.query(`UPDATE onboarding_sessions SET completed_at = now(), outcome = $2 WHERE id = $1`, [input.state, who.verified ? 'connected' : 'unverified']);
  });
  return who.verified
    ? { status: 'connected', message: 'Your PayPal account is connected. Payments go there from the next payout.' }
    : { status: 'unverified', message: 'Your PayPal account is connected but PayPal has not verified it yet. Verify it in PayPal, then connect again so payments can go out.' };
}

/** A Stripe account that finished onboarding after the contractor left Stripe's page: attach it when Stripe says so. */
export async function attachPendingStripeAccount(tx: Queryable, accountRef: string, by: string): Promise<string | null> {
  const s = (await tx.query<{ id: string; contractor_id: string }>(`SELECT id, contractor_id FROM onboarding_sessions WHERE rail = 'stripe' AND account_ref = $1 AND completed_at IS NULL ORDER BY created_at DESC LIMIT 1`, [accountRef])).rows[0];
  if (!s) return null;
  await setPayoutAccount(tx, { contractorId: s.contractor_id, rail: 'stripe', accountRef, verified: true, source: 'provider_webhook', by });
  await tx.query(`UPDATE onboarding_sessions SET completed_at = now(), outcome = 'connected' WHERE account_ref = $1 AND completed_at IS NULL`, [accountRef]);
  return s.contractor_id;
}

/** The contractor's account history, for the portal (masked). */
export async function accountHistory(db: Queryable, contractorId: string) {
  return (await db.query<{ rail: Rail; account_ref: string; verified: boolean; source: AccountSource; changed_at: Date }>(
    `SELECT rail, account_ref, verified, source, changed_at FROM payout_account_changes WHERE contractor_id = $1 ORDER BY changed_at DESC LIMIT 10`,
    [contractorId],
  )).rows.map((r) => ({ rail: r.rail, account: mask(r.account_ref), verified: r.verified, source: r.source, changedAt: new Date(r.changed_at).toISOString() }));
}

export { mask as maskAccount };
