import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { getPluginRoot } from '../src/shared/constants.mjs';
import { SubagentsDaemon } from '../src/core/daemon.mjs';
import { kernelProcessInfo, verifyHostChain } from '../src/shared/peer-auth.mjs';
import { localTransport } from './m3-local-transport.mjs';
import { scopeMcpRequest } from '../src/core/host-scope.mjs';

const peer = { pid: 30, ppid: 29, uid: 501, pgid: 99, sid: 98, path: '/bin/node' };
const parent = { ...peer, pid: 29, ppid: 1, startUs: 123, path: '/signed/cli', hostKind: 'codex' };
const codex = { hostKind: 'codex', ownerKey: 'codex', hostInstance: 'codex:29:123' };
const claude = { hostKind: 'claude', ownerKey: 'claude' };
const ag = { hostKind: 'antigravity', ownerKey: '' };

test('kernel process identity and direct signed host are required independently of argv', () => {
  const self = kernelProcessInfo(process.pid, true);
  assert.equal(self.pid, process.pid);
  assert.ok(self.startUs > 0 && self.sid > 0 && self.pgid > 0);
  assert.equal(self.hostKind, '');
  const check = (host, opts) => verifyHostChain(peer, { role: 'mcp', universal: true, inspect: () => host, ...opts });
  assert.deepEqual(check(parent), { ok: true, ...codex });
  assert.deepEqual(check({ ...parent, hostKind: 'antigravity' }, { role: 'sidecar-proxy', universal: false }), { ok: true, ...ag, hostInstance: 'antigravity:29:123' });
  assert.equal(check(parent, { universal: false }).ok, false);
  assert.equal(check(parent, { role: 'sidecar-proxy' }).ok, false);
  assert.equal(check({ ...parent, hostKind: '', path: '/Applications/Antigravity.app/Contents/MacOS/Antigravity' }).ok, false);
  assert.equal(check({ ...parent, uid: 0 }).ok, false);
  assert.equal(check({ ...parent, ppid: 30 }).ok, false);
  for (const g of [98, 99]) assert.equal(check(parent, { blockedGroups: new Set([g]) }).ok, false);
  assert.equal(check({ ...parent, startUs: 124 }).ownerKey, codex.ownerKey);
  assert.notEqual(check({ ...parent, startUs: 124 }).hostInstance, codex.hostInstance);
});

test('ancestry checks beyond 12 hops reject a daemon ancestor, gaps and a chain over 64', () => {
  const check = (depth, opts = {}) => verifyHostChain({ ...peer, pid: depth + 2, ppid: depth + 1 }, {
    role: 'mcp', universal: true, inspect: pid => ({ ...parent, pid, ppid: pid - 1 }), ...opts
  });
  assert.equal(check(64).ok, true);
  assert.equal(check(65).ok, false);
  assert.equal(check(50, { daemonPid: 3 }).ok, false);
  assert.equal(check(50, { inspect: () => null }).ok, false);
});

test('a marked child cannot start the bundled daemon or MCP server', t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-child-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const entry of ['sidecars/core/main.mjs', 'dist/mcp-server.mjs']) {
    for (const key of ['AGY_SUBAGENT_DEPTH', 'AGY_SUBAGENT_RUN_ID']) {
      const child = spawnSync(process.execPath, [join(getPluginRoot(), entry)], {
        env: { ...process.env, [key]: '1', AGY_SUBAGENTS_DATA_DIR: root }, timeout: 3000, encoding: 'utf8'
      });
      assert.equal(child.status, 1);
      assert.match(child.stderr, /inside a subagent/);
      assert.equal(existsSync(join(root, 'runtime')), false);
    }
  }
});

test('MCP ownership filters search before pagination, rejects mixed waits, and isolates forks, retries and cancellation', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-owners-'));
  const fake = { execute: async ctx => {
    await ctx.onBackendSessionId('test-' + ctx.runId);
    return { status: 'completed', finalText: 'answer' };
  }};
  const d = new SubagentsDaemon({ dataDir, enableCdpBridge: false, backends: { codex: fake }, universal: true });
  t.after(async () => { await d.stop(); rmSync(dataDir, { recursive: true, force: true }); });
  await localTransport(t).start(d);
  let claims = 0;
  d.wakeupManager.resolveVerifiedOwner = () => { claims++; return { verified: false, conversationId: '' }; };
  async function rpc(identity, method, params) {
    let reply;
    await d._processUdsMessage({ id: 1, method, params }, {
      getPeer: () => identity, getRole: () => 'mcp', isAuthenticated: () => true, connectionId: identity.hostKind,
      activeWaitIds: new Set(), cancelledWaitIds: new Set(), socket: { destroyed: false }, sendLine: r => { reply = r; }
    });
    if (!reply.ok) throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
    return reply.result;
  }
  const p = { cwd: dataDir, prompt: 'same request', title: 'test title', permission: 'read-only', backend: 'codex',
    ownerKey: 'forged', idempotencyKey: 'retry', waitMs: 2000, conversationId: 'same' };
  const a = await rpc(codex, 'subagent_run', p);
  const b = await rpc(claude, 'subagent_run', p);
  assert.notEqual(a.runId, b.runId);
  for (const operation of ['enqueue', 'steer', 'enqueue_cancel', 'enqueue_resume']) {
    await assert.rejects(rpc(claude, 'subagent_run', {
      sessionId: a.sessionId, operation, prompt: 'follow', idempotencyKey: 'retry'
    }), { code: 'host-scope-denied' });
  }
  assert.equal(a.wakeArmed, false);
  assert.equal(a.hostKind, 'codex');
  assert.equal(a.waitResult.results[0].output, 'answer');
  assert.equal((await rpc(codex, 'subagent_run', p)).runId, a.runId);
  const restarted = { ...codex, hostInstance: 'codex:52:456' };
  assert.equal((await rpc(restarted, 'subagent_run', p)).runId, a.runId);
  assert.equal((await rpc(restarted, 'subagent_read', { runId: a.runId })).text, 'answer');
  const list = await rpc(restarted, 'subagent_list', { query: 'title', limit: 1, ownerKey: claude.ownerKey });
  assert.deepEqual(list.sessions.map(s => s.sessionId), [a.sessionId]);
  assert.equal(list.sessions[0].hostKind, 'codex');
  assert.ok(!list.nextCursor && !list.wakeupCapability.nativePushAvailable);
  assert.deepEqual((await rpc(ag, 'subagent_list', {})).sessions, []);
  for (const other of [ag, claude, { ...codex, ownerKey: 'codex:29:999' }]) {
    for (const [method, args] of [
      ['subagent_read', { runId: a.runId }], ['subagent_abort', { runId: a.runId }],
      ['subagent_wait', { runIds: [b.runId, a.runId], mode: 'any' }],
      ['subagent_run', { sessionId: ' ' + a.sessionId, prompt: 'more' }],
      ['subagent_fork', { sessionId: a.sessionId, prompt: 'fork' }]
    ]) await assert.rejects(rpc(other, method, args), { code: 'host-scope-denied' });
  }
  assert.equal((await rpc(codex, 'subagent_read', { runId: a.runId })).text, 'answer');
  assert.equal((await rpc(codex, 'subagent_wait', { runIds: [a.runId], _verifiedOwner: { verified: true } })).wakeArmed, false);
  const fork = await rpc(codex, 'subagent_fork', { sessionId: a.sessionId, prompt: 'fork' });
  await d.orchestrator.runPromises.get(fork.runId);
  assert.equal((await rpc(codex, 'subagent_list', {})).sessions.length, 2);
  assert.equal(claims, 0);
  const cancel = conn => scopeMcpRequest(d.db, codex, 'cancel_wait', { waitId: 'abc' }, conn);
  assert.notEqual((await cancel('one')).waitId, (await cancel('two')).waitId);
  await assert.rejects(rpc(codex, 'update_settings', {}), { code: 'forbidden-method' });
  const original = await rpc(ag, 'subagent_run', p);
  assert.notEqual(original.runId, a.runId);
  assert.equal(claims, 1);
  assert.equal((await d.orchestrator.list()).sessions.length, 4);

  // P1-1: cross-host subagent_list must never leak another host's lastRunId / lastSessionId in backendHealth
  d.orchestrator.quotaGuard.recordHit('codex', { isQuota: true }, { runId: b.runId, sessionId: b.sessionId });
  const codexHealth = (await rpc(codex, 'subagent_list', {})).backendHealth.codex;
  assert.equal(codexHealth.state, 'cooldown');
  assert.equal('lastRunId' in codexHealth, false);
  assert.equal('lastSessionId' in codexHealth, false);
  // Internal daemon status keeps full cooldown binding for local workbench recovery
  assert.equal(d.orchestrator.getBackendHealth().codex.lastRunId, b.runId);
});

test('a daemon descendant with no markers is refused before binding or taking the lock', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-reentry-'));
  const daemon = new SubagentsDaemon({ dataDir, enableCdpBridge: false });
  t.after(async () => { await daemon.stop(); rmSync(dataDir, { recursive: true, force: true }); });
  await localTransport(t).start(daemon);
  const child = spawnSync(process.execPath, [join(getPluginRoot(), 'sidecars/core/main.mjs')], {
    env: { ...process.env, AGY_SUBAGENTS_DATA_DIR: dataDir }, timeout: 3500, encoding: 'utf8'
  });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /inside a subagent/);
  assert.equal(daemon.ownerEpoch, 1);
});

test('v7 legacy process scopes normalize across restarts without widening unknown owners', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-compat-'));
  const d = new SubagentsDaemon({ dataDir, enableCdpBridge: false, backends: {
    codex: { execute: async () => ({status:'completed', finalText:'ok'}) }
  } });
  t.after(async () => { await d.stop(); rmSync(dataDir, {recursive:true, force:true}); });
  await localTransport(t).start(d);
  for (const ownerKey of ['codex:29:456','claude:71:123','','untrusted:unknown']) {
    await d.orchestrator.run({ownerKey, backend:'codex', cwd:dataDir, permission:'read-only', prompt:'test', waitMs:3000});
  }
  await d.stop();
  const d2 = new SubagentsDaemon({ dataDir, enableCdpBridge:false, backends:{} });
  await localTransport(t).start(d2);
  try {
    for (const key of ['codex','claude','']) {
      const page = await d2.orchestrator.list({ ownerKey:key });
      assert.equal(page.sessions.length, 1);
      assert.equal(page.sessions[0].hostKind, key || 'antigravity');
    }
    const db = new DatabaseSync(d2.paths.stateDb, {readOnly:true});
    assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n,4);
    db.close();
  } finally { await d2.stop(); }
});

test('only a signed Claude Desktop helper directly under its signed app can mediate MCP', () => {
  const app = { ...parent, pid: 28, hostKind: 'claude-desktop', path: '/Applications/Claude.app/Contents/MacOS/Claude' };
  const helper = { ...parent, ppid: 28, startUs: 125, hostKind: 'claude-helper', path: '/Applications/Claude.app/Contents/Helpers/disclaimer' };
  const check = (middle = {}, top = {}, opts = {}) => verifyHostChain(peer, {
    role: 'mcp', universal: true, ...opts,
    inspect: (pid, signed) => {
      assert.equal(signed, true);
      return pid === 29 ? { ...helper, ...middle } : { ...app, ...top };
    }
  });
  assert.deepEqual(check(), { ok: true, ...claude, hostInstance: 'claude:28:123' });
  assert.equal(check({ ...app, pid: 29 }).ownerKey, 'claude');
  for (const bad of [{hostKind:''},{uid:502},{path:'/tmp/disclaimer'},{ppid:1},{startUs:122}]) {
    assert.equal(check(bad).ok, false);
  }
  for (const bad of [{hostKind:''},{hostKind:'claude'},{hostKind:'claude-helper'},{uid:502},
    {path:'/tmp/Claude.app/Contents/MacOS/Claude'},{startUs:126},{ppid:29}]) {
    assert.equal(check({}, bad).ok, false);
  }
  for (const bad of [{role:'sidecar-proxy'},{universal:false},{daemonPid:28},{daemonPid:29}]) {
    assert.equal(check({}, {}, bad).ok, false);
  }
  assert.equal(check({pgid:55}, {}, {blockedGroups:new Set([55])}).ok, false);
  assert.equal(check({}, {pgid:55}, {blockedGroups:new Set([55])}).ok, false);
});
