import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import {
  HISTORY_HOST_NAMES,
  createWorkspaceView,
  describeSessionOrigin
} from '../src/ui/native/components/workspace.mjs';
import {
  FULL_PAGE_TAB_STORAGE_KEY,
  createRpcStore,
  readRememberedFullPageTab,
  writeRememberedFullPageTab
} from '../src/ui/native/rpc-store.mjs';
import { buildRunSegments, createSharedWidgets } from '../src/ui/native/shared.mjs';
import { classifyTraceToolKind } from '../src/ui/native/activity-trace.mjs';
import { useArchivePreview } from '../src/ui/native/history.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';
import { shortToolAction } from '../src/ui/shared/status-meta.mjs';
import {
  createNewRunDialog,
  formatRunStartError,
  normalizeRecentWorkspaces,
  parseConversationIdFromPath
} from '../src/ui/shared/new-run-dialog.mjs';
import { createPanelCall } from '../src/ui/web/panel-api.mjs';
import {
  SETTINGS_PAGES,
  createSettingsIndex,
  settingsPage
} from '../src/ui/shared/settings-index.mjs';
import {
  HOST_CHOICES,
  NEW_RUN_HOST_STORAGE_KEY,
  PERMISSION_LABELS,
  isTempOrWorktreePath,
  normalizeHostKind,
  readRememberedHostKind,
  recentCwdsFromSessions,
  writeRememberedHostKind
} from '../src/ui/web/dispatch-form.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const h = React.createElement;

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); }
  };
}

function walkTree(node, visitor) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkTree(item, visitor);
    return;
  }
  visitor(node);
  if (typeof node.type === 'function' && (node.type.name === 'Group' || node.type.name === 'InsetCard')) {
    walkTree(node.type(node.props), visitor);
    return;
  }
  if (node.props?.children !== undefined) walkTree(node.props.children, visitor);
}

function findAllElements(root, predicate) {
  const out = [];
  walkTree(root, n => {
    if (n && typeof n === 'object' && 'type' in n && predicate(n)) out.push(n);
  });
  return out;
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object' && node.props?.children !== undefined) return textOf(node.props.children);
  return '';
}

function createHookHarness({ runEffects = false } = {}) {
  const states = [];
  const refs = [];
  const effects = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;

  const R = {
    Fragment: React.Fragment,
    createElement: React.createElement,
    memo: c => c,
    useState(init) {
      const i = stateIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], next => {
        states[i] = typeof next === 'function' ? next(states[i]) : next;
      }];
    },
    useRef(init) {
      const i = refIdx++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useEffect(fn, deps) {
      if (!runEffects) return;
      const i = effectIdx++;
      const prev = effects[i];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((d, idx) => !Object.is(d, prev.deps[idx]));
      if (changed) {
        if (typeof prev?.cleanup === 'function') prev.cleanup();
        const cleanup = fn();
        effects[i] = { deps, cleanup };
      }
    },
    useLayoutEffect(fn, deps) { return R.useEffect(fn, deps); },
    useMemo(fn) { return fn(); },
    useCallback(fn) { return fn; },
    useId() { return 'id-n2'; },
    useSyncExternalStore(_sub, getSnap) { return getSnap(); }
  };

  return {
    R,
    render(Component, props = {}) {
      stateIdx = 0;
      refIdx = 0;
      effectIdx = 0;
      return Component(props);
    }
  };
}

// ---------------------------------------------------------------------------
// 1. Native /subagents dual-view, localStorage tab persistence & Overview filter
// ---------------------------------------------------------------------------
test('N2-1: fullPageTab persistence defaults to workspace while store initial state stays settings; Overview filters non-antigravity unattributed runs', () => {
  const store = createRpcStore({ actionNonce: 'n2-test' });
  assert.equal(store.state.fullPageTab, 'settings', 'store initial fullPageTab stays settings for regression compatibility');
  store.dispose();

  const storage = makeMemoryStorage();
  assert.equal(readRememberedFullPageTab(storage), 'workspace');
  writeRememberedFullPageTab('settings', storage);
  assert.equal(storage.getItem(FULL_PAGE_TAB_STORAGE_KEY), 'settings');
  assert.equal(readRememberedFullPageTab(storage), 'settings');
  writeRememberedFullPageTab('workspace', storage);
  assert.equal(readRememberedFullPageTab(storage), 'workspace');

  // OverviewSubagents: SidebarNavLink calls openFullPage() with no forced tab; unattributed excludes workbench/claude/codex
  const harness = createHookHarness();
  const UI = createUiKit({ React: harness.R });
  const Widgets = createSharedWidgets(UI);
  let openFullPageArgs = null;
  const fakeStore = {
    state: {
      daemonReady: true,
      activeRuns: 3,
      sessions: [
        { sessionId: 's-agy', conversationId: '', hostKind: 'antigravity', backend: 'claude', status: 'running', title: 'Agy unattributed' },
        { sessionId: 's-wb', conversationId: '', hostKind: 'workbench', backend: 'codex', status: 'running', title: 'Workbench standalone' },
        { sessionId: 's-cl', conversationId: '', hostKind: 'claude', backend: 'claude', status: 'running', title: 'Claude host run' },
        { sessionId: 's-cx', conversationId: '', hostKind: 'codex', backend: 'codex', status: 'running', title: 'Codex host run' },
        { sessionId: 's-cur', conversationId: 'conv-1', hostKind: 'antigravity', backend: 'codex', status: 'completed', title: 'Current conv' }
      ],
      status: null
    },
    getRevision: () => 1,
    getSliceVersion: () => 1,
    subscribe: () => () => {}
  };
  const { SidebarNavLink, OverviewSubagents } = createHostSurfaces({
    UI,
    Widgets,
    store: fakeStore,
    adapter: { currentConversationId: () => 'conv-1', getSidebarMetrics: () => null },
    SubagentWorkspaceView: () => null,
    actions: {
      openFullPage: (...args) => { openFullPageArgs = args; },
      exitFullPage: () => {},
      openInAuxPane: () => {}
    }
  });

  const prevLocation = globalThis.location;
  globalThis.location = { pathname: '/c/conv-1' };
  try {
    const navEl = harness.render(SidebarNavLink);
    navEl.props.onClick({ button: 0, preventDefault() {} });
    assert.deepEqual(openFullPageArgs, [], 'SidebarNavLink must call openFullPage() without forcing settings tab');
  } finally {
    if (prevLocation === undefined) delete globalThis.location;
    else globalThis.location = prevLocation;
  }

  const ovHarness = createHookHarness();
  const ovUI = createUiKit({ React: ovHarness.R });
  const ovWidgets = createSharedWidgets(ovUI);
  const { OverviewSubagents: Ov } = createHostSurfaces({
    UI: ovUI,
    Widgets: ovWidgets,
    store: fakeStore,
    adapter: { currentConversationId: () => 'conv-1' },
    SubagentWorkspaceView: () => null,
    actions: { openFullPage: () => {}, exitFullPage: () => {}, openInAuxPane: () => {} }
  });
  const ovTree = ovHarness.render(Ov);
  const ovText = textOf(ovTree);
  assert.match(ovText, /Agy unattributed/);
  assert.match(ovText, /Current conv/);
  assert.doesNotMatch(ovText, /Workbench standalone/);
  assert.doesNotMatch(ovText, /Claude host run/);
  assert.doesNotMatch(ovText, /Codex host run/);

  // Native index.mjs & styles.mjs structural checks
  const indexSrc = readFileSync(join(REPO_ROOT, 'src/ui/native/index.mjs'), 'utf8');
  assert.doesNotMatch(indexSrc, /agysub-tab-workspace|agysub-tab-settings|asub-header-wrap/);
  assert.match(indexSrc, /shellNav: \{\s*onSettings: \(\) => handleSwitchTab\('settings'\)/);
  assert.match(indexSrc, /onHome: openHome,\s*onBack: handleSettingsLeave/);
  assert.match(indexSrc, /agysub-new-run-btn/);
  assert.match(indexSrc, /backGuardRef\.current/);
  assert.match(indexSrc, /SettingsIndex/);
  assert.match(indexSrc, /NewRunDialog/);
  assert.doesNotMatch(NATIVE_STYLES, /\.asub-page\[data-page-mode=settings\]\s*\.asub-header-wrap\{position:absolute/);
  assert.doesNotMatch(NATIVE_STYLES, /calc\(var\(--asub-page-head-h\)\s*\+\s*22px\)/);
});

// ---------------------------------------------------------------------------
// 2. Shared NewRunDialog, unified permissions, hostKind & workspaces.recent fallback
// ---------------------------------------------------------------------------
test('N2-2: unified PERMISSION_LABELS, HOST_CHOICES persistence, temp-worktree filter & NewRunDialog behavior', async () => {
  assert.deepEqual(PERMISSION_LABELS, {
    'read-only': '只读',
    'workspace-write': '编辑',
    'workspace-exec': '编辑与命令',
    'full-access': '完全访问'
  });

  const storage = makeMemoryStorage();
  assert.equal(readRememberedHostKind(storage), 'workbench');
  assert.equal(normalizeHostKind('invalid'), 'workbench');
  writeRememberedHostKind('claude', storage);
  assert.equal(storage.getItem(NEW_RUN_HOST_STORAGE_KEY), 'claude');
  assert.equal(readRememberedHostKind(storage), 'claude');
  assert.deepEqual(HOST_CHOICES.map(c => c.key), ['workbench', 'antigravity', 'claude', 'codex']);

  // Temp / worktree filtering
  assert.equal(isTempOrWorktreePath('/tmp/scratch'), true);
  assert.equal(isTempOrWorktreePath('/Users/dev/agy-subagents-batch-n-ui'), true);
  assert.equal(isTempOrWorktreePath('/Users/dev/project-worktree-1'), true);
  assert.equal(isTempOrWorktreePath('/Users/dev/my-app'), false);

  assert.deepEqual(
    recentCwdsFromSessions([
      { cwd: '/tmp/foo' },
      { cwd: '/Users/dev/agy-subagents-batch-n-ui' },
      { cwd: '/Users/dev/app-one' },
      { cwd: '/Users/dev/app-two' }
    ]),
    ['/Users/dev/app-one', '/Users/dev/app-two']
  );

  // normalizeRecentWorkspaces treats RPC as authoritative (no temp/worktree re-filter), caps at 4, and filters on session fallback
  const fromRpc = normalizeRecentWorkspaces(
    [
      { path: '/tmp/x', label: 'x' },
      { path: '/Users/dev/p1', label: 'p1', isGit: true },
      { path: '/Users/dev/p2', label: 'p2', isGit: true },
      { path: '/Users/dev/p3', label: 'p3', isGit: false },
      { path: '/Users/dev/p4', label: 'p4', isGit: true },
      { path: '/Users/dev/p5', label: 'p5', isGit: true }
    ],
    [{ cwd: '/Users/dev/fallback' }],
    4
  );
  assert.equal(fromRpc.length, 4);
  assert.deepEqual(fromRpc.map(w => w.label), ['x', 'p1', 'p2', 'p3']);

  const degraded = normalizeRecentWorkspaces([], [{ cwd: '/Users/dev/fallback-repo' }], 4);
  assert.deepEqual(degraded.map(w => w.path), ['/Users/dev/fallback-repo']);

  assert.equal(parseConversationIdFromPath('/c/conv_abc123?foo=1'), 'conv_abc123');
  assert.equal(parseConversationIdFromPath('/subagents'), '');

  // Interactive NewRunDialog harness: native hostKind + linkConversation + payload verification
  const calls = [];
  const settings = createDefaultSettings();
  const fakeStore = {
    state: {
      settings,
      modelCatalog: null,
      sessions: [{ cwd: '/Users/dev/real-project' }]
    },
    request: async (method, params) => {
      calls.push({ method, params });
      if (method === 'workspaces.recent') throw new Error('method not found');
      if (method === 'runs.start') return { sessionId: 'sess-new', runId: 'run-new' };
      return {};
    },
    refreshSessions: async () => {}
  };

  const harness = createHookHarness({ runEffects: true });
  const NewRunDialog = createNewRunDialog({ React: harness.R });
  const dialogStorage = makeMemoryStorage();
  let submittedResult = null;
  let closed = false;

  const renderDialog = () => harness.render(NewRunDialog, {
    store: fakeStore,
    surface: 'native',
    returnConvId: 'conv-native-42',
    storage: dialogStorage,
    onClose: () => { closed = true; },
    onSubmitted: res => { submittedResult = res; }
  });

  let tree = renderDialog();
  // Default hostKind is workbench -> linkConversation checkbox is NOT shown
  assert.equal(findAllElements(tree, n => n.type === 'input' && n.props.name === 'linkConversation').length, 0);

  // Switch hostKind to antigravity -> linkConversation checkbox appears (checked by default)
  const hostSelect = findAllElements(tree, n => n.type === 'select' && n.props.name === 'hostKind')[0];
  hostSelect.props.onChange({ target: { value: 'antigravity' } });
  tree = renderDialog();
  const linkCheck = findAllElements(tree, n => n.type === 'input' && n.props.name === 'linkConversation')[0];
  assert.ok(linkCheck, 'antigravity host in native surface must show 关联到当前对话 checkbox');
  assert.equal(linkCheck.props.checked, true);

  // Fill cwd + prompt and submit -> conversationId included
  const cwdInput = findAllElements(tree, n => n.type === 'input' && n.props.name === 'cwd')[0];
  const promptInput = findAllElements(tree, n => n.type === 'textarea' && n.props.name === 'prompt')[0];
  cwdInput.props.onChange({ target: { value: '/Users/dev/real-project' } });
  promptInput.props.onChange({ target: { value: 'Inspect build pipeline' } });
  tree = renderDialog();
  const form = findAllElements(tree, n => n.type === 'form')[0];
  await form.props.onSubmit({ preventDefault() {} });
  const startCall = calls.find(c => c.method === 'runs.start');
  assert.ok(startCall, 'runs.start must be invoked');
  assert.equal(startCall.params.hostKind, 'antigravity');
  assert.equal(startCall.params.conversationId, 'conv-native-42');
  assert.equal(submittedResult?.sessionId, 'sess-new');
  assert.equal(closed, true);

  // Now switch to workbench and verify conversationId is OMITTED
  calls.length = 0;
  const hostSelect2 = findAllElements(tree, n => n.type === 'select' && n.props.name === 'hostKind')[0];
  hostSelect2.props.onChange({ target: { value: 'workbench' } });
  tree = renderDialog();
  const form2 = findAllElements(tree, n => n.type === 'form')[0];
  await form2.props.onSubmit({ preventDefault() {} });
  const wbCall = calls.find(c => c.method === 'runs.start');
  assert.equal(wbCall.params.hostKind, 'workbench');
  assert.equal(Object.hasOwn(wbCall.params, 'conversationId'), false, 'workbench host must omit conversationId');

  // CSS checkbox & chip specificity checks
  const webCss = readFileSync(join(REPO_ROOT, 'src/ui/web/styles.css'), 'utf8');
  assert.match(webCss, /\.shade :is\(input:not\(\[type="checkbox"\]\),select,textarea\)/);
  assert.match(webCss, /button:not\(\.asub-cwd-chip\)/);
  assert.match(webCss, /\.asub-form-check input\[type="checkbox"\]\{width:15px;height:15px/);
});

// ---------------------------------------------------------------------------
// 3. Settings Page Polish: unconditional #pref-*, SettingsIndex, daemon details drawer & clickable health cards
// ---------------------------------------------------------------------------
test('N2-3: SettingsView shows one #pref-* page at a time, de-noises daemon strip behind 详情 toggle, and health cards expand backend cards', () => {
  const SettingsIndex = createSettingsIndex(React);
  const tocHtml = renderToStaticMarkup(h(SettingsIndex));
  for (const { id, label } of SETTINGS_PAGES) {
    assert.match(tocHtml, new RegExp(`data-section="${id}"`));
    assert.match(tocHtml, new RegExp(label));
  }

  const harness = createHookHarness();
  const UI = createUiKit({ React: harness.R });
  const fakeStore = {
    state: {
      settings: createDefaultSettings(),
      modelCatalog: null,
      probes: {
        claude: { available: true, version: '2.1.0' },
        codex: { available: true, version: '1.4.0' },
        agy: { available: false, error: 'not installed' },
        'gemini-desktop': { available: true, version: '1.0.0' }
      },
      probing: false,
      probeError: '',
      status: {
        pid: 43210,
        ownerEpoch: 7,
        slots: { held: 1, max: 6, isolated: [] },
        wakeup: { nativePushAvailable: true, failedWakeupsCount: 0 },
        storage: { dbBytes: 42 * 1024 * 1024, walBytes: 2 * 1024 * 1024, backupCount: 2, backupBytes: 5 * 1024 * 1024 },
        cdp: { bundleHash: 'abcdef123456', attachedTargets: 1 }
      },
      sessions: []
    },
    getRevision: () => 1,
    getSliceVersion: () => 1,
    subscribe: () => () => {},
    loadSettings: async () => ({}),
    loadProbes: async () => ({}),
    loadStatus: async () => ({})
  };
  const { SettingsView } = createSettingsView({
    UI,
    store: fakeStore,
    adapter: {
      web: false,
      getBindingSummary: () => ({ matched: 4, total: 4, items: [{ key: 'router', ok: true }] })
    }
  });

  let tree;
  for (const page of ['global', 'backends', 'advanced', 'health']) {
    settingsPage.open(page);
    tree = harness.render(SettingsView);
    assert.deepEqual(findAllElements(tree, n => n.props?.id?.startsWith('pref-')).map(n => n.props.id), ['pref-' + page]);
  }

  // De-noised daemon strip: default hides PID/Epoch/WAL/Bundle/CDP/宿主桥接
  const strip = findAllElements(tree, n => n.props?.['data-testid'] === 'agysub-daemon-status-strip')[0];
  const collapsedText = textOf(strip);
  assert.match(collapsedText, /同时运行 1\/6/);
  assert.match(collapsedText, /完成后能唤醒 Antigravity/);
  assert.match(collapsedText, /数据库 42/);
  assert.doesNotMatch(collapsedText, /PID 43210/);
  assert.doesNotMatch(collapsedText, /Epoch 7/);
  assert.doesNotMatch(collapsedText, /Bundle abcdef12/);
  assert.doesNotMatch(collapsedText, /宿主桥接 4\/4/);

  // Click 详情 ▾ toggle -> reveals PID, Epoch, WAL, Bundle, CDP & 宿主桥接
  const toggleBtn = findAllElements(tree, n => n.props?.['data-testid'] === 'agysub-daemon-details-toggle')[0];
  assert.ok(toggleBtn);
  toggleBtn.props.onClick();
  tree = harness.render(SettingsView);
  const detailsEl = findAllElements(tree, n => n.props?.['data-testid'] === 'agysub-daemon-details')[0];
  assert.ok(detailsEl, 'details drawer should render after toggle');
  const detailsText = textOf(detailsEl);
  assert.match(detailsText, /PID 43210/);
  assert.match(detailsText, /Epoch 7/);
  assert.match(detailsText, /WAL/);
  assert.match(detailsText, /Bundle abcdef12/);
  assert.match(detailsText, /CDP 1/);
  assert.match(detailsText, /宿主桥接 4\/4/);

  // Health card click expands collapsed backend card (agy is unavailable -> default collapsed)
  const agyHealthCard = findAllElements(tree, n => n.props?.['data-testid'] === 'agysub-health-agy')[0];
  assert.equal(agyHealthCard.props['data-clickable'], 'true');
  assert.equal(agyHealthCard.props.title, '点击展开并定位到该后端配置');
  agyHealthCard.props.onClick();
  tree = harness.render(SettingsView);
  const agyBackendCard = findAllElements(tree, n => n.props?.['data-testid'] === 'agysub-backend-card-agy')[0];
  assert.ok(agyBackendCard, 'backend card for agy should exist');
  assert.equal(agyBackendCard.props['data-collapsed'], undefined, 'clicking agy health card must expand its backend config card');
});

// ---------------------------------------------------------------------------
// 4. Workbench host filter & origin label
// ---------------------------------------------------------------------------
test('N2-4: HISTORY_HOST_NAMES includes workbench and describeSessionOrigin formats 工作台 → Codex', () => {
  assert.equal(HISTORY_HOST_NAMES.workbench, '工作台');
  assert.deepEqual(Object.keys(HISTORY_HOST_NAMES), ['workbench', 'antigravity', 'claude', 'codex']);
  const origin = describeSessionOrigin({ hostKind: 'workbench', backend: 'codex' });
  assert.equal(origin.text, '工作台 → Codex');
});

// ---------------------------------------------------------------------------
// 5. Static UI Redlines
// ---------------------------------------------------------------------------
test('N2-5: Static UI redlines (zero unsafe DOM/confirm/node: imports, no new backdrop-filter, overscroll-behavior preserved)', () => {
  const uiFiles = [
    'src/ui/shared/new-run-dialog.mjs',
    'src/ui/shared/settings-index.mjs',
    'src/ui/shared/status-meta.mjs',
    'src/ui/web/dispatch-form.mjs',
    'src/ui/web/main.mjs',
    'src/ui/web/navigation.mjs',
    'src/ui/native/activity-trace.mjs',
    'src/ui/native/gemini-display.mjs',
    'src/ui/native/index.mjs',
    'src/ui/native/rpc-store.mjs',
    'src/ui/native/shared.mjs',
    'src/ui/native/components/overview-and-aux.mjs',
    'src/ui/native/components/settings-view.mjs',
    'src/ui/native/components/workspace.mjs',
    'src/ui/native/styles.mjs'
  ];
  for (const rel of uiFiles) {
    const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /\b(innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML)\b/, `${rel} must not use unsafe HTML APIs`);
    assert.doesNotMatch(src, /\bglobalThis\.confirm\s*\(/, `${rel} must not call globalThis.confirm`);
    assert.doesNotMatch(src, /from\s+['"]node:/, `${rel} must not import node:*`);
  }
  for (const shared of ['src/ui/shared/new-run-dialog.mjs', 'src/ui/shared/settings-index.mjs']) {
    const src = readFileSync(join(REPO_ROOT, shared), 'utf8');
    assert.doesNotMatch(src, /from\s+['"]react['"]/, `${shared} must accept React via factory instead of importing react directly`);
  }
  const backdropCount = (NATIVE_STYLES.match(/backdrop-filter/g) || []).length;
  assert.equal(backdropCount, 0, `NATIVE_STYLES must contain zero backdrop-filter rules (found ${backdropCount})`);
  assert.match(NATIVE_STYLES, /overscroll-behavior:contain/);
  assert.match(NATIVE_STYLES, /\[data-agysub-root="aux-pane"\][^{]*\{[^}]*isolation:isolate;contain:layout paint style/);
  assert.doesNotMatch(NATIVE_STYLES, /\.asub-trace-ax-hint\b/, 'unused .asub-trace-ax-hint CSS rule must be removed');
});

// ---------------------------------------------------------------------------
// 6. Track N3-B: Unified Activity Trace across Claude / Codex / agy / Gemini
// ---------------------------------------------------------------------------
function expandTree(node) {
  if (node == null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(expandTree);
  if (typeof node.type === 'function') {
    try {
      return expandTree(node.type(node.props || {}));
    } catch {
      return node;
    }
  }
  if (node.props && node.props.children !== undefined) {
    return { ...node, props: { ...node.props, children: expandTree(node.props.children) } };
  }
  return node;
}

function makeWorkspaceFakeStore({ session, run, events }) {
  const details = new Map([[session.sessionId, { session, runs: [run], latestRunEvents: events }]]);
  const runEvents = new Map([[run.runId, events]]);
  return {
    state: {
      sessions: [session],
      details,
      runEvents,
      runEventVersions: new Map([[run.runId, 1]]),
      queuedBySession: new Map(),
      runPrompts: new Map(),
      hostNativeSubagents: [],
      settings: createDefaultSettings(),
      modelCatalog: null,
      status: null,
      probes: {}
    },
    getRevision: () => 1,
    getSliceVersion: () => 1,
    subscribe: () => () => {},
    loadSessionDetail: async () => details.get(session.sessionId),
    loadRunEvents: async () => events,
    loadRunPrompt: async () => ({ prompt: '' }),
    isDetailLoading: () => false,
    liveIdleMs: () => 0
  };
}

test('N3B-1: AX-only trace removes redundant desktop summary hint while preserving graceful title', () => {
  const events = Array.from({ length: 4 }, (_, i) => ({
    seq: i + 1,
    itemId: `ax-${i}`,
    type: 'thinking_done',
    status: 'done',
    payload: { source: 'gemini-desktop-ax', text: `阶段 ${i + 1}：核查状态` }
  }));
  const harness = createHookHarness();
  const UI = createUiKit({ React: harness.R });
  const Widgets = createSharedWidgets(UI);
  const session = { sessionId: 's-n3b-ax', backend: 'gemini-desktop', status: 'completed', latestRunId: 'r-n3b-ax' };
  const run = { runId: 'r-n3b-ax', turn: 1, backend: 'gemini-desktop', status: 'completed', promptSummary: '检查状态' };
  const store = makeWorkspaceFakeStore({ session, run, events });
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter: { currentConversationId: () => '' } });
  const tree = expandTree(harness.render(SubagentWorkspaceView, { initialSessionId: 's-n3b-ax', mode: 'docked' }));
  const trace = findAllElements(tree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'))[0];
  assert.ok(trace, 'activity_trace must render for AX-only run');
  assert.equal(trace.props['data-ax-only'], 'true');
  assert.match(textOf(trace), /执行过程 · 4 步/);
  assert.doesNotMatch(textOf(trace), /本轮仅采集到桌面执行摘要/);
  assert.equal(findAllElements(trace, n => n.props?.className === 'asub-trace-ax-hint').length, 0);
});

test('N3B-2: Claude / Codex / agy unify onto activity_trace with .asub-trace-thinking, clamp toggle, Chinese tool verbs, web count & thinking-only titles', () => {
  const longThinking = [
    '第一段：先梳理当前项目的模块依赖和边界条件，确认修改范围不触及外部契约。',
    '第二段：检查 workspace.mjs 中的渲染状态机，确保展开/折叠与自动滚动逻辑保持一致。',
    '第三段：核对样式表中的 .asub-trace-thinking 规则，避免引入新的 backdrop-filter。',
    '第四段：验证所有工具名称（Read/Edit/Write/Bash/Grep/Glob/LS/WebSearch/WebFetch/MCP）都能映射到统一中文动词。',
    '第五段：确认思考文本在运行中不被截断，而在已完成且超过 400 字或超过 6 行时提供局部折叠与展开按钮。',
    '第六段：准备补充单元测试，覆盖 Claude、Codex、Antigravity CLI 与 Gemini Desktop 四个后端。',
    '第七段：最后执行 npm run build 与全量回归测试确认零回退。'
  ].join('\n\n');
  assert.ok(longThinking.length > 200 && longThinking.split('\n').length > 6);

  const mixedEvents = [
    { seq: 1, itemId: 'th-1', type: 'thinking_done', status: 'done', payload: { text: longThinking } },
    { seq: 2, itemId: 'tl-1', type: 'tool_call_done', status: 'done', payload: { name: 'Read', target: '/repo/src/index.mjs', durationMs: 42 } },
    { seq: 3, itemId: 'tl-2', type: 'tool_call_done', status: 'done', payload: { name: 'WebSearch', target: 'node test runner', durationMs: 620 } },
    { seq: 4, itemId: 'tl-3', type: 'tool_call_done', status: 'done', payload: { name: 'Edit', target: '/repo/src/index.mjs', durationMs: 110 } },
    { seq: 5, itemId: 'tx-1', type: 'text_done', status: 'done', payload: { text: '中间回复分段。' } },
    { seq: 6, itemId: 'tl-4', type: 'tool_call_done', status: 'done', payload: { name: 'Bash', target: 'npm test', durationMs: 1200 } }
  ];

  // All 3 non-Gemini backends produce unified activity_trace segments split by text_done
  for (const backend of ['claude', 'codex', 'agy']) {
    const segs = buildRunSegments(mixedEvents, { backend, isRunning: false });
    assert.equal(segs.length, 3, `${backend} should split into trace -> text -> trace`);
    assert.equal(segs[0].type, 'activity_trace');
    assert.equal(segs[0].counts.total, 3);
    assert.equal(segs[0].counts.read, 1);
    assert.equal(segs[0].counts.web, 1);
    assert.equal(segs[0].counts.edit, 1);
    assert.equal(segs[0].counts.thinkingCount, 1);
    assert.equal(segs[0].entries[0].kind, 'thinking');
    assert.equal(segs[1].type, 'text');
    assert.equal(segs[2].type, 'activity_trace');
    assert.equal(segs[2].counts.command, 1);
  }

  // Render Claude completed turn: summary includes 联网 1, expanding shows .asub-trace-thinking clamped + toggle + Chinese action verbs
  const harness = createHookHarness();
  const UI = createUiKit({ React: harness.R });
  const Widgets = createSharedWidgets(UI);
  const session = { sessionId: 's-claude-trace', backend: 'claude', status: 'completed', cwd: '/repo', latestRunId: 'r-claude-trace' };
  const run = { runId: 'r-claude-trace', turn: 1, backend: 'claude', status: 'completed', promptSummary: '重构时间线' };
  const store = makeWorkspaceFakeStore({ session, run, events: mixedEvents.slice(0, 4) });
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter: { currentConversationId: () => '' } });
  let tree = expandTree(harness.render(SubagentWorkspaceView, { initialSessionId: 's-claude-trace', mode: 'docked' }));
  let trace = findAllElements(tree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'))[0];
  assert.ok(trace);
  const head = findAllElements(trace, n => n.props?.className === 'asub-trace-head')[0];
  assert.match(textOf(head), /联网 1/);
  assert.match(textOf(head), /读 1/);
  assert.match(textOf(head), /改 1/);

  // Open trace
  head.props.onClick({ preventDefault() {} });
  tree = expandTree(harness.render(SubagentWorkspaceView, { initialSessionId: 's-claude-trace', mode: 'docked' }));
  trace = findAllElements(tree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'))[0];
  const thinkEl = findAllElements(trace, n => n.props?.className === 'asub-trace-thinking')[0];
  assert.ok(thinkEl, 'non-AX thinking renders as .asub-trace-thinking');
  assert.equal(thinkEl.props['data-clamped'], 'true', 'long completed thinking block is locally clamped');
  const toggleBtn = findAllElements(thinkEl, n => n.props?.className === 'asub-trace-thinking-toggle')[0];
  assert.ok(toggleBtn, 'long completed thinking shows expand toggle');
  assert.match(textOf(toggleBtn), /展开完整思考（\d+ 字）/);

  // Click expand toggle -> unclamps and switches label to 收起思考
  toggleBtn.props.onClick();
  tree = expandTree(harness.render(SubagentWorkspaceView, { initialSessionId: 's-claude-trace', mode: 'docked' }));
  trace = findAllElements(tree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'))[0];
  const expandedThink = findAllElements(trace, n => n.props?.className === 'asub-trace-thinking')[0];
  assert.equal(expandedThink.props['data-clamped'], undefined);
  const collapseBtn = findAllElements(expandedThink, n => n.props?.className === 'asub-trace-thinking-toggle')[0];
  assert.equal(textOf(collapseBtn), '收起思考');

  // Tool rows show unified Chinese action verbs
  const actLabels = findAllElements(trace, n => n.props?.className === 'asub-trace-act').map(textOf);
  assert.deepEqual(actLabels, ['读取', '联网', '编辑']);
  assert.equal(shortToolAction('mcp__filesystem__read_file'), '读取');
  assert.equal(shortToolAction('mcp__github__create_issue'), '写入');
  assert.equal(shortToolAction('custom_mcp_tool'), '调用');

  // Thinking-only run titles: 正在思考… while running (never clamped), 思考过程 · N 字 when done
  const hThinkRun = createHookHarness();
  const sThinkRun = { sessionId: 's-th-run', backend: 'codex', status: 'running', latestRunId: 'r-th-run' };
  const rThinkRun = { runId: 'r-th-run', turn: 1, backend: 'codex', status: 'running', promptSummary: '分析架构' };
  const evThinkRun = [{ seq: 1, itemId: 'th-live', type: 'thinking_delta', status: 'running', payload: { text: longThinking } }];
  const wsRun = createWorkspaceView({ UI: createUiKit({ React: hThinkRun.R }), Widgets: createSharedWidgets(createUiKit({ React: hThinkRun.R })), store: makeWorkspaceFakeStore({ session: sThinkRun, run: rThinkRun, events: evThinkRun }), adapter: { currentConversationId: () => '' } });
  const runTree = expandTree(hThinkRun.render(wsRun.SubagentWorkspaceView, { initialSessionId: 's-th-run', mode: 'docked' }));
  const runTrace = findAllElements(runTree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'))[0];
  assert.match(textOf(findAllElements(runTrace, n => n.props?.className === 'asub-trace-head')[0]), /正在思考…/);
  const liveThink = findAllElements(runTrace, n => n.props?.className === 'asub-trace-thinking')[0];
  assert.equal(liveThink.props['data-clamped'], undefined, 'running thinking block must never be clamped');

  const hThinkDone = createHookHarness();
  const sThinkDone = { sessionId: 's-th-done', backend: 'agy', status: 'completed', latestRunId: 'r-th-done' };
  const rThinkDone = { runId: 'r-th-done', turn: 1, backend: 'agy', status: 'completed', promptSummary: '分析架构' };
  const evThinkDone = [{ seq: 1, itemId: 'th-done', type: 'thinking_done', status: 'done', payload: { text: '简短思考内容' } }];
  const uiDone = createUiKit({ React: hThinkDone.R });
  const wsDone = createWorkspaceView({ UI: uiDone, Widgets: createSharedWidgets(uiDone), store: makeWorkspaceFakeStore({ session: sThinkDone, run: rThinkDone, events: evThinkDone }), adapter: { currentConversationId: () => '' } });
  const doneTree = expandTree(hThinkDone.render(wsDone.SubagentWorkspaceView, { initialSessionId: 's-th-done', mode: 'docked' }));
  const doneTrace = findAllElements(doneTree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'))[0];
  assert.equal(doneTrace.props['data-thinking-only'], 'true');
  assert.match(textOf(findAllElements(doneTrace, n => n.props?.className === 'asub-trace-head')[0]), /思考过程 · 6 字/);
});

test('N3B-3: >=10 tools on non-Gemini backend renders filter pills and filters rows accurately', () => {
  const events = [
    ...Array.from({ length: 7 }, (_, i) => ({
      seq: i + 1,
      itemId: `rd-${i}`,
      type: 'tool_call_done',
      status: 'done',
      payload: { name: 'Read', target: `/repo/src/f${i}.mjs`, durationMs: 15 }
    })),
    { seq: 8, itemId: 'ed-1', type: 'tool_call_done', status: 'done', payload: { name: 'Edit', target: '/repo/src/app.mjs', durationMs: 40 } },
    { seq: 9, itemId: 'sh-neutral', type: 'tool_call_done', status: 'error', payload: { name: 'Bash', target: 'rg nope src/', isError: true, exitCode: 1, classification: { displayState: 'neutral', displayLabel: '无匹配 (exit 1)' } } },
    { seq: 10, itemId: 'sh-err', type: 'tool_call_done', status: 'error', payload: { name: 'Bash', target: 'npm test', isError: true, exitCode: 2, classification: { displayState: 'error', displayLabel: '退出码 2' } } }
  ];
  const harness = createHookHarness();
  const UI = createUiKit({ React: harness.R });
  const Widgets = createSharedWidgets(UI);
  const session = { sessionId: 's-codex-10', backend: 'codex', status: 'completed', cwd: '/repo', latestRunId: 'r-codex-10' };
  const run = { runId: 'r-codex-10', turn: 1, backend: 'codex', status: 'completed', promptSummary: '批量检查' };
  const store = makeWorkspaceFakeStore({ session, run, events });
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter: { currentConversationId: () => '' } });
  let tree = expandTree(harness.render(SubagentWorkspaceView, { initialSessionId: 's-codex-10', mode: 'docked' }));
  let trace = findAllElements(tree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'))[0];
  assert.equal(trace.props.open, undefined, 'completed 10-tool trace defaults to collapsed');

  // Open trace -> 3 filter pills appear (全部(10), 变更与命令(3), 异常(1) — neutral exit-1 excluded from error count)
  findAllElements(trace, n => n.props?.className === 'asub-trace-head')[0].props.onClick({ preventDefault() {} });
  tree = expandTree(harness.render(SubagentWorkspaceView, { initialSessionId: 's-codex-10', mode: 'docked' }));
  trace = findAllElements(tree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'))[0];
  const pills = findAllElements(trace, n => n.props?.className === 'asub-trace-filter');
  assert.deepEqual(pills.map(textOf), ['全部(10)', '变更与命令(3)', '异常(1)']);

  // Click 变更与命令(3)
  pills[1].props.onClick();
  tree = expandTree(harness.render(SubagentWorkspaceView, { initialSessionId: 's-codex-10', mode: 'docked' }));
  trace = findAllElements(tree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'))[0];
  assert.equal(findAllElements(trace, n => n.props?.['data-trace-row'] === 'true').length, 3);

  // Click 异常(1)
  findAllElements(trace, n => n.props?.['data-filter'] === 'error')[0].props.onClick();
  tree = expandTree(harness.render(SubagentWorkspaceView, { initialSessionId: 's-codex-10', mode: 'docked' }));
  trace = findAllElements(tree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'))[0];
  const errRows = findAllElements(trace, n => n.props?.['data-trace-row'] === 'true');
  assert.equal(errRows.length, 1);
  assert.match(textOf(errRows[0]), /退出 2/);
});

// ---------------------------------------------------------------------------
// 7. Batch N Review Fixes & UX Polish (A1-A2, B1-B5, C1-C4)
// ---------------------------------------------------------------------------
test('N4-A1: activity_trace uses in-flow windowing with no nested scroll (16 running / 40 completed)', () => {
  assert.doesNotMatch(NATIVE_STYLES, /\.asub-trace-body\{[^}]*max-height/, '.asub-trace-body must not set max-height');
  assert.doesNotMatch(NATIVE_STYLES, /\.asub-trace-body\{[^}]*overflow-y:auto/, '.asub-trace-body must not create nested scroll');
  assert.match(NATIVE_STYLES, /\.asub-trace-expand-more\{/);

  // Running with 24 tools -> latest 16 shown + top "展开更早的 8 项操作"
  const runEvents = Array.from({ length: 24 }, (_, i) => ({
    seq: i + 1,
    itemId: `rt-${i}`,
    type: 'tool_call_done',
    status: 'done',
    payload: { name: 'Read', target: `/repo/f${i}.mjs`, durationMs: 10 }
  }));
  const hRun = createHookHarness();
  const uiRun = createUiKit({ React: hRun.R });
  const sRun = { sessionId: 's-win-run', backend: 'codex', status: 'running', cwd: '/repo', latestRunId: 'r-win-run' };
  const rRun = { runId: 'r-win-run', turn: 1, backend: 'codex', status: 'running', promptSummary: '运行窗口测试' };
  const wsRun = createWorkspaceView({ UI: uiRun, Widgets: createSharedWidgets(uiRun), store: makeWorkspaceFakeStore({ session: sRun, run: rRun, events: runEvents }), adapter: { currentConversationId: () => '' } });
  let tree = expandTree(hRun.render(wsRun.SubagentWorkspaceView, { initialSessionId: 's-win-run', mode: 'docked' }));
  let trace = findAllElements(tree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'))[0];
  assert.equal(findAllElements(trace, n => n.props?.['data-trace-row'] === 'true').length, 16);
  const expandEarlier = findAllElements(trace, n => n.props?.['data-testid'] === 'agysub-trace-expand-earlier')[0];
  assert.ok(expandEarlier, 'running trace >16 items must show expand-earlier button');
  assert.match(textOf(expandEarlier), /展开更早的 8 项操作/);
  expandEarlier.props.onClick();
  tree = expandTree(hRun.render(wsRun.SubagentWorkspaceView, { initialSessionId: 's-win-run', mode: 'docked' }));
  trace = findAllElements(tree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'))[0];
  assert.equal(findAllElements(trace, n => n.props?.['data-trace-row'] === 'true').length, 24);

  // Completed with 55 tools -> opened shows 40 + bottom "显示其余 15 项"
  const doneEvents = Array.from({ length: 55 }, (_, i) => ({
    seq: i + 1,
    itemId: `dt-${i}`,
    type: 'tool_call_done',
    status: 'done',
    payload: { name: 'Read', target: `/repo/d${i}.mjs`, durationMs: 5 }
  }));
  const hDone = createHookHarness();
  const uiDone = createUiKit({ React: hDone.R });
  const sDone = { sessionId: 's-win-done', backend: 'claude', status: 'completed', cwd: '/repo', latestRunId: 'r-win-done' };
  const rDone = { runId: 'r-win-done', turn: 1, backend: 'claude', status: 'completed', promptSummary: '完成窗口测试' };
  const wsDone = createWorkspaceView({ UI: uiDone, Widgets: createSharedWidgets(uiDone), store: makeWorkspaceFakeStore({ session: sDone, run: rDone, events: doneEvents }), adapter: { currentConversationId: () => '' } });
  let dTree = expandTree(hDone.render(wsDone.SubagentWorkspaceView, { initialSessionId: 's-win-done', mode: 'docked' }));
  let dTrace = findAllElements(dTree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'))[0];
  findAllElements(dTrace, n => n.props?.className === 'asub-trace-head')[0].props.onClick({ preventDefault() {} });
  dTree = expandTree(hDone.render(wsDone.SubagentWorkspaceView, { initialSessionId: 's-win-done', mode: 'docked' }));
  dTrace = findAllElements(dTree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'))[0];
  assert.equal(findAllElements(dTrace, n => n.props?.['data-trace-row'] === 'true').length, 40);
  const expandMore = findAllElements(dTrace, n => n.props?.['data-testid'] === 'agysub-trace-expand-more')[0];
  assert.ok(expandMore, 'completed trace >40 items must show expand-more button');
  assert.match(textOf(expandMore), /显示其余 15 项/);
  expandMore.props.onClick();
  dTree = expandTree(hDone.render(wsDone.SubagentWorkspaceView, { initialSessionId: 's-win-done', mode: 'docked' }));
  dTrace = findAllElements(dTree, n => n.type === 'details' && String(n.props?.className || '').includes('asub-trace'))[0];
  assert.equal(findAllElements(dTrace, n => n.props?.['data-trace-row'] === 'true').length, 55);
});

test('N4-A2: useArchivePreview passes hostKind and Overview/Workspace remove gray archive confirmation box', async () => {
  const rpcCalls = [];
  const fakeStore = {
    request: async (method, params) => {
      rpcCalls.push({ method, params });
      if (method === 'sessions.previewArchive') return { digest: 'dig-1', eligibleCount: 3 };
      if (method === 'sessions.clearFinished') return { archived: 3 };
      return {};
    },
    refreshSessions: async () => {}
  };
  const h = createHookHarness();
  let api;
  function Probe() {
    api = useArchivePreview(h.R, fakeStore, '', 'all', 'claude-code');
    return null;
  }
  h.render(Probe);
  await api.activate();
  assert.equal(rpcCalls[0].method, 'sessions.previewArchive');
  assert.equal(rpcCalls[0].params.hostKind, 'claude-code');
  h.render(Probe);
  assert.equal(api.count, 3);
  await api.activate();
  assert.equal(rpcCalls[1].method, 'sessions.clearFinished');
  assert.equal(rpcCalls[1].params.hostKind, 'claude-code');

  const ovSrc = readFileSync(join(REPO_ROOT, 'src/ui/native/components/overview-and-aux.mjs'), 'utf8');
  const wsSrc = readFileSync(join(REPO_ROOT, 'src/ui/native/components/workspace.mjs'), 'utf8');
  assert.doesNotMatch(ovSrc, /asub-scope/, 'overview must not render gray .asub-scope box for archive confirmation');
  assert.match(ovSrc, /OVERVIEW_CLEARED_KEY/, 'overview broom performs instant local list sweep');
  assert.doesNotMatch(ovSrc, /sessions\.clearFinished/, 'overview broom does not archive sessions in DB');
  assert.doesNotMatch(wsSrc, /asub-archive-notice/, 'workspace must not render gray .asub-archive-notice box');
  assert.match(wsSrc, /asub-archive-error/, 'workspace keeps red error banner for archive errors');
});

test('N4-B1: embedded web panel strips hostKind, hides host selector and skips recent folders without that capability', async () => {
  const forwarded = [];
  const fakeApp = {
    getHostCapabilities: () => ({ serverResources: true, serverTools: true }),
    getHostContext: () => ({ availableDisplayModes: ['inline'] }),
    callServerTool: async ({ name, arguments: args }) => {
      forwarded.push({ name, args });
      return { content: [{ type: 'text', text: JSON.stringify({ sessionId: 's1', runId: 'r1' }) }] };
    }
  };
  const panelCall = createPanelCall(fakeApp);
  await panelCall('runs.start', { backend: 'codex', cwd: '/repo', prompt: 'hi', hostKind: 'cursor' });
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].name, 'subagent_run');
  assert.equal('hostKind' in forwarded[0].args, false, 'panel-api must strip hostKind before forwarding runs.start');

  const mainSrc = readFileSync(join(REPO_ROOT, 'src/ui/web/main.mjs'), 'utf8');
  assert.match(mainSrc, /renderHome:canStart&&\(!embedded\|\|creating\)\?/, 'panel creation requires a writable host');
  assert.match(mainSrc, /newRun&&canList&&h\(NewRunDialog/, 'recovery drafts open the shared dialog');

  const rpcCalls = [];
  const h = createHookHarness({ runEffects: true });
  const NewRunDialog = createNewRunDialog({ React: h.R });
  const store = {
    state: { settings: createDefaultSettings(), sessions: [], probes: {}, modelCatalog: null },
    subscribe: () => () => {},
    request: async (method, params) => { rpcCalls.push({ method, params }); return { sessionId: 's-emb', runId: 'r-emb' }; }
  };
  const tree = expandTree(h.render(NewRunDialog, { open: true, embedded: true, store, onClose: () => {} }));
  assert.equal(findAllElements(tree, n => n.props?.['data-testid'] === 'agysub-new-run-host').length, 0, 'embedded NewRunDialog must hide hostKind selector');
  assert.equal(rpcCalls.some(c => c.method === 'workspaces.recent'), false, 'unavailable recent folders are not requested');
});

test('N4-B2: NewRunDialog sync inflight lock, valid sessionId/runId receipt check, formatRunStartError & native createSubmission', async () => {
  assert.match(formatRunStartError({ code: 'invalid-cwd' }), /工作目录无效或不存在/);
  assert.match(formatRunStartError({ code: 'cwd-required' }), /请填写有效的工作目录/);
  assert.match(formatRunStartError({ code: 'backend-disabled' }), /已停用/);
  assert.match(formatRunStartError({ code: 'backend-unavailable' }), /暂不可用/);
  assert.match(formatRunStartError({ code: 'invalid-host-kind' }), /归属平台参数无效/);
  assert.match(formatRunStartError({ code: 'concurrent-source-writer' }), /已经有写任务在跑/);
  assert.match(formatRunStartError({ code: 'unsupported-permission' }), /不支持这项权限/);
  assert.match(formatRunStartError({ code: 'worktree-dirty' }), /独立工作区/);

  // Double-click lock + incomplete receipt keeps dialog open
  let resolveCall;
  let callCount = 0;
  let closed = false;
  const h = createHookHarness();
  const NewRunDialog = createNewRunDialog({ React: h.R });
  const store = {
    state: { settings: createDefaultSettings(), sessions: [{ cwd: '/Users/demo/repo' }], probes: {}, modelCatalog: null },
    subscribe: () => () => {},
    request: (method) => {
      if (method === 'runs.start') {
        callCount++;
        return new Promise(res => { resolveCall = res; });
      }
      return Promise.resolve({ items: [] });
    }
  };
  const props = { open: true, store, defaultCwd: '/Users/demo/repo', onClose: () => { closed = true; } };
  let tree = expandTree(h.render(NewRunDialog, props));
  const cwdInput = findAllElements(tree, n => n.type === 'input' && n.props?.name === 'cwd')[0];
  cwdInput.props.onChange({ target: { value: '/Users/demo/repo' } });
  const promptEl = findAllElements(tree, n => n.type === 'textarea' && n.props?.name === 'prompt')[0];
  promptEl.props.onChange({ target: { value: 'hello world' } });
  tree = expandTree(h.render(NewRunDialog, props));
  const formEl = findAllElements(tree, n => n.type === 'form')[0];
  const p1 = formEl.props.onSubmit({ preventDefault() {} });
  const p2 = formEl.props.onSubmit({ preventDefault() {} }); // sync double-submit before state rerender
  assert.equal(callCount, 1, 'inflightRef must prevent duplicate runs.start on rapid double click');
  resolveCall({ sessionId: 'only-session-no-run' });
  await Promise.all([p1, p2]);
  assert.equal(closed, false, 'dialog must stay open when response lacks valid runId');
  tree = expandTree(h.render(NewRunDialog, props));
  assert.match(textOf(tree), /派发结果不完整/);

  const idxSrc = readFileSync(join(REPO_ROOT, 'src/ui/native/index.mjs'), 'utf8');
  assert.match(idxSrc, /createSubmission/, 'native index.mjs must wire createSubmission into NewRunDialog');
});

test('N4-B3: NewRunDialog syncs untouched defaults on async settings arrival and disables submit while loading', () => {
  const h = createHookHarness({ runEffects: true });
  const NewRunDialog = createNewRunDialog({ React: h.R });
  const store = {
    state: { settings: null, sessions: [], probes: {}, modelCatalog: null },
    subscribe: () => () => {},
    loadSettings: () => new Promise(() => {}),
    request: async () => ({ items: [] })
  };
  const props = { open: true, store, onClose: () => {} };
  let tree = expandTree(h.render(NewRunDialog, props));
  const submitLoading = findAllElements(tree, n => n.type === 'button' && n.props?.type === 'submit')[0];
  assert.equal(submitLoading.props.disabled, true, 'submit must be disabled while settings are loading');

  // Settings arrive asynchronously -> untouched backend/permission update
  const loaded = createDefaultSettings();
  loaded.global.defaultBackend = 'codex';
  loaded.platforms.codex.permissionCeiling = 'read-only';
  store.state.settings = loaded;
  tree = expandTree(h.render(NewRunDialog, props));
  tree = expandTree(h.render(NewRunDialog, props));
  const backendSel = findAllElements(tree, n => n.type === 'select' && n.props?.name === 'backend')[0];
  assert.equal(backendSel.props.value, 'codex', 'untouched backend must sync to loaded settings');
  const permSel = findAllElements(tree, n => n.type === 'select' && n.props?.name === 'permission')[0];
  assert.equal(permSel.props.value, 'read-only', 'untouched permission must sync to loaded settings');

  // SubagentsPage subscribes to 'settings'
  const idxSrc = readFileSync(join(REPO_ROOT, 'src/ui/native/index.mjs'), 'utf8');
  assert.match(idxSrc, /useStoreSlices\([^)]*\[['"]probes['"],\s*['"]settings['"]\]/, 'SubagentsPage must subscribe to settings slice');
});

test('N4-B4: .asub-live banner stays visible alongside active trace for diagnostic phases and alert text', () => {
  for (const [phase, detail] of [
    ['retrying', '正在重试第 2 次'],
    ['input_required', '等待补充上下文'],
    ['running', '权限拦截：等待批准']
  ]) {
    const traceEvs = [
      { seq: 1, itemId: 't1', type: 'tool_call_done', status: 'done', payload: { name: 'Read', target: '/repo/a.mjs', durationMs: 10 } },
      { seq: 2, itemId: 'status_line', type: 'status', status: 'running', payload: { phase, text: detail } }
    ];
    const h = createHookHarness();
    const ui = createUiKit({ React: h.R });
    const session = { sessionId: `s-diag-${phase}`, backend: 'codex', status: 'running', cwd: '/repo', latestRunId: `r-diag-${phase}`, latestStatusPhase: phase, latestStatusLine: detail };
    const run = { runId: `r-diag-${phase}`, turn: 1, backend: 'codex', status: 'running', promptSummary: '诊断测试', statusLine: detail };
    const ws = createWorkspaceView({ UI: ui, Widgets: createSharedWidgets(ui), store: makeWorkspaceFakeStore({ session, run, events: traceEvs }), adapter: { currentConversationId: () => '' } });
    const tree = expandTree(h.render(ws.SubagentWorkspaceView, { initialSessionId: session.sessionId, mode: 'docked' }));
    const liveBanner = findAllElements(tree, n => String(n.props?.className || '').includes('asub-live'))[0];
    assert.ok(liveBanner, `.asub-live must remain visible for diagnostic phase=${phase} detail=${detail}`);
  }
});

test('N4-B5: SettingsView isolated slot 前往 obeys dirty guard and SidebarNavLink uses requestExitFullPage', () => {
  const h = createHookHarness();
  const UI = createUiKit({ React: h.R });
  const Widgets = createSharedWidgets(UI);
  const settings = createDefaultSettings();
  const status = {
    slots: {
      isolated: [{ slotIndex: 1, state: 'busy', sessionId: 's-slot-1', cwd: '/repo/a' }]
    }
  };
  const fakeStore = {
    state: { settings, probes: {}, status, modelCatalog: null, sessions: [] },
    getRevision: () => 1,
    getSliceVersion: () => 1,
    subscribe: () => () => {},
    request: async () => ({}),
    loadSettings: async () => settings
  };
  const { SettingsView } = createSettingsView({ UI, Widgets, store: fakeStore, adapter: {} });
  const navCalls = [];
  let cancelCount = 0;
  const props = {
    onNavigateSession: id => navCalls.push(id),
    onCancelLeave: () => { cancelCount++; }
  };
  settingsPage.open('global');
  let tree = expandTree(h.render(SettingsView, props));
  // Toggle a switch to make form dirty
  const switchBtn = findAllElements(tree, n => n.props?.role === 'switch' && typeof n.props?.onClick === 'function')[0];
  assert.ok(switchBtn, 'should find a switch to dirty settings');
  switchBtn.props.onClick();
  settingsPage.open('health');
  tree = expandTree(h.render(SettingsView, props));

  // Click isolated slot "前往" -> should show leave guard instead of navigating directly
  const gotoBtn = findAllElements(tree, n => n.props?.['data-testid'] === 'agysub-settings-isolated-jump')[0];
  assert.ok(gotoBtn, 'isolated slot should render 前往 button');
  gotoBtn.props.onClick();
  assert.equal(navCalls.length, 0, '前往 must not navigate immediately when settings are dirty');
  tree = expandTree(h.render(SettingsView, props));
  const continueBtn = findAllElements(tree, n => n.type === 'button' && textOf(n) === '继续编辑')[0];
  assert.ok(continueBtn, 'dirty guard must appear on 前往 click');
  continueBtn.props.onClick();
  assert.equal(cancelCount, 1, '继续编辑 must invoke onCancelLeave');

  // Re-trigger 前往 and click 放弃并返回 -> calls onNavigateSession('s-slot-1')
  tree = expandTree(h.render(SettingsView, props));
  findAllElements(tree, n => n.props?.['data-testid'] === 'agysub-settings-isolated-jump')[0].props.onClick();
  tree = expandTree(h.render(SettingsView, props));
  const discardBtn = findAllElements(tree, n => n.type === 'button' && textOf(n) === '放弃并返回')[0];
  assert.ok(discardBtn);
  discardBtn.props.onClick();
  assert.deepEqual(navCalls, ['s-slot-1'], 'discarding from 前往 guard must navigate to target session');

  const ovSrc = readFileSync(join(REPO_ROOT, 'src/ui/native/components/overview-and-aux.mjs'), 'utf8');
  assert.match(ovSrc, /requestExitFullPage/, 'SidebarNavLink must go through requestExitFullPage');
});

test('N4-C1: file_change maps to edit kind and Chinese verb 编辑', () => {
  assert.equal(classifyTraceToolKind('file_change'), 'edit');
  assert.equal(shortToolAction('file_change'), '编辑');
});

test('N4-C2: docked conversation filters exclude non-antigravity unattributed running sessions', () => {
  const wsSrc = readFileSync(join(REPO_ROOT, 'src/ui/native/components/workspace.mjs'), 'utf8');
  assert.match(wsSrc, /\(s\.hostKind && s\.hostKind !== 'antigravity'\)/, 'filteredSessions must gate unattributed running sessions on antigravity hostKind');
  assert.match(wsSrc, /!s\.conversationId && s\.hostKind && s\.hostKind !== 'antigravity'/, 'dockedSwitchSessions must gate unattributed running sessions on antigravity hostKind');
});

test('N4-C3: throwing localStorage getter is safe, workspaces.recent avoids unverified flash, IME & dialog shortcuts guarded', () => {
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() { throw new Error('SecurityError'); }
  });
  try {
    assert.equal(readRememberedHostKind(), 'workbench');
    assert.doesNotThrow(() => writeRememberedHostKind('cursor'));
    assert.equal(readRememberedFullPageTab(), 'workspace');
    assert.doesNotThrow(() => writeRememberedFullPageTab('settings'));
  } finally {
    if (origDesc) Object.defineProperty(globalThis, 'localStorage', origDesc);
    else delete globalThis.localStorage;
  }

  // Pending workspaces.recent must NOT flash unverified session dir before RPC resolves
  const h = createHookHarness({ runEffects: true });
  const NewRunDialog = createNewRunDialog({ React: h.R });
  const store = {
    state: { settings: createDefaultSettings(), sessions: [{ cwd: '/Users/demo/unverified-session-dir' }], probes: {}, modelCatalog: null },
    subscribe: () => () => {},
    request: () => new Promise(() => {}) // stays pending
  };
  const tree = expandTree(h.render(NewRunDialog, { open: true, store, onClose: () => {} }));
  const chips = findAllElements(tree, n => String(n.props?.className || '').includes('asub-cwd-chip'));
  assert.equal(chips.length, 0, 'pending workspaces.recent must not flash unverified session dirs as chips');

  // Guard checks in source for IME isComposing/repeat and modal dialog shortcut isolation
  const dlgSrc = readFileSync(join(REPO_ROOT, 'src/ui/shared/new-run-dialog.mjs'), 'utf8');
  assert.match(dlgSrc, /!e\.isComposing && !e\.nativeEvent\?\.isComposing && e\.keyCode !== 229 && !e\.repeat/);
  const wsSrc = readFileSync(join(REPO_ROOT, 'src/ui/native/components/workspace.mjs'), 'utf8');
  assert.match(wsSrc, /\[role="dialog"\]\[aria-modal="true"\]/);
});

test('N4-C4: stylesheet scoping, 3-column host filter grid, and <=560px header compression', () => {
  const webCss = readFileSync(join(REPO_ROOT, 'src/ui/web/styles.css'), 'utf8');
  assert.match(webCss, /#app :where\(:is\(\.bar,\.shade\) button/, 'web styles.css must lower generic button specificity with :where()');
  assert.match(webCss, /#app \.asub-dialog-card button\.asub-cwd-chip/, 'web styles.css must scope dialog cwd chip buttons');
  assert.match(NATIVE_STYLES, /\.asub-dialog-card button\.asub-cwd-chip/, 'NATIVE_STYLES must scope dialog cwd chip buttons');
  assert.match(NATIVE_STYLES, /\.asub-hist-hosts\{display:grid;grid-template-columns:repeat\(6,minmax\(0,1fr\)\)/, 'host filter grid must use 6-track 2+3 layout');
  assert.match(NATIVE_STYLES, /\.asub-hist-hosts \.asub-scope-btn:nth-child\(-n\+2\)\{grid-column:span 3\}/, 'top row spans 全部 + 工作台 across 2 halves');
  assert.match(NATIVE_STYLES, /max-width:\s*560px/, 'NATIVE_STYLES must include <=560px narrow header compression');
});
