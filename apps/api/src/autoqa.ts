import { createHash } from 'node:crypto';

export type AutoQaOutcome = 'auto_approved' | 'spot_check' | 'needs_review';

/**
 * Picks spot checks deterministically from the task id, so the same task always gets the same answer
 * and nobody can resubmit to dodge a spot check. percent is 0–100.
 */
export function isSpotCheck(taskId: string, percent: number): boolean {
  if (percent <= 0) return false;
  if (percent >= 100) return true;
  const bucket = createHash('sha256').update(`spot-check:${taskId}`).digest().readUInt32BE(0) % 10000;
  return bucket < Math.round(percent * 100);
}

/** At or above the project's threshold, a task is auto-approved unless it is picked for a spot check. */
export function autoQaOutcome(taskId: string, score: number, threshold: number, spotCheckPercent: number): AutoQaOutcome {
  if (score < threshold) return 'needs_review';
  return isSpotCheck(taskId, spotCheckPercent) ? 'spot_check' : 'auto_approved';
}
