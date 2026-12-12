/**
 * `npm run demo`: five scenarios against the simulated broker. No API keys,
 * no network, same output every time.
 */
import { pathToFileURL } from 'node:url';
import type { RunResult } from './executor.js';
import { AGENTS_GET_AUDITED, RECKLESS_TAKE, demoSetup, type DemoSetup } from './fixtures.js';
import { formatBps, formatCents } from './money.js';
import type { RunRecord, TakeSpec } from './types.js';

type Out = (line: string) => void;

function header(out: Out, n: number, title: string): void {
  out('');
  out('='.repeat(78));
  out(`SCENARIO ${n}: ${title}`);
  out('='.repeat(78));
}

function printTake(out: Out, take: TakeSpec): void {
  out(`take   : ${take.id}`);
  out(`thesis : ${take.thesis}`);
  out(`targets: ${take.targets.map((t) => `${t.symbol} ${formatBps(t.targetWeightBps)}`).join(', ')}, cash ${formatBps(take.cashReserveBps)}`);
}

function printLegs(out: Out, run: RunRecord): void {
  out('  #  side  symbol   qty  filled  status            resolution    clientOrderId');
  for (const l of run.legs) {
    out(
      `  ${String(l.legIndex).padEnd(2)} ${l.side.padEnd(5)} ${l.symbol.padEnd(6)} ${String(l.qty).padStart(5)} ${String(l.filledQty).padStart(7)}  ${l.status.padEnd(17)} ${(l.resolution ?? '-').padEnd(13)} ${l.clientOrderId}`,
    );
  }
}

function printResult(out: Out, label: string, res: RunResult): void {
  const s = res.summary;
  out(`${label}: status=${s.status} replayed=${res.replayed} legs=${s.legCount} filled=${formatCents(s.filledNotionalCents)} next=${s.nextAction}`);
}

function printBroker(out: Out, setup: DemoSetup): void {
  const outcomes = setup.broker.submitLog.map((x) => x.outcome);
  out(`broker : ${setup.broker.submitLog.length} submit calls, ${setup.broker.executions.length} executions` +
    (outcomes.some((o) => o !== 'FILLED') ? ` [${outcomes.join(', ')}]` : ''));
}

function printAudit(out: Out, run: RunRecord, filter: (e: string) => boolean): void {
  for (const e of run.auditLog.filter((a) => filter(a.event))) {
    out(`  audit ${e.legIndex !== undefined ? `leg ${e.legIndex} ` : ''}${e.event}${e.detail ? `  ${e.detail}` : ''}`);
  }
}

export async function runDemo(out: Out = (l) => process.stdout.write(`${l}\n`)): Promise<void> {
  out('take-guardrails demo. Simulated broker (MockBrokerAdapter), illustrative prices, no network.');
  out('Account: $50,000.00 cash + 100 SPY @ $600.00 = $110,000.00 equity.');
  out('House policy: max 25% per name, min 10% cash, deny MO/PM, $50k per order, $150k per run, quotes <= 5s.');

  // 1. Happy path
  {
    const s = demoSetup();
    header(out, 1, 'Happy path rebalance');
    printTake(out, AGENTS_GET_AUDITED);
    const res = await s.engine.executeRun('run-happy', AGENTS_GET_AUDITED);
    const plan = res.run.plan!;
    out(`plan   : equity ${formatCents(plan.equityCents)}, reserve ${formatCents(plan.reserveCents)}, turnover ${formatCents(plan.turnoverCents)}, cash after ${formatCents(plan.projectedCashCents)}`);
    printLegs(out, res.run);
    printResult(out, 'result ', res);
    printBroker(out, s);
    const acct = await s.broker.getAccount();
    out(`account: cash ${formatCents(acct.cashCents)} (floor ${formatCents(plan.reserveCents)}), ${acct.positions.map((p) => `${p.symbol} ${p.qty}`).join(', ')}`);
  }

  // 2. Policy violation
  {
    const s = demoSetup();
    header(out, 2, 'Policy violation, fail-closed (single-name cap + denied sector)');
    printTake(out, RECKLESS_TAKE);
    const res = await s.engine.executeRun('run-reckless', RECKLESS_TAKE);
    out('violations (all reported at once):');
    for (const v of res.run.violations) out(`  - ${v.code.padEnd(29)} ${v.message}`);
    printResult(out, 'result ', res);
    printBroker(out, s);
  }

  // 3. Duplicate request
  {
    const s = demoSetup();
    header(out, 3, 'Duplicate request replay (zero double orders)');
    out('The agent retries execute_rebalance three times with the same runId; two of the calls race.');
    const first = await s.engine.executeRun('run-dup', AGENTS_GET_AUDITED);
    printResult(out, 'call 1 ', first);
    const calls = s.broker.submitLog.length;
    const [second, third] = await Promise.all([
      s.engine.executeRun('run-dup', AGENTS_GET_AUDITED),
      s.engine.executeRun('run-dup', AGENTS_GET_AUDITED),
    ]);
    printResult(out, 'call 2 ', second);
    printResult(out, 'call 3 ', third);
    out(`broker submit calls after call 1: ${calls}, after calls 2+3: ${s.broker.submitLog.length}`);
    printBroker(out, s);
    try {
      await s.engine.executeRun('run-dup', { ...AGENTS_GET_AUDITED, cashReserveBps: 1_500, targets: AGENTS_GET_AUDITED.targets.slice(0, -1).concat({ symbol: 'SPY', targetWeightBps: 1_000 }) });
    } catch (err) {
      out(`same runId, different take -> refused: ${(err as Error).message}`);
    }
  }

  // 4. Timeout after accept
  {
    const s = demoSetup({ faults: { timeoutAfterAccept: ['CRWD'] } });
    header(out, 4, 'Timeout after broker accept -> reconciliation (no double buy)');
    out('Fault: broker fills the CRWD order, then the response is lost on the way back.');
    const res = await s.engine.executeRun('run-timeout', AGENTS_GET_AUDITED);
    printLegs(out, res.run);
    printResult(out, 'execute', res);
    out('A naive retry would buy CRWD twice. Instead: reconcile_run asks the broker by clientOrderId.');
    const rec = await s.engine.reconcileRun('run-timeout');
    printAudit(out, rec.run, (e) => e === 'BROKER_TRUTH' || e === 'UNKNOWN_TIMEOUT->FILLED');
    printLegs(out, rec.run);
    printResult(out, 'reconcile', rec);
    printBroker(out, s);
    const crwd = (await s.broker.getAccount()).positions.find((p) => p.symbol === 'CRWD');
    out(`CRWD held: ${crwd?.qty ?? 0} (planned ${res.run.legs.find((l) => l.symbol === 'CRWD')!.qty})`);
  }

  // 5. Partial fill
  {
    const s = demoSetup({ faults: { partialFillRatio: { NOW: 4_000 } } });
    header(out, 5, 'Partial fill -> remainder reconciliation');
    out('Fault: only 40% of the NOW order fills; the broker cancels the rest.');
    const res = await s.engine.executeRun('run-partial', AGENTS_GET_AUDITED);
    printLegs(out, res.run);
    printResult(out, 'execute', res);
    const rec = await s.engine.reconcileRun('run-partial');
    printAudit(out, rec.run, (e) => e.startsWith('REMAINDER') || e === 'PARTIALLY_FILLED->RECONCILED');
    printLegs(out, rec.run);
    printResult(out, 'reconcile', rec);
    printBroker(out, s);
    const acct = await s.broker.getAccount();
    const now = acct.positions.find((p) => p.symbol === 'NOW');
    out(`NOW held: ${now?.qty ?? 0}; cash ${formatCents(acct.cashCents)} >= floor ${formatCents(rec.run.plan!.reserveCents)}: ${acct.cashCents >= rec.run.plan!.reserveCents}`);
    const again = await s.engine.reconcileRun('run-partial');
    out(`reconcile again: status=${again.summary.status}, broker submit calls still ${s.broker.submitLog.length}`);
  }
  out('');
  out('All five scenarios ran against the simulated broker. See README for what is and is not real.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDemo().catch((err: unknown) => {
    process.stderr.write(`demo failed: ${String(err)}\n`);
    process.exit(1);
  });
}
