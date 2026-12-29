import { pgError, type Db, type Queryable } from '@caspally/db';
import { findRate, priceTask, type PayModel, type RateVersion, type Task } from '@caspally/pay-engine';
import * as payrun from '@caspally/payrun';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { canReview, canSeeProject, serviceTokenMatches, type AuthProvider, type ContractorAuthProvider, type StaffUser } from './auth.ts';
import { registerWorkflowRoutes } from './workflow-routes.ts';
import { registerPayoutRoutes } from './payout-routes.ts';
import { registerAccountRoutes } from './accounts-routes.ts';
import type { Onboarding } from '@caspally/payouts';
import type { TaxKeyring } from '@caspally/workflow';
import { autoQaOutcome } from './autoqa.ts';

export interface ServerOptions {
  db: Db;
  auth: AuthProvider;
  /** Contractor portal sign-in. Portal routes answer 401 when unset. */
  contractorAuth?: ContractorAuthProvider;
  /** Bearer token for auto-QA and task intake services. Those routes are closed when unset. */
  serviceToken?: string;
  /** Connecting payout accounts (through the payout service). */
  onboarding?: Onboarding;
  /** Keys that encrypt tax ids. Tax forms are refused when unset. */
  taxKeys?: TaxKeyring | null;
  /** The portal's address, where PayPal and Stripe send contractors back. */
  portalUrl?: string;
  logger?: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    staff?: StaffUser;
  }
}

type Rate = { id: string; contractor_id: string | null; pay_model: PayModel['type']; hourly_cents: string | number | null; per_task_cents: string | number | null; guaranteed_cents: string | number | null; effective_from: Date; effective_to: Date | null };

function toRateVersion(projectId: string, r: Rate): RateVersion {
  const n = (v: string | number | null) => Number(v ?? 0);
  const model: PayModel =
    r.pay_model === 'hourly'
      ? { type: 'hourly', hourlyCents: n(r.hourly_cents) }
      : r.pay_model === 'per_task'
        ? { type: 'per_task', perTaskCents: n(r.per_task_cents) }
        : { type: 'hybrid', guaranteedCents: n(r.guaranteed_cents), hourlyCents: n(r.hourly_cents) };
  const rate: RateVersion = { id: r.id, projectId, model, effectiveFrom: new Date(r.effective_from).toISOString() };
  if (r.contractor_id) rate.contractorId = r.contractor_id;
  if (r.effective_to) rate.effectiveTo = new Date(r.effective_to).toISOString();
  return rate;
}

/** What the task pays if approved and if rejected, from the pay terms in force on the work date. */
async function payPreview(db: Queryable, t: { id: string; project_id: string; contractor_id: string; work_date: string | null; submitted_at: Date }, trackedSeconds: number) {
  const rates = (await db.query<Rate>(`SELECT * FROM rate_versions WHERE project_id = $1`, [t.project_id])).rows.map((r) => toRateVersion(t.project_id, r));
  const workedAt = t.work_date ? `${t.work_date}T12:00:00Z` : new Date(t.submitted_at).toISOString();
  const base: Task = { id: t.id, projectId: t.project_id, contractorId: t.contractor_id, workedAt, trackedSeconds, activityPercent: 0, status: 'approved', reviewedAt: workedAt };
  const rate = findRate(rates, base);
  if (!rate) return null;
  const sum = (task: Task) => priceTask(task, rate).reduce((s, l) => s + l.amountCents, 0);
  return { rateVersionId: rate.id, model: rate.model, ifApprovedCents: sum(base), ifRejectedCents: sum({ ...base, status: 'rejected' }) };
}

export function buildServer(opts: ServerOptions): FastifyInstance {
  const { db } = opts;
  // Reject unknown fields instead of silently dropping them (Fastify's default removes them).
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 256 * 1024, ajv: { customOptions: { removeAdditional: false } } });

  const requireStaff = async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await opts.auth(req);
    if (!user) return reply.code(401).send({ error: 'Sign in to continue.' });
    req.staff = user;
  };
  const requireService = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!serviceTokenMatches(req, opts.serviceToken)) return reply.code(401).send({ error: 'A valid service token is required.' });
  };
  const visibleProjects = async (user: StaffUser): Promise<string[]> =>
    user.projectIds === 'all' ? (await db.query<{ id: string }>(`SELECT id FROM projects ORDER BY id`)).rows.map((r) => r.id) : user.projectIds;

  app.get('/api/health', async () => ({ ok: true }));

  app.get('/api/me', { preHandler: requireStaff }, async (req) => req.staff);

  app.get('/api/projects', { preHandler: requireStaff }, async (req) => {
    const ids = await visibleProjects(req.staff as StaffUser);
    const { rows } = await db.query(
      `SELECT p.id, p.name, p.work_description, p.auto_approve_score, p.spot_check_percent, p.escalate_after_days,
              (SELECT count(*)::int FROM tasks t JOIN task_review_status s ON s.task_id = t.id WHERE t.project_id = p.id AND s.status = 'submitted' AND t.paid_in_run_id IS NULL) AS waiting
       FROM projects p WHERE p.id = ANY($1) ORDER BY p.name`,
      [ids],
    );
    return rows;
  });

  app.get<{ Querystring: { projectId?: string } }>('/api/reason-codes', { preHandler: requireStaff }, async (req) => {
    const { rows } = await db.query(`SELECT code, label FROM reason_codes WHERE active AND (project_id IS NULL OR project_id = $1) ORDER BY label`, [req.query.projectId ?? null]);
    return rows;
  });

  app.get<{ Querystring: { projectId?: string; limit?: number } }>(
    '/api/review/queue',
    { preHandler: requireStaff, schema: { querystring: { type: 'object', properties: { projectId: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 500, default: 200 } } } } },
    async (req, reply) => {
      const user = req.staff as StaffUser;
      let ids = await visibleProjects(user);
      if (req.query.projectId) {
        if (!canSeeProject(user, req.query.projectId)) return reply.code(403).send({ error: 'You do not have access to this project.' });
        ids = [req.query.projectId];
      }
      const { rows } = await db.query(
        `SELECT t.id, t.project_id, p.name AS project_name, t.contractor_id, c.display_name AS contractor_name, c.country_code,
                t.work_date::text AS work_date, t.submitted_at, t.claimed_seconds, t.auto_qa_score, t.spot_check,
                COALESCE((SELECT sum(ws.tracked_seconds)::int FROM work_sessions ws WHERE ws.task_id = t.id), 0) AS tracked_seconds,
                (SELECT round(avg(ab.activity_percent))::int FROM activity_blocks ab JOIN work_sessions ws ON ws.id = ab.session_id WHERE ws.task_id = t.id) AS activity_percent,
                (current_date - COALESCE(t.work_date, t.submitted_at::date))::int AS days_waiting
         FROM tasks t
         JOIN task_review_status s ON s.task_id = t.id
         JOIN contractors c ON c.id = t.contractor_id
         JOIN projects p ON p.id = t.project_id
         WHERE s.status = 'submitted' AND t.paid_in_run_id IS NULL AND t.project_id = ANY($1)
         ORDER BY COALESCE(t.work_date, t.submitted_at::date), t.submitted_at, t.id
         LIMIT $2`,
        [ids, req.query.limit ?? 200],
      );
      return rows;
    },
  );

  app.get<{ Params: { id: string } }>('/api/tasks/:id', { preHandler: requireStaff }, async (req, reply) => {
    const user = req.staff as StaffUser;
    const { rows } = await db.query<{ id: string; project_id: string; contractor_id: string; work_date: string | null; submitted_at: Date; [k: string]: unknown }>(
      `SELECT t.*, t.work_date::text AS work_date, c.display_name AS contractor_name, c.country_code, p.name AS project_name, p.work_description,
              p.auto_approve_score, s.status, s.decided_at, s.reviewer_id, s.reason_code, s.note
       FROM tasks t JOIN contractors c ON c.id = t.contractor_id JOIN projects p ON p.id = t.project_id JOIN task_review_status s ON s.task_id = t.id
       WHERE t.id = $1`,
      [req.params.id],
    );
    const task = rows[0];
    if (!task || !canSeeProject(user, task.project_id)) return reply.code(404).send({ error: 'Task not found.' });

    const sessions = (await db.query<{ id: string; tracked_seconds: number }>(`SELECT id, started_at, ended_at, tracked_seconds, source FROM work_sessions WHERE task_id = $1 ORDER BY started_at`, [task.id])).rows;
    const blocks = (await db.query(
      `SELECT ab.session_id, ab.block_start, ab.activity_percent FROM activity_blocks ab JOIN work_sessions ws ON ws.id = ab.session_id WHERE ws.task_id = $1 ORDER BY ab.block_start`,
      [task.id],
    )).rows;
    const screenshots = (await db.query(
      `SELECT sc.id, sc.captured_at, sc.blurred FROM screenshots sc JOIN work_sessions ws ON ws.id = sc.session_id
       WHERE ws.task_id = $1 AND sc.deleted_by_contractor_at IS NULL ORDER BY sc.captured_at`,
      [task.id],
    )).rows;
    const decisions = (await db.query(`SELECT d.decision, COALESCE(u.display_name, d.reviewer_id) AS reviewer, d.reason_code, d.note, d.decided_at, d.source
       FROM review_decisions d LEFT JOIN staff_users u ON u.id = d.reviewer_id WHERE d.task_id = $1 ORDER BY d.decided_at, d.id`, [task.id])).rows;
    const tracked = sessions.reduce((s, x) => s + x.tracked_seconds, 0);
    return { task, trackedSeconds: tracked, sessions, blocks, screenshots, decisions, pay: await payPreview(db, task, tracked) };
  });

  app.post<{ Params: { id: string }; Body: { decision: 'approved' | 'rejected'; reasonCode?: string; note?: string } }>(
    '/api/tasks/:id/decisions',
    {
      preHandler: requireStaff,
      schema: {
        body: {
          type: 'object',
          required: ['decision'],
          additionalProperties: false,
          properties: { decision: { enum: ['approved', 'rejected'] }, reasonCode: { type: 'string', maxLength: 64 }, note: { type: 'string', maxLength: 2000 } },
        },
      },
    },
    async (req, reply) => {
      const user = req.staff as StaffUser;
      if (!canReview(user)) return reply.code(403).send({ error: 'Your role cannot make review decisions.' });
      const { decision, reasonCode, note } = req.body;
      try {
        return await db.transaction(async (tx) => {
          const { rows } = await tx.query<{ project_id: string; status: string; paid_in_run_id: string | null }>(
            `SELECT t.project_id, s.status, t.paid_in_run_id FROM tasks t JOIN task_review_status s ON s.task_id = t.id WHERE t.id = $1 FOR UPDATE OF t`,
            [req.params.id],
          );
          const t = rows[0];
          if (!t || !canSeeProject(user, t.project_id)) return reply.code(404).send({ error: 'Task not found.' });
          if (t.paid_in_run_id) return reply.code(409).send({ error: 'This task is already paid, so its decision is locked.' });
          if (t.status !== 'submitted') return reply.code(409).send({ error: `This task was already ${t.status.replace('_', '-')}. Refresh the queue.` });
          if (decision === 'rejected') {
            if (!reasonCode) return reply.code(400).send({ error: 'Choose a rejection reason. The contractor sees it.' });
            const ok = await tx.query(`SELECT 1 FROM reason_codes WHERE code = $1 AND active AND (project_id IS NULL OR project_id = $2)`, [reasonCode, t.project_id]);
            if (!ok.rows.length) return reply.code(400).send({ error: `"${reasonCode}" is not a rejection reason for this project.` });
          }
          const inserted = await tx.query<{ id: number; decided_at: Date }>(
            `INSERT INTO review_decisions (task_id, decision, reviewer_id, reason_code, note, source) VALUES ($1, $2, $3, $4, $5, 'reviewer') RETURNING id, decided_at`,
            [req.params.id, decision, user.id, decision === 'rejected' ? reasonCode : null, note?.trim() || null],
          );
          await tx.query(`INSERT INTO audit_events (actor_id, action, record_type, record_id, after) VALUES ($1, 'review_decision', 'task', $2, $3)`, [
            user.id,
            req.params.id,
            JSON.stringify({ decision, reasonCode: reasonCode ?? null }),
          ]);
          return reply.code(201).send({ taskId: req.params.id, status: decision, decidedAt: inserted.rows[0]?.decided_at });
        });
      } catch (e) {
        const err = pgError(e);
        if (/already paid/.test(err.message)) return reply.code(409).send({ error: 'This task is already paid, so its decision is locked.' });
        throw e;
      }
    },
  );

  app.post<{ Body: { taskId: string; score: number; checkedAt?: string } }>(
    '/api/auto-qa/results',
    {
      preHandler: requireService,
      schema: {
        body: {
          type: 'object',
          required: ['taskId', 'score'],
          additionalProperties: false,
          properties: { taskId: { type: 'string', maxLength: 128 }, score: { type: 'integer', minimum: 0, maximum: 100 }, checkedAt: { type: 'string', format: 'date-time' } },
        },
      },
    },
    async (req, reply) =>
      db.transaction(async (tx) => {
        const { taskId, score } = req.body;
        const { rows } = await tx.query<{ status: string; auto_approve_score: number; spot_check_percent: number; paid_in_run_id: string | null }>(
          `SELECT s.status, p.auto_approve_score, p.spot_check_percent, t.paid_in_run_id
           FROM tasks t JOIN projects p ON p.id = t.project_id JOIN task_review_status s ON s.task_id = t.id WHERE t.id = $1 FOR UPDATE OF t`,
          [taskId],
        );
        const t = rows[0];
        if (!t) return reply.code(404).send({ error: 'Task not found.' });
        if (t.status !== 'submitted' || t.paid_in_run_id) return reply.code(409).send({ error: `Task already ${t.status}; auto-QA result ignored.` });
        const outcome = autoQaOutcome(taskId, score, t.auto_approve_score, t.spot_check_percent);
        await tx.query(`UPDATE tasks SET auto_qa_score = $2, auto_qa_checked_at = COALESCE($3::timestamptz, now()), spot_check = $4 WHERE id = $1`, [
          taskId,
          score,
          req.body.checkedAt ?? null,
          outcome === 'spot_check',
        ]);
        if (outcome === 'auto_approved') {
          await tx.query(`INSERT INTO review_decisions (task_id, decision, reviewer_id, source) VALUES ($1, 'auto_approved', 'auto-qa', 'auto_qa')`, [taskId]);
        }
        return { taskId, outcome };
      }),
  );

  app.post<{ Body: { externalRef: string; projectId: string; contractorId: string; workDate: string; submittedAt?: string; claimedSeconds?: number; outputRef?: string } }>(
    '/api/intake/tasks',
    {
      preHandler: requireService,
      schema: {
        body: {
          type: 'object',
          required: ['externalRef', 'projectId', 'contractorId', 'workDate'],
          additionalProperties: false,
          properties: {
            externalRef: { type: 'string', minLength: 1, maxLength: 128 },
            projectId: { type: 'string', maxLength: 64 },
            contractorId: { type: 'string', maxLength: 64 },
            workDate: { type: 'string', format: 'date' },
            submittedAt: { type: 'string', format: 'date-time' },
            claimedSeconds: { type: 'integer', minimum: 0, maximum: 86400 },
            outputRef: { type: 'string', maxLength: 1000 },
          },
        },
      },
    },
    async (req, reply) => {
      const b = req.body;
      const id = `in-${b.externalRef}`;
      try {
        const { rows } = await db.query<{ id: string }>(
          `INSERT INTO tasks (id, project_id, contractor_id, submitted_at, work_date, claimed_seconds, output_ref, external_ref, source)
           VALUES ($1, $2, $3, COALESCE($4::timestamptz, now()), $5, $6, $7, $8, 'intake') ON CONFLICT DO NOTHING RETURNING id`,
          [id, b.projectId, b.contractorId, b.submittedAt ?? null, b.workDate, b.claimedSeconds ?? null, b.outputRef ?? null, b.externalRef],
        );
        return reply.code(rows.length ? 201 : 200).send({ taskId: id, created: rows.length > 0 });
      } catch (e) {
        if (pgError(e).code === '23503') return reply.code(400).send({ error: 'Unknown project or contractor.' });
        throw e;
      }
    },
  );

  // ---- Weekly pay run ----
  const STATUS: Record<payrun.PayRunErrorKind, number> = { not_found: 404, forbidden: 403, conflict: 409, invalid: 400 };
  const runRoute = <T>(fn: (user: StaffUser, req: FastifyRequest) => Promise<T>) => async (req: FastifyRequest, reply: FastifyReply) => {
    const user = req.staff as StaffUser;
    if (user.role === 'reviewer') return reply.code(403).send({ error: 'Pay runs are for project leads and finance.' });
    try {
      return await fn(user, req);
    } catch (e) {
      if (e instanceof payrun.PayRunError) return reply.code(STATUS[e.kind]).send({ error: e.message });
      throw e;
    }
  };
  const note = { type: 'string', maxLength: 2000 } as const;
  const runParams = { type: 'object', properties: { id: { type: 'string', pattern: '^\\d{4}-W\\d{2}$' } } } as const;
  type P = { id: string; projectId?: string; exceptionId?: string; contractorId?: string };
  const pid = (req: FastifyRequest) => req.params as P;

  app.get('/api/runs', { preHandler: requireStaff }, runRoute(async () => payrun.listRuns(db)));

  app.get('/api/runs/:id', { preHandler: requireStaff, schema: { params: runParams } }, runRoute(async (user, req) => payrun.runView(db, pid(req).id, user)));

  app.get(
    '/api/runs/:id/payments',
    {
      preHandler: requireStaff,
      schema: {
        params: runParams,
        querystring: {
          type: 'object',
          properties: { filter: { enum: ['all', 'flagged', 'held', 'cleared'] }, q: { type: 'string', maxLength: 100 }, limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 }, offset: { type: 'integer', minimum: 0, default: 0 } },
        },
      },
    },
    runRoute(async (user, req) => payrun.runPayments(db, pid(req).id, user, req.query as { filter?: 'all'; q?: string; limit?: number; offset?: number })),
  );

  app.get(
    '/api/runs/:id/payments/:contractorId',
    { preHandler: requireStaff, schema: { params: runParams } },
    runRoute(async (user, req) => {
      const found = await payrun.runPayment(db, pid(req).id, pid(req).contractorId as string, user);
      if (!found) throw new payrun.PayRunError('not_found', 'No payment for this contractor in this run.');
      return found;
    }),
  );

  const financeOrAdmin = (user: StaffUser) => {
    if (user.role !== 'finance' && user.role !== 'admin') throw new payrun.PayRunError('forbidden', 'Only finance and admins can see this.');
  };

  app.get(
    '/api/runs/:id/export.csv',
    { preHandler: requireStaff, schema: { params: runParams } },
    async (req, reply) =>
      runRoute(async (user) => {
        financeOrAdmin(user);
        const csv = await payrun.runCsv(db, pid(req).id);
        return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="caspally-${pid(req).id}.csv"`).send(csv);
      })(req, reply),
  );

  app.get(
    '/api/runs/:id/audit',
    { preHandler: requireStaff, schema: { params: runParams } },
    runRoute(async (user, req) => {
      financeOrAdmin(user);
      return payrun.auditLog(db, { recordType: 'pay_run', recordId: pid(req).id, limit: 200 });
    }),
  );

  app.post(
    '/api/runs/:id/calculate',
    { preHandler: requireStaff, schema: { params: runParams } },
    runRoute(async (user, req) => {
      if (user.role !== 'finance') throw new payrun.PayRunError('forbidden', 'Only finance can recalculate a run.');
      return payrun.calculate(db, pid(req).id, { by: user.id });
    }),
  );

  app.post(
    '/api/runs/:id/projects/:projectId/confirm',
    { preHandler: requireStaff, schema: { body: { type: 'object', required: ['calculationId'], additionalProperties: false, properties: { calculationId: { type: 'string', maxLength: 20 }, note } } } },
    runRoute(async (user, req) => payrun.confirmProject(db, user, pid(req).id, pid(req).projectId as string, req.body as { calculationId: string; note?: string })),
  );

  app.post(
    '/api/runs/:id/exceptions/:exceptionId/resolve',
    { preHandler: requireStaff, schema: { body: { type: 'object', required: ['resolution', 'note'], additionalProperties: false, properties: { resolution: { enum: ['include', 'hold'] }, note } } } },
    runRoute(async (user, req) => payrun.resolveException(db, user, pid(req).id, pid(req).exceptionId as string, req.body as { resolution: 'include' | 'hold'; note: string })),
  );

  app.post(
    '/api/runs/:id/holds',
    { preHandler: requireStaff, schema: { body: { type: 'object', required: ['contractorId', 'note'], additionalProperties: false, properties: { contractorId: { type: 'string', maxLength: 64 }, note } } } },
    runRoute(async (user, req) => payrun.addHold(db, user, pid(req).id, req.body as { contractorId: string; note: string })),
  );

  app.post(
    '/api/runs/:id/holds/:contractorId/release',
    { preHandler: requireStaff, schema: { body: { type: 'object', required: ['note'], additionalProperties: false, properties: { note } } } },
    runRoute(async (user, req) => payrun.releaseHold(db, user, pid(req).id, { contractorId: pid(req).contractorId as string, note: (req.body as { note: string }).note })),
  );

  app.post(
    '/api/runs/:id/approve',
    { preHandler: requireStaff, schema: { body: { type: 'object', required: ['calculationId'], additionalProperties: false, properties: { calculationId: { type: 'string', maxLength: 20 }, note } } } },
    runRoute(async (user, req) => payrun.approveRun(db, user, pid(req).id, req.body as { calculationId: string; note?: string })),
  );

  app.post(
    '/api/runs/:id/shadow',
    {
      preHandler: requireStaff,
      bodyLimit: 5 * 1024 * 1024,
      schema: { body: { type: 'object', required: ['csv'], additionalProperties: false, properties: { csv: { type: 'string', minLength: 1, maxLength: 5_000_000 }, sourceName: { type: 'string', maxLength: 200 } } } },
    },
    runRoute(async (user, req) => payrun.compareShadow(db, user, pid(req).id, req.body as { csv: string; sourceName?: string })),
  );

  registerWorkflowRoutes(app, db, { requireStaff, contractorAuth: opts.contractorAuth ?? (async () => null) });
  registerPayoutRoutes(app, db, { requireStaff });
  registerAccountRoutes(app, db, {
    requireStaff,
    contractorAuth: opts.contractorAuth ?? (async () => null),
    ...(opts.onboarding ? { onboarding: opts.onboarding } : {}),
    taxKeys: opts.taxKeys ?? null,
    ...(opts.portalUrl ? { portalUrl: opts.portalUrl } : {}),
  });

  return app;
}
