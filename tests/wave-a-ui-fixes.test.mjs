import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createUsageInsightsPanel } from '../src/ui/native/components/usage-insights-panel.mjs';
import { createBlockerQuestionCard, getBlockerQuestion } from '../src/ui/native/components/blocker-question-card.mjs';
import { createSharedWidgets, isRunningStatus, statusTone } from '../src/ui/native/shared.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { STATUS_META, classifyStatusLane } from '../src/ui/shared/status-meta.mjs';
import {
  connect as panelConnect,
  dispose as panelDispose,
  disconnect as panelDisconnect,
  syncInlineAutoResize,
  _resetPanelStateForTest
} from '../src/ui/web/panel.mjs';
import { createMiniReact, findAll, findByTestId as byId, textOf } from './gemini-settings-harness.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function mockStorage(t) {
  const map = new Map();
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: k => map.delete(k)
    }
  });
  t.after(() => {
    if (prev) Object.defineProperty(globalThis, 'localStorage', prev);
    else delete globalThis.localStorage;
  });
  return map;
}

function makeRow(id, conversationId = 'conv-A', status = 'completed', extra = {}) {
  return {
    sessionId: id,
    conversationId,
    title: id,
    backend: 'codex',
    status,
    updatedAt: 1000,
    latestRunId: 'run-' + id,
    ...extra
  };
}

function makeOverviewHarness(t, sessions, currentConvId = 'conv-A') {
  mockStorage(t);
  const { R, expand, flushEffects } = createMiniReact();
  const UI = createUiKit({ React: R });
  const adapter = { embedded: false, id: currentConvId, currentConversationId: () => adapter.id };
  const subscribedSlices = [];
  const store = createRpcStore({
    getConversationId: adapter.currentConversationId,
    transport(raw) {
      const { id } = JSON.parse(raw);
      queueMicrotask(() => store.receive(id, { sessions }));
    }
  });
  t.after(() => store.dispose());
  const origSubSlices = store.subscribeSlices.bind(store);
  store.subscribeSlices = (slices, fn) => {
    subscribedSlices.push([...slices]);
    return origSubSlices(slices, fn);
  };
  store.state.sessions = sessions;
  store.state.status = { daemonReady: true };
  store.state.daemonReady = true;

  const { OverviewSubagents } = createHostSurfaces({
    UI,
    store,
    adapter,
    Widgets: createSharedWidgets(UI),
    actions: { openFullPage: () => {} }
  });
  const overview = () => expand(R.createElement(OverviewSubagents), 'overview');
  return { overview, flushEffects, subscribedSlices, store };
}

const byClass = (tree, name) => findAll(tree, n => n.props?.className?.split(' ').includes(name));
const titles = tree => byClass(tree, 'asub-ov-row-title').map(textOf);

test('Overview Bug 1: broom sweeps stopped input_required, auth_required, paused_quota, failed, completed, interrupted rows while keeping running, starting, and active approval', t => {
  const rows = [
    makeRow('run-1', 'conv-A', 'running'),
    makeRow('start-1', 'conv-A', 'starting'),
    makeRow('appr-1', 'conv-A', 'waiting_approval'),
    makeRow('appr-phase', 'conv-A', 'running', { latestStatusPhase: 'approval_required' }),
    makeRow('input-1', 'conv-A', 'input_required'),
    makeRow('auth-1', 'conv-A', 'auth_required'),
    makeRow('quota-1', 'conv-A', 'paused_quota'),
    makeRow('fail-1', 'conv-A', 'failed'),
    makeRow('done-1', 'conv-A', 'completed'),
    makeRow('int-1', 'conv-A', 'interrupted')
  ];
  const { overview, flushEffects, subscribedSlices } = makeOverviewHarness(t, rows, 'conv-A');
  const tree1 = overview();
  flushEffects();
  // R22 slice isolation: OverviewSubagents must NOT subscribe to 'settings'
  assert.ok(!subscribedSlices.flat().includes('settings'), 'OverviewSubagents must not subscribe to settings slice');

  const broomBtn = byId(tree1, 'agysub-overview-clear');
  assert.ok(broomBtn, 'broom button should be visible');
  broomBtn.props.onClick();

  const tree2 = overview();
  assert.deepEqual(
    titles(tree2).sort(),
    ['appr-1', 'appr-phase', 'run-1', 'start-1'].sort(),
    'only running, starting, and active approval rows should remain after sweep'
  );
  assert.equal(byId(tree2, 'agysub-overview-clear'), null, 'broom button should disappear when no sweepable rows remain');
});

test('Overview Bug 2: otherConversations shows only active running, starting, or approval rows from other conversations', t => {
  const now = Date.now();
  const rows = [
    makeRow('mine-done', 'conv-A', 'completed', { updatedAt: now }),
    makeRow('other-running', 'conv-B', 'running', { updatedAt: now }),
    makeRow('other-starting', 'conv-B', 'starting', { updatedAt: now }),
    makeRow('other-approval', 'conv-B', 'waiting_approval', { updatedAt: now }),
    makeRow('other-approval-phase', 'conv-B', 'idle', { latestStatusPhase: 'approval_required', updatedAt: now }),
    makeRow('other-completed', 'conv-B', 'completed', { updatedAt: now }),
    makeRow('other-failed', 'conv-B', 'failed', { updatedAt: now }),
    makeRow('other-input', 'conv-B', 'input_required', { updatedAt: now }),
    makeRow('other-auth', 'conv-B', 'auth_required', { updatedAt: now }),
    makeRow('other-quota', 'conv-B', 'paused_quota', { updatedAt: now }),
    makeRow('other-interrupted', 'conv-B', 'interrupted', { updatedAt: now })
  ];
  const { overview, flushEffects } = makeOverviewHarness(t, rows, 'conv-A');
  const tree = overview();
  flushEffects();
  const visibleTitles = titles(tree);
  assert.ok(visibleTitles.includes('mine-done'));
  assert.ok(visibleTitles.includes('other-running'));
  assert.ok(visibleTitles.includes('other-starting'));
  assert.ok(visibleTitles.includes('other-approval'));
  assert.ok(visibleTitles.includes('other-approval-phase'));
  for (const excluded of ['other-completed', 'other-failed', 'other-input', 'other-auth', 'other-quota', 'other-interrupted']) {
    assert.ok(!visibleTitles.includes(excluded), `otherConversations must not show ${excluded}`);
  }
});

test('CSS focus-ring regression, neutral focus unification, light-dark outline, and UI redlines', () => {
  const nativeStyles = readFileSync(join(ROOT, 'src/ui/native/styles.mjs'), 'utf8');
  const releaseInfo = readFileSync(join(ROOT, 'src/ui/shared/release-info.mjs'), 'utf8');
  const webStyles = readFileSync(join(ROOT, 'src/ui/web/styles.css'), 'utf8');

  assert.ok(!nativeStyles.includes('.asub-blocker-card input:focus-visible'), 'broad blocker input focus rule must be removed');
  assert.ok(nativeStyles.includes('.asub-blocker-option input:focus-visible{outline:2px solid color-mix(in srgb,var(--foreground) 32%,transparent);outline-offset:1px}'));
  assert.ok(!/\.asub-handoff textarea:focus-visible\{[^}]*var\(--primary\)/.test(nativeStyles));
  assert.ok(!/\.asub-field:focus\{[^}]*var\(--primary\)/.test(nativeStyles));
  assert.ok(!/\.asub-dialog-card :is\(input:not\(\[type="checkbox"\]\),select,textarea\):focus\{[^}]*var\(--primary\)/.test(nativeStyles));

  assert.ok(!releaseInfo.includes('#2563eb'), 'hardcoded #2563eb fallback must be removed from release-info.mjs');

  assert.ok(webStyles.includes('--asub-float-outline:0 0 0 0.5px light-dark(transparent, var(--asub-hairline))'));
  assert.ok(!webStyles.includes('@media (prefers-color-scheme: dark)'), 'prefers-color-scheme media query for float-outline should be replaced with light-dark');
  assert.ok(!/\.shade :is\(input:not\(\[type="checkbox"\]\),select,textarea\):focus\{[^}]*var\(--primary\)/.test(webStyles));

  const uiFiles = [
    'src/ui/native/components/overview-and-aux.mjs',
    'src/ui/native/components/blocker-question-card.mjs',
    'src/ui/native/components/usage-insights-panel.mjs',
    'src/ui/native/components/settings-view.mjs',
    'src/ui/native/styles.mjs',
    'src/ui/native/shared.mjs',
    'src/ui/native/rpc-store.mjs',
    'src/ui/shared/status-meta.mjs',
    'src/ui/shared/release-info.mjs',
    'src/ui/web/styles.css',
    'src/ui/web/panel.mjs'
  ];
  for (const rel of uiFiles) {
    const content = readFileSync(join(ROOT, rel), 'utf8');
    assert.ok(!/\binnerHTML\b/.test(content), `${rel} must not use innerHTML`);
    assert.ok(!/\bdangerouslySetInnerHTML\b/.test(content), `${rel} must not use dangerouslySetInnerHTML`);
    assert.ok(!/\bwindow\.confirm\b/.test(content), `${rel} must not use window.confirm`);
    assert.ok(!/backdrop-filter/.test(content), `${rel} must not use backdrop-filter`);
    assert.ok(!/['"]node:/.test(content), `${rel} must not import node:*`);
  }
});

test('starting status is complete in shared.mjs and status-meta.mjs', () => {
  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React: R });
  const { StatusIcon } = createSharedWidgets(UI);
  assert.equal(isRunningStatus('starting'), true);
  assert.equal(statusTone('starting'), 'running');
  const iconTree = expand(R.createElement(StatusIcon, { status: 'starting' }), 'icon');
  const classes = findAll(iconTree, n => typeof n.props?.className === 'string').map(n => n.props.className);
  assert.ok(classes.some(c => c.includes('asub-spin')), 'StatusIcon for starting should spin');
  assert.deepEqual(STATUS_META.starting, { label: '启动中', cls: 'pill-running' });
  assert.equal(classifyStatusLane({ status: 'starting' }), 'active');
});

test('rpc-store: usage.insights capability gate, settingsRevision/statusRevision races, and state.status null guard', async t => {
  const sent = [];
  const store = createRpcStore({
    transport(raw) {
      sent.push(JSON.parse(raw));
    }
  });
  t.after(() => store.dispose());

  // usage.insights fails closed before handshake
  assert.equal(store.supportsMethod('usage.insights'), false);

  // Race 1: loadStatus out-of-order responses
  const pStatus1 = store.loadStatus();
  const pStatus2 = store.loadStatus();
  const reqS1 = sent.filter(m => m.method === 'status.get')[0];
  const reqS2 = sent.filter(m => m.method === 'status.get')[1];
  assert.ok(reqS1 && reqS2);

  // Resolve newer status first, then older status
  store.receive(reqS2.id, { daemonReady: true, version: '2.0', supportedMethods: ['usage.insights'] });
  await pStatus2;
  assert.equal(store.state.status.version, '2.0');
  assert.equal(store.supportsMethod('usage.insights'), true);

  store.receive(reqS1.id, { daemonReady: true, version: '1.0', supportedMethods: [] });
  await pStatus1;
  assert.equal(store.state.status.version, '2.0', 'stale loadStatus must not overwrite newer status');

  // Race 2: loadSettings vs saveSettings shared settingsRevision
  const pGet = store.loadSettings();
  const pSave = store.saveSettings({ global: { quotaDisplayMode: 'used' } }, 1);
  const reqGet = sent.find(m => m.method === 'settings.get');
  const reqSave = sent.find(m => m.method === 'settings.save');

  store.receive(reqSave.id, { settings: { version: 2, global: { quotaDisplayMode: 'used' } } });
  await pSave;
  assert.equal(store.state.settings.version, 2);
  assert.equal(store.state.status.quotaDisplayMode, 'used');

  store.receive(reqGet.id, { settings: { version: 1, global: { quotaDisplayMode: 'remaining' } } });
  await pGet;
  assert.equal(store.state.settings.version, 2, 'stale loadSettings must not overwrite newer saveSettings');

  // Null guard: saveSettings when state.status === null must not fabricate a partial state.status
  store.state.status = null;
  const pSaveNull = store.saveSettings({ global: { quotaDisplayMode: 'remaining' } }, 2);
  const reqSaveNull = sent.filter(m => m.method === 'settings.save')[1];
  store.receive(reqSaveNull.id, { settings: { version: 3, global: { quotaDisplayMode: 'remaining' } } });
  await pSaveNull;
  assert.equal(store.state.status, null, 'saveSettings must not create a partial state.status object when status is null');
});

test('UI P2: usage-insights-panel unmount cancels in-flight setState', async () => {
  const cleanups = [];
  const states = [];
  const refs = [];
  let si = 0; let ri = 0;
  let setDataCalls = 0;
  const R = {
    createElement(type, props, ...children) { return { type, props: props || {}, children: children.flat() }; },
    useState(init) {
      const idx = si++;
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
      return [states[idx], v => {
        if (idx === 2) setDataCalls++;
        states[idx] = typeof v === 'function' ? v(states[idx]) : v;
      }];
    },
    useRef(init) {
      const idx = ri++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useEffect(fn) {
      const c = fn();
      if (typeof c === 'function') cleanups.push(c);
    }
  };
  let resolveReq;
  const store = {
    state: { status: { supportedMethods: ['usage.insights'] } },
    supportsMethod: m => m === 'usage.insights',
    loadUsageInsights: () => new Promise(r => { resolveReq = r; })
  };
  const UsageInsightsPanel = createUsageInsightsPanel({ R, h: R.createElement, store });
  UsageInsightsPanel({ focused: true });
  assert.equal(typeof resolveReq, 'function');

  // Simulate unmount before request resolves
  for (const c of cleanups) c();
  resolveReq({ days: 30, totals: { totalTokens: 123 } });
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(setDataCalls, 0, 'unmounted panel must not call setData on late response');
});

test('UI P2: blocker-question-card guards non-array events and empty questions array', () => {
  assert.equal(getBlockerQuestion({ status: 'input_required' }, null, {}), null);
  assert.equal(getBlockerQuestion({ status: 'input_required' }, undefined, {}), null);

  const { R, expand } = createMiniReact();
  const BlockerQuestionCard = createBlockerQuestionCard({ R, h: R.createElement });
  const tree = expand(R.createElement(BlockerQuestionCard, {
    blocker: { questionId: 'q-empty', summary: 'Need info', questions: [] },
    sending: false,
    sendPrompt: async () => true,
    fill: () => {}
  }), 'blocker');
  assert.equal(tree.props['data-testid'], 'agysub-blocker-card');
  assert.ok(textOf(tree).includes('Need info'));
});

test('UI P2: settings-view timeout select container allows wrapping', () => {
  const src = readFileSync(join(ROOT, 'src/ui/native/components/settings-view.mjs'), 'utf8');
  const css = readFileSync(join(ROOT, 'src/ui/native/styles.mjs'), 'utf8');
  assert.ok(
    src.includes("rightElement: h('div', { style: { display: 'inline-flex', flexWrap: 'wrap', gap: 6 } },")
    || (src.includes("className: 'asub-row-inline'") && /\.asub-row-inline\{[^}]*flex-wrap:wrap/.test(css))
  );
});

test('UI P2: web/panel.mjs dispose/disconnect and onteardown release compactResizeListener without subscribe()', async () => {
  _resetPanelStateForTest();
  const listeners = new Map();
  const fakeWin = {
    innerHeight: 500,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    }
  };
  const fakeEl = {
    style: { setProperty() {}, removeProperty() {} },
    setAttribute() {},
    removeAttribute() {}
  };
  const fakeDoc = {
    getElementById: () => fakeEl,
    documentElement: fakeEl
  };

  syncInlineAutoResize({ displayMode: 'inline', containerDimensions: { maxHeight: 520 } }, { win: fakeWin, doc: fakeDoc, hostApp: null });
  assert.equal(listeners.get('resize')?.size, 1);

  panelDispose();
  assert.equal(listeners.get('resize')?.size, 0, 'dispose() must remove compactResizeListener even without subscribe()');

  syncInlineAutoResize({ displayMode: 'inline', containerDimensions: { maxHeight: 520 } }, { win: fakeWin, doc: fakeDoc, hostApp: null });
  assert.equal(listeners.get('resize')?.size, 1);
  panelDisconnect();
  assert.equal(listeners.get('resize')?.size, 0, 'disconnect() alias must remove compactResizeListener');

  const hostApp = {
    async connect() {},
    getHostContext: () => ({}),
    getHostCapabilities: () => ({})
  };
  await panelConnect(hostApp);
  syncInlineAutoResize({ displayMode: 'inline', containerDimensions: { maxHeight: 520 } }, { win: fakeWin, doc: fakeDoc, hostApp });
  assert.equal(listeners.get('resize')?.size, 1);
  await hostApp.onteardown();
  assert.equal(listeners.get('resize')?.size, 0, 'onteardown must remove compactResizeListener even without subscribe()');
  _resetPanelStateForTest();
});
