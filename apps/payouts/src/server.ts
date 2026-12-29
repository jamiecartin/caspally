import type { Db } from '@caspally/db';
import { applyEvent, OnboardingError, verifyPayPalWebhook, verifyStripeWebhook, WebhookError, type Onboarding, type ProviderEvent } from '@caspally/payouts';
import { timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';

export interface PayoutServerOptions {
  db: Db;
  /** Stripe endpoint signing secret (whsec_…). Without it the Stripe route answers 404. */
  stripeSecret?: string;
  /** PayPal webhook id. Without it the PayPal route answers 404. */
  paypalWebhookId?: string;
  /** For tests. */
  paypalFetchCert?: (url: string) => Promise<string>;
  now?: () => Date;
  logger?: boolean;
  /** Account onboarding for the API, behind serviceToken. */
  onboarding?: Partial<Onboarding>;
  serviceToken?: string;
}

/**
 * Webhook receiver. Bodies are kept as raw text because both signatures are over the exact bytes.
 * A bad signature gets 400 and changes nothing; a good event is stored and applied once, and the
 * provider gets 200 so it stops retrying.
 */
export function buildPayoutServer(opts: PayoutServerOptions): FastifyInstance {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 1024 * 1024 });
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  app.get('/health', async () => ({ ok: true }));

  const receive = async (event: () => Promise<ProviderEvent>) => {
    try {
      const ev = await event();
      const out = await applyEvent(opts.db, ev, opts.now ? { now: opts.now() } : {});
      return { status: 200, body: { received: true, ...out } };
    } catch (e) {
      if (e instanceof WebhookError || e instanceof SyntaxError) return { status: 400, body: { error: e.message } };
      throw e;
    }
  };

  app.post('/webhooks/stripe', async (req, reply) => {
    if (!opts.stripeSecret) return reply.code(404).send({ error: 'Stripe webhooks are not set up.' });
    const secret = opts.stripeSecret;
    const r = await receive(async () => verifyStripeWebhook(String(req.body ?? ''), req.headers['stripe-signature'] as string | undefined, secret, opts.now ? { now: opts.now() } : {}));
    return reply.code(r.status).send(r.body);
  });

  app.post('/webhooks/paypal', async (req, reply) => {
    if (!opts.paypalWebhookId) return reply.code(404).send({ error: 'PayPal webhooks are not set up.' });
    const id = opts.paypalWebhookId;
    const r = await receive(async () => verifyPayPalWebhook(String(req.body ?? ''), req.headers, id, opts.paypalFetchCert ? { fetchCert: opts.paypalFetchCert } : {}));
    return reply.code(r.status).send(r.body);
  });

  // ---- Internal: account onboarding for the API (bearer token) ----
  const tokenOk = (header: string | undefined) => {
    if (!opts.serviceToken || !header?.startsWith('Bearer ')) return false;
    const a = Buffer.from(header.slice(7));
    const b = Buffer.from(opts.serviceToken);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const internal = <T>(name: keyof Onboarding, fn: (o: Onboarding, body: Record<string, unknown>) => Promise<T>) => async (req: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => {
    if (!tokenOk(req.headers.authorization)) return reply.code(401).send({ error: 'A valid service token is required.' });
    if (!opts.onboarding?.[name]) return reply.code(503).send({ error: name.startsWith('stripe') ? 'Stripe is not set up for connecting accounts.' : 'PayPal is not set up for connecting accounts.' });
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(String(req.body ?? '{}')) as Record<string, unknown>;
    } catch {
      return reply.code(400).send({ error: 'Bad JSON.' });
    }
    try {
      return reply.send(await fn(opts.onboarding as Onboarding, body));
    } catch (e) {
      if (e instanceof OnboardingError) return reply.code(e.retryable ? 503 : 400).send({ error: e.message });
      throw e;
    }
  };
  const s = (v: unknown) => String(v ?? '');
  app.post('/internal/onboarding/stripe/start', internal('stripeStart', (o, b) => o.stripeStart({ contractorId: s(b.contractorId), country: s(b.country), email: b.email ? s(b.email) : null, existingAccount: b.existingAccount ? s(b.existingAccount) : null, returnUrl: s(b.returnUrl), refreshUrl: s(b.refreshUrl), idempotencyKey: s(b.idempotencyKey) })));
  app.post('/internal/onboarding/stripe/status', internal('stripeStatus', (o, b) => o.stripeStatus(s(b.accountRef))));
  app.post('/internal/onboarding/paypal/url', internal('paypalAuthorizeUrl', async (o, b) => ({ url: await o.paypalAuthorizeUrl({ state: s(b.state), redirectUri: s(b.redirectUri) }) })));
  app.post('/internal/onboarding/paypal/complete', internal('paypalComplete', (o, b) => o.paypalComplete({ code: s(b.code), redirectUri: s(b.redirectUri) })));

  return app;
}
