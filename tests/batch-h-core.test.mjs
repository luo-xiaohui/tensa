import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync
} from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CdpHostBridge, copyClipboardMac, MAX_CLIPBOARD_BYTES } from '../src/core/cdp-bridge.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { WorktreeManager } from '../src/core/worktree-manager.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';

function tempDir(t) {
  const root = mkdtempSync(join(tmpdir(), 'agy-batch-h-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function put(root, path, content = 'original\n') {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function repoFixture(t) {
  const root = tempDir(t);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args) => childProcess.execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Batch H');
  git('config', 'user.email', 'test@example.invalid');
  put(repo, 'tracked.txt');
  put(repo, '.gitignore', '/node_modules/\n/node_modules-old/\n/.venv/\n');
  git('add', '.');
  git('commit', '-qm', 'Fixture');
  const paths = getDataPaths(join(root, 'data'));
  const manager = new WorktreeManager(paths);
  const create = (sessionId, options = {}) => manager.createWorktree({
    sessionId, backend: 'codex', sourceCwd: repo, worktreeBase: 'head', ...options
  });
  return { root, repo, git, paths, manager, create };
}

function mockExec(t, intercept) {
  const execFile = childProcess.execFile;
  const mocked = t.mock.method(childProcess, 'execFile', (bin, args, options, cb) =>
    intercept(bin, args, options, cb) ?? execFile(bin, args, options, cb));
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
}

function mockSpawn(t, intercept) {
  const spawn = childProcess.spawn;
  const mocked = t.mock.method(childProcess, 'spawn', (bin, args, options) =>
    intercept(bin, args, options, spawn) ?? spawn(bin, args, options));
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
}

function storedWorktree(wt) {
  return {
    session_id: wt.sessionId, worktree_path: wt.worktreePath, branch_name: wt.branchName,
    source_cwd: wt.sourceCwd, repo_common_dir: wt.repoCommonDir, base_sha: wt.baseSha,
    base_mode: wt.baseMode, snapshot_ref: wt.snapshotRef, status: wt.status
  };
}

test('clearFinishedSessions archives stopped input/auth sessions and protects active runs and uncleaned Worktrees', async t => {
  const cwd = tempDir(t);
  const dbPath = join(cwd, 'state.db');
  const db = new DbClient({ dbPath, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  const seed = async (sessionId, status, { worktree, isResume = false } = {}) => {
    const runId = `${sessionId}-${isResume ? 2 : 1}`;
    const permission = 'read-only';
    await db.call('acceptRun', {
      session: { sessionId, backend: 'codex', cwd, effectiveCwd: cwd, permission, worktreePath: worktree?.worktreePath },
      run: { runId, status: 'running', permission },
      worktree,
      isResume
    });
    await db.call('finalizeRun', { sessionId, runId, status });
    return runId;
  };

  try {
    await db.start();
    await seed('stopped-input', 'input_required');
    await seed('stopped-auth', 'auth_required');
    await seed('uncleaned-worktree', 'input_required', {
      worktree: {
        repoCommonDir: join(cwd, '.git'), sourceCwd: cwd, worktreePath: join(cwd, 'worktree'),
        branchName: 'fixture', baseSha: 'a'.repeat(40), baseMode: 'head', status: 'active'
      }
    });
    const olderRunId = await seed('active-run', 'completed');
    await seed('active-run', 'auth_required', { isResume: true });
    // Simulate a stale active run from an older turn with a stopped session and latest run.
    const raw = new DatabaseSync(dbPath);
    try {
      raw.prepare("UPDATE runs SET status = 'running', ended_at = NULL WHERE run_id = ?").run(olderRunId);
    } finally {
      raw.close();
    }

    const result = await db.call('clearFinishedSessions');
    assert.equal(result.ok, true);
    assert.equal(result.clearedCount, 2);
    assert.deepEqual(result.clearedSessionIds.sort(), ['stopped-auth', 'stopped-input']);
    const statusOf = async sessionId => (await db.call('getSession', { sessionId })).status;
    assert.equal(await statusOf('stopped-input'), 'archived');
    assert.equal(await statusOf('stopped-auth'), 'archived');
    assert.equal(await statusOf('uncleaned-worktree'), 'input_required');
    assert.equal(await statusOf('active-run'), 'auth_required');
  } finally {
    await db.close();
  }
});

test('H2a clones dependency directories and filters only unchanged copies after record reload', async t => {
  const { root, repo, paths, manager, create } = repoFixture(t);
  const commands = [];
  mockExec(t, (bin, args) => { if (bin === '/bin/cp') commands.push(args); });
  const sourceFile = put(repo, 'node_modules/pkg/index.js');
  const outside = put(root, 'outside.txt', 'outside payload');
  symlinkSync(outside, join(repo, 'node_modules/pkg/link'));
  put(repo, '.venv/pyvenv.cfg');
  put(repo, 'tooling/fixture.txt');
  put(repo, 'config/local.json');

  const wt = await create('deps-head', {
    copyDependencies: ['node_modules', '.venv', 'tooling', 'config/local.json']
  });
  if (process.platform === 'darwin') {
    assert.deepEqual(commands.map(([flag]) => flag), ['-cR', '-cR', '-cR']);
    assert.equal(commands[0][1], join(wt.repoRoot, 'node_modules'));
    assert.equal(commands[0][2], join(wt.effectiveCwd, 'node_modules'));
  }
  assert.deepEqual(wt.copiedDependencies, ['node_modules', '.venv', 'tooling', 'config/local.json']);
  assert.equal(readFileSync(join(wt.worktreePath, 'config/local.json'), 'utf8'), 'original\n');
  const copiedLink = join(wt.worktreePath, 'node_modules/pkg/link');
  assert.equal(lstatSync(copiedLink).isSymbolicLink(), true);
  assert.equal(readlinkSync(copiedLink), outside);
  assert.notEqual(statSync(join(wt.worktreePath, 'node_modules/pkg/index.js')).ino, statSync(sourceFile).ino);

  const record = storedWorktree(wt);
  const orchestrator = new Orchestrator({
    db: { call: async method => {
      if (method === 'updateWorktreeReviewSummary') return { updated: false };
      assert.equal(method, 'getSession');
      return { worktree: record };
    } },
    paths, backends: {}, eventBus: new EventBus()
  });
  t.after(() => orchestrator.shutdown());
  const initial = await orchestrator.inspectWorktree({ sessionId: wt.sessionId });
  assert.deepEqual(initial.files, []);
  assert.deepEqual(initial.ignoredFiles, []);

  const copiedFile = join(wt.worktreePath, 'node_modules/pkg/index.js');
  const { atime, mtime } = statSync(copiedFile);
  writeFileSync(copiedFile, 'modified\n');
  utimesSync(copiedFile, atime, mtime);
  put(wt.worktreePath, 'node_modules/pkg/new.js');
  put(wt.worktreePath, 'node_modules-old/local.txt');
  put(wt.worktreePath, 'tooling/fixture.txt', 'modified\n');
  put(wt.worktreePath, 'tooling/-new\n工具.txt');
  const changed = await orchestrator.inspectWorktree({ sessionId: wt.sessionId });
  assert.deepEqual(changed.files.map(f => f.path), ['tooling/-new\n工具.txt', 'tooling/fixture.txt']);
  assert.deepEqual(changed.ignoredFiles, ['node_modules-old/local.txt', 'node_modules/pkg/index.js', 'node_modules/pkg/new.js']);
  assert.equal(readFileSync(sourceFile, 'utf8'), 'original\n');
  await assert.rejects(manager.cleanupWorktree(record), { code: 'worktree-unmerged-changes' });
  assert.equal(manager.readWorktreeOps(wt.sessionId).at(-1).phase, 'failed');
  const unmodified = await create('deps-clean', { copyDependencies: ['node_modules', 'tooling'] });
  assert.equal((await manager.cleanupWorktree(storedWorktree(unmodified))).cleaned, true);
  assert.equal(existsSync(unmodified.worktreePath), false);
  const ignoredOnly = await create('deps-clean-ignored', { copyDependencies: ['node_modules'] });
  assert.equal((await manager.cleanupWorktree(storedWorktree(ignoredOnly))).cleaned, true);
});

test('H2a excludes copies from the initial snapshot tree and blocks unsafe copy paths', async t => {
  const { root, repo, git, manager, create } = repoFixture(t);
  const outside = put(root, 'secret.txt', 'outside');
  symlinkSync(root, join(repo, 'destination-link'));
  git('add', 'destination-link');
  git('commit', '-qm', 'Destination has a symlink');
  rmSync(join(repo, 'destination-link'));
  put(repo, 'destination-link/secret.txt', 'inside');
  symlinkSync(outside, join(repo, 'source-link'));
  symlinkSync(root, join(repo, 'source-parent'));
  symlinkSync(join(root, 'missing'), join(repo, 'dangling'));
  put(repo, 'nested-git/.git/secret');
  put(repo, 'tracked.txt', 'source snapshot\n');
  put(repo, 'approved.txt');
  put(repo, 'unignored/dep file');
  put(repo, 'node_modules/pkg/index.js');

  const head = await create('deps-rejected', { copyDependencies: [
    outside, '../secret.txt', 'destination-link/secret.txt', 'source-link', 'source-parent/secret.txt',
    'dangling', '/node_modules', '\\node_modules', 'C:\\node_modules', '.git', '.GIT/config',
    'nested-git', 'tracked.txt', 'missing'
  ] });
  assert.deepEqual(head.copiedDependencies, []);
  for (const path of ['secret.txt', 'source-link', 'source-parent', 'dangling', 'node_modules', 'nested-git']) {
    assert.equal(existsSync(join(head.worktreePath, path)), false, path);
  }
  assert.equal(lstatSync(join(head.worktreePath, '.git')).isFile(), true);
  assert.equal(lstatSync(join(head.worktreePath, 'destination-link')).isSymbolicLink(), true);
  assert.equal(readFileSync(outside, 'utf8'), 'outside');
  assert.equal(readFileSync(join(head.worktreePath, 'tracked.txt'), 'utf8'), 'original\n');
  const failures = manager.readWorktreeOps(head.sessionId).filter(row => row.op === 'copy_dep' && row.phase === 'failed');
  assert.equal(failures.length, 14);
  assert.equal(failures.find(r => r.detail.dependency === 'destination-link/secret.txt').detail.code, 'unsafe-worktree-symlink');

  // Restore the tracked symlink so the snapshot exercises tracked edits and the explicit untracked baseline.
  rmSync(join(repo, 'destination-link'), { recursive: true });
  git('restore', 'destination-link');
  const snapshot = await create('deps-snapshot', {
    worktreeBase: 'snapshot', includeUntracked: ['approved.txt'], copyDependencies: ['unignored', 'node_modules']
  });
  assert.match(snapshot.snapshotRef, /^tree:/);
  assert.deepEqual(git('ls-tree', '-r', '--name-only', snapshot.snapshotRef.slice(5)).split('\n'),
    ['.gitignore', 'approved.txt', 'destination-link', 'tracked.txt']);
  const review = await manager.createSealedSnapshot(storedWorktree(snapshot));
  assert.deepEqual(review.files, []);
  assert.deepEqual(review.ignoredFiles, []);
  assert.equal(readFileSync(join(snapshot.worktreePath, 'tracked.txt'), 'utf8'), 'source snapshot\n');
});

test('H2a retries unsupported Darwin clones and removes both kinds of partial copy', { skip: process.platform !== 'darwin' }, async t => {
  const { repo, manager, create } = repoFixture(t);
  put(repo, 'local/tools/node_modules/pkg/index.js');
  put(repo, '.venv/pyvenv.cfg');
  symlinkSync('pyvenv.cfg', join(repo, '.venv/relative-link'));
  const attempts = [];
  mockExec(t, (bin, [flag, src, dst], _options, cb) => {
    if (bin !== '/bin/cp') return;
    attempts.push(flag);
    assert.equal(existsSync(dst), false, 'each copy attempt needs a fresh destination');
    if (flag === '-R') return;
    put(dst, 'partial.txt');
    const canRetry = src.endsWith('/.venv');
    queueMicrotask(() => cb(Object.assign(new Error('copy failed'), { code: canRetry ? 'EXDEV' : 1 }), '',
      canRetry ? 'clonefile: cross-device link' : 'permission denied'));
    return {};
  });
  const wt = await create('deps-fallback', { copyDependencies: ['.venv', 'local/tools/node_modules'] });
  assert.deepEqual(attempts, ['-cR', '-R', '-cR']);
  assert.deepEqual(wt.copiedDependencies, ['.venv']);
  assert.equal(existsSync(join(wt.worktreePath, '.venv/partial.txt')), false);
  assert.equal(existsSync(join(wt.worktreePath, 'local')), false, 'remove the entire newly created empty parent chain');
  assert.equal(readlinkSync(join(wt.worktreePath, '.venv/relative-link')), 'pyvenv.cfg');
  const terminal = manager.readWorktreeOps(wt.sessionId).filter(r => r.op === 'copy_dep' && r.phase !== 'started');
  assert.deepEqual(terminal.map(r => [r.phase, r.detail.strategy]), [['completed', 'recursive-fallback'], ['failed', undefined]]);
});

test('H2a fails closed on missing or failing ignored scans even with force', { timeout: 20_000 }, async t => {
  const { repo, git, manager, paths, create } = repoFixture(t);
  put(repo, 'node_modules/copy.js');
  const wt = await create('large-ignored', { copyDependencies: ['node_modules'] });
  const initialReview = await manager.computeSealedTree(wt);
  let fail = false;
  let injectMissing = true;
  mockSpawn(t, (bin, args, options, spawn) => {
    if (bin !== 'git' || !args.includes('ls-files') || !args.includes('--ignored')) return;
    if (!fail && !injectMissing) return;
    const program = fail
      ? 'process.stderr.write("ignored scan failed"); process.exitCode = 19;'
      : 'process.stdout.write("node_modules/copy.js\\0node_modules/ghost-missing.js\\0");';
    return spawn(process.execPath, ['--input-type=module', '-e', program], options);
  });

  await assert.rejects(manager.computeSealedTree(wt), { code: 'worktree-cleanup-scan-failed' });

  fail = true;
  const manifest = manager._dependencyManifestPath(wt.worktreePath);
  assert.equal(existsSync(manifest), true);
  await assert.rejects(manager.cleanupWorktree(wt), { code: 'worktree-cleanup-scan-failed' });
  await assert.rejects(manager.cleanupWorktree(wt, {
    force: true, expectedSnapshotHash: initialReview.snapshotHash, expectedCleanupHash: initialReview.cleanupHash
  }), { code: 'worktree-cleanup-scan-failed' });
  assert.equal(existsSync(wt.worktreePath), true);

  fail = false;
  injectMissing = false;
  const review = await manager.computeSealedTree(wt);
  const cleaned = await manager.cleanupWorktree(wt, {
    force: true, expectedSnapshotHash: review.snapshotHash, expectedCleanupHash: review.cleanupHash
  });
  assert.equal(cleaned.cleaned, true);
  assert.equal(existsSync(wt.worktreePath), false);
  assert.equal(existsSync(manifest), false);
  assert.equal(git('branch', '--list', wt.branchName), '');
  assert.equal(readdirSync(paths.runtimeDir).some(name => name.startsWith('wt-index-')), false);
});

test('H2a cleans a partial untracked scan and refuses force cleanup while scan fails', async t => {
  const { repo, paths, manager, create } = repoFixture(t);
  put(repo, 'tooling/copy.js');
  const wt = await create('untracked-error', { copyDependencies: ['tooling'] });
  put(wt.worktreePath, 'new.txt');
  const review = await manager.computeSealedTree(wt);
  assert.deepEqual(review.files.map(file => file.path), ['new.txt']);

  let failUntracked = true;
  mockSpawn(t, (bin, args, options, spawn) => {
    if (!failUntracked || bin !== 'git' || !args.includes('ls-files') || args.includes('--ignored')) return;
    return spawn(process.execPath, ['-e', 'process.stdout.write("new.txt\\0".repeat(128)); process.exitCode = 19;'], options);
  });
  await assert.rejects(manager.computeSealedTree(wt), { code: 'worktree-untracked-scan-failed' });
  assert.equal(readdirSync(paths.runtimeDir).some(name => name.startsWith('wt-index-')), false);
  await assert.rejects(manager.cleanupWorktree(wt, { force: true }), { code: 'snapshot-hash-required' });
  await assert.rejects(manager.cleanupWorktree(wt, { force: true, expectedSnapshotHash: review.snapshotHash }), { code: 'cleanup-hash-required' });
  await assert.rejects(manager.cleanupWorktree(wt, {
    force: true, expectedSnapshotHash: review.snapshotHash, expectedCleanupHash: review.cleanupHash
  }), { code: 'worktree-untracked-scan-failed' });
  assert.equal(existsSync(wt.worktreePath), true);

  failUntracked = false;
  const cleaned = await manager.cleanupWorktree(wt, {
    force: true, expectedSnapshotHash: review.snapshotHash, expectedCleanupHash: review.cleanupHash
  });
  assert.equal(cleaned.cleaned, true);
  assert.equal(existsSync(wt.worktreePath), false);
});

test('H2a refuses a dependency containing the Worktree root or data root', async t => {
  const { root, repo, paths } = repoFixture(t);
  const repoLocalManager = new WorktreeManager(getDataPaths(join(repo, 'private-data')));
  const repoLocal = await repoLocalManager.createWorktree({ sessionId: 'repo-local', backend: 'codex', sourceCwd: repo });
  assert.equal(repoLocal.baseMode, 'head');
  assert.equal(repoLocalManager.readWorktreeOps(repoLocal.sessionId).at(-1).phase, 'completed');
  put(repo, 'local/dep.txt');
  const exercise = async (layout, sessionId) => {
    const manager = new WorktreeManager(layout);
    const wt = await manager.createWorktree({
      sessionId, backend: 'codex', sourceCwd: repo, worktreeBase: 'head', copyDependencies: ['local']
    });
    assert.deepEqual(wt.copiedDependencies, []);
    assert.equal(existsSync(join(wt.worktreePath, 'local')), false);
    assert.equal(manager.readWorktreeOps(sessionId).findLast(entry => entry.op === 'copy_dep').detail.code, 'invalid-copy-dependency');
  };
  await exercise({ ...paths, worktreesDir: join(repo, 'local', 'worktrees') }, 'nested-worktree');
  const dataDir = join(repo, 'local', 'data');
  mkdirSync(dataDir);
  await exercise({ ...paths, dataDir }, 'nested-data');
  const alias = join(root, 'data-alias');
  symlinkSync(dataDir, alias);
  await exercise({ ...paths, dataDir: alias }, 'nested-data-alias');
});

test('H2a refuses dependency directories and files inside a repo-local dataDir', async t => {
  const { repo } = repoFixture(t);
  const manager = new WorktreeManager(getDataPaths(join(repo, 'private-data')));
  const dependencies = ['private-data/cache', 'private-data/state.db'];
  put(repo, 'private-data/cache/entry.txt');
  put(repo, 'private-data/state.db');

  const wt = await manager.createWorktree({
    sessionId: 'repo-local-data-dependencies', backend: 'codex', sourceCwd: repo,
    worktreeBase: 'head', copyDependencies: dependencies
  });
  assert.deepEqual(wt.copiedDependencies, []);
  for (const path of dependencies) assert.equal(existsSync(join(wt.worktreePath, path)), false, path);
  const failures = manager.readWorktreeOps(wt.sessionId).filter(row => row.op === 'copy_dep' && row.phase === 'failed');
  assert.deepEqual(failures.map(row => [row.detail.dependency, row.detail.code]),
    dependencies.map(path => [path, 'invalid-copy-dependency']));
});

test('H2a normalizes manifest path keys and bounds manifest size', async t => {
  const { manager, repo, create } = repoFixture(t);
  const file = 'node_modules/cafe\u0301.txt';
  put(repo, file);
  const wt = await create('deps-unicode', { copyDependencies: ['node_modules'] });
  const path = manager._dependencyManifestPath(wt.worktreePath);
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(manifest.files[0][0], file.normalize('NFC'));
  manifest.files[0][0] = file.normalize('NFD');
  writeFileSync(path, JSON.stringify(manifest));
  const clean = await manager.computeSealedTree(wt);
  assert.equal(clean.ignoredFileCount, 0);
  put(wt.worktreePath, file, 'changed');
  assert.equal((await manager.computeSealedTree(wt)).ignoredFiles[0].normalize('NFC'), file.normalize('NFC'));
  truncateSync(path, 64 * 1024 * 1024 + 1);
  await assert.rejects(manager.computeSealedTree(wt), { code: 'worktree-dependency-scan-failed' });
  await assert.rejects(manager.cleanupWorktree(wt, {
    force: true, expectedSnapshotHash: clean.snapshotHash, expectedCleanupHash: clean.cleanupHash
  }), { code: 'worktree-dependency-scan-failed' });
  assert.equal(existsSync(path), true);
});

test('H2b startup reconciliation retains active manifests and removes orphan manifests and atomic temp files', async t => {
  const { manager, paths, repo, create } = repoFixture(t);
  put(repo, '.venv/pyvenv.cfg');
  const active = await create('manifest-active', { copyDependencies: ['.venv'] });
  const orphan = await create('manifest-orphan', { copyDependencies: ['.venv'] });
  const missing = await create('manifest-missing', { copyDependencies: ['.venv'] });
  rmSync(missing.worktreePath, { recursive: true });
  const manifest = manager._dependencyManifestPath(active.worktreePath);
  const temp = put(dirname(manifest), `${basename(manifest)}.tmp-0000000000000000`);
  const opsDir = join(paths.runtimeDir, 'worktree-ops');
  const opsTemp = put(opsDir, `${readdirSync(opsDir)[0]}.tmp-0000000000000000`);
  const unrelated = put(dirname(manifest), 'unrelated.tmp-0000000000000000');
  await manager.reconcileActiveWorktrees({ call: async () => [storedWorktree(active), storedWorktree(missing)] });
  assert.equal(existsSync(manifest), true);
  assert.equal((await manager.computeSealedTree(active)).ignoredFileCount, 0);
  for (const path of [temp, opsTemp, manager._dependencyManifestPath(orphan.worktreePath), manager._dependencyManifestPath(missing.worktreePath)]) {
    assert.equal(existsSync(path), false, path);
  }
  assert.equal(existsSync(unrelated), true);
});

test('H2b durably records worktree operations and prunes old logs', async t => {
  const { repo, git, paths, manager, create } = repoFixture(t);
  const wt = await create('ops-apply', { copyDependencies: Array(70).fill('../refused') });
  const record = storedWorktree(wt);
  let log = manager.readWorktreeOps(wt.sessionId);
  assert.equal(log.filter(row => row.op === 'copy_dep' && row.phase === 'started').length, 32);
  assert.equal(log.at(-1).phase, 'completed');
  for (let i = 0; i < 32; i++) {
    await assert.rejects(manager.cleanupWorktree(record, { allowMissingOnly: true }), { code: 'worktree-reappeared' });
  }
  assert.equal(manager.readWorktreeOps(wt.sessionId).length, 128);
  put(wt.worktreePath, 'apply.txt', 'applied\n');
  const { snapshotHash } = await manager.computeSealedTree(record);
  const reviewed = { expectedSnapshotHash: snapshotHash, expectedTargetHead: wt.baseSha, expectedTargetRef: 'refs/heads/main' };
  await assert.rejects(manager.applyWorktreeSnapshot(record, { ...reviewed, expectedSnapshotHash: 'stale' }), {
    code: 'snapshot-hash-mismatch'
  });
  assert.equal((await manager.applyWorktreeSnapshot(record, reviewed)).outcome, 'applied');
  assert.equal(readFileSync(join(repo, 'apply.txt'), 'utf8'), 'applied\n');
  await manager.cleanupWorktree({ ...record, status: 'applied', snapshot_hash: snapshotHash });
  await assert.rejects(create('ops-apply', { worktreeBase: 'snapshot', includeUntracked: ['missing'] }), {
    code: 'invalid-include-untracked'
  });
  log = new WorktreeManager(paths).readWorktreeOps(wt.sessionId);
  assert.deepEqual(log.slice(-8).map(r => [r.op, r.phase]), [
    ['apply', 'started'], ['apply', 'failed'], ['apply', 'started'], ['apply', 'completed'],
    ['cleanup', 'started'], ['cleanup', 'completed'], ['create', 'started'], ['create', 'failed']
  ]);
  assert.equal(log.findLast(r => r.op === 'apply' && r.phase === 'failed').detail.code, 'snapshot-hash-mismatch');
  assert.ok(log.every(r => r.sessionId === wt.sessionId && r.worktreePath === wt.worktreePath
    && r.branchName === wt.branchName && Number.isFinite(Date.parse(r.ts))));

  git('add', '.');
  git('commit', '-qm', 'Apply fixture');
  const merge = await create('ops-merge');
  put(merge.worktreePath, 'merged.txt');
  const sealed = await manager.computeSealedTree(merge);
  assert.equal((await manager.applyWorktreeSnapshot(merge, {
    ...reviewed, mode: 'merge', expectedSnapshotHash: sealed.snapshotHash, expectedTargetHead: merge.baseSha
  })).outcome, 'merged');
  assert.deepEqual(manager.readWorktreeOps(merge.sessionId).slice(-2).map(r => [r.op, r.phase]),
    [['merge', 'started'], ['merge', 'completed']]);

  const opsDir = join(paths.runtimeDir, 'worktree-ops');
  const files = readdirSync(opsDir);
  assert.equal(statSync(opsDir).mode & 0o777, 0o700);
  assert.equal(files.length, 2);
  for (const file of files) {
    assert.match(file, /^[a-f0-9]{64}\.jsonl$/);
    const path = join(opsDir, file);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    if (JSON.parse(readFileSync(path, 'utf8').split('\n')[0]).sessionId === wt.sessionId) utimesSync(path, 0, 0);
  }
  assert.deepEqual(manager.readWorktreeOps('../../outside'), []);
  await manager.reconcileActiveWorktrees({ call: async () => [] });
  assert.deepEqual(manager.readWorktreeOps(wt.sessionId), []);
  assert.equal(manager.readWorktreeOps(merge.sessionId).at(-1).phase, 'completed');
  assert.equal(readdirSync(paths.runtimeDir).some(name => name.startsWith('wt-')), false);
});

test('H2b log I/O failure keeps worktree creation and cleanup usable', async t => {
  const { paths, manager, create } = repoFixture(t);
  put(paths.runtimeDir, 'worktree-ops', 'a file blocks creation of the log directory');
  const wt = await create('ops-unavailable');
  assert.deepEqual(manager.readWorktreeOps(wt.sessionId), []);
  assert.equal((await manager.cleanupWorktree(wt)).cleaned, true);
});

test('H5a CDP authorizes only the top default context with the attached origin and nonce', async t => {
  const origin = 'http://localhost:1234';
  const target = { id: 'target', type: 'page', url: `${origin}/`, webSocketDebuggerUrl: 'ws://localhost:1235/devtools/page/target' };
  const commands = [];
  class FakeWebSocket extends EventTarget {
    static OPEN = 1;
    readyState = FakeWebSocket.OPEN;

    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }

    message(msg) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(msg) }));
    }

    send(data) {
      const { id, method } = JSON.parse(data);
      commands.push(method);
      let result = {};
      if (method === 'Page.getFrameTree') {
        this.message(context(1));
        result = { frameTree: { frame: { id: 'top' } } };
      } else if (method === 'Runtime.enable') {
        this.message(context(2));
      } else if (method === 'Runtime.evaluate') {
        result = { result: { value: { ok: true, origin } } };
      }
      this.message({ id, result });
    }

    close() { this.dispatchEvent(new Event('close')); }
  }

  function context(id, overrides = {}, world = {}) {
    return { method: 'Runtime.executionContextCreated', params: {
      context: { id, origin, auxData: { isDefault: true, type: 'default', frameId: 'top', ...world }, ...overrides }
    } };
  }

  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => { globalThis.WebSocket = originalWebSocket; });
  const bridge = new CdpHostBridge({});
  t.after(() => bridge.stop());
  t.mock.method(bridge, '_discoverTargets', async () => [target]);
  t.mock.method(bridge, '_loadNativeUiBundle', () => ({ hash: 'fixture', code: '' }));
  t.mock.method(bridge, '_discoverDeclaredNames', async () => []);
  t.mock.method(bridge, '_registerBootstrap', async () => {});
  t.mock.method(bridge, 'pushSnapshotAll', async () => {});
  const rpc = t.mock.method(bridge, '_handleRpc', async () => {});

  await bridge._scanAndAttach();
  assert.deepEqual(commands.slice(0, 5), ['Page.enable', 'Page.getFrameTree', 'Runtime.enable', 'Runtime.evaluate', 'Runtime.addBinding']);
  const session = bridge.sessions.get(target.id);
  const { ws } = session;
  const event = (method, params) => ws.message({ method, params });
  const binding = (id, nonce = session.actionNonce) => event('Runtime.bindingCalled', {
    name: '__agysubNativeHost', executionContextId: id, payload: JSON.stringify({ nonce, method: 'status.get' })
  });
  assert.equal(session.topFrameId, 'top');
  assert.equal(session.origin, origin);
  ws.message(context(3, {}, { frameId: 'iframe' }));
  ws.message(context(4, {}, { isDefault: false }));
  ws.message(context(5, {}, { type: 'isolated' }));
  ws.message(context(6, { origin: 'http://localhost:1236' }));
  ws.message(context(7, { auxData: undefined }));
  event('Page.frameNavigated', { frame: { id: 'iframe', parentId: 'top' } });
  for (const id of [3, 4, 5, 6, 7, 999, undefined]) binding(id);
  binding(1, 'wrong-nonce');
  session.origin = '';
  ws.message(context(9, { origin: '' }));
  binding(1);
  binding(9);
  assert.equal(rpc.mock.callCount(), 0);
  session.origin = origin;
  binding(1);
  binding(2);
  assert.deepEqual(rpc.mock.calls.map(call => call.arguments[2]), [1, 2]);
  event('Runtime.executionContextDestroyed', { executionContextId: 1 });
  binding(1);
  event('Page.frameNavigated', { frame: { id: 'new-top' } });
  binding(2);
  ws.message(context(8, {}, { frameId: 'new-top' }));
  binding(8);
  event('Runtime.executionContextsCleared', {});
  binding(8);
  assert.deepEqual(rpc.mock.calls.map(call => call.arguments[2]), [1, 2, 8]);
});

test('H5b measures clipboard input in UTF-8 and starts pbcopy only at or below 2 MiB', async t => {
  const copies = [];
  mockExec(t, (bin, _args, _options, cb) => {
    if (bin !== '/usr/bin/pbcopy') return;
    return { stdin: new Writable({
      write(chunk, _encoding, done) { copies.push(chunk.length); done(); },
      final(done) { done(); cb(null); }
    }) };
  });
  assert.equal(MAX_CLIPBOARD_BYTES, 2 * 1024 * 1024);
  const boundary = '🙂'.repeat(MAX_CLIPBOARD_BYTES / 4);
  await assert.rejects(copyClipboardMac(boundary + 'a'), { code: 'clipboard-too-large', message: /2 MiB UTF-8/ });
  await assert.rejects(copyClipboardMac('a'.repeat(MAX_CLIPBOARD_BYTES + 1)), { code: 'clipboard-too-large' });
  const bridge = new CdpHostBridge({ orchestrator: { probeBackends: async ({ force }) => [{ force }] } });
  const rpc = async (method, params) => {
    let reply;
    await bridge._handleRpc({ sendRpcReply: (_id, result) => { reply = result; } }, { id: 'rpc', method, params });
    return reply;
  };
  for (const text of [null, undefined, 0, 1, false, { text: 'nested' }]) {
    await assert.rejects(copyClipboardMac(text), { code: 'invalid-clipboard-text' });
    assert.equal((await rpc('clipboard.copy', { text })).code, 'invalid-clipboard-text');
  }
  assert.deepEqual(copies, []);
  for (const [params, force] of [[null, false], [{ force: 1 }, false], [{ force: 'true' }, false], [{ force: true }, true]]) {
    assert.deepEqual(await rpc('probes.get', params), { probes: [{ force }] });
  }
  if (process.platform === 'darwin') {
    assert.equal(await copyClipboardMac(boundary), true);
    assert.deepEqual(copies, [MAX_CLIPBOARD_BYTES]);
  }
});

function daemonFixture(t) {
  const dataDir = tempDir(t);
  const headers = { host: '127.0.0.1:10000', 'x-sidecar-token': 'batch-h-token' };
  const options = { dataDir, uiToken: headers['x-sidecar-token'], enableCdpBridge: false };
  const owner = new SubagentsDaemon(options);
  const proxy = new SubagentsDaemon(options);
  const calls = [];
  owner.isOwner = true;
  owner.ownerEpoch = 9;
  owner.eventBus = new EventBus();
  owner.orchestrator = { probeBackends: async ({ force }) => [{ force }] };
  put(owner.paths.runtimeDir, 'daemon.sock', 'in-memory transport');

  const handlers = new Map();
  t.mock.method(http, 'createServer', handler => {
    const server = { once() {}, listen: (_port, _host, cb) => cb(), address: () => ({ port: 10000 }) };
    handlers.set(server, handler);
    return server;
  });

  // Exercise proxy framing and the real owner dispatcher with an already-authenticated test peer.
  t.mock.method(net, 'createConnection', socketPath => {
    assert.equal(socketPath, owner.paths.daemonSock);
    const socket = new EventEmitter();
    const send = msg => queueMicrotask(() => socket.emit('data', Buffer.from(JSON.stringify(msg) + '\n')));
    Object.assign(socket, {
      destroyed: false,
      setTimeout() {},
      destroy() { this.destroyed = true; this.emit('close'); },
      end() { this.destroy(); },
      write(line) {
        const msg = JSON.parse(line);
        if (msg.type === 'hello') send({ type: 'hello_ack', ok: true, ownerEpoch: owner.ownerEpoch });
        else {
          calls.push(msg);
          void owner._processUdsMessage(msg, { socket, sendLine: send, isAuthenticated: () => true, getRole: () => 'sidecar-proxy' });
        }
      }
    });
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  });

  async function request(daemon, url) {
    const req = Object.assign(new EventEmitter(), { method: 'GET', url, headers });
    const result = { status: 0, chunks: [], close: () => req.emit('close') };
    const ready = Promise.withResolvers();
    const res = Object.assign(new EventEmitter(), {
      writableLength: 0,
      writeHead(status) { result.status = status; },
      write(chunk) { result.chunks.push(String(chunk)); ready.resolve(); },
      end(chunk) { this.writableEnded = true; if (chunk) this.write(chunk); }
    });
    t.after(result.close);
    await handlers.get(daemon.httpServer)(req, res);
    await ready.promise;
    return result;
  }

  return { owner, proxy, calls, request, start: () => Promise.all([owner._startHttpServer(), proxy._startHttpServer()]) };
}

test('H8c owner HTTP and HTTP-to-UDS proxy forward force and default to cached probes', { timeout: 5000 }, async t => {
  const { owner, proxy, calls, request, start } = daemonFixture(t);
  await start();
  for (const daemon of [owner, proxy]) {
    for (const [query, force] of [['', false], ['?force=false', false], ['?force=0', false], ['?force=1', true], ['?force=true', true]]) {
      const res = await request(daemon, `/api/probes${query}`);
      assert.equal(res.status, 200);
      assert.deepEqual(JSON.parse(res.chunks.join('')), { probes: [{ force }] });
      if (daemon === proxy) assert.deepEqual(calls.at(-1).params, { force });
    }
  }
  const lines = [];
  const ctx = { isAuthenticated: () => true, getRole: () => 'test', sendLine: line => lines.push(line) };
  for (const [id, params] of [null, { force: 1 }, { force: 'true' }, { force: true }].entries()) {
    await owner._processUdsMessage({ id, method: 'probe_backends', params }, ctx);
  }
  assert.deepEqual(lines.map(line => line.result.probes[0].force), [false, false, false, true]);
});

test('H8c owner SSE and proxy UDS filter both event kinds with runIds and preserve runId', { timeout: 5000 }, async t => {
  const { owner, proxy, calls, request, start } = daemonFixture(t);
  await start();
  const direct = await request(owner, '/api/stream?runIds=a,%20b');
  const proxied = await request(proxy, '/api/stream?runIds=a&runIds=b');
  assert.deepEqual(calls.at(-1).params, { runId: '', runIds: 'a,b' });
  const single = await request(proxy, '/api/stream?runId=c');
  const intersection = await request(proxy, '/api/stream?runId=b&runIds=a,b');
  const directBlank = await request(owner, '/api/stream?runIds=,');
  const proxiedBlank = await request(proxy, '/api/stream?runIds=,%20,');
  assert.equal(calls.at(-1).params.runIds, '');

  const lines = [];
  const socket = new EventEmitter();
  t.after(() => socket.emit('close'));
  await owner._processUdsMessage({ id: 7, method: 'subscribe_events', params: { runIds: [' b ', 'c'] } }, {
    socket, isAuthenticated: () => true, getRole: () => 'test', sendLine: line => lines.push(line)
  });
  assert.deepEqual(lines[0], { id: 7, ok: true, result: { subscribed: true } });

  const event = runId => ({ kind: 'event', event: { runId, type: 'text' } });
  const status = runId => ({ kind: 'run_status', runId, status: 'running' });
  const globalEvents = [{ kind: 'follow_up_changed', sessionId: 's' }, { kind: 'ui_navigate', sessionId: 's' }];
  const forRuns = (...ids) => [...ids.flatMap(id => [event(id), status(id)]), ...globalEvents];
  for (const msg of forRuns('a', 'c', 'b')) owner.eventBus._broadcast(msg);
  await delay(70);
  for (const [response, expected] of [
    [direct, forRuns('a', 'b')], [proxied, forRuns('a', 'b')],
    [single, forRuns('c')], [intersection, forRuns('b')],
    [directBlank, forRuns('a', 'c', 'b')], [proxiedBlank, forRuns('a', 'c', 'b')]
  ]) {
    assert.equal(response.status, 200);
    const batches = response.chunks.filter(chunk => chunk.startsWith('event: batch\n'));
    assert.deepEqual(batches.flatMap(batch => JSON.parse(batch.split('\n')[1].slice('data: '.length))), expected);
    response.close();
  }
  assert.deepEqual(lines.slice(1), [{ type: 'stream_batch', items: forRuns('c', 'b') }]);
  socket.emit('close');
  assert.equal(owner.eventBus.subscribers.size, 0);
});

test('H8c bounds runIds before subscribing on HTTP and UDS', { timeout: 5000 }, async t => {
  const { owner, proxy, request, start } = daemonFixture(t);
  await start();
  const ids = Array.from({ length: 256 }, (_, i) => `r${i}`);
  ids[0] = 'x'.repeat(128);
  const stream = await request(proxy, `/api/stream?runIds=${ids.join(',')}`);
  assert.equal(stream.status, 200);
  stream.close();
  for (const badIds of [[...ids, 'extra'], ['x'.repeat(129)]]) {
    for (const daemon of [owner, proxy]) {
      const response = await request(daemon, `/api/stream?runIds=${badIds.join(',')}`);
      assert.equal(response.status, 400);
      assert.equal(JSON.parse(response.chunks[0]).code, 'invalid-run-ids');
    }
    let line;
    await owner._processUdsMessage({ id: 1, method: 'subscribe_events', params: { runIds: badIds } }, {
      isAuthenticated: () => true, getRole: () => 'test', sendLine: msg => { line = msg; }
    });
    assert.equal(line.error.code, 'invalid-run-ids');
  }
  assert.equal(owner.eventBus.subscribers.size, 0);
});
