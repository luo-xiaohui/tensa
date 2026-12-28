import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, cmd } from './m1-harness.mjs';

async function setup(t, execute) {
  const f = await fixture(t, execute);
  const git = (...args) => execFileSync('git', args, { cwd: f.cwd, encoding: 'utf8' }).trim();
  git('init','-qb','main');
  writeFileSync(join(f.cwd,'file'), 'base');
  git('add','.');
  git('-c','user.name=test','-c','user.email=test@example.com','commit','-qm','base');
  const source = await f.run(undefined, { worktree: true, worktreeBase: 'head', permission: 'read-only' });
  await f.finish(source);
  const page = await f.orch.read({ runId: source.runId, section: 'handoff' });
  assert.equal(page.continuation.canDerive, true, JSON.stringify(page.warnings));
  const params = { backend: 'claude', prompt: 'continue', worktree: true, worktreeFromSessionId: source.sessionId,
    worktreeFromRunId: source.runId, expectedSnapshotHash: page.continuation.sourceSnapshotHash };
  return { ...f, git, source, params };
}

for (const lost of [false,true]) test('H11 accept '+(lost?'lost receipt':'rollback'), {timeout:15000}, async t => {
  const {orch,db,params,finish,git} = await setup(t);
  const original = db.call.bind(db);
  const before = git('worktree','list','--porcelain');
  db.call = async (method,args)=>{
    if (method !== 'acceptRun') return original(method,args);
    if (lost) await original(method,args);
    throw new Error('accept failed');
  };
  if (lost) {
    const target = await orch.run(params);
    assert.equal((await finish(target)).status,'completed');
    assert.equal((await db.call('readHandoff',target)).origin.sourceRunId,params.worktreeFromRunId);
  } else {
    await assert.rejects(orch.run(params),{code:'handoff-derive-failed'});
    assert.equal(git('worktree','list','--porcelain'),before);
  }
  assert.equal(orch.startingSessionRuns.size + orch.worktreeOpsInFlight.size,0);
});

test('H11 snapshot failure retains M1 pass, finalize retries reuse evidence',async t=>{
  const {orch,db,source,run,finish} = await setup(t);
  const original = db.call.bind(db);
  const snap = orch.worktrees._createSealedSnapshot.bind(orch.worktrees);
  let failed = false;
  orch.worktrees._createSealedSnapshot = async (...args)=>{
    if (!failed && args[2]?.includeStats === false) {failed=true;throw Error('broken S')}
    return snap(...args);
  };
  const attempts = [];
  db.call = async (op,args)=>{
    if(op==='finalizeRun') {
      attempts.push(args.handoff);
      if(attempts.length===1) throw Error('retry');
    }
    return original(op,args);
  };
  const row = await finish(await run([cmd('process.exit(0)')],{sessionId:source.sessionId}));
  assert.equal(row.verification.status,'passed');
  assert.equal(row.status,'completed');
  assert.equal(attempts.length,2);
  assert.equal(attempts[0],attempts[1]);
  assert.equal((await db.call('readHandoff',row)).evidenceState,'incomplete');
});

test('H11 orphan reconciliation never fabricates snapshots from disk',async t=>{
  const {orch,db,cwd} = await fixture(t);
  const permission='read-only',sessionId='s',runId='r';
  await db.call('acceptRun',{session:{sessionId,backend:'claude',cwd,effectiveCwd:cwd,permission,worktreePath:cwd},
    run:{runId,status:'queued',permission}});
  writeFileSync(join(cwd,'unrelated'),'after crash');
  await orch.reconcileOrphans();
  const pkg = await orch.read({runId,section:'handoff'});
  assert.equal(pkg.continuation.canDerive,false);
  assert.ok(!pkg.snapshot);
  assert.doesNotMatch(pkg.text,/unrelated/);
});
