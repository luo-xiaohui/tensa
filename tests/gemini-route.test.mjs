import test from 'node:test';
import assert from 'node:assert/strict';
import { CuaGeminiDriver, isTaskBoundTextReply } from '../src/backends/gemini-desktop/cua-driver.mjs';

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const TASK_ROOT = '/tmp/gemini/s-abc123';
const TAG = 'abc123';
const WIN = { pid: 101, windowId: 202 };

const heading = root =>
  `- [12] AXHeading ([GD:${TAG}] 请立即读取任务书 ${root}/turn-2-a421fd/TASK.md，严格按要求执行。)`;

const phaseOf = script => /\/\/ gd-reply-phase: (\w+)/.exec(script)?.[1] || 'legacy';

/**
 * Fake Gemini window + cua runtime. Generated run_script bodies are executed for real against it,
 * so _execScriptUnlocked's retry / submission-unknown logic is exercised unchanged.
 */
function makeWorld(opts = {}) {
  const world = {
    selected: 'other',
    markerReads: [],
    sidebarReads: 0,
    convs: {
      target: { title: '修复登录页', heading: heading(TASK_ROOT) },
      other: { title: '别的任务', heading: heading('/tmp/gemini/s-zzz999') }
    },
    clickMode: opts.clickMode || 'ok', // ok | throw-after-select | throw-no-effect
    failReadsAfterClick: opts.failReadsAfterClick || 0,
    failSendClick: Boolean(opts.failSendClick),
    draftText: opts.draftText || '',
    draftMode: opts.draftMode || '', // '' | 'inline' | 'elements'
    previewAttachment: Boolean(opts.previewAttachment),
    hideNewChatButton: Boolean(opts.hideNewChatButton),
    closedWindows: new Set(),
    events: [],
    runs: [],
    afterRun: opts.afterRun || null
  };
  const sidebar = () => [
    `- [8] AXButton (${world.convs.target.title}) [id=sidebar.conversation.target${opts.showSelection && world.selected === "target" ? ", selected" : ""}]`,
    `- [9] AXButton (${world.convs.other.title}) [id=sidebar.conversation.other]`
  ].join('\n');
  const top = () => [
    `- [0] AXWindow "Gemini — ${world.oldTitle || world.convs[world.selected].title}"`,
    '  - [1] AXButton (Toggle sidebar) id=sidebar_toggle',
    ...(world.hideNewChatButton ? [] : ['  - [2] AXButton (New chat)']),
    world.draftMode === 'inline' && world.draftText
      ? `  - [22] AXTextArea = ${JSON.stringify(world.draftText)} (输入回复)`
      : '  - [22] AXTextArea (输入回复)',
    ...(world.previewAttachment ? ['  - [23] AXButton (Preview attachment)'] : []),
    '  - [5] AXButton (发送消息)',
    ...(world.running ? ['  - [7] AXButton (Stop) id=stop_button'] : [])
  ].join('\n');
  const topState = args => ({
    tree_markdown: top(),
    ...(args?.tree_format === 'both' && world.draftMode === 'elements'
      ? { elements: [{ element_index: 22, role: 'AXTextArea', value: world.draftText }] }
      : {})
  });
  const makeApp = phase => ({
    async getState(args) {
      if (world.failReadsAfterClick > 0 && world.events.some(e => e.type === 'sidebar-click')) {
        world.failReadsAfterClick -= 1;
        throw new Error('AX getState failed: AXError -25200');
      }
      if (args.query === 'AXButton') {
        world.sidebarReads++;
        const tree_markdown = opts.hideTargetAfterMarker && world.markerReads.length ? '' : sidebar();
        opts.afterSidebar?.(world);
        return { tree_markdown };
      }
      if (args.query === TAG) world.markerReads.push([phase, world.selected]);
      if (args.query === TAG) return { tree_markdown: world.convs[world.selected].heading };
      return topState(args);
    },
    async click(index) {
      if (index === 8 || index === 9) {
        world.events.push({ type: 'sidebar-click', phase, index });
        if (world.clickMode !== 'throw-no-effect') world.selected = index === 8 ? 'target' : 'other';
        if (world.clickMode !== 'ok') throw new Error('cua click returned -25200');
        return { ok: true };
      }
      if (index === 2) {
        world.events.push({ type: 'new-chat-click', phase, index });
        return { ok: true };
      }
      world.events.push({ type: 'send-click', phase, index });
      if (world.failSendClick) throw new Error('cua click returned -25200');
      return { ok: true };
    },
    async setValue(index, text) {
      world.events.push({ type: 'set-value', phase, index, text });
      return { ok: true };
    },
    async hotkey(keys) { world.events.push({ type: 'hotkey', phase, keys }); return { ok: true }; }
  });
  const driver = new CuaGeminiDriver({
    autoLaunch: false,
    sleep: async () => {},
    checkPreflight: async () => ({ ok: true, launcherAppPath: '/tmp/Custom Gemini.app', tz: 'UTC', checkedAt: Date.now() }),
    readSelectedConversation: async () => null
  });
  driver.cursorDisabled = true;
  driver.cachedWindow = { ...WIN };
  driver.callCua = async (tool, args) => {
    if (tool === 'list_windows') {
      return { windows: [{ pid: WIN.pid, window_id: WIN.windowId, layer: 0, app_name: 'Gemini', title: 'Gemini', is_on_screen: true, bounds: { width: 1200, height: 800 } }] };
    }
    if (tool === 'get_window_state') return topState(args);
    if (tool !== 'run_script') throw new Error(`unexpected tool ${tool}`);
    const phase = phaseOf(args.script);
    const run = { phase, target: null };
    world.runs.push(run);
    let elapsed = 0;
    const cua = {
      async getApp(target) {
        run.target = { pid: target.pid, windowId: target.windowId };
        if (world.closedWindows.has(target.windowId)) return { error: 'window not found' };
        return makeApp(phase);
      },
      sleep: async ms => { elapsed += ms; },
      call: async () => ({ ok: true })
    };
    try {
      const value = await new AsyncFunction('cua', 'Date', args.script)(cua, {now: () => elapsed});
      world.afterRun?.(run, value, world);
      return { value };
    } catch (err) {
      const op = /click/.test(err.message) ? 'click' : 'get_window_state';
      throw Object.assign(new Error(`cua run_script failed: ${op} AX -25200`), { code: 'cua-script-failed' });
    }
  };
  return { driver, world };
}

const reply = (driver, extra = {}) =>
  driver.replyToConversation({ convId: 'target', shortTag: TAG, taskRoot: TASK_ROOT, text: '继续', ...extra });

const writes = world => world.events.filter(e => e.type === 'set-value' || e.type === 'send-click');

test('task-bound text reply locates and sends in two scripts inside one GUI lock', async () => {
  const { driver, world } = makeWorld();
  let locks = 0;
  const withGuiLock = driver.withGuiLock.bind(driver);
  driver.withGuiLock = fn => { locks += 1; return withGuiLock(fn); };

  const res = await reply(driver);

  assert.equal(res.ok, true);
  assert.equal(res.submitted, true);
  assert.equal(locks, 1);
  assert.deepEqual(world.runs.map(r => r.phase), ['locate', 'send']);
  assert.deepEqual(world.runs[1].target, world.runs[0].target, 'send must stay on the located window');
  assert.deepEqual(world.events.filter(e => e.phase === 'locate').map(e => e.type), ['sidebar-click']);
  assert.deepEqual(writes(world).map(e => [e.type, e.phase, e.index]), [['set-value', 'send', 22], ['send-click', 'send', 5]]);
  assert.equal(world.events.find(e => e.type === 'set-value').text, '继续');
});

test('AX -25200 during conversation selection is verified and recovered, not reported as unknown submission', async () => {
  // The click switches the conversation but reports -25200; the retried locate also fails on a transient read.
  const { driver, world } = makeWorld({ clickMode: 'throw-after-select', failReadsAfterClick: 2 });
  const res = await reply(driver);

  assert.equal(res.ok, true);
  assert.equal(res.submitted, true);
  assert.deepEqual(world.runs.map(r => r.phase), ['locate', 'locate', 'verify', 'send']);
  assert.equal(world.events.filter(e => e.type === 'set-value').length, 1);
  assert.equal(world.events.filter(e => e.type === 'send-click').length, 1);
  assert.ok(writes(world).every(e => e.phase === 'send'));
});

test('selection failure that cannot be verified is a plain failure with nothing written', async () => {
  const { driver, world } = makeWorld({ clickMode: 'throw-no-effect' });
  await assert.rejects(reply(driver), err => {
    assert.equal(err.code, 'cua-script-failed');
    assert.notEqual(err.submissionUnconfirmed, true, 'selection-phase failure must not look like a possible submission');
    return true;
  });
  assert.deepEqual(world.runs.map(r => r.phase), ['locate', 'locate', 'verify']);
  assert.deepEqual(writes(world), []);
  assert.equal(world.selected, 'other');
});

test('exception during send is submission-unknown and is never replayed', async () => {
  const { driver, world } = makeWorld({ failSendClick: true });
  await assert.rejects(reply(driver), err => {
    assert.equal(err.submissionUnconfirmed, true);
    return true;
  });
  assert.deepEqual(world.runs.map(r => r.phase), ['locate', 'send']);
  assert.equal(world.events.filter(e => e.type === 'set-value').length, 1);
  assert.equal(world.events.filter(e => e.type === 'send-click').length, 1);
});

test('send re-confirms conversation, task marker, task path and window before writing', async () => {
  const drifts = {
    conversation: world => { world.selected = 'other'; },
    marker: world => { world.convs.target.heading = world.convs.target.heading.replace(`GD:${TAG}`, 'GD:abc1234'); },
    path: world => { world.convs.target.heading = heading('/tmp/gemini/s-other'); },
    window: world => { world.closedWindows.add(WIN.windowId); }
  };
  for (const [name, drift] of Object.entries(drifts)) {
    const { driver, world } = makeWorld({
      afterRun: (run, value, w) => { if (run.phase === 'locate' && value?.ok) drift(w); }
    });
    const res = await reply(driver);
    assert.equal(res.ok, false, name);
    assert.equal(res.code, 'conversation-not-found', name);
    assert.deepEqual(world.runs.map(r => r.phase), ['locate', 'send'], name);
    assert.deepEqual(writes(world), [], `${name}: nothing may be written`);
  }
});

test('locate refuses a conversation without this task marker and path, without writing', async () => {
  for (const [start, code, clicks] of [['other', 'conversation-not-found', 1], ['target', 'task-marker-unconfirmed', 0]]) {
    const { driver, world } = makeWorld();
    world.selected = start;
    world.convs.target.heading = heading('/tmp/gemini/s-other');
    const res = await reply(driver);
    assert.equal(res.ok, false, start);
    assert.equal(res.code, code, start);
    assert.deepEqual(world.runs.map(r => r.phase), ['locate'], start);
    assert.equal(world.events.filter(e => e.type === 'sidebar-click').length, clicks, start);
    assert.deepEqual(writes(world), [], start);
  }
});

test('busy conversation is reported before anything is written', async () => {
  const { driver, world } = makeWorld();
  world.running = true;
  const res = await reply(driver);
  assert.equal(res.code, 'conversation-busy');
  assert.deepEqual(world.runs.map(r => r.phase), ['locate', 'send']);
  assert.deepEqual(writes(world), []);
});

test('only real taskRoot + shortTag text replies take the split route', async () => {
  assert.equal(isTaskBoundTextReply({ taskRoot: TASK_ROOT, shortTag: TAG }), true);
  for (const args of [
    { taskRoot: '', shortTag: TAG },
    { taskRoot: TASK_ROOT, shortTag: '' },
    { taskRoot: TASK_ROOT, shortTag: '   ' },
    { taskRoot: 'relative/path', shortTag: TAG },
    { taskRoot: '/', shortTag: TAG },
    { taskRoot: `${TASK_ROOT}\n`, shortTag: TAG }
  ]) assert.equal(isTaskBoundTextReply(args), false, JSON.stringify(args));

  const legacyCases = [
    { shortTag: TAG },
    { taskRoot: TASK_ROOT },
    { taskRoot: TASK_ROOT, shortTag: TAG, keepFolder: '/Users/x/Pictures/shots' }
  ];
  for (const extra of legacyCases) {
    const driver = new CuaGeminiDriver({
      autoLaunch: false,
      checkPreflight: async () => ({ ok: true, checkedAt: Date.now() }),
      readSelectedConversation: async () => null
    });
    driver.cursorDisabled = true;
    driver.cachedWindow = { ...WIN };
    const calls = [];
    driver._execScriptUnlocked = async (js, opts) => { calls.push({ phase: phaseOf(js), opts }); return { ok: true, submitted: true }; };
    await driver.replyToConversation({ convId: 'target', text: 'hi', shortTag: '', taskRoot: '', ...extra });
    assert.deepEqual(calls.map(c => c.phase), ['legacy'], JSON.stringify(extra));
    assert.equal(calls[0].opts.submitsPrompt, true);
  }

  for (const extra of [{ images: [{ relPath: 'a.png' }] }, { visionFolder: '/Users/x/Pictures' }, { priorFolder: '/Users/x/Old' }]) {
    const driver = new CuaGeminiDriver({ autoLaunch: false });
    let attachRoute = 0;
    driver._replyWithImages = async () => { attachRoute += 1; return { ok: true, submitted: true }; };
    driver._replyTaskTextUnlocked = async () => assert.fail('attachment flow must not use the split text route');
    await driver.replyToConversation({ convId: 'target', text: 'hi', shortTag: TAG, taskRoot: TASK_ROOT, ...extra });
    assert.equal(attachRoute, 1, JSON.stringify(extra));
  }
});

test('unrelated conversation skips the heading scan but locate and send both check the target', async () => {
  for (const selected of ['other', 'target']) {
    const { world, driver } = makeWorld();
    world.selected = selected;
    assert.equal((await reply(driver)).submitted, true);
    assert.equal(world.sidebarReads, 1);
    assert.ok(world.markerReads.every(([, id]) => id === 'target'));
    assert.deepEqual([...new Set(world.markerReads.map(([phase]) => phase))], ['locate', 'send']);
  }
});

test('duplicate title and mismatched heading cannot click a stale sidebar index', async () => {
  const { world, driver } = makeWorld({ hideTargetAfterMarker: true });
  world.convs.other.title = world.convs.target.title;
  const result = await reply(driver);
  assert.equal(result.ok, false);
  assert.equal(world.sidebarReads, 2);
  assert.deepEqual(world.events, []);
});

for (const drift of [false,true]) {
  test('selected sidebar row with a stale window title is rechecked without another click, drift=' + drift, async () => {
    const {driver,world} = makeWorld({
      showSelection:true,
      afterSidebar(w) { w.oldTitle = ''; if (drift) w.selected = 'other'; }
    });
    world.selected = 'target';
    world.oldTitle = 'Previous title';
    if (!drift) world.convs.other.title = world.convs.target.title;
    const res = await reply(driver);
    assert.equal(world.events.filter(ev => ev.type === 'sidebar-click').length,0);
    if (drift) {
      assert.equal(res.ok,false);
      assert.equal(writes(world).length,0);
    } else {
      assert.equal(res.submitted,true);
      assert.deepEqual([...new Set(world.markerReads.map(([p])=>p))],['locate','send']);
    }
  });
}
const DIRTY_COMPOSER_CASES = [
  ['AXTextArea inline 草稿', { draftMode: 'inline', draftText: '用户正在写的草稿' }],
  ['elements value 草稿', { draftMode: 'elements', draftText: '用户正在写的草稿' }],
  ['可见 Preview attachment 按钮', { previewAttachment: true }]
];

test('当前窗口有用户草稿或附件时，禁止为跨会话巡检点击切走或改动当前内容', async () => {
  for (const [name, opts] of DIRTY_COMPOSER_CASES) {
    const { driver, world } = makeWorld(opts);
    const res = await driver.inspectConversation({ convId: 'target', shortTag: TAG, taskRoot: TASK_ROOT });
    assert.equal(res.ok, false, name);
    assert.equal(world.selected, 'other', name);
    assert.deepEqual(world.events, [], `${name}: 跨会话巡检不得点击切走、改写输入框或发快捷键`);
  }
});

test('当前窗口有用户草稿或附件时，禁止为跨会话续聊点击切走或改动当前内容', async () => {
  for (const [name, opts] of DIRTY_COMPOSER_CASES) {
    for (const [route, run] of [
      ['task-bound', d => reply(d)],
      ['legacy', d => d.replyToConversation({ convId: 'target', text: '继续' })]
    ]) {
      const label = `${name} [${route}]`;
      const { driver, world } = makeWorld(opts);
      const res = await run(driver);
      assert.equal(res.ok, false, label);
      assert.equal(world.selected, 'other', label);
      assert.deepEqual(world.events, [], `${label}: 跨会话续聊不得点击切走、改写输入框或发快捷键`);
    }
  }
});

test('当前窗口有用户草稿或附件时，禁止为派发新任务切走、改动当前内容或触发 Cmd+Shift+O', async () => {
  for (const [name, opts] of DIRTY_COMPOSER_CASES) {
    for (const hideNewChatButton of [false, true]) {
      const label = `${name} [hideNewChatButton=${hideNewChatButton}]`;
      const { driver, world } = makeWorld({ ...opts, hideNewChatButton });
      await assert.rejects(
        () => driver.dispatchNewTask({ text: '新派发任务', shortTag: 'new123' }),
        `${label}: 有草稿或附件时派发新任务必须拒绝`
      );
      assert.equal(world.selected, 'other', label);
      assert.deepEqual(world.events, [], `${label}: 不得点击 New chat、触发 Cmd+Shift+O 或改动输入框`);
    }
  }
});

test('同会话存在用户草稿或附件时，允许普通只读巡检但禁止续聊改动当前内容', async () => {
  for (const [name, opts] of DIRTY_COMPOSER_CASES) {
    const { driver, world } = makeWorld(opts);
    world.selected = 'target';
    const insp = await driver.inspectConversation({ convId: 'target', shortTag: TAG, taskRoot: TASK_ROOT });
    assert.equal(insp.ok, true, `${name}: 同会话普通只读巡检应允许通过`);
    assert.ok(insp.parsed, name);
    assert.equal(world.selected, 'target', name);
    assert.deepEqual(world.events, [], `${name}: 同会话只读巡检不得触发任何 UI 操作`);

    const rep = await reply(driver);
    assert.equal(rep.ok, false, `${name}: 同会话续聊不得覆盖或混发草稿/附件`);
    assert.equal(world.selected, 'target', name);
    assert.deepEqual(world.events, [], `${name}: 同会话续聊不得改写输入框、点击或发快捷键`);
  }
});
