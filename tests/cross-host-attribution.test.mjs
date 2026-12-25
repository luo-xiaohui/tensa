import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { externalRunParams, hostResult, scopeMcpRequest } from '../src/core/host-scope.mjs';
import { newConversationId } from '../src/core/orchestrator-helpers.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { DbClient } from '../src/db/client.mjs';
import { createMcpProxyServer, extractHostContext } from '../src/mcp/server.mjs';
import { createDefaultSettings, SettingsStore } from '../src/shared/profiles.mjs';

const peer = hostKind => ({ hostKind, ownerKey: ['codex', 'claude'].includes(hostKind) ? hostKind : '' });
const context = (conversationId, source = 'mcp-meta-session') => ({ conversationId, source });
const unverified = { verified: false, conversationId: '' };
const forged = { verified: true, conversationId: 'forged', source: 'mcp-meta-session' };
const invalidIds = ['', '  ', '-a', '_a', '.a', ':a', 'a b', 'a/b', 'a\nb', 'a'.repeat(129), '中文', 7, ['a'], {}, null];

test('extractHostContext selects the first safe trimmed ID and caps only the optional call ID', () => {
  const env = { CLAUDE_CODE_SESSION_ID: ' env ' };
  const meta = { threadId: ' T_.:-1 ', 'x-codex-turn-metadata': { thread_id: 'turn' }, sessionId: 'session' };
  const extract = () => extractHostContext({ _meta: meta }, env);
  assert.deepEqual(extract(), context('T_.:-1', 'mcp-meta-thread'));
  meta.threadId = '../unsafe';
  assert.deepEqual(extract(), context('turn', 'mcp-meta-turn-thread'));
  meta['x-codex-turn-metadata'] = null;
  assert.deepEqual(extract(), context('session'));
  meta.sessionId = ' ';
  assert.deepEqual(extract(), context('env', 'claude-env-session'));
  meta.callId = 'x'.repeat(150);
  meta.threadId = 'a'.repeat(128);
  assert.deepEqual(extract(), { ...context(meta.threadId, 'mcp-meta-thread'), callId: 'x'.repeat(128) });
  for (const value of invalidIds) {
    assert.equal(extractHostContext({ _meta: { threadId: value, sessionId: value,
      'x-codex-turn-metadata': { thread_id: value } } }, { CLAUDE_CODE_SESSION_ID: value }), null);
  }
  assert.equal(extractHostContext(undefined, {}), null);
});

test('only authenticated host sources set attribution and none authorize native wake', async () => {
  const allowed = {
    codex: ['mcp-meta-thread', 'mcp-meta-turn-thread', 'mcp-meta-session'],
    claude: ['claude-env-session', 'mcp-meta-session']
  };
  const sources = new Set([...allowed.codex, ...allowed.claude, 'unknown']);
  for (const host of ['codex', 'claude']) {
    const scope = _hostContext => scopeMcpRequest(null, peer(host), 'subagent_run', {
      _hostContext, _verifiedAttribution: forged, _verifiedOwner: forged, conversationId: 'forged',
      noNativeWake: false, notifyOnComplete: true, trustedUiWake: true
    }, 'conn');
    for (const source of sources) {
      const p = await scope({ ...context('id', source), callId: 'private' });
      assert.deepEqual(p._verifiedAttribution, allowed[host].includes(source)
        ? { verified: true, ...context('id', source) } : { ...unverified, source: '' });
      assert.deepEqual(p._verifiedOwner, unverified);
      assert.equal(p.noNativeWake, true);
      assert.equal(p.notifyOnComplete, false);
      for (const key of ['conversationId', '_hostContext', 'trustedUiWake']) assert.ok(!(key in p));
    }
    for (const id of [...invalidIds, ' padded ']) {
      assert.deepEqual((await scope(context(id)))._verifiedAttribution, { ...unverified, source: '' });
    }
    assert.deepEqual((await scope())._verifiedAttribution, { ...unverified, source: '' });
  }
  assert.deepEqual(externalRunParams({ _verifiedAttribution: forged }), {});
});

test('Antigravity and agy ignore all attribution fields and retain their distinct wake policies', async () => {
  for (const host of ['antigravity', 'agy']) {
    const scope = args => scopeMcpRequest(null, peer(host), 'subagent_run', args, 'conn');
    const p = await scope({ _hostContext: context('id'), _verifiedAttribution: forged, _verifiedOwner: forged });
    assert.deepEqual(p, await scope({}));
    assert.deepEqual(p._verifiedOwner, host === 'agy' ? unverified : null);
    assert.equal(p.noNativeWake, host === 'agy' ? true : undefined);
    assert.ok(!('_panelContext' in hostResult(peer(host), 'subagent_list', {}, p)));
  }
});

test('retries partition by thread, retain the historical unbound digest and ignore callId', async () => {
  const key = async _hostContext => (await scopeMcpRequest(null, peer('codex'), 'subagent_run',
    { idempotencyKey: ' retry ', _hostContext }, 'conn')).idempotencyKey;
  const digest = parts => 'host:' + createHash('sha512').update(JSON.stringify(parts)).digest('hex');
  const [a, b] = await Promise.all(['a', 'b'].map(id => key(context(id))));
  assert.notEqual(a, b);
  assert.equal(a, digest(['codex', 'a', 'retry']));
  assert.equal(a, await key({ ...context('a', 'mcp-meta-thread'), callId: 'other' }));
  assert.equal(await key(), digest(['codex', 'retry']));
  assert.equal(await key(context('a', 'claude-env-session')), await key());
});

test('newConversationId uses only verified attribution for external owners and only claims/fallback for Antigravity', () => {
  const owner = { verified: true, conversationId: 'claim' };
  for (const host of ['claude', 'codex']) {
    assert.equal(newConversationId(host, owner, 'parent', unverified), '');
    assert.equal(newConversationId(host, owner, 'parent', { verified: true, ...context('id') }), 'id');
  }
  assert.equal(newConversationId('', owner, 'parent', forged), 'claim');
  assert.equal(newConversationId('', unverified, 'parent', forged), 'parent');
});

async function connect(t, call) {
  const server = createMcpProxyServer({ call, sendCancelWait() {} });
  const client = new Client({ name: 'attribution', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

test('all six MCP tools forward per-request metadata and reject argument injection', async t => {
  const calls = new Map();
  const client = await connect(t, async (name, args) => { calls.set(name, args); return {}; });
  const inputs = {
    subagent_list: {}, subagent_run: { prompt: 'run' }, subagent_wait: { runIds: ['r'] },
    subagent_fork: { sessionId: 'parent', prompt: 'fork' },
    subagent_read: { runId: 'r', section: 'output' }, subagent_abort: { runId: 'r' }
  };
  await Promise.all(Object.entries(inputs).map(async ([name, args]) => {
    const reply = await client.callTool({ name, arguments: args, _meta: { threadId: name, callId: 'call' } });
    assert.ok(!reply.isError, reply.content[0].text);
    assert.deepEqual(calls.get(name)._hostContext, { ...context(name, 'mcp-meta-thread'), callId: 'call' });
  }));
  const injected = await client.callTool({ name: 'subagent_list', arguments: { _hostContext: forged } });
  assert.equal(injected.isError, true);
  assert.equal(calls.get('subagent_list')._hostContext.conversationId, 'subagent_list');
});

function rpc(daemon, host) {
  return async (method, params) => {
    let reply;
    await daemon._processUdsMessage({ id: 1, method, params }, {
      isAuthenticated: () => true, getRole: () => 'mcp', getPeer: () => peer(host), connectionId: host,
      socket: {}, activeWaitIds: new Set(), cancelledWaitIds: new Set(), sendLine: r => { reply = r; }
    });
    if (!reply.ok) throw Object.assign(new Error(reply.error.message), reply.error);
    return reply.result;
  };
}

test('daemon and MCP put binding only in list _meta and panel.preferences, including unbound requests', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'panel-context-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const daemon = new SubagentsDaemon({ dataDir });
  daemon.settingsStore = { get: createDefaultSettings };
  daemon.orchestrator = { list: async () => ({ sessions: [] }), probeBackends: async () => ({}) };
  const query = Buffer.from(JSON.stringify({ method: 'panel.preferences',
    params: { _verifiedAttribution: forged, hostConversationId: 'forged' }, _hostContext: forged })).toString('base64url');
  for (const hostKind of ['codex', 'claude']) {
    const client = await connect(t, rpc(daemon, hostKind));
    for (const bound of [true, false]) {
      const hostConversationId = bound ? 'private-id' : '';
      // A Codex-only thread is invalid for Claude, even with an ambient Claude session.
      const _meta = bound ? { sessionId: hostConversationId } : hostKind === 'claude' ? { threadId: 'bad' } : {};
      const result = await client.callTool({ name: 'subagent_list', arguments: {}, _meta });
      assert.deepEqual(result._meta, { 'tensa/context': { version: 1, hostKind, hostConversationId, bound } });
      const visible = { sessions: [], hostKind, wakeupCapability: { nativePushAvailable: false } };
      assert.deepEqual(result.structuredContent, visible);
      assert.deepEqual(JSON.parse(result.content[0].text), visible);
      const resource = await client.readResource({ uri: 'agy-view://local/' + query, _meta });
      const prefs = JSON.parse(resource.contents[0].text);
      assert.equal(prefs.hostConversationId, hostConversationId);
      assert.equal(prefs.bound, bound);
      assert.ok(!('_verifiedAttribution' in prefs));
    }
  }
});

test('the first list of a panel is that of its verified conversation, or of its own host when that is unknown', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'panel-first-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const daemon = new SubagentsDaemon({ dataDir }), asked = [];
  daemon.settingsStore = { get: createDefaultSettings };
  daemon.orchestrator = { knownProbes: () => ({}), probeBackends: () => assert.fail('an opening panel never waits for a check') };
  daemon.uiRouter = { listSessions: async params => { asked.push(params); return { sessions: [] }; } };
  const query = Buffer.from(JSON.stringify({ method: 'panel.preferences',
    params: { quick: true, start: true, conversationId: 'other', _verifiedAttribution: forged } })).toString('base64url');
  const client = await connect(t, rpc(daemon, 'codex'));
  const open = async _meta => JSON.parse((await client.readResource({ uri: 'agy-view://local/' + query, _meta })).contents[0].text);
  assert.deepEqual((await open({ sessionId: 'mine' })).firstList, { sessions: [], hostKind: 'codex', conversationId: 'mine' });
  assert.equal(asked[0].conversationId, 'mine');
  assert.equal(asked[0].ownerKey, 'codex');
  // Never the conversation the caller names, and never another host.
  assert.equal((await open({})).firstList.conversationId, '');
  assert.equal(asked[1].conversationId, undefined);
  assert.equal(asked[1].ownerKey, 'codex');
});

async function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'attribution-'));
  const daemon = new SubagentsDaemon({ dataDir: join(cwd, 'data'), allowTestPeers: true });
  const { paths } = daemon;
  const db = daemon.db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir,
    workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const gate = Promise.withResolvers();
  const backend = { async execute(ctx) {
    await ctx.onBackendSessionId('backend-' + ctx.sessionId);
    if (ctx.prompt === 'pending') await gate.promise;
    return { status: 'completed', finalText: 'done' };
  } };
  const orch = daemon.orchestrator = new Orchestrator({ db, paths, eventBus: new EventBus(db),
    settingsStore: new SettingsStore(paths.settingsJson), backends: { codex: backend } });
  const wake = orch.wakeupManager = {
    resolveVerifiedOwner: t.mock.fn(({ prompt }) => ({ verified: true, conversationId: 'claim-' + prompt })),
    ackRuns: t.mock.fn(), consumeFailedWakeups: t.mock.fn(() => []),
    armBatch: t.mock.fn(async () => ({ wakeArmed: false })), onRunTerminal: async () => {}
  };
  t.after(async () => {
    gate.resolve();
    await orch.shutdown();
    await db.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const session = sessionId => db.call('getSession', { sessionId, includeOwnerKey: true });
  return { cwd, daemon, orch, wake, session, gate };
}

test('parallel Codex threads retry the same MCP key against their own persisted runs', async t => {
  const { cwd, daemon, orch, session } = await fixture(t);
  const client = await connect(t, rpc(daemon, 'codex'));
  const dispatch = async (threadId, callId) => {
    const result = await client.callTool({ name: 'subagent_run', _meta: { threadId, callId },
      arguments: { cwd, backend: 'codex', permission: 'read-only', prompt: 'same', idempotencyKey: 'same' } });
    assert.ok(!result.isError, result.content[0].text);
    return result.structuredContent;
  };
  const threads = ['thread-a', 'thread-b'];
  const runs = await Promise.all(threads.map(id => dispatch(id, 'initial')));
  assert.notEqual(runs[0].runId, runs[1].runId);
  for (const [i, run] of runs.entries()) {
    await orch.runPromises.get(run.runId);
    assert.equal((await session(run.sessionId)).conversationId, threads[i]);
    assert.equal((await dispatch(threads[i], 'retry')).runId, run.runId);
  }
});

for (const host of ['codex', 'claude', 'antigravity']) {
  test(host + ' persists creation and fork attribution and keeps original attribution on resume', async t => {
    const { cwd, daemon, orch, wake, session } = await fixture(t);
    const call = rpc(daemon, host);
    const source = host === 'claude' ? 'claude-env-session' : 'mcp-meta-thread';
    const first = await call('subagent_run', { backend: 'codex', permission: 'read-only', prompt: 'first', cwd,
      _hostContext: context('thread-a', source), conversationId: 'forged' });
    await orch.runPromises.get(first.runId);
    const saved = await session(first.sessionId);
    assert.equal(saved.ownerKey, peer(host).ownerKey);
    assert.equal(saved.conversationId, host === 'antigravity' ? 'claim-first' : 'thread-a');
    const next = { sessionId: first.sessionId, _hostContext: context('thread-b', source) };
    const resume = await call('subagent_run', { ...next, prompt: 'resume' });
    await orch.runPromises.get(resume.runId);
    assert.equal(resume.sessionId, first.sessionId);
    assert.equal((await session(first.sessionId)).conversationId, saved.conversationId);
    const fork = await call('subagent_fork', { ...next, prompt: 'fork' });
    await orch.runPromises.get(fork.runId);
    const child = await session(fork.sessionId);
    assert.equal(child.startFingerprint.forkedFrom, first.sessionId);
    assert.equal(child.ownerKey, saved.ownerKey);
    assert.equal(child.conversationId, host === 'antigravity' ? 'claim-fork' : 'thread-b');
    if (host !== 'antigravity') {
      const unbound = await call('subagent_fork', { sessionId: first.sessionId, prompt: 'unbound' });
      await orch.runPromises.get(unbound.runId);
      assert.equal((await session(unbound.sessionId)).conversationId, '');
    }
    const expected = host === 'antigravity' ? 3 : 0;
    assert.equal(wake.resolveVerifiedOwner.mock.callCount(), expected);
    assert.equal(wake.armBatch.mock.callCount(), expected);
  });
}

test('pending and completed Codex/Claude waits never claim, arm, acknowledge or consume native wakeups', async t => {
  const { cwd, daemon, orch, wake, gate } = await fixture(t);
  const runs = await Promise.all(['codex', 'claude'].map(async host => {
    const call = rpc(daemon, host);
    const args = { _hostContext: context('id'), _verifiedOwner: forged, notifyOnComplete: true };
    const run = await call('subagent_run', { ...args, prompt: 'pending', cwd, backend: 'codex',
      permission: 'read-only', waitMs: 10 });
    assert.deepEqual(run.waitResult.stillRunning, [run.runId]);
    const wait = () => call('subagent_wait', { ...args, runIds: [run.runId], waitMs: 0 });
    assert.deepEqual((await wait()).stillRunning, [run.runId]);
    return { wait, runId: run.runId };
  }));
  gate.resolve();
  for (const { wait, runId } of runs) {
    await orch.runPromises.get(runId);
    assert.equal((await wait()).results[0].status, 'completed');
  }
  assert.equal(orch.wakeupManager, wake);
  for (const method of ['resolveVerifiedOwner', 'ackRuns', 'armBatch', 'consumeFailedWakeups']) {
    assert.equal(wake[method].mock.callCount(), 0, method);
  }
});

test('Antigravity host disables MCP App registration and _meta.ui on subagent_list', async () => {
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { createMcpProxyServer } = await import('../src/mcp/server.mjs');
  const server = createMcpProxyServer({ call: async () => ({ sessions: [] }) }, { enableMcpApp: false });
  const client = new Client({ name: 'test-agy', version: '1.0.0' });
  const [cT, sT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(sT), client.connect(cT)]);
  const { tools } = await client.listTools();
  const listTool = tools.find(t => t.name === 'subagent_list');
  assert.ok(listTool);
  assert.equal(listTool._meta?.ui?.resourceUri, undefined);
  await Promise.all([client.close(), server.close()]);
});
