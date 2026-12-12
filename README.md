# take-guardrails

An agent turns a thesis ("agents get audited") into target weights. This repo is the layer between that agent and a brokerage account. It does three jobs:

1. **Policy gate.** Deterministic, fail-closed limits that every take and every order must pass before anything is sent.
2. **Idempotent execution.** A run executes at most once, however many times the agent (or a retry loop) asks.
3. **Safe recovery.** When the broker times out, rate-limits, partially fills or rejects, the system finds out what really happened before doing anything else.

All of it is exposed as an MCP server (JSON-RPC 2.0 over stdio, no SDK) and runs with zero API keys.

> **What is simulated:** there is no real brokerage integration. Orders go to `MockBrokerAdapter`, an in-memory account that fills at fixed, illustrative prices and fails in scripted, repeatable ways. The policy engine, planner, state machine, ledger, reconciliation logic and MCP server are the real code; the broker on the other side is a test double behind a four-method `BrokerAdapter` interface.

```
npm install
npm test        # 46 tests, node:test, no network
npm run demo    # five scenarios, same output every run
```

Requires Node 24. Runtime dependencies: none. Dev dependencies: `typescript`, `@types/node`.

## Flow

```
 agent (LLM) ──MCP stdio──▶ validate_take / plan_rebalance / execute_rebalance / reconcile_run
                                     │
                                     ▼
          ┌──────────────── TakeGuardrailsEngine ─────────────────┐
          │                                                        │
 take ──▶ │ parseTakeSpec ─▶ mergePolicy(house, take)  (tighten only)
          │        │                                               │
          │        ▼                                               │
          │ validateTake ──✗──▶ BLOCKED (all violations, 0 orders) │
          │        │ ✓                                             │
          │        ▼                                               │
          │ getAccount + getQuotes ─▶ planRebalance                │
          │   (int cents/bps, sells first, cash floor, clientOrderIds)
          │        │                                               │
          │        ▼                                               │
          │ validatePlan ──✗──▶ BLOCKED                            │
          │        │ ✓                                             │
          │        ▼                                               │
          │ for each leg:  ledger: SUBMITTED  (write-ahead)        │
          │                live cash-floor check (buys)            │
          │                submitOrder(clientOrderId) ──▶ broker   │
          │                  ok        → FILLED / PARTIALLY_FILLED / REJECTED
          │                  429       → retry, same clientOrderId │
          │                  timeout   → UNKNOWN_TIMEOUT (never "not sent")
          │                                                        │
          │ reconcile_run: getOrderByClientId for every open leg   │
          │   found     → broker's answer is recorded as truth     │
          │   not found → resend same clientOrderId (fresh quote)  │
          │   partial   → new remainder leg, sized inside limits   │
          └──────────────────────────┬─────────────────────────────┘
                                     ▼
                     ExecutionLedger (memory or JSON file) + auditLog
```

Leg state machine (illegal transitions throw):

```
PLANNED ─▶ SUBMITTED ─▶ FILLED | PARTIALLY_FILLED | REJECTED | FAILED | UNKNOWN_TIMEOUT ─▶ RECONCILED
                 ▲                                                          │
                 └──────── resend, only after the broker says "not found" ──┘
```

## Design decisions

**Integer cents and basis points, never floats.** `0.1 + 0.2 !== 0.3`, and a portfolio split into float percentages drifts by fractions of a cent per leg. Here weights are integer bps that must sum to exactly 10,000 (a take with `2000.5` bps is rejected, not rounded), money is integer cents, and `amount × bps` is computed with `BigInt` so even nine-figure balances cannot lose precision. Target sizes round down; the cash reserve rounds up, so the floor is never under-reserved.

**Fail-closed.** The gate reports every violation in one pass (`WEIGHT_SUM_MISMATCH`, `SINGLE_POSITION_CAP_EXCEEDED`, `CASH_RESERVE_BELOW_MIN`, `SYMBOL_DENIED`, `SYMBOL_NOT_ALLOWED`, `NEGATIVE_OR_ZERO_TARGET`, `ORDER_NOTIONAL_CAP_EXCEEDED`, `TURNOVER_CAP_EXCEEDED`, `STALE_QUOTE`, `MISSING_QUOTE`, `CASH_FLOOR_BREACH`, ...) so the agent can fix everything at once. Any violation, malformed input, missing price, or broker error while checking means no order is sent. Selling a denylisted holding is allowed; buying one is not.

**The agent cannot loosen its own limits.** The server holds a house policy. A take may carry its own policy, but it is merged by taking the stricter value of every field: minimum caps, maximum reserve, union of denylists, intersection of allowlists.

**`clientOrderId` is the idempotency key, end to end.** Each leg gets `runId:legIndex:symbol:side:qty`. The same run always produces the same keys, retries reuse them, and a broker that honours client order IDs will not execute a key twice, even if our own bookkeeping is wrong.

**A timeout is "unknown", not "failed".** The most expensive bug in order execution is retrying an order that was in fact filled. After a timeout the leg becomes `UNKNOWN_TIMEOUT` and is not resent. `reconcile_run` asks the broker `getOrderByClientId` first: if the order exists, its fill is recorded; only if the broker has never seen it is the same key sent again, after a fresh quote check. Errors the executor cannot classify are treated the same way.

**Write-ahead ledger.** A leg is saved as `SUBMITTED` before the broker call, so after a crash every order that might exist is visible and gets reconciled instead of resent. `FileLedger` writes atomically (temp file + rename).

**Duplicate runs.** Calling `execute_rebalance` again with the same `runId` returns the stored record and makes zero broker calls; concurrent duplicates are serialised per `runId`. Reusing a `runId` for a different take is refused. A run that was `BLOCKED` sent nothing, so it can be re-evaluated under the same `runId` (useful when the only problem was a stale quote).

**Partial fills.** The filled part is recorded. Reconciliation then plans a remainder leg with its own deterministic key, re-checked against a fresh quote, the order cap, the remaining run turnover and the live cash floor, and trimmed if needed. Depth is capped so a broker that keeps partially filling cannot loop forever.

**Rejections and rate limits.** A rate limit is retried with exponential backoff (honouring `retryAfterMs`) on the same key. A permanent reject is recorded with its reason and does not stop the other legs; if a rejected sell leaves buys unfunded, the live cash-floor check blocks those buys instead of dipping into the reserve.

## Demo

`npm run demo` runs five scenarios on a $110,000 account ($50k cash + 100 SPY):

| # | Scenario | What you should see |
|---|----------|---------------------|
| 1 | Happy path | 1 sell + 4 buys, all filled once, cash ends above the 10% floor |
| 2 | Reckless take (35% in one name, a denylisted ticker, 5% cash) | 3 violations reported together, `BLOCKED`, 0 broker calls |
| 3 | Same `runId` sent three times, two of them concurrently | 5 broker calls total; calls 2 and 3 are replays; a different take under the same id is refused |
| 4 | Broker fills CRWD, response is lost | Leg `UNKNOWN_TIMEOUT`; reconcile finds the fill; CRWD held = 48, not 96 |
| 5 | Only 40% of NOW fills | Reconcile buys the remaining 14 under a new key; a second reconcile sends nothing |

## MCP

```
npm run build
npm run mcp        # node dist/src/mcp.js, speaks newline-delimited JSON-RPC on stdin/stdout
```

Register it with an MCP client, for example Claude Code:

```
claude mcp add take-guardrails -- node /absolute/path/to/take-guardrails/dist/src/mcp.js
```

Tools:

| Tool | Sends orders? | Purpose |
|------|---------------|---------|
| `validate_take` | no | All policy violations for a take against the live account |
| `plan_rebalance` | no | Legs, sizes and `clientOrderId`s |
| `execute_rebalance` | yes | Gate, then idempotent execution; replay-safe per `runId` |
| `reconcile_run` | only safe resends/remainders | Resolve timeouts and partial fills against the broker |

Raw session:

```
$ printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"sh","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"validate_take","arguments":{"take":{"id":"t","thesis":"x","targets":[{"symbol":"CRWD","targetWeightBps":9000}],"cashReserveBps":1000}}}}' \
  | node dist/src/mcp.js
```

The second response contains `"ok": false` with `SINGLE_POSITION_CAP_EXCEEDED`. Tool results carry both a text block and `structuredContent`; domain errors (unknown run, `runId` conflict) come back as `isError: true` results the agent can read.

Environment variables: `TAKE_GUARDRAILS_LEDGER=/path/ledger.json` for a durable ledger; `TAKE_GUARDRAILS_FAULTS='{"timeoutAfterAccept":["CRWD"]}'` to inject mock-broker faults (`timeoutAfterAccept`, `timeoutBeforeAccept`, `partialFillRatio`, `rejectSymbol`, `rateLimitOnce`, `staleQuoteMs`).

## Layout

```
src/types.ts      domain types, leg/run states, clocks
src/money.ts      integer cents/bps arithmetic (BigInt), fingerprints
src/policy.ts     validateTake, validatePlan, validateTakeAndPlan, mergePolicy, parseTakeSpec
src/planner.ts    planRebalance, clientOrderId
src/broker.ts     BrokerAdapter interface, MockBrokerAdapter with fault injection
src/ledger.ts     InMemoryLedger, FileLedger
src/executor.ts   TakeGuardrailsEngine: executeRun, reconcileRun, state machine, audit log
src/mcp.ts        stdio JSON-RPC MCP server
src/demo.ts       npm run demo
test/             node:test suites (policy, planner, executor, MCP incl. a real stdio child process, demo)
```

## What a production version would still need

Honest list of what is out of scope here:

- **A real adapter.** Implementing `BrokerAdapter` for a real broker means mapping its order states, its client-order-ID rules (some reject a duplicate ID instead of returning the original order, and dedupe windows are finite), and its asynchronous fills (webhooks or polling; the mock fills synchronously).
- **Price risk between quote and fill.** Orders are market orders sized at the quoted price. A real system would use limit orders or a price band so a fill cannot move cash past the floor.
- **Fractional shares, lot sizes, trading hours, settlement (T+1), fees and taxes** are not modelled.
- **Concurrency across processes.** The per-run lock is in-process and `FileLedger` is single-writer. Multiple workers need a database with transactional compare-and-set on run state.
- **Auth, rate limiting and tenancy** on the MCP server, and storage of the audit log somewhere append-only.
