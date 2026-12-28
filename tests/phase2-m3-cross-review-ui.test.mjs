import test from 'node:test';
import assert from 'node:assert/strict';
import { createMiniReact, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createWorktreeInspector } from '../src/ui/native/components/worktree-inspector.mjs';
const hash = 'b'.repeat(64);
const session = { sessionId:'s', title:'任务', latestRunId:'r', backend:'claude', status:'completed',
  worktreePath:'/Users/alice/temp', worktreeStatus:'active', cwd:'/Users/alice/project' };
const run = { runId:'r', status:'completed', promptSummary:'检查实现', finalText:'ORIGINAL_VERDICT_MUST_NEVER_LEAK' };
const pkg = { sessionId:'s', runId:'r', canDerive:true, snapshotHash:hash };
const byId = (tree, id) => findByTestId(tree,'agysub-' + id);
const jargon = /worktree|snapshot|hash|daemon|handoff-|cancel_unconfirmed/i;

function workspace(t,props = {}) {
  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React:R });
  const store = createRpcStore();
  t.after(() => store.dispose());
  const source = { ...session };
  const other = { ...session, sessionId:'other', title:'其他', latestRunId:'other-run' };
  Object.assign(store.state,{ settings:createDefaultSettings(), sessions:[source,other], probes:{},
    status:{ supportedMethods:['runs.handoff','sessions.handoffSummary'] } });
  for (const s of store.state.sessions) store.state.details.set(s.sessionId,{ session:s, runs:[{ ...run, runId:s.latestRunId }] });
  store.loadSessionDetail = async id => store.state.details.get(id);
  store.refreshSessions = async () => {};
  const drafts = [];
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, store, Widgets:createSharedWidgets(UI),
    adapter:{ currentConversationId:() => '' } });
  const render = () => expand(R.createElement(SubagentWorkspaceView,{ initialSessionId:'s', ...props, onOpenNewRunDraft:d => drafts.push(d) }));
  return { store, source, drafts, render };
}

for (const kind of ['unchanged','drift','ignored']) {
  test('WorktreeInspector only offers confirmed double-checked cleanup: ' + kind, async () => {
    const { R, expand, flushEffects } = createMiniReact();
    const info = { sessionId:'t', worktree:{ status:'active' }, files:[{ path:'changed', status:'M' }],
      snapshotHash:hash, cleanupHash:'a'.repeat(64), ignoredFileCount:kind === 'ignored' ? 1 : 0,
      readonlyReview:{ targetInitialSnapshotHash:kind === 'drift' ? 'c'.repeat(64) : hash } };
    const calls = [];
    const store = { refreshSessions:async () => {}, loadSessionDetail:async () => {},
      request:async (method,p) => method === 'worktree.inspect' ? info : calls.push([method,p]) };
    const { WorktreeInspector } = createWorktreeInspector({ UI:createUiKit({ React:R }), store });
    const render = () => expand(R.createElement(WorktreeInspector,{ sessionId:'t', owner:kind === 'drift' ? 'Claude' : '' }));
    render();
    flushEffects();
    await Promise.resolve();
    const tree = render();
    assert.ok(!byId(tree,'wt-apply') && !byId(tree,'wt-merge'));
    assert.doesNotMatch(textOf(tree),jargon);
    assert.doesNotMatch(textOf(tree),/等 Claude 合并|密封|Diff/);
    assert.equal(textOf(byId(tree,'wt-state')),kind === 'unchanged' ? '复核完成' : '有额外改动');
    assert.match(textOf(tree),kind === 'unchanged' ? /安全清理.*不影响原工作区/ : /额外改动或忽略文件/);
    byId(tree,'wt-cleanup').props.onClick();
    assert.deepEqual(calls,[]);
    const card = byId(render(),'wt-confirm');
    if (kind !== 'unchanged') assert.match(textOf(card),/永久删除/);
    findAll(card,n => n.type === 'button' && textOf(n) === '确认清理')[0].props.onClick();
    assert.deepEqual(calls,[['worktree.cleanup',{ sessionId:'t', force:true, expectedSnapshotHash:hash, expectedCleanupHash:info.cleanupHash }]]);
  });
}

for (const hostKind of ['claude','codex']) {
  test('docked menu reflects a read-only copy for '+hostKind, t => {
    const { source, render } = workspace(t,{mode:'docked',sessionId:'s'});
    Object.assign(source,{hostKind,readonlyReview:true,worktreeReview:{files:1}});
    byId(render(),'ws-more').props.onClick();
    const entry = byId(render(),'ws-more-worktree');
    assert.match(textOf(entry),/只读复核/);
    assert.doesNotMatch(textOf(entry),/合并|应用/);
  });
}


test('workspace shows the unified picker and keeps manual review out of the turn header', t => {
  const {render}=workspace(t);
  assert.ok(byId(render(),'workspace-model'));
  assert.ok(!byId(render(),'turn-cross-review') && !byId(render(),'turn-handoff'));
});
