/**
 * Deterministic, fail-closed policy engine.
 *
 * Every check runs every time and all violations are returned together, so an
 * agent gets one complete, machine-readable answer instead of fixing problems
 * one round trip at a time. Any violation means: no order is sent.
 */
import { AmountOverflowError, isNonNegativeInt, isPositiveInt, sum } from './money.js';
import {
  BPS_DENOMINATOR,
  type PolicyRules,
  type Quote,
  type RebalancePlan,
  type TakeSpec,
  type ValidationResult,
  type Violation,
} from './types.js';

const SYMBOL_RE = /^[A-Z][A-Z0-9.]{0,9}$/;
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,48}$/;

export function isValidRunId(runId: unknown): runId is string {
  return typeof runId === 'string' && RUN_ID_RE.test(runId);
}

export function runIdViolation(runId: unknown): Violation | null {
  return isValidRunId(runId)
    ? null
    : { code: 'INVALID_RUN_ID', message: 'runId must match /^[A-Za-z0-9_-]{1,48}$/' };
}

const POLICY_INT_FIELDS = [
  'maxSinglePositionBps',
  'minCashReserveBps',
  'maxOrderNotionalCents',
  'maxRunTurnoverCents',
  'maxQuoteAgeMs',
] as const;

/**
 * Combine a house policy with the take's own policy. The take can only make
 * limits stricter: caps take the minimum, the reserve floor takes the maximum,
 * denylists are unioned and allowlists intersected.
 */
export function mergePolicy(
  house: PolicyRules | undefined,
  requested: Partial<PolicyRules> | undefined,
): PolicyRules | null {
  if (!house) {
    if (!requested) return null;
    for (const f of POLICY_INT_FIELDS) if (requested[f] === undefined) return null;
    return { ...(requested as PolicyRules) };
  }
  if (!requested) return { ...house };
  const pickMin = (a: number, b: number | undefined) => (b === undefined ? a : Math.min(a, b));
  const merged: PolicyRules = {
    maxSinglePositionBps: pickMin(house.maxSinglePositionBps, requested.maxSinglePositionBps),
    minCashReserveBps: Math.max(house.minCashReserveBps, requested.minCashReserveBps ?? 0),
    maxOrderNotionalCents: pickMin(house.maxOrderNotionalCents, requested.maxOrderNotionalCents),
    maxRunTurnoverCents: pickMin(house.maxRunTurnoverCents, requested.maxRunTurnoverCents),
    maxQuoteAgeMs: pickMin(house.maxQuoteAgeMs, requested.maxQuoteAgeMs),
  };
  const deny = new Set([...(house.denylist ?? []), ...(requested.denylist ?? [])]);
  if (deny.size > 0) merged.denylist = [...deny].sort();
  if (house.allowlist && requested.allowlist) {
    const req = new Set(requested.allowlist);
    merged.allowlist = house.allowlist.filter((s) => req.has(s));
  } else if (house.allowlist ?? requested.allowlist) {
    merged.allowlist = [...(house.allowlist ?? requested.allowlist ?? [])];
  }
  return merged;
}

function validatePolicyShape(policy: PolicyRules): Violation[] {
  const out: Violation[] = [];
  for (const f of POLICY_INT_FIELDS) {
    if (!isNonNegativeInt(policy[f])) {
      out.push({ code: 'NON_INTEGER_AMOUNT', message: `policy.${f} must be a non-negative integer` });
    }
  }
  return out;
}

/** Checks that only depend on the take itself and the policy. */
export function validateTake(take: TakeSpec, policy: PolicyRules | null): ValidationResult {
  const v: Violation[] = [];
  if (!policy) {
    v.push({ code: 'POLICY_MISSING', message: 'no complete policy: provide a house policy or a full take.policy' });
    return { ok: false, violations: v };
  }
  v.push(...validatePolicyShape(policy));

  if (take.targets.length === 0) {
    v.push({ code: 'EMPTY_TAKE', message: 'take has no targets' });
  }

  const seen = new Set<string>();
  const deny = new Set(policy.denylist ?? []);
  const allow = policy.allowlist ? new Set(policy.allowlist) : null;
  let weightsAreInts = isNonNegativeInt(take.cashReserveBps);
  if (!weightsAreInts) {
    v.push({ code: 'NON_INTEGER_AMOUNT', message: 'cashReserveBps must be a non-negative integer' });
  }

  for (const t of take.targets) {
    const { symbol, targetWeightBps: w } = t;
    if (!SYMBOL_RE.test(symbol)) {
      v.push({ code: 'INVALID_SYMBOL', message: `"${symbol}" is not an upper-case ticker`, symbol });
    }
    if (seen.has(symbol)) {
      v.push({ code: 'DUPLICATE_SYMBOL', message: `${symbol} appears more than once`, symbol });
    }
    seen.add(symbol);

    if (!Number.isSafeInteger(w)) {
      weightsAreInts = false;
      v.push({ code: 'NON_INTEGER_AMOUNT', message: `${symbol} weight must be integer bps, got ${w}`, symbol });
    } else if (w <= 0) {
      v.push({ code: 'NEGATIVE_OR_ZERO_TARGET', message: `${symbol} target weight must be > 0 bps, got ${w}`, symbol });
    } else if (w > policy.maxSinglePositionBps) {
      v.push({
        code: 'SINGLE_POSITION_CAP_EXCEEDED',
        message: `${symbol} target ${w} bps exceeds single-position cap ${policy.maxSinglePositionBps} bps`,
        symbol,
      });
    }
    if (deny.has(symbol)) {
      v.push({ code: 'SYMBOL_DENIED', message: `${symbol} is on the denylist`, symbol });
    }
    if (allow && !allow.has(symbol)) {
      v.push({ code: 'SYMBOL_NOT_ALLOWED', message: `${symbol} is not on the allowlist`, symbol });
    }
  }

  if (weightsAreInts) {
    const total = sum([...take.targets.map((t) => t.targetWeightBps), take.cashReserveBps]);
    if (total !== BPS_DENOMINATOR) {
      v.push({
        code: 'WEIGHT_SUM_MISMATCH',
        message: `targets + cash reserve must equal ${BPS_DENOMINATOR} bps, got ${total}`,
      });
    }
  }
  if (isNonNegativeInt(take.cashReserveBps) && take.cashReserveBps < policy.minCashReserveBps) {
    v.push({
      code: 'CASH_RESERVE_BELOW_MIN',
      message: `cash reserve ${take.cashReserveBps} bps is below policy minimum ${policy.minCashReserveBps} bps`,
    });
  }
  return { ok: v.length === 0, violations: v };
}

/** Freshness and sanity of a single quote. */
export function quoteViolation(quote: Quote | undefined, symbol: string, policy: PolicyRules, nowMs: number): Violation | null {
  if (!quote) return { code: 'MISSING_QUOTE', message: `no quote for ${symbol}`, symbol };
  if (!isPositiveInt(quote.priceCents)) {
    return { code: 'INVALID_QUOTE', message: `${symbol} price must be a positive integer number of cents`, symbol };
  }
  if (!Number.isSafeInteger(quote.asOfMs)) {
    return { code: 'INVALID_QUOTE', message: `${symbol} quote timestamp must be an integer`, symbol };
  }
  const age = nowMs - quote.asOfMs;
  if (age < 0) {
    return { code: 'INVALID_QUOTE', message: `${symbol} quote timestamp is in the future (${-age} ms ahead)`, symbol };
  }
  if (age > policy.maxQuoteAgeMs) {
    return {
      code: 'STALE_QUOTE',
      message: `${symbol} quote is ${age} ms old, policy allows ${policy.maxQuoteAgeMs} ms`,
      symbol,
    };
  }
  return null;
}

/** Checks on the concrete orders a plan would send. */
export function validatePlan(plan: RebalancePlan, policy: PolicyRules, nowMs: number): ValidationResult {
  const v: Violation[] = [];
  const quotes = new Map(plan.quotes.map((q) => [q.symbol, q]));
  const deny = new Set(policy.denylist ?? []);
  const allow = policy.allowlist ? new Set(policy.allowlist) : null;

  const checkedSymbols = new Set<string>();
  for (const leg of plan.legs) {
    if (!checkedSymbols.has(leg.symbol)) {
      checkedSymbols.add(leg.symbol);
      const qv = quoteViolation(quotes.get(leg.symbol), leg.symbol, policy, nowMs);
      if (qv) v.push(qv);
    }
    if (!isPositiveInt(leg.qty)) {
      v.push({ code: 'NON_INTEGER_AMOUNT', message: `leg ${leg.legIndex} qty must be a positive integer`, legIndex: leg.legIndex, symbol: leg.symbol });
    }
    if (leg.estNotionalCents > policy.maxOrderNotionalCents) {
      v.push({
        code: 'ORDER_NOTIONAL_CAP_EXCEEDED',
        message: `leg ${leg.legIndex} ${leg.side} ${leg.qty} ${leg.symbol} is ${leg.estNotionalCents}c, cap is ${policy.maxOrderNotionalCents}c`,
        legIndex: leg.legIndex,
        symbol: leg.symbol,
      });
    }
    // Exits are always allowed; only buying into a restricted name is blocked.
    if (leg.side === 'BUY' && deny.has(leg.symbol)) {
      v.push({ code: 'SYMBOL_DENIED', message: `leg ${leg.legIndex} buys denied ${leg.symbol}`, legIndex: leg.legIndex, symbol: leg.symbol });
    }
    if (leg.side === 'BUY' && allow && !allow.has(leg.symbol)) {
      v.push({ code: 'SYMBOL_NOT_ALLOWED', message: `leg ${leg.legIndex} buys non-allowlisted ${leg.symbol}`, legIndex: leg.legIndex, symbol: leg.symbol });
    }
  }
  if (plan.turnoverCents > policy.maxRunTurnoverCents) {
    v.push({
      code: 'TURNOVER_CAP_EXCEEDED',
      message: `run turnover ${plan.turnoverCents}c exceeds cap ${policy.maxRunTurnoverCents}c`,
    });
  }
  if (plan.projectedCashCents < plan.reserveCents) {
    v.push({
      code: 'CASH_FLOOR_BREACH',
      message: `projected cash ${plan.projectedCashCents}c is below reserve ${plan.reserveCents}c`,
    });
  }
  return { ok: v.length === 0, violations: v };
}

/**
 * The single gate every run passes before anything reaches a broker.
 * Fail-closed: any violation, or any unexpected error while checking, blocks.
 */
export function validateTakeAndPlan(
  take: TakeSpec,
  policy: PolicyRules | null,
  plan: RebalancePlan | null,
  nowMs: number,
  extra: Violation[] = [],
): ValidationResult {
  const violations: Violation[] = [...extra];
  try {
    violations.push(...validateTake(take, policy).violations);
    if (plan && policy) violations.push(...validatePlan(plan, policy, nowMs).violations);
  } catch (err) {
    violations.push({
      code: err instanceof AmountOverflowError ? 'AMOUNT_OVERFLOW' : 'INVALID_INPUT',
      message: `validation aborted: ${(err as Error).message}`,
    });
  }
  return { ok: violations.length === 0, violations };
}

/**
 * Parse untrusted JSON (e.g. from an MCP client) into a TakeSpec.
 * Structural problems are returned as INVALID_INPUT violations; value
 * problems (weights, caps, symbols) are left to `validateTake`.
 */
export function parseTakeSpec(input: unknown): { ok: true; take: TakeSpec } | { ok: false; violations: Violation[] } {
  const bad = (message: string) => ({ ok: false as const, violations: [{ code: 'INVALID_INPUT' as const, message }] });
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return bad('take must be an object');
  const o = input as Record<string, unknown>;
  if (typeof o.id !== 'string' || o.id.length === 0) return bad('take.id must be a non-empty string');
  if (typeof o.thesis !== 'string') return bad('take.thesis must be a string');
  if (!Array.isArray(o.targets)) return bad('take.targets must be an array');
  if (typeof o.cashReserveBps !== 'number') return bad('take.cashReserveBps must be a number');
  const targets: TakeSpec['targets'] = [];
  for (const [i, t] of o.targets.entries()) {
    if (typeof t !== 'object' || t === null) return bad(`take.targets[${i}] must be an object`);
    const tt = t as Record<string, unknown>;
    if (typeof tt.symbol !== 'string') return bad(`take.targets[${i}].symbol must be a string`);
    if (typeof tt.targetWeightBps !== 'number') return bad(`take.targets[${i}].targetWeightBps must be a number`);
    targets.push({ symbol: tt.symbol, targetWeightBps: tt.targetWeightBps });
  }
  const take: TakeSpec = { id: o.id, thesis: o.thesis, targets, cashReserveBps: o.cashReserveBps };
  if (o.policy !== undefined) {
    if (typeof o.policy !== 'object' || o.policy === null) return bad('take.policy must be an object');
    const p = o.policy as Record<string, unknown>;
    const policy: Partial<PolicyRules> = {};
    for (const f of POLICY_INT_FIELDS) {
      if (p[f] !== undefined) {
        if (typeof p[f] !== 'number') return bad(`take.policy.${f} must be a number`);
        policy[f] = p[f];
      }
    }
    for (const f of ['allowlist', 'denylist'] as const) {
      if (p[f] !== undefined) {
        if (!Array.isArray(p[f]) || !p[f].every((s) => typeof s === 'string')) return bad(`take.policy.${f} must be a string array`);
        policy[f] = [...(p[f] as string[])];
      }
    }
    take.policy = policy;
  }
  return { ok: true, take };
}
