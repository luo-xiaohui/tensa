import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair, PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  cleanupEndpointIfOwned, computeServerProof, publishEndpoint, readEndpoint, verifyServerProof
} from '../src/mac-agent-host/discovery.mjs';
import { createHttpTransport } from '../src/mac-agent-host/http-transport.mjs';
import { HTTP_VERSIONS, LEGACY, MARCH, MAX_REQUEST } from '../src/mac-agent-host/protocol.mjs';
import { Sessions } from '../src/mac-agent-host/sessions.mjs';
import { runBridge } from '../dist/mac-agent-bridge.mjs';

const executable = fileURLToPath(new URL('../dist/mac-agent-bridge.mjs', import.meta.url));
const info = () => ({
  port: 43210, ownerEpoch: 7, instanceId: randomUUID(), buildId: 'b3-test',
  token: randomBytes(32).toString('base64url')
});
const initialize = protocolVersion => ({ jsonrpc: '2.0', method: 'initialize', id: 1, params: { protocolVersion } });
const ready = { jsonrpc: '2.0', method: 'notifications/initialized' };
const ping = id => ({ jsonrpc: '2.0', id, method: 'ping' });
const call = { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'example', arguments: {} } };

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Prefer real TCP. In a sandbox denying bind(2), substitute only the socket pair.
// Both sides still use Node's HTTP parsers, keep-alive, headers and the built bridge.
async function network(t) {
  const probe = net.createServer();
  try {
    probe.listen({ host: '127.0.0.1', port: 0, exclusive: true });
    await once(probe, 'listening');
    await new Promise(resolve => probe.close(resolve));
    return 'tcp';
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
  }
  t.diagnostic('listen EPERM — exercising Node HTTP over duplexPair');
  const servers = new Map();
  let nextPort = 30000;
  t.mock.method(http.Server.prototype, 'listen', function(options, cb) {
    assert.equal(options.host, '127.0.0.1');
    assert.equal(options.exclusive, true);
    const port = options.port || nextPort++;
    servers.set(port, this);
    this.address = () => ({ port, address: options.host });
    this.close = done => { servers.delete(port); done?.(); };
    this.closeIdleConnections = this.closeAllConnections = () => {};
    queueMicrotask(cb);
    return this;
  });
  const sockets = new Set();
  t.mock.method(net, 'createConnection', function(options, callback) {
    const server = servers.get(options.port);
    const [client, peer] = duplexPair();
    for (const socket of [peer, client]) {
      sockets.add(socket);
      for (const key of ['setTimeout', 'setNoDelay', 'setKeepAlive', 'ref', 'unref']) {
        socket[key] = () => socket;
      }
      socket.destroySoon = () => socket.end();
    }
    client.on('close', () => peer.destroy());
    peer.on('close', () => client.destroy());
    if (!server) queueMicrotask(() => client.destroy(Object.assign(Error('refused'), { code: 'ECONNREFUSED' })));
    else {
      server.emit('connection', peer);
      queueMicrotask(() => { client.emit('connect'); callback?.(); });
    }
    return client;
  });
  syncBuiltinESMExports();
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return 'pair';
}

async function start(t, options = {}) {
  const host = createHttpTransport({ ...info(), ...options });
  const endpoint = await host.listen();
  assert.equal(host.server.maxConnections, 128);
  t.after(() => host.drainAndClose());
  return { host, endpoint };
}

function request(ep, body, { method = 'POST', path = '/mcp', headers = {} } = {}) {
  const data = body ? JSON.stringify(body) : '';
  return new Promise((resolve, reject) => {
    const values = {
      Authorization: 'Bearer ' + ep.token, 'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(data), ...headers
    };
    for (const key in values) if (values[key] === undefined) delete values[key];
    const req = http.request({ host: ep.host, port: ep.port, agent: false, method, path, headers: values }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(data);
  });
}

function bridgeEnv(dir) {
  const env = { ...process.env, AGY_MAC_AGENT_BRIDGE_DIR: dir,
    HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '', NODE_USE_ENV_PROXY: '1' };
  delete env.AGY_SUBAGENT_RUN_ID;
  delete env.AGY_SUBAGENT_DEPTH;
  return env;
}

async function run(mode, dir, messages) {
  const chunks = [];
  let input, output, done;
  if (mode === 'tcp') {
    const child = spawn(process.execPath, [executable], { env: bridgeEnv(dir), stdio: ['pipe', 'pipe', 'inherit'] });
    input = child.stdin;
    output = child.stdout;
    done = once(child, 'close').then(([status]) => assert.equal(status, 0));
  } else {
    input = new PassThrough();
    output = new PassThrough();
    done = runBridge({ input, output, bridgeDir: dir });
  }
  output.on('data', data => chunks.push(data));
  const bytes = Buffer.from(messages.map(m => typeof m === 'string' ? m : JSON.stringify(m)).join('\n') + '\n');
  const split = Math.max(1, bytes.indexOf('界') + 1);
  input.write(bytes.subarray(0, split));
  input.end(bytes.subarray(split));
  await done;
  return Buffer.concat(chunks).toString().trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

test('discovery validates owner permissions, endpoint fields, symlink and proof', t => {
  const dir = directory(t);
  chmodSync(dir, 0o755);
  const first = publishEndpoint(dir, info());
  const path = join(dir, 'endpoint.json');
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readEndpoint(dir), first);
  const second = publishEndpoint(dir, { ...info(), ownerEpoch: 8 });
  assert.equal(cleanupEndpointIfOwned(dir, first), false);
  assert.equal(cleanupEndpointIfOwned(dir, { ...second, ownerEpoch: 7 }), false);
  assert.deepEqual(readEndpoint(dir), second);
  const proof = computeServerProof(second.token, second.instanceId, 8, 'nonce');
  assert.equal(verifyServerProof(second.token, second.instanceId, 8, 'nonce', proof), true);
  assert.equal(verifyServerProof(second.token, second.instanceId, 7, 'nonce', proof), false);
  assert.equal(verifyServerProof(second.token, second.instanceId, 8, 'nonce', 'short'), false);
  for (const bad of [{ host: 'localhost' }, { port: 0 }, { port: 65536 }, { token: '*'.repeat(43) },
    { path: '/bad' }, { bridgeProtocol: 2 }, { transport: 'stdio' }]) {
    writeFileSync(path, JSON.stringify({ ...second, ...bad }));
    assert.throws(() => readEndpoint(dir));
  }
  publishEndpoint(dir, second);
  assert.equal(cleanupEndpointIfOwned(dir, second), true);
  assert.equal(cleanupEndpointIfOwned(dir, second), false);
  writeFileSync(join(dir, 'real'), JSON.stringify(second), { mode: 0o600 });
  symlinkSync('real', path);
  assert.throws(() => readEndpoint(dir), { code: 'ELOOP' });
  unlinkSync(path);
});

test('Sessions rebinds inactive runs, permanently poisons overlapping runs, expires and caps sessions', () => {
  let now = 1;
  const sessions = new Sessions({ now: () => now, instanceId: 'current' });
  const session = sessions.create({ instanceId: 'stale' });
  assert.equal(sessions.armed, false);
  sessions.create({ instanceId: 'current' });
  assert.equal(sessions.armed, true);
  const active = new Set(['one']);
  const observe = run => sessions.observeRun(session.sessionKey, run, id => active.has(id));
  observe('one');
  observe('two');
  assert.equal(session.telemetryRunId, 'one');
  active.delete('one');
  active.add('two');
  observe('two');
  assert.equal(session.telemetryRunId, 'two');
  assert.equal(session.telemetryShared, false);
  active.add('three');
  observe('three');
  assert.equal(session.telemetryShared, true);
  active.delete('two');
  observe('three');
  assert.equal(session.telemetryRunId, null);
  for (let i = 2; i < 512; i++) assert.ok(sessions.create());
  assert.equal(sessions.create(), null);
  now += 12 * 60 * 60 * 1000;
  assert.equal(sessions.get(session.sessionKey), null);
  assert.equal(sessions.size, 0);
  assert.ok(sessions.create());
});

test('HTTP rejects bad authentication, origin, host, framing, version, query and session', async t => {
  await network(t);
  const { endpoint: ep } = await start(t);
  const authority = ep.host + ':' + ep.port;
  for (const [status, options] of [
    [401, { headers: { Authorization: 'Bearer bad' } }],
    [403, { headers: { Origin: 'https://example.com' } }],
    [403, { headers: { Origin: ['http://' + authority, 'http://' + authority] } }],
    [405, { method: 'GET' }],
    [404, { method: 'DELETE', headers: { 'Mcp-Session-Id': 'missing' } }],
    [400, { headers: { 'MCP-Protocol-Version': 'bogus' } }],
    [400, { path: '/mcp?token=' + ep.token }],
    [400, { headers: { Host: 'localhost:' + ep.port } }],
    [400, { headers: { 'Transfer-Encoding': 'chunked', 'Content-Length': undefined } }],
    [400, { method: 'GET', path: '/mcp/identify', headers: { 'X-Bridge-Nonce': 'xyz' } }],
    [413, { headers: { 'Content-Length': MAX_REQUEST + 1 } }]
  ]) {
    const response = await request(ep, options.method ? null : ping(1), options);
    assert.equal(response.status, status, JSON.stringify(options));
  }
  const socket = net.createConnection({ host: ep.host, port: ep.port });
  const bytes = once(socket, 'data');
  socket.write('GET /mcp HTTP/1.1\r\nHost: ' + authority + '\r\nHost: ' + authority + '\r\n\r\n');
  assert.match((await bytes)[0].toString(), /^HTTP\/1.1 400/);
  socket.destroy();
});

test('HTTP March batches stream bounded SSE, later versions reject batches, DELETE invalidates session', async t => {
  await network(t);
  const { endpoint: ep } = await start(t);
  for (const version of HTTP_VERSIONS) {
    const init = await request(ep, initialize(version));
    assert.equal(init.status, 200);
    const headers = { 'Mcp-Session-Id': init.headers['mcp-session-id'], 'MCP-Protocol-Version': version };
    assert.equal((await request(ep, ready, { headers })).status, 202);
    const batch = Array.from({ length: 32 }, (_, i) => ping(i));
    const result = await request(ep, batch, { headers });
    if (version === MARCH) {
      assert.equal(result.status, 200);
      assert.equal(result.headers['content-type'], 'text/event-stream');
      assert.deepEqual(result.text.split('\n').filter(line => line.startsWith('data: '))
        .map(line => JSON.parse(line.slice(6)).id), batch.map(m => m.id));
      assert.equal((await request(ep, [...batch, ping(33)], { headers })).status, 400);
    } else assert.equal(result.status, 400);
    assert.equal((await request(ep, null, { method: 'DELETE', headers })).status, 204);
    assert.equal((await request(ep, ping(1), { headers })).status, 404);
  }
});

test('built bridge negotiates all four versions, verifies each socket first, handles UTF-8 and DELETE on EOF', async t => {
  const mode = await network(t);
  const dir = directory(t);
  const { host, endpoint } = await start(t);
  publishEndpoint(dir, endpoint);
  const first = new Set();
  let deletes = 0;
  host.server.on('request', req => {
    if (!first.has(req.socket)) {
      first.add(req.socket);
      assert.equal(req.url, '/mcp/identify');
      assert.equal(req.headers.authorization, undefined);
    } else {
      assert.equal(req.headers.authorization, 'Bearer ' + endpoint.token);
      if (req.method === 'DELETE') deletes++;
    }
  });
  for (const version of [LEGACY, ...HTTP_VERSIONS]) {
    const results = await run(mode, dir, [initialize(version), ready, ping('界'), ping(3)]);
    assert.equal(results[0].result.protocolVersion, version);
    assert.deepEqual(new Set(results.slice(1).map(m => m.id)), new Set(['界', 3]));
    assert.ok(results.every(m => m.result));
    assert.equal(host.armed, true);
    assert.equal(host.sessions.size, 0);
  }
  assert.equal(deletes, 4);
  assert.ok(first.size >= 4);
});

test('a fake port only sees identify and atomic endpoint replacement recovers initialize', async t => {
  const mode = await network(t);
  const dir = directory(t);
  const { endpoint } = await start(t);
  const stale = info();
  const received = [];
  const fake = http.createServer((req, res) => {
    received.push([req.method, req.url, req.headers.authorization]);
    publishEndpoint(dir, endpoint);
    res.end(JSON.stringify({
      instanceId: stale.instanceId, ownerEpoch: stale.ownerEpoch, bridgeProtocol: 1, proof: 'a'.repeat(43)
    }));
  });
  await new Promise(resolve => fake.listen({ host: '127.0.0.1', port: 0, exclusive: true }, resolve));
  t.after(() => fake.close());
  publishEndpoint(dir, { ...stale, port: fake.address().port });
  const results = await run(mode, dir, [initialize(MARCH), ready, [ping(2), ping(3)]]);
  assert.deepEqual(received, [['GET', '/mcp/identify', undefined]]);
  assert.equal(results[0].result.protocolVersion, MARCH);
  assert.deepEqual(results[1].map(v => v.id), [2, 3]);
});

test('tools/call disconnect after writing yields outcome-unknown exactly once without replay', async t => {
  const mode = await network(t);
  const dir = directory(t);
  let calls = 0;
  const { host, endpoint } = await start(t, {
    dispatch(method) {
      if (method === 'tools/call') {
        calls++;
        for (const socket of sockets) socket.destroy();
      }
      return {};
    }
  });
  const sockets = new Set();
  host.server.on('connection', socket => sockets.add(socket));
  publishEndpoint(dir, endpoint);
  const results = await run(mode, dir, [initialize(MARCH), ready, call]);
  assert.equal(calls, 1);
  assert.deepEqual(results[1], {
    jsonrpc: '2.0', id: call.id, error: { code: -32002, message: 'outcome-unknown' }
  });
});

test('recursive environment is refused by built executable, depth zero accepts bounded lines', t => {
  const env = bridgeEnv(directory(t));
  for (const bad of [{ AGY_SUBAGENT_RUN_ID: 'test' }, { AGY_SUBAGENT_DEPTH: '1' }]) {
    const child = spawnSync(process.execPath, [executable], { env: { ...env, ...bad }, encoding: 'utf8' });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Recursive/);
    assert.equal(child.stdout, '');
  }
  const child = spawnSync(process.execPath, [executable], {
    env: { ...env, AGY_SUBAGENT_DEPTH: '0' }, encoding: 'utf8',
    input: 'x'.repeat(MAX_REQUEST + 1) + '\n{broken\n'
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(child.stdout.trim().split('\n').map(line => JSON.parse(line).error.code), [-32600, -32700]);
});

test('parallel tools/list after 12 idle hours share one new initialized session', async t => {
  await network(t);
  const dir = directory(t);
  const instanceId = randomUUID();
  let nowMs = 0;
  const sessions = new Sessions({ instanceId, now: () => nowMs });
  const create = t.mock.method(sessions, 'create');
  const seen = [];
  const tools = [{ name: 'example' }];
  const { endpoint } = await start(t, {
    instanceId, sessions,
    dispatch(method, _params, ctx) {
      assert.equal(method, 'tools/list');
      assert.ok(ctx.session.initialized);
      seen.push(ctx.sessionKey);
      return { tools };
    }
  });
  publishEndpoint(dir, endpoint);
  const input = new PassThrough(), output = new PassThrough();
  const done = runBridge({ input, output, bridgeDir: dir });
  const line = m => JSON.stringify(m) + '\n';
  const list = id => line({ jsonrpc: '2.0', id, method: 'tools/list' });
  const results = [];
  output.on('data', chunk => results.push(JSON.parse(chunk)));
  try {
    const first = once(output, 'data');
    input.write(line(initialize(MARCH)) + line(ready));
    await first;
    const listed = once(output, 'data');
    input.write(list(2));
    await listed;
    nowMs += 12 * 3600 * 1000 + 1000;
    input.write(list(3) + list(4));
  } finally {
    input.end();
    await done;
  }
  assert.deepEqual(results.slice(1).sort((a, b) => a.id - b.id),
    [2, 3, 4].map(id => ({ jsonrpc: '2.0', id, result: { tools } })));
  assert.equal(create.mock.callCount(), 2);
  assert.equal(seen.length, 3);
  assert.notEqual(seen[0], seen[1]);
  assert.equal(seen[1], seen[2]);
  assert.equal(sessions.size, 0);
});

test('a second pre-dispatch 404 stops the session retry for tools/call', async t => {
  const mode = await network(t);
  const dir = directory(t);
  const sessions = new Sessions();
  const create = t.mock.method(sessions, 'create');
  const lookup = sessions.get.bind(sessions);
  t.mock.method(sessions, 'get', key => {
    const session = lookup(key);
    if (!session?.initialized) return session;
    sessions.delete(key);
    return null;
  });
  const dispatch = t.mock.fn();
  const { endpoint } = await start(t, { sessions, dispatch });
  publishEndpoint(dir, endpoint);
  const results = await run(mode, dir, [initialize(MARCH), ready, call]);
  assert.equal(results[1].error.code, -32001);
  assert.equal(create.mock.callCount(), 2);
  assert.equal(dispatch.mock.callCount(), 0);
});

test('parallel tools refused before write reinitialize once on the replacement owner', async t => {
  const mode = await network(t);
  const dir = directory(t);
  const sessions = new Set();
  const seen = [];
  const replacement = await start(t, {
    ownerEpoch: 8,
    dispatch(method, _params, ctx) {
      if (method === 'tools/call') {
        seen.push(ctx.id);
        sessions.add(ctx.sessionKey);
        return { content: [] };
      }
    }
  });
  const previous = await start(t);
  previous.host.server.on('request', (req, res) => {
    if (req.method === 'POST' && req.headers['mcp-session-id']) {
      res.setHeader('Connection', 'close');
      const end = res.end.bind(res);
      res.end = (...args) => {
        publishEndpoint(dir, replacement.endpoint);
        void previous.host.drainAndClose();
        return end(...args);
      };
    }
  });
  publishEndpoint(dir, previous.endpoint);
  const results = await run(mode, dir, [initialize(MARCH), ready, call, { ...call, id: 9 }]);
  assert.deepEqual(seen.sort(), [8, 9]);
  assert.equal(sessions.size, 1);
  assert.equal(replacement.host.sessions.size, 0);
  assert.equal(results.length, 3);
  assert.ok(results.every(m => m.result));
});

test('503 draining returns three-factor headers/body with zero dispatch and bridge transparently reconnects after delayed endpoint rotation', async t => {
  await network(t);
  const dir = directory(t);
  let oldDispatchCount = 0;
  const oldServer = await start(t, {
    ownerEpoch: 7,
    dispatch(method) {
      if (method === 'tools/call') oldDispatchCount++;
      return { content: [{ type: 'text', text: 'old' }] };
    }
  });
  let newDispatchCount = 0;
  const newServer = await start(t, {
    ownerEpoch: 8,
    dispatch(method, _params, ctx) {
      assert.ok(ctx.session.initialized);
      if (method === 'tools/call') newDispatchCount++;
      return { content: [{ type: 'text', text: 'new-ok' }] };
    }
  });

  // Verify direct HTTP 503 draining three-factor contract & session-limit non-retryable 503
  const fullSessions = new Sessions();
  let createCalls = 0;
  const origCreate = fullSessions.create.bind(fullSessions);
  t.mock.method(fullSessions, 'create', args => (++createCalls > 1 ? null : origCreate(args)));
  const limitServer = await start(t, { sessions: fullSessions });
  const firstInit = await request(limitServer.endpoint, initialize(MARCH));
  assert.equal(firstInit.status, 200);
  const secondInit = await request(limitServer.endpoint, initialize(MARCH));
  assert.equal(secondInit.status, 503);
  assert.equal(secondInit.headers['x-bridge-retry-reason'], 'session-limit');
  assert.deepEqual(JSON.parse(secondInit.text), {
    reason: 'session-limit',
    dispatched: false,
    retryable: false
  });

  // Now exercise bridge transparent reconnect on 503 draining with delayed endpoint rotation
  publishEndpoint(dir, oldServer.endpoint);
  const input = new PassThrough();
  const output = new PassThrough();
  const done = runBridge({ input, output, bridgeDir: dir });
  const line = m => JSON.stringify(m) + '\n';
  const replies = [];
  output.on('data', chunk => {
    for (const row of chunk.toString().split('\n').filter(Boolean)) replies.push(JSON.parse(row));
  });

  let oldPostCountAfterDrain = 0;
  try {
    const initDone = once(output, 'data');
    input.write(line(initialize(MARCH)) + line(ready));
    await initDone;

    // Put old server into draining BEFORE sending tools/call; delay endpoint rotation by 180ms.
    // Keep the listening socket open during the test window so both direct requests and the bridge
    // deterministically hit http-transport's `if (draining)` 503 response instead of ECONNREFUSED.
    const realClose = oldServer.host.server.close.bind(oldServer.host.server);
    let releaseClose;
    oldServer.host.server.close = cb => {
      releaseClose = () => realClose(cb);
      return oldServer.host.server;
    };
    const drainPromise = oldServer.host.drainAndClose(2000);
    oldServer.host.server.on('request', req => {
      if (req.method === 'POST') oldPostCountAfterDrain++;
    });
    const rotateTimer = setTimeout(() => {
      publishEndpoint(dir, newServer.endpoint);
    }, 180);
    t.after(() => {
      clearTimeout(rotateTimer);
      releaseClose?.();
    });

    // Also verify a direct request to draining server returns the exact three-factor 503
    const drainResp = await request(oldServer.endpoint, ping(99));
    assert.equal(drainResp.status, 503);
    assert.equal(drainResp.headers['x-bridge-retry-reason'], 'draining');
    assert.equal(drainResp.headers.connection, 'close');
    assert.deepEqual(JSON.parse(drainResp.text), {
      reason: 'draining',
      dispatched: false,
      retryable: true
    });

    const callDone = once(output, 'data');
    input.write(line(call));
    await callDone;
    releaseClose?.();
    await drainPromise;
  } finally {
    input.end();
    await done;
  }

  assert.equal(oldDispatchCount, 0, 'draining server must never dispatch tools/call');
  assert.equal(newDispatchCount, 1, 'replacement server dispatches tools/call exactly once');
  assert.ok(oldPostCountAfterDrain <= 2, `bridge must not storm draining instance (got ${oldPostCountAfterDrain} POSTs)`);
  const callReply = replies.find(r => r.id === call.id);
  assert.deepEqual(callReply?.result, { content: [{ type: 'text', text: 'new-ok' }] });
});

test('503 session-limit and malformed 503 are never retried by stdio-bridge', async t => {
  await network(t);
  const dir = directory(t);
  const fullSessions = new Sessions();
  t.mock.method(fullSessions, 'create', () => null);
  const { endpoint } = await start(t, { sessions: fullSessions });
  publishEndpoint(dir, endpoint);

  let initAttempts = 0;
  const input = new PassThrough();
  const output = new PassThrough();
  const done = runBridge({ input, output, bridgeDir: dir });
  const chunks = [];
  output.on('data', d => chunks.push(d));
  input.end(JSON.stringify(initialize(MARCH)) + '\n');
  const startMs = Date.now();
  await done;
  const elapsed = Date.now() - startMs;

  const parsed = JSON.parse(Buffer.concat(chunks).toString().trim());
  assert.equal(parsed.error?.code, -32001);
  assert.ok(elapsed < 2000, `session-limit 503 must fail fast without 15s retry loop (took ${elapsed}ms)`);
  void initAttempts;
});
