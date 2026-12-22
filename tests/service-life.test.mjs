import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { canStop } from '../src/core/service-life.mjs';
import { DaemonUdsClient } from '../src/shared/service-client.mjs';

test('standalone retains accepted runs without clients, refuses competing writer and exits only when idle', async t => {
  const dataDir = mkdtempSync(join(tmpdir(),'agy-life-'));
  let finish;
  const opts = {dataDir, standalone:true, idleMs:200, allowTestPeers:true,
    backends:{codex:{execute: () => new Promise(r => { finish = r; })}}};
  const d = new SubagentsDaemon(opts);
  const c = new DaemonUdsClient(d.paths);
  t.after(async () => { c.close(); await d.stop(); rmSync(dataDir,{force:true,recursive:true}); });
  await d.start();
  await c.call('daemon_status');
  await assert.rejects(new SubagentsDaemon(opts).start(),/Another owner/);
  assert.equal(d.cdpBridge,null);
  const run = await c.call('subagent_run',{backend:'codex',cwd:dataDir,prompt:'test',waitMs:0,permission:'read-only'});
  c.close();
  await delay(400);
  assert.ok(d.isOwner && !await canStop(d,{idle:true}));
  finish({status:'completed',finalText:'ok'});
  await d.orchestrator.runPromises.get(run.runId);
  for(let i=0; i<100 && !d.stopping; i++) await delay(25);
  assert.ok(d.stopping);
  await d.stopPromise;
  assert.equal(existsSync(d.paths.daemonSock),false);
});

import { HostRegistry } from '../src/core/host-link.mjs';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';

test('single host lease fences stale acknowledgements, lost receipts and old generations', async () => {
  const registry = new HostRegistry({ownerEpoch:17});
  const messages = [];
  const makeHost = () => ({socket:new EventEmitter(),sendLine:m=>messages.push(m)});
  const a = makeHost(), b = makeHost();
  assert.equal(registry.register(a,{wake:true}).leader,true);
  assert.equal(registry.register(b,{wake:true}).leader,false);
  const batch = {batchId:'test',generation:2,epoch:17};
  const request = registry.dispatch(batch,[],0);
  for (const [ctx,ack] of [[b,batch],[a,{...batch,epoch:16}],[a,{...batch,generation:1}]]) {
    assert.equal(registry.ack(ctx,{...ack,status:'ok'}).accepted,false);
  }
  a.socket.emit('close');
  await assert.rejects(request,{code:'delivery-unknown'});
  assert.equal(registry.register(b,{wake:true}).leader,true);
  assert.equal(registry.ack(b,{...batch,status:'ok'}).accepted,false);
  assert.equal(messages.length,1);
});

test('standalone + late sidecar share UI snapshots, heartbeat, subscriptions, and durable unknown wake state',async t=>{
  const dataDir = mkdtempSync(join(tmpdir(),'agy-link-'));
  const opts = {dataDir,allowTestPeers:true,enableCdpBridge:false};
  const d = new SubagentsDaemon({...opts,standalone:true});
  await d.start();
  writeFileSync(join(d.paths.stateDir,'service.json'),JSON.stringify({label:'local.agy-subagents.test-link'}));
  const s = new SubagentsDaemon(opts);
  t.after(async()=>{await s.stop();await d.stop();rmSync(dataDir,{recursive:true,force:true});});
  await s.start();
  for(let i=0;i<100&&!s.link.current;i++) await delay(20);
  assert.ok(s.link.current);
  const client = s.link.client;
  assert.equal((await client.call('ui.snapshot')).activeRuns,0);
  assert.deepEqual((await client.call('ui.rpc',{method:'sessions.list',params:{overview:true}})).sessions,[]);
  assert.equal((await client.call('ui.subscribe')).subscribed,true);
  let events;
  client.onPush=m=>{events=m.items;};
  d.eventBus.notifyRunStatus('run1','queued','session1');
  for(let i=0;i<50&&!events;i++) await delay(20);
  assert.equal(events[0].runId,'run1');
  const wm = d.wakeupManager;
  await wm._persistBatch({batchId:'lost',runIds:['run1'],generation:1,mode:'all',ownerConversationId:'c1',
    state:'sending',createdAt:Date.now()});
  await wm.restorePersistedBatches(async()=>({status:'completed'}));
  assert.equal(wm.batches.get('lost').state,'unknown');
  assert.equal((await d.db.call('listWakeBatches',{states:['unknown']})).length,1);
  assert.equal(wm.retryTimers.size,0);
  wm.courier={available:()=>true,dispatch:assert.fail};
  const rearm=await wm.armBatch({owner:{verified:true,conversationId:'c1'},runIds:['run1']});
  assert.equal(rearm.wakeFallbackReason,'delivery_unknown');
});

test('install waits for work, rollback restores legacy election without changing the session',async t=>{
  const dataDir=mkdtempSync(join(tmpdir(),'agy-mode-'));
  let done;
  const opts={allowTestPeers:true,dataDir,enableCdpBridge:false,backends:{codex:{execute:()=>new Promise(r=>{done=r;})}}};
  const side=new SubagentsDaemon(opts);
  await side.start();
  const daemon=new SubagentsDaemon({...opts,standalone:true});
  t.after(async()=>{await side.stop();await daemon.stop();rmSync(dataDir,{recursive:true,force:true});});
  const r=await side.orchestrator.run({backend:'codex',cwd:dataDir,prompt:'test',permission:'read-only',waitMs:0});
  for(let i=0;!done&&i<100;i++)await delay(10);
  const marker=join(side.paths.stateDir,'service.json');
  writeFileSync(marker,JSON.stringify({label:'local.agy-subagents.test-switch'}));
  await side.syncServiceMode();
  assert.equal(side.isOwner,true);
  done({status:'completed',finalText:'retained'});
  await side.orchestrator.runPromises.get(r.runId);
  for(let i=0;i<30&&side.isOwner;i++){await delay(20);await side.syncServiceMode();}
  assert.equal(side.isOwner,false);
  await daemon.start();
  assert.equal((await daemon.db.call('getRun',{runId:r.runId})).finalText,'retained');
  rmSync(marker);
  await side.syncServiceMode();
  assert.ok(!side.managedSidecar);
  await daemon.stop();
  for(let i=0;i<150&&!side.isOwner;i++)await delay(20);
  assert.equal(side.isOwner,true);
  assert.equal((await side.db.call('getRun',{runId:r.runId})).finalText,'retained');
});

test('sidecar readiness expires and only the current lease reports native capabilities', () => {
  const r = new HostRegistry({ownerEpoch:8});
  const a = {socket:new EventEmitter(), sendLine:()=>{}};
  const b = {socket:new EventEmitter(), sendLine:()=>{}};
  const gone = {sidecar:false,nativePanel:false,nativeWake:false};
  assert.deepEqual(r.readiness(),gone);
  r.register(a,{wake:true,cdp:{attachedTargets:1,privateText:'not for health'}});
  r.register(b,{wake:false});
  assert.deepEqual(r.readiness(),{sidecar:true,nativePanel:true,nativeWake:true});
  r.leader.seen -= 17000;
  assert.deepEqual(r.readiness(),gone);
  a.socket.emit('close');
  r.register(b,{wake:false,cdp:{attachedTargets:0}});
  assert.deepEqual(r.readiness(),{sidecar:true,nativePanel:false,nativeWake:false});
});

test('native delivery crosses real socket once and is acknowledged by the leased sidecar',async t=>{
  const dataDir=mkdtempSync(join(tmpdir(),'agy-ack-'));
  const opts={dataDir,allowTestPeers:true,enableCdpBridge:false};
  const d=new SubagentsDaemon({...opts,standalone:true});
  await d.start();
  writeFileSync(join(d.paths.stateDir,'service.json'),JSON.stringify({label:'local.agy-subagents.test-link'}));
  const s=new SubagentsDaemon(opts);
  t.after(async()=>{await s.stop();await d.stop();rmSync(dataDir,{recursive:true,force:true});});
  await s.start();
  for(let i=0;i<100&&!s.link.current;i++) await delay(20);
  assert.ok(s.link.current);
  const calls=[];
  s.link.localWake.isPushCapable=()=>true;
  s.link.localWake._dispatchPush=async b=>{calls.push(b.ownerConversationId);};
  await s.link.tick();
  const url='http://127.0.0.1:'+d.boundPort+'/health';
  assert.deepEqual((await (await fetch(url)).json()).readiness,{sidecar:true,nativeWake:true,nativePanel:false});
  const batch={batchId:'b1',generation:3,ownerConversationId:'test-only',mode:'all'};
  await d.hosts.dispatch(batch,[],0);
  await s.link.push({method:'wake.dispatch',epoch:d.ownerEpoch,batch,ready:[],pendingCount:0},s.link.current);
  assert.deepEqual(calls,['test-only']);
  assert.equal(d.hosts.pending.size,0);
});

import { WakeupManager } from '../src/core/wakeup.mjs';

test('completion during sidecar downtime retries only before a send, then preserves its verified target', async t=>{
  const registry = new HostRegistry({ownerEpoch:5});
  const before={socket:new EventEmitter(),sendLine:assert.fail};
  registry.register(before,{wake:true});
  const records=[];
  const wm=new WakeupManager({db:{async call(method,b){records.push({...b});return {ok:true};}},retryDelaysMs:[50]});
  wm.courier=registry;
  t.after(()=>wm.suppressAllForShutdown());
  const {batchId}=await wm.armBatch({runIds:['r1'],owner:{verified:true,conversationId:'original'}});
  before.socket.emit('close');
  const done=async()=>({status:'completed'});
  await wm.evaluateBatchNow(batchId,done);
  assert.equal(wm.batches.get(batchId).state,'armed');
  assert.equal(registry.pending.size,0);
  const got=[];
  const after={socket:new EventEmitter(),sendLine:m=>{
    got.push(m.batch.ownerConversationId);
    registry.ack(after,{...m.batch,epoch:m.epoch,status:'ok'});
  }};
  registry.register(after,{wake:true});
  for(let i=0;i<80&&wm.batches.get(batchId).state!=='delivered';i++)await delay(10);
  await wm.evaluateBatchNow(batchId,done);
  assert.deepEqual(got,['original']);
  assert.equal(records.at(-1).state,'delivered');
  assert.equal(wm.retryTimers.size,0);
});

test('ambiguous sidecar failure cannot enter the safe retry path',async t=>{
  const wm=new WakeupManager({db:{async call(){return {ok:true};}},retryDelaysMs:[25]});
  t.after(()=>wm.suppressAllForShutdown());
  let calls=0;
  wm.courier={available:()=>true,dispatch(){calls++;throw new Error('interrupted transport');}};
  const {batchId}=await wm.armBatch({runIds:['r2'],owner:{verified:true,conversationId:'original'}});
  await wm.evaluateBatchNow(batchId,async()=>({status:'completed'}));
  assert.equal(calls,1);
  assert.equal(wm.batches.get(batchId).state,'unknown');
  assert.equal(wm.retryTimers.size,0);
});
