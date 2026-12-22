import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { busy } from '../src/core/service-life.mjs';
import { WakeupManager } from '../src/core/wakeup.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';

async function createFixture(t, { backends = {}, wakeupManager = null, settingsPatch = null } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tensa-w2a-')));
  const cwd = join(dir, 'repo');
  const cwd2 = join(dir, 'repo2');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(cwd2, { recursive: true });
  const paths = getDataPaths(join(dir, 'data'));
  const db = new DbClient({
    dbPath: paths.stateDb,
    backupsDir: paths.backupsDir,
    workerPath: new URL('../src/db/worker.mjs', import.meta.url)
  });
  await db.start();
  const settingsStore = new SettingsStore(paths.settingsJson);
  if (settingsPatch) {
    settingsStore.update(settingsPatch, settingsStore.get().version);
  }
  const eventBus = new EventBus(db);
  const orch = new Orchestrator({
    db,
    eventBus,
    settingsStore,
    wakeupManager,
    paths,
    backends
  });
  t.after(async () => {
    await orch.shutdown().catch(() => {});
    await db.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, cwd, cwd2, paths, db, settingsStore, eventBus, orch };
}

test('1. [P0-2] queued run rejects on disabled backend and lowered global/platform permission ceiling with zero slot leaks', async t => {
  const gate = Promise.withResolvers();
  let executedCount = 0;
  const { cwd, cwd2, db, settingsStore, orch } = await createFixture(t, {
    settingsPatch: {
      global: { maxConcurrent: 1, permissionCeiling: 'full-access' },
      platforms: { codex: { enabled: true, permissionCeiling: 'full-access' } }
    },
    backends: {
      codex: {
        async execute(ctx) {
          executedCount++;
          if (executedCount === 1) {
            await ctx.onBackendSessionId('sid-1');
            return gate.promise;
          }
          return { status: 'completed', finalText: 'should-not-run' };
        }
      }
    }
  });

  // Occupy the single slot with run 1
  const r1 = await orch.run({ cwd, backend: 'codex', permission: 'read-only', prompt: 'occupy slot' });
  await t.waitFor(() => assert.equal(executedCount, 1));

  // Queue run 2 (workspace-exec) and run 3 (full-access) while slot is occupied
  const r2 = await orch.run({ cwd, backend: 'codex', permission: 'workspace-exec', prompt: 'queued-disabled' });
  const r3 = await orch.run({ cwd: cwd2, backend: 'codex', permission: 'full-access', prompt: 'queued-ceiling' });
  assert.equal(orch.slotWaiters.length, 2);

  // Disable codex before releasing slot -> r2 must fail with backend-disabled without executing adapter
  settingsStore.update({ platforms: { codex: { enabled: false } } }, settingsStore.get().version);
  gate.resolve({ status: 'completed', finalText: 'done-1' });
  await Promise.allSettled([orch.runPromises.get(r1.runId), orch.runPromises.get(r2.runId), orch.runPromises.get(r3.runId)]);

  const row2 = await db.call('getRun', { runId: r2.runId });
  const row3 = await db.call('getRun', { runId: r3.runId });
  assert.equal(row2.status, 'failed');
  assert.equal(row2.errorCode, 'backend-disabled');
  assert.equal(row3.status, 'failed');
  assert.equal(row3.errorCode, 'backend-disabled');
  assert.equal(executedCount, 1);
  assert.equal(orch.heldSlots, 0);
  assert.equal(orch.activeRuns.size, 0);
  assert.equal(orch.activeSessionRuns.size, 0);
  assert.equal(orch.startingSourceWriters.size, 0);

  // Re-enable codex and test global + platform permission ceiling downgrade while queued
  settingsStore.update({
    global: { maxConcurrent: 1, permissionCeiling: 'full-access' },
    platforms: { codex: { enabled: true, permissionCeiling: 'full-access' } }
  }, settingsStore.get().version);
  const gate2 = Promise.withResolvers();
  let phase2Count = 0;
  orch.backends.codex = {
    async execute() {
      phase2Count++;
      if (phase2Count === 1) return gate2.promise;
      return { status: 'completed', finalText: 'should-not-run-2' };
    }
  };
  const r4 = await orch.run({ cwd, backend: 'codex', permission: 'read-only', prompt: 'occupy-2' });
  await t.waitFor(() => assert.equal(phase2Count, 1));
  const r5 = await orch.run({ cwd, backend: 'codex', permission: 'workspace-exec', prompt: 'queued-global-cap' });
  const r6 = await orch.run({ cwd: cwd2, backend: 'codex', permission: 'full-access', prompt: 'queued-platform-cap' });

  // Lower global permissionCeiling to read-only (below both workspace-exec and full-access)
  settingsStore.update({
    global: { defaultPermission: 'read-only', permissionCeiling: 'read-only' },
    platforms: { codex: { defaultPermission: 'read-only', permissionCeiling: 'workspace-write' } }
  }, settingsStore.get().version);
  gate2.resolve({ status: 'completed', finalText: 'done-4' });
  await Promise.allSettled([orch.runPromises.get(r4.runId), orch.runPromises.get(r5.runId), orch.runPromises.get(r6.runId)]);

  const row5 = await db.call('getRun', { runId: r5.runId });
  const row6 = await db.call('getRun', { runId: r6.runId });
  assert.equal(row5.status, 'failed');
  assert.equal(row5.errorCode, 'permission-ceiling-changed');
  assert.equal(row6.status, 'failed');
  assert.equal(row6.errorCode, 'permission-ceiling-changed');
  assert.equal(phase2Count, 1);
  assert.equal(orch.heldSlots, 0);
  assert.equal(orch.activeRuns.size, 0);
  assert.equal(orch.activeSessionRuns.size, 0);
  assert.equal(orch.startingSourceWriters.size, 0);
});

test('2. [P1] blocking resume(waitMs>0) -> enqueue -> resume completes -> follow-up auto-executes without deadlock', async t => {
  const gates = [];
  const prompts = [];
  const { cwd, orch } = await createFixture(t, {
    backends: {
      codex: {
        async execute(ctx) {
          prompts.push(ctx.prompt);
          if (!ctx.isResume) await ctx.onBackendSessionId('sid-resume-1');
          const g = Promise.withResolvers();
          gates.push({ runId: ctx.runId, resolve: g.resolve });
          return g.promise;
        }
      }
    }
  });

  // Turn 1 completes to establish backendSessionId
  const t1 = await orch.run({ cwd, backend: 'codex', permission: 'read-only', prompt: 'turn-1' });
  await t.waitFor(() => assert.equal(gates.length, 1));
  gates[0].resolve({ status: 'completed', finalText: 't1-done' });
  await orch.runPromises.get(t1.runId);

  // Start blocking resume(waitMs > 0)
  const resumePromise = orch.run({
    sessionId: t1.sessionId,
    prompt: 'turn-2-blocking',
    waitMs: 5000
  });
  await t.waitFor(() => assert.equal(gates.length, 2));
  // startingSessionRuns MUST already be released while resume is waiting
  assert.equal(orch.startingSessionRuns.has(t1.sessionId), false);

  // Enqueue Turn 3 while Turn 2 is still blocked in waitMs > 0
  await orch.enqueue({ sessionId: t1.sessionId, prompt: 'turn-3-followup' });

  // Complete Turn 2 -> Turn 3 must auto-dispatch without deadlocking on startingSessionRuns
  gates[1].resolve({ status: 'completed', finalText: 't2-done' });
  await t.waitFor(() => assert.equal(gates.length, 3));
  assert.equal(prompts[2], 'turn-3-followup');

  gates[2].resolve({ status: 'completed', finalText: 't3-done' });
  const resumeRes = await resumePromise;
  await Promise.allSettled([...orch.runPromises.values()]);
  assert.equal(resumeRes.waitResult.results[0].status, 'completed');
  assert.deepEqual(prompts, ['turn-1', 'turn-2-blocking', 'turn-3-followup']);
});

test('3. [P1] Turn 1 without backendSessionId rejects explicit interrupt steer with steer-not-ready', async t => {
  const gate = Promise.withResolvers();
  let aborted = false;
  const { cwd, orch } = await createFixture(t, {
    backends: {
      claude: {
        async execute(ctx) {
          ctx.registerAbortHandler(async () => {
            aborted = true;
            gate.resolve({ status: 'interrupted' });
            return { status: 'interrupted' };
          });
          return gate.promise;
        }
      }
    }
  });

  const t1 = await orch.run({ cwd, backend: 'claude', permission: 'read-only', prompt: 'turn-1-uninitialized' });
  await t.waitFor(() => assert.equal(orch.activeRuns.get(t1.runId)?.status, 'running'));

  await assert.rejects(
    orch.steer({ sessionId: t1.sessionId, prompt: 'interrupt now', fallback: 'interrupt' }),
    err => err.code === 'steer-not-ready' && /首轮尚未建立后台会话/.test(err.message)
  );
  assert.equal(aborted, false);
  assert.equal((await orch.getQueuedFollowUp({ sessionId: t1.sessionId })).queuedFollowUps.length, 0);

  gate.resolve({ status: 'completed', finalText: 'ok' });
  await orch.runPromises.get(t1.runId);
});

test('4. [P1] wait holdRevision pre-registration, single-run any/all single wakeup, and flushThrough isolation', async t => {
  const { db, eventBus, orch, cwd } = await createFixture(t, {
    backends: {
      codex: {
        async execute(ctx) {
          return { status: 'completed', finalText: 'done-' + ctx.runId };
        }
      }
    }
  });

  // 4a. EventBus flushThrough(runIds) is not blocked by unrelated high-frequency run
  let targetFlushed = false;
  const origAppend = db.call.bind(db);
  let blockNoisy = Promise.withResolvers();
  let targetFlushStarted = false;
  const customBus = new EventBus({
    async call(method, args) {
      if (method === 'upsertEventsBatch') {
        const hasNoisyOnly = args.items.every(e => e.runId === 'run-noisy');
        if (args.items.some(e => e.runId === 'run-target')) {
          targetFlushed = true;
        }
        if (hasNoisyOnly && targetFlushStarted) {
          await blockNoisy.promise;
        }
        return { ok: true };
      }
      return origAppend(method, args);
    }
  });
  customBus.emit('run-target', { itemId: 'msg-1', type: 'assistant_message', payload: { text: 'hello' } });
  targetFlushStarted = true;
  const flushP = customBus.flushThrough(['run-target'], { strict: true });
  // Continuously emit noisy events on another run
  for (let i = 0; i < 10; i++) {
    customBus.emit('run-noisy', { itemId: `delta-${i}`, type: 'assistant_delta', payload: { text: 'x'.repeat(20) } });
  }
  await flushP;
  assert.equal(targetFlushed, true);
  blockNoisy.resolve();
  await customBus.flush().catch(() => {});

  // 4b. wait holdRevision: releaseDeferredRun during initial resolution does not cause false timeout
  const r = await orch.run({ cwd, backend: 'codex', permission: 'read-only', prompt: 'quick' });
  await orch.runPromises.get(r.runId);
  eventBus.deferRun(r.runId);
  const revBefore = eventBus.holdRevision;
  const waitP = orch.wait({ runIds: [r.runId], mode: 'all', waitMs: 3000 });
  // Release hold right after wait starts -> must resolve immediately with completed run, not timeout
  setTimeout(() => eventBus.releaseDeferredRun(r.runId), 15);
  const waitRes = await waitP;
  assert.ok(eventBus.holdRevision > revBefore);
  assert.notEqual(waitRes.reason, 'timeout');
  assert.equal(waitRes.results[0].status, 'completed');

  // 4c. WakeupManager normalizes single-run any/all to a single batch and single wakeup
  const delivered = [];
  const wm = new WakeupManager({
    env: { ANTIGRAVITY_AGENTAPI_EXE: '/usr/bin/true', ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999' },
    execFileFn: (_cmd, args, _opts, cb) => { delivered.push(args); cb(null, '', ''); },
    db
  });
  const owner = { verified: true, conversationId: 'conv-single-1' };
  const b1 = await wm.armBatch({ runIds: [r.runId], mode: 'any', owner, autoSingle: true });
  const b2 = await wm.armBatch({ runIds: [r.runId], mode: 'all', owner, autoSingle: false });
  assert.equal(b1.batchId, b2.batchId, 'single-run any and all must deduplicate into one batch');
  assert.equal(wm.batches.size, 1);
  assert.equal(wm.batches.get(b1.batchId).mode, 'all');
  await wm.onRunTerminal(r.runId, async () => ({ status: 'completed', sessionId: r.sessionId, backend: 'codex', role: 'codex' }));
  assert.equal(delivered.length, 1);
  await wm.shutdown?.();
});

test('5. [P1] abort() returns recovering during orphan recovery and alreadyTerminal=false for cancel_unconfirmed', async t => {
  const { cwd, db, orch } = await createFixture(t);
  const sid = 'sess-recover';
  const rid = 'run-recover';
  await db.call('acceptRun', {
    session: { sessionId: sid, backend: 'codex', cwd, effectiveCwd: cwd, model: 'm', permission: 'read-only' },
    run: { runId: rid, turn: 1, status: 'running', promptSummary: 'p', permission: 'read-only' }
  });

  // Case A: unconfirmedRunsMeta marked recovering
  orch.unconfirmedRunsMeta.set(rid, { sessionId: sid, backend: 'codex', recovering: true });
  const resRecover = await orch.abort({ runId: rid });
  assert.deepEqual(resRecover, { runId: rid, status: 'recovering', alreadyTerminal: false, retryable: true });

  // Case B: non-terminal DB row with no activeRuns or unconfirmedRunsMeta
  orch.unconfirmedRunsMeta.delete(rid);
  const resNonTerminal = await orch.abort({ runId: rid });
  assert.deepEqual(resNonTerminal, { runId: rid, status: 'recovering', alreadyTerminal: false, retryable: true });

  // Case C: cancel_unconfirmed in DB with isolated slot
  await db.call('finalizeRun', { runId: rid, sessionId: sid, status: 'cancel_unconfirmed', errorCode: 'cancel-unconfirmed' });
  orch._holdSlot('codex');
  orch._isolateSlot(rid, 'codex', true, sid, 'cancel-unconfirmed');
  const resUnconfirmed = await orch.abort({ runId: rid });
  assert.deepEqual(resUnconfirmed, { runId: rid, status: 'cancel_unconfirmed', alreadyTerminal: false, isolated: true });
  orch._releaseUnconfirmedRun(rid, { sessionId: sid, backend: 'codex' });
});

test('6. [P1] releaseIsolatedSlots handles single, all, invalid selector, mutual exclusion, idempotency, history & pauseFollowUps', async t => {
  const releasedInBackend = [];
  const { cwd, db, orch } = await createFixture(t, {
    backends: {
      'gemini-desktop': {
        releaseIsolatedRun(runId) { releasedInBackend.push(runId); }
      }
    }
  });

  // Invalid selectors throw invalid-slot-selector
  await assert.rejects(orch.releaseIsolatedSlots({}), { code: 'invalid-slot-selector' });
  await assert.rejects(orch.releaseIsolatedSlots({ all: true, runId: 'r1' }), { code: 'invalid-slot-selector' });
  await assert.rejects(orch.releaseIsolatedSlots({ all: true, sessionId: 's1' }), { code: 'invalid-slot-selector' });

  const seedIsolated = async (sid, rid, finalText) => {
    await db.call('acceptRun', {
      session: { sessionId: sid, backend: 'gemini-desktop', cwd, effectiveCwd: cwd, model: 'm', permission: 'read-only' },
      run: { runId: rid, turn: 1, status: 'running', promptSummary: 'p', permission: 'read-only' }
    });
    await db.call('finalizeRun', {
      runId: rid, sessionId: sid, status: 'cancel_unconfirmed', finalText, errorCode: 'cancel-unconfirmed'
    });
    const meta = { runId: rid, sessionId: sid, backend: 'gemini-desktop', permission: 'read-only', cwd, effectiveCwd: cwd };
    orch._holdSlot('gemini-desktop');
    orch._isolateSlot(rid, 'gemini-desktop', true, sid, 'cancel-unconfirmed');
    orch.unconfirmedRunsMeta.set(rid, meta);
    orch.activeSessionRuns.set(sid, rid);
    return meta;
  };

  await seedIsolated('s-iso-1', 'r-iso-1', 'partial-output-1');
  await db.call('enqueueFollowUp', { sessionId: 's-iso-1', prompt: 'queued-after-iso', revision: 'rev-1', notifyParent: false });

  // Concurrent mutual exclusion: second releaseIsolatedSlots skips as reclaiming & archiveSession rejects
  const origCall = db.call.bind(db);
  const finalizeGate = Promise.withResolvers();
  let blockedOnce = false;
  t.mock.method(db, 'call', async (method, args) => {
    if (method === 'finalizeRun' && args.runId === 'r-iso-1' && !blockedOnce) {
      blockedOnce = true;
      await finalizeGate.promise;
    }
    return origCall(method, args);
  });

  const p1 = orch.releaseIsolatedSlots({ runId: 'r-iso-1' });
  const p2 = orch.releaseIsolatedSlots({ runId: 'r-iso-1' });
  await assert.rejects(orch.archiveSession({ sessionId: 's-iso-1' }), { code: 'session-busy' });

  finalizeGate.resolve();
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(res1.ok, true);
  assert.equal(res1.released.length, 1);
  assert.equal(res1.released[0].runId, 'r-iso-1');
  assert.equal(res2.skipped.length, 1);
  assert.equal(res2.skipped[0].reason, 'reclaiming');

  // Verify DB history preserved, status interrupted, follow-up paused, backend cleaned, slot released
  const row1 = await db.call('getRun', { runId: 'r-iso-1' });
  assert.equal(row1.status, 'interrupted');
  assert.equal(row1.errorCode, 'isolation-manually-released');
  assert.equal(row1.finalText, 'partial-output-1');
  const queue1 = await db.call('getQueuedFollowUp', { sessionId: 's-iso-1' });
  assert.equal(queue1.queuedFollowUps.length, 1);
  assert.ok(queue1.queuedFollowUps[0].error, 'follow-up must be paused with error');
  assert.deepEqual(releasedInBackend, ['r-iso-1']);
  assert.equal(orch.heldSlots, 0);
  assert.equal(orch.isolatedSlots.size, 0);

  // Idempotent repeat
  const resRepeat = await orch.releaseIsolatedSlots({ runId: 'r-iso-1' });
  assert.equal(resRepeat.released.length, 0);
  assert.equal(resRepeat.skipped[0].reason, 'not-isolated');

  // Release all: true
  await seedIsolated('s-iso-2', 'r-iso-2', 'out-2');
  await seedIsolated('s-iso-3', 'r-iso-3', 'out-3');
  const resAll = await orch.releaseIsolatedSlots({ all: true });
  assert.equal(resAll.released.length, 2);
  assert.equal(orch.heldSlots, 0);
  assert.equal(orch.isolatedSlots.size, 0);
});

test('7. [P1] Antigravity idempotency hit re-queries latest status and executes caller waitMs', async t => {
  const gate = Promise.withResolvers();
  let launches = 0;
  const fakeWakeup = {
    setDb() {},
    resolveVerifiedOwner: () => ({ verified: true, conversationId: 'conv-agy-idem', source: 'pretool-claim' }),
    armBatch: () => ({ wakeArmed: true, wakeMode: 'native', batchId: 'b1' }),
    evaluateBatchNow: async () => {},
    ackRuns() {},
    consumeFailedWakeups: () => [],
    onRunTerminal: async () => {},
    deferRun() {},
    releaseDeferredRun: async () => {},
    syncReboundBatches() {}
  };
  const { cwd, orch } = await createFixture(t, {
    wakeupManager: fakeWakeup,
    backends: {
      codex: {
        async execute() {
          launches++;
          return gate.promise;
        }
      }
    }
  });

  const base = { cwd, backend: 'codex', permission: 'read-only', prompt: 'idem-task', idempotencyKey: 'agy-k1', waitMs: 0 };
  const first = await orch.run(base);
  assert.equal(first.status, 'queued');
  await t.waitFor(() => assert.equal(launches, 1));

  // Second caller with waitMs > 0 hits idempotency while run is in flight; completes when gate resolves
  const secondP = orch.run({ ...base, waitMs: 3000 });
  setTimeout(() => gate.resolve({ status: 'completed', finalText: 'final-answer' }), 30);
  const second = await secondP;
  assert.equal(second.deduplicated, true);
  assert.equal(second.runId, first.runId);
  assert.notEqual(second.waitResult.reason, 'timeout');
  assert.equal(second.waitResult.results[0].status, 'completed');

  // Third caller after completion sees fresh status='completed' instead of stale 'queued'
  const third = await orch.run(base);
  assert.equal(third.deduplicated, true);
  assert.equal(third.status, 'completed');
  assert.equal(launches, 1);
});

test('8. [New] concurrent quota-retry of same paused_quota run creates only 1 target run and preserves Codex/Claude conversationId', async t => {
  let launches = 0;
  let failQuota = true;
  const { cwd, db, orch } = await createFixture(t, {
    backends: {
      codex: {
        async execute() {
          launches++;
          if (failQuota) {
            return {
              status: 'failed',
              finalText: '',
              errorCode: 'quota-exceeded',
              errorMessage: "You've hit your usage limit. try again in 30 minutes."
            };
          }
          return { status: 'completed', finalText: 'recovered-ok' };
        }
      }
    }
  });

  const initial = await orch.run({
    cwd,
    backend: 'codex',
    permission: 'read-only',
    prompt: 'original-codex-task',
    ownerKey: 'codex',
    _verifiedAttribution: { verified: true, conversationId: 'codex-thread-99' }
  });
  await orch.runPromises.get(initial.runId);
  const srcRun = await db.call('getRun', { runId: initial.runId });
  assert.equal(srcRun.status, 'paused_quota');
  const srcSess = await db.call('getSession', { sessionId: initial.sessionId, includeOwnerKey: true });
  assert.equal(srcSess.ownerKey, 'codex');
  assert.equal(srcSess.conversationId, 'codex-thread-99');

  orch.clearBackendCooldown('codex');
  failQuota = false;
  launches = 0;

  // Fire 2 identical concurrent quota retries + 1 conflicting retry
  const sameParams = {
    cwd,
    backend: 'codex',
    permission: 'read-only',
    prompt: 'original-codex-task',
    retryOfRunId: initial.runId,
    retryOfSessionId: initial.sessionId
  };
  const [rA, rB] = await Promise.all([orch.run(sameParams), orch.run(sameParams)]);
  assert.equal(rA.runId, rB.runId);
  assert.equal(Boolean(rA.deduplicated) !== Boolean(rB.deduplicated), true);
  assert.equal(launches, 1);
  await orch.runPromises.get(rA.runId);

  // Preserved Codex ownerKey and conversationId
  const targetSess = await db.call('getSession', { sessionId: rA.sessionId, includeOwnerKey: true });
  assert.equal(targetSess.ownerKey, 'codex');
  assert.equal(targetSess.conversationId, 'codex-thread-99');

  // Different params on same paused_quota source run throws quota-retry-conflict
  await assert.rejects(
    orch.run({ ...sameParams, prompt: 'different-prompt' }),
    err => err.code === 'quota-retry-conflict' && err.conflict?.runId === rA.runId
  );
});

test('9. [2B/2C Wiring] cwd-write-conflict, subagent_read(diff) cleanupHash, pendingWorktrees conversationId filter, resume mismatch & quotaGuard.isProbing', async t => {
  const gate = Promise.withResolvers();
  const { cwd, db, orch } = await createFixture(t, {
    backends: {
      codex: {
        async execute(ctx) {
          if (!ctx.isResume) {
            await ctx.onBackendSessionId('sid-orig');
            return gate.promise;
          }
          await ctx.onBackendSessionId('sid-wrong');
          return { status: 'completed', finalText: 'should-fail-mismatch' };
        }
      }
    }
  });

  // 9a. Concurrent writable runs in same CWD throw cwd-write-conflict
  const w1 = await orch.run({ cwd, backend: 'codex', permission: 'workspace-exec', prompt: 'writer-1' });
  await t.waitFor(() => assert.equal(orch.activeRuns.get(w1.runId)?.status, 'running'));
  await assert.rejects(
    orch.run({ cwd, backend: 'codex', permission: 'workspace-exec', prompt: 'writer-2' }),
    { code: 'cwd-write-conflict' }
  );

  // 9b. subagent_read(section: 'diff') projects cleanupHash
  const origDbCall = db.call.bind(db);
  t.mock.method(db, 'call', (method, args) => {
    if (method === 'getSession' && args.sessionId === w1.sessionId && !args.includeOwnerKey) {
      return { worktree: { status: 'active', source_cwd: cwd, worktree_path: join(cwd, 'wt') } };
    }
    return origDbCall(method, args);
  });
  Object.assign(orch.worktrees, {
    createSealedSnapshot: async () => ({
      snapshotHash: 'snap-123',
      cleanupHash: 'clean-hash-abc',
      baseSha: 'base',
      files: [{ path: 'a.js', status: 'M' }],
      diffText: 'diff-body',
      ignoredFileCount: 0,
      ignoredFilesTruncated: false,
      hasStagedChanges: false
    }),
    getCachedDiff: () => null,
    snapshotChangedPaths: async () => new Set(),
    inspectSourceState: async () => ({ targetHead: 'base', targetRef: 'refs/heads/main', targetBranch: 'main', dirtyCount: 0 }),
    inspectApplyChanges: async () => ({ overlappingDirtyFiles: [], targetApplyDirtyCount: 0 }),
    inspectMergePreflight: async () => ({ checked: true, clean: true, conflictFiles: [] })
  });
  const diffRes = await orch.read({ runId: w1.runId, section: 'diff' });
  assert.equal(diffRes.cleanupHash, 'clean-hash-abc');

  // Restore mock and finish w1, then test resume backend-session-id-mismatch
  t.mock.restoreAll();
  gate.resolve({ status: 'completed', finalText: 'w1-done' });
  await orch.runPromises.get(w1.runId);
  const wResume = await orch.run({ sessionId: w1.sessionId, prompt: 'resume-mismatch' });
  await orch.runPromises.get(wResume.runId);
  const mismatchRow = await db.call('getRun', { runId: wResume.runId });
  assert.equal(mismatchRow.status, 'failed');
  assert.equal(mismatchRow.errorCode, 'backend-session-id-mismatch');

  // 9c. pendingWorktrees filters by conversationId before 20-item cap
  for (let i = 0; i < 22; i++) {
    const sid = `s-wt-${i}`;
    await db.call('acceptRun', {
      session: {
        sessionId: sid,
        backend: 'codex',
        ownerKey: 'codex',
        conversationId: i === 21 ? 'conv-target' : 'conv-other',
        cwd,
        effectiveCwd: join(cwd, `wt-${i}`),
        model: 'm',
        permission: 'read-only',
        worktreePath: join(cwd, `wt-${i}`)
      },
      run: { runId: `r-wt-${i}`, turn: 1, status: 'completed', promptSummary: 'p', permission: 'read-only' },
      worktree: {
        repoCommonDir: cwd,
        sourceCwd: cwd,
        worktreePath: join(cwd, `wt-${i}`),
        branchName: `b-${i}`,
        baseSha: 'abc',
        baseMode: 'head',
        status: 'active'
      }
    });
  }
  const { pendingWorktrees: filtered } = await orch.list({ ownerKey: 'codex', conversationId: 'conv-target' });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].sessionId, 's-wt-21');

  // 9d. service-life busy() includes quotaGuard.isProbing()
  const fakeDaemon = {
    stopping: false,
    backupInFlight: false,
    inFlightRpcs: new Set(),
    webRequests: new Set(),
    udsSockets: new Set(),
    sseClients: new Set(),
    eventBus: { waits: new Set() },
    hosts: { pending: new Set() },
    wakeupManager: { batches: new Map() },
    orchestrator: {
      admission: { pending: 0 },
      activeRuns: new Set(),
      runPromises: new Set(),
      startingSessionRuns: new Set(),
      startingSourceWriters: new Set(),
      isolatedSlots: new Set(),
      worktreeOpsInFlight: new Set(),
      followUpDrains: new Set(),
      activeApplyRepos: new Set(),
      slotWaiters: [],
      quotaGuard: { isProbing: () => true }
    }
  };
  assert.equal(busy(fakeDaemon), true);
  fakeDaemon.orchestrator.quotaGuard.isProbing = () => false;
  assert.equal(busy(fakeDaemon), false);
});
