import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, createMiniReact, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets, contextColor, isWaitingApproval } from '../src/ui/native/shared.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { describeLiveStatus, useUsageSummary } from '../src/ui/native/components/workspace-stream.mjs';
import { resizeDraft } from '../src/ui/native/components/workspace-helpers.mjs';
import {
  createBlockerQuestionCard, clearBlockerDrafts, resetBlockerDrafts
} from '../src/ui/native/components/blocker-question-card.mjs';
import {
  formatQuotaHealthPills, normalizeQuotaWindowLabel, needsIntervention, quotaWindows
} from '../src/ui/shared/attention-inbox.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';
import { SETTINGS_STYLES } from '../src/ui/native/settings-styles.mjs';

const byClass = (tree, cls) => findAll(tree, n => n.props.className?.split(' ').includes(cls))[0];
const change = (node, value) => node.props.onChange({ target: { value, checked: value } });
const blocker = {
  questionId: 'same',
  questions: [
    { id: 'one', question: '范围？', options: [{ id: 'a', label: '项目' }], allowCustom: false },
    { id: 'many', question: '平台？', multiSelect: true, options: [{ id: 'b', label: '网页' }, { id: 'c', label: '桌面' }] }
  ]
};

function workspace(t, status = 'completed', mode = 'fullscreen') {
  const { R, expand, flushEffects } = createMiniReact();
  // Flush layout callbacks after attaching refs, without starting polling or network effects.
  const layout = R.useEffect;
  R.useLayoutEffect = layout;
  const cleanups = new Set();
  const unmount = () => {
    for (const cleanup of cleanups) cleanup();
    cleanups.clear();
  };
  t.after(unmount);
  R.useEffect = mode === 'docked' ? (fn, deps) => layout(() => {
    const cleanup = fn();
    if (typeof cleanup !== 'function') return;
    cleanups.add(cleanup);
    return () => { cleanups.delete(cleanup); cleanup(); };
  }, deps) : () => {};
  const UI = { ...createUiKit({ React: R }), Popover: props => R.createElement('popover', props) };
  const store = createRpcStore();
  t.after(() => store.dispose());
  store.state.status = { backendHealth: {}, supportedMethods: ['sessions.handoffSummary'] };
  store.markSessionViewed = () => {};
  store.loadSessionDetail = async id => store.state.details.get(id);
  store.loadRunEvents = async () => [];
  store.state.sessions = ['alpha', 'beta'].map(id => ({
    sessionId: id, title: id, backend: 'codex', status, latestRunId: id + '-run', conversationId: 'c'
  }));
  for (const session of store.state.sessions) {
    const run = { runId: session.latestRunId, status };
    store.state.details.set(session.sessionId, { session, runs: [run] });
    store.state.runEvents.set(run.runId, [{ type: 'blocker_question', payload: blocker }]);
  }
  const { SubagentWorkspaceView } = createWorkspaceView({
    UI, store, Widgets: createSharedWidgets(UI), adapter: { currentConversationId: () => 'c' }
  });
  const render = (visible = true) => expand(R.createElement(SubagentWorkspaceView, {
    initialSessionId: 'alpha', conversationId: 'c', visible, mode
  }));
  const select = id => findAll(render(), n => n.props.role === 'option' && textOf(n).includes(id))[0].props.onClick();
  const telemetry = contextWindow => {
    store.state.sessions[0].contextWindow = contextWindow;
    const pop = findAll(render(), n => n.type === 'popover' && n.props.ariaLabel === '上下文窗口')[0];
    return { body: pop.props.content, button: pop.props.trigger };
  };
  return { render, select, telemetry, flushEffects, unmount };
}

test('B1 physical fill and ring use a separate warning scale, with a quiet count and accessible trigger', t => {
  const { telemetry, render } = workspace(t);
  const cw = { usedTokens: 180000, maxTokens: 400000, compactWindow: 200000 };
  const { body, button } = telemetry({ ...cw, compactCount: 3 });
  const wrap = byClass(body, 'asub-tel-bar-wrap');
  const [bar, tick] = wrap.children;
  assert.equal(bar.props.className, 'asub-tel-bar');
  assert.deepEqual(bar.children[0].props.style, { width: '45%', background: contextColor(90) });
  assert.equal(tick.props.className, 'asub-tel-bar-tick');
  assert.equal(tick.props.style.left, '50%');
  assert.equal(tick.props['aria-hidden'], 'true');
  assert.equal(tick.props['data-reached'], 'true');
  assert.equal(button.children[0].props.pct, 45);
  assert.equal(button.children[0].props.color, contextColor(90));
  assert.equal(textOf(button), '45%');
  const banner = () => findByTestId(render(), 'agysub-ctx-handoff-banner');
  assert.equal(banner(), null);
  telemetry({ ...cw, compactWindow: null });
  assert.equal(banner(), null);
  telemetry({ ...cw, compactWindow: null, usedTokens: 340000 });
  assert.equal(banner(), null);
  for (const disabled of [{ compactEnabled: false }, { compactSource: 'disabled' }]) {
    telemetry({ ...cw, ...disabled, usedTokens: 319999 });
    assert.equal(banner(), null);
    telemetry({ ...cw, ...disabled, usedTokens: 320000 });
    assert.match(textOf(banner()), /自动整理已关闭，上下文已达 80%，建议带摘要开新会话/);
  }
  assert.match(textOf(body), /自动整理触发线200K自动整理次数已整理 3 次窗口来源未上报/);
  for (const attr of ['title', 'aria-label']) assert.match(button.props[attr], /45%.*约 200K 时自动整理 · 已整理 3 次$/);
  for (const compactCount of [0, undefined]) {
    const next = telemetry({ ...cw, compactCount });
    assert.doesNotMatch(textOf(next.body) + next.button.props.title + next.button.props['aria-label'], /已整理|上下文整理/);
    assert.equal(next.button.children.length, button.children.length);
  }
  assert.match(NATIVE_STYLES, /\.asub-tel-bar-tick\{[^}]*box-shadow:0 0 0 1px var\(--card\)/);
});

test('B1 inclusive tick edges, early warning, disabled, fallback and clamping', t => {
  const { telemetry } = workspace(t);
  for (const compactWindow of [0, 3, 4, 96, 97, 100, 110]) {
    const { body } = telemetry({ usedTokens: 1, maxTokens: 100, compactWindow });
    const tick = byClass(body, 'asub-tel-bar-tick');
    assert.equal(Boolean(tick), [4, 96].includes(compactWindow));
    assert.equal(tick?.props['data-reached'], undefined);
  }
  const disabled = telemetry({ usedTokens: 45, maxTokens: 100, compactWindow: 50, compactSource: 'disabled' });
  assert.match(textOf(disabled.body), /自动整理触发线已关闭/);
  assert.doesNotMatch(textOf(disabled.body).replace('自动整理触发线已关闭', '') + disabled.button.props.title, /自动整理/);
  assert.doesNotMatch(textOf(disabled.body), /触发线.*50|接近自动整理线/);
  assert.equal(disabled.button.children[0].props.color, contextColor(45));
  assert.ok(!byClass(disabled.body, 'asub-tel-bar-tick'));
  const fallback = telemetry({ usedTokens: 40, maxTokens: 0, compactWindow: 50 });
  assert.equal(textOf(fallback.button), '80%');
  assert.ok(!byClass(fallback.body, 'asub-tel-bar-tick'));
  const summary = contextTokens => useUsageSummary({ useMemo: fn => fn() }, {
    runs: [], liveUsage: { contextTokens, contextWindow: 100, compactWindow: 50 }
  });
  assert.equal(summary(0).cwPct, 0);
  assert.equal(summary(150).cwPct, 100);
});

test('B1 compacting stays visible over a running trace and stale approval text', () => {
  const session = { backend: 'codex', status: 'running', latestStatusPhase: 'compacting', latestStatusLine: '等待审批' };
  const trace = { itemId: 'tool', type: 'tool_call', status: 'running', payload: { name: 'fs_list' } };
  const usage = { contextTokens: 125 };
  const events = [trace, { itemId: 'status_line', payload: { phase: 'compacting', text: 'compact_boundary' } },
    { itemId: 'usage_summary', payload: usage }];
  const run = { runId: 'run', status: 'running', backend: 'codex' };
  assert.equal(describeLiveStatus(run, [trace]).showLiveBanner, false);
  // A finished step above must not hide that Gemini is still at work.
  const quiet = describeLiveStatus({ isRunning: true, latestRun: { ...run, backend: 'gemini-desktop' }, session: { backend: 'gemini-desktop', status: 'running' },
    latestEvents: [trace], currentEvents: [{ itemId: 'status_line', payload: { phase: 'running', text: 'Gemini 仍在运行 · 2 分钟前：已读完三个文件' } }] });
  assert.deepEqual([quiet.showLiveBanner, quiet.liveTone, quiet.liveStatusLine], [true, undefined, 'Gemini 仍在运行 · 2 分钟前：已读完三个文件']);
  for (const result of [describeLiveStatus(run, events), describeLiveStatus({
    isRunning: true, latestRun: run, session, latestEvents: events, currentEvents: [events[2]]
  })]) {
    assert.equal(result.showLiveBanner, true);
    assert.equal(result.liveTone, undefined);
    assert.equal(result.liveStatusLine, '正在整理上下文…');
    assert.equal(result.isWaitingApprovalLive, false);
    assert.equal(result.liveUsage, usage);
  }
  assert.equal(isWaitingApproval(session), false);
  assert.equal(needsIntervention(session), false);
  const { StatusIcon } = createSharedWidgets({ h: createMiniReact().R.createElement });
  assert.deepEqual(StatusIcon({ phase: 'compacting' }), StatusIcon({ status: 'running' }));
});

test('B3.1 layout restores multiline height on switch, reveal, fill and clear without changing selection', t => {
  resetBlockerDrafts();
  t.after(resetBlockerDrafts);
  const { render, select, flushEffects } = workspace(t, 'input_required');
  let height = 104;
  const el = {
    style: {}, selectionStart: 3, selectionEnd: 7, focus() {},
    get scrollHeight() { assert.equal(this.style.height, 'auto'); return height; }
  };
  const input = visible => {
    const node = byClass(render(visible), 'asub-input');
    node.props.ref.current = el;
    flushEffects();
    return node;
  };
  findByTestId(render(), 'agysub-blocker-fill').props.onClick();
  change(input(), 'line one\nline two');
  input();
  assert.equal(el.style.height, '104px');
  select('beta');
  assert.equal(byClass(render(), 'asub-input'), undefined, 'the question of beta has the only field');
  findByTestId(render(), 'agysub-blocker-fill').props.onClick();
  assert.equal(input().props.value, '');
  assert.equal(el.style.height, '');
  height = 220;
  select('alpha');
  assert.equal(input().props.value, 'line one\nline two');
  assert.equal(el.style.height, '160px');
  input(false);
  height = 80;
  input(true);
  assert.equal(el.style.height, '80px');
  assert.deepEqual([el.selectionStart, el.selectionEnd], [3, 7]);
  change(input(), '');
  input();
  assert.equal(el.style.height, '');
  const card = () => findByTestId(render(), 'agysub-blocker-card');
  change(findAll(card(), n => n.props.type === 'text')[0], '请继续');
  select('beta');
  assert.equal(findAll(card(), n => n.props.type === 'text')[0].props.value, '');
  select('alpha');
  findByTestId(card(), 'agysub-blocker-fill').props.onClick();
  assert.match(input().props.value, /请继续/);
  assert.equal(el.style.height, '80px');
  for (const target of [null, {}, { style: {} }, { style: {}, isConnected: false, scrollHeight: 80 }]) {
    resizeDraft(target, 'text');
    assert.equal(target?.style?.height, undefined);
  }
});

function mount(sessionId, { runId = 'r', question = blocker, openComposer, sendPrompt = async () => true } = {}) {
  const { R, expand, flushEffects } = createMiniReact();
  const Card = createBlockerQuestionCard({ R, h: R.createElement });
  const render = () => {
    const tree = expand(R.createElement(Card, { sessionId, runId, blocker: question, openComposer, sendPrompt }));
    flushEffects();
    return tree;
  };
  const inputs = () => findAll(render(), n => n.type === 'input');
  const custom = () => inputs().at(-1);
  return {
    render,
    select: i => change(inputs()[i], true),
    checked: () => inputs().slice(0, 3).map(n => n.props.checked),
    write: text => change(custom(), text),
    read: () => custom().props.value,
    submit: () => render().props.onSubmit({ preventDefault() {} })
  };
}

test('B3.2 remount restores all answers by session and invalidates changed options and runs, entirely in memory', t => {
  resetBlockerDrafts();
  t.after(resetBlockerDrafts);
  for (const name of ['localStorage', 'sessionStorage']) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, get() { assert.fail(name); } });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
  }
  const a = mount('a');
  for (const i of [0, 1, 2]) a.select(i);
  a.write('补充');
  assert.deepEqual(mount('b').checked(), [false, false, false]);
  assert.equal(mount('b').read(), '');
  mount('b').write('独立');
  assert.deepEqual(mount('a').checked(), [true, true, true]);
  assert.equal(mount('a').read(), '补充');
  const question = structuredClone(blocker);
  question.questions[0].options[0].label = '新选项';
  assert.equal(mount('a', { question }).read(), '');
  assert.equal(mount('a').read(), '');
  assert.equal(mount('b', { runId: 'next' }).read(), '');
  assert.equal(mount('b').read(), '');
  mount('a').write('a');
  mount('b').write('b');
  clearBlockerDrafts('a');
  assert.equal(mount('a').read(), '');
  assert.equal(mount('b').read(), 'b');
});

test('B3.2 only a matching positive receipt clears the submitted version', async t => {
  resetBlockerDrafts();
  t.after(resetBlockerDrafts);
  mount('a').write('旧');
  for (const reply of [false, undefined, { status: 'unknown' }]) {
    await mount('a', { sendPrompt: async () => reply }).submit();
    assert.equal(mount('a').read(), '旧');
  }
  await assert.rejects(mount('a', { sendPrompt: async () => { throw Error('offline'); } }).submit(), /offline/);
  assert.equal(mount('a').read(), '旧');
  const pending = Promise.withResolvers();
  const submitted = mount('a', { sendPrompt: () => pending.promise }).submit();
  mount('a').write('新');
  pending.resolve(true);
  await submitted;
  assert.equal(mount('a').read(), '新');
  await mount('a').submit();
  assert.equal(mount('a').read(), '');
});

test('B3.2 LRU keeps 32 recently accessed drafts and expires 30 minutes after editing', t => {
  resetBlockerDrafts();
  t.after(resetBlockerDrafts);
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  for (let i = 0; i < 32; ++i) mount('s' + i).write('text');
  assert.equal(mount('s0').read(), 'text');
  mount('extra').write('extra');
  assert.equal(mount('s1').read(), '');
  now += 30 * 60000 - 1;
  assert.equal(mount('s0').read(), 'text');
  now++;
  assert.equal(mount('s0').read(), '');
});

test('B3.3 quota labels use exact minutes or meaningful labels and never guess from slot IDs', () => {
  for (const [windowMinutes, label] of [[300, '5h'], [10080, '7d'], [60, '1h'], [1440, '1d'], [43200, '30d'], [90, '90m']]) {
    assert.equal(normalizeQuotaWindowLabel({ windowMinutes }), label);
  }
  for (const windowMinutes of [0, null, -5, '90m', 'unknown', NaN]) {
    assert.equal(normalizeQuotaWindowLabel({ id: 'primary', windowMinutes }), '');
  }
  for (const label of ['30m', '24h', '7d', '1w', '月度']) assert.equal(normalizeQuotaWindowLabel({ label }), label);
  assert.equal(normalizeQuotaWindowLabel({ label: '5H' }), '5h');
  for (const id of ['primary', 'secondary']) {
    assert.equal(normalizeQuotaWindowLabel({ id }), '');
    assert.equal(normalizeQuotaWindowLabel({ label: id }), '');
    const health = { codex: { quota: { windows: [{ id, usedPercent: 46 }] } } };
    assert.equal(formatQuotaHealthPills(health)[0].label, 'Codex 剩 54%');
    assert.equal(formatQuotaHealthPills(health, 0, { displayMode: 'used' })[0].label, 'Codex 已用 46%');
  }
  const quota = { windows: [{ id: 'primary', windowMinutes: 300, usedPercent: 46 }, { windowMinutes: 10080, usedPercent: 42 }] };
  assert.deepEqual(quotaWindows(quota, 0).windows.map(w => w.label), ['5h', '7d']);
  assert.equal(formatQuotaHealthPills({ codex: { quota } })[0].detail, '5h 剩余 54% · 7d 剩余 58%');
  assert.match(SETTINGS_STYLES, /\.asub-health-quotas\{display:grid;grid-template-columns:auto minmax\(56px, 1fr\) auto auto;/);
});

test('B1 session counts and active turn merge once, and the newest context snapshot replaces old limits', () => {
  const list = { usedTokens: 180000, maxTokens: 400000, usedPercent: 45, compactWindow: 200000 };
  const detail = { ...list, compactSource: 'configured', compactEnabled: true, compactCount: 3 };
  const usage = { contextTokens: 180000, contextWindow: 400000, compactWindow: 200000, compactSource: 'configured' };
  const runs = [1, 2, 3].map(turn => ({ turn, status: 'completed', compactCount: 1, usage }));
  const summary = (liveUsage, contextWindow = list) => useUsageSummary({ useMemo: fn => fn() }, {
    runs, liveUsage, session: { contextWindow: detail }, summaryRow: { contextWindow }
  });
  const initial = summary();
  assert.equal(initial.compactCount, 3);
  assert.equal(initial.compactEnabled, true);
  assert.equal(initial.compactSource, 'configured');
  assert.equal(initial.cwPct, 45);
  assert.equal(initial.warningPct, 90);
  runs.push({ turn: 4, status: 'running', compactCount: 1, usage: null });
  assert.equal(summary().compactCount, 3);
  assert.equal(summary({ compactCount: 4 }).compactCount, 4);
  const fallback = compactCount => useUsageSummary({ useMemo: fn => fn() }, {
    runs, liveUsage: { compactCount }, session: { contextWindow: { compactCount: null } }
  }).compactCount;
  assert.equal(fallback('9'), 4);
  assert.equal(fallback(0), 0);
  assert.equal(summary({ compactSource: 'none', compactWindow: 150000 }).cwCompact, 150000);
  const empty = { contextTokens: null, contextWindow: null, compactWindow: null, compactSource: 'none' };
  assert.equal(summary({ speedTps: 8 }).cwCompact, 200000);
  assert.equal(summary(empty).cwCompact, 0);
  assert.equal(summary(empty).cwPct, null);
  assert.equal(summary().cwPct, 45);
  assert.equal(summary({ compactCount: 2 }).compactCount, 3);
  assert.equal(summary({ compactCount: 2 }, { ...list, compactCount: 5 }).compactCount, 5);
  for (const reset of [{ compactSource: 'none' }, { compactSource: 'disabled' }, { compactWindow: null }, { compactEnabled: false }]) {
    runs.at(-1).usage = { contextTokens: 0, contextWindow: 400000, ...reset };
    const next = summary();
    assert.equal(next.cwPct, 0);
    assert.equal(next.tickPct, null);
    assert.equal(next.cwCompact, 0);
    runs.at(-1).usage = usage;
    assert.equal(summary({ usedTokens: 0, ...reset }).cwPct, 0);
    assert.equal(summary({ ...reset }).warningPct, 45);
  }
  runs.at(-1).runId = 'previous';
  const ahead = useUsageSummary({ useMemo: fn => fn() }, {
    runs, liveUsage: { compactCount: 1 }, session: { contextWindow: detail },
    summaryRow: { latestRunId: 'next', contextWindow: { ...list, usedTokens: 0, compactWindow: null } }
  });
  assert.equal(ahead.compactCount, 3);
  assert.equal(ahead.cwPct, 0);
  assert.equal(ahead.tickPct, null);
  runs.length = 0;
  assert.equal(summary().compactCount, 3);
  assert.equal(summary(undefined, { ...list, compactEnabled: false }).tickPct, null);
});

test('B1 final states override a stale progress phase and status line', () => {
  const { StatusIcon } = createSharedWidgets({ h: createMiniReact().R.createElement });
  for (const status of ['completed', 'failed', 'interrupted', 'auth_required', 'paused_quota', 'cancelled', 'input_required']) {
    const phase = 'compacting';
    assert.deepEqual(StatusIcon({ status, phase }), StatusIcon({ status }));
    const result = describeLiveStatus({ status }, [{ itemId: 'status_line', payload: { phase, text: '正在整理上下文…' } }]);
    assert.equal(result.showLiveBanner, false);
    assert.doesNotMatch(result.liveStatusLine, /正在整理/);
    const race = describeLiveStatus({
      isRunning: true, summaryRow: { latestRunId: 'r', status: 'running', latestStatusPhase: phase },
      latestRun: { runId: 'r', status }
    });
    assert.equal(race.showLiveBanner, false);
    assert.equal(race.liveStatusLine, result.liveStatusLine);
  }
});

test('B3.1 docked width, hidden recovery and visibility resize synchronously and clean up', t => {
  const doc = new EventTarget();
  const observers = new Map();
  class Observer {
    constructor(callback) { this.callback = callback; }
    observe(root) { observers.set(root, this.callback); }
    disconnect() { for (const [root, cb] of observers) if (cb === this.callback) observers.delete(root); }
  }
  for (const [key, value] of [['document', doc], ['ResizeObserver', Observer]]) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => prev ? Object.defineProperty(globalThis, key, prev) : delete globalThis[key]);
  }
  const { render, flushEffects, unmount } = workspace(t, 'completed', 'docked');
  const tree = render();
  const root = tree.props.ref.current = { clientWidth: 400 };
  const input = byClass(tree, 'asub-input');
  const el = input.props.ref.current = { value: 'draft', style: {}, scrollHeight: 108 };
  flushEffects();
  input.props.onChange({ target: el });
  assert.equal(el.style.height, '108px');
  el.scrollHeight = 0;
  resizeDraft(el, el.value);
  assert.equal(el.style.height, '108px');
  const resize = width => observers.get(root)([{ contentRect: { width } }]);
  el.scrollHeight = 120;
  resize(320);
  assert.equal(el.style.height, '120px');
  el.scrollHeight = 90;
  resize(320);
  assert.equal(el.style.height, '120px');
  resize(0);
  resize(320);
  assert.equal(el.style.height, '90px');
  assert.equal(render().props['data-narrow'], undefined);
  el.scrollHeight = 75;
  const visibility = hidden => { doc.hidden = hidden; doc.dispatchEvent(new Event('visibilitychange')); };
  visibility(true);
  assert.equal(el.style.height, '90px');
  visibility(false);
  assert.equal(el.style.height, '75px');
  unmount();
  assert.equal(observers.size, 0);
  el.scrollHeight = 140;
  visibility(false);
  assert.equal(el.style.height, '75px');
});

test('B3.2 mounted submit, fill and edit revalidate expiry and reject superseded callbacks', async t => {
  resetBlockerDrafts();
  t.after(resetBlockerDrafts);
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const card = mount('ttl', { sendPrompt: assert.fail, openComposer: assert.fail });
  const actions = [
    tree => tree.props.onSubmit({ preventDefault() {} }),
    tree => findByTestId(tree, 'agysub-blocker-fill').props.onClick(),
    tree => change(findAll(tree, n => n.props.type === 'text')[0], '过期编辑')
  ];
  for (const act of actions) {
    card.write('之前的答案');
    const tree = card.render();
    now += 30 * 60000;
    await act(tree);
    assert.equal(card.read(), '');
    card.write('旧版本');
    const old = card.render();
    card.write('新版本');
    await act(old);
    assert.equal(card.read(), '新版本');
  }
});

test('B3.3 health rows leave the label empty for unknown periods and bound long labels', () => {
  const { R, expand } = createMiniReact();
  const { store } = createStore();
  const UI = createUiKit({ React: R });
  const { SettingsView } = createSettingsView({ UI, store, Widgets: createSharedWidgets(UI), adapter: {} });
  const windows = [{ id: 'primary', usedPercent: 46, windowMinutes: null }, { id: 'secondary', usedPercent: 5 }];
  store.state.status = { backendHealth: { codex: { quota: { windows } } } };
  const bars = () => byClass(findByTestId(expand(R.createElement(SettingsView)), 'agysub-health-codex'), 'asub-health-bars');
  const plain = bars();
  assert.equal(plain.props['data-no-label'], 'true');
  for (const row of plain.children) {
    assert.deepEqual(row.children.map(n => n.type), ['span', 'i', 'span', 'small']);
    assert.equal(textOf(row.children[0]), '');
  }
  windows[0].windowMinutes = 90;
  assert.equal(bars().props['data-no-label'], undefined);
  assert.equal(textOf(bars().children[0].children[0]), '90m');
  assert.match(SETTINGS_STYLES, /asub-health-quota-row\{display:grid;grid-column:1 \/ -1;grid-template-columns:subgrid/);
  assert.match(SETTINGS_STYLES, /asub-health-bars span:first-child\{[^}]*overflow:hidden;text-overflow:ellipsis;max-width:72px/);
});
