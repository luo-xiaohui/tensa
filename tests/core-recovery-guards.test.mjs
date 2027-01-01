import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { CdpTargetSession } from '../src/core/cdp-bridge.mjs';
import { createClaudeNotifications } from '../src/core/claude-notifications.mjs';
import { fixture, until } from './m1-harness.mjs';

test('a lost final write keeps the session reserved until the next reaper tick commits it', async t => {
  const { orch, run, finish, db } = await fixture(t);
  const write = orch._writeFinalRun.bind(orch);
  orch._writeFinalRun = async () => false;
  const ref = await run();
  await finish(ref);
  assert.equal(orch.activeSessionRuns.get(ref.sessionId), ref.runId);
  assert.equal(orch.heldSlots, 1);
  orch._writeFinalRun = write;
  clearInterval(orch.isolatedSlotReaper);
  orch.isolatedSlotReaper = null;
  t.mock.timers.enable({ apis: ['setInterval'] });
  orch._startIsolatedSlotReaper();
  t.mock.timers.tick(30_000);
  await until(() => !orch.activeRuns.has(ref.runId));
  assert.equal(orch.heldSlots, 0);
  assert.equal(orch.activeSessionRuns.has(ref.sessionId), false);
  assert.equal((await db.call('getRun', ref)).status, 'completed');
});

test('SQLite automatic rollback preserves the triggering error and the worker remains usable', async t => {
  const { orch, cwd, db } = await fixture(t);
  const ref = { runId: 'r1', sessionId: 's1' };
  await db.call('acceptRun', {
    session: { sessionId: ref.sessionId, backend: 'codex', cwd, effectiveCwd: cwd, permission: 'read-only' },
    run: { runId: ref.runId, permission: 'read-only', status: 'queued' }
  });
  const sql = new DatabaseSync(orch.paths.stateDb);
  try {
    sql.exec("CREATE TRIGGER rollback_launch BEFORE UPDATE ON runs BEGIN SELECT RAISE(ROLLBACK, 'original launch failure'); END");
    await assert.rejects(db.call('recordProcessLaunch', ref), /original launch failure/);
    assert.equal((await db.call('getRun', ref)).status, 'queued');
  } finally { sql.close(); }
});

test('launch metadata retries before starting the adapter', async t => {
  let status;
  const { orch, run, finish, db } = await fixture(t, async ctx => {
    status = (await db.call('getRun', { runId: ctx.runId })).status;
  });
  const call = db.call.bind(db);
  const warnings = [];
  orch.logger = { warn: event => warnings.push(event), info() {}, error() {} };
  let launches = 0;
  db.call = async (method, args) => {
    if (method === 'recordProcessLaunch' && ++launches === 1) throw Error('busy');
    return call(method, args);
  };
  assert.equal((await finish(await run())).status, 'completed');
  assert.equal(launches, 2);
  assert.equal(status, 'running');
  assert.ok(warnings.includes('process_launch_record_failed'));
});

test('cleanup and hint refresh failures are visible without losing other results', async t => {
  const { orch } = await fixture(t);
  const warnings = [];
  const logger = orch.logger = { warn: event => warnings.push(event), info() {}, error() {} };
  orch.storage.inventory = async () => { throw Error('scan'); };
  const result = await orch.storage.cleanupBackups({ ids: ['invalid'] });
  assert.equal(result.inventory, null);
  assert.equal(orch.storage.cache, null);
  mkdirSync(orch.paths.runtimeDir, { recursive: true });
  const seen = [];
  const store = createClaudeNotifications({ logger, paths: orch.paths, db: {
    async call(method, params) {
      if (method === 'recentTerminalConversations') return [{ conversationId: 'first' }, { conversationId: 'second' }];
      seen.push(params.conversationId);
      if (params.conversationId === 'first') throw Error('read');
      return [];
    }
  } });
  await store.rebuildHints();
  assert.deepEqual(seen, ['first', 'second']);
  assert.deepEqual(warnings, ['cleanup_inventory_refresh_failed', 'notification_hint_refresh_failed']);
});

test('CDP close before open rejects immediately and only once', async t => {
  const original = globalThis.WebSocket;
  globalThis.WebSocket = EventTarget;
  t.after(() => { globalThis.WebSocket = original; });
  const session = new CdpTargetSession({ id: 'x' });
  const connecting = session.connect(50);
  session.ws.dispatchEvent(Object.assign(new Event('close'), { code: 1001 }));
  session.ws.dispatchEvent(new Event('open'));
  await assert.rejects(connecting, /closed.*1001/);
  assert.ok(session.closed);
});

test('a persistent launch write error never starts an untracked adapter', async t => {
  let launched = false;
  const { run, finish, db } = await fixture(t, () => { launched = true; });
  const call = db.call.bind(db);
  db.call = async (op, args) => {
    if (op === 'recordProcessLaunch') throw Object.assign(Error('busy'), { code: 'SQLITE_BUSY' });
    return call(op, args);
  };
  const row = await finish(await run());
  assert.equal(launched, false);
  assert.equal(row.status, 'failed');
  assert.equal(row.errorCode, 'SQLITE_BUSY');
});
