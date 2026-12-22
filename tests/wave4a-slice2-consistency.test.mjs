import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { worktreeRoots } from '../src/core/worktree-manager.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { createCodexBackend, discoverCodexMcpNames } from '../src/backends/codex/index.mjs';
import { createClaudeBackend, customClaudeServers, adjustClaudeCost } from '../src/backends/claude/index.mjs';

function temp(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave4a-2-')));
  const paths = getDataPaths(join(dir, 'agy-subagents'));
  const cwd = join(dir, 'repo');
  mkdirSync(join(cwd, '.git'), { recursive: true });
  const oldHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = dir;
  const f = { dir, paths, cwd };
  t.after(async () => {
    if (oldHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldHome;
    await f.close?.();
    rmSync(dir, { recursive: true, force: true });
  });
  return f;
}

async function fixture(t) {
  const f = temp(t);
  const db = new DbClient({ dbPath: f.paths.stateDb, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const events = [], launches = [];
  const orch = new Orchestrator({ paths: f.paths, db, settingsStore: { get: createDefaultSettings },
    backends: { claude: {}, codex: {}, agy: {} },
    eventBus: { notifyRunStatus: (...args) => events.push(args), notifyFollowUpChange() {}, async flush() {} } });
  orch._launchRunAsync = ctx => launches.push(ctx);
  f.close = async () => {
    clearInterval(orch.isolatedSlotReaper);
    await db.close();
  };
  const seed = async (sessionId, backend = 'codex', worktreePath = '') => {
    const runId = 'r-' + sessionId;
    const permission = 'read-only';
    await db.call('acceptRun', {
      session: { sessionId, backend, permission, cwd: f.cwd, effectiveCwd: worktreePath || f.cwd,
        worktreePath, startFingerprint: {}, backendSessionId: 'native-' + sessionId },
      run: { runId, permission, status: 'queued' }
    });
    return { runId, sessionId };
  };
  return { ...f, db, orch, events, launches, seed };
}

function context(cwd) {
  return { cwd, effectiveCwd: cwd, sessionId: 's', runId: 'r', model: '', prompt: 'test',
    permission: 'read-only', settings: createDefaultSettings(), signal: new AbortController().signal,
    modelWindows: { resolve: () => ({}) }, registerAbortHandler() {}, onStatusLine() {},
    onEvent() {}, async onUsage() {}, async onBackendSessionId() {}, async onProcessLaunched() {} };
}

function executable(dir, name, source) {
  const file = join(dir, name);
  writeFileSync(file, '#!' + process.execPath + '\n' + source, { mode: 0o700 });
  return file;
}

test('#02 inventory, cached status and cleanup distinguish roots and recheck live locks', async t => {
  const { paths, orch, seed, dir, cwd } = await fixture(t);
  const roots = worktreeRoots(paths);
  assert.equal(roots.agy, join(dir, 'tensa-worktrees'));
  for (const [key, root] of Object.entries(roots)) {
    mkdirSync(join(root, 'shared'), { recursive: true });
    writeFileSync(join(root, 'shared', 'file'), key);
  }
  mkdirSync(join(roots.agy, 'live'));
  await seed('other', 'agy', join(roots.agy, 'live'));
  symlinkSync(dir, join(roots.agy, 'link'));
  const daemon = new SubagentsDaemon({ dataDir: paths.root });
  daemon.orchestrator = orch;
  const inv = await orch.storage.inventory();
  assert.equal(inv.totals.worktreesCount, 4);
  assert.equal(new Set(inv.worktrees.map(w => w.id)).size, 4);
  assert.equal(inv.worktrees.find(w => w.dirName === 'live').state, 'active');
  assert.ok(!JSON.stringify(inv).includes(dir));
  const status = await daemon.getStatus();
  assert.equal(status.storage.worktreesCount, 4);
  assert.equal(status.storage.worktreesBytes, 'mainagyalternate'.length);
  orch.activeRuns.set('a', { sessionId: 'another', worktreePath: join(roots.agy, 'shared') });
  orch._isolateSlot('b', 'agy', true, 'isolated');
  orch.unconfirmedRunsMeta.set('b', { sessionId: 'isolated', worktreePath: join(roots.alternate, 'shared') });
  const ids = ['wt:agy:live', 'wt:agy:shared', 'wt:alternate:shared', 'wt:agy:link', 'wt:agy:../x'];
  const blocked = await orch.storage.cleanupWorktrees({ ids, allowDirty: true });
  assert.deepEqual(blocked.skipped.map(s => s.code), [
    'E_WORKTREE_ACTIVE', 'E_WORKTREE_ACTIVE', 'E_WORKTREE_ISOLATED', 'E_PATH_ESCAPE', 'E_PATH_ESCAPE'
  ]);
  orch.activeRuns.clear();
  const result = await orch.storage.cleanupWorktrees({ ids: ['wt:agy:shared'], allowDirty: true });
  assert.equal(result.freedBytesTotal, 3);
  assert.ok(existsSync(join(roots.main, 'shared')));
  assert.ok(existsSync(join(roots.alternate, 'shared')));
  assert.equal((await daemon.getStatus()).storage.worktreesCount, 3);

  // Only the temporary Git fixture has refs. Exercise the same fallback as the default data root.
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding:'utf8' }).trim();
  git('init', '-q');
  git('update-ref', 'HEAD', git('commit-tree', git('write-tree'), '-m', 'fixture'));
  const wt = await orch.worktrees.createWorktree({ backend:'agy', sessionId:'locked', sourceCwd:cwd });
  assert.equal(wt.worktreePath, join(roots.agy, 'locked'));
  git('worktree', 'lock', '--reason', 'fixture', wt.worktreePath);
  const locked = await orch.storage.cleanupWorktrees({ids:['wt:agy:locked'], allowDirty:true});
  assert.equal(locked.skipped[0].code, 'E_WORKTREE_ACTIVE');
  assert.equal(locked.inventory.worktrees.find(w => w.dirName === 'locked').deletable, false);
  assert.ok(existsSync(wt.worktreePath));
});

test('#03 exec requires terminal, reply or completed tool, including textless runs', async t => {
  const { dir, cwd, paths } = temp(t);
  const execSettings = createDefaultSettings();
  execSettings.platforms.codex.experimentalAppServer = false;
  const run = async (bin, extra = {}) => createCodexBackend({ codexBin: bin, paths }).execute({
    ...context(cwd), settings: execSettings, ephemeral: true, ...extra
  });
  const empty = await run('/usr/bin/true');
  assert.equal(empty.status, 'failed');
  assert.equal(empty.errorCode, 'codex-missing-result');
  const bin = executable(dir, 'fake-codex', 'process.stdin.pipe(process.stdout)');
  for (const [event, expected] of [
    [{type:'turn.started'}, 'failed'],
    [{type:'item.completed', item:{type:'reasoning',text:'thinking'}}, 'failed'],
    [{type:'item.completed', item:{type:'agent_message',text:'  '}}, 'failed'],
    [{type:'item.completed', item:{type:'agent_message',text:{}}}, 'failed'],
    [{type:'item.completed', item:{type:'agent_message',text:'ok'}}, 'completed'],
    [{type:'item.completed', item:{type:'command_execution',command:'true',exit_code:0}}, 'completed'],
    [{type:'turn.completed'}, 'completed'],
    [{type:'turn.failed', error:{message:'failed'}}, 'failed']
  ]) {
    const result = await run(bin, {prompt:JSON.stringify(event)});
    assert.equal(result.status, expected, JSON.stringify(event));
  }
});

test('#03 App Server EOF captures bounded, redacted stderr and classifies auth and quota', async t => {
  const { dir, cwd, paths } = temp(t);
  for (const [i, [diagnostic, code]] of [
    ['Not logged in. Please run `codex login`.', 'codex-auth-required'],
    ['usage limit reached', 'quota-exceeded'],
    ['backend exited', 'rpc-eof']
  ].entries()) {
    const secret = 'sk-' + 'a'.repeat(22);
    const bin = executable(dir, 'fake-server-' + i, `
      process.stdin.once('data', () => {
        process.stderr.write('discard-me' + '界'.repeat(5000));
        process.stdout.end(() => process.stderr.end(${JSON.stringify(secret + ' ' + diagnostic)}, () => process.exit(1)));
      });`);
    const result = await createCodexBackend({ codexBin: bin, paths }).execute({
      ...context(cwd), startFingerprint: { transport: 'app-server' }
    });
    assert.equal(result.errorCode, code);
    if (i === 0) assert.equal(result.errorMessage, 'Codex 认证失败，请运行 codex login 重新登录。');
    else assert.ok(result.errorMessage.includes(diagnostic));
    assert.ok(!result.errorMessage.includes(secret));
    assert.doesNotMatch(result.errorMessage, /discard-me/);
    assert.ok(Buffer.byteLength(result.errorMessage) < 8300);
    if (i === 0) assert.equal(result.status, 'auth_required');
    if (i === 1) assert.equal(result.quotaInfo.isQuota, true);
  }
});

test('#05a lost acceptance reply reconciles by runId before any force cleanup', async t => {
  const { orch, launches, db, cwd, paths } = await fixture(t);
  const removed = [];
  orch.worktrees.createWorktree = async ({ sessionId }) => ({
    worktreePath: join(paths.worktreesDir, sessionId), effectiveCwd: cwd,
    repoCommonDir: join(cwd, '.git'), sourceCwd: cwd, baseMode: 'head', baseSha: 'a'.repeat(40), branchName: 'mock'
  });
  orch.worktrees.cleanupWorktree = async (record, options) => removed.push([record, options]);
  const call = db.call.bind(db);
  let scenario, checked, expected;
  db.call = async (method, params) => {
    if (method === 'acceptRun') {
      expected = params.run.runId;
      if (scenario === 'committed') {
        await call(method, params);
        await db.close();
        await db.start();
      }
      throw Object.assign(new Error('lost reply'), {code: scenario === 'absent' ? 'db-timeout' : 'db-worker-exited'});
    }
    if (method === 'getRun') {
      checked = params.runId;
      if (scenario === 'unknown') throw new Error('read failed');
    }
    return call(method, params);
  };
  const run = () => orch.run({ backend: 'codex', cwd, worktree: true, permission: 'read-only', prompt: scenario });
  scenario = 'committed';
  const accepted = await run();
  assert.equal(accepted.runId, expected);
  assert.equal(checked, expected);
  assert.deepEqual(launches.map(l => l.runId), [expected]);
  assert.equal(removed.length, 0);
  scenario = 'unknown';
  await assert.rejects(run(), { code:'db-worker-exited' });
  assert.equal(checked, expected);
  assert.equal(removed.length, 0);
  scenario = 'absent';
  await assert.rejects(run(), { code:'db-timeout' });
  assert.equal(checked, expected);
  assert.equal(removed.length, 1);
  assert.equal(removed[0][1].force, true);
  assert.equal(launches.length, 1);
});

test('#05b failed orphan persistence retains isolation until the reaper commits once', async t => {
  const { orch, db, seed, events } = await fixture(t);
  const { runId, sessionId } = await seed('orphan');
  const write = orch._writeFinalRun.bind(orch);
  orch._writeFinalRun = async () => false;
  const [result] = await orch.reconcileOrphans();
  assert.equal(result.error, 'finalization-pending');
  assert.equal(orch.activeSessionRuns.get(sessionId), runId);
  assert.equal(orch.heldSlots, 1);
  assert.equal(orch.reclaimIsolatedSlot(runId), false);
  assert.deepEqual(events, []);
  assert.equal((await db.call('getRun', {runId})).status, 'queued');
  clearInterval(orch.isolatedSlotReaper);
  orch.isolatedSlotReaper = null;
  let tick;
  const timer = t.mock.method(globalThis, 'setInterval', fn => { tick = fn; return {}; });
  orch._startIsolatedSlotReaper();
  timer.mock.restore();
  orch.isolatedSlotReaper = null;
  const done = Promise.withResolvers();
  const wakeups = [];
  orch.wakeupManager = { async onRunTerminal(id) { wakeups.push(id); } };
  orch._scheduleFollowUp = id => done.resolve(id);
  orch._writeFinalRun = write;
  tick();
  tick();
  assert.equal(await done.promise, sessionId);
  assert.equal(orch.heldSlots, 0);
  assert.deepEqual(wakeups, [runId]);
  assert.deepEqual(events, [[runId, 'interrupted', sessionId]]);
  assert.equal((await db.call('getRun', {runId})).errorCode, 'daemon-restarted');
});

test('#05c ordinary queue restart blocks lost originals, preserves literal examples and allows edited retry', async t => {
  const { db, orch, seed, launches } = await fixture(t);
  const ids = await seed('queue');
  const { sessionId } = ids;
  const secret = 'token sk-' + 'a'.repeat(22);
  const { item } = await db.call('enqueueFollowUp', {sessionId, prompt: secret});
  await db.call('finalizeRun', { ...ids, status:'completed' });
  assert.equal((await db.call('listWakeHolds')).length, 1);
  const queue = () => db.call('getQueuedFollowUp', {sessionId, readyOnly:true});
  assert.equal((await queue()).text, secret);
  assert.equal(item.text, 'token <redacted-api-key>');
  await db.close();
  await db.start();
  const { queuedFollowUp } = await db.call('getQueuedFollowUp', {sessionId});
  assert.deepEqual(await db.call('listWakeHolds'), []);
  assert.equal(queuedFollowUp.error.code, 'prompt-unavailable');
  assert.ok(!await queue());
  await orch._dispatchFollowUp(sessionId);
  assert.equal(launches.length, 0);
  const target = {sessionId, itemId:item.itemId, expectedRevision:item.revision};
  for (const method of ['retryQueuedFollowUp','promoteQueuedFollowUp']) {
    await assert.rejects(db.call(method, target), {code:'prompt-unavailable'});
  }
  const edited = await db.call('updateQueuedFollowUp', {...target, prompt:'example <redacted-api-key>'});
  await db.call('retryQueuedFollowUp', {...target, expectedRevision:edited.item.revision});
  await db.close();
  await db.start();
  assert.equal((await queue()).text, 'example <redacted-api-key>');
});

test('#06 Claude fork uses parent baseline, including subsequent resume and nested forks', async t => {
  const { cwd, paths, dir, orch, launches, db, seed } = await fixture(t);
  const parent = await seed('parent', 'claude');
  await db.call('upsertUsage', {...parent, backend:'claude', costUsd:0.45});
  await db.call('finalizeRun', {...parent, status:'completed'});
  const child = await orch.fork({sessionId:parent.sessionId, prompt:'first'});
  assert.equal(launches[0].priorTotals.costUsd, 0.45);
  const claudeBin = executable(dir, 'fake-claude', `
    const args = process.argv;
    const settings = JSON.parse(require('node:fs').readFileSync(args[args.indexOf('--settings')+1], 'utf8'));
    require('node:child_process').execFileSync('/bin/sh', ['-c',settings.hooks.SessionStart[0].hooks[0].command], {input:'{}'});
    process.stdin.resume();
    process.stdin.on('end', () => console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,total_cost_usd:0.62,result:'done'})));
  `);
  const usage = [];
  const ret = await createClaudeBackend({paths, claudeBin}).execute({
    ...context(cwd), ...launches[0], onUsage: async u => usage.push(u)
  });
  assert.equal(ret.status, 'completed', ret.errorMessage);
  assert.equal(usage.at(-1).costUsd, 0.17);
  assert.equal(adjustClaudeCost(0.05, 0.45), 0.05);
  await db.call('updateSessionBackendId', {sessionId:child.sessionId, backendSessionId:'native-child'});
  await db.call('upsertUsage', {...child, backend:'claude', costUsd:0.17});
  await db.call('finalizeRun', {...child, status:'completed'});
  await orch.fork({sessionId:child.sessionId, prompt:'nested'});
  await orch.run({sessionId:child.sessionId, prompt:'resume'});
  for (const ctx of launches.slice(1)) assert.equal(ctx.priorTotals.costUsd, 0.62);
  assert.equal(launches.length, 3);
});

test('#06 malformed config files warn without revealing contents and valid Codex layers survive', t => {
  const { dir, cwd } = temp(t);
  const warn = t.mock.method(console, 'warn', () => {});
  const claudeFile = join(dir,'.claude.json');
  writeFileSync(claudeFile, '{"secret":"sentinel"');
  writeFileSync(join(dir,'config.toml'), '[sentinel');
  assert.deepEqual(customClaudeServers(cwd, claudeFile), {});
  assert.equal(discoverCodexMcpNames(cwd).size, 0);
  mkdirSync(join(cwd,'.codex'));
  writeFileSync(join(cwd,'.codex/config.toml'), '[mcp_servers.aux]\ncommand="fixture"\n');
  assert.deepEqual([...discoverCodexMcpNames(cwd)], [['aux',false]]);
  assert.equal(warn.mock.callCount(), 3);
  assert.ok(!JSON.stringify(warn.mock.calls).includes('sentinel'));
});

test('#06 changed pinned guard fails before spawn and explains upgrade/restart', async t => {
  const { dir, cwd, paths } = temp(t);
  mkdirSync(join(dir, 'dist'));
  const guard = join(dir, 'dist/hook-guard.mjs');
  writeFileSync(guard, 'original');
  const backend = createClaudeBackend({paths, pluginRoot:dir, claudeBin:'/usr/bin/true'});
  writeFileSync(guard, 'replacement');
  await assert.rejects(backend.execute(context(cwd)), /SHA-256 changed.*--upgrade.*tensad/);
  assert.ok(!existsSync(paths.runsRuntimeDir));
});
