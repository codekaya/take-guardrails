/**
 * Minimal MCP server: JSON-RPC 2.0 over stdio, one JSON message per line.
 * Implements initialize, notifications/initialized, ping, tools/list and
 * tools/call. No SDK, no network.
 *
 * Run: `npm run mcp` (after `npm run build`).
 * Env:
 *   TAKE_GUARDRAILS_LEDGER  path to a JSON ledger file (default: in memory)
 *   TAKE_GUARDRAILS_FAULTS  JSON FaultPlan for the mock broker, e.g. {"timeoutAfterAccept":["CRWD"]}
 */
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { MockBrokerAdapter, type FaultPlan } from './broker.js';
import { RunConflictError, RunNotFoundError, TakeGuardrailsEngine, InvalidRunIdError, summarize } from './executor.js';
import { DEMO_ACCOUNT, DEMO_PRICES, HOUSE_POLICY } from './fixtures.js';
import { FileLedger, InMemoryLedger } from './ledger.js';
import { parseTakeSpec } from './policy.js';
import { systemClock, type RunRecord } from './types.js';

export const SERVER_INFO = { name: 'take-guardrails', version: '0.1.0' };
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

type JsonRpcId = string | number | null;
interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

const ERR = { PARSE: -32700, INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601, INVALID_PARAMS: -32602, INTERNAL: -32603 };

const takeSchema = {
  type: 'object',
  required: ['id', 'thesis', 'targets', 'cashReserveBps'],
  properties: {
    id: { type: 'string' },
    thesis: { type: 'string', description: 'Natural-language thesis the targets were derived from.' },
    targets: {
      type: 'array',
      items: {
        type: 'object',
        required: ['symbol', 'targetWeightBps'],
        properties: {
          symbol: { type: 'string', description: 'Upper-case ticker.' },
          targetWeightBps: { type: 'integer', description: 'Target weight in basis points (100 = 1%).' },
        },
      },
    },
    cashReserveBps: { type: 'integer', description: 'Cash to keep, in bps. Targets + reserve must equal 10000.' },
    policy: {
      type: 'object',
      description: 'Optional. Can only tighten the house policy, never loosen it.',
      properties: {
        maxSinglePositionBps: { type: 'integer' },
        minCashReserveBps: { type: 'integer' },
        maxOrderNotionalCents: { type: 'integer' },
        maxRunTurnoverCents: { type: 'integer' },
        maxQuoteAgeMs: { type: 'integer' },
        allowlist: { type: 'array', items: { type: 'string' } },
        denylist: { type: 'array', items: { type: 'string' } },
      },
    },
  },
} as const;

const runIdSchema = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,48}$', description: 'Idempotency key for the whole run.' } as const;

export const TOOLS = [
  {
    name: 'validate_take',
    description: 'Check a take against the policy and the live account. Returns every violation at once. Sends nothing.',
    inputSchema: { type: 'object', required: ['take'], properties: { take: takeSchema, runId: runIdSchema } },
  },
  {
    name: 'plan_rebalance',
    description: 'Compute the SELL/BUY legs and their idempotency keys for a take. Sends nothing.',
    inputSchema: { type: 'object', required: ['take', 'runId'], properties: { take: takeSchema, runId: runIdSchema } },
  },
  {
    name: 'execute_rebalance',
    description:
      'Pass the take through the policy gate and execute it idempotently. Calling again with the same runId returns the stored result and sends no orders.',
    inputSchema: { type: 'object', required: ['take', 'runId'], properties: { take: takeSchema, runId: runIdSchema } },
  },
  {
    name: 'reconcile_run',
    description:
      'Ask the broker what really happened to each leg of a run (timeouts, partial fills), record it, and safely finish remainders.',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: { runId: runIdSchema, fillRemainders: { type: 'boolean', default: true } },
    },
  },
] as const;

class ToolInputError extends Error {
  override name = 'ToolInputError';
}

function slimRun(run: RunRecord) {
  return {
    summary: summarize(run),
    violations: run.violations,
    legs: run.legs.map((l) => ({
      legIndex: l.legIndex,
      side: l.side,
      symbol: l.symbol,
      qty: l.qty,
      filledQty: l.filledQty,
      status: l.status,
      resolution: l.resolution,
      clientOrderId: l.clientOrderId,
      submitAttempts: l.submitAttempts,
      lastError: l.lastError,
      rejectReason: l.rejectReason,
      parentLegIndex: l.parentLegIndex,
    })),
    auditLog: run.auditLog,
  };
}

export class McpServer {
  private initialized = false;

  constructor(private readonly engine: TakeGuardrailsEngine) {}

  /** Handle one line of input. Returns the line to write back, or null for notifications. */
  async handleLine(line: string): Promise<string | null> {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return this.error(null, ERR.PARSE, 'parse error');
    }
    if (Array.isArray(msg)) return this.error(null, ERR.INVALID_REQUEST, 'batches are not supported');
    const req = msg as Partial<JsonRpcRequest>;
    if (typeof req !== 'object' || req === null || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return this.error((req as { id?: JsonRpcId } | null)?.id ?? null, ERR.INVALID_REQUEST, 'invalid request');
    }
    const isNotification = req.id === undefined;
    try {
      const result = await this.dispatch(req.method, req.params);
      return isNotification ? null : JSON.stringify({ jsonrpc: '2.0', id: req.id, result });
    } catch (err) {
      if (isNotification) return null;
      if (err instanceof RpcError) return this.error(req.id ?? null, err.code, err.message);
      return this.error(req.id ?? null, ERR.INTERNAL, (err as Error).message);
    }
  }

  private error(id: JsonRpcId, code: number, message: string): string {
    return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private async dispatch(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        const requested = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
        const protocolVersion =
          typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
        this.initialized = true;
        return {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions:
            'Validate, plan, execute and reconcile portfolio rebalances behind deterministic policy limits. Broker is simulated.',
        };
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return {};
      case 'ping':
        return {};
      case 'tools/list':
        this.requireInit();
        return { tools: TOOLS };
      case 'tools/call': {
        this.requireInit();
        const p = params as { name?: unknown; arguments?: unknown } | undefined;
        if (!p || typeof p.name !== 'string') throw new RpcError(ERR.INVALID_PARAMS, 'tools/call needs a tool name');
        if (!TOOLS.some((t) => t.name === p.name)) throw new RpcError(ERR.INVALID_PARAMS, `unknown tool: ${p.name}`);
        if (p.arguments !== undefined && (typeof p.arguments !== 'object' || p.arguments === null || Array.isArray(p.arguments))) {
          throw new RpcError(ERR.INVALID_PARAMS, 'tools/call arguments must be an object');
        }
        const args = (p.arguments ?? {}) as Record<string, unknown>;
        try {
          const out = await this.callTool(p.name, args);
          return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out, isError: false };
        } catch (err) {
          // Tool-level failures are results with isError, so the agent can read and react to them.
          if (err instanceof ToolInputError || err instanceof RunConflictError || err instanceof RunNotFoundError || err instanceof InvalidRunIdError) {
            const out = { error: err.name, message: err.message };
            return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out, isError: true };
          }
          throw err;
        }
      }
      default:
        throw new RpcError(ERR.METHOD_NOT_FOUND, `method not found: ${method}`);
    }
  }

  private requireInit(): void {
    if (!this.initialized) throw new RpcError(ERR.INVALID_REQUEST, 'server not initialized');
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (name === 'reconcile_run') {
      if (typeof args.runId !== 'string') throw new ToolInputError('runId is required');
      const fillRemainders = args.fillRemainders === undefined ? true : args.fillRemainders === true;
      const res = await this.engine.reconcileRun(args.runId, { fillRemainders });
      return slimRun(res.run);
    }

    const parsed = parseTakeSpec(args.take);
    if (!parsed.ok) {
      // Malformed input is a policy failure too: report it the same way, send nothing.
      return { ok: false, violations: parsed.violations };
    }
    const take = parsed.take;
    const runId = typeof args.runId === 'string' ? args.runId : 'validate-only';

    if (name === 'validate_take') {
      const a = await this.engine.assess(runId, take);
      return { ok: a.ok, violations: a.violations, effectivePolicy: a.effectivePolicy };
    }
    if (typeof args.runId !== 'string') throw new ToolInputError('runId is required');
    if (name === 'plan_rebalance') {
      const a = await this.engine.assess(runId, take);
      return { ok: a.ok, violations: a.violations, effectivePolicy: a.effectivePolicy, plan: a.plan };
    }
    // execute_rebalance
    const res = await this.engine.executeRun(runId, take);
    return { replayed: res.replayed, ...slimRun(res.run) };
  }
}

class RpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

/** Engine wired to the simulated broker, using real wall-clock time. */
export function createDefaultEngine(env: NodeJS.ProcessEnv = process.env): TakeGuardrailsEngine {
  const faults = env.TAKE_GUARDRAILS_FAULTS ? (JSON.parse(env.TAKE_GUARDRAILS_FAULTS) as FaultPlan) : undefined;
  const broker = new MockBrokerAdapter({
    clock: systemClock,
    cashCents: DEMO_ACCOUNT.cashCents,
    positions: DEMO_ACCOUNT.positions,
    prices: DEMO_PRICES,
    ...(faults ? { faults } : {}),
  });
  const ledger = env.TAKE_GUARDRAILS_LEDGER ? new FileLedger(env.TAKE_GUARDRAILS_LEDGER) : new InMemoryLedger();
  return new TakeGuardrailsEngine({ broker, ledger, clock: systemClock, housePolicy: HOUSE_POLICY });
}

export async function runStdio(server: McpServer): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  // Process strictly in order: an execute and its replay must not interleave.
  let queue = Promise.resolve();
  rl.on('line', (line) => {
    if (line.trim() === '') return;
    queue = queue.then(async () => {
      const out = await server.handleLine(line);
      if (out !== null) process.stdout.write(`${out}\n`);
    });
  });
  await new Promise<void>((resolve) => rl.on('close', () => resolve()));
  await queue;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runStdio(new McpServer(createDefaultEngine())).catch((err: unknown) => {
    process.stderr.write(`take-guardrails MCP server crashed: ${String(err)}\n`);
    process.exit(1);
  });
}
