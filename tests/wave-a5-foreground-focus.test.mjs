import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { DEFAULT_NATIVE_HELPER } from '../src/backends/gemini-desktop/native-helper.mjs';
import { createMediaTxState, absorbTxState } from '../src/backends/gemini-desktop/native-media.mjs';
import { pickNativeMeta } from '../src/backends/gemini-desktop/native-driver.mjs';

test('a5: JS media state preserves null/unmeasured folderForegroundMs without fabricating 0', () => {
  const tx = createMediaTxState();
  assert.equal(tx.folderForegroundMs, null);
  absorbTxState(tx, { folderForegroundMs: null, folderMeasurementAvailable: false });
  assert.equal(tx.folderForegroundMs, null, 'null unmeasured must not turn into 0');
  absorbTxState(tx, { folderForegroundMs: 412, folderMeasurementAvailable: true });
  assert.equal(tx.folderForegroundMs, 412);

  const unmeasured = pickNativeMeta({ folderForegroundMs: null, folderMeasurementAvailable: false });
  assert.notEqual(unmeasured.folderForegroundMs, 0);
  assert.equal(unmeasured.folderMeasurementAvailable, false);
  const measured = pickNativeMeta({ folderForegroundMs: 388, folderMeasurementAvailable: true, folderMenuOpenMs: 120 });
  assert.equal(measured.folderForegroundMs, 388);
  assert.equal(measured.folderMenuOpenMs, 120);
});

test('a5+a2: Swift native helper --self-test verifies A2 session-state & A5 monotonic/focus/timeout guards', { skip: process.platform !== 'darwin' || !existsSync(DEFAULT_NATIVE_HELPER) }, () => {
  const raw = execFileSync(DEFAULT_NATIVE_HELPER, ['--self-test'], { encoding: 'utf8', timeout: 15_000 });
  const parsed = JSON.parse(raw.trim().split('\n').at(-1));
  assert.equal(parsed.ok, true, `Swift self-test failed: ${JSON.stringify(parsed.failures)}`);
  assert.ok(Array.isArray(parsed.waveAChecks), 'Swift --self-test must report Wave A check names');
  for (const required of [
    'a2-session-state-eval', 'a2-send-session-gate', 'a2-draft-rollback-session-gate', 'a2-assertion-release-once',
    'a2-display-list-error', 'a5-menu-input-isolation',
    'a5-folder-fg-all-nil', 'a5-folder-fg-all-false', 'a5-folder-fg-gap',
    'a5-focus-menu-input', 'a5-focus-same-app-switch', 'a5-focus-third-app',
    'a5-focus-during-raise', 'a5-focus-active-gemini', 'a5-focus-switch-gemini',
    'a5-focus-missing-start', 'a5-focus-stale-window', 'a5-focus-already-front',
    'a5-focus-menu-open', 'a5-focus-paste', 'a5-focus-normal',
    'a5-focus-active-focused', 'b4-space-budget', 'b4-initializing', 'a5-focus-cross-space', 'a5-focus-cross-space-input', 'a5-focus-cross-space-other',
    'a5-focus-cross-space-paste', 'a5-focus-cross-space-open',
    'b4-dedup', 'b4-unreachable', 'b4-dialog', 'b4-state', 'b4-return',
    'b4-idempotent', 'b4-isolate-once', 'b4-recall-once',
    'a5-folder-fg-unmeasured-nil',
    'a5-folder-fg-sampler-barrier',
    'a5-focus-restore-matrix',
    'a5-session-before-menu-open', 'a5-session-before-folder-press',
    'a5-menu-timeout-isolation'
  ]) {
    assert.ok(parsed.waveAChecks.includes(required), `missing Wave A Swift self-test check: ${required}`);
  }
});
