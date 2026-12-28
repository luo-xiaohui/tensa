import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeVerifyCommands as normalize, validateVerificationOperation, formatCommandPreview,
  toVerificationSummary, toVerificationOutcome, VERIFICATION_SUMMARY_EVENT_ID, verificationCommandEventId,
  isVerificationEvent, VERIFICATION_VERSION, VERIFICATION_LIMITS, VERIFICATION_STATUSES,
  VERIFICATION_ERROR_CODES } from '../src/shared/verification-contract.mjs';

test('V18 normalized defaults, stable ordering, copy and inclusive limits', () => {
  assert.equal(VERIFICATION_VERSION, 1);
  for (const value of [VERIFICATION_LIMITS, VERIFICATION_ERROR_CODES, VERIFICATION_STATUSES])
    assert.ok(Object.isFrozen(value));
  assert.deepEqual(normalize(), { ok: true, configured: false, commands: [], digestPayload: null });
  const argv = ['node', '--test'];
  const a = normalize([{ argv, label: '测试' }]);
  assert.equal(a.digestPayload, normalize([{ label: '测试', timeoutMs: 120000, argv }]).digestPayload);
  argv.pop();
  assert.deepEqual(a.commands, [{ index: 0, argv: ['node', '--test'], label: '测试', timeoutMs: 120000 }]);
  assert.ok(normalize(Array(8).fill({ argv: Array(64).fill('a'), timeoutMs: 1000 })).ok);
  assert.ok(normalize([{ argv: Array(8).fill('a'.repeat(4096)), label: 'a'.repeat(120), timeoutMs: 600000 }]).ok);
});

test('V18 rejects unknown fields, malformed argv, labels and budgets', () => {
  const argv = ['echo'];
  for (const input of [null, 'echo', [], {}, Array(9).fill({ argv }), ['echo'], [null], [{}],
    [{ argv, shell: true }], ...[[], 'echo', [''], [1], ['a\0'], Array(65).fill('a'),
      ['x'.repeat(4097)], Array(3).fill('中'.repeat(4096))].map(argv => [{ argv }]),
    ...[0, 999, NaN, Infinity, 600001, 1000.5, '1000', null].map(timeoutMs => [{ argv, timeoutMs }]),
    ...[42, 'a\n', 'b\x7f', 'c'.repeat(121)].map(label => [{ argv, label }])])
    assert.equal(normalize(input).errorCode, 'verify-invalid-input');
});

test('V21 operation checks and exact reserved events', () => {
  const verifyCommands = [{ argv: ['echo'] }];
  for (const operation of ['fork', 'enqueue', 'steer', 'worktree_apply', 'worktree_cleanup',
    'enqueue_cancel', 'enqueue_resume', null, 'unknown']) {
    assert.ok(validateVerificationOperation({ operation }).ok);
    assert.equal(validateVerificationOperation({ operation, verifyCommands }).errorCode, 'verify-unsupported-operation');
  }
  for (const operation of [undefined, 'run']) assert.ok(validateVerificationOperation({ operation, verifyCommands }).ok);
  assert.equal(verificationCommandEventId(2), 'tensa:verify:v1:cmd:2');
  for (const event of [VERIFICATION_SUMMARY_EVENT_ID, { id: verificationCommandEventId(0) },
    { type: 'verification_command' }, { kind: 'verification_summary' }]) assert.ok(isVerificationEvent(event));
  for (const event of [null, ' tensa:verify:v1:', { type: 'verification_command_fake' },
    { id: 'tensa:verify:v2:cmd:1' }]) assert.ok(!isVerificationEvent(event));
  const preview = formatCommandPreview(['echo', '$(id)', 'a\nb', 'sk-' + 'x'.repeat(25)], 32);
  assert.ok(preview.length <= 32 && preview.includes('$(id)') && !/[\n]|xxx/.test(preview));
});

test('public summary strips private fields and outcomes preserve accounting', () => {
  const summary = toVerificationSummary({ status: 'failed', pid: 12, env: { KEY: 'abc' },
    reason: '/Users/test', executionMode: 'seatbelt', freshness: 'stale', truncated: true,
    commands: [{ index: 0, status: 'passed' }, { index: 1, status: 'failed', cwd: '/tmp' }] });
  assert.deepEqual(summary, { status: 'failed', total: 2, passed: 1, failedIndex: 1, reason: null,
    durationMs: 0, executionMode: 'seatbelt', freshness: 'stale', truncated: true });
  for (const [status, errorCode] of Object.entries({ passed: null, failed: 'verify-failed',
    timed_out: 'verify-timeout', cancelled: 'verify-cancelled', permission_denied: 'verify-permission-denied' })) {
    const result = toVerificationOutcome({ agentStatus: 'completed', verification: { status } });
    assert.equal(result.agentStatus, 'completed');
    assert.equal(result.runStatus, status === 'passed' ? 'completed' : status === 'cancelled' ? status : 'failed');
    assert.equal(result.errorCode, errorCode);
    assert.equal(result.retrySafe, false);
  }
  assert.equal(toVerificationOutcome({ agentStatus: 'failed', verification: { status: 'passed' } }).runStatus, 'failed');
});
