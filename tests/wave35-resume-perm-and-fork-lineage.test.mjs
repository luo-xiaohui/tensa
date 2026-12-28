import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getDataPaths } from '../src/shared/constants.mjs';
import { SettingsStore, checkResumePermissionTransition } from '../src/shared/profiles.mjs';
import { DbClient } from '../src/db/client.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createHostAdapter } from '../src/ui/native/host-adapter.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';

function createMiniReact() {
  const instances = new Map();
  let currentId = null;
  let hookIdx = 0;
  const ensure = id => {
    let inst = instances.get(id);
    if (!inst) { inst = { states: [], refs: [], memos: [], effects: [] }; instances.set(id, inst); }
    return inst;
  };
  const R = {
    Fragment: Symbol.for('w35.fragment'),
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter(c => c != null && c !== false && c !== true) };
    },
    cloneElement(el, props, ...children) {
      if (!el || typeof el !== 'object') return el;
      return { ...el, props: { ...(el.props || {}), ...(props || {}) }, children: children.length ? children.flat(Infinity).filter(c => c != null && c !== false && c !== true) : el.children };
    },
    useState(init) {
      const inst = ensure(currentId); const i = hookIdx++;
      if (!(i in inst.states)) inst.states[i] = typeof init === 'function' ? init() : init;
      return [inst.states[i], next => { inst.states[i] = typeof next === 'function' ? next(inst.states[i]) : next; }];
    },
    useRef(init) {
      const inst = ensure(currentId); const i = hookIdx++;
      if (!(i in inst.refs)) inst.refs[i] = { current: init };
      return inst.refs[i];
    },
    useMemo(fn, deps) {
      const inst = ensure(currentId); const i = hookIdx++;
      const prev = inst.memos[i];
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        inst.memos[i] = { value: fn(), deps };
      }
      return inst.memos[i].value;
    },
    useCallback(fn) { return fn; },
    useEffect() {},
    useLayoutEffect() {},
    useSyncExternalStore(_s, get) { return get(); },
    memo(comp) { return comp; }
  };
  function expand(node, path = 'root') {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((c, i) => expand(c, `${path}[${i}]`));
    if (node.type === R.Fragment) return { type: 'fragment', props: {}, children: (node.children || []).map((c, i) => expand(c, `${path}.f${i}`)) };
    if (typeof node.type === 'function') {
      const id = `${path}/${node.props?.key ?? node.type.name ?? 'fn'}`;
      const prevId = currentId, prevIdx = hookIdx;
      currentId = id; hookIdx = 0;
      const out = node.type({ ...(node.props || {}), children: node.children });
      currentId = prevId; hookIdx = prevIdx;
      return expand(out, id);
    }
    return { ...node, children: (node.children || []).map((c, i) => expand(c, `${path}.${i}`)) };
  }
  return { R, expand };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out; }
  if (pred(node)) out.push(node);
  if (node.props?.content) findAll(node.props.content, pred, out);
  if (node.props?.trigger) findAll(node.props.trigger, pred, out);
  for (const c of node.children || []) findAll(c, pred, out);
  return out;
}

function findByTestId(node, id) {
  return findAll(node, n => n.props?.['data-testid'] === id)[0] || null;
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return textOf(node.children);
  return '';
}

function makeFakeStore(state = {}) {
  const calls = [];
  return {
    calls,
    state: {
      connected: true,
      reconnecting: false,
      sessions: [],
      details: new Map(),
      runEvents: new Map(),
      runLive: new Map(),
      queuedBySession: new Map(),
      status: { ok: true, backendHealth: {} },
      settings: {
        global: { permissionCeiling: 'full-access' },
        platforms: {
          codex: { permissionCeiling: 'full-access' },
          claude: { permissionCeiling: 'full-access' }
        }
      },
      modelCatalog: null,
      probes: null,
      ...state
    },
    subscribe() { return () => {}; },
    getRevision() { return 0; },
    emit() {},
    supportsMethod() { return true; },
    liveIdleMs() { return null; },
    isDetailLoading() { return false; },
    async loadSessionDetail(id) { calls.push(['loadSessionDetail', id]); return null; },
    async loadRunEvents() { return []; },
    async refreshSessions() { calls.push(['refreshSessions']); },
    async loadSettings() { calls.push(['loadSettings']); },
    async request(method, params) {
      calls.push(['request', method, params]);
      if (method === 'runs.start') return { runId: 'run_next_1', sessionId: params.sessionId };
      return { ok: true };
    }
  };
}

test('Wave 3.5: Codex & Claude support in-place resume permission changes, auto-disable web search on upgrade, and persist fork lineage', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tensa-w35-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = getDataPaths(join(root, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  await db.start();
  t.after(() => db.close());

  const settingsStore = new SettingsStore(paths.settingsJson);
  const eventBus = new EventBus(db);
  const executed = [];
  const fakeBackend = name => ({
    name,
    async probe() { return { available: true }; },
    async execute(ctx) {
      executed.push({
        backend: name,
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        turn: ctx.turn,
        isResume: Boolean(ctx.isResume),
        isFork: Boolean(ctx.isFork),
        permission: ctx.permission,
        allowWebSearch: Boolean(ctx.allowWebSearch)
      });
      await ctx.onBackendSessionId(`${name}_native_${ctx.sessionId}`);
      return { status: 'completed', finalText: `ok:${ctx.permission}:${ctx.allowWebSearch ? 'web' : 'noweb'}` };
    }
  });

  const orch = new Orchestrator({
    db,
    eventBus,
    paths,
    settingsStore,
    backends: {
      codex: fakeBackend('codex'),
      claude: fakeBackend('claude'),
      agy: fakeBackend('agy')
    }
  });
  t.after(() => orch.shutdown());

  const runAndWait = async params => {
    const started = await orch.run(params);
    const waited = await orch.wait({ runIds: [started.runId], waitMs: 5000 });
    return { ...started, status: waited.results[0].status };
  };
  const forkAndWait = async params => {
    const started = await orch.fork(params);
    const waited = await orch.wait({ runIds: [started.runId], waitMs: 5000 });
    return { ...started, status: waited.results[0].status };
  };

  // 1. Codex: start read-only with allowWebSearch=true -> resume in-place to workspace-exec
  const r1 = await runAndWait({
    backend: 'codex',
    cwd: root,
    title: '原审查会话',
    permission: 'read-only',
    allowWebSearch: true,
    prompt: 'Review only'
  });
  assert.equal(r1.status, 'completed');
  assert.equal(executed.at(-1).permission, 'read-only');
  assert.equal(executed.at(-1).allowWebSearch, true);

  // Resume same Codex session directly with workspace-exec -> allowed, web search auto-disabled
  const r2 = await runAndWait({
    sessionId: r1.sessionId,
    permission: 'workspace-exec',
    prompt: 'Now apply the fix'
  });
  assert.equal(r2.status, 'completed');
  assert.equal(r2.sessionId, r1.sessionId);
  assert.equal(executed.at(-1).isResume, true);
  assert.equal(executed.at(-1).permission, 'workspace-exec');
  assert.equal(executed.at(-1).allowWebSearch, false);

  // Codex resume to workspace-write is still rejected
  await assert.rejects(
    () => orch.run({ sessionId: r1.sessionId, permission: 'workspace-write', prompt: 'Invalid perm' }),
    err => err.code === 'unsupported-permission' || err.code === 'permission-unsupported'
  );

  // 2. Claude: read-only -> workspace-write on same session
  const c1 = await runAndWait({
    backend: 'claude',
    cwd: root,
    title: 'Claude 审查',
    permission: 'read-only',
    prompt: 'Inspect'
  });
  assert.equal(c1.status, 'completed');
  const c2 = await runAndWait({
    sessionId: c1.sessionId,
    permission: 'workspace-write',
    prompt: 'Edit files only'
  });
  assert.equal(c2.status, 'completed');
  assert.equal(executed.at(-1).permission, 'workspace-write');

  // Verify DB records per-turn permissions accurately
  const detail = await db.call('getSessionDetail', { sessionId: r1.sessionId });
  assert.equal(detail.session.permission, 'workspace-exec');
  assert.deepEqual(detail.runs.map(r => r.permission), ['read-only', 'workspace-exec']);

  // 3. Fork lineage: getSession & listSessions both surface forkedFromSessionId + forkedFromTitle
  const forked = await forkAndWait({
    sessionId: r1.sessionId,
    title: '分支修复会话',
    permission: 'workspace-exec',
    prompt: 'Fix in fork'
  });
  assert.equal(forked.status, 'completed');
  const forkedDetail = await db.call('getSessionDetail', { sessionId: forked.sessionId });
  assert.equal(forkedDetail.session.forkedFromSessionId, r1.sessionId);
  assert.equal(forkedDetail.session.forkedFromTitle, '原审查会话');

  const listed = await db.call('listSessions', { limit: 20 });
  const listedFork = listed.sessions.find(s => s.sessionId === forked.sessionId);
  assert.ok(listedFork, 'forked session should be in listSessions');
  assert.equal(listedFork.forkedFromSessionId, r1.sessionId);
  assert.equal(listedFork.forkedFromTitle, '原审查会话');

  // 4. agy remains locked on resume
  assert.equal(checkResumePermissionTransition({
    backend: 'agy', previousPermission: 'read-only', nextPermission: 'workspace-exec'
  }).allowed, false);
});

test('Wave 3.5 UI: Workspace shows clickable fork lineage, per-turn permission badge, and unlocked Codex resume permission menu', () => {
  const harness = createMiniReact();
  const UI = createUiKit({ React: harness.R });
  const Widgets = createSharedWidgets(UI);
  const adapter = createHostAdapter({ React: harness.R });
  const parentSession = {
    sessionId: 'codex_parent_001',
    conversationId: 'conv_1',
    title: 'Codex 原审查任务',
    backend: 'codex',
    status: 'idle',
    permission: 'read-only',
    cwd: '/tmp/repo',
    updatedAt: Date.now() - 1000
  };
  const forkedSession = {
    sessionId: 'codex_fork_002', backendSessionId: 'forked',
    conversationId: 'conv_1',
    title: 'Codex 分支修复',
    backend: 'codex',
    status: 'idle',
    permission: 'read-only',
    cwd: '/tmp/repo',
    updatedAt: Date.now(),
    forkedFromSessionId: 'codex_parent_001',
    forkedFromTitle: 'Codex 原审查任务',
    startFingerprint: { forkedFrom: 'codex_parent_001' }
  };
  const runs = [
    { runId: 'r_t1', sessionId: forkedSession.sessionId, turn: 1, backend: 'codex', status: 'completed', permission: 'read-only', promptSummary: 'review' },
    { runId: 'r_t2', sessionId: forkedSession.sessionId, turn: 2, backend: 'codex', status: 'completed', permission: 'workspace-exec', promptSummary: 'fix' }
  ];
  const details = new Map([
    [forkedSession.sessionId, { session: forkedSession, runs }],
    [parentSession.sessionId, { session: parentSession, runs: [] }]
  ]);
  const store = makeFakeStore({
    sessions: [forkedSession, parentSession],
    details
  });

  const selectedHistory = [];
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter });
  let tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, {
    initialSessionId: forkedSession.sessionId,
    mode: 'fullscreen',
    onSelectionChange: id => selectedHistory.push(id)
  }));

  // 1. Fork lineage chip renders with parent title and jumps to parent session on click
  const forkChip = findByTestId(tree, 'agysub-ws-fork-lineage');
  assert.ok(forkChip, 'fork lineage chip must render in workspace header summary');
  assert.match(textOf(forkChip), /分叉自 Codex 原审查任务/);

  // 2. Per-turn permission badges render for both turns
  const turnPerms = findAll(tree, n => n.props?.['data-testid'] === 'agysub-turn-perm');
  assert.equal(turnPerms.length, 2);
  assert.match(textOf(turnPerms[0]), /只读/);
  assert.match(textOf(turnPerms[1]), /编辑与命令/);

  // 3. Sidebar shows fork badge for forked row
  const sideForkBadges = findAll(tree, n => n.props?.['data-testid'] === 'agysub-hist-fork-badge');
  assert.equal(sideForkBadges.length, 1);

  // 4. Open Codex permission popover: read-only & workspace-exec unlocked, workspace-write disabled
  const trigger = findByTestId(tree, 'agysub-perm-trigger');
  assert.ok(trigger, 'permission trigger must render');
  trigger.props.onClick({ stopPropagation() {} });
  tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, {
    initialSessionId: forkedSession.sessionId,
    mode: 'fullscreen',
    onSelectionChange: id => selectedHistory.push(id)
  }));
  const optReadOnly = findByTestId(tree, 'agysub-perm-opt-read-only');
  const optWrite = findByTestId(tree, 'agysub-perm-opt-workspace-write');
  const optExec = findByTestId(tree, 'agysub-perm-opt-workspace-exec');
  assert.equal(optReadOnly.props.disabled, false);
  assert.equal(optWrite.props.disabled, true, 'Codex must keep workspace-write disabled');
  assert.equal(optExec.props.disabled, false, 'Codex must allow switching from workspace-exec to read-only or vice versa');
  assert.match(textOf(optReadOnly), /缓存/, 'crossing permission should show cache rebuild hint');

  // Click fork lineage chip -> switches workspace view to parent session
  forkChip.props.onClick();
  tree = harness.expand(harness.R.createElement(SubagentWorkspaceView, {
    initialSessionId: forkedSession.sessionId,
    mode: 'fullscreen',
    onSelectionChange: id => selectedHistory.push(id)
  }));
  const header = findByTestId(tree, 'agysub-ws-header');
  assert.match(textOf(header), /Codex 原审查任务/, 'clicking fork lineage chip must navigate to parent session');

  // 5. Overview row renders fork icon & tooltip
  const ovAdapter = { ...adapter, currentConversationId: () => 'conv_1' };
  const { OverviewSubagents } = createHostSurfaces({
    UI, Widgets, store, adapter: ovAdapter, SubagentWorkspaceView: () => null,
    actions: { openInAuxPane() {}, openSession() {}, openSettings() {}, closeAux() {} }
  });
  const ovTree = harness.expand(harness.R.createElement(OverviewSubagents, {
    conversationId: 'conv_1'
  }));
  const ovForkBadges = findAll(ovTree, n => n.props?.['data-testid'] === 'agysub-ov-fork-badge');
  assert.equal(ovForkBadges.length, 1);
  assert.match(ovForkBadges[0].props.title, /分叉自：Codex 原审查任务/);
});
