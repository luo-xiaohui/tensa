import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { DesktopRuntime, dispatchContext } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { submitWithTransientRetry } from '../src/backends/gemini-desktop/busy-wait.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { pickNewConversation } from '../src/backends/gemini-desktop/ax-parsers.mjs';
import { probeLauncherGuards } from '../src/backends/gemini-desktop/desktop-preflight.mjs';
import { PasteboardGuard } from '../src/backends/gemini-desktop/memory-pasteboard.mjs';
import { trackLaunchPids } from '../src/backends/gemini-desktop/desktop-recovery.mjs';
const win = { pid: 12345, windowId: 22 };
const checkPreflight = async () => ({ ok: true, checkedAt: Date.now(), launcherAppPath: '/Applications/Gemini Launcher.app' });
const snapshot = { ok: true, complete: true, md: '', draftLength: 0 };
const sent = { ok: true, submitted: true, started: true, sendState: 'confirmed' };
const safe = { ok: false, phase: 'before-send', code: 'tree-incomplete', uiMutated: false, fallbackSafe: true };
function runtime() {
  const rt = new DesktopRuntime({ checkPreflight });
  rt.setCachedWindow(win);
  return rt;
}

test('P0-1 native snapshot retries only safe reads and preserves the final reason', async () => {
  for (const [flags, reason] of [[{ timedOut: true }, 'timed-out'], [{ truncated: true }, 'truncated'], [{}, 'incomplete']]) {
    const waits = [];
    const driver = createNativeDriver(runtime(), {
      sleep: async ms => waits.push(ms),
      runHelper: async cmd => {
        assert.equal(cmd, 'snapshot');
        return { ...snapshot, complete: false, ...flags };
      }
    });
    await assert.rejects(driver.dispatchNewTask({ text: 'test' }), {
      code: 'tree-incomplete', reason, message: /辅助功能树/, uiMutated: false
    });
    assert.deepEqual(waits, [], 'pre-send must release the GUI lock immediately');
    await assert.rejects(driver.getSidebar(), { code: 'tree-incomplete' });
    assert.deepEqual(waits, [250, 600], 'read-only sidebar still retries');
  }
  let calls = 0;
  const driver = createNativeDriver(runtime(), {
    runHelper: async () => { calls++; return { ...safe, uiMutated: true }; }
  });
  await assert.rejects(driver.dispatchNewTask({ text: 'test' }), { code: 'tree-incomplete', uiMutated: true });
  assert.equal(calls, 1);
});

test('P0-1 transient snapshot recovers before one Send and cancellation interrupts backoff', async () => {
  const calls = [], rt = runtime();
  const driver = createNativeDriver(rt, {
    identityTimeoutMs: 0, sleep: async () => {},
    runHelper: async cmd => {
      calls.push(cmd);
      return calls.length === 1 ? safe : cmd === 'send' ? sent : snapshot;
    }
  });
  const waits = [];
  const result = await submitWithTransientRetry({
    attempt: () => driver.dispatchNewTask({ text: 'test' }),
    sleep: async ms => { assert.equal(rt.isGuiLocked(), false); waits.push(ms); }
  });
  assert.equal(waits.length, 1);
  assert.ok(waits[0] >= 1500 && waits[0] <= 2500);
  assert.ok(result.submitted);
  assert.deepEqual(calls, ['snapshot', 'snapshot', 'send']);
  const ac = new AbortController();
  const cancelled = createNativeDriver(runtime(), {
    runHelper: async () => { setImmediate(() => ac.abort()); return safe; }
  });
  await assert.rejects(submitWithTransientRetry({
    attempt: () => cancelled.dispatchNewTask({ text: 'test', signal: ac.signal }), signal: ac.signal
  }), { code: 'ABORT_ERR' });
});

test('P0-4 lost relay preparation receipt locks the slot without replay', async () => {
  for (const failure of ['ETIMEDOUT', 'ABORT_ERR', 'exit', 'empty', 'malformed', 'pre-send-ax-error']) {
    let calls = 0, attached = 0;
    const driver = createNativeDriver(runtime(), {runHelper:async cmd => {
      assert.equal(cmd,'prepare');
      calls++;
      if (failure === 'pre-send-ax-error') return {ok:false,code:failure,uiMutated:false};
      throw Object.assign(Error(failure), {code:failure});
    }});
    const relay = {folder:'/relay',markAttached(){attached++;}};
    await assert.rejects(dispatchContext.run({ relay }, () => driver.dispatchNewTask({
      text: 'test', visionFolder: relay.folder, requireVisionFolder: true
    })));
    assert.equal(calls, 1);
    assert.equal(attached, failure === 'pre-send-ax-error' ? 0 : 1);
  }
});

test('P0-1/P1-1 Swift preserves a complete tree and verifies the same pressable menu item before Paste', () => {
  const src = readFileSync(new URL('../src/backends/gemini-desktop/gemini-native-driver.swift', import.meta.url), 'utf8');
  assert.match(src, /poll\(2\.5\)[\s\S]*?let candidate = w\.read\(until: end\)\s+guard candidate\.complete[^\n]*\s+t = candidate/);
  assert.match(src, /clampedMaxElements\(maxElements\)[\s\S]*?maxElements \* 2/);
  const paste = src.slice(src.indexOf('func pasteImage('), src.indexOf('func send(_ a:'));
  assert.match(paste, /finalMenu = w\.menuTree[\s\S]*findContextPasteItem\(in: finalMenu.nodes\)[\s\S]*CFEqual\(item, finalMenu.elements\[j\]\)[\s\S]*press\(finalMenu.elements\[j\]\)/);
  assert.match(src, /if case \.disabled = match/);
  assert.match(src, /if candidates\.contains\(prior\)[\s\S]*?try removeFolder[\s\S]*?try connect/);
});

test('P1-2 full directory binding survives prepare and only a fresh selection can replace a namesake', async () => {
  for (const [prior, selected, ok] of [['/a/photos', false, false], ['', false, false],
    ['/a/photos', true, true], ['/b/./photos/', false, true]]) {
    const calls = [];
    const driver = createNativeDriver(runtime(), {

      runHelper: async (cmd, args) => {
        calls.push(cmd);
        if (cmd === 'prepare') {
          assert.equal(args.connectFolder, '/b/photos');
          return { ok: true, folderConnected: true, connectedFolder: 'photos', folderSelectionAttempted: selected,
            baselineAttachments: 0, baselineAttachmentKeys: [] };
        }
        assert.equal(args.expectFolder, '/b/photos');
        return sent;
      }
    });
    const result = await driver.replyToConversation({ convId: 'mine', text: 'test', priorFolder: prior, visionFolder: '/b/photos/' });
    assert.equal(result.ok, ok);
    assert.deepEqual(calls, ok ? ['prepare', 'send'] : ['prepare']);
    if (ok) assert.equal(result.connectedFolder, '/b/photos');
  }
});

test('P1-3 a sole new conversation carrying another explicit GD tag never wins', () => {
  const pick = (...titles) => pickNewConversation(titles.map((title, i) => ({ convId: String(i), title })), new Set(), 'mine', true);
  assert.equal(pick('[GD:theirs] title'), null);
  assert.equal(pick('[GD:mine] [GD:theirs]'), null);
  assert.equal(pick('[GD:theirs]', '[GD:mine]').convId, '1');
  assert.equal(pick('untagged').convId, '0');
  const foreign = new Set();
  for (const title of ['[GD:theirs]', 'renamed']) {
    assert.equal(pickNewConversation([{ title, convId: 'same' }], new Set(), 'mine', true, foreign), null);
  }
});

function clipboardChild() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kills: [] });
  child.kill = signal => child.kills.push(signal);
  return child;
}
test('P1-4 lease expiry ignores late ready and a stuck restore escalates TERM to KILL, releasing GUI', async () => {
  for (const late of [true, false]) {
    const rt = runtime(), child = clipboardChild();
    const guard = new PasteboardGuard({ spawnImpl: () => child, verifyImage() {},
      leaseTimeoutMs: 20, restoreTimeoutMs: 10, killGraceMs: 10 });
    let pasted = 0;
    child.stdin.once('finish', () => child.stdout.write('ready 99\n'));
    const result = rt.withGuiLock(() => guard.withImageOnPasteboard({}, async () => { pasted++; }));
    if (!late) child.stdout.write('ready 11\nready 12\n');
    await assert.rejects(result, { code: late ? 'clipboard-helper-timeout' : 'clipboard-restore-failed' });
    assert.equal(pasted, late ? 0 : 1);
    assert.deepEqual(child.kills, ['SIGTERM', 'SIGKILL']);
    assert.equal(rt.isGuiLocked(), false);
  }
});

test('P1-5 optional directory downgrade requires positive proof of clean menu dismissal', async () => {
  for (const extra of [{menuClosed:false},{contextStable:false},{folderSelectionAttempted:true},{folderState:'unknown'},{}]) {
    let sends=0;
    const driver = createNativeDriver(runtime(), {identityTimeoutMs:5,identityIntervalMs:1,runHelper:async cmd=>{
      if(cmd==='prepare')return {ok:false,code:'folder-not-authorized',folderState:'absent',contextStable:true,
        menuClosed:true,folderSelectionAttempted:false,...extra};
      if(cmd==='snapshot')return snapshot;
      assert.equal(cmd,'send');
      sends++;
      return sent;
    }});
    const run=driver.dispatchNewTask({text:'test',visionFolder:'/photos'});
    if(Object.keys(extra).length)await assert.rejects(run,{code:'folder-not-authorized'});
    else assert.ok((await run).submitted);
    assert.equal(sends,Object.keys(extra).length?0:1);
  }
});
test('P1-6 post-send identity polling cannot repopulate a cleared window for text or media', async () => {
  for (const media of [false, true]) {
    const rt = runtime(), version = rt.cachedWindowVersion;
    let submitted = false;
    const driver = createNativeDriver(rt, { runHelper: async cmd => {
      if (cmd === 'prepare') return { ok: true, folderConnected: true, folderSelectionAttempted: true,
        connectedFolder: '/photos', baselineAttachments: 0, baselineAttachmentKeys: [] };
      if (cmd === 'send') { submitted = true; return sent; }
      if (!submitted) return snapshot;
      rt.clearCachedWindow();
      return { ...snapshot, md: '- [2] AXButton ([GD:x] My task) [id=sidebar.conversation.new]' };
    } });
    const result = await driver.dispatchNewTask({ text: 'test', shortTag: 'x', visionFolder: media ? '/photos' : '' });
    assert.equal(result.convId, 'new');
    assert.ok(rt.cachedWindowVersion > version);
    assert.equal(rt.cachedWindow, null);
  }
});

test('P1-7 multiple new PIDs permanently revoke attribution even across polls', async () => {
  for (const first of [[12], [12, 13]]) {
    const rt = runtime();
    rt._readProcessStartTimeAsync = async () => 'start';
    rt._readProcessStartUs = () => 12;
    const launch = { beforeSet: new Set([11]), tracked: new Set() };
    for (const list of [first, [11, 12, 13], [12]]) await trackLaunchPids(rt, launch, list);
    assert.equal(rt.pluginLaunchedPids.size, 0);
    assert.equal(launch.tracked.size, 0);
  }
});

test('P1-7 failed native launch baseline allows discovery only', async () => {
  const rt = runtime();
  rt.clearCachedWindow();
  let launched = false;
  rt._findGeminiAppPidsAsync = async () => { if (!launched) throw Error('pgrep'); return [win.pid]; };
  rt._readProcessStartTimeAsync = async () => 'start';
  const driver = createNativeDriver(rt, {
    identityTimeoutMs: 0, launchApp: async () => { launched = true; },
    runHelper: async cmd => {
      if (cmd === 'discover') return { ok: true, candidates: !launched ? [] : [
        { ...win, title: 'Gemini — Same', width: 800, height: 600, hasComposer: true, hasSidebar: true }
      ] };
      return cmd === 'send' ? sent : snapshot;
    }
  });
  assert.ok((await driver.dispatchNewTask({ text: 'test' })).submitted);
  assert.equal(rt.pluginLaunchedPids.size, 0);
});

test('P1-8 TUN address must match the interface block and octet boundaries', async () => {
  for (const [out, prefix, ok] of [
    ['utun1: flags=8051\n inet 198.18.1.1', '198.18.', true],
    ['tun0: flags=8051\n inet 198.18.1.1', '198.18.1.1', true],
    ['tun0: flags=8051\n inet 198.18.1.10', '198.18.1.1', false],
    ['tun0: flags=8051\n inet 198.180.1.1', '198.18', false],
    ['utun1: flags=8051\n inet 10.1.1.1\nen0: flags=8863\n inet 198.18.1.1', '198.18.', false],
    ['en0: flags=8863\n description: utun2\n inet 198.18.1.1', '198.18.', false]
  ]) {
    const { clashTun } = await probeLauncherGuards({ requireTunPrefix: prefix, exec: async () => out });
    assert.equal(clashTun.ok, ok, out);
  }
});

test('P1-8 preflight waiters recheck changed guards on stale success or failure', async () => {
  for (const reject of [false, true]) {
    const pending = Promise.withResolvers(), seen = [];
    const rt = new DesktopRuntime({ checkPreflight: async opts => {
      seen.push(opts.requireTunPrefix);
      if (seen.length === 1) return pending.promise;
      return { ...opts, checkedAt: Date.now() };
    } });
    const requests = [rt.ensureIpPreflight(), rt.ensureIpPreflight()];
    rt.updateLaunchGuards({ requireTunPrefix: '198.18.' });
    if (reject) pending.reject(Error('stale')); else pending.resolve({ checkedAt: Date.now() });
    for (const result of await Promise.all(requests)) assert.equal(result.requireTunPrefix, '198.18.');
    assert.deepEqual(seen, ['', '198.18.']);
  }
});

test('P1-9 keepFolder follow-up reuses the verified binding natively without requiring priorFolder', async () => {
  const calls = [];
  const driver = createNativeDriver(runtime(), {

    runHelper: async (cmd, args) => {
      calls.push(cmd);
      if (cmd === 'prepare') {
        assert.equal(args.priorFolder, '/b/photos');
        assert.equal(args.connectFolder, '/b/photos');
        return {
          ok: true, folderConnected: true, connectedFolder: '/b/photos', folderSelectionAttempted: false,
          baselineAttachments: 0, baselineAttachmentKeys: []
        };
      }
      assert.equal(args.expectFolder, '/b/photos');
      return sent;
    }
  });
  const r = await driver.replyToConversation({ convId: 'mine', text: 't', keepFolder: '/b/photos' });
  assert.equal(r.ok, true);
  assert.deepEqual(calls, ['prepare', 'send']);
});
