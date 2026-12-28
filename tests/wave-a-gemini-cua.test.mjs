import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDataPaths } from '../src/shared/constants.mjs';
import { extractBlockerFromRun } from '../src/shared/blocker.mjs';
import { createGeminiDesktopBackend } from '../src/backends/gemini-desktop/index.mjs';
import { CuaGeminiDriver, checkLauncherPreflightAsync } from '../src/backends/gemini-desktop/cua-driver.mjs';
import { compatReport } from '../src/backends/gemini-desktop/cua-compat.mjs';
import { buildNewTaskScript } from '../src/backends/gemini-desktop/cua-scripts.mjs';
import { PasteboardGuard } from '../src/backends/gemini-desktop/memory-pasteboard.mjs';
import { snapshotImagesForUpload } from '../src/backends/gemini-desktop/native-attach.mjs';

const offline = 'cua-daemon-unavailable';
const win = { pid: 111, windowId: 22 };
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

function temporary(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave-a-cua-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stubProcess(t, method, fn) {
  const mock = t.mock.method(childProcess, method, fn);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

function driverFixture() {
  const driver = new CuaGeminiDriver({
    cuaBin: process.execPath, checkPreflight: async () => ({ ok: true }),
    sleep: async () => {}, readSelectedConversation: async () => null
  });
  driver.cachedWindow = { ...win };
  driver.cursorDisabled = true;
  driver.findMainWindow = async () => ({ ...win, windowId: 33 });
  return driver;
}

test('empty stdout and daemon diagnostics are pre-script failures, with bounded redacted stderr', async t => {
  const driver = driverFixture();
  let reason;
  stubProcess(t, 'execFile', (_bin, _args, _opts, done) => {
    queueMicrotask(() => done(Error('failed'), '', reason + ' /Users/private/socket token=topsecret'));
    return {};
  });
  for (reason of ['daemon is not running', 'failed to connect to daemon socket', 'socket connect failed']) {
    await assert.rejects(driver.callCua('run_script', { script: 'sensitive' }), err => {
      assert.equal(err.code, offline);
      assert.equal(err.beforeScript, true);
      assert.ok(err.message.includes(reason));
      assert.doesNotMatch(err.message, /private|sensitive|topsecret/);
      return true;
    });
  }
});

test('only a proven pre-script outage retries once, refreshing both window and cursor', async t => {
  const driver = driverFixture();
  const delays = [], tools = [];
  driver.sleep = async ms => {
    assert.equal(driver.cachedWindow, null);
    assert.equal(driver.cursorDisabled, false);
    delays.push(ms);
  };
  let restored = false;
  stubProcess(t, 'execFile', (_bin, [, tool], _opts, done) => {
    tools.push(tool);
    const stdin = new PassThrough();
    stdin.once('data', input => {
      if (tool !== 'run_script') return done(null, '{}', '');
      if (restored && JSON.parse(input).script.includes('windowId: 33'))
        return done(null, '{"value":{"ok":true,"submitted":true}}', '');
      done(Error('failed'), '', 'daemon is not running');
    });
    return { stdin };
  });
  const run = pinnedWindow => driver._execScriptUnlocked('return {};', { submitsPrompt: true, pinnedWindow });
  const safe = err => err.code === offline && err.beforeScript && !err.submissionUnconfirmed;
  await assert.rejects(run(), safe);
  assert.deepEqual(tools, ['run_script', 'set_agent_cursor_enabled', 'run_script']);
  assert.deepEqual(delays, [300]);
  assert.equal(driver.cachedWindow, null);
  assert.equal(driver.cursorDisabled, false);
  tools.length = 0;
  await assert.rejects(run(win), safe);
  assert.deepEqual(tools, ['set_agent_cursor_enabled', 'run_script']);
  assert.deepEqual(delays, [300]);
  driver.cachedWindow = win;
  restored = true;
  assert.equal((await run()).submitted, true);
  assert.deepEqual(delays, [300, 300]);
});

test('unclear failures preserve diagnostics but never replay a possible Send', async t => {
  const driver = driverFixture();
  let output, reason, calls = 0;
  stubProcess(t, 'execFile', (_bin, _args, _opts, done) => {
    calls++;
    done(Error('failed'), output, reason);
    return {};
  });
  for (const [stdout, stderr, expected] of [
    ['', 'transport closed ' + 'x'.repeat(800), /transport closed/],
    ['partial', 'ECONNREFUSED run_token=secret123', /ECONNREFUSED/],
    ['', 'click_send response lost, socket connect failed', /click_send/],
    ['{}', 'protocol failure prompt=do-not-log', /protocol failure/],
    ['{"error":{"op":"click","message":"returned -25204"}}', 'daemon is not running', /click AX -25204/]
  ]) {
    output = stdout;
    reason = stderr;
    const count = calls;
    await assert.rejects(driver.dispatchNewTask({ text: 'do-not-log' }), err => {
      assert.equal(err.code, 'cua-script-failed');
      assert.equal(err.submissionUnconfirmed, true);
      assert.match(err.message, expected);
      assert.doesNotMatch(err.message, /secret123|do-not-log/);
      assert.ok(err.message.length <= 300);
      return true;
    });
    assert.equal(calls, count + 1);
  }
});

test('missing and contradictory Send receipts cannot trigger a retry', async () => {
  for (const value of [null, {}, { ok: true }, { ok: false, submitted: true },
    { ok: false, submitted: false, code: 'pre-send-ax-error', stage: 'click_send', transient: true }]) {
    const driver = driverFixture();
    let calls = 0;
    driver.callCua = async () => { calls++; return { value }; };
    await assert.rejects(driver.dispatchNewTask({ text: 'test' }), { submissionUnconfirmed: true });
    assert.equal(calls, 1);
  }
});

test('focusConversation -25204 retries before reply, then writes and presses Send once', async () => {
  const driver = driverFixture();
  let reads = 0, writes = 0, sends = 0;
  const receipts = [];
  const app = {
    async getState() {
      if (!reads++) throw Error('AXUIElementCopyAttributeValue returned -25204');
      return { tree_markdown: [
        '- [1] AXWindow "Gemini — target"',
        '- [2] AXButton (target) [id=sidebar.conversation.c_test, selected]',
        '- [3] AXTextArea (Reply)', '- [4] AXButton (Send) [id=send_button]'
      ].join('\n') };
    },
    async setValue() { writes++; },
    async click(index) { assert.equal(index, 4); sends++; }
  };
  driver.callCua = async (_tool, { script }) => {
    const value = await new AsyncFunction('cua', script)({ getApp: async () => app });
    receipts.push(value);
    return { value };
  };
  const res = await driver.replyToConversation({ convId: 'c_test', text: 'hello' });
  assert.equal(res.submitted, true);
  assert.deepEqual([receipts.length, writes, sends], [2, 1, 1]);
  assert.deepEqual(receipts[0], {
    ok: false, submitted: false, transient: true, code: 'pre-send-ax-error',
    stage: 'focus_conversation', axCode: '-25204', error: 'AXUIElementCopyAttributeValue returned -25204'
  });
});

test('unsuccessful New chat hotkey stops before touching the old composer', async () => {
  const script = buildNewTaskScript({ text: 'hello', shortTag: 'x', modelLabel: '' });
  for (const failure of [{ ok: false }, { error: 'denied' }, false]) {
    let reads = 0;
    const result = await new AsyncFunction('app', script)({
      async getState() { reads++; return { tree_markdown: '- [1] AXWindow "Gemini — old"' }; },
      async hotkey(keys) { assert.deepEqual(keys, ['cmd', 'shift', 'o']); return failure; }
    });
    assert.deepEqual([reads, result.code, result.stage, result.submitted], [1, 'pre-send-ax-error', 'open_new_chat', false]);
  }
});

function guards(root) {
  const launcherAppPath = join(root, 'Custom Gemini.app'), aiTzFile = join(root, 'ai-tz');
  mkdirSync(launcherAppPath);
  writeFileSync(aiTzFile, 'UTC');
  return { launcherAppPath, requireTunPrefix: '198.18.', aiTzFile, exec: async () => 'utun4: flags=8051\n\tinet 198.18.123.234 netmask' };
}

function probeFixture(t, driver, services = {}) {
  const root = temporary(t);
  return createGeminiDesktopBackend({
    sessionStateReader: { async read() { return { ok: true, ready: true, locked: false, displayAsleep: false }; } },
    paths: getDataPaths(root), driver, nativeDriver: { isNativeAvailable: () => true },
    adminClient: { async health() { return { ok: true }; } },
    probeServices: {
      desktopVersion: async () => '1', cuaInstalled: () => true, guardOptions: guards(root),
      verifyHelper: () => ({ ok: true }), runProbe: async () => ({ ok: true, axTrusted: true }),
      ...services
    }
  });
}

test('CUA mode requires a responsive daemon, auto gracefully falls back to native, native skips it, no launch or focus', async t => {
  const calls = [];
  const backend = probeFixture(t, {
    async callCua(...args) { calls.push(args); }
  }, {
    async probeCuaCompat() { return compatReport(null, { errors: ['daemon is not running'] }); }
  });
  for (const desktopDriver of ['native', 'auto', 'cua']) {
    const result = await backend.probe({ desktopDriver });
    assert.equal(result.available, desktopDriver !== 'cua');
    if (desktopDriver === 'native') assert.equal(result.checks.cuaDaemon, undefined);
    else if (desktopDriver === 'auto') {
      assert.equal(result.activeDriver, 'native');
      assert.equal(result.coverage, 'full');
      assert.equal(result.checks.cuaOptional?.installed, true);
      assert.equal(result.checks.cuaOptional?.active, false);
    } else {
      assert.deepEqual(result.checks.cuaDaemon, { ok: false, error: 'daemon is not running' });
      assert.match(result.error, /cua-daemon-unavailable/);
    }
  }
  assert.deepEqual(calls, []);
});

test('forced probe supersedes a pending one and stale completion cannot poison cache', async t => {
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  let probes = 0;
  const backend = probeFixture(t, {}, { async probeCuaDaemon() {
    if (++probes === 1) { started.resolve(); return pending.promise; }
    return { ok: false, error: 'socket connect failed' };
  } });
  const first = backend.probe({ desktopDriver: 'cua' });
  await started.promise;
  const fresh = await backend.probe({ desktopDriver: 'cua' }, { forceRefresh: true });
  assert.equal(fresh.available, false);
  pending.resolve({ ok: true });
  assert.equal((await first).available, true);
  assert.equal((await backend.probe({ desktopDriver: 'cua' })).available, false);
  assert.equal(probes, 2);
});

test('cold launch bypasses cached preflight and requires a valid 198.18.x.x address', async t => {
  const options = guards(temporary(t));
  assert.equal((await checkLauncherPreflightAsync(options)).ok, true);
  for (const ip of ['198.19.0.1', '198.18.0.256', '198.18.1.1x', '192.168.1.2']) {
    await assert.rejects(checkLauncherPreflightAsync({ ...options, exec: async () => 'utun4: flags=8051\n\tinet ' + ip + ' netmask' }),
      { code: 'clash-tun-down' });
  }
  const driver = new CuaGeminiDriver({ checkPreflight: () => checkLauncherPreflightAsync(options) });
  await driver.ensureIpPreflight();
  options.exec = async () => 'inet 10.0.0.1 netmask';
  driver.callCua = async () => ({ windows: [] });
  driver._findGeminiAppPidsAsync = async () => [];
  driver._launchAndTrackPluginPid = async () => assert.fail('must not launch');
  await assert.rejects(driver.findMainWindow({ launchIfMissing: true }), { code: 'clash-tun-down' });
});

test('daemon failures cannot become blocker questions', () => {
  assert.equal(extractBlockerFromRun({ status: 'input_required', errorCode: offline, finalText: 'Retry?' }), null);
});

function makeImage(dir) {
  const path = join(dir, 'file.png');
  writeFileSync(path, Buffer.from('89504e470d0a1a0a00000000', 'hex'));
  return path;
}

test('paste error keeps its identity, reason and clipboard restoration result', async t => {
  const root = temporary(t);
  const [img] = snapshotImagesForUpload([{ absPath: makeImage(root), relPath: 'file.png' }], join(root, 'stage'));
  let status;
  stubProcess(t, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    child.stdin.once('finish', () => {
      child.stdout.end(status + '\n');
      child.emit('close', 0);
    });
    child.stdout.write('ready\n');
    return child;
  });
  const guard = new PasteboardGuard();
  for (status of ['restored', 'clipboard-changed', 'clipboard-restore-failed']) {
    const failure = Object.assign(Error('paste failed'), { code: 'attachment-not-detected' });
    await assert.rejects(guard.withImageOnPasteboard(img, async () => { throw failure; }),
      err => err === failure && err.clipboardRestoreStatus === status && err.code === 'attachment-not-detected');
  }
  await assert.rejects(guard.withImageOnPasteboard(img, async () => true), { code: 'clipboard-restore-failed' });
});

function backendFixture(t, driver, thinkingReader = null) {
  const root = temporary(t);
  const paths = getDataPaths(join(root, 'data'));
  const cwd = join(root, 'project'), folder = join(root, 'relay');
  mkdirSync(cwd);
  mkdirSync(folder, { mode: 0o700 });
  const deliveries = new Map();
  const backend = createGeminiDesktopBackend({
    paths, driver, thinkingReader, isScreenLocked: async () => false, notify() {},
    adminClient: {
      paths: { eventsJsonl: join(root, 'events') },
      async issueRun({ outboxDir, delivery }) {
        deliveries.set(outboxDir, delivery);
        return { run_token: 'token', run_secret: 'secret' };
      },
      async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
    },
    watchOutbox(dir, callback) {
      setImmediate(() => {
        writeFileSync(join(dir, 'DONE.json'), JSON.stringify({
          ...deliveries.get(dir), result_markdown: 'done', status: 'completed'
        }));
        callback('change', 'DONE.json');
      });
      return Object.assign(new EventEmitter(), { close() {} });
    }
  });
  function execute(id, opts = {}) {
    return backend.execute({
      sessionId: id, runId: 'run-' + id, turn: 1, prompt: 'test', model: 'active', permission: 'read-only',
      effectiveCwd: cwd, settings: { platforms: { 'gemini-desktop': { maxConcurrent: 2, relayFolders: [folder],
        ...(opts.images && { tempImageView: false, folderAccess: 'workspace' }) } } },
      registerAbortHandler() {}, async onUsage() {}, async onBackendSessionId() {}, onStatusLine() {}, onEvent() {},
      ...opts
    });
  }
  return { cwd, folder, locks: join(paths.geminiDir, '.relay-locks', 'gemini-relay-locks'), execute };
}

test('parallel thinking pollers retain the actual pinned targets after cache overwrite and eviction', {timeout: 5000}, async t => {
  const driver = driverFixture();
  const targetPool = [win, { pid: 222, windowId: 44 }];
  const targetByTag = new Map();
  const seen = [];
  const both = Promise.withResolvers();
  let count = 0;
  driver.callCua = async () => ({ value: { ok: true, submitted: true, started: true, convId: 'chat' } });
  driver.dispatchNewTask = ({ shortTag }) => driver.withGuiLock(async () => {
    const pinnedWindow = targetByTag.get(shortTag) ?? targetPool.shift();
    targetByTag.set(shortTag, pinnedWindow);
    driver.cachedWindow = { pid: 999, windowId: 999 };
    return driver._execScriptUnlocked('return {};', { pinnedWindow, submitsPrompt: true });
  });
  const fixture = backendFixture(t, driver, async ({ shortTag, pid, windowId }) => {
    seen.push([shortTag, { pid, windowId }]);
    return { ok: false };
  });
  const results = await Promise.all(['runone', 'runtwo'].map(id => fixture.execute(id, {
    async onBackendSessionId() {
      if (++count === 2) { driver.cachedWindow = null; both.resolve(); }
      await both.promise;
    }
  })));
  assert.deepEqual(results.map(r => r.status), ['completed', 'completed']);
  assert.equal(new Set(seen.map(([tag]) => tag)).size, 2);
  for (const [tag, target] of seen) assert.deepEqual(target, targetByTag.get(tag));
});

for (const phase of ['preflight', 'daemon', 'after-attach']) {
  test('relay cleanup when dispatch fails at ' + phase, async t => {
    const driver = driverFixture();
    const fixture = backendFixture(t, driver);
    makeImage(fixture.cwd);
    let runs = 0;
    driver.ensureIpPreflight = async () => {
      assert.equal(readdirSync(fixture.folder).length, 1);
      if (phase === 'preflight') throw Object.assign(Error('TUN down'), { code: 'clash-tun-down' });
    };
    driver.callCua = async tool => {
      if (tool === 'set_agent_cursor_enabled') return {};
      if (++runs === 1 && phase === 'after-attach')
        return { value: { ok: true, prepared: true, expectedFolder: 'relay' } };
      throw Object.assign(Error('daemon is not running'), { code: offline, beforeScript: true });
    };
    const request = fixture.execute('relaycase', { images: ['file.png'] });
    if (phase === 'preflight') {
      await assert.rejects(request, { code: 'clash-tun-down' });
      assert.equal(runs, 0);
    } else {
      const result = await request;
      assert.equal(result.status, 'failed');
      assert.equal(result.errorCode, offline);
      assert.match(result.errorMessage, /daemon is not running/);
      assert.equal(runs, 2);
    }
    assert.deepEqual(readdirSync(fixture.folder), []);
    assert.equal(readdirSync(fixture.locks).length, phase === 'after-attach' ? 1 : 0);
  });
}

test('an AX failure during the folder menu press quarantines the slot without attempting Send', async t => {
  const driver = driverFixture();
  const fixture = backendFixture(t, driver);
  makeImage(fixture.cwd);
  const presses = [];
  const app = {
    async getState() {
      return {
        tree_markdown: '- [0] AXWindow "Gemini — New chat"\n- [1] AXTextArea (Assign a task)\n- [2] AXButton (Folders)',
        snapshot_id: 's1',
        elements: [
          { role: 'AXTextArea', element_index: 1, value: '' },
          { role: 'AXMenu', element_index: 3 },
          { role: 'AXMenuItem', title: 'relay', value: fixture.folder, element_index: 4,
            element_token: 's1:4', parent_index: 3, actions: ['AXPress'] }
        ]
      };
    },
    async click(index) {
      presses.push(index);
      if (index === 's1:4') throw Error('AX returned -25204');
    }
  };
  driver.callCua = async (_tool, { script }) => ({
    value: await new AsyncFunction('cua', script)({ getApp: async () => app, sleep: async () => {} })
  });
  await assert.rejects(fixture.execute('menucase', { images: ['file.png'] }), { code: 'vision-unconfirmed' });
  assert.deepEqual(presses, [2, 's1:4']);
  assert.equal(readdirSync(fixture.locks).length, 1);
});

test('an unresponsive injected daemon probe is bounded to 1500ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers();
  const backend = probeFixture(t, {}, { probeCuaDaemon() {
    started.resolve();
    return new Promise(() => {});
  } });
  const probe = backend.probe({ desktopDriver: 'cua' });
  await started.promise;
  t.mock.timers.tick(1500);
  const result = await probe;
  assert.equal(result.available, false);
  assert.match(result.checks.cuaDaemon.error, /timed out/);
});
