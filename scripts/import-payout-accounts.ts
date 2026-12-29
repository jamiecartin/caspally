/**
 * One-time import of current contractors' payout accounts from Caspally's payout records (CSV).
 * Usage: npm run import:payout-accounts -- --file accounts.csv [--apply] [--replace] [--by your-staff-id]
 *
 * Columns: contractor (Caspally id or email), rail (paypal or stripe), account (PayPal email or payer
 * id, or Stripe acct_ id), and optionally verified (yes or no; default yes). Bank details are refused.
 * Without --apply nothing is written: it shows what would change. Safe to re-run.
 */
import { readFileSync } from 'node:fs';
import { importAccounts, parseAccountCsv } from '../packages/payouts/src/index.ts';
import { arg, openDb } from './lib/open-db.ts';

const file = arg('file');
if (!file) {
  console.error('Usage: npm run import:payout-accounts -- --file accounts.csv [--apply] [--replace] [--by your-staff-id]');
  process.exit(2);
}
const apply = process.argv.includes('--apply');
const db = await openDb();
try {
  const contractors = (await db.query<{ id: string; email: string | null }>(`SELECT id, email FROM contractors`)).rows;
  const { rows, problems } = parseAccountCsv(readFileSync(file, 'utf8'), contractors);
  for (const p of problems) console.log(p);
  const r = await importAccounts(db, rows, { by: arg('by') ?? 'import-cli', replace: process.argv.includes('--replace'), dryRun: !apply });
  for (const s of r.skipped) console.log(`Line ${s.line}: ${s.contractorId} skipped: ${s.reason}`);
  console.log(`${apply ? '' : 'Dry run (add --apply to write): '}${r.added} added, ${r.replaced} replaced, ${r.unchanged} unchanged, ${r.skipped.length} skipped, ${problems.length} problem line(s).`);
  if (problems.length) process.exitCode = 1;
} finally {
  await db.close();
}
