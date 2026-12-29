import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, cmd } from './m1-harness.mjs';

async function setup(t, execute, isolateMemory) {
  const f = await fixture(t, execute);
  const git = (...args) => execFileSync('git', args, { cwd: f.cwd, encoding: 'utf8' }).trim();
  git('init','-qb','main');
  writeFileSync(join(f.cwd,'file'), 'base');
  git('add','.');
  git('-c','user.name=test','-c','user.email=test@example.com','commit','-qm','base');
  const source = await f.run(undefined, { worktree: true, worktreeBase: 'head', permission: 'read-only', isolateMemory });
  await f.finish(source);
  const page = await f.orch.read({ runId: source.runId, section: 'handoff' });
  assert.equal(page.continuation.canDerive, true, JSON.stringify(page.warnings));
  const params = { backend: 'claude', prompt: 'continue', worktree: true, worktreeFromSessionId: source.sessionId,
    worktreeFromRunId: source.runId, expectedSnapshotHash: page.continuation.sourceSnapshotHash };
  return { ...f, git, source, params };
}

test('S/E/V, M1 reuses E, H04 restored baseline, H12 binds V and releases pins', async t => {
  const { orch, source, run, finish, git } = await setup(t, ctx => {
    writeFileSync(join(ctx.effectiveCwd,'transient'),'temporary');
    unlinkSync(join(ctx.effectiveCwd,'transient'));
    writeFileSync(join(ctx.effectiveCwd,'file'), ctx.turn === 1 ? 'edit' : 'base');
    ctx.onEvent({ type:'tool_call_update', itemId:'x', status:'ok', payload:{name:'Write',target:'transient'} });
  });
  const captures = [];
  const original = orch.worktrees._createSealedSnapshot.bind(orch.worktrees);
  orch.worktrees._createSealedSnapshot = async (...args) => {
    const snap = await original(...args);
    if (args[2]?.includeStats === false) captures.push(snap.snapshotHash);
    return snap;
  };
  const next = await run([cmd("require('fs').writeFileSync('verified','v')")], { sessionId: source.sessionId });
  const row = await finish(next);
  assert.equal(row.verification.status, 'passed');
  const page = await orch.read({ runId:next.runId, section:'handoff' });
  assert.deepEqual(captures, [page.snapshot.startSnapshotHash,row.verification.snapshot.beforeHash,row.verification.snapshot.afterHash]);
  assert.equal(page.continuation.sourceSnapshotHash, captures[2]);
  assert.notEqual(captures[2], captures[1]);
  assert.ok(page.warnings.includes('verification-modified-workspace'));
  assert.deepEqual(page.changes.cumulativeChanges, []);
  for (const k of ['previousChanges','currentTurnChanges','restoredToBaseline']) assert.equal(page.changes[k][0].path,'file');
  assert.equal(page.changes.verificationChanges[0].path,'verified');
  assert.equal(page.changes.toolHints[0].name,'Write');
  assert.equal(git('for-each-ref','refs/tensa-turn'), '');
});

test('derive cross-backend, origin and fresh settings, replay, conflicts, H05 drift', async t => {
  const { source, orch, params, finish, settings, adapter, db } = await setup(t, ctx => {
    if (ctx.backend === 'claude') writeFileSync(join(ctx.effectiveCwd,'file'),'source');
  });
  orch.registerBackend('codex',adapter);
  Object.assign(settings.platforms.codex, { enabled:true, defaultModel:'gpt-5.4' });
  const request = { ...params, backend:'codex', idempotencyKey:'k' };
  const accepted = await orch.run(request);
  const row = await finish(accepted);
  assert.equal(row.status,'completed',row.errorMessage);
  assert.equal(row.permission,'read-only');
  assert.equal(readFileSync(join(accepted.worktreePath,'file'),'utf8'),'source');
  const target = await db.call('getSession', accepted);
  assert.equal(target.startFingerprint.backend,'codex');
  assert.equal(target.model,'gpt-5.4');
  const pkg = await orch.buildQuotaHandoffSummary({runId:accepted.runId});
  assert.equal(pkg.origin.sourceRunId,source.runId);
  assert.equal(pkg.origin.targetInitialSnapshotHash,pkg.snapshot.startSnapshotHash);
  assert.equal((await orch.run(request)).runId,accepted.runId);
  for (const changed of [{ expectedSnapshotHash:'a'.repeat(16) },{worktreeFromRunId:'other'},{worktreeFromSessionId:'other'}])
    await assert.rejects(orch.run({...request,...changed}),{code:'idempotency-conflict'});
  const sql = new DatabaseSync(orch.paths.stateDb);
  try {
    sql.prepare('UPDATE runs SET ended_at=1 WHERE run_id=?').run(accepted.runId);
    await db.call('runShardedGc');
    assert.equal(sql.prepare('SELECT item_id FROM events WHERE run_id=? AND seq=-22').get(accepted.runId).item_id,
      'tensa:handoff:v1:origin');
    assert.deepEqual((await db.call('readHandoff',accepted)).origin,pkg.origin);
  } finally { sql.close(); }
  writeFileSync(join(source.worktreePath,'file'),'drift');
  await assert.rejects(orch.run(params),{code:'handoff-snapshot-drifted'});
});

test('derived worktrees inherit memory isolation and reject a downgrade before replay', async t => {
  const { orch, params, finish } = await setup(t, undefined, true);
  const request = { ...params, idempotencyKey: 'derived-isolated' };
  const result = await orch.run(request);
  assert.equal((await finish(result)).isolationReason, 'inherited');
  assert.equal((await orch.run(request)).memoryIsolation, 'hard');
  await assert.rejects(orch.run({ ...request, isolateMemory: false }), { code: 'memory-isolation-downgrade' });
});
