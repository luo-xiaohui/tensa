import test from 'node:test';
import assert from 'node:assert/strict';
import { scopeMcpRequest } from '../src/core/host-scope.mjs';
import { createPanelCall } from '../src/ui/web/panel-api.mjs';
import { panelAction, panelStatus } from '../src/core/panel-actions.mjs';

const peer={hostKind:'codex',ownerKey:'codex'};
const pair={sessionId:'s',runId:'r'};
const session={...pair,latestRunId:'r',backend:'gemini-desktop',model:'neon',cwd:'/repo',permission:'read-only'};
const run={...pair,status:'paused_quota',errorCode:'quota-exceeded'};
const db={call:async(name,p)=>{
  if(name==='ownsTargets')return p.ownerKey==='codex' && (!p.sessionId||p.sessionId==='s') && p.runIds.every(id=>id==='r');
  if(name==='panelBackends')return ['gemini-desktop'];
  if(name==='getRun')return run;
  if(name==='getSession')return session;
}};
const orch={db, getBackendHealth:()=>({'gemini-desktop':{model:'neon',state:'cooldown',lastRunId:'r',lastSessionId:'s',account:{fp:'SECRET'}},claude:{state:'cooldown'}}),
  quotaSwitch:{snapshot:()=>({r:{state:'waiting'},alien:{state:'waiting'}})}};
const scope=(action)=>scopeMcpRequest(db,peer,'panel.write',{action},'test');
test('status and handoff are owner scoped, including related IDs',async()=>{
  const status=await panelStatus(orch,'codex');
  assert.deepEqual(Object.keys(status.quotaSwitches),['r']);
  assert.deepEqual(Object.keys(status.backendHealth),['gemini-desktop']);
  assert.doesNotMatch(JSON.stringify(status),/SECRET/);
  await assert.rejects(scopeMcpRequest(db,peer,'panel.read',{method:'sessions.handoffSummary',params:{...pair,sessionId:'other'}}));
  await assert.rejects(scope({method:'handoff.start',...pair,originRunId:'alien',prompt:'next',idempotencyKey:'k',backend:'claude'}));
});
test('panel adapter through scope and actions derives the other model and never trusts retry flags',async()=>{
  const calls=[];
  const app={getHostContext:()=>({}),getHostCapabilities:()=>({serverResources:{},serverTools:{}}),
    readServerResource:async()=>({contents:[{text:JSON.stringify({...await panelStatus(orch,'codex'),panelAction:true})}]}),
    callServerTool:async({name,arguments:{action}})=>{
      assert.equal(name,'panel_action');
      const result=await panelAction({...orch,run:async p=>{calls.push(p);return {runId:'target',sessionId:'t',secret:'no'};}},await scope(action));
      return {content:[{type:'text',text:JSON.stringify(result)}]};
    }};
  const call=createPanelCall(app);
  const status=await call('status.get');
  assert.ok(status.supportedMethods.includes('quota.resumeOtherModel'));
  const reply=await call('quota.resumeOtherModel',{...pair,idempotencyKey:'k'});
  assert.equal(reply.secret,undefined);
  assert.equal(calls[0].model,'helium');
  assert.equal(calls[0].retryOfRunId,'r');
  assert.equal(calls[0].bypassCooldown,undefined);
  await assert.rejects(scope({method:'quota.resume',...pair,idempotencyKey:'k',bypassCooldown:true}));
  const handoff=await scope({method:'handoff.start',...pair,idempotencyKey:'h',prompt:'continue',backend:'claude',permission:'full-access'});
  await panelAction({...orch,buildQuotaHandoffSummary:async()=>({continuation:{canStartWritable:false}}),run:async p=>calls.push(p)},handoff);
  assert.equal(calls[1].permission,'read-only');
  assert.equal(calls[1].retryOfSessionId,'s');
});
test('activation requires pending Gemini approval and a lost write is not replayed',async()=>{
  const request=await scope({method:'attention.activateTarget',sessionId:'s'});
  await assert.rejects(panelAction(orch,request));
  let writes=0;
  const call=createPanelCall({getHostContext:()=>({}),getHostCapabilities:()=>({serverResources:{},serverTools:{}}),
    readServerResource:async()=>({contents:[{text:JSON.stringify({...await panelStatus(orch,'codex'),panelAction:true})}]}),
    callServerTool:async()=>{writes++;throw Error('Connection lost');}});
  await call('status.get');
  await assert.rejects(call('quota.awaitSwitch',pair),/未自动重发/);
  assert.equal(writes,1);
});

test('panel reads validate an optional handoff session and reject mixed sources',async()=>{
  await assert.rejects(scopeMcpRequest(db,peer,'panel.read',{method:'runs.handoff',params:{sessionId:'other',runId:'r'}}));
  const scoped=await scopeMcpRequest(db,peer,'panel.read',{method:'runs.handoff',params:{...pair,mode:'context'}});
  assert.equal(scoped.params.mode,'context');
});

test('newer settings data and handoff choices survive panel transport',async()=>{
  let sent;
  const call=createPanelCall({getHostContext:()=>({}),getHostCapabilities:()=>({serverResources:{},serverTools:{}}),
    readServerResource:async()=>({contents:[{text:JSON.stringify({...await panelStatus(orch,'codex'),panelAction:true})}]}),
    callServerTool:async({arguments:{action}})=>{
      sent=await scope(action);return {structuredContent:{runId:'next',sessionId:'t'}};
    }});
  await call('status.get');
  await call('runs.start',{retryOfSessionId:'s',handoffSourceRunId:'r',backend:'claude',prompt:'continue',
    worktree:true,worktreeBase:'snapshot',verifyCommands:[{argv:['node','--test']}],idempotencyKey:'h'});
  assert.equal(sent.action.worktreeBase,'snapshot');
  assert.deepEqual(sent.action.verifyCommands,[{argv:['node','--test']}]);
});

test('blind worktree cleanup and archive with an isolated slot are rejected',async()=>{
  await assert.rejects(scope({method:'worktree.cleanup',sessionId:'s',force:true,expectedCleanupHash:'c'.repeat(64)}));
  const request=await scope({method:'sessions.archive',sessionId:'s',archived:true});
  await assert.rejects(panelAction({db:{call:async()=>({status:'cancel_unconfirmed'})},activeSessionRuns:new Map(),
    archiveSession:async()=>({ok:true})},request),{code:'host-scope-denied'});
});

test('quota handoff can span sessions, but never owners or unrelated turns', async () => {
  const action = { method: 'handoff.start', ...pair, originRunId: 'first', backend: 'claude', prompt: 'continue', idempotencyKey: 'k' };
  const source = { call(name, p) {
    if (name === 'ownsTargets' && !p.sessionId && !p.requireRunInSession)
      return p.ownerKey === 'codex' && p.runIds.every(id => id === 'first');
    return db.call(name, p);
  } };
  const check = patch => scopeMcpRequest(source, peer, 'panel.write', { action: { ...action, ...patch } });
  assert.equal((await check({})).action.originRunId, 'first');
  for (const patch of [{ originRunId: 'foreign' }, { runId: 'first' }, { sessionId: 'other' }])
    await assert.rejects(check(patch), { code: 'host-scope-denied' });
});

test('derived handoff uses verified thread or owned source and the corresponding public retry key', async () => {
  const { resolveQuotaRetry } = await import('../src/core/quota-retry.mjs');
  const { resolveRequestIdentity } = await import('../src/core/request-identity.mjs');
  const { newConversationId } = await import('../src/core/orchestrator-helpers.mjs');
  const source = { call: (name, p) => name === 'getSession'
    ? { ...session, ownerKey: 'codex', conversationId: 'source-thread' } : db.call(name, p) };
  for (const conversationId of ['another-thread', 'source-thread']) {
    const context = { conversationId, source: 'mcp-meta-thread' };
    const action = { method: 'handoff.start', ...pair, backend: 'claude', prompt: 'continue',
      expectedSnapshotHash: 'a'.repeat(16), idempotencyKey: 'k' };
    const scoped = await scopeMcpRequest(source, peer, 'panel.write', { action,
      _hostContext: conversationId === 'source-thread' ? undefined : context });
    const expected = await scopeMcpRequest(source, peer, 'subagent_run', { idempotencyKey: 'k', _hostContext: context });
    const service = { db: source, buildQuotaHandoffSummary: async () => ({}), async run(request) {
      const { params, isQuotaRetry } = await resolveQuotaRetry(service, 'run', request);
      assert.equal(isQuotaRetry, false);
      assert.equal(params.worktreeFromRunId, 'r');
      const identity = await resolveRequestIdentity(service, 'run', params);
      assert.equal(identity.idempotencyKey, expected.idempotencyKey);
      assert.equal(newConversationId(identity.ownerKey, {}, '', params._verifiedAttribution, params._inheritedOwner), conversationId);
      return pair;
    } };
    await panelAction(service, scoped);
  }
});

test('an unattributed cooldown cannot be read or used for reminders', async () => {
  const backend = session.backend;
  const service = { db, getBackendHealth: () => ({ [backend]: { state: 'cooldown', lastRunId: '' } }) };
  const status = await panelStatus(service, 'codex');
  assert.deepEqual(status.backendHealth, {});
  assert.deepEqual(status.refreshableBackends, [session.backend], 'refresh follows the host’s sessions, not the cooldown');
  for (const method of ['backend.scheduleQuotaReminder', 'backend.cancelQuotaReminder'])
    await assert.rejects(panelAction(service, await scope({ method, backend })), { code: 'host-scope-denied' });
});

test('waiting snapshot includes its session and disabled synchronization reports a useful error', async () => {
  const { QuotaAwaitSwitch } = await import('../src/core/quota-await-switch.mjs');
  const quotaSwitch = new QuotaAwaitSwitch({ quotaGuard: { switchIntents: new Map([['r', { ...pair, clickedAt: Date.now() }]]) } });
  assert.equal((await panelStatus({ ...orch, quotaSwitch }, 'codex')).quotaSwitches.r.sessionId, 's');
  for (const method of ['quota.awaitSwitch', 'quota.cancelAwaitSwitch'])
    await assert.rejects(panelAction({}, await scope({ method, ...pair })), /未启用额度同步/);
});

test('empty optional handoff choices are omitted before strict validation', async () => {
  const call = createPanelCall({
    getHostContext: () => ({}), getHostCapabilities: () => ({ serverResources: {}, serverTools: {} }),
    readServerResource: async () => ({ contents: [{ text: JSON.stringify({ panelAction: true, supportedMethods: ['handoff.start'] }) }] }),
    callServerTool: async ({ arguments: { action } }) => {
      for (const field of ['model', 'effort', 'originRunId', 'cwd', 'expectedSnapshotHash', 'worktreeBase'])
        assert.equal(Object.hasOwn(action, field), false, field);
      await scope(action);
      return { structuredContent: pair };
    }
  });
  await call('status.get');
  await call('runs.start', { retryOfSessionId: 's', handoffSourceRunId: 'r', backend: 'claude', prompt: 'continue',
    model: '', effort: ' ', quotaOriginRunId: '', cwd: '', expectedSnapshotHash: '', worktreeBase: '', idempotencyKey: 'k' });
});

test('quota overview includes enabled foreign accounts but grants no actions', async () => {
  const quota = { windows: [{ usedPercent: 17 }] };
  const cooldown = { model: 'neon', resetAtMs: Date.now() + 60000, resetLabel: '12:00' };
  const service = { db, settingsStore: { get: () => ({ platforms: { agy: { enabled: false } } }) },
    getBackendHealth: () => ({
      agy: { quota }, claude: { account: { switchedAt: 1 }, state: 'ok' },
      codex: { quota: { ...quota, accountFp: 'SECRET', accountFp8: '12345678' }, quotaSync: { state: 'probing' } },
      [session.backend]: { ...cooldown, state: 'cooldown', lastRunId: 'other', lastSessionId: 'foreign', until: { neon: 42 } }
    }) };
  const status = await panelStatus(service, 'codex');
  assert.deepEqual(status.backendHealth, {});
  assert.deepEqual(status.refreshableBackends, [session.backend], 'refresh follows the host’s sessions, not the cooldown');
  await assert.rejects(panelAction(service, await scope({ method: 'backend.refreshQuota', backend: 'codex' })), { code: 'host-scope-denied' });
  assert.deepEqual(status.quotaOverview, {
    claude: { quota: null, cooldown: null, syncState: 'pending-first-run' },
    codex: { quota, cooldown: null, syncState: 'idle' },
    [session.backend]: { quota: null, cooldown, syncState: 'idle' }
  });
  await assert.rejects(panelAction(service, await scope({ method: 'backend.scheduleQuotaReminder', backend: session.backend })), { code: 'host-scope-denied' });
});
