import { randomBytes } from 'node:crypto';
import { call } from './types.ts';

/**
 * Connecting a payout account. The contractor proves the account is theirs with the provider, never
 * by typing numbers into Caspally:
 * - Stripe: Caspally creates an Express connected account and sends the contractor to Stripe's hosted
 *   onboarding, where Stripe checks their identity and bank details.
 * - PayPal: Log in with PayPal returns the contractor's payer id and whether PayPal has verified them.
 *
 * Provider credentials stay in the payout service; the API reaches these through httpOnboarding.
 */
export interface Onboarding {
  stripeStart(input: { contractorId: string; country: string; email: string | null; existingAccount: string | null; returnUrl: string; refreshUrl: string; idempotencyKey: string }): Promise<{ accountRef: string; url: string }>;
  stripeStatus(accountRef: string): Promise<{ usable: boolean; reason?: string }>;
  paypalAuthorizeUrl(input: { state: string; redirectUri: string }): Promise<string>;
  paypalComplete(input: { code: string; redirectUri: string }): Promise<{ payerId: string; email: string | null; verified: boolean }>;
}

export class OnboardingError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = false) {
    super(message);
    this.retryable = retryable;
  }
}

const STRIPE_API = 'https://api.stripe.com';
const STRIPE_VERSION = '2024-06-20';
const PLATFORM_COUNTRY = 'US';

export function stripeOnboarding(opts: { secretKey: string; fetch?: typeof fetch; baseUrl?: string }): Pick<Onboarding, 'stripeStart' | 'stripeStatus'> {
  const doFetch = opts.fetch ?? fetch;
  const base = opts.baseUrl ?? STRIPE_API;
  const headers = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${opts.secretKey}`, 'stripe-version': STRIPE_VERSION, ...extra });
  const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
  const fail = (res: Awaited<ReturnType<typeof call>>, what: string): never => {
    if (!res || res.status === 429 || res.status >= 500) throw new OnboardingError(`Stripe did not answer (${what}). Try again in a minute.`, true);
    const err = (res.json as { error?: { message?: string; code?: string } } | null)?.error;
    if (err?.code === 'country_unsupported' || /country/i.test(err?.message ?? '')) throw new OnboardingError('Stripe cannot pay contractors in your country. Connect a PayPal account instead.');
    throw new OnboardingError(`Stripe refused (${what}): ${err?.message ?? res.status}`);
  };

  return {
    async stripeStart(input) {
      let accountRef = input.existingAccount;
      if (!accountRef) {
        const country = input.country.toUpperCase();
        const fields: Record<string, string> = {
          type: 'express',
          country,
          business_type: 'individual',
          'capabilities[transfers][requested]': 'true',
          'metadata[contractor_id]': input.contractorId,
          ...(input.email ? { email: input.email } : {}),
        };
        // Contractors outside the platform's country receive transfers under Stripe's recipient agreement.
        if (country !== PLATFORM_COUNTRY) fields['tos_acceptance[service_agreement]'] = 'recipient';
        const res = await call(doFetch, `${base}/v1/accounts`, { method: 'POST', headers: headers({ 'content-type': 'application/x-www-form-urlencoded', 'idempotency-key': input.idempotencyKey }), body: form(fields) });
        if (!res || res.status !== 200) fail(res, 'creating the account');
        accountRef = (res?.json as { id: string }).id;
      }
      const link = await call(doFetch, `${base}/v1/account_links`, {
        method: 'POST',
        headers: headers({ 'content-type': 'application/x-www-form-urlencoded' }),
        body: form({ account: accountRef, type: 'account_onboarding', return_url: input.returnUrl, refresh_url: input.refreshUrl }),
      });
      if (!link || link.status !== 200) fail(link, 'opening onboarding');
      return { accountRef, url: (link?.json as { url: string }).url };
    },
    async stripeStatus(accountRef) {
      const res = await call(doFetch, `${base}/v1/accounts/${encodeURIComponent(accountRef)}`, { method: 'GET', headers: headers() });
      if (!res || res.status !== 200) fail(res, 'checking the account');
      return stripeAccountUsable(res?.json as StripeAccount);
    },
  };
}

export interface StripeAccount {
  id: string;
  payouts_enabled?: boolean;
  capabilities?: { transfers?: string };
  requirements?: { disabled_reason?: string | null; currently_due?: string[] };
}

/** Caspally can pay a connected account once its transfers capability is active. */
export function stripeAccountUsable(a: StripeAccount): { usable: boolean; reason?: string } {
  const usable = a.capabilities?.transfers ? a.capabilities.transfers === 'active' : a.payouts_enabled === true;
  if (usable) return { usable };
  const reason = a.requirements?.disabled_reason ?? (a.requirements?.currently_due?.length ? 'Stripe still needs some details from you.' : 'Stripe is still checking your details.');
  return { usable, reason };
}

const PAYPAL = {
  sandbox: { web: 'https://www.sandbox.paypal.com', api: 'https://api-m.sandbox.paypal.com' },
  live: { web: 'https://www.paypal.com', api: 'https://api-m.paypal.com' },
} as const;

export function paypalLogin(opts: { clientId: string; clientSecret: string; environment: 'sandbox' | 'live'; fetch?: typeof fetch }): Pick<Onboarding, 'paypalAuthorizeUrl' | 'paypalComplete'> {
  const doFetch = opts.fetch ?? fetch;
  const urls = PAYPAL[opts.environment];
  return {
    async paypalAuthorizeUrl({ state, redirectUri }) {
      const q = new URLSearchParams({ flowEntry: 'static', client_id: opts.clientId, response_type: 'code', scope: 'openid https://uri.paypal.com/services/paypalattributes email', redirect_uri: redirectUri, state });
      return `${urls.web}/connect?${q}`;
    },
    async paypalComplete({ code, redirectUri }) {
      const tok = await call(doFetch, `${urls.api}/v1/oauth2/token`, {
        method: 'POST',
        headers: { authorization: `Basic ${Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }).toString(),
      });
      if (!tok) throw new OnboardingError('PayPal did not answer. Try again in a minute.', true);
      if (tok.status !== 200) throw new OnboardingError('PayPal did not accept the sign-in. Start again from Caspally.');
      const access = (tok.json as { access_token: string }).access_token;
      const info = await call(doFetch, `${urls.api}/v1/identity/oauth2/userinfo?schema=paypalv1.1`, { method: 'GET', headers: { authorization: `Bearer ${access}` } });
      if (!info || info.status !== 200) throw new OnboardingError('PayPal did not return your account details. Try again.', true);
      const u = info.json as { payer_id?: string; verified_account?: string | boolean; emails?: Array<{ value: string; primary?: boolean }> };
      if (!u.payer_id) throw new OnboardingError('PayPal did not return an account id.');
      const email = u.emails?.find((e) => e.primary)?.value ?? u.emails?.[0]?.value ?? null;
      return { payerId: u.payer_id, email, verified: u.verified_account === true || u.verified_account === 'true' };
    },
  };
}

/** Development: no provider involved. Stripe "onboarding" returns straight to Caspally; PayPal hands back a code at once. */
export function devOnboarding(): Onboarding {
  const accounts = new Map<string, string>();
  return {
    async stripeStart(input) {
      const accountRef = input.existingAccount ?? accounts.get(input.idempotencyKey) ?? `acct_dev${randomBytes(6).toString('hex')}`;
      accounts.set(input.idempotencyKey, accountRef);
      return { accountRef, url: input.returnUrl };
    },
    async stripeStatus() {
      return { usable: true };
    },
    async paypalAuthorizeUrl({ state, redirectUri }) {
      const u = new URL(redirectUri);
      u.searchParams.set('code', `dev-${state.slice(0, 12)}`);
      u.searchParams.set('state', state);
      return u.toString();
    },
    async paypalComplete({ code }) {
      return { payerId: `DEV${code.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(-10).padStart(10, 'X')}`, email: null, verified: true };
    },
  };
}

/** The API's view of onboarding: calls the payout service, which holds the credentials. */
export function httpOnboarding(opts: { baseUrl: string; token: string; fetch?: typeof fetch }): Onboarding {
  const doFetch = opts.fetch ?? fetch;
  const post = async <T>(path: string, body: unknown): Promise<T> => {
    const res = await call(doFetch, `${opts.baseUrl.replace(/\/$/, '')}/internal/onboarding/${path}`, { method: 'POST', headers: { authorization: `Bearer ${opts.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!res) throw new OnboardingError('The payout service did not answer. Try again in a minute.', true);
    if (res.status !== 200) throw new OnboardingError((res.json as { error?: string } | null)?.error ?? `The payout service refused (${res.status}).`, res.status >= 500);
    return res.json as T;
  };
  return {
    stripeStart: (input) => post('stripe/start', input),
    stripeStatus: (accountRef) => post('stripe/status', { accountRef }),
    paypalAuthorizeUrl: async (input) => (await post<{ url: string }>('paypal/url', input)).url,
    paypalComplete: (input) => post('paypal/complete', input),
  };
}
