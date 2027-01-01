import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CdpHostBridge } from '../src/core/cdp-bridge.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { OwnerLock } from '../src/core/owner-lock.mjs';
import { DbClient } from '../src/db/client.mjs';
import { LIMITS, PLUGIN_VERSION, getDataPaths } from '../src/shared/constants.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';

const GEMINI = 'gemini-desktop';
const sourceWorker = new URL('../src/db/worker.mjs', import.meta.url);

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'agy-batch-g-'));
}

async function fixture(t, backends = {}) {
  const cwd = tempDir();
  const paths = getDataPaths(cwd);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir, workerPath: sourceWorker });
  const eventBus = new EventBus(db);
  const settingsStore = new SettingsStore(paths.settingsJson);
  const orchestrator = new Orchestrator({ db, eventBus, settingsStore, paths, backends });
  const daemon = new SubagentsDaemon({ dataDir: cwd, enableCdpBridge: false });
  Object.assign(daemon, { orchestrator, db, settingsStore });
  const bridge = new CdpHostBridge({ orchestrator, eventBus, buildStatusPayload: () => daemon._buildStatusPayload() });
  t.after(async () => {
    await bridge.stop();
    await orchestrator.shutdown();
    await db.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  await db.start();
  return { cwd, paths, db, eventBus, settingsStore, orchestrator, daemon, bridge };
}

async function seed(db, cwd, sessionId, { backend = 'codex', conversationId = 'conv', suffix = '1', status = 'completed', worktree } = {}) {
  const runId = `${sessionId}_${suffix}`;
  await db.call('acceptRun', {
    session: {
      sessionId, backend, conversationId, cwd, effectiveCwd: cwd, title: '提示缓存命中', permission: 'workspace-exec',
      backendSessionId: `provider-${sessionId}`
    },
    run: { runId, permission: 'workspace-exec', promptSummary: `提示缓存命中 ${suffix}` },
    worktree
  });
  if (status !== 'queued') {
    await db.call('finalizeRun', { sessionId, runId, status, finalText: `结果 ${suffix}` });
  }
  return runId;
}

async function cdpCall(bridge, method, params = {}, sess = {}) {
  let reply;
  sess.sendRpcReply = (_id, result) => { reply = result; };
  await bridge._handleRpc(sess, { id: 1, method, params });
  if (reply.error) throw Object.assign(new Error(reply.error), { code: reply.code });
  return reply;
}

async function udsCall(daemon, method, params, lines = [], role = 'sidecar-proxy') {
  await daemon._processUdsMessage({ id: 42, method, params }, {
    isAuthenticated: () => true, getRole: () => role, getPeer: () => ({ role, hostKind: 'antigravity', ownerKey: '' }), socket: { destroyed: false },
    activeWaitIds: new Set(), cancelledWaitIds: new Set(), sendLine: msg => lines.push(msg)
  });
  const reply = lines.at(-1);
  if (!reply.ok) throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
  return reply.result;
}

test('G-C1 grants eligible waiters in FIFO order under both limits', async t => {
  const { orchestrator: o, settingsStore } = await fixture(t);
  const setLimits = (global, gemini) => o.onSettingsUpdated(settingsStore.update({
    global: { maxConcurrent: global }, platforms: { [GEMINI]: { maxConcurrent: gemini } }
  }, settingsStore.get().version));
  setLimits(1, 1);
  await o.acquireSlot(undefined, GEMINI);
  const grants = [];
  const acquire = (backend, label, signal) => o.acquireSlot(signal, backend).then(() => grants.push(label));
  const blockedGemini = acquire(GEMINI, 'gemini');
  const abort = new AbortController();
  const abortedGemini = assert.rejects(acquire(GEMINI, 'aborted', abort.signal), { code: 'aborted' });
  const claude = acquire('claude', 'claude');
  const codex = acquire('codex', 'codex');
  abort.abort();
  await abortedGemini;
  setLimits(3, 1);
  await Promise.all([claude, codex]);
  assert.deepEqual(grants, ['claude', 'codex']);
  assert.equal(o.heldSlotsByBackend.get(GEMINI), 1);
  setLimits(3, 2);
  assert.equal(o.slotWaiters.length, 1);
  o.releaseSlot('claude');
  await blockedGemini;
  assert.deepEqual(grants, ['claude', 'codex', 'gemini']);
  o.releaseSlot(GEMINI);
  o.releaseSlot(GEMINI);
  o.releaseSlot('codex');
  assert.equal(o.heldSlots, 0);
  assert.equal(o.heldSlotsByBackend.size, 0);
});

test('G-C1 recovered and newly isolated Gemini runs hold capacity until reclamation', async t => {
  let reconcile;
  const { cwd, db, eventBus, orchestrator: o, settingsStore } = await fixture(t, {
    [GEMINI]: {
      reconcileCancellation: async () => false,
      holdRecoveredRun: (_runId, _settings, reclaim) => { reconcile = reclaim; },
      execute: async () => ({ status: 'cancel_unconfirmed' })
    }
  });
  settingsStore.update({ global: { maxConcurrent: 2 }, platforms: { [GEMINI]: { maxConcurrent: 1 } } }, settingsStore.get().version);
  const recovered = await seed(db, cwd, 'recovered', { backend: GEMINI, status: 'cancel_unconfirmed' });
  await o.reconcileOrphans();
  assert.ok(o.isolatedSlots.has(recovered));
  assert.equal(o.isolatedSlotsByBackend.get(GEMINI), 1);
  const run = await o.run({ cwd, backend: GEMINI, permission: 'read-only', prompt: 'Hold newly isolated slot' });
  const done = o.runPromises.get(run.runId);
  assert.equal(o.slotWaiters.length, 1);
  await o.acquireSlot(undefined, 'codex');
  assert.equal(o.heldSlots, 2);
  reconcile();
  await done;
  assert.deepEqual([...o.isolatedSlots], [run.runId]);
  assert.equal(o.isolatedSlotsByBackend.get(GEMINI), 1);
  assert.equal(o.heldSlotsByBackend.get(GEMINI), 1);
  o.releaseSlot(GEMINI);
  assert.equal(o.heldSlots, 2);
  const reclaimed = Promise.withResolvers();
  const unsubscribe = eventBus.subscribe(msg => {
    if (msg.runId === run.runId && msg.status === 'interrupted') reclaimed.resolve();
  });
  assert.equal(o.reclaimIsolatedSlot(run.runId), true);
  await reclaimed.promise;
  unsubscribe();
  o.releaseSlot('codex');
  assert.equal(o.heldSlots, 0);
  assert.equal(o.isolatedSlotsByBackend.size, 0);
});

test('G-C2 list joins preserve latest turn, usage, search, filters and keyset order', async t => {
  const { cwd, paths, db, eventBus } = await fixture(t);
  const worktree = {
    repoCommonDir: cwd, sourceCwd: cwd, worktreePath: cwd, branchName: 'agysub/example',
    baseSha: 'base', baseMode: 'head'
  };
  const first = await seed(db, cwd, 'z_active', { worktree });
  const latest = await seed(db, cwd, 'z_active', { suffix: '2' });
  await seed(db, cwd, 'a_other');
  await seed(db, cwd, 'archived', { backend: 'claude', conversationId: 'elsewhere' });
  await db.call('setSessionArchived', { sessionId: 'archived' });
  const usage = {
    inputTokens: 100, cacheReadTokens: 60, cacheCreateTokens: 40, outputTokens: 9, cacheTtl: '1h',
    contextTokens: 850, contextWindow: 2000, compactWindow: 1000, compactSource: 'test', speedTps: 31.5
  };
  await db.call('upsertUsage', { runId: first, sessionId: 'z_active', backend: 'codex', ...usage });
  await db.call('upsertUsage', { runId: latest, sessionId: 'z_active', backend: 'codex', inputTokens: 100 });
  eventBus.emitStatusLine(first, '旧状态');
  eventBus.emitStatusLine(latest, '最新状态');
  await eventBus.flush({ strict: true });
  const raw = new DatabaseSync(paths.stateDb);
  try {
    raw.exec("UPDATE sessions SET updated_at = 123, turn_count = 99 WHERE session_id IN ('z_active', 'a_other')");
    raw.exec("UPDATE runs SET status = 'running' WHERE run_id = 'z_active_1'");
    raw.exec("UPDATE usage_metrics SET updated_at = 10 WHERE run_id = 'z_active_1'");
    raw.exec("UPDATE usage_metrics SET updated_at = 9 WHERE run_id = 'z_active_2'");
  } finally {
    raw.close();
  }
  const query = { query: '缓存', backend: 'codex', conversationId: 'conv', status: 'idle', limit: 1 };
  const page = await db.call('listSessions', query);
  assert.equal(page.nextCursor, '123:z_active');
  const [row] = page.sessions;
  assert.equal(row.latestRunId, latest);
  assert.equal(row.latestRunStatus, 'completed');
  assert.equal(row.latestStatusPhase, 'done');
  assert.equal(row.latestSummary, '结果 2');
  assert.equal(row.latestStatusLine, '最新状态');
  assert.equal(row.worktreeBranch, 'agysub/example');
  assert.equal(row.worktreeStatus, 'active');
  assert.equal(row.hasActiveRun, true);
  assert.equal(row.turnCount, 99);
  assert.deepEqual(row.tokens, { input: 200, cacheRead: 60, cacheCreate: 40, output: 9 });
  assert.equal(row.cacheHitRatio, 0.2);
  assert.deepEqual(row.contextWindow, { usedTokens: 850, maxTokens: 2000, compactWindow: 1000, compactSource: 'test', compactEnabled: true, compactCount: 0, effectiveMaxTokens: 1000, usedPercent: 42.5 });
  assert.equal(row.speedTps, 31.5);
  const next = await db.call('listSessions', { ...query, cursor: page.nextCursor });
  assert.deepEqual(next.sessions.map(s => s.sessionId), ['a_other']);
  assert.equal(next.sessions[0].hasActiveRun, false);
  assert.equal(next.nextCursor, null);
  const activeOnly = await db.call('listSessions', { activeOnly: true, query: '缓存命中' });
  assert.deepEqual(activeOnly.sessions.map(s => s.sessionId), ['z_active']);
  const unarchived = await db.call('listSessions', { excludeArchived: true });
  assert.equal(unarchived.sessions.length, 2);
  const detail = await db.call('getSessionDetail', { sessionId: row.sessionId });
  assert.equal(detail.runs[1].endedAt, row.latestEndedAt);
  assert.ok(detail.runs[0].endedAt > 0);
  for (const [key, expected] of Object.entries(usage)) assert.equal(detail.runs[0].usage[key], expected);
  assert.equal(detail.runs[1].usage.cacheReadTokens, 0);
});

test('G-C2 CDP idle scans skip snapshots while lifecycle and reinjection refresh them', async t => {
  const list = t.mock.fn(async params => ({ sessions: params.status === 'archived'
    ? [{ sessionId: 'archived' }] : [{ sessionId: 'current' }] }));
  const bridge = new CdpHostBridge({ orchestrator: { list, activeRuns: new Map() } });
  t.after(() => bridge.stop());
  const bundle = { code: '', hash: '1234567890abcdef' };
  t.mock.method(bridge, '_loadNativeUiBundle', () => bundle);
  const target = { id: 'workbench', type: 'page', url: 'http://localhost:1234/', webSocketDebuggerUrl: 'ws://localhost:1234/page' };
  t.mock.method(bridge, '_discoverTargets', async () => [target]);
  let alive = true;
  let delivered = true;
  const pushes = [];
  const sess = {
    origin: 'http://localhost:1234', actionNonce: 'fake-connection', bootstrapHash: bundle.hash,
    async evalExpr(source) {
      if (source.startsWith('Boolean(')) return { result: { value: alive } };
      if (source.includes('"kind":"snapshot"')) pushes.push(source);
      return { result: { value: delivered } };
    },
    close() {}
  };
  bridge.sessions.set('workbench', sess);
  const overview = await cdpCall(bridge, 'sessions.list', { overview: true }, sess);
  assert.deepEqual(overview.sessions.map(s => s.sessionId), ['current']);
  await bridge.pushSnapshotAll();
  assert.ok(list.mock.calls.every(call => call.arguments[0].status !== 'archived'));
  const idleCount = list.mock.callCount();
  await bridge._scanAndAttach();
  assert.equal(list.mock.callCount(), idleCount);

  const withArchives = await cdpCall(bridge, 'sessions.list', { overview: true, includeArchived: true }, sess);
  assert.deepEqual(withArchives.sessions.map(s => s.sessionId), ['current', 'archived']);
  bridge._onBusMessage({ kind: 'run_status', runId: 'run', sessionId: 'current', status: 'completed' });
  await delay(250);
  assert.match(pushes.at(-1), /"sessionId":"archived"/);
  const beforeReinject = pushes.length;
  alive = false;
  delivered = false;
  await bridge._scanAndAttach();
  assert.equal(pushes.length, beforeReinject + 1);
  assert.notEqual(bridge.summaryRevision, bridge.lastPushedSummaryRevision);
  alive = true;
  delivered = true;
  await bridge._scanAndAttach();
  assert.equal(pushes.length, beforeReinject + 2);
  assert.equal(bridge.summaryRevision, bridge.lastPushedSummaryRevision);
});

test('G-C3 worker errors and exits reject pending RPCs and restart with backoff', { timeout: 6000 }, async t => {
  const workerPath = new URL(`data:text/javascript,${encodeURIComponent(`
    import { parentPort } from 'node:worker_threads';
    parentPort.on('message', ({ id, method }) => {
      if (method === 'exit') process.exit(17);
      if (method === 'error') throw new Error('worker test crash');
      parentPort.postMessage({ id, ok: true, result: method });
    });
    parentPort.postMessage({ ready: true });
  `)}`);
  const db = new DbClient({ workerPath });
  const keepAlive = setInterval(() => {}, 1000);
  t.after(async () => {
    clearInterval(keepAlive);
    await db.close();
  });
  await db.start();
  const first = db.worker;
  await Promise.all([
    assert.rejects(db.call('exit'), { code: 'db-worker-exited', message: /code=17/ }),
    assert.rejects(db.call('health'), { code: 'db-worker-exited' })
  ]);
  assert.equal(db.restart.timer.hasRef(), false);
  assert.equal(db.restartDelay, 200);
  await db.restart.promise;
  assert.notEqual(db.worker, first);
  await assert.rejects(db.call('error'), { code: 'db-worker-exited', message: /worker test crash/ });
  assert.equal(db.restartDelay, 400);
  assert.equal(await db.call('health'), 'health');
  assert.equal(db.restartDelay, 100);
  await assert.rejects(db.call('exit'), { code: 'db-worker-exited' });
  const waiting = assert.rejects(db.call('health'), { code: 'db-worker-exited' });
  await db.close();
  await waiting;
  await delay(125);
  assert.equal(db.restart, null);
  assert.equal(db.worker, null);
});

test('G-C3 close forces a worker that never replies to shutdown to terminate', { timeout: 30_000 }, async t => {
  const workerPath = new URL(`data:text/javascript,${encodeURIComponent(`
    import { parentPort } from 'node:worker_threads';
    parentPort.on('message', () => {});
    parentPort.postMessage({ ready: true });
  `)}`);
  const db = new DbClient({ workerPath });
  t.after(() => db.close());
  await db.start();
  const exited = once(db.worker, 'exit');
  const priorRpc = assert.rejects(db.call('health'), { code: 'db-worker-exited' });
  const start = performance.now();
  await db.close();
  assert.ok(performance.now() - start < 4500);
  await exited;
  await priorRpc;
  assert.equal(db.worker, null);
  assert.equal(db.restart, null);
});

test('G-C3 owner contention stays quiet while corrupt epochs and database faults are classified', t => {
  const dir = tempDir();
  const lock = new OwnerLock(join(dir, 'owner.lock.db'));
  const other = new OwnerLock(lock.lockDbPath);
  t.after(() => {
    lock.release();
    other.release();
    rmSync(dir, { force: true, recursive: true });
  });
  const warn = t.mock.method(console, 'error', () => {});
  assert.deepEqual(lock.tryAcquire(), { acquired: true, ownerEpoch: 1 });
  const busy = other.tryAcquire();
  assert.equal(busy.acquired, false);
  assert.equal(busy.ownerEpoch, 0);
  assert.equal(busy.contended, true);
  assert.match(busy.errorCode, /^SQLITE_(BUSY|LOCKED)$/);
  assert.equal(warn.mock.callCount(), 0);

  lock.release();
  writeFileSync(lock.epochFilePath, 'invalid');
  assert.deepEqual(other.tryAcquire(), {
    acquired: false, ownerEpoch: 0, contended: false, errorCode: 'owner-epoch-corrupt',
    errorMessage: 'Invalid persisted owner.epoch value.'
  });
  assert.equal(warn.mock.callCount(), 1);
  writeFileSync(lock.epochFilePath, '1');
  writeFileSync(lock.lockDbPath, 'not a database');
  const corrupt = other.tryAcquire();
  assert.equal(corrupt.contended, false);
  assert.match(corrupt.errorCode, /^SQLITE_(CORRUPT|NOTADB)$/);
  assert.equal(warn.mock.callCount(), 2);
});

test('G-C4 caches UTF-8 encoding across coalescing, persistence retries and deduplication', async t => {
  const writes = [];
  const db = { async call(_method, { items }) {
    writes.push(items);
    if (writes.length === 1) throw new Error('retry');
  } };
  const bus = new EventBus(db);
  const encode = t.mock.method(JSON, 'stringify');
  const seen = [];
  bus.subscribe(msg => seen.push(msg.event));
  const original = { itemId: 'live', type: 'text', status: 'running', payload: { text: '汉字🙂' } };
  const first = bus.emit('run', original);
  assert.equal(bus.emit('run', original), first);
  const update = bus.emit('run', { ...original, payload: { text: '更新🙂' } });
  assert.deepEqual(seen, [first, update]);
  assert.equal(Object.hasOwn(update, 'payloadJson'), false);
  assert.equal(bus.pendingBytes, Buffer.byteLength('{"text":"更新🙂"}'));
  await assert.rejects(bus.flush({ strict: true }), /retry/);
  assert.equal(bus.pendingBytes, Buffer.byteLength('{"text":"更新🙂"}'));
  await bus.flush({ strict: true });
  assert.equal(encode.mock.callCount(), 3);
  assert.equal(writes[0][0].payloadJson, '{"text":"更新🙂"}');
  assert.equal(writes[1][0].payloadJson, writes[0][0].payloadJson);
  assert.equal(bus.pendingBytes, 0);
});

test('G-C5 caches bound diff pages and preflights merge without changing source HEAD, files or index', { timeout: 60_000 }, async t => {
  const { cwd, db, orchestrator: o, bridge, daemon } = await fixture(t);
  const repo = join(cwd, 'source');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const commit = (message, parent) => {
    git('add', '-A');
    const sha = git('commit-tree', git('write-tree'), ...(parent ? ['-p', parent] : []), '-m', message);
    git('update-ref', 'HEAD', sha);
    return sha;
  };
  git('init', '-q');
  git('config', 'user.name', '  Source Author  ');
  git('config', 'user.email', 'source-author@example.test');
  const file = '合并 冲突\n记录.txt';
  writeFileSync(join(repo, file), 'base\n');
  const base = commit('base');
  const sessionId = 'worktree_review';
  const worktree = await o.worktrees.createWorktree({ sessionId, backend: 'codex', sourceCwd: repo });
  await seed(db, repo, sessionId, { worktree });
  writeFileSync(join(worktree.worktreePath, file), 'worktree version\n');
  writeFileSync(join(worktree.worktreePath, 'long.txt'), 'diff page content for the native UI\n'.repeat(6500));

  const sealed = t.mock.method(o.worktrees, 'computeSealedTree');
  const first = await cdpCall(bridge, 'worktree.inspect', { sessionId, limit: 65_536 });
  assert.equal(first.diffText.length, 65_536);
  assert.deepEqual(first.mergePreflight, { checked: true, clean: true, conflictFiles: [] });
  const more = await cdpCall(bridge, 'worktree.inspect', {
    sessionId, offset: first.nextOffset, expectedSnapshotHash: first.snapshotHash, limit: 200_000
  });
  assert.equal(more.diffText.length, 131_072);
  const bounded = await udsCall(daemon, 'inspect_worktree', {
    sessionId, offset: more.nextOffset, expectedSnapshotHash: first.snapshotHash, limit: 65_536, maxLimit: 131_072
  });
  assert.equal(bounded.diffText.length, LIMITS.MAX_READ_CHARS);
  assert.equal(sealed.mock.callCount(), 1);
  const refreshed = await o.inspectWorktree({ sessionId });
  assert.strictEqual(refreshed.mergePreflight, first.mergePreflight);
  assert.deepEqual(await o.worktrees.inspectMergePreflight({ base_mode: 'snapshot' }, {}, {}), {
    checked: false, clean: null, conflictFiles: [], reason: 'snapshot-base'
  });

  writeFileSync(join(repo, file), 'different source version\n');
  const conflictHead = commit('conflict', base);
  const review = await o.inspectWorktree({ sessionId });
  assert.equal(review.snapshotHash, first.snapshotHash);
  assert.equal(review.targetHead, conflictHead);
  assert.deepEqual(review.mergePreflight, { checked: true, clean: false, conflictFiles: [file] });
  const bind = info => ({
    sessionId, mode: 'merge', expectedSnapshotHash: info.snapshotHash,
    expectedTargetHead: info.targetHead, expectedTargetRef: info.targetRef
  });
  const indexPath = join(repo, '.git', 'index');
  const stagedBytes = readFileSync(indexPath);
  const refs = git('show-ref');
  const conflict = await o.applyWorktree(bind(review));
  assert.equal(conflict.outcome, 'conflict');
  assert.equal(conflict.abortAttempted, false);
  assert.deepEqual(conflict.conflictFiles, [file]);
  assert.equal(git('rev-parse', 'HEAD'), conflictHead);
  assert.equal(git('show-ref'), refs);
  assert.deepEqual(readFileSync(indexPath), stagedBytes);
  assert.equal(readFileSync(join(repo, file), 'utf8'), 'different source version\n');

  git('reset', '--hard', base);
  writeFileSync(join(repo, 'source-only.txt'), 'source change\n');
  commit('compatible source change', base);
  const cleanReview = await o.inspectWorktree({ sessionId });
  const merged = await o.applyWorktree(bind(cleanReview));
  assert.equal(merged.outcome, 'merged');
  assert.notEqual(merged.mergeHead, merged.commitSha);
  const identity = 'Source Author|source-author@example.test|Source Author|source-author@example.test';
  for (const sha of [merged.commitSha, merged.mergeHead]) {
    assert.equal(git('show', '-s', '--format=%an|%ae|%cn|%ce', sha), identity);
  }
});

test('G-C6 retry compares revisions, clears stored errors and dispatches the original prompt once', async t => {
  const dispatched = Promise.withResolvers();
  const execute = t.mock.fn(async ({ runId, prompt }) => {
    dispatched.resolve({ runId, prompt });
    return { status: 'completed', finalText: 'retried' };
  });
  const { cwd, db, orchestrator: o, daemon, bridge } = await fixture(t, { codex: { execute } });
  const sessionId = 'retry';
  await seed(db, cwd, sessionId);
  await assert.rejects(cdpCall(bridge, 'runs.queue.retry', { sessionId }), { code: 'queue-empty' });
  const params = { sessionId, prompt: 'original follow-up' };
  o.worktreeOpsInFlight.add(sessionId);
  const enqueued = await o.enqueue(params);
  await db.call('failQueuedFollowUp', {
    sessionId, revision: enqueued.queued.revision, code: 'backend-unavailable', message: 'backend offline'
  });
  const failed = await o.getQueuedFollowUp({ sessionId });
  await assert.rejects(udsCall(daemon, 'runs.queue.retry', { sessionId, expectedRevision: 'stale' }), {
    code: 'queue-revision-mismatch'
  });
  assert.deepEqual(await o.getQueuedFollowUp({ sessionId }), failed);
  const retry = await udsCall(daemon, 'runs.queue.retry', { sessionId, expectedRevision: failed.queued.revision });
  assert.equal(retry.ok, true);
  assert.equal(retry.queued.error, null);
  assert.notEqual(retry.queued.revision, failed.queued.revision);
  assert.equal(retry.queued.text, params.prompt);
  o.worktreeOpsInFlight.delete(sessionId);
  await cdpCall(bridge, 'runs.queue.retry', { sessionId, expectedRevision: retry.queued.revision });
  const started = await dispatched.promise;
  await o.runPromises.get(started.runId);
  assert.equal(started.prompt, params.prompt);
  assert.equal(execute.mock.callCount(), 1);
  assert.equal((await o.getQueuedFollowUp({ sessionId })).queued, null);
});

test('G-C6 Native UI runs.start forwards optional permission and web search as provided', async t => {
  const run = t.mock.fn(async () => ({}));
  const bridge = new CdpHostBridge({ orchestrator: { run, db: { call: async () => true } } });
  t.after(() => bridge.stop());
  await cdpCall(bridge, 'runs.start', { sessionId: 'resume' });
  assert.deepEqual(run.mock.calls[0].arguments[0], { sessionId: 'resume', waitMs: 0, notifyOnComplete: false, noNativeWake: true });
  await cdpCall(bridge, 'runs.start', { permission: 'read-only', allowWebSearch: false });
  assert.equal(run.mock.calls[1].arguments[0].permission, 'read-only');
  assert.equal(run.mock.calls[1].arguments[0].allowWebSearch, false);
});

test('G-C7 compact steps are Unicode-safe and paginated with full tool payloads still readable', async t => {
  const { cwd, db, eventBus, orchestrator } = await fixture(t);
  const runId = await seed(db, cwd, 'steps');
  const output = 'output blob '.repeat(1000);
  const tool = {
    name: 'Bash', target: '路'.repeat(159) + '🙂 then more', args: { input: 'arg blob '.repeat(1000) },
    durationMs: 20, exitCode: 0, isError: false, output, argsTruncated: true
  };
  eventBus.emit(runId, { itemId: 'tool:1', type: 'tool_call', status: 'running', payload: tool });
  eventBus.emit(runId, { itemId: 'text:1', type: 'thinking', payload: { text: '字'.repeat(179) + '🙂 more' } });
  eventBus.emit(runId, { itemId: 'tool:1', type: 'tool_call_update', status: 'ok', payload: tool });
  await eventBus.flush({ strict: true });
  let offset = 0;
  let text = '';
  do {
    const page = await orchestrator.read({ runId, section: 'steps', limit: 256, offset });
    assert.equal(page.found, true);
    assert.equal(page.totalItems, 2);
    assert.equal(page.text.isWellFormed(), true);
    text += page.text;
    offset = page.nextOffset;
    if (offset === null) assert.equal(page.totalChars, text.length);
  } while (offset !== null);
  assert.ok(text.length < 1000);
  assert.ok(!text.includes('arg blob') && !text.includes('output blob'));
  const [step, thinking] = JSON.parse(text);
  const { createdAt, updatedAt, ...metadata } = step;
  assert.ok(createdAt > 0 && updatedAt >= createdAt);
  assert.deepEqual(metadata, {
    itemId: 'tool:1', seq: 1, updatedSeq: 3, type: 'tool_call_update', status: 'ok', name: 'Bash',
    target: '路'.repeat(159), durationMs: 20, exitCode: 0, isError: false, outputChars: output.length, argsTruncated: true
  });
  assert.equal(thinking.textPreview, '字'.repeat(179));
  const full = await orchestrator.read({ runId, section: 'tool', itemId: 'tool:1', limit: LIMITS.MAX_READ_CHARS });
  assert.deepEqual(JSON.parse(full.text).payload, tool);
});

test('G-C8 UDS subagent_run forwards requested progress before the final response', async t => {
  const { cwd, daemon } = await fixture(t, {
    codex: {
      async execute({ onStatusLine }) {
        onStatusLine('adapter progress');
        await delay(30);
        return { status: 'completed', finalText: 'complete' };
      }
    }
  });
  const params = { cwd, backend: 'codex', prompt: 'run', waitMs: 2500 };
  const lines = [];
  const reply = await udsCall(daemon, 'subagent_run', { ...params, reportProgress: true }, lines, 'mcp');
  assert.equal(reply.waitResult.results[0].status, 'completed');
  const updates = lines.slice(0, -1);
  assert.ok(updates.some(update => update.text === 'adapter progress'));
  for (const [index, update] of updates.entries()) {
    assert.equal(update.id, 42);
    assert.equal(update.type, 'wait_progress');
    assert.equal(update.runId, reply.runId);
    assert.equal(update.progress, index + 1);
  }
  const silent = [];
  await udsCall(daemon, 'subagent_run', params, silent, 'mcp');
  assert.equal(silent.length, 1);
});

test('G-C8 status.get reports storage, wakeup and CDP counts without carrying credentials', async t => {
  const { paths, daemon, bridge } = await fixture(t);
  writeFileSync(join(paths.backupsDir, 'state-20261210.db'), 'backup');
  writeFileSync(join(paths.backupsDir, 'state-20261211.db.tmp'), 'temp');
  daemon.ownerEpoch = 17;
  daemon.wakeupManager = {
    isPushCapable: () => true,
    getFailedWakeups: () => [{ lastError: 'sensitive-failed-wakeup' }],
    batches: new Map([['a', { state: 'armed' }], ['b', { state: 'failed' }]])
  };
  t.mock.method(bridge, '_loadNativeUiBundle', () => ({ hash: '1234567890abcdefdeadbeef' }));
  bridge.sessions.set('page', { actionNonce: 'sensitive-action-nonce', async evalExpr() {}, close() {} });
  const noBridge = await udsCall(daemon, 'daemon_status');
  assert.deepEqual(noBridge.cdp, { attachedTargets: 0, bundleHash: '', nativeUiVersion: null });
  daemon.cdpBridge = bridge;
  const status = await cdpCall(bridge, 'status.get');
  assert.equal(status.pid, process.pid);
  assert.equal(status.ownerEpoch, 17);
  assert.equal(status.version, PLUGIN_VERSION);
  assert.equal(status.nativeWakeCapable, true);
  assert.equal(status.failedWakeupsCount, 1);
  assert.deepEqual(status.wakeup, { nativePushAvailable: true, failedWakeupsCount: 1, armedBatchesCount: 1 });
  assert.ok(status.storage.dbBytes > 0 && status.storage.walBytes > 0);
  assert.equal(status.storage.backupBytes, 6);
  assert.equal(status.storage.backupCount, 1);
  assert.equal(status.cdp.attachedTargets, 1);
  assert.equal(status.cdp.bundleHash, '1234567890abcdef');
  assert.ok(Number.isInteger(status.cdp.nativeUiVersion));
  assert.doesNotMatch(JSON.stringify(status), /sensitive-|token/i);
});

test('G-C8 Gemini maintenance GC protects SQLite attention states and in-memory runs', async t => {
  const gcExpiredArtifacts = t.mock.fn(async () => {});
  const { cwd, db, orchestrator: o, daemon } = await fixture(t, { [GEMINI]: { gcExpiredArtifacts } });
  for (const status of ['queued', 'input_required', 'auth_required', 'cancel_unconfirmed', 'completed']) {
    await seed(db, cwd, status, { backend: GEMINI, status });
  }
  await seed(db, cwd, 'codex_input', { status: 'input_required' });
  o.startingSessionRuns.add('starting_mem');
  o.unconfirmedRunsMeta.set('isolated_mem', { sessionId: 'isolated_session', backend: GEMINI });
  daemon.isOwner = true;
  await daemon._runGeminiGc();
  const [{ retentionDays, protectedSessionIds, protectedRunIds }] = gcExpiredArtifacts.mock.calls[0].arguments;
  assert.equal(retentionDays, 7);
  assert.deepEqual(protectedSessionIds.sort(), [
    'auth_required', 'cancel_unconfirmed', 'input_required', 'isolated_session', 'queued', 'starting_mem'
  ]);
  assert.deepEqual(protectedRunIds.sort(), ['cancel_unconfirmed_1', 'isolated_mem']);
});
