import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { SCRIPT_STATE, NEW_TASK_PREP, newTaskDefs, buildNewTaskScript } from '../src/backends/gemini-desktop/cua-scripts.mjs';
import { MODEL_LABELS, resolveModelUiLabel } from '../src/backends/gemini-desktop/cua-preflight.mjs';
import { MODEL_CATALOG, formatModelLabel, normalizeModelId } from '../src/shared/model-catalog.mjs';
import { parseQuotaError } from '../src/core/quota-guard.mjs';

async function runNewTaskScript({ modelLabel, states, clicks = [], strictIndices = true }) {
  const src = buildNewTaskScript({ shortTag: '[tag1]', modelLabel, text: 'hello world' });
  const wrapped = `(async () => {\n${src}\n})()`;
  let sendCalled = false;
  const calls = [];
  let validIndices = new Set();
  const extractIndices = md => {
    const s = new Set();
    for (const m of String(md || '').matchAll(/\[(\d+)\]/g)) s.add(Number(m[1]));
    return s;
  };
  const assertValidIdx = (op, idx) => {
    if (strictIndices && !validIndices.has(Number(idx))) {
      throw new Error(`Stale element index ${idx} on ${op}; latest snapshot has [${[...validIndices].join(',')}]`);
    }
  };
  const app = {
    async getState(opts) {
      calls.push(opts);
      const out = typeof states === 'function' ? states(opts, { sendCalled, clicks, calls }) : states;
      validIndices = extractIndices(out?.tree_markdown);
      return out;
    },
    async click(idx) {
      assertValidIdx('click', idx);
      clicks.push(idx);
      if (idx === 99) sendCalled = true;
      return { ok: true };
    },
    async hotkey() { return { ok: true }; },
    async setValue(idx) {
      assertValidIdx('setValue', idx);
      return { ok: true };
    }
  };
  const cua = {
    async sleep() {},
    async clipboardSet() { return { ok: true }; }
  };
  const ctx = vm.createContext({
    app, cua, Date, Set, Map, Math, RegExp, String, Number, Boolean, Array, Object, JSON, Error, Promise,
    __gdJustLaunched: false
  });
  const res = await vm.runInContext(wrapped, ctx);
  return { res, calls, clicks };
}

test('Wave 4A-1: NEW_TASK_PREP deep query fallback finds tab_stop_model_selector when shallow readTop omits it', async () => {
  let switchedToNeon = false;
  const { res, calls, clicks } = await runNewTaskScript({
    modelLabel: 'Neon',
    states(opts, { sendCalled, clicks: clicked }) {
      if (opts.query === 'AXButton') {
        return {
          tree_markdown: sendCalled
            ? '- [10] AXButton (测试任务 [tag1]) [id=sidebar.conversation.c_zh_1]'
            : '- [10] AXButton (旧对话) [id=sidebar.conversation.c_old]'
        };
      }
      if (opts.query === 'tab_stop_model_selector') {
        const label = switchedToNeon ? 'Neon' : 'Hydrogen';
        return { tree_markdown: `- [42] AXButton (${label}, 选择模型) [id=tab_stop_model_selector]` };
      }
      if (opts.query === 'Neon') {
        return {
          tree_markdown: [
            '- AXPopover',
            '  - [77] AXMenuItem (Neon)'
          ].join('\n')
        };
      }
      // Shallow max_depth:2 omits tab_stop_model_selector (reproducing Gemini 1.156.8 depth shift)
      if (clicked.includes(77)) switchedToNeon = true;
      return {
        tree_markdown: [
          '- [0] AXWindow "Gemini — New chat"',
          '- [5] AXTextArea (Assign a task)',
          sendCalled ? '- [88] AXButton (Stop) [id=stop_button]' : '- [99] AXButton (Send) [id=send_button]'
        ].join('\n')
      };
    }
  });
  assert.equal(res.ok, true);
  assert.equal(res.actualModelLabel, 'Neon');
  assert.equal(res.convId, 'c_zh_1');
  assert.ok(calls.some(c => c.query === 'tab_stop_model_selector'), 'must fall back to deep query when shallow readTop omits selector');
  assert.ok(clicks.includes(42) && clicks.includes(77), 'must click deep-queried selector and popover option');
});

test('Wave 4A-1: model active preserves preTaskModel without extra deep queries on the hot path', async () => {
  let inTask = false;
  const { res, calls } = await runNewTaskScript({
    modelLabel: '',
    states(opts, { sendCalled, clicks: clicked }) {
      if (clicked.includes(7)) inTask = true;
      if (opts.query === 'AXButton') {
        return {
          tree_markdown: sendCalled
            ? '- [10] AXButton (Task [tag1]) [id=sidebar.conversation.c_act_1]'
            : ''
        };
      }
      return {
        tree_markdown: inTask
          ? [
              '- [0] AXWindow "Gemini — New chat"',
              '- [5] AXTextArea (Assign a task)',
              sendCalled ? '- [88] AXButton (Stop) [id=stop_button]' : '- [99] AXButton (Send) [id=send_button]'
            ].join('\n')
          : [
              '- [0] AXWindow "Gemini — New chat"',
              '- [4] AXTextArea (Ask Gemini)',
              '- [6] AXButton (Neon, Choose model) [id=tab_stop_model_selector]',
              '- [7] AXButton (Task) [id=chat-input-mode-assign]'
            ].join('\n')
      };
    }
  });
  assert.equal(res.ok, true);
  assert.equal(res.actualModelLabel, 'Neon');
  assert.equal(calls.some(c => c.query === 'tab_stop_model_selector'), false, 'active hot path must not add extra deep queries');
});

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

test('Wave 4A-1 (P1-1): NEW_TASK_PREP refreshes md after deep query hit so downstream image scripts get live indices', async () => {
  const prepWrapped = `(async () => {\n${SCRIPT_STATE}\n${newTaskDefs({ shortTag: '[t]', modelLabel: 'Neon' })}\n${NEW_TASK_PREP}\nreturn { ok: true, activeModelLabel, textareaIdx: Number(taskInput(md)[1]) };\n})()`;
  let lastIndices = new Set();
  const app = {
    async getState(opts) {
      const md = opts.query === 'tab_stop_model_selector'
        ? '- [42] AXButton (Neon, Choose model) [id=tab_stop_model_selector]'
        : '- [0] AXWindow "Gemini — New chat"\n- [5] AXTextArea (Assign a task)\n- [99] AXButton (Send) [id=send_button]';
      lastIndices = new Set([...md.matchAll(/\[(\d+)\]/g)].map(m => Number(m[1])));
      return { tree_markdown: md };
    },
    async click() { return { ok: true }; },
    async hotkey() { return { ok: true }; },
    async setValue() { return { ok: true }; }
  };
  const cua = { async sleep() {} };
  const ctx = vm.createContext({
    app, cua, Date, Set, Map, Math, RegExp, String, Number, Boolean, Array, Object, JSON, Error, Promise,
    __gdJustLaunched: false
  });
  const res = await vm.runInContext(prepWrapped, ctx);
  assert.equal(res.ok, true);
  assert.equal(res.activeModelLabel, 'Neon');
  assert.equal(res.textareaIdx, 5);
  assert.ok(lastIndices.has(5), 'latest snapshot at end of NEW_TASK_PREP must be refreshed readTop containing textarea index 5');
});

test('Wave 4A-1 (P1-2): explicit wantModel never bypasses Task-mode verification using preTaskModel', async () => {
  let inTask = false;
  let deepReads = 0;
  let switched = false;
  const { res, clicks } = await runNewTaskScript({
    modelLabel: 'Neon',
    states(opts, { sendCalled, clicks: clicked }) {
      if (clicked.includes(7)) inTask = true;
      if (clicked.includes(77)) switched = true;
      if (opts.query === 'AXButton') {
        return {
          tree_markdown: sendCalled
            ? '- [10] AXButton (Task [tag1]) [id=sidebar.conversation.c_p1_2]'
            : ''
        };
      }
      if (opts.query === 'tab_stop_model_selector') {
        deepReads++;
        if (deepReads === 1) return { tree_markdown: '' }; // First mount check misses
        const label = switched ? 'Neon' : 'Hydrogen';
        return { tree_markdown: `- [42] AXButton (${label}, Choose model) [id=tab_stop_model_selector]` };
      }
      if (opts.query === 'Choose model' || opts.query === '选择模型') {
        return { tree_markdown: '' };
      }
      if (opts.query === 'Neon') {
        return { tree_markdown: '- AXPopover\n  - [77] AXMenuItem (Neon)' };
      }
      return {
        tree_markdown: inTask
          ? [
              '- [0] AXWindow "Gemini — New chat"',
              '- [5] AXTextArea (Assign a task)',
              sendCalled ? '- [88] AXButton (Stop) [id=stop_button]' : '- [99] AXButton (Send) [id=send_button]'
            ].join('\n')
          : [
              '- [0] AXWindow "Gemini — New chat"',
              '- [4] AXTextArea (Ask Gemini)',
              '- [6] AXButton (Neon, Choose model) [id=tab_stop_model_selector]',
              '- [7] AXButton (Task) [id=chat-input-mode-assign]'
            ].join('\n')
      };
    }
  });
  assert.equal(res.ok, true);
  assert.equal(res.actualModelLabel, 'Neon');
  assert.ok(clicks.includes(42) && clicks.includes(77), 'must switch Task-mode Hydrogen -> Neon instead of trusting preTaskModel');
});

test('Wave 4A-1 (Codex recheck): modelButton ignores sidebar conversations named like Choose model', async () => {
  const { res } = await runNewTaskScript({
    modelLabel: 'Neon',
    states(opts) {
      if (opts.query === 'AXButton') {
        return { tree_markdown: '- [10] AXButton (Neon, Choose model) [id=sidebar.conversation.c_old]' };
      }
      if (opts.query) {
        return { tree_markdown: '- [10] AXButton (Neon, Choose model) [id=sidebar.conversation.c_old]' };
      }
      return {
        tree_markdown: [
          '- [0] AXWindow "Gemini — New chat"',
          '- [10] AXButton (Neon, Choose model) [id=sidebar.conversation.c_old]',
          '- [50] AXTextArea (Assign a task)'
        ].join('\n')
      };
    }
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'model-selector-missing');
});

test('Wave 4A-1 (Codex recheck): model poll rejects transient Chat-mode snapshots and final readTop catches post-lookup model drift', async () => {
  let topCalls = 0;
  const { res } = await runNewTaskScript({
    modelLabel: 'Neon',
    states(opts) {
      if (opts.query === 'AXButton') {
        return { tree_markdown: '- [10] AXButton (旧对话) [id=sidebar.conversation.c_old]' };
      }
      if (opts.query === 'tab_stop_model_selector') {
        return { tree_markdown: '- [208] AXButton (Neon, Choose model) [id=tab_stop_model_selector]' };
      }
      if (opts.query) return { tree_markdown: '' };
      topCalls += 1;
      if (topCalls === 1) {
        return {
          tree_markdown: [
            '- [0] AXWindow "Gemini — New chat"',
            '- [50] AXTextArea (Assign a task)'
          ].join('\n')
        };
      }
      return {
        tree_markdown: [
          '- [0] AXWindow "Gemini — New chat"',
          '- [50] AXTextArea (Assign a task)',
          '- [208] AXButton (Hydrogen, Choose model) [id=tab_stop_model_selector]'
        ].join('\n')
      };
    }
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'model-not-selected');

  // Transient Chat-mode drop during selector poll must NOT pass verification
  let pollTop = 0;
  const { res: chatDropRes } = await runNewTaskScript({
    modelLabel: 'Neon',
    states(opts) {
      if (opts.query === 'AXButton') return { tree_markdown: '' };
      if (opts.query) return { tree_markdown: '' };
      pollTop += 1;
      if (pollTop === 1) {
        return {
          tree_markdown: [
            '- [0] AXWindow "Gemini — New chat"',
            '- [50] AXTextArea (Assign a task)'
          ].join('\n')
        };
      }
      // Dropped back to Chat mode (no Task textarea) even though Neon selector is present
      return {
        tree_markdown: [
          '- [0] AXWindow "Gemini — New chat"',
          '- [50] AXTextArea (Ask Gemini)',
          '- [208] AXButton (Neon, Choose model) [id=tab_stop_model_selector]'
        ].join('\n')
      };
    }
  });
  assert.equal(chatDropRes.ok, false);
  assert.equal(chatDropRes.code, 'model-selector-missing');
});
