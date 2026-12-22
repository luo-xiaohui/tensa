import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateDone } from '../src/backends/gemini-desktop/index.mjs';

// Staged text that accompanies an image request (input_required + requested_images + result_markdown).
// It is accepted as progress text only: never published as RESULT.md, never reported as inline.
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const STAGE = '## 阶段结论\n\n已检查 1/2 批截图，需要下一批。';

function outbox(t) {
  const dir = realpathSync(mkdtempSync(join(ROOT, 'tmp-partial-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = join(dir, 'RESULT.md');
  const done = join(dir, 'DONE.json');
  const send = fields => writeFileSync(done, JSON.stringify({
    task_id: 'gd', turn: 2, handoff_nonce: 'active', status: 'input_required',
    result_markdown: STAGE, requested_images: ['shots/b.png'], ...fields
  }));
  const check = opts => validateDone(done, result, { taskId: 'gd', turn: 2, nonce: 'active', inlineOutbox: dir, ...opts });
  return { result, send, check };
}

test('staged text with an image request is accepted without publishing RESULT.md', t => {
  const { result, send, check } = outbox(t);
  send({});
  const first = check();
  assert.equal(first.ready, true);
  assert.equal(first.inline, false);
  assert.equal(first.status, 'input_required');
  assert.equal(first.resultText, STAGE);
  assert.deepEqual(first.requestedImages, ['shots/b.png']);
  assert.equal(existsSync(result), false);
  assert.equal(check().resultText, STAGE, 'repeat polling is stable');
  assert.equal(existsSync(result), false, 'repeat polling still never writes RESULT.md');
});

test('boundaries: exactly 8 images and exactly 1 MiB of text are accepted', t => {
  const { result, send, check } = outbox(t);
  const eight = Array.from({ length: 8 }, (_, i) => `shots/${i}.png`);
  send({ requested_images: eight });
  assert.deepEqual(check().requestedImages, eight);
  const big = 'a'.repeat(1024 * 1024);
  send({ result_markdown: big });
  const res = check();
  assert.equal(res.ready, true);
  assert.equal(res.inline, false);
  assert.equal(res.resultText, big);
  assert.equal(existsSync(result), false);
});

test('an existing, different RESULT.md is a conflict and is left untouched', t => {
  const { result, send, check } = outbox(t);
  writeFileSync(result, 'earlier answer', { mode: 0o600 });
  send({});
  const res = check();
  assert.equal(res.ready, false);
  assert.equal(res.invalid, true);
  assert.equal(res.conflict, true);
  assert.equal(readFileSync(result, 'utf8'), 'earlier answer');
});

test('wrong session/turn, old nonce and disabled inline delivery are rejected', t => {
  const { result, send, check } = outbox(t);
  for (const bad of [{ task_id: 'else' }, { turn: 3 }, { turn: 1 }, { handoff_nonce: 'old' }]) {
    send(bad);
    const res = check();
    assert.equal(res.ready, false, JSON.stringify(bad));
    assert.equal(res.invalid, true, JSON.stringify(bad));
  }
  send({});
  for (const inlineOutbox of [null, undefined, '', '/unrelated']) {
    const res = check({ inlineOutbox });
    assert.equal(res.ready, false, `inlineOutbox=${inlineOutbox}`);
    assert.equal(res.invalid, true, `inlineOutbox=${inlineOutbox}`);
  }
  assert.equal(existsSync(result), false);
});

test('malformed image lists and oversized or non-string text are rejected', t => {
  const { result, send, check } = outbox(t);
  const nine = Array.from({ length: 9 }, (_, i) => `shots/${i}.png`);
  const cases = {
    'missing list': { requested_images: undefined },
    'string instead of array': { requested_images: 'shots/b.png' },
    'object instead of array': { requested_images: { 0: 'shots/b.png' } },
    'empty list': { requested_images: [] },
    'more than 8': { requested_images: nine },
    'empty string item': { requested_images: [''] },
    'non-string item': { requested_images: [42] },
    'null item': { requested_images: ['shots/a.png', null] },
    'text over 1 MiB': { result_markdown: 'a'.repeat(1024 * 1024 + 1) },
    'non-string text': { result_markdown: 42 },
    'blank text': { result_markdown: ' ​\n' }
  };
  for (const [name, fields] of Object.entries(cases)) {
    send(fields);
    const res = check();
    assert.equal(res.ready, false, name);
    assert.equal(res.invalid, true, name);
  }
  assert.equal(existsSync(result), false);
});
