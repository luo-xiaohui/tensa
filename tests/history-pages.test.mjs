import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {DbClient} from '../src/db/client.mjs';
import {scopePanel} from '../src/core/host-scope.mjs';
import {UiRpcRouter} from '../src/core/ui-router.mjs';
import {getDataPaths} from '../src/shared/constants.mjs';
import {createSubmission} from '../src/ui/web/dispatch.mjs';

async function fixture(t) {
  const cwd=mkdtempSync(join(tmpdir(),'history-pages-')), paths=getDataPaths(cwd);
  const db=new DbClient({dbPath:paths.stateDb,backupsDir:paths.backupsDir,workerPath:new URL('../src/db/worker.mjs',import.meta.url)});
  t.after(async()=>{await db.close();rmSync(cwd,{recursive:true,force:true});});
  await db.start();
  const seed=async(i,active=false)=>{
    const sessionId='s'+i, runId='r'+i;
    await db.call('acceptRun',{session:{sessionId,ownerKey:['codex','','claude'][i%3],conversationId:'c'+(i%2),backend:'codex',title:'归档检查'+i,model:'test-model',role:'记录员',cwd,effectiveCwd:cwd,permission:'read-only'},run:{runId,permission:'read-only',promptSummary:'run'}});
    if(!active)await db.call('finalizeRun',{sessionId,runId,status:'completed',finalText:i===0?'初版核对':'验收'});
  };
  return {db,seed};
}

test('1000 sessions: stable history cursors, owner scoping before paging, CJK summary and metadata',async t=>{
  const {db,seed}=await fixture(t);
  for(let i=0;i<1000;i++)await seed(i);
  const list=params=>db.call('listSessions',params);
  const ui=new UiRpcRouter({orchestrator:{list}});
  const search=async params=>(await ui.invoke({method:'sessions.list',params:{history:true,...params}})).sessions;
  const seen=new Set();
  let cursor='';
  do {
    const page=await ui.invoke({method:'sessions.list',params:{history:true,cursor}});
    if(!cursor) await seed(1000);
    for(const s of page.sessions){assert(!seen.has(s.sessionId));seen.add(s.sessionId);}
    cursor=page.nextCursor;
  }while(cursor);
  assert.equal(seen.size,1000);
  const page=params=>ui.invoke({method:'sessions.list',params:{history:true,...params}});
  const first=await page({});
  assert.equal(first.total,1001,'the first page knows how many there are');
  assert.equal((await page({cursor:first.nextCursor})).total,undefined);
  assert.equal((await page({conversationId:'c1'})).total,500);
  assert.equal((await page({query:'初版核对'})).total,1);
  assert.equal((await list({})).total,undefined,'only the history asks');
  assert.ok(!seen.has('s1000'));
  assert.equal((await search({query:'初版核对',hostKind:'codex'}))[0].sessionId,'s0');
  assert.equal((await search({query:'初版',hostKind:'antigravity'})).length,0);
  assert.equal((await search({query:'记录员',conversationId:'c1'})).length,60);
  let count=0;
  do {
    const {params}=await scopePanel(db,{ownerKey:'claude'},{method:'sessions.list',params:{cursor,history:true,ownerKey:'codex',hostKind:'codex',query:'test model'}});
    const page=await list(params);
    assert.ok(page.sessions.every(s=>s.hostKind==='claude'));
    count+=page.sessions.length;cursor=page.nextCursor;
  }while(cursor);
  assert.equal(count,333);
  await db.call('clearFinishedSessions');
  assert.equal((await search({query:'归档'})).length,0);
  assert.equal((await search({query:'初版',status:'archived'}))[0].sessionId,'s0');
});

test('the list of one conversation brings along what its app runs in the others',async t=>{
  const {db,seed}=await fixture(t);
  // Every sixth is Codex in conversation c0, every sixth from 3 on Codex in c1.
  for(const i of [0,3])await seed(i);
  for(const i of [6,9,5])await seed(i,true);
  const ui=new UiRpcRouter({orchestrator:{list:params=>db.call('listSessions',params)}});
  const ids=async params=>(await ui.listSessions((await scopePanel(db,{ownerKey:'codex'},{method:'sessions.list',params})).params)).sessions.map(s=>s.sessionId).sort();
  assert.deepEqual(await ids({conversationId:'c0'}),['s0','s6','s9'],'nothing finished, nothing of another app');
  assert.deepEqual(await ids({conversationId:'c0',query:'归档'}),['s0','s6'],'a search stays in its conversation');
});

test('archive preview rejects a changed set and preserves pending follow-ups, active and protected rows',async t=>{
  const {db,seed}=await fixture(t);
  for(let i=0;i<5;i++)await seed(i,i===4);
  const preview=()=>db.call('clearFinishedSessions',{preview:true,excludeSessionIds:['s3']});
  const commit=expectedDigest=>db.call('clearFinishedSessions',{expectedDigest,excludeSessionIds:['s3']});
  const old=await preview();
  assert.equal(old.eligibleCount,3);
  await db.call('enqueueFollowUp',{sessionId:'s2',prompt:'queued',revision:'v1'});
  await assert.rejects(commit(old.digest),/重新确认/);
  assert.equal((await db.call('listSessions',{status:'archived'})).sessions.length,0);
  assert.deepEqual((await commit((await preview()).digest)).clearedSessionIds,['s0','s1']);
});

test('a definitive denial clears only a fresh receipt, never a previous lost acknowledgement',async()=>{
  let code='unsupported-permission';
  const submit=createSubmission({request:async()=>{throw Object.assign(Error(code),{code});}});
  const draft={backend:'codex',prompt:'check',permission:'workspace-write'};
  await assert.rejects(submit(draft));
  assert.equal(submit.needsReceipt(draft),false);
  code='outcome-unknown';await assert.rejects(submit(draft));
  code='unsupported-permission';await assert.rejects(submit(draft));
  assert.equal(submit.needsReceipt(draft),true);
});

test('the session list says when a running task last did something, and nothing for a finished one',async t=>{
  const {db,seed}=await fixture(t);
  await seed(0,true);await seed(1);
  const row=async id=>(await db.call('listSessions',{})).sessions.find(s=>s.sessionId===id);
  const event=(runId,seq)=>db.call('upsertEventsBatch',{items:[{runId,itemId:'tool',seq,type:'tool_call',status:'running',payload:{}}]});
  await event('r0',1);
  const first=await row('s0');
  assert.ok(first.latestEventAt>=first.latestStartedAt);
  await new Promise(r=>setTimeout(r,15));
  await event('r0',2);
  const second=await row('s0');
  assert.ok(second.latestEventAt>first.latestEventAt);
  assert.equal(second.updatedAt,first.updatedAt,'the session itself does not move while it works');
  assert.equal((await row('s1')).latestEventAt,null);
});
