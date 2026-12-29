import type { Db } from '@caspally/db';
import { parseCsv } from '@caspally/importers';
import { compareToExpected, parseUsd, type ReplayReport } from '@caspally/pay-engine';
import { audit, getRun, loadStoredResult } from './calculate.ts';
import { PayRunError, type Actor } from './errors.ts';

export interface ShadowReport extends ReplayReport {
  rowsRead: number;
  problems: string[];
  diffs: Array<ReplayReport['diffs'][number] & { name?: string }>;
}

const ID_COLUMNS = ['contractor_id', 'contractor', 'id', 'email', 'contractor_email'];
const AMOUNT_COLUMNS = ['amount', 'amount_usd', 'total', 'total_usd', 'pay', 'usd'];

/**
 * Reads the totals finance worked out by hand: a CSV with a contractor column (Caspally id or email)
 * and an amount column in USD. Several rows for one contractor are added together.
 */
export function parseManualTotals(csv: string, emailToId: Map<string, string>): { expected: Record<string, number>; rowsRead: number; problems: string[] } {
  const { headers, rows } = parseCsv(csv);
  const norm = (h: string) => h.trim().toLowerCase().replace(/[\s-]+/g, '_');
  const idCol = headers.find((h) => ID_COLUMNS.includes(norm(h)));
  const amountCol = headers.find((h) => AMOUNT_COLUMNS.includes(norm(h)));
  if (!idCol || !amountCol) throw new PayRunError('invalid', `The CSV needs a contractor column (${ID_COLUMNS.join(', ')}) and an amount column (${AMOUNT_COLUMNS.join(', ')}).`);
  const expected: Record<string, number> = {};
  const problems: string[] = [];
  rows.forEach((r, i) => {
    const line = i + 2;
    const rawId = (r[idCol] ?? '').trim();
    const rawAmount = (r[amountCol] ?? '').trim().replace(/^\$/, '').replace(/,/g, '');
    if (!rawId && !rawAmount) return;
    const id = rawId.includes('@') ? emailToId.get(rawId.toLowerCase()) : rawId;
    if (!id) return void problems.push(`Row ${line}: no contractor with email ${rawId}`);
    try {
      expected[id] = (expected[id] ?? 0) + parseUsd(rawAmount);
    } catch {
      problems.push(`Row ${line}: "${r[amountCol]}" is not an amount`);
    }
  });
  return { expected, rowsRead: rows.length, problems };
}

/** Compares the run's current calculation with finance's manual totals and stores the report. */
export async function compareShadow(db: Db, actor: Actor, runId: string, input: { csv: string; sourceName?: string }): Promise<ShadowReport> {
  if (actor.role !== 'finance') throw new PayRunError('forbidden', 'Only finance can run a shadow comparison.');
  return db.transaction(async (tx) => {
    const run = await getRun(tx, runId);
    const calcId = run.approved_calculation_id ?? run.current_calculation_id;
    if (!calcId) throw new PayRunError('conflict', 'Calculate the run first.');
    const { stored } = await loadStoredResult(tx, calcId);
    const contractors = (await tx.query<{ id: string; email: string | null; display_name: string }>(`SELECT id, email, display_name FROM contractors`)).rows;
    const emailToId = new Map(contractors.filter((c) => c.email).map((c) => [(c.email as string).toLowerCase(), c.id]));
    const nameOf = new Map(contractors.map((c) => [c.id, c.display_name]));
    const parsed = parseManualTotals(input.csv, emailToId);
    // Once approved, compare what the run actually pays: held contractors are paid in a later run,
    // just as they are in the manual process.
    let engine = stored.engine;
    if (run.approved_calculation_id) {
      const paid = new Set((await tx.query<{ contractor_id: string }>(`SELECT contractor_id FROM payouts WHERE run_id = $1`, [runId])).rows.map((r) => r.contractor_id));
      const payments = engine.payments.filter((p) => paid.has(p.contractorId));
      engine = { ...engine, payments, totals: { ...engine.totals, totalCents: payments.reduce((s, p) => s + p.totalCents, 0) } };
    }
    const base = compareToExpected(engine, parsed.expected);
    const report: ShadowReport = {
      ...base,
      rowsRead: parsed.rowsRead,
      problems: parsed.problems,
      diffs: base.diffs.map((d) => {
        const name = nameOf.get(d.contractorId);
        return name ? { ...d, name } : d;
      }),
    };
    const matches = report.matches && report.problems.length === 0;
    await tx.query(`INSERT INTO shadow_comparisons (run_id, calculation_id, uploaded_by, source_name, matches, report) VALUES ($1, $2, $3, $4, $5, $6)`, [
      runId,
      calcId,
      actor.id,
      input.sourceName ?? null,
      matches,
      JSON.stringify(report),
    ]);
    await audit(tx, actor.id, 'shadow_compared', 'pay_run', runId, null, { calculationId: calcId, matches, diffs: report.diffs.length, problems: report.problems.length, sourceName: input.sourceName ?? null });
    return report;
  });
}
