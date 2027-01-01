import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAgyBackend } from '../src/backends/agy/index.mjs';
import { createClaudeBackend } from '../src/backends/claude/index.mjs';
import { createCodexBackend } from '../src/backends/codex/index.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { createDesktopNotifier } from '../src/core/notifications.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { activateRunningGemini } from '../src/core/gemini-activate.mjs';
import { SUPPORTED_UI_RPC_METHODS, UiRpcRouter } from '../src/core/ui-router.mjs';
import { DbClient } from '../src/db/client.mjs';
import { createMcpProxyServer } from '../src/mcp/server.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { DaemonUdsClient } from '../src/shared/service-client.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';
import { compareSemver, meetsMinVersion, parseSemver } from '../src/shared/semver.mjs';
import { createPanelCall } from '../src/ui/web/panel-api.mjs';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'w4b-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

async function mcp(t, call) {
  const server = createMcpProxyServer({ call, sendCancelWait() {} });
  const client = new Client({ name: 'slice1', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

function rpc(daemon, hostKind = 'antigravity') {
  return async (method, params) => {
    let reply;
    await daemon._processUdsMessage({ id: 1, method, params }, {
      isAuthenticated: () => true, getRole: () => 'mcp', connectionId: 'test',
      getPeer: () => ({ hostKind, ownerKey: hostKind === 'antigravity' ? '' : hostKind }),
      socket: {}, activeWaitIds: new Set(), cancelledWaitIds: new Set(), sendLine: r => { reply = r; }
    });
    if (!reply.ok) throw Object.assign(new Error(reply.error.message), reply.error);
    return reply.result;
  };
}

async function fixture(t) {
  const cwd = temp(t);
  const daemon = new SubagentsDaemon({ dataDir: join(cwd, 'data'), allowTestPeers: true });
  const paths = daemon.paths;
  const db = daemon.db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir,
    workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const settingsStore = new SettingsStore(paths.settingsJson);
  const sent = [], aborts = [], runs = [];
  const desktopNotifier = createDesktopNotifier({ settingsStore, send: (...args) => sent.push(args) });
  const adapter = { async execute(ctx) {
    const gate = Promise.withResolvers();
    ctx.registerAbortHandler(async () => {
      aborts.push(ctx.runId);
      gate.resolve({ status: 'interrupted' });
      return { status: 'interrupted' };
    });
    await ctx.onBackendSessionId(ctx.backendSessionId || ('thread-' + ctx.runId));
    runs.push({ ...ctx, finish: gate.resolve });
    return gate.promise;
  } };
  const orch = daemon.orchestrator = new Orchestrator({ db, paths, settingsStore, desktopNotifier,
    backends: { codex: adapter }, eventBus: new EventBus(db) });
  t.after(async () => {
    orch.stopping = true;
    for (const r of runs) r.finish({ status: 'completed' });
    await Promise.allSettled(orch.runPromises.values());
    await orch.shutdown();
    await db.close();
  });
  const call = rpc(daemon);
  const start = async (options = {}, host = call) => {
    const row = await host('subagent_run', { cwd, prompt: 'initial', backend: 'codex', permission: 'read-only', ...options });
    await t.waitFor(() => assert.ok(runs.some(r => r.runId === row.runId)));
    return runs.find(r => r.runId === row.runId);
  };
  return { daemon, orch, call, aborts, start, sent, runs };
}

test('#09 six MCP tools, scoped enqueue, idempotency, stale guard and legacy run', async t => {
  const { call, start, daemon, orch } = await fixture(t);
  const client = await mcp(t, call);
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 6);
  const schema = tools.find(tool => tool.name === 'subagent_run').inputSchema;
  assert.deepEqual(schema.properties.operation.enum, ['run', 'enqueue', 'enqueue_cancel', 'enqueue_resume', 'steer', 'worktree_apply', 'worktree_cleanup']);
  assert.equal(schema.properties.expectedRunId.maxLength, 128);
  assert.deepEqual(schema.properties.fallback.enum, ['queue', 'reject', 'interrupt']);
  const { sessionId, runId } = await start({ operation: 'run' });
  const args = { sessionId, operation: 'enqueue', expectedRunId: runId, idempotencyKey: 'key', prompt: 'later', notifyOnComplete: false };
  const res = await client.callTool({ name: 'subagent_run', arguments: args });
  const { queued } = JSON.parse(res.content[0].text);
  assert.equal(queued.item.commandId, 'key');
  assert.equal(queued.items, undefined);
  assert.equal(queued.item.text, undefined);
  assert.equal(queued.item.notifyParent, false);
  assert.equal((await call('subagent_run', args)).queued.deduplicated, true);
  await assert.rejects(call('subagent_run', { ...args, expectedRunId: 'old' }), { code: 'idempotency-conflict' });
  await assert.rejects(call('subagent_run', { ...args, idempotencyKey: 'key-stale', expectedRunId: 'old' }), { code: 'run-mismatch' });
  for (const operation of ['enqueue', 'steer']) {
    await assert.rejects(call('subagent_run', { prompt: 'x', operation }), { code: 'invalid-follow-up' });
    await assert.rejects(rpc(daemon, 'codex')('subagent_run', { ...args, operation, ownerKey: '' }), { code: 'host-scope-denied' });
  }
  assert.equal((await orch.getQueuedFollowUp({ sessionId })).queuedFollowUps.length, 1);
});

test('a queued follow-up can be taken back by its own host only, one at a time', async t => {
  const { call, start, daemon, orch } = await fixture(t);
  const client = await mcp(t, call);
  const { sessionId } = await start({ operation: 'run' });
  const queue = async prompt => (await call('subagent_run', { sessionId, operation: 'enqueue', prompt })).queued.item.itemId;
  const first = await queue('one'), second = await queue('two');
  const back = args => call('subagent_run', { operation: 'enqueue_cancel', sessionId, ...args });
  await assert.rejects(back({}), { code: 'invalid-follow-up' }, 'never empties the whole queue');
  await assert.rejects(back({ sessionId: undefined, queueItemId: first }), { code: 'host-scope-denied' });
  await assert.rejects(rpc(daemon, 'codex')('subagent_run', { operation: 'enqueue_cancel', sessionId, queueItemId: first, ownerKey: '' }), { code: 'host-scope-denied' });
  const res = JSON.parse((await client.callTool({ name: 'subagent_run', arguments: { operation: 'enqueue_cancel', sessionId, queueItemId: first } })).content[0].text);
  assert.equal(res.cancelled, true);
  assert.equal(res.remainingCount, 1);
  assert.deepEqual((await orch.getQueuedFollowUp({ sessionId })).queuedFollowUps.map(item => item.itemId), [second]);
  assert.equal((await back({ queueItemId: first })).cancelled, false, 'already gone');
});

test('a stop can hold the queue until its own host resumes it', async t => {
  const { call, start, daemon, orch, runs } = await fixture(t);
  const client = await mcp(t, call);
  const { sessionId, runId } = await start({ operation: 'run' });
  const queue = async prompt => (await call('subagent_run', { sessionId, operation: 'enqueue', prompt })).queued.item.itemId;
  const first = await queue('one');
  await queue('two');
  await client.callTool({ name: 'subagent_abort', arguments: { runId, pauseQueue: true } });
  await t.waitFor(async () => assert.equal((await orch.db.call('getRun', { runId })).status, 'interrupted'));
  await new Promise(resolve => setTimeout(resolve, 100));
  const held = (await orch.getQueuedFollowUp({ sessionId })).queuedFollowUps;
  assert.deepEqual(held.map(item => item.error?.code), ['stopped-by-user', 'stopped-by-user']);
  assert.equal(runs.length, 1);
  const resume = args => call('subagent_run', { operation: 'enqueue_resume', sessionId, ...args });
  await assert.rejects(resume({}), { code: 'invalid-follow-up' });
  await assert.rejects(rpc(daemon, 'codex')('subagent_run', { operation: 'enqueue_resume', sessionId, queueItemId: first, ownerKey: '' }), { code: 'host-scope-denied' });
  const reply = await client.callTool({ name: 'subagent_run', arguments: { operation: 'enqueue_resume', sessionId, queueItemId: first } });
  assert.equal(JSON.parse(reply.content[0].text).resumed, true);
  await t.waitFor(() => assert.equal(runs.length, 2));
  const left = (await orch.getQueuedFollowUp({ sessionId })).queuedFollowUps;
  assert.ok(left.every(item => !item.error), 'one resume releases the whole queue');
});

test('#09 non-native follow-up runs only after the current turn, with scoped notification policy', async t => {
  const { daemon, start, orch, runs, aborts } = await fixture(t);
  const call = rpc(daemon, 'codex');
  const first = await start({}, call);
  const result = await call('subagent_run', {
    sessionId: first.sessionId, operation: 'steer', expectedRunId: first.runId, prompt: 'second',
    notifyParent: true, notifyOnComplete: true, trustedUiWake: true, commandId: 'forged', idempotencyKey: 'real'
  });
  assert.match(result.queued.item.commandId, /^host:[a-f0-9]{128}$/);
  assert.equal(result.queued.item.notifyParent, false);
  assert.equal(runs.length, 1);
  assert.deepEqual(aborts, []);
  first.finish({ status: 'completed' });
  await orch.runPromises.get(first.runId);
  await t.waitFor(() => assert.equal(runs.length, 2));
  assert.equal(runs[1].sessionId, first.sessionId);
  assert.equal(runs[1].prompt, 'second');
  assert.equal((await orch.getQueuedFollowUp({ sessionId: first.sessionId })).queuedFollowUps.length, 0);
});

test('#09 locked enqueue rechecks the run after admission and before writing', async t => {
  const { start, call, orch } = await fixture(t);
  const { sessionId, runId } = await start();
  const reserve = orch._reserve.bind(orch);
  t.mock.method(orch, '_reserve', async (...args) => {
    const release = await reserve(...args);
    orch.activeSessionRuns.set(sessionId, 'replacement');
    return release;
  });
  await assert.rejects(call('subagent_run', {
    sessionId, expectedRunId: runId, operation: 'enqueue', prompt: 'stale'
  }), { code: 'run-mismatch' });
  orch.activeSessionRuns.set(sessionId, runId);
  assert.equal(orch.admission.pending, 0);
  assert.equal((await orch.getQueuedFollowUp({ sessionId })).queuedFollowUps.length, 0);
});

test('#09 default steer never aborts, stale locks, reject and explicit interrupt', async t => {
  const { start, call, aborts, orch } = await fixture(t);
  orch.settingsStore.update({ platforms: { codex: { experimentalAppServer: false } } }, orch.settingsStore.get().version);
  const { sessionId, runId } = await start();
  const steer = opts => call('subagent_run', { operation: 'steer', sessionId, prompt: 'change', ...opts });
  const queued = await steer({});
  assert.equal(queued.mode, 'queued');
  assert.equal(queued.steered, false);
  assert.equal(queued.fallbackReason, 'steer-not-native');
  assert.equal(queued.queued.item.notifyParent, true);
  assert.equal((await steer({ expectedRunId: 'old' })).fallbackReason, 'run-mismatch');
  for (const fallback of ['reject', 'interrupt']) {
    await assert.rejects(steer({ fallback, expectedRunId: 'old' }), { code: 'run-mismatch' });
  }
  await assert.rejects(steer({ fallback: 'reject' }), { code: 'steer-not-native' });
  assert.deepEqual(aborts, []);
  t.mock.method(orch, '_scheduleFollowUp', () => {});
  assert.equal((await steer({ fallback: 'interrupt', expectedRunId: runId })).mode, 'interrupt-redispatch');
  assert.deepEqual(aborts, [runId]);
});

test('#09 native delivery, unsupported receipt, reject, not-ready, and no active run', async t => {
  const { call, start, aborts, orch } = await fixture(t);
  const run = await start();
  const { sessionId, runId } = run;
  let receipt = { kind: 'accepted', turnId: 'T' };
  run.registerSteerHandler({ turnId: 'T', steer: async () => receipt });
  const steer = (prompt, options) => call('subagent_run', { operation: 'steer', prompt, sessionId, ...options });
  const native = { expectedRunId: runId, idempotencyKey: '插话 1' };
  assert.equal((await steer('native', native)).mode, 'native');
  assert.equal((await steer('native', native)).deduplicated, true);
  receipt = { kind: 'rejected', reason: 'unsupported', safeToRedispatch: true };
  assert.equal((await steer('unsupported')).fallbackReason, 'unsupported');
  await assert.rejects(steer('reject', { fallback: 'reject' }), { code: 'steer-not-native' });
  assert.equal((await orch.getQueuedFollowUp({ sessionId })).queuedFollowUps.length, 1);
  orch.activeRuns.get(runId).settling = true;
  assert.equal((await steer('settling')).fallbackReason, 'steer-not-ready');
  t.mock.method(orch, '_scheduleFollowUp', () => {});
  run.finish({ status: 'completed' });
  await orch.runPromises.get(runId);
  assert.equal((await steer('after')).fallbackReason, 'no-active-run');
  await assert.rejects(steer('idle', { fallback: 'reject' }), { code: 'no-active-run' });
  assert.deepEqual(aborts, []);
});

test('#09 ambiguous native receipt never triggers a second delivery or interrupt', async t => {
  const { start, call, aborts, orch } = await fixture(t);
  const run = await start();
  run.registerSteerHandler({ turnId: 'T', steer: async () => ({ kind: 'unknown', reason: 'transport-lost' }) });
  const result = await call('subagent_run', { sessionId: run.sessionId, operation: 'steer', prompt: 'uncertain', fallback: 'interrupt' });
  assert.equal(result.mode, 'delivery-unknown');
  assert.deepEqual(aborts, []);
  const ready = await orch.db.call('getQueuedFollowUp', { sessionId: run.sessionId, readyOnly: true });
  assert.ok(!ready);
});

test('#09 connection loss cannot automatically replay a consumed queue item or interrupt', async t => {
  const client = new DaemonUdsClient(getDataPaths(temp(t)));
  client._ensureConnected = async () => ({});
  let calls = 0;
  client.request = async () => {
    calls++;
    throw Object.assign(new Error('lost'), { code: 'connection-lost' });
  };
  for (const operation of ['steer', 'enqueue']) {
    await assert.rejects(client.call('subagent_run', { operation, idempotencyKey: 'key' }), { code: 'outcome-unknown' });
  }
  assert.equal(calls, 2);
  await assert.rejects(client.call('subagent_run', { operation: 'run', idempotencyKey: 'key' }), { code: 'connection-lost' });
  assert.equal(calls, 4);
});

test('#12 #14 #15 MCP denies direct UI RPC and panel requires complete worktree reviews', async t => {
  const daemon = new SubagentsDaemon({ dataDir: temp(t) });
  const call = rpc(daemon);
  const panel = createPanelCall({ getHostCapabilities: () => ({ serverResources: true, serverTools: true }), getHostContext: () => ({}) });
  for (const method of ['workspaces.pickDirectory', 'attention.activateTarget', 'gemini.authorizeFolder',
    'gemini.prepareConnector', 'gemini.connectorSetupStatus', 'gemini.cancelConnectorSetup',
    'gemini.space.status', 'gemini.space.isolate', 'gemini.space.recall', 'apply_worktree', 'cleanup_worktree', 'worktree.apply', 'worktree.cleanup', 'ui.rpc']) {
    await assert.rejects(call(method, {}), { code: 'forbidden-method' });
    await assert.rejects(call('panel.read', { method }), { code: 'host-scope-denied' });
    await assert.rejects(panel(method), method.startsWith('worktree.') ? /复核信息不完整/ : /本机工作台/);
  }
});

test('#12 paginated MCP diff projects only review data and envelopes untrusted paths', async t => {
  const { call, start, orch } = await fixture(t);
  const { runId } = await start();
  const wt = { status: 'active', source_cwd: '/private/source', worktree_path: '/private/session' };
  const orig = orch.db.call.bind(orch.db);
  t.mock.method(orch.db, 'call', (method, args) => method === 'getSession' ? { worktree: wt } : orig(method, args));
  const snapshot = { snapshotHash: 'hash', baseSha: 'base', files: [{ path: 'a', status: 'M' }], diffText: 'x'.repeat(600),
    ignoredFileCount: 12, ignoredFilesTruncated: true, ignoredFiles: ['hidden'], hasStagedChanges: true, cleanupHash: 'private-token' };
  Object.assign(orch.worktrees, {
    createSealedSnapshot: async () => snapshot, getCachedDiff: () => null, snapshotChangedPaths: async () => new Set(),
    inspectSourceState: async () => ({ targetHead: 'head', targetRef: 'refs/heads/main', targetBranch: 'main', dirtyCount: 3 }),
    inspectApplyChanges: async () => ({ overlappingDirtyFiles: ['a'], targetApplyDirtyCount: 1 }),
    inspectMergePreflight: async () => ({ checked: true, clean: false, conflictFiles: ['a'] })
  });
  const client = await mcp(t, call);
  const read = async () => JSON.parse((await client.callTool({ name: 'subagent_read', arguments: {
    runId, section: 'diff', limit: 256, offset: 256
  } })).content[0].text);
  const page = await read();
  assert.deepEqual([page.found, page.section, page.snapshotHash, page.totalChars, page.nextOffset], [true, 'diff', 'hash', 600, 512]);
  assert.match(page.text, /x{256}/);
  assert.deepEqual([page.cleaned, page.worktreeStatus, page.baseSha, page.targetHead, page.headDrifted], [false, 'active', 'base', 'head', true]);
  assert.deepEqual([page.targetDirtyCount, page.targetApplyDirtyCount, page.ignoredFileCount, page.ignoredFilesTruncated,
    page.hasStagedChanges, page.hasConcurrentSourceWriter, page.activeRunInSession], [3, 1, 12, true, true, false, true]);
  for (const path of [page.files[0].path, page.overlappingDirtyFiles[0], page.mergePreflight.conflictFiles[0], page.targetBranch, page.targetRef]) {
    assert.match(path, /SUBAGENT_OUTPUT_BEGIN/);
  }
  assert.equal(page.cleanupHash, 'private-token');
  assert.doesNotMatch(JSON.stringify(page), /private\/source|hidden/);
  wt.status = 'cleaned';
  orch.worktrees.createSealedSnapshot = () => assert.fail('cleaned worktree must not be reopened');
  const cleaned = await read();
  assert.deepEqual([cleaned.cleaned, cleaned.files, cleaned.text, cleaned.totalChars, cleaned.nextOffset], [true, [], '', 0, null]);
});

test('main agent can apply and clean up owned session worktrees via subagent_run while cross-host is denied', async t => {
  const { call, start, orch, daemon } = await fixture(t);
  const { sessionId } = await start();
  const applied = [];
  const cleaned = [];
  orch.inspectWorktree = async () => ({
    cleaned: false,
    snapshotHash: 'snap-1',
    cleanupHash: 'clean-1',
    targetHead: 'head-1',
    targetRef: 'refs/heads/main',
    files: [{ path: 'a.js', status: 'M' }]
  });
  orch.applyWorktree = async args => {
    applied.push(args);
    return { sessionId: args.sessionId, ok: true, outcome: 'applied', snapshotHash: args.expectedSnapshotHash };
  };
  orch.cleanupWorktree = async args => {
    assert.ok(args.expectedSnapshotHash, 'cleanupWorktree must receive expectedSnapshotHash when force=true');
    cleaned.push(args);
    return { sessionId: args.sessionId, ok: true, cleaned: true };
  };
  const client = await mcp(t, call);
  const res = JSON.parse((await client.callTool({
    name: 'subagent_run',
    arguments: { operation: 'worktree_apply', sessionId, cleanupAfter: true }
  })).content[0].text);
  assert.equal(res.ok, true);
  assert.equal(res.outcome, 'applied');
  assert.equal(res.cleaned, true);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].expectedSnapshotHash, 'snap-1');
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].force, false);
  assert.equal(cleaned[0].expectedCleanupHash, 'clean-1');

  // Explicit worktree_cleanup without prompt succeeds
  const resClean = JSON.parse((await client.callTool({
    name: 'subagent_run',
    arguments: { operation: 'worktree_cleanup', sessionId, expectedSnapshotHash: 'snap-1', expectedCleanupHash: 'clean-1', force: true }
  })).content[0].text);
  assert.equal(resClean.cleaned, true);
  assert.equal(cleaned.length, 2);

  // Missing prompt for ordinary run is rejected
  const missingPrompt = await client.callTool({
    name: 'subagent_run',
    arguments: { operation: 'run', cwd: '/tmp' }
  });
  assert.equal(missingPrompt.isError, true);

  // Cross-host Codex peer cannot operate on Antigravity session worktree
  const codexCall = rpc(daemon, { role: 'mcp', hostKind: 'codex', ownerKey: 'codex' });
  await assert.rejects(codexCall('subagent_run', { operation: 'worktree_cleanup', sessionId }), { code: 'host-scope-denied' });
});

test('#11 legacy settings, validation, filters, severity escalation and 60-second debounce', t => {
  const file = join(temp(t), 'settings.json');
  const legacy = new SettingsStore(file).get();
  delete legacy.global.desktopNotifications;
  writeFileSync(file, JSON.stringify(legacy));
  const settingsStore = new SettingsStore(file);
  settingsStore.update({ global: { uiLanguage: 'zh-CN' } }, settingsStore.get().version);
  assert.equal(settingsStore.get().global.desktopNotifications, 'blockers');
  const change = desktopNotifications => settingsStore.update({ global: { desktopNotifications } }, settingsStore.get().version);
  assert.throws(() => change('invalid'), /desktopNotifications/);
  const sent = [];
  let time = 0;
  const { notify } = createDesktopNotifier({ settingsStore, now: () => time, send: (...args) => sent.push(args) });
  const emit = (status, options) => notify({ status, sessionId: 'A', title: 'Review\r\n\0' + 'x'.repeat(120), hostKind: 'codex', backend: 'claude', ...options });
  // Default 'blockers' stays silent on running, completed, interrupted, failed, and batch-done
  for (const status of ['running', 'completed', 'interrupted', 'failed']) emit(status);
  emit('batch-done', { batchSize: 2, batchId: 'b1' });
  assert.equal(sent.length, 0);
  // Default 'blockers' fires on human blockers, cancel_unconfirmed, per-backend deduped quota_exceeded & quota_reset_reminder
  emit('cancel_unconfirmed', { sessionId: 'C1', backend: 'codex' });
  emit('quota_exceeded', { sessionId: 'Q0', backend: 'codex' });
  emit('quota_exceeded', { sessionId: 'Q0b', backend: 'codex' });
  assert.equal(sent.length, 2);
  assert.equal(sent[0][2].status, 'cancel_unconfirmed');
  assert.equal(sent[1][2].status, 'quota_exceeded');
  sent.length = 0;
  emit('quota_reset_reminder', { sessionId: 'Q1', backend: 'codex' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0][2].hostKind, 'codex');
  assert.equal(sent[0][2].sessionId, 'Q1');
  emit('approval_required', { sessionId: 'G1', backend: 'gemini-desktop' });
  emit('waiting_approval', { sessionId: 'G1', backend: 'gemini-desktop' });
  assert.equal(sent.length, 2);
  assert.equal(sent[1][2].status, 'approval_required');
  assert.equal(sent[1][2].backend, 'gemini-desktop');
  // Switch to 'attention': includes failed, quota_exceeded, and batch-done
  change('attention');
  emit('failed', { errorCode: 'backend-quota-cooldown' });
  emit('quota_exceeded');
  assert.match(sent[2][1], /冷却/);
  assert.doesNotMatch(sent[2][0], /[\r\n\0]/);
  assert.ok(sent[2][0].length <= 100);
  emit('approval_required');
  emit('waiting_approval');
  emit('failed');
  emit('input_required');
  assert.equal(sent.length, 5);
  time = 59_999;
  emit('failed');
  assert.equal(sent.length, 5);
  time++;
  emit('input_required');
  emit('auth_required', { sessionId: 'B', title: '', role: 'Auditor' });
  assert.equal(sent.length, 7);
  assert.match(sent.at(-1)[0], /Auditor/);
  change('all');
  emit('completed', { sessionId: 'C', title: '', backend: 'codex' });
  assert.match(sent.at(-1)[0], /codex/);
  change('off');
  emit('failed', { sessionId: 'D' });
  emit('approval_required', { sessionId: 'E' });
  emit('batch-done', { batchSize: 2 });
  assert.equal(sent.length, 8);
  assert.equal(new SettingsStore(file).get().global.desktopNotifications, 'off');
});

test('#11 owner observes approval once, terminal failure and a completed multi-run wait after timeout', async t => {
  const { start, sent, orch } = await fixture(t);
  orch.settingsStore.update({ global: { desktopNotifications: 'attention', uiLanguage: 'zh-CN' } }, orch.settingsStore.get().version);
  const a = await start({ title: 'Task A' });
  const b = await start({ title: 'Task B' });
  assert.equal(a.desktopNotificationsManaged, true);
  const runIds = [a.runId, b.runId];
  await orch.wait({ runIds, waitMs: 0 });
  await orch.wait({ runIds: [...runIds].reverse(), waitMs: 0 });
  a.finish({ status: 'completed' });
  await orch.runPromises.get(a.runId);
  assert.equal(sent.length, 0);
  b.finish({ status: 'completed' });
  await orch.runPromises.get(b.runId);
  assert.equal(sent.length, 1);
  assert.match(sent[0][1], /2 个并行任务全部完成/);
  const c = await start({ title: 'Review' });
  c.onStatusLine('request', 'waiting_approval');
  c.onStatusLine('request', 'approval_required');
  assert.equal(sent.length, 2);
  assert.match(sent[1][0], /Review/);
  c.finish({ status: 'failed' });
  await orch.runPromises.get(c.runId);
  assert.equal(sent.length, 3);
  assert.match(sent[2][1], /失败/);
});

test('#14 activation uses only existing Gemini handles and validates the session', async () => {
  assert.ok(SUPPORTED_UI_RPC_METHODS.includes('attention.activateTarget'));
  let calls = 0;
  const router = new UiRpcRouter({
    orchestrator: { getSessionDetail: async ({ sessionId }) => ({ session: sessionId === 'missing' ? null : { backend: sessionId } }) },
    activateGemini: () => activateRunningGemini(async (file, args) => {
      calls++;
      assert.equal(file, '/usr/bin/osascript');
      assert.match(args.at(-1), /runningApplicationsWithBundleIdentifier\('com.google.GeminiMacOS'\)/);
      assert.doesNotMatch(args.join(' '), /\/Applications|\bopen\b|launchApplication|\bApplication\(/);
      return { stdout: 'missing\n' };
    })
  });
  const activate = sessionId => router.invoke({ method: 'attention.activateTarget', params: { sessionId } });
  assert.equal((await activate('')).code, 'invalid-params');
  assert.equal((await activate('missing')).code, 'session-not-found');
  assert.deepEqual(await activate('codex'), { ok: true, mode: 'in-app' });
  assert.equal(calls, 0);
  const res = await activate('gemini-desktop');
  assert.equal(res.code, 'gemini-not-running');
  assert.equal(res.ok, false);
  assert.ok(res.message);
  assert.equal(calls, 1);
  assert.equal((await activateRunningGemini(async () => ({ stdout: 'activated' }))).ok, true);
});

test('#14 macOS returns missing for an absent application without launching it', { skip: process.platform !== 'darwin' }, async () => {
  const res = await activateRunningGemini((file, args, options) => {
    const script = args.at(-1);
    assert.match(script, /com\.google\.GeminiMacOS/);
    const dummy = script.replaceAll('com.google.GeminiMacOS', 'invalid.test.agy-absent-application');
    return promisify(execFile)(file, [...args.slice(0, -1), dummy], options);
  });
  assert.equal(res.code, 'gemini-not-running');
});

test('#15 HTTP and local RPC share the owner lock and recover from cancellation or errors', async t => {
  assert.ok(SUPPORTED_UI_RPC_METHODS.includes('workspaces.pickDirectory'));
  const daemon = new SubagentsDaemon({ dataDir: temp(t), allowTestPeers: true, standalone: true, backends: {} });
  // Keep the real owner/router setup, but feed requests directly without binding sockets.
  t.mock.method(daemon, '_startHttpServer', async () => { daemon.boundPort = 34123; });
  t.mock.method(daemon, '_startUdsServer', async () => {});
  await daemon.start();
  t.after(() => daemon.stop());
  const base = 'http://127.0.0.1:' + daemon.boundPort;
  const ticket = new URLSearchParams(new URL(daemon._issueConsoleTicket({}).url).hash.slice(1)).get('ticket');
  const { token } = daemon._exchangeConsoleTicket(ticket);
  const pick = () => daemon.uiRouter.invoke({ method: 'workspaces.pickDirectory' });
  async function http(url, origin = base, auth = token, method = 'workspaces.pickDirectory') {
    const request = Readable.from([Buffer.from(JSON.stringify({ method }))]);
    Object.assign(request, { method: 'POST', url, headers: {
      origin, host: new URL(base).host, 'x-sidecar-token': auth, 'content-type': 'application/json'
    } });
    const response = new EventEmitter();
    response.writeHead = status => { response.status = status; };
    response.end = data => { response.body = JSON.parse(data); };
    await daemon._handleHttp(request, response);
    return response;
  }
  assert.equal((await http('/api/rpc', base, daemon.uiToken)).status, 403);
  assert.equal((await http('/api/rpc', base, daemon.uiToken, 'gemini.authorizeFolder')).status, 403);
  assert.equal((await http('/api/rpc', 'null', token, 'gemini.authorizeFolder')).status, 403);
  assert.equal((await http('/api/rpc', base, token, 'gemini.authorizeFolder')).status, 200);
  const embedUrl = daemon._issueConsoleTicket({ path: '/embed' }).url;
  const embed = daemon._exchangeConsoleTicket(new URLSearchParams(new URL(embedUrl).hash.slice(1)).get('ticket'));
  assert.ok(embed.ok);
  for (const method of ['gemini.prepareConnector', 'gemini.connectorSetupStatus', 'gemini.cancelConnectorSetup']) {
    for (const auth of [embed.token, daemon.uiToken]) {
      const denied = await http('/api/rpc', base, auth, method);
      assert.equal(denied.status, 403);
      assert.equal(denied.body.code, 'forbidden-method');
    }
  }
  for (const method of ['gemini.prepareConnector', 'gemini.connectorSetupStatus', 'gemini.cancelConnectorSetup',
    'gemini.space.status', 'gemini.space.isolate', 'gemini.space.recall']) {
    assert.equal((await http('/api/rpc', base, daemon.uiToken, method)).status, 403);
    for (const origin of ['', 'null', 'http://localhost:34123', 'https://example.com']) {
      assert.equal((await http('/api/rpc', origin, token, method)).status, 403);
    }
    const response = await http('/api/rpc', base, token, method);
    assert.equal(response.status, 200);
    assert.equal(response.body.code, 'not-supported');
  }
  assert.equal((await http('/api/pick-directory', base, 'wrong')).status, 401);
  const gate = Promise.withResolvers();
  daemon._pickDirectory = () => gate.promise;
  const first = pick();
  assert.equal((await http('/api/pick-directory')).status, 409);
  assert.equal((await pick()).code, 'picker-busy');
  assert.equal((await http('/api/rpc', 'null')).status, 403);
  gate.resolve('');
  assert.deepEqual(await first, { path: '' });
  daemon._pickDirectory = async () => { throw new Error('launcher failed'); };
  assert.equal((await pick()).code, 'picker-failed');
  daemon._pickDirectory = async () => '/workspace/中文 目录';
  assert.deepEqual((await http('/api/rpc')).body, { path: '/workspace/中文 目录' });
});

test('#16 SemVer precedence, no upper bound and permissive unknown wrappers', () => {
  assert.equal(parseSemver('agy v1.6.2'), '1.6.2');
  assert.equal(parseSemver('2.1.259 (Claude Code)'), '2.1.259');
  assert.equal(parseSemver('mock'), null);
  assert.equal(compareSemver('2.1.99', '2.1.259'), -1);
  assert.equal(compareSemver('2.1.259-rc.11', '2.1.259-rc.2'), 1);
  assert.equal(compareSemver('2.1.259+build.4', '2.1.259'), 0);
  assert.equal(meetsMinVersion('2.1.259-beta', '2.1.259'), false);
  for (const v of ['mock', null, '2.1.259', '99.0.0']) assert.equal(meetsMinVersion(v, '2.1.259'), true);
});

test('#16 CLI probes, known-old Claude blocked before execution even without a prior probe', async t => {
  const dir = temp(t);
  const paths = getDataPaths(join(dir, 'data'));
  const bin = join(dir, 'cli');
  const log = join(dir, 'args');
  function version(value) {
    writeFileSync(bin, '#!/bin/sh\necho "$*" >> "' + log + '"\necho "' + value + '"\n', { mode: 0o700 });
  }
  version('2.1.258 (Claude Code)');
  const claude = createClaudeBackend({ paths, claudeBin: bin });
  await assert.rejects(claude.execute({}), { code: 'claude-version-too-old' });
  const old = await claude.probe();
  assert.equal(old.semver, '2.1.258');
  assert.equal(old.capabilities.permissionPromptsNone, false);
  assert.match(old.warnings[0], /2\.1\.259/);
  assert.doesNotMatch(readFileSync(log, 'utf8'), /--permission-prompts/);
  version('99.0.0');
  assert.equal((await claude.probe()).capabilities.permissionPromptsNone, true);
  const codex = createCodexBackend({ paths, codexBin: bin });
  assert.equal((await codex.probe()).semver, '99.0.0');
  version('codex-cli 0.39.0');
  const earlier = await codex.probe();
  assert.equal(earlier.available, true);
  assert.equal(earlier.capabilities.meetsExecBaseline, false);
  version('mock');
  assert.equal((await codex.probe()).capabilities.meetsExecBaseline, true);
  assert.equal((await claude.probe()).capabilities.permissionPromptsNone, true);
  const agy = createAgyBackend({ paths, agyBin: bin });
  assert.equal((await agy.probe()).capabilities.acpProbe, true);
  version('agy v1.5.28');
  assert.equal((await agy.probe()).capabilities.acpProbe, false);
});

test('a steer that fell back to the queue can be repeated with the same key', async t => {
  const { start, call, orch } = await fixture(t);
  orch.settingsStore.update({ platforms: { codex: { experimentalAppServer: false } } }, orch.settingsStore.get().version);
  const { sessionId, runId } = await start();
  const args = { operation: 'steer', sessionId, prompt: 'change', expectedRunId: runId, idempotencyKey: 'same' };
  assert.equal((await call('subagent_run', args)).mode, 'queued');
  assert.equal((await call('subagent_run', args)).queued.deduplicated, true);
  for (const other of [{ prompt: 'other' }, { expectedRunId: 'another-run' }, { fallback: 'reject' }])
    await assert.rejects(call('subagent_run', { ...args, ...other }), { code: 'idempotency-conflict' });
  assert.equal((await orch.getQueuedFollowUp({ sessionId })).queuedFollowUps.length, 1);
});

test('a run that ends while it is being replaced keeps its wakeup for the new instruction', async t => {
  const { start, orch } = await fixture(t);
  const { sessionId, runId } = await start();
  const released = t.mock.method(orch, '_releaseWakeTransfer', () => {});
  t.mock.method(orch, '_scheduleFollowUp', () => {});
  const queued = { wakeHoldFromRunId: runId };
  const entry = orch.activeRuns.get(runId);
  entry.settling = true;
  await orch._interruptSteer(sessionId, runId, queued, 'c');
  assert.equal(released.mock.callCount(), 0);
  entry.settling = false;
  entry.executionPhase = 'verifying';
  await orch._interruptSteer(sessionId, runId, queued, 'c');
  assert.equal(released.mock.callCount(), 1);
  delete entry.executionPhase;
});
