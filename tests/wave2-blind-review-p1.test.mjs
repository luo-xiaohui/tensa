import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactText } from '../src/shared/redact.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { WorktreeManager } from '../src/core/worktree-manager.mjs';
import { externalRunParams, scopeMcpRequest } from '../src/core/host-scope.mjs';
import { resolveRequestIdentity } from '../src/core/request-identity.mjs';
import { resolveQuotaRetry, VERIFIED_QUOTA_HANDOFF_SYM } from '../src/core/quota-retry.mjs';
import { _uiWakeSource } from '../src/core/orchestrator-steer.mjs';
import { DbClient } from '../src/db/client.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@tensa.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tensa Test'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, '.gitignore'), 'ignored.secret\n');
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

test('P1-2: redactText redacts unclosed quoted secrets when truncated mid-value', () => {
  assert.equal(redactText('password="super secret value"'), 'password="<redacted>"');
  assert.equal(redactText('password="super secret val'), 'password="<redacted>');
  assert.equal(redactText("token='abc def 123456"), "token='<redacted>");
  assert.equal(redactText('password="<redacted>'), 'password="<redacted>');
});

test('P1-3: cleanupHash detects modifications to force-staged ignored files (A -> B -> C)', async t => {
  const root = makeTempDir(t, 'w2-p1-3-');
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  initGitRepo(repo);
  const paths = getDataPaths(join(root, 'data'));
  const mgr = new WorktreeManager(paths);
  const wt = await mgr.createWorktree({
    sessionId: 'sess-p1-3',
    sourceCwd: repo,
    baseMode: 'head'
  });

  // 1. Create ignored file and force-stage content A
  const target = join(wt.worktreePath, 'ignored.secret');
  writeFileSync(target, 'content-A\n');
  execFileSync('git', ['add', '-f', 'ignored.secret'], { cwd: wt.worktreePath, stdio: 'ignore' });
  // 2. Modify working tree to B and inspect
  writeFileSync(target, 'content-B\n');
  const snapB = await mgr.computeSealedTree(wt);
  assert.ok(snapB.cleanupHash && snapB.cleanupHash.length === 64);

  // 3. Modify working tree to C (real index still holds A; temp index does not track ignored.secret)
  writeFileSync(target, 'content-C\n');
  const snapC = await mgr.computeSealedTree(wt);
  assert.notEqual(snapC.cleanupHash, snapB.cleanupHash, 'cleanupHash must change when force-staged ignored file changes B -> C');

  await assert.rejects(
    mgr.cleanupWorktree(wt, {
      force: true,
      expectedSnapshotHash: snapB.snapshotHash,
      expectedCleanupHash: snapB.cleanupHash
    }),
    { code: 'snapshot-hash-mismatch', mismatchField: 'cleanupHash' }
  );
  assert.equal(readFileSync(target, 'utf8'), 'content-C\n', 'worktree content C must survive rejected cleanup');

  await mgr.cleanupWorktree(wt, {
    force: true,
    expectedSnapshotHash: snapC.snapshotHash,
    expectedCleanupHash: snapC.cleanupHash
  });
  assert.equal(existsSync(wt.worktreePath), false);
});

test('P1-6 & P1-7: host: prefix cannot bypass Antigravity namespace and external callers cannot forge quotaOriginRunId', async t => {
  const root = makeTempDir(t, 'w2-p1-67-');
  const paths = getDataPaths(join(root, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  await db.start();
  t.after(() => db.close());

  const stripped = externalRunParams({
    prompt: 'hi',
    quotaOriginRunId: 'run-origin',
    retryMode: 'handoff',
    retryOfSessionId: 's-other',
    retryOfRunId: 'r-other'
  });
  assert.equal('quotaOriginRunId' in stripped, false);
  assert.equal('retryMode' in stripped, false);
  assert.equal('retryOfSessionId' in stripped, false);
  assert.equal('retryOfRunId' in stripped, false);

  const mkOrch = convId => ({
    db,
    wakeupManager: {
      resolveVerifiedOwner: () => (convId ? { verified: true, conversationId: convId } : { verified: false, conversationId: '' })
    }
  });
  const idA = await resolveRequestIdentity(mkOrch('conv-A'), 'run', { prompt: 'x', cwd: root, idempotencyKey: 'host:retry' });
  const idB = await resolveRequestIdentity(mkOrch('conv-B'), 'run', { prompt: 'x', cwd: root, idempotencyKey: 'host:retry' });
  const idU = await resolveRequestIdentity(mkOrch(''), 'run', { prompt: 'x', cwd: root, idempotencyKey: 'host:retry' });
  assert.notEqual(idA.idempotencyKey, 'host:retry');
  assert.notEqual(idA.idempotencyKey, idB.idempotencyKey);
  assert.notEqual(idA.idempotencyKey, idU.idempotencyKey);
  assert.notEqual(idB.idempotencyKey, idU.idempotencyKey);

  // Even if scopeMcpRequest runs on Claude with forged quotaOriginRunId, external params strip it cleanly
  const scoped = await scopeMcpRequest(
    db,
    { hostKind: 'claude', ownerKey: 'claude' },
    'subagent_run',
    { prompt: 'hi', cwd: root, quotaOriginRunId: 'run-codex', retryMode: 'handoff', idempotencyKey: 'host:retry' },
    'conn-1'
  );
  assert.equal('quotaOriginRunId' in scoped, false);
  assert.equal('retryMode' in scoped, false);
  const res = await resolveQuotaRetry({ db }, 'run', scoped);
  assert.equal(res.isQuotaRetry, false);
});

test('P1-8: cross-account handoff succeeds after failed account resume (codex-turn-failed & auth_required with wake)', async t => {
  const root = makeTempDir(t, 'w2-p1-8-');
  const paths = getDataPaths(join(root, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  await db.start();
  t.after(() => db.close());

  for (const [label, failStatus, failCode] of [
    ['turnfail', 'failed', 'codex-turn-failed'],
    ['auth', 'auth_required', 'auth-required']
  ]) {
    const sid = `sess-${label}`;
    const r1 = `run-${label}-1`;
    const r2 = `run-${label}-2`;
    await db.call('acceptRun', {
      session: { sessionId: sid, backend: 'codex', ownerKey: '', conversationId: `conv-${label}`, cwd: root, effectiveCwd: root, permission: 'read-only' },
      run: { runId: r1, turn: 1, status: 'queued', promptSummary: 'orig', promptFull: 'orig', permission: 'read-only' }
    });
    await db.call('finalizeRun', { sessionId: sid, runId: r1, status: 'paused_quota', errorCode: 'quota-exceeded' });
    await db.call('acceptRun', {
      session: { sessionId: sid, backend: 'codex', ownerKey: '', conversationId: `conv-${label}`, cwd: root, effectiveCwd: root, permission: 'read-only' },
      run: { runId: r2, turn: 2, status: 'queued', promptSummary: '继续', promptFull: '继续', permission: 'read-only' },
      isResume: true,
      linkFromRunId: r1,
      linkKind: 'quota_retry'
    });
    await db.call('finalizeRun', { sessionId: sid, runId: r2, status: failStatus, errorCode: failCode });

    const qr = await resolveQuotaRetry({ db }, 'run', {
      backend: 'codex',
      cwd: root,
      prompt: 'summary handoff',
      retryOfSessionId: sid,
      retryOfRunId: r2,
      quotaOriginRunId: r1,
      retryMode: 'handoff',
      trustedUiWake: true,
      notifyOnComplete: true
    });
    assert.equal(qr.isQuotaRetry, true);
    assert.equal(qr.quotaRetry.sourceRunId, r2);
    assert.equal(qr.params[VERIFIED_QUOTA_HANDOFF_SYM], true);

    const wakeRes = await _uiWakeSource({ db }, qr.params, null, '', false);
    assert.equal(wakeRes.retryLink.linkFromRunId, r2);
    assert.equal(wakeRes.retryLink.linkKind, 'quota_retry');
  }
});

test('P1-5: queued writable run rejects launch if symlink retargets during queue wait', async t => {
  const root = makeTempDir(t, 'w2-p1-5-');
  const dirA = join(root, 'dirA');
  const dirB = join(root, 'dirB');
  const link = join(root, 'link');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  symlinkSync(dirA, link);

  const paths = getDataPaths(join(root, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  await db.start();
  t.after(() => db.close());
  const settingsStore = new SettingsStore(paths.settingsJson);
  settingsStore.update({ global: { maxConcurrent: 1 } }, settingsStore.get().version);
  const eventBus = new EventBus(db);

  const gate1 = Promise.withResolvers();
  const entered1 = Promise.withResolvers();
  const executed = [];
  let r1Id = '';
  const fakeBackend = {
    async execute(ctx) {
      executed.push({ runId: ctx.runId, effectiveCwd: ctx.effectiveCwd });
      if (ctx.runId === r1Id) {
        entered1.resolve();
        await gate1.promise;
      }
      return { status: 'completed', finalText: 'ok' };
    }
  };
  const orch = new Orchestrator({ db, eventBus, paths, settingsStore, backends: { codex: fakeBackend } });
  t.after(async () => {
    gate1.resolve();
    await orch.shutdown();
  });

  // Occupy slot 1 with a read-only run on dirB
  const r1 = await orch.run({ backend: 'codex', cwd: dirB, prompt: 'hold slot', permission: 'read-only', waitMs: 0 });
  r1Id = r1.runId;
  await entered1.promise;

  // Queue writable run via symlink pointing to dirA (pinned to realpath dirA at reservation time!)
  const r2 = await orch.run({ backend: 'codex', cwd: link, prompt: 'write via link', permission: 'workspace-exec', waitMs: 0 });

  // Retarget symlink from dirA -> dirB while r2 is queued
  unlinkSync(link);
  symlinkSync(dirB, link);
  gate1.resolve();
  await Promise.all([orch.runPromises.get(r1.runId), orch.runPromises.get(r2.runId)]);

  // Because launchEffectiveCwd was pinned to canonical dirA at reservation time, r2 NEVER entered dirB!
  const exec2 = executed.find(e => e.runId === r2.runId);
  assert.ok(exec2);
  assert.notEqual(exec2.effectiveCwd, dirB, 'pinned canonical effectiveCwd must never follow retargeted symlink into dirB');
});
