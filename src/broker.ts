/**
 * Broker boundary.
 *
 * `BrokerAdapter` is the only interface the executor talks to. A real adapter
 * (Alpaca, IBKR, ...) would implement the same four calls. `MockBrokerAdapter`
 * is a simulation: an in-memory account that fills market orders at the quoted
 * price, deduplicates on clientOrderId, and can be told to fail in specific,
 * repeatable ways. Nothing in this file talks to a network.
 */
import { notional } from './money.js';
import type { AccountSnapshot, Cents, Clock, Quote, Side } from './types.js';

export interface OrderRequest {
  clientOrderId: string;
  symbol: string;
  side: Side;
  qty: number;
}

/**
 * ACCEPTED: working, nothing filled yet.
 * PARTIALLY_FILLED: some filled; `open` tells whether the rest is still working.
 * FILLED / REJECTED: final.
 */
export type BrokerOrderStatus = 'ACCEPTED' | 'PARTIALLY_FILLED' | 'FILLED' | 'REJECTED';

export interface BrokerOrder {
  brokerOrderId: string;
  clientOrderId: string;
  symbol: string;
  side: Side;
  qty: number;
  filledQty: number;
  avgFillPriceCents?: Cents;
  status: BrokerOrderStatus;
  /** True while the unfilled remainder can still fill. */
  open: boolean;
  rejectReason?: string;
}

export interface BrokerAdapter {
  getAccount(): Promise<AccountSnapshot>;
  getQuotes(symbols: string[]): Promise<Quote[]>;
  /** Must be idempotent on clientOrderId. */
  submitOrder(req: OrderRequest): Promise<BrokerOrder>;
  /** Returns null when the broker has never seen this clientOrderId. */
  getOrderByClientId(clientOrderId: string): Promise<BrokerOrder | null>;
}

/** The request may or may not have reached the broker. Outcome unknown. */
export class BrokerTimeoutError extends Error {
  constructor(message = 'broker request timed out') {
    super(message);
    this.name = 'BrokerTimeoutError';
  }
}

/** The broker refused to look at the request. Known not executed; retryable. */
export class BrokerRateLimitError extends Error {
  constructor(readonly retryAfterMs: number) {
    super(`rate limited, retry after ${retryAfterMs} ms`);
    this.name = 'BrokerRateLimitError';
  }
}

/** Same clientOrderId reused for a different order. Known not executed; not retryable. */
export class IdempotencyConflictError extends Error {
  constructor(clientOrderId: string) {
    super(`clientOrderId ${clientOrderId} was already used for a different order`);
    this.name = 'IdempotencyConflictError';
  }
}

/**
 * Deterministic fault plan, keyed by symbol. One-shot faults fire on the first
 * submit for that symbol and are then consumed.
 */
export interface FaultPlan {
  /** Broker accepts and fills, then the response is lost. */
  timeoutAfterAccept?: string[];
  /** Request is lost before the broker sees it. */
  timeoutBeforeAccept?: string[];
  /** Fill only this many bps of the quantity; the remainder is cancelled. */
  partialFillRatio?: Record<string, number>;
  /** Always reject orders for these symbols. */
  rejectSymbol?: string[];
  /** Answer the first submit with a rate-limit error. */
  rateLimitOnce?: string[];
  /** Report quotes this many ms old. Persistent. */
  staleQuoteMs?: Record<string, number>;
}

export interface MockBrokerOptions {
  clock: Clock;
  cashCents: Cents;
  positions?: Record<string, number>;
  prices: Record<string, Cents>;
  faults?: FaultPlan;
  rateLimitRetryAfterMs?: number;
}

export class MockBrokerAdapter implements BrokerAdapter {
  private readonly clock: Clock;
  private cashCents: Cents;
  private readonly positions = new Map<string, number>();
  private readonly prices = new Map<string, Cents>();
  private readonly orders = new Map<string, BrokerOrder>();
  private readonly consumed = new Set<string>();
  private readonly faults: FaultPlan;
  private readonly retryAfterMs: number;
  private nextId = 1;

  /** Every submitOrder call, including ones that failed or were deduplicated. */
  readonly submitLog: Array<{ clientOrderId: string; outcome: string }> = [];
  /** Orders that actually moved cash or shares. Duplicates never appear here twice. */
  readonly executions: string[] = [];

  constructor(opts: MockBrokerOptions) {
    this.clock = opts.clock;
    this.cashCents = opts.cashCents;
    for (const [s, q] of Object.entries(opts.positions ?? {})) this.positions.set(s, q);
    for (const [s, p] of Object.entries(opts.prices)) this.prices.set(s, p);
    this.faults = structuredClone(opts.faults ?? {});
    this.retryAfterMs = opts.rateLimitRetryAfterMs ?? 50;
  }

  setPrice(symbol: string, priceCents: Cents): void {
    this.prices.set(symbol, priceCents);
  }

  async getAccount(): Promise<AccountSnapshot> {
    const positions = [...this.positions]
      .filter(([, q]) => q !== 0)
      .map(([symbol, qty]) => ({ symbol, qty }))
      .sort((a, b) => a.symbol.localeCompare(b.symbol));
    return { cashCents: this.cashCents, positions };
  }

  async getQuotes(symbols: string[]): Promise<Quote[]> {
    const now = this.clock.now();
    const out: Quote[] = [];
    for (const symbol of symbols) {
      const priceCents = this.prices.get(symbol);
      if (priceCents === undefined) continue;
      out.push({ symbol, priceCents, asOfMs: now - (this.faults.staleQuoteMs?.[symbol] ?? 0) });
    }
    return out;
  }

  /** Fires a one-shot fault for `symbol` if one is armed. */
  private once(kind: keyof FaultPlan, symbol: string): boolean {
    const list = this.faults[kind];
    const armed = Array.isArray(list) ? list.includes(symbol) : list !== undefined && symbol in list;
    const key = `${kind}:${symbol}`;
    if (!armed || this.consumed.has(key)) return false;
    this.consumed.add(key);
    return true;
  }

  async submitOrder(req: OrderRequest): Promise<BrokerOrder> {
    const existing = this.orders.get(req.clientOrderId);
    if (existing) {
      if (existing.symbol !== req.symbol || existing.side !== req.side || existing.qty !== req.qty) {
        this.submitLog.push({ clientOrderId: req.clientOrderId, outcome: 'IDEMPOTENCY_CONFLICT' });
        throw new IdempotencyConflictError(req.clientOrderId);
      }
      this.submitLog.push({ clientOrderId: req.clientOrderId, outcome: 'DEDUPLICATED' });
      return { ...existing };
    }

    if (this.once('rateLimitOnce', req.symbol)) {
      this.submitLog.push({ clientOrderId: req.clientOrderId, outcome: 'RATE_LIMITED' });
      throw new BrokerRateLimitError(this.retryAfterMs);
    }
    if (this.once('timeoutBeforeAccept', req.symbol)) {
      this.submitLog.push({ clientOrderId: req.clientOrderId, outcome: 'LOST_BEFORE_ACCEPT' });
      throw new BrokerTimeoutError('timeout before the broker received the order');
    }

    const order = this.execute(req);
    this.orders.set(req.clientOrderId, order);

    if (this.once('timeoutAfterAccept', req.symbol)) {
      this.submitLog.push({ clientOrderId: req.clientOrderId, outcome: `ACCEPTED_${order.status}_RESPONSE_LOST` });
      throw new BrokerTimeoutError('timeout after the broker accepted the order');
    }
    this.submitLog.push({ clientOrderId: req.clientOrderId, outcome: order.status });
    return { ...order };
  }

  async getOrderByClientId(clientOrderId: string): Promise<BrokerOrder | null> {
    const o = this.orders.get(clientOrderId);
    return o ? { ...o } : null;
  }

  private execute(req: OrderRequest): BrokerOrder {
    const base = {
      brokerOrderId: `MOCK-${String(this.nextId++).padStart(5, '0')}`,
      clientOrderId: req.clientOrderId,
      symbol: req.symbol,
      side: req.side,
      qty: req.qty,
    };
    const reject = (reason: string): BrokerOrder => ({ ...base, filledQty: 0, status: 'REJECTED', open: false, rejectReason: reason });

    if (!Number.isSafeInteger(req.qty) || req.qty <= 0) return reject('INVALID_QTY');
    if (this.faults.rejectSymbol?.includes(req.symbol)) return reject('SYMBOL_NOT_TRADABLE');
    const price = this.prices.get(req.symbol);
    if (price === undefined) return reject('UNKNOWN_SYMBOL');

    let fillQty = req.qty;
    if (this.once('partialFillRatio', req.symbol)) {
      const ratio = this.faults.partialFillRatio![req.symbol]!;
      fillQty = Math.floor((req.qty * ratio) / 10_000);
    }
    const cost = notional(fillQty, price);
    const held = this.positions.get(req.symbol) ?? 0;
    if (req.side === 'BUY' && cost > this.cashCents) return reject('INSUFFICIENT_FUNDS');
    if (req.side === 'SELL' && fillQty > held) return reject('INSUFFICIENT_POSITION');

    if (fillQty > 0) {
      this.cashCents += req.side === 'BUY' ? -cost : cost;
      this.positions.set(req.symbol, held + (req.side === 'BUY' ? fillQty : -fillQty));
      this.executions.push(req.clientOrderId);
    }
    const full = fillQty === req.qty;
    return {
      ...base,
      filledQty: fillQty,
      ...(fillQty > 0 ? { avgFillPriceCents: price } : {}),
      status: full ? 'FILLED' : 'PARTIALLY_FILLED',
      open: false,
    };
  }
}
