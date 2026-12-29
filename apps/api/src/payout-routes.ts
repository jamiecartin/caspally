import type { Db } from '@caspally/db';
import * as payouts from '@caspally/payouts';
import * as payrun from '@caspally/payrun';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { StaffUser } from './auth.ts';

const STATUS: Record<payrun.PayRunErrorKind, number> = { not_found: 404, forbidden: 403, conflict: 409, invalid: 400 };

function handle<T>(fn: (user: StaffUser, req: FastifyRequest) => Promise<T>) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const user = req.staff as StaffUser;
    if (user.role !== 'finance' && user.role !== 'admin') return reply.code(403).send({ error: 'Payouts are for finance and admins.' });
    try {
      return await fn(user, req);
    } catch (e) {
      if (e instanceof payrun.PayRunError) return reply.code(STATUS[e.kind]).send({ error: e.message });
      throw e;
    }
  };
}

const note = { type: 'string', maxLength: 2000 } as const;
const noteRequired = { type: 'object', required: ['note'], additionalProperties: false, properties: { note } } as const;
const noteOptional = { type: 'object', additionalProperties: false, properties: { note } } as const;
const slot = { type: 'object', required: ['weekday', 'time'], additionalProperties: false, properties: { weekday: { type: 'integer' }, time: { type: 'string', maxLength: 5 } } } as const;
const runParams = { type: 'object', properties: { id: { type: 'string', pattern: '^\\d{4}-W\\d{2}$' } } } as const;
type P = { id: string };
const p = (req: FastifyRequest) => req.params as P;

/**
 * Payouts in the finance console. These routes never talk to PayPal or Stripe; the payout
 * service does that, with its own credentials. Here finance sees status and decides what happens to
 * failed payouts, pauses sending, and runs the go-live steps.
 */
export function registerPayoutRoutes(app: FastifyInstance, db: Db, opts: { requireStaff: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown> }): void {
  const pre = { preHandler: opts.requireStaff };

  app.get('/api/payouts/status', pre, handle(async () => ({ settings: await payrun.getSettings(db), goLive: await payrun.goLiveStatus(db) })));
  app.post('/api/payouts/pause', { ...pre, schema: { body: { type: 'object', required: ['paused', 'note'], additionalProperties: false, properties: { paused: { type: 'boolean' }, note } } } }, handle(async (u, req) => payrun.setPayoutsPaused(db, u, req.body as { paused: boolean; note: string })));
  app.put(
    '/api/payouts/schedule',
    { ...pre, schema: { body: { type: 'object', required: ['schedule'], additionalProperties: false, properties: { schedule: { type: 'object', required: ['paypal', 'stripe'], additionalProperties: false, properties: { paypal: slot, stripe: slot } }, note } } } },
    handle(async (u, req) => payrun.setPayoutSchedule(db, u, req.body as { schedule: payrun.PayoutSchedule; note?: string })),
  );
  app.post('/api/payouts/shadow-mode', { ...pre, schema: { body: noteRequired } }, handle(async (u, req) => payrun.returnToShadow(db, u, req.body as { note: string })));

  app.post('/api/go-live/requests', { ...pre, schema: { body: noteOptional } }, handle(async (u, req) => payrun.requestGoLive(db, u, req.body as { note?: string })));
  app.post('/api/go-live/requests/:id/confirm', pre, handle(async (u, req) => payrun.confirmGoLive(db, u, p(req).id)));
  app.post('/api/go-live/requests/:id/cancel', pre, handle(async (u, req) => payrun.cancelGoLive(db, u, p(req).id)));

  app.post(
    '/api/shadow/:id/explanations',
    { ...pre, schema: { body: { type: 'object', required: ['contractorId', 'explanation'], additionalProperties: false, properties: { contractorId: { type: 'string', maxLength: 64 }, explanation: note } } } },
    handle(async (u, req) => payrun.explainDifference(db, u, { comparisonId: p(req).id, ...(req.body as { contractorId: string; explanation: string }) })),
  );

  app.get('/api/runs/:id/payouts', { ...pre, schema: { params: runParams } }, handle(async (u, req) => payouts.runPayouts(db, p(req).id, u)));
  app.post('/api/runs/:id/close', { ...pre, schema: { params: runParams, body: noteOptional } }, handle(async (u, req) => payouts.closeRun(db, u, p(req).id, req.body as { note?: string })));
  app.get('/api/payouts/:id', pre, handle(async (u, req) => payouts.payoutDetail(db, p(req).id, u)));
  app.post('/api/payouts/:id/retry', { ...pre, schema: { body: noteRequired } }, handle(async (u, req) => payouts.retryPayout(db, u, p(req).id, req.body as { note: string })));
  app.post('/api/payouts/:id/carry-over', { ...pre, schema: { body: noteRequired } }, handle(async (u, req) => payouts.carryOverPayout(db, u, p(req).id, req.body as { note: string })));
}
