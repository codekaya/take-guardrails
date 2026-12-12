/**
 * Core domain types.
 *
 * Money is always an integer number of cents and weights are always integer
 * basis points (1 bps = 0.01%, 10_000 bps = 100%). No floating point value is
 * ever used to decide how much to buy or sell.
 */

/** Integer cents. */
export type Cents = number;
/** Integer basis points, 10_000 = 100%. */
export type Bps = number;

export const BPS_DENOMINATOR = 10_000;

export type Side = 'BUY' | 'SELL';

export interface TargetWeight {
  symbol: string;
  targetWeightBps: Bps;
}

export interface PolicyRules {
  /** Largest weight any single target may have. */
  maxSinglePositionBps: Bps;
  /** Smallest cash reserve the take may declare. */
  minCashReserveBps: Bps;
  /** If present, only these symbols may be bought. */
  allowlist?: string[];
  /** These symbols may never be bought. Selling an existing holding is allowed. */
  denylist?: string[];
  /** Upper bound for the estimated notional of a single order leg. */
  maxOrderNotionalCents: Cents;
  /** Upper bound for the summed notional of all legs in one run. */
  maxRunTurnoverCents: Cents;
  /** Quotes older than this are refused. */
  maxQuoteAgeMs: number;
}

/**
 * A "take": a target portfolio derived from a natural-language thesis.
 * `targets` plus `cashReserveBps` must sum to exactly 10_000 bps.
 *
 * `policy` is optional: when the engine has a house policy the take may only
 * tighten it (see `mergePolicy`), never loosen it.
 */
export interface TakeSpec {
  id: string;
  thesis: string;
  targets: TargetWeight[];
  cashReserveBps: Bps;
  policy?: Partial<PolicyRules>;
}

export interface Quote {
  symbol: string;
  priceCents: Cents;
  /** Epoch ms at which the price was observed. */
  asOfMs: number;
}

export interface Position {
  symbol: string;
  qty: number;
}

export interface AccountSnapshot {
  cashCents: Cents;
  positions: Position[];
}

export interface PlannedLeg {
  legIndex: number;
  symbol: string;
  side: Side;
  qty: number;
  /** Price the leg was sized with. */
  refPriceCents: Cents;
  estNotionalCents: Cents;
  /** Deterministic idempotency key sent to the broker. */
  clientOrderId: string;
  /** Set on remainder legs created during reconciliation. */
  parentLegIndex?: number;
}

export interface RebalancePlan {
  runId: string;
  takeId: string;
  takeFingerprint: string;
  createdAtMs: number;
  equityCents: Cents;
  startingCashCents: Cents;
  /** Cash that must remain after every buy. */
  reserveCents: Cents;
  projectedCashCents: Cents;
  turnoverCents: Cents;
  legs: PlannedLeg[];
  /** Quote snapshot the plan was sized with. */
  quotes: Quote[];
  notes: string[];
}

export type ViolationCode =
  | 'INVALID_INPUT'
  | 'INVALID_RUN_ID'
  | 'EMPTY_TAKE'
  | 'INVALID_SYMBOL'
  | 'DUPLICATE_SYMBOL'
  | 'NON_INTEGER_AMOUNT'
  | 'NEGATIVE_OR_ZERO_TARGET'
  | 'WEIGHT_SUM_MISMATCH'
  | 'SINGLE_POSITION_CAP_EXCEEDED'
  | 'CASH_RESERVE_BELOW_MIN'
  | 'SYMBOL_DENIED'
  | 'SYMBOL_NOT_ALLOWED'
  | 'POLICY_MISSING'
  | 'MISSING_QUOTE'
  | 'INVALID_QUOTE'
  | 'STALE_QUOTE'
  | 'ORDER_NOTIONAL_CAP_EXCEEDED'
  | 'TURNOVER_CAP_EXCEEDED'
  | 'CASH_FLOOR_BREACH'
  | 'AMOUNT_OVERFLOW'
  | 'BROKER_UNAVAILABLE';

export interface Violation {
  code: ViolationCode;
  message: string;
  symbol?: string;
  legIndex?: number;
}

export interface ValidationResult {
  ok: boolean;
  violations: Violation[];
}

/**
 * Leg state machine:
 *
 *   PLANNED -> SUBMITTED -> PARTIALLY_FILLED | FILLED | UNKNOWN_TIMEOUT | REJECTED | FAILED -> RECONCILED
 *
 * UNKNOWN_TIMEOUT means "we do not know whether the broker accepted it".
 * It is never treated as "not sent".
 */
export type LegStatus =
  | 'PLANNED'
  | 'SUBMITTED'
  | 'PARTIALLY_FILLED'
  | 'FILLED'
  | 'UNKNOWN_TIMEOUT'
  | 'REJECTED'
  | 'FAILED'
  | 'RECONCILED';

/** How a leg ended up once reconciled against the broker. */
export type Resolution =
  | 'FILLED'
  | 'PARTIAL'
  | 'REJECTED'
  | 'NOT_EXECUTED';

export interface LegRecord extends PlannedLeg {
  status: LegStatus;
  filledQty: number;
  avgFillPriceCents?: Cents;
  brokerOrderId?: string;
  /** Broker says the unfilled remainder is still working. */
  brokerOpen?: boolean;
  /** Number of times this clientOrderId was handed to the broker. */
  submitAttempts: number;
  lastError?: string;
  rejectReason?: string;
  resolution?: Resolution;
  remainderLegIndex?: number;
}

export type RunStatus =
  | 'BLOCKED'
  | 'EXECUTING'
  | 'NEEDS_RECONCILIATION'
  | 'COMPLETED'
  | 'RECONCILED';

export interface AuditEvent {
  atMs: number;
  event: string;
  legIndex?: number;
  detail?: string;
}

export interface RunRecord {
  runId: string;
  takeId: string;
  takeFingerprint: string;
  status: RunStatus;
  createdAtMs: number;
  updatedAtMs: number;
  effectivePolicy: PolicyRules | null;
  violations: Violation[];
  plan: RebalancePlan | null;
  legs: LegRecord[];
  auditLog: AuditEvent[];
}

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** A clock that only moves when told to. Used by tests and the demo. */
export class ManualClock implements Clock {
  constructor(private ms: number) {}
  now(): number {
    return this.ms;
  }
  advance(ms: number): void {
    this.ms += ms;
  }
}
