import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { MODEL_LABELS, resolveModelUiLabel } from '../src/backends/gemini-desktop/desktop-preflight.mjs';
import { MODEL_CATALOG, formatModelLabel, normalizeModelId } from '../src/shared/model-catalog.mjs';
import { parseQuotaError } from '../src/core/quota-guard.mjs';

test('Wave 4A-1: Helium catalog & UI label mappings are present for agy and gemini-desktop', async () => {
  const { ModelWindowRegistry } = await import('../src/shared/context-window.mjs');
  assert.equal(MODEL_LABELS.helium, 'Helium');
  assert.equal(resolveModelUiLabel('helium'), 'Helium');
  assert.equal(resolveModelUiLabel('gemini-helium'), 'Helium');
  assert.equal(resolveModelUiLabel('gemini-4-helium'), 'Helium');
  assert.ok(MODEL_CATALOG['gemini-desktop'].some(m => m.id === 'helium'));
  assert.ok(MODEL_CATALOG.agy.some(m => m.id === 'gemini-helium-high'));
  assert.ok(MODEL_CATALOG.agy.some(m => m.id === 'gemini-helium-xhigh'));
  assert.equal(formatModelLabel('agy', 'gemini-helium-high'), 'Gemini Helium (High)');
  assert.equal(formatModelLabel('agy', 'gemini-4-helium-high'), 'Gemini Helium (High)');
  assert.equal(formatModelLabel('agy', 'gemini-neon-high'), 'Gemini Neon (High)');
  assert.equal(formatModelLabel('agy', 'gemini-4-neon-high'), 'Gemini Neon (High)');
  assert.equal(normalizeModelId('agy', 'Gemini 4 Neon (High)'), 'gemini-4-neon-high');
  assert.equal(normalizeModelId('agy', 'Gemini Helium (High)'), 'gemini-helium-high');
  assert.equal(formatModelLabel('gemini-desktop', 'helium'), 'Helium');
  assert.equal(normalizeModelId('gemini-desktop', 'Helium'), 'helium');
  const reg = new ModelWindowRegistry('/nonexistent/test-model-windows.json');
  assert.equal(reg.resolve('agy', 'gemini-helium-high').contextWindow, 1_000_000);
  assert.equal(reg.resolve('agy', 'gemini-neon-high').contextWindow, 1_000_000);
  assert.equal(reg.resolve('agy', 'gemini-4-neon-high').contextWindow, 1_000_000);
});

test('Wave 4A-4: parseQuotaError supports gemini-desktop English and Chinese quota & reset messages', () => {
  const nowMs = Date.UTC(2026, 11, 19, 4, 0, 0);
  const en = parseQuotaError('gemini-desktop', "You've reached your usage limit. Try again in 25 minutes.", {
    nowMs, localTimeZone: 'Asia/Shanghai'
  });
  assert.equal(en.isQuota, true);
  assert.equal(en.estimated, false);
  assert.equal(en.resetAtMs, nowMs + 25 * 60_000);

  const zh = parseQuotaError('gemini-desktop', 'Gemini 额度已用完，请 40 分钟后重试。', {
    nowMs, localTimeZone: 'Asia/Shanghai'
  });
  assert.equal(zh.isQuota, true);
  assert.equal(zh.estimated, false);
  assert.equal(zh.resetAtMs, nowMs + 40 * 60_000);

  const normal = parseQuotaError('gemini-desktop', 'All unit tests passed with 0 errors.', { nowMs });
  assert.equal(normal.isQuota, false);
});
