import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  formatMacAgentHostSummary,
  geminiChecks,
  healthLabels
} from '../src/ui/shared/diagnostics-model.mjs';
import {
  buildGeminiDiagnostics,
  createSettingsView,
  GEMINI_HOST_MODE_OPTIONS,
  normalizeGeminiHostMode
} from '../src/ui/native/components/settings-view.mjs';
import { geminiPanelHealth } from '../src/ui/web/navigation.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { PERMISSION_OPTIONS } from '../src/ui/native/shared.mjs';
import {
  createMiniReact,
  createStore,
  findAll,
  findByTestId,
  textOf
} from './gemini-settings-harness.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function createMockUI(R) {
  const h = R.createElement;
  return {
    R,
    h,
    Icon: ({ name }) => h('span', { className: `icon-${name}` }),
    Switch: ({ checked, onCheckedChange, ...rest }) => h('input', {
      type: 'checkbox',
      checked: Boolean(checked),
      onChange: e => onCheckedChange?.(Boolean(e?.target?.checked)),
      ...rest
    }),
    Button: ({ children, ...rest }) => h('button', rest, ...(Array.isArray(children) ? children : [children]))
  };
}

function makeBaseGeminiProbe(extraChecks = {}) {
  return {
    available: true,
    version: '1.2.0',
    checks: {
      clashTun: { ok: true, prefix: '198.18.' },
      aiTz: { ok: true, tz: 'America/Los_Angeles' },
      launcher: { ok: true, launcherAppPath: '/Applications/Gemini.app' },
      nativeBinary: { ok: true },
      accessibility: { ok: true, axTrusted: true, appRunning: true, windowReachable: true, observerCapable: true },
      ...extraChecks
    }
  };
}

test('geminiChecks preserves legacy 5/6 denominator and conditionally appends 7th macAgentHost item', () => {
  const legacy5 = geminiChecks(makeBaseGeminiProbe());
  assert.equal(legacy5.items.length, 5);
  assert.equal(legacy5.passed, 5);
  assert.equal(legacy5.items.some(i => i.key === 'macAgentHost'), false);

  const legacy6 = geminiChecks(makeBaseGeminiProbe({
    cuaCompat: { ok: true, version: '0.4.0' }
  }));
  assert.equal(legacy6.items.length, 6);
  assert.equal(legacy6.passed, 6);
  assert.equal(legacy6.items[5].key, 'cuaDriver');

  const withHostOk = geminiChecks(makeBaseGeminiProbe({
    cuaCompat: { ok: true, version: '0.4.0' },
    macAgentHost: {
      ok: true,
      mode: 'builtin',
      port: 49210,
      portMode: 'dynamic',
      armed: true,
      persistenceMode: 'conditional-keepalive',
      upgradeReady: true,
      activeSessions: 2,
      activeRuns: 0
    }
  }));
  assert.equal(withHostOk.items.length, 7);
  assert.equal(withHostOk.passed, 7);
  assert.equal(withHostOk.items[5].key, 'cuaDriver');
  assert.equal(withHostOk.items[6].key, 'macAgentHost');
  assert.equal(withHostOk.items[6].label, 'MCP 主机');
  assert.equal(withHostOk.items[6].ok, true);
  assert.match(withHostOk.items[6].detail, /内置主机/);
  assert.match(withHostOk.items[6].detail, /已连接桥接/);

  const withHostFail = geminiChecks(makeBaseGeminiProbe({
    cuaCompat: { ok: true, version: '0.4.0' },
    macAgentHost: {
      ok: false,
      mode: 'unavailable',
      error: 'bridge unreachable'
    }
  }));
  assert.equal(withHostFail.items.length, 7);
  assert.equal(withHostFail.passed, 6);
  assert.equal(withHostFail.items[6].ok, false);
  assert.equal(withHostFail.open, true);
  assert.match(withHostFail.items[6].detail, /主机离线/);
  assert.match(withHostFail.items[6].detail, /bridge unreachable/);
});

test('healthLabels keeps legacy output intact and appends concise macAgentHost mode chips', () => {
  const settings = {
    global: { permissionCeiling: 'full-access', defaultPermission: 'workspace-exec' },
    platforms: { 'gemini-desktop': { desktopDriver: 'auto', permissionCeiling: 'full-access', defaultPermission: 'workspace-exec' } }
  };

  const base = healthLabels('gemini-desktop', settings, makeBaseGeminiProbe(), PERMISSION_OPTIONS);
  assert.deepEqual(base, ['上限 完全访问 · 默认 编辑与命令', '原生驱动']);

  const builtinArmed = healthLabels('gemini-desktop', settings, makeBaseGeminiProbe({
    macAgentHost: { ok: true, mode: 'builtin', armed: true }
  }), PERMISSION_OPTIONS);
  assert.equal(builtinArmed.at(-1), '内置主机');

  const builtinUnarmed = healthLabels('gemini-desktop', settings, makeBaseGeminiProbe({
    macAgentHost: { ok: true, mode: 'builtin', armed: false }
  }), PERMISSION_OPTIONS);
  assert.equal(builtinUnarmed.at(-1), '主机未连接');

  const externalNormal = healthLabels('gemini-desktop', settings, makeBaseGeminiProbe({
    macAgentHost: { ok: true, mode: 'external', fallbackReason: null }
  }), PERMISSION_OPTIONS);
  assert.equal(externalNormal.at(-1), '外部主机');

  const externalFallback = healthLabels('gemini-desktop', settings, makeBaseGeminiProbe({
    macAgentHost: { ok: true, mode: 'external', fallbackReason: 'legacy-installation' }
  }), PERMISSION_OPTIONS);
  assert.equal(externalFallback.at(-1), '外部回退');

  const offline = healthLabels('gemini-desktop', settings, makeBaseGeminiProbe({
    macAgentHost: { ok: false, mode: 'unavailable' }
  }), PERMISSION_OPTIONS);
  assert.equal(offline.at(-1), '主机离线');
});

test('formatMacAgentHostSummary formats mode, port, armed, residency/hot-upgrade, and counts', () => {
  const keepaliveReady = formatMacAgentHostSummary({
    ok: true,
    mode: 'builtin',
    port: 49211,
    portMode: 'dynamic',
    armed: true,
    persistenceMode: 'conditional-keepalive',
    upgradeReady: true,
    activeSessions: 1,
    activeRuns: 0
  });
  assert.match(keepaliveReady, /内置主机/);
  assert.match(keepaliveReady, /动态端口 49211/);
  assert.match(keepaliveReady, /已连接桥接/);
  assert.match(keepaliveReady, /常驻中 · 可热升级/);
  assert.match(keepaliveReady, /活跃会话 1/);
  assert.match(keepaliveReady, /活跃任务 0/);

  const keepaliveBusy = formatMacAgentHostSummary({
    ok: true,
    mode: 'builtin',
    port: 47777,
    portMode: 'fixed',
    armed: false,
    persistenceMode: 'conditional-keepalive',
    upgradeReady: false,
    activeSessions: 2,
    activeRuns: 1
  });
  assert.match(keepaliveBusy, /固定端口 47777/);
  assert.match(keepaliveBusy, /未连接桥接/);
  assert.match(keepaliveBusy, /有进行中任务 · 暂缓热升级/);

  const onDemand = formatMacAgentHostSummary({
    ok: true,
    mode: 'external',
    persistenceMode: 'on-demand',
    activeSessions: 0,
    activeRuns: 0
  });
  assert.match(onDemand, /外部主机/);
  assert.match(onDemand, /按需模式/);
});

test('buildGeminiDiagnostics conditionally appends host chip without overriding existing detail copy', () => {
  const withoutHost = buildGeminiDiagnostics({
    policy: { desktopDriver: 'auto', autoImages: true, structuredDelivery: true },
    probe: { available: true, version: '1.2.0', checks: { cuaOptional: { active: false, installed: false } } }
  });
  assert.equal(withoutHost.chips.length, 2);
  assert.equal(withoutHost.chips.some(c => c.testId === 'agysub-gemini-diag-host'), false);
  assert.match(withoutHost.detail, /原生驱动已完整就绪/);

  const withUnarmedHost = buildGeminiDiagnostics({
    policy: { desktopDriver: 'auto', autoImages: true, structuredDelivery: true },
    probe: {
      available: false,
      error: 'Gemini 窗口未响应',
      checks: {
        macAgentHost: { ok: true, mode: 'builtin', armed: false, port: 49210 }
      }
    }
  });
  assert.equal(withUnarmedHost.chips.length, 3);
  const hostChip = withUnarmedHost.chips.find(c => c.testId === 'agysub-gemini-diag-host');
  assert.ok(hostChip);
  assert.equal(hostChip.label, '内置主机 · 未连接桥接');
  assert.equal(hostChip.tone, 'warn');
  assert.equal(withUnarmedHost.detail, 'Gemini 窗口未响应');
});

test('SettingsView renders host mode, connector id, migration guide, unarmed warning, copy, and verify RPC', async () => {
  const prevDoc = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  try {
  assert.equal(normalizeGeminiHostMode('BUILTIN'), 'builtin');
  assert.equal(normalizeGeminiHostMode('invalid'), 'auto');
  assert.equal(GEMINI_HOST_MODE_OPTIONS.length, 3);

  const { R, expand, flushEffects } = createMiniReact();
  const UI = createUiKit({ React: R });
  const { store, saves } = createStore({
    hostMode: 'auto',
    hostConnectorId: 'mac-agent-host'
  });

  const rpcCalls = [];
  let verifyResponse = {
    ok: true,
    mode: 'builtin',
    port: 49210,
    rttMs: 14,
    armed: true,
    connectorId: 'mac-agent-host'
  };
  store.request = async (method, payload) => {
    rpcCalls.push({ method, payload });
    if (method === 'clipboard.copy') return { ok: true };
    if (method === 'macAgentHost.verify') return verifyResponse;
    return { ok: true };
  };

  store.state.probes['gemini-desktop'] = makeBaseGeminiProbe({
    macAgentHost: {
      ok: true,
      mode: 'builtin',
      configuredMode: 'builtin',
      port: 49210,
      portMode: 'dynamic',
      armed: false,
      persistenceMode: 'conditional-keepalive',
      upgradeReady: true,
      activeSessions: 0,
      activeRuns: 0,
      connectorId: 'mac-agent-host',
      bridgePath: '/tmp/test-mac-host/bridge.mjs',
      endpointDir: '/tmp/test-mac-host'
    }
  });

  settingsPage.open('backends');
    const { SettingsView } = createSettingsView({ UI, store });
  const render = () => {
    const tree = expand(R.createElement(SettingsView, {}));
    flushEffects();
    return tree;
  };

  let tree = render();

  // 1. Host mode select & connector input
  const hostModeSelect = findByTestId(tree, 'agysub-gemini-host-mode');
  assert.ok(hostModeSelect);
  assert.equal(hostModeSelect.props.value, 'auto');
  const optionValues = findAll(hostModeSelect, n => n.type === 'option').map(n => n.props.value);
  assert.deepEqual(optionValues, ['auto', 'builtin', 'external']);

  const connectorInput = findByTestId(tree, 'agysub-gemini-host-connector');
  assert.ok(connectorInput);
  assert.equal(connectorInput.props.value, 'mac-agent-host');

  // 2. Collapsible guide + unarmed anti-split-brain warning
  const guide = findByTestId(tree, 'agysub-gemini-host-guide');
  assert.ok(guide);
  assert.equal(guide.type, 'details');
  assert.ok(guide.props.className.includes('asub-advanced-details'));
  const unarmed = findByTestId(tree, 'agysub-gemini-host-unarmed');
  assert.ok(unarmed);
  assert.match(textOf(unarmed), /未连接桥接/);
  assert.match(textOf(guide), /常驻中 · 可热升级/);
  assert.match(textOf(guide), /动态端口 49210/);

  // 3. Switch mode to builtin & connector to mac-agent-host-next, then save
  hostModeSelect.props.onChange({ target: { value: 'builtin' } });
  connectorInput.props.onChange({ target: { value: '  mac-agent-host-next  ' } });
  tree = render();
  assert.equal(findByTestId(tree, 'agysub-gemini-host-mode').props.value, 'builtin');

  const saveBtn = findAll(tree, n => n.type === 'button' && textOf(n).includes('保存'))[0];
  assert.ok(saveBtn);
  await saveBtn.props.onClick();
  tree = render();
  assert.equal(saves.length, 1);
  assert.equal(saves[0].platforms['gemini-desktop'].hostMode, 'builtin');
  assert.equal(saves[0].platforms['gemini-desktop'].hostConnectorId, 'mac-agent-host-next');

  // 4. Copy bridge command & sandbox path via clipboard.copy RPC fallback
  const copyBridgeBtn = findByTestId(tree, 'agysub-copy-bridge-cmd');
  const copySandboxBtn = findByTestId(tree, 'agysub-copy-sandbox-paths');
  assert.ok(copyBridgeBtn);
  assert.ok(copySandboxBtn);
  await copyBridgeBtn.props.onClick();
  await copySandboxBtn.props.onClick();
  const clipboardCalls = rpcCalls.filter(c => c.method === 'clipboard.copy');
  assert.equal(clipboardCalls.length, 2);
  assert.equal(clipboardCalls[0].payload.text, 'node /tmp/test-mac-host/bridge.mjs');
  assert.equal(clipboardCalls[1].payload.text, '/tmp/test-mac-host');

  // 5. Verify bridge connectivity RPC (success + failure)
  const verifyBtn = findByTestId(tree, 'agysub-verify-host-bridge');
  assert.ok(verifyBtn);
  await verifyBtn.props.onClick();
  tree = render();
  const verifyResult = findByTestId(tree, 'agysub-verify-host-result');
  assert.ok(verifyResult);
  assert.match(textOf(verifyResult), /连通正常/);
  assert.match(textOf(verifyResult), /端口 49210/);
  assert.match(textOf(verifyResult), /RTT 14 ms/);

  verifyResponse = { ok: false, error: 'bridge timeout' };
  await findByTestId(tree, 'agysub-verify-host-bridge').props.onClick();
  tree = render();
  assert.match(textOf(findByTestId(tree, 'agysub-verify-host-result')), /验证失败 · bridge timeout/);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('geminiPanelHealth preserves existing copy and adds MCP host fallback only when unavailable without higher-priority errors', () => {
  assert.deepEqual(geminiPanelHealth({ available: true }), { ready: true, text: '就绪' });

  const hostDown = geminiPanelHealth({
    available: false,
    checks: { macAgentHost: { ok: false, mode: 'unavailable' } }
  });
  assert.deepEqual(hostDown, { ready: false, text: '不可用 · MCP 主机未就绪' });

  // Higher-priority probe.error takes precedence
  const directErr = geminiPanelHealth({
    available: false,
    error: '缺少辅助功能权限',
    checks: { macAgentHost: { ok: false } }
  });
  assert.deepEqual(directErr, { ready: false, text: '不可用 · 缺少辅助功能权限' });

  // Higher-priority CUA error takes precedence
  const cuaErr = geminiPanelHealth({
    available: false,
    checks: { cuaCompat: { ok: false, daemon: 'offline' }, macAgentHost: { ok: false } }
  });
  assert.deepEqual(cuaErr, { ready: false, text: '不可用 · 守护进程未运行' });
});

test('Full src/ui/** static redline scan: zero forbidden patterns and OverviewSubagents R22 slice lock', () => {
  const uiRoot = path.join(REPO_ROOT, 'src', 'ui');
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:mjs|js|css)$/.test(entry.name)) files.push(full);
    }
  }
  walk(uiRoot);
  assert.ok(files.length > 0);

  const forbidden = [
    { name: 'innerHTML', re: /\binnerHTML\b/ },
    { name: 'dangerouslySetInnerHTML', re: /\bdangerouslySetInnerHTML\b/ },
    { name: 'window.confirm', re: /\bwindow\.confirm\b/ },
    { name: 'backdrop-filter', re: /backdrop-filter/i },
    { name: 'node:* import', re: /from\s+['"]node:[^'"]+['"]|import\(\s*['"]node:[^'"]+['"]\s*\)/ },
    { name: 'U+26A0 warning emoji', re: /\u26a0/ },
    { name: 'personal absolute path', re: /\/Users\/(?!\.\.\.)[a-zA-Z0-9._-]+\// }
  ];

  const violations = [];
  for (const file of files) {
    const rel = path.relative(REPO_ROOT, file);
    const content = fs.readFileSync(file, 'utf8');
    for (const rule of forbidden) {
      if (rule.re.test(content)) {
        violations.push(`${rel}: ${rule.name}`);
      }
    }
  }
  assert.deepEqual(violations, [], `UI redline violations found:\n${violations.join('\n')}`);

  // Verify OverviewSubagents R22 useStoreSlices slice list is untouched
  const overviewPath = path.join(uiRoot, 'native', 'components', 'overview-and-aux.mjs');
  const overviewSrc = fs.readFileSync(overviewPath, 'utf8');
  assert.match(
    overviewSrc,
    /function OverviewSubagents\(\)\s*\{\s*useStoreSlices\(\s*R\s*,\s*store\s*,\s*\[\s*'sessions'\s*,\s*'sessions:live'\s*,\s*'status'\s*\]\s*\)/
  );
});
