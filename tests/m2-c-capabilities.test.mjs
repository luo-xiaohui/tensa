import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { DaemonUdsClient } from '../src/shared/service-client.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';

test('H07 both connections negotiate before writing handoff requests', async t => {
  let capabilities;
  const writes = [];
  t.mock.method(net, 'createConnection', () => {
    const socket = new EventEmitter();
    socket.destroy = socket.end = () => { socket.destroyed = true; };
    socket.setTimeout = () => {};
    socket.write = line => {
      const req = JSON.parse(line);
      if (req.method) writes.push([req.method, req.params]);
      const reply = req.type === 'hello' ? { type: 'hello_ack', ok: true, capabilities } : { id: req.id, ok: true, result: {} };
      queueMicrotask(() => socket.emit('data', Buffer.from(JSON.stringify(reply) + '\n')));
    };
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  });
  const derived = { worktreeFromSessionId: 's', worktreeFromRunId: 'r' };
  const requests = [
    ['subagent_run', derived], ['subagent_read', { section: 'handoff', runId: 'r' }],
    ['panel.read', { method: 'runs.handoff', params: { runId: 'r' } }],
    ['ui.rpc', { method: 'sessions.handoffSummary', params: { sessionId: 's', runId: 'r' } }],
    ['ui.rpc', { method: 'runs.start', params: derived }]
  ];
  const owner = SubagentsDaemon.prototype._callOwnerUds.bind({ paths: {} });
  for (capabilities of [{ memoryIsolationV1: true }, { memoryIsolationV1: true, verificationV1: true }, { memoryIsolationV1: true, handoffV1: true }]) {
    const client = new DaemonUdsClient({});
    for (const send of [client.call.bind(client), owner]) {
      for (const [method, params] of requests) {
        if (!capabilities?.handoffV1) await assert.rejects(send(method, params), { code: 'handoff-backend-incompatible' });
        else await send(method, params);
      }
      assert.deepEqual(writes.splice(0), capabilities?.handoffV1 ? requests : []);
    }
    client.close();
  }
});

test('memory isolation gates both forwarding paths and checks the replacement owner on retry', async t => {
  const sent = [];
  let supported = false;
  let drop = false;
  t.mock.method(net, 'createConnection', () => {
    const socket = new EventEmitter();
    socket.destroy = socket.end = () => { socket.destroyed = true; };
    socket.setTimeout = () => {};
    socket.write = line => {
      const req = JSON.parse(line);
      if (req.method) {
        sent.push(req.method);
        if (drop) {
          drop = supported = false;
          queueMicrotask(() => socket.emit('close'));
          return;
        }
      }
      const capabilities = { handoffV1: true, verificationV1: true, ...(supported && { memoryIsolationV1: true }) };
      const reply = req.type === 'hello' ? { type: 'hello_ack', ok: true, capabilities }
        : { id: req.id, ok: true, result: {} };
      queueMicrotask(() => socket.emit('data', Buffer.from(JSON.stringify(reply) + '\n')));
    };
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  });
  const client = new DaemonUdsClient({});
  t.after(() => client.close());
  const owner = SubagentsDaemon.prototype._callOwnerUds.bind({ paths: {} });
  const incompatible = { code: 'memory-isolation-backend-incompatible' };
  for (const send of [client.call.bind(client), owner]) {
    for (const [method, params] of [
      ['subagent_run', { isolateMemory: true }],
      ['subagent_run', { cwd: '/tmp/%62lind/..', isolateMemory: false }],
      ['subagent_run', { sessionId: 's' }],
      ['subagent_run', { worktreeFromSessionId: 's', worktreeFromRunId: 'r' }],
      ['subagent_fork', { sessionId: 's' }],
      ['ui.rpc', { method: 'runs.start', params: { handoffSourceRunId: 'r' } }],
      ['ui.rpc', { method: 'runs.start', params: { retryOfRunId: 'r' } }],
      ['ui.rpc', { method: 'runs.start', params: { cwd: '/blind-judge' } }],
      ['ui.rpc', { method: 'runs.enqueue', params: { sessionId: 's' } }],
      ['ui.rpc', { method: 'runs.steer', params: { sessionId: 's' } }]
    ]) await assert.rejects(send(method, params), incompatible);
    assert.deepEqual(sent, []);
    await send('subagent_run', { cwd: '/tmp', isolateMemory: false });
    await send('subagent_read', { runId: 'r' });
    assert.deepEqual(sent.splice(0), ['subagent_run', 'subagent_read']);
  }
  supported = true;
  await owner('subagent_run', { isolateMemory: true });
  assert.deepEqual(sent.splice(0), ['subagent_run']);
  const retry = new DaemonUdsClient({});
  t.after(() => retry.close());
  drop = true;
  await assert.rejects(retry.call('subagent_run', { isolateMemory: true, idempotencyKey: 'stable' }), incompatible);
  assert.deepEqual(sent, ['subagent_run']);
});
