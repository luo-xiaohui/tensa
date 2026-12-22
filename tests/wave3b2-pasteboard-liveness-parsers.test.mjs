import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { PasteboardGuard, parsePasteboardStatus } from '../src/backends/gemini-desktop/memory-pasteboard.mjs';
import { ClipboardCoordinator } from '../src/mac-agent-host/mac-native.mjs';
import { snapshotImagesForUpload } from '../src/backends/gemini-desktop/native-attach.mjs';
import { probeProcessIdentity, watchProcessIdentity } from '../src/backends/gemini-desktop/process-liveness.mjs';
import { createConversationIdentity } from '../src/backends/gemini-desktop/conversation-identity.mjs';
import {
  assertClashTunUp,
  checkLauncherPreflight,
  checkLauncherPreflightAsync,
  isTunHeaderUpAndRunning,
  normalizeTz,
  readTimezoneFileAsync,
  readTimezoneFileSync
} from '../src/backends/gemini-desktop/cua-preflight.mjs';
import {
  assertConfiguredRecoveryLauncher,
  recoverDeadlockedGemini,
  recoverMissingWindow
} from '../src/backends/gemini-desktop/cua-recovery.mjs';
import { buildStopScript } from '../src/backends/gemini-desktop/cua-scripts.mjs';
import {
  detectAttachmentError,
  parseConversationState,
  pickNewConversation
} from '../src/backends/gemini-desktop/cua-ax-parsers.mjs';
import { QuotaGuard, parseQuotaError, parseQuotaResetAt } from '../src/core/quota-guard.mjs';
import { kernelProcessInfo } from '../src/shared/peer-auth.mjs';

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

// Valid 1x1 red PNG
const VALID_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tensa-w3b2-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

function makeStagedPng(dir, name = 'dot.png') {
  const src = join(dir, name);
  writeFileSync(src, VALID_1X1_PNG);
  const [img] = snapshotImagesForUpload([{ absPath: src, relPath: name }], join(dir, 'stage-' + randomBytes(4).toString('hex')));
  return img;
}

function jxaPasteboard(script, arg) {
  return execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script, JSON.stringify(arg)], {
    encoding: 'utf8',
    timeout: 10_000
  }).trim();
}

function setNamedPasteboardText(name, text, extraTypes = []) {
  jxaPasteboard(`
    ObjC.import('AppKit');
    function run(argv) {
      const req = JSON.parse(argv[0]);
      const pb = $.NSPasteboard.pasteboardWithName(req.name);
      pb.clearContents;
      const item = $.NSPasteboardItem.alloc.init;
      item.setStringForType(req.text, 'public.utf8-plain-text');
      for (const extra of req.extraTypes) {
        item.setDataForType($(extra.value).dataUsingEncoding($.NSUTF8StringEncoding), extra.type);
      }
      const arr = $.NSMutableArray.array;
      arr.addObject(item);
      pb.writeObjects(arr);
      return String(pb.changeCount);
    }
  `, { name, text, extraTypes });
}

function readNamedPasteboardText(name) {
  return jxaPasteboard(`
    ObjC.import('AppKit');
    function run(argv) {
      const req = JSON.parse(argv[0]);
      const pb = $.NSPasteboard.pasteboardWithName(req.name);
      const s = pb.stringForType('public.utf8-plain-text');
      return s && !s.isNil() ? ObjC.unwrap(s) : '';
    }
  `, { name });
}

function uniquePbName() {
  return `com.tensa.w3b2.test.${process.pid}.${randomBytes(5).toString('hex')}`;
}

// ============================================================================
// 1. [P0-5] memory-pasteboard.mjs (real macOS named pasteboard + coordinator)
// ============================================================================

test('P0-5 real named pasteboard: survives SIGTERM mid-lease and restores original text', async t => {
  const dir = makeTempDir(t);
  const img = makeStagedPng(dir);
  const pbName = uniquePbName();
  setNamedPasteboardText(pbName, 'keep-after-sigterm');

  let spawnedChild = null;
  const guard = new PasteboardGuard({
    pasteboardName: pbName,
    spawnImpl: (cmd, args, opts) => {
      assert.equal(cmd, '/bin/sh');
      assert.equal(opts.detached, true);
      assert.equal(args[2], '_', 'must pass _ as $0 placeholder for sh -c');
      spawnedChild = spawn(cmd, args, opts);
      return spawnedChild;
    }
  });

  const res = await guard.withImageOnPasteboard(img, async lease => {
    assert.ok(Number.isInteger(lease.changeCount));
    assert.ok(spawnedChild?.pid > 0);
    // Send SIGTERM to the detached helper; trap "" TERM must protect it!
    spawnedChild.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 80));
    return 'pasted-ok';
  });

  assert.equal(res, 'pasted-ok');
  assert.equal(readNamedPasteboardText(pbName), 'keep-after-sigterm');
});

test('P0-5 real named pasteboard: writeObjects failure force-restores backup and does not swallow clipboard-write-failed', async t => {
  const dir = makeTempDir(t);
  const img = makeStagedPng(dir);
  const pbName = uniquePbName();
  setNamedPasteboardText(pbName, 'must-restore-on-write-fail');

  const guard = new PasteboardGuard({ pasteboardName: pbName, simulateWriteFail: true });
  await assert.rejects(
    guard.withImageOnPasteboard(img, async () => { assert.fail('paste must not run on write failure'); }),
    err => err.code === 'clipboard-write-failed' && err.clipboardRestoreStatus === 'restored'
  );
  assert.equal(readNamedPasteboardText(pbName), 'must-restore-on-write-fail');

  // Dual-dimension parser priority: clipboard-restore-failed overrides clipboard-write-failed
  assert.deepEqual(parsePasteboardStatus('clipboard-write-failed:restored'), {
    valid: true, primaryCode: 'clipboard-write-failed', writeStatus: 'clipboard-write-failed', restoreStatus: 'restored'
  });
  assert.deepEqual(parsePasteboardStatus('clipboard-write-failed:clipboard-restore-failed'), {
    valid: true, primaryCode: 'clipboard-restore-failed', writeStatus: 'clipboard-write-failed', restoreStatus: 'clipboard-restore-failed'
  });
});

test('P0-5 real named pasteboard: skips dynamic UTI errors while preserving core text, and rejects sensitive pasteboard without reading', async t => {
  const dir = makeTempDir(t);
  const img = makeStagedPng(dir);

  // Dynamic UTI alongside core text
  const pbDyn = uniquePbName();
  setNamedPasteboardText(pbDyn, 'core-text-with-dyn', [
    { type: 'dyn.ah62d4rv4ge80c55g', value: 'ephemeral-dyn' }
  ]);
  const guardDyn = new PasteboardGuard({ pasteboardName: pbDyn });
  assert.equal(await guardDyn.withImageOnPasteboard(img, async () => 'ok'), 'ok');
  assert.equal(readNamedPasteboardText(pbDyn), 'core-text-with-dyn');

  // Sensitive marker (ConcealedType) in pass 1 rejects immediately with clipboard-protected
  const pbSecret = uniquePbName();
  setNamedPasteboardText(pbSecret, 'top-secret-password', [
    { type: 'org.nspasteboard.ConcealedType', value: '' }
  ]);
  const guardSecret = new PasteboardGuard({ pasteboardName: pbSecret });
  await assert.rejects(
    guardSecret.withImageOnPasteboard(img, async () => { assert.fail('must not paste protected clipboard'); }),
    { code: 'clipboard-protected' }
  );
  assert.equal(readNamedPasteboardText(pbSecret), 'top-secret-password');
});

test('P0-5 real named pasteboard: never overwrites user new clipboard content written during lease', async t => {
  const dir = makeTempDir(t);
  const img = makeStagedPng(dir);
  const pbName = uniquePbName();
  setNamedPasteboardText(pbName, 'old-content');

  const guard = new PasteboardGuard({ pasteboardName: pbName });
  await assert.rejects(
    guard.withImageOnPasteboard(img, async () => {
      // Simulate user copying something new while lease is active
      setNamedPasteboardText(pbName, 'user-brand-new-copy');
      return 'done';
    }),
    { code: 'clipboard-changed' }
  );
  assert.equal(readNamedPasteboardText(pbName), 'user-brand-new-copy');
});

test('P0-5 PasteboardGuard: _draining prevents overlapping leases and integrates clipboardCoordinator', async () => {
  const events = [];
  let spawnCount = 0;
  const children = [];
  const coordinator = {
    async acquire() { events.push('coord:acquire'); return 'tok'; },
    async release(tok) { events.push(`coord:release:${tok}`); }
  };
  const guard = new PasteboardGuard({
    verifyImage() {},
    clipboardCoordinator: coordinator,
    spawnImpl: () => {
      const idx = ++spawnCount;
      events.push(`spawn:${idx}`);
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
      children.push(child);
      child.stdin.once('finish', () => {
        setTimeout(() => {
          child.stdout.end('restored\n');
          events.push(`close:${idx}`);
          child.emit('close', 0);
        }, 25);
      });
      setImmediate(() => child.stdout.write(`ready ${idx}\n`));
      return child;
    }
  });

  const p1 = guard.withImageOnPasteboard({}, async () => { events.push('paste:1'); return 1; });
  const p2 = guard.withImageOnPasteboard({}, async () => { events.push('paste:2'); return 2; });
  assert.deepEqual(await Promise.all([p1, p2]), [1, 2]);
  assert.ok(events.indexOf('close:1') < events.indexOf('spawn:2'), 'second lease must wait for first helper close');
  assert.equal(events[0], 'coord:acquire');
  assert.equal(events.at(-1), 'coord:release:tok');
});

// ============================================================================
// 2. [P0-4] process-liveness.mjs & conversation-identity.mjs
// ============================================================================

test('P0-4 probeProcessIdentity distinguishes alive, replaced, exited, and unknown', () => {
  const info = { pid: 99999, startUs: 1_700_000_000_000_000, uid: 501 };
  assert.equal(probeProcessIdentity(info, { probeInfo: () => ({ startUs: info.startUs, uid: 501 }) }), 'alive');
  assert.equal(probeProcessIdentity(info, { probeInfo: () => ({ startUs: info.startUs + 1, uid: 501 }) }), 'replaced');
  assert.equal(probeProcessIdentity(info, { probeInfo: () => ({ startUs: info.startUs, uid: 502 }) }), 'replaced');
  assert.equal(probeProcessIdentity(info, {
    probeInfo: () => null,
    killFn: () => { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; }
  }), 'exited');
  assert.equal(probeProcessIdentity(info, {
    probeInfo: () => null,
    killFn: () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; }
  }), 'unknown');
  assert.equal(probeProcessIdentity(info, {
    probeInfo: () => { throw new Error('addon crash'); }
  }), 'unknown');
});

test('P0-4 watchProcessIdentity: detects real child exit <=2s, detects PID reuse, and shares 1 poller across 6 watchers', async () => {
  // 6 concurrent watchers sharing 1 underlying poller
  let probeCalls = 0;
  let currentStartUs = 1000;
  const mockProbe = () => {
    probeCalls += 1;
    return { startUs: currentStartUs, uid: 501 };
  };
  const notified = [];
  const watchers = [];
  for (let i = 0; i < 6; i++) {
    watchers.push(watchProcessIdentity({ pid: 424242, startUs: 1000, uid: 501 }, {
      intervalMs: 40,
      confirmCount: 2,
      probeInfo: mockProbe,
      onChange: ev => notified.push({ i, ...ev })
    }));
  }
  await new Promise(r => setTimeout(r, 95));
  const callsWhileAlive = probeCalls;
  assert.ok(callsWhileAlive >= 1 && callsWhileAlive <= 4, `expected shared single poller, got ${callsWhileAlive} calls`);
  assert.equal(notified.length, 0);

  // Trigger PID reuse (startUs changes)
  currentStartUs = 2000;
  await new Promise(r => setTimeout(r, 150));
  assert.equal(notified.length, 6);
  for (const ev of notified) {
    assert.equal(ev.state, 'replaced');
    assert.equal(ev.observedStartUs, 2000);
  }
  for (const w of watchers) w.stop();

  // Real subprocess exit detection <= 2s
  const child = spawn('/bin/sleep', ['5'], { stdio: 'ignore' });
  const kinfo = kernelProcessInfo(child.pid);
  const startUs = kinfo?.startUs || 0;
  const t0 = Date.now();
  const exited = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('watchProcessIdentity took > 2s')), 2000);
    const w = watchProcessIdentity({ pid: child.pid, startUs }, {
      intervalMs: 400,
      confirmCount: 2,
      onChange: ev => {
        clearTimeout(timer);
        w.stop();
        resolve(ev);
      }
    });
    setTimeout(() => child.kill('SIGKILL'), 50);
  });
  assert.equal(exited.state, 'exited');
  assert.ok(Date.now() - t0 <= 2000, 'must detect real process exit within <=2s');
});

test('P0-4 createConversationIdentity: deterministic sessionTag, collision-free runTag, turn/suffix formatPrefix', () => {
  const id1 = createConversationIdentity({ sessionId: 'sess-alpha', runId: 'run-1', turn: 1 });
  const id2 = createConversationIdentity({ sessionId: 'sess-alpha', runId: 'run-2', turn: 2, activeTags: new Set([id1.shortTag]) });

  assert.equal(id1.sessionTag.length, 10);
  assert.equal(id1.runTag.length, 10);
  assert.equal(id1.sessionTag, id2.sessionTag, 'sessionTag must be stable across turns');
  assert.notEqual(id1.runTag, id2.runTag);
  assert.equal(id1.shortTag, `${id1.sessionTag}-${id1.runTag}`);
  assert.equal(id1.formatPrefix(), `[GD:${id1.shortTag}]`);
  assert.equal(id1.formatPrefix(':I1'), `[GD:${id1.shortTag}:I1]`);
  assert.equal(id1.formatPrefix('C2'), `[GD:${id1.shortTag}:C2]`);
  assert.equal(id2.formatPrefix(), `[GD:${id2.shortTag}:T2]`);
  assert.equal(id2.formatPrefix(':N1'), `[GD:${id2.shortTag}:T2:N1]`);
});

// ============================================================================
// 3. cua-preflight.mjs boundaries (TUN, .app, zoneinfo, FIFO ai-tz)
// ============================================================================

test('cua-preflight: TUN flags require UP+RUNNING (angle or hex 0x41) and fail-closed on unparseable flags', () => {
  assert.equal(isTunHeaderUpAndRunning('utun4: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1500'), true);
  assert.equal(isTunHeaderUpAndRunning('utun4: flags=8011<UP,POINTOPOINT,MULTICAST> mtu 1500'), false);
  assert.equal(isTunHeaderUpAndRunning('utun4: flags=8050<POINTOPOINT,RUNNING,MULTICAST> mtu 1500'), false);
  assert.equal(isTunHeaderUpAndRunning('utun4: flags=8051'), true);
  assert.equal(isTunHeaderUpAndRunning('utun4: flags=8011'), false);
  assert.equal(isTunHeaderUpAndRunning('utun4: flags=8050'), false);
  assert.equal(isTunHeaderUpAndRunning('utun4: no-flags-here'), false);
  assert.throws(
    () => assertClashTunUp('utun4: flags=8011<UP,POINTOPOINT>\n\tinet 198.18.0.1 netmask 0xffff0000\n', '198.18.'),
    { code: 'clash-tun-down' }
  );
  assert.doesNotThrow(
    () => assertClashTunUp('utun4: flags=8051<UP,POINTOPOINT,RUNNING>\n\tinet 198.18.0.1 netmask 0xffff0000\n', '198.18.')
  );
});

test('cua-preflight: .app bundle validation (probe warning vs strictLaunch) and zoneinfo / FIFO ai-tz', async t => {
  const dir = makeTempDir(t);
  const emptyApp = join(dir, 'Empty.app');
  mkdirSync(emptyApp);
  const fileApp = join(dir, 'Fake.app');
  writeFileSync(fileApp, 'not a dir');
  const realDir = join(dir, 'NotAnApp');
  mkdirSync(realDir);
  const badLink = join(dir, 'Link.app');
  symlinkSync(realDir, badLink);

  // Regular file and symlink to non-.app rejected
  assert.throws(() => checkLauncherPreflight({ launcherAppPath: fileApp }), { code: 'launcher-not-found' });
  assert.throws(() => checkLauncherPreflight({ launcherAppPath: badLink }), { code: 'launcher-not-found' });

  // Empty .app dir passes default probe with warning, fails strictLaunch
  const probeOk = checkLauncherPreflight({ launcherAppPath: emptyApp });
  assert.equal(probeOk.ok, true);
  assert.equal(probeOk.warning, 'missing-info-plist');
  assert.throws(() => checkLauncherPreflight({ launcherAppPath: emptyApp, strictLaunch: true }), { code: 'launcher-not-found' });
  await assert.rejects(checkLauncherPreflightAsync({ launcherAppPath: emptyApp, strictLaunch: true }), { code: 'launcher-not-found' });

  // Full .app bundle passes strictLaunch
  const fullApp = join(dir, 'CustomLauncher.app');
  mkdirSync(join(fullApp, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(fullApp, 'Contents', 'Info.plist'), '<plist/>');
  const binPath = join(fullApp, 'Contents', 'MacOS', 'CustomLauncher');
  writeFileSync(binPath, '#!/bin/sh\nexit 0\n');
  chmodSync(binPath, 0o755);
  const strictRes = await checkLauncherPreflightAsync({ launcherAppPath: fullApp, strictLaunch: true });
  assert.equal(strictRes.ok, true);
  assert.equal(strictRes.warning, undefined);

  // normalizeTz & zoneinfo boundaries
  for (const bad of ['', '/UTC', 'UTC/', 'America//Los_Angeles', './UTC', '../etc/passwd', '+VERSION', 'zone.tab', 'zone1970.tab', 'leapseconds', 'iso3166.tab']) {
    assert.equal(normalizeTz(bad).safeTz, false, `must reject "${bad}"`);
  }
  const tzFile = join(dir, 'ai-tz');
  writeFileSync(tzFile, '\n  America/Los_Angeles  \n# ignored second line\n');
  assert.equal(readTimezoneFileSync(tzFile).tz, 'America/Los_Angeles');
  assert.equal((await readTimezoneFileAsync(tzFile)).tz, 'America/Los_Angeles');

  // Directory in zoneinfo rejected
  writeFileSync(tzFile, 'America\n');
  assert.throws(() => readTimezoneFileSync(tzFile), { code: 'ai-tz-invalid' });

  // Oversized ai-tz (>256 bytes) rejected
  writeFileSync(tzFile, 'America/Los_Angeles\n' + 'x'.repeat(260));
  assert.throws(() => readTimezoneFileSync(tzFile), { code: 'ai-tz-invalid' });

  // FIFO ai-tz rejected immediately without hanging
  const fifoPath = join(dir, 'fifo-tz');
  execFileSync('/usr/bin/mkfifo', [fifoPath]);
  const t0 = Date.now();
  assert.throws(() => readTimezoneFileSync(fifoPath), { code: 'ai-tz-invalid' });
  await assert.rejects(readTimezoneFileAsync(fifoPath), { code: 'ai-tz-invalid' });
  assert.ok(Date.now() - t0 < 1000, 'FIFO ai-tz must reject immediately without blocking');
});

// ============================================================================
// 4. cua-recovery.mjs & cua-scripts.mjs (axStop)
// ============================================================================

test('cua-recovery: refuses bare /Applications/Gemini.app and enforces 60s deadlock recovery cooldown', async () => {
  assert.throws(() => assertConfiguredRecoveryLauncher('/Applications/Gemini.app'), { code: 'gemini-launcher-required' });
  assert.throws(() => assertConfiguredRecoveryLauncher(''), { code: 'gemini-launcher-required' });
  assert.equal(assertConfiguredRecoveryLauncher('/Applications/Gemini Launcher.app/'), '/Applications/Gemini Launcher.app');

  // recoverMissingWindow refuses bare /Applications/Gemini.app
  const bareDriver = {
    launcherAppPath: '/Applications/Gemini.app',
    _findGeminiAppPidsAsync: async () => [],
    ensureIpPreflight: async () => ({ ok: true, launcherAppPath: '/Applications/Gemini.app', tz: 'UTC' }),
    _launchAndTrackPluginPid: async () => { assert.fail('must never launch bare Gemini.app'); }
  };
  await assert.rejects(
    recoverMissingWindow(bareDriver, { searchWindow: async () => ({ win: null, windowCount: 0 }), launchIfMissing: true, autoLaunch: true }),
    { code: 'gemini-launcher-required' }
  );

  // Deadlock recovery 60s cooldown + single-process check
  const realKill = process.kill;
  const killed = [];
  process.kill = (pid, sig) => killed.push({ pid, sig });
  try {
    let clock = 100_000;
    const drv = {
      now: () => clock,
      canRecoverDeadlock: () => true,
      pluginLaunchedPids: new Map([[5555, { startTime: 't1', startUs: 777, causalConfirmed: true }]]),
      _readProcessStartTimeAsync: async () => 't1',
      _readProcessStartUs: () => 777,
      _findGeminiAppPidsAsync: async () => [5555],
      ensureIpPreflight: async opts => {
        assert.deepEqual(opts, { force: true });
        return { ok: true, launcherAppPath: '/Applications/Gemini Launcher.app' };
      },
      sleep: async () => {},
      _launchAndTrackPluginPid: async () => ({ tracked: new Set([6666]) })
    };
    const first = await recoverDeadlockedGemini(drv, { targetPid: 5555, autoLaunch: true });
    assert.ok(first);
    assert.equal(killed.length, 1);

    // Re-add PID within 60s cooldown -> must refuse!
    drv.pluginLaunchedPids.set(6666, { startTime: 't1', startUs: 777, causalConfirmed: true });
    drv._findGeminiAppPidsAsync = async () => [6666];
    clock += 10_000; // only 10s elapsed (< 60s cooldown)
    const blockedByCooldown = await recoverDeadlockedGemini(drv, { targetPid: 6666, autoLaunch: true });
    assert.equal(blockedByCooldown, false);
    assert.equal(killed.length, 1);
  } finally {
    process.kill = realKill;
  }
});

test('cua-scripts buildStopScript: disambiguates duplicate titles via convId+shortTag+taskRoot and verifies identity before clicking Stop', async () => {
  const runStop = async ({ headingMatches, afterClickStopped = true }) => {
    let clickedStop = false;
    const clicks = [];
    const runningTree = 'AXWindow "Gemini — Same Title"\n[9] AXButton (Stop) [id=stop_button]\n[2] AXTextArea (What\'s next?)';
    const idleTree = 'AXWindow "Gemini — Same Title"\n[2] AXTextArea (What\'s next?)';
    const dupSidebar = '- [10] AXButton (Same Title) [id=sidebar.conversation.c1]\n- [11] AXButton (Same Title) [id=sidebar.conversation.c2]';
    const app = {
      async getState(opts) {
        if (opts.query === 'AXButton') return { tree_markdown: dupSidebar };
        if (opts.query === 'sess1-run1') {
          return {
            tree_markdown: headingMatches
              ? '[30] AXHeading ([GD:sess1-run1] read /tmp/t/turn-1-abcdef/TASK.md)'
              : '[30] AXHeading ([GD:other-tag] read /tmp/other/turn-1-abcdef/TASK.md)'
          };
        }
        return { tree_markdown: (clickedStop && afterClickStopped) ? idleTree : runningTree };
      },
      async click(idx) {
        clicks.push(idx);
        if (idx === 9) clickedStop = true;
      }
    };
    const script = buildStopScript({
      convId: 'c1',
      taskRoot: '/tmp/t',
      shortTag: 'sess1-run1',
      skipFocus: true,
      expectedTitle: 'Same Title'
    });
    const res = await new AsyncFunction('app', 'cua', script)(app, { sleep: async () => {} });
    return { res, clicks };
  };

  // Mismatched task heading -> refuses BEFORE clicking Stop!
  const drifted = await runStop({ headingMatches: false });
  assert.equal(drifted.res.ok, false);
  assert.equal(drifted.res.code, 'selection-drifted');
  assert.deepEqual(drifted.clicks, [], 'must NOT click Stop when secondary identity verification fails');

  // Matching task heading -> clicks Stop and confirms idle even with duplicate sidebar titles
  const ok = await runStop({ headingMatches: true });
  assert.equal(ok.res.ok, true);
  assert.equal(ok.res.stopped, true);
  assert.equal(ok.res.clickedStop, true);
  assert.deepEqual(ok.clicks, [9]);
});

// ============================================================================
// 5. cua-ax-parsers.mjs & quota-guard.mjs (Chinese errors, reset times, exact protection)
// ============================================================================

test('cua-ax-parsers: weak quota guard, Chinese UI errors, attachment errors, and duplicate sidebar evidence', () => {
  // Model prose mentioning "用量上限" without retry/alert/reset time must NOT trigger quotaExceeded
  const proseTree = 'AXStaticText (关于 API 的用量上限，我们建议在客户端实现指数退避和本地缓存。)';
  const proseState = parseConversationState(proseTree);
  assert.equal(proseState.quotaExceeded, false);
  assert.equal(proseState.failed, false);

  // Weak quota term with retry button OR AXAlert OR reset time DOES trigger quotaExceeded
  const alertQuota = parseConversationState('AXAlert (已达到用量上限)\nAXStaticText (用量上限)');
  assert.equal(alertQuota.quotaExceeded, true);
  const resetQuota = parseConversationState('AXStaticText (用量上限，3 小时 20 分钟后重置)');
  assert.equal(resetQuota.quotaExceeded, true);
  const strongQuota = parseConversationState('AXStaticText (配额已用完，请稍后再试)');
  assert.equal(strongQuota.quotaExceeded, true);

  // Chinese strong UI errors in tail StaticText (<=120 chars)
  for (const msg of ['出现问题', '出了点问题，请稍后重试', '发生错误', '出错了', '无法完成请求', '生成失败', '请求失败', '响应失败']) {
    const st = parseConversationState(`AXStaticText (${msg})`);
    assert.equal(st.failed, true, `expected failed=true for "${msg}"`);
  }
  // Weak "执行失败": whole-line anchored passes, path/exit-code/command rejected
  assert.equal(parseConversationState('AXStaticText (执行失败)').failed, true);
  assert.equal(parseConversationState('AXStaticText (执行失败: /tmp/app/run.sh exit code 1)').failed, false);
  assert.equal(parseConversationState('AXStaticText (npm test 执行失败，退出码 2)').failed, false);

  // Attachment errors in Chinese
  for (const msg of ['粘贴失败', '附加失败', '无法附加', '无法粘贴']) {
    assert.equal(detectAttachmentError(`AXStaticText (${msg})`), msg);
  }

  // pickNewConversation preserves duplicate sidebar row evidence
  const dupRows = [
    { convId: 'c-dup', title: '[GD:mine] Task' },
    { convId: 'c-dup', title: 'Renamed duplicate' }
  ];
  assert.equal(pickNewConversation(dupRows, new Set(), 'mine', true), null);
});

test('quota-guard: compound durations, anchored Chinese absolute times, false-positive guard, and exact cooldown protection', () => {
  // Anchor: 2026-12-20 20:00:00 Asia/Shanghai
  const nowMs = Date.parse('2026-12-20T20:00:00+08:00');
  const opts = { nowMs, localTimeZone: 'Asia/Shanghai', sourceTimeZone: 'Asia/Shanghai' };

  // Compound Chinese & English relative durations + colloquial units
  assert.equal(parseQuotaResetAt('3 小时 20 分钟后重置', opts)?.resetAtMs, nowMs + (3 * 60 + 20) * 60_000);
  assert.equal(parseQuotaResetAt('1小时30分后重试', opts)?.resetAtMs, nowMs + 90 * 60_000);
  assert.equal(parseQuotaResetAt('2 个小时 15 分 30 秒钟后恢复', opts)?.resetAtMs, nowMs + (2 * 3600 + 15 * 60 + 30) * 1000);
  assert.equal(parseQuotaResetAt('Limit reached, try again in 3 hours 20 minutes', opts)?.resetAtMs, nowMs + (3 * 60 + 20) * 60_000);

  // Anchored Chinese absolute date/time
  assert.equal(
    parseQuotaResetAt('限制将于 12月21日 上午4:38 重置', opts)?.resetAtMs,
    Date.parse('2026-12-21T04:38:00+08:00')
  );
  assert.equal(
    parseQuotaResetAt('额度将于明天 08：00 恢复', opts)?.resetAtMs,
    Date.parse('2026-12-21T08:00:00+08:00')
  );
  // Same day earlier in morning: 2026-12-20 10:00 Asia/Shanghai -> 今天 下午 4:30 & 下午 15:30 (no overflow!)
  const morningMs = Date.parse('2026-12-20T10:00:00+08:00');
  const morningOpts = { nowMs: morningMs, localTimeZone: 'Asia/Shanghai', sourceTimeZone: 'Asia/Shanghai' };
  assert.equal(
    parseQuotaResetAt('今天 下午 4:30 解锁', morningOpts)?.resetAtMs,
    Date.parse('2026-12-20T16:30:00+08:00')
  );
  assert.equal(
    parseQuotaResetAt('额度将于今天 下午 15:30 重置', morningOpts)?.resetAtMs,
    Date.parse('2026-12-20T15:30:00+08:00')
  );

  // DST spring-forward calendar-day test (America/Los_Angeles 2026-03-08 02:00 jumps to 03:00)
  const preDstMs = Date.parse('2026-03-07T18:00:00-08:00');
  const dstRes = parseQuotaResetAt('明天 08:00 后重试', {
    nowMs: preDstMs,
    localTimeZone: 'America/Los_Angeles',
    sourceTimeZone: 'America/Los_Angeles'
  });
  assert.equal(dstRes?.resetAtMs, Date.parse('2026-03-08T08:00:00-07:00'));

  // False-positive guard: meeting schedule without quota/reset anchor must NOT match
  assert.equal(parseQuotaResetAt('明天 09:00 开会', opts), null);
  assert.equal(parseQuotaResetAt('今天 下午 4:30 讨论方案', morningOpts), null);

  // Shared bilingual parseQuotaError for gemini-desktop
  const parsedZh = parseQuotaError('gemini-desktop', ['配额已用完，限制将于 12月21日 上午4:38 重置'], opts);
  assert.equal(parsedZh.isQuota, true);
  assert.equal(parsedZh.estimated, false);
  assert.equal(parsedZh.resetAtMs, Date.parse('2026-12-21T04:38:00+08:00'));

  // QuotaGuard.recordHit protects unexpired exact cooldown from concurrent estimated cooldown
  const guard = new QuotaGuard({ localTimeZone: 'Asia/Shanghai' });
  const exactReset = nowMs + 4 * 3_600_000;
  guard.recordHit('gemini-desktop', { isQuota: true, resetAtMs: exactReset, estimated: false }, {
    runId: 'run-exact', sessionId: 's1', nowMs
  });
  const laterMs = nowMs + 5_000;
  const afterEstimated = guard.recordHit('gemini-desktop', { isQuota: true, resetAtMs: laterMs + 15 * 60_000, estimated: true }, {
    runId: 'run-est', sessionId: 's2', nowMs: laterMs
  });
  assert.equal(afterEstimated.resetAtMs, exactReset, 'estimated cooldown must NOT shorten exact cooldown');
  assert.equal(afterEstimated.estimated, false);
  assert.equal(afterEstimated.hitAt, laterMs);
  assert.equal(afterEstimated.lastRunId, 'run-est');
});

test('Wave3 blind-review P1: real ClipboardCoordinator acquireLease blocks mac_clipboard during paste & step-limit is never quota', async () => {
  // 1. Real ClipboardCoordinator acquireLease() mutual exclusion with PasteboardGuard
  const coord = new ClipboardCoordinator();
  const guard = new PasteboardGuard({
    clipboardCoordinator: coord,
    verifyImage: () => {},
    spawnImpl: () => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const stdin = new PassThrough();
      const child = Object.assign(new EventEmitter(), { stdout, stderr, stdin, killed: false, kill() { this.killed = true; } });
      stdin.once('finish', () => setImmediate(() => {
        stdout.end('restored\n');
        child.emit('close', 0);
      }));
      setImmediate(() => stdout.write('ready 1\n'));
      return child;
    }
  });
  let busyInside = false;
  let waitTimedOut = false;
  await guard.withImageOnPasteboard('/tmp/fake.png', async () => {
    busyInside = coord.isBusy;
    waitTimedOut = (await coord.waitIfBusy(15)) === false;
  });
  assert.equal(busyInside, true, 'real ClipboardCoordinator must report isBusy=true during paste lease');
  assert.equal(waitTimedOut, true, 'mac_clipboard waitIfBusy must time out while image lease is held');
  assert.equal(coord.isBusy, false, 'lease must release cleanly after pasteboard restore');

  // 2. Chinese step-limit paused must NOT falsely trigger quotaExceeded or quota cooldown
  const stepState = parseConversationState('AXStaticText (已达到步数上限，请回复“继续”以继续执行)');
  assert.equal(stepState.quotaExceeded, false, 'step limit must not trigger quotaExceeded');
  assert.equal(stepState.stepLimitPaused, true, 'step limit must set stepLimitPaused=true');
  const stepQuota = parseQuotaError('gemini-desktop', ['已达到步数上限，请回复“继续”']);
  assert.equal(stepQuota.isQuota, false, 'parseQuotaError must reject step-limit messages');
  const bizLimit = parseQuotaError('gemini-desktop', ['已达到最大重试次数上限']);
  assert.equal(bizLimit.isQuota, false, 'generic non-quota limit must not trigger cooldown');
  const realQuota = parseQuotaError('gemini-desktop', ['已达到您的使用上限，请稍后再试']);
  assert.equal(realQuota.isQuota, true, 'real Chinese usage-limit error must still trigger quota');
});
