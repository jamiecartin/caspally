/**
 * Links Hubstaff's 10-minute activity slots to review tasks and turns them into work sessions.
 * This replaces the manual "do the timesheet hours match Hubstaff?" check.
 */

export const SLOT_SECONDS = 600;

export interface Slot {
  id: number;
  hubstaffUserId: number;
  hubstaffProjectId: number;
  hubstaffTaskId: number | null;
  startsAt: string; // ISO UTC
  slotDate: string; // YYYY-MM-DD, Hubstaff's organization date
  trackedSeconds: number;
  overallSeconds: number; // seconds with keyboard or mouse input
}

export interface LinkTask {
  id: string;
  contractorId: string;
  projectId: string;
  workDate: string | null; // YYYY-MM-DD
}

export interface IdMaps {
  users: Map<number, string>; // Hubstaff user id → contractor id
  projects: Map<number, string>; // Hubstaff project id → project id
  tasks: Map<number, string>; // Hubstaff task id → task id
}

export type LinkStatus = 'linked' | 'no_task' | 'ambiguous' | 'unmapped';

export interface SlotLink {
  slotId: number;
  status: LinkStatus;
  taskId?: string;
}

/**
 * Rules, in order:
 * 1. The Hubstaff user and project must be mapped to a contractor and project, otherwise "unmapped".
 * 2. A Hubstaff task mapped to one of our tasks for the same contractor and project wins.
 * 3. Otherwise the slot goes to the contractor's only task on that project for that date.
 *    No task that day → "no_task". More than one → "ambiguous" (a reviewer or lead resolves it).
 */
export function linkSlots(slots: Slot[], tasks: LinkTask[], maps: IdMaps): SlotLink[] {
  const byDay = new Map<string, LinkTask[]>();
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const t of tasks) {
    if (!t.workDate) continue;
    const key = `${t.contractorId}|${t.projectId}|${t.workDate}`;
    byDay.set(key, [...(byDay.get(key) ?? []), t]);
  }
  return slots.map((s) => {
    const contractorId = maps.users.get(s.hubstaffUserId);
    const projectId = maps.projects.get(s.hubstaffProjectId);
    if (!contractorId || !projectId) return { slotId: s.id, status: 'unmapped' };
    if (s.hubstaffTaskId !== null) {
      const mapped = byId.get(maps.tasks.get(s.hubstaffTaskId) ?? '');
      if (mapped && mapped.contractorId === contractorId && mapped.projectId === projectId) return { slotId: s.id, status: 'linked', taskId: mapped.id };
    }
    const candidates = byDay.get(`${contractorId}|${projectId}|${s.slotDate}`) ?? [];
    if (candidates.length === 1) return { slotId: s.id, status: 'linked', taskId: (candidates[0] as LinkTask).id };
    return { slotId: s.id, status: candidates.length ? 'ambiguous' : 'no_task' };
  });
}

export interface BuiltSession {
  id: string;
  taskId: string;
  startedAt: string;
  endedAt: string;
  trackedSeconds: number;
  blocks: Array<{ blockStart: string; activityPercent: number }>;
}

/** Activity percent for a slot: seconds with input ÷ seconds tracked, 0–100. */
export function activityPercent(slot: Pick<Slot, 'trackedSeconds' | 'overallSeconds'>): number {
  if (slot.trackedSeconds <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((slot.overallSeconds / slot.trackedSeconds) * 100)));
}

/** Groups a task's slots into sessions of back-to-back 10-minute slots. */
export function buildSessions(taskId: string, slots: Slot[]): BuiltSession[] {
  const sorted = [...slots].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt) || a.id - b.id);
  const sessions: BuiltSession[] = [];
  let current: BuiltSession | undefined;
  let lastStart = 0;
  for (const s of sorted) {
    const start = Date.parse(s.startsAt);
    if (current && start === lastStart) continue; // duplicate slot for the same 10 minutes
    if (!current || start !== lastStart + SLOT_SECONDS * 1000) {
      current = { id: `hs-${taskId}-${s.id}`, taskId, startedAt: s.startsAt, endedAt: s.startsAt, trackedSeconds: 0, blocks: [] };
      sessions.push(current);
    }
    current.endedAt = new Date(start + SLOT_SECONDS * 1000).toISOString();
    current.trackedSeconds += Math.min(s.trackedSeconds, SLOT_SECONDS);
    current.blocks.push({ blockStart: new Date(start).toISOString(), activityPercent: activityPercent(s) });
    lastStart = start;
  }
  return sessions;
}
