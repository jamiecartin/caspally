import type { Cents } from './money.ts';

/** ISO 8601 timestamp in UTC, for example "2026-12-14T09:30:00Z". */
export type Iso = string;

export type PayModel =
  /** Tracked hours × hourly rate, approved tasks only. */
  | { type: 'hourly'; hourlyCents: Cents }
  /** A fixed amount per approved task, regardless of hours. */
  | { type: 'per_task'; perTaskCents: Cents }
  /** A guaranteed amount per reviewed task (approved or rejected) plus tracked hours × hourly rate if approved. */
  | { type: 'hybrid'; guaranteedCents: Cents; hourlyCents: Cents };

/** A project's pay terms for a period. Never edited once used; a change is a new version. */
export interface RateVersion {
  id: string;
  projectId: string;
  /** Set for a per-contractor override; it wins over the project rate. */
  contractorId?: string;
  model: PayModel;
  effectiveFrom: Iso;
  /** Exclusive. Open-ended when absent. */
  effectiveTo?: Iso;
}

export type ReviewStatus = 'submitted' | 'auto_approved' | 'approved' | 'rejected';

export interface Task {
  id: string;
  projectId: string;
  contractorId: string;
  /** When the work happened. Selects the rate version and bonus windows. */
  workedAt: Iso;
  trackedSeconds: number;
  /** Share of 10-minute blocks with keyboard or mouse input, 0–100. */
  activityPercent: number;
  /** Time the contractor claimed for the task, when known. Compared with tracked time on hourly and hybrid work. */
  claimedSeconds?: number;
  status: ReviewStatus;
  /** Required for every status except "submitted". */
  reviewedAt?: Iso;
  /** Set once the task has been settled in a pay run. Settled tasks are never priced again. */
  paidInRunId?: string;
  /** The contractor has an open appeal against the decision. The task waits (rolls over) until it is decided. */
  underAppeal?: boolean;
}

/** A correction approved by a person, paid once as its own line. Positive only: paid errors are absorbed. */
export interface Adjustment {
  id: string;
  contractorId: string;
  projectId: string;
  amountCents: Cents;
  reason: string;
  approvedBy: string;
  taskId?: string;
}

export type BonusRuleBody =
  /** Extra amount per approved hour. */
  | { template: 'hourly_uplift'; centsPerHour: Cents }
  /** Multiplies work pay for approved work done on certain UTC days and/or hours. 12500 = 1.25×. */
  | { template: 'window_multiplier'; multiplierBps: number; daysUtc?: number[]; hoursUtc?: { from: number; to: number } }
  /** A fixed amount once a contractor reaches a number of approved tasks in the run. */
  | { template: 'task_count'; threshold: number; cents: Cents }
  /** A percentage of work pay for contractors at or above an approval rate. */
  | { template: 'quality'; minApprovalBps: number; minReviewedTasks: number; percentBps: number }
  /** A fixed amount to named contractors, paid once. */
  | { template: 'one_time'; contractorIds: string[]; cents: Cents };

export type BonusStatus = 'requested' | 'approved' | 'declined' | 'ended';

export interface BonusRule {
  id: string;
  projectId: string;
  status: BonusStatus;
  startsAt: Iso;
  /** Exclusive. */
  endsAt: Iso;
  capCents?: Cents;
  rule: BonusRuleBody;
}

export type Rail = 'paypal' | 'stripe';

export interface Contractor {
  id: string;
  payout?: { rail: Rail; verified: boolean };
  taxFormComplete: boolean;
  fourWeekAverageCents?: Cents;
}

export interface ExceptionThresholds {
  /** Flag when tracked hours in the pay week exceed this. */
  maxWeeklyHours: number;
  /** Flag when the payment exceeds this multiple of the 4-week average. */
  spikeMultiple: number;
  /** Flag approved sessions with activity below this percentage. */
  minActivityPercent: number;
  /** Claimed and tracked time match when within this many seconds… */
  claimToleranceSeconds: number;
  /** …or within this percentage of tracked time, whichever is larger. */
  claimTolerancePercent: number;
}

export interface RunInput {
  runId: string;
  /** Monday 00:00 UTC that starts the pay week. */
  periodStart: Iso;
  /** Review decisions at or before this moment are in the run. */
  cutoff: Iso;
  tasks: Task[];
  rates: RateVersion[];
  bonuses: BonusRule[];
  contractors: Contractor[];
  thresholds?: Partial<ExceptionThresholds>;
  /** Bonus amounts already paid in earlier runs, by bonus id, for caps. */
  bonusSpentCents?: Record<string, Cents>;
  /** One-time bonuses already paid. */
  oneTimePaid?: Array<{ bonusId: string; contractorId: string }>;
  /** Approved, unpaid adjustments. Each is paid in full in this run. */
  adjustments?: Adjustment[];
}

export type LineType = 'work' | 'guaranteed' | 'bonus' | 'adjustment';

export interface PayLine {
  contractorId: string;
  projectId: string;
  type: LineType;
  amountCents: Cents;
  taskId?: string;
  rateVersionId?: string;
  bonusId?: string;
  adjustmentId?: string;
  /** Plain-language explanation shown to finance and the contractor. */
  detail: string;
}

export type FlagCode =
  | 'high_hours'
  | 'pay_spike'
  | 'low_activity'
  | 'no_payout_account'
  | 'tax_form_missing'
  | 'pricing_error'
  | 'unknown_contractor'
  | 'hours_mismatch';

export interface Flag {
  code: FlagCode;
  message: string;
}

export interface ContractorPayment {
  contractorId: string;
  totalCents: Cents;
  lines: PayLine[];
  flags: Flag[];
  rail?: Rail;
  trackedSecondsInPeriod: number;
}

export interface RolledOverTask {
  taskId: string;
  contractorId: string;
  projectId: string;
  reason: 'awaiting_review' | 'reviewed_after_cutoff' | 'under_appeal';
}

export interface RunNotice {
  code: 'bonus_cap_reached' | 'missing_rate';
  message: string;
  bonusId?: string;
  taskId?: string;
}

export interface RailTotal {
  count: number;
  cents: Cents;
}

export interface RunResult {
  runId: string;
  payments: ContractorPayment[];
  rolledOver: RolledOverTask[];
  notices: RunNotice[];
  /** Tasks this run settles. The caller records paidInRunId on them once the run is paid. */
  settledTaskIds: string[];
  /** Adjustments this run pays. The caller records them as paid once the run is approved. */
  settledAdjustmentIds: string[];
  totals: {
    totalCents: Cents;
    /** Payments with no flags, which need no individual review. */
    clearedCents: Cents;
    flaggedCents: Cents;
    contractorsCleared: number;
    contractorsFlagged: number;
    byRail: Record<Rail | 'none', RailTotal>;
    byProject: Record<string, Cents>;
  };
}
