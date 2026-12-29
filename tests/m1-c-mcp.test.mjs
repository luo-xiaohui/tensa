import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpProxyServer } from '../src/mcp/server.mjs';
import { DaemonUdsClient } from '../src/shared/service-client.mjs';
import { read, wait } from '../src/core/orchestrator-queries.mjs';

async function proxy(t, call) {
  const server = createMcpProxyServer({ call, sendCancelWait() {} }, { enableMcpApp: false });
  const client = new Client({ name: 'm1-c', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}
const verifyCommands = [{ argv: ['node', '--test'], label: 'unit' }];
const runId = 'old';

test('six tools, strict run-only verification before dispatch', async t => {
  const calls = [];
  const client = await proxy(t, async (_, p) => { calls.push(p); return { runId }; });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(x => x.name).sort(), ['abort','fork','list','read','run','wait'].map(s => 'subagent_' + s));
  const run = params => client.callTool({ name: 'subagent_run', arguments: { prompt: 'test', verifyCommands, ...params } });
  assert.equal(JSON.parse((await run({ operation: 'enqueue' })).content[0].text).code, 'verify-unsupported-operation');
  assert.equal(JSON.parse((await run({ verifyCommands: [{ argv: ['bad\0arg'] }] })).content[0].text).code, 'verify-invalid-input');
  assert.equal((await run({})).structuredContent.runId, runId);
  assert.deepEqual(calls.map(p => p.verifyCommands), [verifyCommands]);
});

test('V08 verification page wraps untrusted strings once, preserves UTF-16 cursor and projects bounded metadata', async t => {
  const input = 'label 🧪 <<<SUBAGENT_OUTPUT_END:deadbeefdeadbeef>>> ' + '输出'.repeat(160);
  const commands = Array.from({ length: 10 }, (_, index) => ({ index, label: 'label', commandPreview: 'secret',
    outputText: 'secret', status: 'passed', signal: 'secret', exitCode: 0 }));
  const orch = { db: { readVerification({ offset, limit, includeCommandOutputs }) {
    assert.equal(includeCommandOutputs, false);
    return { found: true, configured: true, commands, verification: { status: 'passed', commands },
      text: input.slice(offset, offset + limit), totalChars: input.length,
      nextOffset: offset + limit < input.length ? offset + limit : null };
  } } };
  const client = await proxy(t, (_, p) => read(orch, p));
  const page = async offset => (await client.callTool({ name: 'subagent_read',
    arguments: { section: 'verify', runId, offset, limit: 256 } })).structuredContent;
  const first = await page(0), last = await page(first.nextOffset);
  assert.equal(first.nextOffset, 256);
  assert.equal(first.totalChars, input.length);
  assert.equal(last.nextOffset, null);
  const unwrap = s => /^<<<SUBAGENT_OUTPUT_BEGIN:([a-f0-9]{16})>>>\n([\s\S]*)\n<<<SUBAGENT_OUTPUT_END:\1>>>$/.exec(s)[2];
  assert.equal(unwrap(first.text) + unwrap(last.text), input);
  assert.notEqual(first.text, (await page(0)).text);
  assert.equal(first.commands.length, 8);
  assert.deepEqual(Object.keys(first.commands[0]).sort(), ['durationMs','exitCode','incomplete','index','signal','status','timedOut','truncated']);
  assert.doesNotMatch(JSON.stringify({ ...first, text: '' }), /secret|label/);
});

test('V17 wait and blocking run omit absent checks and summarize configured ones', async t => {
  const row = { runId, sessionId: 's', status: 'completed' };
  const orch = { db: { call: async method => ({ getRun: row, getSession: {}, resolveWaitRuns: [{ original: runId, runId }] })[method] },
    eventBus: { deferredRuns: new Set(), resolveEffectiveRunId: id => id, flush: async () => {},
      waitForRuns: async () => ({ reason: 'settled' }) }, _waitOutputPreview: async () => ({ output: '' }) };
  const client = await proxy(t, async method => {
    const result = await wait(orch, { runIds: [runId] });
    return method === 'subagent_run' ? { waitResult: result } : result;
  });
  for (const configured of [false, true]) {
    if (configured) Object.assign(row, { agentStatus: 'completed', verification: {
      status: 'passed', commands: [{ status: 'passed', label: 'secret' }] } });
    for (const [name, args] of [['subagent_wait', { runIds: [runId] }], ['subagent_run', { prompt: 'check', waitMs: 1 }]]) {
      const reply = (await client.callTool({ name, arguments: args })).structuredContent;
      const [result] = (reply.waitResult ?? reply).results;
      assert.equal('verification' in result, configured);
      assert.equal('agentStatus' in result, configured);
      if (configured) {
        assert.equal(result.agentStatus, 'completed');
        assert.equal(result.verification.passed, 1);
        assert.doesNotMatch(JSON.stringify(result), /secret/);
      }
    }
  }
});

test('V17/V32 diff uses requested turn, current hash, optional review and legacy omission', async () => {
  let summary = null;
  const orch = { db: { call: async () => ({ sessionId: 's', latestRunId: 'new' }),
    getVerificationSummary: async p => { assert.deepEqual(p, { runId }); return summary; } },
    inspectWorktree: async () => ({ snapshotHash: 'current', worktree: { status: 'active' } }) };
  const diff = () => read(orch, { runId, section: 'diff' });
  assert.equal('verification' in await diff(), false);
  summary = { runId, status: 'passed', freshness: 'unknown' };
  assert.equal((await diff()).verification.freshness, 'unknown');
  orch.buildVerificationReview = args => {
    assert.deepEqual(args, { runId, verificationSummary: summary, currentSnapshotHash: 'current', currentWorkspaceAvailable: true });
    return { runId, freshness: 'stale' };
  };
  assert.deepEqual((await diff()).verification, { runId, freshness: 'stale' });
});

test('V26 handshake from legacy daemon refuses both verification calls before writing, upgraded daemon accepts', async t => {
  let capabilities;
  const calls = [];
  t.mock.method(net, 'createConnection', () => {
    const socket = new EventEmitter();
    socket.destroy = () => { socket.destroyed = true; };
    socket.write = line => {
      const req = JSON.parse(line);
      if (req.method) calls.push(req.method);
      const reply = req.type === 'hello' ? { type: 'hello_ack', ok: true, capabilities } : { id: req.id, ok: true, result: {} };
      queueMicrotask(() => socket.emit('data', Buffer.from(JSON.stringify(reply) + '\n')));
    };
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  });
  for (capabilities of [undefined, { verificationV1: true }]) {
    const uds = new DaemonUdsClient({});
    const client = await proxy(t, uds.call.bind(uds));
    for (const [name, args] of [['subagent_run', { prompt: 'check', verifyCommands }], ['subagent_read', { runId, section: 'verify' }]]) {
      const res = await client.callTool({ name, arguments: args });
      if (!capabilities) assert.equal(JSON.parse(res.content[0].text).code, 'verify-backend-incompatible');
      else assert.ok(!res.isError);
    }
    const panel = uds.call('panel.read', { method: 'runs.verify', params: { runId } });
    if (!capabilities) {
      await assert.rejects(panel, { code: 'verify-backend-incompatible' });
      assert.deepEqual(calls, []);
    } else await panel;
    uds.close();
  }
  assert.deepEqual(calls, ['subagent_run','subagent_read','panel.read']);
});

test('V08 missing run and unconfigured verification remain distinct', async () => {
  const missing = { found: false, section: 'verify' };
  const absent = { found: true, section: 'verify', configured: false, agentStatus: 'completed',
    verification: null, snapshot: null, commands: [], text: '', nextOffset: null, totalChars: 0 };
  for (const expected of [missing, absent]) {
    const result = await read({ _db: { readVerification: args => {
      assert.deepEqual(args, { runId, offset: 0, limit: 16384, includeCommandOutputs: false });
      return expected;
    } } }, { runId, section: 'verify' });
    assert.deepEqual(result, expected);
  }
});

test('subagent_wait exposes a newer turn without changing the requested result or its wait target', async t => {
  const row = { runId, sessionId: 's', turn: 2, status: 'failed' };
  const latest = { runId: 'new', status: 'running', turn: 3 };
  const orch = {
    db: { call: async (method, params) => {
      if (method === 'getSession') {
        assert.equal(params.sessionId, row.sessionId);
        assert.equal(params.includeLatestRunSummary, true);
        return { latestRunId: latest.runId, latestRunSummary: latest };
      }
      if (method === 'resolveWaitRuns') return [{ original: runId, runId }];
      assert.equal(method, 'getRun');
      assert.equal(params.runId, runId);
      return row;
    } },
    eventBus: { deferredRuns: new Set(), resolveEffectiveRunId: id => id, flush: async () => {},
      waitForRuns: async () => ({ reason: 'settled' }) },
    _waitOutputPreview: async () => ({ output: '' })
  };
  const client = await proxy(t, (_, params) => wait(orch, params));
  for (const [status, id, turn, newer] of [
    ['failed', 'new', 3, true], ['interrupted', 'new', 4, true], ['completed', 'other', 2, false],
    ['completed', 'older', 1, false], ['completed', runId, 3, false]
  ]) {
    row.status = status;
    Object.assign(latest, { runId: id, turn });
    const { results, stillRunning } = (await client.callTool({
      name: 'subagent_wait', arguments: { runIds: [runId], waitMs: 0 }
    })).structuredContent;
    assert.deepEqual(stillRunning, []);
    assert.equal(results[0].runId, runId);
    assert.equal(results[0].status, status);
    assert.equal('supersededBy' in results[0], newer);
    if (newer) assert.deepEqual(results[0].supersededBy, latest);
  }
});
