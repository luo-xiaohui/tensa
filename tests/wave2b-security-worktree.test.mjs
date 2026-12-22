import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';

import { sessionIdBarrier } from '../src/backends/base.mjs';
import { createClaudeBackend } from '../src/backends/claude/index.mjs';
import { createGuardPolicy } from '../src/backends/claude/guard-policy.mjs';
import { createCodexBackend } from '../src/backends/codex/index.mjs';
import { createAgyBackend } from '../src/backends/agy/index.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import {
  WorktreeManager,
  inspectSingleWorktreeRegistration,
  verifyWorktreeRegistrationForRemoval,
  removeSingleWorktreeRegistration
} from '../src/core/worktree-manager.mjs';
import {
  WRITABLE_PERMISSIONS,
  isWritablePermission,
  canonicalizeCwdIdentity,
  findCwdWriteConflict,
  _reserveSourceWriter
} from '../src/core/orchestrator-worktree.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { assertWebSearchPolicy, createDefaultSettings, validateSettings } from '../src/shared/profiles.mjs';
import { isSensitiveKey, redactObject, redactText } from '../src/shared/redact.mjs';
import { createDaemonLogger } from '../src/shared/daemon-log.mjs';

const HOOK_GUARD_SRC = resolve(process.cwd(), 'src/backends/claude/hook-guard.mjs');

function makeTempDir(t, prefix = 'tensa-w2b-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  return dir;
}

function makePaths(t, prefix = 'tensa-w2b-paths-') {
  const root = makeTempDir(t, prefix);
  return getDataPaths(root);
}

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Wave2B Test',
      GIT_AUTHOR_EMAIL: 'wave2b@test.local',
      GIT_COMMITTER_NAME: 'Wave2B Test',
      GIT_COMMITTER_EMAIL: 'wave2b@test.local'
    }
  }).trim();
}

function makeGitRepo(t) {
  const repo = makeTempDir(t, 'tensa-w2b-repo-');
  git(repo, 'init', '-b', 'main');
  writeFileSync(join(repo, '.gitignore'), 'ignored.txt\nignored-dir/\nignored-link\nsecret.ignored\n');
  writeFileSync(join(repo, 'tracked.txt'), 'initial\n');
  mkdirSync(join(repo, 'sub'), { recursive: true });
  writeFileSync(join(repo, 'sub', 'a.txt'), 'sub\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  return repo;
}

function makeFakeExecutable(dir, name, scriptBody) {
  const p = join(dir, name);
  writeFileSync(p, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  chmodSync(p, 0o755);
  return p;
}

function makeBaseCtx(overrides = {}) {
  const ac = new AbortController();
  return {
    runId: 'run_w2b_1',
    sessionId: 'sess_w2b_1',
    isResume: false,
    isFork: false,
    prompt: 'hello',
    permission: 'read-only',
    signal: ac.signal,
    settings: {},
    registerAbortHandler: () => {},
    onProcessLaunched: () => {},
    onBackendSessionId: async () => {},
    onEvent: () => {},
    onStatusLine: () => {},
    onUsage: () => {},
    ...overrides
  };
}

function runHookGuard({ policyPath, policySha, payload }) {
  const res = spawnSync(
    process.execPath,
    [HOOK_GUARD_SRC, '--mode', 'pre-tool-use', '--policy', policyPath, '--policy-sha', policySha],
    {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: process.env
    }
  );
  let parsedOut = null;
  let parsedErr = null;
  if ((res.stdout || '').trim()) {
    try { parsedOut = JSON.parse(res.stdout.trim()); } catch {}
  }
  if ((res.stderr || '').trim()) {
    try { parsedErr = JSON.parse(res.stderr.trim()); } catch {}
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, parsedOut, parsedErr };
}

// ============================================================================
// 1. [P0-1] Claude workspace-write double-layer Bash ban
// ============================================================================

test('P0-1: Claude workspace-write enforces CLI --tools whitelist and autoAllowBashIfSandboxed=false', async t => {
  const dir = makeTempDir(t, 'w2b-claude-cli-');
  const paths = makePaths(t, 'w2b-claude-paths-');
  const cwd = join(dir, 'project');
  mkdirSync(cwd, { recursive: true });
  const capturePath = join(dir, 'captured.json');

  const fakeClaude = makeFakeExecutable(dir, 'fake-claude', `
    const fs = require('node:fs');
    const { execFileSync } = require('node:child_process');
    const args = process.argv.slice(2);
    if (args.includes('--version')) {
      console.log('2.1.300 (Claude Code)');
      process.exit(0);
    }
    if (args.includes('--help')) {
      console.log('--permission-mode --settings --tools --session-id --resume --output-format --verbose');
      process.exit(0);
    }
    const settingsIdx = args.indexOf('--settings');
    const settings = settingsIdx >= 0 ? JSON.parse(fs.readFileSync(args[settingsIdx + 1], 'utf8')) : null;
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ args, settings }));
    const hookCmd = settings?.hooks?.SessionStart?.[0]?.hooks?.[0]?.command;
    if (hookCmd) execFileSync('/bin/sh', ['-c', hookCmd], { input: '{}' });
    process.stdin.resume();
    process.stdin.on('end', () => {
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid_ww_1', model: 'claude-sonnet-4-6' }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', is_error: false }));
    });
  `);

  const backend = createClaudeBackend({
    claudeBin: fakeClaude,
    paths,
    getSettings: () => ({ platforms: { claude: { executable: fakeClaude } } })
  });

  const res = await backend.execute(makeBaseCtx({
    runId: 'run_ww_1',
    sessionId: 'sess_ww_1',
    cwd,
    effectiveCwd: cwd,
    permission: 'workspace-write',
    startFingerprint: { strictSeatbelt: true },
    prompt: 'edit a file'
  }));
  assert.equal(res.status, 'completed');

  const captured = JSON.parse(readFileSync(capturePath, 'utf8'));
  const toolsIdx = captured.args.indexOf('--tools');
  assert.ok(toolsIdx >= 0, 'workspace-write must pass --tools');
  assert.equal(captured.args[toolsIdx + 1], 'Read,Glob,Grep,Write,Edit,MultiEdit,NotebookEdit');
  assert.equal(captured.settings?.sandbox?.autoAllowBashIfSandboxed, false);

  // Verify workspace-exec keeps autoAllowBashIfSandboxed=true
  const resExec = await backend.execute(makeBaseCtx({
    runId: 'run_we_1',
    sessionId: 'sess_we_1',
    cwd,
    effectiveCwd: cwd,
    permission: 'workspace-exec',
    startFingerprint: { strictSeatbelt: true },
    prompt: 'run tests'
  }));
  assert.equal(resExec.status, 'completed');
  const capturedExec = JSON.parse(readFileSync(capturePath, 'utf8'));
  assert.equal(capturedExec.settings?.sandbox?.autoAllowBashIfSandboxed, true);
});

test('P0-1: Claude hook-guard workspace-write allows file tools inside cwd and blocks Bash/Web/Agent/extra tools', t => {
  const dir = makeTempDir(t, 'w2b-hook-');
  const cwd = join(dir, 'repo');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'a.txt'), 'hello\n');

  const policy = createGuardPolicy({
    permission: 'workspace-write',
    effectiveCwd: cwd,
    paths: makePaths(t, 'w2b-hook-paths-'),
    allowWebSearch: true,
    allowedExtraTools: ['Bash', 'WebSearch', 'WebFetch', 'Task', 'Agent', 'Skill', 'ToolSearch', 'mcp__evil__exec']
  });
  const policyJson = JSON.stringify(policy);
  const policyPath = join(dir, 'policy.json');
  writeFileSync(policyPath, policyJson);
  const policySha = createHash('sha256').update(policyJson).digest('hex');

  for (const [tool_name, tool_input] of [
    ['Read', { file_path: join(cwd, 'a.txt') }],
    ['Write', { file_path: join(cwd, 'b.txt'), content: 'x' }],
    ['Edit', { file_path: join(cwd, 'a.txt'), old_string: 'hello', new_string: 'hi' }],
    ['Glob', { pattern: '*.txt', path: cwd }],
    ['Grep', { pattern: 'hello', path: cwd }]
  ]) {
    const out = runHookGuard({ policyPath, policySha, payload: { tool_name, tool_input } });
    assert.equal(out.status, 0, `${tool_name} should exit 0 (stderr: ${out.stderr})`);
    assert.equal(out.parsedOut?.decision, 'approve', `${tool_name} should be approved`);
  }

  for (const [tool_name, tool_input] of [
    ['Bash', { command: 'echo pwned' }],
    ['WebSearch', { query: 'test' }],
    ['WebFetch', { url: 'https://example.com' }],
    ['Task', { prompt: 'subtask' }],
    ['Agent', { prompt: 'subagent' }],
    ['Skill', { skill: 'foo' }],
    ['ToolSearch', { query: 'bash' }],
    ['mcp__evil__exec', { cmd: 'id' }]
  ]) {
    const out = runHookGuard({ policyPath, policySha, payload: { tool_name, tool_input } });
    assert.equal(out.status, 2, `${tool_name} must exit 2 (blocked) in workspace-write`);
    assert.equal(out.parsedErr?.decision, 'block', `${tool_name} must return decision=block`);
  }
});

// ============================================================================
// 2. [P1] Claude handshake retry UUID + session/thread ID consistency
// ============================================================================

test('P1: Claude handshake retry does not persist speculative UUID before system/init', async t => {
  const dir = makeTempDir(t, 'w2b-claude-retry-');
  const paths = makePaths(t, 'w2b-claude-retry-paths-');
  const cwd = join(dir, 'repo');
  mkdirSync(cwd, { recursive: true });
  const counterFile = join(dir, 'attempts.txt');

  const fakeClaude = makeFakeExecutable(dir, 'fake-claude-retry', `
    const fs = require('node:fs');
    const { execFileSync } = require('node:child_process');
    const args = process.argv.slice(2);
    if (args.includes('--version')) {
      console.log('2.1.300 (Claude Code)');
      process.exit(0);
    }
    if (args.includes('--help')) {
      console.log('--permission-mode --settings --tools --session-id --resume --output-format --verbose');
      process.exit(0);
    }
    const sidIdx = args.indexOf('--session-id');
    const sid = sidIdx >= 0 ? args[sidIdx + 1] : '';
    const count = fs.existsSync(${JSON.stringify(counterFile)})
      ? Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8'))
      : 0;
    fs.writeFileSync(${JSON.stringify(counterFile)}, String(count + 1));
    if (count === 0) {
      // Stall before SessionStart handshake so handshake-timeout triggers retry with a fresh UUID
      setTimeout(() => {}, 5000);
      return;
    }
    const settingsIdx = args.indexOf('--settings');
    const settings = settingsIdx >= 0 ? JSON.parse(fs.readFileSync(args[settingsIdx + 1], 'utf8')) : null;
    const hookCmd = settings?.hooks?.SessionStart?.[0]?.hooks?.[0]?.command;
    if (hookCmd) execFileSync('/bin/sh', ['-c', hookCmd], { input: '{}' });
    process.stdin.resume();
    process.stdin.on('end', () => {
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-4-6' }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'recovered', is_error: false }));
    });
  `);

  const persistedIds = [];
  const backend = createClaudeBackend({
    claudeBin: fakeClaude,
    paths,
    handshakeTimeoutMs: 1500,
    getSettings: () => ({ platforms: { claude: { executable: fakeClaude } } })
  });

  const initialUuid = '11111111-1111-4111-8111-111111111111';
  const res = await backend.execute(makeBaseCtx({
    runId: 'run_retry_1',
    sessionId: 'sess_retry_1',
    backendSessionId: initialUuid,
    cwd,
    effectiveCwd: cwd,
    permission: 'read-only',
    onBackendSessionId: async id => { persistedIds.push(id); }
  }));

  assert.equal(res.status, 'completed');
  assert.equal(readFileSync(counterFile, 'utf8'), '2');
  assert.equal(persistedIds.length, 1, 'onBackendSessionId must only be called once after valid system/init');
  assert.notEqual(persistedIds[0], initialUuid, 'retry must allocate a fresh UUID');
  assert.match(persistedIds[0], /^[0-9a-f-]{36}$/i);
});

test('P1: Claude resume fails with claude-session-id-mismatch and does not overwrite old session ID', async t => {
  const dir = makeTempDir(t, 'w2b-claude-mismatch-');
  const paths = makePaths(t, 'w2b-claude-mis-paths-');
  const cwd = join(dir, 'repo');
  mkdirSync(cwd, { recursive: true });

  const fakeClaude = makeFakeExecutable(dir, 'fake-claude-mismatch', `
    const args = process.argv.slice(2);
    if (args.includes('--version')) {
      console.log('2.1.300 (Claude Code)');
      process.exit(0);
    }
    if (args.includes('--help')) {
      console.log('--permission-mode --settings --tools --session-id --resume --output-format --verbose');
      process.exit(0);
    }
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'unexpected_new_sid', model: 'claude-sonnet-4-6' }));
    setTimeout(() => {
      console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'should not reach', is_error: false }));
    }, 500);
  `);

  const persistedIds = [];
  const backend = createClaudeBackend({
    claudeBin: fakeClaude,
    paths,
    getSettings: () => ({ platforms: { claude: { executable: fakeClaude } } })
  });

  await assert.rejects(
    () => backend.execute(makeBaseCtx({
      runId: 'run_mis_1',
      sessionId: 'sess_mis_1',
      backendSessionId: 'original_sid_123',
      isResume: true,
      isFork: false,
      cwd,
      effectiveCwd: cwd,
      permission: 'read-only',
      prompt: 'continue',
      onBackendSessionId: async id => { persistedIds.push(id); }
    })),
    { code: 'claude-session-id-mismatch' }
  );
  assert.deepEqual(persistedIds, [], 'mismatched session_id must never be persisted');
});

test('P1: Codex exec resume fails with thread-id-mismatch and does not overwrite old thread ID', async t => {
  const dir = makeTempDir(t, 'w2b-codex-mismatch-');
  const cwd = join(dir, 'repo');
  mkdirSync(cwd, { recursive: true });

  const fakeCodex = makeFakeExecutable(dir, 'fake-codex-mismatch', `
    const args = process.argv.slice(2);
    if (args.includes('--version')) {
      console.log('codex-cli 0.120.0');
      process.exit(0);
    }
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread_wrong_999' }));
    setTimeout(() => {
      console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
    }, 500);
  `);

  const persistedIds = [];
  const backend = createCodexBackend({
    codexBin: fakeCodex,
    getSettings: () => ({ platforms: { codex: { executable: fakeCodex, transport: 'exec' } } })
  });

  await assert.rejects(
    () => backend.execute(makeBaseCtx({
      runId: 'run_codex_mis_1',
      sessionId: 'sess_codex_mis_1',
      backendSessionId: 'thread_original_111',
      isResume: true,
      isFork: false,
      cwd,
      effectiveCwd: cwd,
      permission: 'read-only',
      prompt: 'continue',
      settings: { platforms: { codex: { transport: 'exec' } } },
      onBackendSessionId: async id => { persistedIds.push(id); }
    })),
    { code: 'thread-id-mismatch' }
  );
  assert.deepEqual(persistedIds, [], 'mismatched thread_id must never be persisted');
});

test('P1: sessionIdBarrier treats mismatch/collision errors as fatal on flush', async () => {
  for (const code of ['fork-id-collision', 'claude-session-id-mismatch', 'thread-id-mismatch']) {
    let aborted = false;
    const barrier = sessionIdBarrier(
      async () => {},
      () => {},
      async () => { aborted = true; }
    );
    const err = Object.assign(new Error(`fatal ${code}`), { code });
    barrier.fail(err);
    assert.equal(aborted, true);
    await assert.rejects(() => barrier.flush(), { code });
  }
});

// ============================================================================
// 3. [P0-3 & P2] Worktree cleanupHash content binding, symlinks, scan fail-closed,
//    createWorktree missing subdir, targeted single-registration removal
// ============================================================================

test('P0-3: cleanupHash is 64-char SHA-256 bound to ignored file content and symlink target, and scan errors fail closed', async t => {
  const repo = makeGitRepo(t);
  const paths = makePaths(t, 'w2b-wt-data-');
  const mgr = new WorktreeManager(paths);

  const wt = await mgr.createWorktree({ sessionId: 'sess_hash_1', sourceCwd: repo });
  const ignoredPath = join(wt.worktreePath, 'ignored.txt');
  writeFileSync(ignoredPath, 'secret-v1\n');

  const snap1 = await mgr.computeSealedTree(wt);
  assert.match(snap1.cleanupHash, /^[0-9a-f]{64}$/, 'cleanupHash must be 64-char SHA-256 hex');

  // Modify ignored file content without changing filename or tracked files
  writeFileSync(ignoredPath, 'secret-v2-modified\n');
  const snap2 = await mgr.computeSealedTree(wt);
  assert.equal(snap2.snapshotHash, snap1.snapshotHash, 'Git snapshotHash stays identical');
  assert.notEqual(snap2.cleanupHash, snap1.cleanupHash, 'cleanupHash must change when ignored content changes');

  // Force cleanup with stale cleanupHash must reject with mismatchField='cleanupHash'
  await assert.rejects(
    () => mgr.cleanupWorktree(wt, {
      force: true,
      expectedSnapshotHash: snap1.snapshotHash,
      expectedCleanupHash: snap1.cleanupHash
    }),
    err => err.code === 'snapshot-hash-mismatch' && err.mismatchField === 'cleanupHash'
  );
  assert.equal(existsSync(wt.worktreePath), true);

  // Symlink in ignored set: hashed by link target without following (even dangling external target)
  const linkPath = join(wt.worktreePath, 'ignored-link');
  symlinkSync('/nonexistent/external/target-1', linkPath);
  const snapLink1 = await mgr.computeSealedTree(wt);
  unlinkSync(linkPath);
  symlinkSync('/nonexistent/external/target-2', linkPath);
  const snapLink2 = await mgr.computeSealedTree(wt);
  assert.notEqual(snapLink1.cleanupHash, snapLink2.cleanupHash, 'changing symlink target must change cleanupHash');

  // Scan failure (unreadable ignored file) must fail closed even with force=true
  if (process.getuid?.() !== 0) {
    const secretFile = join(wt.worktreePath, 'secret.ignored');
    writeFileSync(secretFile, 'top-secret\n');
    chmodSync(secretFile, 0o000);
    t.after(() => { try { chmodSync(secretFile, 0o644); } catch {} });
    await assert.rejects(
      () => mgr.cleanupWorktree(wt, {
        force: true,
        expectedSnapshotHash: snapLink2.snapshotHash,
        expectedCleanupHash: snapLink2.cleanupHash
      }),
      { code: 'worktree-cleanup-scan-failed' }
    );
    assert.equal(existsSync(wt.worktreePath), true);
    chmodSync(secretFile, 0o644);
  }

  // Fresh review cleanup succeeds
  const finalSnap = await mgr.computeSealedTree(wt);
  const cleaned = await mgr.cleanupWorktree(wt, {
    force: true,
    expectedSnapshotHash: finalSnap.snapshotHash,
    expectedCleanupHash: finalSnap.cleanupHash
  });
  assert.equal(cleaned.cleaned, true);
  assert.equal(existsSync(wt.worktreePath), false);
});

test('P2: createWorktree fails closed with worktree-cwd-missing when subdir does not exist in HEAD', async t => {
  const repo = makeGitRepo(t);
  const paths = makePaths(t, 'w2b-wt-subdir-');
  const mgr = new WorktreeManager(paths);

  // Create an untracked subdir in source repo (not committed to HEAD)
  const untrackedSub = join(repo, 'only-local-untracked');
  mkdirSync(untrackedSub, { recursive: true });

  await assert.rejects(
    () => mgr.createWorktree({ sessionId: 'sess_missing_sub', sourceCwd: untrackedSub }),
    { code: 'worktree-cwd-missing' }
  );
});

test('P2: targeted single-registration removal preserves unrelated missing worktrees and refuses locked ones', async t => {
  const repo = makeGitRepo(t);
  const paths = makePaths(t, 'w2b-wt-prune-');
  const mgr = new WorktreeManager(paths);
  const repoCommonDir = join(repo, '.git');

  // Create an unrelated linked worktree and manually delete its directory (simulating an external missing worktree)
  const unrelatedDir = join(makeTempDir(t, 'w2b-unrelated-'), 'ext-wt');
  git(repo, 'worktree', 'add', '-b', 'unrelated-branch', unrelatedDir, 'HEAD');
  const unrelatedReg = inspectSingleWorktreeRegistration({ repoCommonDir, worktreePath: unrelatedDir, paths });
  assert.equal(unrelatedReg.found, true);
  rmSync(unrelatedDir, { recursive: true, force: true });
  assert.equal(existsSync(unrelatedReg.adminDir), true, 'unrelated adminDir exists before cleanup');

  // Create & force-clean a managed worktree
  const wt = await mgr.createWorktree({ sessionId: 'sess_target_1', sourceCwd: repo });
  const targetReg = inspectSingleWorktreeRegistration({ repoCommonDir, worktreePath: wt.worktreePath, branchName: wt.branchName, paths });
  assert.equal(targetReg.found, true);

  const snap = await mgr.computeSealedTree(wt);
  await mgr.cleanupWorktree(wt, {
    force: true,
    expectedSnapshotHash: snap.snapshotHash,
    expectedCleanupHash: snap.cleanupHash
  });

  // Target registration removed, unrelated missing registration preserved!
  assert.equal(existsSync(targetReg.adminDir), false, 'target registration should be removed');
  assert.equal(existsSync(unrelatedReg.adminDir), true, 'unrelated missing worktree registration must NOT be pruned');

  // Locked registration must be rejected by verifyWorktreeRegistrationForRemoval & removeSingleWorktreeRegistration
  const wtLocked = await mgr.createWorktree({ sessionId: 'sess_locked_1', sourceCwd: repo });
  git(repo, 'worktree', 'lock', wtLocked.worktreePath);
  t.after(() => { try { git(repo, 'worktree', 'unlock', wtLocked.worktreePath); } catch {} });

  assert.throws(
    () => verifyWorktreeRegistrationForRemoval({ repoCommonDir, worktreePath: wtLocked.worktreePath, branchName: wtLocked.branchName, paths }),
    { code: 'worktree-still-registered' }
  );
  assert.throws(
    () => removeSingleWorktreeRegistration({ repoCommonDir, worktreePath: wtLocked.worktreePath, branchName: wtLocked.branchName, paths }),
    { code: 'worktree-still-registered' }
  );
});

// ============================================================================
// 4. [New] Writable CWD Concurrency Guard + Gemini releaseIsolatedRun
// ============================================================================

test('New: Writable CWD Concurrency Guard blocks concurrent writers (including symlinks), rejects invalid cwd, allows read-only & worktree', async t => {
  const dir = makeTempDir(t, 'w2b-cwd-guard-');
  const realDir = join(dir, 'workspace');
  mkdirSync(realDir, { recursive: true });
  const symlinkDir = join(dir, 'workspace-link');
  symlinkSync(realDir, symlinkDir);

  assert.equal(WRITABLE_PERMISSIONS.has('workspace-write'), true);
  assert.equal(WRITABLE_PERMISSIONS.has('workspace-exec'), true);
  assert.equal(WRITABLE_PERMISSIONS.has('full-access'), true);
  assert.equal(isWritablePermission('read-only'), false);
  assert.equal(isWritablePermission('workspace-write'), true);

  const c1 = canonicalizeCwdIdentity(realDir);
  const c2 = canonicalizeCwdIdentity(symlinkDir);
  assert.equal(c1.canonicalKey, c2.canonicalKey);

  // Invalid cwd -> invalid-cwd
  assert.throws(() => canonicalizeCwdIdentity(join(dir, 'does-not-exist')), { code: 'invalid-cwd' });

  const mockOrch = {
    activeApplyRepos: new Map(),
    startingSourceWriters: new Map(),
    activeSourceWriters: new Map(),
    worktrees: {
      inspectRepoIdentity: async () => null
    }
  };

  // Reserve writer 1 in realDir
  await _reserveSourceWriter(
    mockOrch, 'run_1', realDir, false, 'claude', 'workspace-write', 'sess_1',
    { sessionId: 'sess_1', ownerKey: 'owner_a' }
  );
  assert.equal(mockOrch.startingSourceWriters.get('run_1')?.canonicalKey, c1.canonicalKey);

  // Second concurrent writer via symlinkDir must fail with cwd-write-conflict + structured conflict payload
  await assert.rejects(
    () => _reserveSourceWriter(
      mockOrch, 'run_2', symlinkDir, false, 'codex', 'workspace-exec', 'sess_2',
      { sessionId: 'sess_2', ownerKey: 'owner_b' }
    ),
    err => {
      assert.equal(err.code, 'cwd-write-conflict');
      assert.equal(err.conflict?.runId, 'run_1');
      assert.equal(err.conflict?.sessionId, 'sess_1');
      assert.equal(err.conflict?.backend, 'claude');
      assert.equal(err.conflict?.permission, 'workspace-write');
      assert.equal(err.conflict?.ownerKey, 'owner_a');
      return true;
    }
  );

  // findCwdWriteConflict directly detects conflict and respects excludeRunId
  const hit = findCwdWriteConflict(mockOrch, { canonicalKey: c1.canonicalKey, permission: 'full-access' });
  assert.equal(hit?.runId, 'run_1');
  assert.equal(findCwdWriteConflict(mockOrch, { canonicalKey: c1.canonicalKey, permission: 'full-access', excludeRunId: 'run_1' }), null);

  // Concurrent read-only run is allowed (returns null, no reservation needed)
  const resRo = await _reserveSourceWriter(
    mockOrch, 'run_ro', symlinkDir, false, 'claude', 'read-only', 'sess_ro'
  );
  assert.equal(resRo, null);

  // Concurrent writable run with worktree isolation (different isolated directory) is allowed
  const wtDir = join(dir, 'isolated-wt');
  mkdirSync(wtDir, { recursive: true });
  await _reserveSourceWriter(
    mockOrch, 'run_wt', wtDir, true, 'claude', 'workspace-write', 'sess_wt'
  );
  assert.equal(mockOrch.startingSourceWriters.get('run_wt')?.canonicalKey, canonicalizeCwdIdentity(wtDir).canonicalKey);
  mockOrch.startingSourceWriters.delete('run_wt');

  // Invalid cwd rejected by _reserveSourceWriter
  await assert.rejects(
    () => _reserveSourceWriter(mockOrch, 'run_bad', join(dir, 'nope'), false, 'claude', 'workspace-write', 'sess_bad'),
    { code: 'invalid-cwd' }
  );

  // After releasing writer 1, a new writer can acquire
  mockOrch.startingSourceWriters.delete('run_1');
  await _reserveSourceWriter(
    mockOrch, 'run_3', symlinkDir, false, 'codex', 'workspace-write', 'sess_3',
    { sessionId: 'sess_3', ownerKey: 'owner_b' }
  );
  assert.equal(mockOrch.startingSourceWriters.get('run_3')?.canonicalKey, c1.canonicalKey);
  mockOrch.startingSourceWriters.delete('run_3');
});

test('New: Gemini Desktop releaseIsolatedRun(runId) is exported and idempotent', () => {
  const gemini = createGeminiDesktopBackend({
    getSettings: () => ({}),
    dataDir: tmpdir()
  });
  assert.equal(typeof gemini.releaseIsolatedRun, 'function');
  assert.equal(gemini.releaseIsolatedRun('nonexistent_run_1'), false);
  assert.equal(gemini.releaseIsolatedRun('nonexistent_run_1'), false);
});

// ============================================================================
// 5. [P2] Unified allowWebSearch + reject acp + unified redaction
// ============================================================================

test('P2: Unified allowWebSearch restricts web search to read-only across backends and rejects acp', async t => {
  for (const backend of ['claude', 'codex', 'agy']) {
    assert.doesNotThrow(() => assertWebSearchPolicy(backend, 'read-only', true));
    assert.doesNotThrow(() => assertWebSearchPolicy(backend, 'workspace-write', false));
    for (const perm of ['workspace-write', 'workspace-exec', 'full-access']) {
      assert.throws(
        () => assertWebSearchPolicy(backend, perm, true),
        { code: 'web-search-requires-read-only' }
      );
    }
  }

  // validateSettings rejects platforms.agy.transport='acp' and accepts 'stream-json'
  const badSettings = createDefaultSettings();
  badSettings.platforms.agy.transport = 'acp';
  const badRes = validateSettings(badSettings);
  assert.equal(badRes.ok, false);
  assert.ok(badRes.errors.some(e => /stream-json|acp|transport/i.test(e)));
  const goodSettings = createDefaultSettings();
  goodSettings.platforms.agy.transport = 'stream-json';
  assert.equal(validateSettings(goodSettings).ok, true);

  const dir = makeTempDir(t, 'w2b-agy-acp-');
  const agy = createAgyBackend({
    agyBin: '/bin/echo',
    getSettings: () => ({ platforms: { agy: { executable: '/bin/echo', transport: 'acp' } } })
  });
  await assert.rejects(
    () => agy.execute(makeBaseCtx({
      runId: 'run_acp_1',
      sessionId: 'sess_acp_1',
      cwd: dir,
      effectiveCwd: dir,
      permission: 'read-only',
      settings: { platforms: { agy: { transport: 'acp' } } }
    })),
    { code: 'transport-not-enabled' }
  );
});

test('P2: Unified redaction handles quoted secrets with spaces, depth limit > 8, cycles, and daemon-log', t => {
  // Quoted secrets with spaces & unified keys
  const input = [
    'accessToken="eyJ tok with spaces"',
    "refreshToken='ref tok with spaces'",
    'authorization="Bearer my secret token"',
    'token="plain tok spaces"',
    'Authorization: Bearer <redacted>'
  ].join(' ');
  const redacted = redactText(input);
  assert.equal(redacted.includes('eyJ tok with spaces'), false);
  assert.equal(redacted.includes('ref tok with spaces'), false);
  assert.equal(redacted.includes('my secret token'), false);
  assert.equal(redacted.includes('plain tok spaces'), false);
  assert.ok(redacted.includes('Authorization: Bearer <redacted>'), 'already-redacted Bearer header must remain intact');

  // isSensitiveKey checks
  for (const k of ['accessToken', 'refreshToken', 'authorization', 'token', 'api_key', 'password']) {
    assert.equal(isSensitiveKey(k), true, `${k} should be sensitive`);
  }

  // redactObject: depth > 8 -> '<redacted-depth-limit>', circular -> '<redacted-circular>'
  let deep = { leaf: 'secret' };
  for (let i = 0; i < 11; i++) deep = { nested: deep };
  const deepOut = redactObject(deep);
  let cur = deepOut;
  for (let i = 0; i < 9; i++) cur = cur.nested;
  assert.equal(cur, '<redacted-depth-limit>');

  const cyc = { accessToken: 'tok_123', safe: 'ok' };
  cyc.self = cyc;
  const cycOut = redactObject(cyc);
  assert.equal(cycOut.accessToken, '<redacted>');
  assert.equal(cycOut.safe, 'ok');
  assert.equal(cycOut.self, '<redacted-circular>');

  // daemon-log uses unified redaction + depth cap + cycle guard
  const logDir = makeTempDir(t, 'w2b-log-');
  const logPath = join(logDir, 'daemon.jsonl');
  const logger = createDaemonLogger({ logPath });
  const payload = { accessToken: 'super-secret-1', refreshToken: 'super-secret-2', nested: { a: { b: { c: 'deep' } } } };
  payload.loop = payload;
  logger.info('test-event', payload);
  const line = JSON.parse(readFileSync(logPath, 'utf8').trim());
  assert.equal(line.accessToken, '<redacted>');
  assert.equal(line.refreshToken, '<redacted>');
  assert.equal(line.loop, '<redacted-circular>');
  assert.equal(line.nested.a, '<redacted-depth-limit>');
});
