import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SettingsStore,
  createDefaultSettings,
  validateSettings
} from '../src/shared/profiles.mjs';
import { DEFAULT_HOST_CONNECTOR_ID, toolsForProfile } from '../src/shared/host-contract.mjs';
import { MacAgentHostController } from '../src/backends/gemini-desktop/mac-agent-controller.mjs';
import { MacAgentAdminClient } from '../src/backends/gemini-desktop/mac-agent-client.mjs';
import { createWriteProof } from '../src/backends/gemini-desktop/write-proof.mjs';
import {
  buildTaskBrief,
  createGeminiDesktopBackend
} from '../src/backends/gemini-desktop/index.mjs';

function makeTempEnv(t) {
  const root = mkdtempSync(join(tmpdir(), 'agy-b3c2-'));
  const cwd = join(root, 'work');
  const geminiDir = join(root, 'gemini');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(geminiDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, cwd, paths: { root, geminiDir } };
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeProbeServices() {
  return {
    desktopVersion: async () => '1.2.3',
    appInstalled: () => true,
    verifyHelper: () => ({ ok: true }),
    runProbe: async () => ({ ok: true, axTrusted: true, appRunning: false }),
    guardOptions: {
      launcherAppPath: '/Applications/Gemini.app',
      requireTunPrefix: false,
      timezoneFile: '/etc/localtime'
    }
  };
}

const VALID_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

function makeMinimalDriver(onDispatchNewTask) {
  return {
    getSidebar: async () => [],
    dispatchNewTask: async (args) => {
      await onDispatchNewTask?.(args);
      return { ok: true, submitted: true, convId: 'conv_b3c2' };
    },
    replyToConversation: async () => ({ ok: true, submitted: true }),
    getConversationState: async () => ({ ok: true, status: 'Idle', hasStop: false }),
    stopConversation: async () => ({ ok: true, stopped: true }),
    listGeminiPids: async () => [12345]
  };
}

// ---------------------------------------------------------------------------
// 1. Settings Schema Extension & Legacy Migration (profiles.mjs)
// ---------------------------------------------------------------------------

test('profiles.mjs: default settings include 4 gemini-desktop host fields and migrate legacy configs smoothly', (t) => {
  const { root } = makeTempEnv(t);
  const defaults = createDefaultSettings();
  const gd = defaults.platforms['gemini-desktop'];
  assert.equal(gd.hostMode, 'auto');
  assert.equal(gd.hostPort, 0);
  assert.equal(gd.hostConnectorId, DEFAULT_HOST_CONNECTOR_ID);
  assert.equal(gd.hostStrictSession, false);

  // Legacy settings.json without the 4 new fields
  const legacy = structuredClone(defaults);
  delete legacy.platforms['gemini-desktop'].hostMode;
  delete legacy.platforms['gemini-desktop'].hostPort;
  delete legacy.platforms['gemini-desktop'].hostConnectorId;
  delete legacy.platforms['gemini-desktop'].hostStrictSession;

  assert.equal(validateSettings(legacy).ok, true);
  const settingsPath = join(root, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify(legacy, null, 2));
  const store = new SettingsStore(settingsPath);
  const normalized = store.get();
  assert.equal(normalized.platforms['gemini-desktop'].hostMode, 'auto');
  assert.equal(normalized.platforms['gemini-desktop'].hostPort, 0);
  assert.equal(normalized.platforms['gemini-desktop'].hostConnectorId, 'tensa-host');
  assert.equal(normalized.platforms['gemini-desktop'].hostStrictSession, false);
});

test('profiles.mjs: validateSettings enforces hostMode, hostPort, hostConnectorId, hostStrictSession boundaries', () => {
  const valid = createDefaultSettings();
  valid.platforms['gemini-desktop'].hostMode = 'builtin';
  valid.platforms['gemini-desktop'].hostPort = 18923;
  valid.platforms['gemini-desktop'].hostConnectorId = 'mac-agent-host-next';
  valid.platforms['gemini-desktop'].hostStrictSession = true;
  assert.equal(validateSettings(valid).ok, true);

  for (const [field, badValue] of [
    ['hostMode', 'hybrid'],
    ['hostMode', ''],
    ['hostPort', 80],
    ['hostPort', 1023],
    ['hostPort', 65536],
    ['hostPort', 18000.5],
    ['hostPort', '18000'],
    ['hostConnectorId', ''],
    ['hostConnectorId', '-bad'],
    ['hostConnectorId', 'bad/slash'],
    ['hostConnectorId', 'bad space'],
    ['hostConnectorId', 'a'.repeat(65)],
    ['hostStrictSession', 'true'],
    ['hostStrictSession', 1]
  ]) {
    const s = createDefaultSettings();
    s.platforms['gemini-desktop'][field] = badValue;
    const res = validateSettings(s);
    assert.equal(res.ok, false, `Expected ${field}=${JSON.stringify(badValue)} to fail validation`);
    assert.ok(res.errors.length > 0);
  }
});

// ---------------------------------------------------------------------------
// 2. write-proof.mjs Hardening (builtin & external digest verification)
// ---------------------------------------------------------------------------

test('write-proof.mjs: builtin subagent_complete requires valid receipt_sha256 and verifies digest', (t) => {
  const { cwd, paths } = makeTempEnv(t);
  const outbox = join(paths.geminiDir, 'outbox');
  mkdirSync(outbox, { recursive: true });

  const doneDigest = sha256('{"status":"completed"}');
  const wrongDigest = sha256('{"status":"tampered"}');
  const resultDigest = sha256('# Final Result\n');

  const proof = createWriteProof(cwd, outbox, { bound: true });

  // Builtin event missing receipt_sha256 MUST be rejected (no blind marking)
  assert.equal(proof.observe({
    source: 'builtin',
    phase: 'end',
    tool: 'subagent_complete',
    status: 'ok'
  }), false);
  assert.equal(proof.summary({ digest: doneDigest }).complete, false);

  // Builtin event with valid receipt_sha256 + result_sha256
  assert.equal(proof.observe({
    source: 'builtin',
    phase: 'end',
    tool: 'subagent_complete',
    status: 'ok',
    delivery_kind: 'run',
    target_hint: 'DONE.json',
    receipt_sha256: doneDigest,
    result_sha256: resultDigest
  }), true);

  // Matching digest proves both RESULT.md and DONE.json
  const okSummary = proof.summary({ inline: false, digest: doneDigest, resultDigest });
  assert.equal(okSummary.complete, true);
  assert.equal(okSummary.verifiedCount, 2);
  assert.deepEqual(okSummary.missing, []);
  assert.equal(okSummary.receiptKind, 'run');

  // Wrong digest is rejected
  const badSummary = proof.summary({ inline: false, digest: wrongDigest });
  assert.equal(badSummary.complete, false);
  assert.deepEqual(badSummary.missing, ['RESULT.md', 'DONE.json']);
  assert.equal(badSummary.receiptKind, undefined);

  // Mismatched resultDigest is rejected
  const badResultSummary = proof.summary({ inline: false, digest: doneDigest, resultDigest: wrongDigest });
  assert.equal(badResultSummary.complete, false);
  assert.deepEqual(badResultSummary.missing, ['RESULT.md', 'DONE.json']);
});

test('write-proof.mjs: builtin subagent_request_images proves DONE.json handoff and legacy external subagent_complete remains compatible', (t) => {
  const { cwd, paths } = makeTempEnv(t);
  const outbox = join(paths.geminiDir, 'outbox');
  mkdirSync(outbox, { recursive: true });

  const handoffDigest = sha256('{"status":"input_required","requested_images":["a.png"]}');
  const proof = createWriteProof(cwd, outbox, { bound: true });
  assert.equal(proof.observe({
    source: 'builtin',
    phase: 'end',
    tool: 'subagent_request_images',
    status: 'ok',
    delivery_kind: 'handoff',
    target_hint: 'DONE.json',
    receipt_sha256: handoffDigest
  }), true);
  const inlineSummary = proof.summary({ inline: true, digest: handoffDigest });
  assert.equal(inlineSummary.complete, true);
  assert.equal(inlineSummary.receiptKind, 'handoff');
  assert.equal(proof.summary({ inline: false, digest: handoffDigest }).complete, false);

  // Legacy external subagent_complete without receipt fields still works
  const legacyProof = createWriteProof(cwd, outbox, { bound: false });
  assert.equal(legacyProof.observe({
    phase: 'end',
    tool: 'subagent_complete',
    status: 'ok'
  }), true);
  assert.equal(legacyProof.summary().complete, true);
});

// ---------------------------------------------------------------------------
// 3. buildTaskBrief Custom hostConnectorId & Default Compatibility
// ---------------------------------------------------------------------------

test('buildTaskBrief: default matches explicit mac-agent-host byte-for-byte; custom connector replaces all @mac-agent-host mentions', (t) => {
  const { cwd, paths } = makeTempEnv(t);
  const outboxDir = join(paths.geminiDir, 'outbox');
  mkdirSync(outboxDir, { recursive: true });

  const baseParams = {
    taskId: 'gd_test_1',
    runId: 'run_1',
    turn: 1,
    cwd,
    permission: 'read-only',
    nonce: 'nonce_abc',
    promptNonce: 'pnonce_123',
    runToken: 'tok_secret_xyz',
    systemPrompt: '',
    prompt: 'Check README',
    outboxDir,
    resultPath: join(outboxDir, 'RESULT.md'),
    donePath: join(outboxDir, 'DONE.json'),
    progressPath: join(outboxDir, 'progress.json'),
    eventsPath: join(outboxDir, 'events.jsonl'),
    structuredDelivery: true
  };

  const defaultBrief = buildTaskBrief(baseParams);
  const explicitDefaultBrief = buildTaskBrief({ ...baseParams, hostConnectorId: 'tensa-host' });
  assert.equal(defaultBrief, explicitDefaultBrief);

  const customBrief = buildTaskBrief({ ...baseParams, hostConnectorId: 'mac-agent-host-next' });
  assert.match(customBrief, /@mac-agent-host-next/);
  assert.equal(/@mac-agent-host(?![-\w])/.test(customBrief), false);

  const execCustomBrief = buildTaskBrief({
    ...baseParams,
    permission: 'workspace-exec',
    hostConnectorId: 'mac-agent-host-next'
  });
  assert.match(execCustomBrief, /@mac-agent-host-next/);
  assert.equal(/@mac-agent-host(?![-\w])/.test(execCustomBrief), false);
});

// ---------------------------------------------------------------------------
// 4. GeminiDesktopBackend Builtin Mode: D3 Fixes, Permission Matrix, In-Process Events
// ---------------------------------------------------------------------------

test('GeminiDesktopBackend builtin mode: empty run_secret redaction safety, no delivery.json, workspace-exec excludes mac_*, custom connector in prompt', async (t) => {
  const { cwd, paths } = makeTempEnv(t);
  let issuedSpec = null;
  let subscriber = null;
  let capturedPrompt = '';
  let capturedTurnDir = '';
  const emittedEvents = [], statusLines = [];

  const hostController = {
    resolveStatus: async () => ({ ok: true, mode: 'builtin', configuredMode: 'builtin', port: 18923 }),
    health: async () => ({ ok: true, mode: 'builtin' }),
    issueRun: async (spec) => {
      issuedSpec = spec;
      return {
        run_id: spec.runId,
        run_token: 'tok_builtin_secret_999',
        run_secret: '',
        receipt_bound: true,
        hostMode: 'builtin',
        status: 'active'
      };
    },
    renewRun: async () => ({ ok: true }),
    revokeRun: async () => ({ state: 'drained', still_alive: 0, in_flight_calls: 0 }),
    getRunStatus: async () => ({ status: 'revoked', still_alive: 0, in_flight_calls: 0 }),
    subscribeRunEvents: ({ runId, runSecret, onVerifiedEvent }) => {
      assert.equal(runSecret, '');
      subscriber = { runId, onVerifiedEvent, stopped: false };
      return {
        start: () => {},
        poll: async () => {},
        stop: async () => { subscriber.stopped = true; },
        stats: () => ({ signatureFailures: 0, parseErrors: 0, readErrors: 0 })
      };
    },
    onSettingsUpdated: () => {}
  };

  const driver = makeMinimalDriver(async (args) => {
    capturedPrompt = args.text;
    const match = args.text.match(/(\/[^\s，,]+TASK\.md)/);
    assert.ok(match, 'shortPrompt should include TASK.md path');
    const taskMdPath = match[1];
    capturedTurnDir = join(taskMdPath, '..');
    const taskMd = readFileSync(taskMdPath, 'utf8');
    const nonce = taskMd.match(/\*\*Handoff Nonce\*\*: `([^`]+)`/)[1];
    const outboxDir = taskMd.match(/\*\*Outbox Directory\*\*: `([^`]+)`/)[1];

    // Push a failing tool event containing runToken to verify D3 Fix 2 (empty runSecret does not corrupt text)
    subscriber.onVerifiedEvent({
      source: 'builtin',
      phase: 'start',
      call_id: 'c1',
      tool: 'run_shell',
      target_hint: 'npm test'
    });
    subscriber.onVerifiedEvent({
      source: 'builtin',
      phase: 'end',
      call_id: 'c1',
      tool: 'run_shell',
      target_hint: 'npm test',
      status: 'error',
      exit_code: 1,
      error_summary: 'command failed with tok_builtin_secret_999 on line 7'
    });

    // Two steps reported back to back: progress.json only ever holds the second one.
    for (const [call_id, message, extra] of [['p0', '伪造的进度', { nonce_verified: false }], ['p-', '<redacted>'], ['p1', '已定位入口'], ['p2', '正在核对边界'],
      ['p3', '<redacted>'], ['p4', '正在核对边界']]) {
      // The file is not redacted, so it must stay unread once events carry the messages.
      writeFileSync(join(outboxDir, 'progress.json'), JSON.stringify({ phase: 'running', message: `文件里的 tok_builtin_secret_999 ${call_id}` }));
      subscriber.onVerifiedEvent({ phase: 'end', call_id, tool: 'subagent_progress', status: 'ok', nonce_verified: true, message, target_hint: 'progress.json', ...extra });
    }

    // Simulate builtin subagent_complete writing RESULT.md + DONE.json and emitting receipt event
    const resultBody = '# Builtin Delivery Result\n';
    const donePayload = JSON.stringify({
      task_id: 'gd_builtin_1',
      turn: 1,
      handoff_nonce: nonce,
      status: 'completed',
      summary: 'done'
    });
    writeFileSync(join(outboxDir, 'RESULT.md'), resultBody);
    writeFileSync(join(outboxDir, 'DONE.json'), donePayload);
    subscriber.onVerifiedEvent({
      source: 'builtin',
      phase: 'end',
      call_id: 'c2',
      tool: 'subagent_complete',
      status: 'ok',
      delivery_kind: 'run',
      target_hint: 'DONE.json',
      receipt_sha256: sha256(donePayload),
      result_sha256: sha256(resultBody)
    });
  });

  const backend = createGeminiDesktopBackend({
    paths,
    hostController,
    driver,
    nativeDriver: null,
    probeServices: makeProbeServices(),
    isScreenLocked: async () => false,
    thinkingReader: { read: async () => null },
    notify: () => {}
  });

  const settings = createDefaultSettings();
  settings.platforms['gemini-desktop'].hostMode = 'builtin';
  settings.platforms['gemini-desktop'].hostConnectorId = 'mac-agent-host-next';

  const res = await backend.execute({
    sessionId: 'gd_builtin_1',
    runId: 'run_builtin_1',
    turn: 1,
    effectiveCwd: cwd,
    permission: 'workspace-exec',
    model: 'gemini-3-pro',
    prompt: 'Run tests',
    settings,
    onEvent: (ev) => emittedEvents.push(ev),
    onStatusLine: text => statusLines.push(text),
    onUsage: async () => {},
    onBackendSessionId: async () => {},
    registerAbortHandler: () => {}
  });

  assert.equal(res.status, 'completed');
  assert.match(res.finalText, /Builtin Delivery Result/);

  // Custom connector used in shortPrompt
  assert.match(capturedPrompt, /@mac-agent-host-next/);
  assert.equal(/@mac-agent-host(?![-\w])/.test(capturedPrompt), false);

  // D3 Fix 3: delivery.json MUST NOT be written in builtin mode
  assert.equal(existsSync(join(capturedTurnDir, 'delivery.json')), false);

  // Permission matrix: workspace-exec excludes mac_* and is an isolated shallow copy
  assert.ok(Array.isArray(issuedSpec.allowedTools));
  assert.ok(issuedSpec.allowedTools.includes('run_shell'));
  assert.ok(issuedSpec.allowedTools.includes('subagent_complete'));
  assert.equal(issuedSpec.allowedTools.some(name => name.startsWith('mac_')), false);
  const originalLen = toolsForProfile('workspace-exec', { structuredDelivery: true }).length;
  issuedSpec.allowedTools.push('mutated_tool');
  assert.equal(toolsForProfile('workspace-exec', { structuredDelivery: true }).length, originalLen);

  assert.deepEqual(emittedEvents.filter(e => e.payload?.milestone).map(e => [e.itemId, e.payload.text]),
    [['gdprog:1', '已定位入口'], ['gdprog:2', '正在核对边界']]);
  assert.equal(emittedEvents.some(e => e.payload?.name === 'subagent_progress'), false);
  assert.doesNotMatch(JSON.stringify([emittedEvents, statusLines]), /tok_builtin_secret_999|文件里的/);
  assert.ok(statusLines.includes('正在核对边界'));
  assert.ok(!statusLines.slice(statusLines.indexOf('正在核对边界')).some(text => text.endsWith('正在执行任务…')), 'the generic line after dispatch does not replace a reported step');

  // D3 Fix 2: empty runSecret must NOT turn every character into <redacted>
  const toolErrUpdate = emittedEvents.find(e => e.type === 'tool_call_update' && e.payload?.name === 'run_shell');
  assert.ok(toolErrUpdate, 'Expected tool_call_update for run_shell');
  assert.equal(toolErrUpdate.payload.errorSummary, 'command failed with <redacted> on line 7');

  // No incomplete-write-proof warning emitted because builtin receipt digest matched
  assert.equal(emittedEvents.some(e => e.type === 'delivery_warning'), false);
  assert.equal(subscriber.stopped, true);
});

// ---------------------------------------------------------------------------
// 5. Dual-Mode Receipt Rotation (builtin rotateDelivery skips renameSync)
// ---------------------------------------------------------------------------

test('GeminiDesktopBackend builtin mode: rotateDelivery archives in-place and skips renameSync', async (t) => {
  const { cwd, paths } = makeTempEnv(t);
  const shotsDir = join(cwd, 'shots');
  mkdirSync(shotsDir, { recursive: true });
  for (let i = 1; i <= 9; i++) {
    writeFileSync(join(shotsDir, `0${i}.png`), VALID_1X1_PNG);
  }

  let subscriber = null;
  let rotateCalls = 0;
  let lastOutboxDir = '';

  const hostController = {
    resolveStatus: async () => ({ ok: true, mode: 'builtin' }),
    health: async () => ({ ok: true, mode: 'builtin' }),
    issueRun: async (spec) => {
      lastOutboxDir = spec.outboxDir;
      return {
        run_id: spec.runId,
        run_token: 'tok_rot_1',
        run_secret: '',
        receipt_bound: true,
        hostMode: 'builtin',
        status: 'active'
      };
    },
    renewRun: async () => { throw new Error('renewRun should not be called when rotateDelivery succeeds'); },
    rotateDelivery: async (runId, opts) => {
      rotateCalls++;
      assert.equal(runId, 'run_rot_1');
      assert.equal(opts.archive, true);
      // Simulate builtin host atomically archiving DONE.json out of outbox
      unlinkSync(join(lastOutboxDir, 'DONE.json'));
      return { rotated: true };
    },
    revokeRun: async () => ({ state: 'drained', still_alive: 0, in_flight_calls: 0 }),
    getRunStatus: async () => ({ status: 'revoked', still_alive: 0, in_flight_calls: 0 }),
    subscribeRunEvents: ({ onVerifiedEvent }) => {
      subscriber = { onVerifiedEvent };
      return {
        start: () => {},
        poll: async () => {},
        stop: async () => {},
        stats: () => ({ signatureFailures: 0, parseErrors: 0, readErrors: 0 })
      };
    }
  };

  let taskMdPath = '';
  let sidebarRows = [];
  const driver = {
    getSidebar: async () => sidebarRows,
    dispatchNewTask: async (args) => {
      taskMdPath = args.text.match(/(\/[^\s，,]+TASK\.md)/)[1];
      sidebarRows = [{ convId: 'conv_rot_1', title: args.shortTag || 'GD' }];
      const taskMd = readFileSync(taskMdPath, 'utf8');
      const nonce = taskMd.match(/\*\*Handoff Nonce\*\*: `([^`]+)`/)[1];
      // Round 1: request batch 2 (shots/09.png)
      const done1 = JSON.stringify({
        task_id: 'gd_rot_1',
        turn: 1,
        handoff_nonce: nonce,
        status: 'input_required',
        question: 'Need shots/09.png',
        requested_images: ['shots/09.png']
      });
      writeFileSync(join(lastOutboxDir, 'DONE.json'), done1);
      subscriber.onVerifiedEvent({
        source: 'builtin',
        phase: 'end',
        call_id: 'c1',
        tool: 'subagent_request_images',
        status: 'ok',
        delivery_kind: 'handoff',
        target_hint: 'DONE.json',
        receipt_sha256: sha256(done1)
      });
      return { ok: true, submitted: true, convId: 'conv_rot_1' };
    },
    replyToConversation: async () => {
      // Round 2: read rotated nonce from updated TASK.md and complete
      const taskMd = readFileSync(taskMdPath, 'utf8');
      const nonce2 = taskMd.match(/\*\*Handoff Nonce\*\*: `([^`]+)`/)[1];
      const result2 = '# Combined Result\n';
      const done2 = JSON.stringify({
        task_id: 'gd_rot_1',
        turn: 1,
        handoff_nonce: nonce2,
        status: 'completed',
        summary: 'all done'
      });
      writeFileSync(join(lastOutboxDir, 'RESULT.md'), result2);
      writeFileSync(join(lastOutboxDir, 'DONE.json'), done2);
      subscriber.onVerifiedEvent({
        source: 'builtin',
        phase: 'end',
        call_id: 'c2',
        tool: 'subagent_complete',
        status: 'ok',
        delivery_kind: 'run',
        target_hint: 'DONE.json',
        receipt_sha256: sha256(done2)
      });
      return { ok: true, submitted: true };
    },
    getConversationState: async () => ({ ok: true, status: 'Idle', hasStop: false }),
    stopConversation: async () => ({ ok: true, stopped: true }),
    listGeminiPids: async () => [12345]
  };

  const backend = createGeminiDesktopBackend({
    paths,
    hostController,
    driver,
    nativeDriver: null,
    probeServices: makeProbeServices(),
    isScreenLocked: async () => false,
    thinkingReader: { read: async () => null },
    notify: () => {}
  });

  const settings = createDefaultSettings();
  settings.platforms['gemini-desktop'].hostMode = 'builtin';

  const res = await backend.execute({
    sessionId: 'gd_rot_1',
    runId: 'run_rot_1',
    turn: 1,
    effectiveCwd: cwd,
    permission: 'read-only',
    model: 'gemini-3-pro',
    prompt: 'Inspect images',
    images: ['shots/'],
    settings,
    onEvent: () => {},
    onStatusLine: () => {},
    onUsage: async () => {},
    onBackendSessionId: async () => {},
    registerAbortHandler: () => {}
  });

  assert.equal(rotateCalls, 1);
  assert.equal(res.status, 'completed');
  assert.match(res.finalText, /Combined Result/);
});

// ---------------------------------------------------------------------------
// 6. machineProbe Cache Invalidation & checks.macAgentHost
// ---------------------------------------------------------------------------

test('machineProbe: preserves macAgentAdmin, attaches checks.macAgentHost only with hostController, invalidates on hostMode/hostConnectorId change', async (t) => {
  const { paths } = makeTempEnv(t);

  // Without hostController: checks.macAgentHost must NOT be attached
  const legacyBackend = createGeminiDesktopBackend({
    paths,
    adminClient: { health: async () => ({ ok: true }) },
    driver: makeMinimalDriver(),
    nativeDriver: null,
    probeServices: makeProbeServices()
  });
  const legacyProbe = await legacyBackend.probe(createDefaultSettings(), { forceRefresh: true });
  assert.equal(legacyProbe.macAgentAdmin, true);
  assert.equal(legacyProbe.checks.macAgentHost, undefined);

  // With hostController: attaches checks.macAgentHost and invalidates cache on host setting changes
  let resolveCount = 0;
  let updatedCount = 0;
  let currentMode = 'builtin';
  const hostController = {
    resolveStatus: async () => {
      resolveCount++;
      return { ok: true, mode: currentMode, configuredMode: currentMode, port: 18923 };
    },
    health: async () => ({ ok: true, mode: currentMode }),
    onSettingsUpdated: () => { updatedCount++; }
  };

  const dualBackend = createGeminiDesktopBackend({
    paths,
    hostController,
    driver: makeMinimalDriver(),
    nativeDriver: null,
    probeServices: makeProbeServices()
  });

  const s1 = createDefaultSettings();
  s1.platforms['gemini-desktop'].hostMode = 'builtin';
  const p1 = await dualBackend.probe(s1);
  assert.equal(p1.macAgentAdmin, true);
  assert.equal(p1.checks.macAgentHost?.mode, 'builtin');
  assert.equal(resolveCount, 1);

  // Same settings hit cache
  const p1Cached = await dualBackend.probe(s1);
  assert.equal(p1Cached.probedAt, p1.probedAt);
  assert.equal(resolveCount, 1);

  // Changing hostMode invalidates cache
  currentMode = 'external';
  const s2 = createDefaultSettings();
  s2.platforms['gemini-desktop'].hostMode = 'external';
  const p2 = await dualBackend.probe(s2);
  assert.equal(p2.checks.macAgentHost?.mode, 'external');
  assert.equal(resolveCount, 2);

  // onSettingsUpdated invalidates cache and notifies hostController
  const s3 = createDefaultSettings();
  s3.platforms['gemini-desktop'].hostMode = 'external';
  s3.platforms['gemini-desktop'].hostConnectorId = 'mac-agent-host-next';
  dualBackend.onSettingsUpdated(s3);
  assert.equal(updatedCount, 1);
  await dualBackend.probe(s3);
  assert.equal(resolveCount, 3);
});

test('GeminiDesktopBackend read-only mode issues contract-compliant allowedTools without fs_write', async (t) => {
  const { cwd, paths } = makeTempEnv(t);
  let issuedSpec = null;
  let subscriber = null;
  const hostController = {
    resolveStatus: async () => ({ ok: true, mode: 'builtin' }),
    health: async () => ({ ok: true, mode: 'builtin' }),
    issueRun: async (spec) => {
      issuedSpec = spec;
      const { authorizeHostTool } = await import('../src/shared/host-contract.mjs');
      for (const toolName of spec.allowedTools ?? []) {
        const auth = authorizeHostTool({ toolName, readOnly: spec.readOnly });
        assert.equal(auth.allowed, true, auth.reason);
      }
      return {
        run_id: spec.runId,
        run_token: 'tok_ro_1',
        run_secret: '',
        receipt_bound: true,
        hostMode: 'builtin',
        status: 'active'
      };
    },
    subscribeRunEvents: ({ onVerifiedEvent }) => {
      subscriber = { onVerifiedEvent, start() {}, poll() { return false; }, stop() { return { verifiedEvents: 1 }; }, stats() { return { verifiedEvents: 1 }; } };
      return subscriber;
    },
    revokeRun: async () => ({ state: 'drained', still_alive: 0, in_flight_calls: 0 })
  };

  const driver = makeMinimalDriver(({ text }) => {
    const m = text.match(/(\/[^\s`"')]+TASK\.md)/);
    assert.ok(m, 'Expected TASK.md path');
    const outboxDir = join(m[1], '..', 'outbox');
    const taskMd = readFileSync(m[1], 'utf8');
    const nonce = taskMd.match(/"handoff_nonce"\s*:\s*"([^"]+)"/)?.[1];
    assert.ok(nonce);
    const resultBody = 'Read-only OK\n';
    const donePayload = JSON.stringify({
      task_id: 'gd_ro_1', turn: 1, status: 'completed', handoff_nonce: nonce, summary: 'done'
    });
    writeFileSync(join(outboxDir, 'RESULT.md'), resultBody);
    writeFileSync(join(outboxDir, 'DONE.json'), donePayload);
    subscriber.onVerifiedEvent({
      source: 'builtin',
      phase: 'end',
      call_id: 'c_ro_1',
      tool: 'subagent_complete',
      status: 'ok',
      delivery_kind: 'run',
      target_hint: 'DONE.json',
      receipt_sha256: sha256(donePayload),
      result_sha256: sha256(resultBody)
    });
  });

  const backend = createGeminiDesktopBackend({
    paths,
    hostController,
    driver,
    nativeDriver: null,
    probeServices: makeProbeServices(),
    isScreenLocked: async () => false,
    thinkingReader: { read: async () => null },
    notify: () => {}
  });

  const settings = createDefaultSettings();
  settings.platforms['gemini-desktop'].hostMode = 'builtin';
  const res = await backend.execute({
    sessionId: 'gd_ro_1',
    runId: 'run_ro_1',
    turn: 1,
    effectiveCwd: cwd,
    permission: 'read-only',
    model: 'neon',
    prompt: 'Inspect only',
    settings,
    onEvent: () => {},
    onStatusLine: () => {},
    onUsage: async () => {},
    onBackendSessionId: async () => {},
    registerAbortHandler: () => {}
  });
  assert.equal(res.status, 'completed');
  assert.equal(issuedSpec.readOnly, true);
  assert.equal(issuedSpec.allowedTools.includes('fs_write'), false);
  assert.equal(issuedSpec.allowedTools.includes('subagent_complete'), true);
});

test('external controller and external admin client reject isolated runs before issue', async t => {
  const { root, cwd } = makeTempEnv(t);
  const controller = new MacAgentHostController({ homeDir: root, env: {},
    settings: { platforms: { 'gemini-desktop': { hostMode: 'external' } } } });
  t.after(() => controller.close());
  const spec = { runId: 'isolated', memoryIsolated: true, cwd, outboxDir: join(root, 'outbox') };
  await assert.rejects(controller.issueRun(spec), /requires the built-in PathGuard host/);
  assert.equal(controller.resolvedMode, 'external');
  assert.throws(() => new MacAgentAdminClient().issueRun(spec), /requires the built-in PathGuard host/);
});
