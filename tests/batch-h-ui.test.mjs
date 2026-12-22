import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createHostAdapter } from '../src/ui/native/host-adapter.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';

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
  return {
    state,
    emit() {},
    subscribe() { return () => {}; },
    subscribeSlice(_k, _fn) { return () => {}; },
    subscribeSlices(_ks, _fn) { return () => {}; },
    getSliceVersion() { return 1; },
    getSliceRevision() { return '0'; },
    getRevision() { return 1; },
    getSnapshot() { return state; },
    canEnqueueFollowUp: () => true,
    request: async () => ({ ok: true }),
    refreshSessions: async () => [],
    loadSessions: async () => [],
    loadSessionDetail: async () => null,
    loadDetail: async () => null,
    loadRunEvents: async () => [],
    loadRunPrompt: async () => null,
    loadSettings: async () => state.settings,
    loadProbes: async () => state.probes,
    loadStatus: async () => state.status,
    saveSettings: async () => ({ ok: true }),
    startRun: async params => ({ runId: 'run_new', sessionId: params.sessionId }),
    abortRun: async () => ({ ok: true }),
    archiveSession: async () => ({ ok: true }),
    forkSession: async () => ({ session: { id: 'sess_forked', title: 'Forked' } }),
    enqueueFollowUp: async () => ({ ok: true, queued: { revision: 1 } }),
    retryQueuedFollowUp: async () => ({ ok: true }),
    cancelQueuedFollowUp: async () => ({ ok: true, cancelled: true }),
    queueFollowUp: async () => ({ ok: true }),
    worktreeInspect: async () => null,
    worktreeMerge: async () => ({ ok: true }),
    worktreeDiscard: async () => ({ ok: true }),
    setActiveSession() {},
    setRunPrompt() {}
  };
}

function ensureDomStubs() {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {
    addEventListener() {},
    removeEventListener() {},
    activeElement: null,
    getSelection: () => null
  };
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    innerWidth: 1440,
    innerHeight: 900
  };
  return {
    restore() {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  };
}

// ============================================================================
// H4-UI: Docked overflow menu session switcher running status presentation
// ============================================================================
test('H4-UI: Docked ⋯ session switcher renders breathing dot & frameless status for running / waiting_approval / completed sessions', () => {
  const dom = ensureDomStubs();
  const harness = createMiniReact();
  try {
    const UI = createUiKit({ React: harness.R });
    const Widgets = createSharedWidgets(UI);
    const adapter = createHostAdapter({ React: harness.R });

    const sRunning = {
      sessionId: 'sess_running',
      conversationId: 'conv_h4',
      title: 'Codex 运行中会话',
      backend: 'codex',
      status: 'running',
      hasActiveRun: true
    };
    const sApproval = {
      sessionId: 'sess_approval',
      conversationId: 'conv_h4',
      title: 'Claude 待审批会话',
      backend: 'claude',
      status: 'running',
      latestStatusPhase: 'waiting_approval'
    };
    const sHasActive = {
      sessionId: 'sess_active_flag',
      conversationId: 'conv_h4',
      title: 'Gemini 活跃标记会话',
      backend: 'gemini-desktop',
      status: 'idle',
      hasActiveRun: true
    };
    const sCompleted = {
      sessionId: 'sess_done',
      conversationId: 'conv_h4',
      title: '已完成会话',
      backend: 'codex',
      status: 'completed',
      hasActiveRun: false
    };

    const store = createFakeStore({
      state: {
        sessions: [sRunning, sApproval, sHasActive, sCompleted],
        details: {
          [sRunning.sessionId]: { session: sRunning, runs: [] },
          [sApproval.sessionId]: { session: sApproval, runs: [] },
          [sHasActive.sessionId]: { session: sHasActive, runs: [] },
          [sCompleted.sessionId]: { session: sCompleted, runs: [] }
        }
      }
    });

    const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter });
    const render = () => harness.expand(harness.R.createElement(SubagentWorkspaceView, {
      initialSessionId: sRunning.sessionId,
      conversationId: 'conv_h4',
      mode: 'docked'
    }));

    let tree = render();
    harness.flushEffects();

    // Docked must still never render 展开全屏
    assert.doesNotMatch(textOf(tree), /展开全屏/);

    // Open ⋯ overflow menu
    const moreBtn = findByTestId(tree, 'agysub-ws-more');
    assert.ok(moreBtn, 'docked header should render ⋯ button');
    moreBtn.props.onClick({ stopPropagation() {} });
    tree = render();
    harness.flushEffects();

    const menu = findByTestId(tree, 'agysub-ws-more-menu');
    assert.ok(menu, 'overflow menu should open');

    // 1. Running session (also currently selected -> has check icon after status)
    const rowRunning = findByTestId(menu, 'agysub-ws-more-switch-sess_running');
    assert.ok(rowRunning);
    assert.equal(rowRunning.props['data-running'], 'true');
    const dotRunning = findAll(rowRunning, n => n.props?.className === 'asub-backend-dot')[0];
    assert.ok(dotRunning);
    assert.equal(dotRunning.props['data-backend'], 'codex');
    assert.equal(dotRunning.props['data-running'], 'true');
    const statusRunning = findAll(rowRunning, n => n.props?.className === 'asub-more-session-status')[0];
    assert.ok(statusRunning);
    assert.equal(statusRunning.props['data-tone'], 'running');
    assert.equal(textOf(statusRunning), '运行中');
    // Verify order: dot -> title -> status -> check
    const childClasses = rowRunning.children.map(c => c?.props?.className || '');
    const titleIdx = childClasses.indexOf('asub-more-session-title');
    const statusIdx = childClasses.indexOf('asub-more-session-status');
    const checkIdx = childClasses.findIndex(cls => cls.includes('asub-more-session-check'));
    assert.ok(titleIdx >= 0 && statusIdx > titleIdx && checkIdx > statusIdx, 'status should appear between title and check');

    // 2. Waiting approval session
    const rowApproval = findByTestId(menu, 'agysub-ws-more-switch-sess_approval');
    assert.ok(rowApproval);
    assert.equal(rowApproval.props['data-running'], 'true');
    const dotApproval = findAll(rowApproval, n => n.props?.className === 'asub-backend-dot')[0];
    assert.ok(dotApproval);
    assert.equal(dotApproval.props['data-backend'], 'claude');
    assert.equal(dotApproval.props['data-running'], 'true');
    const statusApproval = findAll(rowApproval, n => n.props?.className === 'asub-more-session-status')[0];
    assert.ok(statusApproval);
    assert.equal(statusApproval.props['data-tone'], 'warn');
    assert.equal(textOf(statusApproval), '待审批');

    // 3. hasActiveRun fallback session (Gemini)
    const rowActiveFlag = findByTestId(menu, 'agysub-ws-more-switch-sess_active_flag');
    assert.ok(rowActiveFlag);
    assert.equal(rowActiveFlag.props['data-running'], 'true');
    const dotActiveFlag = findAll(rowActiveFlag, n => n.props?.className === 'asub-backend-dot')[0];
    assert.equal(dotActiveFlag?.props?.['data-backend'], 'gemini-desktop');
    assert.equal(dotActiveFlag?.props?.['data-running'], 'true');
    const statusActiveFlag = findAll(rowActiveFlag, n => n.props?.className === 'asub-more-session-status')[0];
    assert.equal(statusActiveFlag?.props?.['data-tone'], 'running');
    assert.equal(textOf(statusActiveFlag), '运行中');

    // 4. Completed session: no data-running, no status label
    const rowCompleted = findByTestId(menu, 'agysub-ws-more-switch-sess_done');
    assert.ok(rowCompleted);
    assert.equal(rowCompleted.props['data-running'], undefined);
    const dotCompleted = findAll(rowCompleted, n => n.props?.className === 'asub-backend-dot')[0];
    assert.ok(dotCompleted);
    assert.equal(dotCompleted.props['data-backend'], 'codex');
    assert.equal(dotCompleted.props['data-running'], undefined);
    const statusCompleted = findAll(rowCompleted, n => n.props?.className === 'asub-more-session-status');
    assert.equal(statusCompleted.length, 0, 'completed session must not render status text');
    assert.doesNotMatch(textOf(rowCompleted), /运行中|待审批/);
  } finally {
    harness.unmountAll();
    dom.restore();
  }
});

test('H4-UI: styles.mjs drives brand-colored asub-breathe on running backend dot and disables it under prefers-reduced-motion', () => {
  // Brand tokens per backend remain intact
  assert.match(NATIVE_STYLES, /\[class\*="asub-"\]\[data-backend=claude\]\{--asub-brand:var\(--asub-brand-claude\)\}/);
  assert.match(NATIVE_STYLES, /\[class\*="asub-"\]\[data-backend=codex\]\{--asub-brand:var\(--asub-brand-codex\)\}/);
  assert.match(NATIVE_STYLES, /\[class\*="asub-"\]\[data-backend=gemini-desktop\]\{--asub-brand:var\(--asub-brand-gemini\)\}/);

  // Running backend dot uses asub-breathe and inherits --asub-brand into --asub-dot (not hardcoded blue)
  const runningDotMatch = NATIVE_STYLES.match(/\.asub-backend-dot\[data-running=true\]\{([^}]+)\}/);
  assert.ok(runningDotMatch, '.asub-backend-dot[data-running=true] rule should exist');
  const runningDotBody = runningDotMatch[1];
  assert.match(runningDotBody, /--asub-dot:var\(--asub-brand/);
  assert.match(runningDotBody, /animation:asub-breathe\s+1\.8s\s+var\(--asub-ease\)\s+infinite/);

  // Status label styling: flex:none, nowrap, 11px, weight 500, frameless
  const statusMatch = NATIVE_STYLES.match(/\.asub-more-session-status\{([^}]+)\}/);
  assert.ok(statusMatch, '.asub-more-session-status rule should exist');
  assert.match(statusMatch[1], /flex:none/);
  assert.match(statusMatch[1], /white-space:nowrap/);
  assert.match(statusMatch[1], /font-size:11px/);
  assert.match(statusMatch[1], /font-weight:500/);
  assert.doesNotMatch(statusMatch[1], /border:|background:/);
  assert.match(NATIVE_STYLES, /\.asub-more-session-status\[data-tone=running\]\{[^}]*--asub-tone/);
  assert.match(NATIVE_STYLES, /\.asub-more-session-status\[data-tone=warn\]\{[^}]*--asub-tone/);

  // prefers-reduced-motion disables animation on .asub-backend-dot[data-running=true]
  const reducedMotionIdx = NATIVE_STYLES.indexOf('@media (prefers-reduced-motion: reduce)');
  assert.ok(reducedMotionIdx >= 0, 'prefers-reduced-motion media query should exist');
  const reducedMotionBlock = NATIVE_STYLES.slice(reducedMotionIdx);
  assert.match(reducedMotionBlock, /\.asub-backend-dot\[data-running=true\]\{[^}]*animation:none!important/);
});

test('H4-UI: Native UI v7 redlines preserved in workspace.mjs and styles.mjs', () => {
  for (const rel of ['src/ui/native/components/workspace.mjs', 'src/ui/native/styles.mjs']) {
    const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /\b(innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML)\b/);
    assert.doesNotMatch(src, /globalThis\.confirm\(/);
    assert.doesNotMatch(src, /\buiToken\b/);
    assert.doesNotMatch(src, /from\s+['"]node:/);
  }
});
