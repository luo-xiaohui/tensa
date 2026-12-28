import http from 'node:http';
import { duplexPair } from 'node:stream';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { scopeMcpRequest } from '../src/core/host-scope.mjs';
import { UiRpcRouter } from '../src/core/ui-router.mjs';

const peer = { hostKind: 'codex', ownerKey: 'codex' };
const db = { call: async (method, p) => method === 'ownsTargets' && p.ownerKey === 'codex'
  && (!p.sessionId || p.sessionId === 's') && p.runIds.every(id => id === 'r')
  && (!p.sessionId || !p.runIds.length || p.requireRunInSession === true) };
const derived = { worktreeFromSessionId: 's', worktreeFromRunId: 'r', backend: 'claude',
  worktree: true, expectedSnapshotHash: 'a'.repeat(40) };
const denied = { code: 'host-scope-denied' };

test('H10 source pair and scoped read must belong to peer', async () => {
  const run = params => scopeMcpRequest(db, peer, 'subagent_run', params);
  assert.equal((await run(derived)).ownerKey, 'codex');
  for (const value of ['', 'r x', 'native:s', 'nativerun:r', 'foreign']) {
    await assert.rejects(run({ ...derived, worktreeFromSessionId: value }), denied);
    await assert.rejects(run({ ...derived, worktreeFromRunId: value }), denied);
    await assert.rejects(scopeMcpRequest(db, peer, 'subagent_read', { section: 'handoff', runId: value }), denied);
  }
});

test('authoritative UI host survives remote forwarding, reads and derived launches', async () => {
  const orchestrator = { db, read: async p => p, buildQuotaHandoffSummary: async p => p, run: async p => p };
  const owner = new UiRpcRouter({ orchestrator });
  const router = new UiRpcRouter({ remote: (name, request) => {
    assert.equal(name, 'ui.rpc');
    return owner.invoke(request, { hostKind: request.hostKind });
  } });
  const page = { runId: 'r', offset: 12, limit: 40 };
  const summary = { ...page, sessionId: 's', mode: 'context' };
  for (const [method, params] of [['runs.handoff', page], ['sessions.handoffSummary', summary], ['runs.start', derived]]) {
    const request = { method, params: { ...params, hostKind: 'workbench' } };
    for (const context of [{}, { hostKind: 'claude' }]) assert.equal((await router.invoke(request, context)).code, denied.code);
    assert.equal((await router.invoke({ method, params: { ...params, runId: 'nativerun:1' } }, peer)).code, 'host-native-read-only');
  }
  assert.deepEqual(await router.invoke({ method: 'runs.handoff', params: page }, peer), { ...page, section: 'handoff' });
  assert.deepEqual(await router.invoke({ method: 'sessions.handoffSummary', params: summary }, peer), summary);
  const request = await router.invoke({ method: 'runs.start', params: { ...derived, hostKind: 'claude',
    trustedUiWake: true, retryOfSessionId: 'foreign', notifyOnComplete: true } }, peer);
  assert.equal(request.ownerKey, 'codex');
  assert.equal(request.retryOfSessionId, undefined);
  assert.equal(request.trustedUiWake, undefined);
  assert.equal(request.noNativeWake, true);
});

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

test('POST /api/rpc takes scope from authentication for direct and proxied handoff', async () => {
  const daemon = new SubagentsDaemon({ uiToken: 'sidecar' });
  daemon.uiRouter = new UiRpcRouter({ orchestrator: { db, read: async () => ({ found: true }),
    buildQuotaHandoffSummary: async () => ({ found: true }), run: async p => ({ ownerKey: p.ownerKey }) } });
  daemon.consoleSessions.set('console', { expiresAt: Date.now() + 60000 });
  const forwarded = [];
  daemon._callOwnerUds = (method, request) => {
    assert.equal(method, 'ui.rpc');
    forwarded.push(request.hostKind);
    return daemon.uiRouter.invoke(request, { hostKind: request.hostKind });
  };
  for (daemon.isOwner of [true, false]) {
    for (const [method, params] of [['runs.handoff', { runId: 'r' }],
      ['sessions.handoffSummary', { sessionId: 's', runId: 'r' }], ['runs.start', derived]]) {
      const body = { method, params: { ...params, hostKind: 'workbench' }, hostKind: 'workbench' };
      assert.equal((await post(daemon, 'sidecar', body)).code, denied.code);
      const result = await post(daemon, 'console', { ...body, hostKind: 'claude' });
      assert.deepEqual(result, method === 'runs.start' ? { ownerKey: 'workbench' } : { found: true });
    }
  }
  assert.deepEqual(forwarded, Array(3).fill(['antigravity', 'workbench']).flat());
});
