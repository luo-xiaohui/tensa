import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { EventBus } from '../src/core/event-bus.mjs';
import { scopeMcpRequest } from '../src/core/host-scope.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { WakeupManager } from '../src/core/wakeup.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';

const owner = conversationId => ({ verified: true, conversationId });
const terminal = async () => ({ status: 'completed', sessionId: 's' });

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-a3-'));
  const paths = getDataPaths(dir);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir,
    workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const sql = new DatabaseSync(paths.stateDb);
  const pushes = [];
  const manager = () => {
    const wake = new WakeupManager({ paths, db, env: {}, retryDelaysMs: [60000] });
    wake.courier = { available: () => true, async dispatch(batch) { pushes.push(batch.ownerConversationId); } };
    return wake;
  };
  const wake = manager();
  const orch = new Orchestrator({ db, paths, eventBus: new EventBus(db), wakeupManager: wake,
    settingsStore: new SettingsStore(paths.settingsJson), backends: {} });
  t.after(async () => {
    wake.suppressAllForShutdown();
    sql.close();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await db.call('acceptRun', {
    session: { sessionId: 's', backend: 'codex', conversationId: 'A', cwd: dir, effectiveCwd: dir, permission: 'read-only' },
    run: { runId: 'r', promptSummary: 'test', promptFull: 'test', permission: 'read-only' }
  });
  const { batchId } = await orch._armRunWake('r', {}, '', owner('A'));
  assert.ok(batchId);
  const wait = (params = {}) => orch.wait({ runIds: ['r'], waitMs: 0, _verifiedOwner: owner('B'), ...params });
  const transfer = (params = {}) => db.call('transferArmedSingleWake', {
    batchId, expectedGeneration: 1, runId: 'r', fromOwner: 'A', toOwner: 'B', ...params
  });
  return { db, sql, pushes, manager, wake, orch, batchId, wait, transfer };
}

test('completion during B wait never pushes A and B acknowledges the original batch', async t => {
  const { db, pushes, wake, orch, batchId, wait } = await setup(t);
  const entered = Promise.withResolvers();
  const bus = orch.eventBus;
  const start = bus.waitForRuns.bind(bus);
  bus.waitForRuns = params => { entered.resolve(); return start(params); };
  const pending = wait({ waitMs: 5000 });
  await entered.promise;
  await db.call('finalizeRun', { sessionId: 's', runId: 'r', status: 'completed', finalText: 'done' });
  await wake.onRunTerminal('r', terminal);
  bus.notifyRunStatus('r', 'completed', 's');
  const result = await pending;
  assert.equal(result.results[0].output, 'done');
  assert.deepEqual(pushes, ['B']);
  assert.equal(wake.batches.get(batchId).state, 'acked');
  assert.equal((await db.call('getSession', { sessionId: 's' })).conversationId, 'A');
});

test('timeout reuses and evaluates the batch, worker and manager restart push only B', async t => {
  const { db, manager, pushes, wake, batchId, wait } = await setup(t);
  const evaluate = t.mock.method(wake, 'evaluateBatchNow');
  const result = await wait();
  assert.equal(result.wakeArmed, true);
  assert.equal(evaluate.mock.callCount(), 1);
  wake.suppressAllForShutdown();
  await db.close();
  await db.start();
  const restored = manager();
  await restored.restorePersistedBatches(terminal);
  assert.deepEqual(pushes, ['B']);
  assert.equal(result.batchId, batchId);
  assert.equal(restored.batches.size, 1);
});

for (const [state, reason] of [['sending', 'source_sending'], ['unknown', 'delivery_unknown']]) {
  test(state + ' blocks timeout re-arm', async t => {
    const { wake, batchId, wait } = await setup(t);
    const batch = wake.batches.get(batchId);
    batch.state = state;
    await wake._persistBatch(batch);
    const arm = t.mock.method(wake, 'armBatch');
    const result = await wait();
    assert.equal(result.wakeArmed, false);
    assert.equal(result.wakeMode, 'schedule_fallback');
    assert.equal(result.wakeFallbackReason, reason);
    assert.equal(arm.mock.callCount(), 0);
    assert.equal(wake.batches.size, 1);
  });
}

test('transaction checks holds, source identity and generation, resets retry fields', async t => {
  const { sql, transfer, batchId } = await setup(t);
  sql.exec("UPDATE wake_batches SET attempts=3,last_error='old'; INSERT INTO session_wake_holds(session_id,from_run_id,created_at,updated_at) VALUES('s','r',1,1)");
  assert.deepEqual(await transfer(), { ok: false, reason: 'wake_held' });
  sql.exec('DELETE FROM session_wake_holds');
  for (const invalid of [{ batchId: 'absent' }, { fromOwner: 'C' }, { expectedGeneration: 2 }, { runId: 'wrong' }]) {
    assert.equal((await transfer(invalid)).ok, false);
  }
  const { batch } = await transfer();
  assert.deepEqual([batch.batchId, batch.ownerConversationId, batch.generation, batch.autoSingle, batch.attempts, batch.lastError],
    [batchId, 'B', 2, true, 0, '']);
});

test('dispatch rollback waits for mutation queue and takeover clears the old timer', async t => {
  const { wake, batchId } = await setup(t);
  const release = Promise.withResolvers();
  const failed = Promise.withResolvers();
  wake.courier.dispatch = async () => {
    wake._mutate(() => release.promise);
    failed.resolve();
    throw Object.assign(new Error('offline'), { code: 'wake-not-sent' });
  };
  const sending = wake.onRunTerminal('r', terminal);
  await failed.promise;
  await new Promise(resolve => setImmediate(resolve));
  const before = wake.batches.get(batchId).state;
  release.resolve();
  await sending;
  assert.equal(before, 'sending');
  assert.ok(wake.retryTimers.has(batchId));
  const old = wake.batches.get(batchId);
  const result = await wake.transferSingleRunOwner('r', owner('B'));
  assert.ok(result.ok);
  assert.equal(wake.retryTimers.size, 0);
  const batch = wake.batches.get(batchId);
  assert.notEqual(batch, old);
  assert.deepEqual([batch.ownerConversationId, batch.attempts, batch.lastError], ['B', 0, '']);
});

test('target multi-run batch blocks transfer and extra B notification', async t => {
  const { transfer, wait, wake, pushes } = await setup(t);
  await wake.armBatch({ owner: owner('B'), runIds: ['other', 'r'], mode: 'any' });
  const result = await wait();
  assert.equal(result.wakeFallbackReason, 'target_conflict');
  assert.deepEqual(await transfer(), { ok: false, reason: 'target_conflict' });
  await wake.onRunTerminal('r', terminal);
  assert.deepEqual(pushes, ['A', 'B']);
});

test('agy, forged owner, disabled notification, cancellation and duplicate inputs cannot migrate A', async t => {
  const { db, wake, wait, batchId } = await setup(t);
  for (const hostKind of ['agy', 'antigravity']) {
    const scoped = await scopeMcpRequest(db, { hostKind, ownerKey: '' }, 'subagent_wait',
      { runIds: ['r'], waitMs: 0, _verifiedOwner: owner('B') }, 'conn');
    assert.equal((await wait(scoped)).wakeArmed, false);
  }
  assert.equal((await wait({ isCancelled: () => true })).reason, 'cancelled');
  for (const params of [{ noNativeWake: true }, { notifyOnComplete: false },
    { _verifiedOwner: { verified: 1, conversationId: 'B' } }]) {
    assert.equal((await wait(params)).wakeArmed, false);
  }
  assert.equal(wake.batches.size, 1);
  await wait({ runIds: ['r', 'r'] });
  assert.equal(wake.batches.get(batchId).ownerConversationId, 'A');
});

test('SQLite abort leaves A intact and does not arm B', async t => {
  const { sql, wake, wait, batchId } = await setup(t);
  const original = wake.batches.get(batchId);
  sql.exec("CREATE TRIGGER fail_transfer BEFORE UPDATE OF owner_conv_id ON wake_batches BEGIN SELECT RAISE(ABORT,'injected'); END");
  assert.equal((await wait()).wakeFallbackReason, 'persistence_failed');
  assert.equal(wake.batches.size, 1);
  assert.equal(wake.batches.get(batchId), original);
  assert.equal(original.ownerConversationId, 'A');
  assert.equal(sql.prepare('SELECT owner_conv_id FROM wake_batches').get().owner_conv_id, 'A');
});

for (const firstOwner of ['A', 'B']) {
  test(firstOwner + ' timeout after C takes over cannot create another batch', async t => {
    const { wake, orch, wait, batchId, pushes } = await setup(t);
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const bus = orch.eventBus;
    const start = bus.waitForRuns.bind(bus);
    bus.waitForRuns = params => {
      if (params.waitId !== 'first') return start(params);
      entered.resolve();
      return resume.promise;
    };
    const pending = wait({ waitId: 'first', _verifiedOwner: owner(firstOwner) });
    await entered.promise;
    const last = await wait({ _verifiedOwner: owner('C') });
    resume.resolve({ reason: 'timeout' });
    const first = await pending;
    assert.equal(first.wakeArmed, false);
    assert.equal(last.batchId, batchId);
    await wake.onRunTerminal('r', terminal);
    assert.deepEqual(pushes, ['C']);
  });
}

test('hold committed after lookup blocks transfer and timeout without touching the old timer', async t => {
  const { sql, wake, wait, batchId } = await setup(t);
  const before = wake.batches.get(batchId);
  const timer = setTimeout(() => {}, 60000).unref();
  wake.retryTimers.set(batchId, timer);
  const claim = wake.transferSingleRunOwner.bind(wake);
  wake.transferSingleRunOwner = (...args) => {
    sql.exec("INSERT INTO session_wake_holds(session_id,from_run_id,created_at,updated_at) VALUES('s','r',1,1)");
    return claim(...args);
  };
  assert.equal((await wait()).wakeFallbackReason, 'wake_held');
  assert.equal(wake.batches.size, 1);
  assert.equal(wake.batches.get(batchId), before);
  assert.equal(wake.retryTimers.get(batchId), timer);
  assert.equal(sql.prepare('SELECT owner_conv_id FROM wake_batches').get().owner_conv_id, 'A');
});

test('explicit single and multi-run waits remain with their original owner', async t => {
  const { wake, wait, batchId, transfer } = await setup(t);
  const explicit = await wake.armBatch({ runIds: ['r'], owner: owner('A') });
  assert.equal(explicit.batchId, batchId);
  const group = await wake.armBatch({ runIds: ['r', 'other'], owner: owner('A') });
  assert.equal((await transfer({ expectedGeneration: 2 })).ok, false);
  const result = await wait();
  assert.equal(result.wakeArmed, true);
  assert.notEqual(result.batchId, batchId);
  assert.equal(wake.batches.get(batchId).ownerConversationId, 'A');
  assert.equal(wake.batches.get(group.batchId).ownerConversationId, 'A');
});

test('A3 blind-review P1: suppressed autoSingle batch does not block another owner from arming a single-run wait', async t => {
  const { wake, wait, batchId } = await setup(t);
  const group = await wake.armBatch({ runIds: ['r', 'other'], owner: owner('A') });
  assert.equal(group.wakeArmed, true);
  assert.equal(wake.batches.get(batchId).state, 'suppressed');
  const result = await wait();
  assert.equal(result.wakeArmed, true);
  assert.notEqual(result.batchId, batchId);
  assert.equal(wake.batches.get(group.batchId).state, 'armed');
  assert.equal(wake.batches.get(result.batchId).state, 'armed');
  assert.equal(wake.batches.get(result.batchId).ownerConversationId, 'B');
});

test('A3 blind-review P2: wake_held blocks cross-owner transfer without blocking original owner or non-autoSingle waits', async t => {
  const { sql, wake, wait, batchId } = await setup(t);
  sql.exec("INSERT INTO session_wake_holds(session_id,from_run_id,created_at,updated_at) VALUES('s','r',1,1)");
  const crossOwner = await wait();
  assert.equal(crossOwner.wakeArmed, false);
  assert.equal(crossOwner.wakeFallbackReason, 'wake_held');

  const sameOwner = await wait({ _verifiedOwner: owner('A') });
  assert.equal(sameOwner.wakeArmed, true);
  assert.equal(sameOwner.batchId, batchId);
  // Explicit wait flipped batchId to autoSingle: false, so B is no longer blocked by cross-owner autoSingle transfer hold.
  assert.equal(wake.batches.get(batchId).autoSingle, false);
  const noAutoSingle = await wait();
  assert.equal(noAutoSingle.wakeArmed, true);
  assert.notEqual(noAutoSingle.batchId, batchId);
});

test('A3 release during owner transfer cannot strand an initial hold', async t => {
  const { db, wake, orch, wait } = await setup(t);
  await db.call('finalizeRun', { sessionId: 's', runId: 'r', status: 'completed', finalText: 'done' });
  orch.eventBus.deferRun('r');
  const transfer = wake.transferSingleRunOwner.bind(wake);
  const claim = t.mock.method(wake, 'transferSingleRunOwner', async (...args) => {
    const result = await transfer(...args);
    orch.eventBus.releaseDeferredRun('r');
    return result;
  });
  const result = await wait({ waitMs: 250 });
  assert.equal(claim.mock.callCount(), 1);
  assert.equal(result.reason, 'settled');
  assert.equal(result.results[0].output, 'done');
});
