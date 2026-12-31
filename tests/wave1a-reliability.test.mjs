import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QuotaGuard, parseQuotaError } from '../src/core/quota-guard.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { SUPPORTED_UI_RPC_METHODS, UiRpcRouter } from '../src/core/ui-router.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDaemonLogger } from '../src/shared/daemon-log.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';
import { createAgyBackend } from '../src/backends/agy/index.mjs';
import { createClaudeBackend } from '../src/backends/claude/index.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';

test('Wave 1A-1: parseQuotaError parses Claude/Codex reset times across timezones and ignores transient 529', () => {
  // 2026-12-18T08:00:00Z = 16:00 Asia/Shanghai = 00:00 America/Los_Angeles
  const nowMs = Date.parse('2026-12-18T08:00:00Z');

  const claudeSh = parseQuotaError('claude', "You've hit your 5-hour limit · resets 4:30pm (Asia/Shanghai)", {
    nowMs,
    localTimeZone: 'Asia/Shanghai'
  });
  assert.equal(claudeSh.isQuota, true);
  assert.equal(claudeSh.errorCode, 'quota-exceeded');
  assert.equal(claudeSh.estimated, false);
  assert.equal(claudeSh.resetAtMs, Date.parse('2026-12-18T08:30:00Z'));
  assert.equal(claudeSh.resetLabel, '16:30');

  const claudeLa = parseQuotaError('claude', "You've hit your 5-hour limit · resets 12:30am (America/Los_Angeles)", {
    nowMs,
    localTimeZone: 'Asia/Shanghai'
  });
  assert.equal(claudeLa.isQuota, true);
  assert.equal(claudeLa.resetAtMs, Date.parse('2026-12-18T08:30:00Z'));
  assert.equal(claudeLa.resetLabel, '16:30');

  const codex = parseQuotaError('codex', "You’ve hit your usage limit. Upgrade to Pro or try again at 6:05 PM.", {
    nowMs,
    localTimeZone: 'Asia/Shanghai'
  });
  assert.equal(codex.isQuota, true);
  assert.equal(codex.estimated, false);
  assert.equal(codex.resetAtMs, Date.parse('2026-12-18T10:05:00Z'));
  assert.equal(codex.resetLabel, '18:05');

  const overload = parseQuotaError('claude', 'API Error: 529 overloaded_error', { nowMs });
  assert.equal(overload.isQuota, false);

  const guard = new QuotaGuard({ localTimeZone: 'Asia/Shanghai' });
  guard.recordHit('codex', codex, { runId: 'r1', sessionId: 's1', nowMs });
  assert.equal(guard.getActive('codex', nowMs)?.state, 'cooldown');
  assert.equal(guard.getActive('codex', codex.resetAtMs + 1000), null, 'auto-expires after resetAtMs');
});

test('Wave 1A-2: Orchestrator blocks blind dispatches during quota cooldown, supports bypassCooldown & clear, and preserves session title on resume', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave1a-orch-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = getDataPaths(join(dir, 'data'));
  const cwd = join(dir, 'ws');
  mkdirSync(cwd, { recursive: true });
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  t.after(() => db.close());
  const settingsStore = new SettingsStore(paths.settingsJson);
  const eventBus = new EventBus(db);

  let mode = 'quota';
  let execCount = 0;
  const fakeCodex = {
    name: 'codex',
    async execute(ctx) {
      execCount += 1;
      await ctx.onBackendSessionId('thread-wave1a-1', 'gpt-6.3-astra');
      if (mode === 'quota') {
        const msg = "You've hit your usage limit. try again in 30 minutes.";
        return {
          status: 'failed',
          finalText: '',
          errorCode: 'quota-exceeded',
          errorMessage: msg,
          quotaInfo: parseQuotaError('codex', msg)
        };
      }
      return { status: 'completed', finalText: `done-${execCount}` };
    }
  };

  const orch = new Orchestrator({
    db,
    eventBus,
    settingsStore,
    paths,
    backends: { codex: fakeCodex }
  });

  // Turn 1 hits quota and sets explicit session title
  const t1 = await orch.run({
    backend: 'codex',
    cwd,
    title: '架构全面审计任务',
    prompt: '请执行首轮全面审计',
    permission: 'read-only'
  });
  await orch.runPromises.get(t1.runId);
  assert.equal((await db.call('getRun', { runId: t1.runId })).status, 'paused_quota');
  assert.equal(orch.getBackendHealth().codex.state, 'cooldown');

  // Blind follow-up without bypassCooldown is fast-blocked (0ms, no backend spawn)
  await assert.rejects(
    () => orch.run({ backend: 'codex', cwd, prompt: '再来一个盲派任务', permission: 'read-only' }),
    err => err.code === 'backend-quota-cooldown' && Number.isFinite(err.resetAtMs)
  );
  assert.equal(execCount, 1);

  // User switches account and resumes with bypassCooldown + prompt "继续"
  mode = 'ok';
  const t2 = await orch.run({
    sessionId: t1.sessionId,
    prompt: '继续',
    bypassCooldown: true
  });
  await orch.runPromises.get(t2.runId);
  assert.equal(execCount, 2);
  assert.equal(orch.getBackendHealth().codex.state, 'ok');

  // Session title MUST remain "架构全面审计任务", NOT overwritten by "继续"
  const detail = await orch.getSessionDetail({ sessionId: t1.sessionId });
  assert.equal(detail.session.title, '架构全面审计任务');
});

test('Wave 1A-3: AGY protocol replay rejects empty SUCCESS with unclosed MCP tool or empty output', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave1a-agy-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = getDataPaths(join(dir, 'data'));
  const cwd = join(dir, 'ws');
  mkdirSync(cwd, { recursive: true });
  const bin = join(dir, 'mock-agy');
  const scenarioFile = join(dir, 'scenario.json');
  writeFileSync(bin, `#!${process.execPath}\n` + String.raw`
const { readFileSync } = require('node:fs');
const scenario = JSON.parse(readFileSync(${JSON.stringify(scenarioFile)}, 'utf8'));
readFileSync(0, 'utf8');
for (const frame of scenario.frames) console.log(JSON.stringify(frame));
`, { mode: 0o700 });

  const backend = createAgyBackend({ paths, pluginRoot: join(dir, 'plugin'), agyBin: bin });
  const baseCtx = runId => ({
    runId, turn: 1, prompt: 'audit', cwd, effectiveCwd: cwd, model: 'default', permission: 'read-only',
    settings: { platforms: { agy: { bin } } },
    onEvent() {}, onStatusLine() {}, async onUsage() {}, async onBackendSessionId() {}
  });

  // Case 1: unclosed mcp_agy-fast_fast_batch_search + SUCCESS with empty response
  writeFileSync(scenarioFile, JSON.stringify({
    frames: [
      { event: 'init', conversation_id: 'c1', init: { model: 'gemini-4-neon-high', tools: [], permission_mode: 'request-review' } },
      { event: 'step_update', step_update: { step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'mcp_agy-fast_fast_batch_search', tool_info: { name: 'mcp_agy-fast_fast_batch_search', parameters: {} } } },
      { event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: '' } }
    ]
  }));
  const r1 = await backend.execute(baseCtx('r_unclosed'));
  assert.equal(r1.status, 'failed');
  assert.equal(r1.errorCode, 'agy-incomplete-tools');
  assert.match(r1.errorMessage, /mcp_agy-fast_fast_batch_search/);

  // Case 2: empty SUCCESS without unclosed tools -> agy-empty-output
  writeFileSync(scenarioFile, JSON.stringify({
    frames: [
      { event: 'init', conversation_id: 'c2', init: { model: 'gemini-4-neon-high', tools: [], permission_mode: 'request-review' } },
      { event: 'result', result: { conversation_id: 'c2', status: 'SUCCESS', response: '   ' } }
    ]
  }));
  const r2 = await backend.execute(baseCtx('r_empty'));
  assert.equal(r2.status, 'failed');
  assert.equal(r2.errorCode, 'agy-empty-output');

  // Case 3: trailing DONE tool frame arriving after result with non-empty text still closes cleanly
  const emitted = [];
  writeFileSync(scenarioFile, JSON.stringify({
    frames: [
      { event: 'init', conversation_id: 'c3', init: { model: 'gemini-4-neon-high', tools: [], permission_mode: 'request-review' } },
      { event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: '/a.mjs' } } } },
      { event: 'result', result: { conversation_id: 'c3', status: 'SUCCESS', response: 'real answer' } },
      { event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', output: 'ok' } } }
    ]
  }));
  const r3 = await backend.execute({ ...baseCtx('r_ok'), onEvent: e => emitted.push(e) });
  assert.equal(r3.status, 'completed');
  assert.equal(r3.finalText, 'real answer');
  assert.ok(emitted.some(e => e.type === 'tool_call_update' && e.status === 'ok'));
});

test('Wave 1A-4: EventBus.flush({ strict: true }) waits past an in-flight non-draining timed flush until pendingFlush is empty', async () => {
  const written = [];
  let releaseFirstBatch;
  let calls = 0;
  const fakeDb = {
    async call(method, { items }) {
      assert.equal(method, 'upsertEventsBatch');
      calls += 1;
      if (calls === 1) {
        await new Promise(r => { releaseFirstBatch = r; });
      }
      written.push(...items.map(i => i.itemId));
      return { ok: true };
    }
  };

  const bus = new EventBus(fakeDb);
  bus.emit('r1', { itemId: 'text:1', type: 'text_delta', status: 'running', payload: { text: 'first' } });
  const timedFlush = bus.flush({ drainAll: false });
  // Queue a second streaming item while the non-draining timed flush is in flight
  bus.emit('r1', { itemId: 'text:2', type: 'text_delta', status: 'running', payload: { text: 'last' } });
  const strictFlush = bus.flush({ strict: true, drainAll: true });

  releaseFirstBatch();
  await Promise.all([timedFlush, strictFlush]);
  assert.equal(bus.pendingFlush.size, 0, 'strict flush must not resolve while pending items remain');
  assert.deepEqual(written, ['text:1', 'text:2']);
});

test('Wave 1A-5: createDaemonLogger writes redacted NDJSON and rotates within byte budget', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave1a-log-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'daemon.log');
  const logger = createDaemonLogger({ logPath, maxBytes: 16 * 1024, maxFiles: 2, buildId: 'abcd1234', getEpoch: () => 9 });
  logger.warn('secret_check', { msg: 'Authorization: Bearer sk-ant-secret1234567890123456' });
  const content = readFileSync(logPath, 'utf8');
  assert.ok(content.includes('"buildId":"abcd1234"'));
  assert.ok(content.includes('"epoch":9'));
  assert.equal(content.includes('sk-ant-secret1234567890123456'), false);

  for (let i = 0; i < 120; i++) {
    logger.info('bulk', { i, pad: 'x'.repeat(240) });
  }
  assert.ok(existsSync(`${logPath}.1`), 'log rotated once exceeding cap');
});

test('Wave 1A-6: Capability handshake advertises supportedMethods/backendHealth and rpc-store gates unsupported methods on old daemon', async () => {
  const router = new UiRpcRouter({
    orchestrator: {
      clearBackendCooldown: bk => ({ ok: true, cleared: true, backendHealth: { [bk]: { backend: bk, state: 'ok' } } }),
      getBackendHealth: () => ({ claude: { backend: 'claude', state: 'cooldown', resetLabel: '16:30' } })
    },
    buildStatusPayload: async () => ({
      ok: true,
      buildId: 'new12345',
      supportedMethods: [...SUPPORTED_UI_RPC_METHODS],
      backendHealth: { claude: { backend: 'claude', state: 'cooldown', resetLabel: '16:30' } }
    }),
    requestIdleRestart: async () => ({ ok: true, restarting: false, reason: 'busy' })
  });

  const statusReply = await router.invoke({ method: 'status.get', params: {} });
  assert.ok(statusReply.supportedMethods.includes('runs.steer'));
  assert.ok(statusReply.supportedMethods.includes('backend.clearCooldown'));
  assert.ok(statusReply.supportedMethods.includes('daemon.restartIfIdle'));

  const clearReply = await router.invoke({ method: 'backend.clearCooldown', params: { backend: 'claude' } });
  assert.equal(clearReply.cleared, true);

  const restartReply = await router.invoke({ method: 'daemon.restartIfIdle', params: {} });
  assert.equal(restartReply.reason, 'busy');

  // Old daemon omitting `supportedMethods` in status -> rpc-store gracefully disables runs.steer
  const oldStore = createRpcStore({
    transport: wire => {
      const { id, method } = JSON.parse(wire);
      if (method === 'status.get') oldStore.receive(id, { ok: true, buildId: 'e7104ed0', version: '7.13.0' });
    }
  });
  // Before handshake resolves, capability-gated methods fail closed (P1-04)
  assert.equal(oldStore.supportsMethod('runs.steer'), false);
  assert.equal(oldStore.supportsMethod('backend.clearCooldown'), false);
  await oldStore.loadStatus();
  assert.equal(oldStore.supportsMethod('runs.steer'), false);
  assert.equal(oldStore.supportsMethod('backend.clearCooldown'), false);
  assert.equal(oldStore.supportsMethod('sessions.list'), true);

  // New daemon advertising `supportedMethods` -> enabled
  const newStore = createRpcStore({
    transport: wire => {
      const { id, method } = JSON.parse(wire);
      if (method === 'status.get') newStore.receive(id, statusReply);
    }
  });
  await newStore.loadStatus();
  assert.equal(newStore.supportsMethod('runs.steer'), true);
  assert.equal(newStore.supportsMethod('backend.clearCooldown'), true);
});

test('Wave 1A-7: Claude guard SHA mismatch refuses spawn BEFORE creating runtime/runs directory', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave1a-claude-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = getDataPaths(join(dir, 'data'));
  const pluginRoot = join(dir, 'plugin');
  const distDir = join(pluginRoot, 'dist');
  const cwd = join(dir, 'ws');
  mkdirSync(distDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const guardPath = join(distDir, 'hook-guard.mjs');
  writeFileSync(guardPath, 'console.log("v1");\n');
  const fakeClaudeBin = join(dir, 'mock-claude');
  writeFileSync(fakeClaudeBin, '#!/bin/sh\nexit 0\n', { mode: 0o700 });

  const backend = createClaudeBackend({ paths, pluginRoot, claudeBin: fakeClaudeBin });
  // Mutate hook-guard.mjs after daemon pinned its SHA
  writeFileSync(guardPath, 'console.log("tampered");\n');

  await assert.rejects(
    () => backend.execute({
      runId: 'run_sha_leak_check',
      sessionId: 'claude_1',
      turn: 1,
      isResume: false,
      prompt: 'hi',
      cwd,
      effectiveCwd: cwd,
      model: 'claude-opus-5-5',
      permission: 'read-only',
      settings: { platforms: { claude: {} } },
      onEvent() {}, onStatusLine() {}, async onUsage() {}, async onProcessLaunched() {}, async onBackendSessionId() {}
    }),
    /SHA-256 changed/
  );
  assert.equal(existsSync(join(paths.runsRuntimeDir, 'run_sha_leak_check')), false, 'must not leak per-run runtime dir');
});

test('Wave 1A-8 (P1-09/P1-08): parseQuotaError handles Unix timestamps, <30s future clocks, UTC+13 rollover, and excludes 529+rate-limit combos', () => {
  const nowMs = Date.parse('2026-12-18T08:00:00Z'); // 16:00 Asia/Shanghai
  // Claude Unix timestamp 2h ahead
  const twoHoursSec = Math.floor((nowMs + 2 * 3600_000) / 1000);
  const unixRes = parseQuotaError('claude', `Claude AI usage limit reached|${twoHoursSec}`, { nowMs, localTimeZone: 'Asia/Shanghai' });
  assert.equal(unixRes.isQuota, true);
  assert.equal(unixRes.estimated, false);
  assert.equal(unixRes.resetAtMs, twoHoursSec * 1000);

  // 15 seconds in the future must NOT roll forward to tomorrow
  const almostNow = Date.parse('2026-12-18T08:29:45Z'); // 16:29:45 Asia/Shanghai
  const soonRes = parseQuotaError('claude', "You've hit your 5-hour limit · resets 4:30pm (Asia/Shanghai)", { nowMs: almostNow, localTimeZone: 'Asia/Shanghai' });
  assert.equal(soonRes.resetAtMs, Date.parse('2026-12-18T08:30:00Z'));
  assert.equal(soonRes.estimated, false);

  // UTC+13 Pacific/Auckland rollover (16:00 Shanghai = 21:00 Auckland -> 1am Auckland is +4h = 20:00 Shanghai)
  const nzRes = parseQuotaError('claude', "You've hit your 5-hour limit · resets 1am (Pacific/Auckland)", { nowMs, localTimeZone: 'Asia/Shanghai' });
  assert.equal(nzRes.isQuota, true);
  assert.equal(nzRes.estimated, false);
  assert.equal(nzRes.resetLabel, '20:00');

  // 529 overloaded mentioning rate limit must NOT trigger quota cooldown
  const combo = parseQuotaError('claude', ['API Error: 529 overloaded_error (rate limit retry later)'], { nowMs });
  assert.equal(combo.isQuota, false);
});

test('Wave 1A-9 (P1-11): two concurrent EventBus.flush({ strict: true }) callers both wait until batch 2 finishes writing', async () => {
  const written = [];
  let release1;
  let release2;
  let calls = 0;
  const fakeDb = {
    async call(_method, { items }) {
      calls += 1;
      if (calls === 1) await new Promise(r => { release1 = r; });
      if (calls === 2) await new Promise(r => { release2 = r; });
      written.push(...items.map(i => i.itemId));
      return { ok: true };
    }
  };
  const bus = new EventBus(fakeDb);
  bus.emit('r1', { itemId: 'one', type: 'text_delta', status: 'running', payload: { text: '1' } });
  const timed = bus.flush({ drainAll: false });
  bus.emit('r1', { itemId: 'two', type: 'text_delta', status: 'running', payload: { text: '2' } });

  let aDone = false;
  let bDone = false;
  const a = bus.flush({ strict: true }).then(() => { aDone = true; });
  const b = bus.flush({ strict: true }).then(() => { bDone = true; });

  release1();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(aDone, false, 'strict caller A must wait for batch 2');
  assert.equal(bDone, false, 'strict caller B must NOT return while batch 2 is flushing');
  release2();
  await Promise.all([timed, a, b]);
  assert.deepEqual(written, ['one', 'two']);
});

test('Wave 1A-10 (P1-10): AGY interim narration text + unclosed WAITING tool + empty response fails with agy-incomplete-tools, and foreign trailing frame is rejected', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave1a-agy-p10-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = getDataPaths(join(dir, 'data'));
  const cwd = join(dir, 'ws');
  mkdirSync(cwd, { recursive: true });
  const bin = join(dir, 'mock-agy');
  const scenarioFile = join(dir, 'scenario.json');
  writeFileSync(bin, `#!${process.execPath}\n` + String.raw`
const { readFileSync } = require('node:fs');
const scenario = JSON.parse(readFileSync(${JSON.stringify(scenarioFile)}, 'utf8'));
readFileSync(0, 'utf8');
for (const frame of scenario.frames) console.log(JSON.stringify(frame));
`, { mode: 0o700 });
  const backend = createAgyBackend({ paths, pluginRoot: join(dir, 'plugin'), agyBin: bin });
  const ctx = runId => ({
    runId, turn: 1, prompt: 'audit', cwd, effectiveCwd: cwd, model: 'default', permission: 'read-only',
    settings: { platforms: { agy: { bin } } },
    onEvent() {}, onStatusLine() {}, async onUsage() {}, async onBackendSessionId() {}
  });

  // Interim narration + WAITING tool + empty response -> MUST fail, never false completed
  writeFileSync(scenarioFile, JSON.stringify({
    frames: [
      { event: 'init', conversation_id: 'c_p10', init: { model: 'gemini-4-neon-high', tools: [], permission_mode: 'request-review' } },
      { event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '我先查一下' } },
      { event: 'step_update', step_update: { step_index: 2, state: 'WAITING', step_type: 'tool', tool_name: 'mcp_agy-fast_fast_batch_search', tool_info: { name: 'mcp_agy-fast_fast_batch_search', parameters: {} } } },
      { event: 'result', result: { conversation_id: 'c_p10', status: 'SUCCESS', response: '' } }
    ]
  }));
  const r = await backend.execute(ctx('r_interim'));
  assert.equal(r.status, 'failed');
  assert.equal(r.errorCode, 'agy-incomplete-tools');

  // Foreign conversation trailing DONE frame must fail conversation check
  writeFileSync(scenarioFile, JSON.stringify({
    frames: [
      { event: 'init', conversation_id: 'c_own', init: { model: 'gemini-4-neon-high', tools: [], permission_mode: 'request-review' } },
      { event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: {} } } },
      { event: 'result', result: { conversation_id: 'c_own', status: 'SUCCESS', response: 'ok' } },
      { event: 'step_update', step_update: { conversation_id: 'c_FOREIGN', step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', output: 'poison' } } }
    ]
  }));
  const rForeign = await backend.execute(ctx('r_foreign'));
  assert.equal(rForeign.status, 'failed');
  assert.equal(rForeign.errorCode, 'agy-conversation-mismatch');
});

test('Wave 1A-11 (P1-05): queued runs wait-blocked on slot observe new quota cooldown and older concurrent completion never wipes fresh cooldown', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave1a-p05-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = getDataPaths(join(dir, 'data'));
  const cwd = join(dir, 'ws');
  mkdirSync(cwd, { recursive: true });
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  t.after(() => db.close());
  const settingsStore = new SettingsStore(paths.settingsJson);
  settingsStore.update({ global: { maxConcurrent: 2 } }, 1);
  const eventBus = new EventBus(db);

  let releaseSlow;
  const executed = [];
  const fakeCodex = {
    name: 'codex',
    async execute(ctx) {
      executed.push(ctx.prompt);
      if (ctx.prompt === 'slow-earlier') {
        await new Promise(r => { releaseSlow = r; });
        return { status: 'completed', finalText: 'slow-done' };
      }
      if (ctx.prompt === 'hit-quota') {
        const msg = "You've hit your usage limit. try again in 30 minutes.";
        return { status: 'failed', finalText: '', errorCode: 'quota-exceeded', errorMessage: msg, quotaInfo: parseQuotaError('codex', msg) };
      }
      return { status: 'completed', finalText: 'should-not-run' };
    }
  };

  const orch = new Orchestrator({ db, eventBus, settingsStore, paths, backends: { codex: fakeCodex } });
  const slow = await orch.run({ backend: 'codex', cwd, prompt: 'slow-earlier', permission: 'read-only' });
  const hit = await orch.run({ backend: 'codex', cwd, prompt: 'hit-quota', permission: 'read-only' });
  // Queued behind maxConcurrent=2 while cooldown is not yet active
  const queued = await orch.run({ backend: 'codex', cwd, prompt: 'queued-third', permission: 'read-only' });

  await orch.runPromises.get(hit.runId);
  await orch.runPromises.get(queued.runId);
  assert.equal(executed.includes('queued-third'), false, 'queued run must not enter adapter.execute after cooldown armed');
  const qRow = await db.call('getRun', { runId: queued.runId });
  assert.equal(qRow.status, 'paused_quota');
  assert.equal(qRow.errorCode, 'backend-quota-cooldown');

  // Now earlier concurrent run completes -> MUST NOT wipe the newer cooldown!
  releaseSlow();
  await orch.runPromises.get(slow.runId);
  assert.equal(orch.getBackendHealth().codex.state, 'cooldown', 'older concurrent completion must not clear fresh cooldown');
});

test('Wave 1A-12 (P1-01/P1-03): busy() excludes self RPC/Web on manual restart and defers auto-upgrade when SSE console is connected', async () => {
  const { busy } = await import('../src/core/service-life.mjs');
  const selfRpc = Promise.resolve();
  const selfWeb = {};
  const baseDaemon = {
    stopping: false,
    backupInFlight: false,
    inFlightRpcs: new Set([selfRpc]),
    webRequests: new Set([selfWeb]),
    udsSockets: new Set(),
    sseClients: new Set(),
    eventBus: { waits: new Set() },
    hosts: { pending: new Set() },
    wakeupManager: { batches: new Map() },
    orchestrator: {
      admission: { pending: 0 },
      activeRuns: new Set(),
      runPromises: new Set(),
      startingSessionRuns: new Set(),
      startingSourceWriters: new Set(),
      isolatedSlots: new Set(),
      worktreeOpsInFlight: new Set(),
      followUpDrains: new Set(),
      activeApplyRepos: new Set(),
      slotWaiters: []
    }
  };
  // Without excluding self, admin mode treats self as busy
  assert.equal(busy(baseDaemon, { admin: true }), true);
  // Excluding self RPC and self Web allows manual restart when truly idle
  assert.equal(busy(baseDaemon, { admin: true, excludeRpc: selfRpc, excludeWeb: selfWeb }), false);
  // Another concurrent RPC still blocks restart
  baseDaemon.inFlightRpcs.add(Promise.resolve());
  assert.equal(busy(baseDaemon, { admin: true, excludeRpc: selfRpc, excludeWeb: selfWeb }), true);
  // Active standalone Web Console SSE blocks auto-upgrade (checkSse: true)
  baseDaemon.inFlightRpcs = new Set();
  baseDaemon.webRequests = new Set();
  baseDaemon.sseClients.add(() => {});
  assert.equal(busy(baseDaemon, { admin: true, checkSse: true }), true);
  assert.equal(busy(baseDaemon, { admin: true, checkSse: false }), false);
});

test('Wave 1A-13 (P1-02/P1-07): daemon auto-upgrade enforces service-label & loop-guard; bypassCooldown preserves cooldown on invalid resume', async () => {
  const { SubagentsDaemon } = await import('../src/core/daemon.mjs');
  const { BUILD_ID } = await import('../src/shared/release.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'agy-w1a-daemon-'));
  const paths = getDataPaths(dir);
  mkdirSync(paths.runtimeDir, { recursive: true });

  // 1) Missing service label -> refused cleanly without touching state
  const fakeDaemon = Object.create(SubagentsDaemon.prototype);
  Object.assign(fakeDaemon, {
    isOwner: true,
    stopping: false,
    draining: false,
    upgradeInFlight: false,
    standalone: false,
    paths,
    startedAtMs: Date.now() - 60_000,
    _readDiskBuildInfo: () => ({ diskBuildId: 'next-build-1', diskVersion: '9.9.9', buildDrift: true })
  });
  const noLabelRes = await fakeDaemon._maybeAutoUpgradeOnIdle();
  assert.equal(noLabelRes.ok, false);
  assert.equal(noLabelRes.reason, 'no-service-label');

  // 2) Loop guard blocks repeated auto-upgrade to the same target within 10 minutes
  fakeDaemon.standalone = true;
  fakeDaemon._canRestartService = () => 'local.agy-subagents.test';
  writeFileSync(
    join(paths.runtimeDir, 'last-upgrade-attempt.json'),
    JSON.stringify({ fromBuildId: BUILD_ID, toBuildId: 'next-build-1', ts: Date.now() - 60_000 })
  );
  const loopRes = await fakeDaemon._maybeAutoUpgradeOnIdle();
  assert.equal(loopRes.ok, false);
  assert.equal(loopRes.reason, 'upgrade-loop-guard');

  // 3) bypassCooldown MUST NOT wipe cooldown when validation fails (e.g. missing backendSessionId on resume)
  const dbDir = realpathSync(mkdtempSync(join(tmpdir(), 'agy-w1a-bypass-')));
  const dbPaths = getDataPaths(join(dbDir, 'data'));
  const cwd = join(dbDir, 'repo');
  mkdirSync(cwd, { recursive: true });
  const settingsStore = new SettingsStore(dbPaths.settingsJson);
  const db = new DbClient({ dbPath: dbPaths.stateDb, backupsDir: dbPaths.backupsDir, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  try {
    const eventBus = new EventBus(db);
    const fakeCodex = {
      name: 'codex',
      async execute() {
        const msg = "You've hit your usage limit. try again in 30 minutes.";
        return { status: 'failed', finalText: '', errorCode: 'quota-exceeded', errorMessage: msg, quotaInfo: parseQuotaError('codex', msg) };
      }
    };
    const orch = new Orchestrator({ db, eventBus, settingsStore, paths: dbPaths, backends: { codex: fakeCodex } });
    const first = await orch.run({ backend: 'codex', cwd, prompt: 'turn 1', permission: 'read-only' });
    await orch.runPromises.get(first.runId);
    assert.equal(orch.getBackendHealth().codex.state, 'cooldown');
    await assert.rejects(
      () => orch.run({ sessionId: first.sessionId, prompt: '继续', bypassCooldown: true }),
      /no recorded backend session ID/
    );
    assert.equal(orch.getBackendHealth().codex.state, 'cooldown', 'failed validation must preserve active cooldown');
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dbDir, { recursive: true, force: true });
  }
});

test('Wave 1A-14 (P1-04): rpc-store fails closed before handshake and refreshes status on failed run push', async () => {
  const { createRpcStore } = await import('../src/ui/native/rpc-store.mjs');
  let statusCalls = 0;
  let store;
  const transport = raw => {
    const req = JSON.parse(raw);
    if (req.method === 'status.get') {
      statusCalls += 1;
      queueMicrotask(() => {
        store.receive(req.id, {
          supportedMethods: ['status.get', 'runs.steer', 'backend.clearCooldown'],
          backendHealth: statusCalls >= 2 ? { codex: { state: 'cooldown', resetLabel: '12:00' } } : {}
        });
      });
    } else if (req.method === 'runs.prompt') {
      queueMicrotask(() => {
        store.receive(req.id, { runId: req.params.runId, prompt: 'old summary', truncated: false, totalChars: 11, legacy: true });
      });
    }
  };
  store = createRpcStore({ actionNonce: 'nonce-1', transport });
  assert.equal(store.supportsMethod('runs.steer'), false, 'must fail closed before handshake');
  assert.equal(store.supportsMethod('backend.clearCooldown'), false);
  await store.loadStatus();
  assert.equal(store.supportsMethod('runs.steer'), true);
  assert.equal(store.supportsMethod('daemon.restartIfIdle'), false);
  const legacyPrompt = await store.loadRunPrompt('run_legacy_1');
  assert.equal(legacyPrompt.legacy, true, 'loadRunPrompt must preserve legacy flag from daemon');
  // Failed run push should trigger background status refresh so quota cooldown banner updates live
  store.handlePush({ kind: 'run_status', runId: 'run_x', sessionId: 'codex_x', status: 'failed' });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(statusCalls, 2);
  assert.equal(store.state.status?.backendHealth?.codex?.state, 'cooldown');
  store.dispose();
});

test('Wave 1A-15 (P1-08/P1-09/Redaction): HTTP 429, insufficient_quota, candidate priority, >24h resets, and secret redaction', () => {
  const nowMs = Date.parse('2026-12-18T08:00:00Z');

  // Standard 429 & insufficient_quota across backends
  assert.equal(parseQuotaError('agy', 'HTTP 429 Too Many Requests', { nowMs }).isQuota, true);
  assert.equal(parseQuotaError('claude', 'HTTP 429 Too Many Requests', { nowMs }).isQuota, true);
  assert.equal(parseQuotaError('codex', 'insufficient_quota: You exceeded your current quota', { nowMs }).isQuota, true);

  // P1-6: arbitrary numbers in file paths or retry durations must NOT false-trigger 429/529
  for (const bk of ['claude', 'codex', 'agy']) {
    assert.equal(parseQuotaError(bk, 'invalid config at /tmp/a.toml:429:3', { nowMs }).isQuota, false, `${bk} must ignore :429: path line number`);
    const retry529 = parseQuotaError(bk, 'HTTP 429 Too Many Requests, retry in 529 seconds', { nowMs });
    assert.equal(retry529.isQuota, true, `${bk} must not let "529 seconds" suppress HTTP 429`);
    assert.equal(retry529.estimated, false);
    assert.equal(retry529.resetAtMs, nowMs + 529_000);
    assert.equal(parseQuotaError(bk, 'HTTP 529 overloaded_error rate limit', { nowMs }).isQuota, false);
  }

  // Per-candidate evaluation: final quota error wins over stale 529; single 529+rate-limit string stays excluded
  assert.equal(parseQuotaError('codex', ['Usage limit reached', '529 overloaded_error'], { nowMs }).isQuota, true);
  assert.equal(parseQuotaError('codex', ['invalid request'], { nowMs }).isQuota, false);
  assert.equal(parseQuotaError('claude', '529 overloaded_error (rate limit retry later)', { nowMs }).isQuota, false);

  // >24h explicit reset (48h Unix epoch & "in 2 days") is NOT truncated to 15m estimate
  const ts48h = Math.floor((nowMs + 48 * 3_600_000) / 1000);
  const unix48 = parseQuotaError('claude', `Claude AI usage limit reached|${ts48h}`, { nowMs, localTimeZone: 'Asia/Shanghai' });
  assert.equal(unix48.isQuota, true);
  assert.equal(unix48.estimated, false);
  assert.equal(unix48.resetAtMs, ts48h * 1000);
  assert.equal(unix48.resetLabel, '12/20 16:00');

  const rel2d = parseQuotaError('codex', "You've hit your usage limit. try again in 2 days.", { nowMs, localTimeZone: 'Asia/Shanghai' });
  assert.equal(rel2d.estimated, false);
  assert.equal(rel2d.resetAtMs, nowMs + 48 * 3_600_000);

  // Redaction: secrets redacted in message & raw reason omitted from public QuotaGuard snapshot
  const secretErr = 'usage limit reached\nAuthorization: Bearer sk-ant-api03-secretvalue1234567890abcdef';
  const parsed = parseQuotaError('claude', secretErr, { nowMs });
  assert.equal(parsed.isQuota, true);
  assert.doesNotMatch(parsed.message, /secretvalue1234567890/);
  const guard = new QuotaGuard({ localTimeZone: 'Asia/Shanghai' });
  guard.recordHit('claude', parsed, { runId: 'r1', sessionId: 's1', nowMs });
  const snap = guard.getSnapshot(['claude'], nowMs);
  assert.equal(snap.claude.state, 'cooldown');
  assert.equal('reason' in snap.claude, false, 'public health snapshot must omit raw reason');
  assert.doesNotMatch(JSON.stringify(snap), /secretvalue1234567890/);
});

test('Wave 1A-16 (P1-02/P1-04): helper spawn EAGAIN keeps daemon alive & reconnect invalidates old capabilities', async () => {
  const { EventEmitter } = await import('node:events');
  const dir = mkdtempSync(join(tmpdir(), 'agy-w1a-p02-'));
  const paths = getDataPaths(dir);
  mkdirSync(paths.runtimeDir, { recursive: true });
  try {
    let stopCalled = false;
    const fakeDaemon = Object.create(SubagentsDaemon.prototype);
    Object.assign(fakeDaemon, {
      isOwner: true,
      stopping: false,
      draining: false,
      upgradeInFlight: false,
      standalone: true,
      paths,
      startedAtMs: Date.now() - 60_000,
      inFlightRpcs: new Set(),
      webRequests: new Set(),
      udsSockets: new Set(),
      sseClients: new Set(),
      eventBus: { waits: new Set() },
      hosts: { pending: new Set() },
      wakeupManager: { batches: new Map() },
      db: { call: async () => 0 },
      orchestrator: {
        stopping: false,
        admission: { pending: 0 },
        activeRuns: new Set(),
        runPromises: new Set(),
        startingSessionRuns: new Set(),
        startingSourceWriters: new Set(),
        isolatedSlots: new Set(),
        worktreeOpsInFlight: new Set(),
        followUpDrains: new Set(),
        activeApplyRepos: new Set(),
        slotWaiters: []
      },
      _canRestartService: () => 'local.agy-subagents.test',
      _readDiskBuildInfo: () => ({ diskBuildId: 'next-build-eagain', diskVersion: '9.9.9', buildDrift: true }),
      _spawnUpgradeHelper: () => {
        const ee = new EventEmitter();
        ee.unref = () => {};
        queueMicrotask(() => ee.emit('error', Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' })));
        return ee;
      },
      stop: async () => { stopCalled = true; }
    });
    const res = await fakeDaemon._maybeAutoUpgradeOnIdle({ manual: true });
    assert.equal(res.ok, false);
    assert.equal(res.restarting, false);
    assert.equal(res.reason, 'helper-spawn-failed');
    assert.equal(stopCalled, false, 'daemon must not stop when helper spawn fails');
    assert.equal(fakeDaemon.draining, false, 'draining must roll back when helper spawn fails');
    assert.equal(fakeDaemon.orchestrator.stopping, false, 'orchestrator.stopping must roll back');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // P1-04: reconnect invalidates old daemon capabilities immediately and stays fail-closed if handshake fails
  let mode = 'new';
  let store;
  const transport = raw => {
    const req = JSON.parse(raw);
    if (req.method === 'status.get') {
      queueMicrotask(() => {
        if (mode === 'new') {
          store.receive(req.id, { supportedMethods: ['status.get', 'runs.steer', 'backend.clearCooldown', 'daemon.restartIfIdle'] });
        } else {
          store.receive(req.id, { error: 'Unsupported RPC method: status.get', code: 'method-not-found' });
        }
      });
    }
  };
  store = createRpcStore({ actionNonce: 'gen-1', transport });
  await store.loadStatus();
  assert.equal(store.supportsMethod('runs.steer'), true);
  assert.equal(store.supportsMethod('backend.clearCooldown'), true);

  mode = 'old-failing';
  try {
    store.reconnect('gen-2');
    // Stale-while-revalidate marks capabilitiesRevalidating until the new handshake succeeds
    assert.equal(store.state.capabilitiesRevalidating, true);
    await new Promise(r => setTimeout(r, 20));
    // Remains revalidating when old daemon rejects status.get
    assert.equal(store.state.capabilitiesRevalidating, true);
  } finally {
    store.dispose();
  }
});

test('Wave 1A-17 (P1-05): DB-await race before adapter.execute stays blocked and failed fork/acceptRun preserves cooldown', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave1a-p05-race-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = getDataPaths(join(dir, 'data'));
  const cwd = join(dir, 'ws');
  mkdirSync(cwd, { recursive: true });
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  t.after(() => db.close());
  const settingsStore = new SettingsStore(paths.settingsJson);
  const eventBus = new EventBus(db);

  // Inject a controlled delay on recordProcessLaunch for run B so a fresh cooldown arrives mid-launch
  const origCall = db.call.bind(db);
  let releaseLaunchB;
  let bEnteredLaunch;
  const bInLaunchPromise = new Promise(r => { bEnteredLaunch = r; });
  let launchCount = 0;
  db.call = async (method, params) => {
    if (method === 'recordProcessLaunch' && params?.pid === null) {
      launchCount += 1;
      if (launchCount === 1) {
        bEnteredLaunch();
        await new Promise(r => { releaseLaunchB = r; });
      }
    }
    return origCall(method, params);
  };

  const executed = [];
  const fakeCodex = {
    name: 'codex',
    async execute(ctx) {
      executed.push(ctx.prompt);
      return { status: 'completed', finalText: 'done' };
    }
  };
  const orch = new Orchestrator({ db, eventBus, settingsStore, paths, backends: { codex: fakeCodex } });
  const runB = await orch.run({ backend: 'codex', cwd, prompt: 'race-task', permission: 'read-only' });
  await bInLaunchPromise;
  // Fresh cooldown lands while run B is awaiting recordProcessLaunch
  orch.quotaGuard.recordHit('codex', parseQuotaError('codex', "You've hit your usage limit. try again in 30 minutes."));
  releaseLaunchB();
  await orch.runPromises.get(runB.runId);
  assert.equal(executed.includes('race-task'), false, 'run must not enter adapter.execute after cooldown hit during recordProcessLaunch');
  const bRow = await origCall('getRun', { runId: runB.runId });
  assert.equal(bRow.status, 'paused_quota');
  assert.equal(bRow.errorCode, 'backend-quota-cooldown');

  // Failed fork validation (missing backendSessionId) MUST NOT wipe active cooldown even with bypassCooldown: true
  await assert.rejects(
    () => orch.fork({ sessionId: runB.sessionId, prompt: 'fork attempt', bypassCooldown: true }),
    err => err.code === 'missing-backend-session-id'
  );
  assert.equal(orch.getBackendHealth().codex.state, 'cooldown', 'failed fork must preserve cooldown');

  // Failed acceptRun (simulated DB failure) MUST NOT wipe active cooldown even with bypassCooldown: true
  const prevCall = db.call;
  db.call = async (method, params) => {
    if (method === 'acceptRun') throw Object.assign(new Error('simulated accept reject'), { code: 'simulated-reject' });
    return prevCall(method, params);
  };
  await assert.rejects(
    () => orch.run({ backend: 'codex', cwd, prompt: 'fail-accept', permission: 'read-only', bypassCooldown: true }),
    err => err.code === 'simulated-reject'
  );
  db.call = prevCall;
  assert.equal(orch.getBackendHealth().codex.state, 'cooldown', 'rejected acceptRun must preserve cooldown');
});

test('Wave 1A-18 (P1-07A/B/C/D): real Workspace button click -> UiRpcRouter -> Orchestrator preserves hostKind, intact prompt, queued Turn-N & embedded guard', async t => {
  const { createUiKit } = await import('../src/ui/native/bindings.mjs');
  const { createSharedWidgets } = await import('../src/ui/native/shared.mjs');
  const { createWorkspaceView } = await import('../src/ui/native/components/workspace.mjs');

  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave1a-p07-e2e-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = getDataPaths(join(dir, 'data'));
  const cwd = join(dir, 'repo');
  mkdirSync(cwd, { recursive: true });
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  t.after(() => db.close());
  const settingsStore = new SettingsStore(paths.settingsJson);
  const eventBus = new EventBus(db);

  const dispatched = [];
  let failMode = 'quota';
  const makeFakeBackend = name => ({
    name,
    async execute(ctx) {
      dispatched.push({
        backend: name,
        prompt: ctx.prompt,
        isResume: ctx.isResume,
        isFork: Boolean(ctx.isFork),
        forkFromBackendSessionId: ctx.forkFromBackendSessionId || '',
        sessionId: ctx.sessionId,
        ephemeral: ctx.ephemeral,
        oneShot: ctx.oneShot,
        images: ctx.images || []
      });
      if (failMode === 'quota-after-init') {
        if (ctx.onBackendSessionId && !ctx.ephemeral) {
          await ctx.onBackendSessionId(ctx.backendSessionId || `${name}_native_init_${dispatched.length}`, name);
        }
        const msg = "You've hit your usage limit. try again in 30 minutes.";
        return { status: 'failed', finalText: '', errorCode: 'quota-exceeded', errorMessage: msg, quotaInfo: parseQuotaError(name, msg) };
      }
      if (failMode === 'quota-ephemeral-429') {
        const msg = 'HTTP 429 Too Many Requests';
        return { status: 'failed', finalText: msg, errorCode: 'quota-exceeded', errorMessage: msg, quotaInfo: parseQuotaError(name, msg) };
      }
      if (failMode === 'quota') {
        const msg = "You've hit your usage limit. try again in 30 minutes.";
        return { status: 'failed', finalText: '', errorCode: 'quota-exceeded', errorMessage: msg, quotaInfo: parseQuotaError(name, msg) };
      }
      if (ctx.onBackendSessionId && !ctx.ephemeral) {
        await ctx.onBackendSessionId(ctx.backendSessionId || `${name}_native_${dispatched.length}`, name);
      }
      return { status: 'completed', finalText: 'ok' };
    }
  });
  const orch = new Orchestrator({
    db, eventBus, settingsStore, paths,
    backends: { codex: makeFakeBackend('codex'), claude: makeFakeBackend('claude') }
  });
  const router = new UiRpcRouter({ orchestrator: orch, settingsStore });

  const makeHarness = ({ session, runs, storeOverrides = {}, adapter = {} }) => {
    const states = [];
    const refs = [];
    let si = 0; let ri = 0;
    const R = {
      Fragment: Symbol.for('react.fragment'),
      createElement(type, props, ...children) {
        const flat = children.length <= 1 ? children[0] : children;
        return { type, props: { ...(props || {}), ...(flat !== undefined ? { children: flat } : {}) } };
      },
      useState(init) {
        const idx = si++;
        if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
        return [states[idx], v => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
      },
      useRef(init) { const idx = ri++; if (!(idx in refs)) refs[idx] = { current: init }; return refs[idx]; },
      useMemo: fn => fn(),
      useCallback: fn => fn,
      useEffect() {},
      useLayoutEffect() {},
      useSyncExternalStore: (_sub, getSnap) => getSnap()
    };
    const render = (fn, props = {}) => { si = 0; ri = 0; return fn(props); };
    const findAll = (node, pred, out = []) => {
      if (!node || typeof node !== 'object') return out;
      if (Array.isArray(node)) { for (const x of node) findAll(x, pred, out); return out; }
      if (pred(node)) out.push(node);
      if (node.props && 'children' in node.props) findAll(node.props.children, pred, out);
      return out;
    };
    const UI = createUiKit({ React: R });
    const Widgets = createSharedWidgets(UI);
    const detail = { session, runs, latestRunEvents: [] };
    const store = {
      state: {
        sessions: [session],
        details: new Map([[session.sessionId, detail]]),
        runEvents: new Map(runs.map(r => [r.runId, []])),
        queuedBySession: new Map(),
        settings: settingsStore.get(),
        status: { supportedMethods: [...SUPPORTED_UI_RPC_METHODS], backendHealth: orch.getBackendHealth() }
      },
      subscribe: () => () => {},
      subscribeSlices: () => () => {},
      getSliceVersion: () => '0',
      getRevision: () => 0,
      emit() {},
      supportsMethod: m => SUPPORTED_UI_RPC_METHODS.includes(m),
      canEnqueueFollowUp: () => true,
      request: (method, params) => router.invoke({ method, params }),
      loadRunPrompt: runId => router.invoke({ method: 'runs.prompt', params: { runId } }),
      loadStatus: async () => ({ supportedMethods: [...SUPPORTED_UI_RPC_METHODS], backendHealth: orch.getBackendHealth() }),
      refreshSessions: async () => ({}),
      loadSessionDetail: async () => detail,
      loadRunEvents: async () => [],
      ...storeOverrides
    };
    const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter: { currentConversationId: () => '', ...adapter } });
    const tree = render(SubagentWorkspaceView, { mode: 'docked', initialSessionId: session.sessionId, sessionId: session.sessionId });
    return { tree, findAll, store, render: () => render(SubagentWorkspaceView, { mode: 'docked', initialSessionId: session.sessionId, sessionId: session.sessionId }) };
  };

  // 1) P1-07A: Turn-1 quota hit across codex, claude, workbench, antigravity preserves exact hostKind & execution config
  for (const hostKind of ['codex', 'claude', 'workbench', 'antigravity']) {
    failMode = 'quota';
    const created = await router.invoke({
      method: 'runs.start',
      params: {
        backend: 'codex',
        cwd,
        prompt: `original-task-for-${hostKind}`,
        permission: 'read-only',
        ephemeral: true,
        oneShot: true,
        hostKind,
        conversationId: hostKind === 'antigravity' ? 'conv-agy-1' : '',
        bypassCooldown: true
      }
    });
    await orch.runPromises.get(created.runId);
    const detail = await router.invoke({ method: 'sessions.detail', params: { sessionId: created.sessionId } });
    assert.equal(detail.session.hostKind, hostKind);

    failMode = 'ok';
    const h = makeHarness({ session: detail.session, runs: detail.runs });
    const btn = h.findAll(h.tree, n => n.props?.['data-testid'] === 'agysub-quota-resume')[0];
    assert.ok(btn, `resume button rendered for ${hostKind}`);
    const prevDispatched = dispatched.length;
    btn.props.onClick();
    for (let i = 0; i < 40 && dispatched.length === prevDispatched; i++) await new Promise(r => setTimeout(r, 10));
    await Promise.all([...orch.runPromises.values()]);
    assert.equal(dispatched.length, prevDispatched + 1, `re-dispatch must fire for ${hostKind}`);
    const latestDispatched = dispatched.at(-1);
    assert.equal(latestDispatched.prompt, `original-task-for-${hostKind}`);
    assert.equal(latestDispatched.ephemeral, true);
    assert.equal(latestDispatched.oneShot, true);
    const reDetail = await router.invoke({ method: 'sessions.detail', params: { sessionId: latestDispatched.sessionId } });
    assert.equal(reDetail.session.hostKind, hostKind, `re-dispatched session must keep hostKind=${hostKind}`);
    if (hostKind === 'antigravity') assert.equal(reDetail.session.conversationId, 'conv-agy-1');
  }

  // 2) P1-07B: Truncated prompt or hasImages refuses auto re-dispatch and preserves cooldown
  failMode = 'quota';
  const truncRun = await router.invoke({
    method: 'runs.start',
    params: { backend: 'codex', cwd, prompt: 'long-task', permission: 'read-only', hostKind: 'codex', bypassCooldown: true }
  });
  await orch.runPromises.get(truncRun.runId);
  const truncDetail = await router.invoke({ method: 'sessions.detail', params: { sessionId: truncRun.sessionId } });
  const beforeCount = dispatched.length;
  const hTrunc = makeHarness({
    session: truncDetail.session,
    runs: truncDetail.runs,
    storeOverrides: { loadRunPrompt: async () => ({ prompt: 'prefix...', truncated: true, totalChars: 70000 }) }
  });
  hTrunc.findAll(hTrunc.tree, n => n.props?.['data-testid'] === 'agysub-quota-resume')[0].props.onClick();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(dispatched.length, beforeCount, 'truncated prompt must NOT auto re-dispatch');
  assert.equal(orch.getBackendHealth().codex.state, 'cooldown', 'refused truncated re-dispatch preserves cooldown');

  const hImg = makeHarness({
    session: { ...truncDetail.session, startFingerprint: { ...truncDetail.session.startFingerprint, hasImages: true } },
    runs: truncDetail.runs
  });
  hImg.findAll(hImg.tree, n => n.props?.['data-testid'] === 'agysub-quota-resume')[0].props.onClick();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(dispatched.length, beforeCount, 'session with original images must NOT auto re-dispatch silently');

  // 3) P1-07C: Existing Codex session whose Turn-2 was blocked by backend-quota-cooldown replays exact Turn-2 prompt (NOT "继续")
  orch.clearBackendCooldown('codex');
  failMode = 'ok';
  const etab = await orch.run({ backend: 'codex', cwd, prompt: 'turn-1-establish', permission: 'read-only' });
  await orch.runPromises.get(etab.runId);
  // Simulate Turn-2 recorded with backend-quota-cooldown in SQLite
  const establishedDetail = await router.invoke({ method: 'sessions.detail', params: { sessionId: etab.sessionId } });
  orch.quotaGuard.recordHit('codex', parseQuotaError('codex', "You've hit your usage limit. try again in 30 minutes."));
  await db.call('acceptRun', {
    session: establishedDetail.session,
    run: {
      runId: 'run_blocked_t2',
      turn: 2,
      status: 'queued',
      promptSummary: 'exact-turn-2-instruction',
      promptFull: 'exact-turn-2-instruction-full',
      permission: 'read-only'
    },
    isResume: true
  });
  await db.call('finalizeRun', {
    runId: 'run_blocked_t2',
    sessionId: etab.sessionId,
    status: 'failed',
    errorCode: 'backend-quota-cooldown',
    errorMessage: 'codex 已进入限额冷却'
  });
  const blockedDetail = await router.invoke({ method: 'sessions.detail', params: { sessionId: etab.sessionId } });
  const hT2 = makeHarness({
    session: blockedDetail.session,
    runs: blockedDetail.runs,
    storeOverrides: { loadRunPrompt: async () => ({ prompt: 'exact-turn-2-instruction-full', truncated: false }) }
  });
  const beforeT2 = dispatched.length;
  hT2.findAll(hT2.tree, n => n.props?.['data-testid'] === 'agysub-quota-resume')[0].props.onClick();
  for (let i = 0; i < 40 && dispatched.length === beforeT2; i++) await new Promise(r => setTimeout(r, 10));
  await Promise.all([...orch.runPromises.values()]);
  assert.equal(dispatched.length, beforeT2 + 1);
  const replayedT2 = dispatched.at(-1);
  assert.equal(replayedT2.sessionId, etab.sessionId);
  assert.equal(replayedT2.isResume, true);
  assert.equal(replayedT2.prompt, 'exact-turn-2-instruction-full', 'must replay blocked Turn-2 prompt instead of 继续');

  // 4) P1-1: Claude Turn-1 pre-init quota keeps backendSessionId empty -> fresh re-dispatch;
  //    Claude Turn-1 post-init quota (with usage/tool side effects, empty finalText) -> resumes existing session;
  //    Claude ephemeral Turn-1 quota with 429 finalText -> fresh re-dispatch preserving ephemeral: true.
  failMode = 'quota';
  const claudeT1 = await router.invoke({
    method: 'runs.start',
    params: { backend: 'claude', cwd, prompt: 'claude-turn-1-task', permission: 'read-only', hostKind: 'claude', bypassCooldown: true }
  });
  await orch.runPromises.get(claudeT1.runId);
  const claudeDetail = await router.invoke({ method: 'sessions.detail', params: { sessionId: claudeT1.sessionId } });
  assert.equal(claudeDetail.session.backendSessionId, '', 'Claude Turn 1 before system.init must keep persisted backendSessionId empty');
  failMode = 'ok';
  const hClaude = makeHarness({ session: claudeDetail.session, runs: claudeDetail.runs });
  const claudeBtn = hClaude.findAll(hClaude.tree, n => n.props?.['data-testid'] === 'agysub-quota-resume')[0];
  const beforeClaude = dispatched.length;
  claudeBtn.props.onClick();
  for (let i = 0; i < 40 && dispatched.length === beforeClaude; i++) await new Promise(r => setTimeout(r, 10));
  await Promise.all([...orch.runPromises.values()]);
  assert.equal(dispatched.length, beforeClaude + 1);
  const claudeReplay = dispatched.at(-1);
  assert.notEqual(claudeReplay.sessionId, claudeT1.sessionId, 'unestablished Claude Turn 1 must re-dispatch fresh session');
  assert.equal(claudeReplay.isResume, false);
  assert.equal(claudeReplay.prompt, 'claude-turn-1-task');

  // 4b) Claude Turn 1 established after system.init with side effects & empty finalText -> MUST resume existing session
  failMode = 'quota-after-init';
  const claudePostInit = await router.invoke({
    method: 'runs.start',
    params: { backend: 'claude', cwd, prompt: 'claude-side-effect-task', permission: 'read-only', hostKind: 'claude', bypassCooldown: true }
  });
  await orch.runPromises.get(claudePostInit.runId);
  const claudePostDetail = await router.invoke({ method: 'sessions.detail', params: { sessionId: claudePostInit.sessionId } });
  assert.ok(claudePostDetail.session.backendSessionId, 'Claude post-init persists verified backendSessionId');
  failMode = 'ok';
  const hClaudePost = makeHarness({
    session: claudePostDetail.session,
    runs: [{ ...claudePostDetail.runs[0], toolCount: 1, usage: { inputTokens: 800, outputTokens: 0, cacheReadTokens: 0 } }]
  });
  const beforePost = dispatched.length;
  hClaudePost.findAll(hClaudePost.tree, n => n.props?.['data-testid'] === 'agysub-quota-resume')[0].props.onClick();
  for (let i = 0; i < 40 && dispatched.length === beforePost; i++) await new Promise(r => setTimeout(r, 10));
  await Promise.all([...orch.runPromises.values()]);
  assert.equal(dispatched.length, beforePost + 1);
  assert.equal(dispatched.at(-1).sessionId, claudePostInit.sessionId, 'established Claude session must resume, never duplicate side effects');
  assert.equal(dispatched.at(-1).isResume, true);

  // 4c) Claude ephemeral Turn 1 with HTTP 429 in finalText -> MUST NOT resume, re-dispatches fresh with ephemeral=true
  failMode = 'quota-ephemeral-429';
  const claudeEph = await router.invoke({
    method: 'runs.start',
    params: { backend: 'claude', cwd, prompt: 'claude-ephemeral-task', permission: 'read-only', ephemeral: true, hostKind: 'claude', bypassCooldown: true }
  });
  await orch.runPromises.get(claudeEph.runId);
  const claudeEphDetail = await router.invoke({ method: 'sessions.detail', params: { sessionId: claudeEph.sessionId } });
  assert.equal(claudeEphDetail.session.backendSessionId, '', 'ephemeral Claude must never persist backendSessionId');
  failMode = 'ok';
  const hClaudeEph = makeHarness({ session: claudeEphDetail.session, runs: claudeEphDetail.runs });
  const beforeEph = dispatched.length;
  hClaudeEph.findAll(hClaudeEph.tree, n => n.props?.['data-testid'] === 'agysub-quota-resume')[0].props.onClick();
  for (let i = 0; i < 40 && dispatched.length === beforeEph; i++) await new Promise(r => setTimeout(r, 10));
  await Promise.all([...orch.runPromises.values()]);
  assert.equal(dispatched.length, beforeEph + 1);
  assert.notEqual(dispatched.at(-1).sessionId, claudeEph.sessionId);
  assert.equal(dispatched.at(-1).isResume, false);
  assert.equal(dispatched.at(-1).ephemeral, true);

  // 5) P1-2: Turn-N with images blocked pre-start refuses silent image-dropping retry and preserves cooldown
  orch.quotaGuard.recordHit('codex', parseQuotaError('codex', "You've hit your usage limit. try again in 30 minutes."));
  const blockedImgRun = {
    runId: 'run_blocked_t2_img',
    turn: 2,
    status: 'failed',
    errorCode: 'backend-quota-cooldown',
    permission: 'read-only',
    hasImages: true,
    promptSummary: 'review the attached image'
  };
  const beforeImgT2 = dispatched.length;
  const hT2Img = makeHarness({
    session: establishedDetail.session,
    runs: [...establishedDetail.runs, blockedImgRun],
    storeOverrides: { loadRunPrompt: async () => ({ prompt: 'review the attached image', truncated: false, legacy: false }) }
  });
  hT2Img.findAll(hT2Img.tree, n => n.props?.['data-testid'] === 'agysub-quota-resume')[0].props.onClick();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(dispatched.length, beforeImgT2, 'Turn-N with images blocked pre-start must NOT retry without images');
  assert.equal(orch.getBackendHealth().codex.state, 'cooldown');

  // 6) P1-3: Fork Turn-1 failed before backend established session replays via runs.fork preserving parent context
  orch.clearBackendCooldown('codex');
  failMode = 'quota';
  const forked = await router.invoke({
    method: 'runs.fork',
    params: { sessionId: etab.sessionId, prompt: 'continue from parent plan', bypassCooldown: true }
  });
  await orch.runPromises.get(forked.runId);
  const forkDetail = await router.invoke({ method: 'sessions.detail', params: { sessionId: forked.sessionId } });
  assert.equal(forkDetail.session.startFingerprint.forkedFrom, etab.sessionId);
  failMode = 'ok';
  const hFork = makeHarness({ session: forkDetail.session, runs: forkDetail.runs });
  const beforeFork = dispatched.length;
  hFork.findAll(hFork.tree, n => n.props?.['data-testid'] === 'agysub-quota-resume')[0].props.onClick();
  for (let i = 0; i < 40 && dispatched.length === beforeFork; i++) await new Promise(r => setTimeout(r, 10));
  await Promise.all([...orch.runPromises.values()]);
  assert.equal(dispatched.length, beforeFork + 1);
  assert.equal(dispatched.at(-1).isFork, true, 'unestablished fork Turn 1 must replay via runs.fork');
  assert.equal(dispatched.at(-1).forkFromBackendSessionId, establishedDetail.session.backendSessionId);
  assert.equal(dispatched.at(-1).prompt, 'continue from parent plan');

  // 7) P1-4: Legacy 500-char prompt summary refused AND completed unrelated session hides retry button during cooldown
  orch.quotaGuard.recordHit('codex', parseQuotaError('codex', "You've hit your usage limit. try again in 30 minutes."), { runId: 'r_old_a' });
  const beforeLegacy = dispatched.length;
  const hLegacy = makeHarness({
    session: truncDetail.session,
    runs: truncDetail.runs,
    storeOverrides: { loadRunPrompt: async () => ({ prompt: 'legacy 500 chars', truncated: false, legacy: true }) }
  });
  hLegacy.findAll(hLegacy.tree, n => n.props?.['data-testid'] === 'agysub-quota-resume')[0].props.onClick();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(dispatched.length, beforeLegacy, 'legacy 500-char summary must NOT auto re-dispatch');

  const hCompletedOther = makeHarness({
    session: establishedDetail.session,
    runs: establishedDetail.runs // completed run, NOT quota-failed
  });
  assert.equal(hCompletedOther.findAll(hCompletedOther.tree, n => ['agysub-quota-banner', 'agysub-quota-subtle'].includes(n.props?.['data-testid'])).length, 1);
  assert.equal(hCompletedOther.findAll(hCompletedOther.tree, n => n.props?.['data-testid'] === 'agysub-quota-resume').length, 0, 'non-quota completed session must NOT show retry/re-dispatch button');
  assert.equal(hCompletedOther.findAll(hCompletedOther.tree, n => n.props?.['data-testid'] === 'agysub-quota-clear').length, 1);

  // 8) P1-5: Cooldown snapshot frozen at click time rejects newer cooldown B arriving during runs.prompt await
  const hitA = Date.now() - 500;
  orch.quotaGuard.recordHit('codex', parseQuotaError('codex', "You've hit your usage limit. try again in 30 minutes."), { runId: 'run_cool_A', nowMs: hitA });
  let releasePrompt;
  const promptPending = new Promise(r => { releasePrompt = r; });
  const hSnap = makeHarness({
    session: truncDetail.session,
    runs: truncDetail.runs,
    storeOverrides: {
      loadRunPrompt: async () => {
        await promptPending;
        return { prompt: 'long-task', truncated: false, legacy: false };
      }
    }
  });
  const beforeSnap = dispatched.length;
  hSnap.findAll(hSnap.tree, n => n.props?.['data-testid'] === 'agysub-quota-resume')[0].props.onClick();
  // Newer cooldown B lands while runs.prompt is still awaiting!
  orch.quotaGuard.recordHit('codex', parseQuotaError('codex', "You've hit your usage limit. try again in 45 minutes."), { runId: 'run_cool_B', nowMs: hitA + 100 });
  releasePrompt();
  await new Promise(r => setTimeout(r, 40));
  assert.equal(dispatched.length, beforeSnap, 'stale click snapshot must NOT bypass newer cooldown B');
  assert.equal(orch.getBackendHealth().codex.state, 'cooldown');
  assert.equal(orch.getBackendHealth().codex.lastRunId, 'run_cool_B', 'newer cooldown B must remain intact');

  // 9) P1-A (Turn 4): Unsent draft in composer does NOT replace original task, does NOT bypass image protection, and stays preserved
  orch.quotaGuard.recordHit('codex', parseQuotaError('codex', "You've hit your usage limit. try again in 30 minutes."), { runId: 'run_draft_img' });
  const hDraftImg = makeHarness({
    session: establishedDetail.session,
    runs: [...establishedDetail.runs, blockedImgRun],
    storeOverrides: { loadRunPrompt: async () => ({ prompt: 'review the attached image', truncated: false, legacy: false }) }
  });
  hDraftImg.findAll(hDraftImg.tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'my unsent new draft', style: {} } });
  const treeWithDraft = hDraftImg.render();
  const beforeDraftImg = dispatched.length;
  hDraftImg.findAll(treeWithDraft, n => n.props?.['data-testid'] === 'agysub-quota-resume')[0].props.onClick();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(dispatched.length, beforeDraftImg, 'unsent draft must NOT bypass image protection');
  assert.equal(orch.getBackendHealth().codex.state, 'cooldown');
  assert.equal(hDraftImg.findAll(hDraftImg.render(), n => n.type === 'textarea')[0].props.value, 'my unsent new draft', 'unsent draft must remain intact');

  // 10) P1-B (Turn 4): Lost receipt after cooldown clears reuses exact same idempotencyKey -> deduplicates cleanly (1 execution)
  orch.quotaGuard.recordHit('codex', parseQuotaError('codex', "You've hit your usage limit. try again in 30 minutes."), { runId: 'run_receipt_a' });
  failMode = 'ok';
  let dropFirstReply = true;
  const seenKeys = [];
  const seenRunIds = [];
  const hReceipt = makeHarness({
    session: truncDetail.session,
    runs: truncDetail.runs,
    storeOverrides: {
      request: async (method, params) => {
        if (method === 'runs.start') seenKeys.push(params.idempotencyKey);
        const res = await router.invoke({ method, params });
        if (method === 'runs.start') {
          seenRunIds.push(res.runId);
          if (dropFirstReply) {
            dropFirstReply = false;
            throw Object.assign(new Error('模拟返回断线'), { code: 'cdp-reconnected' });
          }
        }
        return res;
      }
    }
  });
  const beforeReceipt = dispatched.length;
  // Click #1: sends with cooldown snapshot -> backend accepts & clears cooldown -> simulated disconnect loses reply
  hReceipt.findAll(hReceipt.tree, n => n.props?.['data-testid'] === 'agysub-quota-resume')[0].props.onClick();
  for (let i = 0; i < 40 && dispatched.length === beforeReceipt; i++) await new Promise(r => setTimeout(r, 10));
  await Promise.all([...orch.runPromises.values()]);
  assert.equal(orch.getBackendHealth().codex.state, 'ok', 'backend cleared cooldown after accepting Click #1');
  // Refresh status in harness so Click #2 sees state='ok' (no bypassCooldown snapshot)
  hReceipt.store.state.status = { supportedMethods: [...SUPPORTED_UI_RPC_METHODS], backendHealth: orch.getBackendHealth() };
  const treeAfterClear = hReceipt.render();
  hReceipt.findAll(treeAfterClear, n => n.props?.['data-testid'] === 'agysub-quota-resume')[0].props.onClick();
  for (let i = 0; i < 40 && seenRunIds.length < 2; i++) await new Promise(r => setTimeout(r, 10));
  await Promise.all([...orch.runPromises.values()]);
  assert.equal(seenKeys.length, 2);
  assert.equal(seenKeys[0], seenKeys[1], 'lost-receipt retry after cooldown clears MUST reuse identical idempotencyKey');
  assert.equal(seenRunIds[0], seenRunIds[1], 'backend MUST deduplicate to the same runId');
  assert.equal(dispatched.length, beforeReceipt + 1, 'backend MUST execute only ONCE');

  // 11) P1-C (Turn 4): Text-only Fork created from a parent that had Turn-1 images replays via runs.fork cleanly
  orch.clearBackendCooldown('codex');
  failMode = 'ok';
  const parentWithImg = await orch.run({
    backend: 'codex', cwd, prompt: 'parent with image', permission: 'read-only',
    images: ['/tmp/parent-shot.png']
  });
  await orch.runPromises.get(parentWithImg.runId);
  const parentWithImgDetail = await router.invoke({ method: 'sessions.detail', params: { sessionId: parentWithImg.sessionId } });
  assert.equal(parentWithImgDetail.session.startFingerprint.hasImages, true);
  failMode = 'quota';
  const textFork = await router.invoke({
    method: 'runs.fork',
    params: { sessionId: parentWithImg.sessionId, prompt: 'text-only fork task', bypassCooldown: true }
  });
  await orch.runPromises.get(textFork.runId);
  const textForkDetail = await router.invoke({ method: 'sessions.detail', params: { sessionId: textFork.sessionId } });
  assert.equal(textForkDetail.session.startFingerprint.hasImages, false, 'forkFingerprint must reset hasImages=false');
  assert.equal(textForkDetail.runs[0].hasImages, false);
  failMode = 'ok';
  const hTextFork = makeHarness({ session: textForkDetail.session, runs: textForkDetail.runs });
  const beforeTextFork = dispatched.length;
  hTextFork.findAll(hTextFork.tree, n => n.props?.['data-testid'] === 'agysub-quota-resume')[0].props.onClick();
  for (let i = 0; i < 40 && dispatched.length === beforeTextFork; i++) await new Promise(r => setTimeout(r, 10));
  await Promise.all([...orch.runPromises.values()]);
  assert.equal(dispatched.length, beforeTextFork + 1);
  assert.equal(dispatched.at(-1).isFork, true);
  assert.equal(dispatched.at(-1).forkFromBackendSessionId, parentWithImgDetail.session.backendSessionId);
  assert.equal(dispatched.at(-1).prompt, 'text-only fork task');

  // 12) P1-07D: The panel allows scoped resume and never offers global cooldown clearing
  const hEmb = makeHarness({
    session: truncDetail.session,
    runs: truncDetail.runs,
    adapter: { embedded: true },
    storeOverrides: { hostScoped: true, supportsMethod: name => name === 'quota.resume' }
  });
  assert.equal(hEmb.findAll(hEmb.tree, n => n.props?.['data-testid'] === 'agysub-quota-banner').length, 1);
  assert.equal(hEmb.findAll(hEmb.tree, n => n.props?.['data-testid'] === 'agysub-quota-resume').length, 1);
  const old = makeHarness({ session: truncDetail.session, runs: truncDetail.runs, adapter: { embedded: true },
    storeOverrides: { hostScoped: true, supportsMethod: () => false } });
  assert.equal(old.findAll(old.tree, n => n.props?.['data-testid'] === 'agysub-quota-resume').length, 0);
  assert.equal(hEmb.findAll(hEmb.tree, n => n.props?.['data-testid'] === 'agysub-quota-clear').length, 0);
});

