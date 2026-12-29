import type { Queryable } from '@caspally/db';

export type RecipientType = 'contractor' | 'staff';
export type EmailSetting = 'immediate' | 'digest' | 'off';

export interface Recipient {
  type: RecipientType;
  id: string;
}

/**
 * Every kind of notification, who receives it and how it is emailed unless the recipient changes it.
 * Payment events are emailed straight away; review outcomes come once a day so a busy contractor is
 * not sent dozens of emails.
 */
export const KINDS = {
  task_reviewed: { for: 'contractor', label: 'A task is reviewed', email: 'digest' },
  payment_approved: { for: 'contractor', label: 'A payment is approved', email: 'immediate' },
  payment_held: { for: 'contractor', label: 'A payment is held for checks', email: 'immediate' },
  payment_sent: { for: 'contractor', label: 'A payment is sent', email: 'immediate' },
  payment_problem: { for: 'contractor', label: 'A payment could not be delivered', email: 'immediate' },
  appeal_decided: { for: 'contractor', label: 'An appeal is decided', email: 'immediate' },
  bonus_requested: { for: 'staff', label: 'A bonus is requested (finance)', email: 'immediate' },
  bonus_decided: { for: 'staff', label: 'Your bonus request is decided', email: 'immediate' },
  bonus_cap_reached: { for: 'staff', label: 'A bonus reaches its budget cap', email: 'immediate' },
  appeal_filed: { for: 'staff', label: 'A contractor appeals a rejection', email: 'digest' },
  payout_issue: { for: 'staff', label: 'A payout fails or cannot be sent (finance)', email: 'immediate' },
} as const satisfies Record<string, { for: RecipientType; label: string; email: EmailSetting }>;

export type Kind = keyof typeof KINDS;

export interface NewNotification {
  recipient: Recipient;
  kind: Kind;
  title: string;
  body: string;
  link?: string;
  /** The same key never notifies twice, so callers can retry safely. */
  dedupeKey?: string;
}

/**
 * Stores notifications, choosing each one's email handling from the recipient's settings. Batched,
 * so approving a run with thousands of contractors is one statement per 5,000 notifications.
 * Returns how many were new.
 */
export async function notify(db: Queryable, items: NewNotification[]): Promise<number> {
  let created = 0;
  for (let i = 0; i < items.length; i += 5000) {
    const rows = items.slice(i, i + 5000).map((n) => ({
      recipient_type: n.recipient.type,
      recipient_id: n.recipient.id,
      kind: n.kind,
      title: n.title.slice(0, 300),
      body: n.body.slice(0, 4000),
      link: n.link ?? null,
      dedupe_key: n.dedupeKey ?? null,
      default_email: KINDS[n.kind].email,
    }));
    const { rows: inserted } = await db.query<{ id: string }>(
      `INSERT INTO notifications (recipient_type, recipient_id, kind, title, body, link, dedupe_key, email_status)
       SELECT x.recipient_type, x.recipient_id, x.kind, x.title, x.body, x.link, x.dedupe_key,
              CASE COALESCE(p.email, x.default_email) WHEN 'immediate' THEN 'pending' WHEN 'digest' THEN 'digest' ELSE 'skipped' END
       FROM jsonb_to_recordset($1::jsonb) AS x(recipient_type text, recipient_id text, kind text, title text, body text, link text, dedupe_key text, default_email text)
       LEFT JOIN notification_preferences p ON p.recipient_type = x.recipient_type AND p.recipient_id = x.recipient_id AND p.kind = x.kind
       ON CONFLICT (dedupe_key) DO NOTHING
       RETURNING id`,
      [JSON.stringify(rows)],
    );
    created += inserted.length;
  }
  return created;
}

export interface InboxItem {
  id: string;
  kind: string;
  title: string;
  body: string;
  link: string | null;
  createdAt: string;
  read: boolean;
}

export async function inbox(db: Queryable, who: Recipient, opts: { limit?: number; before?: string } = {}): Promise<{ unread: number; items: InboxItem[] }> {
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);
  const items = (
    await db.query<{ id: string; kind: string; title: string; body: string; link: string | null; created_at: Date; read_at: Date | null }>(
      `SELECT id::text, kind, title, body, link, created_at, read_at FROM notifications
       WHERE recipient_type = $1 AND recipient_id = $2 AND ($3::bigint IS NULL OR id < $3::bigint)
       ORDER BY id DESC LIMIT $4`,
      [who.type, who.id, opts.before ?? null, limit],
    )
  ).rows.map((r) => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, link: r.link, createdAt: new Date(r.created_at).toISOString(), read: r.read_at !== null }));
  const unread = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM notifications WHERE recipient_type = $1 AND recipient_id = $2 AND read_at IS NULL`, [who.type, who.id])).rows[0]?.n ?? 0;
  return { unread, items };
}

/** Marks the given notifications read, or all of them. Only the recipient's own notifications change. */
export async function markRead(db: Queryable, who: Recipient, ids: string[] | 'all'): Promise<number> {
  const { rows } = await db.query<{ id: string }>(
    `UPDATE notifications SET read_at = now()
     WHERE recipient_type = $1 AND recipient_id = $2 AND read_at IS NULL AND ($3::bigint[] IS NULL OR id = ANY($3::bigint[]))
     RETURNING id`,
    [who.type, who.id, ids === 'all' ? null : ids.filter((i) => /^\d+$/.test(i))],
  );
  return rows.length;
}

export interface Preference {
  kind: Kind;
  label: string;
  email: EmailSetting;
  isDefault: boolean;
}

export async function preferences(db: Queryable, who: Recipient): Promise<Preference[]> {
  const saved = new Map(
    (await db.query<{ kind: string; email: EmailSetting }>(`SELECT kind, email FROM notification_preferences WHERE recipient_type = $1 AND recipient_id = $2`, [who.type, who.id])).rows.map((r) => [r.kind, r.email]),
  );
  return (Object.keys(KINDS) as Kind[])
    .filter((k) => KINDS[k].for === who.type)
    .map((k) => ({ kind: k, label: KINDS[k].label, email: saved.get(k) ?? KINDS[k].email, isDefault: !saved.has(k) }));
}

export class PreferenceError extends Error {}

export async function setPreferences(db: Queryable, who: Recipient, changes: Array<{ kind: string; email: string }>): Promise<Preference[]> {
  for (const c of changes) {
    const def = (KINDS as Record<string, { for: RecipientType }>)[c.kind];
    if (!def || def.for !== who.type) throw new PreferenceError(`"${c.kind}" is not a notification you receive.`);
    if (!['immediate', 'digest', 'off'].includes(c.email)) throw new PreferenceError(`Email must be immediate, digest or off.`);
  }
  for (const c of changes) {
    await db.query(
      `INSERT INTO notification_preferences (recipient_type, recipient_id, kind, email) VALUES ($1, $2, $3, $4)
       ON CONFLICT (recipient_type, recipient_id, kind) DO UPDATE SET email = EXCLUDED.email, updated_at = now()`,
      [who.type, who.id, c.kind, c.email],
    );
  }
  return preferences(db, who);
}

// ---- Email delivery ----

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
}

/** Sends one email. The production provider plugs in here; see the README for the open choice. */
export interface Mailer {
  send(message: EmailMessage): Promise<void>;
}

/** Development: appends each email as a line of JSON to a file instead of sending it. */
export async function devOutboxMailer(file: string): Promise<Mailer> {
  const { appendFile } = await import('node:fs/promises');
  return { send: async (m) => appendFile(file, `${JSON.stringify({ at: new Date().toISOString(), ...m })}\n`) };
}

export interface DeliveryOutcome {
  sent: number;
  failed: number;
  noAddress: number;
}

async function addresses(db: Queryable, type: RecipientType, ids: string[]): Promise<Map<string, string>> {
  const table = type === 'contractor' ? 'contractors' : 'staff_users';
  const { rows } = await db.query<{ id: string; email: string | null }>(`SELECT id, email FROM ${table} WHERE id = ANY($1)`, [ids]);
  return new Map(rows.filter((r) => r.email).map((r) => [r.id, r.email as string]));
}

const FOOTER = '\n\n—\nSent by Caspally. Change which emails you get in your notification settings.';

/** A failed email is tried this many times in all before it stays failed. */
export const MAX_EMAIL_ATTEMPTS = 5;
/** Minutes to wait before retry n (1-based): 1, 5, 30, then 120. */
const RETRY_MINUTES = [1, 5, 30, 120];

/**
 * Emails every notification waiting to be sent now, and retries failed ones whose back-off has passed.
 * Safe to run often; a sent email is never sent again.
 */
export async function deliverPending(db: Queryable, mailer: Mailer, opts: { limit?: number; now?: Date } = {}): Promise<DeliveryOutcome> {
  const now = opts.now ?? new Date();
  const out: DeliveryOutcome = { sent: 0, failed: 0, noAddress: 0 };
  const rows = (
    await db.query<{ id: string; recipient_type: RecipientType; recipient_id: string; title: string; body: string }>(
      `SELECT id::text, recipient_type, recipient_id, title, body FROM notifications
       WHERE email_status = 'pending' OR (email_status = 'failed' AND email_attempts < $2 AND email_retry_at <= $3)
       ORDER BY id LIMIT $1`,
      [opts.limit ?? 500, MAX_EMAIL_ATTEMPTS, now.toISOString()],
    )
  ).rows;
  for (const type of ['contractor', 'staff'] as const) {
    const mine = rows.filter((r) => r.recipient_type === type);
    if (!mine.length) continue;
    const to = await addresses(db, type, [...new Set(mine.map((r) => r.recipient_id))]);
    for (const n of mine) {
      const email = to.get(n.recipient_id);
      if (!email) {
        await db.query(`UPDATE notifications SET email_status = 'skipped', email_error = 'no email address' WHERE id = $1`, [n.id]);
        out.noAddress += 1;
        continue;
      }
      try {
        await mailer.send({ to: email, subject: n.title, text: n.body + FOOTER });
        await db.query(`UPDATE notifications SET email_status = 'sent', emailed_at = now(), email_error = NULL, email_attempts = email_attempts + 1, email_retry_at = NULL WHERE id = $1`, [n.id]);
        out.sent += 1;
      } catch (e) {
        await markFailed(db, [n.id], e, now);
        out.failed += 1;
      }
    }
  }
  return out;
}

/**
 * Sends one digest email per recipient covering everything marked for the digest. Run once a day.
 * A digest lists at most 50 items, then a count, so it stays readable.
 */
export async function deliverDigests(db: Queryable, mailer: Mailer): Promise<DeliveryOutcome> {
  const out: DeliveryOutcome = { sent: 0, failed: 0, noAddress: 0 };
  const rows = (
    await db.query<{ id: string; recipient_type: RecipientType; recipient_id: string; title: string }>(
      `SELECT id::text, recipient_type, recipient_id, title FROM notifications WHERE email_status = 'digest' ORDER BY recipient_type, recipient_id, id`,
    )
  ).rows;
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = `${r.recipient_type}\u0000${r.recipient_id}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  for (const type of ['contractor', 'staff'] as const) {
    const ids = [...new Set(rows.filter((r) => r.recipient_type === type).map((r) => r.recipient_id))];
    if (!ids.length) continue;
    const to = await addresses(db, type, ids);
    for (const id of ids) {
      const items = groups.get(`${type}\u0000${id}`) ?? [];
      const noteIds = items.map((i) => i.id);
      const email = to.get(id);
      if (!email) {
        await db.query(`UPDATE notifications SET email_status = 'skipped', email_error = 'no email address' WHERE id = ANY($1::bigint[])`, [noteIds]);
        out.noAddress += 1;
        continue;
      }
      const shown = items.slice(0, 50).map((i) => `• ${i.title}`);
      if (items.length > 50) shown.push(`…and ${items.length - 50} more. Open Caspally to see them all.`);
      try {
        await mailer.send({ to: email, subject: `Caspally: ${items.length} update${items.length === 1 ? '' : 's'} since yesterday`, text: shown.join('\n') + FOOTER });
        await db.query(`UPDATE notifications SET email_status = 'sent', emailed_at = now(), email_attempts = email_attempts + 1, email_retry_at = NULL WHERE id = ANY($1::bigint[])`, [noteIds]);
        out.sent += 1;
      } catch (e) {
        // A failed digest is retried item by item like any other failed email.
        await markFailed(db, noteIds, e, new Date());
        out.failed += 1;
      }
    }
  }
  return out;
}

async function markFailed(db: Queryable, ids: string[], e: unknown, now: Date): Promise<void> {
  const rows = (await db.query<{ id: string; email_attempts: number }>(`SELECT id::text, email_attempts FROM notifications WHERE id = ANY($1::bigint[])`, [ids])).rows;
  for (const r of rows) {
    const attempts = r.email_attempts + 1;
    const wait = RETRY_MINUTES[Math.min(attempts, RETRY_MINUTES.length) - 1] as number;
    const retryAt = attempts < MAX_EMAIL_ATTEMPTS ? new Date(now.getTime() + wait * 60_000).toISOString() : null;
    await db.query(`UPDATE notifications SET email_status = 'failed', email_error = $2, email_attempts = $3, email_retry_at = $4 WHERE id = $1`, [r.id, String((e as Error).message ?? e).slice(0, 500), attempts, retryAt]);
  }
}

// ---- Review decisions → contractor notifications ----

const REVIEW_CURSOR = 'notify:review_decisions';

/**
 * Notifies contractors of review decisions made since the last call, whatever made them (a reviewer,
 * auto-QA or an appeal). Imported spreadsheet history never notifies. The first call on a database
 * starts from the latest decision, so turning this on never emails years of history.
 */
export async function notifyReviewDecisions(db: Queryable, opts: { batch?: number } = {}): Promise<number> {
  const cur = (await db.query<{ position: string }>(`SELECT position FROM job_cursors WHERE name = $1`, [REVIEW_CURSOR])).rows[0];
  if (!cur) {
    await db.query(`INSERT INTO job_cursors (name, position) SELECT $1, COALESCE(max(id), 0) FROM review_decisions ON CONFLICT DO NOTHING`, [REVIEW_CURSOR]);
    return 0;
  }
  const rows = (
    await db.query<{ id: string; task_id: string; decision: string; note: string | null; label: string | null; contractor_id: string; project_name: string; source: string }>(
      `SELECT d.id::text, d.task_id, d.decision, d.note, rc.label, t.contractor_id, p.name AS project_name, d.source
       FROM review_decisions d JOIN tasks t ON t.id = d.task_id JOIN projects p ON p.id = t.project_id
       LEFT JOIN reason_codes rc ON rc.code = d.reason_code
       WHERE d.id > $1 ORDER BY d.id LIMIT $2`,
      [cur.position, opts.batch ?? 5000],
    )
  ).rows;
  if (!rows.length) return 0;
  const items: NewNotification[] = rows
    .filter((r) => r.source !== 'spreadsheet_import')
    .map((r) => {
      const rejected = r.decision === 'rejected';
      const title = rejected ? `Task ${r.task_id} was rejected: ${r.label ?? 'see reason'}` : `Task ${r.task_id} was approved`;
      const body = rejected
        ? `Your ${r.project_name} task ${r.task_id} was rejected. Reason: ${r.label ?? 'not given'}.${r.note ? `\nReviewer’s note: ${r.note}` : ''}\nIf you think this is wrong, you can appeal from the Tasks page within 14 days.`
        : `Your ${r.project_name} task ${r.task_id} was approved${r.decision === 'auto_approved' ? ' automatically' : ''}. It will be paid in the next weekly run after the Tuesday cut-off.`;
      return { recipient: { type: 'contractor', id: r.contractor_id }, kind: 'task_reviewed', title, body, link: '#tasks', dedupeKey: `review:${r.id}` };
    });
  await notify(db, items);
  await db.query(`UPDATE job_cursors SET position = $2, updated_at = now() WHERE name = $1`, [REVIEW_CURSOR, rows[rows.length - 1]?.id]);
  return items.length;
}

/** Staff who should hear about a project: its leads (by project access) and, optionally, finance. */
export async function staffFor(db: Queryable, opts: { projectId?: string; roles: Array<'lead' | 'finance' | 'reviewer' | 'admin'> }): Promise<Recipient[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT u.id FROM staff_users u
     WHERE u.active AND u.role = ANY($1)
       AND (u.role IN ('finance', 'admin') OR $2::text IS NULL OR EXISTS (SELECT 1 FROM staff_project_access a WHERE a.user_id = u.id AND a.project_id = $2))
     ORDER BY u.id`,
    [opts.roles, opts.projectId ?? null],
  );
  return rows.map((r) => ({ type: 'staff', id: r.id }));
}

export { sesMailer, sesMailerFromEnv, signRequest, signingKey, type SesOptions } from './ses.ts';
