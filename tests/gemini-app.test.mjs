import test from 'node:test';
import assert from 'node:assert/strict';
import { findGeminiApp, GEMINI_APP_PATH } from '../src/shared/gemini-app.mjs';
import { launchAndTrackPluginPid } from '../src/backends/gemini-desktop/desktop-recovery.mjs';

test('Gemini is found for everyone or only for this user', () => {
  const own = '/Users/me/Applications/Gemini.app', shared = '/Applications/Gemini.app';
  const find = installed => findGeminiApp({ home: '/Users/me', exists: path => installed.includes(path) });
  assert.equal(find([own]), own);
  assert.equal(find([own, shared]), shared);
  assert.equal(find([]), shared);
});

test('without a launcher Gemini is reopened directly, and a launcher is never passed over', async () => {
  const opened = [];
  const driver = launcherAppPath => ({
    launcherAppPath, pidPollIntervalMs: 1, pidPollTimeoutMs: 5, now: Date.now, sleep: async () => {}, pluginLaunchedPids: new Map(),
    launchAppBundle: async path => { opened.push(path); return { ok: true }; },
    _findGeminiAppPidsAsync: async () => [], _trackLaunchPids: async () => {}
  });
  await launchAndTrackPluginPid(driver(GEMINI_APP_PATH), GEMINI_APP_PATH, []);
  assert.deepEqual(opened, [GEMINI_APP_PATH]);
  const launcher = '/Applications/My Gemini.app';
  await assert.rejects(launchAndTrackPluginPid(driver(launcher), GEMINI_APP_PATH, []), /requires configured launcher/);
  await launchAndTrackPluginPid(driver(launcher), launcher, []);
  assert.deepEqual(opened, [GEMINI_APP_PATH, launcher]);
});
