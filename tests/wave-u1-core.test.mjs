import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import fs, { mkdirSync, writeFileSync, readFileSync, renameSync, existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { withHistoryServer } from '../src/backends/codex/app-server.mjs';
import { fixture, until } from './m1-harness.mjs';
import { SettingsStore, createDefaultSettings, validateSettings } from '../src/shared/profiles.mjs';
import { scheduleGrouping, groupThread, manageHistory, restoreThread } from '../src/backends/codex/history.mjs';
import { managedRollout, findCodexRolloutFile, codexRolloutPathCacheSize, resetCodexRolloutPathCache } from '../src/backends/codex/index.mjs';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { createUnifiedModelPicker, workspaceRoute } from '../src/ui/shared/unified-model-picker.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import { createMiniReact, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';
import { createPanelCall } from '../src/ui/web/panel-api.mjs';
import { dispatchFollowUp } from '../src/core/orchestrator-steer.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';
import { buildHandoffPackage } from '../src/core/handoff-builder.mjs';
import { handoffParams, resetCrossBackendHandoffParams } from '../src/ui/native/components/handoff-params.mjs';

const owned = id => ({ id, originator: 'agy_subagents' });
const cfg = createDefaultSettings().platforms.codex;

test('history settings trim and reject invalid modes, empty and long names', async t => {
  const { cwd } = await fixture(t);
  const store = new SettingsStore(join(cwd, 'settings.json'));
  assert.equal(cfg.historyMode, 'section');
  assert.equal(cfg.historySectionName, 'Tensa');
  const updated = store.update({ platforms: { codex: { historySectionName: '  子任务  ' } } }, store.get().version);
  assert.equal(updated.platforms.codex.historySectionName, '子任务');
  for (const patch of [{historyMode:'all'}, {historySectionName:' '}, {historySectionName:'名'.repeat(65)}]) {
    const settings = store.get();
    Object.assign(settings.platforms.codex, patch);
    assert.equal(validateSettings(settings).ok, false);
  }
});

test('history paginates, excludes other origins, active and queued threads and rechecks during a batch', async () => {
  const calls = [];
  const rpc = { async request(method, params) {
    if (method === 'thread/list') return params.cursor
      ? { data: [owned('late'), { ...owned('grouped'), section: { id: 's' } }] }
      : { data: [owned('a'), { id:'user', originator:'codex_cli_rs' }, {id:'unknown'}, owned('queued'),
        { ...owned('busy'), status:{type:'active'} }], nextCursor:'2' };
    if (method === 'threadSection/list') return {data:[{id:'s',name:'Tensa'}]};
    calls.push([method, params.threadId]);
    return {};
  }};
  const busy = async () => new Set(['queued', ...(calls.length ? ['late'] : [])]);
  assert.deepEqual(await manageHistory(rpc,cfg,null,busy), {ok:true,available:true,total:3,ungroupedCount:2,
    archivableCount:3,sectionId:'s',sectionName:'Tensa'});
  assert.equal((await manageHistory(rpc,cfg,'move_to_section',busy)).processed,1);
  assert.deepEqual(calls,[['thread/section/move','a']]);
  calls.length = 0;
  assert.equal((await manageHistory(rpc,cfg,'archive_completed',busy)).processed,2);
  assert.deepEqual(calls,[['thread/archive','a'],['thread/archive','grouped']]);
  assert.equal(await restoreThread(rpc,'user'),false);
  assert.equal(await restoreThread(rpc,'a'),true);
  assert.deepEqual(calls.at(-1),['thread/unarchive','a']);
});

test('automatic grouping creates one named section and ignores foreign threads', async () => {
  const calls = [];
  const rpc = { async request(m,p) {
    calls.push([m,p]);
    return m === 'threadSection/list' ? {data:[]} : {section:{id:'s'}};
  }};
  await groupThread(rpc,{id:'user'},cfg);
  await groupThread(rpc,owned('t'),cfg,'测试');
  assert.deepEqual(calls.map(([m]) => m), ['threadSection/list','threadSection/create','thread/section/move','thread/name/set']);
  assert.deepEqual(calls.at(-1)[1],{threadId:'t',name:'测试'});
});

test('archived rollout is found without a sessions directory', async t => {
  const { cwd } = await fixture(t);
  const old = process.env.CODEX_HOME;
  try {
    process.env.CODEX_HOME = cwd;
    mkdirSync(join(cwd,'archived_sessions'));
    const path = join(cwd,'archived_sessions','rollout-thread.jsonl');
    writeFileSync(path,'');
    assert.equal(findCodexRolloutFile('thread'),path);
  } finally {
    if (old === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = old;
  }
});

test('history RPC checks host and rejects arbitrary ids', async t => {
  const { orch, adapter } = await fixture(t, null, 'codex');
  const router = new UiRpcRouter({ orchestrator:orch, settingsStore:orch.settingsStore, eventBus:orch.eventBus });
  let count = 0;
  adapter.history = async (settings,action,busy) => ({ok:true,count:++count,active:(await busy()).size});
  const invoke = (hostKind,params) => router.invoke({method:'codex.history.organize',params},{hostKind});
  assert.equal((await invoke('codex',{action:'archive_completed'})).code,'forbidden-method');
  assert.equal((await invoke('workbench',{action:'archive_completed',threadId:'u'})).code,'invalid-params');
  assert.deepEqual(await invoke('workbench',{action:'archive_completed'}),{ok:true,count:1,active:0});
});

for (const [backend, model] of [['codex','gpt-5.3-codex'],['claude','claude-haiku-4-5']]) {
  test(backend + ' resume persists each route and preserves the launch fingerprint', async t => {
    const { run, finish, orch, db } = await fixture(t, null, backend);
    const ref = await run(undefined,{systemPrompt:'stable',effort:'high'});
    const first = await finish(ref);
    const before = await db.call('getSession',ref);
    const next = await finish(await orch.run({sessionId:ref.sessionId,prompt:'continue',model,effort:'xhigh'}));
    assert.equal(next.model,model);
    assert.equal(next.effort,'');
    const after = await db.call('getSession',ref);
    assert.deepEqual(after.startFingerprint,before.startFingerprint);
    assert.equal((await db.call('getRun',ref)).model,first.model);
    assert.notEqual(first.model,model);
    const last = await finish(await orch.run({sessionId:ref.sessionId,prompt:'again',effort:'low'}));
    assert.equal(last.model,model);
    assert.equal(last.effort,'low');
  });
}

test('workspace selection is local and adapts unsupported permissions', () => {
  const session = { backend:'claude', model:'opus', effort:'high' };
  let next;
  const route = () => workspaceRoute({settings:createDefaultSettings()},session,next,v=>{next=v;},true,'workspace-write');
  route().form.chooseModel('claude-haiku-4-5');
  assert.equal(route().params.effort,'');
  assert.equal(route().fresh,false);
  route().form.chooseBackend('codex');
  assert.equal(route().permission,'read-only');
  assert.equal(route().fresh,true);
  route().reset();
  assert.equal(route().params.model,'opus');
});

function composer(t) {
  const {R,expand}=createMiniReact();
  const UI=createUiKit({React:R});
  const store=createRpcStore();
  t.after(()=>store.dispose());
  const session={sessionId:'s',backendSessionId:'native',backend:'claude',cwd:'/project',model:'opus',
    latestRunId:'r',status:'completed',permission:'read-only'};
  store.state.sessions=[session];
  store.state.details.set('s',{session,runs:[{runId:'r',status:'completed'}]});
  store.state.settings=createDefaultSettings();
  store.state.status={supportedMethods:['runs.handoff','sessions.handoffSummary']};
  const calls=[];
  store.loadHandoffPackage=async () => { calls.push('summary'); throw Object.assign(new Error('原会话已移动'),{code:'host-scope-denied'}); };
  store.request=async (m,p)=>{calls.push(p);return {runId:'r2',sessionId:'s2'};};
  store.loadSessionDetail=async ()=>{};
  store.refreshSessions=async ()=>{};
  const {SubagentWorkspaceView}=createWorkspaceView({UI,store,Widgets:createSharedWidgets(UI),adapter:{currentConversationId:()=>''}});
  const render=()=>expand(R.createElement(SubagentWorkspaceView,{initialSessionId:'s'}));
  const byId=id=>findByTestId(render(),'agysub-'+id);
  const input=()=>findAll(render(),n=>n.props.className==='asub-input no-focus-ring')[0];
  input().props.onChange({target:{value:'继续',style:{}}});
  function chooseCodex() {
    byId('workspace-model').props.onClick();
    const choices=findAll(render(),n=>n.props['aria-label']==='后端')[0];
    findAll(choices,n=>n.type==='button' && textOf(n)==='Codex')[0].props.onClick();
  }
  return { chooseCodex, calls, session, store, render, byId, input };
}

test('composer cross-backend send keeps draft on summary failure and offers a fresh start', async t => {
  const {chooseCodex,calls,render,byId,input} = composer(t);
  chooseCodex();
  assert.deepEqual(calls,[]);
  byId('composer-send').props.onClick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(input().props.value,'继续');
  assert.match(textOf(render()),/原会话已移动/);
  await findAll(render(),n=>n.type==='button' && textOf(n).startsWith('忽略摘要'))[0].props.onClick();
  assert.equal(calls[1].backend,'codex');
  assert.equal(calls[1].prompt,'继续');
  assert.equal(calls[1].sessionId,undefined);
});

test('a queued model change survives editing and deduplicates only identical requests', async t => {
  const hold = Promise.withResolvers();
  const {run,db,orch,finish} = await fixture(t,ctx=>ctx.turn === 1 ? hold.promise : null,'codex');
  const ref = await run();
  await until(async () => (await db.call('getSession',ref)).backendSessionId);
  try {
    const args = {sessionId:ref.sessionId,commandId:'cmd',prompt:'next',model:'gpt-5.4',effort:'low'};
    const result = await orch.enqueue(args);
    const item = result.queued.item;
    assert.equal(item.modelChange.model,args.model);
    assert.deepEqual(await db.call('activeCodexThreads'), ['thread']);
    await assert.rejects(orch.enqueue({...args,effort:'medium'}),{code:'idempotency-conflict'});
    await orch.updateQueuedFollowUp({sessionId:ref.sessionId,itemId:item.itemId,expectedRevision:item.revision,prompt:'edited'});
    assert.equal((await db.call('getQueuedFollowUp',{sessionId:ref.sessionId,readyOnly:true})).modelChange.effort,'low');
  } finally { hold.resolve(); await finish(ref); }
  const next = await until(async () => {
    const s = await db.call('getSession',ref);
    return s.turnCount === 2 && s.latestRunId;
  });
  const saved = await finish({runId:next});
  assert.equal(saved.model,'gpt-5.4');
  assert.equal(saved.effort,'low');
});

test('ongoing cross-backend send uses the last completed turn and preserves the current task', async t => {
  const {chooseCodex,session,store,byId,calls} = composer(t);
  Object.assign(session,{status:'running',latestRunId:'active'});
  store.state.details.get('s').runs.push({runId:'active',status:'running'});
  store.loadHandoffPackage = async ({runId}) => {
    assert.equal(runId,'r');
    return { summaryPrompt:'旧摘要',sessionId:'s',runId };
  };
  chooseCodex();
  byId('composer-send').props.onClick();
  await until(()=>calls.length);
  assert.equal(calls[0].handoffSourceRunId,'r');
  assert.match(calls[0].prompt,/旧摘要[\s\S]+继续/);
  assert.equal(calls[0].backend,'codex');
  assert.equal(calls[0].sessionId,undefined);
});

test('fork confirmation includes the draft and submits the chosen permission', async t => {
  const {render,byId,calls,input,store} = composer(t);
  byId('perm-trigger').props.onClick();
  const option = byId('perm-opt-workspace-exec');
  assert.ok(option && !option.props.disabled);
  option.props.onClick();
  findAll(render(),n=>n.props['aria-label']==='分叉')[0].props.onClick();
  assert.deepEqual(calls,[]);
  assert.equal(input().props.value,'继续');
  assert.match(textOf(render()),/分叉 · .*继续/);
  store.request=async (method,p)=>{calls.push([method,p]);return {sessionId:'fork',runId:'next'};};
  await findAll(render(),n=>n.type==='button' && textOf(n)==='确认分叉')[0].props.onClick();
  assert.equal(calls[0][0],'runs.fork');
  assert.equal(calls[0][1].permission,'workspace-exec');
  assert.equal(calls[0][1].prompt,'继续');
});

test('temporary sessions use summary and never attempt native resume', async t => {
  const {session,store,byId,calls,input} = composer(t);
  session.backendSessionId='';
  store.loadHandoffPackage=async()=>({summaryPrompt:'摘要'});
  assert.match(input().props.placeholder,/带摘要新开会话/);
  byId('composer-send').props.onClick();
  await until(()=>calls.length);
  assert.equal(calls[0].sessionId,undefined);
  assert.match(calls[0].prompt,/摘要[\s\S]+继续/);
});

test('queue methods authenticate before replay and preserve host on forwarding', async t => {
  const {orch, run, finish} = await fixture(t);
  const ref = await run();
  await finish(ref);
  const owner = new UiRpcRouter({orchestrator:orch});
  const proxy = new UiRpcRouter({remote: (method, request) => {
    assert.equal(method,'ui.rpc');
    assert.equal(request.hostKind,'codex');
    return owner.invoke(request, {hostKind:request.hostKind});
  }});
  const calls = [];
  const original = orch.db.call.bind(orch.db);
  t.mock.method(orch.db,'call',(name,p) => { calls.push(name); return original(name,p); });
  for (const op of ['enqueue','steer','queue.get','queue.cancel','queue.update','queue.retry']) {
    const request = {method:'runs.'+op,params:{sessionId:ref.sessionId,prompt:'follow',commandId:'known',hostKind:'workbench'}};
    calls.length = 0;
    assert.equal((await owner.invoke(request)).code,'host-scope-denied');
    assert.equal((await proxy.invoke(request,{hostKind:'codex'})).code,'host-scope-denied');
    assert.deepEqual(calls,['ownsTargets']);
  }
  const allowed = await owner.invoke({method:'runs.queue.get',params:{sessionId:ref.sessionId}},{hostKind:'antigravity'});
  assert.ok(!allowed?.code);
});

test('embedded panel passes model and explicit effort reset through subagent_run', async () => {
  const requests = [];
  const call = createPanelCall({
    getHostCapabilities:()=>({serverResources:{},serverTools:{}}), getHostContext:()=>({}),
    async callServerTool({name,arguments:args}) {
      assert.equal(name,'subagent_run');
      const value = await dispatchFollowUp({enqueue:p=>{requests.push(p);return {queued:{item:{revision:'1'}}};}},args);
      return {content:[{type:'text',text:JSON.stringify(value)}]};
    }
  });
  await call('runs.enqueue',{sessionId:'s',prompt:'p',model:'o3',effort:'',commandId:'cmd'});
  assert.deepEqual([requests[0].model,requests[0].effort,requests[0].commandId],['o3','','cmd']);
});

for (const backend of ['claude','codex']) test(backend+' failed resume records only run route and ignores stale confirmation', async t => {
  const {orch,run,finish,db,adapter} = await fixture(t,null,backend);
  const ref = await run(undefined,{effort:'high'});
  await finish(ref);
  const before = await db.call('getSession',ref);
  const execute = adapter.execute;
  adapter.execute = async () => {throw Error('launch failed');};
  const failed = await finish(await orch.run({sessionId:ref.sessionId,prompt:'bad',model:'bad-model',effort:''}));
  assert.equal(failed.status,'failed');
  assert.equal(failed.model,'bad-model');
  await db.call('updateSessionBackendId',{sessionId:ref.sessionId,expectedRunId:failed.runId,model:'late',effort:''});
  assert.equal((await db.call('getSession',ref)).model,before.model);
  adapter.execute = execute;
  const next = await finish(await orch.run({sessionId:ref.sessionId,prompt:'again'}));
  assert.deepEqual([next.model,next.effort],[before.model,before.effort]);
  await db.call('updateSessionBackendId',{sessionId:ref.sessionId,expectedRunId:failed.runId,model:'late',effort:''});
  const after = await db.call('getSession',ref);
  assert.deepEqual([after.model,after.effort],[before.model,before.effort]);
});

test('resume and enqueue distinguish missing fields from resets and reject invalid routes', async t => {
  const {orch,run,finish,db} = await fixture(t,null,'codex');
  const ref = await run(undefined,{effort:'high'});
  await finish(ref);
  const args = {sessionId:ref.sessionId,prompt:'again'};
  for (const field of ['model','effort']) {
    const request = {...args,idempotencyKey:'resume-'+field};
    await finish(await orch.run(request));
    await assert.rejects(orch.run({...request,[field]:''}),{code:'idempotency-conflict'});
    for (const op of ['run','enqueue']) await assert.rejects(orch[op]({...args,[field]:'--bad value'}),{code:'invalid-params'});
  }
  orch._scheduleFollowUp = () => {};
  for (const field of ['effort','model']) {
    const request = {...args,commandId:'enqueue-'+field};
    const res = await orch.enqueue({...request,[field]:''});
    assert.deepEqual(res.queued.item.modelChange,{[field]:''});
    await assert.rejects(orch.enqueue(request),{code:'idempotency-conflict'});
    assert.deepEqual((await db.call('getQueuedFollowUp',{sessionId:ref.sessionId,readyOnly:true})).modelChange,{[field]:''});
    await orch.cancelQueuedFollowUp({sessionId:ref.sessionId,itemId:res.queued.item.itemId,expectedRevision:res.queued.item.revision});
  }
});

for (const op of ['run','fork','enqueue','steer']) test('history holds archive reservation until RPC finishes before '+op, async t => {
  const {orch,adapter,run,finish,db} = await fixture(t,null,'codex');
  const ref = await run();
  await finish(ref);
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const rpc = {request: async m=>{
    if (m==='thread/list') return {data:[owned('thread')]};
    if (m==='threadSection/list') return {data:[]};
    assert.equal(m,'thread/archive');
    entered.resolve();
    await gate.promise;
  }};
  adapter.history = (s,action,busy,reserve)=>manageHistory(rpc,cfg,action,busy,reserve);
  const owner = new UiRpcRouter({orchestrator:orch,settingsStore:orch.settingsStore});
  const archive = ()=>owner.invoke({method:'codex.history.organize',params:{action:'archive_completed'}},{hostKind:'antigravity'});
  orch.startingSessionRuns.add(ref.sessionId);
  assert.equal((await archive()).processed,0);
  orch.startingSessionRuns.delete(ref.sessionId);
  const batch = archive();
  await entered.promise;
  const first = orch.codexThreadLocks.get('thread');
  let done = false;
  orch._scheduleFollowUp = () => {};
  adapter.execute = async ctx => {
    await ctx.onBackendSessionId(ctx.isFork?'child':'thread');
    return {status:'completed',finalText:'ok'};
  };
  const calls = t.mock.method(db,'call');
  const submission = orch[op]({sessionId:ref.sessionId,prompt:'next'}).then(r=>{done=true;return r;});
  try {
    await until(()=>orch.codexThreadLocks.get('thread')!==first);
    assert.equal(done,false);
    assert.equal(calls.mock.calls.some(c=>c.arguments[0]==='promoteQueuedFollowUp'),false);
    assert.equal((await orch.getQueuedFollowUp(ref)).queuedFollowUps.length,0);
  } finally { gate.resolve(); }
  assert.equal((await batch).processed,1);
  const result = await submission;
  if (result.runId) await finish(result);
  if (op==='steer') assert.equal((await orch.getQueuedFollowUp(ref)).queued.text,'next');
  if (op==='fork') {
    const child = await db.call('getSession',result);
    assert.deepEqual([child.startFingerprint.model,child.startFingerprint.effort],[child.model,child.effort]);
  }
  assert.equal(orch.codexThreadLocks.size,0);
});

test('thread lookup stops at match, grouping shares creation per home and skipped counts only targets', async () => {
  let creates = 0;
  const rpc = {codexHome:'/one',async request(m,p) {
    if (m==='thread/list') {
      assert.equal(p.cursor,null);
      return {data:[owned('a'),{...owned('b'),sectionId:'s'}],nextCursor:p.archived?'unused':null};
    }
    if (m==='threadSection/list') return {data:[]};
    if (m==='threadSection/create') { creates++; return {section:{id:'s'}}; }
  }};
  assert.equal(await restoreThread(rpc,'a'),true);
  await Promise.all([groupThread(rpc,owned('a'),cfg),groupThread(rpc,owned('b'),cfg),
    groupThread({...rpc,codexHome:'/two'},owned('c'),cfg)]);
  assert.equal(creates,2);
  const grouped = {...rpc,request:(m,p)=>m==='threadSection/list'?{data:[{id:'s',name:'Tensa'}]}:rpc.request(m,p)};
  const result = await manageHistory(grouped,cfg,'move_to_section',async()=>new Set());
  assert.equal(result.skipped,0);
  assert.equal(result.processed,1);
});

test('managed rollout reads a long UTF-8 metadata line only within its bound', async t=>{
  const {cwd} = await fixture(t);
  const file = join(cwd,'rollout.jsonl');
  const write = n=>writeFileSync(file,JSON.stringify({type:'session_meta',text:'文'.repeat(n),payload:owned('t')})+'\n{');
  write(80000);
  assert.equal(managedRollout(file,'t'),true);
  write(1500000);
  assert.equal(managedRollout(file,'t'),false);
});

test('first turn queues even before native ID and temporary first turn stays fresh', async t=>{
  const {store,session,calls,byId,input} = composer(t);
  Object.assign(session,{backendSessionId:'',status:'running'});
  store.state.details.get('s').runs[0].status='running';
  store.canEnqueueFollowUp=()=>true;
  store.enqueueFollowUp=async p=>{calls.push(p);return {queued:{revision:'1'}};};
  byId('composer-send').props.onClick();
  await until(()=>calls.length);
  assert.equal(calls[0].sessionId,'s');
  assert.equal(calls[0].expectedRunId,'r');
  session.startFingerprint={ephemeral:true};
  assert.match(input().props.placeholder,/带摘要新开会话/);
});

for (const via of ['retry','send','enter']) test('lost receipt reuses the frozen dispatch via '+via, async t=>{
  const {store,chooseCodex,render,byId,calls,input} = composer(t);
  let reads=0;
  store.loadHandoffPackage=async()=>({summaryPrompt:'summary '+ ++reads});
  store.request=async (m,p)=>{calls.push(p);if(calls.length===1) throw Error('lost');return {sessionId:'new',runId:'new'};};
  chooseCodex();
  byId('composer-send').props.onClick();
  await until(()=>calls.length);
  const alert=findAll(render(),n=>n.props.className==='asub-alert')[0];
  assert.deepEqual(alert.children.map(n=>n.props.className),['asub-hist-mark','asub-alert-body','asub-action-error-close']);
  const body=alert.children[1];
  assert.ok(findAll(body,n=>n.props.role==='alert').length);
  if (via==='retry') await findAll(body,n=>n.type==='button' && textOf(n)==='重试')[0].props.onClick();
  if (via==='send') byId('composer-send').props.onClick();
  if (via==='enter') input().props.onKeyDown({key:'Enter',preventDefault(){}});
  await until(()=>calls.length===2);
  assert.equal(reads,1);
  assert.ok(calls[0].idempotencyKey);
  assert.deepEqual(calls[1],calls[0]);
});

for (const edit of ['text','backend','inherit']) test('editing '+edit+' clears handoff error and invalidates old retry',async t=>{
  const {store,chooseCodex,render,byId,calls} = composer(t);
  store.loadHandoffPackage=async()=>({summaryPrompt:'summary',canInheritWorktree:true,expectedSnapshotHash:'a'.repeat(64)});
  store.request=async (m,p)=>{calls.push(p);throw Error('lost');};
  chooseCodex();
  await byId('route-preview').props.onClick();
  await byId('workspace-handoff-submit').props.onClick();
  const retry=()=>findAll(render(),n=>n.type==='button' && textOf(n)==='重试')[0];
  const old=retry().props.onClick;
  const panel=byId('workspace-handoff');
  if(edit==='text') byId('workspace-handoff-input').props.onChange({target:{value:'changed'}});
  if(edit==='backend') findAll(panel,n=>n.type==='select')[0].props.onChange({target:{value:'claude'}});
  if(edit==='inherit') findAll(panel,n=>n.props.name==='handoff-mode')[1].props.onChange();
  assert.equal(retry(),undefined);
  await old();
  assert.equal(calls.length,1);
});

test('docked picker styles reach the workspace and fit respects its header, margins, keyboard and disabled state', t=>{
  assert.ok(NATIVE_STYLES.includes(':is(#app,.asub-page,.asub-ws) .asub-pick{'));
  assert.ok(NATIVE_STYLES.includes(':is(#app,.asub-page,.asub-ws) .asub-seg'));
  assert.ok(NATIVE_STYLES.includes('.asub-composer-meta .asub-pick{flex:1 1 0;min-width:72px}'));
  const {R,expand,flushEffects,unmount} = createMiniReact();
  const {picker}=createUnifiedModelPicker({UI:createUiKit({React:R})});
  const previous=globalThis.getComputedStyle;
  globalThis.getComputedStyle=()=>({getPropertyValue:k=>k==='--asub-ws-head-h'?'66px':''});
  t.after(()=>{unmount(); if(previous) globalThis.getComputedStyle=previous; else delete globalThis.getComputedStyle;});
  const render=disabled=>expand(picker({workspace:true,disabled},()=>null));
  render(false).children[0].props.onClick();
  const tree=render(false);
  let focus=false;
  const box={style:{},closest:()=>({getBoundingClientRect:()=>({width:300,left:50,right:350,top:10,bottom:600})}),
    getBoundingClientRect:()=>({height:500,right:450}),
    querySelectorAll:selector=>selector==='.asub-pick-row:not(:disabled)'?[{focus(){focus=true;}}]:[]};
  tree.children[0].props.ref.current={getBoundingClientRect:()=>({left:85,top:450,bottom:480})};
  tree.children[1].props.ref.current=box;
  flushEffects();
  assert.equal(box.style.maxHeight,'356px');
  assert.equal(box.style.left,'-23px');
  tree.props.onKeyDown({key:'ArrowDown',preventDefault(){}});
  assert.equal(focus,true);
  render(true);flushEffects();
  assert.equal(render(true).children[0].props['aria-expanded'],false);
});

test('home picker clears upward positioning when the container grows',t=>{
  const {R,expand,flushEffects,unmount} = createMiniReact();
  const {picker}=createUnifiedModelPicker({UI:createUiKit({React:R})});
  let fit, bottom=420;
  const old=globalThis.ResizeObserver;
  globalThis.ResizeObserver=class {constructor(cb){fit=cb;} observe(){} disconnect(){}};
  t.after(()=>{unmount();if(old) globalThis.ResizeObserver=old;else delete globalThis.ResizeObserver;});
  const render=()=>expand(picker({},()=>null));
  render().children[0].props.onClick();
  const tree=render();
  const box={style:{},closest:()=>({getBoundingClientRect:()=>({top:0,bottom,right:600})}),
    getBoundingClientRect:()=>({height:200,right:360})};
  tree.children[0].props.ref.current={getBoundingClientRect:()=>({top:340,bottom:370})};
  tree.children[1].props.ref.current=box;
  flushEffects();
  assert.equal(box.style.top,'auto');
  bottom=800;
  fit();
  assert.deepEqual([box.style.top,box.style.bottom],['','']);
});

test('explicit reset persists in a confirmed run, historical handoff and fork fingerprint',async t=>{
  const {run,orch,finish,db,adapter} = await fixture(t,null,'codex');
  const ref=await run(undefined,{effort:'high'});
  await finish(ref);
  const resume = change=>orch.run({sessionId:ref.sessionId,prompt:'again',...change});
  const cleared=await finish(await resume({model:'',effort:''}));
  assert.deepEqual([cleared.model,cleared.effort],['','']);
  adapter.execute=async ctx=>{
    await ctx.onBackendSessionId(ctx.isFork?'child':'thread');
    return {status:'completed',finalText:'ok'};
  };
  const child=await orch.fork({sessionId:ref.sessionId,prompt:'branch'});
  await finish(child);
  const {startFingerprint:fp}=await db.call('getSession',child);
  assert.deepEqual([fp.model,fp.effort],['','']);
  await finish(await resume({model:'gpt-5.4',effort:'high'}));
  const pkg=await buildHandoffPackage(orch,{runId:cleared.runId});
  const session=await db.call('getSession',ref);
  assert.equal(session.model,'gpt-5.4');
  assert.deepEqual([pkg.model,pkg.effort],['','']);
  const source=handoffParams(session,{...pkg,text:pkg.summaryPrompt},session.cwd);
  const next=resetCrossBackendHandoffParams(source,'codex',{options:['read-only']},false);
  assert.deepEqual([next.model,next.effort],['','']);
});

test('unsupported grouping is cached, concurrency and pending jobs are bounded', async ()=>{
  let calls=0;
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  scheduleGrouping('legacy',async()=>{calls++;throw Object.assign(Error('unsupported'),{code:-32601});});
  await tick();
  scheduleGrouping('legacy',async()=>{calls++;});
  await tick();
  assert.equal(calls,1);
  const hold=Promise.withResolvers();
  let count=0;
  for(let i=0;i<60;i++) scheduleGrouping('modern',async()=>{count++; await hold.promise;});
  assert.equal(count,2);
  hold.resolve();
  await tick();
  assert.equal(count,34);
});

test('history caps an endless unique cursor stream',async()=>{
  let calls=0;
  await assert.rejects(restoreThread({request:async()=>({data:[],nextCursor:String(++calls)})},'missing'),/分页/);
  assert.equal(calls,100);
});

test('failed route is not offered as the workspace default',t=>{
  const {store,byId}=composer(t);
  Object.assign(store.state.details.get('s').runs[0],{status:'failed',model:'unconfirmed-model',effort:'xhigh'});
  assert.doesNotMatch(textOf(byId('workspace-model')),/unconfirmed-model|超高/);
});

test('successful fork consumes the source permission even if list refresh fails',async t=>{
  const {store,render,byId}=composer(t);
  byId('perm-trigger').props.onClick();
  byId('perm-opt-workspace-exec').props.onClick();
  assert.equal(byId('perm-trigger').props['data-overridden'],'true');
  store.refreshSessions=async()=>{throw Error('offline');};
  findAll(render(),n=>n.props['aria-label']==='分叉')[0].props.onClick();
  await findAll(render(),n=>n.type==='button' && textOf(n)==='确认分叉')[0].props.onClick();
  assert.equal(byId('perm-trigger').props['data-overridden'],undefined);
});

test('a model change can go to the daemon even with a pending local queue item',async t=>{
  const {store,session,byId,input,render,calls}=composer(t);
  session.status='running';
  store.state.details.get('s').runs[0].status='running';
  store.canEnqueueFollowUp=()=>false;
  byId('composer-send').props.onClick();
  input().props.onChange({target:{value:'again',style:{}}});
  assert.equal(byId('composer-send').props.disabled,true);
  store.canEnqueueFollowUp=()=>true;
  store.enqueueFollowUp=async p=>{calls.push(p);return {queued:{revision:'2'}};};
  byId('workspace-model').props.onClick();
  const rows=findAll(render(),n=>n.props.className==='asub-pick-row');
  rows.find(n=>textOf(n).includes('Haiku')).props.onClick();
  assert.equal(byId('composer-send').props.disabled,false);
  byId('composer-send').props.onClick();
  await until(()=>calls.length);
  assert.match(calls[0].model,/haiku/);
});

test('first-turn enqueue before backend ID travels through the owner and SQLite, then resumes on the confirmed thread', async t => {
  const {orch, run, finish, adapter, db} = await fixture(t, null, 'codex');
  const gate = Promise.withResolvers();
  const seen = [];
  adapter.execute = async ctx => {
    seen.push([ctx.turn,ctx.backendSessionId,ctx.model,ctx.effort]);
    if (ctx.turn === 1) await gate.promise;
    await ctx.onBackendSessionId('confirmed');
    return {status:'completed',finalText:'done'};
  };
  const first = await run(undefined,{effort:'high'});
  const router = new UiRpcRouter({orchestrator:orch});
  try {
    await until(()=>seen.length);
    assert.ok(!(await db.call('getSession',first)).backendSessionId);
    const reply = await router.invoke({method:'runs.enqueue',params:{
      sessionId:first.sessionId,expectedRunId:first.runId,prompt:'follow',effort:'',commandId:'before-id'
    }},{hostKind:'antigravity'});
    assert.deepEqual(reply.queued.item.modelChange,{effort:''});
  } finally { gate.resolve(); await finish(first); }
  await until(()=>seen.length===2);
  await finish({runId:(await db.call('getSession',first)).latestRunId});
  assert.deepEqual(seen[1],[2,'confirmed',seen[0][2],'']);
});

test('archived rollout stops scanning, closes directory, uses LRU and follows an unarchive',async t=>{
  const {cwd}=await fixture(t);
  const old=process.env.CODEX_HOME;
  const archive=join(cwd,'archived_sessions');
  const file='rollout-archive-hit.jsonl';
  const path=join(archive,file);
  mkdirSync(archive);
  mkdirSync(join(archive,'dir-archive-hit.jsonl'));
  writeFileSync(path,'');
  const open=t.mock.method(fs,'opendirSync');
  const list=t.mock.method(fs,'readdirSync');
  syncBuiltinESMExports();
  try {
    process.env.CODEX_HOME=cwd;
    resetCodexRolloutPathCache();
    assert.equal(findCodexRolloutFile('archive-hit'),path);
    assert.equal(codexRolloutPathCacheSize(),1);
    const scans=()=>open.mock.calls.filter(c=>c.arguments[0]===archive);
    assert.equal(scans().length,1);
    assert.throws(()=>scans()[0].result.readSync(),{code:'ERR_DIR_CLOSED'});
    assert.equal(findCodexRolloutFile('archive-hit'),path);
    assert.equal(scans().length,1);
    const dest=join(cwd,'sessions','2026','12','28');
    mkdirSync(dest,{recursive:true});
    renameSync(path,join(dest,file));
    assert.equal(findCodexRolloutFile('archive-hit'),join(dest,file));
    assert.equal(scans().length,2);
    assert.equal(list.mock.calls.some(c=>c.arguments[0]===archive),false);
    assert.equal(codexRolloutPathCacheSize(),1);
  } finally {
    open.mock.restore();
    list.mock.restore();
    syncBuiltinESMExports();
    resetCodexRolloutPathCache();
    if (old===undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME=old;
  }
});

for (const op of ['run','fork','enqueue','steer']) {
  test('uncertain archive stops the batch and holds the reservation through child exit / '+op,async t=>{
    const {orch,run,adapter,finish,cwd}=await fixture(t,null,'codex');
    const ref=await run();
    await finish(ref);
    orch._scheduleFollowUp=()=>{};
    adapter.execute=async ctx=>{
      await ctx.onBackendSessionId(ctx.isFork?'child':'thread');
      return {status:'completed',finalText:'ok'};
    };
    const script=join(cwd,'maintenance.cjs');
    const trace=join(cwd,'writes');
    const interrupted=op==='steer';
    writeFileSync(script,`
      const fs=require('node:fs');
      const trace=${JSON.stringify(trace)};
      const send=(id,result)=>console.log(JSON.stringify({id,result}));
      let pending;
      process.on('SIGTERM',()=>{
        fs.writeFileSync(trace+'.stopping','1');
        setTimeout(()=>{
          if (!${interrupted}) send(pending,{});
          fs.writeFileSync(trace+'.late','1');
          setTimeout(()=>process.exit(0),60);
        },80);
      });
      require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
        const {method,id,params}=JSON.parse(line);
        if (method==='initialize') send(id,{});
        if (method==='thread/list') send(id,{data:['thread','later'].map(id=>({id,originator:'agy_subagents'}))});
        if (method==='threadSection/list') send(id,{data:[]});
        if (method==='thread/archive') {
          pending=id;
          fs.appendFileSync(trace,params.threadId+'\\n');
          fs.writeFileSync(trace+'.pid',String(process.pid));
          setInterval(()=>{},1000);
          if (${interrupted}) setTimeout(()=>process.stdout.end(),150);
        }
      });
    `);
    const alive=()=>{
      try { process.kill(Number(readFileSync(trace+'.pid','utf8')),0); return true; }
      catch(err) { if (err.code==='ESRCH') return false; throw err; }
    };
    let releasedWhileAlive;
    const batch=withHistoryServer({codexBin:{command:process.execPath,prefixArgs:[script]},env:process.env},rpc=>{
      const request=rpc.request;
      rpc.request=(m,p,ms)=>request(m,p,m==='thread/archive'&&!interrupted?150:ms);
      return manageHistory(rpc,cfg,'archive_completed',()=>orch.busyCodexThreads(),async id=>{
        const release=await orch.reserveCodexThread(id);
        return ()=>{ releasedWhileAlive=alive(); release(); };
      });
    });
    await until(()=>existsSync(trace+'.pid'));
    const held=orch.codexThreadLocks.get('thread');
    let accepted=false;
    const waiting=orch[op]({sessionId:ref.sessionId,prompt:'next'}).then(r=>{accepted=true;return r;});
    await until(()=>orch.codexThreadLocks.get('thread')!==held);
    await until(()=>existsSync(trace+'.stopping'));
    assert.equal(accepted,false);
    const result=await batch;
    const response=await waiting;
    if (response.runId) await finish(response);
    assert.equal(releasedWhileAlive,false);
    assert.ok(existsSync(trace+'.late'));
    assert.equal(readFileSync(trace,'utf8'),'thread\n');
    assert.deepEqual([result.processed,result.skipped,result.failed,result.uncertain],[0,1,0,1]);
    assert.equal(orch.codexThreadLocks.size,0);
  });
}

test('definite archive refusal counts as failed and allows subsequent targets',async()=>{
  const rpc={async request(m,p){
    if(m==='thread/list') return {data:[owned('failed'),owned('ok')]};
    if(m==='threadSection/list') return {data:[]};
    if(p.threadId==='failed') throw Object.assign(Error('refused'),{code:-32600});
  }};
  const result=await manageHistory(rpc,cfg,'archive_completed',async()=>new Set());
  assert.deepEqual([result.processed,result.skipped,result.failed,result.uncertain??0],[1,0,1,0]);
});

for (const change of ['edit','route','refused','wake']) test('fresh send discards the frozen binding after '+change,async t=>{
  const {store,chooseCodex,byId,input,calls,render,session}=composer(t);
  if(change==='wake') session.conversationId='parent';
  let reads=0;
  store.loadHandoffPackage=async()=>({summaryPrompt:'summary '+ ++reads});
  store.request=async (m,p)=>{
    calls.push(p);
    if(calls.length===1) throw Object.assign(Error('no receipt'),{code:change==='refused'?'invalid-params':'outcome-unknown'});
    return {sessionId:'new',runId:'new'};
  };
  chooseCodex();
  byId('composer-send').props.onClick();
  await until(()=>calls.length);
  if(change==='wake') byId('wake-parent-toggle').props.onClick();
  if(change==='edit') input().props.onChange({target:{value:'edited',style:{}}});
  if(change==='route'){
    if(!byId('workspace-model').props['aria-expanded']) byId('workspace-model').props.onClick();
    const choices=findAll(render(),n=>n.props['aria-label']==='后端')[0];
    findAll(choices,n=>n.type==='button'&&textOf(n).startsWith('Claude'))[0].props.onClick();
    const restored=findAll(render(),n=>n.props['aria-label']==='后端')[0];
    findAll(restored,n=>n.type==='button'&&textOf(n)==='Codex')[0].props.onClick();
    assert.match(textOf(byId('workspace-model')),/Codex/);
  }
  byId('composer-send').props.onClick();
  await until(()=>calls.length===2);
  assert.equal(reads,2);
  assert.notEqual(calls[1].idempotencyKey,calls[0].idempotencyKey);
  assert.match(calls[1].prompt,/summary 2/);
  if(change==='wake') assert.deepEqual(calls.map(p=>p.notifyOnComplete),[true,false]);
});

test('idle steer rechecks session archival under its reservation before promoting a follow-up',async t=>{
  const {orch,run,finish,db}=await fixture(t,null,'codex');
  const ref=await run();
  await finish(ref);
  const release=await orch.reserveCodexThread('thread');
  const held=orch.codexThreadLocks.get('thread');
  const calls=t.mock.method(db,'call');
  const pending=orch.steer({sessionId:ref.sessionId,prompt:'stale'});
  try {
    await until(()=>orch.codexThreadLocks.get('thread')!==held);
    await db.call('setSessionArchived',{sessionId:ref.sessionId,archived:true});
  } finally { release(); }
  await assert.rejects(pending,{code:'session-archived'});
  assert.equal(calls.mock.calls.some(c=>c.arguments[0]==='promoteQueuedFollowUp'),false);
  assert.equal(orch.codexThreadLocks.size,0);
});

const blockerEvent = () => ({
  type: 'blocker_question',
  payload: {
    questionId: 'q1',
    summary: '请选择',
    questions: [{ question: '选择颜色', options: ['红色', '蓝色'], allowCustom: false }]
  }
});

for (const backend of ['agy','gemini-desktop']) {
  test('blocker question card submits explicit answer cleanly on '+backend, async t => {
    const {R,expand}=createMiniReact();
    const UI=createUiKit({React:R});
    const store=createRpcStore();
    t.after(()=>store.dispose());
    const session={sessionId:'s',backendSessionId:'native',backend,cwd:'/project',model:backend==='agy'?'default':'neon',
      latestRunId:'r',status:'input_required',permission:'read-only'};
    store.state.sessions=[session];
    store.state.details.set('s',{session,runs:[{runId:'r',status:'input_required'}]});
    store.state.runEvents.set('r',[blockerEvent()]);
    store.state.settings=createDefaultSettings();
    store.state.status={supportedMethods:['runs.handoff','sessions.handoffSummary']};
    const calls=[];
    store.request=async (m,p)=>{ calls.push([m,p]); return {runId:'r2',sessionId:'s'}; };
    store.loadSessionDetail=async ()=>{};
    store.refreshSessions=async ()=>{};
    const {SubagentWorkspaceView}=createWorkspaceView({UI,store,Widgets:createSharedWidgets(UI),adapter:{currentConversationId:()=>''}});
    const render=()=>expand(R.createElement(SubagentWorkspaceView,{initialSessionId:'s'}));
    const input=()=>findAll(render(),n=>n.props.className==='asub-input no-focus-ring')[0];
    assert.equal(input(),undefined,'the question is the only place to type');
    findByTestId(render(),'agysub-blocker-fill').props.onClick();
    input().props.onChange({target:{value:'草稿保留',style:{}}});
    const card=()=>findByTestId(render(),'agysub-blocker-card');
    const radios=()=>findAll(card(),n=>n.type==='input'&&n.props.type==='radio');
    assert.equal(radios().length,2);
    radios()[0].props.onChange({target:{checked:true,value:true}});
    await card().props.onSubmit({preventDefault(){}});
    assert.equal(calls.length,1);
    assert.equal(calls[0][0],'runs.start');
    assert.match(calls[0][1].prompt,/红色/);
    assert.equal(input().props.value,'草稿保留');
  });
}

test('explicit answer card stays isolated from composer pending fresh ticket and freezes its own retries', async t => {
  const {store,session,chooseCodex,byId,input,calls,render}=composer(t);
  session.status='input_required';
  store.state.details.get('s').runs=[{runId:'r',status:'input_required'}];
  store.state.runEvents.set('r',[blockerEvent()]);
  let reads=0;
  store.loadHandoffPackage=async()=>({summaryPrompt:'摘要 '+ ++reads});
  store.request=async (m,p)=>{
    calls.push(p);
    if (calls.length <= 2) throw Object.assign(Error('lost'),{code:'outcome-unknown'});
    return {runId:'r2',sessionId:'s2'};
  };
  chooseCodex();
  byId('composer-send').props.onClick();
  await until(()=>calls.length===1);
  assert.match(calls[0].prompt,/继续/);
  const card=()=>byId('blocker-card');
  const radios=()=>findAll(card(),n=>n.type==='input'&&n.props.type==='radio');
  radios()[0].props.onChange({target:{checked:true,value:true}});
  await card().props.onSubmit({preventDefault(){}});
  assert.equal(calls.length,2);
  assert.match(calls[1].prompt,/红色/);
  assert.notEqual(calls[1].idempotencyKey,calls[0].idempotencyKey);
  assert.equal(input().props.value,'继续');
  await card().props.onSubmit({preventDefault(){}});
  assert.equal(calls.length,3);
  assert.equal(calls[2].idempotencyKey,calls[1].idempotencyKey);
  assert.equal(reads,2);
  findAll(render(),n=>n.props.role==='option')[0].props.onClick();
  assert.equal(input().props.value,'继续');
});

test('editing blocker answer invalidates stale retry/direct callbacks and generates a new idempotency key', async t => {
  const {store,session,chooseCodex,byId,calls,render}=composer(t);
  session.status='input_required';
  store.state.details.get('s').runs=[{runId:'r',status:'input_required'}];
  store.state.runEvents.set('r',[blockerEvent()]);
  let reads=0;
  store.loadHandoffPackage=async()=>{
    reads++;
    if (reads===1) throw Object.assign(Error('摘要读取失败'),{code:'rpc-timeout'});
    return {summaryPrompt:'摘要 '+reads};
  };
  store.request=async (m,p)=>{
    calls.push(p);
    if (calls.length===1) throw Object.assign(Error('lost'),{code:'outcome-unknown'});
    return {runId:'r2',sessionId:'s2'};
  };
  chooseCodex();
  const card=()=>byId('blocker-card');
  const radios=()=>findAll(card(),n=>n.type==='input'&&n.props.type==='radio');
  const findBtn=prefix=>findAll(render(),n=>n.type==='button'&&textOf(n).startsWith(prefix))[0];
  // 1) Summary read failure -> capture stale retry & direct buttons, then edit answer
  radios()[0].props.onChange({target:{checked:true,value:true}});
  await card().props.onSubmit({preventDefault(){}});
  const staleDirect=findBtn('忽略摘要');
  const staleRetry1=findBtn('重试');
  assert.ok(staleDirect && staleRetry1);
  radios()[1].props.onChange({target:{checked:true,value:true}});
  assert.equal(findBtn('忽略摘要'),undefined);
  assert.equal(findBtn('重试'),undefined);
  await staleDirect.props.onClick();
  await staleRetry1.props.onClick();
  assert.equal(calls.length,0);
  // 2) Lost receipt -> capture stale retry button, edit answer back to 红色 -> stale retry is inert & new submit gets fresh key
  await card().props.onSubmit({preventDefault(){}});
  assert.equal(calls.length,1);
  assert.match(calls[0].prompt,/蓝色/);
  const staleRetry2=findBtn('重试');
  assert.ok(staleRetry2);
  radios()[0].props.onChange({target:{checked:true,value:true}});
  assert.equal(findBtn('重试'),undefined);
  await staleRetry2.props.onClick();
  assert.equal(calls.length,1);
  await card().props.onSubmit({preventDefault(){}});
  assert.equal(calls.length,2);
  assert.match(calls[1].prompt,/红色/);
  assert.notEqual(calls[1].idempotencyKey,calls[0].idempotencyKey);
  assert.equal(reads,3);
});

test('model picker closes on document Escape after Tab leaves the menu and removes its listener', t => {
  const { R, expand, flushEffects, unmount } = createMiniReact();
  const { picker } = createUnifiedModelPicker({ UI: createUiKit({ React: R }) });
  const previous = globalThis.document;
  const doc = globalThis.document = new EventTarget();
  t.after(() => {
    unmount();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  const render = () => expand(picker({ workspace: true }, () => null));
  const trigger = render().children[0];
  assert.ok(trigger.props.className.includes('no-focus-ring'));
  trigger.props.onClick();
  const tree = render();
  const button = { focus() { doc.activeElement = button; } };
  tree.children[0].props.ref.current = button;
  flushEffects();
  doc.activeElement = { tagName: 'INPUT' };
  const escape = composing => Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape', isComposing: composing });
  assert.equal(doc.dispatchEvent(escape(true)), true);
  assert.equal(render().children[0].props['aria-expanded'], true);
  assert.equal(doc.dispatchEvent(escape(false)), false);
  assert.equal(doc.activeElement, button);
  assert.equal(render().children[0].props['aria-expanded'], false);
  flushEffects();
  assert.equal(doc.dispatchEvent(escape(false)), true);
});
