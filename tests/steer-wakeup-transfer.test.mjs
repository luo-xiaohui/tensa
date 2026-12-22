import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { WakeupManager } from '../src/core/wakeup.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createMockHarness(t, { failSecondRun = false, unconfirmedAbort = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-steer-test-'));
  const cwd = join(dir, 'work');
  mkdirSync(cwd, { recursive: true });
  const paths = getDataPaths(join(dir, 'data'));
  const settingsStore = new SettingsStore(paths.settingsJson);
  settingsStore.update({ platforms: { codex: { experimentalAppServer: false } } }, settingsStore.get().version);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  const eventBus = new EventBus(db);

  const wakeDispatches = [];
  const wakeupManager = new WakeupManager({
    paths,
    env: { ANTIGRAVITY_AGENTAPI_EXE: '/bin/echo', ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999' },
    retryDelaysMs: []
  });
  let mockOwnerConvId = 'conv-parent-1';
  wakeupManager.resolveVerifiedOwner = () => (
    mockOwnerConvId ? { verified: true, conversationId: mockOwnerConvId, source: 'test' } : { verified: false, conversationId: '' }
  );
  wakeupManager.courier = {
    available: () => true,
    async dispatch(batch, ready, pendingCount) {
      wakeDispatches.push({
        batchId: batch.batchId,
        generation: batch.generation,
        runIds: [...batch.runIds],
        ready: ready.map(r => ({ ...r })),
        pendingCount
      });
    }
  };

  const runs = [];
  const backend = {
    name: 'codex',
    async probe() { return { available: true, version: 'mock' }; },
    async getModels() { return [{ id: 'gpt-6.3-astra', efforts: ['high'] }]; },
    async execute(ctx) {
      const gate = createDeferred();
      const record = {
        ctx,
        gate,
        started: createDeferred(),
        aborted: false,
        finish(finalText = `done:${ctx.prompt}`) {
          gate.resolve({ status: 'completed', finalText });
        }
      };
      runs.push(record);
      if (failSecondRun && runs.length === 2) {
        record.started.resolve();
        throw Object.assign(new Error('synthetic turn 2 crash'), { code: 'backend-error' });
      }
      ctx.registerAbortHandler?.(async () => {
        record.aborted = true;
        if (unconfirmedAbort) return { status: 'cancel_unconfirmed', error: 'still alive' };
        gate.resolve({ status: 'interrupted', finalText: '' });
        return { status: 'interrupted' };
      });
      if (!ctx.isResume && !ctx.prompt.includes('NO_BACKEND_ID')) {
        await ctx.onBackendSessionId?.('native-codex-thread-1', 'gpt-6.3-astra');
      }
      record.started.resolve();
      return gate.promise;
    }
  };

  const orchestrator = new Orchestrator({
    db,
    eventBus,
    settingsStore,
    wakeupManager,
    backends: { codex: backend },
    paths
  });

  t.after(async () => {
    await orchestrator.shutdown().catch(() => {});
    await db.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  return { dir, cwd, paths, db, eventBus, wakeupManager, orchestrator, runs, wakeDispatches, setOwner: id => { mockOwnerConvId = id; } };
}

async function waitFor(pred, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

test('steer interrupts active run WITHOUT waking parent early and rebinds wakeup batch to replacement run', async t => {
  const { cwd, db, wakeupManager, orchestrator, runs, wakeDispatches } = createMockHarness(t);
  await db.start();

  const first = await orchestrator.run({
    backend: 'codex',
    cwd,
    prompt: '初始任务',
    model: 'gpt-6.3-astra',
    permission: 'read-only',
    waitMs: 0,
    _verifiedOwner: { verified: true, conversationId: 'conv-parent-1', source: 'test' }
  });
  await waitFor(() => runs.length >= 1);
  await runs[0].started.promise;
  assert.equal(first.wakeArmed, true);
  assert.ok(first.batchId);

  // User steers mid-run
  const steered = await orchestrator.steer({ sessionId: first.sessionId, prompt: '停下，直接改做方案B' });
  assert.equal(steered.steered, true);
  assert.equal(steered.abortedRunId, first.runId);

  // Wait for turn 2 to launch
  await waitFor(() => runs.length === 2);
  await runs[1].started.promise;
  assert.equal(runs[1].ctx.prompt, '停下，直接改做方案B');

  // Critical guarantee: interrupting run 1 must NOT have woken the parent conversation!
  await new Promise(r => setTimeout(r, 80));
  assert.equal(wakeDispatches.length, 0, 'parent must NOT be woken when active run is interrupted by steer');

  // Wake batch should now be bound to run 2 (and persisted)
  const batch = wakeupManager.batches.get(first.batchId);
  assert.deepEqual(batch.runIds, [runs[1].ctx.runId]);

  // Complete steered run 2 -> parent wakes ONCE with run 2
  runs[1].finish('方案B已完成');
  await waitFor(() => wakeDispatches.length === 1);
  assert.equal(wakeDispatches.length, 1);
  assert.deepEqual(wakeDispatches[0].runIds, [runs[1].ctx.runId]);
  assert.equal(wakeDispatches[0].ready[0].runId, runs[1].ctx.runId);
  assert.equal(wakeDispatches[0].ready[0].status, 'completed');
});

test('queued follow-up also defers parent wakeup until queued turn settles, and promote-to-steer works cleanly', async t => {
  const { cwd, db, orchestrator, runs, wakeDispatches } = createMockHarness(t);
  await db.start();

  const first = await orchestrator.run({
    backend: 'codex',
    cwd,
    prompt: '第一轮',
    model: 'gpt-6.3-astra',
    permission: 'read-only',
    waitMs: 0,
    _verifiedOwner: { verified: true, conversationId: 'conv-parent-2', source: 'test' }
  });
  await waitFor(() => runs.length >= 1);
  await runs[0].started.promise;

  // Enqueue a follow-up while run 1 is running
  const enq = await orchestrator.enqueue({ sessionId: first.sessionId, prompt: '顺便补充文档' });
  assert.ok(enq.queued?.revision);

  // Let run 1 finish naturally -> parent must NOT wake yet because queued follow-up is about to run!
  runs[0].finish('第一轮完成');
  await waitFor(() => runs.length === 2);
  await runs[1].started.promise;
  await new Promise(r => setTimeout(r, 80));
  assert.equal(wakeDispatches.length, 0, 'queued follow-up holds parent wakeup until turn 2 completes');

  // Now enqueue again on turn 2 and promote it to immediate steer!
  const enq2 = await orchestrator.enqueue({ sessionId: first.sessionId, prompt: '别写文档了，直接跑测试' });
  const promoted = await orchestrator.steer({ sessionId: first.sessionId, expectedRevision: enq2.queued.revision });
  assert.equal(promoted.steered, true);
  await waitFor(() => runs.length === 3);
  await runs[2].started.promise;
  assert.equal(runs[2].ctx.prompt, '别写文档了，直接跑测试');
  assert.equal(wakeDispatches.length, 0, 'promoted steer still holds parent wakeup');

  runs[2].finish('测试全绿');
  await waitFor(() => wakeDispatches.length === 1);
  assert.equal(wakeDispatches[0].ready[0].runId, runs[2].ctx.runId);
});

test('blocking subagent_wait seamlessly follows steer and returns steered turn output', async t => {
  const { cwd, db, orchestrator, runs } = createMockHarness(t);
  await db.start();

  const first = await orchestrator.run({
    backend: 'codex',
    cwd,
    prompt: '原始方向',
    model: 'gpt-6.3-astra',
    permission: 'read-only',
    waitMs: 0
  });
  await waitFor(() => runs.length >= 1);
  await runs[0].started.promise;

  const waitPromise = orchestrator.wait({ runIds: [first.runId], waitMs: 5000 });
  await new Promise(r => setTimeout(r, 30));

  await orchestrator.steer({ sessionId: first.sessionId, prompt: '转向新方向' });
  await waitFor(() => runs.length === 2);
  await runs[1].started.promise;
  runs[1].finish('新方向最终答案');

  const waitRes = await waitPromise;
  assert.equal(waitRes.reason, 'settled');
  assert.equal(waitRes.results.length, 1);
  assert.equal(waitRes.results[0].runId, runs[1].ctx.runId);
  assert.equal(waitRes.results[0].status, 'completed');
  assert.equal(waitRes.results[0].output, '新方向最终答案');
});

test('steer guards uninitialized Turn 1 (steer-not-ready), blocks host-native via ui-router, and releases wakeup on unconfirmed cancel', async t => {
  const { cwd, db, orchestrator, runs, wakeDispatches, setOwner } = createMockHarness(t, { unconfirmedAbort: true });
  await db.start();
  setOwner('');

  // 1) Uninitialized turn 1 (no backendSessionId yet) refuses steer without aborting
  const early = await orchestrator.run({
    backend: 'codex',
    cwd,
    prompt: 'NO_BACKEND_ID',
    model: 'gpt-6.3-astra',
    permission: 'read-only',
    waitMs: 0
  });
  await waitFor(() => runs.length >= 1);
  await runs[0].started.promise;
  await assert.rejects(
    () => orchestrator.steer({ sessionId: early.sessionId, prompt: '太早插话' }),
    { code: 'steer-not-ready' }
  );
  assert.equal(runs[0].aborted, false, 'uninitialized run must not be aborted when steer is not ready');
  runs[0].finish('done');
  await orchestrator.runPromises.get(early.runId);

  // 2) Unconfirmed abort releases deferred wakeup so parent is never stranded
  setOwner('conv-parent-3');
  const stuck = await orchestrator.run({
    backend: 'codex',
    cwd,
    prompt: '正常初始化',
    model: 'gpt-6.3-astra',
    permission: 'read-only',
    waitMs: 0,
    _verifiedOwner: { verified: true, conversationId: 'conv-parent-3', source: 'test' }
  });
  await waitFor(() => runs.length >= 2);
  await runs[1].started.promise;
  const res = await orchestrator.steer({ sessionId: stuck.sessionId, prompt: '尝试插话' });
  assert.equal(res.status, 'cancel_unconfirmed');
  assert.equal(res.steered, false);
  runs[1].gate.resolve({ status: 'cancel_unconfirmed', errorCode: 'cancel-unconfirmed', errorMessage: 'still alive' });
  await waitFor(() => wakeDispatches.length === 1);
  assert.equal(wakeDispatches[0].ready[0].status, 'cancel_unconfirmed');

  // 3) ui-router rejects runs.steer on host-native sessions
  const router = new UiRpcRouter({
    orchestrator,
    settingsStore: { get: () => ({ global: { showHostNativeSubagents: true } }) }
  });
  const nativeReply = await router.invoke({ method: 'runs.steer', params: { sessionId: 'native:antigravity:abc', prompt: 'hi' } });
  assert.ok(nativeReply.error);
  assert.equal(nativeReply.code, 'host-native-read-only');
});

test('Workspace UI renders steer button, Cmd+Enter shortcut, and queued-banner promote-to-steer button', async () => {
  const states = [];
  const refs = [];
  let si = 0;
  let ri = 0;
  const R = {
    Fragment: Symbol.for('react.fragment'),
    memo: fn => fn,
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false);
      return { type, props: { ...(props || {}), children: flat.length <= 1 ? flat[0] : flat } };
    },
    cloneElement(el, props) { return { ...el, props: { ...(el?.props || {}), ...(props || {}) } }; },
    useState(init) {
      const idx = si++;
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
      return [states[idx], v => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
    },
    useRef(init) {
      const idx = ri++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useMemo(fn) { return fn(); },
    useCallback(fn) { return fn; },
    useEffect() {},
    useLayoutEffect() {},
    useSyncExternalStore: (_sub, getSnap) => getSnap()
  };
  const render = (fn, props = {}) => { si = 0; ri = 0; return fn(props); };
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { for (const x of node) findAll(x, pred, out); return out; }
    if (pred(node)) out.push(node);
    if (node.props && 'children' in node.props) findAll(node.props.children, pred, out);
    return out;
  };

  const UI = createUiKit({ React: R });
  const Widgets = createSharedWidgets(UI);
  const steerCalls = [];
  const session = {
    sessionId: 'codex_live_1',
    conversationId: 'conv-ui',
    backend: 'codex',
    backendSessionId: 'thread-ready-1',
    title: 'Running Codex',
    status: 'running',
    latestRunId: 'run_live_1',
    latestRunStatus: 'running',
    permission: 'workspace-exec',
    updatedAt: 5000
  };
  const detail = {
    session,
    runs: [{ runId: 'run_live_1', turn: 1, status: 'running', permission: 'workspace-exec', promptSummary: 'doing work' }],
    queuedFollowUp: { revision: 'rev-1', text: '先排队的追问', error: null }
  };
  const store = {
    state: {
      sessions: [session],
      details: new Map([[session.sessionId, detail]]),
      runEvents: new Map([['run_live_1', []]]),
      queuedBySession: new Map(),
      settings: { global: { permissionCeiling: 'full-access' }, platforms: {} }
    },
    subscribe: () => () => {},
    getRevision: () => 0,
    emit() {},
    canEnqueueFollowUp: () => true,
    enqueueFollowUp: async () => ({ queued: { revision: 'rev-2' } }),
    steerFollowUp: async params => { steerCalls.push(params); return { steered: true }; },
    cancelQueuedFollowUp: async () => ({ cancelled: true }),
    request: async () => ({ ok: true }),
    refreshSessions: async () => ({}),
    loadSessionDetail: async () => detail,
    loadRunEvents: async () => []
  };
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter: { currentConversationId: () => 'conv-ui' } });
  let ws = render(SubagentWorkspaceView, { mode: 'docked', initialSessionId: session.sessionId, sessionId: session.sessionId });

  // 1) Queued banner shows 立即切入 promote button and bottom bar stays clean ■ + ↑ (no bulky 插话 pill)
  const promoteBtn = findAll(ws, n => n.props?.['data-testid'] === 'agysub-queue-steer')[0];
  assert.ok(promoteBtn, 'queued follow-up banner exposes 立即切入 button while running');
  assert.equal(findAll(ws, n => n.props?.['data-testid'] === 'agysub-composer-steer').length, 0, 'bottom composer omits bulky 插话 pill');
  await promoteBtn.props.onClick();
  assert.deepEqual(steerCalls[0], { sessionId: 'codex_live_1', expectedRevision: 'rev-1' });

  // 2) Cmd+Enter shortcut triggers steerFollowUp while running without needing a separate pill button
  ws = render(SubagentWorkspaceView, { mode: 'docked', initialSessionId: session.sessionId, sessionId: session.sessionId });
  findAll(ws, n => n.type === 'textarea')[0].props.onChange({ target: { value: '快捷键切入', style: {} } });
  ws = render(SubagentWorkspaceView, { mode: 'docked', initialSessionId: session.sessionId, sessionId: session.sessionId });
  await findAll(ws, n => n.type === 'textarea')[0].props.onKeyDown({
    key: 'Enter', metaKey: true, shiftKey: false, isComposing: false, preventDefault() {}
  });
  assert.deepEqual(steerCalls[1], { sessionId: 'codex_live_1', prompt: '快捷键切入' });
});
