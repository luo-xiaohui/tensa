import assert from 'node:assert/strict';
import test from 'node:test';

import { buildGeminiDiagnostics } from '../src/ui/native/components/settings-view.mjs';

test('Gemini wait diagnostics keep UI queue, busy retries, attachment, and approvals distinct across edge cases', () => {
  const full = buildGeminiDiagnostics({
    policy: {},
    probe: {
      available: true,
      version: '1.4.2',
      lastMetrics: {
        startupMs: 3200,
        lockMs: 800,
        busyWaitMs: 1400,
        busyRetries: 2,
        attachmentMs: 600,
        approvals: 1,
        inlineResult: true,
        pickupMs: 12.4
      }
    }
  });
  assert.equal(
    full.detail,
    '上次投递 3.2 秒 · 等待界面 0.8 秒 · 会话忙碌等待 1.4 秒（2 次） · 附图 0.6 秒 · 审批 1 次 · 单次文件交付 · 回收 12 毫秒'
  );

  // Busy wait must be omitted when busyRetries is 0 or busyWaitMs is non-finite.
  const zeroRetries = buildGeminiDiagnostics({
    policy: {},
    probe: {
      available: true,
      lastMetrics: { startupMs: 1000, lockMs: 200, busyWaitMs: 2500, busyRetries: 0, attachmentMs: 0, approvals: 0 }
    }
  });
  assert.doesNotMatch(zeroRetries.detail, /会话忙碌等待|NaN/);
  assert.match(zeroRetries.detail, /等待界面 0\.2 秒 · 审批 0 次/);

  const nonFiniteBusy = buildGeminiDiagnostics({
    policy: {},
    probe: {
      available: true,
      lastMetrics: { startupMs: 1000, lockMs: 200, busyWaitMs: Number.NaN, busyRetries: 2, attachmentMs: 0, approvals: 0 }
    }
  });
  assert.doesNotMatch(nonFiniteBusy.detail, /会话忙碌等待|NaN/);

  // Every attachmentIssue code replaces startup timing while keeping queue and approval counters intact.
  const expectedIssues = [
    ['client-rejected', '附件被拒绝'],
    ['upload-late', '附件上传未确认'],
    ['window-changed', '附图时窗口已变化'],
    ['paste-inserted-text', '附图时出现文字，已保留草稿']
  ];
  for (const [code, label] of expectedIssues) {
    const res = buildGeminiDiagnostics({
      policy: {},
      probe: {
        available: true,
        lastMetrics: { startupMs: 900, lockMs: 300, attachmentMs: 0, approvals: 1, attachmentIssue: code }
      }
    });
    assert.ok(res.detail.startsWith(label), `expected ${code} to render ${label}`);
    assert.doesNotMatch(res.detail, /上次投递/);
    assert.match(res.detail, /等待界面 0\.3 秒 · 审批 1 次/);
  }

  // Probe failure hides stale wait metrics so errors are never masked.
  const failed = buildGeminiDiagnostics({
    policy: {},
    probe: {
      available: false,
      error: '辅助功能权限未开启',
      lastMetrics: { startupMs: 1000, lockMs: 500, busyWaitMs: 900, busyRetries: 1, approvals: 0 }
    }
  });
  assert.equal(failed.detail, '辅助功能权限未开启');
});

test('an old journal with only startup time does not invent queue or approval metrics', () => {
  const {detail} = buildGeminiDiagnostics({policy:{},probe:{available:true,lastMetrics:{startupMs:2300}}});
  assert.equal(detail,'上次投递 2.3 秒');
});
