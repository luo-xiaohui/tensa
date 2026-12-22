import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_JSON_DEPTH,
  MAX_RECEIPT_BYTES,
  MAX_RESULT_MARKDOWN_BYTES,
  parseStrictReceiptJson,
  validateReceipt
} from '../src/mac-agent-host/receipt-validate.mjs';

const TASK_ID = 'task_demo_001';
const TURN = 2;
const NONCE = 'nonce_demo_abc123';

function makePayload(overrides = {}) {
  return {
    task_id: TASK_ID,
    turn: TURN,
    handoff_nonce: NONCE,
    status: 'completed',
    result_markdown: 'Sample completed answer.',
    touched_files: [],
    ...overrides
  };
}

// Receipt validation covers both task identity and the returned payload.

test('test_valid_completed_receipt', () => {
  const payload = makePayload();
  const parsed = validateReceipt(JSON.stringify(payload), TASK_ID, TURN, NONCE);
  assert.equal(typeof parsed, 'object');
  assert.notEqual(parsed, null);
  assert.equal(parsed.task_id, TASK_ID);
  assert.equal(parsed.turn, TURN);
  assert.equal(parsed.handoff_nonce, NONCE);
  assert.equal(parsed.status, 'completed');
  assert.equal(parsed.result_markdown, 'Sample completed answer.');
});

test('test_valid_input_required_receipt', () => {
  const payload = {
    task_id: TASK_ID,
    turn: TURN,
    handoff_nonce: NONCE,
    status: 'input_required',
    question: 'Which target file should be updated?'
  };
  const parsed = validateReceipt(JSON.stringify(payload), TASK_ID, TURN, NONCE);
  assert.equal(parsed.status, 'input_required');
  assert.equal(parsed.question, 'Which target file should be updated?');
});

test('test_valid_failed_receipt', () => {
  const payload = {
    task_id: TASK_ID,
    turn: TURN,
    handoff_nonce: NONCE,
    status: 'failed',
    error: 'Simulated validation failure.'
  };
  const parsed = validateReceipt(JSON.stringify(payload), TASK_ID, TURN, NONCE);
  assert.equal(parsed.status, 'failed');
  assert.equal(parsed.error, 'Simulated validation failure.');
});

test('test_wrong_turn', () => {
  const payload = makePayload({ turn: TURN + 1 });
  assert.throws(() => validateReceipt(JSON.stringify(payload), TASK_ID, TURN, NONCE));
});

test('test_mismatched_identity_or_status', () => {
  const cases = [
    makePayload({ task_id: 'task_other_999' }),
    makePayload({ handoff_nonce: 'nonce_other_xyz' }),
    makePayload({ status: 'running' })
  ];
  for (const payload of cases) {
    assert.throws(() => validateReceipt(JSON.stringify(payload), TASK_ID, TURN, NONCE));
  }
});

test('test_empty_answer_and_missing_status_fields', () => {
  const cases = [
    makePayload({ result_markdown: '' }),
    makePayload({ result_markdown: '   \n\t  ' }),
    makePayload({ result_markdown: '\u200b\u200c\u200d\ufeff ' }),
    {
      task_id: TASK_ID,
      turn: TURN,
      handoff_nonce: NONCE,
      status: 'completed'
    },
    {
      task_id: TASK_ID,
      turn: TURN,
      handoff_nonce: NONCE,
      status: 'input_required',
      question: ''
    },
    {
      task_id: TASK_ID,
      turn: TURN,
      handoff_nonce: NONCE,
      status: 'input_required',
      question: '   '
    },
    {
      task_id: TASK_ID,
      turn: TURN,
      handoff_nonce: NONCE,
      status: 'input_required'
    },
    {
      task_id: TASK_ID,
      turn: TURN,
      handoff_nonce: NONCE,
      status: 'failed',
      error: ''
    },
    {
      task_id: TASK_ID,
      turn: TURN,
      handoff_nonce: NONCE,
      status: 'failed',
      error: '  \n '
    },
    {
      task_id: TASK_ID,
      turn: TURN,
      handoff_nonce: NONCE,
      status: 'failed'
    }
  ];
  for (const payload of cases) {
    assert.throws(() => validateReceipt(JSON.stringify(payload), TASK_ID, TURN, NONCE));
  }
});

test('test_wrong_types', () => {
  const nonStringContents = [
    null,
    undefined,
    123,
    makePayload(),
    Buffer.from('{"task_id":"task_demo_001"}')
  ];
  for (const badContent of nonStringContents) {
    assert.throws(() => validateReceipt(badContent, TASK_ID, TURN, NONCE), /Invalid receipt size/);
  }

  const badJsonStrings = ['not json', '[]', '"just a string"', '42', 'null'];
  for (const raw of badJsonStrings) {
    assert.throws(() => validateReceipt(raw, TASK_ID, TURN, NONCE));
  }

  const badFieldPayloads = [
    makePayload({ turn: String(TURN) }),
    makePayload({ turn: true }),
    makePayload({ task_id: 101 }),
    makePayload({ handoff_nonce: null }),
    makePayload({ result_markdown: 123 }),
    makePayload({ result_markdown: ['not', 'a', 'string'] }),
    {
      task_id: TASK_ID,
      turn: TURN,
      handoff_nonce: NONCE,
      status: 'input_required',
      question: 999
    },
    {
      task_id: TASK_ID,
      turn: TURN,
      handoff_nonce: NONCE,
      status: 'failed',
      error: { detail: 'wrong type' }
    }
  ];
  for (const payload of badFieldPayloads) {
    assert.throws(() => validateReceipt(JSON.stringify(payload), TASK_ID, TURN, NONCE));
  }

  const boolTurnPayload = makePayload({ turn: true });
  assert.throws(() => validateReceipt(JSON.stringify(boolTurnPayload), TASK_ID, 1, NONCE));
});

test('test_duplicate_keys', () => {
  const duplicateCases = [
    '{"task_id":"task_demo_001","task_id":"task_demo_001","turn":2,"handoff_nonce":"nonce_demo_abc123","status":"completed","result_markdown":"ok"}',
    '{"task_id":"other_task","task_id":"task_demo_001","turn":2,"handoff_nonce":"nonce_demo_abc123","status":"completed","result_markdown":"ok"}',
    '{"task_id":"task_demo_001","turn":2,"handoff_nonce":"nonce_demo_abc123","status":"failed","status":"completed","result_markdown":"ok"}'
  ];
  for (const raw of duplicateCases) {
    assert.throws(() => validateReceipt(raw, TASK_ID, TURN, NONCE), /Duplicate delivery field\./);
  }
});

// --- Additional receipt.py parity tests (paired mode, partial answers, size caps) ---

test('paired mode allows completed receipt without inline result_markdown', () => {
  const raw = JSON.stringify({
    task_id: TASK_ID,
    turn: TURN,
    handoff_nonce: NONCE,
    status: 'completed'
  });
  assert.throws(() => validateReceipt(raw, TASK_ID, TURN, NONCE, { paired: false }), /Missing delivery text/);
  const parsed = validateReceipt(raw, TASK_ID, TURN, NONCE, { paired: true });
  assert.equal(parsed.status, 'completed');
});

test('partial answer validation for input_required + requested_images', () => {
  const validPartial = {
    task_id: TASK_ID,
    turn: TURN,
    handoff_nonce: NONCE,
    status: 'input_required',
    question: 'Need screenshots to verify layout.',
    result_markdown: 'Partial progress notes.',
    requested_images: ['shots/a.png', 'shots/b.png']
  };
  const parsed = validateReceipt(JSON.stringify(validPartial), TASK_ID, TURN, NONCE);
  assert.deepEqual(parsed.requested_images, ['shots/a.png', 'shots/b.png']);

  const invalidPartials = [
    // Empty requested_images
    { ...validPartial, requested_images: [] },
    // Too many (> 8) requested_images
    { ...validPartial, requested_images: Array.from({ length: 9 }, (_, i) => `shots/${i}.png`) },
    // Non-list requested_images
    { ...validPartial, requested_images: 'shots/a.png' },
    // Invisible-only image entry
    { ...validPartial, requested_images: ['shots/a.png', ' \u200b '] },
    // Invisible-only partial result_markdown
    { ...validPartial, result_markdown: ' \u200b ' },
    // Partial result_markdown on failed status is rejected
    {
      task_id: TASK_ID,
      turn: TURN,
      handoff_nonce: NONCE,
      status: 'failed',
      error: 'Something broke.',
      result_markdown: 'Partial notes.',
      requested_images: ['shots/a.png']
    }
  ];
  for (const payload of invalidPartials) {
    assert.throws(
      () => validateReceipt(JSON.stringify(payload), TASK_ID, TURN, NONCE),
      /Invalid partial answer\./
    );
  }
});

test('result_markdown 1 MiB and receipt 8 MiB UTF-8 byte limits', () => {
  const exact1MiB = 'a'.repeat(MAX_RESULT_MARKDOWN_BYTES);
  const ok = validateReceipt(JSON.stringify(makePayload({ result_markdown: exact1MiB })), TASK_ID, TURN, NONCE);
  assert.equal(ok.result_markdown.length, MAX_RESULT_MARKDOWN_BYTES);

  const over1MiB = 'a'.repeat(MAX_RESULT_MARKDOWN_BYTES + 1);
  assert.throws(
    () => validateReceipt(JSON.stringify(makePayload({ result_markdown: over1MiB })), TASK_ID, TURN, NONCE),
    /Invalid answer\./
  );

  // Multi-byte UTF-8 characters count by byte length, not JS UTF-16 code units.
  const multiByteOver1MiB = '中'.repeat(Math.floor(MAX_RESULT_MARKDOWN_BYTES / 3) + 1);
  assert.throws(
    () => validateReceipt(JSON.stringify(makePayload({ result_markdown: multiByteOver1MiB })), TASK_ID, TURN, NONCE),
    /Invalid answer\./
  );

  const over8MiB = ' '.repeat(MAX_RECEIPT_BYTES + 1);
  assert.throws(() => parseStrictReceiptJson(over8MiB), /Invalid receipt size\./);
});

// --- JS-specific pitfall tests ---

test('rejects float and exponent lexical tokens for turn (1.0, 1e0)', () => {
  const floatTurn = `{"task_id":"${TASK_ID}","turn":1.0,"handoff_nonce":"${NONCE}","status":"completed","result_markdown":"ok"}`;
  assert.throws(() => parseStrictReceiptJson(floatTurn), /Delivery no longer current\./);
  assert.throws(() => validateReceipt(floatTurn, TASK_ID, 1, NONCE), /Delivery no longer current\./);

  const expTurn = `{"task_id":"${TASK_ID}","turn":1e0,"handoff_nonce":"${NONCE}","status":"completed","result_markdown":"ok"}`;
  assert.throws(() => parseStrictReceiptJson(expTurn), /Delivery no longer current\./);
  assert.throws(() => validateReceipt(expTurn, TASK_ID, 1, NONCE), /Delivery no longer current\./);

  const expTurn2 = `{"task_id":"${TASK_ID}","turn":2E0,"handoff_nonce":"${NONCE}","status":"completed","result_markdown":"ok"}`;
  assert.throws(() => validateReceipt(expTurn2, TASK_ID, 2, NONCE), /Delivery no longer current\./);

  const unsafeIntTurn = `{"task_id":"${TASK_ID}","turn":9007199254740993,"handoff_nonce":"${NONCE}","status":"completed","result_markdown":"ok"}`;
  assert.throws(() => parseStrictReceiptJson(unsafeIntTurn), /Delivery no longer current\./);
});

test('rejects duplicate object keys at nested levels and handles __proto__ safely', () => {
  const nestedObjDup = `{"task_id":"${TASK_ID}","turn":${TURN},"handoff_nonce":"${NONCE}","status":"completed","result_markdown":"ok","meta":{"a":1,"a":2}}`;
  assert.throws(() => validateReceipt(nestedObjDup, TASK_ID, TURN, NONCE), /Duplicate delivery field\./);

  const arrayNestedDup = `{"task_id":"${TASK_ID}","turn":${TURN},"handoff_nonce":"${NONCE}","status":"completed","result_markdown":"ok","items":[{"x":1,"x":2}]}`;
  assert.throws(() => validateReceipt(arrayNestedDup, TASK_ID, TURN, NONCE), /Duplicate delivery field\./);

  const protoDup = `{"task_id":"${TASK_ID}","turn":${TURN},"handoff_nonce":"${NONCE}","status":"completed","result_markdown":"ok","__proto__":1,"__proto__":2}`;
  assert.throws(() => validateReceipt(protoDup, TASK_ID, TURN, NONCE), /Duplicate delivery field\./);
});

test('enforces max nesting depth of 64', () => {
  const atLimit = '['.repeat(MAX_JSON_DEPTH) + ']'.repeat(MAX_JSON_DEPTH);
  assert.ok(Array.isArray(parseStrictReceiptJson(atLimit)));

  const overLimitArray = '['.repeat(MAX_JSON_DEPTH + 1) + ']'.repeat(MAX_JSON_DEPTH + 1);
  assert.throws(() => parseStrictReceiptJson(overLimitArray), /Malformed delivery JSON\./);

  const overLimitObj = '{"a":'.repeat(MAX_JSON_DEPTH + 1) + '1' + '}'.repeat(MAX_JSON_DEPTH + 1);
  assert.throws(() => parseStrictReceiptJson(overLimitObj), /Malformed delivery JSON\./);
});

test('rejects NaN, Infinity, -Infinity, comments, trailing commas, and unescaped control chars', () => {
  const malformedCases = [
    `{"task_id":"${TASK_ID}","turn":${TURN},"handoff_nonce":"${NONCE}","status":"completed","result_markdown":"ok","x":NaN}`,
    `{"task_id":"${TASK_ID}","turn":${TURN},"handoff_nonce":"${NONCE}","status":"completed","result_markdown":"ok","x":Infinity}`,
    `{"task_id":"${TASK_ID}","turn":${TURN},"handoff_nonce":"${NONCE}","status":"completed","result_markdown":"ok","x":-Infinity}`,
    `{"task_id":"${TASK_ID}","turn":${TURN},"handoff_nonce":"${NONCE}","status":"completed","result_markdown":"ok",}`,
    `/* comment */{"task_id":"${TASK_ID}","turn":${TURN},"handoff_nonce":"${NONCE}","status":"completed","result_markdown":"ok"}`,
    `{"task_id":"${TASK_ID}","turn":${TURN},"handoff_nonce":"${NONCE}","status":"completed","result_markdown":"line1\nline2"}`,
    `{"task_id":"${TASK_ID}","turn":${TURN},"handoff_nonce":"${NONCE}","status":"completed","result_markdown":"ok"} trailing`
  ];
  for (const raw of malformedCases) {
    assert.throws(() => validateReceipt(raw, TASK_ID, TURN, NONCE), /Malformed delivery JSON\./);
  }
});

test('allows valid surrogate-pair emoji strings (literal and escaped)', () => {
  const literalEmoji = makePayload({ result_markdown: 'Build passed 🚀✨🎉 (中文)' });
  const parsedLiteral = validateReceipt(JSON.stringify(literalEmoji), TASK_ID, TURN, NONCE);
  assert.equal(parsedLiteral.result_markdown, 'Build passed 🚀✨🎉 (中文)');

  const escapedEmojiRaw = `{"task_id":"${TASK_ID}","turn":${TURN},"handoff_nonce":"${NONCE}","status":"completed","result_markdown":"Emoji: \\uD83D\\uDE00 \\uD83D\\uDE80"}`;
  const parsedEscaped = validateReceipt(escapedEmojiRaw, TASK_ID, TURN, NONCE);
  assert.equal(parsedEscaped.result_markdown, 'Emoji: 😀 🚀');
});
