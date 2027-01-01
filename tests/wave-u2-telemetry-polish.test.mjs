import { fitMenu } from '../src/ui/shared/fit-menu.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appServerEvents } from '../src/backends/codex/app-server-events.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { describeLiveStatus, useUsageSummary } from '../src/ui/native/components/workspace-stream.mjs';
import { USAGE_BACKENDS } from '../src/ui/shared/usage-insights-model.mjs';
import { STATUS_META as SHARED_STATUS_META } from '../src/ui/shared/status-meta.mjs';
import { createMiniReact, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets, STATUS_META } from '../src/ui/native/shared.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';
import { createWorkspaceComposer } from '../src/ui/native/components/workspace-composer.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createUsageInsightsPanel } from '../src/ui/native/components/usage-insights-panel.mjs';
import { createVerificationResult } from '../src/ui/native/components/verification-result.mjs';
import { createWorktreeInspector } from '../src/ui/native/components/worktree-inspector.mjs';
import { createNewRunDialog } from '../src/ui/shared/new-run-dialog.mjs';
import { failureHint } from '../src/shared/failure-guide.mjs';

const byClass = (tree, cls) => findAll(tree, n => n.props.className?.split(' ').includes(cls))[0];
function setup(t) {
  const { R, expand, flushEffects } = createMiniReact();
  const UI = createUiKit({ React: R });
  const store = createRpcStore();
  t.after(() => store.dispose());
  const render = (component, props = {}) => expand(UI.h(component, props));
  return { R, UI, store, render, flushEffects };
}

function pop(overrides = {}) {
  const { R } = createMiniReact();
  const UI = createUiKit({ React: R });
  const { preparePopovers } = createWorkspaceComposer({ UI, Widgets: createSharedWidgets(UI), store: {} });
  return preparePopovers({
    view: {}, runs: [{ usage: { compactSource: 'observed' } }],
    usageSummary: { cwUsed: 420000, effMax: 1000000, cwCompact: 500000, cwPct: 42, warningPct: 84,
      tickPct: 50, compactCount: 3, windowSource: 'family-table', compactSource: 'configured', ...overrides }
  }).ctxPopBody;
}

test('窗口来源只取总容量来源，触发线单独显示来源或关闭状态', () => {
  for (const [windowSource, label] of [['observed', '实测上报'], ['persisted', '历史记录'],
    ['family-table', '模型规格表'], [undefined, '未上报']]) {
    const body = pop({ windowSource });
    assert.equal(textOf(findByTestId(body, 'agysub-window-source')), label);
    assert.match(textOf(body), /自动整理触发线500K（按配置）/);
  }
  assert.match(textOf(pop({ compactSource: 'observed' })), /500K（实测）/);
  const disabled = pop({ compactSource: 'disabled' });
  assert.match(textOf(disabled), /自动整理触发线已关闭/);
  assert.ok(!byClass(disabled, 'asub-tel-bar-tick') && !byClass(disabled, 'asub-tel-warning'));
});

test('42% 显示预警依据、刻度提示与图例，次数使用标准左右行', () => {
  const body = pop();
  assert.equal(textOf(byClass(body, 'asub-tel-warning')), '接近自动整理线（已用 420K / 触发线 500K）');
  assert.equal(byClass(body, 'asub-tel-bar').children[0].props.style.width, '42%');
  assert.equal(byClass(body, 'asub-tel-bar-tick').props.title, '自动整理触发线：500K');
  assert.equal(textOf(byClass(body, 'asub-tel-legend')), '触发线 500K窗口上限 1M');
  const row = findAll(body, n => n.props.className === 'asub-tel-row' && textOf(n).startsWith('自动整理次数'))[0];
  assert.deepEqual(row.children.map(textOf), ['自动整理次数', '已整理 3 次']);
  assert.ok(byClass(pop({ warningPct: 60 }), 'asub-tel-warning'));
  for (const warningPct of [59, 42]) assert.ok(!byClass(pop({ warningPct }), 'asub-tel-warning'));
  assert.ok(!byClass(pop({ cwPct: 84 }), 'asub-tel-warning'));
});

test('估算费用按金额显示两到四位小数', () => {
  for (const [costUsd, formatted] of [[1, '$1.00'], [1234.567, '$1,234.57'], [0.123, '$0.123'], [0.0042, '$0.0042']])
    assert.ok(textOf(pop({ costUsd })).includes(formatted + '（订阅不扣费）'));
});

test('Usage 切换会话榜仍显示订阅提示、筛选空态和峰值下方的悬浮提示', async t => {
  const { R, UI, render, flushEffects } = setup(t);
  const store = { loadUsageInsights: async () => ({ range: { untilMs: new Date(2026, 11, 20).getTime() }, cells: [
    { day: '2026-12-19', backend: 'claude', runs: 1, durationMs: 10000, totalTokens: 1500, estimatedCostUsd: 0.123, costUsd: 0.123 }
  ], topSessions: [] }) };
  const Panel = createUsageInsightsPanel({ R, h: UI.h, store });
  render(Panel);
  flushEffects();
  await tick();
  findByTestId(render(Panel), 'agysub-usage-tab-session').props.onClick();
  const tree = render(Panel);
  assert.match(textOf(findByTestId(tree, 'agysub-usage-kpi-cost')), /\$0\.123按 API 单价估算 · 订阅不扣费/);
  assert.equal(textOf(findByTestId(tree, 'agysub-usage-top-sessions')), '当前筛选条件下暂无会话用量记录');
  assert.equal(findAll(tree, n => n.props.className === 'asub-usage-kpi').length, 4);
  findByTestId(tree, 'agysub-usage-kpi-duration').props.onClick();
  byClass(render(Panel), 'asub-usage-bar-col').props.onMouseEnter();
  const peak = parseFloat(findByTestId(render(Panel), 'agysub-usage-tip').props.style['--peak-height']);
  assert.ok(peak > 0 && peak < 30, String(peak));
  assert.match(NATIVE_STYLES, /asub-usage-tip\{line-height:16px;top:clamp\(5px,calc\(100% - var\(--peak-height\) \+ 5px\),calc\(100% - 116px\)\)/);
  assert.match(NATIVE_STYLES, /asub-usage-kpi\[aria-pressed=true\]\{background:var\(--card,var\(--background\)\);border-color:var\(--asub-border-strong\);box-shadow:none\}/);
});

test('排队编辑纵向排列输入框与右对齐操作', t => {
  const { UI, store, render } = setup(t);
  const session = { sessionId: 's', backend: 'codex', status: 'running', latestRunId: 'r', hasActiveRun: true };
  store.state.sessions = [session];
  store.state.status = { supportedMethods: ['runs.queue.update'], backendHealth: {} };
  store.state.details.set('s', { session, runs: [{ runId: 'r', status: 'running' }],
    queuedFollowUps: [{ itemId: 'q', revision: 1, text: '补充' }] });
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets: createSharedWidgets(UI), store, adapter: {} });
  const view = () => render(SubagentWorkspaceView, { initialSessionId: 's', sessionId: 's' });
  findByTestId(view(), 'agysub-queue-edit').props.onClick();
  const item = byClass(view(), 'asub-queue-item');
  assert.equal(item.props['data-editing'], true);
  assert.equal(findByTestId(item, 'agysub-queue-input').type, 'textarea');
  assert.equal(textOf(byClass(item, 'asub-queue-actions')), '保存（⌘↵）取消（Esc）');
  assert.match(NATIVE_STYLES, /asub-queue-item\[data-editing=true\]\{flex-direction:column/);
  assert.match(NATIVE_STYLES, /asub-queue-actions\{[^}]*justify-content:flex-end/);
  assert.doesNotMatch(NATIVE_STYLES, /\.asub-queue-input\{/);
});

test('验证卡片用旋转图标，读取失败时可以重试', async t => {
  const { UI, store, render, flushEffects } = setup(t);
  UI.Icon = props => UI.h('icon', props);
  store.loadVerification = async () => { throw new Error('offline'); };
  const Card = createVerificationResult({ UI, store });
  const view = () => render(Card, { run: { runId: 'r', verification: { status: 'failed' } } });
  const head = byClass(view(), 'asub-verify-head');
  assert.equal(head.props['aria-expanded'], true);
  assert.equal(byClass(head, 'asub-chev').props.name, 'chevron_right');
  assert.match(NATIVE_STYLES, /asub-verify-head\[aria-expanded=true\] .asub-chev\{transform:rotate\(90deg\)/);
  flushEffects();
  await tick();
  assert.match(textOf(byClass(view(), 'asub-alert')), /读取失败.*重试/);
});

test('非托管工作区在操作栏外显首要禁用原因', async t => {
  for (const [flags, action, reason] of [
    [{ activeRunInSession: true, targetDirtyCount: 1 }, 'apply', /仍在运行/],
    [{ baseMode: 'snapshot', overlappingDirtyFiles: ['a.js'] }, 'apply', /应用：.*重叠.*合并：.*基于快照/],
    [{ baseMode: 'snapshot' }, 'merge', /基于快照/],
    [{ overlappingDirtyFiles: ['a.js'] }, 'apply', /重叠/]
  ]) {
    const { UI, store, render, flushEffects } = setup(t);
    store.request = async () => ({ worktree: { status: 'active' }, snapshotHash: 'abc',
      files: [{ path: 'a.js', status: 'M' }], ...flags });
    const { WorktreeInspector } = createWorktreeInspector({ UI, store });
    const view = () => render(WorktreeInspector, { sessionId: 's' });
    view();
    flushEffects();
    await tick();
    const tree = view();
    const button = findByTestId(tree, 'agysub-wt-' + action);
    assert.equal(button.props.disabled, true);
    assert.match(textOf(findByTestId(tree, 'agysub-wt-disabled-reason')), reason);
  }
});

test('交接和普通草稿的标题、后端显示名、工作区说明独立行', t => {
  for (const handoffSourceRunId of [undefined, 'r']) {
    const { R, store, render } = setup(t);
    const Dialog = createNewRunDialog({ React: R });
    const tree = render(Dialog, { store, draft: { backend: 'claude', handoffSourceRunId,
      notice: '从 agy 到 claude 或 codex、gemini-desktop', prompt: 'agy' } });
    assert.equal(textOf(findAll(tree, n => n.props.id === 'new-run-title')[0]), handoffSourceRunId ? '换后端继续' : '新建会话');
    assert.equal(textOf(findByTestId(tree, 'agysub-new-run-notice')), '从 Antigravity CLI 到 Claude Code 或 OpenAI Codex、Gemini Desktop');
    assert.ok(byClass(tree, 'asub-worktree-hint'));
    assert.ok(!byClass(byClass(tree, 'asub-form-flags'), 'asub-worktree-hint'));
    assert.equal(findAll(tree, n => n.props.name === 'prompt')[0].props.value, 'agy');
  }
});

test('会话标题栏显示分叉和清理，停止未响应时仍需二次确认', t => {
  const { UI, store, render } = setup(t);
  const session = { sessionId: 's', backend: 'agy', status: 'cancel_unconfirmed', latestRunId: 'r' };
  store.state.sessions = [session];
  store.state.status = { supportedMethods: [], backendHealth: {} };
  store.state.details.set('s', { session, runs: [{ runId: 'r', status: session.status }] });
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets: createSharedWidgets(UI), store, adapter: {} });
  const button = label => findAll(render(SubagentWorkspaceView, { initialSessionId: 's' }),
    n => n.props['aria-label'] === label)[0];
  assert.match(button('分叉').props.title, /请等当前任务结束后再创建分叉/);
  button('归档').props.onClick();
  assert.ok(button('再次点击确认归档'));
});

test('状态、失败提示、结果和会话操作使用统一术语', () => {
  assert.equal(SHARED_STATUS_META.cancel_unconfirmed.label, '停止未响应');
  assert.equal(STATUS_META.cancel_unconfirmed.label, '停止未响应');
  assert.match(failureHint('delivery-rollback-unavailable'), /补图未发出，已保留上一轮结果并停止自动重试。/);
  assert.match(failureHint('backend-error'), /任务中途出错，没能完成。/);
  assert.match(failureHint('worker-reported-failure'), /子代理/);
  const source = file => readFileSync(new URL('../src/ui/native/components/' + file + '.mjs', import.meta.url), 'utf8');
  const header = source('workspace-header');
  for (const label of ['分叉', '归档', '并发名额状态', '正占用并发名额（需手动清理）']) assert.ok(header.includes(label));
  assert.doesNotMatch(header, /分支（Fork）|隔离槽位|归档会话/);
  const turn = source('workspace-turn');
  assert.match(turn, /本轮结果校验不完整，建议核对或重试/);
  assert.match(turn, /来自结果文件/);
  assert.doesNotMatch(turn, /来自 RESULT.md|缺少本轮签名记录/);
});

test('原生和 Web 的 AGY 均继承 Gemini 绿，保持用量图后端顺序', () => {
  const web = readFileSync(new URL('../src/ui/web/styles.css', import.meta.url), 'utf8');
  for (const css of [NATIVE_STYLES, web]) {
    assert.deepEqual(css.match(/--asub-brand-agy:[^;]+;/g), ['--asub-brand-agy:var(--asub-brand-gemini);']);
  }
  assert.match(web, /--asub-brand-gemini:light-dark\(#10a37f,#34d399\)/);
  assert.match(NATIVE_STYLES, /--asub-brand-gemini:color-mix\(in srgb,#10b981 80%,var\(--success,#16a34a\)\)/);
  assert.deepEqual(USAGE_BACKENDS, ['gemini-desktop', 'codex', 'claude', 'agy']);
});

async function contextDb(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'u2-window-'));
  const paths = getDataPaths(cwd);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir,
    workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  t.after(async () => {
    await db.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  await db.start();
  assert.equal((await db.call('health')).schemaVersion, 8);
  return { db, cwd };
}

test('Codex 窗口来源从实时用量、v8 会话详情和列表传到上下文弹层', async t => {
  const { db, cwd } = await contextDb(t);
  const sessionId = 's', runId = 'r', backend = 'codex', permission = 'read-only';
  await db.call('acceptRun', {
    session: { sessionId, backend, cwd, effectiveCwd: cwd, permission },
    run: { runId, status: 'running', permission, promptSummary: 'test' }
  });
  let payload;
  const events = appServerEvents({ model: 'gpt-5', onUsage: usage => { payload = usage; } }, {});
  events.event('thread/tokenUsage/updated', { tokenUsage: {
    total: { inputTokens: 90, cachedInputTokens: 10, outputTokens: 20, reasoningOutputTokens: 0 },
    last: { totalTokens: 110 }, modelContextWindow: 400000
  } });
  await events.flush();
  const { liveUsage } = describeLiveStatus({ status: 'running' }, [{ itemId: 'usage_summary', payload }]);
  const label = input => {
    const summary = useUsageSummary({ useMemo: fn => fn() }, { runs: [], ...input });
    return textOf(findByTestId(pop(summary), 'agysub-window-source'));
  };
  assert.equal(label({ liveUsage }), '实测上报');
  const write = usage => db.call('upsertUsage', { sessionId, runId, backend, ...usage });
  await write({ contextWindow: 400000, compactWindow: 200000, windowSource: 'observed' });
  for (const used of [null, 0]) {
    if (used === 0) await write({ contextTokens: 0 });
    const detail = await db.call('getSessionDetail', { sessionId });
    const [listed] = (await db.call('listSessions')).sessions;
    for (const cw of [detail.session.contextWindow, listed.contextWindow]) {
      assert.equal(cw.usedTokens, used);
      assert.equal(cw.usedPercent, used);
    }
    const summary = useUsageSummary({ useMemo: fn => fn() }, detail);
    assert.deepEqual([summary.cwUsed, summary.cwPct, summary.warningPct], [used, used, used]);
  }
  await write({ ...payload, lastUsage: { outputTokens: 20 } });
  await write({ speedTps: 5 });
  const { runs, session } = await db.call('getSessionDetail', { sessionId });
  const [summaryRow] = (await db.call('listSessions')).sessions;
  assert.deepEqual(runs[0].usage.lastUsage, { outputTokens: 20 });
  for (const input of [{ runs }, { session }, { summaryRow }, { runs, liveUsage: { speedTps: 2 } }]) {
    assert.equal(label(input), '实测上报');
  }
  assert.equal(label({ runs, liveUsage: { contextWindow: 200000, windowSource: 'family-table' } }), '模型规格表');
  await write({ contextWindow: 200000, compactSource: 'observed' });
  assert.equal(label(await db.call('getSessionDetail', { sessionId })), '未上报');
});

test('跨轮切换模型时，缺失的容量和来源不会继承前一轮实测值', () => {
  const prior = { usedTokens: 80, maxTokens: 100, windowSource: 'observed', compactWindow: 90 };
  const summarize = usage => useUsageSummary({ useMemo: fn => fn() }, {
    session: { contextWindow: prior }, summaryRow: { contextWindow: prior },
    runs: [{ model: 'old', usage: prior }, { model: 'new', usage }]
  });
  for (const usage of [null, { speedTps: 10 }, { contextTokens: 10 }, { contextTokens: null, contextWindow: 200 }]) {
    const summary = summarize(usage);
    assert.equal(summary.windowSource, undefined);
    assert.equal(summary.cwMax, usage?.contextWindow ?? 0);
    assert.equal(summary.warningPct, null);
    assert.equal(summary.cwPct, null);
  }
  const next = summarize({ contextTokens: 10, contextWindow: 200 });
  assert.equal(next.cwPct, 5);
  assert.equal(next.windowSource, undefined);
});

test('权限行、工作区提示、未确认横幅和触发线热区保留窄窗约束', () => {
  const web = readFileSync(new URL('../src/ui/web/styles.css', import.meta.url), 'utf8');
  for (const css of [web, NATIVE_STYLES]) {
    assert.match(css, /\.asub-form-perm-row\{[^}]*align-items:flex-start/);
    assert.match(css, /\.asub-form-options\{flex:1 1 200px/);
    assert.doesNotMatch(css, /\.asub-form-flags\{[^}]*padding-bottom:6px/);
    assert.match(css, /\.asub-worktree-hint\{display:block;line-height:1.5;overflow-wrap:anywhere/);
  }
  assert.match(NATIVE_STYLES, /\.asub-receipts\{[^}]*max-height:6em;overflow:auto;flex:none/);
  assert.match(NATIVE_STYLES, /\.asub-tel-bar-tick::after\{[^}]*inset:-4px -5px/);
  assert.match(NATIVE_STYLES, /@container health-card \(width < 200px\)\{[^}]*column-gap:6px/);
  const legend = byClass(pop(), 'asub-tel-legend');
  assert.equal(findAll(legend, n => Boolean(n.props.title)).length, 2);
});

test('SQLite v8 列表、详情与写入前的实时事件一致区分缺省、未知、零和跨模型空轮', async t => {
  const { db, cwd } = await contextDb(t);
  const sessionId = 'context', backend = 'codex', permission = 'read-only';
  let runId;
  async function start(id, model) {
    if (runId) await db.call('finalizeRun', { sessionId, runId, status: 'completed' });
    runId = id;
    await db.call('acceptRun', {
      session: { sessionId, backend, model, cwd, effectiveCwd: cwd, permission },
      run: { runId, status: 'running', permission, promptSummary: id }
    });
  }
  const read = () => db.call('getSessionDetail', { sessionId });
  const ui = (detail, liveUsage) => {
    const s = useUsageSummary({ useMemo: fn => fn() }, { ...detail, liveUsage });
    return [s.cwUsed, s.cwMax, s.cwPct, s.windowSource, s.warningPct];
  };
  async function check(payload, expected) {
    const before = await read();
    const { liveUsage } = describeLiveStatus(before.runs.at(-1), payload ? [{ itemId: 'usage_summary', payload }] : []);
    assert.deepEqual(ui(before, liveUsage), expected, runId + ' live');
    if (payload) await db.call('upsertUsage', { runId, sessionId, backend, ...payload });
    const detail = await read();
    const [row] = (await db.call('listSessions')).sessions;
    assert.deepEqual(row.contextWindow, detail.session.contextWindow);
    const cw = row.contextWindow;
    assert.deepEqual([cw.usedTokens, cw.maxTokens, cw.usedPercent, cw.windowSource], expected.slice(0, 4), runId + ' db');
    assert.deepEqual(ui(detail), expected, runId + ' workspace');
  }
  const sample = { contextTokens: 40, contextWindow: 100, windowSource: 'observed', compactWindow: 50 };
  const known = [40, 100, 40, 'observed', 80];
  const empty = [null, 0, null, undefined, null];
  await start('first', 'alpha');
  await check(sample, known);
  await check({ speedTps: 5 }, known);
  await check({ contextWindow: 200, windowSource: 'family-table' }, [40, 200, 20, 'family-table', 80]);
  await check({ contextTokens: null }, [null, 200, null, 'family-table', null]);
  await check({ contextTokens: 0 }, [0, 200, 0, 'family-table', 0]);
  await check(sample, known);
  await start('same', 'alpha');
  await check({ speedTps: 6 }, known);
  await check({ contextTokens: null, contextWindow: null, compactWindow: null, compactSource: 'none' }, empty);
  await check({ speedTps: 8, lastUsage: { outputTokens: 3 } }, empty);
  await check(sample, known);
  await start('switched', 'beta');
  await check(null, empty);
  await check({ speedTps: 9 }, empty);
  await check({ contextTokens: 10, contextWindow: 200 }, [10, 200, 5, undefined, 5]);
});

test('四个菜单按按钮定位，工作区缩放时保留顶栏及两侧 12px 安全间距', t => {
  let resize, disconnected = false;
  const edge = { left: 100, top: 30, width: 720, right: 820, bottom: 670 };
  const page = { getBoundingClientRect: () => edge };
  const at = { left: 220, top: 300, bottom: 330 };
  const trigger = { getBoundingClientRect: () => at };
  const original = { ResizeObserver: globalThis.ResizeObserver, getComputedStyle: globalThis.getComputedStyle };
  t.after(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  });
  globalThis.ResizeObserver = class {
    constructor(fn) { resize = fn; }
    observe(node) { assert.ok(node === page || node === trigger); }
    disconnect() { disconnected = true; }
  };
  globalThis.getComputedStyle = node => {
    assert.equal(node, page);
    return { getPropertyValue: name => name === '--asub-ws-head-h' ? '66px' : '' };
  };
  for (const width of [296, 276, 248, 320]) {
    const box = {
      style: {},
      closest: selector => selector === '.asub-ws-main' ? page : null,
      getBoundingClientRect() {
        return { right: at.left + parseFloat(this.style.left) + Math.min(width, parseFloat(this.style.maxWidth)), height: 400 };
      }
    };
    const stop = fitMenu(box, trigger, true);
    assert.equal(box.style.left, '0px');
    assert.equal(box.style.bottom, 'calc(100% + 6px)');
    assert.equal(box.style.maxHeight, '186px');
    edge.width = 320;
    edge.right = 420;
    at.left = 365;
    resize();
    assert.equal(box.style.maxWidth, '296px');
    assert.equal(box.getBoundingClientRect().right, 408);
    at.left = 104;
    resize();
    assert.equal(box.style.left, '8px');
    edge.width = 720;
    edge.right = 820;
    at.left = 220;
    resize();
    assert.equal(box.style.left, '0px');
    stop();
    assert.ok(disconnected);
    disconnected = false;
  }
});

test('未上报速率和 Token 时只展示有效统计和交接操作，有数据时保留诊断', t => {
  const { UI } = setup(t);
  const { preparePopovers } = createWorkspaceComposer({ UI, Widgets: createSharedWidgets(UI), store: {} });
  const open = () => {};
  const bodies = overrides => preparePopovers({
    view: { session: { backend: 'gemini-desktop' } }, runs: [{}], contextHandoff: { open },
    usageSummary: { cwPct: null, totalTokens: 0, effectiveTps: 0, completedMs: 59000, ...overrides }
  });
  const { ctxPopBody, speedPopBody } = bodies();
  assert.equal(textOf(ctxPopBody), '当前后端未上报上下文与 Token 用量带摘要开新会话');
  assert.ok(!byClass(ctxPopBody, 'asub-tel-row'));
  const button = findByTestId(ctxPopBody, 'agysub-ctx-handoff-btn');
  assert.equal(button.type, 'button');
  assert.equal(button.props.className, 'asub-tel-handoff');
  assert.equal(button.props.onClick, open);
  assert.match(textOf(speedPopBody), /运行统计.*累计用时.*总轮次1 轮.*当前后端暂未上报生成速率/);
  assert.doesNotMatch(textOf(speedPopBody), /平均输出速率|tok\/s|-/);
  assert.equal(byClass(speedPopBody, 'asub-stat-grid').children.length, 2);
  const speed = bodies({ effectiveTps: 12.34, outputTokens: 15 }).speedPopBody;
  assert.match(textOf(speed), /平均输出速率12\.3tok\/s.*累计输出15 tok/);
  assert.doesNotMatch(textOf(speed), /未上报/);
  for (const usage of [{ cwPct: 0 }, { totalTokens: 20 }]) {
    const body = bodies(usage).ctxPopBody;
    for (const id of ['agysub-window-source', 'agysub-cache-hit-pair']) assert.ok(findByTestId(body, id));
  }
});

test('底部触发器、菜单外壳与交接按钮使用统一尺寸和键盘焦点样式', () => {
  for (const selector of ['.asub-pick-btn', ':is(.asub-perm-btn,.asub-metric-btn)']) {
    const rule = NATIVE_STYLES.split(':is(#app,.asub-page,.asub-ws) ' + selector + '{')[1].split('}')[0];
    assert.doesNotMatch(rule, /box-shadow:none!important/);
    assert.match(rule, /box-sizing:border-box/);
    assert.match(rule, /height:30px;padding:0 9px;border:0;border-radius:8px;.*font-size:13px;.*font-weight:500/);
  }
  assert.match(NATIVE_STYLES, /\.asub-pick-menu,\.asub-composer-popover\{[^}]*border-radius:10px;[^}]*box-shadow:var\(--asub-float-outline,0 0 0 0 transparent\),/);
  assert.match(NATIVE_STYLES, /\.asub-tel-handoff:focus-visible\{[^}]*box-shadow:var\(--asub-ring\)/);
  assert.match(NATIVE_STYLES, /\.asub-pick-btn\):focus:not\(:focus-visible\)\{outline:none!important;box-shadow:none!important/);
  assert.match(NATIVE_STYLES, /:is\(#app,\.asub-page,\.asub-ws\) \.asub-composer-meta :is\(\.asub-perm-btn,\.asub-metric-btn,\.asub-pick-btn\):focus-visible\{[^}]*box-shadow:0 0 0 1\.5px/);
  assert.match(NATIVE_STYLES, /\.asub-tel-handoff\{[^}]*width:100%;height:32px;[^}]*border-radius:9px;border:1px solid var\(--asub-hairline\)/);
});

test('工作区尺寸不变时触发器单独右移和上移会重新定位，静止帧不重复测量菜单', t => {
  let next, frame = 0, cancelled, reads = 0;
  const observed = [];
  const mocks = {
    requestAnimationFrame(fn) { next = fn; return ++frame; },
    cancelAnimationFrame(id) { cancelled = id; },
    ResizeObserver: class {
      observe(node) { observed.push(node); }
      disconnect() { observed.length = 0; }
    },
    getComputedStyle: () => ({ getPropertyValue: () => '42px' })
  };
  for (const [name, value] of Object.entries(mocks)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
    globalThis[name] = value;
  }
  const page = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 440, right: 440, bottom: 640 }) };
  const at = { left: 40, right: 80, top: 500, bottom: 530 };
  const trigger = { getBoundingClientRect: () => at, closest: selector => selector };
  const box = {
    style: {}, closest: () => page,
    getBoundingClientRect() {
      reads++;
      return { right: at.left + parseFloat(this.style.left) + 296, height: 320 };
    }
  };
  const stop = fitMenu(box, trigger, true);
  assert.deepEqual(observed, [page, trigger, '.asub-composer-meta', '.asub-composer-bar']);
  assert.deepEqual([box.style.left, box.style.maxHeight], ['0px', '440px']);
  next();
  assert.equal(reads, 1);
  Object.assign(at, { left: 350, right: 390, top: 200, bottom: 230 });
  next();
  assert.deepEqual([box.style.left, box.style.maxHeight], ['-218px', '140px']);
  assert.equal(at.left + parseFloat(box.style.left) + 296, 428);
  next();
  assert.equal(reads, 2);
  stop();
  assert.equal(cancelled, frame);
  assert.deepEqual(observed, []);
});

test('首页滚动时模型菜单翻转，关闭后移除被动滚动监听', () => {
  let scroll, top = 410;
  const page = {
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 500, bottom: 500 }),
    addEventListener(type, fn, options) {
      assert.equal(type, 'scroll');
      assert.equal(options.passive, true);
      scroll = fn;
    },
    removeEventListener(type, fn) {
      assert.equal(type, 'scroll');
      assert.equal(fn, scroll);
      scroll = null;
    }
  };
  const trigger = { getBoundingClientRect: () => ({ left: 50, top, bottom: top + 30 }) };
  const box = { style: {}, closest: () => page, getBoundingClientRect: () => ({ height: 210, right: 370 }) };
  const stop = fitMenu(box, trigger, false);
  assert.equal(box.style.top, 'auto');
  top = 80;
  scroll();
  assert.equal(box.style.top, '');
  assert.equal(box.style.maxHeight, '372px');
  stop();
  assert.equal(scroll, null);
});

test('唤醒主对话按钮为 30x30 铃铛图标并位于右侧操作区，不挤压左侧工具栏', t => {
  const { UI, Widgets, store, render } = setup(t);
  const session = { sessionId: 's', backend: 'codex', hostKind: 'antigravity', conversationId: 'conv-1', status: 'completed', permission: 'read-only', model: 'gpt-6.3-astra', latestRunId: 'r' };
  const { renderComposer } = createWorkspaceComposer({ UI, Widgets, store, adapter: {}, LiveElapsed: () => null, renderError: () => null });
  const renderBar = enabled => render(() => renderComposer({
    view: { selectedId: 's', session, latestRun: { runId: 'r', status: 'completed' }, isDocked: false, isRunning: false, isReadOnlyNative: false, sending: false, composerDisabledReason: '' },
    route: null, transfer: null, preview: null, forkConfirm: null,
    scroll: { stickToBottom: true, unseenCount: 0, stickRef: { current: true }, setStickToBottom() {}, setUnseenCount() {}, scrollRef: { current: null } },
    quota: {}, resumeAfterQuota: null, handoff: null, selectSession() {}, contextHandoff: null, blocker: null, fillReply() {}, usageSummary: { totalTokens: 0, totalMs: 0, effectiveTps: 0 },
    wakeParent: { showWakeParent: true, effectiveWakeParent: enabled, setWakeParentOverrideBySession() {} },
    input: { inputRef: { current: null }, draft: '', updateDraft() {}, quotes: [], updateQuotes() {} },
    notices: { wsNotice: '', setWsNotice() {}, actionError: null, setActionError() {} },
    queue: { queueItems: [], daemonQueue: [], localQueue: null, queueTarget: () => ({}), supportsQueueUpdate: false, canEnqueueFollowUp: false, supportsSteer: false, queueEdit: null, setQueueEdit() {}, cancellingQueue: {}, saveQueueEdit() {}, retryFollowUp() {}, cancelFollowUp() {} },
    actions: { sendPrompt() {}, steerPrompt() {}, handleAbort() {}, aborting: false, stopArmed: false, latestRunId: 'r' },
    permission: { savedPermission: 'read-only', effectivePermission: 'read-only', permCeiling: 'full-access', permOverridden: false },
    popovers: { permModeTag: '逐轮可调', permFooterCaption: '', ctxCapText: '', ctxPopBody: null, speedPopBody: null },
    controls: { ctxOpen: false, setCtxOpen() {}, speedOpen: false, setSpeedOpen() {}, permOpen: false, setPermOpen() {}, setPendingPermBySession() {} }
  }));
  const onTree = renderBar(true);
  const meta = findAll(onTree, n => n.props?.className === 'asub-composer-meta')[0];
  const actions = findAll(onTree, n => n.props?.className === 'asub-composer-actions')[0];
  assert.equal(findByTestId(meta, 'agysub-wake-parent-toggle'), null);
  const toggleOn = findByTestId(actions, 'agysub-wake-parent-toggle');
  assert.ok(toggleOn);
  assert.equal(toggleOn.props['aria-pressed'], true);
  assert.equal(toggleOn.props['aria-label'], '完成后唤醒主对话：已开启');
  assert.equal(textOf(toggleOn), textOf(findAll(toggleOn, n => n.props?.className === 'asub-hover-tip')[0]));
  assert.equal(findAll(toggleOn, n => n.type === 'svg').length, 1);
  const offTree = renderBar(false);
  const toggleOff = findByTestId(offTree, 'agysub-wake-parent-toggle');
  assert.equal(toggleOff.props['aria-pressed'], false);
  assert.equal(toggleOff.props['aria-label'], '完成后唤醒主对话：已关闭');
  assert.match(NATIVE_STYLES, /:is\(#app,\.asub-page,\.asub-ws\) \.asub-wake-parent\{[^}]*width:30px;height:30px;padding:0;border:0;border-radius:8px/);
  assert.match(NATIVE_STYLES, /:is\(#app,\.asub-page,\.asub-ws\) \.asub-wake-parent\[aria-pressed=true\]\{color:var\(--foreground\);background:var\(--asub-selected\)\}/);
});
