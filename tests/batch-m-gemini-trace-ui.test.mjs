import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  geminiDisplayEvents,
  formatRelativeTarget
} from '../src/ui/native/gemini-display.mjs';
import { classifyTraceToolKind } from '../src/ui/native/activity-trace.mjs';
import {
  buildRunSegments,
  toolIconName,
  formatToolDuration,
  shortToolAction,
  formatToolMetrics,
  createSharedWidgets
} from '../src/ui/native/shared.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';

function createHookHarness({ runEffects = false } = {}) {
  let slots = [];
  let idx = 0;
  let pending = new Map();
  const useEffect = (fn, deps) => {
    const i = idx++;
    if (!runEffects) return;
    const prev = slots[i];
    if (deps && prev?.deps && deps.every((v, j) => Object.is(v, prev.deps[j]))) return;
    pending.set(i, () => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; });
  };
  const R = {
    Fragment: 'Fragment',
    useSyncExternalStore: () => 0,
    useState(init) {
      const i = idx++;
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init;
      return [slots[i], v => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }];
    },
    useRef(v) { const i = idx++; if (!(i in slots)) slots[i] = { current: v }; return slots[i]; },
    useMemo(fn) { idx++; return fn(); },
    useEffect,
    useLayoutEffect: useEffect,
    memo(component) { const eager = props => component(props); eager.harnessMemo = true; return eager; },
    createElement: (type, props, ...children) => (typeof type === 'function' && type.harnessMemo
      ? type({ ...(props || {}), ...(children.length ? { children: children.flat(Infinity) } : {}) })
      : { type, props: props || {}, children: children.flat(Infinity) }),
    cloneElement: (el, props) => ({ ...el, props: { ...(el?.props || {}), ...(props || {}) } }),
    Component: class {}
  };
  return {
    R,
    render(fn, props) { idx = 0; return fn(props || {}); },
    flush() { const p = [...pending.values()]; pending = new Map(); p.forEach(f => f()); },
    unmount() { pending = new Map(); slots.forEach((s, i) => { if (s && typeof s.cleanup === 'function') { s.cleanup(); slots[i] = undefined; } }); }
  };
}

const findAll = (node, pred, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach(n => findAll(n, pred, out)); return out; }
  if (pred(node)) out.push(node);
  if (node.props?.rightElement) findAll(node.props.rightElement, pred, out);
  (node.children || []).forEach(c => findAll(c, pred, out));
  return out;
};

const textOf = node => {
  if (node == null || node === false) return '';
  if (typeof node !== 'object') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return (node.children || []).map(textOf).join('');
};

function makeWorkspaceStore({ session, run, events }) {
  const details = new Map([[session.sessionId, { session, runs: [run], latestRunEvents: events }]]);
  const runEvents = new Map([[run.runId, events]]);
  let version = 1;
  return {
    state: {
      sessions: [session],
      details,
      runEvents,
      runPrompts: new Map(),
      queuedBySession: new Map(),
      settings: {},
      reconnecting: false
    },
    subscribe: () => () => {},
    getVersion: () => version,
    getRunVersion: () => version,
    bumpVersion: nextEvents => {
      version += 1;
      if (nextEvents) {
        runEvents.set(run.runId, nextEvents);
        details.set(session.sessionId, { session, runs: [run], latestRunEvents: nextEvents });
      }
    },
    loadSessionDetail: async () => details.get(session.sessionId),
    refreshSessions: async () => [session],
    request: async () => ({})
  };
}

function mountWorkspace(harness, store, sessionId) {
  const UI = createUiKit({ React: harness.R });
  const Widgets = createSharedWidgets(UI);
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter: { web: true } });
  return {
    render: () => harness.render(SubagentWorkspaceView, {
      initialSessionId: sessionId,
      mode: 'standalone',
      onSelectionChange: () => {}
    })
  };
}

test('M2-1: 121 tools + 27 AX alternating events merge into 1 activity_trace with accurate counts and zero tool loss', () => {
  const events = [];
  const toolSpecs = [
    { name: 'fs_read', cat: 'read', target: '/Users/example/repo/src/ui/native/shared.mjs' },
    { name: 'fs_search', cat: 'search', target: 'mergeGeminiTraceSegments' },
    { name: 'fs_edit', cat: 'edit', target: '/Users/example/repo/src/ui/native/workspace.mjs' },
    { name: 'run_shell', cat: 'command', target: 'npm run build' },
    { name: 'job_start', cat: 'command', target: 'node --test' }
  ];

  let seq = 1;
  for (let i = 0; i < 121; i++) {
    if (i < 27) {
      events.push({
        seq: seq++,
        itemId: `ax-${i}`,
        type: 'thinking_done',
        status: 'done',
        payload: {
          source: 'gemini-desktop-ax',
          text: i === 2 ? '已完成阅读' : (i === 5 ? '调用 @mac-agent-host:fs_read' : `分析第 ${i + 1} 阶段代码结构`)
        }
      });
    }
    const spec = toolSpecs[i % toolSpecs.length];
    const isErr = i === 10 || i === 50;
    events.push({
      seq: seq++,
      itemId: `tool-${i}`,
      type: 'tool_call_update',
      status: isErr ? 'error' : 'ok',
      payload: {
        name: spec.name,
        target: `${spec.target}#${i}`,
        status: isErr ? 'failed' : 'completed',
        exitCode: isErr ? 1 : 0,
        durationMs: 35 + i,
        errorSummary: isErr ? `Command failed at step ${i}` : undefined
      }
    });
  }
  events.push({
    seq: seq++,
    itemId: 'final-msg',
    type: 'text_delta',
    payload: { text: '全部改造已完成，测试均通过。' }
  });

  const visible = geminiDisplayEvents(events);
  const segs = buildRunSegments(visible, { backend: 'gemini-desktop', isRunning: false });

  const traces = segs.filter(s => s.type === 'activity_trace');
  const texts = segs.filter(s => s.type === 'text');
  assert.equal(traces.length, 1, 'all alternating AX + tool blocks must merge into 1 activity_trace');
  assert.equal(texts.length, 1, 'final assistant text must remain outside activity_trace');

  const trace = traces[0];
  const toolEntries = trace.entries.filter(e => e.kind === 'tool');
  const noteEntries = trace.entries.filter(e => e.kind === 'note');
  assert.equal(toolEntries.length, 121, 'all 121 tool calls must be preserved');
  assert.equal(trace.counts.total, 121);
  assert.equal(trace.counts.read, 25);
  assert.equal(trace.counts.search, 24);
  assert.equal(trace.counts.edit, 24);
  assert.equal(trace.counts.command, 48);
  assert.equal(trace.counts.error, 2);
  assert.equal(trace.axOnly, false);

  // Noise notes filtered out
  assert.ok(noteEntries.every(n => !n.text.includes('已完成阅读') && !n.text.includes('fs_read')));
  assert.equal(noteEntries.length, 25, '27 AX notes minus 2 noise notes = 25 meaningful notes');
  // Chronological interleaving: first note appears before first tool
  assert.equal(trace.entries[0].kind, 'note');
  assert.equal(trace.entries[1].kind, 'tool');
});

test('M2-2: AX-only run (7 steps vs >7 steps) degrades gracefully without redundant AX hint', () => {
  const makeAxEvents = count => Array.from({ length: count }, (_, i) => ({
    seq: i + 1,
    itemId: `ax-only-${i}`,
    type: 'thinking_done',
    status: 'done',
    payload: { source: 'gemini-desktop-ax', text: `桌面阶段步骤 ${i + 1}：核查模块边界` }
  }));

  const events7 = makeAxEvents(7);
  const segs7 = buildRunSegments(geminiDisplayEvents(events7), { backend: 'gemini-desktop', isRunning: false });
  assert.equal(segs7.length, 1);
  assert.equal(segs7[0].type, 'activity_trace');
  assert.equal(segs7[0].axOnly, true);
  assert.equal(segs7[0].counts.total, 0);
  assert.equal(segs7[0].counts.stageCount, 7);

  // Render <=7 AX steps: default open, graceful title, no redundant footer hint
  const h7 = createHookHarness();
  const session7 = { sessionId: 's-ax7', backend: 'gemini-desktop', status: 'completed', latestRunId: 'r-ax7' };
  const run7 = { runId: 'r-ax7', turn: 1, backend: 'gemini-desktop', status: 'completed', promptSummary: '检查代码' };
  const ws7 = mountWorkspace(h7, makeWorkspaceStore({ session: session7, run: run7, events: events7 }), 's-ax7');
  const tree7 = ws7.render();
  const details7 = findAll(tree7, n => n.type === 'details' && n.props?.className?.includes('asub-trace'));
  assert.equal(details7.length, 1);
  assert.equal(details7[0].props.open, true, 'AX-only <=7 steps defaults to open');
  assert.match(textOf(details7[0]), /执行过程 · 7 步/);
  assert.doesNotMatch(textOf(details7[0]), /本轮仅采集到桌面执行摘要/);
  assert.equal(findAll(details7[0], n => n.props?.className === 'asub-trace-ax-hint').length, 0);

  // Render 9 AX steps (>7): default collapsed
  const events9 = makeAxEvents(9);
  const h9 = createHookHarness();
  const session9 = { sessionId: 's-ax9', backend: 'gemini-desktop', status: 'completed', latestRunId: 'r-ax9' };
  const run9 = { runId: 'r-ax9', turn: 1, backend: 'gemini-desktop', status: 'completed', promptSummary: '检查代码' };
  const ws9 = mountWorkspace(h9, makeWorkspaceStore({ session: session9, run: run9, events: events9 }), 's-ax9');
  const tree9 = ws9.render();
  const details9 = findAll(tree9, n => n.type === 'details' && n.props?.className?.includes('asub-trace'));
  assert.equal(details9.length, 1);
  assert.equal(details9[0].props.open, undefined, 'AX-only >7 steps defaults to collapsed');
});

test('M2-3: formatRelativeTarget crops cwd prefix and middle-elides long paths (>44 chars)', () => {
  assert.equal(
    formatRelativeTarget('/Users/example/repo/src/ui/native/shared.mjs', '/Users/example/repo'),
    'src/ui/native/shared.mjs'
  );
  assert.equal(
    formatRelativeTarget('/Users/example/repo/src/ui/native/shared.mjs', '/Users/example/repo/'),
    'src/ui/native/shared.mjs'
  );
  const longPath = '/Users/example/repo/packages/very-long-submodule-name/src/ui/native/components/workspace.mjs';
  const elided = formatRelativeTarget(longPath, '/Users/example/repo');
  assert.ok(elided.includes('…'), `expected middle ellipsis, got: ${elided}`);
  assert.ok(elided.endsWith('/components/workspace.mjs'), `expected last 2 segments preserved, got: ${elided}`);
  assert.ok(elided.startsWith('packages/'), `expected first segment preserved, got: ${elided}`);
  assert.equal(formatRelativeTarget('', '/Users/example/repo'), '');
});

test('M2-4: job_* tools map to command/terminal, formatToolDuration handles <1s ms, formatToolMetrics & shortToolAction work', () => {
  assert.equal(classifyTraceToolKind('job_start'), 'command');
  assert.equal(classifyTraceToolKind('job_status'), 'command');
  assert.equal(classifyTraceToolKind('job_kill'), 'command');
  assert.equal(classifyTraceToolKind('job_list'), 'command');
  assert.equal(toolIconName('job_start'), 'terminal');
  assert.equal(toolIconName('job_list'), 'terminal');
  assert.equal(toolIconName('job_kill'), 'terminal');

  assert.equal(formatToolDuration(38), '38ms');
  assert.equal(formatToolDuration(0), '0ms');
  assert.equal(formatToolDuration(999), '999ms');
  assert.equal(formatToolDuration(1250), '1.3s');
  assert.equal(formatToolDuration(null), '');

  assert.equal(shortToolAction('fs_read'), '读取');
  assert.equal(shortToolAction('fs_edit'), '编辑');
  assert.equal(shortToolAction('fs_write'), '写入');
  assert.equal(shortToolAction('fs_list'), '列出');
  assert.equal(shortToolAction('fs_search'), '搜索');
  assert.equal(shortToolAction('run_shell'), '命令');
  assert.equal(shortToolAction('job_start'), '命令');
  assert.equal(shortToolAction('job_list'), '命令');
  assert.equal(shortToolAction('Read'), '读取');
  assert.equal(shortToolAction('Edit'), '编辑');
  assert.equal(shortToolAction('MultiEdit'), '编辑');
  assert.equal(shortToolAction('Write'), '写入');
  assert.equal(shortToolAction('Bash'), '命令');
  assert.equal(shortToolAction('Grep'), '搜索');
  assert.equal(shortToolAction('Glob'), '搜索');
  assert.equal(shortToolAction('LS'), '列出');
  assert.equal(shortToolAction('WebSearch'), '联网');
  assert.equal(shortToolAction('WebFetch'), '联网');
  assert.equal(shortToolAction('mcp__custom__query'), '调用');

  assert.deepEqual(formatToolMetrics({ matchCount: 0 }), { matchText: '0 处', exitText: '', errorTag: '' });
  assert.deepEqual(formatToolMetrics({ matchCount: 12, exitCode: 1 }), { matchText: '12 处', exitText: '退出 1', errorTag: '' });
  assert.equal(formatToolMetrics({ status: 'denied' }).errorTag, '已拒绝');
  assert.equal(formatToolMetrics({ status: 'timeout' }).errorTag, '超时');
  assert.equal(formatToolMetrics({ status: 'cancelled' }).errorTag, '已取消');
});

test('M2-5: Workspace trace open/collapse state machine, manual toggle persistence, filter pills, detail drawer, .asub-live dedupe, and non-Gemini isolation', () => {
  // 1) Running Gemini Desktop turn: default open, .asub-live deduplicated, manual collapse persists on new events
  const hRun = createHookHarness();
  const sessionRun = {
    sessionId: 's-run',
    backend: 'gemini-desktop',
    status: 'running',
    cwd: '/Users/example/repo',
    latestRunId: 'r-run'
  };
  const runRunning = { runId: 'r-run', turn: 1, backend: 'gemini-desktop', status: 'running', promptSummary: '跑测试' };
  const initialEvents = [
    { seq: 1, itemId: 'n1', type: 'thinking_done', status: 'done', payload: { source: 'gemini-desktop-ax', text: '准备检查测试套件' } },
    { seq: 2, itemId: 't1', type: 'tool_call_update', status: 'ok', payload: { name: 'fs_read', target: '/Users/example/repo/src/a.mjs', status: 'completed', durationMs: 42 } }
  ];
  const storeRun = makeWorkspaceStore({ session: sessionRun, run: runRunning, events: initialEvents });
  const wsRun = mountWorkspace(hRun, storeRun, 's-run');

  let tree = wsRun.render();
  let traceEl = findAll(tree, n => n.type === 'details' && n.props?.className?.includes('asub-trace'))[0];
  assert.ok(traceEl, 'running Gemini turn renders activity_trace');
  assert.equal(traceEl.props.open, true, 'running trace defaults to open');
  assert.equal(findAll(tree, n => n.props?.className === 'asub-live').length, 0, '.asub-live is deduplicated when active activity_trace is present');

  // User clicks summary to collapse manually
  const summaryEl = findAll(traceEl, n => n.type === 'summary')[0];
  summaryEl.props.onClick({ preventDefault() {} });
  tree = wsRun.render();
  traceEl = findAll(tree, n => n.type === 'details' && n.props?.className?.includes('asub-trace'))[0];
  assert.equal(traceEl.props.open, undefined, 'manual click collapses running trace');

  // New event arrives: manual collapsed state MUST persist
  storeRun.bumpVersion([
    ...initialEvents,
    { seq: 3, itemId: 't2', type: 'tool_call_update', status: 'ok', payload: { name: 'run_shell', target: 'npm test', status: 'completed', durationMs: 120 } }
  ]);
  tree = wsRun.render();
  traceEl = findAll(tree, n => n.type === 'details' && n.props?.className?.includes('asub-trace'))[0];
  assert.equal(traceEl.props.open, undefined, 'new incoming events must NOT reset user manual toggle');

  // 2) Running Gemini Desktop with waiting_approval MUST keep .asub-live visible
  const hWait = createHookHarness();
  const sessionWait = {
    sessionId: 's-wait',
    backend: 'gemini-desktop',
    status: 'running',
    latestStatusPhase: 'waiting_approval',
    latestStatusLine: '等待用户确认命令执行',
    latestRunId: 'r-wait'
  };
  const runWait = { runId: 'r-wait', turn: 1, backend: 'gemini-desktop', status: 'running', promptSummary: '执行部署' };
  const waitEvents = [
    ...initialEvents,
    { seq: 3, itemId: 'status_line', type: 'status', payload: { phase: 'waiting_approval', text: '等待用户确认命令执行' } }
  ];
  const wsWait = mountWorkspace(hWait, makeWorkspaceStore({ session: sessionWait, run: runWait, events: waitEvents }), 's-wait');
  const waitTree = wsWait.render();
  assert.equal(findAll(waitTree, n => n.props?.className === 'asub-live').length, 1, 'waiting_approval keeps .asub-live banner');

  // 3) Finished Gemini Desktop turn (>=10 tools): default collapsed -> click to expand -> filter pills -> click row detail
  const hDone = createHookHarness();
  const sessionDone = {
    sessionId: 's-done',
    backend: 'gemini-desktop',
    status: 'completed',
    cwd: '/Users/example/repo',
    latestRunId: 'r-done'
  };
  const runDone = { runId: 'r-done', turn: 1, backend: 'gemini-desktop', status: 'completed', promptSummary: '重构界面' };
  const doneEvents = [];
  for (let i = 0; i < 12; i++) {
    const isEdit = i === 2 || i === 5;
    const isCmd = i === 8;
    const isErr = i === 8;
    doneEvents.push({
      seq: i + 1,
      itemId: `d-${i}`,
      type: 'tool_call_update',
      status: isErr ? 'error' : 'ok',
      payload: {
        name: isEdit ? 'fs_edit' : isCmd ? 'run_shell' : 'fs_read',
        target: isCmd ? 'npm run test:unit' : `/Users/example/repo/src/file-${i}.mjs`,
        status: isErr ? 'failed' : 'completed',
        exitCode: isErr ? 2 : 0,
        durationMs: 25 + i,
        errorSummary: isErr ? 'AssertionError: expected 1 to equal 2' : undefined
      }
    });
  }
  const wsDone = mountWorkspace(hDone, makeWorkspaceStore({ session: sessionDone, run: runDone, events: doneEvents }), 's-done');
  let doneTree = wsDone.render();
  let doneTrace = findAll(doneTree, n => n.type === 'details' && n.props?.className?.includes('asub-trace'))[0];
  assert.equal(doneTrace.props.open, undefined, 'finished trace with tools defaults to collapsed');
  const doneHead = textOf(findAll(doneTrace, n => n.type === 'summary')[0]);
  assert.match(doneHead, /已完成 12 项操作（读 9 · 改 2 · 命令 1）/);
  assert.match(doneHead, /1 项异常/);

  // Expand finished trace
  findAll(doneTrace, n => n.type === 'summary')[0].props.onClick({ preventDefault() {} });
  doneTree = wsDone.render();
  doneTrace = findAll(doneTree, n => n.type === 'details' && n.props?.className?.includes('asub-trace'))[0];
  assert.equal(doneTrace.props.open, true);
  assert.equal(findAll(doneTrace, n => n.props?.['data-trace-row'] === 'true').length, 12);

  // Filter: 变更与命令(3)
  const editCmdBtn = findAll(doneTrace, n => n.props?.['data-filter'] === 'edit_cmd')[0];
  assert.ok(editCmdBtn, 'edit_cmd filter pill rendered for >=10 tools');
  editCmdBtn.props.onClick();
  doneTree = wsDone.render();
  doneTrace = findAll(doneTree, n => n.type === 'details' && n.props?.className?.includes('asub-trace'))[0];
  assert.equal(findAll(doneTrace, n => n.props?.['data-trace-row'] === 'true').length, 3);

  // Filter: 异常(1)
  const errBtn = findAll(doneTrace, n => n.props?.['data-filter'] === 'error')[0];
  errBtn.props.onClick();
  doneTree = wsDone.render();
  doneTrace = findAll(doneTree, n => n.type === 'details' && n.props?.className?.includes('asub-trace'))[0];
  const errRows = findAll(doneTrace, n => n.props?.['data-trace-row'] === 'true');
  assert.equal(errRows.length, 1);
  assert.match(textOf(errRows[0]), /退出 2/);

  // Expand tool row detail drawer
  errRows[0].props.onClick();
  doneTree = wsDone.render();
  doneTrace = findAll(doneTree, n => n.type === 'details' && n.props?.className?.includes('asub-trace'))[0];
  const detailDrawer = findAll(doneTrace, n => n.props?.className === 'asub-tool-detail')[0];
  assert.ok(detailDrawer, 'clicking row opens in-place detail drawer');
  assert.match(textOf(detailDrawer), /AssertionError: expected 1 to equal 2/);

  // 4) All backends (Claude / Codex / agy) unify onto activity_trace (Track N3-B)
  for (const backend of ['claude', 'codex', 'agy']) {
    const segs = buildRunSegments(doneEvents, { backend, isRunning: false });
    assert.equal(segs.filter(s => s.type === 'activity_trace').length, 1, `${backend} produces unified activity_trace`);
    assert.equal(segs.some(s => s.type === 'toolGroup'), false, `${backend} merges tools into activity_trace`);
  }
});

test('M2-6: Static UI redlines (no unsafe DOM APIs, no new backdrop-filter, overscroll-behavior: contain)', () => {
  const files = [
    'src/ui/native/activity-trace.mjs',
    'src/ui/native/gemini-display.mjs',
    'src/ui/native/shared.mjs',
    'src/ui/shared/status-meta.mjs',
    'src/ui/native/components/workspace.mjs',
    'src/ui/native/styles.mjs'
  ];
  const forbidden = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML|uiToken)\b|globalThis\.confirm\s*\(|from\s+['"]node:/;
  for (const rel of files) {
    const src = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
    assert.equal(forbidden.test(src), false, `${rel} must not violate UI redlines`);
  }
  // Zero backdrop-filter allowed across NATIVE_STYLES (removed from .asub-sticky-save too)
  const backdropCount = (NATIVE_STYLES.match(/backdrop-filter/g) || []).length;
  assert.equal(backdropCount, 0, `zero backdrop-filter allowed in NATIVE_STYLES (found ${backdropCount})`);
  const traceCssStart = NATIVE_STYLES.indexOf('/* Batch M:');
  assert.ok(traceCssStart > 0);
  const traceCssBlock = NATIVE_STYLES.slice(traceCssStart, NATIVE_STYLES.indexOf('@container', traceCssStart));
  assert.equal(/backdrop-filter/.test(traceCssBlock), false, 'Batch M trace CSS must not add backdrop-filter');
  assert.doesNotMatch(NATIVE_STYLES, /\.asub-trace-body\{[^}]*(?:max-height|overflow-y:auto)/, '.asub-trace-body must not create a nested scroll box');
  assert.match(NATIVE_STYLES, /\.asub-ws-scroll\{[^}]*overscroll-behavior:contain/);
});

test('a thought that is only a bold title stays small text, and a title keeps its body', async () => {
  const { splitThinkingTitles } = await import('../src/ui/native/activity-trace.mjs');
  assert.deepEqual(splitThinkingTitles('**Restoring timing**'), { titles: ['Restoring timing'], body: '' });
  assert.deepEqual(splitThinkingTitles('**One**\n**Two**\n\nWhy it **matters**.'), { titles: ['One', 'Two'], body: 'Why it **matters**.' });
  assert.deepEqual(splitThinkingTitles('Look at **a** and **b**'), { titles: [], body: 'Look at **a** and **b**' });
  assert.deepEqual(splitThinkingTitles('**a** and **b**'), { titles: [], body: '**a** and **b**' });
});
