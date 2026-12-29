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

test('geminiChecks adds the host check to five native and launch guard checks', () => {
  const legacy5 = geminiChecks(makeBaseGeminiProbe());
  assert.equal(legacy5.items.length, 5);
  assert.equal(legacy5.passed, 5);
  assert.equal(legacy5.items.some(i => i.key === 'macAgentHost'), false);

  const withHostOk = geminiChecks(makeBaseGeminiProbe({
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
  assert.equal(withHostOk.items.length, 6);
  assert.equal(withHostOk.passed, 6);
  assert.equal(withHostOk.items[5].key, 'macAgentHost');
  assert.equal(withHostOk.items[5].label, '本机工具');
  assert.equal(withHostOk.items[5].ok, true);
  assert.equal(withHostOk.items[5].detail, '已就绪');

  const withHostFail = geminiChecks(makeBaseGeminiProbe({
    macAgentHost: {
      ok: false,
      mode: 'unavailable',
      error: 'bridge unreachable'
    }
  }));
  assert.equal(withHostFail.items.length, 6);
  assert.equal(withHostFail.passed, 5);
  assert.equal(withHostFail.items[5].ok, false);
  assert.equal(withHostFail.open, true);
  assert.equal(withHostFail.items[5].detail, '暂时不可用');
  assert.equal(withHostFail.items[5].action, '重试');
});

test('health labels leave the local tools status to the dedicated check row', () => {
  const probe = makeBaseGeminiProbe({ macAgentHost: { ok: true, mode: 'builtin', armed: false } });
  const labels = healthLabels('gemini-desktop', {}, probe, PERMISSION_OPTIONS);
  assert.deepEqual(labels, healthLabels('gemini-desktop', {}, makeBaseGeminiProbe(), PERMISSION_OPTIONS));
  assert.equal(geminiChecks(probe).items.at(-1).action, '去连接');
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

test('buildGeminiDiagnostics omits duplicate host chip without overriding existing detail copy', () => {
  const withoutHost = buildGeminiDiagnostics({
    policy: { desktopDriver: 'auto', autoImages: true, structuredDelivery: true },
    probe: { available: true, version: '1.2.0' }
  });
  assert.equal(withoutHost.chips.length, 2);
  assert.equal(withoutHost.chips.some(c => c.testId === 'agysub-gemini-diag-host'), false);
  assert.equal(withoutHost.detail,'');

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
  assert.equal(withUnarmedHost.chips.length, 2);
  assert.ok(!withUnarmedHost.chips.some(c => c.testId === 'agysub-gemini-diag-host'));
  assert.equal(withUnarmedHost.detail, 'Gemini 窗口未响应');
});

test('SettingsView uses effective values, a single connection card and a fresh snapshot after verify', async t => {
  const prevDoc = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  assert.equal(normalizeGeminiHostMode('BUILTIN'), 'builtin');
  assert.equal(normalizeGeminiHostMode('invalid'), 'auto');
  assert.equal(GEMINI_HOST_MODE_OPTIONS.length, 3);

  const { R, expand, flushEffects, unmount } = createMiniReact();
  t.after(() => { unmount(); globalThis.document = prevDoc; });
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
      bridgeCommand: "/bin/node '/tmp/test-mac-host/bridge.mjs'",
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

  const guide = findByTestId(tree, 'agysub-gemini-host-guide');
  assert.equal(guide.type, 'section');
  assert.equal(guide.props['data-state'], 'needs-setup');
  assert.match(textOf(guide), /需要连接 Gemini/);
  assert.match(textOf(guide), /Customize.*Connectors.*\+ Custom/);
  assert.match(textOf(guide), /Allow full file access/);
  assert.equal(textOf(findByTestId(guide, 'agysub-copy-field-name-value')), 'mac-agent-host');
  assert.doesNotMatch(textOf(guide), /常驻|桥接|MCP|RPC/);
  const advanced = findByTestId(tree, 'agysub-gemini-compat-disclosure');
  assert.equal(findByTestId(advanced, 'agysub-gemini-host-guide'), null);
  assert.match(textOf(advanced), /常驻中 · 可热升级/);
  assert.match(textOf(advanced), /动态端口 49210/);
  const tech = findByTestId(advanced, 'agysub-host-technical');
  assert.equal(tech.children[1].props.className, 'asub-host-tech-body');
  assert.match(textOf(tech.children[1]), /活跃会话.*动态端口/);
  assert.equal(findAll(findByTestId(guide, 'agysub-gemini-mcp-fields'), n => n.type === 'button').length, 2);
  assert.match(textOf(guide), /只读权限.*出站网络/);

  // 3. Switch mode to builtin & connector to mac-agent-host-next, then save
  hostModeSelect.props.onChange({ target: { value: 'builtin' } });
  connectorInput.props.onChange({ target: { value: '' } });
  findAll(render(), n => n.props?.['aria-label'] === '自定义连接器名称')[0].props.onChange({
    target: { value: '  mac-agent-host-next  ' }
  });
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
  await findByTestId(tree, 'agysub-copy-field-name').props.onClick();
  const copies = rpcCalls.filter(c => c.method === 'clipboard.copy').map(c => c.payload.text);
  assert.deepEqual(copies, ["/bin/node '/tmp/test-mac-host/bridge.mjs'", '/tmp/test-mac-host', 'mac-agent-host']);

  let refreshes = 0;
  store.loadStatus = async () => {
    refreshes++;
    return store.state.status = { macAgentHost: verifyResponse };
  };
  verifyResponse = { ...verifyResponse, armed: false, serviceOk: true };
  await findByTestId(tree, 'agysub-verify-host-bridge').props.onClick();
  assert.equal(refreshes, 1);
  tree = render();
  assert.match(textOf(findByTestId(tree, 'agysub-gemini-host-guide')), /需要连接/);
  verifyResponse = { ...verifyResponse, armed: true, armedSource: 'legacy-inherited' };
  await findByTestId(tree, 'agysub-verify-host-bridge').props.onClick();
  tree = render();
  assert.equal(refreshes, 2);
  const ready = findByTestId(tree, 'agysub-gemini-host-guide');
  assert.equal(ready.props['data-state'], 'ready');
  assert.match(textOf(ready), /已就绪/);
  assert.doesNotMatch(textOf(ready), /旧版|需要连接|启动命令/);
  findByTestId(tree, 'agysub-manage-local-tools').props.onClick();
  tree = render();
  assert.match(textOf(tree), /正在兼容旧版配置，可以继续使用/);
  const update = findByTestId(tree, 'agysub-update-local-tools');
  assert.equal(update.props['aria-expanded'], false);
  update.props.onClick();
  assert.equal(findByTestId(render(), 'agysub-update-local-tools').props['aria-expanded'], true);
  assert.ok(findByTestId(render(), 'agysub-copy-field-name'));
  verifyResponse = { ok: false, mode: 'unavailable', error: 'RPC bridge timeout' };
  await findByTestId(render(), 'agysub-verify-host-bridge').props.onClick();
  tree = render();
  assert.match(textOf(findByTestId(tree, 'agysub-gemini-host-guide')), /暂时不可用.*重试/);
  assert.doesNotMatch(textOf(tree), /RPC/);
});

test('geminiPanelHealth preserves existing copy and adds MCP host fallback only when unavailable without higher-priority errors', () => {
  assert.deepEqual(geminiPanelHealth({ available: true }), { ready: true, text: '就绪' });

  const hostDown = geminiPanelHealth({
    available: false,
    checks: { macAgentHost: { ok: false, mode: 'unavailable' } }
  });
  assert.deepEqual(hostDown, { ready: false, text: '本机工具暂时不可用' });

  // Higher-priority probe.error takes precedence
  const directErr = geminiPanelHealth({
    available: false,
    error: '缺少辅助功能权限',
    checks: { macAgentHost: { ok: false } }
  });
  assert.deepEqual(directErr, { ready: false, text: '不可用 · 缺少辅助功能权限' });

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

test('health action opens the collapsed Gemini card and focuses setup, with bounded refresh and cleanup', async t => {
  const oldWindow = globalThis.window, oldDoc = globalThis.document;
  const win = globalThis.window = new EventTarget();
  const doc = globalThis.document = new EventTarget();
  const { R, expand, flushEffects, unmount } = createMiniReact();
  t.after(() => { unmount(); globalThis.document = oldDoc; globalThis.window = oldWindow; });
  let focused = 0, scrolled = 0, loads = 0;
  doc.querySelector = selector => selector.includes('agysub-gemini-host-guide') ? {
    scrollIntoView() { scrolled++; },
    querySelector() { return { focus() { focused++; } }; }
  } : null;
  const { store } = createStore();
  store.loadStatus = async () => { loads++; return store.state.status; };
  store.state.probes['gemini-desktop'] = { ...makeBaseGeminiProbe({
    macAgentHost: { mode: 'builtin', ok: true, armed: true }
  }), available: false };
  const host = { mode: 'builtin', ok: true, armed: false, bridgeCommand: 'node bridge.mjs' };
  store.state.status = { macAgentHost: host };
  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store });
  const render = () => {
    const tree = expand(R.createElement(SettingsView, {}));
    flushEffects();
    return tree;
  };
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  settingsPage.open('health');
  const go = findByTestId(render(), 'agysub-local-tools-action');
  assert.equal(textOf(go), '去连接');
  go.props.onClick();
  const tree = render();
  assert.equal(settingsPage.id, 'backends');
  assert.equal(scrolled, 1);
  assert.equal(focused, 1);
  assert.match(textOf(findByTestId(tree, 'agysub-gemini-host-guide')), /tensa-host/);
  const before = loads;
  win.dispatchEvent(new Event('focus'));
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(loads, before + 2);
  for (let i = 0; i < 15; i++) t.mock.timers.tick(2000);
  assert.equal(loads, before + 12);
  settingsPage.open('health');
  render();
  settingsPage.open('backends');
  render();
  const start = loads;
  t.mock.timers.tick(2000);
  assert.equal(loads, start + 1);
  store.state.status.macAgentHost = { ...host, armed: true, armedSource: 'live' };
  assert.match(textOf(findByTestId(render(), 'agysub-gemini-host-guide')), /已连接/);
  t.mock.timers.tick(4000);
  assert.equal(loads, start + 1);
  store.state.status.macAgentHost = host;
  render();
  settingsPage.open('usage');
  render();
  const end = loads;
  t.mock.timers.tick(4000);
  win.dispatchEvent(new Event('focus'));
  assert.equal(loads, end);
});

const supportsSetup = method => ['gemini.prepareConnector', 'gemini.connectorSetupStatus', 'gemini.cancelConnectorSetup'].includes(method);

function localToolsFixture(t, extra = {}, adapter) {
  const oldDoc = globalThis.document;
  const doc = globalThis.document = new EventTarget();
  const { R, expand, flushEffects, unmount } = createMiniReact();
  t.after(() => { unmount(); globalThis.document = oldDoc; });
  const { store } = createStore();
  store.state.status = { macAgentHost: { ok: true, mode: 'builtin', armed: false, ...extra } };
  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store, adapter });
  settingsPage.open('backends');
  const render = () => {
    const tree = expand(R.createElement(SettingsView, {}));
    flushEffects();
    return tree;
  };
  return { store, doc, render, card: () => findByTestId(render(), 'agysub-gemini-host-guide') };
}

test('legacy snapshots copy a safely quoted node command from bridgePath alone', async t => {
  const { store, card } = localToolsFixture(t, { bridgePath: "/tmp/it's a $test/bridge.mjs" });
  const copied = [];
  store.request = async (method, params) => {
    if (method === 'clipboard.copy') copied.push(params.text);
    return { ok: true };
  };
  const button = findByTestId(card(), 'agysub-copy-bridge-cmd');
  assert.equal(button.props.disabled, false);
  await button.props.onClick();
  store.state.status.macAgentHost.bridgePath = '/tmp/plain/bridge.mjs';
  await findByTestId(card(), 'agysub-copy-bridge-cmd').props.onClick();
  assert.deepEqual(copied, ["node '/tmp/it'\\''s a $test/bridge.mjs'", 'node /tmp/plain/bridge.mjs']);
});

test('failed verification overrides a healthy status snapshot until the next successful check', async t => {
  const { store, card } = localToolsFixture(t, { armed: true });
  store.loadStatus = async () => store.state.status;
  let ok = false;
  store.request = async method => method === 'macAgentHost.verify' ? { ok } : {};
  findByTestId(card(), 'agysub-manage-local-tools').props.onClick();
  await findByTestId(card(), 'agysub-verify-host-bridge').props.onClick();
  assert.equal(store.state.status.macAgentHost.ok, true);
  assert.equal(card().props['data-state'], 'unavailable');
  const retry = findByTestId(card(), 'agysub-verify-host-bridge');
  assert.equal(textOf(retry), '重试');
  ok = true;
  await retry.props.onClick();
  assert.equal(card().props['data-state'], 'ready');
});

test('hidden configuration skips polling and unsupported verify gives actionable guidance', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  const { store, doc, render, card } = localToolsFixture(t);
  let loads = 0;
  store.loadStatus = async () => { loads++; return store.state.status; };
  store.request = async method => {
    if (method === 'macAgentHost.verify') throw Object.assign(Error('RPC not supported'), { code: 'method-not-found' });
    return {};
  };
  const check = findByTestId(card(), 'agysub-verify-host-bridge');
  const initial = loads;
  doc.hidden = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(4000);
  assert.equal(loads, initial);
  doc.hidden = false;
  t.mock.timers.tick(2000);
  assert.equal(loads, initial + 1);
  await check.props.onClick();
  assert.equal(loads, initial + 2);
  const text = textOf(render());
  assert.match(text, /请更新后台服务后再检查连接/);
  assert.doesNotMatch(text, /RPC/);
  assert.equal(card().props['data-state'], 'needs-setup');
});

test('Gemini technical labels stay hidden across case variants without matching ordinary words', t => {
  const { store, card } = localToolsFixture(t);
  for (const term of ['Mac-Agent-Host', 'mac-agent-mcp', 'MAC-AGENT-MCP', 'mCp', 'rpc', 'Uds', 'AXWindow']) {
    const error = 'detail ' + term;
    store.state.status.macAgentHost.bridgeCommand = error;
    assert.ok(!textOf(card()).includes(term));
    assert.equal(geminiPanelHealth({ available: false, error }).text, '本机工具暂时不可用');
  }
  const error = 'axWindow clouds rpcHelper';
  store.state.status.macAgentHost.bridgeCommand = error;
  assert.ok(textOf(card()).includes(error));
  assert.equal(geminiPanelHealth({ available: false, error }).text, '不可用 · ' + error);
});

test('connector assistant is capability gated, keeps manual copy available and hides for unsaved changes', async t => {
  const { store, card, render } = localToolsFixture(t, { connectorId: 'tensa-host', bridgeCommand: '/bin/node bridge.mjs' });
  const button = () => findByTestId(card(), 'agysub-prepare-connector');
  store.supportsMethod = () => false;
  assert.equal(button(), null);
  assert.ok(findByTestId(card(), 'agysub-copy-bridge-cmd'));
  for (const missing of ['gemini.prepareConnector', 'gemini.connectorSetupStatus', 'gemini.cancelConnectorSetup']) {
    store.supportsMethod = method => supportsSetup(method) && method !== missing;
    assert.equal(button(), null);
  }
  store.supportsMethod = supportsSetup;
  store.request = async () => ({ state: { phase: 'idle' } });
  assert.equal(textOf(button()), '打开 Gemini 并预填');
  findByTestId(render(), 'agysub-gemini-host-mode').props.onChange({ target: { value: 'builtin' } });
  assert.equal(button(), null);
  assert.match(textOf(card()), /未保存.*先保存/);
  for (const id of ['agysub-copy-field-name', 'agysub-copy-bridge-cmd']) {
    assert.equal(findByTestId(card(), id).props.disabled, false);
  }
  assert.equal(textOf(findByTestId(card(), 'agysub-copy-field-name-value')), 'tensa-host');
});

test('connector handoff, cancellation and failures always retain manual steps without displaying raw errors', async t => {
  const { store, card } = localToolsFixture(t, { connectorId: 'tensa-host', bridgeCommand: '/bin/node bridge.mjs' });
  store.supportsMethod = supportsSetup;
  let reply = { ok: true, state: { phase: 'awaiting-user' } };
  store.request = async (method, params) => {
    assert.deepEqual(params, {});
    if (method === 'gemini.prepareConnector') return reply;
    if (method === 'gemini.cancelConnectorSetup') return { ok: true, state: { phase: 'done', code: 'cancelled' } };
    return { ok: true, state: { phase: 'idle' } };
  };
  const start = () => findByTestId(card(), 'agysub-prepare-connector').props.onClick();
  await start();
  assert.match(textOf(card()), /已为你填好.*Allow full file access.*Next.*Connect/);
  assert.equal(findAll(card(), n => n.props?.['data-testid'] === 'agysub-verify-host-bridge').length, 1);
  await findByTestId(card(), 'agysub-cancel-connector').props.onClick();
  assert.match(textOf(card()), /已停止助手/);
  for (const [code, expected] of [['activation-failed', /切到前台/], ['busy', /正在执行任务/], ['connector-already-exists', /已有同名配置/],
    ['connector-tab-timeout', /手动选择 Connectors/], ['connector-prefill-unverified', /Next.*手动重新粘贴/],
    ['connector-form-not-empty', /已有内容/], ['connector-form-unsupported', /表单与预期不同/], ['ax-not-trusted', /手动填写/]]) {
    reply = { ok: false, code, error: 'AXMainWindow RPC /private/tmp/path' };
    await start();
    assert.match(textOf(card()), expected);
    assert.doesNotMatch(textOf(card()), /AXMainWindow|RPC|private\/tmp/);
    assert.ok(findByTestId(card(), 'agysub-copy-bridge-cmd'));
    assert.ok(findByTestId(card(), 'agysub-copy-field-name'));
  }
});

test('connector assistant follows progress and refreshes the green badge on a new handshake', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, card } = localToolsFixture(t, { connectorId: 'tensa-host' });
  store.supportsMethod = supportsSetup;
  let state = { phase: 'idle' };
  store.request = async method => {
    if (method === 'gemini.prepareConnector') state = { phase: 'preparing' };
    return { ok: true, state };
  };
  store.loadStatus = async () => {
    if (state.result === 'connected') Object.assign(store.state.status.macAgentHost, { armed: true, armedSource: 'live' });
    return store.state.status;
  };
  await findByTestId(card(), 'agysub-prepare-connector').props.onClick();
  assert.match(textOf(card()), /正在预填/);
  state = { phase: 'awaiting-user' };
  t.mock.timers.tick(750);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(textOf(card()), /已为你填好/);
  state = { phase: 'done', ok: true, result: 'connected' };
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(card().props['data-state'], 'ready');
  assert.match(textOf(card()), /已连接/);
  assert.equal(findByTestId(card(), 'agysub-cancel-connector'), null);
});

test('embedded surface never invokes setup and native access denial keeps the manual path', async t => {
  const adapter = { embedded: true };
  const { store, card } = localToolsFixture(t, { bridgeCommand: 'node bridge.mjs' }, adapter);
  store.supportsMethod = supportsSetup;
  let requests = 0;
  store.request = async () => {
    requests++;
    throw Object.assign(new Error('private RPC error'), { code: 'forbidden-method' });
  };
  assert.equal(findByTestId(card(), 'agysub-prepare-connector'), null);
  assert.equal(requests, 0);
  adapter.embedded = false;
  adapter.web = true;
  const oldWindow = globalThis.window;
  try {
    globalThis.window = { location: { pathname: '/embed' } };
    assert.equal(findByTestId(card(), 'agysub-prepare-connector'), null);
    assert.equal(requests, 0);
  } finally { globalThis.window = oldWindow; }
  adapter.web = false;
  await findByTestId(card(), 'agysub-prepare-connector').props.onClick();
  assert.match(textOf(card()), /独立本机工作台或 Antigravity 控制台/);
  assert.doesNotMatch(textOf(card()), /private RPC error/);
  assert.equal(findByTestId(card(), 'agysub-copy-bridge-cmd').props.disabled, false);
});

test('reconnecting a live host closes both management panels and shows success even when armed stays true', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, render, card } = localToolsFixture(t, { armed: true, armedSource: 'live' });
  store.supportsMethod = supportsSetup;
  let state = { phase: 'idle' };
  store.request = async method => {
    if (method === 'gemini.prepareConnector') state = { phase: 'awaiting-user' };
    return { ok: true, state };
  };
  const click = id => findByTestId(card(), 'agysub-' + id).props.onClick();
  click('manage-local-tools');
  click('update-local-tools');
  await click('prepare-connector');
  assert.match(textOf(card()), /等待确认/);
  state = { phase: 'done', result: 'connected', ok: true };
  t.mock.timers.tick(750);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(textOf(findByTestId(render(), 'agysub-settings-toast')), '本机工具已连接');
  assert.equal(findByTestId(card(), 'agysub-manage-local-tools').props['aria-expanded'], false);
  click('manage-local-tools');
  assert.equal(findByTestId(card(), 'agysub-update-local-tools').props['aria-expanded'], false);
  assert.equal(findByTestId(card(), 'agysub-prepare-connector'), null);
});

for (const destination of ['health', 'collapsed']) {
  test('active connector setup still polls on ' + destination + ' and syncs the final status', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { store, render, card } = localToolsFixture(t);
    store.supportsMethod = supportsSetup;
    let state = { phase: 'idle' }, polls = 0;
    store.request = async method => {
      if (method === 'gemini.prepareConnector') state = { phase: 'preparing' };
      if (method === 'gemini.connectorSetupStatus') polls++;
      return { ok: true, state };
    };
    store.loadStatus = async () => {
      if (state.result === 'connected') Object.assign(store.state.status.macAgentHost, { armed: true, armedSource: 'live' });
      return store.state.status;
    };
    const toggle = () => findByTestId(render(), 'agysub-backend-toggle-gemini-desktop').props.onClick();
    await findByTestId(card(), 'agysub-prepare-connector').props.onClick();
    assert.match(textOf(card()), /正在预填/);
    if (destination === 'health') settingsPage.open('health');
    else toggle();
    render();
    const before = polls;
    state = { phase: 'awaiting-user' };
    t.mock.timers.tick(750);
    await new Promise(resolve => setImmediate(resolve));
    render();
    assert.equal(polls, before + 1);
    state = { phase: 'done', ok: true, result: 'connected' };
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(polls, before + 2);
    assert.equal(textOf(findByTestId(render(), 'agysub-settings-toast')), '本机工具已连接');
    if (destination === 'health') settingsPage.open('backends');
    else toggle();
    assert.equal(card().props['data-state'], 'ready');
    assert.doesNotMatch(textOf(card()), /等待确认|正在预填/);
  });
}

test('closing management or changing the host clears stale setup errors', async t => {
  const { store, card } = localToolsFixture(t, { armed: true, armedSource: 'persisted' });
  store.supportsMethod = supportsSetup;
  store.request = async method => method === 'gemini.prepareConnector'
    ? { ok: false, code: 'connector-already-exists' } : { state: { phase: 'idle' } };
  const click = id => findByTestId(card(), 'agysub-' + id).props.onClick();
  const open = () => { click('manage-local-tools'); click('update-local-tools'); };
  open();
  await click('prepare-connector');
  assert.match(textOf(card()), /已有同名配置/);
  click('manage-local-tools');
  open();
  assert.doesNotMatch(textOf(card()), /已有同名配置/);
  await click('prepare-connector');
  store.state.status.macAgentHost.armedSource = 'live';
  card();
  assert.equal(findByTestId(card(), 'agysub-manage-local-tools').props['aria-expanded'], false);
  open();
  assert.doesNotMatch(textOf(card()), /已有同名配置/);
});

test('four assistant tones preserve manual controls and a single connection check through retry', async t => {
  const { card, store } = localToolsFixture(t, { bridgeCommand: 'node bridge.mjs', endpointDir: '/tmp/bridge' });
  store.supportsMethod = supportsSetup;
  const replies = [{ code: 'busy' }, { state: { phase: 'preparing' } }, { state: { phase: 'awaiting-user' } }];
  store.request = async method => method === 'gemini.prepareConnector' ? replies.shift()
    : { state: method === 'gemini.cancelConnectorSetup' ? { phase: 'done', code: 'cancelled' } : { phase: 'idle' } };
  const byClass = (tree, name) => findAll(tree, n => n.props?.className === name)[0];
  const checkCard = tone => {
    const tree = card();
    const assistant = byClass(tree, 'asub-tools-assistant');
    assert.equal(assistant.props['data-tone'], tone);
    const manual = byClass(tree, 'asub-tools-manual');
    assert.equal(manual.type, 'details');
    assert.equal(manual.props.open, tone === 'warn');
    assert.equal(manual.children[0].type, 'summary');
    assert.equal(findAll(manual, n => n.type === 'details').length, 3);
    for (const id of ['agysub-copy-field-name', 'agysub-copy-bridge-cmd', 'agysub-copy-sandbox-paths']) {
      assert.equal(findByTestId(manual, id).props.disabled, false);
    }
    assert.equal(findAll(tree, n => n.props?.['data-testid'] === 'agysub-verify-host-bridge').length, 1);
    if (tone === 'info' || tone === 'ok') {
      const group = byClass(assistant, 'asub-tool-buttons');
      assert.deepEqual(group.children.map(textOf), ['检查连接', '取消']);
    }
    return assistant;
  };
  const start = tone => findByTestId(checkCard(tone), 'agysub-prepare-connector');
  assert.match(textOf(checkCard('idle')), /一键自动填表（推荐）.*名称、简介和启动命令.*Always allow.*权限与最终连接均由你本人确认/);
  await start('idle').props.onClick();
  assert.equal(textOf(start('warn')), '重试自动预填');
  await start('warn').props.onClick();
  const preparing = checkCard('info');
  assert.match(textOf(preparing), /请暂时不要切换窗口/);
  await findByTestId(preparing, 'agysub-cancel-connector').props.onClick();
  await start('warn').props.onClick();
  const finish = byClass(checkCard('ok'), 'asub-tools-finish');
  assert.equal(finish.children.length, 3);
  assert.match(textOf(finish), /Allow full file access.*Next.*Connect.*Always allow/);
});

test('management keeps both actions in one group, with legacy guidance outside it', t => {
  const { store, card } = localToolsFixture(t, { armed: true, armedSource: 'live' });
  for (const [source, label] of [['live', '查看配置'], ['legacy-inherited', '更新配置']]) {
    store.state.status.macAgentHost.armedSource = source;
    card();
    findByTestId(card(), 'agysub-manage-local-tools').props.onClick();
    const tree = card();
    const group = findAll(tree, n => n.props?.className === 'asub-tool-buttons')[0];
    assert.deepEqual(group.children.map(textOf), [label, '检查连接']);
    assert.equal(textOf(tree).includes('正在兼容旧版配置'), source === 'legacy-inherited');
    assert.equal(findByTestId(tree, 'agysub-manage-local-tools').props['aria-expanded'], true);
    assert.equal(findByTestId(group, 'agysub-update-local-tools').props['aria-expanded'], false);
  }
});

test('action rows are left aligned in both hosts and title rows retain their own layout', async () => {
  const { NATIVE_STYLES } = await import('../src/ui/native/styles.mjs');
  const web = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/web/styles.css'), 'utf8');
  const rules = (css, selector) => css.split('}').filter(rule => rule.includes(selector + '{')).join('');
  for (const selector of ['.asub-check-detail.asub-tool-action', '.asub-history-actions', '.asub-hist-footer',
    '.asub-isolated-confirm', '.asub-readonly-bar', '.asub-diff-more', '.asub-form-host-bar', '.asub-release-update-row']) {
    const css = rules(NATIVE_STYLES, selector);
    assert.match(css, /justify-content:flex-start/, selector);
    assert.doesNotMatch(css, /space-between|margin-(left|right):auto/, selector);
  }
  assert.match(rules(NATIVE_STYLES, '.asub-tool-buttons'), /inline-flex.*flex-wrap:wrap.*gap:8px/);
  assert.match(rules(NATIVE_STYLES, '.asub-isolated-confirm-hint'), /flex:0 1 auto/);
  assert.doesNotMatch(NATIVE_STYLES, /asub-history-actions \[role=status\]\{margin-right:auto/);
  for (const selector of ['.pref-open', '.asub-form-host-bar']) {
    assert.match(rules(web, selector), /justify-content:flex-start;gap:8px 12px/);
  }
  for (const selector of ['.asub-settings-head', '.asub-health-top', '.asub-setting-row', '.asub-dialog-head', '.asub-release-head-row']) {
    assert.match(rules(NATIVE_STYLES, selector), /justify-content:space-between/, selector);
  }
});
