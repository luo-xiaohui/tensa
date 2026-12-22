// Image-reply regression: in-place window rename before first paste vs. unsafe drift/post-paste changes.
// Offline only: executes real CuaGeminiDriver-generated scripts against an in-memory fake app.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CuaGeminiDriver } from '../src/backends/gemini-desktop/cua-driver.mjs';

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

const TASK_ROOT = '/tmp/gd-task/gd_session_1';
const SHORT_TAG = 't1';
const TRUSTED_HEADING = `- [50] AXHeading ([GD:${SHORT_TAG}] 请读取 ${TASK_ROOT}/turn-1-a1b2c3/TASK.md 并执行)`;

async function runScript(js, { app, cua }) {
  let fakeNow = 1_000_000;
  const cuaProxy = {
    sleep: async ms => { fakeNow += Number(ms) || 0; },
    call: async () => ({ ok: true }),
    ...cua
  };
  return new AsyncFunction('app', 'cua', '__gdJustLaunched', 'Date', js)(
    app,
    cuaProxy,
    false,
    { now: () => fakeNow }
  );
}

const chipLine = i => `- [${10 + i}] AXButton (Remove image ${i}) [id=attachment_chip_${i}]`;

function formatSidebarRow(row, activeConv, hasSelectedAttr) {
  const sel = hasSelectedAttr && row.convId === activeConv ? ', selected=true' : '';
  return `- [${row.index}] AXButton (${row.title}, Ready) [id=sidebar.conversation.${row.convId}${sel}]`;
}

/**
 * Fake Gemini Desktop window for image-reply title-change regressions.
 * Event hooks:
 *  - beforeFirstPaste(s): fires once right before the first paste script executes (0 pastes so far)
 *  - beforeSecondPaste(s): fires once right before the second paste script executes (after 1st paste)
 *  - afterFirstHotkey(s): fires once immediately after the first Cmd+V paste hotkey is sent
 *  - beforeSend(s): fires once right before the final send script (submitsPrompt=true) executes
 */
function makeHarness({
  images = 1,
  shortTag = SHORT_TAG,
  taskRoot = TASK_ROOT,
  hasSelectedAttr = true,
  readSelected = null,
  events = {}
} = {}) {
  const s = {
    conv: 'conv-1',
    title: 'Initial Task',
    sidebarRows: [
      { index: 20, convId: 'conv-1', title: 'Initial Task' },
      { index: 21, convId: 'conv-2', title: 'Other Chat' }
    ],
    hasSelectedAttr,
    taskHeading: TRUSTED_HEADING,
    attached: 0,
    value: '',
    setValueText: null,
    pasteCalls: 0,
    pasteboardCalls: 0,
    setCalls: 0,
    clicked: false,
    pasteScripts: 0,
    beforeFirstPasteFired: false,
    beforeSecondPasteFired: false,
    afterFirstHotkeyFired: false,
    beforeSendFired: false
  };

  const renderSidebarLines = () => s.sidebarRows.map(r => formatSidebarRow(r, s.conv, s.hasSelectedAttr));

  const renderTopLines = () => {
    const lines = [
      `AXWindow "Gemini — ${s.title}"`,
      ...renderSidebarLines(),
      "- [2] AXTextArea (What's next?)"
    ];
    if (s.setValueText !== null) lines.push('- [4] AXButton (Send) [id=send_button]');
    return lines;
  };

  const app = {
    async getState(opts = {}) {
      if (s.beforeFirstPasteFired && !s.pasteCalls) events.prePasteRead?.(s, opts);
      if (opts.query === 'AXButton') {
        return { tree_markdown: renderSidebarLines().join('\n') };
      }
      if (opts.max_elements === 24 && opts.query) {
        return { tree_markdown: s.taskHeading };
      }
      if (opts.tree_format === 'both') {
        return {
          snapshot_id: 'snap',
          tree_markdown: renderTopLines().join('\n'),
          elements: [{ element_index: 2, role: 'AXTextArea', value: s.value }]
        };
      }
      if (opts.max_elements === 1500) {
        const chips = Array.from({ length: s.attached }, (_, i) => chipLine(i + 1));
        return { tree_markdown: [`AXWindow "Gemini — ${s.title}"`, ...chips].join('\n') };
      }
      if (opts.query && opts.query.includes('AXImage')) return { tree_markdown: '' };
      return { tree_markdown: renderTopLines().join('\n') };
    },
    async setValue(_idx, text) {
      s.setCalls += 1;
      s.setValueText = text;
      s.value = text;
      return { ok: true };
    },
    async click(idx) {
      if (idx === 4) {
        s.clicked = true;
        return { ok: true };
      }
      const row = s.sidebarRows.find(r => r.index === idx);
      if (row) {
        s.conv = row.convId;
        s.title = row.title;
      }
      return { ok: true };
    },
    async pressKey(key) {
      if (key === 'cmd+v') {
        s.pasteCalls += 1;
        s.attached += 1;
        if (!s.afterFirstHotkeyFired) {
          s.afterFirstHotkeyFired = true;
          events.afterFirstHotkey?.(s);
        }
      }
      return { ok: true };
    },
    async hotkey() {
      return { ok: true };
    }
  };

  const cua = {
    async call(tool) {
      if (tool === 'hotkey') {
        s.pasteCalls += 1;
        s.attached += 1;
        if (!s.afterFirstHotkeyFired) {
          s.afterFirstHotkeyFired = true;
          events.afterFirstHotkey?.(s);
        }
        return { ok: true, route: 'cg_event', delivery: 'background', effect: 'confirmed' };
      }
      return { ok: true };
    }
  };

  const driver = new CuaGeminiDriver({
    autoLaunch: false,
    pasteboard: {
      async withImageOnPasteboard(_staged, paste) {
        s.pasteboardCalls += 1;
        return paste({ width: 1, height: 1 });
      }
    },
    now: (() => { let c = 0; return () => (c += 100); })(),
    sleep: async () => {},
    checkPreflight: async () => ({
      ok: true,
      launcherAppPath: '/tmp/Custom Gemini.app',
      tz: 'America/Los_Angeles',
      checkedAt: Date.now()
    }),
    readSelectedConversation: async () => (
      readSelected
        ? readSelected(s)
        : { ok: true, convId: s.conv, windowId: 602, windowTitle: `Gemini — ${s.title}` }
    )
  });

  driver.cursorDisabled = true;
  driver.cachedWindow = { pid: 501, windowId: 602 };
  driver._execScriptUnlocked = async (js, opts = {}) => {
    const isPasteScript = !opts.submitsPrompt && js.includes('paste-inserted-text');
    if (isPasteScript) {
      s.pasteScripts += 1;
      if (s.pasteScripts === 1 && !s.beforeFirstPasteFired) {
        s.beforeFirstPasteFired = true;
        events.beforeFirstPaste?.(s);
      } else if (s.pasteScripts === 2 && !s.beforeSecondPasteFired) {
        s.beforeSecondPasteFired = true;
        events.beforeSecondPaste?.(s);
      }
    }
    if (opts.submitsPrompt && !s.beforeSendFired) {
      s.beforeSendFired = true;
      events.beforeSend?.(s);
    }
    opts.onWindowUsed?.(opts.pinnedWindow || { pid: 501, windowId: 602 });
    return runScript(js, { app, cua });
  };

  const imgs = Array.from({ length: images }, (_, i) => ({
    relPath: `${i}.png`,
    stagedPath: `/tmp/${i}.png`,
    bytes: 16,
    uti: 'public.png'
  }));

  const run = async () => {
    try {
      return await driver.replyToConversation({
        convId: 'conv-1',
        text: 'Inspect images',
        shortTag,
        taskRoot,
        images: imgs
      });
    } catch (err) {
      return { ok: false, code: err.code || 'thrown', error: err.message, thrown: true };
    }
  };

  return { s, run };
}

function renameConv1InPlace(s, newTitle) {
  s.title = newTitle;
  const row = s.sidebarRows.find(r => r.convId === 'conv-1');
  if (row) row.title = newTitle;
}

test('[续聊附图] 首次粘贴前窗口原地改名，同会话且可信任务标记路径不变时可恢复并完成发送', async () => {
  const h = makeHarness({
    images: 2,
    events: {
      beforeFirstPaste: s => {
        renameConv1InPlace(s, 'Auto Renamed Task');
      }
    }
  });
  const res = await h.run();
  assert.equal(h.s.beforeFirstPasteFired, true);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(h.s.pasteCalls, 2, 'each image should be pasted exactly once after recovery');
  assert.equal(h.s.setCalls, 1);
  assert.equal(h.s.setValueText, 'Inspect images');
  assert.equal(h.s.clicked, true);
});

test('[续聊附图] 首次粘贴前窗口原地改名（无 selected 属性且存在同名会话），凭可信任务标记路径不变可恢复', async () => {
  const h = makeHarness({
    images: 1,
    hasSelectedAttr: false,
    readSelected: () => ({ ok: false }),
    events: {
      beforeFirstPaste: s => {
        renameConv1InPlace(s, 'Shared Title');
        const other = s.sidebarRows.find(r => r.convId === 'conv-2');
        if (other) other.title = 'Shared Title';
      }
    }
  });
  const res = await h.run();
  assert.equal(h.s.beforeFirstPasteFired, true);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(h.s.pasteCalls, 1);
  assert.equal(h.s.setCalls, 1);
  assert.equal(h.s.clicked, true);
});

test('[续聊附图] 首次粘贴前切到异会话，不得恢复、粘贴或混发', async () => {
  const h = makeHarness({
    images: 1,
    events: {
      beforeFirstPaste: s => {
        s.conv = 'conv-2';
        s.title = 'Other Chat';
        s.taskHeading = '';
      }
    }
  });
  const res = await h.run();
  assert.equal(h.s.beforeFirstPasteFired, true);
  assert.equal(res.ok, false);
  assert.equal(h.s.pasteCalls, 0, 'must not paste into a different conversation');
  assert.equal(h.s.setCalls, 0);
  assert.equal(h.s.clicked, false);
});

for (const [label, heading] of [
  ['同标记但不同任务路径', `- [50] AXHeading ([GD:${SHORT_TAG}] 请读取 /tmp/gd-task/other-session/turn-1-a1b2c3/TASK.md 并执行)`],
  ['同路径但不同任务标记', `- [50] AXHeading ([GD:other] 请读取 ${TASK_ROOT}/turn-1-a1b2c3/TASK.md 并执行)`],
  ['仅正文提及而非可信 AXHeading', `- [50] AXStaticText ([GD:${SHORT_TAG}] 请读取 ${TASK_ROOT}/turn-1-a1b2c3/TASK.md 并执行)`]
]) {
  test(`[续聊附图] 首次粘贴前窗口改名为同名但其他任务（${label}），不得重贴或混发`, async () => {
    const h = makeHarness({
      images: 1,
      hasSelectedAttr: false,
      readSelected: () => ({ ok: false }),
      events: {
        beforeFirstPaste: s => {
          renameConv1InPlace(s, 'Shared Title');
          const other = s.sidebarRows.find(r => r.convId === 'conv-2');
          if (other) other.title = 'Shared Title';
          s.taskHeading = heading;
        }
      }
    });
    const res = await h.run();
    assert.equal(h.s.beforeFirstPasteFired, true);
    assert.equal(res.ok, false);
    assert.equal(h.s.pasteCalls, 0, 'must not paste into a same-title different task');
    assert.equal(h.s.setCalls, 0);
    assert.equal(h.s.clicked, false);
  });
}

test('[续聊附图] 首次粘贴前缺少可信任务标记与路径时窗口改名，不得恢复或混发', async () => {
  const h = makeHarness({
    images: 1,
    shortTag: '',
    taskRoot: '',
    events: {
      beforeFirstPaste: s => {
        renameConv1InPlace(s, 'Auto Renamed Task');
      }
    }
  });
  const res = await h.run();
  assert.equal(h.s.beforeFirstPasteFired, true);
  assert.equal(res.ok, false);
  assert.equal(h.s.pasteCalls, 0);
  assert.equal(h.s.setCalls, 0);
  assert.equal(h.s.clicked, false);
});

test('[续聊附图] 首次粘贴前窗口原地改名且输入框存在用户草稿，不得恢复、覆盖草稿或混发', async () => {
  const h = makeHarness({
    images: 1,
    events: {
      beforeFirstPaste: s => {
        renameConv1InPlace(s, 'Auto Renamed Task');
        s.value = '用户正在输入的草稿';
      }
    }
  });
  const res = await h.run();
  assert.equal(h.s.beforeFirstPasteFired, true);
  assert.equal(res.ok, false);
  assert.equal(h.s.pasteCalls, 0, 'must not paste when composer has a user draft');
  assert.equal(h.s.setCalls, 0, 'must not overwrite user draft');
  assert.equal(h.s.clicked, false);
});

test('[续聊附图] 首贴后、次贴前窗口原地改名，即使标记路径不变也不得重贴或继续粘贴', async () => {
  const h = makeHarness({
    images: 2,
    events: {
      beforeSecondPaste: s => {
        renameConv1InPlace(s, 'Renamed After First Paste');
      }
    }
  });
  const res = await h.run();
  assert.equal(h.s.beforeSecondPasteFired, true);
  assert.equal(res.ok, false);
  assert.equal(h.s.pasteCalls, 1, 'must not re-paste first image or paste second image after title change');
  assert.equal(h.s.setCalls, 0);
  assert.equal(h.s.clicked, false);
});

test('[续聊附图] 首贴动作已发出后、观察期窗口原地改名，不得重贴或发送', async () => {
  const h = makeHarness({
    images: 1,
    events: {
      afterFirstHotkey: s => {
        renameConv1InPlace(s, 'Renamed During Observe');
      }
    }
  });
  const res = await h.run();
  assert.equal(h.s.afterFirstHotkeyFired, true);
  assert.equal(res.ok, false);
  assert.equal(h.s.pasteCalls, 1, 'must not replay paste after hotkey was sent');
  assert.equal(h.s.setCalls, 0);
  assert.equal(h.s.clicked, false);
});

test('[续聊附图] 首贴完成后、发送阶段前窗口原地改名，即使标记路径不变也不得重贴或混发', async () => {
  const h = makeHarness({
    images: 1,
    events: {
      beforeSend: s => {
        renameConv1InPlace(s, 'Renamed Before Send');
      }
    }
  });
  const res = await h.run();
  assert.equal(h.s.beforeSendFired, true);
  assert.equal(res.ok, false);
  assert.equal(h.s.pasteCalls, 1, 'must not re-paste after first paste already completed');
  assert.equal(h.s.setCalls, 0);
  assert.equal(h.s.clicked, false);
});

for (const when of ['beforeSecondPaste','beforeSend']) {
  test('after recovering a renamed task, recheck the task at '+when+' if selection is hidden', async () => {
    const h = makeHarness({
      images: when === 'beforeSend' ? 1 : 2,
      hasSelectedAttr: false,
      readSelected: () => ({ ok:false }),
      events: {
        beforeFirstPaste(s) {
          renameConv1InPlace(s, 'Shared');
          s.sidebarRows[1].title = 'Shared';
        },
        [when](s) {
          s.conv = 'conv-2';
          s.taskHeading = '';
        }
      }
    });
    const res = await h.run();
    assert.equal(res.ok,false);
    assert.equal(h.s.pasteCalls,1);
    assert.equal(h.s.setCalls,0);
    assert.equal(h.s.clicked,false);
  });
}

for (const scenario of ['same task', 'title changes twice', 'foreign chip', 'hidden selection changes']) {
  test('rename during attachment checks — ' + scenario, async () => {
    let fullReads = 0;
    let topReads = 0;
    let markRead = false;
    const h = makeHarness({
      hasSelectedAttr: false,
      events: {
        prePasteRead(s, opts) {
          if (opts.max_elements === 1500 && ++fullReads === 1 && scenario !== 'foreign chip') {
            renameConv1InPlace(s, 'New title');
          }
          if (opts.query === SHORT_TAG) markRead = true;
          if (opts.tree_format !== 'both') return;
          ++topReads;
          if (scenario === 'title changes twice' && fullReads) renameConv1InPlace(s, 'Newer title');
          if (scenario === 'foreign chip' && topReads === 3) {
            renameConv1InPlace(s, 'New title');
            s.attached = 1;
          }
          if (scenario === 'hidden selection changes' && markRead) {
            s.conv = 'conv-2';
            s.taskHeading = '';
          }
        }
      }
    });
    const res = await h.run();
    const safe = scenario === 'same task';
    assert.equal(res.ok, safe, JSON.stringify(res));
    assert.ok(fullReads > 0);
    if (scenario === 'foreign chip') assert.equal(h.s.attached, 1);
    if (scenario === 'hidden selection changes') assert.equal(h.s.conv, 'conv-2');
    assert.equal(h.s.pasteCalls, Number(safe));
    assert.equal(h.s.setCalls, Number(safe));
    assert.equal(h.s.clicked, safe);
  });
}
