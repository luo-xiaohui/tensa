import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { busy } from '../src/core/service-life.mjs';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { duplexPair } from 'node:stream';
import { createInterface } from 'node:readline';
import { setImmediate as tick } from 'node:timers/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';
import { DbClient } from '../src/db/client.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { watchRuns } from '../src/core/run-watch.mjs';
import { createClaudeNotifications, createCodexNotifications, notificationSummary } from '../src/core/claude-notifications.mjs';
import { verifyHostChain } from '../src/shared/peer-auth.mjs';
import { claudeHintPath, notificationHintPath, createDaemonClient } from '../src/shared/daemon-client.mjs';
import { createServiceControl } from '../src/shared/service-control.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { runCodexHook } from '../src/cli/codex-hook.mjs';
import { runClaudeHook } from '../src/cli/claude-hook.mjs';
import { runWait } from '../src/cli/wait.mjs';

function temp(t) {
  const paths = getDataPaths(mkdtempSync(join(tmpdir(), 'c1-')));
  mkdirSync(paths.runtimeDir);
  t.after(() => rmSync(paths.root, { force: true, recursive: true }));
  return paths;
}

async function registered(bus, count) {
  const deadline = Date.now() + 3000;
  while (bus.waits.size !== count && Date.now() < deadline) await tick();
  assert.equal(bus.waits.size, count);
}

async function fixture(t) {
  const paths = temp(t);
  const db = new DbClient({ dbPath: paths.stateDb, backupsDir: paths.backupsDir, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  const sql = new DatabaseSync(paths.stateDb);
  t.after(async () => { sql.close(); await db.close(); });
  assert.equal(sql.prepare('pragma user_version').get().user_version, 8);
  for (const [session, owner, conv] of [['s','claude','a'], ['u','claude','b'], ['v','codex','a']]) {
    sql.prepare(`INSERT INTO sessions(session_id,owner_key,conversation_id,backend,cwd,effective_cwd,
      permission,start_fingerprint_json,created_at,updated_at) VALUES(?,?,?,'codex','/same','/same','read-only','{}',1,1)`).run(session,owner,conv);
  }
  for (const [run, session, status] of [['r','s','completed'], ['next','s','running'], ['other','u','failed'], ['foreign','v','completed']]) {
    sql.prepare(`INSERT INTO runs(run_id,session_id,turn,backend,status,permission,created_at,ended_at,final_text)
      VALUES(?,?,?,'codex',?,'read-only',1,?,'secret')`).run(run, session, run === 'next' ? 2 : 1, status, status === 'running' ? null : Date.now());
  }
  return { paths, db, sql, eventBus: new EventBus(db), get wakeupManager() { throw Error('unexpected wake mutation'); } };
}

test('infinite waits have no timer and cancellation removes them immediately', async () => {
  const bus = new EventBus();
  for (const timeoutMs of [null, Infinity]) {
    const result = bus.waitForRuns({ waitId: 'w', runIds: ['r'], timeoutMs });
    assert.equal(bus.waits.get('w').timer, null);
    assert.equal(bus.cancelWait('w'), true);
    assert.equal(bus.waits.size, 0);
    assert.equal((await result).reason, 'cancelled');
  }
});

test('watch enforces whole-set ownership, hides held terminals and follows persistent links', async t => {
  const orch = await fixture(t);
  const query = (runIds, mode = 'all', ownerKey = 'claude') => watchRuns(orch, { runIds, mode }, { ownerKey, waitId: 'w' });
  for (const id of ['missing', 'foreign']) await assert.rejects(query(['r', id]), { code: 'target-unavailable' });
  const terminal = { scope: 'terminal', allowGlobalWatch: true, ownerKey: null };
  const foreign = peer => watchRuns(orch, { runIds: ['foreign'] }, peer);
  for (const peer of [{}, { ownerKey: null }, { ...terminal, scope: 'host' }, { ...terminal, allowGlobalWatch: false }])
    await assert.rejects(foreign(peer), { code: 'target-unavailable' });
  assert.equal((await foreign(terminal)).satisfied, true);
  assert.equal((await query(['r','next'], 'any')).satisfied, true);
  orch.sql.exec("INSERT INTO session_wake_holds(session_id,from_run_id,created_at,updated_at) VALUES('s','r',1,1)");
  assert.deepEqual((await query(['r'])).pending, ['r']);
  const waiting = watchRuns(orch, { runIds: ['r'], timeoutMs: null }, { ownerKey: 'claude', waitId: 'w' });
  await registered(orch.eventBus, 1);
  orch.sql.exec("DELETE FROM session_wake_holds; INSERT INTO run_links VALUES('r','next','s','steer','',1)");
  orch.eventBus.rebindRun('r', 'next');
  orch.sql.exec("UPDATE runs SET status='failed', ended_at=42 WHERE run_id='next'");
  orch.eventBus.notifyRunStatus('next','failed');
  const result = await waiting;
  assert.deepEqual(result.results, [{ runId: 'r', effectiveRunId: 'next', sessionId: 's', backend: 'codex', status: 'failed', endedAt: 42 }]);
  assert.equal(result.reason, 'settled');
  orch.eventBus.reboundRuns.clear();
  assert.deepEqual((await query(['r'])).results, result.results);
  orch.sql.exec("INSERT INTO run_links VALUES('next','foreign','s','queued','',2)");
  await assert.rejects(query(['r']), { code: 'target-unavailable' });
});

test('restricted roles bind verified ancestry and retain recursion barriers', () => {
  const peer = { pid: 10, ppid: 9, path: '/node', startUs: 20, uid: 501 };
  const inspect = pid => ({ ...peer, path: pid === 8 ? '/Applications/Claude' : '/bin/zsh', pid, ppid: pid === 7 ? 1 : pid - 1, hostKind: pid === 8 ? 'claude' : '', pgid: pid });
  for (const role of ['cli-wait','claude-hook']) {
    const verify = overrides => verifyHostChain(peer, { role, inspect, ...overrides });
    assert.equal(verify().ownerKey, 'claude');
    assert.equal(verify({ daemonPid: 7 }).ok, false);
    assert.equal(verify({ blockedGroups: new Set([9]) }).ok, false);
    assert.equal(verify({ inspect: pid => ({ ...inspect(pid), hostKind: '', ppid: pid - 1 }) }).ok, false);
    assert.equal(verify({ inspect: pid => ({ ...inspect(pid), hostKind: '' }) }).ok, false);
    const terminal = verify({ inspect: pid => ({ ...inspect(pid), path: '/bin/zsh', hostKind: '' }) });
    assert.equal(terminal.ok, role === 'cli-wait');
    if (terminal.ok) {
      assert.equal(terminal.ownerKey, null);
      assert.equal(terminal.scope, 'terminal');
      assert.equal(terminal.allowGlobalWatch, true);
      assert.equal(verify().scope, 'host');
      assert.equal(verify().allowGlobalWatch, false);
    }
    for (const bad of [{ path: '/tmp/unknown' }, { path: '/tmp/zsh' }, { path: '/bin/zsh', signatureValid: false }]) {
      const rejected = verify({ inspect: pid => ({ ...inspect(pid), hostKind: '', ...(pid === 8 && bad) }) });
      assert.equal(rejected.code, 'peer-denied');
    }
    const methods = ['runs.watch','runs.watchCancel','notifications.claim','notifications.ack','subagent_read','subagent_abort','daemon.drain','cancel_wait'];
    assert.deepEqual(methods.filter(m => SubagentsDaemon.prototype._isMethodAllowedForRole(role,m)),
      role === 'cli-wait' ? methods.slice(0,2) : methods.slice(2,4));
  }
});

test('watch cancellation is connection scoped even with identical client wait IDs', async t => {
  const orch = await fixture(t);
  const daemon = new SubagentsDaemon({ dataDir: orch.paths.root });
  Object.assign(daemon, { orchestrator: orch, eventBus: orch.eventBus });
  const ctx = connectionId => ({ connectionId, getRole: () => 'cli-wait', isAuthenticated: () => true,
    socket: {}, getPeer: () => ({ ownerKey: 'claude' }), activeWaitIds: new Set(), cancelledWaitIds: new Set(), sendLine() {} });
  const a = ctx('a'), b = ctx('b');
  const progress = [];
  a.sendLine = msg => { if (msg.type === 'wait_progress') progress.push(msg); };
  const invoke = (context, method) => daemon._processUdsMessage({ id: 1, method, params: { waitId: 'w', runIds: ['next'], timeoutMs: context === a ? 5000 : null } }, context);
  const tasks = [invoke(a,'runs.watch'), invoke(b,'runs.watch')];
  await registered(orch.eventBus, 2);
  assert.deepEqual(progress, [{ id: 1, type: 'wait_progress', observed: true }]);
  await invoke(a,'runs.watchCancel');
  assert.deepEqual([...orch.eventBus.waits.keys()], ['b:w']);
  await invoke(b,'runs.watchCancel');
  await Promise.all(tasks);
  assert.equal(orch.eventBus.waits.size, 0);
});

function capture(paths, extra = {}) {
  const out = [], err = [];
  return { paths, out, err, env: {}, stdout: { write: line => out.push(line) }, stderr: { write: line => err.push(line) }, ...extra };
}

test('CLI validation, daemon-off and capability errors use stable JSON exit codes', async t => {
  const io = capture(temp(t));
  for (const args of [[], ['r','--interval','5'], ['--no'], ['r','--mode','first'], ['../r'], Array(17).fill('r'),
    ['r','--timeout','2147483648'], ['r','--timeout','-1']]) {
    assert.equal((await runWait([...args,'--json'],io)).exitCode, 2);
  }
  assert.equal((await runWait(['r','--json'],io)).exitCode, 4);
  assert.equal((await runWait(['r','--json'],{ ...io, env: { TENSA_SUBAGENT_RUN_ID: 'r' } })).exitCode, 5);
  assert.equal((await runWait(['r','--json'],{ ...io, createClient: () => ({ connect: async () => ({}), close() {} }) })).exitCode, 5);
  for (const line of io.out) assert.equal(JSON.parse(line).schemaVersion, 1);
});

test('UDS watch negotiates role, reconnects, preserves order and emits progress separately', async t => {
  const paths = temp(t);
  const frames = [];
  t.mock.method(net, 'createConnection', path => {
    assert.equal(path, paths.daemonSock);
    const [client, socket] = duplexPair();
    queueMicrotask(() => client.emit('connect'));
    createInterface({ input: socket }).on('line', line => {
      const msg = JSON.parse(line);
      frames.push(msg);
      const send = obj => socket.write(JSON.stringify(obj) + '\n');
      if (msg.type === 'hello') return send({ type: 'hello_ack', role: msg.role, ok: true, capabilities: { watchV1: true } });
      if (frames.length === 2) return client.destroy();
      send({ id: msg.id, type: 'wait_progress', runId: 'r', text: 'secret' });
      send({ id: msg.id, ok: true, result: { reason: 'settled', satisfied: true, ready: ['r'], results: [{ runId: 'r', status: 'failed' }] } });
    });
    return client;
  });
  const io = capture(paths);
  const result = await runWait(['r','z','r','--mode','any','--watch','--json'],io);
  assert.equal(result.exitCode, 0);
  assert.equal(io.out.length, 1);
  assert.deepEqual(JSON.parse(io.out[0]),result.data);
  assert.deepEqual(io.err.map(line => JSON.parse(line)), [{ type: 'progress', runId: 'r' }]);
  assert.deepEqual(frames.map(f => f.role ?? f.method), ['cli-wait','runs.watch','cli-wait','runs.watch']);
  assert.deepEqual(frames[3].params.runIds, ['r','z']);
  assert.equal(frames[3].params.timeoutMs, null);
});

test('SIGINT, SIGTERM and timeout cancel only the observer', async () => {
  for (const [signal, code] of [['SIGINT',130],['SIGTERM',143],['timeout',124]]) {
    const signals = new EventEmitter(), calls = [];
    const io = capture({}, { signals, createClient: () => ({
      connect: async () => ({ capabilities: { watchV1: true } }),
      watchRuns() { if (signal !== 'timeout') queueMicrotask(() => signals.emit(signal)); return new Promise(() => {}); },
      async request(method) { calls.push(method); }, close() {}
    }) });
    const args = signal === 'timeout' ? ['--timeout','15'] : [];
    assert.equal((await runWait(['r','--watch','--json',...args],io)).exitCode, code);
    assert.deepEqual(calls,['runs.watchCancel']);
    assert.equal(signals.listenerCount('SIGINT'), 0);
  }
});

test('notifications isolate conversations, lease atomically, persist stamps and suppress retrieved IDs', async t => {
  const { paths, db, sql } = await fixture(t);
  const store = createClaudeNotifications({ paths, db });
  const hint = claudeHintPath(paths, 'a');
  await store.onTerminal('foreign');
  assert.equal(existsSync(hint), false);
  await store.onTerminal('r');
  assert.ok(existsSync(hint));
  const request = { conversationId: 'a' };
  const claims = (await Promise.all([store.claim(request),store.claim(request)])).filter(Boolean);
  assert.equal(claims.length, 1);
  const [{ leaseId, summary }] = claims;
  assert.match(summary,/SUBAGENT_OUTPUT_BEGIN:.*\nr 已完成/);
  assert.doesNotMatch(summary,/secret|foreign|other|same/);
  assert.equal((await store.ack({ conversationId: 'b', leaseId })).acked, false);
  assert.ok((await store.ack({ ...request, leaseId })).acked);
  assert.equal(await createClaudeNotifications({ paths, db }).claim(request), null);
  sql.exec("UPDATE runs SET status='failed' WHERE run_id='r'");
  assert.match((await store.claim(request)).summary,/失败/);
  await store.markRetrieved(['other']);
  assert.equal(await store.claim({ conversationId: 'b' }), null);
  const dir = join(paths.stateDir,'notifications','claude-v1');
  assert.equal(statSync(dir).mode & 0o777,0o700);
  for (const file of readdirSync(dir)) {
    assert.match(file,/^[0-9a-f]{24}\.json$/);
    assert.equal(statSync(join(dir,file)).mode & 0o777,0o600);
  }
  const many = notificationSummary(Array.from({ length: 10 }, (_, i) => ({ runId: 'r'.repeat(127) + i, status: 'completed' })));
  assert.ok(Buffer.byteLength(many) <= 1024);
  assert.match(many,/另有 7 项/);
});

test('Claude hook short circuits and acknowledges only after safe delivery', async t => {
  const paths = temp(t), calls = [];
  const event = { session_id: 'a', hook_event_name: 'UserPromptSubmit' };
  const options = { paths, env: {}, output: line => calls.push(JSON.parse(line)),
    createClient: (_, opts) => {
      calls.push(opts);
      return { connect: async () => ({ capabilities: { claudeNotificationsV1: true } }),
        async request(method) { calls.push(method); return { summary: 'ok', leaseId: 'l' }; }, close() {} };
    } };
  await runClaudeHook(event,options);
  for (const file of [paths.daemonSock, claudeHintPath(paths, 'a')]) writeFileSync(file,'');
  const stop = { ...event, hook_event_name: 'Stop' };
  for (const item of [{}, { ...event, agent_id: 'x' }, stop]) await runClaudeHook(item,options);
  await runClaudeHook({ ...stop, stop_hook_active: true },{ ...options, allowStop: true });
  await runClaudeHook(event,{ ...options, env: { TENSA_SUBAGENT_DEPTH: '1' } });
  assert.deepEqual(calls,[]);
  await runClaudeHook(event,options);
  await runClaudeHook(stop,{ ...options, allowStop: true });
  assert.deepEqual(calls[0], { role: 'claude-hook', autoActivate: false, handshakeTimeoutMs: 25 });
  assert.deepEqual(calls.slice(1,4), ['notifications.claim',{ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'ok' } },'notifications.ack']);
  assert.deepEqual(calls.slice(5),['notifications.claim',{ decision: 'block', reason: 'ok' },'notifications.ack']);
});

test('service identity includes epoch, PID and process start; passive UDS never activates', async t => {
  const control = createServiceControl({ inspect: () => ({ startUs: 123 }) });
  const owner = { standalone: true, pid: 10, ownerEpoch: 2, startUs: 123 };
  assert.ok(control.matchesOwner(owner,10,2));
  assert.ok(!control.matchesOwner(owner,10,1));
  assert.ok(!control.matchesOwner(owner,11,2));
  assert.ok(!control.matchesOwner({ ...owner, startUs: 124 },10,2));
  const paths = temp(t);
  mkdirSync(paths.stateDir);
  writeFileSync(join(paths.stateDir,'service.json'),'invalid');
  const client = createDaemonClient(paths,{ autoActivate: false });
  await assert.rejects(client.connect(),{ code: 'daemon-unavailable' });
  client.close();
});

test('hook has a standalone lightweight bundle and rules fit budget', async () => {
  assert.ok(readFileSync('rules/AGENTS.md','utf8').length <= 6440);
  assert.match(readFileSync('scripts/build.mjs','utf8'), /src\/cli\/claude-hook\.mjs'\),\s+outfile: resolve\(ROOT, 'dist\/claude-hook\.mjs'/);
  const { metafile } = await build({ entryPoints: ['src/cli/claude-hook.mjs'], format: 'esm', platform: 'node',
    bundle: true, write: false, metafile: true, target: 'node24' });
  assert.doesNotMatch(Object.keys(metafile.inputs).join('\n'),/manager\.mjs|node_modules|src\/(core|backends|db)\//);
});

test('closing a connection releases all its observers without touching the run', async t => {
  const orch = await fixture(t);
  const daemon = new SubagentsDaemon({ dataDir: orch.paths.root });
  orch.cancelWait = id => orch.eventBus.cancelWait(id);
  Object.assign(daemon, { orchestrator: orch, eventBus: orch.eventBus });
  const [server, client] = duplexPair();
  const dispatch = daemon._processUdsMessage.bind(daemon);
  daemon._processUdsMessage = async (message, ctx) => {
    if (!ctx.isAuthenticated()) return ctx.setAuthenticated({ role: 'cli-wait', ownerKey: 'claude' });
    return dispatch(message, ctx);
  };
  daemon._handleUdsConnection(server);
  client.write('{"type":"hello"}\n');
  await tick();
  for (const waitId of ['first', 'second']) {
    client.write(JSON.stringify({ id: waitId, method: 'runs.watch',
      params: { waitId, timeoutMs: null, runIds: ['next'], reportProgress: true } }) + '\n');
  }
  await registered(orch.eventBus, 2);
  server.destroy();
  await tick();
  await tick();
  assert.equal(orch.eventBus.waits.size, 0);
  assert.equal(orch.eventBus.subscribers.size, 0);
  assert.equal(orch.sql.prepare("SELECT status FROM runs WHERE run_id='next'").get().status, 'running');
  client.destroy();
});

test('Claude MCP wait and read suppress only retrieved terminal runs', async t => {
  const { paths, db } = await fixture(t);
  const daemon = new SubagentsDaemon({ dataDir: paths.root });
  daemon.db = db;
  daemon.claudeNotifications = createClaudeNotifications({ paths, db });
  daemon.orchestrator = {
    wait: async () => ({ results: [{ runId: 'r', status: 'completed' }, { runId: 'next', status: 'running' }] }),
    read: async () => ({ found: true })
  };
  const ctx = { connectionId: 'mcp', getRole: () => 'mcp', isAuthenticated: () => true,
    socket: {}, getPeer: () => ({ ownerKey: 'claude', hostKind: 'claude' }),
    activeWaitIds: new Set(), cancelledWaitIds: new Set(), sendLine: msg => assert.equal(msg.ok, true) };
  await daemon._processUdsMessage({ id: 1, method: 'subagent_wait', params: { runIds: ['r', 'next'] } }, ctx);
  await daemon._processUdsMessage({ id: 2, method: 'subagent_read', params: { runId: 'other', section: 'output' } }, ctx);
  for (const conversationId of ['a', 'b']) assert.equal(await daemon.claudeNotifications.claim({ conversationId }), null);
});

test('drain rechecks PID before signaling and fences owner replacement with the exclusive lock', async t => {
  const paths = temp(t);
  const db = new DatabaseSync(paths.ownerLockDb);
  t.after(() => db.close());
  db.exec('BEGIN EXCLUSIVE');
  writeFileSync(join(paths.runtimeDir, 'owner.epoch'), '2');
  const owner = { pid: 42, standalone: true, startUs: 123, ownerEpoch: 2 };
  const signals = [];
  const control = createServiceControl({ platform: 'darwin', inspect: () => ({ startUs: 123 }),
    signal(pid, name) { signals.push([pid, name]); db.exec('ROLLBACK'); } });
  let pid = 42;
  await assert.rejects(control.drainOwner({ paths, owner, launchPid: () => pid++ }), /Unexpected active owner/);
  assert.equal(signals.length, 0);
  const fence = await control.drainOwner({ paths, owner, launchPid: () => 42 });
  try {
    assert.deepEqual(signals, [[42,'SIGINFO']]);
    assert.throws(() => db.exec('BEGIN EXCLUSIVE'), { errcode: 5 });
  } finally { fence.close(); }

  // Delayed release under KeepAlive: short polling acquires the exclusive lock quickly instead of sleeping in 100ms SQLite busy backoff.
  db.exec('BEGIN EXCLUSIVE');
  const asyncControl = createServiceControl({ platform: 'darwin', inspect: () => ({ startUs: 123 }),
    signal() { setTimeout(() => db.exec('ROLLBACK'), 30); } });
  const startMs = Date.now();
  const fastFence = await asyncControl.drainOwner({ paths, owner, launchPid: () => 42, timeout: 2000 });
  try {
    assert.ok(Date.now() - startMs < 500, 'drainOwner should acquire released lock well before KeepAlive respawn');
  } finally { fastFence.close(); }

  // Epoch change while waiting fails fast instead of stalling for full timeout.
  db.exec('BEGIN EXCLUSIVE');
  const racedControl = createServiceControl({ platform: 'darwin', inspect: () => ({ startUs: 123 }),
    signal() { setTimeout(() => writeFileSync(join(paths.runtimeDir, 'owner.epoch'), '3'), 20); } });
  const raceStart = Date.now();
  await assert.rejects(
    racedControl.drainOwner({ paths, owner, launchPid: () => 42, timeout: 5000 }),
    /Running owner changed or did not drain cleanly/
  );
  assert.ok(Date.now() - raceStart < 500, 'drainOwner should detect owner epoch change without waiting for full timeout');
  db.exec('ROLLBACK');
});

test('hook expires a hung claim silently and discards any late reply', async t => {
  const paths = temp(t), claim = Promise.withResolvers();
  for (const file of [paths.daemonSock, claudeHintPath(paths, 'a')]) writeFileSync(file,'');
  let closed = false;
  const output = [];
  await runClaudeHook({ session_id: 'a', hook_event_name: 'UserPromptSubmit' }, {
    paths, env: {}, output: line => output.push(line), createClient: () => ({
      connect: async () => ({ capabilities: { claudeNotificationsV1: true } }),
      request: () => claim.promise, close() { closed = true; }
    })
  });
  assert.equal(closed, true);
  claim.resolve({ leaseId: 'late', summary: 'late' });
  await tick();
  assert.deepEqual(output, []);
});

test('a restored hold can release a terminal row without a new status event', async t => {
  const orch = await fixture(t);
  orch.sql.exec("INSERT INTO session_wake_holds(session_id,from_run_id,created_at,updated_at) VALUES('s','r',1,1)");
  const watching = watchRuns(orch, { runIds: ['r'], timeoutMs: null }, { waitId: 'restore', ownerKey: 'claude' });
  await registered(orch.eventBus, 1);
  assert.equal(orch.eventBus.runStates.size, 0);
  orch.sql.exec("DELETE FROM session_wake_holds");
  orch.eventBus.releaseDeferredRun('r');
  assert.equal(orch.eventBus.waits.size, 0);
  const result = await watching;
  assert.equal(result.reason, 'settled');
  assert.deepEqual(result.ready, ['r']);
});

test('admin drain disconnects observers and keeps blocking waits and real work busy', async t => {
  const { db, eventBus, paths } = await fixture(t);
  const daemon = new SubagentsDaemon({ dataDir: paths.root });
  const activeRuns = new Set();
  Object.assign(daemon, { db, eventBus, orchestrator: { db, eventBus, activeRuns }, wakeupManager: { batches: new Map() } });
  const frames = [];
  const task = daemon._processUdsMessage({
    id: 1, method: 'runs.watch', params: { waitId: 'watch', runIds: ['next'], timeoutMs: null }
  }, { connectionId: 'c', getRole: () => 'cli-wait', isAuthenticated: () => true,
    getPeer: () => ({ scope: 'host', ownerKey: 'claude' }), socket: {}, activeWaitIds: new Set(),
    cancelledWaitIds: new Set(), sendLine: msg => frames.push(msg) });
  await registered(eventBus, 1);
  const adminBusy = () => busy(daemon, { admin: true });
  assert.equal(adminBusy(), false);
  activeRuns.add('next');
  assert.equal(adminBusy(), true);
  activeRuns.clear();
  const blocking = eventBus.waitForRuns({ waitId: 'mcp', runIds: ['next'], waitMs: null });
  assert.equal(adminBusy(), true);
  assert.equal(eventBus.activeBlockingWaitCount(), 1);
  daemon._beginDrain();
  await task;
  assert.equal(frames.at(-1).error.code, 'daemon-stopping');
  assert.deepEqual([...eventBus.waits.keys()], ['mcp']);
  eventBus.cancelWait('mcp');
  await blocking;
});

test('progress after A → B → C always names the original input', async t => {
  const orch = await fixture(t);
  const progress = [];
  const controller = new AbortController();
  const task = watchRuns(orch, { runIds: ['next'], timeoutMs: null }, {
    ownerKey: 'claude', waitId: 'chain', onProgress: p => progress.push(p), isCancelled: () => controller.signal.aborted
  });
  await registered(orch.eventBus, 1);
  const bus = orch.eventBus;
  bus.rebindRun('next', 'B');
  bus.notifyRunStatus('B', 'running');
  bus.rebindRun('B', 'C');
  bus.notifyRunStatus('B', 'completed');
  bus.emitStatusLine('C', 'private');
  assert.deepEqual(progress, [{ runId: 'next' }, { runId: 'next' }]);
  controller.abort();
  bus.cancelWait('chain');
  await assert.rejects(task, { code: 'cancelled' });
  await bus.flush();
});

test('unstable snapshots stop at the retry or time limit and use the client RPC timeout', async t => {
  const eventBus = new EventBus();
  let reads = 0, now = 0;
  t.mock.method(Date, 'now', () => now);
  const db = { async call(method) {
    if (method === 'resolveWaitRuns') return [{ original: 'r', runId: 'r' }];
    eventBus.holdRevision++;
    reads++;
    now += 10;
    return [{ runId: 'r', ownerKey: '' }];
  } };
  for (const timeoutMs of [0, null, 5]) {
    reads = 0;
    await assert.rejects(watchRuns({ db, eventBus }, { runIds: ['r'], timeoutMs }, { ownerKey: '' }),
      { code: 'target-unavailable' });
    assert.equal(reads, timeoutMs === 5 ? 1 : 16);
  }
  const client = createDaemonClient({}, { createTransport: () => ({ request: (_, params, opts) => opts?.timeout }) });
  assert.equal(client.watchRuns({ timeoutMs: 0 }), undefined);
  assert.equal(client.watchRuns({ timeoutMs: 0 }, { timeout: 500 }), 500);
  assert.equal(client.watchRuns({ timeoutMs: null }), null);
});

test('each recovered observation resets the 15 second offline window and backoff', async t => {
  let now = 0, connects = 0;
  t.mock.method(Date, 'now', () => now);
  const budgets = [];
  const lost = () => { throw Object.assign(Error(), { code: 'connection-lost' }); };
  const io = capture({}, { createClient: (_, opts) => ({
    async connect() {
      budgets.push(opts.handshakeTimeoutMs);
      if (++connects > 1) now += 8500;
      return { capabilities: { watchV1: true } };
    },
    async watchRuns(_, { onProgress }) {
      if (connects === 4) return { reason: 'settled' };
      if (connects === 2) onProgress({ runId: 'r' });
      if (connects === 3) onProgress({ observed: true });
      return lost();
    },
    close() {}
  }) });
  assert.equal((await runWait(['r', '--watch'], io)).exitCode, 0);
  assert.deepEqual(budgets, [10000, 10000, 10000, 10000]);
  assert.equal(io.err.length, 1);
});

test('current symlink executes the actual bundled Claude hook in a child process', async t => {
  const paths = temp(t);
  const version = join(paths.root, 'versions/1.2.0');
  mkdirSync(join(version, 'dist'), { recursive: true });
  symlinkSync('versions/1.2.0', join(paths.root, 'current'));
  await build({ entryPoints: ['src/cli/claude-hook.mjs'], outfile: join(version, 'dist/claude-hook.mjs'),
    format: 'esm', platform: 'node', bundle: true, target: 'node24' });
  for (const file of [paths.daemonSock, claudeHintPath(paths, 'a')]) writeFileSync(file, '');
  // Observe the connection attempt without opening a real daemon socket in the sandbox.
  const preload = "import net from 'node:net'; net.createConnection = path => { console.log(path); throw Error(); };";
  const child = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
    join(paths.root, 'current/dist/claude-hook.mjs')], {
    env: { TENSA_DATA_DIR: paths.root }, encoding: 'utf8', timeout: 5000,
    input: JSON.stringify({ session_id: 'a', hook_event_name: 'UserPromptSubmit' })
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), paths.daemonSock);
});

test('hint refresh isolates conversations, skips held or replaced rows and collects stale files', async t => {
  const { paths, db, sql } = await fixture(t);
  const a = claudeHintPath(paths, 'a'), b = claudeHintPath(paths, 'b');
  assert.match(a, /claude-notify-[0-9a-f]{24}\.hint$/);
  writeFileSync(a, '');
  utimesSync(a, 1, 1);
  const store = createClaudeNotifications({ paths, db });
  store.gc();
  assert.equal(existsSync(a), false);
  await store.onTerminal('other');
  sql.exec("INSERT INTO session_wake_holds(session_id,from_run_id,created_at,updated_at) VALUES('s','r',1,1)");
  await store.onTerminal('r');
  assert.equal(existsSync(a), false);
  assert.equal(await store.claim({ conversationId: 'a' }), null);
  sql.exec('DELETE FROM session_wake_holds');
  await store.onTerminal('r');
  assert.ok(existsSync(a));
  sql.exec("INSERT INTO run_links VALUES('r','next','s','steer','',1)");
  assert.equal(await store.claim({ conversationId: 'a' }), null);
  assert.equal(existsSync(a), false);
  assert.ok(existsSync(b));
  await store.markRetrieved(['other']);
  assert.equal(existsSync(b), false);
  sql.exec('DELETE FROM run_links');
  const twoDaysAgo = Date.now() - 48 * 3600 * 1000;
  sql.exec(`UPDATE runs SET ended_at = ${twoDaysAgo} WHERE run_id = 'r'`);
  const restarted = createClaudeNotifications({ paths, db });
  restarted.gc();
  await restarted.rebuildHints();
  assert.deepEqual([existsSync(a), existsSync(b)], [true, false]);
  const eightDaysAgo = Date.now() - 8 * 86400 * 1000;
  sql.exec(`UPDATE runs SET ended_at = ${eightDaysAgo} WHERE run_id = 'r'`);
  rmSync(a, { force: true });
  await restarted.rebuildHints();
  assert.equal(existsSync(a), false);
  sql.exec(`UPDATE runs SET ended_at = ${Date.now()} WHERE run_id = 'r'`);
  await restarted.rebuildHints();
  assert.equal(existsSync(a), true);
  const claim = await store.claim({ conversationId: 'a' });
  await store.ack({ conversationId: 'a', leaseId: claim.leaseId });
  assert.equal(existsSync(a), false);
  writeFileSync(paths.daemonSock, '');
  let connections = 0;
  for (const session_id of ['a', 'b']) await runClaudeHook({ session_id, hook_event_name: 'UserPromptSubmit' },
    { paths, env: {}, createClient() { connections++; } });
  assert.equal(connections, 0);
});

test('a 39ms claim stays silent and output crossing 40ms retains a separate bounded ack window', async t => {
  const paths = temp(t);
  for (const file of [paths.daemonSock, claudeHintPath(paths, 'a')]) writeFileSync(file, '');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  for (const age of [39, 32, 30]) {
    const calls = [];
    const task = runClaudeHook({ session_id: 'a', hook_event_name: 'UserPromptSubmit' }, {
      paths, env: {}, output() { calls.push('output'); t.mock.timers.tick(10); },
      createClient: () => ({
        connect: async () => ({ capabilities: { claudeNotificationsV1: true } }),
        async request(method) {
          calls.push(method);
          if (method === 'notifications.claim') {
            t.mock.timers.tick(age);
            return { leaseId: 'lease', summary: 'summary' };
          }
          return new Promise(resolve => { if (age === 32) setTimeout(() => { calls.push('acked'); resolve(); }, 19); });
        },
        close() { calls.push('close'); }
      })
    });
    await tick();
    if (age !== 39) {
      assert.deepEqual(calls, ['notifications.claim', 'output', 'notifications.ack']);
      t.mock.timers.tick(19);
      await tick();
      if (age === 30) {
        assert.equal(calls.includes('close'), false);
        t.mock.timers.tick(1);
      }
    }
    await task;
    assert.deepEqual(calls, ['notifications.claim', ...(age === 39 ? [] : ['output', 'notifications.ack']),
      ...(age === 32 ? ['acked'] : []), 'close']);
  }
});

test('MCP prompt, diff and a run finishing during a partial read preserve notifications', async t => {
  const { paths, db, sql } = await fixture(t);
  const daemon = new SubagentsDaemon({ dataDir: paths.root });
  daemon.db = db;
  const retrieved = [], responses = [];
  daemon.claudeNotifications = { async markRetrieved(ids) { retrieved.push(...ids); } };
  daemon.orchestrator = { async read({ runId }) {
    if (runId === 'next') sql.prepare("UPDATE runs SET status='completed', ended_at=? WHERE run_id='next'").run(Date.now());
    return { found: true, text: '' };
  } };
  const ctx = { connectionId: 'mcp', getRole: () => 'mcp', isAuthenticated: () => true,
    socket: {}, getPeer: () => ({ ownerKey: 'claude', hostKind: 'claude' }), sendLine: msg => responses.push(msg) };
  const read = (runId, section) => daemon._processUdsMessage({ id: 1, method: 'subagent_read', params: { runId, section } }, ctx);
  await read('r', 'prompt');
  await read('r', 'diff');
  await read('next', 'output');
  assert.deepEqual(retrieved, []);
  for (const section of ['output', 'verify', 'handoff']) await read('r', section);
  assert.deepEqual(retrieved, ['r', 'r', 'r']);
  assert.equal(responses.length, 6);
  for (const frame of responses) assert.equal(frame.ok, true, JSON.stringify(frame.error));
});

test('Codex hook requires a Codex ancestor, keeps recursion barriers and can only claim/ack', () => {
  const role = 'codex-hook', daemon = SubagentsDaemon.prototype;
  const peer = { pid: 10, ppid: 9, path: '/node', uid: 501, startUs: 20 };
  const inspect = pid => ({ ...peer, pid, ppid: pid === 8 ? 1 : 8, pgid: pid,
    path: pid === 9 ? '/bin/sh' : '/codex', hostKind: pid === 8 ? 'codex' : '' });
  const verify = opts => verifyHostChain(peer, { role, inspect, ...opts });
  assert.equal(verify().ownerKey, 'codex');
  assert.equal(verify({ blockedGroups: new Set([8]) }).ok, false);
  for (const hostKind of ['claude', '', 'agy'])
    assert.equal(verify({ inspect: pid => ({ ...inspect(pid), hostKind: pid === 8 ? hostKind : '' }) }).ok, false);
  for (const method of ['notifications.claim', 'notifications.ack']) assert.ok(daemon._isMethodAllowedForRole(role, method));
  for (const method of ['notifications.wait', 'runs.watch', 'subagent_read', 'ui.rpc'])
    assert.equal(daemon._isMethodAllowedForRole(role, method), false);
});

test('Codex PostToolUse skips children, waits only briefly and acks only after writing context', async t => {
  const paths = temp(t), calls = [], claim = { leaseId: 'L', summary: 'r 已完成' };
  const event = { session_id: 'a', hook_event_name: 'PostToolUse', tool_name: 'Bash', agent_id: null };
  const options = { paths, env: {}, output: line => calls.push(JSON.parse(line)),
    createClient: (_, opts) => {
      calls.push([opts.role, opts.autoActivate]);
      return { connect: async () => ({ capabilities: { codexNotificationsV1: true } }),
        async request(method, params) { calls.push([method, params]); return claim; }, close() {} };
    } };
  await runCodexHook(event, options);
  for (const file of [paths.daemonSock, claudeHintPath(paths, 'a')]) writeFileSync(file, '');
  await runCodexHook(event, options);
  writeFileSync(notificationHintPath(paths, 'a', 'codex'), '');
  for (const patch of [{ session_id: 'b' }, { agent_id: 'sub' }, { hook_event_name: 'Stop' }])
    await runCodexHook({ ...event, ...patch }, options);
  await runCodexHook(event, { ...options, env: { TENSA_SUBAGENT_RUN_ID: 'r' } });
  assert.deepEqual(calls, []);
  await runCodexHook(event, options);
  assert.deepEqual(calls.splice(0), [['codex-hook', false], ['notifications.claim', { conversationId: 'a' }],
    { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: claim.summary } },
    ['notifications.ack', { conversationId: 'a', leaseId: 'L' }]]);
  await runCodexHook(event, { ...options, output() { throw Error('pipe closed'); } });
  assert.equal(calls.length, 2);
  const start = Date.now();
  await runCodexHook(event, { ...options, createClient: () => ({ connect: () => new Promise(() => {}), close() {} }) });
  assert.ok(Date.now() - start < 1000);
  assert.equal(calls.length, 2);
});

test('Codex leases are separate from Claude, durable, restricted to the installed period and conversation', async t => {
  const { paths, db } = await fixture(t);
  const store = createCodexNotifications({ paths, db });
  const hint = notificationHintPath(paths, 'a', 'codex'), request = { conversationId: 'a' };
  assert.equal(await store.claim(request), null);
  const install = since => writeFileSync(join(paths.stateDir, 'install-integrations-v1.json'), JSON.stringify({ codexHook: { enabled: true, since } }));
  install(Date.now() + 1000);
  assert.equal(await store.claim(request), null);
  install(1);
  await store.onTerminal('foreign');
  assert.ok(existsSync(hint));
  assert.ok(!existsSync(claudeHintPath(paths, 'a')));
  assert.equal(await store.claim({ conversationId: 'b' }), null);
  const leases = (await Promise.all([store.claim(request), store.claim(request)])).filter(Boolean);
  assert.equal(leases.length, 1);
  const [{ summary, leaseId }] = leases;
  assert.match(summary, /foreign 已完成.*subagent_wait.*subagent_read/s);
  assert.doesNotMatch(summary, /secret|\nr 已完成|other|same/);
  assert.equal((await store.ack({ conversationId: 'b', leaseId })).acked, false);
  assert.ok((await store.ack({ ...request, leaseId })).acked);
  assert.equal(existsSync(hint), false);
  assert.equal(await createCodexNotifications({ paths, db }).claim(request), null);
  assert.match((await createClaudeNotifications({ paths, db }).claim(request)).summary, /\nr 已完成/);
});

for (const action of ['wait', 'read', 'abort']) test('daemon consumes Codex ' + action + ' without arming wake', async t => {
  const { paths, db, sql } = await fixture(t);
  writeFileSync(join(paths.stateDir, 'install-integrations-v1.json'), JSON.stringify({ codexHook: { enabled: true, since: 1 } }));
  const daemon = new SubagentsDaemon({ dataDir: paths.root });
  const runId = 'foreign';
  const codexNotifications = createCodexNotifications({ paths, db });
  Object.assign(daemon, { db, codexNotifications, claudeNotifications: createClaudeNotifications({ paths, db }),
    orchestrator: {
      wait: async () => ({ results: [{ runId, status: 'completed' }], stillRunning: ['next'] }),
      read: async () => ({ found: true }),
      abort: async () => { sql.exec("UPDATE runs SET status='cancelled' WHERE run_id='foreign'"); return {}; }
    } });
  await codexNotifications.rebuildHints();
  async function request(role, method, params) {
    let reply;
    await daemon._processUdsMessage({ id: 1, method, params }, { getRole: () => role, connectionId: 'c',
      getPeer: () => ({ hostKind: 'codex', ownerKey: 'codex' }), isAuthenticated: () => true, socket: {},
      activeWaitIds: new Set(), cancelledWaitIds: new Set(), sendLine: line => { reply = line; } });
    assert.ok(reply.ok, JSON.stringify(reply.error));
    return reply.result;
  }
  const result = await request('mcp', 'subagent_' + action, action === 'wait' ? { runIds: [runId] } : { runId });
  if (action === 'wait') assert.equal(result.wakeArmed, false);
  assert.equal(await request('codex-hook', 'notifications.claim', { conversationId: 'a', ownerKey: 'claude' }), null);
  assert.match((await request('claude-hook', 'notifications.claim', { conversationId: 'a' })).summary, /\nr 已完成/);
});

test('bundled Codex hook accepts a large tool response and sends only the session and lease to the daemon', async t => {
  const paths = temp(t);
  const outfile = join(paths.root, 'dist/codex-hook.mjs');
  const { metafile } = await build({ entryPoints: ['src/cli/codex-hook.mjs'], outfile, format: 'esm',
    platform: 'node', bundle: true, target: 'node24', metafile: true });
  assert.doesNotMatch(Object.keys(metafile.inputs).join('\n'), /manager\.mjs|node_modules|src\/(core|backends|db)\//);
  for (const file of [paths.daemonSock, notificationHintPath(paths, 'a', 'codex')]) writeFileSync(file, '');
  const preload = `
    import net from 'node:net';
    import { duplexPair } from 'node:stream';
    import { createInterface } from 'node:readline';
    net.createConnection = () => {
      const [client, socket] = duplexPair();
      queueMicrotask(() => client.emit('connect'));
      createInterface({ input: socket }).on('line', line => {
        console.error(line);
        const { type, role, id } = JSON.parse(line);
        const reply = type === 'hello' ? { type: 'hello_ack', ok: true, role, capabilities: { codexNotificationsV1: true } }
          : { id, ok: true, result: { leaseId: 'L', summary: 'r 已完成' } };
        socket.write(JSON.stringify(reply) + '\\n');
      });
      return client;
    };
  `;
  const child = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), outfile], {
    env: { HOME: paths.root, TENSA_DATA_DIR: paths.root }, timeout: 5000, encoding: 'utf8',
    input: JSON.stringify({ session_id: 'a', hook_event_name: 'PostToolUse', tool_name: 'mcp__tensa__subagent_run',
      tool_response: 'private'.repeat(20000) })
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'r 已完成' } });
  const [hello, claim, ack] = child.stderr.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(hello, { type: 'hello', role: 'codex-hook' });
  assert.deepEqual(claim, { id: claim.id, method: 'notifications.claim', params: { conversationId: 'a' } });
  assert.deepEqual(ack, { id: ack.id, method: 'notifications.ack', params: { conversationId: 'a', leaseId: 'L' } });
});

test('review: disabled Codex clears the hint on the next claim', async t => {
  const { paths, db } = await fixture(t);
  const store = createCodexNotifications({ paths, db });
  const manifest = join(paths.stateDir, 'install-integrations-v1.json');
  const hint = notificationHintPath(paths, 'a', 'codex');
  writeFileSync(manifest, JSON.stringify({ codexHook: { enabled: true, since: 1 } }));
  await store.onTerminal('foreign');
  assert.ok(existsSync(hint));
  rmSync(manifest);
  assert.equal(await store.claim({ conversationId: 'a' }), null);
  assert.equal(existsSync(hint), false);
});
