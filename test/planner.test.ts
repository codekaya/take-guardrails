import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AGENTS_GET_AUDITED, DEMO_EPOCH_MS, DEMO_PRICES, HOUSE_POLICY } from '../src/fixtures.js';
import { planRebalance } from '../src/planner.js';
import type { AccountSnapshot, Quote } from '../src/types.js';

const quotes: Quote[] = Object.entries(DEMO_PRICES).map(([symbol, priceCents]) => ({ symbol, priceCents, asOfMs: DEMO_EPOCH_MS }));
const account: AccountSnapshot = { cashCents: 50_000_00, positions: [{ symbol: 'SPY', qty: 100 }, { symbol: 'MO', qty: 50 }] };
const input = { runId: 'run-1', take: AGENTS_GET_AUDITED, policy: HOUSE_POLICY, account, quotes, nowMs: DEMO_EPOCH_MS };

describe('planRebalance', () => {
  it('sells first (including holdings outside the take), then buys, with deterministic idempotency keys', () => {
    const { plan, violations } = planRebalance(input);
    assert.deepEqual(violations, []);
    assert.ok(plan);
    const sides = plan.legs.map((l) => l.side);
    assert.deepEqual(sides, ['SELL', 'SELL', 'BUY', 'BUY', 'BUY', 'BUY']);
    assert.deepEqual(plan.legs[0], {
      legIndex: 0, symbol: 'MO', side: 'SELL', qty: 50, refPriceCents: 60_00, estNotionalCents: 3_000_00,
      clientOrderId: 'run-1:0:MO:SELL:50',
    });
    for (const l of plan.legs) {
      assert.ok(Number.isSafeInteger(l.qty) && l.qty > 0);
      assert.equal(l.clientOrderId, `run-1:${l.legIndex}:${l.symbol}:${l.side}:${l.qty}`);
    }
  });

  it('is a pure function: same input, byte-identical plan', () => {
    assert.equal(JSON.stringify(planRebalance(input)), JSON.stringify(planRebalance(structuredClone(input))));
  });

  it('never plans cash below the reserve floor; trims buys instead', () => {
    // Policy floor (30%) is stricter than the take's own 10% reserve, so buys must shrink.
    const strict = { ...HOUSE_POLICY, minCashReserveBps: 3_000 };
    const { plan } = planRebalance({ ...input, policy: strict });
    assert.ok(plan);
    assert.ok(plan.projectedCashCents >= plan.reserveCents, `${plan.projectedCashCents} >= ${plan.reserveCents}`);
    assert.ok(plan.notes.some((n) => n.includes('trimmed')));
  });

  it('refuses to size anything when a price is missing', () => {
    const { plan, violations } = planRebalance({ ...input, quotes: quotes.filter((q) => q.symbol !== 'NOW') });
    assert.equal(plan, null);
    assert.deepEqual(violations.map((v) => v.code), ['MISSING_QUOTE']);
  });
});
