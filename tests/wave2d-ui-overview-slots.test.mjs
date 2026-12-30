import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createHostAdapter } from '../src/ui/native/host-adapter.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { sessionIdleMs } from '../src/ui/native/components/live-idle-badge.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createWorktreeInspector } from '../src/ui/native/components/worktree-inspector.mjs';
import { isCancelUnconfirmed } from '../src/ui/shared/attention-inbox.mjs';
import { canAllowWebSearch } from '../src/ui/web/dispatch-form.mjs';
import { DEFINITIVE_REFUSALS } from '../src/ui/shared/receipt.mjs';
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

function matchesSimple(el, selector) {
  const mPrefix = selector.match(/^\[([a-zA-Z0-9-]+)\^="([^"]+)"\]$/);
  if (mPrefix) {
    const val = el.getAttribute(mPrefix[1]);
    return typeof val === 'string' && val.startsWith(mPrefix[2]);
  }
  const mContains = selector.match(/^\[([a-zA-Z0-9-]+)\*="([^"]+)"\]$/);
  if (mContains) {
    const val = el.getAttribute(mContains[1]);
    return typeof val === 'string' && val.includes(mContains[2]);
  }
  const mExact = selector.match(/^\[([a-zA-Z0-9-]+)="([^"]+)"\]$/);
  if (mExact) return el.getAttribute(mExact[1]) === mExact[2];
  const mAttr = selector.match(/^\[([a-zA-Z0-9-]+)\]$/);
  if (mAttr) return el.hasAttribute(mAttr[1]);
  return false;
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

function makeMockStore(responder) {
  let store;
  const calls = [];
  store = createRpcStore({
    actionNonce: 'nonce-w2d',
    transport: wire => {
      const req = JSON.parse(wire);
      calls.push([req.method, req.params]);
      queueMicrotask(() => {
        try {
          const out = responder ? responder(req.method, req.params, store) : { ok: true };
          if (out && out.__error) {
            store.receive(req.id, { error: out.__error.message || 'error', ...out.__error });
          } else {
            store.receive(req.id, out);
          }
        } catch (err) {
          store.receive(req.id, { error: err.message || 'error', code: err.code || 'err' });
        }
      });
    }
  });
  return { store, calls };
}

// ===========================================================================
// Group 1: Overview Flashback Fix
// ===========================================================================

test('Group 1.1: resolveOverviewHost picks outermost scroll container encompassing all native rows and upgrades from fallback', t => {
  const row1 = makeEl('div', { attrs: { 'data-testid': 'overview-panel-row-files' } });
  const innerRowScroll = makeEl('div', { className: 'overflow-y-auto', children: [row1] });
  const row2 = makeEl('div', { attrs: { 'data-testid': 'overview-panel-row-tasks' } });
  const outerScroll = makeEl('div', { className: 'flex-1 overflow-y-auto', children: [innerRowScroll, row2] });
  const dragWrap = makeEl('div', {
    className: 'overflow-y-auto',
    children: [makeEl('div', { attrs: { 'data-testid': 'panel-drag-handle' } }), outerScroll]
  });
  const panel = makeEl('div', { attrs: { 'data-testid': 'overview-panel' }, children: [dragWrap] });

  replaceGlobal(t, 'document', { querySelector: sel => (sel === '[data-testid="overview-panel"]' ? panel : null) });
  replaceGlobal(t, 'getComputedStyle', el => ({ overflowY: el.style?.overflowY || 'visible' }));

  const adapter = createHostAdapter({ React: { createElement: () => null } });
  const resolved = adapter.resolveOverviewHost();
  assert.equal(resolved.contentHost, outerScroll, 'must pick outermost valid scroll container encompassing all rows, not innerRowScroll or dragWrap');

  // Fallback upgrades once native rows + scroll container appear later
  const latePanel = makeEl('div', { attrs: { 'data-testid': 'overview-panel' }, children: [] });
  replaceGlobal(t, 'document', { querySelector: sel => (sel === '[data-testid="overview-panel"]' ? latePanel : null) });
  const adapter2 = createHostAdapter({ React: { createElement: () => null } });
  const initial = adapter2.resolveOverviewHost();
  assert.equal(initial.contentHost, latePanel);
  const lateRow = makeEl('div', { attrs: { 'data-testid': 'overview-panel-row-files' } });
  const lateScroll = makeEl('div', { className: 'overflow-y-auto', children: [lateRow] });
  lateScroll.parentElement = latePanel;
  latePanel.children.push(lateScroll);
  const upgraded = adapter2.resolveOverviewHost();
  assert.equal(upgraded.contentHost, lateScroll, 'must upgrade from fallback panel once native scroll container mounts');

  // Static horizontal section dividers (role="separator") inside the native scroll body must NOT reject scrollHost
  const divRow1 = makeEl('div', { attrs: { 'data-testid': 'overview-panel-row-artifacts' } });
  const hDivider = makeEl('div', { attrs: { role: 'separator', 'aria-orientation': 'horizontal' } });
  const divRow2 = makeEl('div', { attrs: { 'data-testid': 'overview-panel-row-files' } });
  const dividedScroll = makeEl('div', { className: 'flex-1 overflow-y-auto', children: [divRow1, hDivider, divRow2] });
  const dividedPanel = makeEl('div', { attrs: { 'data-testid': 'overview-panel' }, children: [dividedScroll] });
  replaceGlobal(t, 'document', { querySelector: sel => (sel === '[data-testid="overview-panel"]' ? dividedPanel : null) });
  const adapter3 = createHostAdapter({ React: { createElement: () => null } });
  const res3 = adapter3.resolveOverviewHost();
  assert.equal(res3.contentHost, dividedScroll, 'static horizontal role="separator" divider must not reject native scroll container');
  assert.equal(res3.fallbackUnscrollable, false);

  // Native UI library attributes ending in -root (e.g. data-radix-scroll-area-root) must NOT be misclassified as plugin roots
  const radixRow = makeEl('div', { attrs: { 'data-testid': 'overview-panel-row-skills' } });
  const radixViewport = makeEl('div', {
    className: 'flex-1 overflow-y-auto',
    attrs: { 'data-radix-scroll-area-viewport': '', 'data-scroll-root': '1' },
    children: [radixRow]
  });
  const radixPanel = makeEl('div', { attrs: { 'data-testid': 'overview-panel' }, children: [radixViewport] });
  replaceGlobal(t, 'document', { querySelector: sel => (sel === '[data-testid="overview-panel"]' ? radixPanel : null) });
  const adapter4 = createHostAdapter({ React: { createElement: () => null } });
  const res4 = adapter4.resolveOverviewHost();
  assert.equal(res4.contentHost, radixViewport, 'native data-*-root container must not be treated as a plugin root');
  assert.equal(res4.fallbackUnscrollable, false);
});

test('Group 1.2: index.mjs preserves React root via insertBefore remount, 250ms overview grace timer, and overviewUiByConv snapshot', () => {
  const indexSrc = readFileSync(new URL('../src/ui/native/index.mjs', import.meta.url), 'utf8');
  assert.match(indexSrc, /parent\.insertBefore\(existing\.mount,\s*refNode\)/, 'renderRoot must re-attach existing.mount in place without unmounting');
  assert.match(indexSrc, /overviewUnmountTimer[\s\S]{0,400}250/, 'overview-subagents must use 250ms debounce grace period');
  assert.match(indexSrc, /overviewUiByConv/, 'index.mjs must persist and restore overviewUiByConv across snapshots');
  const hostSrc = readFileSync(new URL('../src/ui/native/host-adapter.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(hostSrc, /data-agy-powertools-root/, 'host-adapter.mjs must not hardcode data-agy-powertools-root');
});

test('Group 1.3: OverviewSubagents persists expandedAll/showSwept across unmount+remount and stops event propagation', t => {
  const storage = makeStorage(t);
  const { store } = makeMockStore((m) => (m === 'sessions.list' ? { sessions: [] } : { ok: true }));
  t.after(() => store.dispose());
  const now = Date.now();
  storage.set('agysub:overview-cleared-v1', JSON.stringify({ 'conv-p': { cutoff: now - 10 * 86400_000 } }));
  store.state.sessions = [
    { sessionId: 's1', title: 'R1', backend: 'codex', status: 'completed', conversationId: 'conv-p', updatedAt: now - 1000 },
    { sessionId: 's2', title: 'R2', backend: 'codex', status: 'completed', conversationId: 'conv-p', updatedAt: now - 2000 },
    { sessionId: 's3', title: 'R3', backend: 'codex', status: 'completed', conversationId: 'conv-p', updatedAt: now - 3000 },
    { sessionId: 's4', title: 'R4', backend: 'codex', status: 'completed', conversationId: 'conv-p', updatedAt: now - 4000 },
    { sessionId: 's5', title: 'R5', backend: 'codex', status: 'completed', conversationId: 'conv-p', updatedAt: now - 5000 },
    { sessionId: 's6', title: 'R6', backend: 'codex', status: 'completed', conversationId: 'conv-p', updatedAt: now - 6000 },
    { sessionId: 's7', title: 'R7', backend: 'codex', status: 'completed', conversationId: 'conv-p', updatedAt: now - 7000 },
    { sessionId: 's-old', title: 'OldSwept', backend: 'codex', status: 'completed', swept: true, conversationId: 'conv-p', updatedAt: now - 30 * 86400_000 }
  ];
  store.state.status = { pid: 1, slots: { max: 4, held: 0, isolated: [] } };

  const adapter = { currentConversationId: () => 'conv-p', openSession() {} };
  const actions = { openInAuxPane() {}, activateAuxTab() {}, closeAuxPane() {}, getAuxWidth: () => 400, setAuxWidth() {} };

  const m1 = createMiniReact();
  const UI1 = createUiKit({ React: m1.R });
  const { OverviewSubagents: Ov1 } = createHostSurfaces({ UI: UI1, Widgets: createSharedWidgets(UI1), store, adapter, actions });
  const render1 = () => { const tr = m1.expand(m1.R.createElement(Ov1)); m1.flushEffects(); return tr; };

  let tree = render1();
  const moreBtn = findAll(tree, n => n.type === 'button' && /显示全部/.test(textOf(n)))[0];
  assert.ok(moreBtn, 'should render expand-more button');
  let stopped = false;
  moreBtn.props.onClick({ stopPropagation: () => { stopped = true; } });
  assert.equal(stopped, true, '显示全部 N 个子智能体 must call stopPropagation');

  tree = render1();
  assert.equal(textOf(moreBtn), '显示全部 (2)');
  const toggles = findAll(tree, n => n.props?.['data-testid'] === 'agysub-overview-toggle-swept');
  assert.equal(toggles.length, 1);
  assert.equal(textOf(toggles[0]), '收起');
  assert.equal(store.state.overviewUiByConv.get('conv-p')?.expandedAll, true);
  assert.equal(store.state.overviewUiByConv.get('conv-p')?.showSwept, true);

  // Fresh mini-React instance simulates full unmount & remount
  const m2 = createMiniReact();
  const UI2 = createUiKit({ React: m2.R });
  const { OverviewSubagents: Ov2 } = createHostSurfaces({ UI: UI2, Widgets: createSharedWidgets(UI2), store, adapter, actions });
  const tree2 = m2.expand(m2.R.createElement(Ov2));
  m2.flushEffects();
  const rowTitles2 = findAll(tree2, n => n.props?.className === 'asub-ov-row-title').map(textOf);
  assert.ok(rowTitles2.includes('R7'), 'remounted OverviewSubagents must restore expandedAll=true from overviewUiByConv');
  assert.ok(rowTitles2.includes('OldSwept'), 'remounted OverviewSubagents must restore showSwept=true from overviewUiByConv');
  const activeOnlyBtn = findAll(tree2, n => n.type === 'button' && /^收起$/.test(textOf(n)))[0];
  assert.ok(activeOnlyBtn, 'remounted OverviewSubagents must render 收起 when showSwept=true');
  activeOnlyBtn.props.onClick();
  assert.equal(store.state.overviewUiByConv.get('conv-p').expandedAll, false);
  assert.equal(store.state.overviewUiByConv.get('conv-p').showSwept, false);
});

// ===========================================================================
// Group 2: cancel_unconfirmed UX, Idle Fix & One-Click Slot Release
// ===========================================================================

test('Group 2.1: applyDetail does not reset runLiveAt on hover/no-progress or cancel_unconfirmed; run_status refreshes status & receive preserves conflict', async t => {
  const fiveMinAgo = Date.now() - 300_000;
  const { store, calls } = makeMockStore((method) => {
    if (method === 'status.get') return { pid: 99, slots: { max: 4, held: 1, isolated: [] } };
    if (method === 'sessions.detail') {
      return {
        session: { sessionId: 's-live', backend: 'codex', status: 'running', latestRunId: 'r-live', latestRunStatus: 'running', updatedAt: fiveMinAgo },
        runs: [{ runId: 'r-live', status: 'running', startedAt: fiveMinAgo }],
        latestRunEvents: [{ seq: 1, type: 'text', text: 'hello', createdAt: fiveMinAgo }]
      };
    }
    if (method === 'runs.start') {
      return { __error: { code: 'cwd-write-conflict', message: 'busy', conflict: { sessionId: 's-other', title: '其他写任务' } } };
    }
    return { ok: true };
  });
  t.after(() => store.dispose());

  // 1. First load merges seq=1 and records live timestamp; subsequent hover/no-progress reload with same seq=1 must NOT reset runLiveAt
  await store.loadSessionDetail('s-live');
  await new Promise(r => setTimeout(r, 35));
  const idleBeforeHover = store.liveIdleMs('r-live');
  assert.ok(idleBeforeHover >= 25, `expected idleBeforeHover >= 25ms, got ${idleBeforeHover}`);

  await store.loadSessionDetail('s-live');
  const idleAfterHover = store.liveIdleMs('r-live');
  assert.ok(idleAfterHover >= idleBeforeHover, `hover/no-progress applyDetail must NOT reset runLiveAt (before=${idleBeforeHover}ms, after=${idleAfterHover}ms)`);

  // 2. cancel_unconfirmed run_status triggers coalesced status.get and does NOT set runLiveAt
  store.handlePush({ kind: 'run_status', sessionId: 's-cu', runId: 'r-cu', status: 'cancel_unconfirmed' });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(store.liveIdleMs('r-cu'), Infinity, 'cancel_unconfirmed must not seed runLiveAt');
  assert.ok(calls.some(([m]) => m === 'status.get'), 'run_status cancel_unconfirmed must trigger coalesced status.get');

  // 3. receive() preserves err.conflict
  let caught = null;
  try {
    await store.request('runs.start', { prompt: 'x' });
  } catch (err) {
    caught = err;
  }
  assert.equal(caught?.code, 'cwd-write-conflict');
  assert.deepEqual(caught?.conflict, { sessionId: 's-other', title: '其他写任务' });
  assert.equal(isCancelUnconfirmed({ status: 'cancel_unconfirmed' }), true);
  assert.equal(isCancelUnconfirmed({ latestRunStatus: 'cancel_unconfirmed' }), true);
  assert.equal(isCancelUnconfirmed({ status: 'running' }), false);
});

test('Group 2.2: cancel_unconfirmed row UX, IsolatedSlotsNotice one-click release, legacy daemon auto-hide & null-safe rendering', async t => {
  makeStorage(t);
  replaceGlobal(t, 'document', { addEventListener() {}, removeEventListener() {}, querySelector: () => null });
  const now = Date.now();
  let currentStatus = {
    pid: 123,
    supportedMethods: ['slots.releaseIsolated', 'status.get', 'settings.get', 'probes.get'],
    slots: {
      max: 4,
      held: 2,
      isolated: [
        { runId: 'r-cu', sessionId: 's-cu', backend: 'codex', since: now - 5000, reason: 'cancel_unconfirmed' },
        null,
        { runId: 'r-unk', sessionId: '', backend: 'custom-unknown', since: now - 4000, reason: 'cancel_unconfirmed' }
      ]
    }
  };
  const { store, calls } = makeMockStore((method) => {
    if (method === 'slots.releaseIsolated') return { released: 1 };
    if (method === 'status.get') return currentStatus;
    if (method === 'settings.get') return { settings: { version: 1, global: {}, platforms: {} } };
    if (method === 'probes.get') return { probes: {} };
    return { ok: true };
  });
  t.after(() => store.dispose());
  store.state.sessions = [
    {
      sessionId: 's-cu', title: '停止中任务', backend: 'codex',
      status: 'cancel_unconfirmed', latestRunStatus: 'cancel_unconfirmed',
      latestRunId: 'r-cu', conversationId: 'conv-2', updatedAt: now - 1000
    }
  ];
  await store.loadStatus();

  const m = createMiniReact();
  const UI = createUiKit({ React: m.R });
  const Widgets = createSharedWidgets(UI);
  const adapter = { currentConversationId: () => 'conv-2', openSession() {} };
  const actions = { openInAuxPane() {}, activateAuxTab() {}, closeAuxPane() {}, getAuxWidth: () => 400, setAuxWidth() {} };
  const { OverviewSubagents } = createHostSurfaces({ UI, Widgets, store, adapter, actions });
  const renderOv = () => { const tr = m.expand(m.R.createElement(OverviewSubagents)); m.flushEffects(); return tr; };

  let tree = renderOv();
  assert.equal(byId(tree, 'agysub-live-idle'), null, 'cancel_unconfirmed row must hide LiveIdleBadge');
  assert.equal(byId(tree, 'agysub-ov-abort'), null, 'cancel_unconfirmed row must hide abort ■ button');
  assert.ok(byId(tree, 'agysub-ov-cancel-unconfirmed'), 'cancel_unconfirmed row must render 待确认 badge');

  // Per-row 2-click inline release (no window.confirm)
  const rowRelease = byId(tree, 'agysub-ov-release-slot');
  assert.ok(rowRelease, 'cancel_unconfirmed row must render per-row 移除 button');
  assert.equal(textOf(rowRelease), '移除');
  rowRelease.props.onClick({ stopPropagation() {} });
  tree = renderOv();
  assert.equal(textOf(byId(tree, 'agysub-ov-release-slot')), '确认移除?');
  await byId(tree, 'agysub-ov-release-slot').props.onClick({ stopPropagation() {} });
  assert.ok(calls.some(([meth, p]) => meth === 'slots.releaseIsolated' && p?.runId === 'r-cu'), '2nd click must call slots.releaseIsolated({ runId })');

  // Overview broom sweeps all non-running conversations including unresponsive tasks
  const broomBtn = byId(tree, 'agysub-overview-clear');
  assert.ok(broomBtn, 'Overview broom must appear when unresponsive tasks exist');
  broomBtn.props.onClick({ stopPropagation() {} });
  tree = renderOv();
  assert.equal(textOf(byId(tree, 'agysub-overview-clear')), '确认清理?');
  await byId(tree, 'agysub-overview-clear').props.onClick({ stopPropagation() {} });
  assert.ok(calls.some(([meth, p]) => meth === 'slots.releaseIsolated' && p?.all === true), 'broom 2nd click must release all unresponsive tasks');

  // IsolatedSlotsNotice compact 1-line bar & one-click release-all inline confirm bar
  tree = renderOv();
  const notice = byId(tree, 'agysub-isolated-slots-notice');
  assert.ok(notice);
  assert.match(textOf(notice), /2 个后台任务停止未响应/);
  assert.equal(byId(notice, 'agysub-isolated-jump'), null, 'compact Overview bar must hide multi-pill jump wall when release is supported');
  const releaseAllBtn = byId(tree, 'agysub-isolated-release-all');
  assert.ok(releaseAllBtn);
  releaseAllBtn.props.onClick({ stopPropagation() {} });
  tree = renderOv();
  const confirmBar = byId(tree, 'agysub-isolated-release-all-confirm');
  assert.ok(confirmBar, 'clicking 全部清理 must open inline confirm bar');
  assert.match(textOf(confirmBar), /将标记为已中止并保留历史记录/);
  await byId(tree, 'agysub-isolated-release-all-confirm-btn').props.onClick({ stopPropagation() {} });
  assert.ok(calls.some(([meth, p]) => meth === 'slots.releaseIsolated' && p?.all === true), 'confirm-all must call slots.releaseIsolated({ all: true })');

  // Legacy daemon without slots.releaseIsolated capability auto-hides release buttons
  currentStatus = {
    ...currentStatus,
    supportedMethods: ['status.get']
  };
  await store.loadStatus();
  tree = renderOv();
  assert.equal(byId(tree, 'agysub-isolated-release-all'), null, 'legacy daemon must hide 全部清理');
  assert.equal(byId(tree, 'agysub-ov-release-slot'), null, 'legacy daemon must hide per-row 移除');

  // SettingsView also uses shared IsolatedSlotsNotice safely with null/unknown entries
  await store.loadSettings();
  const ms = createMiniReact();
  const UIs = createUiKit({ React: ms.R });
  const { SettingsView } = createSettingsView({ UI: UIs, store, adapter });
  const svTree = ms.expand(ms.R.createElement(SettingsView));
  const svNotice = byId(svTree, 'agysub-settings-isolated-slots');
  assert.ok(svNotice);
  assert.match(textOf(svNotice), /2 个后台任务停止未响应/);
});

// ===========================================================================
// Group 3: Quota Retry Lock, requiresOriginal, Deduplicated, Conflict Jump,
//          Dual-Hash Worktree Cleanup & Web-Search Policy
// ===========================================================================

test('Group 3.1: store quota retry lock, requiresOriginal blocking, deduplicated navigation, conflict jump & context-handoff isolation', async t => {
  makeStorage(t);
  replaceGlobal(t, 'document', { addEventListener() {}, removeEventListener() {}, querySelector: () => null });
  const realSetInterval = globalThis.setInterval;
  replaceGlobal(t, 'setInterval', (...args) => { const id = realSetInterval(...args); id?.unref?.(); return id; });
  let startResponse = { sessionId: 'sess-existing', runId: 'run-existing', deduplicated: true };
  let promptResponse = { prompt: 'redacted', requiresOriginal: true };
  const { store, calls } = makeMockStore((method, params) => {
    if (method === 'runs.prompt') return promptResponse;
    if (method === 'runs.start') return typeof startResponse === 'function' ? startResponse(params) : startResponse;
    if (method === 'sessions.detail') return store.state.details.get(params.sessionId) || { session: { sessionId: params.sessionId, backend: 'codex', status: 'running' }, runs: [], latestRunEvents: [] };
    if (method === 'sessions.list') return { sessions: store.state.sessions };
    if (method === 'status.get') return store.state.status;
    return { ok: true };
  });
  t.after(() => store.dispose());

  // 1. Store-level quota retry lock
  assert.equal(store.isQuotaRetryBusy('run-q1'), false);
  assert.equal(store.beginQuotaRetry('run-q1'), true);
  assert.equal(store.beginQuotaRetry('run-q1'), false, 'second beginQuotaRetry on same runId must be rejected');
  assert.equal(store.isQuotaRetryBusy('run-q1'), true);
  store.endQuotaRetry('run-q1');
  assert.equal(store.isQuotaRetryBusy('run-q1'), false);

  // 2. Setup Workspace with a Turn-1 quota-failed session (requires loadIntactOriginalPrompt)
  const sess = {
    sessionId: 'sess-q1', title: '限额任务', backend: 'codex', cwd: '/proj',
    status: 'paused_quota', latestRunId: 'run-q1', latestRunStatus: 'paused_quota',
    latestErrorCode: 'quota-exceeded', conversationId: 'conv-q', updatedAt: Date.now(),
    startFingerprint: { permission: 'read-only' }
  };
  store.state.sessions = [sess];
  store.state.details.set('sess-q1', {
    session: sess,
    runs: [{ runId: 'run-q1', status: 'paused_quota', errorCode: 'quota-exceeded', permission: 'read-only' }],
    latestRunEvents: []
  });
  store.state.status = {
    pid: 1,
    capabilities: { supportedMethods: ['runs.start', 'runs.getPrompt', 'sessions.handoffSummary'] },
    backendHealth: { codex: { state: 'cooldown', hitAt: 100, lastRunId: 'run-q1' } }
  };

  const m = createMiniReact();
  const UI = createUiKit({ React: m.R });
  const Widgets = createSharedWidgets(UI);
  const selectedLog = [];
  const adapter = {
    currentConversationId: () => 'conv-q',
    openSession: sid => selectedLog.push(sid)
  };
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter });
  const renderWs = (props = {}) => {
    const tr = m.expand(m.R.createElement(SubagentWorkspaceView, {
      initialSessionId: 'sess-q1',
      onSelectionChange: sid => selectedLog.push(sid),
      ...props
    }));
    m.flushEffects();
    return tr;
  };

  // 2a. requiresOriginal === true blocks auto re-dispatch
  let tree = renderWs();
  const resumeBtn = byId(tree, 'agysub-quota-resume');
  assert.ok(resumeBtn);
  await resumeBtn.props.onClick();
  tree = renderWs();
  assert.equal(calls.some(([meth]) => meth === 'runs.start'), false, 'requiresOriginal=true must block runs.start');
  assert.match(textOf(tree), /原任务包含已脱敏的敏感内容/);

  // 2b. deduplicated: true selects target sessionId and shows notice
  store.state.runPrompts.delete('run-q1');
  promptResponse = { prompt: '完整的原始任务指令', requiresOriginal: false };
  startResponse = { sessionId: 'sess-existing', runId: 'run-existing', deduplicated: true };
  await byId(tree, 'agysub-quota-resume').props.onClick();
  tree = renderWs();
  assert.ok(selectedLog.includes('sess-existing'), 'deduplicated response must select target sessionId');
  assert.match(textOf(tree), /已定位到先前恢复的任务/);

  // 2c. cwd-write-conflict shows Chinese message + conflict jump button (fresh workspace instance on sess-q1)
  const m2 = createMiniReact();
  const UI2 = createUiKit({ React: m2.R });
  const { SubagentWorkspaceView: Ws2 } = createWorkspaceView({ UI: UI2, Widgets: createSharedWidgets(UI2), store, adapter });
  const renderWs2 = () => {
    const tr = m2.expand(m2.R.createElement(Ws2, {
      initialSessionId: 'sess-q1',
      onSelectionChange: sid => selectedLog.push(sid)
    }));
    m2.flushEffects();
    return tr;
  };
  startResponse = { __error: { code: 'cwd-write-conflict', message: 'busy', conflict: { sessionId: 'sess-busy', title: '并行写入会话' } } };
  let tree2 = renderWs2();
  await byId(tree2, 'agysub-quota-resume').props.onClick();
  tree2 = renderWs2();
  assert.match(textOf(tree2), /工作目录写入冲突.*并行写入会话/);
  const jumpBtn = byId(tree2, 'agysub-conflict-jump');
  assert.ok(jumpBtn, 'conflict error with conflict.sessionId must render agysub-conflict-jump');
  jumpBtn.props.onClick();
  renderWs2();
  assert.equal(selectedLog.at(-1), 'sess-busy');

  // 2d. DEFINITIVE_REFUSALS contains both conflict codes, and context-handoff.mjs does NOT send quotaOriginRunId / retryMode
  assert.equal(DEFINITIVE_REFUSALS.has('cwd-write-conflict'), true);
  assert.equal(DEFINITIVE_REFUSALS.has('quota-retry-conflict'), true);
  const ctxHandoffSrc = readFileSync(new URL('../src/ui/native/components/context-handoff.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(ctxHandoffSrc, /quotaOriginRunId|retryMode/, 'normal context-handoff must not send quotaOriginRunId or retryMode');
});

test('Group 3.2: WorktreeInspector passes expectedSnapshotHash + expectedCleanupHash and omits git worktree prune claim; web-search policy', async t => {
  const { store, calls } = makeMockStore((method) => {
    if (method === 'worktree.inspect') {
      return {
        worktree: { status: 'active', base_mode: 'branch', worktree_path: '/tmp/wt-1', branch: 'tensa/test' },
        worktreeBase: 'head',
        snapshotHash: 'snap-hash-1',
        cleanupHash: 'clean-hash-1',
        targetBranch: 'main',
        targetDirtyCount: 0,
        activeRunInSession: false,
        ignoredFiles: [],
        ignoredFileCount: 0,
        files: [],
        diffText: ''
      };
    }
    if (method === 'worktree.cleanup') {
      return { ok: true, cleaned: true, snapshotHash: 'snap-hash-1', cleanupHash: 'clean-hash-1' };
    }
    return { ok: true };
  });
  t.after(() => store.dispose());

  const m = createMiniReact();
  const UI = createUiKit({ React: m.R });
  const { WorktreeInspector } = createWorktreeInspector({ UI, store });
  const renderWt = () => {
    const tr = m.expand(m.R.createElement(WorktreeInspector, { sessionId: 's-wt', onClose() {}, onCleaned() {} }));
    m.flushEffects();
    return tr;
  };
  renderWt();
  await new Promise(r => setTimeout(r, 20));
  let tree = renderWt();

  const cleanBtn = findAll(tree, n => n.type === 'button' && /清理工作树|清理/.test(textOf(n)))[0];
  assert.ok(cleanBtn, 'should render cleanup button');
  cleanBtn.props.onClick();
  tree = renderWt();
  const confirmBtn = findAll(tree, n => n.type === 'button' && /确认清理/.test(textOf(n)))[0];
  assert.ok(confirmBtn, 'should render confirm cleanup button');
  await confirmBtn.props.onClick();

  const cleanupCall = calls.find(([meth]) => meth === 'worktree.cleanup');
  assert.ok(cleanupCall, 'must call worktree.cleanup');
  assert.equal(cleanupCall[1].expectedSnapshotHash, 'snap-hash-1');
  assert.equal(cleanupCall[1].expectedCleanupHash, 'clean-hash-1');

  // Verify copy removes git worktree prune claim
  const wtSrc = readFileSync(new URL('../src/ui/native/components/worktree-inspector.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(wtSrc, /git worktree prune/, 'missing worktree cleanup confirmation must not claim git worktree prune');

  // Web search policy: codex workspace-exec must be false, read-only remains true
  assert.equal(canAllowWebSearch('codex', 'workspace-exec'), false);
  assert.equal(canAllowWebSearch('codex', 'read-only'), true);
  assert.equal(canAllowWebSearch('claude', 'workspace-exec'), false);
  assert.equal(canAllowWebSearch('claude', 'read-only'), true);
});

test('Overview history sweep: hover-intent debounce prevents sessions.detail flood & UDS backpressure ceiling is >=16MB', async t => {
  makeStorage(t);
  replaceGlobal(t, 'document', { addEventListener() {}, removeEventListener() {}, querySelector: () => null });
  const now = Date.now();
  const { store } = makeMockStore(() => ({ ok: true }));
  t.after(() => store.dispose());
  const detailCalls = [];
  store.loadSessionDetail = async sid => {
    detailCalls.push(sid);
    return { session: { sessionId: sid }, runs: [] };
  };
  store.state.sessions = Array.from({ length: 20 }, (_, i) => ({
    sessionId: `s-sweep-${i}`,
    title: `历史任务 ${i}`,
    backend: 'codex',
    status: 'idle',
    latestRunStatus: 'completed',
    conversationId: 'conv-sweep',
    updatedAt: now - i * 1000
  }));

  const m = createMiniReact();
  const UI = createUiKit({ React: m.R });
  const Widgets = createSharedWidgets(UI);
  const adapter = { currentConversationId: () => 'conv-sweep', openSession() {} };
  const actions = { openInAuxPane() {}, activateAuxTab() {}, closeAuxPane() {}, getAuxWidth: () => 400, setAuxWidth() {} };
  const { OverviewSubagents } = createHostSurfaces({ UI, Widgets, store, adapter, actions });
  const renderOv = () => { const tr = m.expand(m.R.createElement(OverviewSubagents)); m.flushEffects(); return tr; };

  let tree = renderOv();
  const moreBtn = findAll(tree, n => n.props?.['data-testid'] === 'agysub-overview-toggle-swept')[0];
  assert.ok(moreBtn, 'should show expand button for 20 rows');
  moreBtn.props.onClick({ stopPropagation() {} });
  tree = renderOv();

  const rowBtns = findAll(tree, n => n.props?.className === 'asub-ov-row');
  assert.equal(rowBtns.length, 20);
  // Sweeping pointer across all 20 rows without dwelling must trigger ZERO sessions.detail calls
  for (const btn of rowBtns) {
    btn.props.onPointerEnter();
    btn.props.onPointerLeave();
  }
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(detailCalls, [], 'sweeping across 20 rows must not trigger detail prefetch flood');

  // Dwelling on one row past 160ms triggers exactly one prefetch
  rowBtns[3].props.onPointerEnter();
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(detailCalls, ['s-sweep-3']);

  // Verify UDS backpressure ceiling is >= 16MB and logs before dropping
  const { LIMITS } = await import('../src/shared/constants.mjs');
  assert.ok(LIMITS.MAX_UDS_WRITE_BUFFER_BYTES >= 16 * 1024 * 1024);
  const daemonSrc = readFileSync(new URL('../src/core/daemon.mjs', import.meta.url), 'utf8');
  assert.match(daemonSrc, /MAX_UDS_WRITE_BUFFER_BYTES/);
  assert.match(daemonSrc, /uds_backpressure_drop/);
});

test('Quota sync live update: snapshot.backendHealth updates status immediately & probing schedules follow-up loadStatus', async t => {
  makeStorage(t);
  replaceGlobal(t, 'document', { addEventListener() {}, removeEventListener() {}, querySelector: () => null });
  let statusCalls = 0;
  const { store } = makeMockStore((method) => {
    if (method === 'status.get') {
      statusCalls += 1;
      return {
        pid: 1,
        backendHealth: {
          codex: statusCalls === 1
            ? { backend: 'codex', state: 'ok', quotaSync: { state: 'probing', lastProbeAt: null, errorCode: '' } }
            : { backend: 'codex', state: 'ok', quotaSync: { state: 'synced', lastProbeAt: Date.now(), errorCode: '' }, quota: { windows: [{ id: 'primary', label: '5h', usedPercent: 0, remainingPercent: 100 }] } }
        }
      };
    }
    return { ok: true };
  });
  t.after(() => store.dispose());

  await store.loadStatus();
  assert.equal(store.state.status.backendHealth.codex.quotaSync.state, 'probing');

  // Snapshot push carrying backendHealth immediately resolves probing without waiting for poll
  store.handlePush({
    kind: 'snapshot',
    revision: 1,
    daemonReady: true,
    activeRuns: 0,
    sessions: [],
    backendHealth: {
      codex: {
        backend: 'codex',
        state: 'ok',
        quotaSync: { state: 'synced', lastProbeAt: Date.now(), errorCode: '' },
        quota: { windows: [{ id: 'primary', label: '5h', usedPercent: 10, remainingPercent: 90 }] }
      }
    }
  });
  assert.equal(store.state.status.backendHealth.codex.quotaSync.state, 'synced');
  assert.equal(store.state.status.backendHealth.codex.quota.windows[0].remainingPercent, 90);
});

test('静默 counts from the last event: not from the start, not from reopening the panel or the session', async t => {
  const started = Date.now() - 14 * 60_000;
  let eventAt = Date.now() - 5_000;
  const session = () => ({
    sessionId: 's-q', backend: 'gemini-desktop', status: 'running', latestRunId: 'r-q', latestRunStatus: 'running',
    hasActiveRun: true, latestStartedAt: started, updatedAt: started, latestEventAt: eventAt
  });
  const events = () => [{ itemId: 'tool', seq: 1, updatedSeq: 1, type: 'tool_call_update', status: 'ok', payload: {}, createdAt: started, updatedAt: eventAt }];
  const open = () => {
    const { store } = makeMockStore(method => method === 'sessions.detail'
      ? { session: session(), runs: [{ runId: 'r-q', status: 'running', startedAt: started }], latestRunEvents: events() }
      : method === 'runs.events' ? { events: events() } : { sessions: [session()] });
    t.after(() => store.dispose());
    return store;
  };
  const minutes = store => Math.floor(store.liveIdleMs('r-q') / 60_000);

  const busy = open();
  await busy.refreshSessions();
  assert.equal(minutes(busy), 0, 'started 14 minutes ago but active five seconds ago');

  eventAt = Date.now() - 7 * 60_000;
  const quiet = open();
  await quiet.refreshSessions();
  assert.equal(minutes(quiet), 7);
  await quiet.loadSessionDetail('s-q');
  assert.equal(minutes(quiet), 7, 'opening the session is not activity');
  await quiet.loadRunEvents('r-q');
  assert.equal(minutes(quiet), 7, 'reading the whole turn is not activity');

  eventAt = Date.now();
  await quiet.refreshSessions();
  assert.equal(minutes(quiet), 0, 'a tool call counts even when the status line stays the same');
});

test('a built-in subagent of Antigravity shows no 静默 unless its real activity is known', () => {
  const store = { liveIdleMs: () => Infinity }, now = Date.now();
  const row = { origin: 'host-native', nativeHost: 'antigravity', latestRunId: 'nativerun:x', updatedAt: now - 46 * 60_000 };
  assert.equal(sessionIdleMs(row, store), null);
  assert.ok(sessionIdleMs({ ...row, latestEventAt: now - 5_000 }, store) < 10_000);
  assert.ok(sessionIdleMs({ ...row, latestEventAt: now - 10 * 60_000 }, store) >= 10 * 60_000);
  // The clock of an opened page does not outlive newer activity.
  assert.ok(sessionIdleMs({ ...row, latestEventAt: now - 5_000 }, { liveIdleMs: () => 9 * 60_000 }) < 10_000);
});
