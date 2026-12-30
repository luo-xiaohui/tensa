import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { fixture as orchestratorFixture, until } from './m1-harness.mjs';
import { WakeupManager } from '../src/core/wakeup.mjs';
import { _armRunWake } from '../src/core/orchestrator-steer.mjs';

const owner = { verified: true, conversationId: 'parent' };
const pause = { status: 'paused_quota' };
const done = { status: 'completed' };
const running = { status: 'running' };

async function fixture(t, rows, mode = 'all') {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wake = new WakeupManager({ db: { call: async () => ({ ok: true }) } });
  t.after(() => wake.suppressAllForShutdown());
  const pushes = [];
  wake.courier = {
    available: () => true,
    dispatch: (batch, ready, pending) => pushes.push({ ids: ready.map(r => r.runId), pending })
  };
  const runIds = Object.keys(rows);
  const { batchId } = await wake.armBatch({ owner, runIds, mode, autoSingle: runIds.length === 1 });
  const read = id => rows[id];
  const evaluate = () => wake.evaluateBatchNow(batchId, read);
  const tick = async ms => { t.mock.timers.tick(ms); await flush(); };
  async function resume(id) {
    const next = id + '2';
    rows[next] = running;
    const batch = wake.batches.get(batchId);
    const ids = batch.runIds.map(r => r === id ? next : r);
    wake.syncReboundBatches(id, next, [{ ...batch, generation: batch.generation + 1,
      runIds: ids, runIdsKey: [...ids].sort().join(',') }]);
    const result = await _armRunWake({ wakeupManager: wake, _getWakeupRunSummary: read },
      next, { trustedUiWake: true, notifyOnComplete: true }, '', owner);
    assert.equal(result.batchId, batchId);
    assert.equal(wake.batches.size, 1);
  }
  await evaluate();
  return { wake, batchId, rows, pushes, resume, evaluate, tick };
}

test('auto-single quota expires at 30s, repeated evaluation never extends grace', async t => {
  const h = await fixture(t, { a: pause });
  assert.equal(h.pushes.length, 0);
  await h.tick(29_999);
  await h.evaluate();
  assert.equal(h.pushes.length, 0);
  await h.tick(1);
  assert.deepEqual(h.pushes, [{ ids: ['a'], pending: 0 }]);
  assert.equal(h.wake.quotaGrace.size, 0);
});

for (const mode of ['all', 'any']) {
  test(mode + ' replaces both quota runs and wakes exactly once on the requested completion', async t => {
    const h = await fixture(t, { a: pause, b: pause }, mode);
    await h.tick(10_000);
    await h.resume('a');
    await h.resume('b');
    assert.equal(h.wake.quotaGrace.size, 0);
    await h.tick(30_000);
    assert.equal(h.pushes.length, 0);
    h.rows.a2 = done;
    await h.evaluate();
    assert.equal(h.pushes.length, mode === 'any' ? 1 : 0);
    h.rows.b2 = done;
    await h.evaluate();
    assert.deepEqual(h.pushes, [mode === 'any'
      ? { ids: ['a2'], pending: 1 } : { ids: ['a2', 'b2'], pending: 0 }]);
  });

  test(mode + ' partial takeover still reports the other pause at the original deadline', async t => {
    const h = await fixture(t, { a: pause, b: pause }, mode);
    await h.tick(15_000);
    await h.resume('a');
    await h.wake.armBatch({ owner, runIds: ['a2', 'b'], mode });
    await h.evaluate();
    await h.tick(14_999);
    assert.equal(h.pushes.length, 0);
    await h.tick(1);
    assert.deepEqual(h.pushes, [{ ids: ['b'], pending: 1 }]);
    h.rows.a2 = done;
    await h.evaluate();
    assert.equal(h.pushes.length, 1);
  });
}

test('any starts grace with a live sibling, then breaks grace on a hard error', async t => {
  const h = await fixture(t, { a: pause, b: running }, 'any');
  assert.equal(h.wake.isQuotaBuffered('a'), true);
  h.rows.b = { status: 'input_required' };
  await h.evaluate();
  assert.equal(h.pushes.length, 1);
  assert.equal(h.wake.quotaGrace.size, 0);
});

for (const errorCode of ['quota-exceeded', 'backend-quota-cooldown', 'model-quota-exceeded']) {
  test(errorCode + ' alongside success buffers and expiry reads current state', async t => {
    const h = await fixture(t, { a: done, b: { status: 'failed', errorCode } });
    assert.equal(h.pushes.length, 0);
    h.rows.b = running;
    await h.tick(30_000);
    assert.equal(h.pushes.length, 0);
    assert.equal(h.wake.quotaGrace.size, 0);
    h.rows.b = done;
    await h.evaluate();
    assert.equal(h.pushes.length, 1);
  });
}

test('plain success, hard errors and mixed failures dispatch synchronously with evaluation', async t => {
  for (const status of ['completed', 'failed', 'input_required', 'auth_required', 'cancelled', 'cancel_unconfirmed', 'interrupted']) {
    for (const rows of [{ a: { status } }, ...(status === 'completed' ? [] : [{ a: pause, b: { status } }])]) {
      await t.test(Object.keys(rows).length + ' runs: ' + status, async t => {
        const h = await fixture(t, rows);
        assert.equal(h.pushes.length, 1);
        assert.equal(h.wake.quotaGrace.size, 0);
      });
    }
  }
});

for (const action of ['ack', 'shutdown', 'coalesce']) {
  test(action + ' clears the pending quota timer', async t => {
    const h = await fixture(t, { a: pause });
    if (action === 'shutdown') h.wake.suppressAllForShutdown();
    if (action === 'ack') await h.wake.ackRuns(['a'], owner.conversationId);
    if (action === 'coalesce') await h.wake.armBatch({ owner, runIds: ['a', 'b'] });
    assert.equal(h.wake.quotaGrace.size, 0);
    await h.tick(60_000);
    assert.equal(h.pushes.length, 0);
  });
}

test('expiry racing a full takeover discards stale quota summaries', async t => {
  const h = await fixture(t, { a: pause });
  const lookup = Promise.withResolvers();
  h.rows.a = lookup.promise;
  t.mock.timers.tick(30_000);
  await h.resume('a');
  lookup.resolve(pause);
  await flush();
  assert.equal(h.pushes.length, 0);
  h.rows.a2 = done;
  await h.evaluate();
  assert.deepEqual(h.pushes, [{ ids: ['a2'], pending: 0 }]);
});

test('native quota push includes recovery guidance and the new run cannot re-arm after fast delivery', async t => {
  const h = await fixture(t, { a: pause });
  await h.resume('a');
  h.rows.a2 = { status: 'failed', errorCode: 'model-quota-exceeded' };
  const messages = [];
  h.wake.courier = null;
  h.wake.env = { ANTIGRAVITY_AGENTAPI_EXE: 'fake', ANTIGRAVITY_LS_ADDRESS: 'fake' };
  h.wake.execFileFn = (_, args, opts, cb) => { messages.push(args.at(-1)); cb(null); };
  await h.evaluate();
  await h.tick(30_000);
  assert.match(messages[0], /^\[agy-subagents wakeup\][\s\S]*继续 in Tensa/);
  const result = await _armRunWake({ wakeupManager: h.wake }, 'a2', { trustedUiWake: true }, '', owner);
  assert.equal(result.batchId, h.batchId);
  assert.equal(h.wake.batches.get(h.batchId).state, 'delivered');
  assert.equal(messages.length, 1);
});

test('plain resume from another verified conversation leaves the old quota batch with its owner', async t => {
  const h = await orchestratorFixture(t, ctx => ctx.isResume ? done : pause);
  const wake = new WakeupManager({ db: h.db });
  h.orch.wakeupManager = wake;
  t.after(() => wake.suppressAllForShutdown());
  const pushes = [];
  wake.courier = {
    available: () => true,
    dispatch: (batch, ready) => pushes.push({ owner: batch.ownerConversationId, ids: ready.map(r => r.runId) })
  };
  const first = await h.run(undefined, { _verifiedOwner: owner });
  await h.finish(first);
  await until(() => wake.isQuotaBuffered(first.runId));
  const other = { verified: true, conversationId: 'other' };
  const next = await h.orch.run({ sessionId: first.sessionId, prompt: '继续', _verifiedOwner: other });
  await h.finish(next);
  await until(() => pushes.length);
  assert.deepEqual(wake.batches.get(first.batchId).runIds, [first.runId]);
  assert.equal(wake.batches.get(first.batchId).ownerConversationId, owner.conversationId);
  assert.deepEqual(pushes, [{ owner: other.conversationId, ids: [next.runId] }]);
});

test('all takes over a paused member before its sibling finishes without starting grace', async t => {
  const h = await fixture(t, { a: pause, b: running });
  assert.equal(h.wake.isQuotaBuffered('a'), true);
  assert.equal(h.wake.isQuotaBuffered('b'), false);
  assert.equal(h.wake.quotaGrace.size, 0);
  await h.tick(30_000);
  await h.resume('a');
  assert.deepEqual(h.wake.batches.get(h.batchId).runIds, ['a2', 'b']);
  assert.equal(h.wake.isQuotaBuffered('a'), false);
  h.rows.a2 = done;
  await h.evaluate();
  assert.deepEqual(h.pushes, []);
  h.rows.b = done;
  await h.evaluate();
  await h.tick(30_000);
  assert.deepEqual(h.pushes, [{ ids: ['a2', 'b'], pending: 0 }]);
});
