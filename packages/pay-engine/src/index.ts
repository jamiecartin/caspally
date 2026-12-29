export * from './types.ts';
export { parseUsd, formatUsd, prorate, applyBps, type Cents } from './money.ts';
export { priceTask, findRate, workCents, isApproved } from './pricing.ts';
export { computeBonuses, bonusAmountFor } from './bonuses.ts';
export { calculateRun, claimMismatch, DEFAULT_THRESHOLDS } from './run.ts';

/** Recorded on every stored calculation and approved run. Bump when pay results can change. */
export const ENGINE_VERSION = '0.4.0';
export { validateRunInput, RunInputError, bonusProblems } from './validate.ts';
export { compareToExpected, type ReplayReport, type ReplayDiff } from './replay.ts';
export { parseProjectConfig, ProjectConfigError, type ProjectConfigFile, type ParsedProject } from './config.ts';
