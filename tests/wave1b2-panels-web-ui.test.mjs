import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';

import { createStorageCleanupPanel } from '../src/ui/native/components/storage-cleanup-panel.mjs';
import { createUsageInsightsPanel } from '../src/ui/native/components/usage-insights-panel.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';
import { createQuotaReminder } from '../src/ui/native/components/quota-reminder.mjs';
import { backendDisplayName, USAGE_INSIGHTS_METHOD } from '../src/ui/shared/usage-insights-model.mjs';
import {
  BACKEND_LABELS,
  CopyableCommand,
  PanelSettings,
  backendLabel,
  geminiPanelHealth,
  permLabel
} from '../src/ui/web/navigation.mjs';
import { createMiniReact, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = rel => readFileSync(join(REPO_ROOT, rel), 'utf8');

// ---------------------------------------------------------------------------
// 1. StorageCleanupPanel: zero-bytes empty bar, CSS tokens, empty groups, result tones & readable list
// ---------------------------------------------------------------------------
test('StorageCleanupPanel shows empty state for all-zero totals, uses --asub-storage-{1..4}, hides empty group actions, and classifies ok/warn/danger results', async () => {
  const { R, expand, flushEffects } = createMiniReact();
  const emptyInventory = {
    scannedAt: Date.now(),
    totals: {
      dbBytes: 0,
      walBytes: 0,
      dailyBackupBytes: 0,
      reclaimableBackupsBytes: 0,
      worktreesBytes: 0
    },
    worktrees: [],
    backups: []
  };
  let nextCleanupResult = { ok: true, freedBytesTotal: 1024, deleted: [{ id: 'wt:a' }], skipped: [], failed: [] };
  const store = {
    state: {
      status: { storage: { ...emptyInventory.totals } },
      storageInventory: null
    },
    supportsMethod: () => true,
    loadStorageInventory: async () => {
      store.state.storageInventory = emptyInventory;
      return emptyInventory;
    },
    cleanupWorktrees: async () => nextCleanupResult,
    cleanupBackups: async () => nextCleanupResult
  };

  const Panel = createStorageCleanupPanel({ R, h: R.createElement, store });
  const render = (props = { focused: true }) => expand(R.createElement(Panel, props));
  const flush = async () => { render(); flushEffects(); await Promise.resolve(); await Promise.resolve(); };

  // 1) All bytes === 0 -> placeholder instead of blank bar, legend uses --asub-storage-{1..4}
  await flush();
  let tree = render();
  const emptyBar = findByTestId(tree, 'agysub-storage-empty');
  assert.ok(emptyBar, 'should render .asub-storage-empty when all categories have 0 bytes');
  assert.equal(emptyBar.props.className, 'asub-storage-empty');
  assert.match(textOf(emptyBar), /当前暂无可统计占用/);
  assert.equal(findAll(tree, n => n.props?.className === 'asub-storage-bar').length, 0);

  const legendDots = findAll(tree, n => n.type === 'i' && String(n.props?.style?.backgroundColor || '').includes('--asub-storage-'));
  assert.equal(legendDots.length, 4);
  for (let i = 0; i < 4; i++) {
    assert.match(legendDots[i].props.style.backgroundColor, new RegExp(`var\\(--asub-storage-${i + 1},`));
  }

  // 2) Empty groups show 暂无可清理项 and hide meaningless disabled buttons
  for (const key of ['worktrees', 'backups']) {
    const grp = findByTestId(tree, 'agysub-storage-' + key);
    assert.ok(grp);
    assert.match(textOf(findByTestId(grp, 'agysub-storage-' + key + '-empty')), /暂无可清理项/);
    assert.equal(findByTestId(grp, 'agysub-storage-' + key + '-safe'), null);
    assert.equal(findByTestId(grp, 'agysub-storage-' + key + '-batch'), null);
  }

  // 3) Populated inventory -> bar uses --asub-storage-{1..4} and cleanup results classify ok / warn / danger
  const populated = {
    scannedAt: Date.now(),
    totals: { dbBytes: 512, walBytes: 0, dailyBackupBytes: 256, reclaimableBackupsBytes: 128, worktreesBytes: 64 },
    worktrees: [{ id: 'wt:clean', dirName: 'clean', state: 'clean', deletable: true, bytes: 64 }],
    backups: []
  };
  store.state.storageInventory = populated;
  tree = render();
  const barSpans = findAll(tree, n => n.props?.className === 'asub-storage-bar')[0]?.children || [];
  assert.equal(barSpans.length, 4);
  assert.match(barSpans[0].props.style.backgroundColor, /var\(--asub-storage-1,/);
  assert.match(barSpans[3].props.style.backgroundColor, /var\(--asub-storage-4,/);

  // Trigger ok result
  nextCleanupResult = { ok: true, freedBytesTotal: 64, deleted: [{ id: 'wt:clean' }], skipped: [], failed: [] };
  findByTestId(tree, 'agysub-storage-delete-wt:clean').props.onClick();
  tree = render();
  await findByTestId(tree, 'agysub-storage-confirm').props.onClick();
  tree = render();
  let resEl = findByTestId(tree, 'agysub-storage-result');
  assert.equal(resEl.props['data-tone'], 'ok');
  assert.equal(findByTestId(tree, 'agysub-storage-result-list'), null);

  // Trigger warn result (partial / skipped with code -> readable Chinese reason)
  nextCleanupResult = {
    ok: true,
    freedBytesTotal: 64,
    deleted: [{ id: 'wt:clean' }],
    skipped: [{ id: 'wt:active', code: 'E_WORKTREE_ACTIVE' }],
    failed: []
  };
  findByTestId(tree, 'agysub-storage-delete-wt:clean').props.onClick();
  tree = render();
  await findByTestId(tree, 'agysub-storage-confirm').props.onClick();
  tree = render();
  resEl = findByTestId(tree, 'agysub-storage-result');
  assert.equal(resEl.props['data-tone'], 'warn');
  const warnList = findByTestId(tree, 'agysub-storage-result-list');
  assert.ok(warnList, 'issues should render as a readable list');
  assert.match(textOf(warnList), /会话运行中，无法清理/);
  assert.doesNotMatch(textOf(warnList), /E_WORKTREE_ACTIVE/);

  // Trigger danger result (failed with 0 freed & 0 deleted)
  nextCleanupResult = {
    ok: false,
    freedBytesTotal: 0,
    deleted: [],
    skipped: [],
    failed: [{ id: 'wt:clean', code: 'E_PATH_ESCAPE' }]
  };
  findByTestId(tree, 'agysub-storage-delete-wt:clean').props.onClick();
  tree = render();
  await findByTestId(tree, 'agysub-storage-confirm').props.onClick();
  tree = render();
  resEl = findByTestId(tree, 'agysub-storage-result');
  assert.equal(resEl.props['data-tone'], 'danger');
  assert.match(textOf(resEl), /路径超出允许范围，已拦截/);
});

// ---------------------------------------------------------------------------
// 2. UsageInsightsPanel & model: scroll wrapper, legend + peak, aria-pressed, copy & unified backend names
// ---------------------------------------------------------------------------
test('UsageInsightsPanel wraps table in .asub-table-scroll, renders .asub-usage-legend with peak, sets aria-pressed, updates copy, and unifies backend names', async () => {
  assert.equal(backendDisplayName('claude'), 'Claude Code');
  assert.equal(backendDisplayName('codex'), 'OpenAI Codex');
  assert.equal(backendDisplayName('agy'), 'Antigravity CLI');
  assert.equal(backendDisplayName('gemini-desktop'), 'Gemini Desktop');

  const { R, expand, flushEffects } = createMiniReact();
  const payload = {
    range: { days: 30, sinceMs: new Date(2026, 10, 20).getTime(), untilMs: new Date(2026, 11, 19, 12).getTime() },
    totals: {
      runs: 2, sessions: 2, inputTokens: 1000, cacheReadTokens: 2000, cacheCreateTokens: 0,
      outputTokens: 500, thinkingTokens: 0, totalTokens: 3500, cacheHitRatio: 0.6667,
      cacheSavedTokens: 2000, costUsd: 0.1, reportedCostRuns: 1, missingCostRuns: 1, costComplete: false
    },
    byBackend: [
      { backend: 'claude', runs: 1, sessions: 1, totalTokens: 2000, cacheHitRatio: 0.5, costUsd: 0.1, reportedCostRuns: 1, missingCostRuns: 0, costComplete: true, usageSources: ['reported'] },
      { backend: 'agy', runs: 1, sessions: 1, totalTokens: 1500, cacheHitRatio: 0.2, costUsd: 0, reportedCostRuns: 0, missingCostRuns: 1, costComplete: false, usageSources: ['derived'] }
    ],
    byDay: [
      { day: '2026-12-18', runs: 1, totalTokens: 1200, cacheReadTokens: 400, costUsd: 0.04 },
      { day: '2026-12-19', runs: 1, totalTokens: 2300, cacheReadTokens: 1600, costUsd: 0.06 }
    ],
    topSessions: [],
    cells: [
      { day: '2026-12-18', backend: 'claude', model: 'opus', runs: 1, completed: 1, unfinished: 0, stopped: 0, durationMs: 60000, totalTokens: 1200, cacheReadTokens: 400, costUsd: 0.1 },
      { day: '2026-12-19', backend: 'agy', model: 'neon', runs: 3, completed: 1, unfinished: 0, stopped: 0, durationMs: 60000, totalTokens: 2300, cacheReadTokens: 1600, costUsd: null }
    ]
  };
  const store = {
    state: { status: { supportedMethods: [USAGE_INSIGHTS_METHOD] } },
    request: async () => payload
  };

  const Panel = createUsageInsightsPanel({ R, h: R.createElement, store });

  const render = () => expand(R.createElement(Panel, {}));
  render();
  flushEffects();
  await Promise.resolve();
  await Promise.resolve();
  const tree = render();

  // Range buttons have aria-pressed
  assert.equal(findByTestId(tree, 'agysub-usage-range-30').props['aria-pressed'], true);
  assert.equal(findByTestId(tree, 'agysub-usage-range-7').props['aria-pressed'], false);

  // Table is wrapped inside .asub-table-scroll
  const scrollWrap = findByTestId(tree, 'agysub-usage-table-scroll');
  assert.ok(scrollWrap, 'table must be wrapped in .asub-table-scroll');
  assert.equal(scrollWrap.props.className, 'asub-table-scroll');
  assert.equal(findAll(scrollWrap, n => n.type === 'table' && n.props?.className === 'asub-usage-table').length, 1);

  // Models come first; the backend table uses the full names.
  assert.match(textOf(scrollWrap), /opus.*neon|neon.*opus/);
  findByTestId(tree, 'agysub-usage-tab-backend').props.onClick();
  const byBackend = textOf(findByTestId(render(), 'agysub-usage-table-scroll'));
  assert.match(byBackend, /Claude Code/);
  assert.match(byBackend, /Antigravity CLI/);

  // Daily trend legend & peak
  const legend = findByTestId(tree, 'agysub-usage-legend');
  assert.ok(legend, 'trend section must render .asub-usage-legend');
  assert.equal(legend.props.className, 'asub-usage-legend');
  assert.match(textOf(legend), /Claude/);
  assert.match(textOf(legend), /Antigravity/);
  assert.equal(findAll(legend, n => n.props?.['data-series']).length, 2, 'every name in the legend has its colour swatch');
  const peak = findByTestId(tree, 'agysub-usage-peak');
  assert.ok(peak);
  assert.equal(textOf(peak), '2.30K', 'tokens are what the chart shows first');
});

// ---------------------------------------------------------------------------
// 3. QuotaReminder: explicit 处理中… while pending + accessibility attributes
// ---------------------------------------------------------------------------
test('QuotaReminder shows 处理中… and aria-busy while pending', async () => {
  const { R, expand } = createMiniReact();
  let finish;
  const store = {
    supportsMethod: () => true,
    scheduleQuotaReminder: () => new Promise(resolve => { finish = resolve; }),
    cancelQuotaReminder: async () => {}
  };
  const QuotaReminder = createQuotaReminder({ UI: { R, h: R.createElement }, store });
  const props = {
    backend: 'codex',
    health: { state: 'cooldown', resetAtMs: Date.now() + 60_000, reminderScheduled: false },
    card: false
  };

  let tree = expand(R.createElement(QuotaReminder, props));
  assert.equal(textOf(tree), '到点提醒我');
  assert.equal(tree.props['aria-pressed'], false);

  const pendingPromise = tree.props.onClick({ stopPropagation() {} });
  tree = expand(R.createElement(QuotaReminder, props));
  assert.equal(textOf(tree), '处理中…');
  assert.equal(tree.props.disabled, true);
  assert.equal(tree.props['aria-busy'], true);

  finish();
  await pendingPromise;
  tree = expand(R.createElement(QuotaReminder, props));
  assert.equal(textOf(tree), '到点提醒我');
  assert.equal(tree.props['aria-busy'], undefined);
});

// ---------------------------------------------------------------------------
// 4. Standalone Web UI: no zoom: 0.9, custom <details>, ARIA tablist, 内置连接, navigation helpers & history.css
// ---------------------------------------------------------------------------
test('Web styles & history.css remove zoom:0.9 and attr(data-short) hack, add brand-agy/ctx-warn/focus-visible/custom details', () => {
  const stylesCss = readSrc('src/ui/web/styles.css');
  const historyCss = readSrc('src/ui/web/history.css');

  assert.doesNotMatch(stylesCss, /zoom\s*:\s*0\.9/, 'web/styles.css must not use zoom: 0.9');
  assert.doesNotMatch(stylesCss, /calc\(\s*100dvh\s*\/\s*0\.9\s*\)/, 'web/styles.css must not use calc(100dvh / 0.9)');
  assert.match(stylesCss, /--asub-brand-agy:var\(--asub-brand-gemini\)/, '--asub-brand-agy must follow Gemini in both themes');
  assert.match(stylesCss, /--asub-ctx-warn\s*:/, 'web/styles.css must define --asub-ctx-warn');
  assert.match(stylesCss, /:focus-visible/, 'web/styles.css must define :focus-visible styles');
  assert.match(stylesCss, /list-style\s*:\s*none/, 'custom <details> summary must hide native marker');
  assert.match(stylesCss, /::-webkit-details-marker\s*\{\s*display\s*:\s*none\s*\}/);
  assert.match(stylesCss, /\.alert-banner\s*\{/);
  assert.match(stylesCss, /\.web-copy-btn\s*\{/);

  assert.doesNotMatch(historyCss, /font-size\s*:\s*0/, 'web/history.css must remove font-size: 0 hack');
  assert.doesNotMatch(historyCss, /content\s*:\s*attr\(data-short\)/, 'web/history.css must remove attr(data-short) hack');
  assert.match(historyCss, /\.is-full/);
  assert.match(historyCss, /\.is-short/);
});

test('Web main.mjs & navigation.mjs use ARIA tablist, 内置连接, alert-banner, CopyableCommand, status dot & dictionary fallbacks', () => {
  const mainSrc = readSrc('src/ui/web/main.mjs');
  const navSrc = readSrc('src/ui/web/navigation.mjs');

  // ARIA tablist + 内置连接 + alert-banner + friendly backend label + custom details
  assert.match(mainSrc, /role:'tablist'/);
  assert.match(mainSrc, /role:'tab'/);
  assert.match(mainSrc, /'aria-selected'/);
  assert.match(mainSrc, /内置连接/);
  assert.doesNotMatch(mainSrc, /本机侧车/);
  assert.match(mainSrc, /className:'alert-banner'/);
  assert.match(mainSrc, /backendLabel\(draft\.backend\)/);
  assert.match(mainSrc, /CopyableCommand/);
  assert.match(mainSrc, /web-help-close/);
  assert.match(mainSrc, /web-details-chevron/);

  // Navigation helpers: dictionary fallbacks & unified backend labels
  assert.deepEqual(BACKEND_LABELS, {
    claude: 'Claude Code',
    codex: 'OpenAI Codex',
    agy: 'Antigravity CLI',
    'gemini-desktop': 'Gemini Desktop'
  });
  assert.equal(backendLabel('agy'), 'Antigravity CLI');
  assert.equal(backendLabel('custom-backend'), 'custom-backend');
  assert.equal(backendLabel(''), '未设置');
  assert.equal(permLabel('workspace-exec'), '编辑与命令');
  assert.equal(permLabel('custom-perm'), 'custom-perm');
  assert.equal(permLabel(null), '未设置');

  // geminiPanelHealth removes bare '! ' prefix
  assert.deepEqual(geminiPanelHealth({ available: false }), { ready: false, text: '不可用' });
  assert.deepEqual(geminiPanelHealth({ available: false, error: '离线' }), { ready: false, text: '不可用 · 离线' });
  assert.doesNotMatch(navSrc, /'!\s*不可用|`!\s*不可用/);
  assert.match(navSrc, /renderStatusMark/);
  assert.match(navSrc, /web-details-chevron/);
  assert.ok(typeof CopyableCommand === 'function');
  assert.ok(typeof PanelSettings === 'function');
});

// ---------------------------------------------------------------------------
// 5. Shared Redlines across all Wave 1B2 owned files
// ---------------------------------------------------------------------------
test('Wave 1B2 owned files obey all shared UI redlines', () => {
  const ownedFiles = [
    'src/ui/native/components/storage-cleanup-panel.mjs',
    'src/ui/native/components/usage-insights-panel.mjs',
    'src/ui/native/components/quota-reminder.mjs',
    'src/ui/shared/usage-insights-model.mjs',
    'src/ui/web/main.mjs',
    'src/ui/web/navigation.mjs',
    'src/ui/web/styles.css',
    'src/ui/web/history.css'
  ];
  const forbidden = /\b(innerHTML|dangerouslySetInnerHTML|window\.confirm)\b|backdrop-filter|['"]node:|⚠/;
  for (const rel of ownedFiles) {
    const content = readSrc(rel);
    assert.equal(forbidden.test(content), false, `Forbidden pattern found in ${rel}`);
  }
});

test('the narrow header keeps title and actions on one row, in both stylesheets', () => {
  // A content-sized title pushes the actions to a third row, which the fixed header height then cuts off.
  const web = readFileSync(new URL('../src/ui/web/history.css', import.meta.url), 'utf8');
  for (const css of [NATIVE_STYLES, web]) {
    const rules = [...css.matchAll(/data-has-origin="true"\] \.asub-ws-head-left\{([^}]*order:1[^}]*)\}/g)].map(m => m[1]);
    assert.ok(rules.length);
    for (const rule of rules) assert.match(rule, /flex:1 1 0/);
  }
});
