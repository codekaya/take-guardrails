import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AGENTS_GET_AUDITED, DEMO_EPOCH_MS, HOUSE_POLICY } from '../src/fixtures.js';
import { applyBpsCeil, applyBpsFloor, fingerprint, notional } from '../src/money.js';
import { mergePolicy, parseTakeSpec, validatePlan, validateTake, validateTakeAndPlan } from '../src/policy.js';
import type { RebalancePlan, TakeSpec } from '../src/types.js';

const codes = (r: { violations: { code: string }[] }) => r.violations.map((v) => v.code).sort();

function take(overrides: Partial<TakeSpec>): TakeSpec {
  return { ...AGENTS_GET_AUDITED, ...overrides };
}

describe('integer money', () => {
  it('computes bps of large balances exactly, beyond 2^53 intermediate products', () => {
    // 90 trillion cents * 3333 bps overflows a double's exact range in the product.
    const equity = 90_000_000_000_000;
    assert.equal(applyBpsFloor(equity, 3_333), 29_997_000_000_000);
    assert.equal(applyBpsFloor(1, 3_333), 0);
    assert.equal(applyBpsCeil(1, 3_333), 1, 'reserves round up so we never under-reserve');
    assert.equal(applyBpsFloor(10_000_01, 1_000), 1_000_00);
    assert.throws(() => notional(Number.MAX_SAFE_INTEGER, 2), /overflow/);
  });

  it('fingerprints are independent of key order', () => {
    assert.equal(fingerprint({ a: 1, b: [1, { c: 2, d: 3 }] }), fingerprint({ b: [1, { d: 3, c: 2 }], a: 1 }));
    assert.notEqual(fingerprint({ a: 1 }), fingerprint({ a: 2 }));
  });
});

describe('validateTake', () => {
  it('accepts the reference take', () => {
    assert.deepEqual(validateTake(AGENTS_GET_AUDITED, HOUSE_POLICY), { ok: true, violations: [] });
  });

  it('rejects weights that do not sum to exactly 10000 bps', () => {
    const r = validateTake(take({ cashReserveBps: 1_001 }), HOUSE_POLICY);
    assert.deepEqual(codes(r), ['WEIGHT_SUM_MISMATCH']);
  });

  it('rejects fractional bps instead of rounding them', () => {
    const t = take({
      targets: [
        { symbol: 'CRWD', targetWeightBps: 2_000.5 },
        { symbol: 'DDOG', targetWeightBps: 1_999.5 },
        { symbol: 'NOW', targetWeightBps: 2_000 },
        { symbol: 'PANW', targetWeightBps: 1_500 },
        { symbol: 'SPY', targetWeightBps: 1_500 },
      ],
    });
    assert.deepEqual(codes(validateTake(t, HOUSE_POLICY)), ['NON_INTEGER_AMOUNT', 'NON_INTEGER_AMOUNT']);
  });

  it('reports every violation in one pass: cap, denylist, allowlist, zero weight, reserve, duplicates', () => {
    const policy = { ...HOUSE_POLICY, allowlist: ['CRWD', 'DDOG', 'MO', 'SPY'] };
    const t = take({
      targets: [
        { symbol: 'CRWD', targetWeightBps: 4_000 },
        { symbol: 'MO', targetWeightBps: 2_000 },
        { symbol: 'NOW', targetWeightBps: 1_000 },
        { symbol: 'DDOG', targetWeightBps: 0 },
        { symbol: 'SPY', targetWeightBps: 1_500 },
        { symbol: 'SPY', targetWeightBps: 1_000 },
      ],
      cashReserveBps: 500,
    });
    assert.deepEqual(codes(validateTake(t, policy)), [
      'CASH_RESERVE_BELOW_MIN',
      'DUPLICATE_SYMBOL',
      'NEGATIVE_OR_ZERO_TARGET',
      'SINGLE_POSITION_CAP_EXCEEDED',
      'SYMBOL_DENIED',
      'SYMBOL_NOT_ALLOWED',
    ]);
  });

  it('fails closed when there is no complete policy', () => {
    assert.deepEqual(codes(validateTake(AGENTS_GET_AUDITED, mergePolicy(undefined, { maxSinglePositionBps: 1 }))), ['POLICY_MISSING']);
  });
});

describe('mergePolicy', () => {
  it('lets a take tighten the house policy but never loosen it', () => {
    const merged = mergePolicy(HOUSE_POLICY, {
      maxSinglePositionBps: 9_000, // looser: ignored
      maxOrderNotionalCents: 10_000_00, // tighter: kept
      minCashReserveBps: 0, // looser: ignored
      denylist: ['XOM'],
      allowlist: ['CRWD'],
    })!;
    assert.equal(merged.maxSinglePositionBps, HOUSE_POLICY.maxSinglePositionBps);
    assert.equal(merged.maxOrderNotionalCents, 10_000_00);
    assert.equal(merged.minCashReserveBps, HOUSE_POLICY.minCashReserveBps);
    assert.deepEqual(merged.denylist, ['MO', 'PM', 'XOM']);
    assert.deepEqual(merged.allowlist, ['CRWD']);
  });
});

describe('validatePlan', () => {
  const basePlan = (): RebalancePlan => ({
    runId: 'r',
    takeId: 't',
    takeFingerprint: 'f',
    createdAtMs: DEMO_EPOCH_MS,
    equityCents: 100_000_00,
    startingCashCents: 100_000_00,
    reserveCents: 10_000_00,
    projectedCashCents: 10_000_00,
    turnoverCents: 90_000_00,
    quotes: [
      { symbol: 'CRWD', priceCents: 450_00, asOfMs: DEMO_EPOCH_MS - 10_000 },
      { symbol: 'MO', priceCents: 60_00, asOfMs: DEMO_EPOCH_MS },
    ],
    legs: [
      { legIndex: 0, symbol: 'CRWD', side: 'BUY', qty: 200, refPriceCents: 450_00, estNotionalCents: 90_000_00, clientOrderId: 'a' },
      { legIndex: 1, symbol: 'MO', side: 'SELL', qty: 10, refPriceCents: 60_00, estNotionalCents: 600_00, clientOrderId: 'b' },
    ],
    notes: [],
  });

  it('blocks stale quotes, oversized orders, excess turnover and cash floor breaches; allows selling a denied name', () => {
    const plan = basePlan();
    plan.turnoverCents = 200_000_00;
    plan.projectedCashCents = 9_999_99;
    const r = validatePlan(plan, HOUSE_POLICY, DEMO_EPOCH_MS);
    assert.deepEqual(codes(r), ['CASH_FLOOR_BREACH', 'ORDER_NOTIONAL_CAP_EXCEEDED', 'STALE_QUOTE', 'TURNOVER_CAP_EXCEEDED']);
    assert.ok(!r.violations.some((v) => v.symbol === 'MO'), 'exiting a denylisted holding is allowed');
  });

  it('validateTakeAndPlan merges take and plan violations', () => {
    const r = validateTakeAndPlan(take({ cashReserveBps: 1 }), HOUSE_POLICY, basePlan(), DEMO_EPOCH_MS);
    assert.equal(r.ok, false);
    assert.ok(codes(r).includes('WEIGHT_SUM_MISMATCH'));
    assert.ok(codes(r).includes('STALE_QUOTE'));
  });

  it('rejects quotes with future timestamps as INVALID_QUOTE', () => {
    const plan = basePlan();
    plan.quotes[0] = { symbol: 'CRWD', priceCents: 400_00, asOfMs: DEMO_EPOCH_MS + 5_000 };
    const r = validatePlan(plan, HOUSE_POLICY, DEMO_EPOCH_MS);
    assert.ok(codes(r).includes('INVALID_QUOTE'));
  });
});

describe('parseTakeSpec', () => {
  it('rejects malformed input with INVALID_INPUT and accepts a well-formed take', () => {
    for (const bad of [null, 'x', [], { id: 'a' }, { ...AGENTS_GET_AUDITED, targets: [{ symbol: 1 }] }, { ...AGENTS_GET_AUDITED, policy: { denylist: [1] } }]) {
      const r = parseTakeSpec(bad);
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.violations[0]!.code, 'INVALID_INPUT');
    }
    const ok = parseTakeSpec(JSON.parse(JSON.stringify(AGENTS_GET_AUDITED)));
    assert.equal(ok.ok, true);
  });
});
