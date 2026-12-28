import { geminiChecks } from '../src/ui/shared/diagnostics-model.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { createGeminiDesktopBackend, resolveGeminiImages } from '../src/backends/gemini-desktop/index.mjs';
import { createHybridDriver, createNativeDriver, DEFAULT_NATIVE_HELPER as helper,
  spawnObserver, verifyNativeHelper } from '../src/backends/gemini-desktop/native-driver.mjs';
import { snapshotImagesForUpload, verifyStagedImage } from '../src/backends/gemini-desktop/native-attach.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { buildGeminiDiagnostics, GEMINI_DESKTOP_DRIVER_OPTIONS } from '../src/ui/native/components/settings-view.mjs';
import { makeHarness, makeTop } from './gemini-paste-harness.mjs';

const mac = { skip: process.platform !== 'darwin', timeout: 5000 };
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-w2-gd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('built driver is stamped -Onone, passes pure checks and probes without launching Gemini', mac, () => {
  assert.deepEqual(verifyNativeHelper(helper), { ok: true, reason: 'stamp-verified' });
  assert.deepEqual(JSON.parse(readFileSync(helper + '.stamp.json')).flags, ['-Onone']);
  const run = command => JSON.parse(execFileSync(helper, [command], { timeout: 1500 }));
  assert.deepEqual(run('self-test').failures, []);
  const before = run('probe');
  const start = performance.now();
  const result = run('probe');
  assert.ok(performance.now() - start < 300);
  assert.equal(result.ok, true);
  assert.deepEqual([result.appRunning, result.pid], [before.appRunning, before.pid]);
  for (const key of ['axTrusted', 'appRunning', 'observerCapable', 'windowReachable']) {
    assert.equal(typeof result[key], 'boolean', key);
  }
  assert.ok(Number.isInteger(result.windowCount) && result.windowCount >= 0);
  assert.equal(result.windowReachable, result.windowCount > 0);
  assert.equal(result.appRunning, result.pid > 0);
  if (!result.appRunning || !result.axTrusted) assert.equal(result.observerCapable, false);
  assert.equal(typeof result.windowTimedOut, 'boolean');
  assert.ok(result.elapsedMs >= 0 && result.elapsedMs < 300);
});

function lifecycle(t, config = {}, indirect = false) {
  // Pass through the same open pipe when killing the intermediate parent.
  // Its death must be detected independently of stdin EOF.
  const child = indirect ? spawn(process.execPath, ['-e', `
    require('node:child_process').spawn(process.argv[1], ['observe','--synthetic'], {stdio:'inherit'});
  `, helper]) : spawn(helper, ['observe', '--synthetic']);
  const closed = once(child, 'close');
  t.after(() => { child.stdin.destroy(); if (child.exitCode == null && !child.signalCode) child.kill('SIGKILL'); });
  const events = [];
  const ready = Promise.withResolvers();
  createInterface({ input: child.stdout }).on('line', line => {
    const event = JSON.parse(line);
    events.push(event);
    if (event.type === 'state') ready.resolve();
  });
  child.stdin.write(JSON.stringify({ intervalMs: 100, durationMs: 10_000, ...config }) + '\n');
  return { child, ready: ready.promise, closed, events };
}

for (const reason of ['EOF', 'SIGTERM', 'SIGINT', 'duration', 'parent', 'target']) {
  test('compiled observe poll_fallback and clean shutdown on ' + reason, mac, async t => {
    const target = reason === 'target' ? spawn('/bin/sleep', ['10']) : null;
    if (target) t.after(() => target.kill());
    const { child, events, ready, closed } = lifecycle(t,
      { pid: target?.pid, durationMs: reason === 'duration' ? 550 : 10_000 }, reason === 'parent');
    await ready;
    assert.equal(events[0].type, 'meta');
    assert.equal(events[0].observerMode, 'poll_fallback');
    assert.equal(typeof events[0].observerError, 'number');
    if (reason === 'EOF') child.stdin.end();
    if (reason === 'target') target.kill();
    if (reason === 'parent') child.kill('SIGTERM');
    if (reason.startsWith('SIG')) child.kill(reason);
    const status = await closed;
    if (reason !== 'parent') assert.deepEqual(status, [0, null]);
    assert.equal(events.at(-1).type, 'end');
    if (reason === 'duration') assert.ok(events.filter(e => e.type === 'state').length >= 2);
  });
}

test('observer catches an already replaced parent before starting', mac, async t => {
  const { closed, events } = lifecycle(t, { parentPid: process.pid + 1 });
  assert.deepEqual(await closed, [0, null]);
  assert.deepEqual(events, [{ type: 'end' }]);
});

test('Node keeps stdin open across states, forwards meta and reaps the helper on early return', mac, async () => {
  let child;
  const stream = spawnObserver(helper, { intervalMs: 100 }, {
    spawnImpl: (bin, args, options) => (child = spawn(bin, [...args, '--synthetic'], options))
  });
  const types = [];
  for await (const event of stream) {
    types.push(event.type);
    if (types.length === 3) break;
  }
  assert.deepEqual(types, ['meta', 'state', 'state']);
  assert.ok(child.stdin.writableEnded);
  assert.ok(child.exitCode !== null || child.signalCode);
});

function fakeCua(calls) {
  const send = op => async () => {
    calls.push('cua.' + op);
    return { ok: true, submitted: true, started: true, convId: 'chosen' };
  };
  return {
    cachedWindow: { pid: 51, windowId: 61 },
    withGuiLock: fn => fn(), async ensureIpPreflight() {},
    dispatchNewTask: send('dispatch'), replyToConversation: send('reply'),
    async getSidebar() { calls.push('cua.sidebar'); return []; },
    async inspectConversation() { calls.push('cua.inspect'); return { ok: true }; },
    async stopConversation() { calls.push('cua.stop'); return { ok: true, stopped: true }; }
  };
}
const settings = desktopDriver => ({ platforms: { 'gemini-desktop': { desktopDriver } } });

test('hybrid uses native reads, approvals, stop, and native-first text writes with safe CUA fallback', async () => {
  const calls = [];
  const cua = fakeCua(calls);
  const md = '- [1] AXButton (Test, Ready) [id=sidebar.conversation.chosen selected]\n- [2] AXButton (Allow once)';
  let failure;
  const native = createNativeDriver(cua, {
    runHelper: async cmd => {
      calls.push(cmd);
      if (failure === 'throw') throw Error('lost');
      if (failure === 'safe') return { ok: false, phase: 'before-send', uiMutated: false, fallbackSafe: true };
      if (cmd === 'send') return { ok: true, submitted: true, sendState: 'confirmed', started: true };
      return { ok: true, selectedConvId: 'chosen', draftLength: 0, md, stopped: true };
    },
    async *spawnObserver() {
      yield { type: 'meta', observerMode: 'ax_observer' };
      yield { type: 'state', selectedConvId: 'chosen', md };
      yield { type: 'end' };
    }
  });
  const hybrid = createHybridDriver(cua, native);
  const args = { convId: 'chosen', text: 'test' };
  assert.equal((await hybrid.getSidebar())[0].convId, args.convId);
  assert.equal((await hybrid.inspectConversation(args)).backend, 'native');
  assert.equal((await hybrid.stopConversation(args)).backend, 'native');
  assert.deepEqual((await Array.fromAsync(hybrid.observeConversation(args))).map(e => e.type), ['state', 'approval', 'end']);
  // B2c: both text and vision writes go native-first; zero-mutation pre-UI failure falls back to CUA.
  assert.equal((await hybrid.dispatchNewTask(args)).backend, 'native');
  assert.equal((await hybrid.replyToConversation(args)).backend, 'native');
  failure = 'safe';
  await hybrid.dispatchNewTask({ ...args, images: ['a.png'] });
  assert.ok(calls.includes('cua.dispatch'));
  failure = undefined;
  calls.length = 0;
  failure = 'throw';
  await hybrid.getSidebar();
  assert.equal((await hybrid.inspectConversation(args)).fallbackSafe, false);
  assert.equal((await hybrid.stopConversation(args)).code, 'stop-unknown');
  failure = 'safe';
  await hybrid.inspectConversation(args);
  await hybrid.stopConversation(args);
  assert.deepEqual(calls, ['snapshot', 'cua.sidebar', 'inspect', 'stop', 'inspect', 'cua.inspect', 'stop', 'cua.stop']);
});

for (const [mode, trusted, resume] of [['auto', true, false], ['auto', true, true], ['auto', false, false],
  ['cua', true, true], ['native', true, false]]) {
  test('backend routing after CUA send ' + JSON.stringify({ mode, trusted, resume }), { timeout: 5000 }, async t => {
    const root = temporary(t);
    const calls = [];
    const driver = fakeCua(calls);
    const signal = new AbortController();
    let observing;
    const nativeDriver = {
      isNativeAvailable: () => true,
      async dispatchNewTask(args) { calls.push('native.dispatch'); return driver.dispatchNewTask(args); },
      async *observeConversation(args) {
        observing = args.signal;
        calls.push('observe.' + args.convId);
        throw Error('observer unavailable');
      },
      async stopConversation() { calls.push('native.stop'); return { ok: true, stopped: true }; }
    };
    const backend = createGeminiDesktopBackend({
      paths: getDataPaths(root), driver, nativeDriver, thinkingReader: null, notify() {},
      isScreenLocked: async () => false,
      probeServices: {
        desktopVersion: async () => '1', cuaInstalled: () => true, verifyHelper: () => ({ ok: true }),
        probeCuaDaemon: async () => ({ ok: true }),
        runProbe: async () => ({ ok: true, axTrusted: trusted }), guardOptions: fakeGuards(root)
      },
      adminClient: {
        paths: { eventsJsonl: join(root, 'events') }, async health() { return { ok: true }; },
        async issueRun() { return { run_token: 'abc', run_secret: 'def' }; },
        async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
      },
      watchOutbox() { return Object.assign(new EventEmitter(), { close() {} }); }
    });
    const probe = await backend.probe(settings(mode));
    const allowNative = mode !== 'cua' && trusted;
    assert.equal(probe.activeDriver, allowNative ? mode === 'auto' ? 'hybrid' : 'native' : 'cua');
    const result = await backend.execute({
      sessionId: 'gd', runId: 'run', turn: resume ? 2 : 1, isResume: resume, backendSessionId: resume ? 'chosen' : '',
      prompt: 'offline', permission: 'read-only', model: 'neon', effectiveCwd: root, settings: settings(mode),
      signal: signal.signal, registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {}, onEvent() {},
      onStatusLine(text) { if (text.includes('正在执行任务')) setImmediate(() => signal.abort()); }
    });
    assert.equal(result.status, 'interrupted');
    assert.deepEqual(calls, [...((mode === 'native' || (allowNative && !resume)) ? ['native.dispatch'] : []), ...(resume ? ['cua.sidebar', 'cua.reply'] : ['cua.dispatch']),
      ...(allowNative ? ['observe.chosen', 'native.stop'] : ['cua.stop'])]);
    if (allowNative) assert.equal(observing.aborted, true);
  });
}

function fakeGuards(root) {
  const launcherAppPath = join(root, 'Custom Gemini.app');
  const aiTzFile = join(root, 'ai-tz');
  mkdirSync(launcherAppPath);
  writeFileSync(aiTzFile, 'UTC');
  return { launcherAppPath, requireTunPrefix: '198.18.', aiTzFile, exec: async () => 'inet 198.18.0.1 netmask' };
}

test('deep probe coalesces, caches for 15s, refreshes and reports independent launch guard warnings', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  const root = temporary(t);
  const guardOptions = fakeGuards(root);
  let probes = 0, admin = 0, tun = 0, binaryOk = true;
  guardOptions.exec = async () => { tun++; return 'inet 198.19.0.10 netmask'; };
  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root), driver: fakeCua([]), nativeDriver: { isNativeAvailable: () => true },
    adminClient: { async health() { admin++; return { ok: true }; } },
    isScreenLocked: async () => false,
    probeServices: {
      desktopVersion: async () => '1.23', cuaInstalled: () => true, guardOptions,
      probeCuaDaemon: async () => ({ windows: [] }),
      verifyHelper: () => ({ ok: binaryOk, reason: binaryOk ? 'stamp-verified' : 'missing' }),
      runProbe: async (path, command, args, options) => {
        probes++;
        assert.deepEqual([path, command, args, options.timeoutMs], [helper, 'probe', {}, 5000]);
        return { ok: true, axTrusted: true, appRunning: false };
      }
    }
  });
  const [result, other] = await Promise.all([backend.probe(), backend.probe(settings('auto'))]);
  assert.equal(result.configuredDriver, 'auto');
  assert.equal(result.activeDriver, 'hybrid');
  assert.deepEqual(result.driverRouting, { read: 'native', stop: 'native', write: 'hybrid', writeText: 'native', writeMedia: 'native', fallback: 'cua' });
  assert.equal(other.activeDriver, 'hybrid');
  assert.equal(result.available, true);
  assert.equal(result.version, 'built-in (Gemini 1.23)');
  assert.equal(result.macAgentAdmin, true);
  assert.deepEqual(Object.keys(result.checks).sort(), ['accessibility', 'aiTz', 'clashTun', 'cuaDaemon', 'cuaOptional', 'launcher', 'nativeBinary']);
  assert.equal(result.checks.clashTun.code, 'clash-tun-down');
  assert.ok(result.checks.launcher.ok && result.checks.aiTz.ok && result.checks.accessibility.ok && result.checks.cuaDaemon.ok);
  assert.match(result.warnings.join(' '), /198\.18\./);
  assert.equal(buildGeminiDiagnostics({ probe: result }).chips[1].label, '驱动 auto → 混合（Native 优先 + CUA 可选辅助）');
  assert.equal(GEMINI_DESKTOP_DRIVER_OPTIONS[0].label, '自动（原生优先，可选屏幕辅助模式）');
  t.mock.timers.tick(14_999);
  assert.equal((await backend.probe()).probedAt, result.probedAt);
  assert.deepEqual([admin, probes, tun], [1, 1, 1]);
  t.mock.timers.tick(1);
  await backend.probe();
  assert.deepEqual([admin, probes, tun], [2, 2, 2]);
  binaryOk = false;
  writeFileSync(guardOptions.aiTzFile, '../bad');
  rmSync(guardOptions.launcherAppPath, { recursive: true });
  const host = Object.assign(Object.create(Orchestrator.prototype), {
    probeCache: {}, settingsStore: { get: () => settings('auto') }, backends: { 'gemini-desktop': backend }
  });
  const fresh = (await host.probeBackends({ force: true }))['gemini-desktop'];
  assert.deepEqual([admin, probes, tun], [3, 2, 3]);
  assert.equal(fresh.available, true);
  assert.equal(fresh.activeDriver, 'cua');
  assert.equal(fresh.checks.aiTz.code, 'ai-tz-invalid');
  assert.equal(fresh.checks.launcher.code, 'launcher-not-found');
  assert.equal(fresh.checks.accessibility.skipped, true);
});

test('snapshot and staging reject symlinks, hard links, replacement, and over-limit data', t => {
  const root = temporary(t);
  const source = join(root, 'images');
  const stage = join(root, 'stage');
  mkdirSync(source);
  const path = join(source, 'test.png');
  const image = Buffer.concat([Buffer.from('89504e470d0a1a0a00000000', 'hex'), Buffer.alloc(135000)]);
  writeFileSync(path, image);
  const resolved = resolveGeminiImages(['images/test.png'], root);
  const [copy] = snapshotImagesForUpload(resolved, stage);
  assert.deepEqual(readFileSync(copy.stagedPath), image);
  verifyStagedImage(copy);
  const snapshot = absPath => snapshotImagesForUpload([{ absPath }], stage);
  const unsafe = { code: 'image-snapshot-failed' };
  const tampered = { code: 'image-snapshot-tampered' };
  assert.throws(() => snapshotImagesForUpload(resolved, stage, { maxBytes: image.length - 1 }), { code: 'image-too-large' });
  assert.throws(() => verifyStagedImage(copy, { maxBytes: image.length - 1 }), tampered);
  symlinkSync(source, join(root, 'alias'));
  symlinkSync(path, join(root, 'leaf.png'));
  assert.throws(() => snapshot(join(root, 'alias/test.png')), unsafe);
  assert.throws(() => resolveGeminiImages(['alias/test.png'], root), { code: 'invalid-image' });
  assert.throws(() => snapshot(join(root, 'leaf.png')), unsafe);
  linkSync(path, join(root, 'hard.png'));
  assert.throws(() => snapshot(path), unsafe);
  linkSync(copy.stagedPath, join(root, 'second'));
  assert.throws(() => verifyStagedImage(copy), tampered);
  rmSync(join(root, 'second'));
  renameSync(copy.stagedPath, join(root, 'original'));
  symlinkSync(join(root, 'original'), copy.stagedPath);
  assert.throws(() => verifyStagedImage(copy), tampered);
  rmSync(copy.stagedPath);
  writeFileSync(copy.stagedPath, image);
  assert.throws(() => verifyStagedImage(copy), tampered);
  rmSync(copy.stagedPath);
  renameSync(join(root, 'original'), copy.stagedPath);
  renameSync(stage, join(root, 'moved'));
  symlinkSync(join(root, 'moved'), stage);
  assert.throws(() => verifyStagedImage(copy), tampered);
});

test('macOS /var/folders and /tmp work without following the untrusted suffix', mac, t => {
  for (const base of [tmpdir().replace(/^\/private\/var\//, '/var/'), '/tmp']) {
    const root = mkdtempSync(join(base, 'gd-alias-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const absPath = join(root, 'test.png');
    writeFileSync(absPath, Buffer.from('89504e470d0a1a0a00000000', 'hex'));
    const [copy] = snapshotImagesForUpload([{ absPath }], join(root, 'upload'));
    verifyStagedImage({ ...copy, stagedPath: copy.stagedPath.replace(/^\/private\//, '/') });
  }
});

const noEffect = { route: 'cg_event', delivery: 'background', effect: 'no_effect' };
test('a quiet drop escalates once and only this batch inherits foreground delivery', async () => {
  const times = [];
  const h = makeHarness({
    images: [{ relPath: 'a.png' }, { relPath: 'b.png' }, { relPath: 'c.png' }],
    hotkeyResult(s) {
      times.push(s.now);
      if (!s.hotkeys.at(-1).delivery_mode) return noEffect;
      s.attached++;
      return { effect: 'confirmed', delivery: 'foreground' };
    }
  });
  const result = await h.run();
  assert.equal(result.attachedImages, 3, JSON.stringify(result));
  assert.ok(times[1] - times[0] >= 1200);
  assert.deepEqual(h.s.hotkeys.map(k => k.delivery_mode || 'background'),
    ['background', 'foreground', 'foreground', 'foreground']);
  assert.equal(h.s.clicked, true);
});

for (const [kind, extra] of [['busy', '- [40] AXProgressIndicator (Uploading)'], ['change', '- [40] AXGroup (Preview)']]) {
  test('no_effect with transient ' + kind + ' observes for 8s and never pastes twice', async () => {
    let shown = false;
    const h = makeHarness({
      hotkeyResult: noEffect,
      onFull({ elapsed }) {
        if (elapsed < 0 || shown) return null;
        shown = true;
        return { tree_markdown: makeTop({ extra: [extra] }) };
      }
    });
    const result = await h.run();
    assert.equal(result.code, kind === 'busy' ? 'attachment-upload-stuck' : 'attachment-ambiguous-no-retry');
    assert.ok(result.diag.elapsedMs >= 8000);
    assert.equal(result.diag[kind === 'busy' ? 'sawBusy' : 'sawRowChange'], true);
    assert.equal(h.s.hotkeys.length, 1);
    assert.equal(h.s.clicked, false);
  });
}

for (const kind of ['draft', 'selection', 'title', 'chip']) {
  test('final check before foreground catches late ' + kind, async () => {
    const h = makeHarness({
      hotkeyResult: noEffect,
      onShallow({ elapsed, s }) {
        if (elapsed < 1200) return null;
        if (kind === 'chip') { s.attached = 1; return null; }
        return {
          snapshot_id: 'new',
          tree_markdown: makeTop({
            title: kind === 'title' ? 'Unrelated' : 'New chat',
            extra: kind === 'selection' ? ['- [40] AXButton (Other) [id=sidebar.conversation.x selected]'] : []
          }),
          elements: [{ element_index: 2, role: 'AXTextArea', value: kind === 'draft' ? 'user input' : '' }]
        };
      }
    });
    const result = await h.run();
    assert.equal(h.s.hotkeys.length, 1);
    assert.equal(h.s.clicked, kind === 'chip');
    if (kind === 'chip') assert.equal(result.ok, true);
    else assert.equal(result.code, kind === 'draft' ? 'paste-inserted-text' : 'selection-drifted');
  });
}

test('an installed app with unreadable version and an AX timeout still allows CUA', async t => {
  const root = temporary(t);
  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root), driver: fakeCua([]), isScreenLocked: async () => false,
    adminClient: { async health() { return { ok: true }; } },
    probeServices: {
      desktopVersion: async () => '', appInstalled: () => true, cuaInstalled: () => true,
      probeCuaDaemon: async () => ({ windows: [] }),
      guardOptions: fakeGuards(root), verifyHelper: () => ({ ok: true }),
      async runProbe() { throw Error('timeout'); }
    }
  });
  const result = await backend.probe(settings('cua'));
  assert.equal(result.available, true);
  assert.equal(result.version, 'built-in');
  assert.equal(result.checks.accessibility.ok, false);
  assert.match(result.warnings.join(' '), /timeout/);
  const autoResult = await backend.probe(settings('auto'));
  assert.equal(autoResult.activeDriver, 'cua');
  assert.deepEqual(autoResult.driverRouting, { read: 'cua', stop: 'cua', write: 'cua', writeText: 'cua', writeMedia: 'cua', fallback: null });
});

test('a check that runs out of time on a busy Mac does not take the native driver out of use', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  const root = temporary(t);
  let answer = 'slow';
  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root), driver: fakeCua([]), nativeDriver: { isNativeAvailable: () => true }, adminClient: { async health() { return { ok: true }; } },
    probeServices: {
      desktopVersion: async () => '1.23', cuaInstalled: () => true, guardOptions: fakeGuards(root), probeCuaDaemon: async () => ({ windows: [] }),
      verifyHelper: () => ({ ok: true, reason: 'stamp-verified' }),
      runProbe: async () => {
        if (answer === 'slow') throw Object.assign(new Error('native helper probe failed: SIGKILL'), { timedOut: true });
        if (answer === 'broken') throw new Error('native helper probe failed: 1');
        return { ok: true, axTrusted: true, appRunning: false };
      }
    }
  });
  const next = async value => { answer = value; t.mock.timers.tick(20_000); return backend.probe(); };
  const row = probe => geminiChecks(probe).items.find(item => item.key === 'accessibility');
  let probe = await next('slow');
  assert.equal(probe.activeDriver, 'hybrid');
  assert.doesNotMatch(probe.warnings.join(), /SIGKILL/);
  assert.match(row(probe).detail, /电脑太忙/);
  assert.equal(row(probe).tone, 'warn');
  assert.equal((await next('fine')).checks.accessibility.ok, true);
  probe = await next('slow');
  assert.equal(probe.checks.accessibility.axTrusted, true, 'the last real answer still holds');
  assert.equal(probe.activeDriver, 'hybrid');
  assert.equal((await next('broken')).activeDriver, 'cua', 'a real failure still counts');
});

test('observe with invalid window exits cleanly with structured error (no SIGILL on suspended timer)', mac, async () => {
  const child = spawn(helper, ['observe'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stdin.write(JSON.stringify({ pid: 1, windowId: 999999, parentPid: process.pid }) + '\n');
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null);
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout.trim().split('\n').at(-1));
  assert.equal(parsed.ok, false);
  assert.ok(['gemini-window-not-found', 'ax-not-trusted'].includes(parsed.code), parsed.code);
});

test('baseline > 0 with hidden shallow markers escalates cleanly on backgroundUnavailable and no_effect', async () => {
  for (const firstResp of [
    { status: 'refused', refusal: { code: 'background_unavailable', message: 'Paste is disabled in background' } },
    noEffect
  ]) {
    const h = makeHarness({
      images: [{ relPath: 'a.png' }, { relPath: 'b.png' }],
      onShallow({ s }) {
        if (s.attached !== 1) return null;
        return {
          snapshot_id: 'snap-hidden',
          tree_markdown: makeTop({ attached: 0 }),
          elements: [{ element_index: 2, role: 'AXTextArea', value: '' }]
        };
      },
      hotkeyResult(s) {
        if (s.attached === 0) {
          s.attached = 1;
          return { effect: 'confirmed', delivery: 'background' };
        }
        if (!s.hotkeys.at(-1).delivery_mode) return firstResp;
        s.attached += 1;
        return { effect: 'confirmed', delivery: 'foreground' };
      }
    });
    const result = await h.run();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.attachedImages, 2);
    assert.ok(h.s.hotkeys.some(k => k.delivery_mode === 'foreground'));
  }
});

test('createHybridDriver exposes has trap and spawnObserver short-circuits aborted signal', async () => {
  const cua = { dispatchNewTask() {}, cuaOnly: true };
  const native = { observeConversation() {}, getSidebar() {} };
  const hybrid = createHybridDriver(cua, native);
  assert.equal('observeConversation' in hybrid, true);
  assert.equal('cuaOnly' in hybrid, true);
  assert.equal('nonexistent' in hybrid, false);
  let spawned = false;
  const controller = new AbortController();
  controller.abort();
  const items = [];
  for await (const ev of spawnObserver(helper, {}, { signal: controller.signal, spawnImpl: () => { spawned = true; } })) {
    items.push(ev);
  }
  assert.equal(spawned, false);
  assert.deepEqual(items, []);
});
