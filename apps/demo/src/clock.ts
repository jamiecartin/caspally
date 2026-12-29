/**
 * Pay runs are signed off on Wednesdays, so the demo's clock is always set to the latest Wednesday
 * at 15:00 UTC. Import this first: everything, the database included, reads the time from here.
 */
const DAY = 86_400_000;
const RealDate = Date;

/** How far back from `now` the latest Wednesday 15:00 UTC is, in milliseconds. */
export function sinceWednesday(now: number): number {
  const wednesday = 6 * DAY + 15 * 3_600_000; // Wednesday, 7 January 1970, 15:00 UTC
  return (((now - wednesday) % (7 * DAY)) + 7 * DAY) % (7 * DAY);
}

let offset = sinceWednesday(RealDate.now());
const now = () => RealDate.now() - offset;
globalThis.Date = new Proxy(RealDate, {
  construct: (target, args, self) => Reflect.construct(target, args.length ? args : [now()], self) as Date,
  get: (target, key) => (key === 'now' ? now : (Reflect.get(target, key) as unknown)),
});

export const HOUR = 3_600_000;
/** Moves the demo's clock forward. */
export function skip(ms: number): void {
  offset -= ms;
}
