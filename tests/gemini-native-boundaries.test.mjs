import test from 'node:test';
import assert from 'node:assert/strict';
import { DesktopRuntime, dispatchContext } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { stoppedBeforeSend } from '../src/backends/gemini-desktop/failure-evidence.mjs';
import { createNativeDriver, isZeroMutationFailure } from '../src/backends/gemini-desktop/native-driver.mjs';

const win = { pid: 123, windowId: 456, expectedStartUs: 789 };
const reply = { text: 'private prompt', convId: 'c1', expectedTitle: 'Same title', shortTag: 'tag', taskRoot: '/private/task' };
const images = [{ relPath: 'a.png' }, { relPath: 'b.png' }];

function fixture(fault) {
  const calls = [], leases = [];
  let restored = 0;
  const runtime = new DesktopRuntime({
    checkPreflight: async () => ({ ok: true, checkedAt: Date.now() }),
    pasteboard: {
      async withImageOnPasteboard(img, paste) {
        leases.push(img.relPath);
        try { return await paste({ changeCount: 100 + leases.length, pasteboardName: 'isolated' }); }
        finally { restored++; }
      }
    }
  });
  runtime.cachedWindow = win;
  const driver = createNativeDriver(runtime, {
    identityTimeoutMs: 5, identityIntervalMs: 1,
    async runHelper(command, args) {
      calls.push({ command, args });
      assert.ok(runtime.isGuiLocked());
      assert.deepEqual([args.pid, args.windowId, args.expectedStartUs], Object.values(win));
      const failure = fault?.(command, args);
      if (failure) return failure;
      switch (command) {
        case 'prepare': return { ok: true, baselineAttachments: 0, baselineAttachmentKeys: [] };
        case 'paste-image': return { ok: true, pasteState: 'confirmed', attachmentCount: leases.length, attachmentKeys: [...leases] };
        case 'send': return { ok: true, submitted: true, sendState: 'confirmed' };
        case 'snapshot': return { ok: true, md: '', complete: true, draftLength: 0 };
        default: assert.fail(command);
      }
    }
  });
  return { driver, calls, leases, restored: () => restored, commands: () => calls.map(c => c.command) };
}

for (const mode of ['new', 'reply']) {
  const send = (driver, args) => mode === 'new' ? driver.dispatchNewTask(args) : driver.replyToConversation(args);
  test(mode + ': both image leases are restored and exact attachment keys reach one Send', async () => {
    const f = fixture();
    let notified = 0;
    const result = await send(f.driver, { ...reply, images, onSubmitted: () => notified++ });
    assert.equal(result.submitted, true);
    assert.equal(notified, 1);
    assert.deepEqual(f.commands().filter(c => c !== 'snapshot'), ['prepare', 'paste-image', 'paste-image', 'send']);
    assert.deepEqual(f.leases, ['a.png', 'b.png']);
    assert.equal(f.restored(), 2);
    for (const [i, call] of f.calls.filter(c => c.command === 'paste-image').entries()) {
      assert.equal(call.args.expectedPasteboardChangeCount, 101 + i);
      assert.deepEqual(call.args.baselineAttachmentKeys, f.leases.slice(0, i));
      assert.equal(call.args.baselineAttachments, i);
      assert.equal(call.args.pasteboardName, 'isolated');
    }
    const final = f.calls.find(c => c.command === 'send').args;
    assert.equal(final.expectAttachments, 2);
    assert.deepEqual(final.expectAttachmentKeys, f.leases);
    if (mode === 'reply') {
      for (const {args} of f.calls) {
        assert.equal(args.convId, reply.convId);
        assert.equal(args.taskRoot, reply.taskRoot);
        assert.equal(args.shortTag, reply.shortTag);
        assert.equal(args.expectedTitle ?? args.titleHint, reply.expectedTitle);
      }
    }
  });

  for (const [stage, codes] of [
    ['prepare', ['draft-present', 'attachment-present', 'conversation-busy', 'conversation-ambiguous', 'selection-unconfirmed']],
    ['paste-image', ['title-changed', 'window-changed', 'paste-unconfirmed', 'attachment-uploading', 'attachment-error', 'attachment-count-mismatch']],
    ['send', ['draft-present', 'attachments-changed', 'composer-draft-or-unknown', 'folder-mismatch', 'selection-unconfirmed']]
  ]) test(mode + ': refusal at ' + stage + ' never replays or advances the transaction', async () => {
    for (const code of codes) {
      const f = fixture(command => command === stage && {
        ok: false, code, phase: 'before-send', uiMutated: false, fallbackSafe: true,
        ...(stage === 'paste-image' && { pasteState: 'unknown', pasteAttempted: true, readComplete: false })
      });
      let notified = false;
      const attempt = send(f.driver, { ...reply, images, onSubmitted: () => { notified = true; } });
      const result = mode === 'reply' ? await attempt : await attempt.then(() => assert.fail(code), err => err);
      assert.equal(result.code, stage === 'prepare' ? code : 'composer-cleanup-required');
      if (stage !== 'prepare') {
        assert.equal(result.causeCode, code);
        assert.equal(result.submitted, false);
        assert.doesNotMatch(result.message ?? result.error, /private prompt|private\/task/);
      }
      assert.equal(result.ok, false);
      assert.equal(notified, false);
      assert.deepEqual(f.commands(), stage === 'prepare' ? ['prepare'] : stage === 'paste-image'
        ? ['prepare', 'paste-image'] : ['prepare', 'paste-image', 'paste-image', 'send']);
      assert.equal(f.restored(), f.leases.length);
      if (stage !== 'prepare') {
        assert.equal(result.uiMutated, true);
        assert.equal(result.fallbackSafe, false);
      }
    }
  });
}

test('a changed task after the first paste cannot receive another paste or Send', async () => {
  const f = fixture((cmd, a) => cmd === 'paste-image' && a.baselineAttachments === 1 && {
    ok: false, code: 'selection-unconfirmed', pasteState: 'not-pasted', uiMutated: false
  });
  const receipt = await f.driver.replyToConversation({ ...reply, images });
  assert.equal(receipt.pastedCount, 1);
  assert.equal(receipt.uiMutated, true);
  assert.deepEqual(f.commands(), ['prepare', 'paste-image', 'paste-image']);
  assert.equal(f.restored(), 2);
});

test('lost paste receipt records uncertainty and never resumes the image sequence', async () => {
  const f = fixture(cmd => { if (cmd === 'paste-image') throw Error('lost receipt'); });
  const result = await f.driver.replyToConversation({ ...reply, images });
  assert.equal(result.pasteState, 'unknown');
  assert.equal(result.pasteAttempted, true);
  assert.equal(result.fallbackSafe, false);
  assert.equal(f.restored(), 1);
  assert.deepEqual(f.commands(), ['prepare', 'paste-image']);
});

test('pinned reply rechecks delivery and user state before Send', async () => {
  const f = fixture();
  let checks = 0;
  const result = await dispatchContext.run({ verifyBeforeSend: assert.fail }, () =>
    f.driver.replyToConversation({ ...reply, images, checkBeforeFollowup() {
      checks++;
      if (f.restored() === 2) throw Object.assign(Error('already delivered'), {code:'ABORT_ERR', name:'AbortError'});
    } }));
  assert.equal(result.code, 'composer-cleanup-required');
  assert.equal(result.causeCode, 'ABORT_ERR');
  assert.equal(result.submitted, false);
  assert.ok(checks >= 2);
  assert.deepEqual(f.commands(), ['prepare', 'paste-image', 'paste-image']);
});

test('stop retains explicit untouched evidence and treats a lost click as unknown', async () => {
  for (const clickedStop of [false, true]) {
    const f = fixture(() => { throw Object.assign(Error('lost'), { ok:false, phase:'before-send', clickedStop,
      uiMutated:false, fallbackSafe:true, code:'conversation-not-visible' }); });
    const result = await f.driver.stopConversation(reply);
    assert.equal(result.code, clickedStop ? 'stop-unknown' : 'conversation-not-visible');
    assert.equal(isZeroMutationFailure(result), !clickedStop);
    assert.deepEqual(f.commands(), ['stop']);
  }
});

for (const stage of ['prepare', 'paste-image']) {
  test(stage + ': stale failure cannot evict a newer window with the same PID and window ID', async () => {
    const replacement = { ...win, expectedStartUs: win.expectedStartUs + 1 };
    const f = fixture(cmd => {
      if (cmd !== stage) return;
      f.driver.cachedWindow = replacement;
      return { ok: false, code: 'window-lost', uiMutated: true, fallbackSafe: false };
    });
    const receipt = await f.driver.replyToConversation({ ...reply, images });
    assert.equal(receipt.ok, false);
    assert.deepEqual(f.commands(), stage === 'prepare' ? ['prepare'] : ['prepare', 'paste-image']);
    assert.deepEqual(f.driver.cachedWindow, replacement);
  });
}

test('native stop and evidence pin the original window before invoking Swift', async () => {
  const appIdentity = { pid: win.pid, startUs: win.expectedStartUs, windowId: win.windowId };
  const f = fixture(cmd => cmd === 'stop' ? { ok: true, stopped: true } : null);
  for (const bad of [null, ...Object.keys(appIdentity).flatMap(k => [
    { ...appIdentity, [k]: null }, { ...appIdentity, [k]: appIdentity[k] + 1 }
  ])]) {
    assert.equal((await f.driver.stopConversation({ ...reply, appIdentity: bad })).code, 'window-identity-mismatch');
    await assert.rejects(f.driver.getSidebarEvidence({ appIdentity: bad }), { code: 'window-identity-mismatch' });
  }
  assert.deepEqual(f.commands(), []);
  assert.equal((await f.driver.stopConversation({ ...reply, appIdentity })).stopped, true);
  const { pid, startUs, windowId } = await f.driver.getSidebarEvidence({ appIdentity });
  assert.deepEqual({ pid, startUs, windowId }, appIdentity);
  assert.deepEqual(f.commands(), ['stop', 'snapshot']);
  assert.ok(f.calls.every(call => call.args.exactStartUs === true));
});

test('direct vision and folder refusals carry before-send evidence through both driver APIs', async () => {
  const f = fixture();
  for (const [args, code] of [
    [{ requireVisionFolder: true }, 'vision-unconfirmed'],
    [{ priorFolder: 'relative' }, 'folder-mismatch'],
    [{ connectFolders: ['relative'] }, 'folder-mismatch'],
    [{ visionFolder: 'relative' }, 'folder-mismatch']
  ]) {
    const check = receipt => {
      assert.equal(receipt.code, code);
      assert.equal(receipt.phase, 'before-send');
      assert.equal(receipt.submitted, false);
      assert.equal(stoppedBeforeSend(receipt), true);
      return true;
    };
    check(await f.driver.replyToConversation({ ...reply, ...args }));
    await assert.rejects(f.driver.dispatchNewTask({ text: 'new', ...args }), check);
  }
  assert.deepEqual(f.commands(), []);
});

test('text and media preflight errors prove refusal without overwriting possible Send evidence', async () => {
  const f = fixture();
  for (const args of [reply, { ...reply, images }]) {
    for (const extra of [{}, { submissionUnconfirmed: true }, { code: 'send-unknown' }, { sendState: 'unknown' },
      { sendState: 'confirmed' }, { submitted: true }, { phase: 'after-send' }, { pressReported: false }]) {
      const error = Object.assign(Error('preflight'), { code: 'clash-tun-down' }, extra);
      f.driver.runtime.ensureIpPreflight = async () => { throw error; };
      await assert.rejects(f.driver.replyToConversation(args), e => e === error);
      assert.deepEqual({ ...error }, Object.keys(extra).length ? { code: 'clash-tun-down', ...extra }
        : { code: 'clash-tun-down', phase: 'before-send', submitted: false });
    }
  }
  assert.deepEqual(f.commands(), []);
});

test('queued text successor reads the preceding failed cleanup inside its one GUI lock', async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const f = fixture((cmd, args) => {
    if (cmd === 'detach-folder') {
      entered.resolve();
      return release.promise;
    }
    if (cmd === 'prepare' && args.connectFolders) return {
      ok: false, code: 'folder-connect-unconfirmed', folderSelectionAttempted: true, selectedFolder: '/w'
    };
    if (cmd === 'snapshot') return { ok: true, complete: true, folders: 1, draftLength: 0, md: '' };
  });
  const first = assert.rejects(f.driver.dispatchNewTask({ text: 'a', connectFolders: ['/w'] }),
    { code: 'folder-connect-unconfirmed' });
  await entered.promise;
  const next = f.driver.dispatchNewTask({ text: 'b' });
  release.resolve({ ok: false });
  await first;
  assert.equal((await next).submitted, true);
  assert.deepEqual(f.commands().slice(0, 4), ['prepare', 'detach-folder', 'prepare', 'send']);
  assert.deepEqual(f.calls[2].args.leftoverFolders, ['/w']);
  assert.equal(f.driver.runtime.leftoverFolders, null);
  assert.equal(f.driver.isGuiLocked(), false);
});
