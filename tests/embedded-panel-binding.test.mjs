import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  connect,
  currentId,
  subscribeHostBinding,
  getHostBinding,
  applyHostBindingHint,
  extractHostBindingFromToolResult,
  syncInlineAutoResize,
  _resetPanelStateForTest
} from '../src/ui/web/panel.mjs';
import * as browserEntry from '../src/ui/web/browser.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import {
  isEmbeddedSweepableRow,
  isEmbeddedSweptRow,
  _resetEmbeddedSweepMemoryForTest,
  writeEmbeddedSweepCutoff
} from '../src/ui/native/components/workspace-sidebar.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeReactHarness() {
  let states = [];
  let refs = [];
  let memos = [];
  let effects = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;

  const R = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter(c => c !== false && c !== null && c !== undefined);
      return { type, props: props || {}, children: flat };
    },
    useState(init) {
      const i = stateIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
    },
    useRef(init) {
      const i = refIdx++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useMemo(fn, deps) {
      const i = memoIdx++;
      const prev = memos[i];
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        memos[i] = { value: fn(), deps };
      }
      return memos[i].value;
    },
    useCallback(fn) { return fn; },
    useEffect(fn, deps) {
      const i = effectIdx++;
      const prev = effects[i];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
      if (changed) {
        effects[i] = { fn, deps, cleanup: prev?.cleanup, pending: true };
      }
    },
    useLayoutEffect(fn, deps) { return R.useEffect(fn, deps); },
    useSyncExternalStore(_sub, getSnap) { return getSnap(); }
  };

  function render(Component, props) {
    stateIdx = 0;
    refIdx = 0;
    memoIdx = 0;
    effectIdx = 0;
    const tree = Component(props);
    for (const ef of effects) {
      if (ef?.pending) {
        ef.pending = false;
        if (typeof ef.cleanup === 'function') ef.cleanup();
        const ret = ef.fn();
        ef.cleanup = typeof ret === 'function' ? ret : undefined;
      }
    }
    return tree;
  }

  function settle(Component, props, passes = 3) {
    let tree;
    for (let i = 0; i < passes; i++) tree = render(Component, props);
    return tree;
  }

  function unmount() {
    for (const ef of effects) {
      if (typeof ef?.cleanup === 'function') {
        try { ef.cleanup(); } catch {}
        ef.cleanup = undefined;
      }
    }
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }

  const prevDoc = globalThis.document;
  if (!globalThis.document) {
    globalThis.document = {
      hidden: false,
      activeElement: null,
      body: {},
      addEventListener() {},
      removeEventListener() {},
      getElementById() { return null; }
    };
  }

  return { R, render, settle, unmount };
}

function findNodes(tree, pred, out = []) {
  if (!tree || typeof tree !== 'object') return out;
  if (Array.isArray(tree)) {
    for (const item of tree) findNodes(item, pred, out);
    return out;
  }
  if (pred(tree)) out.push(tree);
  if (Array.isArray(tree.children)) {
    for (const c of tree.children) findNodes(c, pred, out);
  }
  return out;
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return textOf(node.children);
  return '';
}

function makeFakeElement() {
  const attrs = new Map();
  const styles = new Map();
  return {
    attrs,
    styles,
    setAttribute(k, v) { attrs.set(k, String(v)); },
    removeAttribute(k) { attrs.delete(k); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    style: {
      setProperty(k, v) { styles.set(k, String(v)); },
      removeProperty(k) { styles.delete(k); },
      getPropertyValue(k) { return styles.get(k) || ''; }
    }
  };
}

function makeMockUI(R) {
  const h = R.createElement;
  const Button = props => h('button', props, ...(props.children ? [props.children] : []));
  const Icon = props => h('span', { className: `mock-icon-${props.name}`, 'data-icon': props.name });
  return { R, h, Button, Icon };
}

function makeMockStore(sessions = []) {
  const refreshCalls = [];
  const state = {
    sessions,
    details: new Map(),
    runEvents: new Map(),
    queuedBySession: new Map(),
    settings: { global: {} },
    status: { activeRuns: 0 },
    reconnecting: false
  };
  return {
    state,
    refreshCalls,
    subscribe: () => () => {},
    subscribeSlices: () => () => {},
    getSliceVersion: () => 1,
    getLastViewed: () => new Map(),
    emit() {},
    markSessionViewed() {},
    isDetailLoading: () => false,
    supportsMethod: () => false,
    async refreshSessions(opts = {}) {
      refreshCalls.push(opts);
      return { sessions: state.sessions };
    },
    async loadSessionDetail(sid) {
      const s = state.sessions.find(x => x.sessionId === sid) || null;
      const d = s ? { session: s, runs: [] } : null;
      if (d) state.details.set(sid, d);
      return d;
    },
    async listSessionsPage() { return { sessions: [], nextCursor: null }; }
  };
}

test('1. panel.mjs registers ontoolresult before connect(), extracts _meta context, and preserves priority over applyHostBindingHint', async () => {
  _resetPanelStateForTest();
  const events = [];
  let toolResultRegisteredBeforeConnect = false;
  const fakeApp = {
    ontoolresult: null,
    ontoolinput: null,
    onteardown: null,
    onhostcontextchanged: null,
    async connect() {
      toolResultRegisteredBeforeConnect = typeof this.ontoolresult === 'function';
      events.push('connect');
    },
    getHostContext() {
      return { displayMode: 'inline', containerDimensions: { maxHeight: 520 } };
    },
    getHostCapabilities() {
      return { serverResources: {}, serverTools: { listChanged: true } };
    },
    sendSizeChanged() {}
  };

  const bindingUpdates = [];
  const unsub = subscribeHostBinding(b => bindingUpdates.push(b));
  const res = await connect(fakeApp);
  assert.equal(res.ok, true);
  assert.equal(toolResultRegisteredBeforeConnect, true, 'ontoolresult must be registered before app.connect()');

  // Fallback hint works when unbound
  applyHostBindingHint({ hostKind: 'claude', hostConversationId: 'conv_fallback', bound: true });
  assert.deepEqual(getHostBinding(), {
    hostKind: 'claude',
    hostConversationId: 'conv_fallback',
    bound: true,
    ready: true
  });
  assert.equal(currentId(), 'conv_fallback');

  // Authoritative ontoolresult updates binding
  fakeApp.ontoolresult({
    _meta: {
      'agy-subagents/context': {
        version: 1,
        hostKind: 'codex',
        hostConversationId: 'conv_tool_123',
        bound: true
      }
    }
  });
  assert.deepEqual(getHostBinding(), {
    hostKind: 'codex',
    hostConversationId: 'conv_tool_123',
    bound: true,
    ready: true
  });
  assert.equal(currentId(), 'conv_tool_123');

  // Subsequent panel.preferences hint MUST NOT overwrite authoritative ontoolresult binding
  applyHostBindingHint({ hostKind: 'claude', hostConversationId: 'conv_stale_pref', bound: true });
  assert.equal(getHostBinding().hostConversationId, 'conv_tool_123');
  assert.equal(getHostBinding().hostKind, 'codex');

  assert.equal(extractHostBindingFromToolResult({ _meta: {} }), null);
  assert.ok(bindingUpdates.length >= 2);

  unsub();
  // browser.mjs exports matching no-op bindings for dual-bundle compatibility
  assert.equal(typeof browserEntry.subscribeHostBinding, 'function');
  assert.equal(typeof browserEntry.getHostBinding, 'function');
  assert.equal(typeof browserEntry.applyHostBindingHint, 'function');
  assert.equal(browserEntry.getHostBinding().ready, true);
  _resetPanelStateForTest();
});

test('2. syncInlineAutoResize distinguishes flexible vs fixed sizing, clamps target height, and tracks compact-height', () => {
  _resetPanelStateForTest();
  const appEl = makeFakeElement();
  const doc = { getElementById: id => (id === 'app' ? appEl : null) };
  const listeners = new Map();
  const win = {
    innerHeight: 220,
    addEventListener(ev, fn) { listeners.set(ev, fn); },
    removeEventListener(ev) { listeners.delete(ev); }
  };
  const sentSizes = [];
  const hostApp = {
    getHostContext: () => ({ displayMode: 'inline', containerDimensions: { maxHeight: 680 } }),
    sendSizeChanged(sz) { sentSizes.push(sz); }
  };

  // Flexible inline with maxHeight 680 -> targets 520px (breaks 220px deadlock), initially compact while win.innerHeight=220
  const r1 = syncInlineAutoResize(
    { displayMode: 'inline', containerDimensions: { maxHeight: 680 } },
    { hostApp, doc, win }
  );
  assert.equal(r1.flexible, true);
  assert.equal(r1.sizing, 'flexible');
  assert.equal(r1.targetH, 520);
  assert.equal(appEl.getAttribute('data-sizing'), 'flexible');
  assert.equal(appEl.style.getPropertyValue('--panel-height'), '520px');
  assert.deepEqual(sentSizes, [{ height: 520 }]);
  assert.equal(appEl.getAttribute('data-compact-height'), 'true');

  // Host expands iframe to 520px -> resize clears data-compact-height
  win.innerHeight = 520;
  listeners.get('resize')?.();
  assert.equal(appEl.getAttribute('data-compact-height'), null);

  // Incremental maxHeight 360 -> clamps targetH to 360
  const r2 = syncInlineAutoResize(
    { containerDimensions: { maxHeight: 360 } },
    { hostApp, doc, win }
  );
  assert.equal(r2.targetH, 360);
  assert.equal(appEl.style.getPropertyValue('--panel-height'), '360px');
  assert.deepEqual(sentSizes, [{ height: 520 }, { height: 360 }]);

  // Switch to fixed fullscreen -> data-sizing="fixed", removes --panel-height, does not sendSizeChanged
  const r3 = syncInlineAutoResize(
    { displayMode: 'fullscreen', containerDimensions: { height: 800 } },
    { hostApp, doc, win }
  );
  assert.equal(r3.flexible, false);
  assert.equal(r3.sizing, 'fixed');
  assert.equal(appEl.getAttribute('data-sizing'), 'fixed');
  assert.equal(appEl.style.getPropertyValue('--panel-height'), '');
  assert.equal(sentSizes.length, 2);
  assert.equal(appEl.getAttribute('data-compact-height'), null);

  // Return to flexible inline after fullscreen -> lastNotifiedHeight reset, sends 520 again without stale height:800
  const r4 = syncInlineAutoResize(
    { displayMode: 'inline', containerDimensions: { maxHeight: 600 } },
    { hostApp, doc, win }
  );
  assert.equal(r4.flexible, true);
  assert.equal(r4.targetH, 520);
  assert.deepEqual(sentSizes.at(-1), { height: 520 });

  // Fixed hard-capped 220px host -> fixed sizing + compact-height="true"
  const r5 = syncInlineAutoResize(
    { displayMode: 'inline', containerDimensions: { height: 220 } },
    { hostApp, doc, win }
  );
  assert.equal(r5.flexible, false);
  assert.equal(r5.compactHeight, true);
  assert.equal(appEl.getAttribute('data-sizing'), 'fixed');
  assert.equal(appEl.getAttribute('data-compact-height'), 'true');

  // Same-mode transition height:220 -> maxHeight:680 clears stale height and restores flexible 520px (P1-3)
  const r6 = syncInlineAutoResize(
    { displayMode: 'inline', containerDimensions: { maxHeight: 680 } },
    { hostApp: { getHostContext: () => ({ displayMode: 'inline', containerDimensions: { maxHeight: 680 } }), sendSizeChanged(sz) { sentSizes.push(sz); } }, doc, win }
  );
  assert.equal(r6.flexible, true);
  assert.equal(r6.targetH, 520);
  assert.equal(appEl.getAttribute('data-sizing'), 'flexible');
  assert.deepEqual(sentSizes.at(-1), { height: 520 });

  // Explicit small maxHeight:180 is honored instead of forcing 220px (P2-3)
  const r7 = syncInlineAutoResize(
    { displayMode: 'inline', containerDimensions: { maxHeight: 180 } },
    { hostApp: { getHostContext: () => ({ displayMode: 'inline', containerDimensions: { maxHeight: 180 } }), sendSizeChanged(sz) { sentSizes.push(sz); } }, doc, win }
  );
  assert.equal(r7.targetH, 180);
  assert.deepEqual(sentSizes.at(-1), { height: 180 });
  _resetPanelStateForTest();
});

test('2b. connect() does not sendSizeChanged when host lacks serverResources read capability (Antigravity guard)', async () => {
  _resetPanelStateForTest();
  const sentSizes = [];
  const fakeApp = {
    connect: async () => {},
    getHostContext: () => ({ displayMode: 'inline', containerDimensions: { maxHeight: 680 } }),
    getHostCapabilities: () => ({ serverResources: false, serverTools: false }),
    sendSizeChanged: sz => sentSizes.push(sz)
  };
  const res = await connect(fakeApp);
  assert.equal(res.ok, false);
  assert.equal(sentSizes.length, 0);
  _resetPanelStateForTest();
});

test('3. Embedded workspace defaults to session scope, switches to all host sessions, and clears stale selection on conversation switch', () => {
  _resetEmbeddedSweepMemoryForTest();
  const sessions = [
    { sessionId: 's_a1', conversationId: 'conv_a', hostKind: 'codex', backend: 'agy', title: 'Task A1', status: 'completed', updatedAt: 1000 },
    { sessionId: 's_b1', conversationId: 'conv_b', hostKind: 'codex', backend: 'claude', title: 'Task B1', status: 'completed', updatedAt: 2000 }
  ];
  const store = makeMockStore(sessions);
  const { R, settle, unmount } = makeReactHarness();
  try {
    const UI = makeMockUI(R);
    const adapter = { web: true, embedded: true, currentConversationId: () => 'conv_a' };
    const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets: {}, store, adapter });

    let scopeChanges = [];
    const baseProps = {
      visible: true,
      conversationId: 'conv_a',
      embeddedScope: 'session',
      embeddedBound: true,
      embeddedHostKind: 'codex',
      onEmbeddedScopeChange: s => scopeChanges.push(s)
    };

    // Locked to conv_a: only Task A1 appears
    let tree = settle(SubagentWorkspaceView, baseProps);
    let rowButtons = findNodes(tree, n => n.props?.className === 'asub-ov-row');
    assert.equal(rowButtons.length, 1);
    assert.match(textOf(rowButtons[0]), /Task A1/);

    // Switch to 'all': both Task A1 and Task B1 appear, and refreshSessions called with conversationId: ''
    tree = settle(SubagentWorkspaceView, { ...baseProps, embeddedScope: 'all' });
    rowButtons = findNodes(tree, n => n.props?.className === 'asub-ov-row');
    assert.equal(rowButtons.length, 2);
    assert.equal(store.refreshCalls.at(-1)?.conversationId, '');

    // Switch back to conv_a then to empty conv_c: stale selectedId cleared & empty state CTA shown
    settle(SubagentWorkspaceView, { ...baseProps, conversationId: 'conv_a', embeddedScope: 'session' });
    tree = settle(SubagentWorkspaceView, { ...baseProps, conversationId: 'conv_c', embeddedScope: 'session' });
    const emptyNode = findNodes(tree, n => n.props?.['data-testid'] === 'agysub-embedded-empty')[0];
    assert.ok(emptyNode, 'empty state should render for unbound/empty conversation');
    assert.match(textOf(emptyNode), /当前对话暂无子代理/);
    assert.equal(findNodes(tree, n => n.type === 'textarea').length, 0, 'there is no session to follow up');
    const showAllBtn = findNodes(tree, n => n.props?.['data-testid'] === 'agysub-embedded-empty-show-all')[0];
    assert.ok(showAllBtn);
    showAllBtn.props.onClick();
    assert.deepEqual(scopeChanges, ['all']);
  } finally {
    unmount();
  }
});

test('3b. This conversation also lists what runs in the others, and opening one keeps the list here', () => {
  _resetEmbeddedSweepMemoryForTest();
  const row = (sessionId, conversationId, x = {}) => ({ sessionId, conversationId, hostKind: 'codex', backend: 'agy', title: sessionId,
    status: 'completed', latestRunStatus: 'completed', latestRunId: 'run_' + sessionId, updatedAt: 1000, ...x });
  const running = { status: 'running', latestRunStatus: 'running', hasActiveRun: true };
  const store = makeMockStore([row('own', 'conv_a'), row('busy', 'conv_b', running), row('done', 'conv_b')]);
  const { R, settle, unmount } = makeReactHarness();
  try {
    const adapter = { web: true, embedded: true, currentConversationId: () => 'conv_a' };
    const { SubagentWorkspaceView } = createWorkspaceView({ UI: makeMockUI(R), Widgets: {}, store, adapter });
    const selected = [];
    const props = { visible: true, conversationId: 'conv_a', embeddedScope: 'session', embeddedBound: true, embeddedHostKind: 'codex',
      onSelectionChange: id => selected.push(id) };
    const groups = tree => findNodes(tree, n => n.props?.className === 'asub-ws-side-group').map(textOf);
    const rows = tree => findNodes(tree, n => n.props?.className === 'asub-ov-row');
    let tree = settle(SubagentWorkspaceView, props);
    assert.match(groups(tree)[0], /^其他对话 \(1\)busy/);
    assert.equal(rows(tree).length, 2, 'finished sessions of other conversations stay out');
    rows(tree).find(n => /busy/.test(textOf(n))).props.onClick();
    settle(SubagentWorkspaceView, props);
    assert.equal(selected.at(-1), 'busy', 'the scope does not close it again');
    // It stays open after it has finished and left the list.
    store.state.sessions = [row('own', 'conv_a')];
    settle(SubagentWorkspaceView, props);
    assert.equal(selected.at(-1), 'busy');
    // Another conversation is another list.
    settle(SubagentWorkspaceView, { ...props, conversationId: 'conv_c' });
    assert.equal(selected.at(-1), '');
  } finally {
    unmount();
  }
});

test('4. Embedded sidebar reversible single-broom sweep protects active/cancel_unconfirmed/intervention rows, resurfaces new progress, and toggles history in-place', () => {
  _resetEmbeddedSweepMemoryForTest();
  // Pure protection rules
  assert.equal(isEmbeddedSweepableRow({ sessionId: '1', status: 'completed', updatedAt: 100 }), true);
  assert.equal(isEmbeddedSweepableRow({ sessionId: '2', status: 'running', updatedAt: 100 }), false);
  assert.equal(isEmbeddedSweepableRow({ sessionId: '3', latestRunStatus: 'queued', updatedAt: 100 }), false);
  assert.equal(isEmbeddedSweepableRow({ sessionId: '4', latestRunStatus: 'cancel_unconfirmed', updatedAt: 100 }), false);
  assert.equal(isEmbeddedSweepableRow({ sessionId: '5', status: 'input_required', updatedAt: 100 }), true);
  assert.equal(isEmbeddedSweepableRow({ sessionId: '5b', status: 'waiting_approval', updatedAt: 100 }), false);
  assert.equal(isEmbeddedSweepableRow({ sessionId: '6', status: 'completed', hasActiveRun: true, updatedAt: 100 }), false);
  assert.equal(isEmbeddedSweptRow({ sessionId: '1', status: 'completed', updatedAt: 100 }, 100), true);
  assert.equal(isEmbeddedSweptRow({ sessionId: '1', status: 'completed', updatedAt: 101 }, 100), false);

  const sessions = [
    { sessionId: 'done_1', conversationId: 'conv_1', hostKind: 'claude', backend: 'codex', title: 'Finished One', status: 'completed', updatedAt: 1000 },
    { sessionId: 'run_1', conversationId: 'conv_1', hostKind: 'claude', backend: 'codex', title: 'Running One', status: 'running', latestRunStatus: 'running', updatedAt: 900 },
    { sessionId: 'cu_1', conversationId: 'conv_1', hostKind: 'claude', backend: 'codex', title: 'Cancel Unconfirmed', status: 'cancel_unconfirmed', latestRunStatus: 'cancel_unconfirmed', updatedAt: 950 },
    { sessionId: 'need_1', conversationId: 'conv_1', hostKind: 'claude', backend: 'codex', title: 'Needs Approval', status: 'running', latestStatusPhase: 'waiting_approval', updatedAt: 960 }
  ];
  const store = makeMockStore(sessions);
  const { R, settle, unmount } = makeReactHarness();
  try {
    const UI = makeMockUI(R);
    const adapter = { web: true, embedded: true, currentConversationId: () => 'conv_1' };
    const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets: {}, store, adapter });
    const props = {
      visible: true,
      conversationId: 'conv_1',
      embeddedScope: 'session',
      embeddedBound: true,
      embeddedHostKind: 'claude'
    };

    let tree = settle(SubagentWorkspaceView, props);
    let sweepBtn = findNodes(tree, n => n.props?.['data-testid'] === 'agysub-embedded-sweep')[0];
    assert.ok(sweepBtn);
    assert.equal(sweepBtn.props.title, undefined);
    assert.equal(sweepBtn.props['aria-label'], '收起所有已结束的会话');
    assert.equal(typeof sweepBtn.props.onPointerEnter, 'function');
    assert.equal(textOf(findNodes(sweepBtn, n => n.props?.className === 'asub-hover-tip')[0]), '收起所有已结束的会话，不会删除');

    // The panel only lists this host, so rows skip the host name and show when the work ended instead.
    const metas = findNodes(tree, n => n.props?.className === 'asub-hist-meta').map(textOf);
    assert.ok(metas.length && metas.every(t => !t.includes('Claude')), metas.join(' | '));
    assert.ok(findNodes(tree, n => n.props?.className === 'asub-hist-time').length >= 1);
    // The broom belongs to the finished group's own heading.
    const head = findNodes(tree, n => n.props?.className === 'asub-ws-side-head' && textOf(n).includes('已结束'))[0];
    assert.equal(findNodes(head, n => n.props?.['data-testid'] === 'agysub-embedded-sweep').length, 1);

    // Click broom: Finished One is swept; Running, Cancel Unconfirmed, Needs Approval stay visible
    sweepBtn.props.onClick();
    tree = settle(SubagentWorkspaceView, props);
    let rows = findNodes(tree, n => n.props?.className === 'asub-ov-row').map(textOf);
    assert.equal(rows.length, 3);
    assert.ok(!rows.some(t => t.includes('Finished One')));
    assert.ok(rows.some(t => t.includes('Running One')));
    assert.ok(rows.some(t => t.includes('Cancel Unconfirmed')));
    assert.ok(rows.some(t => t.includes('Needs Approval')));
    // The heading stays, with the switch next to it.
    const swept = findNodes(tree, n => n.props?.className === 'asub-ws-side-head' && textOf(n).includes('已结束'))[0];
    assert.equal(textOf(swept), '已结束 (1)显示历史');

    // Toggle '显示历史' -> Finished One expands in-place and button label becomes '收起'
    let histToggle = findNodes(tree, n => n.props?.['data-testid'] === 'agysub-embedded-history-toggle')[0];
    const finishedGroup = tree => findNodes(tree, n => n.props?.className === 'asub-ws-side-group' && textOf(n).startsWith('已结束'))[0];
    assert.equal(finishedGroup(tree).props.key, '已结束');
    assert.equal(finishedGroup(tree).props.role, 'group');
    assert.equal(finishedGroup(tree).props['aria-label'], '已结束 (1)');
    assert.ok(histToggle);
    assert.equal(textOf(histToggle), '显示历史');
    histToggle.props.onClick();
    tree = settle(SubagentWorkspaceView, props);
    rows = findNodes(tree, n => n.props?.className === 'asub-ov-row').map(textOf);
    assert.equal(rows.length, 4);
    assert.ok(rows.some(t => t.includes('Finished One')));
    histToggle = findNodes(tree, n => n.props?.['data-testid'] === 'agysub-embedded-history-toggle')[0];
    assert.equal(textOf(histToggle), '收起');
    assert.equal(finishedGroup(tree).props.key, '已结束');
    assert.equal(finishedGroup(tree).props['aria-label'], '已结束 (1)');
    assert.equal(findNodes(tree, n => n.props?.['data-testid'] === 'agysub-embedded-sweep').length, 0, 'nothing left to clear');

    // Collapse again, then simulate new progress (updatedAt > 1000) -> auto resurfaces
    histToggle.props.onClick();
    tree = settle(SubagentWorkspaceView, props);
    assert.equal(findNodes(tree, n => n.props?.className === 'asub-ov-row').length, 3);

    store.state.sessions = sessions.map(s => (s.sessionId === 'done_1' ? { ...s, updatedAt: 2000 } : s));
    tree = settle(SubagentWorkspaceView, props);
    rows = findNodes(tree, n => n.props?.className === 'asub-ov-row').map(textOf);
    assert.equal(rows.length, 4);
    assert.ok(rows.some(t => t.includes('Finished One')));
  } finally {
    unmount();
  }
});

test('5. Narrow 440px header uses 2-row layout, never truncates Codex -> Antigravity CLI, and UI files obey safety redlines', () => {
  // CSS assertions for 440px two-row header and non-truncating host/exec
  assert.match(NATIVE_STYLES, /@container\s+asub-ws\s*\(max-width:\s*440px\)/);
  assert.match(NATIVE_STYLES, /\.asub-ws\[data-narrow="true"\]:has\(\.asub-ws-header\[data-has-origin="true"\]\)\{--asub-ws-head-h:66px\}/);
  assert.match(NATIVE_STYLES, /\.asub-ws-header\[data-has-origin="true"\]\s*\.asub-ws-head-origin\{[^}]*order:3[^}]*flex:1 0 100%/);
  assert.match(NATIVE_STYLES, /\.asub-ws-header\s+\.asub-hist-host,\.asub-ws-header\s+\.asub-hist-exec\{flex:none;overflow:visible;text-overflow:clip\}/);

  // Render assertion: header renders data-has-origin="true" and dedicated agysub-ws-head-origin with full Codex -> Antigravity CLI
  const sessions = [
    { sessionId: 's_narrow', conversationId: 'conv_n', hostKind: 'codex', backend: 'agy', title: 'Very Long Subagent Title For Narrow Header', status: 'completed', updatedAt: 1000 }
  ];
  const store = makeMockStore(sessions);
  const { R, settle, unmount } = makeReactHarness();
  try {
    const UI = makeMockUI(R);
    const adapter = { web: true, embedded: true, currentConversationId: () => 'conv_n' };
    const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets: {}, store, adapter });
    const tree = settle(SubagentWorkspaceView, {
      visible: true,
      initialSessionId: 's_narrow',
      conversationId: 'conv_n',
      embeddedScope: 'session',
      embeddedBound: true,
      embeddedHostKind: 'codex'
    });
    const header = findNodes(tree, n => n.props?.['data-testid'] === 'agysub-ws-header')[0];
    assert.ok(header);
    assert.equal(header.props['data-has-origin'], 'true');
    const originWrap = findNodes(header, n => n.props?.['data-testid'] === 'agysub-ws-head-origin')[0];
    assert.ok(originWrap, 'dedicated origin row wrapper should render in header');
    assert.equal(textOf(originWrap), 'Codex→Antigravity CLI');
  } finally {
    unmount();
  }

  // Web styles assertions
  const webCss = readFileSync(resolve(ROOT, 'src/ui/web/styles.css'), 'utf8');
  assert.match(webCss, /html\[data-surface="console"\]\{[^}]*overflow:hidden/);
  assert.doesNotMatch(webCss, /zoom\s*:\s*0\.9/);
  assert.match(webCss, /html\[data-surface="console"\] #app\{height:100dvh\}/);
  assert.match(webCss, /#app\[data-sizing="flexible"\]/);
  assert.match(webCss, /#app\[data-sizing="fixed"\]/);
  assert.match(webCss, /#app\[data-compact-height="true"\]/);
  assert.match(webCss, /\.asub-embedded-scope/);

  // Redline check across all modified UI files
  const uiFiles = [
    'src/ui/web/panel.mjs',
    'src/ui/web/browser.mjs',
    'src/ui/web/main.mjs',
    'src/ui/web/styles.css',
    'src/ui/native/components/workspace.mjs',
    'src/ui/native/components/workspace-sidebar.mjs',
    'src/ui/native/components/workspace-header.mjs',
    'src/ui/native/styles.mjs'
  ];
  for (const rel of uiFiles) {
    const src = readFileSync(resolve(ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /\binnerHTML\b/, `${rel} must not use innerHTML`);
    assert.doesNotMatch(src, /\bdangerouslySetInnerHTML\b/, `${rel} must not use dangerouslySetInnerHTML`);
    assert.doesNotMatch(src, /\b(?:window|globalThis)\.confirm\b/, `${rel} must not use confirm()`);
    assert.doesNotMatch(src, /backdrop-filter/i, `${rel} must not use backdrop-filter`);
    assert.doesNotMatch(src, /from\s+['"]node:/, `${rel} must not import node:*`);
  }
});

test('the workspace opens on the session list, and the home signal returns to it', async () => {
  const sessions = [
    { sessionId: 'a', conversationId: 'c', hostKind: 'claude', backend: 'codex', title: 'First', status: 'completed', updatedAt: 1000 },
    { sessionId: 'b', conversationId: 'c', hostKind: 'claude', backend: 'codex', title: 'Second', status: 'completed', updatedAt: 900 }
  ];
  for (const adapter of [
    { web: true, embedded: true, currentConversationId: () => 'c' },
    { web: true, currentConversationId: () => '' },
    { currentConversationId: () => '' }
  ]) {
    const store = makeMockStore(sessions);
    const { R, settle, unmount } = makeReactHarness();
    try {
      const { SubagentWorkspaceView } = createWorkspaceView({ UI: makeMockUI(R), Widgets: {}, store, adapter });
      const props = { visible: true, mode: 'fullscreen', homeSignal: 0 };
      const at = tree => findNodes(tree, n => n.props?.className === 'asub-ws')[0].props['data-home'];
      const rows = tree => findNodes(tree, n => n.props?.className === 'asub-ov-row');
      let tree = settle(SubagentWorkspaceView, props);
      assert.equal(at(tree), 'list');
      assert.equal(rows(tree).length, 2);
      assert.equal(findNodes(tree, n => n.props?.className === 'asub-ws-main').length, 0);
      rows(tree)[1].props.onClick();
      tree = settle(SubagentWorkspaceView, props);
      assert.equal(at(tree), undefined);
      assert.equal(findNodes(tree, n => n.props?.className === 'asub-ws-main').length, 1);
      tree = settle(SubagentWorkspaceView, { ...props, homeSignal: 1 });
      assert.equal(at(tree), 'list');
      // An explicit target still opens directly.
      tree = settle(SubagentWorkspaceView, { ...props, homeSignal: 1, initialSessionId: 'b' });
      assert.equal(at(tree), undefined);
    } finally { unmount(); }
  }
});

test('in the narrow host panel an open session is headed by its list row, with the panel buttons in its menu', t => {
  const width = Object.getOwnPropertyDescriptor(globalThis, 'innerWidth');
  globalThis.innerWidth = 300;
  t.after(() => { if (width) Object.defineProperty(globalThis, 'innerWidth', width); else delete globalThis.innerWidth; });
  const sessions = [{ sessionId: 'a', conversationId: 'c', hostKind: 'claude', backend: 'codex', title: 'First', status: 'interrupted',
    latestRunStatus: 'interrupted', updatedAt: 1000 }];
  const store = makeMockStore(sessions);
  const { R, settle, unmount } = makeReactHarness();
  try {
    const { SubagentWorkspaceView } = createWorkspaceView({ UI: makeMockUI(R), Widgets: {}, store,
      adapter: { web: true, embedded: true, currentConversationId: () => 'c' } });
    const called = [];
    const props = { visible: true, mode: 'fullscreen', initialSessionId: '', panelActions: [{ id: 'web', label: '在网页版打开', onClick: () => called.push('web') }] };
    const byId = (tree, id) => findNodes(tree, n => n.props?.['data-testid'] === id)[0];
    const lines = tree => findNodes(tree, n => n.props?.className === 'asub-ov-row-copy asub-hist-copy').map(textOf);
    let tree = settle(SubagentWorkspaceView, props);
    const row = lines(tree)[0];
    findNodes(tree, n => n.props?.className === 'asub-ov-row')[0].props.onClick();
    tree = settle(SubagentWorkspaceView, props);
    const head = byId(tree, 'agysub-ws-header');
    assert.equal(findNodes(tree, n => n.props?.['data-panel-head']).length, 1);
    assert.deepEqual(lines(head), [row], 'the same line as in the list');
    assert.ok(byId(tree, 'agysub-ws-back'));
    byId(head, 'agysub-ws-more').props.onClick();
    tree = settle(SubagentWorkspaceView, props);
    assert.ok(byId(tree, 'agysub-ws-more-diagnostics') && byId(tree, 'agysub-ws-more-fork'));
    byId(tree, 'agysub-ws-more-web').props.onClick();
    assert.deepEqual(called, ['web']);
    byId(tree, 'agysub-ws-back').props.onClick();
    tree = settle(SubagentWorkspaceView, props);
    assert.equal(byId(tree, 'agysub-ws-header'), undefined);
  } finally { unmount(); }
});

test('the host panel folds the search field away, and folding it ends the search', () => {
  const base = { conversationId: 'c', hostKind: 'claude', backend: 'codex', status: 'completed' };
  const store = makeMockStore([{ ...base, sessionId: 'a', title: 'First', updatedAt: 1000 }, { ...base, sessionId: 'b', title: 'Second', updatedAt: 900 }]);
  const { R, settle, unmount } = makeReactHarness();
  try {
    const { SubagentWorkspaceView } = createWorkspaceView({ UI: makeMockUI(R), Widgets: {}, store, adapter: { web: true, embedded: true, currentConversationId: () => 'c' } });
    const asked = [];
    const view = searchOpen => settle(SubagentWorkspaceView, { visible: true, mode: 'fullscreen', searchOpen, onSearchOpen: v => asked.push(v) });
    const field = tree => findNodes(tree, n => n.props?.className === 'asub-search')[0];
    const input = tree => findNodes(tree, n => n.props?.['aria-label'] === '筛选会话')[0];
    assert.equal(field(view(false)).props.hidden, true);
    assert.equal(field(view(true)).props.hidden, undefined);
    input(view(true)).props.onChange({ target: { value: 'First' } });
    assert.equal(input(view(true)).props.value, 'First');
    input(view(true)).props.onKeyDown({ key: 'Escape', preventDefault() {} });
    assert.deepEqual([input(view(true)).props.value, asked], ['', []], 'the first Escape clears');
    input(view(true)).props.onKeyDown({ key: 'Escape', preventDefault() {} });
    assert.deepEqual(asked, [false], 'the second one folds');
    input(view(true)).props.onChange({ target: { value: 'First' } });
    view(false);
    assert.equal(input(view(false)).props.value, '');
    assert.equal(field(view(undefined)).props.hidden, undefined, 'elsewhere it always shows');
  } finally { unmount(); }
});

test('the panel offers more sessions only when the next page can show some', async () => {
  const now = 1_000_000;
  const row = i => ({ sessionId: `s${i}`, conversationId: 'conv_1', hostKind: 'claude', backend: 'codex', title: `Row ${i}`, status: 'completed', updatedAt: now - i });
  const sessions = Array.from({ length: 60 }, (_, i) => row(i));
  const more = async (cutoff, history) => {
    _resetEmbeddedSweepMemoryForTest();
    const store = makeMockStore(sessions);
    store.request = async () => ({ sessions, nextCursor: 'next' });
    const { R, settle, unmount } = makeReactHarness();
    try {
      writeEmbeddedSweepCutoff('claude:session:conv_1', cutoff);
      const adapter = { web: true, embedded: true, currentConversationId: () => 'conv_1' };
      const { SubagentWorkspaceView } = createWorkspaceView({ UI: makeMockUI(R), Widgets: {}, store, adapter });
      const props = { visible: true, conversationId: 'conv_1', embeddedScope: 'session', embeddedBound: true, embeddedHostKind: 'claude' };
      const view = async () => {
        settle(SubagentWorkspaceView, props);
        await new Promise(resolve => setTimeout(resolve, 250));
        return settle(SubagentWorkspaceView, props);
      };
      let tree = await view();
      if (history) {
        findNodes(tree, n => n.props?.['data-testid'] === 'agysub-embedded-history-toggle')[0].props.onClick();
        tree = await view();
      }
      return findNodes(tree, n => n.props?.className === 'asub-ov-more').map(textOf);
    } finally { unmount(); }
  };
  assert.deepEqual(await more(0), ['加载更多会话'], 'nothing put away');
  assert.deepEqual(await more(now - 9), [], 'everything older is put away');
  assert.deepEqual(await more(now - 9, true), ['加载更多会话'], 'the history is open');
  assert.deepEqual(await more(now - 500), ['加载更多会话'], 'the page ends before the put-away rows');
});

test('folding the history away drops the pages loaded beyond the first, and the count is of all finished sessions', async () => {
  _resetEmbeddedSweepMemoryForTest();
  const now = Date.now();
  const all = Array.from({ length: 130 }, (_, i) => ({ sessionId: `s${i}`, conversationId: 'conv_1', hostKind: 'claude', backend: 'codex',
    title: `Row ${i}`, status: i === 1 ? 'paused_quota' : 'completed', latestRunId: `r${i}`, updatedAt: now - i }));
  const store = makeMockStore(all.slice(0, 50));
  const asked = [];
  store.request = async (_method, { cursor }) => {
    asked.push(cursor);
    const at = Number(cursor || 0);
    return { sessions: all.slice(at, at + 60), nextCursor: at + 60 < 130 ? String(at + 60) : null, ...(!cursor && { total: 130 }) };
  };
  const { R, settle, unmount } = makeReactHarness();
  try {
    writeEmbeddedSweepCutoff('claude:session:conv_1', now - 5);
    const adapter = { web: true, embedded: true, currentConversationId: () => 'conv_1' };
    const { SubagentWorkspaceView } = createWorkspaceView({ UI: makeMockUI(R), Widgets: {}, store, adapter });
    const props = { visible: true, conversationId: 'conv_1', embeddedScope: 'session', embeddedBound: true, embeddedHostKind: 'claude' };
    const view = async () => {
      settle(SubagentWorkspaceView, props);
      await new Promise(resolve => setTimeout(resolve, 60));
      return settle(SubagentWorkspaceView, props);
    };
    const one = (tree, test) => findNodes(tree, test)[0];
    const toggle = tree => one(tree, n => n.props?.['data-testid'] === 'agysub-embedded-history-toggle');
    const more = tree => one(tree, n => n.props?.className === 'asub-ov-more');
    const rows = tree => findNodes(tree, n => n.props?.className === 'asub-ov-row').length;
    const finished = tree => findNodes(tree, n => n.props?.className === 'asub-ov-group-head').map(textOf).find(text => text.startsWith('已结束'));
    assert.equal(finished(settle(SubagentWorkspaceView, props)), '已结束', 'no number before the total is known');
    let tree = await view();
    assert.deepEqual([rows(tree), finished(tree)], [5, '已结束 (129)']);
    assert.equal(toggle(tree).props.title, '显示收起的 125 个历史会话');
    for (let round = 0; round < 2; round++) {
      toggle(tree).props.onClick();
      tree = await view();
      assert.deepEqual([rows(tree), finished(tree)], [60, '已结束 (129)'], 'it opens with the first page');
      more(tree).props.onClick();
      tree = await view();
      assert.deepEqual([rows(tree), finished(tree)], [120, '已结束 (129)']);
      toggle(tree).props.onClick();
      tree = await view();
      assert.deepEqual([rows(tree), finished(tree)], [5, '已结束 (129)']);
    }
    // Everything loaded: the count does not change.
    toggle(tree).props.onClick();
    tree = await view();
    more(tree).props.onClick();
    tree = await view();
    more(tree).props.onClick();
    tree = await view();
    assert.deepEqual([rows(tree), finished(tree), more(tree)], [130, '已结束 (129)', undefined]);
    assert.deepEqual(asked, ['', '60', '60', '60', '120'], 'folding away asks for nothing');
    // The same after a look at the other list.
    props.embeddedScope = 'all';
    await view();
    props.embeddedScope = 'session';
    tree = await view();
    toggle(tree).props.onClick();
    tree = await view();
    assert.deepEqual([rows(tree), finished(tree)], [60, '已结束 (129)']);
  } finally { unmount(); }
});

test('the panel broom on the attention group hides those sessions here until they run again', async () => {
  _resetEmbeddedSweepMemoryForTest();
  const now = Date.now();
  const base = { conversationId: 'conv_1', hostKind: 'claude', backend: 'agy' };
  const sessions = [
    { ...base, sessionId: 'q1', title: 'Quota One', status: 'paused_quota', latestRunId: 'r1', updatedAt: now - 1000 },
    { ...base, sessionId: 'd1', title: 'Done One', status: 'completed', latestRunId: 'r2', updatedAt: now }
  ];
  const store = makeMockStore(sessions);
  const { R, settle, unmount } = makeReactHarness();
  try {
    const UI = makeMockUI(R);
    const adapter = { web: true, embedded: true, readOnly: true, currentConversationId: () => 'conv_1' };
    const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets: {}, store, adapter });
    const props = { visible: true, conversationId: 'conv_1', embeddedScope: 'session', embeddedBound: true, embeddedHostKind: 'claude' };
    const heads = tree => findNodes(tree, n => n.props?.className === 'asub-ov-group-head').map(textOf).filter(t => t.trim());
    const button = (tree, id) => findNodes(tree, n => n.props?.['data-testid'] === id)[0];
    let tree = settle(SubagentWorkspaceView, props);
    // The finished broom leaves the attention group alone.
    button(tree, 'agysub-embedded-sweep').props.onClick();
    tree = settle(SubagentWorkspaceView, props);
    assert.deepEqual(heads(tree), ['需处理 (1)', '已结束 (1)']);
    const broom = button(tree, 'agysub-ws-dismiss-attention');
    assert.equal(broom.props.title, undefined);
    assert.equal(broom.props['aria-label'], '清理需处理的 1 个会话');
    assert.equal(typeof broom.props.onPointerEnter, 'function');
    assert.equal(textOf(findNodes(broom, n => n.props?.className === 'asub-hover-tip')[0]),
      '收起这 1 个需处理的会话。不会删除，之后有新的运行才会再提醒');
    broom.props.onClick();
    tree = settle(SubagentWorkspaceView, props);
    assert.deepEqual(heads(tree), ['已结束 (2)']);
    button(tree, 'agysub-embedded-history-toggle').props.onClick();
    tree = settle(SubagentWorkspaceView, props);
    assert.deepEqual(heads(tree), ['已结束 (2)']);
  } finally { unmount?.(); _resetEmbeddedSweepMemoryForTest(); }
});

test('compact-height rules override embedded bar and panel-head heights', () => {
  const stylesCss = readFileSync(resolve(ROOT, 'src/ui/web/styles.css'), 'utf8');
  const historyCss = readFileSync(resolve(ROOT, 'src/ui/web/history.css'), 'utf8');

  const embeddedBarIdx = stylesCss.indexOf('#app .bar[data-embedded=true]{');
  const compactEmbeddedBarRe = /#app\[data-compact-height="true"\]\s+\.bar\[data-embedded=true\]\{[^}]*min-height:\s*38px/;
  const compactBarMatch = stylesCss.match(compactEmbeddedBarRe);
  assert.ok(embeddedBarIdx >= 0 && compactBarMatch, 'compact-height rule for embedded .bar must exist');
  assert.ok(compactBarMatch.index > embeddedBarIdx, 'compact-height rule must appear after base embedded .bar rule');

  const panelHeadIdx = historyCss.indexOf('#app .asub-ws[data-panel-head]{');
  const compactPanelHeadRe = /#app\[data-compact-height="true"\]\s+\.asub-ws\[data-panel-head\]\{[^}]*--asub-ws-head-h:\s*38px/;
  const compactHeadMatch = historyCss.match(compactPanelHeadRe);
  assert.ok(panelHeadIdx >= 0 && compactHeadMatch, 'compact-height rule for data-panel-head must exist');
  assert.ok(compactHeadMatch.index > panelHeadIdx, 'compact-height rule must appear after base data-panel-head rule');
});

test('embedded Workbench resets detail and compose on host conversation switch (including to unbound) without disrupting initial bind or reconnect', async t => {
  const { registerHooks } = await import('node:module');
  const { createMiniReact, findAll } = await import('./gemini-settings-harness.mjs');
  const { createRpcStore, useStoreSlices } = await import('../src/ui/native/rpc-store.mjs');

  const replace = (key, value) => {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  };

  const { R, expand, flushEffects } = createMiniReact();
  const store = createRpcStore();
  store.state.status = { supportedMethods: ['runs.start'] };
  store.loadStatus = async () => store.state.status;
  store.loadSettings = async () => ({});
  t.after(() => store.dispose());

  const storageData = new Map([
    ['agysub:embedded-scope-v1', JSON.stringify({ 'claude:conv_b': 'all' })]
  ]);
  replace('localStorage', {
    getItem: k => storageData.get(k) ?? null,
    setItem: (k, v) => storageData.set(k, String(v)),
    removeItem: k => storageData.delete(k)
  });
  replace('window', { navigator: { languages: ['zh-CN'] }, addEventListener() {} });
  replace('document', { getElementById: () => ({}), documentElement: { setAttribute() {} }, activeElement: null, querySelector: () => null });
  replace('location', new URL('http://localhost/embed'));

  let currentBinding = { hostKind: 'claude', hostConversationId: '', bound: false, ready: false };
  const bindingListeners = new Set();
  const emitBinding = next => {
    currentBinding = next;
    for (const fn of bindingListeners) fn(next);
  };
  let subCallbacks = null;
  let rootTree = null;
  const createElement = (type, ...args) => R.createElement(
    typeof type === 'function' && type.name !== 'Workbench' ? type.name : type, ...args);
  replace('__embSwitch', {
    R, createElement, store,
    render: tree => { rootTree = tree; },
    slices: (react, s, keys) => useStoreSlices(react, s, keys),
    getBinding: () => currentBinding,
    subBinding: fn => { bindingListeners.add(fn); return () => bindingListeners.delete(fn); },
    subscribe: cbs => { subCallbacks = cbs; return () => {}; }
  });

  const mocks = {
    react: 'export default f.R; export const createElement=f.createElement;',
    'react-dom/client': 'export const createRoot=()=>f;',
    '../native/rpc-store.mjs': 'export const createRpcStore=()=>f.store, useStoreSlices=f.slices;',
    './browser.mjs': 'export const embedded=true,connect=async()=>({ok:true}),currentId=()=>"",pickDirectory=null,subscribe=f.subscribe,send=async()=>({}),expand=async()=>{},openSettings=async()=>false,canOpenSettings=()=>false,subscribeHostBinding=f.subBinding,getHostBinding=f.getBinding,applyHostBindingHint=()=>{};'
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (!context.parentURL?.includes('/web/main.mjs?embSwitch=') || !Object.hasOwn(mocks, specifier)) return next(specifier, context);
      return { url: 'data:text/javascript,' + encodeURIComponent('const f=globalThis.__embSwitch;' + mocks[specifier]), shortCircuit: true };
    }
  });
  try { await import('../src/ui/web/main.mjs?embSwitch=' + Date.now()); }
  finally { hooks.deregister(); }

  const render = () => { const tree = expand(rootTree); flushEffects(); return expand(rootTree); };
  const wsProps = () => findAll(render(), n => n.type === 'SubagentWorkspaceView')[0].props;
  const dialogNode = () => findAll(render(), n => n.type === 'NewRunDialog')[0];

  render();
  subCallbacks.onListAccess(true);
  // Open a session and start composing while binding is still initially empty
  wsProps().onSelectionChange('s_init');
  const navBtn = () => findAll(render(), n => n.type === 'button' && textOf(n) === '新建')[0];
  navBtn().props.onClick();
  const homeAfterCreate = wsProps().homeSignal;
  assert.ok(wsProps().renderHome, 'creating should be open');

  // 1) Initial empty -> conv_a must NOT jump away or close composer
  emitBinding({ hostKind: 'claude', hostConversationId: 'conv_a', bound: true, ready: true });
  assert.equal(wsProps().homeSignal, homeAfterCreate, 'initial bind must not bump homeSignal');
  assert.ok(wsProps().renderHome, 'initial bind must not close composer');
  assert.equal(wsProps().renderHome({}).props.draftKey, 'conv_a');

  // 2) Same conversation reconnect must NOT jump away or close composer
  emitBinding({ hostKind: 'claude', hostConversationId: 'conv_a', bound: true, ready: true });
  assert.equal(wsProps().homeSignal, homeAfterCreate);
  assert.ok(wsProps().renderHome);

  const submit = wsProps().renderHome({}).props.submission;
  store.request = async () => { throw Object.assign(Error('lost'), { code: 'outcome-unknown' }); };
  await assert.rejects(submit({ prompt: 'private_a', backend: 'codex' }));
  const recovery = () => findAll(render(), n => n.type === 'button' && textOf(n).includes('private_a'))[0];
  assert.ok(recovery());

  // Select session s_a1 and open prepared dialog in conv_a
  wsProps().onSelectionChange('s_a1');
  wsProps().onOpenNewRunDraft({ prompt: 'from a', backend: 'codex' });
  assert.equal(wsProps().initialSessionId, 's_a1');
  assert.ok(dialogNode(), 'NewRunDialog should be open');

  // 3) Switch conv_a -> conv_b (whose remembered scope is 'all') must clear selection, bump homeSignal, close composer & dialog
  const beforeSwitchB = wsProps().homeSignal;
  emitBinding({ hostKind: 'claude', hostConversationId: 'conv_b', bound: true, ready: true });
  assert.equal(wsProps().initialSessionId, '');
  assert.equal(wsProps().homeSignal, beforeSwitchB + 1);
  assert.equal(wsProps().renderHome, null);
  assert.equal(dialogNode(), undefined);

  assert.equal(recovery(), undefined, 'all sessions in B must not expose drafts from A');

  // 4) Switch conv_b -> unbound ('') must also clear selection, bump homeSignal, close composer
  wsProps().onSelectionChange('s_b1');
  navBtn().props.onClick();
  const beforeSwitchEmpty = wsProps().homeSignal;
  emitBinding({ hostKind: 'claude', hostConversationId: '', bound: false, ready: true });
  assert.equal(wsProps().initialSessionId, '');
  assert.equal(wsProps().homeSignal, beforeSwitchEmpty + 1);
  assert.equal(wsProps().renderHome, null);

  // 5) Switch unbound ('') -> conv_c (after already having had a bound conversation) must also reset cleanly
  wsProps().onSelectionChange('s_u1');
  const beforeSwitchC = wsProps().homeSignal;
  emitBinding({ hostKind: 'claude', hostConversationId: 'conv_c', bound: true, ready: true });
  assert.equal(wsProps().initialSessionId, '');
  assert.equal(wsProps().homeSignal, beforeSwitchC + 1);
  assert.equal(recovery(), undefined);
  emitBinding({ hostKind: 'claude', hostConversationId: 'conv_a', bound: true, ready: true });
  recovery().props.onClick();
  assert.ok(dialogNode(), 'returning to A restores the prepared draft');
});

test('embedded write capabilities wait for status while legacy reads still work', async t => {
  const { createRpcStore } = await import('../src/ui/native/rpc-store.mjs');
  const store = createRpcStore();
  t.after(() => store.dispose());
  store.hostScoped = true;
  for (const method of ['runs.start', 'sessions.archive', 'runs.steer', 'runs.queue.promote', 'worktree.apply', 'quota.resume']) {
    assert.equal(store.supportsMethod(method), false, method);
  }
  assert.equal(store.supportsMethod('sessions.list'), true);
  store.state.status = { supportedMethods: ['runs.start'] };
  assert.equal(store.supportsMethod('runs.start'), true);
  assert.equal(store.supportsMethod('sessions.archive'), false);
});

test('the embedded answer card appears only once runs.start is confirmed', async t => {
  const { createRpcStore } = await import('../src/ui/native/rpc-store.mjs');
  const rpc = createRpcStore();
  t.after(() => rpc.dispose());
  const session = { sessionId: 's', backend: 'codex', backendSessionId: 'thread', conversationId: 'a',
    status: 'input_required', latestRunStatus: 'input_required', latestRunId: 'r', updatedAt: 100 };
  const store = makeMockStore([session]);
  store.hostScoped = true;
  store.supportsMethod = rpc.supportsMethod;
  const detail = { session, runs: [{ runId: 'r', status: 'input_required', finalText: '请选择目录' }] };
  store.state.details.set('s', detail);
  store.loadSessionDetail = async () => detail;
  store.loadRunEvents = async () => [];
  const { R, settle, unmount } = makeReactHarness();
  t.after(unmount);
  const { SubagentWorkspaceView } = createWorkspaceView({ UI: makeMockUI(R), Widgets: {}, store,
    adapter: { web: true, embedded: true, currentConversationId: () => 'a' } });
  const props = { visible: true, initialSessionId: 's', mode: 'fullscreen' };
  const card = () => findNodes(settle(SubagentWorkspaceView, props), n => n.type?.name === 'BlockerQuestionCard')[0];
  assert.equal(card(), undefined);
  rpc.state.status = { supportedMethods: ['runs.start'] };
  const answer = card();
  assert.ok(answer);
  const form = answer.type(answer.props);
  assert.equal(findNodes(form, n => n.props?.['data-testid'] === 'agysub-blocker-submit')[0].props.disabled, false);
});
