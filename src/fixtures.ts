/**
 * Demo data shared by the CLI demo, the MCP server and the tests.
 * Prices are illustrative round numbers, not market data.
 */
import { MockBrokerAdapter, type FaultPlan } from './broker.js';
import { TakeGuardrailsEngine } from './executor.js';
import { InMemoryLedger, type ExecutionLedger } from './ledger.js';
import { ManualClock, type Clock, type PolicyRules, type TakeSpec } from './types.js';

/** 2026-01-05T14:30:00Z, a fixed instant so every run prints the same thing. */
export const DEMO_EPOCH_MS = Date.UTC(2026, 0, 5, 14, 30, 0);

export const DEMO_PRICES: Record<string, number> = {
  SPY: 600_00,
  DDOG: 140_00,
  CRWD: 450_00,
  NOW: 950_00,
  PANW: 190_00,
  MSFT: 480_00,
  MO: 60_00,
};

/** $50,000 cash plus 100 SPY ($60,000): $110,000 equity. */
export const DEMO_ACCOUNT = { cashCents: 50_000_00, positions: { SPY: 100 } };

export const HOUSE_POLICY: PolicyRules = {
  maxSinglePositionBps: 2_500,
  minCashReserveBps: 1_000,
  denylist: ['MO', 'PM'],
  maxOrderNotionalCents: 50_000_00,
  maxRunTurnoverCents: 150_000_00,
  maxQuoteAgeMs: 5_000,
};

/** "Agents get audited": observability, security and workflow-governance names. */
export const AGENTS_GET_AUDITED: TakeSpec = {
  id: 'take-agents-get-audited',
  thesis:
    'As autonomous agents move money and code, buyers pay for observability, security and audit trails around them.',
  targets: [
    { symbol: 'CRWD', targetWeightBps: 2_000 },
    { symbol: 'DDOG', targetWeightBps: 2_000 },
    { symbol: 'NOW', targetWeightBps: 2_000 },
    { symbol: 'PANW', targetWeightBps: 1_500 },
    { symbol: 'SPY', targetWeightBps: 1_500 },
  ],
  cashReserveBps: 1_000,
};

/** Same idea, written by an over-eager agent: one 35% bet and a denylisted name. */
export const RECKLESS_TAKE: TakeSpec = {
  id: 'take-agents-get-audited-yolo',
  thesis: 'Same thesis, but all in on one name, plus a tobacco hedge.',
  targets: [
    { symbol: 'CRWD', targetWeightBps: 3_500 },
    { symbol: 'DDOG', targetWeightBps: 2_000 },
    { symbol: 'MO', targetWeightBps: 1_500 },
    { symbol: 'SPY', targetWeightBps: 2_500 },
  ],
  cashReserveBps: 500,
};

export interface DemoSetup {
  clock: ManualClock;
  broker: MockBrokerAdapter;
  ledger: ExecutionLedger;
  engine: TakeGuardrailsEngine;
  sleeps: number[];
}

export function demoSetup(opts: { faults?: FaultPlan; ledger?: ExecutionLedger; clock?: Clock } = {}): DemoSetup {
  const clock = new ManualClock(DEMO_EPOCH_MS);
  const effectiveClock = opts.clock ?? clock;
  const broker = new MockBrokerAdapter({
    clock: effectiveClock,
    cashCents: DEMO_ACCOUNT.cashCents,
    positions: DEMO_ACCOUNT.positions,
    prices: DEMO_PRICES,
    ...(opts.faults ? { faults: opts.faults } : {}),
  });
  const ledger = opts.ledger ?? new InMemoryLedger();
  const sleeps: number[] = [];
  const engine = new TakeGuardrailsEngine({
    broker,
    ledger,
    clock: effectiveClock,
    housePolicy: HOUSE_POLICY,
    // Deterministic and instant: record the backoff instead of waiting.
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { clock, broker, ledger, engine, sleeps };
}
