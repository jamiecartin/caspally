export const usd = (cents: number) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

export function hm(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '–';
  const m = Math.round(seconds / 60);
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

export function day(date: string | null): string {
  if (!date) return '–';
  return new Date(`${date.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

export function time(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' }) + ' UTC';
}

/**
 * Claimed vs tracked time. Within 10 minutes or 5% is treated as matching, so rounding on a timesheet
 * does not create work for anyone.
 */
export function claimCheck(claimed: number | null, tracked: number): { kind: 'none' | 'ok' | 'over' | 'under'; diff: number } {
  if (claimed === null) return { kind: 'none', diff: 0 };
  const diff = claimed - tracked;
  const tolerance = Math.max(600, tracked * 0.05);
  if (Math.abs(diff) <= tolerance) return { kind: 'ok', diff };
  return { kind: diff > 0 ? 'over' : 'under', diff };
}

export function isWebLink(value: string | null): value is string {
  if (!value) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/** A moment in UTC and in Pacific time, since finance signs off working in PST. */
export function utcAndPacific(iso: string): string {
  const d = new Date(iso);
  const utc = d.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' });
  const pt = d.toLocaleString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles', timeZoneName: 'short' });
  return `${utc} UTC (${pt})`;
}

export function when(iso: string): string {
  return new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** "Dec 7 – Dec 13" for a run's work week. */
export function weekRange(startIso: string, endIso: string): string {
  const f = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${f(new Date(startIso))} – ${f(new Date(Date.parse(endIso) - 1))}`;
}

export const FLAG_LABELS: Record<string, string> = {
  high_hours: 'Over 50 hours',
  pay_spike: 'Pay spike',
  low_activity: 'Low activity',
  no_payout_account: 'No payout account',
  tax_form_missing: 'Tax form missing',
  pricing_error: 'Pricing error',
  unknown_contractor: 'Unknown contractor',
  hours_mismatch: 'Hours don’t match',
  manual_hold: 'Manual hold',
};

export const STATUS_LABELS: Record<string, string> = {
  open: 'Open',
  calculated: 'Waiting for sign-off',
  approved: 'Approved',
  paying: 'Paying',
  paid: 'Paid',
  closed: 'Closed',
};
