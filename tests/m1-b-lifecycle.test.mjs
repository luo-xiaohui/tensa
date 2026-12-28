import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, cmd, until } from './m1-harness.mjs';
import { dispatchFollowUp, resumeOwnFollowUp } from '../src/core/orchestrator-steer.mjs';

test('V01 V02 V18 V19 V20 V21 normalized plan, replay, resume and non-run guards', async t => {
  const { run, finish, orch } = await fixture(t);
  const opts = { idempotencyKey: 'plan-a' };
  const plan = [cmd('console.log(42)')];
  const first = await run(plan, opts);
  assert.equal((await run([{ ...plan[0], label: '', timeoutMs: 120000 }], { ...opts, waitMs: 9 })).runId, first.runId);
  await assert.rejects(run([cmd('process.exit(2)')], opts), { code: 'idempotency-conflict' });
  const row = await finish(first);
  assert.equal(row.verification.status, 'passed');
  assert.equal(row.status, 'completed');
  const resumed = await finish(await run(undefined, { sessionId: first.sessionId }));
  assert.equal(resumed.verification, undefined);
  await assert.rejects(run([]), { code: 'verify-invalid-input' });
  for (const method of ['fork','enqueue','steer','applyWorktree','cleanupWorktree']) {
    await assert.rejects(orch[method]({ verifyCommands: plan }), { code: 'verify-unsupported-operation' });
  }
  await assert.rejects(run(plan, { operation: 'enqueue' }), { code: 'verify-unsupported-operation' });
});

for (const permission of ['read-only','workspace-write','clamped','lowered']) {
  test('V04 V05 V06 deny without launch ' + permission, async t => {
    const { settings, run, finish, cwd, db } = await fixture(t, () => {
      if (permission === 'lowered') settings.global.permissionCeiling = 'read-only';
    });
    if (permission === 'clamped') settings.global.permissionCeiling = 'workspace-write';
    const calls = t.mock.method(db, 'call');
    const row = await finish(await run([cmd("require('fs').writeFileSync('bad','x')")],
      { permission: ['lowered','clamped'].includes(permission) ? 'full-access' : permission }));
    assert.equal(row.verification.status, 'permission_denied');
    assert.equal(row.status, 'failed');
    assert.equal(calls.mock.calls.some(c => c.arguments[1]?.identity), false);
    assert.equal(existsSync(join(cwd, 'bad')), false);
  });
}

test('V11 V16 V34 Gemini cancellation only targets live local PGID and holds session', async t => {
  const gui = t.mock.fn();
  const { orch, run, finish, cwd, db } = await fixture(t, ctx => { ctx.registerAbortHandler(gui); ctx.signal.addEventListener('abort', gui); }, 'gemini-desktop');
  const ref = await run([cmd("require('fs').writeFileSync('ready','1');setInterval(()=>{},1000)")]);
  const { sessionId, runId } = ref;
  await until(() => existsSync(join(cwd, 'ready')));
  const row = await db.call('getRun', { runId });
  assert.equal(row.executionPhase, 'verifying');
  assert.equal(row.pid, row.pgid);
  assert.match(row.procStartTime, /^us:\d+$/);
  for (const method of ['run','applyWorktree','cleanupWorktree']) {
    await assert.rejects(orch[method]({ sessionId, prompt: 'busy' }), { code: 'session-busy' });
  }
  await Promise.all([orch.abort(ref), orch.abort(ref)]);
  assert.equal((await finish(ref)).status, 'cancelled');
  assert.equal(gui.mock.callCount(), 0);
  assert.throws(() => process.kill(-row.pgid, 0), { code: 'ESRCH' });
});

test('V11 timeout wins before late cancellation', async t => {
  const { run, finish, orch, db } = await fixture(t);
  const call = db.call.bind(db);
  let raced = false;
  t.mock.method(db, 'call', async (method, args) => {
    if (method === 'recordVerificationCommand' && args.result?.status === 'timed_out') {
      raced = true;
      await orch.abort({ runId: args.runId });
    }
    return call(method, args);
  });
  const ref = await run([cmd('setInterval(()=>{},500)', { timeoutMs: 1000 })]);
  const row = await finish(ref);
  assert.equal(raced, true);
  assert.equal(row.verification.status, 'timed_out');
  assert.equal((await orch.abort(ref)).status, 'failed');
});

test('V02 V15 V27 V28 agent output, quota, wake and resumable queue survive failure', async t => {
  const finalText = '😀中文\n'.repeat(60000);
  const { db, orch, cwd, run, finish } = await fixture(t, () => ({ finalText }));
  const success = t.mock.method(orch.quotaGuard, 'recordSuccess');
  const hit = t.mock.method(orch.quotaGuard, 'recordHit');
  const ref = await run([cmd("require('fs').writeFileSync('started','1');setInterval(()=>{if(require('fs').existsSync('go'))process.exit(2)},20)"), cmd('process.exit(0)')]);
  const { sessionId, runId } = ref;
  await until(() => existsSync(join(cwd, 'started')));
  const wake = t.mock.fn(async () => {});
  orch.wakeupManager = { onRunTerminal: wake };
  assert.equal((await db.call('readRunSection', { runId, section: 'output' })).totalChars, finalText.length);
  const q = await dispatchFollowUp(orch, { operation: 'steer', sessionId, prompt: 'next' });
  assert.equal(q.mode, 'queued');
  writeFileSync(join(cwd, 'go'), '1');
  const row = await finish(ref);
  assert.deepEqual([row.status, row.agentStatus, row.retrySafe, row.wakeHeld], ['failed','completed',false,false]);
  assert.equal(success.mock.callCount(), 1);
  assert.equal(hit.mock.callCount(), 0);
  assert.equal(wake.mock.callCount(), 1);
  assert.equal((await db.call('readVerification', { runId })).commands[1].status, 'skipped');
  let offset = 0, output = '';
  do {
    const page = await db.call('readRunSection', { runId, section: 'output', offset });
    output += page.text;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.ok(output === finalText);
  const { queued } = await orch.getQueuedFollowUp({ sessionId });
  assert.equal(queued.error.code, 'stopped-by-user');
  orch.wakeupManager = null;
  await resumeOwnFollowUp(orch, { sessionId, queueItemId: queued.itemId, expectedRevision: queued.revision });
  await until(async () => (await db.call('getSession', { sessionId })).turnCount === 2);
});

test('V06 recheck ceiling between commands, V28 first result stays durable', async t => {
  const { db, settings, finish, run, cwd } = await fixture(t);
  const call = db.call.bind(db);
  let prepared = 0;
  t.mock.method(db, 'call', async (method, args) => {
    const reply = await call(method, args);
    if (method === 'recordVerificationCommand') {
      if (args.identity) prepared++;
      if (args.index === 0 && args.result) settings.platforms.claude.permissionCeiling = 'read-only';
    }
    return reply;
  });
  const row = await finish(await run([cmd('console.log("first")'), cmd("require('fs').writeFileSync('bad','x')")]));
  assert.equal(row.verification.failedIndex, 1);
  assert.equal(row.verification.passed, 1);
  assert.equal(row.errorCode, 'verify-permission-denied');
  assert.equal(prepared, 1);
  assert.equal(existsSync(join(cwd, 'bad')), false);
});

test('V27 begin failure retains agent output and never releases a command', async t => {
  const { db, finish, run, cwd } = await fixture(t);
  const call = db.call.bind(db);
  t.mock.method(db, 'call', (method, args) => {
    if (method === 'beginVerification') throw Error('simulated DB outage');
    return call(method, args);
  });
  const row = await finish(await run([cmd("require('fs').writeFileSync('bad','x')")]));
  assert.deepEqual([row.errorCode, row.agentStatus, row.finalText], ['verify-persistence-failed','completed','agent']);
  assert.equal(existsSync(join(cwd, 'bad')), false);
});
