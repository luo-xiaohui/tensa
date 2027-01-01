import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  canRetryInputBusy,
  canRetryTransientBeforeSend,
  submitWithInputBackoff,
  submitWithTransientRetry
} from '../src/backends/gemini-desktop/busy-wait.mjs';
import { DesktopRuntime } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { createNativeDriver, isZeroMutationFailure } from '../src/backends/gemini-desktop/native-driver.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { failureEvidence, failureHint } from '../src/shared/failure-guide.mjs';
import { geminiStatusText, isGeminiNoiseStep } from '../src/ui/native/gemini-display.mjs';

const busy = {
  ok: false, code: 'input-busy', stage: 'prepare', phase: 'before-send', uiMutated: false,
  navigationAttempted: false, modelSwitchAttempted: false, inputBusyRetrySafe: true,
  pasteAttempted: false, folderMutationAttempted: false, folderSelectionAttempted: false,
  folderConnected: false, readComplete: true, menuClosed: true, attachmentCount: 0, stillUploading: false
};
const sent = { ok: true, submitted: true, convId: 'target', started: true };
const navigated = { ...busy, uiMutated: true, navigationAttempted: true };

test('only an untouched prepare or explicitly safe navigation can be repeated', async () => {
  assert.ok(canRetryInputBusy(busy));
  assert.ok(canRetryInputBusy(navigated));
  assert.equal(isZeroMutationFailure({ ...busy, fallbackSafe: true }), false);
  for (const field of ['stage', 'phase', 'uiMutated', 'pasteAttempted', 'folderMutationAttempted',
    'folderSelectionAttempted', 'readComplete', 'menuClosed', 'attachmentCount', 'stillUploading']) {
    assert.equal(canRetryInputBusy({ ...busy, [field]: undefined }), false, field);
  }
  for (const override of [
    { ok: true }, { code: 'conversation-busy' }, { stage: 'send' }, { phase: 'after-send' },
    { textWritten: true }, { submitted: true }, { submissionUnconfirmed: true }, { pressReported: false },
    { sendState: 'unknown' }, { sendState: 'sent' }, { pasteAttempted: true }, { pastedCount: 1 },
    { pastedCount: -1 }, { pasteState: 'confirmed' }, { folderMutationAttempted: true },
    { folderSelectionAttempted: true }, { folderConnected: true }, { readComplete: false },
    { menuClosed: false }, { attachmentCount: 1 }, { stillUploading: true }, { modelSwitchAttempted: true },
    { inputBusyRetrySafe: false }, { navigationAttempted: false }, { inputBusyRetrySafe: undefined }
  ]) {
    const refusal = { ...navigated, ...override };
    assert.equal(canRetryInputBusy(refusal), false, JSON.stringify(override));
    assert.equal(await submitWithInputBackoff({ attempt: () => refusal, onWait: assert.fail }), refusal);
  }
});

for (const method of ['dispatchNewTask', 'replyToConversation']) {
  test(method + ' releases the real GUI lock and preserves prepare evidence', async () => {
    const runtime = new DesktopRuntime({ checkPreflight: async () => ({ checkedAt: Date.now() }) });
    runtime.cachedWindow = { pid: 42, windowId: 7 };
    const order = [];
    const driver = createNativeDriver(runtime, {
      runHelper: async (cmd, args, opts) => {
        assert.equal(opts.signal, null, 'never lose the folder receipt');
        assert.ok(runtime.isGuiLocked());
        order.push(cmd);
        return { ...navigated, sendState: 'not-sent', pressReported: null };
      }
    });
    const signal = new AbortController().signal;
    const invoke = queueSignal => driver[method]({ text: 'x', convId: 'target', connectFolders: ['/tmp'], signal, queueSignal });
    const result = await submitWithInputBackoff({
      signal, maxRetries: 1, attempt: invoke,
      sleep: async () => {
        assert.equal(runtime.isGuiLocked(), false);
        await runtime.withGuiLock(() => order.push('other'));
      }
    }).catch(err => err);
    assert.deepEqual(order, ['prepare', 'other', 'prepare']);
    assert.equal(result instanceof Error, method === 'dispatchNewTask');
    assert.ok(canRetryInputBusy(result));
    assert.equal(result.sendState, 'not-sent');
    assert.equal(result.pressReported, null);
    assert.equal(result.error ?? result.message, failureHint('input-busy'));
    assert.match(failureHint('input-busy'), /停下键鼠操作 2–3 秒/);
  });

  test(method + ' uses only the task signal once the lock is acquired', async () => {
    const runtime = new DesktopRuntime({ checkPreflight: async () => ({ checkedAt: Date.now() }) });
    runtime.cachedWindow = { pid: 42, windowId: 7 };
    const queue = new AbortController(), task = new AbortController();
    const signals = [];
    const driver = createNativeDriver(runtime, {
      checkSessionState: async ({ signal }) => {
        signals.push(signal);
        queue.abort();
        return { ok: true, ready: true, locked: false, displayAsleep: false, onConsole: true };
      },
      runHelper: async () => busy
    });
    const receipt = await driver[method]({ text: 'x', convId: 'target', connectFolders: ['/tmp'],
      signal: task.signal, queueSignal: queue.signal }).catch(err => err);
    assert.equal(receipt.code, 'input-busy');
    assert.ok(signals.length && signals.every(s => s === task.signal));
  });

  test(method + ' queue expiry restores the exact refusal without cancelling the lock owner', async () => {
    const runtime = new DesktopRuntime();
    const driver = createNativeDriver(runtime, { runHelper: assert.fail });
    const signal = new AbortController().signal;
    const first = method === 'dispatchNewTask' ? Object.assign(Error('busy'), busy) : busy;
    let attempts = 0;
    await runtime.withGuiLock(async () => {
      const result = await submitWithInputBackoff({
        signal, now: () => 0, deadline: 100, backoffMs: [0], sleep: async () => {},
        attempt: queueSignal => {
          if (++attempts === 1) {
            if (first instanceof Error) throw first;
            return first;
          }
          return driver[method]({ text: 'x', convId: 'target', connectFolders: ['/tmp'], signal, queueSignal });
        }
      }).catch(err => err);
      assert.equal(result, first);
      assert.equal(attempts, 2);
      assert.ok(runtime.isGuiLocked());
      assert.equal(signal.aborted, false);
    });
  });
}

test('eight retries and the elapsed budget each bound the wait', async () => {
  for (const cost of [0, 40_000]) {
    let clock = 0;
    const waits = [];
    const receipt = await submitWithInputBackoff({
      now: () => clock, sleep: async ms => { waits.push(ms); clock += ms; },
      attempt: () => { clock += cost; return busy; }
    });
    assert.equal(receipt, busy);
    assert.deepEqual(waits, cost ? [2000, 4000] : [2000, 4000, 6000, 8000, 10000, 10000, 10000, 10000]);
  }
});

test('user cancellation interrupts a long sleep immediately', async () => {
  const user = new AbortController();
  const start = performance.now();
  await assert.rejects(submitWithInputBackoff({
    attempt: () => busy, signal: user.signal, onWait: () => setTimeout(() => user.abort(), 10), onRetry: assert.fail
  }), { code: 'ABORT_ERR' });
  assert.ok(performance.now() - start < 1000);
});

async function runTurn(t, mode, outcome, { waitForInputPause, refusals = 1 } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'input-backoff-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const album = mode === 'album', resume = mode === 'reply', turn = resume ? 2 : 1;
  if (album) {
    mkdirSync(join(root, 'shots'));
    for (let i = 0; i < 10; i++) writeFileSync(join(root, 'shots', i + '.png'),
      Buffer.concat([Buffer.from('89504e470d0a1a0a00000000', 'hex'), Buffer.from([i])]));
  }
  let out, wake, rotations = 0;
  const events = [], lines = [], sends = [];
  const file = name => join(out, '..', name);
  const nonce = () => readFileSync(file('TASK.md'), 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
  const deliver = (status = 'completed') => {
    writeFileSync(join(out, 'RESULT.md'), status === 'completed' ? 'finished' : 'first eight');
    writeFileSync(join(out, 'DONE.json'), JSON.stringify({
      task_id: 'gd', turn, handoff_nonce: nonce(), status,
      ...(status === 'input_required' && { requested_images: ['shots/8.png', 'shots/9.png'] })
    }));
    wake('change', 'DONE.json');
  };
  const send = async args => {
    sends.push({ text: args.text, images: args.images?.length, nonce: album ? nonce() : '' });
    if (sends.length <= refusals || outcome === 'exhaust') {
      if (mode === 'new') throw Object.assign(Error('busy'), busy);
      return navigated;
    }
    deliver();
    return sent;
  };
  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root), thinkingReader: null, isScreenLocked: async () => false, notify() {},
    budgetClock: { hardTimeoutMs: outcome === 'exhaust' ? 31_000 : 120_000 },
    driver: {
      dispatchNewTask: album ? async () => sent : send,
      replyToConversation: send, getSidebar: async () => [], ...(waitForInputPause && { waitForInputPause })
    },
    adminClient: {
      paths: { eventsJsonl: join(root, 'log') },
      issueRun: async () => ({ run_token: 'test-run-token', run_secret: 'test-run-secret', receipt_bound: album }),
      renewRun: async () => { rotations++; },
      revokeRun: async () => ({ state: 'drained', still_alive: [], in_flight_calls: 0 })
    },
    watchOutbox(dir, cb) {
      out = dir;
      wake = cb;
      if (album) deliver('input_required');
      return Object.assign(new EventEmitter(), { close() {} });
    }
  });
  const result = await backend.execute({
    sessionId: 'gd', runId: 'run', turn, isResume: resume, backendSessionId: resume ? 'target' : '',
    prompt: 'check', permission: 'read-only', model: 'neon', effectiveCwd: root, images: album ? ['shots/'] : [],
    settings: { platforms: { 'gemini-desktop': { folderAccess: 'workspace', tempImageView: false } } },
    registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {},
    onEvent: event => events.push(event),
    onStatusLine(text, phase) {
      if (phase !== 'retrying') return;
      lines.push(text);
      if (outcome === 'late') setTimeout(deliver, 10);
    }
  }).catch(err => err);
  if (album) {
    assert.equal(rotations, 1);
    assert.equal(readFileSync(file('RESULT-1.md'), 'utf8'), 'first eight');
    assert.equal(JSON.parse(readFileSync(file('DONE-1.json'))).status, 'input_required');
    assert.equal(sends[0].images, 2);
    assert.match(sends[0].text, /:I1\]/);
  }
  return { result, lines, sends, evidence: failureEvidence(events),
    metrics: out && JSON.parse(readFileSync(file('dispatch.json'))).metrics };
}

for (const mode of ['new', 'reply', 'album']) {
  test(mode + ' repeats only the refused message, with visible progress and separate telemetry', async t => {
    const { result, sends, lines, metrics } = await runTurn(t, mode, 'retry');
    assert.equal(result.status, 'completed', result.stack ?? JSON.stringify(result));
    assert.equal(result.finalText, 'finished');
    assert.equal(sends.length, 2);
    assert.deepEqual(sends[0], sends[1]);
    assert.match(lines[0], /键鼠活跃.*1\/8，2 秒后/);
    assert.match(lines[1], /重新检查 Gemini 窗口和输入框/);
    for (const line of lines) {
      assert.equal(isGeminiNoiseStep(line), false);
      assert.equal(geminiStatusText(line), line);
    }
    assert.deepEqual([metrics.inputBusyRefusals, metrics.inputBusyRetries, metrics.inputBusyExhausted,
      metrics.busyWaitMs, metrics.busyRetries], [1, 1, false, 0, 0]);
    assert.ok(metrics.inputBusyWaitMs >= 1900);
  });

  test(mode + ' preserves refusal evidence when only the hard budget reserve remains', async t => {
    const { result, sends, evidence, metrics } = await runTurn(t, mode, 'exhaust');
    assert.equal(result.code || result.errorCode, 'input-busy', result.stack ?? JSON.stringify(result));
    assert.equal(sends.length, 1);
    assert.equal(evidence.sent, mode === 'album' ? 'followup-not-sent' : 'not-sent');
    assert.equal(evidence.stage, 'prepare');
    if (metrics) assert.equal(metrics.inputBusyExhausted, true);
  });
}

test('a verified DONE.json wakes backoff and prevents another send', async t => {
  const { result, sends, metrics } = await runTurn(t, 'reply', 'late');
  assert.equal(result.status, 'completed', result.stack ?? JSON.stringify(result));
  assert.equal(result.finalText, 'finished');
  assert.equal(sends.length, 1);
  assert.ok(metrics.inputBusyWaitMs < 1500);
});

test('a pause in typing is used at once, however often it is interrupted', async t => {
  const asked = [];
  const { result, sends, lines, metrics } = await runTurn(t, 'new', 'retry', { refusals: 3,
    async waitForInputPause({ maxMs, signal }) { asked.push(maxMs); assert.ok(signal); return true; } });
  assert.equal(result.status, 'completed', result.stack ?? JSON.stringify(result));
  assert.equal(sends.length, 4);
  assert.equal(asked.length, 3);
  // A timer may fire a millisecond early, which leaves that much more to wait.
  assert.ok(asked[0] <= 1550 && asked[2] <= 5550, String(asked));
  assert.ok(metrics.inputBusyWaitMs < 3000, 'the plain schedule would take 12 seconds');
  assert.match(lines[0], /键鼠活跃.*等你停手就继续/);
  assert.equal(isGeminiNoiseStep(lines[0]), false);
});

test('a helper that cannot watch the input leaves the plain wait', async t => {
  const { result, metrics } = await runTurn(t, 'new', 'retry', { waitForInputPause: async () => { throw Error('unknown command'); } });
  assert.equal(result.status, 'completed', result.stack ?? JSON.stringify(result));
  assert.ok(metrics.inputBusyWaitMs >= 1900);
});

test('C6-2: canRetryTransientBeforeSend allows only prepare-stage interface-incomplete failures with explicit navigationOnlyMutation', () => {
  const base = {
    ok: false, code: 'tree-incomplete', stage: 'prepare', phase: 'before-send', submitted: false,
    uiMutated: false, navigationAttempted: false, navigationOnlyMutation: false, textWritten: false,
    pasteAttempted: false, pastedCount: 0, folderMutationAttempted: false, folderSelectionAttempted: false
  };
  for (const code of [
    'tree-incomplete', 'snapshot-failed', 'inspect-failed', 'pre-send-ax-error', 'context-unstable'
  ]) {
    assert.equal(canRetryTransientBeforeSend({ ...base, code }), true, code);
  }
  // Navigation-only mutation is safe to retry ONLY when Swift explicitly emits navigationOnlyMutation: true
  assert.equal(canRetryTransientBeforeSend({ ...base, uiMutated: true, navigationAttempted: true, navigationOnlyMutation: true }), true);
  // Blocked cases
  for (const bad of [
    { ok: true },
    { stage: 'send' },
    { stage: undefined },
    { stage: 'snapshot' },
    { code: 'composer-not-mounted' },
    { code: 'no-textarea' },
    { code: 'new-chat-failed' },
    { code: 'no-new-chat' },
    { code: 'task-mode-missing' },
    { code: 'folder-connect-failed' },
    { code: 'folder-menu-missing' },
    { code: 'draft-present' },
    { code: 'folder-present' },
    { code: 'approval-pending' },
    { code: 'selection-unconfirmed' },
    { code: 'send-not-ready' },
    { code: 'input-busy' },
    { code: 'conversation-busy' },
    { phase: 'after-send', submitted: undefined },
    { submitted: true },
    { submissionUnconfirmed: true },
    { sendState: 'unknown' },
    { textWritten: true },
    { pasteAttempted: true },
    { pastedCount: 1 },
    { pasteState: 'pasted' },
    { folderMutationAttempted: true },
    { folderSelectionAttempted: true },
    { folderConnected: true },
    { uiMutated: true, navigationAttempted: false, navigationOnlyMutation: true },
    { uiMutated: true, navigationAttempted: true, navigationOnlyMutation: false },
    { uiMutated: true, navigationAttempted: true, navigationOnlyMutation: undefined },
    { uiMutated: true, navigationAttempted: true, navigationOnlyMutation: true, modelSwitchAttempted: true },
    { uiMutated: true, navigationAttempted: true, navigationOnlyMutation: true, menuClosed: false },
    { uiMutated: undefined }
  ]) {
    assert.equal(canRetryTransientBeforeSend({ ...base, ...bad }), false, JSON.stringify(bad));
  }
});

test('C6-2: submitWithTransientRetry retries at most once outside the GUI lock, honors abort, and never retries unsafe failures', async () => {
  const runtime = new DesktopRuntime({ checkPreflight: async () => ({ checkedAt: Date.now() }) });
  const navTreeIncomplete = {
    ok: false, code: 'tree-incomplete', reason: 'timed-out', stage: 'prepare', phase: 'before-send', submitted: false,
    uiMutated: true, navigationAttempted: true, navigationOnlyMutation: true, textWritten: false, pasteAttempted: false,
    folderMutationAttempted: false, folderSelectionAttempted: false
  };

  // 1. Retries once after releasing GUI lock and succeeds
  const order = [];
  const delays = [];
  let calls = 0;
  const okRes = await submitWithTransientRetry({
    attempt: () => runtime.withGuiLock(async () => {
      calls++;
      order.push(`attempt-${calls}`);
      return calls === 1 ? navTreeIncomplete : sent;
    }),
    sleep: async ms => {
      delays.push(ms);
      assert.equal(runtime.isGuiLocked(), false, 'must release GUI lock during wait');
      await runtime.withGuiLock(() => order.push('other-task'));
    }
  });
  assert.equal(okRes, sent);
  assert.deepEqual(order, ['attempt-1', 'other-task', 'attempt-2']);
  assert.equal(delays.length, 1);
  assert.ok(delays[0] >= 1500 && delays[0] <= 2500, `delay ${delays[0]} must be 1500..2500ms`);

  // 2. Hard cap of 1 retry even if second attempt also fails
  let count2 = 0;
  const failRes = await submitWithTransientRetry({
    attempt: async () => { count2++; return navTreeIncomplete; },
    sleep: async () => {}
  });
  assert.equal(count2, 2);
  assert.equal(failRes, navTreeIncomplete);

  // 3. User cancellation during wait stops immediately without retrying
  const ac = new AbortController();
  let count3 = 0;
  await assert.rejects(
    submitWithTransientRetry({
      signal: ac.signal,
      attempt: async () => { count3++; return navTreeIncomplete; },
      onWait: () => setTimeout(() => ac.abort(), 10)
    }),
    { code: 'ABORT_ERR' }
  );
  assert.equal(count3, 1);

  // 4. Unsafe failure (send stage, missing navigationOnlyMutation, textWritten, or non-navigation uiMutated) never retries
  for (const unsafe of [
    { ...navTreeIncomplete, stage: 'send' },
    { ...navTreeIncomplete, navigationOnlyMutation: undefined },
    { ...navTreeIncomplete, navigationOnlyMutation: false },
    { ...navTreeIncomplete, textWritten: true },
    { ...navTreeIncomplete, navigationAttempted: false }
  ]) {
    let count4 = 0;
    const res = await submitWithTransientRetry({
      attempt: async () => { count4++; return unsafe; },
      onWait: assert.fail
    });
    assert.equal(count4, 1);
    assert.equal(res, unsafe);
  }
});

test('C6-2 & C6-3: backend auto-retries prepare-stage navigation-only tree-incomplete once, never retries send-stage, and checks hard budget before send', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'transient-retry-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const navIncomplete = {
    ok: false, code: 'tree-incomplete', reason: 'timed-out', stage: 'prepare', phase: 'before-send',
    submitted: false, uiMutated: true, navigationAttempted: true, navigationOnlyMutation: true, textWritten: false,
    pasteAttempted: false, folderMutationAttempted: false, folderSelectionAttempted: false
  };

  // Scenario A: reply hits prepare-stage tree-incomplete once, retries once with convId intact and succeeds
  let outA, wakeA;
  const sendsA = [];
  const backendA = createGeminiDesktopBackend({
    paths: getDataPaths(root), thinkingReader: null, isScreenLocked: async () => false, notify() {},
    budgetClock: { hardTimeoutMs: 120_000 },
    driver: {
      dispatchNewTask: async () => sent,
      replyToConversation: async args => {
        sendsA.push({ convId: args.convId, text: args.text });
        if (sendsA.length === 1) return navIncomplete;
        const nonce = readFileSync(join(outA, '..', 'TASK.md'), 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
        writeFileSync(join(outA, 'RESULT.md'), 'retried ok');
        writeFileSync(join(outA, 'DONE.json'), JSON.stringify({ task_id: 'gd-a', turn: 2, handoff_nonce: nonce, status: 'completed' }));
        wakeA('change', 'DONE.json');
        return sent;
      },
      getSidebar: async () => []
    },
    adminClient: {
      paths: { eventsJsonl: join(root, 'log-a') },
      issueRun: async () => ({ run_token: 'tok', run_secret: 'sec', receipt_bound: false }),
      revokeRun: async () => ({ state: 'drained', still_alive: [], in_flight_calls: 0 })
    },
    watchOutbox(dir, cb) { outA = dir; wakeA = cb; return Object.assign(new EventEmitter(), { close() {} }); }
  });
  const resA = await backendA.execute({
    sessionId: 'gd-a', runId: 'run-a', turn: 2, isResume: true, backendSessionId: 'target',
    prompt: 'continue', permission: 'read-only', model: 'neon', effectiveCwd: root, images: [],
    settings: { platforms: { 'gemini-desktop': { folderAccess: 'off' } } },
    registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {},
    onEvent() {}, onStatusLine() {}
  });
  assert.equal(resA.status, 'completed');
  assert.equal(resA.finalText, 'retried ok');
  assert.equal(sendsA.length, 2);
  assert.equal(sendsA[1].convId, 'target');

  // Scenario B: new task fails twice -> stops after 1 retry, emits dispatch error without '(failed)' and with toolKind:'other'
  const eventsB = [];
  let sendsB = 0;
  const backendB = createGeminiDesktopBackend({
    paths: getDataPaths(root), thinkingReader: null, isScreenLocked: async () => false, notify() {},
    budgetClock: { hardTimeoutMs: 120_000 },
    driver: {
      dispatchNewTask: async () => { sendsB++; throw Object.assign(Error('tree incomplete'), navIncomplete); },
      replyToConversation: async () => sent,
      getSidebar: async () => []
    },
    adminClient: {
      paths: { eventsJsonl: join(root, 'log-b') },
      issueRun: async () => ({ run_token: 'tok', run_secret: 'sec', receipt_bound: false }),
      revokeRun: async () => ({ state: 'drained', still_alive: [], in_flight_calls: 0 })
    },
    watchOutbox() { return Object.assign(new EventEmitter(), { close() {} }); }
  });
  await assert.rejects(
    () => backendB.execute({
      sessionId: 'gd-b', runId: 'run-b', turn: 1, isResume: false, backendSessionId: '',
      prompt: 'new task', permission: 'read-only', model: 'neon', effectiveCwd: root, images: [],
      settings: { platforms: { 'gemini-desktop': { folderAccess: 'off' } } },
      registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {},
      onEvent: ev => eventsB.push(ev), onStatusLine() {}
    }),
    { code: 'tree-incomplete' }
  );
  assert.equal(sendsB, 2, 'must retry at most once');
  const dispatchErr = eventsB.find(e => e.type === 'tool_call_update' && e.itemId === 'dispatch:1');
  assert.ok(dispatchErr, 'must emit dispatch tool_call_update on error');
  assert.equal(dispatchErr.payload.toolKind, 'other');
  assert.equal(dispatchErr.payload.actionLabel, '派发任务');
  assert.notEqual(dispatchErr.payload.target, '(failed)');
  assert.equal(dispatchErr.payload.target, 'tree-incomplete');
  assert.equal(failureEvidence(eventsB)?.reason, 'timed-out');

  // Scenario C: send-stage failure is NEVER retried even when code is tree-incomplete
  let sendsC = 0;
  const backendC = createGeminiDesktopBackend({
    paths: getDataPaths(root), thinkingReader: null, isScreenLocked: async () => false, notify() {},
    budgetClock: { hardTimeoutMs: 120_000 },
    driver: {
      dispatchNewTask: async () => { sendsC++; throw Object.assign(Error('send stage fail'), { ...navIncomplete, stage: 'send' }); },
      replyToConversation: async () => sent,
      getSidebar: async () => []
    },
    adminClient: {
      paths: { eventsJsonl: join(root, 'log-c') },
      issueRun: async () => ({ run_token: 'tok', run_secret: 'sec', receipt_bound: false }),
      revokeRun: async () => ({ state: 'drained', still_alive: [], in_flight_calls: 0 })
    },
    watchOutbox() { return Object.assign(new EventEmitter(), { close() {} }); }
  });
  await assert.rejects(
    () => backendC.execute({
      sessionId: 'gd-c', runId: 'run-c', turn: 1, isResume: false, backendSessionId: '',
      prompt: 'new task', permission: 'read-only', model: 'neon', effectiveCwd: root, images: [],
      settings: { platforms: { 'gemini-desktop': { folderAccess: 'off' } } },
      registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {},
      onEvent() {}, onStatusLine() {}
    }),
    { code: 'tree-incomplete' }
  );
  assert.equal(sendsC, 1, 'send-stage failure must never be retried');

  // Scenario D: backend passes checkHardBudget to driver, which refuses when remaining hard budget is insufficient
  let sawBudgetCheck = false;
  let budgetNow = 0;
  const backendD = createGeminiDesktopBackend({
    paths: getDataPaths(root), thinkingReader: null, isScreenLocked: async () => false, notify() {},
    budgetClock: { hardTimeoutMs: 60_000, nowMono: () => budgetNow },
    driver: {
      dispatchNewTask: async args => {
        sawBudgetCheck = typeof args.checkHardBudget === 'function';
        assert.equal(sawBudgetCheck, true, 'backend must pass checkHardBudget to driver');
        // Advance clock so remaining hard budget is below BUSY_RESERVE_MS (30_000ms)
        budgetNow = 40_000;
        const refusal = args.checkHardBudget();
        assert.equal(refusal?.code, 'gemini-hard-timeout');
        assert.equal(refusal?.submitted, false);
        throw Object.assign(new Error(refusal.error || 'hard timeout'), refusal);
      },
      replyToConversation: async () => sent,
      getSidebar: async () => []
    },
    adminClient: {
      paths: { eventsJsonl: join(root, 'log-d') },
      issueRun: async () => ({ run_token: 'tok', run_secret: 'sec', receipt_bound: false }),
      revokeRun: async () => ({ state: 'drained', still_alive: [], in_flight_calls: 0 })
    },
    watchOutbox() { return Object.assign(new EventEmitter(), { close() {} }); }
  });
  await assert.rejects(
    () => backendD.execute({
      sessionId: 'gd-d', runId: 'run-d', turn: 1, isResume: false, backendSessionId: '',
      prompt: 'new task', permission: 'read-only', model: 'neon', effectiveCwd: root, images: [],
      settings: { platforms: { 'gemini-desktop': { folderAccess: 'off' } } },
      registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {},
      onEvent() {}, onStatusLine() {}
    }),
    { code: 'gemini-hard-timeout' }
  );
  assert.equal(sawBudgetCheck, true);
});

test('C6-2 rework: pre-send snapshotUnlocked does not retry inside GUI lock and nativeSend checks hard budget before send', async () => {
  const runtime = new DesktopRuntime({ checkPreflight: async () => ({ checkedAt: Date.now() }) });
  const win = { pid: 101, windowId: 202, bundleId: 'com.google.gemini', startUs: 12345 };
  runtime.cachedWindow = { ...win };

  // 1. dispatchNewTask pre-send snapshot must pass retry: false (single snapshot call inside lock, no in-lock backoff)
  const calls1 = [];
  const driver1 = createNativeDriver(runtime, {
    runHelper: async (cmd) => {
      calls1.push(cmd);
      if (cmd === 'snapshot') {
        return { ok: false, code: 'tree-incomplete', reason: 'timed-out', phase: 'before-send', submitted: false, uiMutated: false };
      }
      throw new Error(`unexpected helper cmd: ${cmd}`);
    }
  });
  await assert.rejects(
    () => driver1.dispatchNewTask({ text: 'hello' }),
    err => err.code === 'tree-incomplete' && err.stage === 'prepare'
  );
  assert.deepEqual(calls1, ['snapshot'], 'pre-send snapshot must not retry inside GUI lock');

  // 2. Hard timeout budget check right before starting send stops immediately without invoking helper send
  const calls2 = [];
  const driver2 = createNativeDriver(runtime, {
    runHelper: async (cmd) => {
      calls2.push(cmd);
      if (cmd === 'snapshot') {
        return { ok: true, md: '', selectedConvId: '', approvalPending: false, draftLength: 0, folders: 0 };
      }
      if (cmd === 'send') {
        throw new Error('send must NOT be invoked when hard budget is exhausted');
      }
      return { ok: true };
    }
  });
  const refusal = { ok: false, code: 'gemini-hard-timeout', phase: 'before-send', submitted: false, uiMutated: false, fallbackSafe: false, error: 'hard budget exhausted' };
  let checkCount = 0;
  await assert.rejects(
    () => driver2.dispatchNewTask({
      text: 'hello',
      checkHardBudget: () => {
        checkCount++;
        return refusal;
      }
    }),
    err => err.code === 'gemini-hard-timeout'
  );
  assert.ok(checkCount >= 1, 'checkHardBudget must be called before send');
  assert.deepEqual(calls2, ['snapshot'], 'helper send must not be called when hard budget is insufficient');

  // 3. Hard timeout budget check after re-acquiring window on fresh-window retry stops before retrying operation
  const calls3 = [];
  let discoverCount = 0;
  let budgetChecks3 = 0;
  const runtime3 = new DesktopRuntime({ checkPreflight: async () => ({ checkedAt: Date.now() }) });
  runtime3.cachedWindow = { ...win };
  const driver3 = createNativeDriver(runtime3, {
    runHelper: async (cmd) => {
      calls3.push(cmd);
      if (cmd === 'snapshot') {
        return { ok: false, code: 'window-lost', phase: 'before-send', submitted: false, uiMutated: false };
      }
      if (cmd === 'discover') {
        discoverCount++;
        return {
          ok: true,
          discoveryComplete: true,
          appCount: 1,
          candidates: [{ ...win, windowId: 303, hasComposer: true, hasSidebar: true, minimized: false, subrole: 'AXStandardWindow', width: 1000, height: 800 }]
        };
      }
      throw new Error(`unexpected helper cmd: ${cmd}`);
    }
  });
  await assert.rejects(
    () => driver3.dispatchNewTask({
      text: 'hello',
      checkHardBudget: () => {
        budgetChecks3++;
        // Allow initial attempt, refuse after fresh window re-acquisition
        return discoverCount > 0 ? refusal : null;
      }
    }),
    err => err.code === 'gemini-hard-timeout'
  );
  assert.equal(discoverCount, 1);
  assert.deepEqual(calls3, ['snapshot', 'discover'], 'must stop right after window re-acquire when hard budget is exhausted');
});

test('transient prepare must preserve missing and conflicting driver evidence', async () => {
  for (const [command, fields] of [
    ['snapshot', { uiMutated: false }],
    ['prepare', {}],
    ['prepare', { phase: 'before-send' }],
    ['prepare', { uiMutated: false, phase: 'after-send', submitted: false }],
    ['prepare', { phase: 'before-send', navigationAttempted: true, navigationOnlyMutation: true }],
    ['prepare', { phase: 'before-send', uiMutated: false, clickedStop: true }]
  ]) {
    const runtime = new DesktopRuntime({ checkPreflight: async () => ({ checkedAt: Date.now() }) });
    runtime.cachedWindow = { pid: 101, windowId: 202, bundleId: 'com.google.gemini', startUs: 12345 };
    const calls = [];
    const driver = createNativeDriver(runtime, { runHelper: async cmd => {
      calls.push(cmd);
      return { ok: false, code: 'tree-incomplete', ...fields };
    } });
    await assert.rejects(submitWithTransientRetry({
      attempt: () => driver.dispatchNewTask({ text: 'hello', memoryIsolated: command === 'prepare' }), sleep: async () => {}
    }), { code: 'tree-incomplete' });
    assert.deepEqual(calls, [command]);
  }
});

test('review: transient retry keeps original failure on inner queue timeout but respects cancellation', async t => {
  const failure = { ...busy, code: 'tree-incomplete' };
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  const run = (cancel, throws) => {
    const user = new AbortController();
    let count = 0;
    return submitWithTransientRetry({
      now: () => 0, deadline: 3000, sleep: async () => {}, signal: user.signal,
      attempt: signal => {
        if (++count === 1) {
          if (throws) throw failure;
          return failure;
        }
        timeout.abort();
        if (cancel) user.abort();
        return submitWithInputBackoff({ signal, attempt: assert.fail });
      }
    });
  };
  assert.equal(await run(true, false), null);
  assert.equal(await run(false, false), failure);
  await assert.rejects(run(false, true), error => error === failure);
});

const inventoryFailure = {
  ok: false, code: 'window-inventory-incomplete', phase: 'before-send', submitted: false,
  uiMutated: false, navigationAttempted: false, modelSwitchAttempted: false, pasteAttempted: false,
  folderSelectionAttempted: false, folderMutationAttempted: false
};

test('inventory retry requires explicit untouched prepare proof', () => {
  const safe = { ...inventoryFailure, stage: 'prepare', untouchedInventory: true, fallbackSafe: false };
  assert.equal(canRetryTransientBeforeSend(safe), true);
  for (const bad of [
    { untouchedInventory: undefined }, { submitted: undefined }, { submitted: true },
    { uiMutated: undefined }, { navigationAttempted: undefined },
    { uiMutated: true, navigationAttempted: true, navigationOnlyMutation: true },
    { stage: 'discover' }, { stage: 'snapshot' }, { stage: 'send' },
    { submissionUnconfirmed: true }, { sendState: 'unknown' }, { pressReported: false },
    { textWritten: true }, { pasteAttempted: true }, { folderMutationAttempted: true },
    { folderSelectionAttempted: true }, { modelSwitchAttempted: true },
    { code: 'gemini-space-window-unreachable' }
  ]) assert.equal(canRetryTransientBeforeSend({ ...safe, ...bad }), false, JSON.stringify(bad));
});

async function runInventory({ receipt = inventoryFailure, failures = 1, reply = false,
  textOnly = false, checkIdentity = false, interrupt, deadline = 10000 } = {}) {
  const runtime = new DesktopRuntime({ checkPreflight: async () => ({ checkedAt: Date.now() }) });
  runtime.cachedWindow = { pid: 42, windowId: 7, expectedStartUs: 5000 };
  const calls = [], conversations = [];
  const driver = createNativeDriver(runtime, {
    identityTimeoutMs: checkIdentity ? 1000 : 0,
    runHelper: async (cmd, args) => {
      calls.push(cmd);
      if (cmd === 'discover') return { ok: true, candidates: [
        { pid: 42, windowId: 7, startUs: 5000, width: 900, height: 700, hasComposer: true, minimized: false }
      ] };
      if (cmd === 'prepare') {
        conversations.push(args.convId);
        return conversations.length <= failures ? receipt : { ok: true };
      }
      if (cmd === 'snapshot') return receipt;
      if (cmd === 'send') return { ok: true, submitted: true, sendState: 'confirmed' };
      assert.fail(cmd);
    }
  });
  const user = new AbortController(), budget = { remaining: 1 };
  let delivered = false, attempt = 0;
  const result = await submitWithTransientRetry({
    budget, now: () => 0, deadline, signal: user.signal, stopped: () => delivered,
    attempt: queueSignal => driver[reply ? 'replyToConversation' : 'dispatchNewTask']({
      text: 'test', ...(reply && { convId: 'target' }), ...(!textOnly && { connectFolders: ['/tmp'] }),
      queueSignal, isRetryAttempt: attempt++ > 0
    }),
    sleep: async ms => {
      assert.equal(ms, 2000);
      assert.equal(runtime.isGuiLocked(), false);
      assert.equal(runtime.cachedWindow, null);
      calls.push('wait');
      if (interrupt === 'cancel') user.abort();
      if (interrupt === 'delivery') delivered = true;
    }
  }).catch(err => {
    if (err.code !== receipt.code) throw err;
    return err;
  });
  return { result, budget, calls, conversations };
}

test('inventory retries once outside GUI lock, rediscovers and sends at most once', async () => {
  const { result, budget, calls } = await runInventory();
  assert.equal(result.submitted, true);
  assert.equal(budget.remaining, 0);
  assert.deepEqual(calls, ['prepare', 'wait', 'discover', 'prepare', 'send']);
  for (const reply of [false, true]) {
    const failed = await runInventory({ reply, failures: 2 });
    assert.equal(failed.result instanceof Error, !reply);
    assert.equal(failed.result.code, inventoryFailure.code);
    assert.equal(failed.result.fallbackSafe, false);
    assert.deepEqual(failed.calls, ['prepare', 'wait', 'discover', 'prepare']);
    if (reply) assert.deepEqual(failed.conversations, ['target', 'target']);
  }
});

test('inventory defaults, navigation, other commands and unreachable windows never prove safety', async () => {
  const missing = Object.keys(inventoryFailure).filter(key => key !== 'code').map(key => {
    const raw = { ...inventoryFailure, untouchedInventory: true };
    delete raw[key];
    return raw;
  });
  for (const receipt of [
    { ok: false, code: inventoryFailure.code }, ...missing,
    { ...inventoryFailure, uiMutated: true, navigationAttempted: true, navigationOnlyMutation: true },
    { ...inventoryFailure, code: 'gemini-space-window-unreachable' }
  ]) {
    const { calls, result } = await runInventory({ receipt });
    assert.equal(result.code, receipt.code);
    assert.equal(result.fallbackSafe, false);
    assert.deepEqual(calls, ['prepare'], JSON.stringify(receipt));
  }
  const snapshot = await runInventory({ textOnly: true, receipt: { ...inventoryFailure, untouchedInventory: true } });
  assert.equal(snapshot.result.code, inventoryFailure.code);
  assert.deepEqual(snapshot.calls, ['snapshot']);
  const confirmed = await runInventory({ failures: 0, checkIdentity: true });
  assert.equal(confirmed.result.submitted, true);
  assert.equal(confirmed.result.identityRefusalCode, inventoryFailure.code);
  assert.deepEqual(confirmed.calls, ['prepare', 'send', 'snapshot']);
});

test('inventory wait respects cancellation, delivery and remaining deadline', async () => {
  for (const interrupt of ['cancel', 'delivery']) {
    const { calls, result } = await runInventory({ interrupt });
    assert.equal(result, null);
    assert.deepEqual(calls, ['prepare', 'wait']);
  }
  const short = await runInventory({ deadline: 1999 });
  assert.deepEqual(short.calls, ['prepare']);
  assert.equal(short.budget.remaining, 1);
});
