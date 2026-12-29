/**
 * Pay weeks: the work week runs Monday 00:00 to Sunday 23:59 UTC.
 * Reviews decided by Tuesday 23:59:59.999 UTC go into that week's run; leads and finance sign off
 * on Wednesday; payouts go out Thursday.
 */
const DAY = 24 * 3600 * 1000;

/** Monday 00:00 UTC of the week containing d. */
export function mondayOf(d: Date): Date {
  const offset = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - offset));
}

/** The most recent work week that has ended at `now`. */
export function latestClosedPeriodStart(now: Date): Date {
  return new Date(mondayOf(now).getTime() - 7 * DAY);
}

/** Tuesday 23:59:59.999 UTC after the work week ends. */
export function cutoffFor(periodStart: Date): Date {
  return new Date(periodStart.getTime() + 9 * DAY - 1);
}

/** ISO 8601 week id of the work week, for example "2026-W50". */
export function runIdFor(periodStart: Date): string {
  const thursday = new Date(periodStart.getTime() + 3 * DAY);
  const year = thursday.getUTCFullYear();
  const week1 = mondayOf(new Date(Date.UTC(year, 0, 4)));
  const week = 1 + Math.round((mondayOf(thursday).getTime() - week1.getTime()) / (7 * DAY));
  return `${year}-W${String(week).padStart(2, '0')}`;
}

export function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * DAY);
}
