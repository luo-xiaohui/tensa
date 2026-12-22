import assert from 'node:assert/strict';
import { CuaGeminiDriver } from '../src/backends/gemini-desktop/cua-driver.mjs';

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function makeTop({ title = 'New chat', hasTextarea = true, extra = [] } = {}) {
  const lines = [`AXWindow "Gemini — ${title}"`, '- [1] AXButton (New chat)'];
  if (hasTextarea) lines.push('- [2] AXTextArea (Assign a task)');
  lines.push('- [3] AXButton (Neon, Choose model) [id=tab_stop_model_selector]', ...extra);
  return lines.join('\n');
}

const chipLine = i => `- [${10 + i}] AXButton (Remove image ${i}) [id=attachment_chip_${i}]`;

function makeHarness({
  images = [{ relPath: 'secret/dir/09.png', stagedPath: '/private/tmp/secret-09.png', bytes: 16, uti: 'public.png' }],
  hotkeyResult = { route: 'accessibility', delivery: { mode: 'background' }, effect: 'unverifiable', summary: 'unconfirmed' },
  onPaste = null,
  onShallow = null,
  onFull = null,
  fullReadCostMs = 600
} = {}) {
  const s = {
    now: 1_000_000,
    pastedAt: null,
    attached: 0,
    hotkeys: [],
    setCalls: 0,
    clicked: false,
    fullReadsInPaste: 0,
    inPaste: false
  };
  const app = {
    async getState(opts = {}) {
      if (opts.query === 'AXButton') {
        return { tree_markdown: '- [20] AXButton ([GD:r78] T, In progress) [id=sidebar.conversation.c-new]' };
      }
      if (opts.tree_format === 'both') {
        const elapsed = s.pastedAt === null ? -1 : s.now - s.pastedAt;
        const custom = onShallow?.({ s, elapsed });
        if (custom) return custom;
        const chips = Array.from({ length: s.attached }, (_, i) => chipLine(i + 1));
        if (s.setCalls) chips.push('- [4] AXButton (Send) [id=send_button]');
        if (s.clicked) chips.push('- [5] AXButton (Stop response) [id=stop_button]');
        return {
          snapshot_id: 'snap-1',
          tree_markdown: makeTop({ extra: chips }),
          elements: [{ element_index: 2, role: 'AXTextArea', value: s.setCalls ? 'Inspect' : '' }]
        };
      }
      if (opts.max_elements === 1500) {
        if (s.inPaste) {
          s.fullReadsInPaste += 1;
          s.now += fullReadCostMs;
        }
        const elapsed = s.pastedAt === null ? -1 : s.now - s.pastedAt;
        const custom = onFull?.({ s, elapsed });
        if (custom) return custom;
        const chips = Array.from({ length: s.attached }, (_, i) => chipLine(i + 1));
        return { tree_markdown: makeTop({ extra: chips }) };
      }
      return { tree_markdown: makeTop({ extra: s.setCalls ? ['- [4] AXButton (Send) [id=send_button]'] : [] }) };
    },
    async setValue() { s.setCalls += 1; return { ok: true }; },
    async click() { s.clicked = true; return { ok: true }; },
    async pressKey() { throw new Error('unexpected pressKey fallback'); }
  };
  const cua = {
    sleep: async ms => { s.now += Number(ms) || 0; },
    async call(tool, args) {
      if (tool === 'hotkey') {
        s.hotkeys.push(args);
        s.pastedAt = s.now;
        onPaste?.(s);
        return typeof hotkeyResult === 'function' ? hotkeyResult(s) : hotkeyResult;
      }
      throw new Error(`unexpected cua tool: ${tool}`);
    }
  };
  const driver = new CuaGeminiDriver({
    autoLaunch: false,
    pasteboard: { async withImageOnPasteboard(_img, paste) { return paste({ width: 1, height: 1 }); } },
    now: () => s.now,
    sleep: async () => {},
    checkPreflight: async () => ({ ok: true, launcherAppPath: '/tmp/x.app', tz: 'America/Los_Angeles', checkedAt: s.now })
  });
  driver.cursorDisabled = true;
  driver.cachedWindow = { pid: 501, windowId: 602 };
  // Exercise the real pinned-window error classifier as well as the generated script.
  cua.getApp = async () => app;
  driver.callCua = async (tool, { script }) => {
    assert.equal(tool, 'run_script');
    s.inPaste = script.includes('summarizePaste') && script.includes('const rawPaste =');
    return { value: await new AsyncFunction('cua', 'Date', script)(cua, { now: () => s.now }) };
  };
  const run = async () => {
    try {
      return await driver.dispatchNewTask({ text: 'Inspect', shortTag: 'r78', images });
    } catch (err) {
      return { ok: false, code: err.code, reason: err.reason, diag: err.diag, message: err.message, thrown: true };
    }
  };
  return { s, driver, run };
}

export { chipLine, makeHarness, makeTop };
