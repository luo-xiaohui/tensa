import test from 'node:test';
import assert from 'node:assert/strict';
import '../src/ui/native/index.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';
import { useUsageSummary } from '../src/ui/native/components/workspace-stream.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { contextColor, createSharedWidgets } from '../src/ui/native/shared.mjs';
import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import { createMiniReact, findAll, findByTestId as byId, textOf } from './gemini-settings-harness.mjs';

const byClass = (tree, name) => findAll(tree, n => n.props.className?.split(' ').includes(name));
const button = (tree, label) => findAll(tree, n => n.type === 'button' && textOf(n) === label)[0];
const row = (sessionId, extra = {}) => ({
  sessionId, conversationId: 'A', title: sessionId, backend: 'codex', model: 'gpt-5',
  latestRunId: 'r-' + sessionId, status: 'running', updatedAt: Date.now() - 300_000, ...extra
});

function host(t, innerWidth = 1280, settingsStub) {
  const { R, expand, flushEffects, unmount } = createMiniReact();
  if (settingsStub) {
    const h = R.createElement;
    R.createElement = (type, ...args) => h(type?.name === 'SettingsView' ? settingsStub : type, ...args);
  }
  const memory = new Map();
  let Page;
  const router = {
    routesById: { '/manager-layout/manager-landing-layout/subagents': { update(opts) { Page = opts.component; } } },
    buildRouteTree() {},
    async navigate({ to }) { location.pathname = to; }
  };
  const globals = {
    innerWidth, React: R, ReactDOM: { createRoot: () => ({ render() {}, unmount() {} }) }, createFileRoute() {},
    localStorage: { getItem: k => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v) },
    window: { navigator: { languages: ['zh-CN'] }, addEventListener() {}, removeEventListener() {} },
    document: {
      body: { firstElementChild: { __reactFiber$test: { tag: 10, memoizedProps: { value: router } } } },
      head: { appendChild() {} }, createElement: () => ({ dataset: {}, style: {}, remove() {} }), getElementById: () => null,
      querySelector: () => null, querySelectorAll: () => []
    },
    location: { pathname: '/c/A', search: '' },
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {}
  };
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  const original = settingsPage.id;
  t.after(() => {
    unmount();
    globalThis.__agysubNative?.dispose();
    settingsPage.open(original);
    for (const key of [...Object.keys(globals), '__agysubNative']) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else delete globalThis[key];
    }
  });
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  assert.equal(globalThis.__agysubBootNativeUi().routeInstalled, true);
  return { api: globalThis.__agysubNative, flushEffects, render: () => expand(R.createElement(Page)) };
}

function surfaces(t, sessions, actions = {}) {
  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React: R });
  const store = createRpcStore();
  t.after(() => store.dispose());
  store.state.sessions = sessions;
  store.state.status = { backendHealth: { codex: { quota: { windows: [{ label: '5h', usedPercent: 50 }] } } } };
  const Widgets = createSharedWidgets(UI);
  const adapter = { currentConversationId: () => 'A' };
  const { OverviewSubagents } = createHostSurfaces({ UI, store, Widgets, adapter, actions });
  return { UI, store, Widgets, adapter, expand, overview: () => expand(R.createElement(OverviewSubagents)) };
}

function checkShell(tree) {
  assert.equal(byClass(tree, 'asub-header-wrap').length, 0);
  assert.equal(byClass(tree, 'asub-side-brand').length, 1);
  assert.equal(findAll(tree, n => n.type === 'button' && textOf(n) === 'Tensa').length, 1);
  assert.ok(byId(tree, 'agysub-new-run-btn'));
  const footer = byClass(tree, 'asub-side-foot')[0];
  assert.equal(byClass(footer, 'asub-side-status').length, 1);
  assert.ok(button(footer, '设置'));
}

test('native route uses one workbench sidebar and separates settings back, home, host return and dock', t => {
  const { api, render } = host(t);
  api.openFullPage({ tab: 'workspace', sessionId: 's1' });
  const workspace = render();
  checkShell(workspace);
  assert.equal(textOf(byId(workspace, 'agysub-page-back')), '返回对话');
  assert.match(textOf(byId(workspace, 'agysub-page-dock')), /收回到侧栏$/);
  button(workspace, '设置').props.onClick();
  const settings = render();
  assert.equal(byClass(settings, 'asub-side-brand').length, 1);
  byId(settings, 'agysub-settings-back').props.onClick();
  assert.equal(api.getSnapshot().fullPageTab, 'workspace');
  assert.equal(api.getSnapshot().fullPageSessionId, 's1');
  button(render(), '设置').props.onClick();
  byId(render(), 'agysub-page-home').props.onClick();
  assert.equal(api.getSnapshot().fullPageSessionId, '');
  assert.equal(byId(render(), 'agysub-page-dock'), null);
  button(render(), '设置').props.onClick();
  byId(render(), 'agysub-page-back').props.onClick();
  assert.equal(location.pathname, '/c/A');
  api.openFullPage({ tab: 'workspace', sessionId: 's2' });
  byId(render(), 'agysub-page-dock').props.onClick();
  assert.equal(location.pathname, '/c/A');
  api.openFullPage({ tab: 'workspace' });
  byId(render(), 'agysub-page-back').props.onClick();
  assert.equal(location.pathname, '/c/A');
});

test('narrow native drawer keeps the toggle outside the brand and host actions', t => {
  const { api, render } = host(t, 320);
  assert.match(NATIVE_STYLES, /\[data-shell\]\[data-history-overlay\]\[data-history=open\] .asub-ws-header\{z-index:26\}/);
  assert.match(NATIVE_STYLES, /\.asub-hist-scrim\{[^}]*z-index:27/);
  assert.match(NATIVE_STYLES, /\.asub-hist-side\[data-overlay=true\]\{[^}]*z-index:28/);
  api.openFullPage({ tab: 'workspace', sessionId: 's1' });
  const toggle = tree => byId(tree, 'agysub-ws-history-toggle');
  const closed = render();
  assert.equal(toggle(closed).props['aria-expanded'], false);
  toggle(closed).props.onClick();
  const open = render();
  const side = byId(open, 'agysub-ws-side');
  assert.equal(side.props['data-overlay'], 'true');
  assert.equal(toggle(side), null);
  assert.ok(byId(side, 'agysub-page-back'));
  assert.ok(byId(side, 'agysub-page-dock'));
  checkShell(open);
  toggle(open).props.onClick();
  assert.equal(byId(render(), 'agysub-ws-side'), null);
});

test('web shell shares the same brand and footer, counting attention and active groups', t => {
  const deps = surfaces(t, [row('a', { latestStatusPhase: 'waiting_approval' }), row('b'), row('c')]);
  deps.adapter.web = true;
  const { SubagentWorkspaceView } = createWorkspaceView(deps);
  const tree = deps.expand(deps.UI.h(SubagentWorkspaceView, {
    renderHome: () => null, shellNav: { onSettings() {}, status: { ok: true, text: '已连接' } }
  }));
  checkShell(tree);
  assert.equal(byId(tree, 'agysub-page-back'), null);
  assert.equal(byId(tree, 'agysub-page-dock'), null);
  assert.deepEqual(byClass(tree, 'asub-ov-group-head').map(textOf), ['需处理 (1)', '进行中 (2)']);
});

test('quota click overrides the last settings section only for explicit health navigation', t => {
  const { api, render } = host(t);
  settingsPage.open('usage');
  api.openFullPage({ tab: 'settings' });
  api.openFullPage();
  assert.equal(settingsPage.id, 'usage');
  assert.equal(api.getSnapshot().fullPageTab, 'settings');
  api.openFullPage({ tab: 'workspace' });
  const { overview } = surfaces(t, [row('a')], api);
  byClass(overview(), 'asub-quota-cell')[0].props.onClick();
  assert.equal(settingsPage.id, 'health');
  assert.equal(api.getSnapshot().fullPageTab, 'settings');
  assert.equal(button(byId(render(), 'agysub-settings-index'), '运行状态').props['aria-current'], 'page');
});

test('Overview leaves the context and stopping to the session', t => {
  const { overview } = surfaces(t, [row('s', { contextWindow: { usedPercent: 36, compactWindow: 100, usedTokens: 96 }, cacheHitRatio: .5 })]);
  const item = byClass(overview(), 'asub-ov-row-wrap')[0];
  assert.equal(byClass(item, 'asub-context-ring').length + byClass(item, 'asub-ov-abort').length, 0);
  assert.equal(findAll(item, n => n.type === 'button').length, 1);
  assert.ok(byClass(item, 'asub-model-pill').length);
});

test('Overview gives user actions room and names Gemini switching before click', async t => {
  const opened = [];
  const { overview, store } = surfaces(t, [
    row('gem', { latestStatusPhase: 'waiting_approval', backend: 'gemini-desktop' }),
    row('codex', { latestStatusPhase: 'waiting_approval' }),
    row('input', { status: 'input_required' }), row('active')
  ], { openInAuxPane: id => opened.push(id) });
  store.supportsMethod = () => true;
  store.activateApprovalTarget = async id => opened.push('switch:' + id);
  store.quietCheckedAt = () => Date.now();
  const rows = byClass(overview(), 'asub-ov-row-wrap');
  const get = id => rows.find(r => textOf(byClass(r, 'asub-ov-row-title')) === id);
  for (const id of ['gem', 'codex', 'input']) {
    const item = get(id);
    assert.equal(byClass(item, 'asub-model-pill').length + byClass(item, 'asub-idle-pill').length, 0);
    const action = button(item, id === 'gem' ? '切到 Gemini 处理' : '查看并处理');
    await action.props.onClick({ stopPropagation() {} });
  }
  assert.deepEqual(opened, ['switch:gem', 'codex', 'input']);
  assert.equal(byClass(get('active'), 'asub-model-pill').length, 1);
  assert.equal(byClass(get('active'), 'asub-idle-pill').length, 1);
});

test('a late dock for A is cancelled by B, and a fresh dock works when A mounts', t => {
  const { api } = host(t);
  api.openFullPage({ tab: 'workspace', sessionId: 's' });
  api.dockToAuxPane();
  api.mount();
  location.pathname = '/c/B';
  const split = { appendChild() {} };
  document.querySelector = selector => selector === '[data-testid="aux-pane-split"]' ? split : null;
  api.mount();
  api.openInAuxPane('s', { conversationId: 'A' });
  assert.equal(api.getSnapshot().auxSessionId, '');
  assert.equal(new Map(api.getSnapshot().auxByConv).has('B'), false);
  location.pathname = '/c/A';
  api.mount();
  assert.equal(api.getSnapshot().auxSessionId, '');
  api.openFullPage({ tab: 'workspace', sessionId: 's' });
  api.dockToAuxPane();
  api.mount();
  assert.equal(api.getSnapshot().auxSessionId, 's');
  assert.equal(api.getSnapshot().auxConvId, 'A');
});

test('public navigation waits for the settings guard except for in-page health navigation', t => {
  let guards = 0, leave, cancel;
  const { api, render, flushEffects } = host(t, 1280, props => {
    props.registerBackGuard(() => guards++);
    leave = props.onBack;
    cancel = props.onCancelLeave;
    return null;
  });
  api.openFullPage({ tab: 'settings', settingsSection: 'usage' });
  render(); flushEffects();
  api.openFullPage({ tab: 'settings', settingsSection: 'health' });
  assert.equal(settingsPage.id, 'health');
  assert.equal(guards, 0);
  api.openFullPage({ tab: 'workspace', sessionId: 's' });
  assert.equal(guards, 1);
  assert.equal(api.getSnapshot().fullPageTab, 'settings');
  cancel();
  api.dockToAuxPane('s');
  assert.equal(guards, 2);
  assert.equal(location.pathname, '/subagents');
  cancel();
  api.openFullPage({ tab: 'workspace', sessionId: 's' });
  leave();
  assert.equal(api.getSnapshot().fullPageSessionId, 's');
  assert.equal(api.getSnapshot().fullPageTab, 'workspace');
});

test('the session uses the raw warning thresholds and ring colors', t => {
  for (const ratio of [59.5, 59.99, 60, 79.5, 79.99, 80, 100, 123]) {
    const contextWindow = { usedTokens: Math.round(ratio * 100), maxTokens: 20000, compactWindow: 10000,
      usedPercent: Math.round(ratio / 2) };
    const { Widgets } = surfaces(t, [row('s', { contextWindow })]);
    const summary = useUsageSummary({ useMemo: fn => fn() }, { runs: [], session: { contextWindow } });
    const expected = contextColor(ratio);
    assert.equal(contextColor(summary.warningPct), expected);
    assert.equal(Widgets.SubagentContextRing({ pct: summary.cwPct, warningPct: summary.warningPct }).props.style.color, expected);
  }
});

test('unsupported Gemini uses the view action', t => {
  const { overview, store } = surfaces(t, [row('gem', { backend: 'gemini-desktop', status: 'input_required', cacheHitRatio: .5 })]);
  store.supportsMethod = () => false;
  const item = byClass(overview(), 'asub-ov-row-wrap')[0];
  assert.equal(item.props['data-needs-action'], 'true');
  assert.ok(button(item, '查看并处理'));
});

test('native language event updates the current session without changing the host document', t => {
  const { api, render } = host(t);
  api.openFullPage({ tab: 'workspace', sessionId: 'same' });
  assert.equal(byId(render(), 'agysub-page').props.lang, 'zh-CN');
  globalThis.__agysubNativePush({ kind: 'ui_language', uiLanguage: 'en', settingsVersion: 2 });
  const page = render();
  assert.equal(byId(page, 'agysub-page').props.lang, 'en');
  assert.ok(button(page, 'Settings'));
  assert.equal(textOf(byId(page, 'agysub-page-back')), 'Back to chat');
  assert.equal(api.getSnapshot().fullPageSessionId, 'same');
  assert.equal(document.documentElement?.lang, undefined);
  globalThis.__agysubNativePush({ kind: 'ui_language', uiLanguage: 'auto', settingsVersion: 3 });
  assert.ok(button(render(), '设置'));
});
