import test from 'node:test';
import assert from 'node:assert/strict';
test('submission-unknown does not produce a BlockerQuestionCard and warning icon renders bare exclamation', async () => {
  const { extractBlockerFromRun } = await import('../src/shared/blocker.mjs');
  const { getBlockerQuestion } = await import('../src/ui/native/components/blocker-question-card.mjs');
  const { createUiKit } = await import('../src/ui/native/bindings.mjs');
  const React = (await import('react')).default;

  const run = {
    runId: 'run_sub_unk',
    status: 'input_required',
    errorCode: 'submission-unknown',
    errorMessage: '投递结果待核实。请查看 Gemini 原对话，确认任务状态后再操作。'
  };
  assert.equal(extractBlockerFromRun(run, []), null);
  assert.equal(getBlockerQuestion(run, [], { latestErrorCode: 'submission-unknown' }), null);

  const UI = createUiKit({ React });
  const iconEl = UI.Icon({ name: 'warning', size: 14 });
  const serialized = JSON.stringify(iconEl);
  assert.ok(serialized.includes('M10 4.75v6.75'), 'warning icon should render clean bare exclamation stem');
  assert.ok(!serialized.includes('10.4A1.33'), 'warning icon must not render triangle outline');
});
