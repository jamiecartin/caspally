/**
 * Starts the payout service: the only process with PayPal and Stripe credentials.
 *   DATABASE_URL=postgres://… CASPALLY_STRIPE_SECRET_KEY=… CASPALLY_PAYPAL_CLIENT_ID=… node apps/payouts/src/main.ts
 *
 * Every CASPALLY_PAYOUT_SECONDS (default 60) it sends payouts whose release time has passed and checks
 * pending or unanswered ones with the provider. It also receives provider webhooks on PORT (default 8788):
 *   POST /webhooks/stripe   (CASPALLY_STRIPE_WEBHOOK_SECRET)
 *   POST /webhooks/paypal   (CASPALLY_PAYPAL_WEBHOOK_ID)
 *
 * It needs PostgreSQL: a PGlite development database can only be opened by one process, so in
 * development the API runs the same loop with the development providers (CASPALLY_PAYOUT_SECONDS there).
 */
import { migrate, openPostgres } from '@caspally/db';
import { providersFromEnv, reconcile, sendDue } from '@caspally/payouts';
import { buildPayoutServer } from './server.ts';

const env = process.env;
if (!env.DATABASE_URL) {
  console.error('The payout service needs DATABASE_URL (PostgreSQL). For local development, run the API with CASPALLY_PAYOUT_SECONDS instead.');
  process.exit(1);
}
const config = providersFromEnv(env);
for (const line of config.summary) console.log(line);
if (env.NODE_ENV === 'production' && !config.providers.paypal && !config.providers.stripe) {
  console.error('No payout provider is set up.');
  process.exit(1);
}

const db = await openPostgres(env.DATABASE_URL);
await migrate(db);

const seconds = Number(env.CASPALLY_PAYOUT_SECONDS ?? 60);
let running = false;
const tick = async () => {
  if (running) return; // never overlap passes
  running = true;
  try {
    const sent = await sendDue(db, config.providers);
    const checked = await reconcile(db, config.providers);
    const did = (o: typeof sent) => o.sent + o.paid + o.unclaimed + o.failed + o.returned;
    if (sent.paused) console.log('Payouts are paused by finance.');
    if (did(sent) || did(checked)) console.log(`Payouts: sent ${sent.sent}, paid ${sent.paid + checked.paid}, unclaimed ${sent.unclaimed + checked.unclaimed}, failed ${sent.failed + checked.failed}, returned ${checked.returned}, waiting ${sent.waiting}`);
    for (const n of [...sent.notes, ...checked.notes]) console.log(n);
  } catch (e) {
    console.error('Payout pass failed:', e);
  } finally {
    running = false;
  }
};
await tick();
const timer = setInterval(() => void tick(), seconds * 1000);

// The API reaches account onboarding here with CASPALLY_PAYOUT_SERVICE_TOKEN; keep these routes on the private network.
const app = buildPayoutServer({ db, ...config.webhooks, onboarding: config.onboarding, ...(env.CASPALLY_PAYOUT_SERVICE_TOKEN ? { serviceToken: env.CASPALLY_PAYOUT_SERVICE_TOKEN } : {}), logger: true });
await app.listen({ port: Number(env.PORT ?? 8788), host: env.HOST ?? '127.0.0.1' });

const shutdown = async () => {
  clearInterval(timer);
  await app.close();
  await db.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
