/**
 * The weekly pay run from the command line.
 *   npm run pay-run -- job                   Create and calculate the latest week's run. Schedule hourly.
 *   npm run pay-run -- calculate 2026-W50    Recalculate a run now (as the job).
 *   npm run pay-run -- status 2026-W50       Totals and what still blocks approval.
 * Confirmation, exceptions and approval happen in the finance console, where each person signs in.
 */
import { calculate, JOB_ACTOR, readiness, runView, runWeeklyJob } from '../packages/payrun/src/index.ts';
import { formatUsd } from '../packages/pay-engine/src/index.ts';
import { openDb } from './lib/open-db.ts';

const [command, runId] = process.argv.slice(2);
const usage = 'Usage: npm run pay-run -- job | calculate <run id> | status <run id>';
if (!command || (command !== 'job' && !runId)) {
  console.error(usage);
  process.exit(2);
}

const db = await openDb();
try {
  if (command === 'job') {
    const out = await runWeeklyJob(db);
    if (out.created) console.log(`Created run ${out.runId}.`);
    if (out.skipped) console.log(`${out.runId}: ${out.skipped}.`);
    if (out.calculation) {
      const c = out.calculation;
      console.log(`${out.runId}: ${c.kind} calculation ${c.unchanged ? 'unchanged' : 'stored'}: ${formatUsd(c.totalCents)}, ${c.flaggedCount} flagged.`);
      if (c.blockedBy) console.log(`Not official yet: approve ${c.blockedBy.join(', ')} first.`);
    }
  } else if (command === 'calculate') {
    const c = await calculate(db, runId as string, { by: JOB_ACTOR });
    console.log(`${runId}: ${c.kind} calculation ${c.unchanged ? 'unchanged' : 'stored'}: ${formatUsd(c.totalCents)}, ${c.flaggedCount} flagged.`);
  } else if (command === 'status') {
    const v = await runView(db, runId as string, { id: JOB_ACTOR, role: 'finance', projectIds: 'all' });
    const r = await readiness(db, runId as string);
    console.log(`${runId}: ${v.run.status}${v.calculation ? ` (${v.calculation.kind} calculation ${v.calculation.id})` : ''}`);
    if (v.totals) console.log(`Total ${formatUsd(v.totals.totalCents)} to ${v.totals.contractors} contractors; ${v.totals.flaggedContractors} flagged; ${v.totals.heldContractors} held.`);
    for (const p of v.projects) console.log(`  ${p.name}: ${formatUsd(p.stats.cents)} ${p.confirmation?.current ? `confirmed by ${p.confirmation.byName}` : 'not confirmed'}`);
    console.log(r.ready ? 'Ready for finance approval.' : `Blocked: ${r.blockers.join(' ')}`);
  } else {
    console.error(usage);
    process.exit(2);
  }
} finally {
  await db.close();
}
