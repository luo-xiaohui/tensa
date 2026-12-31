import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  formatMacAgentHostDetails,
  formatMacAgentHostSummary,
  geminiChecks
} from '../src/ui/shared/diagnostics-model.mjs';
import {
  SETTINGS_PAGES,
  createSettingsIndex,
  settingsPage
} from '../src/ui/shared/settings-index.mjs';
import { RELEASE_STYLES, renderReleaseInfo } from '../src/ui/shared/release-info.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { PLUGIN_VERSION, RELEASES } from '../src/shared/release.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function createMiniReact() {
  const instances = new Map();
  let currentId = null;
  let hookIdx = 0;

  function ensureInstance(id) {
    let inst = instances.get(id);
    if (!inst) {
      inst = { states: [], refs: [], memos: [], effects: [] };
      instances.set(id, inst);
    }
    return inst;
  }

  const R = {
    Fragment: Symbol.for('mini.fragment'),
    createElement(type, props, ...children) {
      return {
        type,
        props: props || {},
        children: children.flat(Infinity).filter(c => c != null && c !== false && c !== true)
      };
    },
    useState(init) {
      const inst = ensureInstance(currentId);
      const i = hookIdx++;
      if (!(i in inst.states)) inst.states[i] = typeof init === 'function' ? init() : init;
      return [
        inst.states[i],
        next => {
          inst.states[i] = typeof next === 'function' ? next(inst.states[i]) : next;
        }
      ];
    },
    useRef(init) {
      const inst = ensureInstance(currentId);
      const i = hookIdx++;
      if (!(i in inst.refs)) inst.refs[i] = { current: init };
      return inst.refs[i];
    },
    useMemo(fn, deps) {
      const inst = ensureInstance(currentId);
      const i = hookIdx++;
      const prev = inst.memos[i];
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        inst.memos[i] = { value: fn(), deps };
      }
      return inst.memos[i].value;
    },
    useCallback(fn) {
      return fn;
    },
    useEffect(fn, deps) {
      const inst = ensureInstance(currentId);
      const i = hookIdx++;
      const prev = inst.effects[i];
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        inst.effects[i] = { fn, deps, pending: true, cleanup: prev?.cleanup };
      }
    },
    useLayoutEffect(fn, deps) {
      return R.useEffect(fn, deps);
    },
    useSyncExternalStore(_sub, getSnap) {
      return getSnap();
    }
  };

  function expand(node, path = 'root') {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${path}.${idx}`));
    if (node.type === R.Fragment) return expand(node.children, `${path}.frag`);
    if (typeof node.type === 'function') {
      const prevId = currentId;
      const prevIdx = hookIdx;
      currentId = `${path}:${node.type.name || 'fn'}`;
      hookIdx = 0;
      const out = node.type({ ...(node.props || {}), children: node.children });
      currentId = prevId;
      hookIdx = prevIdx;
      return expand(out, `${path}>`);
    }
    return {
      ...node,
      children: (node.children || []).map((child, idx) => expand(child, `${path}.${idx}`))
    };
  }

  function flushEffects() {
    for (const inst of instances.values()) {
      for (const eff of inst.effects) {
        if (eff && eff.pending) {
          eff.pending = false;
          if (typeof eff.cleanup === 'function') eff.cleanup();
          eff.cleanup = eff.fn();
        }
      }
    }
  }

  return { R, expand, flushEffects };
}

function findNode(tree, predicate) {
  if (!tree || typeof tree !== 'object') return null;
  if (Array.isArray(tree)) {
    for (const item of tree) {
      const found = findNode(item, predicate);
      if (found) return found;
    }
    return null;
  }
  if (predicate(tree)) return tree;
  for (const child of tree.children || []) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return null;
}

function findByTestId(tree, testId) {
  return findNode(tree, n => n.props?.['data-testid'] === testId);
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return (node.children || []).map(textOf).join('');
}

function makeStore(overrides = {}) {
  const settings = {
    global: {
      defaultBackend: 'codex',
      permissionCeiling: 'full-access',
      defaultPermission: 'workspace-exec',
      maxConcurrent: 6,
      desktopNotifications: 'blockers'
    },
    platforms: {
      claude: { enabled: true, defaultModel: '', defaultEffort: '', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access', cacheTtl: 'native-1h' },
      codex: { enabled: true, defaultModel: '', defaultEffort: '', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access', serviceTier: '' },
      agy: { enabled: true, defaultModel: 'default', defaultEffort: '', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access', maxConcurrent: 3 },
      'gemini-desktop': {
        enabled: true,
        defaultModel: '',
        defaultEffort: '',
        defaultPermission: 'workspace-exec',
        permissionCeiling: 'full-access',
        maxConcurrent: 2,
        autoLaunch: true,
        desktopDriver: 'native',
        hostMode: 'builtin',
        hostConnectorId: 'mac-agent-host',
        autoImages: true,
        structuredDelivery: true,
        launchGuards: { launcherAppPath: '', requireTunPrefix: '', timezoneFile: '' }
      }
    }
  };
  const state = {
    settings,
    probes: {
      claude: { available: true, version: '2.1.0' },
      codex: { available: true, version: '0.110.0' },
      agy: { available: true, version: '1.0.0' },
      'gemini-desktop': {
        available: true,
        version: 'built-in (Gemini 1.159.4)',
        checks: {
          clashTun: { ok: true, prefix: '198.18.' },
          aiTz: { ok: true, tz: 'America/Los_Angeles', timezoneFile: '~/.config/ai-tz' },
          launcher: { ok: true, launcherAppPath: '/Applications/Gemini.app' },
          nativeBinary: { ok: true, reason: 'stamp-verified' },
          accessibility: { ok: true, axTrusted: true },
          macAgentHost: {
            ok: true,
            mode: 'builtin',
            armed: true,
            port: 49210,
            portMode: 'dynamic',
            persistenceMode: 'conditional-keepalive',
            upgradeReady: true,
            activeSessions: 2,
            activeRuns: 1,
            bridgePath: '~/.local/share/tensa/bridge.mjs'
          }
        }
      }
    },
    probing: false,
    probeError: '',
    status: { version: PLUGIN_VERSION, buildId: 'abcdef123456', pid: 12345 },
    modelCatalog: {},
    sessions: [],
    ...overrides.state
  };
  return {
    state,
    subscribe: () => () => {},
    getRevision: () => 0,
    emit: () => {},
    loadSettings: async () => state.settings,
    loadProbes: async () => state.probes,
    loadStatus: async () => state.status,
    saveSettings: async next => { state.settings = next; return { ok: true }; },
    supportsMethod: method => ['update.status', 'update.check', 'notifications.test'].includes(method),
    request: overrides.request || (async () => ({ ok: true }))
  };
}

test('diagnostics-model translates geminiChecks semantically and exports structured formatMacAgentHostDetails', () => {
  const hostInfo = {
    ok: true,
    mode: 'builtin',
    armed: true,
    port: 49210,
    portMode: 'dynamic',
    persistenceMode: 'conditional-keepalive',
    upgradeReady: true,
    activeSessions: 2,
    activeRuns: 1,
    bridgePath: '~/.local/share/tensa/bridge.mjs'
  };

  // Legacy concise string summary remains intact
  const legacySummary = formatMacAgentHostSummary(hostInfo);
  assert.match(legacySummary, /内置主机/);
  assert.match(legacySummary, /动态端口 49210/);
  assert.match(legacySummary, /活跃会话 2/);

  // New structured details
  const details = formatMacAgentHostDetails(hostInfo);
  assert.equal(details.ok, true);
  assert.equal(details.tone, 'ok');
  assert.equal(details.summary, '已就绪');
  assert.deepEqual(details.kpis, [
    { key: 'activeSessions', label: '活跃会话', value: 2 },
    { key: 'activeRuns', label: '活跃任务', value: 1 }
  ]);
  assert.ok(details.techItems.some(t => t.key === 'port' && t.value === '动态端口 49210'));
  assert.ok(details.techItems.some(t => t.key === 'persistence' && t.value === '常驻中 · 可热升级'));
  assert.ok(details.techItems.some(t => t.key === 'bridgePath'));

  // Semantic translation in geminiChecks
  const res = geminiChecks({
    checks: {
      clashTun: { ok: true, prefix: '198.18.' },
      aiTz: { ok: true, tz: 'America/Los_Angeles', timezoneFile: '~/.config/ai-tz' },
      launcher: { ok: true, launcherAppPath: '/Applications/Gemini.app' },
      nativeBinary: { ok: true, reason: 'stamp-verified' },
      accessibility: { ok: true, axTrusted: true },
      macAgentHost: hostInfo
    }
  });
  const byKey = Object.fromEntries(res.items.map(it => [it.key, it]));
  assert.equal(byKey.clashTun.label, '虚拟网卡代理');
  assert.match(byKey.clashTun.detail, /已匹配 198\.18\.\* 网段/);
  assert.equal(byKey.aiTz.label, '时区配置');
  assert.equal(byKey.aiTz.meta, '~/.config/ai-tz');
  assert.equal(byKey.aiTz.detail, 'America/Los_Angeles');
  assert.equal(byKey.nativeBinary.label, '原生桌面辅助组件');
  assert.equal(byKey.nativeBinary.detail, '签名校验通过');
  assert.equal(byKey.accessibility.label, '辅助功能权限');
  assert.equal(byKey.accessibility.detail, '已授权');
  assert.equal(byKey.macAgentHost.detail, '已就绪');
});

test('SettingsIndex opens one page at a time, marks it, and offers the way home and back', () => {
  settingsPage.open('health');
  const { R, expand } = createMiniReact();
  const SettingsIndex = createSettingsIndex(R);
  const went = [];
  const render = () => expand(R.createElement(SettingsIndex, {
    onHome: () => went.push('home'), onBack: () => went.push('back'), status: { text: 'v1', ok: true }
  }));
  const item = id => findNode(render(), n => n.props?.['data-section'] === id);
  assert.deepEqual(SETTINGS_PAGES.map(p => p.label), ['运行状态', '用量', '默认策略', '后端配置', '磁盘空间', '高级']);
  assert.equal(item('health').props['aria-current'], 'page');
  item('usage').props.onClick();
  assert.equal(settingsPage.id, 'usage');
  assert.equal(item('usage').props['aria-current'], 'page');
  assert.equal(item('health').props['aria-current'], undefined);
  settingsPage.open('nowhere');
  assert.equal(settingsPage.id, 'usage', 'an unknown page is ignored');
  findNode(render(), n => n.type === 'button' && textOf(n) === 'Tensa').props.onClick();
  findNode(render(), n => n.type === 'button' && textOf(n) === '返回').props.onClick();
  assert.deepEqual(went, ['home', 'back']);
  settingsPage.flag(true);
  assert.ok(findNode(item('health'), n => n.props?.['data-testid'] === 'agysub-diagnostics-dot'));
  settingsPage.flag(false);
});

test('SettingsView renders usage on its own page, structured deep checks, streamlined gemini card, and sticky save across tabs', async () => {
  const { R, expand, flushEffects } = createMiniReact();
  const calls = [];
  const store = makeStore({
    request: async (method, params) => {
      calls.push([method, params]);
      if (method === 'update.status' && params?.autoCheckDaily === false) {
        return { ok: false, error: '写入失败' };
      }
      if (method === 'notifications.test') {
        return { ok: true };
      }
      return { ok: true, autoCheckDaily: true };
    }
  });
  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store });

  const show = page => { settingsPage.open(page); return expand(R.createElement(SettingsView, {})); };
  let tree = show('health');
  flushEffects();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(findNode(tree, n => n.props?.id === 'pref-usage'), null);
  assert.ok(findNode(show('usage'), n => n.props?.id === 'pref-usage'));
  tree = show('health');

  // Deep checks use .asub-disclosure + .asub-check-grid + .asub-status-dot without bare ✓ or !
  const checksEl = findByTestId(tree, 'agysub-gemini-checks');
  assert.ok(checksEl.props.className.includes('asub-disclosure'));
  const checkGrid = findNode(checksEl, n => n.props?.className === 'asub-check-grid');
  assert.ok(checkGrid, 'deep checks must render CSS Grid .asub-check-grid');
  const checksText = textOf(checksEl);
  assert.ok(!checksText.includes('✓ ') && !checksText.includes('! '), 'deep checks must not use bare ✓ or ! prefixes');
  assert.ok(checksText.includes('原生桌面辅助组件'));
  assert.ok(checksText.includes('签名校验通过'));

  // Gemini compat items folded into bottom disclosure; terminology unified
  tree = show('backends');
  const compatDisclosure = findByTestId(tree, 'agysub-gemini-compat-disclosure');
  assert.ok(compatDisclosure, 'gemini-desktop low-freq items must be folded into agysub-gemini-compat-disclosure');
  assert.ok(textOf(compatDisclosure).startsWith('高级'));

  const fullText = textOf(tree);
  assert.ok(!fullText.includes('挡位'), 'typo 挡位 must be fixed to 档位');
  assert.ok(!fullText.includes('自动补图'), 'the picture setting has one name');
  assert.ok(!fullText.includes('(--effort)') && !fullText.includes('（--effort）'));
  assert.ok(!fullText.includes('(serviceTier)') && !fullText.includes('（serviceTier）'));
  assert.ok(!fullText.includes('(native-1h)') && !fullText.includes('（native-1h）'));
  assert.ok(!fullText.includes('(useLegacyBridgeDir)') && !fullText.includes('（useLegacyBridgeDir）'));

  // The store migrates existing files. A missing UI value defaults to quiet mode.
  assert.equal(findByTestId(tree, 'agysub-gemini-mode-off').props.checked, true);
  assert.ok(!findByTestId(tree, 'agysub-gemini-folder-access'));
  findByTestId(tree, 'agysub-gemini-mode-connected').props.onChange();
  tree = expand(R.createElement(SettingsView, {}));
  assert.equal(findByTestId(tree, 'agysub-gemini-folder-access').props.value, 'workspace');
  assert.ok(findByTestId(tree, 'agysub-gemini-folder-access-readonly'));
  findByTestId(tree, 'agysub-gemini-mode-off').props.onChange();
  tree = expand(R.createElement(SettingsView, {}));
  assert.ok(!findByTestId(tree, 'agysub-gemini-folder-access'));
  assert.ok(!findByTestId(tree, 'agysub-gemini-folder-access-readonly'));

  // Daily auto update has no immediate-effect badge.
  assert.equal(findByTestId(show('global'), 'agysub-immediate-badge'), null);
  assert.equal(findByTestId(show('health'), 'agysub-immediate-badge'), null);
  tree = show('backends');

  // Dirty sticky bar remains visible when switching to diagnostics tab
  const autoImagesSwitch = findByTestId(tree, 'agysub-gemini-auto-images');
  autoImagesSwitch.props.onClick();
  assert.equal(findByTestId(tree, 'agysub-gemini-process-patrol').props['aria-checked'], false, 'off until the user asks for it');
  assert.equal(findByTestId(tree, 'agysub-gemini-process-patrol-sec'), null);
  findByTestId(tree, 'agysub-gemini-process-patrol').props.onClick();
  tree = expand(R.createElement(SettingsView, {}));
  assert.equal(findByTestId(tree, 'agysub-gemini-process-patrol-sec').props.value, '30');
  findByTestId(tree, 'agysub-gemini-process-patrol-sec').props.onChange({ target: { value: '5' } });
  tree = expand(R.createElement(SettingsView, {}));
  findByTestId(tree, 'agysub-gemini-process-patrol-sec').props.onBlur();
  tree = expand(R.createElement(SettingsView, {}));
  assert.equal(findByTestId(tree, 'agysub-gemini-process-patrol-sec').props.value, '10', 'kept within what the service accepts');
  tree = expand(R.createElement(SettingsView, {}));
  assert.ok(findByTestId(tree, 'agysub-settings-sticky-save'));

  tree = show('health');
  assert.ok(findByTestId(tree, 'agysub-settings-sticky-save'), 'unsaved changes stay in sight on every page');

  // Test notification inline feedback
  tree = show('global');
  const testNotifBtn = findByTestId(tree, 'agysub-test-notification');
  assert.ok(testNotifBtn);
  testNotifBtn.props.onClick();
  await new Promise(r => setTimeout(r, 0));
  tree = expand(R.createElement(SettingsView, {}));
  const notifFeedback = findByTestId(tree, 'agysub-test-notification-feedback');
  assert.equal(textOf(notifFeedback), '已发送测试通知');
});

test('release-info layers Beta history in collapsible group, uses h2, v-prefix, .asub-release-actions, and focus-visible', () => {
  const { R } = createMiniReact();
  const tree = renderReleaseInfo(
    R.createElement,
    { version: PLUGIN_VERSION, buildId: '1234567890' },
    RELEASES,
    {
      updateInfo: {
        hasUpdate: true,
        currentVersion: PLUGIN_VERSION,
        latest: { version: '1.1.0', releaseUrl: 'https://example.com/release' },
        activeRuns: 1,
        upgradeReady: false
      },
      onCheckUpdate: () => {},
      onCopyUpgrade: () => {},
      onDismissUpdate: () => {}
    }
  );

  // Summary bar has v-prefix and .asub-release-actions
  const summary = findNode(tree, n => n.props?.className === 'asub-release-summary');
  assert.ok(textOf(summary).includes(`v${PLUGIN_VERSION}`));
  const actions = findNode(summary, n => n.props?.className === 'asub-release-actions');
  assert.ok(actions, 'right-side actions must be wrapped in .asub-release-actions');

  // Dialog uses h2 title
  const h2Title = findNode(tree, n => n.type === 'h2' && n.props?.className === 'asub-release-title');
  assert.ok(h2Title, 'dialog title must be <h2>');

  // Beta group is collapsible <details> while keeping all beta entries in DOM
  const betaGroup = findByTestId(tree, 'agysub-release-beta-group');
  assert.ok(betaGroup && betaGroup.type === 'details');
  assert.ok(textOf(betaGroup).includes('历史 Beta 版本'));
  assert.ok(textOf(betaGroup).includes(RELEASES[RELEASES.length - 1].items[0].text));

  // Busy note has no bare '! '
  const busyNote = findByTestId(tree, 'agysub-update-busy-note');
  assert.ok(!textOf(busyNote).includes('! '));

  // Styles remove hardcoded #b45309, use --asub-scrim backdrop, and include :focus-visible
  assert.ok(!RELEASE_STYLES.includes('#b45309'));
  assert.ok(RELEASE_STYLES.includes('var(--asub-scrim'));
  assert.ok(RELEASE_STYLES.includes('.asub-release-update-btn:focus-visible'));
});

test('styles.mjs defines unified Wave 1 tokens, reusable classes, focus rings, and passes redlines', () => {
  // Tokens
  assert.match(NATIVE_STYLES, /--asub-ctx-warn:#9a5b00/);
  assert.match(NATIVE_STYLES, /--asub-ctx-warn:#e0a34b/);
  assert.match(NATIVE_STYLES, /--asub-brand-agy:var\(--asub-brand-gemini\)/);
  assert.equal(NATIVE_STYLES.match(/--asub-brand-agy:/g).length, 1, 'dark theme inherits the Gemini alias');
  for (const n of [1, 2, 3, 4]) {
    assert.match(NATIVE_STYLES, new RegExp(`--asub-storage-${n}:`));
  }

  // Required Wave 1 classes
  for (const cls of [
    '.asub-disclosure-summary',
    '.asub-check-grid',
    '.asub-check-row',
    '.asub-hist-mark',
    '.asub-host-card',
    '.asub-host-kpis',
    '.asub-host-kpi',
    '.asub-table-scroll',
    '.asub-usage-legend',
    '.asub-storage-empty',
    '.asub-storage-result[data-tone=',
    '.asub-queue-textarea',
    '.asub-action-error-close',
    '.asub-release-group-head',
    '.asub-release-actions'
  ]) {
    assert.ok(NATIVE_STYLES.includes(cls), `styles.mjs must define ${cls}`);
  }

  // Focus rings & daemon-chip-btn touch target
  for (const sel of [
    '.asub-storage-btn:focus-visible',
    '.asub-settings-tabs button):focus-visible',
    '.asub-diagnostics-hint:focus-visible',
    '.asub-daemon-chip-btn:focus-visible',
    '.asub-usage-session-row):focus-visible'
  ]) {
    assert.ok(NATIVE_STYLES.includes(sel), `styles.mjs must define ${sel}`);
  }
  assert.match(NATIVE_STYLES, /\.asub-daemon-chip-btn\{[^}]*min-height:24px;font-size:11px/);

  // Redlines across all 5 modified source files
  const ownedFiles = [
    'src/ui/shared/diagnostics-model.mjs',
    'src/ui/shared/settings-index.mjs',
    'src/ui/shared/release-info.mjs',
    'src/ui/native/components/settings-view.mjs',
    'src/ui/native/styles.mjs'
  ];
  for (const rel of ownedFiles) {
    const src = readFileSync(join(ROOT, rel), 'utf8');
    assert.ok(!/\binnerHTML\b/.test(src), `${rel}: forbidden innerHTML`);
    assert.ok(!/\bdangerouslySetInnerHTML\b/.test(src), `${rel}: forbidden dangerouslySetInnerHTML`);
    assert.ok(!/backdrop-filter/.test(src), `${rel}: forbidden backdrop-filter`);
    assert.ok(!/\bwindow\.confirm\b/.test(src), `${rel}: forbidden window.confirm`);
    assert.ok(!/['"]node:/.test(src), `${rel}: forbidden node:* import`);
    assert.ok(!src.includes('\u26A0'), `${rel}: forbidden bare warning symbol`);
  }
});
