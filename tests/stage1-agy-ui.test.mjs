import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BACKEND_COLOR_FAMILY,
  BACKEND_FULL_LABEL,
  BACKEND_LABEL,
  resolveStepDisplay
} from '../src/ui/shared/status-meta.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import {
  BACKEND_KEYS,
  createSettingsView
} from '../src/ui/native/components/settings-view.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import {
  checkResumePermissionTransition,
  createSharedWidgets
} from '../src/ui/native/shared.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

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
    cloneElement(el, props, ...children) {
      if (!el || typeof el !== 'object') return el;
      return {
        ...el,
        props: { ...(el.props || {}), ...(props || {}) },
        children: children.length
          ? children.flat(Infinity).filter(c => c != null && c !== false && c !== true)
          : el.children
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
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot();
    },
    memo(comp) {
      return comp;
    }
  };

  function expand(node, path = 'root') {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((c, idx) => expand(c, `${path}[${idx}]`));
    if (node.type === R.Fragment) {
      return { type: 'fragment', props: {}, children: (node.children || []).map((c, idx) => expand(c, `${path}.f${idx}`)) };
    }
    if (typeof node.type === 'function') {
      const key = node.props?.key != null ? `k:${node.props.key}` : node.type.name || 'fn';
      const id = `${path}/${key}`;
      const prevId = currentId;
      const prevIdx = hookIdx;
      currentId = id;
      hookIdx = 0;
      const out = node.type({ ...(node.props || {}), children: node.children });
      currentId = prevId;
      hookIdx = prevIdx;
      return expand(out, id);
    }
    return {
      type: node.type,
      props: node.props || {},
      children: (node.children || []).map((c, idx) => expand(c, `${path}.${idx}`))
    };
  }

  return { R, expand };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const n of node) findAll(n, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  for (const c of node.children || []) findAll(c, pred, out);
  return out;
}

function findByTestId(node, id) {
  return findAll(node, n => n?.props?.['data-testid'] === id)[0] || null;
}

function textOf(node) {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return (node.children || []).map(textOf).join('');
  return '';
}

function walkMjsFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkMjsFiles(full, out);
    else if (name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

test('Native UI v7 iron rules: zero forbidden APIs, zero node:* imports, overview & docked invariants intact', () => {
  const nativeDir = join(REPO_ROOT, 'src/ui/native');
  const files = walkMjsFiles(nativeDir);
  assert.ok(files.length >= 6);

  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /\b(innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML)\b/, `${file} must not use raw HTML injection`);
    assert.doesNotMatch(src, /\b(globalThis|window)\.confirm\s*\(/, `${file} must not call confirm()`);
    assert.doesNotMatch(src, /\buiToken\b/, `${file} must not reference uiToken`);
    assert.doesNotMatch(src, /from\s+['"]node:/, `${file} must not import node:*`);
    assert.doesNotMatch(src, /(setAttribute|removeAttribute)\s*\(\s*['"]data-agy-powertools-root['"]|dataset\.agyPowertoolsRoot/, `${file} must not mutate data-agy-powertools-root`);
    if (!file.endsWith('/index.mjs')) {
      assert.doesNotMatch(src, /data-agy-powertools-root/, `${file} must not reference data-agy-powertools-root`);
    }
  }

  assert.match(NATIVE_STYLES, /\[data-agysub-root="overview-subagents"\]\{[^}]*order:9999/);
  assert.doesNotMatch(NATIVE_STYLES, /\.asub-ov-attention\b/);
  const overviewSrc = readFileSync(join(nativeDir, 'components/overview-and-aux.mjs'), 'utf8');
  assert.doesNotMatch(overviewSrc, /asub-ov-attention/);
});

test('agy metadata, emerald brand anchor, @container 2x2 health grid, and orbital SVG icon', () => {
  assert.equal(BACKEND_LABEL.agy, 'Antigravity');
  assert.equal(BACKEND_FULL_LABEL.agy, 'Antigravity CLI');
  assert.equal(BACKEND_COLOR_FAMILY.agy, 'emerald');
  assert.equal(BACKEND_COLOR_FAMILY['gemini-desktop'], 'emerald');
  assert.deepEqual(BACKEND_KEYS, ['claude', 'codex', 'agy', 'gemini-desktop']);

  // Brand token reuses emerald (--asub-brand-gemini)
  assert.match(NATIVE_STYLES, /--asub-brand-agy:var\(--asub-brand-gemini\)/);
  assert.match(NATIVE_STYLES, /\[class\*="asub-"\]\[data-backend="agy"\]\{--asub-brand:var\(--asub-brand-agy\)\}/);

  // @container 2x2 grid + .asub-health-sub + collapsible card header styles
  assert.match(NATIVE_STYLES, /\.asub-page\{[^}]*container:asub-page\/inline-size/);
  assert.match(NATIVE_STYLES, /@container asub-page \(min-width:560px\)\{\.asub-health-grid\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\);gap:12px\}\}/);
  assert.match(NATIVE_STYLES, /@container asub-page \(max-width:559px\)\{\.asub-health-grid\{grid-template-columns:1fr;gap:10px\}\}/);
  assert.match(NATIVE_STYLES, /\.asub-health-sub\{[^}]*font-size:11\.5px[^}]*var\(--muted-foreground\)[^}]*text-overflow:ellipsis/);
  assert.match(NATIVE_STYLES, /\.asub-inset-toggle\{/);

  // Orbital SVG icon in bindings + BackendChip distinction
  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React: R });
  const Widgets = createSharedWidgets(UI);

  const orbitEl = expand(R.createElement(UI.Icon, { name: 'agy_orbit', size: 14 }));
  assert.equal(orbitEl.type, 'svg');
  assert.equal(orbitEl.props.viewBox, '0 0 20 20');
  assert.equal(orbitEl.props.fill, 'none');
  assert.equal(orbitEl.props.stroke, 'currentColor');
  assert.equal(orbitEl.props.strokeWidth, 1.6);
  assert.equal(orbitEl.props.strokeLinecap, 'round');
  assert.ok(findAll(orbitEl, n => n.type === 'ellipse').length >= 1, 'orbital icon should include elliptical orbit ring');
  assert.ok(findAll(orbitEl, n => n.type === 'circle').length >= 1, 'orbital icon should include floating star core');

  const agyChip = expand(R.createElement(Widgets.BackendChip, { backend: 'agy' }));
  const geminiChip = expand(R.createElement(Widgets.BackendChip, { backend: 'gemini-desktop' }));
  assert.equal(textOf(agyChip), 'Antigravity');
  assert.equal(textOf(geminiChip), 'Gemini');
  assert.equal(agyChip.props['data-has-icon'], undefined);
  assert.equal(geminiChip.props['data-has-icon'], undefined);
  assert.equal(findAll(agyChip, n => n.type === 'svg').length, 0);
  assert.equal(findAll(geminiChip, n => n.type === 'svg').length, 0);
  const agyMark = expand(R.createElement(Widgets.BackendMark, { backend: 'agy', running: true }));
  assert.equal(agyMark.props.className, 'asub-backend-dot');
  assert.equal(agyMark.props['data-backend'], 'agy');
  assert.equal(agyMark.props['data-running'], 'true');

  // Permission lock on resume for agy
  const lockCheck = checkResumePermissionTransition('agy', 'workspace-exec', 'full-access');
  assert.equal(lockCheck.allowed, false);
  assert.match(lockCheck.message, /Antigravity CLI 权限在启动时锁定/);
});

test('SettingsView: 4-backend 2x2 health cards, legacy missing agy fallback, default model, effort, and collapse behavior', async () => {
  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React: R });
  const saves = [];

  // Deliberately omit platforms.agy to verify defensive fallback on legacy settings
  const store = {
    state: {
      settings: {
        version: 1,
        global: {
          defaultBackend: 'codex',
          permissionCeiling: 'full-access',
          defaultPermission: 'workspace-exec',
          allowCallerModelOverride: true,
          maxConcurrent: 6
        },
        platforms: {
          claude: { enabled: true, defaultModel: 'claude-opus-5-5', defaultEffort: 'high', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access' },
          codex: { enabled: true, defaultModel: 'gpt-5.4', defaultEffort: 'high', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access' },
          'gemini-desktop': { enabled: true, defaultModel: 'neon', defaultEffort: '', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access', maxConcurrent: 2, autoLaunch: true }
        },
        worktree: { copyDependencies: [] }
      },
      modelCatalog: {
        agy: [
          { id: 'gemini-3-pro', label: 'Gemini 3 Pro', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
          { id: 'gemini-pro-orchestrator', label: 'Orchestrator', efforts: [] }
        ]
      },
      probes: {
        claude: { available: true, version: '2.1.0' },
        codex: { available: true, version: '0.40.0' },
        agy: { available: false, error: 'command not found: agy' },
        'gemini-desktop': { available: true, version: '1.2.0' }
      },
      probing: false,
      probeError: '',
      status: null
    },
    subscribe: () => () => {},
    getRevision: () => 1,
    getSliceVersion: () => 1,
    loadSettings: async () => {},
    loadProbes: async () => {},
    loadStatus: async () => {},
    saveSettings: async settings => { saves.push(settings); }
  };

  const { SettingsView } = createSettingsView({ UI, store });
  settingsPage.open('health');
  let tree = expand(R.createElement(SettingsView, {}));

  // Health cards order & subtitles
  const healthCards = findAll(tree, n => String(n?.props?.className || '').includes('asub-health-card'));
  assert.deepEqual(healthCards.map(c => c.props['data-backend']), ['claude', 'codex', 'agy', 'gemini-desktop']);

  const agyHealth = findByTestId(tree, 'agysub-health-agy');
  assert.match(textOf(agyHealth), /Antigravity CLI/);
  assert.match(textOf(agyHealth), /Antigravity 的命令行版本/);
  assert.match(textOf(agyHealth), /没有找到 Antigravity CLI，请先安装并登录/);
  assert.ok(findAll(agyHealth, n => String(n?.props?.className || '').includes('asub-backend-dot') && n?.props?.['data-backend'] === 'agy').length >= 1, 'agy health card should render unified emerald dot');

  const geminiHealth = findByTestId(tree, 'agysub-health-gemini-desktop');
  assert.match(textOf(geminiHealth), /后台操作 Gemini 桌面应用/);

  // Global default backend select includes agy
  settingsPage.open('global');
  tree = expand(R.createElement(SettingsView, {}));
  const defaultBackendSelect = findAll(tree, n => n.type === 'select' && n.props.value === 'codex')[0];
  assert.ok(defaultBackendSelect, 'global defaultBackend select should exist');
  const defaultBackendValues = findAll(defaultBackendSelect, n => n.type === 'option').map(o => o.props.value);
  assert.ok(defaultBackendValues.includes('agy'));

  settingsPage.open('backends');
  tree = expand(R.createElement(SettingsView, {}));
  // Unavailable non-default agy card starts collapsed; installed cards start expanded
  const agyCardCollapsed = findByTestId(tree, 'agysub-backend-card-agy');
  const codexCard = findByTestId(tree, 'agysub-backend-card-codex');
  assert.equal(agyCardCollapsed.props['data-collapsed'], 'true');
  assert.equal(codexCard.props['data-collapsed'], undefined);

  // Clicking the collapse toggle expands the agy card for editing
  const agyToggle = findByTestId(tree, 'agysub-backend-toggle-agy');
  assert.ok(agyToggle, 'agy toggle button should exist');
  agyToggle.props.onClick();
  tree = expand(R.createElement(SettingsView, {}));

  const agyCardExpanded = findByTestId(tree, 'agysub-backend-card-agy');
  assert.equal(agyCardExpanded.props['data-collapsed'], undefined);

  // Verify agy model dropdown first option is 'default' ('跟随 agy 全局默认') + catalog model
  const agyModelSelect = findAll(agyCardExpanded, n => n.type === 'select' && n.props['aria-label'] === 'Antigravity CLI 默认模型')[0];
  assert.ok(agyModelSelect, 'agy model select should exist');
  assert.equal(agyModelSelect.props.value, 'default');
  const agyModelOptions = findAll(agyModelSelect, n => n.type === 'option');
  assert.equal(agyModelOptions[0].props.value, 'default');
  assert.equal(textOf(agyModelOptions[0]), '跟随 agy 全局默认');
  assert.equal(agyModelOptions[1].props.value, 'gemini-3-pro');

  // The CLI default offers the full catalog, including none.
  const agyEffortSelect = findAll(agyCardExpanded, n => n.type === 'select' && n.props['aria-label'] === 'Antigravity CLI 默认推理强度')[0];
  assert.ok(agyEffortSelect, 'agy effort select should exist');
  const agyEffortValues = findAll(agyEffortSelect, n => n.type === 'option').map(o => o.props.value);
  assert.deepEqual(agyEffortValues, ['', 'none', 'low', 'medium', 'high', 'xhigh', 'max']);

  const renderSettings = () => expand(R.createElement(SettingsView, {}));
  const concurrency = () => findByTestId(tree, 'agysub-agy-max-concurrent');
  assert.equal(concurrency().props.value, '3');
  assert.match(textOf(agyCardExpanded), /最大并发数（1–32）/);
  const agyHelper = findByTestId(agyCardExpanded, 'agysub-agy-helper-note');
  assert.ok(agyHelper);
  assert.match(textOf(agyHelper), /纯后台命令行运行/);
  assert.match(textOf(agyHelper), /权限在任务开始时锁定/);

  agyEffortSelect.props.onChange({ target: { value: 'none' } });
  tree = renderSettings();
  const select = label => findAll(tree, n => n.type === 'select' && n.props['aria-label'] === label)[0];
  assert.equal(select('Antigravity CLI 默认推理强度').props.value, 'none');
  select('Antigravity CLI 默认模型').props.onChange({ target: { value: 'gemini-pro-orchestrator' } });
  tree = renderSettings();
  const disabledEffort = select('Antigravity CLI 默认推理强度');
  assert.equal(disabledEffort.props.disabled, true);
  assert.equal(disabledEffort.props.value, '');
  assert.deepEqual(findAll(disabledEffort, n => n.type === 'option').map(textOf), ['当前模型不支持推理档位']);

  concurrency().props.onChange({ target: { value: '24' } });
  tree = renderSettings();
  findByTestId(tree, 'agysub-settings-save').props.onClick();
  await Promise.resolve();
  assert.equal(saves.at(-1).platforms.agy.maxConcurrent, 24);
  assert.equal(saves.at(-1).platforms.agy.defaultEffort, '');

  tree = renderSettings();
  concurrency().props.onChange({ target: { value: '99' } });
  tree = renderSettings();
  concurrency().props.onBlur();
  tree = renderSettings();
  assert.equal(concurrency().props.value, '32');
  concurrency().props.onChange({ target: { value: '' } });
  tree = renderSettings();
  concurrency().props.onBlur();
  tree = renderSettings();
  assert.equal(concurrency().props.value, '3');
  select('Antigravity CLI 默认模型').props.onChange({ target: { value: 'default' } });
  tree = renderSettings();
  assert.equal(select('Antigravity CLI 默认推理强度').props.disabled, false);
  assert.equal(select('Antigravity CLI 默认推理强度').props.value, '');
});

test('WorkspaceView: agy full telemetry/thinking/tools, disabled fork in docked menu, permission caption, and gemini-desktop approval text', () => {
  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React: R });
  const Widgets = createSharedWidgets(UI);

  const agySession = {
    sessionId: 'agy_sess_1',
    backend: 'agy',
    backendSessionId: 'native_agy_1',
    title: 'AGY 架构审查',
    model: 'gemini-3-pro',
    effort: 'high',
    permission: 'workspace-exec',
    status: 'completed',
    latestRunId: 'run_agy_1',
    latestRunStatus: 'completed',
    contextWindow: { usedTokens: 42000, effectiveMaxTokens: 200000, usedPercent: 21 },
    usage: { inputTokens: 32000, outputTokens: 10000, cacheReadTokens: 16000, totalTokens: 42000, elapsedMs: 5000 }
  };

  const geminiSession = {
    sessionId: 'gd_sess_1',
    backend: 'gemini-desktop',
    title: 'Gemini 桌面任务',
    model: 'neon',
    permission: 'workspace-exec',
    status: 'running',
    latestRunId: 'run_gd_1',
    latestRunStatus: 'running',
    latestStatusPhase: 'waiting_approval',
    latestStatusLine: '等待审批'
  };

  const makeStore = (sessions, detailsMap, runEventsMap) => ({
    state: {
      sessions,
      details: detailsMap,
      runEvents: runEventsMap,
      runPrompts: new Map(),
      queuedBySession: new Map(),
      settings: { global: { permissionCeiling: 'full-access' }, platforms: { agy: { permissionCeiling: 'full-access' } } }
    },
    subscribe: () => () => {},
    getRevision: () => 1,
    getSliceVersion: () => 1,
    getRunVersion: () => 1,
    isDetailLoading: () => false,
    loadSessionDetail: async () => {},
    refreshSessions: async () => {},
    request: async () => ({})
  });

  // 1) Test agy docked workspace: orbit icon, telemetry/thinking/tools, disabled fork in ⋯ menu, permission popover
  const agyDetails = new Map([
    ['agy_sess_1', {
      session: agySession,
      runs: [{
        runId: 'run_agy_1',
        turnIndex: 0,
        status: 'completed',
        permission: 'workspace-exec',
        prompt: '审查 UI 改动',
        durationMs: 5000,
        usage: { inputTokens: 32000, outputTokens: 10000, cacheReadTokens: 16000, speedTps: 72, contextTokens: 42000, contextWindow: 200000 }
      }],
      latestRunEvents: [
        { itemId: 'th-1', type: 'thinking_done', status: 'done', payload: { text: '先检查样式表与图标定义' } },
        { itemId: 'tc-1', type: 'tool_call', status: 'done', payload: { name: 'fs_read', target: 'src/ui/native/styles.mjs' } },
        { itemId: 'tx-1', type: 'text_done', status: 'done', payload: { text: '全部检查通过。' } }
      ]
    }]
  ]);
  const agyStore = makeStore([agySession], agyDetails, new Map());
  const { SubagentWorkspaceView } = createWorkspaceView({
    UI,
    Widgets,
    store: agyStore,
    adapter: { currentConversationId: () => '' },
    WorktreeInspector: () => null
  });

  let tree = expand(R.createElement(SubagentWorkspaceView, { initialSessionId: 'agy_sess_1', mode: 'docked' }));
  // Docked header must NOT contain 展开全屏
  const header = findByTestId(tree, 'agysub-ws-header');
  assert.doesNotMatch(textOf(header), /展开全屏/);
  assert.match(textOf(findByTestId(tree, 'agysub-workspace-model')), /AGY/);
  // Unified activity trace summary + output render; expanding reveals thinking & tool details
  assert.match(textOf(tree), /已完成 1 项操作（读 1）/);
  assert.match(textOf(tree), /全部检查通过/);
  const traceHead = findAll(tree, n => String(n?.props?.className || '').includes('asub-trace-head'))[0];
  assert.ok(traceHead, 'agy turn should render unified activity trace head');
  traceHead.props.onClick({ preventDefault() {} });
  tree = expand(R.createElement(SubagentWorkspaceView, { initialSessionId: 'agy_sess_1', mode: 'docked' }));
  assert.match(textOf(tree), /先检查样式表与图标定义/);
  assert.match(textOf(tree), /src\/ui\/native\/styles\.mjs/);
  // Context ring & speed dial triggers render
  const metricBtns = findAll(tree, n => String(n?.props?.className || '').includes('asub-metric-btn'));
  assert.ok(metricBtns.length >= 2, 'context ring and speed dial buttons should render for agy');
  assert.ok(metricBtns.some(b => textOf(b).includes('%') && findAll(b, n => n.type === 'svg' && n.props.viewBox === '0 0 18 18').length === 1));
  assert.ok(metricBtns.some(b => findAll(b, n => n.type === 'svg' && n.props.viewBox === '0 0 24 24').length === 1));

  // Open docked ⋯ menu and verify fork is disabled with exact agy reason
  const moreBtn = findByTestId(tree, 'agysub-ws-more');
  assert.ok(moreBtn);
  moreBtn.props.onClick();
  tree = expand(R.createElement(SubagentWorkspaceView, { initialSessionId: 'agy_sess_1', mode: 'docked' }));
  const forkItem = findByTestId(tree, 'agysub-ws-more-fork');
  assert.ok(forkItem);
  assert.equal(forkItem.props.disabled, true);
  assert.match(textOf(forkItem), /Antigravity CLI 会话暂不支持分叉/);

  // Open permission popover and verify agy caption
  const permTrigger = findByTestId(tree, 'agysub-perm-trigger');
  assert.ok(permTrigger);
  permTrigger.props.onClick();
  tree = expand(R.createElement(SubagentWorkspaceView, { initialSessionId: 'agy_sess_1', mode: 'docked' }));
  assert.match(textOf(tree), /Antigravity CLI 权限在启动时锁定；如需变更请新建会话/);

  // 2) Test gemini-desktop waiting_approval refined copy
  const gdDetails = new Map([
    ['gd_sess_1', {
      session: geminiSession,
      runs: [{
        runId: 'run_gd_1',
        turnIndex: 0,
        status: 'running',
        permission: 'workspace-exec',
        prompt: '执行检查'
      }],
      latestRunEvents: [
        { itemId: 'status_line', type: 'status_line', payload: { phase: 'waiting_approval', text: '等待审批' } }
      ]
    }]
  ]);
  const gdStore = makeStore([geminiSession], gdDetails, new Map());
  const { SubagentWorkspaceView: GdWorkspaceView } = createWorkspaceView({
    UI,
    Widgets,
    store: gdStore,
    adapter: { currentConversationId: () => '' },
    WorktreeInspector: () => null
  });
  const gdTree = expand(R.createElement(GdWorkspaceView, { key: 'gd', initialSessionId: 'gd_sess_1', mode: 'docked' }));
  const statusLine = findByTestId(gdTree, 'agysub-ws-status-line');
  assert.ok(statusLine);
  assert.equal(textOf(statusLine), '等待 Gemini Desktop 审批…');
  const liveTone = tree => findAll(tree, n => n.props?.className === 'asub-live')[0]?.props['data-tone'];
  assert.equal(liveTone(gdTree), 'warn');

  // Approved: the live status_line is back to running while the loaded detail session (and the
  // summary row before its refresh) still say waiting_approval -> the stale approval card must go.
  const approvedSummary = { ...geminiSession, latestStatusPhase: 'waiting_approval', latestStatusLine: '等待审批' };
  const approvedDetails = new Map([['gd_sess_1', {
    ...gdDetails.get('gd_sess_1'),
    session: { ...geminiSession, latestStatusPhase: 'waiting_approval' },
    latestRunEvents: [{ itemId: 'status_line', type: 'status_line', payload: { phase: 'running', text: 'Gemini Desktop 审批弹窗已关闭，继续执行…' } }]
  }]]);
  const { SubagentWorkspaceView: ApprovedView } = createWorkspaceView({
    UI, Widgets, store: makeStore([approvedSummary], approvedDetails, new Map()),
    adapter: { currentConversationId: () => '' }, WorktreeInspector: () => null
  });
  const approvedTree = expand(R.createElement(ApprovedView, { key: 'gd-approved', initialSessionId: 'gd_sess_1', mode: 'docked' }));
  const approvedLine = findByTestId(approvedTree, 'agysub-ws-status-line');
  assert.equal(textOf(approvedLine), '正在继续任务…');
  assert.doesNotMatch(textOf(approvedTree), /等待 Gemini Desktop 审批|US\.app/);
  assert.notEqual(liveTone(approvedTree), 'warn');

  // An unresolved cancellation requires a second click in the fullscreen workspace, too.
  geminiSession.status = 'cancel_unconfirmed';
  geminiSession.latestRunStatus = 'cancel_unconfirmed';
  gdDetails.get('gd_sess_1').runs[0].status = 'cancel_unconfirmed';
  const archiveCalls = [];
  gdStore.request = async (...args) => { archiveCalls.push(args); };
  const fullscreen = () => expand(R.createElement(GdWorkspaceView, {
    key: 'gd-fullscreen', initialSessionId: 'gd_sess_1', mode: 'fullscreen'
  }));
  const archiveButton = (view, label) => findAll(view, n => n.props?.['aria-label'] === label)[0];
  archiveButton(fullscreen(), '归档').props.onClick();
  assert.deepEqual(archiveCalls, []);
  archiveButton(fullscreen(), '再次点击确认归档').props.onClick();
  assert.deepEqual(archiveCalls, [['sessions.archive', { sessionId: 'gd_sess_1', archived: true }]]);
});

test('resolveStepDisplay retroactively infers readable targets from stored args for legacy agy tool events', () => {
  const webDisp = resolveStepDisplay({
    type: 'tool_call_update',
    status: 'ok',
    payload: {
      name: 'search_web',
      args: { query: '"2-3 Trees" OpenDSA deletion', domain: 'opendsa-server.cs.vt.edu' },
      durationMs: 6530
    }
  });
  assert.equal(webDisp.target, '"2-3 Trees" OpenDSA deletion @ opendsa-server.cs.vt.edu');

  const findDisp = resolveStepDisplay({
    type: 'tool_call_update',
    status: 'ok',
    payload: {
      name: 'find_by_name',
      args: { Pattern: '*.mjs', SearchDirectory: '/repo/src' }
    }
  });
  assert.equal(findDisp.target, '*.mjs @ /repo/src');

  const readDisp = resolveStepDisplay({
    type: 'tool_call_update',
    status: 'ok',
    payload: {
      name: 'read_file',
      args: { Path: '/repo/src/index.mjs', StartLine: 12, EndLine: 45 }
    }
  });
  assert.equal(readDisp.target, '/repo/src/index.mjs:12-45');
});

test('Overview tooltip normalizes stale cancelling text on interrupted sessions and submission-unknown card avoids duplicate copy', () => {
  const { R, expand } = createMiniReact();
  const UI = createUiKit({
    React: R,
    components: {
      Button: ({ children, ...p }) => R.createElement('button', p, children),
      Icon: ({ name }) => R.createElement('i', { 'data-icon': name })
    }
  });
  const Widgets = createSharedWidgets(UI);

  // 1) OverviewSubagents tooltip on interrupted row with stale "正在中止运行…" must render "已停止".
  const interruptedSession = {
    sessionId: 'gd_stopped_1',
    conversationId: 'conv_main',
    backend: 'gemini-desktop',
    model: 'neon',
    title: 'F03 早停回滚',
    status: 'interrupted',
    latestRunId: 'run_stopped_1',
    latestRunStatus: 'interrupted',
    latestStatusPhase: 'error',
    latestStatusLine: '正在中止运行…',
    updatedAt: Date.now()
  };
  const makeStore = (sessions, details = new Map()) => ({
    state: {
      sessions,
      status: { backendHealth: {} },
      details,
      runEvents: new Map(),
      runPrompts: new Map(),
      queuedBySession: new Map(),
      activeRuns: 0,
      unviewedCompletedIds: new Set(),
      pendingWorktrees: [],
      settings: null
    },
    subscribe: () => () => {},
    subscribeSlices: () => () => {},
    getRevision: () => 0,
    getSliceVersion: () => 0,
    getRunVersion: () => 0,
    getRunEventsGeneration: () => 0,
    isDetailLoading: () => false,
    markSessionViewed() {},
    loadSessionDetail: async () => null,
    loadSettings: async () => null
  });
  const { OverviewSubagents } = createHostSurfaces({
    UI,
    Widgets,
    store: makeStore([interruptedSession]),
    adapter: { currentConversationId: () => 'conv_main' },
    SubagentWorkspaceView: () => null,
    actions: { openInAuxPane() {}, navigateSubagents() {} }
  });
  const ovTree = expand(R.createElement(OverviewSubagents, { key: 'ov-stopped' }));
  const rowBtn = findAll(ovTree, n => n.props?.className === 'asub-ov-row')[0];
  assert.ok(rowBtn, 'interrupted overview row rendered');
  assert.match(rowBtn.props.title, /\n已停止$/);
  assert.doesNotMatch(rowBtn.props.title, /正在中止运行/);

  // 2) Workspace submission-unknown card: clear Gemini Desktop branching steps, no redundant sentText, labeled error code.
  const unknownSession = {
    sessionId: 'gd_unknown_1',
    backend: 'gemini-desktop',
    model: 'neon',
    permission: 'read-only',
    title: '投递待核实任务',
    status: 'failed',
    latestRunId: 'run_unknown_1',
    latestRunStatus: 'failed',
    updatedAt: Date.now()
  };
  const unknownDetails = new Map([['gd_unknown_1', {
    session: unknownSession,
    runs: [{
      runId: 'run_unknown_1',
      turn: 1,
      backend: 'gemini-desktop',
      model: 'neon',
      permission: 'read-only',
      status: 'failed',
      errorCode: 'submission-unknown',
      errorMessage: null,
      finalText: '没能确认这条消息是否已发到 Gemini 桌面端，已停止自动重发。请打开 Gemini 桌面端查看左侧最新对话。',
      promptSummary: '读取 code.txt'
    }],
    latestRunEvents: [{
      itemId: 'ev_1',
      type: 'delivery_warning',
      payload: { code: 'failure-evidence', sent: 'unknown', stage: 'send', phase: 'after-send' }
    }]
  }]]);
  const { SubagentWorkspaceView } = createWorkspaceView({
    UI,
    Widgets,
    store: makeStore([unknownSession], unknownDetails),
    adapter: { currentConversationId: () => '' },
    WorktreeInspector: () => null
  });
  const wsTree = expand(R.createElement(SubagentWorkspaceView, { key: 'ws-unknown', initialSessionId: 'gd_unknown_1', mode: 'docked' }));
  const alertNode = findAll(wsTree, n => n.props?.role === 'alert')[0];
  assert.ok(alertNode, 'failure alert rendered');
  const alertText = textOf(alertNode);
  assert.match(alertText, /没能确认这条消息是否已发到 Gemini 桌面端/);
  assert.doesNotMatch(alertText, /不确定消息有没有发出/);
  assert.match(alertText, /请先打开 Gemini 桌面端，查看左侧最新对话/);
  assert.match(alertText, /1\..*不要重复发送/);
  assert.match(alertText, /2\..*新开任务重发/);
  assert.match(alertText, /错误码：submission-unknown/);
  assert.doesNotMatch(textOf(wsTree), /已停止自动重发/, 'boilerplate finalText must not duplicate alert card');
});
