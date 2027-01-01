import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createHostAdapter } from '../src/ui/native/host-adapter.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { useHistory } from '../src/ui/native/history.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';

function createHookHarness({ runEffects = false } = {}) {
  let slots = [];
  let idx = 0;
  let pending = new Map();
  const useEffect = (fn, deps) => {
    const i = idx++;
    if (!runEffects) return;
    const prev = slots[i];
    if (deps && prev?.deps && deps.every((v, j) => Object.is(v, prev.deps[j]))) return;
    pending.set(i, () => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; });
  };
  const R = {
    Fragment: 'Fragment',
    useSyncExternalStore: () => 0,
    useState(init) {
      const i = idx++;
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init;
      return [slots[i], v => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }];
    },
    useRef(v) { const i = idx++; if (!(i in slots)) slots[i] = { current: v }; return slots[i]; },
    useMemo(fn) { idx++; return fn(); },
    useEffect,
    useLayoutEffect: useEffect,
    memo(component) { const eager = props => component(props); eager.harnessMemo = true; return eager; },
    createElement: (type, props, ...children) => (typeof type === 'function' && type.harnessMemo
      ? type({ ...(props || {}), ...(children.length ? { children: children.flat(Infinity) } : {}) })
      : { type, props: props || {}, children: children.flat(Infinity) }),
    cloneElement: (el, props) => ({ ...el, props: { ...(el?.props || {}), ...(props || {}) } }),
    Component: class {}
  };
  return {
    R,
    render(fn, props) { idx = 0; return fn(props || {}); },
    flush() { const p = [...pending.values()]; pending = new Map(); p.forEach(f => f()); },
    unmount() { pending = new Map(); slots.forEach((s, i) => { if (s && typeof s.cleanup === 'function') { s.cleanup(); slots[i] = undefined; } }); }
  };
}

const findAll = (node, pred, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach(n => findAll(n, pred, out)); return out; }
  if (pred(node)) out.push(node);
  if (node.props?.rightElement) findAll(node.props.rightElement, pred, out);
  (node.children || []).forEach(c => findAll(c, pred, out));
  return out;
};
const textOf = node => {
  if (node == null || node === false) return '';
  if (typeof node !== 'object') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return (node.children || []).map(textOf).join('');
};
const byTestId = (tree, id) => findAll(tree, n => n.props?.['data-testid'] === id);

test('L2-1: host-adapter discovers Redux/DOM native subagents and opens via DOM or router', () => {
  const reduxState = {
    trajectorySummaries: {
      summaries: {
        'conv-1': { summary: 'Parent' },
        'sub-a': {
          summary: 'Research Subagent',
          status: 'CASCADE_RUN_STATUS_RUNNING',
          stepCount: 4,
          createdTime: { seconds: 1700000100 },
          lastModifiedTime: { seconds: 1700000200 },
          parentConversationId: 'conv-1',
          role: 'researcher',
          model: 'gemini-2.5-pro'
        },
        'sub-grand': {
          summary: 'Grandchild Subagent',
          status: 'CASCADE_RUN_STATUS_IDLE',
          stepCount: 2,
          createdTime: { seconds: 1700000300 },
          trajectoryMetadata: { parentConversationId: 'sub-a' }
        },
        'sub-killed': {
          summary: 'Killed Subagent',
          killed: true,
          createdTime: { seconds: 1700000400 },
          parentCascadeId: 'conv-1'
        },
        'sub-proto-run': {
          summary: 'Proto Running Subagent',
          status: 2,
          createdTime: { seconds: 1700000450 },
          parentConversationId: 'conv-1'
        },
        'sub-proto-wait': {
          summary: 'Proto Waiting Subagent',
          status: 1,
          notFullyIdle: true,
          createdTime: { seconds: 1700000460 },
          parentConversationId: 'conv-1'
        },
        'sub-proto-done': {
          summary: 'Proto Done Subagent',
          status: 1,
          terminationReason: 1,
          notFullyIdle: true,
          createdTime: { seconds: 1700000470 },
          parentConversationId: 'conv-1'
        },
        'side-q': {
          summary: 'Side Question',
          isSideQuestion: true,
          parentConversationId: 'conv-1'
        },
        'other-sub': {
          summary: 'Other Conv Sub',
          parentConversationId: 'conv-2'
        }
      }
    }
  };
  const navigated = [];
  const fakeReact = { createElement: () => null };
  const routerVal = { navigate: arg => navigated.push(arg), buildRouteTree: () => {} };
  const fiberWithStore = {
    tag: 10,
    type: { _context: true },
    memoizedProps: { value: { store: { getState: () => reduxState } } },
    return: {
      tag: 10,
      type: { _context: true },
      memoizedProps: { value: routerVal },
      return: null
    }
  };
  const fiberRouterOnly = {
    tag: 10,
    type: { _context: true },
    memoizedProps: { value: routerVal },
    return: null
  };
  let activeFiber = fiberWithStore;
  let showDomSubagent = false;
  let clicked = 0;
  const origDoc = globalThis.document;
  globalThis.document = {
    querySelectorAll(sel) {
      if (showDomSubagent && sel.includes('data-testid="subagent-node"')) {
        return [{
          getAttribute: k => (k === 'data-cascade-id' ? 'dom-sub-1' : null),
          textContent: 'DOM Subagent',
          click() { clicked += 1; }
        }];
      }
      return [];
    },
    querySelector(sel) {
      if (sel.includes('dom-sub-1')) return { click() { clicked += 1; } };
      if (sel.includes('Message input')) return { __reactFiber$test: activeFiber };
      return null;
    }
  };
  try {
    const adapter = createHostAdapter({ React: fakeReact });
    assert.equal(adapter.store().getState(), reduxState);

    const found = adapter.nativeSubagents('conv-1');
    assert.deepEqual(found.map(x => [x.id, x.status, x.title]), [
      ['sub-a', 'running', 'Research Subagent'],
      ['sub-grand', 'completed', 'Grandchild Subagent'],
      ['sub-killed', 'interrupted', 'Killed Subagent'],
      ['sub-proto-run', 'running', 'Proto Running Subagent'],
      ['sub-proto-wait', 'running', 'Proto Waiting Subagent'],
      ['sub-proto-done', 'completed', 'Proto Done Subagent']
    ]);

    const summary = reduxState.trajectorySummaries.summaries['sub-a'];
    summary.summary = '';
    assert.equal(adapter.nativeSubagents('conv-1').find(x => x.id === 'sub-a').title, '');
    summary.summary = '子代理';
    assert.equal(adapter.nativeSubagents('conv-1').find(x => x.id === 'sub-a').title, '子代理');
    activeFiber = fiberRouterOnly;
    showDomSubagent = true;
    const domItems = adapter.nativeSubagents('conv-1');
    assert.equal(domItems.length, 1);
    assert.equal(domItems[0].id, 'dom-sub-1');
    assert.equal(adapter.openNativeSubagent('dom-sub-1'), true);
    assert.equal(clicked, 1);
    assert.equal(adapter.openNativeSubagent('sub-a'), false, 'never replaces main conversation by default');
    assert.equal(adapter.openNativeSubagent('sub-a', { allowMainNav: true }), true);
    assert.deepEqual(navigated, [{ to: '/c/sub-a' }]);
  } finally {
    globalThis.document = origDoc;
  }
});

test('L2-2: rpc-store syncs/filters host-native subagents and Overview handles badge, broom & hybrid click', async () => {
  const reports = [];
  const methods = [];
  let store;
  store = createRpcStore({
    getConversationId: () => 'conv-1',
    transport: wire => {
      const { id, method, params } = JSON.parse(wire);
      methods.push(method);
      queueMicrotask(() => {
        if (method === 'nativeSubagents.report') {
          reports.push(params);
          store.receive(id, { ok: true });
        } else if (method === 'sessions.list') {
          store.receive(id, {
            ok: true,
            sessions: [
              { sessionId: 'managed-1', conversationId: 'conv-1', backend: 'claude', title: 'Managed Done', status: 'completed', origin: 'managed', createdAt: 1000, updatedAt: 1000 },
              { sessionId: 'native:claude:p1:a1', conversationId: 'conv-1', backend: 'claude', title: 'Claude Builtin', status: 'running', origin: 'host-native', readOnly: true, nativeHost: 'claude', nativeId: 'a1', createdAt: 2000, updatedAt: 2000 }
            ]
          });
        } else {
          store.receive(id, { ok: true });
        }
      });
    }
  });
  try {
    await store.refreshSessions();
  store.syncAntigravityNativeSubagents('conv-1', [
    { id: 'agy-1', title: 'Agy Builtin', status: 'running', stepCount: 3, createdAt: 3000, updatedAt: 3000 }
  ]);
  store.syncAntigravityNativeSubagents('conv-1', [
    { id: 'agy-1', title: 'Agy Builtin', status: 'running', stepCount: 3, createdAt: 3000, updatedAt: 3000 }
  ]);
  assert.equal(store.state.sessions.length, 3);
  assert.ok(store.state.sessions.some(s => s.sessionId === 'native:antigravity:agy-1' && s.origin === 'host-native'));

  await new Promise(r => setTimeout(r, 480));
  assert.equal(reports.length, 1);
  assert.equal(reports[0].conversationId, 'conv-1');

  const h = createHookHarness();
  const UI = createUiKit({ React: h.R });
  const openedNative = [];
  const openedAux = [];
  let nativeOpenResult = true;
  const adapter = {
    currentConversationId: () => 'conv-1',
    nativeSubagents: () => [],
    openNativeSubagent: id => { openedNative.push(id); return nativeOpenResult; }
  };
  const { OverviewSubagents } = createHostSurfaces({
    UI,
    Widgets: {},
    store,
    adapter,
    SubagentWorkspaceView: () => null,
    actions: {
      openInAuxPane: id => openedAux.push(id),
      openFullPage: () => {},
      openQuickSpawn: () => {}
    }
  });

  const tree = h.render(OverviewSubagents, {});
  assert.equal(byTestId(tree, 'agysub-native-badge').length, 2);
  const abortBtns = findAll(tree, n => String(n.props?.className || '').includes('asub-ov-abort'));
  assert.equal(abortBtns.length, 0, 'host-native running rows must not render abort button');

  const rows = findAll(tree, n => n.type === 'button' && String(n.props?.className || '').split(/\s+/).includes('asub-ov-row'));
  const agyRow = rows.find(r => textOf(r).includes('Agy Builtin'));
  const claudeRow = rows.find(r => textOf(r).includes('Claude Builtin'));
  agyRow.props.onClick();
  assert.deepEqual(openedNative, []);
  assert.deepEqual(openedAux, ['native:antigravity:agy-1']);

  claudeRow.props.onClick();
  assert.deepEqual(openedAux, ['native:antigravity:agy-1', 'native:claude:p1:a1']);

    assert.equal(byTestId(tree, 'agysub-overview-clear').length, 1, 'broom shows for managed completed session');
    store.state.sessions = [
      { sessionId: 'native:claude:p1:done', conversationId: 'conv-1', backend: 'claude', title: 'Native Done', status: 'completed', origin: 'host-native', readOnly: true, nativeHost: 'claude', nativeId: 'done', createdAt: 2000, updatedAt: 2000 }
    ];
    const hOnlyNative = createHookHarness();
    const UIOnly = createUiKit({ React: hOnlyNative.R });
    const { OverviewSubagents: OvOnly } = createHostSurfaces({
      UI: UIOnly, Widgets: {}, store, adapter, SubagentWorkspaceView: () => null,
      actions: { openInAuxPane: () => {}, openFullPage: () => {}, openQuickSpawn: () => {} }
    });
    const onlyNativeTree = hOnlyNative.render(OvOnly, {});
    const nativeBroom = byTestId(onlyNativeTree, 'agysub-overview-clear');
    assert.equal(nativeBroom.length, 1, 'broom also sweeps completed host-native sessions locally');
    nativeBroom[0].props.onClick({ stopPropagation() {} });
    const sweptNative = hOnlyNative.render(OvOnly, {});
    assert.equal(byTestId(sweptNative, 'agysub-native-badge').length, 0, 'local sweep hides the completed host-native row immediately');
    assert.equal(textOf(byTestId(sweptNative, 'agysub-overview-toggle-swept')[0]), '显示历史');
    assert.ok(!methods.includes('sessions.clearFinished'), 'Overview local sweep must never call DB archive RPC');

    store.state.settings = { global: { showHostNativeSubagents: false } };
    await store.refreshSessions();
    assert.equal(store.state.sessions.length, 1);
    assert.equal(store.state.sessions[0].sessionId, 'managed-1');
  } finally {
    store.dispose();
  }
});

test('L2-3: Workspace renders read-only bar, hides write controls, and useHistory respects toggle', async () => {
  const agyNative = {
    sessionId: 'native:antigravity:agy-9',
    conversationId: 'conv-1',
    backend: 'agy',
    title: 'Agy Native Task',
    role: 'researcher',
    status: 'running',
    origin: 'host-native',
    readOnly: true,
    nativeHost: 'antigravity',
    nativeId: 'agy-9',
    updatedAt: 5000
  };
  const claudeNative = {
    sessionId: 'native:claude:p1:c9',
    conversationId: 'conv-1',
    backend: 'claude',
    title: 'Claude Native Task',
    role: 'reviewer',
    status: 'completed',
    origin: 'host-native',
    readOnly: true,
    nativeHost: 'claude',
    nativeId: 'c9',
    updatedAt: 4000
  };
  const managed = {
    sessionId: 'managed-9',
    conversationId: 'conv-1',
    backend: 'codex',
    title: 'Managed Task',
    status: 'completed',
    origin: 'managed',
    updatedAt: 3000
  };
  const store = {
    state: {
      sessions: [agyNative, claudeNative, managed],
      details: new Map(),
      runEvents: new Map(),
      queuedBySession: new Map(),
      settings: { global: { showHostNativeSubagents: true } },
      auxSelected: false,
      auxSessionId: ''
    },
    subscribe: () => () => {},
    getRevision: () => 0,
    emit() {},
    async request(method) {
      if (method === 'sessions.list') return { ok: true, sessions: [agyNative, claudeNative, managed] };
      return { ok: true };
    },
    async refreshSessions() { return {}; },
    async loadSessionDetail() { return null; },
    async loadRunEvents() { return []; }
  };

  const openedNative = [];
  const adapter = {
    currentConversationId: () => 'conv-1',
    openNativeSubagent: id => { openedNative.push(id); return true; }
  };

  const h1 = createHookHarness();
  const UI1 = createUiKit({ React: h1.R });
  const { SubagentWorkspaceView: WS1 } = createWorkspaceView({ UI: UI1, Widgets: {}, store, adapter });
  const agyTree = h1.render(WS1, { mode: 'fullscreen', initialSessionId: agyNative.sessionId, sessionId: agyNative.sessionId });
  assert.equal(byTestId(agyTree, 'agysub-ws-native-badge').length, 1);
  assert.equal(byTestId(agyTree, 'agysub-ws-readonly-bar').length, 1);
  assert.equal(findAll(agyTree, n => String(n.props?.className || '').split(/\s+/).includes('asub-composer')).length, 0);
  const openBtn = byTestId(agyTree, 'agysub-ws-open-native');
  assert.equal(openBtn.length, 1);
  openBtn[0].props.onClick();
  assert.deepEqual(openedNative, ['agy-9']);
  const headRight = findAll(agyTree, n => n.props?.className === 'asub-ws-head-right')[0];
  const headActionTexts = findAll(headRight, n => n.type === UI1.Button || n.type === 'button').map(b => `${textOf(b)} ${b.props?.['aria-label'] || ''}`);
  assert.ok(!headActionTexts.some(t => t.includes('分叉') || t.includes('分支') || t.includes('归档') || t.includes('清理')), 'Fork and Archive must be hidden for running host-native');

  const h2 = createHookHarness();
  const UI2 = createUiKit({ React: h2.R });
  const { SubagentWorkspaceView: WS2 } = createWorkspaceView({ UI: UI2, Widgets: {}, store, adapter });
  const claudeTree = h2.render(WS2, { mode: 'docked', initialSessionId: claudeNative.sessionId, sessionId: claudeNative.sessionId });
  assert.equal(byTestId(claudeTree, 'agysub-ws-readonly-bar').length, 1);
  assert.equal(byTestId(claudeTree, 'agysub-ws-open-native').length, 0, 'non-antigravity native must not show open-in-native button');
  const h2Full = createHookHarness();
  const UI2Full = createUiKit({ React: h2Full.R });
  const { SubagentWorkspaceView: WS2Full } = createWorkspaceView({ UI: UI2Full, Widgets: {}, store, adapter });
  const claudeFullTree = h2Full.render(WS2Full, { mode: 'fullscreen', initialSessionId: claudeNative.sessionId, sessionId: claudeNative.sessionId });
  const claudeHeadBtns = findAll(
    findAll(claudeFullTree, n => n.props?.className === 'asub-ws-head-right')[0],
    n => n.type === UI2Full.Button || n.type === 'button'
  ).map(b => `${textOf(b)} ${b.props?.['aria-label'] || ''}`);
  assert.ok(claudeHeadBtns.some(t => t.includes('归档')), 'completed host-native exposes Archive button');
  assert.ok(!claudeHeadBtns.some(t => /分支|分叉/.test(t)), 'completed host-native still hides Fork button');

  const h3 = createHookHarness({ runEffects: true });
  const renderHist = (rev) => h3.render(() => useHistory(h3.R, store, { enabled: true, query: '', hostKind: 'all', conversationId: 'conv-1', archived: false, revision: rev }));
  try {
    renderHist(0);
    h3.flush();
    await new Promise(r => setTimeout(r, 30));
    const histOn = renderHist(0);
    assert.equal(histOn.rows.length, 3);
    store.state.settings.global.showHostNativeSubagents = false;
    const histOff = renderHist(0);
    assert.deepEqual(histOff.rows.map(r => r.sessionId), ['managed-9']);
  } finally {
    h3.unmount();
  }
});

test('L2-4: SettingsView shows host-native toggle defaulting to true and saves updates', async () => {
  const saved = [];
  const store = {
    state: {
      settings: { global: {}, backends: {} },
      probes: {},
      sessions: [],
      modelCatalog: null
    },
    subscribe: () => () => {},
    getRevision: () => 0,
    async loadSettings() { return store.state.settings; },
    async saveSettings(next) { saved.push(next); store.state.settings = next; return { ok: true, settings: next }; },
    async probeBackends() { return {}; }
  };
  const h = createHookHarness();
  const UI = createUiKit({ React: h.R });
  settingsPage.open('global');
  const { SettingsView } = createSettingsView({ UI, store, adapter: {} });
  const tree = h.render(SettingsView, {});
  const toggles = byTestId(tree, 'agysub-toggle-host-native');
  assert.equal(toggles.length, 1);
  assert.equal(toggles[0].props.checked, true);
  toggles[0].props.onCheckedChange(false);
  const tree2 = h.render(SettingsView, {});
  const saveBtns = byTestId(tree2, 'agysub-settings-save');
  assert.equal(saveBtns.length, 1);
  saveBtns[0].props.onClick();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].global.showHostNativeSubagents, false);
});

test('L2-5: Native UI redlines, CSS classes, and Web/MCP preferences sync', () => {
  const nativeFiles = [
    'src/ui/native/host-adapter.mjs',
    'src/ui/native/rpc-store.mjs',
    'src/ui/native/components/overview-and-aux.mjs',
    'src/ui/native/components/workspace.mjs',
    'src/ui/native/history.mjs',
    'src/ui/native/components/settings-view.mjs',
    'src/ui/native/styles.mjs'
  ];
  const banned = [
    'inner' + 'HTML',
    'outer' + 'HTML',
    'insertAdjacent' + 'HTML',
    'dangerouslySet' + 'InnerHTML',
    'globalThis.' + 'confirm(',
    "from 'node:",
    'from "node:',
    'ui' + 'Token'
  ];
  for (const rel of nativeFiles) {
    const src = readFileSync(new URL('../' + rel, import.meta.url), 'utf8');
    for (const pat of banned) {
      assert.equal(src.includes(pat), false, `${rel} must not contain ${pat}`);
    }
  }
  assert.ok(NATIVE_STYLES.includes('.asub-native-badge'));
  assert.ok(NATIVE_STYLES.includes('.asub-readonly-bar'));
  assert.ok(NATIVE_STYLES.includes('.asub-readonly-open-btn'));

  const webCss = readFileSync(new URL('../src/ui/web/styles.css', import.meta.url), 'utf8');
  assert.ok(webCss.includes('.asub-native-badge'));
  assert.ok(webCss.includes('.asub-readonly-bar'));
  assert.ok(webCss.includes('.asub-readonly-open-btn'));

  const webMain = readFileSync(new URL('../src/ui/web/main.mjs', import.meta.url), 'utf8');
  assert.ok(webMain.includes('panel.preferences'));
  assert.ok(webMain.includes('loadSettings'));
});

