/**
 * Pulls tracked time from Hubstaff for a date range and links it to tasks.
 * Usage: HUBSTAFF_ACCESS_TOKEN=… HUBSTAFF_ORG_ID=… npm run import:hubstaff -- --from 2026-12-14 --to 2026-12-21 [--by your-staff-id]
 * --to is exclusive. Safe to re-run for the same range.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createHubstaffClient, importFromHubstaff } from '../packages/importers/src/index.ts';
import { arg, openDb } from './lib/open-db.ts';

const token = process.env.HUBSTAFF_ACCESS_TOKEN;
const org = process.env.HUBSTAFF_ORG_ID;
const from = arg('from');
const to = arg('to');
if (!token || !org || !from || !to) {
  console.error('Usage: HUBSTAFF_ACCESS_TOKEN=… HUBSTAFF_ORG_ID=… npm run import:hubstaff -- --from YYYY-MM-DD --to YYYY-MM-DD');
  process.exit(2);
}
if (!existsSync('config/hubstaff.json')) {
  console.error('Create config/hubstaff.json from config/hubstaff.example.json first.');
  process.exit(2);
}
const { projects } = JSON.parse(readFileSync('config/hubstaff.json', 'utf8')) as { projects: Record<string, string> };
const db = await openDb();
try {
  const stats = await importFromHubstaff(db, createHubstaffClient({ accessToken: token, organizationId: org }), {
    from: new Date(`${from}T00:00:00Z`),
    to: new Date(`${to}T00:00:00Z`),
    projectMap: projects,
    startedBy: arg('by') ?? 'cli',
  });
  console.log(`Imported ${stats.activities} activity slots. Members matched to contractors: ${stats.usersMapped}; not matched: ${stats.usersUnmatched}.`);
  const l = stats.link;
  console.log(`Linked ${l.linked} of ${l.slots} slots to tasks. No task that day: ${l.noTask}. More than one task that day: ${l.ambiguous}. Unmapped member or project: ${l.unmapped}. Tasks updated: ${l.tasksRebuilt}.`);
  if (l.changedAfterReview.length) console.log(`Tracked time changed on ${l.changedAfterReview.length} already-reviewed task(s); the pay run uses the new time: ${l.changedAfterReview.join(', ')}`);
} finally {
  await db.close();
}
