import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { dispatchWorktreeOperation } from '../src/core/orchestrator-worktree.mjs';
import { DbClient } from '../src/db/client.mjs';
import { createMcpProxyServer } from '../src/mcp/server.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const read = (dir, file) => readFileSync(join(dir, file), 'utf8');
const write = (dir, file, data) => writeFileSync(join(dir, file), data);

async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wave-b-')));
  const repo = join(root, 'source');
  const daemon = new SubagentsDaemon({ dataDir: join(root, 'data'), allowTestPeers: true });
  const { paths } = daemon;
  const db = daemon.db = new DbClient({ dbPath: paths.stateDb });
  const eventBus = daemon.eventBus = new EventBus(db);
  const settingsStore = daemon.settingsStore = { get: createDefaultSettings };
  const orch = daemon.orchestrator = new Orchestrator({ db, paths, eventBus, settingsStore });
  t.after(async () => {
    await orch.shutdown();
    await db.close();
    rmSync(root, { recursive: true, force: true });
  });
  await db.start();
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Wave B');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  write(repo, 'file', 'original\n');
  write(repo, '.gitignore', 'ignored\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');

  async function seed(sessionId, ownerKey = '', worktree) {
    worktree ??= await orch.worktrees.createWorktree({ sessionId, sourceCwd: repo, backend: 'codex', worktreeBase: 'head' });
    const runId = 'run_' + sessionId, permission = 'workspace-exec';
    await db.call('acceptRun', {
      session: { backend: 'codex', sessionId, ownerKey, cwd: repo, effectiveCwd: worktree.worktreePath,
        permission, worktreePath: worktree.worktreePath },
      run: { runId, status: 'running', permission }, worktree, isResume: false
    });
    await db.call('finalizeRun', { runId, sessionId, status: 'completed', finalText: 'done' });
    return worktree.worktreePath;
  }
  const get = sessionId => db.call('getSession', { sessionId });
  const op = (operation, sessionId, args) => dispatchWorktreeOperation(orch, { operation, sessionId, ...args });
  return { repo, paths, db, daemon, orch, seed, get, op };
}

async function connect(t, daemon) {
  const server = createMcpProxyServer({ async call(method, params) {
    let reply;
    await daemon._processUdsMessage({ id: 1, method, params }, {
      isAuthenticated: () => true, getRole: () => 'mcp', connectionId: 'wave-b',
      getPeer: () => ({ hostKind: 'antigravity', ownerKey: '' }), socket: {},
      activeWaitIds: new Set(), cancelledWaitIds: new Set(), sendLine: msg => { reply = msg; }
    });
    if (!reply.ok) throw Object.assign(new Error(reply.error.message), reply.error);
    return reply.result;
  } });
  const client = new Client({ name: 'wave-b', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  return (name, args) => client.callTool({ name, arguments: args });
}

for (const protection of ['staged', 'ignored', 'locked']) {
  test('MCP keeps a successful apply when cleanup is blocked by ' + protection, async t => {
    const { daemon, orch, repo, seed, get } = await fixture(t);
    const sessionId = 'guarded';
    const wt = await seed(sessionId);
    if (protection === 'staged') {
      write(wt, 'file', 'staged only\n');
      git(wt, 'add', 'file');
    }
    if (protection === 'ignored') write(wt, 'ignored', 'private');
    if (protection === 'locked') git(repo, 'worktree', 'lock', wt);
    write(wt, 'file', 'applied\n');
    const review = await orch.inspectWorktree({ sessionId });
    assert.equal(review.hasUniqueStagedChanges, protection === 'staged');
    assert.equal(review.ignoredFileCount, Number(protection === 'ignored'));
    const cleanup = t.mock.method(orch, 'cleanupWorktree');
    const call = await connect(t, daemon);
    const reply = await call('subagent_run', { operation: 'worktree_apply', sessionId, cleanupAfter: true });
    assert.ok(!reply.isError, reply.content[0].text);
    const res = reply.structuredContent;
    assert.deepEqual([res.operation, res.ok, res.outcome, res.cleaned, res.cleanup.ok],
      ['worktree_apply', true, 'applied', false, false]);
    assert.ok(res.cleanup.errorCode);
    assert.match(res.cleanup.error, /SUBAGENT_OUTPUT_BEGIN/);
    assert.deepEqual(cleanup.mock.calls[0].arguments[0], {
      sessionId, force: false, expectedSnapshotHash: review.snapshotHash, expectedCleanupHash: review.cleanupHash
    });
    assert.equal(read(repo, 'file'), 'applied\n');
    assert.equal((await get(sessionId)).worktree.status, 'applied');
    assert.ok(existsSync(wt));
    if (protection === 'staged') {
      assert.equal(res.cleanup.errorCode, 'worktree-unmerged-changes');
      assert.equal(git(wt, 'show', ':file'), 'staged only');
    } else if (protection === 'ignored') {
      assert.equal(res.cleanup.errorCode, 'worktree-ignored-files');
      assert.equal(read(wt, 'ignored'), 'private');
    } else {
      git(repo, 'worktree', 'unlock', wt);
      assert.equal((await call('subagent_run', { operation: 'worktree_cleanup', sessionId })).structuredContent.cleaned, true);
    }
  });
}

test('cleanupAfter is bound to the reviewed ignored-file set even when the Git snapshot is unchanged', async t => {
  const { seed, orch, op, repo } = await fixture(t);
  const wt = await seed('race');
  write(wt, 'file', 'patch\n');
  const apply = orch.applyWorktree.bind(orch);
  t.mock.method(orch, 'applyWorktree', async args => {
    const result = await apply(args);
    write(wt, 'ignored', 'after review');
    return result;
  });
  const result = await op('worktree_apply', 'race', { cleanupAfter: true });
  assert.equal(result.ok, true);
  assert.equal(result.cleaned, false);
  assert.equal(result.cleanup.errorCode, 'snapshot-hash-mismatch');
  assert.equal(read(repo, 'file'), 'patch\n');
  assert.equal(read(wt, 'ignored'), 'after review');
});

test('MCP binds the reviewed target ref and HEAD, including an echoed diff envelope', async t => {
  const { daemon, repo, seed } = await fixture(t);
  const wt = await seed('bind');
  write(wt, 'file', 'patch\n');
  const call = await connect(t, daemon);
  const review = (await call('subagent_read', { section: 'diff', runId: 'run_bind' })).structuredContent;
  const args = { operation: 'worktree_apply', sessionId: 'bind', expectedSnapshotHash: review.snapshotHash,
    expectedTargetRef: review.targetRef, expectedTargetHead: review.targetHead, cleanupAfter: true };
  git(repo, 'switch', '-qc', 'elsewhere');
  const drift = async () => {
    const reply = await call('subagent_run', args);
    assert.equal(reply.isError, true);
    assert.equal(JSON.parse(reply.content[0].text).code, 'target-head-drifted');
    assert.equal(read(repo, 'file'), 'original\n');
  };
  await drift();
  git(repo, 'switch', '-q', 'main');
  git(repo, 'commit', '--allow-empty', '-qm', 'advance');
  await drift();
  args.expectedTargetHead = git(repo, 'rev-parse', 'HEAD');
  const reply = await call('subagent_run', args);
  assert.equal(reply.structuredContent?.cleaned, true, reply.content[0].text);
  assert.equal(read(repo, 'file'), 'patch\n');
});

test('blind cleanup returns the current hash, rejects stale consent and accepts a reviewed discard', async t => {
  const { daemon, seed, orch } = await fixture(t);
  const wt = await seed('discard');
  write(wt, 'file', 'local\n');
  const call = await connect(t, daemon);
  const cleanup = args => call('subagent_run', { operation: 'worktree_cleanup', sessionId: 'discard', ...args });
  const denied = JSON.parse((await cleanup({ force: true })).content[0].text);
  const review = await orch.read({ section: 'diff', runId: 'run_discard' });
  const inspected1 = await orch.inspectWorktree({ sessionId: 'discard' });
  assert.equal(denied.code, 'snapshot-hash-required');
  assert.ok(denied.error.includes(review.snapshotHash));
  const missingCleanup = await cleanup({ force: true, expectedSnapshotHash: review.snapshotHash });
  assert.equal(JSON.parse(missingCleanup.content[0].text).code, 'cleanup-hash-required');
  write(wt, 'file', 'changed again\n');
  const stale = await cleanup({ force: true, expectedSnapshotHash: review.snapshotHash, expectedCleanupHash: inspected1.cleanupHash });
  assert.equal(JSON.parse(stale.content[0].text).code, 'snapshot-hash-mismatch');
  assert.equal(read(wt, 'file'), 'changed again\n');
  const { snapshotHash, cleanupHash } = await orch.inspectWorktree({ sessionId: 'discard' });
  assert.equal((await cleanup({ force: true, expectedSnapshotHash: snapshotHash, expectedCleanupHash: cleanupHash })).structuredContent.cleaned, true);
  assert.equal(existsSync(wt), false);
});

test('fresh changes after apply and ignored-only worktrees require explicit review', async t => {
  const { seed, op } = await fixture(t);
  const wt = await seed('late');
  write(wt, 'file', 'apply\n');
  await op('worktree_apply', 'late');
  write(wt, 'file', 'after apply\n');
  await assert.rejects(op('worktree_cleanup', 'late'), { code: 'snapshot-hash-required' });
  const ignored = await seed('ignoredonly');
  write(ignored, 'ignored', 'private');
  await assert.rejects(op('worktree_cleanup', 'ignoredonly'), { code: 'snapshot-hash-required' });
  assert.equal(read(ignored, 'ignored'), 'private');
});

function pinRefs(repo, branchName) {
  const [prefix, id] = branchName.split('/');
  const refs = [`refs/${prefix}-init/${id}`, `refs/${prefix}-sealed/${id}`];
  for (const ref of refs) git(repo, 'update-ref', ref, 'HEAD');
  refs.push('refs/heads/' + branchName);
  return () => assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', ...refs), '');
}

test('manual retry and startup reconcile missing worktrees, skipping busy and reappeared checkouts', async t => {
  const { repo, seed, orch, op, get } = await fixture(t);
  const removed = {};
  for (const id of ['manual', 'startup', 'busy']) {
    const wt = await seed(id);
    removed[id] = pinRefs(repo, (await get(id)).worktree.branch_name);
    rmSync(wt, { recursive: true });
  }
  const calls = t.mock.method(orch, 'cleanupWorktree');
  assert.equal((await op('worktree_cleanup', 'manual')).cleaned, true);
  assert.equal(calls.mock.calls[0].arguments[0].allowMissingOnly, true);
  removed.manual();
  const existing = await seed('existing');
  orch.startingSessionRuns.add('busy');
  await orch.reconcileOrphans();
  assert.equal((await get('startup')).worktree.status, 'cleaned');
  removed.startup();
  assert.equal((await get('busy')).worktree.status, 'active');
  assert.equal(calls.mock.calls.length, 2);
  assert.equal(calls.mock.calls[1].arguments[0].allowMissingOnly, true);
  await assert.rejects(orch.cleanupWorktree({ sessionId: 'existing', allowMissingOnly: true }), { code: 'worktree-reappeared' });
  assert.ok(existsSync(existing));
});

test('archive blocks unmerged or ignored data and holds its reservation through safe removal', async t => {
  const { orch, seed, get } = await fixture(t);
  const sessionId = 'archive';
  const wt = await seed(sessionId);
  const archive = () => orch.archiveSession({ sessionId, archived: true });
  for (const file of ['extra', 'ignored']) {
    write(wt, file, 'local');
    await assert.rejects(archive(), { code: 'worktree-active' });
    assert.equal((await get(sessionId)).status, 'idle');
    assert.equal(read(wt, file), 'local');
    rmSync(join(wt, file));
  }
  const cleanup = orch.worktrees.cleanupWorktree.bind(orch.worktrees);
  t.mock.method(orch.worktrees, 'cleanupWorktree', (row, opts) => {
    assert.equal(opts.force, false);
    assert.ok(orch.startingSessionRuns.has(sessionId));
    return cleanup(row, opts);
  });
  assert.equal((await archive()).status, 'archived');
  assert.equal((await get(sessionId)).worktree.status, 'cleaned');
  assert.equal(existsSync(wt), false);
  assert.ok(!orch.startingSessionRuns.has(sessionId));
});

test('storage removes orphan branch and both pins in its verified repo and preserves unrelated refs', async t => {
  const { seed, repo, get, db, orch } = await fixture(t);
  const sessionId = 'orphan';
  const wt = await seed(sessionId);
  const checkRefs = pinRefs(repo, (await get(sessionId)).worktree.branch_name);
  git(repo, 'branch', 'agysub/other');
  git(repo, 'update-ref', 'refs/agysub-init/other', 'HEAD');
  await db.call('setSessionArchived', { sessionId, archived: true });
  const result = await orch.storage.cleanupWorktrees({ ids: ['wt:orphan'] });
  assert.equal(result.deleted.length, 1, JSON.stringify(result));
  assert.equal(existsSync(wt), false);
  assert.equal((await get(sessionId)).worktree.status, 'cleaned');
  checkRefs();
  for (const ref of ['refs/heads/agysub/other', 'refs/agysub-init/other']) {
    assert.equal(git(repo, 'rev-parse', ref), git(repo, 'rev-parse', 'HEAD'));
  }
});

test('orphan cleanup checks the registered branch even with a missing .git marker', async t => {
  const { seed, repo, get, db, orch } = await fixture(t);
  const sessionId = 'missinggit';
  const wt = await seed(sessionId);
  const checkRefs = pinRefs(repo, (await get(sessionId)).worktree.branch_name);
  await db.call('setSessionArchived', { sessionId, archived: true });
  const cleanup = () => orch.storage.cleanupWorktrees({ ids: ['wt:missinggit'], allowDirty: true });
  git(wt, 'switch', '-qc', 'unrelated');
  assert.equal((await cleanup()).skipped[0].code, 'E_WORKTREE_SCAN');
  git(wt, 'switch', '-q', 'tensa/missinggit');
  rmSync(join(wt, '.git'));
  const result = await cleanup();
  assert.equal(result.deleted.length, 1, JSON.stringify(result));
  checkRefs();
  assert.equal(git(repo, 'rev-parse', 'unrelated'), git(repo, 'rev-parse', 'HEAD'));
});

test('uninstall originals are protected in inventory totals and rechecked on direct deletion', async t => {
  const { paths, orch } = await fixture(t);
  const manifest = files => write(paths.stateDir, 'universal-install.json', JSON.stringify({ files }));
  const files = {};
  for (const name of ['install-a', 'install-b', 'install-c', 'install-d']) {
    const dir = join(paths.backupsDir, name);
    mkdirSync(dir, { recursive: true });
    write(dir, '0', 'old');
    if (name < 'install-c') files[name] = { original: join(dir, '0') };
  }
  manifest(files);
  const { backups, totals } = await orch.storage.inventory();
  assert.equal(totals.installDirsCount, 4);
  assert.equal(totals.reclaimableBackupsCount, 2);
  assert.equal(totals.reclaimableBackupsBytes, 6);
  for (const row of backups) {
    assert.equal(row.deletable, row.name >= 'install-c');
    if (!row.deletable) assert.match(row.blockedReason, /卸载还原所需/);
  }
  manifest({ ...files, added: { original: join(paths.backupsDir, 'install-c', '0') } });
  const result = await orch.storage.cleanupBackups({ ids: backups.map(row => row.id) });
  assert.deepEqual(result.deleted.map(row => row.id), ['bk:install-d']);
  assert.deepEqual(result.skipped.map(row => row.code), Array(3).fill('E_BACKUP_PROTECTED'));
  write(paths.stateDir, 'universal-install.json', '{');
  assert.equal((await orch.storage.cleanupBackups({ ids: ['bk:install-a'] })).skipped[0].code, 'E_BACKUP_PROTECTED');
  assert.equal(read(join(paths.backupsDir, 'install-a'), '0'), 'old');
});

test('wait and list expose owner-scoped cached stats independent of pagination, without live Git inspection', async t => {
  const { daemon, seed, orch, get, db } = await fixture(t);
  const wt = await seed('owned');
  write(wt, 'file', 'one\ntwo\n');
  await orch.refreshWorktreeReviewSummary('owned');
  const session = await get('owned');
  const call = await connect(t, daemon);
  await seed('other', 'claude');
  await seed('gone');
  await orch.cleanupWorktree({ sessionId: 'gone' });
  t.mock.method(orch.worktrees, 'computeSealedTree', () => assert.fail('unexpected live scan'));
  const wait = await call('subagent_wait', { runIds: ['run_owned', 'run_gone'], waitMs: 0 });
  assert.deepEqual(wait.structuredContent.results[0].worktree, { status: 'active', ...session.worktreeReview });
  assert.equal('worktree' in wait.structuredContent.results[1], false);
  const list = await call('subagent_list', { limit: 1, query: 'does-not-match' });
  assert.deepEqual(list.structuredContent.sessions, []);
  assert.deepEqual(list.structuredContent.pendingWorktrees, [{
    sessionId: 'owned', status: 'active', worktreePath: wt, branchName: session.worktree.branch_name,
    files: 1, additions: 2, deletions: 1, updatedAt: session.worktree.updated_at
  }]);
  assert.deepEqual((await orch.list({ ownerKey: 'claude' })).pendingWorktrees.map(row => row.sessionId), ['other']);
  for (let n = 1; n <= 21; n++) {
    await seed('extra' + n, '', { worktreePath: wt + n, branchName: 'agysub/extra' + n,
      repoCommonDir: session.worktree.repo_common_dir, sourceCwd: session.cwd,
      baseSha: session.worktree.base_sha, baseMode: 'head', status: 'active' });
  }
  assert.equal((await orch.list({ ownerKey: '', limit: 1 })).pendingWorktrees.length, 20);
  assert.equal((await db.call('getSession', { sessionId: 'other' })).worktree.status, 'active');
});

test('maintenance sweeps applied, merged and stale zero reviews, revalidating stale data without force', async t => {
  const { daemon, seed, orch, paths, get, op } = await fixture(t);
  daemon.isOwner = true;
  daemon.settingsStore.checkDiskIntegrity = () => {};
  daemon._runDailyBackup = async () => {};
  for (const id of ['old', 'recent', 'dirty', 'ignored', 'busy', 'unknown', 'merged', 'applied']) {
    const wt = await seed(id);
    if (['applied', 'merged'].includes(id)) {
      write(wt, id, 'new\n');
      await op('worktree_apply', id, { worktreeMode: id === 'merged' ? 'merge' : 'apply' });
      assert.equal((await get(id)).worktree.status, id);
    } else if (id !== 'unknown') {
      await orch.refreshWorktreeReviewSummary(id);
      if (['dirty', 'ignored'].includes(id)) write(wt, id, 'late edit');
    }
  }
  const raw = new DatabaseSync(paths.stateDb);
  try {
    raw.exec("UPDATE worktrees SET updated_at=1 WHERE session_id!='recent'; UPDATE sessions SET updated_at=1 WHERE session_id!='recent'");
  } finally { raw.close(); }
  const cleanup = t.mock.method(orch, 'cleanupWorktree');
  orch.startingSessionRuns.add('busy');
  const health = await daemon.runMaintenanceCycle();
  assert.equal(health.lastError, null);
  assert.deepEqual(cleanup.mock.calls.map(c => c.arguments[0].sessionId).sort(), ['applied', 'dirty', 'ignored', 'merged', 'old']);
  assert.ok(cleanup.mock.calls.every(c => c.arguments[0].force === false));
  for (const id of ['old', 'applied', 'merged']) assert.equal((await get(id)).worktree.status, 'cleaned');
  for (const id of ['recent', 'dirty', 'ignored', 'busy', 'unknown']) assert.equal((await get(id)).worktree.status, 'active');
});

test('owner runs unreferenced maintenance after two minutes and every fifteen minutes without overlap', async t => {
  const { daemon } = await fixture(t);
  const calls = [];
  daemon.isOwner = true;
  daemon.runMaintenanceCycle = async () => calls.push('tick');
  daemon._startMaintenanceTimer();
  assert.equal(daemon.firstMaintenanceTimer.hasRef(), false);
  assert.equal(daemon.maintenanceTimer.hasRef(), false);
  clearTimeout(daemon.firstMaintenanceTimer);
  clearInterval(daemon.maintenanceTimer);
  daemon.maintenanceTimer = null;
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  daemon._startMaintenanceTimer();
  daemon._startMaintenanceTimer();
  t.mock.timers.tick(119_999);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  assert.equal(calls.length, 1);
  await Promise.resolve();
  t.mock.timers.tick(13 * 60_000);
  assert.equal(calls.length, 2);
  t.mock.timers.tick(15 * 60_000);
  assert.equal(calls.length, 2);
  t.mock.timers.reset();
});

test('who brought the changes in is kept, and a merge can be viewed after its worktree is gone', async t => {
  const { repo, db, orch, seed, get, op } = await fixture(t);
  write(await seed('merged'), 'file', 'changed\n');
  assert.equal((await op('worktree_apply', 'merged', { worktreeMode: 'merge', cleanupAfter: true })).cleaned, true);
  const session = await get('merged'), { landing } = await orch.inspectWorktree({ sessionId: 'merged' });
  assert.equal(session.worktreeStatus, 'cleaned');
  assert.deepEqual(session.worktreeLanding, landing);
  assert.deepEqual([landing.mode, landing.by, landing.branch, landing.commit], ['merge', 'agent', 'main', git(repo, 'rev-parse', 'HEAD')]);
  write(repo, 'later', 'x\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'later work');
  const seen = await orch.inspectWorktree({ sessionId: 'merged' });
  assert.deepEqual(seen.files, [{ status: 'M', path: 'file', additions: 1, deletions: 1 }], 'later commits are not part of it');
  assert.match(seen.diffText, /-original\n\+changed/);
  const first = await orch.inspectWorktree({ sessionId: 'merged', limit: 256 }), rest = first.nextOffset
    ? (await orch.inspectWorktree({ sessionId: 'merged', offset: first.nextOffset, limit: 65536 })).diffText : '';
  assert.equal(first.diffText + rest, seen.diffText);
  const row = (await db.call('listSessions', { includeCleanedWorktree: true })).sessions.find(s => s.sessionId === 'merged');
  assert.deepEqual(row.worktreeLanding, landing);

  const orig = orch.worktrees.readMergedChanges;
  orch.worktrees.readMergedChanges = async () => { throw new Error('gone'); };
  assert.deepEqual((await orch.inspectWorktree({ sessionId: 'merged' })).files, [], 'a lost commit is not an error');
  orch.worktrees.readMergedChanges = orig;

  write(await seed('hand'), 'file', 'by hand\n');
  const reviewed = await orch.inspectWorktree({ sessionId: 'hand' });
  await orch.applyWorktree({ sessionId: 'hand', mode: 'apply', expectedSnapshotHash: reviewed.snapshotHash,
    expectedTargetHead: reviewed.targetHead, expectedTargetRef: reviewed.targetRef, by: 'agent' });
  const hand = await get('hand');
  assert.deepEqual([hand.worktreeLanding.mode, hand.worktreeLanding.by, hand.worktreeLanding.commit], ['apply', 'user', '']);
  assert.equal(hand.worktreeReview.files, 1, 'the review stays beside it');
  await db.call('updateWorktree', { sessionId: 'hand', status: 'applied', landing: { ...hand.worktreeLanding, by: 'panel' } });
  const { landingSentence } = await import('../src/ui/native/components/worktree-inspector.mjs');
  const panelLanding = (await get('hand')).worktreeLanding;
  assert.equal(panelLanding?.by, 'panel');
  assert.match(landingSentence(panelLanding, 'Codex'), /侧栏/);
  // The next turn makes new changes that nobody has brought in yet.
  await db.call('acceptRun', { session: { backend: 'codex', sessionId: 'hand', cwd: repo, permission: 'workspace-exec' },
    run: { runId: 'run_hand2', status: 'running', permission: 'workspace-exec' }, isResume: true });
  assert.equal((await get('hand')).worktreeLanding, null);
});

test('a missing worktree with commits nobody merged is closed on request and keeps its branch', async t => {
  const { repo, seed, op, get } = await fixture(t);
  const wt = await seed('gone');
  const { branch_name: branch } = (await get('gone')).worktree;
  write(wt, 'work', 'kept');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'work');
  const head = git(wt, 'rev-parse', 'HEAD');
  rmSync(wt, { recursive: true });
  await assert.rejects(op('worktree_cleanup', 'gone'));
  assert.equal((await get('gone')).worktree.status, 'active');
  const res = await op('worktree_cleanup', 'gone', { force: true });
  assert.deepEqual([res.cleaned, res.keptBranch], [true, branch]);
  assert.equal(git(repo, 'rev-parse', branch), head);
  assert.equal((await get('gone')).worktree.status, 'cleaned');
});

test('startup leaves the registrations of other missing worktrees alone', async t => {
  const { repo, seed, orch } = await fixture(t);
  await seed('ours');
  const other = join(repo, '..', 'someone-else');
  git(repo, 'worktree', 'add', '-q', '-b', 'theirs', other);
  rmSync(other, { recursive: true });
  await orch.reconcileOrphans();
  assert.match(git(repo, 'worktree', 'list', '--porcelain'), /someone-else/);
});

test('commits made after a merge survive when the worktree directory is lost', async t => {
  const { repo, seed, orch, get, db } = await fixture(t);
  const wt = await seed('merged');
  const { branch_name: branch } = (await get('merged')).worktree;
  write(wt, 'later', 'new');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'later');
  const head = git(wt, 'rev-parse', 'HEAD');
  await db.call('updateWorktree', { sessionId: 'merged', status: 'merged', snapshotHash: 'x' });
  rmSync(wt, { recursive: true });
  assert.equal((await orch.cleanupWorktree({ sessionId: 'merged', force: true })).keptBranch, branch);
  assert.equal(git(repo, 'rev-parse', branch), head);
});
