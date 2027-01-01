import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACCESSIBILITY_SETTINGS_URL,
  createGeminiDesktopBackend,
  resolveTccResponsibleTarget
} from '../src/backends/gemini-desktop/index.mjs';
import { createNativeDriver, DEFAULT_NATIVE_HELPER, NATIVE_SWIFT_SOURCE } from '../src/backends/gemini-desktop/native-driver.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { failureHint } from '../src/shared/failure-guide.mjs';
import { geminiChecks, translatedFailureHint } from '../src/ui/shared/diagnostics-model.mjs';
import { setUiPreference } from '../src/i18n/ui.mjs';

function fakeRuntime() {
  return {
    autoLaunch: false,
    cachedWindow: { pid: 10, windowId: 20 },
    async withGuiLock(fn) { return fn(); },
    async ensureIpPreflight() { return { ok: true }; }
  };
}

function makeBackend(t, { probeServices = {}, driver = undefined } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-gemini-access-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = getDataPaths(dir);
  mkdirSync(paths.stateDir, { recursive: true });
  mkdirSync(paths.geminiDir, { recursive: true });
  const backend = createGeminiDesktopBackend({
    paths,
    driver,
    thinkingReader: null,
    isScreenLocked: async () => false,
    notify() {},
    adminClient: { health: async () => ({ ok: true }) },
    probeServices: {
      desktopVersion: async () => '1.159.5',
      runningVersion: async () => '1.159.5',
      appInstalled: () => true,
      verifyHelper: () => ({ ok: true, reason: 'stamp-verified' }),
      guardOptions: { launcherAppPath: '/Applications/Gemini.app', requireTunPrefix: '', timezoneFile: '' },
      ...probeServices
    }
  });
  return { backend, dir, paths };
}

test('native driver exposes requestAccess only on explicit call and never in normal operations', async () => {
  const calls = [];
  const driver = createNativeDriver(fakeRuntime(), {
    runHelper: async cmd => {
      calls.push(cmd);
      if (cmd === 'request-access') return { ok: true, trusted: false, prompted: true };
      if (cmd === 'snapshot') return { ok: true, md: '', complete: true };
      return { ok: true };
    }
  });
  await driver.getSidebar();
  assert.ok(!calls.includes('request-access'));

  const res = await driver.requestAccess();
  assert.deepEqual(res, { ok: true, trusted: false, prompted: true });
  assert.deepEqual(calls.filter(c => c === 'request-access'), ['request-access']);

  const unavailable = createNativeDriver(fakeRuntime(), { helperPath: '/nonexistent/gemini-native-driver' });
  assert.deepEqual(await unavailable.requestAccess(), { ok: false, trusted: false, code: 'native-unavailable' });
});

test('backend requestAccess prompts once, opens System Settings only when untrusted, and coalesces repeated clicks', async t => {
  const helperCalls = [];
  const openCalls = [];
  let releasePrompt;
  let trusted = false;
  const { backend } = makeBackend(t, {
    probeServices: {
      runProbe: async (_bin, cmd) => {
        helperCalls.push(cmd);
        if (cmd === 'probe') return { ok: true, axTrusted: trusted, appRunning: false };
        if (cmd === 'request-access') {
          if (releasePrompt === 'hold') {
            await new Promise(resolve => { releasePrompt = resolve; });
          }
          return { ok: true, trusted, prompted: !trusted };
        }
        return { ok: true };
      },
      openCommand: async (bin, args) => { openCalls.push([bin, args]); }
    }
  });

  // probe must never invoke request-access or open System Settings.
  await backend.probe(undefined, { forceRefresh: true });
  assert.deepEqual(helperCalls, ['probe']);
  assert.deepEqual(openCalls, []);

  // Concurrent clicks coalesce into a single request-access + single System Settings open.
  releasePrompt = 'hold';
  const p1 = backend.requestAccess();
  const p2 = backend.requestAccess();
  const p3 = backend.requestAccess();
  assert.equal(typeof releasePrompt, 'function');
  releasePrompt();
  const results = await Promise.all([p1, p2, p3]);
  assert.deepEqual(results, [
    { ok: true, trusted: false },
    { ok: true, trusted: false },
    { ok: true, trusted: false }
  ]);
  assert.deepEqual(helperCalls.filter(c => c === 'request-access'), ['request-access']);
  assert.deepEqual(openCalls, [['/usr/bin/open', [ACCESSIBILITY_SETTINGS_URL]]]);

  // Once trusted, requestAccess returns trusted: true and never opens System Settings.
  trusted = true;
  releasePrompt = null;
  const after = await backend.requestAccess();
  assert.deepEqual(after, { ok: true, trusted: true });
  assert.equal(openCalls.length, 1);
});

test('resolveTccResponsibleTarget and revealAccessTarget align in standalone and Antigravity-hosted modes', async t => {
  const standalone = resolveTccResponsibleTarget({
    argv: ['node', 'main.mjs', '--standalone'],
    env: { AGY_HOST_APP: '/Applications/Antigravity.app' },
    execPath: '/Users/demo/.local/share/tensa/runtime/bin/node',
    resolveRealpath: p => p
  });
  assert.equal(standalone.mode, 'standalone');
  assert.equal(standalone.name, 'node');
  assert.equal(standalone.revealPath, '/Users/demo/.local/share/tensa/runtime/bin/node');

  const hosted = resolveTccResponsibleTarget({
    argv: ['node', 'main.mjs'],
    env: { AGY_HOST_APP: '/Applications/Antigravity.app/Contents/MacOS/Antigravity' },
    execPath: '/usr/local/bin/node',
    resolveRealpath: p => p
  });
  assert.equal(hosted.mode, 'host-app');
  assert.equal(hosted.name, 'Antigravity.app');
  assert.equal(hosted.revealPath, '/Applications/Antigravity.app');

  const openCalls = [];
  for (const target of [standalone, hosted]) {
    const { backend } = makeBackend(t, {
      probeServices: {
        tccTarget: target,
        runProbe: async () => ({ ok: true, axTrusted: false, appRunning: false }),
        openCommand: async (bin, args) => { openCalls.push([bin, args]); }
      }
    });
    const rev = await backend.revealAccessTarget();
    assert.deepEqual(rev, { ok: true });
    const probed = await backend.probe(undefined, { forceRefresh: true });
    assert.equal(probed.checks.accessibility.targetName, target.name);
    assert.equal(probed.checks.accessibility.targetPath, target.revealPath);
    const diag = geminiChecks(probed);
    const axItem = diag.items.find(i => i.key === 'accessibility');
    assert.equal(axItem.action, 'gemini-access');
    assert.ok(axItem.hint.includes(target.name), `hint should mention ${target.name}: ${axItem.hint}`);
  }

  assert.deepEqual(openCalls, [
    ['/usr/bin/open', ['-R', standalone.revealPath]],
    ['/usr/bin/open', ['-R', hosted.revealPath]]
  ]);
});

test('stale toggle hint appears only when a previously trusted binary changed, never guessed on fresh install', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-stale-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binA = join(dir, 'node-a');
  const binB = join(dir, 'node-b');
  writeFileSync(binA, 'v1');
  writeFileSync(binB, 'v2-longer');

  let trusted = false;
  let currentPath = binA;
  const { backend } = makeBackend(t, {
    probeServices: {
      tccTarget: () => ({ mode: 'standalone', name: 'node', revealPath: currentPath, label: currentPath }),
      runProbe: async () => ({ ok: true, axTrusted: trusted, appRunning: false })
    }
  });

  // 1) Fresh install, never trusted -> must NOT guess stale toggle.
  const fresh = await backend.probe(undefined, { forceRefresh: true });
  assert.equal(fresh.checks.accessibility.staleToggle, undefined);
  assert.doesNotMatch(geminiChecks(fresh).items.find(i => i.key === 'accessibility').hint, /点 − 删除/);

  // 2) User authorizes binA -> trust record captured.
  trusted = true;
  await backend.probe(undefined, { forceRefresh: true });

  // 3) Same binary, user simply toggled off -> still NOT stale toggle.
  trusted = false;
  const toggledOff = await backend.probe(undefined, { forceRefresh: true });
  assert.equal(toggledOff.checks.accessibility.staleToggle, undefined);
  assert.doesNotMatch(geminiChecks(toggledOff).items.find(i => i.key === 'accessibility').hint, /点 − 删除/);

  // 4) Binary replaced (path changed to binB) -> staleToggle detected!
  currentPath = binB;
  const replaced = await backend.probe(undefined, { forceRefresh: true });
  assert.equal(replaced.checks.accessibility.staleToggle, true);
  assert.match(geminiChecks(replaced).items.find(i => i.key === 'accessibility').hint, /点 − 删除/);
});

test('ax-not-trusted failure guide and diagnostics hints localize cleanly in zh-CN and en', t => {
  t.after(() => setUiPreference('zh-CN'));

  setUiPreference('zh-CN');
  const zhHint = failureHint('ax-not-trusted');
  assert.match(zhHint, /工作台首页|设置 → 运行状态/);
  assert.match(zhHint, /前往授权/);
  assert.match(zhHint, /隐私与安全性 → 辅助功能/);

  const okChecks = geminiChecks({ checks: { accessibility: { ok: true, axTrusted: true } } });
  assert.equal(okChecks.items.find(i => i.key === 'accessibility').action, undefined);

  setUiPreference('en');
  const enFailure = translatedFailureHint('ax-not-trusted');
  assert.doesNotMatch(enFailure, /\p{Script=Han}/u);
  assert.match(enFailure, /Grant access/);

  for (const ax of [
    { ok: true, axTrusted: false },
    { ok: true, axTrusted: false, targetName: 'Antigravity.app' },
    { ok: true, axTrusted: false, targetName: 'node', staleToggle: true }
  ]) {
    const view = geminiChecks({ checks: { accessibility: ax } });
    const item = view.items.find(i => i.key === 'accessibility');
    assert.equal(item.action, 'gemini-access');
    assert.doesNotMatch(JSON.stringify(item), /\p{Script=Han}/u);
    assert.match(item.hint, /Grant access/);
  }
});

test('Swift driver source enforces request-access prompt gating and compiled self-test passes', () => {
  const swift = readFileSync(NATIVE_SWIFT_SOURCE, 'utf8');
  assert.match(swift, /command == "request-access"/);
  assert.match(swift, /kAXTrustedCheckOptionPrompt/);
  assert.match(swift, /AXIsProcessTrustedWithOptions/);
  // probe() must remain strictly read-only and never prompt.
  const probeBody = swift.slice(swift.indexOf('func probe()'), swift.indexOf('func evaluateAccessRequest('));
  assert.doesNotMatch(probeBody, /AXIsProcessTrustedWithOptions|kAXTrustedCheckOptionPrompt|requestAccess/);

  if (existsSync(DEFAULT_NATIVE_HELPER)) {
    const out = JSON.parse(execFileSync(DEFAULT_NATIVE_HELPER, ['self-test'], { encoding: 'utf8' }));
    assert.equal(out.ok, true);
    assert.deepEqual(out.failures, []);
  }
});

test('C6 Gemini probe explicitly reports whether the application is installed',async t=>{
  for(const installed of [true,false]){
    const {backend}=makeBackend(t,{probeServices:{desktopVersion:async()=>'',runningVersion:async()=>'',
      appInstalled:()=>installed,runProbe:async()=>({ok:true,axTrusted:false})}});
    assert.equal((await backend.probe()).installed,installed);
  }
});
