import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import http from 'node:http';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { fixture, cmd } from './m1-harness.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { CdpHostBridge } from '../src/core/cdp-bridge.mjs';
import { UiRpcRouter, SUPPORTED_UI_RPC_METHODS } from '../src/core/ui-router.mjs';
import { buildHandoffPackage } from '../src/core/handoff-builder.mjs';
import { reserveDerivation } from '../src/core/orchestrator-worktree.mjs';
import { captureRunSnapshot } from '../src/core/handoff-snapshot.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createMiniReact, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { failureHint } from '../src/shared/failure-guide.mjs';
import { maskHandoffPaths, toPublicHandoffPackage } from '../src/shared/handoff-contract.mjs';

const denied = 'host-scope-denied';
const read = path => readFileSync(path,'utf8');
async function setup(t, execute, backend) {
  const f = await fixture(t,execute,backend);
  const { orch, db, cwd, run, finish } = f;
  const git = (...args) => execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  git('init','-qb','main');
  writeFileSync(join(cwd,'file'),'base\n');
  writeFileSync(join(cwd,'.gitignore'),'ignored\n');
  git('add','.');
  git('-c','user.name=test','-c','user.email=t@example.com','commit','-qm','base');
  const router = new UiRpcRouter({orchestrator:orch,settingsStore:orch.settingsStore,eventBus:orch.eventBus});
  const daemon = new SubagentsDaemon({dataDir:orch.paths.root,uiToken:'sidecar'});
  Object.assign(daemon,{db,orchestrator:orch,uiRouter:router,isOwner:true});
  daemon.consoleSessions.set('console',{expiresAt:Date.now()+60000});
  const source = async (ownerKey='',verifyCommands,extra={}) => {
    const ref = await run(verifyCommands,{ownerKey,permission:verifyCommands?'full-access':'read-only',
      worktree:true,worktreeBase:'head',...extra});
    const row = await finish(ref);
    const pkg = await buildHandoffPackage(orch,{runId:ref.runId});
    const params = {backend:'claude',prompt:'继续',permission:'read-only',worktree:true,
      worktreeFromSessionId:ref.sessionId,worktreeFromRunId:ref.runId,expectedSnapshotHash:pkg.continuation.sourceSnapshotHash};
    return {ref,row,pkg,params};
  };
  const store = () => {
    const receipts=[];
    const rpc = createRpcStore({transport:async line=>{
      const req = JSON.parse(line);
      const reply=await router.invoke(req,{hostKind:'workbench'});
      if(req.method==='runs.start') receipts.push({params:req.params,reply});
      rpc.receive(req.id,reply);
    }});
    t.after(()=>rpc.dispose());
    rpc.state.settings = f.settings;
    rpc.state.status = {supportedMethods:SUPPORTED_UI_RPC_METHODS,backendHealth:orch.getBackendHealth()};
    rpc.receipts=receipts;
    return rpc;
  };
  return {...f,git,daemon,source,store,router};
}

// Unix socket pairs supplied by child_process avoid binding a listening address.
// Inject only the peer handshake and route actual JSON lines through both daemon endpoints.
function channel(t,daemon,role,capabilities={memoryIsolationV1:true,handoffV1:true,verificationV1:true}) {
  const frames = [];
  const dispatch=daemon._processUdsMessage.bind(daemon);
  t.mock.method(daemon,'_processUdsMessage',async (msg,ctx)=>{
    if(msg.type!=='hello') return dispatch(msg,ctx);
    ctx.setAuthenticated({role,hostKind:'antigravity',ownerKey:''});
    ctx.sendLine({type:'hello_ack',ok:true,capabilities});
  });
  t.mock.method(net,'createConnection',path=>{
    assert.equal(path,daemon.paths.daemonSock);
    const relay = spawn(process.execPath,['-e',`
      const {Socket}=require('net');
      const pair=fd=>new Socket({fd,readable:true,writable:true});
      const a=pair(3), b=pair(4);
      a.pipe(b); b.pipe(a);
    `],{stdio:['ignore','ignore','inherit','pipe','pipe']});
    const [client,server] = relay.stdio.slice(3);
    t.after(()=>{ client.destroy(); server.destroy(); relay.kill(); });
    server.on('end',()=>server.end());
    daemon._handleUdsConnection(server);
    let bytes=0;
    client.on('data',chunk=>{
      bytes+=chunk.length;
      if(chunk.at(-1)===10) { frames.push(bytes); bytes=0; }
    });
    queueMicrotask(()=>client.emit('connect'));
    return client;
  });
  return frames;
}
function post(daemon,token,body) {
  const [client,server] = duplexPair();
  http.createServer((req,res)=>daemon._handleHttp(req,res)).emit('connection',server);
  return new Promise((resolve,reject)=>{
    const req=http.request({method:'POST',path:'/api/runs',headers:{'x-sidecar-token':token,connection:'close'},
      createConnection:()=>client},res=>{
      let text='';
      res.on('data',chunk=>{text+=chunk;});
      res.on('end',()=>resolve({...JSON.parse(text),httpStatus:res.statusCode}));
    });
    req.on('error',reject);
    req.end(typeof body==='string'?body:JSON.stringify(body));
  });
}

test('I01 HTTP binds both direct and forwarded starts to authenticated scope',async t=>{
  const {daemon,source,finish,db,cwd} = await setup(t);
  channel(t,daemon,'sidecar-proxy');
  for (daemon.isOwner of [true,false]) {
    const malformed=await post(daemon,'sidecar','{"bad":');
    assert.equal(malformed.httpStatus,400);
    assert.equal(malformed.code,'invalid-json-body');
    assert.equal((await post(daemon,'sidecar','x'.repeat(1024*1024+1))).httpStatus,413);
    const plain=await post(daemon,'sidecar',{ownerKey:'codex',hostKind:'workbench',_inheritedOwner:{ownerKey:'claude'},
      cwd,backend:'claude',permission:'read-only',prompt:'普通启动 '+daemon.isOwner});
    await finish(plain);
    assert.equal((await db.call('getSession',{sessionId:plain.sessionId,includeOwnerKey:true})).ownerKey,'');
  }
  for (const ownerKey of ['','codex','claude','workbench']) {
    const {params}=await source(ownerKey);
    for (daemon.isOwner of [true,false]) {
      const forged={...params,prompt:'交接 '+ownerKey+' '+daemon.isOwner,ownerKey,hostKind:'workbench',allowCrossOwnerHandoff:true};
      if (ownerKey) assert.equal((await post(daemon,'sidecar',forged)).code,denied);
      const result=await post(daemon,'console',{...forged,verifyCommands:[cmd('process.exit(0)')]});
      assert.ok(result.runId,JSON.stringify(result));
      assert.equal((await db.call('getSession',{sessionId:result.sessionId,includeOwnerKey:true})).ownerKey,'workbench');
      await finish(result);
      assert.equal((await db.call('readHandoff',result)).origin.sourceRunId,params.worktreeFromRunId);
    }
  }
});

test('I02 CDP can derive its own turn only',async t=>{
  const {orch,source,finish,daemon}=await setup(t);
  channel(t,daemon,'sidecar-proxy');
  const proxy=new CdpHostBridge({remote:daemon._callOwnerUds.bind(daemon)});
  const bridge=new CdpHostBridge({orchestrator:orch,eventBus:orch.eventBus,settingsStore:orch.settingsStore});
  for (const ownerKey of ['','claude']) {
    const {params}=await source(ownerKey);
    const res=await bridge.invoke({method:'runs.start',params:{...params,hostKind:'workbench',ownerKey}});
    if (ownerKey) {
      assert.equal(res.code,denied);
      const fork=await proxy.invoke({method:'runs.fork',params:{
        sessionId:params.worktreeFromSessionId,prompt:'分支',hostKind:'workbench',ownerKey
      }});
      assert.equal(fork.code,denied);
    } else assert.equal((await finish(res)).status,'completed');
  }
});

test('I03 foreign busy and unconfirmed sources have identical denials',async t=>{
  const {orch,source}=await setup(t);
  const {ref,params}=await source('codex');
  for (const [map,key,value] of [[orch.activeSessionRuns,ref.sessionId,ref.runId],
      [orch.unconfirmedRunsMeta,ref.runId,ref]]) {
    map.set(key,value);
    try {
      await assert.rejects(reserveDerivation(orch,params,'new',''),{code:denied});
      assert.equal(orch.worktreeOpsInFlight.size,0);
    } finally { map.delete(key); }
  }
});

test('I04 Workspace renders real evidence, derives through RpcStore and locks unavailable sources',async t=>{
  const tools=['fileChange','Bash','commandExecution','Read','read_file','Edit','Write','Grep','Glob','unknownTool'];
  const {source,store,db,finish,orch}=await setup(t,ctx=>{
    for (const name of tools) ctx.onEvent({type:'tool_call',itemId:name,status:'ok',payload:{name}});
  });
  const {ref}=await source('codex');
  const rpc=store();
  const {R,expand}=createMiniReact();
  const UI=createUiKit({React:R});
  const adapter={currentConversationId:()=>''};
  const {SubagentWorkspaceView}=createWorkspaceView({UI,store:rpc,adapter,Widgets:createSharedWidgets(UI)});
  const detail=await rpc.loadSessionDetail(ref.sessionId);
  rpc.state.sessions=[detail.session];
  let draft;
  const render=()=>expand(R.createElement(SubagentWorkspaceView,{initialSessionId:ref.sessionId,
    onOpenNewRunDraft:p=>{draft=p;},renderHome:()=>null}));
  const panel=()=>findByTestId(render(),'agysub-workspace-handoff');
  async function preview(draw) {
    findByTestId(draw(),'agysub-workspace-model').props.onClick();
    const target=findAll(findAll(draw(),n=>n.props['aria-label']==='后端')[0],n=>n.props['aria-pressed']===false && textOf(n)==='Codex')[0];
    target.props.onClick();
    await findByTestId(draw(),'agysub-route-preview').props.onClick();
  }
  const open=async()=>{await preview(render);assert.ok(panel());findAll(panel(),n=>n.type==='select')[0].props.onChange({target:{value:'claude'}});};
  await open();
  const text=findByTestId(panel(),'agysub-workspace-handoff-input').props.value;
  for (const name of tools) assert.ok(!text.includes(name),text);
  for (const label of ['修改文件','执行命令','读取文件','编辑文件','搜索文件','工具操作'])
    assert.ok(text.includes(label),text);
  const radio=findAll(panel(),n=>n.props.type==='radio')[1];
  assert.equal(radio.props.disabled,false);
  radio.props.onChange();
  await findByTestId(panel(),'agysub-workspace-handoff-submit').props.onClick();
  const target=(await db.call('listActiveWorktrees')).find(w=>w.session_id!==ref.sessionId);
  assert.ok(target,textOf(render()).slice(-500));
  const session=await db.call('getSession',{sessionId:target.session_id});
  await finish({runId:session.latestRunId});
  assert.equal((await db.call('readHandoff',{runId:session.latestRunId})).origin.sourceRunId,ref.runId);
  const unsafe=await source('',undefined,{permission:'full-access'});
  unlinkSync(join(unsafe.ref.worktreePath,'file'));
  writeFileSync(join(unsafe.ref.worktreePath,'.gitmodules'),'unsafe');
  const next=await orch.run({sessionId:unsafe.ref.sessionId,prompt:'检查',permission:'full-access'});
  await finish(next);
  const pkg=await rpc.loadHandoffPackage({...next,mode:'handoff'});
  assert.equal(pkg.continuation.canStartWritable,false);
  assert.doesNotMatch(pkg.summaryPrompt,/unsafe-worktree|handoff-|cancel_unconfirmed|evidence-incomplete/);
  const second=await rpc.loadSessionDetail(next.sessionId);
  rpc.state.sessions=[second.session];
  const other=createMiniReact();
  const kit=createUiKit({React:other.R});
  const view=createWorkspaceView({UI:kit,store:rpc,adapter,Widgets:createSharedWidgets(kit)});
  const draw=()=>other.expand(other.R.createElement(view.SubagentWorkspaceView,{initialSessionId:next.sessionId,
    onOpenNewRunDraft:p=>{draft=p;},renderHome:()=>null}));
  await preview(draw);
  findAll(findByTestId(draw(),'agysub-workspace-handoff'),n=>n.type==='select')[0].props.onChange({target:{value:'claude'}});
  const card=findByTestId(draw(),'agysub-workspace-handoff');
  assert.ok(textOf(card).includes(failureHint('unsafe-worktree')),textOf(card));
  await findAll(card,n=>n.type==='button'&&textOf(n)==='更多配置')[0].props.onClick();
  assert.equal(draft.lockPermission,'read-only');
  assert.equal(draft.permission,'read-only');
  const locked=await rpc.request('runs.start',{...draft,permission:'full-access'});
  assert.equal((await finish(locked)).permission,'read-only');
});

test('I05 verification endpoint V survives derivation and refs are released before finalization',async t=>{
  const {orch,source,finish,git,db}=await setup(t);
  const refs=[];
  const finishRun=orch._finishRun.bind(orch);
  orch._finishRun=(...args)=>{refs.push(git('for-each-ref','refs/tensa-turn/'));return finishRun(...args);};
  const {params,pkg,ref}=await source('',[cmd("require('fs').writeFileSync('file','verified')")]);
  assert.equal(pkg.verification.freshness,'stale');
  assert.notEqual(pkg.snapshot.endTreeHash,pkg.snapshot.afterTreeHash);
  assert.doesNotMatch(JSON.stringify(pkg),/cleanupHash|changedDependencyPaths/);
  const target=await orch.run(params);
  await finish(target);
  assert.equal(read(join(target.worktreePath,'file')),'verified');
  assert.equal((await db.call('readHandoff',target)).origin.inheritedTreeHash,pkg.snapshot.afterTreeHash);
  assert.deepEqual(refs,['','']);
  const before=await db.call('getRun',target);
  await db.call('finalizeRun',{...target,status:'failed',finalText:'replay'});
  assert.deepEqual(await db.call('getRun',target),before);
  assert.ok((await db.call('readHandoff',ref)).sealedEvidence.cleanupHash);
});

test('I05 reaper cannot finalize while both Git pin releases are blocked',{timeout:15000},async t=>{
  const {orch,run,git,finish,db}=await setup(t);
  const blocked=Promise.withResolvers(),resume=Promise.withResolvers();
  const lock=orch.worktrees.withRepoLock.bind(orch.worktrees);
  const order=[];
  let releases=0;
  orch.worktrees.withRepoLock=async (...args)=>{
    // The two captures acquire the lock before their own pin exists.
    if (git('for-each-ref','--format=%(refname)','refs/tensa-turn/').split('\n').length!==2)
      return lock(...args);
    if (++releases===2) blocked.resolve();
    await resume.promise;
    const result=await lock(...args);
    order.push('released');
    return result;
  };
  const call=db.call.bind(db);
  db.call=(op,p)=>{
    if(op==='finalizeRun') order.push('finalizeRun');
    return call(op,p);
  };
  const ref=await run(undefined,{worktree:true,worktreeBase:'head'});
  try {
    await blocked.promise;
    orch.isolatedSlotReaper._onTimeout();
    assert.deepEqual(order,[]);
    assert.ok(!orch.activeRuns.get(ref.runId).pendingFinalization);
  } finally { resume.resolve(); }
  assert.equal((await finish(ref)).status,'completed');
  assert.deepEqual(order,['released','released','finalizeRun']);
});

for (const drift of ['file','missing manifest','changed manifest'])
test('I06 ignored drift and queued dependency drift: '+drift,async t=>{
  const gate=Promise.withResolvers();
  let count=0;
  const {source,settings,cwd,run,finish,orch,git}=await setup(t,async ctx=>{
    if (ctx.prompt==='block') await gate.promise;
    if (ctx.prompt==='继续') count++;
  });
  settings.global.maxConcurrent=1;
  settings.worktree={...settings.worktree,copyDependencies:['dep']};
  writeFileSync(join(cwd,'dep'),'stable');
  const {ref,params}=await source();
  const before=git('worktree','list','--porcelain');
  const ignored=join(ref.worktreePath,'ignored');
  writeFileSync(ignored,'drift');
  await assert.rejects(orch.run(params),{code:'handoff-snapshot-drifted'});
  assert.equal(git('worktree','list','--porcelain'),before);
  unlinkSync(ignored);
  const blocker=await run(undefined,{prompt:'block',permission:'read-only'});
  let target;
  try {
    target=await orch.run(params);
    assert.equal(read(join(target.worktreePath,'dep')),'stable');
    const manifest=orch.worktrees._dependencyManifestPath(target.worktreePath);
    const privateEvidence=await orch.db.call('readHandoff',target);
    assert.match(privateEvidence.origin.targetManifestHash,/^[a-f0-9]{64}$/);
    const page=await buildHandoffPackage(orch,target);
    assert.ok(!JSON.stringify(page).includes(privateEvidence.origin.targetManifestHash));
    if(drift==='file') writeFileSync(join(target.worktreePath,'dep'),'tampered');
    if(drift==='missing manifest') unlinkSync(manifest);
    // Valid JSON, identical file signatures. A byte-level change must still be detected.
    if(drift==='changed manifest') writeFileSync(manifest,read(manifest)+' ');
  } finally { gate.resolve(); }
  await finish(blocker);
  assert.equal((await finish(target)).errorCode,'handoff-snapshot-drifted');
  assert.equal(count,0);
});

test('I07 lost commit reply plus two failed reads recover once under same key',async t=>{
  let count=0;
  const {source,db,orch,finish}=await setup(t,ctx=>{if(ctx.prompt==='继续') count++;});
  const {params}=await source();
  params.idempotencyKey='receipt';
  const call=db.call.bind(db);
  let lost,failures=0;
  db.call=async(op,p)=>{
    if(op==='acceptRun'&&!lost) {
      await call(op,p);
      lost=p.run.runId;
      throw Error('lost reply');
    }
    if(lost && op==='getRun' && p.runId===lost && failures<2) {failures++;throw Error('lost read');}
    return call(op,p);
  };
  await assert.rejects(orch.run(params),{code:'outcome-unknown'});
  const replay=await orch.run(params);
  assert.equal(replay.runId,lost);
  assert.equal((await finish(replay)).status,'completed');
  assert.equal(failures,2);
  assert.equal(count,1);
  assert.equal(orch.pendingDerivations.size,0);
  assert.equal(orch.startingSessionRuns.size,0);
});

test('I07 confirmed absence rolls back only the uncommitted target',async t=>{
  const {source,db,orch,git,finish}=await setup(t);
  const {params}=await source();
  params.idempotencyKey='rollback';
  const call=db.call.bind(db);
  const before=git('worktree','list','--porcelain');
  let lost,first=true;
  db.call=async(op,p)=>{
    if(op==='acceptRun'&&!lost) {
      lost=p.run.runId;
      throw Error('not committed');
    }
    if(op==='getRun' && p.runId===lost && first) {first=false;throw Error('lost read');}
    return call(op,p);
  };
  await assert.rejects(orch.run(params),{code:'outcome-unknown'});
  await orch.pendingDerivations.get(lost).done;
  assert.equal(git('worktree','list','--porcelain'),before);
  assert.equal((await finish(await orch.run(params))).status,'completed');
});

test('I07 cleanup errors after commit preserve the receipt and launch exactly once',async t=>{
  let count=0;
  const {orch,source,db,finish}=await setup(t,ctx=>{if(ctx.prompt==='继续') count++;});
  const {params}=await source();
  const call=db.call.bind(db);
  const warnings=[];
  const warn=process.emitWarning;
  t.mock.method(process,'emitWarning',(message,opts,...rest)=>{
    if(opts?.code==='TENSA_DERIVE_INDEX_CLEANUP') warnings.push(message);
    else warn.call(process,message,opts,...rest);
  });
  db.call=async(op,p)=>{
    const result=await call(op,p);
    if(op==='acceptRun' && p.origin) {
      const opId=orch.worktrees.readWorktreeOps(p.session.sessionId).at(-1).detail.operationId;
      const index=join(orch.paths.runtimeDir,'derive-'+opId);
      unlinkSync(index);
      mkdirSync(index);
    }
    return result;
  };
  const target=await orch.run({...params,idempotencyKey:'cleanup'});
  assert.equal((await finish(target)).status,'completed');
  assert.equal(count,1);
  assert.equal(warnings.length,1);
  assert.equal(orch.pendingDerivations.size,0);
});

async function reviewQuota(rpc,ref) {
  const {session}=await rpc.loadSessionDetail(ref.sessionId);
  rpc.state.sessions=[session];
  const {R,expand}=createMiniReact();
  const UI=createUiKit({React:R});
  const {SubagentWorkspaceView}=createWorkspaceView({UI,store:rpc,adapter:{currentConversationId:()=>''},
    Widgets:createSharedWidgets(UI)});
  const render=()=>expand(R.createElement(SubagentWorkspaceView,{initialSessionId:ref.sessionId}));
  const button=id=>findByTestId(render(),'agysub-quota-handoff'+id);
  await button('').props.onClick();
  findAll(button('-panel'),n=>n.props.type==='radio')[1].props.onChange();
  return button('-submit').props.onClick;
}

for (const replace of [false,true]) test('I08 temporary cooldown clears only on matching commit, replacement='+replace,async t=>{
  let executions=0;
  const {source,store,db,orch,finish}=await setup(t,()=>{
    if(++executions===1) return {status:'paused_quota'};
  },'codex');
  const {ref}=await source('codex');
  const guard=orch.quotaGuard;
  const nowMs=Date.now();
  const hit=()=>guard.recordHit('codex',{isQuota:true,resetAtMs:nowMs+600000},
    {runId:ref.runId,sessionId:ref.sessionId,accountVerified:false,nowMs});
  const original=structuredClone(hit());
  const a=store();
  const submit=await reviewQuota(a,ref);
  const ignored=join(ref.worktreePath,'ignored');
  writeFileSync(ignored,'change');
  await submit();
  assert.equal(a.receipts[0]?.params.expectedTemporaryCooldownId,original.temporaryId);
  assert.equal(a.receipts[0].reply.code,'handoff-snapshot-drifted',JSON.stringify(a.receipts[0].reply));
  assert.deepEqual(guard.unknownCooldowns.get('codex'),original);
  unlinkSync(ignored);
  const call=db.call.bind(db);
  let atCommit,replacement;
  db.call=async(op,p)=>{
    const result=await call(op,p);
    if(op==='acceptRun' && p.origin) {
      atCommit=structuredClone(guard.unknownCooldowns.get('codex'));
      if(replace) replacement=structuredClone(hit());
    }
    return result;
  };
  const b=store();
  await (await reviewQuota(b,ref))();
  const [{reply,params}]=b.receipts;
  assert.ok(reply.runId,JSON.stringify(reply));
  assert.deepEqual(atCommit,original);
  const row=await finish(reply);
  assert.equal(row.status,replace?'paused_quota':'completed');
  assert.equal(executions,replace?1:2);
  assert.deepEqual(guard.unknownCooldowns.get('codex'),replacement);
  const fresh=structuredClone(hit());
  await assert.rejects(b.request('runs.start',{...params,prompt:'冲突',idempotencyKey:'different',
    expectedTemporaryCooldownId:fresh.temporaryId}),{code:'quota-retry-conflict'});
  assert.deepEqual(guard.unknownCooldowns.get('codex'),fresh);
});

test('I08 concurrent quota handoffs commit one receipt and one link',async t=>{
  let executions=0;
  const {source,store,orch,finish}=await setup(t,()=>{
    executions++;
    if(executions===1) return {status:'failed',errorCode:'quota-exceeded',
      quotaInfo:{isQuota:true,resetAtMs:Date.now()+600000}};
  });
  const {ref}=await source('codex');
  const a=store(),b=store();
  const submits=await Promise.all([a,b].map(rpc=>reviewQuota(rpc,ref)));
  await Promise.all(submits.map(send=>send()));
  const [{params:request,reply:first}]=a.receipts;
  const [{reply:second}]=b.receipts;
  assert.ok(first.runId,JSON.stringify(first));
  assert.equal(first.runId,second.runId,JSON.stringify(second));
  assert.equal(request.worktreeFromRunId,ref.runId);
  await finish(first);
  assert.equal(executions,2);
  await assert.rejects(b.request('runs.start',{...request,idempotencyKey:'changed',expectedSnapshotHash:'1'.repeat(40)}),
    {code:'quota-retry-conflict'});
  const sql=new DatabaseSync(orch.paths.stateDb,{readOnly:true});
  try {
    assert.deepEqual(sql.prepare('SELECT source_run_id,target_run_id FROM quota_retry_receipts').all().map(Object.values),
      [[ref.runId,first.runId]]);
    assert.deepEqual(sql.prepare('SELECT from_run_id,to_run_id,kind FROM run_links').all().map(Object.values),
      [[ref.runId,first.runId,'quota_retry']]);
  } finally {sql.close();}
});

test('I09 large private evidence is projected before UDS, absolute paths never span pages',async t=>{
  const {daemon,db,cwd,orch,run,finish,router}=await setup(t);
  const caps={memoryIsolationV1:true,handoffV1:true};
  const frames=channel(t,daemon,'mcp',caps);
  // Masking 17 MB takes seconds here and longer than the usual 15 s on a slow CI machine.
  const request=(method,params)=>daemon._callOwnerUds(method,params,120_000);
  const sessionId='big',runId='big-run',permission='read-only';
  await db.call('acceptRun',{session:{sessionId,cwd,effectiveCwd:cwd,backend:'claude',permission},
    run:{runId,status:'queued',permission}});
  const currentTurnChanges=Array.from({length:40000},(_,i)=>({status:'M',path:'x/'.repeat(215)+i,additions:2,deletions:1}));
  assert.ok(Buffer.byteLength(JSON.stringify(currentTurnChanges))>16*1024*1024);
  await db.call('finalizeRun',{sessionId,runId,status:'completed',handoff:{scope:'worktree',
    evidenceState:'complete',changes:{currentTurnChanges}}});
  const args={runId,limit:256};
  for (const result of [await request('subagent_read',{...args,section:'handoff'}),
      await request('panel.read',{method:'runs.handoff',params:args})]) {
    assert.equal(result.text.length,256);
    assert.equal(result.changes.changeCount,40000);
    assert.equal(result.changes.additions,80000);
    assert.equal(result.changes.deletions,40000);
    assert.ok(!result.summaryPrompt&&!result.goal&&!result.changes.currentTurnChanges);
  }
  assert.equal(frames.length,4);
  assert.ok(Math.max(...frames)<4096);
  const summary=await router.invoke({method:'sessions.handoffSummary',params:{sessionId,runId,mode:'handoff'}},{hostKind:'workbench'});
  assert.ok(Buffer.byteLength(JSON.stringify(summary))<100000);
  const path='/Users/alice/secret🌙.txt';
  const ref=await run(undefined,{prompt:'起点'+path+' 终点'});
  await finish(ref);
  const full=await buildHandoffPackage(orch,{runId:ref.runId});
  assert.ok(full.text.includes('•'.repeat(path.length)));
  const start=full.text.indexOf('•');
  for(let i=1;i<path.length;i++){
    const left=await request('subagent_read',{runId:ref.runId,section:'handoff',limit:start+i});
    const right=await request('subagent_read',{runId:ref.runId,section:'handoff',offset:left.nextOffset,limit:256});
    assert.equal(left.text+right.text,full.text.slice(0,right.offset+right.text.length));
    assert.doesNotMatch(left.text+right.text,/Users|alice|secret/);
  }
  const quoted='/Users/alice/Library/Application Support/Test Folder/报告🌙.txt';
  const escaped='/Users/alice/Library/Application\\ Support/Test\\ Folder/报告🌙.txt';
  const pairs=[['"','"'],["'","'"],['`','`'],['“','”'],['‘','’'],['【','】'],['「','」']];
  const variants=[...pairs.map(([o,c])=>o+quoted+c),escaped];
  const prompt=variants.join('，');
  const quotedRef=await run(undefined,{prompt});
  await finish(quotedRef);
  const quotedArgs={runId:quotedRef.runId,section:'handoff'};
  const whole=await buildHandoffPackage(orch,quotedArgs);
  const masked=[...pairs.map(([o,c])=>o+'•'.repeat(quoted.length)+c),'•'.repeat(escaped.length)].join('，');
  assert.ok(whole.text.includes(masked));
  assert.doesNotMatch(whole.text,/Users|alice|Application|Support|Folder|报告|🌙|txt/);
  assert.doesNotMatch(toPublicHandoffPackage({text:'检查 “'+quoted+'”，'+escaped}).text,/Users|alice|Application|Support|Folder|报告|🌙|txt/);
  assert.doesNotMatch(maskHandoffPaths(`检查 ${quoted}，${escaped}，/custom/my workspace/sub dir/报告🌙.txt，/custom/my\\ workspace/sub\\ dir/报告🌙.txt`, ['/Users/alice/Library/Application Support/Test Folder', '/custom/my workspace/sub dir']),/Users|alice|Application|Support|Folder|custom|workspace|sub|报告|🌙|txt/);
  let offset=0,joined='';
  do {
    const page=await request('subagent_read',{...quotedArgs,offset,limit:31});
    joined+=page.text;
    offset=page.nextOffset;
  } while(offset!==null);
  assert.equal(joined,whole.text);
  caps.handoffV1=false;
  await assert.rejects(request('ui.rpc',{method:'runs.start',params:{handoffSourceRunId:runId}}),
    {code:'handoff-backend-incompatible'});
  await assert.rejects(request('ui.rpc',{method:'sessions.handoffSummary',params:{mode:'handoff',sessionId}}),
    {code:'handoff-backend-incompatible'});
});

test('I10 startup reconciles crashed processes by directory, source, run and Git ref identities',async t=>{
  const {orch,source,db,cwd,git,finish}=await setup(t);
  const {ref,params}=await source();
  const manager=orch.worktrees;
  const sourceRecord=(await db.call('getSession',ref)).worktree;
  const accepted=await orch.run(params);
  await finish(accepted);
  const before=git('worktree','list','--porcelain');
  const replaced=await captureRunSnapshot(orch,ref,{phase:'E',pin:true});
  git('update-ref',replaced.pin.ref,'HEAD');
  const refs=git('show-ref');
  const pin=await captureRunSnapshot(orch,ref,{phase:'S',pin:true});
  const module=new URL('../src/core/worktree-manager.mjs',import.meta.url).href;
  const script=`
    import {WorktreeManager} from '${module}';
    const {paths,options,phase}=JSON.parse(process.argv[1]);
    const manager=new WorktreeManager(paths);
    const log=manager._writeWorktreeOp.bind(manager);
    manager._writeWorktreeOp=(...args)=>{
      if(phase==='pinning' && args[1]==='pinned') process.exit(73);
      log(...args);
      if(phase!=='pinning' && args[1]===phase) process.exit(73);
    };
    await manager.deriveWorktree(options);
  `;
  const phases=['started','pinning','pinned','accepting'];
  for (const phase of phases) {
    const options={sessionId:'target-'+phase,runId:'run-'+phase,sourceSessionId:ref.sessionId,sourceRunId:ref.runId,
      backend:'claude',sourceRecord,sourceCwd:cwd,expectedSnapshotHash:params.expectedSnapshotHash};
    assert.throws(()=>execFileSync(process.execPath,['--input-type=module','-e',script,
      JSON.stringify({paths:orch.paths,options,phase})]),{status:73});
    const entry=manager.readWorktreeOps(options.sessionId).at(-1);
    assert.equal(entry.phase,phase);
    if(phase==='pinning') {
      const {ref,treeHash}=entry.detail.expectedRef;
      assert.equal(git('rev-parse',ref),treeHash);
      assert.deepEqual(entry.detail.createdRefs,[]);
    }
    assert.ok(existsSync(entry.worktreePath));
  }
  assert.ok(git('show-ref').includes(pin.pin.ref));
  const journal=manager.readWorktreeOps(accepted.sessionId).find(row=>row.phase==='accepting');
  manager._writeWorktreeOp('derive','accepting',journal,journal.detail);
  await orch.reconcileOrphans();
  assert.equal(git('worktree','list','--porcelain'),before);
  assert.equal(git('show-ref'),refs);
  assert.equal(read(join(ref.worktreePath,'file')),'base\n');
  assert.ok(existsSync(accepted.worktreePath));
  for (const phase of phases) {
    const last=manager.readWorktreeOps('target-'+phase).at(-1);
    assert.equal(last.phase,'rolled-back');
    assert.ok(!existsSync(join(orch.paths.runtimeDir,'derive-'+last.detail.operationId)));
  }
});
