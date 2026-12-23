import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { dispatchFollowUp } from '../src/core/orchestrator-steer.mjs';
import { WakeupManager } from '../src/core/wakeup.mjs';
import { DbClient } from '../src/db/client.mjs';
import { runMigrations } from '../src/db/schema.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';

const owner = { verified: true, conversationId: 'parent' };

async function fixture(t, workerPath = new URL('../src/db/worker.mjs', import.meta.url)) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'wave-c-')));
  const paths = getDataPaths(join(cwd, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir, workerPath });
  await db.start();
  const sql = new DatabaseSync(paths.stateDb);
  const wake = new WakeupManager({ paths, db, env: {}, retryDelaysMs: [] });
  const pushes = [];
  wake.courier = { available: () => true, async dispatch(b) { pushes.push(b.runIds); } };
  const events = new EventBus(db);
  const launches = [];
  const backend = {
    async execute(ctx) {
      if (!ctx.isResume) await ctx.onBackendSessionId('thread-' + ctx.runId);
      const gate = Promise.withResolvers();
      ctx.registerAbortHandler(async () => {
        gate.resolve({ status: 'interrupted' });
        return { status: 'interrupted' };
      });
      launches.push({ ...ctx, finish: () => gate.resolve({ status: 'completed', finalText: ctx.prompt }) });
      return gate.promise;
    }
  };
  const orch = new Orchestrator({ db, paths, settingsStore: new SettingsStore(paths.settingsJson),
    eventBus: events, wakeupManager: wake, backends: { codex: backend } });
  t.after(async () => {
    wake.suppressAllForShutdown();
    await orch.shutdown();
    sql.close();
    await db.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const start = async (params = {}) => {
    const r = await orch.run({ cwd, backend: 'codex', permission: 'read-only', prompt: 'initial', ...params });
    await t.waitFor(() => assert.ok(launches.some(l => l.runId === r.runId)));
    return r;
  };
  const finish = async runId => {
    launches.find(r => r.runId === runId).finish();
    await orch.runPromises.get(runId);
  };
  const seed = async (sessionId, runId, extra = {}) => {
    const session = { sessionId, backend: 'codex', cwd, effectiveCwd: cwd, permission: 'read-only',
      backendSessionId: 'thread', startFingerprint: {}, ...extra };
    await db.call('acceptRun', { session, run: { runId, permission: session.permission, status: 'running' } });
    return session;
  };
  return { db, sql, orch, events, wake, pushes, cwd, start, finish, launches, seed };
}

test('P1-01 receipts survive edits, rollback, dispatch, worker restart and stale expectedRunId', async t => {
  const { db, sql, orch, start, finish, launches } = await fixture(t);
  const { sessionId, runId } = await start();
  const request = { operation: 'enqueue', sessionId, expectedRunId: runId, idempotencyKey: 'once',
    prompt: 'sk-' + 'A'.repeat(38), notifyOnComplete: false };
  const { queued: { item } } = await dispatchFollowUp(orch, request);
  await assert.rejects(dispatchFollowUp(orch, { ...request, prompt: 'sk-' + 'B'.repeat(38) }),
    { code: 'idempotency-conflict' });
  const edited = await orch.updateQueuedFollowUp({ sessionId, itemId: item.itemId,
    expectedRevision: item.revision, prompt: 'edited' });
  const session = await db.call('getSession', { sessionId });
  await assert.rejects(db.call('acceptRun', { session, run: { runId: 'blocked', permission: session.permission },
    queuedFollowUpRevision: edited.queued.item.revision, queuedFollowUpItemId: item.itemId }), { code: 'session-busy' });
  assert.equal(sql.prepare('SELECT count(*) n FROM follow_up_receipts').get().n, 0);
  await finish(runId);
  await t.waitFor(() => assert.equal(launches.length, 2));
  const next = launches[1];
  assert.equal(next.prompt, 'edited');
  await finish(next.runId);
  await orch.followUpDrains.get(sessionId)?.promise;
  await db.close();
  await db.start();
  const receipt = sql.prepare('SELECT * FROM follow_up_receipts').get();
  assert.equal(receipt.run_id, next.runId);
  assert.match(receipt.request_digest, /^[a-f0-9]{64}$/);
  orch._reserve = assert.fail;
  for (const retry of await Promise.all([dispatchFollowUp(orch, request), dispatchFollowUp(orch, request)])) {
    assert.equal(retry.queued.deduplicated, true);
    assert.equal(retry.runId, next.runId);
  }
  for (const change of [{ prompt: 'edited' }, { permission: 'read-only' }, { notifyOnComplete: true }]) {
    await assert.rejects(dispatchFollowUp(orch, { ...request, ...change }), { code: 'idempotency-conflict' });
  }
  assert.equal((await db.call('enqueueFollowUp', { sessionId, commandId: 'once',
    prompt: request.prompt, notifyParent: false, expectedRunId: runId })).runId, next.runId);
  assert.equal((await orch.getQueuedFollowUp({ sessionId })).queued, null);
  assert.equal(launches.length, 2);
});

test('P1-02 lost conditional finalize reply releases only the confirmed interrupted isolation once', async t => {
  const { orch, db, seed } = await fixture(t);
  const sessionId = 'session', runId = 'isolated';
  await seed(sessionId, runId);
  const meta = { backend: 'codex', sessionId };
  orch._holdSlot('codex');
  orch._isolateSlot(runId, 'codex', true, sessionId);
  orch.unconfirmedRunsMeta.set(runId, meta);
  orch.activeSessionRuns.set(sessionId, runId);
  orch.reclaimIsolatedSlot(runId);
  await t.waitFor(() => assert.equal(meta.reclaiming, false));
  assert.equal(orch.heldSlots, 1, 'running is not the target state');
  await db.call('finalizeRun', { sessionId, runId, status: 'cancel_unconfirmed' });
  let writes = 0;
  const call = db.call.bind(db);
  t.mock.method(db, 'call', async (method, args) => {
    const result = await call(method, args);
    if (method === 'finalizeRun' && ++writes === 1) throw new Error('reply lost');
    return result;
  });
  assert.equal(orch.reclaimIsolatedSlot(runId), true);
  assert.equal(orch.reclaimIsolatedSlot(runId), false);
  await t.waitFor(() => assert.equal(orch.heldSlots, 0));
  assert.equal(writes, 2);
  assert.equal((await db.call('getRun', { runId })).status, 'interrupted');
  for (const map of [orch.isolatedSlots, orch.isolatedSlotMeta, orch.activeSessionRuns,
    orch.unconfirmedRunsMeta, orch.heldSlotsByBackend, orch.isolatedSlotsByBackend]) assert.equal(map.size, 0);
  assert.equal(orch.reclaimIsolatedSlot(runId), false);
});

test('P1-03 lost accept replies recover new, resume, queued wake transfer and fork exactly once', async t => {
  const { orch, db, events, wake, start, launches, finish } = await fixture(t);
  const call = db.call.bind(db);
  const accepted = [];
  t.mock.method(db, 'call', async (method, params) => {
    const result = await call(method, params);
    if (method !== 'acceptRun') return result;
    accepted.push(result.response.runId);
    throw Object.assign(new Error('lost commit reply'), { code: 'db-worker-exited' });
  });
  const first = await start();
  await finish(first.runId);
  const { sessionId, runId } = await start({ sessionId: first.sessionId, prompt: 'resume' });
  const { batchId } = await wake.armBatch({ owner, runIds: [runId] });
  await orch.enqueue({ sessionId, commandId: 'cmd', prompt: 'queue' });
  await finish(runId);
  await t.waitFor(() => assert.equal(launches.length, 3));
  const next = launches[2];
  assert.equal(next.turn, 3);
  assert.equal(events.resolveEffectiveRunId(runId), next.runId);
  assert.equal(wake.deferredRuns.has(runId), false);
  assert.deepEqual(wake.batches.get(batchId).runIds, [next.runId]);
  await finish(next.runId);
  const child = await orch.fork({ sessionId, prompt: 'fork' });
  await t.waitFor(() => assert.equal(launches.length, 4));
  assert.equal(launches[3].isFork, true);
  assert.deepEqual(accepted, launches.map(l => l.runId));
  assert.equal(new Set(accepted).size, 4);
  await finish(child.runId);
});

test('P1-03 mismatched identity, running status or PID never authorize recovery', async t => {
  const { db, orch, cwd, launches } = await fixture(t);
  const call = db.call.bind(db);
  let change;
  t.mock.method(db, 'call', async (method, params) => {
    if (method === 'acceptRun') {
      await call(method, params);
      throw new Error('ambiguous');
    }
    const result = await call(method, params);
    return method === 'getRun' ? { ...result, ...change } : result;
  });
  for (change of [{ runId: 'other' }, { sessionId: 'other' }, { backend: 'agy' }, { status: 'running' }, { pid: 123 }]) {
    await assert.rejects(orch.run({ cwd, backend: 'codex', permission: 'read-only', prompt: JSON.stringify(change) }), /ambiguous/);
  }
  assert.equal(launches.length, 0);
});

test('P1-04 each committed v1 through v8 migration can resume into the additive schema', () => {
  for (let version = 1; version <= 8; version++) {
    const sql = new DatabaseSync(':memory:');
    const stop = new Error('stop after commit');
    try {
      const partial = {
        prepare: sql.prepare.bind(sql),
        exec(statement) {
          sql.exec(statement);
          if (statement === 'COMMIT' && sql.prepare('PRAGMA user_version').get().user_version === version) throw stop;
        }
      };
      assert.throws(() => runMigrations(partial), err => err === stop);
      runMigrations(sql);
      runMigrations(sql);
      assert.equal(sql.prepare('PRAGMA user_version').get().user_version, 8);
      assert.ok(sql.prepare('PRAGMA table_info(steer_deliveries)').all().some(c => c.name === 'fallback'));
      assert.ok(sql.prepare('PRAGMA table_info(follow_up_receipts)').all().some(c => c.name === 'request_digest'));
    } finally {
      sql.close();
    }
  }
});

test('P1-04 additive v8 repair preserves prepared reject and quarantines sending', async t => {
  const { sql, seed, db } = await fixture(t);
  sql.exec('ALTER TABLE steer_deliveries DROP COLUMN fallback; ALTER TABLE queued_follow_up_items DROP COLUMN request_digest; DROP TABLE follow_up_receipts');
  runMigrations(sql);
  runMigrations(sql);
  assert.equal(sql.prepare('PRAGMA user_version').get().user_version, 8);
  await seed('session', 'run');
  for (const commandId of ['reject', 'sending', 'queue']) {
    const params = { sessionId: 'session', runId: 'run', commandId, turnId: 'turn',
      permission: 'read-only', digest: commandId, prompt: commandId, fallback: commandId === 'queue' ? 'queue' : 'reject' };
    await db.call('prepareNativeSteer', params);
    if (commandId === 'sending') await db.call('markNativeSteerSending', params);
  }
  await db.close();
  await db.start();
  await db.call('finalizeRun', { sessionId: 'session', runId: 'run', status: 'interrupted' });
  const states = sql.prepare('SELECT command_id, state FROM steer_deliveries').all();
  assert.deepEqual(Object.fromEntries(states.map(r => [r.command_id, r.state])),
    { reject: 'rejected', sending: 'unknown', queue: 'queued' });
  const items = (await db.call('getQueuedFollowUp', { sessionId: 'session' })).queuedFollowUps;
  assert.deepEqual(items.map(i => [i.commandId, i.error?.code]), [['queue', undefined], ['sending', 'delivery-unknown']]);
});

test('P1-05 last apply holder resumes the waiting session even across repository roots', async t => {
  const { orch, cwd, start, finish, launches } = await fixture(t);
  const repoCommonDir = join(cwd, '.git');
  orch.worktrees.inspectRepoIdentity = async () => ({ repoRoot: cwd, repoCommonDir });
  const { sessionId, runId } = await start({ permission: 'workspace-exec' });
  await finish(runId);
  const a = orch._holdApplyRepo({ repoCommonDir, repoRoot: cwd + '-other' });
  const b = orch._holdApplyRepo({ repoCommonDir, repoRoot: cwd + '-third' });
  await orch.enqueue({ sessionId, prompt: 'after apply' });
  await orch.followUpDrains.get(sessionId)?.promise;
  assert.ok(orch.activeApplyRepos.get(repoCommonDir).waiters.has(sessionId));
  a();
  assert.equal(orch.followUpDrains.size, 0);
  assert.equal(launches.length, 1);
  b();
  await t.waitFor(() => assert.equal(launches.length, 2));
  assert.equal(launches[1].prompt, 'after apply');
  await finish(launches[1].runId);
});

test('P1-06 committed hold blocks wait and ACK before defer reaches memory, including a racing ACK', async t => {
  const { db, seed, orch, wake, events, sql, pushes } = await fixture(t);
  const sessionId = 'session', runId = 'old';
  await seed(sessionId, runId);
  const { batchId } = await wake.armBatch({ runIds: [runId], owner });
  await db.call('enqueueFollowUp', { sessionId, prompt: 'next' });
  await db.call('finalizeRun', { sessionId, runId, status: 'completed', finalText: 'old output' });
  events.notifyRunStatus(runId, 'completed', sessionId);
  assert.equal(wake.deferredRuns.size, 0);
  assert.equal(events.deferredRuns.size, 0);
  await wake.ackRuns([runId], owner.conversationId);
  assert.equal(wake.batches.get(batchId).state, 'armed');
  const params = { runIds: [runId], waitMs: 0, _verifiedOwner: owner };
  const ack = t.mock.method(wake, 'ackRuns');
  const pending = await orch.wait(params);
  assert.equal(pending.reason, 'timeout');
  assert.deepEqual(pending.stillRunning, [runId]);
  assert.deepEqual(pending.results, []);
  assert.equal(ack.mock.callCount(), 0);
  assert.deepEqual(pushes, []);
  assert.equal(sql.prepare('SELECT state FROM wake_batches WHERE batch_id=?').get(batchId).state, 'armed');
  await db.call('releaseWakeHold', { sessionId, fromRunId: runId });
  events.releaseDeferredRun(runId);
  // A second handoff starts during result assembly, after waitForRuns settled.
  const preview = orch._waitOutputPreview.bind(orch);
  const hook = t.mock.method(orch, '_waitOutputPreview', async (...args) => {
    orch._deferWake(runId);
    return preview(...args);
  });
  const raced = await orch.wait(params);
  assert.deepEqual(raced.stillRunning, [runId]);
  assert.equal(ack.mock.callCount(), 0);
  hook.mock.restore();
  events.releaseDeferredRun(runId);
  await wake.releaseDeferredRun(runId);
  // Place the hold after the final query but immediately before SQLite ACK.
  const call = db.call.bind(db);
  const race = t.mock.method(db, 'call', async (method, args) => {
    if (method === 'upsertWakeBatch' && args.state === 'acked') {
      sql.prepare('INSERT INTO session_wake_holds(session_id,from_run_id,created_at,updated_at) VALUES (?,?,1,1)')
        .run(sessionId, runId);
    }
    return call(method, args);
  });
  const beforeAck = await orch.wait(params);
  assert.deepEqual(beforeAck.stillRunning, [runId]);
  assert.equal(wake.batches.get(batchId).state, 'armed');
  assert.equal(events.deferredRuns.has(runId), false);
  race.mock.restore();
  await db.call('releaseWakeHold', { sessionId });
  const done = await orch.wait(params);
  assert.deepEqual(done.stillRunning, []);
  assert.equal(done.results[0].output, 'old output');
  assert.equal(wake.batches.get(batchId).state, 'acked');
});

test('P1-07 cold wait follows and caches >16 durable links, detects cycles and tracks later live transfers', async t => {
  const { db, seed, orch, events, sql } = await fixture(t);
  const sessionId = 'session';
  const session = await seed(sessionId, 'r0');
  for (let i = 0; i < 24; i++) {
    const item = await db.call('enqueueFollowUp', { sessionId, prompt: 'next ' + i, commandId: 'command' + i });
    await db.call('finalizeRun', { sessionId, runId: 'r' + i, status: 'completed' });
    await db.call('acceptRun', { session, run: { runId: 'r' + (i + 1), permission: session.permission },
      isResume: true, queuedFollowUpItemId: item.item.itemId });
  }
  await db.call('finalizeRun', { sessionId, runId: 'r24', status: 'completed', finalText: 'last' });
  await db.close();
  await db.start();
  assert.equal(events.resolveEffectiveRunId('r0'), 'r0');
  const result = await orch.wait({ runIds: ['r0', 'r12'], waitMs: 0 });
  assert.deepEqual(result.results.map(r => [r.runId, r.output]), [['r24', 'last']]);
  assert.equal(events.resolveEffectiveRunId('r0'), 'r24');
  for (let i = 24; i < 61; i++) events.rebindRun('r' + i, 'r' + (i + 1));
  assert.equal(events.resolveEffectiveRunId('r0'), 'r61');
  events.reboundRuns.clear();
  sql.exec("INSERT INTO run_links VALUES ('r24','r0','session','queued','',1)");
  await assert.rejects(orch.wait({ runIds: ['r0'], waitMs: 0 }), { code: 'run-link-cycle' });
  events.rebindRun('a', 'b');
  events.rebindRun('b', 'a');
  assert.throws(() => events.resolveEffectiveRunId('a'), { code: 'run-link-cycle' });
});

test('P1-08 PreToolUse matching separates new, resume and fork claims before comparing identical prompts', async t => {
  const { wake, cwd } = await fixture(t);
  mkdirSync(wake.claimsDir, { recursive: true });
  const prompt = 'identical', promptHash = createHash('sha256').update(prompt).digest('hex');
  const claim = (conversationId, sessionId, toolName = 'subagent_run') =>
    writeFileSync(join(wake.claimsDir, conversationId + '.json'), JSON.stringify({
      toolName, sessionId, conversationId, promptHash, cwd, expiresAt: Date.now() + 60_000
    }));
  const resolve = (sessionId, toolName = 'subagent_run') => wake.resolveVerifiedOwner({ sessionId, toolName, prompt, cwd });
  claim('resume', 'one');
  assert.equal(resolve('two').verified, false);
  assert.equal(resolve('').verified, false);
  claim('new', '');
  assert.equal(resolve('one').conversationId, 'resume');
  assert.equal(resolve('one').verified, false);
  assert.equal(resolve('').conversationId, 'new');
  claim('left', 'one');
  claim('right', 'one');
  assert.equal(resolve('one').verified, false);
  claim('fork', 'one', 'subagent_fork');
  assert.equal(resolve('two', 'subagent_fork').verified, false);
  assert.equal(resolve('one', 'subagent_fork').conversationId, 'fork');
});

test('P2-01 enqueue, native steer and interrupt charge the stored owner despite caller overrides', async t => {
  const { orch, start, seed } = await fixture(t);
  const session = await seed('codex-session', 'codex-run', { ownerKey: 'codex' });
  const { sessionId, runId } = await start({ ownerKey: 'claude' });
  const entry = orch.activeRuns.get(runId);
  entry.nativeCapable = true;
  entry.steerHandle = { turnId: 'turn', steer: async () => ({ kind: 'accepted', turnId: 'turn' }) };
  for (let i = 0; i < 30; i++) orch.admission.reserve('run', { prompt: String(i) }, 0)();
  await assert.rejects(orch.run({ prompt: 'limited' }), { code: 'host-rate-limit' });
  await orch.enqueue({ sessionId: session.sessionId, ownerKey: 'forged', prompt: 'queued' });
  const native = await orch.steer({ sessionId, prompt: 'native', commandId: 'native', ownerKey: 'forged' });
  assert.equal(native.mode, 'native');
  entry.nativeCapable = false;
  const interrupted = await orch.steer({ sessionId, prompt: 'interrupt', commandId: 'interrupt', ownerKey: 'forged' });
  assert.equal(interrupted.mode, 'interrupt-redispatch');
  assert.equal(orch.admission.history.get('codex').length, 1);
  assert.equal(orch.admission.history.get('claude').length, 3);
  assert.equal(orch.admission.history.get('antigravity').length, 30);
  assert.equal(orch.admission.history.has('forged'), false);
  assert.equal(orch.admission.pending, 0);
});

test('P1-13 / P2-03 SQL groups missing, zero-cost and future samples, and limits sessions in both ranges', async t => {
  const worker = new URL('../src/db/worker.mjs', import.meta.url);
  const bootstrap = `
    import { DatabaseSync } from 'node:sqlite';
    import { parentPort } from 'node:worker_threads';
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function(sql) {
      if (/LEFT JOIN usage_metrics/i.test(sql)) parentPort.postMessage({ query: sql });
      return prepare.call(this, sql);
    };
    await import(${JSON.stringify(worker.href)});
  `;
  const { db, sql, seed } = await fixture(t, new URL('data:text/javascript,' + encodeURIComponent(bootstrap)));
  const queries = [];
  db.worker.on('message', m => { if (m.query) queries.push(m.query); });
  const now = Date.now(), future = now + 86_400_000;
  for (let i = 0; i < 15; i++) {
    const sessionId = 's' + i, runId = 'r' + i;
    await seed(sessionId, runId, { ownerKey: 'claude' });
    await db.call('finalizeRun', { sessionId, runId, status: 'completed' });
    if (i < 12 || i === 14) await db.call('upsertUsage', { sessionId, runId, backend: 'codex',
      inputTokens: i + 1, outputTokens: 2, thinkingTokens: 1, costUsd: 0, updatedAt: i === 14 ? future : now });
  }
  sql.prepare("UPDATE runs SET ended_at=? WHERE run_id='r13'").run(future);
  await seed('legacy', 'ancient');
  sql.exec("UPDATE runs SET created_at=1, started_at=2, ended_at=3 WHERE run_id='ancient'");
  for (const days of [0, 7]) {
    const { totals, byBackend, byDay, topSessions, range } = await db.call('getUsageInsights', {
      backend: 'codex', hostKind: 'claude', days
    });
    assert.ok(range.untilMs < future);
    assert.equal(totals.runs, 13);
    assert.equal(totals.sessions, 13);
    assert.equal(totals.totalTokens, 102);
    assert.equal(totals.costComplete, false);
    assert.equal(totals.reportedCostRuns, 12);
    assert.equal(totals.missingCostRuns, 1);
    assert.equal(byBackend[0].missingCostRuns, 1);
    assert.deepEqual(byBackend[0].usageSources, ['reported']);
    assert.equal(byDay.reduce((n, d) => n + d.runs, 0), 13);
    assert.equal(topSessions.length, 10);
    assert.deepEqual(topSessions.map(s => s.totalTokens), [14,13,12,11,10,9,8,7,6,5]);
    assert.equal(topSessions[0].costUsd, 0);
  }
  const all = await db.call('getUsageInsights', { hostKind: 'antigravity', days: 0 });
  assert.equal(all.totals.runs, 1);
  assert.equal(all.topSessions[0].costUsd, null);
  const recent = await db.call('getUsageInsights', { hostKind: 'antigravity', days: 7 });
  assert.equal(recent.totals.runs, 0);
  assert.equal(recent.totals.costComplete, false);
  assert.ok(queries.some(q => /GROUP BY/i.test(q) && /ROW_NUMBER\(\) OVER \(PARTITION BY backend[^;]+place <= 10/i.test(q)));
});
