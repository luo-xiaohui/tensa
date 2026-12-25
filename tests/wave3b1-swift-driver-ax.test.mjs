import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  AxReaderQueue,
  createGeminiThinkingReader,
  createGeminiSelectedConversationReader
} from '../src/backends/gemini-desktop/thinking-stream.mjs';
import { createNativeDriver, createHybridDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { DesktopRuntime } from '../src/backends/gemini-desktop/desktop-runtime.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DRIVER_SWIFT = join(REPO_ROOT, 'src/backends/gemini-desktop/gemini-native-driver.swift');
const READER_SWIFT = join(REPO_ROOT, 'src/backends/gemini-desktop/ax-thinking-reader.swift');

function mockChildExecution() {
  const calls = [];
  const execute = (binary, args, options, cb) => {
    const child = new EventEmitter();
    child.pid = 40000 + calls.length;
    const entry = {
      binary,
      args,
      options,
      child,
      respond(err, out = '') {
        cb(err, out);
        child.emit('close', err ? 1 : 0);
      }
    };
    calls.push(entry);
    return child;
  };
  return { calls, execute };
}

function makeFakeFallback(overrides = {}) {
  const runtime = new DesktopRuntime({
    autoLaunch: true,
    launcherAppPath: '/Applications/GeminiLauncher.app',
    ...overrides
  });
  Object.assign(runtime, {
    ensureIpPreflight: async () => ({ ok: true, launcherAppPath: '/Applications/GeminiLauncher.app' }),
    dispatchNewTask: async () => ({ ok: true, backend: 'cua' }),
    replyToConversation: async () => ({ ok: true, backend: 'cua' }),
    inspectConversation: async () => ({ ok: true, backend: 'cua' }),
    stopConversation: async () => ({ ok: true, backend: 'cua' }),
    getSidebar: async () => ([]),
    detachVisionFolder: async () => ({ ok: true, detached: true, backend: 'cua' })
  }, overrides);
  return runtime;
}

const makeCandidate = (pid, windowId, startUs = 1234567890) => ({
  pid,
  windowId,
  startUs,
  title: 'Gemini',
  width: 1200,
  height: 800,
  hasComposer: true,
  hasSidebar: true,
  score: 100
});

const SAMPLE_MD = [
  '- [0] AXButton (Active Task) [id=sidebar.conversation.c_active selected]',
  '- [1] AXButton (Other Task) [id=sidebar.conversation.c_other]',
  '- [2] AXTextArea (Ask Gemini)',
  '- [3] AXButton (Send)'
].join('\n');

test('Swift native driver and AX thinking reader pass --self-test', { skip: process.platform !== 'darwin' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-w3b1-swift-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const driverBin = join(dir, 'driver');
  const c1 = spawnSync('swiftc', ['-Onone', DRIVER_SWIFT, '-o', driverBin], { encoding: 'utf8', timeout: 300_000 });
  assert.equal(c1.status, 0, c1.stderr || c1.stdout);
  const r1 = spawnSync(driverBin, ['--self-test'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(r1.status, 0, r1.stderr || r1.stdout);
  const j1 = JSON.parse(r1.stdout);
  assert.equal(j1.ok, true);
  assert.deepEqual(j1.failures, []);

  const readerBin = join(dir, 'reader');
  const c2 = spawnSync('swiftc', ['-Onone', '-parse-as-library', READER_SWIFT, '-o', readerBin], { encoding: 'utf8', timeout: 300_000 });
  assert.equal(c2.status, 0, c2.stderr || c2.stdout);
  const r2 = spawnSync(readerBin, ['--self-test'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(r2.status, 0, r2.stderr || r2.stdout);
  const j2 = JSON.parse(r2.stdout);
  assert.equal(j2.ok, true);
  assert.deepEqual(j2.failures, []);
});

test('AxReaderQueue enforces per-PID regular concurrency 1, independent captureFinal slot, runKey replacement, abort and 1600ms wait timeout', async () => {
  let nowMs = 10_000;
  const gate = new AxReaderQueue({ maxWaitMs: 40, now: () => nowMs });

  const started = [];
  let releaseFirst;
  let releaseFinal;

  // Regular read 1 occupies regular slot
  const p1 = gate.enqueue({ pid: 100, runKey: 'r1', isFinal: false }, () => new Promise(resolve => {
    started.push('regular-1');
    releaseFirst = () => resolve('res-1');
  }));

  // captureFinal runs concurrently in independent final slot
  const pFinal = gate.enqueue({ pid: 100, runKey: 'r1', isFinal: true }, () => new Promise(resolve => {
    started.push('final-1');
    releaseFinal = () => resolve('res-final');
  }));

  assert.deepEqual(started, ['regular-1', 'final-1']);

  // Queue two regular reads with same runKey: second replaces first (first resolves null)
  const p2a = gate.enqueue({ pid: 100, runKey: 'r2', isFinal: false }, async () => {
    started.push('regular-2a');
    return 'res-2a';
  });
  const p2b = gate.enqueue({ pid: 100, runKey: 'r2', isFinal: false }, async () => {
    started.push('regular-2b');
    return 'res-2b';
  });
  assert.equal(await p2a, null);

  // Aborted queued item drops immediately
  const ac = new AbortController();
  const pAborted = gate.enqueue({ pid: 100, runKey: 'r3', isFinal: false, signal: ac.signal }, async () => {
    started.push('regular-aborted');
    return 'never';
  });
  ac.abort();
  assert.equal(await pAborted, null);

  releaseFinal();
  assert.equal(await pFinal, 'res-final');
  releaseFirst();
  assert.equal(await p1, 'res-1');
  assert.equal(await p2b, 'res-2b');
  assert.deepEqual(started, ['regular-1', 'final-1', 'regular-2b']);

  // Wait timeout drops queued regular item
  let releaseBlocker;
  const blocker = gate.enqueue({ pid: 200, runKey: 'b1', isFinal: false }, () => new Promise(resolve => {
    releaseBlocker = () => resolve('blocker-done');
  }));
  const timedOut = gate.enqueue({ pid: 200, runKey: 'b2', isFinal: false }, async () => 'too-late');
  assert.equal(await timedOut, null);
  releaseBlocker();
  assert.equal(await blocker, 'blocker-done');
});

test('AxReaderQueue yields regular reads on GUI lock, backs off 1600->3200->6400ms on ax-busy, resets on success, and caches selected conversation for 500ms', async () => {
  let nowMs = 50_000;
  const gate = new AxReaderQueue({ now: () => nowMs, selectedCacheMs: 500 });
  const { calls, execute } = mockChildExecution();
  const reader = createGeminiThinkingReader({ platform: 'darwin', binary: process.execPath, execute, gate });
  const selectedReader = createGeminiSelectedConversationReader({ platform: 'darwin', binary: process.execPath, execute, gate });

  // GUI lock yields regular read, allows isFinal
  let guiLocked = true;
  assert.equal(await reader({ shortTag: 'tagA', convId: 'c_1', turn: 1, pid: 555, isGuiLocked: () => guiLocked }), null);
  assert.equal(calls.length, 0);

  const finalPromise = reader({ shortTag: 'tagA', convId: 'c_1', turn: 1, pid: 555, isFinal: true, isGuiLocked: () => guiLocked });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes('--conv-id'));
  assert.equal(calls[0].args[calls[0].args.indexOf('--conv-id') + 1], 'c_1');
  calls[0].respond(null, JSON.stringify({ ok: true, matched: true, title: 'Thinking', steps: [] }));
  assert.equal((await finalPromise)?.matched, true);

  guiLocked = false;

  // ax-busy backoff progression: 1600 -> 3200 -> 6400
  const b1 = reader({ shortTag: 'tagA', convId: 'c_1', turn: 1, pid: 555 });
  calls.at(-1).respond(null, JSON.stringify({ ok: false, code: 'ax-busy' }));
  assert.equal(await b1, null);
  // During 1600ms backoff, regular read is dropped without spawning
  const c1 = calls.length;
  nowMs += 1599;
  assert.equal(await reader({ shortTag: 'tagA', convId: 'c_1', turn: 1, pid: 555 }), null);
  assert.equal(calls.length, c1);

  nowMs += 1;
  const b2 = reader({ shortTag: 'tagA', convId: 'c_1', turn: 1, pid: 555 });
  assert.equal(calls.length, c1 + 1);
  calls.at(-1).respond(null, JSON.stringify({ ok: false, code: 'ax-busy' }));
  assert.equal(await b2, null);

  // During 3200ms backoff, dropped at 3199ms, allowed at 3200ms
  const c2 = calls.length;
  nowMs += 3199;
  assert.equal(await reader({ shortTag: 'tagA', convId: 'c_1', turn: 1, pid: 555 }), null);
  assert.equal(calls.length, c2);

  nowMs += 1;
  const b3 = reader({ shortTag: 'tagA', convId: 'c_1', turn: 1, pid: 555 });
  assert.equal(calls.length, c2 + 1);
  calls.at(-1).respond(null, JSON.stringify({ ok: false, code: 'ax-busy' }));
  assert.equal(await b3, null);

  // During 6400ms backoff, dropped at 6399ms, allowed at 6400ms
  const c3 = calls.length;
  nowMs += 6399;
  assert.equal(await reader({ shortTag: 'tagA', convId: 'c_1', turn: 1, pid: 555 }), null);
  assert.equal(calls.length, c3);

  // Success resets backoff
  nowMs += 1;
  const okRead = reader({ shortTag: 'tagA', convId: 'c_1', turn: 1, pid: 555 });
  assert.equal(calls.length, c3 + 1);
  calls.at(-1).respond(null, JSON.stringify({ ok: true, matched: true, title: 'Done', steps: [] }));
  assert.equal((await okRead)?.matched, true);

  // Next ax-busy after reset starts back at 1600ms (not 6400ms)
  const b4 = reader({ shortTag: 'tagA', convId: 'c_1', turn: 1, pid: 555 });
  calls.at(-1).respond(null, JSON.stringify({ ok: false, code: 'ax-busy' }));
  assert.equal(await b4, null);
  nowMs += 1600;
  const c4 = calls.length;
  const afterReset = reader({ shortTag: 'tagA', convId: 'c_1', turn: 1, pid: 555 });
  assert.equal(calls.length, c4 + 1);
  calls.at(-1).respond(null, JSON.stringify({ ok: true, matched: true, title: 'OK', steps: [] }));
  assert.equal((await afterReset)?.matched, true);

  // 500ms selected-conversation cache
  const sel1 = selectedReader({ pid: 555, windowId: 7 });
  calls.at(-1).respond(null, JSON.stringify({ ok: true, convId: 'c_cached', timedOut: false }));
  assert.equal((await sel1)?.convId, 'c_cached');

  const countBeforeCache = calls.length;
  nowMs += 300;
  const sel2 = await selectedReader({ pid: 555, windowId: 7 });
  assert.equal(sel2?.convId, 'c_cached');
  assert.equal(calls.length, countBeforeCache);

  nowMs += 250;
  const sel3 = selectedReader({ pid: 555, windowId: 7 });
  assert.equal(calls.length, countBeforeCache + 1);
  calls.at(-1).respond(null, JSON.stringify({ ok: true, convId: 'c_fresh', timedOut: false }));
  assert.equal((await sel3)?.convId, 'c_fresh');
});

test('native-driver uses maxElements 2400, accepts controlsComplete on read-only snapshot/inspect, and rejects truncated forWrite', async () => {
  const seen = [];
  const fallback = makeFakeFallback();
  const driver = createNativeDriver(fallback, {
    fallbackPolicy: 'never',
    available: () => true,
    sleep: async () => {},
    runHelper: async (cmd, payload) => {
      seen.push({ cmd, payload });
      if (cmd === 'discover') {
        return {
          ok: true,
          discoveryComplete: true,
          windowCount: 1,
          candidates: [makeCandidate(901, 11, 1234567890)]
        };
      }
      if (cmd === 'snapshot') {
        return {
          ok: true,
          md: SAMPLE_MD,
          complete: false,
          truncated: true,
          controlsComplete: true,
          sidebarBounded: true,
          timedOut: false,
          draftLength: 0,
          folders: 0,
          attachments: 0
        };
      }
      if (cmd === 'inspect') {
        return {
          ok: true,
          md: SAMPLE_MD,
          complete: false,
          truncated: true,
          controlsComplete: true,
          timedOut: false
        };
      }
      return { ok: true };
    }
  });

  const evidence = await driver.getSidebarEvidence();
  assert.equal(evidence.ok, true);
  assert.equal(evidence.truncated, true);
  assert.equal(evidence.sidebarBounded, true);
  assert.equal(evidence.pid, 901);
  assert.equal(evidence.startUs, 1234567890);
  assert.equal(evidence.windowId, 11);
  assert.equal(evidence.rows.length, 2);
  assert.equal(seen.find(s => s.cmd === 'snapshot').payload.maxElements, 2400);

  const inspected = await driver.inspectConversation({ convId: 'c_active' });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.truncated, true);
  assert.equal(inspected.controlsComplete, true);
  assert.equal(seen.find(s => s.cmd === 'inspect').payload.maxElements, 2400);

  // forWrite snapshot MUST reject truncated even when controlsComplete is true
  await assert.rejects(
    () => driver.dispatchNewTask({ text: 'hello', shortTag: 'tag1' }),
    err => err?.code === 'tree-incomplete'
  );

  // Hybrid driver exposes getSidebarEvidence
  const hybrid = createHybridDriver(null, driver, { isCuaAvailable: () => false });
  const hEv = await hybrid.getSidebarEvidence();
  assert.equal(hEv.ok, true);
  assert.equal(hEv.sidebarBounded, true);
});

test('resolveWindow rejects missing launcher with gemini-launcher-required and never bare-launches /Applications/Gemini.app', async () => {
  const launched = [];
  const fallback = makeFakeFallback({
    launcherAppPath: '',
    ensureIpPreflight: async () => ({ ok: true, launcherAppPath: '' })
  });
  const driver = createNativeDriver(fallback, {
    fallbackPolicy: 'never',
    available: () => true,
    launchApp: async path => { launched.push(path); },
    runHelper: async cmd => {
      if (cmd === 'discover') {
        return { ok: true, discoveryComplete: true, windowCount: 0, appCount: 0, apps: [], candidates: [] };
      }
      return { ok: false };
    }
  });

  await assert.rejects(
    () => driver.dispatchNewTask({ text: 'hello' }),
    err => err?.code === 'gemini-launcher-required'
  );
  assert.deepEqual(launched, []);
});

test('resolveWindow 0-window deadlock recovery requires discoveryComplete && windowCount === 0, respects pluginLaunchedPids and max 2 retries', async () => {
  // 1) Incomplete discovery must NOT trigger deadlock recovery
  let confirmCalls = 0;
  let recoverCalls = 0;
  const fbIncomplete = makeFakeFallback({
    canRecoverDeadlock: () => true,
    _confirmPersistentDeadlockAsync: async () => { confirmCalls++; return true; },
    _recoverDeadlockedGemini: async () => { recoverCalls++; return { beforeSet: new Set(), tracked: new Set() }; }
  });
  fbIncomplete.pluginLaunchedPids.set(700, '100');
  const drvIncomplete = createNativeDriver(fbIncomplete, {
    fallbackPolicy: 'never',
    available: () => true,
    launchTimeoutMs: 5,
    launchPollIntervalMs: 1,
    sleep: async () => {},
    launchApp: async () => {},
    runHelper: async () => ({ ok: true, discoveryComplete: false, windowCount: 0, appCount: 1, apps: [{ pid: 700, startUs: 100 }], candidates: [] })
  });
  await assert.rejects(() => drvIncomplete.dispatchNewTask({ text: 'hi' }), err => err?.code === 'gemini-window-not-found');
  assert.equal(confirmCalls, 0);
  assert.equal(recoverCalls, 0);

  // 2) Pre-launch non-plugin PID deadlock refuses SIGKILL -> gemini-deadlock-detected
  const fbUserPid = makeFakeFallback({
    canRecoverDeadlock: () => true,
    _confirmPersistentDeadlockAsync: async () => true,
    _recoverDeadlockedGemini: async () => { throw new Error('must not kill user pid'); }
  });
  const drvUserPid = createNativeDriver(fbUserPid, {
    fallbackPolicy: 'never',
    available: () => true,
    runHelper: async () => ({ ok: true, discoveryComplete: true, windowCount: 0, appCount: 1, apps: [{ pid: 888, startUs: 200 }], candidates: [] })
  });
  await assert.rejects(() => drvUserPid.dispatchNewTask({ text: 'hi' }), err => err?.code === 'gemini-deadlock-detected');

  // 3) Cold-start >7000ms still 0-window recovers up to max 2 times
  let clock = 1000;
  let coldRecovers = 0;
  let coldLaunched = false;
  const fbCold = makeFakeFallback({
    canRecoverDeadlock: () => true,
    _findGeminiAppPidsAsync: async () => (coldLaunched ? [910 + coldRecovers] : []),
    _trackLaunchPids: async (launch, pids) => {
      for (const p of pids) {
        launch.tracked.add(p);
        fbCold.pluginLaunchedPids.set(p, '1000');
      }
    },
    _confirmPersistentDeadlockAsync: async () => true,
    _recoverDeadlockedGemini: async ({ targetPid }) => {
      coldRecovers++;
      fbCold.pluginLaunchedPids.delete(targetPid);
      const nextPid = 910 + coldRecovers;
      fbCold.pluginLaunchedPids.set(nextPid, '1001');
      return { beforeSet: new Set(), tracked: new Set([nextPid]) };
    }
  });
  const drvCold = createNativeDriver(fbCold, {
    fallbackPolicy: 'never',
    available: () => true,
    now: () => clock,
    launchTimeoutMs: 12_000,
    launchPollIntervalMs: 1,
    deadlockThresholdMs: 7000,
    sleep: async () => { clock += 4000; },
    launchApp: async () => { coldLaunched = true; },
    runHelper: async (cmd) => {
      if (cmd === 'discover') {
        if (!coldLaunched) {
          return { ok: false, code: 'gemini-not-running' };
        }
        if (coldRecovers >= 2) {
          return {
            ok: true,
            discoveryComplete: true,
            windowCount: 1,
            candidates: [makeCandidate(912, 22, 5555)]
          };
        }
        return {
          ok: true,
          discoveryComplete: true,
          windowCount: 0,
          appCount: 1,
          apps: [{ pid: 910 + coldRecovers, startUs: 1000 + coldRecovers }],
          candidates: []
        };
      }
      if (cmd === 'snapshot') return { ok: true, md: SAMPLE_MD, complete: true, draftLength: 0, folders: 0, attachments: 0 };
      if (cmd === 'send') return { ok: true, submitted: true, sendState: 'confirmed', started: true };
      return { ok: true };
    }
  });
  const res = await drvCold.dispatchNewTask({ text: 'hello', shortTag: 'tag1' });
  assert.equal(res.ok, true);
  assert.equal(coldRecovers, 2);
});

test('withFreshWindowRetry retries once on zero-mutation window-lost from cache, preserves cache on mismatched startUs, and never retries uiMutated', async () => {
  const fallback = makeFakeFallback();
  fallback.cachedWindow = { pid: 100, windowId: 1, expectedStartUs: 1111 };

  let discoverCount = 0;
  let inspectCount = 0;
  const driver = createNativeDriver(fallback, {
    fallbackPolicy: 'never',
    available: () => true,
    runHelper: async (cmd, payload) => {
      if (cmd === 'discover') {
        discoverCount++;
        return {
          ok: true,
          discoveryComplete: true,
          windowCount: 1,
          candidates: [makeCandidate(200, 2, 2222)]
        };
      }
      if (cmd === 'inspect') {
        inspectCount++;
        if (payload.pid === 100) {
          return { ok: false, code: 'window-identity-mismatch', phase: 'before-send', uiMutated: false };
        }
        return { ok: true, md: SAMPLE_MD, complete: true };
      }
      if (cmd === 'stop') {
        return { ok: false, code: 'window-identity-mismatch', phase: 'after-click', uiMutated: true };
      }
      return { ok: true };
    }
  });

  // Zero-mutation window-lost from cache -> clears cache, re-discovers, retries once
  const inspected = await driver.inspectConversation({ convId: 'c_active' });
  assert.equal(inspected.ok, true);
  assert.equal(discoverCount, 1);
  assert.equal(inspectCount, 2);
  assert.equal(fallback.cachedWindow.pid, 200);
  assert.equal(fallback.cachedWindow.expectedStartUs, 2222);

  // uiMutated === true must NOT retry
  const prevDiscover = discoverCount;
  const stopped = await driver.stopConversation({ convId: 'c_active' });
  assert.equal(stopped.ok, false);
  assert.equal(discoverCount, prevDiscover);
});

test('onSubmitted fires immediately after Send confirms before 7s sidebar identity loop, and conversation-too-long is a hard refusal', async () => {
  const events = [];
  const fallback = makeFakeFallback();
  let snapshotCalls = 0;
  const driver = createNativeDriver(fallback, {
    fallbackPolicy: 'never',
    available: () => true,
    identityTimeoutMs: 50,
    identityIntervalMs: 10,
    sleep: async () => {},
    runHelper: async cmd => {
      if (cmd === 'discover') {
        return {
          ok: true,
          discoveryComplete: true,
          windowCount: 1,
          candidates: [makeCandidate(333, 33, 99999)]
        };
      }
      if (cmd === 'snapshot') {
        snapshotCalls++;
        if (snapshotCalls === 1) {
          events.push('pre-snapshot');
          return { ok: true, md: SAMPLE_MD, complete: true, draftLength: 0, folders: 0, attachments: 0 };
        }
        events.push('post-send-poll');
        return {
          ok: true,
          md: `${SAMPLE_MD}\n  row [selected] id=c_new | New [tagX]`,
          complete: true,
          draftLength: 0
        };
      }
      if (cmd === 'send') {
        events.push('send-confirmed');
        return { ok: true, submitted: true, sendState: 'confirmed', started: true };
      }
      return { ok: true };
    }
  });

  const res = await driver.dispatchNewTask({
    text: 'hello',
    shortTag: 'tagX',
    onSubmitted: info => events.push(`onSubmitted:${info.pid}:${info.startUs}:${info.windowId}`)
  });
  assert.equal(res.ok, true);
  assert.deepEqual(events.slice(0, 4), [
    'pre-snapshot',
    'send-confirmed',
    'onSubmitted:333:99999:33',
    'post-send-poll'
  ]);

  // conversation-too-long is a hard refusal
  const fallback2 = makeFakeFallback();
  const driver2 = createNativeDriver(fallback2, {
    fallbackPolicy: 'never',
    available: () => true,
    runHelper: async cmd => {
      if (cmd === 'discover') {
        return { ok: true, discoveryComplete: true, windowCount: 1, candidates: [makeCandidate(333, 33, 99999)] };
      }
      if (cmd === 'snapshot') return { ok: true, md: SAMPLE_MD, complete: true, draftLength: 0, folders: 0, attachments: 0 };
      if (cmd === 'send') return { ok: false, code: 'conversation-too-long', phase: 'before-send', uiMutated: false, fallbackSafe: false };
      return { ok: true };
    }
  });
  await assert.rejects(
    () => driver2.dispatchNewTask({ text: 'hello' }),
    err => err?.code === 'conversation-too-long'
  );
});

test('observeConversation accepts controlsComplete truncated states and restarts once on window-lost with budget restoration after valid state', async () => {
  const fallback = makeFakeFallback();
  let discoverCalls = 0;
  let observeCalls = 0;
  const driver = createNativeDriver(fallback, {
    fallbackPolicy: 'never',
    available: () => true,
    runHelper: async cmd => {
      if (cmd === 'discover') {
        discoverCalls++;
        return {
          ok: true,
          discoveryComplete: true,
          windowCount: 1,
          candidates: [makeCandidate(500 + discoverCalls, 50 + discoverCalls, 1000 + discoverCalls)]
        };
      }
      return { ok: true };
    },
    spawnObserver: async function* () {
      observeCalls++;
      if (observeCalls === 1) {
        yield { type: 'state', complete: false, truncated: true, controlsComplete: true, selectedConvId: 'c_active', hasStop: true, md: SAMPLE_MD, at: 1 };
        yield { type: 'window-lost', code: 'window-lost' };
        return;
      }
      if (observeCalls === 2) {
        // Valid state restores retry budget
        yield { type: 'state', complete: true, selectedConvId: 'c_active', hasStop: false, md: SAMPLE_MD, at: 2 };
        yield { type: 'window-lost', code: 'window-lost' };
        return;
      }
      yield { type: 'state', complete: true, selectedConvId: 'c_active', hasStop: false, md: SAMPLE_MD, at: 3 };
      yield { type: 'end' };
    }
  });

  const yielded = [];
  for await (const ev of driver.observeConversation({ convId: 'c_active', durationMs: 5000 })) {
    yielded.push(ev);
  }
  assert.equal(observeCalls, 3);
  assert.equal(discoverCalls, 3);
  assert.deepEqual(yielded.map(e => `${e.type}:${e.at ?? ''}`), ['state:1', 'state:2', 'state:3', 'end:']);
});
