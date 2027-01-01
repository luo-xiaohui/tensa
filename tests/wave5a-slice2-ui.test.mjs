import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { readdirSync, readFileSync, realpathSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { UiRpcRouter, SUPPORTED_UI_RPC_METHODS } from '../src/core/ui-router.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings, SettingsStore } from '../src/shared/profiles.mjs';
import { SETTINGS_STYLES } from '../src/ui/native/settings-styles.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createRpcStore, useStoreSlices } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets, statusTone } from '../src/ui/native/shared.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { turnRecoveryKind } from '../src/ui/native/components/workspace-turn.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { matchesHistoryFilters } from '../src/ui/native/history.mjs';
import { STATUS_META } from '../src/ui/shared/status-meta.mjs';
import { compareAttentionFirst, describeBackendTrafficLight, formatQuotaHealthPills,
  needsIntervention, summarizeInboxCounts } from '../src/ui/shared/attention-inbox.mjs';
import { createNewRunDialog } from '../src/ui/shared/new-run-dialog.mjs';
import { createMiniReact, findAll, findByTestId as byId, textOf } from './gemini-settings-harness.mjs';

const methods = ['backend.scheduleQuotaReminder', 'backend.cancelQuotaReminder', 'sessions.handoffSummary'];
const row = (sessionId, status = 'paused_quota', extra = {}) => ({
  sessionId, title: sessionId, status, latestRunId: 'run-' + sessionId, backend: 'codex',
  hostKind: 'antigravity', conversationId: 'c', backendSessionId: 'thread', cwd: '/project',
  role: 'review', model: 'test-model', effort: 'high', permission: 'read-only', ...extra
});
const cooling = () => ({ state: 'cooldown', resetAtMs: Date.now() + 60000, resetLabel: '16:30', hitAt: 123, lastRunId: 'run-a' });
const quota = (usedPercent, stale = false) => ({
  warning: usedPercent >= 85, stale, windows: [
    { label: '5h', usedPercent, resetLabel: '16:30' }, { label: '7d', usedPercent: 42 }
  ]
});
const buttons = tree => findAll(tree, n => n.type === 'button');
const button = (tree, label) => buttons(tree).find(n => textOf(n) === label);
const byClass = (tree, name) => findAll(tree, n => n.props.className?.split(' ').includes(name))[0];
const role = (tree, name) => findAll(tree, n => n.props.role === name);
function replace(t, key, value) {
  const old = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
}
function setup(t, sessions = [row('a')], overrides = {}) {
  const harness = createMiniReact();
  const { R, expand } = harness;
  const UI = createUiKit({ React: R });
  const store = createRpcStore();
  t.after(() => store.dispose());
  const calls = [], loaded = [], opened = [];
  const adapter = { currentConversationId: () => 'c', ...overrides };
  const deps = { UI, store, adapter, Widgets: createSharedWidgets(UI) };
  const { SubagentWorkspaceView } = createWorkspaceView(deps);
  const { OverviewSubagents, SidebarNavLink } = createHostSurfaces({ ...deps, actions: { openFullPage: p => opened.push(p) } });
  const { SettingsView } = createSettingsView(deps);
  Object.assign(store.state, {
    settings: createDefaultSettings(), sessions,
    status: { supportedMethods: [...methods, 'backend.clearCooldown'], backendHealth: { codex: cooling() } }
  });
  for (const session of sessions) {
    const run = { runId: session.latestRunId, status: session.latestRunStatus || session.status, promptSummary: '任务' };
    store.state.details.set(session.sessionId, { session, runs: [run] });
    store.state.runEvents.set(run.runId, []);
  }
  store.loadSessionDetail = async id => { loaded.push(id); return store.state.details.get(id); };
  store.loadRunEvents = async () => [];
  store.loadStatus = store.loadProbes = store.refreshSessions = async () => {};
  store.markSessionViewed = () => {};
  store.request = async (method, params) => {
    calls.push([method, params]);
    return method === 'runs.start' ? { sessionId: 'new', runId: 'next' } : { sessions: [] };
  };
  for (const scheduled of [true, false]) {
    const key = scheduled ? 'scheduleQuotaReminder' : 'cancelQuotaReminder';
    store[key] = async backend => {
      calls.push([key, backend]);
      store.state.status.backendHealth[backend].reminderScheduled = scheduled;
    };
  }
  store.loadHandoffSummary = async sessionId => {
    calls.push(['summary', sessionId]);
    return { sessionId, backend: 'codex', summaryPrompt: '待核对的原指令', warnings: ['含图片', '内容截断', '活跃 worktree'] };
  };
  const render = (component, props) => expand(R.createElement(component, props), component.name);
  return { ...harness, store, calls, opened, loaded, adapter, Widgets: deps.Widgets,
    workspace: () => render(SubagentWorkspaceView, { initialSessionId: sessions[0]?.sessionId }),
    settings: () => render(SettingsView), overview: () => render(OverviewSubagents), nav: () => render(SidebarNavLink, {}) };
}

test('Store gates all three RPCs, refreshes a paused terminal and handles inline and refresh-only health replies', async t => {
  const sent = [];
  let health = {}, refused = false;
  const store = createRpcStore({ transport(raw) {
    const { method, id, params } = JSON.parse(raw);
    sent.push([method, params]);
    const reply = {
      'status.get': { supportedMethods: methods, backendHealth: health },
      [methods[0]]: refused ? { ok: false, code: 'no-active-cooldown' } :
        { ok: true, backendHealth: { codex: { ...cooling(), reminderScheduled: true } } },
      [methods[1]]: { ok: true, cancelled: true },
      [methods[2]]: { sessionId: 'a', summaryPrompt: '草稿' }
    }[method];
    queueMicrotask(() => store.receive(id, reply));
  } });
  t.after(() => store.dispose());
  assert.ok(methods.every(m => !store.supportsMethod(m)));
  for (const fn of [store.scheduleQuotaReminder, store.cancelQuotaReminder, store.loadHandoffSummary]) {
    await assert.rejects(fn('codex'), /尚未确认/);
  }
  assert.deepEqual(sent, []);
  await store.loadStatus();
  assert.ok(methods.every(m => store.supportsMethod(m)));
  health = { codex: cooling() };
  store.handlePush({ kind: 'run_status', runId: 'run-a', sessionId: 'a', status: 'paused_quota' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.state.status.backendHealth.codex.state, 'cooldown');
  store.handlePush({ kind: 'snapshot', sessions: [row('a', 'running', { latestRunStatus: 'running' })] });
  assert.equal(store.state.sessions[0].latestRunStatus, 'paused_quota');
  const version = store.getSliceVersion(['status']);
  await store.scheduleQuotaReminder('codex');
  assert.notEqual(store.getSliceVersion(['status']), version);
  assert.equal(store.state.status.backendHealth.codex.reminderScheduled, true);
  await store.cancelQuotaReminder('codex');
  assert.equal((await store.loadHandoffSummary('a')).summaryPrompt, '草稿');
  assert.deepEqual(store.state.status.backendHealth, health);
  assert.deepEqual(sent, [['status.get', {}], ['status.get', {}], [methods[0], { backend: 'codex' }],
    [methods[1], { backend: 'codex' }], ['status.get', {}], [methods[2], { sessionId: 'a' }]]);
  refused = true;
  await assert.rejects(store.scheduleQuotaReminder('codex'), { code: 'no-active-cooldown' });
});

test('paused quota gets attention, amber state and no ordinary recovery button', t => {
  const paused = row('a');
  assert.deepEqual(STATUS_META.paused_quota, { label: '额度用完', cls: 'pill-warn' });
  assert.ok(needsIntervention(paused));
  assert.ok(compareAttentionFirst(paused, row('b', 'running', { updatedAt: Date.now() })) < 0);
  assert.equal(summarizeInboxCounts([paused], {}).attentionCount, 1);
  assert.equal(statusTone('paused_quota'), 'warn');
  assert.equal(statusTone('failed'), 'err');
  const { Widgets } = setup(t);
  assert.equal(Widgets.StatusIcon(paused).props.name, 'warning');
  assert.equal(turnRecoveryKind({ ...paused, errorMessage: 'permission' }, 'read-only', true), '');
});

test('traffic light ignores expired windows, warns at 85%, shows remaining or stale and permits manual dispatch', t => {
  const { R, expand, store } = setup(t);
  const health = { state: 'ok', quota: quota(85) };
  health.quota.windows.unshift({ label: 'expired', usedPercent: 99, resetAtMs: 1 });
  store.state.status.backendHealth.codex = health;
  const light = (mode) => describeBackendTrafficLight({ backend: 'codex', status: store.state.status,
    profile: { activeSlots: 1, maxConcurrent: 4 }, ...(mode ? { quotaDisplayMode: mode } : {}) });
  assert.deepEqual(light(), { tone: 'warn', label: '就绪 · 5h 剩 15% 1/4', detail: '预计 16:30 重置' });
  assert.deepEqual(light('used'), { tone: 'warn', label: '就绪 · 5h 已用 85% 1/4', detail: '预计 16:30 重置' });
  const Dialog = createNewRunDialog({ React: R });
  const dialog = expand(R.createElement(Dialog, { store, draft: { backend: 'codex', prompt: '任务' } }));
  assert.match(textOf(byClass(dialog, 'asub-traffic-light')), /剩 15%/);
  assert.equal(findAll(dialog, n => n.props.type === 'submit')[0].props.disabled, false);
  health.quota = quota(46);
  assert.equal(light().detail, '5h 剩余 54% · 7d 剩余 58%');
  assert.equal(light('used').detail, '5h 已用 46% · 7d 已用 42%');
  assert.equal(formatQuotaHealthPills({ codex: health })[0].label, 'Codex 5h 剩 54%');
  assert.equal(formatQuotaHealthPills({ codex: health })[0].detail, '5h 剩余 54% · 7d 剩余 58%');
  assert.equal(formatQuotaHealthPills({ codex: health }, Date.now(), { displayMode: 'used' })[0].label, 'Codex 5h 已用 46%');
  assert.equal(formatQuotaHealthPills({ codex: health }, Date.now(), { displayMode: 'used' })[0].detail, '5h 已用 46% · 7d 已用 42%');
  health.quota = quota(98, true);
  assert.equal(light().tone, 'ok');
  assert.match(light().detail, /较早/);
  health.state = 'cooldown';
  assert.equal(light().label, '冷却中');
});

test('Overview hides empty and collapsed quota, opens settings, keeps only run count on navigation', t => {
  replace(t, 'location', { pathname: '/console' });
  const { overview, nav, opened, store } = setup(t, []);
  assert.equal(overview(), null);
  store.state.sessions = [row('a'), row('b', 'failed', { updatedAt: Date.now() })];
  store.state.status.backendHealth.claude = { quota: quota(91) };
  store.state.status.backendHealth.agy = {
    quota: {
      warning: true, stale: true, windows: [
        { label: '5h', usedPercent: 92, resetAtMs: Date.now() - 1000, resetLabel: '16:30' }
      ]
    }
  };
  const tree = overview();
  const pills = byId(tree, 'agysub-overview-quota-pills');
  assert.match(textOf(tree), /额度用完/);
  assert.equal(textOf(pills), 'Claude9%16:30 重置5h 剩余 9% · 7d 剩余 58% · 16:30 重置Codex用完16:30 恢复额度用完，16:30 恢复');
  assert.equal(textOf(byClass(buttons(pills)[0], 'asub-hover-tip')), '5h 剩余 9% · 7d 剩余 58% · 16:30 重置');
  // Non-expired stale snapshot (e.g. >30m without running backend, window not yet reset) stays visible in Overview.
  store.state.status.backendHealth.claude = { quota: { ...quota(91, true), windows: [
    { label: '5h', usedPercent: 91, resetAtMs: Date.now() + 60_000, resetLabel: '16:30' },
    { label: '7d', usedPercent: 42, resetAtMs: Date.now() + 86_400_000 }
  ] } };
  const staleLivePills = byId(overview(), 'agysub-overview-quota-pills');
  assert.match(textOf(staleLivePills), /^Claude9%较早的数据5h /);
  assert.match(textOf(byClass(buttons(staleLivePills)[0], 'asub-hover-tip')), /5h 剩余 9% · 7d 剩余 58% · 较早的数据/);
  store.state.status.backendHealth.claude = { quota: quota(91) };
  store.state.settings = { global: { quotaDisplayMode: 'used' } };
  assert.match(textOf(byId(overview(), 'agysub-overview-quota-pills')), /^Claude91%16:30 重置5h 已用 91%/);
  store.state.settings = { global: { quotaDisplayMode: 'remaining' } };
  buttons(pills)[0].props.onClick();
  assert.deepEqual(opened, [{ tab: 'settings', settingsSection: 'health' }]);
  assert.equal(byClass(nav(), 'asub-nav-badge'), undefined);
  store.state.activeRuns = 3;
  assert.equal(textOf(byClass(nav(), 'asub-nav-badge')), '3');
  assert.doesNotMatch(textOf(tree) + textOf(nav()), /未读/);
  byClass(tree, 'asub-ov-toggle').props.onClick();
  assert.equal(byId(overview(), 'agysub-overview-quota-pills'), null);
});

test('both bundles stay free of raw HTML, confirmation APIs, native row badges and unread dots', () => {
  const root = new URL('../src/ui/', import.meta.url);
  for (const file of readdirSync(root, { recursive: true }).filter(f => /\.(mjs|css)$/.test(f))) {
    const source = readFileSync(new URL(file, root), 'utf8');
    assert.doesNotMatch(source, /innerHTML|dangerouslySetInnerHTML|(?:window|globalThis)\.confirm|backdrop-filter|['"]node:|asub-sb-conv-badge|syncConversationBadges|asub-unread-dot/, file);
  }
});

test('reminders toggle without dispatch; only other unarchived paused sessions on this backend count', async t => {
  const { store, workspace, calls, adapter } = setup(t, [
    row('a'), row('b'), row('c', 'idle', { latestRunStatus: 'paused_quota' }),
    row('d', 'archived', { latestRunStatus: 'paused_quota' }), row('e', 'paused_quota', { backend: 'claude' })
  ]);
  const remind = () => byId(workspace(), 'agysub-quota-remind');
  assert.match(byId(workspace(), 'agysub-quota-banner').children[0].props.title, /另有 2 个 Codex 会话/);
  assert.equal(textOf(remind()), '到点提醒我');
  await remind().props.onClick();
  assert.match(textOf(workspace()), /不会自动续跑/);
  assert.equal(textOf(remind()), '已设提醒 · 取消');
  await remind().props.onClick();
  assert.deepEqual(calls, [['scheduleQuotaReminder', 'codex'], ['cancelQuotaReminder', 'codex']]);
  store.state.status.backendHealth.codex.resetAtMs = 1;
  assert.equal(remind(), null);
  store.state.status.backendHealth.codex = cooling();
  for (const embedded of [true, false]) {
    adapter.embedded = embedded;
    store.hostScoped = embedded;
    if (!embedded) store.state.status.supportedMethods = [];
    assert.equal(Boolean(remind()), embedded);
    assert.equal(byId(workspace(), 'agysub-quota-handoff'), null);
  }
});

for (const web of [false, true]) {
  test('reviewed handoff stays on original backend, freezes cooldown and creates isolated session, web=' + web, async t => {
    const original = row('a', 'paused_quota', {
      worktreePath: '/old/worktree', worktreeStatus: 'active', effectiveCwd: '/old/worktree/subdir',
      startFingerprint: { allowWebSearch: true, worktreeBase: 'snapshot', worktreePath: '/old/worktree' }
    });
    const { workspace, store, calls, loaded } = setup(t, [original], { web });
    const control = suffix => byId(workspace(), 'agysub-quota-handoff' + suffix);
    const first = control('').props.onClick();
    store.state.status.backendHealth.codex.hitAt = 456;
    await first;
    const panel = control('-panel');
    assert.equal(panel.props.role, 'dialog');
    assert.equal(panel.props['aria-modal'], 'true');
    assert.equal(control('-input').props.rows, 8);
    assert.equal(textOf(control('-submit')), '开始新会话');
    const notes = findAll(panel, n => n.type === 'details')[0];
    assert.ok(!notes.props.open);
    assert.match(textOf(notes), /含图片.*内容截断.*独立工作区/);
    assert.equal(control('-input').props.value, '待核对的原指令');
    control('-input').props.onChange({ target: { value: '   ' } });
    assert.equal(control('-submit').props.disabled, true);
    await control('-submit').props.onClick();
    button(control('-panel'), '取消').props.onClick();
    assert.equal(control('-panel'), null);
    store.state.status.backendHealth.codex = cooling();
    const open = control('').props.onClick();
    store.state.status.backendHealth.codex = { ...cooling(), hitAt: 789, lastRunId: 'later' };
    await open;
    control('-input').props.onChange({ target: { value: '已审阅修改' } });
    assert.deepEqual(calls, [['summary', 'a'], ['summary', 'a']]);
    const submit = control('-submit').props.onClick;
    await Promise.all([submit(), submit()]);
    assert.equal(calls.length, 3);
    const [method, { idempotencyKey, ...params }] = calls.at(-1);
    assert.equal(method, 'runs.start');
    assert.ok(idempotencyKey);
    assert.deepEqual(params, {
      backend: 'codex', cwd: '/project', prompt: '已审阅修改', model: 'test-model', effort: 'high',
      permission: 'read-only', role: 'review', title: 'a', allowWebSearch: true, hostKind: 'antigravity',
      conversationId: 'c', worktree: true, worktreeBase: 'snapshot', retryMode: 'handoff',
      quotaOriginRunId: 'run-a', notifyOnComplete: true,
      retryOfRunId: 'run-a', retryOfSessionId: 'a', bypassCooldown: true,
      expectedCooldownHitAt: 123, expectedCooldownRunId: 'run-a'
    });
    assert.equal(loaded.at(-1), 'new');
    assert.equal(control('-panel'), null);
    assert.equal(byId(workspace(), 'agysub-quota-banner'), null);
  });
}

test('resume rejection offers manual handoff, lost reply retains draft and key, no implicit cooldown bypass', async t => {
  const { store, workspace } = setup(t);
  const sent = [];
  store.state.status.backendHealth.codex = { state: 'ok' };
  store.request = async (method, params) => {
    assert.equal(method, 'runs.start');
    sent.push(params);
    if (params.sessionId) throw Object.assign(Error('no conversation found'), { code: 'thread-not-found' });
    if (sent.length === 2) throw Error('网络中断');
    return { runId: 'r2', sessionId: 'new' };
  };
  await byId(workspace(), 'agysub-quota-resume').props.onClick();
  assert.match(textOf(role(workspace(), 'alert')), /请使用「带摘要另开」/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sessionId, 'a');
  await byId(workspace(), 'agysub-quota-handoff').props.onClick();
  store.state.status.backendHealth.codex = cooling();
  const submit = () => byId(workspace(), 'agysub-quota-handoff-submit').props.onClick();
  await submit();
  assert.equal(byId(workspace(), 'agysub-quota-handoff-input').props.value, '待核对的原指令');
  await submit();
  assert.equal(sent[1].bypassCooldown, undefined);
  assert.equal(sent[1].sessionId, undefined);
  assert.equal(sent[1].worktree, undefined);
  assert.equal(sent[1].idempotencyKey, sent[2].idempotencyKey);
});

test('late summary cannot open in a different session; quota holds local queued follow-ups', async t => {
  replace(t, 'document', new EventTarget());
  const { workspace, store, flushEffects, calls } = setup(t, [row('a'), row('b')]);
  store.state.queuedBySession.set('a', { text: '排队消息', sourceRunId: 'run-a' });
  store.state.status.backendHealth = {};
  const pending = Promise.withResolvers();
  store.loadHandoffSummary = () => pending.promise;
  const tree = workspace();
  flushEffects();
  assert.equal(store.state.queuedBySession.get('a').error.code, 'paused_quota');
  const load = byId(tree, 'agysub-quota-handoff').props.onClick();
  role(tree, 'option').find(n => textOf(n).startsWith('b')).props.onClick();
  pending.resolve({ sessionId: 'a', summaryPrompt: '旧草稿' });
  await load;
  assert.equal(byId(workspace(), 'agysub-quota-handoff-panel'), null);
  assert.deepEqual(calls, []);
});

test('diagnostics shows redacted maintenance, measured quota, non-bubbling reminder controls and warning reset', async t => {
  const { store, settings: view, calls } = setup(t);
  const settings = (page = 'health') => { settingsPage.open(page); return view(); };
  const status = store.state.status;
  assert.equal(byId(settings(), 'agysub-maintenance-alert'), null);
  status.backendHealth = { claude: { quota: quota(91) }, agy: { quota: quota(99, true) } };
  const at = Date.now();
  status.maintenance = { consecutiveFailures: 2, lastError: { step: 'dailyBackup', message: '写入失败 password=secret123', at } };
  const tree = settings();
  const strip = byId(tree, 'agysub-daemon-status-strip');
  assert.match(textOf(strip), /维护异常 2/);
  const alert = textOf(byId(strip, 'agysub-maintenance-alert'));
  assert.match(alert, /dailyBackup.*写入失败/);
  assert.doesNotMatch(alert, /secret123/);
  assert.ok(alert.includes(new Date(at).toLocaleString()));
  const measured = byClass(byId(tree, 'agysub-health-claude'), 'asub-health-bars');
  assert.equal(measured.props['aria-label'], '5 小时 剩余 9% · 7 天 剩余 58%');
  assert.equal(textOf(measured), '5 小时剩 9%16:30 重置7 天剩 58%');
  assert.deepEqual(measured.children.map(n => n.props['data-tone']), ['warn', undefined]);
  byId(settings('global'), 'agysub-select-quota-display-mode').props.onChange({ target: { value: 'used' } });
  assert.equal(textOf(byClass(byId(settings(), 'agysub-health-claude'), 'asub-health-bars')), '5 小时已用 91%16:30 重置7 天已用 42%');
  byId(settings('global'), 'agysub-select-quota-display-mode').props.onChange({ target: { value: 'remaining' } });
  const stale = byClass(byId(tree, 'agysub-health-agy'), 'asub-health-bars');
  assert.equal(textOf(stale), '较早的数据5 小时剩 1%16:30 重置7 天剩 58%');
  assert.equal(stale.props['data-stale'], true);
  assert.ok(stale.children.some(n => n.props['data-tone'] === 'warn'), 'a low figure stays marked, however old');
  assert.match(textOf(byClass(settings('global'), 'asub-diagnostics-hint')), /维护异常/);
  status.maintenance = { consecutiveFailures: 0, lastError: null };
  status.backendHealth.codex = cooling();
  assert.equal(byId(settings(), 'agysub-maintenance-alert'), null);
  let stopped = 0;
  for (const label of ['到点提醒我', '取消提醒']) {
    const card = byId(settings(), 'agysub-health-codex');
    assert.ok(button(card, '解除冷却'));
    await button(card, label).props.onClick({ stopPropagation() { stopped++; } });
  }
  assert.equal(stopped, 2);
  assert.deepEqual(calls, [['scheduleQuotaReminder', 'codex'], ['cancelQuotaReminder', 'codex']]);
  assert.match(textOf(settings()), /已取消提醒/);
});

test('local history predicates follow worker session status, phase, turn count and legacy quota hits', () => {
  const matches = (s, status) => matchesHistoryFilters(s, 'codex', status);
  for (const st of ['queued', 'starting', 'running', 'cancelling']) assert.ok(matches(row('a', st), 'active'));
  assert.equal(matches(row('a', 'cancel_unconfirmed'), 'active'), false);
  for (const st of ['failed', 'interrupted', 'input_required', 'auth_required', 'cancel_unconfirmed', 'paused_quota']) {
    assert.ok(matches(row('a', st), 'attention'));
  }
  for (const phase of ['waiting_approval', 'input_required', 'auth_required']) {
    assert.ok(matches(row('a', 'running', { latestStatusPhase: phase }), 'attention'));
  }
  assert.equal(matches(row('a', 'running', { latestStatusPhase: 'approval_required' }), 'attention'), false);
  assert.equal(matches(row('a', 'idle', { turnCount: 0 }), 'completed'), false);
  assert.equal(matches(row('a', 'completed'), 'completed'), false);
  assert.ok(matches(row('a', 'idle', { turnCount: 1 }), 'completed'));
  assert.equal(matches(row('b', 'running', { backend: 'agy' }), 'active'), false);
  for (const latestErrorCode of ['quota-exceeded', 'backend-quota-cooldown']) {
    assert.ok(matches(row('a', 'failed', { latestErrorCode }), 'paused_quota'));
  }
  assert.equal(matches(row('a', 'failed'), 'paused_quota'), false);
  assert.equal(matchesHistoryFilters(row('a', 'failed'), '', 'paused_quota', row('a', 'failed', { latestRunId: 'old' })), false);
});

test('filter toolbar uses a single tab stop with arrow wrap and Home/End, defers to native focusgroup', t => {
  const { workspace, adapter } = setup(t);
  const toolbar = () => byId(workspace(), 'agysub-hist-filters');
  const bar = toolbar();
  assert.equal(bar.props.role, 'toolbar');
  assert.equal(bar.props['aria-label'], '筛选会话');
  assert.equal(bar.props['aria-controls'], role(workspace(), 'listbox')[0].props.id);
  assert.equal(bar.props.focusgroup, undefined);
  assert.deepEqual(role(bar, 'group').map(n => n.props['aria-label']), ['后端筛选']);
  assert.deepEqual(buttons(bar).map(textOf), ['全部', 'Codex', 'Claude', 'Gemini', 'Antigravity']);
  assert.ok(buttons(bar).every(n => n.props.type === 'button'));
  assert.deepEqual(buttons(bar).filter(n => n.props['aria-pressed']).map(textOf), ['全部']);
  let focused = 0;
  const items = buttons(bar).map((_, i) => ({ focus() { focused = i; } }));
  for (const [key, index] of [['ArrowLeft', 4], ['ArrowRight', 0], ['End', 4], ['Home', 0], ['ArrowRight', 1]]) {
    let prevented;
    toolbar().props.onKeyDown({ key, currentTarget: { querySelectorAll: () => items }, target: items[focused],
      preventDefault() { prevented = true; } });
    assert.ok(prevented);
    assert.equal(focused, index);
    assert.deepEqual(buttons(toolbar()).flatMap((n, i) => n.props.tabIndex === 0 ? [i] : []), [index]);
  }
  adapter.embedded = true;
  assert.ok(toolbar(), 'backend filters are available inside the host');
});

test('filters reach all pages, isolate cache keys and prune mixed live rows, archive keeps backend', async t => {
  replace(t, 'document', new EventTarget());
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const a = row('waiting', 'running', { latestStatusPhase: 'waiting_approval' });
  const sessions = [row('paused'), a, row('ordinary', 'running'), row('other', 'running', { backend: 'agy' }),
    row('legacy', 'failed')];
  const { workspace, flushEffects, store, calls } = setup(t, sessions);
  const toolbar = () => byId(workspace(), 'agysub-hist-filters');
  const choose = text => button(toolbar(), text).props.onClick();
  const names = () => role(workspace(), 'option').map(n => n.props.id.split('-').at(-1)).sort();
  store.request = async (method, params) => {
    calls.push([method, params]);
    if (params.status === 'archived') return { sessions: [row('old', 'archived'), row('otherOld', 'archived', { backend: 'agy' })] };
    if (params.cursor) return { sessions: [row('page2', 'interrupted')] };
    return { sessions: [row('page1', 'failed')], nextCursor: 'cursor' };
  };
  const flush = async () => {
    workspace();
    flushEffects();
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
  };
  choose('Codex');
  assert.deepEqual(buttons(toolbar()).filter(n => n.props['aria-pressed']).map(textOf), ['Codex']);
  assert.deepEqual(names(), ['legacy', 'ordinary', 'paused', 'waiting']);
  await flush();
  assert.equal(calls[0][0], 'sessions.list');
  assert.deepEqual(names(), ['ordinary', 'page1', 'waiting']);
  assert.match(textOf(toolbar()), /已显示 3 个会话/);
  assert.equal(byId(workspace(), 'agysub-ws-clear'), null);
  button(workspace(), '加载更多会话').props.onClick();
  await flush();
  assert.deepEqual(names(), ['ordinary', 'page1', 'page2', 'waiting']);
  button(workspace(), '显示已归档会话').props.onClick();
  await flush();
  assert.deepEqual(names(), ['old', 'ordinary', 'page1', 'page2', 'waiting']);
  assert.deepEqual(calls.map(([, p]) => [p.history, p.backend, p.status, p.cursor]), [
    [true, 'codex', '', ''], [true, 'codex', '', 'cursor'],
    [true, 'codex', 'archived', '']
  ]);
});

// Run the actual Web entry with its external browser and React root bindings replaced.
// Keep the Workbench hooks, tab callbacks, and store subscription live.
for (const embedded of [false, true]) {
  test('Workbench guarded return from settings, embedded=' + embedded, async t => {
    const { R, expand } = createMiniReact();
    const store = createRpcStore();
    t.after(() => store.dispose());
    replace(t, 'window', { navigator: { languages: ['zh-CN'] }, addEventListener() {} });
    replace(t, 'document', { documentElement: {}, getElementById: () => ({}) });
    replace(t, 'location', new URL('http://localhost/console?tab=settings'));
    const changes = [];
    replace(t, 'history', { replaceState: (...args) => changes.push(args.at(-1)) });
    let root, subscribed;
    const createElement = (type, ...args) => R.createElement(
      typeof type === 'function' && type.name !== 'Workbench' ? type.name : type, ...args);
    replace(t, '__wave5a', { R, createElement, store, render: tree => { root = tree; },
      slices: (react, s, keys) => { subscribed = keys; return useStoreSlices(react, s, keys); } });
    const mocks = {
      react: 'export default fixture.R; export const createElement=fixture.createElement;',
      'react-dom/client': 'export const createRoot=()=>fixture;',
      '../native/rpc-store.mjs': 'export const createRpcStore=()=>fixture.store, useStoreSlices=fixture.slices;',
      './browser.mjs': 'export const embedded=' + embedded + ',connect=async()=>({ok:true}),currentId=()=>"",pickDirectory=null,subscribe=null,send=null,expand=null,openSettings=null,canOpenSettings=()=>false,subscribeHostBinding=()=>()=>{},getHostBinding=()=>({hostKind:"",hostConversationId:"",bound:false,ready:true}),applyHostBindingHint=()=>{};'
    };
    const hooks = registerHooks({ resolve(specifier, context, next) {
      if (!context.parentURL?.includes('/web/main.mjs?') || !Object.hasOwn(mocks, specifier)) return next(specifier, context);
      const code = 'const fixture=globalThis.__wave5a;' + mocks[specifier];
      return { url: 'data:text/javascript,' + encodeURIComponent(code) + '#' + embedded, shortCircuit: true };
    } });
    try { await import('../src/ui/web/main.mjs?wave5a=' + embedded); }
    finally { hooks.deregister(); }
    expand(root);
    assert.deepEqual(subscribed, ['status']);
    if (embedded) return;
    const sidebar = () => findAll(expand(root), n => n.type === 'SettingsIndex')[0].props;
    const settings = findAll(expand(root), n => n.props.registerBackGuard)[0];
    let guarded = 0;
    settings.props.registerBackGuard(() => { guarded++; });
    sidebar().onBack();
    assert.equal(guarded, 1, 'unsaved changes are checked before leaving');
    assert.deepEqual(changes, []);
    // The logo leads home, but only once settings really close.
    const home = () => findAll(expand(root), n => n.props.homeSignal !== undefined)[0].props.homeSignal;
    sidebar().onHome();
    assert.deepEqual([guarded, home()], [2, 0]);
    settings.props.onCancelLeave();
    settings.props.onBack();
    assert.deepEqual([changes.at(-1), home()], ['/console', 0], 'a cancelled trip home is forgotten');
    findAll(expand(root), n => n.props.shellNav)[0].props.shellNav.onSettings();
    sidebar().onHome();
    settings.props.onBack();
    assert.equal(home(), 1);
  });
}

test('an accepted resume can still fail on a different account; the next draft refers to the paused run', async t => {
  const { workspace, store, calls } = setup(t);
  store.request = async (method, params) => {
    calls.push([method, params]);
    return params.sessionId ? { sessionId: 'a', runId: 'retry' } : { sessionId: 'new', runId: 'next' };
  };
  await byId(workspace(), 'agysub-quota-resume').props.onClick();
  store.state.status.backendHealth = {};
  store.state.sessions = [row('a', 'failed', { latestRunId: 'retry' })];
  store.state.details.get('a').runs.push({ runId: 'retry', status: 'failed', errorCode: 'codex-turn-failed' });
  store.state.runEvents.set('retry', []);
  assert.match(textOf(byId(workspace(), 'agysub-quota-banner')), /打不开原会话.*带摘要另开/);
  assert.equal(byId(workspace(), 'agysub-quota-resume'), null);
  await byId(workspace(), 'agysub-quota-handoff').props.onClick();
  assert.equal(calls.length, 2);
  byId(workspace(), 'agysub-wake-parent-toggle').props.onClick();
  await byId(workspace(), 'agysub-quota-handoff-submit').props.onClick();
  assert.equal(calls[2][1].retryOfRunId, 'run-a');
  assert.equal(calls[2][1].notifyOnComplete, false);
});

test('handoff rejects a mismatched backend and refuses the old worktree as a source', async t => {
  const { workspace, store, calls } = setup(t, [row('a', 'paused_quota', { worktreePath: '/project', cwd: '/project/subdir' })]);
  store.loadHandoffSummary = async () => ({ backend: 'claude', summaryPrompt: '其他任务' });
  await byId(workspace(), 'agysub-quota-handoff').props.onClick();
  assert.equal(byId(workspace(), 'agysub-quota-handoff-panel'), null);
  assert.match(textOf(workspace()), /不匹配/);
  store.loadHandoffSummary = async () => ({ backend: 'codex', summaryPrompt: '原任务' });
  await byId(workspace(), 'agysub-quota-handoff').props.onClick();
  await byId(workspace(), 'agysub-quota-handoff-submit').props.onClick();
  assert.deepEqual(calls, []);
  assert.match(textOf(workspace()), /源目录/);
});

test('Workspace → Store → Slice 1 router → SQLite parks the original and starts only the reviewed draft', async t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'wave5a-ui-')));
  const paths = getDataPaths(join(cwd, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const settingsStore = new SettingsStore(paths.settingsJson);
  const executed = [];
  const orch = new Orchestrator({ paths, db, settingsStore, eventBus: new EventBus(db),
    backends: { codex: { async execute(ctx) {
      executed.push([ctx.sessionId, ctx.backend, ctx.prompt]);
      await ctx.onBackendSessionId('thread-' + ctx.sessionId);
      if (executed.length > 1) return { status: 'completed', finalText: 'done' };
      return { status: 'failed', errorCode: 'quota-exceeded', quotaInfo: { isQuota: true, resetAtMs: Date.now() + 600000 } };
    } } }
  });
  const router = new UiRpcRouter({ orchestrator: orch, settingsStore, hostKind: 'workbench',
    buildStatusPayload: () => ({ supportedMethods: SUPPORTED_UI_RPC_METHODS, backendHealth: orch.getBackendHealth() }) });
  const pending = new Set();
  const store = createRpcStore({ transport(wire) {
    const req = JSON.parse(wire);
    const response = router.invoke(req).then(reply => store.receive(req.id, reply));
    pending.add(response);
    response.finally(() => pending.delete(response));
  } });
  t.after(async () => {
    await Promise.all(pending);
    store.dispose();
    await orch.shutdown();
    await db.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const first = await orch.run({ backend: 'codex', cwd, prompt: '原始目标', permission: 'read-only' });
  await orch.runPromises.get(first.runId);
  store.state.settings = settingsStore.get();
  await Promise.all([store.loadStatus(), store.refreshSessions(), store.loadSessionDetail(first.sessionId)]);
  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React: R });
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, store, Widgets: createSharedWidgets(UI),
    adapter: { currentConversationId: () => '' } });
  const render = () => expand(R.createElement(SubagentWorkspaceView, { initialSessionId: first.sessionId }));
  const get = suffix => byId(render(), 'agysub-quota-' + suffix);
  await get('remind').props.onClick();
  assert.equal(orch.getBackendHealth().codex.reminderScheduled, true);
  assert.match(textOf(get('remind')), /取消/);
  await get('remind').props.onClick();
  assert.equal(orch.getBackendHealth().codex.reminderScheduled, false);
  await get('handoff').props.onClick();
  assert.match(get('handoff-input').props.value, /原始目标/);
  get('handoff-input').props.onChange({ target: { value: '核对后再继续' } });
  assert.equal(executed.length, 1);
  await get('handoff-submit').props.onClick();
  await Promise.all(orch.runPromises.values());
  assert.equal(executed.length, 2, textOf(render()));
  assert.notEqual(executed[1][0], first.sessionId);
  assert.deepEqual(executed[1].slice(1), ['codex', '核对后再继续']);
  assert.equal((await db.call('getRun', { runId: first.runId })).status, 'paused_quota');
  assert.equal((await db.call('getSession', { sessionId: executed[1][0] })).status, 'idle');
  assert.equal(get('handoff-panel'), null);
});

test('Slice 2 P1 regressions: healthRevision race, no-active-cooldown sync, QuotaReminder double-click & auto-expiry', async t => {
  // 1) Stale scheduleQuotaReminder reply cannot overwrite a newer cancelQuotaReminder reply; no-active-cooldown refreshes status
  const replies = new Map();
  let statusCalls = 0;
  const store = createRpcStore({
    transport(wire) {
      const req = JSON.parse(wire);
      if (req.method === 'status.get') {
        statusCalls++;
        store.receive(req.id, { ok: true, supportedMethods: SUPPORTED_UI_RPC_METHODS, backendHealth: { codex: { backend: 'codex', state: 'ok' } } });
        return;
      }
      replies.set(req.method, value => store.receive(req.id, value));
    }
  });
  t.after(() => store.dispose());
  store.state.status = {
    supportedMethods: SUPPORTED_UI_RPC_METHODS,
    backendHealth: { codex: { backend: 'codex', state: 'cooldown', resetAtMs: Date.now() + 60_000, reminderScheduled: false } }
  };
  const pSchedule = store.scheduleQuotaReminder('codex');
  const pCancel = store.cancelQuotaReminder('codex');
  replies.get('backend.cancelQuotaReminder')({ ok: true, backendHealth: { codex: { backend: 'codex', state: 'cooldown', reminderScheduled: false } } });
  await pCancel;
  replies.get('backend.scheduleQuotaReminder')({ ok: true, backendHealth: { codex: { backend: 'codex', state: 'cooldown', reminderScheduled: true } } });
  await pSchedule;
  assert.equal(store.state.status.backendHealth.codex.reminderScheduled, false);

  // no-active-cooldown triggers status sync and clears stale local cooldown
  const pExpired = store.scheduleQuotaReminder('codex');
  replies.get('backend.scheduleQuotaReminder')({ ok: false, code: 'no-active-cooldown' });
  await assert.rejects(pExpired, err => err.code === 'no-active-cooldown');
  assert.equal(statusCalls, 1);
  assert.equal(store.state.status.backendHealth.codex.state, 'ok');

  // refreshSessions() syncs state.status.activeRuns to 0 so Web topbar badge never sticks non-zero
  store.state.status = { ...store.state.status, activeRuns: 2 };
  const pRefresh = store.refreshSessions();
  replies.get('sessions.list')({ sessions: [row('done', 'idle', { turnCount: 1 })] });
  await pRefresh;
  assert.equal(store.state.activeRuns, 0);
  assert.equal(store.state.status.activeRuns, 0);

  // 2) QuotaReminder synchronous double-click guard + auto-unmount on expiry
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const now = 1_797_700_000_000;
  t.mock.timers.setTime(now);
  let reminderCalls = 0;
  let resolveCall;
  const mockStore = {
    supportsMethod: () => true,
    scheduleQuotaReminder: () => { reminderCalls++; return new Promise(r => { resolveCall = r; }); },
    cancelQuotaReminder: async () => {}
  };
  const { R, expand, flushEffects } = createMiniReact();
  const UI = createUiKit({ React: R });
  const { createQuotaReminder } = await import('../src/ui/native/components/quota-reminder.mjs');
  const QuotaReminder = createQuotaReminder({ UI, store: mockStore });
  const renderBtn = () => expand(R.createElement(QuotaReminder, {
    backend: 'codex',
    health: { state: 'cooldown', resetAtMs: now + 1000, reminderScheduled: false }
  }));
  const btn = renderBtn();
  assert.ok(btn);
  flushEffects();
  const click1 = btn.props.onClick();
  const click2 = btn.props.onClick(); // same-frame double click before re-render
  assert.equal(reminderCalls, 1);
  resolveCall({});
  await Promise.all([click1, click2]);
  t.mock.timers.tick(1100);
  assert.equal(renderBtn(), null);
});

test('Slice 2 P1/P2 regressions: quota edge cases, maintenance recovery/invalid date, legacy otherPausedCount & hostKind normalization', async t => {
  const now = 1_797_700_000_000;
  // Empty windows keeps scarce tier; expired cooldown snapshot falls back; >100% clamps to 0% remaining
  const scarceLight = describeBackendTrafficLight({
    backend: 'claude',
    profile: { enabled: true, quotaTier: 'scarce', maxConcurrent: 4 },
    status: { backendHealth: { claude: { state: 'ok', quota: { windows: [] } } }, slots: { held: 0, max: 6, byBackend: { claude: 0 } } },
    now
  });
  assert.equal(scarceLight.tone, 'warn');
  assert.match(scarceLight.label, /稀缺额度/);

  const expiredCooldownLight = describeBackendTrafficLight({
    backend: 'codex',
    profile: { enabled: true, maxConcurrent: 4 },
    status: { backendHealth: { codex: { state: 'cooldown', resetAtMs: now - 1000, resetLabel: '10:00' } } },
    now
  });
  assert.equal(expiredCooldownLight.tone, 'ok');
  assert.equal(formatQuotaHealthPills({ codex: { state: 'cooldown', resetAtMs: now - 1000, resetLabel: '10:00' } }, now).length, 0);

  const clampedPills = formatQuotaHealthPills({
    codex: { state: 'ok', quota: { updatedAt: now, warning: false, stale: false, windows: [{ id: 'primary', label: '5h', usedPercent: 108, resetAtMs: now + 60_000 }] } }
  }, now);
  assert.match(clampedPills[0].label, /剩 0%/);
  assert.doesNotMatch(clampedPills[0].label, /-/);

  // SettingsView: recovered maintenance (consecutiveFailures: 0 with retained lastError) hides alert; invalid date never prints Invalid Date
  const { settings, store } = setup(t);
  store.state.status = {
    ...store.state.status,
    maintenance: { consecutiveFailures: 0, lastError: { step: 'dailyBackup', message: 'disk busy', at: now } }
  };
  assert.equal(byId(settings(), 'agysub-maintenance-alert'), null);
  store.state.status = {
    ...store.state.status,
    maintenance: { consecutiveFailures: 2, lastError: { step: 'dailyBackup', message: 'disk busy', at: 'not-a-date' } }
  };
  assert.doesNotMatch(textOf(byId(settings(), 'agysub-maintenance-alert')), /Invalid Date/);

  // Workspace: legacy failed(quota-exceeded) counted in otherPausedCount; handoff submit normalizes non-antigravity hostKind
  const { workspace, store: wsStore, calls } = setup(t, [
    row('a', 'paused_quota', { hostKind: 'claude', conversationId: 'should-drop', startFingerprint: { systemPrompt: 'sys', mcpProfile: 'minimal', cacheTtl: 'native-1h' } }),
    row('b', 'paused_quota'),
    row('c', 'failed', { latestErrorCode: 'quota-exceeded' }),
    row('d', 'paused_quota', { status: 'archived', archived: true }),
    row('e', 'failed', { latestErrorCode: 'timeout' })
  ]);
  assert.match(byId(workspace(), 'agysub-quota-banner').children[0].props.title, /2 个/);
  wsStore.request = async (method, params) => {
    calls.push([method, params]);
    return { sessionId: 'handoff-new', runId: 'handoff-run' };
  };
  await byId(workspace(), 'agysub-quota-handoff').props.onClick();
  await byId(workspace(), 'agysub-quota-handoff-submit').props.onClick();
  const submitCall = calls.find(([m]) => m === 'runs.start');
  assert.equal(submitCall[1].hostKind, 'claude');
  assert.equal(submitCall[1].conversationId, undefined);
  assert.equal(submitCall[1].systemPrompt, 'sys');
  assert.equal(submitCall[1].backend, 'codex');
  assert.equal(submitCall[1].mcpProfile, undefined);
  assert.equal(submitCall[1].cacheTtl, undefined);
});

test('插话条显示投递结果，整条可展开和收起完整多行文本', t => {
  const { workspace, store } = setup(t, [row('a', 'running')]);
  const text = '第一行\n' + '长插话'.repeat(80) + '末尾';
  const labels = { sending: '插入发送中', accepted: '插入已送达', queued: '插入已排队',
    rejected: '插入已拒绝', unknown: '插入待核实', other: '已插入' };
  store.state.runEvents.set('run-a', Object.keys(labels).map(delivery => ({
    type: 'user_steer', itemId: 'steer:' + delivery, payload: { delivery, text }
  })));
  const items = () => findAll(workspace(), n => n.props['data-testid'] === 'agysub-user-steer');
  assert.deepEqual(items().map(item => textOf(item.children[0])), Object.values(labels));
  const item = () => items()[1];
  assert.equal(item().type, 'button');
  assert.equal(item().props['aria-expanded'], false);
  item().props.onClick();
  assert.equal(item().props['aria-expanded'], true);
  assert.equal(items()[0].props['aria-expanded'], false);
  assert.equal(textOf(item().children[1]), text);
  item().props.onClick();
  assert.equal(item().props['aria-expanded'], false);
});

for (const enabled of [true, false]) {
  test('额度横幅和续跑反馈遵循自动唤醒开关 ' + enabled, async t => {
    const { workspace, store } = setup(t);
    if (!enabled) byId(workspace(), 'agysub-wake-parent-toggle').props.onClick();
    const banner = byId(workspace(), 'agysub-quota-banner').children[0].props.title || '';
    assert.equal(banner.includes('30 秒内切号'), enabled);
    store.request = async (method, params) => {
      assert.equal(params.notifyOnComplete, enabled);
      return { sessionId: 'a', runId: 'next', wakeArmed: enabled };
    };
    await byId(workspace(), 'agysub-quota-resume').props.onClick();
    Object.assign(store.state.sessions[0], { latestRunId: 'next', status: 'running' });
    store.state.details.get('a').runs.push({ runId: 'next', status: 'running' });
    assert.equal(textOf(workspace()).includes('续跑已开始，完成后会自动唤醒原主对话'), enabled);
  });
}

test('外部宿主和无法推送的会话隐藏额度自动唤醒提示', t => {
  for (const hostKind of ['codex', 'claude', 'antigravity']) {
    const { workspace, store } = setup(t, [row('a', 'paused_quota', { hostKind })]);
    if (hostKind === 'antigravity') store.state.status.wakeupCapability = { nativePushAvailable: false };
    const banner = byId(workspace(), 'agysub-quota-banner');
    assert.ok(banner);
    assert.doesNotMatch(textOf(banner), /30 秒|自动唤醒/);
  }
});

test('展开的插话条拖选文字松手时保持展开，清空选区后可以收起', t => {
  const { workspace, store } = setup(t, [row('a', 'running')]);
  store.state.runEvents.set('run-a', [
    { type: 'user_steer', itemId: 'steer:1', payload: { delivery: 'accepted', text: '插话内容' } }
  ]);
  let selection = '';
  replace(t, 'getSelection', () => ({ toString: () => selection }));
  const item = () => byId(workspace(), 'agysub-user-steer').props;
  item().onClick();
  selection = '插话';
  item().onClick();
  assert.equal(item()['aria-expanded'], true);
  selection = '';
  item().onClick();
  assert.equal(item()['aria-expanded'], false);
});

test('strip, title and accessible name agree on half-percent readings', t => {
  const { overview, store } = setup(t);
  store.state.status.backendHealth = { codex: { quota: quota(29.5) } };
  for (const [mode, pct, label] of [['used', '30%', '已用'], ['remaining', '70%', '剩余']]) {
    store.state.status.quotaDisplayMode = mode;
    const cell = buttons(byId(overview(), 'agysub-overview-quota-pills'))[0];
    assert.ok(textOf(cell).includes(pct));
    for (const text of [cell.props['aria-label'], textOf(byClass(cell, 'asub-hover-tip'))]) assert.ok(text.includes(label + ' ' + pct));
  }
});

test('quota strip keeps switching accounts and hides expired windows', async () => {
  const { quotaCells } = await import('../src/ui/native/components/quota-strip.mjs');
  const value = health => quotaCells({ codex: health })[0]?.value;
  assert.equal(value({ account: { switchedAt: 1 } }), '待同步');
  assert.equal(value({ quota: quota(23), quotaSync: { state: 'probing' } }), '77%', 'a routine refresh keeps the figure');
  assert.equal(value({ quota: quota(23), quotaSync: { state: 'probing' }, account: { switchedAt: Date.now() } }), '刷新中');
  assert.equal(value({ quota: quota(23), account: { verified: false, fp8: '12345678' } }), '待同步');
  assert.equal(value({ syncState: 'pending-first-run' }), '待同步');
  assert.equal(value({ quota: quota(23), syncState: 'probing' }), '刷新中');
  const entry = { cooldown: cooling(), quota: quota(23), syncState: 'idle' };
  assert.equal(value(entry), '用完');
  assert.doesNotMatch(quotaCells({ codex: entry })[0].detail, /77%/);
  entry.cooldown.resetAtMs = 1;
  assert.equal(value(entry), '77%');
  assert.equal(value({ quota: { windows: [{ usedPercent: 100, resetAtMs: 1 }] } }), undefined);
});

test('quota actions describe the hidden hint for both switch and resume', t => {
  const { workspace, store } = setup(t, [row('a'), row('b')]);
  store.state.status.supportedMethods.push('quota.awaitSwitch', 'quota.cancelAwaitSwitch');
  const banner = byId(workspace(), 'agysub-quota-banner');
  for (const action of ['switch', 'resume']) {
    const id = byId(banner, 'agysub-quota-' + action).props['aria-describedby'];
    assert.ok(id);
    const hint = findAll(banner, node => node.props.id === id)[0];
    assert.equal(textOf(hint), banner.children[0].props.title);
    assert.match(textOf(hint), /另有 1 个.*30 秒/);
  }
});

test('settings keep quota display separate from controls and suppress cache during sync', t => {
  const { settings, store } = setup(t);
  settingsPage.open('health');
  const card = () => byId(settings(), 'agysub-health-codex');
  store.state.status.backendHealth.codex = { quota: quota(19), quotaSync: { state: 'probing' }, account: { switchedAt: Date.now() } };
  assert.doesNotMatch(textOf(card()), /81%/);
  assert.match(textOf(card()), /刷新中/);
  store.hostScoped = true;
  store.state.status.backendHealth = {};
  store.state.status.quotaOverview = { codex: { quota: quota(19), syncState: 'synced' } };
  assert.match(textOf(card()), /81%/);
  store.state.status.quotaOverview.codex.cooldown = cooling();
  assert.doesNotMatch(textOf(card()), /81%|到点提醒|解除冷却|刷新额度/);
});

test('archiving leaves the session, and an archived one says restore in words', async t => {
  const before = globalThis.document;
  globalThis.document = { activeElement: null, hidden: false, addEventListener() {}, removeEventListener() {} };
  t.after(() => { globalThis.document = before; });
  const a = row('a', 'completed'), { workspace, flushEffects, store, calls } = setup(t, [a, row('b', 'completed')]);
  const act = tree => buttons(tree).filter(n => /归档|恢复会话/.test(n.props['aria-label'] || ''));
  const settle = async () => { workspace(); flushEffects(); await new Promise(resolve => setImmediate(resolve)); return workspace(); };
  act(await settle())[0].props.onClick();
  act(workspace())[0].props.onClick();
  const tree = await settle();
  assert.deepEqual(calls.filter(([m]) => m === 'sessions.archive').map(([, p]) => p), [{ sessionId: a.sessionId, archived: true }]);
  assert.equal(act(tree).length, 0, 'no session is open any more');

  const old = setup(t, [row('old', 'archived')]);
  old.workspace(); old.flushEffects(); await new Promise(resolve => setImmediate(resolve));
  const [restore] = act(old.workspace());
  assert.match(textOf(restore), /恢复会话/);
  restore.props.onClick();
  old.workspace(); old.flushEffects(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(act(old.workspace()).length, 1, 'restoring stays in the session');
  void store;
});
