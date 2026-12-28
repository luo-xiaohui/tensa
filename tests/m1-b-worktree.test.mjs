import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { DbClient } from '../src/db/client.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';

async function fixture(t, execute, backend = 'claude') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tensa-m1b-')));
  const cwd = join(root, '中文 空格');
  mkdirSync(cwd);
  const paths = getDataPaths(join(root, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const settings = createDefaultSettings();
  settings.global.permissionCeiling = 'full-access';
  Object.assign(settings.platforms[backend], { enabled: true, permissionCeiling: 'full-access' });
  const adapter = { async execute(ctx) {
    await ctx.onBackendSessionId('thread');
    return { status: 'completed', finalText: 'agent', ...await execute?.(ctx) };
  } };
  const orch = new Orchestrator({ db, paths, eventBus: new EventBus(db),
    settingsStore: { get: () => settings }, backends: { [backend]: adapter } });
  t.after(async () => {
    await orch.shutdown();
    await db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const run = (verifyCommands, extra) => orch.run({ backend, cwd, prompt: 'build', permission: 'full-access', verifyCommands, ...extra });
  const finish = async ({ runId }) => {
    await orch.runPromises.get(runId);
    return db.call('getRun', { runId, includeWakeHold: true });
  };
  return { orch, db, cwd, settings, run, finish };
}
const cmd = (code, options) => ({ argv: [process.execPath, '-e', code], ...options });

async function repo(t) {
  const f = await fixture(t, ctx => { writeFileSync(join(ctx.effectiveCwd, 'file'), 'agent edit\n'); });
  const git = (...args) => execFileSync('git', args, { cwd: f.cwd });
  git('init','-q','-b','main');
  git('config','user.name','Tester');
  git('config','user.email','test@example.invalid');
  writeFileSync(join(f.cwd, 'file'), 'base\n');
  git('add','file');
  git('commit','-qm','base');
  return { ...f, git, start: commands => f.run(commands, { worktree: true, worktreeBase: 'head' }) };
}

test('V14 non-git Chinese path and spaces', async t => {
  const { run, finish, cwd } = await fixture(t);
  const { verification: v } = await finish(await run([cmd("require('fs').writeFileSync('中文 结果','ok')")]));
  assert.equal(readFileSync(join(cwd,'中文 结果'),'utf8'), 'ok');
  assert.deepEqual([v.status,v.snapshot.scope,v.freshness,v.freshnessReason], ['passed','non-git','unknown','non-git-workspace']);
});

test('V29 V31 V32 HEAD drift, current snapshot, old run and latest unconfigured turn', async t => {
  const { orch, git, run, start, finish, db } = await repo(t);
  const ref = await start([cmd('process.exit(0)')]);
  const { verification: old } = await finish(ref);
  assert.equal(old.freshness, 'unknown');
  git('commit','--allow-empty','-qm','advance');
  const inspect = () => orch.inspectWorktree({ sessionId: ref.sessionId });
  const first = await inspect();
  assert.equal(first.headDrifted, true);
  assert.equal(first.verification.freshness, 'current');
  writeFileSync(join(first.worktree.worktree_path, 'other'), 'late');
  const late = await inspect();
  assert.equal(late.verification.freshnessReason, 'snapshot-changed');
  await finish(await run(undefined, { sessionId: ref.sessionId }));
  const latest = await inspect();
  assert.equal(latest.verification, null);
  const verificationSummary = await db.call('getVerificationSummary', { runId: ref.runId });
  assert.equal(orch.computeVerificationFreshness({ verificationSummary, currentSnapshotHash: latest.snapshotHash }).freshness, 'stale');
});

test('V30 build writes preserve pass but invalidate freshness', async t => {
  const { orch, start, finish } = await repo(t);
  const ref = await start([cmd("require('fs').writeFileSync('build','v')")]);
  const { verification: v } = await finish(ref);
  assert.deepEqual([v.status,v.snapshot.changedDuringVerify,v.freshness], ['passed',true,'stale']);
  assert.equal((await orch.inspectWorktree(ref)).verification.freshnessReason, 'changed-during-verify');
});

test('V33 failed verification still allows reviewed agent apply', async t => {
  const { start, finish, orch, cwd } = await repo(t);
  const ref = await start([cmd('process.exit(1)')]);
  assert.equal((await finish(ref)).status, 'failed');
  const review = await orch.inspectWorktree(ref);
  const res = await orch.applyWorktree({ sessionId: ref.sessionId, mode: 'apply', expectedSnapshotHash: review.snapshotHash,
    expectedTargetHead: review.targetHead, expectedTargetRef: review.targetRef }, { by: 'agent' });
  assert.equal(res.verification.status, 'failed');
  assert.equal(readFileSync(join(cwd, 'file'), 'utf8'), 'agent edit\n');
});
