import test from 'node:test';
import assert from 'node:assert/strict';
import React, { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setUiPreference } from '../src/i18n/ui.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createBlockerQuestionCard } from '../src/ui/native/components/blocker-question-card.mjs';
import { createWorkspaceComposer, queueItemState } from '../src/ui/native/components/workspace-composer.mjs';
import { createWorkspaceHeader } from '../src/ui/native/components/workspace-header.mjs';
import { buildRunDiagnostics, describeHistoryStatus } from '../src/ui/native/components/workspace-helpers.mjs';
import { describeLiveStatus } from '../src/ui/native/components/workspace-stream.mjs';
import { intactQuotaPrompt, quotaResumeRequest } from '../src/shared/quota-resume.mjs';
import { createMiniReact, textOf, findAll } from './gemini-settings-harness.mjs';

function makeWidgets() {
  return {
    NativeMarkdownView: ({ markdown }) => h('pre', null, markdown),
    StatusIcon: ({ status }) => h('span', { 'data-status-icon': status }),
    SubagentContextRing: () => h('span', { 'data-ring': '1' }),
    SubagentSpeedDial: () => h('span', { 'data-speed': '1' })
  };
}

function makeStore({ session, runs = [], latestRunEvents = [], queuedFollowUps = [], backendHealth = {} } = {}) {
  const details = new Map();
  if (session) {
    details.set(session.sessionId, { session, runs, latestRunEvents, queuedFollowUps });
  }
  const runEvents = new Map();
  for (const r of runs) {
    runEvents.set(r.runId, r === runs[runs.length - 1] ? latestRunEvents : []);
  }
  return {
    state: {
      sessions: session ? [session] : [],
      sessionsLoaded: true,
      details,
      runEvents,
      queuedBySession: new Map(),
      status: {
        backendHealth,
        wakeupCapability: { nativePushAvailable: true }
      },
      settings: {
        global: { permissionCeiling: 'full-access', showHostNativeSubagents: true },
        platforms: {
          codex: { enabled: true, permissionCeiling: 'full-access', defaultModel: 'gpt-5.4' },
          claude: { enabled: true, permissionCeiling: 'full-access', defaultModel: 'sonnet' },
          agy: { enabled: true, permissionCeiling: 'workspace-exec', defaultModel: 'gemini-3-pro' },
          'gemini-desktop': { enabled: true, permissionCeiling: 'workspace-exec', defaultModel: 'gemini-pro' }
        }
      },
      modelCatalog: {}
    },
    subscribe: () => () => {},
    subscribeSlices: () => () => {},
    getSliceVersion: () => 1,
    getRunEventsGeneration: () => 1,
    getRunVersion: () => 1,
    getLastViewed: () => new Map(),
    supportsMethod: () => true,
    canEnqueueFollowUp: () => true,
    loadSessionDetail: async () => null,
    loadRunEvents: async () => [],
    refreshSessions: async () => [],
    markSessionViewed: () => {},
    emit: () => {},
    request: async () => ({})
  };
}

function visibleText(tree) {
  return textOf(tree) + ' ' + findAll(tree, n => Boolean(n?.props))
    .map(n => [n.props.title, n.props['aria-label'], n.props.placeholder].filter(Boolean).join(' '))
    .join(' ');
}

test('workspace main views render in English without Han leakage and preserve user titles', ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  const mini = createMiniReact();
  const UI = createUiKit({ React: mini.R });
  const Widgets = {
    NativeMarkdownView: ({ markdown }) => mini.R.createElement('pre', null, markdown),
    StatusIcon: ({ status }) => mini.R.createElement('span', { 'data-status-icon': status }),
    SubagentContextRing: () => mini.R.createElement('span', { 'data-ring': '1' }),
    SubagentSpeedDial: () => mini.R.createElement('span', { 'data-speed': '1' })
  };

  // 1. Empty state (native)
  setUiPreference('en');
  const emptyStore = makeStore();
  const { SubagentWorkspaceView: NativeEmpty } = createWorkspaceView({
    UI, Widgets, store: emptyStore, adapter: { currentConversationId: () => '' }
  });
  const nativeEmptyEn = visibleText(mini.expand(mini.R.createElement(NativeEmpty, { mode: 'fullscreen' })));
  assert.match(nativeEmptyEn, /No subagent session selected/);
  assert.doesNotMatch(nativeEmptyEn, /\p{Script=Han}/u);

  setUiPreference('zh-CN');
  const miniZh = createMiniReact();
  const UIZh = createUiKit({ React: miniZh.R });
  const { SubagentWorkspaceView: NativeEmptyZh } = createWorkspaceView({
    UI: UIZh, Widgets, store: emptyStore, adapter: { currentConversationId: () => '' }
  });
  const nativeEmptyZh = visibleText(miniZh.expand(miniZh.R.createElement(NativeEmptyZh, { mode: 'fullscreen' })));
  assert.match(nativeEmptyZh, /在主对话里说「让子代理只读看看这个项目」即可/);

  // 2. Full session with quota cooldown, queued follow-ups, and worktree
  const session = {
    sessionId: 'sess_en_1',
    backendSessionId: 'native_sess_1',
    title: 'Inspect API routes',
    backend: 'codex',
    model: 'gpt-5.4',
    effort: 'medium',
    permission: 'workspace-exec',
    cwd: '/Users/dev/project',
    status: 'active',
    latestRunId: 'run_1',
    latestRunStatus: 'paused_quota',
    turnCount: 1,
    updatedAt: Date.now() - 60_000,
    worktreePath: '/tmp/wt-1',
    worktreeStatus: 'ready'
  };
  const run1 = {
    runId: 'run_1',
    turn: 1,
    backend: 'codex',
    model: 'gpt-5.4',
    effort: 'medium',
    permission: 'workspace-exec',
    status: 'paused_quota',
    errorCode: 'quota-exceeded',
    prompt: 'Inspect the routes',
    finalText: 'Checked the first two handlers.',
    startedAt: Date.now() - 120_000,
    endedAt: Date.now() - 60_000,
    usage: {
      inputTokens: 1200,
      cacheReadTokens: 800,
      cacheCreateTokens: 200,
      outputTokens: 450,
      totalTokens: 2650,
      contextWindowUsed: 2000,
      contextWindowMax: 200000,
      autoCompactTrigger: 160000,
      costUsd: 0.012
    }
  };
  const store = makeStore({
    session,
    runs: [run1],
    queuedFollowUps: [
      { itemId: 'q1', revision: 1, text: 'Check middleware next', mode: 'queue' },
      { itemId: 'q2', revision: 2, text: 'Retry this check', error: { code: 'stopped-by-user', message: 'Stopped' } }
    ],
    backendHealth: {
      codex: { state: 'cooldown', cooldownUntil: Date.now() + 1800_000, resetLabel: '明天 13:30' }
    }
  });
  const miniWs = createMiniReact();
  const UIWs = createUiKit({ React: miniWs.R });
  const WidgetsWs = {
    NativeMarkdownView: ({ markdown }) => miniWs.R.createElement('pre', null, markdown),
    StatusIcon: ({ status }) => miniWs.R.createElement('span', { 'data-status-icon': status }),
    SubagentContextRing: () => miniWs.R.createElement('span', { 'data-ring': '1' }),
    SubagentSpeedDial: () => miniWs.R.createElement('span', { 'data-speed': '1' })
  };
  const { SubagentWorkspaceView } = createWorkspaceView({
    UI: UIWs, Widgets: WidgetsWs, store, adapter: { web: true, currentConversationId: () => '' }
  });

  // UnifiedModelPicker (src/ui/shared/unified-model-picker.mjs) is outside this task's 12 files.
  const stripExternalPicker = str => str.replaceAll('后端、模型和推理强度', '').replaceAll('· 中', '');

  setUiPreference('en');
  const enText = visibleText(miniWs.expand(miniWs.R.createElement(SubagentWorkspaceView, { initialSessionId: 'sess_en_1', mode: 'fullscreen' })));
  assert.match(enText, /Inspect API routes/);
  assert.match(enText, /Codex quota reached/);
  assert.match(enText, /Resumes tomorrow 13:30/i);
  assert.match(enText, /Queued follow-ups/);
  assert.doesNotMatch(stripExternalPicker(enText), /\p{Script=Han}/u);

  // 3. Chinese user session title '确认归档' MUST NOT be translated in English UI
  session.title = '确认归档';
  const mixedText = visibleText(miniWs.expand(miniWs.R.createElement(SubagentWorkspaceView, { initialSessionId: 'sess_en_1', mode: 'fullscreen' })));
  assert.ok(mixedText.includes('确认归档'), 'Chinese user title must remain verbatim in en locale');
  assert.doesNotMatch(stripExternalPicker(mixedText).replaceAll('确认归档', ''), /\p{Script=Han}/u);
});

test('blocker-question-card translates chrome in English while keeping model questions and options intact', ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  const UI = createUiKit({ React });
  const BlockerQuestionCard = createBlockerQuestionCard(UI);

  const enBlocker = {
    questionId: 'q_en',
    questions: [
      {
        id: 'q1',
        question: 'Which approach should we take?',
        multiSelect: true,
        options: [
          { label: 'Option A', description: 'Faster rollout' },
          { label: 'Option B', description: 'Stricter validation' }
        ]
      }
    ],
    requestedImages: ['/tmp/screen.png']
  };

  setUiPreference('en');
  const enHtml = renderToStaticMarkup(h(BlockerQuestionCard, {
    sessionId: 's1', runId: 'r1', blocker: enBlocker, sending: false, sendPrompt: async () => true
  }));
  assert.match(enHtml, /Waiting for your reply/);
  assert.match(enHtml, /Send reply/);
  assert.match(enHtml, /Use the message box/);
  assert.match(enHtml, /multiple choice/);
  assert.doesNotMatch(enHtml, /\p{Script=Han}/u);

  // Model question/option containing '取消' must stay verbatim in English UI
  const zhModelBlocker = {
    questionId: 'q_zh',
    questions: [
      {
        id: 'q1',
        question: '请确认下一步操作',
        multiple: false,
        options: [
          { label: '取消', description: '保留当前状态' },
          { label: '确认归档', description: '立即归档' }
        ]
      }
    ]
  };
  const mixedHtml = renderToStaticMarkup(h(BlockerQuestionCard, {
    sessionId: 's1', runId: 'r1', blocker: zhModelBlocker, sending: false, sendPrompt: async () => true
  }));
  assert.match(mixedHtml, /Waiting for your reply/);
  assert.match(mixedHtml, /Send reply/);
  assert.ok(mixedHtml.includes('请确认下一步操作'));
  assert.ok(mixedHtml.includes('取消'));
  assert.ok(mixedHtml.includes('保留当前状态'));
  assert.ok(mixedHtml.includes('确认归档'));
  assert.ok(mixedHtml.includes('立即归档'));

  setUiPreference('zh-CN');
  const zhHtml = renderToStaticMarkup(h(BlockerQuestionCard, {
    sessionId: 's1', runId: 'r1', blocker: zhModelBlocker, sending: false, sendPrompt: async () => true
  }));
  assert.match(zhHtml, /等待你答复/);
  assert.match(zhHtml, /发送答复/);
  assert.match(zhHtml, /改用输入框/);
});

test('workspace-composer popovers, permission strip-before-translate, and header diagnostics translate cleanly', ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React: R });
  const Widgets = {
    NativeMarkdownView: ({ markdown }) => R.createElement('pre', null, markdown),
    StatusIcon: ({ status }) => R.createElement('span', { 'data-status-icon': status }),
    SubagentContextRing: () => R.createElement('span', null),
    SubagentSpeedDial: () => R.createElement('span', null)
  };
  const session = {
    sessionId: 's_diag',
    title: 'Diagnostics check',
    backend: 'codex',
    model: 'gpt-5.4',
    permission: 'workspace-exec',
    cwd: '/tmp/repo',
    status: 'active',
    latestRunId: 'r_diag',
    latestRunStatus: 'completed',
    turnCount: 2,
    forkedFrom: { sessionId: 's_parent', title: 'Parent task' }
  };
  const runs = [
    {
      runId: 'r_1', turn: 1, backend: 'codex', status: 'completed', permission: 'workspace-exec',
      usage: { inputTokens: 1000, cacheReadTokens: 900, outputTokens: 200, totalTokens: 2100 },
      endedAt: Date.now() - 120_000
    },
    {
      runId: 'r_diag', turn: 2, backend: 'codex', status: 'completed', permission: 'workspace-exec',
      usage: { inputTokens: 1000, cacheReadTokens: 100, outputTokens: 200, totalTokens: 1300 },
      endedAt: Date.now() - 60_000
    }
  ];
  const store = makeStore({ session, runs });
  const LiveElapsed = () => R.createElement('span', null, '12s');

  setUiPreference('en');
  const { preparePopovers, renderComposer } = createWorkspaceComposer({
    UI, Widgets, store, adapter: {}, LiveElapsed, renderError: () => null
  });
  const view = {
    selectedId: 's_diag', session, latestRun: runs[1], currentPermission: 'workspace-exec',
    isDocked: false, isRunning: false, isReadOnlyNative: false, sending: false, composerDisabledReason: ''
  };
  const usageSummary = {
    cwPct: 72, warningPct: 72, cwUsed: 144000, effMax: 200000, cwCompact: 160000,
    compactSource: 'configured', tickPct: 80, compactCount: 2,
    inputTokens: 2000, cacheCreate: 150, cacheRead: 1000, cachePct: 33, outputTokens: 400,
    totalTokens: 3550, costUsd: 0.02, effectiveTps: 42.5, latestTps: 42.5, completedMs: 12000, totalMs: 12000,
    windowSource: 'reported'
  };
  const popovers = preparePopovers({ view, runs, usageSummary, ttlTick: 0, speedOpen: true, contextHandoff: { open: () => {} } });
  const composerTree = expand(renderComposer({
    view, route: null, transfer: null, preview: null, forkConfirm: null,
    scroll: { stickToBottom: false, unseenCount: 3, stickRef: { current: false }, setStickToBottom: () => {}, setUnseenCount: () => {}, scrollRef: { current: null } },
    quota: {
      supportsClearCooldown: true, sessionBackendHealth: null, isSessionQuotaFailed: false, isQuotaCooldown: false,
      quotaResetLabel: '', nativeSid: 'native-1', sessionFp: {}, wasBlockedBeforeStart: false, canResumeAfterQuota: true
    },
    resumeAfterQuota: () => {}, handoff: null, selectSession: () => {}, contextHandoff: null, blocker: null,
    fillReply: () => {}, onAnswerChange: () => {}, usageSummary,
    wakeParent: { showWakeParent: true, effectiveWakeParent: true, toggleWakeParent: () => {} },
    input: { inputRef: { current: null }, draft: '', updateDraft: () => {}, quotes: [], updateQuotes: () => {} },
    notices: { wsNotice: '', setWsNotice: () => {}, dismissNotice: () => {}, actionError: null, setActionError: () => {} },
    queue: {
      queueItems: [{ itemId: 'q1', revision: 1, text: 'Next step' }], daemonQueue: null, localQueue: null,
      queueTarget: () => ({}), supportsQueueUpdate: true, canEnqueueFollowUp: true, supportsSteer: true,
      queueEdit: null, setQueueEdit: () => {}, cancellingQueue: false, saveQueueEdit: () => {}, retryFollowUp: () => {}, cancelFollowUp: () => {}
    },
    actions: { sendPrompt: () => {}, steerPrompt: () => {}, handleAbort: () => {}, aborting: false, stopArmed: false, latestRunId: 'r_diag' },
    permission: { savedPermission: 'workspace-exec', effectivePermission: 'workspace-exec', permCeiling: 'full-access', permOverridden: false },
    popovers,
    controls: { ctxOpen: true, setCtxOpen: () => {}, speedOpen: true, setSpeedOpen: () => {}, permOpen: true, setPermOpen: () => {}, permTriggerRef: { current: null }, setPendingPermBySession: () => {} }
  }));

  const composerText = textOf(composerTree) + findAll(composerTree, n => Boolean(n?.props))
    .map(n => [n.props.title, n.props['aria-label'], n.props.placeholder].filter(Boolean).join(' ')).join(' ');
  assert.match(composerText, /Compacted 2 times/);
  assert.match(composerText, /Read and write files in the workspace without running commands\./);
  assert.match(composerText, /Codex doesn’t support this permission mode/);
  assert.match(composerText, /3 new updates/);
  assert.doesNotMatch(composerText, /\p{Script=Han}/u);

  // Header & diagnostics panel
  const { getSessionLabels, prepareHeader } = createWorkspaceHeader({ UI, Widgets, store, adapter: {}, LiveElapsed });
  const labels = getSessionLabels({ session, summaryRow: session, effectiveStatus: 'completed' });
  const { renderHeader, renderSummary, renderDiagnostics } = prepareHeader({
    view, scroll: { stickRef: { current: true }, setStickToBottom: () => {}, setUnseenCount: () => {} },
    effectiveStatus: 'completed', labels, resumeCwd: '/tmp/repo', usageSummary,
    copyText: () => {}, copiedKey: '', nativeTab: false,
    menu: { moreRef: { current: null }, moreBtnRef: { current: null }, moreOpen: false, setMoreOpen: () => {}, moreArchiveArmed: false, setMoreArchiveArmed: () => {}, dockedSwitchSessions: [] },
    worktree: { hasWorktree: true, wtView: false, setWtView: () => {}, wtStatus: 'ready', wtOwner: null, wtLanding: null, renderWorktreeButton: () => null },
    diagnostics: { diagOpen: true, setDiagOpen: () => {}, diagTick: 0 },
    fork: { forkDisabledReason: '', forkArmed: false, handleFork: () => {} },
    archive: { archived: false, archiving: false, archiveArmed: false, archiveKey: 'a', isCancelUnconfirmed: false, setArmedAction: () => {}, handleArchiveToggle: () => {} }
  });
  const headerTree = expand(R.createElement('div', null, renderHeader(), renderSummary(), renderDiagnostics()));
  const headerText = textOf(headerTree) + findAll(headerTree, n => Boolean(n?.props))
    .map(n => [n.props.title, n.props['aria-label']].filter(Boolean).join(' ')).join(' ');
  assert.match(headerText, /Diagnostics/);
  assert.match(headerText, /Copy redacted diagnostics/);
  assert.doesNotMatch(headerText, /\p{Script=Han}/u);

  // Helpers & stream & queueItemState
  const diag = buildRunDiagnostics({ session, summaryRow: session, latestRun: runs[1], settings: store.state.settings, status: store.state.status });
  assert.doesNotMatch(diag.redactedText, /\p{Script=Han}/u);
  assert.doesNotMatch(describeHistoryStatus(session).label, /\p{Script=Han}/u);
  const runningSession = { ...session, latestRunStatus: 'running', status: 'running' };
  const runningRun = { ...runs[1], status: 'running' };
  const live = describeLiveStatus({ currentEvents: [{ itemId: 'status_line', payload: { phase: 'compacting' } }], latestEvents: [], summaryRow: runningSession, session: runningSession, latestRun: runningRun, isRunning: true });
  assert.equal(live.liveStatusLine, 'Compacting context…');
  assert.equal(queueItemState({ error: { code: 'stopped-by-user' } }, 0).label, 'Paused');
});

test('quota-resume translates user-facing errors while keeping model prompt literal', ctx => {
  ctx.after(() => setUiPreference('zh-CN'));
  setUiPreference('en');
  const req = quotaResumeRequest(
    { sessionId: 's1', backend: 'codex', backendSessionId: 'native-1', cwd: '/tmp/repo' },
    { runId: 'r1', permission: 'read-only' }
  );
  assert.equal(req.method, 'runs.start');
  assert.equal(req.params.prompt, '继续');

  assert.throws(() => intactQuotaPrompt({ truncated: true }), err => {
    assert.doesNotMatch(err.message, /\p{Script=Han}/u);
    return true;
  });

  setUiPreference('zh-CN');
  assert.throws(() => intactQuotaPrompt({ truncated: true }), {
    message: '原始任务已被截断，已停止自动重派并保留草稿，请从原宿主重新派发完整任务。'
  });
});

test('embedded 300px failures and wide workbench failures point to their actual header controls', ctx => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'innerWidth');
  ctx.after(() => {
    if (original) Object.defineProperty(globalThis, 'innerWidth', original);
    else delete globalThis.innerWidth;
    setUiPreference('zh-CN');
  });
  setUiPreference('en');
  const session = { sessionId: 's', backend: 'codex', latestRunId: 'r', latestRunStatus: 'failed', status: 'failed', title: 'Task' };
  const runs = [{ runId: 'r', turn: 1, status: 'failed', backend: 'codex', errorCode: 'backend-error' }];
  for (const [width, embedded] of [[300, true], [1200, false]]) {
    globalThis.innerWidth = width;
    const { R, expand } = createMiniReact();
    const store = makeStore({ session, runs });
    const findByTestId = (tree, id) => findAll(tree, n => n.props?.['data-testid'] === id)[0];
    const { SubagentWorkspaceView } = createWorkspaceView({
      UI: createUiKit({ React: R }), Widgets: {}, store,
      adapter: { web: true, embedded, currentConversationId: () => '' }
    });
    const tree = expand(R.createElement(SubagentWorkspaceView, { initialSessionId: 's', mode: 'fullscreen' }));
    assert.ok(findByTestId(tree, embedded ? 'agysub-ws-more' : 'agysub-ws-diagnostics-toggle'));
    assert.match(textOf(findByTestId(tree, 'agysub-failure-next')), embedded ? /Diagnostics.*…/ : /Diagnostics.*top right/);
  }
});

test('blank fork preview and retry use the original request after switching language and reloading', async ctx => {
  const storage = new Map();
  globalThis.sessionStorage = { getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k) };
  ctx.after(() => { delete globalThis.sessionStorage; setUiPreference('zh-CN'); });
  const requests = [];
  async function fork(language, sessionId) {
    setUiPreference(language);
    const { R, expand } = createMiniReact();
    const session = { sessionId, backendSessionId: 'thread', backend: 'codex', latestRunId: 'r', status: 'idle', latestRunStatus: 'completed' };
    const store = makeStore({ session, runs: [{ runId: 'r', turn: 1, backend: 'codex', status: 'completed', permission: 'read-only' }] });
    store.request = async (method, params) => { requests.push({ method, params }); throw Error('lost ACK'); };
    const { SubagentWorkspaceView } = createWorkspaceView({
      UI: createUiKit({ React: R }), Widgets: {}, store, adapter: { web: true, currentConversationId: () => '' }
    });
    const view = () => expand(R.createElement(SubagentWorkspaceView, { initialSessionId: sessionId, mode: 'fullscreen' }));
    findAll(view(), n => n.props?.['aria-label'] === (language === 'en' ? 'Fork' : '分叉'))[0].props.onClick();
    const preview = () => findAll(view(), n => n.props?.className === 'asub-route-note')[0];
    await assertEventually(() => preview());
    const note = preview();
    await findAll(note, n => n.type === 'button')[0].props.onClick();
    assert.ok(textOf(note).includes(requests.at(-1).params.prompt.split('。')[0]));
    return view;
  }
  const view = await fork('zh-CN', 's');
  await fork('en', 's');
  assert.equal(requests[0].method, 'runs.fork');
  assert.ok(requests[0].params.idempotencyKey);
  assert.deepEqual(requests[1], requests[0]);
  assert.doesNotMatch(textOf(view()), /结果未确认/);
  await fork('en', 'other');
  assert.doesNotMatch(requests[2].params.prompt, /\p{Script=Han}/u);
  assert.notEqual(requests[2].params.idempotencyKey, requests[0].params.idempotencyKey);
  assert.ok(!JSON.stringify([...storage]).includes(requests[0].params.prompt));
});

async function assertEventually(check) {
  for (let i = 0; i < 50 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.ok(check());
}

test('English blocker reply uses localized framing and verbatim selections and notes', async ctx => {
  setUiPreference('en');
  ctx.after(() => setUiPreference('zh-CN'));
  const { R, expand, flushEffects, unmount } = createMiniReact();
  ctx.after(unmount);
  const Card = createBlockerQuestionCard(createUiKit({ React: R }));
  const blocker = { questions: [{ id: 'q', question: 'Which?', multiSelect: true, allowCustom: true,
    options: [{ id: 'a', label: '取消' }, { id: 'b', label: 'B' }] }] };
  let sent;
  const render = () => {
    const tree = expand(R.createElement(Card, { blocker, sessionId: 'q', runId: 'r', sendPrompt: text => { sent = text; return true; } }));
    flushEffects();
    return tree;
  };
  for (const value of ['a', 'b']) findAll(render(), n => n.props?.value === value)[0].props.onChange({ target: { checked: true } });
  findAll(render(), n => n.props?.type === 'text')[0].props.onChange({ target: { value: '确认归档' } });
  await render().props.onSubmit({ preventDefault() {} });
  assert.match(sent, /answers.*\n1\. Which\?\nSelected: 取消, B\nAdditional notes: 确认归档/i);
});
