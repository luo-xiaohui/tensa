import assert from 'node:assert/strict';
import test from 'node:test';

import { createUiKit } from '../src/ui/native/bindings.mjs';
import {
  GEMINI_DESKTOP_DRIVER_OPTIONS,
  buildGeminiDiagnostics,
  createSettingsView,
  normalizeGeminiDesktopDriver
} from '../src/ui/native/components/settings-view.mjs';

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
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return (node.children || []).map(textOf).join('');
  return '';
}

function createStore({ geminiOverrides = {}, probeOverrides = {}, probing = false, probeError = '' } = {}) {
  const saves = [];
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
          agy: { enabled: true, defaultModel: 'default', defaultEffort: '', defaultPermission: 'workspace-exec', permissionCeiling: 'full-access', maxConcurrent: 3 },
          'gemini-desktop': {
            enabled: true,
            defaultModel: 'neon',
            defaultEffort: '',
            defaultPermission: 'workspace-exec',
            permissionCeiling: 'full-access',
            maxConcurrent: 2,
            autoLaunch: true,
            ...geminiOverrides
          }
        },
        worktree: { copyDependencies: [] }
      },
      probes: {
        claude: { available: true, version: '2.1.0' },
        codex: { available: true, version: '0.40.0' },
        agy: { available: true, version: '1.0.0' },
        'gemini-desktop': { available: true, version: '1.3.0', ...probeOverrides }
      },
      probing,
      probeError,
      status: null
    },
    subscribe: () => () => {},
    getRevision: () => 1,
    getSliceVersion: () => 1,
    loadSettings: async () => {},
    loadProbes: async () => {},
    loadStatus: async () => {},
    saveSettings: async settings => {
      saves.push(structuredClone(settings));
      store.state.settings = {
        ...store.state.settings,
        ...structuredClone(settings),
        version: (store.state.settings.version || 1) + 1
      };
    }
  };
  return { store, saves };
}

test('normalizeGeminiDesktopDriver and GEMINI_DESKTOP_DRIVER_OPTIONS enforce auto/cua/native contract', () => {
  assert.deepEqual(
    GEMINI_DESKTOP_DRIVER_OPTIONS.map(o => o.value),
    ['auto', 'cua', 'native']
  );
  assert.match(GEMINI_DESKTOP_DRIVER_OPTIONS[0].label, /CUA/);
  assert.doesNotMatch(GEMINI_DESKTOP_DRIVER_OPTIONS[2].label, /实验/);
  assert.match(GEMINI_DESKTOP_DRIVER_OPTIONS[2].label, /原生驱动/);

  assert.equal(normalizeGeminiDesktopDriver('auto'), 'auto');
  assert.equal(normalizeGeminiDesktopDriver('  NATIVE '), 'native');
  assert.equal(normalizeGeminiDesktopDriver('CUA'), 'cua');
  assert.equal(normalizeGeminiDesktopDriver('unknown'), 'auto');
  assert.equal(normalizeGeminiDesktopDriver(''), 'auto');
  assert.equal(normalizeGeminiDesktopDriver(null), 'auto');
});

test('buildGeminiDiagnostics reflects driver, toggles, probe health, and error detail', () => {
  const ready = buildGeminiDiagnostics({
    policy: {},
    probe: { available: true, version: '1.4.2' }
  });
  assert.equal(ready.driver, 'auto');
  assert.equal(ready.autoImages, true);
  assert.equal(ready.structuredDelivery, true);
  assert.equal(ready.detail, '');
  const inline = buildGeminiDiagnostics({ policy:{}, probe:{available:true,
    lastMetrics:{inlineResult:true,startupMs:2500,lockMs:50,attachmentMs:0,approvals:0,pickupMs:8}} });
  assert.match(inline.detail, /单次文件交付/);
  assert.deepEqual(
    ready.chips.map(c => [c.key, c.label, c.tone]),
    [
      ['status', '就绪 v1.4.2', 'ok'],
      ['driver', '驱动 auto（原生优先）', 'ok'],
      ['auto-images', '自动附图 开', 'ok'],
      ['structured-delivery', '结构化交付 开', 'ok']
    ]
  );

  const experimental = buildGeminiDiagnostics({
    policy: { desktopDriver: 'native', autoImages: false, structuredDelivery: false },
    probe: { available: false, error: '未检测到辅助功能权限' }
  });
  assert.equal(experimental.detail, '未检测到辅助功能权限');
  assert.deepEqual(
    experimental.chips.map(c => [c.key, c.label, c.tone]),
    [
      ['status', '未就绪', 'warn'],
      ['driver', '驱动 Native', 'ok'],
      ['auto-images', '自动附图 关', 'muted'],
      ['structured-delivery', '结构化交付 关', 'muted']
    ]
  );

  const autoWithNativeProbe = buildGeminiDiagnostics({
    policy: { desktopDriver: 'auto' },
    probe: { available: true, version: '1.4.2', activeDriver: 'native' }
  });
  assert.equal(autoWithNativeProbe.chips[1].label, '驱动 auto → 原生驱动');
  assert.equal(autoWithNativeProbe.chips[1].tone, 'ok');

  const probingState = buildGeminiDiagnostics({ policy: { desktopDriver: 'cua' }, probing: true });
  assert.equal(probingState.chips[0].label, '探测中');
  assert.equal(probingState.chips[0].tone, 'muted');
  assert.equal(probingState.chips[1].label, '驱动 CUA');
});

test('Gemini settings UI renders compact diagnostics, desktopDriver/autoImages/structuredDelivery defaults, concise note, and saves updates', async () => {
  const prevDoc = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  try {
    const { R, expand } = createMiniReact();
    const UI = createUiKit({ React: R });
    const { store, saves } = createStore();
    const { SettingsView } = createSettingsView({ UI, store });
    const render = () => expand(R.createElement(SettingsView, {}));

    let tree = render();
    const geminiCard = findByTestId(tree, 'agysub-backend-card-gemini-desktop');
    assert.ok(geminiCard);

    // Compact diagnostics strip reuses .asub-daemon-strip / .asub-daemon-chip
    const diagStrip = findByTestId(geminiCard, 'agysub-gemini-diagnostics');
    assert.ok(diagStrip);
    assert.ok(diagStrip.props.className.includes('asub-daemon-strip'));
    assert.equal(textOf(findByTestId(diagStrip, 'agysub-gemini-diag-status')), '就绪 v1.3.0');
    assert.equal(textOf(findByTestId(diagStrip, 'agysub-gemini-diag-driver')), '驱动 auto（原生优先）');
    assert.equal(textOf(findByTestId(diagStrip, 'agysub-gemini-diag-images')), '自动附图 开');
    assert.equal(textOf(findByTestId(diagStrip, 'agysub-gemini-diag-delivery')), '结构化交付 开');

    // desktopDriver select defaults to auto, lists auto/cua/native
    const driverSelect = findByTestId(geminiCard, 'agysub-gemini-desktop-driver');
    assert.ok(driverSelect);
    assert.equal(driverSelect.props.className, 'asub-field');
    assert.equal(driverSelect.props.value, 'auto');
    const optionValues = findAll(driverSelect, n => n.type === 'option').map(n => n.props.value);
    assert.deepEqual(optionValues, ['auto', 'cua', 'native']);

    // autoImages & structuredDelivery default to true
    const autoImagesSwitch = findByTestId(geminiCard, 'agysub-gemini-auto-images');
    const structuredSwitch = findByTestId(geminiCard, 'agysub-gemini-structured-delivery');
    assert.equal(autoImagesSwitch.props['aria-checked'], true);
    assert.equal(structuredSwitch.props['aria-checked'], true);

    // Concise helper note covers zero-config attachments, max 3 image rounds, no resend on unknown delivery
    const engineNote = findByTestId(geminiCard, 'agysub-gemini-engine-note');
    assert.ok(engineNote);
    assert.equal(engineNote.props.className, 'asub-setting-helper');
    const noteText = textOf(engineNote);
    assert.match(noteText, /免配置附件/);
    assert.match(noteText, /(?:附图|补图)最多\s*3\s*轮/);
    assert.match(noteText, /投递状态未知时不自动重发/);

    // Switch driver to native, toggle both switches off, and save
    driverSelect.props.onChange({ target: { value: 'native' } });
    tree = render();
    assert.equal(findByTestId(tree, 'agysub-gemini-desktop-driver').props.value, 'native');
    assert.equal(textOf(findByTestId(tree, 'agysub-gemini-diag-driver')), '驱动 Native');
    assert.equal(findByTestId(tree, 'agysub-gemini-diag-driver').props['data-tone'], 'ok');

    findByTestId(tree, 'agysub-gemini-auto-images').props.onClick();
    findByTestId(tree, 'agysub-gemini-structured-delivery').props.onClick();
    tree = render();
    assert.equal(findByTestId(tree, 'agysub-gemini-auto-images').props['aria-checked'], false);
    assert.equal(findByTestId(tree, 'agysub-gemini-structured-delivery').props['aria-checked'], false);
    assert.equal(textOf(findByTestId(tree, 'agysub-gemini-diag-images')), '自动附图 关');
    assert.equal(textOf(findByTestId(tree, 'agysub-gemini-diag-delivery')), '结构化交付 关');

    findByTestId(tree, 'agysub-settings-save').props.onClick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(saves.length, 1);
    assert.equal(saves[0].platforms['gemini-desktop'].desktopDriver, 'native');
    assert.equal(saves[0].platforms['gemini-desktop'].autoImages, false);
    assert.equal(saves[0].platforms['gemini-desktop'].structuredDelivery, false);

    // Switch driver to cua and save again
    findByTestId(tree, 'agysub-gemini-desktop-driver').props.onChange({ target: { value: 'cua' } });
    tree = render();
    assert.equal(textOf(findByTestId(tree, 'agysub-gemini-diag-driver')), '驱动 CUA');
    assert.equal(findByTestId(tree, 'agysub-gemini-diag-driver').props['data-tone'], 'ok');
    findByTestId(tree, 'agysub-settings-save').props.onClick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(saves.length, 2);
    assert.equal(saves[1].platforms['gemini-desktop'].desktopDriver, 'cua');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Gemini settings UI adapts to web mode and narrow-screen layout constraints', () => {
  const prevDoc = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  try {
    const { R, expand } = createMiniReact();
    const UI = createUiKit({ React: R });
    const { store } = createStore({
      probeOverrides: { available: false, error: 'Custom Gemini.app 未运行（需开启辅助功能权限）' }
    });
    const { SettingsView } = createSettingsView({
      UI,
      store,
      adapter: { web: true }
    });
    const tree = expand(R.createElement(SettingsView, {}));

    // Web section anchor preserved
    const backendsSec = findAll(tree, n => n.type === 'section' && n.props?.id === 'pref-backends')[0];
    assert.ok(backendsSec);

    // Expand gemini-desktop card (default-collapsed when probe unavailable and not defaultBackend)
    const toggleBtn = findByTestId(tree, 'agysub-backend-toggle-gemini-desktop');
    assert.ok(toggleBtn);
    toggleBtn.props.onClick();
    const expanded = expand(R.createElement(SettingsView, {}));

    const diagStrip = findByTestId(expanded, 'agysub-gemini-diagnostics');
    assert.ok(diagStrip);
    assert.ok(diagStrip.props.className.includes('asub-gemini-diag-strip'));

    const diagRow = findAll(diagStrip, n => n.props?.className === 'asub-daemon-strip-row')[0];
    assert.ok(diagRow);

    const detail = findByTestId(diagStrip, 'agysub-gemini-diag-detail');
    assert.ok(detail);
    assert.match(textOf(detail), /Custom Gemini\.app/);

    const driverSelect = findByTestId(expanded, 'agysub-gemini-desktop-driver');
    assert.ok(driverSelect);

    const engineNote = findByTestId(expanded, 'agysub-gemini-engine-note');
    assert.ok(engineNote);
    assert.equal(engineNote.props.className, 'asub-setting-helper');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Gemini diagnostics separate busy retries from the UI queue, omitting unused counters',()=>{
  const render = m => buildGeminiDiagnostics({policy:{},probe:{available:true,lastMetrics:{
    startupMs:5000,lockMs:1100,attachmentMs:0,approvals:0,...m
  }}}).detail;
  assert.doesNotMatch(render({}),/忙碌|附图|NaN/);
  assert.match(render({busyWaitMs:1500,busyRetries:2}),/等待界面 1.1 秒 · 会话忙碌等待 1.5 秒（2 次）/);
});

test('an unconfirmed attachment is never shown as a zero-second success',()=>{
  const {detail}=buildGeminiDiagnostics({policy:{},probe:{available:true,lastMetrics:{
    startupMs:0,lockMs:0,attachmentMs:0,approvals:0,attachmentIssue:'no-effect'
  }}});
  assert.match(detail,/未检测到附件/);
  assert.doesNotMatch(detail,/上次投递/);
});
