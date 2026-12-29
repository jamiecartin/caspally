/**
 * Starts the Caspally API.
 *   Development:  CASPALLY_DEV_AUTH=1 node apps/api/src/main.ts --seed
 *   Uses PostgreSQL when DATABASE_URL is set, otherwise PGlite stored in .data/pglite.
 */
import { migrate, openFromEnv } from '@caspally/db';
import { deliverDigests, deliverPending, devOutboxMailer, notifyReviewDecisions, sesMailerFromEnv } from '@caspally/notify';
import { devOnboarding, devProvider, httpOnboarding, reconcile, sendDue } from '@caspally/payouts';
import { taxKeyringFromEnv } from '@caspally/workflow';
import { runWeeklyJob } from '@caspally/payrun';
import { mkdirSync } from 'node:fs';
import { devContractorAuth, devHeaderAuth } from './auth.ts';
import { seedDevData } from './seed.ts';
import { buildServer } from './server.ts';

const env = process.env;
const devAuth = env.CASPALLY_DEV_AUTH === '1';
if (devAuth && env.NODE_ENV === 'production') {
  console.error('CASPALLY_DEV_AUTH cannot be used with NODE_ENV=production.');
  process.exit(1);
}
if (!devAuth) {
  console.error('Production sign-in (single sign-on) is not built yet. For local development, start with CASPALLY_DEV_AUTH=1.');
  process.exit(1);
}

const root = new URL('../../../', import.meta.url).pathname;
let dataDir: string | undefined;
if (!env.DATABASE_URL) {
  dataDir = `${root}.data/pglite`;
  mkdirSync(dataDir, { recursive: true });
}
const db = await openFromEnv(env, dataDir);
const applied = await migrate(db);
if (applied.length) console.log(`Applied migrations: ${applied.join(', ')}`);

if (process.argv.includes('--seed')) {
  if (env.DATABASE_URL && env.NODE_ENV === 'production') throw new Error('Refusing to seed a production database.');
  const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM projects`);
  if ((rows[0]?.n ?? 0) === 0) {
    await seedDevData(db, `${root}config/projects`);
    console.log('Seeded fictional development data.');
  }
}

// The weekly pay run job. In production run it from a scheduler (npm run pay-run -- job); for local
// development, CASPALLY_PAYRUN_JOB_MINUTES runs it inside the API process.
const jobMinutes = Number(env.CASPALLY_PAYRUN_JOB_MINUTES ?? 0);
let jobTimer: NodeJS.Timeout | undefined;
if (jobMinutes > 0) {
  const tick = async () => {
    try {
      const out = await runWeeklyJob(db);
      console.log(`Pay run job: ${out.runId}${out.calculation ? ` ${out.calculation.kind} ${out.calculation.unchanged ? 'unchanged' : 'recalculated'}` : ` (${out.skipped})`}`);
    } catch (e) {
      console.error('Pay run job failed:', e);
    }
  };
  await tick();
  jobTimer = setInterval(() => void tick(), jobMinutes * 60_000);
}

// Notifications: review outcomes become notifications, then emails go out (immediately, or in the
// daily digest at CASPALLY_DIGEST_HOUR_UTC). Emails go through Amazon SES when CASPALLY_SES_REGION and
// CASPALLY_EMAIL_FROM are set (AWS credentials from the standard AWS_* variables); otherwise they are
// written to .data/outbox.jsonl. In production run this from a scheduler too.
const notifySeconds = Number(env.CASPALLY_NOTIFY_SECONDS ?? 0);
let notifyTimer: NodeJS.Timeout | undefined;
if (notifySeconds > 0) {
  const ses = sesMailerFromEnv(env);
  if (!ses && env.NODE_ENV === 'production') {
    console.error('Notifications need email in production: set CASPALLY_SES_REGION, CASPALLY_EMAIL_FROM and AWS credentials.');
    process.exit(1);
  }
  mkdirSync(`${root}.data`, { recursive: true });
  const outbox = ses ? 'Amazon SES' : '.data/outbox.jsonl';
  console.log(`Notification emails go to ${outbox}.`);
  const mailer = ses ?? (await devOutboxMailer(`${root}.data/outbox.jsonl`));
  const digestHour = Number(env.CASPALLY_DIGEST_HOUR_UTC ?? 16);
  let lastDigestDay = '';
  const tick = async () => {
    try {
      await notifyReviewDecisions(db);
      const sent = await deliverPending(db, mailer);
      const now = new Date();
      const today = now.toISOString().slice(0, 10);
      if (now.getUTCHours() >= digestHour && lastDigestDay !== today) {
        lastDigestDay = today;
        const d = await deliverDigests(db, mailer);
        if (d.sent) console.log(`Digest emails sent to ${outbox}: ${d.sent}`);
      }
      if (sent.sent || sent.failed) console.log(`Emails sent to ${outbox}: ${sent.sent}${sent.failed ? `, failed: ${sent.failed}` : ''}`);
    } catch (e) {
      console.error('Notification job failed:', e);
    }
  };
  await tick();
  notifyTimer = setInterval(() => void tick(), notifySeconds * 1000);
}

// Payouts, development only: the API runs the payout loop with providers that move no money and log
// to .data/payouts-dev.jsonl. Real PayPal and Stripe credentials belong to the payout service
// (apps/payouts), never to the API.
const payoutSeconds = Number(env.CASPALLY_PAYOUT_SECONDS ?? 0);
let payoutTimer: NodeJS.Timeout | undefined;
if (payoutSeconds > 0) {
  if (env.NODE_ENV === 'production' || env.CASPALLY_PAYPAL_CLIENT_SECRET || env.CASPALLY_STRIPE_SECRET_KEY) {
    console.error('The API only runs development payouts. Run the payout service (apps/payouts) for real ones.');
    process.exit(1);
  }
  mkdirSync(`${root}.data`, { recursive: true });
  const logFile = `${root}.data/payouts-dev.jsonl`;
  const providers = { paypal: devProvider('paypal', { logFile }), stripe: devProvider('stripe', { logFile }) };
  console.log('Development payouts (no money moves) are logged to .data/payouts-dev.jsonl.');
  const tick = async () => {
    try {
      const a = await sendDue(db, providers);
      // PayPal confirmations are checked a minute later in development rather than an hour.
      const b = await reconcile(db, providers, { staleMinutes: 1, pollMinutes: 1 });
      const n = a.sent + a.paid + a.failed + b.paid + b.failed + b.returned;
      if (n) console.log(`Development payouts: sent ${a.sent}, paid ${a.paid + b.paid}, failed ${a.failed + b.failed}`);
    } catch (e) {
      console.error('Payout pass failed:', e);
    }
  };
  await tick();
  payoutTimer = setInterval(() => void tick(), payoutSeconds * 1000);
}

// Connecting payout accounts goes through the payout service, which holds the provider credentials
// (CASPALLY_PAYOUT_SERVICE_URL and CASPALLY_PAYOUT_SERVICE_TOKEN). In development, stand-ins connect at once.
const onboarding = env.CASPALLY_PAYOUT_SERVICE_URL && env.CASPALLY_PAYOUT_SERVICE_TOKEN
  ? httpOnboarding({ baseUrl: env.CASPALLY_PAYOUT_SERVICE_URL, token: env.CASPALLY_PAYOUT_SERVICE_TOKEN })
  : env.NODE_ENV === 'production' ? undefined : devOnboarding();
// Tax ids are encrypted with CASPALLY_TAX_KEYS; development uses a random key kept in .data/tax-dev.key.
mkdirSync(`${root}.data`, { recursive: true });
const taxKeys = taxKeyringFromEnv(env, { devKeyFile: `${root}.data/tax-dev.key` });
if (!taxKeys && env.NODE_ENV === 'production') {
  console.error('Set CASPALLY_TAX_KEYS so tax forms can be accepted.');
  process.exit(1);
}

const app = buildServer({
  db,
  auth: devHeaderAuth(db),
  contractorAuth: devContractorAuth(db),
  ...(env.CASPALLY_SERVICE_TOKEN ? { serviceToken: env.CASPALLY_SERVICE_TOKEN } : {}),
  ...(onboarding ? { onboarding } : {}),
  taxKeys,
  portalUrl: env.CASPALLY_PORTAL_URL ?? 'http://localhost:5173',
  logger: true,
});
const port = Number(env.PORT ?? 8787);
await app.listen({ port, host: '127.0.0.1' });

const shutdown = async () => {
  if (jobTimer) clearInterval(jobTimer);
  if (notifyTimer) clearInterval(notifyTimer);
  if (payoutTimer) clearInterval(payoutTimer);
  await app.close();
  await db.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
