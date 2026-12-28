import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import {
  createSubmissionSignalTracker,
  exactSidebarHit,
  hostEventConfirmsAttempt,
  recordForeignSidebarRows,
  verifySubmissionAttempt
} from '../src/backends/gemini-desktop/submission-verifier.mjs';
import { pickNewConversation, verifyPaneSubmission } from '../src/backends/gemini-desktop/cua-ax-parsers.mjs';
import { desktopStop } from '../src/backends/gemini-desktop/cancellation-reconciler.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';

function makeTempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tensa-sub-rec-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readTaskMeta(outboxDir) {
  const md = readFileSync(join(outboxDir, '..', 'TASK.md'), 'utf8');
  const nonce = md.match(/Handoff Nonce\*\*: `([^`]+)`/)?.[1] || '';
  return { nonce, md };
}

function writeDone(outboxDir, { taskId = 'gd_rec', turn = 1, nonce, status = 'completed', result = '424242', ...extra }) {
  if (result) writeFileSync(join(outboxDir, 'RESULT.md'), result);
  writeFileSync(join(outboxDir, 'DONE.json'), JSON.stringify({
    task_id: taskId,
    turn,
    handoff_nonce: nonce,
    status,
    ...extra
  }));
}

function createFakeHost() {
  const subscribers = new Map();
  let revoked = 0;
  let drained = true;
  let throwOnRevoke = false;
  let deliveryRevision = 1;
  return {
    get revoked() { return revoked; },
    get deliveryRevision() { return deliveryRevision; },
    setDrained(val) { drained = val; },
    setThrowOnRevoke(val) { throwOnRevoke = val; },
    emit(runId, ev) {
      const fn = subscribers.get(runId);
      if (fn) fn(ev);
    },
    hostController: {
      async issueRun() {
        deliveryRevision = 1;
        return { run_token: 'tok_rec_secret', run_secret: 'sec_rec_secret', hostMode: 'builtin', generation: 'gen-1', receipt_bound: true };
      },
      async renewRun() { return { ok: true }; },
      async rotateDelivery() {
        deliveryRevision += 1;
        return { rotated: true, revision: deliveryRevision };
      },
      async revokeRun() {
        revoked += 1;
        if (throwOnRevoke) throw new Error('host offline');
        return drained
          ? { state: 'drained', still_alive: 0, in_flight_calls: 0 }
          : { state: 'revoked', still_alive: 1, in_flight_calls: 1 };
      },
      async getDrainProof({ runId, generation }) {
        return drained
          ? { runId, generation, hostMode: 'builtin', state: 'drained', still_alive: 0, in_flight_calls: 0 }
          : { runId, generation, hostMode: 'builtin', state: 'revoked', still_alive: 1, in_flight_calls: 1 };
      },
      acknowledgeDrain() {},
      subscribeRunEvents({ runId, onVerifiedEvent }) {
        subscribers.set(runId, onVerifiedEvent);
        return {
          start() {},
          poll() {},
          async stop() { subscribers.delete(runId); },
          stats: () => ({ signatureFailures: 0, parseErrors: 0, readErrors: 0 })
        };
      }
    }
  };
}

test('unit: hostEventConfirmsAttempt strictly isolates telemetry, legacy events, and follow-up rounds', () => {
  const turn1 = { isFollowupRound: false, deliveryRevision: 1 };
  assert.equal(hostEventConfirmsAttempt({ auth_source: 'run-token', delivery_revision: 1 }, turn1), true);
  assert.equal(hostEventConfirmsAttempt({ auth_source: 'telemetry', delivery_revision: 1 }, turn1), false, 'telemetry must never confirm');
  assert.equal(hostEventConfirmsAttempt({ phase: 'start', tool: 'fs_read' }, turn1), false, 'unattributed legacy tool event must not confirm');
  assert.equal(hostEventConfirmsAttempt({ nonce_verified: true, delivery_revision: 1 }, turn1), true);

  const followup = { isFollowupRound: true, deliveryRevision: 2 };
  assert.equal(hostEventConfirmsAttempt({ auth_source: 'run-token', delivery_revision: 1, tool: 'run_shell', phase: 'end' }, followup), false, 'late round-1 tool end must not confirm follow-up');
  assert.equal(hostEventConfirmsAttempt({ auth_source: 'run-token', delivery_revision: 2, tool: 'fs_read', phase: 'start' }, followup), false, 'ordinary tool call without nonce_verified must not confirm follow-up');
  assert.equal(hostEventConfirmsAttempt({ auth_source: 'run-token', delivery_revision: 1, nonce_verified: true }, followup), false, 'stale revision nonce must not confirm follow-up');
  assert.equal(hostEventConfirmsAttempt({ auth_source: 'run-token', delivery_revision: 2, nonce_verified: true }, followup), true, 'current revision nonce_verified confirms follow-up');
});

test('E2E A3/A4/A5: authenticated host event recovers send-unknown with convId pending, rebinds before completion, and delivers full result', async t => {
  const root = makeTempDir(t);
  const host = createFakeHost();
  let capturedOutbox = '';
  let capturedWatcher = null;
  let sendCount = 0;
  const boundIds = [];
  const statusLines = [];
  let capturedTag = '';

  const driver = {
    async dispatchNewTask(args) {
      sendCount += 1;
      capturedTag = args.shortTag;
      // Simulate AX send-unknown right after pressing Send, while Gemini actually starts running 40ms later!
      setTimeout(() => {
        host.emit('run_rec_1', {
          call_id: 'c1', tool: 'fs_read', phase: 'start', target_hint: 'TASK.md',
          auth_source: 'run-token', delivery_revision: 1
        });
      }, 40);
      setTimeout(() => {
        const { nonce } = readTaskMeta(capturedOutbox);
        writeDone(capturedOutbox, { taskId: 'gd_rec', turn: 1, nonce, status: 'completed', result: '739201' });
        capturedWatcher?.emit('change', 'change', 'DONE.json');
      }, 120);
      throw Object.assign(new Error('send-unknown'), {
        code: 'send-unknown',
        submissionUnconfirmed: true,
        sidebarBefore: ['c_old']
      });
    },
    async getSubmissionSnapshot() {
      // Simulate Turn 1 title already turned into Chinese summary while AXHeading carries exact tag!
      return {
        ok: true,
        complete: true,
        newChat: false,
        selectedConvId: 'c_new_recovered',
        selectionState: 'selected',
        hasStop: false,
        rows: [
          { convId: 'c_new_recovered', title: '读取任务书并交付', status: '' },
          { convId: 'c_old', title: '旧对话', status: '' }
        ],
        md: [
          '- [0] AXWindow (Gemini — 读取任务书并交付)',
          '- [10] AXButton (读取任务书并交付) [id=sidebar.conversation.c_new_recovered selected]',
          '- [11] AXButton (旧对话) [id=sidebar.conversation.c_old]',
          `- [80] AXHeading ([GD:${capturedTag}] 请立即用 @mac-agent-host 读取任务书)`
        ].join('\n')
      };
    }
  };

  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root),
    hostController: host.hostController,
    driver,
    thinkingReader: null,
    isScreenLocked: async () => false,
    notify() {},
    submissionVerify: { liveVerifyMs: 100, totalVerifyMs: 500, axProbeTimeoutMs: 100 },
    watchOutbox(dir, cb) {
      capturedOutbox = dir;
      const ev = new EventEmitter();
      ev.on('change', cb);
      ev.close = () => {};
      capturedWatcher = ev;
      return ev;
    }
  });

  const result = await backend.execute({
    sessionId: 'gd_rec',
    runId: 'run_rec_1',
    turn: 1,
    prompt: '读取 code.txt',
    permission: 'read-only',
    settings: { platforms: { 'gemini-desktop': {} } },
    model: 'neon',
    effectiveCwd: root,
    images: [],
    registerAbortHandler() {},
    async onBackendSessionId(id) { boundIds.push(id); },
    async onUsage() {},
    onEvent() {},
    onStatusLine(line) { statusLines.push(line); }
  });

  assert.equal(sendCount, 1, 'must never resend');
  assert.equal(result.status, 'completed');
  assert.equal(result.finalText, '739201');
  assert.deepEqual(boundIds, ['c_new_recovered'], 'rebinds convId cleanly even after send-unknown');
});

test('E2E A5/A6/A7: no AX available and no convId still delivers completed, input_required, and worker-reported-failure via outbox during late window', async t => {
  for (const [deliveryStatus, expectedStatus, expectedCode] of [
    ['completed', 'completed', undefined],
    ['input_required', 'input_required', undefined],
    ['failed', 'failed', 'worker-reported-failure']
  ]) {
    const root = makeTempDir(t);
    const host = createFakeHost();
    let capturedOutbox = '';
    let capturedWatcher = null;
    const statusLines = [];

    const driver = {
      async dispatchNewTask() {
        // Delayed delivery arriving in Phase 2 (after liveVerifyMs=40ms, before totalVerifyMs=400ms), with NO AX at all!
        setTimeout(() => {
          const { nonce } = readTaskMeta(capturedOutbox);
          writeDone(capturedOutbox, {
            taskId: 'gd_late',
            turn: 1,
            nonce,
            status: deliveryStatus,
            result: deliveryStatus === 'completed' ? 'late-answer' : 'need-more-info',
            ...(deliveryStatus === 'input_required' ? { question: '请确认参数' } : {}),
            ...(deliveryStatus === 'failed' ? { error: '无法完成任务' } : {})
          });
          capturedWatcher?.emit('change', 'change', 'DONE.json');
        }, 90);
        throw Object.assign(new Error('send-unknown'), { code: 'send-unknown', submissionUnconfirmed: true });
      }
    };

    const backend = createGeminiDesktopBackend({
      paths: getDataPaths(root),
      hostController: host.hostController,
      driver,
      thinkingReader: null,
      isScreenLocked: async () => false,
      notify() {},
      submissionVerify: { liveVerifyMs: 40, totalVerifyMs: 400, axProbeTimeoutMs: 50 },
      watchOutbox(dir, cb) {
        capturedOutbox = dir;
        const ev = new EventEmitter();
        ev.on('change', cb);
        ev.close = () => {};
        capturedWatcher = ev;
        return ev;
      }
    });

    const result = await backend.execute({
      sessionId: 'gd_late',
      runId: `run_late_${deliveryStatus}`,
      turn: 1,
      prompt: 'test late delivery',
      permission: 'read-only',
      settings: { platforms: { 'gemini-desktop': {} } },
      model: 'neon',
      effectiveCwd: root,
      images: [],
      registerAbortHandler() {},
      async onBackendSessionId() {},
      async onUsage() {},
      onEvent() {},
      onStatusLine(line) { statusLines.push(line); }
    });

    assert.equal(result.status, expectedStatus, deliveryStatus);
    if (expectedCode) assert.equal(result.errorCode, expectedCode);
    assert.ok(statusLines.some(l => l.includes('持续监听交付中')), 'must transition through late-listening status');
  }
});

test('E2E B6: shared-workspace telemetry event NEVER falsely confirms send-unknown; times out cleanly and revokes host credential', async t => {
  const root = makeTempDir(t);
  const host = createFakeHost();
  let sendCount = 0;

  const driver = {
    async dispatchNewTask() {
      sendCount += 1;
      setTimeout(() => {
        // Another concurrent task in the same workspace triggers telemetry-only event -> MUST BE IGNORED!
        host.emit('run_telem', {
          call_id: 'c_other', tool: 'fs_read', phase: 'start', target_hint: 'README.md',
          auth_source: 'telemetry', delivery_revision: 1
        });
      }, 20);
      throw Object.assign(new Error('send-unknown'), { code: 'send-unknown', submissionUnconfirmed: true });
    }
  };

  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root),
    hostController: host.hostController,
    driver,
    thinkingReader: null,
    isScreenLocked: async () => false,
    notify() {},
    submissionVerify: { liveVerifyMs: 40, totalVerifyMs: 120, axProbeTimeoutMs: 40 },
    watchOutbox(_dir) {
      const ev = new EventEmitter();
      ev.close = () => {};
      return ev;
    }
  });

  const result = await backend.execute({
    sessionId: 'gd_telem',
    runId: 'run_telem',
    turn: 1,
    prompt: 'test telemetry rejection',
    permission: 'read-only',
    settings: { platforms: { 'gemini-desktop': {} } },
    model: 'neon',
    effectiveCwd: root,
    images: [],
    registerAbortHandler() {},
    async onBackendSessionId() {},
    async onUsage() {},
    onEvent() {},
    onStatusLine() {}
  });

  assert.equal(sendCount, 1);
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'submission-unknown');
  assert.equal(host.revoked, 1, 'credential must be revoked after bounded late-delivery window expires');
});

test('E2E D1: user Stop during verification window immediately cancels verification without waiting for full timeout', async t => {
  const root = makeTempDir(t);
  const host = createFakeHost();
  const ac = new AbortController();
  let abortFn = null;
  let stopCalled = 0;
  let capturedTag = '';

  const driver = {
    async dispatchNewTask(args) {
      capturedTag = args.shortTag;
      setTimeout(() => {
        ac.abort();
        void abortFn?.();
      }, 60);
      throw Object.assign(new Error('send-unknown'), { code: 'send-unknown', submissionUnconfirmed: true });
    },
    async getSubmissionSnapshot() {
      return {
        ok: true,
        complete: true,
        newChat: false,
        selectedConvId: 'c_stop_me',
        selectionState: 'selected',
        rows: [{ convId: 'c_stop_me', title: '中文标题', status: 'In progress' }],
        md: [
          '- [0] AXWindow (Gemini — 中文标题)',
          '- [10] AXButton (中文标题, In progress) [id=sidebar.conversation.c_stop_me selected]',
          `- [80] AXHeading ([GD:${capturedTag}] 请立即用 @mac-agent-host 读取任务书)`
        ].join('\n')
      };
    },
    async stopConversation(args) {
      stopCalled += 1;
      assert.equal(args.convId, 'c_stop_me');
      return { ok: true, stopped: true, clickedStop: true };
    }
  };

  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root),
    hostController: host.hostController,
    driver,
    thinkingReader: null,
    isScreenLocked: async () => false,
    notify() {},
    // Very long timeout — abort MUST cut it short in < 1s!
    submissionVerify: { liveVerifyMs: 45_000, totalVerifyMs: 180_000, axProbeTimeoutMs: 500 },
    watchOutbox() {
      const ev = new EventEmitter();
      ev.close = () => {};
      return ev;
    }
  });

  const startedAt = Date.now();
  const result = await backend.execute({
    sessionId: 'gd_cancel_v',
    runId: 'run_cancel_v',
    turn: 1,
    prompt: 'cancel during verify',
    permission: 'read-only',
    settings: { platforms: { 'gemini-desktop': {} } },
    model: 'neon',
    effectiveCwd: root,
    images: [],
    signal: ac.signal,
    registerAbortHandler(fn) { abortFn = fn; },
    async onBackendSessionId() {},
    async onUsage() {},
    onEvent() {},
    onStatusLine() {}
  });
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 3000, `abort must not wait for 180s window (took ${elapsed}ms)`);
  assert.equal(result.status, 'interrupted');
  assert.equal(stopCalled, 1);
  assert.equal(host.revoked, 1);
});

test('E2E A2: Turn 2 send-unknown recovers via AXHeading proof on expectedConvId even when sidebar has old Chinese title', async t => {
  const root = makeTempDir(t);
  const host = createFakeHost();
  let capturedOutbox = '';
  let capturedWatcher = null;
  let capturedTag = '';

  const driver = {
    async getSidebar() {
      return [{ convId: 'c_existing_t1', title: '第一轮中文标题', status: '' }];
    },
    async replyToConversation(args) {
      capturedTag = args.text.match(/\[GD:([^\]]+)\]/)?.[1] || '';
      setTimeout(() => {
        const { nonce } = readTaskMeta(capturedOutbox);
        writeDone(capturedOutbox, { taskId: 'gd_t2', turn: 2, nonce, status: 'completed', result: 'turn-2-ok' });
        capturedWatcher?.emit('change', 'change', 'DONE.json');
      }, 100);
      throw Object.assign(new Error('send-unknown'), { code: 'send-unknown', submissionUnconfirmed: true });
    },
    async getSubmissionSnapshot() {
      return {
        ok: true,
        complete: true,
        newChat: false,
        selectedConvId: 'c_existing_t1',
        selectionState: 'selected',
        rows: [{ convId: 'c_existing_t1', title: '第一轮中文标题', status: 'In progress' }],
        md: [
          '- [0] AXWindow (Gemini — 第一轮中文标题)',
          '- [10] AXButton (第一轮中文标题, In progress) [id=sidebar.conversation.c_existing_t1 selected]',
          `- [70] AXHeading ([GD:${capturedTag.split('-')[0]}-old111] 第一轮任务)`,
          `- [90] AXHeading ([GD:${capturedTag}] 请立即用 @mac-agent-host 读取续聊任务书)`
        ].join('\n')
      };
    }
  };

  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root),
    hostController: host.hostController,
    driver,
    thinkingReader: null,
    isScreenLocked: async () => false,
    notify() {},
    submissionVerify: { liveVerifyMs: 100, totalVerifyMs: 500, axProbeTimeoutMs: 100 },
    watchOutbox(dir, cb) {
      capturedOutbox = dir;
      const ev = new EventEmitter();
      ev.on('change', cb);
      ev.close = () => {};
      capturedWatcher = ev;
      return ev;
    }
  });

  const result = await backend.execute({
    sessionId: 'gd_t2',
    runId: 'run_t2',
    turn: 2,
    isResume: true,
    backendSessionId: 'c_existing_t1',
    prompt: '继续第二轮',
    permission: 'read-only',
    settings: { platforms: { 'gemini-desktop': {} } },
    model: 'neon',
    effectiveCwd: root,
    images: [],
    registerAbortHandler() {},
    async onBackendSessionId() {},
    async onUsage() {},
    onEvent() {},
    onStatusLine() {}
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.finalText, 'turn-2-ok');
});

test('unit: verifySubmissionAttempt ignores stuck AX probe and wakes immediately on host event', async () => {
  const tracker = createSubmissionSignalTracker();
  const attempt = { epoch: 1, tag: 't1', sessionTag: 's1', expectedConvId: '', isFollowupRound: false, deliveryRevision: 1, eventSeqBaseline: 0 };
  const driver = {
    // Stuck AX probe that never resolves unless signal aborts
    getSubmissionSnapshot({ signal }) {
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
  };
  setTimeout(() => {
    tracker.recordHostEvent({ auth_source: 'run-token', delivery_revision: 1, tool: 'fs_read', phase: 'start' });
  }, 30);

  const t0 = Date.now();
  const res = await verifySubmissionAttempt({
    attempt,
    driver,
    tracker,
    hasDelivery: () => false,
    foreignIds: new Set(),
    liveVerifyMs: 5000,
    totalVerifyMs: 10_000,
    axProbeTimeoutMs: 3000
  });
  const dt = Date.now() - t0;
  assert.equal(res.confirmed, true);
  assert.equal(res.source, 'host-authenticated');
  assert.equal(res.identityPending, true);
  assert.ok(dt < 500, `must wake immediately despite stuck AX probe (took ${dt}ms)`);
});

test('P1-1: Stop during live verification cleanly returns interrupted or cancel_unconfirmed without ReferenceError and revokes once', async t => {
  for (const stopSucceeds of [true, false]) {
    const root = makeTempDir(t);
    const host = createFakeHost();
    host.setDrained(stopSucceeds);
    const ac = new AbortController();
    let abortHandler = null;

    const driver = {
      async dispatchNewTask() {
        setTimeout(() => {
          ac.abort();
          void abortHandler?.();
        }, 40);
        throw Object.assign(new Error('send-unknown'), { code: 'send-unknown', submissionUnconfirmed: true });
      },
      async getSubmissionSnapshot() {
        return { ok: true, md: '', rows: [], complete: true, newChat: true, selectedConvId: '', selectionState: '' };
      },
      async stopConversation() {
        return stopSucceeds ? { ok: true, stopped: true } : { ok: false, code: 'stop-unconfirmed' };
      }
    };

    const backend = createGeminiDesktopBackend({
      paths: getDataPaths(root),
      driver,
      thinkingReader: null,
      isScreenLocked: async () => false,
      notify() {},
      hostController: host.hostController,
      submissionVerify: { liveVerifyMs: 1000, totalVerifyMs: 5000, axProbeTimeoutMs: 100 },
      watchOutbox(dir, cb) {
        const ev = new EventEmitter();
        ev.on('change', cb);
        ev.close = () => {};
        return ev;
      }
    });

    const result = await backend.execute({
      sessionId: `gd_p11_${stopSucceeds}`,
      runId: `run_p11_${stopSucceeds}`,
      turn: 1,
      isResume: false,
      prompt: 'abort during verification',
      permission: 'read-only',
      settings: { platforms: { 'gemini-desktop': {} } },
      model: 'neon',
      effectiveCwd: root,
      images: [],
      signal: ac.signal,
      registerAbortHandler(fn) { abortHandler = fn; },
      async onBackendSessionId() {},
      async onUsage() {},
      onEvent() {},
      onStatusLine() {}
    });

    assert.equal(host.revoked, 1, `revokeRun must be called exactly once (stopSucceeds=${stopSucceeds})`);
    assert.equal(result.status, stopSucceeds ? 'cancel_unconfirmed' : 'cancel_unconfirmed');
  }
});

test('P1-1b: Stop during live verification returns interrupted when both drain and desktopStop succeed', async t => {
  const root = makeTempDir(t);
  const host = createFakeHost();
  const ac = new AbortController();
  let abortHandler = null;
  let capturedTag = '';

  const driver = {
    async dispatchNewTask(args) {
      capturedTag = args.text.match(/\[GD:([^\]]+)\]/)?.[1] || '';
      setTimeout(() => {
        ac.abort();
        void abortHandler?.();
      }, 40);
      throw Object.assign(new Error('send-unknown'), { code: 'send-unknown', submissionUnconfirmed: true });
    },
    async getSubmissionSnapshot() {
      // Inconclusive during verification (newChat); once Stop triggers desktopStop, reveals our conversation so stopConversation proves ax-stopped.
      if (ac.signal.aborted) {
        return {
          ok: true,
          complete: true,
          newChat: false,
          selectedConvId: 'c_p11_ok',
          selectionState: 'selected',
          md: `- [0] AXWindow (Gemini - [GD:${capturedTag}] task)\n- [1] AXHeading ([GD:${capturedTag}] task)\n- [2] AXButton ([GD:${capturedTag}] task) [id=sidebar.conversation.c_p11_ok selected]`,
          rows: [{ index: 0, convId: 'c_p11_ok', title: `[GD:${capturedTag}] task` }]
        };
      }
      return { ok: true, md: '', rows: [], complete: true, newChat: true, selectedConvId: '', selectionState: '' };
    },
    async stopConversation({ convId }) {
      assert.equal(convId, 'c_p11_ok');
      return { ok: true, stopped: true };
    }
  };

  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root),
    driver,
    thinkingReader: null,
    isScreenLocked: async () => false,
    notify() {},
    hostController: host.hostController,
    submissionVerify: { liveVerifyMs: 1000, totalVerifyMs: 5000, axProbeTimeoutMs: 100 },
    watchOutbox(dir, cb) {
      const ev = new EventEmitter();
      ev.on('change', cb);
      ev.close = () => {};
      return ev;
    }
  });

  const result = await backend.execute({
    sessionId: 'gd_p11_ok',
    runId: 'run_p11_ok',
    turn: 1,
    isResume: false,
    prompt: 'abort cleanly during verification',
    permission: 'read-only',
    settings: { platforms: { 'gemini-desktop': {} } },
    model: 'neon',
    effectiveCwd: root,
    images: [],
    signal: ac.signal,
    registerAbortHandler(fn) { abortHandler = fn; },
    async onBackendSessionId() {},
    async onUsage() {},
    onEvent() {},
    onStatusLine() {}
  });

  assert.equal(result.status, 'interrupted');
  assert.equal(host.revoked, 1);
});

test('P1-2: mixed-tag and non-selected foreign rows are persistently excluded while valid same-session historical tags stay allowed', async () => {
  const foreignIds = new Set();
  const tracker = createSubmissionSignalTracker();
  const tag = 'a1b2c3d4e5-1111222233';
  const sessionTag = 'a1b2c3d4e5';

  // Turn 1: mixed tag row `[GD:other] quote [GD:<tag>]` must NEVER bind and must be added to foreignIds.
  const wrongRows = [
    { index: 0, convId: 'wrong', title: `[GD:other99999-abc] quote [GD:${tag}]` },
    { index: 1, convId: 'foreign_non_selected', title: '[GD:zzzzz00000-def] Other session' }
  ];
  const res1 = await verifySubmissionAttempt({
    attempt: { epoch: 1, tag, sessionTag, expectedConvId: '', isFollowupRound: false, deliveryRevision: 1, eventSeqBaseline: 0 },
    driver: {
      async getSubmissionSnapshot() {
        return {
          ok: true,
          complete: true,
          newChat: false,
          selectedConvId: 'wrong',
          selectionState: 'selected',
          md: `- [0] AXWindow (Gemini - [GD:other99999-abc] quote [GD:${tag}])\n- [1] AXHeading ([GD:${tag}] task)\n- [2] AXButton ([GD:other99999-abc] quote [GD:${tag}]) [id=sidebar.conversation.wrong selected]`,
          rows: wrongRows
        };
      }
    },
    tracker,
    hasDelivery: () => false,
    verifyPane: verifyPaneSubmission,
    foreignIds,
    liveVerifyMs: 30,
    totalVerifyMs: 60,
    axProbeTimeoutMs: 30
  });
  assert.equal(res1.confirmed, false);
  assert.ok(foreignIds.has('wrong'), 'mixed-tag row must be marked foreign');
  assert.ok(foreignIds.has('foreign_non_selected'), 'non-selected foreign row must be persisted in foreignIds');

  // Even if `wrong` later changes title to a Chinese summary without `[GD:other]`, it stays excluded.
  recordForeignSidebarRows([{ index: 0, convId: 'wrong', title: '中文总结标题' }], { exactTag: tag, sessionTag, expectedConvId: '', foreignIds });
  assert.ok(foreignIds.has('wrong'));

  // Turn 2 resume: valid same-session historical Turn 1 tag in sidebar title MUST still be allowed on expectedConvId.
  const t2Foreign = new Set();
  const t2Tag = `${sessionTag}-4444555566:T2`;
  const t2Res = await verifySubmissionAttempt({
    attempt: { epoch: 2, tag: t2Tag, sessionTag, expectedConvId: 'c_same_sess', isFollowupRound: false, deliveryRevision: 1, eventSeqBaseline: 0 },
    driver: {
      async getSubmissionSnapshot() {
        return {
          ok: true,
          complete: true,
          newChat: false,
          selectedConvId: 'c_same_sess',
          selectionState: 'selected',
          md: `- [0] AXWindow (Gemini - [GD:${sessionTag}-oldrun1234] First turn)\n- [1] AXHeading ([GD:${t2Tag}] Continue)\n- [2] AXButton ([GD:${sessionTag}-oldrun1234] First turn) [id=sidebar.conversation.c_same_sess selected]\n- [3] AXButton ([GD:other12345-xyz] Foreign) [id=sidebar.conversation.c_foreign_other]`,
          rows: [
            { index: 0, convId: 'c_same_sess', title: `[GD:${sessionTag}-oldrun1234] First turn` },
            { index: 1, convId: 'c_foreign_other', title: '[GD:other12345-xyz] Foreign' }
          ]
        };
      }
    },
    tracker: createSubmissionSignalTracker(),
    hasDelivery: () => false,
    verifyPane: verifyPaneSubmission,
    foreignIds: t2Foreign,
    liveVerifyMs: 50,
    totalVerifyMs: 100,
    axProbeTimeoutMs: 50
  });
  assert.equal(t2Res.confirmed, true);
  assert.equal(t2Res.convId, 'c_same_sess');
  assert.ok(!t2Foreign.has('c_same_sess'));
  assert.ok(t2Foreign.has('c_foreign_other'), 'other sidebar foreign row must be recorded even when verifyPane hits early');
});

test('P1-3: with default thinkingReader enabled, final rebind awaits initial lockCheck when unlocked and skips AX when genuinely locked', async t => {
  for (const [screenLocked, doneStatus] of [[false, 'completed'], [false, 'input_required'], [true, 'completed']]) {
    const root = makeTempDir(t);
    const host = createFakeHost();
    let capturedTag = '';
    let snapshotCalls = 0;
    let lockedNow = false;
    const boundIds = [];

    const driver = {
      async dispatchNewTask(args) {
        capturedTag = args.text.match(/\[GD:([^\]]+)\]/)?.[1] || '';
        // Transition to locked after dispatch attempt begins so pre-dispatch lock sentinel does not short-circuit.
        lockedNow = screenLocked;
        throw Object.assign(new Error('send-unknown'), { code: 'send-unknown', submissionUnconfirmed: true });
      },
      async getSubmissionSnapshot() {
        snapshotCalls += 1;
        return {
          ok: true,
          complete: true,
          newChat: false,
          selectedConvId: 'c_rebind_p13',
          selectionState: 'selected',
          md: `- [0] AXWindow (Gemini - 中文标题)\n- [1] AXHeading ([GD:${capturedTag}] task)\n- [2] AXButton (中文标题) [id=sidebar.conversation.c_rebind_p13 selected]`,
          rows: [{ index: 0, convId: 'c_rebind_p13', title: '中文标题' }]
        };
      }
    };

    const backend = createGeminiDesktopBackend({
      paths: getDataPaths(root),
      driver,
      // Non-null thinkingReader triggers `locked = Boolean(thinkingStream)` default behavior!
      thinkingReader: { async read() { return null; } },
      isScreenLocked: async () => {
        await new Promise(r => setTimeout(r, 15));
        return lockedNow;
      },
      notify() {},
      hostController: host.hostController,
      submissionVerify: { liveVerifyMs: 200, totalVerifyMs: 1000, axProbeTimeoutMs: 50 },
      watchOutbox(dir, cb) {
        const { nonce } = readTaskMeta(dir);
        // Write valid DONE immediately so outbox confirms before AX can verify!
        writeDone(dir, {
          taskId: `gd_p13_${screenLocked}_${doneStatus}`,
          turn: 1,
          nonce,
          status: doneStatus,
          result: doneStatus === 'completed' ? 'fast-done' : '',
          ...(doneStatus === 'input_required' ? { question: '需要确认目录' } : {})
        });
        const ev = new EventEmitter();
        ev.on('change', cb);
        ev.close = () => {};
        return ev;
      }
    });

    const result = await backend.execute({
      sessionId: `gd_p13_${screenLocked}_${doneStatus}`,
      runId: `run_p13_${screenLocked}_${doneStatus}`,
      turn: 1,
      isResume: false,
      prompt: 'fast delivery before ax',
      permission: 'read-only',
      settings: { platforms: { 'gemini-desktop': {} } },
      model: 'neon',
      effectiveCwd: root,
      images: [],
      registerAbortHandler() {},
      async onBackendSessionId(id) { boundIds.push(id); },
      async onUsage() {},
      onEvent() {},
      onStatusLine() {}
    });

    assert.equal(result.status, doneStatus);
    if (doneStatus === 'completed') assert.equal(result.finalText, 'fast-done');
    if (screenLocked) {
      assert.deepEqual(boundIds, [], 'truly locked screen must skip AX final rebind');
      assert.equal(snapshotCalls, 0, 'truly locked screen must make 0 AX snapshot calls');
    } else {
      assert.deepEqual(boundIds, ['c_rebind_p13'], `unlocked screen (${doneStatus}) with thinkingReader enabled must bind once before completing`);
      assert.equal(snapshotCalls, 1, `unlocked screen (${doneStatus}) must perform final AX rebind once`);
    }
  }
});

test('P1-4: synchronous throws from getSubmissionSnapshot or getSidebar never cause unhandledRejection and still wake on host event', async () => {
  for (const method of ['getSubmissionSnapshot', 'getSidebar']) {
    const tracker = createSubmissionSignalTracker();
    const attempt = { epoch: 1, tag: 't_sync', sessionTag: 's_sync', expectedConvId: '', isFollowupRound: false, deliveryRevision: 1, eventSeqBaseline: 0 };
    const driver = {
      [method]() {
        throw new Error(`sync boom in ${method}`);
      }
    };
    setTimeout(() => {
      tracker.recordHostEvent({ auth_source: 'run-token', delivery_revision: 1, tool: 'fs_read', phase: 'start' });
    }, 25);

    const res = await verifySubmissionAttempt({
      attempt,
      driver,
      tracker,
      hasDelivery: () => false,
      foreignIds: new Set(),
      liveVerifyMs: 1000,
      totalVerifyMs: 2000,
      axProbeTimeoutMs: 200
    });
    assert.equal(res.confirmed, true, `must confirm via host event after sync throw in ${method}`);
    assert.equal(res.source, 'host-authenticated');
  }
});

test('P1-2b: mixed, truncated, and suffixed Turn-1 sidebar tags are rejected uniformly across verify, rebind, and desktopStop', async t => {
  const tag = 'a1b2c3d4e5-1111222233';
  const sessionTag = 'a1b2c3d4e5';
  const badTitles = [
    `[GD:${tag}] [GD:other99999-abc]`,
    `[GD:${tag}] [GD:other99999…`,
    `[GD:${tag}] [GD:${tag}:T2]`
  ];

  for (const title of badTitles) {
    const rows = [{ index: 0, convId: 'wrong_conv', title }];
    // 1. exactSidebarHit (verify & no-baseline rebind)
    assert.equal(exactSidebarHit(rows, { exactTag: tag, sessionTag, expectedConvId: '', foreignIds: new Set() }), null, title);
    // 2. pickNewConversation (baseline rebind, both with and without summary fallback)
    assert.equal(pickNewConversation(rows, new Set(), tag, false, new Set()), null, title);
    assert.equal(pickNewConversation(rows, new Set(), tag, true, new Set()), null, title);
    // 3. desktopStop (cancellation locator) must make 0 stopConversation calls
    let stopCalls = 0;
    const stopProof = await desktopStop({
      async getSidebar() { return rows; },
      async stopConversation() { stopCalls += 1; return { ok: true, stopped: true }; }
    }, { shortTag: tag, runTag: tag, convId: '', foreignIds: [] }, '/tmp/task');
    assert.equal(stopProof, null, title);
    assert.equal(stopCalls, 0, `desktopStop must never stop wrong_conv for ${title}`);
  }

  // 4. End-to-end rebind via backend.execute (both with and without sidebarBefore baseline): 0 wrong bindings!
  for (const title of badTitles) {
    for (const withBaseline of [false, true]) {
      const root = makeTempDir(t);
      const host = createFakeHost();
      const boundIds = [];
      let capturedTag = '';

      const driver = {
        async dispatchNewTask(args) {
          capturedTag = args.text.match(/\[GD:([^\]]+)\]/)?.[1] || '';
          throw Object.assign(new Error('send-unknown'), {
            code: 'send-unknown',
            submissionUnconfirmed: true,
            ...(withBaseline ? { sidebarBefore: ['old_chat'] } : {})
          });
        },
        async getSidebar() {
          const bad = title.replaceAll(tag, capturedTag);
          return [{ index: 0, convId: 'wrong_rebind', title: bad }];
        }
      };

      const backend = createGeminiDesktopBackend({
        paths: getDataPaths(root),
        driver,
        thinkingReader: null,
        isScreenLocked: async () => false,
        notify() {},
        hostController: host.hostController,
        submissionVerify: { liveVerifyMs: 100, totalVerifyMs: 300, axProbeTimeoutMs: 50 },
        watchOutbox(dir, cb) {
          const { nonce } = readTaskMeta(dir);
          writeDone(dir, { taskId: `gd_p12b_${withBaseline}`, turn: 1, nonce, status: 'completed', result: 'ok-without-wrong-bind' });
          const ev = new EventEmitter();
          ev.on('change', cb);
          ev.close = () => {};
          return ev;
        }
      });

      const result = await backend.execute({
        sessionId: `gd_p12b_${withBaseline}`,
        runId: `run_p12b_${withBaseline}`,
        turn: 1,
        isResume: false,
        prompt: 'ensure no wrong bind',
        permission: 'read-only',
        settings: { platforms: { 'gemini-desktop': {} } },
        model: 'neon',
        effectiveCwd: root,
        images: [],
        registerAbortHandler() {},
        async onBackendSessionId(id) { boundIds.push(id); },
        async onUsage() {},
        onEvent() {},
        onStatusLine() {}
      });

      assert.equal(result.status, 'completed');
      assert.equal(result.finalText, 'ok-without-wrong-bind');
      assert.deepEqual(boundIds, [], `must bind 0 times for ${title} (withBaseline=${withBaseline})`);
    }
  }
});
