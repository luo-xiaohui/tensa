import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { UiRpcRouter, SUPPORTED_UI_RPC_METHODS } from '../src/core/ui-router.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings, SettingsStore } from '../src/shared/profiles.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { buildCrossReviewDraft, inferModelFamily, pickCrossFamilyBackend } from './legacy-review-fixture.mjs';
import { createNewRunDialog } from '../src/ui/shared/new-run-dialog.mjs';
import { createMiniReact, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';

const method = 'sessions.handoffSummary';
const byId = (tree, id) => findByTestId(tree, 'agysub-' + id);
const byClass = (tree, name) => findAll(tree, n => n.props.className?.split(' ').includes(name))[0];
const button = (tree, label) => findAll(tree, n => n.type === 'button' && textOf(n) === label)[0];
const field = (tree, name) => findAll(tree, n => n.props.name === name)[0];
const change = (el, value) => el.props.onChange({ target: { value, checked: value, style: {} } });
const row = (id, status = 'completed') => ({
  sessionId: id, backendSessionId: 'native-' + id, latestRunId: 'run-' + id, backend: 'codex', title: id, cwd: '/src', status,
  model: 'gpt-test', effort: 'high', permission: 'read-only', role: '作者', hostKind: 'antigravity', conversationId: 'c'
});
const event = () => ({
  type: 'blocker_question', payload: {
    questionId: 'q', summary: '请确认范围', truncated: true, requestedImages: ['docs/view.png'],
    questions: [
      { question: '选哪个？', options: [{ label: 'A', description: '选项描述' }, 'B'], allowCustom: false },
      { question: '哪些端？', multiSelect: true, options: ['Web', 'Native'] }
    ]
  }
});
const summary = { sessionId: 'a', backend: 'codex', summaryPrompt: '原始目标', warnings: ['图片', '截断', '活跃 worktree'] };

function setup(t, { status, pct = 80, web = false } = {}) {
  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React: R });
  const store = createRpcStore();
  t.after(() => store.dispose());
  const adapter = { currentConversationId: () => 'c', web };
  const deps = { UI, store, adapter, Widgets: createSharedWidgets(UI) };
  const { SubagentWorkspaceView } = createWorkspaceView(deps);
  const { SidebarNavLink } = createHostSurfaces({ ...deps, actions: {} });
  const Dialog = createNewRunDialog({ React: R });
  const calls = [], drafts = [], loaded = [];
  const session = row('a', status);
  Object.assign(store.state, {
    settings: createDefaultSettings(), sessions: [session, row('other', status)],
    status: { supportedMethods: [method], backendHealth: {} }, probes: {}
  });
  for (const s of store.state.sessions) {
    const run = { runId: s.latestRunId, status: s.status, promptSummary: '核对代码', finalText: '结论',
      usage: { contextTokens: pct, contextWindow: 200, compactWindow: 100 } };
    store.state.details.set(s.sessionId, { session: s, runs: [run] });
    store.state.runEvents.set(run.runId, [event()]);
  }
  store.loadSessionDetail = async id => { loaded.push(id); return store.state.details.get(id); };
  store.refreshSessions = store.loadStatus = store.loadProbes = async () => {};
  store.loadHandoffSummary = async (...args) => { calls.push([method, ...args]); return summary; };
  store.request = async (name, params) => {
    calls.push([name, params]);
    if (name === 'worktree.inspect' && params.reviewProject) return { sessionId: params.sessionId, projectScope: 'non-git' };
    return { sessionId: params.sessionId || 'fresh', runId: 'next' };
  };
  const render = (props = {}) => expand(R.createElement(SubagentWorkspaceView, {
    initialSessionId: 'a', conversationId: 'c', onOpenNewRunDraft: draft => drafts.push(draft), ...props
  }));
  const get = id => byId(render(), id);
  const select = id => findAll(render(), n => n.props.role === 'option' && textOf(n).includes(id))[0].props.onClick();
  const run = store.state.details.get('a').runs[0];
  const dialog = (props = {}) => expand(R.createElement(Dialog, { store, draft: drafts.at(-1), ...props }), 'dialog');
  return { render, get, select, store, run, session, calls, drafts, adapter, dialog, loaded,
    nav: () => expand(R.createElement(SidebarNavLink), 'nav') };
}

test('store only opts into context mode on explicit request', async t => {
  const calls = [];
  const store = createRpcStore({ transport(wire) {
    const { method: name, id, params } = JSON.parse(wire);
    calls.push([name, params]);
    queueMicrotask(() => store.receive(id, summary));
  } });
  t.after(() => store.dispose());
  store.state.status = { supportedMethods: [method] };
  for (const mode of [undefined, 'quota', 'other', 'context']) await store.loadHandoffSummary('a', mode);
  assert.deepEqual(calls, [...Array(3).fill([method, { sessionId: 'a' }]), [method, { sessionId: 'a', mode: 'context' }]]);
});

for (const web of [false, true]) {
  test('#19 accessible questions, explicit reply, composer draft and receipt, web=' + web, async t => {
    const { render, get, calls } = setup(t, { status: 'input_required', web });
    const card = () => get('blocker-card');
    const inputs = type => findAll(card(), n => n.type === 'input' && n.props.type === type);
    const radio = () => inputs('radio');
    const multi = () => inputs('checkbox');
    const custom = () => inputs('text')[0];
    const submit = () => card().props.onSubmit({ preventDefault() {} });
    assert.equal(card().type, 'form');
    assert.ok(byId(byClass(render(), 'asub-composer'), 'blocker-card'));
    assert.ok(card().props['aria-labelledby']);
    assert.equal(textOf(findAll(card(), n => n.props.id === card().props['aria-labelledby'])[0]), '等待你答复');
    const sets = findAll(card(), n => n.type === 'fieldset');
    assert.deepEqual(sets.map(s => s.children[0].type), ['legend', 'legend']);
    assert.match(textOf(card()), /请确认范围.*1\. 选哪个.*选项描述.*2\. 哪些端.*docs\/view.png.*原宿主或新任务.*5 问 \/ 6 项/);
    assert.doesNotMatch(textOf(render()), /回复补充输入/);
    assert.equal(findAll(card(), n => n.type === 'img').length, 0);
    assert.deepEqual([radio().length, multi().length, inputs('text').length], [2, 2, 1]);
    assert.equal(radio()[0].props.name, radio()[1].props.name);
    for (const item of [...radio(), ...multi(), custom()]) {
      assert.equal(findAll(card(), n => n.type === 'label' && n.props.htmlFor === item.props.id).length, 1);
    }
    assert.equal(get('blocker-submit').props.type, 'submit');
    assert.equal(get('blocker-submit').props.disabled, false);
    assert.equal(get('blocker-fill').props.type, 'button');
    await submit();
    assert.equal(textOf(findAll(card(), n => n.props.role === 'alert')[0]), '请至少选择一个选项或输入补充说明');
    change(radio()[0], true);
    change(radio()[1], true);
    assert.deepEqual(radio().map(n => n.props.checked), [false, true]);
    change(multi()[0], true);
    change(multi()[1], true);
    change(multi()[1], false);
    assert.deepEqual(multi().map(n => n.props.checked), [true, false]);
    change(multi()[1], true);
    change(custom(), '中文');
    for (const props of [{ isComposing: true }, { nativeEvent: { isComposing: true } }]) {
      let prevented = false;
      custom().props.onKeyDown({ key: 'Enter', ...props, preventDefault() { prevented = true; } });
      assert.ok(prevented);
    }
    let focused = false;
    const input = () => byClass(render(), 'asub-input');
    assert.equal(input(), undefined);
    assert.equal(get('composer-send'), null);
    get('blocker-fill').props.onClick();
    input().props.ref.current = { focus() { focused = true; } };
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(focused);
    const text = input().props.value;
    assert.match(text, /选择了B[\s\S]*选择了Web、Native\n补充说明：中文/);
    assert.deepEqual(calls, []);
    const pending = submit();
    assert.equal(get('blocker-submit').props.disabled, true);
    await Promise.all([pending, submit()]);
    assert.equal(calls.length, 1);
    const [name, params] = calls[0];
    assert.equal(name, 'runs.start');
    assert.equal(params.sessionId, 'a');
    assert.equal(params.prompt, text);
    assert.equal(params.notifyOnComplete, true);
    assert.ok(params.idempotencyKey);
    assert.equal(custom().props.value, '');
    assert.ok([...radio(), ...multi()].every(n => !n.props.checked));
    assert.equal(input().props.value, text);
  });
}

test('#19 failed send retains answers, changes of question, run and session clear them', async t => {
  const { get, run, store, session, select } = setup(t, { status: 'input_required' });
  const first = () => findAll(get('blocker-card'), n => n.props.type === 'radio')[0];
  change(first(), true);
  store.request = async () => { throw Error('offline'); };
  await get('blocker-card').props.onSubmit({ preventDefault() {} });
  assert.ok(first().props.checked);
  store.state.runEvents.get(run.runId)[0].payload.questionId = 'changed';
  assert.equal(first().props.checked, false);
  change(first(), true);
  session.latestRunId = 'next';
  assert.equal(get('blocker-card'), null);
  store.state.runEvents.set('next', [event()]);
  store.state.details.get('a').runs.push({ ...run, runId: 'next' });
  assert.equal(first().props.checked, false);
  change(first(), true);
  select('other');
  assert.equal(first().props.checked, false);
});

test('#19 security requests, invalid payloads, stale and non-question states stay outside business forms', t => {
  const { get, run, store, session, adapter, render } = setup(t, { status: 'input_required' });
  for (const status of ['waiting_approval', 'auth_required', 'completed', 'paused_quota', 'delivery-unknown', 'running']) {
    run.status = status;
    assert.equal(get('blocker-card'), null, status);
  }
  run.status = 'input_required';
  for (const [obj, patch] of [
    [run, { errorCode: 'delivery-unknown' }], [run, { errorCode: 'invalid-blocker' }],
    [session, { latestStatusPhase: 'waiting_approval' }], [session, { hasActiveRun: true }],
    [session, { origin: 'host-native' }], [session, { worktreeStatus: 'cleaned' }],
    [adapter, { readOnly: true }]
  ]) {
    Object.assign(obj, patch);
    assert.equal(get('blocker-card'), null, JSON.stringify(patch));
    for (const k of Object.keys(patch)) delete obj[k];
  }
  const events = store.state.runEvents.get(run.runId);
  events.push({ itemId: 'status_line', payload: { phase: 'waiting_approval' } });
  assert.equal(get('blocker-card'), null);
  events.pop();
  const question = events[0];
  for (const payload of [{ kind: 'approval', question: '继续？' }, { question: '请授权执行命令' }, { questions: [{ isSecret: true, question: '口令？' }] }]) {
    question.payload = payload;
    assert.equal(get('blocker-card'), null);
  }
  store.state.runEvents.set(run.runId, []);
  run.finalText = '';
  assert.ok(button(render(), '回复补充输入'));
  run.finalText = '请补充路径';
  assert.ok(get('blocker-card'));
});

const popover = render => {
  const trigger = findAll(render(), n => n.type === 'button' && n.props.className?.includes('asub-metric-btn'))[0];
  if (!trigger.props['aria-expanded']) trigger.props.onClick();
  return byId(render(), 'ctx-handoff-btn');
};
const open = render => popover(render).props.onClick();
const panel = 'context-handoff-panel', textarea = 'context-handoff-input', submit = 'context-handoff-submit';

test('#23 context popover is available below 80% and without usage, dismissals apply to only this session and turn', async t => {
  for (const pct of [79, 0, 160, 190]) {
    const { render, get, calls } = setup(t, { pct });
    assert.equal(get('ctx-handoff-banner'), null);
    assert.equal(textOf(popover(render)), '带摘要开新会话');
    await open(render);
    assert.deepEqual(calls, [[method, 'a', 'context']]);
    assert.equal(get(textarea).props.value, '原始目标');
    button(get(panel), '取消').props.onClick();
    assert.equal(get(panel), null);
  }
  const { get, session, run, store, select } = setup(t);
  for (const detail of store.state.details.values()) {
    Object.assign(detail.runs[0].usage, { compactEnabled: false, contextTokens: 160 });
  }
  const banner = () => get('ctx-handoff-banner');
  assert.match(textOf(banner()), /自动整理已关闭，上下文已达 80%，建议带摘要开新会话/);
  await button(banner(), '带摘要开新会话').props.onClick();
  assert.ok(get(panel));
  button(get(panel), '取消').props.onClick();
  button(banner(), '×').props.onClick();
  assert.equal(banner(), null);
  select('other');
  assert.ok(banner());
  session.latestRunId = 'next';
  store.state.details.get('a').runs.push({ ...run, runId: 'next' });
  select('a');
  assert.ok(banner());
});

for (const web of [false, true]) {
  test('#23 review before same-backend handoff, new checkout, no cooldown bypass, web=' + web, async t => {
    const { session, store, get, calls, loaded, drafts, dialog, render } = setup(t, { web });
    store.state.status.backendHealth.codex = { state: 'cooldown', resetAtMs: Date.now() + 60000 };
    Object.assign(session, {
      effectiveCwd: '/old/sub', worktreePath: '/old', worktreeStatus: 'active',
      startFingerprint: { worktreeBase: 'snapshot', includeUntracked: ['example.txt'],
        mcpProfile: 'minimal', systemPrompt: '规则', cacheTtl: 'native-1h', allowWebSearch: true }
    });
    const first = open(render);
    await first;
    assert.equal(byId(byClass(render(), 'asub-composer-banners'), panel), null);
    assert.equal(get(panel).props.role, 'dialog');
    assert.equal(get(panel).props['aria-modal'], 'true');
    const notes = findAll(get(panel), n => n.type === 'details')[0];
    assert.match(textOf(notes), /图片.*截断.*独立工作区/);
    assert.ok(!notes.props.open);
    assert.equal(get(textarea).props.rows, 8);
    assert.equal(get(textarea).props.value, summary.summaryPrompt);
    change(get(textarea), '  ');
    assert.ok(get(submit).props.disabled);
    await get(submit).props.onClick();
    change(get(textarea), '已编辑');
    await get('context-handoff-dialog').props.onClick();
    assert.equal(drafts[0].prompt, '已编辑');
    assert.equal(drafts[0].cwd, '/src');
    assert.equal(field(dialog(), 'prompt').props.value, '已编辑');
    assert.equal(field(dialog(), 'worktree').props.checked, true);
    assert.equal(byId(dialog(), 'new-run-notice'), null);
    assert.deepEqual(calls, [[method, 'a', 'context']]);
    assert.equal(get(panel), null);
    await open(render);
    change(get(textarea), '已编辑');
    const send = get(submit).props.onClick;
    await Promise.all([send(), send()]);
    assert.equal(calls.length, 3);
    const [name, { idempotencyKey, ...params }] = calls[2];
    assert.equal(name, 'runs.start');
    assert.ok(idempotencyKey);
    assert.deepEqual(params, {
      backend: 'codex', model: 'gpt-test', effort: 'high', permission: 'read-only', cwd: '/src',
      prompt: '已编辑', title: 'a', role: '作者', hostKind: 'antigravity', conversationId: 'c',
      worktree: true, worktreeBase: 'snapshot', includeUntracked: ['example.txt'],
      systemPrompt: '规则', allowWebSearch: true,
      notifyOnComplete: true, retryOfSessionId: 'a', sourceIntent: 'inherit'
    });
    assert.equal(get(panel), null);
    assert.deepEqual(loaded, ['fresh']);
  });
}

test('#23 discards late or mismatched summaries even before React redraws, drops open panels on new turns', async t => {
  for (const drift of ['selected', 'row', 'detail', 'sessionId', 'backend', 'missing', 'mode']) {
    const { get, select, store, session, run, calls, render } = setup(t);
    const gate = Promise.withResolvers();
    store.loadHandoffSummary = () => gate.promise;
    const pending = open(render);
    const reply = { ...summary };
    if (drift === 'selected') select('other');
    else if (drift === 'row') session.latestRunId = 'later';
    else if (drift === 'detail') store.state.details.get('a').runs.push({ ...run, runId: 'later' });
    else if (drift === 'missing') delete reply.backend;
    else reply[drift] = 'incorrect';
    gate.resolve(reply);
    await pending;
    session.latestRunId = run.runId;
    store.state.details.get('a').runs = [run];
    assert.equal(get(panel), null, drift);
    assert.deepEqual(calls, []);
  }
  const { get, session, run, render } = setup(t);
  await open(render);
  assert.ok(get(panel));
  run.runId = session.latestRunId = 'r2';
  assert.equal(get(panel), null);
});

test('#23 reject worktree sources for both actions and retain the draft after unconfirmed dispatch', async t => {
  const { get, session, drafts, calls, render, store } = setup(t);
  session.worktreePath = '/managed/old/';
  session.cwd = '/managed/./old/child';
  await open(render);
  await get(submit).props.onClick();
  await get('context-handoff-dialog').props.onClick();
  assert.equal(calls.length, 1);
  assert.deepEqual(drafts, []);
  assert.match(textOf(render()), /源目录/);
  session.cwd = '/src';
  session.hostKind = 'claude';
  store.request = async (name, params) => {
    calls.push([name, params]);
    return calls.length === 2 ? { sessionId: 'a', runId: 'wrong' } : { sessionId: 'ok', runId: 'next' };
  };
  change(get(textarea), '保留草稿');
  await get(submit).props.onClick();
  assert.equal(get(textarea).props.value, '保留草稿');
  assert.match(textOf(render()), /结果未确认/);
  await get(submit).props.onClick();
  assert.equal(calls[1][1].idempotencyKey, calls[2][1].idempotencyKey);
  assert.equal(calls[1][1].hostKind, 'claude');
  assert.equal(calls[1][1].conversationId, session.conversationId);
  assert.equal(calls[1][1].sourceIntent, 'inherit');
  assert.equal(calls[1][1].retryOfSessionId, session.sessionId);
  assert.equal(calls[1][1].notifyOnComplete, false);
  assert.ok(!('bypassCooldown' in calls[1][1]));
});

test('#23 context entry respects capability, busy and quota states', t => {
  const { get, store, session, run, render } = setup(t);
  assert.equal(byId(render({ onOpenNewRunDraft: null }), 'turn-cross-review'), null);
  for (const status of ['running', 'paused_quota', 'archived']) {
    session.status = run.status = status;
    assert.equal(get('ctx-handoff-banner'), null);
    assert.equal(popover(render), null);
  }
  session.status = run.status = 'completed';
  store.state.status.supportedMethods = [];
  assert.equal(get('ctx-handoff-banner'), null);
  assert.equal(popover(render), null);
  store.state.status.supportedMethods = [method];
  store.state.details.get('a').runs = [];
  assert.equal(get('ctx-handoff-banner'), null);
});

test('#23 family selection uses configured AGY model, probes, cooldown expiry, tier and stable order', () => {
  assert.deepEqual(['codex', 'claude', 'gemini-desktop', 'agy'].map(b => inferModelFamily(b)),
    ['openai', 'anthropic', 'google', '']);
  assert.equal(inferModelFamily('agy', 'Claude-opus'), 'anthropic');
  const settings = createDefaultSettings();
  const p = settings.platforms;
  const probes = {}, backendHealth = {};
  const pick = (sourceBackend = 'codex', sourceModel = '') =>
    pickCrossFamilyBackend({ sourceBackend, sourceModel, settings, probes, backendHealth, now: 100 });
  assert.equal(pick().targetBackend, 'gemini-desktop');
  assert.equal(pick('gemini-desktop').targetBackend, 'codex');
  assert.equal(pick('agy', 'claude-sonnet').targetBackend, 'gemini-desktop');
  p.agy.defaultModel = 'claude-test';
  p.agy.quotaTier = 'abundant';
  assert.equal(pick('claude').targetFamily, 'google');
  assert.equal(pick().targetBackend, 'agy');
  assert.equal(pick().targetFamily, 'anthropic');
  assert.match(pick().costNote, /额度充裕/);
  backendHealth.agy = { state: 'cooldown', resetAtMs: 101 };
  p['gemini-desktop'].quotaTier = 'scarce';
  assert.equal(pick().targetBackend, 'claude');
  probes.claude = { available: false };
  assert.match(pick().costNote, /稀缺额度/);
  p['gemini-desktop'].enabled = false;
  assert.equal(pick().targetBackend, '');
  assert.match(pick().unavailableReason, /冷却.*探测不可用/);
  backendHealth.agy.resetAtMs = 100;
  assert.equal(pick().targetBackend, 'agy');
  p.codex.enabled = false;
  assert.equal(pick('claude').targetBackend, '');
  assert.equal(pick('unknown').targetBackend, '');
});

test('embedded questions require write support and exclude approvals, credentials and stale turns', t => {
  const { get, store, adapter, run, session } = setup(t, { status: 'input_required' });
  adapter.embedded = store.hostScoped = true;
  assert.equal(get('blocker-card'), null);
  store.state.status.supportedMethods.push('runs.start');
  assert.ok(get('blocker-card'));
  assert.equal(get('wake-parent-toggle'), null);
  assert.equal(get('quota-clear'), null);
  const question = store.state.runEvents.get(run.runId)[0];
  for (const payload of [{ kind: 'approval', question: '继续？' }, { question: '请授权执行命令' },
    { questions: [{ isSecret: true, question: '口令？' }] }]) {
    question.payload = payload;
    assert.equal(get('blocker-card'), null);
  }
  question.payload = event().payload;
  session.latestRunId = 'different';
  assert.equal(get('blocker-card'), null);
});

test('embedded context fallback binds both the summary and dispatch to the reviewed turn', async t => {
  const { render, get, calls, store, adapter } = setup(t);
  adapter.embedded = store.hostScoped = true;
  store.state.status.supportedMethods.push('runs.start', 'handoff.start');
  await open(render);
  assert.deepEqual(calls[0], [method, 'a', 'context', 'run-a']);
  await get(submit).props.onClick();
  assert.equal(calls.at(-1)[1].handoffSourceRunId, 'run-a');
});

test('read-only, unsupported embedded, and host-native views expose no new actions', t => {
  const { render, session, adapter, run, store } = setup(t);
  for (const [obj, key] of [[adapter, 'readOnly'], [adapter, 'embedded'], [session, 'origin']]) {
    store.hostScoped = key === 'embedded';
    obj[key] = obj === session ? 'host-native' : true;
    for (const status of ['completed', 'input_required']) {
      run.status = session.status = status;
      const tree = render();
      for (const id of ['blocker-card', 'turn-cross-review', 'ctx-handoff-banner', panel]) assert.equal(byId(tree, id), null);
    }
    delete obj[key];
  }
});


test('context handoff through the store, UI router and SQLite starts only the reviewed prompt', async t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'wave5b-ui-')));
  const paths = getDataPaths(join(cwd, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir,
    workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const settingsStore = new SettingsStore(paths.settingsJson);
  const executed = [], requests = [], pending = new Set();
  const orch = new Orchestrator({ paths, db, settingsStore, eventBus: new EventBus(db),
    backends: { codex: { async execute(ctx) {
      executed.push({ sessionId: ctx.sessionId, prompt: ctx.prompt, backend: ctx.backend });
      await ctx.onBackendSessionId('thread-' + ctx.sessionId);
      return { status: 'completed', finalText: '核心结论' };
    } } }
  });
  const router = new UiRpcRouter({ orchestrator: orch, settingsStore, hostKind: 'workbench',
    buildStatusPayload: () => ({ supportedMethods: SUPPORTED_UI_RPC_METHODS }) });
  const store = createRpcStore({ transport(wire) {
    const req = JSON.parse(wire);
    requests.push(req);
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
  const first = await orch.run({ backend: 'codex', cwd, prompt: '原始目标', permission: 'read-only', conversationId: 'c' });
  await orch.runPromises.get(first.runId);
  await db.call('upsertUsage', { runId: first.runId, sessionId: first.sessionId, backend: 'codex',
    contextTokens: 850, contextWindow: 2000, compactWindow: 1000 });
  store.state.settings = settingsStore.get();
  await Promise.all([store.loadStatus(), store.refreshSessions(), store.loadSessionDetail(first.sessionId)]);
  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React: R });
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, store, Widgets: createSharedWidgets(UI),
    adapter: { currentConversationId: () => 'c' } });
  const render = () => expand(R.createElement(SubagentWorkspaceView, { initialSessionId: first.sessionId, conversationId: 'c' }));
  const get = id => byId(render(), id);
  assert.equal(get('ctx-handoff-banner'), null);
  await open(render);
  assert.match(get(textarea).props.value, /原始目标[\s\S]*核心结论[\s\S]*85%（850 \/ 1000 tokens）/);
  change(get(textarea), '人工审阅后继续');
  assert.equal(executed.length, 1);
  await get(submit).props.onClick();
  await Promise.all(orch.runPromises.values());
  assert.equal(executed.length, 2, textOf(render()));
  const next = executed.at(-1);
  assert.notEqual(next.sessionId, first.sessionId);
  assert.equal(next.prompt, '人工审阅后继续');
  assert.equal(next.backend, 'codex');
  assert.equal(get(panel), null);
  const params = requests.find(r => r.method === 'runs.start').params;
  assert.equal(params.notifyOnComplete, true);
  assert.ok(!('bypassCooldown' in params));
  assert.equal((await db.call('getSession', { sessionId: next.sessionId })).conversationId, 'c');
  assert.equal((await db.call('getRun', { runId: first.runId })).status, 'completed');
});

test('native navigation counts only running tasks, including when paused and input requests coexist', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { value: { pathname: '/console' }, configurable: true });
  t.after(() => previous ? Object.defineProperty(globalThis, 'location', previous) : delete globalThis.location);
  const { store, nav } = setup(t, { status: 'input_required' });
  store.state.sessions.push(row('paused', 'paused_quota'));
  for (const n of [0, -1, 4]) {
    store.state.activeRuns = n;
    const badge = byClass(nav(), 'asub-nav-badge');
    if (n > 0) assert.equal(textOf(badge), String(n));
    else assert.equal(badge, undefined);
    assert.doesNotMatch(textOf(nav()), /未读|等待|限额/);
  }
});

test('source and built native, standalone and embedded UI have no raw HTML, native confirms or forbidden indicators', () => {
  const forbidden = /innerHTML|dangerouslySetInnerHTML|\bconfirm\s*\(|(?:window|globalThis)\.confirm|backdrop-filter|asub-sb-conv-badge|asub-unread-dot|['"]node:/;
  const webBundleForbidden = /(?:window|globalThis)\.confirm|backdrop-filter|asub-sb-conv-badge|syncConversationBadges|asub-unread-dot|['"]node:/;
  const root = new URL('../src/ui/', import.meta.url);
  for (const file of readdirSync(root, { recursive: true }).filter(f => /\.(mjs|css)$/.test(f))) {
    assert.doesNotMatch(readFileSync(new URL(file, root), 'utf8'), forbidden, file);
  }
  for (const name of ['native-ui.js', 'ui/app.js', 'ui/panel.html', 'ui/app.css']) {
    const fileUrl = new URL('../dist/' + name, import.meta.url);
    if (!existsSync(fileUrl)) continue;
    const content = readFileSync(fileUrl, 'utf8');
    // native-ui.js and app.css contain zero third-party React DOM runtime; standalone/panel bundles embed react-dom.
    const rule = name === 'native-ui.js' || name === 'ui/app.css' ? forbidden : webBundleForbidden;
    assert.equal(content.match(rule)?.[0], undefined, name);
    if (!name.endsWith('.css')) {
      for (const id of ['blocker-card', 'context-handoff-panel', 'quota-handoff-panel', 'workspace-handoff', 'workspace-model', 'new-run-notice']) {
        assert.ok(content.includes('agysub-' + id), name + ' missing ' + id);
      }
    }
  }
});

test('keyboard activation restores permission focus and transfers context focus to the mounted handoff panel', async t => {
  const { get, render } = setup(t);
  const document = { activeElement: null };
  const focusable = () => ({
    focus(options) {
      assert.equal(options.preventScroll, true);
      document.activeElement = this;
    }
  });
  assert.ok(get('wake-parent-toggle').props.className.includes('no-focus-ring'));
  const trigger = get('perm-trigger');
  const button = focusable();
  trigger.props.ref(button);
  trigger.props.onClick();
  const option = get('perm-opt-workspace-exec');
  assert.equal(option.type, 'button');
  assert.ok(!option.props.disabled);
  document.activeElement = option;
  // Native buttons dispatch click with detail 0 for keyboard activation.
  option.props.onClick({ detail: 0 });
  assert.equal(document.activeElement, button);
  assert.equal(get('perm-trigger').props['aria-expanded'], false);
  assert.equal(get('perm-trigger').props['aria-label'], '编辑与命令');

  const action = popover(render);
  document.activeElement = action;
  const pending = action.props.onClick({ detail: 0 });
  const loading = get(panel);
  assert.match(textOf(loading), /正在生成交接草稿/);
  const section = focusable();
  loading.props.ref(section);
  assert.equal(document.activeElement, section);
  await pending;
  const ready = get(panel);
  assert.equal(ready.type, loading.type);
  assert.equal(ready.props.ref, loading.props.ref);
  assert.equal(ready.props.tabIndex, -1);
  assert.equal(get('ctx-handoff-btn'), null);
  assert.equal(document.activeElement, section);
});

test('unified context handoff keeps its focus target through loading and does not refocus on edits', async t => {
  const { render, store, get } = setup(t);
  store.state.status.supportedMethods.push('runs.handoff');
  store.loadHandoffPackage = async () => ({ ...summary, mode: 'context' });
  const pending = popover(render).props.onClick();
  const loading = get(panel);
  assert.match(textOf(loading), /正在读取交接信息/);
  assert.equal(loading.props.tabIndex, -1);
  assert.equal(typeof loading.props.ref, 'function');
  await pending;
  const ready = get(panel);
  assert.equal(ready.type, loading.type);
  assert.equal(ready.props.ref, loading.props.ref);
  change(get(textarea), '补充说明');
  assert.equal(get(panel).props.ref, ready.props.ref);
});
