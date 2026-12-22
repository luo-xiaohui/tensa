import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getDataPaths } from '../src/shared/constants.mjs';
import {
  SettingsStore,
  createDefaultSettings,
  resolveGeminiLaunchGuards,
  validateSettings
} from '../src/shared/profiles.mjs';
import {
  CuaGeminiDriver,
  DEFAULT_AI_TZ_FILE,
  DEFAULT_LAUNCHER_APP,
  DEFAULT_TUN_PREFIX,
  checkLauncherPreflight,
  checkLauncherPreflightAsync,
  isValidAppBundlePath,
  probeLauncherGuards
} from '../src/backends/gemini-desktop/cua-driver.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { manage } from '../scripts/universal.mjs';

function makeTmp(t, prefix = 'agy-b1-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Track B1: default empty launchGuards allow direct Gemini.app launch and skip TUN/TZ checks', async t => {
  const defaults = createDefaultSettings();
  assert.deepEqual(defaults.platforms['gemini-desktop'].launchGuards, {
    launcherAppPath: '',
    requireTunPrefix: '',
    timezoneFile: ''
  });
  assert.equal(DEFAULT_LAUNCHER_APP, '/Applications/Gemini.app');
  assert.equal(DEFAULT_TUN_PREFIX, '');
  assert.equal(DEFAULT_AI_TZ_FILE, '');

  const resolved = resolveGeminiLaunchGuards(defaults, { home: '/Users/demo' });
  assert.deepEqual(resolved, {
    launcherAppPath: '/Applications/Gemini.app',
    customLauncher: false,
    requireTunPrefix: '',
    timezoneFile: ''
  });

  const dir = makeTmp(t);
  const appPath = join(dir, 'Gemini.app');
  mkdirSync(appPath);

  let ifconfigCalls = 0;
  const exec = async () => {
    ifconfigCalls += 1;
    return 'inet 10.0.0.2 netmask';
  };

  const syncRes = checkLauncherPreflight({ launcherAppPath: appPath });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.launcherAppPath, appPath);
  assert.equal(syncRes.tz, '');
  assert.equal(syncRes.requireTunPrefix, '');

  const asyncRes = await checkLauncherPreflightAsync({ launcherAppPath: appPath, exec });
  assert.equal(asyncRes.ok, true);
  assert.equal(asyncRes.launcherAppPath, appPath);
  assert.equal(asyncRes.tz, '');
  assert.equal(asyncRes.requireTunPrefix, '');
  assert.equal(ifconfigCalls, 0);

  const probe = await probeLauncherGuards({ launcherAppPath: appPath, exec });
  assert.deepEqual(probe, {
    launcher: { ok: true, launcherAppPath: appPath },
    clashTun: { ok: true, skipped: true },
    aiTz: { ok: true, skipped: true }
  });
  assert.equal(ifconfigCalls, 0);
});

test('Track B1: custom launchGuards enforce launcher, TUN prefix, timezone file, and anti-bypass red line', async t => {
  const dir = makeTmp(t);
  const customApp = join(dir, 'My Gemini.app');
  const tzFile = join(dir, 'ai-tz');
  mkdirSync(customApp);
  writeFileSync(tzFile, 'America/Los_Angeles\n');

  const homeSettings = createDefaultSettings();
  homeSettings.platforms['gemini-desktop'].launchGuards = {
    launcherAppPath: '~/Applications/Custom Launcher.app',
    requireTunPrefix: '198.18.',
    timezoneFile: '~/.config/ai-tz'
  };
  assert.deepEqual(resolveGeminiLaunchGuards(homeSettings, { home: '/Users/alice' }), {
    launcherAppPath: '/Users/alice/Applications/Custom Launcher.app',
    customLauncher: true,
    requireTunPrefix: '198.18.',
    timezoneFile: '/Users/alice/.config/ai-tz'
  });

  const tunUp = async () => 'utun4: flags=8051\n\tinet 198.18.0.1 --> 198.18.0.1 netmask 0xffff0000\n';
  const tunDown = async () => 'en0: flags=8863\n\tinet 192.168.1.10 netmask 0xffffff00\n';

  const ok = await checkLauncherPreflightAsync({
    launcherAppPath: customApp,
    requireTunPrefix: '198.18.',
    timezoneFile: tzFile,
    exec: tunUp
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.launcherAppPath, customApp);
  assert.equal(ok.requireTunPrefix, '198.18.');
  assert.equal(ok.tz, 'America/Los_Angeles');

  const probeOk = await probeLauncherGuards({
    launcherAppPath: customApp,
    requireTunPrefix: '198.18.',
    timezoneFile: tzFile,
    exec: tunUp
  });
  assert.deepEqual(probeOk, {
    launcher: { ok: true, launcherAppPath: customApp },
    clashTun: { ok: true, prefix: '198.18.' },
    aiTz: { ok: true, tz: 'America/Los_Angeles', timezoneFile: tzFile }
  });

  // TUN down
  await assert.rejects(
    checkLauncherPreflightAsync({
      launcherAppPath: customApp,
      requireTunPrefix: '198.18.',
      timezoneFile: tzFile,
      exec: tunDown
    }),
    { code: 'clash-tun-down' }
  );

  // ifconfig execution failure
  await assert.rejects(
    checkLauncherPreflightAsync({
      launcherAppPath: customApp,
      requireTunPrefix: '198.18.',
      timezoneFile: tzFile,
      exec: async () => { throw new Error('ifconfig failed'); }
    }),
    { code: 'clash-tun-check-failed' }
  );

  // Invalid timezone file
  writeFileSync(tzFile, 'Not/A_Real_Zone\n');
  await assert.rejects(
    checkLauncherPreflightAsync({
      launcherAppPath: customApp,
      requireTunPrefix: '198.18.',
      timezoneFile: tzFile,
      exec: tunUp
    }),
    { code: 'ai-tz-invalid' }
  );

  // Missing or invalid launcher path
  await assert.rejects(
    checkLauncherPreflightAsync({ launcherAppPath: join(dir, 'Missing.app'), exec: tunUp }),
    { code: 'launcher-not-found' }
  );
  assert.equal(isValidAppBundlePath('/Applications/Gemini.app'), true);
  assert.equal(isValidAppBundlePath('/Applications/.app'), false);
  assert.equal(isValidAppBundlePath('/Applications/Gemini'), false);
  assert.equal(isValidAppBundlePath('/Applications/../Gemini.app'), false);

  // Red line: configured custom launcher must reject bare /Applications/Gemini.app launch
  let launched = false;
  const driver = new CuaGeminiDriver({
    launcherAppPath: customApp,
    requireTunPrefix: '198.18.',
    timezoneFile: tzFile
  });
  driver.callCua = async () => {
    launched = true;
    return { ok: true };
  };
  await assert.rejects(
    driver._launchAndTrackPluginPid('/Applications/Gemini.app', []),
    /requires configured launcher My Gemini\.app/
  );
  assert.equal(launched, false);
});

test('Track B1: listGeminiPids dynamically matches configured custom launcher process name', async () => {
  const processes = [
    [201, 'Gemini', '/Applications/Gemini.app/Contents/MacOS/Gemini'],
    [202, 'Custom Proxy', '/Users/alice/Applications/Custom Proxy.app/Contents/MacOS/Custom Proxy'],
    [203, 'Example Launcher', '/Users/alice/Applications/Custom Gemini.app/Contents/MacOS/Example Launcher'],
    [204, 'Other', '/Applications/Other.app/Contents/MacOS/Other']
  ];
  const makePgrep = () => async (file, [flag, expression]) => {
    assert.equal(file, '/usr/bin/pgrep');
    const pids = processes
      .filter(([, name, argv]) => spawnSync('/usr/bin/grep', ['-E', expression], {
        input: `${flag === '-f' ? argv : name}\n`
      }).status === 0)
      .map(([pid]) => pid);
    if (!pids.length) throw Object.assign(new Error('No matches'), { code: 1 });
    return `${pids.join('\n')}\n`;
  };

  const defaultDriver = new CuaGeminiDriver({ execPgrep: makePgrep() });
  assert.deepEqual(await defaultDriver.listGeminiPids(), [201]);

  const customDriver = new CuaGeminiDriver({
    launcherAppPath: '/Users/alice/Applications/Custom Proxy.app',
    execPgrep: makePgrep()
  });
  assert.deepEqual(await customDriver.listGeminiPids(), [201, 202]);
});

test('Track B1: validateSettings and SettingsStore validate launchGuards boundaries and legacy migration', t => {
  const validCase = createDefaultSettings();
  validCase.platforms['gemini-desktop'].launchGuards = {
    launcherAppPath: '~/Applications/Gemini Proxy.app',
    requireTunPrefix: '198.18.',
    timezoneFile: '~/.config/ai-tz'
  };
  assert.equal(validateSettings(validCase).ok, true);

  // Omitted launchGuards remains valid
  const omitted = createDefaultSettings();
  delete omitted.platforms['gemini-desktop'].launchGuards;
  assert.equal(validateSettings(omitted).ok, true);

  // Trailing slash on .app and full/partial valid prefixes
  const edgeValid = createDefaultSettings();
  edgeValid.platforms['gemini-desktop'].launchGuards = {
    launcherAppPath: '/Applications/Gemini.app/',
    requireTunPrefix: '10.0.0.',
    timezoneFile: '/tmp/ai-tz'
  };
  assert.equal(validateSettings(edgeValid).ok, true);

  const invalidPatches = [
    null,
    [],
    'not-an-object',
    { unknownKey: 'x' },
    { launcherAppPath: '/Applications/../tmp/Gemini.app' },
    { launcherAppPath: 'Applications/Gemini.app' },
    { launcherAppPath: '/Applications/Gemini' },
    { launcherAppPath: '/Applications/.app' },
    { launcherAppPath: '/Applications/Gemini`id`.app' },
    { launcherAppPath: '/Applications/Gemini\x00.app' },
    { requireTunPrefix: '999.1.' },
    { requireTunPrefix: '198.18.256.' },
    { requireTunPrefix: '198' },
    { requireTunPrefix: 'abc.def.' },
    { requireTunPrefix: '1.2.3.4.5' },
    { timezoneFile: '~/../etc/passwd' },
    { timezoneFile: 'relative/ai-tz' },
    { timezoneFile: '/tmp/ai-tz\n' },
    { timezoneFile: '/tmp/ai-tz`whoami`' }
  ];
  for (const bad of invalidPatches) {
    const candidate = createDefaultSettings();
    candidate.platforms['gemini-desktop'].launchGuards = bad;
    const res = validateSettings(candidate);
    assert.equal(res.ok, false, `Expected invalid launchGuards to fail: ${JSON.stringify(bad)}`);
  }

  // Legacy settings.json without launchGuards loads cleanly and fills defaults
  const dir = makeTmp(t);
  const settingsPath = join(dir, 'settings.json');
  const legacy = createDefaultSettings();
  delete legacy.platforms['gemini-desktop'].launchGuards;
  writeFileSync(settingsPath, JSON.stringify(legacy, null, 2));

  const store = new SettingsStore(settingsPath);
  assert.equal(store.tamperedAlert, null);
  assert.deepEqual(store.get().platforms['gemini-desktop'].launchGuards, {
    launcherAppPath: '',
    requireTunPrefix: '',
    timezoneFile: ''
  });

  // Partial patch merges into launchGuards without clobbering other fields
  const v2 = store.update({
    platforms: { 'gemini-desktop': { launchGuards: { requireTunPrefix: '198.18.' } } }
  }, store.get().version);
  assert.deepEqual(v2.platforms['gemini-desktop'].launchGuards, {
    launcherAppPath: '',
    requireTunPrefix: '198.18.',
    timezoneFile: ''
  });

  const v3 = store.update({
    platforms: { 'gemini-desktop': { launchGuards: { timezoneFile: '~/.config/ai-tz' } } }
  }, v2.version);
  assert.deepEqual(v3.platforms['gemini-desktop'].launchGuards, {
    launcherAppPath: '',
    requireTunPrefix: '198.18.',
    timezoneFile: '~/.config/ai-tz'
  });

  // Unknown key in partial patch is rejected
  assert.throws(() => store.update({
    platforms: { 'gemini-desktop': { launchGuards: { extra: 'nope' } } }
  }, v3.version), { code: 'invalid-settings' });
});

test('Track B1: onSettingsUpdated hot-reloads launchGuards and invalidates preflight and probe caches', async t => {
  const dir = makeTmp(t);
  const appA = join(dir, 'Gemini.app');
  const appB = join(dir, 'Custom Gemini.app');
  const tzFile = join(dir, 'ai-tz');
  mkdirSync(appA);
  mkdirSync(appB);
  writeFileSync(tzFile, 'UTC\n');

  const preflightCalls = [];
  const driver = new CuaGeminiDriver({
    launcherAppPath: appA,
    checkPreflight: async opts => {
      preflightCalls.push({ ...opts });
      return { ok: true, launcherAppPath: opts.launcherAppPath, tz: '', requireTunPrefix: opts.requireTunPrefix, checkedAt: Date.now() };
    }
  });

  let adminProbes = 0;
  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(dir),
    driver,
    nativeDriver: { isNativeAvailable: () => true },
    adminClient: { async health() { adminProbes += 1; return { ok: true }; } },
    probeServices: {
      desktopVersion: async () => '1.0',
      cuaInstalled: () => true,
      probeCuaDaemon: async () => ({ windows: [] }),
      verifyHelper: () => ({ ok: true }),
      runProbe: async () => ({ ok: true, axTrusted: true, appRunning: false })
    }
  });

  const s1 = createDefaultSettings();
  s1.platforms['gemini-desktop'].launchGuards = {
    launcherAppPath: appA,
    requireTunPrefix: '',
    timezoneFile: ''
  };
  backend.onSettingsUpdated(s1);

  await driver.ensureIpPreflight();
  assert.equal(preflightCalls.length, 1);
  assert.ok(driver.lastPreflight);

  const probe1 = await backend.probe(s1);
  assert.equal(adminProbes, 1);
  assert.deepEqual(probe1.checks.launcher, { ok: true, launcherAppPath: appA });
  assert.deepEqual(probe1.checks.clashTun, { ok: true, skipped: true });
  assert.deepEqual(probe1.checks.aiTz, { ok: true, skipped: true });

  // Unchanged launchGuards keep caches warm
  backend.onSettingsUpdated(structuredClone(s1));
  assert.ok(driver.lastPreflight);
  await backend.probe(s1);
  assert.equal(adminProbes, 1);

  // Changing launchGuards invalidates both lastPreflight and cachedProbe immediately
  const s2 = createDefaultSettings();
  s2.platforms['gemini-desktop'].launchGuards = {
    launcherAppPath: appB,
    requireTunPrefix: '',
    timezoneFile: tzFile
  };
  backend.onSettingsUpdated(s2);
  assert.equal(driver.lastPreflight, null);
  assert.equal(driver.launcherAppPath, appB);
  assert.equal(driver.timezoneFile, tzFile);

  await driver.ensureIpPreflight();
  assert.equal(preflightCalls.length, 2);
  assert.equal(preflightCalls[1].launcherAppPath, appB);
  assert.equal(preflightCalls[1].timezoneFile, tzFile);

  const probe2 = await backend.probe(s2);
  assert.equal(adminProbes, 2);
  assert.deepEqual(probe2.checks.launcher, { ok: true, launcherAppPath: appB });
  assert.deepEqual(probe2.checks.aiTz, { ok: true, tz: 'UTC', timezoneFile: tzFile });
});

test('Track B1: universal.mjs removes hardcoded custom launcher scan and reports configured custom geminiLauncher', async t => {
  const dir = makeTmp(t);
  const home = join(dir, 'home');
  const dataRoot = join(dir, 'data');
  const paths = getDataPaths(dataRoot);
  mkdirSync(join(home, 'Applications', 'Custom Launchers', 'Custom Gemini.app'), { recursive: true });
  mkdirSync(join(home, 'Applications', 'Custom Gemini.app'), { recursive: true });
  mkdirSync(paths.stateDir, { recursive: true });

  const ctl = () => { throw new Error('not loaded'); };
  const dryWithoutCustom = await manage(['--dry-run'], { home, paths, ctl });
  assert.equal(Object.hasOwn(dryWithoutCustom.paths, 'Example Launcher'), false);
  assert.equal(Object.hasOwn(dryWithoutCustom.paths, 'geminiLauncher'), false);

  const settings = createDefaultSettings();
  settings.platforms['gemini-desktop'].launchGuards.launcherAppPath = '~/Applications/Custom Gemini.app';
  writeFileSync(paths.settingsJson, JSON.stringify(settings, null, 2));

  const dryWithCustom = await manage(['--dry-run'], { home, paths, ctl });
  assert.equal(Object.hasOwn(dryWithCustom.paths, 'Example Launcher'), false);
  assert.equal(dryWithCustom.paths.geminiLauncher, join(home, 'Applications', 'Custom Gemini.app'));

  // Non-existent configured custom launcher is not reported in paths.geminiLauncher
  settings.platforms['gemini-desktop'].launchGuards.launcherAppPath = '~/Applications/Does Not Exist.app';
  writeFileSync(paths.settingsJson, JSON.stringify(settings, null, 2));
  const dryMissingCustom = await manage(['--dry-run'], { home, paths, ctl });
  assert.equal(Object.hasOwn(dryMissingCustom.paths, 'geminiLauncher'), false);
});
