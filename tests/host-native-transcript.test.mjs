import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHostNativeSubagents } from '../src/core/host-native-subagents.mjs';
import { decodeAgyArgValue, describeNativeTool, parseNativeRunId } from '../src/core/host-native-transcript.mjs';
import { buildActivityTrace } from '../src/ui/native/activity-trace.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets, toolIconName } from '../src/ui/native/shared.mjs';

function createHarness() {
  const states = [];
  const refs = [];
  let si = 0;
  let ri = 0;
  const R = {
    Fragment: Symbol.for('react.fragment'),
    memo: fn => fn,
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false);
      return { type, props: { ...(props || {}), children: flat.length <= 1 ? flat[0] : flat } };
    },
    cloneElement(el, props) {
      return { ...el, props: { ...(el?.props || {}), ...(props || {}) } };
    },
    useState(init) {
      const idx = si++;
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
      return [states[idx], v => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
    },
    useRef(init) {
      const idx = ri++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useMemo(fn) { return fn(); },
    useCallback(fn) { return fn; },
    useEffect() {},
    useLayoutEffect() {},
    useSyncExternalStore: (_sub, getSnap) => getSnap()
  };
  const render = (fn, props = {}) => { si = 0; ri = 0; return fn(props); };
  return { R, render };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const x of node) findAll(x, pred, out); return out; }
  if (pred(node)) out.push(node);
  if (node.props && 'children' in node.props) findAll(node.props.children, pred, out);
  return out;
}

function textOf(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node.props?.children);
}

test('decodeAgyArgValue decodes double-encoded JSON and mid-string truncation markers', () => {
  assert.deepEqual(decodeAgyArgValue('"/tmp/foo.mjs"'), { value: '/tmp/foo.mjs', truncated: false });
  assert.deepEqual(decodeAgyArgValue('[{"pattern":"foo"}]'), { value: [{ pattern: 'foo' }], truncated: false });
  const cut = decodeAgyArgValue('"line1\\nline2\\n<truncated 420 bytes>\nend"');
  assert.equal(cut.truncated, true);
  assert.match(cut.value, /line1\nline2/);
  assert.match(cut.value, /省略 420 字节/);
  assert.match(cut.value, /end$/);
});

test('parseNativeRunId and describeNativeTool normalize Antigravity/Claude/Codex tools', () => {
  assert.deepEqual(parseNativeRunId('nativerun:native:antigravity:abc'), { sessionId: 'native:antigravity:abc', turn: 1 });
  assert.deepEqual(parseNativeRunId('nativerun:native:antigravity:abc~3'), { sessionId: 'native:antigravity:abc', turn: 3 });
  assert.equal(parseNativeRunId('nativerun:native:antigravity:abc~1'), null);

  const search = describeNativeTool('antigravity', 'mcp_agy-fast_fast_batch_search', {
    queries: [{ pattern: 'foo' }, { pattern: 'bar' }],
    toolSummary: 'Search symbols'
  });
  assert.equal(search.kind, 'search');
  assert.equal(search.action, '搜索');
  assert.equal(search.target, 'foo | bar');
  assert.equal(search.description, 'Search symbols');

  const checks = describeNativeTool('antigravity', 'mcp_agy-fast_fast_run_checks', {
    commands: [{ name: 'unit', command: 'npm test' }]
  });
  assert.equal(checks.kind, 'command');
  assert.equal(checks.action, '检查');
  assert.equal(toolIconName(checks.name, checks.kind), 'terminal');

  const focus = describeNativeTool('antigravity', 'update_focus', { focus: '正在核对前端渲染' });
  assert.equal(focus.note, '正在核对前端渲染');

  const claudeRead = describeNativeTool('claude', 'Read', { file_path: '/src/a.mjs', offset: 10, limit: 20 });
  assert.equal(claudeRead.kind, 'read');
  assert.equal(claudeRead.target, '/src/a.mjs:10-29');

  const codexCmd = describeNativeTool('codex', 'exec_command', { cmd: 'git status --short', workdir: '/repo' });
  assert.equal(codexCmd.kind, 'command');
  assert.equal(codexCmd.target, 'git status --short');
});

test('Antigravity native transcript supports multi-turn, full-log hydration, attachments, errors, live running & detailRevision', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-native-rich-'));
  const stateDir = join(home, 'state');
  const subId = 'sub-rich-001';
  const parentId = 'parent-001';
  const logDir = join(home, '.gemini', 'antigravity', 'brain', subId, '.system_generated', 'logs');
  mkdirSync(logDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const fullReport = '## 排查报告\n1. 已定位双层编码参数\n2. 已恢复完整正文与附件';
  const compactRows = [
    { step_index: 0, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-15T10:00:00Z', content: 'SDK memory hook' },
    { step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-15T10:00:01Z', content: `The following is a <SYSTEM_MESSAGE>\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T10:00:01Z sender=${parentId} content=请检查界面截图与命令输出\n</SYSTEM_MESSAGE>` },
    {
      step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-15T10:00:02Z',
      model: 'gemini-4-neon-high', input_tokens: 1000, cache_read_tokens: 500, output_tokens: 200,
      thinking: '先看截图再跑命令确认。',
      tool_calls: [
        { name: 'update_focus', args: { focus: '"检查截图与命令输出"' } },
        { name: 'read_file', args: { Path: '"/repo/ui.png"' } },
        { name: 'run_command', args: { CommandLine: '"npm test"', toolSummary: '"Run unit tests"' } }
      ]
    },
    { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-15T10:00:03Z', content: 'Created At: 2026-12-15T10:00:02Z\nCompleted At: 2026-12-15T10:00:03Z\nFocus updated' },
    {
      step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-15T10:00:04Z',
      content: 'Created At: 2026-12-15T10:00:02Z\nCompleted At: 2026-12-15T10:00:04Z\nShowing binary file of type image/png',
      media: [{ mime_type: 'image/png', uri: 'file:///tmp/step_4_media_0.png' }]
    },
    {
      step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'ERROR', created_at: '2026-12-15T10:00:06Z',
      exit_code: 2, content: 'Created At: 2026-12-15T10:00:04Z\nCompleted At: 2026-12-15T10:00:06Z\nAssertionError: boom'
    },
    { step_index: 6, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', created_at: '2026-12-15T10:00:07Z', error: 'Transient RPC timeout' },
    {
      step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-15T10:00:08Z',
      model: 'gemini-4-neon-high', input_tokens: 1200, cache_read_tokens: 900, output_tokens: 400,
      truncated_fields: ['tool_calls'],
      tool_calls: [{ name: 'send_message', args: { Recipient: `"${parentId}"`, Message: '"## 排查报告\\n<truncated 120 bytes>"' } }]
    },
    { step_index: 8, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-15T10:00:09Z', content: 'Message sent' },
    { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-15T10:00:10Z', content: '已将报告发给主代理。' },
    { step_index: 10, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-15T10:01:00Z', content: `The following is a <SYSTEM_MESSAGE>\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T10:01:00Z sender=${parentId} content=请补充第二轮检查\n</SYSTEM_MESSAGE>` },
    {
      step_index: 11, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-15T10:01:02Z',
      tool_calls: [{ name: 'mcp_agy-fast_fast_run_checks', args: { commands: '[{"name":"lint","command":"npm run lint"}]' } }]
    }
  ];
  const fullRows = compactRows.map(row => row.step_index === 7 ? {
    ...row,
    truncated_fields: [],
    tool_calls: [{ name: 'send_message', args: { Recipient: parentId, Message: fullReport } }]
  } : row);

  const compactPath = join(logDir, 'transcript.jsonl');
  const fullPath = join(logDir, 'transcript_full.jsonl');
  writeFileSync(compactPath, compactRows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  writeFileSync(fullPath, fullRows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  let clock = Date.parse('2026-12-15T10:01:05Z');
  const hostNative = createHostNativeSubagents({ paths: { stateDir }, homeDir: home, now: () => clock });
  try {
    hostNative.reportAntigravity(parentId, [{ id: subId, title: 'Rich Subagent', status: 'running', updatedAt: clock }]);
    const sid = `native:antigravity:${subId}`;
    const d1 = hostNative.getSessionDetail({ sessionId: sid });
    assert.equal(d1.runs.length, 2, 'follow-up parent SYSTEM_MESSAGE splits into 2 turns');
    assert.equal(d1.runs[0].prompt, '请检查界面截图与命令输出');
    assert.equal(d1.runs[0].finalText, fullReport, 'truncated send_message hydrated from transcript_full.jsonl');
    assert.equal(d1.runs[1].runId, `nativerun:${sid}~2`);
    assert.equal(d1.session.latestRunId, d1.runs[1].runId);
    assert.equal(d1.runs[1].status, 'running');
    assert.match(d1.session.latestStatusLine || '', /检查/);

    const t1Events = hostNative.getRunEvents({ runId: d1.runs[0].runId, sinceSeq: 0 });
    assert.ok(t1Events.some(e => e.type === 'thinking_done' && e.payload?.milestone && e.payload.text === '检查截图与命令输出'));
    const imgRead = t1Events.find(e => e.payload?.name === 'read_file');
    assert.equal(imgRead?.payload?.target, '/repo/ui.png');
    assert.deepEqual(imgRead?.payload?.attachments, ['image/png · step_4_media_0.png']);
    assert.equal(imgRead?.payload?.durationMs, 2000);
    const cmdEv = t1Events.find(e => e.payload?.name === 'run_command');
    assert.equal(cmdEv?.status, 'error');
    assert.equal(cmdEv?.payload?.exitCode, 2);
    assert.equal(cmdEv?.payload?.description, 'Run unit tests');
    assert.ok(t1Events.some(e => e.payload?.name === 'error' && /Transient RPC timeout/.test(e.payload.output)));

    const t2Events = d1.latestRunEvents;
    assert.equal(t2Events.length, 1);
    assert.equal(t2Events[0].status, 'running', 'unanswered tool call in running turn stays running');
    assert.equal(t2Events[0].payload.toolKind, 'command');
    assert.equal(t2Events[0].payload.actionLabel, '检查');

    // Append completion to turn 2 and verify detailRevision advances + incremental sinceSeq works
    const prevRev = d1.detailRevision;
    const prevSeq = d1.runs[1].lastSeq;
    const extra = { step_index: 12, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-15T10:01:06Z', content: 'Created At: 2026-12-15T10:01:02Z\nCompleted At: 2026-12-15T10:01:06Z\nAll checks passed' };
    writeFileSync(compactPath, [...compactRows, extra].map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const d2 = hostNative.getSessionDetail({ sessionId: sid });
    assert.notEqual(d2.detailRevision, prevRev, 'detailRevision advances when transcript.jsonl grows');
    const delta = hostNative.getRunEvents({ runId: d2.runs[1].runId, sinceSeq: prevSeq });
    assert.equal(delta.length, 1);
    assert.equal(delta[0].status, 'ok');
    assert.match(delta[0].payload.output, /All checks passed/);
  } finally {
    hostNative.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('UI integration: activity-trace honors toolKind, TurnView avoids duplicating send_message report, detail renders description & attachments, rpc-store replaces native events authoritatively', async () => {
  const trace = buildActivityTrace([
    {
      type: 'toolGroup',
      key: 'g1',
      events: [
        { seq: 1, itemId: 'n1', type: 'tool_call_update', status: 'ok', payload: { name: 'mcp_agy-fast_fast_run_checks', toolKind: 'command', actionLabel: '检查', target: 'unit' } },
        { seq: 2, itemId: 'n2', type: 'tool_call_update', status: 'ok', payload: { name: 'webview_browser', toolKind: 'web', actionLabel: '浏览器', target: 'https://example.com' } }
      ]
    }
  ]);
  assert.equal(trace[0].counts.command, 1);
  assert.equal(trace[0].counts.web, 1);

  const h = createHarness();
  const UI = createUiKit({ React: h.R });
  const Widgets = createSharedWidgets(UI);
  const reportText = '完整报告正文：所有 10 项校验已通过。';
  const session = {
    sessionId: 'native:antigravity:ui-1',
    origin: 'host-native',
    readOnly: true,
    backend: 'agy',
    title: 'Native UI Test',
    status: 'idle',
    latestRunStatus: 'completed',
    updatedAt: 5000
  };
  const run = {
    runId: 'nativerun:native:antigravity:ui-1',
    turn: 1,
    status: 'completed',
    promptSummary: '检查结果',
    finalText: reportText,
    startedAt: 1000,
    endedAt: 4000
  };
  const runEvents = [
    {
      seq: 10, itemId: 'n-read', type: 'tool_call_update', status: 'ok',
      payload: {
        name: 'read_file', toolKind: 'read', actionLabel: '读取',
        target: '/repo/screen.png', description: 'Inspect screenshot',
        attachments: ['image/png · screen.png'], inputPreview: 'Path: /repo/screen.png', argsTruncated: true
      }
    },
    { seq: 20, itemId: 'n-report', type: 'text_done', status: 'done', payload: { text: reportText, source: 'send_message' } },
    { seq: 30, itemId: 'n-close', type: 'text_done', status: 'done', payload: { text: '已汇报给主代理。' } }
  ];
  const store = {
    state: {
      sessions: [session],
      details: new Map([[session.sessionId, { session, runs: [run], latestRunEvents: runEvents }]]),
      runEvents: new Map([[run.runId, runEvents]]),
      queuedBySession: new Map(),
      settings: { global: {}, backends: {} }
    },
    subscribe: () => () => {},
    getRevision: () => 0,
    emit() {},
    request: async () => ({ ok: true }),
    refreshSessions: async () => ({}),
    loadSessionDetail: async () => null,
    loadRunEvents: async () => runEvents
  };
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter: { currentConversationId: () => 'c1' } });
  const expandTree = node => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(expandTree);
    if (typeof node.type === 'function') return expandTree(node.type(node.props || {}));
    if (node.props && 'children' in node.props) {
      return { ...node, props: { ...node.props, children: expandTree(node.props.children) } };
    }
    return node;
  };
  let ws = expandTree(h.render(SubagentWorkspaceView, { mode: 'docked', initialSessionId: session.sessionId, sessionId: session.sessionId }));
  const fullText = textOf(ws);
  assert.equal(fullText.split(reportText).length - 1, 1, 'send_message report rendered once even when followed by short closing text');

  // Expand the activity trace & tool row and verify description, attachment chip, and truncated-args label
  const traceHead = findAll(ws, n => n.props?.className === 'asub-trace-head')[0];
  if (traceHead?.props?.['aria-expanded'] === false) {
    traceHead.props.onClick({ preventDefault() {} });
    ws = expandTree(h.render(SubagentWorkspaceView, { mode: 'docked', initialSessionId: session.sessionId, sessionId: session.sessionId }));
  }
  const toolBtn = findAll(ws, n => n.props?.['data-trace-row'] === 'true')[0];
  assert.ok(toolBtn);
  assert.match(textOf(toolBtn), /读取/);
  toolBtn.props.onClick();
  ws = expandTree(h.render(SubagentWorkspaceView, { mode: 'docked', initialSessionId: session.sessionId, sessionId: session.sessionId }));
  const detailNode = findAll(ws, n => n.props?.className === 'asub-tool-detail')[0];
  assert.ok(detailNode);
  const detailText = textOf(detailNode);
  assert.match(detailText, /Inspect screenshot/);
  assert.match(detailText, /附件 image\/png · screen\.png/);
  assert.match(detailText, /参数 \/ 输入（已截断）/);

  // rpc-store treats host-native applyDetail as authoritative (dropped/compacted old items do not linger)
  let detailCalls = 0;
  let rpcStore;
  rpcStore = createRpcStore({
    transport: wire => {
      const { id, method } = JSON.parse(wire);
      queueMicrotask(() => {
        if (method === 'sessions.detail') {
          detailCalls += 1;
          const result = detailCalls === 1
            ? { ok: true, session, runs: [run], latestRunEvents: [{ seq: 1, updatedSeq: 1, itemId: 'old-pending', type: 'tool_call', status: 'running', payload: { name: 'read_file' } }] }
            : { ok: true, session, runs: [run], latestRunEvents: [{ seq: 1, updatedSeq: 1, itemId: 'old-pending', type: 'tool_call_update', status: 'neutral', payload: { name: 'read_file' } }] };
          rpcStore.receive(id, result);
        } else {
          rpcStore.receive(id, { ok: true });
        }
      });
    }
  });
  try {
    await rpcStore.loadSessionDetail(session.sessionId);
    assert.equal(rpcStore.state.runEvents.get(run.runId)?.[0]?.status, 'running');
    await rpcStore.loadSessionDetail(session.sessionId);
    assert.equal(rpcStore.state.runEvents.get(run.runId)?.[0]?.status, 'neutral');
  } finally {
    rpcStore.dispose();
  }
});
