/**
 * Rebalance planner: turns target weights into concrete SELL and BUY legs.
 *
 * - Pure function of (account, quotes, take, policy): same input, same plan.
 * - Integer cents and bps only.
 * - Sells come first so buys are funded from realised cash.
 * - Buys are trimmed so projected cash never drops below the reserve floor.
 * - Every leg gets a deterministic clientOrderId (the idempotency key).
 */
import { applyBpsCeil, applyBpsFloor, floorDiv, fingerprint, notional, sum } from './money.js';
import type {
  AccountSnapshot,
  PlannedLeg,
  PolicyRules,
  Quote,
  RebalancePlan,
  Side,
  TakeSpec,
  Violation,
} from './types.js';

/**
 * The idempotency key for a leg. Built only from values that define the order,
 * so re-planning the same run yields the same keys and a broker that has seen
 * the key will not execute it twice.
 */
export function clientOrderIdFor(runId: string, legIndex: number, symbol: string, side: Side, qty: number): string {
  return `${runId}:${legIndex}:${symbol}:${side}:${qty}`;
}

export function takeFingerprint(take: TakeSpec): string {
  return fingerprint(take);
}

export interface PlanInput {
  runId: string;
  take: TakeSpec;
  policy: PolicyRules;
  account: AccountSnapshot;
  quotes: Quote[];
  nowMs: number;
}

export interface PlanOutput {
  plan: RebalancePlan | null;
  /** Problems that made planning impossible (e.g. a held symbol has no price). */
  violations: Violation[];
}

export function planRebalance(input: PlanInput): PlanOutput {
  const { runId, take, policy, account, quotes, nowMs } = input;
  const violations: Violation[] = [];
  const quoteBySymbol = new Map(quotes.map((q) => [q.symbol, q]));
  const held = new Map(account.positions.filter((p) => p.qty !== 0).map((p) => [p.symbol, p.qty]));
  const targets = new Map(take.targets.map((t) => [t.symbol, t.targetWeightBps]));

  const symbols = [...new Set([...held.keys(), ...targets.keys()])].sort();
  for (const s of symbols) {
    const q = quoteBySymbol.get(s);
    if (!q || !Number.isSafeInteger(q.priceCents) || q.priceCents <= 0) {
      violations.push({ code: 'MISSING_QUOTE', message: `cannot size ${s}: no usable quote`, symbol: s });
    }
  }
  if (violations.length > 0) return { plan: null, violations };

  const price = (s: string): number => quoteBySymbol.get(s)!.priceCents;

  const equityCents = sum([account.cashCents, ...[...held].map(([s, qty]) => notional(qty, price(s)))]);
  const reserveBps = Math.max(take.cashReserveBps, policy.minCashReserveBps);
  const reserveCents = applyBpsCeil(equityCents, reserveBps);
  const notes: string[] = [];

  interface Delta { symbol: string; side: Side; qty: number }
  const sells: Delta[] = [];
  const buys: Delta[] = [];
  for (const s of symbols) {
    const targetValue = applyBpsFloor(equityCents, targets.get(s) ?? 0);
    const targetQty = floorDiv(targetValue, price(s));
    const delta = targetQty - (held.get(s) ?? 0);
    if (delta < 0) sells.push({ symbol: s, side: 'SELL', qty: -delta });
    if (delta > 0) buys.push({ symbol: s, side: 'BUY', qty: delta });
  }

  const legs: PlannedLeg[] = [];
  const pushLeg = (d: Delta) => {
    const legIndex = legs.length;
    const p = price(d.symbol);
    legs.push({
      legIndex,
      symbol: d.symbol,
      side: d.side,
      qty: d.qty,
      refPriceCents: p,
      estNotionalCents: notional(d.qty, p),
      clientOrderId: clientOrderIdFor(runId, legIndex, d.symbol, d.side, d.qty),
    });
  };

  let cash = account.cashCents;
  for (const d of sells) {
    pushLeg(d);
    cash += notional(d.qty, price(d.symbol));
  }
  for (const d of buys) {
    const p = price(d.symbol);
    const affordable = Math.max(0, floorDiv(cash - reserveCents, p));
    const qty = Math.min(d.qty, affordable);
    if (qty < d.qty) {
      notes.push(`${d.symbol}: buy trimmed ${d.qty} -> ${qty} to keep cash >= reserve`);
    }
    if (qty > 0) {
      pushLeg({ ...d, qty });
      cash -= notional(qty, p);
    }
  }

  const plan: RebalancePlan = {
    runId,
    takeId: take.id,
    takeFingerprint: takeFingerprint(take),
    createdAtMs: nowMs,
    equityCents,
    startingCashCents: account.cashCents,
    reserveCents,
    projectedCashCents: cash,
    turnoverCents: sum(legs.map((l) => l.estNotionalCents)),
    legs,
    quotes: symbols.map((s) => quoteBySymbol.get(s)!),
    notes,
  };
  return { plan, violations };
}
