import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { AGENTS_GET_AUDITED, RECKLESS_TAKE, demoSetup } from '../src/fixtures.js';
import { McpServer } from '../src/mcp.js';

interface RpcResponse {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: any;
  error?: { code: number; message: string };
}

function client(faults?: Parameters<typeof demoSetup>[0]) {
  const setup = demoSetup(faults);
  const server = new McpServer(setup.engine);
  let id = 0;
  const call = async (method: string, params?: unknown): Promise<RpcResponse> => {
    const out = await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, ...(params === undefined ? {} : { params }) }));
    return JSON.parse(out!) as RpcResponse;
  };
  const tool = async (name: string, args: unknown) => (await call('tools/call', { name, arguments: args })).result;
  return { setup, server, call, tool };
}

async function initialized(faults?: Parameters<typeof demoSetup>[0]) {
  const c = client(faults);
  await c.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.equal(await c.server.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })), null);
  return c;
}

describe('MCP protocol', () => {
  it('initialize negotiates the protocol version and advertises tools', async () => {
    const c = client();
    const res = await c.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.equal(res.result.protocolVersion, '2025-06-18');
    assert.deepEqual(res.result.capabilities, { tools: { listChanged: false } });
    assert.equal(res.result.serverInfo.name, 'take-guardrails');
    const old = await client().call('initialize', { protocolVersion: '1999-01-01' });
    assert.equal(old.result.protocolVersion, '2025-06-18', 'unknown versions get our latest');
  });

  it('tools/list returns the four tools with JSON Schemas', async () => {
    const c = await initialized();
    const res = await c.call('tools/list');
    assert.deepEqual(res.result.tools.map((t: { name: string }) => t.name), ['validate_take', 'plan_rebalance', 'execute_rebalance', 'reconcile_run']);
    for (const t of res.result.tools) assert.equal(t.inputSchema.type, 'object');
  });

  it('JSON-RPC errors: parse error, unknown method, call before initialize, unknown tool', async () => {
    const c = client();
    const parse = JSON.parse((await c.server.handleLine('{not json'))!) as RpcResponse;
    assert.equal(parse.error!.code, -32700);
    assert.equal((await c.call('tools/list')).error!.code, -32600);
    await c.call('initialize', {});
    assert.equal((await c.call('nope')).error!.code, -32601);
    assert.equal((await c.call('tools/call', { name: 'drop_tables', arguments: {} })).error!.code, -32602);
    assert.deepEqual((await c.call('ping')).result, {});
  });
});

describe('MCP tools/call', () => {
  it('validate_take returns every violation and sends nothing', async () => {
    const c = await initialized();
    const r = await c.tool('validate_take', { take: RECKLESS_TAKE });
    assert.equal(r.isError, false);
    assert.equal(r.structuredContent.ok, false);
    assert.deepEqual(r.structuredContent.violations.map((v: { code: string }) => v.code).sort(), ['CASH_RESERVE_BELOW_MIN', 'SINGLE_POSITION_CAP_EXCEEDED', 'SYMBOL_DENIED']);
    assert.equal(JSON.parse(r.content[0].text).ok, false);
    assert.equal(c.setup.broker.submitLog.length, 0);
  });

  it('malformed take is reported as INVALID_INPUT, not a crash', async () => {
    const c = await initialized();
    const r = await c.tool('execute_rebalance', { runId: 'x', take: { id: 'oops', targets: 'all of it' } });
    assert.equal(r.structuredContent.ok, false);
    assert.equal(r.structuredContent.violations[0].code, 'INVALID_INPUT');
    assert.equal(c.setup.broker.submitLog.length, 0);
  });

  it('plan_rebalance returns legs with idempotency keys and sends nothing', async () => {
    const c = await initialized();
    const r = await c.tool('plan_rebalance', { runId: 'p1', take: AGENTS_GET_AUDITED });
    assert.equal(r.structuredContent.ok, true);
    assert.equal(r.structuredContent.plan.legs[0].clientOrderId, 'p1:0:SPY:SELL:73');
    assert.equal(c.setup.broker.submitLog.length, 0);
  });

  it('execute_rebalance -> replay -> reconcile_run end to end, with a lost broker response', async () => {
    const c = await initialized({ faults: { timeoutAfterAccept: ['CRWD'] } });
    const first = await c.tool('execute_rebalance', { runId: 'mcp-run', take: AGENTS_GET_AUDITED });
    assert.equal(first.structuredContent.summary.status, 'NEEDS_RECONCILIATION');
    assert.equal(first.structuredContent.summary.nextAction, 'reconcile_run');
    const calls = c.setup.broker.submitLog.length;

    const replay = await c.tool('execute_rebalance', { runId: 'mcp-run', take: AGENTS_GET_AUDITED });
    assert.equal(replay.structuredContent.replayed, true);
    assert.equal(c.setup.broker.submitLog.length, calls);

    const rec = await c.tool('reconcile_run', { runId: 'mcp-run' });
    assert.equal(rec.structuredContent.summary.status, 'RECONCILED');
    assert.equal(c.setup.broker.executions.length, calls, 'one execution per leg, no double buy');

    const conflict = await c.tool('execute_rebalance', { runId: 'mcp-run', take: { ...AGENTS_GET_AUDITED, thesis: 'other' } });
    assert.equal(conflict.isError, true);
    assert.equal(conflict.structuredContent.error, 'RunConflictError');
    const missing = await c.tool('reconcile_run', { runId: 'nope' });
    assert.equal(missing.isError, true);
  });

  it('stdio transport: a real child process answers newline-delimited JSON-RPC', async () => {
    const entry = fileURLToPath(new URL('../src/mcp.js', import.meta.url));
    const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'inherit'] });
    const lines: string[] = [];
    let buf = '';
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        lines.push(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    const msgs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'execute_rebalance', arguments: { runId: 'stdio-1', take: AGENTS_GET_AUDITED } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'execute_rebalance', arguments: { runId: 'stdio-1', take: AGENTS_GET_AUDITED } } },
    ];
    child.stdin.end(msgs.map((m) => JSON.stringify(m)).join('\n') + '\n');
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    assert.equal(code, 0);
    const res = lines.map((l) => JSON.parse(l) as RpcResponse);
    assert.deepEqual(res.map((r) => r.id), [1, 2, 3, 4], 'one response per request, none for the notification, in order');
    assert.equal(res[1]!.result.tools.length, 4);
    assert.equal(res[2]!.result.structuredContent.summary.status, 'COMPLETED');
    assert.equal(res[3]!.result.structuredContent.replayed, true);
  });

  it('rejects non-object tools/call arguments with INVALID_PARAMS', async () => {
    const server = new McpServer(demoSetup().engine);
    await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }));
    const raw = await server.handleLine(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'validate_take', arguments: ['not-an-object'] } }),
    );
    const parsed = JSON.parse(raw!) as { error?: { code: number } };
    assert.equal(parsed.error?.code, -32602);
  });
});
