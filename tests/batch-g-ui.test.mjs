import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createHostAdapter } from '../src/ui/native/host-adapter.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import {
  PERMISSION_ORDER,
  checkResumePermissionTransition,
  computeCacheDiagnostics,
  computeRunCacheHitRate,
  createSharedWidgets,
  evaluateTurnPermissionOption,
  formatWindowSourceLabel,
  isWaitingApproval
} from '../src/ui/native/shared.mjs';
import { NATIVE_STYLES, STYLE_ID } from '../src/ui/native/styles.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { clampIntDraft, createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import {
  createSessionDraftStore,
  createWorkspaceView,
  sameTurnProps,
  splitStreamingMarkdown
} from '../src/ui/native/components/workspace.mjs';
import {
  createWorktreeInspector,
  diffHeaderPath,
  parseUnifiedDiff
} from '../src/ui/native/components/worktree-inspector.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function createMiniReact() {
  const instances = new Map();
  let currentId = null;
  let hookIdx = 0;

  function ensureInstance(id) {
    let inst = instances.get(id);
    if (!inst) {
      inst = { states: [], refs: [], memos: [], effects: [] };
      instances.set(id, inst);
    }
    return inst;
  }

  const R = {
    Fragment: Symbol.for('mini.fragment'),
    createElement(type, props, ...children) {
      return {
        type,
        props: props || {},
        children: children.flat(Infinity).filter(c => c != null && c !== false && c !== true)
      };
    },
    cloneElement(el, props, ...children) {
      if (!el || typeof el !== 'object') return el;
      return {
        ...el,
        props: { ...(el.props || {}), ...(props || {}) },
        children: children.length
          ? children.flat(Infinity).filter(c => c != null && c !== false && c !== true)
          : el.children
      };
    },
    useState(init) {
      const inst = ensureInstance(currentId);
      const i = hookIdx++;
      if (!(i in inst.states)) inst.states[i] = typeof init === 'function' ? init() : init;
      return [
        inst.states[i],
        next => {
          inst.states[i] = typeof next === 'function' ? next(inst.states[i]) : next;
        }
      ];
    },
    useRef(init) {
      const inst = ensureInstance(currentId);
      const i = hookIdx++;
      if (!(i in inst.refs)) inst.refs[i] = { current: init };
      return inst.refs[i];
    },
    useMemo(fn, deps) {
      const inst = ensureInstance(currentId);
      const i = hookIdx++;
      const prev = inst.memos[i];
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        inst.memos[i] = { value: fn(), deps };
      }
      return inst.memos[i].value;
    },
    useCallback(fn) {
      return fn;
    },
    useEffect(fn, deps) {
      const inst = ensureInstance(currentId);
      const i = hookIdx++;
      const prev = inst.effects[i];
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        inst.effects[i] = { fn, deps, pending: true, cleanup: prev?.cleanup };
      }
    },
    useLayoutEffect(fn, deps) {
      return R.useEffect(fn, deps);
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot();
    },
    memo(comp) {
      return comp;
    }
  };

  function expand(node, path = 'root') {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((c, idx) => expand(c, `${path}[${idx}]`));
    if (node.type === R.Fragment) {
      return { type: 'fragment', props: {}, children: (node.children || []).map((c, idx) => expand(c, `${path}.f${idx}`)) };
    }
    if (typeof node.type === 'function') {
      const key = node.props?.key != null ? `k:${node.props.key}` : node.type.name || 'fn';
      const id = `${path}/${key}`;
      const prevId = currentId;
      const prevIdx = hookIdx;
      currentId = id;
      hookIdx = 0;
      const out = node.type({ ...(node.props || {}), children: node.children });
      currentId = prevId;
      hookIdx = prevIdx;
      return expand(out, id);
    }
    return {
      type: node.type,
      props: node.props || {},
      children: (node.children || []).map((c, idx) => expand(c, `${path}.${idx}`))
    };
  }

  function flushEffects() {
    for (const inst of instances.values()) {
      for (const eff of inst.effects) {
        if (eff && eff.pending) {
          eff.pending = false;
          if (typeof eff.cleanup === 'function') eff.cleanup();
          eff.cleanup = eff.fn() || null;
        }
      }
    }
  }

  function unmountAll() {
    for (const inst of instances.values()) {
      for (const eff of inst.effects) {
        if (eff && typeof eff.cleanup === 'function') {
          eff.cleanup();
          eff.cleanup = null;
        }
      }
    }
    instances.clear();
  }

  return { R, expand, flushEffects, unmountAll };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const n of node) findAll(n, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  for (const c of node.children || []) findAll(c, pred, out);
  return out;
}

function findByTestId(node, id) {
  return findAll(node, n => n?.props?.['data-testid'] === id)[0] || null;
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return (node.children || []).map(textOf).join('');
}

function toMap(val) {
  if (val instanceof Map) return val;
  if (val && typeof val === 'object') return new Map(Object.entries(val));
  return new Map();
}

function createFakeStore(overrides = {}) {
  const rawState = overrides.state || {};
  const state = {
    sessions: [],
    settings: null,
    probes: null,
    status: null,
    error: null,
    connected: true,
    ui: { fullPageTab: 'workspace' },
    ...rawState,
    details: toMap(rawState.details),
    runEvents: toMap(rawState.runEvents),
    runPrompts: toMap(rawState.runPrompts || rawState.prompts),
    prompts: toMap(rawState.prompts),
    queuedBySession: toMap(rawState.queuedBySession)
  };
  const calls = [];
  const store = {
    state,
    calls,
    emit() {},
    subscribe() { return () => {}; },
    subscribeSlice(_k, _fn) { return () => {}; },
    subscribeSlices(_ks, _fn) { return () => {}; },
    getSliceVersion() { return 1; },
    getSliceRevision() { return '0'; },
    getRevision() { return 1; },
    getSnapshot() { return state; },
    canEnqueueFollowUp: () => true,
    request: async (method, params) => {
      calls.push(['request', method, params]);
      if (method === 'worktree.inspect') return overrides.worktreeInspectResult || null;
      if (method === 'runs.start') return { runId: 'run_new', sessionId: params?.sessionId };
      if (method === 'runs.fork') return { sessionId: 'sess_forked', runId: 'run_forked' };
      return { ok: true };
    },
    refreshSessions: async () => [],
    loadSessions: async () => [],
    loadSessionDetail: async () => null,
    loadDetail: async () => null,
    loadRunEvents: async () => [],
    loadRunPrompt: async () => null,
    loadSettings: async () => state.settings,
    loadProbes: async () => state.probes,
    loadStatus: async () => { calls.push(['loadStatus']); return state.status; },
    saveSettings: async patch => { calls.push(['saveSettings', patch]); return { ok: true }; },
    startRun: async params => { calls.push(['startRun', params]); return { runId: 'run_new', sessionId: params.sessionId }; },
    abortRun: async params => { calls.push(['abortRun', params]); return { ok: true }; },
    archiveSession: async params => { calls.push(['archiveSession', params]); return { ok: true }; },
    forkSession: async params => { calls.push(['forkSession', params]); return { session: { id: 'sess_forked', title: 'Forked' } }; },
    enqueueFollowUp: async params => { calls.push(['enqueueFollowUp', params]); return { ok: true, queued: { revision: 1 } }; },
    retryQueuedFollowUp: async params => { calls.push(['retryQueuedFollowUp', params]); return { ok: true }; },
    cancelQueuedFollowUp: async params => { calls.push(['cancelQueuedFollowUp', params]); return { ok: true, cancelled: true }; },
    queueFollowUp: async params => { calls.push(['queueFollowUp', params]); return { ok: true }; },
    worktreeInspect: async params => { calls.push(['worktreeInspect', params]); return overrides.worktreeInspectResult || null; },
    worktreeMerge: async params => { calls.push(['worktreeMerge', params]); return { ok: true }; },
    worktreeDiscard: async params => { calls.push(['worktreeDiscard', params]); return { ok: true }; },
    setActiveSession: id => { calls.push(['setActiveSession', id]); },
    setRunPrompt: () => {},
    ...(overrides.methods || {})
  };
  return store;
}

function makeFakeUI(R) {
  const UI = createUiKit({ React: R });
  return UI;
}

function ensureDomStubs() {
  const docListeners = new Map();
  const winListeners = new Map();
  const makeBus = map => ({
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn);
    },
    dispatch(type, ev) {
      for (const fn of [...(map.get(type) || [])]) fn(ev);
    }
  });
  const docBus = makeBus(docListeners);
  const winBus = makeBus(winListeners);
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {
    addEventListener: docBus.addEventListener,
    removeEventListener: docBus.removeEventListener,
    activeElement: null,
    getSelection: () => null
  };
  globalThis.window = {
    addEventListener: winBus.addEventListener,
    removeEventListener: winBus.removeEventListener,
    innerWidth: 1440,
    innerHeight: 900
  };
  return {
    docBus,
    winBus,
    restore() {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  };
}

// ============================================================================
// G-U1: Resume Permission Transition Matrix & Interactive Switcher
// ============================================================================
test('G-U1: checkResumePermissionTransition & evaluateTurnPermissionOption match backend rules', () => {
  assert.deepEqual(PERMISSION_ORDER, ['read-only', 'workspace-write', 'workspace-exec', 'full-access']);

  // Codex: workspace-write disallowed; resume supports switching between read-only/workspace-exec/full-access with cache hint
  assert.equal(checkResumePermissionTransition('codex', '', 'workspace-write').allowed, false);
  assert.equal(checkResumePermissionTransition('codex', 'workspace-exec', 'workspace-exec').allowed, true);
  const codexChange = checkResumePermissionTransition('codex', 'workspace-exec', 'read-only');
  assert.equal(codexChange.allowed, true);
  assert.match(codexChange.hint, /缓存/);

  // Claude: all valid permission transitions allowed on resume; crossing restricted shows cache hint
  assert.equal(checkResumePermissionTransition('claude', 'workspace-exec', 'full-access').allowed, true);
  assert.equal(checkResumePermissionTransition('claude', 'workspace-exec', 'full-access').hint, undefined);
  assert.equal(checkResumePermissionTransition('claude', 'full-access', 'workspace-exec').allowed, true);
  assert.equal(checkResumePermissionTransition('claude', 'workspace-exec', 'read-only').allowed, true);
  assert.match(checkResumePermissionTransition('claude', 'workspace-exec', 'read-only').hint, /缓存/);
  assert.equal(checkResumePermissionTransition('claude', 'read-only', 'workspace-exec').allowed, true);
  assert.match(checkResumePermissionTransition('claude', 'read-only', 'workspace-exec').hint, /缓存/);

  // Gemini Desktop: allows switching between valid permissions, respects ceiling
  assert.equal(checkResumePermissionTransition('gemini-desktop', 'read-only', 'workspace-exec').allowed, true);
  assert.equal(
    evaluateTurnPermissionOption({
      backend: 'gemini-desktop',
      savedPermission: 'read-only',
      nextPermission: 'full-access',
      ceiling: 'workspace-exec'
    }).allowed,
    false
  );
  assert.equal(
    evaluateTurnPermissionOption({
      backend: 'gemini-desktop',
      savedPermission: 'read-only',
      nextPermission: 'workspace-exec',
      ceiling: 'workspace-exec'
    }).allowed,
    true
  );
});

test('G-U1: Workspace permission popover renders interactive buttons & passes permission only on change', async () => {
  const dom = ensureDomStubs();
  const harness = createMiniReact();
  try {
    const UI = makeFakeUI(harness.R);
    const Widgets = createSharedWidgets(UI);
    const adapter = createHostAdapter({ React: harness.R });
    const session = {
      sessionId: 'sess_claude_1', backendSessionId: 'native',
      title: 'Claude Task',
      backend: 'claude',
      status: 'completed',
      permission: 'workspace-exec',
      cwd: '/tmp/repo'
    };
    const store = createFakeStore({
      state: {
        sessions: [session],
        details: {
          [session.sessionId]: { session, runs: [] }
        },
        settings: {
          platforms: { claude: { permission: 'full-access' } }
        }
      }
    });

    const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter });
    let tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, {
      initialSessionId: session.sessionId,
      mode: 'docked'
    }));
    harness.flushEffects();

    // Open permission popover
    const trigger = findByTestId(tree, 'agysub-perm-trigger');
    assert.ok(trigger, 'permission trigger pill should exist');
    trigger.props.onClick({ stopPropagation() {} });
    tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, {
      initialSessionId: session.sessionId,
      mode: 'docked'
    }));

    const optReadOnly = findByTestId(tree, 'agysub-perm-opt-read-only');
    const optFull = findByTestId(tree, 'agysub-perm-opt-full-access');
    assert.ok(optReadOnly && optReadOnly.type === 'button');
    assert.equal(optReadOnly.props.disabled, false, 'Claude resume should allow switching to read-only within ceiling');
    assert.ok(optFull && optFull.type === 'button');
    assert.equal(optFull.props.disabled, false, 'Claude resume should allow workspace-exec -> full-access');

    // Select full-access
    optFull.props.onClick();
    tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, {
      initialSessionId: session.sessionId,
      mode: 'docked'
    }));
    const updatedTrigger = findByTestId(tree, 'agysub-perm-trigger');
    assert.equal(updatedTrigger.props['data-overridden'], 'true');

    // Type prompt and send -> runs.start should receive permission: 'full-access'
    const textarea = findAll(tree, n => n.type === 'textarea')[0];
    textarea.props.onChange({ target: { value: 'hello next turn', style: {}, scrollHeight: 40 } });
    tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, {
      initialSessionId: session.sessionId,
      mode: 'docked'
    }));
    const sendBtn = findByTestId(tree, 'agysub-composer-send');
    assert.ok(sendBtn, 'send button should render');
    await sendBtn.props.onClick();

    const startCall = store.calls.find(c => c[0] === 'request' && c[1] === 'runs.start');
    assert.ok(startCall, 'runs.start should be called');
    assert.equal(startCall[2].permission, 'full-access');
  } finally {
    harness.unmountAll();
    dom.restore();
  }
});

// ============================================================================
// G-U2: Queue Retry & Withdraw-to-Draft
// ============================================================================
test('G-U2: rpc-store exposes retryQueuedFollowUp calling runs.queue.retry', async () => {
  const prevHost = globalThis.__agysubNativeHost;
  const rpcCalls = [];
  let storeRef = null;
  globalThis.__agysubNativeHost = raw => {
    const req = JSON.parse(raw);
    rpcCalls.push([req.method, req.params]);
    queueMicrotask(() => {
      storeRef.receive(req.id, {
        session: { id: req.params.sessionId, queuedFollowUp: { text: 'retry me', status: 'queued', revision: 4 } },
        runs: []
      });
    });
  };
  try {
    const store = createRpcStore({ actionNonce: 'test-nonce' });
    storeRef = store;
    assert.equal(typeof store.retryQueuedFollowUp, 'function');
    await store.retryQueuedFollowUp({ sessionId: 's_q1', expectedRevision: 3 });
    assert.deepEqual(rpcCalls[0], ['runs.queue.retry', { sessionId: 's_q1', expectedRevision: 3 }]);
  } finally {
    globalThis.__agysubNativeHost = prevHost;
  }
});

test('G-U2: Queue bar renders Retry and Withdraw-to-Draft and restores draft into empty or existing text', async () => {
  const dom = ensureDomStubs();
  const harness = createMiniReact();
  try {
    const UI = makeFakeUI(harness.R);
    const Widgets = createSharedWidgets(UI);
    const adapter = createHostAdapter({ React: harness.R });
    const queuedFollowUp = {
      text: 'follow up task',
      status: 'failed',
      revision: 7,
      lastError: 'daemon busy'
    };
    const session = {
      sessionId: 'sess_q',
      title: 'Queued Session',
      backend: 'codex',
      status: 'running',
      permission: 'workspace-exec',
      cwd: '/tmp/repo'
    };
    const store = createFakeStore({
      state: {
        sessions: [session],
        details: { [session.sessionId]: { session, runs: [], queuedFollowUp } }
      }
    });
    const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter });
    let tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, {
      initialSessionId: session.sessionId,
      mode: 'docked'
    }));
    harness.flushEffects();

    // Pre-fill unsent draft text before withdrawing queued follow-up
    const taBefore = findAll(tree, n => n.type === 'textarea')[0];
    assert.ok(taBefore, 'composer textarea should render');
    taBefore.props.onChange({ target: { value: 'already typed', style: {}, scrollHeight: 40 } });
    tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, {
      initialSessionId: session.sessionId,
      mode: 'docked'
    }));

    const retryBtn = findByTestId(tree, 'agysub-queue-retry');
    const withdrawBtn = findByTestId(tree, 'agysub-queue-withdraw');
    assert.ok(retryBtn, 'retry button should render');
    assert.ok(withdrawBtn, 'withdraw button should render');

    await retryBtn.props.onClick();
    assert.deepEqual(
      store.calls.find(c => c[0] === 'retryQueuedFollowUp'),
      ['retryQueuedFollowUp', { sessionId: 'sess_q', expectedRevision: 7 }]
    );

    await withdrawBtn.props.onClick();
    assert.deepEqual(
      store.calls.find(c => c[0] === 'cancelQueuedFollowUp'),
      ['cancelQueuedFollowUp', { sessionId: 'sess_q', revision: 7, expectedRevision: 7 }]
    );
    tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, {
      initialSessionId: session.sessionId,
      mode: 'docked'
    }));
    const taAfter = findAll(tree, n => n.type === 'textarea')[0];
    assert.equal(taAfter.props.value, 'already typed\n\nfollow up task');
  } finally {
    harness.unmountAll();
    dom.restore();
  }
});

// ============================================================================
// G-U3: Collapsible Details Latch & Gemini AX Process Steps
// ============================================================================
test('G-U3: Thinking block lazy-mounts before first open, stays mounted on close, and Gemini 过程 highlights active step & scrolls >16 steps', () => {
  const dom = ensureDomStubs();
  const harness = createMiniReact();
  try {
    const UI = makeFakeUI(harness.R);
    const Widgets = createSharedWidgets(UI);
    const adapter = createHostAdapter({ React: harness.R });
    const session = {
      sessionId: 'sess_gem_1',
      title: 'Gemini Run',
      backend: 'gemini-desktop',
      status: 'running',
      permission: 'workspace-exec',
      cwd: '/tmp/repo'
    };
    const steps = Array.from({ length: 18 }, (_, i) => `步骤 ${i + 1}: 执行分析`).join('\n');
    const run = {
      runId: 'run_gem_1',
      sessionId: session.sessionId,
      status: 'running',
      startedAt: Date.now() - 2000
    };
    const events = [
      { itemId: 'e1', runId: run.runId, seq: 1, type: 'thinking_done', status: 'done', payload: { text: 'Planning\nDetailed internal reasoning body', source: 'gemini-desktop-ax-thought' } },
      { itemId: 'e2', runId: run.runId, seq: 2, type: 'thinking_delta', status: 'running', payload: { text: steps, source: 'gemini-desktop-ax' } }
    ];
    const store = createFakeStore({
      state: {
        sessions: [session],
        details: { [session.sessionId]: { session, runs: [run] } },
        runEvents: { [run.runId]: events }
      }
    });

    const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter });
    let tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, {
      initialSessionId: session.sessionId,
      mode: 'docked'
    }));
    harness.flushEffects();

    const traceNodes = findAll(tree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'));
    assert.equal(traceNodes.length, 1, 'unified activity_trace merges thought + AX steps');
    const trace = traceNodes[0];
    assert.equal(Boolean(trace.props.open), true, 'running trace defaults to open');

    // Thinking entry renders full body without truncation inside .asub-trace-thinking
    const thinkBlocks = findAll(trace, n => n.props?.className === 'asub-trace-thinking');
    assert.equal(thinkBlocks.length, 1);
    assert.match(textOf(thinkBlocks[0]), /Detailed internal reasoning body/);

    // AX process steps render inside scrollable running .asub-trace-body with active final note
    const traceBody = findAll(trace, n => n.props?.className === 'asub-trace-body')[0];
    assert.ok(traceBody, 'trace body container should render');
    assert.equal(traceBody.props['data-running'], 'true');
    const noteLines = findAll(traceBody, n => n.props?.className === 'asub-trace-note');
    assert.equal(noteLines.length, 1);
    assert.equal(noteLines[0].props['data-active'], 'true');
    assert.match(textOf(noteLines[0]), /步骤 18: 执行分析/);

    // Manual toggle collapses the running trace and remembers state
    const traceSummary = findAll(trace, n => n.type === 'summary')[0];
    traceSummary.props.onClick({ preventDefault() {} });
    tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, {
      initialSessionId: session.sessionId,
      mode: 'docked'
    }));
    const closedTrace = findAll(tree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'))[0];
    assert.equal(Boolean(closedTrace.props.open), false);
  } finally {
    harness.unmountAll();
    dom.restore();
  }
});

// ============================================================================
// G-U4: Context Popover Cache Hit Rate & TTL Diagnostics
// ============================================================================
test('G-U4: computeCacheDiagnostics computes hit rates, drop hint, TTL, and window source labels without NaN', () => {
  assert.equal(formatWindowSourceLabel('observed'), '实测上报');
  assert.equal(formatWindowSourceLabel('persisted'), '历史记录');
  assert.equal(formatWindowSourceLabel('family-table'), '模型规格表');
  assert.equal(formatWindowSourceLabel('fallback'), '默认估算');
  assert.equal(formatWindowSourceLabel(''), '未上报');

  // Missing usage -> no NaN
  const empty = computeCacheDiagnostics([]);
  assert.equal(empty.latestPct, null);
  assert.equal(empty.cumulativePct, null);
  assert.equal(empty.dropHint, '');
  assert.equal(empty.ttlLabel, '');

  // Single run hit rate calculation
  assert.equal(
    Math.round(computeRunCacheHitRate({ inputTokens: 1000, cacheReadTokens: 8000, cacheCreateTokens: 1000 }).pct),
    80
  );

  // >50pp drop triggers dropHint when prior denom >= 1000
  const now = 1_700_000_000_000;
  const diag = computeCacheDiagnostics(
    [
      {
        status: 'completed',
        endedAt: now - 120_000,
        usage: { inputTokens: 500, cacheReadTokens: 9000, cacheCreateTokens: 500, cacheTtl: '5m' }
      },
      {
        status: 'completed',
        endedAt: now - 60_000,
        usage: { inputTokens: 8000, cacheReadTokens: 1000, cacheCreateTokens: 1000, cacheTtl: '5m' }
      }
    ],
    { now, isRunning: false, windowSource: 'observed' }
  );
  assert.equal(Math.round(diag.latestPct), 10);
  assert.equal(Math.round(diag.dropPctPoints), 80);
  assert.ok(diag.dropHint.length > 0, 'should warn on >50pp cache drop');
  assert.equal(diag.ttlStatus, 'warm');
  assert.match(diag.ttlLabel, /约剩/);
  assert.equal(diag.windowSourceLabel, '实测上报');

  // Expired TTL (> 5m)
  const expired = computeCacheDiagnostics(
    [
      {
        status: 'completed',
        endedAt: now - 400_000,
        usage: { inputTokens: 100, cacheReadTokens: 100, cacheCreateTokens: 0, cacheTtl: '5m' }
      }
    ],
    { now, isRunning: false }
  );
  assert.equal(expired.ttlStatus, 'expired');
  assert.match(expired.ttlLabel, /已过期/);

  // 1h / native-1h TTL still warm at 20m
  const oneHour = computeCacheDiagnostics(
    [
      {
        status: 'completed',
        endedAt: now - 1_200_000,
        usage: { inputTokens: 100, cacheReadTokens: 900, cacheCreateTokens: 0, cacheTtl: 'native-1h' }
      }
    ],
    { now, isRunning: false }
  );
  assert.equal(oneHour.ttlStatus, 'warm');
  assert.match(oneHour.ttlLabel, /约剩 40m/);
});

// ============================================================================
// G-U5: LiveElapsed Isolated Ticker
// ============================================================================
test('G-U5: LiveElapsed creates interval only while running and cleans up on stop/unmount', () => {
  const dom = ensureDomStubs();
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const activeTimers = new Map();
  let nextTimerId = 1;
  globalThis.setInterval = (fn, ms) => {
    const id = nextTimerId++;
    activeTimers.set(id, { fn, ms });
    return id;
  };
  globalThis.clearInterval = id => {
    activeTimers.delete(id);
  };
  try {
    const harness = createMiniReact();
    const UI = makeFakeUI(harness.R);
    const Widgets = createSharedWidgets(UI);
    const adapter = createHostAdapter({ React: harness.R });
    const store = createFakeStore();
    const { LiveElapsed } = createWorkspaceView({ UI, Widgets, store, adapter });

    // Not running -> no timer
    harness.expand(harness.R.createElement(LiveElapsed, { startedAt: 0, baseMs: 12000, running: false }));
    harness.flushEffects();
    assert.equal(activeTimers.size, 0, 'idle LiveElapsed must not register an interval');

    // Running -> 1 timer at 1000ms
    harness.expand(harness.R.createElement(LiveElapsed, { startedAt: Date.now() - 5000, baseMs: 10000, running: true }));
    harness.flushEffects();
    assert.equal(activeTimers.size, 1);
    assert.equal([...activeTimers.values()][0].ms, 1000);

    // Stop running -> cleans up interval
    harness.expand(harness.R.createElement(LiveElapsed, { startedAt: 0, baseMs: 15000, running: false }));
    harness.flushEffects();
    assert.equal(activeTimers.size, 0, 'stopping LiveElapsed must clear its interval');

    harness.unmountAll();
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    dom.restore();
  }
});

// ============================================================================
// G-U6: Docked Header Overflow Menu (⋯) & No Expand-Fullscreen
// ============================================================================
test('G-U6: Docked header renders ⋯ menu with Fork / two-step armed Archive / Switch Session, closes on Escape, no 展开全屏', async () => {
  const dom = ensureDomStubs();
  const harness = createMiniReact();
  try {
    const UI = makeFakeUI(harness.R);
    const Widgets = createSharedWidgets(UI);
    const adapter = createHostAdapter({ React: harness.R });
    const s1 = { sessionId: 's1', conversationId: 'conv_1', title: 'Alpha', backend: 'codex', status: 'completed', permission: 'workspace-exec', cwd: '/tmp' };
    const s2 = { sessionId: 's2', conversationId: 'conv_1', title: 'Beta', backend: 'claude', status: 'completed', permission: 'workspace-exec', cwd: '/tmp' };
    const store = createFakeStore({
      state: {
        sessions: [s1, s2],
        details: { s1: { session: s1, runs: [] }, s2: { session: s2, runs: [] } }
      }
    });
    const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter });
    let tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, {
      initialSessionId: 's1',
      conversationId: 'conv_1',
      mode: 'docked'
    }));
    harness.flushEffects();

    // Must NOT render 展开全屏
    assert.doesNotMatch(textOf(tree), /展开全屏/);

    // Open ⋯ menu
    const moreBtn = findByTestId(tree, 'agysub-ws-more');
    assert.ok(moreBtn, 'docked header should render ⋯ button');
    moreBtn.props.onClick({ stopPropagation() {} });
    tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, {
      initialSessionId: 's1',
      conversationId: 'conv_1',
      mode: 'docked'
    }));
    harness.flushEffects();

    const menu = findByTestId(tree, 'agysub-ws-more-menu');
    assert.ok(menu && menu.props.role === 'menu');
    const forkBtn = findByTestId(tree, 'agysub-ws-more-fork');
    const archiveBtn = findByTestId(tree, 'agysub-ws-more-archive');
    const switchS2 = findByTestId(tree, 'agysub-ws-more-switch-s2');
    assert.ok(forkBtn && archiveBtn && switchS2);

    // Two-step armed archive: first click arms without calling archiveSession
    await archiveBtn.props.onClick();
    assert.equal(store.calls.filter(c => c[0] === 'archiveSession').length, 0);
    tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, {
      initialSessionId: 's1',
      conversationId: 'conv_1',
      mode: 'docked'
    }));
    const armedArchiveBtn = findByTestId(tree, 'agysub-ws-more-archive');
    assert.equal(armedArchiveBtn.props['data-armed'], 'true');

    // Escape closes menu
    dom.docBus.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
    tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, {
      initialSessionId: 's1',
      conversationId: 'conv_1',
      mode: 'docked'
    }));
    assert.equal(findByTestId(tree, 'agysub-ws-more-menu'), null);
  } finally {
    harness.unmountAll();
    dom.restore();
  }
});

// ============================================================================
// G-U7: Waiting Approval Cue in Overview & Aux Tab
// ============================================================================
test('G-U7: isWaitingApproval & OverviewSubagents render frameless amber 待审批 badge', () => {
  assert.equal(isWaitingApproval({ status: 'running', latestStatusPhase: 'waiting_approval' }), true);
  assert.equal(isWaitingApproval({ status: 'running', latestStatusPhase: 'thinking' }), false);
  assert.equal(isWaitingApproval({ status: 'completed', latestStatusPhase: 'waiting_approval' }), false);

  const harness = createMiniReact();
  const UI = makeFakeUI(harness.R);
  const Widgets = createSharedWidgets(UI);
  const adapter = createHostAdapter({ React: harness.R });
  const waitingSession = {
    id: 's_wait',
    title: 'Needs Approval',
    backend: 'gemini-desktop',
    status: 'running',
    latestStatusPhase: 'waiting_approval',
    parentConversationId: 'conv_1'
  };
  const store = createFakeStore({
    state: {
      sessions: [waitingSession],
      ui: { activeSessionId: 's_wait', auxOpen: true }
    }
  });
  const { OverviewSubagents, AuxSubagentTab } = createHostSurfaces({
    UI,
    Widgets,
    store,
    adapter,
    SubagentWorkspaceView: () => null,
    actions: { openSession() {}, openSettings() {}, closeAux() {} }
  });

  const ovTree = harness.expand(harness.R.createElement(OverviewSubagents, { conversationId: 'conv_1' }));
  const badge = findByTestId(ovTree, 'agysub-ov-waiting-approval');
  assert.ok(badge, 'Overview should display waiting approval badge');
  assert.equal(badge.props['data-tone'], 'warn');
  assert.match(textOf(badge), /待审批/);

  const tabTree = harness.expand(harness.R.createElement(AuxSubagentTab, {}));
  assert.match(textOf(tabTree), /待审批/);
  harness.unmountAll();
});

// ============================================================================
// G-U8: Settings Diagnostics, Advanced Options, Draft Clamping, ⌘S & Back Guard
// ============================================================================
test('G-U8: getBindingSummary, clampIntDraft, daemon strip, advanced options, ⌘S save & inline back guard', async () => {
  const dom = ensureDomStubs();
  try {
    assert.equal(clampIntDraft('99', 1, 32, 4), 32);
    assert.equal(clampIntDraft('0', 1, 8, 2), 1);
    assert.equal(clampIntDraft('abc', 1, 32, 4), 4);
    assert.equal(clampIntDraft('6', 1, 8, 2), 6);

    const harness = createMiniReact();
    const UI = makeFakeUI(harness.R);
    const adapter = createHostAdapter({ React: harness.R, Uy: () => null, XP: () => null });
    const summary = adapter.getBindingSummary();
    assert.equal(summary.total, 8);
    assert.equal(summary.matched, 3);

    const store = createFakeStore({
      state: {
        settings: {
          global: { maxConcurrent: 4, defaultCwd: '/tmp' },
          platforms: {
            claude: { enabled: true, model: 'claude-sonnet-4-6', permission: 'workspace-exec', cacheTtl: '5m', autoCompactWindow: 0, strictSeatbelt: false },
            codex: { enabled: true, model: 'gpt-5.4', permission: 'workspace-exec', serviceTier: '' },
            'gemini-desktop': { enabled: true, folderAccess: 'workspace', model: 'gemini-3-flash', permission: 'workspace-exec', maxConcurrent: 2 }
          }
        },
        probes: { claude: { ok: true }, codex: { ok: true }, 'gemini-desktop': { ok: true } },
        status: {
          pid: 4242,
          ownerEpoch: 9,
          wakeup: { nativePushAvailable: true, failedWakeupsCount: 2 },
          storage: { dbBytes: 20480, backupCount: 3 },
          cdp: { bundleHash: 'abcdef123456', attachedTargets: 1 }
        }
      }
    });

    settingsPage.open('health');
    let backGuardFn = null;
    const { SettingsView } = createSettingsView({ UI, store, adapter });
    let tree = harness.expand(harness.R.createElement(SettingsView, {
      registerBackGuard: fn => { backGuardFn = fn; },
      onBack: () => { store.calls.push(['onBack']); }
    }));
    harness.flushEffects();
    tree = harness.expand(harness.R.createElement(SettingsView, {
      registerBackGuard: fn => { backGuardFn = fn; },
      onBack: () => { store.calls.push(['onBack']); }
    }));

    // Daemon status strip (PID/Epoch/宿主桥接 live behind 详情 toggle since Track N2)
    const strip = findByTestId(tree, 'agysub-daemon-status-strip');
    assert.ok(strip, 'daemon status strip should render');
    const detailsToggle = findByTestId(tree, 'agysub-daemon-details-toggle');
    assert.ok(detailsToggle, 'daemon details toggle should render');
    detailsToggle.props.onClick();
    tree = harness.expand(harness.R.createElement(SettingsView, {
      registerBackGuard: fn => { backGuardFn = fn; },
      onBack: () => { store.calls.push(['onBack']); }
    }));
    const daemonDetails = findByTestId(tree, 'agysub-daemon-details');
    assert.ok(daemonDetails, 'daemon details drawer should open');
    assert.match(textOf(daemonDetails), /PID 4242/);
    assert.match(textOf(daemonDetails), /Epoch 9/);
    assert.match(textOf(daemonDetails), /宿主桥接 3\/8/);

    // Gemini Desktop helper note
    settingsPage.open('backends');
    tree = harness.expand(harness.R.createElement(SettingsView, {
      registerBackGuard: fn => { backGuardFn = fn; },
      onBack: () => { store.calls.push(['onBack']); }
    }));
    const gemNote = findByTestId(tree, 'agysub-gemini-approval-note');
    assert.ok(gemNote, 'Gemini Desktop approval helper note should render');

    settingsPage.open('advanced');
    tree = harness.expand(harness.R.createElement(SettingsView, {
      registerBackGuard: fn => { backGuardFn = fn; },
      onBack: () => { store.calls.push(['onBack']); }
    }));
    assert.ok(findByTestId(tree, 'agysub-settings-advanced'));
    settingsPage.open('global');
    tree = harness.expand(harness.R.createElement(SettingsView, {
      registerBackGuard: fn => { backGuardFn = fn; },
      onBack: () => { store.calls.push(['onBack']); }
    }));

    // Edit global.maxConcurrent to invalid "99" then blur -> clamps to 32 & marks dirty
    const findGlobalMax = t => findAll(t, n => n.type === 'input' && n.props.inputMode === 'numeric')[0];
    const maxInput = findGlobalMax(tree);
    assert.ok(maxInput);
    maxInput.props.onChange({ target: { value: '99' } });
    tree = harness.expand(harness.R.createElement(SettingsView, {
      registerBackGuard: fn => { backGuardFn = fn; },
      onBack: () => { store.calls.push(['onBack']); }
    }));
    findGlobalMax(tree).props.onBlur();
    tree = harness.expand(harness.R.createElement(SettingsView, {
      registerBackGuard: fn => { backGuardFn = fn; },
      onBack: () => { store.calls.push(['onBack']); }
    }));
    harness.flushEffects();
    assert.equal(findGlobalMax(tree).props.value, '32');

    // Dirty back guard intercepts back and shows inline bar (no globalThis.confirm)
    assert.equal(typeof backGuardFn, 'function');
    const allowed = backGuardFn(() => { store.calls.push(['proceedBack']); });
    assert.equal(allowed, false, 'dirty settings should intercept back navigation');
    tree = harness.expand(harness.R.createElement(SettingsView, {
      registerBackGuard: fn => { backGuardFn = fn; },
      onBack: () => { store.calls.push(['onBack']); }
    }));
    assert.ok(findByTestId(tree, 'agysub-settings-unsaved-guard'), 'inline unsaved guard should render');

    // ⌘S triggers saveSettings
    let prevented = false;
    dom.docBus.dispatch('keydown', { key: 's', metaKey: true, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    await new Promise(r => setTimeout(r, 0));
    const saveCall = store.calls.find(c => c[0] === 'saveSettings');
    assert.ok(saveCall, 'Cmd+S should trigger saveSettings');
    assert.equal(saveCall[1].global.maxConcurrent, 32);
    harness.unmountAll();
  } finally {
    dom.restore();
  }
});

// ============================================================================
// G-U9: Danger Color Unification (--asub-ctx-danger)
// ============================================================================
test('G-U9: Danger action selectors use --asub-ctx-danger instead of --error', () => {
  const targets = [
    '.asub-confirm-action[data-armed=true]{',
    '.asub-ws-side-clear[data-armed=true]{',
    '.asub-wtv-confirm[data-danger=true]{',
    '.asub-btn-danger{',
    '@keyframes asub-armed{'
  ];
  for (const selector of targets) {
    const idx = NATIVE_STYLES.indexOf(selector);
    assert.notEqual(idx, -1, `missing CSS selector: ${selector}`);
    const lineEnd = NATIVE_STYLES.indexOf('\n', idx);
    const rule = NATIVE_STYLES.slice(idx, lineEnd === -1 ? undefined : lineEnd);
    assert.match(rule, /var\(--asub-ctx-danger\)/, `${selector} should use --asub-ctx-danger`);
    assert.doesNotMatch(rule, /var\(--error/, `${selector} must not use --error`);
  }
});

// ============================================================================
// G-U10: Streaming Markdown Split, Diff Parsing, Worktree UX & Accessibility
// ============================================================================
test('G-U10: splitStreamingMarkdown splits only outside code fences (``` and ~~~)', () => {
  assert.deepEqual(splitStreamingMarkdown('short text', 1500), { finalized: [], tail: 'short text' });

  // Unclosed backtick fence must not split inside code block
  const fenced = 'intro paragraph\n\n```js\n' + 'const x = 1;\n\n'.repeat(120) + 'const end = 2;\n```';
  const split1 = splitStreamingMarkdown(fenced, 500);
  assert.deepEqual(split1.finalized, ['intro paragraph']);
  assert.ok(split1.tail.startsWith('```js'));

  // Tilde fence safety
  const tilde = 'para one\n\n~~~md\n' + 'line\n\n'.repeat(120) + '~~~\n\nafter fence';
  const split2 = splitStreamingMarkdown(tilde, 200);
  assert.ok(split2.finalized.join('\n\n').includes('~~~'), 'closed tilde fence can be finalized');
  assert.equal(split2.tail, 'after fence');
});

test('G-U10: diffHeaderPath handles spaces, b/ inside path, and quoted paths', () => {
  assert.equal(diffHeaderPath('diff --git a/src/my file.mjs b/src/my file.mjs'), 'src/my file.mjs');
  assert.equal(diffHeaderPath('diff --git a/foo b/bar.mjs b/foo b/bar.mjs'), 'foo b/bar.mjs');
  assert.equal(diffHeaderPath('diff --git "a/dir/a b.txt" "b/dir/a b.txt"'), 'dir/a b.txt');
  assert.equal(diffHeaderPath('diff --git a/simple.js b/simple.js'), 'simple.js');

  const parsed = parseUnifiedDiff('diff --git a/foo b/bar.mjs b/foo b/bar.mjs\n@@ -1,1 +1,1 @@\n-old\n+new');
  assert.equal(parsed[0].file, 'foo b/bar.mjs');
});

test('G-U10: WorktreeInspector renders mergePreflight, disables snapshot merge, toggles all files, and passes expectedSnapshotHash', async () => {
  const dom = ensureDomStubs();
  try {
    const harness = createMiniReact();
    const UI = makeFakeUI(harness.R);
    const diffText = [
      'diff --git a/a.js b/a.js',
      '@@ -1,1 +1,1 @@',
      '-1',
      '+2',
      'diff --git a/b.js b/b.js',
      '@@ -1,1 +1,1 @@',
      '-3',
      '+4'
    ].join('\n');
    const inspectPayload = {
      branch: 'wt/test',
      baseMode: 'snapshot',
      snapshotHash: 'snap_hash_123',
      truncated: true,
      diffTotalBytes: 2000,
      diffPageOffset: 0,
      diffPageLimit: 1000,
      nextOffset: 1000,
      diffText,
      files: [
        { path: 'a.js', status: 'M', additions: 1, deletions: 1 },
        { path: 'b.js', status: 'M', additions: 1, deletions: 1 }
      ],
      mergePreflight: {
        checked: true,
        clean: false,
        conflictFiles: ['f1.js', 'f2.js', 'f3.js', 'f4.js', 'f5.js', 'f6.js', 'f7.js']
      }
    };
    const store = createFakeStore({ worktreeInspectResult: inspectPayload });
    const { WorktreeInspector } = createWorktreeInspector({ UI, store });

    let tree = harness.expand(harness.R.createElement(WorktreeInspector, {
      sessionId: 's_wt',
      onClose() {}
    }));
    harness.flushEffects();
    await new Promise(r => setTimeout(r, 0));

    tree = harness.expand(harness.R.createElement(WorktreeInspector, {
      sessionId: 's_wt',
      onClose() {}
    }));

    // mergePreflight notice capped at 6 + "+1"
    const preflight = findByTestId(tree, 'agysub-wt-merge-preflight');
    assert.ok(preflight, 'mergePreflight conflict notice should render');
    assert.match(textOf(preflight), /\+1/);

    // Snapshot mode disables 封存并合并 button
    const mergeBtn = findAll(tree, n => n.type === 'button' && textOf(n).includes('封存并合并'))[0];
    assert.ok(mergeBtn, 'merge button should exist');
    assert.equal(mergeBtn.props.disabled, true);
    assert.match(mergeBtn.props.title, /快照/);

    // Expand/collapse all button exists when >1 file
    const toggleAll = findByTestId(tree, 'agysub-wt-toggle-all');
    assert.ok(toggleAll, 'toggle-all button should render for multi-file diff');

    // Load next page passes expectedSnapshotHash
    const loadMoreBtn = findAll(tree, n => n.type === 'button' && textOf(n).includes('加载更多'))[0];
    assert.ok(loadMoreBtn);
    await loadMoreBtn.props.onClick();
    const pageCalls = store.calls.filter(c => c[0] === 'request' && c[1] === 'worktree.inspect');
    const secondCall = pageCalls[pageCalls.length - 1];
    assert.equal(secondCall[2].expectedSnapshotHash, 'snap_hash_123');
    harness.unmountAll();
  } finally {
    dom.restore();
  }
});

test('G-U10: sameTurnProps keeps memo stable across unrelated run expansion & turn list has role=log aria-live=off', () => {
  const bucket = { a: true };
  const base = {
    turn: { id: 'r1', status: 'completed', assistantText: 'ok', events: [], prompt: 'hi' },
    session: { id: 's1', backend: 'codex', cwd: '/tmp' },
    events: [],
    promptText: 'hi',
    isLatest: false,
    isRunning: false,
    expandedThinking: bucket,
    expandedGroups: bucket,
    expandedTools: bucket,
    expandedPrompt: false
  };
  assert.equal(sameTurnProps(base, { ...base }), true);
  assert.equal(sameTurnProps(base, { ...base, expandedThinking: { a: false } }), false);

  const dom = ensureDomStubs();
  const harness = createMiniReact();
  try {
    const UI = makeFakeUI(harness.R);
    const Widgets = createSharedWidgets(UI);
    const adapter = createHostAdapter({ React: harness.R });
    const session = { sessionId: 's_log', title: 'Log', backend: 'codex', status: 'completed', permission: 'workspace-exec' };
    const run = { runId: 'r_log', sessionId: 's_log', turn: 1, status: 'completed', promptSummary: 'hi', finalText: 'ok' };
    const store = createFakeStore({
      state: { sessions: [session], details: { [session.sessionId]: { session, runs: [run] } } }
    });
    const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter });
    const tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, { initialSessionId: session.sessionId, mode: 'docked' }));
    const logEl = findAll(tree, n => n.props?.className === 'asub-ws-turns')[0];
    assert.ok(logEl);
    assert.equal(logEl.props.role, 'log');
    assert.equal(logEl.props['aria-live'], 'off');
  } finally {
    harness.unmountAll();
    dom.restore();
  }
});

// ============================================================================
// Redlines & Hygiene Invariants
// ============================================================================
test('Redlines: zero innerHTML/dangerouslySetInnerHTML/confirm, zero node:* imports, STYLE_ID v7', () => {
  assert.equal(STYLE_ID, 'agysub-native-style-v7');
  const ownedFiles = [
    'src/ui/native/styles.mjs',
    'src/ui/native/shared.mjs',
    'src/ui/native/rpc-store.mjs',
    'src/ui/native/index.mjs',
    'src/ui/native/host-adapter.mjs',
    'src/ui/native/components/overview-and-aux.mjs',
    'src/ui/native/components/workspace.mjs',
    'src/ui/native/components/settings-view.mjs',
    'src/ui/native/components/worktree-inspector.mjs'
  ];
  for (const rel of ownedFiles) {
    const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /\b(innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML)\b/, `${rel} must not inject raw HTML`);
    assert.doesNotMatch(src, /\bglobalThis\.confirm\s*\(/, `${rel} must not call globalThis.confirm()`);
    assert.doesNotMatch(src, /from\s+['"]node:/, `${rel} must not import node:* modules`);
  }
});
