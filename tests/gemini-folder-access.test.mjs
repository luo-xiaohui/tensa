import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDataPaths } from '../src/shared/constants.mjs';
import { createDefaultSettings, validateSettings } from '../src/shared/profiles.mjs';
import { buildTaskBrief, createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { canViewInPlace, planFolderAccess } from '../src/backends/gemini-desktop/folder-access.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { diffWorkspace, snapshotWorkspace } from '../src/backends/gemini-desktop/workspace-changes.mjs';

// A workspace below /tmp is opened differently, so these must not depend on where TMPDIR points.
const base = realpathSync(tmpdir()).startsWith('/private/tmp') ? '/private/var/tmp' : tmpdir();
const tempDir = t => {
  const dir = realpathSync(mkdtempSync(join(base, 'folder-access-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('folder plan follows the setting, the permission and the workspace location', t => {
  const home = join(tempDir(t), 'home'), tmp = join(tempDir(t), 'tmp'), app = join(home, 'Developer', 'app');
  for (const dir of [app, join(home, 'Library', 'x'), join(tmp, 'job')]) mkdirSync(dir, { recursive: true });
  symlinkSync(app, join(home, 'link'));
  const plan = (cwd, settings = {}, permission = 'workspace-exec') => planFolderAccess({ cwd, settings: { folderAccess: 'workspace', ...settings }, permission, home, tmp });

  assert.deepEqual(plan(app).candidates, [app, join(home, 'Developer'), home]);
  assert.deepEqual(plan(join(home, 'link')).candidates[0], app, 'links resolve to the real folder');
  assert.deepEqual(plan(app, { folderAccess: 'home' }), { mode: 'connect', reason: 'home', candidates: [home], suggest: [home] });
  assert.equal(plan(app, { folderAccess: 'off' }).mode, 'off');
  assert.equal(plan(app, { folderAccess: 'typo' }).mode, 'off');
  assert.equal(plan(app, {}, 'read-only').reason, 'read-only');
  assert.equal(plan(app, { folderAccessReadOnly: true }, 'read-only').mode, 'connect');
  assert.equal(plan(join(tmp, 'job')).mode, 'scratch');
  assert.equal(plan(join(tmp, 'job'), { folderAccess: 'off' }).mode, 'off');
  assert.equal(plan(join(home, 'Library', 'x')).reason, 'unsupported-location');
  const outside = join(tempDir(t), 'elsewhere');
  mkdirSync(outside);
  assert.equal(plan(outside, { folderAccess: 'home' }).reason, 'outside-home');
  const wide = plan(outside).candidates;
  assert.equal(wide[0], outside);
  assert.ok(!wide.includes('/') && wide.every(path => path.split('/').length > 2), 'never a top-level folder');
  assert.equal(plan('relative').mode, 'off');
  assert.equal(plan(undefined).mode, 'off');
});

test('images open in place only when the workspace and the connected folder both contain them', t => {
  const cwd = tempDir(t), other = tempDir(t);
  writeFileSync(join(cwd, 'a.png'), 'x');
  writeFileSync(join(other, 'secret.png'), 'x');
  symlinkSync(join(other, 'secret.png'), join(cwd, 'link.png'));
  assert.equal(canViewInPlace([{ relPath: 'a.png' }], { cwd, folder: cwd }), true);
  assert.equal(canViewInPlace([{ relPath: 'a.png' }], { cwd, folder: '' }), true);
  assert.equal(canViewInPlace([{ relPath: 'a.png' }], { cwd, folder: other }), false);
  assert.equal(canViewInPlace([{ relPath: 'a.png' }, { relPath: 'link.png' }], { cwd, folder: cwd }), false);
  assert.equal(canViewInPlace([{ relPath: 'a.png', hostMedia: true }], { cwd, folder: cwd }), false);
  symlinkSync(join(other, 'gone.png'), join(cwd, 'dangling.png'));
  assert.equal(canViewInPlace([{ relPath: 'dangling.png' }], { cwd, folder: cwd }), false);
  assert.equal(canViewInPlace([{ relPath: 'deleted.png' }], { cwd, folder: cwd }), false);
  assert.equal(canViewInPlace([], { cwd, folder: cwd }), false);
});

test('workspace comparison reports edits, new files, deletions and commits, and stays silent otherwise', async t => {
  const cwd = tempDir(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd });
  git('init', '-q');
  for (const name of ['a', 'b', 'dirty']) writeFileSync(join(cwd, name), 'one');
  git('add', '.'); git('commit', '-qm', 'x');
  writeFileSync(join(cwd, 'dirty'), 'already changed');
  const before = await snapshotWorkspace(cwd);
  assert.equal(diffWorkspace(before, await snapshotWorkspace(cwd)), null);
  writeFileSync(join(cwd, 'a'), 'two');
  rmSync(join(cwd, 'b'));
  writeFileSync(join(cwd, 'dirty'), 'changed once more');
  writeFileSync(join(cwd, '新 文件'), 'x');
  assert.deepEqual(diffWorkspace(before, await snapshotWorkspace(cwd)),
    { count: 4, files: ['a', 'b', 'dirty', '新 文件'], headChanged: false });
  git('add', '.'); git('commit', '-qm', 'y');
  assert.equal(diffWorkspace(before, await snapshotWorkspace(cwd)).headChanged, true);
  assert.equal(await snapshotWorkspace(tempDir(t)), null, 'not a repository');
  assert.equal(diffWorkspace(null, before), null);
});

// --- Native transaction ---------------------------------------------------------------------

const sent = { ok: true, submitted: true, started: true, sendState: 'confirmed' };
const absent = { folderState: 'absent', menuClosed: true, contextStable: true, folderSelectionAttempted: false };
function nativeDriver(helper, opts = {}) {
  const calls = [];
  const rt = {
    cachedWindow: { pid: 5500, windowId: 88, expectedStartUs: 1 }, isGuiLocked: () => true,
    async ensureIpPreflight() { return { ok: true }; },
    async withGuiLock(fn) { return fn(); },
    pasteboard: { async withImageOnPasteboard(img, fn) { return fn({ changeCount: 1, pasteboardName: 'general' }); } }
  };
  const driver = createNativeDriver(rt, {
    identityTimeoutMs: 5, identityIntervalMs: 1, ...opts,
    runHelper: async (cmd, args, extra) => {
      calls.push([cmd, args]);
      if (cmd === 'snapshot') return { ok: true, complete: true, md: '', draftLength: 0 };
      return helper(cmd, args, extra) ?? { ok: true, detached: true };
    }
  });
  return { driver, rt, calls, names: () => calls.map(c => c[0]).filter(c => c !== 'snapshot') };
}
const connectedAt = folder => ({ ok: true, folderConnected: true, connectedFolder: folder, folderSelectionAttempted: true,
  baselineAttachments: 0, baselineAttachmentKeys: [] });
const folders = ['/w/dev/app', '/w/dev', '/w'];

test('the message and images are chosen for the folder that was really connected', async () => {
  for (const folder of folders) {
    const seen = [];
    const { driver, calls, names } = nativeDriver((cmd, args) => {
      if (cmd === 'prepare') { assert.deepEqual(args.connectFolders, folders); return connectedAt(folder); }
      if (cmd === 'send') return sent;
    });
    const res = await driver.dispatchNewTask({ text: 'old', images: [{ relPath: 'a.png' }], connectFolders: folders,
      resolveDelivery: async path => { seen.push(path); return { text: 'new', images: [] }; } });
    assert.equal(res.connectedFolder, folder);
    assert.deepEqual(seen, [folder]);
    assert.deepEqual(names(), ['prepare', 'send'], 'nothing is pasted');
    const send = calls.find(c => c[0] === 'send')[1];
    assert.equal(send.text, 'new');
    assert.equal(send.expectFolder, folder);
  }
});

test('a folder outside the request is refused and nothing is sent', async () => {
  const { driver, names } = nativeDriver(cmd => cmd === 'prepare' ? connectedAt('/other') : undefined);
  await assert.rejects(driver.dispatchNewTask({ text: 't', connectFolders: folders,
    resolveDelivery: () => assert.fail('must not continue') }), { code: 'folder-mismatch' });
  assert.ok(!names().includes('send'));
});

test('without an authorised folder the task continues only on proof of a clean page', async () => {
  for (const clean of [true, false]) {
    const seen = [];
    const { driver, names } = nativeDriver(cmd => cmd === 'prepare'
      ? { ok: false, code: 'folder-not-authorized', ...absent, menuClosed: clean } : cmd === 'send' ? sent : undefined);
    const run = driver.dispatchNewTask({ text: 't', connectFolders: folders,
      resolveDelivery: async path => { seen.push(path); return { text: 'host', images: [] }; } });
    if (clean) assert.equal((await run).connectedFolder, '');
    else await assert.rejects(run, { code: 'folder-not-authorized' });
    assert.deepEqual(seen, clean ? [''] : []);
    assert.equal(names().includes('send'), clean);
  }
});

test('a task that stops between connecting and sending takes its folder off the new-chat page', async t => {
  await t.test('cancelled', async () => {
    const ac = new AbortController();
    const { driver, calls, names } = nativeDriver(cmd => cmd === 'prepare' ? connectedAt('/w') : undefined);
    await assert.rejects(driver.dispatchNewTask({ text: 't', connectFolders: folders, signal: ac.signal,
      resolveDelivery: async () => { ac.abort(); return { text: 't', images: [] }; } }), { code: 'ABORT_ERR' });
    assert.deepEqual(names(), ['prepare', 'detach-folder']);
    const detach = calls.at(-1)[1];
    assert.equal(detach.mode, 'new');
    assert.deepEqual(detach.folders, ['/w'], 'only the folder this task selected');
  });
  await t.test('brief could not be written', async () => {
    const { driver, names } = nativeDriver(cmd => cmd === 'prepare' ? connectedAt('/w') : undefined);
    await assert.rejects(driver.dispatchNewTask({ text: 't', connectFolders: folders,
      resolveDelivery: async () => { throw new Error('disk full'); } }), /disk full/);
    assert.deepEqual(names(), ['prepare', 'detach-folder']);
  });
  await t.test('send refused', async () => {
    const { driver, names } = nativeDriver(cmd => cmd === 'prepare' ? connectedAt('/w')
      : cmd === 'send' ? { ok: false, code: 'send-disabled', phase: 'before-send', uiMutated: true } : undefined);
    await assert.rejects(driver.dispatchNewTask({ text: 't', connectFolders: folders,
      resolveDelivery: async () => ({ text: 't', images: [] }) }));
    assert.equal(names().at(-1), 'detach-folder');
  });
  await t.test('left alone when the helper was lost before it could report a selection', async () => {
    let signal;
    const { driver, names } = nativeDriver((cmd, args, extra) => {
      if (cmd !== 'prepare') return;
      signal = extra.signal;
      throw Object.assign(new Error('timeout'), { code: 'helper-timeout' });
    });
    await assert.rejects(driver.dispatchNewTask({ text: 't', connectFolders: folders, signal: new AbortController().signal }), { code: 'helper-timeout' });
    assert.equal(signal, null, 'a selection in progress is never interrupted');
    assert.deepEqual(names(), ['prepare']);
  });
  await t.test('exact folder when the connection could not be confirmed', async () => {
    const { driver, calls } = nativeDriver(cmd => cmd === 'prepare'
      ? { ok: false, code: 'folder-connect-unconfirmed', uiMutated: true, folderSelectionAttempted: true, selectedFolder: '/w/dev' } : undefined);
    await assert.rejects(driver.dispatchNewTask({ text: 't', connectFolders: folders }), { code: 'folder-connect-unconfirmed' });
    assert.deepEqual(calls.at(-1)[1].folders, ['/w/dev']);
  });
  await t.test('left alone after an uncertain send, a folder the user chose, or in an existing conversation', async () => {
    const uncertain = nativeDriver(cmd => cmd === 'prepare' ? connectedAt('/w')
      : cmd === 'send' ? { ok: false, code: 'unknown', submissionUnconfirmed: true } : undefined);
    await assert.rejects(uncertain.driver.dispatchNewTask({ text: 't', connectFolders: folders,
      resolveDelivery: async () => ({ text: 't', images: [] }) }));
    assert.ok(!uncertain.names().includes('detach-folder'));

    const users = nativeDriver(cmd => cmd === 'prepare'
      ? { ok: false, code: 'folder-present', folderState: 'connected', folderSelectionAttempted: false } : undefined);
    await assert.rejects(users.driver.dispatchNewTask({ text: 't', connectFolders: folders }), { code: 'folder-present' });
    assert.deepEqual(users.names(), ['prepare']);

    const reply = nativeDriver(cmd => cmd === 'prepare' ? connectedAt('/w')
      : cmd === 'send' ? { ok: false, code: 'send-disabled', phase: 'before-send', uiMutated: true } : undefined);
    await reply.driver.replyToConversation({ convId: 'c', text: 't', connectFolders: folders,
      resolveDelivery: async () => ({ text: 't', images: [] }) });
    assert.ok(!reply.names().includes('detach-folder'));
  });
});

test('a folder that could not be taken off is handed to the next new task, once', async () => {
  let stuck = true;
  const { driver, calls } = nativeDriver(cmd => {
    if (cmd === 'prepare') return stuck
      ? { ok: false, code: 'folder-connect-unconfirmed', uiMutated: true, folderSelectionAttempted: true, selectedFolder: '/w' } : connectedAt('/w');
    if (cmd === 'detach-folder') return { ok: false, code: 'composer-unverified' };
    if (cmd === 'send') return sent;
  });
  const task = () => driver.dispatchNewTask({ text: 't', connectFolders: folders, resolveDelivery: async () => ({ text: 't', images: [] }) });
  await assert.rejects(task(), { code: 'folder-connect-unconfirmed' });
  stuck = false;
  await task();
  await task();
  assert.deepEqual(calls.filter(c => c[0] === 'prepare').map(c => c[1].leftoverFolders), [undefined, ['/w'], undefined]);
});

test('a failed paste names the image and the cause', async () => {
  let pasted = 0;
  const { driver } = nativeDriver(cmd => cmd === 'prepare' ? { ok: false, code: 'folder-not-authorized', ...absent, folderMenuRows: 0 }
    : cmd === 'paste-image' ? ++pasted < 3 ? { ok: true, pasteState: 'confirmed', attachmentCount: pasted, attachmentKeys: [] }
      : { ok: false, code: 'paste-unconfirmed', pasteState: 'unknown', phase: 'after-paste' } : undefined);
  const seen = [];
  await assert.rejects(driver.dispatchNewTask({ text: 't', connectFolders: folders, onFolder: (folder, info) => seen.push([folder, info.menuRows]),
    resolveDelivery: async () => ({ text: 't', images: ['a', 'b', 'c', 'd'] }) }),
  err => err.code === 'composer-cleanup-required' && err.causeCode === 'paste-unconfirmed' && err.pastedCount === 2 && /第 3 张/.test(err.message));
  assert.deepEqual(seen, [['', 0]]);
});

test('a follow-up inside the same task keeps the exact folder', async () => {
  const { driver, calls } = nativeDriver(cmd => cmd === 'prepare'
    ? { ...connectedAt('/w'), folderSelectionAttempted: false } : cmd === 'send' ? sent : undefined);
  const res = await driver.replyToConversation({ convId: 'c', text: 'go on', keepFolder: '/w', priorFolder: '/w', connectFolders: ['/w'] });
  assert.equal(res.ok, true);
  const prepare = calls.find(c => c[0] === 'prepare')[1];
  assert.equal(prepare.connectFolder, '/w');
  assert.equal(prepare.connectFolders, undefined);
  assert.equal(calls.find(c => c[0] === 'send')[1].text, 'go on');
});

test('plain tasks may leave a finished conversation that still has a folder, but not a page with user content', async () => {
  for (const [snap, ok] of [[{ newChat: false, leaveBlocked: '' }, true], [{ newChat: true, leaveBlocked: 'folder-present' }, false],
    [{ newChat: false, leaveBlocked: 'attachment-present' }, false], [{}, false]]) {
    let sends = 0;
    const rt = { cachedWindow: { pid: 1, windowId: 2, expectedStartUs: 1 }, isGuiLocked: () => true,
      async ensureIpPreflight() { return { ok: true }; }, async withGuiLock(fn) { return fn(); } };
    const driver = createNativeDriver(rt, { identityTimeoutMs: 5, identityIntervalMs: 1,
      runHelper: async cmd => {
        if (cmd === 'send') { sends++; return sent; }
        return { ok: true, complete: true, md: '', draftLength: 0, attachments: 0, folders: 1, ...snap };
      } });
    const run = driver.dispatchNewTask({ text: 'plain' });
    if (ok) await run; else await assert.rejects(run, { code: 'folder-present' });
    assert.equal(sends, ok ? 1 : 0);
  }
});

test('a follow-up is dropped when the answer arrives while the page is being prepared', async () => {
  let delivered = false;
  const { driver, names } = nativeDriver(cmd => {
    if (cmd === 'prepare') { delivered = true; return { ...connectedAt('/w'), folderSelectionAttempted: false }; }
  });
  await assert.rejects(driver.replyToConversation({ convId: 'c', text: 'go on', keepFolder: '/w', priorFolder: '/w', connectFolders: ['/w'],
    checkBeforeFollowup() { if (delivered) throw new Error('already delivered'); } }), /already delivered/);
  assert.deepEqual(names(), ['prepare']);
});

test('a conversation keeps its real folder on record when the task stops right after a switch', async () => {
  for (const stop of ['send refused', 'cancelled']) {
    let next = '/a', refuse = false;
    const ac = new AbortController(), recorded = [];
    const { driver, calls } = nativeDriver(cmd => {
      if (cmd === 'prepare') { if (refuse && stop === 'cancelled') ac.abort(); return connectedAt(next); }
      if (cmd === 'send') return refuse ? { ok: false, code: 'send-disabled', phase: 'before-send', uiMutated: true } : sent;
    });
    const reply = (priorFolder, signal) => driver.replyToConversation({ convId: 'c', text: 't', priorFolder, connectFolders: [next], signal,
      onFolder: folder => recorded.push(folder), resolveDelivery: async () => ({ text: 't', images: [] }) });
    assert.equal((await reply('')).ok, true);
    next = '/b'; refuse = true;
    if (stop === 'cancelled') await assert.rejects(reply('/a', ac.signal), { code: 'ABORT_ERR' });
    else assert.equal((await reply('/a')).ok, false);
    assert.deepEqual(recorded, ['/a', '/b']);
    refuse = false;
    assert.equal((await reply('/a')).code, 'folder-mismatch', 'the old folder is no longer valid');
    assert.equal((await reply('/b')).ok, true, 'the next turn continues from the new folder');
    assert.equal(calls.filter(c => c[0] === 'send').length, stop === 'cancelled' ? 2 : 3);
  }
});

// --- Task brief -----------------------------------------------------------------------------

const brief = extra => buildTaskBrief({
  taskId: 'gd', runId: 'r', turn: 1, cwd: '/ws', permission: 'read-only', nonce: 'n', promptNonce: 'p', runToken: 'tok',
  systemPrompt: '', prompt: 'Look.', outboxDir: '/o', resultPath: '/o/RESULT.md', donePath: '/o/DONE.json',
  progressPath: '/o/p.json', eventsPath: '/o/e.jsonl', ...extra
});

test('the brief only describes native file tools when Gemini really has them', () => {
  const images = [{ relPath: 'shots/a.png' }];
  for (const permission of ['read-only', 'workspace-write', 'workspace-exec', 'full-access']) {
    const host = brief({ permission, images });
    assert.equal(brief({ permission, images, fileAccess: 'host', connectedFolder: '' }), host);
    assert.match(host, /exclusively via `@tensa-host`/);
    for (const [fileAccess, connectedFolder] of [['connected', '/home/me'], ['scratch', '']]) {
      const text = brief({ permission, images, fileAccess, connectedFolder, viewInPlace: true });
      assert.doesNotMatch(text, /exclusively via `@tensa-host`/);
      assert.match(text, /不得浏览、读取、搜索或修改工作区以外的路径/);
      assert.match(text, /1\. "\/ws\/shots\/a\.png"/);
      assert.equal(/只读任务\*\*：除了向交付目录提交结果，禁止用任何工具/.test(text), permission === 'read-only');
      assert.equal(text.includes('/home/me'), fileAccess === 'connected');
      assert.doesNotMatch(text, /所有工作区操作都必须携带/, 'native tools must not receive the credential');
      for (const secret of ['~/.ssh', '~/.claude.json', '~/.kube', '~/.git-credentials']) assert.ok(text.includes(secret));
      assert.match(text, /软链接/);
      assert.ok(text.includes('/o/DONE.json') && text.includes('tok'), 'delivery contract stays');
    }
  }
});

// --- Whole turn -----------------------------------------------------------------------------

async function turn(t, { memoryIsolated, unconfirmed, extra, failSend, permission = 'workspace-exec', settings = {}, images = [], connect, during, turnNo = 1, prior, supplement }) {
  const root = tempDir(t), cwd = join(root, 'ws');
  mkdirSync(join(cwd, 'shots'), { recursive: true });
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  for (let i = 0; i < 10; i++) writeFileSync(join(cwd, 'shots', i + '.png'), Buffer.concat([png, Buffer.from([i])]));
  execFileSync('git', ['init', '-q'], { cwd });
  const paths = getDataPaths(join(root, 'data'));
  const events = [], calls = [];
  let out, lease;
  const readBrief = () => readFileSync(join(out, '..', 'TASK.md'), 'utf8');
  const done = data => {
    const nonce = readBrief().match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
    writeFileSync(join(out, 'DONE.json'), JSON.stringify({ task_id: 'gd', turn: turnNo, handoff_nonce: nonce, ...data }));
  };
  const submit = kind => async args => {
    const folder = args.connectFolders?.length ? connect?.(args.connectFolders) ?? '' : '';
    if (args.connectFolders) args.onFolder?.(folder, failSend && { menuRows: 3 });
    const delivery = args.resolveDelivery ? await args.resolveDelivery(folder) : { text: args.text, images: args.images };
    out = join(delivery.text.match(/\S+TASK\.md/)[0], '..', 'outbox');
    calls.push({ kind, folder, args, ...delivery, brief: readBrief() });
    await during?.(cwd, calls.length, calls);
    if (failSend) {
      throw Object.assign(new Error('paste failed'), failSend);
    }
    if (supplement && calls.length === 1) done({ status: 'input_required', requested_images: supplement });
    else { writeFileSync(join(out, 'RESULT.md'), 'verified'); done({ status: 'completed' }); }
    if (unconfirmed && calls.length === 1) throw Object.assign(new Error('lost'), { submissionUnconfirmed: true });
    return { ok: true, submitted: true, convId: 'conv', started: true, visionConnected: Boolean(folder), connectedFolder: folder };
  };
  const backend = createGeminiDesktopBackend({
    paths, thinkingReader: null, isScreenLocked: async () => false, notify() {},
    submissionVerify: { liveVerifyMs: 25, totalVerifyMs: 80, axProbeTimeoutMs: 30 },
    driver: { dispatchNewTask: submit('new'), replyToConversation: submit('reply'),
      async getSidebar() { return [{ convId: 'conv', title: calls[0]?.text.match(/\[GD:[^\]]+\]/)?.[0] ?? '', status: 'Ready' }]; } },
    adminClient: { paths: { eventsJsonl: join(root, 'log') }, async issueRun(spec) { lease = spec; return { run_token: 'abc', run_secret: 'def' }; },
      async renewRun() {}, async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; } },
    watchOutbox() { return Object.assign(new EventEmitter(), { close() {} }); }
  });
  const run = n => backend.execute({
    startFingerprint: { memoryIsolated }, sessionId: 'gd', runId: 'run' + n, turn: n, prompt: '看图', permission, model: 'neon', effectiveCwd: cwd, images,
    ...(n > 1 && { isResume: true, backendSessionId: 'conv' }),
    settings: { platforms: { 'gemini-desktop': { autoImages: true, folderAccess: 'workspace', ...settings, ...extra?.(cwd) } } },
    registerAbortHandler() {}, async onBackendSessionId() {}, async onUsage() {}, onEvent: e => events.push(e), onStatusLine() {}
  });
  return { result: await run(turnNo).catch(error => { if (!failSend) throw error; return error; }), lease, calls, events, cwd, paths, run: n => { turnNo = n; return run(n); } };
}
const dispatched = events => events.map(e => e.payload?.folderAccess ?? e.folderAccess ?? e.result?.folderAccess).find(Boolean)
  ?? JSON.parse(JSON.stringify(events).match(/"folderAccess":(\{[^}]*\})/)?.[1] ?? 'null');

test('a connected workspace opens every image in place, in one message', async t => {
  const { result, calls, events, cwd, lease } = await turn(t, { memoryIsolated: false, images: ['shots/'], connect: list => list[1] });
  assert.equal(lease.memoryIsolated, undefined);
  assert.equal(calls[0].args.memoryIsolated, undefined);
  assert.doesNotMatch(calls[0].brief, /无记忆盲审/);
  assert.equal(result.finalText, 'verified');
  assert.equal(calls.length, 1, 'ten images need no second batch');
  assert.deepEqual(calls[0].images, []);
  assert.match(calls[0].text, /工作区文件夹已连接/);
  for (let i = 0; i < 10; i++) assert.ok(calls[0].brief.includes(JSON.stringify(join(cwd, 'shots', i + '.png'))));
  assert.deepEqual(dispatched(events), { mode: 'connected', folder: join(cwd, '..') });
});

test('an unauthorised workspace pastes images in batches and keeps the host-only brief', async t => {
  const { result, calls, events } = await turn(t, { images: ['shots/'], settings: { tempImageView: false }, connect: () => '', supplement: ['shots/8.png', 'shots/9.png'] });
  assert.equal(result.finalText, 'verified');
  assert.deepEqual(calls.map(c => c.images.length), [8, 2]);
  assert.match(calls[0].brief, /exclusively via `@/);
  assert.doesNotMatch(calls[0].text, /已连接/);
  assert.deepEqual(dispatched(events), { mode: 'host', reason: 'not-authorized', suggest: [] });
});

test('a failure before Send still records the folder decision and the cause', async t => {
  const failSend = { code: 'composer-cleanup-required', causeCode: 'paste-unconfirmed', pastedCount: 2 };
  const { result, paths } = await turn(t, { connect: () => '', failSend });
  assert.equal(result.code, 'composer-cleanup-required');
  const file = execFileSync('find', [paths.geminiDir, '-name', 'dispatch.json'], { encoding: 'utf8' }).trim();
  const { metrics } = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(metrics.folderAccess, { mode: 'host', reason: 'not-authorized', menuRows: 3, suggest: [] });
  assert.deepEqual(metrics.failure, failSend);
});

test('read-only turns stay on the host by default', async t => {
  const { calls, events } = await turn(t, { permission: 'read-only', images: ['shots/0.png'], connect: () => assert.fail('must not connect') });
  assert.equal(calls[0].args.connectFolders, undefined);
  assert.deepEqual(calls[0].images, []);
  assert.match(calls[0].brief, /tensa-view-/);
  assert.deepEqual(dispatched(events), { mode: 'host', reason: 'read-only' });
});

test('a read-only turn with folder access reports workspace changes without failing', async t => {
  for (const change of [true, false]) {
    const { result, events } = await turn(t, { permission: 'read-only', settings: { folderAccessReadOnly: true }, connect: list => list[0],
      during: cwd => { if (change) writeFileSync(join(cwd, 'surprise.txt'), 'x'); } });
    assert.equal(result.status, 'completed');
    assert.equal(result.finalText.includes('surprise.txt'), change);
    assert.equal(events.some(e => e.payload?.code === 'workspace-changed'), change);
  }
});

test('a read-only turn that fell back to the host never blames the workspace changes on Gemini', async t => {
  const { result, events } = await turn(t, { permission: 'read-only', settings: { folderAccessReadOnly: true }, connect: () => '',
    during: cwd => writeFileSync(join(cwd, 'surprise.txt'), 'x') });
  assert.equal(result.finalText, 'verified');
  assert.ok(!events.some(e => e.payload?.code === 'workspace-changed'));
});

test('strict mode ignores the older image and relay folders too', async t => {
  const relay = tempDir(t);
  for (const permission of ['read-only', 'workspace-exec']) {
    const viaPrompt = await turn(t, { permission: 'workspace-exec', settings: { folderAccess: 'off', visionAutoConnect: true },
      extra: cwd => ({ visionFolders: [join(cwd, 'shots')] }) });
    assert.equal(viaPrompt.calls[0].args.visionFolder || '', '');
    const { calls } = await turn(t, { permission, images: ['shots/0.png'], settings: { folderAccess: 'off', relayFolders: [relay], visionFolders: [], visionAutoConnect: true } });
    assert.equal(calls[0].args.connectFolders, undefined);
    assert.equal(calls[0].args.visionFolder || '', '');
    assert.deepEqual(calls[0].images, []);
    assert.match(calls[0].brief, /tensa-view-/);
  }
});

test('narrowing the setting from the home folder makes the next turn select again', async t => {
  const binding = (access, now) => async () => {
    const first = await turn(t, { settings: { folderAccess: access }, connect: list => list.at(-1) });
    const file = execFileSync('find', [first.paths.geminiDir, '-name', 'vision-binding.json'], { encoding: 'utf8' }).trim();
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.access, access);
    writeFileSync(file, JSON.stringify({ ...saved, access: now }));
    await first.run(2);
    return first.calls[1].args.reselectFolder;
  };
  assert.equal(await binding('workspace', 'home')(), true);
  assert.equal(await binding('workspace', 'workspace')(), false);
});

test('a lost send receipt still records the folder of the conversation that was found', async t => {
  const first = await turn(t, { unconfirmed: true, connect: list => list[1] });
  await first.run(2);
  assert.equal(first.calls[1].args.priorFolder, join(first.cwd, '..'));
});

test('the next turn tells the driver which folder the conversation already has', async t => {
  const first = await turn(t, { connect: list => list[1] });
  assert.equal(first.calls[0].args.priorFolder || '', '');
  const again = await first.run(2);
  assert.equal(again.status, 'completed');
  assert.equal(first.calls[1].kind, 'reply');
  assert.equal(first.calls[1].args.priorFolder, join(first.cwd, '..'));
  assert.equal(first.calls[1].args.connectFolders[0], first.cwd);
});

test('folder access planner defaults to off and settings reject other values', () => {
  const settings = createDefaultSettings();
  assert.equal(planFolderAccess({ cwd: process.env.HOME }).mode, 'off');
  assert.equal(settings.platforms['gemini-desktop'].folderAccessReadOnly, false);
  const errors = patch => {
    const next = createDefaultSettings();
    Object.assign(next.platforms['gemini-desktop'], patch);
    const res = validateSettings(next);
    return JSON.stringify(res.errors ?? res);
  };
  for (const folderAccess of ['workspace', 'home', 'off']) assert.doesNotMatch(errors({ folderAccess }), /folderAccess/);
  assert.match(errors({ folderAccess: '/' }), /folderAccess must be/);
  assert.match(errors({ folderAccessReadOnly: 'yes' }), /folderAccessReadOnly must be/);
});

test('a folder left behind in another window is not taken off: there it may be the one the user chose', async () => {
  let stuck = true;
  const { driver, rt, calls } = nativeDriver(cmd => {
    if (cmd === 'prepare') return stuck
      ? { ok: false, code: 'folder-connect-unconfirmed', uiMutated: true, folderSelectionAttempted: true, selectedFolder: '/w' } : connectedAt('/w');
    if (cmd === 'detach-folder') return { ok: false, code: 'composer-unverified' };
    if (cmd === 'send') return sent;
  });
  const task = () => driver.dispatchNewTask({ text: 't', connectFolders: folders, resolveDelivery: async () => ({ text: 't', images: [] }) });
  await assert.rejects(task(), { code: 'folder-connect-unconfirmed' });
  stuck = false;
  rt.cachedWindow = { pid: 7700, windowId: 12, expectedStartUs: 2 };
  await task();
  assert.deepEqual(calls.filter(c => c[0] === 'prepare').map(c => c[1].leftoverFolders), [undefined, undefined]);
});

test('unconnected workspace and resumed turn each get a fresh temp view without a paste', async t => {
  const first = await turn(t, { images: ['shots/0.png'], connect: () => '' });
  await first.run(2);
  const roots = first.calls.map(call => {
    assert.deepEqual(call.images, []);
    assert.deepEqual(call.args.images, []);
    assert.doesNotMatch(call.text + call.args.text, /随附/);
    return call.brief.match(/tensa-view-[a-f0-9]{32}/)[0];
  });
  assert.equal(new Set(roots).size, 2);
});

async function runHomeFolderCase(t, {
  folderAccess = 'home',
  turnNo = 1,
  isScreenLocked = async () => false,
  signal,
  driver
}) {
  const root = tempDir(t);
  const fakeHome = join(root, 'home');
  const cwd = join(fakeHome, 'Dev', 'app');
  mkdirSync(cwd, { recursive: true });
  const prevHome = process.env.HOME;
  process.env.HOME = fakeHome;

  const paths = getDataPaths(join(root, 'data'));
  const events = [];
  const backend = createGeminiDesktopBackend({
    paths,
    thinkingReader: null,
    isScreenLocked,
    notify() {},
    submissionVerify: { liveVerifyMs: 25, totalVerifyMs: 80, axProbeTimeoutMs: 30 },
    driver: {
      async getSidebar() { return [{ convId: 'conv', title: '[GD:gd]', status: 'Ready' }]; },
      ...driver
    },
    adminClient: {
      paths: { eventsJsonl: join(root, 'log') },
      async issueRun() { return { run_token: 'abc', run_secret: 'def' }; },
      async renewRun() {},
      async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
    },
    watchOutbox() { return Object.assign(new EventEmitter(), { close() {} }); }
  });

  let result;
  let error = null;
  try {
    result = await backend.execute({
      sessionId: 'gd',
      runId: 'run' + turnNo,
      turn: turnNo,
      prompt: '检查代码',
      permission: 'workspace-exec',
      model: 'neon',
      effectiveCwd: cwd,
      images: [],
      ...(turnNo > 1 && { isResume: true, backendSessionId: 'conv' }),
      ...(signal && { signal }),
      settings: { platforms: { 'gemini-desktop': { autoImages: true, folderAccess } } },
      registerAbortHandler() {},
      async onBackendSessionId() {},
      async onUsage() {},
      onEvent: e => events.push(e),
      onStatusLine() {}
    });
  } catch (err) {
    error = err;
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
  const dispatchFile = execFileSync('find', [paths.geminiDir, '-name', 'dispatch.json'], { encoding: 'utf8' }).trim();
  const metrics = dispatchFile ? JSON.parse(readFileSync(dispatchFile, 'utf8')).metrics : null;
  return { result, error, events, metrics, fakeHome, cwd };
}

test('an early prepare failure such as selection-unconfirmed does not report not-authorized or suggest authorization', async t => {
  // Resume with folderAccess: 'home' fails at step 1 before folder check (no onFolder / resolveDelivery).
  const resumed = await runHomeFolderCase(t, {
    folderAccess: 'home',
    turnNo: 2,
    driver: {
      async replyToConversation() {
        return { ok: false, submitted: false, code: 'selection-unconfirmed', error: 'Selected conversation identity could not be confirmed' };
      }
    }
  });
  assert.equal(resumed.error?.code, 'selection-unconfirmed');
  assert.deepEqual(dispatched(resumed.events), { mode: 'host', reason: 'unchecked' });
  assert.equal('suggest' in dispatched(resumed.events), false);
  assert.deepEqual(resumed.metrics?.folderAccess, { mode: 'host', reason: 'unchecked' });

  // New task with folderAccess: 'workspace' failing early in prepare also stays unchecked without suggest.
  const fresh = await runHomeFolderCase(t, {
    folderAccess: 'workspace',
    turnNo: 1,
    driver: {
      async dispatchNewTask() {
        throw Object.assign(new Error('Selected conversation identity could not be confirmed'), { code: 'selection-unconfirmed' });
      }
    }
  });
  assert.equal(fresh.error?.code, 'selection-unconfirmed');
  assert.deepEqual(dispatched(fresh.events), { mode: 'host', reason: 'unchecked' });
  assert.equal('suggest' in dispatched(fresh.events), false);
  assert.deepEqual(fresh.metrics?.folderAccess, { mode: 'host', reason: 'unchecked' });
});

test('screen lock or abort before prepare finishes reports unchecked without suggest', async t => {
  const locked = await runHomeFolderCase(t, {
    folderAccess: 'home',
    turnNo: 2,
    isScreenLocked: async () => true,
    driver: {
      async replyToConversation() { assert.fail('must not call replyToConversation while screen is locked'); }
    }
  });
  assert.equal(locked.error, null);
  assert.equal(locked.result?.errorCode, 'screen-locked');
  assert.deepEqual(dispatched(locked.events), { mode: 'host', reason: 'unchecked' });
  assert.equal('suggest' in dispatched(locked.events), false);

  const ac = new AbortController();
  const aborted = await runHomeFolderCase(t, {
    folderAccess: 'home',
    turnNo: 1,
    signal: ac.signal,
    driver: {
      async dispatchNewTask() {
        ac.abort();
        throw Object.assign(new Error('Cancelled before Gemini native prepare'), { code: 'ABORT_ERR' });
      }
    }
  });
  assert.equal(aborted.error?.code, 'ABORT_ERR');
  assert.deepEqual(dispatched(aborted.events), { mode: 'host', reason: 'unchecked' });
  assert.equal('suggest' in dispatched(aborted.events), false);
});

test('abort after the folder menu check preserves authorization evidence before resolveDelivery', async t => {
  const ac = new AbortController();
  const aborted = await runHomeFolderCase(t, {
    signal: ac.signal,
    driver: {
      async dispatchNewTask(args) {
        args.onFolder('', { menuRows: 3 });
        ac.abort();
        throw Object.assign(new Error('Cancelled after Gemini native prepare'), { code: 'ABORT_ERR' });
      }
    }
  });
  const expected = { mode: 'host', reason: 'not-authorized', menuRows: 3, suggest: [aborted.fakeHome] };
  assert.equal(aborted.error?.code, 'ABORT_ERR');
  assert.deepEqual(dispatched(aborted.events), expected);
  assert.deepEqual(aborted.metrics?.folderAccess, expected);
});

test('resume abort preserves a hard folder-not-authorized receipt', async t => {
  const ac = new AbortController();
  const aborted = await runHomeFolderCase(t, {
    turnNo: 2, signal: ac.signal,
    driver: {
      async replyToConversation() {
        ac.abort();
        return { ok: false, submitted: false, code: 'folder-not-authorized' };
      }
    }
  });
  assert.equal(aborted.error?.code, 'ABORT_ERR');
  assert.deepEqual(dispatched(aborted.events), {
    mode: 'host', reason: 'not-authorized', suggest: [aborted.fakeHome]
  });
});

test('a hard folder-not-authorized refusal from prepare still reports not-authorized with suggest', async t => {
  const refused = await runHomeFolderCase(t, {
    folderAccess: 'home',
    turnNo: 1,
    driver: {
      async dispatchNewTask() {
        throw Object.assign(new Error('Folder missing from authorized folders'), { code: 'folder-not-authorized' });
      }
    }
  });
  assert.equal(refused.error?.code, 'folder-not-authorized');
  assert.deepEqual(dispatched(refused.events), {
    mode: 'host',
    reason: 'not-authorized',
    suggest: [refused.fakeHome]
  });
  assert.deepEqual(refused.metrics?.folderAccess, {
    mode: 'host',
    reason: 'not-authorized',
    suggest: [refused.fakeHome]
  });
});

test('a genuine unauthorized fallback via resolveDelivery still reports not-authorized with suggest', async t => {
  const okRun = await runHomeFolderCase(t, {
    folderAccess: 'home',
    turnNo: 1,
    driver: {
      async dispatchNewTask(args) {
        args.onFolder?.('', { menuRows: 2 });
        const delivery = await args.resolveDelivery('');
        const taskMd = delivery.text.match(/\S+TASK\.md/)[0];
        const out = join(taskMd, '..', 'outbox');
        const nonce = readFileSync(taskMd, 'utf8').match(/Handoff Nonce\*\*: `([^`]+)`/)[1];
        writeFileSync(join(out, 'RESULT.md'), 'verified');
        writeFileSync(join(out, 'DONE.json'), JSON.stringify({ task_id: 'gd', turn: 1, handoff_nonce: nonce, status: 'completed' }));
        return { ok: true, submitted: true, convId: 'conv', started: true, visionConnected: false, connectedFolder: '' };
      }
    }
  });
  assert.equal(okRun.error, null);
  assert.equal(okRun.result?.status, 'completed');
  assert.deepEqual(dispatched(okRun.events), {
    mode: 'host',
    reason: 'not-authorized',
    menuRows: 2,
    suggest: [okRun.fakeHome]
  });

  const failedSend = await runHomeFolderCase(t, {
    folderAccess: 'home',
    turnNo: 1,
    driver: {
      async dispatchNewTask(args) {
        args.onFolder?.('', { menuRows: 2 });
        await args.resolveDelivery('');
        throw Object.assign(new Error('paste failed'), { code: 'composer-cleanup-required', causeCode: 'paste-unconfirmed', pastedCount: 1 });
      }
    }
  });
  assert.equal(failedSend.error?.code, 'composer-cleanup-required');
  assert.deepEqual(dispatched(failedSend.events), {
    mode: 'host',
    reason: 'not-authorized',
    menuRows: 2,
    suggest: [failedSend.fakeHome]
  });
});

for (const turnNo of [1, 2]) {
  test('disabled authorized folder uses host without a new authorization suggestion, turn ' + turnNo, async t => {
    const { driver, names } = nativeDriver(cmd => cmd === 'prepare'
      ? { ...absent, ok: false, code: 'folder-unavailable', folderMenuRows: 1 }
      : { ok: false, code: 'draft-present', phase: 'before-send', submitted: false });
    const run = await runHomeFolderCase(t, { turnNo, driver: {
      dispatchNewTask: driver.dispatchNewTask, replyToConversation: driver.replyToConversation
    } });
    assert.deepEqual(names(), ['prepare', 'send']);
    assert.equal(run.error?.code, 'draft-present');
    const expected = { mode: 'host', reason: 'folder-unavailable', menuRows: 1 };
    assert.deepEqual(dispatched(run.events), expected);
    assert.deepEqual(run.metrics.folderAccess, expected);
  });
}

test('disabled folder with incomplete cleanup proof cannot downgrade or suggest reauthorization', async t => {
  const { driver, names } = nativeDriver(() => ({
    ...absent, ok: false, code: 'folder-unavailable', menuClosed: false
  }));
  const run = await runHomeFolderCase(t, { driver: { dispatchNewTask: driver.dispatchNewTask } });
  assert.equal(run.error?.code, 'folder-unavailable');
  assert.deepEqual(names(), ['prepare']);
  assert.deepEqual(dispatched(run.events), { mode: 'host', reason: 'folder-unavailable' });
});

test('isolated desktop overrides folder settings and restricts the issued lease and brief', async t => {
  const { calls, lease } = await turn(t, { memoryIsolated: true, permission: 'full-access',
    settings: { folderAccess: 'home', folderAccessReadOnly: true, visionAutoConnect: true, relayFolders: [tempDir(t)] } });
  assert.equal(lease.memoryIsolated, true);
  assert.ok(lease.allowedTools.includes('fs_read'));
  for (const name of ['mac_open', 'run_shell', 'job_start']) assert.ok(!lease.allowedTools.includes(name));
  assert.equal(calls[0].args.memoryIsolated, true);
  assert.equal(calls[0].args.connectFolders, undefined);
  assert.ok(!calls[0].args.visionFolder);
  assert.match(calls[0].brief, /^# 无记忆盲审/);
});

test('isolated pictures travel as private copies, never through the clipboard or a folder', { skip: process.platform !== 'darwin' }, async t => {
  const seen = [];
  const { result, calls, cwd } = await turn(t, { memoryIsolated: true, permission: 'read-only', images: ['shots/'], supplement: ['shots/8.png', 'shots/9.png'],
    settings: { folderAccess: 'home', folderAccessReadOnly: true, visionAutoConnect: true, relayFolders: [tempDir(t)] },
    during(_, __, calls) {
      const brief = readFileSync(calls.at(-1).text.match(/\S+TASK\.md/)[0], 'utf8');
      const copies = [...brief.matchAll(/"(\/private\/tmp\/[^"]+)"/g)].map(m => m[1]);
      seen.push(copies.map(path => readFileSync(path)));
    } });
  assert.equal(result.finalText, 'verified');
  assert.equal(calls.length, 2);
  for (const [i, call] of calls.entries()) {
    assert.deepEqual(call.images, [], 'nothing is left to paste');
    assert.equal(call.args.connectFolders, undefined);
    assert.ok(!call.args.visionFolder);
    assert.match(call.brief, /^# 无记忆盲审/);
    assert.match(call.brief, /本轮图片除外/);
    assert.deepEqual(seen[i], (i ? [8, 9] : [0, 1, 2, 3, 4, 5, 6, 7]).map(n => readFileSync(join(cwd, 'shots', n + '.png'))));
  }
});

test('an isolated run copies only the named picture and removes the copy afterwards', { skip: process.platform !== 'darwin' }, async t => {
  let batch, files;
  const { result } = await turn(t, { memoryIsolated: true, permission: 'read-only', images: ['shots/3.png'],
    during(_, __, calls) {
      const brief = readFileSync(calls.at(-1).text.match(/\S+TASK\.md/)[0], 'utf8');
      const [copy, ...others] = [...brief.matchAll(/"(\/private\/tmp\/[^"]+)"/g)].map(m => m[1]);
      assert.deepEqual(others, []);
      // The run's own directory below /private/tmp, with everything in it.
      batch = copy.split('/').slice(0, 4).join('/');
      files = readdirSync(batch, { recursive: true, withFileTypes: true }).filter(f => !f.isDirectory()).map(f => join(f.parentPath, f.name));
      assert.deepEqual(files, [copy]);
    } });
  assert.equal(result.finalText, 'verified');
  assert.equal(files.length, 1);
  assert.equal(existsSync(batch), false);
});

test('isolated text-only new and resumed turns require absence proof under the native lock', async () => {
  for (const method of ['dispatchNewTask', 'replyToConversation']) {
    const { driver, calls, names } = nativeDriver(cmd => cmd === 'prepare'
      ? { ok: true, ...absent, baselineAttachments: 0, baselineAttachmentKeys: [] } : sent);
    await driver[method]({ convId: 'c', text: 'review', memoryIsolated: true });
    assert.deepEqual(names(), ['prepare', 'send']);
    assert.equal(calls.find(([cmd]) => cmd === 'send')[1].expectFolder, '');
  }
});

test('isolated prepare refusal preserves before-send evidence when folder remains connected', async () => {
  const { driver, names } = nativeDriver(() => ({
    ok: true, folderConnected: true, connectedFolder: '/tmp/demo-ws', folderClean: false, menuClosed: true
  }));
  await assert.rejects(
    () => driver.dispatchNewTask({ text: 'review', memoryIsolated: true }),
    err => err?.ok === false && err?.code === 'folder-mismatch' && err?.phase === 'before-send' && err?.submitted === false && err?.uiMutated === false
  );
  assert.deepEqual(names(), ['prepare']);
});

test('C7: memoryIsolated run with folderAccess workspace records reason memory-isolated, while explicit off stays disabled', async t => {
  const ws = await turn(t, { memoryIsolated: true, permission: 'workspace-exec', settings: { folderAccess: 'workspace' } });
  assert.deepEqual(dispatched(ws.events), { mode: 'host', reason: 'memory-isolated' });

  const off = await turn(t, { memoryIsolated: true, permission: 'workspace-exec', settings: { folderAccess: 'off' } });
  assert.deepEqual(dispatched(off.events), { mode: 'host', reason: 'disabled' });
});
