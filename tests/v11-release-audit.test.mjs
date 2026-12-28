// Regressions for the defects found by the review before 1.1.0.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCancellationReconciler } from '../src/backends/gemini-desktop/cancellation-reconciler.mjs';
import { parseConversationState } from '../src/backends/gemini-desktop/cua-ax-parsers.mjs';
import { buildReplySendScript } from '../src/backends/gemini-desktop/cua-scripts.mjs';
import { dispatchJournal } from '../src/backends/gemini-desktop/dispatch-journal.mjs';
import { createFolderAuthorization, dialogNames } from '../src/backends/gemini-desktop/folder-authorization.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { createNativeDriver, selectNativeMainWindow } from '../src/backends/gemini-desktop/native-driver.mjs';
import { staysResident } from '../src/cli/manager.mjs';
import { QuotaGuard } from '../src/core/quota-guard.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { SettingsStore } from '../src/shared/profiles.mjs';
import { MODEL_CATALOG } from '../src/shared/model-catalog.mjs';
import { turnRecoveryKind } from '../src/ui/native/components/workspace-turn.mjs';
import { folderAuthorizationText } from '../src/ui/native/components/folder-authorize.mjs';
import { sumCells, usageChart } from '../src/ui/shared/usage-insights-model.mjs';

const tempDir = t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'audit-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const runtime = () => ({
  autoLaunch: true, cachedWindow: { pid: 42, windowId: 7 }, clearCachedWindow() { this.cachedWindow = null; },
  async withGuiLock(fn) { return fn(); }, async ensureIpPreflight() { return { ok: true }; }
});

test('a request to confirm is a question, whatever word Gemini asks for', () => {
  const state = text => { const { stepLimitPaused, asksQuestion } = parseConversationState(`AXStaticText (${text})`); return [stepLimitPaused, asksQuestion]; };
  assert.deepEqual(state('请先确认是否替换原文件，回复“继续”后我再操作。'), [false, true]);
  assert.deepEqual(state('要删除这些文件吗？回复“继续”我就动手。'), [false, false], 'never continued on its own');
  assert.deepEqual(state('Reply "continue" and I will overwrite it.'), [false, false]);
  assert.deepEqual(state('本次单轮修改上限为 10 个文件。要覆盖原文件吗？'), [false, false]);
  assert.deepEqual(state('已达到单轮步数上限'), [true, false]);
  assert.deepEqual(state('还没有达到步数上限。是否覆盖？'), [false, false]);
  assert.deepEqual(state('I have not reached the step limit'), [false, false]);
  assert.deepEqual(state('已达到步数上限，请回复“继续”以继续执行'), [true, false]);
  const lines = (...rows) => parseConversationState(rows.map(row => `AXStaticText (${row})`).join('\n'));
  assert.equal(lines('请先确认你的选择', 'You have reached the step limit').stepLimitPaused, true, 'an answered question further up does not count');
  assert.equal(lines('已达到步数上限', '请先确认是否覆盖').stepLimitPaused, false);
  const used = ['已达到步数上限，请回复“继续”以继续执行', '[GD:a-b:C1] 继续完成任务书'];
  assert.equal(lines(...used).stepLimitPaused, false, 'one limit is answered once');
  assert.equal(lines(...used, '要覆盖原文件吗？回复“继续”我就动手。').stepLimitPaused, false);
  assert.equal(lines(...used, '已达到步数上限').stepLimitPaused, true, 'a new limit counts again');
});

test('CUA sends a text without pictures only while the composer holds exactly that text', async () => {
  const root = '/tmp/gemini/s1';
  const send = async (typed, extra = []) => {
    let value = '', clicked = 0;
    const heading = `- [12] AXHeading ([GD:tag1] 读取 ${root}/turn-1-a1b2c3/TASK.md 并执行)`;
    const app = {
      async getState({ query } = {}) {
        if (query === 'tag1') return { tree_markdown: heading };
        const tree = ['- AXWindow "Gemini — 任务"', '- [2] AXButton (任务) [id=sidebar.conversation.c1 selected]',
          `- [3] AXTextArea (输入回复) value=${JSON.stringify(value)}`, '- [5] AXButton (发送消息)', ...extra].join('\n');
        return { tree_markdown: tree, elements: [{ element_index: 3, role: 'AXTextArea', value }] };
      },
      async setValue(_, text) { value = text + typed; return { ok: true }; },
      async click(i) { if (i === 5) clicked++; return { ok: true }; }
    };
    const js = buildReplySendScript({ convId: 'c1', taskRoot: root, shortTag: 'tag1', expectedTitle: '任务', text: '[GD:tag1] 继续' });
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    let now = 1e6;
    const res = await new AsyncFunction('app', 'cua', '__gdJustLaunched', 'Date', js)(app, { sleep: async ms => { now += ms; }, call: async () => ({ ok: true }) }, false, { now: () => now });
    return [res.ok, res.code, clicked];
  };
  assert.deepEqual(await send(''), [true, undefined, 1]);
  assert.deepEqual(await send(' 我自己的草稿'), [false, 'composer-text-changed', 0]);
  const search = ['- [9] AXTextField (搜索) value=""'];
  assert.deepEqual(await send('', search), [true, undefined, 1], 'another text field does not get in the way');
  const [ok, , clicked] = await send(' 我自己的草稿', search);
  assert.deepEqual([ok, clicked], [false, 0]);
});

test('stopping hands over the exact texts of that task, so nothing else is cleared from the composer', async () => {
  const stops = [];
  let refuse = false;
  const driver = createNativeDriver(runtime(), { sleep: async () => {}, identityTimeoutMs: 5, identityIntervalMs: 1, runHelper: async (cmd, args) => {
    if (cmd === 'send') return refuse ? { ok: false, code: 'conversation-busy', phase: 'before-send', submitted: false } : { ok: true, submitted: true, sendState: 'confirmed', started: true };
    if (cmd === 'stop') { stops.push(args.sentTexts); return { ok: true, stopped: true, clickedStop: true }; }
    return { ok: true, md: '- [1] AXTextArea (What’s next?)', draftLength: 0, complete: true };
  } });
  for (const [tag, text] of [['aa-bb', '[GD:aa-bb] one'], ['cc-dd', '[GD:cc-dd] other']]) await driver.replyToConversation({ convId: 'c_1', text, shortTag: tag });
  await driver.stopConversation({ convId: 'c_1', shortTag: 'aa', taskRoot: '/x' });
  await driver.stopConversation({ convId: 'c_1', shortTag: 'zz', taskRoot: '/x' });
  await driver.stopConversation({ convId: 'c_1' });
  refuse = true;
  await driver.replyToConversation({ convId: 'c_1', text: '[GD:ee-ff] refused', shortTag: 'ee-ff' });
  await driver.stopConversation({ convId: 'c_1', shortTag: 'ee-ff', taskRoot: '/x' });
  assert.deepEqual(stops, [['[GD:aa-bb] one'], [], [], []], 'after a restart nothing is known and nothing is cleared');
});

test('a tooltip next to the main window is not taken for a minimized Gemini', () => {
  const tooltip = { pid: 1, windowId: 2, title: 'Window', subrole: 'AXDialog', width: 52, height: 20, minimized: false };
  const main = { pid: 1, windowId: 3, title: 'Gemini', subrole: 'AXStandardWindow', width: 900, height: 800, minimized: false };
  assert.equal(selectNativeMainWindow([tooltip, { ...main, hasComposer: true }]).win.windowId, 3);
  assert.equal(selectNativeMainWindow([tooltip, main]).code, undefined);
  assert.equal(selectNativeMainWindow([tooltip, { ...main, minimized: true }]).code, 'window-thumbnail');
});

test('a task that connects a folder finds the window again after Gemini was reopened', async () => {
  const lost = { ok: false, code: 'window-identity-mismatch', phase: 'before-send', uiMutated: false, fallbackSafe: false };
  const run = async first => {
    const calls = [], rt = runtime();
    const driver = createNativeDriver(rt, { fallbackPolicy: 'never', sleep: async () => {}, identityTimeoutMs: 5, identityIntervalMs: 1, runHelper: async (cmd, args) => {
      calls.push(cmd === 'prepare' ? args.windowId : cmd);
      if (cmd === 'discover') return { ok: true, pid: 43, windowId: 9, candidates: [{ pid: 43, windowId: 9, title: 'Gemini', width: 900, height: 800, minimized: false, hasComposer: true, hasSidebar: true }] };
      if (cmd === 'prepare' && args.windowId === 7) return structuredClone(first);
      if (cmd === 'prepare') return { ok: false, code: 'composer-draft-present', phase: 'before-send', uiMutated: false, fallbackSafe: false };
      throw new Error('unexpected ' + cmd);
    } });
    const error = await driver.replyToConversation({ convId: 'c_1', text: 'x', connectFolders: ['/tmp/ws'] }).catch(err => err);
    return [calls.filter(c => c !== 'discover'), error.code];
  };
  assert.deepEqual(await run(lost), [[7, 9], 'composer-draft-present'], 'the second look uses the new window');
  assert.deepEqual(await run({ ...lost, uiMutated: true }), [[7], 'window-identity-mismatch'], 'never after something was touched');
});

function backend(t, { sidebar = () => 'Ready', reply, dispatch, onOutbox, settings = {}, revoke = () => ({ state: 'drained', still_alive: [], in_flight_calls: 0 }) }) {
  const root = tempDir(t), seen = { stops: 0, lines: [], events: [] };
  let out;
  const deliver = (fields, turn) => {
    const nonce = readFileSync(join(out, '..', 'TASK.md'), 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
    writeFileSync(join(out, 'DONE.json'), JSON.stringify({ task_id: 'gd', turn, handoff_nonce: nonce, ...fields }));
  };
  const backend = createGeminiDesktopBackend({
    paths: getDataPaths(root), thinkingReader: null, isScreenLocked: async () => false, notify() {},
    submissionVerify: { liveVerifyMs: 25, totalVerifyMs: 80, axProbeTimeoutMs: 30 },
    adminClient: { paths: { eventsJsonl: join(root, 'log') }, issueRun: async () => ({ run_token: 'abc', run_secret: 'def' }), renewRun: async () => {},
      revokeRun: async () => revoke() },
    watchOutbox(dir) { out = dir; onOutbox?.(deliver); return Object.assign(new EventEmitter(), { close() {} }); },
    driver: {
      dispatchNewTask: async args => dispatch?.(args) ?? { ok: true, submitted: true, convId: 'target', started: true },
      getSidebar: async () => [{ convId: 'target', title: 'x', status: sidebar() }],
      inspectConversation: async () => ({ ok: true, parsed: {} }),
      stopConversation: async () => { seen.stops++; return { ok: true, stopped: true, clickedStop: true }; },
      replyToConversation: async () => reply(deliver)
    }
  });
  const run = (turn, over = {}) => backend.execute({ sessionId: 'gd', runId: 'run' + turn, turn, prompt: 'x', permission: 'read-only', model: 'neon', effectiveCwd: root,
    ...(turn > 1 && { isResume: true, backendSessionId: 'target' }), settings: { platforms: { 'gemini-desktop': settings } },
    registerAbortHandler: fn => { seen.stop = fn; }, async onBackendSessionId() {}, async onUsage() {}, onEvent: ev => seen.events.push(ev),
    onStatusLine: (text, phase) => { seen.lines.push(text); seen.onLine?.(text, phase); }, ...over });
  const journal = () => {
    const dir = join(getDataPaths(root).geminiDir, 'gd');
    return JSON.parse(readFileSync(join(dir, readdirSync(dir).find(name => name.startsWith('turn-')), 'dispatch.json'), 'utf8'));
  };
  return { backend, run, seen, journal, root };
}
const busyReceipt = { ok: false, code: 'conversation-busy', phase: 'before-send', submitted: false, uiMutated: true };

test('a reply waits for the previous answer, and the wait is not counted as standing still', async t => {
  const start = Date.now(), t0 = performance.now();
  t.mock.method(Date, 'now', () => Math.round(start + (performance.now() - t0) * 20));
  let sent = 0;
  const { run, seen } = backend(t, {
    sidebar: () => (Date.now() - start < 35_000 ? 'In progress' : 'Ready'), settings: { idleTimeoutMs: 30_000 },
    reply: deliver => { sent++; setTimeout(() => deliver({ status: 'completed', result_markdown: 'done' }, 2), 200); return { ok: true, submitted: true }; }
  });
  const result = await run(2);
  assert.deepEqual([result.status, result.finalText, sent, seen.stops], ['completed', 'done', 1, 0], JSON.stringify(result));
  assert.ok(seen.lines.some(text => /还在回答上一条/.test(text)));
});

test('a restart during that wait leaves the previous answer alone', async t => {
  const user = new AbortController();
  const { run, seen, journal, root } = backend(t, { reply: () => ({ ...busyReceipt }) });
  let phase, record;
  seen.onLine = text => { if (/还在回答/.test(text) && !phase) { record = journal(); phase = record.phase; user.abort(); void seen.stop(); } };
  await run(2, { signal: user.signal }).catch(() => {});
  assert.equal(phase, 'refused', 'the refusal is on disk before the wait begins');

  // What the reconciler of the next process makes of it.
  const dir = join(root, 'other');
  const turn = join(dir, 'gd', 'turn-2-x');
  mkdirSync(turn, { recursive: true });
  let stops = 0;
  const host = { getRunStatus: async () => ({ state: 'drained', still_alive: 0, in_flight_calls: 0 }), revokeRun: async () => null };
  const reconcile = () => createCancellationReconciler({ root: dir, host, write: (file, text) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, text); },
    driver: () => ({ stopConversation: async () => { stops++; return { ok: true, stopped: true, clickedStop: true }; } }) });
  writeFileSync(join(turn, 'dispatch.json'), JSON.stringify({ ...record, sessionId: 'gd', runId: 'run2', hostMode: 'external' }));
  assert.equal(await reconcile().check('run2', 'gd'), true);
  assert.equal(stops, 0);
});

test('a run interrupted before it had credentials frees its slot after a restart', async t => {
  const root = tempDir(t);
  const check = (run, session = 'gd') => createCancellationReconciler({ root, host: {}, driver: () => ({}), write() {} }).check(run, session);
  assert.equal(await check('waiting'), true, 'it never got as far as a folder of its own');
  const turn = join(root, 'gd', 'turn-1-x');
  mkdirSync(turn, { recursive: true });
  const journal = dispatchJournal(turn, { sessionId: 'gd', runId: 'prepared', turn: 1, shortTag: 'a-b' }, 0);
  assert.deepEqual([await check('prepared'), await check('other')], [true, true]);
  journal.mark('sending');
  assert.equal(await check('prepared'), false);
  mkdirSync(join(root, 'gd', 'turn-0-old'));
  writeFileSync(join(root, 'gd', 'turn-notes'), '');
  assert.equal(await check('other'), true, 'a folder left by a version without records says nothing about this run');
  writeFileSync(join(turn, 'dispatch.json'), '{');
  assert.equal(await check('other'), false, 'an unreadable record proves nothing');
  assert.equal(await check('other', ''), false);
});

test('a run whose delivery stayed uncertain revokes cleanly after its bounded window, or isolates if host is offline', async t => {
  let revoked = 0;
  const clean = backend(t, {
    dispatch: () => { throw Object.assign(new Error('lost'), { submissionUnconfirmed: true }); },
    sidebar: () => 'Ready',
    revoke: () => { revoked++; return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
  });
  const resClean = await clean.run(1);
  assert.equal(resClean.status, 'failed');
  assert.equal(resClean.errorCode, 'submission-unknown');
  assert.equal(revoked, 1, 'clean timeout revokes immediately without leaving a 30-minute ghost lease');

  let failedRevokes = 0;
  const offline = backend(t, {
    dispatch: () => { throw Object.assign(new Error('lost'), { submissionUnconfirmed: true }); },
    sidebar: () => 'Ready',
    revoke: () => { failedRevokes++; throw new Error('offline'); }
  });
  const resOffline = await offline.run(1);
  assert.equal(resOffline.status, 'cancel_unconfirmed', 'failed revoke after uncertain window isolates the slot');
  assert.equal(failedRevokes, 1);
});

test('stopping while Gemini waits for pictures still stops Gemini', async t => {
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex'), user = new AbortController();
  const { run, seen, root } = backend(t, { sidebar: () => 'In progress', reply: () => assert.fail('must not send'),
    onOutbox: deliver => deliver({ status: 'input_required', requested_images: ['shots/8.png', 'shots/9.png'] }, 1) });
  mkdirSync(join(root, 'shots'));
  for (let i = 0; i < 10; i++) writeFileSync(join(root, 'shots', `${i}.png`), Buffer.concat([png, Buffer.from([i])]));
  let stopped;
  seen.onLine = text => { if (/还在回答/.test(text) && !stopped) { user.abort(); stopped = seen.stop(); } };
  await run(1, { images: ['shots/'], signal: user.signal }).catch(() => {});
  assert.equal((await stopped).desktopStopProof?.kind, 'ax-stopped');
  assert.equal(seen.stops, 1);
});

test('a failed dispatch still tells the workbench which folder could be authorised', async t => {
  const { run, seen } = backend(t, { dispatch: () => { throw Object.assign(new Error('draft'), { code: 'composer-draft-present' }); }, settings: { folderAccess: 'workspace' } });
  await run(1).catch(() => {});
  const dispatch = seen.events.findLast(ev => ev.itemId?.startsWith('dispatch') && ev.status === 'error');
  assert.ok(dispatch?.payload.folderAccess?.mode, JSON.stringify(dispatch));
});

test('the dialog of a standard folder may show a translated name, never the name of another folder', t => {
  const home = tempDir(t);
  mkdirSync(join(home, 'Secret'));
  const documents = join(home, 'Documents');
  for (const [name, path, expected] of [['Documents', documents, 'same'], ['文稿', documents, 'same'], ['Dokumente', documents, 'unsure'], ['Secret', documents, 'other'],
    ['文稿', join(home, 'work', 'Documents'), 'other'], ['other', join(home, 'work'), 'other']]) assert.equal(dialogNames(name, path, home), expected, `${name} ${path}`);
  mkdirSync(join(home, '文稿'));
  assert.equal(dialogNames('文稿', documents, home), 'unsure', 'both exist');
  assert.match(folderAuthorizationText({ phase: 'waiting', path: documents, shownAs: '' }), /没读到.*Cancel/);
  assert.match(folderAuthorizationText({ phase: 'waiting', path: documents, shownAs: 'Dokumente' }), /“Dokumente”.*Cancel/);
});

test('keeping Gemini out of folders survives a version that does not know the setting', t => {
  const file = join(tempDir(t), 'settings.json'), access = () => new SettingsStore(file).get().platforms['gemini-desktop'].folderAccess;
  const store = new SettingsStore(file);
  assert.equal(access(), 'off', 'fresh installations start in quiet mode');
  store.update({ platforms: { 'gemini-desktop': { folderAccess: 'off' } } }, store.get().version);
  const old = JSON.parse(readFileSync(file, 'utf8'));
  delete old.platforms['gemini-desktop'].folderAccess;
  delete old.platforms['gemini-desktop'].folderAccessReadOnly;
  writeFileSync(file, JSON.stringify(old));
  assert.equal(access(), 'off');
  // A save that fails must not leave wider access behind for the next start.
  const kept = new SettingsStore(file);
  rmSync(`${file}.folder-access`);
  mkdirSync(join(`${file}.folder-access`, 'x'), { recursive: true });
  assert.throws(() => kept.update({ platforms: { 'gemini-desktop': { folderAccess: 'home' } } }, kept.get().version));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).platforms['gemini-desktop'].folderAccess, undefined);
  rmSync(`${file}.folder-access`, { recursive: true });
  // The other way round: the settings themselves cannot be written.
  writeFileSync(`${file}.folder-access`, '{"folderAccess":"off"}');
  const again = new SettingsStore(file);
  mkdirSync(`${file}.tmp.${process.pid}`);
  assert.throws(() => again.update({ platforms: { 'gemini-desktop': { folderAccess: 'home' } } }, again.get().version));
  rmSync(`${file}.tmp.${process.pid}`, { recursive: true });
  assert.equal(access(), 'off');
  rmSync(`${file}.folder-access`);
  assert.equal(access(), 'workspace', 'legacy settings without a record keep the historical default');
});

test('a folder request whose receipt was lost is found by its tag and followed to the end', async () => {
  const calls = [];
  let tag, checks = 0, clock = 0;
  const auth = createFolderAuthorization({
    isBusy: () => false, validate: path => ({ ok: true, path }), now: () => clock, sleep: async ms => { clock += ms; await new Promise(setImmediate); },
    getDriver: () => ({
      checkFolder: async () => ({ ok: true, authorized: checks++ > 0 }),
      async dispatchNewTask(args) { tag = args.shortTag; throw Object.assign(new Error('lost'), { submissionUnconfirmed: true }); },
      getSidebar: async () => [{ convId: 'c9', title: `[GD:${tag}]` }],
      async inspectConversation() { calls.push('inspect'); return calls.length < 3 ? { ok: true, parsed: { popupCount: 1, running: true }, folderDialog: { name: 'work' } } : { ok: true, parsed: { popupCount: 0, running: false } }; },
      async stopConversation({ convId }) { calls.push(convId); return { ok: true }; }
    })
  });
  auth.start(join(homedir(), 'work'));
  await auth.whenIdle();
  assert.equal(auth.status().result, 'authorized');
  assert.ok(calls.includes('c9'), 'the dialog is not left open');
});

test('an unknown Codex account gets no reminder instead of an error', () => {
  const guard = new QuotaGuard({ accountBackends: ['codex'] });
  const now = Date.now();
  guard.recordHit('codex', { isQuota: true, resetAtMs: now + 60_000 }, { runId: 'r', nowMs: now, accountVerified: false });
  assert.equal(guard.getActive('codex')?.temporary, true);
  assert.deepEqual(guard.scheduleReminder('codex'), { ok: false, code: 'account-unknown' });
  guard.dispose();
});

test('usage averages leave running tasks out, and short bars keep distinct axis labels', () => {
  const cell = over => ({ day: '2026-12-23', backend: 'codex', model: 'm', runs: 2, completed: 1, unfinished: 0, stopped: 0, durationMs: 600_000, totalTokens: 0, costUsd: null, ...over });
  assert.equal(sumCells([cell()]).average, 600_000);
  assert.equal(sumCells([cell({ runs: 1, completed: 0, durationMs: 0 })]).average, null);
  const until = Date.UTC(2026, 11, 23, 12);
  for (const [metric, cells] of [['duration', [cell({ durationMs: 40_000 })]], ['duration', [cell({ durationMs: 7 * 60_000 })]], ['duration', [cell({ durationMs: 50 * 60_000 })]],
    ['duration', [cell({ durationMs: 9 * 3_600_000 })]], ['cost', [cell({ costUsd: 0.004 })]], ['cost', [cell({ costUsd: 41 })]]]) {
    const labels = usageChart(cells, metric, until).ticks.map(tick => tick.label);
    assert.equal(new Set(labels).size, labels.length, `${metric}: ${labels}`);
  }
});

test('models that Gemini no longer offers are not listed, and a used-up model quota offers no retry', () => {
  assert.deepEqual(MODEL_CATALOG['gemini-desktop'].map(m => m.id), ['neon', 'helium', 'active']);
  assert.equal(turnRecoveryKind({ status: 'failed', errorCode: 'model-quota-exceeded' }, 'read-only', true), '');
  assert.equal(turnRecoveryKind({ status: 'failed', errorCode: 'ax-not-trusted', errorMessage: '没有辅助功能权限' }, 'read-only', true), 'retry');
  assert.equal(turnRecoveryKind({ status: 'failed', errorCode: 'permission-denied' }, 'read-only', true), 'elevate');
});

test('a rollback asks the older version to keep a service that was set up to stay on', t => {
  const home = tempDir(t), agents = join(home, 'Library', 'LaunchAgents'), settingsPath = join(home, 'settings.json');
  const asked = () => staysResident({ home, settingsPath });
  assert.equal(asked(), false, 'nothing installed');
  mkdirSync(agents, { recursive: true });
  const plist = on => writeFileSync(join(agents, 'io.tensa.daemon.plist'), `<key>RunAtLoad</key><${on}/><key>KeepAlive</key><${on}/>`, { mode: 0o600 });
  plist(true);
  assert.equal(asked(), true);
  writeFileSync(settingsPath, JSON.stringify({ platforms: { 'gemini-desktop': { hostMode: 'external' } } }), { mode: 0o600 });
  assert.equal(asked(), false);
  rmSync(settingsPath);
  plist(false);
  assert.equal(asked(), false);
});
