import type { Db, Queryable } from '@caspally/db';
import type { HubstaffActivity, HubstaffClient } from './hubstaff.ts';
import { buildSessions, linkSlots, type IdMaps, type LinkTask, type Slot } from './link.ts';
import type { ImportedTask } from './spreadsheet.ts';

async function startRun(db: Queryable, kind: string, startedBy: string, params: object): Promise<number> {
  const { rows } = await db.query<{ id: number }>(`INSERT INTO import_runs (kind, started_by, params) VALUES ($1, $2, $3) RETURNING id`, [kind, startedBy, JSON.stringify(params)]);
  return (rows[0] as { id: number }).id;
}
async function finishRun(db: Queryable, id: number, stats: object, error?: string): Promise<void> {
  await db.query(`UPDATE import_runs SET finished_at = now(), stats = $2, error = $3 WHERE id = $1`, [id, JSON.stringify(stats), error ?? null]);
}

/** Stores activity slots exactly as Hubstaff returns them. Re-importing a window updates in place. */
export async function upsertHubstaffActivities(db: Queryable, activities: HubstaffActivity[]): Promise<number> {
  for (const a of activities) {
    await db.query(
      `INSERT INTO hubstaff_activities (id, hubstaff_user_id, hubstaff_project_id, hubstaff_task_id, starts_at, slot_date, tracked_seconds, overall_seconds, keyboard_seconds, mouse_seconds, billable, updated_at_source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (id) DO UPDATE SET hubstaff_task_id = EXCLUDED.hubstaff_task_id, tracked_seconds = EXCLUDED.tracked_seconds,
         overall_seconds = EXCLUDED.overall_seconds, keyboard_seconds = EXCLUDED.keyboard_seconds, mouse_seconds = EXCLUDED.mouse_seconds,
         billable = EXCLUDED.billable, updated_at_source = EXCLUDED.updated_at_source, imported_at = now()`,
      [a.id, a.user_id, a.project_id, a.task_id ?? null, a.starts_at, a.date, a.tracked, a.overall, a.keyboard ?? 0, a.mouse ?? 0, a.billable ?? null, a.updated_at ?? null],
    );
  }
  return activities.length;
}

/**
 * Pulls activity for [from, to) from Hubstaff and stores it, then links time to tasks.
 * Members are matched to contractors by email; projects by the mapping in config/hubstaff.json.
 */
export async function importFromHubstaff(
  db: Db,
  client: HubstaffClient,
  opts: { from: Date; to: Date; projectMap: Record<string, string>; startedBy: string },
): Promise<{ activities: number; usersMapped: number; usersUnmatched: number; link: LinkStats }> {
  const run = await startRun(db, 'hubstaff', opts.startedBy, { from: opts.from.toISOString(), to: opts.to.toISOString() });
  try {
    let usersMapped = 0;
    let usersUnmatched = 0;
    for await (const m of client.members()) {
      const email = m.user?.email?.toLowerCase();
      const { rows } = email ? await db.query<{ id: string }>(`SELECT id FROM contractors WHERE lower(email) = $1`, [email]) : { rows: [] };
      if (rows[0]) {
        await mapId(db, 'user', String(m.user_id), rows[0].id);
        usersMapped++;
      } else usersUnmatched++;
    }
    for (const [hubstaffProjectId, projectId] of Object.entries(opts.projectMap)) await mapId(db, 'project', hubstaffProjectId, projectId);

    let count = 0;
    let batch: HubstaffActivity[] = [];
    for await (const a of client.activities(opts.from, opts.to)) {
      batch.push(a);
      if (batch.length >= 500) {
        count += await db.transaction((tx) => upsertHubstaffActivities(tx, batch));
        batch = [];
      }
    }
    if (batch.length) count += await db.transaction((tx) => upsertHubstaffActivities(tx, batch));
    const link = await linkTime(db, { from: opts.from, to: opts.to, startedBy: opts.startedBy });
    const stats = { activities: count, usersMapped, usersUnmatched, link };
    await finishRun(db, run, stats);
    return stats;
  } catch (e) {
    await finishRun(db, run, {}, (e as Error).message);
    throw e;
  }
}

async function mapId(db: Queryable, kind: 'user' | 'project' | 'task', externalId: string, internalId: string): Promise<void> {
  await db.query(
    `INSERT INTO external_ids (system, kind, external_id, internal_id) VALUES ('hubstaff', $1, $2, $3)
     ON CONFLICT (system, kind, external_id) DO UPDATE SET internal_id = EXCLUDED.internal_id`,
    [kind, externalId, internalId],
  );
}

export interface LinkStats {
  slots: number;
  linked: number;
  noTask: number;
  ambiguous: number;
  unmapped: number;
  tasksRebuilt: number;
  /** Tasks that already had a review decision and whose tracked time changed in this import (first 100 ids). */
  changedAfterReview: string[];
}

/**
 * Links stored slots in [from, to) to tasks and rebuilds work sessions for every task not yet paid.
 * Hubstaff data can arrive after auto-QA or a reviewer has decided a task, and pay follows tracked
 * time, so decided tasks are rebuilt too; the ones whose time changed are listed in the stats.
 * Paid tasks are never touched.
 */
export async function linkTime(db: Db, opts: { from: Date; to: Date; startedBy: string }): Promise<LinkStats> {
  return db.transaction(async (tx) => {
    const slotRows = (
      await tx.query<{ id: string; hubstaff_user_id: string; hubstaff_project_id: string; hubstaff_task_id: string | null; starts_at: Date; slot_date: Date | string; tracked_seconds: number; overall_seconds: number }>(
        `SELECT * FROM hubstaff_activities WHERE starts_at >= $1 AND starts_at < $2`,
        [opts.from.toISOString(), opts.to.toISOString()],
      )
    ).rows;
    const slots: Slot[] = slotRows.map((r) => ({
      id: Number(r.id),
      hubstaffUserId: Number(r.hubstaff_user_id),
      hubstaffProjectId: Number(r.hubstaff_project_id),
      hubstaffTaskId: r.hubstaff_task_id === null ? null : Number(r.hubstaff_task_id),
      startsAt: new Date(r.starts_at).toISOString(),
      slotDate: typeof r.slot_date === 'string' ? r.slot_date.slice(0, 10) : r.slot_date.toISOString().slice(0, 10),
      trackedSeconds: r.tracked_seconds,
      overallSeconds: r.overall_seconds,
    }));

    const ids = (await tx.query<{ kind: string; external_id: string; internal_id: string }>(`SELECT kind, external_id, internal_id FROM external_ids WHERE system = 'hubstaff'`)).rows;
    const maps: IdMaps = { users: new Map(), projects: new Map(), tasks: new Map() };
    for (const r of ids) (r.kind === 'user' ? maps.users : r.kind === 'project' ? maps.projects : maps.tasks).set(Number(r.external_id), r.internal_id);

    const taskRows = (
      await tx.query<{ id: string; contractor_id: string; project_id: string; work_date: Date | string | null; status: string; paid_in_run_id: string | null }>(
        `SELECT t.id, t.contractor_id, t.project_id, t.work_date, s.status, t.paid_in_run_id
         FROM tasks t JOIN task_review_status s ON s.task_id = t.id
         WHERE t.work_date >= ($1::timestamptz - interval '1 day')::date AND t.work_date <= ($2::timestamptz + interval '1 day')::date`,
        [opts.from.toISOString(), opts.to.toISOString()],
      )
    ).rows;
    const tasks: LinkTask[] = taskRows.map((t) => ({
      id: t.id,
      contractorId: t.contractor_id,
      projectId: t.project_id,
      workDate: t.work_date === null ? null : typeof t.work_date === 'string' ? t.work_date.slice(0, 10) : t.work_date.toISOString().slice(0, 10),
    }));
    const open = new Set(taskRows.filter((t) => t.paid_in_run_id === null).map((t) => t.id));
    const decided = new Set(taskRows.filter((t) => t.status !== 'submitted').map((t) => t.id));
    const contractorOf = new Map(tasks.map((t) => [t.id, t.contractorId]));

    const links = linkSlots(slots, tasks, maps);
    const stats: LinkStats = { slots: slots.length, linked: 0, noTask: 0, ambiguous: 0, unmapped: 0, tasksRebuilt: 0, changedAfterReview: [] };
    const byTask = new Map<string, Slot[]>();
    const slotById = new Map(slots.map((s) => [s.id, s]));
    for (const l of links) {
      if (l.status === 'linked') stats.linked++;
      else if (l.status === 'no_task') stats.noTask++;
      else if (l.status === 'ambiguous') stats.ambiguous++;
      else stats.unmapped++;
      await tx.query(`UPDATE hubstaff_activities SET link_status = $2, linked_task_id = $3 WHERE id = $1`, [l.slotId, l.status, l.taskId ?? null]);
      if (l.taskId && open.has(l.taskId)) byTask.set(l.taskId, [...(byTask.get(l.taskId) ?? []), slotById.get(l.slotId) as Slot]);
    }

    for (const [taskId, taskSlots] of byTask) {
      const before = Number((await tx.query<{ s: string | null }>(`SELECT sum(tracked_seconds) AS s FROM work_sessions WHERE task_id = $1 AND source = 'hubstaff_import'`, [taskId])).rows[0]?.s ?? 0);
      const after = taskSlots.reduce((s, x) => s + x.trackedSeconds, 0);
      if (decided.has(taskId) && before !== after && stats.changedAfterReview.length < 100) stats.changedAfterReview.push(taskId);
      await tx.query(`DELETE FROM activity_blocks WHERE session_id IN (SELECT id FROM work_sessions WHERE task_id = $1 AND source = 'hubstaff_import')`, [taskId]);
      await tx.query(`DELETE FROM work_sessions WHERE task_id = $1 AND source = 'hubstaff_import'`, [taskId]);
      const contractorId = contractorOf.get(taskId) as string;
      for (const s of buildSessions(taskId, taskSlots)) {
        await tx.query(
          `INSERT INTO work_sessions (id, task_id, contractor_id, started_at, ended_at, tracked_seconds, device_id, device_signature, source)
           VALUES ($1, $2, $3, $4, $5, $6, 'hubstaff', 'hubstaff-import', 'hubstaff_import')`,
          [s.id, taskId, contractorId, s.startedAt, s.endedAt, s.trackedSeconds],
        );
        for (const b of s.blocks) await tx.query(`INSERT INTO activity_blocks (session_id, block_start, activity_percent) VALUES ($1, $2, $3)`, [s.id, b.blockStart, b.activityPercent]);
      }
      stats.tasksRebuilt++;
    }
    await tx.query(`INSERT INTO import_runs (kind, started_by, params, stats, finished_at) VALUES ('link_time', $1, $2, $3, now())`, [
      opts.startedBy,
      JSON.stringify({ from: opts.from.toISOString(), to: opts.to.toISOString() }),
      JSON.stringify(stats),
    ]);
    return stats;
  });
}

/**
 * Writes spreadsheet tasks and their decisions. Safe to run again on the same file:
 * existing tasks are left alone, and a decision is only added to a task with none.
 */
export async function importSpreadsheetTasks(db: Db, tasks: ImportedTask[], startedBy: string): Promise<{ created: number; skipped: number; decisions: number }> {
  return db.transaction(async (tx) => {
    let created = 0;
    let skipped = 0;
    let decisions = 0;
    for (const t of tasks) {
      const id = `ss-${t.externalRef}`;
      const ins = await tx.query(
        `INSERT INTO tasks (id, project_id, contractor_id, submitted_at, work_date, claimed_seconds, external_ref, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'spreadsheet_import') ON CONFLICT DO NOTHING RETURNING id`,
        [id, t.projectId, t.contractorId, `${t.workDate}T23:59:59Z`, t.workDate, t.claimedSeconds, t.externalRef],
      );
      if (ins.rows.length) created++;
      else skipped++;
      if (!t.decision) continue;
      const existing = await tx.query(`SELECT 1 FROM review_decisions WHERE task_id = $1 LIMIT 1`, [id]);
      if (existing.rows.length) continue;
      await tx.query(
        `INSERT INTO review_decisions (task_id, decision, reviewer_id, reason_code, note, decided_at, source) VALUES ($1, $2, $3, $4, $5, $6, 'spreadsheet_import')`,
        [id, t.decision.decision, t.decision.reviewerId, t.decision.reasonCode, t.decision.note, t.decision.decidedAt],
      );
      decisions++;
    }
    await tx.query(`INSERT INTO import_runs (kind, started_by, stats, finished_at) VALUES ('spreadsheet', $1, $2, now())`, [startedBy, JSON.stringify({ created, skipped, decisions })]);
    return { created, skipped, decisions };
  });
}
