import { devProvider } from './dev.ts';
import { devOnboarding, paypalLogin, stripeOnboarding, type Onboarding } from './onboarding.ts';
import { paypalProvider } from './paypal.ts';
import { stripeProvider } from './stripe.ts';
import type { PayoutProvider, Rail } from './types.ts';

export interface PayoutConfig {
  providers: Partial<Record<Rail, PayoutProvider>>;
  webhooks: { paypalWebhookId?: string; stripeSecret?: string };
  /** Connecting accounts, for whichever providers are set up. */
  onboarding: Partial<Onboarding>;
  /** Plain description for the startup log; never includes secrets. */
  summary: string[];
}

/**
 * Builds the providers from the environment. Credentials should be injected from the secrets manager
 * into the payout service only; the API server never needs them.
 *
 *   CASPALLY_PAYPAL_CLIENT_ID, CASPALLY_PAYPAL_CLIENT_SECRET, CASPALLY_PAYPAL_ENV (sandbox | live), CASPALLY_PAYPAL_WEBHOOK_ID
 *   CASPALLY_STRIPE_SECRET_KEY, CASPALLY_STRIPE_WEBHOOK_SECRET
 *   CASPALLY_PAYOUTS_DEV=1  development providers that move no money (refused when NODE_ENV=production)
 */
export function providersFromEnv(env: NodeJS.ProcessEnv, opts: { logDir?: string } = {}): PayoutConfig {
  const production = env.NODE_ENV === 'production';
  const out: PayoutConfig = { providers: {}, webhooks: {}, onboarding: {}, summary: [] };
  if (env.CASPALLY_PAYOUTS_DEV === '1') {
    if (production) throw new Error('CASPALLY_PAYOUTS_DEV cannot be used in production.');
    const logFile = opts.logDir ? `${opts.logDir}/payouts-dev.jsonl` : undefined;
    out.providers = { paypal: devProvider('paypal', logFile ? { logFile } : {}), stripe: devProvider('stripe', logFile ? { logFile } : {}) };
    out.onboarding = devOnboarding();
    out.summary.push(`Development payout providers (no money moves)${logFile ? `, logged to ${logFile}` : ''}.`);
    return out;
  }
  if (env.CASPALLY_PAYPAL_CLIENT_ID || env.CASPALLY_PAYPAL_CLIENT_SECRET) {
    if (!env.CASPALLY_PAYPAL_CLIENT_ID || !env.CASPALLY_PAYPAL_CLIENT_SECRET) throw new Error('Set both CASPALLY_PAYPAL_CLIENT_ID and CASPALLY_PAYPAL_CLIENT_SECRET.');
    const environment = env.CASPALLY_PAYPAL_ENV === 'live' ? 'live' : 'sandbox';
    if (production && environment !== 'live') out.summary.push('Warning: PayPal is in sandbox mode in production.');
    out.providers.paypal = paypalProvider({ clientId: env.CASPALLY_PAYPAL_CLIENT_ID, clientSecret: env.CASPALLY_PAYPAL_CLIENT_SECRET, environment });
    Object.assign(out.onboarding, paypalLogin({ clientId: env.CASPALLY_PAYPAL_CLIENT_ID, clientSecret: env.CASPALLY_PAYPAL_CLIENT_SECRET, environment }));
    if (env.CASPALLY_PAYPAL_WEBHOOK_ID) out.webhooks.paypalWebhookId = env.CASPALLY_PAYPAL_WEBHOOK_ID;
    out.summary.push(`PayPal Payouts (${environment})${env.CASPALLY_PAYPAL_WEBHOOK_ID ? ', webhooks on' : ', no webhook id: statuses are polled'}.`);
  }
  if (env.CASPALLY_STRIPE_SECRET_KEY) {
    out.providers.stripe = stripeProvider({ secretKey: env.CASPALLY_STRIPE_SECRET_KEY });
    Object.assign(out.onboarding, stripeOnboarding({ secretKey: env.CASPALLY_STRIPE_SECRET_KEY }));
    if (env.CASPALLY_STRIPE_WEBHOOK_SECRET) out.webhooks.stripeSecret = env.CASPALLY_STRIPE_WEBHOOK_SECRET;
    const kind = env.CASPALLY_STRIPE_SECRET_KEY.includes('_live_') ? 'live' : 'test';
    if (production && kind !== 'live') out.summary.push('Warning: Stripe is in test mode in production.');
    out.summary.push(`Stripe Connect (${kind})${env.CASPALLY_STRIPE_WEBHOOK_SECRET ? ', webhooks on' : ', no webhook secret: statuses are polled'}.`);
  }
  if (!out.summary.length) out.summary.push('No payout provider is set up; queued payouts wait.');
  return out;
}
