import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { CdpHostBridge } from '../src/core/cdp-bridge.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { scopeMcpRequest } from '../src/core/host-scope.mjs';
import { UiRpcRouter, SUPPORTED_UI_RPC_METHODS, isMutation } from '../src/core/ui-router.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { STORAGE_METHODS, fmtBytes, healthLabels, storageSegments } from '../src/ui/shared/diagnostics-model.mjs';
import { PERMISSION_OPTIONS } from '../src/ui/native/shared.mjs';
import { createMiniReact, createStore, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
// Seed only the disposable fixture's refs, without invoking user commit hooks.
function seedTree(cwd, parent = '') {
  git(cwd, 'add', 'tracked');
  const tree = git(cwd, 'write-tree');
  const id = git(cwd, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'fixture');
  git(cwd, 'update-ref', 'HEAD', id);
}

async function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'diagnostics-')));
  const paths = getDataPaths(join(dir, 'data'));
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir });
  t.after(async () => { await db.close(); rmSync(dir, { recursive: true, force: true }); });
  await db.start();
  for (const path of [paths.worktreesDir, paths.backupsDir, paths.runtimeDir]) mkdirSync(path, { recursive: true });
  const o = new Orchestrator({ db, paths, settingsStore: { get: createDefaultSettings }, eventBus: { notifyRunStatus() {} } });
  const router = new UiRpcRouter({ orchestrator: o });
  const repo = join(dir, 'source');
  const wt = name => join(paths.worktreesDir, name);
  const bk = name => join(paths.backupsDir, name);
  async function create(sessionId, status = 'active') {
    if (!existsSync(repo)) {
      mkdirSync(repo);
      git(repo, 'init', '-q');
      git(repo, 'config', 'user.name', 'Local');
      git(repo, 'config', 'user.email', 'test@example.invalid');
      writeFileSync(join(repo, 'tracked'), 'baseline');
      seedTree(repo);
    }
    const worktree = await o.worktrees.createWorktree({ sessionId, sourceCwd: repo, backend: 'codex' });
    const runId = 'run_' + sessionId;
    const identity = { backend: 'codex', permission: 'workspace-exec' };
    await db.call('acceptRun', {
      session: { ...identity, sessionId, title: 'title-' + sessionId, cwd: repo, effectiveCwd: wt(sessionId),
        worktreePath: wt(sessionId), startFingerprint: {} },
      run: { ...identity, runId, turn: 1, promptSummary: 'test', createdAt: Date.now() },
      worktree: { ...worktree, status }
    });
    await db.call('finalizeRun', { runId, sessionId, status: 'completed' });
    return worktree;
  }
  return { dir, paths, o, router, db, repo, wt, bk, create, storage: o.storage };
}

test('storage.inventory joins real SQLite worktrees, counts local edits and commits, caches only disk state', async t => {
  const { dir, o, db, wt, storage, create, router } = await fixture(t);
  for (const name of ['live', 'isolated', 'dirty', 'review', 'committed', 'old']) await create(name);
  await create('clean', 'merged');
  await db.call('setSessionArchived', { sessionId: 'old', archived: true });
  o.activeRuns.set('run_live', { sessionId: 'live' });
  o._isolateSlot('run_isolated', 'codex', true, 'isolated');
  writeFileSync(join(wt('dirty'), 'tracked'), 'new');
  writeFileSync(join(wt('dirty'), 'extra'), 'extra');
  writeFileSync(join(wt('committed'), 'tracked'), 'change');
  seedTree(wt('committed'), 'HEAD');
  mkdirSync(wt('orphan'));
  mkdirSync(wt('orphan-files'));
  writeFileSync(join(wt('orphan-files'), 'only'), '123');
  symlinkSync(dir, join(wt('orphan-files'), 'cycle'));
  const result = await router.invoke({ method: 'storage.inventory' });
  assert.equal(result.error, undefined);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(dir));
  const byName = Object.fromEntries(result.worktrees.map(row => [row.dirName, row]));
  assert.equal(result.totals.worktreesCount, 9);
  assert.equal(result.totals.reclaimableWorktreesCount, 3);
  assert.equal(byName.live.state, 'active');
  assert.equal(byName.isolated.state, 'isolated');
  assert.equal(byName.live.deletable, false);
  assert.equal(byName.isolated.deletable, false);
  assert.equal(byName.old.kind, 'orphan');
  assert.equal(byName.review.state, 'pending_review');
  assert.equal(byName.orphan.bytes, 0);
  assert.equal(byName.orphan.state, 'orphan');
  assert.equal(byName['orphan-files'].bytes, 3);
  assert.equal(byName['orphan-files'].state, 'dirty');
  assert.equal(byName['orphan-files'].dirtySummary.untracked, 2);
  assert.equal(byName.clean.kind, 'tracked');
  assert.equal(byName.clean.state, 'clean');
  assert.equal(byName.clean.sessionTitle, 'title-clean');
  assert.equal(byName.clean.repoName, 'source');
  assert.equal(byName.dirty.state, 'dirty');
  assert.deepEqual(byName.dirty.dirtySummary, { modified: 1, untracked: 1, unmergedCommits: 0 });
  assert.equal(byName.committed.dirtySummary.unmergedCommits, 1);
  mkdirSync(wt('new'));
  o.startingSessionRuns.add('clean');
  const cached = await storage.inventory();
  assert.equal(cached.scannedAt, result.scannedAt);
  assert.equal(cached.worktrees.find(w => w.sessionId === 'clean').state, 'active');
  assert.equal((await storage.inventory({ refresh: true })).worktrees.length, 10);
  const review = await storage.cleanupWorktrees({ ids: ['wt:review', 'wt:committed', 'wt:orphan-files'] });
  assert.deepEqual(review.skipped.map(r => r.code), Array(3).fill('E_WORKTREE_DIRTY_CONFIRM_REQUIRED'));
});

test('worktree cleanup rechecks after inventory and removes branch, metadata, directory and archives the session', async t => {
  const { dir, o, db, repo, wt, storage, create, router } = await fixture(t);
  const { branchName } = await create('changed', 'applied');
  mkdirSync(wt('safe'));
  symlinkSync(repo, wt('outside'));
  await storage.inventory();
  const ids = ['wt:changed'];
  for (const set of [o.startingSessionRuns, o.worktreeOpsInFlight]) {
    set.add('changed');
    assert.equal((await storage.cleanupWorktrees({ ids, allowDirty: true })).skipped[0].code, 'E_WORKTREE_ACTIVE');
    set.delete('changed');
  }
  o.activeRuns.set('run', { sessionId: 'changed' });
  const unsafe = await storage.cleanupWorktrees({ ids: ['wt:../x', 'wt:.', 'wt:x..y', 'wt:/x', 'wt:a\\b', 'wt:x\0', 'wt:outside', ...ids] });
  assert.deepEqual(unsafe.skipped.map(e => e.code), [...Array(7).fill('E_PATH_ESCAPE'), 'E_WORKTREE_ACTIVE']);
  o.activeRuns.clear();
  o._isolateSlot('run', 'codex', true, 'changed');
  assert.equal((await storage.cleanupWorktrees({ ids, allowDirty: true })).skipped[0].code, 'E_WORKTREE_ISOLATED');
  o._isolateSlot('run', 'codex', false);
  writeFileSync(join(wt('changed'), 'tracked'), 'local');
  const denied = await storage.cleanupWorktrees({ ids, allowDirty: 'true' });
  assert.equal(denied.skipped[0].code, 'E_WORKTREE_DIRTY_CONFIRM_REQUIRED');
  assert.ok(existsSync(wt('changed')));
  const result = await router.invoke({ method: 'storage.cleanupWorktrees', params: { ids: [...ids, 'wt:safe'], allowDirty: true } });
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.deleted.map(d => d.id), [...ids, 'wt:safe']);
  assert.ok(result.freedBytesTotal > 0);
  assert.equal(result.inventory.worktrees.length, 0);
  assert.equal(existsSync(wt('changed')), false);
  assert.ok(existsSync(join(dir, 'source', 'tracked')));
  assert.equal(git(repo, 'branch', '--list', branchName), '');
  assert.equal(git(repo, 'worktree', 'list').includes(wt('changed')), false);
  const session = await db.call('getSession', { sessionId: 'changed' });
  assert.equal(session.worktree.status, 'cleaned');
  assert.equal(session.status, 'archived');
});

test('backup inventory and cleanup group sidecars and reject daily backups, unrelated files, and symlinks', async t => {
  const { paths, bk, storage } = await fixture(t);
  const daily = 'state-20261218012607.db', migration = 'state-20261212025102-pre-v7.db';
  const zod = 'state-20261211-212133-pre-r6.zod', install = 'install-085922e9-ab', orphan = 'state-20261210023330.db-shm';
  const wal = 'state-20261211-202534-pre-core.db-wal';
  const unrelated = 'claude-desktop-config.json';
  for (const name of [daily, migration]) {
    for (const suffix of ['', '-wal', '-shm']) writeFileSync(bk(name + suffix), '1234');
  }
  for (const name of [zod, install]) {
    mkdirSync(bk(name));
    writeFileSync(join(bk(name), 'nested'), '123');
    symlinkSync(paths.stateDb, join(bk(name), 'keep'));
  }
  for (const name of [wal, orphan, unrelated]) writeFileSync(bk(name), '12345');
  symlinkSync(paths.stateDir, bk('install-link'));
  const { totals, backups } = await storage.inventory();
  assert.deepEqual(backups.map(b => b.kind).sort(), ['install_dir', 'migration_db', 'migration_db', 'orphan_wal_shm', 'orphan_wal_shm']);
  assert.equal(totals.dailyBackupBytes, 12);
  assert.equal(totals.dailyBackupCount, 1);
  assert.equal(totals.migrationBackupsBytes, 15);
  assert.equal(totals.installDirsBytes, 3);
  assert.equal(totals.orphanWalShmBytes, 10);
  assert.equal(totals.reclaimableBackupsBytes, 28);
  const protectedNames = ['state.db', daily, daily + '-wal', daily + '-shm', unrelated, migration + '-shm'];
  const result = await storage.cleanupBackups({ ids: [
    ...protectedNames.map(name => 'bk:' + name), 'bk:install-link', 'bk:../x', ...backups.map(b => b.id)
  ] });
  assert.deepEqual(result.skipped.map(e => e.code), [...Array(6).fill('E_BACKUP_PROTECTED'), 'E_PATH_ESCAPE', 'E_PATH_ESCAPE']);
  assert.deepEqual(result.failed, []);
  assert.equal(result.deleted.length, 5);
  assert.equal(result.freedBytesTotal, 28);
  assert.deepEqual(result.inventory.backups, []);
  for (const name of [daily, daily + '-wal', daily + '-shm', unrelated, 'install-link']) assert.ok(existsSync(bk(name)));
  for (const name of [migration, migration + '-wal', migration + '-shm', zod, install, orphan, wal]) assert.ok(!existsSync(bk(name)));
  assert.ok(existsSync(paths.stateDb));
  writeFileSync(bk(migration), 'main');
  symlinkSync(paths.stateDb, bk(migration + '-wal'));
  const linked = await storage.cleanupBackups({ ids: ['bk:' + migration] });
  assert.equal(linked.freedBytesTotal, 4);
  assert.ok(existsSync(bk(migration + '-wal')));
  assert.ok(existsSync(paths.stateDb));
});

test('cleanup lock spans both groups, batch caps, UI capability handshake and MCP isolation', async t => {
  const { o, paths, storage, router, wt } = await fixture(t);
  mkdirSync(wt('free'));
  const first = storage.cleanupWorktrees({ ids: ['wt:free'] });
  const busy = await router.invoke({ method: 'storage.cleanupBackups', params: { ids: ['bk:install-x'] } });
  assert.equal(busy.code, 'E_CLEANUP_BUSY');
  assert.equal((await first).deleted.length, 1);
  await assert.rejects(storage.cleanupWorktrees({ ids: Array(51).fill('wt:a') }), { code: 'E_CLEANUP_LIMIT' });
  await assert.rejects(storage.cleanupBackups({ ids: Array(101).fill('bk:a') }), { code: 'E_CLEANUP_LIMIT' });
  const daemon = new SubagentsDaemon({ dataDir: paths.root });
  daemon.orchestrator = o;
  const status = await daemon._buildStatusPayload();
  assert.equal(status.storage.worktreesCount, 0);
  const calls = [];
  const store = createRpcStore({ transport: raw => {
    const { id, method } = JSON.parse(raw);
    calls.push(method);
    store.receive(id, method === 'status.get' ? status : { inventory: { worktrees: [] } });
  } });
  t.after(() => store.dispose());
  for (const method of STORAGE_METHODS) {
    assert.equal(SUPPORTED_UI_RPC_METHODS.includes(method), true);
    assert.equal(status.supportedMethods.includes(method), true);
    assert.equal(isMutation(method), method !== 'storage.inventory');
    assert.equal(daemon._isMethodAllowedForRole('mcp', method), false);
    assert.equal(daemon._isMethodAllowedForRole('sidecar-proxy', method), false);
    assert.equal(store.supportsMethod(method), false);
    await assert.rejects(scopeMcpRequest(null, { hostKind: 'antigravity', ownerKey: '' }, 'panel.read', { method }),
      { code: 'host-scope-denied' });
  }
  await assert.rejects(store.loadStorageInventory(), /安全升级/);
  assert.deepEqual(calls, []);
  await store.loadStatus();
  await store.cleanupBackups({ ids: ['bk:install-x'] });
  assert.deepEqual(calls, ['status.get', 'storage.cleanupBackups', 'status.get']);
  assert.deepEqual(store.state.storageInventory, { worktrees: [] });
});

function renderSettings(t, supported = true) {
  const original = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  t.after(() => { globalThis.document = original; });
  const { R, expand, flushEffects } = createMiniReact();
  const { store } = createStore();
  const calls = [];
  const checks = Object.fromEntries(['clashTun', 'aiTz', 'launcher', 'nativeBinary', 'accessibility'].map(k => [k, { ok: true }]));
  const settings = store.state.settings;
  settings.global.permissionCeiling = 'read-only';
  settings.platforms.codex.experimentalAppServer = true;
  settings.platforms.agy.transport = 'acp';
  store.state.status = { buildDrift: true, logPath: '/tmp/test.log', storage: { dbBytes: 100 } };
  Object.assign(store.state.probes['gemini-desktop'], { activeDriver: 'hybrid', checks });
  store.supportsMethod = method => supported || method !== 'storage.cleanupBackups';
  const inventory = {
    scannedAt: Date.now(), totals: { dbBytes: 100, reclaimableBackupsBytes: 1048576 },
    worktrees: ['active', 'isolated', 'dirty', 'pending_review', 'clean', 'orphan'].map(state => ({
      id: 'wt:' + state, dirName: state, state, deletable: !['active', 'isolated'].includes(state),
      bytes: 33, dirtySummary: state === 'dirty' ? { modified: 2, untracked: 1 } : null
    })),
    backups: [{ id: 'bk:install-x', kind: 'install_dir', name: 'install-x', bytes: 3 }]
  };
  store.loadStorageInventory = async params => {
    calls.push(['load', params]);
    return store.state.storageInventory = inventory;
  };
  for (const method of ['cleanupWorktrees', 'cleanupBackups']) store[method] = async params => {
    calls.push([method, params]);
    return { inventory, freedBytesTotal: 33, skipped: [], failed: [{ id: 'id', message: '失败原因' }] };
  };
  const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store });
  const render = () => expand(R.createElement(SettingsView, {}));
  const get = id => findByTestId(render(), 'agysub-' + id);
  const click = id => get(id).props.onClick();
  const flush = async () => { render(); flushEffects(); await Promise.resolve(); };
  return { store, calls, checks, render, get, click, flush };
}

test('shared SettingsView modes, diagnostics, effective live policy, automatic Gemini details and lazy loading', async t => {
  const { checks, render, get, click, flush, calls } = renderSettings(t);
  await flush();
  assert.equal(calls.length, 0);
  const anchors = () => findAll(render(), n => n.props?.id?.startsWith('pref-')).map(n => n.props.id);
  assert.deepEqual(anchors(), ['pref-health', 'pref-storage', 'pref-usage', 'pref-global', 'pref-backends', 'pref-advanced']);
  for (const bk of ['claude', 'codex', 'agy', 'gemini-desktop']) {
    assert.match(textOf(get('health-' + bk)), /上限 只读 · 默认 只读受全局上限限制/);
    assert.ok(get('backend-card-' + bk));
  }
  assert.match(textOf(get('health-codex')), /App Server/);
  assert.match(textOf(get('health-agy')), /ACP/);
  assert.match(textOf(get('health-gemini-desktop')), /混合（Native\+CUA）/);
  assert.equal(get('gemini-checks').props.open, false);
  checks.accessibility.axTrusted = false;
  assert.equal(get('gemini-checks').props.open, true);
  assert.match(textOf(get('gemini-checks')), /4\/5 通过/);
  assert.match(textOf(render()), /复制日志路径/);
  click('settings-mode-config');
  assert.deepEqual(anchors(), ['pref-global', 'pref-backends', 'pref-advanced']);
  findAll(render(), n => n.props?.className === 'asub-diagnostics-hint')[0].props.onClick();
  await flush();
  assert.deepEqual(anchors(), ['pref-health', 'pref-storage']);
  assert.equal(calls.length, 1);
  assert.match(textOf(render()), /2 修改 · 1 未跟踪/);
  await click('storage-refresh');
  assert.deepEqual(calls.at(-1), ['load', { refresh: true }]);
});

test('old daemon disables all storage calls even with partial capabilities', async t => {
  const { click, flush, calls, render, get } = renderSettings(t, false);
  click('settings-mode-diagnostics');
  await flush();
  assert.match(textOf(render()), /当前运行的守护进程尚未支持手动清理，请先完成安全升级/);
  assert.equal(get('storage-refresh'), null);
  assert.deepEqual(calls, []);
});

test('inline single and batch confirmation require explicit dirty consent and exclude locked or review rows', async t => {
  const { click, get, flush, calls, render } = renderSettings(t);
  click('storage-expand');
  await flush();
  const box = name => findAll(get('storage-row-wt:' + name), n => n.type === 'input')[0].props;
  assert.equal(box('active').disabled, true);
  assert.equal(get('storage-delete-wt:isolated').props.disabled, true);
  click('storage-delete-wt:dirty');
  assert.match(textOf(render()), /我确认放弃未合并改动/);
  assert.equal(get('storage-confirm').props.disabled, true);
  await click('storage-confirm');
  assert.equal(calls.length, 1);
  get('storage-force').props.onChange({ target: { checked: true } });
  await click('storage-confirm');
  assert.deepEqual(calls.at(-1), ['cleanupWorktrees', {
    ids: ['wt:dirty'],
    allowDirty: true,
    items: [{ id: 'wt:dirty', force: true }]
  }]);
  assert.match(textOf(render()), /已释放 33 B · 跳过 0 项 · 失败 1 项 · id 失败原因/);
  click('storage-worktrees-safe');
  for (const state of ['dirty', 'pending_review', 'active', 'isolated']) assert.equal(box(state).checked, false);
  for (const state of ['clean', 'orphan']) assert.equal(box(state).checked, true);
  click('storage-worktrees-batch');
  assert.equal(get('storage-force'), null);
  click('storage-cancel');
  box('dirty').onChange({ target: { checked: true } });
  click('storage-worktrees-batch');
  assert.match(textOf(render()), /包含未合并改动，确认强制清理/);
  assert.equal(get('storage-confirm').props.disabled, true);
  get('storage-force').props.onChange({ target: { checked: true } });
  await click('storage-confirm');
  assert.deepEqual(calls.at(-1), ['cleanupWorktrees', {
    ids: ['wt:dirty', 'wt:clean', 'wt:orphan'],
    allowDirty: true,
    items: [
      { id: 'wt:dirty', force: true },
      { id: 'wt:clean', force: false },
      { id: 'wt:orphan', force: false }
    ]
  }]);
  click('storage-delete-bk:install-x');
  assert.equal(get('storage-force'), null);
  await click('storage-confirm');
  assert.deepEqual(calls.at(-1), ['cleanupBackups', { ids: ['bk:install-x'] }]);
});

test('owner HTTP and native CDP via proxy UDS use authenticated UI dispatch, MCP and unauthenticated requests are denied', async t => {
  const { paths, router, o, bk, wt } = await fixture(t);
  const daemon = new SubagentsDaemon({ dataDir: paths.root });
  Object.assign(daemon, { isOwner: true, uiRouter: router, orchestrator: o });
  const uds = async (role, method, params) => {
    let reply;
    await daemon._processUdsMessage({ id: 1, method, params }, {
      isAuthenticated: () => true, getRole: () => role, getPeer: () => ({ hostKind: 'antigravity', ownerKey: '' }),
      socket: { destroyed: false }, sendLine: data => { reply = data; }
    });
    return reply;
  };
  const http = async (method, params, token) => {
    const request = Readable.from([Buffer.from(JSON.stringify({ method, params }))]);
    Object.assign(request, { method: 'POST', url: '/api/rpc', headers: { host: '127.0.0.1', 'x-sidecar-token': token } });
    const response = {};
    await daemon._handleHttp(request, {
      writeHead(status) { response.status = status; }, end(body) { response.body = JSON.parse(body); }
    });
    return response;
  };
  const bridge = new CdpHostBridge({ remote: async (method, params) => {
    assert.equal(method, 'ui.rpc');
    const reply = await uds('sidecar-proxy', method, params);
    assert.ok(reply.ok);
    return reply.result;
  } });
  t.after(() => bridge.stop());
  mkdirSync(bk('install-test'));
  mkdirSync(wt('sample'));
  const method = 'storage.cleanupBackups';
  const params = { ids: ['bk:install-test'] };
  assert.equal((await http(method, params, 'wrong')).status, 401);
  assert.equal((await uds('mcp', method, params)).error.code, 'forbidden-method');
  assert.equal((await uds('sidecar-proxy', method, params)).error.code, 'forbidden-method');
  assert.equal((await uds('sidecar-proxy', 'storage.cleanupWorktrees', { ids: ['wt:sample'], allowDirty: true })).error.code, 'forbidden-method');
  assert.equal((await uds('sidecar-proxy', 'storage.inventory', {})).error.code, 'forbidden-method');
  assert.ok(existsSync(bk('install-test')));
  assert.ok(existsSync(wt('sample')));
  assert.equal((await uds('mcp', 'ui.rpc', { method, params })).error.code, 'forbidden-method');
  assert.equal((await uds('mcp', 'panel.read', { method, params })).error.code, 'host-scope-denied');
  assert.equal((await bridge.invoke({ method: 'storage.inventory' })).backups.length, 1);
  assert.equal((await http(method, params, daemon.uiToken)).body.deleted.length, 1);
  assert.equal((await bridge.invoke({ method: 'storage.cleanupWorktrees', params: { ids: ['wt:sample'] } })).deleted.length, 1);
  assert.equal((await bridge.invoke({ method: 'storage.inventory' })).worktrees.length, 0);
});

test('a new primary protects a formerly orphan sidecar, and orphan Git edits require fresh consent', async t => {
  const { bk, wt, storage } = await fixture(t);
  const name = 'state-20261210023330.db';
  writeFileSync(bk(name + '-wal'), 'wal');
  mkdirSync(wt('nested'));
  git(wt('nested'), 'init', '-q');
  writeFileSync(join(wt('nested'), 'extra'), 'new');
  const inventory = await storage.inventory();
  assert.equal(inventory.backups[0].kind, 'orphan_wal_shm');
  assert.equal(inventory.worktrees[0].state, 'dirty');
  writeFileSync(bk(name), 'daily');
  const result = await storage.cleanupBackups({ ids: ['bk:' + name + '-wal'] });
  assert.equal(result.skipped[0].code, 'E_BACKUP_PROTECTED');
  assert.equal(result.inventory.totals.dailyBackupBytes, 8);
  assert.equal((await storage.cleanupWorktrees({ ids: ['wt:nested'] })).skipped[0].code, 'E_WORKTREE_DIRTY_CONFIRM_REQUIRED');
  assert.ok(existsSync(wt('nested')));
});

test('the final in-lock check blocks an isolation change during Git snapshot verification', async t => {
  const { o, storage, wt, create } = await fixture(t);
  await create('raced', 'merged');
  const compute = o.worktrees.computeSealedTree.bind(o.worktrees);
  t.mock.method(o.worktrees, 'computeSealedTree', async record => {
    const snapshot = await compute(record);
    o._isolateSlot('late-run', 'codex', true, 'raced');
    return snapshot;
  });
  const result = await storage.cleanupWorktrees({ ids: ['wt:raced'] });
  assert.equal(result.skipped[0].code, 'E_WORKTREE_ISOLATED');
  assert.ok(existsSync(wt('raced')));
  assert.equal(o.worktreeOpsInFlight.size, 0);
});

test('status reads previous inventory counters without launching a scan', async t => {
  const { paths, o, router, wt, bk } = await fixture(t);
  const daemon = new SubagentsDaemon({ dataDir: paths.root });
  daemon.orchestrator = o;
  mkdirSync(wt('temp'));
  writeFileSync(join(wt('temp'), 'data'), 'hello');
  writeFileSync(bk('state-20261218012607.db'), 'db');
  writeFileSync(bk('state-20261218012607.db-shm'), 'shm');
  await router.invoke({ method: 'storage.inventory' });
  t.mock.method(o.storage, 'inventory', () => assert.fail('unexpected rescan'));
  const status = await daemon._buildStatusPayload();
  assert.equal(status.storage.worktreesBytes, 5);
  assert.equal(status.storage.worktreesCount, 1);
  assert.equal(status.storage.dailyBackupBytes, 5);
  assert.equal(status.storage.dailyBackupCount, 1);
});

test('SQLite storageWorktrees handles missing sessions isolation, empty path fallback, and duplicate basenames per-row', async t => {
  const { paths, db, wt, create, storage } = await fixture(t);
  await create('iso_only');
  await create('empty_path', 'merged');
  await create('dup_ok', 'merged');
  await create('conflict_a', 'active');
  await create('unrelated', 'merged');
  const raw = new DatabaseSync(paths.stateDb);
  t.after(() => raw.close());
  raw.exec('PRAGMA foreign_keys = OFF;');
  // 1) worktrees row without sessions row + cancel_unconfirmed run -> isolated=1
  raw.prepare("UPDATE runs SET status = 'cancel_unconfirmed' WHERE session_id = 'iso_only'").run();
  raw.prepare("DELETE FROM sessions WHERE session_id = 'iso_only'").run();
  // 2) worktrees.worktree_path = '' falls back to sessions.worktree_path
  raw.prepare("UPDATE worktrees SET worktree_path = '' WHERE session_id = 'empty_path'").run();
  // 3) duplicate basename: archived + active does not crash; two tracked conflict only blocks that dir
  raw.prepare(`INSERT INTO sessions (session_id, backend, permission, start_fingerprint_json, status, title, cwd, effective_cwd, worktree_path, created_at, updated_at)
    VALUES ('dup_archived', 'codex', 'workspace-exec', '{}', 'archived', 'old', '/tmp', '/tmp', ?, 1, 1)`).run(wt('dup_ok'));
  raw.prepare(`INSERT INTO sessions (session_id, backend, permission, start_fingerprint_json, status, title, cwd, effective_cwd, worktree_path, created_at, updated_at)
    VALUES ('conflict_b', 'codex', 'workspace-exec', '{}', 'completed', 'b', '/tmp', '/tmp', ?, 1, 1)`).run(wt('conflict_a'));
  raw.prepare(`INSERT INTO worktrees (session_id, worktree_path, branch_name, source_cwd, repo_common_dir, base_sha, base_mode, status, created_at, updated_at)
    VALUES ('conflict_b', ?, 'b', '/tmp', '/tmp', 'abc', 'head', 'active', 1, 1)`).run(wt('conflict_a'));
  const rows = await db.call('storageWorktrees');
  const isoRow = rows.find(r => r.sid === 'iso_only');
  assert.equal(isoRow.isolated, 1);
  const emptyPathRow = rows.find(r => r.sid === 'empty_path');
  assert.equal(emptyPathRow.path, wt('empty_path'));
  const inv = await storage.inventory({ refresh: true });
  const byName = Object.fromEntries(inv.worktrees.map(w => [w.dirName, w]));
  assert.equal(byName.iso_only.state, 'isolated');
  assert.equal(byName.empty_path.kind, 'tracked');
  assert.equal(byName.dup_ok.kind, 'tracked');
  assert.equal(byName.conflict_a.deletable, false);
  const isoClean = await storage.cleanupWorktrees({ ids: ['wt:iso_only', 'wt:conflict_a', 'wt:unrelated'], allowDirty: true });
  assert.deepEqual(isoClean.skipped.map(s => [s.id, s.code]), [
    ['wt:iso_only', 'E_WORKTREE_ISOLATED'],
    ['wt:conflict_a', 'E_WORKTREE_SCAN']
  ]);
  assert.deepEqual(isoClean.deleted.map(d => d.id), ['wt:unrelated']);
});

test('orphan linked worktree prunes main repo metadata after deletion; bare repo and nested .git require dirty confirm', async t => {
  const { dir, db, repo, wt, create, storage } = await fixture(t);
  await create('archived_wt', 'active');
  await db.call('setSessionArchived', { sessionId: 'archived_wt', archived: true });
  const adminDir = join(repo, '.git', 'worktrees', 'archived_wt');
  assert.ok(existsSync(adminDir));
  const pruned = await storage.cleanupWorktrees({ ids: ['wt:archived_wt'] });
  assert.deepEqual(pruned.deleted.map(d => d.id), ['wt:archived_wt']);
  assert.equal(existsSync(wt('archived_wt')), false);
  assert.equal(existsSync(adminDir), false);
  assert.equal(git(repo, 'worktree', 'list').includes('archived_wt'), false);

  // Nested .git inside non-git dir
  mkdirSync(join(wt('nested_sub'), 'sub'), { recursive: true });
  git(join(wt('nested_sub'), 'sub'), 'init', '-q');
  const nestedRes = await storage.cleanupWorktrees({ ids: ['wt:nested_sub'] });
  assert.equal(nestedRes.skipped[0].code, 'E_WORKTREE_DIRTY_CONFIRM_REQUIRED');
  assert.ok(existsSync(wt('nested_sub')));

  // Bare repo linked worktree with unmerged local commit
  const bare = join(dir, 'bare.git');
  git(dir, 'clone', '--bare', '-q', repo, bare);
  git(bare, 'worktree', 'add', '-q', '-b', 'bare-branch', wt('bare_wt'));
  writeFileSync(join(wt('bare_wt'), 'tracked'), 'bare-edit');
  seedTree(wt('bare_wt'), 'HEAD');
  const bareRes = await storage.cleanupWorktrees({ ids: ['wt:bare_wt'] });
  assert.equal(bareRes.skipped[0].code, 'E_WORKTREE_DIRTY_CONFIRM_REQUIRED');
  assert.ok(existsSync(wt('bare_wt')));
});

test('StorageCleanup isolates busy per instance, preserves receipt on refresh error, and normalizes symlink worktree paths', async t => {
  const a = await fixture(t);
  const b = await fixture(t);
  mkdirSync(a.bk('install-a'));
  mkdirSync(b.bk('install-b'));
  const [ra, rb] = await Promise.all([
    a.storage.cleanupBackups({ ids: ['bk:install-a'] }),
    b.storage.cleanupBackups({ ids: ['bk:install-b'] })
  ]);
  assert.equal(ra.deleted.length, 1);
  assert.equal(rb.deleted.length, 1);

  // Refresh failure after deletion must still preserve deleted receipt
  writeFileSync(a.bk('state-20261210023330.db-wal'), '12345');
  t.mock.method(a.storage, 'inventory', async () => { throw new Error('boom'); });
  const res = await a.storage.cleanupBackups({ ids: ['bk:state-20261210023330.db-wal'] });
  assert.equal(res.ok, true);
  assert.equal(res.deleted.length, 1);
  assert.equal(res.freedBytesTotal, 5);
  assert.equal(res.inventory, null);

  // Symlinked parent directory (e.g. macOS /var -> /private/var) still detects active run stored with realpath
  const realParent = join(b.dir, 'real-parent');
  const linkParent = join(b.dir, 'link-parent');
  mkdirSync(join(realParent, 'worktrees', 'sym_active'), { recursive: true });
  symlinkSync(realParent, linkParent);
  b.o.paths.worktreesDir = join(linkParent, 'worktrees');
  b.o.activeRuns.set('run_sym', { sessionId: 'other_sid', worktreePath: join(realpathSync(realParent), 'worktrees', 'sym_active') });
  const symRes = await b.storage.cleanupWorktrees({ ids: ['wt:sym_active'], allowDirty: true });
  assert.equal(symRes.skipped[0].code, 'E_WORKTREE_ACTIVE');
});

test('UI regressions: null inventory response, double-click reentrancy, reconnect reload, cross-mode jump, clipboard fallback, model edge cases', async t => {
  // 1) diagnostics-model edge cases: invalid permission ceiling & empty storageSegments
  const labels = healthLabels('claude', {
    global: { permissionCeiling: 'legacy-invalid', defaultPermission: 'workspace-exec' },
    platforms: { claude: { permissionCeiling: 'workspace-exec', defaultPermission: 'workspace-exec' } }
  }, null, PERMISSION_OPTIONS);
  assert.ok(!labels.some(l => l.includes('legacy-invalid') || l.includes('受全局上限限制')));
  assert.deepEqual(storageSegments({}).map(([, b]) => fmtBytes(b)), ['待盘点', '待盘点', '待盘点', '待盘点']);
  assert.equal(fmtBytes(storageSegments({ dbBytes: 0, walBytes: 0 })[0][1]), '0 B');

  // 2) rpc-store does not overwrite storageInventory with cleanup response lacking inventory
  const rpcStore = createRpcStore({ transport: raw => {
    const { id, method } = JSON.parse(raw);
    if (method === 'status.get') rpcStore.receive(id, { ok: true, supportedMethods: [...STORAGE_METHODS] });
    else if (method === 'storage.inventory') rpcStore.receive(id, { scannedAt: 1, totals: {}, worktrees: [{ id: 'wt:a' }], backups: [] });
    else rpcStore.receive(id, { ok: true, deleted: [], skipped: [{ id: 'wt:a', code: 'E_WORKTREE_ACTIVE' }], failed: [], freedBytesTotal: 0, inventory: null });
  } });
  t.after(() => rpcStore.dispose());
  await rpcStore.loadStatus();
  await rpcStore.loadStorageInventory();
  await rpcStore.cleanupWorktrees({ ids: ['wt:a'], allowDirty: false });
  assert.deepEqual(rpcStore.state.storageInventory.worktrees, [{ id: 'wt:a' }]);

  // 3) UI component behaviors: double-click guard, null inventory safety, reconnect reload, cross-mode jump, clipboard fallback
  const scrolled = [];
  const originalDoc = globalThis.document;
  const originalNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const { store, click, get, flush, calls, render } = renderSettings(t);
  globalThis.document = {
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel) {
      if (sel === '[data-testid="agysub-backend-card-codex"]') return { scrollIntoView: () => scrolled.push(sel) };
      return null;
    }
  };
  const clipCalls = [];
  store.request = async (method, params) => { clipCalls.push([method, params]); return { ok: true }; };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async () => { throw new Error('NotAllowedError'); } } }
  });
  t.after(() => {
    globalThis.document = originalDoc;
    if (originalNav) Object.defineProperty(globalThis, 'navigator', originalNav);
    else delete globalThis.navigator;
  });

  // Clipboard fallback
  const copyBtn = findAll(render(), n => n.type === 'button' && textOf(n) === '复制日志路径')[0];
  await copyBtn.props.onClick();
  assert.deepEqual(clipCalls, [['clipboard.copy', { text: '/tmp/test.log' }]]);
  assert.match(textOf(render()), /日志路径已复制/);

  // Cross-mode jump from diagnostics -> config waits for commit then scrolls
  click('settings-mode-diagnostics');
  await flush();
  click('health-codex');
  await flush();
  assert.ok(get('backend-card-codex'));
  assert.deepEqual(scrolled, ['[data-testid="agysub-backend-card-codex"]']);

  // Double-click guard + cleanup response without inventory does not crash
  click('settings-mode-diagnostics');
  await flush();
  let cleanupCalls = 0;
  let releaseCleanup;
  store.cleanupWorktrees = async () => {
    cleanupCalls++;
    await new Promise(r => { releaseCleanup = r; });
    return { ok: true, deleted: [], skipped: [{ id: 'wt:clean', code: 'E_CLEANUP_BUSY', message: '忙碌' }], failed: [], freedBytesTotal: 0, inventory: null };
  };
  click('storage-delete-wt:clean');
  const confirmBtn = get('storage-confirm');
  const p1 = confirmBtn.props.onClick();
  const p2 = confirmBtn.props.onClick();
  releaseCleanup();
  await Promise.all([p1, p2]);
  assert.equal(cleanupCalls, 1);
  assert.match(textOf(render()), /wt:clean 忙碌/);

  // Reconnect clearing storageInventory resets selection and triggers reload once
  const cleanBox = findAll(get('storage-row-wt:clean'), n => n.type === 'input')[0];
  cleanBox.props.onChange({ target: { checked: true } });
  assert.equal(findAll(get('storage-row-wt:clean'), n => n.type === 'input')[0].props.checked, true);
  const loadsBefore = calls.filter(c => c[0] === 'load').length;
  store.state.storageInventory = null;
  await flush();
  assert.equal(calls.filter(c => c[0] === 'load').length, loadsBefore + 1);
  assert.equal(findAll(get('storage-row-wt:clean'), n => n.type === 'input')[0].props.checked, false);
});

test('diagnostics dot ignores direct-api placeholder, shows once on real warning, dismisses on click, reappears on new warning', async t => {
  const { store, click, get, flush } = renderSettings(t);
  store.state.status = { buildDrift: false, logPath: '/tmp/test.log', storage: { dbBytes: 100 } };
  store.state.probes['direct-api'] = { available: false, disabled: true, implemented: false };
  await flush();
  assert.equal(get('diagnostics-dot'), null);
  assert.equal(textOf(get('settings-mode-diagnostics')), '诊断与清理');

  // Real warning appears -> dot shown initially on 'all' mode
  store.state.status = { buildDrift: true, logPath: '/tmp/test.log', storage: { dbBytes: 100 } };
  await flush();
  assert.ok(get('diagnostics-dot'));

  // Clicking diagnostics tab dismisses the dot immediately and keeps it hidden when switching back
  click('settings-mode-diagnostics');
  await flush();
  assert.equal(get('diagnostics-dot'), null);
  click('settings-mode-all');
  await flush();
  assert.equal(get('diagnostics-dot'), null);

  // A new distinct warning makes the dot appear again until clicked
  store.state.status = { buildDrift: true, backendHealth: { codex: { state: 'cooldown', resetLabel: '稍后' } }, logPath: '/tmp/test.log' };
  await flush();
  assert.ok(get('diagnostics-dot'));
  click('settings-mode-diagnostics');
  await flush();
  assert.equal(get('diagnostics-dot'), null);
});
