import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CuaGeminiDriver,
  detectConnectorDetailsPage,
  isMainWindowReady,
  isStageThumbnailWindow,
  isStrictMainWindow
} from '../src/backends/gemini-desktop/cua-driver.mjs';

const READ_ONLY_TOOLS = new Set(['list_windows', 'get_window_state']);

const MAIN_MD = [
  '- [0] AXWindow "Gemini — 修复登录页"',
  '  - [1] AXButton (Toggle sidebar) id=sidebar_toggle',
  '  - [2] AXButton (New chat)',
  '  - [3] AXTextArea (What’s next?, value: 草稿不能动)',
  '  - [4] AXButton (Gemini 3 Pro, Choose model) id=tab_stop_model_selector'
].join('\n');

const CONNECTOR_MD = [
  '- [0] AXWindow "Gemini — Connectors"',
  '  - [1] AXButton (Toggle sidebar) id=sidebar_toggle',
  '  - [2] AXButton (New chat)',
  '  - [3] AXButton (Connectors) id=tab_stop_back_header_Connectors',
  '  - [4] AXStaticText "GitHub"',
  '  - [5] AXButton (Disconnect) id=CustomizeAppDetails.DisconnectButton'
].join('\n');

// Only the markers seen in the field: New chat, the Disconnect button and the back header.
const CONNECTOR_MINIMAL_MD = [
  '- [2] AXButton (New chat)',
  '- [5] AXButton (Disconnect) id=CustomizeAppDetails.DisconnectButton',
  '- [3] AXButton (Connectors) id=tab_stop_back_header_Connectors'
].join('\n');

// A floating/quick window: has a composer and even a New chat button, but no main shell.
const FLOATING_MD = [
  '- [0] AXWindow ""',
  '  - [1] AXButton (New chat)',
  '  - [2] AXTextArea (Ask Gemini)'
].join('\n');

const win = (window_id, width, height, title = '', extra = {}) => ({
  pid: 10, window_id, layer: 0, app_name: 'Gemini', title, is_on_screen: true, bounds: { width, height }, ...extra
});

function makeDriver({ windows, trees, failFirstRead = new Set() }) {
  const driver = new CuaGeminiDriver({ autoLaunch: true });
  const calls = [];
  const reads = new Map();
  driver.callCua = async (tool, args) => {
    calls.push({ tool, args });
    if (!READ_ONLY_TOOLS.has(tool)) assert.fail(`findMainWindow must stay read-only, got ${tool}`);
    if (tool === 'list_windows') return { windows };
    const n = (reads.get(args.window_id) || 0) + 1;
    reads.set(args.window_id, n);
    if (failFirstRead.has(args.window_id) && n === 1) throw new Error('AX read timed out');
    if (!Object.hasOwn(trees, args.window_id)) throw new Error(`unexpected window ${args.window_id}`);
    return { tree_markdown: trees[args.window_id] };
  };
  const forbid = name => () => assert.fail(`${name} must not run`);
  driver.ensureIpPreflight = forbid('ensureIpPreflight');
  driver._findGeminiAppPidsAsync = forbid('_findGeminiAppPidsAsync');
  driver._launchAndTrackPluginPid = forbid('_launchAndTrackPluginPid');
  driver._confirmPersistentDeadlockAsync = forbid('_confirmPersistentDeadlockAsync');
  return { driver, calls, reads };
}

test('classifiers: strict main UI, connector details page, stage thumbnails', () => {
  assert.equal(isStrictMainWindow(MAIN_MD), true);
  assert.equal(isStrictMainWindow(FLOATING_MD), false);
  assert.equal(isStrictMainWindow(CONNECTOR_MD), false);
  // Each strict marker is required.
  for (const drop of ['id=sidebar_toggle', '(New chat)', 'AXTextArea', 'AXWindow "Gemini —']) {
    const md = MAIN_MD.split('\n').filter(line => !line.includes(drop))
      .join('\n').replace(/id=tab_stop_model_selector/, '');
    assert.equal(isStrictMainWindow(md), false, `missing ${drop} must fail`);
  }
  assert.equal(isStrictMainWindow(MAIN_MD.replace('修复登录页', 'Settings')), false);
  // Sidebar rows named "New chat" do not count as the shell button.
  assert.equal(isStrictMainWindow(MAIN_MD.replace('AXButton (New chat)', 'AXButton (New chat) id=sidebar.row')), false);

  assert.equal(detectConnectorDetailsPage(CONNECTOR_MD), true);
  assert.equal(detectConnectorDetailsPage(CONNECTOR_MINIMAL_MD), true);
  assert.equal(detectConnectorDetailsPage(MAIN_MD), false);
  assert.equal(detectConnectorDetailsPage(`${CONNECTOR_MD}\n- [9] AXTextArea (Ask Gemini)`), false);
  assert.equal(detectConnectorDetailsPage('- [5] AXButton (Disconnect) id=CustomizeAppDetails.DisconnectButton'), false);
  assert.equal(detectConnectorDetailsPage('- [2] AXButton (New chat)\n- [3] AXStaticText "id=CustomizeAppDetails mentioned in prose"'), false);
  assert.equal(isMainWindowReady(CONNECTOR_MD), false);

  assert.equal(isStageThumbnailWindow(win(1, 93, 120)), true);
  assert.equal(isStageThumbnailWindow(win(1, 40, 50)), true);
  assert.equal(isStageThumbnailWindow(win(1, 93, 120, 'Gemini — x')), false);
  assert.equal(isStageThumbnailWindow(win(1, 1000, 700)), false);
  assert.equal(isStageThumbnailWindow(win(1, 0, 0)), false);
});

test('93×120 untitled stage thumbnail with the full main UI is found read-only', async () => {
  const { driver, calls } = makeDriver({ windows: [win(7, 93, 120)], trees: { 7: MAIN_MD } });
  assert.deepEqual(await driver.findMainWindow({ launchIfMissing: true }), { pid: 10, windowId: 7, launched: false });
  assert.deepEqual(driver.cachedWindow, { pid: 10, windowId: 7 });
  assert.ok(calls.every(c => READ_ONLY_TOOLS.has(c.tool)));
  assert.ok(calls.filter(c => c.tool === 'get_window_state').every(c => c.args.include_screenshot === false));
});

test('thumbnail whose regular probe failed is re-read once by the fallback', async () => {
  const { driver, reads } = makeDriver({ windows: [win(7, 93, 120)], trees: { 7: MAIN_MD }, failFirstRead: new Set([7]) });
  assert.deepEqual(await driver.findMainWindow({ launchIfMissing: true }), { pid: 10, windowId: 7, launched: false });
  assert.equal(reads.get(7), 2);
});

test('thumbnail below the regular size floor is verified strictly by the fallback', async () => {
  const { driver, reads } = makeDriver({ windows: [win(8, 48, 56)], trees: { 8: MAIN_MD } });
  assert.deepEqual(await driver.findMainWindow(), { pid: 10, windowId: 8, launched: false });
  assert.equal(reads.get(8), 1);
});

test('fallback reuses a tree already read and never accepts floating or partial windows', async () => {
  const partial = MAIN_MD.replace(/\n.*id=sidebar_toggle/, '');
  const { driver, reads, calls } = makeDriver({
    windows: [win(20, 93, 120), win(21, 40, 40), win(22, 50, 50)],
    trees: { 20: partial, 21: FLOATING_MD, 22: partial }
  });
  assert.equal(await driver.findMainWindow(), null);
  assert.equal(driver.cachedWindow, null);
  assert.deepEqual([...reads.values()], [1, 1, 1]);
  assert.ok(calls.every(c => READ_ONLY_TOOLS.has(c.tool)));
});

test('titled or larger small windows are not treated as thumbnails', async () => {
  const { driver, reads } = makeDriver({
    windows: [win(30, 50, 50, 'Quick ask'), win(31, 300, 50)],
    trees: { 30: MAIN_MD, 31: MAIN_MD }
  });
  assert.equal(await driver.findMainWindow(), null);
  assert.equal(reads.size, 0);
});

for (const [label, windows] of [
  ['normal window', [win(40, 1200, 800, 'Gemini — Connectors')]],
  ['stage thumbnail', [win(41, 93, 120)]]
]) {
  test(`connector details page in a ${label} is a recoverable error, without launch or clicks`, async () => {
    const id = windows[0].window_id;
    const { driver, calls } = makeDriver({ windows, trees: { [id]: CONNECTOR_MD } });
    await assert.rejects(
      driver.findMainWindow({ launchIfMissing: true, autoLaunch: true }),
      err => {
        assert.equal(err.code, 'gemini-not-on-chat-page');
        assert.equal(err.recoverable, true);
        assert.match(err.message, /连接器详情页/);
        assert.match(err.message, /返回聊天/);
        return true;
      }
    );
    assert.equal(driver.cachedWindow, null);
    assert.ok(calls.every(c => READ_ONLY_TOOLS.has(c.tool)));
    assert.equal(calls.filter(c => c.tool === 'get_window_state').length, 1);
  });
}

test('minimal connector page (New chat + Disconnect + back header) is also recognised', async () => {
  const { driver } = makeDriver({ windows: [win(42, 93, 120)], trees: { 42: CONNECTOR_MINIMAL_MD } });
  await assert.rejects(driver.findMainWindow({ launchIfMissing: true }), { code: 'gemini-not-on-chat-page' });
});

test('a healthy window still wins over a connector page or thumbnail elsewhere', async () => {
  const { driver } = makeDriver({
    windows: [win(50, 1400, 900, 'Gemini — Connectors'), win(51, 93, 120), win(52, 1000, 700, 'Gemini — 新对话')],
    trees: { 50: CONNECTOR_MD, 51: CONNECTOR_MD, 52: MAIN_MD }
  });
  assert.deepEqual(await driver.findMainWindow({ launchIfMissing: true }), { pid: 10, windowId: 52, launched: false });

  const thumbs = makeDriver({
    windows: [win(60, 1400, 900, 'Gemini — Connectors'), win(61, 48, 56)],
    trees: { 60: CONNECTOR_MD, 61: MAIN_MD }
  });
  assert.deepEqual(await thumbs.driver.findMainWindow({ launchIfMissing: true }), { pid: 10, windowId: 61, launched: false });
});

test('sign-in screen keeps precedence and skips the thumbnail fallback', async () => {
  const { driver, reads } = makeDriver({
    windows: [win(70, 900, 700, 'Gemini'), win(71, 48, 56)],
    trees: { 70: '- [1] AXButton (Sign in with Google)', 71: MAIN_MD }
  });
  await assert.rejects(driver.findMainWindow({ launchIfMissing: true }), { code: 'gemini-auth-required' });
  assert.equal(reads.has(71), false);
});

test('no windows still returns null without launching when launch is not requested', async () => {
  const { driver } = makeDriver({ windows: [], trees: {} });
  assert.equal(await driver.findMainWindow({ launchIfMissing: false }), null);
});

test('connector page appearing while waiting after a launch fails fast as recoverable', async () => {
  let listed = 0;
  const driver = new CuaGeminiDriver({ autoLaunch: true, now: () => 0, sleep: async () => {} });
  driver.ensureIpPreflight = async () => ({ ok: true, launcherAppPath: '/x/Custom Gemini.app', tz: 'UTC' });
  driver._findGeminiAppPidsAsync = async () => [];
  driver._confirmPersistentDeadlockAsync = async () => false;
  driver._launchAndTrackPluginPid = async () => ({ beforeSet: new Set(), tracked: new Set() });
  driver.callCua = async tool => {
    if (tool === 'list_windows') return { windows: listed++ ? [win(80, 1200, 800, 'Gemini — Connectors')] : [] };
    assert.equal(tool, 'get_window_state');
    return { tree_markdown: CONNECTOR_MD };
  };
  await assert.rejects(driver.findMainWindow({ launchIfMissing: true }), { code: 'gemini-not-on-chat-page' });
});

test('cached window switched to connector details never triggers a new chat or typing', async () => {
  const driver = new CuaGeminiDriver();
  driver.ensureIpPreflight = async () => {};
  driver.withGuiLock = run => run();
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  driver._execScriptUnlocked = script => new AsyncFunction('app','cua','__gdJustLaunched',script)(
    {getState:async()=>({tree_markdown:CONNECTOR_MD})}, {}, false);
  await assert.rejects(driver.dispatchNewTask({text:'test'}), {code:'gemini-not-on-chat-page'});
});
