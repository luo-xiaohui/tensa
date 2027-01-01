import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAgyArgs } from '../src/backends/agy/index.mjs';

test('agy resume IDs are trimmed and cannot be option tokens', () => {
  const resume = backendSessionId => buildAgyArgs({ turn: 2, backendSessionId,
    model: 'gemini-4-neon-high', permission: 'read-only', settingsFile: '/settings' });
  const args = resume('  session-a  ');
  assert.equal(args[args.indexOf('--resume') + 1], 'session-a');
  for (const id of [' --help', '-x', ' ', 123]) {
    assert.throws(() => resume(id), { code: 'missing-conversation-id' });
  }
});
