import test from 'node:test';
import assert from 'node:assert/strict';
import { quotaCells } from '../src/ui/native/components/quota-strip.mjs';

const now = Date.now(), H = 3_600_000;
const entry = (over = {}, quota = {}) => ({ quota: { updatedAt: now - 43 * 60_000,
  windows: [{ id: 'primary', label: '5h', usedPercent: 86, resetAtMs: now + H, resetLabel: '00:00' }], ...quota }, ...over });
const cell = e => quotaCells({ codex: e }, now)[0];

test('older figures stay readable and say how old they are', () => {
  const c = cell(entry());
  assert.deepEqual([c.value, c.low, c.note], ['14%', true, '43 分钟前的数据']);
});

test('a routine refresh keeps the figure, another account does not', () => {
  assert.equal(cell(entry({ syncState: undefined, quotaSync: { state: 'probing' }, account: { verified: true, switchedAt: now - 5 * H } })).value, '14%');
  assert.equal(cell(entry({ quotaSync: { state: 'probing' }, account: { verified: true, switchedAt: now } })).value, '刷新中');
});
