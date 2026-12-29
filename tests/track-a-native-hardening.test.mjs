import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  createNativeDriver,
  isZeroMutationFailure,
  selectNativeMainWindow,
  DEFAULT_NATIVE_HELPER,
  verifyNativeHelper
} from '../src/backends/gemini-desktop/native-driver.mjs';

const SIDEBAR = [
  '- [0] AXButton (Fix build [GD:t1], Ready) [id=sidebar.conversation.conv1 selected]',
  '- [1] AXButton (Other task) [id=sidebar.conversation.conv2]',
  '- [2] AXTextArea (Assign a task)'
].join('\n');

const AFTER_NEW = [
  '- [0] AXButton (New [GD:t2], In progress) [id=sidebar.conversation.conv3]',
  '- [1] AXButton (Fix build [GD:t1], Ready) [id=sidebar.conversation.conv1]',
  '- [2] AXButton (Stop response) [id=stop_button]'
].join('\n');

const snap = (md, extra = {}) => ({
  ok: true,
  md,
  complete: true,
  selectedConvId: (/id=sidebar\.conversation\.(\S+) selected/.exec(md) || [])[1] || '',
  hasStop: /stop_button/.test(md),
  draftLength: 0,
  attachments: 0,
  folders: 0,
  ...extra
});

const MAIN_CANDIDATE = {
  pid: 4242,
  windowId: 77,
  title: 'Gemini — Fix build [GD:t1]',
  width: 1280,
  height: 840,
  subrole: 'AXStandardWindow',
  minimized: false,
  main: true,
  focused: true,
  hasComposer: true,
  authSeen: false,
  connectorPageSeen: false,
  hasSidebar: true
};

function strictRuntime() {
  let delegateCalls = 0;
  const trip = name => () => {
    delegateCalls++;
    throw new Error(`delegated method ${name} must never be called`);
  };
  return {
    autoLaunch: true,
    cachedWindow: null,
    get delegateCalls() { return delegateCalls; },
    async withGuiLock(fn) { return fn(); },
    async ensureIpPreflight() { return { ok: true }; },
    foreignMethod: trip('foreignMethod'),
    findMainWindow: trip('findMainWindow'),
    listGeminiPids: trip('listGeminiPids'),
    dispatchNewTask: trip('dispatchNewTask'),
    replyToConversation: trip('replyToConversation'),
    inspectConversation: trip('inspectConversation'),
    stopConversation: trip('stopConversation'),
    getSidebar: trip('getSidebar')
  };
}

function scriptedHelper(script) {
  const log = [];
  const runHelper = async (cmd, args) => {
    log.push({ cmd, args: structuredClone(args) });
    const q = script[cmd];
    const next = Array.isArray(q) ? (q.length > 1 ? q.shift() : q[0]) : q;
    if (typeof next === 'function') return next(args);
    if (next instanceof Error) throw next;
    return structuredClone(next);
  };
  return { runHelper, log };
}

const baseOpts = (h, extra = {}) => ({
  runHelper: h.runHelper,
  identityTimeoutMs: 50,
  identityIntervalMs: 1,
  sleep: async () => {},
  ...extra
});

test('selectNativeMainWindow: excludes NON_MAIN_TITLES, tiny, auth, connector; prefers hasComposer && !minimized & larger area', () => {
  const candidates = [
    { ...MAIN_CANDIDATE, windowId: 1, title: 'Settings', width: 1400, height: 900 },
    { ...MAIN_CANDIDATE, windowId: 2, title: 'Usage limits', width: 1400, height: 900 },
    { ...MAIN_CANDIDATE, windowId: 3, title: '偏好设置', width: 1400, height: 900 },
    { ...MAIN_CANDIDATE, windowId: 4, title: 'Gemini — Tiny', width: 59, height: 100 },
    { ...MAIN_CANDIDATE, windowId: 5, title: 'Gemini — Sign in', hasComposer: false, authSeen: true, hasSidebar: false },
    { ...MAIN_CANDIDATE, windowId: 6, title: 'Gemini — Connectors', hasComposer: false, connectorPageSeen: true, hasSidebar: true },
    { ...MAIN_CANDIDATE, windowId: 7, title: 'Gemini — Minimized', width: 1600, height: 1000, minimized: true, hasComposer: true },
    { ...MAIN_CANDIDATE, windowId: 8, title: 'Gemini — Small Active', width: 800, height: 600, minimized: false, hasComposer: true },
    { ...MAIN_CANDIDATE, windowId: 9, title: 'Gemini — Large Active', width: 1440, height: 900, minimized: false, hasComposer: true }
  ];
  const res = selectNativeMainWindow(candidates);
  assert.equal(res.win?.windowId, 9);
  assert.equal(res.authSeen, false);
  assert.equal(res.connectorPageSeen, false);

  // expectedPid / expectedWindowId prioritizes matching eligible window
  const expected = selectNativeMainWindow(candidates, { expectedPid: 4242, expectedWindowId: 8 });
  assert.equal(expected.win?.windowId, 8);

  // Only auth screen
  const onlyAuth = selectNativeMainWindow([
    { ...MAIN_CANDIDATE, windowId: 10, hasComposer: false, hasSidebar: false, authSeen: true }
  ]);
  assert.equal(onlyAuth.win, null);
  assert.equal(onlyAuth.authSeen, true);
  assert.equal(onlyAuth.connectorPageSeen, false);

  // Only connector details page
  const onlyConnector = selectNativeMainWindow([
    { ...MAIN_CANDIDATE, windowId: 11, hasComposer: false, hasSidebar: true, connectorPageSeen: true }
  ]);
  assert.equal(onlyConnector.win, null);
  assert.equal(onlyConnector.authSeen, false);
  assert.equal(onlyConnector.connectorPageSeen, true);
});

test('Native text operations discover windows without delegating GUI actions', async () => {
  const fb = strictRuntime();
  const h = scriptedHelper({
    discover: { ok: true, candidates: [MAIN_CANDIDATE], windowCount: 1 },
    snapshot: [snap(SIDEBAR), snap(AFTER_NEW), snap(SIDEBAR)],
    inspect: snap(SIDEBAR),
    send: { ok: true, submitted: true, sendState: 'confirmed', started: true, uiMutated: true },
    stop: { ok: true, stopped: true, alreadyStopped: true, uiMutated: false }
  });
  const d = createNativeDriver(fb, baseOpts(h));

  // 1. dispatchNewTask resolves window via discover and populates cachedWindow
  const dispatched = await d.dispatchNewTask({ text: 'hello new', shortTag: 't2' });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.backend, 'native');
  assert.equal(dispatched.convId, 'conv3');
  assert.deepEqual(fb.cachedWindow, { pid: 4242, windowId: 77 });
  assert.equal(h.log.filter(x => x.cmd === 'discover').length, 1);

  // Clear cachedWindow and verify reply, inspect, sidebar, stop all work via discover with 0 delegated calls
  fb.cachedWindow = null;
  const replied = await d.replyToConversation({ convId: 'conv1', text: 'follow up' });
  assert.equal(replied.ok, true);
  assert.equal(replied.backend, 'native');

  fb.cachedWindow = null;
  const insp = await d.inspectConversation({ convId: 'conv1' });
  assert.equal(insp.ok, true);
  assert.equal(insp.backend, 'native');

  fb.cachedWindow = null;
  const rows = await d.getSidebar();
  assert.deepEqual(rows.map(r => r.convId), ['conv1', 'conv2']);

  fb.cachedWindow = null;
  const stopped = await d.stopConversation({ convId: 'conv1' });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.backend, 'native');

  assert.equal(fb.delegateCalls, 0);
});

test('isZeroMutationFailure fail-closed: missing or true uiMutated is never fallback-safe', async () => {
  assert.equal(isZeroMutationFailure({ ok: false, phase: 'before-send', code: 'model-mismatch', fallbackSafe: true }), false);
  assert.equal(isZeroMutationFailure({ ok: false, phase: 'before-send', code: 'model-mismatch', uiMutated: true, fallbackSafe: true }), false);
  assert.equal(isZeroMutationFailure({ ok: false, phase: 'before-send', code: 'model-mismatch', uiMutated: false, fallbackSafe: true }), true);

  for (const sendReceipt of [
    { ok: false, phase: 'before-send', code: 'model-mismatch', uiMutated: true, fallbackSafe: true },
    { ok: false, phase: 'before-send', code: 'model-mismatch', fallbackSafe: true }
  ]) {
    const fb = strictRuntime();
    fb.cachedWindow = { pid: 4242, windowId: 77 };
    const h = scriptedHelper({ snapshot: snap(SIDEBAR), send: sendReceipt });
    const d = createNativeDriver(fb, baseOpts(h));
    await assert.rejects(d.dispatchNewTask({ text: 'hello', modelLabel: '3.1 Pro' }), { code: 'model-mismatch' });
    assert.equal(fb.delegateCalls, 0);
  }
});

test('guardComposer rejects draftLength < 0 or non-finite with composer-unverified (no send, no fallback)', async () => {
  for (const badDraft of [-1, Number.NaN, undefined]) {
    const fb = strictRuntime();
    fb.cachedWindow = { pid: 4242, windowId: 77 };
    const h = scriptedHelper({
      snapshot: snap(SIDEBAR, { draftLength: badDraft }),
      send: { ok: true, submitted: true, sendState: 'confirmed' }
    });
    const d = createNativeDriver(fb, baseOpts(h));
    const res = await d.dispatchNewTask({ convId: 'conv1', text: 'x' }).catch(err => err);
    assert.equal(res.code, 'composer-unverified', `dispatchNewTask draftLength=${String(badDraft)}`);
    assert.equal(h.log.filter(x => x.cmd === 'send').length, 0);
    assert.equal(fb.delegateCalls, 0);
  }
  // replyToConversation relies on Swift atomic composer-unverified refusal inside send(mode: reply)
  const fb = strictRuntime();
  fb.cachedWindow = { pid: 4242, windowId: 77 };
  const h = scriptedHelper({
    send: { ok: false, phase: 'before-send', uiMutated: false, fallbackSafe: false, code: 'composer-unverified' }
  });
  const d = createNativeDriver(fb, baseOpts(h));
  const res = await d.replyToConversation({ convId: 'conv1', text: 'x' });
  assert.equal(res.code, 'composer-unverified');
  assert.equal(fb.delegateCalls, 0);
});

test('replyToConversation passes expectedTitle, shortTag, taskRoot and B2b switchModel=false/allowFocus=true to Swift send(mode: reply)', async () => {
  const fb = strictRuntime();
  fb.cachedWindow = { pid: 4242, windowId: 77 };
  const h = scriptedHelper({
    send: { ok: true, submitted: true, sendState: 'confirmed', started: true, uiMutated: true, currentModel: 'Neon' }
  });
  const d = createNativeDriver(fb, baseOpts(h));
  const res = await d.replyToConversation({
    convId: 'conv1',
    text: 'continue',
    expectedTitle: 'Fix build [GD:t1]',
    shortTag: 't1',
    taskRoot: '/tmp/tasks/gd_1',
    modelLabel: '3.1 Pro'
  });
  assert.equal(res.ok, true);
  assert.equal(res.actualModelLabel, 'Neon');
  const sendCall = h.log.find(x => x.cmd === 'send');
  assert.ok(sendCall);
  assert.equal(sendCall.args.mode, 'reply');
  assert.equal(sendCall.args.convId, 'conv1');
  assert.equal(sendCall.args.expectedTitle, 'Fix build [GD:t1]');
  assert.equal(sendCall.args.shortTag, 't1');
  assert.equal(sendCall.args.taskRoot, '/tmp/tasks/gd_1');
  assert.equal(sendCall.args.modelLabel, '');
  assert.equal(sendCall.args.switchModel, false);
  assert.equal(sendCall.args.allowFocus, true);
  assert.equal(fb.delegateCalls, 0);
});

test('Native refuses images, folders, unselected conv, model mismatch, missing window, and Proxy forwarding with 0 delegated calls', async () => {
  const fb = strictRuntime();
  fb.cachedWindow = { pid: 4242, windowId: 77 };
  const h = scriptedHelper({
    discover: { ok: false, code: 'gemini-not-running', candidates: [], windowCount: 0, phase: 'before-send', uiMutated: false, fallbackSafe: true },
    snapshot: snap(SIDEBAR),
    inspect: args => args.convId === 'conv2'
      ? { ok: false, phase: 'before-send', code: 'conversation-not-selected', uiMutated: false, fallbackSafe: true }
      : snap(SIDEBAR),
    send: args => args.convId === 'conv2'
      ? { ok: false, phase: 'before-send', code: 'conversation-not-selected', uiMutated: false, fallbackSafe: true }
      : { ok: false, phase: 'before-send', code: 'model-mismatch', uiMutated: false, fallbackSafe: true, currentModel: 'Neon High' }
  });
  const d = createNativeDriver(fb, baseOpts(h, { }));

  // Proxy allows read-only listGeminiPids while blocking all delegated methods
  assert.equal(typeof d.listGeminiPids, 'function');
  assert.equal('listGeminiPids' in d, true);
  assert.equal(d.foreignMethod, undefined);
  assert.equal(d.findMainWindow, undefined);
  assert.equal('foreignMethod' in d, false);
  assert.deepEqual(d.cachedWindow, { pid: 4242, windowId: 77 });

  // Images & folders now run via native media transaction (0 delegated calls even on failure)
  await assert.rejects(d.dispatchNewTask({ text: 'hi', images: ['/tmp/a.png'] }), err => Boolean(err?.code));
  await assert.rejects(d.dispatchNewTask({ text: 'hi', visionFolder: '/tmp/v' }), err => Boolean(err?.code));
  const imgReply = await d.replyToConversation({ convId: 'conv1', text: 'hi', images: ['/tmp/a.png'] });
  assert.equal(imgReply.ok, false);
  const priorReply = await d.replyToConversation({ convId: 'conv1', text: 'hi', priorFolder: '/tmp/v' });
  assert.equal(priorReply.ok, false);
  const keepReply = await d.replyToConversation({ convId: 'conv1', text: 'hi', keepFolder: '/tmp/v' });
  assert.equal(keepReply.ok, false);

  // Unselected conversation -> precise Chinese error, no delegated fallback
  const unselReply = await d.replyToConversation({ convId: 'conv2', text: 'hi' });
  assert.equal(unselReply.ok, false);
  assert.equal(unselReply.code, 'conversation-not-selected');
  assert.match(unselReply.error, /未能确认目标会话/);

  const unselInspect = await d.inspectConversation({ convId: 'conv2' });
  assert.equal(unselInspect.ok, false);
  assert.equal(unselInspect.code, 'conversation-not-selected');

  // Model mismatch -> precise Chinese error, no delegated fallback
  await assert.rejects(
    d.dispatchNewTask({ text: 'hi', modelLabel: '3.1 Pro' }),
    err => err.code === 'model-mismatch' && /模型/.test(err.message) && /Neon High/.test(err.message)
  );
  const mismatchReply = await d.replyToConversation({ convId: 'conv1', text: 'hi', modelLabel: '3.1 Pro' });
  assert.equal(mismatchReply.ok, false);
  assert.equal(mismatchReply.code, 'model-mismatch');
  assert.match(mismatchReply.error, /模型/);

  // Missing window (autoLaunch disabled) -> gemini-window-not-found, never calls fallback.findMainWindow / launch_app
  fb.cachedWindow = null;
  fb.autoLaunch = false;
  await assert.rejects(d.dispatchNewTask({ text: 'hi' }), { code: 'gemini-window-not-found' });
  await assert.rejects(d.replyToConversation({ convId: 'conv1', text: 'hi' }), { code: 'gemini-window-not-found' });

  // Unavailable helper -> native-unavailable
  const dMissing = createNativeDriver(fb, { helperPath: '/nonexistent/gemini-native-driver' });
  await assert.rejects(dMissing.dispatchNewTask({ text: 'hi' }), { code: 'native-unavailable' });
  await assert.rejects(dMissing.getSidebar(), { code: 'native-unavailable' });

  assert.equal(fb.delegateCalls, 0);
});

test('built dist/gemini-native-driver stamp is verified and self-test passes', { skip: !existsSync(DEFAULT_NATIVE_HELPER) && 'helper not built' }, () => {
  const verdict = verifyNativeHelper(DEFAULT_NATIVE_HELPER);
  assert.equal(verdict.ok, true, `Expected stamp-verified helper, got ${JSON.stringify(verdict)}`);
  const out = JSON.parse(execFileSync(DEFAULT_NATIVE_HELPER, ['self-test'], { encoding: 'utf8' }));
  assert.deepEqual(out.failures, []);
  assert.equal(out.ok, true);
});
