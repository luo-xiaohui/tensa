import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgyUsage, parseClaudeUsage } from '../src/backends/usage-limits.mjs';

test('Claude /usage prose becomes windows, and unknown wording becomes nothing', () => {
  const now = Date.parse('2026-12-31T05:00:00Z');
  const got = parseClaudeUsage(`You are currently using your subscription

Current session: 23% used · resets Dec 31 at 12:50am (America/Los_Angeles)
Current week (all models): 17.5% used · resets Jan 5, 2027 at 7am (America/Los_Angeles)
Current week (Opus): 99% used

  94%  Start fresh`, now);
  assert.deepEqual(got, {
    primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: Date.parse('2026-12-31T08:50:00Z') },
    secondary: { usedPercent: 17.5, windowDurationMins: 10080, resetsAt: Date.parse('2027-01-05T15:00:00Z') }
  });
  const longer = parseClaudeUsage('Current session: 29% used · 1h 36m of 5h · resets Dec 31 at 4:50pm (Asia/Shanghai)\nCurrent week (all models): 18% used · day 2 of 7 · resets Jan 5, 2027 at 11pm (Asia/Shanghai)', now);
  assert.deepEqual([longer.primary.usedPercent, longer.primary.resetsAt, longer.secondary.resetsAt], [29, got.primary.resetsAt, got.secondary.resetsAt]);
  assert.deepEqual(parseClaudeUsage('Current session: 0% used', now), { primary: { usedPercent: 0, windowDurationMins: 300 }, secondary: undefined });
  for (const text of ['', undefined, 'Session: 23 percent', 'You are using an API key']) assert.equal(parseClaudeUsage(text, now), null);
});

test('agy usage shows the group of the model in use', () => {
  const bucket = (id, window, remaining_fraction, reset_time) => ({ id, window, remaining_fraction, reset_time });
  const text = JSON.stringify({ command: { data: { groups: [
    { buckets: [bucket('gemini-weekly', 'weekly', 0.32034373, '2027-01-02T22:08:55Z'), bucket('gemini-5h', '5h', 1)] },
    { buckets: [bucket('3p-weekly', 'weekly', 0.5), bucket('3p-5h', '5h', 0)] }
  ] } } });
  assert.deepEqual(parseAgyUsage(text, 'gemini-4-neon-high'), {
    primary: { usedPercent: 0, windowDurationMins: 300 },
    secondary: { usedPercent: 68, windowDurationMins: 10080, resetsAt: Date.parse('2027-01-02T22:08:55Z') }
  });
  assert.equal(parseAgyUsage(text, 'claude-opus-5-5-high').primary.usedPercent, 100);
  for (const other of ['', 'not json', '{}', '{"command":{"data":{"groups":[{}]}}}']) assert.equal(parseAgyUsage(other), null);
});
