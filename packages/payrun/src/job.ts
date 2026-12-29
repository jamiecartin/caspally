import type { Db } from '@caspally/db';
import { calculate, ensureRun, type CalculationOutcome } from './calculate.ts';
import { JOB_ACTOR } from './errors.ts';
import { latestClosedPeriodStart } from './weeks.ts';

export interface JobOutcome {
  runId: string;
  created: boolean;
  calculation?: CalculationOutcome;
  skipped?: string;
}

/**
 * The weekly run job. Safe to run as often as you like (hourly is a good default):
 * - creates the run for the work week that just ended
 * - before the review cut-off, keeps a preview calculation up to date
 * - after the cut-off, makes the official calculation once; later recalculations are finance's call,
 *   so numbers do not move under leads who are confirming them
 */
export async function runWeeklyJob(db: Db, now = new Date()): Promise<JobOutcome> {
  const { runId, created } = await ensureRun(db, latestClosedPeriodStart(now), JOB_ACTOR);
  const run = (await db.query<{ status: string; kind: string | null }>(
    `SELECT r.status, c.kind FROM pay_runs r LEFT JOIN run_calculations c ON c.id = r.current_calculation_id WHERE r.id = $1`,
    [runId],
  )).rows[0];
  if (!run) return { runId, created, skipped: 'run not found' };
  if (run.status === 'calculated' || run.kind === 'official') return { runId, created, skipped: 'official calculation already made' };
  if (run.status !== 'open') return { runId, created, skipped: `run is ${run.status}` };
  return { runId, created, calculation: await calculate(db, runId, { by: JOB_ACTOR, now }) };
}
