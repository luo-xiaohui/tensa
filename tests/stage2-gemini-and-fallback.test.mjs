import test from 'node:test';
import assert from 'node:assert/strict';
import { DesktopRuntime } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { GeminiThinkingPoller } from '../src/backends/gemini-desktop/thinking-stream.mjs';
import { composerValue, isNewChatTitle, resolveComposer } from '../src/backends/gemini-desktop/cua-ax-parsers.mjs';
import { resolveDesktopCapabilities } from '../src/backends/gemini-desktop/index.mjs';
import { createNativeDriver, createHybridDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { relaySession } from '../src/backends/gemini-desktop/relay-session.mjs';
import { visionConfig } from '../src/backends/gemini-desktop/vision-ui.mjs';
import { prepareRun } from '../src/core/orchestrator-start.mjs';
import { parseQuotaError } from '../src/core/quota-guard.mjs';
import { getQuotaState } from '../src/ui/native/components/workspace-quota.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';

test('thinking holds the shared lock through helper completion and yields without queueing', async () => {
  const runtime = new DesktopRuntime();
  const driver = createHybridDriver(null, createNativeDriver(runtime, { fallbackPolicy: 'never' }));
  const done = Promise.withResolvers();
  const signal = new AbortController().signal;
  const reads = [];
  const poller = new GeminiThinkingPoller({ signal, canRead: () => true,
    tryWithGuiLock: driver.tryWithGuiLock, reader: ({autoExpand}) => {
      reads.push(autoExpand);
      if (autoExpand) return done.promise;
    } });
  const reading = poller.read(50, signal, { allowAutoExpand: true });
  await Promise.resolve();
  let dispatched = false;
  const dispatch = runtime.withGuiLock(() => { dispatched = true; });
  assert.deepEqual(await driver.tryWithGuiLock(() => assert.fail()), { acquired: false });
  assert.equal(runtime._guiWaiters.length, 1);
  assert.equal(dispatched, false);
  done.resolve();
  await Promise.all([reading, dispatch]);
  await runtime.withGuiLock(() => poller.read(50, signal, { allowAutoExpand: true }));
  poller.tryWithGuiLock = null;
  await poller.read(50, signal, { allowAutoExpand: true });
  assert.deepEqual(reads, [true, false, false]);
});

test('Chinese titles and composer refusal layers', () => {
  for (const title of [' 新建对话 ', '新对话', 'New chat']) assert.ok(isNewChatTitle(title));
  assert.equal(isNewChatTitle('新对话 2'), false);
  const area = '[7] AXTextArea (分配任务)';
  assert.equal(resolveComposer(area, 'new').match[1], '7');
  for (const [md, code] of [['', 'tree-incomplete'], ['AXWindow', 'composer-not-mounted'],
    [area+'\n'+area, 'composer-ambiguous'], ['[1] AXTextArea (回复)', 'composer-wrong-mode'],
    ['[2] AXTextArea (未知)', 'composer-draft-or-unknown'], ['[3] AXTextArea = "draft" (Reply)', 'composer-draft-present']]) {
    assert.equal(resolveComposer(md, 'new').code, code);
  }
});

test('native capability detail and original snapshot code survive without CUA', async () => {
  const caps = resolveDesktopCapabilities({ nativeHealthy: true, hasCua: false });
  assert.equal(caps.coverage, 'full');
  assert.deepEqual(caps.missingCapabilities, []);
  assert.deepEqual(caps.capabilityDetails, { navigateOffscreen: false, observer: true,
    longConversationSnapshot: { maxElements: 2400, mayTruncate: true } });
  const runtime = new DesktopRuntime();
  runtime.cachedWindow = { pid: 1, windowId: 2 };
  const driver = createNativeDriver(runtime, { fallbackPolicy: 'never', sleep: async () => {},
    runHelper: async () => ({ ok: true, truncated: true }) });
  await assert.rejects(driver.getSidebar(), { code: 'tree-incomplete' });
});

test('folder conflict and read-only relay reject workspace overlap and invalid permissions', () => {
  assert.ok(visionConfig({priorFolder:'/a/images', keepFolder:'/b/images'}).mismatch);
  for (const permission of [undefined, 'bogus', 'read-only']) {
    const session = relaySession({permission, settings:{relayFolders:[process.cwd()]}, cwd:process.cwd(), notify() {}});
    session.prepare([{}]);
    assert.equal(session.options([], process.cwd()).visionFolder, '');
  }
});

function run({age = 0, params = {}, cooling = '', available = false} = {}) {
  const settings = createDefaultSettings();
  settings.global.defaultBackend = 'codex';
  Object.assign(settings.platforms.codex, { enabled: true, defaultPermission: 'read-only' });
  Object.assign(settings.platforms.claude, { enabled: true, defaultPermission: 'full-access' });
  const orch = { backends: { codex: {}, claude: {} }, quotaGuard: { getActive: key => key === cooling },
    probeCache: { ts: Date.now() - age, value: { codex: { available }, claude: { available: true } } } };
  const result = prepareRun(orch, { params: {cwd: process.cwd(), ...params}, settings, isResume: false });
  assert.equal(settings.global.defaultBackend, 'codex');
  return result;
}

test('new run fallback preserves permission and records metadata', () => {
  const result = run();
  assert.equal(result.backend, 'claude');
  assert.equal(result.permRes.effectivePermission, 'read-only');
  assert.equal(result.overridden.backendFallback.from, 'codex');
  assert.equal(run({cooling:'codex',available:true,age:30000}).backend, 'claude');
});

test('expired probe, explicit backend/model and cooling candidate preserve default', () => {
  for (const input of [{age:10000}, {params:{backend:'codex'}}, {params:{model:'default'}}, {cooling:'claude'}]) {
    assert.equal(run(input).backend, 'codex');
  }
});

for (const fault of ['paste-no-effect', 'clipboard-changed', 'unknown', 'cancel']) {
  test('media cleanup required without CUA or Send on ' + fault, async () => {
    const controller = new AbortController();
    const runtime = new DesktopRuntime();
    runtime.cachedWindow = { pid: 1, windowId: 2 };
    runtime.ensureIpPreflight = async () => {};
    runtime.pasteboard = { async withImageOnPasteboard(_, fn) {
      const result = await fn({});
      if (fault === 'clipboard-changed') throw Object.assign(Error(fault), { code: fault });
      return result;
    } };
    const calls = [];
    const native = createNativeDriver(runtime, { fallbackPolicy: 'never', runHelper: async (cmd, args) => {
      calls.push(cmd);
      if (cmd === 'prepare') return { ok: true, folderConnected: false, baselineAttachments: 0 };
      if (fault === 'cancel') controller.abort();
      if (fault === 'unknown') return { ok: false, pasteState: 'unknown', code: fault };
      if (args.baselineAttachments) return { ok: false, pasteState: 'not-pasted', code: fault };
      return { ok: true, pasteState: 'confirmed', attachmentCount: 1 };
    } });
    const driver = createHybridDriver({ dispatchNewTask: () => assert.fail('unexpected CUA') }, native);
    await assert.rejects(driver.dispatchNewTask({ text:'task', images:[{}, {}], signal:controller.signal }), {
      code:'composer-cleanup-required', pastedCount:fault === 'unknown' ? 0 : 1,
      uiMutated:true, fallbackSafe:false, causeCode:fault === 'cancel' ? 'ABORT_ERR' : fault
    });
    assert.deepEqual(calls, fault === 'paste-no-effect'
      ? ['prepare','paste-image','paste-image'] : ['prepare','paste-image']);
  });
}

test('observer passes target and suppresses unrelated content even with an older helper', async () => {
  const runtime = new DesktopRuntime();
  runtime.cachedWindow = { pid: 1, windowId: 2 };
  const driver = createNativeDriver(runtime, { runHelper: async () => {}, spawnObserver: async function* (opts) {
    assert.equal(opts.targetConvId, 'mine');
    yield {type:'state', selectedConvId:'other', hasStop:true, md:'[0] AXButton (Stop response) [id=stop_button]'};
    yield {type:'state', selectedConvId:'mine', hasStop:true, md:''};
  } });
  const states = await Array.fromAsync(driver.observeConversation({convId:'mine'}));
  assert.deepEqual(states.map(s => s.running), [false,true]);
});

test('detach refuses a basename without a verified path', async () => {
  const driver = createNativeDriver(new DesktopRuntime(), { runHelper: () => assert.fail('unsafe detach') });
  const result = await driver.detachVisionFolder({convId:'mine', folder:'/b/images'});
  assert.equal(result.code, 'folder-mismatch');
});

test('blind-review regressions: JSON-unescaped inline composer value, id= metadata, and disabled fallback reason', () => {
  const multilineLine = '[7] AXTextArea (Reply) [id=composer value="line1\\nline2"]';
  assert.equal(resolveComposer(multilineLine, 'reply', null, undefined, 'line1\nline2').code, undefined);
  assert.equal(resolveComposer(multilineLine, 'reply', null, undefined, 'other').code, 'composer-text-changed');
  const state = {
    markdown: '[7] AXTextArea (Reply) [id=composer]',
    elements: [{ index: 7, role: 'AXTextArea', element_token: 'tok-7' }]
  };
  assert.equal(composerValue(state, 7), '');

  const settings = createDefaultSettings();
  settings.global.defaultBackend = 'codex';
  Object.assign(settings.platforms.codex, { enabled: false, defaultPermission: 'read-only' });
  Object.assign(settings.platforms.claude, { enabled: true, defaultPermission: 'read-only' });
  const orch = {
    backends: { codex: {}, claude: {} },
    quotaGuard: { getActive: key => key === 'codex' },
    probeCache: { ts: Date.now(), value: { codex: { available: false }, claude: { available: true } } }
  };
  const prepared = prepareRun(orch, { params: { cwd: process.cwd() }, settings, isResume: false });
  assert.equal(prepared.backend, 'claude');
  assert.equal(prepared.overridden.backendFallback.reason, 'default-backend-disabled');
});

test('4-backend quota parsing & Gemini Turn-1 account-switch parity', () => {
  const nowMs = Date.UTC(2026, 11, 21, 11, 15, 0); // 2026-12-21 03:15 PST
  const geminiQuota = parseQuotaError(
    'gemini-desktop',
    ['Deeper analysis, Limit resets December 21 at 4:38\u202fAM'],
    { nowMs, localTimeZone: 'Asia/Shanghai', sourceTimeZone: 'America/Los_Angeles' }
  );
  assert.equal(geminiQuota.isQuota, true);
  assert.equal(geminiQuota.errorCode, 'quota-exceeded');
  assert.equal(geminiQuota.estimated, false);
  assert.equal(geminiQuota.resetLabel, '20:38');

  const claudeQuota = parseQuotaError('claude', ['Limit resets December 21 at 8:10 PM'], { nowMs, localTimeZone: 'America/Los_Angeles' });
  assert.equal(claudeQuota.isQuota, true);
  assert.equal(claudeQuota.estimated, false);

  const agyQuota = parseQuotaError('agy', ['MODEL_CAPACITY_EXHAUSTED: Limit resets in 20 minutes'], { nowMs, localTimeZone: 'America/Los_Angeles' });
  assert.equal(agyQuota.isQuota, true);
  assert.equal(agyQuota.estimated, false);

  const qTurn1 = getQuotaState({
    view: {
      session: { sessionId: 'gd_1', backend: 'gemini-desktop', backendSessionId: '', startFingerprint: {} },
      latestRun: { runId: 'r1', status: 'paused_quota', errorCode: 'quota-exceeded' },
      isRunning: false,
      isReadOnlyNative: false
    },
    runs: [{ runId: 'r1' }],
    supportsClearCooldown: true,
    sessionBackendHealth: { state: 'cooldown', resetLabel: '04:38' },
    isSessionQuotaFailed: true,
    sessions: [],
    supportsHandoffSummary: true,
    failedResume: false
  });
  assert.equal(qTurn1.isQuotaCooldown, true);
  assert.equal(qTurn1.canResumeAfterQuota, false);
});
