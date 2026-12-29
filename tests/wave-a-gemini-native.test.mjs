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
import { DesktopRuntime } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { checkLauncherPreflightAsync } from '../src/backends/gemini-desktop/desktop-preflight.mjs';
import { PasteboardGuard } from '../src/backends/gemini-desktop/memory-pasteboard.mjs';
import { snapshotImagesForUpload } from '../src/backends/gemini-desktop/native-attach.mjs';

const offline = 'cua-daemon-unavailable';
const win = { pid: 111, windowId: 22 };

function temporary(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave-a-native-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stubProcess(t, method, fn) {
  const mock = t.mock.method(childProcess, method, fn);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

function guards(root) {
  const launcherAppPath = join(root, 'Custom Gemini.app'), aiTzFile = join(root, 'ai-tz');
  mkdirSync(launcherAppPath);
  writeFileSync(aiTzFile, 'UTC');
  return { launcherAppPath, requireTunPrefix: '198.18.', aiTzFile, exec: async () => 'utun4: flags=8051\n\tinet 198.18.123.234 netmask' };
}

test('a superseded AX probe cannot poison the cache or the next timeout', async t => {
  const first = Promise.withResolvers();
  let count = 0;
  const backend = createGeminiDesktopBackend({paths:getDataPaths(temporary(t)), driver:{},
    adminClient:{health:async()=>({ok:true})},probeServices:{
      desktopVersion:async()=>'1', verifyHelper:()=>({ok:true}), runProbe:async()=>{
        if(++count===1)return first.promise;
        if(count===2)return {ok:true,axTrusted:true,observerCapable:true};
        throw Object.assign(Error('slow'),{timedOut:true});
      }
    }});
  const old = backend.probe();
  const fresh = await backend.probe({}, {forceRefresh:true});
  assert.equal(fresh.available,true);
  first.resolve({ok:true,axTrusted:false});
  assert.equal((await old).available,false);
  assert.equal((await backend.probe()).available,true);
  assert.equal(count,2);
  assert.equal((await backend.probe({}, {forceRefresh:true})).capabilityDetails.observer,true);
});
test('cold launch bypasses cached preflight and requires a valid 198.18.x.x address', async t => {
  const options = guards(temporary(t));
  assert.equal((await checkLauncherPreflightAsync(options)).ok, true);
  for (const ip of ['198.19.0.1', '198.18.0.256', '198.18.1.1x', '192.168.1.2']) {
    await assert.rejects(checkLauncherPreflightAsync({ ...options, exec: async () => 'utun4: flags=8051\n\tinet ' + ip + ' netmask' }),
      { code: 'clash-tun-down' });
  }
  const driver = new DesktopRuntime({ checkPreflight: () => checkLauncherPreflightAsync(options) });
  await driver.ensureIpPreflight();
  options.exec = async () => 'inet 10.0.0.1 netmask';
  driver._findGeminiAppPidsAsync = async () => [];
  const native = createNativeDriver(driver, {launchApp:assert.fail,runHelper:async()=>({ok:true,candidates:[]})});
  await assert.rejects(native.dispatchNewTask({text:'cold launch'}), {code:'clash-tun-down'});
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
  const driver = new DesktopRuntime();
  const targetPool = [win, { pid: 222, windowId: 44 }];
  const targetByTag = new Map();
  const seen = [];
  const both = Promise.withResolvers();
  let count = 0;
  driver.dispatchNewTask = ({ shortTag }) => driver.withGuiLock(async () => {
    const pinnedWindow = targetByTag.get(shortTag) ?? targetPool.shift();
    targetByTag.set(shortTag, pinnedWindow);
    driver.cachedWindow = { pid: 999, windowId: 999 };
    driver.notifySubmitted(null,pinnedWindow);
    return {ok:true,submitted:true,started:true,convId:'chat'};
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

for (const phase of ['preflight', 'lost-prepare', 'after-attach', 'menu-press']) {
  test('relay cleanup and quarantine on ' + phase, async t => {
    const rt = new DesktopRuntime();
    rt.cachedWindow = win;
    const calls = [];
    const driver = createNativeDriver(rt, {runHelper:async cmd=>{
      calls.push(cmd);
      if(cmd === 'prepare') {
        if(phase === 'lost-prepare') throw Object.assign(Error('lost'),{code:'prepare-failed'});
        if(phase === 'menu-press') return {ok:false, code:'vision-unconfirmed',folderSelectionAttempted:true,uiMutated:true};
        return {ok:true,folderConnected:true,folderSelectionAttempted:true,connectedFolder:fixture.folder};
      }
      if(cmd === 'detach-folder')return {ok:false,code:'folder-detach-failed'};
      return {ok:false,phase:'before-send',code:'draft-present',uiMutated:false};
    }});
    const fixture = backendFixture(t,driver);
    makeImage(fixture.cwd);
    rt.ensureIpPreflight = async () => {
      assert.equal(readdirSync(fixture.folder).length,1);
      if(phase==='preflight')throw Object.assign(Error('TUN down'),{code:'clash-tun-down'});
    };
    const code = {'preflight':'clash-tun-down','lost-prepare':'prepare-failed','after-attach':'draft-present','menu-press':'vision-unconfirmed'}[phase];
    await assert.rejects(fixture.execute('relaycase',{images:['file.png']}),{code});
    assert.deepEqual(calls.filter(c=>c!=='detach-folder'),phase==='preflight'?[]:phase==='after-attach'?['prepare','send']:['prepare']);
    assert.deepEqual(readdirSync(fixture.folder),[]);
    assert.equal(readdirSync(fixture.locks).length,phase==='preflight'?0:1);
  });
}
