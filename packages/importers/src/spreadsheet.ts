/**
 * Turns rows from the current review spreadsheet into tasks and review decisions.
 * The spreadsheet's layout is described in a mapping file, so no code changes are needed when columns differ.
 */

export interface SpreadsheetMap {
  /** Column headers in the spreadsheet for each field. Optional fields may be omitted. */
  columns: {
    externalRef: string;
    contractorEmail: string;
    project: string;
    workDate: string;
    claimedHours?: string;
    status: string;
    reviewer?: string;
    decidedAt?: string;
    reason?: string;
    note?: string;
  };
  /** Spreadsheet project names → Caspally project ids. */
  projects: Record<string, string>;
  /** Spreadsheet status words (case-insensitive) for each outcome. Anything else is reported. */
  statuses: { approved: string[]; rejected: string[]; pending: string[] };
  /** Spreadsheet rejection reasons → reason codes. Unknown reasons on rejected rows are reported. */
  reasons: Record<string, string>;
  /** Date format used in workDate and decidedAt. */
  dateFormat: 'YYYY-MM-DD' | 'MM/DD/YYYY' | 'DD/MM/YYYY';
}

export interface ImportedTask {
  externalRef: string;
  contractorId: string;
  projectId: string;
  workDate: string;
  claimedSeconds: number | null;
  decision?: { decision: 'approved' | 'rejected'; reviewerId: string; decidedAt: string; reasonCode: string | null; note: string | null };
}

export interface SpreadsheetResult {
  tasks: ImportedTask[];
  problems: Array<{ row: number; message: string }>;
}

/** Parses a date in the configured format to YYYY-MM-DD. Accepts an optional time for decidedAt. */
export function parseDate(value: string, format: SpreadsheetMap['dateFormat']): { date: string; time: string } | null {
  const m = /^(\d{1,4})[-/](\d{1,2})[-/](\d{1,4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(value.trim());
  if (!m) return null;
  const [a, b, c] = [m[1], m[2], m[3]].map(Number) as [number, number, number];
  const [y, mo, d] = format === 'YYYY-MM-DD' ? [a, b, c] : format === 'MM/DD/YYYY' ? [c, a, b] : [c, b, a];
  if (y < 2000 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const date = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  if (Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).getUTCDate() !== d) return null;
  const time = `${String(m[4] ?? '0').padStart(2, '0')}:${m[5] ?? '00'}:${m[6] ?? '00'}`;
  return { date, time };
}

export function mapSpreadsheetRows(
  rows: Array<Record<string, string>>,
  map: SpreadsheetMap,
  contractorsByEmail: Map<string, string>,
): SpreadsheetResult {
  const tasks: ImportedTask[] = [];
  const problems: SpreadsheetResult['problems'] = [];
  const seen = new Set<string>();
  const lower = (xs: string[]) => xs.map((x) => x.trim().toLowerCase());
  const st = { approved: lower(map.statuses.approved), rejected: lower(map.statuses.rejected), pending: lower(map.statuses.pending) };
  const col = (row: Record<string, string>, name: string | undefined) => (name ? (row[name] ?? '').trim() : '');

  rows.forEach((row, i) => {
    const n = i + 2; // spreadsheet row number, after the header
    const issues: string[] = [];
    const externalRef = col(row, map.columns.externalRef);
    if (!externalRef) issues.push('missing task id');
    else if (seen.has(externalRef)) issues.push(`task id ${externalRef} appears more than once`);

    const email = col(row, map.columns.contractorEmail).toLowerCase();
    const contractorId = contractorsByEmail.get(email);
    if (!contractorId) issues.push(`no contractor with email "${email}"`);

    const projectName = col(row, map.columns.project);
    const projectId = map.projects[projectName];
    if (!projectId) issues.push(`project "${projectName}" is not in the mapping`);

    const work = parseDate(col(row, map.columns.workDate), map.dateFormat);
    if (!work) issues.push(`work date "${col(row, map.columns.workDate)}" is not ${map.dateFormat}`);

    let claimedSeconds: number | null = null;
    const hours = col(row, map.columns.claimedHours);
    if (hours) {
      const h = Number(hours);
      if (!Number.isFinite(h) || h < 0 || h > 24) issues.push(`hours "${hours}" is not between 0 and 24`);
      else claimedSeconds = Math.round(h * 3600);
    }

    const status = col(row, map.columns.status).toLowerCase();
    let outcome: 'approved' | 'rejected' | 'pending' | undefined;
    if (st.approved.includes(status)) outcome = 'approved';
    else if (st.rejected.includes(status)) outcome = 'rejected';
    else if (st.pending.includes(status)) outcome = 'pending';
    else issues.push(`status "${col(row, map.columns.status)}" is not in the mapping`);

    let decision: ImportedTask['decision'];
    if (outcome === 'approved' || outcome === 'rejected') {
      const decided = parseDate(col(row, map.columns.decidedAt), map.dateFormat);
      if (!decided) issues.push(`review date "${col(row, map.columns.decidedAt)}" is missing or not ${map.dateFormat}`);
      let reasonCode: string | null = null;
      if (outcome === 'rejected') {
        const reason = col(row, map.columns.reason);
        reasonCode = map.reasons[reason] ?? null;
        if (!reasonCode) issues.push(`rejection reason "${reason}" is not in the mapping`);
      }
      if (decided) {
        decision = {
          decision: outcome,
          reviewerId: col(row, map.columns.reviewer) || 'spreadsheet',
          decidedAt: `${decided.date}T${decided.time}Z`,
          reasonCode,
          note: col(row, map.columns.note) || null,
        };
      }
    }

    if (issues.length) {
      for (const message of issues) problems.push({ row: n, message });
      return;
    }
    seen.add(externalRef);
    const task: ImportedTask = { externalRef, contractorId: contractorId as string, projectId: projectId as string, workDate: (work as { date: string }).date, claimedSeconds };
    if (decision) task.decision = decision;
    tasks.push(task);
  });
  return { tasks, problems };
}
