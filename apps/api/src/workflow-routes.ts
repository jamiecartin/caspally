import type { Db } from '@caspally/db';
import * as notify from '@caspally/notify';
import { PayRunError, type PayRunErrorKind } from '@caspally/payrun';
import * as wf from '@caspally/workflow';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ContractorAuthProvider, ContractorUser, StaffUser } from './auth.ts';

declare module 'fastify' {
  interface FastifyRequest {
    contractor?: ContractorUser;
  }
}

const STATUS: Record<PayRunErrorKind, number> = { not_found: 404, forbidden: 403, conflict: 409, invalid: 400 };

/** Maps expected refusals to HTTP statuses with the message written for the person. */
function handle<T>(fn: (req: FastifyRequest) => Promise<T>) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      return await fn(req);
    } catch (e) {
      if (e instanceof PayRunError) return reply.code(STATUS[e.kind]).send({ error: e.message });
      if (e instanceof notify.PreferenceError) return reply.code(400).send({ error: e.message });
      throw e;
    }
  };
}

const note = { type: 'string', maxLength: 2000 } as const;
const isoDate = { type: 'string', format: 'date-time' } as const;
const bonusBody = {
  type: 'object',
  required: ['projectId', 'template', 'params', 'startsAt', 'endsAt', 'reason'],
  additionalProperties: false,
  properties: {
    projectId: { type: 'string', maxLength: 64 },
    template: { enum: ['hourly_uplift', 'window_multiplier', 'task_count', 'quality', 'one_time'] },
    // Checked field by field by the pay engine's bonus validation.
    params: { type: 'object', maxProperties: 10 },
    startsAt: isoDate,
    endsAt: isoDate,
    capCents: { type: 'integer', minimum: 1, maximum: 100_000_000 },
    reason: { type: 'string', maxLength: 500 },
  },
} as const;
const prefsBody = {
  type: 'object',
  required: ['changes'],
  additionalProperties: false,
  properties: { changes: { type: 'array', maxItems: 20, items: { type: 'object', required: ['kind', 'email'], additionalProperties: false, properties: { kind: { type: 'string', maxLength: 40 }, email: { enum: ['immediate', 'digest', 'off'] } } } } },
} as const;
const inboxQuery = { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100 }, before: { type: 'string', pattern: '^\\d{1,18}$' } } } as const;
const readBody = { type: 'object', required: ['ids'], additionalProperties: false, properties: { ids: { anyOf: [{ const: 'all' }, { type: 'array', maxItems: 200, items: { type: 'string', pattern: '^\\d{1,18}$' } }] } } } as const;

type Params = { id: string; taskId: string; runId: string };

/** Bonuses, appeals and notifications for staff; the contractor portal. */
export function registerWorkflowRoutes(app: FastifyInstance, db: Db, opts: { requireStaff: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>; contractorAuth: ContractorAuthProvider }): void {
  const { requireStaff } = opts;
  const staff = (req: FastifyRequest) => req.staff as StaffUser;
  const p = (req: FastifyRequest) => req.params as Params;
  const requireContractor = async (req: FastifyRequest, reply: FastifyReply) => {
    const c = await opts.contractorAuth(req);
    if (!c) return reply.code(401).send({ error: 'Sign in to the contractor portal to continue.' });
    req.contractor = c;
  };
  const me = (req: FastifyRequest) => req.contractor as ContractorUser;

  // ---- Bonuses (leads request, finance decides) ----
  app.get('/api/bonuses', { preHandler: requireStaff }, handle(async (req) => wf.listBonuses(db, staff(req))));
  app.post('/api/bonuses', { preHandler: requireStaff, schema: { body: bonusBody } }, async (req, reply) =>
    handle(async () => reply.code(201).send(await wf.requestBonus(db, staff(req), req.body as wf.BonusRequestInput)))(req, reply),
  );
  app.post('/api/bonuses/estimate', { preHandler: requireStaff, schema: { body: bonusBody } }, handle(async (req) => {
    const user = staff(req);
    const body = req.body as wf.BonusRequestInput;
    if (user.role === 'reviewer' || (user.projectIds !== 'all' && !user.projectIds.includes(body.projectId))) throw new PayRunError('forbidden', 'You cannot estimate bonuses for this project.');
    return wf.estimateBonus(db, body);
  }));
  app.get('/api/bonuses/:id', { preHandler: requireStaff }, handle(async (req) => wf.getBonus(db, staff(req), p(req).id)));
  app.post('/api/bonuses/:id/withdraw', { preHandler: requireStaff }, handle(async (req) => wf.withdrawBonus(db, staff(req), p(req).id)));
  app.post(
    '/api/bonuses/:id/decide',
    { preHandler: requireStaff, schema: { body: { type: 'object', required: ['decision'], additionalProperties: false, properties: { decision: { enum: ['approve', 'decline'] }, note } } } },
    handle(async (req) => wf.decideBonus(db, staff(req), p(req).id, req.body as { decision: 'approve' | 'decline'; note?: string })),
  );
  app.post(
    '/api/bonuses/:id/end',
    { preHandler: requireStaff, schema: { body: { type: 'object', required: ['note'], additionalProperties: false, properties: { note } } } },
    handle(async (req) => wf.endBonus(db, staff(req), p(req).id, req.body as { note: string })),
  );

  // ---- Appeals (leads decide) ----
  app.get(
    '/api/appeals',
    { preHandler: requireStaff, schema: { querystring: { type: 'object', properties: { status: { enum: ['open', 'decided', 'all'] } } } } },
    handle(async (req) => wf.listAppeals(db, staff(req), req.query as { status?: 'open' })),
  );
  app.post(
    '/api/appeals/:id/decide',
    { preHandler: requireStaff, schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: '^\\d{1,18}$' } } }, body: { type: 'object', required: ['outcome', 'note'], additionalProperties: false, properties: { outcome: { enum: ['overturned', 'upheld'] }, note } } } },
    handle(async (req) => wf.decideAppeal(db, staff(req), p(req).id, req.body as { outcome: 'overturned' | 'upheld'; note: string })),
  );

  // ---- Staff notifications ----
  const staffWho = (req: FastifyRequest): notify.Recipient => ({ type: 'staff', id: staff(req).id });
  app.get('/api/notifications', { preHandler: requireStaff, schema: { querystring: inboxQuery } }, handle(async (req) => notify.inbox(db, staffWho(req), req.query as { limit?: number })));
  app.post('/api/notifications/read', { preHandler: requireStaff, schema: { body: readBody } }, handle(async (req) => ({ marked: await notify.markRead(db, staffWho(req), (req.body as { ids: string[] | 'all' }).ids) })));
  app.get('/api/notifications/preferences', { preHandler: requireStaff }, handle(async (req) => notify.preferences(db, staffWho(req))));
  app.put('/api/notifications/preferences', { preHandler: requireStaff, schema: { body: prefsBody } }, handle(async (req) => notify.setPreferences(db, staffWho(req), (req.body as { changes: Array<{ kind: string; email: string }> }).changes)));

  // ---- Contractor portal. The contractor id always comes from sign-in. ----
  const who = (req: FastifyRequest): notify.Recipient => ({ type: 'contractor', id: me(req).id });
  app.get('/api/portal/me', { preHandler: requireContractor }, handle(async (req) => wf.portalProfile(db, me(req).id)));
  app.get('/api/portal/summary', { preHandler: requireContractor }, handle(async (req) => wf.portalSummary(db, me(req).id)));
  app.get(
    '/api/portal/tasks',
    {
      preHandler: requireContractor,
      schema: { querystring: { type: 'object', properties: { filter: { enum: ['all', 'waiting', 'approved', 'rejected'] }, limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 }, offset: { type: 'integer', minimum: 0, default: 0 } } } },
    },
    handle(async (req) => wf.portalTasks(db, me(req).id, req.query as { filter?: 'all'; limit?: number; offset?: number })),
  );
  app.post(
    '/api/portal/tasks/:taskId/appeal',
    { preHandler: requireContractor, schema: { body: { type: 'object', required: ['message'], additionalProperties: false, properties: { message: { type: 'string', maxLength: 4000 } } } } },
    async (req, reply) => handle(async () => reply.code(201).send(await wf.fileAppeal(db, me(req).id, p(req).taskId, (req.body as { message: string }).message)))(req, reply),
  );
  app.get('/api/portal/appeals', { preHandler: requireContractor }, handle(async (req) => wf.contractorAppeals(db, me(req).id)));
  app.post(
    '/api/portal/appeals/:id/withdraw',
    { preHandler: requireContractor, schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: '^\\d{1,18}$' } } } } },
    handle(async (req) => {
      await wf.withdrawAppeal(db, me(req).id, p(req).id);
      return { ok: true };
    }),
  );
  app.get('/api/portal/payments', { preHandler: requireContractor }, handle(async (req) => wf.portalPayments(db, me(req).id)));
  app.get(
    '/api/portal/payments/:runId',
    { preHandler: requireContractor, schema: { params: { type: 'object', properties: { runId: { type: 'string', pattern: '^\\d{4}-W\\d{2}$' } } } } },
    handle(async (req) => wf.portalPayment(db, me(req).id, p(req).runId)),
  );
  app.get('/api/portal/notifications', { preHandler: requireContractor, schema: { querystring: inboxQuery } }, handle(async (req) => notify.inbox(db, who(req), req.query as { limit?: number })));
  app.post('/api/portal/notifications/read', { preHandler: requireContractor, schema: { body: readBody } }, handle(async (req) => ({ marked: await notify.markRead(db, who(req), (req.body as { ids: string[] | 'all' }).ids) })));
  app.get('/api/portal/notifications/preferences', { preHandler: requireContractor }, handle(async (req) => notify.preferences(db, who(req))));
  app.put('/api/portal/notifications/preferences', { preHandler: requireContractor, schema: { body: prefsBody } }, handle(async (req) => notify.setPreferences(db, who(req), (req.body as { changes: Array<{ kind: string; email: string }> }).changes)));
}
