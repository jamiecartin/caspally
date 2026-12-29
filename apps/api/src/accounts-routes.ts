import type { Db } from '@caspally/db';
import * as payouts from '@caspally/payouts';
import { PayRunError, type PayRunErrorKind } from '@caspally/payrun';
import * as wf from '@caspally/workflow';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ContractorAuthProvider, ContractorUser, StaffUser } from './auth.ts';

const STATUS: Record<PayRunErrorKind, number> = { not_found: 404, forbidden: 403, conflict: 409, invalid: 400 };
function handle<T>(fn: (req: FastifyRequest) => Promise<T>) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      return await fn(req);
    } catch (e) {
      if (e instanceof PayRunError) return reply.code(STATUS[e.kind]).send({ error: e.message });
      throw e;
    }
  };
}

export interface AccountsRouteOptions {
  requireStaff: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  contractorAuth: ContractorAuthProvider;
  /** Reaches Stripe and PayPal through the payout service (or development stand-ins). */
  onboarding?: payouts.Onboarding;
  taxKeys?: wf.TaxKeyring | null;
  /** The portal's own address, from configuration, never from the request: providers send contractors back here. */
  portalUrl?: string;
}

const str = (max: number) => ({ type: 'string', maxLength: max }) as const;
const iso2 = { type: 'string', pattern: '^[A-Z]{2}$' } as const;
const w9 = {
  type: 'object',
  additionalProperties: false,
  required: ['formType', 'legalName', 'classification', 'address', 'tinKind', 'tin', 'certify', 'signatureName'],
  properties: {
    formType: { const: 'W-9' },
    legalName: str(200),
    businessName: str(200),
    classification: { enum: ['individual', 'c_corporation', 's_corporation', 'partnership', 'llc', 'trust'] },
    address: { type: 'object', additionalProperties: false, required: ['line1', 'city', 'state', 'zip'], properties: { line1: str(200), city: str(100), state: str(2), zip: str(10) } },
    tinKind: { enum: ['ssn', 'itin', 'ein'] },
    tin: str(11),
    certify: { type: 'boolean' },
    signatureName: str(200),
  },
} as const;
const w8 = {
  type: 'object',
  additionalProperties: false,
  required: ['formType', 'legalName', 'citizenshipCountry', 'residence', 'dateOfBirth', 'certify', 'signatureName'],
  properties: {
    formType: { const: 'W-8BEN' },
    legalName: str(200),
    citizenshipCountry: iso2,
    residence: { type: 'object', additionalProperties: false, required: ['line1', 'city', 'country'], properties: { line1: str(200), city: str(100), postalCode: str(20), country: iso2 } },
    dateOfBirth: str(10),
    foreignTin: str(30),
    foreignTinNotRequiredReason: str(300),
    usTin: str(11),
    treaty: {
      type: 'object',
      additionalProperties: false,
      required: ['country', 'article', 'ratePercent', 'incomeType'],
      properties: { country: iso2, article: str(40), ratePercent: { type: 'number' }, incomeType: str(100), reason: str(500) },
    },
    certify: { type: 'boolean' },
    signatureName: str(200),
  },
} as const;

/**
 * Payout accounts and tax forms: contractors connect an account and submit a tax form in the portal;
 * finance reviews tax forms.
 */
export function registerAccountRoutes(app: FastifyInstance, db: Db, opts: AccountsRouteOptions): void {
  const requireContractor = async (req: FastifyRequest, reply: FastifyReply) => {
    const c = await opts.contractorAuth(req);
    if (!c) return reply.code(401).send({ error: 'Sign in to the contractor portal to continue.' });
    req.contractor = c;
  };
  const me = (req: FastifyRequest) => (req.contractor as ContractorUser).id;
  const pre = { preHandler: requireContractor };
  const portalUrl = (opts.portalUrl ?? 'http://localhost:5173').replace(/\/$/, '');
  const paypalRedirect = `${portalUrl}/?paypal=return`;
  const onboarding = () => {
    if (!opts.onboarding) throw new PayRunError('conflict', 'Connecting payout accounts is not available yet.');
    return opts.onboarding;
  };

  app.get('/api/portal/payout-account', pre, handle(async (req) => ({ history: await payouts.accountHistory(db, me(req)) })));
  app.post('/api/portal/payout-account/stripe/start', pre, handle(async (req) => payouts.startStripeConnect(db, onboarding(), me(req), { portalUrl })));
  app.post(
    '/api/portal/payout-account/stripe/complete',
    { ...pre, schema: { body: { type: 'object', required: ['state'], additionalProperties: false, properties: { state: { type: 'string', pattern: '^[0-9a-f]{48}$' } } } } },
    handle(async (req) => payouts.completeStripeConnect(db, onboarding(), me(req), (req.body as { state: string }).state)),
  );
  app.post('/api/portal/payout-account/paypal/start', pre, handle(async (req) => payouts.startPaypalConnect(db, onboarding(), me(req), { redirectUri: paypalRedirect })));
  app.post(
    '/api/portal/payout-account/paypal/complete',
    { ...pre, schema: { body: { type: 'object', required: ['state', 'code'], additionalProperties: false, properties: { state: { type: 'string', pattern: '^[0-9a-f]{48}$' }, code: str(2000) } } } },
    handle(async (req) => payouts.completePaypalConnect(db, onboarding(), me(req), { ...(req.body as { state: string; code: string }), redirectUri: paypalRedirect })),
  );

  app.get('/api/portal/tax-form', pre, handle(async (req) => ({ form: await wf.myTaxForm(db, me(req)) })));
  app.post('/api/portal/tax-form', { ...pre, bodyLimit: 16 * 1024, schema: { body: { oneOf: [w9, w8] } } }, handle(async (req) => wf.submitTaxForm(db, opts.taxKeys ?? null, me(req), req.body as wf.TaxFormInput)));

  // ---- Finance ----
  const staff = (req: FastifyRequest) => req.staff as StaffUser;
  const sp = { preHandler: opts.requireStaff };
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;
  const reason = { type: 'object', required: ['reason'], additionalProperties: false, properties: { reason: str(1000) } } as const;
  app.get('/api/tax-forms', { ...sp, schema: { querystring: { type: 'object', properties: { status: { enum: ['submitted', 'rejected', 'missing'] } } } } }, handle(async (req) => wf.listTaxForms(db, staff(req), req.query as { status?: 'submitted' })));
  app.get('/api/tax-forms/:id', sp, handle(async (req) => wf.getTaxForm(db, staff(req), id(req))));
  app.post('/api/tax-forms/:id/reveal', { ...sp, schema: { body: reason } }, handle(async (req) => wf.revealTin(db, opts.taxKeys ?? null, staff(req), id(req), req.body as { reason: string })));
  app.post('/api/tax-forms/:id/reject', { ...sp, schema: { body: reason } }, handle(async (req) => wf.rejectTaxForm(db, staff(req), id(req), req.body as { reason: string })));
}
