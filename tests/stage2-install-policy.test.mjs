import { PLUGIN_VERSION } from '../src/shared/release.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SELECTION_REQUIRED_EXIT_CODE,
  UNSUPPORTED_PLATFORM_EXIT_CODE,
  UNSUPPORTED_PLATFORM_MESSAGE,
  assertSupportedAction,
  resolveLaunchDomain,
  resolvePlatformCapabilities
} from '../scripts/install-policy.mjs';
import { ensureBuilt, manage, probeOwnerHealth } from '../scripts/universal.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { kernelProcessInfo } from '../src/shared/peer-auth.mjs';
import { activate } from '../src/shared/service-client.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const save = (p, v) => writeFileSync(p, JSON.stringify(v, null, 2));

function makeTmp(t, prefix = 'agy-s2-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFixture(t, { includeDriver = false, includeCua = false, buildId = 'b1234567' } = {}) {
  const home = makeTmp(t);
  const paths = getDataPaths(join(home, 'data'));
  const pluginRoot = join(home, 'plugin');
  mkdirSync(join(pluginRoot, 'dist'), { recursive: true });
  mkdirSync(join(pluginRoot, 'sidecars/core'), { recursive: true });
  mkdirSync(join(pluginRoot, 'skills'), { recursive: true });
  mkdirSync(join(pluginRoot, 'assets'), { recursive: true });

  mkdirSync(join(pluginRoot, 'bin'), { recursive: true });
  writeFileSync(join(pluginRoot, 'bin/tensa.mjs'), 'export {};');
  writeFileSync(join(pluginRoot, 'dist/mcp-server.mjs'), 'export {};\n');
  writeFileSync(join(pluginRoot, 'dist/db-worker.mjs'), 'export {};\n');
  writeFileSync(join(pluginRoot, 'dist/mac-agent-bridge.mjs'), '// bridge\n');
  writeFileSync(join(pluginRoot, 'sidecars/core/main.mjs'), 'export {};\n');
  writeFileSync(join(pluginRoot, 'dist/peercred.node'), 'fake-addon');
  writeFileSync(join(pluginRoot, 'dist/subagents-launcher'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(pluginRoot, 'dist/subagents-launcher'), 0o755);
  writeFileSync(join(pluginRoot, 'skills/universal.md'), '---\nname: agy-subagents\n---\n# Skill\n');
  writeFileSync(join(pluginRoot, 'assets/Subagents.icns'), 'icns-data');
  save(join(pluginRoot, 'dist/build-manifest.json'), {
    version: '7.25.0',
    buildId,
    bridgeProtocol: 1,
    hostsysAbi: 1
  });

  if (includeDriver) {
    const drv = join(pluginRoot, 'dist/gemini-native-driver');
    writeFileSync(drv, '#!/bin/sh\nexit 0\n');
    chmodSync(drv, 0o755);
  }

  const cuaBin = join(home, '.local/bin/cua-driver');
  if (includeCua) {
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    writeFileSync(cuaBin, '#!/bin/sh\nexit 0\n');
    chmodSync(cuaBin, 0o755);
  }

  let loaded = false;
  const calls = [];
  const opt = {
    home,
    paths,
    pluginRoot,
    platform: 'darwin',
    cuaBin,
    probeAbi: () => 1,
    verifyHelper: () => (includeDriver ? { ok: true, reason: 'stamp-verified' } : { ok: false, reason: 'missing' }),
    readyTimeout: 350,
    drainTimeout: 500,
    ctl(action) {
      calls.push(action);
      if (action === 'print' && !loaded) throw Error('not loaded');
      if (action === 'bootstrap') loaded = true;
      if (action === 'bootout') loaded = false;
      return '';
    }
  };

  return { home, paths, pluginRoot, cuaBin, calls, opt, run: (...args) => manage(args, opt) };
}

// ============================================================================
// 1. S4 P1-03 — Three-layer install policy & build flags
// ============================================================================

test('S4 P1-03: client-only install succeeds with L1+L2 even when Swift driver and CUA are missing, recording warnings', async t => {
  const { run } = makeFixture(t, { includeDriver: false, includeCua: false });
  const res = await run('--install', '--claude', '--codex');
  assert.equal(res.installed, true);
  assert.deepEqual(res.clients, ['claude', 'codex']);
  assert.ok(res.warnings.length > 0, 'missing optional Gemini drivers recorded in warnings');
  assert.ok(res.warnings.some(w => w.includes('gemini-native-driver')));
});

test('S4 P1-03: --gemini-host and persistent builtin/native policies enforce desktopDriver matrix', async t => {
  // auto: both native & CUA missing -> fails
  const f1 = makeFixture(t, { includeDriver: false, includeCua: false });
  await assert.rejects(f1.run('--install', '--gemini-host'), /Gemini desktop driver unavailable/);

  // auto: CUA available, native missing -> succeeds with warning
  const f2 = makeFixture(t, { includeDriver: false, includeCua: true });
  const r2 = await f2.run('--install', '--gemini-host');
  assert.equal(r2.installed, true);
  assert.ok(r2.warnings.some(w => w.includes('cua-driver')));

  // native: CUA available, native missing -> fails even without --gemini-host when persisted
  const f3 = makeFixture(t, { includeDriver: false, includeCua: true });
  mkdirSync(f3.paths.stateDir, { recursive: true });
  save(f3.paths.settingsJson, { platforms: { 'gemini-desktop': { desktopDriver: 'native' } } });
  await assert.rejects(f3.run('--install', '--claude'), /gemini-native-driver/);

  // cua: native available, CUA missing -> fails when --gemini-host is passed
  const f4 = makeFixture(t, { includeDriver: true, includeCua: false });
  mkdirSync(f4.paths.stateDir, { recursive: true });
  save(f4.paths.settingsJson, { platforms: { 'gemini-desktop': { desktopDriver: 'cua' } } });
  await assert.rejects(f4.run('--install', '--gemini-host'), /cua-driver/);

  // builtin hostMode persisted without --gemini-host -> requires driver under auto
  const f5 = makeFixture(t, { includeDriver: false, includeCua: false });
  mkdirSync(f5.paths.stateDir, { recursive: true });
  save(f5.paths.settingsJson, { platforms: { 'gemini-desktop': { hostMode: 'builtin', desktopDriver: 'auto' } } });
  await assert.rejects(f5.run('--install', '--codex'), /Gemini desktop driver unavailable/);
});

test('S4 P1-03: build.mjs supports --js-only, --require-gemini-native failure exit 1, and package.json exposes build:js', t => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['build:js'], 'node scripts/build.mjs --js-only');
  assert.equal(pkg.name, 'tensa');
  assert.equal(pkg.version, PLUGIN_VERSION);

  // --require-gemini-native combined with --js-only exits 1 immediately
  const badCombo = spawnSync(process.execPath, [join(ROOT, 'scripts/build.mjs'), '--js-only', '--require-gemini-native'], {
    cwd: ROOT,
    encoding: 'utf8'
  });
  assert.equal(badCombo.status, 1);

  // ensureBuilt without requirements preserves legacy check
  const f = makeFixture(t, { includeDriver: false, includeCua: true });
  assert.throws(() => ensureBuilt({ pluginRoot: f.pluginRoot, platform: 'darwin', probeAbi: () => 1 }), /gemini-native-driver/);
});

// ============================================================================
// 2. S4 P1-04 — Non-macOS platform boundary
// ============================================================================

test('S4 P1-04: resolveLaunchDomain is lazy and non-macOS actions exit 69 with clear message', async t => {
  assert.equal(resolveLaunchDomain({ platform: 'linux', getuid: undefined }), null);
  assert.equal(resolveLaunchDomain({ platform: 'win32', getuid: undefined }), null);
  assert.equal(resolveLaunchDomain({ platform: 'darwin', getuid: () => 501 }), 'gui/501');

  const linuxCaps = resolvePlatformCapabilities('linux');
  assert.equal(linuxCaps.platformSupported, false);
  for (const action of ['--install', '--upgrade', '--uninstall', '--dry-run', '--open', '--settings', '--open-session', '--print-gemini-mcp']) {
    assert.throws(
      () => assertSupportedAction(action, linuxCaps),
      err => err.exitCode === UNSUPPORTED_PLATFORM_EXIT_CODE && err.message === UNSUPPORTED_PLATFORM_MESSAGE
    );
  }

  const { opt } = makeFixture(t);
  const linuxOpt = { ...opt, platform: 'linux', getuid: undefined };
  for (const args of [['--install', '--codex'], ['--upgrade'], ['--uninstall'], ['--dry-run'], ['--open'], ['--print-gemini-mcp']]) {
    await assert.rejects(
      manage(args, linuxOpt),
      err => err.exitCode === 69 && err.message === UNSUPPORTED_PLATFORM_MESSAGE
    );
  }

  // Non-macOS --doctor succeeds with platformSupported: false; --strict exits 69
  const doc = await manage(['--doctor'], linuxOpt);
  assert.equal(doc.platformSupported, false);
  assert.ok(Array.isArray(doc.supportedScope) && doc.supportedScope.includes('js-build'));
  assert.equal(doc.exitCode, 0);

  const strictDoc = await manage(['--doctor', '--strict'], linuxOpt);
  assert.equal(strictDoc.platformSupported, false);
  assert.equal(strictDoc.exitCode, 69);

  // service-client activate() guards non-macOS cleanly
  await assert.rejects(
    activate(opt.paths, { platform: 'linux' }),
    err => err.code === 'unsupported-platform' && /macOS/i.test(err.message)
  );
});

// ============================================================================
// 3. S4 P1-05 — On-demand running service upgrade verification & rollback
// ============================================================================

const macTest = process.platform === 'darwin' ? test : test.skip;

async function setupOnDemandRunning(t, { kickstartFails = false, badBuild = false } = {}) {
  const f = makeFixture(t, { includeDriver: true, buildId: 'build-v2' });
  await f.run('--install', '--codex');

  const epochPath = join(f.paths.runtimeDir, 'owner.epoch');
  mkdirSync(f.paths.runtimeDir, { recursive: true });
  const replacement = spawn(process.execPath, ['-e', 'setTimeout(()=>{},10000)']);
  t.after(() => replacement.kill());

  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    import { unlinkSync } from 'node:fs';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN EXCLUSIVE');
    process.on('SIGINFO', () => {
      unlinkSync(process.argv[2]);
      db.close();
      process.exit(0);
    });
    console.log('ready');
    setTimeout(() => process.exit(1), 10000);
  `, f.paths.ownerLockDb, f.paths.daemonJson]);
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await once(child.stdout, 'data');

  let activePid = child.pid;
  const publish = (pid, ownerEpoch, buildId) => {
    writeFileSync(epochPath, String(ownerEpoch));
    save(f.paths.daemonJson, {
      pid,
      ownerEpoch,
      standalone: true,
      startUs: kernelProcessInfo(pid).startUs,
      webPort: 23456,
      buildId
    });
  };
  publish(activePid, 1, 'build-v1');

  const events = [];
  let kickstartCount = 0;
  f.opt.ctl = action => {
    if (action === 'print') {
      if (activePid) {
        try { process.kill(activePid, 0); } catch { activePid = 0; }
      }
      return activePid ? ` pid = ${activePid}\n` : ' state = waiting\n';
    }
    events.push(action);
    if (action === 'kickstart') {
      kickstartCount++;
      if (kickstartFails && kickstartCount === 1) {
        throw Error('kickstart failed: 3: No such process');
      }
      activePid = kickstartCount === 1 ? replacement.pid : process.pid;
      const reportedBuild = (badBuild || kickstartCount > 1) ? 'build-v1' : 'build-v2';
      publish(activePid, kickstartCount + 1, reportedBuild);
    }
    return '';
  };

  t.mock.method(globalThis, 'fetch', async url => {
    assert.ok(String(url).endsWith(':23456/health'));
    const current = JSON.parse(readFileSync(f.paths.daemonJson, 'utf8'));
    return Response.json({
      status: 'ok',
      isOwner: true,
      pid: current.pid,
      ownerEpoch: current.ownerEpoch,
      buildId: current.buildId
    });
  });

  return { ...f, events, replacement };
}

macTest('S4 P1-05: running on-demand service upgrade drains, kickstarts explicitly, and verifies new owner + buildId', async t => {
  const { run, events } = await setupOnDemandRunning(t);
  const res = await run('--upgrade');
  assert.deepEqual(events, ['kickstart']);
  assert.deepEqual(res.runtime, { ownerEpoch: 2, buildId: 'build-v2' });
});

macTest('S4 P1-05: running on-demand service upgrade rolls back on kickstart failure (never swallows errors)', async t => {
  const { run, events } = await setupOnDemandRunning(t, { kickstartFails: true });
  await assert.rejects(
    run('--upgrade'),
    err => /kickstart failed/.test(err.message) && err.rollback?.status === 'rolled-back' && err.rollback?.restored === true
  );
  assert.deepEqual(events, ['kickstart', 'kickstart']);
});

macTest('S4 P1-05: running on-demand service upgrade rolls back on buildId mismatch and stops failed replacement', async t => {
  const { run, events, replacement } = await setupOnDemandRunning(t, { badBuild: true });
  await assert.rejects(
    run('--upgrade'),
    err => /not ready/.test(err.message) && err.rollback?.status === 'rolled-back' && err.rollback?.restored === true
  );
  assert.deepEqual(events, ['kickstart', 'kickstart']);
  let replacementAlive = true;
  try { process.kill(replacement.pid, 0); } catch { replacementAlive = false; }
  assert.equal(replacementAlive, false, 'failed replacement process must be stopped before rollback kickstart');
});

test('S4 P1-05: sleeping on-demand service upgrade stays sleeping without waking via kickstart', async t => {
  const { run, calls } = makeFixture(t, { includeDriver: true });
  await run('--install', '--codex');
  calls.length = 0;
  await run('--upgrade');
  assert.equal(calls.includes('kickstart'), false, 'sleeping on-demand service must not be kickstarted');
});

// ============================================================================
// 4. S4 P2-07 / P2-08 — Bare --install guidance, --service-only, Doctor & Compat
// ============================================================================

test('S4 P2-07: bare first-time --install returns exitCode 64 + recommendations with zero writes; --service-only works', async t => {
  const { home, paths, run } = makeFixture(t);
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.codex/config.toml'), '# existing\n');
  writeFileSync(join(home, '.claude.json'), '{}');

  const dry = await run('--dry-run');
  assert.equal(dry.selectionRequired, true);
  assert.ok(dry.detectedClients.includes('claude'));
  assert.ok(dry.detectedClients.includes('codex'));
  assert.ok(dry.recommendedCommands.some(c => c.includes('--claude') && c.includes('--codex')));
  assert.ok(dry.recommendedCommands.some(c => c.includes('--service-only')));
  assert.equal(existsSync(paths.stateDir), false);

  const bare = await run('--install');
  assert.equal(bare.selectionRequired, true);
  assert.equal(bare.exitCode, SELECTION_REQUIRED_EXIT_CODE);
  assert.equal(existsSync(paths.stateDir), false, 'bare first install performs zero writes');

  // --service-only rejected on invalid actions or with client flags
  await assert.rejects(run('--doctor', '--service-only'), /Use --print-gemini-mcp/);
  await assert.rejects(run('--uninstall', '--service-only'), /Use --print-gemini-mcp/);
  await assert.rejects(run('--install', '--service-only', '--codex'), /Use --print-gemini-mcp/);

  // --install --service-only installs service without clients
  const svc = await run('--install', '--service-only');
  assert.equal(svc.installed, true);
  assert.deepEqual(svc.clients, []);
  // Subsequent bare --install is idempotent once installed
  const repeat = await run('--install');
  assert.equal(repeat.selectionRequired, undefined);
  assert.deepEqual(repeat.changes, []);
});

test('S4 P2-08: probeOwnerHealth distinguishes all 9 service states and --doctor --strict enforces exit codes', async t => {
  assert.equal((await probeOwnerHealth({ installed: false, serviceLoaded: false })).status, 'not-installed');
  assert.equal((await probeOwnerHealth({ installed: true, serviceLoaded: false })).status, 'unloaded');
  assert.equal((await probeOwnerHealth({ installed: true, serviceLoaded: true, launchState: 'state = waiting\n', keepAlive: false, owner: null })).status, 'sleeping');

  const baseOwner = { standalone: true, pid: 4242, startUs: 999999, ownerEpoch: 3, webPort: 18080 };
  const pidInfo = () => ({ startUs: 999999 });
  const liveState = ' pid = 4242\n';

  assert.equal((await probeOwnerHealth({
    installed: true, serviceLoaded: true, launchState: liveState, owner: baseOwner, pidInfo,
    expectedBuildId: 'abc12345',
    fetchImpl: async () => Response.json({ status: 'ok', isOwner: true, pid: 4242, ownerEpoch: 3, buildId: 'abc12345' })
  })).status, 'healthy');

  assert.equal((await probeOwnerHealth({
    installed: true, serviceLoaded: true, launchState: liveState, owner: baseOwner, pidInfo,
    expectedBuildId: 'abc12345',
    fetchImpl: async () => Response.json({ status: 'ok', isOwner: true, pid: 4242, ownerEpoch: 3, buildId: 'old99999' })
  })).status, 'build-mismatch');

  assert.equal((await probeOwnerHealth({
    installed: true, serviceLoaded: true, launchState: liveState, owner: baseOwner, pidInfo: () => ({ startUs: 111111 }),
    fetchImpl: async () => Response.json({ status: 'ok' })
  })).status, 'identity-mismatch');

  assert.equal((await probeOwnerHealth({
    installed: true, serviceLoaded: true, launchState: liveState, owner: baseOwner, pidInfo,
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
  })).status, 'unreachable');

  assert.equal((await probeOwnerHealth({
    installed: true, serviceLoaded: true, launchState: liveState, owner: baseOwner, pidInfo,
    fetchImpl: async () => new Response('not-json', { status: 200 })
  })).status, 'invalid-response');

  assert.equal((await probeOwnerHealth({
    installed: true, serviceLoaded: true, launchState: liveState, owner: baseOwner,
    pidInfo: () => { throw new Error('sysctl failed'); }
  })).status, 'inspection-failed');

  // --doctor --strict exits 0 on sleeping on-demand service, exits 1 when unloaded
  const f = makeFixture(t, { includeDriver: true });
  await f.run('--install', '--service-only');
  const sleepingDoc = await f.run('--doctor', '--strict');
  assert.equal(sleepingDoc.serviceState.status, 'sleeping');
  assert.ok(Array.isArray(sleepingDoc.checks) && sleepingDoc.checks.length > 0);
  assert.equal(sleepingDoc.exitCode, 0);

  f.opt.ctl = () => { throw Error('not loaded'); };
  const unloadedDoc = await f.run('--doctor', '--strict');
  assert.equal(unloadedDoc.serviceState.status, 'unloaded');
  assert.equal(unloadedDoc.exitCode, 1);

  // Required L2 check failure (e.g. peercred ABI mismatch) must fail --doctor --strict even when sleeping
  const f2 = makeFixture(t, { includeDriver: true });
  await f2.run('--install', '--service-only');
  f2.opt.probeAbi = () => 0;
  const badAbiDoc = await f2.run('--doctor', '--strict');
  assert.equal(badAbiDoc.serviceState.status, 'sleeping');
  assert.ok(badAbiDoc.checks.some(c => c.required && c.status === 'fail'));
  assert.equal(badAbiDoc.exitCode, 1);
});

test('S4 P2-08: verify-cua-compat.mjs uses Node 24.0 compatible entrypoint check instead of import.meta.main', () => {
  const src = readFileSync(resolve(ROOT, 'scripts/verify-cua-compat.mjs'), 'utf8');
  assert.equal(src.includes('import.meta.main'), false, 'must not rely on import.meta.main');
  assert.match(src, /resolve\(process\.argv\[1\]\)\s*===\s*fileURLToPath\(import\.meta\.url\)/);
});
