import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BUSY_WAIT_MS, sendWhenFree, untouchedBusy } from '../src/backends/gemini-desktop/busy-wait.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { failureEvidence } from '../src/shared/failure-guide.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';

// What the native driver reports when it had to open the conversation first and found Gemini still answering.
const opened = { ok: false, code: 'conversation-busy', phase: 'before-send', submitted: false, uiMutated: true, navigationAttempted: true };

/** Runs the wait on a clock that only moves when the code sleeps, reads or sends. */
async function wait({ states = [], receipts = [], limit = BUSY_WAIT_MS, readMs = 0, ...over }) {
  let clock = 0;
  const sends = [];
  const result = await sendWhenFree({
    deadline: limit, now: () => clock, sleep: async ms => { assert.ok(ms > 0, `sleep ${ms}`); clock += ms; },
    readState: async () => { clock += readMs; const s = states.length > 1 ? states.shift() : states[0] ?? 'free'; if (s instanceof Error) throw s; return s; },
    send: async () => { sends.push(clock); return receipts.length > 1 ? receipts.shift() : receipts[0]; },
    ...over
  });
  return { result, sends, clock };
}

test('opening the conversation does not end the wait, touching the composer does', async () => {
  assert.equal(untouchedBusy(opened), true);
  for (const touched of [{ textWritten: true }, { pasteAttempted: true }, { pastedCount: 1 }, { pasteState: 'unknown' }, { folderMutationAttempted: true },
    { folderSelectionAttempted: true }, { submitted: true }, { submissionUnconfirmed: true }, { sendState: 'unknown' }, { code: 'conversation-busy-after-attach' }, { phase: undefined, submitted: undefined }]) {
    assert.equal(untouchedBusy({ ...opened, ...touched }), false, JSON.stringify(touched));
    const { sends } = await wait({ receipts: [{ ...opened, ...touched }] });
    assert.equal(sends.length, 1, 'never sent again: ' + JSON.stringify(touched));
  }
  const { result, sends } = await wait({ receipts: [opened, { ok: true, submitted: true }] });
  assert.deepEqual([result.ok, sends.length], [true, 2]);
});

test('while the sidebar says busy nothing is opened, and the message goes out once', async () => {
  const { result, sends } = await wait({ states: ['busy', 'busy', 'free'], receipts: [{ ok: true, submitted: true }] });
  assert.equal(result.submitted, true);
  assert.deepEqual(sends, [4000]);
  // A sidebar that cannot be read right after "in progress" does not mean that the answer ended.
  const blind = await wait({ states: ['busy', new Error('unreadable'), '', 'free'], receipts: [{ ok: true, submitted: true }] });
  assert.deepEqual(blind.sends, [6000]);
});

test('a dialog that waits for the user holds the message back until it is answered', async () => {
  const dialog = { ...opened, code: 'approval-pending' };
  const seen = [];
  const { result, sends } = await wait({ receipts: [dialog, dialog, { ok: true, submitted: true }], onWait: s => seen.push(s) });
  assert.deepEqual([result.submitted, sends.length, seen], [true, 3, ['approval', 'approval']]);
  const ignored = await wait({ receipts: [dialog] });
  assert.equal(ignored.result.code, 'approval-pending');
});

test('nothing is sent past the deadline', async () => {
  const label = await wait({ states: ['busy'], receipts: [{ ok: true, submitted: true }] });
  assert.deepEqual([label.result.code, label.result.submitted, label.sends, label.clock], ['conversation-busy', false, [], BUSY_WAIT_MS]);
  for (const run of [await wait({ states: ['free'], receipts: [opened] }), await wait({ states: [new Error('unreadable')], receipts: [opened] })]) {
    assert.equal(run.result, opened);
    assert.ok(run.sends.length > 0 && run.sends.length <= 15, `attempts back off: ${run.sends.length}`);
    assert.ok(run.sends.at(-1) < BUSY_WAIT_MS && run.clock <= BUSY_WAIT_MS);
  }
  for (const limit of [0, -5000]) {
    const late = await wait({ limit, receipts: [{ ok: true, submitted: true }] });
    assert.deepEqual([late.result.code, late.result.submitted, late.sends], ['conversation-busy', false, []]);
  }
  const slow = await wait({ limit: 3000, readMs: 4000, receipts: [{ ok: true, submitted: true }] });
  assert.deepEqual([slow.result.code, slow.sends], ['conversation-busy', []], 'a read that waited for the lock can use up the time');
});

test('a cancelled wait sends nothing more', async () => {
  let looks = 0;
  const cancelled = await wait({ states: ['busy'], receipts: [{ ok: true, submitted: true }], stopped: () => ++looks > 3 });
  assert.deepEqual([cancelled.result, cancelled.sends], [null, []]);
});

test('the real native driver reports a busy conversation as untouched only before the first picture', async () => {
  const runtime = pasted => ({
    autoLaunch: true, cachedWindow: { pid: 42, windowId: 7 }, async withGuiLock(fn) { return fn(); }, async ensureIpPreflight() { return { ok: true }; },
    pasteboard: { withImageOnPasteboard: async (_, fn) => fn({ sha256: 'x' }) }, _pasted: pasted
  });
  const run = async script => {
    const calls = [];
    const driver = createNativeDriver(runtime(), { identityTimeoutMs: 10, identityIntervalMs: 1, sleep: async () => {},
      runHelper: async (cmd, args) => { calls.push(cmd); const next = script[cmd]; return structuredClone(typeof next === 'function' ? next(args, calls) : next); } });
    const res = await driver.replyToConversation({ convId: 'c_1', text: 'more', images: [{ path: '/a.png' }, { path: '/b.png' }] }).catch(err => err);
    return { res, calls };
  };
  const early = await run({ prepare: opened });
  assert.deepEqual(early.calls, ['prepare']);
  assert.equal(untouchedBusy(early.res), true, JSON.stringify(early.res));

  const prepared = { ok: true, phase: 'prepared', folderConnected: false, folderState: 'absent', baselineAttachments: 0, baselineAttachmentKeys: [] };
  const midway = await run({ prepare: prepared, 'paste-image': (_, calls) => calls.filter(c => c === 'paste-image').length === 1
    ? { ok: true, pasteState: 'confirmed', attachmentCount: 1, attachmentKeys: ['a'] } : { ...opened, pasteState: 'not-pasted' } });
  assert.ok(!midway.calls.includes('send'));
  assert.equal(untouchedBusy(midway.res), false, 'a picture is already in the composer');

  // A folder was changed first, and the later step that found Gemini busy did not mention it.
  const folder = await run({ prepare: { ...prepared, folderMutationAttempted: true }, 'paste-image': { ...opened, pasteState: 'not-pasted' } });
  assert.deepEqual([folder.calls, folder.res.folderMutationAttempted, untouchedBusy(folder.res)], [['prepare', 'paste-image'], true, false]);

  const text = createNativeDriver(runtime(), { runHelper: async () => structuredClone(opened), sleep: async () => {} });
  assert.equal(untouchedBusy(await text.replyToConversation({ convId: 'c_1', text: 'x' })), true);
});

// The two real failures of 2026-12-22: the task asked for the next pictures while Gemini was still finishing its answer.
async function album(t, { sidebar, reply, over = {} }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'busy-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  mkdirSync(join(root, 'shots'));
  for (let i = 0; i < 10; i++) writeFileSync(join(root, 'shots', `${i}.png`), Buffer.concat([png, Buffer.from([i])]));
  const seen = { lines: [], replies: [], reads: 0, opened: 0, stops: 0, events: [] };
  let out;
  const nonce = () => readFileSync(join(out, '..', 'TASK.md'), 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
  const deliver = fields => writeFileSync(join(out, 'DONE.json'), JSON.stringify({ task_id: 'gd', turn: 1, handoff_nonce: nonce(), ...fields }));
  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root), thinkingReader: null, isScreenLocked: async () => false, notify() {},
    // Token scrubbing must never match a substring of the random hex handoff nonce.
    adminClient: { paths: { eventsJsonl: join(root, 'log') }, issueRun: async () => ({ run_token: 'test-run-token', run_secret: 'test-run-secret' }), renewRun: async () => {},
      revokeRun: async () => ({ state: 'drained', still_alive: [], in_flight_calls: 0 }) },
    watchOutbox(dir) {
      out = dir;
      deliver({ status: 'input_required', requested_images: ['shots/8.png', 'shots/9.png'], result_markdown: 'first eight' });
      seen.nonce = nonce();
      return Object.assign(new EventEmitter(), { close() {} });
    },
    driver: {
      dispatchNewTask: async () => ({ ok: true, submitted: true, convId: 'target', started: true }),
      getSidebar: async () => [{ convId: 'target', title: 'x', status: sidebar(++seen.reads) }],
      inspectConversation: async () => { seen.opened++; return { ok: true, parsed: {} }; },
      stopConversation: async () => { seen.stops++; return { ok: true, clickedStop: true }; },
      async replyToConversation(args) {
        seen.replies.push([args.images.length, args.autoLaunch]);
        return reply(seen.replies.length, () => { writeFileSync(join(out, 'RESULT.md'), 'all ten'); deliver({ status: 'completed' }); });
      }
    }
  });
  const result = await backend.execute({ sessionId: 'gd', runId: 'run', turn: 1, prompt: '看图', permission: 'read-only', settings: { platforms: { 'gemini-desktop': { folderAccess:'workspace', tempImageView:false } } },
    model: 'neon', effectiveCwd: root, images: ['shots/'], registerAbortHandler: fn => { seen.stop = fn; }, async onBackendSessionId() {}, async onUsage() {},
    onEvent: ev => seen.events.push(ev), onStatusLine: (text, phase) => { seen.lines.push([text, phase]); seen.onLine?.(text); }, ...over(seen) });
  return { result, seen, inPlace: existsSync(join(out, 'DONE.json')) && nonce() === seen.nonce };
}

test('pictures asked for while Gemini is still finishing are delivered once it is done', async t => {
  const { result, seen } = await album(t, {
    sidebar: n => (n === 1 ? 'In progress' : 'Ready'),
    // The label turns ready a moment before the stop button is gone.
    reply: (n, finish) => { if (n === 1) return { ...opened }; finish(); return { ok: true, submitted: true }; },
    over: () => ({})
  });
  assert.deepEqual([result.status, result.finalText], ['completed', 'all ten']);
  assert.deepEqual(seen.replies, [[2, false], [2, false]], 'the same batch, and Gemini is never launched for it');
  assert.equal(seen.opened, 0, 'waiting opens nothing');
  assert.ok(seen.lines.some(([text, phase]) => /还在回答上一条/.test(text) && phase === 'retrying'));
});

for (const [name, label, receipt, code] of [['still answering', 'In progress', null, 'conversation-busy'],
  ['a dialog is open', 'Needs attention', { ...opened, code: 'approval-pending' }, 'approval-pending']])
  test(`a wait that runs out while ${name} says why and reports the pictures as unsent`, async t => {
    // Wall time runs fast, timers do not: the deadline comes within a couple of real sleeps.
    const start = Date.now(), t0 = performance.now();
    t.mock.method(Date, 'now', () => Math.round(start + (performance.now() - t0) * 40));
    const { result, seen, inPlace } = await album(t, { sidebar: () => label, reply: () => receipt ?? assert.fail('must not send'),
      over: () => ({ settings: { platforms: { 'gemini-desktop': { hardTimeoutMs: 61_111 } } } }) });
    assert.deepEqual([result.status, result.errorCode], ['input_required', code]);
    assert.match(result.finalText, /first eight/);
    assert.equal(seen.opened, 0);
    assert.equal(failureEvidence(seen.events).sent, 'followup-not-sent');
    if (!receipt) assert.deepEqual([seen.replies, inPlace], [[], true], 'the delivered result keeps its number and its place');
  });

test('a question that Gemini asked is answered at once, although the sidebar wants attention', async t => {
  const { result, seen } = await album(t, { sidebar: () => 'Needs attention', reply: (n, finish) => { finish(); return { ok: true, submitted: true }; }, over: () => ({}) });
  assert.deepEqual([result.status, seen.replies.length], ['completed', 1]);
  assert.ok(!seen.lines.some(([, phase]) => ['retrying', 'waiting_approval'].includes(phase)));
});

test('cancelling during the wait sends nothing and claims no stop that was not seen', async t => {
  const user = new AbortController();
  let stopped;
  const { result, seen } = await album(t, { sidebar: () => 'In progress', reply: () => assert.fail('must not send'),
    over: seen => { seen.onLine = text => { if (/还在回答/.test(text) && !stopped) { user.abort(); stopped = seen.stop(); } }; return { signal: user.signal }; } });
  // Gemini may still be finishing our own answer, so the usual stop runs. This stand-in cannot prove one.
  const { status, desktopStopProof } = await stopped;
  assert.deepEqual([status, desktopStopProof ?? null, seen.replies], ['cancel_unconfirmed', null, []]);
  assert.equal(result.status, 'cancel_unconfirmed');
});
