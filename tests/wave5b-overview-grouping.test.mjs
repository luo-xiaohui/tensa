import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CdpHostBridge } from '../src/core/cdp-bridge.mjs';
import { readConversationTitles } from '../src/core/conversation-titles.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createHostSurfaces } from '../src/ui/native/components/overview-and-aux.mjs';
import { createWorkspaceView } from '../src/ui/native/components/workspace.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createSharedWidgets } from '../src/ui/native/shared.mjs';
import { NATIVE_STYLES } from '../src/ui/native/styles.mjs';
import { createMiniReact, findAll, findByTestId as byId, textOf } from './gemini-settings-harness.mjs';

const CLEARED = 'agysub:overview-cleared-v1';
const row = (id, conversationId = 'A', status = 'completed', updatedAt = 100) => ({
  sessionId: id, conversationId, title: id, status, updatedAt, backend: 'codex', latestRunId: 'run-' + id
});
const byClass = (tree, name) => findAll(tree, n => n.props.className?.split(' ').includes(name));
const titles = tree => byClass(tree, 'asub-ov-row-title').map(textOf);
const toggle = tree => byId(tree, 'agysub-overview-toggle-swept');
const broom = tree => byId(tree, 'agysub-overview-clear');
const button = (tree, text) => findAll(tree, n => n.type === 'button' && textOf(n) === text)[0];

function replace(t, key, value) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => prev ? Object.defineProperty(globalThis, key, prev) : delete globalThis[key]);
}

function storage(t) {
  const data = new Map();
  replace(t, 'localStorage', { getItem: key => data.get(key) ?? null, setItem: (key, v) => data.set(key, v) });
  return data;
}

function view(t, sessions, { embedded = false, initialConversationFilter = null } = {}) {
  const { R, expand, flushEffects } = createMiniReact();
  const UI = createUiKit({ React: R });
  const adapter = { embedded, id: 'A', currentConversationId: () => adapter.id };
  const calls = [], opened = [], requests = [];
  const store = createRpcStore({
    getConversationId: adapter.currentConversationId,
    transport(raw) {
      const { id, method, params } = JSON.parse(raw);
      calls.push({ method, params });
      const rows = sessions.filter(s => s.conversationId === params.conversationId).slice(0, params.limit);
      queueMicrotask(() => store.receive(id, { sessions: rows }));
    }
  });
  t.after(() => store.dispose());
  Object.assign(store.state, { sessions, settings: createDefaultSettings() });
  for (const session of sessions) {
    const run = { runId: session.latestRunId, status: session.status };
    store.state.details.set(session.sessionId, { session, runs: [run] });
    store.state.runEvents.set(run.runId, []);
  }
  store.loadSessionDetail = async id => store.state.details.get(id);
  store.markSessionViewed = () => {};
  store.request = async (method, params = {}) => {
    requests.push({ method, params });
    let rows = sessions;
    if (params.archived) rows = rows.filter(s => s.status === 'archived');
    else rows = rows.filter(s => s.status !== 'archived');
    if (params.conversationId) rows = rows.filter(s => s.conversationId === params.conversationId);
    if (params.hostKind) rows = rows.filter(s => (s.hostKind || 'antigravity') === params.hostKind);
    if (params.query) rows = rows.filter(s => s.title.includes(params.query));
    return { sessions: rows };
  };
  const deps = { UI, store, adapter, Widgets: createSharedWidgets(UI) };
  const { OverviewSubagents } = createHostSurfaces({ ...deps, actions: { openFullPage: p => opened.push(p) } });
  const { SubagentWorkspaceView } = createWorkspaceView(deps);
  const overview = () => expand(R.createElement(OverviewSubagents), 'overview');
  const workspace = () => expand(R.createElement(SubagentWorkspaceView, {
    initialSessionId: sessions[0]?.sessionId, conversationId: adapter.id, initialConversationFilter
  }));
  return { overview, workspace, store, adapter, flushEffects, calls, opened, requests };
}

test('70 rows: a 50-row sweep covers the first 60-row refresh and all later snapshots', async t => {
  const data = storage(t);
  const now = Date.now();
  const rows = Array.from({ length: 70 }, (_, i) => row('s' + (i + 1), 'A', 'completed', now - i));
  const { overview, adapter, store, flushEffects, calls, opened } = view(t, rows);
  store.handlePush({ kind: 'snapshot', conversationId: 'A', sessions: rows.slice(0, 50) });
  overview();
  flushEffects();
  const before = Date.now();
  data.set(CLEARED, JSON.stringify({ B: { cutoff: 200 } }));
  broom(overview()).props.onClick();
  const saved = JSON.parse(data.get(CLEARED));
  assert.deepEqual(Object.keys(saved.A), ['cutoff']);
  assert.ok(saved.A.cutoff >= before);
  assert.deepEqual(saved.B, { cutoff: 200 });
  assert.equal(textOf(toggle(overview())), '全部历史');
  assert.equal(byClass(overview(), 'asub-ov-list').length, 0);
  adapter.id = 'B';
  assert.equal(overview(), null, 'swept unread rows stay hidden while the previous snapshot is still loaded');
  await store.refreshSessions();
  assert.equal(overview(), null);
  flushEffects();
  adapter.id = 'A';
  await store.refreshSessions();
  assert.equal(calls.at(-1).params.limit, 60);
  assert.equal(store.state.sessions[59].sessionId, 's60');
  assert.deepEqual(titles(overview()), [], 'first render, before effects');
  flushEffects();
  assert.deepEqual(titles(overview()), []);
  assert.equal(textOf(toggle(overview())), '全部历史');
  assert.equal(toggle(overview()).props['aria-pressed'], false);
  assert.equal(toggle(overview()).props.title, '显示本主对话全部历史子智能体（含已清扫的 60 条）');
  store.request = async (method, params) => {
    if (method === 'sessions.list' && params.history && params.conversationId === 'A') {
      if (params.cursor === 'page2') return { sessions: rows.slice(60, 70), nextCursor: '' };
      return { sessions: rows.slice(0, 60), nextCursor: 'page2' };
    }
    return { sessions: [] };
  };
  toggle(overview()).props.onClick();
  assert.deepEqual(titles(overview()), rows.slice(0, 60).map(s => s.title));
  assert.equal(textOf(toggle(overview())), '收起历史');
  assert.equal(toggle(overview()).props.title, '收起已清扫的历史子智能体');
  assert.equal(toggle(overview()).props['aria-pressed'], true);
  assert.equal(byId(overview(), 'agysub-overview-open-conv'), null);
  flushEffects();
  await new Promise(resolve => setImmediate(resolve));
  const loadMore = byId(overview(), 'agysub-overview-load-more-history');
  assert.ok(loadMore);
  loadMore.props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(titles(overview()).length, 70);
  assert.equal(titles(overview())[69], 's70');
  toggle(overview()).props.onClick();
  assert.deepEqual(titles(overview()), []);
  for (const size of [50, 60, 70]) {
    store.handlePush({ kind: 'snapshot', conversationId: 'A', sessions: rows.slice(0, size) });
    assert.deepEqual(titles(overview()), []);
    assert.equal(textOf(toggle(overview())), '全部历史');
  }
  assert.deepEqual(JSON.parse(data.get(CLEARED)), saved);
});

test('legacy sweep survives reload, keeps active approvals and running rows, migrates on the next sweep', t => {
  const data = storage(t);
  data.set(CLEARED, JSON.stringify({ A: { old: 100, newer: 99, running: 100, approval: 100, input: 100, quota: 100 } }));
  const rows = [row('old'), row('newer'), row('unlisted'), row('running', 'A', 'running'),
    row('approval', 'A', 'waiting_approval'), row('input', 'A', 'input_required'), row('quota', 'A', 'paused_quota'),
    row('arch', 'A', 'archived')];
  const { overview, store, flushEffects, adapter } = view(t, rows);
  assert.deepEqual(titles(overview()), ['approval', 'running', 'newer', 'unlisted']);
  flushEffects();
  broom(overview()).props.onClick();
  assert.deepEqual(titles(overview()), ['approval', 'running']);
  assert.equal(broom(overview()), null);
  assert.equal(textOf(toggle(overview())), '全部历史');
  const cutoff = JSON.parse(data.get(CLEARED)).A.cutoff;
  assert.ok(cutoff > 0);
  toggle(overview()).props.onClick();
  assert.equal(titles(overview()).length, 7);
  store.state.sessions = [...rows, row('next', 'A', 'failed', cutoff + 60000)];
  broom(overview()).props.onClick();
  assert.equal(JSON.parse(data.get(CLEARED)).A.cutoff, cutoff + 60000);
  assert.equal(textOf(toggle(overview())), '全部历史');
  toggle(overview()).props.onClick();
  data.set(CLEARED, JSON.stringify({ A: { cutoff }, B: { cutoff: 100 } }));
  adapter.id = 'B';
  store.state.sessions = [row('b', 'B')];
  assert.deepEqual(titles(overview()), [], 'switch reads new storage before the first paint');
  flushEffects();
  assert.equal(textOf(toggle(overview())), '全部历史');
  adapter.id = 'A';
  store.state.sessions = rows;
  overview();
  flushEffects();
  assert.deepEqual(titles(overview()), ['approval', 'running']);
  assert.equal(toggle(overview()).props['aria-pressed'], false);
});

function database(t) {
  const homeDir = mkdtempSync(join(tmpdir(), 'agy-titles-'));
  const dir = join(homeDir, '.gemini', 'antigravity');
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  t.after(() => {
    db.close();
    rmSync(homeDir, { recursive: true, force: true });
  });
  db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT)');
  const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)');
  insert.run('A', '  主对话  ', 'ignored');
  insert.run('B', '', '  preview  ');
  return { homeDir, dbPath, db, insert };
}

test('titles use only the three projected columns, redact before truncation and release WAL readers on cache hits and misses', t => {
  const { homeDir, dbPath, db, insert } = database(t);
  db.exec('PRAGMA journal_mode=WAL');
  insert.run('secret', 'Bearer abcdefghijklmnopqrst', null);
  insert.run('long', '长'.repeat(119) + '😀abc', null);
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const close = t.mock.method(DatabaseSync.prototype, 'close');
  const result = readConversationTitles(['A', 'B', 'secret', 'long', 'missing', 'A'], { homeDir });
  assert.equal(result.get('A'), '主对话');
  assert.equal(result.get('B'), 'preview');
  assert.equal(result.get('secret'), 'Bearer <redacted>');
  assert.equal(result.get('long'), '长'.repeat(119) + '😀');
  assert.equal(result.has('missing'), false);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(prepare.mock.callCount(), 1);
  assert.match(prepare.mock.calls[0].arguments[0], /^SELECT conversation_id, title, preview FROM conversation_summaries\s+WHERE conversation_id IN \(\?,\?,\?,\?,\?\)$/);
  assert.equal(prepare.mock.calls[0].this.isOpen, false);
  assert.equal(readConversationTitles(['A', 'missing'], { dbPath }).get('A'), '主对话');
  assert.equal(prepare.mock.callCount(), 1);
  db.exec("UPDATE conversation_summaries SET title='改名' WHERE conversation_id='A'");
  assert.equal(readConversationTitles(['A'], { dbPath }).get('A'), '改名');
  assert.equal(close.mock.callCount(), 2);
  assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
});

test('missing, locked or incompatible databases fail open without creating files or keeping handles', t => {
  const { homeDir, dbPath, db } = database(t);
  const missing = join(homeDir, 'missing.db');
  assert.equal(readConversationTitles(['A'], { dbPath: missing }).size, 0);
  assert.equal(existsSync(missing), false);
  const close = t.mock.method(DatabaseSync.prototype, 'close');
  db.exec('BEGIN EXCLUSIVE');
  assert.equal(readConversationTitles(['A'], { dbPath }).size, 0);
  db.exec('ROLLBACK');
  assert.equal(close.mock.callCount(), 1);
  assert.equal(readConversationTitles(['A'], { dbPath }).get('A'), '主对话');
  db.exec('DROP TABLE conversation_summaries');
  assert.equal(readConversationTitles(['B'], { dbPath }).size, 0);
  assert.equal(close.mock.callCount(), 3);
});

test('title cache isolates databases and expires after 10s, keeping the most recently used 500 entries', t => {
  const { dbPath, db, insert } = database(t);
  const other = database(t);
  other.db.exec("UPDATE conversation_summaries SET title='另一库'");
  const ids = Array.from({ length: 500 }, (_, i) => String(i));
  db.exec('BEGIN');
  for (const id of ids) insert.run(id, id, '');
  db.exec('COMMIT');
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const close = t.mock.method(DatabaseSync.prototype, 'close');
  const read = ids => readConversationTitles(ids, { dbPath });
  assert.equal(read(ids).size, 500);
  read(['0']);
  read(['A']);
  read(['0']);
  assert.equal(close.mock.callCount(), 2);
  read(['1']);
  assert.equal(close.mock.callCount(), 3);
  assert.equal(readConversationTitles(['A'], other).get('A'), '另一库');
  assert.equal(read(['A']).get('A'), '主对话');
  assert.equal(close.mock.callCount(), 4);
  t.mock.timers.tick(10001);
  read(['A']);
  assert.equal(close.mock.callCount(), 5);
});

test('UI history, merged active pages, native rows and CDP snapshots enrich copies only; MCP keeps its contract', async t => {
  const { homeDir } = database(t);
  const managed = Object.freeze(row('managed'));
  const native = Object.freeze({ ...row('native:antigravity:1', 'B'), origin: 'host-native' });
  const active = Object.freeze(row('active', 'B', 'running'));
  const calls = [];
  const orchestrator = {
    activeRuns: new Map(),
    async list(params) {
      calls.push(params);
      return { sessions: params.activeOnly ? [active] : [managed] };
    }
  };
  const options = { orchestrator, homeDir, hostNativeSubagents: { list: async () => ({ sessions: [native] }) } };
  const router = new UiRpcRouter(options);
  for (const page of [
    await router.invoke({ method: 'sessions.list', params: { history: true } }),
    await router._overviewPage({ conversationId: 'A' }),
    await router._listOverview('A')
  ]) {
    assert.equal(page.sessions.find(s => s.sessionId === managed.sessionId).conversationTitle, '主对话');
    assert.equal(page.sessions.find(s => s.origin === 'host-native').conversationTitle, 'preview');
  }
  const overview = await router.invoke({ method: 'sessions.list', params: { overview: true } });
  assert.equal(overview.sessions.find(s => s.sessionId === 'active').conversationTitle, 'preview');
  const bridge = new CdpHostBridge(options);
  calls.length = 0;
  const direct = await bridge._buildSnapshot('A');
  assert.ok(direct.sessions.every(s => s.conversationTitle));
  assert.deepEqual(calls.filter(p => !p.activeOnly).map(p => p.limit), [60, 60, 60]);
  assert.equal((await bridge._buildSnapshot('', { sessions: [managed] })).sessions[0].conversationTitle, '主对话');
  calls.length = 0;
  let pushed;
  bridge.sessions.set('tab', { overviewConversationId: 'A', async evalExpr(expr) {
    pushed = JSON.parse(expr.match(/__agysubNativePush\((.*)\); true;/)[1]);
    return { result: { value: true } };
  } });
  await bridge.pushSnapshotAll();
  assert.deepEqual(calls.filter(p => !p.activeOnly).map(p => [p.conversationId, p.limit]), [[undefined, 60], ['A', 60]]);
  assert.deepEqual(pushed.sessions, direct.sessions);

  const daemon = new SubagentsDaemon({ dataDir: homeDir, enableCdpBridge: false });
  Object.assign(daemon, { orchestrator, uiRouter: router });
  let reply;
  await daemon._processUdsMessage({ id: 1, method: 'subagent_list', params: {} }, {
    isAuthenticated: () => true, getRole: () => 'mcp', getPeer: () => ({ hostKind: 'antigravity', ownerKey: '' }),
    socket: { destroyed: false }, sendLine: msg => { reply = msg; }
  });
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.result, { sessions: [managed] });
  assert.equal('conversationTitle' in managed, false);
  assert.equal('conversationTitle' in native, false);
});

test('sidebar renders clean flat status groups and fixed footer without main-conversation tags', async t => {
  storage(t);
  const win = new EventTarget();
  replace(t, 'window', win);
  replace(t, 'document', new EventTarget());
  replace(t, 'innerWidth', 1200);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const sessions = [
    row('a1', 'A', 'completed', 10),
    row('a2', 'A', 'running', 5),
    row('b1', 'B123456789', 'completed', 20),
    { ...row('w1', '', 'completed', 15), hostKind: 'workbench' }
  ];
  sessions[0].conversationTitle = '重构历史侧栏';
  const { workspace } = view(t, sessions);
  const tree0 = workspace();

  // No mode toggle, no collapsible tree headers, and no main-conversation tag/filter clutter in console.
  assert.equal(byId(tree0, 'agysub-hist-group-mode'), null);
  assert.equal(byClass(tree0, 'asub-ws-side-group-btn').length, 0);
  assert.equal(findAll(tree0, n => n.props['data-testid'] === 'agysub-hist-conv-tag').length, 0);
  assert.equal(byId(tree0, 'agysub-hist-conv-filter'), null);
  // Flat status groups: running before completed, chronological within completed (b1=20, w1=15, a1=10).
  assert.deepEqual(titles(tree0), ['a2', 'b1', 'w1', 'a1']);

  // Footer holds archived toggle and clear button; scroll container wraps listbox.
  const footer0 = byId(tree0, 'agysub-hist-footer');
  assert.ok(footer0);
  assert.ok(button(footer0, '显示已归档会话'));
  assert.ok(byId(footer0, 'agysub-ws-clear'));
  assert.equal(byClass(tree0, 'asub-hist-scroll').length, 1);

  // CSS assertions for scroll layout, footer, and removal of margin-top:auto on #app .asub-ov-more.
  assert.ok(NATIVE_STYLES.includes('.asub-hist-scroll{'));
  assert.ok(NATIVE_STYLES.includes('.asub-hist-footer{'));
  assert.equal(NATIVE_STYLES.includes('.asub-hist-conv-tag{'), false);
  assert.equal(NATIVE_STYLES.includes('.asub-conv-filter-bar{'), false);
  const webCss = readFileSync(new URL('../src/ui/web/styles.css', import.meta.url), 'utf8');
  assert.equal(webCss.includes('#app .asub-ov-more{margin-top:auto'), false);
});

test('search and keyboard navigation share visible flat status-grouped order', async t => {
  storage(t);
  const win = new EventTarget();
  replace(t, 'window', win);
  replace(t, 'document', new EventTarget());
  replace(t, 'innerWidth', 1200);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const sessions = [
    row('a1', 'A', 'completed', 10),
    row('a2', 'A', 'completed', 5),
    row('b1', 'B', 'completed', 20),
    row('b2', 'B', 'completed', 6)
  ];
  const { workspace, flushEffects } = view(t, sessions);
  const combo = () => findAll(workspace(), n => n.props.role === 'combobox')[0];
  const event = (key, patch = {}) => Object.assign(new Event('keydown', { cancelable: true }), { key, ...patch });
  const press = key => {
    const e = event(key);
    combo().props.onKeyDown(e);
    assert.ok(e.defaultPrevented);
  };
  const active = () => {
    const id = combo().props['aria-activedescendant'];
    return findAll(workspace(), n => n.props.role === 'option' && n.props.id === id)[0];
  };
  const search = async value => {
    combo().props.onChange({ target: { value } });
    workspace();
    flushEffects();
    t.mock.timers.tick(181);
    await new Promise(resolve => setImmediate(resolve));
    workspace();
    flushEffects();
  };
  assert.deepEqual(titles(workspace()), ['b1', 'a1', 'b2', 'a2']);
  let focused = 0;
  combo().props.ref.current = { focus: () => focused++ };
  flushEffects();
  win.dispatchEvent(event('k', { metaKey: true }));
  t.mock.timers.tick(1);
  assert.equal(focused, 1);
  press('ArrowDown');
  assert.match(textOf(active()), /a1/);
  press('ArrowUp');
  assert.match(textOf(active()), /b1/);
  press('Enter');
  assert.equal(active().props['aria-selected'], true);
  await search('b');
  assert.deepEqual(titles(workspace()), ['b1', 'b2']);
  await search('');
  assert.deepEqual(titles(workspace()), ['b1', 'a1', 'b2', 'a2']);
  win.dispatchEvent(event('/'));
  t.mock.timers.tick(1);
  assert.equal(focused, 2);
});

test('title lookup chunks >200 IDs on one handle, preserves cached hits on SQLITE_BUSY and falls back on whitespace title', t => {
  const { dbPath, db, insert } = database(t);
  insert.run('blank', '   \t\n ', '  trimmed preview  ');
  const bulkIds = Array.from({ length: 450 }, (_, i) => 'bulk-' + i);
  db.exec('BEGIN');
  for (const id of bulkIds) insert.run(id, 'T-' + id, '');
  db.exec('COMMIT');
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const close = t.mock.method(DatabaseSync.prototype, 'close');
  const chunked = readConversationTitles(bulkIds, { dbPath });
  assert.equal(chunked.size, 450);
  assert.equal(chunked.get('bulk-0'), 'T-bulk-0');
  assert.equal(chunked.get('bulk-449'), 'T-bulk-449');
  assert.equal(close.mock.callCount(), 1);
  assert.equal(prepare.mock.callCount(), 3);
  for (const call of prepare.mock.calls) {
    const placeholders = (call.arguments[0].match(/\?/g) || []).length;
    assert.ok(placeholders > 0 && placeholders <= 200);
  }
  assert.equal(readConversationTitles(['A', 'blank'], { dbPath }).get('blank'), 'trimmed preview');
  db.exec('BEGIN EXCLUSIVE');
  const partial = readConversationTitles(['A', 'B'], { dbPath });
  db.exec('ROLLBACK');
  assert.equal(partial.get('A'), '主对话');
  assert.equal(partial.has('B'), false);
});

test('non-sweepable cancel_unconfirmed and hasActiveRun rows stay visible after sweeping completed rows', t => {
  storage(t);
  const rows = [
    row('done', 'A', 'completed', 100),
    row('unconfirmed', 'A', 'cancel_unconfirmed', 90),
    { ...row('activeFlag', 'A', 'idle', 80), hasActiveRun: true },
    { ...row('latestUnconfirmed', 'A', 'idle', 70), latestRunStatus: 'cancel_unconfirmed' }
  ];
  const { overview, flushEffects } = view(t, rows);
  overview();
  flushEffects();
  broom(overview()).props.onClick();
  assert.deepEqual(titles(overview()), ['activeFlag', 'unconfirmed', 'latestUnconfirmed']);
  assert.equal(textOf(toggle(overview())), '全部历史');
});

test('remote UiRpcRouter sessions.list attaches conversationTitle', async t => {
  const { homeDir } = database(t);
  const calls = [];
  const router = new UiRpcRouter({
    orchestrator: { activeRuns: new Map() },
    homeDir,
    remote: async (method, params) => {
      calls.push([method, params]);
      return { sessions: [row('r1', 'A'), row('r2', 'B')] };
    }
  });
  let response;
  await router._handleRpc({
    sendRpcReply: async (_id, payload) => { response = payload; }
  }, { id: 'rpc-1', method: 'sessions.list', params: { history: true } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'ui.rpc');
  assert.equal(response.sessions[0].conversationTitle, '主对话');
  assert.equal(response.sessions[1].conversationTitle, 'preview');
});

test('search focus keeps sidebar free of unsolicited row highlight and header dot clears overflow clipping', t => {
  storage(t);
  const sessions = [row('a1', 'A', 'completed', 10), row('a2', 'A', 'completed', 5)];
  const { workspace } = view(t, sessions);
  const side = () => byId(workspace(), 'agysub-ws-side');
  const combo = () => findAll(workspace(), n => n.props.role === 'combobox')[0];
  assert.equal(side().props['data-kbd-nav'], undefined);
  combo().props.onFocus();
  assert.equal(side().props['data-kbd-nav'], undefined);
  const down = Object.assign(new Event('keydown', { cancelable: true }), { key: 'ArrowDown' });
  combo().props.onKeyDown(down);
  assert.equal(side().props['data-kbd-nav'], 'true');
  combo().props.onPointerDown();
  assert.equal(side().props['data-kbd-nav'], undefined);
  combo().props.onKeyDown(Object.assign(new Event('keydown', { cancelable: true }), { key: 'ArrowDown' }));
  assert.equal(side().props['data-kbd-nav'], 'true');
  combo().props.onBlur();
  assert.equal(side().props['data-kbd-nav'], undefined);

  assert.equal(NATIVE_STYLES.includes('.asub-hist-side .asub-search-input:focus-visible{outline:2px solid var(--primary)!important'), false);
  assert.ok(NATIVE_STYLES.includes('.asub-ws-head-left>.asub-backend-dot:first-child{margin-inline-start:3px}'));
  assert.ok(NATIVE_STYLES.includes('.asub-hist-side[data-kbd-nav="true"]:has(.asub-search-input:focus) .asub-hist-item[data-kbd-active="true"]'));
  assert.equal(NATIVE_STYLES.includes('inset 0 0 0 2px var(--primary)'), false);
  const historyCss = readFileSync(new URL('../src/ui/web/history.css', import.meta.url), 'utf8');
  assert.ok(historyCss.includes('#app .asub-ws-head-left{min-width:0;overflow:hidden;padding-block:3px}'));
});
