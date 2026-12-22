import test from 'node:test';
import assert from 'node:assert/strict';
import { CuaGeminiDriver } from '../src/backends/gemini-desktop/cua-driver.mjs';
import { buildNewTaskScript } from '../src/backends/gemini-desktop/cua-scripts.mjs';

function runNewTaskScript(src, app, { justLaunched = false } = {}) {
  const fn = new Function(
    'app', 'cua', '__gdJustLaunched',
    `return (async () => {\n${src}\n})();`
  );
  const cua = { sleep: async () => {} };
  return fn(app, cua, justLaunched);
}

test('Gemini AX -25204 during NEW_TASK_PREP click retries transiently and succeeds', async () => {
  const src = buildNewTaskScript({ shortTag: 'tag1', modelLabel: 'Neon', text: 'hello' });
  let step = 'old_chat';
  let newChatClickAttempts = 0;
  let sendClicked = false;
  const app = {
    async getState(opts = {}) {
      if (opts.query === 'AXButton') {
        if (sendClicked) {
          return { tree_markdown: '- [1] AXButton ([GD:tag1] Test) [id=sidebar.conversation.c_new]' };
        }
        return { tree_markdown: '- [1] AXButton (Old chat) [id=sidebar.conversation.c_old]' };
      }
      if (step === 'old_chat') {
        return {
          tree_markdown: [
            '- [1] AXWindow "Gemini — Old chat"',
            '  - [2] AXButton (New chat)'
          ].join('\n')
        };
      }
      if (step === 'new_chat') {
        return {
          tree_markdown: [
            '- [1] AXWindow "Gemini — New chat"',
            '  - [3] AXTextArea (Assign a task)',
            '  - [4] AXButton (Neon, Choose model) [id=tab_stop_model_selector]',
            ...(sendClicked ? ['  - [6] AXButton (Stop)'] : ['  - [5] AXButton (Send) [id=send_button]'])
          ].join('\n')
        };
      }
      return { tree_markdown: '' };
    },
    async click(idx) {
      if (idx === 2) {
        newChatClickAttempts++;
        if (newChatClickAttempts === 1) {
          return { ok: false, error: 'AXUIElementPerformAction returned -25204' };
        }
        step = 'new_chat';
        return { ok: true };
      }
      if (idx === 5) {
        sendClicked = true;
        return { ok: true };
      }
      return { ok: true };
    },
    async setValue() { return { ok: true }; },
    async hotkey() { return { ok: true }; }
  };

  const res = await runNewTaskScript(src, app);
  assert.equal(res.ok, true);
  assert.equal(res.submitted, true);
  assert.equal(newChatClickAttempts, 2, 'New chat button should retry once after transient AX -25204');
  assert.equal(sendClicked, true);
});

test('Persistent AX -25204 during select_model returns pre-send-ax-error with submitted=false', async () => {
  const src = buildNewTaskScript({ shortTag: 'tag2', modelLabel: 'Neon', text: 'hello' });
  let modelClicks = 0;
  let sendClicked = false;
  const app = {
    async getState() {
      return {
        tree_markdown: [
          '- [1] AXWindow "Gemini — New chat"',
          '  - [3] AXTextArea (Assign a task)',
          '  - [4] AXButton (Helium, Choose model) [id=tab_stop_model_selector]',
          '  - [5] AXButton (Send) [id=send_button]'
        ].join('\n')
      };
    },
    async click(idx) {
      if (idx === 4) {
        modelClicks++;
        return { ok: false, error: 'AXUIElementPerformAction returned -25204' };
      }
      if (idx === 5) sendClicked = true;
      return { ok: true };
    },
    async setValue() { return { ok: true }; },
    async hotkey() { return { ok: true }; }
  };

  const res = await runNewTaskScript(src, app);
  assert.equal(res.ok, false);
  assert.equal(res.submitted, false);
  assert.equal(res.code, 'pre-send-ax-error');
  assert.equal(res.stage, 'select_model');
  assert.equal(res.axCode, '-25204');
  assert.equal(modelClicks, 3, 'select_model should retry transient AX -25204 up to 3 attempts');
  assert.equal(sendClicked, false);
});

test('AX -25204 during click_send MUST mark submissionUnconfirmed=true with stage=click_send', async () => {
  const src = buildNewTaskScript({ shortTag: 'tag3', modelLabel: 'Neon', text: 'hello' });
  const app = {
    async getState(opts = {}) {
      if (opts.query === 'AXButton') {
        return { tree_markdown: '- [1] AXButton (Old) [id=sidebar.conversation.c_old]' };
      }
      return {
        tree_markdown: [
          '- [1] AXWindow "Gemini — New chat"',
          '  - [3] AXTextArea (Assign a task)',
          '  - [4] AXButton (Neon, Choose model) [id=tab_stop_model_selector]',
          '  - [5] AXButton (Send) [id=send_button]'
        ].join('\n')
      };
    },
    async click(idx) {
      if (idx === 5) {
        return { ok: false, error: 'AXUIElementPerformAction returned -25204' };
      }
      return { ok: true };
    },
    async setValue() { return { ok: true }; },
    async hotkey() { return { ok: true }; }
  };

  const res = await runNewTaskScript(src, app);
  assert.equal(res.ok, false);
  assert.equal(res.submissionUnconfirmed, true);
  assert.equal(res.code, 'click-send-ax-error');
  assert.equal(res.stage, 'click_send');
  assert.equal(res.axCode, '-25204');
});

test('_execScriptUnlocked refreshes window and retries once on pre-send-ax-error without setting submissionUnconfirmed', async () => {
  const driver = new CuaGeminiDriver({ sleep: async () => {} });
  driver.disableAgentCursor = async () => {};
  let findCalls = 0;
  driver.findMainWindow = async () => ({ pid: 100 + (++findCalls), windowId: 200 + findCalls, launched: false });
  driver.ensureIpPreflight = async () => {};

  let calls = 0;
  driver.callCua = async () => {
    calls++;
    if (calls === 1) {
      return {
        value: {
          ok: false,
          submitted: false,
          transient: true,
          code: 'pre-send-ax-error',
          stage: 'select_model',
          axCode: '-25204',
          error: 'AX click failed: -25204'
        }
      };
    }
    return { value: { ok: true, submitted: true, convId: 'c_ok' } };
  };

  const res = await driver.dispatchNewTask({ text: 'hello' });
  assert.equal(res.ok, true);
  assert.equal(res.convId, 'c_ok');
  assert.equal(calls, 2, 'should retry once after refreshing window');
  assert.equal(findCalls, 2);

  // Non-transient pre-send error must NOT retry
  let nonTransientCalls = 0;
  driver.callCua = async () => {
    nonTransientCalls++;
    return {
      value: {
        ok: false,
        submitted: false,
        transient: false,
        code: 'pre-send-ax-error',
        stage: 'open_new_chat',
        axCode: '-25211',
        error: 'AX click failed: -25211'
      }
    };
  };
  await assert.rejects(
    driver.dispatchNewTask({ text: 'non-transient' }),
    err => err.code === 'pre-send-ax-error' && err.axCode === '-25211' && !err.submissionUnconfirmed
  );
  assert.equal(nonTransientCalls, 1, 'non-transient AX error must not auto-retry');

  // Post-setValue find_send_button error must NOT re-run whole script (would hit draft guard)
  let postWriteCalls = 0;
  driver.callCua = async () => {
    postWriteCalls++;
    return {
      value: {
        ok: false,
        submitted: false,
        transient: true,
        code: 'pre-send-ax-error',
        stage: 'find_send_button',
        axCode: '-25204',
        error: 'AX getState failed: -25204'
      }
    };
  };
  await assert.rejects(
    driver.dispatchNewTask({ text: 'post-setValue' }),
    err => err.code === 'pre-send-ax-error' && err.stage === 'find_send_button' && !err.submissionUnconfirmed
  );
  assert.equal(postWriteCalls, 1, 'find_send_button after setValue must not replay whole script');

  // If both attempts fail pre-send, throw pre-send-ax-error with stage/axCode and NEVER submissionUnconfirmed
  driver.callCua = async () => ({
    value: {
      ok: false,
      submitted: false,
      transient: true,
      code: 'pre-send-ax-error',
      stage: 'open_new_chat',
      axCode: '-25204',
      error: 'AX click failed: -25204'
    }
  });
  await assert.rejects(
    driver.dispatchNewTask({ text: 'hello again' }),
    err => err.code === 'pre-send-ax-error'
      && err.stage === 'open_new_chat'
      && err.axCode === '-25204'
      && !err.submissionUnconfirmed
      && /open_new_chat AX -25204/.test(err.message)
  );
});

test('_execScriptUnlocked throws submissionUnconfirmed=true with stage=click_send on click-send-ax-error', async () => {
  const driver = new CuaGeminiDriver({ sleep: async () => {} });
  driver.disableAgentCursor = async () => {};
  driver.findMainWindow = async () => ({ pid: 500, windowId: 600, launched: false });
  driver.ensureIpPreflight = async () => {};
  let calls = 0;
  driver.callCua = async () => {
    calls++;
    return {
      value: {
        ok: false,
        submitted: 'unknown',
        submissionUnconfirmed: true,
        code: 'click-send-ax-error',
        stage: 'click_send',
        axCode: '-25204',
        error: 'AX click_send failed'
      }
    };
  };

  await assert.rejects(
    driver.dispatchNewTask({ text: 'never double send' }),
    err => err.submissionUnconfirmed === true
      && err.code === 'click-send-ax-error'
      && err.stage === 'click_send'
      && err.axCode === '-25204'
      && /click_send AX -25204/.test(err.message)
  );
  assert.equal(calls, 1, 'click_send failure must NEVER auto-retry');
});

test('open_new_chat transient retry re-checks beforeLeavingChat and aborts if user draft appears', async () => {
  const src = buildNewTaskScript({ shortTag: 'tag4', modelLabel: 'Neon', text: 'hello' });
  let reads = 0;
  let clicks = 0;
  let hotkeys = 0;
  const app = {
    async getState() {
      reads++;
      if (reads === 1) {
        return {
          tree_markdown: [
            '- [1] AXWindow "Gemini — Old chat"',
            '  - [2] AXButton (New chat)',
            '  - [3] AXTextArea (Ask Gemini)'
          ].join('\n')
        };
      }
      return {
        tree_markdown: [
          '- [1] AXWindow "Gemini — Old chat"',
          '  - [2] AXButton (New chat)',
          '  - [3] AXTextArea = "user started typing" (Ask Gemini)'
        ].join('\n')
      };
    },
    async click(idx) {
      if (idx === 2) {
        clicks++;
        return { ok: false, error: 'AXUIElementPerformAction returned -25204' };
      }
      return { ok: true };
    },
    async setValue() { return { ok: true }; },
    async hotkey() { hotkeys++; return { ok: true }; }
  };

  const res = await runNewTaskScript(src, app);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'composer-draft-present');
  assert.equal(clicks, 1, 'must not click New chat a second time once draft appears');
  assert.equal(hotkeys, 0, 'must not send Cmd+Shift+O once draft appears');
});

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
