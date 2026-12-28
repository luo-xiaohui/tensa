import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DbClient } from '../src/db/client.mjs';
import { runMigrations } from '../src/db/schema.mjs';
import { EventBus } from '../src/core/event-bus.mjs';
import { VERIFICATION_SUMMARY_EVENT_ID as summary, verificationCommandEventId as command } from '../src/shared/verification-contract.mjs';

async function fixture(t, configured = true) {
  const cwd = mkdtempSync(join(tmpdir(), 'm1-b-db-'));
  const dbPath = join(cwd, 'old.db');
  const sql = new DatabaseSync(dbPath);
  runMigrations(sql);
  const db = new DbClient({ dbPath, workerPath: new URL('../src/db/worker.mjs', import.meta.url) });
  await db.start();
  t.after(async () => { await db.close(); sql.close(); rmSync(cwd, { recursive: true, force: true }); });
  const call = (op, args) => db.call(op, { sessionId: 's', runId: 'r', ...args });
  const permission = 'full-access';
  const verificationPlan = Array.from({ length: 8 }, (_, i) => ({
    argv: ['node', 'check'+i], label: '测试'+i, timeoutMs: 1000
  }));
  await call('acceptRun', { session: { backend: 'claude', sessionId: 's', cwd, effectiveCwd: cwd, permission },
    run: { runId: 'r', status: 'running', permission, ...(configured && { verificationPlan }) } });
  async function pass() {
    await call('beginVerification', { agentFinalText: 'agent' });
    for (let index = 0; index < 8; index++) {
      const text = '😀ok'+index+'\n/Users/test/secret\npid=12345';
      await call('recordVerificationCommand', { index, result: { status: 'passed', output: { text, head: text, tail: '' } } });
    }
    await call('finalizeRun', { status: 'completed', verification: { status: 'passed', passed: 8, total: 8 } });
  }
  return { db, sql, call, pass };
}

test('V22 reserved namespace blocked at both ingress points, absent from all ordinary pages', async t => {
  const { db, call, sql, pass } = await fixture(t);
  const bus = new EventBus(db);
  for (const forged of [{ itemId: summary }, { id: command(0) }, { type: 'verification_summary' }, { kind: 'verify_command' }]) {
    const ev = { runId: 'r', itemId: 'normal', seq: 1, type: 'tool_call', ...forged };
    assert.throws(() => bus.emit('r', ev), { code: 'reserved-verification-event' });
    await assert.rejects(call('upsertEventsBatch', { items: [ev] }), /Reserved verification event/);
  }
  await pass();
  const ev = { runId: 'r', seq: 1, itemId: 'ok', type: 'tool_call', payload: { text: 'normal' } };
  await call('upsertEventsBatch', { items: [ev] });
  assert.deepEqual(sql.prepare('SELECT seq FROM events ORDER BY seq').all().map(r => r.seq), [-9,-8,-7,-6,-5,-4,-3,-2,-1,1]);
  assert.deepEqual((await call('getRunEvents', { sinceSeq: -100 })).map(r => r.itemId), ['ok']);
  assert.equal((await call('readRunSection', { section: 'steps' })).totalItems, 1);
  assert.equal((await call('readRunSection', { section: 'tool', itemId: command(1) })).found, false);
  const detail = await call('getSessionDetail');
  assert.equal(detail.runs[0].verification.passed, 8);
  assert.equal(detail.runs[0].lastSeq, 1);
  assert.equal((await call('listSessions')).sessions[0].latestVerificationStatus, 'passed');
  assert.doesNotMatch(JSON.stringify(detail), /tensa:verify/);
});

test('UTF-16 verification pages are deterministic and outputs opt in', async t => {
  const { call, pass } = await fixture(t);
  await pass();
  const full = await call('readVerification', { includeCommandOutputs: true });
  assert.match(full.commands[7].outputText, /😀ok7/);
  assert.doesNotMatch(JSON.stringify(full), /Users|12345|pgid|argv/);
  let offset = 0, text = '';
  do {
    const page = await call('readVerification', { offset, limit: 7 });
    assert.equal(page.commands[0].outputText, undefined);
    assert.ok(page.text.isWellFormed());
    assert.ok(page.text.length > 0 && page.text.length <= 7);
    assert.equal(page.text, full.text.slice(offset, offset + page.text.length));
    assert.equal(page.nextOffset, offset + page.text.length < full.totalChars ? offset + page.text.length : null);
    text += page.text;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(text, full.text);
  assert.equal(text.length, full.totalChars);
});

for (const damage of ['delete','corrupt','summary','gc']) {
  test('V23 fail closed on ' + damage, async t => {
    const { call, pass, sql } = await fixture(t);
    await pass();
    if (damage === 'gc') {
      sql.exec('UPDATE runs SET ended_at=1');
      await call('runShardedGc');
    } else if (damage === 'corrupt') sql.exec("UPDATE events SET payload_json='{}' WHERE seq=-2");
    else sql.prepare('DELETE FROM events WHERE item_id=?').run(damage === 'summary' ? summary : command(0));
    const v = await call('getVerificationSummary');
    assert.notEqual(v.status, 'passed');
    assert.deepEqual([v.incomplete, v.freshness, v.freshnessReason], [true,'unknown','evidence-incomplete']);
    assert.equal(v.evidenceState, ['summary','gc'].includes(damage) ? 'unavailable' : 'incomplete');
  });
}

test('V24 existing v8, unconfigured run, missing run and future schema', async t => {
  const { call, sql } = await fixture(t, false);
  assert.equal(sql.prepare('PRAGMA user_version').get().user_version, 8);
  assert.equal(await call('getVerificationSummary'), null);
  assert.deepEqual(await call('readVerification', { runId: 'none' }), { found: false, section: 'verify' });
  assert.deepEqual(await call('readVerification'), { found: true, configured: false, section: 'verify', agentStatus: 'running',
    verification: null, snapshot: null, commands: [], text: '', totalChars: 0, nextOffset: null });
  sql.exec('PRAGMA user_version=9');
  assert.throws(() => runMigrations(sql), { code: 'schema-version-too-new' });
});

test('V12 lost finalize acknowledgement cannot replace output or repause a newer queue', async t => {
  const { call, pass } = await fixture(t);
  await pass();
  await call('enqueueFollowUp', { prompt: 'new follow up' });
  await call('finalizeRun', { status: 'completed', stopQueue: true });
  assert.equal((await call('getRun')).finalText, 'agent');
  assert.equal((await call('getQueuedFollowUp')).queuedFollowUp.error, null);
});

test('V23 evidence lost between command finish and terminal commit fails closed', async t => {
  const { call, sql } = await fixture(t);
  await call('beginVerification', { agentFinalText: 'agent' });
  for (let index = 0; index < 8; index++) {
    await call('recordVerificationCommand', { index, result: { status: 'passed' } });
  }
  sql.exec('DELETE FROM events WHERE seq=-3');
  await call('finalizeRun', { status: 'completed', verification: { status: 'passed', total: 8, passed: 8 } });
  const row = await call('getRun');
  assert.equal(row.status, 'failed');
  assert.equal(row.verification.status, 'failed');
  assert.equal(row.verification.freshnessReason, 'evidence-incomplete');
});

for (const source of ['command', 'summary']) test('P1-01 DB rejects incomplete ' + source, async t => {
  const { call } = await fixture(t);
  await call('beginVerification');
  for (let index = 0; index < 8; index++) {
    await call('recordVerificationCommand', { index, result: { status: 'passed', incomplete: source === 'command' && index === 3 } });
  }
  const receipt = await call('finalizeRun', { status: 'completed',
    verification: { status: 'passed', passed: 8, incomplete: source === 'summary' } });
  assert.equal(receipt.status, 'failed');
  assert.equal((await call('getRun')).verification.status, 'failed');
});

test('P2-06 reject invalid event sequences and paginate one astral character without stalling', async t => {
  const { call, pass } = await fixture(t);
  for (const key of ['seq', 'updatedSeq']) {
    for (const value of [-1, '1', NaN, Infinity, 1.1, Number.MAX_SAFE_INTEGER + 1, null]) {
      const event = { runId: 'r', itemId: 'ok', type: 'tool_call', seq: 1, [key]: value };
      await assert.rejects(call('upsertEventsBatch', { items: [event] }), /Reserved verification event/);
    }
  }
  await pass();
  const offset = (await call('readVerification')).text.indexOf('😀');
  const page = await call('readVerification', { offset, limit: 1 });
  assert.deepEqual([page.text, page.nextOffset], ['😀', offset + 2]);
});
