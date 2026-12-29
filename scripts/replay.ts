/**
 * Replays a past week through the pay engine and compares it with what finance paid.
 * Usage: npm run replay -- fixtures/sample-week.json
 *
 * The file holds { input: RunInput without rates, expectedCents: { contractorId: cents } }.
 * Rates come from config/projects, so the replay also tests the signed-off pay terms.
 */
import { readFileSync } from 'node:fs';
import { calculateRun, compareToExpected, formatUsd, type RunInput } from '../packages/pay-engine/src/index.ts';
import { loadProjects } from './lib/projects.ts';

const file = process.argv[2];
if (!file) {
  console.error('Usage: npm run replay -- <week.json>');
  process.exit(2);
}

const { projects, problems } = loadProjects();
if (problems.length) {
  console.error(`Fix project config first:\n${problems.join('\n')}`);
  process.exit(1);
}

const week = JSON.parse(readFileSync(file, 'utf8')) as { input: Omit<RunInput, 'rates'>; expectedCents: Record<string, number> };
const result = calculateRun({ ...week.input, rates: projects.flatMap((p) => p.rates) });
const report = compareToExpected(result, week.expectedCents);

const pad = (s: string, n: number) => s.padEnd(n);
const padL = (s: string, n: number) => s.padStart(n);
console.log(`Run ${result.runId}: ${result.payments.length} payments, ${result.rolledOver.length} tasks rolled over, ${result.totals.contractorsFlagged} flagged`);
console.log(`${pad('Contractor', 14)}${padL('Engine', 14)}${padL('Finance', 14)}${padL('Difference', 14)}`);
for (const p of result.payments) {
  const expected = week.expectedCents[p.contractorId] ?? 0;
  const diff = p.totalCents - expected;
  console.log(`${pad(p.contractorId, 14)}${padL(formatUsd(p.totalCents), 14)}${padL(formatUsd(expected), 14)}${padL(diff ? formatUsd(diff) : '—', 14)}${p.flags.length ? '  flags: ' + p.flags.map((f) => f.code).join(', ') : ''}`);
}
for (const d of report.diffs.filter((d) => !result.payments.some((p) => p.contractorId === d.contractorId))) {
  console.log(`${pad(d.contractorId, 14)}${padL(formatUsd(0), 14)}${padL(formatUsd(d.expectedCents), 14)}${padL(formatUsd(d.diffCents), 14)}  not in engine run`);
}
console.log(`${pad('Total', 14)}${padL(formatUsd(report.engineTotalCents), 14)}${padL(formatUsd(report.expectedTotalCents), 14)}`);
for (const n of result.notices) console.log(`Notice: ${n.message}`);

if (report.matches) console.log('\nMatch: every contractor agrees to the cent.');
else {
  console.error(`\nMismatch: ${report.diffs.length} contractor${report.diffs.length > 1 ? 's' : ''} differ. Each difference needs an explanation.`);
  process.exit(1);
}
