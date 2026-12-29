import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { duplexPair, PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { getDataPaths, getDefaultPluginDataDir, getPluginRoot } from '../src/shared/constants.mjs';
import { HOST_META_AUDIT_KEY } from '../src/shared/host-contract.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { OwnerLock } from '../src/core/owner-lock.mjs';
import { busy, canStop, watchIdle } from '../src/core/service-life.mjs';
import { createBuiltinMacAgentHost } from '../src/mac-agent-host/index.mjs';
import { publishEndpoint, readEndpoint } from '../src/mac-agent-host/discovery.mjs';
import { MacAgentHostController } from '../src/backends/gemini-desktop/mac-agent-controller.mjs';
import { MacAgentEventsTailer } from '../src/backends/gemini-desktop/mac-agent-client.mjs';

const native = process.platform === 'darwin' ? test : test.skip;
const settings = (hostMode, extra) => ({ platforms: { 'gemini-desktop': { hostMode, ...extra } } });

function directory(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'b3c-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Prefer real loopback. Under a bind-denying sandbox only replace the socket
// pair, keeping the built bridge, Node HTTP parsers and native hostsys intact.
async function network(t) {
  const server = net.createServer();
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await new Promise(resolve => server.close(resolve));
    t.diagnostic('Real loopback TCP');
    return;
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
  }
  t.diagnostic('listen EPERM: HTTP over duplexPair');
  const listeners = new Map(), sockets = new Set();
  let port = 30000;
  t.mock.method(http.Server.prototype, 'listen', function(options, callback) {
    const bound = options.port || port++;
    listeners.set(bound, this);
    this.address = () => ({ port: bound });
    const connections = new Set();
    this.on('connection', socket => {
      connections.add(socket);
      socket.once('close', () => connections.delete(socket));
    });
    this.close = done => { listeners.delete(bound); setImmediate(done); };
    this.closeIdleConnections = this.closeAllConnections = () => {
      for (const socket of connections) socket.destroy();
    };
    queueMicrotask(callback);
    return this;
  });
  t.mock.method(net, 'createConnection', options => {
    const [client, peer] = duplexPair();
    for (const stream of [client, peer]) {
      sockets.add(stream);
      for (const key of ['setTimeout', 'setNoDelay', 'setKeepAlive', 'ref', 'unref']) stream[key] = () => stream;
      stream.destroySoon = () => stream.end();
    }
    client.on('close', () => peer.destroy());
    peer.on('close', () => client.destroy());
    const listener = listeners.get(options.port);
    if (!listener) {
      // A stale endpoint during hot restart behaves like a closed TCP port.
      queueMicrotask(() => client.destroy(Object.assign(Error('Connection refused'), { code: 'ECONNREFUSED' })));
      return client;
    }
    listener.emit('connection', peer);
    queueMicrotask(() => client.emit('connect'));
    return client;
  });
  syncBuiltinESMExports();
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

async function bridge(host, options = { bridgeDir: host.bridgeDir }) {
  const bundle = join(getPluginRoot(), 'dist', 'mac-agent-bridge.mjs');
  assert.deepEqual(readFileSync(host.bridgePath), readFileSync(bundle));
  const { runBridge } = await import(bundle);
  const input = new PassThrough(), output = new PassThrough();
  const lines = createInterface({ input: output })[Symbol.asyncIterator]();
  const done = runBridge({ input, output, ...options });
  let id = 0;
  async function rpc(method, params) {
    input.write(JSON.stringify({ jsonrpc: '2.0', method, id: ++id, params }) + '\n');
    const reply = JSON.parse((await lines.next()).value);
    assert.equal(reply.id, id);
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    return reply.result;
  }
  await rpc('initialize', { protocolVersion: '2025-03-26' });
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return { rpc, close: async () => { input.end(); await done; output.end(); } };
}

function service(host) {
  return { macAgentHost: host, isOwner: true, orchestrator: {}, db: { call: async () => 0 },
    udsSockets: new Set(), sseClients: new Set(), wakeupManager: { batches: new Map() } };
}

native('built bridge, host tools, direct events, two delivery paths, audit and conditional residency', { timeout: 30000 }, async t => {
  await network(t);
  const home = directory(t);
  const host = createBuiltinMacAgentHost({ home, dataDir: home, bridgeDir: join(home, 'custom-bridge') });
  const controller = new MacAgentHostController({ home, builtinHost: host, env: {}, externalClient: { issueRun: assert.fail } });
  const d = service(host);
  let client;
  try {
    const status = await controller.resolveStatus();
    assert.equal(status.mode, 'builtin', status.error);
    assert.equal(status.armed, false);
    assert.equal(status.portMode, 'dynamic');
    const endpoint = readEndpoint(host.bridgeDir);
    assert.equal(endpoint.port, status.port);
    assert.ok(!JSON.stringify(status).includes(endpoint.token));
    publishEndpoint(host.bridgeDir, { ...endpoint, instanceId: 'stale-instance' });
    assert.equal((await controller.verifyBridgeConnectivity()).ok, false);
    publishEndpoint(host.bridgeDir, { ...endpoint, token: 'x'.repeat(43) });
    const badProof = await controller.verifyBridgeConnectivity();
    assert.equal(badProof.ok, false);
    assert.match(badProof.error, /identity/);
    publishEndpoint(host.bridgeDir, endpoint);
    const verified = await controller.verifyBridgeConnectivity();
    assert.equal(verified.ok, true, verified.error);
    assert.equal(verified.hostsysAbi, 1);
    assert.equal(verified.bridgeProtocol, 1);
    assert.equal(verified.bridgeEpoch, undefined);
    assert.equal(controller.snapshot({ connectorSetup: true }).bridgeInitializations, 0);
    assert.equal(host.activitySnapshot().activeSessions, 0);
    await assert.rejects(controller.issueRun({ runId: 'early' }), { code: 'host-not-connected' });

    client = await bridge(host);
    assert.equal(host.armed, true);
    const setup = controller.snapshot({ connectorSetup: true });
    assert.equal(setup.bridgeEpoch, host.instanceId);
    assert.equal(setup.bridgeInitializations, 1);
    assert.equal((await client.rpc('tools/list')).tools.length, 18);
    assert.equal(host.activitySnapshot().activeSessions, 1);
    assert.equal(host.hasBlockingWork(), false);
    assert.equal(busy(d, { idle: true }), true);
    assert.equal(await canStop(d, { admin: true }), true);
    let stopped = false;
    d.stop = () => { stopped = true; };
    const timer = watchIdle(d, 30);
    await delay(130);
    clearInterval(timer);
    assert.equal(stopped, false);

    const ids = [];
    async function call(name, args = {}, error = false) {
      const result = await client.rpc('tools/call', { name, arguments: args });
      assert.equal(result.isError, error, result.content[0].text);
      ids.push(result._meta[HOST_META_AUDIT_KEY]);
      return result.content;
    }
    const data = async (...args) => JSON.parse((await call(...args))[0].text);
    assert.equal((await data('host_info')).hostsys_abi, 1);
    await call('host_info', { unexpected: 1 }, true);
    const shell = data('run_shell', { command: 'sleep 0.4; printf ready' });
    for (let i = 0; i < 50 && !host.activitySnapshot().foreground; i++) await delay(5);
    assert.equal(host.activitySnapshot().inFlightCalls, 1);
    assert.ok(host.activeProcessGroups().size > 0);
    assert.equal(busy(d, { admin: true }), true);
    assert.equal((await shell).output, 'ready');
    assert.equal((await data('run_shell', { command: 'exit 9' }, true)).exit_code, 9);
    const job = await data('job_start', { command: 'sleep 0.4' });
    assert.ok(host.activeProcessGroups().has(job.pid));
    assert.equal(busy(d, { admin: true }), true);
    for (let i = 0; i < 100 && host.activitySnapshot().activeJobs; i++) await delay(25);
    assert.equal(host.hasBlockingWork(), false);

    const cwd = join(home, 'workspace'), outboxDir = join(home, 'outbox');
    mkdirSync(cwd);
    mkdirSync(outboxDir);
    const runId = 'delivery', nonce = 'a'.repeat(32);
    const issued = await controller.issueRun({ runId, cwd, outboxDir, delivery: { taskId: 'task', turn: 1, nonce } });
    assert.equal(issued.hostMode, 'builtin');
    assert.equal(issued.receipt_bound, true);
    assert.equal(await canStop(d, { admin: true }), false);
    const token = { _run_token: issued.run_token }, events = [];
    const sub = controller.subscribeRunEvents({ runId, onVerifiedEvent(event) {
      events.push(event);
      if (events.length === 1) throw Error('listener failed');
      return Promise.reject(Error('async listener failed'));
    } });
    sub.start();
    const path = join(cwd, 'file.txt');
    await data('fs_write', { ...token, path, content: 'direct' });
    assert.deepEqual(events.map(event => event.phase), ['start', 'end']);
    assert.equal(sub.poll(), false);
    assert.equal((await data('run_shell', { ...token, command: 'sleep 0.1; printf run' })).output, 'run');
    const miss = await data('fs_search', { ...token, path, query: 'not-in-file' });
    assert.equal(miss.exit_code, 1);
    assert.equal(miss.match_count, 0);
    assert.equal(events.at(-1).status, 'ok');
    assert.equal(JSON.parse(readFileSync(host.audit.path, 'utf8').trim().split('\n').at(-1)).status, 'ok');
    const other = await controller.issueRun({ runId: 'other', cwd });
    await data('host_info', { _run_token: other.run_token });
    assert.equal(controller.snapshot().sharedSessions, 1);
    assert.equal((await controller.revokeRun('other')).state, 'drained');
    assert.equal((await data('fs_read', { ...token, path })).lines[0].text, 'direct');
    const imagePath = join(cwd, 'pixel.gif'), gif = 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
    writeFileSync(imagePath, Buffer.from(gif, 'base64'));
    const image = await call('fs_read', { ...token, path: imagePath });
    assert.deepEqual(image[0], { type: 'image', data: gif, mimeType: 'image/gif' });
    assert.equal('_image' in JSON.parse(image[1].text), false);
    assert.equal((await data('subagent_complete', { ...token, handoff_nonce: nonce, result: 'first' })).accepted, true);
    assert.equal(readFileSync(join(outboxDir, 'RESULT.md'), 'utf8'), 'first');
    const next = 'b'.repeat(32);
    assert.deepEqual(controller.rotateDelivery(runId, { taskId: 'task', turn: 2, nonce: next }), { rotated: true });
    const done = join(outboxDir, 'DONE.json');
    const content = JSON.stringify({ task_id: 'task', turn: 2, status: 'completed', handoff_nonce: next, result_markdown: 'second' });
    await call('fs_write', { path: done, content, overwrite: true }, true);
    assert.equal(existsSync(done), false);
    await data('fs_write', { path: done, content, overwrite: false });
    assert.equal(readFileSync(done, 'utf8'), content);
    assert.deepEqual(events.filter(e => e.receipt_sha256).map(e => e.delivery_kind), ['run', 'handoff']);
    assert.equal(events.at(-1).receipt_sha256, createHash('sha256').update(content).digest('hex'));
    assert.equal(sub.stats().verifiedEvents, events.length);
    await sub.stop();
    const audit = readFileSync(host.audit.path, 'utf8');
    assert.deepEqual(audit.trim().split('\n').map(line => JSON.parse(line).id), ids);
    assert.ok(!audit.includes(issued.run_token) && !audit.includes(next));
    await controller.onSettingsUpdated(settings('external'));
    assert.equal((await controller.renewRun(runId)).status, 'active');
    assert.equal((await controller.getRunStatus(runId)).status, 'active');
    await client.close();
    client = null;
    assert.equal((await controller.revokeRun(runId)).state, 'drained');
    assert.equal(controller.snapshot().mode, 'external');
    assert.equal(host.requiresResidency, false);
    assert.equal(existsSync(join(host.bridgeDir, 'endpoint.json')), false);
    await controller.onSettingsUpdated(settings('builtin', {
      hostConnectorId: 'desktop-tools', hostPort: endpoint.port, hostStrictSession: true
    }));
    const restarted = controller.snapshot();
    assert.equal(restarted.port, endpoint.port, restarted.error);
    assert.equal(restarted.portMode, 'fixed');
    assert.equal(restarted.connectorId, 'desktop-tools');
    assert.equal(host.runs.hostStrictSession, true);
    assert.notEqual(host.instanceId, endpoint.instanceId);
    assert.equal(restarted.armed, false);
    await assert.rejects(controller.issueRun({ runId: 'new-instance' }), { code: 'host-not-connected' });
  } finally {
    await client?.close();
    await controller.close();
  }
});

test('auto pins a legacy installation even when health fails, keeps external routing through unconfirmed revoke', async t => {
  const home = directory(t);
  const legacy = join(home, '.mac-agent-mcp');
  mkdirSync(legacy);
  let drained = false;
  const externalClient = {
    health: async () => ({ ok: false, error: 'offline' }),
    issueRun: async ({ runId }) => ({ run_id: runId, run_token: 'external-token', run_secret: 'secret' }),
    renewRun: async () => 'renewed', getRunStatus: async () => 'pinned',
    revokeRun: async () => ({ state: 'drained', still_alive: 0, in_flight_calls: drained ? 0 : 1 })
  };
  const host = createBuiltinMacAgentHost({ home, dataDir: home, hostsys: null });
  const c = new MacAgentHostController({ home, builtinHost: host, externalClient, env: {} });
  assert.equal((await c.resolveStatus()).mode, 'external');
  rmSync(legacy, { recursive: true });
  assert.equal((await c.resolveStatus({ force: true })).mode, 'external');
  assert.equal(host.requiresResidency, false);
  const runId = 'ext';
  assert.equal((await c.issueRun({ runId })).hostMode, 'external');
  assert.ok(c.subscribeRunEvents({ runId }) instanceof MacAgentEventsTailer);
  await c.onSettingsUpdated(settings('builtin'));
  assert.deepEqual(c.rotateDelivery(runId, {}), { rotated: false, external: true });
  await c.revokeRun(runId);
  assert.equal(await c.getRunStatus(runId), 'pinned');
  assert.equal(await c.renewRun(runId), 'renewed');
  drained = true;
  await c.revokeRun(runId);
  await assert.rejects(c.getRunStatus(runId), /Unknown/);
  assert.equal(c.snapshot().mode, 'unavailable');
  await assert.rejects(c.issueRun({ runId: 'fail' }), /hostsys/);
  await assert.rejects(host.start(), { code: 'hostsys-unavailable' });
  assert.equal(existsSync(host.bridgeDir), false);
});

test('auto also recognizes a launch agent without an installation directory', async t => {
  const home = directory(t);
  const dir = join(home, 'Library/LaunchAgents');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'local.mac-agent-mcp.plist'), '');
  const c = new MacAgentHostController({ home, env: {} });
  assert.equal((await c.resolveStatus()).mode, 'external');
  assert.equal(c.snapshot().fallbackReason, 'legacy-installation');
});

test('owner epoch is fenced on release and reacquisition', t => {
  const lock = new OwnerLock(join(directory(t), 'owner.lock.db'));
  try {
    const { ownerEpoch } = lock.tryAcquire();
    lock.assertHeld(ownerEpoch);
    lock.release();
    assert.throws(() => lock.assertHeld(ownerEpoch), { code: 'owner-lock-lost' });
    lock.tryAcquire();
    assert.throws(() => lock.assertHeld(ownerEpoch), { code: 'owner-lock-lost' });
  } finally { lock.release(); }
});

test('daemon test and custom-backend guards leave idle shutdown enabled', async t => {
  const dataDir = directory(t);
  const daemon = options => new SubagentsDaemon({ dataDir, standalone: true, allowTestPeers: true, ...options });
  const d = daemon({ backends: { codex: {} }, enableMacAgentHost: true });
  assert.equal(d.enableMacAgentHost, false);
  mkdirSync(d.paths.runtimeDir, { recursive: true });
  mkdirSync(d.paths.stateDir, { recursive: true });
  t.mock.method(d, '_startUdsServer', async () => {});
  try {
    assert.equal(await d._tryBecomeOwner(), true);
    assert.equal(d.macAgentHost.running, false);
    assert.equal(d.macAgentHost.requiresResidency, false);
    d.idleTimer = watchIdle(d, 50);
    for (let i = 0; i < 100 && !d.stopping; i++) await delay(25);
    assert.equal(d.stopping, true);
    await d.stopPromise;
    assert.equal(d.ownerLock.held, false);
  } finally { await d.stop(); }
  if (!process.env.AGY_SUBAGENTS_MAC_HOST_MODE) assert.equal(daemon({}).enableMacAgentHost, false);
});

native('owner assembly, verify RPC, launchd KeepAlive and shutdown ordering', async t => {
  await network(t);
  const dataDir = directory(t);
  const d = new SubagentsDaemon({ dataDir, standalone: true, allowTestPeers: true,
    enableMacAgentHost: true, backends: { 'gemini-desktop': {} } });
  mkdirSync(d.paths.runtimeDir, { recursive: true });
  mkdirSync(d.paths.stateDir, { recursive: true });
  // Exercise owner acquisition independently of the outer daemon's process ancestry
  // guard. Dispatch authenticated messages at the UDS handler seam.
  t.mock.method(d, '_startUdsServer', async () => {});
  try {
    assert.equal(await d._tryBecomeOwner(), true);
    const status = await d.getStatus();
    assert.equal(status.macAgentHost.mode, 'builtin', status.macAgentHost.error);
    assert.ok(status.supportedMethods.includes('macAgentHost.verify'));
    assert.equal(d.macAgentHost.requiresResidency, true);
    const result = await d.uiRouter.invoke({ method: 'macAgentHost.verify' });
    assert.equal(result.ok, true, result.error);
    let reply;
    await d._processUdsMessage({ id: 1, method: 'macAgentHost.verify' }, {
      isAuthenticated: () => true, getRole: () => 'sidecar-proxy', sendLine: msg => { reply = msg; }
    });
    assert.equal(reply.result.ok, true);
    assert.equal(reply.result.armed, false);
    const webRequest = new PassThrough();
    Object.assign(webRequest, { method: 'POST', url: '/api/rpc',
      headers: { host: '127.0.0.1', 'x-sidecar-token': d.uiToken } });
    webRequest.end(JSON.stringify({ method: 'macAgentHost.verify' }));
    let webReply;
    await d._handleHttp(webRequest, {
      writeHead(code) { assert.equal(code, 200); }, end(body) { webReply = JSON.parse(body); }
    });
    assert.equal(webReply.ok, true);
    assert.equal(webReply.armed, false);
    const preferences = await d.uiRouter.invoke({ method: 'panel.preferences' });
    assert.equal(preferences.macAgentHost.port, status.macAgentHost.port);
    assert.equal(preferences.macAgentHost.armed, false);
    const order = [];
    for (const [target, method] of [[d.orchestrator, 'shutdown'], [d.macAgentHost, 'stop'], [d.db, 'close'], [d.ownerLock, 'release']]) {
      const original = target[method].bind(target);
      t.mock.method(target, method, (...args) => { order.push(method); return original(...args); });
    }
    writeFileSync(join(d.paths.stateDir, 'service.json'), JSON.stringify({ label: 'local.agy-subagents.test-mac', keepAlive: true }));
    t.mock.method(d, '_spawnHandoff', assert.fail);
    const upgrade = await d._maybeAutoUpgradeOnIdle({ manual: true });
    assert.equal(upgrade.restarting, true, upgrade.reason);
    await d.stop();
    assert.deepEqual(order, ['shutdown', 'stop', 'close', 'release']);
    assert.equal(existsSync(join(status.macAgentHost.endpointDir, 'endpoint.json')), false);
  } finally { await d.stop(); }
});

native('persisted bridge-armed survives daemon hot-restart for same connectorId and stays fail-closed on doctor or connector change', { timeout: 20000 }, async t => {
  await network(t);
  const home = directory(t);
  const bridgeDir = join(home, 'stable-bridge');
  const first = createBuiltinMacAgentHost({ home, dataDir: home, bridgeDir, connectorId: 'mac-agent-host-next', ownerEpoch: 1 });
  let client;
  try {
    await first.start();
    assert.equal(first.armed, false);
    // Doctor probe must never arm the host or persist bridge-armed.json.
    const bundle = join(getPluginRoot(), 'dist', 'mac-agent-bridge.mjs');
    const { runBridge } = await import(bundle);
    const dIn = new PassThrough(), dOut = new PassThrough();
    const dLines = createInterface({ input: dOut })[Symbol.asyncIterator]();
    const dDone = runBridge({ input: dIn, output: dOut, bridgeDir });
    dIn.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'agy-doctor', version: '1.0.0' } } }) + '\n');
    const dInit = JSON.parse((await dLines.next()).value);
    assert.equal(dInit.error, undefined);
    dIn.end();
    await dDone;
    dOut.end();
    assert.equal(first.armed, false);
    assert.equal(existsSync(join(home, 'state', 'mac-agent-host', 'bridge-armed.json')), false);

    // Real bridge connection arms and persists bridge-armed.json.
    client = await bridge(first);
    assert.equal(first.armed, true);
    assert.equal(first.armedSource, 'live');
    assert.equal(existsSync(join(home, 'state', 'mac-agent-host', 'bridge-armed.json')), true);

    // Hot-restart: stop old host, start fresh host with new instanceId/port on same connectorId + bridgeDir.
    // Idle bridge stays open and transparently reconnects on the next tool call.
    await first.stop();
    const second = createBuiltinMacAgentHost({ home, dataDir: home, bridgeDir, connectorId: 'mac-agent-host-next', ownerEpoch: 2 });
    const controller = new MacAgentHostController({
      home, builtinHost: second, env: {}, externalClient: { issueRun: assert.fail },
      settings: settings('builtin', { hostConnectorId: 'mac-agent-host-next' })
    });
    try {
      const st = await controller.resolveStatus();
      assert.equal(st.armed, true);
      assert.equal(st.armedSource, 'persisted');
      const issued = await controller.issueRun({ runId: 'after-restart', cwd: home });
      assert.equal(issued.hostMode, 'builtin');
      const res = await client.rpc('tools/call', { name: 'host_info', arguments: { _run_token: issued.run_token } });
      assert.equal(res.isError, false);
      assert.equal(JSON.parse(res.content[0].text).hostsys_abi, 1);
      assert.equal((await controller.revokeRun('after-restart')).state, 'drained');

      // Changing connectorId must fail closed (armed = false) until that connector connects.
      await controller.onSettingsUpdated(settings('builtin', { hostConnectorId: 'mac-agent-host' }));
      assert.equal(controller.snapshot().armed, false);
      await assert.rejects(controller.issueRun({ runId: 'new-connector', cwd: home }), { code: 'host-not-connected' });
    } finally {
      await controller.close();
    }
  } finally {
    await client?.close();
    await first.stop();
  }
});

native('official legacy continuity requires trusted artifacts, ownership and a matching record', async t => {
  await network(t);
  const cases = [
    'inherit', 'removed', 'tampered', 'lost-lock', 'no-record', 'no-lock', 'wrong-id', 'future',
    'custom-root', 'forged', 'symlink', 'record-link', 'record-mode', 'oversized', 'unsafe-dir',
    'redirected-parent', 'newer-endpoint', 'invalid-version', 'missing-epoch',
    'replaced-endpoint', 'removed-record', 'verify-recheck', 'wrong-path',
    'repair-endpoint', 'forged-restarts', 'forged-unrelated', 'sibling-dir'
  ];
  for (const scenario of cases) await t.test(scenario, async sub => {
    const base = directory(sub);
    const home = join(base, 'home');
    const root = scenario === 'custom-root' ? join(home, 'custom') : getDefaultPluginDataDir(home);
    const paths = getDataPaths(root, { home });
    if (scenario === 'sibling-dir') paths.legacyBridgeDir = join(base, 'home-other', 'runtime', 'mac-agent-bridge');
    const dir = paths.legacyBridgeDir;
    const script = join(dir, 'bridge.mjs');
    const state = join(paths.stateDir, 'mac-agent-host');
    const file = join(state, 'bridge-armed.json');
    mkdirSync(state, { recursive: true, mode: 0o700 });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const source = join(getPluginRoot(), 'dist', 'mac-agent-bridge.mjs');
    const marker = '// /mcp/identify X-Bridge-Instance-Id';
    const unknown = scenario.startsWith('forged') || scenario === 'sibling-dir';
    if (scenario === 'symlink') symlinkSync(source, script);
    else writeFileSync(script, unknown ? marker : readFileSync(source), { mode: 0o700 });
    if (scenario === 'unsafe-dir') chmodSync(dir, 0o777);
    if (scenario === 'redirected-parent') {
      const parent = join(home, '.gemini');
      renameSync(parent, parent + '-elsewhere');
      symlinkSync(parent + '-elsewhere', parent);
    }
    const record = JSON.stringify({
      v: scenario === 'invalid-version' ? 2 : 1, connectorId: scenario === 'wrong-id' ? 'other' : 'mac-agent-host',
      bridgeDir: ['wrong-path', 'forged-unrelated'].includes(scenario) ? join(home, 'elsewhere') : dir,
      ownerEpoch: scenario === 'future' ? 99 : scenario === 'missing-epoch' ? undefined : 1,
      armedAt: new Date().toISOString()
    }) + (scenario === 'oversized' ? ' '.repeat(17000) : '');
    if (scenario !== 'no-record') writeFileSync(file, record, { mode: 0o600 });
    if (scenario === 'record-link') {
      writeFileSync(file + '.target', record, { mode: 0o600 });
      rmSync(file);
      symlinkSync(file + '.target', file);
    }
    if (scenario === 'record-mode') chmodSync(file, 0o644);
    if (['newer-endpoint', 'sibling-dir'].includes(scenario)) publishEndpoint(dir, {
      ownerEpoch: scenario === 'sibling-dir' ? 1 : 3, port: 31000, token: 'a'.repeat(43), instanceId: 'other', buildId: 'other'
    });
    const lock = new OwnerLock(paths.ownerLockDb);
    assert.equal(lock.tryAcquire().acquired, true);
    lock.release();
    assert.equal(lock.tryAcquire().ownerEpoch, 2);
    const host = createBuiltinMacAgentHost({ home, dataPaths: paths, ownerEpoch: 2,
      ownerLock: scenario === 'no-lock' ? undefined : lock });
    const controller = new MacAgentHostController({ home, builtinHost: host, env: {},
      settings: settings('builtin', { hostConnectorId: 'mac-agent-host' }) });
    try {
      const status = await controller.resolveStatus();
      assert.equal(status.ok, true, status.error);
      const inherit = ['inherit', 'removed', 'tampered', 'lost-lock', 'replaced-endpoint',
        'removed-record', 'verify-recheck', 'repair-endpoint'].includes(scenario);
      assert.equal(status.legacyContinuityEligible, inherit);
      assert.equal(status.armedSource, inherit ? 'legacy-inherited' : 'none');
      const checked = await controller.verifyBridgeConnectivity();
      assert.equal(checked.serviceOk, true, checked.error);
      assert.equal(checked.armed, inherit);
      assert.equal(checked.armedSource, status.armedSource);
      if (['no-record', 'forged', 'forged-restarts'].includes(scenario)) assert.equal(existsSync(file), false);
      else assert.equal(readFileSync(file, 'utf8'), record);
      if (scenario === 'sibling-dir') {
        assert.equal(readFileSync(script, 'utf8'), marker);
        assert.equal(readEndpoint(dir).instanceId, 'other');
      }
      if (scenario === 'forged-unrelated') assert.deepEqual(readFileSync(script), readFileSync(source));
      if (scenario === 'forged-restarts') {
        assert.deepEqual(readFileSync(script), readFileSync(source));
        for (let restart = 0; restart < 2; restart++) {
          await host.stop();
          lock.release();
          host.ownerEpoch = lock.tryAcquire().ownerEpoch;
          await host.start();
          assert.equal(host.armedSource, 'none');
          assert.equal(existsSync(file), false);
          await assert.rejects(controller.issueRun({ runId: 'blocked', cwd: home }), { code: 'host-not-connected' });
        }
        const client = await bridge(host);
        await client.close();
        assert.equal(host.armedSource, 'live');
        assert.equal(JSON.parse(readFileSync(file)).bridgeDir, host.bridgeDir);
        return;
      }
      if (scenario === 'repair-endpoint') {
        const ep = readEndpoint(host.bridgeDir);
        publishEndpoint(host.bridgeDir, { ...ep, instanceId: 'replaced' });
        const result = host.ensureBridgeArtifacts({ repair: true });
        assert.equal(result.repaired, true);
        assert.deepEqual(readEndpoint(host.bridgeDir), ep);
        assert.equal(host.armedSource, 'none');
        assert.equal(host.legacyContinuityEligible, false);
      }
      if (scenario === 'inherit') {
        const run = await controller.issueRun({ runId: 'continued', cwd: home });
        assert.equal(run.hostMode, 'builtin');
        await controller.revokeRun('continued');
        const client = await bridge(host, {
          env: { HOME: home }, home, scriptUrl: pathToFileURL(script).href, stderr: new PassThrough()
        });
        await client.close();
        assert.equal(controller.snapshot().armedSource, 'live');
        assert.equal(JSON.parse(readFileSync(file)).bridgeDir, host.bridgeDir);
        return;
      }
      if (scenario === 'removed') rmSync(script);
      if (scenario === 'tampered') writeFileSync(script, '// /mcp/identify X-Bridge-Instance-Id');
      if (scenario === 'lost-lock') lock.release();
      if (scenario === 'removed-record') rmSync(file);
      if (scenario === 'replaced-endpoint') {
        const ep = readEndpoint(host.bridgeDir);
        publishEndpoint(host.bridgeDir, { ...ep, token: 'x'.repeat(43) });
      }
      if (scenario === 'verify-recheck') {
        rmSync(script);
        const result = await controller.verifyBridgeConnectivity();
        assert.equal(result.serviceOk, true);
        assert.equal(result.armed, false);
        assert.equal(result.legacyContinuityEligible, false);
      }
      await assert.rejects(controller.issueRun({ runId: 'blocked', cwd: home }), { code: 'host-not-connected' });
      assert.equal(controller.snapshot().armedSource, 'none');
      assert.equal(controller.snapshot().legacyContinuityEligible, false);
    } finally {
      try {
        if (scenario === 'lost-lock') await assert.rejects(controller.close(), { code: 'owner-lock-lost' });
        else await controller.close();
      } finally { lock.release(); }
    }
  });
});
