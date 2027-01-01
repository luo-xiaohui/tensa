import test from 'node:test';
import assert from 'node:assert/strict';
import { quotaCells } from '../src/ui/native/components/quota-strip.mjs';

const now = Date.now(), H = 3_600_000;
const entry = (over = {}, quota = {}) => ({ quota: { updatedAt: now - 43 * 60_000,
  windows: [{ id: 'primary', label: '5h', usedPercent: 86, resetAtMs: now + H, resetLabel: '00:00' }], ...quota }, ...over });
const cell = e => quotaCells({ codex: e }, now)[0];

test('older figures stay readable and say how old they are', () => {
  const c = cell(entry());
  assert.deepEqual([c.value, c.low, c.note], ['14%', true, '43 分钟前']);
});

test('a routine refresh keeps the figure, another account does not', () => {
  assert.equal(cell(entry({ syncState: undefined, quotaSync: { state: 'probing' }, account: { verified: true, switchedAt: now - 5 * H } })).value, '14%');
  assert.equal(cell(entry({ quotaSync: { state: 'probing' }, account: { verified: true, switchedAt: now } })).value, '刷新中');
});

test('looking at the quota asks every account again after ten minutes', async () => {
  const { getBackendHealth } = await import('../src/core/orchestrator-queries.mjs');
  const now = 10 * 3_600_000, asked = [], minutes = { claude: 11, codex: 10, agy: 9, 'gemini-desktop': 10 };
  const quotaSyncs = Object.fromEntries(Object.keys(minutes).map(backend => [backend,
    { now: () => now, settledAt: 0, probeSoon: () => { asked.push(backend); } }]));
  getBackendHealth({ quotaSyncs, quotaGuard: { getSnapshot: () => ({}),
    rateLimits: new Map(Object.entries(minutes).map(([backend, m]) => [backend, { updatedAt: now - m * 60_000 }])) } });
  assert.deepEqual(asked.sort(), ['claude', 'codex', 'gemini-desktop']);
});

test('Gemini without a reading shows nothing but an empty quota', () => {
  const now = Date.now(), cell = entry => quotaCells({ 'gemini-desktop': entry }, now)[0];
  assert.equal(cell({ state: 'ok', quotaSync: { state: 'probing' } }), undefined);
  assert.equal(cell({ state: 'cooldown', model: 'neon', resetAtMs: now + 60_000, resetLabel: '17:30' }).value, '用完');
});
