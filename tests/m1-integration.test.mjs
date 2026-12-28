import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import http from 'node:http';
import { duplexPair } from 'node:stream';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { fixture, cmd, until } from './m1-harness.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { CdpHostBridge } from '../src/core/cdp-bridge.mjs';
import { UiRpcRouter } from '../src/core/ui-router.mjs';
import { dispatchFollowUp } from '../src/core/orchestrator-steer.mjs';
import { buildVerificationReview } from '../src/core/verification-snapshot.mjs';
import { publicVerificationPage } from '../src/shared/service-client.mjs';
import { verificationCommandEventId, VERIFICATION_FRESHNESS } from '../src/shared/verification-contract.mjs';
import { statusPhaseForRunStatus } from '../src/shared/status-phase.mjs';
import { matchesHistoryFilters } from '../src/ui/native/history.mjs';
import { createRpcStore } from '../src/ui/native/rpc-store.mjs';
import { verificationNotice } from '../src/ui/native/components/verification-result.mjs';
import { describeHistoryStatus } from '../src/ui/native/components/workspace-helpers.mjs';
import { classifyStatusLane } from '../src/ui/shared/status-meta.mjs';

const ok = cmd('console.log(42)');
const mark = cmd("require('fs').writeFileSync('launched','1')");
const block = cmd('setInterval(()=>{},1000)', { timeoutMs: 8000 });
const verify = runId => ({ method: 'runs.verify', params: { runId } });
const sessions = async (db, status) => (await db.call('listSessions', { status })).sessions;
const wait = (orch, runId) => orch.wait({ runIds: [runId], waitMs: 3000 });

// Pause the real receipt only after the worker has committed the gate identity.
async function prepared(t, commands, backend) {
  const f = await fixture(t, undefined, backend);
  const call = f.db.call.bind(f.db);
  const resume = Promise.withResolvers();
  let ready = false;
  t.mock.method(f.db, 'call', async (method, args) => {
    const result = await call(method, args);
    if (method === 'recordVerificationCommand' && args.identity) {
      ready = true;
      await resume.promise;
    }
    return result;
  });
  const ref = await f.run(commands);
  await until(() => ready);
  return { ...f, ref, resume: resume.resolve };
}

test('P1-01/03 P2-02 real undrained output stops verification and pauses both follow-ups', async t => {
  // A short-lived detached writer keeps the pipe open beyond the 1.5s drain budget.
  const holder = cmd(`require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},2300)'],
    { detached:true, stdio:['ignore','inherit','ignore'] }).unref()`);
  const { db, orch, cwd, ref, resume, finish } = await prepared(t, [holder, mark]);
  const { runId, sessionId } = ref;
  try {
    const [live] = await sessions(db);
    assert.deepEqual([live.latestExecutionPhase, live.latestStatusPhase, live.latestVerificationStatus],
      ['verifying', 'verifying', 'running']);
    assert.equal(describeHistoryStatus(live).label, '正在验证改动');
    assert.equal(orch.eventBus.runItems.get(runId).get('status_line').payload.phase, 'verifying');
    const request = { operation: 'steer', sessionId, prompt: 'next' };
    for (const fallback of ['interrupt', 'reject']) {
      await assert.rejects(dispatchFollowUp(orch, { ...request, fallback }), { code: 'steer-not-ready' });
    }
    assert.equal((await dispatchFollowUp(orch, request)).mode, 'queued');
    await orch.enqueue({ sessionId, prompt: 'another' });
  } finally { resume(); }
  const row = await finish(ref);
  assert.deepEqual([row.status, row.errorCode, row.verification.incomplete, row.wakeHeld], ['failed','verify-failed',true,false]);
  assert.equal(existsSync(join(cwd, 'launched')), false);
  const page = await new UiRpcRouter({ orchestrator: orch }).invoke(verify(runId), { hostKind: 'workbench' });
  assert.deepEqual(page.commands.map(c => c.status), ['failed','skipped']);
  assert.equal(page.commands[0].incomplete, true);
  const queue = await db.call('getQueuedFollowUp', { sessionId });
  assert.deepEqual(queue.queuedFollowUps.map(q => q.error.code), ['stopped-by-user','stopped-by-user']);
  assert.equal(orch.eventBus.deferredRuns.has(runId), false);
  assert.equal(describeHistoryStatus((await sessions(db))[0]).label, '验证未通过');
});

test('P1-02 committed failure loses receipt, replay releases a waiting subscriber', async t => {
  const { orch, db, ref, resume, finish } = await prepared(t, [cmd('process.exit(1)')]);
  const { runId, sessionId } = ref;
  const q = await db.call('enqueueFollowUp', { sessionId, mode: 'steer', prompt: 'next', fromRunId: runId });
  assert.equal(q.wakeHoldFromRunId, runId);
  orch._deferWake(runId);
  const receipts = [];
  const call = db.call.bind(db);
  db.call = async (method, args) => {
    const result = await call(method, args);
    if (method === 'finalizeRun' && receipts.push(result) === 1) throw new Error('lost receipt');
    return result;
  };
  const waiting = wait(orch, runId);
  await until(() => orch.eventBus.waits.size);
  resume();
  await finish(ref);
  assert.deepEqual(receipts.map(r => r.releasedWakeFromRunId), [runId, runId]);
  assert.equal(orch.eventBus.deferredRuns.has(runId), false);
  assert.equal((await waiting).results[0].status, 'failed');
});

test('P1-04 cancelled is terminal in an isolated import, EventBus, wait, storage and UI', async t => {
  execFileSync(process.execPath, ['--input-type=module', '-e',
    "import { TERMINAL_RUN_STATUSES as s } from './src/shared/constants.mjs'; if (!s.has('cancelled')) process.exit(1)"]);
  const { db, orch, ref, resume, finish } = await prepared(t, [block]);
  const { runId } = ref;
  const store = createRpcStore({ transport() {} });
  t.after(() => store.dispose());
  store.handlePush({ kind: 'snapshot', sessions: await sessions(db) });
  const unsubscribe = orch.eventBus.subscribe(msg => store.handlePush(msg));
  t.after(unsubscribe);
  const waiting = wait(orch, runId);
  const abort = orch.abort(ref);
  resume();
  await abort;
  assert.equal((await finish(ref)).status, 'cancelled');
  const result = (await waiting).results[0];
  assert.equal(result.status, 'cancelled');
  assert.match(result.failure.what, /验证已取消/);
  assert.equal(statusPhaseForRunStatus(result.status), 'error');
  assert.equal(orch.eventBus.runStates.get(runId), 'cancelled');
  const [row] = await sessions(db, 'attention');
  assert.equal(classifyStatusLane(row), 'attention');
  assert.equal(matchesHistoryFilters(row, '', 'attention'), true);
  assert.equal(matchesHistoryFilters(store.state.sessions[0], '', 'attention'), true);
  assert.equal(store.state.activeRuns, 0);
  assert.equal((await sessions(db, 'completed')).length, 0);
  assert.equal(describeHistoryStatus(store.state.sessions[0]).label, '已取消');
  assert.equal(store.state.sessions[0].latestStatusPhase, 'error');
});

test('P1-05 P2-05 Gemini orphan with mismatched identity archives without desktop release', async t => {
  const backend = 'gemini-desktop';
  const { db, orch, adapter, cwd } = await fixture(t, undefined, backend);
  adapter.manualRelease = t.mock.fn();
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], { detached: true, stdio: 'ignore' });
  t.after(() => child.kill());
  const sessionId = 'isolate', runId = 'orphan', permission = 'full-access';
  await db.call('acceptRun', { session: { backend, sessionId, permission, cwd, effectiveCwd: cwd },
    run: { runId, status: 'running', permission, verificationPlan: [ok] } });
  await db.call('beginVerification', { runId, agentFinalText: 'agent' });
  await db.call('recordVerificationCommand', { runId, index: 0,
    identity: { pid: child.pid, pgid: child.pid, procStartTimeUs: 1 } });
  await orch.reconcileOrphans();
  const isolated = await db.call('getRun', { runId });
  assert.deepEqual([isolated.status, isolated.errorCode], ['cancel_unconfirmed','orphan-pid-reused']);
  await orch.archiveSession({ sessionId, archived: true });
  const final = await db.call('getRun', { runId });
  assert.deepEqual([final.status, final.executionPhase, final.verification.reason],
    ['interrupted','finished','isolation-manually-released']);
  assert.equal(adapter.manualRelease.mock.callCount(), 0);
  assert.equal(orch.activeSessionRuns.has(sessionId), false);
  process.kill(child.pid, 0);
});

test('P1-06 a permission downgrade during onPrepared prevents exec', async t => {
  const { cwd, settings, ref, resume, finish } = await prepared(t, [mark]);
  settings.global.permissionCeiling = 'read-only';
  resume();
  const row = await finish(ref);
  assert.deepEqual([row.verification.status, row.errorCode], ['permission_denied','verify-permission-denied']);
  assert.equal(existsSync(join(cwd, 'launched')), false);
});

test('P2-05 missing command at commit invalidates pass and broadcasts paused queue', async t => {
  const { orch, db, ref, resume, finish } = await prepared(t, [ok]);
  await orch.enqueue({ sessionId: ref.sessionId, prompt: 'later' });
  const changes = [];
  orch.eventBus.subscribe(msg => { if (msg.kind === 'follow_up_changed') changes.push(msg.sessionId); });
  const call = db.call.bind(db);
  db.call = async (method, args) => {
    if (method === 'finalizeRun') {
      const sql = new DatabaseSync(orch.paths.stateDb);
      try { sql.prepare('DELETE FROM events WHERE run_id=? AND item_id=?').run(ref.runId, verificationCommandEventId(0)); }
      finally { sql.close(); }
    }
    return call(method, args);
  };
  resume();
  const row = await finish(ref);
  assert.equal(row.errorCode, 'verify-persistence-failed');
  assert.equal(orch.eventBus.runStates.get(ref.runId), 'failed');
  assert.deepEqual(changes, [ref.sessionId]);
  assert.equal((await orch.getQueuedFollowUp(ref)).queued.error.code, 'stopped-by-user');
});

test('P2-01/04 historical evidence is unknown until compared with a live Git snapshot', async t => {
  const { db, orch, cwd, run, finish } = await fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd });
  git('init','-q');
  git('-c','user.name=test','-c','user.email=test@example.com','commit','--allow-empty','-qm','base');
  const ref = await run([ok]);
  await finish(ref);
  const { verification } = await db.call('readVerification', { runId: ref.runId });
  assert.equal(verification.freshness, 'unknown');
  const snapshot = () => orch.worktrees.verificationSnapshotHash(cwd);
  const before = await snapshot();
  writeFileSync(join(cwd, 'changed'), 'edit');
  const after = await snapshot();
  const reviews = [before, after, undefined].map(currentSnapshotHash => buildVerificationReview({
    runId: ref.runId, verificationSummary: verification, currentSnapshotHash
  }));
  assert.deepEqual(reviews.map(r => r.freshness), VERIFICATION_FRESHNESS);
  assert.deepEqual(reviews.map(r => verificationNotice(r).text), ['验证通过，文件一致','验证后文件已改动','无法确认验证记录']);
});

for (const timeout of [false, true]) test('P2-02/03 real public command page ' + (timeout ? 'timeout' : 'signal'), async t => {
  const { db, run, finish } = await fixture(t);
  const ref = await run([timeout ? { ...block, timeoutMs: 1000 } : cmd("process.kill(process.pid,'SIGTERM')")]);
  await finish(ref);
  const detail = await db.call('readVerification', { runId: ref.runId });
  const [row] = publicVerificationPage(detail).commands;
  assert.equal(row.timedOut, timeout);
  if (!timeout) assert.equal(row.signal, 'SIGTERM');
  assert.equal(describeHistoryStatus((await sessions(db))[0]).label, timeout ? '验证超时' : '验证未通过');
});

// Exercise Node's HTTP parser, authentication, and the owner dispatch over local streams.
// Only the socket transport and the peer credentials are supplied by the test.
function ownerConnection(t, daemon, capabilities) {
  const requests = [];
  t.mock.method(net, 'createConnection', () => {
    const [client, server] = duplexPair();
    client.setTimeout = () => client;
    const sendLine = message => server.write(JSON.stringify(message) + '\n');
    server.on('data', chunk => {
      const message = JSON.parse(chunk);
      if (message.type === 'hello') return sendLine({ type: 'hello_ack', ok: true, capabilities });
      requests.push(message);
      void daemon._processUdsMessage(message, { socket: server, isAuthenticated: () => true,
        getRole: () => 'sidecar-proxy', sendLine });
    });
    server.on('end', () => server.end());
    queueMicrotask(() => client.emit('connect'));
    return client;
  });
  return requests;
}

function post(daemon, token, body) {
  const [client, server] = duplexPair();
  const httpServer = http.createServer((req, res) => daemon._handleHttp(req, res));
  httpServer.emit('connection', server);
  return new Promise((resolve, reject) => {
    const req = http.request({ method: 'POST', path: '/api/rpc', host: 'localhost',
      headers: { 'x-sidecar-token': token, connection: 'close' }, createConnection: () => client }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve(JSON.parse(text)));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('P1-07 V26 owner proxy without verificationV1 writes only hello for all five variants', async t => {
  const { cwd } = await fixture(t);
  const daemon = new SubagentsDaemon({ dataDir: cwd });
  const requests = ownerConnection(t, daemon);
  for (const [method, params] of [
    ['subagent_run', { verifyCommands: [] }], ['subagent_read', { section: 'verify' }],
    ['ui.rpc', { method: 'runs.start', params: { verifyCommands: [ok] } }],
    ['ui.rpc', verify('run')], ['panel.read', verify('run')]
  ]) await assert.rejects(daemon._callOwnerUds(method, params), { code: 'verify-backend-incompatible' });
  assert.deepEqual(requests, []);
});

test('P1-08 POST /api/rpc direct and proxied, authenticated panel.read and missing host', async t => {
  const { db, orch, cwd, run, finish } = await fixture(t);
  const { runId } = await finish(await run([ok], { ownerKey: 'codex' }));
  const daemon = new SubagentsDaemon({ dataDir: cwd, uiToken: 'sidecar' });
  daemon.db = db;
  daemon.orchestrator = orch;
  daemon.uiRouter = new UiRpcRouter({ orchestrator: orch });
  daemon.consoleSessions.set('console', { expiresAt: Date.now() + 60000 });
  const request = { ...verify(runId), hostKind: 'workbench', params: { runId, hostKind: 'workbench' } };
  for (const context of [{}, { hostKind: '' }, { hostKind: 'claude' }]) {
    assert.equal((await daemon.uiRouter.invoke(request, context)).code, 'host-scope-denied');
  }
  let reply;
  await daemon._processUdsMessage({ id: 1, method: 'panel.read', params: request }, {
    socket: {}, isAuthenticated: () => true, getRole: () => 'mcp',
    getPeer: () => ({ hostKind: 'codex', ownerKey: 'codex' }), sendLine: value => { reply = value; }
  });
  assert.equal(reply.result?.verification?.status, 'passed', JSON.stringify(reply));
  const requests = ownerConnection(t, daemon, { verificationV1: true });
  for (daemon.isOwner of [true, false]) {
    assert.equal((await post(daemon, 'sidecar', request)).code, 'host-scope-denied');
    const result = await post(daemon, 'console', { ...request, hostKind: 'antigravity' });
    assert.equal(result.verification?.status, 'passed', JSON.stringify(result));
  }
  assert.deepEqual(requests.map(r => r.params.hostKind), ['antigravity', 'workbench']);
});

test('P1-02 replay preserves an active hold, then recovers the actual queued successor', async t => {
  const { orch, db, ref, resume, finish } = await prepared(t, [ok]);
  const { sessionId, runId } = ref;
  await orch.enqueue({ sessionId, prompt: 'second turn' });
  const call = db.call.bind(db);
  let held;
  db.call = async (method, args) => {
    const result = await call(method, args);
    if (method === 'finalizeRun' && args.runId === runId && !held) held = await call(method, args);
    return result;
  };
  resume();
  await finish(ref);
  assert.equal(held.wakeHoldFromRunId, runId);
  assert.equal(held.releasedWakeFromRunId, '');
  const successor = await until(async () => {
    const [row] = await sessions(db);
    return row.latestRunId !== runId && row.latestRunStatus === 'completed' && row.latestRunId;
  });
  orch.eventBus.reboundRuns.delete(runId);
  orch._deferWake(runId);
  assert.ok(await orch._writeFinalRun({ sessionId, runId, status: 'completed' }));
  assert.equal(orch.eventBus.resolveEffectiveRunId(runId), successor);
  assert.equal(orch.eventBus.deferredRuns.has(runId), false);
  assert.equal((await wait(orch, runId)).results[0].runId, successor);
});

test('P1-03 cross-phase steer(interrupt) racing into verifying stays queued without cancelling verification', async t => {
  const agentHold = Promise.withResolvers();
  const promoteEntered = Promise.withResolvers();
  const promoteHold = Promise.withResolvers();
  const verifyEntered = Promise.withResolvers();
  const verifyHold = Promise.withResolvers();
  let agentTurns = 0;
  const f = await fixture(t, async () => {
    agentTurns += 1;
    if (agentTurns === 1) await agentHold.promise;
    return { status: 'completed', finalText: 'turn ' + agentTurns };
  });
  const call = f.db.call.bind(f.db);
  t.mock.method(f.db, 'call', async (method, args) => {
    const res = await call(method, args);
    if (method === 'promoteQueuedFollowUp') {
      promoteEntered.resolve();
      await promoteHold.promise;
    } else if (method === 'beginVerification') {
      verifyEntered.resolve();
      await verifyHold.promise;
    }
    return res;
  });
  const ref = await f.run([ok]);
  await until(async () => (await f.db.call('getSession', { sessionId: ref.sessionId }))?.backendSessionId === 'thread');
  const steerPromise = dispatchFollowUp(f.orch, {
    operation: 'steer', sessionId: ref.sessionId, prompt: 'queued-not-cancelled', fallback: 'interrupt'
  });
  await promoteEntered.promise;
  agentHold.resolve();
  await verifyEntered.promise;
  promoteHold.resolve();
  const steerRes = await steerPromise;
  assert.equal(steerRes.mode, 'queued');
  assert.equal(steerRes.steered, false);
  assert.equal(f.orch.activeRuns.get(ref.runId)?.executionPhase, 'verifying');
  verifyHold.resolve();
  const settled = await f.finish(ref);
  assert.equal(settled.status, 'completed');
  assert.equal(settled.verification?.status, 'passed');
  const secondRun = await until(async () => {
    const [row] = await sessions(f.db);
    return row.latestRunId !== ref.runId && row.latestRunStatus === 'completed' && row.latestRunId;
  });
  assert.ok(secondRun);
  assert.equal(agentTurns, 2);
});

test('P1-08 CdpHostBridge sets trusted antigravity hostKind for both direct and proxied runs.verify', async t => {
  const { db, orch, run, finish } = await fixture(t);
  const { runId: agyRun } = await finish(await run([ok], { ownerKey: '' }));
  const { runId: codexRun } = await finish(await run([ok], { ownerKey: 'codex' }));
  const directBridge = new CdpHostBridge({ orchestrator: orch, eventBus: orch.eventBus });
  const replies = [];
  const captureSession = { sendRpcReply: (_id, reply) => { replies.push(reply); } };
  await directBridge._handleRpc(captureSession, {
    id: 1, method: 'runs.verify', params: { runId: agyRun, hostKind: 'workbench' }
  }, 1);
  assert.equal(replies.at(-1)?.verification?.status, 'passed');
  await directBridge._handleRpc(captureSession, {
    id: 2, method: 'runs.verify', params: { runId: codexRun, hostKind: 'workbench' }
  }, 1);
  assert.equal(replies.at(-1)?.code, 'host-scope-denied');
  const forwarded = [];
  const proxyBridge = new CdpHostBridge({
    orchestrator: { activeRuns: { size: 0 } },
    remote: async (method, payload) => {
      forwarded.push({ method, payload });
      return directBridge.invoke(payload, { hostKind: payload.hostKind });
    }
  });
  await proxyBridge._handleRpc(captureSession, {
    id: 3, method: 'runs.verify', params: { runId: agyRun, hostKind: 'workbench' }
  }, 1);
  assert.equal(forwarded[0].method, 'ui.rpc');
  assert.equal(forwarded[0].payload.hostKind, 'antigravity');
  assert.equal(replies.at(-1)?.verification?.status, 'passed');
  await proxyBridge._handleRpc(captureSession, {
    id: 4, method: 'runs.verify', params: { runId: codexRun, hostKind: 'workbench' }
  }, 1);
  assert.equal(forwarded[1].payload.hostKind, 'antigravity');
  assert.equal(replies.at(-1)?.code, 'host-scope-denied');
});
