/**
 * Idempotent execution and reconciliation.
 *
 * Rules this file enforces:
 *  1. Nothing reaches the broker unless the whole take + plan passed the policy gate.
 *  2. A runId executes at most once. Replays return the stored record and make
 *     zero broker calls. A different take under the same runId is refused.
 *  3. A leg is written as SUBMITTED to the ledger before the broker is called.
 *  4. A timeout (or any unclassified error) is UNKNOWN, never "not sent".
 *     Only reconciliation, after asking the broker by clientOrderId, decides.
 *  5. Retries and resubmits reuse the same clientOrderId, so the broker can
 *     deduplicate them even if our own bookkeeping is wrong.
 *  6. Buys re-check live cash against the reserve floor just before sending.
 */
import {
  BrokerRateLimitError,
  BrokerTimeoutError,
  IdempotencyConflictError,
  type BrokerAdapter,
  type BrokerOrder,
} from './broker.js';
import type { ExecutionLedger } from './ledger.js';
import { floorDiv, notional, sum } from './money.js';
import { clientOrderIdFor, planRebalance, takeFingerprint } from './planner.js';
import { mergePolicy, quoteViolation, runIdViolation, validateTake, validateTakeAndPlan } from './policy.js';
import type {
  Clock,
  LegRecord,
  LegStatus,
  PolicyRules,
  RebalancePlan,
  RunRecord,
  RunStatus,
  TakeSpec,
  Violation,
} from './types.js';

const TRANSITIONS: Record<LegStatus, readonly LegStatus[]> = {
  PLANNED: ['SUBMITTED', 'FAILED'],
  SUBMITTED: ['PARTIALLY_FILLED', 'FILLED', 'UNKNOWN_TIMEOUT', 'REJECTED', 'FAILED'],
  UNKNOWN_TIMEOUT: ['SUBMITTED', 'PARTIALLY_FILLED', 'FILLED', 'REJECTED', 'FAILED'],
  PARTIALLY_FILLED: ['FILLED', 'RECONCILED'],
  FILLED: ['RECONCILED'],
  REJECTED: ['RECONCILED'],
  FAILED: ['RECONCILED'],
  RECONCILED: [],
};

const UNRESOLVED: ReadonlySet<LegStatus> = new Set(['PLANNED', 'SUBMITTED', 'UNKNOWN_TIMEOUT', 'PARTIALLY_FILLED']);

export class IllegalTransitionError extends Error {
  constructor(from: LegStatus, to: LegStatus, legIndex: number) {
    super(`illegal leg transition ${from} -> ${to} (leg ${legIndex})`);
    this.name = 'IllegalTransitionError';
  }
}

export class RunConflictError extends Error {
  constructor(runId: string) {
    super(`runId ${runId} was already used for a different take`);
    this.name = 'RunConflictError';
  }
}

export class RunNotFoundError extends Error {
  constructor(runId: string) {
    super(`no run with id ${runId}`);
    this.name = 'RunNotFoundError';
  }
}

export class InvalidRunIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRunIdError';
  }
}

export interface EngineOptions {
  broker: BrokerAdapter;
  ledger: ExecutionLedger;
  clock: Clock;
  /** Limits the take can tighten but never loosen. */
  housePolicy?: PolicyRules;
  sleep?: (ms: number) => Promise<void>;
  /** Total submit attempts per leg when rate limited. Default 3. */
  maxSubmitAttempts?: number;
  baseBackoffMs?: number;
  /** How many generations of remainder legs reconciliation may create. Default 2. */
  maxRemainderDepth?: number;
}

export interface ReconcileOptions {
  /** Submit a new idempotent leg for the unfilled part of a partial fill. Default true. */
  fillRemainders?: boolean;
}

export interface RunSummary {
  runId: string;
  status: RunStatus;
  legCount: number;
  byStatus: Partial<Record<LegStatus, number>>;
  filledNotionalCents: number;
  unresolvedLegs: number[];
  violationCodes: string[];
  nextAction: 'none' | 'reconcile_run' | 'fix_violations_and_retry';
}

export interface RunResult {
  replayed: boolean;
  summary: RunSummary;
  run: RunRecord;
}

export interface Assessment {
  ok: boolean;
  violations: Violation[];
  effectivePolicy: PolicyRules | null;
  plan: RebalancePlan | null;
}

export function summarize(run: RunRecord): RunSummary {
  const byStatus: Partial<Record<LegStatus, number>> = {};
  for (const l of run.legs) byStatus[l.status] = (byStatus[l.status] ?? 0) + 1;
  const unresolvedLegs = run.legs.filter((l) => UNRESOLVED.has(l.status)).map((l) => l.legIndex);
  return {
    runId: run.runId,
    status: run.status,
    legCount: run.legs.length,
    byStatus,
    filledNotionalCents: filledNotional(run.legs),
    unresolvedLegs,
    violationCodes: [...new Set(run.violations.map((v) => v.code))],
    nextAction:
      run.status === 'BLOCKED' ? 'fix_violations_and_retry' : run.status === 'NEEDS_RECONCILIATION' ? 'reconcile_run' : 'none',
  };
}

function filledNotional(legs: LegRecord[]): number {
  return sum(legs.map((l) => (l.filledQty > 0 && l.avgFillPriceCents !== undefined ? notional(l.filledQty, l.avgFillPriceCents) : 0)));
}

function computeStatus(run: RunRecord): RunStatus {
  if (run.violations.length > 0 && run.legs.every((l) => l.submitAttempts === 0)) return 'BLOCKED';
  if (run.legs.some((l) => UNRESOLVED.has(l.status))) return 'NEEDS_RECONCILIATION';
  if (run.legs.length > 0 && run.legs.every((l) => l.status === 'RECONCILED')) return 'RECONCILED';
  return 'COMPLETED';
}

export class TakeGuardrailsEngine {
  private readonly broker: BrokerAdapter;
  private readonly ledger: ExecutionLedger;
  private readonly clock: Clock;
  private readonly housePolicy: PolicyRules | undefined;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxSubmitAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxRemainderDepth: number;
  private readonly locks = new Map<string, Promise<void>>();

  constructor(opts: EngineOptions) {
    this.broker = opts.broker;
    this.ledger = opts.ledger;
    this.clock = opts.clock;
    this.housePolicy = opts.housePolicy;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.maxSubmitAttempts = opts.maxSubmitAttempts ?? 3;
    this.baseBackoffMs = opts.baseBackoffMs ?? 100;
    this.maxRemainderDepth = opts.maxRemainderDepth ?? 2;
  }

  getRun(runId: string): RunRecord | null {
    return this.ledger.getRun(runId);
  }

  /** Validate and plan against the live account without sending anything. */
  async assess(runId: string, take: TakeSpec): Promise<Assessment> {
    const policy = mergePolicy(this.housePolicy, take.policy);
    const extra: Violation[] = [];
    const rv = runIdViolation(runId);
    if (rv) extra.push(rv);

    const takeCheck = validateTake(take, policy);
    if (!takeCheck.ok || !policy) {
      return { ok: false, violations: [...extra, ...takeCheck.violations], effectivePolicy: policy, plan: null };
    }
    try {
      const account = await this.broker.getAccount();
      const symbols = [...new Set([...account.positions.map((p) => p.symbol), ...take.targets.map((t) => t.symbol)])].sort();
      const quotes = await this.broker.getQuotes(symbols);
      const now = this.clock.now();
      const planned = planRebalance({ runId, take, policy, account, quotes, nowMs: now });
      extra.push(...planned.violations);
      const result = validateTakeAndPlan(take, policy, planned.plan, now, extra);
      return { ok: result.ok, violations: result.violations, effectivePolicy: policy, plan: planned.plan };
    } catch (err) {
      // Fail closed: if we cannot see the account or prices, we do not trade.
      extra.push({ code: 'BROKER_UNAVAILABLE', message: `could not assess: ${(err as Error).message}` });
      return { ok: false, violations: extra, effectivePolicy: policy, plan: null };
    }
  }

  async executeRun(runId: string, take: TakeSpec): Promise<RunResult> {
    const rv = runIdViolation(runId);
    if (rv) throw new InvalidRunIdError(rv.message);
    return this.withLock(runId, async () => {
      const fp = takeFingerprint(take);
      const existing = this.ledger.getRun(runId);
      if (existing) {
        if (existing.takeFingerprint !== fp) throw new RunConflictError(runId);
        // A blocked run never sent anything, so it is safe to re-evaluate it.
        if (existing.status !== 'BLOCKED') {
          return { replayed: true, summary: summarize(existing), run: existing };
        }
      }

      const now = this.clock.now();
      const assessment = await this.assess(runId, take);
      const run: RunRecord = existing ?? {
        runId,
        takeId: take.id,
        takeFingerprint: fp,
        status: 'EXECUTING',
        createdAtMs: now,
        updatedAtMs: now,
        effectivePolicy: null,
        violations: [],
        plan: null,
        legs: [],
        auditLog: [],
      };
      run.effectivePolicy = assessment.effectivePolicy;
      run.violations = assessment.violations;
      this.audit(run, existing ? 'RUN_REEVALUATED' : 'RUN_CREATED', undefined, `take=${take.id} fingerprint=${fp}`);

      if (!assessment.ok || !assessment.plan || !assessment.effectivePolicy) {
        run.status = 'BLOCKED';
        run.plan = assessment.plan;
        for (const v of run.violations) {
          this.audit(run, 'POLICY_BLOCKED', v.legIndex, `${v.code}: ${v.message}`);
        }
        this.save(run);
        return { replayed: false, summary: summarize(run), run };
      }

      const policy = assessment.effectivePolicy;
      run.plan = assessment.plan;
      run.status = 'EXECUTING';
      run.legs = assessment.plan.legs.map((l) => ({ ...l, status: 'PLANNED', filledQty: 0, submitAttempts: 0 }));
      this.audit(run, 'PLAN_APPROVED', undefined, `${run.legs.length} legs, turnover ${assessment.plan.turnoverCents}c, reserve ${assessment.plan.reserveCents}c`);
      this.save(run);

      for (const leg of run.legs) {
        await this.submitLeg(run, leg, policy);
      }
      run.status = computeStatus(run);
      this.audit(run, 'RUN_EXECUTED', undefined, run.status);
      this.save(run);
      return { replayed: false, summary: summarize(run), run };
    });
  }

  /**
   * Ask the broker what actually happened to every leg we are unsure of,
   * record the broker's answer as truth, and finish what is safe to finish.
   * Safe to call any number of times.
   */
  async reconcileRun(runId: string, opts: ReconcileOptions = {}): Promise<RunResult> {
    const fillRemainders = opts.fillRemainders ?? true;
    return this.withLock(runId, async () => {
      const run = this.ledger.getRun(runId);
      if (!run) throw new RunNotFoundError(runId);
      if (run.status === 'BLOCKED' || !run.effectivePolicy || !run.plan) {
        return { replayed: false, summary: summarize(run), run };
      }
      if (run.status === 'RECONCILED') {
        return { replayed: true, summary: summarize(run), run };
      }
      const policy = run.effectivePolicy;
      this.audit(run, 'RECONCILE_STARTED');

      // run.legs can grow while we iterate (remainder legs); they are handled in the same pass.
      for (let i = 0; i < run.legs.length; i++) {
        const leg = run.legs[i]!;
        if (leg.status === 'RECONCILED') continue;

        if (leg.status === 'PLANNED') {
          // Never handed to the broker (write-ahead guarantees this): safe to send now.
          await this.resubmit(run, leg, policy);
        } else {
          let order: BrokerOrder | null;
          try {
            order = await this.broker.getOrderByClientId(leg.clientOrderId);
          } catch (err) {
            this.audit(run, 'LOOKUP_FAILED', leg.legIndex, (err as Error).message);
            this.save(run);
            continue;
          }
          if (order) {
            if (order.status !== leg.status || order.filledQty !== leg.filledQty) {
              this.audit(run, 'BROKER_TRUTH', leg.legIndex, `ledger ${leg.status} filled=${leg.filledQty}; broker ${order.status} filled=${order.filledQty}`);
            }
            this.applyBrokerOrder(run, leg, order);
          } else if (leg.status === 'SUBMITTED' || leg.status === 'UNKNOWN_TIMEOUT') {
            this.audit(run, 'NOT_FOUND_AT_BROKER', leg.legIndex, `${leg.clientOrderId} never reached the broker; resubmitting same key`);
            await this.resubmit(run, leg, policy);
          } else if (leg.status !== 'FAILED') {
            // We believe it filled or was rejected but the broker has no record: a human must look.
            leg.lastError = 'LEDGER_DRIFT';
            this.audit(run, 'LEDGER_DRIFT', leg.legIndex, `ledger says ${leg.status}, broker has no order ${leg.clientOrderId}`);
            this.save(run);
            continue;
          }
        }
        await this.finalize(run, leg, policy, fillRemainders);
        this.save(run);
      }

      run.status = computeStatus(run);
      this.audit(run, 'RECONCILE_FINISHED', undefined, run.status);
      this.save(run);
      return { replayed: false, summary: summarize(run), run };
    });
  }

  // ---------------------------------------------------------------- internals

  private async submitLeg(run: RunRecord, leg: LegRecord, policy: PolicyRules): Promise<void> {
    if (leg.side === 'BUY') {
      let cash: number;
      try {
        cash = (await this.broker.getAccount()).cashCents;
      } catch (err) {
        this.fail(run, leg, 'BROKER_UNAVAILABLE', (err as Error).message);
        return;
      }
      const cost = notional(leg.qty, leg.refPriceCents);
      if (cash - cost < run.plan!.reserveCents) {
        this.fail(run, leg, 'CASH_FLOOR_GUARD', `cash ${cash}c - ${cost}c would breach reserve ${run.plan!.reserveCents}c`);
        return;
      }
    }
    if (leg.estNotionalCents > policy.maxOrderNotionalCents) {
      this.fail(run, leg, 'ORDER_NOTIONAL_CAP_EXCEEDED', `${leg.estNotionalCents}c > ${policy.maxOrderNotionalCents}c`);
      return;
    }

    if (leg.status !== 'SUBMITTED') this.transition(run, leg, 'SUBMITTED', leg.clientOrderId);
    // Write-ahead: the ledger knows about the attempt before the broker does.
    for (let attempt = 1; ; attempt++) {
      leg.submitAttempts++;
      this.save(run);
      try {
        const order = await this.broker.submitOrder({
          clientOrderId: leg.clientOrderId,
          symbol: leg.symbol,
          side: leg.side,
          qty: leg.qty,
        });
        this.applyBrokerOrder(run, leg, order);
        this.save(run);
        return;
      } catch (err) {
        if (err instanceof BrokerRateLimitError) {
          if (attempt < this.maxSubmitAttempts) {
            const delay = Math.max(err.retryAfterMs, this.baseBackoffMs * 2 ** (attempt - 1));
            this.audit(run, 'RATE_LIMITED_RETRY', leg.legIndex, `attempt ${attempt}, retrying same clientOrderId in ${delay} ms`);
            await this.sleep(delay);
            continue;
          }
          this.fail(run, leg, 'RATE_LIMITED', `gave up after ${attempt} attempts`);
          return;
        }
        if (err instanceof IdempotencyConflictError) {
          this.fail(run, leg, 'IDEMPOTENCY_CONFLICT', err.message);
          return;
        }
        // Timeout or anything we cannot classify: the order may exist. Do not resend blindly.
        leg.lastError = err instanceof BrokerTimeoutError ? 'TIMEOUT' : `UNKNOWN_ERROR: ${(err as Error).message}`;
        this.transition(run, leg, 'UNKNOWN_TIMEOUT', `${(err as Error).message}; outcome unknown, will reconcile`);
        this.save(run);
        return;
      }
    }
  }

  /** Re-send a leg the broker has never seen, after refreshing and re-checking its quote. */
  private async resubmit(run: RunRecord, leg: LegRecord, policy: PolicyRules): Promise<void> {
    const quote = (await this.broker.getQuotes([leg.symbol]).catch(() => []))[0];
    const qv = quoteViolation(quote, leg.symbol, policy, this.clock.now());
    if (qv || !quote) {
      this.fail(run, leg, qv?.code ?? 'MISSING_QUOTE', qv?.message ?? 'no quote');
      return;
    }
    leg.refPriceCents = quote.priceCents;
    leg.estNotionalCents = notional(leg.qty, quote.priceCents);
    const otherUsed = sum(
      run.legs
        .filter((l) => l.legIndex !== leg.legIndex)
        .map((l) =>
          UNRESOLVED.has(l.status) ? l.estNotionalCents : l.avgFillPriceCents !== undefined ? notional(l.filledQty, l.avgFillPriceCents) : 0,
        ),
    );
    if (otherUsed + leg.estNotionalCents > policy.maxRunTurnoverCents) {
      this.fail(
        run,
        leg,
        'TURNOVER_CAP_EXCEEDED',
        `refreshed notional ${leg.estNotionalCents}c + used ${otherUsed}c > ${policy.maxRunTurnoverCents}c`,
      );
      return;
    }
    await this.submitLeg(run, leg, policy);
  }

  private applyBrokerOrder(run: RunRecord, leg: LegRecord, order: BrokerOrder): void {
    leg.brokerOrderId = order.brokerOrderId;
    leg.filledQty = order.filledQty;
    leg.brokerOpen = order.open;
    if (order.avgFillPriceCents !== undefined) leg.avgFillPriceCents = order.avgFillPriceCents;
    if (order.rejectReason !== undefined) leg.rejectReason = order.rejectReason;
    const target: LegStatus =
      order.status === 'ACCEPTED'
        ? 'SUBMITTED'
        : order.status === 'FILLED'
          ? 'FILLED'
          : order.status === 'PARTIALLY_FILLED'
            ? 'PARTIALLY_FILLED'
            : 'REJECTED';
    if (target !== leg.status) {
      const detail =
        target === 'REJECTED'
          ? `broker rejected: ${order.rejectReason ?? 'no reason'}`
          : `${order.brokerOrderId} filled ${order.filledQty}/${order.qty}`;
      this.transition(run, leg, target, detail);
    }
  }

  private async finalize(run: RunRecord, leg: LegRecord, policy: PolicyRules, fillRemainders: boolean): Promise<void> {
    switch (leg.status) {
      case 'FILLED':
        leg.resolution = 'FILLED';
        this.transition(run, leg, 'RECONCILED', 'FILLED confirmed by broker');
        return;
      case 'REJECTED':
        leg.resolution = 'REJECTED';
        this.transition(run, leg, 'RECONCILED', `REJECTED (${leg.rejectReason ?? 'n/a'})`);
        return;
      case 'FAILED':
        leg.resolution = 'NOT_EXECUTED';
        this.transition(run, leg, 'RECONCILED', `not executed (${leg.lastError ?? 'n/a'})`);
        return;
      case 'PARTIALLY_FILLED':
        if (leg.brokerOpen) return; // still working at the broker; check again later
        leg.resolution = leg.filledQty > 0 ? 'PARTIAL' : 'NOT_EXECUTED';
        this.transition(run, leg, 'RECONCILED', `partial ${leg.filledQty}/${leg.qty}, remainder cancelled at broker`);
        if (fillRemainders) await this.planRemainder(run, leg, policy);
        return;
      default:
        return; // SUBMITTED / UNKNOWN_TIMEOUT still unresolved
    }
  }

  /** Size a new idempotent leg for the unfilled part, inside every limit. */
  private async planRemainder(run: RunRecord, parent: LegRecord, policy: PolicyRules): Promise<void> {
    const remaining = parent.qty - parent.filledQty;
    if (remaining <= 0) return;
    const skip = (why: string) => this.audit(run, 'REMAINDER_SKIPPED', parent.legIndex, why);

    let depth = 0;
    for (let p: LegRecord | undefined = parent; p?.parentLegIndex !== undefined; p = run.legs[p.parentLegIndex]) depth++;
    if (depth >= this.maxRemainderDepth) return skip(`remainder depth ${depth} reached`);

    const quote = (await this.broker.getQuotes([parent.symbol]).catch(() => []))[0];
    const qv = quoteViolation(quote, parent.symbol, policy, this.clock.now());
    if (qv || !quote) return skip(qv?.message ?? 'no quote');
    const price = quote.priceCents;

    let qty = remaining;
    const limits: string[] = [];
    if (parent.side === 'BUY') {
      let cash: number;
      try {
        cash = (await this.broker.getAccount()).cashCents;
      } catch (err) {
        return skip(`account unavailable: ${(err as Error).message}`);
      }
      const affordable = Math.max(0, floorDiv(cash - run.plan!.reserveCents, price));
      if (affordable < qty) limits.push(`cash floor allows ${affordable}`);
      qty = Math.min(qty, affordable);
    }
    const orderCapQty = floorDiv(policy.maxOrderNotionalCents, price);
    if (orderCapQty < qty) limits.push(`order cap allows ${orderCapQty}`);
    qty = Math.min(qty, orderCapQty);

    const used = sum(
      run.legs.map((l) =>
        UNRESOLVED.has(l.status) ? l.estNotionalCents : l.avgFillPriceCents !== undefined ? notional(l.filledQty, l.avgFillPriceCents) : 0,
      ),
    );
    const turnoverQty = Math.max(0, floorDiv(policy.maxRunTurnoverCents - used, price));
    if (turnoverQty < qty) limits.push(`turnover cap allows ${turnoverQty}`);
    qty = Math.min(qty, turnoverQty);

    if (qty <= 0) return skip(`remaining ${remaining} not sent: ${limits.join(', ')}`);

    const legIndex = run.legs.length;
    const leg: LegRecord = {
      legIndex,
      symbol: parent.symbol,
      side: parent.side,
      qty,
      refPriceCents: price,
      estNotionalCents: notional(qty, price),
      clientOrderId: clientOrderIdFor(run.runId, legIndex, parent.symbol, parent.side, qty),
      parentLegIndex: parent.legIndex,
      status: 'PLANNED',
      filledQty: 0,
      submitAttempts: 0,
    };
    parent.remainderLegIndex = legIndex;
    run.legs.push(leg);
    this.audit(
      run,
      'REMAINDER_PLANNED',
      legIndex,
      `${leg.side} ${qty}/${remaining} ${leg.symbol} for leg ${parent.legIndex}${limits.length ? ` (${limits.join(', ')})` : ''}`,
    );
  }

  private fail(run: RunRecord, leg: LegRecord, code: string, detail: string): void {
    leg.lastError = code;
    this.transition(run, leg, 'FAILED', `${code}: ${detail}`);
    this.save(run);
  }

  private transition(run: RunRecord, leg: LegRecord, to: LegStatus, detail?: string): void {
    if (!TRANSITIONS[leg.status].includes(to)) throw new IllegalTransitionError(leg.status, to, leg.legIndex);
    const from = leg.status;
    leg.status = to;
    this.audit(run, `${from}->${to}`, leg.legIndex, detail);
  }

  private audit(run: RunRecord, event: string, legIndex?: number, detail?: string): void {
    const e: RunRecord['auditLog'][number] = { atMs: this.clock.now(), event };
    if (legIndex !== undefined) e.legIndex = legIndex;
    if (detail !== undefined) e.detail = detail;
    run.auditLog.push(e);
  }

  private save(run: RunRecord): void {
    run.updatedAtMs = this.clock.now();
    this.ledger.saveRun(run);
  }

  /** Serialises work per runId inside this process (two concurrent requests, one execution). */
  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => mine);
    this.locks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }
}
