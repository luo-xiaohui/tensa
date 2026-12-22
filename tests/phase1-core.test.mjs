import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { OutboxEventsReader } from '../src/backends/gemini-desktop/index.mjs';
import { MacAgentEventsTailer, canonicalPayloadForHmac } from '../src/backends/gemini-desktop/mac-agent-client.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { WakeupManager } from '../src/core/wakeup.mjs';
import { WorktreeManager } from '../src/core/worktree-manager.mjs';
import { DbClient } from '../src/db/client.mjs';
import { CURRENT_SCHEMA_VERSION } from '../src/db/schema.mjs';
import { classifyCommandDisplay } from '../src/shared/command-classifier.mjs';
import { NODE24_BIN, getDataPaths, getPluginRoot } from '../src/shared/constants.mjs';
import { ModelWindowRegistry } from '../src/shared/context-window.mjs';
import { buildSanitizedChildEnv } from '../src/shared/env.mjs';
import {
  SettingsStore,
  checkResumePermissionTransition,
  resolveEffectivePermission
} from '../src/shared/profiles.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function seedInitialTree(cwd) {
  const tree = execFileSync('git', ['write-tree'], { cwd, encoding: 'utf8' }).trim();
  const initial = execFileSync('git', ['commit-tree', tree, '-m', 'init'], { cwd, encoding: 'utf8' }).trim();
  execFileSync('git', ['update-ref', 'HEAD', initial], { cwd });
}

function httpGet(port, path, headers = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolveReq({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', rejectReq);
    req.end();
  });
}

test('1. Display-only 3-state command classifier preserves raw exit codes and never strips pipes', () => {
  const rgNoMatch = classifyCommandDisplay({ command: 'rg "nonexistent" src/', exitCode: 1 });
  assert.equal(rgNoMatch.displayState, 'neutral');
  assert.equal(rgNoMatch.displayCategory, 'no-match');
  assert.equal(rgNoMatch.rawExitCode, 1);

  const cdRg = classifyCommandDisplay({ command: 'cd /tmp && grep -n foo bar.txt', exitCode: 1 });
  assert.equal(cdRg.displayState, 'neutral');

  // Piped command MUST NOT be stripped or reclassified
  const piped = classifyCommandDisplay({ command: 'rg "foo" src/ | head -n 5', exitCode: 1 });
  assert.equal(piped.displayState, 'error');
  assert.equal(piped.rawExitCode, 1);

  const diffHasDiff = classifyCommandDisplay({ command: 'git diff --quiet HEAD', exitCode: 1 });
  assert.equal(diffHasDiff.displayState, 'neutral');
  assert.equal(diffHasDiff.displayCategory, 'has-diff');

  const testFalse = classifyCommandDisplay({ command: 'test -f /nope', exitCode: 1 });
  assert.equal(testFalse.displayState, 'neutral');
  assert.equal(testFalse.displayCategory, 'condition-false');

  const notRepo = classifyCommandDisplay({
    command: 'git status',
    exitCode: 128,
    stderr: 'fatal: not a git repository (or any of the parent directories): .git',
    cwd: '/tmp'
  });
  assert.equal(notRepo.displayState, 'error');
  assert.equal(notRepo.displayCategory, 'not-git-repo');

  const timeoutRes = classifyCommandDisplay({ command: 'sleep 999', exitCode: 124, timedOut: true });
  assert.equal(timeoutRes.displayLabel, '命令超时被终止');
});

test('2. Profiles permission resolution, Codex unsupported-permission, resume matrix, and CAS', () => {
  const tmp = makeTempDir('agy-prof-');
  try {
    const store = new SettingsStore(join(tmp, 'settings.json'));
    const s = store.get();
    assert.equal(s.global.defaultPermission, 'workspace-exec');
    assert.equal(s.global.permissionCeiling, 'full-access');

    // Codex workspace-write MUST throw unsupported-permission (never escalate!)
    assert.throws(
      () => resolveEffectivePermission({ backend: 'codex', requested: 'workspace-write', settings: s }),
      err => err.code === 'unsupported-permission'
    );

    // Clamping reports clampedFrom cleanly
    const updated = store.update({ global: { permissionCeiling: 'workspace-exec' } }, s.version);
    const clamped = resolveEffectivePermission({ backend: 'claude', requested: 'full-access', settings: updated });
    assert.equal(clamped.effectivePermission, 'workspace-exec');
    assert.equal(clamped.clampedFrom, 'full-access');

    // CAS conflict rejected
    assert.throws(
      () => store.update({ global: { maxConcurrent: 4 } }, s.version),
      err => err.code === 'settings-version-conflict'
    );

    // Invalid Codex default workspace-write rejected
    assert.throws(
      () => store.update({ platforms: { codex: { defaultPermission: 'workspace-write' } } }, updated.version),
      err => err.code === 'invalid-settings'
    );

    // Resume permission transition matrix (Wave 3.5: Claude & Codex allow in-place resume changes within ceiling; agy stays locked)
    assert.equal(checkResumePermissionTransition({ backend: 'claude', previousPermission: 'workspace-exec', nextPermission: 'full-access' }).allowed, true);
    assert.equal(checkResumePermissionTransition({ backend: 'claude', previousPermission: 'read-only', nextPermission: 'workspace-exec' }).allowed, true);
    assert.equal(checkResumePermissionTransition({ backend: 'claude', previousPermission: 'read-only', nextPermission: 'workspace-exec' }).cacheRebuildRisk, true);
    assert.equal(checkResumePermissionTransition({ backend: 'codex', previousPermission: 'read-only', nextPermission: 'workspace-exec' }).allowed, true);
    assert.equal(checkResumePermissionTransition({ backend: 'codex', previousPermission: 'read-only', nextPermission: 'workspace-write' }).allowed, false);
    assert.equal(checkResumePermissionTransition({ backend: 'agy', previousPermission: 'read-only', nextPermission: 'workspace-exec' }).allowed, false);

    // Context window registry
    const reg = new ModelWindowRegistry(join(tmp, 'windows.json'));
    const opus = reg.resolve('claude', 'claude-opus-5-5', { configuredCompactWindow: 500_000 });
    assert.equal(opus.contextWindow, 1_000_000);
    assert.equal(opus.compactWindow, 500_000);
    assert.equal(opus.compactLabel, '配置阈值');
    const gd = reg.resolve('gemini-desktop', 'neon');
    assert.equal(gd.available, false);
    assert.equal(gd.label, 'N/A');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. node:sqlite single-writer Worker: 0600 files, CJK 2/3-char hybrid search, chunked output, subquery GC & backup', async () => {
  const tmp = makeTempDir('agy-db-');
  const paths = getDataPaths(tmp);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  try {
    await db.start();
    const h = await db.call('health');
    assert.equal(h.ok, true);
    assert.equal(h.schemaVersion, CURRENT_SCHEMA_VERSION);

    // 0600 permissions on state.db
    assert.equal(statSync(paths.stateDb).mode & 0o777, 0o600);

    // Insert session + run with Chinese title/summary
    const acc = await db.call('acceptRun', {
      session: {
        sessionId: 'sess_cjk_1',
        backend: 'claude',
        role: '架构审查',
        title: '缓存命中率排查任务',
        cwd: tmp,
        effectiveCwd: tmp,
        model: 'claude-opus-5-5',
        permission: 'workspace-exec',
        startFingerprint: { model: 'claude-opus-5-5' }
      },
      run: {
        runId: 'run_cjk_1',
        turn: 1,
        status: 'running',
        promptSummary: '排查提示词缓存命中率问题',
        permission: 'workspace-exec'
      },
      idempotencyKey: 'idem_cjk_1',
      idempotencyRequestDigest: 'same-request-digest'
    });
    assert.equal(acc.deduplicated, false);

    // Duplicate idempotencyKey returns cached response
    const dup = await db.call('acceptRun', {
      session: { sessionId: 'sess_other', backend: 'claude', cwd: tmp, effectiveCwd: tmp, permission: 'workspace-exec' },
      run: { runId: 'run_other', turn: 1, permission: 'workspace-exec' },
      idempotencyKey: 'idem_cjk_1',
      idempotencyRequestDigest: 'same-request-digest'
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.response.runId, 'run_cjk_1');

    // Hybrid Chinese search: 3-char FTS5 trigram AND 2-char LIKE fallback
    const hit3 = await db.call('listSessions', { query: '命中率' });
    assert.equal(hit3.sessions.length, 1);
    const hit2 = await db.call('listSessions', { query: '缓存' });
    assert.equal(hit2.sessions.length, 1);

    // Large >64KB output pagination via output_chunks
    const bigText = 'A'.repeat(40_000) + 'MIDDLE_MARKER' + 'B'.repeat(40_000);
    await db.call('finalizeRun', { runId: 'run_cjk_1', sessionId: 'sess_cjk_1', status: 'completed', finalText: bigText });
    const page1 = await db.call('readRunSection', { runId: 'run_cjk_1', section: 'output', offset: 0, limit: 32_768 });
    assert.equal(page1.found, true);
    assert.equal(page1.text.length, 32_768);
    assert.equal(page1.nextOffset, 32_768);
    const page2 = await db.call('readRunSection', { runId: 'run_cjk_1', section: 'output', offset: page1.nextOffset, limit: 32_768 });
    assert.ok(page2.text.includes('MIDDLE_MARKER'));

    // Subquery GC & online backup
    const gc = await db.call('runShardedGc', { retentionDays: 0, batchSize: 500 });
    assert.equal(typeof gc.deletedEvents, 'number');
    const bk = await db.call('runBackup', { keep: 3 });
    assert.equal(bk.ok, true);
    assert.ok(existsSync(bk.backupPath));
  } finally {
    await db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. Single-instance OwnerLock election, Proxy forwarding, handover epoch, and HTTP token auth', async () => {
  const tmp = makeTempDir('agy-daemon-');
  const uiToken = 'test_sidecar_token_1234567890';
  const d1 = new SubagentsDaemon({ dataDir: tmp, webPort: 0, uiToken, allowTestPeers: true });
  const d2 = new SubagentsDaemon({ dataDir: tmp, webPort: 0, uiToken, allowTestPeers: true });
  try {
    const info1 = await d1.start();
    assert.equal(info1.isOwner, true);
    assert.equal(info1.ownerEpoch, 1);

    // daemon.json MUST NOT contain any secret token
    const daemonJsonRaw = readFileSync(join(tmp, 'runtime', 'daemon.json'), 'utf8');
    assert.ok(!daemonJsonRaw.includes(uiToken));
    assert.ok(!daemonJsonRaw.includes('authToken'));

    // HTTP per-route token auth + CSP header
    const unauth = await httpGet(info1.webPort, '/api/status');
    assert.equal(unauth.status, 401);
    const authed = await httpGet(info1.webPort, '/api/status', { 'x-sidecar-token': uiToken });
    assert.equal(authed.status, 200);
    assert.equal(authed.json.ownerEpoch, 1);
    assert.ok(authed.headers['content-security-policy']?.includes("default-src 'self'"));

    // Second daemon binds HTTP immediately, becomes Proxy (never exits!), and forwards /api/status to Owner
    const info2 = await d2.start();
    assert.equal(info2.isOwner, false);
    const proxied = await httpGet(info2.webPort, '/api/status', { 'x-sidecar-token': uiToken });
    assert.equal(proxied.status, 200);
    assert.equal(proxied.json.ownerEpoch, 1);

    // Stop Daemon 1 -> Daemon 2 takes over with ownerEpoch === 2
    await d1.stop();
    const deadline = Date.now() + 5000;
    while (!d2.isOwner && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 150));
    }
    assert.equal(d2.isOwner, true);
    assert.equal(d2.ownerEpoch, 2);
  } finally {
    await d1.stop();
    await d2.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. WorktreeManager: dirty check, snapshot creation, sealed unified diff (tracked + untracked), and guarded cleanup', async () => {
  const tmp = makeTempDir('agy-wt-');
  const repoDir = join(tmp, 'repo');
  const dataDir = join(tmp, 'data');
  mkdirSync(repoDir, { recursive: true });
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'a.txt'), 'hello\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: repoDir });
    seedInitialTree(repoDir);

    const mgr = new WorktreeManager(getDataPaths(dataDir));

    // Gemini Desktop unsupported
    await assert.rejects(
      () => mgr.createWorktree({ sessionId: 's_gd', backend: 'gemini-desktop', sourceCwd: repoDir }),
      err => err.code === 'unsupported-worktree'
    );

    // Dirty source without worktreeBase requires explicit choice
    writeFileSync(join(repoDir, 'a.txt'), 'dirty-change\n');
    await assert.rejects(
      () => mgr.createWorktree({ sessionId: 's_dirty', backend: 'codex', sourceCwd: repoDir }),
      err => err.code === 'dirty-source-requires-choice'
    );

    // Snapshot mode carries tracked changes into isolated worktree
    const wt = await mgr.createWorktree({
      sessionId: 's_snap',
      backend: 'codex',
      sourceCwd: repoDir,
      worktreeBase: 'snapshot'
    });
    assert.ok(readFileSync(join(wt.worktreePath, 'a.txt'), 'utf8').includes('dirty-change'));

    // Add an untracked file inside worktree: sealed snapshot captures ONLY subagent deltas (not inherited dirty a.txt)!
    writeFileSync(join(wt.worktreePath, 'new_file.txt'), 'brand new\n');
    const snap = await mgr.createSealedSnapshot(wt);
    assert.equal(snap.files.some(f => f.path === 'a.txt'), false, 'Inherited source dirty file untouched by subagent must NOT pollute delta diff');
    assert.ok(snap.files.some(f => f.path === 'new_file.txt'));
    assert.ok(snap.diffText.includes('brand new'));

    // Modifying a tracked file inside worktree DOES appear in the delta snapshot
    writeFileSync(join(wt.worktreePath, 'a.txt'), 'dirty-change\nsubagent-edit\n');
    const snap2 = await mgr.createSealedSnapshot(wt);
    assert.ok(snap2.files.some(f => f.path === 'a.txt'));
    assert.ok(snap2.files.some(f => f.path === 'new_file.txt'));

    // Cleanup refuses unmerged changes unless force=true
    await assert.rejects(
      () => mgr.cleanupWorktree(wt, { force: false }),
      err => err.code === 'worktree-unmerged-changes'
    );
    const cleaned = await mgr.cleanupWorktree(wt, { force: true, expectedSnapshotHash: snap2.snapshotHash, expectedCleanupHash: snap2.cleanupHash });
    assert.equal(cleaned.cleaned, true);
    assert.equal(existsSync(wt.worktreePath), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('6. End-to-end MCP 6 primitives over bundled dist/mcp-server.mjs + UDS + wait cancellation + nonce wrapper + Claude hook-guard', async () => {
  const tmp = makeTempDir('agy-e2e-');
  const workDir = join(tmp, 'work');
  mkdirSync(workDir, { recursive: true });

  // Fast deterministic mock backend to test full MCP -> UDS -> Orchestrator -> SQLite -> EventBus pipeline
  let mockCounter = 0;
  const mockBackend = {
    name: 'codex',
    async probe() { return { available: true, version: 'mock-1.0' }; },
    async execute(ctx) {
      mockCounter += 1;
      await ctx.onBackendSessionId(`mock_thread_${mockCounter}`, ctx.model);
      ctx.onEvent({
        itemId: 'tool:t1',
        type: 'tool_call',
        status: 'running',
        payload: { name: 'Bash', target: 'echo hi' }
      });
      await new Promise(r => setTimeout(r, 350));
      ctx.onEvent({
        itemId: 'tool:t1',
        type: 'tool_call_update',
        status: 'ok',
        payload: { name: 'Bash', target: 'echo hi', output: 'hi\n' }
      });
      await ctx.onUsage({
        model: ctx.model,
        contextTokens: 1200,
        contextWindow: 400_000,
        inputTokens: 200,
        cacheReadTokens: 1000,
        cacheCreateTokens: 0,
        outputTokens: 50
      });
      return { status: 'completed', finalText: `MOCK_DONE:${ctx.prompt}` };
    }
  };

  const daemon = new SubagentsDaemon({
    dataDir: tmp,
    webPort: 0,
    allowTestPeers: true,
    backends: { codex: mockBackend, claude: mockBackend, 'gemini-desktop': mockBackend }
  });

  const pluginRoot = getPluginRoot();
  const mcpBundle = join(pluginRoot, 'dist', 'mcp-server.mjs');
  let client = null;
  let transport = null;

  try {
    await daemon.start();
    transport = new StdioClientTransport({
      command: NODE24_BIN,
      args: [mcpBundle],
      env: {
        ...process.env,
        AGY_SUBAGENTS_DATA_DIR: tmp,
        AGY_SUBAGENTS_PLUGIN_ROOT: pluginRoot,
        AGY_SUBAGENTS_ALLOW_TEST_PEERS: '1'
      }
    });
    client = new Client({ name: 'phase1-test', version: '1.0.0' });
    await client.connect(transport);

    // 1. tools/list exposes exactly the 6 primitives
    const listed = await client.listTools();
    const names = listed.tools.map(t => t.name).sort();
    assert.deepEqual(names, [
      'subagent_abort',
      'subagent_fork',
      'subagent_list',
      'subagent_read',
      'subagent_run',
      'subagent_wait'
    ]);

    // 2. subagent_run with idempotencyKey + non-blocking waitMs=0
    const runResp1 = await client.callTool({
      name: 'subagent_run',
      arguments: {
        backend: 'codex',
        cwd: workDir,
        prompt: 'hello world',
        idempotencyKey: 'key_e2e_1',
        waitMs: 0
      }
    });
    const runData1 = JSON.parse(runResp1.content[0].text);
    assert.ok(runData1.runId && runData1.sessionId);
    assert.equal(runData1.effectivePermission, 'workspace-exec');

    const runRespDup = await client.callTool({
      name: 'subagent_run',
      arguments: {
        backend: 'codex',
        cwd: workDir,
        prompt: 'hello world',
        idempotencyKey: 'key_e2e_1',
        waitMs: 0
      }
    });
    const runDataDup = JSON.parse(runRespDup.content[0].text);
    assert.equal(runDataDup.deduplicated, true);
    assert.equal(runDataDup.runId, runData1.runId);

    // 3. subagent_wait -> completes & returns random-nonce wrapped untrusted output
    const waitResp = await client.callTool({
      name: 'subagent_wait',
      arguments: { runIds: [runData1.runId], mode: 'all', waitMs: 5000 }
    });
    const waitData = JSON.parse(waitResp.content[0].text);
    assert.equal(waitData.results[0].status, 'completed');
    assert.match(waitData.results[0].output, /^<<<SUBAGENT_OUTPUT_BEGIN:[0-9a-f]{16}>>>\nMOCK_DONE:hello world\n<<<SUBAGENT_OUTPUT_END:[0-9a-f]{16}>>>$/);

    // Terminal state never lost on repeated wait
    const waitAgain = await client.callTool({
      name: 'subagent_wait',
      arguments: { runIds: [runData1.runId], mode: 'all', waitMs: 1000 }
    });
    assert.equal(JSON.parse(waitAgain.content[0].text).results[0].status, 'completed');

    // 4. subagent_read for output, steps, tool
    const readTool = await client.callTool({
      name: 'subagent_read',
      arguments: { runId: runData1.runId, section: 'tool', itemId: 'tool:t1' }
    });
    const readToolData = JSON.parse(readTool.content[0].text);
    assert.ok(readToolData.text.includes('echo hi'));

    // 5. subagent_list
    const listResp = await client.callTool({
      name: 'subagent_list',
      arguments: { backend: 'codex', probe: true }
    });
    const listData = JSON.parse(listResp.content[0].text);
    assert.equal(listData.sessions.length, 1);
    assert.ok(listData.sessions[0].cacheHitRatio > 0.8);
    assert.equal(listData.probes.codex.available, true);

    // 6. Test bundled dist/hook-guard.mjs fail-closed policy (with --policy & --policy-sha)
    const guardBundle = join(pluginRoot, 'dist', 'hook-guard.mjs');
    const policyFile = join(tmp, 'policy.json');
    const wtAllowed = join(tmp, 'worktrees', 'sess_wt1');
    mkdirSync(wtAllowed, { recursive: true });
    const policyRaw = JSON.stringify({
      version: '1',
      runId: 'r1',
      sessionId: 'sess_wt1',
      permission: 'workspace-exec',
      effectiveCwd: wtAllowed,
      forbidSourceCwd: workDir,
      worktreeActive: true,
      allowedWorktreeRoot: wtAllowed,
      hardDeniedRoots: [tmp, join(process.env.HOME, '.mac-agent-mcp')],
      bashDeniedSubstrings: ['.mac-agent-mcp', join(tmp, 'state')],
      allowedExtraTools: []
    });
    writeFileSync(policyFile, policyRaw, { mode: 0o400 });
    const policySha = createHash('sha256').update(policyRaw, 'utf8').digest('hex');

    // Blocked: tampered policy SHA fails closed
    const tamperedSha = spawnSync(NODE24_BIN, [guardBundle, '--mode', 'pre-tool-use', '--policy', policyFile, '--policy-sha', '0'.repeat(64)], {
      input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(wtAllowed, 'ok.txt') } }),
      encoding: 'utf8'
    });
    assert.equal(tamperedSha.status, 2);

    // Blocked: accessing state.db inside PLUGIN_DATA
    const blockedState = spawnSync(NODE24_BIN, [guardBundle, '--mode', 'pre-tool-use', '--policy', policyFile, '--policy-sha', policySha], {
      input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: join(tmp, 'state', 'state.db') } }),
      encoding: 'utf8'
    });
    assert.equal(blockedState.status, 2);

    // Blocked: git commit in worktree mode
    const blockedGit = spawnSync(NODE24_BIN, [guardBundle, '--mode', 'pre-tool-use', '--policy', policyFile, '--policy-sha', policySha], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git commit -m test' } }),
      encoding: 'utf8'
    });
    assert.equal(blockedGit.status, 2);

    // Allowed: writing inside current session's isolated worktree exception
    const allowedWt = spawnSync(NODE24_BIN, [guardBundle, '--mode', 'pre-tool-use', '--policy', policyFile, '--policy-sha', policySha], {
      input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(wtAllowed, 'ok.txt') } }),
      encoding: 'utf8'
    });
    assert.equal(allowedWt.status, 0);
    assert.ok(allowedWt.stdout.includes('"agyGuard":"allow"'));

    // SessionStart handshake receipt via argv flags
    const hsFile = join(tmp, 'handshake', 'receipt.json');
    const hsRun = spawnSync(NODE24_BIN, [
      guardBundle, '--mode', 'session-start',
      '--handshake-file', hsFile,
      '--run-id', 'r1',
      '--nonce', 'nonce123',
      '--policy-version', '1'
    ], {
      input: JSON.stringify({ session_id: 'claude-uuid-1', cwd: wtAllowed }),
      encoding: 'utf8'
    });
    assert.equal(hsRun.status, 0);
    assert.equal(JSON.parse(readFileSync(hsFile, 'utf8')).nonce, 'nonce123');
  } finally {
    try { await client?.close(); } catch {}
    await daemon.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

function httpPost(port, path, body, headers = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(payload.length),
        ...headers
      }
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolveReq({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', rejectReq);
    req.write(payload);
    req.end();
  });
}

function getFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolvePort(port));
    });
    srv.on('error', rejectPort);
  });
}

async function waitForHttpStatus(port, uiToken, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await httpGet(port, '/api/status', { 'x-sidecar-token': uiToken });
      if (res.status === 200 && predicate(res.json)) return res.json;
    } catch {}
    await new Promise(r => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for HTTP status on port ${port}`);
}

test('7. Phase 1.5 Dual-process Owner+Proxy: kernel peer auth, POST /api/settings proxy, SIGKILL monotonic epoch, idle UDS SIGTERM shutdown, and role enforcement', async () => {
  const tmp = makeTempDir('agy-dual-');
  const pluginRoot = getPluginRoot();
  const sidecarEntry = join(pluginRoot, 'sidecars', 'core', 'main.mjs');
  const port1 = await getFreePort();
  const port2 = await getFreePort();
  const uiToken = 'dual_proc_token_abcdef123456';
  let p1 = null;
  let p2 = null;
  let idleSock = null;

  try {
    const commonEnv = {
      ...process.env,
      AGY_SUBAGENTS_DATA_DIR: tmp,
      AGY_SUBAGENTS_PLUGIN_ROOT: pluginRoot,
      AGY_SUBAGENTS_ALLOW_TEST_PEERS: '1',
      ANTIGRAVITY_SIDECAR_UI_TOKEN: uiToken
    };

    p1 = spawn(NODE24_BIN, [sidecarEntry], {
      env: { ...commonEnv, ANTIGRAVITY_SIDECAR_WEB_PORT: String(port1) },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const st1 = await waitForHttpStatus(port1, uiToken, j => j?.ok === true && j?.ownerEpoch === 1 && j?.pid === p1.pid);
    assert.equal(st1.ownerEpoch, 1);

    // Spawn second independent process -> becomes sidecar-proxy (authenticated via kernel LOCAL_PEERPID!)
    p2 = spawn(NODE24_BIN, [sidecarEntry], {
      env: { ...commonEnv, ANTIGRAVITY_SIDECAR_WEB_PORT: String(port2) },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    // Proxy /health reports isOwner:false, while /api/status proxies transparently to Owner (pid === p1.pid)
    const st2 = await waitForHttpStatus(port2, uiToken, j => j?.ok === true && j?.ownerEpoch === 1 && j?.pid === p1.pid);
    assert.equal(st2.ownerEpoch, 1);
    const h2 = await httpGet(port2, '/health');
    assert.equal(h2.status, 200);
    assert.equal(h2.json.isOwner, false);

    // Proxy forwards POST /api/settings cleanly to Owner (sidecar-proxy role IS authorized!)
    const curSettings = await httpGet(port2, '/api/settings', { 'x-sidecar-token': uiToken });
    assert.equal(curSettings.status, 200);
    const updRes = await httpPost(
      port2,
      '/api/settings',
      { expectedVersion: curSettings.json.settings.version, patch: { global: { maxConcurrent: 4 } } },
      { 'x-sidecar-token': uiToken }
    );
    assert.equal(updRes.status, 200, `Proxy POST /api/settings failed: ${updRes.raw}`);
    assert.equal(updRes.json.settings.global.maxConcurrent, 4);

    // Unauthorized Host header rejected on /api/status
    const badHost = await httpGet(port1, '/api/status', {
      Host: 'evil.example.com',
      'x-sidecar-token': uiToken
    });
    assert.equal(badHost.status, 403);

    // Hold an idle UDS connection open against p1, then verify spoofed hello is ignored
    const sockPath = join(tmp, 'runtime', 'daemon.sock');
    idleSock = net.createConnection(sockPath);
    await new Promise((resolveConn, rejectConn) => {
      idleSock.once('connect', resolveConn);
      idleSock.once('error', rejectConn);
    });
    // Send a spoofed hello trying to impersonate p1's PID and proxy:true; peer role stays 'test' (from kernel cred)
    const ackFrame = await new Promise((resolveFrame, rejectFrame) => {
      let buf = '';
      const onData = chunk => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          idleSock.off('data', onData);
          resolveFrame(JSON.parse(buf.slice(0, nl)));
        }
      };
      idleSock.on('data', onData);
      idleSock.once('error', rejectFrame);
      idleSock.write(JSON.stringify({ type: 'hello', pid: p1.pid, proxy: true }) + '\n');
    });
    assert.equal(ackFrame.type, 'hello_ack');
    assert.equal(ackFrame.role, 'test', `Kernel peer auth must ignore client-claimed proxy:true, got: ${JSON.stringify(ackFrame)}`);

    // SIGKILL p1 -> p2 MUST take over with strictly monotonic ownerEpoch === 2 (survives SIGKILL!)
    p1.kill('SIGKILL');
    await new Promise(r => p1.once('exit', r));
    p1 = null;
    try { idleSock.destroy(); } catch {}
    idleSock = null;

    const st2Owner = await waitForHttpStatus(port2, uiToken, j => j?.ok === true && j?.ownerEpoch === 2 && j?.pid === p2.pid, 10_000);
    assert.equal(st2Owner.ownerEpoch, 2);

    // Hold an idle UDS socket open on p2, then SIGTERM p2 -> MUST exit cleanly within 3s (no shutdown hang!)
    idleSock = net.createConnection(sockPath);
    await new Promise((resolveConn, rejectConn) => {
      idleSock.once('connect', resolveConn);
      idleSock.once('error', rejectConn);
    });
    const exitStart = Date.now();
    p2.kill('SIGTERM');
    const exitCode = await new Promise((resolveExit, rejectExit) => {
      const t = setTimeout(() => rejectExit(new Error('p2 hung on SIGTERM with idle UDS socket')), 4000);
      p2.once('exit', code => {
        clearTimeout(t);
        resolveExit(code);
      });
    });
    assert.equal(exitCode, 0);
    assert.ok(Date.now() - exitStart < 3500);
    p2 = null;
  } finally {
    try { idleSock?.destroy(); } catch {}
    try { p1?.kill('SIGKILL'); } catch {}
    try { p2?.kill('SIGKILL'); } catch {}
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('8. Phase 1.5 Orchestrator concurrency (maxConcurrent=1 + queued cancel), session-busy lock, env sanitization, and settings validation', async () => {
  const tmp = makeTempDir('agy-orch15-');
  const workDir = join(tmp, 'work');
  mkdirSync(workDir, { recursive: true });

  // 1. buildSanitizedChildEnv strips all host secrets
  const cleanEnv = buildSanitizedChildEnv({}, {
    PATH: '/usr/bin',
    HOME: '/Users/example',
    ANTIGRAVITY_SIDECAR_UI_TOKEN: 'secret_ui_tok',
    ANTIGRAVITY_AGENTAPI_EXE: '/bin/agentapi',
    MAC_AGENT_MCP_TOKEN: 'secret_mac_tok',
    AGY_SIDECAR_FOO: 'secret_foo',
    SAFE_USER_VAR: 'keep_me'
  });
  assert.equal(cleanEnv.ANTIGRAVITY_SIDECAR_UI_TOKEN, undefined);
  assert.equal(cleanEnv.ANTIGRAVITY_AGENTAPI_EXE, undefined);
  assert.equal(cleanEnv.MAC_AGENT_MCP_TOKEN, undefined);
  assert.equal(cleanEnv.AGY_SIDECAR_FOO, undefined);
  assert.equal(cleanEnv.SAFE_USER_VAR, 'keep_me');

  // 2. SettingsStore rejects unknown keys & out-of-range bounds
  const store = new SettingsStore(join(tmp, 'settings-check.json'));
  const s0 = store.get();
  assert.throws(
    () => store.update({ global: { injectedEvilKey: true } }, s0.version),
    err => err.code === 'invalid-settings'
  );
  assert.throws(
    () => store.update({ global: { maxConcurrent: 999 } }, s0.version),
    err => err.code === 'invalid-settings'
  );

  // 3. Orchestrator maxConcurrent=1 + queued cancellation + concurrent same-session resume
  let activeExecs = 0;
  let maxObservedExecs = 0;
  let releaseFirst = null;
  let firstStarted = null;
  const firstStartedPromise = new Promise(r => { firstStarted = r; });

  const slowBackend = {
    name: 'codex',
    async probe() { return { available: true, version: 'mock' }; },
    async execute(ctx) {
      activeExecs += 1;
      maxObservedExecs = Math.max(maxObservedExecs, activeExecs);
      await ctx.onBackendSessionId(`bt_${ctx.sessionId}`, ctx.model);
      try {
        if (ctx.prompt === 'HOLD_1') {
          firstStarted();
          await new Promise(r => { releaseFirst = r; });
        } else {
          await new Promise(r => setTimeout(r, 80));
        }
        return { status: 'completed', finalText: `DONE:${ctx.prompt}` };
      } finally {
        activeExecs -= 1;
      }
    }
  };

  const daemon = new SubagentsDaemon({
    dataDir: tmp,
    webPort: 0,
    allowTestPeers: true,
    backends: { codex: slowBackend, claude: slowBackend, 'gemini-desktop': slowBackend }
  });

  try {
    await daemon.start();
    const cur = daemon.settingsStore.get();
    daemon.settingsStore.update({ global: { maxConcurrent: 1 } }, cur.version);

    // Start Run 1 (occupies the single slot)
    const r1 = await daemon.orchestrator.run({ backend: 'codex', cwd: workDir, permission: 'read-only', prompt: 'HOLD_1', waitMs: 0 });
    await firstStartedPromise;

    // Concurrent resume on busy session MUST fail with session-busy
    await assert.rejects(
      () => daemon.orchestrator.run({ backend: 'codex', sessionId: r1.sessionId, prompt: 'CONCURRENT_RESUME', waitMs: 0 }),
      err => err.code === 'session-busy'
    );

    // Start Run 2 (queued) and Run 3 (queued), then abort Run 2 while queued!
    const r2 = await daemon.orchestrator.run({ backend: 'codex', cwd: workDir, permission: 'read-only', prompt: 'QUEUED_CANCEL', waitMs: 0 });
    const r3 = await daemon.orchestrator.run({ backend: 'codex', cwd: workDir, permission: 'read-only', prompt: 'QUEUED_NEXT', waitMs: 0 });
    const ab = await daemon.orchestrator.abort({ runId: r2.runId });
    assert.ok(ab.status === 'cancelling' || ab.status === 'cancelled');

    // Release Run 1 -> Run 3 MUST run and complete without deadlock and maxObservedExecs === 1!
    releaseFirst();
    const waited = await daemon.orchestrator.wait({ runIds: [r1.runId, r2.runId, r3.runId], mode: 'all', waitMs: 5000 });
    assert.equal(waited.stillRunning.length, 0);
    assert.equal(waited.results.find(x => x.runId === r1.runId).status, 'completed');
    assert.ok(['cancelled', 'interrupted'].includes(waited.results.find(x => x.runId === r2.runId).status));
    assert.equal(waited.results.find(x => x.runId === r3.runId).status, 'completed');
    assert.equal(maxObservedExecs, 1, 'maxConcurrent=1 must never oversubscribe');
    assert.equal(daemon.orchestrator.heldSlots, 0, 'All semaphore slots must be released');

    // Missing cwd on new run rejected cleanly
    await assert.rejects(
      () => daemon.orchestrator.run({ backend: 'codex', prompt: 'NO_CWD', waitMs: 0 }),
      err => err.code === 'cwd-required'
    );

    // Disabled backend rejected at runtime (Phase 1.6)
    const cur2 = daemon.settingsStore.get();
    daemon.settingsStore.update({ platforms: { codex: { enabled: false } } }, cur2.version);
    await assert.rejects(
      () => daemon.orchestrator.run({ backend: 'codex', cwd: workDir, prompt: 'DISABLED', waitMs: 0 }),
      err => err.code === 'backend-disabled'
    );

    // Corrupt settings.json falls back to fail-safe read-only ceiling (NEVER full-access!)
    const corruptPath = join(tmp, 'corrupt-settings.json');
    writeFileSync(corruptPath, '{BROKEN_JSON', 'utf8');
    const corruptStore = new SettingsStore(corruptPath);
    assert.equal(corruptStore.get().global.permissionCeiling, 'read-only');
    assert.ok(corruptStore.tamperedAlert);
  } finally {
    try { releaseFirst?.(); } catch {}
    await daemon.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('9. Phase 1.5 SQLite Worker: Emoji surrogate-pair safe chunking, 2-char CJK search past 600 noise rows, keyset cursor, and real Worker close', async () => {
  const tmp = makeTempDir('agy-db15-');
  const paths = getDataPaths(tmp);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  try {
    await db.start();

    // Seed 520 noise sessions containing "缓存" under backend='codex', plus 1 target under backend='claude'
    for (let i = 0; i < 520; i++) {
      await db.call('acceptRun', {
        session: {
          sessionId: `noise_${i}`,
          backend: 'codex',
          title: '普通缓存噪音任务',
          cwd: tmp,
          effectiveCwd: tmp,
          permission: 'workspace-exec'
        },
        run: { runId: `nrun_${i}`, turn: 1, status: 'completed', promptSummary: '普通缓存噪音', permission: 'workspace-exec' }
      });
    }
    await db.call('acceptRun', {
      session: {
        sessionId: 'target_cjk',
        backend: 'claude',
        title: '关键缓存目标',
        cwd: tmp,
        effectiveCwd: tmp,
        permission: 'workspace-exec'
      },
      run: { runId: 'trun_1', turn: 1, status: 'running', promptSummary: '关键缓存目标', permission: 'workspace-exec' }
    });

    // 2-char CJK LIKE query filtered by backend='claude' MUST still find target_cjk past 520 codex rows!
    const found = await db.call('listSessions', { backend: 'claude', query: '缓存', limit: 10 });
    assert.equal(found.sessions.length, 1);
    assert.equal(found.sessions[0].sessionId, 'target_cjk');

    // Keyset pagination yields disjoint pages without skipping
    const p1 = await db.call('listSessions', { backend: 'codex', limit: 20 });
    assert.equal(p1.sessions.length, 20);
    assert.ok(p1.nextCursor);
    const p2 = await db.call('listSessions', { backend: 'codex', limit: 20, cursor: p1.nextCursor });
    assert.equal(p2.sessions.length, 20);
    const ids1 = new Set(p1.sessions.map(s => s.sessionId));
    assert.ok(p2.sessions.every(s => !ids1.has(s.sessionId)));

    // 40,000 four-byte emojis (JS UTF-16 length 80,000 vs SQLite code-point LENGTH 40,000) MUST paginate cleanly without sticking!
    const fortyKEmojis = '🚀'.repeat(40_000);
    await db.call('finalizeRun', { runId: 'trun_1', sessionId: 'target_cjk', status: 'completed', finalText: fortyKEmojis });
    let rebuilt = '';
    let nextOff = 0;
    let pages = 0;
    while (nextOff !== null && pages < 10) {
      const pg = await db.call('readRunSection', { runId: 'trun_1', section: 'output', offset: nextOff, limit: 32_768 });
      assert.equal(pg.found, true);
      assert.ok(pg.text.length > 0, 'Pagination must make forward progress on emoji chunks');
      const lc = pg.text.charCodeAt(pg.text.length - 1);
      assert.ok(!(lc >= 0xd800 && lc <= 0xdbff), 'Page must never split a high surrogate');
      rebuilt += pg.text;
      nextOff = pg.nextOffset;
      pages += 1;
    }
    assert.equal(nextOff, null);
    assert.equal(rebuilt, fortyKEmojis);

    // close() actually invokes Worker close RPC cleanly without throwing
    await db.close();
    assert.equal(db.closed, true);
  } finally {
    await db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('10. Phase 1.5 Worktree symlink traversal rejection & Claude hook-guard Bash tokenizer / full-access worktree isolation', async () => {
  const tmp = makeTempDir('agy-guard15-');
  const repoDir = join(tmp, 'repo');
  const outsideFile = join(tmp, 'secret.txt');
  const dataDir = join(tmp, 'data');
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(outsideFile, 'TOP_SECRET\n');

  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'a.txt'), 'hello\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: repoDir });
    seedInitialTree(repoDir);

    // Create a symlink inside repo pointing outside -> includeUntracked MUST reject!
    symlinkSync(outsideFile, join(repoDir, 'evil_link.txt'));
    const mgr = new WorktreeManager(getDataPaths(dataDir));
    await assert.rejects(
      () => mgr.createWorktree({
        sessionId: 's_sym',
        backend: 'codex',
        sourceCwd: repoDir,
        worktreeBase: 'snapshot',
        includeUntracked: ['evil_link.txt']
      }),
      err => err.code === 'unsafe-worktree-symlink'
    );
    // And rollback cleaned up the worktree directory cleanly
    assert.equal(existsSync(join(dataDir, 'worktrees', 's_sym')), false);

    // Claude hook-guard Phase 1.5 Bash & full-access worktree checks
    const guardBundle = join(getPluginRoot(), 'dist', 'hook-guard.mjs');
    const wtDir = join(tmp, 'wt_full');
    mkdirSync(wtDir, { recursive: true });
    const policyRaw = JSON.stringify({
      version: '1',
      runId: 'r_full',
      sessionId: 's_full',
      permission: 'full-access',
      effectiveCwd: wtDir,
      forbidSourceCwd: repoDir,
      worktreeActive: true,
      allowedWorktreeRoot: wtDir,
      hardDeniedRoots: [dataDir, join(process.env.HOME, '.ssh')],
      bashDeniedSubstrings: ['.ssh'],
      allowedExtraTools: []
    });
    const policyFile = join(tmp, 'policy_full.json');
    writeFileSync(policyFile, policyRaw, { mode: 0o400 });
    const policySha = createHash('sha256').update(policyRaw, 'utf8').digest('hex');

    const runGuard = (toolName, toolInput) => spawnSync(
      NODE24_BIN,
      [guardBundle, '--mode', 'pre-tool-use', '--policy', policyFile, '--policy-sha', policySha],
      { input: JSON.stringify({ tool_name: toolName, tool_input: toolInput }), encoding: 'utf8' }
    );

    // Blocked: write to source repo even in full-access worktree mode
    assert.equal(runGuard('Write', { file_path: join(repoDir, 'a.txt') }).status, 2);
    // Blocked: destructive shell variants, quote obfuscation, Keychain theft, git -c alias bypass
    assert.equal(runGuard('Bash', { command: 'rm -rf "$HOME"' }).status, 2);
    assert.equal(runGuard('Bash', { command: 'rm -r -f ~' }).status, 2);
    assert.equal(runGuard('Bash', { command: 'find ~ -delete' }).status, 2);
    assert.equal(runGuard('Bash', { command: 'git -C . commit -m nope' }).status, 2);
    assert.equal(runGuard('Bash', { command: 'git -c alias.p=push p' }).status, 2);
    assert.equal(runGuard('Bash', { command: 'security find-generic-password -s Claude' }).status, 2);
    assert.equal(runGuard('Bash', { command: "cat ~/.s''sh/id_rsa" }).status, 2);
    assert.equal(runGuard('Bash', { command: "bash -c 'rm -rf ~'" }).status, 2);
    // Allowed: harmless grep/rg and file restore must NOT false-positive!
    assert.equal(runGuard('Bash', { command: 'rg "shutdown" src/' }).status, 0);
    assert.equal(runGuard('Bash', { command: 'git checkout -- a.txt' }).status, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('11. Phase 1.5 Gemini OutboxEventsReader UTF-8/truncation, MacAgentEventsTailer rotation+HMAC, and PreToolUse+WakeupManager coalesced push', async () => {
  const tmp = makeTempDir('agy-gdwake-');
  const db = new DbClient({ dbPath: join(tmp, 'state.db'), backupsDir: join(tmp, 'backups') });
  try {
    await db.start();
    // 1. OutboxEventsReader multi-byte Chinese + truncation reset
    const outboxPath = join(tmp, 'outbox-events.jsonl');
    const reader = new OutboxEventsReader(outboxPath);
    writeFileSync(outboxPath, JSON.stringify({ type: 'phase', message: '第一阶段中文测试' }) + '\n', 'utf8');
    const ev1 = reader.poll();
    assert.equal(ev1.length, 1);
    assert.equal(ev1[0].message, '第一阶段中文测试');
    // Truncate/overwrite with shorter content -> reader resets cleanly
    writeFileSync(outboxPath, JSON.stringify({ type: 'phase', message: '短' }) + '\n', 'utf8');
    const ev2 = reader.poll();
    assert.equal(ev2.length, 1);
    assert.equal(ev2[0].message, '短');
    // Atomic os.replace with LONGER content (new inode, larger size) -> MUST still reset & emit!
    const tmpOutbox = join(tmp, 'outbox-new.jsonl');
    writeFileSync(tmpOutbox, JSON.stringify({ type: 'phase', message: '替换后的更长中文阶段消息测试' }) + '\n', 'utf8');
    renameSync(tmpOutbox, outboxPath);
    const ev3 = reader.poll();
    assert.equal(ev3.length, 1);
    assert.equal(ev3[0].message, '替换后的更长中文阶段消息测试');

    // 2. MacAgentEventsTailer HMAC parity (nested keys + integer elapsed_ms + U+007F) & double-rotation FD drain
    const evPath = join(tmp, 'mac-events.jsonl');
    const secret = 'test_run_secret_hex_123456';
    const signEv = obj => {
      const canonical = canonicalPayloadForHmac(obj);
      return { ...obj, mac: createHmac('sha256', secret).update(canonical, 'utf8').digest('hex') };
    };
    assert.ok(canonicalPayloadForHmac({ x: '\x7f' }).includes('\\u007f'), 'U+007F must escape as \\u007f matching Python');
    const e1 = signEv({ phase: 'tool_end', run_id: 'r_mac', call_id: 'c1', elapsed_ms: 12, status: 'ok', meta: { b: 1, a: '中文' } });
    const e2 = signEv({ phase: 'job_start', run_id: 'r_mac', call_id: 'c2', elapsed_ms: 0 });
    const e3 = signEv({ phase: 'job_end', run_id: 'r_mac', call_id: 'c2', elapsed_ms: 35, exit_code: 0 });

    writeFileSync(evPath, JSON.stringify(e1) + '\n', 'utf8');
    const got = [];
    const tailer = new MacAgentEventsTailer({
      runId: 'r_mac',
      runSecret: secret,
      eventsPath: evPath,
      onVerifiedEvent: ev => got.push(ev)
    });
    tailer.poll();
    assert.equal(got.length, 1);
    assert.equal(got[0].call_id, 'c1');

    // Simulate rotation: append e2 to old inode, rename away, create new file with e3 -> held FD drains e2 AND reads e3!
    writeFileSync(evPath, JSON.stringify(e1) + '\n' + JSON.stringify(e2) + '\n', 'utf8');
    renameSync(evPath, `${evPath}.1`);
    writeFileSync(evPath, JSON.stringify(e3) + '\n', 'utf8');
    tailer.poll();
    tailer.stop();
    assert.deepEqual(got.map(x => `${x.phase}:${x.call_id}`), ['tool_end:c1', 'job_start:c2', 'job_end:c2']);

    // 3. PreToolUse hook (dist/pre-tool-hook.mjs) -> WakeupManager concurrent double-push guard & shutdown suppression
    const dataPaths = getDataPaths(join(tmp, 'plugin-data'));
    mkdirSync(dataPaths.runtimeDir, { recursive: true });
    const hookBundle = join(getPluginRoot(), 'dist', 'pre-tool-hook.mjs');
    const hookRes = spawnSync(NODE24_BIN, [hookBundle], {
      input: JSON.stringify({
        conversationId: 'conv-abc-123',
        toolCall: {
          id: 'tc_wake_1',
          name: 'subagent_wait',
          arguments: { runIds: ['run_w1', 'run_w2'] }
        }
      }),
      env: { ...process.env, AGY_SUBAGENTS_DATA_DIR: join(tmp, 'plugin-data') },
      encoding: 'utf8'
    });
    assert.equal(hookRes.status, 0);
    assert.equal(JSON.parse(hookRes.stdout.trim()).decision, 'allow');

    const pushes = [];
    const wake = new WakeupManager({
      paths: dataPaths,
      db,
      env: {
        ANTIGRAVITY_AGENTAPI_EXE: '/fake/agentapi',
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42100'
      },
      execFileFn: (bin, args, _opts, cb) => {
        pushes.push({ bin, args });
        cb(null, 'ok', '');
      }
    });
    const owner = wake.resolveVerifiedOwner({ toolName: 'subagent_wait', runIds: ['run_w2', 'run_w1'] });
    assert.equal(owner.verified, true);
    assert.equal(owner.conversationId, 'conv-abc-123');
    // Second consumption of same claim MUST fail (atomic unlink!)
    const ownerDup = wake.resolveVerifiedOwner({ toolName: 'subagent_wait', runIds: ['run_w2', 'run_w1'] });
    assert.equal(ownerDup.verified, false);

    const armed = await wake.armBatch({ runIds: ['run_w1', 'run_w2'], mode: 'all', owner });
    assert.equal(armed.wakeArmed, true);
    assert.equal(armed.wakeMode, 'push');

    // Simultaneous concurrent terminal transitions MUST fire EXACTLY ONE coalesced push (zero double-push)!
    const states = {
      run_w1: { runId: 'run_w1', sessionId: 's1', backend: 'codex', role: 'r', status: 'completed' },
      run_w2: { runId: 'run_w2', sessionId: 's2', backend: 'claude', role: 'r', status: 'completed' }
    };
    const delayedSummary = async id => {
      await new Promise(r => setTimeout(r, 25));
      return states[id];
    };
    await Promise.all([
      wake.onRunTerminal('run_w1', delayedSummary),
      wake.onRunTerminal('run_w2', delayedSummary)
    ]);
    assert.equal(pushes.length, 1, 'Concurrent batch completions MUST coalesce into exactly 1 push');
    assert.equal(pushes[0].bin, '/fake/agentapi');
    assert.ok(pushes[0].args.includes('conv-abc-123'));

    // Shutdown suppresses further pushes
    wake.suppressAllForShutdown();
    const afterShutdown = await wake.armBatch({ runIds: ['run_w3'], mode: 'any', owner });
    assert.equal(afterShutdown.wakeArmed, false);
    assert.equal(afterShutdown.wakeFallbackReason, 'shutting_down');
  } finally {
    await db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('12. Phase 2a Sidecar UI: offline assets + strict CSP + zero innerHTML + authenticated REST/SSE on Owner & Proxy + clean SSE shutdown', async () => {
  const tmp = makeTempDir('agy-ui2a-');
  const workDir = join(tmp, 'work');
  mkdirSync(workDir, { recursive: true });
  const uiToken = 'phase2a_ui_token_9876543210';

  // 1. Static zero-innerHTML audit across src/ui/
  const pluginRoot = getPluginRoot();
  for (const rel of [
    'src/ui/shared/api.mjs',
    'src/ui/shared/push-hub.mjs',
    'src/ui/web/main.mjs',
    'src/ui/web/browser.mjs',
    'src/ui/web/panel.mjs',
    'src/ui/web/panel-api.mjs',
    'src/ui/web/dispatch.mjs',
    'src/ui/native/components/workspace.mjs',
    'src/ui/native/components/worktree-inspector.mjs',
    'src/ui/native/components/settings-view.mjs',
    'src/ui/shared/safe-markdown.mjs'
  ]) {
    const src = readFileSync(join(pluginRoot, rel), 'utf8');
    assert.ok(!/\.(?:innerHTML|outerHTML)\b|insertAdjacentHTML\b|dangerouslySetInnerHTML\b/.test(src), `${rel} must NEVER use HTML injection APIs`);
  }

  const fastBackend = {
    name: 'codex',
    async probe() { return { available: true, version: 'mock-2a' }; },
    async execute(ctx) {
      await ctx.onBackendSessionId('mock_2a_thread', ctx.model);
      ctx.onEvent({ itemId: 'tool:u1', type: 'tool_call', status: 'running', payload: { name: 'Bash', target: 'echo 2a' } });
      await new Promise(r => setTimeout(r, 120));
      ctx.onEvent({ itemId: 'tool:u1', type: 'tool_call_update', status: 'ok', payload: { name: 'Bash', target: 'echo 2a', output: '2a\n' } });
      return { status: 'completed', finalText: '# Phase 2a\n\nResult **OK** with [link](https://example.com)' };
    }
  };

  const dOwner = new SubagentsDaemon({
    dataDir: tmp,
    webPort: 0,
    uiToken,
    allowTestPeers: true,
    backends: { codex: fastBackend, claude: fastBackend, 'gemini-desktop': fastBackend }
  });
  const dProxy = new SubagentsDaemon({
    dataDir: tmp,
    webPort: 0,
    uiToken,
    allowTestPeers: true
  });

  try {
    const info1 = await dOwner.start();
    const info2 = await dProxy.start();
    assert.equal(info1.isOwner, true);
    assert.equal(info2.isOwner, false);

    // 2. Static UI bundle & strict offline CSP
    const htmlRes = await httpGet(info1.webPort, '/');
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.raw.includes('<meta name="color-scheme" content="light dark">'));
    assert.ok(htmlRes.raw.includes('/assets/app.js'));
    assert.ok(htmlRes.headers['content-security-policy']?.includes("script-src 'self'"));
    assert.equal(htmlRes.headers['x-content-type-options'], 'nosniff');

    const jsRes = await httpGet(info1.webPort, '/assets/app.js');
    assert.equal(jsRes.status, 200);
    assert.ok(jsRes.raw.length > 2000);
    const cssRes = await httpGet(info1.webPort, '/assets/app.css');
    assert.equal(cssRes.status, 200);
    assert.ok(cssRes.raw.includes('color-scheme'));

    // 3. Unauthenticated API & SSE routes MUST return 401
    for (const route of ['/api/probes', '/api/sessions', '/api/stream']) {
      const r = await httpGet(info1.webPort, route);
      assert.equal(r.status, 401, `Expected 401 on unauthenticated ${route}`);
    }

    // 4. Open authenticated SSE stream on Proxy (tests Proxy -> UDS subscribe_events -> Owner EventBus!)
    const sseChunks = [];
    const sseReq = http.request({
      host: '127.0.0.1',
      port: info2.webPort,
      path: '/api/stream',
      method: 'GET',
      headers: { 'x-sidecar-token': uiToken, Accept: 'text/event-stream' }
    });
    const sseReady = new Promise((resolveSse, rejectSse) => {
      sseReq.on('response', res => {
        if (res.statusCode !== 200) return rejectSse(new Error(`SSE status ${res.statusCode}`));
        res.setEncoding('utf8');
        res.on('data', chunk => {
          sseChunks.push(chunk);
          if (sseChunks.join('').includes('event: ready')) resolveSse(res);
        });
      });
      sseReq.on('error', rejectSse);
      sseReq.end();
    });
    await sseReady;

    // 5. Launch run through Proxy POST /api/runs -> verify SSE receives live batch & detail API returns session + events
    const launchRes = await httpPost(
      info2.webPort,
      '/api/runs',
      { backend: 'codex', cwd: workDir, prompt: 'hello 2a' },
      { 'x-sidecar-token': uiToken }
    );
    assert.equal(launchRes.status, 200, `Proxy POST /api/runs failed: ${launchRes.raw}`);
    const { sessionId, runId } = launchRes.json;
    assert.ok(sessionId && runId);

    // Wait briefly for mock backend to finish & SSE batch to arrive
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !sseChunks.join('').includes('event: batch')) {
      await new Promise(r => setTimeout(r, 80));
    }
    assert.ok(sseChunks.join('').includes('event: batch'), 'Proxy SSE stream must forward live EventBus batches');

    await new Promise(r => setTimeout(r, 250));
    const detailRes = await httpGet(info2.webPort, `/api/sessions/${sessionId}`, { 'x-sidecar-token': uiToken });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.json.session.sessionId, sessionId);
    assert.equal(detailRes.json.runs.length, 1);
    assert.ok(detailRes.json.latestRunEvents.some(e => e.itemId === 'tool:u1'));

    const probesRes = await httpGet(info2.webPort, '/api/probes', { 'x-sidecar-token': uiToken });
    assert.equal(probesRes.status, 200);
    assert.equal(probesRes.json.probes.codex.available, true);

    // 6. Stopping daemon with live SSE connection open MUST NOT hang!
    const t0 = Date.now();
    await dProxy.stop();
    await dOwner.stop();
    assert.ok(Date.now() - t0 < 3000, 'Daemon shutdown must close live SSE streams cleanly without hanging');
    try { sseReq.destroy(); } catch {}
  } finally {
    await dProxy.stop().catch(() => {});
    await dOwner.stop().catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('13. Phase 2b Worktree sealed apply, conflict-safe merge, hash binding, dirty overlap guards, and cleanup archival', async () => {
  const tmp = makeTempDir('agy-wt2b-');
  const repoDir = join(tmp, 'repo');
  const dataDir = join(tmp, 'data');
  mkdirSync(repoDir, { recursive: true });
  const uiToken = 'phase2b_wt_token_123456';

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'app.txt'), 'line1\nline2\n');
  execFileSync('git', ['add', 'app.txt'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  // Mock backend writes directly into ctx.effectiveCwd (the isolated worktree!)
  const wtWriterBackend = {
    name: 'codex',
    async probe() { return { available: true, version: 'mock-wt' }; },
    async execute(ctx) {
      await ctx.onBackendSessionId(`wt_bt_${ctx.sessionId}`, ctx.model);
      if (ctx.prompt === 'MAKE_APPLY_CHANGES') {
        writeFileSync(join(ctx.effectiveCwd, 'app.txt'), 'line1\nline2-applied\n');
        writeFileSync(join(ctx.effectiveCwd, 'new_file.txt'), 'brand new untracked file\n');
      } else if (ctx.prompt === 'MAKE_MERGE_CONFLICT') {
        writeFileSync(join(ctx.effectiveCwd, 'app.txt'), 'line1-wt-branch\nline2\n');
      } else if (ctx.prompt === 'MAKE_CLEAN_MERGE') {
        writeFileSync(join(ctx.effectiveCwd, 'feature.txt'), 'merged feature\n');
      }
      return { status: 'completed', finalText: `done:${ctx.prompt}` };
    }
  };

  const dOwner = new SubagentsDaemon({
    dataDir,
    webPort: 0,
    uiToken,
    allowTestPeers: true,
    backends: { codex: wtWriterBackend, claude: wtWriterBackend, 'gemini-desktop': wtWriterBackend }
  });
  const dProxy = new SubagentsDaemon({
    dataDir,
    webPort: 0,
    uiToken,
    allowTestPeers: true
  });

  try {
    const info1 = await dOwner.start();
    const info2 = await dProxy.start();
    assert.equal(info1.isOwner, true);
    assert.equal(info2.isOwner, false);
    const hdr = { 'x-sidecar-token': uiToken };

    // A. Run worktree session 1 and verify inspect + hash binding + dirty guards + Apply via Proxy
    const r1 = await dOwner.orchestrator.run({
      backend: 'codex',
      cwd: repoDir,
      prompt: 'MAKE_APPLY_CHANGES',
      worktree: true,
      waitMs: 0
    });
    const w1 = await dOwner.orchestrator.wait({ runIds: [r1.runId], mode: 'all', waitMs: 5000 });
    assert.equal(w1.results[0].status, 'completed');

    const insp1 = await httpGet(info2.webPort, `/api/sessions/${r1.sessionId}/worktree`, hdr);
    assert.equal(insp1.status, 200);
    assert.equal(insp1.json.files.length, 2);
    assert.ok(insp1.json.snapshotHash);
    assert.ok(insp1.json.targetHead);

    // Wrong snapshotHash -> 409 snapshot-hash-mismatch
    const badHash = await httpPost(info2.webPort, `/api/sessions/${r1.sessionId}/worktree/apply`, {
      mode: 'apply',
      expectedSnapshotHash: '0000000000000000',
      expectedTargetHead: insp1.json.targetHead,
      expectedTargetRef: insp1.json.targetRef
    }, hdr);
    assert.equal(badHash.status, 409);
    assert.equal(badHash.json.code, 'snapshot-hash-mismatch');

    // Overlapping dirty file in source repo -> 409 dirty-target-overlap
    writeFileSync(join(repoDir, 'app.txt'), 'local uncommitted edit\n');
    const overlapRes = await httpPost(info2.webPort, `/api/sessions/${r1.sessionId}/worktree/apply`, {
      mode: 'apply',
      expectedSnapshotHash: insp1.json.snapshotHash,
      expectedTargetHead: insp1.json.targetHead,
      expectedTargetRef: insp1.json.targetRef
    }, hdr);
    assert.equal(overlapRes.status, 409);
    assert.equal(overlapRes.json.code, 'dirty-target-overlap');
    // Restore app.txt and create non-overlapping dirty file
    execFileSync('git', ['checkout', '--', 'app.txt'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'unrelated.tmp'), 'unrelated\n');

    // Non-overlapping dirty file without allowDirtyNonOverlapping -> 409 dirty-target-requires-confirm
    const dirtyConfirm = await httpPost(info2.webPort, `/api/sessions/${r1.sessionId}/worktree/apply`, {
      mode: 'apply',
      expectedSnapshotHash: insp1.json.snapshotHash,
      expectedTargetHead: insp1.json.targetHead,
      expectedTargetRef: insp1.json.targetRef,
      allowDirtyNonOverlapping: false
    }, hdr);
    assert.equal(dirtyConfirm.status, 409);
    assert.equal(dirtyConfirm.json.code, 'dirty-target-requires-confirm');

    // Re-confirm with allowDirtyNonOverlapping=true -> 200 applied!
    const applyOk = await httpPost(info2.webPort, `/api/sessions/${r1.sessionId}/worktree/apply`, {
      mode: 'apply',
      expectedSnapshotHash: insp1.json.snapshotHash,
      expectedTargetHead: insp1.json.targetHead,
      expectedTargetRef: insp1.json.targetRef,
      allowDirtyNonOverlapping: true
    }, hdr);
    assert.equal(applyOk.status, 200);
    assert.equal(applyOk.json.ok, true);
    assert.equal(applyOk.json.outcome, 'applied');
    assert.equal(readFileSync(join(repoDir, 'app.txt'), 'utf8'), 'line1\nline2-applied\n');
    assert.equal(readFileSync(join(repoDir, 'new_file.txt'), 'utf8'), 'brand new untracked file\n');

    // Exact applied snapshot can now be cleaned cleanly with force=false -> session archived & resume rejected!
    const clean1 = await httpPost(info2.webPort, `/api/sessions/${r1.sessionId}/worktree/cleanup`, { force: false }, hdr);
    assert.equal(clean1.status, 200);
    assert.equal(clean1.json.cleaned, true);
    await assert.rejects(
      () => dOwner.orchestrator.run({ backend: 'codex', sessionId: r1.sessionId, prompt: 'AFTER_ARCHIVE', waitMs: 0 }),
      err => err.code === 'session-archived'
    );

    // Reset repo to clean state for Merge tests
    execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: repoDir });
    execFileSync('git', ['clean', '-fd'], { cwd: repoDir });

    // B. Merge conflict test: preserve source repo clean & worktree intact!
    const r2 = await dOwner.orchestrator.run({
      backend: 'codex',
      cwd: repoDir,
      prompt: 'MAKE_MERGE_CONFLICT',
      worktree: true,
      waitMs: 0
    });
    const w2 = await dOwner.orchestrator.wait({ runIds: [r2.runId], mode: 'all', waitMs: 5000 });
    assert.equal(w2.results[0].status, 'completed');
    // Advance main with conflicting edit on app.txt
    writeFileSync(join(repoDir, 'app.txt'), 'line1-main-conflict\nline2\n');
    execFileSync('git', ['add', 'app.txt'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'main conflict'], { cwd: repoDir });

    const insp2 = await httpGet(info1.webPort, `/api/sessions/${r2.sessionId}/worktree`, hdr);
    assert.equal(insp2.status, 200);
    assert.equal(insp2.json.headDrifted, true);

    const mergeConflict = await httpPost(info1.webPort, `/api/sessions/${r2.sessionId}/worktree/apply`, {
      mode: 'merge',
      expectedSnapshotHash: insp2.json.snapshotHash,
      expectedTargetHead: insp2.json.targetHead,
      expectedTargetRef: insp2.json.targetRef,
      commitMessage: 'conflict test'
    }, hdr);
    assert.equal(mergeConflict.status, 200);
    assert.equal(mergeConflict.json.ok, false);
    assert.equal(mergeConflict.json.outcome, 'conflict');
    // Source repo MUST be completely clean (merge --abort succeeded) and worktree MUST still exist!
    const gitStatusAfterConflict = execFileSync('git', ['status', '--porcelain=v1'], { cwd: repoDir, encoding: 'utf8' }).trim();
    assert.equal(gitStatusAfterConflict, '', 'Source repo must be clean after aborted conflict merge');
    assert.equal(existsSync(insp2.json.worktree.worktree_path), true, 'Worktree must be preserved on merge conflict');

    // Unmerged worktree cleanup with force=false -> 409 worktree-unmerged-changes; force=true -> cleaned!
    const cleanRefused = await httpPost(info1.webPort, `/api/sessions/${r2.sessionId}/worktree/cleanup`, { force: false }, hdr);
    assert.equal(cleanRefused.status, 409);
    assert.equal(cleanRefused.json.code, 'worktree-unmerged-changes');
    const cleanForced = await httpPost(info1.webPort, `/api/sessions/${r2.sessionId}/worktree/cleanup`, {
      force: true,
      expectedSnapshotHash: insp2.json.snapshotHash,
      expectedCleanupHash: insp2.json.cleanupHash
    }, hdr);
    assert.equal(cleanForced.status, 200);
    assert.equal(existsSync(insp2.json.worktree.worktree_path), false);

    // C. Clean Merge test: commits sealed tree and merges into main!
    const r3 = await dOwner.orchestrator.run({
      backend: 'codex',
      cwd: repoDir,
      prompt: 'MAKE_CLEAN_MERGE',
      worktree: true,
      waitMs: 0
    });
    const w3 = await dOwner.orchestrator.wait({ runIds: [r3.runId], mode: 'all', waitMs: 5000 });
    assert.equal(w3.results[0].status, 'completed');
    const insp3 = await httpGet(info1.webPort, `/api/sessions/${r3.sessionId}/worktree`, hdr);
    const mergeOk = await httpPost(info1.webPort, `/api/sessions/${r3.sessionId}/worktree/apply`, {
      mode: 'merge',
      expectedSnapshotHash: insp3.json.snapshotHash,
      expectedTargetHead: insp3.json.targetHead,
      expectedTargetRef: insp3.json.targetRef,
      commitMessage: 'feat: clean merge from worktree'
    }, hdr);
    assert.equal(mergeOk.status, 200);
    assert.equal(mergeOk.json.ok, true);
    assert.equal(mergeOk.json.outcome, 'merged');
    assert.equal(readFileSync(join(repoDir, 'feature.txt'), 'utf8'), 'merged feature\n');
    const lastMsg = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: repoDir, encoding: 'utf8' }).trim();
    assert.equal(lastMsg, 'feat: clean merge from worktree');
  } finally {
    await dProxy.stop().catch(() => {});
    await dOwner.stop().catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('14. Phase 2b Tier 3 standalone console one-time URL fragment ticket exchange, replay defense, and Kanban session metadata', async () => {
  const tmp = makeTempDir('agy-t3-');
  const workDir = join(tmp, 'work');
  mkdirSync(workDir, { recursive: true });
  const uiToken = 'phase2b_t3_token_abcdef';

  const mockBackend = {
    name: 'codex',
    async probe() { return { available: true, version: 'mock-t3' }; },
    async execute(ctx) {
      await ctx.onBackendSessionId(`t3_bt_${ctx.sessionId}`, ctx.model);
      return { status: 'completed', finalText: 'Kanban preview summary line for testing.' };
    }
  };

  const dOwner = new SubagentsDaemon({
    dataDir: tmp,
    webPort: 0,
    uiToken,
    allowTestPeers: true,
    backends: { codex: mockBackend, claude: mockBackend, 'gemini-desktop': mockBackend }
  });

  try {
    const info = await dOwner.start();

    // 1. Unauthenticated ticket request -> 401
    const unauthTicket = await httpPost(info.webPort, '/api/console-ticket', {});
    assert.equal(unauthTicket.status, 401);

    // 2. Authenticated ticket issuance -> URL points to /console#ticket=<hex> (never query string!)
    const ticketRes = await httpPost(info.webPort, '/api/console-ticket', {}, { 'x-sidecar-token': uiToken });
    assert.equal(ticketRes.status, 200);
    assert.ok(ticketRes.json.url.includes('/console#ticket='), 'Console ticket must target /console#ticket= fragment');
    assert.ok(!ticketRes.json.url.includes('?token='), 'Console ticket must NEVER appear in query string');
    const ticket = ticketRes.json.url.split('#ticket=')[1];
    assert.ok(ticket && ticket.length >= 64);

    // 2b. Standalone /console page strips /preload.js and enforces frame-ancestors 'none'
    const consolePage = await httpGet(info.webPort, '/console');
    assert.equal(consolePage.status, 200);
    assert.ok(!consolePage.raw.includes('/preload.js'), '/console MUST NOT load sidecar_sdk preload.js');
    assert.ok(consolePage.raw.includes('agy-console-mode'), '/console must declare standalone meta');
    assert.ok(consolePage.headers['content-security-policy']?.includes("frame-ancestors 'none'"));

    // 2c. Cross-port Origin and missing Origin on /api/console-exchange MUST be rejected with 403
    const badOrigin = await httpPost(info.webPort, '/api/console-exchange', { ticket }, { origin: 'http://localhost:39999' });
    assert.equal(badOrigin.status, 403);
    const missingOrigin = await httpPost(info.webPort, '/api/console-exchange', { ticket });
    assert.equal(missingOrigin.status, 403);

    // 3. Exchange ticket once with exact same-origin header -> receives session bearer token
    const sameOriginHdr = { origin: `http://127.0.0.1:${info.webPort}` };
    const ex1 = await httpPost(info.webPort, '/api/console-exchange', { ticket }, sameOriginHdr);
    assert.equal(ex1.status, 200);
    assert.equal(ex1.json.ok, true);
    assert.ok(ex1.json.token && ex1.json.token.length >= 64);
    assert.notEqual(ex1.json.token, uiToken, 'Console session token must be distinct from host sidecar token');

    // 3b. Console session token MUST NOT mint new console tickets (403)
    const nestedTicket = await httpPost(info.webPort, '/api/console-ticket', {}, { 'x-sidecar-token': ex1.json.token });
    assert.equal(nestedTicket.status, 403);

    // 4. Replaying the same one-time ticket MUST fail with 401!
    const exReplay = await httpPost(info.webPort, '/api/console-exchange', { ticket }, sameOriginHdr);
    assert.equal(exReplay.status, 401);

    // 5. Console token authenticates /api/status and /api/sessions with Kanban fields
    const rk = await dOwner.orchestrator.run({ backend: 'codex', cwd: workDir, prompt: 'kanban test', waitMs: 0 });
    const wk = await dOwner.orchestrator.wait({ runIds: [rk.runId], mode: 'all', waitMs: 5000 });
    assert.equal(wk.results[0].status, 'completed');
    const stRes = await httpGet(info.webPort, '/api/status', { 'x-sidecar-token': ex1.json.token });
    assert.equal(stRes.status, 200);
    assert.equal(stRes.json.ok, true);

    const listRes = await httpGet(info.webPort, '/api/sessions', { 'x-sidecar-token': ex1.json.token });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.sessions.length, 1);
    assert.ok(listRes.json.sessions[0].latestSummary.includes('Kanban preview summary'));
    assert.equal(listRes.json.sessions[0].worktreeStatus, '');

    // 6. Invalid cursor format returns explicit 400 (not SQLite datatype mismatch)
    const badCursor = await httpGet(info.webPort, '/api/sessions?cursor=Infinity', { 'x-sidecar-token': ex1.json.token });
    assert.equal(badCursor.status, 400);
    assert.equal(badCursor.json.code, 'invalid-cursor');
  } finally {
    await dOwner.stop().catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('15. Phase 2 Round 1 Regressions: Apply conflict zero-pollution, CJK/rename overlap over Proxy, escaping symlink block, cleanup hash guard, and safe-markdown loop immunity', async () => {
  const tmp = makeTempDir('agy-r1reg-');
  const repoDir = join(tmp, 'repo');
  const dataDir = join(tmp, 'data');
  mkdirSync(repoDir, { recursive: true });
  const uiToken = 'phase2_r1_token_555555';

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  writeFileSync(join(repoDir, '中文文件.txt'), '原始第一行\n原始第二行\n');
  execFileSync('git', ['add', '中文文件.txt'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init cjk'], { cwd: repoDir });

  const regBackend = {
    name: 'codex',
    async probe() { return { available: true, version: 'mock-r1' }; },
    async execute(ctx) {
      await ctx.onBackendSessionId(`r1_bt_${ctx.sessionId}`, ctx.model);
      if (ctx.prompt === 'CJK_AND_CONFLICT') {
        writeFileSync(join(ctx.effectiveCwd, '中文文件.txt'), '工作树修改第一行\n原始第二行\n');
      } else if (ctx.prompt === 'ESCAPING_SYMLINK') {
        symlinkSync('/etc/hosts', join(ctx.effectiveCwd, 'leak_link'));
      }
      return { status: 'completed', finalText: 'ok' };
    }
  };

  const dOwner = new SubagentsDaemon({
    dataDir,
    webPort: 0,
    uiToken,
    allowTestPeers: true,
    backends: { codex: regBackend, claude: regBackend, 'gemini-desktop': regBackend }
  });
  const dProxy = new SubagentsDaemon({ dataDir, webPort: 0, uiToken, allowTestPeers: true });

  try {
    await dOwner.start();
    const info2 = await dProxy.start();
    const hdr = { 'x-sidecar-token': uiToken };

    // A. CJK filename overlap detection + structured error propagation through Proxy + Apply conflict leaves ZERO working-tree/index pollution!
    const r1 = await dOwner.orchestrator.run({ backend: 'codex', cwd: repoDir, prompt: 'CJK_AND_CONFLICT', worktree: true, waitMs: 0 });
    await dOwner.orchestrator.wait({ runIds: [r1.runId], mode: 'all', waitMs: 5000 });
    const insp1 = await httpGet(info2.webPort, `/api/sessions/${r1.sessionId}/worktree`, hdr);
    assert.equal(insp1.status, 200);
    assert.equal(insp1.json.files[0].path, '中文文件.txt', 'NUL-parsed CJK filename must NOT be octal-quoted');

    // Dirty overlapping CJK file in source repo -> Proxy returns 409 AND preserves overlappingDirtyFiles!
    writeFileSync(join(repoDir, '中文文件.txt'), '本地未提交修改\n');
    const cjkOverlap = await httpPost(info2.webPort, `/api/sessions/${r1.sessionId}/worktree/apply`, {
      mode: 'apply',
      expectedSnapshotHash: insp1.json.snapshotHash,
      expectedTargetHead: insp1.json.targetHead,
      expectedTargetRef: insp1.json.targetRef
    }, hdr);
    assert.equal(cjkOverlap.status, 409);
    assert.equal(cjkOverlap.json.code, 'dirty-target-overlap');
    assert.deepEqual(cjkOverlap.json.overlappingDirtyFiles, ['中文文件.txt']);

    // Commit conflicting edit on main -> Apply MUST return clean conflict with ZERO conflict markers & ZERO staged index pollution!
    execFileSync('git', ['add', '中文文件.txt'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'conflict on main'], { cwd: repoDir });
    const insp1Drifted = await httpGet(info2.webPort, `/api/sessions/${r1.sessionId}/worktree`, hdr);
    const applyConflict = await httpPost(info2.webPort, `/api/sessions/${r1.sessionId}/worktree/apply`, {
      mode: 'apply',
      expectedSnapshotHash: insp1Drifted.json.snapshotHash,
      expectedTargetHead: insp1Drifted.json.targetHead,
      expectedTargetRef: insp1Drifted.json.targetRef
    }, hdr);
    assert.equal(applyConflict.status, 200);
    assert.equal(applyConflict.json.ok, false);
    assert.equal(applyConflict.json.outcome, 'conflict');
    assert.equal(execFileSync('git', ['status', '--porcelain=v1'], { cwd: repoDir, encoding: 'utf8' }).trim(), '', 'Source working tree & index must remain 100% clean after Apply conflict');
    assert.equal(readFileSync(join(repoDir, '中文文件.txt'), 'utf8'), '本地未提交修改\n');

    // Cleanup with wrong expectedSnapshotHash MUST fail with 409 snapshot-hash-mismatch!
    const badCleanHash = await httpPost(info2.webPort, `/api/sessions/${r1.sessionId}/worktree/cleanup`, {
      force: true,
      expectedSnapshotHash: 'deadbeefdeadbeef',
      expectedCleanupHash: insp1Drifted.json.cleanupHash
    }, hdr);
    assert.equal(badCleanHash.status, 409);
    assert.equal(badCleanHash.json.code, 'snapshot-hash-mismatch');

    // Cleanup with exact expectedSnapshotHash + expectedCleanupHash succeeds
    const goodClean = await httpPost(info2.webPort, `/api/sessions/${r1.sessionId}/worktree/cleanup`, {
      force: true,
      expectedSnapshotHash: insp1Drifted.json.snapshotHash,
      expectedCleanupHash: insp1Drifted.json.cleanupHash
    }, hdr);
    assert.equal(goodClean.status, 200);

    // B. Escaping symlink created inside worktree MUST be blocked on apply!
    const r2 = await dOwner.orchestrator.run({ backend: 'codex', cwd: repoDir, prompt: 'ESCAPING_SYMLINK', worktree: true, waitMs: 0 });
    await dOwner.orchestrator.wait({ runIds: [r2.runId], mode: 'all', waitMs: 5000 });
    const insp2 = await httpGet(info2.webPort, `/api/sessions/${r2.sessionId}/worktree`, hdr);
    const symBlocked = await httpPost(info2.webPort, `/api/sessions/${r2.sessionId}/worktree/apply`, {
      mode: 'apply',
      expectedSnapshotHash: insp2.json.snapshotHash,
      expectedTargetHead: insp2.json.targetHead,
      expectedTargetRef: insp2.json.targetRef
    }, hdr);
    assert.equal(symBlocked.status, 400);
    assert.equal(symBlocked.json.code, 'unsafe-worktree-symlink');
    await httpPost(info2.webPort, `/api/sessions/${r2.sessionId}/worktree/cleanup`, { force: true, expectedSnapshotHash: insp2.json.snapshotHash, expectedCleanupHash: insp2.json.cleanupHash }, hdr);

    // C. safe-markdown.mjs immunity against empty heading / empty list infinite loops (tested with minimal DOM stub)
    const { renderSafeMarkdown } = await import('../src/ui/shared/safe-markdown.mjs');
    const makeNode = tag => ({ tag, children: [], style: {}, textContent: '', appendChild(c) { this.children.push(c); return c; }, append(...cs) { this.children.push(...cs); }, addEventListener() {} });
    globalThis.document = {
      createElement: tag => makeNode(tag),
      createTextNode: text => ({ text })
    };
    try {
      const dom = renderSafeMarkdown('##   \n-   \n1.   \nNormal paragraph\n| A | B |\n| - | - |\n| 1 | 2 |');
      assert.ok(dom.children.length >= 2, 'safe-markdown must terminate cleanly on empty headings/lists and parse adjacent tables');
    } finally {
      delete globalThis.document;
    }
  } finally {
    await dProxy.stop().catch(() => {});
    await dOwner.stop().catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('16. Phase 2 Round 2 Regressions: strict cleanup/apply contracts, run-vs-cleanup race, whitespace preservation, MERGE_HEAD guard, initTree GC pin, deadlock detection safety, and Proxy/API strict validation', async () => {
  const tmp = makeTempDir('agy-r2reg-');
  const repoDir = join(tmp, 'repo');
  const dataDir = join(tmp, 'data');
  mkdirSync(repoDir, { recursive: true });
  const uiToken = 'phase2_r2_token_777777';

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  execFileSync('git', ['config', 'apply.whitespace', 'fix'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'ws.txt'), 'alpha\nbeta\n');
  execFileSync('git', ['add', 'ws.txt'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init r2'], { cwd: repoDir });

  const r2Backend = {
    name: 'codex',
    async probe() { return { available: true, version: 'mock-r2' }; },
    async execute(ctx) {
      await ctx.onBackendSessionId(`r2_bt_${ctx.sessionId}`, ctx.model);
      if (ctx.prompt === 'TRAILING_WS') {
        writeFileSync(join(ctx.effectiveCwd, 'ws.txt'), 'alpha   \nbeta\t \n');
      } else if (ctx.prompt === 'SIMPLE_EDIT') {
        writeFileSync(join(ctx.effectiveCwd, 'simple.txt'), 'hello r2\n');
      } else if (ctx.prompt === 'SLOW_RESUME') {
        await new Promise(r => setTimeout(r, 120));
      }
      return { status: 'completed', finalText: 'ok' };
    }
  };

  const dOwner = new SubagentsDaemon({
    dataDir,
    webPort: 0,
    uiToken,
    allowTestPeers: true,
    backends: { codex: r2Backend, claude: r2Backend, 'gemini-desktop': r2Backend }
  });
  const dProxy = new SubagentsDaemon({ dataDir, webPort: 0, uiToken, allowTestPeers: true });

  try {
    await dOwner.start();
    const info2 = await dProxy.start();
    const hdr = { 'x-sidecar-token': uiToken };

    // A. Trailing whitespace preservation under apply.whitespace=fix + strict cleanup argument validation
    const r1 = await dOwner.orchestrator.run({ backend: 'codex', cwd: repoDir, prompt: 'TRAILING_WS', worktree: true, waitMs: 0 });
    await dOwner.orchestrator.wait({ runIds: [r1.runId], mode: 'all', waitMs: 5000 });
    const insp1 = await httpGet(info2.webPort, `/api/sessions/${r1.sessionId}/worktree`, hdr);
    assert.equal(insp1.status, 200);

    // Missing expectedTargetRef -> 400 target-binding-required
    const noRef = await httpPost(info2.webPort, `/api/sessions/${r1.sessionId}/worktree/apply`, {
      mode: 'apply',
      expectedSnapshotHash: insp1.json.snapshotHash,
      expectedTargetHead: insp1.json.targetHead
    }, hdr);
    assert.equal(noRef.status, 400);
    assert.equal(noRef.json.code, 'target-binding-required');

    // Non-boolean force ("false") -> 400 invalid-cleanup-args
    const badForceType = await httpPost(info2.webPort, `/api/sessions/${r1.sessionId}/worktree/cleanup`, { force: 'false' }, hdr);
    assert.equal(badForceType.status, 400);
    assert.equal(badForceType.json.code, 'invalid-cleanup-args');

    // force=true without expectedSnapshotHash on existing worktree -> 400 snapshot-hash-required
    const noCleanHash = await httpPost(info2.webPort, `/api/sessions/${r1.sessionId}/worktree/cleanup`, { force: true }, hdr);
    assert.equal(noCleanHash.status, 400);
    assert.equal(noCleanHash.json.code, 'snapshot-hash-required');

    // allowMissingOnly=true when worktree still exists -> 409 worktree-reappeared
    const reappeared = await httpPost(info2.webPort, `/api/sessions/${r1.sessionId}/worktree/cleanup`, {
      force: false,
      allowMissingOnly: true
    }, hdr);
    assert.equal(reappeared.status, 409);
    assert.equal(reappeared.json.code, 'worktree-reappeared');

    // Apply preserves exact trailing spaces/tabs despite git config apply.whitespace=fix
    const applied = await httpPost(info2.webPort, `/api/sessions/${r1.sessionId}/worktree/apply`, {
      mode: 'apply',
      expectedSnapshotHash: insp1.json.snapshotHash,
      expectedTargetHead: insp1.json.targetHead,
      expectedTargetRef: insp1.json.targetRef
    }, hdr);
    assert.equal(applied.status, 200);
    assert.equal(readFileSync(join(repoDir, 'ws.txt'), 'utf8'), 'alpha   \nbeta\t \n', 'apply --whitespace=nowarn must preserve exact trailing whitespace');
    execFileSync('git', ['checkout', '--', 'ws.txt'], { cwd: repoDir });

    // B. Concurrent resume run() vs cleanupWorktree() race MUST be mutually exclusive
    const [raceRun, raceClean] = await Promise.allSettled([
      dOwner.orchestrator.run({ backend: 'codex', sessionId: r1.sessionId, prompt: 'SLOW_RESUME', waitMs: 0 }),
      dOwner.orchestrator.cleanupWorktree({ sessionId: r1.sessionId, force: false })
    ]);
    assert.equal(
      Number(raceRun.status === 'fulfilled') + Number(raceClean.status === 'fulfilled'),
      1,
      `Exactly one of concurrent run() resume vs cleanupWorktree() may succeed (run=${raceRun.status}:${raceRun.reason?.code || raceRun.reason?.message || ''}, clean=${raceClean.status}:${raceClean.reason?.code || raceClean.reason?.message || ''})`
    );
    if (raceRun.status === 'fulfilled') {
      await dOwner.orchestrator.wait({ runIds: [raceRun.value.runId], mode: 'all', waitMs: 5000 });
      const postClean = await httpPost(info2.webPort, `/api/sessions/${r1.sessionId}/worktree/cleanup`, { force: false }, hdr);
      assert.equal(postClean.status, 200);
    }

    // C. Pre-existing MERGE_HEAD in source repo MUST block mode='merge' with 409 and NOT delete existing MERGE_HEAD!
    const r2 = await dOwner.orchestrator.run({ backend: 'codex', cwd: repoDir, prompt: 'SIMPLE_EDIT', worktree: true, waitMs: 0 });
    await dOwner.orchestrator.wait({ runIds: [r2.runId], mode: 'all', waitMs: 5000 });
    const insp2 = await httpGet(info2.webPort, `/api/sessions/${r2.sessionId}/worktree`, hdr);
    const mergeHeadPath = join(repoDir, '.git', 'MERGE_HEAD');
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
    writeFileSync(mergeHeadPath, `${headSha}\n`);
    try {
      const mergeBlocked = await httpPost(info2.webPort, `/api/sessions/${r2.sessionId}/worktree/apply`, {
        mode: 'merge',
        expectedSnapshotHash: insp2.json.snapshotHash,
        expectedTargetHead: insp2.json.targetHead,
        expectedTargetRef: insp2.json.targetRef,
        commitMessage: 'should not abort user merge'
      }, hdr);
      assert.equal(mergeBlocked.status, 409);
      assert.equal(mergeBlocked.json.code, 'source-git-op-in-progress');
      assert.equal(existsSync(mergeHeadPath), true, 'Existing MERGE_HEAD must remain completely untouched');
    } finally {
      rmSync(mergeHeadPath, { force: true });
    }
    // Remove worktree directory manually -> allowMissingOnly=true cleans up metadata cleanly
    rmSync(insp2.json.worktree.worktree_path, { recursive: true, force: true });
    const cleanMissing = await httpPost(info2.webPort, `/api/sessions/${r2.sessionId}/worktree/cleanup`, {
      force: false,
      allowMissingOnly: true
    }, hdr);
    assert.equal(cleanMissing.status, 200);
    assert.equal(cleanMissing.json.cleaned, true);

    // D. snapshot initTree GC pin (refs/agysub-init/<shortId>) survives git gc --prune=now & is deleted on cleanup
    writeFileSync(join(repoDir, 'ws.txt'), 'dirty-before-snap\n');
    const wtMgr = new WorktreeManager(getDataPaths(join(tmp, 'wt-pins')));
    const wtPin = await wtMgr.createWorktree({
      sessionId: 's_pin_test_01',
      backend: 'codex',
      sourceCwd: repoDir,
      worktreeBase: 'snapshot'
    });
    const initRefsBefore = execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/agysub-init/'], { cwd: repoDir, encoding: 'utf8' }).trim();
    assert.ok(initRefsBefore.includes('refs/agysub-init/'), 'snapshot mode must pin initTree under refs/agysub-init/');
    execFileSync('git', ['gc', '--prune=now'], { cwd: repoDir, stdio: 'ignore' });
    writeFileSync(join(wtPin.worktreePath, 'delta.txt'), 'after gc\n');
    const snapAfterGc = await wtMgr.createSealedSnapshot(wtPin);
    assert.equal(snapAfterGc.files.some(f => f.path === 'ws.txt'), false, 'Pinned initTree must survive git gc --prune=now');
    assert.ok(snapAfterGc.files.some(f => f.path === 'delta.txt'));
    await wtMgr.cleanupWorktree(wtPin, { force: true, expectedSnapshotHash: snapAfterGc.snapshotHash, expectedCleanupHash: snapAfterGc.cleanupHash });
    const initRefsAfter = execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/agysub-init/'], { cwd: repoDir, encoding: 'utf8' }).trim();
    assert.equal(initRefsAfter, '', 'cleanupWorktree must delete refs/agysub-init/ pin');
    execFileSync('git', ['checkout', '--', 'ws.txt'], { cwd: repoDir });

    // E. detectSpellCheckerDeadlock precision + non-deadlock timeout NEVER kills Gemini
    const { detectSpellCheckerDeadlock, CuaGeminiDriver } = await import('../src/backends/gemini-desktop/cua-driver.mjs');
    const realAbBaSample = [
      '    2500 Thread_100   DispatchQueue_1: com.apple.main-thread  (serial)',
      '      2500 +[NSSpellChecker sharedSpellChecker] + 44',
      '        2500 _dispatch_once_wait + 112',
      '    2500 Thread_200   DispatchQueue_2: com.apple.root.user-initiated-qos.cooperative  (concurrent)',
      '      2500 -[NSSpellChecker init] + 300',
      '        2500 -[NSOperation waitUntilFinished] + 220'
    ].join('\n');
    assert.equal(detectSpellCheckerDeadlock(realAbBaSample), true);
    const singleThreadFalsePositive = [
      '    2500 Thread_100   DispatchQueue_1: com.apple.main-thread  (serial)',
      '      2500 +[NSSpellChecker sharedSpellChecker] + 44',
      '        2500 _dispatch_once_wait + 112',
      '    2500 Thread_200   DispatchQueue_2: unrelated',
      '      2500 -[NSOperation waitUntilFinished] + 220'
    ].join('\n');
    assert.equal(detectSpellCheckerDeadlock(singleThreadFalsePositive), false);

    let recoverCalled = 0;
    const mockDriver = new CuaGeminiDriver({
      launcherAppPath: '/fake/Custom Gemini.app',
      autoLaunch: true,
      launchTimeoutMs: 50,
      canRecoverDeadlock: () => true
    });
    mockDriver.ensureIpPreflight = () => ({ ok: true, launcherAppPath: '/fake/Custom Gemini.app', tz: 'America/Los_Angeles', checkedAt: Date.now() });
    mockDriver.launchAppBundle = async () => {};
    mockDriver.callCua = async tool => (tool === 'list_windows' ? { windows: [] } : { ok: true });
    mockDriver._findGeminiAppPidsAsync = async () => [999999];
    mockDriver._isGeminiProcessDeadlockedAsync = async () => false;
    mockDriver._recoverDeadlockedGemini = async () => { recoverCalled += 1; return true; };
    await assert.rejects(
      () => mockDriver.findMainWindow({ launchIfMissing: true }),
      err => err.code === 'gemini-launch-timeout'
    );
    assert.equal(recoverCalled, 0, 'Non-deadlock launch timeout MUST NEVER call _recoverDeadlockedGemini / SIGKILL');

    // F. Strict /api/sessions limit & cursor validation, Proxy invalid JSON -> 400 (not 503), and strict Host/Origin match
    const badLimit = await httpGet(info2.webPort, '/api/sessions?limit=12.5', hdr);
    assert.equal(badLimit.status, 400);
    assert.equal(badLimit.json.code, 'invalid-limit');

    const badCursor2 = await httpGet(info2.webPort, '/api/sessions?cursor=:abc', hdr);
    assert.equal(badCursor2.status, 400);
    assert.equal(badCursor2.json.code, 'invalid-cursor');

    const invalidJsonStatus = await new Promise((resolveReq, rejectReq) => {
      const req = http.request({
        host: '127.0.0.1',
        port: info2.webPort,
        path: '/api/settings',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...hdr }
      }, res => {
        res.resume();
        res.on('end', () => resolveReq(res.statusCode));
      });
      req.on('error', rejectReq);
      req.end('{not-valid-json');
    });
    assert.equal(invalidJsonStatus, 400, 'Proxy invalid JSON request body must return 400, not 503');

    const ticketRes = await httpPost(info2.webPort, '/api/console-ticket', {}, hdr);
    assert.equal(ticketRes.status, 200);
    const ticket = ticketRes.json.url.split('#ticket=')[1];
    const mismatchedHostOrigin = await httpPost(info2.webPort, '/api/console-exchange', { ticket }, {
      origin: `http://localhost:${info2.webPort}`
    });
    assert.equal(mismatchedHostOrigin.status, 403, 'Origin localhost vs Host 127.0.0.1 must be rejected with 403');
  } finally {
    await dProxy.stop().catch(() => {});
    await dOwner.stop().catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('17. Phase 2 Round 3 Regressions: zero-edit snapshot cleanup, post-apply staged index protection, repo-level apply/run reservation, pre-existing Gemini non-kill + double-sample guard, noprefix/gitlink/rebase-merge/413', async () => {
  const tmp = makeTempDir('agy-r3reg-');
  const repoDir = join(tmp, 'repo');
  const dataDir = join(tmp, 'data');
  mkdirSync(repoDir, { recursive: true });
  const uiToken = 'phase2_r3_token_999999';

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  execFileSync('git', ['config', 'diff.noprefix', 'true'], { cwd: repoDir });
  mkdirSync(join(repoDir, 'sub'), { recursive: true });
  writeFileSync(join(repoDir, 'sub', 'base.txt'), 'v1\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init r3'], { cwd: repoDir });

  const r3Backend = {
    name: 'codex',
    async probe() { return { available: true, version: 'mock-r3' }; },
    async execute(ctx) {
      await ctx.onBackendSessionId(`r3_bt_${ctx.sessionId}`, ctx.model);
      if (ctx.prompt === 'NOOP_SNAPSHOT') {
        // Zero subagent edits on a dirty snapshot worktree!
      } else if (ctx.prompt === 'ADD_SUB_FILE') {
        writeFileSync(join(ctx.effectiveCwd, 'sub', 'added.txt'), 'hello noprefix\n');
      } else if (ctx.prompt === 'ADD_GITLINK') {
        const nested = join(ctx.effectiveCwd, 'nested_repo');
        mkdirSync(nested, { recursive: true });
        execFileSync('git', ['init', '-b', 'main'], { cwd: nested });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: nested });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: nested });
        writeFileSync(join(nested, 'x.txt'), 'nested\n');
        execFileSync('git', ['add', 'x.txt'], { cwd: nested });
        execFileSync('git', ['commit', '-m', 'nested init'], { cwd: nested });
      }
      return { status: 'completed', finalText: 'ok' };
    }
  };

  const dOwner = new SubagentsDaemon({
    dataDir,
    webPort: 0,
    uiToken,
    allowTestPeers: true,
    backends: { codex: r3Backend, claude: r3Backend, 'gemini-desktop': r3Backend }
  });
  const dProxy = new SubagentsDaemon({ dataDir, webPort: 0, uiToken, allowTestPeers: true });

  try {
    await dOwner.start();
    const info2 = await dProxy.start();
    const hdr = { 'x-sidecar-token': uiToken };

    // A. Claude P1-1: snapshot mode with staged+unstaged source changes and ZERO subagent edits MUST clean with force=false!
    writeFileSync(join(repoDir, 'sub', 'base.txt'), 'v1-staged\n');
    execFileSync('git', ['add', 'sub/base.txt'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'sub', 'base.txt'), 'v1-staged-and-unstaged\n');
    const rSnap = await dOwner.orchestrator.run({
      backend: 'codex',
      cwd: repoDir,
      prompt: 'NOOP_SNAPSHOT',
      worktree: true,
      worktreeBase: 'snapshot',
      waitMs: 0
    });
    await dOwner.orchestrator.wait({ runIds: [rSnap.runId], mode: 'all', waitMs: 5000 });
    const inspSnap = await httpGet(info2.webPort, `/api/sessions/${rSnap.sessionId}/worktree`, hdr);
    assert.equal(inspSnap.status, 200);
    assert.equal(inspSnap.json.files.length, 0);
    const cleanSnap = await httpPost(info2.webPort, `/api/sessions/${rSnap.sessionId}/worktree/cleanup`, {
      force: false,
      expectedSnapshotHash: inspSnap.json.snapshotHash
    }, hdr);
    assert.equal(cleanSnap.status, 200, `Zero-edit snapshot worktree must clean with force=false: ${JSON.stringify(cleanSnap.json)}`);
    assert.equal(cleanSnap.json.cleaned, true);
    execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: repoDir });

    // B. Claude P2-1 (diff.noprefix=true) + Codex P1-1 (post-apply staged index content blocks force=false cleanup!)
    const rAdd = await dOwner.orchestrator.run({ backend: 'codex', cwd: repoDir, prompt: 'ADD_SUB_FILE', worktree: true, waitMs: 0 });
    await dOwner.orchestrator.wait({ runIds: [rAdd.runId], mode: 'all', waitMs: 5000 });
    const inspAdd = await httpGet(info2.webPort, `/api/sessions/${rAdd.sessionId}/worktree`, hdr);
    const applyAdd = await httpPost(info2.webPort, `/api/sessions/${rAdd.sessionId}/worktree/apply`, {
      mode: 'apply',
      expectedSnapshotHash: inspAdd.json.snapshotHash,
      expectedTargetHead: inspAdd.json.targetHead,
      expectedTargetRef: inspAdd.json.targetRef
    }, hdr);
    assert.equal(applyAdd.status, 200);
    assert.equal(readFileSync(join(repoDir, 'sub', 'added.txt'), 'utf8'), 'hello noprefix\n', 'diff.noprefix=true must NOT strip sub/ prefix');
    // Now stage distinct content inside the applied worktree index without modifying the applied file!
    const wtPath = inspAdd.json.worktree.worktree_path;
    writeFileSync(join(wtPath, 'staged_only.txt'), 'precious staged content\n');
    execFileSync('git', ['add', 'staged_only.txt'], { cwd: wtPath });
    rmSync(join(wtPath, 'staged_only.txt'));
    const cleanAfterStaged = await httpPost(info2.webPort, `/api/sessions/${rAdd.sessionId}/worktree/cleanup`, { force: false }, hdr);
    assert.equal(cleanAfterStaged.status, 409, 'Post-apply staged-only index content MUST block force=false cleanup');
    assert.equal(cleanAfterStaged.json.code, 'worktree-unmerged-changes');
    const inspAddAfter = await httpGet(info2.webPort, `/api/sessions/${rAdd.sessionId}/worktree`, hdr);
    const cleanForcedAdd = await httpPost(info2.webPort, `/api/sessions/${rAdd.sessionId}/worktree/cleanup`, {
      force: true,
      expectedSnapshotHash: inspAddAfter.json.snapshotHash,
      expectedCleanupHash: inspAddAfter.json.cleanupHash
    }, hdr);
    assert.equal(cleanForcedAdd.status, 200);
    rmSync(join(repoDir, 'sub', 'added.txt'), { force: true });

    // C. Claude P2-2 (nested gitlink 160000 rejected) + Claude P2-3 (rebase-merge dir blocks merge)
    const rGl = await dOwner.orchestrator.run({ backend: 'codex', cwd: repoDir, prompt: 'ADD_GITLINK', worktree: true, waitMs: 0 });
    await dOwner.orchestrator.wait({ runIds: [rGl.runId], mode: 'all', waitMs: 5000 });
    const inspGl = await httpGet(info2.webPort, `/api/sessions/${rGl.sessionId}/worktree`, hdr);
    const glBlocked = await httpPost(info2.webPort, `/api/sessions/${rGl.sessionId}/worktree/apply`, {
      mode: 'apply',
      expectedSnapshotHash: inspGl.json.snapshotHash,
      expectedTargetHead: inspGl.json.targetHead,
      expectedTargetRef: inspGl.json.targetRef
    }, hdr);
    assert.equal(glBlocked.status, 400);
    assert.equal(glBlocked.json.code, 'unsafe-worktree-gitlink');
    await httpPost(info2.webPort, `/api/sessions/${rGl.sessionId}/worktree/cleanup`, {
      force: true,
      expectedSnapshotHash: inspGl.json.snapshotHash,
      expectedCleanupHash: inspGl.json.cleanupHash
    }, hdr);

    const rReb = await dOwner.orchestrator.run({ backend: 'codex', cwd: repoDir, prompt: 'ADD_SUB_FILE', worktree: true, waitMs: 0 });
    await dOwner.orchestrator.wait({ runIds: [rReb.runId], mode: 'all', waitMs: 5000 });
    const inspReb = await httpGet(info2.webPort, `/api/sessions/${rReb.sessionId}/worktree`, hdr);
    const rebaseMergeDir = join(repoDir, '.git', 'rebase-merge');
    mkdirSync(rebaseMergeDir, { recursive: true });
    try {
      const mergeRebBlocked = await httpPost(info2.webPort, `/api/sessions/${rReb.sessionId}/worktree/apply`, {
        mode: 'merge',
        expectedSnapshotHash: inspReb.json.snapshotHash,
        expectedTargetHead: inspReb.json.targetHead,
        expectedTargetRef: inspReb.json.targetRef
      }, hdr);
      assert.equal(mergeRebBlocked.status, 409);
      assert.equal(mergeRebBlocked.json.code, 'source-git-op-in-progress');
    } finally {
      rmSync(rebaseMergeDir, { recursive: true, force: true });
    }
    await httpPost(info2.webPort, `/api/sessions/${rReb.sessionId}/worktree/cleanup`, {
      force: true,
      expectedSnapshotHash: inspReb.json.snapshotHash,
      expectedCleanupHash: inspReb.json.cleanupHash
    }, hdr);

    // D. Codex P1-2: Repo-level apply reservation rejects concurrent non-worktree write run on same repo!
    dOwner.orchestrator.activeApplyRepoRoots.add(repoDir);
    try {
      await assert.rejects(
        () => dOwner.orchestrator.run({ backend: 'codex', cwd: repoDir, prompt: 'BLOCKED_WRITER', permission: 'workspace-exec', waitMs: 0 }),
        err => err.code === 'worktree-op-in-progress'
      );
    } finally {
      dOwner.orchestrator.activeApplyRepoRoots.delete(repoDir);
    }

    // E. Codex P1-4 + Claude P2-8: Pre-existing user Gemini.app is NEVER auto-killed; transient single sample does NOT trigger recovery
    const { CuaGeminiDriver } = await import('../src/backends/gemini-desktop/cua-driver.mjs');
    let killedCount = 0;
    const preExistingDriver = new CuaGeminiDriver({
      autoLaunch: true,
      launchTimeoutMs: 50,
      deadlockConfirmDelayMs: 0,
      canRecoverDeadlock: () => true
    });
    preExistingDriver.ensureIpPreflight = () => ({ ok: true, launcherAppPath: '/fake/Custom Gemini.app', tz: 'America/Los_Angeles', checkedAt: Date.now() });
    preExistingDriver.callCua = async tool => (tool === 'list_windows' ? { windows: [] } : { ok: true });
    preExistingDriver._findGeminiAppPidsAsync = async () => [888888];
    preExistingDriver._isGeminiProcessDeadlockedAsync = async () => true;
    preExistingDriver._recoverDeadlockedGemini = async () => { killedCount += 1; return true; };
    await assert.rejects(
      () => preExistingDriver.findMainWindow({ launchIfMissing: true, autoLaunch: true }),
      err => err.code === 'gemini-deadlock-detected'
    );
    assert.equal(killedCount, 0, 'Pre-existing user Gemini.app instance MUST NEVER be auto-SIGKILLed');

    let sampleCalls = 0;
    const transientDriver = new CuaGeminiDriver({ deadlockConfirmDelayMs: 0 });
    transientDriver._isGeminiProcessDeadlockedAsync = async () => {
      sampleCalls += 1;
      return sampleCalls === 1; // 1st positive, 2nd negative -> transient!
    };
    assert.equal(await transientDriver._confirmPersistentDeadlockAsync(777777), false, 'Single transient sample must NOT confirm deadlock');

    // F. Codex P2-5: Oversized JSON body returns structured 413 Payload Too Large (instead of dropping socket)
    const hugeBody = JSON.stringify({ ticket: 'a'.repeat(8192) });
    const tooLargeRes = await new Promise((resolveReq, rejectReq) => {
      const req = http.request({
        host: '127.0.0.1',
        port: info2.webPort,
        path: '/api/console-exchange',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          origin: `http://127.0.0.1:${info2.webPort}`,
          'Content-Length': Buffer.byteLength(hugeBody)
        }
      }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolveReq({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', rejectReq);
      req.end(hugeBody);
    });
    assert.equal(tooLargeRes.status, 413);
    assert.equal(tooLargeRes.json.code, 'body-too-large');

    // G. Antigravity loopback sidecar gateway Host port forwarding allowed, external DNS-rebinding Host still 403!
    const gwOk = await httpGet(info2.webPort, '/health', { host: 'localhost:49999' });
    assert.equal(gwOk.status, 200, 'Loopback gateway Host with different port must be allowed for AUX_PANE');
    const evilHost = await httpGet(info2.webPort, '/health', { host: 'evil.example.com:80' });
    assert.equal(evilHost.status, 403, 'External DNS-rebinding Host must still be rejected with 403');
  } finally {
    await dProxy.stop().catch(() => {});
    await dOwner.stop().catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  }
});
