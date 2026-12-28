import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, cmd, until } from './m1-harness.mjs';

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

test('H06 real repo lock excludes resume, apply, cleanup and competing derivations', {timeout:15000}, async t => {
  const {orch,source,params,finish} = await setup(t);
  const gate = Promise.withResolvers();
  const original = orch.worktrees._deriveWorktreeLocked.bind(orch.worktrees);
  const locked = Promise.withResolvers();
  orch.worktrees._deriveWorktreeLocked = async (...args) => {
    locked.resolve();
    await gate.promise;
    return original(...args);
  };
  const pending = orch.run(params);
  await locked.promise;
  const sessionId = source.sessionId;
  try {
    assert.equal(orch.startingSessionRuns.size,1);
    await assert.rejects(orch.run({sessionId,prompt:'resume'}),{code:'worktree-op-in-progress'});
    await assert.rejects(orch.run(params),{code:'handoff-source-busy'});
    for (const method of ['applyWorktree','cleanupWorktree'])
      await assert.rejects(orch[method]({sessionId}),{code:'session-busy'});
  } finally { gate.resolve(); }
  const target = await pending;
  assert.equal(orch.worktreeOpsInFlight.size + orch.startingSessionRuns.size,0);
  await finish(target);
});

test('H06 verifying blocks derivation, H10 rejects owner and session mismatch', async t => {
  const {orch,params,source,run,finish} = await setup(t);
  await assert.rejects(orch.run({...params,ownerKey:'codex'}),{code:'host-scope-denied'});
  const other = await run();
  await finish(other);
  await assert.rejects(orch.run({...params,worktreeFromRunId:other.runId}),{code:'host-scope-denied'});
  const next = await run([cmd('setTimeout(()=>{},200)')],{sessionId:source.sessionId});
  await until(()=>orch.activeRuns.get(next.runId)?.executionPhase === 'verifying');
  await assert.rejects(orch.run(params),{code:'handoff-source-busy'});
  await finish(next);
  await assert.rejects(orch.run(params),{code:'handoff-snapshot-drifted'});
  assert.equal(orch.worktreeOpsInFlight.size + orch.startingSessionRuns.size,0);
});

test('H07 unconfirmed has no end snapshot or writable continuation',async t=>{
  const {orch,source,params,run,finish} = await setup(t,ctx=>ctx.turn===2 ? {status:'cancel_unconfirmed'} : {});
  const row = await finish(await run(undefined,{sessionId:source.sessionId}));
  const pkg = await orch.read({runId:row.runId,section:'handoff'});
  assert.equal(pkg.continuation.canStartWritable,false);
  assert.equal(pkg.continuation.canInheritWorktree,false);
  assert.ok(!pkg.snapshot?.endTreeHash);
  await assert.rejects(orch.run(params),{code:'handoff-source-unconfirmed'});
});

test('queued derived target cannot launch after drift',async t=>{
  let launches = 0;
  const {orch,params,finish} = await setup(t,()=>{launches++});
  const gate = Promise.withResolvers();
  const acquire = orch.acquireSlot.bind(orch);
  orch.acquireSlot = async (...args)=>{await gate.promise; return acquire(...args)};
  const target = await orch.run(params);
  writeFileSync(join(target.worktreePath,'file'),'queue drift');
  gate.resolve();
  const row = await finish(target);
  assert.equal(row.errorCode,'handoff-snapshot-drifted');
  assert.equal(launches,1);
});

test('unsafe end tree disables write continuation', async t => {
  const {orch,source,run,finish} = await setup(t, ctx => {
    if (ctx.turn===2) writeFileSync(join(ctx.effectiveCwd,'.gitmodules'),'');
  });
  const {runId} = await finish(await run(undefined,{sessionId:source.sessionId}));
  const page = await orch.read({runId,section:'handoff'});
  assert.equal(page.continuation.canStartWritable,false);
  assert.ok(page.warnings.includes('unsafe-worktree'));
});
