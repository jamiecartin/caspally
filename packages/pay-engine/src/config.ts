import { parseUsd } from './money.ts';
import type { PayModel, RateVersion } from './types.ts';

/**
 * A project's pay terms as finance writes and signs them off, in config/projects/<id>.json.
 * Amounts are USD strings ("22.00") so they are exact and easy to read.
 */
export interface ProjectConfigFile {
  id: string;
  name: string;
  work: string;
  lead: string;
  payTerms: Array<{
    id: string;
    effectiveFrom: string;
    effectiveTo?: string;
    model: { type: 'hourly'; hourly: string } | { type: 'per_task'; perTask: string } | { type: 'hybrid'; guaranteed: string; hourly: string };
  }>;
  review: { autoApproveScore: number; spotCheckPercent: number; escalateAfterDays: number };
  tracking: { screenshotWindowMinutes: number; screenshotRetentionDays: number };
  signedOff: { by: string | null; date: string | null };
}

export interface ParsedProject {
  id: string;
  name: string;
  rates: RateVersion[];
  signedOff: boolean;
}

export class ProjectConfigError extends Error {
  readonly problems: string[];
  constructor(file: string, problems: string[]) {
    super(`${file}:\n- ${problems.join('\n- ')}`);
    this.name = 'ProjectConfigError';
    this.problems = problems;
  }
}

const ID = /^[a-z0-9][a-z0-9-]{1,40}$/;
const isUtc = (s: unknown): s is string => typeof s === 'string' && /Z$/.test(s) && !Number.isNaN(Date.parse(s));
const isStr = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0;

/** Validates and converts one project config. Throws ProjectConfigError listing every problem. */
export function parseProjectConfig(raw: unknown, file = 'project config'): ParsedProject {
  const problems: string[] = [];
  const c = raw as Partial<ProjectConfigFile> | null;
  if (!c || typeof c !== 'object') throw new ProjectConfigError(file, ['must be a JSON object']);

  if (!isStr(c.id) || !ID.test(c.id)) problems.push('id must be lowercase letters, digits and hyphens');
  if (!isStr(c.name)) problems.push('name is required');
  if (!isStr(c.work)) problems.push('work (what contractors do) is required');
  if (!isStr(c.lead)) problems.push('lead (project lead) is required');

  const rates: RateVersion[] = [];
  if (!Array.isArray(c.payTerms) || c.payTerms.length === 0) problems.push('payTerms needs at least one entry');
  else {
    const ids = new Set<string>();
    c.payTerms.forEach((t, i) => {
      const where = `payTerms[${i}]`;
      if (!isStr(t.id)) problems.push(`${where}.id is required`);
      else if (ids.has(t.id)) problems.push(`${where}.id "${t.id}" is used twice`);
      else ids.add(t.id);
      if (!isUtc(t.effectiveFrom)) problems.push(`${where}.effectiveFrom must be a UTC timestamp ending in Z`);
      if (t.effectiveTo !== undefined && !isUtc(t.effectiveTo)) problems.push(`${where}.effectiveTo must be a UTC timestamp ending in Z`);
      if (isUtc(t.effectiveFrom) && isUtc(t.effectiveTo) && Date.parse(t.effectiveTo) <= Date.parse(t.effectiveFrom)) problems.push(`${where} ends before it starts`);
      let model: PayModel | undefined;
      try {
        const m = t.model;
        if (m?.type === 'hourly') model = { type: 'hourly', hourlyCents: parseUsd(m.hourly) };
        else if (m?.type === 'per_task') model = { type: 'per_task', perTaskCents: parseUsd(m.perTask) };
        else if (m?.type === 'hybrid') model = { type: 'hybrid', guaranteedCents: parseUsd(m.guaranteed), hourlyCents: parseUsd(m.hourly) };
        else problems.push(`${where}.model.type must be hourly, per_task or hybrid`);
      } catch (e) {
        problems.push(`${where}.model: ${(e as Error).message}`);
      }
      if (model && isStr(t.id) && isUtc(t.effectiveFrom)) {
        const rate: RateVersion = { id: t.id, projectId: c.id ?? '', model, effectiveFrom: t.effectiveFrom };
        if (t.effectiveTo !== undefined) rate.effectiveTo = t.effectiveTo;
        rates.push(rate);
      }
    });
    const sorted = [...rates].sort((a, b) => Date.parse(a.effectiveFrom) - Date.parse(b.effectiveFrom));
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1] as RateVersion;
      const cur = sorted[i] as RateVersion;
      if (prev.effectiveTo === undefined || Date.parse(prev.effectiveTo) > Date.parse(cur.effectiveFrom)) {
        problems.push(`pay terms ${prev.id} and ${cur.id} overlap; close ${prev.id} with effectiveTo`);
      }
    }
  }

  const r = c.review;
  if (!r || !(r.autoApproveScore >= 0 && r.autoApproveScore <= 100)) problems.push('review.autoApproveScore must be 0–100');
  if (!r || !(r.spotCheckPercent >= 0 && r.spotCheckPercent <= 100)) problems.push('review.spotCheckPercent must be 0–100');
  if (!r || !(Number.isInteger(r.escalateAfterDays) && r.escalateAfterDays >= 1)) problems.push('review.escalateAfterDays must be a whole number of days');
  const tr = c.tracking;
  if (!tr || !(tr.screenshotWindowMinutes >= 1 && tr.screenshotWindowMinutes <= 5)) problems.push('tracking.screenshotWindowMinutes must be 1–5 (at least one screenshot every 5 minutes)');
  if (!tr || !(Number.isInteger(tr.screenshotRetentionDays) && tr.screenshotRetentionDays >= 1)) problems.push('tracking.screenshotRetentionDays must be a whole number of days');
  const s = c.signedOff;
  if (!s || typeof s !== 'object') problems.push('signedOff must be { "by": null, "date": null } until finance signs off');
  else if ((s.by === null) !== (s.date === null)) problems.push('signedOff needs both "by" and "date", or neither');

  if (problems.length) throw new ProjectConfigError(file, problems);
  return { id: c.id as string, name: c.name as string, rates, signedOff: !!c.signedOff?.by };
}
