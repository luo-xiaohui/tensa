import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  fsyncSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunRegistry } from '../src/mac-agent-host/run-registry.mjs';

const nonce = '1'.repeat(32);
const meta = { task_id: 's', turn: 1, handoff_nonce: nonce };

function fixture(t, options) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'deliver-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const outboxDir = join(home, 'outbox');
  mkdirSync(outboxDir);
  const runs = new RunRegistry({ home, stateDir: join(home, 'state') });
  const issued = runs.issue('r', { outboxDir, delivery: meta, ...options });
  const events = [];
  runs.subscribeRunEvents({ runId: 'r', onVerifiedEvent: e => events.push(e) });
  const send = async (action, args, opts) => (await runs.dispatchTool('subagent_' + action,
    { _run_token: issued.run_token, handoff_nonce: nonce, ...args }, assert.fail, opts)).data;
  const read = name => readFileSync(join(outboxDir, name), 'utf8');
  const done = () => JSON.parse(read('DONE.json'));
  const row = runs.runs.get('r');
  t.after(() => assert.equal(row.inFlight, 0));
  return { runs, send, read, done, home, outboxDir, row, events };
}

test('scope requires a matching actor, a live slot and the registered nonce', async t => {
  const { runs, send, outboxDir } = fixture(t);
  const other = runs.issue('other', { outboxDir });
  await assert.rejects(send('complete', { result: 'a', _run_token: other.run_token }), /active/);
  await assert.rejects(runs.dispatchTool('subagent_progress', { message: 'a', handoff_nonce: nonce }), /active/);
  await assert.rejects(send('complete', { result: 'a', handoff_nonce: 'wrong' }), /current/);
  await runs.revoke('r');
  await assert.rejects(send('complete', { result: 'a' }), /revoked/);
  assert.deepEqual(readdirSync(outboxDir), []);
});

test('progress truncates Unicode at 300 and completion is idempotent only for identical results', async t => {
  const { send, read, done, events } = fixture(t, { readOnly: true });
  await assert.rejects(send('progress', { message: ' ' }));
  await send('progress', { message: 'working' });
  const message = '🖼'.repeat(300);
  await send('progress', { message: message + 'extra' });
  assert.deepEqual(JSON.parse(read('progress.json')), { phase: 'running', message });
  assert.equal(events.at(-1).tool, 'subagent_progress');
  assert.equal(events.at(-1).message, message);
  await send('complete', { result: 'a', artifacts: 'one\ntwo\n' });
  assert.equal(events.at(-1).receipt_sha256, createHash('sha256').update(read('DONE.json')).digest('hex'));
  assert.deepEqual(done(), { ...meta, status: 'completed', touched_files: ['one', 'two'] });
  assert.ok((await send('complete', { result: 'a', artifacts: 'one\ntwo' })).duplicate);
  await assert.rejects(send('complete', { result: 'b', artifacts: 'one\ntwo' }), /Already/);
  await assert.rejects(send('progress', { message: 'late' }), /Already/);
  assert.equal(read('RESULT.md'), 'a');
  assert.equal(events.filter(e => e.receipt_sha256).length, 1);
  assert.ok(!JSON.stringify(events).includes(nonce));
});

test('request_images accepts 1–8 relative image names and emits a receipt proof', async t => {
  const { send, done, events } = fixture(t);
  for (const paths of ['../a.png', 'a/../b', '/absolute', 'a\n\nb', '', 'C:\\file', 'a\n'.repeat(9)]) {
    await assert.rejects(send('request_images', { paths }), /relative/);
  }
  await send('request_images', { paths: 'a.png\nsub/b.png' });
  assert.deepEqual(done(), { ...meta, status: 'input_required', requested_images: ['a.png', 'sub/b.png'], question: '请补充图片' });
  assert.ok(events.at(-1).receipt_sha256);
});

test('spoofed disk delivery registration is ignored', async t => {
  const { home, send, done } = fixture(t);
  const fake = { run_id: 'r', task_id: 'forged', turn: 999, handoff_nonce: '2'.repeat(32) };
  writeFileSync(join(home, 'delivery.json'), JSON.stringify(fake));
  await assert.rejects(send('complete', { handoff_nonce: fake.handoff_nonce, result: 'bad' }), /current/);
  await send('complete', { result: 'good' });
  assert.deepEqual(done(), { ...meta, status: 'completed', touched_files: [] });
});

for (const same of [true, false]) {
  for (const first of ['complete', 'inline']) {
    test('two concurrent entries, ' + (same ? 'equal' : 'conflicting') + ' bytes, ' + first + ' commits first', async t => {
      const { runs, send, read, outboxDir, events } = fixture(t);
      const gate = Promise.withResolvers(), entered = Promise.withResolvers();
      const pause = { async flush(fd) { fsyncSync(fd); entered.resolve(); await gate.promise; } };
      const path = join(outboxDir, 'DONE.json');
      // A legacy paired handoff requires its own RESULT when it is first to commit.
      if (same && first === 'inline') writeFileSync(join(outboxDir, 'RESULT.md'), 'answer');
      const content = same
        ? JSON.stringify({ handoff_nonce: nonce, status: 'completed', task_id: 's', touched_files: [], turn: 1 })
        : JSON.stringify({ ...meta, status: 'completed', result_markdown: 'different' });
      const calls = {
        complete: opts => send('complete', { result: 'answer' }, opts),
        inline: async opts => (await runs.dispatchTool('fs_write', { path, content, overwrite: false }, assert.fail, opts)).data
      };
      const waiting = calls[first === 'complete' ? 'inline' : 'complete'](pause);
      await entered.promise;
      const winner = await calls[first]();
      assert.ok(!winner.duplicate);
      gate.resolve();
      if (same) assert.equal((await waiting).duplicate, true);
      else await assert.rejects(waiting, /Already/);
      assert.equal(events.filter(e => e.receipt_sha256).length, 1);
      assert.equal(readdirSync(outboxDir).some(p => p.startsWith('.delivery-')), false);
      if (same || first === 'complete') assert.equal(read('RESULT.md'), 'answer');
      else assert.deepEqual(readdirSync(outboxDir), ['DONE.json']);
      assert.equal(read('DONE.json') === content, same || first === 'inline');
    });
  }
}

test('synchronous exclusive rotation archives both files, rejects all prior nonces', async t => {
  const { send, runs, row, done, read } = fixture(t);
  await send('complete', { result: 'first' });
  const old = row.deliverySlot, next = '2'.repeat(32);
  const result = runs.rotateDelivery('r', { taskId: 's', turn: 2, nonce: next });
  assert.ok(!(result instanceof Promise));
  assert.notEqual(row.deliverySlot, old);
  assert.equal(row.deliverySlot.accepted, null);
  assert.equal(JSON.parse(read('DONE-prev-1.json')).turn, 1);
  assert.equal(read('RESULT-prev-1.md'), 'first');
  await assert.rejects(send('complete', { result: 'stale' }), /current/);
  await send('complete', { handoff_nonce: next, result: 'new' });
  assert.equal(done().turn, 2);
  assert.throws(() => runs.rotateDelivery('r', { nonce }), /rotation/);
  runs.rotateDelivery('r', { nonce: '3'.repeat(32), archive: { done: 'old.json', result: 'old.md' } });
  assert.equal(read('old.md'), 'new');
  assert.throws(() => runs.rotateDelivery('r', { nonce: next }), /rotation/);
});

test('archive collision rolls back the first rename and preserves the old slot', async t => {
  const { send, runs, row, read, outboxDir } = fixture(t);
  await send('complete', { result: 'original' });
  const old = row.deliverySlot;
  writeFileSync(join(outboxDir, 'RESULT-prev-1.md'), 'reserved');
  assert.throws(() => runs.rotateDelivery('r', { nonce: '2'.repeat(32) }), { code: 'EEXIST' });
  assert.equal(row.deliverySlot, old);
  assert.equal(read('RESULT.md'), 'original');
  assert.equal(read('RESULT-prev-1.md'), 'reserved');
  assert.ok(read('DONE.json'));
});

test('rotation while staging invalidates both temp files, directory swap blocks rotation', async t => {
  const { send, runs, outboxDir } = fixture(t);
  let rotated = false;
  await assert.rejects(send('complete', { result: 'first' }, { flush(fd) {
    fsyncSync(fd);
    if (!rotated) runs.rotateDelivery('r', { nonce: '2'.repeat(32), archive: false });
    rotated = true;
  } }), /current/);
  assert.deepEqual(readdirSync(outboxDir), []);
  renameSync(outboxDir, outboxDir + '-old');
  mkdirSync(outboxDir);
  assert.throws(() => runs.rotateDelivery('r', { nonce: '3'.repeat(32) }), /changed/);
});

test('delivery fails closed without hostsys for all three tools', async t => {
  const { runs, send, outboxDir } = fixture(t);
  runs.hostsys = null;
  for (const [tool, args] of [['complete', { result: 'a' }], ['progress', { message: 'm' }], ['request_images', { paths: 'a' }]]) {
    await assert.rejects(send(tool, args), /hostsys/);
  }
  assert.deepEqual(readdirSync(outboxDir), []);
});

test('result validation and failed delivery', async t => {
  const { send, done, read } = fixture(t);
  for (const result of [' ', '字'.repeat(350000)]) await assert.rejects(send('complete', { result }), /large/);
  await send('complete', { result: 'failure', status: 'failed' });
  assert.equal(done().error, 'failure');
  assert.equal(read('RESULT.md'), 'failure');
});

test('failed exclusive DONE publication restores prior RESULT and cleans staging', async t => {
  const { send, runs, read, row, outboxDir, events } = fixture(t);
  writeFileSync(join(outboxDir, 'RESULT.md'), 'prior');
  const hostsys = runs.hostsys;
  runs.hostsys = Object.create(hostsys, {
    linkAt: { value() { throw Error('injected link failure'); } }
  });
  await assert.rejects(send('complete', { result: 'new' }), /injected link failure/);
  assert.equal(read('RESULT.md'), 'prior');
  assert.deepEqual(readdirSync(outboxDir), ['RESULT.md']);
  assert.equal(row.deliverySlot.accepted, null);
  assert.ok(!events.some(e => e.receipt_sha256));
  runs.hostsys = hostsys;
  await send('complete', { result: 'retry' });
  assert.equal(read('RESULT.md'), 'retry');
});
