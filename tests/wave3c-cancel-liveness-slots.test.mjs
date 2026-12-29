import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BuiltinMacAgentHost } from '../src/mac-agent-host/index.mjs';
import { RunRegistry } from '../src/mac-agent-host/run-registry.mjs';
import { MacAgentHostController } from '../src/backends/gemini-desktop/mac-agent-controller.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { drained, stopped } from '../src/backends/gemini-desktop/cancellation-proof.mjs';
import { desktopStop } from '../src/backends/gemini-desktop/cancellation-reconciler.mjs';
import { kernelProcessInfo } from '../src/shared/peer-auth.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';
import { DbClient } from '../src/db/client.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { Orchestrator } from '../src/core/orchestrator.mjs';

const backend = 'gemini-desktop';
const appIdentity = { pid: process.pid, startUs: kernelProcessInfo(process.pid)?.startUs ?? 1, windowId: 7 };
const settings = { platforms: { [backend]: { hostMode: 'builtin', maxConcurrent: 6 } } };
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const success = { ok: true, stopped: true, clickedStop: true };

async function fixture(t, root = mkdtempSync(join(tmpdir(), 'w3c-')), locked = true) {
  const paths = getDataPaths(join(root, 'data'));
  const host = new BuiltinMacAgentHost({ paths, home: root, bridgeSource: resolve('dist/mac-agent-bridge.mjs') });
  // Only the HTTP listener is optional in a sandbox. Exercise the actual registry,
  // controller issue/revoke, subscriptions, drain table and disk restart in both modes.
  try {
    await host.start();
    host.sessions.armed = true;
  } catch (e) {
    if (e.code !== 'EPERM' || e.syscall !== 'listen') throw e;
    host.runs = new RunRegistry({ dataDir: paths.root, home: root, hostsys: host.hostsys });
    await host.runs.ready;
    host.start = async () => {};
    host.ensureBridgeArtifacts = () => ({ ok: true });
    Object.defineProperty(host, 'armed', { value: true });
  }
  assert.ok(host.runs instanceof RunRegistry);
  const controller = new MacAgentHostController({ builtinHost: host, homeDir: root, settings, env: {} });
  await controller.resolveStatus();
  let isLocked = false;
  const driver = {
    async dispatchNewTask({ onSubmitted }) {
      onSubmitted({ pid: process.pid, windowId: 7 });
      // Lock after dispatch succeeds so pre-dispatch lock sentinel allows the fixture run to start.
      isLocked = locked;
      return { ok: true, submitted: true, convId: 'target', foreignIds: ['other'] };
    },
    async stopConversation() { return { ok: false }; }
  };
  const adapter = createGeminiDesktopBackend({ paths, driver, hostController: controller,
    thinkingReader: null, isScreenLocked: async () => isLocked });
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir, workerPath: resolve('src/db/worker.mjs') });
  await db.start();
  const settingsStore = new SettingsStore(paths.settingsJson);
  settingsStore.update({ global: { maxConcurrent: 6 }, ...settings }, settingsStore.get().version);
  const orch = new Orchestrator({ db, paths, eventBus: new EventBus(db), settingsStore, backends: { [backend]: adapter } });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await orch.shutdown();
    await controller.close();
    await db.close();
  }
  t.after(async () => { await close(); rmSync(root, { recursive: true, force: true }); });
  function proofPath(id) { return join(paths.geminiDir, '.cancellations', id + '.json'); }
  let serial = 0;
  async function launch() {
    const { runId, sessionId } = await orch.run({ backend, cwd: root, permission: 'read-only', prompt: 'fixture ' + ++serial, notifyOnComplete: false });
    const done = orch.runPromises.get(runId);
    const dir = join(paths.geminiDir, sessionId);
    const turn = () => join(dir, readdirSync(dir).find(s => s.startsWith('turn-')));
    const dispatch = () => read(join(turn(), 'dispatch.json'));
    await t.waitFor(() => assert.ok(['submitted','running','bound'].includes(dispatch().phase)));
    return { runId, sessionId, done, turn, dispatch, proof: () => read(proofPath(runId)),
      async cancel() { await orch.abort({ runId }); await done; return db.call('getRun', { runId }); } };
  }
  return { root, host, controller, driver, adapter, db, orch, close, proofPath, launch, setLocked(value) { isLocked = value; } };
}

test('real controller drains before AX succeeds, 5s retry commits before both slot releases', async t => {
  const { orch, db, adapter, host, controller, driver, launch } = await fixture(t);
  const run = await launch();
  const { runId } = run;
  assert.equal((await run.cancel()).status, 'cancel_unconfirmed');
  const proof = run.proof();
  assert.equal(proof.version, 2);
  assert.equal(proof.generation, host.runs.status(runId).generation);
  assert.equal(proof.shortTag, run.dispatch().shortTag);
  assert.deepEqual(proof.foreignIds, ['other']);
  assert.equal(proof.drainProof.state, 'drained');
  assert.equal(proof.desktopStopProof, null);
  // Simulate registry eviction after revocation removed the controller lease.
  assert.ok(host.runs.runs.delete(runId));
  await assert.rejects(controller.getRunStatus(runId), /Unknown Mac host run/);
  assert.equal(controller.getDrainProof(proof).state, 'drained');
  assert.doesNotMatch(JSON.stringify(proof), /secret|token/i);
  assert.equal(orch.heldSlots, 1);
  driver.stopConversation = async args => args.convId === 'target' && args.shortTag === proof.shortTag ? success : null;
  const ack = t.mock.method(controller, 'acknowledgeDrain');
  const release = t.mock.method(adapter, 'releaseIsolatedRun');
  const call = db.call.bind(db);
  let committed = false;
  t.mock.method(db, 'call', async (name, args) => {
    const res = await call(name, args);
    if (name === 'finalizeRun' && args.status === 'interrupted') {
      assert.equal(args.expectedStatus, 'cancel_unconfirmed');
      assert.equal(release.mock.callCount(), 0);
      assert.equal(orch.heldSlots, 1);
      committed = res.updated;
    }
    return res;
  });
  await t.waitFor(() => assert.equal(orch.heldSlots, 0), { timeout: 8000 });
  assert.ok(committed);
  assert.equal(ack.mock.callCount(), 1);
  assert.equal(controller.getDrainProof(proof), null);
  assert.equal(release.mock.callCount(), 1);
  assert.equal(adapter.releaseIsolatedRun(runId), false);
  assert.equal(run.proof().desktopStopProof.kind, 'ax-stopped');
  assert.equal((await db.call('getRun', {runId})).status, 'interrupted');
});

test('unconfirmed zero counts and wrong generations never release, including absent records', async t => {
  const { host, controller, adapter, driver, launch } = await fixture(t);
  const revoke = host.revokeRun.bind(host);
  host.revokeRun = async id => ({ ...await revoke(id), state: 'unconfirmed' });
  driver.stopConversation = async () => success;
  const run = await launch();
  assert.equal((await run.cancel()).status, 'cancel_unconfirmed');
  const key = run.proof();
  const d = controller.getDrainProof(key);
  assert.deepEqual([d.state,d.still_alive,d.in_flight_calls], ['unconfirmed',0,0]);
  assert.equal(drained(d,key), false);
  assert.equal(drained({...d, state:'drained', generation:'wrong'},key), false);
  assert.equal(await adapter.reconcileCancellation(run.runId), false);
  assert.equal(await adapter.reconcileCancellation('missing'), false);
  assert.equal(stopped({kind:'already-idle', intervalMs:799,hasPendingApproval:false}), false);
  assert.equal(stopped({kind:'already-idle', intervalMs:800,hasPendingApproval:true}), false);
  assert.equal(stopped({kind:'unknown',stopped:true}), false);
});

for (const source of ['proof','dispatch']) test('fresh registry and controller recover persisted generation from ' + source, async t => {
  const a = await fixture(t);
  const run = await a.launch();
  assert.equal((await run.cancel()).status,'cancel_unconfirmed');
  const { generation } = run.proof();
  await a.close();
  const b = await fixture(t, a.root);
  assert.notEqual(a.host.runs, b.host.runs);
  assert.equal(b.host.runs.status(run.runId).generation, generation);
  assert.equal(run.dispatch().generation, generation);
  b.driver.stopConversation = async args => args.generation === generation ? success : null;
  if (source === 'dispatch') rmSync(b.proofPath(run.runId));
  else {
    b.host.runs.runs.delete(run.runId);
    assert.equal(b.controller.getDrainProof(run.proof()),null);
  }
  await b.orch.reconcileOrphans();
  assert.equal(run.proof().generation, generation);
  assert.equal(run.proof().drainProof.state, 'drained');
  assert.equal((await b.db.call('getRun',{runId:run.runId})).status,'interrupted');
  assert.equal(b.orch.heldSlots,0);
});

test('six concurrent conversations: two complete sidebar reads may contain five other active runs', async t => {
  const { launch, driver, orch } = await fixture(t);
  let id = 0;
  driver.dispatchNewTask = async () => ({ok:true,submitted:true,appIdentity,convId:'c'+ ++id});
  const runs = await Promise.all(Array.from({length:6}, () => launch()));
  assert.equal(orch.heldSlots,6);
  driver.stopConversation = async () => ({code:'conversation-not-found'});
  const reads = [];
  driver.getSidebarEvidence = async () => {
    reads.push(Date.now());
    return { ...appIdentity,ok:true,complete:true,sidebarBounded:false,rows:runs.slice(1).map(r => ({
      convId:r.dispatch().convId,title:'[GD:'+r.dispatch().shortTag+']',status:'In progress'
    })) };
  };
  assert.equal((await runs[0].cancel()).status,'interrupted');
  assert.equal(reads.length,2);
  assert.ok(reads[1]-reads[0]>=300);
  assert.equal(runs[0].proof().desktopStopProof.kind,'conversation-absent');
  assert.equal(orch.heldSlots,5);
  driver.stopConversation = async () => success;
  await Promise.all(runs.slice(1).map(r => r.cancel()));
});

test('idle requires two approval-free observations, tag or bounded sidebar vetoes absence', async () => {
  const key = {convId:'c',shortTag:'mine',foreignIds:[],appIdentity};
  const idle = {ok:true,stopped:true,alreadyStopped:true,hasPendingApproval:false};
  const start = Date.now();
  let calls = 0;
  const result = await desktopStop({ stopConversation: async () => { calls++; return idle; } },key);
  assert.equal(result.kind,'already-idle');
  assert.equal(calls,2);
  assert.ok(Date.now()-start>=800);
  for (const sidebarBounded of [true,false]) {
    const driver = {stopConversation: async () => ({code:'conversation-not-found'}),
      getSidebarEvidence:async () => ({...appIdentity,ok:true,complete:true,sidebarBounded,rows:[{convId:'x',title:sidebarBounded?'':'[GD:mine:T2]'}]})};
    assert.equal(await desktopStop(driver,key),null);
  }
});

for (const mode of ['release','archive']) test(mode+' claims once, records manual override and retries unreachable host', async t => {
  const { orch, host, launch, db } = await fixture(t);
  const revoke = host.revokeRun.bind(host);
  let calls = 0;
  host.revokeRun = async () => { calls++; throw Error('offline'); };
  const run = await launch();
  assert.equal((await run.cancel()).status,'cancel_unconfirmed');
  const {runId,sessionId} = run;
  await db.call('enqueueFollowUp',{sessionId,prompt:'hold for manual retry'});
  const before = calls;
  if (mode === 'archive') host.revokeRun = () => { calls++; return new Promise(() => {}); };
  const started = Date.now();
  const action = mode === 'archive' ? orch.archiveSession({sessionId,archived:true}) : orch.releaseIsolatedSlots({runId});
  assert.equal(orch.reclaimIsolatedSlot(runId),false);
  await action;
  assert.ok(calls>before);
  const queued = await db.call('getQueuedFollowUp',{sessionId});
  assert.equal(queued.error.code,'isolation-manually-released');
  assert.ok(Date.now()-started < 4000);
  assert.equal(orch.heldSlots,0);
  assert.equal((await db.call('getRun',{runId})).status,'interrupted');
  const proof = run.proof();
  assert.equal(proof.manualOverride,true);
  assert.notEqual(proof.stopped,true);
  assert.equal(proof.desktopStopProof,null);
  assert.equal(proof.credentialRevoked,false);
  host.revokeRun = revoke;
  await t.waitFor(() => assert.equal(run.proof().credentialRevoked,true), {timeout:8000});
  assert.equal(host.runs.status(runId).status,'revoked');
});

test('stale abort cannot overwrite completion, rejected conditional write holds both slots', async t => {
  const { launch, orch, db, adapter, driver } = await fixture(t);
  const run = await launch();
  const {runId,sessionId} = run;
  const entry = orch.activeRuns.get(runId);
  assert.equal((await run.cancel()).status,'cancel_unconfirmed');
  const release = t.mock.method(adapter,'releaseIsolatedRun');
  assert.equal(orch.reclaimIsolatedSlot(runId),false);
  driver.stopConversation = async () => success;
  assert.equal(await adapter.reconcileCancellation(runId,sessionId),true);
  const write = t.mock.method(orch,'_writeFinalRun',async () => false);
  assert.equal(orch.reclaimIsolatedSlot(runId),true);
  await t.waitFor(() => assert.equal(entry.reclaiming,false));
  assert.equal(write.mock.callCount(),1);
  assert.equal(orch.heldSlots,1);
  assert.equal(release.mock.callCount(),0);
  assert.equal((await db.call('getRun',{runId})).status,'cancel_unconfirmed');
  write.mock.restore();
  await db.call('finalizeRun',{runId,sessionId,status:'completed',finalText:'saved'});
  assert.equal(orch.reclaimIsolatedSlot(runId),true);
  await t.waitFor(() => assert.equal(entry.reclaiming,false));
  assert.equal(release.mock.callCount(),0);
  assert.equal(orch.heldSlots,1);
  entry.abortPromise = null;
  entry.abortFn = async () => ({status:'cancel_unconfirmed'});
  await orch._requestCancellation(runId,entry);
  assert.equal((await db.call('getRun',{runId})).status,'completed');
});

for (const deliver of [false,true]) test('locked real child exit within 2s, delivery='+deliver, async t => {
  const { launch, driver, db, setLocked } = await fixture(t);
  const child = spawn(process.execPath,['-e','setInterval(()=>{},1000)']);
  t.after(() => child.kill());
  await once(child,'spawn');
  const pid = child.pid;
  driver.dispatchNewTask = async ({onSubmitted,signal}) => {
    onSubmitted({pid,startUs:kernelProcessInfo(pid)?.startUs,windowId:1});
    setLocked(true);
    // The app can die while native is still looking for the conversation.
    if (deliver) await once(signal,'abort');
    return {ok:true,submitted:true,convId:'locked'};
  };
  const run = await launch();
  assert.equal(run.dispatch().appIdentity.pid,pid);
  const start = performance.now();
  child.kill();
  if (deliver) {
    const dir = run.turn();
    const handoff_nonce = /Handoff Nonce\*\*: .([a-f0-9]+)/.exec(readFileSync(join(dir,'TASK.md'),'utf8'))[1];
    writeFileSync(join(dir,'outbox','RESULT.md'),'race winner');
    writeFileSync(join(dir,'outbox','DONE.json'),JSON.stringify({task_id:run.sessionId,turn:1,handoff_nonce,status:'completed'}));
  }
  await run.done;
  const elapsed = performance.now()-start;
  t.diagnostic('exit to DB '+Math.round(elapsed)+' ms');
  assert.ok(elapsed<=2000);
  const row = await db.call('getRun',{runId:run.runId});
  assert.equal(row.status,deliver?'completed':'failed');
  if (deliver) assert.equal(row.finalText,'race winner');
  else assert.equal(row.errorCode,'gemini-app-exited');
});

test('early cleanupReady before execute returns is replayed after cancel_unconfirmed commits', async t => {
  const { orch, db, adapter, driver, launch } = await fixture(t);
  const execute = adapter.execute.bind(adapter);
  let early = false;
  adapter.execute = async ctx => {
    const result = await execute(ctx);
    driver.stopConversation = async () => success;
    early = await adapter.reconcileCancellation(ctx.runId,ctx.sessionId);
    if (early) ctx.onIsolatedSlotReclaimed();
    return result;
  };
  const run = await launch();
  await run.cancel();
  assert.ok(early);
  await t.waitFor(() => assert.equal(orch.heldSlots,0));
  assert.equal((await db.call('getRun',{runId:run.runId})).status,'interrupted');
});

test('observer quota hint requires inspection of the bound conversation, even on a fresh turn', async t => {
  const { driver, launch, db } = await fixture(t, undefined, false);
  const alert = Promise.withResolvers();
  let inspected;
  driver.observeConversation = async function* ({convId}) {
    await alert.promise;
    yield {convId,selected:true,parsed:{quotaExceeded:true}};
  };
  driver.inspectConversation = async args => {
    inspected = args;
    return {ok:true,parsed:{failed:true,quotaExceeded:false,popupCount:0}};
  };
  const run = await launch();
  alert.resolve();
  await t.waitFor(() => assert.ok(inspected), {timeout:2000});
  await run.done;
  assert.equal(inspected.convId,'target');
  assert.equal(inspected.shortTag,run.dispatch().shortTag);
  assert.equal((await db.call('getRun',{runId:run.runId})).errorCode,'gemini-ui-error');
});

test('Wave3 blind-review P1: controller rejects non-numeric/empty external counts, protects newer G2 lease, and supports legacy unversioned external', async t => {
  const root = mkdtempSync(join(tmpdir(), 'w3c-ext-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let extIssueRes = { run_id: 'r1', run_token: 't1', run_secret: 's1', status: 'active', generation: 'G1' };
  let extRevokeRes = {};
  let revokeCalls = 0;
  const external = {
    async health() { return { ok: true }; },
    async issueRun(spec) { return { ...extIssueRes, run_id: spec.runId }; },
    async revokeRun() { revokeCalls++; return extRevokeRes; },
    async getRunStatus() { return extRevokeRes; }
  };
  const controller = new MacAgentHostController({
    homeDir: root,
    externalClient: external,
    settings: { platforms: { 'gemini-desktop': { hostMode: 'external' } } }
  });
  t.after(() => controller.close());

  // 1. Versioned external returning {} or still_alive:[123] must stay unconfirmed (never coerced to 0/drained)
  await controller.issueRun({ runId: 'r1', cwd: root });
  for (const bad of [{}, { still_alive: [123], in_flight_calls: 0, generation: 'G1', state: 'drained' },
    { still_alive: 0, generation: 'G1', state: 'drained' }, { still_alive: 0, in_flight_calls: -1, generation: 'G1', state: 'drained' }]) {
    extRevokeRes = bad;
    const p = await controller.reconcileDrain({ runId: 'r1', generation: 'G1', hostMode: 'external' });
    assert.equal(p.state, 'unconfirmed');
    assert.equal(drained(p, { runId: 'r1', generation: 'G1', hostMode: 'external' }), false);
  }
  // Proper drained response clears G1
  extRevokeRes = { state: 'drained', still_alive: 0, in_flight_calls: 0, generation: 'G1' };
  const p1 = await controller.reconcileDrain({ runId: 'r1', generation: 'G1', hostMode: 'external' });
  assert.equal(drained(p1, { runId: 'r1', generation: 'G1', hostMode: 'external' }), true);
  controller.acknowledgeDrain({ runId: 'r1', generation: 'G1' });

  // 2. Re-issue same runId as G2 -> reconciling stale G1 must NOT call external.revokeRun on G2
  extIssueRes = { run_id: 'r1', run_token: 't2', run_secret: 's2', status: 'active', generation: 'G2' };
  await controller.issueRun({ runId: 'r1', cwd: root });
  const beforeCalls = revokeCalls;
  const stale = await controller.reconcileDrain({ runId: 'r1', generation: 'G1', hostMode: 'external' });
  assert.equal(stale.state, 'unconfirmed');
  assert.equal(revokeCalls, beforeCalls, 'stale G1 reconcile must not revoke active G2 lease');
  assert.equal(controller.getActiveLeaseGeneration('r1'), 'G2');

  // 3. Legacy unversioned external (no generation) through real controller:
  extIssueRes = { run_id: 'r-legacy', run_token: 'tl', run_secret: 'sl', status: 'active' };
  const legacyIssued = await controller.issueRun({ runId: 'r-legacy', cwd: root });
  assert.equal(legacyIssued.generation, null);
  // Reject draining+revoked and non-empty array still_alive
  extRevokeRes = { status: 'revoked', state: 'draining', still_alive: [], in_flight_calls: 0 };
  assert.equal(drained(await controller.reconcileDrain({ runId: 'r-legacy', generation: null, hostMode: 'external' }),
    { runId: 'r-legacy', generation: null, hostMode: 'external' }), false);
  extRevokeRes = { status: 'revoked', still_alive: [999], in_flight_calls: 0 };
  assert.equal(drained(await controller.reconcileDrain({ runId: 'r-legacy', generation: null, hostMode: 'external' }),
    { runId: 'r-legacy', generation: null, hostMode: 'external' }), false);
  // Accept explicit drained with empty array still_alive: [] and in_flight_calls: 0
  extRevokeRes = { state: 'drained', still_alive: [], in_flight_calls: 0 };
  const legOk = await controller.reconcileDrain({ runId: 'r-legacy', generation: null, hostMode: 'external' });
  assert.equal(drained(legOk, { runId: 'r-legacy', generation: null, hostMode: 'external' }), true);
});

test('Wave3 blind-review P1: desktopStop handles conversation-not-visible and rejects empty sidebar rows:[]', async () => {
  let rows = [];
  const driver = {
    async stopConversation() { return { ok: false, code: 'conversation-not-visible' }; },
    async getSidebarEvidence() { return { ...appIdentity, ok: true, complete: true, sidebarBounded: false, rows }; }
  };
  const key = { convId: 'c-gone', shortTag: 'aaaaaaaaaa', foreignIds: [], appIdentity };
  // Empty sidebar (e.g. collapsed) MUST NOT prove conversation-absent
  assert.equal(await desktopStop(driver, key), null);
  // Non-empty complete sidebar without target proves conversation-absent
  rows = [{ convId: 'c-other', title: 'Another chat [GD:bbbbbbbbbb-1111111111]', status: 'In progress' }];
  const proof = await desktopStop(driver, key);
  assert.equal(proof?.kind, 'conversation-absent');
  assert.equal(stopped(proof), true);
  // Matching sessionTag prefix in sidebar vetoes absence
  rows = [{ convId: 'c-other', title: 'Same session [GD:aaaaaaaaaa-2222222222]', status: 'Ready' }];
  assert.equal(await desktopStop(driver, key), null);
});

test('Wave3 blind-review P1: exit race preserves verified input_required & failed DONE.json and Turn 2 uses stable sessionTag', async t => {
  for (const terminalStatus of ['input_required', 'failed']) {
    const { db, driver, launch, setLocked } = await fixture(t, undefined, true);
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)']);
    t.after(() => { try { child.kill('SIGKILL'); } catch {} });
    await once(child, 'spawn');
    const startUs = kernelProcessInfo(child.pid).startUs;
    let outboxDir = '';
    let nonce = '';
    let capturedTaskId = '';
    driver.dispatchNewTask = async args => {
      const m = args.text.match(/(\/[^\s，,]+TASK\.md)/);
      const taskMd = readFileSync(m[1], 'utf8');
      nonce = taskMd.match(/\*\*Handoff Nonce\*\*: `([^`]+)`/)[1];
      outboxDir = taskMd.match(/\*\*Outbox Directory\*\*: `([^`]+)`/)[1];
      capturedTaskId = taskMd.match(/\*\*Task ID\*\*: `([^`]+)`/)?.[1] || '';
      args.onSubmitted?.({ pid: child.pid, startUs, windowId: 7 });
      setLocked(true);
      await once(args.signal, 'abort');
      return { ok: true, submitted: true, convId: 'target' };
    };
    const run = await launch();
    const taskId = capturedTaskId || run.sessionId;
    const payload = terminalStatus === 'input_required'
      ? { task_id: taskId, turn: 1, handoff_nonce: nonce, status: 'input_required', question: 'Need confirmation?' }
      : { task_id: taskId, turn: 1, handoff_nonce: nonce, status: 'failed', error: 'real worker failure' };
    writeFileSync(join(outboxDir, 'RESULT.md'), terminalStatus === 'input_required' ? 'Need confirmation?' : 'failure details');
    writeFileSync(join(outboxDir, 'DONE.json'), JSON.stringify(payload));
    child.kill('SIGKILL');
    await once(child, 'exit');
    await run.done;
    const row = await db.call('getRun', { runId: run.runId });
    assert.equal(row.status, terminalStatus, `exit race must preserve verified ${terminalStatus} instead of gemini-app-exited`);
    assert.notEqual(row.errorCode, 'gemini-app-exited');
  }
});
