import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './m1-harness.mjs';

test('v8 dual namespace, private markers, paged integrity, GC and strict membership', async t => {
  const { orch, db, cwd } = await fixture(t);
  const sql = new DatabaseSync(orch.paths.stateDb);
  t.after(() => sql.close());
  const call = (method, args) => db.call(method, { sessionId:'s',runId:'r', ...args });
  assert.equal((await call('health')).schemaVersion,8);
  const permission = 'read-only';
  for (const [sessionId,runId] of [['s','r'],['t','q']]) {
    await call('acceptRun',{session:{sessionId,cwd,effectiveCwd:cwd,backend:'claude',permission},
      run:{runId,status:'running',permission,overridden:{model:'kept',_handoff:'fake',_verification:'fake'},
        verificationPlan:[{label:'test',argv:['node'],timeoutMs:1000}]}});
  }
  const ownerKey = '';
  assert.equal(await call('ownsTargets',{ownerKey,runIds:['r','q']}),true);
  assert.equal(await call('ownsTargets',{ownerKey,runIds:['r','q'],requireRunInSession:true}),false);
  assert.equal(await call('ownsTargets',{ownerKey,runIds:['r'],requireRunInSession:true}),true);
  for (const forged of [{itemId:'tensa:verify:v1:summary'},{itemId:'tensa:handoff:v1:origin'},
    {kind:'handoff_changes'},{type:'handoff_snapshot'},{id:'tensa:handoff:v1:changes:0'}]) {
    const ev = {runId:'r',itemId:'a',type:'tool_call',seq:1,...forged};
    assert.throws(() => orch.eventBus.emit('r',ev),/Reserved/);
    await assert.rejects(call('upsertEventsBatch',{items:[ev]}),/Reserved/);
  }
  await call('beginVerification');
  await call('recordVerificationCommand',{index:0,result:{status:'passed'}});
  const changes = {currentTurnChanges:Array.from({length:201},(_,i) => ({path:'p'+i}))};
  await call('finalizeRun',{status:'completed',verification:{status:'passed',passed:1,total:1},
    handoff:{evidenceState:'complete',snapshot:{treeHash:'abc'},changes}});
  assert.deepEqual((await call('getRun')).overridden,{model:'kept'});
  assert.deepEqual((await call('readHandoff')).changes,changes);
  assert.deepEqual(await call('getRunEvents',{sinceSeq:-100}),[]);
  assert.equal((await call('readRunSection',{section:'steps'})).totalItems,0);
  for (const itemId of ['tensa:verify:v1:summary','tensa:handoff:v1:changes:1'])
    assert.equal((await call('readRunSection',{section:'tool',itemId})).found,false);
  sql.exec("UPDATE runs SET ended_at=1 WHERE run_id='r'");
  await call('runShardedGc');
  assert.deepEqual(sql.prepare("SELECT seq FROM events WHERE run_id='r' ORDER BY seq").all().map(r=>r.seq),[-24,-23,-21,-20,-1]);
  assert.deepEqual((await call('readHandoff')).changes,changes);
  sql.exec("UPDATE events SET payload_json='{}' WHERE seq=-24");
  assert.equal((await call('readHandoff')).reason,'evidence-incomplete');
});

test('an unserializable M2 change leaves no partial pages and preserves M1', async t => {
  const {db,cwd} = await fixture(t);
  const sessionId = 's', runId = 'r', permission = 'workspace-exec';
  await db.call('acceptRun',{session:{sessionId,backend:'claude',cwd,effectiveCwd:cwd,permission},
    run:{runId,status:'running',permission,verificationPlan:[{label:'test',argv:['node'],timeoutMs:1000}]}});
  await db.call('beginVerification',{runId});
  await db.call('recordVerificationCommand',{runId,index:0,result:{status:'passed'}});
  await db.call('finalizeRun',{runId,sessionId,status:'completed',verification:{status:'passed',passed:1,total:1},
    handoff:{evidenceState:'complete',changes:{currentTurnChanges:[...Array(200).fill({path:'file'}),1n]}}});
  const row = await db.call('getRun',{runId});
  assert.equal(row.status,'completed');
  assert.equal(row.verification.status,'passed');
  assert.equal((await db.call('readHandoff',{runId})).evidenceState,'incomplete');
});
