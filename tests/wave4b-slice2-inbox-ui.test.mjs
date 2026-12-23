import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { DbClient } from '../src/db/client.mjs';
import { runMigrations } from '../src/db/schema.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import {
  compareAttentionFirst, formatWorktreeReviewBadge, hasPendingWorktreeReview, isUnreadCompleted,
  LAST_VIEWED_KEY, markSessionViewed, readLastViewed, summarizeByConversation, summarizeInboxCounts
} from '../src/ui/shared/attention-inbox.mjs';
import { setHostTabTitle } from '../src/ui/shared/api.mjs';
import { subscribeInboxTitle } from '../src/ui/web/selection.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { isOwnMutation } from '../src/ui/native/index.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import { groupHistory } from '../src/ui/native/components/workspace-sidebar.mjs';
import { createMiniReact, createStore, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';

const now = Date.now();
const day = 86_400_000;
const row = (id, status = 'completed', extra = {}) => ({
  sessionId: id, title: id, status, updatedAt: now - 5, conversationId: 'c1', ...extra
});
function replaceGlobal(t, name, value) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => prev ? Object.defineProperty(globalThis, name, prev) : delete globalThis[name]);
}
function storage(t) {
  const values = new Map();
  replaceGlobal(t, 'localStorage', { getItem: key => values.get(key), setItem: (key, val) => values.set(key, val) });
  return values;
}

test('lastViewed persists newest 500, resists stale views, corrupt data and missing storage', t => {
  const data = storage(t);
  assert.equal(LAST_VIEWED_KEY, 'agysub:last-viewed-v1');
  data.set(LAST_VIEWED_KEY, '{');
  assert.deepEqual(readLastViewed(), {});
  data.set(LAST_VIEWED_KEY, JSON.stringify(Object.fromEntries(Array.from({ length: 500 }, (_, i) => ['s'+i, 500-i]))));
  markSessionViewed('latest', now);
  markSessionViewed('latest', now-50);
  const map = readLastViewed();
  assert.equal(Object.keys(map).length, 500);
  assert.equal(map.latest, now);
  assert.equal(map.s499, undefined);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw Error('denied'); } });
  assert.deepEqual(readLastViewed(), {});
  const store = createRpcStore();
  store.markSessionViewed('tab', now);
  assert.equal(store.getLastViewed().tab, now);
  store.dispose();
});

test('24h inclusive, end time wins, archived, host native and live rows are excluded', () => {
  for (const status of ['completed', 'failed', 'cancelled', 'interrupted', 'input_required', 'auth_required']) {
    const s = row('a', 'idle', { latestRunStatus: status, latestEndedAt: now - day });
    assert.equal(isUnreadCompleted(s, {}, now), true);
    assert.equal(isUnreadCompleted(s, {}, now+1), false);
    assert.equal(isUnreadCompleted(s, { a: now-day }, now), false);
    for (const patch of [{ origin: 'host-native' }, { status: 'archived' }, { hasActiveRun: true }]) {
      assert.equal(isUnreadCompleted({ ...s, ...patch }, {}, now), false);
    }
  }
  for (const status of ['idle', 'queued', 'starting', 'running', 'cancelling']) {
    assert.equal(isUnreadCompleted(row('a', status), {}, now), false);
  }
});

test('badge severity is exclusive, grouped by main conversation, and manual intervention sorts first', () => {
  const active = row('r', 'running');
  const manual = row('wait', 'running', { latestStatusPhase: 'waiting_approval', updatedAt: 1 });
  const failed = row('err', 'failed');
  const done = row('d', 'completed', { updatedAt: now-10 });
  const native = row('native', 'running', { origin: 'host-native', conversationId: 'c2' });
  const archived = row('old', 'archived', { latestRunStatus: 'completed', conversationId: 'c2' });
  const list = [active, done, failed, manual, native, archived];
  const counts = summarizeInboxCounts(list, {}, now);
  assert.deepEqual([counts.attentionCount, counts.unreadCount, counts.activeCount, counts.badgeTone, counts.badgeCount],
    [2, 1, 1, 'attention', 2]);
  const groups = summarizeByConversation(list, {}, now);
  assert.equal(groups.size, 1);
  assert.deepEqual(groups.get('c1'), { tone: 'attention', count: 2, attentionCount: 2, unreadCount: 1, runningCount: 1, title: counts.badgeTitle });
  assert.match(counts.badgeTitle, /2 个需处理.*1 个已结束未读.*1 个运行中/);
  for (const status of ['approval_required', 'auth_required', 'input_required']) {
    assert.equal(summarizeInboxCounts([row('s', status)], { s: now }, now).attentionCount, 1);
  }
  assert.equal(summarizeInboxCounts([failed, done, active], { err: now }, now).badgeTone, 'unread');
  assert.equal(summarizeInboxCounts([done, active], { d: now }, now).badgeTone, 'running');
  const wt = row('wt', 'completed', { updatedAt: 3, worktreePath: '/tmp/w' });
  const seen = row('seen', 'completed', { updatedAt: now - 2 });
  const rows = [seen, wt, done, failed, active, manual];
  const inbox = { lastViewedMap: { seen: now }, now };
  const expected = ['wait', 'r', 'seen', 'err', 'd', 'wt'];
  assert.deepEqual([...rows].sort((a,b) => compareAttentionFirst(a,b,inbox)).map(s => s.title), expected);
  assert.deepEqual([...rows].sort((a,b) => compareAttentionFirst(a,b,{ lastViewedMap: {}, now })).map(s => s.title), expected);
  assert.deepEqual([...rows].sort((a,b) => compareAttentionFirst(a,b,{ lastViewedMap: { seen: now, err: now, d: now }, now })).map(s => s.title), expected);
  const history = groupHistory(rows, false, inbox);
  assert.deepEqual([...history.attentionSessions, ...history.activeSessions, ...history.finishedSessions].map(s => s.title), expected);
});

test('Worktree pending review supports partial apply, compact and full statistics, and zero-file suppression', () => {
  const wt = row('wt', 'completed', { worktreePath: '/w', worktreeStatus: 'applied_partial' });
  assert.equal(formatWorktreeReviewBadge(wt), '待审阅');
  wt.worktreeReview = { files: 2, additions: 9, deletions: 3 };
  assert.equal(formatWorktreeReviewBadge(wt), '待审阅 · 2 文件 +9 −3');
  assert.equal(formatWorktreeReviewBadge(wt, { compact: true }), '待审阅 · 2 文件');
  for (const patch of [{ worktreeReview: { files: 0 } }, { status: 'archived' }, { latestRunStatus: 'running' },
    { worktreeStatus: 'merged' }, { worktreeStatus: 'cleaned' }, { worktreePath: '' }]) {
    assert.equal(hasPendingWorktreeReview({ ...wt, ...patch }), false);
  }
});

test('Overview shows only active cross-conversation runs and ignores finished rows from other conversations', t => {
  storage(t);
  replaceGlobal(t, 'location', { pathname: '/console' });
  replaceGlobal(t, 'window', { location });
  const titles = [];
  replaceGlobal(t, 'document', { set title(value) { titles.push(value); } });
  const store = createRpcStore();
  t.after(() => store.dispose());
  const stop = subscribeInboxTitle(store, setHostTabTitle);
  const sessions = [
    row('mine', 'running'),
    row('other-running', 'running', { conversationId: 'c2' }),
    row('other-done', 'completed', { conversationId: 'c2', worktreePath: '/w' }),
    row('failed', 'failed', { conversationId: 'c2' }),
    row('hidden', 'running', { origin: 'host-native', conversationId: 'c2' })
  ];
  store.handlePush({ kind: 'snapshot', activeRuns: 2, sessions });
  store.emit();
  assert.deepEqual(titles, ['Tensa']);
  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React: R });
  const opened = [];
  const { OverviewSubagents, SidebarNavLink } = createHostSurfaces({
    UI, Widgets: { StatusIcon: 'i' }, store, adapter: { currentConversationId: () => 'c1' },
    actions: { openInAuxPane: id => opened.push(id) }
  });
  const render = () => expand(R.createElement(OverviewSubagents));
  const navBadge = () => findAll(expand(R.createElement(SidebarNavLink, {})), n => n.props.className === 'asub-nav-badge')[0];
  const tree = render();
  assert.match(textOf(tree), /其他对话/);
  assert.match(textOf(tree), /other-running/);
  assert.doesNotMatch(textOf(tree), /other-done/);
  assert.doesNotMatch(textOf(tree), /failed/);
  assert.doesNotMatch(textOf(tree), /hidden/);
  assert.equal(textOf(navBadge()), '2', 'SidebarNavLink shows only active running subagents count');
  assert.equal(findAll(tree, n => n.props.className === 'asub-unread-dot').length, 0);
  assert.equal(findAll(tree, n => n.props.className === 'asub-wt-review-pill').length, 0);
  findAll(render(), n => n.type === 'button' && n.props.title?.startsWith('other-running'))[0].props.onClick();
  assert.ok(readLastViewed()['other-running']);
  assert.deepEqual(opened, ['other-running']);
  assert.deepEqual(titles, ['Tensa']);
  stop();
});

test('SidebarNavLink shows only total running subagents and ignores unread or historical failed counts', t => {
  storage(t);
  replaceGlobal(t, 'location', { pathname: '/c/c1' });
  const store = createRpcStore();
  t.after(() => store.dispose());
  store.handlePush({
    kind: 'snapshot',
    activeRuns: 1,
    sessions: [
      row('r1', 'running'),
      row('f1', 'failed', { conversationId: 'c2' }),
      row('f2', 'failed', { conversationId: 'c2' }),
      row('u1', 'completed', { conversationId: 'c3' })
    ]
  });
  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React: R });
  const { SidebarNavLink } = createHostSurfaces({ UI, Widgets: { StatusIcon: 'i' }, store, adapter: { currentConversationId: () => 'c1' }, actions: {} });
  const badge = findAll(expand(R.createElement(SidebarNavLink, {})), n => n.props.className === 'asub-nav-badge')[0];
  assert.equal(textOf(badge), '1');
  assert.equal(badge.props.title, '1 个子智能体运行中');
  assert.equal(badge.props['data-tone'], undefined);
  store.handlePush({ kind: 'snapshot', activeRuns: 0, sessions: [row('f1', 'failed', { conversationId: 'c2' })] });
  assert.equal(findAll(expand(R.createElement(SidebarNavLink, {})), n => n.props.className === 'asub-nav-badge').length, 0);
  assert.equal(isOwnMutation({ target: { nodeType: 1, closest: () => null }, addedNodes: [{ nodeType: 1, dataset: { agysubRoot: 'sidebar-nav' } }], removedNodes: [] }), true);
  // Regression: SubagentsPage uses parseConversationIdFromPath from new-run-dialog.mjs
  const nativeIndexSrc = readFileSync(join(process.cwd(), 'src/ui/native/index.mjs'), 'utf8');
  assert.match(nativeIndexSrc, /import\s*\{[^}]*\bparseConversationIdFromPath\b[^}]*\}\s*from\s*'\.\.\/shared\/new-run-dialog\.mjs'/);
});

test('Native handshake gates both RPC methods, picker, and notifications round trip through settings', async t => {
  storage(t);
  const sent = [];
  const rpc = createRpcStore({ transport: wire => {
    const { id, method, params } = JSON.parse(wire);
    sent.push([method, params]);
    queueMicrotask(() => rpc.receive(id, { path: '/tmp/项目' }));
  } });
  t.after(() => rpc.dispose());
  const methods = ['workspaces.pickDirectory', 'attention.activateTarget'];
  const { store, saves } = createStore();
  store.supportsMethod = rpc.supportsMethod;
  const { R, expand } = createMiniReact();
  const UI = createUiKit({ React: R });
  settingsPage.open('backends');
    const { SettingsView } = createSettingsView({ UI, store, pickDirectory: rpc.pickDirectory });
  const render = () => expand(R.createElement(SettingsView));
  const toggle = () => findByTestId(render(), 'agysub-toggle-desktop-notifications');
  const select = () => findByTestId(render(), 'agysub-select-desktop-notifications');
  assert.ok(methods.every(m => !rpc.supportsMethod(m)));
  assert.ok(findByTestId(render(), 'agysub-gemini-vision-manual-input'));
  rpc.state.status = { supportedMethods: methods };
  assert.ok(methods.every(m => rpc.supportsMethod(m)));
  findByTestId(render(), 'agysub-gemini-vision-add-btn').props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  await rpc.activateApprovalTarget('g1');
  assert.deepEqual(sent, [[methods[0], {}], [methods[1], { sessionId: 'g1' }]]);
  settingsPage.open('global');
  assert.equal(toggle().props['aria-checked'], true);
  assert.equal(select().props.value, 'blockers');
  assert.deepEqual(select().children.map(n => n.props.value), ['blockers', 'attention', 'all']);
  toggle().props.onClick();
  findByTestId(render(), 'agysub-settings-save').props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saves[0].global.desktopNotifications, 'off');
  assert.equal(toggle().props['aria-checked'], false);
  assert.equal(select(), null);
  assert.deepEqual(saves[0].platforms['gemini-desktop'].visionFolders, ['/tmp/项目']);
  const source = readFileSync(new URL('../src/ui/native/index.mjs', import.meta.url), 'utf8');
  assert.match(source, /pickDirectory: store.supportsMethod\('workspaces.pickDirectory'\) \? pickDirectory/);
});

test('v8 databases gain review_summary idempotently and preserve existing worktrees', () => {
  const db = new DatabaseSync(':memory:');
  try {
    runMigrations(db);
    db.exec(`ALTER TABLE worktrees DROP COLUMN review_summary;
      INSERT INTO worktrees(session_id, repo_common_dir, source_cwd, worktree_path, branch_name, base_sha, base_mode, created_at, updated_at)
        VALUES('existing','repo','src','wt','branch','sha','head',1,2)`);
    runMigrations(db);
    runMigrations(db);
    assert.equal(db.prepare("SELECT review_summary FROM worktrees WHERE session_id='existing'").get().review_summary, '');
    assert.equal(db.prepare("SELECT count(*) AS n FROM pragma_table_info('worktrees') WHERE name='review_summary'").get().n, 1);
  } finally { db.close(); }
});

test('real isolated Git snapshots after terminal, inspect and diff persist stats, update detail revision and clear safely', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-inbox-'));
  const cwd = join(dir, 'repo');
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(cwd, 'a'), 'old\n');
  git('add', 'a');
  git('update-ref', 'HEAD', git('commit-tree', git('write-tree'), '-m', 'fixture'));
  const paths = getDataPaths(join(dir, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const events = [];
  const orch = new Orchestrator({ db, paths, settingsStore: { get: createDefaultSettings },
    eventBus: { notifyRunStatus: (...args) => events.push(args), async flush() {}, emitStatusLine() {}, emit() {} },
    backends: { codex: { async execute(ctx) {
      writeFileSync(join(ctx.effectiveCwd, 'a'), 'new\nmore\n');
      writeFileSync(join(ctx.effectiveCwd, 'b\tname'), 'extra\n');
      return { status: 'completed', finalText: 'ok' };
    } } }
  });
  const gate = Promise.withResolvers();
  t.after(async () => {
    gate.resolve();
    await orch.shutdown();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const compute = orch.worktrees.computeSealedTree.bind(orch.worktrees);
  let inFlight = 0;
  const calls = [];
  t.mock.method(orch.worktrees, 'computeSealedTree', async wt => {
    calls.push(++inFlight);
    try {
      await gate.promise;
      return await compute(wt);
    } finally { inFlight--; }
  });
  const { runId, sessionId } = await orch.run({ cwd, backend: 'codex', prompt: 'test', worktree: true, worktreeBase: 'head' });
  const get = () => db.call('getSession', { sessionId });
  const list = async () => (await db.call('listSessions', {})).sessions[0];
  await t.waitFor(() => assert.deepEqual(calls, [1]));
  assert.equal((await db.call('getRun', { runId })).status, 'completed');
  assert.equal(orch.activeRuns.has(runId), false);
  const initial = await list();
  assert.equal(initial.worktreeReview, null);
  const concurrent = orch.inspectWorktree({ sessionId });
  // Let the explicit inspection reach the repo lock while the background seal is pending.
  await get();
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  await concurrent;
  assert.deepEqual(calls, [1, 1]);
  assert.equal(events.filter(([, kind]) => kind === 'review_updated').length, 1);
  const saved = await list();
  assert.notEqual(initial.detailRevision, saved.detailRevision);
  assert.ok(saved.worktreeReview.snapshotHash);
  assert.deepEqual(saved.worktreeReview, {
    snapshotHash: saved.worktreeReview.snapshotHash, files: 2, additions: 3, deletions: 1
  });
  assert.deepEqual((await get()).worktreeReview, saved.worktreeReview);
  assert.ok(events.some(([, kind]) => kind === 'review_updated'));
  const raw = new DatabaseSync(paths.stateDb);
  try { raw.prepare("UPDATE worktrees SET review_summary = '{' WHERE session_id = ?").run(sessionId); }
  finally { raw.close(); }
  assert.equal((await get()).worktreeReview, null);
  assert.equal((await list()).worktreeReview, null);
  const wt = saved.worktreePath;
  rmSync(join(wt, 'b\tname'));
  const review = await orch.inspectWorktree({ sessionId });
  assert.deepEqual((await get()).worktreeReview, { snapshotHash: review.snapshotHash, files: 1, additions: 2, deletions: 1 });
  writeFileSync(join(wt, 'a'), 'old\n');
  const diff = await orch.read({ runId, section: 'diff' });
  assert.deepEqual((await list()).worktreeReview, { snapshotHash: diff.snapshotHash, files: 0, additions: 0, deletions: 0 });
  assert.equal(hasPendingWorktreeReview(await list()), false);
  await db.call('updateWorktree', { sessionId, status: 'merged' });
  assert.equal((await get()).worktreeReview, null);
  await db.call('updateWorktreeReviewSummary', { sessionId, summary: saved.worktreeReview });
  assert.equal((await list()).worktreeReview, null);
  await db.call('updateWorktree', { sessionId, status: 'active' });
  await orch.refreshWorktreeReviewSummary(sessionId);
  assert.equal((await list()).worktreeReview.files, 0);
  await orch.cleanupWorktree({ sessionId, expectedSnapshotHash: diff.snapshotHash });
  assert.equal((await get()).worktreeReview, null);
});

test('active selection clears unread only in a visible workspace and docked menu puts approval first', async t => {
  storage(t);
  const doc = new EventTarget();
  doc.hidden = true;
  replaceGlobal(t, 'document', doc);
  const store = createRpcStore();
  t.after(() => store.dispose());
  store.loadSessionDetail = async () => {};
  store.loadRunEvents = async () => [];
  store.state.settings = createDefaultSettings();
  const active = row('active', 'running', { backend: 'codex' });
  const approval = row('approval', 'running', { latestStatusPhase: 'waiting_approval', backend: 'gemini-desktop' });
  const done = row('done', 'completed', { backend: 'codex', worktreePath: '/w', worktreeStatus: 'active' });
  store.state.sessions = [done, active, approval];
  for (const session of store.state.sessions) {
    store.state.details.set(session.sessionId, {
      session, runs: [{ runId: 'r-'+session.sessionId, status: session.status, prompt: 'test' }]
    });
  }
  const { R, expand, flushEffects } = createMiniReact();
  const UI = createUiKit({ React: R });
  const { SubagentWorkspaceView } = createWorkspaceView({
    UI, Widgets: createSharedWidgets(UI), store, adapter: { currentConversationId: () => 'c1' }
  });
  const render = (visible, mode = 'fullscreen') => expand(R.createElement(SubagentWorkspaceView, {
    initialSessionId: 'done', visible, mode
  }));
  const dots = tree => findAll(tree, n => n.props.className === 'asub-unread-dot').length;
  const hidden = render(false);
  assert.equal(dots(hidden), 0);
  assert.equal(findAll(hidden, n => n.props.className === 'asub-wt-review-pill').length, 0);
  flushEffects();
  render(true);
  flushEffects();
  assert.deepEqual(store.getLastViewed(), {});
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.ok(store.getLastViewed().done);
  assert.equal(dots(render(true)), 0);
  findByTestId(render(true, 'docked'), 'agysub-ws-more').props.onClick();
  const switches = findAll(render(true, 'docked'), n => n.props['data-testid']?.startsWith('agysub-ws-more-switch-'));
  assert.deepEqual(switches.map(n => n.props['data-testid'].split('-').at(-1)), ['approval', 'active', 'done']);
});

test('quiet store expires unread counts past 24h while keeping clean tab title without (N) prefix', t => {
  storage(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const store = createRpcStore();
  const titles = [];
  const stop = subscribeInboxTitle(store, value => titles.push(value));
  store.handlePush({ kind: 'snapshot', sessions: [row('d', 'completed', { updatedAt: now-day+2 })] });
  t.mock.timers.tick(2);
  assert.equal(summarizeInboxCounts(store.state.sessions, store.getLastViewed(), Date.now()).unreadCount, 1);
  assert.deepEqual(titles, ['Tensa']);
  t.mock.timers.tick(1);
  assert.equal(summarizeInboxCounts(store.state.sessions, store.getLastViewed(), Date.now()).unreadCount, 0);
  assert.deepEqual(titles, ['Tensa']);
  assert.ok(titles.every(title => title === 'Tensa' && !/^\(\d+\)/.test(title)));
  stop();
  store.dispose();
});

test('live approval changes update inbox without waking it for ordinary stream text and keep clean tab title', t => {
  storage(t);
  const store = createRpcStore();
  t.after(() => store.dispose());
  const titles = [];
  subscribeInboxTitle(store, value => titles.push(value));
  store.handlePush({ kind: 'snapshot', sessions: [row('s', 'running', { latestRunId: 'r', latestRunStatus: 'running' })] });
  let changes = 0;
  store.subscribeSlices(['sessions'], () => changes++);
  for (const [i, phase] of ['running', 'waiting_approval', 'approval_required', 'running'].entries()) {
    store.handlePush({ kind: 'event', sessionId: 's', runId: 'r', event: {
      itemId: 'status_line', seq: i+1, updatedSeq: i+1, type: 'status_line', payload: { text: 'step '+i, phase }
    } });
    store.flush();
  }
  assert.equal(changes, 2);
  assert.deepEqual(titles, ['Tensa']);
});
