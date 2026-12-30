import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { isMutation, UiRpcRouter } from '../src/core/ui-router.mjs';
import { WakeupManager } from '../src/core/wakeup.mjs';
import { DbClient } from '../src/db/client.mjs';
import { runMigrations } from '../src/db/schema.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';

async function until(check, message = 'condition timed out') {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(5);
  }
  assert.fail(message);
}

// Keep hook state between renders, with real React elements and workspace handlers.
// No browser effects, native agent, socket listener or live daemon is needed.
function workspace(store, sessionId, active = 'parent', options = {}) {
  const hooks = [];
  let cursor;
  const UI = createUiKit({ React: {
    ...React,
    useState(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = typeof initial === 'function' ? initial() : initial;
      return [hooks[i], value => { hooks[i] = typeof value === 'function' ? value(hooks[i]) : value; }];
    },
    useRef: value => hooks[cursor++] ??= { current: value },
    useMemo: fn => fn(), useCallback: fn => fn, useEffect() {}, useLayoutEffect() {},
    useSyncExternalStore: (_, snapshot) => snapshot()
  } });
  const { SubagentWorkspaceView } = createWorkspaceView({
    UI, Widgets: createSharedWidgets(UI), store, adapter: { currentConversationId: () => active, ...options }
  });
  function all(predicate) {
    cursor = 0;
    const nodes = [];
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node?.props) return;
      if (predicate(node)) nodes.push(node);
      visit(node.props.children);
    }
    visit(SubagentWorkspaceView({ mode: 'docked', initialSessionId: sessionId }));
    return nodes;
  }
  const find = (id, index = 0) => all(node => node.props['data-testid'] === 'agysub-' + id)[index]?.props;
  const input = () => all(node => node.type === 'textarea')[0].props;
  return {
    all, find,
    toggle: () => find('wake-parent-toggle'),
    async send(value, metaKey = false) {
      input().onChange({ target: { value, style: {}, scrollHeight: 30 } });
      input().onKeyDown({ key: 'Enter', metaKey, preventDefault() {} });
      await until(() => !input().readOnly, 'composer did not finish sending');
    }
  };
}

async function fixture(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'agy-1b-')));
  const paths = getDataPaths(join(cwd, 'state'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const sql = new DatabaseSync(paths.stateDb);
  const settingsStore = new SettingsStore(paths.settingsJson);
  settingsStore.update({ platforms: { codex: { experimentalAppServer: false } } }, settingsStore.get().version);
  const runs = [], pushes = [], requests = [];
  const h = { cwd, paths, db, sql, runs, pushes, requests, initialize: true };
  const backend = {
    async execute(ctx) {
      const gate = Promise.withResolvers();
      ctx.registerAbortHandler(async () => {
        h.holdAtAbort = await db.call('listWakeHolds');
        gate.resolve({ status: 'interrupted' });
        return { status: 'interrupted' };
      });
      if (h.initialize && !ctx.isResume) await ctx.onBackendSessionId('native_' + ctx.sessionId);
      runs.push({ ...ctx, finish: (result = { status: 'completed', finalText: 'ok' }) => gate.resolve(result) });
      return gate.promise;
    }
  };
  h.boot = async () => {
    await db.start();
    const wake = new WakeupManager({ paths, db, env: {}, retryDelaysMs: [] });
    wake.courier = {
      available: () => true,
      async dispatch(batch, ready) {
        pushes.push({ owner: batch.ownerConversationId, ids: [...batch.runIds], ready: ready.map(r => r.runId) });
      }
    };
    const orch = new Orchestrator({ db, paths, settingsStore, eventBus: new EventBus(db), wakeupManager: wake, backends: { codex: backend } });
    const daemon = new SubagentsDaemon({ dataDir: paths.dataDir });
    Object.assign(daemon, { db, orchestrator: orch, wakeupManager: wake, settingsStore });
    const router = new UiRpcRouter({ orchestrator: orch, settingsStore, buildStatusPayload: () => daemon.getStatus() });
    const store = createRpcStore({ transport(raw) {
      const msg = JSON.parse(raw);
      requests.push(msg);
      void router.invoke(msg, { hostKind: 'workbench' }).then(reply => store.receive(msg.id, reply));
    } });
    Object.assign(h, { store, wake, orch, daemon });
    const status = await store.loadStatus();
    assert.equal(status.wakeupCapability.nativePushAvailable, true);
    assert.equal(store.supportsMethod('runs.queue.update'), true);
  };
  h.refresh = async id => {
    await h.store.refreshSessions();
    return h.store.loadSessionDetail(id);
  };
  h.at = i => until(() => runs[i], 'missing backend execution ' + i);
  h.complete = async (run, result) => {
    run.finish(result);
    await h.orch.runPromises.get(run.runId);
    await h.wake.mutation;
  };
  h.start = async (extra = {}) => {
    const index = runs.length;
    const res = await h.store.request('runs.start', { cwd, prompt: 'first', backend: 'codex',
      permission: 'read-only', hostKind: 'antigravity', conversationId: 'parent', ...extra });
    const run = await h.at(index);
    assert.equal(run.runId, res.runId);
    await h.refresh(run.sessionId);
    return run;
  };
  h.arm = run => h.wake.armBatch({ runIds: [run.runId], owner: { verified: true, conversationId: 'parent' }, autoSingle: true });
  h.links = () => sql.prepare('SELECT from_run_id, to_run_id, kind FROM run_links ORDER BY rowid').all()
    .map(row => Object.values(row));
  h.stop = async () => {
    h.store.dispose();
    h.wake.suppressAllForShutdown();
    await h.orch.shutdown();
    await db.close();
  };
  t.after(async () => {
    await h.stop();
    sql.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  await h.boot();
  return h;
}

test('independent UI items, command deduplication, stale edits, Escape, Enter and targeted cancellation', async t => {
  const h = await fixture(t);
  const { sessionId } = await h.start();
  const { store } = h;
  assert.ok(isMutation('runs.queue.update'));
  const ui = workspace(store, sessionId);
  await ui.send('A');
  await ui.send('B');
  const sent = h.requests.filter(r => r.method === 'runs.enqueue').map(r => r.params);
  assert.ok(sent[0].commandId && sent[1].commandId && sent[0].commandId !== sent[1].commandId);
  assert.ok(sent.every(p => p.notifyOnComplete === true));
  const { queuedFollowUps: items, queuedFollowUp } = await h.refresh(sessionId);
  const [a, b] = items;
  assert.deepEqual(items.map(x => x.text), ['A', 'B']);
  assert.deepEqual(a, queuedFollowUp);
  assert.equal((await store.enqueueFollowUp(sent[1])).queued.item.itemId, b.itemId);
  await assert.rejects(store.enqueueFollowUp({ ...sent[1], prompt: 'different' }), { code: 'idempotency-conflict' });
  const kit = createUiKit({ React: {
    ...React, useSyncExternalStore: (subscribe, read) => React.useSyncExternalStore(subscribe, read, read)
  } });
  const { SubagentWorkspaceView } = createWorkspaceView({
    UI: kit, Widgets: createSharedWidgets(kit), store, adapter: { currentConversationId: () => 'parent' }
  });
  const markup = renderToStaticMarkup(React.createElement(SubagentWorkspaceView, { mode: 'docked', initialSessionId: sessionId }));
  assert.equal(markup.match(/class="asub-queue-item"/g)?.length, 2);
  assert.match(markup, /agysub-wake-parent-toggle/);
  assert.doesNotMatch(markup, /agysub-composer-steer|>插话</);
  assert.equal(ui.all(n => n.props.className === 'asub-queue-item').length, 2);
  assert.equal(ui.all(n => n.props.className === 'asub-queue-list').length, 1);
  assert.equal(ui.find('queue-steer', 1).children, '立即切入');
  assert.equal(ui.find('composer-steer'), undefined);
  assert.equal(ui.find('queue-retry'), undefined);
  assert.equal(ui.find('queue-cancel').children, '×');
  ui.find('queue-edit', 1).onClick();
  ui.find('queue-input').onKeyDown({ key: 'Escape', preventDefault() {} });
  assert.equal(ui.find('queue-input'), undefined);
  ui.find('queue-edit', 1).onClick();
  ui.find('queue-input').onChange({ target: { value: 'edited B' } });
  ui.find('queue-input').onKeyDown({ key: 'Enter', metaKey: true, preventDefault() {} });
  await until(() => !ui.find('queue-input'));
  const edited = await store.request('runs.queue.get', { sessionId });
  assert.deepEqual(edited.queuedFollowUps[0], a);
  assert.equal(edited.queuedFollowUps[1].text, 'edited B');
  assert.notEqual(edited.queuedFollowUps[1].revision, b.revision);
  await assert.rejects(store.updateQueuedFollowUp({ sessionId, itemId: b.itemId, expectedRevision: b.revision, prompt: 'stale' }),
    { code: 'queue-revision-mismatch' });
  await ui.find('queue-cancel').onClick();
  const after = await h.refresh(sessionId);
  assert.deepEqual(after.queuedFollowUps, [edited.queuedFollowUps[1]]);
  assert.equal(after.queuedFollowUp.itemId, b.itemId);
  assert.equal(ui.all(n => n.props.title === 'edited B').length, 1);
  await h.complete(h.runs[0]);
  const next = await h.at(1);
  assert.equal(next.prompt, 'edited B');
  await h.complete(next);
  await until(() => h.pushes.length);
  assert.deepEqual(h.pushes, [{ owner: 'parent', ids: [next.runId], ready: [next.runId] }]);
});

test('atomic three-run handoff preserves a single armed batch until the final item completes', async t => {
  const h = await fixture(t);
  const first = await h.start();
  const { batchId } = await h.arm(first);
  const ui = workspace(h.store, first.sessionId);
  await ui.send('A');
  await ui.send('B');
  let previous = first;
  for (const [i, prompt] of ['A', 'B'].entries()) {
    await h.complete(previous);
    const next = await h.at(i + 1);
    assert.equal(next.prompt, prompt);
    assert.deepEqual(h.links().at(-1), [previous.runId, next.runId, 'queued']);
    const persisted = await h.db.call('listWakeBatches');
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].batchId, batchId);
    assert.equal(persisted[0].generation, i + 2);
    assert.deepEqual(persisted[0].runIds, [next.runId]);
    assert.deepEqual(h.wake.batches.get(batchId).runIds, [next.runId]);
    assert.deepEqual(await h.db.call('listWakeHolds'), []);
    assert.equal(h.wake.deferredRuns.size, 0);
    assert.deepEqual(h.pushes, []);
    previous = next;
  }
  await h.complete(previous);
  await until(() => h.pushes.length);
  assert.deepEqual(h.pushes, [{ owner: 'parent', ids: [previous.runId], ready: [previous.runId] }]);
});

test('promote B before abort and recover an interrupted handoff from SQLite without an early wake', async t => {
  const h = await fixture(t);
  const first = await h.start();
  const { sessionId, runId } = first;
  const { batchId } = await h.arm(first);
  const ui = workspace(h.store, sessionId);
  await ui.send('A');
  await ui.send('B');
  await h.refresh(sessionId);
  // Freeze the drain between terminal commit and dispatch, then replace the entire worker and manager.
  h.orch.worktreeOpsInFlight.add(sessionId);
  await ui.find('queue-steer', 1).onClick();
  await h.orch.runPromises.get(runId);
  assert.equal(h.holdAtAbort[0].fromRunId, runId);
  assert.equal(h.holdAtAbort[0].mode, 'steer');
  assert.equal((await h.db.call('getRun', { runId })).status, 'interrupted');
  assert.deepEqual((await h.refresh(sessionId)).queuedFollowUps.map(i => [i.text, i.mode]), [['B', 'steer'], ['A', 'queue']]);
  await h.stop();
  await h.boot();
  await h.wake.restorePersistedBatches(id => h.db.call('getRun', { runId: id }));
  assert.ok(h.wake.deferredRuns.has(runId));
  assert.deepEqual(h.pushes, []);
  await h.orch.reconcileOrphans();
  const second = await h.at(1);
  assert.equal(second.prompt, 'B');
  assert.deepEqual(h.links(), [[runId, second.runId, 'steer']]);
  assert.deepEqual(h.wake.batches.get(batchId).runIds, [second.runId]);
  await h.complete(second);
  const third = await h.at(2);
  assert.equal(third.prompt, 'A');
  assert.deepEqual(h.pushes, []);
  await h.complete(third);
  await until(() => h.pushes.length);
  assert.deepEqual(h.pushes[0].ids, [third.runId]);
});

for (const [active, override] of [['parent', false], ['other', false], ['other', true]]) {
  test('manual follow-up for ' + active + ' with toggle override ' + override, async t => {
    const h = await fixture(t);
    const first = await h.start();
    await h.complete(first);
    await h.refresh(first.sessionId);
    const ui = workspace(h.store, first.sessionId, active);
    assert.equal(ui.toggle()['aria-pressed'], active === 'parent');
    if (override) ui.toggle().onClick();
    const expected = active === 'parent' || override;
    assert.equal(ui.toggle()['aria-pressed'], expected);
    await ui.send('manual follow-up');
    const next = await h.at(1);
    assert.equal(h.requests.filter(r => r.method === 'runs.start').at(-1).params.notifyOnComplete, expected);
    const batches = await h.db.call('listWakeBatches');
    assert.deepEqual(batches.map(b => b.ownerConversationId), expected ? ['parent'] : []);
    await h.complete(next);
    if (expected) await until(() => h.pushes.length);
    assert.deepEqual(h.pushes, expected ? [{ owner: 'parent', ids: [next.runId], ready: [next.runId] }] : []);
  });
}

for (const kind of ['resume', 'redispatch', 'refork']) {
  test('quota ' + kind + ' carries the saved owner, links the failed run and wakes the inactive parent', async t => {
    const h = await fixture(t);
    h.initialize = kind !== 'redispatch';
    let failed = await h.start();
    let parent;
    if (kind === 'refork') {
      parent = failed;
      await h.complete(parent);
      h.initialize = false;
      await h.store.request('runs.fork', { sessionId: parent.sessionId, prompt: 'fork task' });
      failed = await h.at(1);
    }
    const { batchId } = await h.arm(failed);
    await h.complete(failed, { status: 'failed', errorCode: 'quota-exceeded', errorMessage: 'Usage limit. Try again in 30 minutes.' });
    assert.equal((await h.db.call('getSession', { sessionId: failed.sessionId })).latestStatusPhase, 'paused');
    await until(() => h.wake.isQuotaBuffered(failed.runId));
    assert.equal(h.pushes.length, 0);
    h.initialize = true;
    await h.store.loadStatus();
    await h.refresh(failed.sessionId);
    const ui = workspace(h.store, failed.sessionId, 'other');
    assert.equal(ui.toggle()['aria-pressed'], true);
    const index = h.runs.length;
    ui.find('quota-resume').onClick();
    const next = await h.at(index);
    const req = h.requests.find(r => r.params.retryOfRunId === failed.runId);
    assert.equal(req.params.notifyOnComplete, true);
    assert.equal(req.method, parent ? 'runs.fork' : 'runs.start');
    if (kind !== 'resume') assert.equal(req.params.retryOfSessionId, failed.sessionId);
    if (parent) assert.equal(req.params.sessionId, parent.sessionId);
    assert.equal(next.sessionId === failed.sessionId, kind === 'resume');
    assert.equal(next.prompt, kind === 'resume' ? '继续' : failed.prompt);
    assert.equal((await h.db.call('getSession', { sessionId: next.sessionId })).conversationId, 'parent');
    assert.deepEqual(h.links(), [[failed.runId, next.runId, 'quota_retry']]);
    assert.deepEqual(h.wake.batches.get(batchId).runIds, [next.runId]);
    assert.equal(h.wake.batches.size, 1);
    assert.equal(h.wake.quotaGrace.size, 0);
    await h.complete(next);
    await until(() => h.pushes.length);
    assert.deepEqual(h.pushes, [{ owner: 'parent', ids: [next.runId], ready: [next.runId] }]);
  });
}

test('forged UI conversation and MCP trustedUiWake cannot redirect or authorize wakeups', async t => {
  const h = await fixture(t);
  const first = await h.start({ trustedUiWake: true, notifyOnComplete: true });
  const { sessionId } = first;
  assert.equal(h.wake.batches.size, 0);
  await h.complete(first);
  const params = { sessionId, prompt: 'more', conversationId: 'forged', trustedUiWake: true, notifyOnComplete: true };
  const accepted = await h.store.request('runs.start', params);
  assert.equal(h.wake.batches.get(accepted.batchId).ownerConversationId, 'parent');
  await h.complete(await h.at(1));
  await until(() => h.pushes.length);
  let reply;
  await h.daemon._processUdsMessage({ id: 1, method: 'subagent_run', params }, {
    getPeer: () => ({ hostKind: 'antigravity', ownerKey: '' }), getRole: () => 'mcp',
    isAuthenticated: () => true, connectionId: 'test', activeWaitIds: new Set(), cancelledWaitIds: new Set(),
    socket: { destroyed: false }, sendLine: r => { reply = r; }
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.result.wakeArmed, false);
  await h.complete(await h.at(2));
  const external = await h.start({ hostKind: 'codex' });
  assert.equal(workspace(h.store, external.sessionId).toggle(), undefined);
  await h.complete(external);
  const spoof = await h.store.request('runs.start', { ...params, sessionId: external.sessionId, hostKind: 'antigravity' });
  assert.equal(spoof.wakeArmed, false);
  await h.complete(await h.at(4));
  assert.deepEqual(h.pushes.map(p => p.owner), ['parent']);
  for (const options of [{ embedded: true }, { readOnly: true }]) {
    assert.equal(workspace(h.store, sessionId, 'parent', options).toggle(), undefined);
  }
  h.wake.courier.available = () => false;
  await h.store.loadStatus();
  assert.equal(workspace(h.store, sessionId).toggle(), undefined);
});

test('direct Command-Enter creates a separate steer command and honors disabled wake', async t => {
  const h = await fixture(t);
  const first = await h.start();
  const ui = workspace(h.store, first.sessionId);
  ui.toggle().onClick();
  await ui.send('new priority', true);
  const next = await h.at(1);
  const req = h.requests.find(r => r.method === 'runs.steer');
  assert.ok(req.params.commandId);
  assert.equal(req.params.notifyOnComplete, false);
  assert.equal(next.prompt, 'new priority');
  assert.deepEqual(h.links(), [[first.runId, next.runId, 'steer']]);
  await h.complete(next);
  assert.deepEqual(h.pushes, []);
});

test('v8 migration drains legacy rows once, preserves errors and redacts stored prompts', async t => {
  const h = await fixture(t);
  const run = await h.start();
  await h.complete(run);
  const { sql, db } = h;
  const secret = 'token sk-abcdefghijklmnop1234567890';
  sql.prepare('INSERT INTO queued_follow_ups VALUES (?, ?, ?, ?)').run(run.sessionId, 'old', secret, '{"code":"offline"}');
  runMigrations(sql);
  runMigrations(sql);
  assert.equal(sql.prepare('PRAGMA user_version').get().user_version, 8);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM queued_follow_ups').get().n, 0);
  const { queuedFollowUps } = await h.refresh(run.sessionId);
  assert.equal(queuedFollowUps.length, 1);
  const [item] = queuedFollowUps;
  assert.equal(item.error.code, 'offline');
  assert.equal(item.text, 'token <redacted-api-key>');
  const ui = workspace(h.store, run.sessionId);
  await ui.find('queue-retry').onClick();
  const next = await h.at(1);
  assert.equal(next.prompt, item.text);
  const sessionId = run.sessionId;
  await db.call('enqueueFollowUp', { sessionId, prompt: secret, commandId: 'one' });
  assert.equal(sql.prepare('SELECT prompt FROM queued_follow_up_items').get().prompt, 'token <redacted-api-key>');
  await assert.rejects(db.call('enqueueFollowUp', { sessionId, prompt: 'x'.repeat(200001) }), { code: 'queue-too-large' });
  for (let i = 1; i < 20; i++) await db.call('enqueueFollowUp', { sessionId, prompt: 'task ' + i });
  await assert.rejects(db.call('enqueueFollowUp', { sessionId, prompt: 'overflow' }), { code: 'queue-full' });
  assert.equal((await db.call('enqueueFollowUp', { sessionId, prompt: secret, commandId: 'one' })).items.length, 20);
  assert.equal((await db.call('cancelQueuedFollowUp', { sessionId })).remainingCount, 0);
  await h.complete(next);
});

test('failed accept rolls back consumption, cancellation releases the held parent exactly once', async t => {
  const h = await fixture(t);
  const first = await h.start();
  const { sessionId, runId } = first;
  const { batchId } = await h.arm(first);
  h.orch.worktreeOpsInFlight.add(sessionId);
  const { queued: { item } } = await h.store.enqueueFollowUp({ sessionId, prompt: 'pending' });
  await h.complete(first);
  const session = await h.db.call('getSession', { sessionId });
  const payload = { session, run: { runId, permission: session.permission }, isResume: true,
    queuedFollowUpItemId: item.itemId, queuedFollowUpRevision: item.revision };
  await assert.rejects(h.db.call('acceptRun', { ...payload, queuedFollowUpRevision: 'stale' }), { code: 'queue-changed' });
  await assert.rejects(h.db.call('acceptRun', payload), /UNIQUE constraint/);
  assert.equal((await h.db.call('listWakeHolds'))[0].fromRunId, runId);
  assert.deepEqual(h.links(), []);
  assert.deepEqual(h.wake.batches.get(batchId).runIds, [runId]);
  assert.deepEqual(h.pushes, []);
  const cancelled = await h.store.cancelQueuedFollowUp({ sessionId, itemId: item.itemId, expectedRevision: item.revision });
  assert.equal(cancelled.releasedWakeFromRunId, runId);
  assert.deepEqual(await h.db.call('listWakeHolds'), []);
  await until(() => h.pushes.length);
  assert.deepEqual(h.pushes.map(p => p.ids), [[runId]]);
});

test('a committed hold blocks a concurrent send before deferRun, then every armed group rebinds in the accept transaction', async t => {
  const h = await fixture(t);
  const first = await h.start();
  const { sessionId, runId } = first;
  const { db, wake, sql } = h;
  const owner = { verified: true, conversationId: 'parent' };
  for (const id of ['group-a', 'group-b']) {
    await wake.armBatch({ batchId: id, runIds: [runId, id], owner });
    sql.prepare("UPDATE wake_batches SET attempts = 2, last_error = 'offline' WHERE batch_id = ?").run(id);
  }
  await wake.armBatch({ batchId: 'unrelated', runIds: ['unrelated-run'], owner });
  await h.store.enqueueFollowUp({ sessionId, prompt: 'follow', commandId: 'transfer' });
  const finalized = Promise.withResolvers(), release = Promise.withResolvers();
  const original = db.call.bind(db);
  let accepted;
  t.mock.method(db, 'call', async (method, params) => {
    const result = await original(method, params);
    if (method === 'finalizeRun' && params.runId === runId) {
      finalized.resolve(result);
      await release.promise;
    }
    if (method === 'acceptRun' && params.queuedFollowUpItemId) accepted = result;
    return result;
  });
  first.finish();
  try {
    const result = await finalized.promise;
    assert.equal(result.deferredForFollowUp, true);
    assert.equal(result.wakeHoldFromRunId, runId);
    assert.equal(wake.deferredRuns.has(runId), false);
    await wake.onRunTerminal(runId, id => id === runId ? db.call('getRun', { runId }) : { status: 'completed' });
    assert.equal(h.pushes.length, 0);
    assert.equal(wake.batches.get('group-a').state, 'armed');
    for (const id of ['group-a', 'group-b']) wake.retryTimers.set(id, setTimeout(() => {}, 60000).unref());
  } finally {
    release.resolve();
  }
  const next = await h.at(1);
  assert.equal(accepted.wakeTransferFromRunId, runId);
  assert.equal(accepted.reboundWakeBatches.length, 2);
  const persisted = await db.call('listWakeBatches');
  assert.equal(persisted.length, 3, 'no extra auto-single when a group covers the new run');
  for (const batch of accepted.reboundWakeBatches) {
    assert.deepEqual(batch, persisted.find(b => b.batchId === batch.batchId));
    assert.deepEqual(batch, wake.batches.get(batch.batchId));
    assert.equal(batch.generation, 2);
    assert.equal(batch.lastError, '');
    assert.equal(batch.attempts, 0);
    assert.deepEqual(batch.runIds, [next.runId, batch.batchId]);
    assert.equal(batch.runIdsKey, [...batch.runIds].sort().join(','));
  }
  assert.equal(wake.retryTimers.size, 0);
  assert.equal(wake.batches.get('unrelated').generation, 1);
  assert.equal(sql.prepare('SELECT command_id FROM run_links').get().command_id, 'transfer');
  await h.complete(next);
  assert.equal(h.pushes.length, 0, 'remaining group members are still pending');
});

test('a failed item stays editable and independently retryable while a ready sibling runs', async t => {
  const h = await fixture(t);
  const first = await h.start();
  const { sessionId } = first;
  const { queued: { item } } = await h.store.enqueueFollowUp({ sessionId, prompt: 'failed' });
  await h.db.call('failQueuedFollowUp', { sessionId, itemId: item.itemId, revision: item.revision, code: 'offline', message: 'offline' });
  await h.store.enqueueFollowUp({ sessionId, prompt: 'ready' });
  await h.complete(first);
  const sibling = await h.at(1);
  assert.equal(sibling.prompt, 'ready');
  const ui = workspace(h.store, sessionId);
  await h.refresh(sessionId);
  assert.equal(ui.find('queue-steer'), undefined);
  assert.ok(ui.find('queue-retry'));
  await ui.find('queue-retry').onClick();
  const retried = (await h.refresh(sessionId)).queuedFollowUp;
  assert.equal(retried.itemId, item.itemId);
  assert.notEqual(retried.revision, item.revision);
  assert.equal(retried.error, null);
  await h.complete(sibling);
  const last = await h.at(2);
  assert.equal(last.prompt, 'failed');
  await h.complete(last);
  await until(() => h.pushes.length);
  assert.deepEqual(h.pushes.map(p => p.ids), [[last.runId]]);
});

test('legacy sending batches missing a canonical key recover as unknown without allowing a stale target overwrite', async t => {
  const { db, wake } = await fixture(t);
  const row = { batchId: 'legacy', ownerConversationId: 'parent', runIds: ['r1'], state: 'sending' };
  await db.call('upsertWakeBatch', row);
  await wake.restorePersistedBatches();
  const [restored] = await db.call('listWakeBatches', { states: ['unknown'] });
  assert.equal(restored.runIdsKey, 'r1');
  const stale = await db.call('upsertWakeBatch', { ...row, runIds: ['other'], state: 'armed' });
  assert.equal(stale.ok, false);
});

test('steer releases session_wake_holds and deferredRuns when abort throws or returns cancel_unconfirmed', async t => {
  const h = await fixture(t);
  const first = await h.start();
  const { sessionId, runId } = first;
  const origAbort = h.orch.abort.bind(h.orch);

  h.orch.abort = async () => { throw new Error('abort-boom'); };
  await assert.rejects(
    h.orch.steer({ sessionId, prompt: 'throw-case', commandId: 'cmd-throw' }),
    /abort-boom/
  );
  assert.deepEqual(await h.db.call('listWakeHolds'), [], 'hold cleared on abort throw');
  assert.equal(h.wake.deferredRuns.has(runId), false, 'deferredRuns cleared on abort throw');

  h.orch.abort = async () => ({ status: 'cancel_unconfirmed' });
  const unconfirmed = await h.orch.steer({ sessionId, prompt: 'unconfirmed-case', commandId: 'cmd-unconf' });
  assert.equal(unconfirmed.steered, false);
  assert.equal(unconfirmed.status, 'cancel_unconfirmed');
  assert.deepEqual(await h.db.call('listWakeHolds'), [], 'hold cleared on cancel_unconfirmed');
  assert.equal(h.wake.deferredRuns.has(runId), false, 'deferredRuns cleared on cancel_unconfirmed');

  h.orch.abort = origAbort;
  await h.db.call('cancelQueuedFollowUp', { sessionId });
  await h.complete(first);
});

test('direct acceptRun transfers and clears any pre-existing session_wake_holds, and null/itemId-only consumption works', async t => {
  const h = await fixture(t);
  const first = await h.start();
  const { sessionId, runId } = first;
  const q1 = await h.db.call('enqueueFollowUp', { sessionId, prompt: 'q-null-item', revision: 'rev-null' });
  await h.db.call('enqueueFollowUp', { sessionId, prompt: 'q-id-only', revision: 'rev-id' });
  await h.complete(first);

  // Simulate paused drain by failing first item? Instead test direct DB acceptRun with null itemId on a fresh idle session
  const sess = await h.db.call('getSession', { sessionId });
  const second = await h.at(1);
  await h.complete(second);
  const third = await h.at(2);
  await h.complete(third);
  await until(() => h.pushes.length >= 1);

  // Now test acceptRun directly for: (a) null queuedFollowUpItemId with revision, (b) itemId-only, (c) pre-existing wake hold on direct run
  const enqA = await h.db.call('enqueueFollowUp', { sessionId, prompt: 'null-item-id', revision: 'r-null' });
  const accA = await h.db.call('acceptRun', {
    session: sess,
    run: { runId: 'run_null_item', turn: 10, backend: sess.backend, permission: sess.permission, promptSummary: 'null-item-id', createdAt: Date.now() },
    queuedFollowUpRevision: enqA.item.revision,
    queuedFollowUpItemId: null,
    isResume: true
  });
  assert.equal(accA.deduplicated, false);
  await h.db.call('finalizeRun', { runId: 'run_null_item', sessionId, status: 'completed', finalText: 'ok', endedAt: Date.now() });

  const enqB = await h.db.call('enqueueFollowUp', { sessionId, prompt: 'id-only', revision: 'r-id-only' });
  const accB = await h.db.call('acceptRun', {
    session: sess,
    run: { runId: 'run_id_only', turn: 11, backend: sess.backend, permission: sess.permission, promptSummary: 'id-only', createdAt: Date.now() },
    queuedFollowUpRevision: '',
    queuedFollowUpItemId: enqB.item.itemId,
    isResume: true
  });
  assert.equal(accB.deduplicated, false);

  // Enqueue a follow-up so finalizeRun creates a wake hold for run_id_only, then start a DIRECT run (no queue params)
  await h.db.call('enqueueFollowUp', { sessionId, prompt: 'held-next', revision: 'r-held' });
  await h.db.call('upsertWakeBatch', { batchId: 'direct-hold-batch', ownerConversationId: 'parent', runIds: ['run_id_only'], runIdsKey: 'run_id_only', state: 'armed' });
  const fin = await h.db.call('finalizeRun', { runId: 'run_id_only', sessionId, status: 'completed', finalText: 'ok', endedAt: Date.now() });
  assert.equal(fin.deferredForFollowUp, true);
  assert.equal(fin.wakeHoldFromRunId, 'run_id_only');

  const accDirect = await h.db.call('acceptRun', {
    session: sess,
    run: { runId: 'run_direct_next', turn: 12, backend: sess.backend, permission: sess.permission, promptSummary: 'manual', createdAt: Date.now() },
    isResume: true
  });
  assert.equal(accDirect.wakeTransferFromRunId, 'run_id_only');
  assert.equal(accDirect.reboundWakeBatches.length, 1);
  assert.deepEqual(accDirect.reboundWakeBatches[0].runIds, ['run_direct_next']);
  assert.deepEqual(await h.db.call('listWakeHolds'), [], 'stale wake hold cleared by direct acceptRun');
  await h.db.call('finalizeRun', { runId: 'run_direct_next', sessionId, status: 'completed', finalText: 'ok', endedAt: Date.now() });
  await h.db.call('cancelQueuedFollowUp', { sessionId });
});

test('inline edit cancel exits edit mode without deleting item, and read-only native sessions hide queue actions', async t => {
  const h = await fixture(t);
  const first = await h.start();
  const { sessionId } = first;
  await h.store.enqueueFollowUp({ sessionId, prompt: 'keep-me' });
  const ui = workspace(h.store, sessionId);
  await h.refresh(sessionId);

  ui.find('queue-edit').onClick();
  assert.ok(ui.find('queue-input'));
  assert.equal(ui.find('queue-cancel'), undefined, 'delete button hidden while inline editing');
  ui.find('queue-edit-cancel').onClick();
  assert.equal(ui.find('queue-input'), undefined);
  assert.equal((await h.refresh(sessionId)).queuedFollowUps.length, 1, 'item preserved after cancelling inline edit');

  // Read-only native session hides wake toggle and queue mutation controls
  const nativeId = 'native:antigravity:ro1';
  h.store.state.details[nativeId] = {
    session: { sessionId: nativeId, backend: 'agy', hostKind: 'antigravity', conversationId: 'parent', status: 'idle', title: 'Native', isHostNative: true },
    runs: [],
    queuedFollowUps: [{ itemId: 'q-ro', revision: 'rev-ro', text: 'noop', error: { code: 'x', message: 'y' } }]
  };
  h.store.state.sessions = [...h.store.state.sessions, { sessionId: nativeId, backend: 'agy', hostKind: 'antigravity', status: 'idle', isHostNative: true }];
  const roUi = workspace(h.store, nativeId);
  assert.equal(roUi.find('wake-parent-toggle'), undefined);
  assert.equal(roUi.find('queue-edit'), undefined);
  assert.equal(roUi.find('queue-retry'), undefined);
  assert.equal(roUi.find('queue-cancel'), undefined);
  assert.equal(roUi.find('queue-steer'), undefined);
  await h.complete(first);
});

test('wait keeps an unlinked quota pause and points to the latest same-session turn only', async t => {
  const h = await fixture(t);
  const first = await h.start();
  const { sessionId } = first;
  const read = (...runIds) => h.orch.wait({ runIds, waitMs: 0, noNativeWake: true });
  const { batchId } = await h.arm(first);
  const other = await h.wake.armBatch({ runIds: [first.runId], owner: { verified: true, conversationId: 'other' } });
  await h.complete(first, { status: 'failed', errorCode: 'quota-exceeded', errorMessage: 'Usage limit. Try again in 30 minutes.' });
  const paused = (await read(first.runId)).results[0];
  assert.equal(paused.status, 'paused_quota');
  assert.equal('supersededBy' in paused, false);
  assert.equal(h.orch.eventBus.runStates.get(first.runId), 'paused_quota');
  assert.equal(h.pushes.length, 0);
  h.orch.quotaGuard.clear('codex');
  const second = await h.store.request('runs.start', { sessionId, prompt: '继续', notifyOnComplete: true });
  assert.deepEqual(h.links(), []);
  assert.deepEqual(h.wake.batches.get(batchId).runIds, [second.runId]);
  assert.deepEqual(h.wake.batches.get(other.batchId).runIds, [first.runId]);
  assert.equal(h.wake.quotaGrace.size, 1);
  const old = await read(first.runId);
  assert.deepEqual(old.stillRunning, []);
  assert.equal(old.results[0].status, paused.status);
  assert.equal(old.results[0].runId, first.runId);
  assert.deepEqual(old.results[0].supersededBy, { runId: second.runId, status: 'running', turn: 2 });
  await h.complete(await h.at(1));
  const third = await h.store.request('runs.start', { sessionId, prompt: 'more' });
  await h.complete(await h.at(2));
  const { results } = await read(first.runId, second.runId, third.runId);
  assert.equal(results.length, 3);
  for (const r of results.slice(0, 2)) {
    assert.deepEqual(r.supersededBy, { runId: third.runId, status: 'completed', turn: 3 });
  }
  assert.equal('supersededBy' in results[2], false);
});

for (const enabled of [true, false]) {
  test('UI quota resume after the pause already woke the parent honors wake toggle ' + enabled, async t => {
    const h = await fixture(t);
    const first = await h.start();
    h.wake.quotaGraceMs = 0;
    await h.arm(first);
    await h.complete(first, { status: 'failed', errorCode: 'quota-exceeded', errorMessage: 'Usage limit. Try again in 30 minutes.' });
    await until(() => h.pushes.length === 1);
    await h.store.loadStatus();
    await h.refresh(first.sessionId);
    const ui = workspace(h.store, first.sessionId, 'other');
    if (!enabled) ui.toggle().onClick();
    ui.find('quota-resume').onClick();
    const next = await h.at(1);
    assert.equal(next.sessionId, first.sessionId);
    const wait = await h.orch.wait({ runIds: [first.runId], waitMs: 0, noNativeWake: true });
    assert.deepEqual(wait.stillRunning, [next.runId]);
    assert.equal('supersededBy' in wait.results[0], false);
    await h.complete(next);
    if (enabled) await until(() => h.pushes.length === 2);
    assert.deepEqual(h.pushes.map(p => [p.owner, ...p.ready]),
      enabled ? [['parent', first.runId], ['parent', next.runId]] : [['parent', first.runId]]);
  });
}

test('普通重开在 SQLite 保留原对话并仅在开启通知时唤醒一次', async t => {
  const h = await fixture(t);
  const first = await h.start({ isolateMemory: true });
  await h.complete(first);
  for (const notifyOnComplete of [false, true]) {
    const next = await h.start({ sourceIntent: 'inherit', retryOfSessionId: first.sessionId, notifyOnComplete });
    assert.notEqual(next.sessionId, first.sessionId);
    const saved = await h.db.call('getSession', { sessionId: next.sessionId });
    assert.equal(saved.conversationId, 'parent');
    assert.equal(saved.startFingerprint.memoryIsolated, true);
    assert.deepEqual(h.links(), []);
    await h.complete(next);
    if (notifyOnComplete) await until(() => h.pushes.length);
    assert.deepEqual(h.pushes, notifyOnComplete ? [{ owner: 'parent', ids: [next.runId], ready: [next.runId] }] : []);
  }
});

test('同一个幂等键区分普通继承和旧重试协议', async t => {
  const h = await fixture(t);
  const source = await h.start();
  await h.complete(source);
  const request = {
    cwd: h.cwd, backend: 'codex', prompt: 'retry', permission: 'read-only',
    retryOfSessionId: source.sessionId, notifyOnComplete: false, idempotencyKey: 'fresh-same-key'
  };
  const fresh = { ...request, sourceIntent: 'inherit' };
  const accepted = await h.store.request('runs.start', fresh);
  await h.complete(await h.at(1));
  assert.equal((await h.store.request('runs.start', fresh)).runId, accepted.runId);
  await assert.rejects(h.store.request('runs.start', request), { code: 'idempotency-conflict' });
  assert.equal(h.runs.length, 2);
});

test('parallel quota retries inherit the coalesced wait in SQLite and dispatch only once', async t => {
  const h = await fixture(t);
  const first = await h.start();
  const second = await h.start();
  await h.arm(first);
  await h.arm(second);
  const { batchId } = await h.orch.wait({
    runIds: [first.runId, second.runId], waitMs: 0, mode: 'all',
    _verifiedOwner: { verified: true, conversationId: 'parent' }
  });
  const quota = { status: 'failed', errorCode: 'quota-exceeded', errorMessage: 'Usage limit. Try again in 30 minutes.' };
  await h.complete(first, quota);
  await h.complete(second, quota);
  await until(() => h.wake.isQuotaBuffered(second.runId));
  h.orch.quotaGuard.clear('codex');
  const start = source => h.store.request('runs.start', {
    sessionId: source.sessionId, retryOfRunId: source.runId, prompt: '继续', notifyOnComplete: true
  });
  const a = await start(first);
  const b = await start(second);
  assert.equal(a.batchId, batchId);
  assert.equal(b.batchId, batchId);
  const armed = await h.db.call('listWakeBatches', { states: ['armed'] });
  assert.deepEqual(armed.map(row => row.runIds), [[a.runId, b.runId]]);
  assert.equal(h.wake.quotaGrace.size, 0);
  await h.complete(await h.at(2));
  assert.equal(h.pushes.length, 0);
  await h.complete(await h.at(3));
  await until(() => h.pushes.length);
  assert.deepEqual(h.pushes, [{ owner: 'parent', ids: [a.runId, b.runId], ready: [a.runId, b.runId] }]);
});

test('plain quota resume recovers the original batch even when the SQLite commit reply is lost', async t => {
  const h = await fixture(t);
  const first = await h.start();
  const { batchId } = await h.arm(first);
  await h.complete(first, { status: 'failed', errorCode: 'quota-exceeded', errorMessage: 'Usage limit. Try again in 30 minutes.' });
  await until(() => h.wake.isQuotaBuffered(first.runId));
  h.orch.quotaGuard.clear('codex');
  const call = h.db.call.bind(h.db);
  let lost = false;
  t.mock.method(h.db, 'call', async (method, params) => {
    const result = await call(method, params);
    if (method === 'acceptRun' && !lost) {
      lost = true;
      throw Error('lost reply');
    }
    return result;
  });
  const next = await h.store.request('runs.start', { sessionId: first.sessionId, prompt: '继续', notifyOnComplete: true });
  assert.equal(lost, true);
  assert.equal(next.batchId, batchId);
  assert.equal(h.wake.quotaGrace.size, 0);
  assert.deepEqual(h.links(), []);
  await h.complete(await h.at(1));
  await until(() => h.pushes.length);
  assert.deepEqual(h.pushes, [{ owner: 'parent', ids: [next.runId], ready: [next.runId] }]);
});

for (const source of ['retryOfRunId', 'retryOfSessionId', 'quotaOriginRunId']) {
  test('fresh quota replacement takes over the native batch using only ' + source, async t => {
    const h = await fixture(t);
    const first = await h.start();
    const { batchId } = await h.arm(first);
    await h.complete(first, { status: 'failed', errorCode: 'quota-exceeded', errorMessage: 'Usage limit. Try again in 30 minutes.' });
    await until(() => h.wake.isQuotaBuffered(first.runId));
    h.orch.quotaGuard.clear('codex');
    const next = await h.orch.run({ backend: 'codex', cwd: h.cwd, prompt: first.prompt, permission: 'read-only',
      notifyOnComplete: true, trustedUiWake: true, [source]: source === 'retryOfSessionId' ? first.sessionId : first.runId });
    assert.notEqual(next.sessionId, first.sessionId);
    assert.equal(next.batchId, batchId);
    assert.equal(h.wake.quotaGrace.size, 0);
    await h.complete(await h.at(1));
    await until(() => h.pushes.length);
    assert.deepEqual(h.pushes, [{ owner: 'parent', ids: [next.runId], ready: [next.runId] }]);
  });
}
