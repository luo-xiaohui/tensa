import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createDirectApiBackend } from '../src/backends/base.mjs';
import { createClaudeBackend } from '../src/backends/claude/index.mjs';
import { createCodexBackend } from '../src/backends/codex/index.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { DbClient } from '../src/db/client.mjs';
import { getDataPaths, getPluginRoot } from '../src/shared/constants.mjs';
import { kernelProcessInfo, readProcessStartTime } from '../src/shared/peer-auth.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';

const sourceWorker = new URL('../src/db/worker.mjs', import.meta.url);

function tempDir(context) {
  const root = mkdtempSync(join(tmpdir(), 'agy-i-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function fixture(context, backends = {}) {
  const cwd = tempDir(context);
  const paths = getDataPaths(cwd);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir, workerPath: sourceWorker });
  await db.start();
  const settingsStore = new SettingsStore(paths.settingsJson);
  const eventBus = new EventBus(db);
  const host = new Orchestrator({ db, settingsStore, paths, eventBus, backends });
  context.after(async () => {
    await host.shutdown();
    await db.close();
  });
  return { cwd, db, host };
}

async function seed(db, cwd, sessionId, backend = 'codex', status = 'completed') {
  const runId = `run_${sessionId}`;
  const session = { sessionId, backend, cwd, effectiveCwd: cwd, permission: 'workspace-exec', backendSessionId: 'provider' };
  await db.call('acceptRun', { session, run: { runId, permission: session.permission, promptSummary: 'test' } });
  if (status !== 'queued') await db.call('finalizeRun', { runId, sessionId, status });
  return { session, runId };
}

test('failed follow-ups survive restart and appends until explicit retry, archived rows do not count', async context => {
  const { db, cwd, host } = await fixture(context);
  const sessionId = 'failed';
  const { session } = await seed(db, cwd, sessionId);
  await db.call('enqueueFollowUp', { sessionId, prompt: 'first', revision: 'one' });
  await db.call('failQueuedFollowUp', { sessionId, revision: 'one', code: 'offline', message: 'offline' });
  await db.close();
  await db.start();
  const dispatch = context.mock.method(host, '_runRequest', async () => {});
  await host.reconcileOrphans();
  await host._dispatchFollowUp(sessionId);
  assert.equal(dispatch.mock.callCount(), 0);
  assert.deepEqual(await db.call('listReadyFollowUps'), []);
  await assert.rejects(db.call('acceptRun', { session, run: { runId: 'late' }, isResume: true,
    queuedFollowUpRevision: 'one' }), { code: 'queue-changed' });
  assert.equal(await db.call('countWaiting'), 0);
  const appended = await db.call('enqueueFollowUp', { sessionId, prompt: 'second', revision: 'two' });
  assert.equal(appended.error.code, 'offline');
  assert.equal(appended.revision, 'one');
  assert.equal(appended.item.revision, 'two');
  assert.equal(appended.item.error, null);
  assert.equal(await db.call('countWaiting'), 1, 'the independent second item is ready');
  await db.call('retryQueuedFollowUp', { sessionId, expectedRevision: appended.revision, revision: 'three' });
  assert.equal(await db.call('countWaiting'), 1);
  await db.call('setSessionArchived', { sessionId, archived: true });
  assert.equal(await db.call('countWaiting'), 0);
});

test('five probes retain 60s TTL with configured direct-api and a disabled failed platform', async context => {
  const healthy = context.mock.fn(async () => ({ available: true }));
  const direct = createDirectApiBackend();
  const { host, cwd, db } = await fixture(context, {
    claude: { probe: healthy }, codex: { probe: healthy }, agy: { probe: healthy },
    'gemini-desktop': { probe: async () => { throw new Error('disabled'); } }, 'direct-api': direct
  });
  const settings = structuredClone(host.settingsStore.get());
  settings.platforms['direct-api'] = { enabled: true, baseUrl: 'https://private.invalid/secret' };
  settings.platforms['gemini-desktop'].enabled = false;
  context.mock.method(host.settingsStore, 'get', () => settings);
  const probes = await host.probeBackends();
  const { note, ...flags } = probes['direct-api'];
  assert.match(note, /not implemented/);
  assert.deepEqual(flags, { available: false, implemented: false, configured: true, reason: 'transport-not-implemented' });
  assert.doesNotMatch(JSON.stringify(probes), /private.invalid/);
  assert.equal((await direct.probe({})).configured, false);
  assert.equal(probes['gemini-desktop'].disabled, true);
  host.probeCache.ts -= 55_000;
  assert.equal(await host.probeBackends(), probes);
  host.probeCache.ts -= 6000;
  await host.probeBackends();
  assert.equal(healthy.mock.callCount(), 6);
  await assert.rejects(host.run({ backend: 'direct-api', cwd, prompt: 'test' }), { code: 'backend-not-enabled' });
  assert.deepEqual(await db.call('listNonTerminalRuns'), []);
  assert.deepEqual((await host.list({})).sessions, []);
});

test('Gemini recovery starts after UDS publication and protects resume and archive', { timeout: 10000 }, async context => {
  const { db, cwd } = await fixture(context);
  const sessionId = 'recover';
  const { runId } = await seed(db, cwd, sessionId, 'gemini-desktop', 'cancel_unconfirmed');
  await db.close();
  context.mock.method(DbClient.prototype, '_resolveWorkerPath', () => sourceWorker);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const daemon = new SubagentsDaemon({ dataDir: cwd, enableCdpBridge: false, allowTestPeers: true,
    backends: { 'gemini-desktop': { reconcileCancellation() {
      started.resolve(listening && JSON.parse(readFileSync(daemon.paths.daemonJson)).pid);
      return gate.promise;
    } } } });
  context.after(async () => { gate.resolve(true); await daemon.stop(); });
  mkdirSync(daemon.paths.runtimeDir, { recursive: true });
  let listening = false;
  const listen = daemon._startUdsServer.bind(daemon);
  context.mock.method(daemon, '_startUdsServer', async () => {
    try {
      await listen();
      listening = daemon.udsServer.listening;
    } catch (err) {
      if (err.code !== 'EPERM') throw err;
      context.diagnostic('Sandbox denied UDS bind; testing publication order with a simulated listener.');
      daemon.udsServer = null;
      listening = true;
    }
  });
  assert.equal(await daemon._tryBecomeOwner(), true);
  assert.equal(await started.promise, process.pid);
  if (daemon.udsServer) {
    const socket = connect(daemon.paths.daemonSock);
    await once(socket, 'connect');
    socket.destroy();
  }
  const host = daemon.orchestrator;
  assert.equal(host.activeSessionRuns.get(sessionId), runId);
  assert.ok(host.isolatedSlots.has(runId));
  assert.equal(host.reclaimIsolatedSlot(runId), false);
  await assert.rejects(host.run({ sessionId, prompt: 'resume' }), { code: 'session-busy' });
  await assert.rejects(host.archiveSession({ sessionId, archived: true }), { code: 'session-busy' });
  gate.resolve(true);
  await daemon.orphanRecoveryPromise;
  assert.equal(host.heldSlots, 0);
  assert.equal(host.activeSessionRuns.size, 0);
  assert.equal(host.unconfirmedRunsMeta.size, 0);
  assert.equal((await daemon.db.call('getRun', { runId })).status, 'interrupted');
});

test('unknown and reused identities never send signals; a dead group releases its slot', async context => {
  const { db, cwd, host } = await fixture(context);
  const signals = [];
  const fakePid = 99999999;
  const kill = process.kill;
  context.mock.method(process, 'kill', (pid, signal) => {
    if (Math.abs(pid) === fakePid || Math.abs(pid) === process.pid) {
      if (signal !== 0) signals.push(signal);
      return true;
    }
    return kill(pid, signal);
  });
  for (const [sessionId, pid, procStartTime] of [
    ['unknown', fakePid, 'us:1234'], ['reused', process.pid, kernelProcessInfo(process.pid) ? 'us:1' : 'wrong legacy time'],
    ['dead', fakePid + 1, 'us:1234']
  ]) {
    const { runId } = await seed(db, cwd, sessionId, 'codex', 'queued');
    await db.call('recordProcessLaunch', { runId, pid, pgid: pid, procStartTime });
  }
  await host.reconcileOrphans();
  assert.deepEqual(signals, []);
  assert.equal(host.heldSlots, 2);
  assert.equal((await db.call('getRun', { runId: 'run_reused' })).errorCode, 'orphan-pid-reused');
  assert.equal((await db.call('getRun', { runId: 'run_unknown' })).status, 'cancel_unconfirmed');
  assert.equal((await db.call('getRun', { runId: 'run_dead' })).status, 'interrupted');
});

test('matching process identity permits reclamation of the detached fixture group', async context => {
  const { host, cwd, db } = await fixture(context);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  context.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
  await once(child, 'spawn');
  const pid = child.pid;
  const startUs = kernelProcessInfo(pid)?.startUs;
  const procStartTime = startUs ? `us:${startUs}` : await readProcessStartTime(pid);
  assert.ok(procStartTime);
  const { runId } = await seed(db, cwd, 'matched', 'codex', 'queued');
  await db.call('recordProcessLaunch', { runId, pid, pgid: pid, procStartTime });
  await host.reconcileOrphans();
  assert.equal(child.signalCode, 'SIGTERM');
  assert.equal(host.heldSlots, 0);
  assert.equal((await db.call('getRun', { runId })).status, 'interrupted');
});

test('process launch stores kernel microseconds when available', async context => {
  const { host, cwd, db } = await fixture(context, { codex: { async execute({ onProcessLaunched }) {
    await onProcessLaunched({ pid: process.pid, pgid: process.pid, procStartTime: 'legacy' });
    return { status: 'completed', finalText: 'done' };
  } } });
  const { runId } = await host.run({ backend: 'codex', cwd, prompt: 'test' });
  await host.runPromises.get(runId);
  const startUs = kernelProcessInfo(process.pid)?.startUs;
  assert.equal((await db.call('getRun', { runId })).procStartTime, startUs ? `us:${startUs}` : 'legacy');
});

test('authenticated RPC maps both router replies and exceptions to HTTP 409 with REST diagnostics', async context => {
  const daemon = new SubagentsDaemon({ dataDir: tempDir(context), webPort: 0 });
  const fields = { code: 'dirty-target-overlap', overlappingDirtyFiles: ['file'], ignoredFiles: ['tmp'],
    ignoredFileCount: 1, ignoredFilesTruncated: false, targetDirtyCount: 2, retryAfterMs: 500 };
  const fail = () => { throw Object.assign(new Error('conflict'), fields); };
  daemon.uiRouter = new UiRpcRouter({ orchestrator: { applyWorktree: fail }, buildStatusPayload: () => daemon._buildStatusPayload() });
  daemon.isOwner = true;
  async function rpc(method) {
    const req = Readable.from([Buffer.from(JSON.stringify({ method, params: {} }))]);
    Object.assign(req, { method: 'POST', url: '/api/rpc', headers: { host: '127.0.0.1', 'x-sidecar-token': daemon.uiToken } });
    const response = {};
    await daemon._handleHttp(req, { writeHead(status) { response.status = status; }, end(body) { response.body = JSON.parse(body); } });
    return response;
  }
  assert.equal((await rpc('status.get')).body.installDir, getPluginRoot());
  for (const owner of [true, false]) {
    daemon.isOwner = owner;
    daemon._callOwnerUds = fail;
    const response = await rpc('worktree.apply');
    assert.equal(response.status, 409);
    assert.deepEqual(response.body, { error: 'conflict', ...fields });
  }
});

test('panel.read redacts both queue shapes without mutating dispatch text or exposing status', async context => {
  const { db, host, cwd } = await fixture(context);
  const sessionId = 'owned';
  await seed(db, cwd, sessionId);
  const prompt = 'token sk-abcdefghijklmnop1234567890';
  await db.call('enqueueFollowUp', { sessionId, prompt, revision: 'rev' });
  const daemon = new SubagentsDaemon({ dataDir: cwd });
  Object.assign(daemon, { db, orchestrator: host, uiRouter: new UiRpcRouter({ orchestrator: host }) });
  async function read(method) {
    let reply;
    await daemon._processUdsMessage({ id: 1, method: 'panel.read', params: { method, params: { sessionId } } }, {
      isAuthenticated: () => true, getRole: () => 'mcp', getPeer: () => ({ hostKind: 'antigravity', ownerKey: '' }),
      socket: { destroyed: false }, sendLine: value => { reply = value; }
    });
    return reply;
  }
  assert.equal((await read('sessions.detail')).result.queuedFollowUp.text, 'token <redacted-api-key>');
  assert.equal((await read('runs.queue.get')).result.queued.text, 'token <redacted-api-key>');
  assert.equal((await read('status.get')).error.code, 'host-scope-denied');
  assert.equal((await db.call('getQueuedFollowUp', { sessionId })).text, prompt);
});

for (const backend of ['claude', 'codex']) {
  test(`${backend} waits for session persistence and keeps successful output on write failure`, { timeout: 60_000 }, async context => {
    const root = tempDir(context);
    const bin = join(root, 'fake-cli');
    const cwd = join(root, 'workspace');
    mkdirSync(cwd);
    writeFileSync(bin, `#!${process.execPath}
const claude = process.argv.includes('--input-format');
if (claude) {
  const settings = JSON.parse(require('node:fs').readFileSync(process.argv[process.argv.indexOf('--settings') + 1]));
  require('node:child_process').execFileSync('/bin/sh', ['-c', settings.hooks.SessionStart[0].hooks[0].command], { input: '{}' });
}
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify(claude ? {type:'system',subtype:'init',session_id:'provider'} : {type:'thread.started',thread_id:'provider'}));
  console.log(JSON.stringify(claude ? {type:'result',subtype:'success',is_error:false,result:'finished'} :
    {type:'item.completed',item:{id:'answer',type:'agent_message',text:'finished'}}));
});`, { mode: 0o700 });
    const adapter = backend === 'claude' ? createClaudeBackend({ paths: getDataPaths(join(root, 'data')), claudeBin: bin })
      : createCodexBackend({ codexBin: bin });
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const events = [];
    let finished = false;
    const run = adapter.execute({ runId: 'fixture', sessionId: 'session', cwd, effectiveCwd: cwd, permission: 'read-only',
      prompt: 'test', model: '', registerAbortHandler() {}, async onProcessLaunched() {},
      onBackendSessionId(id) { started.resolve(id); return gate.promise; },
      onStatusLine() {}, onEvent(event) { events.push(event); }, async onUsage() {}, modelWindows: { resolve: () => ({}) }
    }).finally(() => { finished = true; });
    assert.equal(await Promise.race([started.promise, run]), 'provider');
    await delay(80);
    assert.equal(finished, false);
    gate.reject(new Error('database unavailable'));
    const result = await run;
    assert.equal(result.status, 'completed');
    assert.equal(result.finalText, 'finished');
    assert.ok(events.some(event => event.status === 'warning' && /ID 保存失败/.test(event.payload.text)));
  });
}
