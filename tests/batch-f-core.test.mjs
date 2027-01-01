import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CdpHostBridge } from '../src/core/cdp-bridge.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { WakeupManager } from '../src/core/wakeup.mjs';
import { DbClient } from '../src/db/client.mjs';
import { createMcpProxyServer } from '../src/mcp/server.mjs';
import { LIMITS, getDataPaths } from '../src/shared/constants.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';

const owner = { verified: true, conversationId: 'conv_verified' };
const pushEnv = { ANTIGRAVITY_AGENTAPI_EXE: '/fake/agentapi', ANTIGRAVITY_LS_ADDRESS: 'local' };
const todayStamp = () => new Date().toISOString().slice(0, 10).replaceAll('-', '');

function tempDir(t) {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-batch-f-'));
  t.after(() => rmSync(tmp, { force: true, recursive: true }));
  return tmp;
}

async function fixture(t, backends) {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-batch-f-'));
  const paths = getDataPaths(cwd);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  const eventBus = new EventBus(db);
  const settingsStore = new SettingsStore(paths.settingsJson);
  const orchestrator = new Orchestrator({ db, eventBus, settingsStore, paths, backends });
  const daemon = new SubagentsDaemon({ dataDir: cwd, webPort: 0, enableCdpBridge: false });
  Object.assign(daemon, { orchestrator, settingsStore, db });
  const bridge = new CdpHostBridge({ orchestrator, settingsStore, eventBus });
  t.after(async () => {
    await bridge.stop();
    await orchestrator.shutdown();
    await db.close();
    rmSync(cwd, { force: true, recursive: true });
  });
  await db.start();
  return { cwd, paths, db, settingsStore, orchestrator, daemon, bridge };
}

function recordingBackend() {
  const calls = [];
  return {
    calls,
    async execute({ sessionId, ...ctx }) {
      calls.push(ctx);
      await ctx.onBackendSessionId(`backend_${sessionId}`);
      return { status: 'completed', finalText: 'done' };
    }
  };
}

async function callUds(daemon, method, params) {
  let reply;
  await daemon._processUdsMessage({ id: 1, method, params }, {
    isAuthenticated: () => true,
    getRole: () => 'test',
    socket: { destroyed: false },
    activeWaitIds: new Set(),
    cancelledWaitIds: new Set(),
    sendLine: msg => { reply = msg; }
  });
  if (!reply.ok) throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
  return reply.result;
}

async function callCdp(bridge, method, params) {
  let reply;
  await bridge._handleRpc({ sendRpcReply: (_id, msg) => { reply = msg; } }, { id: 1, method, params });
  if (reply.error) throw Object.assign(new Error(reply.error), { code: reply.code });
  return reply;
}

test('F1 daemon checks for a daily backup on disk even with a fresh cache', async t => {
  const cwd = tempDir(t);
  const daemon = new SubagentsDaemon({ dataDir: cwd });
  mkdirSync(daemon.paths.backupsDir, { recursive: true });
  writeFileSync(join(daemon.paths.backupsDir, `state-${todayStamp()}-existing.db`), 'backup');
  daemon.db = { call: t.mock.fn() };

  await daemon._runDailyBackup();
  assert.equal(daemon.lastBackupDay, todayStamp());
  assert.equal(daemon.db.call.mock.callCount(), 0);
});

test('F1 daemon serializes backup attempts and retries after a failure', async t => {
  const daemon = new SubagentsDaemon({ dataDir: tempDir(t) });
  const attempt = Promise.withResolvers();
  daemon.db = { call: t.mock.fn(() => attempt.promise) };

  const backup = daemon._runDailyBackup();
  await daemon._runDailyBackup();
  assert.equal(daemon.db.call.mock.callCount(), 1);
  attempt.reject(new Error('disk full'));
  await assert.rejects(backup, /disk full/);
  assert.equal(daemon.lastBackupDay, '');
  daemon.db.call.mock.mockImplementation(async () => ({ ok: true }));
  await daemon._runDailyBackup();
  await daemon._runDailyBackup();
  assert.equal(daemon.db.call.mock.callCount(), 2);
  assert.equal(daemon.lastBackupDay, todayStamp());
});

test('F1 worker preserves the newest backup for each retained UTC day', async t => {
  const { paths, db } = await fixture(t);
  const newestDay3 = 'state-20000103120000.db';
  const newestDay2 = 'state-20000102120000.db';
  const unrelated = ['state-untimed.db', 'other-20000101000000.db', 'state-20000101.db-wal'];
  for (const name of [
    `state-${todayStamp()}.db`, newestDay3, 'state-20000103110000.db', 'state-20000103-extra.db',
    newestDay2, 'state-20000102000000.db', 'state-20000101120000.db', ...unrelated
  ]) {
    writeFileSync(join(paths.backupsDir, name), 'backup');
  }

  const { ok, backupPath } = await db.call('runBackup', { keep: 3 });
  assert.equal(ok, true);
  assert.deepEqual(readdirSync(paths.backupsDir).sort(), [...unrelated, newestDay2, newestDay3, basename(backupPath)].sort());
});

test('F3 MCP, UDS, CDP and queued follow-ups inherit frozen web search', { timeout: 30_000 }, async t => {
  const backend = recordingBackend();
  const queuedStarted = Promise.withResolvers();
  const execute = backend.execute;
  t.mock.method(backend, 'execute', ctx => {
    if (ctx.prompt === 'queued resume') queuedStarted.resolve(ctx.runId);
    return execute(ctx);
  });
  const { cwd, db, orchestrator, daemon, bridge } = await fixture(t, { codex: backend });
  const server = createMcpProxyServer({ call: (method, params) => callUds(daemon, method, params) });
  const client = new Client({ name: 'batch-f', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const mcp = async (name, args) => {
      const reply = await client.callTool({ name, arguments: args });
      assert.ok(!reply.isError, JSON.stringify(reply.content));
      const run = JSON.parse(reply.content[0].text);
      await orchestrator.runPromises.get(run.runId);
      return run;
    };
    const first = await mcp('subagent_run', { cwd, prompt: 'new', permission: 'read-only', allowWebSearch: true });
    const { sessionId } = first;
    const session = await db.call('getSession', { sessionId });
    assert.equal(session.startFingerprint.allowWebSearch, true);
    const resume = { sessionId, prompt: 'resume', idempotencyKey: 'resume-key', waitMs: 0 };
    const resumed = await mcp('subagent_run', resume);
    const retry = await mcp('subagent_run', { ...resume, allowWebSearch: true });
    assert.equal(retry.runId, resumed.runId);
    assert.equal(retry.deduplicated, true);
    await assert.rejects(orchestrator.run({ ...resume, idempotencyKey: 'mismatch', allowWebSearch: false }), {
      code: 'resume-web-search-mismatch', message: /toolset fingerprint.*prompt cach.*subagent_fork/
    });
    await assert.rejects(orchestrator.fork({ sessionId, prompt: 'resume', idempotencyKey: resume.idempotencyKey }), {
      code: 'idempotency-conflict'
    });

    const cdRun = await callCdp(bridge, 'runs.start', { sessionId, prompt: 'CDP resume' });
    await orchestrator.runPromises.get(cdRun.runId);
    await orchestrator.enqueue({ sessionId, prompt: 'queued resume' });
    await orchestrator.runPromises.get(await queuedStarted.promise);

    const fork = { sessionId, prompt: 'fork', idempotencyKey: 'fork-key' };
    const child = await mcp('subagent_fork', fork);
    const forkRetry = await mcp('subagent_fork', { ...fork, allowWebSearch: true });
    assert.equal(forkRetry.runId, child.runId);
    assert.equal(forkRetry.deduplicated, true);
    assert.equal((await db.call('getSession', { sessionId: child.sessionId })).startFingerprint.allowWebSearch, true);
    assert.deepEqual(backend.calls.map(ctx => [ctx.prompt, ctx.allowWebSearch]), [
      ['new', true], ['resume', true], ['CDP resume', true], ['queued resume', true], ['fork', true]
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

test('F3 new sessions and legacy fingerprints default to web search disabled', async t => {
  const backend = recordingBackend();
  const { cwd, db, orchestrator } = await fixture(t, { codex: backend });
  const first = await orchestrator.run({ cwd, prompt: 'new', waitMs: 0 });
  await orchestrator.runPromises.get(first.runId);
  const created = await db.call('getSession', { sessionId: first.sessionId });
  assert.equal(created.startFingerprint.allowWebSearch, false);
  const legacy = { ...created, sessionId: 'legacy', backendSessionId: 'legacy_backend', startFingerprint: {} };
  await db.call('acceptRun', { session: legacy, run: { runId: 'legacy_run', turn: 1, status: 'queued', permission: legacy.permission } });
  await db.call('finalizeRun', { runId: 'legacy_run', sessionId: legacy.sessionId, status: 'completed' });

  const resumed = await orchestrator.run({ sessionId: legacy.sessionId, prompt: 'legacy resume', waitMs: 0 });
  await orchestrator.runPromises.get(resumed.runId);
  assert.equal(backend.calls.at(-1).allowWebSearch, false);
  await assert.rejects(orchestrator.run({ sessionId: legacy.sessionId, prompt: 'toggle', allowWebSearch: true }), {
    code: 'resume-web-search-mismatch'
  });
});

test('F6 verified owner and fork fingerprint win over request attribution and parent settings', async t => {
  const backend = recordingBackend();
  const { cwd, db, orchestrator } = await fixture(t, { codex: backend });
  const parent = await orchestrator.run({ cwd, prompt: 'parent', permission: 'read-only', allowWebSearch: true });
  await orchestrator.runPromises.get(parent.runId);
  const wake = { resolveVerifiedOwner: () => owner, armBatch: t.mock.fn(() => ({ wakeArmed: false })), onRunTerminal: async () => {} };
  orchestrator.wakeupManager = wake;

  const child = await orchestrator.fork({
    sessionId: parent.sessionId, prompt: 'child', conversationId: 'conv_supplied', permission: 'read-only', allowWebSearch: false
  });
  await orchestrator.runPromises.get(child.runId);
  const saved = await db.call('getSession', { sessionId: child.sessionId });
  const context = backend.calls.at(-1);
  assert.equal(saved.conversationId, owner.conversationId);
  assert.equal(wake.armBatch.mock.calls[0].arguments[0].owner, owner);
  assert.equal(saved.startFingerprint.forkedFrom, parent.sessionId);
  assert.equal(saved.startFingerprint.permission, 'read-only');
  assert.equal(saved.startFingerprint.allowWebSearch, false);
  assert.deepEqual(context.startFingerprint, saved.startFingerprint);
  assert.equal(context.allowWebSearch, false);
  assert.equal((await db.call('getSession', { sessionId: parent.sessionId })).startFingerprint.allowWebSearch, true);
});

test('F8.3 PreToolUse normalizes a relative cwd before the orchestrator verifies the owner', async t => {
  const { cwd, paths, db, orchestrator } = await fixture(t, { codex: recordingBackend() });
  const wake = new WakeupManager({ paths, db, env: pushEnv, execFileFn: (_bin, _args, _opts, cb) => cb(null) });
  const dispatch = wake.onRunTerminal.bind(wake);
  const dispatches = [];
  t.mock.method(wake, 'onRunTerminal', (...args) => {
    const result = dispatch(...args);
    dispatches.push(result);
    return result;
  });
  orchestrator.wakeupManager = wake;
  const hook = fileURLToPath(new URL('../dist/pre-tool-hook.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [hook], {
    cwd,
    env: { ...process.env, AGY_SUBAGENTS_DATA_DIR: paths.root },
    input: JSON.stringify({
      conversationId: owner.conversationId,
      toolCall: { name: 'subagent_run', arguments: { cwd: './nested/../', prompt: 'normalize' } }
    }),
    encoding: 'utf8'
  });
  assert.equal(JSON.parse(output).decision, 'allow');
  const run = await orchestrator.run({ cwd: `${realpathSync(cwd)}/`, prompt: 'normalize' });
  await orchestrator.runPromises.get(run.runId);
  await Promise.all(dispatches);
  assert.equal(run.wakeArmed, true);
  assert.equal((await db.call('getSession', { sessionId: run.sessionId })).conversationId, owner.conversationId);
});

test('F8.4 native wakeup packs valid JSON and preserves the full hint and a shortened role', async t => {
  const { paths, db } = await fixture(t);
  const payloads = [];
  const wake = new WakeupManager({ paths, db, env: pushEnv, execFileFn: (_bin, args, _opts, cb) => {
    payloads.push(args.at(-1));
    cb(null);
  } });
  const ids = Array.from({ length: LIMITS.MAX_WAIT_RUN_IDS }, (_, i) => `run_${i}_${'a'.repeat(20)}`);
  const role = '\\"🙂'.repeat(15);
  const dispatch = async (runIds, sessionId, fallbackHint) => {
    const { batchId } = await wake.armBatch({ runIds, owner });
    await wake.evaluateBatchNow(batchId, async () => ({ sessionId, role, status: 'completed' }));
    const envelope = payloads.at(-1);
    assert.ok(envelope.length <= 1800);
    const [prefix, json, hint] = envelope.split('\n');
    assert.equal(prefix, '[agy-subagents wakeup]');
    assert.equal(hint, fallbackHint ?? `Next step: Call subagent_wait({ runIds: ${JSON.stringify(runIds)}, waitMs: 0 }) to collect results.`);
    return JSON.parse(json);
  };

  const packed = await dispatch(ids, `session_${'b'.repeat(25)}`);
  assert.equal(packed.truncated, true);
  assert.equal(packed.omittedReadyCount, ids.length - packed.ready.length);
  assert.ok(packed.ready.length > 0 && packed.omittedReadyCount > 0);
  assert.deepEqual(packed.ready.map(entry => entry.runId), ids.slice(0, packed.ready.length));
  const single = await dispatch(['run_single'], 's'.repeat(1410));
  assert.equal(single.truncated, true);
  assert.equal(single.omittedReadyCount, 0);
  assert.equal(single.ready.length, 1);
  assert.ok(single.ready[0].role && single.ready[0].role.length < role.length);
  assert.ok(role.startsWith(single.ready[0].role));
  const longIds = ids.map(id => id.padEnd(128, 'x'));
  const fallback = await dispatch(longIds, 'session', 'Next step: Call subagent_wait with the original run IDs and waitMs: 0 to collect results.');
  assert.equal(fallback.truncated, true);
  assert.ok(fallback.ready.length > 0);
  assert.equal(fallback.omittedReadyCount, longIds.length - fallback.ready.length);
});

test('F8.4 unavailable push is persisted as failed, restored without a retry, and reported by wait', async t => {
  const { cwd, paths, db, orchestrator } = await fixture(t, { codex: recordingBackend() });
  const { runId } = await orchestrator.run({ cwd, prompt: 'run' });
  await orchestrator.runPromises.get(runId);
  const env = { ...pushEnv };
  const execFileFn = t.mock.fn();
  const original = new WakeupManager({ paths, db, env, execFileFn });
  const { batchId } = await original.armBatch({ runIds: [runId], owner });
  delete env.ANTIGRAVITY_LS_ADDRESS;
  await original.evaluateBatchNow(batchId, id => orchestrator._getWakeupRunSummary(id));
  assert.equal(original.retryTimers.size, 0);

  const restored = new WakeupManager({ paths, db, env: pushEnv, execFileFn });
  const summary = t.mock.fn();
  assert.deepEqual(await restored.restorePersistedBatches(summary), [batchId]);
  assert.equal(summary.mock.callCount(), 0);
  assert.equal(execFileFn.mock.callCount(), 0);
  assert.deepEqual(restored.getFailedWakeups('other_conversation'), []);
  orchestrator.wakeupManager = restored;
  const params = { runIds: [runId], _verifiedOwner: owner, waitMs: 0 };
  assert.deepEqual((await orchestrator.wait(params)).missedWakeups, [{
    batchId, runIds: [runId], ownerConversationId: owner.conversationId, attempts: 1, lastError: 'native-push-unavailable'
  }]);
  assert.equal((await orchestrator.wait(params)).missedWakeups, undefined);
  assert.deepEqual(await new WakeupManager({ paths, db, env: pushEnv }).restorePersistedBatches(), []);
});

test('F8.6 release drains every available slot in order and skips cancelled waiters', async t => {
  const { settingsStore, orchestrator } = await fixture(t);
  settingsStore.update({ global: { maxConcurrent: 1 } }, settingsStore.get().version);
  await orchestrator.acquireSlot();
  const cancel = new AbortController();
  const cancelled = assert.rejects(orchestrator.acquireSlot(cancel.signal), { code: 'aborted' });
  const grants = [];
  const waiters = [1, 2, 3, 4].map(i => orchestrator.acquireSlot().then(() => grants.push(i)));
  cancel.abort();
  await cancelled;

  settingsStore.update({ global: { maxConcurrent: 3 } }, settingsStore.get().version);
  orchestrator.releaseSlot();
  assert.equal(orchestrator.heldSlots, 3);
  assert.equal(orchestrator.slotWaiters.length, 1);
  await Promise.all(waiters.slice(0, 3));
  assert.deepEqual(grants, [1, 2, 3]);
  orchestrator.releaseSlot();
  await waiters[3];
  assert.deepEqual(grants, [1, 2, 3, 4]);
});

test('F8.6 HTTP, UDS and CDP notify adapters after saving and drain without a release', async t => {
  const onSettingsUpdated = t.mock.fn();
  const { daemon, bridge, settingsStore, orchestrator } = await fixture(t, { 'gemini-desktop': { onSettingsUpdated } });
  const seededSettings = settingsStore.get();
  settingsStore.update({ global: { maxConcurrent: 1 } }, settingsStore.get().version);
  await orchestrator.acquireSlot();
  const waiters = [orchestrator.acquireSlot(), orchestrator.acquireSlot()];

  const settingsPatch = maxConcurrent => ({ patch: { global: { maxConcurrent } }, expectedVersion: settingsStore.get().version });
  const uds = await callUds(daemon, 'update_settings', settingsPatch(2));
  assert.equal(orchestrator.heldSlots, 2);
  assert.equal(orchestrator.slotWaiters.length, 1);

  let handler;
  t.mock.method(http, 'createServer', callback => {
    handler = callback;
    return { once() {}, listen: (_port, _host, cb) => cb(), address: () => ({ port: 10000 }) };
  });
  await daemon._startHttpServer();
  daemon.isOwner = true;
  const request = Readable.from([Buffer.from(JSON.stringify(settingsPatch(3)))]);
  Object.assign(request, {
    method: 'POST', url: '/api/settings', headers: { host: '127.0.0.1:10000', 'x-sidecar-token': daemon.uiToken }
  });
  let httpReply;
  await handler(request, {
    writeHead: status => assert.equal(status, 200),
    end: body => { httpReply = JSON.parse(body); }
  });
  assert.equal(orchestrator.heldSlots, 3);
  assert.equal(orchestrator.slotWaiters.length, 0);
  await Promise.all(waiters);

  const cdp = await callCdp(bridge, 'settings.save', settingsPatch(1));
  assert.equal(orchestrator.heldSlots, 3);
  assert.deepEqual(onSettingsUpdated.mock.calls.map(call => call.arguments[0]), [seededSettings, uds.settings, httpReply.settings, cdp.settings]);
  await assert.rejects(callCdp(bridge, 'settings.save', settingsPatch(0)), { code: 'invalid-settings' });
  assert.equal(onSettingsUpdated.mock.callCount(), 4);
});

test('F8.7 thrown authentication errors retain the run and session attention state', async t => {
  const errors = {
    flag: [{ authRequired: true }, 'auth_required', 'auth-required'],
    generic: [{ code: 'auth-required' }, 'auth_required', 'auth-required'],
    gemini: [{ code: 'gemini-auth-required' }, 'auth_required', 'gemini-auth-required'],
    provider: [{ code: 'provider-auth-required' }, 'auth_required', 'provider-auth-required'],
    failed: [{ code: 'backend-failed' }, 'failed', 'backend-failed'],
    aborted: [{ authRequired: true, code: 'ABORT_ERR' }, 'interrupted', 'ABORT_ERR'],
    unconfirmed: [{ cancelUnconfirmed: true, authRequired: true, code: 'ABORT_ERR' }, 'cancel_unconfirmed', 'cancel-unconfirmed']
  };
  const { cwd, db, orchestrator } = await fixture(t, {
    'gemini-desktop': { execute: ({ prompt }) => { throw Object.assign(new Error('authentication test'), errors[prompt][0]); } }
  });
  for (const [prompt, [, status, errorCode]] of Object.entries(errors)) {
    const { runId, sessionId } = await orchestrator.run({ cwd, backend: 'gemini-desktop', prompt });
    await orchestrator.runPromises.get(runId);
    const run = await db.call('getRun', { runId });
    const session = await db.call('getSession', { sessionId });
    assert.equal(run.status, status);
    assert.equal(run.errorCode, errorCode);
    assert.equal(session.status, status);
    if (status === 'auth_required') assert.equal(session.latestStatusPhase, 'auth_required');
  }
});
