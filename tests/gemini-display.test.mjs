import test from 'node:test';
import assert from 'node:assert/strict';
import {
  geminiDisplayEvents,
  isGeminiNoiseStep, geminiStatusText,
} from '../src/ui/native/gemini-display.mjs';

test('isGeminiNoiseStep identifies tool names and empty talk while preserving real content', () => {
  assert.equal(isGeminiNoiseStep(''), true);
  assert.equal(isGeminiNoiseStep('   '), true);
  assert.equal(isGeminiNoiseStep('Mac Agent Host：Fs read'), true);
  assert.equal(isGeminiNoiseStep('Mac Agent Host: Fs write'), true);
  assert.equal(isGeminiNoiseStep('Mac Agent Host: Run shell'), true);
  assert.equal(isGeminiNoiseStep('阅读任务简介'), true);
  assert.equal(isGeminiNoiseStep('读取任务书'), true);
  assert.equal(isGeminiNoiseStep('正在阅读任务书...'), true);

  assert.equal(isGeminiNoiseStep('修改 src/ui/native/gemini-display.mjs'), false);
  assert.equal(isGeminiNoiseStep('Mac Agent Host: Fs read src/app.mjs'), false);
  assert.equal(isGeminiNoiseStep('Mac Agent Host: Fs write 失败'), false);
  assert.equal(isGeminiNoiseStep('Mac Agent Host: Access blocked'), false);
  assert.equal(isGeminiNoiseStep('Mac Agent Host: Permission denied'), false);
  assert.equal(isGeminiNoiseStep('Error: ENOENT open TASK.md'), false);
  assert.equal(isGeminiNoiseStep('已实现过滤并准备运行离线测试'), false);
});

test('hides ok gemini_desktop_dispatch/resume tool_call_update, keeps failures, conflicts, non-dispatch ids, and other tools', () => {
  const input = [
    {
      type: 'tool_call_update',
      status: 'ok',
      itemId: 'dispatch:1',
      payload: { toolId: 'dispatch:1', name: 'gemini_desktop_dispatch', target: 'c_1' },
    },
    {
      type: 'tool_call_update',
      status: 'ok',
      itemId: 'dispatch:2',
      payload: { toolId: 'dispatch:2', name: 'gemini_desktop_resume', target: 'c_1' },
    },
    {
      type: 'tool_call_update',
      status: 'error',
      itemId: 'dispatch:3',
      payload: { name: 'gemini_desktop_dispatch', error: 'timeout' },
    },
    {
      type: 'tool_call_update',
      status: 'ok',
      itemId: 'dispatch:4',
      payload: { name: 'gemini_desktop_dispatch', status: 'error' },
    },
    {
      type: 'tool_call_update',
      status: 'ok',
      itemId: 'dispatch:bad',
      payload: { name: 'gemini_desktop_dispatch' },
    },
    {
      type: 'tool_call_update',
      status: 'ok',
      itemId: 'tool:5',
      payload: { name: 'fs_write' },
    },
  ];

  const result = geminiDisplayEvents(input);
  assert.equal(result.length, 4);
  assert.deepEqual(
    result.map((e) => e.itemId),
    ['dispatch:3', 'dispatch:4', 'dispatch:bad', 'tool:5'],
  );
});

test('cleans gemini-desktop-ax thinking steps, dedupes adjacent, rebuilds fields, omits empty', () => {
  const original = [
    {
      type: 'thinking_delta',
      itemId: 't:1',
      payload: {
        source: 'gemini-desktop-ax',
        steps: [
          '阅读任务简介',
          'Mac Agent Host：Fs read',
          '检查 src/ui/native/gemini-display.mjs',
          '检查 src/ui/native/gemini-display.mjs',
          'Mac Agent Host: Fs write',
          '补充单元测试并验证边界情况',
        ],

        stepCount: 6,
        summaryText: 'old summary',
        latestStep: 'old latest',
      },
    },
    {
      type: 'thinking_done',
      itemId: 't:2',
      payload: {
        source: 'gemini-desktop-ax',
        steps: ['读取任务书', 'Mac Agent Host: Fs read'],
        text: '- 读取任务书\n- Mac Agent Host: Fs read',
      },
    },
  ];

  const snapshot = structuredClone(original);
  const result = geminiDisplayEvents(original);

  assert.deepEqual(original, snapshot, 'must not mutate input objects');
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].payload.steps, [
    '检查 src/ui/native/gemini-display.mjs',
    '补充单元测试并验证边界情况',
  ]);
  assert.equal(result[0].payload.stepCount, 2);
  assert.equal(
    result[0].payload.text,
    '- 检查 src/ui/native/gemini-display.mjs\n- 补充单元测试并验证边界情况',
  );
  assert.equal(result[0].payload.latestStep, '补充单元测试并验证边界情况');
  assert.equal(
    result[0].payload.summaryText,
    '检查 src/ui/native/gemini-display.mjs · 补充单元测试并验证边界情况',
  );
});

test('does not affect other sources, formal output, or warnings', () => {
  const otherThinking = {
    type: 'thinking_done',
    payload: { source: 'other-source', steps: ['阅读任务简介'], text: '阅读任务简介' },
  };
  const output = { type: 'assistant_message', payload: { text: '完成交付' } };
  const warning = { type: 'warning', payload: { text: '警告信息' } };

  const result = geminiDisplayEvents([otherThinking, output, warning]);
  assert.equal(result.length, 3);
  assert.strictEqual(result[0], otherThinking);
  assert.strictEqual(result[1], output);
  assert.strictEqual(result[2], warning);
});
test('preserves independent text, unexpected step formats, errors and image states', () => {
  for (const steps of [['fs_read'], [{file:'README.md'}], []]) {
    const e = { type: 'thinking_done', payload: { source: 'gemini-desktop-ax', steps, text:'已完成第一版' } };
    assert.equal(geminiDisplayEvents([e])[0], e);
  }
  for (const line of ['job_failed','fs_error','job_timeout','subagent_cancelled','Mac Agent Host: delete all files',
    '正在自动补图（1/3）','等待核对图片附件','等待补充输入','投递结果待核实，已停止自动重发']) {
    assert.equal(geminiStatusText(line), line);
  }
  assert.equal(geminiStatusText('Mac Agent Host：Fs read'), '正在执行任务…');
});
