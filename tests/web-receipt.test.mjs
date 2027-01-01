import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createReceiptLedger, createWebReceiptLedger, probeStorage, sendWithReceipt } from '../src/ui/shared/receipt.mjs';
import { createSubmission } from '../src/ui/web/dispatch.mjs';

function fakeStorage() {
  const m = new Map();
  return {
    m,
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: k => { m.delete(k); }
  };
}
const loc = { origin: 'http://127.0.0.1:7777', pathname: '/console' };
const lost = () => Object.assign(Error('disconnected'), { code: 'outcome-unknown' });
const ok = r => Boolean(r?.sessionId && r?.runId);

test('web ledger restores a key after a same-tab reload and persists only digests, keys and times', async () => {
  const storage = fakeStorage();
  const secret = { prompt: 'TOP-SECRET-PROMPT', cwd: '/Users/x/private-dir', sessionId: 'sess_hidden_123', ticket: 'adm_ticket_zzz' };
  const a = createWebReceiptLedger({ getStorage: () => storage, location: loc });
  assert.equal(a.persistent, true);
  const t1 = await a.begin('runs.start', secret);
  const raw = [...storage.m.values()].join('\n');
  for (const v of Object.values(secret)) assert.ok(!raw.includes(v), `plaintext ${v} leaked`);
  assert.ok(!raw.includes('runs.start'));
  const state = JSON.parse(storage.m.get('agysub.receipt.v1.admin'));
  for (const [digest, e] of Object.entries(state.entries)) {
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(Object.keys(e).sort(), ['k', 't']);
  }

  const reloaded = createWebReceiptLedger({ getStorage: () => storage, location: loc });
  const t2 = await reloaded.begin('runs.start', { ...secret });
  assert.equal(t2.key, t1.key);
  assert.equal(t2.reused, true);
  // Method, params and identity scope all separate keys.
  assert.notEqual((await reloaded.begin('runs.fork', secret)).key, t1.key);
  assert.notEqual((await reloaded.begin('runs.start', { ...secret, prompt: 'other' })).key, t1.key);
  const embed = createWebReceiptLedger({ embedded: true, getStorage: () => storage, location: loc });
  assert.notEqual((await embed.begin('runs.start', secret)).key, t1.key);
  assert.ok(storage.m.has('agysub.receipt.v1.embed'));
  const otherPath = createWebReceiptLedger({ getStorage: () => storage, location: { ...loc, pathname: '/other' } });
  assert.notEqual((await otherPath.begin('runs.start', secret)).key, t1.key);
});

test('opaque sandbox storage falls back to memory only', async () => {
  assert.equal(probeStorage(() => { throw new DOMException('denied', 'SecurityError'); }), null);
  const broken = { getItem() { throw Error('x'); }, setItem() { throw Error('x'); }, removeItem() {} };
  assert.equal(probeStorage(() => broken), null);
  const ledger = createWebReceiptLedger({ embedded: true, getStorage: () => { throw Error('opaque'); }, location: loc });
  assert.equal(ledger.persistent, false);
  const t1 = await ledger.begin('runs.fork', { sessionId: 's', prompt: 'p' });
  assert.equal((await ledger.begin('runs.fork', { prompt: 'p', sessionId: 's' })).key, t1.key);
  // A fresh memory ledger (= reload) cannot recover it.
  const again = createWebReceiptLedger({ embedded: true, getStorage: () => { throw Error('opaque'); }, location: loc });
  assert.notEqual((await again.begin('runs.fork', { sessionId: 's', prompt: 'p' })).key, t1.key);
});

test('fork: lost receipt keeps the key for a manual retry, success forces a fresh key, no auto replay', async () => {
  const ledger = createReceiptLedger({ scope: 'native-workspace' });
  const calls = [];
  let mode = 'lost';
  const send = async params => {
    calls.push(params);
    if (mode === 'lost') throw lost();
    if (mode === 'empty') return {};
    return { sessionId: 'fork_1', runId: 'r1' };
  };
  const params = { sessionId: 'src', prompt: 'branch it' };
  const e1 = await sendWithReceipt(ledger, 'runs.fork', params, send, ok).catch(e => e);
  assert.equal(e1.receiptPending, true);
  assert.equal(calls.length, 1, 'never replays by itself');
  mode = 'empty';
  const e2 = await sendWithReceipt(ledger, 'runs.fork', params, send, ok).catch(e => e);
  assert.match(e2.message, /回执/);
  assert.equal(e2.receiptPending, true);
  mode = 'ok';
  await sendWithReceipt(ledger, 'runs.fork', { ...params }, send, ok);
  await sendWithReceipt(ledger, 'runs.fork', params, send, ok);
  const keys = calls.map(c => c.idempotencyKey);
  assert.equal(calls.length, 4);
  assert.equal(keys[0], keys[1]);
  assert.equal(keys[0], keys[2]);
  assert.notEqual(keys[3], keys[0]);
  assert.ok(keys.every(k => typeof k === 'string' && k.length <= 128));
  assert.deepEqual(calls[0], { ...params, idempotencyKey: keys[0] });
});

test('refusals: first-attempt refusal drops, refusal of a reused key keeps, conflicts drop', async () => {
  const ledger = createReceiptLedger({ scope: 's' });
  const p = { sessionId: 's1', prompt: 'x' };
  const fail = code => async () => { throw Object.assign(Error(code), { code }); };
  const e1 = await sendWithReceipt(ledger, 'runs.start', p, fail('queue-full'), ok).catch(e => e);
  assert.equal(e1.receiptPending, false);
  assert.equal(await ledger.has('runs.start', p), false);
  await sendWithReceipt(ledger, 'runs.start', p, fail('outcome-unknown'), ok).catch(() => {});
  const e2 = await sendWithReceipt(ledger, 'runs.start', p, fail('host-rate-limit'), ok).catch(e => e);
  assert.equal(e2.receiptPending, true);
  assert.equal(await ledger.has('runs.start', p), true);
  const e3 = await sendWithReceipt(ledger, 'runs.start', p, fail('idempotency-conflict'), ok).catch(e => e);
  assert.equal(e3.receiptPending, false);
  assert.equal(await ledger.has('runs.start', p), false);
});

test('expired receipts are not reused', async () => {
  let t = 1000;
  const ledger = createReceiptLedger({ scope: 's', ttlMs: 100, now: () => t });
  const a = await ledger.begin('runs.start', { prompt: 'x' });
  t += 50;
  assert.equal((await ledger.begin('runs.start', { prompt: 'x' })).key, a.key);
  t += 200;
  assert.notEqual((await ledger.begin('runs.start', { prompt: 'x' })).key, a.key);
});

test('new-run submission reuses the key across a reload and keeps the createSubmission(store) interface', async () => {
  const storage = fakeStorage();
  const ledger = () => createWebReceiptLedger({ getStorage: () => storage, location: loc });
  const keys = [];
  let fail = true;
  const store = { async request(method, params) {
    assert.equal(method, 'runs.start');
    keys.push(params.idempotencyKey);
    if (fail) throw lost();
    return { sessionId: 's', runId: 'r' };
  } };
  const data = { prompt: 'new task', cwd: '/tmp/x', backend: 'claude' };
  const submit = createSubmission(store, { ledger: ledger() });
  await assert.rejects(submit(data), /disconnected/);
  assert.deepEqual(submit.unconfirmed(), [data]);
  assert.equal(submit.needsReceipt(data), true);

  const afterReload = createSubmission(store, { ledger: ledger() });
  assert.deepEqual(afterReload.unconfirmed(), [], 'prompts are never restored');
  assert.equal(await afterReload.hasPendingReceipt(data), true);
  fail = false;
  await afterReload({ ...data });
  await afterReload(data);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[2], keys[0]);
  assert.equal(await afterReload.hasPendingReceipt(data), false);
});

test('workspace wires unqueued follow-ups and forks through the receipt ledger and leaves queue keys alone', () => {
  const src = readFileSync(new URL('../src/ui/native/components/workspace.mjs', import.meta.url), 'utf8');
  assert.match(src, /sendWithReceipt\(receipts, 'runs\.start'/);
  assert.match(src, /sendWithReceipt\(receipts, 'runs\.fork'/);
  assert.match(src, /idempotencyKey: queued\.idempotencyKey/);
  assert.match(src, /idempotencyKey: `queued_\$\{globalThis\.crypto\.randomUUID\(\)\}`/);
  assert.doesNotMatch(src, /store\.request\('runs\.fork', \{/);
});

test('same prompt in two host conversations keeps distinct drafts and retry keys across a late reply', async () => {
  const storage = fakeStorage();
  const sent = [];
  let scope = 'claude:privateA';
  const first = Promise.withResolvers();
  const started = Promise.withResolvers();
  const store = { hostScoped: true, request(_, params) {
    sent.push(params);
    if (sent.length === 1) { started.resolve(); return first.promise; }
    if (sent.length === 2) throw lost();
    return { sessionId: 's', runId: 'r' };
  } };
  const make = () => createSubmission(store, { getScope: () => scope,
    ledger: createWebReceiptLedger({ embedded: true, getStorage: () => storage, location: loc }) });
  const submit = make();
  const task = { prompt: 'private task' };
  const pending = submit(task);
  await started.promise;
  scope = 'claude:privateB';
  first.reject(lost());
  await assert.rejects(pending);
  assert.deepEqual(submit.unconfirmed(), []);
  assert.equal(submit.needsReceipt(task), false);
  assert.equal(await submit.hasPendingReceipt(task), false);
  await assert.rejects(submit(task));
  assert.notEqual(sent[0].idempotencyKey, sent[1].idempotencyKey);
  scope = 'claude:privateA';
  assert.deepEqual(submit.unconfirmed(), [task]);
  assert.equal(await make().hasPendingReceipt(task), true);
  await submit(task);
  assert.equal(sent[2].idempotencyKey, sent[0].idempotencyKey);
  assert.deepEqual(submit.unconfirmed(), []);
  scope = 'claude:privateB';
  assert.deepEqual(submit.unconfirmed(), [task]);
  await make()(task);
  assert.equal(sent[3].idempotencyKey, sent[1].idempotencyKey);
  assert.ok(!JSON.stringify([...storage.m]).includes('private'));
  assert.deepEqual(Object.keys(sent[0]).sort(), ['idempotencyKey', 'prompt']);
});

test('quota cooldown refuses a fresh dispatch but cannot resolve a lost receipt', async () => {
  const ledger = createReceiptLedger({ scope: 'cooldown' });
  const data = { backend: 'codex', prompt: 'check', cwd: '/repo' };
  let code = 'backend-quota-cooldown';
  const submit = createSubmission({ request: async () => { throw Object.assign(Error(code), { code }); } }, { ledger });
  await assert.rejects(submit(data), { code, receiptPending: false });
  assert.deepEqual(submit.unconfirmed(), []);
  assert.equal(await submit.hasPendingReceipt(data), false);
  code = 'outcome-unknown';
  await assert.rejects(submit(data), { receiptPending: true });
  code = 'backend-quota-cooldown';
  await assert.rejects(submit(data), { receiptPending: true });
  assert.equal(await submit.hasPendingReceipt(data), true);
});
