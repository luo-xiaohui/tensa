import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { DesktopRuntime, dispatchContext } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { CuaGeminiDriver, countAttachmentMarkers } from '../src/backends/gemini-desktop/cua-driver.mjs';
import { PasteboardGuard } from '../src/backends/gemini-desktop/memory-pasteboard.mjs';
import { canFallbackRelay } from '../src/backends/gemini-desktop/relay-session.mjs';
import { folderControls, folderMatches, findVisionItem, visionConfig } from '../src/backends/gemini-desktop/vision-ui.mjs';
import {
  createNativeDriver,
  createHybridDriver,
  isFallbackSafe
} from '../src/backends/gemini-desktop/native-driver.mjs';
import {
  createGeminiDesktopBackend,
  resolveDesktopCapabilities
} from '../src/backends/gemini-desktop/index.mjs';
import { geminiChecks, healthLabels } from '../src/ui/shared/diagnostics-model.mjs';
import {
  buildGeminiDiagnostics,
  GEMINI_DESKTOP_DRIVER_OPTIONS
} from '../src/ui/native/components/settings-view.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempPaths() {
  const root = mkdtempSync(join(tmpdir(), 'agy-b2c-'));
  const paths = {
    root,
    geminiDir: join(root, 'gemini'),
    stateDir: join(root, 'state'),
    runtimeDir: join(root, 'runtime')
  };
  return { paths, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function makeFakeRuntime(overrides = {}) {
  let locked = false;
  let lockCount = 0;
  let chain = Promise.resolve();
  const pasteboardCalls = [];
  const rt = {
    autoLaunch: false,
    cachedWindow: { pid: 5500, windowId: 88, expectedStartUs: 123456789 },
    isGuiLocked() { return locked; },
    get lockCount() { return lockCount; },
    async ensureIpPreflight() { return { ok: true }; },
    async withGuiLock(fn, signal) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
      let release;
      const next = new Promise(r => { release = r; });
      const prev = chain;
      chain = next;
      await prev;
      if (signal?.aborted) {
        release();
        throw Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
      }
      lockCount++;
      locked = true;
      try {
        return await fn();
      } finally {
        locked = false;
        release();
      }
    },
    pasteboard: {
      name: 'general',
      async withImageOnPasteboard(img, fn) {
        const idx = pasteboardCalls.length + 1;
        const entry = { img, changeCount: 100 + idx, restored: false };
        pasteboardCalls.push(entry);
        try {
          return await fn({ changeCount: entry.changeCount, pasteboardName: 'general' });
        } finally {
          entry.restored = true;
        }
      }
    },
    pasteboardCalls,
    ...overrides
  };
  return rt;
}

const SIDEBAR_BEFORE = '- [1] AXButton (Conv A, Ready) [id=sidebar.conversation.convA]';
const SIDEBAR_AFTER = '- [1] AXButton (Conv A, Ready) [id=sidebar.conversation.convA]\n- [2] AXButton ([GD:tag1] New Vision Task, In progress) [id=sidebar.conversation.convNew]';

// ---------------------------------------------------------------------------
// 1. DesktopRuntime zero-CUA & shared lock with CuaGeminiDriver
// ---------------------------------------------------------------------------
test('B2c: DesktopRuntime operates with zero CUA and shares GUI lock + cachedWindow with CuaGeminiDriver', async () => {
  const rt = new DesktopRuntime({ autoLaunch: false });
  assert.equal(rt.isGuiLocked(), false);
  assert.equal(typeof rt.pasteboard.withImageOnPasteboard, 'function');

  const cua = new CuaGeminiDriver({ runtime: rt, autoLaunch: false });
  assert.strictEqual(cua.runtime, rt);
  assert.strictEqual(cua.pasteboard, rt.pasteboard);

  // Shared cachedWindow
  rt.setCachedWindow({ pid: 9001, windowId: 42, expectedStartUs: 777 });
  assert.deepEqual(cua.cachedWindow, { pid: 9001, windowId: 42, expectedStartUs: 777 });
  cua.clearCachedWindow();
  assert.equal(rt.cachedWindow, null);

  // Shared GUI lock serializes native + cua strictly
  const timeline = [];
  const p1 = rt.withGuiLock(async () => {
    timeline.push('rt-enter');
    assert.equal(rt.isGuiLocked(), true);
    assert.equal(cua.isGuiLocked(), true);
    await new Promise(r => setTimeout(r, 20));
    timeline.push('rt-exit');
  });
  const p2 = cua.withGuiLock(async () => {
    timeline.push('cua-enter');
    assert.equal(rt.isGuiLocked(), true);
    timeline.push('cua-exit');
  });
  await Promise.all([p1, p2]);
  assert.deepEqual(timeline, ['rt-enter', 'rt-exit', 'cua-enter', 'cua-exit']);
  assert.equal(rt.isGuiLocked(), false);

  // dispatchContext is re-exported from desktop-runtime.mjs
  assert.equal(typeof dispatchContext.run, 'function');
});

// ---------------------------------------------------------------------------
// 2. PasteboardGuard changeCount & restore ordering
// ---------------------------------------------------------------------------
test('B2c: PasteboardGuard parses ready <changeCount>, passes lease, and restores clipboard after callback', async () => {
  const order = [];
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    child.stdin.on('finish', () => {
      order.push('jxa-restore-begin');
      setTimeout(() => {
        order.push('jxa-restore-done');
        child.stdout.write('restored\n');
        child.stdout.end();
        child.emit('close', 0);
      }, 10);
    });
    setTimeout(() => {
      order.push('jxa-ready');
      child.stdout.write('ready 427\n');
    }, 5);
    return child;
  };

  const guard = new PasteboardGuard({
    pasteboardName: 'general',
    spawnImpl: fakeSpawn,
    verifyImage: () => {}
  });

  let seenLease = null;
  const result = await guard.withImageOnPasteboard({ stagedPath: '/tmp/test.png', uti: 'public.png', bytes: 8 }, async lease => {
    seenLease = lease;
    order.push('paste-callback');
    return 'pasted-ok';
  });

  assert.equal(result, 'pasted-ok');
  assert.deepEqual(seenLease, { changeCount: 427, pasteboardName: 'general' });
  assert.deepEqual(order, ['jxa-ready', 'paste-callback', 'jxa-restore-begin', 'jxa-restore-done']);

  // Restore also runs when callback throws
  order.length = 0;
  await assert.rejects(
    guard.withImageOnPasteboard({ stagedPath: '/tmp/test.png', uti: 'public.png', bytes: 8 }, async () => {
      order.push('paste-throw');
      throw new Error('paste boom');
    }),
    /paste boom/
  );
  assert.deepEqual(order, ['jxa-ready', 'paste-throw', 'jxa-restore-begin', 'jxa-restore-done']);
});

// ---------------------------------------------------------------------------
// 3. Single-image & multi-image 3-phase native media transaction
// ---------------------------------------------------------------------------
test('B2c: multi-image dispatchNewTask runs single GUI lock: prepare(30s) -> 2x paste-image(35s) -> send(skipPrep:true) + identity', async () => {
  const rt = makeFakeRuntime();
  const calls = [];
  const driver = createNativeDriver(rt, {
    fallbackPolicy: 'never',
    identityTimeoutMs: 500,
    identityIntervalMs: 10,
    sleep: async () => {},
    runHelper: async (cmd, args, opts) => {
      calls.push({ cmd, args, timeoutMs: opts?.timeoutMs });
      if (cmd === 'prepare') {
        return {
          ok: true,
          phase: 'before-send',
          uiMutated: false,
          currentModel: '3.1 Pro',
          folderConnected: false,
          connectedFolder: '',
          folderState: 'absent',
          menuClosed: true,
          contextStable: true,
          folderSelectionAttempted: false,
          folderMutationAttempted: false,
          baselineAttachments: 0,
          baselineAttachmentKeys: [],
          sidebarBefore: SIDEBAR_BEFORE
        };
      }
      if (cmd === 'paste-image') {
        const count = args.baselineAttachments + 1;
        return {
          ok: true,
          phase: 'pasted',
          pasteState: 'confirmed',
          pasteAttempted: true,
          uiMutated: true,
          fallbackSafe: false,
          attachmentCount: count,
          attachmentKeys: [...args.baselineAttachmentKeys, `att-${count}`],
          menuClosed: true
        };
      }
      if (cmd === 'send') {
        return {
          ok: true,
          submitted: true,
          sendState: 'confirmed',
          started: true,
          currentModel: '3.1 Pro'
        };
      }
      if (cmd === 'snapshot') {
        return { ok: true, md: SIDEBAR_AFTER, hasStop: true };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    }
  });

  const res = await driver.dispatchNewTask({
    text: 'Inspect these two charts',
    shortTag: 'tag1',
    modelLabel: '3.1 Pro',
    images: [{ absPath: '/tmp/a.png', relPath: 'a.png' }, { absPath: '/tmp/b.png', relPath: 'b.png' }]
  });

  assert.equal(res.ok, true);
  assert.equal(res.submitted, true);
  assert.equal(res.backend, 'native');
  assert.equal(res.convId, 'convNew');
  assert.equal(res.attachedInUi, true);
  assert.equal(res.attachedImages, 2);
  assert.equal(rt.lockCount, 1);

  assert.deepEqual(calls.map(c => c.cmd), ['prepare', 'paste-image', 'paste-image', 'send', 'snapshot']);
  assert.equal(calls[0].timeoutMs, 35_000);
  assert.equal(calls[1].timeoutMs, 35_000);
  assert.equal(calls[1].args.expectedPasteboardChangeCount, 101);
  assert.equal(calls[1].args.pasteboardName, 'general');
  assert.equal(calls[1].args.baselineAttachments, 0);
  assert.equal(calls[2].args.expectedPasteboardChangeCount, 102);
  assert.equal(calls[2].args.baselineAttachments, 1);
  assert.deepEqual(calls[2].args.baselineAttachmentKeys, ['att-1']);
  assert.equal(calls[3].args.skipPrep, true);
  assert.equal(calls[3].args.expectAttachments, 2);
  assert.deepEqual(calls[3].args.expectAttachmentKeys, ['att-1', 'att-2']);
  assert.equal(rt.pasteboardCalls.length, 2);
  assert.equal(rt.pasteboardCalls.every(c => c.restored), true);
});

// ---------------------------------------------------------------------------
// 4. 2nd-image failure & mid-flight abort invariants (monotonic uiMutated, 0 CUA)
// ---------------------------------------------------------------------------
test('B2c: 2nd-image paste failure keeps monotonic uiMutated=true, skips send, and never falls back to CUA', async () => {
  const rt = makeFakeRuntime();
  let sendCalls = 0;
  let cuaCalls = 0;
  const native = createNativeDriver(rt, {
    fallbackPolicy: 'never',
    runHelper: async (cmd, args) => {
      if (cmd === 'prepare') {
        return {
          ok: true, phase: 'before-send', uiMutated: false, folderState: 'absent',
          menuClosed: true, contextStable: true, folderSelectionAttempted: false,
          baselineAttachments: 0, baselineAttachmentKeys: [], sidebarBefore: SIDEBAR_BEFORE
        };
      }
      if (cmd === 'paste-image') {
        if (args.baselineAttachments === 0) {
          return {
            ok: true, phase: 'pasted', pasteState: 'confirmed', pasteAttempted: true,
            uiMutated: true, fallbackSafe: false, attachmentCount: 1, attachmentKeys: ['att-1'], menuClosed: true
          };
        }
        // Even if the 2nd receipt tries to claim uiMutated: false & fallbackSafe: true, monotonic tx must latch true!
        return {
          ok: false, code: 'paste-no-effect', phase: 'before-send', pasteState: 'not-pasted',
          pasteAttempted: true, uiMutated: false, fallbackSafe: true, menuClosed: true
        };
      }
      if (cmd === 'send') {
        sendCalls++;
        return { ok: true, submitted: true };
      }
      throw new Error(`Unexpected: ${cmd}`);
    }
  });
  const cua = {
    async dispatchNewTask() { cuaCalls++; return { ok: true, backend: 'cua' }; }
  };
  const hybrid = createHybridDriver(cua, native, { isCuaAvailable: () => true });

  await assert.rejects(
    hybrid.dispatchNewTask({
      text: 'two images',
      images: [{ absPath: '/tmp/1.png' }, { absPath: '/tmp/2.png' }]
    }),
    err => {
      assert.equal(err.code, 'composer-cleanup-required');
      assert.equal(err.causeCode, 'paste-no-effect');
      assert.equal(err.uiMutated, true);
      assert.equal(err.fallbackSafe, false);
      assert.equal(err.pastedCount, 1);
      assert.equal(err.pasteAttempted, true);
      return true;
    }
  );
  assert.equal(sendCalls, 0);
  assert.equal(cuaCalls, 0);
});

test('B2c: mid-flight abort after 1st image paste stops before 2nd paste and send with uiMutated=true and 0 CUA', async () => {
  const rt = makeFakeRuntime();
  const ac = new AbortController();
  const cmds = [];
  let cuaCalls = 0;
  const native = createNativeDriver(rt, {
    fallbackPolicy: 'never',
    runHelper: async cmd => {
      cmds.push(cmd);
      if (cmd === 'prepare') {
        return {
          ok: true, phase: 'before-send', uiMutated: false, folderState: 'absent',
          menuClosed: true, contextStable: true, folderSelectionAttempted: false,
          baselineAttachments: 0, baselineAttachmentKeys: [], sidebarBefore: SIDEBAR_BEFORE
        };
      }
      if (cmd === 'paste-image') {
        ac.abort();
        return {
          ok: true, phase: 'pasted', pasteState: 'confirmed', pasteAttempted: true,
          uiMutated: true, fallbackSafe: false, attachmentCount: 1, attachmentKeys: ['att-1'], menuClosed: true
        };
      }
      throw new Error(`Should not reach ${cmd}`);
    }
  });
  const cua = { async dispatchNewTask() { cuaCalls++; return { ok: true }; } };
  const hybrid = createHybridDriver(cua, native, { isCuaAvailable: () => true });

  await assert.rejects(
    hybrid.dispatchNewTask({
      text: 'abort mid paste',
      signal: ac.signal,
      images: [{ absPath: '/tmp/1.png' }, { absPath: '/tmp/2.png' }]
    }),
    err => (err.name === 'AbortError' || err.code === 'ABORT_ERR') && err.uiMutated === true && err.pastedCount === 1 && err.pasteAttempted === true
  );
  assert.deepEqual(cmds, ['prepare', 'paste-image']);
  assert.equal(cuaCalls, 0);
});

// ---------------------------------------------------------------------------
// 5. Folder connect / detach & Branch A / B / C positive-proof gates
// ---------------------------------------------------------------------------
test('B2c: folder connect + detachVisionFolder work natively and Branch A/B/C gates enforce positive proof', async () => {
  // 5a. Mandatory folder connect + native detachVisionFolder
  {
    const rt = makeFakeRuntime();
    const cmds = [];
    const driver = createNativeDriver(rt, {
      fallbackPolicy: 'never',
      runHelper: async (cmd, args, opts) => {
        cmds.push({ cmd, args, timeoutMs: opts?.timeoutMs });
        if (cmd === 'prepare') {
          return {
            ok: true, phase: 'before-send', uiMutated: true,
            folderConnected: true, connectedFolder: '/tmp/relay1', folderState: 'present',
            menuClosed: true, contextStable: true, folderSelectionAttempted: true,
            baselineAttachments: 0, baselineAttachmentKeys: []
          };
        }
        if (cmd === 'send') {
          return { ok: true, submitted: true, sendState: 'confirmed', currentModel: '3.1 Pro' };
        }
        if (cmd === 'detach-folder') {
          return { ok: true, detached: true, alreadyAbsent: false, folderState: 'absent', uiMutated: true };
        }
        throw new Error(`Unexpected ${cmd}`);
      }
    });

    const reply = await driver.replyToConversation({
      convId: 'convA',
      text: 'check relay folder',
      visionFolder: '/tmp/relay1',
      requireVisionFolder: true
    });
    assert.equal(reply.ok, true);
    assert.equal(reply.visionConnected, true);
    assert.equal(cmds[1].args.skipPrep, true);
    assert.equal(cmds[1].args.expectFolder, '/tmp/relay1');

    const detached = await driver.detachVisionFolder({ convId: 'convA', folder: '/tmp/relay1' });
    assert.equal(detached.ok, true);
    assert.equal(detached.detached, true);
    assert.equal(detached.backend, 'native');
    assert.equal(cmds[2].cmd, 'detach-folder');
    assert.equal(cmds[2].timeoutMs, 20_000);
  }

  // 5b. Branch A: optional folder missing -> downgrades to paste+send ONLY with full positive proof; refuses if menuClosed=false
  {
    const rt = makeFakeRuntime();
    const cmds = [];
    const driver = createNativeDriver(rt, {
      fallbackPolicy: 'never',
      runHelper: async cmd => {
        cmds.push(cmd);
        if (cmd === 'prepare') {
          return {
            ok: false, code: 'folder-not-authorized', phase: 'before-send', uiMutated: false, fallbackSafe: false,
            folderState: 'absent', menuClosed: true, contextStable: true, folderSelectionAttempted: false,
            baselineAttachments: 0, baselineAttachmentKeys: []
          };
        }
        if (cmd === 'paste-image') {
          return {
            ok: true, phase: 'pasted', pasteState: 'confirmed', pasteAttempted: true,
            uiMutated: true, fallbackSafe: false, attachmentCount: 1, attachmentKeys: ['a1'], menuClosed: true
          };
        }
        if (cmd === 'send') {
          return { ok: true, submitted: true, sendState: 'confirmed' };
        }
        throw new Error(`Unexpected ${cmd}`);
      }
    });
    const downgraded = await driver.replyToConversation({
      convId: 'convA',
      text: 'optional folder',
      visionFolder: '/tmp/optional-dir',
      requireVisionFolder: false,
      images: [{ absPath: '/tmp/fallback.png' }]
    });
    assert.equal(downgraded.ok, true);
    assert.equal(downgraded.visionConnected, false);
    assert.equal(downgraded.attachedInUi, true);
    assert.deepEqual(cmds, ['prepare', 'paste-image', 'send']);
  }
  {
    // Branch A violation: menuClosed === false must refuse (no paste, no send)
    const rt = makeFakeRuntime();
    const cmds = [];
    const driver = createNativeDriver(rt, {
      fallbackPolicy: 'never',
      runHelper: async cmd => {
        cmds.push(cmd);
        return {
          ok: false, code: 'folder-not-authorized', phase: 'before-send', uiMutated: true, fallbackSafe: false,
          folderState: 'absent', menuClosed: false, contextStable: true, folderSelectionAttempted: false
        };
      }
    });
    const refused = await driver.replyToConversation({
      convId: 'convA',
      text: 'optional folder dirty menu',
      visionFolder: '/tmp/optional-dir',
      requireVisionFolder: false,
      images: [{ absPath: '/tmp/fallback.png' }]
    });
    assert.equal(refused.ok, false);
    assert.deepEqual(cmds, ['prepare']);
  }

  // 5c. Branch B: mandatory relay folder missing -> relay-not-connected + canFallbackRelay positive-proof gate
  {
    const rt = makeFakeRuntime();
    const driver = createNativeDriver(rt, {
      fallbackPolicy: 'never',
      runHelper: async () => ({
        ok: false, code: 'folder-not-authorized', phase: 'before-send', uiMutated: false, fallbackSafe: false,
        folderState: 'absent', menuClosed: true, contextStable: true, folderSelectionAttempted: false
      })
    });
    let caught;
    try {
      await driver.dispatchNewTask({
        text: 'relay',
        visionFolder: '/tmp/relay-missing',
        requireVisionFolder: true
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught);
    assert.equal(caught.code, 'relay-not-connected');
    assert.equal(canFallbackRelay(caught), true);

    // Negative cases for canFallbackRelay
    assert.equal(canFallbackRelay({ code: 'relay-not-connected' }), false);
    assert.equal(canFallbackRelay({ ...caught, folderState: 'unknown' }), false);
    assert.equal(canFallbackRelay({ ...caught, menuClosed: false }), false);
    assert.equal(canFallbackRelay({ ...caught, contextStable: false }), false);
    assert.equal(canFallbackRelay({ ...caught, folderSelectionAttempted: true }), false);
    assert.equal(canFallbackRelay({ ...caught, pasteAttempted: true }), false);
    assert.equal(canFallbackRelay({ ...caught, submitted: true }), false);
  }

  // 5d. Branch C: zero-mutation conversation-not-visible falls back to CUA when healthy
  {
    const rt = makeFakeRuntime();
    let cuaCalls = 0;
    const native = createNativeDriver(rt, {
      fallbackPolicy: 'never',
      runHelper: async () => ({
        ok: false, code: 'conversation-not-visible', phase: 'before-send',
        uiMutated: false, fallbackSafe: true, folderState: 'absent', menuClosed: true, contextStable: true
      })
    });
    const cua = {
      async replyToConversation() { cuaCalls++; return { ok: true, submitted: true, backend: 'cua' }; }
    };
    const hybrid = createHybridDriver(cua, native, { isCuaAvailable: () => true });
    const res = await hybrid.replyToConversation({
      convId: 'convOffscreen',
      text: 'offscreen vision',
      images: [{ absPath: '/tmp/x.png' }]
    });
    assert.equal(res.backend, 'cua');
    assert.equal(cuaCalls, 1);

    // isFallbackSafe rejects pasteAttempted / folderSelectionAttempted / menuClosed: false
    assert.equal(isFallbackSafe({ ok: false, phase: 'before-send', uiMutated: false, fallbackSafe: true, pasteAttempted: true }), false);
    assert.equal(isFallbackSafe({ ok: false, phase: 'before-send', uiMutated: false, fallbackSafe: true, folderSelectionAttempted: true }), false);
    assert.equal(isFallbackSafe({ ok: false, phase: 'before-send', uiMutated: false, fallbackSafe: true, menuClosed: false }), false);
  }
});

// ---------------------------------------------------------------------------
// 6. AX parser & Vision-UI hardening (disabled Remove, 4-level AXMenu, line-start attachments)
// ---------------------------------------------------------------------------
test('B2c: disabled Remove blocks folderMatches & guardComposer; 4-level findVisionItem; line-start countAttachmentMarkers', async () => {
  // 6a. Disabled Remove button
  const disabledMd = [
    '- [10] AXGroup (relay-slot)',
    '  - [11] AXButton (Remove) [disabled, Remove this selection]',
    '  - [12] AXButton (relay-slot)'
  ].join('\n');
  const fc = folderControls(disabledMd);
  assert.equal(fc.hasDisabledRemove, true);
  assert.equal(fc.count, 1);
  assert.equal(fc.remove, undefined);
  assert.equal(folderMatches(disabledMd, 'relay-slot'), false);

  // guardComposer refuses disabled Remove with folder-present (0 send)
  const rt = makeFakeRuntime();
  let sendCalls = 0;
  const driver = createNativeDriver(rt, {
    fallbackPolicy: 'never',
    runHelper: async cmd => {
      if (cmd === 'snapshot') return { ok: true, draftLength: 0, folders: 0, attachments: 0, md: disabledMd };
      if (cmd === 'send') { sendCalls++; return { ok: true, submitted: true }; }
      throw new Error(`Unexpected ${cmd}`);
    }
  });
  await assert.rejects(driver.dispatchNewTask({ text: 'plain' }), { code: 'folder-present' });
  assert.equal(sendCalls, 0);

  // 6b. 4-level parent_index chain up to AXMenu, excluding Add new folder… & performAction
  const elements = [
    { element_index: 1, role: 'AXMenu', title: '' },
    { element_index: 2, role: 'AXGroup', parent_index: 1 },
    { element_index: 3, role: 'AXScrollArea', parent_index: 2 },
    { element_index: 4, role: 'AXGroup', parent_index: 3 },
    { element_index: 5, role: 'AXMenuItem', title: 'Add new folder…', value: '/tmp/my-vision', actions: ['AXPress'], element_token: 'snap1:5', parent_index: 4 },
    { element_index: 6, role: 'AXMenuItem', title: 'my-vision', identifier: 'performAction:add', value: '/tmp/my-vision', actions: ['AXPress'], element_token: 'snap1:6', parent_index: 4 },
    { element_index: 7, role: 'AXMenuItem', title: 'my-vision', value: '/tmp/my-vision', actions: ['AXPress'], element_token: 'snap1:7', parent_index: 4 }
  ];
  const foundToken = findVisionItem({ snapshot_id: 'snap1', elements }, visionConfig({ visionFolder: '/tmp/my-vision' }));
  assert.equal(foundToken, 'snap1:7');

  // 6c. Line-start anchored countAttachmentMarkers ignores AXStaticText body mentions
  const bodyFalsePositive = [
    '- [1] AXStaticText (Earlier log: AXButton (Preview attachment) and 预览附件)',
    '- [2] AXStaticText (Image attachment mentioned in prose)'
  ].join('\n');
  assert.equal(countAttachmentMarkers(bodyFalsePositive), 0);

  const realAttachments = [
    '- [1] AXStaticText (Mentions AXButton (Preview attachment))',
    '  - [2] AXButton (Preview attachment)',
    '  - [3] AXButton (预览附件)'
  ].join('\n');
  assert.equal(countAttachmentMarkers(realAttachments), 2);
});

// ---------------------------------------------------------------------------
// 7. resolveDesktopCapabilities matrix + zero-CUA backend probe + UI zero-warning / redlines
// ---------------------------------------------------------------------------
test('B2c: resolveDesktopCapabilities full matrix, zero-CUA backend probe, and UI zero-warning / no-纯文本 / redlines', async () => {
  // 7a. Pure matrix checks
  const autoNoCua = resolveDesktopCapabilities({ configuredDriver: 'auto', nativeHealthy: true, hasCua: false });
  assert.equal(autoNoCua.activeDriver, 'native');
  assert.equal(autoNoCua.coverage, 'full');
  assert.deepEqual(autoNoCua.missingCapabilities, []);
  assert.equal(autoNoCua.needCuaProbe, false);
  assert.deepEqual(autoNoCua.driverRouting, {
    read: 'native', stop: 'native', write: 'native', writeText: 'native', writeMedia: 'native', fallback: null
  });
  assert.deepEqual(autoNoCua.cuaOptional, { installed: false, active: false, optionalFor: ['navigateOffscreen'] });

  const autoCuaOffline = resolveDesktopCapabilities({
    configuredDriver: 'auto', nativeHealthy: true, hasCua: true,
    cuaCompat: { ok: false, daemon: 'offline', errors: ['daemon offline'] }
  });
  assert.equal(autoCuaOffline.activeDriver, 'native');
  assert.equal(autoCuaOffline.coverage, 'full');
  assert.equal(autoCuaOffline.cuaRequired, false);
  assert.deepEqual(autoCuaOffline.cuaOptional, {
    installed: true, active: false, reason: 'daemon offline', optionalFor: ['navigateOffscreen']
  });

  const autoCuaHealthy = resolveDesktopCapabilities({
    configuredDriver: 'auto', nativeHealthy: true, hasCua: true,
    cuaCompat: { ok: true, version: '0.80.0', errors: [], warnings: [] }
  });
  assert.equal(autoCuaHealthy.activeDriver, 'hybrid');
  assert.equal(autoCuaHealthy.coverage, 'full');
  assert.deepEqual(autoCuaHealthy.driverRouting, {
    read: 'native', stop: 'native', write: 'hybrid', writeText: 'native', writeMedia: 'native', fallback: 'cua'
  });

  const explicitNative = resolveDesktopCapabilities({ configuredDriver: 'native', nativeHealthy: true, hasCua: false });
  assert.equal(explicitNative.activeDriver, 'native');
  assert.equal(explicitNative.coverage, 'full');
  assert.equal(explicitNative.needCuaProbe, false);

  const explicitCua = resolveDesktopCapabilities({ configuredDriver: 'cua', nativeHealthy: true, hasCua: false });
  assert.equal(explicitCua.activeDriver, 'cua');
  assert.equal(explicitCua.cuaRequired, true);

  // 7b. Backend probe: auto + Native healthy + CUA installed but offline -> available=true, 0 warnings, activeDriver=native
  const { paths, cleanup } = makeTempPaths();
  try {
    const backend = createGeminiDesktopBackend({
      paths,
      adminClient: { health: async () => ({ ok: true }) },
      nativeDriver: { isNativeAvailable: () => true },
      probeServices: {
        desktopVersion: async () => '1.200.0',
        appInstalled: () => true,
        cuaInstalled: () => true,
        verifyHelper: () => ({ ok: true }),
        runProbe: async () => ({ ok: true, axTrusted: true, appRunning: false }),
        probeCuaCompat: async () => ({ ok: false, daemon: 'offline', errors: ['daemon offline'], warnings: ['ignored'] }),
        guardOptions: { launcherAppPath: '/System/Applications/Calculator.app', requireTunPrefix: '', timezoneFile: '' }
      }
    });
    const probe = await backend.probe({ platforms: { 'gemini-desktop': { desktopDriver: 'auto' } } }, { forceRefresh: true });
    assert.equal(probe.available, true);
    assert.equal(probe.activeDriver, 'native');
    assert.equal(probe.coverage, 'full');
    assert.deepEqual(probe.missingCapabilities, []);
    assert.deepEqual(probe.warnings, []);
    assert.equal(probe.checks.cuaOptional.installed, true);
    assert.equal(probe.checks.cuaOptional.active, false);

    // UI checks: 0 warnings, drawer closed, neutral ok: true cuaOptional, zero 纯文本
    const checkView = geminiChecks(probe);
    assert.equal(checkView.open, false);
    assert.equal(checkView.passed, checkView.items.length);
    const optItem = checkView.items.find(i => i.key === 'cuaOptional');
    assert.equal(optItem.ok, true);
    assert.match(optItem.detail, /原生驱动已完整就绪/);
    assert.doesNotMatch(optItem.detail, /纯文本/);

    const diag = buildGeminiDiagnostics({ policy: { desktopDriver: 'auto' }, probe });
    assert.doesNotMatch(diag.detail, /纯文本/);
    assert.ok(diag.chips.every(c => !c.label.includes('纯文本')));

    const labels = healthLabels('gemini-desktop', {}, probe, [{ value: 'workspace-exec', title: '工作区执行' }]);
    assert.ok(labels.every(l => !l.includes('纯文本')));
    assert.ok(GEMINI_DESKTOP_DRIVER_OPTIONS.every(o => !o.label.includes('纯文本')));

    // Static UI redlines & zero 纯文本 in UI files
    for (const rel of ['src/ui/shared/diagnostics-model.mjs', 'src/ui/native/components/settings-view.mjs']) {
      const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
      assert.equal(src.includes('纯文本'), false, `${rel} must not contain legacy 纯文本 label`);
      for (const forbidden of ['innerHTML', 'dangerouslySetInnerHTML', 'window.confirm', 'backdrop-filter', 'node:', '⚠']) {
        assert.equal(src.includes(forbidden), false, `${rel} must not contain ${forbidden}`);
      }
    }
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 8. Blind-review P0/P1 regressions: lost-receipt relay lock, pasteboard restore failure,
//    vision folder prompt suffix, window-identity-mismatch cache eviction, strict canFallbackRelay
// ---------------------------------------------------------------------------
test('B2c blind-review P0/P1 regressions: relay markAttached on lost prepare, pasteboard restore preserves pastedCount, folder prompt suffix, window-identity-mismatch cache eviction', async () => {
  // 8a. Lost-receipt prepare (throw / abort) conservatively marks relay attached
  {
    const rt = makeFakeRuntime();
    let markedAttached = 0;
    const driver = createNativeDriver(rt, {
      fallbackPolicy: 'never',
      runHelper: async cmd => {
        if (cmd === 'prepare') throw Object.assign(new Error('helper timed out'), { code: 'native-helper-failed' });
        throw new Error(`Unexpected ${cmd}`);
      }
    });
    await dispatchContext.run({ relay: { markAttached: () => { markedAttached++; } } }, async () => {
      await assert.rejects(
        driver.dispatchNewTask({ text: 'inspect', visionFolder: '/tmp/relay-slot', requireVisionFolder: true }),
        { code: 'native-helper-failed' }
      );
    });
    assert.equal(markedAttached, 1);
  }

  // 8b. PasteboardGuard restore failure AFTER paste-image succeeded retains uiMutated=true, pasteAttempted=true, pastedCount=1
  {
    const rt = makeFakeRuntime();
    rt.pasteboard = {
      async withImageOnPasteboard(_img, cb) {
        await cb({ changeCount: 77, pasteboardName: 'general' });
        throw Object.assign(new Error('clipboard changed during restore'), { code: 'clipboard-changed' });
      }
    };
    const driver = createNativeDriver(rt, {
      fallbackPolicy: 'never',
      runHelper: async cmd => {
        if (cmd === 'prepare') {
          return {
            ok: true, phase: 'prepared', uiMutated: false, fallbackSafe: false,
            folderConnected: false, connectedFolder: '', folderState: 'absent', menuClosed: true,
            contextStable: true, folderSelectionAttempted: false, folderMutationAttempted: false,
            baselineAttachments: 0, baselineAttachmentKeys: [], sidebarBefore: ['c0']
          };
        }
        if (cmd === 'paste-image') {
          return {
            ok: true, phase: 'pasted', pasteState: 'confirmed', pasteAttempted: true, uiMutated: true,
            fallbackSafe: false, attachmentCount: 1, attachmentKeys: ['img-1'], menuClosed: true
          };
        }
        throw new Error(`Unexpected ${cmd}`);
      }
    });
    let caught = null;
    try {
      await driver.dispatchNewTask({ text: 'attach', images: [{ absPath: '/tmp/a.png' }] });
    } catch (err) { caught = err; }
    assert.ok(caught);
    assert.equal(caught.code, 'composer-cleanup-required');
    assert.equal(caught.causeCode, 'clipboard-changed');
    assert.equal(caught.uiMutated, true);
    assert.equal(caught.pasteAttempted, true);
    assert.equal(caught.pastedCount, 1);
    assert.equal(caught.pasteState, 'confirmed');
    assert.equal(caught.fallbackSafe, false);
  }

  // 8c. Connected folder appends task-book authorization prompt; Branch A downgrade preserves raw text
  {
    const sentTexts = [];
    const rt = makeFakeRuntime();
    const driver = createNativeDriver(rt, {
      fallbackPolicy: 'never',
      runHelper: async (cmd, args) => {
        if (cmd === 'prepare') {
          if (args.connectFolder === '/tmp/connected') {
            return {
              ok: true, phase: 'prepared', uiMutated: true, fallbackSafe: false,
              folderConnected: true, connectedFolder: 'connected', folderState: 'connected', menuClosed: true,
              contextStable: true, folderSelectionAttempted: true, folderMutationAttempted: true,
              baselineAttachments: 0, baselineAttachmentKeys: [], sidebarBefore: ['c0']
            };
          }
          return {
            ok: false, code: 'folder-not-authorized', phase: 'before-send', uiMutated: false, fallbackSafe: false,
            folderConnected: false, connectedFolder: '', folderState: 'absent', menuClosed: true,
            contextStable: true, folderSelectionAttempted: false, folderMutationAttempted: false,
            baselineAttachments: 0, baselineAttachmentKeys: [], sidebarBefore: ['c0']
          };
        }
        if (cmd === 'send') {
          sentTexts.push(args.text);
          return { ok: true, submitted: true, sendState: 'confirmed', started: true };
        }
        if (cmd === 'snapshot') {
          return { ok: true, md: '- [0] AXButton (Task [GD:t]) [id=sidebar.conversation.c1 selected]', hasStop: true };
        }
        throw new Error(`Unexpected ${cmd}`);
      }
    });
    await driver.dispatchNewTask({ text: '查看本轮图片', shortTag: 't', visionFolder: '/tmp/connected' });
    await driver.dispatchNewTask({ text: '查看本轮图片', shortTag: 't', visionFolder: '/tmp/missing' });
    assert.match(sentTexts[0], /图片目录已连接/);
    assert.equal(sentTexts[1], '查看本轮图片');
  }

  // 8d. window-identity-mismatch clears cachedWindow and blocks CUA fallback
  {
    const rt = makeFakeRuntime();
    let cuaCalls = 0;
    const driver = createNativeDriver(rt, {
      fallbackPolicy: 'never',
      runHelper: async cmd => {
        if (cmd === 'prepare') {
          return { ok: false, code: 'window-identity-mismatch', phase: 'before-send', uiMutated: false, fallbackSafe: false };
        }
        throw new Error(`Unexpected ${cmd}`);
      }
    });
    const hybrid = createHybridDriver({ async dispatchNewTask() { cuaCalls++; return { ok: true }; } }, driver, { isCuaAvailable: () => true });
    assert.ok(rt.cachedWindow);
    await assert.rejects(
      hybrid.dispatchNewTask({ text: 'check', visionFolder: '/tmp/v' }),
      { code: 'window-identity-mismatch' }
    );
    assert.equal(rt.cachedWindow, null);
    assert.equal(cuaCalls, 0);
  }

  // 8e. canFallbackRelay requires explicit boolean false (missing fields rejected)
  assert.equal(canFallbackRelay({
    code: 'relay-not-connected', folderState: 'absent', menuClosed: true, contextStable: true,
    folderSelectionAttempted: false, pasteAttempted: false, submitted: false
  }), true);
  assert.equal(canFallbackRelay({
    code: 'relay-not-connected', folderState: 'absent', menuClosed: true, contextStable: true,
    pasteAttempted: false, submitted: false
  }), false);
  assert.equal(canFallbackRelay({
    code: 'relay-not-connected', folderState: 'absent', menuClosed: true, contextStable: true,
    folderSelectionAttempted: false, submitted: false
  }), false);
});
