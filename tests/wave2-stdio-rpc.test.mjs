import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { createStdioRpc } from '../src/shared/stdio-rpc.mjs';
import { LIMITS } from '../src/shared/constants.mjs';

function fixture(options) {
  const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const frames = [];
  proc.stdin.on('data', b => frames.push(JSON.parse(b)));
  return { proc, frames, rpc: createStdioRpc(proc, options), send: m => proc.stdout.write(JSON.stringify(m) + '\n') };
}

test('out-of-order replies and opposite-direction approval with same id', async () => {
  const { frames, rpc, send, proc } = fixture({ jsonrpc: true, onRequest: m => m === 'ask' ? { decision: 'decline' } : undefined });
  const a = rpc.request('a', {}), b = rpc.request('b', {});
  send({ id: 1, method: 'ask' });
  send({ id: 'x', method: 'unknown' });
  send({ id: 2, result: 'b' });
  send({ id: 1, result: 'a' });
  assert.deepEqual(await Promise.all([a, b]), ['a', 'b']);
  assert.equal(frames[2].result.decision, 'decline');
  assert.equal(frames[3].error.code, -32601);
  assert.ok(frames.every(m => m.jsonrpc === '2.0'));
  proc.stdout.end();
});

test('UTF-8 split, partial final frame and EOF settle all outstanding requests', async () => {
  const { rpc, proc } = fixture();
  const all = Promise.allSettled([rpc.request('first'), rpc.request('second')]);
  const bytes = Buffer.from('{"id":1,"result":"你好"}');
  proc.stdout.write(bytes.subarray(0, -4));
  proc.stdout.end(bytes.subarray(-4));
  const [a, b] = await all;
  assert.equal(a.value, '你好');
  assert.equal(b.reason.code, 'rpc-eof');
  await assert.rejects(rpc.request('third'), { code: 'rpc-eof' });
});

test('timeout drops late response and preserves structured errors', async () => {
  const { rpc, send } = fixture();
  await assert.rejects(rpc.request('x', {}, 5), { code: 'rpc-timeout' });
  send({ id: 1, result: {} });
  const b = rpc.request('y');
  send({ id: 2, error: { code: -32600, message: 'invalid', data: { detail: 'mismatch' } } });
  await assert.rejects(b, { code: -32600, data: { detail: 'mismatch' } });
});

for (const code of ['rpc-invalid', 'EPIPE', 'cli-frame-too-large']) test('stream failure ' + code, async () => {
  const { rpc, proc } = fixture();
  const p = rpc.request('x');
  if (code === 'EPIPE') proc.stdin.emit('error', Object.assign(new Error(), { code }));
  else proc.stdout.write(code === 'rpc-invalid' ? '{bad}\n' : 'x'.repeat(LIMITS.MAX_CLI_FRAME_BYTES + 1));
  await assert.rejects(p, { code });
  assert.equal((await rpc.closed).code, code);
});

test('writable backpressure keeps frame order', async () => {
  const { rpc, proc, frames } = fixture({ maxBufferedBytes: 640 * 1024 });
  proc.stdin.pause();
  for (let n = 0; n < 6; n++) rpc.notify('n', { n, text: 'a'.repeat(100000) });
  const end = once(proc.stdin, 'end');
  rpc.end();
  proc.stdin.resume();
  await end;
  assert.deepEqual(frames.map(f => f.params.n), [0,1,2,3,4,5]);
});
