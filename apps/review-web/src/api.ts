export interface Me {
  id: string;
  displayName: string;
  role: 'reviewer' | 'lead' | 'finance' | 'admin';
  projectIds: string[] | 'all';
}

export interface Project {
  id: string;
  name: string;
  work_description: string;
  auto_approve_score: number;
  spot_check_percent: number;
  escalate_after_days: number;
  waiting: number;
}

export interface QueueItem {
  id: string;
  project_id: string;
  project_name: string;
  contractor_id: string;
  contractor_name: string;
  country_code: string;
  work_date: string | null;
  submitted_at: string;
  claimed_seconds: number | null;
  auto_qa_score: number | null;
  spot_check: boolean;
  tracked_seconds: number;
  activity_percent: number | null;
  days_waiting: number;
}

export interface TaskDetail {
  task: QueueItem & { work_description: string; output_ref: string | null; auto_approve_score: number; status: string };
  trackedSeconds: number;
  sessions: Array<{ id: string; started_at: string; ended_at: string; tracked_seconds: number; source: string }>;
  blocks: Array<{ session_id: string; block_start: string; activity_percent: number }>;
  screenshots: Array<{ id: string; captured_at: string; blurred: boolean }>;
  decisions: Array<{ decision: string; reviewer: string; reason_code: string | null; note: string | null; decided_at: string; source: string }>;
  pay: { rateVersionId: string; ifApprovedCents: number; ifRejectedCents: number; model: { type: string } } | null;
}

export interface ReasonCode {
  code: string;
  label: string;
}

export interface RunSummary {
  id: string;
  period_start: string;
  cutoff: string;
  status: 'open' | 'calculated' | 'approved' | 'paying' | 'paid' | 'closed';
  total_cents: number | null;
  held_cents: number | null;
  approved_by: string | null;
  approved_at: string | null;
  calculation_kind: 'preview' | 'official' | null;
  contractor_count: number | null;
  flagged_count: number | null;
}

export interface ProjectStats {
  contractors: number;
  approvedTasks: number;
  rejectedTasks: number;
  approvedSeconds: number;
  cents: number;
}

export interface RunException {
  id: string;
  contractorId: string;
  contractorName: string;
  country: string;
  flag: string;
  message: string;
  paymentCents: number;
  resolution: 'include' | 'hold' | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  note: string | null;
  holdOnly: boolean;
}

export interface ShadowReport {
  matches: boolean;
  contractorsCompared: number;
  engineTotalCents: number;
  expectedTotalCents: number;
  rowsRead: number;
  problems: string[];
  diffs: Array<{ contractorId: string; name?: string; engineCents: number; expectedCents: number; diffCents: number }>;
}

export interface RunView {
  run: { id: string; periodStart: string; periodEnd: string; cutoff: string; status: RunSummary['status']; approvedBy: string | null; approvedAt: string | null; paidCents: number | null; heldCents: number | null };
  scope: 'all' | 'projects';
  calculation: { id: string; kind: 'preview' | 'official'; calculatedAt: string; calculatedBy: string } | null;
  totals: {
    totalCents: number;
    contractors: number;
    flaggedContractors: number;
    flaggedCents: number;
    heldContractors: number;
    heldCents: number;
    toPayContractors: number;
    toPayCents: number;
    byRail: Record<'paypal' | 'stripe' | 'none', { count: number; cents: number }> | null;
  } | null;
  previous: { runId: string; totalCents: number } | null;
  projects: Array<{ id: string; name: string; stats: ProjectStats; confirmation: { by: string; byName: string; at: string; cents: number; current: boolean; note: string | null } | null; canConfirm: boolean }>;
  exceptions: RunException[];
  rolledOver: { count: number; awaitingReview: number; reviewedAfterCutoff: number; oldestDays: number } | null;
  notices: Array<{ code: string; message: string }>;
  readiness: { ready: boolean; blockers: string[]; projectsConfirmed: number; projectsTotal: number; exceptionsOpen: number; heldContractors: string[] };
  shadow: {
    comparisonId: string;
    uploadedBy: string;
    uploadedAt: string;
    sourceName: string | null;
    matches: boolean;
    report: ShadowReport;
    explanations: Array<{ contractorId: string; explanation: string; explainedBy: string; explainedAt: string }>;
  } | null;
}

export type Rail = 'paypal' | 'stripe';
export interface ReleaseSlot {
  weekday: number;
  time: string;
}
export interface PlatformSettings {
  payoutMode: 'shadow' | 'live';
  payoutsPaused: boolean;
  payoutSchedule: Record<Rail, ReleaseSlot>;
  blockedCountries: string[];
}
export interface ShadowRunState {
  runId: string;
  status: 'matched' | 'explained' | 'differs' | 'not_compared';
  comparisonId: string | null;
  differences: number;
  explained: number;
  problems: number;
  comparedAt: string | null;
}
export interface GoLiveStatus {
  mode: 'shadow' | 'live';
  needed: number;
  streak: number;
  ready: boolean;
  runs: ShadowRunState[];
  request: { id: string; requestedBy: string; requestedAt: string; note: string | null } | null;
  wentLive: { by: string; confirmedBy: string; at: string } | null;
}
export interface RunPayouts {
  runId: string;
  runStatus: string;
  mode: 'shadow' | 'live' | null;
  paused: boolean;
  releaseAt: Partial<Record<Rail, string>>;
  rails: Array<{ rail: Rail; counts: Record<string, { count: number; cents: number }>; approvedCents: number; paidCents: number; inProgressCents: number; problemCents: number }>;
  problems: Array<{ payoutId: string; contractorId: string; name: string; rail: Rail; amountCents: number; status: string; failureCode: string | null; failureReason: string | null; attempts: number; updatedAt: string }>;
  canClose: boolean;
  closeBlockers: string[];
  closed: { by: string; at: string; note: string | null } | null;
}

export interface PaymentRow {
  contractorId: string;
  name: string;
  country: string;
  totalCents: number;
  rail: string | null;
  flags: string[];
  held: boolean;
  projects: string[];
}

export interface PaymentDetail {
  contractorId: string;
  totalCents: number;
  rail: string | null;
  flags: Array<{ code: string; message: string }>;
  lines: Array<{ projectId: string; type: string; amountCents: number; taskId?: string; bonusId?: string; detail: string }>;
  trackedSecondsInPeriod: number;
}

export interface AuditEvent {
  id: string;
  actor_id: string;
  actor_name: string | null;
  action: string;
  record_type: string;
  record_id: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  at: string;
}

const USER_KEY = 'caspally.devUser';

export function getDevUser(): string {
  try {
    return localStorage.getItem(USER_KEY) ?? '';
  } catch {
    return '';
  }
}

export function setDevUser(id: string): void {
  try {
    if (id) localStorage.setItem(USER_KEY, id);
    else localStorage.removeItem(USER_KEY);
  } catch {
    /* storage unavailable: the choice lasts for this page only */
  }
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const run = (id: string) => `/api/runs/${encodeURIComponent(id)}`;
const post = <T>(path: string, body: unknown = {}) => call<T>(path, { method: 'POST', body: JSON.stringify(body) });

/** Development sign-in: a staff id, or "contractor:<id>" for the contractor portal. */
export function signedInAs(): { kind: 'staff' | 'contractor'; id: string } {
  const v = getDevUser();
  return v.startsWith('contractor:') ? { kind: 'contractor', id: v.slice('contractor:'.length) } : { kind: 'staff', id: v };
}

function authHeaders(): Record<string, string> {
  const who = signedInAs();
  return who.kind === 'contractor' ? { 'X-Caspally-Contractor': who.id } : { 'X-Caspally-User': who.id };
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json', ...authHeaders() };
  if (init.body) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { ...init, headers: { ...headers, ...(init.headers as Record<string, string> | undefined) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (body as { error?: string; message?: string }).error ?? (body as { message?: string }).message ?? `Request failed (${res.status})`);
  return body as T;
}

export const api = {
  me: () => call<Me>('/api/me'),
  projects: () => call<Project[]>('/api/projects'),
  queue: (projectId?: string) => call<QueueItem[]>(`/api/review/queue${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  task: (id: string) => call<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}`),
  reasons: (projectId: string) => call<ReasonCode[]>(`/api/reason-codes?projectId=${encodeURIComponent(projectId)}`),
  decide: (id: string, body: { decision: 'approved' | 'rejected'; reasonCode?: string; note?: string }) =>
    call<{ status: string }>(`/api/tasks/${encodeURIComponent(id)}/decisions`, { method: 'POST', body: JSON.stringify(body) }),

  runs: () => call<RunSummary[]>('/api/runs'),
  run: (id: string) => call<RunView>(run(id)),
  payments: (id: string, q: { filter?: string; q?: string; limit?: number; offset?: number }) => {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, String(v)]));
    return call<{ total: number; rows: PaymentRow[] }>(`${run(id)}/payments?${qs}`);
  },
  payment: (id: string, contractorId: string) => call<PaymentDetail>(`${run(id)}/payments/${encodeURIComponent(contractorId)}`),
  audit: (id: string) => call<AuditEvent[]>(`${run(id)}/audit`),
  recalculate: (id: string) => post<{ kind: string; unchanged: boolean; totalCents: number }>(`${run(id)}/calculate`),
  confirm: (id: string, projectId: string, calculationId: string, note?: string) => post(`${run(id)}/projects/${encodeURIComponent(projectId)}/confirm`, { calculationId, ...(note ? { note } : {}) }),
  resolve: (id: string, exceptionId: string, resolution: 'include' | 'hold', note: string) => post(`${run(id)}/exceptions/${encodeURIComponent(exceptionId)}/resolve`, { resolution, note }),
  hold: (id: string, contractorId: string, note: string) => post(`${run(id)}/holds`, { contractorId, note }),
  release: (id: string, contractorId: string, note: string) => post(`${run(id)}/holds/${encodeURIComponent(contractorId)}/release`, { note }),
  approve: (id: string, calculationId: string, note?: string) =>
    post<{ paidCents: number; paidContractors: number; heldCents: number; heldContractors: number }>(`${run(id)}/approve`, { calculationId, ...(note ? { note } : {}) }),
  shadow: (id: string, csv: string, sourceName?: string) => post<ShadowReport>(`${run(id)}/shadow`, { csv, ...(sourceName ? { sourceName } : {}) }),
  explain: (comparisonId: string, contractorId: string, explanation: string) => post(`/api/shadow/${encodeURIComponent(comparisonId)}/explanations`, { contractorId, explanation }),

  payoutStatus: () => call<{ settings: PlatformSettings; goLive: GoLiveStatus }>('/api/payouts/status'),
  pausePayouts: (paused: boolean, note: string) => post<PlatformSettings>('/api/payouts/pause', { paused, note }),
  setSchedule: (schedule: Record<Rail, ReleaseSlot>, note?: string) => call<PlatformSettings>('/api/payouts/schedule', { method: 'PUT', body: JSON.stringify({ schedule, ...(note ? { note } : {}) }) }),
  backToShadow: (note: string) => post<PlatformSettings>('/api/payouts/shadow-mode', { note }),
  requestGoLive: (note?: string) => post<{ requestId: string }>('/api/go-live/requests', note ? { note } : {}),
  confirmGoLive: (id: string) => post(`/api/go-live/requests/${encodeURIComponent(id)}/confirm`),
  cancelGoLive: (id: string) => post(`/api/go-live/requests/${encodeURIComponent(id)}/cancel`),
  runPayouts: (id: string) => call<RunPayouts>(`${run(id)}/payouts`),
  retryPayout: (payoutId: string, note: string) => post(`/api/payouts/${encodeURIComponent(payoutId)}/retry`, { note }),
  carryOver: (payoutId: string, note: string) => post(`/api/payouts/${encodeURIComponent(payoutId)}/carry-over`, { note }),
  closeRun: (id: string, note?: string) => post(`${run(id)}/close`, note ? { note } : {}),
  /** Downloads the run's CSV. A plain link would not carry the sign-in header. */
  exportCsv: async (id: string) => {
    const res = await fetch(`${run(id)}/export.csv`, { headers: authHeaders() });
    if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => ({}))) as { error?: string }).error ?? `Export failed (${res.status})`);
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement('a'), { href: url, download: `caspally-${id}.csv` });
    a.click();
    URL.revokeObjectURL(url);
  },

  bonuses: () => call<Bonus[]>('/api/bonuses'),
  estimateBonus: (body: BonusRequest) => post<BonusEstimate>('/api/bonuses/estimate', body),
  requestBonus: (body: BonusRequest) => post<Bonus>('/api/bonuses', body),
  withdrawBonus: (id: string) => post<Bonus>(`/api/bonuses/${encodeURIComponent(id)}/withdraw`),
  decideBonus: (id: string, decision: 'approve' | 'decline', note?: string) => post<Bonus>(`/api/bonuses/${encodeURIComponent(id)}/decide`, { decision, ...(note ? { note } : {}) }),
  endBonus: (id: string, note: string) => post<Bonus>(`/api/bonuses/${encodeURIComponent(id)}/end`, { note }),

  appeals: (status: 'open' | 'decided') => call<Appeal[]>(`/api/appeals?status=${status}`),
  decideAppeal: (id: string, outcome: 'overturned' | 'upheld', note: string) => post<Appeal>(`/api/appeals/${encodeURIComponent(id)}/decide`, { outcome, note }),

  inbox: (portal: boolean) => call<Inbox>(portal ? '/api/portal/notifications' : '/api/notifications'),
  markRead: (portal: boolean, ids: string[] | 'all') => post<{ marked: number }>(portal ? '/api/portal/notifications/read' : '/api/notifications/read', { ids }),
  prefs: (portal: boolean) => call<Preference[]>(portal ? '/api/portal/notifications/preferences' : '/api/notifications/preferences'),
  setPrefs: (portal: boolean, changes: Array<{ kind: string; email: string }>) =>
    call<Preference[]>(portal ? '/api/portal/notifications/preferences' : '/api/notifications/preferences', { method: 'PUT', body: JSON.stringify({ changes }) }),

  portalMe: () => call<PortalProfile>('/api/portal/me'),
  payoutAccount: () => call<{ history: AccountChange[] }>('/api/portal/payout-account'),
  connectStripe: () => post<{ url: string }>('/api/portal/payout-account/stripe/start'),
  finishStripe: (state: string) => post<{ status: 'connected' | 'pending'; message: string }>('/api/portal/payout-account/stripe/complete', { state }),
  connectPaypal: () => post<{ url: string }>('/api/portal/payout-account/paypal/start'),
  finishPaypal: (state: string, code: string) => post<{ status: 'connected' | 'unverified'; message: string }>('/api/portal/payout-account/paypal/complete', { state, code }),
  myTaxForm: () => call<{ form: TaxFormSummary | null }>('/api/portal/tax-form'),
  submitTaxForm: (form: TaxFormInput) => post<TaxFormSummary>('/api/portal/tax-form', form),
  taxForms: (status: 'submitted' | 'rejected' | 'missing') => call<{ forms: Array<TaxFormSummary & { contractorId: string; name: string; country: string }>; missing: Array<{ contractorId: string; name: string; country: string }> }>(`/api/tax-forms?status=${status}`),
  taxForm: (id: string) => call<TaxFormDetail>(`/api/tax-forms/${encodeURIComponent(id)}`),
  revealTin: (id: string, reason: string) => post<{ tin: string | null; usTin: string | null }>(`/api/tax-forms/${encodeURIComponent(id)}/reveal`, { reason }),
  rejectTaxForm: (id: string, reason: string) => post(`/api/tax-forms/${encodeURIComponent(id)}/reject`, { reason }),
  portalSummary: () => call<PortalSummary>('/api/portal/summary'),
  portalTasks: (filter: string, offset = 0) => call<{ total: number; rows: PortalTask[] }>(`/api/portal/tasks?filter=${filter}&limit=50&offset=${offset}`),
  appeal: (taskId: string, message: string) => post<{ id: string }>(`/api/portal/tasks/${encodeURIComponent(taskId)}/appeal`, { message }),
  withdrawAppeal: (id: string) => post(`/api/portal/appeals/${encodeURIComponent(id)}/withdraw`),
  portalPayments: () => call<PortalPaymentRow[]>('/api/portal/payments'),
  portalPayment: (runId: string) => call<{ runId: string; totalCents: number; lines: PortalLine[] }>(`/api/portal/payments/${encodeURIComponent(runId)}`),
};

export type Template = 'hourly_uplift' | 'window_multiplier' | 'task_count' | 'quality' | 'one_time';

export interface BonusRequest {
  projectId: string;
  template: Template;
  params: Record<string, unknown>;
  startsAt: string;
  endsAt: string;
  capCents?: number;
  reason: string;
}

export interface BonusEstimate {
  basisWeeks: Array<{ start: string; cents: number; contractorsWorked: number; contractorsEligible: number }>;
  weeksWithWork: number;
  weeklyCents: number;
  lowestWeekCents: number;
  highestWeekCents: number;
  contractorsEligible: number;
  contractorsWorked: number;
  weeks: number;
  totalCents: number;
  expectedCents: number;
  note: string;
}

export interface Bonus {
  id: string;
  projectId: string;
  projectName: string;
  template: Template;
  summary: string;
  startsAt: string;
  endsAt: string;
  originalEndsAt: string | null;
  capCents: number | null;
  reason: string;
  status: 'requested' | 'approved' | 'declined' | 'withdrawn' | 'ended';
  phase: 'scheduled' | 'running' | 'finished' | null;
  requestedBy: string;
  requestedByName: string | null;
  requestedAt: string;
  decidedByName: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  endedAt: string | null;
  estimate: BonusEstimate | null;
  paidCents: number;
  can: { withdraw: boolean; decide: boolean; end: boolean };
}

export interface Appeal {
  id: string;
  taskId: string;
  contractorId: string;
  contractorName: string;
  projectId: string;
  projectName: string;
  workDate: string | null;
  message: string;
  filedAt: string;
  status: 'open' | 'overturned' | 'upheld' | 'withdrawn';
  rejection: { reasonLabel: string | null; note: string | null; decidedAt: string; reviewerName: string };
  decidedByName: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  adjustment: { id: string; amountCents: number; paidInRunId: string | null } | null;
  taskPaidInRunId: string | null;
  overturnValueCents: number | null;
  can: { decide: boolean; reason?: string };
}

export interface Inbox {
  unread: number;
  items: Array<{ id: string; kind: string; title: string; body: string; link: string | null; createdAt: string; read: boolean }>;
}

export interface Preference {
  kind: string;
  label: string;
  email: 'immediate' | 'digest' | 'off';
  isDefault: boolean;
}

export interface PortalProfile {
  id: string;
  displayName: string;
  country: string;
  status: string;
  email: string | null;
  payout: { rail: 'paypal' | 'stripe' | null; verified: boolean };
  taxForm: { type: string | null; received: boolean };
  projects: Array<{ id: string; name: string }>;
}

export interface PortalLine {
  projectId: string;
  projectName: string;
  type: 'work' | 'guaranteed' | 'bonus' | 'adjustment';
  amountCents: number;
  taskId: string | null;
  bonusId: string | null;
  detail: string;
}

export interface PortalSummary {
  next: {
    runId: string;
    week: { start: string; end: string };
    cutoff: string;
    payday: string;
    state: 'estimate' | 'pending_signoff' | 'checking' | 'approved';
    totalCents: number;
    workCents: number;
    bonusCents: number;
    adjustmentCents: number;
    lines: PortalLine[];
    actions: string[];
    calculatedAt: string;
  } | null;
  approved: Array<{ runId: string; totalCents: number; rail: string; status: string; payday: string }>;
  later: { tasks: number; cents: number; firstCutoff: string | null };
  waiting: { tasks: number; oldestDays: number; underAppeal: number };
  actions: string[];
}

export interface PortalTask {
  id: string;
  projectName: string;
  workDate: string | null;
  trackedSeconds: number;
  claimedSeconds: number | null;
  status: 'submitted' | 'auto_approved' | 'approved' | 'rejected';
  decidedAt: string | null;
  decidedBy: 'auto-qa' | 'reviewer' | null;
  reasonLabel: string | null;
  note: string | null;
  paidInRunId: string | null;
  paidCents: number;
  waitingDays: number | null;
  appeal: { id: string; status: string; decisionNote: string | null; filedAt: string } | null;
  appealUntil: string | null;
}

export interface PortalPaymentRow {
  runId: string;
  week: { start: string; end: string };
  totalCents: number;
  rail: string | null;
  payoutStatus: string | null;
  approvedAt: string | null;
}

export interface AccountChange {
  rail: Rail;
  account: string;
  verified: boolean;
  source: 'import' | 'stripe_onboarding' | 'paypal_login' | 'provider_webhook';
  changedAt: string;
}

export interface TaxFormSummary {
  id: string;
  formType: 'W-9' | 'W-8BEN';
  status: 'submitted' | 'rejected' | 'superseded';
  legalName: string;
  tinKind: string;
  tinLast4: string | null;
  submittedAt: string;
  rejectReason: string | null;
}

export interface TaxFormDetail extends TaxFormSummary {
  contractorId: string;
  data: Record<string, unknown>;
  signatureName: string;
  signedOn: string;
  rejectedBy: string | null;
}

export type TaxFormInput =
  | {
      formType: 'W-9';
      legalName: string;
      businessName?: string;
      classification: 'individual' | 'c_corporation' | 's_corporation' | 'partnership' | 'llc' | 'trust';
      address: { line1: string; city: string; state: string; zip: string };
      tinKind: 'ssn' | 'itin' | 'ein';
      tin: string;
      certify: boolean;
      signatureName: string;
    }
  | {
      formType: 'W-8BEN';
      legalName: string;
      citizenshipCountry: string;
      residence: { line1: string; city: string; postalCode?: string; country: string };
      dateOfBirth: string;
      foreignTin?: string;
      foreignTinNotRequiredReason?: string;
      usTin?: string;
      certify: boolean;
      signatureName: string;
    };
