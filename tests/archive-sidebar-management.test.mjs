import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DbClient } from '../src/db/client.mjs';
import { PinnedSessions } from '../src/core/pinned-sessions.mjs';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { groupHistory } from '../src/ui/native/components/workspace-sidebar.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';

function createHookHarness({ runEffects = false } = {}) {
  const states = new Map();
  const rootSlots = [];
  let activeSlots = rootSlots;
  let idx = 0;
  let pending = new Map();
  const useEffect = (fn, deps) => {
    const target = activeSlots;
    const i = idx++;
    if (!runEffects) return;
    const prev = target[i];
    if (deps && prev?.deps && deps.every((v, j) => Object.is(v, prev.deps[j]))) return;
    pending.set(`${target === rootSlots ? 'root' : 'child'}:${i}`, () => { target[i]?.cleanup?.(); target[i] = { deps, cleanup: fn() }; });
  };
  let seenKeys = null;
  const renderSub = (key, fn, props) => {
    seenKeys?.add(key);
    const prevSlots = activeSlots;
    const prevIdx = idx;
    if (!states.has(key)) states.set(key, []);
    activeSlots = states.get(key);
    idx = 0;
    try { return fn(props || {}); }
    finally { activeSlots = prevSlots; idx = prevIdx; }
  };
  const R = {
    Fragment: 'Fragment',
    useSyncExternalStore: () => 0,
    useState(init) {
      const target = activeSlots;
      const i = idx++;
      if (!(i in target)) target[i] = typeof init === 'function' ? init() : init;
      return [target[i], v => { target[i] = typeof v === 'function' ? v(target[i]) : v; }];
    },
    useRef(v) { const target = activeSlots; const i = idx++; if (!(i in target)) target[i] = { current: v }; return target[i]; },
    useMemo(fn) { idx++; return fn(); },
    useEffect,
    useLayoutEffect: useEffect,
    memo(component) { const eager = props => component(props); eager.harnessMemo = true; return eager; },
    createElement: (type, props, ...children) => {
      const flat = children.flat(Infinity);
      const merged = { ...(props || {}), ...(flat.length ? { children: flat } : {}) };
      if (typeof type === 'function' && (type.harnessMemo || type.name === 'SessionRowMenu' || type.name === 'InlineRenameInput')) {
        const key = type.name === 'SessionRowMenu' ? `menu:${merged.session?.sessionId || ''}` : type.name === 'InlineRenameInput' ? `rename:${merged.initialValue || ''}` : `memo:${type.name}:${idx}`;
        return renderSub(key, type, merged);
      }
      return { type, props: props || {}, children: flat };
    },
    cloneElement: (el, props) => ({ ...el, props: { ...(el?.props || {}), ...(props || {}) } }),
    Component: class {}
  };
  return {
    R,
    render(fn, props) {
      activeSlots = rootSlots;
      idx = 0;
      seenKeys = new Set();
      const out = fn(props || {});
      for (const key of [...states.keys()]) {
        if (!seenKeys.has(key)) states.delete(key);
      }
      seenKeys = null;
      return out;
    },
    flush() { const p = [...pending.values()]; pending = new Map(); p.forEach(f => f()); },
    unmount() { pending = new Map(); for (const s of [rootSlots, ...states.values()]) s.forEach((slot, i) => { if (slot && typeof slot.cleanup === 'function') { slot.cleanup(); s[i] = undefined; } }); }
  };
}

const findAll = (node, pred, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach(n => findAll(n, pred, out)); return out; }
  if (pred(node)) out.push(node);
  (node.children || []).forEach(c => findAll(c, pred, out));
  return out;
};
const textOf = node => {
  if (node == null || node === false) return '';
  if (typeof node !== 'object') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return (node.children || []).map(textOf).join('');
};
const byTestId = (tree, id) => findAll(tree, n => n.props?.['data-testid'] === id);

async function dbFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'archive-mgmt-'));
  const paths = getDataPaths(dir);
  const db = new DbClient({
    dbPath: paths.stateDb,
    backupsDir: paths.backupsDir,
    workerPath: new URL('../src/db/worker.mjs', import.meta.url)
  });
  t.after(async () => { await db.close(); rmSync(dir, { recursive: true, force: true }); });
  await db.start();
  const seed = async ({ sessionId, runId = `run_${sessionId}`, backend = 'codex', ownerKey = '', title = `Task ${sessionId}`, active = false, worktree = null } = {}) => {
    await db.call('acceptRun', {
      session: {
        sessionId, ownerKey, conversationId: '', backend, title, model: 'gpt-5',
        role: 'dev', cwd: dir, effectiveCwd: dir, permission: 'read-only',
        worktreePath: worktree?.worktreePath || ''
      },
      run: { runId, permission: 'read-only', promptSummary: `Prompt for ${title}` },
      worktree
    });
    if (!active) {
      await db.call('finalizeRun', { sessionId, runId, status: 'completed', finalText: `Done ${title}` });
    }
  };
  return { dir, paths, db, seed };
}

test('DB: rename persists across resume/follow-up, updates search, and validates bounds', async t => {
  const { db, seed } = await dbFixture(t);
  await seed({ sessionId: 's_ren', title: 'Initial Title' });

  await assert.rejects(() => db.call('renameSession', { sessionId: 's_ren', title: '   ' }), /invalid-title|empty/i);
  await assert.rejects(() => db.call('renameSession', { sessionId: 's_ren', title: 'a'.repeat(201) }), /invalid-title|200/i);

  const renamed = await db.call('renameSession', { sessionId: 's_ren', title: 'Custom Renamed Session' });
  assert.equal(renamed.ok, true);
  assert.equal(renamed.title, 'Custom Renamed Session');

  // Resume / follow-up run must NOT overwrite the user's custom title
  await db.call('acceptRun', {
    session: { sessionId: 's_ren', backend: 'codex', title: 'Follow-up prompt title', permission: 'read-only', cwd: '/tmp', effectiveCwd: '/tmp' },
    run: { runId: 'run_s_ren_2', permission: 'read-only', promptSummary: 'Follow-up prompt title' },
    isResume: true
  });
  await db.call('finalizeRun', { sessionId: 's_ren', runId: 'run_s_ren_2', status: 'completed', finalText: 'Follow-up done' });

  const detail = await db.call('getSession', { sessionId: 's_ren' });
  assert.equal(detail.title, 'Custom Renamed Session');

  const found = await db.call('listSessions', { query: 'Custom Renamed', history: true });
  assert.equal(found.sessions.length, 1);
  assert.equal(found.sessions[0].sessionId, 's_ren');
});

test('DB: deleteSession enforces safety guards and preserves usage_metrics in insights', async t => {
  const { db, seed, dir } = await dbFixture(t);
  await seed({ sessionId: 's_active', active: true });
  await seed({ sessionId: 's_queued' });
  await db.call('enqueueFollowUp', { sessionId: 's_queued', prompt: 'next step', revision: 'rev1' });
  await seed({
    sessionId: 's_wt',
    worktree: {
      repoCommonDir: dir, sourceCwd: dir, worktreePath: join(dir, 'wt1'),
      branchName: 'tensa/wt1', baseSha: 'a'.repeat(40), baseMode: 'head', status: 'active'
    }
  });
  await seed({ sessionId: 's_del', title: 'Deletable with usage' });
  await db.call('upsertUsage', {
    runId: 'run_s_del', sessionId: 's_del', backend: 'codex', model: 'gpt-5',
    inputTokens: 1200, cacheReadTokens: 300, cacheCreateTokens: 0, outputTokens: 450,
    costUsd: 0.1234, usageSource: 'reported'
  });

  await assert.rejects(() => db.call('deleteSession', { sessionId: 's_active' }), err => err.code === 'session-active');
  await assert.rejects(() => db.call('deleteSession', { sessionId: 's_queued' }), err => err.code === 'session-has-queued-follow-ups');
  await assert.rejects(() => db.call('deleteSession', { sessionId: 's_wt' }), err => err.code === 'session-has-worktree');

  const res = await db.call('deleteSession', { sessionId: 's_del' });
  assert.equal(res.ok, true);
  assert.equal(res.deleted, true);
  assert.equal(await db.call('getSession', { sessionId: 's_del' }), null);

  // Usage insights must preserve historical tokens & cost from deleted session
  const insights = await db.call('getUsageInsights', { days: 30 });
  assert.equal(insights.totals.inputTokens, 1200);
  assert.equal(insights.totals.cacheReadTokens, 300);
  assert.equal(insights.totals.outputTokens, 450);
  assert.equal(insights.totals.costUsd, 0.1234);
});

test('DB & Storage: PinnedSessions persistence and accurate archivedTotal', async t => {
  const { db, seed, paths } = await dbFixture(t);
  const pins1 = new PinnedSessions(paths.stateDir);
  assert.equal(pins1.has('s1'), false);
  const setRes = pins1.set('s1', true);
  assert.equal(setRes.pinned, true);
  assert.equal(pins1.has('s1'), true);
  const ts = pins1.pinnedAt('s1');
  assert.ok(typeof ts === 'number' && ts > 0);

  // Reload from disk
  const pins2 = new PinnedSessions(paths.stateDir);
  assert.equal(pins2.has('s1'), true);
  assert.equal(pins2.pinnedAt('s1'), ts);
  pins2.set('s1', false);
  assert.equal(new PinnedSessions(paths.stateDir).has('s1'), false);

  // archivedTotal accuracy independent of page limit
  for (let i = 0; i < 4; i++) {
    await seed({ sessionId: `a_${i}` });
    if (i < 3) await db.call('setSessionArchived', { sessionId: `a_${i}`, archived: true });
  }
  const page = await db.call('listSessions', { excludeArchived: true, limit: 1, history: true });
  assert.equal(page.archivedTotal, 3);
  assert.equal(page.sessions.length, 1);
});

test('RPC permissions: workbench allowed; embedded, non-console, and other hosts blocked for rename/pin/delete', async t => {
  const { db, seed, paths } = await dbFixture(t);
  await seed({ sessionId: 's_rpc', title: 'Original RPC' });

  const changedEvents = [];
  const orchestrator = {
    db,
    paths,
    eventBus: { notifySessionsChanged: payload => changedEvents.push(payload) },
    list: params => db.call('listSessions', params),
    renameSession: async params => {
      const res = await db.call('renameSession', params);
      if (res?.ok) orchestrator.eventBus.notifySessionsChanged({ action: 'renamed', sessionIds: [res.sessionId] });
      return res;
    },
    deleteSession: async params => {
      const res = await db.call('deleteSession', params);
      if (res?.ok) orchestrator.eventBus.notifySessionsChanged({ action: 'deleted', sessionIds: [params.sessionId] });
      return res;
    },
    archiveSession: async params => db.call('setSessionArchived', params)
  };
  const router = new UiRpcRouter({ orchestrator, hostKind: 'workbench' });

  for (const method of ['sessions.rename', 'sessions.pin', 'sessions.delete']) {
    const params = method === 'sessions.rename' ? { sessionId: 's_rpc', title: 'Hacked' }
      : method === 'sessions.pin' ? { sessionId: 's_rpc', pinned: true }
      : { sessionId: 's_rpc' };

    for (const ctx of [
      { hostKind: 'workbench', embedded: true },
      { hostKind: 'workbench', isConsoleSession: false },
      { hostKind: 'claude', isConsoleSession: true },
      { hostKind: 'codex', isConsoleSession: true },
      { hostKind: 'antigravity', isConsoleSession: true }
    ]) {
      const reply = await router.invoke({ method, params }, ctx);
      assert.equal(reply.code, 'forbidden-method', `${method} must reject ${JSON.stringify(ctx)}`);
    }
  }

  // Host-native sessions are blocked from rename/pin/delete
  for (const method of ['sessions.rename', 'sessions.pin', 'sessions.delete']) {
    const reply = await router.invoke(
      { method, params: { sessionId: 'native:claude:123', title: 'x', pinned: true } },
      { hostKind: 'workbench', isConsoleSession: true }
    );
    assert.equal(reply.code, 'host-native-read-only');
  }

  // Workbench succeeds for pin, rename, list decoration, and delete
  const pinRes = await router.invoke({ method: 'sessions.pin', params: { sessionId: 's_rpc', pinned: true } }, { hostKind: 'workbench', isConsoleSession: true });
  assert.equal(pinRes.ok, true);
  assert.equal(pinRes.pinned, true);

  const renRes = await router.invoke({ method: 'sessions.rename', params: { sessionId: 's_rpc', title: 'Renamed via RPC' } }, { hostKind: 'workbench', isConsoleSession: true });
  assert.equal(renRes.ok, true);

  const listed = await router.invoke({ method: 'sessions.list', params: { history: true } }, { hostKind: 'workbench', isConsoleSession: true });
  const row = listed.sessions.find(s => s.sessionId === 's_rpc');
  assert.equal(row.title, 'Renamed via RPC');
  assert.equal(row.pinned, true);
  assert.ok(row.pinnedAt > 0);

  const delRes = await router.invoke({ method: 'sessions.delete', params: { sessionId: 's_rpc' } }, { hostKind: 'workbench', isConsoleSession: true });
  assert.equal(delRes.ok, true);
  assert.equal(orchestrator.pinnedSessions.has('s_rpc'), false, 'pin cleaned up on delete');
  assert.deepEqual(changedEvents.map(e => e.action), ['pinned', 'renamed', 'deleted']);
});

test('UI grouping: Attention > Active > Pinned > Day buckets, with no duplicate pinned rows', () => {
  const now = Date.now();
  const rows = [
    { sessionId: 'att', status: 'input_required', updatedAt: now, pinned: true, pinnedAt: now },
    { sessionId: 'act', status: 'running', latestRunStatus: 'running', updatedAt: now - 10, pinned: true, pinnedAt: now - 10 },
    { sessionId: 'pin1', status: 'idle', latestRunStatus: 'completed', updatedAt: now - 5000, pinned: true, pinnedAt: now - 20 },
    { sessionId: 'pin2', status: 'idle', latestRunStatus: 'completed', updatedAt: now - 1000, pinned: true, pinnedAt: now - 100 },
    { sessionId: 'fin1', status: 'idle', latestRunStatus: 'completed', updatedAt: now - 2000 },
    { sessionId: 'arch1', status: 'archived', latestRunStatus: 'completed', updatedAt: now - 3000, pinned: true, pinnedAt: now }
  ];
  const g = groupHistory(rows, false, null, {});
  assert.deepEqual(g.attentionSessions.map(s => s.sessionId), ['att']);
  assert.deepEqual(g.activeSessions.map(s => s.sessionId), ['act']);
  assert.deepEqual(g.pinnedSessions.map(s => s.sessionId), ['pin1', 'pin2']);
  assert.deepEqual(g.finishedSessions.map(s => s.sessionId), ['fin1']);
  assert.deepEqual(g.archivedSessions.map(s => s.sessionId), ['arch1']);
  // Ensure every session appears in exactly one bucket
  const all = [...g.attentionSessions, ...g.activeSessions, ...g.pinnedSessions, ...g.finishedSessions, ...g.archivedSessions].map(s => s.sessionId);
  assert.equal(all.length, new Set(all).size);
});

test('UI shell mode: row menu keyboard nav, shortcuts, right-click, 2-step delete, inline rename, archived view & undo', async () => {
  const now = Date.now();
  const rpcCalls = [];
  let copiedText = '';
  let homeCalls = 0;

  const initialSessions = [
    { sessionId: 's_idle', backend: 'codex', hostKind: 'workbench', status: 'idle', latestRunStatus: 'completed', title: 'Alpha Task', cwd: '/tmp/alpha', updatedAt: now - 1000 },
    { sessionId: 's_busy', backend: 'claude', hostKind: 'workbench', status: 'running', latestRunStatus: 'running', title: 'Busy Task', cwd: '/tmp/busy', updatedAt: now },
    { sessionId: 's_native', origin: 'host-native', backend: 'claude', hostKind: 'claude', status: 'idle', latestRunStatus: 'completed', title: 'Native Subagent', updatedAt: now - 2000 }
  ];
  const archivedSessions = [
    { sessionId: 's_arch1', backend: 'codex', hostKind: 'workbench', status: 'archived', latestRunStatus: 'completed', title: 'Old Archived Task', cwd: '/tmp/old', updatedAt: now - 3 * 86_400_000 }
  ];

  const store = createRpcStore({
    actionNonce: 'test-nonce',
    transport: raw => {
      const { id, method, params } = JSON.parse(raw);
      rpcCalls.push({ method, params });
      let reply = { ok: true };
      if (method === 'sessions.list') {
        reply = params?.status === 'archived'
          ? { sessions: [...archivedSessions], archivedTotal: archivedSessions.length, total: archivedSessions.length, nextCursor: null }
          : { sessions: [...initialSessions], archivedTotal: archivedSessions.length, total: initialSessions.length, nextCursor: null };
      } else if (method === 'sessions.pin') reply = { ok: true, sessionId: params.sessionId, pinned: params.pinned, pinnedAt: params.pinned ? Date.now() : null };
      else if (method === 'sessions.rename') {
        const target = initialSessions.find(s => s.sessionId === params.sessionId);
        if (target) target.title = params.title;
        reply = { ok: true, sessionId: params.sessionId, title: params.title };
      }
      else if (method === 'sessions.archive') reply = { ok: true, sessionId: params.sessionId, status: params.archived === false ? 'idle' : 'archived' };
      else if (method === 'sessions.delete') reply = { ok: true, sessionId: params.sessionId, deleted: true };
      else if (method === 'sessions.previewArchive') reply = { eligibleCount: 2, digest: 'dig1' };
      else if (method === 'sessions.clearFinished') reply = { ok: true, clearedCount: 2, clearedSessionIds: ['s_idle', 's_native'] };
      else if (method === 'clipboard.copy') { copiedText = params.text; reply = { ok: true }; }
      queueMicrotask(() => store.receive(id, reply));
    }
  });
  store.handlePush({ kind: 'snapshot', daemonReady: true, sessions: initialSessions.map(s => ({ ...s })), archivedTotal: archivedSessions.length });

  store.state.status = {
    supportedMethods: [
      'sessions.rename', 'sessions.pin', 'sessions.delete',
      'sessions.archive', 'sessions.previewArchive', 'sessions.clearFinished'
    ]
  };

  const harness = createHookHarness({ runEffects: false });
  const UI = createUiKit({ React: harness.R });
  const Widgets = { StatusIcon: 'StatusIcon', SubagentContextRing: 'Ring', SubagentSpeedDial: 'Dial', NativeMarkdownView: 'Md' };
  const adapter = { web: true, currentConversationId: () => '' };
  const { SubagentWorkspaceView } = createWorkspaceView({ UI, Widgets, store, adapter });
  const props = {
    initialSessionId: 's_idle',
    mode: 'fullscreen',
    renderHome: () => ({ type: 'div', props: { 'data-testid': 'agysub-test-home' }, children: [] }),
    onOpenSettings: () => {},
    onOpenNewRunDraft: () => {}
  };
  const render = () => harness.render(SubagentWorkspaceView, props);

  // 1. Shell sidebar renders ⋯ buttons, archived footer with count, and NO "显示已归档会话" toggle
  let tree = render();
  const side = byTestId(tree, 'agysub-ws-side')[0];
  assert.ok(side);
  assert.equal(byTestId(side, 'agysub-row-more').length, 3);
  assert.equal(textOf(byTestId(side, 'agysub-archived-count')[0]), '1');
  assert.ok(!textOf(side).includes('显示已归档会话'), 'shell mode removes show-archived toggle from filter panel');

  // 2. Open menu via right-click (onContextMenu) on Alpha Task
  const rows = findAll(side, n => String(n.props?.className || '').includes('asub-hist-row'));
  const alphaRow = rows.find(r => textOf(r).includes('Alpha Task'));
  alphaRow.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 180, clientY: 140, currentTarget: { querySelector: () => ({ focus() {} }) } });
  tree = render();

  const menuTree = byTestId(tree, 'agysub-row-menu')[0];
  assert.equal(menuTree.props.popover, 'manual', 'in the top layer, where a page that Antigravity has moved does not shift it');
  assert.ok(menuTree, 'SessionRowMenu rendered for s_idle');
  const items = findAll(menuTree, n => n.props?.role === 'menuitem');
  assert.deepEqual(
    items.map(i => i.props['data-testid']),
    ['agysub-row-menu-pin', 'agysub-row-menu-rename', 'agysub-row-menu-fork', 'agysub-row-menu-copy-cwd', 'agysub-row-menu-archive', 'agysub-row-menu-delete']
  );

  // 3. Keyboard navigation (ArrowDown / Home / End / Escape) & single-key shortcuts
  let focusedIdx = -1;
  const fakeButtons = items.map((_, i) => ({ focus() { focusedIdx = i; } }));
  const prevDoc = globalThis.document;
  globalThis.document = { activeElement: fakeButtons[0] };
  menuTree.props.ref.current = { querySelectorAll: () => fakeButtons };
  try {
    menuTree.props.onKeyDown({ key: 'ArrowDown', preventDefault() {}, stopPropagation() {} });
    assert.equal(focusedIdx, 1, 'ArrowDown moves focus to second item');
    menuTree.props.onKeyDown({ key: 'End', preventDefault() {}, stopPropagation() {} });
    assert.equal(focusedIdx, fakeButtons.length - 1, 'End moves focus to last item');
    menuTree.props.onKeyDown({ key: 'Home', preventDefault() {}, stopPropagation() {} });
    assert.equal(focusedIdx, 0, 'Home moves focus to first item');

    // Copy CWD shortcut 'c'
    menuTree.props.onKeyDown({ key: 'c', preventDefault() {}, stopPropagation() {} });
    assert.equal(rpcCalls.at(-1).method, 'clipboard.copy');
    assert.equal(copiedText, '/tmp/alpha');
  } finally {
    globalThis.document = prevDoc;
  }

  // 4. Inline Rename via menu 'r' -> blank does not commit; Enter commits sessions.rename
  alphaRow.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 180, clientY: 140, currentTarget: {} });
  tree = render();
  byTestId(tree, 'agysub-row-menu')[0].props.onKeyDown({ key: 'r', preventDefault() {}, stopPropagation() {} });
  tree = render();
  let renameInput = byTestId(tree, 'agysub-rename-input')[0];
  assert.ok(renameInput, 'InlineRenameInput rendered after pressing R');
  renameInput.props.onChange({ target: { value: '   ' } });
  tree = render();
  byTestId(tree, 'agysub-rename-input')[0].props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.equal(rpcCalls.filter(c => c.method === 'sessions.rename').length, 0, 'blank title does not commit');

  // Re-open rename and commit valid title
  alphaRow.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 180, clientY: 140, currentTarget: {} });
  tree = render();
  byTestId(tree, 'agysub-row-menu')[0].props.onKeyDown({ key: 'r', preventDefault() {}, stopPropagation() {} });
  tree = render();
  byTestId(tree, 'agysub-rename-input')[0].props.onChange({ target: { value: 'Alpha Renamed' } });
  tree = render();
  byTestId(tree, 'agysub-rename-input')[0].props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
  await new Promise(r => setTimeout(r, 0));
  const renameCall = rpcCalls.findLast(c => c.method === 'sessions.rename');
  assert.equal(renameCall.params.sessionId, 's_idle');
  assert.equal(renameCall.params.title, 'Alpha Renamed');

  // 5. Busy row disables Archive & Delete with tooltips; Host-native shows only Archive
  const busyRow = rows.find(r => textOf(r).includes('Busy Task'));
  busyRow.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 180, clientY: 140, currentTarget: {} });
  tree = render();
  const busyMenuTree = byTestId(tree, 'agysub-row-menu')[0];
  assert.equal(byTestId(busyMenuTree, 'agysub-row-menu-archive')[0].props['aria-disabled'], 'true');
  assert.ok(byTestId(busyMenuTree, 'agysub-row-menu-archive')[0].props.title);
  assert.equal(byTestId(busyMenuTree, 'agysub-row-menu-delete')[0].props['aria-disabled'], 'true');
  assert.equal(byTestId(busyMenuTree, 'agysub-row-menu-fork').length, 0, 'busy row is not forkable');

  const nativeRow = rows.find(r => textOf(r).includes('Native Subagent'));
  nativeRow.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 180, clientY: 140, currentTarget: {} });
  tree = render();
  const nativeMenuTree = byTestId(tree, 'agysub-row-menu')[0];
  assert.deepEqual(
    findAll(nativeMenuTree, n => n.props?.role === 'menuitem').map(i => i.props['data-testid']),
    ['agysub-row-menu-archive']
  );

  // 6. Single Archive shows Undo bar + navigates home when archiving selected session; Undo restores
  tree = render();
  const rows2 = findAll(byTestId(tree, 'agysub-ws-side')[0], n => String(n.props?.className || '').includes('asub-hist-row'));
  rows2.find(r => textOf(r).includes('Alpha Renamed')).props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 180, clientY: 140, currentTarget: {} });
  tree = render();
  byTestId(tree, 'agysub-row-menu-archive')[0].props.onClick({ preventDefault() {}, stopPropagation() {} });
  await new Promise(r => setTimeout(r, 0));
  tree = render();
  const undoBar = byTestId(tree, 'agysub-undo-bar')[0];
  assert.ok(undoBar, 'undo bar shown after single archive');
  assert.match(textOf(undoBar), /已归档“Alpha Renamed”/);
  assert.equal(byTestId(tree, 'agysub-test-home').length, 1, 'archiving selected session returns to home');

  byTestId(undoBar, 'agysub-undo-archive')[0].props.onClick();
  await new Promise(r => setTimeout(r, 0));
  const restoreCall = rpcCalls.findLast(c => c.method === 'sessions.archive');
  assert.equal(restoreCall.params.sessionId, 's_idle');
  assert.equal(restoreCall.params.archived, false);

  // 6b. Two-step Delete confirmation: first click arms, second click executes sessions.delete
  tree = render();
  const rowsDel = findAll(byTestId(tree, 'agysub-ws-side')[0], n => String(n.props?.className || '').includes('asub-hist-row'));
  rowsDel.find(r => textOf(r).includes('Alpha Renamed')).props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 180, clientY: 140, currentTarget: {} });
  tree = render();
  const delBtn1 = byTestId(tree, 'agysub-row-menu-delete')[0];
  assert.equal(textOf(delBtn1), '删除⌫');
  delBtn1.props.onClick({ preventDefault() {}, stopPropagation() {} });
  assert.equal(rpcCalls.filter(c => c.method === 'sessions.delete').length, 0, 'first click only arms delete');
  tree = render();
  const delBtn2 = byTestId(tree, 'agysub-row-menu-delete')[0];
  assert.equal(textOf(delBtn2), '再点一次删除，不能恢复');
  delBtn2.props.onClick({ preventDefault() {}, stopPropagation() {} });
  await new Promise(r => setTimeout(r, 0));
  assert.equal(rpcCalls.filter(c => c.method === 'sessions.delete').length, 1, 'second click deletes');

  // 7. Archived-only view: ‹ 已归档 back button, search placeholder, no 全部恢复
  byTestId(tree, 'agysub-side-archived')[0].props.onClick();
  tree = render();
  const archSide = byTestId(tree, 'agysub-ws-side')[0];
  assert.equal(archSide.props['data-archived-view'], 'true');
  assert.ok(byTestId(archSide, 'agysub-archived-back')[0], 'shows ‹ 已归档 back button');
  assert.equal(findAll(archSide, n => n.type === 'input' && n.props?.type === 'search')[0].props.placeholder, '搜索已归档会话');
  assert.ok(!textOf(archSide).includes('全部恢复'), 'no restore-all button');

  // Return to normal list via ‹ 已归档
  byTestId(archSide, 'agysub-archived-back')[0].props.onClick();
  tree = render();
  assert.equal(byTestId(tree, 'agysub-ws-side')[0].props['data-archived-view'], undefined);

  // 8. Embedded mode has NO row menu triggers and NO archived footer entry
  const embHarness = createHookHarness({ runEffects: false });
  const embView = createWorkspaceView({
    UI: createUiKit({ React: embHarness.R }), Widgets, store,
    adapter: { embedded: true, web: true, currentConversationId: () => '' }
  }).SubagentWorkspaceView;
  const embTree = embHarness.render(embView, { initialSessionId: 's_idle', mode: 'fullscreen' });
  assert.equal(byTestId(embTree, 'agysub-row-more').length, 0);
  assert.equal(byTestId(embTree, 'agysub-side-archived').length, 0);

  harness.unmount();
});
