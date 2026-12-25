import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets, isArchived } from '../src/ui/native/shared.mjs';
import { createWorkspaceView, sameTurnProps } from '../src/ui/native/components/workspace.mjs';
import { turnRecoveryKind } from '../src/ui/native/components/workspace-turn.mjs';
import { groupHistory } from '../src/ui/native/components/workspace-sidebar.mjs';
import { createBlockerQuestionCard } from '../src/ui/native/components/blocker-question-card.mjs';
import { createWorktreeInspector, landingSentence, ownedWorktreeState } from '../src/ui/native/components/worktree-inspector.mjs';
import { isTraceToolError as isTraceToolErrorFromTrace } from '../src/ui/native/activity-trace.mjs';
import { BACKEND_FULL_LABEL, isTraceToolError, resolveStepDisplay } from '../src/ui/shared/status-meta.mjs';
import { BACKEND_LABELS, backendProfile, initialPermission } from '../src/ui/web/dispatch-form.mjs';
import { createNewRunDialog } from '../src/ui/shared/new-run-dialog.mjs';
import { renderSafeMarkdown } from '../src/ui/shared/safe-markdown.mjs';
import { startEventStream } from '../src/ui/shared/api.mjs';
import { createMiniReact, findAll, findByTestId as byId, textOf } from './gemini-settings-harness.mjs';

const buttons = tree => findAll(tree, n => n.type === 'button');
const button = (tree, label) => buttons(tree).find(n => textOf(n) === label);
const byClass = (tree, cls) => findAll(tree, n => n.props?.className?.split(' ').includes(cls));

function replaceGlobal(t, key, value) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  t.after(() => {
    if (prev) Object.defineProperty(globalThis, key, prev);
    else delete globalThis[key];
  });
}

function makeFakeDoc() {
  function makeEl(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '',
      style: {},
      children: [],
      listeners: {},
      _text: '',
      appendChild(child) { this.children.push(child); return child; },
      append(...nodes) { for (const n of nodes) this.children.push(n); },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      get textContent() {
        return this._text + this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join('');
      },
      set textContent(v) { this._text = String(v); this.children = []; }
    };
    return el;
  }
  return {
    createElement: tag => makeEl(tag),
    createTextNode: txt => ({ nodeType: 3, textContent: String(txt) })
  };
}

function walkFakeDom(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const c of node.children || []) walkFakeDom(c, pred, out);
  return out;
}

function setupWorkspace(t, { sessions = [], details = {}, settings = null, status = null, adapter = {}, extraProps = {} } = {}) {
  const harness = createMiniReact();
  const UI = createUiKit({ React: harness.R });
  const Widgets = createSharedWidgets(UI);
  const store = createRpcStore();
  t.after(() => store.dispose());
  const calls = [];
  const drafts = [];
  store.state.sessions = sessions;
  store.state.settings = settings;
  store.state.status = status || { backendHealth: {}, supportedMethods: ['runs.queue.update', 'runs.steer', 'backend.clearCooldown'] };
  for (const [sid, detail] of Object.entries(details)) {
    store.state.details.set(sid, detail);
  }
  store.request = async (method, params) => {
    calls.push([method, params]);
    return { ok: true };
  };
  store.refreshSessions = async () => ({ sessions: store.state.sessions });
  store.loadSessionDetail = async sid => store.state.details.get(sid) || null;
  store.loadRunEvents = async () => [];
  store.loadSettings = async () => store.state.settings;
  store.updateQueuedFollowUp = async (sid, itemId, prompt) => {
    calls.push(['updateQueuedFollowUp', { sid, itemId, prompt }]);
    return { ok: true };
  };
  store.steerFollowUp = async (...args) => {
    calls.push(['steerFollowUp', args]);
    return { ok: true };
  };
  const { SubagentWorkspaceView } = createWorkspaceView({
    UI, Widgets, store,
    adapter: { currentConversationId: () => 'conv-1', ...adapter }
  });
  const initialSessionId = sessions[0]?.sessionId || '';
  const render = (overrides = {}) => harness.expand(harness.R.createElement(SubagentWorkspaceView, {
    mode: 'fullscreen',
    initialSessionId,
    sessionId: initialSessionId,
    onOpenNewRunDraft: d => drafts.push(d),
    ...extraProps,
    ...overrides
  }));
  return { harness, UI, Widgets, store, calls, drafts, render };
}

test('1. turnRecoveryKind docked fallback, stepped elevate & ceiling check, dockedSwitchSessions', async t => {
  const run = { runId: 'r1', status: 'failed', errorCode: 'permission-denied', errorMessage: 'write-denied' };
  assert.equal(turnRecoveryKind(run, 'read-only', true), 'elevate');
  assert.equal(turnRecoveryKind(run, 'read-only', false), 'fill');
  assert.equal(turnRecoveryKind(run, 'workspace-exec', false), 'fill');
  assert.equal(turnRecoveryKind(run, 'full-access', false), 'fill');

  // Stepped elevate: read-only -> workspace-exec -> full-access, and blocked when ceiling === workspace-exec
  const settings = createDefaultSettings();
  settings.global.permissionCeiling = 'full-access';
  settings.platforms.codex.permissionCeiling = 'workspace-exec';
  const session = {
    sessionId: 's1', title: 'S1', status: 'failed', latestRunId: 'r1', backend: 'codex',
    cwd: '/repo', model: 'm1', effort: 'high', permission: 'workspace-exec', hostKind: 'antigravity', conversationId: 'conv-1'
  };
  const { render, drafts } = setupWorkspace(t, {
    sessions: [session],
    settings,
    details: {
      s1: {
        session,
        runs: [{ runId: 'r1', turn: 1, status: 'failed', permission: 'workspace-exec', prompt: 'fix bug', errorCode: 'permission-denied', errorMessage: 'sandbox blocked' }]
      }
    }
  });
  let tree = render();
  await button(tree, '提权重试（预填）').props.onClick();
  assert.equal(drafts.length, 0, 'blocked at ceiling should not silently prefill original permission');
  tree = render();
  assert.match(textOf(tree), /权限上限.*前往设置调高权限上限/);

  // Raising ceiling allows stepping workspace-exec -> full-access
  settings.platforms.codex.permissionCeiling = 'full-access';
  await button(render(), '提权重试（预填）').props.onClick();
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].permission, 'full-access');

  // dockedSwitchSessions excludes archived:true and includes waiting_approval from another conversation
  const dockedSessions = [
    { sessionId: 'cur', status: 'completed', backend: 'codex', conversationId: 'conv-1', title: 'Cur' },
    { sessionId: 'arch-flag', status: 'completed', archived: true, backend: 'codex', conversationId: 'conv-1', title: 'ArchFlag' },
    { sessionId: 'wait-app', status: 'idle', latestStatusPhase: 'waiting_approval', backend: 'gemini-desktop', conversationId: 'conv-2', title: 'WaitApp' }
  ];
  const docked = setupWorkspace(t, {
    sessions: dockedSessions,
    details: { cur: { session: dockedSessions[0], runs: [] } },
    extraProps: { mode: 'docked', initialSessionId: 'cur', sessionId: 'cur' }
  });
  const dTree = docked.render();
  byId(dTree, 'agysub-ws-more').props.onClick();
  const opened = docked.render();
  assert.equal(byId(opened, 'agysub-ws-more-switch-arch-flag'), null, 'archived:true excluded via isArchived');
  assert.ok(byId(opened, 'agysub-ws-more-switch-wait-app'), 'waiting_approval session included in docked switch menu');
  assert.equal(isArchived({ archived: true, status: 'idle' }), true);
});

test('2. Multiline queue textarea & Composer P1/P2 polish', async t => {
  const session = {
    sessionId: 's1', title: 'Run', status: 'running', hasActiveRun: true, latestRunId: 'r1',
    backend: 'codex', cwd: '/repo', model: 'gpt-5', permission: 'read-only',
    backendSessionId: '' // no nativeSid -> cannot steer
  };
  const { render, store, calls } = setupWorkspace(t, {
    sessions: [session],
    details: {
      s1: {
        session,
        runs: [{ runId: 'r1', turn: 1, status: 'running', permission: 'read-only', promptSummary: 'go' }],
        queuedFollowUps: [{ itemId: 'q1', text: 'line1\nline2', revision: 1 }]
      }
    }
  });
  let tree = render();
  // Model pill carries data-backend
  const modelPill = byClass(tree, 'asub-model-pill').find(n => n.props['data-backend'] === 'codex');
  assert.ok(modelPill, 'composer model pill has data-backend');

  // Composer title reflects !canSteer
  const composerInput = byClass(tree, 'asub-input')[0];
  assert.match(composerInput.props.title, /当前不支持立即切入/);

  // Pressing Cmd+Enter when !canSteer shows visible notice
  let prevented = false;
  composerInput.props.onKeyDown({
    key: 'Enter', metaKey: true, preventDefault() { prevented = true; }
  });
  assert.ok(prevented);
  tree = render();
  assert.match(textOf(tree), /当前会话不支持立即切入/);

  // Enter queue inline edit -> textarea rows=2 className=asub-queue-textarea
  byId(tree, 'agysub-queue-edit').props.onClick();
  tree = render();
  const qInput = byId(tree, 'agysub-queue-input');
  assert.equal(qInput.type, 'textarea');
  assert.equal(qInput.props.rows, 2);
  assert.equal(qInput.props.className, 'asub-queue-textarea');

  // Plain Enter does NOT preventDefault or save
  let enterPrevented = false;
  qInput.props.onKeyDown({ key: 'Enter', preventDefault() { enterPrevented = true; } });
  assert.equal(enterPrevented, false);
  assert.equal(calls.filter(c => c[0] === 'updateQueuedFollowUp').length, 0);

  // Cmd+Enter saves
  let cmdEnterPrevented = false;
  let stopped = false;
  qInput.props.onKeyDown({
    key: 'Enter', metaKey: true,
    preventDefault() { cmdEnterPrevented = true; },
    stopPropagation() { stopped = true; }
  });
  assert.ok(cmdEnterPrevented && stopped);
  assert.equal(calls.filter(c => c[0] === 'updateQueuedFollowUp').length, 1);

  await Promise.resolve();
  await Promise.resolve();
  // Escape cancels and stops propagation
  byId(render(), 'agysub-queue-edit').props.onClick();
  let escPrevented = false, escStopped = false;
  byId(render(), 'agysub-queue-input').props.onKeyDown({
    key: 'Escape', preventDefault() { escPrevented = true; }, stopPropagation() { escStopped = true; }
  });
  assert.ok(escPrevented && escStopped);
  assert.equal(byId(render(), 'agysub-queue-input'), null);

  // Permission popover trigger disabled when adapter.readOnly
  const ro = setupWorkspace(t, {
    sessions: [session],
    details: { s1: { session, runs: [{ runId: 'r1', turn: 1, status: 'running', permission: 'read-only' }] } },
    adapter: { readOnly: true }
  });
  assert.equal(byId(ro.render(), 'agysub-perm-trigger').props.disabled, true);

  // actionError close button dismisses error without hiding queue item error
  store.state.details.get('s1').queuedFollowUps = [{ itemId: 'q1', text: 'x', error: { message: '队列项错误详情' } }];
  const closeable = setupWorkspace(t, {
    sessions: [{ ...session, status: 'failed', hasActiveRun: false }],
    details: {
      s1: {
        session: { ...session, status: 'failed', hasActiveRun: false },
        runs: [{ runId: 'r1', turn: 1, status: 'failed', permission: 'workspace-exec', prompt: 'p', errorCode: 'permission-denied' }],
        queuedFollowUps: [{ itemId: 'q1', text: 'x', error: { message: '队列项错误详情' } }]
      }
    },
    settings: (() => { const s = createDefaultSettings(); s.platforms.codex.permissionCeiling = 'workspace-exec'; return s; })()
  });
  await button(closeable.render(), '提权重试（预填）').props.onClick();
  const errTree = closeable.render();
  assert.match(textOf(errTree), /权限上限/);
  assert.match(textOf(errTree), /队列项错误详情/);
  const closeBtn = byId(errTree, 'agysub-action-error-close');
  assert.ok(closeBtn, 'actionError renders close button');
  closeBtn.props.onClick();
  const afterClose = closeable.render();
  assert.doesNotMatch(textOf(afterClose), /权限上限/);
  assert.match(textOf(afterClose), /队列项错误详情/);
});

test('3. NewRunDialog & dispatch-form: initialPermission, lockPermission downgrade, effort hint, noValidate & backend labels', async t => {
  assert.deepEqual(BACKEND_LABELS, BACKEND_FULL_LABEL);
  const settings = createDefaultSettings();
  settings.platforms.claude.defaultPermission = 'workspace-write';
  assert.equal(initialPermission(backendProfile(settings, 'claude')), 'workspace-write');
  assert.equal(initialPermission(backendProfile(settings, 'claude'), 'read-only'), 'read-only');
  assert.equal(initialPermission(backendProfile(settings, 'codex'), 'workspace-write'), 'read-only');
  assert.equal(initialPermission(backendProfile(null, 'claude')), 'read-only');

  const harness = createMiniReact();
  const store = createRpcStore();
  t.after(() => store.dispose());
  store.state.settings = settings;
  store.state.status = { backendHealth: {} };
  const NewRunDialog = createNewRunDialog({ React: harness.R });

  // lockPermission with workspace-write -> switch to codex unlocks select and shows downgrade notice
  const renderDialog = (props = {}) => {
    const out = harness.expand(harness.R.createElement(NewRunDialog, {
      store,
      draft: { backend: 'claude', permission: 'workspace-write', lockPermission: true, cwd: '', prompt: '' },
      onClose: () => {},
      ...props
    }));
    harness.flushEffects();
    return out;
  };
  let tree = renderDialog();
  const form = findAll(tree, n => n.type === 'form')[0];
  assert.equal(form.props.noValidate, true);

  // Switch backend to codex (which does not support workspace-write)
  const backendSel = findAll(tree, n => n.type === 'select' && n.props.name === 'backend')[0];
  backendSel.props.onChange({ target: { value: 'codex' } });
  tree = renderDialog();
  const permSel = findAll(tree, n => n.type === 'select' && n.props.name === 'permission')[0];
  assert.equal(permSel.props.disabled, false, 'permission select unlocks on downgrade');
  assert.ok(byId(tree, 'agysub-lock-perm-downgrade'), 'downgrade notice rendered');

  // Switch to gemini-desktop -> effortOptions empty -> shows asub-form-hint
  findAll(tree, n => n.type === 'select' && n.props.name === 'backend')[0].props.onChange({ target: { value: 'gemini-desktop' } });
  tree = renderDialog();
  assert.ok(byId(tree, 'agysub-effort-unsupported-hint'), 'effort unsupported hint shown');

  // Submit with empty cwd focuses cwd input
  let cwdFocused = 0;
  const cwdInput = findAll(tree, n => n.type === 'input' && n.props.name === 'cwd')[0];
  cwdInput.props.ref.current = { focus() { cwdFocused++; } };
  await findAll(tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
  assert.equal(cwdFocused, 1);
});

test('4. Unified isTraceToolError & resolveStepDisplay', () => {
  assert.strictEqual(isTraceToolError, isTraceToolErrorFromTrace);
  for (const ev of [
    { type: 'tool_end', status: 'done', payload: { name: 'run_shell', exitCode: 1 } },
    { type: 'tool_end', status: 'done', payload: { name: 'fs_read', ok: false } },
    { type: 'tool_end', status: 'done', payload: { name: 'run_shell', status: 'timeout' } },
    { type: 'tool_end', status: 'done', payload: { name: 'fs_write', status: 'denied' } }
  ]) {
    assert.equal(isTraceToolError(ev), true);
    const disp = resolveStepDisplay(ev);
    assert.equal(disp.badgeCls, 'pill-err');
    assert.equal(disp.badgeText, '异常');
  }
  const neutral = { type: 'tool_end', status: 'done', payload: { name: 'fs_search', exitCode: 1, classification: { displayState: 'neutral', displayLabel: '无匹配' } } };
  assert.equal(isTraceToolError(neutral), false);
  assert.equal(resolveStepDisplay(neutral).badgeCls, 'pill-muted');
});

test('5a. Completed history cooldown banner noise reduction', t => {
  const completedSession = {
    sessionId: 'done-1', title: 'Done', status: 'completed', latestRunStatus: 'completed',
    latestRunId: 'r1', backend: 'codex', cwd: '/repo', permission: 'read-only'
  };
  const { render } = setupWorkspace(t, {
    sessions: [completedSession],
    status: { backendHealth: { codex: { state: 'cooldown', resetLabel: '18:00' } }, supportedMethods: ['backend.clearCooldown'] },
    details: { 'done-1': { session: completedSession, runs: [{ runId: 'r1', turn: 1, status: 'completed', finalText: 'ok' }] } }
  });
  const tree = render();
  assert.equal(byId(tree, 'agysub-quota-banner'), null, 'completed history session hides loud warning banner');
  assert.ok(byId(tree, 'agysub-quota-subtle'), 'completed history session shows subtle single-line status');
});

test('5b. WorktreeInspector: snapshot commit input hidden, blockedCommon title, ignoredFileCount > 0, conflict reloads', async t => {
  const harness = createMiniReact();
  const UI = createUiKit({ React: harness.R });
  const store = createRpcStore();
  t.after(() => store.dispose());
  let diffCalls = 0;
  let infoResp = {
    worktree: { status: 'active', base_mode: 'snapshot' },
    worktreeBase: 'snapshot',
    snapshotHash: 'abc1234',
    targetBranch: 'main',
    targetDirtyCount: 0,
    activeRunInSession: true,
    ignoredFiles: [],
    ignoredFileCount: 3,
    files: [{ path: 'a.js', status: 'M' }],
    diffText: 'diff --git a/a.js b/a.js\n@@ -1 +1 @@\n-a\n+b'
  };
  store.request = async (method) => {
    if (method === 'worktree.inspect') { diffCalls++; return infoResp; }
    if (method === 'worktree.merge' || method === 'worktree.apply') return { ok: false, outcome: 'conflict', error: 'merge conflict', conflictFiles: ['a.js'] };
    return { ok: true };
  };
  const { WorktreeInspector } = createWorktreeInspector({ UI, store });
  const renderWt = () => {
    const out = harness.expand(harness.R.createElement(WorktreeInspector, { sessionId: 's1', onClose: () => {} }));
    harness.flushEffects();
    return out;
  };
  renderWt();
  await new Promise(r => setTimeout(r, 10));
  let tree = renderWt();

  // ignoredFileCount > 0 shows warning even when ignoredFiles list is empty
  assert.ok(byId(tree, 'agysub-wt-ignored'));
  // isSnapshotBase hides commit message input
  assert.equal(byClass(tree, 'asub-wtv-commit').length, 0);
  // blockedCommon reason prioritized in Apply & Merge titles
  assert.match(byId(tree, 'agysub-wt-apply').props.title, /本会话仍在运行中/);
  assert.match(byId(tree, 'agysub-wt-merge').props.title, /本会话仍在运行中/);

  // Conflict branch calls load({ keepNotice: true })
  infoResp = { ...infoResp, activeRunInSession: false, worktreeBase: 'head', worktree: { status: 'active', base_mode: 'branch' } };
  const prevCalls = diffCalls;
  const refreshBtn = findAll(tree, n => n.type === 'button' && n.props['aria-label'] === '刷新快照')[0];
  await refreshBtn.props.onClick();
  tree = renderWt();
  byId(tree, 'agysub-wt-merge').props.onClick();
  tree = renderWt();
  await button(byId(tree, 'agysub-wt-confirm'), '确认合并').props.onClick();
  assert.ok(diffCalls >= prevCalls + 2, 'conflict branch triggers load({ keepNotice: true })');
});

test('with a main agent the worktree page only shows the changes, and acting by hand is one step away', async t => {
  const harness = createMiniReact(), store = createRpcStore();
  t.after(() => store.dispose());
  const at = new Date(2026, 11, 23, 14, 32).getTime(), sent = [], copied = [];
  const base = { worktree: { status: 'active', base_mode: 'head', snapshot_hash: 'h1' }, snapshotHash: 'h1', targetBranch: 'main', targetDirtyCount: 0,
    ignoredFiles: [], ignoredFileCount: 0, files: [{ path: 'a.js', status: 'M' }], diffText: 'diff --git a/a.js b/a.js\n@@ -1 +1 @@\n-a\n+b' };
  let info = base;
  store.request = async (method, params) => {
    if (method === 'worktree.inspect') return info;
    sent.push([method, params]);
    return { ok: true, outcome: 'applied' };
  };
  const { WorktreeInspector } = createWorktreeInspector({ UI: createUiKit({ React: harness.R }), store });
  const draw = (props = {}) => {
    const out = harness.expand(harness.R.createElement(WorktreeInspector, { sessionId: 's1', owner: 'Claude', title: '分页', onCopy: text => copied.push(text), ...props }));
    harness.flushEffects();
    return out;
  };
  const settle = () => new Promise(r => setTimeout(r, 10));
  const show = async (next, props) => {
    info = next;
    draw(props); await settle();
    await findAll(draw(props), n => n.type === 'button' && n.props['aria-label'] === '刷新快照')[0].props.onClick();
    return draw(props);
  };
  const text = (tree, id) => textOf(byId(tree, id));

  let tree = await show(base);
  assert.equal(text(tree, 'agysub-wt-state'), '等 Claude 合并');
  assert.match(text(tree, 'agysub-wt-say'), /你不用操作/);
  assert.ok(!byId(tree, 'agysub-wt-apply') && !byId(tree, 'agysub-wt-merge') && !byId(tree, 'agysub-wt-cleanup'));
  byId(tree, 'agysub-wt-manual').props.onClick();
  tree = draw();
  assert.ok(['apply', 'merge', 'cleanup'].every(id => byId(tree, `agysub-wt-${id}`)));
  assert.match(text(tree, 'agysub-wt-cleanup'), /丢弃这些改动.*不能恢复/);

  // Uncommitted work of the user is named before anything is applied beside it, and it rules a merge out.
  tree = await show({ ...base, targetDirtyCount: 2, targetApplyDirtyCount: 2 });
  assert.equal(byId(tree, 'agysub-wt-merge').props.disabled, true);
  assert.match(text(tree, 'agysub-wt-merge'), /要先提交/);
  byId(tree, 'agysub-wt-apply').props.onClick();
  tree = draw();
  assert.match(text(tree, 'agysub-wt-confirm'), /另外 2 个没提交的文件不会动/);
  await button(byId(tree, 'agysub-wt-confirm'), '应用').props.onClick();
  assert.equal(sent[0][1].allowDirtyNonOverlapping, true);

  tree = await show({ ...base, mergePreflight: { checked: true, clean: false, conflictFiles: ['a.js'] } });
  assert.equal(text(tree, 'agysub-wt-state'), '有冲突，需要你看');
  assert.match(text(tree, 'agysub-wt-file-chip'), /冲突/);
  byId(tree, 'agysub-wt-copy').props.onClick();
  assert.match(copied[0], /s1（分页）.*main.*a\.js/);

  const landing = { mode: 'merge', by: 'agent', at, branch: 'main', commit: '3f9c1ab' + '0'.repeat(33) };
  tree = await show({ ...base, cleaned: true, landing, worktree: { status: 'cleaned' } });
  assert.equal(text(tree, 'agysub-wt-state'), '已合并到 main');
  assert.match(text(tree, 'agysub-wt-say'), /Claude 在 .*14:32 合并，提交 3f9c1ab。临时文件夹已清理。/);
  assert.ok(byId(tree, 'agysub-wt-diff') && !byId(tree, 'agysub-wt-manual'));

  // Inside another app the page is read-only.
  store.hostScoped = true;
  tree = await show(base);
  assert.ok(!byId(tree, 'agysub-wt-manual'));

  assert.match(landingSentence(landing, 'Claude', new Date(2026, 11, 23, 20)), /^Claude 在 14:32 合并/);
  assert.match(landingSentence({ ...landing, by: 'user', mode: 'apply' }, 'Claude', new Date(2026, 11, 24)), /^你在 12 月 23 日 14:32 把改动放进/);
  const state = over => ownedWorktreeState({ owner: 'Codex', status: 'applied', files: 1, ...over }).label;
  assert.deepEqual([state(), state({ current: false }), state({ status: 'active', running: true }), state({ status: 'active', files: 0 })],
    ['已放进你的文件夹', '等 Codex 合并', '还在改', '没有改动']);
});

test('5c. Header: effort label prefers latestRun.effort, archive re-entrancy lock, docked switch deduplicated', async t => {
  let selectionChanges = 0;
  let archiveResolve;
  let archiveCalls = 0;
  const s1 = { sessionId: 's1', title: 'One', status: 'completed', backend: 'codex', effort: 'low', conversationId: 'conv-1' };
  const s2 = { sessionId: 's2', title: 'Two', status: 'completed', backend: 'claude', effort: 'high', conversationId: 'conv-1' };
  const { render, store } = setupWorkspace(t, {
    sessions: [s1, s2],
    details: {
      s1: { session: s1, runs: [{ runId: 'r1', turn: 1, status: 'completed', effort: 'xhigh', finalText: 'done' }] },
      s2: { session: s2, runs: [] }
    },
    extraProps: { onSelectionChange: () => { selectionChanges++; } }
  });
  store.request = async (method) => {
    if (method === 'sessions.archive') {
      archiveCalls++;
      return new Promise(r => { archiveResolve = () => r({ ok: true }); });
    }
    return { ok: true };
  };
  let tree = render();
  assert.equal(textOf(byClass(tree, 'asub-effort-chip')[0]), '超高');

  // Re-entrancy lock on archive button
  const archBtn = buttons(tree).find(b => b.props['aria-label'] === '归档会话');
  const p1 = archBtn.props.onClick();
  const midTree = render();
  const archBtnBusy = buttons(midTree).find(b => /归档中/.test(b.props['aria-label'] || ''));
  assert.equal(archBtnBusy.props.disabled, true);
  archBtnBusy.props.onClick();
  assert.equal(archiveCalls, 1, 'second click blocked while archiving');
  archiveResolve();
  await p1;

  // Docked switch menu does not call redundant onSelectionChange directly
  const docked = setupWorkspace(t, {
    sessions: [s1, s2],
    details: { s1: { session: s1, runs: [] }, s2: { session: s2, runs: [] } },
    extraProps: { mode: 'docked', onSelectionChange: () => { selectionChanges++; } }
  });
  selectionChanges = 0;
  byId(docked.render(), 'agysub-ws-more').props.onClick();
  byId(docked.render(), 'agysub-ws-more-switch-s2').props.onClick();
  assert.equal(selectionChanges, 0, 'docked switch menu does not redundantly invoke onSelectionChange inline');
});

test('5d. TurnView / Helpers / Markdown: copiedKey local memo, last text fallback, trace count/collapse, Markdown fixes', t => {
  // sameTurnProps ignores copiedKey belonging to another runId
  const baseProps = {
    run: { runId: 'r1', turn: 1, status: 'completed', finalText: 'hi' },
    copiedKey: '',
    events: []
  };
  assert.equal(sameTurnProps(baseProps, { ...baseProps, copiedKey: 'copy-r2' }), true);
  assert.equal(sameTurnProps(baseProps, { ...baseProps, copiedKey: 'pre-out-r2:t1' }), true);
  assert.equal(sameTurnProps(baseProps, { ...baseProps, copiedKey: 'copy-r1' }), false);
  assert.equal(sameTurnProps(baseProps, { ...baseProps, copiedKey: 'pre-out-r1:t1' }), false);

  // Reply copy & cross-review fall back to last text segment when run.finalText is empty
  const s1 = { sessionId: 's1', title: 'T', status: 'completed', backend: 'codex', cwd: '/repo', latestRunId: 'r1' };
  const { render, store } = setupWorkspace(t, {
    sessions: [s1],
    details: {
      s1: {
        session: s1,
        runs: [{ runId: 'r1', turn: 1, status: 'completed', finalText: '' }]
      }
    }
  });
  store.state.runEvents.set('r1', [{ seq: 1, type: 'text_delta', payload: { text: '来自流式末段的回复内容' } }]);
  const tree = render();
  assert.ok(byClass(tree, 'asub-turn-copy')[0], 'copy reply button rendered from last text segment');
  assert.ok(byId(tree, 'agysub-turn-cross-review'), 'cross-review button rendered from last text segment');

  // SafeMarkdown: ~~~ / 4-backtick fences, h1-h6, table escaped & backtick pipes, CJK newline join, onCopy
  replaceGlobal(t, 'document', makeFakeDoc());
  let copiedCode = '';
  const md = [
    '##### 五级标题',
    '###### 六级标题',
    '',
    '第一行中文',
    '第二行中文',
    '',
    '| Col1 | Col2 |',
    '| --- | --- |',
    '| `a | b` | foo \\| bar |',
    '',
    '~~~~md',
    '```js',
    'const x = 1;',
    '```',
    '~~~~'
  ].join('\n');
  const dom = renderSafeMarkdown(md, { onCopy: code => { copiedCode = code; return true; } });
  assert.equal(walkFakeDom(dom, n => n.tagName === 'H5')[0]?.textContent, '五级标题');
  assert.equal(walkFakeDom(dom, n => n.tagName === 'H6')[0]?.textContent, '六级标题');
  assert.equal(walkFakeDom(dom, n => n.tagName === 'P')[0]?.textContent, '第一行中文第二行中文');
  const tds = walkFakeDom(dom, n => n.tagName === 'TD').map(n => n.textContent);
  assert.deepEqual(tds, ['a | b', 'foo | bar']);
  const codeEl = walkFakeDom(dom, n => n.tagName === 'CODE' && n.textContent.includes('const x = 1;'))[0];
  assert.ok(codeEl, '4-tilde fence preserves inner 3-backtick fence');
  const copyBtn = walkFakeDom(dom, n => n.tagName === 'BUTTON' && n.textContent === '复制')[0];
  copyBtn.listeners.click[0]();
  assert.equal(copiedCode, '```js\nconst x = 1;\n```');
});

test('5e. Popover Escape IME, Blocker multi-question Enter, Sidebar priority & aria-label, SSE CRLF & backoff', async t => {
  // BlockerQuestionCard multi-question plain Enter moves focus instead of premature submit
  const harness = createMiniReact();
  const BlockerCard = createBlockerQuestionCard({ R: harness.R, h: harness.R.createElement });
  let submitted = 0;
  const blocker = {
    questionId: 'b1',
    questions: [
      { id: 'q1', question: '第一题', options: [{ id: 'a', label: 'A' }], allowCustom: true },
      { id: 'q2', question: '第二题', options: [{ id: 'b', label: 'B' }], allowCustom: true }
    ]
  };
  const tree = harness.expand(harness.R.createElement(BlockerCard, {
    blocker, sending: false, sendPrompt: async () => { submitted++; return true; }, fill: () => {}
  }));
  const textInputs = findAll(tree, n => n.type === 'input' && n.props.type === 'text');
  let q2Focused = 0;
  textInputs[0].props.ref({ focus() {} });
  textInputs[1].props.ref({ focus() { q2Focused++; } });
  let prevented = false;
  textInputs[0].props.onKeyDown({ key: 'Enter', target: { value: '答1' }, preventDefault() { prevented = true; } });
  assert.ok(prevented, 'plain Enter on unanswered multi-question prevents submit');
  assert.equal(q2Focused, 1, 'focus moved to next unanswered question');
  assert.equal(submitted, 0);

  // groupHistory prioritizes isInboxRunning before unattributed
  const grouped = groupHistory([
    { sessionId: 'u-run', status: 'running', hasActiveRun: true, conversationId: '', updatedAt: 2 },
    { sessionId: 'u-done', status: 'completed', conversationId: '', updatedAt: 1 }
  ], true);
  assert.deepEqual(grouped.activeSessions.map(s => s.sessionId), ['u-run']);
  assert.deepEqual(grouped.unattributedSessions.map(s => s.sessionId), ['u-done']);

  // Sidebar row aria-label includes idle warning badge text
  const staleSession = {
    sessionId: 'stale-1', title: 'StaleTask', status: 'running', hasActiveRun: true,
    latestRunId: 'r-stale', latestStartedAt: Date.now() - 10 * 60_000, backend: 'codex', conversationId: 'conv-1'
  };
  const ws = setupWorkspace(t, {
    sessions: [staleSession],
    details: { 'stale-1': { session: staleSession, runs: [] } }
  });
  const optBtn = findAll(ws.render(), n => n.type === 'button' && n.props.role === 'option')[0];
  assert.match(optBtn.props['aria-label'], /静默 10m/);

  // SSE \r\n normalization in startEventStream
  const encoder = new TextEncoder();
  const chunks = [
    encoder.encode('event: ready\r\ndata: {"ok":true}\r\n\r\n'),
    encoder.encode('event: batch\r\ndata: [{"type":"ping"}]\r\n\r\n')
  ];
  let idx = 0;
  const fakeWin = { location: { pathname: '/console', search: '', hash: '' } };
  fakeWin.parent = fakeWin;
  replaceGlobal(t, 'window', fakeWin);
  replaceGlobal(t, 'sessionStorage', { getItem: () => 'tok-1', setItem() {}, removeItem() {} });
  replaceGlobal(t, 'fetch', async () => ({
    ok: true,
    status: 200,
    body: {
      getReader() {
        return {
          async read() {
            if (idx < chunks.length) return { value: chunks[idx++], done: false };
            return { value: undefined, done: true };
          }
        };
      }
    }
  }));
  const got = { ready: null, batch: null };
  const stop = startEventStream({
    onReady: p => { got.ready = p; },
    onBatch: b => { got.batch = b; }
  });
  await new Promise(r => setTimeout(r, 20));
  stop();
  assert.deepEqual(got.ready, { ok: true });
  assert.deepEqual(got.batch, [{ type: 'ping' }]);

  // bindings.mjs fallback Popover Escape checks !e.isComposing and stops propagation
  const bindingsSrc = readFileSync(new URL('../src/ui/native/bindings.mjs', import.meta.url), 'utf8');
  assert.match(bindingsSrc, /if \(e\.isComposing \|\| e\.nativeEvent\?\.isComposing \|\| e\.keyCode === 229\) return;[\s\S]*if \(e\.key === 'Escape'\) \{[\s\S]*e\.preventDefault\(\);[\s\S]*e\.stopPropagation\?\.\(\);/);
});
