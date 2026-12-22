import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CuaGeminiDriver,
  NON_MAIN_TITLES,
  STOP_CONTROL,
  RETRY_LABELS,
  isMainWindowReady,
  detectAuthScreen,
  parseConversationState
} from '../src/backends/gemini-desktop/cua-driver.mjs';

function makeDriver(opts = {}) {
  let clock = 0;
  const driver = new CuaGeminiDriver({
    autoLaunch: false,
    now: () => {
      clock += 1000;
      return clock;
    },
    sleep: async () => {},
    checkPreflight: async () => ({ ok: true, launcherAppPath: '/tmp/Custom Gemini.app', tz: 'America/Los_Angeles', checkedAt: Date.now() }),
    readSelectedConversation: async () => null,
    ...opts
  });
  driver.cursorDisabled = true;
  driver.cachedWindow = { pid: 101, windowId: 202 };
  return driver;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

async function runGeneratedScript(js, { app, cua, justLaunched = false }) {
  const fn = new AsyncFunction('app', 'cua', '__gdJustLaunched', js);
  return fn(app, cua, justLaunched);
}

test('H8a-1: _runOnConversation fast path hit passes pinnedWindow and skips focus path', async () => {
  const execCalls = [];
  const driver = makeDriver({
    readSelectedConversation: async args => {
      assert.equal(args.pid, 101);
      assert.equal(args.windowId, 202);
      return { ok: true, convId: 'conv-fast', windowId: 202, windowTitle: 'Gemini — Fast Task' };
    }
  });
  driver._execScriptUnlocked = async (js, opts) => {
    execCalls.push({ js, opts });
    return { ok: true, md: '- [1] AXStaticText (Done)' };
  };

  const res = await driver.inspectConversation({ convId: 'conv-fast', shortTag: 'tag1' });

  assert.equal(res.ok, true);
  assert.equal(execCalls.length, 1);
  assert.deepEqual(execCalls[0].opts.pinnedWindow, { pid: 101, windowId: 202 });
  assert.equal(execCalls[0].opts.maxCalls, 20);
  assert.equal(execCalls[0].opts.timeoutMs, 65_000);
  assert.equal(execCalls[0].opts.launchIfMissing, false);
  assert.equal(execCalls[0].opts.autoLaunch, false);
  assert.match(execCalls[0].js, /if \(true\)/);
  assert.match(execCalls[0].js, /"Fast Task"/);
});

test('H8a-1: _runOnConversation falls back to normal path on fast-path selection-drifted', async () => {
  const execCalls = [];
  const driver = makeDriver({
    readSelectedConversation: async () => ({
      ok: true,
      convId: 'conv-drift',
      windowId: 202,
      windowTitle: 'Gemini — Drifted Task'
    })
  });
  driver._execScriptUnlocked = async (js, opts) => {
    execCalls.push({ js, opts });
    if (execCalls.length === 1) {
      return { ok: false, code: 'selection-drifted', error: 'Active window title changed before inspect' };
    }
    opts.onWindowUsed?.({ pid: 101, windowId: 202 });
    return { ok: true, md: '- [5] AXButton (Stop response)' };
  };

  const res = await driver.inspectConversation({ convId: 'conv-drift' });

  assert.equal(res.ok, true);
  assert.equal(res.parsed.running, true);
  assert.equal(execCalls.length, 2);
  assert.deepEqual(execCalls[0].opts.pinnedWindow, { pid: 101, windowId: 202 });
  assert.equal(execCalls[0].opts.maxCalls, 20);
  assert.equal(execCalls[1].opts.pinnedWindow, undefined);
  assert.equal(execCalls[1].opts.maxCalls, 36);
  assert.match(execCalls[1].js, /if \(false\)/);
});

test('H8a-1: normal path selection-unconfirmed + clicked re-confirms on onWindowUsed window and re-runs', async () => {
  const execCalls = [];
  const selectedCalls = [];
  const driver = makeDriver({
    readSelectedConversation: async args => {
      selectedCalls.push(args);
      if (selectedCalls.length === 1) {
        return { ok: true, convId: 'conv-other', windowId: 202, windowTitle: 'Gemini — Other' };
      }
      return { ok: true, convId: 'conv-dup', windowId: 404, title: 'Shared Title, Ready' };
    }
  });
  driver._execScriptUnlocked = async (js, opts) => {
    execCalls.push({ js, opts });
    if (execCalls.length === 1) {
      opts.onWindowUsed?.({ pid: 303, windowId: 404 });
      return { ok: false, code: 'selection-unconfirmed', clicked: true, title: 'Shared Title' };
    }
    return { ok: true, submitted: true };
  };

  const res = await driver.replyToConversation({ convId: 'conv-dup', text: 'hello' });

  assert.deepEqual(res, { ok: true, submitted: true });
  assert.equal(execCalls.length, 2);
  assert.equal(selectedCalls.length, 2);
  assert.equal(selectedCalls[1].pid, 303);
  assert.equal(selectedCalls[1].windowId, 404);
  assert.deepEqual(execCalls[1].opts.pinnedWindow, { pid: 303, windowId: 404 });
  assert.equal(execCalls[1].opts.maxCalls, 24);
  assert.equal(execCalls[1].opts.submitsPrompt, true);
  assert.match(execCalls[1].js, /if \(true\)/);
  assert.match(execCalls[1].js, /"Shared Title"/);
});

test('H8a-1: selection-unconfirmed returns conversation-not-found when confirmation fails or re-run drifts', async () => {
  // Branch A: confirmation fails
  const driverFail = makeDriver({
    readSelectedConversation: async () => ({ ok: true, convId: 'conv-wrong', windowId: 404 })
  });
  let failCalls = 0;
  driverFail._execScriptUnlocked = async (_js, opts) => {
    failCalls += 1;
    opts.onWindowUsed?.({ pid: 303, windowId: 404 });
    return { ok: false, code: 'selection-unconfirmed', clicked: true, title: 'Shared Title' };
  };

  const resFail = await driverFail.replyToConversation({ convId: 'conv-dup', text: 'hello' });
  assert.deepEqual(resFail, {
    ok: false,
    code: 'conversation-not-found',
    error: 'Could not confirm target conversation'
  });
  assert.equal(failCalls, 1);

  // Branch B: confirmation succeeds, re-run returns selection-drifted
  let readCount = 0;
  const driverDrift = makeDriver({
    readSelectedConversation: async () => {
      readCount += 1;
      if (readCount === 1) return { ok: true, convId: 'conv-other', windowId: 202 };
      return { ok: true, convId: 'conv-dup', windowId: 404, windowTitle: 'Gemini — Shared Title' };
    }
  });
  let driftCalls = 0;
  driverDrift._execScriptUnlocked = async (_js, opts) => {
    driftCalls += 1;
    if (driftCalls === 1) {
      opts.onWindowUsed?.({ pid: 303, windowId: 404 });
      return { ok: false, code: 'selection-unconfirmed', clicked: true, title: 'Shared Title' };
    }
    return { ok: false, code: 'selection-drifted', error: 'Active window title changed before reply' };
  };

  const resDrift = await driverDrift.replyToConversation({ convId: 'conv-dup', text: 'hello' });
  assert.deepEqual(resDrift, {
    ok: false,
    code: 'conversation-not-found',
    error: 'Could not confirm target conversation'
  });
  assert.equal(driftCalls, 2);
});

test('H8a-1: stopConversation handles stop-selection-unconfirmed via verifyPostStop on normal, fast, and re-confirmed paths', async () => {
  // Missing convId guard
  const driverGuard = makeDriver();
  assert.deepEqual(await driverGuard.stopConversation({ convId: '' }), {
    ok: false,
    error: 'Missing confirmed convId'
  });

  // 1) Normal path: confirmed & unconfirmed
  const postStopReads = [];
  const driverConfirmed = makeDriver({
    readSelectedConversation: async args => {
      postStopReads.push(args);
      if (postStopReads.length === 1) return { ok: true, convId: 'conv-other', windowId: 202 };
      return { ok: true, convId: 'conv-stop', windowId: 606 };
    }
  });
  driverConfirmed._execScriptUnlocked = async (_js, opts) => {
    opts.onWindowUsed?.({ pid: 505, windowId: 606 });
    return { ok: false, code: 'stop-selection-unconfirmed', clickedStop: true, title: 'Dup Task' };
  };

  const okRes = await driverConfirmed.stopConversation({ convId: 'conv-stop', shortTag: 'st1' });
  assert.deepEqual(okRes, { ok: true, stopped: true, clickedStop: true });
  assert.equal(postStopReads.length, 2);
  assert.equal(postStopReads[1].pid, 505);
  assert.equal(postStopReads[1].windowId, 606);

  const driverUnconfirmed = makeDriver({
    readSelectedConversation: async () => ({ ok: true, convId: 'conv-other', windowId: 606 })
  });
  driverUnconfirmed._execScriptUnlocked = async (_js, opts) => {
    opts.onWindowUsed?.({ pid: 505, windowId: 606 });
    return { ok: false, code: 'stop-selection-unconfirmed', clickedStop: true, title: 'Dup Task' };
  };

  const failRes = await driverUnconfirmed.stopConversation({ convId: 'conv-stop' });
  assert.deepEqual(failRes, {
    ok: false,
    clickedStop: true,
    error: 'Stop clicked but idle state was not confirmed'
  });

  // 2) Fast path: verifyPostStop checks fastWin (pid: 101, windowId: 202)
  const fastReads = [];
  const driverFast = makeDriver({
    readSelectedConversation: async args => {
      fastReads.push(args);
      return { ok: true, convId: 'conv-stop', windowId: 202, windowTitle: 'Gemini — Dup Task' };
    }
  });
  driverFast._execScriptUnlocked = async (_js, opts) => {
    assert.deepEqual(opts.pinnedWindow, { pid: 101, windowId: 202 });
    return { ok: false, code: 'stop-selection-unconfirmed', clickedStop: true, title: 'Dup Task' };
  };
  const fastOk = await driverFast.stopConversation({ convId: 'conv-stop' });
  assert.deepEqual(fastOk, { ok: true, stopped: true, clickedStop: true });
  assert.equal(fastReads.length, 2);
  assert.equal(fastReads[1].pid, 101);
  assert.equal(fastReads[1].windowId, 202);

  // 3) Secondary confirm path: verifyPostStop checks confirmedWin (pid: 707, windowId: 808)
  const reconfirmReads = [];
  const driverReconfirm = makeDriver({
    readSelectedConversation: async args => {
      reconfirmReads.push(args);
      if (reconfirmReads.length === 1) return { ok: true, convId: 'conv-other', windowId: 202 };
      if (reconfirmReads.length === 2) return { ok: true, convId: 'conv-stop', windowId: 808, windowTitle: 'Gemini — Dup Task' };
      return { ok: true, convId: 'conv-stop', windowId: 808 };
    }
  });
  let reconfirmExecs = 0;
  driverReconfirm._execScriptUnlocked = async (_js, opts) => {
    reconfirmExecs += 1;
    if (reconfirmExecs === 1) {
      opts.onWindowUsed?.({ pid: 707, windowId: 808 });
      return { ok: false, code: 'selection-unconfirmed', clicked: true, title: 'Dup Task' };
    }
    assert.deepEqual(opts.pinnedWindow, { pid: 707, windowId: 808 });
    return { ok: false, code: 'stop-selection-unconfirmed', clickedStop: true, title: 'Dup Task' };
  };
  const reconfirmOk = await driverReconfirm.stopConversation({ convId: 'conv-stop' });
  assert.deepEqual(reconfirmOk, { ok: true, stopped: true, clickedStop: true });
  assert.equal(reconfirmReads.length, 3);
  assert.equal(reconfirmReads[2].pid, 707);
  assert.equal(reconfirmReads[2].windowId, 808);
});

test('H8a-1: replyToConversation enforces ensureIpPreflight; inspectConversation wraps parseConversationState without preflight', async () => {
  const order = [];
  const driver = makeDriver({
    checkPreflight: async () => {
      order.push('preflight');
      return { ok: true, launcherAppPath: '/tmp/Custom Gemini.app', tz: 'America/Los_Angeles', checkedAt: Date.now() };
    }
  });
  driver._execScriptUnlocked = async (js, opts) => {
    order.push(`exec:${opts.submitsPrompt ? 'reply' : 'inspect'}`);
    if (opts.submitsPrompt) {
      assert.match(js, /focusConversation\("conv-r", 6000\)/);
      return { ok: true, submitted: true };
    }
    for (const label of RETRY_LABELS) {
      assert.ok(js.includes(JSON.stringify(label)), `Expected inspect script to query retry label ${label}`);
    }
    return {
      ok: true,
      md: '- [12] AXButton (重试)'
    };
  };

  const replyRes = await driver.replyToConversation({ convId: 'conv-r', text: 'ping' });
  assert.deepEqual(replyRes, { ok: true, submitted: true });
  assert.deepEqual(order, ['preflight', 'exec:reply']);

  // Reset preflight cache to verify inspectConversation does NOT invoke preflight
  driver.lastPreflight = null;
  const inspRes = await driver.inspectConversation({ convId: 'conv-i' });
  assert.equal(inspRes.ok, true);
  assert.equal(inspRes.parsed.tryAgainButton, 12);
  assert.equal(inspRes.parsed.failed, true);
  assert.equal(inspRes.parsed.running, false);
  assert.deepEqual(order, ['preflight', 'exec:reply', 'exec:inspect']);
});

test('H8a-2: NON_MAIN_TITLES excludes Chinese and English system windows in findMainWindow', async () => {
  for (const title of ['Usage limits', 'Settings', 'Preferences', '用量限制', '使用限制', '设置', '偏好设置']) {
    assert.equal(NON_MAIN_TITLES.has(title), true, `Expected NON_MAIN_TITLES to include ${title}`);
  }

  const probedWindowIds = [];
  const driver = makeDriver();
  driver.cachedWindow = null;
  driver.callCua = async (tool, args) => {
    if (tool === 'list_windows') {
      return {
        windows: [
          { pid: 10, window_id: 1, layer: 0, app_name: 'Gemini', title: '用量限制', is_on_screen: true, bounds: { width: 800, height: 600 } },
          { pid: 10, window_id: 2, layer: 0, app_name: 'Gemini', title: '使用限制', is_on_screen: true, bounds: { width: 800, height: 600 } },
          { pid: 10, window_id: 3, layer: 0, app_name: 'Gemini', title: '设置', is_on_screen: true, bounds: { width: 800, height: 600 } },
          { pid: 10, window_id: 4, layer: 0, app_name: 'Gemini', title: '偏好设置', is_on_screen: true, bounds: { width: 800, height: 600 } },
          { pid: 10, window_id: 5, layer: 0, app_name: 'Gemini', title: 'Usage limits', is_on_screen: true, bounds: { width: 800, height: 600 } },
          { pid: 10, window_id: 99, layer: 0, app_name: 'Gemini', title: 'Gemini — 新对话', is_on_screen: true, bounds: { width: 1000, height: 700 } }
        ]
      };
    }
    if (tool === 'get_window_state') {
      probedWindowIds.push(args.window_id);
      return {
        tree_markdown: '- [1] AXButton (新建对话)\n- [2] AXTextArea (输入消息)'
      };
    }
    throw new Error(`Unexpected cua tool: ${tool}`);
  };

  const win = await driver.findMainWindow({ launchIfMissing: false, autoLaunch: false });
  assert.deepEqual(probedWindowIds, [99]);
  assert.deepEqual(win, { pid: 10, windowId: 99, launched: false });
});

test('H8a-2 P1-1: sendButton never clicks approval button and replyInput never picks history textarea', async () => {
  let replyScript = '';
  const driver = makeDriver({
    readSelectedConversation: async () => ({
      ok: true,
      convId: 'conv-safe',
      windowId: 202,
      windowTitle: 'Gemini — Safe Task'
    })
  });
  driver._execScriptUnlocked = async js => {
    replyScript = js;
    return { ok: true, submitted: true };
  };
  await driver.replyToConversation({ convId: 'conv-safe', text: '继续执行' });

  // Case A: approval button "提交审批 [id=permission.approve]" + history textarea + real send button
  const setValueCalls = [];
  const clickCalls = [];
  const treeWithRealSend = [
    '- AXWindow "Gemini — Safe Task"',
    '- [1] AXTextArea (回复历史)',
    '- [2] AXTextArea (输入回复)',
    '- [3] AXButton (提交审批) [id=permission.approve]',
    '- [4] AXButton (允许) [id=allow_button]',
    '- [5] AXButton (发送消息)'
  ].join('\n');
  const resA = await runGeneratedScript(replyScript, {
    app: {
      getState: async () => ({ tree_markdown: treeWithRealSend }),
      setValue: async (idx, val) => {
        setValueCalls.push({ idx, val });
        return { ok: true };
      },
      click: async idx => {
        clickCalls.push(idx);
        return { ok: true };
      }
    },
    cua: { sleep: async () => {} }
  });
  assert.deepEqual(resA, { ok: true, submitted: true });
  assert.deepEqual(setValueCalls, [{ idx: 2, val: '继续执行' }]);
  assert.deepEqual(clickCalls, [5]);

  // Case B: ONLY approval button exists (no real send button) -> must NOT click approval button
  const clickCallsB = [];
  const treeOnlyApproval = [
    '- AXWindow "Gemini — Safe Task"',
    '- [2] AXTextArea (回复)',
    '- [3] AXButton (提交审批) [id=permission.approve]',
    '- [4] AXButton (发送并允许) [id=send_button]'
  ].join('\n');
  const origNow = Date.now;
  let fakeNow = 0;
  Date.now = () => {
    fakeNow += 2000;
    return fakeNow;
  };
  try {
    const resB = await runGeneratedScript(replyScript, {
      app: {
        getState: async () => ({ tree_markdown: treeOnlyApproval }),
        setValue: async () => ({ ok: true }),
        click: async idx => {
          clickCallsB.push(idx);
          return { ok: true };
        }
      },
      cua: { sleep: async () => {} }
    });
    assert.equal(resB.ok, false);
    assert.equal(resB.code, 'no-send-button');
    assert.deepEqual(clickCallsB, []);
  } finally {
    Date.now = origNow;
  }
});

test('H8a-2 P1-2/P1-3/P1-4: prose & sidebar text never falsely trigger failed, auth, ready, stopControl, or skip newChat', async () => {
  // Valid Chinese controls still work
  assert.equal(isMainWindowReady('- [1] AXButton (新建对话)\n- [2] AXTextArea (输入消息)'), true);
  assert.equal(isMainWindowReady('- [1] AXButton (新对话)\n- [2] AXButton (任务) [id=chat-input-mode-assign]'), true);
  assert.equal(isMainWindowReady('- [1] AXButton (New chat)\n- [2] AXTextArea (Ask Gemini)'), true);
  assert.equal(detectAuthScreen('- [1] AXButton (登录)'), true);
  assert.equal(detectAuthScreen('- [1] AXButton (使用 Google 账号登录)'), true);
  assert.equal(detectAuthScreen('- [1] AXHeading (选择账号)'), true);
  assert.equal(parseConversationState('- [4] AXButton (停止回答)').running, true);
  assert.equal(parseConversationState('- [5] AXButton (停止生成)').running, true);
  const retryCn = parseConversationState('- [9] AXButton (再试一次)');
  assert.equal(retryCn.tryAgainButton, 9);
  assert.equal(retryCn.failed, true);

  // Prose & sidebar traps must NOT falsely trigger
  const adversarialTree = [
    '- [1] AXStaticText (如果运行时发生错误，请记录日志并重试)',
    '- [2] AXStaticText (步骤：选择账号后点击 AXButton (停止回答) 或 AXButton (新对话))',
    '- [3] AXStaticText (出错了不要慌，检查日志即可)',
    '- [21] AXButton (重试策略设计) [id=sidebar.conversation.c1]',
    '- [22] AXButton (停止回答) [id=sidebar.conversation.c2]',
    '- [23] AXButton (重试) [id=sidebar.conversation.c3]',
    '- [24] AXRow (停止生成)'
  ].join('\n');

  assert.equal(STOP_CONTROL.test(adversarialTree), false);
  assert.equal(isMainWindowReady(adversarialTree), false);
  assert.equal(detectAuthScreen(adversarialTree), false);

  const parsed = parseConversationState(adversarialTree);
  assert.equal(parsed.running, false);
  assert.equal(parsed.tryAgainButton, null);
  assert.equal(parsed.failed, false);

  // Auth screen detection must also be false when a chat input area is present
  assert.equal(
    detectAuthScreen('- [1] AXTextArea (输入消息)\n- [2] AXHeading (选择账号)\n- [3] AXButton (登录)'),
    false
  );

  // P1-2: dispatchNewTask must NOT skip clicking New chat just because window title is "Gemini — 新对话"
  let dispatchScript = '';
  const driver = makeDriver();
  driver._execScriptUnlocked = async js => {
    dispatchScript = js;
    return { ok: true, submitted: true };
  };
  await driver.dispatchNewTask({ text: 'hello' });
  assert.match(dispatchScript, /const newChat = state => isNewChatTitle\(topTitle\(state\)\);/);
  assert.doesNotMatch(dispatchScript, /发送\|提交/);
});

test('Gemini connector permission prompt is identified without offering persistent approval as an action',()=>{
  const request='- [1] AXStaticText (要允许 Gemini 使用“fs write”吗？)';
  const card=parseConversationState([request,'- [2] AXButton (允许一次)','- [3] AXButton (始终允许)'].join('\n'));
  assert.equal(card.action,'fs write');
  assert.equal(card.allowButton,2);
  assert.equal(card.popupCount,1);
  const previous=parseConversationState([request,'- [2] AXButton (允许一次) [disabled]','- [3] AXButton (始终允许) [disabled, selected]'].join('\n'));
  assert.equal(previous.popupCount,0);
  assert.equal(previous.action,null);
  const permanent=parseConversationState('- [1] AXStaticText (Allow Gemini to use “fs write”?)\n- [3] AXButton (Always allow)');
  assert.equal(permanent.allowButton,null);
  assert.equal(permanent.action,'fs write');
});

test('same-name Gemini tasks use the exact task heading and a fresh composer snapshot', async t => {
  let time = 0;
  t.mock.method(Date, 'now', () => time);
  const driver = makeDriver();
  const heading = '- [12] AXHeading ([GD:abc123-a421fd] 请立即用 @mac-agent-host 读取任务书 /tmp/gemini/s-abc123/turn-1-a421fd/TASK.md，严格按要求执行。)';
  const top = '- AXWindow "Gemini — 同名任务"';
  const rows = ['- [8] AXButton (同名任务) [id=sidebar.conversation.target]', '- [9] AXButton (同名任务) [id=sidebar.conversation.other]'];
  async function drive(first, second = first, explicit = false) {
    const actions = [];
    let reads = 0, topReads = 0;
    driver._execScriptUnlocked = async script => runGeneratedScript(script, {app: {
      async getState({query}) {
        if (query === 'abc123') return {tree_markdown: ++reads === 1 ? first : second};
        if (query === 'AXButton') return {tree_markdown: rows.join('\n').replace('other]', explicit && actions.length === 0 ? 'other selected]' : 'other]')};
        if (actions[0] === 8) return {tree_markdown:top};
        return {tree_markdown: [top, '- [' + (++topReads === 1 ? 2 : 22) + '] AXTextArea (输入回复)', '- [5] AXButton (发送消息)'].join('\n')};
      },
      async click(i) { actions.push(i); },
      async setValue(i) { actions.push(i); }
    },cua:{sleep:async ms=>{time+=ms;}}});
    const result = await driver.replyToConversation({convId:'target', shortTag:'abc123', taskRoot:'/tmp/gemini/s-abc123', text:'next'});
    return {result,actions};
  }
  const ok = await drive(heading);
  assert.equal(ok.result.submitted, true);
  assert.deepEqual(ok.actions,[22,5]);
  const drift = await drive(heading,'');
  assert.equal(drift.result.code,'selection-drifted');
  assert.deepEqual(drift.actions,[]);
  for (const bad of [heading.replace('s-abc123','wrong-abc123'), heading.replace('AXHeading','AXStaticText'), heading.replace('GD:abc123-', 'GD:abc1234-')]) {
    const refused = await drive(bad);
    assert.deepEqual(refused.actions,[8]);
    assert.equal(refused.result.ok,false);
  }
  assert.deepEqual((await drive(heading, '', true)).actions,[8]);
});
