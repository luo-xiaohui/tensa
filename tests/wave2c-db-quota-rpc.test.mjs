import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { CdpTargetSession } from '../src/core/cdp-bridge.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { externalRunParams } from '../src/core/host-scope.mjs';
import { createDesktopNotifier } from '../src/core/notifications.mjs';
import { AccountQuotaSync, QuotaGuard } from '../src/core/quota-guard.mjs';
import { quotaResumeRequest } from '../src/shared/quota-resume.mjs';
import { resolveQuotaRetry } from '../src/core/quota-retry.mjs';
import { REQUEST_IDENTITY_SYM, resolveRequestIdentity } from '../src/core/request-identity.mjs';
import { isMutation, SUPPORTED_UI_RPC_METHODS, UiRpcRouter } from '../src/core/ui-router.mjs';
import { DbClient } from '../src/db/client.mjs';

function makeTempDir(t, prefix = 'wave2c-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function openDb(t) {
  const dir = makeTempDir(t, 'wave2c-db-');
  const dbPath = join(dir, 'state', 'state.sqlite');
  const backupsDir = join(dir, 'backups');
  const db = new DbClient({
    dbPath,
    backupsDir,
    workerPath: new URL('../src/db/worker.mjs', import.meta.url)
  });
  await db.start();
  t.after(async () => { await db.close(); });
  return { dir, dbPath, db };
}

test('1. quota_retry_receipts: same source+digest deduplicates; different digest throws 409 quota-retry-conflict with target summary', async t => {
  const { db, dir } = await openDb(t);
  await db.call('acceptRun', {
    session: { sessionId: 'sess-src', backend: 'codex', ownerKey: 'codex', conversationId: 'conv-src', cwd: dir, effectiveCwd: dir, permission: 'read-only' },
    run: { runId: 'run-src', promptSummary: 'orig task', promptFull: 'orig task', permission: 'read-only' }
  });
  await db.call('finalizeRun', { sessionId: 'sess-src', runId: 'run-src', status: 'paused_quota', errorCode: 'quota-exceeded' });

  const first = await db.call('acceptRun', {
    session: { sessionId: 'sess-t1', backend: 'codex', ownerKey: 'codex', conversationId: 'conv-src', cwd: dir, effectiveCwd: dir, permission: 'read-only' },
    run: { runId: 'run-t1', promptSummary: 'orig task', promptFull: 'orig task', permission: 'read-only' },
    quotaRetry: { sourceRunId: 'run-src', sourceSessionId: 'sess-src', requestDigest: 'digest-A' }
  });
  assert.equal(first.deduplicated, false);
  assert.equal(first.response.runId, 'run-t1');

  // Same source + same digest => deduplicated
  const dup = await db.call('acceptRun', {
    session: { sessionId: 'sess-t2', backend: 'codex', ownerKey: 'codex', conversationId: 'conv-src', cwd: dir, effectiveCwd: dir, permission: 'read-only' },
    run: { runId: 'run-t2', promptSummary: 'orig task', promptFull: 'orig task', permission: 'read-only' },
    quotaRetry: { sourceRunId: 'run-src', sourceSessionId: 'sess-src', requestDigest: 'digest-A' }
  });
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.runId, 'run-t1');
  assert.equal(dup.sessionId, 'sess-t1');
  assert.equal(dup.status, 'queued');

  await assert.rejects(db.call('acceptRun', {
    session: { sessionId: 'sess-src' }, run: { runId: 'run-t3' }, isResume: true,
    quotaRetry: { sourceRunId: 'run-src', sourceSessionId: 'sess-src', requestDigest: 'digest-A' }
  }), { code: 'quota-retry-conflict' });

  // Same source + different digest => quota-retry-conflict with conflict summary
  await assert.rejects(
    db.call('acceptRun', {
      session: { sessionId: 'sess-t3', backend: 'codex', ownerKey: 'codex', conversationId: 'conv-src', cwd: dir, effectiveCwd: dir, permission: 'read-only' },
      run: { runId: 'run-t3', promptSummary: 'different task', promptFull: 'different task', permission: 'read-only' },
      quotaRetry: { sourceRunId: 'run-src', sourceSessionId: 'sess-src', requestDigest: 'digest-B' }
    }),
    err => {
      assert.equal(err.code, 'quota-retry-conflict');
      assert.deepEqual(err.conflict, { runId: 'run-t1', sessionId: 'sess-t1', status: 'queued' });
      return true;
    }
  );
});

test('2. runs.requires_original persists redacted flag, getRunPrompt reflects it, and resolveQuotaRetry blocks auto-replay + inherits ownership', async t => {
  const { db, dbPath, dir } = await openDb(t);
  const secretPrompt = 'deploy with sk-proj-SECRETKEY12345678901234567890';
  await db.call('acceptRun', {
    session: {
      sessionId: 'sess-sec',
      backend: 'codex',
      ownerKey: 'codex',
      conversationId: 'conv-codex-1',
      title: 'Title sk-proj-SECRETKEY12345678901234567890',
      role: 'Role Bearer supersecrettoken123456789',
      cwd: dir,
      effectiveCwd: dir,
      permission: 'read-only',
      startFingerprint: { backend: 'codex', cwd: dir, systemPrompt: 'Use Bearer supersecrettoken123456789' }
    },
    run: { runId: 'run-sec', promptSummary: secretPrompt, promptFull: secretPrompt, permission: 'read-only' }
  });
  await db.call('finalizeRun', { sessionId: 'sess-sec', runId: 'run-sec', status: 'paused_quota', errorCode: 'quota-exceeded' });

  const promptInfo = await db.call('getRunPrompt', { runId: 'run-sec' });
  assert.equal(promptInfo.requiresOriginal, true);
  assert.equal(promptInfo.prompt.includes('SECRETKEY'), false);

  const sess = await db.call('getSession', { sessionId: 'sess-sec', includeOwnerKey: true });
  assert.equal(sess.title.includes('SECRETKEY'), false);
  assert.equal(sess.role.includes('supersecrettoken'), false);
  assert.equal(sess.startFingerprint.systemPrompt.includes('supersecrettoken'), false);
  assert.equal(sess.startFingerprint.cwd, dir);

  // resolveQuotaRetry auto-replay of redacted prompt throws prompt-unavailable
  const orch = { db };
  await assert.rejects(
    resolveQuotaRetry(orch, 'run', { retryOfRunId: 'run-sec', hostKind: 'antigravity', conversationId: 'spoofed' }),
    { code: 'prompt-unavailable' }
  );

  // Clean prompt succeeds, inherits verified codex ownerKey/conversationId, forces noNativeWake: true
  await db.call('acceptRun', {
    session: { sessionId: 'sess-clean', backend: 'codex', ownerKey: 'codex', conversationId: 'conv-codex-2', cwd: dir, effectiveCwd: dir, permission: 'read-only' },
    run: { runId: 'run-clean', promptSummary: 'clean task', promptFull: 'clean task', permission: 'read-only' }
  });
  await db.call('finalizeRun', { sessionId: 'sess-clean', runId: 'run-clean', status: 'paused_quota', errorCode: 'quota-exceeded' });
  const cleanInfo = await db.call('getRunPrompt', { runId: 'run-clean' });
  assert.equal(cleanInfo.requiresOriginal, false);

  const resolved = await resolveQuotaRetry(orch, 'run', {
    retryOfSessionId: 'sess-clean',
    hostKind: 'antigravity',
    conversationId: 'ui-forged-conv'
  });
  assert.equal(resolved.isQuotaRetry, true);
  assert.equal(resolved.deduplicated, false);
  assert.equal(resolved.params.ownerKey, 'codex');
  assert.equal(resolved.params.conversationId, 'conv-codex-2');
  assert.equal(resolved.params.noNativeWake, true);
  assert.equal(resolved.params.prompt, 'clean task');
  assert.ok(resolved.quotaRetry?.requestDigest);

  // Legacy NULL requires_original with <redacted> in prompt_full still reports requiresOriginal: true
  const rawSql = new DatabaseSync(dbPath);
  try {
    rawSql.exec("UPDATE runs SET requires_original = NULL, prompt_full = 'contains <redacted>' WHERE run_id = 'run-clean'");
  } finally {
    rawSql.close();
  }
  const legacyInfo = await db.call('getRunPrompt', { runId: 'run-clean' });
  assert.equal(legacyInfo.requiresOriginal, true);
});

test('3. clearFinishedSessions: Codex/Claude archive SQL matches non-zero rows and preview/execute share digest', async t => {
  const { db, dir } = await openDb(t);
  for (const [sid, rid, ownerKey, conv] of [
    ['s-codex-1', 'r-codex-1', 'codex', 'thread-1'],
    ['s-codex-2', 'r-codex-2', 'codex', ''],
    ['s-claude-1', 'r-claude-1', 'claude', 'claude-conv-1']
  ]) {
    await db.call('acceptRun', {
      session: { sessionId: sid, backend: 'codex', ownerKey, conversationId: conv, cwd: dir, effectiveCwd: dir, permission: 'read-only' },
      run: { runId: rid, promptSummary: 'done', promptFull: 'done', permission: 'read-only' }
    });
    await db.call('finalizeRun', { sessionId: sid, runId: rid, status: 'completed', finalText: 'ok' });
  }

  const prevCodex = await db.call('clearFinishedSessions', { ownerKey: 'codex', conversationId: 'thread-1', preview: true });
  assert.equal(prevCodex.eligibleCount, 1);
  const execCodex = await db.call('clearFinishedSessions', { ownerKey: 'codex', conversationId: 'thread-1', expectedDigest: prevCodex.digest });
  assert.equal(execCodex.clearedCount, 1);
  assert.deepEqual(execCodex.clearedSessionIds, ['s-codex-1']);

  const prevUnattr = await db.call('clearFinishedSessions', { ownerKey: 'codex', unattributedOnly: true, preview: true });
  assert.equal(prevUnattr.eligibleCount, 1);
  const execUnattr = await db.call('clearFinishedSessions', { ownerKey: 'codex', unattributedOnly: true, expectedDigest: prevUnattr.digest });
  assert.deepEqual(execUnattr.clearedSessionIds, ['s-codex-2']);

  const prevClaude = await db.call('clearFinishedSessions', { ownerKey: 'claude', conversationId: 'claude-conv-1', preview: true });
  assert.equal(prevClaude.eligibleCount, 1);
});

test('4. finalizeRun pauseFollowUps + cancel_unconfirmed guards + transferWake mode normalization + steer digest conflict', async t => {
  const { db, dbPath, dir } = await openDb(t);
  await db.call('acceptRun', {
    session: { sessionId: 's-iso', backend: 'codex', ownerKey: '', conversationId: 'c1', cwd: dir, effectiveCwd: dir, permission: 'read-only' },
    run: { runId: 'r-iso', promptSummary: 'task', promptFull: 'task', permission: 'read-only' }
  });
  await db.call('recordProcessLaunch', { runId: 'r-iso', pid: 1234, pgid: 1234, status: 'running' });
  await db.call('enqueueFollowUp', { sessionId: 's-iso', prompt: 'queued next', commandId: 'cmd-1', expectedRunId: 'r-iso' });
  await db.call('finalizeRun', { sessionId: 's-iso', runId: 'r-iso', status: 'cancel_unconfirmed' });

  // Wrong backend guard rejects update
  const wrongBackend = await db.call('finalizeRun', {
    sessionId: 's-iso', runId: 'r-iso', status: 'interrupted', expectedStatus: 'cancel_unconfirmed', expectedBackend: 'claude', pauseFollowUps: true
  });
  assert.equal(wrongBackend.updated, false);

  // Matching backend releases and pauses pending follow-ups with isolation-manually-released
  const released = await db.call('finalizeRun', {
    sessionId: 's-iso', runId: 'r-iso', status: 'interrupted', expectedStatus: 'cancel_unconfirmed', expectedBackend: 'codex', pauseFollowUps: true
  });
  assert.equal(released.updated, true);
  const q = await db.call('getQueuedFollowUp', { sessionId: 's-iso' });
  assert.equal(q.queuedFollowUps.length, 1);
  assert.equal(q.queuedFollowUps[0].error?.code, 'isolation-manually-released');

  // Native steer fallback-to-queue command digest includes expectedRunId & fallback
  await db.call('acceptRun', {
    session: { sessionId: 's-steer', backend: 'codex', ownerKey: '', conversationId: 'c1', cwd: dir, effectiveCwd: dir, permission: 'read-only' },
    run: { runId: 'r-steer', promptSummary: 'steer base', promptFull: 'steer base', permission: 'read-only' }
  });
  await db.call('recordProcessLaunch', { runId: 'r-steer', pid: 2222, pgid: 2222, status: 'running' });
  await db.call('prepareNativeSteer', {
    sessionId: 's-steer', commandId: 'cmd-steer-1', runId: 'r-steer', turnId: 't1',
    prompt: 'adjust plan', permission: 'read-only', notifyParent: true, digest: 'd1',
    expectedRunId: 'r-steer', fallback: 'queue'
  });
  await db.call('settleNativeSteer', {
    sessionId: 's-steer', commandId: 'cmd-steer-1', runId: 'r-steer', state: 'queued', reason: 'no-active-turn', interrupt: false
  });
  await assert.rejects(
    db.call('getQueuedCommand', {
      sessionId: 's-steer', commandId: 'cmd-steer-1', prompt: 'adjust plan', permission: 'read-only', notifyParent: true,
      expectedRunId: 'r-other', fallback: 'queue'
    }),
    { code: 'idempotency-conflict' }
  );

  // transferWake normalizes mode to 'all' when runIds shrinks to 1
  const sql = new DatabaseSync(dbPath);
  try {
    const now = Date.now();
    sql.prepare(`INSERT INTO wake_batches (batch_id, generation, run_ids_json, run_ids_key, mode, owner_conv_id, auto_single, state, attempts, last_error, created_at, updated_at)
      VALUES ('b1', 1, '["r-iso","r-next"]', 'r-iso,r-next', 'any', 'c1', 0, 'armed', 0, '', ?, ?)`).run(now, now);
  } finally {
    sql.close();
  }
  const transferred = await db.call('acceptRun', {
    session: { sessionId: 's-iso', backend: 'codex', ownerKey: '', conversationId: 'c1', cwd: dir, effectiveCwd: dir, permission: 'read-only' },
    run: { runId: 'r-next', promptSummary: 'next', promptFull: 'next', permission: 'read-only' },
    isResume: true,
    linkFromRunId: 'r-iso',
    linkKind: 'queued'
  });
  assert.equal(transferred.reboundWakeBatches.length, 1);
  assert.deepEqual(transferred.reboundWakeBatches[0].runIds, ['r-next']);
  assert.equal(transferred.reboundWakeBatches[0].mode, 'all');
});

test('5. notifications: cancel_unconfirmed notifies at most once per runId, coalesces per backend within 60s, suppresses isolation-manually-released', () => {
  const sent = [];
  let nowMs = 1_800_000_000_000;
  const notifier = createDesktopNotifier({
    send: (title, body, meta) => sent.push({ title, body, meta }),
    now: () => nowMs
  });

  // First isolation notifies in default blockers mode
  notifier.notify({ status: 'cancel_unconfirmed', runId: 'run-1', backend: 'codex', sessionId: 's1', title: 'Task 1' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].meta.runId, 'run-1');

  // Same runId after >60s must NOT re-notify (no 60s spam!)
  nowMs += 120_000;
  notifier.notify({ status: 'cancel_unconfirmed', runId: 'run-1', backend: 'codex', sessionId: 's1', title: 'Task 1' });
  assert.equal(sent.length, 1);

  // Two distinct runIds on same backend within 60s coalesce into 1 notification
  notifier.notify({ status: 'cancel_unconfirmed', runId: 'run-2', backend: 'codex', sessionId: 's2', title: 'Task 2' });
  notifier.notify({ status: 'cancel_unconfirmed', runId: 'run-3', backend: 'codex', sessionId: 's3', title: 'Task 3' });
  assert.equal(sent.length, 2);

  // Manual release must NOT send completed/failed/batch-done notification and absorbs late events
  notifier.finish({ status: 'cancelled', errorCode: 'isolation-manually-released', runId: 'run-4', backend: 'codex', sessionId: 's4', title: 'Task 4' });
  notifier.notify({ status: 'cancel_unconfirmed', runId: 'run-4', backend: 'codex', sessionId: 's4', title: 'Task 4' });
  assert.equal(sent.length, 2);
});

test('6. quota-guard: unknown account (accountVerified: false) does not pollute old Codex fingerprint, exposes isProbing & refreshStaleQuotaOnStartup', async t => {
  const guard = new QuotaGuard({ accountBackends: ['codex'] });
  t.after(() => guard.dispose());

  const fpA = 'aaaaaaaaaaaaaaaa';
  const now = Date.now();
  guard.switchAccount('codex', fpA, { mode: 'chatgpt', nowMs: now });
  const hitA = guard.recordHit('codex', { isQuota: true, resetAtMs: now + 3_600_000 }, { runId: 'rA', nowMs: now, accountFp: fpA });
  guard.recordRateLimits('codex', {
    planType: 'plus',
    primary: { usedPercent: 95, windowDurationMins: 300, resetsAt: Math.floor((now + 3_600_000) / 1000) }
  }, { source: 'test', nowMs: now, accountFp: fpA });

  // Unknown account observed
  guard.observeUnknownAccount('codex', { mode: 'unknown', reason: 'missing-auth' });

  // recordRateLimits / recordSuccess with accountVerified: false must NOT touch fpA
  assert.equal(guard.recordRateLimits('codex', {
    planType: 'plus',
    primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: Math.floor((now + 3_600_000) / 1000) }
  }, { source: 'test', nowMs: now + 1000, accountVerified: false }), null);
  assert.equal(guard.recordSuccess('codex', { startedAtMs: now + 2000, accountVerified: false }), false);

  // recordHit with accountVerified: false creates an isolated temporary cooldown without mutating fpA
  const tempHit = guard.recordHit('codex', { isQuota: true, resetAtMs: now + 60_000 }, { runId: 'rUnk', nowMs: now + 3000, accountVerified: false });
  assert.equal(tempHit.temporary, true);
  assert.equal(tempHit.accountFp, '');
  assert.equal(guard.cooldowns.get('codex').lastRunId, hitA.lastRunId);
  assert.equal(guard.rateLimits.get('codex').windows[0].usedPercent, 95);

  // Switching back to fpA clears temporary cooldown and leaves fpA intact
  guard.switchAccount('codex', fpA, { mode: 'chatgpt', nowMs: now + 4000 });
  assert.equal(guard.getActive('codex', now + 4000).lastRunId, 'rA');

  // isProbing() and refreshStaleQuotaOnStartup()
  const probeGate = Promise.withResolvers();
  let probeCalls = 0;
  const sync = new AccountQuotaSync({
    guard,
    backend: 'codex',
    readAccount: () => ({ state: 'known', mode: 'chatgpt', fp: fpA, saltId: '12345678' }),
    probeLimits: async () => {
      probeCalls++;
      await probeGate.promise;
      return { ok: true, mode: 'chatgpt', rateLimits: { planType: 'plus', primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: Math.floor((Date.now() + 3_600_000) / 1000) } } };
    }
  });
  t.after(() => sync.dispose());
  assert.equal(guard.isProbing(), false);
  const refreshRes = guard.refreshStaleQuotaOnStartup({ backend: 'codex', staleMs: 0 });
  assert.equal(refreshRes.triggered, true);
  assert.equal(guard.isProbing(), true);
  assert.equal(guard.isProbing('codex'), true);
  probeGate.resolve();
  await sync.inflight;
  assert.equal(probeCalls, 1);
  assert.equal(guard.isProbing(), false);
});

test('7. ui-router, cdp-bridge & daemon: slots.releaseIsolated RPC route, MCP exclusion, 409 conflict hiding vs UI preservation, runParams retry inheritance', async t => {
  assert.ok(SUPPORTED_UI_RPC_METHODS.includes('slots.releaseIsolated'));
  assert.equal(isMutation('slots.releaseIsolated'), true);

  // When unmounted, slots.releaseIsolated throws method-not-found
  const unmountedRouter = new UiRpcRouter({ orchestrator: {} });
  const unmountedReply = await unmountedRouter.invoke({ method: 'slots.releaseIsolated', params: {} });
  assert.equal(unmountedReply.code, 'method-not-found');

  // When mounted, routes to orchestrator.releaseIsolatedSlots
  let received = null;
  let startedParams = null;
  const router = new UiRpcRouter({
    orchestrator: {
      releaseIsolatedSlots: async params => { received = params; return { ok: true, released: 1 }; },
      run: async params => {
        startedParams = params;
        const err = new Error('conflict');
        err.code = 'cwd-write-conflict';
        err.conflict = { runId: 'r-busy', sessionId: 's-busy', status: 'running', secret: 'drop-me' };
        throw err;
      }
    }
  });
  const okReply = await router.invoke({ method: 'slots.releaseIsolated', params: { backend: 'codex' } });
  assert.deepEqual(okReply, { ok: true, released: 1 });
  assert.deepEqual(received, { backend: 'codex' });

  // runParams with retryOfSessionId does not clear conversationId or overwrite ownerKey for Codex/Claude,
  // and conflict is forwarded with whitelisted fields only
  const conflictReply = await router.invoke({
    method: 'runs.start',
    params: { retryOfSessionId: 's-codex', hostKind: 'codex', prompt: 'retry' }
  });
  assert.equal(startedParams.retryOfSessionId, 's-codex');
  assert.equal('ownerKey' in startedParams, false);
  assert.equal('conversationId' in startedParams, false);
  assert.equal(conflictReply.code, 'cwd-write-conflict');
  assert.deepEqual(conflictReply.conflict, { runId: 'r-busy', sessionId: 's-busy', status: 'running' });

  // CdpTargetSession.sendRpcReply preserves sanitized conflict
  let sentExpr = '';
  const fakeSession = Object.create(CdpTargetSession.prototype);
  fakeSession.evalExpr = async expr => { sentExpr = expr; return { result: {} }; };
  await fakeSession.sendRpcReply('req-1', { error: 'conflict', code: 'quota-retry-conflict', conflict: { runId: 'r1', sessionId: 's1', status: 'running', leak: 'x' } }, 1);
  assert.ok(sentExpr.includes('"runId":"r1"'));
  assert.equal(sentExpr.includes('"leak"'), false);

  // Daemon HTTP 409 mapping, MCP exclusion of slots.releaseIsolated, and MCP hiding cross-owner conflict
  const dir = makeTempDir(t, 'wave2c-daemon-');
  const daemon = new SubagentsDaemon({ dataDir: dir });
  assert.equal(daemon._mapApiErrorStatus({ code: 'cwd-write-conflict' }), 409);
  assert.equal(daemon._mapApiErrorStatus({ code: 'quota-retry-conflict' }), 409);

  let mcpReply = null;
  await daemon._processUdsMessage(
    { id: 1, method: 'slots.releaseIsolated', params: {} },
    {
      isAuthenticated: () => true,
      getRole: () => 'mcp',
      getPeer: () => ({ hostKind: 'codex', ownerKey: 'codex' }),
      connectionId: 'c1',
      socket: {},
      activeWaitIds: new Set(),
      cancelledWaitIds: new Set(),
      sendLine: r => { mcpReply = r; }
    }
  );
  assert.equal(mcpReply.ok, false);
  assert.equal(mcpReply.error.code, 'forbidden-method');

  // External MCP hides cross-owner conflict details
  daemon.orchestrator = {
    run: async () => {
      const err = new Error('secret owner run-999');
      err.code = 'cwd-write-conflict';
      err.crossOwner = true;
      err.conflict = { runId: 'run-999', sessionId: 'sess-999', status: 'running', crossOwner: true };
      throw err;
    },
    quotaGuard: { isProbing: () => true }
  };
  let conflictMcpReply = null;
  await daemon._processUdsMessage(
    { id: 2, method: 'subagent_run', params: { prompt: 'x', cwd: dir } },
    {
      isAuthenticated: () => true,
      getRole: () => 'mcp',
      getPeer: () => ({ hostKind: 'codex', ownerKey: 'codex' }),
      connectionId: 'c1',
      socket: {},
      activeWaitIds: new Set(),
      cancelledWaitIds: new Set(),
      sendLine: r => { conflictMcpReply = r; }
    }
  );
  assert.equal(conflictMcpReply.ok, false);
  assert.equal(conflictMcpReply.error.code, 'cwd-write-conflict');
  assert.equal(conflictMcpReply.error.conflict, undefined);
  assert.equal(conflictMcpReply.error.message.includes('run-999'), false);

  // _canDrain respects quotaGuard.isProbing()
  assert.equal(await daemon._canDrain(), false);
});

test('8. host-scope & request-identity: strips spoofed internals, Antigravity namespace isolation & single claim consumption', async t => {
  const stripped = externalRunParams({
    prompt: 'hi',
    _verifiedOwner: { verified: true },
    _verifiedAttribution: { verified: true },
    _inheritedOwner: { ownerKey: 'codex' },
    _quotaRetry: { sourceRunId: 'r1' },
    trustedUiWake: true,
    retryOfSessionId: 's1',
    retryOfRunId: 'r1'
  });
  assert.deepEqual(stripped, { prompt: 'hi' });

  const { db, dir } = await openDb(t);
  let resolveCalls = 0;
  const orch = {
    db,
    wakeupManager: {
      resolveVerifiedOwner: () => {
        resolveCalls++;
        return { verified: true, conversationId: 'agy-conv-1' };
      }
    }
  };

  // Verified Antigravity new run derives namespaced key and consumes claim only once
  const id1 = await resolveRequestIdentity(orch, 'run', { prompt: 'work', cwd: dir, idempotencyKey: '  my-key  ' });
  const expectedKey = 'host:' + createHash('sha512').update(JSON.stringify(['antigravity', 'agy-conv-1', 'my-key'])).digest('hex');
  assert.equal(id1.idempotencyKey, expectedKey);
  assert.equal(id1.params[REQUEST_IDENTITY_SYM], id1);
  assert.equal(resolveCalls, 1);

  // Calling resolveRequestIdentity again on id1.params reuses cached identity without re-consuming claim
  const id1Again = await resolveRequestIdentity(orch, 'run', id1.params);
  assert.equal(id1Again, id1);
  assert.equal(resolveCalls, 1);

  // Unverified Antigravity new run with idempotencyKey isolates into antigravity-unverified namespace (never borrows body conversationId)
  const unverifiedOrch = {
    db,
    wakeupManager: { resolveVerifiedOwner: () => ({ verified: false, conversationId: '' }) }
  };
  const unverifiedId = await resolveRequestIdentity(unverifiedOrch, 'run', {
    prompt: 'work', cwd: dir, conversationId: 'forged-conv', idempotencyKey: 'bare-key'
  });
  const forgedKey = 'host:' + createHash('sha512').update(JSON.stringify(['antigravity', 'forged-conv', 'bare-key'])).digest('hex');
  const unverifiedExpected = 'host:' + createHash('sha512').update(JSON.stringify(['antigravity-unverified', 'bare-key'])).digest('hex');
  assert.equal(unverifiedId.idempotencyKey, unverifiedExpected);
  assert.notEqual(unverifiedId.idempotencyKey, forgedKey);
  assert.notEqual(unverifiedId.idempotencyKey, 'bare-key');

  // Resume verifies ownership and uses source session namespace
  await db.call('acceptRun', {
    session: { sessionId: 's-agy', backend: 'codex', ownerKey: '', conversationId: 'agy-conv-src', cwd: dir, effectiveCwd: dir, permission: 'read-only' },
    run: { runId: 'r-agy', promptSummary: 'p', promptFull: 'p', permission: 'read-only' }
  });
  const resumeId = await resolveRequestIdentity(unverifiedOrch, 'run', { sessionId: 's-agy', prompt: 'more', idempotencyKey: 'k2' });
  assert.equal(
    resumeId.idempotencyKey,
    'host:' + createHash('sha512').update(JSON.stringify(['antigravity', 'agy-conv-src', 'k2'])).digest('hex')
  );

  // Codex key derivation compatibility
  const codexId = await resolveRequestIdentity(orch, 'run', {
    ownerKey: 'codex',
    _verifiedAttribution: { verified: true, conversationId: 'thread-9' },
    idempotencyKey: 'retry'
  });
  assert.equal(
    codexId.idempotencyKey,
    'host:' + createHash('sha512').update(JSON.stringify(['codex', 'thread-9', 'retry'])).digest('hex')
  );
});

test('quota retry receipts distinguish the requested session from the interrupted source', async () => {
  const rows = {
    getRun: { runId: 'r', sessionId: 'source', status: 'paused_quota' },
    getSession: { sessionId: 'source', backend: 'codex' }
  };
  const retry = sessionId => resolveQuotaRetry({ db: { call: async op => rows[op] } }, 'run',
    { retryOfRunId: 'r', sessionId, prompt: 'retry' });
  const { requestDigest } = (await retry('a')).quotaRetry;
  rows.getQuotaRetryReceipt = { requestDigest, targetSessionId: 'a', targetRunId: 'new' };
  assert.equal((await retry(' a ')).deduplicated, true);
  await assert.rejects(retry('b'), { code: 'quota-retry-conflict' });
  await assert.rejects(retry(undefined), { code: 'quota-retry-conflict' });
});

test('1.4.0 quota receipt round trip preserves resume, fresh and fork targets', async () => {
  const rows = {
    getRun: { runId: 'r', sessionId: 'source', status: 'paused_quota' },
    getSession: { sessionId: 'source', backend: 'codex', backendSessionId: 'native' }
  };
  const { params } = quotaResumeRequest(rows.getSession, rows.getRun);
  const retry = (sessionId, op = 'run') => resolveQuotaRetry({ db: { call: async key => rows[key] } }, op, { ...params, sessionId });
  // Generated by cd918bb with the same quotaResumeRequest.
  const requestDigest = '6fcc72e7794ad788bf43ad7c3cfd0d922edb6b99912815956fea9dd9e649ba8e';
  assert.equal((await retry('source')).quotaRetry.requestDigest, requestDigest);
  const receipt = rows.getQuotaRetryReceipt = { requestDigest, targetSessionId: 'source', turn: 2 };
  assert.ok((await retry('source')).deduplicated);
  await assert.rejects(retry(), { code: 'quota-retry-conflict' });
  Object.assign(receipt, { targetSessionId: 'fresh', turn: 1 });
  assert.ok((await retry()).deduplicated);
  await assert.rejects(retry('source'), { code: 'quota-retry-conflict' });
  delete rows.getQuotaRetryReceipt;
  receipt.requestDigest = (await retry('parent', 'fork')).quotaRetry.requestDigest;
  rows.getQuotaRetryReceipt = { ...receipt, forkedFrom: 'parent' };
  assert.ok((await retry('parent', 'fork')).deduplicated);
  await assert.rejects(retry('other', 'fork'), { code: 'quota-retry-conflict' });
});

test('pending worktrees retain insertion order at the 20 item cutoff after ANALYZE', async t => {
  const { db, dbPath } = await openDb(t);
  const sql = new DatabaseSync(dbPath);
  try {
    const session = sql.prepare(`INSERT INTO sessions(session_id,owner_key,backend,cwd,effective_cwd,permission,start_fingerprint_json,created_at,updated_at)
      VALUES(?,?,'codex','/x','/x','read-only','{}',1,?)`);
    const tree = sql.prepare(`INSERT INTO worktrees(session_id,repo_common_dir,source_cwd,worktree_path,branch_name,base_sha,base_mode,status,created_at,updated_at)
      VALUES(?,'/x','/x','/x','branch','sha','head','active',1,?)`);
    sql.exec('BEGIN');
    for (let i = 83; i >= 0; i--) session.run('s' + i, i < 21 ? 'claude' : 'other' + i, i);
    for (let i = 0; i < 84; i++) tree.run('s' + i, Math.max(1, 20 - i));
    sql.exec('COMMIT; ANALYZE');
  } finally { sql.close(); }
  const rows = await db.call('listPendingWorktrees', { ownerKey: 'claude' });
  assert.deepEqual(rows.map(row => row.sessionId), Array.from({ length: 20 }, (_, i) => 's' + i));
});
