import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import { geminiChecks } from '../src/ui/shared/diagnostics-model.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { buildGeminiDiagnostics, createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { geminiPanelHealth } from '../src/ui/web/navigation.mjs';
import { createMiniReact, createStore, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function makeLegacyFiveChecks() {
  return {
    clashTun: { ok: true },
    aiTz: { ok: true, tz: 'America/Los_Angeles' },
    launcher: { ok: true },
    nativeBinary: { ok: true },
    accessibility: { ok: true, axTrusted: true }
  };
}

test('geminiChecks: preserves 5-item denominator for launch guards', () => {
  const res = geminiChecks({ checks: makeLegacyFiveChecks() });
  assert.equal(res.items.length, 5);
  assert.equal(res.passed, 5);
  assert.equal(res.open, false);

  const failed = geminiChecks({
    checks: { ...makeLegacyFiveChecks(), accessibility: { ok: true, axTrusted: false } }
  });
  assert.equal(failed.items.length, 5);
  assert.equal(failed.passed, 4);
  assert.equal(failed.open, true);
});

test('component and AX failures provide actionable diagnostics', () => {
  for (const [key, failure, message] of [
    ['nativeBinary', {ok:false, reason:'source-mismatch'}, /修复原生桌面辅助组件/],
    ['accessibility', {ok:true, axTrusted:false}, /授予辅助功能权限/]
  ]) {
    const probe = {available:false,error:'Native 探测失败',checks:{...makeLegacyFiveChecks(),[key]:failure}};
    const view = geminiChecks(probe);
    assert.equal(view.passed,4);
    assert.equal(view.open,true);
    const check = view.items.find(c=>c.key===key);
    assert.equal(check.tone,'danger');
    assert.ok(check.hint);
    const diag = buildGeminiDiagnostics({policy:{desktopDriver:'native'},probe});
    assert.equal(diag.detail,probe.error);
    assert.match(diag.chips.find(c=>c.key==='driver').label,message);
  }
});

test('backend outages, missing evidence and AX timeouts are distinct from driver failures', () => {
  const chip = probe => buildGeminiDiagnostics({ probe }).chips.find(c => c.key === 'driver');
  for (const error of ['mac-agent-host unavailable', 'Gemini.app not installed']) {
    const probe = { available: false, error, checks: makeLegacyFiveChecks() };
    assert.equal(chip(probe).tone, 'ok');
    assert.equal(buildGeminiDiagnostics({ probe }).detail, error);
  }
  assert.equal(chip({ available: false }).tone, 'muted');
  for (const accessibility of [{ ok: false, timedOut: true }, { ok: true, axTrusted: true, windowTimedOut: true }]) {
    const driver = chip({ available: true, checks: { ...makeLegacyFiveChecks(), accessibility } });
    assert.equal(driver.tone, 'muted');
    assert.match(driver.label, /超时.*待确认/);
  }
});

test('backends settings expose Gemini controls without a desktop driver selector', t => {
  const previous = settingsPage.id;
  t.after(() => settingsPage.open(previous));
  settingsPage.open('backends');
  const { R, expand } = createMiniReact();
  const { store } = createStore();
  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store });
  const card = findByTestId(expand(R.createElement(SettingsView, {})), 'agysub-backend-card-gemini-desktop');
  assert.ok(findByTestId(card, 'agysub-gemini-auto-images'));
  assert.equal(findByTestId(card, 'agysub-gemini-desktop-driver'), null);
  assert.equal(findAll(card, n => n.type === 'select' &&
    (n.props?.name === 'desktopDriver' || /原生驱动|屏幕辅助模式/.test(textOf(n)))).length, 0);
});

test('native diagnostics preserve delivery metrics', () => {
  const withSummary = buildGeminiDiagnostics({
    policy: { desktopDriver: 'auto' },
    probe: {
      available: true,
      lastMetrics: { startupMs: 1200 },
      checks: {
        ...makeLegacyFiveChecks(),
      }
    }
  });
  assert.match(withSummary.detail, /上次投递 1\.2 秒/);
});

test('SettingsView renders dynamic health checks, AX warning and app version', t => {
  const originalDoc = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  t.after(() => { globalThis.document = originalDoc; });

  const { R, expand, flushEffects } = createMiniReact();
  const { store } = createStore();
  store.state.status = { buildDrift: false, storage: { dbBytes: 100 } };
  Object.assign(store.state.probes['gemini-desktop'], {
    available: true,
    version: 'built-in (Gemini 1.159.4)',
    activeDriver: 'native',
    checks: {
      ...makeLegacyFiveChecks(),
      accessibility: {ok:true,axTrusted:false}
    }
  });

  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store });
  const tree = expand(R.createElement(SettingsView, {}));
  flushEffects();

  const checksNode = findByTestId(tree, 'agysub-gemini-checks');
  const checksText = textOf(checksNode);
  assert.match(checksText, /Gemini 深度自检 · 4\/5 通过/);
  assert.match(checksText,/辅助功能权限/);
  assert.ok(!checksText.includes('⚠'), 'must not use bare "⚠"');

  const healthCard = findByTestId(tree, 'agysub-health-gemini-desktop');
  assert.match(textOf(healthCard), /built-in \(Gemini 1\.159\.4\)/);
});

test('panel health shows the probe failure reason', () => {
  assert.deepEqual(geminiPanelHealth({available:true}), {ready:true,text:'就绪'});
  assert.deepEqual(geminiPanelHealth({available:false,error:'权限未授予'}), {ready:false,text:'不可用 · 权限未授予'});
  assert.deepEqual(
    geminiPanelHealth({ available: false }),
    { ready: false, text: '不可用' }
  );
});

test('Static UI redline assertions for modified Track A2a files', () => {
  const files = [
    'src/ui/shared/diagnostics-model.mjs',
    'src/ui/native/components/settings-view.mjs',
    'src/ui/web/navigation.mjs'
  ];
  for (const rel of files) {
    const src = readFileSync(join(ROOT, rel), 'utf8');
    assert.ok(!/\binnerHTML\b/.test(src), `${rel} must not use innerHTML`);
    assert.ok(!/\bdangerouslySetInnerHTML\b/.test(src), `${rel} must not use dangerouslySetInnerHTML`);
    assert.ok(!/\bwindow\.confirm\b/.test(src), `${rel} must not use window.confirm`);
    assert.ok(!/backdrop-filter/.test(src), `${rel} must not use backdrop-filter`);
    assert.ok(!/['"]node:/.test(src), `${rel} must not import node:*`);
    assert.ok(!src.includes('⚠'), `${rel} must not use "⚠"`);
  }
});
