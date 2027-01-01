import test from 'node:test';
import assert from 'node:assert/strict';

import { storageSegments } from '../src/ui/shared/diagnostics-model.mjs';
import { SETTINGS_PAGES } from '../src/ui/shared/settings-index.mjs';
import { formatSettingsLoadError } from '../src/ui/native/components/settings-view.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';
import { SETTINGS_STYLES } from '../src/ui/native/settings-styles.mjs';
import { HOME_STYLES } from '../src/ui/native/home-styles.mjs';
import { createUnifiedModelPicker } from '../src/ui/shared/unified-model-picker.mjs';
import { createBlockerQuestionCard } from '../src/ui/native/components/blocker-question-card.mjs';
import { createStorageCleanupPanel } from '../src/ui/native/components/storage-cleanup-panel.mjs';
import { createUsageInsightsPanel } from '../src/ui/native/components/usage-insights-panel.mjs';

function createMiniUI() {
  const Fragment = Symbol('Fragment');
  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true)
  });
  const R = {
    Fragment,
    memo: fn => fn,
    useId: () => 'id-1',
    useSyncExternalStore: (_sub, snap) => snap(),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useRef: init => ({ current: init }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn
  };
  const Icon = ({ name }) => h('span', { className: 'mock-icon', 'data-icon': name });
  const Button = ({ children, ...rest }) => h('button', rest, children);
  const renderTree = node => {
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      return renderTree(node.type({ ...(node.props || {}), children: node.children }));
    }
    return {
      ...node,
      children: (node.children || []).map(renderTree).flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true)
    };
  };
  return {
    R,
    h,
    Icon,
    Button,
    render: (Comp, props = {}) => renderTree(h(Comp, props))
  };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const ch of node.children || []) findAll(ch, pred, out);
  return out;
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return (node.children || []).map(textOf).join('');
}

const byTestId = (root, id) => findAll(root, n => n?.props?.['data-testid'] === id);
const hasClass = (node, cls) => String(node?.props?.className || '').split(/\s+/).includes(cls);

test('D1/D12/I2: settings-styles narrow 2x3 borderless grid, high-contrast cache token, separated usage refresh', () => {
  assert.match(SETTINGS_STYLES, /\.asub-settings-tabs\{[^}]*display:grid;grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/);
  assert.match(SETTINGS_STYLES, /\.asub-settings-tabs\{[^}]*position:static/);
  assert.match(SETTINGS_STYLES, /\.asub-settings-tabs button\{[^}]*border:0/);
  assert.match(SETTINGS_STYLES, /--asub-t-1:color-mix\(in srgb,var\(--foreground\) 26%,var\(--card,var\(--background\)\)\)/);
  assert.match(SETTINGS_STYLES, /\.asub-usage-refresh\{[^}]*margin-left:6px/);
});

test('D2: formatSettingsLoadError translates Unsupported RPC method to plain Chinese', () => {
  const msg = formatSettingsLoadError({ message: 'Unsupported RPC method: panel.settings' });
  assert.doesNotMatch(msg, /Unsupported RPC method/i);
  assert.match(msg, /后台服务版本较旧/);
  const fallback = formatSettingsLoadError({});
  assert.match(fallback, /读取配置失败/);
});

test('D3/D5/D6/D9: styles.mjs quota nowrap + 2x2 grid, non-purple storage-4, md table code nowrap, monochrome blocker submit', () => {
  assert.match(NATIVE_STYLES, /@container asub-overview \(max-width:380px\)\{\.asub-quota-strip\{gap:10px 12px\}\.asub-quota-strip\[data-count="4"\]\{grid-auto-flow:row;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/, "only four accounts take two rows");
  assert.match(NATIVE_STYLES, /\.asub-hover-tip\{[^}]*max-width:calc\(100vw - 16px\)[^}]*white-space:normal;overflow-wrap:anywhere/);
  assert.match(NATIVE_STYLES, /--asub-storage-4:#788394/);
  assert.doesNotMatch(NATIVE_STYLES, /#8975cb/i);
  assert.match(NATIVE_STYLES, /\.asub-quota-cell b\{[^}]*white-space:nowrap;flex-shrink:0/);
  assert.match(NATIVE_STYLES, /\.asub-md td code,\.asub-md th code\{[^}]*white-space:nowrap/);
  assert.match(NATIVE_STYLES, /\.asub-blocker-card \.asub-btn-primary\{[^}]*background:var\(--foreground\);color:var\(--background\)/);
});

test('D5/I3: diagnostics-model & storage-cleanup-panel rename Worktrees to 独立工作区 with zero purple and backup note', () => {
  const segs = storageSegments({ worktreesBytes: 2048 });
  const wt = segs[3];
  assert.equal(wt?.[0], '独立工作区');
  assert.equal(wt?.[1], 2048);
  assert.doesNotMatch(String(wt?.[2] || ''), /#8975cb/i);

  const UI = createMiniUI();
  const store = {
    state: { storage: { totalBytes: 1024, worktreesBytes: 1024, worktrees: [{ path: '/tmp/wt1', bytes: 1024, status: 'cleaned' }], backups: [] } },
    subscribe: () => () => {},
    loadStorageInventory: async () => {}
  };
  const StorageCleanupPanel = createStorageCleanupPanel({ R: UI.R, h: UI.h, store });
  const tree = UI.render(StorageCleanupPanel, { focused: true });
  const txt = textOf(tree);
  assert.match(txt, /独立工作区/);
  assert.doesNotMatch(txt, /Worktrees/);
  assert.ok(byTestId(tree, 'agysub-storage-backup-note')[0]);
  assert.match(txt, /超过 7 天的日常备份会自动清理/);
});

test('I1: unified-model-picker deduplicates repeated backend prefix (Claude · Claude Opus 5.6 -> Claude · Opus 5.6)', () => {
  const UI = createMiniUI();
  const { UnifiedModelPicker } = createUnifiedModelPicker({ UI });
  const tree = UI.render(UnifiedModelPicker, {
    form: {
      backend: 'claude',
      choices: [{ key: 'claude', label: 'Claude', enabled: true }],
      profile: { model: 'claude-opus-5-6', modelOverride: true },
      traffic: { tone: 'ok', label: '可用' },
      modelSelect: 'claude-opus-5-6',
      isCustomModel: false,
      customModel: '',
      modelOptions: [{ id: 'claude-opus-5-6', label: 'Claude Opus 5.6', efforts: [] }],
      defaultModelText: 'Claude Opus 5.6',
      effortOptions: [],
      effectiveEffort: ''
    }
  });
  const btn = byTestId(tree, 'agysub-home-model')[0];
  assert.ok(btn);
  const txt = textOf(btn);
  assert.match(txt, /Claude · Opus 5\.6/);
  assert.doesNotMatch(txt, /Claude · Claude/);
});

test('I2: usage-insights-panel refresh button has dedicated asub-usage-refresh class', () => {
  const UI = createMiniUI();
  const store = {
    state: { usage: null, settings: {} },
    subscribe: () => () => {},
    loadUsageInsights: async () => ({ summary: {}, series: [], byModel: [], sessions: [] })
  };
  const UsageInsightsPanel = createUsageInsightsPanel({ R: UI.R, h: UI.h, store });
  const tree = UI.render(UsageInsightsPanel, {});
  const refresh = byTestId(tree, 'agysub-usage-refresh')[0];
  assert.ok(refresh);
  assert.ok(hasClass(refresh, 'asub-usage-refresh'));
});

test('I5: settings-index removes extra space and home-styles has narrow 2-line attention layout', () => {
  const storage = SETTINGS_PAGES.find(p => p.id === 'storage');
  assert.match(storage.desc, /独立工作区占了多少/);
  assert.doesNotMatch(storage.desc, /独立工作区\s+占了多少/);
  assert.match(HOME_STYLES, /@container asub-home \(max-width:360px\)/);
  assert.match(HOME_STYLES, /@container asub-page \(max-width:920px\)\{/);
});

test('I6: blocker-question-card uses plain 等待你答复 heading', () => {
  const UI = createMiniUI();
  const Card = createBlockerQuestionCard({ R: UI.R, h: UI.h });
  const tree = UI.render(Card, {
    sessionId: 's1',
    runId: 'r1',
    blocker: {
      questionId: 'q1',
      questions: [{ id: 'q1', question: '请选择', options: [{ id: 'a', label: 'A', description: '方案 A' }] }]
    },
    sendPrompt: async () => true,
    fill: () => {}
  });
  const txt = textOf(tree);
  assert.match(txt, /等待你答复/);
  assert.doesNotMatch(txt, /子代理等待答复/);
});
