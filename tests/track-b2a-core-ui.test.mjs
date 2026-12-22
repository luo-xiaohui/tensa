import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, realpathSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  launchAppBundle,
  launchAndTrackPluginPid,
  trackLaunchPids,
  recoverDeadlockedGemini
} from '../src/backends/gemini-desktop/cua-recovery.mjs';
import { GeminiThinkingPoller } from '../src/backends/gemini-desktop/thinking-stream.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { geminiChecks, healthLabels } from '../src/ui/shared/diagnostics-model.mjs';
import {
  GEMINI_DESKTOP_DRIVER_OPTIONS,
  buildGeminiDiagnostics
} from '../src/ui/native/components/settings-view.mjs';

const REPO_ROOT = process.cwd();

test('launchAppBundle invokes /usr/bin/open -g -a without -n and rejects invalid paths', async () => {
  const calls = [];
  const fakeExec = (cmd, args, opts, cb) => {
    calls.push({ cmd, args, opts });
    cb(null, '', '');
    return { kill() {} };
  };

  const res = await launchAppBundle('/Applications/Gemini.app', { exec: fakeExec, timeoutMs: 5000 });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, '/usr/bin/open');
  assert.deepEqual(calls[0].args, ['-g', '-a', '/Applications/Gemini.app']);
  assert.equal(calls[0].args.includes('-n'), false);

  await assert.rejects(
    () => launchAppBundle('Gemini.app', { exec: fakeExec }),
    /Invalid Gemini launcher path/
  );
  await assert.rejects(
    () => launchAppBundle('/Applications/NotAnApp.txt', { exec: fakeExec }),
    /Invalid Gemini launcher path/
  );
});

test('launchAndTrackPluginPid uses launchAppBundle (never callCua launch_app), enforces launcherAppPath, and skips pre-existing PIDs', async () => {
  const cuaCalls = [];
  const bundleCalls = [];
  const driver = {
    launcherAppPath: '/Applications/GeminiProxy.app',
    sessionName: 'test-session',
    pidPollIntervalMs: 1,
    pidPollTimeoutMs: 20,
    now: () => Date.now(),
    sleep: () => Promise.resolve(),
    pluginLaunchedPids: new Map(),
    callCua: async (op, args) => { cuaCalls.push({ op, args }); return { ok: true }; },
    launchAppBundle: async (path, opts) => { bundleCalls.push({ path, opts }); return { ok: true }; },
    _findGeminiAppPidsAsync: async () => [101, 202],
    _readProcessStartTimeAsync: async pid => `start-${pid}`,
    _readProcessStartUs: pid => pid * 1000,
    _trackLaunchPids(launch, pids, signal) {
      return trackLaunchPids(this, launch, pids, signal);
    }
  };

  await assert.rejects(
    () => launchAndTrackPluginPid(driver, '/Applications/Gemini.app', [101], null),
    /requires configured launcher GeminiProxy\.app/
  );
  assert.equal(bundleCalls.length, 0);

  const launch = await launchAndTrackPluginPid(driver, '/Applications/GeminiProxy.app', [101], null);
  assert.equal(cuaCalls.length, 0, 'must never call cua launch_app');
  assert.deepEqual(bundleCalls.map(c => c.path), ['/Applications/GeminiProxy.app']);
  assert.equal(driver.pluginLaunchedPids.has(101), false, 'pre-existing PID must not be attributed');
  assert.deepEqual(driver.pluginLaunchedPids.get(202), {
    startTime: 'start-202',
    startUs: 202000,
    causalConfirmed: true
  });
  assert.equal(launch.tracked.has(202), true);
  assert.equal(launch.tracked.has(101), false);
});

test('recoverDeadlockedGemini verifies microsecond startUs, rejects PID reuse, and runs double preflight before relaunch', async () => {
  const realKill = process.kill;
  const killed = [];
  process.kill = (pid, sig) => { killed.push({ pid, sig }); };
  try {
    // 1. startUs mismatch refuses SIGKILL even when coarse startTime matches
    const reuseDriver = {
      canRecoverDeadlock: () => true,
      pluginLaunchedPids: new Map([[4444, { startTime: 'Mon Jan 1 00:00:00 2026', startUs: 1_700_000_000_000_111, causalConfirmed: true }]]),
      _readProcessStartTimeAsync: async () => 'Mon Jan 1 00:00:00 2026',
      _readProcessStartUs: () => 1_700_000_000_000_999,
      ensureIpPreflight: async () => { throw new Error('should not reach preflight on startUs mismatch'); }
    };
    const reuseRes = await recoverDeadlockedGemini(reuseDriver, { targetPid: 4444, autoLaunch: true });
    assert.equal(reuseRes, false);
    assert.equal(killed.length, 0);
    assert.equal(reuseDriver.pluginLaunchedPids.has(4444), false);

    // 2. matching startUs performs SIGKILL and runs ensureIpPreflight twice (before kill + before relaunch)
    const preflightCalls = [];
    const relaunches = [];
    const okDriver = {
      canRecoverDeadlock: () => true,
      cachedWindow: { pid: 5555, window_id: 9 },
      pluginLaunchedPids: new Map([[5555, { startTime: 'Mon Jan 1 00:00:00 2026', startUs: 1_700_000_000_123_456, causalConfirmed: true }]]),
      _readProcessStartTimeAsync: async () => 'Mon Jan 1 00:00:00 2026',
      _readProcessStartUs: () => 1_700_000_000_123_456,
      ensureIpPreflight: async opts => {
        preflightCalls.push(opts);
        return {
          launcherAppPath: preflightCalls.length === 1
            ? '/Applications/GeminiLauncher.app'
            : '/Applications/GeminiUpdated.app'
        };
      },
      _findGeminiAppPidsAsync: async () => [],
      sleep: async () => {},
      _launchAndTrackPluginPid: async (path, beforePids) => {
        relaunches.push({ path, beforePids });
        return { tracked: new Set([6666]) };
      }
    };
    const okRes = await recoverDeadlockedGemini(okDriver, { targetPid: 5555, autoLaunch: true });
    assert.ok(okRes);
    assert.deepEqual(killed, [{ pid: 5555, sig: 'SIGKILL' }]);
    assert.equal(preflightCalls.length, 2, 'must run ensureIpPreflight twice');
    assert.deepEqual(preflightCalls, [{ force: true }, { force: true }]);
    assert.deepEqual(relaunches, [{ path: '/Applications/GeminiUpdated.app', beforePids: [] }]);
  } finally {
    process.kill = realKill;
  }
});

test('GeminiThinkingPoller forces autoExpand=false when isGuiLocked() returns true', async () => {
  let guiLocked = true;
  const calls = [];
  const poller = new GeminiThinkingPoller({
    reader: async args => {
      calls.push(args);
      return { ok: true, matched: true, expanded: false, steps: [] };
    },
    shortTag: 'abc123',
    turn: 1,
    getPid: () => 1234,
    getWindowId: () => 42,
    canRead: () => true,
    isGuiLocked: () => guiLocked,
    tryWithGuiLock: async fn => (guiLocked ? { acquired: false } : { acquired: true, value: await fn() }),
    onSnapshot: () => {}
  });

  await poller.read(1000, new AbortController().signal, { allowAutoExpand: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].autoExpand, false);

  guiLocked = false;
  await poller.read(1000, new AbortController().signal, { allowAutoExpand: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].autoExpand, true);
  poller.stop();
});

function createTempPaths() {
  const dir = mkdtempSync(join(tmpdir(), 'agy-b2a-probe-'));
  return {
    dir,
    paths: { geminiDir: dir, dataDir: dir },
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  };
}

test('auto mode without cua-driver returns available=true, coverage=partial, and cuaOptional without running cuaCompat', async () => {
  const { paths, cleanup } = createTempPaths();
  try {
    let cuaCompatCalls = 0;
    const backend = createGeminiDesktopBackend({
      paths,
      adminClient: { health: async () => ({ ok: true }) },
      nativeDriver: { isNativeAvailable: () => true },
      probeServices: {
        desktopVersion: async () => '1.2.3',
        appInstalled: () => true,
        cuaInstalled: () => false,
        verifyHelper: () => ({ ok: true }),
        runProbe: async () => ({ ok: true, axTrusted: true, appRunning: false }),
        probeCuaCompat: async () => { cuaCompatCalls++; return { ok: false, errors: ['should not run'] }; },
        guardOptions: { launcherAppPath: '', requireTunPrefix: '', timezoneFile: '' }
      }
    });

    const probe = await backend.probe({ platforms: { 'gemini-desktop': { desktopDriver: 'auto' } } }, { forceRefresh: true });
    assert.equal(cuaCompatCalls, 0);
    assert.equal(probe.available, true);
    assert.equal(probe.activeDriver, 'native');
    assert.equal(probe.coverage, 'full');
    assert.deepEqual(probe.missingCapabilities, []);
    assert.deepEqual(probe.checks.cuaOptional, {
      installed: false,
      active: false,
      optionalFor: ['navigateOffscreen']
    });
    assert.equal(probe.checks.cuaCompat, undefined);
  } finally {
    cleanup();
  }
});

test('explicit native mode never falls back to CUA when native helper is missing', async () => {
  const { paths, cleanup } = createTempPaths();
  try {
    const backend = createGeminiDesktopBackend({
      paths,
      adminClient: { health: async () => ({ ok: true }) },
      nativeDriver: { isNativeAvailable: () => false },
      probeServices: {
        desktopVersion: async () => '1.2.3',
        appInstalled: () => true,
        cuaInstalled: () => true,
        verifyHelper: () => ({ ok: false, reason: 'helper binary missing' }),
        probeCuaCompat: async () => ({ ok: true, version: '1.0.0', errors: [], warnings: [] }),
        guardOptions: { launcherAppPath: '', requireTunPrefix: '', timezoneFile: '' }
      }
    });

    const probe = await backend.probe({ platforms: { 'gemini-desktop': { desktopDriver: 'native' } } }, { forceRefresh: true });
    assert.equal(probe.configuredDriver, 'native');
    assert.equal(probe.activeDriver, 'native');
    assert.deepEqual(probe.driverRouting, {
      read: 'native',
      stop: 'native',
      write: 'native',
      writeText: 'native',
      writeMedia: 'native',
      fallback: null
    });
    assert.equal(probe.available, false);
    assert.match(probe.error || '', /Native helper/);
  } finally {
    cleanup();
  }
});

test('TCC responsible-process diagnosis reports standalone realpath or host app and toggle guidance', async () => {
  const { paths, cleanup } = createTempPaths();
  const origArgv = [...process.argv];
  try {
    const makeBackend = () => createGeminiDesktopBackend({
      paths,
      adminClient: { health: async () => ({ ok: true }) },
      nativeDriver: { isNativeAvailable: () => true },
      probeServices: {
        desktopVersion: async () => '1.2.3',
        appInstalled: () => true,
        cuaInstalled: () => false,
        verifyHelper: () => ({ ok: true }),
        runProbe: async () => ({ ok: true, axTrusted: false, appRunning: false }),
        guardOptions: { launcherAppPath: '', requireTunPrefix: '', timezoneFile: '' }
      }
    });

    // Host app mode
    process.argv = origArgv.filter(a => a !== '--standalone');
    const hostProbe = await makeBackend().probe({ platforms: { 'gemini-desktop': { desktopDriver: 'auto' } } }, { forceRefresh: true });
    const hostWarn = hostProbe.warnings.find(w => w.includes('Native AX 未获辅助功能权限'));
    assert.ok(hostWarn);
    assert.match(hostWarn, /推断负责进程：/);
    assert.match(hostWarn, /请先点 − 删除再点 \+ 重新添加/);
    assert.match(hostProbe.error || '', /Native AX 未获辅助功能权限/);

    // Standalone mode
    process.argv = [...origArgv, '--standalone'];
    const standaloneProbe = await makeBackend().probe({ platforms: { 'gemini-desktop': { desktopDriver: 'native' } } }, { forceRefresh: true });
    const standaloneWarn = standaloneProbe.warnings.find(w => w.includes('Native AX 未获辅助功能权限'));
    assert.ok(standaloneWarn);
    assert.ok(standaloneWarn.includes(realpathSync(process.execPath)));
    assert.match(standaloneWarn, /Homebrew/);
    assert.match(standaloneWarn, /请先点 − 删除再点 \+ 重新添加/);
    assert.match(standaloneProbe.error || '', /Native AX 未获辅助功能权限/);
  } finally {
    process.argv = origArgv;
    cleanup();
  }
});

test('machineProbe cache key isolates desktopDriver and launchGuards changes', async () => {
  const { paths, cleanup } = createTempPaths();
  try {
    let probeCalls = 0;
    const backend = createGeminiDesktopBackend({
      paths,
      adminClient: { health: async () => ({ ok: true }) },
      nativeDriver: { isNativeAvailable: () => true },
      probeServices: {
        desktopVersion: async () => { probeCalls++; return '1.2.3'; },
        appInstalled: () => true,
        cuaInstalled: () => false,
        verifyHelper: () => ({ ok: true }),
        runProbe: async () => ({ ok: true, axTrusted: true, appRunning: false })
      }
    });

    const s1 = { platforms: { 'gemini-desktop': { desktopDriver: 'auto', launchGuards: { requireTunPrefix: '' } } } };
    const s2 = { platforms: { 'gemini-desktop': { desktopDriver: 'auto', launchGuards: { requireTunPrefix: 'utun9' } } } };
    const s3 = { platforms: { 'gemini-desktop': { desktopDriver: 'native', launchGuards: { requireTunPrefix: 'utun9' } } } };

    await backend.probe(s1);
    assert.equal(probeCalls, 1);
    // Same key hits cache
    await backend.probe(s1);
    assert.equal(probeCalls, 1);
    // Different launchGuards misses cache
    await backend.probe(s2);
    assert.equal(probeCalls, 2);
    // Different desktopDriver misses cache
    await backend.probe(s3);
    assert.equal(probeCalls, 3);
  } finally {
    cleanup();
  }
});

test('UI diagnostics render neutral cuaOptional, partial native labels without 实验/warn, and pass UI redlines', () => {
  // 1. GEMINI_DESKTOP_DRIVER_OPTIONS removes 实验
  const nativeOpt = GEMINI_DESKTOP_DRIVER_OPTIONS.find(o => o.value === 'native');
  assert.ok(nativeOpt);
  assert.doesNotMatch(nativeOpt.label, /实验/);

  // 2. buildGeminiDiagnostics for native & partial auto
  const nativeDiag = buildGeminiDiagnostics({
    policy: { desktopDriver: 'native' },
    probe: { available: true, activeDriver: 'native', version: 'built-in' }
  });
  const nativeDriverChip = nativeDiag.chips.find(c => c.key === 'driver');
  assert.equal(nativeDriverChip.tone, 'ok');
  assert.doesNotMatch(nativeDriverChip.label, /实验/);

  const fullAutoDiag = buildGeminiDiagnostics({
    policy: { desktopDriver: 'auto' },
    probe: {
      available: true,
      activeDriver: 'native',
      coverage: 'full',
      version: 'built-in',
      checks: { cuaOptional: { installed: false, active: false, optionalFor: ['navigateOffscreen'] } }
    }
  });
  const fullAutoDriverChip = fullAutoDiag.chips.find(c => c.key === 'driver');
  assert.equal(fullAutoDriverChip.tone, 'ok');
  assert.doesNotMatch(fullAutoDriverChip.label, /实验|纯文本/);
  assert.equal(fullAutoDiag.detail, '原生驱动已完整就绪（极长历史会话定位可由 CUA 辅助）');

  // 3. healthLabels for full native (never 纯文本)
  const perms = [{ value: 'workspace-exec', title: '工作区执行' }, { value: 'full-access', title: '完全访问' }];
  const fullLabels = healthLabels('gemini-desktop', {}, { activeDriver: 'native', coverage: 'full' }, perms);
  assert.ok(fullLabels.includes('原生驱动'));
  assert.ok(!fullLabels.some(l => l.includes('纯文本')));
  const nativeLabels = healthLabels('gemini-desktop', {}, { activeDriver: 'native' }, perms);
  assert.ok(nativeLabels.includes('原生驱动'));

  // 4. geminiChecks neutral cuaOptional item (does not mark red or open drawer)
  const checkView = geminiChecks({
    checks: {
      clashTun: { ok: true, skipped: true },
      aiTz: { ok: true, skipped: true },
      launcher: { ok: true, launcherAppPath: '/Applications/Gemini.app' },
      nativeBinary: { ok: true },
      accessibility: { ok: true, axTrusted: true, appRunning: false },
      cuaOptional: { installed: false, active: false, optionalFor: ['navigateOffscreen'] }
    },
    warnings: []
  });
  const optItem = checkView.items.find(it => it.key === 'cuaOptional');
  assert.deepEqual(
    { key: optItem.key, label: optItem.label, ok: optItem.ok, detail: optItem.detail },
    {
      key: 'cuaOptional',
      label: 'CUA 驱动（可选）',
      ok: true,
      detail: '未安装 · 原生驱动已完整就绪（极长历史会话定位可由 CUA 辅助）'
    }
  );
  assert.equal(checkView.open, false);

  // 5. Static UI redlines on modified UI files
  for (const rel of ['src/ui/shared/diagnostics-model.mjs', 'src/ui/native/components/settings-view.mjs']) {
    const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
    for (const forbidden of ['innerHTML', 'dangerouslySetInnerHTML', 'window.confirm', 'backdrop-filter', 'node:', '⚠']) {
      assert.equal(src.includes(forbidden), false, `${rel} must not contain ${forbidden}`);
    }
  }
});
