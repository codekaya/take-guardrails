import { createHash } from 'node:crypto';
import { BPS_DENOMINATOR, type Bps, type Cents } from './types.js';

/** Thrown when an integer computation would leave the safe-integer range. */
export class AmountOverflowError extends RangeError {
  constructor(what: string) {
    super(`amount overflow: ${what} is outside the safe integer range`);
    this.name = 'AmountOverflowError';
  }
}

export function isNonNegativeInt(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

export function isPositiveInt(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
}

function toSafeNumber(v: bigint, what: string): number {
  if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new AmountOverflowError(what);
  }
  return Number(v);
}

/** qty * priceCents, exact. */
export function notional(qty: number, priceCents: Cents): Cents {
  return toSafeNumber(BigInt(qty) * BigInt(priceCents), `${qty} x ${priceCents}c`);
}

/** floor(amount * bps / 10_000), exact (intermediate product may exceed 2^53). */
export function applyBpsFloor(amountCents: Cents, bps: Bps): Cents {
  return toSafeNumber((BigInt(amountCents) * BigInt(bps)) / BigInt(BPS_DENOMINATOR), 'bps product');
}

/** ceil(amount * bps / 10_000), exact. Used for reserves so we never under-reserve. */
export function applyBpsCeil(amountCents: Cents, bps: Bps): Cents {
  const num = BigInt(amountCents) * BigInt(bps);
  const den = BigInt(BPS_DENOMINATOR);
  return toSafeNumber((num + den - 1n) / den, 'bps product');
}

/** floor(a / b) for non-negative integers. */
export function floorDiv(a: number, b: number): number {
  if (b <= 0) throw new RangeError('division by non-positive number');
  return Math.floor(a / b);
}

export function sum(values: number[]): number {
  let total = 0n;
  for (const v of values) total += BigInt(v);
  return toSafeNumber(total, 'sum');
}

export function formatCents(c: Cents): string {
  const sign = c < 0 ? '-' : '';
  const abs = Math.abs(c);
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  const cents = String(abs % 100).padStart(2, '0');
  return `${sign}$${dollars}.${cents}`;
}

export function formatBps(b: Bps): string {
  return `${(b / 100).toFixed(2)}%`;
}

/** Canonical JSON (sorted keys) so equal objects hash equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function fingerprint(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, 16);
}
