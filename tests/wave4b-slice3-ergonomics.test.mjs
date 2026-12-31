import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createLiveIdleBadge } from '../src/ui/native/components/live-idle-badge.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import { describeBackendTrafficLight, formatIdleBadge } from '../src/ui/shared/attention-inbox.mjs';
import { createNewRunDialog } from '../src/ui/shared/new-run-dialog.mjs';
import { createMiniReact, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';

const byClass = (tree, cls) => findAll(tree, n => n.props.className?.split(' ').includes(cls));
const button = (tree, label) => findAll(tree, n => n.type === 'button' && textOf(n) === label)[0];
const input = tree => findAll(tree, n => n.type === 'textarea')[0];
const search = tree => findAll(tree, n => n.props.role === 'combobox')[0];
const row = (id, status = 'completed', extra = {}) => ({
  sessionId: id, conversationId: 'c', title: id, backend: 'codex', cwd: '/project',
  model: 'test-model', effort: 'high', status, latestRunId: 'r-' + id, ...extra
});

function replace(t, key, value) {
  const old = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
}

function setup(t, sessions, adapterProps = {}) {
  const harness = createMiniReact();
  const { R, expand } = harness;
  const UI = createUiKit({ React: R });
  const store = createRpcStore();
  t.after(() => store.dispose());
  const adapter = { currentConversationId: () => 'c', ...adapterProps };
  const deps = { UI, Widgets: createSharedWidgets(UI), store, adapter };
  const { SubagentWorkspaceView } = createWorkspaceView(deps);
  const calls = [], drafts = [], opened = [];
  const { OverviewSubagents } = createHostSurfaces({
    ...deps, actions: { openInAuxPane: (...args) => opened.push(args) }
  });
  store.state.settings = createDefaultSettings();
  store.state.sessions = sessions;
  store.request = async (method, params) => { calls.push([method, params]); return {}; };
  store.loadSessionDetail = async () => {};
  store.loadRunEvents = async () => [];
  store.markSessionViewed = () => {};
  for (const session of sessions) {
    const run = { runId: session.latestRunId, status: session.status, promptSummary: '原任务', permission: 'read-only' };
    store.state.details.set(session.sessionId, { session, runs: [run] });
    store.state.runEvents.set(run.runId, []);
  }
  const render = (props = {}) => expand(R.createElement(SubagentWorkspaceView, {
    initialSessionId: sessions[0].sessionId, onOpenNewRunDraft: draft => drafts.push(draft), ...props
  }));
  const overview = () => expand(R.createElement(OverviewSubagents), 'overview');
  return { ...harness, render, overview, store, calls, drafts, opened, adapter };
}

for (const web of [false, true]) {
  test(`#12 ${web ? 'Web' : 'Native'} measures the container, keeps two quoted lines wide and returns to the composer narrow`, async t => {
    replace(t, 'document', new EventTarget());
    replace(t, 'innerWidth', 1900);
    let resize, observed, disconnected = false;
    replace(t, 'ResizeObserver', class {
      constructor(fn) { resize = width => fn([{ contentRect: { width } }]); }
      observe(root) { observed = root; }
      disconnect() { disconnected = true; }
    });
    const { render, flushEffects, store } = setup(t, [
      row('wt', 'completed', { worktreePath: '/project-wt', worktreeStatus: 'active' })
    ], { web });
    store.request = async method => {
      assert.equal(method, 'worktree.inspect');
      return {
        worktree: { status: 'active' }, files: [{ path: 'a', added: 1, removed: 1 }],
        diffText: 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new'
      };
    };
    const root = { clientWidth: 1000 };
    let focused = 0;
    let tree = render();
    tree.props.ref.current = root;
    input(tree).props.ref.current = { focus: () => focused++, style: {} };
    flushEffects();
    assert.equal(observed, root);
    findByTestId(render(), 'agysub-ws-worktree-btn').props.onClick();
    assert.equal(input(render()), undefined);
    resize(1280);
    tree = render();
    flushEffects();
    await Promise.resolve();
    tree = render();
    assert.equal(tree.props['data-wide-diff'], 'true');
    assert.equal(byClass(tree, 'asub-ws-main').length, 2);
    const buttons = byClass(tree, 'asub-diff-quote');
    assert.equal(buttons.length, 2);
    for (const btn of buttons) btn.props.onClick({});
    tree = render();
    assert.equal(focused, 2);
    assert.equal(byClass(tree, 'asub-diff-pane').length, 1);
    assert.deepEqual(byClass(tree, 'asub-quote-chip').map(n => n.props.title), ['a:L1（改动前）\n-old', 'a:L1\n+new']);
    resize(1279);
    tree = render();
    flushEffects();
    await Promise.resolve();
    assert.equal(input(tree), undefined);
    byClass(render(), 'asub-diff-quote')[0].props.onClick({ shiftKey: true });
    tree = render();
    flushEffects();
    assert.ok(input(tree));
    assert.equal(byClass(tree, 'asub-diff-pane').length, 0);
    assert.equal(focused, 3);
    resize(1800);
    findByTestId(render(), 'agysub-ws-worktree-btn').props.onClick();
    tree = render({ mode: 'docked' });
    flushEffects();
    assert.equal(tree.props['data-wide-diff'], undefined);
    assert.equal(disconnected, true);
  });
}

test('#13 idle thresholds, invalid samples and floored minutes', () => {
  for (const backend of ['claude', 'codex', 'agy', 'gemini-desktop']) {
    const [start, warn] = backend === 'gemini-desktop' ? [120_000, 360_000] : [90_000, 300_000];
    for (const ms of [null, NaN, Infinity, -1, start-1]) assert.equal(formatIdleBadge(ms, backend), null);
    for (const idleMs of [start, warn-1, warn, warn+61_000]) {
      assert.deepEqual(formatIdleBadge(idleMs, backend), {
        text: '静默 ' + Math.floor(idleMs / 60_000) + 'm', tone: idleMs < warn ? 'muted' : 'warn', idleMs
      });
    }
  }
});

test('#13 isolated 15s clocks use stream age first, then start time, across Overview, history and live banner', t => {
  replace(t, 'document', new EventTarget());
  const timers = new Map();
  replace(t, 'setInterval', (fn, ms) => { timers.set(fn, ms); return fn; });
  replace(t, 'clearInterval', id => timers.delete(id));
  const session = row('a', 'running', { latestStartedAt: Date.now() - 301_000 });
  const { store, render, overview, flushEffects, calls } = setup(t, [session, row('b')]);
  store.liveIdleMs = () => Infinity;
  store.quietCheckedAt = () => Date.now();
  assert.equal(byClass(overview(), 'asub-idle-pill').length, 1);
  assert.deepEqual(byClass(render(), 'asub-idle-pill').map(textOf), ['静默 5m', '静默 5m']);
  flushEffects();
  const ticks = [...timers].filter(([, ms]) => ms === 15_000);
  assert.equal(ticks.length, 3);
  store.liveIdleMs = id => id === 'r-a' ? 0 : Infinity;
  for (const [tick] of ticks) tick();
  assert.equal(byClass(render(), 'asub-idle-pill').length, 0);
  assert.equal(byClass(overview(), 'asub-idle-pill').length, 0);
  assert.deepEqual(calls, []);
});

test('#13 traffic light prioritizes availability, cooldown and both slot limits over tier', () => {
  const light = (patch = {}, status = {}, probe) => describeBackendTrafficLight({
    backend: 'agy', profile: { enabled: true, maxConcurrent: 3, activeSlots: 1, ...patch },
    status, probes: { agy: probe }
  });
  const cooling = { backendHealth: { agy: { state: 'cooldown', resetLabel: '15:30' } } };
  assert.equal(light({ enabled: false }, cooling).tone, 'err');
  assert.deepEqual(light({}, cooling, { available: false, error: '需要登录' }),
    { tone: 'err', label: '当前未就绪', detail: '需要登录' });
  assert.match(light({ activeSlots: 3 }, cooling).detail, /15:30/);
  assert.equal(light({}, cooling).tone, 'warn');
  assert.equal(light({ activeSlots: 3, quotaTier: 'abundant' }).label, '槽位已满 3/3 · 将排队');
  assert.equal(light({}, { slots: { held: 6, max: 6, byBackend: { agy: 2 } } }).label, '槽位已满 6/6 · 将排队');
  for (const [quotaTier, tone, label] of [['scarce', 'warn', '就绪 · 稀缺额度 1/3'],
    ['abundant', 'ok', '就绪 · 额度充裕 1/3'], ['', 'ok', '就绪 1/3']]) {
    assert.deepEqual(light({ quotaTier }), { tone, label, detail: '' });
  }
});

test('#13 dialog subscribes to live status/probes, keeps backend and permits manual submission on red', t => {
  const { R, expand, flushEffects, store, calls } = setup(t, [row('a')]);
  const Dialog = createNewRunDialog({ React: R });
  const render = () => expand(R.createElement(Dialog, { store, draft: { backend: 'codex', prompt: 'abc' } }));
  store.state.settings.platforms.codex.enabled = true;
  store.state.status = { slots: { byBackend: { codex: 2 }, max: 6, held: 4 } };
  store.loadStatus = store.loadProbes = async () => {};
  let keys;
  store.subscribeSlices = sliceKeys => { keys = sliceKeys; return () => {}; };
  assert.equal(textOf(byClass(render(), 'asub-traffic-light')), '就绪 2/6');
  flushEffects();
  assert.deepEqual(keys, ['settings', 'status', 'probes']);
  store.state.probes = { codex: { available: false, error: '未登录' } };
  const tree = render();
  assert.match(textOf(byClass(tree, 'asub-traffic-light')), /当前未就绪.*未登录/);
  assert.equal(findAll(tree, n => n.props.name === 'backend')[0].props.value, 'codex');
  assert.equal(findAll(tree, n => n.props.type === 'submit')[0].props.disabled, false);
  assert.ok(calls.every(([method]) => method === 'workspaces.recent'));
});

test('#13 latest failure only fills, focuses or opens a same-backend draft, with capped permission', async t => {
  const session = row('failed', 'failed');
  const { render, store, drafts, calls, adapter } = setup(t, [session]);
  store.state.settings.global.permissionCeiling = 'full-access';
  store.state.settings.platforms.codex.permissionCeiling = 'full-access';
  const runs = store.state.details.get('failed').runs;
  const latest = runs[0];
  runs.unshift({ ...latest, runId: 'past', errorCode: 'permission-denied' });
  let focused = 0;
  let tree = render();
  assert.equal(byClass(tree, 'asub-error-actions').length, 1);
  assert.equal(button(tree, '提权并重开'), undefined);
  input(tree).props.ref.current = { focus: () => focused++ };
  await button(tree, '编辑后重试').props.onClick();
  assert.equal(input(render()).props.value, '原任务');
  assert.equal(focused, 1);
  await button(tree, '改配置重开').props.onClick();
  const base = { backend: 'codex', cwd: '/project', model: 'test-model', effort: 'high', prompt: '原任务',
    role: undefined, title: 'failed', hostKind: 'antigravity', conversationId: 'c', linkConversation: true,
    retryOfSessionId: 'failed', sourceIntent: 'inherit', notifyOnComplete: true, allowWebSearch: false };
  assert.deepEqual(drafts.pop(), { ...base, permission: 'read-only' });
  for (const reason of ['permission-denied', 'sandbox', 'read-only', 'write-denied', 'forbidden', '只读']) {
    latest.errorMessage = reason;
    for (const [permission, expectedNext] of [['read-only', 'workspace-exec'], ['workspace-exec', 'full-access']]) {
      latest.permission = permission;
      tree = render();
      await button(tree, '提权并重开').props.onClick();
      assert.deepEqual(drafts.pop(), { ...base, permission: expectedNext });
    }
    latest.permission = 'full-access';
    assert.equal(button(render(), '提权并重开'), undefined);
  }
  latest.permission = 'read-only';
  assert.equal(textOf(byClass(render({ onOpenNewRunDraft: null }), 'asub-error-actions')[0]), '编辑后重试');
  latest.errorMessage = '';
  for (const errorCode of ['quota-exceeded', 'backend-quota-cooldown']) {
    latest.errorCode = errorCode;
    tree = render();
    assert.equal(byClass(tree, 'asub-error-actions').length, 0);
    assert.doesNotMatch(textOf(tree), /切换后端|改配置重开|编辑后重试/);
  }
  latest.errorCode = 'input-required';
  await button(render(), '回复补充输入').props.onClick();
  latest.errorCode = '';
  latest.status = 'input_required';
  await button(render(), '回复补充输入').props.onClick();
  assert.equal(input(render()).props.value, '原任务');
  assert.equal(focused, 3);
  adapter.embedded = store.hostScoped = true;
  store.supportsMethod = name => name === 'runs.start';
  assert.ok(button(render(), '回复补充输入'));
  latest.status = 'failed';
  latest.errorMessage = 'permission-denied';
  assert.ok(button(render(), '编辑后重试'));
  assert.equal(button(render(), '提权并重开'), undefined);
  adapter.readOnly = true;
  assert.equal(byClass(render(), 'asub-error-actions').length, 0);
  adapter.readOnly = false;
  store.supportsMethod = () => false;
  assert.equal(byClass(render(), 'asub-error-actions').length, 0);
  adapter.embedded = store.hostScoped = false;
  for (const patch of [{ hasActiveRun: true }, { latestRunId: 'next' }, { origin: 'host-native' }, { status: 'archived' }]) {
    Object.assign(session, patch);
    assert.equal(byClass(render(), 'asub-error-actions').length, 0);
    Object.assign(session, { hasActiveRun: false, latestRunId: latest.runId, origin: '', status: 'failed' });
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(drafts, []);
});

test('#13 long prompt is fetched intact on click and stale replies cannot replace another session draft', async t => {
  const { render, store, drafts, calls } = setup(t, [row('first', 'failed'), row('second')]);
  const run = store.state.details.get('first').runs[0];
  run.promptTruncated = true;
  const prompt = '长文本'.repeat(300);
  store.loadRunPrompt = async id => {
    assert.equal(id, run.runId);
    return { prompt };
  };
  await button(render(), '改配置重开').props.onClick();
  assert.equal(drafts.pop().prompt, prompt);
  for (const flag of ['requiresOriginal', 'legacy']) {
    store.loadRunPrompt = async () => ({ [flag]: true, prompt: 'partial' });
    await button(render(), '改配置重开').props.onClick();
    assert.deepEqual(drafts, []);
    assert.match(textOf(render()), /脱敏|部分任务说明/);
  }
  store.loadRunPrompt = async () => ({ truncated: true, prompt: 'cut' });
  await button(render(), '编辑后重试').props.onClick();
  assert.match(textOf(render()), /部分任务说明/);
  assert.equal(input(render()).props.value, '');
  const gate = Promise.withResolvers();
  store.loadRunPrompt = () => gate.promise;
  const pending = button(render(), '改配置重开').props.onClick();
  findAll(render(), n => n.props.role === 'option' && textOf(n).includes('second'))[0].props.onClick();
  gate.resolve({ prompt });
  await pending;
  assert.deepEqual(drafts, []);
  assert.deepEqual(calls, []);
});

test('#14 Overview activates an existing Gemini, surfaces failure, falls back for legacy and other backends', async t => {
  const approval = { latestStatusPhase: 'waiting_approval' };
  const sessions = [
    row('gem', 'running', { ...approval, backend: 'gemini-desktop' }), row('cli', 'running', approval),
    row('native', 'running', { ...approval, origin: 'host-native' })
  ];
  const { overview, store, opened, calls } = setup(t, sessions);
  const activated = [];
  let stopped = 0;
  store.supportsMethod = name => name === 'attention.activateTarget';
  store.activateApprovalTarget = async id => {
    activated.push(id);
    return { ok: false, code: 'gemini-not-running', message: 'Gemini 未运行，请先手动打开。' };
  };
  const buttons = byClass(overview(), 'asub-ov-approval-btn');
  assert.equal(buttons.length, 2);
  const click = id => buttons.find(b => b.props['aria-label'].endsWith(id)).props.onClick({ stopPropagation() { stopped++; } });
  await click('gem');
  assert.deepEqual(activated, ['gem']);
  assert.deepEqual(opened, []);
  assert.match(textOf(byClass(overview(), 'asub-ov-approval-error')), /Gemini 未运行，请先手动打开/);
  button(overview(), '×').props.onClick();
  assert.equal(byClass(overview(), 'asub-ov-approval-error').length, 0);
  store.activateApprovalTarget = async () => ({ ok: true });
  await click('gem');
  assert.deepEqual(opened, []);
  await click('cli');
  store.supportsMethod = () => false;
  await click('gem');
  assert.deepEqual(opened.map(([id]) => id), ['cli', 'gem']);
  assert.equal(stopped, 4);
  assert.deepEqual(calls, []);
});

function keyEvent(key, patch = {}) {
  return Object.assign(new Event('keydown', { cancelable: true }), { key, ...patch });
}

test('#17 keyboard follows visible group order, wraps, scrolls, reconciles filtering and restores focus', async t => {
  const doc = new EventTarget();
  const win = new EventTarget();
  replace(t, 'document', doc);
  replace(t, 'window', win);
  replace(t, 'innerWidth', 1100);
  replace(t, 'requestAnimationFrame', fn => fn());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sessions = [row('done'), row('needs input', 'waiting_approval'), row('failed', 'failed')];
  const { render, flushEffects, store } = setup(t, sessions);
  store.request = async (method, params) => {
    assert.equal(method, 'sessions.list');
    return { sessions: params.query === 'match' ? [sessions[2]] : [] };
  };
  let focused = 0;
  const tree = render();
  const box = { focus() { doc.activeElement = box; }, blur() { doc.activeElement = null; } };
  search(tree).props.ref.current = box;
  input(tree).props.ref.current = { focus() { focused++; doc.activeElement = this; }, style: {} };
  flushEffects();
  win.dispatchEvent(keyEvent('k', { metaKey: true, isComposing: true }));
  t.mock.timers.tick(1);
  assert.notEqual(doc.activeElement, box);
  for (const key of [keyEvent('k', { metaKey: true }), keyEvent('/')]) {
    doc.activeElement = null;
    win.dispatchEvent(key);
    t.mock.timers.tick(1);
    assert.equal(doc.activeElement, box);
    assert.equal(key.defaultPrevented, true);
  }
  const active = () => {
    const tree = render();
    const combo = search(tree);
    assert.equal(combo.props['aria-controls'], findAll(tree, n => n.props.role === 'listbox')[0].props.id);
    const highlighted = findAll(tree, n => n.props['data-kbd-active'] === 'true');
    assert.equal(highlighted.length, 1);
    const option = findAll(highlighted[0], n => n.props.role === 'option')[0];
    assert.equal(option.props.id, combo.props['aria-activedescendant']);
    return option;
  };
  const press = (key, patch, expected = true) => {
    const e = keyEvent(key, patch);
    search(render()).props.onKeyDown(e);
    assert.equal(e.defaultPrevented, expected);
  };
  assert.match(textOf(active()), /needs input/);
  for (const patch of [{ isComposing: true }, { nativeEvent: { isComposing: true } }, { keyCode: 229 }]) {
    for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape']) press(key, patch, false);
  }
  assert.equal(focused, 0);
  press('ArrowUp');
  assert.match(textOf(active()), /failed/);
  let scrolled;
  active().props.ref.current = { scrollIntoView: opts => { scrolled = opts; } };
  flushEffects();
  assert.deepEqual(scrolled, { block: 'nearest' });
  press('ArrowDown');
  assert.match(textOf(active()), /needs input/);
  press('ArrowDown');
  assert.match(textOf(active()), /done/);
  const filter = async value => {
    search(render()).props.onChange({ target: { value } });
    render();
    flushEffects();
    t.mock.timers.tick(181);
    await Promise.resolve();
    render();
    flushEffects();
  };
  await filter('none');
  assert.equal(search(render()).props['aria-activedescendant'], undefined);
  press('Enter', {}, false);
  await filter('match');
  assert.match(textOf(active()), /failed/);
  press('Enter');
  assert.equal(active().props['aria-selected'], true);
  assert.equal(focused, 1);
  box.focus();
  press('Escape');
  assert.equal(search(render()).props.value, '');
  assert.equal(doc.activeElement, box);
  press('Escape');
  assert.equal(focused, 2);
  assert.notEqual(doc.activeElement, box);
});

test('#17 narrow drawer closes on selection or empty Escape and ignores composing Escape', t => {
  const win = new EventTarget();
  replace(t, 'document', new EventTarget());
  replace(t, 'window', win);
  replace(t, 'innerWidth', 600);
  replace(t, 'requestAnimationFrame', fn => fn());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { render, flushEffects } = setup(t, [row('a'), row('b')]);
  let focused = 0;
  input(render()).props.ref.current = { focus: () => focused++, style: {} };
  flushEffects();
  for (const key of ['Enter', 'Escape']) {
    assert.equal(search(render()), undefined);
    win.dispatchEvent(keyEvent('/'));
    const combo = search(render());
    flushEffects();
    document.dispatchEvent(keyEvent('Escape', { keyCode: 229 }));
    assert.ok(search(render()));
    combo.props.onKeyDown(keyEvent(key));
    assert.equal(search(render()), undefined);
    flushEffects();
  }
  assert.equal(focused, 2);
});

test('#12 Native uses viewport resize without an observer and removes the fallback when docked', t => {
  replace(t, 'document', new EventTarget());
  replace(t, 'ResizeObserver', undefined);
  replace(t, 'innerWidth', 1200);
  let resize;
  replace(t, 'addEventListener', (name, fn) => { if (name === 'resize') resize = fn; });
  replace(t, 'removeEventListener', (name, fn) => { if (name === 'resize' && fn === resize) resize = null; });
  const { render, flushEffects } = setup(t, [row('wt', 'completed', {
    worktreePath: '/project-wt', worktreeStatus: 'active'
  })]);
  const tree = render();
  flushEffects();
  findByTestId(tree, 'agysub-ws-worktree-btn').props.onClick();
  assert.equal(input(render()), undefined);
  replace(t, 'innerWidth', 1280);
  resize();
  assert.equal(render().props['data-wide-diff'], 'true');
  render({ mode: 'docked' });
  flushEffects();
  assert.equal(resize, null);
});

test('#13 leaf clock is cleared on unmount and does not tick the workspace', t => {
  let dispose, ticks = 0;
  const R = {
    useState: () => [0, () => ticks++],
    useEffect: fn => { dispose = fn(); }
  };
  t.mock.timers.enable({ apis: ['setInterval'] });
  const Badge = createLiveIdleBadge({ UI: { R }, store: {} });
  assert.equal(Badge({ session: row('a', 'running') }), null);
  t.mock.timers.tick(14_999);
  assert.equal(ticks, 0);
  t.mock.timers.tick(1);
  assert.equal(ticks, 1);
  dispose();
  t.mock.timers.tick(30_000);
  assert.equal(ticks, 1);
});

test('#13 prefilled dialog preserves worktree isolation, original backend and the configured permission ceiling', async t => {
  const { render, store, drafts, calls, R, expand } = setup(t, [
    row('wt', 'failed', { backend: 'claude', worktreePath: '/isolated', worktreeStatus: 'active' })
  ]);
  store.state.details.get('wt').runs[0].errorCode = 'permission-denied';
  store.state.modelCatalog = { claude: [{ id: 'test-model', efforts: ['high'] }] };
  await button(render(), '提权并重开').props.onClick();
  const Dialog = createNewRunDialog({ React: R });
  const form = () => expand(R.createElement(Dialog, { store, draft: drafts[0] }), 'dialog');
  const field = name => findAll(form(), n => n.props.name === name)[0].props;
  assert.equal(field('backend').value, 'claude');
  assert.equal(field('permission').value, 'workspace-exec');
  assert.equal(field('effort').value, 'high');
  assert.equal(field('cwd').value, '/project');
  assert.equal(field('worktree').checked, true);
  assert.equal(field('prompt').value, '原任务');
  store.state.settings.global.permissionCeiling = 'read-only';
  store.state.settings.platforms.claude.enabled = false;
  assert.equal(field('permission').value, 'read-only');
  assert.equal(field('backend').value, 'claude');
  assert.deepEqual(calls, []);
});

test('首轮发送前失败可编辑后直接重发，跨对话默认唤醒且尊重铃铛', async t => {
  for (const muted of [false, true]) {
    const session = row('first', 'failed', { turnCount: 1, hostKind: 'antigravity', memoryIsolated: true });
    const { render, store, drafts } = setup(t, [session], { web: true, currentConversationId: () => 'other' });
    Object.assign(store.state.details.get('first').runs[0], { turn: 1, errorCode: 'start-failed' });
    store.state.runEvents.set(session.latestRunId, [
      { type: 'delivery_warning', payload: { code: 'failure-evidence', sent: 'not-sent' } }
    ]);
    const calls = [];
    store.request = async (method, params) => {
      calls.push([method, params]);
      return { runId: 'next', sessionId: 'new' };
    };
    store.refreshSessions = async () => {};
    let tree = render();
    assert.match(button(tree, '编辑后重试').props.title, /保持原对话归属/);
    assert.match(input(tree).props.placeholder, /不附带摘要/);
    assert.equal(button(tree, '查看摘要'), undefined);
    const bell = findAll(tree, n => n.props['aria-label'] === '完成后唤醒主对话：已开启')[0];
    assert.ok(bell);
    if (muted) bell.props.onClick();
    await button(render(), '改配置重开').props.onClick();
    assert.equal(drafts[0].notifyOnComplete, !muted);
    await button(render(), '编辑后重试').props.onClick();
    input(render()).props.onChange({ target: { value: 'edited' } });
    findByTestId(render(), 'agysub-composer-send').props.onClick();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.map(([method]) => method), ['runs.start']);
    const params = calls[0][1];
    assert.equal(params.prompt, 'edited');
    assert.equal(params.sourceIntent, 'inherit');
    assert.equal(params.retryOfSessionId, 'first');
    assert.equal(params.conversationId, 'c');
    assert.equal(params.notifyOnComplete, !muted);
    assert.equal(params.isolateMemory, true);
    assert.equal(params.handoffSourceRunId, undefined);
  }
});
