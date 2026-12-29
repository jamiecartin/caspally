import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Db, Queryable } from '@caspally/db';
import { notify } from '@caspally/notify';
import { audit, PayRunError, type Actor } from '@caspally/payrun';

/**
 * Tax forms collected in the portal: W-9 for US persons, W-8BEN for everyone else
 * (individuals). Submitting one puts the contractor's tax form on file; finance can reject it with a
 * reason, which takes it off file again and tells the contractor.
 *
 * The tax id is encrypted with AES-256-GCM before it reaches the database, bound to the contractor and
 * form type. Only its last 4 digits are kept in clear. Finance reveals the full number one form at a
 * time, with a reason, and every reveal is audited. Nobody else can.
 */

// ---- Keys ----

export interface TaxKeyring {
  currentId: string;
  keys: Map<string, Buffer>;
}

/** CASPALLY_TAX_KEYS="k2:<base64 32 bytes>,k1:<base64>": the first key encrypts, all keys decrypt (for rotation). */
export function taxKeyringFromEnv(env: NodeJS.ProcessEnv, opts: { devKeyFile?: string } = {}): TaxKeyring | null {
  const raw = env.CASPALLY_TAX_KEYS?.trim();
  if (raw) {
    const keys = new Map<string, Buffer>();
    let currentId = '';
    for (const part of raw.split(',')) {
      const [id, b64] = part.trim().split(':');
      const key = Buffer.from(b64 ?? '', 'base64');
      if (!id || key.length !== 32) throw new Error('Each CASPALLY_TAX_KEYS entry must be id:<32 bytes in base64>.');
      keys.set(id, key);
      currentId ||= id;
    }
    return { currentId, keys };
  }
  if (env.NODE_ENV === 'production' || !opts.devKeyFile) return null;
  // Development only: a random key kept in .data, so sample forms survive restarts.
  if (!existsSync(opts.devKeyFile)) writeFileSync(opts.devKeyFile, randomBytes(32).toString('base64'), { mode: 0o600 });
  return { currentId: 'dev', keys: new Map([['dev', Buffer.from(readFileSync(opts.devKeyFile, 'utf8').trim(), 'base64')]]) };
}

export function encryptTin(ring: TaxKeyring, tin: string, context: string): { ciphertext: string; keyId: string } {
  const key = ring.keys.get(ring.currentId) as Buffer;
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(context, 'utf8'));
  const ct = Buffer.concat([c.update(tin, 'utf8'), c.final()]);
  return { ciphertext: Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64'), keyId: ring.currentId };
}

export function decryptTin(ring: TaxKeyring, ciphertext: string, keyId: string, context: string): string {
  const key = ring.keys.get(keyId);
  if (!key) throw new PayRunError('conflict', `The key this tax id was encrypted with (${keyId}) is not configured.`);
  const buf = Buffer.from(ciphertext, 'base64');
  const d = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  d.setAAD(Buffer.from(context, 'utf8'));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
}

// ---- Validation ----

export type W9Classification = 'individual' | 'c_corporation' | 's_corporation' | 'partnership' | 'llc' | 'trust';
export interface W9Input {
  formType: 'W-9';
  legalName: string;
  businessName?: string;
  classification: W9Classification;
  address: { line1: string; city: string; state: string; zip: string };
  tinKind: 'ssn' | 'itin' | 'ein';
  tin: string;
  certify: boolean;
  signatureName: string;
}
export interface W8BenInput {
  formType: 'W-8BEN';
  legalName: string;
  citizenshipCountry: string;
  residence: { line1: string; city: string; postalCode?: string; country: string };
  dateOfBirth: string;
  foreignTin?: string;
  /** Why there is no foreign tax id (for example the country does not issue one). */
  foreignTinNotRequiredReason?: string;
  usTin?: string;
  treaty?: { country: string; article: string; ratePercent: number; incomeType: string; reason?: string };
  certify: boolean;
  signatureName: string;
}
export type TaxFormInput = W9Input | W8BenInput;

const digits = (s: string) => s.replace(/[\s-]/g, '');
const ISO2 = /^[A-Z]{2}$/;
const sameName = (a: string, b: string) => a.trim().replace(/\s+/g, ' ').toLowerCase() === b.trim().replace(/\s+/g, ' ').toLowerCase();

/** IRS rules for the shape of an SSN, ITIN or EIN. They catch typos, not every invalid number. */
export function usTinProblem(kind: 'ssn' | 'itin' | 'ein', raw: string): string | null {
  const t = digits(raw);
  if (!/^\d{9}$/.test(t)) return `The ${kind.toUpperCase()} must be 9 digits.`;
  const area = Number(t.slice(0, 3));
  const group = Number(t.slice(3, 5));
  if (kind === 'ssn') {
    if (area === 0 || area === 666 || area >= 900 || group === 0 || t.slice(5) === '0000') return 'That is not a valid SSN.';
  } else if (kind === 'itin') {
    if (t[0] !== '9' || !((group >= 50 && group <= 65) || (group >= 70 && group <= 88) || (group >= 90 && group <= 92) || (group >= 94 && group <= 99))) return 'That is not a valid ITIN (it starts with 9).';
  } else if (['00', '07', '08', '09', '17', '18', '19', '28', '29', '49', '69', '70', '78', '79', '89'].includes(t.slice(0, 2))) {
    return 'That is not a valid EIN.';
  }
  return null;
}

/** Every problem with the form, in plain words; empty when it can be accepted. */
export function taxFormProblems(f: TaxFormInput, today = new Date()): string[] {
  const out: string[] = [];
  const need = (v: string | undefined, label: string, max = 200) => {
    if (!v?.trim()) out.push(`Enter ${label}.`);
    else if (v.length > max) out.push(`${label[0]?.toUpperCase()}${label.slice(1)} is too long.`);
  };
  need(f.legalName, 'your legal name');
  if (!f.certify) out.push('Tick the certification to confirm the information is correct.');
  if (!f.signatureName?.trim()) out.push('Type your name to sign.');
  else if (f.legalName && !sameName(f.signatureName, f.legalName)) out.push('Your signature must be your legal name as written on the form.');

  if (f.formType === 'W-9') {
    if (!['individual', 'c_corporation', 's_corporation', 'partnership', 'llc', 'trust'].includes(f.classification)) out.push('Choose your tax classification.');
    need(f.address?.line1, 'your street address');
    need(f.address?.city, 'your city');
    if (!/^[A-Z]{2}$/.test(f.address?.state ?? '')) out.push('Enter your state as two letters, for example CA.');
    if (!/^\d{5}(-?\d{4})?$/.test(f.address?.zip ?? '')) out.push('Enter a 5 or 9 digit ZIP code.');
    if (!['ssn', 'itin', 'ein'].includes(f.tinKind)) out.push('Choose SSN, ITIN or EIN.');
    else {
      if (f.classification !== 'individual' && f.tinKind !== 'ein') out.push('A business enters its EIN.');
      const p = usTinProblem(f.tinKind, f.tin ?? '');
      if (p) out.push(p);
    }
  } else {
    if (!ISO2.test(f.citizenshipCountry ?? '')) out.push('Choose your country of citizenship.');
    need(f.residence?.line1, 'your street address');
    need(f.residence?.city, 'your city');
    if (!ISO2.test(f.residence?.country ?? '')) out.push('Choose the country you live in.');
    else if (f.residence.country === 'US') out.push('US residents fill in a W-9, not a W-8BEN.');
    if (f.citizenshipCountry === 'US') out.push('US citizens fill in a W-9, not a W-8BEN.');
    const dob = /^\d{4}-\d{2}-\d{2}$/.test(f.dateOfBirth ?? '') ? new Date(`${f.dateOfBirth}T00:00:00Z`) : null;
    if (!dob || Number.isNaN(dob.getTime())) out.push('Enter your date of birth.');
    else if (today.getTime() - dob.getTime() < 18 * 365.25 * 86_400_000) out.push('You must be 18 or older.');
    if (!f.foreignTin?.trim() && !f.foreignTinNotRequiredReason?.trim()) out.push('Enter the tax id from your country, or say why you do not have one.');
    if (f.foreignTin && !/^[A-Za-z0-9 ./-]{4,30}$/.test(f.foreignTin.trim())) out.push('That tax id has characters Caspally cannot accept.');
    if (f.usTin) {
      const p = usTinProblem(digits(f.usTin)[0] === '9' ? 'itin' : 'ssn', f.usTin);
      if (p) out.push(p);
    }
    if (f.treaty) {
      if (!ISO2.test(f.treaty.country) || f.treaty.country !== f.residence?.country) out.push('A treaty claim must be for the country you live in.');
      if (!f.treaty.article?.trim()) out.push('Enter the treaty article.');
      if (!(f.treaty.ratePercent >= 0 && f.treaty.ratePercent <= 30)) out.push('The treaty rate must be between 0 and 30 percent.');
      if (!f.treaty.incomeType?.trim()) out.push('Enter the type of income for the treaty claim.');
    }
  }
  return out;
}

// ---- Submitting and reviewing ----

const context = (contractorId: string, formType: string) => `${contractorId}|${formType}`;

export interface TaxFormSummary {
  id: string;
  formType: 'W-9' | 'W-8BEN';
  status: 'submitted' | 'rejected' | 'superseded';
  legalName: string;
  tinKind: string;
  tinLast4: string | null;
  submittedAt: string;
  rejectReason: string | null;
}

/** The contractor submits a form; it replaces any earlier one and puts the tax form on file. */
export async function submitTaxForm(db: Db, ring: TaxKeyring | null, contractorId: string, f: TaxFormInput, now = new Date()): Promise<TaxFormSummary> {
  if (!ring) throw new PayRunError('conflict', 'Tax forms cannot be accepted right now. Try again later.');
  const problems = taxFormProblems(f, now);
  if (problems.length) throw new PayRunError('invalid', problems.join(' '));
  const isW9 = f.formType === 'W-9';
  const tin = isW9 ? digits(f.tin) : f.foreignTin?.trim() ? f.foreignTin.trim() : f.usTin ? digits(f.usTin) : '';
  const tinKind = isW9 ? f.tinKind : f.foreignTin?.trim() ? 'foreign' : f.usTin ? (digits(f.usTin)[0] === '9' ? 'itin' : 'ssn') : 'none';
  const enc = tin ? encryptTin(ring, tin, context(contractorId, f.formType)) : null;
  // Everything except the tax ids goes into data.
  const data = isW9
    ? { businessName: f.businessName?.trim() || null, classification: f.classification, address: f.address }
    : {
        citizenshipCountry: f.citizenshipCountry,
        residence: f.residence,
        dateOfBirth: f.dateOfBirth,
        foreignTinNotRequiredReason: f.foreignTin?.trim() ? null : (f.foreignTinNotRequiredReason?.trim() ?? null),
        hasUsTin: Boolean(f.usTin && f.foreignTin?.trim()),
        treaty: f.treaty ?? null,
      };
  // A W-8BEN with both a foreign and a US tax id keeps the US one encrypted alongside.
  if (!isW9 && f.usTin && f.foreignTin?.trim()) (data as Record<string, unknown>).usTinEncrypted = encryptTin(ring, digits(f.usTin), `${context(contractorId, f.formType)}|us`);

  return db.transaction(async (tx) => {
    const c = (await tx.query<{ id: string }>(`SELECT id FROM contractors WHERE id = $1 FOR UPDATE`, [contractorId])).rows[0];
    if (!c) throw new PayRunError('not_found', 'No such contractor.');
    await tx.query(`UPDATE tax_forms SET status = 'superseded', superseded_at = $2 WHERE contractor_id = $1 AND status = 'submitted'`, [contractorId, now]);
    const row = (await tx.query<{ id: string }>(
      `INSERT INTO tax_forms (contractor_id, form_type, legal_name, data, tin_kind, tin_last4, tin_ciphertext, tin_key_id, signature_name, signed_on, submitted_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id::text`,
      [contractorId, f.formType, f.legalName.trim(), JSON.stringify(data), tinKind, tin ? tin.slice(-4) : null, enc?.ciphertext ?? null, enc?.keyId ?? null, f.signatureName.trim(), now.toISOString().slice(0, 10), now],
    )).rows[0] as { id: string };
    await tx.query(`UPDATE contractors SET tax_form_type = $2, tax_form_received_at = $3 WHERE id = $1`, [contractorId, f.formType, now]);
    await audit(tx, contractorId, 'tax_form_submitted', 'contractor', contractorId, null, { formId: row.id, formType: f.formType, tinKind });
    return { id: row.id, formType: f.formType, status: 'submitted', legalName: f.legalName.trim(), tinKind, tinLast4: tin ? tin.slice(-4) : null, submittedAt: now.toISOString(), rejectReason: null };
  });
}

const summary = (r: { id: string; form_type: 'W-9' | 'W-8BEN'; status: TaxFormSummary['status']; legal_name: string; tin_kind: string; tin_last4: string | null; submitted_at: Date; reject_reason: string | null }): TaxFormSummary => ({
  id: r.id,
  formType: r.form_type,
  status: r.status,
  legalName: r.legal_name,
  tinKind: r.tin_kind,
  tinLast4: r.tin_last4,
  submittedAt: new Date(r.submitted_at).toISOString(),
  rejectReason: r.reject_reason,
});
const SUMMARY_COLS = `id::text, form_type, status, legal_name, tin_kind, tin_last4, submitted_at, reject_reason`;

/** The contractor's own latest form (never the tax id). */
export async function myTaxForm(db: Queryable, contractorId: string): Promise<TaxFormSummary | null> {
  const r = (await db.query<Parameters<typeof summary>[0]>(`SELECT ${SUMMARY_COLS} FROM tax_forms WHERE contractor_id = $1 AND status <> 'superseded' ORDER BY submitted_at DESC LIMIT 1`, [contractorId])).rows[0];
  return r ? summary(r) : null;
}

const financeOnly = (actor: Actor) => {
  if (actor.role !== 'finance') throw new PayRunError('forbidden', 'Only finance can see tax forms.');
};

export async function listTaxForms(db: Queryable, actor: Actor, opts: { status?: 'submitted' | 'rejected' | 'missing' } = {}) {
  financeOnly(actor);
  if (opts.status === 'missing') {
    return {
      forms: [],
      missing: (await db.query<{ id: string; display_name: string; country_code: string }>(
        `SELECT id, display_name, country_code FROM contractors WHERE tax_form_received_at IS NULL AND status <> 'offboarded' ORDER BY id`,
      )).rows.map((c) => ({ contractorId: c.id, name: c.display_name, country: c.country_code })),
    };
  }
  const rows = (await db.query<Parameters<typeof summary>[0] & { contractor_id: string; display_name: string; country_code: string }>(
    `SELECT t.${SUMMARY_COLS.split(', ').join(', t.')}, t.contractor_id, c.display_name, c.country_code
     FROM tax_forms t JOIN contractors c ON c.id = t.contractor_id
     WHERE t.status = $1 ORDER BY t.submitted_at DESC LIMIT 500`,
    [opts.status ?? 'submitted'],
  )).rows;
  return { forms: rows.map((r) => ({ ...summary(r), contractorId: r.contractor_id, name: r.display_name, country: r.country_code })), missing: [] };
}

/** One form for finance, tax id masked. */
export async function getTaxForm(db: Queryable, actor: Actor, formId: string) {
  financeOnly(actor);
  const r = (await db.query<Parameters<typeof summary>[0] & { contractor_id: string; data: Record<string, unknown>; signature_name: string; signed_on: string; rejected_by: string | null }>(
    `SELECT ${SUMMARY_COLS}, contractor_id, data, signature_name, signed_on::text AS signed_on, rejected_by FROM tax_forms WHERE id = $1`,
    [formId],
  )).rows[0];
  if (!r) throw new PayRunError('not_found', 'No such tax form.');
  const { usTinEncrypted: _hidden, ...data } = (typeof r.data === 'string' ? JSON.parse(r.data) : r.data) as Record<string, unknown>;
  return { ...summary(r), contractorId: r.contractor_id, data, signatureName: r.signature_name, signedOn: r.signed_on, rejectedBy: r.rejected_by };
}

/** Shows finance the full tax id. A reason is required and the reveal is audited (without the number). */
export async function revealTin(db: Db, ring: TaxKeyring | null, actor: Actor, formId: string, input: { reason: string }): Promise<{ tin: string | null; usTin: string | null }> {
  financeOnly(actor);
  const reason = input.reason?.trim();
  if (!reason) throw new PayRunError('invalid', 'Say why you need the full tax id.');
  if (!ring) throw new PayRunError('conflict', 'The tax form key is not configured.');
  const r = (await db.query<{ contractor_id: string; form_type: string; tin_ciphertext: string | null; tin_key_id: string | null; data: Record<string, unknown> }>(
    `SELECT contractor_id, form_type, tin_ciphertext, tin_key_id, data FROM tax_forms WHERE id = $1`,
    [formId],
  )).rows[0];
  if (!r) throw new PayRunError('not_found', 'No such tax form.');
  const data = (typeof r.data === 'string' ? JSON.parse(r.data) : r.data) as { usTinEncrypted?: { ciphertext: string; keyId: string } };
  const tin = r.tin_ciphertext && r.tin_key_id ? decryptTin(ring, r.tin_ciphertext, r.tin_key_id, context(r.contractor_id, r.form_type)) : null;
  const usTin = data.usTinEncrypted ? decryptTin(ring, data.usTinEncrypted.ciphertext, data.usTinEncrypted.keyId, `${context(r.contractor_id, r.form_type)}|us`) : null;
  await audit(db, actor.id, 'tax_id_revealed', 'contractor', r.contractor_id, null, { formId, reason });
  return { tin, usTin };
}

/** Finance rejects a form with a reason; the tax form goes off file and the contractor is asked to submit a new one. */
export async function rejectTaxForm(db: Db, actor: Actor, formId: string, input: { reason: string }) {
  financeOnly(actor);
  const reason = input.reason?.trim();
  if (!reason) throw new PayRunError('invalid', 'Say what is wrong, so the contractor can fix it.');
  return db.transaction(async (tx) => {
    const r = (await tx.query<{ contractor_id: string; status: string; form_type: string }>(`SELECT contractor_id, status, form_type FROM tax_forms WHERE id = $1 FOR UPDATE`, [formId])).rows[0];
    if (!r) throw new PayRunError('not_found', 'No such tax form.');
    if (r.status !== 'submitted') throw new PayRunError('conflict', `This form is ${r.status}; only the current form can be rejected.`);
    await tx.query(`UPDATE tax_forms SET status = 'rejected', rejected_by = $2, rejected_at = now(), reject_reason = $3 WHERE id = $1`, [formId, actor.id, reason.slice(0, 1000)]);
    await tx.query(`UPDATE contractors SET tax_form_received_at = NULL WHERE id = $1`, [r.contractor_id]);
    await audit(tx, actor.id, 'tax_form_rejected', 'contractor', r.contractor_id, { formId, status: 'submitted' }, { status: 'rejected', reason });
    await notify(tx, [{
      recipient: { type: 'contractor', id: r.contractor_id },
      kind: 'payment_problem',
      title: `Please fill in your ${r.form_type} again`,
      body: `Finance could not accept your ${r.form_type}: ${reason} Submit a corrected form in Caspally settings so your payments are not held.`,
      link: '#settings',
      dedupeKey: `taxform-rejected:${formId}`,
    }]);
    return { formId, status: 'rejected' as const };
  });
}
