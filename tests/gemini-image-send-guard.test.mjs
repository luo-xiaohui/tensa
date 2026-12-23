// Image-task send(): late user input between the last attachment guard and setValue / click.
// Offline only: the generated CUA script runs against an in-memory fake app.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CuaGeminiDriver } from '../src/backends/gemini-desktop/cua-driver.mjs';

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

async function runScript(js, { app, cua }) {
  let fakeNow = 1_000_000;
  const cuaProxy = { sleep: async ms => { fakeNow += Number(ms) || 0; }, call: async () => ({ ok: true }), ...cua };
  return new AsyncFunction('app', 'cua', '__gdJustLaunched', 'Date', js)(app, cuaProxy, false, { now: () => fakeNow });
}

const chipLine = i => `- [${10 + i}] AXButton (Remove image ${i}) [id=attachment_chip_${i}]`;
const FOLDER_LINES = ['- [30] AXButton (Remove) [help=Remove this selection]', '- [31] AXButton (relay)'];

/**
 * Fake Gemini window. `events` mutate the state at named points:
 *  - afterGuard: first shallow read after buildAttachedSendGuard's readComposer (i.e. just before setValue)
 *  - afterSet:   every shallow read after setValue (the send-button poll, just before click)
 * Shallow (max_depth 2) trees never contain chips unless `shallowChips` is set, to simulate both client layouts.
 */
function makeHarness({ mode, images = 1, events = {}, shallowChips = 0, valueAfterSet = null, noElementsAfterSet = false,
  shallowVisible = false, renumberAfterSet = false }) {
  const s = {
    attached: 0, shallowChips: 0, folder: false, value: '', setValueText: null, clicked: false,
    submitting: false, sawSettle: false, guardServed: false, afterGuardFired: false, setCalls: 0,
    title: 'My Task', conv: 'conv-1', hiddenShallow: 0
  };
  // After setValue a renumbered snapshot puts the composer at [7]; [2] becomes an unrelated text field.
  const renumbered = () => renumberAfterSet && s.setValueText !== null;
  const top = () => {
    const hasSend = s.setValueText !== null;
    const head = mode === 'new'
      ? ['AXWindow "Gemini — New chat"', '- [1] AXButton (New chat)', '- [2] AXTextArea (Assign a task)',
        '- [3] AXButton (Neon, Choose model) [id=tab_stop_model_selector]']
      : [`AXWindow "Gemini — ${s.title}"`,
        `- [1] AXButton (${s.title}, Ready) [id=sidebar.conversation.${s.conv}, selected=true]`,
        '- [8] AXButton (My Task, Ready) [id=sidebar.conversation.conv-1]',
        "- [2] AXTextArea (What's next?)"];
    if (renumbered()) {
      const at = head.findIndex(l => /AXTextArea/.test(l));
      head.splice(at, 1, '- [2] AXTextField (Search)', head[at].replace('[2]', '[7]'));
    }
    return [...head, ...(hasSend ? ['- [4] AXButton (Send) [id=send_button]'] : []),
      ...(s.clicked && mode === 'new' ? ['- [5] AXButton (Stop response) [id=stop_button]'] : [])];
  };
  const app = {
    async getState(opts = {}) {
      if (opts.query === 'AXButton') {
        return { tree_markdown: s.clicked
          ? '- [20] AXButton ([GD:t1] Img, In progress) [id=sidebar.conversation.conv-new]'
          : '- [20] AXButton (Old, Ready) [id=sidebar.conversation.conv-old]' };
      }
      if (opts.tree_format === 'both') {
        if (s.submitting && s.setValueText === null) {
          if (s.sawSettle && !s.guardServed) s.guardServed = true;
          else if (s.guardServed && !s.afterGuardFired) { s.afterGuardFired = true; events.afterGuard?.(s); }
        }
        if (s.setValueText !== null) events.afterSet?.(s);
        const lines = top().map(line => s.inlineValue
          ? line.replace('AXTextArea (', 'AXTextArea = ' + JSON.stringify(s.value) + ' (')
          : line);
        const visible = shallowVisible ? Math.max(0, s.attached - s.hiddenShallow) : s.shallowChips;
        for (let i = 1; i <= visible; i++) lines.push(chipLine(i));
        if (s.folder) lines.push(...FOLDER_LINES);
        return { snapshot_id: 'snap', tree_markdown: lines.join('\n'),
          ...(noElementsAfterSet && s.setValueText !== null ? {} : { elements: renumbered()
            ? [{ element_index: 2, role: 'AXTextField', value: s.setValueText }, { element_index: 7, role: 'AXTextArea', value: s.value }]
            : [{ element_index: 2, role: 'AXTextArea', value: s.value }] }) };
      }
      if (opts.max_elements === 1500) {
        if (s.submitting) s.sawSettle = true;
        return { tree_markdown: [top()[0], ...Array.from({ length: s.attached }, (_, i) => chipLine(i + 1))].join('\n') };
      }
      if (opts.query && opts.query.includes('AXImage')) return { tree_markdown: '' };
      return { tree_markdown: top().join('\n') };
    },
    async setValue(_idx, text) {
      s.setCalls += 1;
      s.setValueText = text;
      s.value = valueAfterSet ?? text;
      if (shallowChips) s.shallowChips = shallowChips;
      return { ok: true };
    },
    async click(idx) { if (idx === 4) s.clicked = true; return { ok: true }; }
  };
  const cua = { async call(tool) { if (tool === 'hotkey') s.attached += 1; return { ok: true }; } };
  const driver = new CuaGeminiDriver({
    autoLaunch: false,
    pasteboard: { async withImageOnPasteboard(_staged, paste) { return paste({ width: 1, height: 1 }); } },
    now: (() => { let c = 0; return () => (c += 100); })(),
    sleep: async () => {},
    checkPreflight: async () => ({ ok: true, launcherAppPath: '/tmp/x.app', tz: 'America/Los_Angeles', checkedAt: Date.now() }),
    readSelectedConversation: async () => ({ ok: true, convId: 'conv-1', windowId: 602, windowTitle: 'Gemini — My Task' })
  });
  driver.cursorDisabled = true;
  driver.cachedWindow = { pid: 501, windowId: 602 };
  driver._execScriptUnlocked = async (js, opts = {}) => {
    s.submitting = Boolean(opts.submitsPrompt);
    opts.onWindowUsed?.(opts.pinnedWindow || { pid: 501, windowId: 602 });
    return runScript(js, { app, cua });
  };
  const imgs = Array.from({ length: images }, (_, i) => ({ relPath: `${i}.png`, stagedPath: `/tmp/${i}.png`, bytes: 16, uti: 'public.png' }));
  const run = async () => {
    try {
      return mode === 'new'
        ? await driver.dispatchNewTask({ text: 'Inspect images', shortTag: 't1', images: imgs })
        : await driver.replyToConversation({ convId: 'conv-1', text: 'Inspect images', images: imgs });
    } catch (err) {
      return { ok: false, code: err.code, thrown: true };
    }
  };
  return { s, run };
}

for (const mode of ['new', 'reply']) {
  const label = mode === 'new' ? '新建' : '续聊';

  test(`[${label}] 正常路径：浅层快照看不到深层附件也照常发送，且不新增读树`, async () => {
    const h = makeHarness({ mode, images: 2 });
    const res = await h.run();
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(h.s.clicked, true);
    assert.equal(h.s.setValueText, 'Inspect images');
  });

  test(`[${label}] 点击前一直读不到输入框的值：之前读得到，就不发送`, async () => {
    const h = makeHarness({ mode, images: 1, noElementsAfterSet: true });
    const res = await h.run();
    assert.equal(res.code, 'composer-text-changed', JSON.stringify(res));
    assert.equal(h.s.clicked, false);
  });

  test(`[${label}] setValue 前：守卫之后用户新输入草稿，不得覆盖草稿或发送`, async () => {
    const h = makeHarness({ mode, events: { afterGuard: s => { s.value = '用户刚打的草稿'; } } });
    const res = await h.run();
    assert.equal(h.s.afterGuardFired, true, 'harness must reach the gap');
    assert.equal(res.ok, false);
    assert.equal(res.code, 'composer-draft-present');
    assert.equal(h.s.setCalls, 0, 'user draft was overwritten by setValue');
    assert.equal(h.s.clicked, false);
  });

  test(`[${label}] setValue 前：浅层快照已显示多出的附件，不写入文字`, async () => {
    const h = makeHarness({ mode, events: { afterGuard: s => { s.shallowChips = 2; s.attached = 2; } } });
    const res = await h.run();
    assert.equal(h.s.afterGuardFired, true);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'attachment-changed');
    assert.equal(h.s.setCalls, 0, 'prompt was typed into a composer with an extra attachment');
    assert.equal(h.s.clicked, false);
  });

  test(`[${label}] setValue 前：目录 chip 出现，不写入文字（原有保护）`, async () => {
    const h = makeHarness({ mode, events: { afterGuard: s => { s.folder = true; } } });
    const res = await h.run();
    assert.equal(res.code, 'vision-folder-changed');
    assert.equal(h.s.setCalls, 0);
    assert.equal(h.s.clicked, false);
  });

  test(`[${label}] 点击前：用户在任务文字后追加草稿，不得点击发送`, async () => {
    const h = makeHarness({ mode, events: { afterSet: s => { s.value = s.setValueText + ' 用户追加'; } } });
    const res = await h.run();
    assert.equal(res.ok, false);
    assert.equal(res.code, 'composer-text-changed');
    assert.equal(h.s.clicked, false, 'mixed user draft was submitted');
  });

  test(`[${label}] 点击前：输入框文字被清空，不得只发图片`, async () => {
    const h = makeHarness({ mode, events: { afterSet: s => { s.value = ''; } } });
    const res = await h.run();
    assert.equal(res.code, 'composer-text-changed');
    assert.equal(h.s.clicked, false);
  });

  test(`[${label}] 点击前：浅层快照出现多出的附件，不得点击发送`, async () => {
    const h = makeHarness({ mode, events: { afterSet: s => { s.shallowChips = 2; } } });
    const res = await h.run();
    assert.equal(res.ok, false);
    assert.equal(res.code, 'attachment-changed');
    assert.equal(h.s.clicked, false, 'extra attachment was submitted');
  });

  test(`[${label}] 点击前：目录 chip 出现，不得点击发送（原有保护）`, async () => {
    const h = makeHarness({ mode, events: { afterSet: s => { s.folder = true; } } });
    const res = await h.run();
    assert.equal(res.code, 'vision-folder-changed');
    assert.equal(h.s.clicked, false);
  });

  test(`[${label}] 点击前：文字仅空白差异（换行/零宽）仍可发送`, async () => {
    const h = makeHarness({ mode, valueAfterSet: 'Inspect\u200b images\r\n' });
    const res = await h.run();
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(h.s.clicked, true);
  });

  test(`[${label}] 浅层快照显示与期望相同数量的附件时照常发送`, async () => {
    const h = makeHarness({ mode, images: 2, shallowChips: 2 });
    const res = await h.run();
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(h.s.clicked, true);
  });

  test(`[${label}] 真实双图：浅层全程可见 2 个标记时照常发送`, async () => {
    const h = makeHarness({ mode, images: 2, shallowVisible: true });
    const res = await h.run();
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(h.s.clicked, true);
  });

  test(`[${label}] 点击前：浅层附件数从匹配变为减少，不得点击发送`, async () => {
    const h = makeHarness({ mode, images: 2, shallowVisible: true, events: { afterSet: s => { s.hiddenShallow = 1; } } });
    const res = await h.run();
    assert.equal(res.code, 'attachment-changed');
    assert.equal(h.s.clicked, false, 'a removed attachment went unnoticed');
  });

  test(`[${label}] 点击前：内部空格不同也视为文字变化`, async () => {
    for (const valueAfterSet of ['Inspect  images', 'Inspectimages']) {
      const h = makeHarness({ mode, valueAfterSet });
      const res = await h.run();
      assert.equal(res.code, 'composer-text-changed', valueAfterSet);
      assert.equal(h.s.clicked, false);
    }
  });

  test(`[${label}] 点击前：快照重编号后按新快照定位输入框，不信旧 index`, async () => {
    const h = makeHarness({ mode, renumberAfterSet: true, events: { afterSet: s => { s.value = s.setValueText + ' 用户追加'; } } });
    const res = await h.run();
    assert.equal(res.code, 'composer-text-changed');
    assert.equal(h.s.clicked, false, 'old index [2] now points at an unrelated field');
    const ok = makeHarness({ mode, renumberAfterSet: true });
    assert.equal((await ok.run()).ok, true);
  });
}

// Wrong conversation in an image follow-up. Needs the image script's verifySnapshot.
for (const [when, key] of [['setValue 前', 'afterGuard'], ['点击前（最终读顶层后）', 'afterSet']]) {
  test(`[续聊] ${when}：切到同名的另一个会话，不得写入或发送`, async () => {
    const h = makeHarness({ mode: 'reply', events: { [key]: s => { s.conv = 'conv-2'; } } });
    const res = await h.run();
    assert.equal(res.ok, false);
    assert.match(res.code, /selection-drifted|conversation-not-found/);
    assert.equal(h.s.clicked, false, 'submitted into the wrong conversation');
    if (key === 'afterGuard') assert.equal(h.s.setCalls, 0);
  });
  test(`[续聊] ${when}：切到另一个标题的会话，不得写入或发送`, async () => {
    const h = makeHarness({ mode: 'reply', events: { [key]: s => { s.title = 'Other Task'; s.conv = 'conv-2'; } } });
    const res = await h.run();
    assert.equal(res.ok, false);
    assert.equal(h.s.clicked, false);
    if (key === 'afterGuard') assert.equal(h.s.setCalls, 0);
  });
}

for (const mode of ['new','reply']) {
  test(mode + ' retains the composer label when Gemini displays the typed value before it', async () => {
    for (const edit of ['', ' draft']) {
      const h = makeHarness({mode, events:{afterSet(s) {
        s.inlineValue = true;
        s.value = s.setValueText + edit;
      }}});
      const res = await h.run();
      assert.equal(h.s.clicked, !edit);
      if (edit) assert.equal(res.code, 'composer-text-changed');
    }
  });
}
