import type { Cents } from './money.ts';
import type { RunResult } from './types.ts';

export interface ReplayDiff {
  contractorId: string;
  engineCents: Cents;
  expectedCents: Cents;
  diffCents: Cents;
}

export interface ReplayReport {
  matches: boolean;
  contractorsCompared: number;
  engineTotalCents: Cents;
  expectedTotalCents: Cents;
  diffs: ReplayDiff[];
}

/**
 * Compares an engine run with the totals finance checked by hand for the same week.
 * The engine can be trusted with a week once it matches to the cent, or every difference is explained.
 */
export function compareToExpected(result: RunResult, expected: Record<string, Cents>): ReplayReport {
  const engine = new Map(result.payments.map((p) => [p.contractorId, p.totalCents]));
  const ids = [...new Set([...engine.keys(), ...Object.keys(expected)])].sort();
  const diffs: ReplayDiff[] = [];
  for (const contractorId of ids) {
    const engineCents = engine.get(contractorId) ?? 0;
    const expectedCents = expected[contractorId] ?? 0;
    if (engineCents !== expectedCents) diffs.push({ contractorId, engineCents, expectedCents, diffCents: engineCents - expectedCents });
  }
  return {
    matches: diffs.length === 0,
    contractorsCompared: ids.length,
    engineTotalCents: result.totals.totalCents,
    expectedTotalCents: Object.values(expected).reduce((s, c) => s + c, 0),
    diffs,
  };
}
