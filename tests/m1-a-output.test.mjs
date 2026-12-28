import test from 'node:test';
import assert from 'node:assert/strict';
import { createVerificationOutputCollector as collector } from '../src/shared/verification-output.mjs';

test('20 MiB flood retains fixed head and tail, exact byte and omission counts', () => {
  const c = collector(), block = Buffer.alloc(65536, 120);
  c.push('first');
  for (let i = 0; i < 320; i++) c.push(block);
  c.push('last');
  const r = c.finalize();
  assert.equal(r.totalChars, 20 * 1024 ** 2 + 9);
  assert.equal(r.totalBytes, r.totalChars);
  assert.equal(r.droppedChars, r.totalChars - 16384);
  assert.equal(r.head.length, 4096);
  assert.equal(r.tail.length, 12288);
  assert.ok(r.truncated && r.text.startsWith('first') && r.text.endsWith('last') && r.text.includes('截断'));
  assert.equal(c.finalize(), r);
});

test('UTF-8 split at every byte', () => {
  const c = collector(), s = '中文🔒abc🍏'.repeat(600);
  for (const b of Buffer.from(s)) c.push(Buffer.from([b]));
  assert.equal(c.finalize().text, s);
  assert.equal(c.finalize().totalBytes, Buffer.byteLength(s));
});

test('V13 credentials across chunks and internal scan windows', () => {
  for (const key of ['sk-' + 'x'.repeat(32), 'ghp_' + 'x'.repeat(30), 'Bearer ' + 'x'.repeat(32),
    'AKIA' + 'X'.repeat(16), 'sk-' + 'x'.repeat(30000)]) {
    for (const offset of [0, 3560, 3582, 4094]) {
      const c = collector();
      c.push('a'.repeat(offset) + ' ' + key.slice(0, 9));
      c.push(key.slice(9) + ' done');
      const r = c.finalize();
      assert.ok(r.redacted && r.text.endsWith(' done'));
      assert.doesNotMatch(r.text, /xxx/i);
    }
  }
});

test('V13 multi-line PEM including missing footer and truncation', () => {
  for (const complete of [true, false]) {
    const c = collector({ headChars: 32, tailChars: 12 });
    const value = 'start-----BEGIN RSA PRIVATE KEY-----\n' + 'SENSITIVE\n'.repeat(2500)
      + (complete ? '-----END RSA PRIVATE KEY-----' + 'y'.repeat(100) + 'end' : '');
    for (let i = 0; i < value.length; i += 7) c.push(value.slice(i, i + 7));
    const r = c.finalize();
    assert.ok(r.redacted && r.text.includes('[REDACTED:PEM_KEY]'));
    assert.ok(!r.text.includes('SENSITIVE'));
    assert.equal(r.truncated, complete);
    assert.equal(r.text.endsWith('end'), complete);
  }
});

test('PEM starts immediately inside a long credential continuation', () => {
  for (let i = 0; i < 20; i++) {
    const c = collector();
    c.push('task-runner sk-' + 'x'.repeat(8180 + i));
    c.push('-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----');
    assert.equal(c.finalize().text, 'task-runner <redacted>[REDACTED:PEM_KEY]');
  }
});

test('interleaving stderr cannot split a UTF-8 character or credential on stdout', () => {
  const c = collector();
  const value = Buffer.from('好 sk-' + 'X'.repeat(32));
  c.push(value.subarray(0, 1));
  c.push('warning\n', 'stderr');
  c.push(value.subarray(1, 12));
  c.push('warning\n', 'stderr');
  c.push(value.subarray(12));
  const r = c.finalize();
  assert.doesNotMatch(r.text, /X|�/);
  assert.ok(r.redacted && r.text.includes('好') && r.text.includes('warning'));
});

test('credentials survive neither the 3584 scan cut nor a split input chunk', () => {
  const secret = 'Q7z'.repeat(12);
  const values = ['glpat-', 'hf_', 'AIza', 'ya29.', 'npm_', 'Basic ', 'Bearer ',
    'e30.e30.', 'sk_live_', 'sk_test_', 'rk_live_', 'rk_test_', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhIn0.',
    ...[...'baprs'].map(c => 'xox' + c + '-123456-')].map(prefix => prefix + secret);
  values.push('https://user:' + secret + '@host/path', 'redis://u:p@' + secret + '@host',
    '{"password":"' + secret + '","ok":true}', 'api_key=' + secret + ',n=1', 'token=' + secret,
    'clientSecret="' + secret + ' space"', 'AccountKey=' + secret + ';',
    '?X-Amz-Signature=' + secret + '&n=1', 'Cookie: a=1; b=' + secret);
  for (const value of values) {
    for (let offset = 0; offset <= value.length; offset++) {
      const input = 'a'.repeat(3583 - offset) + ';' + value + '\ndone' + '.'.repeat(600);
      const c = collector();
      c.push(input.slice(0, 3584));
      c.push(input.slice(3584, 4096));
      c.push(input.slice(4096));
      const r = c.finalize();
      assert.ok(r.redacted && !r.text.includes('Q7z') && r.text.includes('done'), value + ' at ' + offset);
    }
  }
});

test('multi-window credentials suppress their suffix and keep following output', () => {
  for (const [prefix, suffix] of [['glpat-', ' '], ['https://user:', '@host/'],
    ['token=', ','], ['{"password":"', '"}']]) {
    const c = collector();
    c.push(prefix + 'Q7z'.repeat(5000) + suffix + ' done');
    const r = c.finalize();
    assert.ok(r.redacted && !r.text.includes('Q7z') && r.text.endsWith(' done'), prefix);
  }
});

test('late data after finalize is ignored on both pipes', () => {
  const c = collector();
  c.push('ok');
  const before = { ...c.finalize() };
  c.push('late');
  c.push(Buffer.from('late'), 'stderr');
  assert.deepEqual(c.finalize(), before);
});

test('a long progress line is not a JWT', () => {
  const c = collector();
  const line = 'running' + '.'.repeat(9000) + 'done';
  c.push(line);
  assert.equal(c.finalize().text, line);
});
