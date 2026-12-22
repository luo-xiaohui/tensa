import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { geminiChecks } from '../src/ui/shared/diagnostics-model.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { buildGeminiDiagnostics, createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { geminiPanelHealth } from '../src/ui/web/navigation.mjs';
import { createMiniReact, createStore, findByTestId, textOf } from './gemini-settings-harness.mjs';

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

function makeCuaCompat(overrides = {}) {
  return {
    schemaVersion: 1,
    ok: true,
    state: 'ok',
    version: '0.77.0',
    daemonVersion: '0.77.0',
    versionMismatch: false,
    daemon: 'running',
    accessibility: 'pass',
    axCapability: 'pass',
    windowServer: 'pass',
    smoke: 'pass',
    deprecatedTools: [],
    capabilities: { read: true, textNew: true, textReply: true, images: true, launch: true, cursor: true },
    errors: [],
    warnings: [],
    checkedAt: 1700000000000,
    ...overrides
  };
}

test('geminiChecks: preserves 5-item denominator for legacy fixtures without cuaCompat/cuaDaemon', () => {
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

test('geminiChecks: appends 6th CUA driver check for cuaCompat (ok, versionMismatch, deprecatedTools, failures) and cuaDaemon fallback', () => {
  // 1. Healthy cuaCompat
  const healthy = geminiChecks({
    checks: { ...makeLegacyFiveChecks(), cuaCompat: makeCuaCompat() }
  });
  assert.equal(healthy.items.length, 6);
  assert.equal(healthy.passed, 6);
  assert.equal(healthy.open, false);
  assert.deepEqual(
    { key: healthy.items[5].key, label: healthy.items[5].label, ok: healthy.items[5].ok, detail: healthy.items[5].detail },
    { key: 'cuaDriver', label: 'CUA 驱动', ok: true, detail: 'v0.77.0' }
  );

  // 2. Non-blocking versionMismatch + deprecatedTools
  const mismatched = geminiChecks({
    checks: {
      ...makeLegacyFiveChecks(),
      cuaCompat: makeCuaCompat({
        version: '0.77.0',
        daemonVersion: '0.76.0',
        versionMismatch: true,
        deprecatedTools: ['old_tool', 'legacy_click']
      })
    }
  });
  assert.equal(mismatched.items.length, 6);
  assert.equal(mismatched.passed, 6);
  assert.equal(mismatched.items[5].ok, true);
  assert.match(mismatched.items[5].detail, /v0\.77\.0/);
  assert.match(mismatched.items[5].detail, /守护进程 v0\.76\.0 不一致/);
  assert.match(mismatched.items[5].detail, /已弃用：old_tool, legacy_click/);

  // 3. AX permission failure
  const axFail = geminiChecks({
    checks: {
      ...makeLegacyFiveChecks(),
      cuaCompat: makeCuaCompat({ ok: false, state: 'unavailable', accessibility: 'fail', errors: [] })
    }
  });
  assert.equal(axFail.passed, 5);
  assert.equal(axFail.open, true);
  assert.equal(axFail.items[5].ok, false);
  assert.equal(axFail.items[5].detail, '缺少辅助功能权限');

  // 4. Incompatible contract
  const incompat = geminiChecks({
    checks: {
      ...makeLegacyFiveChecks(),
      cuaCompat: makeCuaCompat({ ok: false, state: 'incompatible', errors: [] })
    }
  });
  assert.equal(incompat.items[5].ok, false);
  assert.equal(incompat.items[5].detail, '接口契约不兼容');

  // 5. Daemon offline
  const offline = geminiChecks({
    checks: {
      ...makeLegacyFiveChecks(),
      cuaCompat: makeCuaCompat({ ok: false, state: 'unavailable', daemon: 'offline', errors: [] })
    }
  });
  assert.equal(offline.items[5].ok, false);
  assert.equal(offline.items[5].detail, '守护进程未运行');

  // 6. Explicit errors[0] takes precedence
  const withErr = geminiChecks({
    checks: {
      ...makeLegacyFiveChecks(),
      cuaCompat: makeCuaCompat({ ok: false, daemon: 'offline', errors: ['schema mismatch on tool X'] })
    }
  });
  assert.equal(withErr.items[5].ok, false);
  assert.equal(withErr.items[5].detail, 'schema mismatch on tool X');

  // 7. Legacy cuaDaemon fallback when cuaCompat is absent
  const daemonFallbackOk = geminiChecks({
    checks: { ...makeLegacyFiveChecks(), cuaDaemon: { ok: true } }
  });
  assert.equal(daemonFallbackOk.items.length, 6);
  assert.equal(daemonFallbackOk.items[5].ok, true);
  assert.equal(daemonFallbackOk.items[5].detail, '通过');

  const daemonFallbackFail = geminiChecks({
    checks: { ...makeLegacyFiveChecks(), cuaDaemon: { ok: false, error: 'socket refused' } }
  });
  assert.equal(daemonFallbackFail.items[5].ok, false);
  assert.equal(daemonFallbackFail.items[5].detail, 'socket refused');
});

test('buildGeminiDiagnostics: manual Native switch guidance and non-blocking CUA notices', () => {
  // Manual Native fallback guidance when CUA unavailable but Native binary + AX trusted
  const guided = buildGeminiDiagnostics({
    policy: { desktopDriver: 'auto' },
    probe: {
      available: false,
      error: 'CUA 守护进程未运行',
      checks: {
        ...makeLegacyFiveChecks(),
        cuaCompat: makeCuaCompat({ ok: false, daemon: 'offline', state: 'unavailable' })
      }
    }
  });
  assert.equal(guided.detail, 'CUA 守护进程未运行；可将桌面驱动切至 Native 以继续运行');

  // Do NOT append guidance if user already chose native driver
  const alreadyNative = buildGeminiDiagnostics({
    policy: { desktopDriver: 'native' },
    probe: {
      available: false,
      error: 'Native 探测失败',
      checks: {
        ...makeLegacyFiveChecks(),
        cuaCompat: makeCuaCompat({ ok: false, daemon: 'offline', state: 'unavailable' })
      }
    }
  });
  assert.equal(alreadyNative.detail, 'Native 探测失败');

  // Do NOT append guidance if Native binary or AX is not ready
  const noNativeBin = buildGeminiDiagnostics({
    policy: { desktopDriver: 'cua' },
    probe: {
      available: false,
      error: 'CUA 异常',
      checks: {
        ...makeLegacyFiveChecks(),
        nativeBinary: { ok: false },
        cuaCompat: makeCuaCompat({ ok: false, daemon: 'offline', state: 'unavailable' })
      }
    }
  });
  assert.equal(noNativeBin.detail, 'CUA 异常');

  // Non-blocking notice when available + no error + empty summary
  const mismatchNotice = buildGeminiDiagnostics({
    policy: { desktopDriver: 'auto' },
    probe: {
      available: true,
      checks: {
        ...makeLegacyFiveChecks(),
        cuaCompat: makeCuaCompat({ versionMismatch: true, daemonVersion: '0.76.0' })
      }
    }
  });
  assert.match(mismatchNotice.detail, /cua-driver CLI 与守护进程版本不一致/);

  const deprecatedNotice = buildGeminiDiagnostics({
    policy: { desktopDriver: 'auto' },
    probe: {
      available: true,
      checks: {
        ...makeLegacyFiveChecks(),
        cuaCompat: makeCuaCompat({ deprecatedTools: ['old_tool'] })
      }
    }
  });
  assert.match(deprecatedNotice.detail, /检测到已弃用 CUA 工具：old_tool/);

  // Existing metrics summary is preserved without being overwritten
  const withSummary = buildGeminiDiagnostics({
    policy: { desktopDriver: 'auto' },
    probe: {
      available: true,
      lastMetrics: { startupMs: 1200 },
      checks: {
        ...makeLegacyFiveChecks(),
        cuaCompat: makeCuaCompat({ versionMismatch: true })
      }
    }
  });
  assert.match(withSummary.detail, /上次投递 1\.2 秒/);
});

test('SettingsView renders dynamic /6 denominator, single "!" without "⚠", and health card CUA version info', t => {
  const originalDoc = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  t.after(() => { globalThis.document = originalDoc; });

  const { R, expand, flushEffects } = createMiniReact();
  const { store } = createStore();
  store.state.status = { buildDrift: false, storage: { dbBytes: 100 } };
  Object.assign(store.state.probes['gemini-desktop'], {
    available: true,
    version: 'built-in (Gemini 1.159.4)',
    activeDriver: 'hybrid',
    checks: {
      ...makeLegacyFiveChecks(),
      cuaOptional: { active: true },
      cuaCompat: makeCuaCompat({ ok: false, daemon: 'offline', state: 'unavailable', version: '0.77.0' })
    }
  });

  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store });
  const tree = expand(R.createElement(SettingsView, {}));
  flushEffects();

  const checksNode = findByTestId(tree, 'agysub-gemini-checks');
  const checksText = textOf(checksNode);
  assert.match(checksText, /Gemini 深度自检 · 5\/6 通过/);
  assert.match(checksText, /CUA 驱动.*守护进程未运行/);
  assert.ok(!checksText.includes('⚠'), 'must not use bare "⚠"');

  const healthCard = findByTestId(tree, 'agysub-health-gemini-desktop');
  assert.match(textOf(healthCard), /built-in \(Gemini 1\.159\.4\) · cua v0\.77\.0/);
});

test('PanelSettings geminiPanelHealth renders concise "! 不可用" with short reason on CUA failure', () => {
  assert.deepEqual(geminiPanelHealth({ available: true, cuaCompat: makeCuaCompat() }), { ready: true, text: '就绪' });
  assert.deepEqual(
    geminiPanelHealth({
      available: false,
      cuaCompat: makeCuaCompat({ ok: false, state: 'incompatible', errors: [] })
    }),
    { ready: false, text: '不可用 · 接口契约不兼容' }
  );
  assert.deepEqual(
    geminiPanelHealth({
      available: false,
      cuaCompat: makeCuaCompat({ ok: false, daemon: 'offline', state: 'unavailable', errors: [] })
    }),
    { ready: false, text: '不可用 · 守护进程未运行' }
  );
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
