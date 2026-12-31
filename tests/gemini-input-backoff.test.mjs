import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canRetryInputBusy, submitWithInputBackoff } from '../src/backends/gemini-desktop/busy-wait.mjs';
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
  assert.ok(asked[0] <= 1500 && asked[2] <= 5500, String(asked));
  assert.ok(metrics.inputBusyWaitMs < 3000, 'the plain schedule would take 12 seconds');
  assert.match(lines[0], /键鼠活跃.*等你停手就继续/);
  assert.equal(isGeminiNoiseStep(lines[0]), false);
});

test('a helper that cannot watch the input leaves the plain wait', async t => {
  const { result, metrics } = await runTurn(t, 'new', 'retry', { waitForInputPause: async () => { throw Error('unknown command'); } });
  assert.equal(result.status, 'completed', result.stack ?? JSON.stringify(result));
  assert.ok(metrics.inputBusyWaitMs >= 1900);
});
