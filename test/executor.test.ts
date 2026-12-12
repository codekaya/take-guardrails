import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { MockBrokerAdapter } from '../src/broker.js';
import { RunConflictError, TakeGuardrailsEngine } from '../src/executor.js';
import { AGENTS_GET_AUDITED, DEMO_ACCOUNT, DEMO_EPOCH_MS, DEMO_PRICES, HOUSE_POLICY, RECKLESS_TAKE, demoSetup } from '../src/fixtures.js';
import { FileLedger } from '../src/ledger.js';
import { ManualClock, type RunRecord } from '../src/types.js';

const leg = (run: RunRecord, symbol: string, n = 0) => run.legs.filter((l) => l.symbol === symbol)[n]!;
const held = async (b: MockBrokerAdapter, symbol: string) => (await b.getAccount()).positions.find((p) => p.symbol === symbol)?.qty ?? 0;

describe('executeRun', () => {
  it('happy path: every leg filled once, cash stays above the floor', async () => {
    const s = demoSetup();
    const res = await s.engine.executeRun('happy', AGENTS_GET_AUDITED);
    assert.equal(res.summary.status, 'COMPLETED');
    assert.ok(res.run.legs.every((l) => l.status === 'FILLED' && l.filledQty === l.qty && l.submitAttempts === 1));
    assert.equal(s.broker.executions.length, res.run.legs.length);
    const acct = await s.broker.getAccount();
    assert.ok(acct.cashCents >= res.run.plan!.reserveCents);
  });

  it('policy violation is fail-closed: zero broker submits, violations persisted', async () => {
    const s = demoSetup();
    const res = await s.engine.executeRun('reckless', RECKLESS_TAKE);
    assert.equal(res.summary.status, 'BLOCKED');
    assert.deepEqual(res.summary.violationCodes.sort(), ['CASH_RESERVE_BELOW_MIN', 'SINGLE_POSITION_CAP_EXCEEDED', 'SYMBOL_DENIED']);
    assert.equal(s.broker.submitLog.length, 0);
    assert.equal(s.ledger.getRun('reckless')!.status, 'BLOCKED');
  });

  it('stale quote blocks the run; the same runId can be re-evaluated once quotes are fresh', async () => {
    const clock = new ManualClock(DEMO_EPOCH_MS);
    const broker = new MockBrokerAdapter({ clock, cashCents: DEMO_ACCOUNT.cashCents, positions: DEMO_ACCOUNT.positions, prices: DEMO_PRICES, faults: { staleQuoteMs: { DDOG: 60_000 } } });
    const { ledger } = demoSetup();
    const engine = new TakeGuardrailsEngine({ broker, ledger, clock, housePolicy: HOUSE_POLICY });
    const res = await engine.executeRun('stale', AGENTS_GET_AUDITED);
    assert.equal(res.summary.status, 'BLOCKED');
    assert.deepEqual(res.summary.violationCodes, ['STALE_QUOTE']);
    assert.equal(broker.submitLog.length, 0);

    const fresh = new MockBrokerAdapter({ clock, cashCents: DEMO_ACCOUNT.cashCents, positions: DEMO_ACCOUNT.positions, prices: DEMO_PRICES });
    const engine2 = new TakeGuardrailsEngine({ broker: fresh, ledger, clock, housePolicy: HOUSE_POLICY });
    const retry = await engine2.executeRun('stale', AGENTS_GET_AUDITED);
    assert.equal(retry.replayed, false);
    assert.equal(retry.summary.status, 'COMPLETED');
    assert.ok(retry.run.auditLog.some((e) => e.event === 'RUN_REEVALUATED'));
  });

  it('a take that tries to loosen the house policy is still held to the house limits', async () => {
    const s = demoSetup();
    const sneaky = { ...RECKLESS_TAKE, policy: { maxSinglePositionBps: 10_000, minCashReserveBps: 0, denylist: [] } };
    const res = await s.engine.executeRun('sneaky', sneaky);
    assert.equal(res.summary.status, 'BLOCKED');
    assert.ok(res.summary.violationCodes.includes('SINGLE_POSITION_CAP_EXCEEDED'));
    assert.ok(res.summary.violationCodes.includes('SYMBOL_DENIED'));
    assert.equal(s.broker.submitLog.length, 0);
  });
});

describe('idempotency', () => {
  it('duplicate run replay: second call returns the stored result with zero broker calls', async () => {
    const s = demoSetup();
    const first = await s.engine.executeRun('dup', AGENTS_GET_AUDITED);
    const calls = s.broker.submitLog.length;
    const second = await s.engine.executeRun('dup', AGENTS_GET_AUDITED);
    assert.equal(second.replayed, true);
    assert.deepEqual(second.run, first.run);
    assert.equal(s.broker.submitLog.length, calls);
  });

  it('concurrent duplicate requests execute once', async () => {
    const s = demoSetup();
    const results = await Promise.all([1, 2, 3].map(() => s.engine.executeRun('race', AGENTS_GET_AUDITED)));
    assert.deepEqual(results.map((r) => r.replayed), [false, true, true]);
    assert.equal(s.broker.executions.length, results[0]!.run.legs.length);
    assert.equal(s.broker.submitLog.length, results[0]!.run.legs.length);
  });

  it('refuses a different take under an existing runId', async () => {
    const s = demoSetup();
    await s.engine.executeRun('conflict', AGENTS_GET_AUDITED);
    await assert.rejects(s.engine.executeRun('conflict', { ...AGENTS_GET_AUDITED, thesis: 'changed' }), RunConflictError);
  });

  it('mock broker deduplicates a resent clientOrderId and refuses reuse for a different order', async () => {
    const s = demoSetup();
    const req = { clientOrderId: 'k1', symbol: 'DDOG', side: 'BUY' as const, qty: 3 };
    const a = await s.broker.submitOrder(req);
    const b = await s.broker.submitOrder(req);
    assert.deepEqual(a, b);
    assert.equal(s.broker.executions.length, 1);
    await assert.rejects(s.broker.submitOrder({ ...req, qty: 4 }), /different order/);
  });
});

describe('failure recovery', () => {
  it('timeout AFTER accept: no blind resend; reconcile records the broker fill, no double buy', async () => {
    const s = demoSetup({ faults: { timeoutAfterAccept: ['CRWD'] } });
    const res = await s.engine.executeRun('t-after', AGENTS_GET_AUDITED);
    const crwd = leg(res.run, 'CRWD');
    assert.equal(crwd.status, 'UNKNOWN_TIMEOUT');
    assert.equal(crwd.submitAttempts, 1);
    assert.equal(res.summary.status, 'NEEDS_RECONCILIATION');
    assert.deepEqual(res.summary.unresolvedLegs, [crwd.legIndex]);

    const rec = await s.engine.reconcileRun('t-after');
    const after = leg(rec.run, 'CRWD');
    assert.equal(after.status, 'RECONCILED');
    assert.equal(after.resolution, 'FILLED');
    assert.equal(after.filledQty, crwd.qty);
    assert.equal(after.submitAttempts, 1, 'reconciliation did not resend');
    assert.equal(s.broker.executions.filter((id) => id === crwd.clientOrderId).length, 1);
    assert.equal(await held(s.broker, 'CRWD'), crwd.qty);
    assert.equal(rec.summary.status, 'RECONCILED');
  });

  it('timeout BEFORE accept: reconcile finds nothing and resends the same key exactly once', async () => {
    const s = demoSetup({ faults: { timeoutBeforeAccept: ['DDOG'] } });
    const res = await s.engine.executeRun('t-before', AGENTS_GET_AUDITED);
    const ddog = leg(res.run, 'DDOG');
    assert.equal(ddog.status, 'UNKNOWN_TIMEOUT');
    assert.equal(s.broker.executions.includes(ddog.clientOrderId), false);

    const rec = await s.engine.reconcileRun('t-before');
    const after = leg(rec.run, 'DDOG');
    assert.equal(after.resolution, 'FILLED');
    assert.equal(after.clientOrderId, ddog.clientOrderId);
    assert.equal(after.submitAttempts, 2);
    assert.ok(rec.run.auditLog.some((e) => e.event === 'NOT_FOUND_AT_BROKER'));
    assert.equal(await held(s.broker, 'DDOG'), ddog.qty);
    // Reconciling again changes nothing.
    const calls = s.broker.submitLog.length;
    await s.engine.reconcileRun('t-before');
    assert.equal(s.broker.submitLog.length, calls);
  });

  it('partial fill: remainder leg is sized within limits, gets its own idempotent key, and fills', async () => {
    const s = demoSetup({ faults: { partialFillRatio: { NOW: 4_000 } } });
    const res = await s.engine.executeRun('partial', AGENTS_GET_AUDITED);
    const now = leg(res.run, 'NOW');
    assert.equal(now.status, 'PARTIALLY_FILLED');
    assert.equal(now.filledQty, Math.floor((now.qty * 4) / 10));

    const rec = await s.engine.reconcileRun('partial');
    const parent = leg(rec.run, 'NOW', 0);
    const child = leg(rec.run, 'NOW', 1);
    assert.equal(parent.resolution, 'PARTIAL');
    assert.equal(parent.remainderLegIndex, child.legIndex);
    assert.equal(child.parentLegIndex, parent.legIndex);
    assert.equal(child.qty, now.qty - now.filledQty);
    assert.equal(child.clientOrderId, `partial:${child.legIndex}:NOW:BUY:${child.qty}`);
    assert.equal(child.resolution, 'FILLED');
    assert.equal(await held(s.broker, 'NOW'), now.qty);
    assert.ok((await s.broker.getAccount()).cashCents >= rec.run.plan!.reserveCents);
  });

  it('partial fill remainder is trimmed to protect the cash floor', async () => {
    const s = demoSetup({ faults: { partialFillRatio: { NOW: 4_000 } } });
    await s.engine.executeRun('partial-tight', AGENTS_GET_AUDITED);
    // Price jumps before reconciliation: the full remainder would now breach the reserve.
    s.broker.setPrice('NOW', 1_500_00);
    const rec = await s.engine.reconcileRun('partial-tight');
    const child = leg(rec.run, 'NOW', 1);
    assert.ok(child.qty < 14, `remainder trimmed to ${child.qty}`);
    assert.ok((await s.broker.getAccount()).cashCents >= rec.run.plan!.reserveCents);
    assert.ok(rec.run.auditLog.some((e) => e.event === 'REMAINDER_PLANNED' && e.detail!.includes('cash floor')));
  });

  it('partial fill with fillRemainders=false just records the partial outcome', async () => {
    const s = demoSetup({ faults: { partialFillRatio: { NOW: 4_000 } } });
    await s.engine.executeRun('partial-noremainder', AGENTS_GET_AUDITED);
    const rec = await s.engine.reconcileRun('partial-noremainder', { fillRemainders: false });
    assert.equal(rec.run.legs.filter((l) => l.symbol === 'NOW').length, 1);
    assert.equal(leg(rec.run, 'NOW').resolution, 'PARTIAL');
    assert.equal(rec.summary.status, 'RECONCILED');
  });

  it('rate limit: retried with backoff using the same clientOrderId, executed once', async () => {
    const s = demoSetup({ faults: { rateLimitOnce: ['PANW'] } });
    const res = await s.engine.executeRun('rl', AGENTS_GET_AUDITED);
    const panw = leg(res.run, 'PANW');
    assert.equal(panw.status, 'FILLED');
    assert.equal(panw.submitAttempts, 2);
    const sent = s.broker.submitLog.filter((x) => x.clientOrderId === panw.clientOrderId).map((x) => x.outcome);
    assert.deepEqual(sent, ['RATE_LIMITED', 'FILLED']);
    assert.deepEqual(s.sleeps, [100]);
  });

  it('rate limit that never clears: leg FAILED (known not executed), reconciled as NOT_EXECUTED', async () => {
    const clock = new ManualClock(DEMO_EPOCH_MS);
    const broker = new MockBrokerAdapter({ clock, cashCents: DEMO_ACCOUNT.cashCents, positions: DEMO_ACCOUNT.positions, prices: DEMO_PRICES, faults: { rateLimitOnce: ['PANW'] } });
    const { ledger } = demoSetup();
    const engine = new TakeGuardrailsEngine({ broker, ledger, clock, housePolicy: HOUSE_POLICY, maxSubmitAttempts: 1, sleep: async () => {} });
    const res = await engine.executeRun('rl-fail', AGENTS_GET_AUDITED);
    assert.equal(leg(res.run, 'PANW').status, 'FAILED');
    assert.equal(leg(res.run, 'PANW').lastError, 'RATE_LIMITED');
    assert.equal(res.summary.status, 'COMPLETED');
    const rec = await engine.reconcileRun('rl-fail');
    assert.equal(leg(rec.run, 'PANW').resolution, 'NOT_EXECUTED');
  });

  it('permanent reject: rest of the basket still executes and the audit log explains why', async () => {
    const s = demoSetup({ faults: { rejectSymbol: ['DDOG'] } });
    const res = await s.engine.executeRun('reject', AGENTS_GET_AUDITED);
    const ddog = leg(res.run, 'DDOG');
    assert.equal(ddog.status, 'REJECTED');
    assert.equal(ddog.rejectReason, 'SYMBOL_NOT_TRADABLE');
    assert.ok(res.run.legs.filter((l) => l.symbol !== 'DDOG').every((l) => l.status === 'FILLED'));
    assert.ok(res.run.auditLog.some((e) => e.event === 'SUBMITTED->REJECTED' && e.legIndex === ddog.legIndex));
    assert.equal(ddog.submitAttempts, 1, 'a permanent reject is not retried');
  });

  it('a rejected SELL starves the buys: the live cash-floor guard blocks buys instead of breaching the reserve', async () => {
    const s = demoSetup({ faults: { rejectSymbol: ['SPY'] } });
    const res = await s.engine.executeRun('sell-rejected', AGENTS_GET_AUDITED);
    assert.equal(leg(res.run, 'SPY').status, 'REJECTED');
    const guarded = res.run.legs.filter((l) => l.lastError === 'CASH_FLOOR_GUARD');
    assert.ok(guarded.length > 0);
    assert.ok(guarded.every((l) => l.status === 'FAILED' && l.submitAttempts === 0));
    assert.ok((await s.broker.getAccount()).cashCents >= res.run.plan!.reserveCents);
  });

  it('reconcileRun is a true no-op once a run is already RECONCILED', async () => {
    const s = demoSetup({ faults: { timeoutAfterAccept: ['CRWD'] } });
    await s.engine.executeRun('noop-rec', AGENTS_GET_AUDITED);
    const first = await s.engine.reconcileRun('noop-rec');
    assert.equal(first.summary.status, 'RECONCILED');
    const logLen = first.run.auditLog.length;
    const second = await s.engine.reconcileRun('noop-rec');
    assert.equal(second.replayed, true);
    assert.equal(second.run.auditLog.length, logLen, 'already reconciled run does not grow the audit log');
  });

  it('resubmit blocks when a price jump would breach maxRunTurnoverCents', async () => {
    const s = demoSetup({ faults: { timeoutBeforeAccept: ['CRWD'] } });
    await s.engine.executeRun('jump', AGENTS_GET_AUDITED);
    // Jump CRWD price so the refreshed notional pushes total run turnover past the $150k cap.
    s.broker.setPrice('CRWD', 1_000_00);
    const rec = await s.engine.reconcileRun('jump');
    const crwd = leg(rec.run, 'CRWD');
    assert.equal(crwd.status, 'RECONCILED');
    assert.equal(crwd.resolution, 'NOT_EXECUTED');
    assert.equal(crwd.lastError, 'TURNOVER_CAP_EXCEEDED');
  });
});

describe('durable ledger', () => {
  it('survives a crash between write-ahead SUBMITTED and the broker response', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'take-guardrails-'));
    try {
      const path = join(dir, 'ledger.json');
      const s = demoSetup({ ledger: new FileLedger(path) });
      const res = await s.engine.executeRun('crash', AGENTS_GET_AUDITED);
      // Simulate: process died after persisting SUBMITTED for the last leg, before reading the reply.
      const ledger = new FileLedger(path);
      const run = ledger.getRun('crash')!;
      const last = run.legs[run.legs.length - 1]!;
      last.status = 'SUBMITTED';
      last.filledQty = 0;
      run.status = 'EXECUTING';
      ledger.saveRun(run);

      // New process, same broker state, ledger read from disk.
      const engine = new TakeGuardrailsEngine({ broker: s.broker, ledger: new FileLedger(path), clock: s.clock, housePolicy: HOUSE_POLICY });
      const replay = await engine.executeRun('crash', AGENTS_GET_AUDITED);
      assert.equal(replay.replayed, true, 'restart does not re-execute');
      const calls = s.broker.submitLog.length;
      const rec = await engine.reconcileRun('crash');
      assert.equal(rec.summary.status, 'RECONCILED');
      assert.equal(s.broker.submitLog.length, calls, 'the order was found at the broker, not resent');
      assert.equal(rec.run.legs[last.legIndex]!.filledQty, res.run.legs[last.legIndex]!.qty);
      assert.deepEqual(new FileLedger(path).listRunIds(), ['crash']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
