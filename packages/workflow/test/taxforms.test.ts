import { migrate, openPglite, type Db } from '@caspally/db';
import { PayRunError, type Actor } from '@caspally/payrun';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import {
  decryptTin,
  encryptTin,
  getTaxForm,
  listTaxForms,
  myTaxForm,
  rejectTaxForm,
  revealTin,
  submitTaxForm,
  taxFormProblems,
  taxKeyringFromEnv,
  usTinProblem,
  type TaxKeyring,
  type W8BenInput,
  type W9Input,
} from '../src/index.ts';

const fin: Actor = { id: 'fin', role: 'finance', projectIds: 'all' };
const admin: Actor = { id: 'admin', role: 'admin', projectIds: 'all' };
const ring: TaxKeyring = { currentId: 'k1', keys: new Map([['k1', randomBytes(32)]]) };

const w9 = (over: Partial<W9Input> = {}): W9Input => ({
  formType: 'W-9',
  legalName: 'Ava Garcia',
  classification: 'individual',
  address: { line1: '1 Main St', city: 'Austin', state: 'TX', zip: '78701' },
  tinKind: 'ssn',
  tin: '123-45-6789',
  certify: true,
  signatureName: 'ava garcia',
  ...over,
});
const w8 = (over: Partial<W8BenInput> = {}): W8BenInput => ({
  formType: 'W-8BEN',
  legalName: 'Lena Mensah',
  citizenshipCountry: 'DE',
  residence: { line1: 'Hauptstr. 1', city: 'Berlin', postalCode: '10115', country: 'DE' },
  dateOfBirth: '1990-04-02',
  foreignTin: '12 345 678 901',
  certify: true,
  signatureName: 'Lena Mensah',
  ...over,
});

async function rejects(p: Promise<unknown>, kind: PayRunError['kind'], pattern?: RegExp) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof PayRunError, String(e));
    assert.equal(e.kind, kind, e.message);
    if (pattern) assert.match(e.message, pattern);
    return true;
  });
}

describe('tax form rules', () => {
  test('US tax id shapes', () => {
    assert.equal(usTinProblem('ssn', '123-45-6789'), null);
    for (const bad of ['000-12-3456', '666-12-3456', '912-34-5678', '123-00-4567', '123-45-0000', '12345']) assert.ok(usTinProblem('ssn', bad), bad);
    assert.equal(usTinProblem('itin', '912-70-1234'), null);
    assert.ok(usTinProblem('itin', '912-40-1234'));
    assert.equal(usTinProblem('ein', '12-3456789'), null);
    assert.ok(usTinProblem('ein', '07-3456789'));
  });

  test('problems are explained in plain words', () => {
    assert.deepEqual(taxFormProblems(w9()), []);
    assert.deepEqual(taxFormProblems(w8()), []);
    assert.match(taxFormProblems(w9({ signatureName: 'A. Garcia' })).join(), /signature must be your legal name/);
    assert.match(taxFormProblems(w9({ certify: false })).join(), /certification/);
    assert.match(taxFormProblems(w9({ classification: 'c_corporation' })).join(), /business enters its EIN/);
    assert.match(taxFormProblems(w8({ residence: { line1: 'x', city: 'y', country: 'US' } })).join(), /US residents fill in a W-9/);
    assert.match(taxFormProblems(w8({ citizenshipCountry: 'US' })).join(), /US citizens fill in a W-9/);
    assert.match(taxFormProblems(w8({ dateOfBirth: '2015-01-01' })).join(), /18 or older/);
    const { foreignTin: _t, ...noTin } = w8();
    assert.match(taxFormProblems(noTin as W8BenInput).join(), /say why you do not have one/);
    assert.deepEqual(taxFormProblems({ ...(noTin as W8BenInput), foreignTinNotRequiredReason: 'My country does not issue them' }), []);
  });

  test('encryption is bound to the contractor and form; keys rotate', () => {
    const enc = encryptTin(ring, '123456789', 'C-1|W-9');
    assert.ok(!Buffer.from(enc.ciphertext, 'base64').toString('latin1').includes('123456789'));
    assert.equal(decryptTin(ring, enc.ciphertext, enc.keyId, 'C-1|W-9'), '123456789');
    assert.throws(() => decryptTin(ring, enc.ciphertext, enc.keyId, 'C-2|W-9'), 'copied to another contractor it does not decrypt');
    const k2 = randomBytes(32).toString('base64');
    const k1 = (ring.keys.get('k1') as Buffer).toString('base64');
    const rotated = taxKeyringFromEnv({ CASPALLY_TAX_KEYS: `k2:${k2},k1:${k1}` });
    assert.equal(rotated?.currentId, 'k2');
    assert.equal(decryptTin(rotated as TaxKeyring, enc.ciphertext, 'k1', 'C-1|W-9'), '123456789', 'old forms still open after rotation');
    assert.throws(() => taxKeyringFromEnv({ CASPALLY_TAX_KEYS: 'k1:short' }), /32 bytes/);
    assert.equal(taxKeyringFromEnv({ NODE_ENV: 'production' }, { devKeyFile: '/tmp/x' }), null, 'no development key in production');
  });
});

describe('tax forms in the portal and for finance', () => {
  let db: Db;
  before(async () => {
    db = await openPglite();
    await migrate(db);
    await db.exec(`INSERT INTO contractors (id, display_name, country_code) VALUES ('C-1', 'Ava Garcia', 'US'), ('C-2', 'Lena Mensah', 'DE'), ('C-3', 'Kofi', 'GH');`);
  });
  after(() => db.close());

  test('submitting puts the form on file; the tax id is stored encrypted with only the last 4 in clear', async () => {
    await rejects(submitTaxForm(db, null, 'C-1', w9()), 'conflict', /cannot be accepted/);
    await rejects(submitTaxForm(db, ring, 'C-1', w9({ tin: '000-00-0000' })), 'invalid', /SSN/);
    const f = await submitTaxForm(db, ring, 'C-1', w9());
    assert.deepEqual([f.formType, f.tinKind, f.tinLast4], ['W-9', 'ssn', '6789']);
    const row = (await db.query<{ tin_ciphertext: string; data: unknown }>(`SELECT tin_ciphertext, data FROM tax_forms WHERE id = $1`, [f.id])).rows[0];
    assert.ok(row && !row.tin_ciphertext.includes('123456789') && !JSON.stringify(row.data).includes('6789'));
    const c = (await db.query<{ tax_form_type: string; tax_form_received_at: Date | null }>(`SELECT tax_form_type, tax_form_received_at FROM contractors WHERE id = 'C-1'`)).rows[0];
    assert.equal(c?.tax_form_type, 'W-9');
    assert.ok(c?.tax_form_received_at);
    assert.equal((await myTaxForm(db, 'C-1'))?.tinLast4, '6789');
  });

  test('a new submission supersedes the old one', async () => {
    await submitTaxForm(db, ring, 'C-2', w8());
    const second = await submitTaxForm(db, ring, 'C-2', w8({ residence: { line1: 'Neue Str. 2', city: 'Hamburg', country: 'DE' } }));
    const statuses = (await db.query<{ status: string }>(`SELECT status FROM tax_forms WHERE contractor_id = 'C-2' ORDER BY id`)).rows.map((r) => r.status);
    assert.deepEqual(statuses, ['superseded', 'submitted']);
    assert.equal((await myTaxForm(db, 'C-2'))?.id, second.id);
  });

  test('finance only: list, see masked, reveal with a reason (audited without the number), reject', async () => {
    await rejects(listTaxForms(db, admin), 'forbidden');
    const list = await listTaxForms(db, fin);
    assert.deepEqual(list.forms.map((f) => f.contractorId).sort(), ['C-1', 'C-2']);
    assert.deepEqual((await listTaxForms(db, fin, { status: 'missing' })).missing.map((m) => m.contractorId), ['C-3']);
    const id = list.forms.find((f) => f.contractorId === 'C-1')?.id as string;
    const detail = await getTaxForm(db, fin, id);
    assert.equal(detail.tinLast4, '6789');
    assert.equal(JSON.stringify(detail).includes('123456789'), false);

    await rejects(revealTin(db, ring, fin, id, { reason: ' ' }), 'invalid');
    await rejects(revealTin(db, ring, admin, id, { reason: 'x' }), 'forbidden');
    assert.deepEqual(await revealTin(db, ring, fin, id, { reason: 'Year-end 1099 check' }), { tin: '123456789', usTin: null });
    const a = (await db.query<{ after: unknown }>(`SELECT after FROM audit_events WHERE action = 'tax_id_revealed'`)).rows[0];
    assert.ok(a && !JSON.stringify(a.after).includes('123456789') && JSON.stringify(a.after).includes('Year-end'));

    await rejectTaxForm(db, fin, id, { reason: 'The name does not match your SSN.' });
    await rejects(rejectTaxForm(db, fin, id, { reason: 'again' }), 'conflict');
    const c = (await db.query<{ tax_form_received_at: Date | null }>(`SELECT tax_form_received_at FROM contractors WHERE id = 'C-1'`)).rows[0];
    assert.equal(c?.tax_form_received_at, null, 'off file: payouts hold until a new form is in');
    assert.equal((await myTaxForm(db, 'C-1'))?.status, 'rejected');
    const n = (await db.query<{ title: string; body: string }>(`SELECT title, body FROM notifications WHERE recipient_id = 'C-1'`)).rows[0];
    assert.match(n?.title ?? '', /fill in your W-9 again/);
    assert.match(n?.body ?? '', /does not match/);
  });
});
