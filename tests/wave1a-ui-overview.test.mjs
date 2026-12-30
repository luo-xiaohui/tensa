import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { createHostAdapter } from '../src/ui/native/host-adapter.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createLiveIdleBadge } from '../src/ui/native/components/live-idle-badge.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import { countRunningSessions } from '../src/ui/shared/attention-inbox.mjs';
import { createMiniReact, findAll, findByTestId as byId, textOf } from './gemini-settings-harness.mjs';

function replaceGlobal(t, key, value) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => (prev ? Object.defineProperty(globalThis, key, prev) : delete globalThis[key]));
}

function makeStorage(t) {
  const map = new Map();
  replaceGlobal(t, 'localStorage', {
    getItem: k => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v))
  });
  return map;
}

function makeEl(tag, { id = '', className = '', attrs = {}, style = {}, children = [] } = {}) {
  const attrMap = new Map(Object.entries(attrs));
  const dataset = {};
  for (const [k, v] of attrMap.entries()) {
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      dataset[camel] = String(v);
    }
  }
  const el = {
    tagName: tag.toUpperCase(),
    id,
    className,
    style,
    dataset,
    parentElement: null,
    children: [],
    isConnected: true,
    get lastElementChild() {
      return this.children.length ? this.children[this.children.length - 1] : null;
    },
    getAttribute(name) {
      if (name === 'class') return this.className;
      return attrMap.has(name) ? String(attrMap.get(name)) : null;
    },
    hasAttribute(name) {
      return attrMap.has(name);
    },
    contains(target) {
      for (let cur = target; cur; cur = cur.parentElement) {
        if (cur === this) return true;
      }
      return false;
    },
    closest(selector) {
      const parts = selector.split(',').map(s => s.trim());
      for (let cur = this; cur; cur = cur.parentElement) {
        if (parts.some(p => matchesSimple(cur, p))) return cur;
      }
      return null;
    },
    querySelectorAll(selector) {
      const parts = selector.split(',').map(s => s.trim());
      const out = [];
      const walk = node => {
        for (const ch of node.children) {
          if (parts.some(p => matchesSimple(ch, p))) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  };
  for (const ch of children) {
    ch.parentElement = el;
    el.children.push(ch);
  }
  return el;
}

function matchesSimple(el, selector) {
  const mPrefix = selector.match(/^\[([a-zA-Z0-9-]+)\^="([^"]+)"\]$/);
  if (mPrefix) {
    const val = el.getAttribute(mPrefix[1]);
    return typeof val === 'string' && val.startsWith(mPrefix[2]);
  }
  const mEq = selector.match(/^\[([a-zA-Z0-9-]+)="([^"]+)"\]$/);
  if (mEq) {
    return el.getAttribute(mEq[1]) === mEq[2];
  }
  const mHas = selector.match(/^\[([a-zA-Z0-9-]+)\]$/);
  if (mHas) {
    return el.hasAttribute(mHas[1]);
  }
  return false;
}

const makeRow = (id, overrides = {}) => ({
  sessionId: id,
  conversationId: 'conv-1',
  title: id,
  backend: 'codex',
  status: 'idle',
  latestRunStatus: 'completed',
  latestRunId: `run-${id}`,
  hasActiveRun: false,
  updatedAt: 1000,
  ...overrides
});

// ---------------------------------------------------------------------------
// 1. resolveOverviewHost & getBindingSummary
// ---------------------------------------------------------------------------

test('resolveOverviewHost walks up from native rows, skips customize/handle/plugin roots, and never falls back to lastElementChild', t => {
  const nativeRow = makeEl('div', { attrs: { 'data-testid': 'overview-panel-row-files' } });
  const scrollBody = makeEl('div', { className: 'flex-1 overflow-y-auto', children: [nativeRow] });
  const customizeBtn = makeEl('button', { attrs: { 'data-testid': 'overview-panel-customize-trigger' } });
  const header = makeEl('div', { className: 'overflow-y-auto', children: [customizeBtn] });
  const sash = makeEl('div', { className: 'sash overflow-y-auto', attrs: { role: 'separator' } });
  const pluginRoot = makeEl('div', { className: 'overflow-y-auto', attrs: { 'data-agysub-root': 'overview-subagents' } });
  const panel = makeEl('div', {
    attrs: { 'data-testid': 'overview-panel' },
    children: [header, sash, scrollBody, pluginRoot]
  });

  replaceGlobal(t, 'document', { querySelector: sel => (sel === '[data-testid="overview-panel"]' ? panel : null) });
  replaceGlobal(t, 'getComputedStyle', el => ({ overflowY: el.style?.overflowY || 'visible' }));

  const adapter = createHostAdapter({ React: { createElement: () => null } });
  const first = adapter.resolveOverviewHost();
  assert.equal(first.panel, panel);
  assert.equal(first.contentHost, scrollBody, 'must resolve the true native scroll body from native row ancestry');
  assert.equal(adapter.resolveOverviewHost(), first, 'overviewCache stays stable while connected');

  // Case 2: No native rows and no independent scroll container -> fall back stably to panel, NEVER lastElementChild (plugin root)
  const barePluginRoot = makeEl('div', { attrs: { 'data-agysub-root': 'overview-subagents' } });
  const powertoolsRoot = makeEl('div', { className: 'overflow-y-auto', attrs: { 'data-agy-powertools-root': 'overview' } });
  const barePanel = makeEl('div', {
    attrs: { 'data-testid': 'overview-panel' },
    children: [powertoolsRoot, barePluginRoot]
  });
  replaceGlobal(t, 'document', { querySelector: sel => (sel === '[data-testid="overview-panel"]' ? barePanel : null) });
  const adapter2 = createHostAdapter({ React: { createElement: () => null } });
  const second = adapter2.resolveOverviewHost();
  assert.equal(second.contentHost, barePanel, 'must fall back to panel itself, never panel.lastElementChild or plugin roots');
  assert.notEqual(second.contentHost, barePluginRoot);
  assert.notEqual(second.contentHost, powertoolsRoot);
  assert.equal(adapter2.resolveOverviewHost(), second, 'fallback to panel is also stably cached while connected');
});

test('getBindingSummary supports React.memo and React.forwardRef host components', () => {
  const memoComp = { $$typeof: Symbol.for('react.memo'), type: () => null };
  const fwdComp = { $$typeof: Symbol.for('react.forward_ref'), render: () => null };
  const adapter = createHostAdapter({
    React: { createElement: () => null },
    Uy: memoComp,
    XP: fwdComp,
    dq: memoComp,
    k0: fwdComp,
    HC: memoComp,
    IC: fwdComp,
    JC: () => null,
    markdown: memoComp,
    createRoute: () => null
  });
  const summary = adapter.getBindingSummary();
  assert.equal(summary.matched, summary.total);
  assert.ok(summary.items.every(it => it.ok));
});

// ---------------------------------------------------------------------------
// 2. OverviewSubagents grouping, collapsed priority, filters, badges, abort, isolatedSlots, docked draft
// ---------------------------------------------------------------------------

test('OverviewSubagents groups contiguously without duplicate headers and keeps all running/waiting rows visible when collapsed', t => {
  makeStorage(t);
  const { R, expand, flushEffects } = createMiniReact();
  const UI = createUiKit({ React: R });
  const store = createRpcStore();
  t.after(() => store.dispose());

  // 6 completed conv rows + 1 waiting conv + 1 waiting unattributed + 1 running other
  const sessions = [
    ...Array.from({ length: 6 }, (_, i) => makeRow(`done-${i}`, { updatedAt: 500 + i })),
    makeRow('conv-wait', { status: 'waiting_approval', latestRunStatus: 'running', latestStatusPhase: 'waiting_approval', hasActiveRun: true, updatedAt: 100 }),
    makeRow('unattr-wait', { conversationId: '', status: 'waiting_approval', latestRunStatus: 'running', latestStatusPhase: 'waiting_approval', hasActiveRun: true, updatedAt: 200 }),
    makeRow('other-run', { conversationId: 'conv-other', status: 'running', latestRunStatus: 'running', hasActiveRun: true, updatedAt: 300 })
  ];
  store.state.sessions = sessions;
  store.state.settings = createDefaultSettings();

  const { OverviewSubagents } = createHostSurfaces({
    UI,
    Widgets: createSharedWidgets(UI),
    store,
    adapter: { currentConversationId: () => 'conv-1' },
    actions: { openInAuxPane: () => {} }
  });

  const tree = expand(R.createElement(OverviewSubagents), 'ov-group');
  flushEffects();

  const heads = findAll(tree, n => n.props.className === 'asub-ov-group-head').map(textOf);
  assert.deepEqual(heads, ['未归属', '其他对话'], 'each non-conv group header must appear at most once in conv -> unattributed -> other order');

  const rowTitles = findAll(tree, n => n.props.className === 'asub-ov-row-title').map(textOf);
  assert.equal(rowTitles.length, 6, 'collapsed view respects COLLAPSED_LIMIT when urgent <= 6');
  assert.ok(rowTitles.includes('conv-wait'), 'current conversation waiting_approval row is visible');
  assert.ok(rowTitles.includes('unattr-wait'), 'unattributed waiting_approval row is visible');
  assert.ok(rowTitles.includes('other-run'), 'other conversation running row is visible');
  // Strict group order: conv rows first, then unattr-wait, then other-run
  assert.equal(rowTitles[0], 'conv-wait');
  assert.equal(rowTitles[4], 'unattr-wait');
  assert.equal(rowTitles[5], 'other-run');
});

test('OverviewSubagents filters archived extraConvRows, excludes host-native from data-has-running, shows input/auth badges, handles abort errors & isolatedSlots', async t => {
  makeStorage(t);
  const { R, expand, flushEffects } = createMiniReact();
  const UI = createUiKit({ React: R });
  const store = createRpcStore();
  t.after(() => store.dispose());

  let currentConv = 'conv-1';
  const openedDrafts = [];
  const abortCalls = [];
  store.request = async (method, params) => {
    if (method === 'runs.abort') {
      abortCalls.push(params.runId);
      throw new Error('守护进程拒绝中止');
    }
    if (method === 'sessions.list' && params.history) {
      return {
        sessions: [
          makeRow('hist-visible', { updatedAt: 100 }),
          makeRow('hist-archived', { status: 'archived', archived: true, worktreeStatus: 'active', updatedAt: 90 })
        ],
        nextCursor: ''
      };
    }
    return { sessions: [] };
  };

  // Case A: only host-native running -> data-has-running must be undefined
  store.state.sessions = [
    makeRow('native-run', { origin: 'host-native', status: 'running', latestRunStatus: 'running', hasActiveRun: true }),
    makeRow('need-input', { status: 'idle', latestRunStatus: 'input_required', updatedAt: 300 }),
    makeRow('need-auth', { status: 'idle', latestRunStatus: 'auth_required', updatedAt: 250 })
  ];
  store.state.settings = createDefaultSettings();
  store.state.status = {
    slots: {
      isolated: [
        { runId: 'r1', sessionId: 'need-input', backend: 'codex' },
        { runId: 'r2', sessionId: '', backend: 'claude' },
        { runId: 'r3', sessionId: 'need-auth', backend: 'agy' },
        { runId: 'r4', sessionId: 's4', backend: 'codex' },
        { runId: 'r5', sessionId: 's5', backend: 'codex' }
      ]
    }
  };

  let capturedWorkspaceProps = null;
  const FakeWorkspace = props => {
    capturedWorkspaceProps = props;
    return R.createElement('div', null, 'ws');
  };

  const { OverviewSubagents, DockedSubagentPane } = createHostSurfaces({
    UI,
    Widgets: createSharedWidgets(UI),
    store,
    adapter: { currentConversationId: () => currentConv },
    SubagentWorkspaceView: FakeWorkspace,
    actions: {
      openInAuxPane: () => {},
      openFullPage: opts => openedDrafts.push(opts),
      closeAuxPane: () => {},
      getAuxWidth: () => 480,
      setAuxWidth: () => {}
    }
  });

  const renderOv = () => expand(R.createElement(OverviewSubagents), 'ov-misc');
  let tree = renderOv();
  flushEffects();

  const listNode = findAll(tree, n => n.props.className === 'asub-ov-list')[0];
  assert.equal(listNode.props['data-has-running'], undefined, 'host-native running row must not trigger data-has-running');

  const warnBadges = findAll(tree, n => n.props.className === 'asub-hist-status' && n.props['data-tone'] === 'warn').map(textOf);
  assert.ok(warnBadges.includes('需要输入'), 'input_required renders visible warn badge');
  assert.ok(warnBadges.includes('需要登录'), 'auth_required renders visible warn badge');

  // isolatedSlots: static label for missing sessionId + +2 overflow
  const staticLabels = findAll(tree, n => n.props['data-testid'] === 'agysub-isolated-label');
  assert.equal(staticLabels.length, 1);
  assert.equal(staticLabels[0].type, 'span');
  const overflowNode = byId(tree, 'agysub-isolated-overflow');
  assert.equal(textOf(overflowNode), '+2');

  // DockedSubagentPane forwards onOpenNewRunDraft
  expand(R.createElement(DockedSubagentPane, { sessionId: 'need-input', conversationId: 'conv-1', nativeTab: true }), 'dock');
  assert.equal(typeof capturedWorkspaceProps?.onOpenNewRunDraft, 'function');
  capturedWorkspaceProps.onOpenNewRunDraft({ backend: 'claude', prompt: 'hello' });
  assert.deepEqual(openedDrafts, [{ tab: 'workspace', sessionId: 'need-input', draft: { backend: 'claude', prompt: 'hello' } }]);

  await t.test('改配置重开使用侧栏刚切换到的会话', () => {
    store.state.auxSessionId = 'need-input';
    capturedWorkspaceProps.onSelectionChange('need-auth');
    capturedWorkspaceProps.onOpenNewRunDraft({ backend: 'codex' });
    assert.deepEqual(openedDrafts.at(-1), { tab: 'workspace', sessionId: 'need-auth', draft: { backend: 'codex' } });
  });

  // Abort error banner + armedAbort reset on convId change
  store.state.sessions = [
    makeRow('managed-run', { status: 'running', latestRunStatus: 'running', hasActiveRun: true, latestRunId: 'run-m1' })
  ];
  tree = renderOv();
  const abortBtn1 = findAll(tree, n => n.props.className === 'asub-ov-abort')[0];
  abortBtn1.props.onClick({ stopPropagation: () => {} }); // arm
  tree = renderOv();
  assert.equal(findAll(tree, n => n.props.className === 'asub-ov-abort')[0].props['data-armed'], 'true');

  // Switch conversation -> armedAbort resets
  currentConv = 'conv-2';
  renderOv();
  flushEffects();
  currentConv = 'conv-1';
  tree = renderOv();
  flushEffects();
  assert.equal(findAll(tree, n => n.props.className === 'asub-ov-abort')[0].props['data-armed'], undefined, 'armedAbort resets on convId change');

  // Arm + confirm -> runs.abort rejects -> dismissible alert rendered
  findAll(renderOv(), n => n.props.className === 'asub-ov-abort')[0].props.onClick({ stopPropagation: () => {} });
  findAll(renderOv(), n => n.props.className === 'asub-ov-abort')[0].props.onClick({ stopPropagation: () => {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(abortCalls, ['run-m1']);
  tree = renderOv();
  const errBanner = byId(tree, 'agysub-ov-abort-error');
  assert.ok(errBanner);
  assert.match(textOf(errBanner), /守护进程拒绝中止/);
  findAll(errBanner, n => n.type === 'button')[0].props.onClick();
  assert.equal(byId(renderOv(), 'agysub-ov-abort-error'), null, 'abort error alert can be dismissed');

  // Swept history filters out hidden archived rows
  store.state.sessions = [makeRow('done-a', { updatedAt: 100 })];
  tree = renderOv();
  byId(tree, 'agysub-overview-clear').props.onClick({ stopPropagation: () => {} });
  byId(renderOv(), 'agysub-overview-toggle-swept').props.onClick();
  renderOv();
  flushEffects();
  await new Promise(resolve => setImmediate(resolve));
  const histTitles = findAll(renderOv(), n => n.props.className === 'asub-ov-row-title').map(textOf);
  assert.ok(histTitles.includes('hist-visible'));
  assert.ok(!histTitles.includes('hist-archived'), 'hidden archived rows in extraConvRows must be filtered out');
});

// ---------------------------------------------------------------------------
// 3. LiveIdleBadge & applySessionRows runLiveAt tracking
// ---------------------------------------------------------------------------

test('applySessionRows tracks runLiveAt on first sight and progress updates; LiveIdleBadge never confuses total elapsed with idle', t => {
  const store = createRpcStore();
  t.after(() => store.dispose());
  const now = Date.now();

  // Task started 8 minutes ago, updated 10 seconds ago
  const row1 = makeRow('long-task', {
    status: 'running',
    latestRunStatus: 'running',
    hasActiveRun: true,
    latestRunId: 'run-long',
    latestStartedAt: now - 8 * 60_000,
    updatedAt: now - 10_000,
    latestStatusLine: 'Step 1',
    tokens: { input: 100, output: 20 }
  });
  store.handlePush({ kind: 'snapshot', sessions: [row1] });
  const idle1 = store.liveIdleMs('run-long');
  assert.ok(Number.isFinite(idle1) && idle1 < 30_000, `expected <30s idle on first sight with fresh updatedAt, got ${idle1}`);

  // Next snapshot with stale updatedAt (e.g. 6m ago) but changed latestStatusLine -> refreshes runLiveAt to now
  const row2 = { ...row1, updatedAt: now - 6 * 60_000, latestStatusLine: 'Step 2' };
  store.handlePush({ kind: 'snapshot', sessions: [row2] });
  const idle2 = store.liveIdleMs('run-long');
  assert.ok(Number.isFinite(idle2) && idle2 < 5_000, `status line progress must refresh runLiveAt, got ${idle2}`);

  // LiveIdleBadge fallback when liveIdleMs returns Infinity uses max(updatedAt, latestStartedAt)
  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React: R });
  const LiveIdleBadge = createLiveIdleBadge({
    UI,
    store: { liveIdleMs: () => Infinity }
  });
  const activeTree = expand(R.createElement(LiveIdleBadge, {
    session: {
      latestRunId: 'untracked',
      backend: 'codex',
      latestStartedAt: now - 8 * 60_000,
      updatedAt: now - 15_000
    }
  }), 'idle-fresh');
  assert.equal(activeTree, null, 'must not show false idle badge when updatedAt is recent even if started 8m ago');

  const staleTree = expand(R.createElement(LiveIdleBadge, {
    session: {
      latestRunId: 'untracked-stale',
      backend: 'codex',
      latestStartedAt: now - 10 * 60_000,
      updatedAt: now - 6 * 60_000
    }
  }), 'idle-stale');
  assert.ok(staleTree, 'shows idle badge when updatedAt itself is genuinely stale');
  assert.match(textOf(staleTree), /静默 6m/);
});

// ---------------------------------------------------------------------------
// 4. countRunningSessions single source of truth & cooldown expiry timer
// ---------------------------------------------------------------------------

test('countRunningSessions aligns rpc-store activeRuns, SidebarNavLink, and OverviewSubagents while excluding cancel_unconfirmed and archived', async t => {
  makeStorage(t);
  replaceGlobal(t, 'location', { pathname: '/c/conv-1' });
  const sessions = [
    makeRow('run-1', { status: 'running', latestRunStatus: 'running', hasActiveRun: true }),
    makeRow('unconf', { status: 'cancel_unconfirmed', latestRunStatus: 'cancel_unconfirmed', hasActiveRun: true }),
    makeRow('arch-run', { status: 'archived', archived: true, latestRunStatus: 'running', hasActiveRun: true }),
    makeRow('native-run', { origin: 'host-native', status: 'running', latestRunStatus: 'running', hasActiveRun: true }),
    makeRow('done', { status: 'idle', latestRunStatus: 'completed', hasActiveRun: false })
  ];

  assert.equal(countRunningSessions(sessions, { includeHostNative: false }), 1);
  assert.equal(countRunningSessions(sessions, { includeHostNative: true }), 2);

  const store = createRpcStore({
    transport(raw) {
      const { id, method } = JSON.parse(raw);
      if (method === 'sessions.list') {
        queueMicrotask(() => store.receive(id, { sessions, revision: 1 }));
      }
    }
  });
  t.after(() => store.dispose());
  store.state.settings = { global: { showHostNativeSubagents: false } };
  await store.refreshSessions();
  assert.equal(store.state.activeRuns, 1, 'rpc-store activeRuns excludes cancel_unconfirmed, archived, and host-native');

  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React: R });
  const { SidebarNavLink, OverviewSubagents } = createHostSurfaces({
    UI,
    Widgets: createSharedWidgets(UI),
    store,
    adapter: { currentConversationId: () => 'conv-1' },
    actions: {}
  });
  const navBadge = findAll(expand(R.createElement(SidebarNavLink, {})), n => n.props.className === 'asub-nav-badge')[0];
  const ovBadge = findAll(expand(R.createElement(OverviewSubagents)), n => n.props.className === 'asub-ov-badge')[0];
  assert.equal(textOf(navBadge), '1');
  assert.equal(textOf(ovBadge), '1');
});

test('rpc-store schedules a single cooldown expiry timer for nearest resetAtMs and touches status on expiry', async t => {
  const store = createRpcStore();
  t.after(() => store.dispose());
  let statusHits = 0;
  const unsub = store.subscribeSlices(['status'], () => { statusHits += 1; });
  t.after(unsub);

  const now = Date.now();
  store.state.status = {
    backendHealth: {
      claude: { state: 'cooldown', resetAtMs: now + 45 },
      codex: { state: 'cooldown', resetAtMs: now + 5000 }
    }
  };
  store.notifySlices('status');
  assert.equal(statusHits, 1);

  await new Promise(resolve => setTimeout(resolve, 90));
  assert.ok(statusHits >= 2, `expected cooldown expiry timer to trigger status refresh, got ${statusHits}`);
});

// ---------------------------------------------------------------------------
// 5. R22 slice isolation & reconnect anti-flash
// ---------------------------------------------------------------------------

test('notifySlices(ui:nav / ui:aux) isolates local UI updates and reconnect preserves status/capabilities until fresh status.get returns', async t => {
  const pending = [];
  const store = createRpcStore({
    actionNonce: 'n1',
    transport(raw) {
      pending.push(JSON.parse(raw));
    }
  });
  t.after(() => store.dispose());

  let navHits = 0;
  let auxHits = 0;
  let sessionHits = 0;
  store.subscribeSlices(['ui:nav'], () => { navHits += 1; });
  store.subscribeSlices(['ui:aux'], () => { auxHits += 1; });
  store.subscribeSlices(['sessions'], () => { sessionHits += 1; });

  store.notifySlices('ui:aux');
  assert.equal(auxHits, 1);
  assert.equal(navHits, 0);
  assert.equal(sessionHits, 0);

  store.notifySlices('ui:nav');
  assert.equal(navHits, 1);
  assert.equal(auxHits, 1);
  assert.equal(sessionHits, 0);

  // Seed initial status & capabilities
  const p1 = store.loadStatus();
  const req1 = pending.find(r => r.method === 'status.get');
  store.receive(req1.id, {
    supportedMethods: ['runs.steer', 'backend.refreshQuota'],
    capabilities: { steer: true },
    backendHealth: { codex: { state: 'ok' } }
  });
  await p1;
  assert.equal(store.state.capabilitiesRevalidating, false);
  assert.equal(store.supportsMethod('runs.steer'), true);

  // Reconnect: status & capabilities remain intact during revalidation (no flash)
  pending.length = 0;
  store.reconnect('n2');
  assert.equal(store.state.capabilitiesRevalidating, true);
  assert.ok(store.state.status, 'previous status is retained while revalidating');
  assert.deepEqual(store.state.capabilities, { steer: true }, 'previous capabilities are retained while revalidating');
  assert.equal(store.supportsMethod('runs.steer'), true);

  // Fresh status.get atomically replaces status & capabilities and clears revalidating flag
  const req2 = pending.find(r => r.method === 'status.get' && r.nonce === 'n2');
  assert.ok(req2);
  store.receive(req2.id, {
    supportedMethods: ['backend.refreshQuota'],
    capabilities: { steer: false },
    backendHealth: { codex: { state: 'cooldown', resetAtMs: Date.now() + 60_000 } }
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.state.capabilitiesRevalidating, false);
  assert.deepEqual(store.state.capabilities, { steer: false });
  assert.equal(store.supportsMethod('runs.steer'), false);
});
