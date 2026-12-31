import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { createUsageInsightsPanel } from '../src/ui/native/components/usage-insights-panel.mjs';
import { createWorkspaceSidebar } from '../src/ui/native/components/workspace-sidebar.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import { USAGE_PRICES_METHOD } from '../src/ui/shared/usage-insights-model.mjs';
import { createMiniReact, createStore, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';

function makeSettingsHarness({ status, hostScoped = true, supportsRefreshQuota = true } = {}) {
  const { R, expand, flushEffects, unmount } = createMiniReact();
  const UI = createUiKit({ React: R, Widgets: {} });
  const { store } = createStore();
  store.hostScoped = hostScoped;
  store.state.status = status;
  store.supportsMethod = m => (m === 'backends.refreshQuota' ? supportsRefreshQuota : true);
  store.refreshQuota = async () => ({});
  store.loadSettings = async () => store.state.settings;
  store.loadStatus = async () => store.state.status;
  store.loadBackendProbes = async () => ({ backends: {} });
  const { SettingsView } = createSettingsView({ UI, Widgets: {}, store, adapter: { embedded: hostScoped } });
  return { R, UI, store, SettingsView, expand, flushEffects, unmount };
}

test('item 1: read-only SettingsView tolerates null daemonStatus before status loads', () => {
  settingsPage.id = 'health';
  const { R, SettingsView, expand, unmount } = makeSettingsHarness({ status: null, hostScoped: true });
  try {
    const tree = expand(R.createElement(SettingsView, { onBack() {} }));
    assert.ok(findByTestId(tree, 'agysub-health-codex'));
  } finally {
    unmount();
  }
});

test('item 2: stale quota copy mentions refresh button only when the card renders it', () => {
  settingsPage.id = 'health';
  const staleAt = Date.now() - 3 * 3_600_000;
  const quotaOverview = {
    codex: {
      quota: {
        updatedAt: staleAt,
        windows: [{ id: 'primary', label: '5h', usedPercent: 40, resetAtMs: Date.now() + 3_600_000, resetLabel: '12:00' }]
      }
    }
  };

  // Without refreshableBackends: no refresh button and no prompt to click it.
  {
    const { R, SettingsView, expand, unmount } = makeSettingsHarness({
      status: { backendHealth: {}, quotaOverview, refreshableBackends: [] },
      hostScoped: true,
      supportsRefreshQuota: true
    });
    try {
      const tree = expand(R.createElement(SettingsView, { onBack() {} }));
      const card = findByTestId(tree, 'agysub-health-codex');
      assert.equal(findByTestId(card, 'agysub-health-refresh-quota-codex'), null);
      const txt = textOf(card);
      assert.match(txt, /的数据/);
      assert.doesNotMatch(txt, /点「刷新额度」更新/);
    } finally {
      unmount();
    }
  }

  // With refreshableBackends: both button and copy appear.
  {
    const { R, SettingsView, expand, unmount } = makeSettingsHarness({
      status: { backendHealth: {}, quotaOverview, refreshableBackends: ['codex'] },
      hostScoped: true,
      supportsRefreshQuota: true
    });
    try {
      const tree = expand(R.createElement(SettingsView, { onBack() {} }));
      const card = findByTestId(tree, 'agysub-health-codex');
      assert.ok(findByTestId(card, 'agysub-health-refresh-quota-codex'));
      assert.match(textOf(card), /点「刷新额度」更新/);
    } finally {
      unmount();
    }
  }
});

test('item 3: UsageInsightsPanel updatePrices guards unmount and uses latest selected days', async () => {
  const sampleRes = (days, stale = false) => ({
    range: { days, untilDay: '2026-04-10', fromDay: '2026-04-04' },
    cells: [{ day: '2026-04-10', backend: 'codex', model: 'gpt-5.4', runs: 1, completed: 1, tokens: 1000, input: 800, output: 200, cost: 0.01 }],
    topSessions: [],
    pricing: { source: 'models.dev', updatedAt: Date.now(), auto: true, stale, models: [] }
  });

  // (a) Unmount while updatePrices is in flight: should not reload after unmount.
  {
    const { R, expand, flushEffects, unmount } = createMiniReact();
    let resolvePrice;
    const loads = [];
    const store = {
      hostScoped: false,
      supportsMethod: () => true,
      async loadUsageInsights({ days }) {
        loads.push(days);
        return sampleRes(days, true);
      },
      request(method) {
        if (method === USAGE_PRICES_METHOD) {
          return new Promise(r => { resolvePrice = r; });
        }
        return Promise.resolve({});
      }
    };
    const Panel = createUsageInsightsPanel({ R, h: R.createElement, store });
    expand(R.createElement(Panel, {}));
    flushEffects();
    await new Promise(r => setImmediate(r));
    assert.deepEqual(loads, [30]);
    assert.equal(typeof resolvePrice, 'function');

    unmount();
    resolvePrice({ pricing: { updatedAt: Date.now(), stale: false, error: '' } });
    await new Promise(r => setImmediate(r));
    assert.deepEqual(loads, [30]);
  }

  // (b) Switching days while updatePrices is in flight: follow-up load uses latest days (7, not 30).
  {
    const { R, expand, flushEffects, unmount } = createMiniReact();
    let resolvePrice;
    const loads = [];
    const store = {
      hostScoped: false,
      supportsMethod: () => true,
      async loadUsageInsights({ days }) {
        loads.push(days);
        return sampleRes(days, loads.length === 1);
      },
      request(method) {
        if (method === USAGE_PRICES_METHOD) {
          return new Promise(r => { resolvePrice = r; });
        }
        return Promise.resolve({});
      }
    };
    const Panel = createUsageInsightsPanel({ R, h: R.createElement, store });
    expand(R.createElement(Panel, {}));
    flushEffects();
    await new Promise(r => setImmediate(r));
    const tree = expand(R.createElement(Panel, {}));
    const btn7 = findByTestId(tree, 'agysub-usage-range-7');
    assert.ok(btn7);
    btn7.props.onClick();
    expand(R.createElement(Panel, {}));
    await new Promise(r => setImmediate(r));

    resolvePrice({ pricing: { updatedAt: Date.now(), stale: false, error: '' } });
    await new Promise(r => setImmediate(r));
    unmount();
    assert.equal(loads.at(-1), 7);
  }
});

test('item 7: hover prefetch timer is cancelled when workspace unmounts', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { R, expand, flushEffects, unmount } = createMiniReact();
  const UI = createUiKit({ React: R, Widgets: {} });
  const prefetched = [];
  const store = {
    hostScoped: false,
    state: {
      sessions: [
        { sessionId: 'sess-1', title: 'S1', backend: 'codex', status: 'completed', updatedAt: Date.now() },
        { sessionId: 'sess-2', title: 'S2', backend: 'codex', status: 'completed', updatedAt: Date.now() - 1000 }
      ],
      details: new Map(),
      runEvents: new Map(),
      worktreeStatus: new Map(),
      pendingApprovals: new Map(),
      queuedBySession: new Map(),
      inbox: [],
      status: { backendHealth: {} },
      settings: createStore().store.state.settings,
      reconnecting: false
    },
    subscribe: () => () => {},
    getRevision: () => 0,
    emit() {},
    supportsMethod: () => true,
    isDetailLoading: () => false,
    loadSessionDetail: id => { prefetched.push(id); return Promise.resolve(); },
    loadSessions: () => Promise.resolve({ sessions: [] }),
    loadStatus: () => Promise.resolve({}),
    loadSettings: () => Promise.resolve(store.state.settings),
    request: () => Promise.resolve({ sessions: [], nextCursor: '' })
  };

  // Verify cancelHoverPrefetch is wired and cancels a pending 160ms hover prefetch on unmount.
  const sidebar = createWorkspaceSidebar({ UI, store, adapter: {} });
  assert.equal(typeof sidebar.cancelHoverPrefetch, 'function');

  const prevDocument = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' };
  try {
    const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets: {}, store, adapter: {} });
    const tree = expand(R.createElement(SubagentWorkspaceView, { initialSessionId: 'sess-1' }));
    flushEffects();
    const rowBtns = findAll(tree, n => n?.type === 'button' && n?.props?.className === 'asub-ov-row');
    assert.ok(rowBtns.length >= 2, 'expected sidebar session row buttons');
    prefetched.length = 0;
    rowBtns[1].props.onPointerEnter();
    unmount();
    t.mock.timers.tick(250);
    assert.deepEqual(prefetched, []);
  } finally {
    unmount();
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});

test('item 8: UsageInsightsPanel chart computes from-day from YYYY-MM-DD untilDay without local TZ shift', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { createUsageInsightsPanel } from './src/ui/native/components/usage-insights-panel.mjs';
    import { createMiniReact, findAll } from './tests/gemini-settings-harness.mjs';

    const { R, expand, flushEffects, unmount } = createMiniReact();
    const store = {
      hostScoped: true,
      supportsMethod: () => true,
      async loadUsageInsights() {
        return {
          range: { days: 7, untilDay: '2026-04-10' },
          cells: [{ day: '2026-04-10', backend: 'codex', model: 'gpt-5.4', runs: 1, completed: 1, tokens: 100 }],
          topSessions: []
        };
      }
    };
    const Panel = createUsageInsightsPanel({ R, h: R.createElement, store });
    expand(R.createElement(Panel, {}));
    flushEffects();
    await new Promise(r => setImmediate(r));
    const tree = expand(R.createElement(Panel, {}));
    const bars = findAll(tree, n => n?.props?.className === 'asub-usage-bar-col');
    unmount();
    assert.equal(bars.length, 7);
    assert.equal(bars[0].props.key, '2026-04-04');
    assert.equal(bars.at(-1).props.key, '2026-04-10');
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    env: { ...process.env, TZ: 'America/Los_Angeles' },
    stdio: 'pipe'
  });
});
