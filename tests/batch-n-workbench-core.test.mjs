import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test from 'node:test';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { createHostNativeSubagents } from '../src/core/host-native-subagents.mjs';
import { scopeMcpRequest, scopePanel } from '../src/core/host-scope.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { collectRecentWorkspaces } from '../src/core/recent-workspaces.mjs';
import { isMutation, UiRpcRouter } from '../src/core/ui-router.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';

function temporaryDirectory(context) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-n1-')));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function fixture(context) {
  const cwd = temporaryDirectory(context);
  const paths = getDataPaths(cwd);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir,
    workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  const settingsStore = new SettingsStore(paths.settingsJson);
  const codex = {
    async execute(request) {
      await request.onBackendSessionId(`backend_${request.sessionId}`);
      return { status: 'completed', finalText: 'done' };
    }
  };
  const wakeupManager = {
    setDb() {},
    isPushCapable: () => true,
    resolveVerifiedOwner: context.mock.fn(() => ({ verified: true, conversationId: 'native-claim' })),
    armBatch: context.mock.fn(() => ({ wakeArmed: false })),
    onRunTerminal: async () => {}
  };
  const orchestrator = new Orchestrator({
    db, eventBus: new EventBus(db), settingsStore, paths, wakeupManager, backends: { codex }
  });
  const hostNativeSubagents = createHostNativeSubagents({ homeDir: cwd, paths });
  const router = new UiRpcRouter({ orchestrator, settingsStore, hostNativeSubagents });
  context.after(async () => {
    hostNativeSubagents.close();
    await orchestrator.shutdown();
    await db.close();
  });
  await db.start();
  const invoke = (method, params) => router.invoke({ method, params });
  async function run(params, method = 'runs.start') {
    const reply = await invoke(method, { cwd, prompt: 'test', backend: 'codex', permission: 'read-only', ...params });
    assert.ok(reply.runId, JSON.stringify(reply));
    await orchestrator.runPromises.get(reply.runId);
    return reply;
  }
  return { cwd, paths, db, orchestrator, hostNativeSubagents, wakeupManager, invoke, run };
}

test('runs.start maps the four UI hosts, strips raw ownership and rejects invalid new hosts', async () => {
  const router = new UiRpcRouter({ orchestrator: { run: params => params } });
  const start = params => router.invoke({ method: 'runs.start', params });
  for (const hostKind of ['workbench', 'antigravity', 'claude', 'codex']) {
    const request = await start({ hostKind, ownerKey: 'forged', conversationId: 'current', noNativeWake: false });
    const native = hostKind === 'antigravity';
    assert.equal(request.ownerKey, native ? '' : hostKind);
    assert.equal(request.conversationId, native ? 'current' : '');
    if (!native) assert.equal(request.noNativeWake, true);
    assert.equal(request.notifyOnComplete, false);
    assert.equal(request.waitMs, 0);
  }
  assert.equal((await start({ hostKind: 'antigravity' })).conversationId, '');
  for (const hostKind of ['agy', 'unknown', '', null, 1]) {
    assert.equal((await start({ hostKind, sessionId: '  ' })).code, 'invalid-host-kind');
  }
  assert.equal((await start({ ownerKey: 'workbench' })).ownerKey, undefined);
  assert.equal((await start({ conversationId: 'legacy' })).conversationId, 'legacy');
});

test('UI resume and fork strip ownership and override native wake requests', async () => {
  const router = new UiRpcRouter({ orchestrator: { run: params => params, fork: params => params } });
  const params = { sessionId: 'old', prompt: 'next', hostKind: 'invalid', ownerKey: 'codex',
    conversationId: 'other', noNativeWake: false, notifyOnComplete: true };
  const expected = { sessionId: 'old', prompt: 'next', noNativeWake: true, notifyOnComplete: false };
  assert.deepEqual(await router.invoke({ method: 'runs.start', params }), { ...expected, waitMs: 0 });
  assert.deepEqual(await router.invoke({ method: 'runs.fork', params }), expected);
});

test('Antigravity UI follow-ups inherit the conversation without consuming a native claim', async context => {
  const { db, run, wakeupManager } = await fixture(context);
  const parent = await run({ hostKind: 'antigravity', conversationId: 'original', noNativeWake: true });
  const spoof = { sessionId: parent.sessionId, hostKind: 'workbench', ownerKey: 'codex',
    conversationId: 'other', noNativeWake: false };
  for (const method of ['runs.start', 'runs.fork']) {
    const { sessionId } = await run(spoof, method);
    const session = await db.call('getSession', { sessionId });
    assert.equal(session.hostKind, 'antigravity');
    assert.equal(session.conversationId, 'original');
  }
  assert.equal(wakeupManager.resolveVerifiedOwner.mock.callCount(), 0);
  assert.equal(wakeupManager.armBatch.mock.callCount(), 0);
});

test('workbench start, resume and fork use stored ownership and never claim or arm a native wake', async context => {
  const { cwd, db, orchestrator, wakeupManager, run, invoke } = await fixture(context);
  const first = await run({ hostKind: 'workbench', conversationId: 'other', ownerKey: 'claude', idempotencyKey: 'retry' });
  const spoof = { sessionId: first.sessionId, hostKind: 'antigravity', ownerKey: '', conversationId: 'other' };
  const resumed = await run(spoof);
  assert.equal(resumed.sessionId, first.sessionId);
  const fork = await run(spoof, 'runs.fork');
  assert.notEqual(first.sessionId, fork.sessionId);
  const direct = await orchestrator.run({ cwd, backend: 'codex', prompt: 'direct', ownerKey: 'workbench', conversationId: 'other' });
  await orchestrator.runPromises.get(direct.runId);
  for (const reply of [first, resumed, fork, direct]) {
    const session = await db.call('getSession', { sessionId: reply.sessionId });
    assert.equal(session.hostKind, 'workbench');
    assert.equal(session.conversationId, '');
    assert.equal(reply.wakeArmed, false);
  }
  assert.equal(wakeupManager.resolveVerifiedOwner.mock.callCount(), 0);
  assert.equal(wakeupManager.armBatch.mock.callCount(), 0);
  const retry = await invoke('runs.start', { cwd, backend: 'codex', prompt: 'test', permission: 'read-only',
    hostKind: 'antigravity', idempotencyKey: 'retry' });
  assert.equal(retry.code, 'idempotency-conflict');
});

test('workbench list and overview exclude other hosts and host-native rows; Antigravity archives stay scoped', async context => {
  const { db, paths, hostNativeSubagents, invoke, run } = await fixture(context);
  const bench = await run({ hostKind: 'workbench' });
  const current = await run({ hostKind: 'antigravity', conversationId: 'current', noNativeWake: true });
  await run({ hostKind: 'antigravity', noNativeWake: true });
  await run({ hostKind: 'claude' });
  await run({ hostKind: 'codex' });
  await run({ sessionId: current.sessionId, hostKind: 'workbench', ownerKey: 'codex', conversationId: 'changed' });
  const original = await db.call('getSession', { sessionId: current.sessionId });
  assert.equal(original.hostKind, 'antigravity');
  assert.equal(original.conversationId, 'current');
  assert.deepEqual(hostNativeSubagents.list({ ownerKey: 'workbench' }).sessions, []);
  for (const overview of [false, true]) {
    const page = await invoke('sessions.list', { hostKind: 'workbench', overview });
    assert.deepEqual(page.sessions.map(row => row.sessionId), [bench.sessionId]);
  }
  const preview = await invoke('sessions.previewArchive', { unattributedOnly: true });
  assert.equal(preview.eligibleCount, 1);
  assert.equal((await invoke('sessions.clearFinished', { unattributedOnly: true, expectedDigest: preview.digest })).clearedCount, 1);
  const raw = new DatabaseSync(paths.stateDb);
  try {
    raw.prepare('UPDATE sessions SET conversation_id = ? WHERE session_id = ?').run('current', bench.sessionId);
  } finally { raw.close(); }
  const result = await invoke('sessions.clearFinished', { conversationId: 'current' });
  assert.deepEqual(result.clearedSessionIds, [current.sessionId]);
  assert.equal((await db.call('getSession', { sessionId: bench.sessionId })).status, 'idle');
});

test('archive preview and confirmation bind the host even when eligible sets are identical', async context => {
  const { invoke } = await fixture(context);
  const preview = hostKind => invoke('sessions.previewArchive', { hostKind });
  const bench = await preview('workbench');
  assert.equal(bench.eligibleCount, 0);
  const claude = await preview('claude');
  assert.equal(claude.eligibleCount, 0);
  assert.notEqual(bench.digest, claude.digest);
  const changed = await invoke('sessions.clearFinished', { hostKind: 'claude', expectedDigest: bench.digest });
  assert.equal(changed.code, 'archive-set-changed');
  for (const method of ['sessions.previewArchive', 'sessions.clearFinished']) {
    assert.equal((await invoke(method, { hostKind: 'unknown' })).code, 'invalid-host-kind');
  }
});

test('UI archive scopes workbench, Antigravity, Claude and Codex independently; DB retains global clear', async context => {
  const { db, invoke, run } = await fixture(context);
  const bench = await run({ hostKind: 'workbench' });
  const native = await run({ hostKind: 'antigravity', noNativeWake: true });
  const current = await run({ hostKind: 'antigravity', conversationId: 'current', noNativeWake: true });
  const claude = await run({ hostKind: 'claude' });
  const codex = await run({ hostKind: 'codex' });
  const status = async ({ sessionId }) => (await db.call('getSession', { sessionId })).status;
  const preview = params => invoke('sessions.previewArchive', params);
  const clear = params => invoke('sessions.clearFinished', params);
  assert.equal((await db.call('clearFinishedSessions', { preview: true })).eligibleCount, 5);
  assert.equal((await preview({ hostKind: 'workbench', conversationId: 'current' })).eligibleCount, 0);
  assert.equal((await preview({ hostKind: 'workbench', unattributedOnly: true })).eligibleCount, 0);
  const agy = await preview({ hostKind: 'antigravity', ownerKey: 'workbench' });
  assert.equal(agy.eligibleCount, 2);
  assert.deepEqual(await preview({}), agy);
  assert.deepEqual((await clear({ expectedDigest: agy.digest })).clearedSessionIds.sort(),
    [native.sessionId, current.sessionId].sort());
  assert.equal(await status(bench), 'idle');
  const scope = { hostKind: 'workbench', ownerKey: 'claude' };
  const workbench = await preview(scope);
  assert.equal(workbench.eligibleCount, 1);
  assert.deepEqual((await clear({ ...scope, expectedDigest: workbench.digest })).clearedSessionIds, [bench.sessionId]);
  assert.equal(await status(bench), 'archived');
  assert.equal(await status(claude), 'idle');
  assert.equal(await status(codex), 'idle');
  assert.deepEqual((await clear({ hostKind: 'claude' })).clearedSessionIds, [claude.sessionId]);
  assert.deepEqual((await clear({ hostKind: 'codex' })).clearedSessionIds, [codex.sessionId]);
});

test('MCP and panel scope isolate workbench sessions, runs and recent directories from every external host', async context => {
  const { db, run } = await fixture(context);
  const { sessionId, runId } = await run({ hostKind: 'workbench' });
  const denied = { code: 'host-scope-denied' };
  for (const hostKind of ['antigravity', 'claude', 'codex']) {
    const peer = { hostKind, ownerKey: hostKind === 'antigravity' ? '' : hostKind };
    const mcp = (method, args) => scopeMcpRequest(db, peer, method, args, 'connection');
    const panel = (method, params) => scopePanel(db, peer, { method, params });
    const forged = { ownerKey: 'workbench', hostKind: 'workbench' };
    for (const filters of [await mcp('subagent_list', forged), (await panel('sessions.list', forged)).params]) {
      assert.equal(filters.ownerKey, peer.ownerKey);
      assert.deepEqual((await db.call('listSessions', filters)).sessions, []);
    }
    for (const method of ['subagent_run', 'subagent_fork', 'subagent_read', 'subagent_abort', 'subagent_wait']) {
      await assert.rejects(mcp(method, { ...forged, sessionId, runId, runIds: [runId] }), denied);
    }
    for (const method of ['sessions.detail', 'runs.queue.get', 'worktree.inspect', 'runs.events', 'runs.prompt', 'runs.start']) {
      await assert.rejects(panel(method, { sessionId, runId }), denied);
    }
    if (hostKind === 'antigravity') await assert.rejects(mcp('panel.read', { method: 'workspaces.recent' }), denied);
    else {
      const recent = await mcp('panel.read', { method: 'workspaces.recent', params: forged });
      assert.equal(recent.params.ownerKey, peer.ownerKey);
      assert.deepEqual((await db.call('listSessions', recent.params)).sessions, []);
    }
    await assert.rejects(scopePanel(db, { hostKind, ownerKey: 'workbench' }, { method: 'sessions.list' }), denied);
  }
});

test('recent workspaces resolve real linked checkouts, skip deleted and temporary paths, deduplicate and label', async context => {
  const root = temporaryDirectory(context);
  const main = join(root, 'Downloads', 'repo');
  const other = join(root, 'Projects', 'repo');
  const linked = join(root, 'linked checkout');
  const alias = join(root, 'alias');
  const pluginWorktreeRoot = join(root, 'plugin', 'worktrees');
  const broken = join(root, 'broken');
  const hidden = join(root, '.worktrees', 'old');
  const deleted = join(root, 'deleted');
  for (const dir of [main, other, hidden, broken, deleted, join(pluginWorktreeRoot, 'old')]) mkdirSync(dir, { recursive: true });
  rmSync(deleted, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', main, ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--no-gpg-sign', '--allow-empty', '-qm', 'initial');
  git('worktree', 'add', '--detach', linked, 'HEAD');
  symlinkSync(other, alias, 'dir');
  writeFileSync(join(broken, '.git'), 'gitdir: ../missing/.git/worktrees/old\n');
  const candidates = ['', 'relative', deleted, hidden, broken, join(pluginWorktreeRoot, 'old'), join(linked, '.git'),
    linked, alias, main, other].map((cwd, index) => ({ cwd, updatedAt: 100 - index }));
  assert.deepEqual(await collectRecentWorkspaces(candidates.reverse(), { pluginWorktreeRoot }), { workspaces: [
    { path: main, label: 'Downloads/repo', isGit: true },
    { path: other, label: 'Projects/repo', isGit: false }
  ] });
});

test('recent workspaces follow relative gitdir and commondir only for a matching worktree backlink', async context => {
  const root = temporaryDirectory(context);
  const main = join(root, 'main');
  const common = join(main, '.git');
  const gitDir = join(root, 'metadata', 'worktrees', 'checkout');
  const linked = join(root, 'linked');
  const forged = join(root, 'forged');
  for (const dir of [common, gitDir, linked, forged]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(gitDir, 'commondir'), `${relative(gitDir, common)}\n`);
  const marker = join(linked, '.git');
  const backlink = join(gitDir, 'gitdir');
  writeFileSync(marker, `gitdir: ${relative(linked, gitDir)}\r\ngitdir: ../ignored\n`);
  writeFileSync(join(forged, '.git'), `gitdir: ${gitDir}\n`);
  const recent = cwd => collectRecentWorkspaces([{ cwd }]);
  assert.deepEqual(await recent(linked), { workspaces: [] });
  writeFileSync(backlink, `${relative(gitDir, marker)}\n`);
  assert.deepEqual(await recent(linked), { workspaces: [{ path: main, label: 'main', isGit: true }] });
  assert.deepEqual(await recent(forged), { workspaces: [] });
  writeFileSync(marker, `invalid\ngitdir: ${gitDir}\n`);
  assert.deepEqual(await recent(linked), { workspaces: [] });
  writeFileSync(marker, `gitdir: \ngitdir: ${gitDir}\n`);
  assert.deepEqual(await recent(linked), { workspaces: [] });
});

test('recent workspaces support .git symlinks and conventional worktrees without commondir', async context => {
  const root = temporaryDirectory(context);
  const main = join(root, 'main');
  const gitDir = join(main, '.git', 'worktrees', 'checkout');
  const linked = join(root, 'checkout');
  const symlinked = join(root, 'symlinked');
  for (const dir of [gitDir, linked, symlinked]) mkdirSync(dir, { recursive: true });
  symlinkSync(join(main, '.git'), join(symlinked, '.git'), 'dir');
  writeFileSync(join(linked, '.git'), `gitdir: ${relative(linked, gitDir)}\n`);
  writeFileSync(join(gitDir, 'gitdir'), `${join(linked, '.git')}\n`);
  assert.deepEqual(await collectRecentWorkspaces([{ cwd: linked }, { cwd: symlinked }]), { workspaces: [
    { path: main, label: 'main', isGit: true },
    { path: symlinked, label: 'symlinked', isGit: true }
  ] });
});

test('recent workspace probes run concurrently in groups of at most eight and preserve recency', async context => {
  const root = temporaryDirectory(context);
  const candidates = Array.from({ length: 80 }, (_, index) => ({ cwd: join(root, String(index)), updatedAt: index }));
  for (const { cwd } of candidates.slice(0, 3)) mkdirSync(cwd);
  const realpath = fsPromises.realpath;
  let active = 0;
  let peak = 0;
  const probe = context.mock.method(fsPromises, 'realpath', async cwd => {
    active++;
    peak = Math.max(peak, active);
    try {
      return await realpath(cwd);
    } finally {
      active--;
    }
  });
  syncBuiltinESMExports();
  try {
    const { workspaces } = await collectRecentWorkspaces(candidates);
    assert.deepEqual(workspaces.map(row => row.label), ['2', '1', '0']);
    assert.equal(probe.mock.callCount(), 80);
    assert.ok(peak > 1 && peak <= 8, `peak concurrency: ${peak}`);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

test('workspaces.recent is read-only, caps results and forwards to the owner with server-side candidate filters', async context => {
  const root = temporaryDirectory(context);
  const sessions = Array.from({ length: 15 }, (_, index) => {
    const cwd = join(root, String(index));
    mkdirSync(cwd);
    return { cwd, updatedAt: 100 - index };
  });
  const orchestrator = { list: async params => {
    assert.deepEqual(params, { excludeArchived: true, limit: 80 });
    return { sessions };
  } };
  const owner = new UiRpcRouter({ orchestrator });
  const daemon = new SubagentsDaemon({ dataDir: root, homeDir: root, enableCdpBridge: false });
  daemon.isOwner = true;
  daemon.uiRouter = owner;
  const standby = new UiRpcRouter({ remote: async (method, params) => {
    let reply;
    await daemon._processUdsMessage({ id: 1, method, params }, {
      isAuthenticated: () => true, getRole: () => 'sidecar-proxy', socket: { destroyed: false },
      sendLine: value => { reply = value; }
    });
    assert.equal(reply.ok, true);
    return reply.result;
  } });
  const method = 'workspaces.recent';
  assert.equal(isMutation(method), false);
  assert.equal((await owner.invoke({ method })).workspaces.length, 6);
  assert.equal((await standby.invoke({ method, params: { limit: 100, pluginWorktreeRoot: root } })).workspaces.length, 12);
  const request = Readable.from([Buffer.from(JSON.stringify({ method, params: { limit: 1 } }))]);
  Object.assign(request, { method: 'POST', url: '/api/rpc', headers: { host: '127.0.0.1', 'x-sidecar-token': daemon.uiToken } });
  let body;
  await daemon._handleHttp(request, {
    writeHead(status) { assert.equal(status, 200); }, end(data) { body = JSON.parse(data); }
  });
  assert.deepEqual(body, { workspaces: [{ path: sessions[0].cwd, label: '0', isGit: false }] });
});

test('C9 trial persists workbench ownership with no native wake',async context=>{
  const {startTrialRun}=await import('../src/core/onboarding.mjs');
  const {cwd,db,orchestrator,wakeupManager}=await fixture(context);
  orchestrator.backends.codex.probe=async()=>({available:true});
  const {sessionId,runId}=await startTrialRun({orchestrator,dataDir:cwd,settingsStore:orchestrator.settingsStore,
    checkLoginsFn:async()=>({codex:{loggedIn:true}})});
  await orchestrator.runPromises.get(runId);
  const session=await db.call('getSession',{sessionId});
  assert.equal(session.hostKind,'workbench');
  assert.equal(session.conversationId,'');
  assert.equal(wakeupManager.armBatch.mock.callCount(),0);
  assert.equal(wakeupManager.resolveVerifiedOwner.mock.callCount(),0);
});
