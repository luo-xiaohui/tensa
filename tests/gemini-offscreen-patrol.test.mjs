import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createGeminiDesktopBackend, quietStatusLine } from '../src/backends/gemini-desktop/index.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { desktopStop } from '../src/backends/gemini-desktop/cancellation-reconciler.mjs';
import { kernelProcessInfo } from '../src/shared/peer-auth.mjs';
import { parseSidebar, pickNewConversation, resolveNewConversation } from '../src/backends/gemini-desktop/ax-parsers.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';

const appIdentity = { pid: process.pid, startUs: kernelProcessInfo(process.pid)?.startUs ?? 1, windowId: 7 };
const complete = { ok: true, complete: true, sidebarBounded: false, rows: [{ convId: 'other' }] };
const bounded = { ...complete, sidebarBounded: true };
const running = { ok: true, parsed: { running: true, popupCount: 0 } };

async function patrol(t, evidence, inspect = () => running) {
  const start = 1_000_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: start });
  const root = mkdtempSync(join(tmpdir(), 'gemini-patrol-'));
  const controller = new AbortController();
  const watching = Promise.withResolvers();
  let outboxChanged;
  const statuses = [], calls = [], reads = [], replies = [], lockChecks = [];
  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root), budgetClock: { nowMono: () => Date.now() },
    thinkingReader: null, isScreenLocked: async () => {
      lockChecks.push(Date.now() - start);
      return false;
    },
    driver: {
      async replyToConversation(args) {
        replies.push(args);
        return { ok: true, submitted: true };
      },
      async stopConversation() { return { ok: true, stopped: true }; },
      async getSidebar() {
        if (!replies.length) return [{ convId: 'own', status: 'Ready' }];
        return complete.rows;
      },
      ...(evidence && { async getSidebarEvidence() {
        reads.push(Date.now() - start);
        return evidence;
      } }),
      async inspectConversation(args) {
        calls.push({ at: Date.now() - start, ...args });
        return inspect(calls.length);
      }
    },
    adminClient: {
      paths: { eventsJsonl: join(root, 'mac-events.jsonl') },
      async issueRun() { return { run_token: 'tok', run_secret: 'sec' }; },
      async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
    },
    watchOutbox(_, changed) {
      outboxChanged = changed;
      watching.resolve();
      return Object.assign(new EventEmitter(), { close() {} });
    }
  });
  const result = backend.execute({
    desktopNotificationsManaged: true, sessionId: 'session-patrol', runId: 'run-patrol',
    turn: 2, isResume: true, backendSessionId: 'own', prompt: 'design',
    permission: 'workspace-exec', model: 'neon', effectiveCwd: root,
    signal: controller.signal, registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {},
    onEvent() {}, onStatusLine: (text, phase) => statuses.push([text, phase])
  });
  t.after(async () => {
    controller.abort();
    t.mock.timers.tick(5_000);
    try { await result; } finally { rmSync(root, { recursive: true, force: true }); }
  });
  await Promise.race([watching.promise, result.then(r => assert.fail(JSON.stringify(r)))]);
  await setImmediate();
  const advance = async ms => {
    for (let left = ms; left > 0; left -= 2500) {
      t.mock.timers.tick(Math.min(2500, left));
      await setImmediate();
    }
  };
  return { outboxChanged: (...args) => outboxChanged(...args), stop: () => controller.abort(), statuses, calls, reads, replies, lockChecks, advance,
    warnings: () => statuses.filter(([text]) => text.includes('AX 巡检连续失败')) };
}

test('a task Gemini still marks in progress says so instead of repeating a generic line', async t => {
  const fx = await patrol(t, { ...complete, rows: [{ convId: 'own', status: 'In progress' }] });
  await fx.advance(20_000);
  assert.deepEqual(fx.statuses.at(-1), ['Gemini 仍在运行 · 过程暂不可见', 'running']);

  const now = 10_000_000;
  assert.equal(quietStatusLine({ at: now - 30_000, now }), 'Gemini 仍在运行 · 上次活动在不到 1 分钟前');
  assert.equal(quietStatusLine({ at: now - 70_000, now }), 'Gemini 仍在运行 · 上次活动在 1 分钟前');
  assert.equal(quietStatusLine({ at: now - 150_000, text: '已读完\n三个文件', now }), 'Gemini 仍在运行 · 2 分钟前：已读完 三个文件');
  assert.equal(quietStatusLine({ at: now - 60_000, text: '长'.repeat(80), now }), `Gemini 仍在运行 · 1 分钟前：${'长'.repeat(60)}…`);
});

test('a report arriving while the task is being stopped does not bring back a running status', async t => {
  const fx = await patrol(t, { ...complete, rows: [{ convId: 'own', status: 'In progress' }] });
  const outbox = fx.replies[0].text.match(/(\/\S+)TASK\.md/)[1] + 'outbox';
  writeFileSync(join(outbox, 'progress.json'), JSON.stringify({ message: '已读完入口' }));
  fx.outboxChanged('change', 'progress.json');
  await fx.advance(100);
  assert.deepEqual(fx.statuses.at(-1), ['已读完入口', 'running']);
  // Redacted before it is shortened, so no part of a key survives the cut.
  writeFileSync(join(outbox, 'progress.json'), JSON.stringify({ message: '长'.repeat(45) + ' sk-' + 'a'.repeat(48) }));
  fx.outboxChanged('change', 'progress.json');
  await fx.advance(25_000);
  assert.match(fx.statuses.at(-1)[0], /^Gemini 仍在运行 · /);
  assert.doesNotMatch(fx.statuses.at(-1)[0], /aaaa/);
  fx.stop();
  const before = fx.statuses.length;
  writeFileSync(join(outbox, 'progress.json'), JSON.stringify({ message: '停止之后才到' }));
  fx.outboxChanged('change', 'progress.json');
  await fx.advance(100);
  assert.ok(!fx.statuses.slice(before).some(([text]) => text.includes('停止之后才到')));
});

test('bounded sidebar remains passive until 45s and spaces background inspections by 60s', async t => {
  const fx = await patrol(t, bounded);
  await fx.advance(20_000);
  assert.equal(fx.reads.length, 1);
  assert.equal(fx.calls.length, 0);
  // Simulate a delayed wakeup exactly at the quiet threshold.
  t.mock.timers.tick(25_000);
  await setImmediate();
  assert.equal(fx.calls.length, 1);
  const call = fx.calls[0];
  assert.equal(call.at, 45_000);
  assert.equal(call.convId, 'own');
  assert.equal(call.allowFocus, true);
  assert.equal(call.onlyWhenBackground, true);
  await fx.advance(57_500);
  assert.equal(fx.calls.length, 1);
  await fx.advance(2500);
  assert.deepEqual(fx.calls.map(c => c.at), [45_000, 105_000]);
  assert.deepEqual(fx.warnings(), []);
});

for (const patch of [
  { truncated: true }, { complete: false }, { rows: [] }, { timedOut: true }, { ioError: true },
  { ok: false }, { sidebarBounded: undefined }, { complete: undefined }
]) {
  test(`partial sidebar (${Object.keys(patch)[0]}=${Object.values(patch)[0]}) permits only delayed inspection`, async t => {
    const fx = await patrol(t, { ...complete, ...patch });
    await fx.advance(42_500);
    assert.equal(fx.calls.length, 0);
    await fx.advance(20_000);
    assert.equal(fx.calls.length, 1);
    assert.equal(fx.calls[0].onlyWhenBackground, true);
    assert.deepEqual(fx.warnings(), []);
  });
}

test('offscreen approval uses 15s cooldown and clears without a sidebar row', async t => {
  const fx = await patrol(t, bounded, n => n === 1
    ? { ok: true, parsed: { popupCount: 1, action: 'run_shell' } } : running);
  await fx.advance(72_500);
  assert.equal(fx.statuses.at(-1)[1], 'waiting_approval');
  assert.equal(fx.calls.length, 1);
  await fx.advance(2500);
  assert.deepEqual(fx.calls.map(c => c.at), [60_000, 75_000]);
  assert.equal(fx.calls[1].wantTailTree, false);
  assert.deepEqual(fx.statuses.at(-1), ['Gemini Desktop 审批弹窗已关闭，继续监听…', 'running']);
  await fx.advance(57_500);
  assert.equal(fx.calls.length, 2);
});

test('safe deferrals break idle confirmation without AX failures or automatic replies', async t => {
  const idle = { ok: true, parsed: { running: false, popupCount: 0 } };
  const codes = ['gemini-active-no-focus', 'draft-present', 'composer-draft-present', 'attachment-present',
    'composer-has-attachments', 'folder-present', 'selection-unconfirmed', 'composer-unverified', 'input-busy',
    'approval-pending', 'attachment-uploading', 'attachment-error', 'folder-remove-disabled'];
  const fx = await patrol(t, bounded, n => n === 1 || n > codes.length + 1
    ? idle : { ok: false, code: codes[n - 2] });
  await fx.advance(60_000 * (codes.length + 2));
  assert.equal(fx.calls.length, codes.length + 2);
  assert.deepEqual(fx.warnings(), []);
  assert.equal(fx.replies.length, 1);
  assert.match(fx.statuses.at(-1)[0], /已空闲，等待交付文件/);
});

test('offscreen cooldown sleeps before the next session check', async t => {
  const fx = await patrol(t, bounded);
  await fx.advance(82_500);
  assert.equal(fx.reads.at(-1), 80_000);
  assert.equal(fx.calls.length, 1);
  assert.deepEqual(fx.lockChecks.filter(at => at >= 80_000), [80_000, 82_500]);
});

for (const flag of ['uiMutated', 'navigationAttempted']) {
  test(`offscreen selection-unconfirmed with ${flag} counts as an AX failure`, async t => {
    const fx = await patrol(t, bounded, () => ({
      ok: false, code: 'selection-unconfirmed', [flag]: true, error: 'Navigation failed'
    }));
    await fx.advance(180_000);
    assert.equal(fx.calls.length, 3);
    assert.equal(fx.warnings().length, 1);
    assert.match(fx.warnings()[0][0], /Navigation failed/);
  });
}

test('offscreen failures still report AX errors across cooldowns and keep listening', async t => {
  const fx = await patrol(t, bounded, n => n <= 3
    ? { ok: false, code: 'tree-incomplete', error: 'Incomplete AX tree' } : running);
  await fx.advance(240_000);
  assert.equal(fx.warnings().length, 1);
  assert.match(fx.warnings()[0][0], /Incomplete AX tree/);
  assert.equal(fx.calls.length, 4);
});

test('a visible approval row on a bounded sidebar keeps its normal cadence', async t => {
  const fx = await patrol(t, { ...bounded, rows: [{ convId: 'own', status: 'Needs attention' }] },
    () => ({ ok: true, parsed: { popupCount: 1, action: 'run_shell' } }));
  await fx.advance(30_000);
  assert.deepEqual(fx.calls.map(c => c.at), [20_000, 30_000]);
  assert.equal(fx.statuses.at(-1)[1], 'waiting_approval');
});

for (const evidence of [complete, null]) {
  test(`${evidence ? 'complete evidence' : 'legacy sidebar'} still reports missing target without scrolling`, async t => {
    const fx = await patrol(t, evidence);
    await fx.advance(80_000);
    assert.equal(fx.calls.length, 0);
    assert.equal(fx.warnings().length, 1);
    assert.match(fx.warnings()[0][0], /目标会话未出现在侧边栏/);
  });
}

test('Native preserves IO errors after retries and vetoes conversation-absent', async () => {
  let attempts = 0;
  const runtime = { cachedWindow: appIdentity, withGuiLock: fn => fn(), ensureIpPreflight() {} };
  const driver = createNativeDriver(runtime, {
    sleep: async () => {},
    async runHelper(cmd) {
      assert.equal(cmd, 'snapshot');
      attempts++;
      return { ok: true, complete: true, sidebarBounded: false, ioError: true,
        md: '- [0] AXButton (Other) [id=sidebar.conversation.other]' };
    }
  });
  const ev = await driver.getSidebarEvidence();
  assert.equal(attempts, 3);
  assert.equal(ev.ioError, true);
  assert.equal(ev.rows[0].convId, 'other');
  await assert.rejects(driver.getSidebar(), { code: 'tree-incomplete' });
  const proof = await desktopStop({
    stopConversation: async () => ({ ok: false, code: 'conversation-not-visible' }),
    getSidebarEvidence: driver.getSidebarEvidence
  }, { convId: 'own', shortTag: 'aaaaaaaaaa', foreignIds: [], appIdentity });
  assert.equal(proof, null);
});

test('absence needs both complete samples from the original process and window', async () => {
  const key = { convId: 'own', shortTag: 'aaaaaaaaaa', foreignIds: [], appIdentity };
  const sample = { ...complete, ...appIdentity };
  for (const [first, second, original = appIdentity] of [
    [sample, sample, null], [sample, sample, { ...appIdentity, startUs: null }],
    [complete, complete], [{ ...sample, windowId: 8 }, { ...sample, windowId: 8 }],
    [{ ...sample, pid: appIdentity.pid + 1 }, sample],
    [sample, { ...sample, startUs: appIdentity.startUs + 1 }],
    [sample, { ...sample, windowId: 8 }], [sample, complete]
  ]) {
    const samples = [first, second];
    const proof = await desktopStop({
      stopConversation: async () => ({ code: 'conversation-not-visible' }),
      getSidebarEvidence: async () => samples.shift()
    }, { ...key, appIdentity: original });
    assert.equal(proof, null);
  }
});

for (const separator of ['\u2028', '\u2029']) {
  test('second sidebar sample with U+' + separator.codePointAt(0).toString(16) + ' in the title vetoes absence', async () => {
    const other = '- [1] AXButton (Other) [id=sidebar.conversation.other]';
    const title = 'a' + separator + 'b';
    const md = other + '\n- [2] AXButton (' + title + ') [id=sidebar.conversation.own]';
    assert.equal(parseSidebar(md)[1]?.title, title);
    let reads = 0;
    const driver = createNativeDriver({ cachedWindow: appIdentity, withGuiLock: fn => fn(), ensureIpPreflight() {} }, {
      runHelper: async cmd => cmd === 'stop' ? { ok: false, code: 'conversation-not-visible' }
        : { ok: true, complete: true, sidebarBounded: false, md: ++reads === 1 ? other : md }
    });
    assert.equal(await desktopStop(driver, { convId: 'own', shortTag: 'tag', foreignIds: [], appIdentity }), null);
    assert.equal(reads, 2);
  });
}

test('untitled new rows count as present but cannot establish ownership by summary', () => {
  for (const label of ['', ' ()', ' (   )', ' (, In progress)', ' (Summary)']) {
    const md = '- [1] AXButton' + label + ' [id=sidebar.conversation.new]';
    const rows = parseSidebar(md);
    assert.equal(rows[0].convId, 'new');
    const expected = label === ' (Summary)' ? rows[0] : null;
    assert.equal(pickNewConversation(rows, new Set(), 'mine', true), expected);
    assert.equal(resolveNewConversation({ md }, rows, new Set(), 'mine', true), expected);
  }
});

test('untitled sidebar buttons keep their IDs and veto absence through Native', async () => {
  const md = '- [1] AXButton [id=sidebar.conversation.abc selected]\n- [2] AXButton (Other) [id=sidebar.conversation.def]';
  assert.deepEqual(parseSidebar(md)[0], { index: 1, convId: 'abc', title: '', status: '' });
  const calls = [];
  const driver = createNativeDriver({ cachedWindow: appIdentity, withGuiLock: fn => fn(), ensureIpPreflight() {} }, {
    runHelper: async cmd => {
      calls.push(cmd);
      return cmd === 'stop' ? { ok: false, code: 'conversation-not-visible' }
        : { ok: true, complete: true, sidebarBounded: false, md };
    }
  });
  assert.equal(await desktopStop(driver, { convId: 'abc', shortTag: 'tag', foreignIds: [], appIdentity }), null);
  assert.deepEqual(calls, ['stop', 'snapshot']);
});

for (const failure of [{ ioError: true }, { timedOut: true }, { ok: false }]) {
  test('failed snapshot ignores stale In progress and preserves failure count: ' + JSON.stringify(failure), async t => {
    const fx = await patrol(t, { ...complete, ...failure, rows: [{ convId: 'own', status: 'In progress' }] },
      () => ({ ok: false, code: 'tree-incomplete' }));
    await fx.advance(40_000);
    assert.equal(fx.calls.length, 0);
    await fx.advance(140_000);
    assert.equal(fx.calls.length, 3);
    assert.equal(fx.warnings().length, 1);
    assert.ok(fx.calls.every(c => c.onlyWhenBackground));
  });
}

test('a vanished row counts as navigation failure even before pressing', async t => {
  const fx = await patrol(t, bounded, () => ({
    ok: false, code: 'navigation-row-unavailable', uiMutated: false, navigationAttempted: false
  }));
  await fx.advance(180_000);
  assert.equal(fx.calls.length, 3);
  assert.equal(fx.warnings().length, 1);
});
