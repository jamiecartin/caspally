import { PGlite } from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, describe, test } from 'node:test';

// Runs the migration against PostgreSQL (PGlite, in-process) and checks the rules that protect money.
const migration = readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8');
let db: PGlite;

before(async () => {
  db = new PGlite();
  await db.exec(migration);
  await db.exec(`
    INSERT INTO contractors (id, display_name, country_code) VALUES ('C-1', 'Test', 'US');
    INSERT INTO projects (id, name, work_description, lead_user_id, auto_approve_score, spot_check_percent, escalate_after_days)
      VALUES ('atlas', 'Atlas', 'Rating', 'lead', 90, 5, 14);
    INSERT INTO rate_versions (id, project_id, pay_model, hourly_cents, effective_from, approved_by, created_by)
      VALUES ('atlas-v1', 'atlas', 'hourly', 2200, '2026-01-01Z', 'finance', 'eng');
    INSERT INTO pay_runs (id, period_start, cutoff) VALUES ('2026-W51', '2026-12-14Z', '2026-12-22T23:59:59Z');
    INSERT INTO pay_runs (id, period_start, cutoff) VALUES ('2026-W52', '2026-12-21Z', '2026-12-29T23:59:59Z');
    INSERT INTO tasks (id, project_id, contractor_id, submitted_at) VALUES ('T-1', 'atlas', 'C-1', '2026-12-15Z');
    INSERT INTO review_decisions (task_id, decision, reviewer_id) VALUES ('T-1', 'approved', 'r1');
    INSERT INTO pay_lines (run_id, contractor_id, project_id, line_type, amount_cents, task_id, rate_version_id, detail)
      VALUES ('2026-W51', 'C-1', 'atlas', 'work', 2200, 'T-1', 'atlas-v1', '1h × $22');
    INSERT INTO audit_events (actor_id, action, record_type, record_id) VALUES ('finance', 'approve', 'pay_run', '2026-W51');
  `);
});

const refused = (sql: string, pattern: RegExp) => assert.rejects(db.exec(sql), pattern);

describe('schema rules', () => {
  test('pay lines and the audit log are append-only', async () => {
    await refused(`UPDATE pay_lines SET amount_cents = 9999`, /append-only/);
    await refused(`DELETE FROM pay_lines`, /append-only/);
    await refused(`DELETE FROM audit_events`, /append-only/);
  });

  test('a rejection needs a reason code', async () => {
    await refused(`INSERT INTO review_decisions (task_id, decision, reviewer_id) VALUES ('T-1', 'rejected', 'r1')`, /review_decisions_check/);
  });

  test('a rate change needs a second person and must match its pay model', async () => {
    await refused(`INSERT INTO rate_versions (id, project_id, pay_model, hourly_cents, effective_from, approved_by, created_by) VALUES ('v2', 'atlas', 'hourly', 2500, '2026-12-20Z', 'eng', 'eng')`, /check constraint/);
    await refused(`INSERT INTO rate_versions (id, project_id, pay_model, per_task_cents, effective_from, approved_by, created_by) VALUES ('v3', 'atlas', 'hourly', 1800, '2026-12-20Z', 'finance', 'eng')`, /check constraint/);
  });

  test('a bonus cannot be approved by the person who requested it', async () => {
    await refused(
      `INSERT INTO bonus_rules (id, project_id, template, params, starts_at, ends_at, reason, status, requested_by, decided_by, decided_at) VALUES ('B-1', 'atlas', 'hourly_uplift', '{}', '2026-12-14Z', '2026-12-21Z', 'x', 'approved', 'lead', 'lead', now())`,
      /bonus_rules_check/,
    );
  });

  test('screenshots must be taken at least every 5 minutes', async () => {
    await refused(`UPDATE projects SET screenshot_window_minutes = 10`, /screenshot_window_minutes/);
  });

  test('no negative pay lines: losses on paid work are absorbed, never clawed back', async () => {
    await refused(
      `INSERT INTO pay_lines (run_id, contractor_id, project_id, line_type, amount_cents, adjustment_reason, adjustment_approved_by, detail) VALUES ('2026-W52', 'C-1', 'atlas', 'adjustment', -500, 'clawback', 'finance', 'x')`,
      /amount_cents_check/,
    );
  });

  test('once paid, a task stays paid and its review decision is locked', async () => {
    await db.exec(`UPDATE tasks SET paid_in_run_id = '2026-W51' WHERE id = 'T-1'`);
    await refused(`INSERT INTO review_decisions (task_id, decision, reviewer_id, reason_code) VALUES ('T-1', 'rejected', 'r1', 'quality')`, /already paid/);
    await refused(`UPDATE tasks SET paid_in_run_id = NULL WHERE id = 'T-1'`, /cannot change/);
  });

  test('an approved run takes no new lines; corrections go to the next open run', async () => {
    await db.exec(`UPDATE pay_runs SET status = 'approved', approved_by = 'finance', approved_at = now() WHERE id = '2026-W51'`);
    const line = (run: string) =>
      `INSERT INTO pay_lines (run_id, contractor_id, project_id, line_type, amount_cents, adjustment_reason, adjustment_approved_by, detail) VALUES ('${run}', 'C-1', 'atlas', 'adjustment', 300, 'underpaid', 'finance', 'Correction')`;
    await refused(line('2026-W51'), /new lines go to the next run/);
    await db.exec(line('2026-W52'));
    const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM pay_lines WHERE run_id = '2026-W52'`);
    assert.equal(rows[0]?.n, 1);
  });
});
