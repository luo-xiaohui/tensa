import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { parseConversationState } from '../src/backends/gemini-desktop/ax-parsers.mjs';
import { isZeroMutationFailure, createNativeDriver, selectNativeMainWindow } from '../src/backends/gemini-desktop/native-driver.mjs';

const target = { pid: 42, windowId: 7 };
const thumbnail = { code: 'window-thumbnail', uiMutated: false, submitted: false };
const fallback = () => ({
  cachedWindow: target, withGuiLock: fn => fn(), async ensureIpPreflight() {},
  dispatchNewTask() { assert.fail('unexpected runtime dispatch'); },
  replyToConversation() { assert.fail('unexpected runtime reply'); }
});

test('rollback receipt survives native dispatch error without a replay', async () => {
  for (const [rollbackAttempted, rollbackVerified] of [[true, true], [true, false], [false, false]]) {
    const fb = fallback();
    let sends = 0;
    const driver = createNativeDriver(fb, { async runHelper(command) {
      if (command === 'snapshot') return { ok: true, md: '', draftLength: 0 };
      assert.equal(command, 'send');
      sends++;
      return { ok: false, phase: 'before-send', code: 'send-not-ready', uiMutated: true,
        submitted: false, textWritten: true, rollbackAttempted, rollbackVerified };
    } });
    await assert.rejects(driver.dispatchNewTask({ text: '[GD:abc] test' }),
      { code: 'send-not-ready', rollbackAttempted, rollbackVerified, submitted: false });
    assert.equal(sends, 1);
  }
});

test('either small edge or minimization blocks native discovery, cached snapshot and retries', async () => {
  for (const size of [{ width: 240, height: 701 }, { width: 800, height: 240 },
    { width: 900, height: 600, minimized: true }, { width: 93, height: 120 }]) {
    const candidate = { ...target, ...size, hasComposer: true, title: 'Gemini — Task' };
    assert.equal(selectNativeMainWindow([candidate]).win, null);
    assert.equal(selectNativeMainWindow([candidate, { ...candidate, windowId: 8,
      width: 241, height: 241, minimized: false }]).win.windowId, 8);
    for (const cachedWindow of [target, null]) {
      const fb = { ...fallback(), cachedWindow };
      const d = createNativeDriver(fb, { async runHelper(command, args) {
        if (command === 'discover') return { ok: true, candidates: [candidate] };
        assert.equal(command, 'snapshot');
        assert.equal(args.forWrite, true);
        return { ok: true, ...size };
      } });
      await assert.rejects(d.dispatchNewTask({ text: 'x' }), thumbnail);
    }
  }
  const refusal = { ok: false, phase: 'before-send', fallbackSafe: true, ...thumbnail };
  assert.equal(isZeroMutationFailure(refusal), false);
});

const noise = '[315] AXCell\n- [3] AXRow\nAXColumn\n- [4] AXButton (More actions)';
test('historical Retry and structural AX nodes cannot produce a live error', () => {
  const retry = noise + '\n- [9] AXButton (Try again)';
  const running = parseConversationState(retry + '\n- [10] AXButton (Stop response)');
  assert.equal(running.failed, false);
  assert.equal(running.tryAgainButton, null);
  assert.equal(running.errorKind, null);
  for (const [line, kind] of [['- [9] AXButton (Retry)', 'gemini-ui-error'],
    ['- [10] AXStaticText (Something went wrong)', 'gemini-ui-error'],
    ['- [10] AXStaticText (额度已用完)', 'quota-exceeded'],
    ['- [11] AXStaticText "请确认以下选择"', 'input-required']]) {
    const parsed = parseConversationState([noise, line, noise].join('\n'));
    assert.equal(parsed.errorKind, kind);
    assert.ok(parsed.errorText);
    assert.doesNotMatch(parsed.errorText + parsed.tailSnippet, /AX|\[\d+\]/);
  }
});

const flush = () => new Promise(resolve => setImmediate(resolve));
async function runFixture(t, mode) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 });
  const root = mkdtempSync(join(tmpdir(), 'gd-slice-b-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const calls = { sends: 0, reads: 0, revoke: 0, bound: [] };
  const delayed = mode === 'delayed' || mode === 'binding-error';
  let out, tag;
  const brief = () => readFileSync(join(out, '..', 'TASK.md'), 'utf8');
  const watcher = new EventEmitter();
  watcher.close = () => {};
  const backend = createGeminiDesktopBackend({
    budgetClock: { nowMono: () => Date.now() },
    paths: getDataPaths(root), thinkingReader: null, isScreenLocked: async () => false, notify() {},
    submissionVerify: { liveVerifyMs: 4500, totalVerifyMs: 10_000, axProbeTimeoutMs: 2500 },
    adminClient: {
      paths: { eventsJsonl: join(root, 'events') },
      async issueRun({ outboxDir }) { out = outboxDir; return { run_token: 'test-run-token', run_secret: 'sec' }; },
      async revokeRun() { calls.revoke++; return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
    },
    watchOutbox() { return watcher; },
    driver: {
      async dispatchNewTask(args) {
        calls.sends++;
        tag = args.shortTag;
        if (delayed) throw Object.assign(new Error('lost'), { code: 'send-unknown' });
        if (mode === 'unknown') return { ok: false, submissionUnconfirmed: true, code: 'conversation-busy' };
        return { ok: true, submitted: true, convId: 'own' };
      },
      async getSidebar() {
        calls.reads++;
        if (delayed && calls.reads === 1) return [{ title: '[GD:peer]', convId: 'other', status: 'Needs attention' }];
        if (delayed && calls.reads === 2) return [{ title: '[GD:' + tag + ']', convId: 'own' }];
        if (mode === 'unknown' && calls.reads === 2) {
          return ['own', 'peer'].map(convId => ({ title: '[GD:' + tag + ']', convId }));
        }
        if (mode === 'unknown') return [{ title: '[GD:' + tag + ':T2]', convId: 'peer' }];
        return [{ title: '[GD:peer]', convId: 'own', status: 'Needs attention' }];
      },
      async inspectConversation() {
        return { ok: true, parsed: { [mode]: true, popupCount: 0, tailSnippet: noise } };
      }
    }
  });
  const result = backend.execute({
    sessionId: 'session-slice1', runId: 'run-b', turn: 1, prompt: 'test', permission: 'read-only',
    model: 'neon', effectiveCwd: root, registerAbortHandler() {}, onEvent() {}, onStatusLine() {}, async onUsage() {},
    async onBackendSessionId(id) {
      calls.bound.push(id);
      if (!delayed) return;
      assert.equal(calls.revoke, 0);
      const nonce = brief().match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
      writeFileSync(join(out, 'RESULT.md'), 'delivered');
      writeFileSync(join(out, 'DONE.json'), JSON.stringify({ task_id: 'session-slice1', turn: 1,
        handoff_nonce: nonce, status: 'completed' }));
      if (mode === 'binding-error') throw new Error('metadata storage failed');
    }
  });
  for (let i = 0; i < 48; i++) {
    await flush();
    t.mock.timers.tick(500);
  }
  return { result: await result, calls, brief };
}

test('a delayed exact tag binds once, then normal delivery completes before revoke', async t => {
  const { result, calls } = await runFixture(t, 'delayed');
  assert.equal(result.finalText, 'delivered');
  assert.deepEqual(calls, { sends: 1, reads: 2, revoke: 1, bound: ['own'] });
});

test('failure to persist the recovered ID still permits delivery', async t => {
  const { result, calls } = await runFixture(t, 'binding-error');
  assert.equal(result.finalText, 'delivered');
  assert.deepEqual(calls, { sends: 1, reads: 2, revoke: 1, bound: ['own'] });
});

test('inconclusive verification over bounded window revokes credentials and never resends', async t => {
  const { result, calls, brief } = await runFixture(t, 'unknown');
  assert.equal(result.errorCode, 'submission-unknown');
  assert.equal(calls.sends, 1);
  assert.ok(calls.reads >= 3, `expected at least 3 sidebar reads, got ${calls.reads}`);
  assert.equal(calls.revoke, 1, 'revokes host credential once bounded verification window expires');
  assert.deepEqual(calls.bound, []);
  assert.doesNotMatch(brief(), /test-run-token/);
});

for (const mode of ['quotaExceeded', 'failed', 'asksQuestion']) {
  test('card uses clean fallback for ' + mode, async t => {
    const { result } = await runFixture(t, mode);
    assert.equal(result.status, mode === 'asksQuestion' ? 'input_required' : 'failed');
    assert.match(result.errorMessage || result.finalText, /[\u4e00-\u9fff]/);
    assert.doesNotMatch(JSON.stringify(result), /AXCell|AXRow|AXColumn|AXButton/);
  });
}
