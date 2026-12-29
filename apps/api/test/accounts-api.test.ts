import { migrate, openPglite, type Db } from '@caspally/db';
import { devOnboarding } from '@caspally/payouts';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { devContractorAuth, devHeaderAuth } from '../src/auth.ts';
import { buildServer } from '../src/server.ts';

let db: Db;
let app: ReturnType<typeof buildServer>;
const as = (user: string) => ({ 'x-caspally-user': user });
const c = (id: string) => ({ 'x-caspally-contractor': id });

before(async () => {
  db = await openPglite();
  await migrate(db);
  await db.exec(`
    INSERT INTO staff_users (id, display_name, email, role) VALUES ('fin', 'Finance', 'f@example.com', 'finance'), ('lead', 'Lead', 'l@example.com', 'lead');
    INSERT INTO contractors (id, display_name, country_code, email) VALUES ('C-1', 'Ava Garcia', 'US', 'ava@example.com'), ('C-2', 'Lena Mensah', 'DE', 'lena@example.com');
  `);
  app = buildServer({ db, auth: devHeaderAuth(db), contractorAuth: devContractorAuth(db), onboarding: devOnboarding(), taxKeys: { currentId: 't', keys: new Map([['t', randomBytes(32)]]) }, portalUrl: 'https://caspally.example' });
});
after(async () => {
  await app.close();
  await db.close();
});

describe('API: payout accounts and tax forms', () => {
  test('connecting Stripe returns to the configured portal address and connects the account', async () => {
    const start = await app.inject({ method: 'POST', url: '/api/portal/payout-account/stripe/start', headers: c('C-2') });
    const url = start.json().url as string;
    assert.ok(url.startsWith('https://caspally.example/#settings?stripe='), 'never an address from the request');
    const state = url.split('stripe=')[1] as string;
    assert.equal((await app.inject({ method: 'POST', url: '/api/portal/payout-account/stripe/complete', headers: c('C-1'), payload: { state } })).statusCode, 404, 'another contractor cannot finish it');
    const done = await app.inject({ method: 'POST', url: '/api/portal/payout-account/stripe/complete', headers: c('C-2'), payload: { state } });
    assert.equal(done.json().status, 'connected');
    assert.equal((await app.inject({ url: '/api/portal/me', headers: c('C-2') })).json().payout.rail, 'stripe');
    assert.equal((await app.inject({ url: '/api/portal/payout-account', headers: c('C-2') })).json().history[0].source, 'stripe_onboarding');
  });

  test('a W-9 through the API; unknown fields refused; finance sees it masked', async () => {
    const form = { formType: 'W-9', legalName: 'Ava Garcia', classification: 'individual', address: { line1: '1 Main St', city: 'Austin', state: 'TX', zip: '78701' }, tinKind: 'ssn', tin: '123-45-6789', certify: true, signatureName: 'Ava Garcia' };
    assert.equal((await app.inject({ method: 'POST', url: '/api/portal/tax-form', headers: c('C-1'), payload: { ...form, bankAccount: '123' } })).statusCode, 400);
    const ok = await app.inject({ method: 'POST', url: '/api/portal/tax-form', headers: c('C-1'), payload: form });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().tinLast4, '6789');
    assert.equal((await app.inject({ url: '/api/tax-forms', headers: as('lead') })).statusCode, 403);
    const list = await app.inject({ url: '/api/tax-forms', headers: as('fin') });
    assert.equal(list.json().forms[0].contractorId, 'C-1');
    assert.equal(list.body.includes('123456789'), false);
    const reveal = await app.inject({ method: 'POST', url: `/api/tax-forms/${list.json().forms[0].id}/reveal`, headers: as('fin'), payload: { reason: 'Check' } });
    assert.equal(reveal.json().tin, '123456789');
  });
});
