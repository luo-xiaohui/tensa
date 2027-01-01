import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setUiPreference } from '../src/i18n/ui.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createMiniReact, createStore, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';
import {
  createWorktreeInspector,
  landingSentence,
  ownedWorktreeState
} from '../src/ui/native/components/worktree-inspector.mjs';
import {
  inheritanceReason,
  renderWorkspaceHandoff
} from '../src/ui/native/components/workspace-handoff.mjs';
import {
  renderHandoffDialog,
  renderSummaryDialog
} from '../src/ui/native/components/handoff-dialog.mjs';
import { renderContextHandoff } from '../src/ui/native/components/context-handoff.mjs';
import { createIsolatedSlotsNotice } from '../src/ui/native/components/isolated-slots.mjs';
import { createStorageCleanupPanel } from '../src/ui/native/components/storage-cleanup-panel.mjs';
import {
  createVerificationResult,
  verificationNotice
} from '../src/ui/native/components/verification-result.mjs';
import { handoffParams, sourceDirectory } from '../src/shared/handoff-params.mjs';

const HAN = /\p{Script=Han}/u;
const UI = createUiKit({ React });

function stripHtml(html) {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function assertNoHan(text, label) {
  assert.equal(HAN.test(text), false, `${label} should not contain Han characters: ${text}`);
}

function collectVisibleText(tree) {
  const titles = findAll(tree, n => Boolean(n?.props)).map(n => n.props.title || n.props['aria-label'] || '').join(' ');
  return `${textOf(tree)} ${titles}`.trim();
}

test.afterEach(() => {
  setUiPreference('zh-CN');
});

test('WorktreeInspector helpers and standalone/owned/readonly/missing views render in English without Han leakage', async () => {
  setUiPreference('en');

  assert.match(inheritanceReason({ errorCode: 'handoff-worktree-unavailable' }, 'codex'), /original worktree is unavailable/);
  const ownedRunning = ownedWorktreeState({ owner: 'Claude', running: true, status: 'active' });
  assertNoHan(ownedRunning.label, 'ownedWorktreeState running');

  const ownedConflict = ownedWorktreeState({ owner: 'Claude', running: false, status: 'active', conflict: true });
  assertNoHan(ownedConflict.label, 'ownedWorktreeState conflict');

  const sentence = landingSentence({
    mode: 'merge',
    by: 'agent',
    commit: '3f9c1ab9999',
    at: Date.now() - 60_000
  }, 'Claude');
  assertNoHan(sentence, 'landingSentence');

  async function mountInspector(inspectFn, props = {}) {
    const { R, expand, flushEffects } = createMiniReact();
    const miniUI = createUiKit({ React: R });
    const store = {
      hostScoped: false,
      supportsMethod: () => true,
      request: async (method, params) => {
        if (method === 'worktree.inspect') return inspectFn(params);
        return { ok: true };
      },
      refreshSessions: async () => {},
      loadSessionDetail: async () => {}
    };
    const { WorktreeInspector } = createWorktreeInspector({ UI: miniUI, store });
    const render = () => expand(R.createElement(WorktreeInspector, {
      sessionId: 's-1',
      onBack: () => {},
      onCopy: () => {},
      ...props
    }));
    render();
    flushEffects();
    await new Promise(resolve => setImmediate(resolve));
    return { tree: render(), render };
  }

  // 1. Standalone view with files, overlap, ignored files, merge preflight conflict, and diff.
  const standalone = await mountInspector(async () => ({
    worktree: { status: 'active', branch_name: 'tensa/s-1' },
    snapshotHash: 'abcdef123456',
    cleanupHash: '123456abcdef',
    targetBranch: 'main',
    targetHead: 'deadbeef1234',
    targetRef: 'refs/heads/main',
    headDrifted: true,
    baseSha: 'cafe1234',
    targetDirtyCount: 1,
    targetApplyDirtyCount: 1,
    overlappingDirtyFiles: ['src/auth.mjs'],
    ignoredFiles: ['.env.local'],
    ignoredFileCount: 1,
    mergePreflight: { checked: true, clean: false, conflictFiles: ['src/auth.mjs'] },
    files: [{ path: 'src/auth.mjs', status: 'M' }],
    diffText: 'diff --git a/src/auth.mjs b/src/auth.mjs\n@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;\n',
    nextOffset: 100,
    totalChars: 200
  }));
  assertNoHan(collectVisibleText(standalone.tree), 'WorktreeInspector standalone');

  // Open cleanup confirmation card in standalone mode.
  findByTestId(standalone.tree, 'agysub-wt-cleanup').props.onClick();
  const confirmTree = standalone.render();
  assertNoHan(collectVisibleText(findByTestId(confirmTree, 'agysub-wt-confirm')), 'WorktreeInspector confirm');

  // 2. Owned conflict mode with Chinese user title "确认归档" and Chinese diff text "取消".
  const owned = await mountInspector(async () => ({
    worktree: { status: 'active', branch_name: 'tensa/s-2' },
    snapshotHash: 'abcdef123456',
    cleanupHash: '123456abcdef',
    targetBranch: 'main',
    targetHead: 'deadbeef1234',
    targetRef: 'refs/heads/main',
    mergePreflight: { checked: true, clean: false, conflictFiles: ['src/app.mjs'] },
    files: [{ path: 'src/app.mjs', status: 'M' }],
    diffText: 'diff --git a/src/app.mjs b/src/app.mjs\n@@ -1,1 +1,1 @@\n-const label = "取消";\n+const label = "确认归档";\n',
    nextOffset: null
  }), { sessionId: 's-2', owner: 'Claude', title: '确认归档' });
  const copyBtn = findByTestId(owned.tree, 'agysub-wt-copy');
  assert.ok(copyBtn, 'expected copy button in owned conflict view');
  assert.ok(copyBtn.props.title.includes('确认归档'), 'Chinese session title should remain verbatim in copy prompt');
  assert.equal(copyBtn.props.title.includes('Confirm archive'), false, 'User title must not be mistranslated');
  const diffBoxText = textOf(findByTestId(owned.tree, 'agysub-wt-diff'));
  assert.ok(diffBoxText.includes('取消'), 'Chinese diff content should remain verbatim');
  assert.ok(diffBoxText.includes('确认归档'), 'Chinese diff content should remain verbatim');

  // Expand manual actions in owned view and assert no Han chars in chrome.
  findByTestId(owned.tree, 'agysub-wt-manual').props.onClick();
  const ownedManualTree = owned.render();
  assertNoHan(textOf(findByTestId(ownedManualTree, 'agysub-wt-say')), 'WorktreeInspector owned say');
  assertNoHan(textOf(findByTestId(ownedManualTree, 'agysub-wt-apply')), 'WorktreeInspector owned apply');
  assertNoHan(textOf(findByTestId(ownedManualTree, 'agysub-wt-merge')), 'WorktreeInspector owned merge');
  assertNoHan(textOf(findByTestId(ownedManualTree, 'agysub-wt-cleanup')), 'WorktreeInspector owned cleanup');

  // 3. Readonly review mode.
  const readonly = await mountInspector(async () => ({
    worktree: { status: 'active', branch_name: 'tensa/ro' },
    readonlyReview: { targetInitialSnapshotHash: 'abcdef123456' },
    snapshotHash: 'abcdef123456',
    cleanupHash: '123456abcdef',
    files: [],
    diffText: '',
    nextOffset: null
  }));
  assertNoHan(collectVisibleText(readonly.tree), 'WorktreeInspector readonlyReview');

  // 4. Missing worktree error view.
  const missing = await mountInspector(async () => {
    const err = new Error('missing');
    err.code = 'worktree-missing';
    throw err;
  });
  assertNoHan(collectVisibleText(missing.tree), 'WorktreeInspector missing');

  setUiPreference('zh-CN');
  const zhSentence = landingSentence({
    mode: 'merge',
    by: 'agent',
    commit: '3f9c1ab9999',
    at: Date.now()
  }, 'Claude');
  assert.ok(zhSentence.includes('合并，提交'), 'zh-CN landingSentence should render Chinese');
});

test('Handoff dialogs, workspace handoff, context handoff, and shared handoff-params render cleanly in English', () => {
  setUiPreference('en');
  const { store } = createStore();
  const settings = store.state.settings;

  const reason = inheritanceReason(
    { canInheritWorktree: false, continuation: { canInheritWorktree: false } },
    'claude',
    false,
    'completed'
  );
  assert.ok(reason);
  assertNoHan(reason, 'inheritanceReason');

  const wsHandoffHtml = renderToStaticMarkup(renderWorkspaceHandoff(UI, {
    draft: {
      mode: 'quota',
      turn: 3,
      targetBackend: 'claude',
      inheritWorktree: false,
      text: 'Continue implementing the parser.',
      source: {
        backend: 'codex',
        cwd: '/repo',
        permission: 'workspace-write',
        isolated: true
      },
      pkg: {
        changedFileCount: 2,
        hasStagedChanges: true,
        hasImages: true,
        requiresOriginal: true,
        verification: { status: 'passed', freshness: 'stale', evidenceState: 'incomplete' },
        continuation: { canInheritWorktree: true, expectedSnapshotHash: 'abcdef123456' }
      }
    },
    settings,
    running: false,
    status: 'completed',
    busy: false,
    update: () => {},
    cancel: () => {},
    submit: () => {},
    dialog: () => {}
  }));
  assertNoHan(stripHtml(wsHandoffHtml), 'renderWorkspaceHandoff');

  // Verify Chinese user prompt text "取消" and title "确认归档" are preserved verbatim.
  const wsHandoffUserTextHtml = renderToStaticMarkup(renderWorkspaceHandoff(UI, {
    draft: {
      mode: 'context',
      turn: 4,
      targetBackend: 'codex',
      inheritWorktree: false,
      text: '确认归档：如果用户回复取消则停止',
      source: { backend: 'codex', cwd: '/repo', permission: 'read-only', isolated: false },
      pkg: { continuation: { canInheritWorktree: false } }
    },
    settings,
    running: false,
    status: 'completed',
    busy: false,
    update: () => {},
    cancel: () => {},
    submit: () => {}
  }));
  const wsUserText = stripHtml(wsHandoffUserTextHtml);
  assert.ok(wsUserText.includes('确认归档'), 'Chinese title in handoff prompt should remain verbatim');
  assert.ok(wsUserText.includes('取消'), 'Chinese model text in handoff prompt should remain verbatim');
  assert.equal(wsUserText.includes('Confirm archive'), false, 'User title must not be mistranslated');

  const summaryHtml = renderToStaticMarkup(renderSummaryDialog(UI, {
    draft: {
      text: 'Summary of completed work.',
      warnings: ['Check migration script before applying.'],
      isolated: true
    },
    loading: false,
    edit: () => {},
    cancel: () => {},
    submit: () => {},
    dialog: () => {}
  }, {
    quota: true,
    busy: false,
    disabled: false,
    backend: 'codex',
    permission: 'workspace-write',
    error: 'Rate limit reached'
  }));
  assertNoHan(stripHtml(summaryHtml), 'renderSummaryDialog quota');

  const loadingDialogHtml = renderToStaticMarkup(renderHandoffDialog({ h: UI.h, R: UI.R }, {
    mode: 'context',
    loading: 'Loading handoff info…',
    cancel: () => {}
  }));
  assertNoHan(stripHtml(loadingDialogHtml), 'renderHandoffDialog loading');

  const ctxBannerHtml = renderToStaticMarkup(renderContextHandoff(UI, {
    draft: null,
    loading: false,
    dismissed: false,
    open: () => {},
    dismiss: () => {}
  }, 84, false, 84, true, null));
  assertNoHan(stripHtml(ctxBannerHtml), 'renderContextHandoff banner');

  assert.throws(
    () => sourceDirectory({ cwd: '' }, '', ''),
    err => {
      assertNoHan(err.message, 'sourceDirectory error');
      return true;
    }
  );
  assert.throws(
    () => handoffParams({ cwd: '/repo', backend: '' }, { text: 'hi' }, '/repo', 'read-only'),
    err => {
      assertNoHan(err.message, 'handoffParams missing backend error');
      return true;
    }
  );

  setUiPreference('zh-CN');
  const zhCtxBannerHtml = renderToStaticMarkup(renderContextHandoff(UI, {
    draft: null,
    loading: false,
    dismissed: false,
    open: () => {},
    dismiss: () => {}
  }, 84, false, 84, true, null));
  assert.ok(stripHtml(zhCtxBannerHtml).includes('带摘要开新会话'), 'zh-CN context handoff banner');
});

test('IsolatedSlotsNotice renders normal, confirm-all, and armed states in English and preserves Chinese titles', () => {
  setUiPreference('en');

  const { R, expand } = createMiniReact();
  const miniUI = { R, h: R.createElement };
  const store = {
    supportsMethod: m => m === 'slots.releaseIsolated',
    releaseIsolatedSlots: async () => ({ ok: true }),
    state: {
      sessions: [
        { sessionId: 's-1', title: 'Build indexer' },
        { sessionId: 's-2', title: '确认归档' }
      ]
    }
  };
  const IsolatedSlotsNotice = createIsolatedSlotsNotice({ UI: miniUI, store });
  const slots = [
    { runId: 'r-1', sessionId: 's-1', backend: 'codex' },
    { runId: 'r-3', backend: 'claude' },
    { runId: 'r-4', sessionId: 's-4', backend: 'codex' },
    { runId: 'r-5', sessionId: 's-5', backend: 'claude' }
  ];
  const render = () => expand(R.createElement(IsolatedSlotsNotice, { slots, maxItems: 3, onJump: () => {} }));

  let tree = render();
  assertNoHan(collectVisibleText(tree), 'IsolatedSlotsNotice default');

  // Click release-all to open inline confirmation.
  const releaseAllBtn = findByTestId(tree, 'agysub-isolated-release-all');
  assert.ok(releaseAllBtn);
  releaseAllBtn.props.onClick({ stopPropagation() {} });
  tree = render();
  assertNoHan(collectVisibleText(tree), 'IsolatedSlotsNotice confirm-all');

  // Arm single-slot release button.
  const releaseOneBtns = findAll(tree, n => n?.props?.['data-testid'] === 'agysub-isolated-release-one');
  assert.ok(releaseOneBtns.length > 0);
  releaseOneBtns[0].props.onClick({ stopPropagation() {} });
  tree = render();
  assertNoHan(collectVisibleText(tree), 'IsolatedSlotsNotice armed single');

  // Verify Chinese user title "确认归档" is preserved verbatim.
  const mini2 = createMiniReact();
  const Notice2 = createIsolatedSlotsNotice({ UI: { R: mini2.R, h: mini2.R.createElement }, store });
  const tree2 = mini2.expand(mini2.R.createElement(Notice2, {
    slots: [{ runId: 'r-2', sessionId: 's-2', backend: 'codex' }],
    onJump: () => {}
  }));
  const txt2 = textOf(tree2);
  assert.ok(txt2.includes('确认归档'), 'Chinese session title should remain verbatim');
  assert.equal(txt2.includes('Confirm archive'), false, 'User title must not be mistranslated');

  setUiPreference('zh-CN');
  const mini3 = createMiniReact();
  const Notice3 = createIsolatedSlotsNotice({ UI: { R: mini3.R, h: mini3.R.createElement }, store });
  const tree3 = mini3.expand(mini3.R.createElement(Notice3, { slots: [{ runId: 'r-1', sessionId: 's-1', backend: 'codex' }] }));
  assert.ok(textOf(tree3).includes('后台任务停止未响应'), 'zh-CN IsolatedSlotsNotice');
});

test('StorageCleanupPanel own controls, notices, and confirmation render in English and preserve Chinese titles', async () => {
  setUiPreference('en');

  const { R, expand } = createMiniReact();
  const inventory = {
    scannedAt: Date.now(),
    totals: { worktreesBytes: 2048, backupsBytes: 1024 },
    worktrees: [
      {
        id: 'wt-1',
        dirName: 'wt-feature-a',
        sessionTitle: 'Refactor parser',
        state: 'dirty',
        bytes: 2048,
        dirty: true,
        selectable: true
      }
    ],
    backups: []
  };
  const store = {
    hostScoped: false,
    supportsMethod: m => ['storage.inventory', 'storage.cleanupWorktrees', 'storage.cleanupBackups'].includes(m),
    loadStorageInventory: async () => inventory,
    cleanupWorktrees: async () => ({
      freedBytesTotal: 1024,
      deleted: [],
      skipped: [{ id: 'wt-1', code: 'E_WORKTREE_DIRTY_CONFIRM_REQUIRED' }],
      failed: [{ id: 'wt-2', code: 'E_PATH_ESCAPE' }]
    }),
    cleanupBackups: async () => ({ freedBytesTotal: 0, deleted: [], skipped: [], failed: [] }),
    state: {
      status: { storage: { worktreesBytes: 2048, backupsBytes: 1024 } },
      storageInventory: inventory
    }
  };
  const StorageCleanupPanel = createStorageCleanupPanel({ R, h: R.createElement, store });
  const render = () => expand(R.createElement(StorageCleanupPanel, { focused: true }));
  let tree = render();

  // Check panel's own elements (excluding shared diagnostics-model labels owned by another worker).
  const panelOwnIds = [
    'agysub-storage-backup-note',
    'agysub-storage-refresh',
    'agysub-storage-worktrees-safe',
    'agysub-storage-worktrees-batch',
    'agysub-storage-backups-empty',
    'agysub-storage-delete-wt-1'
  ];
  for (const id of panelOwnIds) {
    const node = findByTestId(tree, id);
    assert.ok(node, `expected ${id} to render`);
    assertNoHan(textOf(node), `StorageCleanupPanel ${id}`);
  }

  // Trigger single-item delete confirmation bar.
  findByTestId(tree, 'agysub-storage-delete-wt-1').props.onClick();
  tree = render();
  const confirmNode = findByTestId(tree, 'agysub-storage-confirmation');
  assert.ok(confirmNode, 'expected confirmation bar');
  assertNoHan(textOf(confirmNode), 'StorageCleanupPanel confirmation');

  // Check force checkbox and confirm deletion to render result notice with code labels.
  findByTestId(tree, 'agysub-storage-force').props.onChange({ target: { checked: true } });
  tree = render();
  await findByTestId(tree, 'agysub-storage-confirm').props.onClick();
  tree = render();
  const resultNode = findByTestId(tree, 'agysub-storage-result');
  assert.ok(resultNode, 'expected result notice');
  assertNoHan(textOf(resultNode), 'StorageCleanupPanel result notice');

  // Verify Chinese user title "确认归档" is preserved verbatim.
  const mini2 = createMiniReact();
  const store2 = {
    ...store,
    state: {
      ...store.state,
      storageInventory: {
        ...inventory,
        worktrees: [{ ...inventory.worktrees[0], id: 'wt-zh', sessionTitle: '确认归档' }]
      }
    }
  };
  const Panel2 = createStorageCleanupPanel({ R: mini2.R, h: mini2.R.createElement, store: store2 });
  const tree2 = mini2.expand(mini2.R.createElement(Panel2, { focused: true }));
  const rowText = textOf(findByTestId(tree2, 'agysub-storage-row-wt-zh'));
  assert.ok(rowText.includes('确认归档'), 'Chinese session title in storage row should remain verbatim');
  assert.equal(rowText.includes('Confirm archive'), false, 'User title must not be mistranslated');

  setUiPreference('zh-CN');
  const mini3 = createMiniReact();
  const Panel3 = createStorageCleanupPanel({ R: mini3.R, h: mini3.R.createElement, store });
  const tree3 = mini3.expand(mini3.R.createElement(Panel3, { focused: true }));
  assert.ok(textOf(findByTestId(tree3, 'agysub-storage-backup-note')).includes('自动清理'), 'zh-CN storage backup note');
});

test('VerificationResult and verificationNotice render in English without Han leakage and preserve model output', () => {
  setUiPreference('en');

  for (const sample of [
    { status: 'passed', freshness: 'current' },
    { status: 'failed', freshness: 'stale' },
    { status: 'timed_out', freshness: 'unknown' },
    { status: 'passed', snapshot: { changedDuringVerify: true } },
    { status: 'cancelled', incomplete: true }
  ]) {
    const notice = verificationNotice(sample);
    assertNoHan(notice.text + ' ' + notice.risk, `verificationNotice(${sample.status})`);
  }

  const store = {
    loadVerification: async () => ({
      configured: true,
      verification: { status: 'failed', total: 2, passed: 1, durationMs: 1200, executionMode: 'full-access' },
      commands: [{ index: 0, label: 'npm test', status: 'failed', durationMs: 1200 }],
      text: 'AssertionError: expected 取消'
    })
  };
  const VerificationResult = createVerificationResult({ UI, store });
  const html = renderToStaticMarkup(React.createElement(VerificationResult, {
    run: {
      runId: 'run-1',
      agentStatus: 'completed',
      verification: {
        status: 'permission_denied',
        total: 1,
        passed: 0,
        durationMs: 400,
        executionMode: 'restricted',
        workspaceScope: 'worktree',
        truncated: true
      }
    },
    expanded: true,
    onToggle: () => {}
  }));
  assertNoHan(stripHtml(html), 'VerificationResult');

  setUiPreference('zh-CN');
  const zhNotice = verificationNotice({ status: 'passed', freshness: 'current' });
  assert.equal(zhNotice.text, '验证通过，文件一致');
});

import { createPanelCall, toRpcErrorReply } from '../src/ui/web/panel-api.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';

for (const language of ['zh-CN', 'en']) test(`panel cleanup re-inspects after a disconnect in ${language}`, async ctx => {
  setUiPreference(language);
  const methods = [];
  const call = createPanelCall({
    getHostCapabilities: () => ({ serverResources: true, serverTools: true }),
    getHostContext: () => ({}),
    readServerResource: async () => ({ contents: [{ text: JSON.stringify({
      worktree: { status: 'active' }, snapshotHash: 'a'.repeat(64), cleanupHash: 'b'.repeat(64), files: []
    }) }] }),
    callServerTool: async () => { throw Error('connection closed'); }
  });
  const store = createRpcStore({ transport(line) {
    const { id, method, params } = JSON.parse(line);
    methods.push(method);
    void call(method, params).then(res => store.receive(id, res), err => store.receive(id, toRpcErrorReply(err)));
  } });
  const { R, expand, flushEffects, unmount } = createMiniReact();
  ctx.after(() => { unmount(); store.dispose(); });
  const { WorktreeInspector } = createWorktreeInspector({ UI: createUiKit({ React: R }), store });
  const view = () => expand(R.createElement(WorktreeInspector, { sessionId: 's' }));
  view();
  flushEffects();
  await new Promise(resolve => setImmediate(resolve));
  findByTestId(view(), 'agysub-wt-cleanup').props.onClick();
  findAll(findByTestId(view(), 'agysub-wt-confirm'), n => n.type === 'button').at(-1).props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(methods, ['worktree.inspect', 'worktree.cleanup', 'worktree.inspect']);
  setUiPreference('zh-CN');
  assert.match(textOf(view()), /操作结果待确认/);
  setUiPreference('en');
  assertNoHan(textOf(view()), 'pending cleanup');
});
