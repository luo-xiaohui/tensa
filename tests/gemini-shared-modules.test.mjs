import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import * as native from '../src/backends/gemini-desktop/native-driver.mjs';

const root = new URL('../src/backends/gemini-desktop/', import.meta.url);
const exportsByModule = {
  'desktop-async': 'sleepAbortable terminateChildOnAbort waitUntil',
  'desktop-preflight': `
    DEFAULT_AI_TZ_FILE DEFAULT_LAUNCHER_APP DEFAULT_TUN_PREFIX GEMINI_APP_PATH GEMINI_INFO_PLIST
    MODEL_LABELS PREFLIGHT_TTL_MS assertClashTunUp checkLauncherPreflight checkLauncherPreflightAsync
    execFileText isTunHeaderUpAndRunning isValidAppBundlePath normalizeTz probeLauncherGuards
    readGeminiAppVersion readGeminiAppVersionAsync readRunningGeminiVersion readTimezoneFileAsync
    readTimezoneFileSync resolveModelUiLabel runningAppVersion verifyZoneinfoAsync verifyZoneinfoSync`,
  'ax-parsers': `
    APPROVAL_CONTROL INACTIVE_LINE NON_MAIN_TITLES RETRY_BUTTON STOP_CONTROL countAttachmentMarkers
    detectSpellCheckerDeadlock hasStrayAttachment notOnChatPageError parseBackupQuestion
    parseConversationState parseFolderDialog parseGeminiUsageLimits parseSidebar pickNewConversation pickTaggedSelectedConversation
    requiredVisionError resolveNewConversation stripGeminiWindowPrefix verifyPaneSubmission`,
  'desktop-recovery': `
    DEADLOCK_RECOVERY_COOLDOWN_MS DEFAULT_MAX_DEADLOCK_RECOVERIES recoveryLauncher
    confirmPersistentDeadlockAsync findGeminiAppPidsAsync launchAndTrackPluginPid launchAppBundle
    listGeminiPids pgrepGeminiPids recoverDeadlockedGemini sampleSpellCheckerDeadlock trackLaunchPids`,
  'vision-ui': 'detachLease folderControls verifyFolderBinding'
};

for (const [name, keys] of Object.entries(exportsByModule)) {
  test(name + ' exposes only the shared API', async () => {
    assert.deepEqual(Object.keys(await import(new URL(name + '.mjs', root))), keys.trim().split(/\s+/).sort());
  });
}

test('Gemini Desktop contains no external driver, contract probe or legacy imports', () => {
  const files = readdirSync(root, {recursive: true}).filter(name => name.endsWith('.mjs'));
  assert.deepEqual(files.filter(name => /(^|\/)cua-/.test(name)), []);
  assert.equal(existsSync(new URL('../scripts/verify-cua-compat.mjs', import.meta.url)), false);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  assert.equal(Object.hasOwn(pkg.scripts, 'verify:cua'), false);
  for (const file of files) {
    assert.doesNotMatch(readFileSync(new URL(file, root), 'utf8'), /['"`]\.\/cua-/, file);
  }
  for (const key of ['createHybridDriver', 'isFallbackSafe']) assert.equal(Object.hasOwn(native, key), false);
  assert.equal(typeof native.isZeroMutationFailure, 'function');
});

test('both injection forms work and nativeDriver takes precedence', async () => {
  const driver = { spaceStatus: async () => ({ok:true, state:'isolated-space'}) };
  const nativeDriver = { spaceStatus: async () => ({ok:true, state:'shared-space'}) };
  for (const options of [{driver}, {nativeDriver}, {driver, nativeDriver}]) {
    const backend = createGeminiDesktopBackend(options);
    assert.equal((await backend.spaceStatus()).state, options.nativeDriver ? 'shared-space' : 'isolated-space');
  }
});

// Start with a fresh module graph so even import-time home/path lookups see the isolated installation.
for (const installed of [false, true]) {
  test('native probe, legacy settings and install checks ignore ' + (installed ? 'a failing external binary' : 'a missing external binary'), t => {
    const home = mkdtempSync(join(tmpdir(), 'native-only-'));
    t.after(() => rmSync(home, {recursive:true, force:true}));
    const bin = join(home, '.local', 'bin');
    const marker = join(home, 'invocations');
    mkdirSync(bin, {recursive:true});
    if (installed) writeFileSync(join(bin, 'cua-driver'), '#!/bin/sh\necho invoked >> "$HOME/invocations"\nexit 79\n', {mode:0o700});
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import {writeFileSync} from 'node:fs';
      import {join} from 'node:path';
      import {SettingsStore, createDefaultSettings} from './src/shared/profiles.mjs';
      import {resolveBuildRequirements, verifyLayer3GeminiDriver} from './scripts/install-policy.mjs';
      import {createGeminiDesktopBackend} from './src/backends/gemini-desktop/index.mjs';
      const home = process.env.HOME;
      const path = join(home, 'settings.json');
      let helper = true, trusted = true, probes = 0;
      const backend = createGeminiDesktopBackend({
        adminClient: {health: async () => ({ok:true})},
        probeServices: {
          desktopVersion: async () => '1.0', verifyHelper: () => ({ok:helper, reason:helper ? undefined : 'missing'}),
          runProbe: async (binary, cmd) => {
            assert.equal(cmd, 'probe');
            probes++;
            return {ok:true, axTrusted:trusted, appRunning:true, windowReachable:true, observerCapable:true};
          }
        }
      });
      for (const value of ['native','auto','cua']) {
        const raw = createDefaultSettings();
        raw.platforms['gemini-desktop'].desktopDriver = value;
        writeFileSync(path, JSON.stringify(raw));
        const settings = new SettingsStore(path).get();
        assert.equal(settings.platforms['gemini-desktop'].desktopDriver, 'native');
        for (const input of [raw, settings]) {
          const probe = await backend.probe(input, {forceRefresh:true});
          assert.equal(probe.available, true);
          assert.equal(probe.configuredDriver, 'native');
          assert.equal(probe.activeDriver, 'native');
          assert.deepEqual(probe.driverRouting, {read:'native',stop:'native',write:'native',writeText:'native',writeMedia:'native',fallback:null});
          assert.equal(probe.capabilityDetails.navigateOffscreen, true);
          assert.equal(probe.capabilityDetails.observer, true);
          assert.doesNotMatch(JSON.stringify(probe), /cua/i);
          for (const required of [false, true]) {
            const req = resolveBuildRequirements({settings:input, platform:'darwin', geminiHost:required});
            assert.equal(req.l3, required);
            const verdict = verifyLayer3GeminiDriver({pluginRoot:home, platform:'darwin', required:req.l3});
            assert.equal(verdict.ok, !required);
            assert.equal(verdict.nativeHelper.ok, false);
          }
        }
      }
      assert.equal(probes, 6);
      const legacy = createDefaultSettings();
      legacy.platforms['gemini-desktop'].desktopDriver = 'cua';
      trusted = false;
      const denied = await backend.probe(legacy, {forceRefresh:true});
      assert.equal(denied.available, false);
      assert.equal(probes, 7);
      helper = false;
      const missing = await backend.probe(legacy, {forceRefresh:true});
      assert.equal(missing.available, false);
      assert.equal(probes, 7, 'missing helper must prevent AX probing');
      for (const result of [denied, missing]) {
        assert.equal(result.configuredDriver, 'native');
        assert.equal(result.driverRouting.fallback, null);
        assert.doesNotMatch(JSON.stringify(result), /cua/i);
      }
    `], {cwd:fileURLToPath(new URL('../', import.meta.url)), encoding:'utf8', timeout:15000,
      env:{...process.env, HOME:home, PATH:bin + ':/usr/bin:/bin', TENSA_DATA_DIR:join(home, 'data')}});
    assert.equal(existsSync(marker), false, 'the external binary must never be invoked');
    assert.equal(result.status, 0, result.error?.message || result.stderr);
  });
}
