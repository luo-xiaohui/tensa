import test from 'node:test';
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createClaudeBackend, detectClaudeBin } from '../src/backends/claude/index.mjs';
import { createCodexBackend, detectCodexBin, readRolloutTokenTelemetry } from '../src/backends/codex/index.mjs';
import { codexFailure } from '../src/backends/codex/app-server-events.mjs';
import { scopePanel } from '../src/core/host-scope.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { createDesktopNotifier } from '../src/core/notifications.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { normalizeRateLimits, QuotaGuard } from '../src/core/quota-guard.mjs';
import { UiRpcRouter, SUPPORTED_UI_RPC_METHODS, isMutation } from '../src/core/ui-router.mjs';
import { DbClient } from '../src/db/client.mjs';
import { CURRENT_SCHEMA_VERSION, PROMPT_FULL_MAX_CHARS } from '../src/db/schema.mjs';
import { getDataPaths, isMigrationBackupName, TERMINAL_RUN_STATUSES } from '../src/shared/constants.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';
import { statusPhaseForRunStatus } from '../src/shared/status-phase.mjs';
import { createPanelCall } from '../src/ui/web/panel-api.mjs';

function temp(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave5a-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const workerPath = new URL('../src/db/worker.mjs', import.meta.url);
const client = paths => new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir, workerPath });
const now = 1_800_000_000_000;
const hit = { isQuota: true, resetAtMs: now + 60_000 };
const camel = {
  planType: 'pro', limitId: 'codex', limitName: 'Codex',
  primary: { usedPercent: 85, windowDurationMins: 300, resetsAt: now / 1000 + 60 },
  secondary: { usedPercent: 36.24, windowDurationMins: 10080, resetsAt: now + 3600_000 }
};
const snake = {
  plan_type: 'pro', limit_id: 'codex', limit_name: 'Codex',
  primary: { used_percent: 85, window_minutes: 300, resets_at: now + 60_000 },
  secondary: { used_percent: 36.24, window_minutes: 10080, resets_at: now / 1000 + 3600 }
};

test('#18 normalizes both Codex feeds and ages live windows without blocking dispatch', () => {
  const normalize = raw => normalizeRateLimits(raw, { nowMs: now, localTimeZone: 'UTC' });
  assert.deepEqual(normalize(camel), normalize(snake));
  assert.equal(normalize(snake).limitName, 'Codex');
  assert.equal(normalize({ primary: { usedPercent: Infinity } }), null);
  const defaults = normalize({ primary: { usedPercent: -2 }, secondary: { used_percent: 120 } });
  assert.deepEqual(defaults.windows.map(w => [w.label, w.usedPercent]), [['', 0], ['', 100]]);
  const guard = new QuotaGuard();
  for (const [raw, source] of [[camel, 'codex-app-server'], [snake, 'codex-rollout']]) {
    guard.recordRateLimits('codex', raw, { nowMs: now, source });
    const snapshot = ms => guard.getSnapshot(['codex'], now + ms).codex;
    const { state, quota } = snapshot(0);
    assert.equal(state, 'ok');
    assert.equal(guard.getActive('codex', now), null);
    assert.equal(quota.source, source);
    assert.equal(quota.planType, 'pro');
    assert.equal(quota.warning, true);
    assert.deepEqual(quota.windows.map(w => [w.id, w.remainingPercent, w.resetAtMs]),
      [['primary', 15, now + 60_000], ['secondary', 63.8, now + 3600_000]]);
    assert.ok(quota.windows.every(w => w.resetLabel));
    quota.windows[0].usedPercent = 0;
    assert.equal(snapshot(0).quota.maxUsedPercent, 85);
    assert.equal(snapshot(60_000).quota.maxUsedPercent, 36.24);
    assert.equal(snapshot(60_000).quota.warning, false);
    assert.equal(snapshot(1800_000).quota.stale, false);
    assert.equal(snapshot(1800_001).quota.stale, true);
  }
  guard.recordRateLimits('codex', { primary: camel.primary }, { nowMs: now });
  const expired = guard.getSnapshot(['codex'], hit.resetAtMs).codex.quota;
  assert.equal(expired.stale, true);
  assert.equal(expired.warning, false);
});

test('#18 private state reload drops expired hits, handles damaged files, and clears only old telemetry', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const statePath = getDataPaths(temp(t)).quotaStateJson;
  const warn = t.mock.fn();
  const open = () => new QuotaGuard({ statePath, logger: { warn } });
  const guard = open();
  assert.equal(warn.mock.callCount(), 1);
  guard.recordHit('claude', { isQuota: true, resetAtMs: now + 1 });
  guard.recordRateLimits('codex', camel);
  guard.recordHit('codex', hit, { runId: 'q' });
  guard.scheduleReminder('codex');
  assert.equal(statSync(statePath).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(statePath)).mode & 0o777, 0o700);
  guard.dispose();
  t.mock.timers.tick(2);
  const restored = open();
  assert.equal(restored.cooldowns.has('claude'), false);
  assert.equal(restored.getActive('codex').reminderScheduled, true);
  assert.equal(restored.getSnapshot().codex.quota.updatedAt, now);
  assert.equal(restored.clearIfAtMost('codex', now, 'wrong'), false);
  assert.equal(restored.clearIfAtMost('codex', now, 'q'), true);
  assert.equal(restored.timers.size, 0);
  assert.equal(open().getSnapshot().codex.quota, undefined);
  restored.recordHit('codex', hit);
  t.mock.timers.tick(1);
  restored.recordRateLimits('codex', snake);
  restored.clearIfAtMost('codex', Date.now());
  assert.equal(open().getSnapshot().codex.quota.updatedAt, Date.now());
  restored.recordHit('codex', hit);
  restored.scheduleReminder('codex');
  restored.recordHit('claude', hit);
  restored.scheduleReminder('claude');
  restored.clear('codex');
  assert.equal(restored.timers.size, 1);
  assert.deepEqual(restored.getSnapshot().codex, { backend: 'codex', state: 'ok' });
  restored.clear();
  assert.equal(restored.timers.size, 0);
  assert.equal(open().getActive('claude'), null);
  assert.deepEqual(readdirSync(dirname(statePath)), ['quota-state.json']);
  writeFileSync(statePath, '{bad json');
  assert.equal(open().getActive('codex'), null);
  assert.equal(warn.mock.callCount(), 2);
});

test('#20 UI reminders survive restart, cancel cleanly and fire only once without execution', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const paths = getDataPaths(temp(t));
  const notify = t.mock.fn(), push = t.mock.fn(), execute = t.mock.fn();
  const create = () => new Orchestrator({ paths, persistQuotaState: true, onQuotaStateChange: push,
    desktopNotifier: { notify }, eventBus: { async flush() {} }, backends: { codex: { execute } } });
  const orch = create();
  const router = new UiRpcRouter({ orchestrator: orch, hostKind: 'workbench' });
  const call = method => router.invoke({ method: 'backend.' + method + 'QuotaReminder', params: { backend: 'codex' } });
  assert.deepEqual(await call('schedule'), { ok: false, code: 'no-active-cooldown' });
  orch.quotaGuard.recordHit('codex', hit);
  assert.equal((await call('schedule')).remindAtMs, hit.resetAtMs);
  assert.equal(orch.getBackendHealth().codex.reminderScheduled, true);
  assert.deepEqual(await call('cancel'), { ok: true, cancelled: true });
  assert.equal(orch.getBackendHealth().codex.remindAtMs, null);
  await orch.shutdown();
  router.orchestrator = create();
  assert.equal(router.orchestrator.getBackendHealth().codex.reminderScheduled, false);
  await call('schedule');
  await call('schedule');
  await router.orchestrator.shutdown();
  const restored = create();
  assert.equal(restored.getBackendHealth().codex.reminderScheduled, true);
  t.mock.timers.tick(59_999);
  assert.equal(notify.mock.callCount(), 0);
  const before = push.mock.callCount();
  t.mock.timers.tick(1);
  assert.equal(push.mock.callCount(), before + 1);
  assert.equal(restored.getBackendHealth().codex.state, 'ok');
  assert.deepEqual(notify.mock.calls.map(c => c.arguments[0]), [
    { status: 'quota_reset_reminder', backend: 'codex', sessionId: 'quota-reminder:codex', title: 'codex' }
  ]);
  assert.deepEqual(JSON.parse(readFileSync(paths.quotaStateJson)).cooldowns, {});
  assert.equal(restored.activeRuns.size, 0);
  assert.equal(execute.mock.callCount(), 0);
  await restored.shutdown();
  const sent = [];
  const notifier = createDesktopNotifier({
    settingsStore: { get: () => ({ global: { desktopNotifications: 'attention' } }) },
    send: (_, text) => sent.push(text)
  });
  notifier.notify({ status: 'paused_quota', sessionId: 's' });
  notifier.notify(notify.mock.calls[0].arguments[0]);
  assert.deepEqual(sent, ['已进入限额冷却', '限额预计已恢复，可手动继续任务']);
  const blockersSent = [];
  const blockersNotifier = createDesktopNotifier({
    settingsStore: { get: () => ({ global: { uiLanguage: 'zh-CN' } }) },
    send: (_, text) => blockersSent.push(text)
  });
  blockersNotifier.notify({ status: 'paused_quota', backend: 'codex', sessionId: 's1' });
  blockersNotifier.notify({ status: 'paused_quota', backend: 'codex', sessionId: 's2' });
  blockersNotifier.notify({ status: 'cancel_unconfirmed', backend: 'codex', sessionId: 's3' });
  blockersNotifier.notify(notify.mock.calls[0].arguments[0]);
  assert.deepEqual(blockersSent, ['已进入限额冷却', '停止超时未响应，可在概览中一键清理', '限额预计已恢复，可手动继续任务']);
});

test('#20 a long reminder re-arms after the maximum timer delay and clear suppresses delivery', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const onReminderFire = t.mock.fn();
  const guard = new QuotaGuard({ onReminderFire });
  const max = 2_147_483_647;
  for (const backend of ['claude', 'codex']) {
    guard.recordHit(backend, { isQuota: true, resetAtMs: now + max + 10 });
    guard.scheduleReminder(backend);
  }
  t.mock.timers.tick(max);
  assert.equal(onReminderFire.mock.callCount(), 0);
  guard.clear('codex');
  t.mock.timers.tick(10);
  assert.deepEqual(onReminderFire.mock.calls.map(c => c.arguments[0].backend), ['claude']);
});

test('#20 reminder and handoff RPCs are confined to the local UI', async t => {
  const daemon = new SubagentsDaemon({ dataDir: temp(t) });
  const panel = createPanelCall({ getHostCapabilities: () => ({ serverTools: {}, serverResources: {} }),
    getHostContext: () => ({}) });
  for (const method of ['backend.scheduleQuotaReminder', 'backend.cancelQuotaReminder', 'sessions.handoffSummary']) {
    assert.ok(SUPPORTED_UI_RPC_METHODS.includes(method));
    assert.equal(isMutation(method), method.startsWith('backend.'));
    assert.equal(daemon._isMethodAllowedForRole('mcp', method), false);
    await assert.rejects(panel(method), /本机工作台/);
    await assert.rejects(scopePanel(null, { ownerKey: 'codex', hostKind: 'codex' }, { method }), { code: 'host-scope-denied' });
  }
});

async function fixture(t, execute) {
  const cwd = temp(t);
  const paths = getDataPaths(join(cwd, 'data'));
  const db = client(paths);
  await db.start();
  const settingsStore = new SettingsStore(paths.settingsJson);
  settingsStore.update({ global: { maxConcurrent: 1 } }, 1);
  const orch = new Orchestrator({ paths, db, settingsStore, eventBus: new EventBus(db), backends: { codex: { execute } } });
  const router = new UiRpcRouter({ orchestrator: orch, hostKind: 'workbench' });
  t.after(async () => { await orch.shutdown(); await db.close(); });
  const start = prompt => orch.run({ backend: 'codex', cwd, prompt, permission: 'read-only' });
  const accept = async (sessionId, runId, status, { prompt = runId, hasImages, worktree, errorCode, finalText } = {}) => {
    await db.call('acceptRun', {
      session: { sessionId, cwd, effectiveCwd: cwd, backend: 'codex', permission: 'read-only', worktreePath: worktree?.worktreePath },
      run: { runId, promptSummary: prompt.slice(0, 500), promptFull: prompt, hasImages, permission: 'read-only' },
      worktree
    });
    if (status) await db.call('finalizeRun', { sessionId, runId, status, errorCode, finalText });
  };
  return { cwd, paths, db, orch, router, start, accept };
}

test('#20 a quota hit and slot waiter both pause, release slots and park queued follow-ups until manual retry', async t => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const executed = [];
  const { db, orch, paths, start } = await fixture(t, async ctx => {
    executed.push(ctx.prompt);
    if (executed.length > 1) return { status: 'completed', finalText: 'retried' };
    await ctx.onBackendSessionId('thread');
    ctx.onRateLimits({ primary: { usedPercent: 99 } }, 'codex-app-server');
    started.resolve();
    return gate.promise;
  });
  const first = await start('first');
  await started.promise;
  assert.equal(orch.getBackendHealth().codex.quota.warning, true);
  const second = await start('second');
  await orch.enqueue({ sessionId: first.sessionId, prompt: 'follow up' });
  await orch.enqueue({ sessionId: first.sessionId, prompt: 'another' });
  const resetAtMs = Date.now() + 600_000;
  gate.resolve({ status: 'failed', errorCode: 'quota-exceeded', errorMessage: 'limit reached', quotaInfo: { isQuota: true, resetAtMs } });
  await Promise.all([orch.runPromises.get(first.runId), orch.runPromises.get(second.runId)]);
  assert.ok(TERMINAL_RUN_STATUSES.has('paused_quota'));
  assert.equal(statusPhaseForRunStatus('paused_quota'), 'paused');
  for (const [ref, errorCode] of [[first, 'quota-exceeded'], [second, 'backend-quota-cooldown']]) {
    const { session, runs } = await db.call('getSessionDetail', { sessionId: ref.sessionId });
    assert.equal(session.status, 'paused_quota');
    assert.equal(session.latestStatusPhase, 'paused');
    assert.equal(runs[0].status, 'paused_quota');
    assert.equal(runs[0].errorCode, errorCode);
    assert.match(runs[0].errorMessage, ref === first ? /limit reached/ : /排队任务已暂停/);
    assert.equal(orch.eventBus.runStates.get(ref.runId), 'paused_quota');
  }
  assert.equal(orch.heldSlots, 0);
  assert.equal(orch.activeRuns.size, 0);
  assert.equal(orch.getBackendHealth().codex.resetAtMs, resetAtMs);
  assert.equal(existsSync(paths.quotaStateJson), false);
  const { queuedFollowUps } = await db.call('getQueuedFollowUp', { sessionId: first.sessionId });
  assert.equal(queuedFollowUps.length, 2);
  for (const item of queuedFollowUps) assert.match(item.error.message, /排队追问已暂停，切号后可手动重试/);
  assert.deepEqual(await db.call('listWakeHolds'), []);
  const sessionId = first.sessionId;
  await orch.enqueue({ sessionId, prompt: 'during cooldown' });
  await orch.followUpDrains.get(sessionId)?.promise;
  const blocked = (await db.call('getQueuedFollowUp', { sessionId })).queuedFollowUps.at(-1);
  assert.equal(blocked.error.code, 'backend-quota-cooldown');
  assert.match(blocked.error.message, /排队追问已暂停/);
  orch.clearBackendCooldown('codex');
  assert.deepEqual(await db.call('listReadyFollowUps'), []);
  assert.deepEqual(executed, ['first']);
  await orch.retryQueuedFollowUp({ sessionId, itemId: blocked.itemId, expectedRevision: blocked.revision });
  await orch.followUpDrains.get(sessionId)?.promise;
  await Promise.all(orch.runPromises.values());
  assert.deepEqual(executed, ['first', 'during cooldown']);
  assert.equal((await db.call('getQueuedFollowUp', { sessionId })).queuedFollowUps.length, 2);
});

test('#20 sessions.handoffSummary includes only the last five completed turns and a redacted intact prompt', async t => {
  const { router, accept } = await fixture(t);
  for (let i = 1; i <= 6; i++) {
    await accept('s', 'r' + i, 'completed', { prompt: '原始任务', finalText: '完成步骤' + i + ' password=hiddenvalue' });
  }
  await accept('s', 'last', 'failed', { prompt: '继续检查' + '测'.repeat(600) + ' 结束',
    errorCode: 'backend-quota-cooldown' });
  const result = await router.invoke({ method: 'sessions.handoffSummary', params: { sessionId: 's' } });
  assert.equal(result.originalPromptIntact, true);
  assert.deepEqual(result.warnings, []);
  assert.match(result.summaryPrompt, /原始任务/);
  assert.match(result.summaryPrompt, /完成步骤2[\s\S]*完成步骤6/);
  assert.match(result.summaryPrompt, /排队期间[\s\S]*继续检查[\s\S]*结束/);
  assert.doesNotMatch(result.summaryPrompt, /完成步骤1|hiddenvalue/);
  assert.equal(result.permission, 'read-only');
});

test('#20 handoff explicitly warns on missing images, truncated or legacy instructions and a live worktree', async t => {
  const { cwd, orch, accept } = await fixture(t);
  const worktree = { repoCommonDir: cwd, sourceCwd: cwd, worktreePath: join(cwd, 'wt'),
    branchName: 'topic', baseSha: 'abc', baseMode: 'head', status: 'active' };
  await accept('s', 'r', 'paused_quota', { hasImages: true, worktree, prompt: '目标' + '长'.repeat(PROMPT_FULL_MAX_CHARS) });
  const result = await orch.buildQuotaHandoffSummary({ sessionId: 's' });
  assert.equal(result.hasImages, true);
  assert.equal(result.hasWorktree, true);
  assert.equal(result.worktreePath, worktree.worktreePath);
  assert.equal(result.worktreeStatus, 'active');
  assert.equal(result.originalPromptIntact, false);
  assert.ok(result.summaryPrompt.length <= 12_000);
  for (const re of [/图片/, /截断/, /独立工作区.*并发/]) {
    assert.match(result.warnings.join('\n'), re);
    assert.match(result.summaryPrompt, re);
  }
  t.mock.method(orch, 'getRunPrompt', async () => ({ prompt: '旧预览', legacy: true }));
  const legacy = await orch.buildQuotaHandoffSummary({ sessionId: 's' });
  assert.equal(legacy.originalPromptIntact, false);
  assert.match(legacy.summaryPrompt, /旧会话/);
});

test('#20 listSessions filters by phase and latest quota code while preserving exact statuses', async t => {
  const { db, accept } = await fixture(t);
  await accept('active', 'live');
  await accept('approval', 'pending');
  await db.call('upsertEventsBatch', { items: [{ runId: 'pending', itemId: 'status_line', seq: 1,
    type: 'status_line', payload: { phase: 'waiting_approval' } }] });
  await accept('done', 'previous', 'failed', { errorCode: 'quota-exceeded' });
  await accept('done', 'complete', 'completed');
  await accept('old', 'legacy', 'failed', { errorCode: 'backend-quota-cooldown' });
  await accept('new', 'current', 'paused_quota');
  await accept('auth', 'login', 'auth_required');
  await accept('archive', 'past', 'completed');
  await accept('archived_auth', 'aa1', 'auth_required');
  await accept('archived_quota', 'aq1', 'paused_quota');
  await accept('archived_legacy_quota', 'alq1', 'failed', { errorCode: 'quota-exceeded' });
  await accept('unarchived_legacy_quota', 'ulq1', 'failed', { errorCode: 'quota-exceeded' });
  for (const sid of ['archive', 'archived_auth', 'archived_quota', 'archived_legacy_quota', 'unarchived_legacy_quota']) {
    await db.call('setSessionArchived', { sessionId: sid, archived: true });
  }
  await db.call('setSessionArchived', { sessionId: 'unarchived_legacy_quota', archived: false });
  const ids = async status => (await db.call('listSessions', { status })).sessions.map(s => s.sessionId).sort();
  assert.deepEqual(await ids('active'), ['active', 'approval']);
  assert.deepEqual(await ids('attention'), ['approval', 'auth', 'new', 'old']);
  assert.deepEqual(await ids('completed'), ['done', 'unarchived_legacy_quota']);
  assert.deepEqual(await ids('paused_quota'), ['new', 'old']);
  assert.deepEqual(await ids('idle'), ['done', 'unarchived_legacy_quota']);
  assert.deepEqual(await ids('archived'), ['archive', 'archived_auth', 'archived_legacy_quota', 'archived_quota']);
  assert.deepEqual(await ids('running'), ['active', 'approval']);
  assert.deepEqual(await ids('failed'), ['old']);
});

test('#26 startup gates requests until a private, readable pre-migration backup exists only for old databases', async t => {
  const paths = getDataPaths(temp(t));
  async function boot() {
    const db = client(paths);
    try {
      const [, health, meta] = await Promise.all([db.start(), db.call('health'), db.call('getMigrationMeta')]);
      assert.equal(health.schemaVersion, CURRENT_SCHEMA_VERSION);
      return meta;
    } finally { await db.close(); }
  }
  assert.equal((await boot()).backupPath, null);
  assert.equal((await boot()).backupPath, null);
  assert.deepEqual(readdirSync(paths.backupsDir), []);
  const old = new DatabaseSync(paths.stateDb);
  old.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION - 1};
    CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES('before');`);
  old.close();
  const { backupPath, oldVersion } = await boot();
  assert.equal(oldVersion, CURRENT_SCHEMA_VERSION - 1);
  assert.ok(isMigrationBackupName(basename(backupPath)));
  assert.ok(backupPath.endsWith('-pre-v' + CURRENT_SCHEMA_VERSION + '.db'));
  assert.equal(statSync(backupPath).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(paths.backupsDir), [basename(backupPath)]);
  const snapshot = new DatabaseSync(backupPath, { readOnly: true });
  try {
    assert.equal(snapshot.prepare('PRAGMA user_version').get().user_version, oldVersion);
    assert.equal(snapshot.prepare('SELECT value FROM marker').get().value, 'before');
    assert.equal(snapshot.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { snapshot.close(); }
  assert.equal((await boot()).backupPath, null);
  assert.equal(readdirSync(paths.backupsDir).filter(isMigrationBackupName).length, 1);
});

test('#26 maintenance isolates errors, exposes bounded redacted diagnostics, and counts failed cycles', async t => {
  const daemon = new SubagentsDaemon({ dataDir: temp(t) });
  const steps = [], logged = [];
  let failures = ['geminiGc'];
  const run = step => {
    steps.push(step);
    if (failures.includes(step)) throw Object.assign(new Error('password=secretvalue ' + '长'.repeat(350)), { code: 'EIO' });
  };
  daemon.isOwner = true;
  daemon.settingsStore = { get: () => ({}), checkDiskIntegrity: () => run('settingsIntegrity') };
  daemon.logger = { warn: (...args) => logged.push(args) };
  daemon.orchestrator = { activeRuns: new Map(), startingSessionRuns: new Set(), unconfirmedRunsMeta: new Map(),
    backends: { 'gemini-desktop': { gcExpiredArtifacts: async () => run('geminiGc') } } };
  daemon.db = { call: async method => method === 'getGeminiGcProtection' ? { protectedSessionIds: [], protectedRunIds: [] }
    : run(method === 'runShardedGc' ? 'shardedGc' : method) };
  daemon._runDailyBackup = async () => run('dailyBackup');
  await daemon.runMaintenanceCycle();
  const all = ['settingsIntegrity', 'shardedGc', 'geminiGc', 'checkpoint', 'dailyBackup'];
  assert.deepEqual(steps, all);
  const { maintenance } = await daemon.getStatus();
  assert.equal(maintenance.consecutiveFailures, 1);
  assert.equal(maintenance.lastError.step, 'geminiGc');
  assert.equal(maintenance.lastError.code, 'EIO');
  assert.ok(maintenance.lastError.message.length <= 300);
  assert.doesNotMatch(JSON.stringify([maintenance, logged]), /secretvalue/);
  failures = all;
  await daemon.runMaintenanceCycle();
  assert.equal(daemon.getMaintenanceHealth().consecutiveFailures, 2);
  assert.equal(logged.length, 6);
  assert.ok(logged.every(([name]) => name === 'maintenance_step_failed'));
  failures = [];
  const health = await daemon.runMaintenanceCycle();
  assert.ok(health.lastOkAt >= health.lastRunAt);
  assert.equal(health.consecutiveFailures, 0);
  assert.equal(health.lastError, null);
  assert.deepEqual(health.recentErrors.map(e => e.step), all);
});

function setEnv(t, key, value) {
  const saved = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  });
}

function context(cwd) {
  return {
    runId: 'wave5a', cwd, effectiveCwd: cwd, permission: 'read-only', model: 'fake', prompt: 'test',
    registerAbortHandler() {}, async onProcessLaunched() {}, async onBackendSessionId() {},
    onStatusLine() {}, onEvent() {}, async onUsage() {}, modelWindows: { resolve: () => ({}) }
  };
}

test('#18 exec periodic/final rollout and App Server notifications/flush forward limits with source', async t => {
  const cwd = temp(t);
  setEnv(t, 'CODEX_HOME', cwd);
  const folder = join(cwd, 'sessions', '2026', '12', '19');
  mkdirSync(folder, { recursive: true });
  const rollout = join(folder, 'rollout-wave5a-thread.jsonl');
  const info = { last_token_usage: { total_tokens: 20 }, total_token_usage: { input_tokens: 30,
    output_tokens: 4, cached_input_tokens: 2 }, model_context_window: 1000 };
  writeFileSync(rollout, JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info, rate_limits: snake } }));
  assert.deepEqual(readRolloutTokenTelemetry(rollout), { ...info, rate_limits: snake });
  const update = JSON.stringify({ payload: { type: 'token_count', info: null, rate_limits: camel } });
  const separate = join(folder, 'separate.jsonl');
  writeFileSync(separate, update);
  assert.deepEqual(readRolloutTokenTelemetry(separate), { rate_limits: camel });
  writeFileSync(separate, readFileSync(rollout, 'utf8') + '\n' + update);
  assert.deepEqual(readRolloutTokenTelemetry(separate), { ...info, rate_limits: camel });
  const bin = join(cwd, 'codex');
  writeFileSync(bin, `#!${process.execPath}
const send = obj => console.log(JSON.stringify(obj));
const threadId = 'wave5a-thread';
if (process.argv[2] === 'exec') {
  require('node:fs').readFileSync(0);
  send({ type: 'thread.started', thread_id: threadId });
  send({ type: 'item.completed', item: { type: 'agent_message', text: 'ok', id: 'a' } });
  send({ type: 'turn.completed' });
} else {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, params, id } = JSON.parse(line);
    const reply = result => send({ id, result });
    if (method === 'initialize') reply({});
    if (method === 'config/read') reply({ config: { web_search: 'disabled' } });
    if (method === 'thread/start') reply({ thread: { id: threadId }, cwd: params.cwd, model: params.model,
      approvalPolicy: 'never', sandbox: { type: 'readOnly' } });
    if (method === 'turn/start') {
      reply({ turn: { id: 'turn' } });
      send({ method: 'account/rateLimits/updated', params: { rateLimits: ${JSON.stringify(camel)} } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn', status: 'completed', items: [] } } });
    }
  });
}`, { mode: 0o700 });
  const backend = createCodexBackend({ paths: getDataPaths(cwd), codexBin: bin });
  for (const transport of ['exec', 'app-server']) {
    const updates = [];
    const result = await backend.execute({ ...context(cwd), startFingerprint: { transport },
      onRateLimits: (raw, source) => updates.push([source, raw]) });
    assert.equal(result.status, 'completed', result.errorMessage);
    assert.deepEqual(
      updates,
      transport === 'exec'
        ? [['codex-rollout', snake], ['codex-rollout', snake]]
        : [['codex-app-server', camel]]
    );
  }
});

test('#18 P1 regressions: bypassCooldown clears late/post-expiry rateLimits, and failed resume never refreshes stale rollout limits', async t => {
  // 1) clearIfAtMost with clearRateLimits: true clears late-arriving old-account telemetry and post-expiry cache
  const guard = new QuotaGuard({ localTimeZone: 'Asia/Shanghai' });
  const now = 1_797_700_000_000;
  guard.recordHit('codex', { isQuota: true, resetAtMs: now + 60_000 }, { runId: 'r1', nowMs: now });
  guard.recordRateLimits('codex', { primary: { used_percent: 100, window_minutes: 300, resets_at: Math.floor((now + 60_000) / 1000) } }, { source: 'codex-rollout', nowMs: now + 5_000 });
  assert.equal(guard.clearIfAtMost('codex', now, 'r1', { clearRateLimits: true }), true);
  assert.equal(guard.getActive('codex', now + 6_000), null);
  assert.equal(guard.getSnapshot(['codex'], now + 6_000).codex.quota ?? null, null);

  // Even when cooldown already expired, explicit bypass with clearRateLimits still drops stale old-account telemetry
  guard.recordRateLimits('codex', { primary: { used_percent: 92, window_minutes: 300, resets_at: Math.floor((now + 600_000) / 1000) } }, { source: 'codex-rollout', nowMs: now });
  assert.equal(guard.clearIfAtMost('codex', now, 'r1', { clearRateLimits: true }), true);
  assert.equal(guard.getSnapshot(['codex'], now + 1000).codex.quota ?? null, null);

  // recordSuccess (default clearRateLimits: false) keeps fresh telemetry recorded after cooldown hit
  guard.recordHit('codex', { isQuota: true, resetAtMs: now + 60_000 }, { runId: 'r2', nowMs: now });
  guard.recordRateLimits('codex', { primary: { used_percent: 12, window_minutes: 300, resets_at: Math.floor((now + 600_000) / 1000) } }, { source: 'codex-app-server', nowMs: now + 10_000 });
  assert.equal(guard.recordSuccess('codex', { startedAtMs: now + 5_000 }), true);
  assert.equal(guard.getSnapshot(['codex'], now + 11_000).codex.quota?.maxUsedPercent, 12);

  // 2) codex exec resume failing early without touching rollout MUST NOT re-emit stale rate_limits
  const cwd = temp(t);
  setEnv(t, 'CODEX_HOME', cwd);
  const folder = join(cwd, 'sessions', '2026', '12', '19');
  mkdirSync(folder, { recursive: true });
  const threadId = 'stale-resume-thread';
  const rollout = join(folder, `rollout-${threadId}.jsonl`);
  const oldInfo = {
    last_token_usage: { total_tokens: 50 },
    total_token_usage: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 10 },
    model_context_window: 1000
  };
  writeFileSync(rollout, JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: oldInfo, rate_limits: snake } }));
  const failBin = join(cwd, 'codex');
  writeFileSync(failBin, `#!${process.execPath}\nprocess.stderr.write('transient network error\\n');\nprocess.exit(1);\n`, { mode: 0o700 });
  const backend = createCodexBackend({ paths: getDataPaths(cwd), codexBin: failBin });
  const updates = [];
  const res = await backend.execute({
    ...context(cwd),
    isResume: true,
    backendSessionId: threadId,
    startFingerprint: { transport: 'exec' },
    onRateLimits: (raw, source) => updates.push([source, raw])
  });
  assert.equal(res.status, 'failed');
  assert.deepEqual(updates, []);
});

test('#26 one Claude and Codex adapter follow PATH changes on probe and execute, with explicit overrides preserved', async t => {
  const cwd = temp(t);
  const workspace = join(cwd, 'workspace');
  mkdirSync(workspace);
  setEnv(t, 'HOME', cwd);
  setEnv(t, 'CODEX_HOME', join(cwd, '.codex'));
  setEnv(t, 'PATH', process.env.PATH);
  const paths = getDataPaths(join(cwd, 'data'));
  const dirA = join(cwd, 'a'), dirB = join(cwd, 'b'), invalid = join(cwd, 'invalid');
  const systemPath = ['/usr/bin', '/bin'].join(delimiter);
  const stat = fs.statSync;
  // Hide any installed clients so these tests can only ever launch their own fixtures.
  const mockStat = t.mock.method(fs, 'statSync', (file, ...args) => {
    if (typeof file === 'string' && ['claude', 'codex'].includes(basename(file)) && !file.startsWith(cwd + '/')) {
      throw new Error('outside fixture');
    }
    return stat(file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mockStat.mock.restore(); syncBuiltinESMExports(); });
  for (const dir of [dirA, dirB, invalid]) mkdirSync(dir);
  mkdirSync(join(invalid, 'codex'));
  writeFileSync(join(invalid, 'claude'), 'not executable', { mode: 0o600 });
  for (const [name, detect, factory] of [
    ['codex', detectCodexBin, createCodexBackend], ['claude', detectClaudeBin, createClaudeBackend]
  ]) {
    const dynamic = factory({ paths });
    const fixed = factory({ paths, [name + 'Bin']: join(dirA, name) });
    const disabled = factory({ paths, [name + 'Bin']: '' });
    for (const dir of [dirA, dirB]) {
      const bin = join(dir, name);
      writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('3.0.0'); process.exit(0); }
if (args.includes('--settings')) {
  const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1]));
  require('node:child_process').execFileSync('/bin/sh', ['-c', settings.hooks.SessionStart[0].hooks[0].command], {input:'{}'});
}
fs.readFileSync(0);
const text = ${JSON.stringify(bin)};
if (args[0] === 'exec') {
  console.log(JSON.stringify({ type:'item.completed', item:{ type:'agent_message', id:'m', text } }));
  console.log(JSON.stringify({ type:'turn.completed' }));
} else console.log(JSON.stringify({ type:'result', subtype:'success', is_error:false, result:text }));
`, { mode: 0o700 });
      process.env.PATH = [invalid, dir, systemPath].join(delimiter);
      assert.equal(detect({ home: cwd, path: process.env.PATH, execPath: '' }), bin);
      assert.equal((await dynamic.probe()).bin, bin);
    }
    for (const dir of [dirA, dirB]) {
      process.env.PATH = [dir, systemPath].join(delimiter);
      const result = await dynamic.execute(context(workspace));
      assert.equal(result.finalText, join(dir, name), result.errorMessage);
    }
    assert.equal((await fixed.probe()).bin, join(dirA, name));
    assert.equal((await fixed.execute(context(workspace))).finalText, join(dirA, name));
    assert.equal((await disabled.probe()).available, false);
    await assert.rejects(disabled.execute(context(workspace)), { code: name + '-not-found' });
  }
  const nvm = join(cwd, '.nvm', 'versions', 'node');
  for (const version of ['v24.9.0', 'v24.10.0']) {
    const dir = join(nvm, version, 'bin');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'codex'), '#!/bin/sh\n', { mode: 0o700 });
  }
  for (const execPath of ['', join(nvm, 'v24.9.0', 'bin', 'node')]) {
    assert.equal(detectCodexBin({ home: cwd, path: dirA, execPath }), join(nvm, 'v24.10.0', 'bin', 'codex'));
  }
});

test('#18 a confirmed App Server quota error keeps the adapter contract and reset units', () => {
  const resetAtMs = Math.floor(Date.now() / 1000) * 1000 + 120_000;
  for (const resetsAt of [resetAtMs, resetAtMs / 1000]) {
    const failure = codexFailure({ codexErrorInfo: 'usageLimitExceeded' }, { primary: { usedPercent: 100, resetsAt } });
    assert.equal(failure.status, 'failed');
    assert.equal(failure.errorCode, 'quota-exceeded');
    assert.equal(failure.quotaInfo.resetAtMs, resetAtMs);
  }
});
