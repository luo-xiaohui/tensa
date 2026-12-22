import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, fsyncSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, writeFileSync
} from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from '../src/mac-agent-host/audit-log.mjs';
import { RunRegistry } from '../src/mac-agent-host/run-registry.mjs';

const meta = { task_id: 'one', turn: 1, handoff_nonce: 'f'.repeat(32) };
const body = { ...meta, status: 'completed', result_markdown: '实机协议 🖼' };
const content = JSON.stringify(body);
const hash = data => createHash('sha256').update(data).digest('hex');

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'receipt-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const stateDir = join(home, 'state'), outboxDir = join(home, 'outbox'), done = join(outboxDir, 'DONE.json');
  mkdirSync(outboxDir);
  const audit = new AuditLog(join(stateDir, 'audit.log'));
  const runs = new RunRegistry({ home, stateDir, audit });
  const issued = runs.issue('demo', { outboxDir, allowedTools: ['fs_write'], delivery: meta });
  const events = [];
  runs.subscribeRunEvents({ runId: 'demo', onVerifiedEvent: e => events.push(e) });
  const args = { path: done, content, overwrite: false };
  const call = (extra, options) => runs.dispatchTool('fs_write', { ...args, ...extra }, assert.fail, options);
  const proofs = () => events.filter(e => e.receipt_sha256);
  const row = runs.runs.get('demo');
  t.after(() => assert.equal(row.inFlight, 0));
  return { home, stateDir, runs, issued, outboxDir, done, args, call, events, proofs, row };
}

test('compatible handoff verifies raw bytes and never logs the nonce', async t => {
  const { stateDir, done, call, issued, proofs, events } = fixture(t);
  const { data } = await call();
  assert.deepEqual(data, { path: done, bytes_written: Buffer.byteLength(content) });
  assert.equal(issued.receipt_bound, true);
  assert.equal(statSync(done).mode & 0o777, 0o600);
  assert.equal(proofs().length, 1);
  const [event] = proofs();
  assert.equal(event.delivery_kind, 'handoff');
  assert.equal(event.target_hint, 'DONE.json');
  assert.equal(event.receipt_sha256, hash(readFileSync(done)));
  assert.equal(event.status, 'ok');
  assert.equal(event.phase, 'end');
  assert.ok(Number.isInteger(event.elapsed_ms));
  for (const text of [JSON.stringify(events), ...['audit.log', 'runs.json'].map(p => readFileSync(join(stateDir, p), 'utf8'))]) {
    assert.ok(!text.includes(meta.handoff_nonce));
  }
});

test('explicit token emits run proof and releases both references', async t => {
  const { call, issued, proofs } = fixture(t);
  await call({ _run_token: issued.run_token });
  assert.equal(proofs()[0].delivery_kind, 'run');
});

test('four concurrent retries yield a single proof, conflicting content loses', async t => {
  const { call, done, proofs } = fixture(t);
  const results = await Promise.all(Array.from({ length: 4 }, () => call()));
  assert.equal(results.filter(r => r.data.duplicate).length, 3);
  await assert.rejects(call({ content: JSON.stringify({ ...body, result_markdown: 'other' }) }), /Already/);
  assert.equal(proofs().length, 1);
  assert.deepEqual(JSON.parse(readFileSync(done)), body);
});

test('invalid registration fields, overwrite, invalid token and malformed JSON never fall back', async t => {
  const { call, done, proofs } = fixture(t);
  for (const change of [{ task_id: 'bad' }, { turn: 2 }, { handoff_nonce: 'a'.repeat(32) }]) {
    await assert.rejects(call({ content: JSON.stringify({ ...body, ...change }) }), /current/);
  }
  for (const extra of [{ overwrite: true }, { overwrite: null }, { overwrite: undefined }, { _run_token: 'invalid' },
    { content: content.replace('"turn":1', '"turn":1.0') }, { content: content.replace('{', '{"turn":1,') }]) {
    await assert.rejects(call(extra));
  }
  assert.ok(!existsSync(done));
  assert.deepEqual(proofs(), []);
});

test('cross-run actor and cross-task receipt are refused', async t => {
  const { runs, home, done, call } = fixture(t);
  const outboxDir = join(home, 'two');
  mkdirSync(outboxDir);
  const other = runs.issue('two', { outboxDir, delivery: { ...meta, task_id: 'two' } });
  await assert.rejects(call({ _run_token: other.run_token }), /not active/);
  await assert.rejects(call({ path: join(outboxDir, 'DONE.json') }), /current/);
  assert.ok(!existsSync(done));
});

test('renew rotates the nonce and produces a different proof', async t => {
  const { runs, call, proofs } = fixture(t);
  await call({ content: JSON.stringify({ ...meta, status: 'input_required', question: '补图' }) });
  const delivery = { ...meta, handoff_nonce: 'b'.repeat(32) };
  runs.renew('demo', { delivery });
  await assert.rejects(call(), /current/);
  await call({ content: JSON.stringify({ ...body, ...delivery }) });
  assert.equal(new Set(proofs().map(e => e.receipt_sha256)).size, 2);
});

test('revoked handoff remains intercepted', async t => {
  const { runs, call, done } = fixture(t);
  await runs.revoke('demo');
  await assert.rejects(call(), /not active/);
  assert.ok(!existsSync(done));
});

test('restart invalidates the old handoff', async t => {
  const { stateDir, home, args, done } = fixture(t);
  const runs = new RunRegistry({ home, stateDir });
  await runs.ready;
  await assert.rejects(runs.dispatchTool('fs_write', args, assert.fail), /restart/);
  assert.ok(!existsSync(done));
});

test('ordinary DONE.json in another directory goes to normal fs_write', async t => {
  const { runs, home, proofs } = fixture(t);
  const path = join(home, 'DONE.json');
  await runs.dispatchTool('fs_write', { path, content: 'ordinary' }, (_, args, actor) => {
    assert.equal(actor, null);
    writeFileSync(args.path, args.content);
    return {};
  });
  assert.equal(readFileSync(path, 'utf8'), 'ordinary');
  assert.equal(proofs().length, 0);
});

test('abort during flush removes staging file before publication', async t => {
  const { row, call, outboxDir, proofs } = fixture(t);
  await assert.rejects(call({}, { flush(fd) { fsyncSync(fd); row.revokedController.abort(); } }), /not active/);
  assert.deepEqual(readdirSync(outboxDir), []);
  assert.equal(proofs().length, 0);
});

test('paired legacy receipt requires a regular RESULT.md', async t => {
  const { outboxDir, call, proofs } = fixture(t);
  const path = join(outboxDir, 'RESULT.md');
  const legacy = { content: JSON.stringify({ ...meta, status: 'completed' }) };
  await assert.rejects(call(legacy), /Missing/);
  writeFileSync(path, 'existing result');
  await call(legacy);
  assert.equal(proofs().length, 1);
  assert.equal(readFileSync(path, 'utf8'), 'existing result');
});

test('register directory once including trailing slash', t => {
  const { runs, outboxDir } = fixture(t);
  assert.throws(() => runs.issue('second', { outboxDir: outboxDir + '/', delivery: meta }), /assigned/);
});

test('fs_edit and case aliases cannot modify managed files', async t => {
  const { runs, args, call, done, outboxDir } = fixture(t);
  await call();
  await assert.rejects(runs.dispatchTool('fs_edit', args, assert.fail), /cannot be edited/);
  await assert.rejects(call({ path: join(outboxDir, 'done.json') }), /assigned/);
  assert.equal(readFileSync(done, 'utf8'), content);
});

test('duplicate ends pair with starts and never renew proof', async t => {
  const { call, issued, events, proofs } = fixture(t);
  for (let i = 0; i < 2; i++) await call({ _run_token: issued.run_token });
  assert.deepEqual(events.map(e => e.phase), ['start', 'end', 'start', 'end']);
  assert.deepEqual(events.filter(e => e.phase === 'end').map(e => e.status), ['ok', 'duplicate']);
  assert.equal(events[0].call_id, events[1].call_id);
  assert.equal(events[2].call_id, events[3].call_id);
  assert.equal(proofs().length, 1);
});

test('expired run cannot deliver', async t => {
  const { row, call, done } = fixture(t);
  row.expiresAt = 0;
  await assert.rejects(call(), /not active/);
  assert.ok(!existsSync(done));
});

test('directory replacement fails identity check', async t => {
  const { outboxDir, call, done } = fixture(t);
  renameSync(outboxDir, outboxDir + '-prior');
  mkdirSync(outboxDir);
  await assert.rejects(call(), /directory changed/);
  assert.ok(!existsSync(done));
});

test('receipt and structured delivery contain no path-based commit operations', () => {
  for (const file of ['receipt', 'delivery']) {
    const text = readFileSync(new URL('../src/mac-agent-host/' + file + '.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(text, /linkSync|renameSync|writeFileSync|(?:fs\.)?promises\.(?:writeFile|rename|link)|delivery\.json/);
  }
});

test('missing hostsys refuses registration and fails closed on a bound slot', async t => {
  const { runs, call, outboxDir } = fixture(t);
  runs.hostsys = null;
  assert.throws(() => runs.issue('two', { outboxDir, delivery: meta }), /hostsys/);
  await assert.rejects(call(), /hostsys/);
  assert.deepEqual(readdirSync(outboxDir), []);
});

test('parent replaced by symlink while fsync is pending cannot receive content', async t => {
  const { call, outboxDir } = fixture(t);
  const old = outboxDir + '-old', other = outboxDir + '-other';
  mkdirSync(other);
  await assert.rejects(call({}, { async flush(fd) {
    fsyncSync(fd);
    renameSync(outboxDir, old);
    symlinkSync(other, outboxDir);
  } }));
  assert.deepEqual(readdirSync(old), []);
  assert.deepEqual(readdirSync(other), []);
});

test('asynchronous fsync interleaves with revoke and releases its waiter', async t => {
  const { runs, call, row, outboxDir, proofs } = fixture(t);
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  const write = call({}, { async flush(fd) { entered.resolve(); await gate.promise; fsyncSync(fd); } });
  await entered.promise;
  const revoking = runs.revoke('demo');
  assert.equal(row.status, 'revoked');
  assert.equal(row.inFlight, 1);
  gate.resolve();
  await assert.rejects(write, /not active/);
  const result = await revoking;
  assert.equal(result.in_flight_initial, 1);
  assert.equal(result.state, 'drained');
  assert.deepEqual(readdirSync(outboxDir), []);
  assert.deepEqual(proofs(), []);
});

test('same-inode staging tamper during flush cannot produce a verified receipt', async t => {
  const { call, outboxDir, proofs, row } = fixture(t);
  await assert.rejects(call({}, { flush(fd) {
    fsyncSync(fd);
    const [name] = readdirSync(outboxDir);
    writeFileSync(join(outboxDir, name), content.replace('one', 'two'));
  } }), /staging file changed/);
  assert.deepEqual(proofs(), []);
  assert.equal(row.deliverySlot.accepted, null);
  assert.deepEqual(readdirSync(outboxDir), []);
});

test('directory fsync failure resumes publication once and verifies published bytes', async t => {
  const { done, call, proofs, row } = fixture(t);
  const realSync = fs.fsyncSync;
  let attempts = 0;
  const sync = t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).isDirectory() && ++attempts === 1) throw Error('directory fsync failed');
    return realSync(fd);
  });
  syncBuiltinESMExports();
  t.after(() => { sync.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(call(), /directory fsync failed/);
  assert.equal(readFileSync(done, 'utf8'), content);
  assert.equal(row.deliverySlot.directorySynced, false);
  assert.equal(proofs().length, 0);
  writeFileSync(done, 'changed');
  await assert.rejects(call(), /Published delivery changed/);
  assert.equal(proofs().length, 0);
  writeFileSync(done, content);
  const retries = await Promise.all([call(), call(), call()]);
  assert.equal(retries.filter(r => r.data.duplicate).length, 2);
  assert.equal(attempts, 2);
  assert.equal(proofs().length, 1);
  assert.equal(proofs()[0].receipt_sha256, hash(content));
});
