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
  for (capabilities of [undefined, { verificationV1: true }, { handoffV1: true }]) {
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
