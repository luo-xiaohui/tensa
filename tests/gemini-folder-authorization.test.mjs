import { settingsPage } from '../src/ui/shared/settings-index.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAuthorizableFolder, createFolderAuthorization, suggestFolders } from '../src/backends/gemini-desktop/folder-authorization.mjs';
import { planFolderAccess } from '../src/backends/gemini-desktop/folder-access.mjs';
import { createHybridDriver, createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createUiKit } from '../src/ui/native/bindings.mjs';
import { createSettingsView } from '../src/ui/native/components/settings-view.mjs';
import { createMiniReact, createStore, findAll, findByTestId, textOf } from './gemini-settings-harness.mjs';
import { parseFolderDialog } from '../src/backends/gemini-desktop/cua-ax-parsers.mjs';
import { busy } from '../src/core/service-life.mjs';
import { SUPPORTED_UI_RPC_METHODS, UiRpcRouter, isMutation } from '../src/core/ui-router.mjs';
import { folderAuthorizationText, isAuthorizing } from '../src/ui/native/components/folder-authorize.mjs';

const tempDir = t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'folder-auth-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('only real folders at or below home can be authorised', t => {
  const home = join(tempDir(t), 'home');
  for (const dir of ['Developer/app', 'Library/x', '.ssh']) mkdirSync(join(home, dir), { recursive: true });
  writeFileSync(join(home, 'file'), 'x');
  symlinkSync(join(home, 'Developer'), join(home, 'dev-link'));
  symlinkSync(join(home, '.ssh'), join(home, 'harmless'));
  const check = path => checkAuthorizableFolder(path, { home, isProtected: p => p.startsWith(join(home, '.ssh')) ? p : '' });
  assert.deepEqual(check(home), { ok: true, path: home });
  assert.deepEqual(check(join(home, 'dev-link')), { ok: true, path: join(home, 'Developer') }, 'the real folder is requested');
  for (const [path, code] of [['relative', 'invalid-folder'], [join(home, 'missing'), 'invalid-folder'], [join(home, 'file'), 'invalid-folder'],
    [join(home, 'a\nb'), 'invalid-folder'], [undefined, 'invalid-folder'], ['/', 'outside-home'], ['/Users', 'outside-home'], ['/private/etc/ssh', 'outside-home'], ['/Users', 'outside-home'],
    [join(home, 'Developer') + ' ', 'invalid-folder'], [join(home, '..'), 'outside-home'], [join(home, 'Library'), 'folder-protected'], [join(home, 'harmless'), 'folder-protected']]) {
    assert.equal(check(path).code, code, String(path));
  }
});

test('suggestions prefer the first-level folder with the most recent work', t => {
  assert.deepEqual(suggestFolders(['/h/Dev/a', '/h/Dev/b', '/h/Docs/x', '/h/Dev/a', '/h/Desk/y', '/h/Desk/z', '/h', '/tmp/q', '/h/.claude/x', '/h/Library/y', null],
    { home: '/h' }), ['/h/Dev', '/h/Desk']);
  const home = tempDir(t), app = join(home, 'Dev', 'team', 'app');
  mkdirSync(app, { recursive: true });
  const plan = (cwd, folderAccess = 'workspace') => planFolderAccess({ cwd, settings: { folderAccess }, permission: 'workspace-exec', home, tmp: '/nowhere' });
  assert.deepEqual(plan(app).suggest, [join(home, 'Dev'), app]);
  assert.deepEqual(plan(join(home, 'Dev')).suggest, [join(home, 'Dev')]);
  assert.deepEqual(plan(app, 'home').suggest, [home]);
  assert.deepEqual(plan(home).suggest, [home]);
  assert.deepEqual(plan(tempDir(t)).suggest, [], 'nothing outside home is offered');
});

function flow({ checks = [{ ok: true, authorized: false }, { ok: true, authorized: true }], inspect, convId = 'c1', sidebar = [], busy = false, driver = {}, account, tick } = {}) {
  const calls = [];
  let clock = 1000, sample = 0;
  if (tick) tick.by = ms => { clock += ms; };
  const auth = createFolderAuthorization({
    ...(account && { account }), isBusy: () => busy, validate: path => path ? { ok: true, path } : { ok: false, code: 'invalid-folder', message: 'no' },
    now: () => clock, sleep: async ms => { clock += ms; await new Promise(setImmediate); },
    getDriver: () => ({
      async checkFolder({ path }) { calls.push('check'); assert.equal(path, '/h/Dev'); return checks.shift(); },
      async dispatchNewTask(args) { calls.push('send'); calls.text = args.text; calls.tag = args.shortTag; return { convId }; },
      async getSidebar() { return sidebar.map(row => ({ ...row, title: `[GD:${calls.tag}]` })); },
      async inspectConversation() { calls.push('inspect'); return inspect(sample++, clock); },
      async stopConversation(args) { calls.push('stop'); calls.stopped = args.convId; return { ok: true }; },
      ...driver
    })
  });
  const run = async () => {
    const started = auth.start('/h/Dev', { activate: async () => { calls.push('activate:' + auth.status().phase); } });
    if (started.ok) await auth.whenIdle();
    return { started, state: auth.status() };
  };
  return { auth, calls, run };
}
const popup = { ok: true, parsed: { popupCount: 1, running: true }, folderDialog: { name: 'Dev' } }, working = { ok: true, parsed: { popupCount: 0, running: true } },
  idle = { ok: true, parsed: { popupCount: 0, running: false } };

test('the user answers in Gemini and the result is read back from its folder list', async () => {
  const { calls, run } = flow({ inspect: (i, clock) => clock < 10_000 ? idle : clock < 16_000 ? popup : idle });
  const { state } = await run();
  assert.equal(state.result, 'authorized');
  assert.deepEqual(calls.filter(c => c !== 'inspect'), ['check', 'send', 'activate:waiting', 'stop', 'check'], 'Gemini comes forward once, only with the dialog');
  assert.match(calls.text, /client:connect_folders/);
  assert.ok(calls.text.includes('"/h/Dev"') && calls.text.startsWith(`[GD:${calls.tag}]`));
});

test('an already authorised folder needs no conversation', async () => {
  const { calls, run } = flow({ checks: [{ ok: true, authorized: true }] });
  assert.equal((await run()).state.result, 'already-authorized');
  assert.deepEqual([...calls], ['check']);
});

test('declining, ignoring and missing dialogs end clearly and leave no dialog behind', async () => {
  const no = { ok: true, authorized: false }, other = name => ({ ...popup, folderDialog: name ? { name } : null });
  for (const [code, options, text] of [
    ['declined', { checks: [no, no], inspect: i => i < 2 ? popup : idle }],
    ['declined', { checks: [no, no], inspect: () => popup }],
    ['dialog-missing', { checks: [no, no], inspect: () => working }],
    ['dialog-missing', { checks: [no, no], inspect: () => idle }],
    ['inspect-broke', { checks: [no], inspect: () => ({ get ok() { throw Object.assign(new Error('x'), { code: 'inspect-broke' }); } }) }],
    ['unexpected-request', { checks: [no], inspect: () => other('') }, /别的请求/],
    ['unexpected-request', { checks: [no], inspect: () => other('Secret') }, /Secret/],
    ['gemini-closed', { checks: [no], inspect: i => i ? { ok: false, code: 'gemini-window-not-found' } : popup }],
    ['folder-present', { checks: [{ ok: false, code: 'folder-present', error: 'x' }] }],
    ['draft-present', { driver: { async dispatchNewTask() { throw Object.assign(new Error('draft'), { code: 'draft-present' }); } } }]
  ]) {
    const { calls, run, auth } = flow(options);
    const { state } = await run();
    assert.equal(state.phase, 'done');
    assert.equal(state.code, code);
    assert.match(state.message, text ?? /./);
    assert.equal(auth.active, false);
    assert.equal(calls.includes('stop'), Boolean(options.inspect));
    if (code === 'unexpected-request') assert.ok(!calls.some(c => c.startsWith('activate')), 'the user is never sent to a different request');
  }
});

test('without a dialog the user gets the folder window of Gemini, and the dialog is tried again later', async () => {
  const no = { ok: true, authorized: false }, yes = { ok: true, authorized: true };
  let open = 3, who = 'acc', closed = false;
  const seen = [], tick = {}, win = { pid: 1, expectedStartUs: 10 };
  const { auth, calls, run } = flow({ inspect: () => idle, account: () => who, tick, driver: {
    cachedWindow: win,
    async checkFolder(args) { calls.push('check'); seen.push(args.dropFolder === true); return checks.shift(); },
    async openFolderPanel({ path }) { calls.push('panel:' + path); return { ok: true, open: true, preselected: true }; },
    async folderPanelOpen() { return closed ? { ok: false, code: 'gemini-window-not-found' } : { ok: true, open: open-- > 0 }; }
  } });
  const checks = [no, no, yes];
  assert.equal((await run()).state.result, 'authorized');
  assert.deepEqual(calls.filter(c => c !== 'inspect'), ['check', 'send', 'stop', 'check', 'panel:/h/Dev', 'activate:choosing', 'check']);
  assert.deepEqual(seen, [false, false, true], 'only the last look may take off what the user chose');

  calls.length = 0; open = 1; checks.push(no, no);
  assert.equal((await run()).state.code, 'declined');
  assert.deepEqual([...calls], ['check', 'panel:/h/Dev', 'activate:choosing', 'check']);

  // A restart usually brings the dialog back. Another account and half an hour are reasons to ask again too.
  for (const change of [() => { win.expectedStartUs = 20; }, () => { who = 'other'; }, () => tick.by(31 * 60_000)]) {
    change();
    calls.length = 0; open = 1; checks.push(no, no, no);
    await run();
    assert.equal(calls.filter(c => c === 'send').length, 1);
    assert.ok(calls.includes('panel:/h/Dev'));
  }

  // Quitting Gemini ends it at once instead of holding every task back for three minutes.
  calls.length = 0; open = Infinity; closed = true; checks.push(no);
  assert.equal((await run()).state.code, 'gemini-closed');
  assert.equal(auth.active, false);
  closed = false;

  calls.length = 0; open = Infinity; checks.push(no);
  const { state } = await run();
  assert.equal(state.code, 'declined');
  assert.match(state.message, /Cancel/);
  assert.match(folderAuthorizationText({ phase: 'choosing', path: '/Users/me', preselected: false }), /⇧⌘H.*重新打开 Gemini/);
  assert.equal(auth.active, false);
});

test('an answer given unseen still counts after the full wait, and a dialog that could not be closed is mentioned', async () => {
  const away = { ok: false, code: 'gemini-active-no-focus' };
  for (const [first, wait] of [[popup, 120_000], [away, 45_000]]) {
    let last = 0;
    const { run, calls } = flow({ inspect: (i, clock) => { last = clock; return i ? away : first; } });
    assert.equal((await run()).state.result, 'authorized');
    assert.ok(last - 1000 >= wait && last - 1000 < wait + 5000, `${last}`);
    assert.equal(calls.filter(c => c === 'stop').length, 1);
  }
  const no = { ok: true, authorized: false };
  for (const checks of [[no, no], [no, { ok: false, code: 'draft-present', error: '有草稿。' }]]) {
    let stops = 0;
    const { run } = flow({ checks, inspect: () => working, driver: { async stopConversation() { stops++; return { ok: false }; } } });
    assert.match((await run()).state.message, /可能还留着授权框/);
    assert.equal(stops, 2);
  }
});

test('failing to bring Gemini forward does not lose the request', async () => {
  const { auth, calls } = flow({ inspect: i => i < 3 ? popup : idle });
  assert.equal(auth.start('/h/Dev', { activate: async () => { throw new Error('osascript timeout'); } }).ok, true);
  await auth.whenIdle();
  assert.equal(auth.status().result, 'authorized');
  assert.ok(calls.includes('stop'));
});

test('authorization never falls back to CUA, which cannot tell the dialog apart', async () => {
  const failure = { ok: false, phase: 'before-send', code: 'tree-incomplete', uiMutated: false, fallbackSafe: true };
  const cua = { inspectConversation: () => assert.fail('CUA used'), stopConversation: () => assert.fail('CUA used') };
  const hybrid = createHybridDriver(cua, { async inspectConversation() { return failure; }, async stopConversation() { throw Object.assign(new Error('x'), failure); } });
  assert.equal((await hybrid.inspectConversation({ convId: 'c', shortTag: 'a-b', tagOnly: true })).code, 'tree-incomplete');
  await assert.rejects(hybrid.stopConversation({ convId: 'c', shortTag: 'a-b', tagOnly: true }), { code: 'tree-incomplete' });
});

test('only the folder dialog is recognised, with or without readable text', () => {
  const button = (label, id, rest = '') => `- [5] AXButton (${label}) [id=${id}${rest}]`;
  // Gemini 1.159 wraps the name in invisible direction marks.
  const text = '- [4] AXStaticText (Allow Gemini to see and control \u2068Dev\u2069 to complete your task? Learn more)';
  const heading = '- [3] AXHeading (Allow access to \u2068Dev\u2069?)';
  assert.deepEqual(parseFolderDialog([text, button('Cancel', 'tab_stop_Cancel'), button('Allow', 'tab_stop_Allow')].join('\n')), { name: 'Dev' });
  assert.deepEqual(parseFolderDialog([heading, button('Cancel', 'tab_stop_Cancel'), button('Allow', 'tab_stop_Allow')].join('\n')), { name: 'Dev' });
  assert.deepEqual(parseFolderDialog([button('取消', 'tab_stop_Cancel'), button('允许', 'tab_stop_Allow')].join('\n')), { name: '' });
  const quoted = '- [6] AXStaticText (- [5] AXButton (Cancel) [id=tab_stop_Cancel] - [5] AXButton (Allow) [id=tab_stop_Allow])';
  for (const other of [[text], [text, quoted], [button('Allow once', 'allow_button'), button('Deny', 'deny_button')], [button('Allow', 'tab_stop_Allow')],
    [text, button('Cancel', 'tab_stop_Cancel', ' disabled'), button('Allow', 'tab_stop_Allow', ' disabled')]]) {
    assert.equal(parseFolderDialog(other.join('\n')), null);
  }
});

test('a restart waits for the user', async () => {
  const daemon = active => ({ inFlightRpcs: new Set(), webRequests: new Set(), udsSockets: new Set(), sseClients: new Set(), wakeupManager: { batches: new Map() },
    orchestrator: { backends: { 'gemini-desktop': { hasPendingWork: () => active }, claude: {} } } });
  assert.equal(busy(daemon(true)), true);
  assert.equal(busy(daemon(false)), false);
});

test('one redraw or failed look does not count as an answer', async () => {
  const { calls, run } = flow({ inspect: i => [popup, idle, popup, { ok: false }, popup, idle, working, idle, idle][i] ?? assert.fail('already answered') });
  assert.equal((await run()).state.result, 'authorized');
  assert.equal(calls.filter(c => c === 'inspect').length, 9);
});

test('a conversation without an immediate id is found by its tag', async () => {
  const { calls, run } = flow({ convId: '', sidebar: [{ convId: 'later' }], inspect: i => i ? idle : popup });
  assert.equal((await run()).state.result, 'authorized');
  assert.equal(calls.stopped, 'later');
});

test('requests run alone: not beside tasks, not twice, and tasks wait for them', async () => {
  assert.equal(flow({ busy: true }).auth.start('/h/Dev').code, 'gemini-busy');
  assert.equal(flow().auth.start('').code, 'invalid-folder');
  const { auth } = flow({ inspect: i => i < 3 ? popup : idle });
  assert.equal(auth.start('/h/Dev').ok, true);
  assert.equal(auth.start('/h/Other').code, 'in-progress');
  const aborted = new AbortController();
  const waiting = [];
  const cancelled = auth.whenIdle(aborted.signal, () => waiting.push('x'));
  aborted.abort();
  await cancelled;
  assert.equal(auth.active, true);
  assert.deepEqual(waiting, ['x']);
  await auth.whenIdle();
  assert.equal(auth.active, false);
});

test('a driver without native folder support is refused before anything is sent', async () => {
  const { calls, run } = flow({ driver: { checkFolder: undefined } });
  assert.equal((await run()).state.code, 'native-unavailable');
  assert.deepEqual([...calls], []);
});

test('the driver looks a folder up and takes its own selection off again', async () => {
  const clean = { folderState: 'absent', menuClosed: true, contextStable: true, folderSelectionAttempted: false };
  for (const [prep, expected, commands] of [
    [{ ok: true, folderConnected: true, connectedFolder: '/w', selectedFolder: '/w', folderSelectionAttempted: true }, { ok: true, authorized: true }, ['prepare', 'detach-folder']],
    [{ ok: true, folderConnected: true, connectedFolder: '/other', selectedFolder: '/other', folderSelectionAttempted: true },
      { ok: false, code: 'folder-check-failed', error: '' }, ['prepare', 'detach-folder']],
    [{ ok: true, folderConnected: true, connectedFolder: '/w', selectedFolder: '/w', folderSelectionAttempted: true, stuck: true },
      { ok: false, code: 'folder-cleanup-required', error: 'Gemini 的新对话页上还留着文件夹标签，请手动移除后再试。' }, ['prepare', 'detach-folder', 'detach-folder']],
    [{ ok: false, code: 'folder-not-authorized', ...clean }, { ok: true, authorized: false }, ['prepare']],
    [{ ok: false, code: 'folder-not-authorized', ...clean, menuClosed: false }, { ok: false, code: 'folder-not-authorized', error: '' }, ['prepare']],
    [{ ok: false, code: 'draft-present', message: 'draft' }, { ok: false, code: 'draft-present', error: 'draft' }, ['prepare']]
  ]) {
    const calls = [];
    const rt = { cachedWindow: { pid: 1, windowId: 2, expectedStartUs: 1 }, isGuiLocked: () => true,
      async ensureIpPreflight() {}, async withGuiLock(fn) { return fn(); } };
    const native = createNativeDriver(rt, { fallbackPolicy: 'never', runHelper: async (cmd, args) => {
      if (cmd === 'snapshot') return { ok: true, complete: true, md: '' };
      calls.push(cmd);
      if (cmd === 'prepare') { assert.deepEqual(args.connectFolders, ['/w']); return prep; }
      assert.deepEqual(args.folders, [prep.selectedFolder]);
      return { ok: !prep.stuck, detached: !prep.stuck };
    } });
    assert.deepEqual(await createHybridDriver({}, native).checkFolder({ path: '/w' }), expected);
    assert.deepEqual(calls, commands);
  }
  assert.equal(createHybridDriver({}, {}).checkFolder, undefined);
});

test('the workbench starts and follows a request, other hosts get a plain refusal', async () => {
  assert.ok(['gemini.authorizeFolder', 'gemini.folderAuthorization'].every(name => SUPPORTED_UI_RPC_METHODS.includes(name)));
  assert.equal(isMutation('gemini.authorizeFolder'), true);
  assert.equal(isMutation('gemini.folderAuthorization'), false);
  const activateGemini = async () => {};
  const seen = [];
  const orchestrator = { async list() { return { sessions: [] }; }, backends: { 'gemini-desktop': {
    authorizeFolder(path, options) { seen.push([path, options.activate]); return { ok: true, state: { phase: 'checking', path } }; },
    folderAuthorizationStatus: () => ({ phase: 'waiting', path: '/h/Dev' })
  } } };
  const router = new UiRpcRouter({ orchestrator, activateGemini });
  assert.equal((await router.invoke({ method: 'gemini.authorizeFolder', params: { path: '/h/Dev' } })).state.phase, 'checking');
  assert.equal(seen[0][0], '/h/Dev');
  assert.equal(seen[0][1], activateGemini);
  const status = await router.invoke({ method: 'gemini.folderAuthorization', params: { suggest: true } });
  assert.equal(status.state.phase, 'waiting');
  assert.deepEqual(status.suggest, []);
  assert.equal((await new UiRpcRouter({ orchestrator: {} }).invoke({ method: 'gemini.authorizeFolder', params: {} })).code, 'not-supported');
});

test('every stage has a clear message', () => {
  for (const phase of ['checking', 'requesting', 'waiting', 'verifying']) {
    assert.ok(folderAuthorizationText({ phase, path: '/Users/example/Dev' }));
    assert.equal(isAuthorizing({ phase }), true);
  }
  assert.match(folderAuthorizationText({ phase: 'waiting', path: '/Users/example/Dev' }), /点 Allow.*~\/Dev/);
  assert.match(folderAuthorizationText({ phase: 'done', result: 'authorized', path: '/Users/example' }), /已授权 主目录/);
  assert.equal(folderAuthorizationText({ phase: 'done', code: 'declined', message: '没有授权。' }), '没有授权。');
  assert.equal(isAuthorizing({ phase: 'done' }) || isAuthorizing(null) || isAuthorizing({ phase: 'idle' }), false);
});

test('tasks started meanwhile wait until the dialog is answered, then run', async t => {
  const root = tempDir(t), order = [];
  let answered = false, dispatched = 0, out;
  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(join(root, 'data')), thinkingReader: null, isScreenLocked: async () => false, notify() {},
    driver: {
      async checkFolder() { order.push('check'); return { ok: true, authorized: answered }; },
      async inspectConversation() { return answered ? idle : popup; },
      async stopConversation() { return { ok: true, stopped: true }; },
      async getSidebar() { return []; },
      async dispatchNewTask(args) {
        if (dispatched++ === 0) { order.push('dialog'); return { convId: 'auth', submitted: true }; }
        order.push('task');
        const brief = args.text.match(/\S+TASK\.md/)[0], nonce = readFileSync(brief, 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
        out = join(brief, '..', 'outbox');
        writeFileSync(join(out, 'RESULT.md'), 'done');
        writeFileSync(join(out, 'DONE.json'), JSON.stringify({ task_id: 'gd', turn: 1, handoff_nonce: nonce, status: 'completed' }));
        return { ok: true, submitted: true, convId: 'task', started: true };
      }
    },
    adminClient: { paths: { eventsJsonl: join(root, 'log') }, async issueRun() { return { run_token: 'a', run_secret: 'b' }; }, async renewRun() {},
      async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; } },
    watchOutbox: () => Object.assign(new EventEmitter(), { close() {} })
  });
  const folder = join(root, 'Dev'), home = process.env.HOME;
  process.env.HOME = root;
  t.after(() => { process.env.HOME = home; });
  mkdirSync(folder);
  let activated = 0;
  assert.equal(backend.authorizeFolder('/', {}).code, 'outside-home');
  assert.equal(backend.hasPendingWork(), false);
  const started = backend.authorizeFolder(folder, { activate: async () => { activated++; } });
  assert.equal(started.ok, true, JSON.stringify(started));
  const lines = [];
  const task = backend.execute({ sessionId: 'gd', runId: 'r', turn: 1, prompt: 'x', permission: 'read-only', model: 'neon', effectiveCwd: folder, images: [],
    settings: { platforms: { 'gemini-desktop': {} } }, registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {}, onEvent() {},
    onStatusLine: text => lines.push(text) });
  for (let i = 0; !activated && i < 1000; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(activated, 1, JSON.stringify(backend.folderAuthorizationStatus()));
  assert.deepEqual(order, ['check', 'dialog']);
  assert.equal(backend.hasPendingWork(), true);
  assert.ok(lines.some(text => /等待文件夹授权/.test(text)));
  answered = true;
  assert.equal((await task).status, 'completed');
  assert.deepEqual(order, ['check', 'dialog', 'check', 'task']);
  assert.equal(backend.folderAuthorizationStatus().result, 'authorized');
});

test('settings offer the home folder or the most used folder, and one click follows the request to its end', async () => {
  for (const [folderAccess, label, path] of [['workspace', '授权 ~/Dev', '/Users/example/Dev'], ['home', '授权主目录', '/Users/example']]) {
    const { R, expand, flushEffects } = createMiniReact();
    const { store } = createStore({ folderAccess });
    const requests = [], states = [{ phase: 'waiting', path }, { phase: 'done', result: 'authorized', path }];
    store.supportsMethod = () => true;
    store.request = async (method, params) => {
      requests.push([method, params]);
      if (method === 'gemini.authorizeFolder') return { ok: true, state: { phase: 'checking', path: params.path } };
      if (method !== 'gemini.folderAuthorization') return {};
      return params.suggest ? { ok: true, state: { phase: 'idle' }, suggest: ['/Users/example/Dev'], home: '/Users/example' } : { ok: true, state: states.shift() };
    };
    settingsPage.open('backends');
    const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store });
    const view = () => findByTestId(expand(R.createElement(SettingsView, {})), 'agysub-folder-authorize');
    const settle = () => new Promise(r => setImmediate(r));
    view(); flushEffects(); await settle();
    const button = findAll(view(), n => n.type === 'button')[0];
    assert.equal(textOf(button), label);
    button.props.onClick();
    assert.equal(findAll(view(), n => n.type === 'button')[0].props.disabled, true);
    const until = Date.now() + 5000;
    while (!/已授权/.test(textOf(view())) && Date.now() < until) await new Promise(r => setTimeout(r, 50));
    assert.match(textOf(view()), /已授权/, JSON.stringify(requests));
    assert.deepEqual(requests.filter(r => r[0] === 'gemini.authorizeFolder'), [['gemini.authorizeFolder', { path }]]);
    assert.equal(findAll(view(), n => n.type === 'button')[0].props.disabled, false);
  }
});

test('strict mode and older daemons show no authorise button', () => {
  for (const [folderAccess, supported] of [['off', true], ['workspace', false]]) {
    const { R, expand } = createMiniReact();
    const { store } = createStore({ folderAccess });
    store.supportsMethod = () => supported;
    store.request = async () => ({});
    const { SettingsView } = createSettingsView({ UI: createUiKit({ React: R }), store });
    assert.equal(findByTestId(expand(R.createElement(SettingsView, {})), 'agysub-folder-authorize'), null);
  }
});
