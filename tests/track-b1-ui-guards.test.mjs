import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { appBaseName, geminiChecks } from '../src/ui/shared/diagnostics-model.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createSettingsView, normalizeLaunchGuards } from '../src/ui/native/components/settings-view.mjs';
import { createMiniReact, createStore, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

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

test('appBaseName extracts trailing app segment without node:path', () => {
  assert.equal(appBaseName(''), 'Gemini.app');
  assert.equal(appBaseName('   '), 'Gemini.app');
  assert.equal(appBaseName('/Applications/Gemini.app'), 'Gemini.app');
  assert.equal(appBaseName('~/Applications/MyLauncher.app/'), 'MyLauncher.app');
  assert.equal(appBaseName('~/Applications/Custom Launcher.app'), 'Custom Launcher.app');
});

test('geminiChecks: open-source default hides skipped clashTun/aiTz (4/4) and labels launcher Gemini.app', () => {
  const res = geminiChecks({
    checks: {
      clashTun: { ok: true, skipped: true },
      aiTz: { ok: true, skipped: true },
      launcher: { ok: true, launcherAppPath: '/Applications/Gemini.app', custom: false },
      nativeBinary: { ok: true },
      accessibility: { ok: true, axTrusted: true },
      cuaCompat: makeCuaCompat()
    }
  });
  assert.equal(res.items.length, 4);
  assert.equal(res.passed, 4);
  assert.equal(res.open, false);
  assert.deepEqual(
    res.items.map(it => [it.key, it.label, it.ok]),
    [
      ['launcher', 'Gemini.app', true],
      ['nativeBinary', '原生桌面辅助组件', true],
      ['accessibility', '辅助功能权限', true],
      ['cuaDriver', 'CUA 驱动', true]
    ]
  );

  // Failure in default 4-item mode opens diagnostics with 3/4
  const failed = geminiChecks({
    checks: {
      clashTun: { ok: true, skipped: true },
      aiTz: { ok: true, skipped: true },
      launcher: { ok: false, error: 'Gemini.app 未安装' },
      nativeBinary: { ok: true },
      accessibility: { ok: true, axTrusted: true },
      cuaCompat: makeCuaCompat()
    }
  });
  assert.equal(failed.items.length, 4);
  assert.equal(failed.passed, 3);
  assert.equal(failed.open, true);
  assert.equal(failed.items[0].label, 'Gemini.app');
  assert.equal(failed.items[0].detail, 'Gemini.app 未安装');
});

test('geminiChecks: strict guards show all 6 items with custom launcher, TUN prefix, and timezoneFile labels', () => {
  const res = geminiChecks({
    checks: {
      clashTun: { ok: true, prefix: '198.18.' },
      aiTz: { ok: true, tz: 'America/Los_Angeles', timezoneFile: '~/.config/ai-tz' },
      launcher: { ok: true, launcherAppPath: '~/Applications/MyLauncher.app', custom: true },
      nativeBinary: { ok: true },
      accessibility: { ok: true, axTrusted: true },
      cuaCompat: makeCuaCompat()
    }
  });
  assert.equal(res.items.length, 6);
  assert.equal(res.passed, 6);
  assert.equal(res.open, false);
  assert.deepEqual(
    res.items.map(it => [it.key, it.label, it.ok]),
    [
      ['clashTun', '虚拟网卡代理', true],
      ['aiTz', '时区配置', true],
      ['launcher', 'MyLauncher.app', true],
      ['nativeBinary', '原生桌面辅助组件', true],
      ['accessibility', '辅助功能权限', true],
      ['cuaDriver', 'CUA 驱动', true]
    ]
  );
  assert.equal(res.items[1].detail, 'America/Los_Angeles');
});

test('geminiChecks: legacy 5-item fixture without skipped/prefix/timezoneFile/launcherAppPath remains compatible', () => {
  const res = geminiChecks({
    checks: {
      clashTun: { ok: true },
      aiTz: { ok: true, tz: 'America/Los_Angeles' },
      launcher: { ok: true },
      nativeBinary: { ok: true },
      accessibility: { ok: true, axTrusted: true }
    }
  });
  assert.equal(res.items.length, 5);
  assert.equal(res.passed, 5);
  assert.equal(res.open, false);
  assert.deepEqual(
    res.items.map(it => [it.key, it.label]),
    [
      ['clashTun', '虚拟网卡代理'],
      ['aiTz', '时区配置'],
      ['launcher', 'Gemini.app'],
      ['nativeBinary', '原生桌面辅助组件'],
      ['accessibility', '辅助功能权限']
    ]
  );
});

test('normalizeLaunchGuards trims strings and defaults missing fields to empty string', () => {
  assert.deepEqual(normalizeLaunchGuards(null), {
    launcherAppPath: '',
    requireTunPrefix: '',
    timezoneFile: ''
  });
  assert.deepEqual(
    normalizeLaunchGuards({
      launcherAppPath: '  ~/Applications/MyLauncher.app  ',
      requireTunPrefix: ' 198.18. ',
      timezoneFile: ' ~/.config/ai-tz '
    }),
    {
      launcherAppPath: '~/Applications/MyLauncher.app',
      requireTunPrefix: '198.18.',
      timezoneFile: '~/.config/ai-tz'
    }
  );
});

test('SettingsView: launchGuards collapsible summary, dynamic autoLaunch label, editing, trimming, and save', async t => {
  const originalDoc = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  t.after(() => { globalThis.document = originalDoc; });

  const { R, expand, flushEffects } = createMiniReact();
  const { store, saves } = createStore();
  store.state.probes['gemini-desktop'] = {
    available: true,
    version: '1.3.0',
    checks: {
      clashTun: { ok: true, skipped: true },
      aiTz: { ok: true, skipped: true },
      launcher: { ok: true },
      nativeBinary: { ok: true },
      accessibility: { ok: true, axTrusted: true },
      cuaCompat: makeCuaCompat()
    }
  };

  settingsPage.open('health');
  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store });
  const render = () => expand(R.createElement(SettingsView, {}));

  let tree = render();
  flushEffects();

  // Default health subtitle & 4/4 dynamic checks denominator
  const healthCard = findByTestId(tree, 'agysub-health-gemini-desktop');
  assert.match(textOf(healthCard), /后台操作 Gemini 桌面应用/);
  const checksNode = findByTestId(tree, 'agysub-gemini-checks');
  assert.match(textOf(checksNode), /Gemini 深度自检 · 4\/4 通过/);

  // Default auto-launch label and generic description
  settingsPage.open('backends');
  tree = render();
  const geminiCard = findByTestId(tree, 'agysub-backend-card-gemini-desktop');
  const cardText = textOf(geminiCard);
  assert.match(cardText, /没打开时自动启动 Gemini\.app/);

  // Default collapsible summary
  const guardsDetails = findByTestId(geminiCard, 'agysub-gemini-launch-guards');
  assert.ok(guardsDetails, 'launch guards collapsible should exist');
  assert.ok(guardsDetails.props.className.includes('asub-advanced-details'));
  assert.equal(textOf(findByTestId(guardsDetails, 'agysub-gemini-launch-guards-summary')), '标准直启 Gemini.app');
  assert.match(
    textOf(findByTestId(guardsDetails, 'agysub-gemini-launch-guards-note')),
    /全部留空时直接启动 \/Applications\/Gemini\.app；配置自定义启动器后将严格拒绝裸启原版应用。/
  );

  // Edit all 3 guard inputs with surrounding whitespace
  findByTestId(tree, 'agysub-gemini-guard-launcher').props.onChange({
    target: { value: '  ~/Applications/MyLauncher.app  ' }
  });
  findByTestId(tree, 'agysub-gemini-guard-tun').props.onChange({
    target: { value: ' 198.18. ' }
  });
  findByTestId(tree, 'agysub-gemini-guard-tz').props.onChange({
    target: { value: ' ~/.config/ai-tz ' }
  });

  tree = render();

  // Dynamic summary and dynamic auto-launch label reflect edits immediately
  assert.equal(
    textOf(findByTestId(tree, 'agysub-gemini-launch-guards-summary')),
    '自定义启动器 · TUN 198.18. · 时区校验'
  );
  const updatedCardText = textOf(findByTestId(tree, 'agysub-backend-card-gemini-desktop'));
  assert.match(updatedCardText, /没打开时自动启动 MyLauncher\.app/);
  assert.doesNotMatch(updatedCardText, /没打开时自动启动 Gemini\.app/);

  // Save trims whitespace and persists under platforms['gemini-desktop'].launchGuards
  findByTestId(tree, 'agysub-settings-save').props.onClick();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0].platforms['gemini-desktop'].launchGuards, {
    launcherAppPath: '~/Applications/MyLauncher.app',
    requireTunPrefix: '198.18.',
    timezoneFile: '~/.config/ai-tz'
  });

  // Clearing all 3 restores default summary and Gemini.app auto-launch label
  findByTestId(tree, 'agysub-gemini-guard-launcher').props.onChange({ target: { value: '' } });
  findByTestId(tree, 'agysub-gemini-guard-tun').props.onChange({ target: { value: '' } });
  findByTestId(tree, 'agysub-gemini-guard-tz').props.onChange({ target: { value: '' } });
  tree = render();

  assert.equal(textOf(findByTestId(tree, 'agysub-gemini-launch-guards-summary')), '标准直启 Gemini.app');
  assert.match(textOf(findByTestId(tree, 'agysub-backend-card-gemini-desktop')), /没打开时自动启动 Gemini\.app/);

  // Verify the 3 input placeholders match contract
  assert.equal(findByTestId(tree, 'agysub-gemini-guard-launcher').props.placeholder, '/Applications/Gemini.app（留空直启）');
  assert.equal(findByTestId(tree, 'agysub-gemini-guard-tun').props.placeholder, '留空关闭，如 198.18.');
  assert.equal(findByTestId(tree, 'agysub-gemini-guard-tz').props.placeholder, '留空关闭，如 ~/.config/ai-tz');

  // Verify all 3 rows exist inside the collapsible body
  const guardInputs = findAll(findByTestId(tree, 'agysub-gemini-launch-guards'), n => n.type === 'input');
  assert.equal(guardInputs.length, 3);
});

test('Static UI redline assertions for Track B1 modified files', () => {
  const files = [
    'src/ui/shared/diagnostics-model.mjs',
    'src/ui/native/components/settings-view.mjs'
  ];
  for (const rel of files) {
    const src = readFileSync(join(ROOT, rel), 'utf8');
    assert.ok(!/\binnerHTML\b/.test(src), `${rel} must not use innerHTML`);
    assert.ok(!/\bdangerouslySetInnerHTML\b/.test(src), `${rel} must not use dangerouslySetInnerHTML`);
    assert.ok(!/\bwindow\.confirm\b/.test(src), `${rel} must not use window.confirm`);
    assert.ok(!/backdrop-filter/.test(src), `${rel} must not use backdrop-filter`);
    assert.ok(!/['"]node:/.test(src), `${rel} must not import node:*`);
    assert.ok(!src.includes('⚠'), `${rel} must not use "⚠"`);
    assert.ok(!src.includes('Custom Gemini.app'), `${rel} must not hardcode "Custom Gemini.app"`);
  }
});
