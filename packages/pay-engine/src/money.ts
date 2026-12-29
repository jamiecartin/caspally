/**
 * Money is always whole US cents (integers). Time is always whole seconds.
 * Rounding happens once, when a pay line is created, using round-half-up.
 */
export type Cents = number;

const USD_PATTERN = /^(\d{1,9})(?:\.(\d{1,2}))?$/;

/** Parses a finance-entered amount such as "22", "22.5" or "22.50" into cents, exactly. */
export function parseUsd(value: string): Cents {
  const match = USD_PATTERN.exec(value.trim());
  if (!match) throw new Error(`"${value}" is not a valid USD amount (expected digits with up to 2 decimals)`);
  const dollars = Number(match[1]);
  const fraction = (match[2] ?? '').padEnd(2, '0');
  return dollars * 100 + Number(fraction);
}

export function formatUsd(cents: Cents): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  return `${sign}$${dollars}.${String(abs % 100).padStart(2, '0')}`;
}

/** cents × numerator ÷ denominator, rounded half-up to a whole cent. */
export function prorate(cents: Cents, numerator: number, denominator: number): Cents {
  if (denominator <= 0) throw new Error('denominator must be positive');
  return roundHalfUp((cents * numerator) / denominator);
}

/** Applies basis points (10000 = 100%) to an amount, rounded half-up. */
export function applyBps(cents: Cents, bps: number): Cents {
  return roundHalfUp((cents * bps) / 10000);
}

function roundHalfUp(value: number): number {
  // Guard against binary float error such as 1.005 * 100 = 100.49999999999999.
  const nudged = value + (value >= 0 ? 1e-9 : -1e-9);
  return value >= 0 ? Math.floor(nudged + 0.5) : -Math.floor(-nudged + 0.5);
}

export function isWholeCents(value: unknown): value is Cents {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
