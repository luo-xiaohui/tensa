import test from 'node:test';
import assert from 'node:assert/strict';
import { scopeMcpRequest } from '../src/core/host-scope.mjs';
import { panelAction } from '../src/core/panel-actions.mjs';
import { createPanelCall } from '../src/ui/web/panel-api.mjs';

const peer={hostKind:'claude',ownerKey:'claude'};
const db={call:async(name,p)=>name==='ownsTargets'&&p.ownerKey==='claude'&&p.sessionId==='s'&&p.runIds.every(x=>x==='r')};
const scope=action=>scopeMcpRequest(db,peer,'panel.write',{action});
const queue={sessionId:'s',itemId:'q',expectedRevision:'v1'};
test('promoting queued text binds the item, its revision and running turn',async()=>{
  const action={...queue,method:'runs.steer',expectedRunId:'r',commandId:'c'};
  for(const patch of [{expectedRunId:'wrong'},{itemId:''},{expectedRevision:undefined}])
    await assert.rejects(scope({...action,...patch}));
  let sent;
  await panelAction({steer:async p=>{sent=p;return {mode:'queued'};}},await scope(action));
  assert.equal(sent.expectedRevision,'v1');
  assert.equal(sent.expectedRunId,'r');
  await assert.rejects(scope({...queue,method:'runs.queue.update',prompt:'edit',expectedRevision:''}));
  await panelAction({updateQueuedFollowUp:async p=>{sent=p;}},await scope({...queue,method:'runs.queue.update',prompt:'edit'}));
  assert.equal(sent.prompt,'edit');
});
test('batch archive requires host-scoped preview digest and cannot include native rows',async()=>{
  const expectedDigest='d'.repeat(64);
  const action={method:'sessions.clearFinished',conversationId:'c',expectedDigest};
  await assert.rejects(scope({...action,expectedDigest:undefined}));
  await assert.rejects(scope({...action,ownerKey:'codex'}));
  await assert.rejects(scope({method:'sessions.archive',archived:true,sessionId:'native:claude:s'}));
  await panelAction({clearFinishedSessions:async p=>{
    assert.deepEqual(p,{ownerKey:'claude',conversationId:'c',expectedDigest});
    return {ok:true,clearedSessionIds:['s']};
  }},await scope(action));
});
test('public fallback maps steer and both worktree modes with every reviewed field, refuses incomplete reviews',async()=>{
  const writes=[];
  const call=createPanelCall({getHostContext:()=>({}),getHostCapabilities:()=>({serverTools:{},serverResources:{}}),
    readServerResource:async()=>{throw Error('old');},
    callServerTool:async p=>{writes.push(p.arguments);return {content:[{type:'text',text:'{"ok":true}'}]};}});
  await call('status.get');
  await call('runs.steer',{sessionId:'s',prompt:'hi',expectedRunId:'r',commandId:'c'});
  assert.equal(writes[0].expectedRunId,'r');
  assert.equal(writes[0].idempotencyKey,'c');
  const review={sessionId:'s',expectedSnapshotHash:'a'.repeat(16),expectedTargetHead:'a'.repeat(40),expectedTargetRef:'refs/heads/main'};
  for(const mode of ['apply','merge']){
    await call('worktree.apply',{...review,mode});
    assert.equal(writes.at(-1).worktreeMode,mode);
    assert.equal(writes.at(-1).expectedTargetRef,review.expectedTargetRef);
  }
  await assert.rejects(call('worktree.apply',{...review,mode:'merge',expectedTargetHead:''}));
  await assert.rejects(call('worktree.cleanup',{sessionId:'s',force:true,expectedSnapshotHash:review.expectedSnapshotHash}));
  assert.equal(writes.length,3);
});

test('a host that refuses a registered app tool stays on public operations after the first explicit refusal',async()=>{
  const writes=[];
  const call=createPanelCall({getHostContext:()=>({}),getHostCapabilities:()=>({serverTools:{},serverResources:{}}),
    readServerResource:async()=>({contents:[{text:JSON.stringify({panelAction:true,supportedMethods:['sessions.archive','worktree.apply']})}]}),
    callServerTool:async ({name})=>{
      writes.push(name);
      if(name==='panel_action')throw Object.assign(Error('Tool panel_action not found'),{code:-32602});
      return {content:[{type:'text',text:'{"ok":true}'}]};
    }});
  await call('status.get');
  const review={sessionId:'s',mode:'merge',expectedSnapshotHash:'a'.repeat(16),expectedTargetHead:'b'.repeat(40),expectedTargetRef:'HEAD'};
  await assert.rejects(call('worktree.apply',review),/工作台/);
  assert.deepEqual(writes,['panel_action']);
  assert.equal((await call('status.get')).panelAction,false);
  await call('worktree.apply',review);
  assert.deepEqual(writes,['panel_action','subagent_run']);
});

test('panel conflicts retain sanitized paths and abort diagnostics with an explicit channel', async () => {
  const action = { method: 'worktree.apply', sessionId: 's', mode: 'merge', expectedSnapshotHash: 'a'.repeat(16),
    expectedTargetHead: 'b'.repeat(40), expectedTargetRef: 'HEAD' };
  const reply = await panelAction({ applyWorktree: async (args, options) => {
    assert.equal(options?.by, 'panel');
    return { ok: false, outcome: 'conflict', abortFailed: true, abortError: 'index locked', error: 'merge failed',
      conflictFiles: ['file.txt', null], files: [{ path: 'file.txt', secret: 'omit' }], extra: 'omit' };
  } }, await scope(action));
  assert.equal(reply.conflict, true);
  assert.deepEqual(reply.conflictFiles, ['file.txt']);
  assert.equal(reply.abortError, 'index locked');
  assert.equal(reply.error, 'merge failed');
  assert.doesNotMatch(JSON.stringify(reply), /omit/);
  const patch = await panelAction({ applyWorktree: async () => ({
    ok: false, outcome: 'conflict', files: [{ path: 'a.txt', content: 'private' }, 'b.txt'],
    error: 'https://user:secret@example.org/' + 'x'.repeat(4096)
  }) }, await scope({ ...action, mode: 'apply' }));
  assert.deepEqual(patch.conflictFiles, ['a.txt', 'b.txt']);
  assert.ok(patch.error.length <= 2048);
  assert.doesNotMatch(JSON.stringify(patch), /secret|private/);
});

test('panel timeouts and closed connections are localized without replaying writes', async () => {
  const writes = [];
  const call = createPanelCall({
    getHostContext: () => ({}), getHostCapabilities: () => ({ serverResources: {}, serverTools: {} }),
    readServerResource: async () => ({ contents: [{ text: JSON.stringify({ panelAction: true, supportedMethods: ['sessions.archive'] }) }] }),
    callServerTool: async ({ name }) => {
      writes.push(name);
      throw Object.assign(Error(name === 'panel_action' ? 'Request timed out' : 'Transport closed'), { code: -32001 });
    }
  });
  await call('status.get');
  await assert.rejects(call('sessions.archive', { sessionId: 's', archived: true }), { code: -32001, message: /超时.*未自动重发/ });
  await assert.rejects(call('runs.abort', { runId: 'r' }), { code: -32001, message: /断开.*未自动重发/ });
  assert.deepEqual(writes, ['panel_action', 'subagent_abort']);
});

test('a timeout in a tool error reply also retains the code and retry delay', async () => {
  const call = createPanelCall({
    getHostContext: () => ({}), getHostCapabilities: () => ({ serverResources: {}, serverTools: {} }),
    callServerTool: async () => ({ isError: true, content: [{ type: 'text',
      text: JSON.stringify({ error: 'Request timed out', code: 'outcome-unknown', retryAfterMs: 600 }) }] })
  });
  await assert.rejects(call('runs.start', { prompt: 'test' }),
    { code: 'outcome-unknown', retryAfterMs: 600, message: /超时.*未自动重发/ });
});
