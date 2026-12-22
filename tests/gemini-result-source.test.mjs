import assert from 'node:assert/strict';
import test from 'node:test';

import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createHostAdapter } from '../src/ui/native/host-adapter.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import {
  createWorkspaceView,
  sameTurnProps,
  shouldShowGeminiResultSource
} from '../src/ui/native/components/workspace.mjs';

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

function textOf(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return (node.children || []).map(textOf).join('');
}

function renderWorkspace({ backend, runs, runEvents = {} }) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {
    addEventListener() {},
    removeEventListener() {},
    activeElement: null,
    getSelection: () => null
  };
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    innerWidth: 1440,
    innerHeight: 900
  };
  try {
    const harness = createMiniReact();
    const UI = createUiKit({ React: harness.R });
    const Widgets = {
      ...createSharedWidgets(UI),
      NativeMarkdownView: ({ markdown }) => harness.R.createElement('div', { 'data-testid': 'mock-md' }, markdown)
    };
    const adapter = createHostAdapter({ React: harness.R });
    const session = {
      sessionId: 'sess_test',
      conversationId: 'conv_test',
      title: 'Test Session',
      backend,
      status: runs[runs.length - 1]?.status || 'completed'
    };
    const state = {
      sessions: [session],
      details: new Map([[session.sessionId, { session, runs }]]),
      runEvents: new Map(Object.entries(runEvents)),
      runPrompts: new Map(),
      prompts: new Map(),
      queuedBySession: new Map(),
      settings: null,
      probes: null,
      status: null,
      error: null,
      connected: true,
      ui: { fullPageTab: 'workspace' }
    };
    const store = {
      state,
      emit() {},
      subscribe() { return () => {}; },
      subscribeSlice() { return () => {}; },
      subscribeSlices() { return () => {}; },
      getSliceVersion() { return 1; },
      getSliceRevision() { return '0'; },
      getRevision() { return 1; },
      getSnapshot() { return state; },
      request: async () => ({ ok: true }),
      refreshSessions: async () => [],
      loadSessionDetail: async () => null
    };
    const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter });
    return harness.expand(harness.R.createElement(SubagentWorkspaceView, {
      initialSessionId: session.sessionId,
      conversationId: session.conversationId,
      mode: 'docked'
    }));
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
}

test('shouldShowGeminiResultSource requires a formal Gemini report', () => {
  assert.equal(shouldShowGeminiResultSource({
    backend: 'gemini-desktop',
    run: { status: 'completed' },
    showFinal: true
  }), true);
  assert.equal(shouldShowGeminiResultSource({
    backend: 'claude',
    run: { status: 'completed' },
    showFinal: true
  }), false);
  assert.equal(shouldShowGeminiResultSource({
    backend: 'gemini-desktop',
    run: { status: 'input_required' },
    showFinal: true
  }), false);
  assert.equal(shouldShowGeminiResultSource({
    backend: 'gemini-desktop',
    run: { status: 'running' },
    showFinal: true
  }), false);
  assert.equal(shouldShowGeminiResultSource({
    backend: 'gemini-desktop',
    run: { status: 'failed', errorCode: 'worker-reported-failure' },
    showFinal: true
  }), false);
  assert.equal(shouldShowGeminiResultSource({
    backend: 'gemini-desktop',
    run: { status: 'failed', errorCode: 'worker-reported-failure', finalText: '   ' },
    showFinal: true
  }), false);
  assert.equal(shouldShowGeminiResultSource({
    backend: 'gemini-desktop',
    run: { status: 'failed', errorCode: 'worker-reported-failure', finalText: '图像附件不可见', errorMessage: '失败' },
    showFinal: true
  }), true);
  assert.equal(shouldShowGeminiResultSource({
    backend: 'gemini-desktop',
    run: { status: 'failed', errorCode: 'worker-reported-failure', finalText: '图像附件不可见' },
    showFinal: false
  }), false);
  assert.equal(shouldShowGeminiResultSource({
    backend: 'gemini-desktop',
    run: { status: 'failed', errorCode: 'gemini-ui-error', finalText: '部分输出' },
    showFinal: true
  }), false);
  assert.equal(shouldShowGeminiResultSource({
    backend: 'claude',
    run: { status: 'failed', errorCode: 'worker-reported-failure', finalText: '报告' },
    showFinal: true
  }), false);
  assert.equal(shouldShowGeminiResultSource({
    backend: 'gemini-desktop',
    run: { status: 'completed', errorMessage: 'warn' },
    showFinal: true
  }), false);
  assert.equal(shouldShowGeminiResultSource({
    backend: 'gemini-desktop',
    run: { status: 'completed' },
    showFinal: false
  }), false);
});

test('sameTurnProps invalidates memoization when backend changes', () => {
  const run = { runId: 'r1', turn: 1, status: 'completed', finalText: 'ok' };
  const base = {
    backend: 'claude',
    run,
    events: [],
    eventsVersion: 1,
    turnIndex: 0,
    expandedThinking: {},
    expandedGroups: {},
    expandedTools: {},
    expandedPrompts: {},
    copiedKey: '',
    promptState: null
  };
  assert.equal(sameTurnProps(base, { ...base }), true);
  assert.equal(sameTurnProps(base, { ...base, backend: 'gemini-desktop' }), false);
});

test('Gemini Desktop completed turn renders small "来自 RESULT.md" right above formal output and keeps write-proof warning', () => {
  const tree = renderWorkspace({
    backend: 'gemini-desktop',
    runs: [{
      runId: 'r_done',
      turn: 1,
      status: 'completed',
      promptSummary: '检查任务',
      finalText: '正式交付正文'
    }],
    runEvents: {
      r_done: [
        { itemId: 'gdstep:s1', type: 'thinking_done', status: 'done', payload: { text: '临时步骤', milestone: true } },
        { itemId: 'delivery-verification', type: 'delivery_warning', status: 'warning', payload: { code: 'incomplete-write-proof', missing: ['RESULT.md'] } }
      ]
    }
  });

  const turn = findAll(tree, n => n.props?.['data-run-id'] === 'r_done')[0];
  assert.ok(turn, 'turn should render');

  const sourceNodes = findAll(turn, n => n.props?.['data-testid'] === 'agysub-gemini-result-source');
  assert.equal(sourceNodes.length, 1);
  assert.equal(sourceNodes[0].props.className, 'asub-setting-helper');
  assert.equal(textOf(sourceNodes[0]), '来自 RESULT.md');

  const proofNodes = findAll(turn, n => n.props?.role === 'status' && textOf(n).includes('缺少本轮签名记录'));
  assert.equal(proofNodes.length, 1, 'signature missing warning must be preserved');

  const sourceIdx = turn.children.findIndex(c => c?.props?.['data-testid'] === 'agysub-gemini-result-source');
  const mdIdx = turn.children.findIndex(c => c?.props?.['data-testid'] === 'mock-md');
  assert.ok(sourceIdx >= 0 && mdIdx === sourceIdx + 1, 'source label must sit directly above formal output');
});

test('Gemini Desktop question, running step, error, and other backends do not show "来自 RESULT.md"', () => {
  const gdNonFormal = renderWorkspace({
    backend: 'gemini-desktop',
    runs: [
      { runId: 'r_ask', turn: 1, status: 'input_required', promptSummary: '任务1', finalText: '请确认参数？' },
      { runId: 'r_run', turn: 2, status: 'running', promptSummary: '任务2', finalText: '' },
      { runId: 'r_err', turn: 3, status: 'failed', promptSummary: '任务3', finalText: '部分输出', errorCode: 'gemini-ui-error', errorMessage: '执行失败' },
      { runId: 'r_err_empty', turn: 4, status: 'failed', promptSummary: '任务4', finalText: '', errorCode: 'worker-reported-failure', errorMessage: '执行失败' }
    ],
    runEvents: {
      r_run: [{ itemId: 'gdstep:s1', type: 'thinking_delta', status: 'running', payload: { text: '正在分析', milestone: true } }]
    }
  });
  assert.equal(findAll(gdNonFormal, n => n.props?.['data-testid'] === 'agysub-gemini-result-source').length, 0);
  assert.equal(textOf(gdNonFormal).includes('来自 RESULT.md'), false);

  for (const otherBackend of ['claude', 'codex', 'agy']) {
    const otherTree = renderWorkspace({
      backend: otherBackend,
      runs: [{ runId: `r_${otherBackend}`, turn: 1, status: 'completed', promptSummary: '任务', finalText: '其他后端输出' }]
    });
    assert.equal(findAll(otherTree, n => n.props?.['data-testid'] === 'agysub-gemini-result-source').length, 0);
    assert.equal(textOf(otherTree).includes('来自 RESULT.md'), false);
  }
});

test('Gemini Desktop worker-reported-failure with real non-empty report renders "来自 RESULT.md" above report', () => {
  const tree = renderWorkspace({
    backend: 'gemini-desktop',
    runs: [{
      runId: 'r_fail_report',
      turn: 1,
      status: 'failed',
      promptSummary: '查看截图',
      finalText: '图像附件不可见，无法验收。',
      errorCode: 'worker-reported-failure',
      errorMessage: '图像附件不可见'
    }]
  });
  const turn = findAll(tree, n => n.props?.['data-run-id'] === 'r_fail_report')[0];
  assert.ok(turn);
  const sourceNodes = findAll(turn, n => n.props?.['data-testid'] === 'agysub-gemini-result-source');
  assert.equal(sourceNodes.length, 1);
  assert.equal(textOf(sourceNodes[0]), '来自 RESULT.md');
  const sourceIdx = turn.children.findIndex(c => c?.props?.['data-testid'] === 'agysub-gemini-result-source');
  const mdIdx = turn.children.findIndex(c => c?.props?.['data-testid'] === 'mock-md');
  assert.ok(sourceIdx >= 0 && mdIdx === sourceIdx + 1);
});
