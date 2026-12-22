import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EventEmitter } from 'node:events';

import {
  createNativeDriver,
  createHybridDriver,
  isFallbackSafe,
  selectNativeMainWindow
} from '../src/backends/gemini-desktop/native-driver.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { geminiChecks } from '../src/ui/shared/diagnostics-model.mjs';
import {
  buildGeminiDiagnostics,
  GEMINI_DESKTOP_DRIVER_OPTIONS
} from '../src/ui/native/components/settings-view.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');

const SIDEBAR_MD = [
  '- [1] AXButton (Task A [GD:a1], Ready) [id=sidebar.conversation.conv1 selected]',
  '- [2] AXButton (Task B [GD:b2], Ready) [id=sidebar.conversation.conv2]'
].join('\n');

const AFTER_NEW_MD = [
  '- [1] AXButton (Task C [GD:c3], In progress) [id=sidebar.conversation.conv3 selected]',
  '- [2] AXButton (Task A [GD:a1], Ready) [id=sidebar.conversation.conv1]',
  '- [3] AXButton (Task B [GD:b2], Ready) [id=sidebar.conversation.conv2]'
].join('\n');

const snap = (md, extra = {}) => ({
  ok: true,
  complete: true,
  selectedConvId: 'conv1',
  hasStop: false,
  draftLength: 0,
  attachments: 0,
  folders: 0,
  md,
  ...extra
});

function createTempPaths() {
  const dir = mkdtempSync(join(tmpdir(), 'agy-b2b-test-'));
  return {
    dir,
    paths: getDataPaths(dir),
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  };
}

function fakeCuaDriver() {
  const calls = [];
  return {
    calls,
    autoLaunch: false,
    cachedWindow: null,
    cuaBin: '/nonexistent/cua-driver',
    async withGuiLock(fn) { return fn(); },
    async ensureIpPreflight() { return { ok: true }; },
    async listGeminiPids() { return [4242]; },
    async findMainWindow() { calls.push('cua.findMainWindow'); return { pid: 4242, windowId: 77 }; },
    async dispatchNewTask(args) { calls.push({ op: 'cua.dispatchNewTask', args }); return { ok: true, submitted: true, backend: 'cua', convId: 'cua_new' }; },
    async replyToConversation(args) { calls.push({ op: 'cua.replyToConversation', args }); return { ok: true, submitted: true, backend: 'cua' }; },
    async inspectConversation(args) { calls.push({ op: 'cua.inspectConversation', args }); return { ok: true, backend: 'cua', parsed: { popupCount: 0 } }; },
    async stopConversation(args) { calls.push({ op: 'cua.stopConversation', args }); return { ok: true, stopped: true, backend: 'cua' }; },
    async getSidebar(args) { calls.push({ op: 'cua.getSidebar', args }); return [{ convId: 'conv1', title: 'Task A', status: 'Ready' }]; }
  };
}

function scriptedHelper(handlers) {
  const log = [];
  const cursors = {};
  const runHelper = async (cmd, args, opts) => {
    log.push({ cmd, args, opts });
    const h = handlers[cmd];
    if (Array.isArray(h)) {
      const i = cursors[cmd] || 0;
      cursors[cmd] = i + 1;
      const item = h[Math.min(i, h.length - 1)];
      return typeof item === 'function' ? item(args, opts) : item;
    }
    return typeof h === 'function' ? h(args, opts) : h;
  };
  return { log, runHelper };
}

test('B2b: expectedStartUs caching & forwarding across snapshot/send/inspect/stop/observe, cleared on window/identity loss', async () => {
  const startUs = 1765432100123456;
  const candidate = { pid: 4242, windowId: 77, startUs, title: 'Gemini', width: 1280, height: 800, hasComposer: true, hasSidebar: true };
  const picked = selectNativeMainWindow([candidate]);
  assert.equal(picked.win.startUs, startUs);

  const fb = fakeCuaDriver();
  let observedArgs = null;
  const h = scriptedHelper({
    discover: { ok: true, candidates: [candidate], windowCount: 1 },
    snapshot: [snap(SIDEBAR_MD), snap(AFTER_NEW_MD)],
    send: { ok: true, submitted: true, sendState: 'confirmed', started: true, uiMutated: true, actualModelLabel: 'Carbon', currentModel: 'Carbon', modelSwitched: true },
    inspect: { ok: true, complete: true, md: SIDEBAR_MD, selectedConvId: 'conv2', navigated: true, uiMutated: true },
    stop: { ok: true, stopped: true, clickedStop: true, navigated: true, uiMutated: true }
  });
  const d = createNativeDriver(fb, {
    runHelper: h.runHelper,
    fallbackPolicy: 'never',
    identityTimeoutMs: 50,
    identityIntervalMs: 5,
    sleep: async () => {},
    spawnObserver: async function* (args) {
      observedArgs = args;
      yield { type: 'state', md: SIDEBAR_MD, selectedConvId: 'conv1', hasStop: false, complete: true, at: 1 };
      yield { type: 'end' };
    }
  });

  // 1. dispatchNewTask populates cachedWindow with expectedStartUs, sends switchModel: true, returns actualModelLabel
  const dispatched = await d.dispatchNewTask({ text: 'build feature', shortTag: 'c3', modelLabel: 'Carbon' });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.actualModelLabel, 'Carbon');
  assert.deepEqual(fb.cachedWindow, { pid: 4242, windowId: 77, expectedStartUs: startUs });

  const preSnap = h.log.find(x => x.cmd === 'snapshot');
  assert.equal(preSnap.args.expectedStartUs, startUs);
  const newSend = h.log.find(x => x.cmd === 'send');
  assert.equal(newSend.args.expectedStartUs, startUs);
  assert.equal(newSend.args.switchModel, true);
  assert.equal(newSend.args.modelLabel, 'Carbon');

  // 2. inspect forwards expectedStartUs, allowFocus, onlyWhenBackground
  const insp = await d.inspectConversation({
    convId: 'conv2',
    expectedTitle: 'Task B',
    shortTag: 'b2',
    taskRoot: '/tmp/root',
    allowFocus: true,
    onlyWhenBackground: false
  });
  assert.equal(insp.ok, true);
  assert.equal(insp.navigated, true);
  assert.equal(insp.uiMutated, true);
  const inspCall = h.log.find(x => x.cmd === 'inspect');
  assert.equal(inspCall.args.expectedStartUs, startUs);
  assert.equal(inspCall.args.allowFocus, true);
  assert.equal(inspCall.args.onlyWhenBackground, false);
  assert.equal(inspCall.args.expectedTitle, 'Task B');
  assert.equal(inspCall.args.shortTag, 'b2');
  assert.equal(inspCall.args.taskRoot, '/tmp/root');

  // 3. stop forwards expectedStartUs, expectedTitle, shortTag, taskRoot, allowFocus: true
  const stopped = await d.stopConversation({ convId: 'conv2', expectedTitle: 'Task B', shortTag: 'b2', taskRoot: '/tmp/root' });
  assert.equal(stopped.ok, true);
  const stopCall = h.log.find(x => x.cmd === 'stop');
  assert.equal(stopCall.args.expectedStartUs, startUs);
  assert.equal(stopCall.args.allowFocus, true);
  assert.equal(stopCall.args.expectedTitle, 'Task B');
  assert.equal(stopCall.args.shortTag, 'b2');
  assert.equal(stopCall.args.taskRoot, '/tmp/root');

  // 4. observe forwards expectedStartUs
  for await (const _ of d.observeConversation({ convId: 'conv1' })) { /* drain */ }
  assert.equal(observedArgs.expectedStartUs, startUs);

  // 5. process-identity-mismatch clears cachedWindow
  const hLost = scriptedHelper({
    inspect: { ok: false, phase: 'before-send', code: 'process-identity-mismatch', uiMutated: false, fallbackSafe: true }
  });
  const dLost = createNativeDriver(fb, { runHelper: hLost.runHelper, fallbackPolicy: 'never' });
  const lostRes = await dLost.inspectConversation({ convId: 'conv1' });
  assert.equal(lostRes.ok, false);
  assert.equal(lostRes.code, 'process-identity-mismatch');
  assert.equal(fb.cachedWindow, null);
});

test('B2b: reply single-IPC skips redundant pre-snapshot, passes switchModel=false/allowFocus=true/modelLabel="", returns currentModel as actualModelLabel', async () => {
  const fb = fakeCuaDriver();
  fb.cachedWindow = { pid: 4242, windowId: 77, expectedStartUs: 99999 };
  const h = scriptedHelper({
    send: { ok: true, submitted: true, sendState: 'confirmed', started: true, uiMutated: true, navigated: true, currentModel: 'Helium' }
  });
  const d = createNativeDriver(fb, { runHelper: h.runHelper, fallbackPolicy: 'never' });

  const res = await d.replyToConversation({
    convId: 'conv2',
    text: 'continue work',
    expectedTitle: 'Task B',
    shortTag: 'b2',
    taskRoot: '/tmp/t',
    modelLabel: 'Neon'
  });

  assert.equal(res.ok, true);
  assert.equal(res.backend, 'native');
  assert.equal(res.actualModelLabel, 'Helium');
  assert.deepEqual(h.log.map(x => x.cmd), ['send']);
  assert.equal(h.log[0].args.mode, 'reply');
  assert.equal(h.log[0].args.modelLabel, '');
  assert.equal(h.log[0].args.switchModel, false);
  assert.equal(h.log[0].args.allowFocus, true);
  assert.equal(h.log[0].args.expectedStartUs, 99999);
  assert.equal(fb.calls.length, 0);
});

test('B2b: inspect onlyWhenBackground protection returns gemini-active-no-focus with uiMutated=false and safe Hybrid fallback', async () => {
  const fb = fakeCuaDriver();
  fb.cachedWindow = { pid: 4242, windowId: 77 };
  const h = scriptedHelper({
    inspect: {
      ok: false,
      phase: 'before-send',
      code: 'gemini-active-no-focus',
      uiMutated: false,
      fallbackSafe: true
    }
  });
  const strictNative = createNativeDriver(fb, { runHelper: h.runHelper, fallbackPolicy: 'never' });

  // Native-only returns structured failure with Chinese message
  const nativeOnly = await strictNative.inspectConversation({ convId: 'conv2' });
  assert.equal(nativeOnly.ok, false);
  assert.equal(nativeOnly.code, 'gemini-active-no-focus');
  assert.equal(nativeOnly.uiMutated, false);
  assert.equal(nativeOnly.fallbackSafe, true);
  assert.match(nativeOnly.error, /前台/);
  assert.equal(h.log[0].args.onlyWhenBackground, true);
  assert.equal(h.log[0].args.allowFocus, true);

  // Hybrid with CUA unavailable does NOT silently call CUA on read/stop
  const hybridNoCua = createHybridDriver(fb, strictNative, { isCuaAvailable: () => false });
  const noCuaRes = await hybridNoCua.inspectConversation({ convId: 'conv2' });
  assert.equal(noCuaRes.ok, false);
  assert.equal(noCuaRes.code, 'gemini-active-no-focus');
  assert.equal(fb.calls.length, 0);

  // Hybrid with CUA available MUST STILL respect foreground/no-focus guard and NOT call CUA
  const hybridWithCua = createHybridDriver(fb, strictNative, { isCuaAvailable: () => true });
  const fgRes = await hybridWithCua.inspectConversation({ convId: 'conv2' });
  assert.equal(fgRes.ok, false);
  assert.equal(fgRes.code, 'gemini-active-no-focus');
  assert.equal(fb.calls.length, 0);

  // Explicit allowFocus: false must also block CUA sidebar click fallback
  const noFocusRes = await hybridWithCua.inspectConversation({ convId: 'conv2', allowFocus: false });
  assert.equal(noFocusRes.ok, false);
  assert.equal(fb.calls.length, 0);
});

test('B2b P1 fixes: single-layer Hybrid recovers on window/AX/helper missing, inspect crash is fail-closed, stop preserves conversation-not-visible', async () => {
  // P1-1: strictNativeDriver failures before any UI touch carry fallbackSafe: true so single-layer Hybrid falls back to CUA
  const fb1 = fakeCuaDriver();
  fb1.cachedWindow = null;
  const strictNoWin = createNativeDriver(fb1, {
    fallbackPolicy: 'never',
    runHelper: async cmd => {
      if (cmd === 'discover') return { ok: false, code: 'ax-not-trusted', phase: 'before-send', uiMutated: false, fallbackSafe: true };
      throw new Error(`unexpected ${cmd}`);
    }
  });
  const hybrid1 = createHybridDriver(fb1, strictNoWin, { isCuaAvailable: () => true });
  const r1 = await hybrid1.dispatchNewTask({ text: 'hello' });
  assert.equal(r1.ok, true);
  assert.equal(r1.backend, 'cua');
  assert.equal(fb1.calls.length, 1);

  const fb2 = fakeCuaDriver();
  const strictMissingHelper = createNativeDriver(fb2, {
    fallbackPolicy: 'never',
    helperPath: '/nonexistent/gemini-native-driver-missing'
  });
  const hybrid2 = createHybridDriver(fb2, strictMissingHelper, { isCuaAvailable: () => true });
  const r2 = await hybrid2.getSidebar();
  assert.equal(r2[0].convId, 'conv1');
  assert.equal(fb2.calls.length, 1);
  assert.equal(fb2.calls[0].op, 'cua.getSidebar');

  // P1-2: inspect helper crash/timeout is fail-closed (never falls back to CUA)
  const fb3 = fakeCuaDriver();
  fb3.cachedWindow = { pid: 4242, windowId: 77 };
  const strictCrash = createNativeDriver(fb3, {
    fallbackPolicy: 'never',
    runHelper: async cmd => {
      if (cmd === 'inspect') throw Object.assign(new Error('helper crashed after press'), { code: 'native-helper-failed' });
      throw new Error(`unexpected ${cmd}`);
    }
  });
  const hybrid3 = createHybridDriver(fb3, strictCrash, { isCuaAvailable: () => true });
  const r3 = await hybrid3.inspectConversation({ convId: 'c1' });
  assert.equal(r3.ok, false);
  assert.equal(r3.fallbackSafe, false);
  assert.equal(fb3.calls.length, 0);

  // P1-4: stopConversation fallback from conversation-not-visible preserves conversation-not-visible when CUA returns conversation-not-found
  const fb4 = fakeCuaDriver();
  fb4.cachedWindow = { pid: 4242, windowId: 77 };
  fb4.stopConversation = async args => {
    fb4.calls.push({ op: 'cua.stopConversation', args });
    return { ok: false, stopped: false, code: 'conversation-not-found', error: 'missing in sidebar' };
  };
  const strictNotVis = createNativeDriver(fb4, {
    fallbackPolicy: 'never',
    runHelper: async cmd => {
      if (cmd === 'stop') return { ok: false, code: 'conversation-not-visible', phase: 'before-send', uiMutated: false, fallbackSafe: true };
      throw new Error(`unexpected ${cmd}`);
    }
  });
  const hybrid4 = createHybridDriver(fb4, strictNotVis, { isCuaAvailable: () => true });
  const r4 = await hybrid4.stopConversation({ convId: 'offscreen' });
  assert.equal(r4.ok, false);
  assert.equal(r4.stopped, false);
  assert.equal(r4.code, 'conversation-not-visible');
  assert.equal(fb4.calls.length, 1);
});

test('B2b: fail-closed invariants — any uiMutated:true or model/nav hard refusal has fallbackSafe=false, cuaCalls=0, Send<=1', async () => {
  const hardCases = [
    { code: 'model-not-found', uiMutated: true, fallbackSafe: false, modelSwitchAttempted: true, popoverDismissed: true },
    { code: 'model-not-found', uiMutated: false, fallbackSafe: true, modelSwitchAttempted: true, popoverDismissed: true },
    { code: 'model-not-selected', uiMutated: true, fallbackSafe: false, modelSwitchAttempted: true, popoverDismissed: true },
    { code: 'model-option-ambiguous', uiMutated: true, fallbackSafe: false, modelSwitchAttempted: true, popoverDismissed: true },
    { code: 'model-option-disabled', uiMutated: true, fallbackSafe: false, modelSwitchAttempted: true, popoverDismissed: true },
    { code: 'model-popover-missing', uiMutated: true, fallbackSafe: false, modelSwitchAttempted: true, popoverDismissed: false },
    { code: 'model-popover-ambiguous', uiMutated: true, fallbackSafe: false, modelSwitchAttempted: true, popoverDismissed: false },
    { code: 'popover-not-dismissed', uiMutated: true, fallbackSafe: false, modelSwitchAttempted: true, popoverDismissed: false },
    { code: 'selection-unconfirmed', uiMutated: true, fallbackSafe: false, navigationAttempted: true },
    { code: 'conversation-ambiguous', uiMutated: false, fallbackSafe: true },
    { code: 'conversation-busy', uiMutated: false, fallbackSafe: true },
    { code: 'task-marker-unconfirmed', uiMutated: false, fallbackSafe: true }
  ];

  for (const c of hardCases) {
    assert.equal(
      isFallbackSafe({ ok: false, phase: 'before-send', ...c }),
      false,
      `isFallbackSafe must reject ${JSON.stringify(c)}`
    );
  }

  // Verify Hybrid dispatchNewTask & replyToConversation never fall back to CUA on uiMutated:true
  for (const failureReceipt of [
    { ok: false, phase: 'before-send', code: 'model-not-found', uiMutated: true, fallbackSafe: true, modelSwitchAttempted: true, popoverDismissed: true },
    { ok: false, phase: 'before-send', code: 'model-not-selected', uiMutated: true, fallbackSafe: false, modelSwitchAttempted: true, popoverDismissed: true },
    { ok: false, phase: 'before-send', code: 'popover-not-dismissed', uiMutated: true, fallbackSafe: false, modelSwitchAttempted: true, popoverDismissed: false }
  ]) {
    const fb = fakeCuaDriver();
    fb.cachedWindow = { pid: 4242, windowId: 77 };
    const h = scriptedHelper({
      snapshot: snap(SIDEBAR_MD),
      send: failureReceipt
    });
    const strictNative = createNativeDriver(fb, { runHelper: h.runHelper, fallbackPolicy: 'never' });
    const hybrid = createHybridDriver(fb, strictNative, { isCuaAvailable: () => true });
    await assert.rejects(
      hybrid.dispatchNewTask({ text: 'hello', modelLabel: 'Carbon' }),
      err => err.code === failureReceipt.code
        && err.uiMutated === true
        && err.fallbackSafe === false
        && err.modelSwitchAttempted === true
    );
    assert.equal(fb.calls.length, 0);
    assert.equal(h.log.filter(x => x.cmd === 'send').length, 1);
  }

  // Verify Hybrid replyToConversation & inspectConversation never fall back on selection-unconfirmed (uiMutated: true)
  {
    const fb = fakeCuaDriver();
    fb.cachedWindow = { pid: 4242, windowId: 77 };
    const receipt = { ok: false, phase: 'before-send', code: 'selection-unconfirmed', uiMutated: true, fallbackSafe: false, navigationAttempted: true };
    const h = scriptedHelper({ send: receipt, inspect: receipt, stop: receipt });
    const strictNative = createNativeDriver(fb, { runHelper: h.runHelper, fallbackPolicy: 'never' });
    const hybrid = createHybridDriver(fb, strictNative, { isCuaAvailable: () => true });

    const rep = await hybrid.replyToConversation({ convId: 'conv2', text: 'hi' });
    assert.equal(rep.ok, false);
    assert.equal(rep.code, 'selection-unconfirmed');
    assert.equal(rep.uiMutated, true);
    assert.equal(rep.fallbackSafe, false);
    assert.equal(rep.navigationAttempted, true);

    const insp = await hybrid.inspectConversation({ convId: 'conv2' });
    assert.equal(insp.ok, false);
    assert.equal(insp.code, 'selection-unconfirmed');
    assert.equal(insp.uiMutated, true);
    assert.equal(insp.fallbackSafe, false);

    const stp = await hybrid.stopConversation({ convId: 'conv2' });
    assert.equal(stp.ok, false);
    assert.equal(stp.code, 'selection-unconfirmed');
    assert.equal(stp.uiMutated, true);

    assert.equal(fb.calls.length, 0);
    assert.equal(h.log.filter(x => x.cmd === 'send').length, 1);
  }
});

test('B2b: offscreen conversation-not-visible — Hybrid falls back to CUA, Native-only preserves code, and confirmExitAfterWindowLoss never marks stopped:true', async () => {
  const notVisible = { ok: false, phase: 'before-send', code: 'conversation-not-visible', uiMutated: false, fallbackSafe: true };

  // 1. Hybrid with CUA available safely falls back to CUA
  {
    const fb = fakeCuaDriver();
    fb.cachedWindow = { pid: 4242, windowId: 77 };
    const h = scriptedHelper({ send: notVisible, inspect: notVisible, stop: notVisible });
    const strictNative = createNativeDriver(fb, { runHelper: h.runHelper, fallbackPolicy: 'never' });
    const hybrid = createHybridDriver(fb, strictNative, { isCuaAvailable: () => true });

    assert.equal((await hybrid.replyToConversation({ convId: 'offscreen', text: 'hi' })).backend, 'cua');
    assert.equal((await hybrid.inspectConversation({ convId: 'offscreen' })).backend, 'cua');
    assert.equal((await hybrid.stopConversation({ convId: 'offscreen' })).backend, 'cua');
    assert.deepEqual(fb.calls.map(c => c.op), ['cua.replyToConversation', 'cua.inspectConversation', 'cua.stopConversation']);
  }

  // 2. Hybrid without CUA preserves conversation-not-visible code (never overwritten)
  {
    const fb = fakeCuaDriver();
    fb.cachedWindow = { pid: 4242, windowId: 77 };
    const h = scriptedHelper({ send: notVisible, inspect: notVisible });
    const strictNative = createNativeDriver(fb, { runHelper: h.runHelper, fallbackPolicy: 'never' });
    const hybrid = createHybridDriver(fb, strictNative, { isCuaAvailable: () => false });

    await assert.rejects(
      hybrid.replyToConversation({ convId: 'offscreen', text: 'hi' }),
      err => err.code === 'conversation-not-visible' && /可见侧栏/.test(err.message)
    );
    const insp = await hybrid.inspectConversation({ convId: 'offscreen' });
    assert.equal(insp.ok, false);
    assert.equal(insp.code, 'conversation-not-visible');
    assert.equal(fb.calls.length, 0);
  }

  // 3. Backend cancellation with offscreen conversation-not-visible must NEVER misjudge stopped:true
  const { paths, cleanup } = createTempPaths();
  try {
    const signal = new AbortController();
    const cua = fakeCuaDriver();
    const strictNative = {
      isNativeAvailable: () => true,
      async dispatchNewTask() {
        return { ok: true, submitted: true, sendState: 'confirmed', backend: 'native', started: true, convId: 'offscreen_conv', title: 'Offscreen' };
      },
      async *observeConversation() {
        throw new Error('observer unavailable');
      },
      async stopConversation() {
        return { ok: false, phase: 'before-send', code: 'conversation-not-visible', uiMutated: false, fallbackSafe: true, error: '目标会话不在可见侧栏' };
      },
      async getSidebar() {
        // Even if sidebar shows no "In progress" items, conversation-not-visible must NOT be treated as conversation-not-found!
        return [{ convId: 'conv1', title: 'Other', status: 'Ready' }];
      },
      async listGeminiPids() {
        return [4242];
      }
    };
    const backend = createGeminiDesktopBackend({
      paths,
      driver: cua,
      nativeDriver: strictNative,
      thinkingReader: null,
      notify() {},
      isScreenLocked: async () => false,
      probeServices: {
        desktopVersion: async () => '1.159.4',
        appInstalled: () => true,
        cuaInstalled: () => false,
        verifyHelper: () => ({ ok: true }),
        runProbe: async () => ({ ok: true, axTrusted: true, appRunning: true, windowReachable: true, observerCapable: true }),
        guardOptions: { launcherAppPath: '', requireTunPrefix: '', timezoneFile: '' }
      },
      adminClient: {
        paths: { eventsJsonl: join(paths.geminiDir, 'events.jsonl') },
        async health() { return { ok: true }; },
        async issueRun() { return { run_token: 'tok', run_secret: 'sec' }; },
        async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; },
        async getRunStatus() { return { status: 'revoked', still_alive: [], in_flight_calls: 0 }; }
      },
      watchOutbox() { return Object.assign(new EventEmitter(), { close() {} }); }
    });
    const nativeSettings = { platforms: { 'gemini-desktop': { desktopDriver: 'native' } } };
    await backend.probe(nativeSettings, { forceRefresh: true });
    const execResult = await backend.execute({
      sessionId: 'gd_offscreen',
      runId: 'run_offscreen',
      turn: 1,
      isResume: false,
      backendSessionId: '',
      prompt: 'test',
      permission: 'read-only',
      model: 'neon',
      effectiveCwd: paths.geminiDir,
      settings: nativeSettings,
      signal: signal.signal,
      registerAbortHandler() {},
      async onBackendSessionId() {},
      async onUsage() {},
      onEvent() {},
      onStatusLine(line) {
        if (line.includes('正在执行任务')) setImmediate(() => signal.abort());
      }
    });
    // Because stop returned conversation-not-visible (NOT conversation-not-found), confirmExitAfterWindowLoss
    // must keep stopped=false so execute() returns 'cancel_unconfirmed' instead of falsely declaring 'interrupted' (stopped=true)!
    assert.equal(execResult.status, 'cancel_unconfirmed');
    assert.equal(cua.calls.length, 0);
  } finally {
    cleanup();
  }
});

test('B2b: PARTIAL_MISSING_CAPABILITIES, hybrid CUA probe decoupling, and UI zero-warning / static DOM redlines', async () => {
  const { paths, cleanup } = createTempPaths();
  try {
    // 1. Auto mode without CUA -> partial with ['navigateOffscreen', 'images', 'folders']
    const partialBackend = createGeminiDesktopBackend({
      paths,
      adminClient: { health: async () => ({ ok: true }) },
      nativeDriver: { isNativeAvailable: () => true },
      probeServices: {
        desktopVersion: async () => '1.159.4',
        appInstalled: () => true,
        cuaInstalled: () => false,
        verifyHelper: () => ({ ok: true }),
        runProbe: async () => ({ ok: true, axTrusted: true, appRunning: false }),
        guardOptions: { launcherAppPath: '', requireTunPrefix: '', timezoneFile: '' }
      }
    });
    const partialProbe = await partialBackend.probe({ platforms: { 'gemini-desktop': { desktopDriver: 'auto' } } }, { forceRefresh: true });
    assert.equal(partialProbe.available, true);
    assert.equal(partialProbe.activeDriver, 'native');
    assert.equal(partialProbe.coverage, 'full');
    assert.deepEqual(partialProbe.missingCapabilities, []);
    assert.deepEqual(partialProbe.checks.cuaOptional.optionalFor, ['navigateOffscreen']);

    // 2. Auto mode WITH CUA -> hybrid routing with write:'hybrid', writeText:'native', writeMedia:'native', fallback:'cua' AND CUA probe MUST still run
    let cuaProbeRuns = 0;
    const hybridBackend = createGeminiDesktopBackend({
      paths,
      adminClient: { health: async () => ({ ok: true }) },
      nativeDriver: { isNativeAvailable: () => true },
      probeServices: {
        desktopVersion: async () => '1.159.4',
        appInstalled: () => true,
        cuaInstalled: () => true,
        verifyHelper: () => ({ ok: true }),
        runProbe: async () => ({ ok: true, axTrusted: true, appRunning: false }),
        probeCuaCompat: async () => {
          cuaProbeRuns++;
          return { ok: true, version: '0.77.0', errors: [], warnings: [] };
        },
        guardOptions: { launcherAppPath: '', requireTunPrefix: '', timezoneFile: '' }
      }
    });
    const hybridProbe = await hybridBackend.probe({ platforms: { 'gemini-desktop': { desktopDriver: 'auto' } } }, { forceRefresh: true });
    assert.equal(cuaProbeRuns, 1);
    assert.equal(hybridProbe.activeDriver, 'hybrid');
    assert.deepEqual(hybridProbe.driverRouting, {
      read: 'native',
      stop: 'native',
      write: 'hybrid',
      writeText: 'native',
      writeMedia: 'native',
      fallback: 'cua'
    });
    assert.equal(hybridProbe.checks.cuaCompat.ok, true);

    // 3. UI diagnostics copy & zero warnings
    assert.equal(GEMINI_DESKTOP_DRIVER_OPTIONS[0].label, '自动（原生优先，CUA 可选辅助）');
    const hybridDiag = buildGeminiDiagnostics({ policy: { desktopDriver: 'auto' }, probe: hybridProbe });
    assert.equal(hybridDiag.chips.find(c => c.key === 'driver').label, '驱动 auto → 混合（Native 优先 + CUA 可选辅助）');

    const partialDiag = buildGeminiDiagnostics({ policy: { desktopDriver: 'auto' }, probe: partialProbe });
    assert.equal(partialDiag.detail, '原生驱动已完整就绪（极长历史会话定位可由 CUA 辅助）');

    const checksView = geminiChecks({
      checks: {
        clashTun: { ok: true },
        aiTz: { ok: true },
        launcher: { ok: true, launcherAppPath: '/Applications/Gemini.app' },
        nativeBinary: { ok: true },
        accessibility: { ok: true, axTrusted: true, appRunning: false },
        cuaOptional: { installed: false, active: false, optionalFor: ['navigateOffscreen'] }
      },
      warnings: []
    });
    assert.equal(checksView.passed, 6);
    assert.equal(checksView.items.length, 6);
    assert.equal(checksView.open, false);
    assert.equal(
      checksView.items.find(i => i.key === 'cuaOptional').detail,
      '未安装 · 原生驱动已完整就绪（极长历史会话定位可由 CUA 辅助）'
    );

    // 4. Static DOM redline scan
    for (const rel of ['src/ui/shared/diagnostics-model.mjs', 'src/ui/native/components/settings-view.mjs']) {
      const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
      for (const forbidden of ['innerHTML', 'dangerouslySetInnerHTML', 'window.confirm', 'backdrop-filter', 'node:', '⚠']) {
        assert.equal(src.includes(forbidden), false, `${rel} must not contain ${forbidden}`);
      }
    }
  } finally {
    cleanup();
  }
});
