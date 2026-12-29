import type { Db } from '@caspally/db';
import { linkTime, upsertHubstaffActivities, type HubstaffActivity } from '@caspally/importers';
import { parseProjectConfig } from '@caspally/pay-engine';
import { notifyReviewDecisions } from '@caspally/notify';
import { fileAppeal, requestBonus } from '@caspally/workflow';
import { addDays, approveRun, calculate, confirmProject, cutoffFor, ensureRun, latestClosedPeriodStart, resolveException, runView, runWeeklyJob, type Actor } from '@caspally/payrun';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Fictional development data: projects and pay terms from config/projects, staff, contractors,
 * tasks from the last two weeks, and Hubstaff-style activity linked through the real importer.
 * Never run against production.
 */
export async function seedDevData(db: Db, configDir: string, today = new Date()): Promise<void> {
  let seed = 51;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const day = (offset: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - offset)).toISOString().slice(0, 10);

  const projects = readdirSync(configDir).filter((f) => f.endsWith('.json')).map((f) => ({ raw: JSON.parse(readFileSync(join(configDir, f), 'utf8')), parsed: parseProjectConfig(JSON.parse(readFileSync(join(configDir, f), 'utf8')), f) }));
  for (const { raw, parsed } of projects) {
    await db.query(
      `INSERT INTO projects (id, name, work_description, lead_user_id, auto_approve_score, spot_check_percent, escalate_after_days, screenshot_window_minutes, screenshot_retention_days)
       VALUES ($1,$2,$3,'lead-dana',$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
      [parsed.id, raw.name, raw.work, raw.review.autoApproveScore, raw.review.spotCheckPercent, raw.review.escalateAfterDays, raw.tracking.screenshotWindowMinutes, raw.tracking.screenshotRetentionDays],
    );
    for (const r of parsed.rates) {
      const m = r.model;
      await db.query(
        `INSERT INTO rate_versions (id, project_id, pay_model, hourly_cents, per_task_cents, guaranteed_cents, effective_from, effective_to, approved_by, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'fin-sam','eng-seed') ON CONFLICT DO NOTHING`,
        [r.id, parsed.id, m.type, m.type === 'per_task' ? null : m.hourlyCents, m.type === 'per_task' ? m.perTaskCents : null, m.type === 'hybrid' ? m.guaranteedCents : null, r.effectiveFrom, r.effectiveTo ?? null],
      );
    }
  }

  const staff = [
    ['rev-ana', 'Ana Reviewer', 'ana.reviewer@example.com', 'reviewer', ['atlas', 'cedar']],
    ['rev-kofi', 'Kofi Reviewer', 'kofi.reviewer@example.com', 'reviewer', ['delta']],
    ['lead-dana', 'Dana Lead', 'dana.lead@example.com', 'lead', ['atlas']],
    ['lead-ravi', 'Ravi Lead', 'ravi.lead@example.com', 'lead', ['cedar', 'delta']],
    ['fin-sam', 'Sam Finance', 'sam.finance@example.com', 'finance', []],
    ['admin-lee', 'Lee Admin', 'lee.admin@example.com', 'admin', []],
  ] as const;
  for (const [id, name, email, role, access] of staff) {
    await db.query(`INSERT INTO staff_users (id, display_name, email, role) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [id, name, email, role]);
    for (const p of access) await db.query(`INSERT INTO staff_project_access VALUES ($1,$2) ON CONFLICT DO NOTHING`, [id, p]);
  }

  const names = ['Ava Garcia', 'Mateo Nowak', 'Lena Mensah', 'Kofi Schmidt', 'Sofia Silva', 'Diego Kim', 'Marta Ortiz', 'Jonas Fischer', 'Amara Okoye', 'Ines Rossi', 'Wei Chen', 'Noah Dubois'];
  const countries = ['US', 'MX', 'DE', 'ES', 'PL', 'PH', 'BR', 'KE', 'CA', 'GB', 'PT', 'FR'];
  const projectIds = projects.map((p) => p.parsed.id);
  const activities: HubstaffActivity[] = [];
  let slotId = 900000;
  let taskN = 7000;

  for (let i = 0; i < names.length; i++) {
    const cid = `C-${2000 + i}`;
    const hsUser = 50000 + i;
    // Contractor 3 has not set up a payout account yet, so finance sees a payment that can only be held.
    const payout = i === 3 ? [null, null, null] : [i % 4 === 1 ? 'stripe' : 'paypal', `acct-example-${i}`, new Date().toISOString()];
    await db.query(`INSERT INTO contractors (id, display_name, country_code, status, email, payout_rail, payout_account_ref, payout_verified_at, tax_form_type, tax_form_received_at)
                    VALUES ($1,$2,$3,'active',$4,$5,$6,$7,'W-8BEN',now()) ON CONFLICT DO NOTHING`, [cid, names[i], countries[i], `contractor${i}@example.com`, ...payout]);
    await db.query(`INSERT INTO external_ids VALUES ('hubstaff','user',$1,$2) ON CONFLICT DO NOTHING`, [String(hsUser), cid]);
    const pid = projectIds[i % projectIds.length] as string;
    await db.query(`INSERT INTO project_members (project_id, contractor_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [pid, cid]);
    const hsProject = 70000 + projectIds.indexOf(pid);

    for (let d = 1; d <= 17; d++) {
      if (rnd() < 0.45) continue;
      const date = day(d);
      const id = `T-${taskN++}`;
      const slots = 6 + Math.floor(rnd() * 30);
      const claimed = (slots + (rnd() < 0.06 ? 6 : 0)) * 600; // a few claims exceed tracked time
      await db.query(
        `INSERT INTO tasks (id, project_id, contractor_id, submitted_at, work_date, claimed_seconds, output_ref, source) VALUES ($1,$2,$3,$4,$5,$6,$7,'intake')`,
        [id, pid, cid, `${date}T20:00:00Z`, date, claimed, `https://example.com/output/${id}`],
      );
      const startHour = 8 + Math.floor(rnd() * 6);
      const idle = rnd() < 0.06;
      for (let s = 0; s < slots; s++) {
        const gap = s > slots / 2 ? 1 : 0; // a break mid-day splits the session
        const starts = new Date(Date.parse(`${date}T${String(startHour).padStart(2, '0')}:00:00Z`) + (s + gap * 3) * 600_000).toISOString();
        const activity = idle ? 0.05 + rnd() * 0.1 : 0.45 + rnd() * 0.5;
        activities.push({ id: slotId++, user_id: hsUser, project_id: hsProject, task_id: null, date, starts_at: starts, tracked: 600, overall: Math.round(600 * activity), keyboard: Math.round(300 * activity), mouse: Math.round(400 * activity) });
      }
      const r = rnd();
      if (d > 3 && r < 0.55) {
        await db.query(`INSERT INTO review_decisions (task_id, decision, reviewer_id, source, decided_at) VALUES ($1,'auto_approved','auto-qa','auto_qa',$2)`, [id, `${date}T21:00:00Z`]);
        await db.query(`UPDATE tasks SET auto_qa_score = $2, auto_qa_checked_at = $3 WHERE id = $1`, [id, 90 + Math.floor(rnd() * 10), `${date}T21:00:00Z`]);
      } else if (d > 3 && r < 0.75) {
        await db.query(`INSERT INTO review_decisions (task_id, decision, reviewer_id, source, decided_at) VALUES ($1,'approved','rev-ana','reviewer',$2)`, [id, `${day(d - 1)}T15:00:00Z`]);
      } else if (d > 2 && r < 0.83) {
        const reason = ['guidelines', 'incomplete', 'quality'][taskN % 3];
        await db.query(`INSERT INTO review_decisions (task_id, decision, reviewer_id, reason_code, note, source, decided_at) VALUES ($1,'rejected',$2,$3,$4,'reviewer',$5)`, [
          id, pid === 'delta' ? 'rev-kofi' : 'rev-ana', reason, reason === 'quality' ? 'Several labels did not match the examples in the guide.' : null, `${day(d - 1)}T16:00:00Z`,
        ]);
      } else {
        await db.query(`UPDATE tasks SET auto_qa_score = $2, auto_qa_checked_at = now(), spot_check = $3 WHERE id = $1`, [id, 55 + Math.floor(rnd() * 40), rnd() < 0.15]);
      }
    }
  }
  for (let i = 0; i < projectIds.length; i++) await db.query(`INSERT INTO external_ids VALUES ('hubstaff','project',$1,$2) ON CONFLICT DO NOTHING`, [String(70000 + i), projectIds[i]]);

  await db.transaction((tx) => upsertHubstaffActivities(tx, activities));
  await linkTime(db, { from: new Date(`${day(21)}T00:00:00Z`), to: new Date(`${day(-1)}T00:00:00Z`), startedBy: 'seed' });
  await seedBonuses(db, today);
  // Notify contractors about the seeded review decisions, as the notification job would have.
  await db.query(`INSERT INTO job_cursors (name, position) VALUES ('notify:review_decisions', 0) ON CONFLICT DO NOTHING`);
  await notifyReviewDecisions(db);
  await seedPayRuns(db, today);
  await seedAppeals(db, today);
}

/**
 * Bonuses: an approved Atlas hourly uplift covering the last two weeks (so it shows in the runs and the
 * portal), and a Cedar task-count request waiting for finance.
 */
async function seedBonuses(db: Db, today: Date): Promise<void> {
  const start = addDays(latestClosedPeriodStart(today), -7);
  await db.query(
    `INSERT INTO bonus_rules (id, project_id, template, params, starts_at, ends_at, cap_cents, reason, status, requested_by, requested_at, decided_by, decided_at, decision_note)
     VALUES ('B-seed-atlas', 'atlas', 'hourly_uplift', '{"centsPerHour": 200}', $1, $2, 40000, 'Holiday backlog push', 'approved', 'lead-dana', $3, 'fin-sam', $3, 'Approved for two weeks') ON CONFLICT DO NOTHING`,
    [start.toISOString(), addDays(start, 21).toISOString(), addDays(start, -1).toISOString()],
  );
  const ravi: Actor = { id: 'lead-ravi', role: 'lead', projectIds: ['cedar', 'delta'] };
  await requestBonus(db, ravi, { projectId: 'cedar', template: 'task_count', params: { threshold: 6, cents: 5000 }, startsAt: latestClosedPeriodStart(today).toISOString(), endsAt: addDays(latestClosedPeriodStart(today), 14).toISOString(), capCents: 60000, reason: 'Clear the Cedar queue before the holidays' }, today);
}

/** Appeals: Ava appeals her most recent rejection, so Dana has one to decide. */
async function seedAppeals(db: Db, today: Date): Promise<void> {
  const { rows } = await db.query<{ id: string; contractor_id: string }>(
    `SELECT t.id, t.contractor_id FROM tasks t JOIN task_review_status s ON s.task_id = t.id
     WHERE t.contractor_id IN ('C-2000', 'C-2005') AND s.status = 'rejected' AND s.decided_at > $1 ORDER BY s.decided_at DESC`,
    [addDays(today, -13).toISOString()],
  );
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.contractor_id)) continue;
    seen.add(r.contractor_id);
    await fileAppeal(db, r.contractor_id, r.id, 'I followed the current guideline (v3, section 2). The examples in the guide match what I labelled; please take another look.', today);
  }
}

/**
 * Pay run history: the week before last is calculated, confirmed and approved as it would have been
 * on its Wednesday, so the console has a previous week to compare with. Then the weekly job runs for
 * the latest week, which is left for you to confirm and approve.
 */
async function seedPayRuns(db: Db, today: Date): Promise<void> {
  const leads: Record<string, Actor> = {
    atlas: { id: 'lead-dana', role: 'lead', projectIds: ['atlas'] },
    cedar: { id: 'lead-ravi', role: 'lead', projectIds: ['cedar', 'delta'] },
    delta: { id: 'lead-ravi', role: 'lead', projectIds: ['cedar', 'delta'] },
  };
  const finance: Actor = { id: 'fin-sam', role: 'finance', projectIds: 'all' };
  const previous = addDays(latestClosedPeriodStart(today), -7);
  const { runId } = await ensureRun(db, previous, 'pay-run-job');
  const calc = await calculate(db, runId, { by: 'pay-run-job', now: addDays(cutoffFor(previous), 0.05) });
  if (calc.kind === 'official') {
    const view = await runView(db, runId, finance);
    for (const p of view.projects) {
      const lead = leads[p.id];
      if (lead && p.stats.cents > 0) await confirmProject(db, lead, runId, p.id, { calculationId: calc.calculationId, note: 'Hours checked' });
    }
    for (const e of view.exceptions) {
      await resolveException(db, finance, runId, e.id, e.holdOnly ? { resolution: 'hold', note: 'Waiting for payout details' } : { resolution: 'include', note: 'Checked with the project lead' });
    }
    await approveRun(db, finance, runId, { calculationId: calc.calculationId, note: 'Weekly batch' });
  }
  await runWeeklyJob(db, today);
}
