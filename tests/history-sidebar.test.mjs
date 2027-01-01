import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';
import {
  createWorkspaceView,
  describeHistoryStatus,
  describeSessionOrigin,
  historyExecLabel
} from '../src/ui/native/components/workspace.mjs';

function createHookHarness({ runEffects = false } = {}) {
  let slots = [];
  let idx = 0;
  // Pending effects keyed by hook slot: re-rendering before a flush replaces (never duplicates) the queued effect,
  // and the cleanup always targets the slot's current effect, so no interval is leaked.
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
    // Run every effect cleanup (intervals such as the running-session poll) so node --test can exit.
    unmount() { pending = new Map(); slots.forEach((s, i) => { if (s && typeof s.cleanup === 'function') { s.cleanup(); slots[i] = undefined; } }); }
  };
}

const findAll = (node, pred, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach(n => findAll(n, pred, out)); return out; }
  if (pred(node)) out.push(node);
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
const hasClass = (n, c) => String(n.props?.className || '').split(/\s+/).includes(c);

function makeStore(sessions) {
  return {
    state: { sessions, details: new Map(), runEvents: new Map(), queuedBySession: new Map(), auxSelected: false, auxSessionId: '', auxRole: '', auxStatus: 'completed' },
    subscribe: () => () => {},
    getRevision: () => 0,
    emit() {},
    async request() { return { ok: true }; },
    async refreshSessions() { return {}; },
    async loadSessionDetail() { return null; },
    async loadRunEvents() { return []; }
  };
}

const now = Date.now();
const SESSIONS = [
  { sessionId: 'x1', backendSessionId: 'native', hostKind: 'codex', backend: 'claude', model: 'claude-opus-5-5', status: 'running', latestRunStatus: 'running', latestRunId: 'r1', title: 'R6.2 · 很长很长的标题需要完整占据第一行', updatedAt: now },
  { sessionId: 'x2', hostKind: 'antigravity', backend: 'agy', status: 'idle', latestRunStatus: 'completed', title: '缓存与用量统计', updatedAt: now - 1 },
  { sessionId: 'x3', hostKind: 'claude', backend: 'codex', model: 'gpt-6.2-sol', status: 'idle', latestRunStatus: 'failed', title: '项目文件核查', updatedAt: now - 2 }
];
const Widgets = { StatusIcon: 'StatusIcon', SubagentContextRing: 'Ring', SubagentSpeedDial: 'Dial', NativeMarkdownView: 'Md' };

function mount({ web = false, innerWidth, runEffects = false, mode = 'fullscreen' } = {}) {
  const prevWidth = globalThis.innerWidth;
  if (innerWidth !== undefined) globalThis.innerWidth = innerWidth;
  const harness = createHookHarness({ runEffects });
  const UI = createUiKit({ React: harness.R });
  const adapter = { currentConversationId: () => '', ...(web ? { web: true } : {}) };
  const store = makeStore(SESSIONS.map(s => ({ ...s })));
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter });
  const props = { initialSessionId: 'x1', mode, onToggleFullscreen() {} };
  const render = () => harness.render(SubagentWorkspaceView, props);
  return { harness, store, render, restore: () => { harness.unmount(); globalThis.innerWidth = prevWidth; } };
}

test('history origin: de-duplicated source → executor, Antigravity CLI naming, spoken label', () => {
  assert.equal(historyExecLabel('agy'), 'Antigravity CLI');
  assert.equal(historyExecLabel('claude'), 'Claude');
  const cross = describeSessionOrigin({ hostKind: 'codex', backend: 'claude' });
  assert.equal(cross.text, 'Codex → Claude');
  assert.equal(cross.showHost, true);
  assert.equal(cross.label, '来源 Codex · 执行端 Claude');
  const agy = describeSessionOrigin({ backend: 'agy' });
  assert.equal(agy.text, 'Antigravity CLI', 'Antigravity host + Antigravity CLI is not repeated');
  assert.equal(agy.showHost, false);
  assert.equal(describeSessionOrigin({ hostKind: 'claude', backend: 'claude' }).text, 'Claude');
  assert.equal(describeSessionOrigin({ hostKind: 'codex', backend: 'claude' }, { hideHost: true }).text, 'Claude', 'host filter implies the host');
});

test('history status: calm states are silent, attention states are explicit', () => {
  assert.equal(describeHistoryStatus({ latestRunStatus: 'completed' }).label, '');
  assert.equal(describeHistoryStatus({ status: 'idle' }).label, '');
  assert.deepEqual(describeHistoryStatus({ latestRunStatus: 'failed' }), { status: 'failed', label: '失败', tone: 'err' });
  assert.equal(describeHistoryStatus({ latestRunStatus: 'running', latestStatusPhase: 'waiting_approval' }).label, '待审批');
  assert.equal(describeHistoryStatus({ latestRunStatus: 'running' }).label, '运行中');
});

test('history toggle sits at the fixed top-left, before header and drawer, with explicit aria', () => {
  const { render } = mount();
  let ws = render();
  const toggle = byTestId(ws, 'agysub-ws-history-toggle')[0];
  assert.ok(toggle, 'toggle rendered in fullscreen');
  assert.equal(ws.children.filter(Boolean)[0], toggle, 'toggle is the first child of .asub-ws (never inside the right header group)');
  const right = findAll(ws, n => n.props?.className === 'asub-ws-head-right')[0];
  assert.equal(byTestId(right, 'agysub-ws-history-toggle').length, 0);
  const side = byTestId(ws, 'agysub-ws-side')[0];
  assert.equal(toggle.props['aria-expanded'], true);
  assert.equal(toggle.props['aria-controls'], side.props.id);
  assert.equal(toggle.props['aria-label'], '收起左侧会话记录');
  assert.equal(toggle.props.title, undefined);
  assert.equal(findAll(toggle, n => hasClass(n, 'asub-hover-tip'))[0]?.children?.[0], '切换会话列表侧栏');
  assert.equal(findAll(toggle, n => n.type === 'svg')[0].props.width, 18);
  assert.equal(findAll(toggle, n => hasClass(n, 'asub-hist-toggle-pane')).length, 1, 'open glyph fills the left pane');
  // Drawer is the first body child (left, first in focus order)
  const body = findAll(ws, n => n.props?.className === 'asub-ws-body')[0];
  const bodyKids = body.children.filter(Boolean);
  assert.equal(bodyKids[0], side);
  assert.ok(hasClass(bodyKids[1], 'asub-ws-main'));
  assert.equal(ws.props['data-history'], 'open');

  toggle.props.onClick();
  ws = render();
  const closed = byTestId(ws, 'agysub-ws-history-toggle')[0];
  assert.equal(closed.props['aria-expanded'], false);
  assert.equal(closed.props['aria-label'], '展开左侧会话记录');
  assert.equal(findAll(closed, n => hasClass(n, 'asub-hist-toggle-pane')).length, 0, 'closed glyph is outline only');
  assert.equal(byTestId(ws, 'agysub-ws-side').length, 0);
  assert.equal(ws.children.filter(Boolean)[0], closed, 'toggle keeps its place when closed');
  assert.equal(ws.props['data-history'], 'closed');
});

test('history rows: title alone on line 1, de-duplicated source/model/status on line 2', () => {
  const { render } = mount();
  const ws = render();
  const rows = findAll(byTestId(ws, 'agysub-ws-side')[0], n => n.type === 'button' && n.props.className === 'asub-ov-row');
  assert.equal(rows.length, 3);
  const [running] = rows.filter(r => textOf(r).includes('R6.2'));
  const copy = running.children.filter(Boolean)[0];
  const [line1, line2] = copy.children.filter(Boolean);
  assert.equal(line1.props.className, 'asub-hist-top');
  const title = findAll(line1, n => hasClass(n, 'asub-ov-row-title'))[0];
  assert.equal(textOf(title), 'R6.2 · 很长很长的标题需要完整占据第一行');
  const runMark = findAll(line1, n => hasClass(n, 'asub-hist-mark'))[0];
  assert.equal(runMark.props['data-kind'], 'run');
  assert.equal(runMark.props['aria-label'], '运行中');
  assert.equal(line2.props.className, 'asub-hist-meta');
  const origin = findAll(line2, n => hasClass(n, 'asub-hist-origin'))[0];
  assert.equal(textOf(origin), 'Codex→Claude', 'host, arrow, executor are separate non-breaking parts');
  assert.equal(textOf(findAll(line2, n => hasClass(n, 'asub-hist-model'))[0]), 'Opus 5.5', 'executor name is not repeated in the model');
  assert.match(running.props['aria-label'], /来源 Codex · 执行端 Claude/);

  const agy = rows.find(r => textOf(r).includes('缓存与用量统计'));
  assert.equal(textOf(findAll(agy, n => hasClass(n, 'asub-hist-origin'))[0]), 'Antigravity CLI');
  assert.equal(findAll(agy, n => hasClass(n, 'asub-hist-status')).length, 0, 'completed rows stay quiet');
  const agyMark = findAll(agy, n => hasClass(n, 'asub-hist-mark'))[0];
  assert.equal(agyMark.props['data-kind'], 'done', 'completed rows use quiet tick mark');
  const failed = rows.find(r => textOf(r).includes('项目文件核查'));
  const failMark = findAll(failed, n => hasClass(n, 'asub-hist-mark'))[0];
  assert.equal(failMark.props['data-kind'], 'alert');
  assert.equal(failMark.props['data-tone'], 'err');
  assert.equal(failMark.props['aria-label'], '失败');
  assert.equal(findAll(ws, n => n.props?.['aria-label'] === '来源宿主').length, 1, 'source host filter kept');
});

test('narrow overlay: starts closed, scrim, closes on pick / scrim / Esc and restores focus; wide keeps open', () => {
  const listeners = {};
  const prevDoc = globalThis.document;
  const prevAdd = globalThis.addEventListener;
  const prevRemove = globalThis.removeEventListener;
  globalThis.addEventListener = () => {};
  globalThis.removeEventListener = () => {};
  globalThis.document = {
    addEventListener: (t, f) => { listeners[t] = f; },
    removeEventListener: (t, f) => { if (listeners[t] === f) delete listeners[t]; }
  };
  const { harness, render, restore } = mount({ web: true, innerWidth: 600, runEffects: true });
  try {
    let ws = render();
    harness.flush(); // mount effects (width tracking) run before any user click, as in React
    ws = render();
    let toggle = byTestId(ws, 'agysub-ws-history-toggle')[0];
    assert.equal(toggle.props['aria-expanded'], false, 'narrow starts closed so nothing covers the conversation');
    let focused = 0;
    toggle.props.ref.current = { focus: () => { focused++; } };

    const open = () => { byTestId(render(), 'agysub-ws-history-toggle')[0].props.onClick(); ws = render(); harness.flush(); ws = render(); };
    open();
    assert.equal(byTestId(ws, 'agysub-ws-side')[0].props['data-overlay'], 'true');
    assert.equal(byTestId(ws, 'agysub-ws-history-scrim').length, 1);
    assert.equal(ws.props['data-history-overlay'], 'true');

    // pick a session → closes + focus back on toggle
    findAll(ws, n => n.type === 'button' && n.props.className === 'asub-ov-row' && textOf(n).includes('项目文件核查'))[0].props.onClick();
    ws = render();
    assert.equal(byTestId(ws, 'agysub-ws-side').length, 0);
    assert.equal(focused, 1);

    // scrim
    open();
    byTestId(ws, 'agysub-ws-history-scrim')[0].props.onClick();
    ws = render();
    assert.equal(byTestId(ws, 'agysub-ws-side').length, 0);
    assert.equal(focused, 2);

    // Esc (document listener only while the overlay is open)
    open();
    assert.equal(typeof listeners.keydown, 'function');
    let prevented = false;
    listeners.keydown({ key: 'Escape', defaultPrevented: false, isComposing: false, preventDefault: () => { prevented = true; } });
    ws = render();
    harness.flush();
    assert.equal(prevented, true);
    assert.equal(byTestId(render(), 'agysub-ws-side').length, 0);
    assert.equal(focused, 3);
    assert.equal(listeners.keydown, undefined, 'Esc listener removed once closed');
  } finally {
    restore();
    globalThis.document = prevDoc;
    globalThis.addEventListener = prevAdd;
    globalThis.removeEventListener = prevRemove;
  }

  // Wide: picking keeps the drawer open, no scrim
  const wide = mount({ web: true, innerWidth: 1280 });
  try {
    let ws = wide.render();
    findAll(ws, n => n.type === 'button' && n.props.className === 'asub-ov-row' && textOf(n).includes('项目文件核查'))[0].props.onClick();
    ws = wide.render();
    assert.equal(byTestId(ws, 'agysub-ws-side').length, 1);
    assert.equal(byTestId(ws, 'agysub-ws-history-scrim').length, 0);
  } finally { wide.restore(); }
});

test('docked mode keeps its own session switcher: no history toggle, no drawer', () => {
  const { render } = mount({ mode: 'docked' });
  const ws = render();
  assert.equal(byTestId(ws, 'agysub-ws-history-toggle').length, 0);
  assert.equal(byTestId(ws, 'agysub-ws-side').length, 0);
  assert.equal(ws.props['data-history'], undefined);
});

test('history CSS: left drawer, fixed toggle, unbroken origin, narrow degradations', () => {
  assert.match(NATIVE_STYLES, /\.asub-ws-side\.asub-hist-side\{border-left:0;border-right:1px solid/);
  assert.match(NATIVE_STYLES, /\.asub-hist-toggle\{position:absolute;[^}]*left:10px/);
  assert.match(NATIVE_STYLES, /\.asub-hist-side\[data-overlay=true\]\{position:absolute;inset:var\(--asub-ws-head-h\) auto 0 0/);
  assert.match(NATIVE_STYLES, /\.asub-hist-meta\{[^}]*white-space:nowrap/);
  assert.match(NATIVE_STYLES, /@container asub-hist \(max-width:190px\)\{\.asub-hist-host,\.asub-hist-arrow\{display:none\}/);
  const css = readFileSync(new URL('../src/ui/web/history.css', import.meta.url), 'utf8');
  assert.match(css, /#app \.asub-hist-toggle\{left:12px/);
  assert.doesNotMatch(css, /asub-hist-toggle\{[^}]*\bright:/, 'toggle is never anchored to the right');
  assert.match(css, /#app \.asub-ws-header \.origin\{[^}]*white-space:nowrap/);
  assert.doesNotMatch(css, /\.origin\{display:none\}/, 'narrow header keeps the source on a second line instead of hiding it');
  assert.match(css, /\[data-narrow="true"\][^{]*\.asub-ws-head-origin\{order:3;flex:1 0 100%/, 'the source gets a line of its own');
  assert.match(css, /\.asub-ws-head-right\{flex:none\}/, 'actions never shrink under the title');
});

test('web header: source once, short composer placeholder with key help, compact fork confirmation', () => {
  const { render, restore } = mount({ web: true, innerWidth: 1280 });
  try {
    let ws = render();
    const header = byTestId(ws, 'agysub-ws-header')[0];
    assert.equal(textOf(findAll(header, n => hasClass(n, 'asub-hist-origin'))[0]), 'Codex→Claude');
    assert.equal(findAll(ws, n => n.props?.className === 'asub-ws-ident' ).flatMap(n => findAll(n, m => m.props?.key === 'backend')).length, 0, 'meta row does not repeat the backend');
    const input = findAll(ws, n => n.type === 'textarea')[0];
    assert.equal(input.props.placeholder, '运行中，追问将排队…');
    assert.match(input.props.title, /Shift\+Enter 换行/);
    assert.match(input.props['aria-label'], /Enter 排队/);
    const fork = findAll(header, n => findAll(n, m => hasClass(m, 'asub-fork-label')).length && n.props?.onClick)[0];
    assert.equal(fork.props['aria-label'], '分叉');
    assert.equal(textOf(fork), '分叉');
  } finally { restore(); }
});

test('history speaks silence only when confirmed for the row', () => {
  const { render, store } = mount();
  store.liveIdleMs = () => 190000;
  store.quietCheckedAt = () => 0;
  const label = () => findAll(render(), n => n.props?.role === 'option' && textOf(n).includes('R6.2'))[0].props['aria-label'];
  assert.doesNotMatch(label(), /静默/);
  store.quietCheckedAt = id => id === 'r1' ? Date.now() : 0;
  assert.match(label(), /静默/);
});

test('history marks queued and starting as active', () => {
  for (const status of ['queued', 'starting']) {
    const { render, store } = mount();
    Object.assign(store.state.sessions[0], { status, latestRunStatus: status });
    const row = findAll(render(), n => n.props?.role === 'option' && textOf(n).includes('R6.2'))[0];
    assert.equal(findAll(row, n => hasClass(n, 'asub-hist-mark'))[0].props['data-kind'], 'run');
  }
});

test('embedded list reads account totals separately from authorized backend actions', () => {
  const harness = createHookHarness();
  const store = makeStore([]);
  store.state.status = { backendHealth: {}, quotaOverview: { codex: { quota: { windows: [{ usedPercent: 17 }] } } } };
  const { SubagentWorkspaceView } = createWorkspaceView({ UI: createUiKit({ React: harness.R }), Widgets, store,
    adapter: { embedded: true, web: true, currentConversationId: () => '' } });
  const tree = harness.render(SubagentWorkspaceView, { searchOpen: false });
  assert.match(textOf(byTestId(tree, 'agysub-quota-strip')), /Codex83%/);
});
