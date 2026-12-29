import type { Db, Queryable } from '@caspally/db';
import { audit } from './calculate.ts';
import { PayRunError, type Actor } from './errors.ts';

export type PayoutMode = 'shadow' | 'live';
export type Rail = 'paypal' | 'stripe';
/** When a rail's payouts are released after approval: a UTC weekday (0 = Sunday) and time. */
export interface ReleaseSlot {
  weekday: number;
  time: string;
}
export type PayoutSchedule = Record<Rail, ReleaseSlot>;

export interface PlatformSettings {
  payoutMode: PayoutMode;
  payoutsPaused: boolean;
  payoutSchedule: PayoutSchedule;
  /** ISO country codes Caspally never pays to. */
  blockedCountries: string[];
}

const DEFAULTS: PlatformSettings = {
  payoutMode: 'shadow',
  payoutsPaused: false,
  payoutSchedule: { paypal: { weekday: 4, time: '16:00' }, stripe: { weekday: 4, time: '16:00' } },
  blockedCountries: [],
};

export async function getSettings(db: Queryable): Promise<PlatformSettings> {
  const rows = (await db.query<{ key: string; value: unknown }>(`SELECT key, value FROM platform_settings`)).rows;
  // jsonb values arrive already parsed (PGlite and pg both decode them).
  const m = new Map(rows.map((r) => [r.key, r.value]));
  return {
    payoutMode: (m.get('payout_mode') as PayoutMode) ?? DEFAULTS.payoutMode,
    payoutsPaused: (m.get('payouts_paused') as boolean) ?? DEFAULTS.payoutsPaused,
    payoutSchedule: (m.get('payout_schedule') as PayoutSchedule) ?? DEFAULTS.payoutSchedule,
    blockedCountries: (m.get('blocked_countries') as string[]) ?? DEFAULTS.blockedCountries,
  };
}

export async function putSetting(db: Queryable, key: string, value: unknown, by: string): Promise<void> {
  await db.query(
    `INSERT INTO platform_settings (key, value, updated_by) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [key, JSON.stringify(value), by],
  );
}

/**
 * The release time for a rail: the first slot (weekday and time, UTC) after the run's review cut-off.
 * With the default Thursday 16:00 UTC slot and a Tuesday cut-off, that is the Thursday after.
 * A run approved after its slot is released at once.
 */
export function releaseAt(cutoff: Date, slot: ReleaseSlot, approvedAt: Date): Date {
  const [h, m] = slot.time.split(':').map(Number) as [number, number];
  const d = new Date(Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth(), cutoff.getUTCDate(), h, m));
  while (d.getUTCDay() !== slot.weekday || d <= cutoff) d.setUTCDate(d.getUTCDate() + 1);
  return d > approvedAt ? d : approvedAt;
}

export function scheduleProblems(s: unknown): string[] {
  const out: string[] = [];
  const obj = s as Partial<Record<Rail, ReleaseSlot>>;
  for (const rail of ['paypal', 'stripe'] as const) {
    const slot = obj?.[rail];
    if (!slot) out.push(`Choose a release time for ${rail === 'paypal' ? 'PayPal' : 'Stripe'}.`);
    else {
      if (!Number.isInteger(slot.weekday) || slot.weekday < 0 || slot.weekday > 6) out.push(`The ${rail} weekday must be 0 (Sunday) to 6 (Saturday).`);
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(slot.time ?? '')) out.push(`The ${rail} time must be HH:MM (UTC).`);
    }
  }
  return out;
}

const financeOnly = (actor: Actor) => {
  if (actor.role !== 'finance') throw new PayRunError('forbidden', 'Only finance can change payout settings.');
};

/** Stops (or restarts) all sending. Nothing already accepted by a provider is affected. */
export async function setPayoutsPaused(db: Db, actor: Actor, input: { paused: boolean; note: string }): Promise<PlatformSettings> {
  financeOnly(actor);
  const note = input.note?.trim();
  if (!note) throw new PayRunError('invalid', 'Add a note saying why.');
  return db.transaction(async (tx) => {
    const before = await getSettings(tx);
    await putSetting(tx, 'payouts_paused', input.paused, actor.id);
    await audit(tx, actor.id, input.paused ? 'payouts_paused' : 'payouts_resumed', 'platform', 'payouts', { paused: before.payoutsPaused }, { paused: input.paused, note });
    return getSettings(tx);
  });
}

export async function setPayoutSchedule(db: Db, actor: Actor, input: { schedule: PayoutSchedule; note?: string }): Promise<PlatformSettings> {
  financeOnly(actor);
  const problems = scheduleProblems(input.schedule);
  if (problems.length) throw new PayRunError('invalid', problems.join(' '));
  const schedule: PayoutSchedule = { paypal: { weekday: input.schedule.paypal.weekday, time: input.schedule.paypal.time }, stripe: { weekday: input.schedule.stripe.weekday, time: input.schedule.stripe.time } };
  return db.transaction(async (tx) => {
    const before = await getSettings(tx);
    await putSetting(tx, 'payout_schedule', schedule, actor.id);
    await audit(tx, actor.id, 'payout_schedule_changed', 'platform', 'payouts', before.payoutSchedule, { schedule, note: input.note?.trim() || null });
    return getSettings(tx);
  });
}

/** Going back to shadow mode is always allowed; going live needs the go-live gate (golive.ts). */
export async function returnToShadow(db: Db, actor: Actor, input: { note: string }): Promise<PlatformSettings> {
  financeOnly(actor);
  const note = input.note?.trim();
  if (!note) throw new PayRunError('invalid', 'Add a note saying why.');
  return db.transaction(async (tx) => {
    const before = await getSettings(tx);
    if (before.payoutMode === 'shadow') throw new PayRunError('conflict', 'Payouts are already in shadow mode.');
    await putSetting(tx, 'payout_mode', 'shadow', actor.id);
    await audit(tx, actor.id, 'payout_mode_changed', 'platform', 'payouts', { mode: 'live' }, { mode: 'shadow', note });
    return getSettings(tx);
  });
}
