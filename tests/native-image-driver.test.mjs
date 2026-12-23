import test from 'node:test';
import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CuaGeminiDriver,
  countAttachmentMarkers,
  hasStrayAttachment,
  detectAttachmentError,
  detectUploadBusy,
  composerValue,
  diffTreeRows
} from '../src/backends/gemini-desktop/cua-driver.mjs';
import {
  sniffImageType,
  sha256Hex,
  snapshotImagesForUpload,
  verifyStagedImage
} from '../src/backends/gemini-desktop/native-attach.mjs';

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
]);
const VALID_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
  0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01
]);
const VALID_WEBP = Buffer.concat([
  Buffer.from('RIFF', 'latin1'),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'latin1'),
  Buffer.from('VP8 ', 'latin1')
]);

function makeTempDir(prefix = 'native-img-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakePasteboard({ onWriteImage } = {}) {
  const calls = [];
  return {
    calls,
    async withImageOnPasteboard(staged, paste) {
      calls.push({ op: 'withImageOnPasteboard', staged });
      if (onWriteImage) return onWriteImage(staged, paste);
      return paste({ width: 100, height: 100 });
    }
  };
}

function makeFakeDriver({ pasteboard, readSelectedConversation = async () => null, onScript } = {}) {
  let clock = 0;
  const scriptLog = [];
  const driver = new CuaGeminiDriver({
    autoLaunch: false,
    pasteboard,
    now: () => {
      clock += 100;
      return clock;
    },
    sleep: async () => {},
    checkPreflight: async () => ({
      ok: true,
      launcherAppPath: '/tmp/Custom Gemini.app',
      tz: 'America/Los_Angeles',
      checkedAt: Date.now()
    }),
    readSelectedConversation
  });
  driver.cursorDisabled = true;
  driver.cachedWindow = { pid: 501, windowId: 602 };
  driver._execScriptUnlocked = async (js, opts = {}) => {
    const entry = { js, opts };
    scriptLog.push(entry);
    opts.onWindowUsed?.(opts.pinnedWindow || { pid: 501, windowId: 602 });
    return onScript(js, opts, scriptLog.length);
  };
  return { driver, scriptLog };
}

async function execGeneratedScript(js, { app, cua = {}, justLaunched = false } = {}) {
  let fakeNow = 1_000_000;
  const fakeDate = {
    now: () => fakeNow
  };
  const cuaProxy = {
    sleep: async ms => {
      fakeNow += Number(ms) || 0;
    },
    call: async () => ({ ok: true }),
    ...cua
  };
  const fn = new AsyncFunction('app', 'cua', '__gdJustLaunched', 'Date', js);
  return fn(app, cuaProxy, justLaunched, fakeDate);
}

function makeNewChatTop({ model = 'Neon', hasSend = false, running = false, title = 'New chat' } = {}) {
  return [
    `AXWindow "Gemini — ${title}"`,
    '- [1] AXButton (New chat)',
    '- [2] AXTextArea (Assign a task)',
    `- [3] AXButton (${model}, Choose model) [id=tab_stop_model_selector]`,
    ...(hasSend ? ['- [4] AXButton (Send) [id=send_button]'] : []),
    ...(running ? ['- [5] AXButton (Stop response) [id=stop_button]'] : [])
  ].join('\n');
}

function makeReplyTop({ title = 'My Task', convId = 'conv-1', hasSend = false, running = false, selected = true } = {}) {
  return [
    `AXWindow "Gemini — ${title}"`,
    `- [1] AXButton (${title}, Ready) [id=sidebar.conversation.${convId}${selected ? ', selected=true' : ''}]`,
    '- [2] AXTextArea (What\'s next?)',
    ...(hasSend ? ['- [4] AXButton (Send) [id=send_button]'] : []),
    ...(running ? ['- [5] AXButton (Stop response) [id=stop_button]'] : [])
  ].join('\n');
}

function makeAttachLines(count, { extra = [] } = {}) {
  const lines = ['- [0] AXWindow'];
  for (let i = 1; i <= count; i++) {
    lines.push(`- [${10 + i}] AXButton (Remove image ${i}) [id=attachment_chip_${i}]`);
  }
  return [...lines, ...extra].join('\n');
}

// ============================================================================
// 1. snapshotImagesForUpload, sniffImageType & verifyStagedImage
// ============================================================================

test('snapshotImagesForUpload: stages valid PNG/JPEG/WebP with 0700 dir, 0600 files, hashes and metadata', () => {
  const root = makeTempDir();
  try {
    const srcDir = join(root, 'src');
    const stageDir = join(root, 'stage');
    const pngPath = join(root, 'a.png');
    const jpgPath = join(root, 'b.jpeg');
    const webpPath = join(root, 'c.webp');
    writeFileSync(pngPath, VALID_PNG);
    writeFileSync(jpgPath, VALID_JPEG);
    writeFileSync(webpPath, VALID_WEBP);

    const pngSt = statSync(pngPath);
    const jpgSt = statSync(jpgPath);
    const webpSt = statSync(webpPath);

    const staged = snapshotImagesForUpload([
      { relPath: 'a.png', absPath: pngPath, dev: pngSt.dev, ino: pngSt.ino },
      { relPath: 'b.jpeg', absPath: jpgPath, dev: jpgSt.dev, ino: jpgSt.ino },
      { relPath: 'c.webp', absPath: webpPath, dev: webpSt.dev, ino: webpSt.ino }
    ], stageDir);

    assert.equal(staged.length, 3);
    assert.equal(lstatSync(stageDir).mode & 0o777, 0o700);
    assert.deepEqual(staged.map(s => [s.index, s.relPath, s.uti, s.mime, s.bytes]), [
      [0, 'a.png', 'public.png', 'image/png', VALID_PNG.length],
      [1, 'b.jpeg', 'public.jpeg', 'image/jpeg', VALID_JPEG.length],
      [2, 'c.webp', 'org.webmproject.webp', 'image/webp', VALID_WEBP.length]
    ]);
    assert.equal(staged[0].sha256, sha256Hex(VALID_PNG));
    assert.equal(lstatSync(staged[0].stagedPath).mode & 0o777, 0o600);
    verifyStagedImage(staged[0]);

    // Empty / non-array returns [] without error
    assert.deepEqual(snapshotImagesForUpload([], join(root, 'unused')), []);
    assert.deepEqual(snapshotImagesForUpload(null, srcDir), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('snapshotImagesForUpload: rejects non-image content, truncated bytes, empty file, oversize, symlink, inode mismatch', () => {
  const root = makeTempDir();
  try {
    const stageDir = join(root, 'stage');

    // 1. Disguised text file (.png extension, plain text bytes)
    const fakePng = join(root, 'fake.png');
    writeFileSync(fakePng, Buffer.from('not really a png image at all'));
    assert.throws(
      () => snapshotImagesForUpload([{ relPath: 'fake.png', absPath: fakePng }], stageDir),
      err => err.code === 'image-not-decodable'
    );

    // 2. Truncated header (<12 bytes)
    const shortPng = join(root, 'short.png');
    writeFileSync(shortPng, VALID_PNG.subarray(0, 8));
    assert.equal(sniffImageType(VALID_PNG.subarray(0, 8)), null);
    assert.throws(
      () => snapshotImagesForUpload([{ relPath: 'short.png', absPath: shortPng }], stageDir),
      err => err.code === 'image-not-decodable'
    );

    // 3. Empty file
    const emptyFile = join(root, 'empty.png');
    writeFileSync(emptyFile, Buffer.alloc(0));
    assert.throws(
      () => snapshotImagesForUpload([{ relPath: 'empty.png', absPath: emptyFile }], stageDir),
      err => err.code === 'image-snapshot-failed' && /empty/i.test(err.message)
    );

    // 4. Oversize image
    const bigPng = join(root, 'big.png');
    writeFileSync(bigPng, Buffer.concat([VALID_PNG, Buffer.alloc(64)]));
    assert.throws(
      () => snapshotImagesForUpload([{ relPath: 'big.png', absPath: bigPng }], stageDir, { maxBytes: 32 }),
      err => err.code === 'image-too-large'
    );

    // 5. Symlink source file (O_NOFOLLOW)
    const realPng = join(root, 'real.png');
    const linkPng = join(root, 'link.png');
    writeFileSync(realPng, VALID_PNG);
    symlinkSync(realPng, linkPng);
    assert.throws(
      () => snapshotImagesForUpload([{ relPath: 'link.png', absPath: linkPng }], stageDir),
      err => err.code === 'image-snapshot-failed'
    );

    // 6. Inode mismatch (file swapped after validation)
    const st = statSync(realPng);
    assert.throws(
      () => snapshotImagesForUpload([{ relPath: 'real.png', absPath: realPng, dev: st.dev, ino: st.ino + 1 }], stageDir),
      err => err.code === 'image-snapshot-failed' && /inode mismatch/i.test(err.message)
    );

    // 7. Symlink staging directory
    const symStage = join(root, 'sym-stage');
    symlinkSync(stageDir, symStage);
    assert.throws(
      () => snapshotImagesForUpload([{ relPath: 'real.png', absPath: realPng }], symStage),
      err => err.code === 'image-snapshot-failed' && /private directory/i.test(err.message)
    );

    // 8. Tampered staged copy caught by verifyStagedImage
    const [okStaged] = snapshotImagesForUpload([{ relPath: 'real.png', absPath: realPng }], stageDir);
    writeFileSync(okStaged.stagedPath, VALID_JPEG);
    assert.throws(
      () => verifyStagedImage(okStaged),
      err => err.code === 'image-snapshot-tampered'
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. Attachment AX parsing helpers
// ============================================================================

test('cua-driver attachment helpers ignore sidebar and detect errors/busy/composer value/diffs', () => {
  const tree = [
    '- [1] AXImage (Logo) [id=sidebar.avatar]',
    '- [2] AXStaticText (Upload failed) [id=sidebar.conversation.c1]',
    '- [3] AXButton (Remove image) [id=attachment_chip_1]',
    '- [4] AXProgressIndicator (Uploading)'
  ].join('\n');

  assert.equal(countAttachmentMarkers(tree), 1);
  assert.equal(hasStrayAttachment(tree), true);
  assert.equal(detectAttachmentError(tree), '');
  assert.equal(detectUploadBusy(tree), true);
  assert.equal(detectAttachmentError('- [9] AXStaticText (上传失败，请重试)'), '上传失败');
  assert.equal(detectAttachmentError('- [9] AXStaticText (Image is too large)'), 'Image is too large');

  assert.equal(composerValue({
    elements: [{ element_index: 2, role: 'AXTextArea', value: '' }]
  }, 2), '');
  assert.equal(composerValue({
    structuredContent: { elements: [{ index: 2, role_description: 'text area', value: 'draft' }] }
  }, 2), 'draft');
  assert.equal(composerValue({
    tree_markdown: '- [2] AXTextArea (Assign a task)'
  }, 2), null);

  assert.deepEqual(
    diffTreeRows('- [1] AXButton (A)\n- [2] AXStaticText (x) [id=sidebar.1]', '- [1] AXButton (A)\n- [9] AXStaticText (New Row)\n- [3] AXStaticText (y) [id=sidebar.2]'),
    ['- AXStaticText (New Row)']
  );
});

// ============================================================================
// 3. dispatchNewTask with images (happy path + failures + attachment count drop)
// ============================================================================

test('dispatchNewTask with images: pins window, pastes 2 images via fake pasteboard, verifies markers and sends', async () => {
  const pasteboard = makeFakePasteboard();
  let attachedCount = 0;
  let sendClicked = false;
  let setValueText = null;
  let hotkeys = [];

  const app = {
    async getState(opts = {}) {
      if (opts.query === 'AXButton') {
        const rows = sendClicked
          ? '- [20] AXButton ([GD:tag1] New Image Task, In progress) [id=sidebar.conversation.conv-new]'
          : '- [20] AXButton (Old Task, Ready) [id=sidebar.conversation.conv-old]';
        return { tree_markdown: rows };
      }
      if (opts.tree_format === 'both') {
        return {
          snapshot_id: 'snap-1',
          tree_markdown: makeNewChatTop({ hasSend: Boolean(setValueText), running: sendClicked }),
          elements: [{ element_index: 2, role: 'AXTextArea', value: setValueText || '' }]
        };
      }
      if (opts.max_elements === 1500) {
        return { tree_markdown: makeAttachLines(attachedCount) };
      }
      if (opts.query && opts.query.includes('AXImage')) {
        return { tree_markdown: '' };
      }
      return {
        tree_markdown: makeNewChatTop({ hasSend: Boolean(setValueText), running: sendClicked })
      };
    },
    async setValue(_idx, text) {
      setValueText = text;
      return { ok: true };
    },
    async click(idx) {
      if (idx === 4) sendClicked = true;
      return { ok: true };
    }
  };
  const cua = {
    async call(tool, args) {
      if (tool === 'hotkey') {
        hotkeys.push(args);
        attachedCount += 1;
      }
      return { ok: true };
    }
  };

  const { driver, scriptLog } = makeFakeDriver({
    pasteboard,
    onScript: js => execGeneratedScript(js, { app, cua })
  });

  const images = [
    { relPath: '1.png', stagedPath: '/tmp/fake-1.png', bytes: 16, uti: 'public.png' },
    { relPath: '2.jpg', stagedPath: '/tmp/fake-2.jpg', bytes: 16, uti: 'public.jpeg' }
  ];
  const res = await driver.dispatchNewTask({ text: 'Inspect both', shortTag: 'tag1', modelLabel: 'Neon', images });

  assert.equal(res.ok, true);
  assert.equal(res.submitted, true);
  assert.equal(res.attachedImages, 2);
  assert.equal(res.convId, 'conv-new');
  assert.equal(sendClicked, true);
  assert.equal(setValueText, 'Inspect both');
  assert.equal(hotkeys.length, 2);
  assert.equal(scriptLog.length, 4); // prep + 2 paste + send
  assert.equal(scriptLog[0].opts.submitsPrompt, false);
  assert.equal(scriptLog[1].opts.submitsPrompt, false);
  assert.deepEqual(scriptLog[1].opts.pinnedWindow, { pid: 501, windowId: 602 });
  assert.equal(scriptLog[3].opts.submitsPrompt, true);
  assert.deepEqual(scriptLog[3].opts.pinnedWindow, { pid: 501, windowId: 602 });
  assert.deepEqual(
    pasteboard.calls.map(c => c.op),
    ['withImageOnPasteboard', 'withImageOnPasteboard']
  );
});

test('dispatchNewTask with images: aborts without sending when native upload fails (attachment-rejected)', async () => {
  const pasteboard = makeFakePasteboard();
  let uploadFailed = false;
  let sendCalled = false;

  const app = {
    async getState(opts = {}) {
      if (opts.tree_format === 'both') {
        return {
          snapshot_id: 'snap-err',
          tree_markdown: makeNewChatTop(),
          elements: [{ element_index: 2, role: 'AXTextArea', value: '' }]
        };
      }
      if (opts.max_elements === 1500) {
        return {
          tree_markdown: uploadFailed ? '- [30] AXStaticText (Upload failed: unsupported image)' : makeNewChatTop()
        };
      }
      if (opts.query && opts.query.includes('AXImage')) return { tree_markdown: '' };
      return { tree_markdown: makeNewChatTop() };
    },
    async setValue() {
      sendCalled = true;
      return { ok: true };
    },
    async click() {
      sendCalled = true;
      return { ok: true };
    }
  };
  const cua = {
    async call(tool) {
      if (tool === 'hotkey') uploadFailed = true;
      return { ok: true };
    }
  };

  const { driver, scriptLog } = makeFakeDriver({
    pasteboard,
    onScript: js => execGeneratedScript(js, { app, cua })
  });

  await assert.rejects(
    () => driver.dispatchNewTask({
      text: 'Do not send',
      images: [{ relPath: 'bad.png', stagedPath: '/tmp/bad.png', bytes: 16, uti: 'public.png' }]
    }),
    err => err.code === 'attachment-rejected'
  );
  assert.equal(sendCalled, false);
  assert.equal(scriptLog.some(s => s.opts.submitsPrompt), false);
});

test('dispatchNewTask with images: aborts without sending when attachment count decreases before send', async () => {
  const pasteboard = makeFakePasteboard();
  let attachedCount = 0;
  let sendAttempted = false;

  const app = {
    async getState(opts = {}) {
      if (opts.tree_format === 'both') {
        return {
          snapshot_id: 'snap-drop',
          tree_markdown: makeNewChatTop(),
          elements: [{ element_index: 2, role: 'AXTextArea', value: '' }]
        };
      }
      if (opts.max_elements === 1500) {
        return { tree_markdown: makeAttachLines(attachedCount) };
      }
      if (opts.query && opts.query.includes('AXImage')) return { tree_markdown: '' };
      return { tree_markdown: makeNewChatTop() };
    },
    async setValue() {
      sendAttempted = true;
      return { ok: true };
    },
    async click() {
      sendAttempted = true;
      return { ok: true };
    }
  };
  const cua = {
    async call(tool) {
      if (tool === 'hotkey') attachedCount += 1;
      return { ok: true };
    }
  };

  const { driver } = makeFakeDriver({
    pasteboard,
    onScript: (js, opts) => {
      // Simulate attachment disappearing right before the final send script runs
      if (opts.submitsPrompt) attachedCount = 1;
      return execGeneratedScript(js, { app, cua });
    }
  });

  await assert.rejects(
    () => driver.dispatchNewTask({
      text: 'Must not send with missing image',
      images: [
        { relPath: '1.png', stagedPath: '/tmp/1.png', bytes: 16, uti: 'public.png' },
        { relPath: '2.png', stagedPath: '/tmp/2.png', bytes: 16, uti: 'public.png' }
      ]
    }),
    err => err.code === 'attachment-removed'
  );
  assert.equal(sendAttempted, false);
});

test('dispatchNewTask with images: preserves unexpected composer text and stops before sending', async () => {
  const pasteboard = makeFakePasteboard();
  let modes = [];
  let pastedText = '';
  let cleared = false;

  const app = {
    async getState(opts = {}) {
      if (opts.tree_format === 'both') {
        return {
          snapshot_id: 'snap-txt',
          tree_markdown: makeNewChatTop(),
          elements: [{ element_index: 2, role: 'AXTextArea', value: pastedText }]
        };
      }
      if (opts.max_elements === 1500) return { tree_markdown: makeNewChatTop() };
      if (opts.query && opts.query.includes('AXImage')) return { tree_markdown: '' };
      return { tree_markdown: makeNewChatTop() };
    },
    async setValue(_idx, text) {
      if (text === '') cleared = true;
      pastedText = text;
      return { ok: true };
    }
  };
  const cua = {
    async call(tool, args) {
      if (tool === 'hotkey') {
        modes.push(args.delivery_mode || 'background');
        pastedText = 'oops-clipboard-text';
      }
      return { ok: true };
    }
  };

  const { driver, scriptLog } = makeFakeDriver({
    pasteboard,
    onScript: js => execGeneratedScript(js, { app, cua })
  });

  await assert.rejects(
    () => driver.dispatchNewTask({
      text: 'Never send',
      images: [{ relPath: '1.png', stagedPath: '/tmp/1.png', bytes: 16, uti: 'public.png' }]
    }),
    err => err.code === 'paste-inserted-text'
  );
  assert.deepEqual(modes, ['background']);
  assert.equal(cleared, false);
  assert.equal(scriptLog.some(s => s.opts.submitsPrompt), false);
});

test('dispatchNewTask with images: fails without pasteboard guard or when composer has draft/stray attachment', async () => {
  // Missing pasteboard guard
  const { driver: noPbDriver } = makeFakeDriver({
    pasteboard: null,
    onScript: () => ({ ok: true, prepared: true, actualModelLabel: 'Neon' })
  });
  await assert.rejects(
    () => noPbDriver.dispatchNewTask({
      text: 'Hello',
      images: [{ relPath: '1.png', stagedPath: '/tmp/1.png', bytes: 16, uti: 'public.png' }]
    }),
    err => err.code === 'clipboard-guard-unavailable'
  );

  // Composer draft present -> aborts in prep before touching pasteboard
  const pasteboard = makeFakePasteboard();
  const appWithDraft = {
    async getState(opts = {}) {
      if (opts.tree_format === 'both') {
        return {
          snapshot_id: 'snap-d',
          tree_markdown: makeNewChatTop(),
          elements: [{ element_index: 2, role: 'AXTextArea', value: 'user typing...' }]
        };
      }
      if (opts.max_elements === 1500) return { tree_markdown: '' };
      if (opts.query && opts.query.includes('AXImage')) return { tree_markdown: '' };
      return { tree_markdown: makeNewChatTop() };
    }
  };
  const { driver: draftDriver } = makeFakeDriver({
    pasteboard,
    onScript: js => execGeneratedScript(js, { app: appWithDraft })
  });
  await assert.rejects(
    () => draftDriver.dispatchNewTask({
      text: 'Hello',
      images: [{ relPath: '1.png', stagedPath: '/tmp/1.png', bytes: 16, uti: 'public.png' }]
    }),
    err => err.code === 'composer-draft-or-unknown' || err.code === 'composer-draft-present'
  );
  assert.equal(pasteboard.calls.length, 0);
});

// ============================================================================
// 4. replyToConversation with images (续聊)
// ============================================================================

test('replyToConversation with images: happy path pins conversation, pastes image, and sends', async () => {
  const pasteboard = makeFakePasteboard();
  let attachedCount = 0;
  let setValueText = null;
  let sendClicked = false;

  const app = {
    async getState(opts = {}) {
      if (opts.tree_format === 'both') {
        return {
          snapshot_id: 'snap-r',
          tree_markdown: makeReplyTop({ hasSend: Boolean(setValueText) }),
          elements: [{ element_index: 2, role: 'AXTextArea', value: setValueText || '' }]
        };
      }
      if (opts.max_elements === 1500) {
        return { tree_markdown: makeAttachLines(attachedCount) };
      }
      if (opts.query && opts.query.includes('AXImage')) return { tree_markdown: '' };
      return { tree_markdown: makeReplyTop({ hasSend: Boolean(setValueText) }) };
    },
    async setValue(_idx, text) {
      setValueText = text;
      return { ok: true };
    },
    async click(idx) {
      if (idx === 4) sendClicked = true;
      return { ok: true };
    }
  };
  const cua = {
    async call(tool) {
      if (tool === 'hotkey') attachedCount += 1;
      return { ok: true };
    }
  };

  const { driver, scriptLog } = makeFakeDriver({
    pasteboard,
    readSelectedConversation: async () => ({
      ok: true,
      convId: 'conv-1',
      windowId: 602,
      windowTitle: 'Gemini — My Task'
    }),
    onScript: js => execGeneratedScript(js, { app, cua })
  });

  const res = await driver.replyToConversation({
    convId: 'conv-1',
    text: 'Follow up with screenshot',
    images: [{ relPath: 'shot.png', stagedPath: '/tmp/shot.png', bytes: 16, uti: 'public.png' }]
  });

  assert.equal(res.ok, true);
  assert.equal(res.submitted, true);
  assert.equal(res.attachedImages, 1);
  assert.equal(setValueText, 'Follow up with screenshot');
  assert.equal(sendClicked, true);
  assert.equal(scriptLog.length, 3); // prep + paste + send
  assert.equal(scriptLog[0].opts.submitsPrompt, false);
  assert.equal(scriptLog[1].opts.submitsPrompt, false);
  assert.equal(scriptLog[2].opts.submitsPrompt, true);
});

test('replyToConversation with images: blocks send on attachment drop, upload stuck, or conversation drift', async () => {
  // Branch A: attachment count drops before send -> returns attachment-removed without sending
  {
    const pasteboard = makeFakePasteboard();
    let attachedCount = 0;
    let sendAttempted = false;
    const app = {
      async getState(opts = {}) {
        if (opts.tree_format === 'both') {
          return {
            snapshot_id: 'snap-r2',
            tree_markdown: makeReplyTop(),
            elements: [{ element_index: 2, role: 'AXTextArea', value: '' }]
          };
        }
        if (opts.max_elements === 1500) return { tree_markdown: makeAttachLines(attachedCount) };
        if (opts.query && opts.query.includes('AXImage')) return { tree_markdown: '' };
        return { tree_markdown: makeReplyTop() };
      },
      async setValue() { sendAttempted = true; return { ok: true }; },
      async click() { sendAttempted = true; return { ok: true }; }
    };
    const cua = {
      async call(tool) {
        if (tool === 'hotkey') attachedCount += 1;
        return { ok: true };
      }
    };
    const { driver } = makeFakeDriver({
      pasteboard,
      readSelectedConversation: async () => ({ ok: true, convId: 'conv-1', windowId: 602, windowTitle: 'Gemini — My Task' }),
      onScript: (js, opts) => {
        if (opts.submitsPrompt) attachedCount = 0;
        return execGeneratedScript(js, { app, cua });
      }
    });
    const res = await driver.replyToConversation({
      convId: 'conv-1',
      text: 'Do not send',
      images: [{ relPath: 'shot.png', stagedPath: '/tmp/shot.png', bytes: 16, uti: 'public.png' }]
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'attachment-removed');
    assert.equal(sendAttempted, false);
  }

  // Branch B: upload stuck before send -> returns attachment-upload-stuck without sending
  {
    const pasteboard = makeFakePasteboard();
    let attachedCount = 0;
    let uploading = false;
    let sendAttempted = false;
    const app = {
      async getState(opts = {}) {
        if (opts.tree_format === 'both') {
          return {
            snapshot_id: 'snap-r3',
            tree_markdown: makeReplyTop(),
            elements: [{ element_index: 2, role: 'AXTextArea', value: '' }]
          };
        }
        if (opts.max_elements === 1500) {
          return {
            tree_markdown: makeAttachLines(attachedCount, {
              extra: uploading ? ['- [50] AXProgressIndicator (Uploading)'] : []
            })
          };
        }
        if (opts.query && opts.query.includes('AXImage')) return { tree_markdown: '' };
        return { tree_markdown: makeReplyTop() };
      },
      async setValue() { sendAttempted = true; return { ok: true }; },
      async click() { sendAttempted = true; return { ok: true }; }
    };
    const cua = {
      async call(tool) {
        if (tool === 'hotkey') attachedCount += 1;
        return { ok: true };
      }
    };
    const { driver } = makeFakeDriver({
      pasteboard,
      readSelectedConversation: async () => ({ ok: true, convId: 'conv-1', windowId: 602, windowTitle: 'Gemini — My Task' }),
      onScript: (js, opts) => {
        if (opts.submitsPrompt) uploading = true;
        return execGeneratedScript(js, { app, cua });
      }
    });
    const res = await driver.replyToConversation({
      convId: 'conv-1',
      text: 'Do not send while uploading',
      images: [{ relPath: 'shot.png', stagedPath: '/tmp/shot.png', bytes: 16, uti: 'public.png' }]
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'attachment-upload-stuck');
    assert.equal(sendAttempted, false);
  }

  // Branch C: conversation drifts after images attached -> returns conversation-not-found without sending
  {
    const pasteboard = makeFakePasteboard();
    let attachedCount = 0;
    let drifted = false;
    let sendAttempted = false;
    const app = {
      async getState(opts = {}) {
        const title = drifted ? 'Other Chat' : 'My Task';
        if (opts.tree_format === 'both') {
          return {
            snapshot_id: 'snap-r4',
            tree_markdown: makeReplyTop({ title }),
            elements: [{ element_index: 2, role: 'AXTextArea', value: '' }]
          };
        }
        if (opts.max_elements === 1500) return { tree_markdown: makeAttachLines(attachedCount) };
        if (opts.query && opts.query.includes('AXImage')) return { tree_markdown: '' };
        return { tree_markdown: makeReplyTop({ title }) };
      },
      async setValue() { sendAttempted = true; return { ok: true }; },
      async click() { sendAttempted = true; return { ok: true }; }
    };
    const cua = {
      async call(tool) {
        if (tool === 'hotkey') attachedCount += 1;
        return { ok: true };
      }
    };
    const { driver } = makeFakeDriver({
      pasteboard,
      readSelectedConversation: async () => ({ ok: true, convId: 'conv-1', windowId: 602, windowTitle: 'Gemini — My Task' }),
      onScript: (js, opts) => {
        if (opts.submitsPrompt) drifted = true;
        return execGeneratedScript(js, { app, cua });
      }
    });
    const res = await driver.replyToConversation({
      convId: 'conv-1',
      text: 'Do not send to wrong chat',
      images: [{ relPath: 'shot.png', stagedPath: '/tmp/shot.png', bytes: 16, uti: 'public.png' }]
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'conversation-not-found');
    assert.equal(sendAttempted, false);
  }
});

test('native file buttons are detected before dispatch and sidebar names are excluded', () => {
  const buttons = '- [10] AXButton (Pasted image.png)\n- [11] AXButton (image.png) [id=sidebar.conversation.x]';
  assert.equal(countAttachmentMarkers(buttons), 1);
  assert.ok(hasStrayAttachment(buttons));
  assert.equal(hasStrayAttachment('- [12] AXButton (Add files)'),false);
});

test('only a real chip counts, and text-only tasks cannot inherit a pending image', async () => {
  const chip = '- [7] AXButton (Preview attachment photo.png, Remove attachment)';
  assert.equal(countAttachmentMarkers('- [4] AXImage (Status)\n- [6] AXButton (Upload files)'), 0);
  assert.equal(countAttachmentMarkers(chip),1);
  // The pointer rests on the first of two pictures, so Gemini also shows the button that removes it.
  const hovered = '- [1] AXButton (Preview attachment) [help="a.png"]\n- [2] AXButton (Remove attachment) [help="a.png"]\n- [3] AXButton (Preview attachment) [help="b.png"]';
  assert.equal(countAttachmentMarkers(hovered), 2);
  assert.equal(countAttachmentMarkers('- [2] AXButton (Remove attachment) [help="a.png"]'), 1, 'still a picture when nothing else shows it');
  const app = {
    async getState() { return {tree_markdown: makeNewChatTop() + '\n' + chip}; },
    async setValue() { throw new Error('unexpected prompt insertion'); }
  };
  const {driver} = makeFakeDriver({onScript:js=>execGeneratedScript(js,{app,cua:{}})});
  await assert.rejects(driver.dispatchNewTask({text:'plain'}),e=>e.code==='composer-has-attachments');
});

// ============================================================================
// 5. Shallow + full cross-check, shallow post-paste confirmation & drift guards
// ============================================================================

test('dual-image fast path: shallow+full cross-check & shallow observe cut full-tree reads from 11 to 4 with one mount delay', async () => {
  const pasteboard = makeFakePasteboard();
  let attachedCount = 0;
  let setValueText = null;
  let sendClicked = false;
  const fullCallsPerScript = [];
  const sleeps = [];
  const hotkeys = [];

  const makeTopWithChips = (opts = {}) => {
    const base = makeNewChatTop(opts);
    const chips = makeAttachLines(attachedCount);
    return chips ? `${base}\n${chips}` : base;
  };

  let currentScriptIdx = -1;
  const app = {
    async getState(opts = {}) {
      if (opts.query === 'AXButton') {
        const rows = sendClicked
          ? '- [20] AXButton ([GD:fast2] Dual Fast, In progress) [id=sidebar.conversation.conv-fast]'
          : '- [20] AXButton (Old Task, Ready) [id=sidebar.conversation.conv-old]';
        return { tree_markdown: rows };
      }
      if (opts.tree_format === 'both') {
        return {
          snapshot_id: `snap-fast-${attachedCount}`,
          tree_markdown: makeTopWithChips({ hasSend: Boolean(setValueText), running: sendClicked }),
          elements: [{ element_index: 2, role: 'AXTextArea', value: setValueText || '' }]
        };
      }
      if (opts.max_elements === 1500) {
        fullCallsPerScript[currentScriptIdx] = (fullCallsPerScript[currentScriptIdx] || 0) + 1;
        return { tree_markdown: makeTopWithChips({ hasSend: Boolean(setValueText), running: sendClicked }) };
      }
      return { tree_markdown: makeTopWithChips({ hasSend: Boolean(setValueText), running: sendClicked }) };
    },
    async setValue(_idx, text) {
      setValueText = text;
      return { ok: true };
    },
    async click(idx) {
      if (idx === 4) sendClicked = true;
      return { ok: true };
    }
  };

  const cua = {
    sleep: async ms => { sleeps.push(ms); },
    async call(tool, args) {
      if (tool === 'hotkey') {
        hotkeys.push(args);
        attachedCount += 1;
      }
      return { ok: true };
    }
  };

  const { driver } = makeFakeDriver({
    pasteboard,
    onScript: (js, _opts, idx) => {
      currentScriptIdx = idx - 1;
      fullCallsPerScript[currentScriptIdx] = 0;
      return execGeneratedScript(js, { app, cua });
    }
  });

  const res = await driver.dispatchNewTask({
    text: 'Check both images fast',
    shortTag: 'fast2',
    modelLabel: 'Neon',
    images: [
      { relPath: '07.png', stagedPath: '/tmp/07.png', bytes: 16, uti: 'public.png' },
      { relPath: '08.png', stagedPath: '/tmp/08.png', bytes: 16, uti: 'public.png' }
    ]
  });

  assert.equal(res.ok, true);
  assert.equal(res.submitted, true);
  assert.equal(res.attachedImages, 2);
  assert.equal(hotkeys.length, 2);
  // prep=0, paste1=1 (settle only; observe uses shallow), paste2=1, send=2 (guard + post-setValue full checks)
  assert.deepEqual(fullCallsPerScript, [0, 1, 1, 2]);
  assert.equal(sleeps.filter(ms => ms === 700).length, 1);
});

test('buildPasteScript blocks paste before hotkey when window switches back to an old conversation after settle', async () => {
  const pasteboard = makeFakePasteboard();
  let switchedToOld = false;
  let pasteCalls = 0;
  let sendAttempted = false;
  let settleFullReads = 0;

  const app = {
    async getState(opts = {}) {
      if (opts.tree_format === 'both') {
        if (switchedToOld) {
          return {
            snapshot_id: 'snap-old',
            tree_markdown: [
              'AXWindow "Gemini — Old Conversation"',
              '- [1] AXButton (New chat)',
              '- [2] AXTextArea (Assign a task)',
              '- [11] AXButton (Remove image 1) [id=attachment_chip_1]',
              '- [12] AXButton (Remove image 2) [id=attachment_chip_2]'
            ].join('\n'),
            elements: [{ element_index: 2, role: 'AXTextArea', value: '' }]
          };
        }
        return {
          snapshot_id: 'snap-new',
          tree_markdown: makeNewChatTop(),
          elements: [{ element_index: 2, role: 'AXTextArea', value: '' }]
        };
      }
      if (opts.max_elements === 1500) {
        settleFullReads += 1;
        // Simulate window switching back to an old conversation right after settle finishes
        if (settleFullReads === 1) switchedToOld = true;
        return { tree_markdown: makeNewChatTop() };
      }
      return { tree_markdown: makeNewChatTop() };
    },
    async setValue() { sendAttempted = true; return { ok: true }; },
    async click() { sendAttempted = true; return { ok: true }; }
  };

  const cua = {
    async call(tool) {
      if (tool === 'hotkey') pasteCalls += 1;
      return { ok: true };
    }
  };

  const { driver } = makeFakeDriver({
    pasteboard,
    onScript: js => execGeneratedScript(js, { app, cua })
  });

  await assert.rejects(
    () => driver.dispatchNewTask({
      text: 'Must not paste into old chat',
      images: [
        { relPath: '07.png', stagedPath: '/tmp/07.png', bytes: 16, uti: 'public.png' },
        { relPath: '08.png', stagedPath: '/tmp/08.png', bytes: 16, uti: 'public.png' }
      ]
    }),
    err => err.code === 'selection-drifted'
  );
  assert.equal(pasteCalls, 0);
  assert.equal(sendAttempted, false);
});

test('buildPasteScript blocks paste before hotkey when the composer snapshot folder changes', async () => {
  const pasteboard = makeFakePasteboard();
  let folderAttached = false;
  let pasteCalls = 0;
  let settleFullReads = 0;

  const app = {
    async getState(opts = {}) {
      if (opts.tree_format === 'both') {
        const extra = folderAttached
          ? '\n- [8] AXButton (Remove) [desc=Remove this selection]\n- [9] AXButton (ForeignFolder)'
          : '';
        return {
          snapshot_id: 'snap-folder',
          tree_markdown: makeNewChatTop() + extra,
          elements: [{ element_index: 2, role: 'AXTextArea', value: '' }]
        };
      }
      if (opts.max_elements === 1500) {
        settleFullReads += 1;
        if (settleFullReads === 1) folderAttached = true;
        return { tree_markdown: makeNewChatTop() };
      }
      return { tree_markdown: makeNewChatTop() };
    }
  };

  const cua = {
    async call(tool) {
      if (tool === 'hotkey') pasteCalls += 1;
      return { ok: true };
    }
  };

  const { driver } = makeFakeDriver({
    pasteboard,
    onScript: js => execGeneratedScript(js, { app, cua })
  });

  await assert.rejects(
    () => driver.dispatchNewTask({
      text: 'Must not paste with unexpected folder',
      images: [{ relPath: '07.png', stagedPath: '/tmp/07.png', bytes: 16, uti: 'public.png' }]
    }),
    err => err.code === 'vision-folder-changed'
  );
  assert.equal(pasteCalls, 0);
});

test('buildPasteScript detects conversation drift during settle or observe without re-pasting or sending', async () => {
  const pasteboard = makeFakePasteboard();
  let pasted = false;
  let pasteCalls = 0;
  let sendAttempted = false;

  const app = {
    async getState(opts = {}) {
      if (opts.tree_format === 'both') {
        if (pasted) {
          // Right after paste, the window switches to a different conversation containing 2 old chips
          return {
            snapshot_id: 'snap-drifted',
            tree_markdown: [
              'AXWindow "Gemini — Different Session"',
              '- [1] AXButton (Different Session, Ready) [id=sidebar.conversation.conv-other, selected=true]',
              '- [2] AXTextArea (What\'s next?)',
              '- [11] AXButton (Remove image 1) [id=attachment_chip_1]',
              '- [12] AXButton (Remove image 2) [id=attachment_chip_2]'
            ].join('\n'),
            elements: [{ element_index: 2, role: 'AXTextArea', value: '' }]
          };
        }
        return {
          snapshot_id: 'snap-r',
          tree_markdown: makeReplyTop(),
          elements: [{ element_index: 2, role: 'AXTextArea', value: '' }]
        };
      }
      if (opts.max_elements === 1500) {
        return { tree_markdown: makeReplyTop() };
      }
      return { tree_markdown: makeReplyTop() };
    },
    async setValue() { sendAttempted = true; return { ok: true }; },
    async click() { sendAttempted = true; return { ok: true }; }
  };

  const cua = {
    async call(tool) {
      if (tool === 'hotkey') {
        pasteCalls += 1;
        pasted = true;
      }
      return { ok: true };
    }
  };

  const { driver } = makeFakeDriver({
    pasteboard,
    readSelectedConversation: async () => ({
      ok: true,
      convId: 'conv-1',
      windowId: 602,
      windowTitle: 'Gemini — My Task'
    }),
    onScript: js => execGeneratedScript(js, { app, cua })
  });

  await assert.rejects(
    () => driver.replyToConversation({
      convId: 'conv-1',
      text: 'Must stop on drift after paste',
      images: [{ relPath: '07.png', stagedPath: '/tmp/07.png', bytes: 16, uti: 'public.png' }]
    }),
    err => err.code === 'selection-drifted'
  );
  assert.equal(pasteCalls, 1);
  assert.equal(sendAttempted, false);
});

test('prep waitComposerReady retries briefly until composer mounts after initial mount delay', async () => {
  const pasteboard = makeFakePasteboard();
  let prepBothReads = 0;
  let attachedCount = 0;
  let setValueText = null;
  let sendClicked = false;

  const app = {
    async getState(opts = {}) {
      if (opts.query === 'AXButton') {
        const rows = sendClicked
          ? '- [20] AXButton ([GD:mount1] Mounted, In progress) [id=sidebar.conversation.conv-m]'
          : '- [20] AXButton (Old, Ready) [id=sidebar.conversation.conv-0]';
        return { tree_markdown: rows };
      }
      if (opts.tree_format === 'both') {
        prepBothReads += 1;
        const chips = makeAttachLines(attachedCount);
        const md = makeNewChatTop({ hasSend: Boolean(setValueText), running: sendClicked }) + (chips ? `\n${chips}` : '');
        // Second both-read (first waitComposerReady probe) returns value: null as if still mounting
        const elements = prepBothReads === 2
          ? [{ element_index: 2, role: 'AXTextArea', value: 123 }]
          : [{ element_index: 2, role: 'AXTextArea', value: setValueText || '' }];
        return { snapshot_id: 'snap-m', tree_markdown: md, elements };
      }
      if (opts.max_elements === 1500) {
        const chips = makeAttachLines(attachedCount);
        return { tree_markdown: makeNewChatTop({ hasSend: Boolean(setValueText), running: sendClicked }) + (chips ? `\n${chips}` : '') };
      }
      return { tree_markdown: makeNewChatTop() };
    },
    async setValue(_idx, text) { setValueText = text; return { ok: true }; },
    async click(idx) { if (idx === 4) sendClicked = true; return { ok: true }; }
  };

  const cua = {
    async call(tool) {
      if (tool === 'hotkey') attachedCount += 1;
      return { ok: true };
    }
  };

  const { driver } = makeFakeDriver({
    pasteboard,
    onScript: js => execGeneratedScript(js, { app, cua })
  });

  const res = await driver.dispatchNewTask({
    text: 'Mount retry test',
    shortTag: 'mount1',
    images: [{ relPath: '07.png', stagedPath: '/tmp/07.png', bytes: 16, uti: 'public.png' }]
  });

  assert.equal(res.ok, true);
  assert.equal(res.submitted, true);
  assert.equal(res.attachedImages, 1);
});

test('settleAttachments catches deep full-tree busy/error even when shallow tree looks clean', async () => {
  const pasteboard = makeFakePasteboard();
  let attachedCount = 0;
  let deepErrorOnSend = false;
  let sendClicked = false;

  const app = {
    async getState(opts = {}) {
      const chips = makeAttachLines(attachedCount);
      const shallowMd = makeNewChatTop() + (chips ? `\n${chips}` : '');
      if (opts.tree_format === 'both') {
        return {
          snapshot_id: 'snap-deep',
          tree_markdown: shallowMd,
          elements: [{ element_index: 2, role: 'AXTextArea', value: '' }]
        };
      }
      if (opts.max_elements === 1500) {
        return {
          tree_markdown: shallowMd + (deepErrorOnSend ? '\n- [99] AXStaticText (Upload failed)' : '')
        };
      }
      return { tree_markdown: shallowMd };
    },
    async setValue() { sendClicked = true; return { ok: true }; },
    async click() { sendClicked = true; return { ok: true }; }
  };

  const cua = {
    async call(tool) {
      if (tool === 'hotkey') attachedCount += 1;
      return { ok: true };
    }
  };

  const { driver } = makeFakeDriver({
    pasteboard,
    onScript: (js, opts) => {
      if (opts.submitsPrompt) deepErrorOnSend = true;
      return execGeneratedScript(js, { app, cua });
    }
  });

  await assert.rejects(
    () => driver.dispatchNewTask({
      text: 'Must block on deep error before send',
      images: [{ relPath: '07.png', stagedPath: '/tmp/07.png', bytes: 16, uti: 'public.png' }]
    }),
    err => err.code === 'attachment-rejected'
  );
  assert.equal(sendClicked, false);
});

// Replay desktop changes between the initial selection check and a targeted paste.
// The shallow composer tree includes chips on current Gemini, but may omit deep errors.
async function replayImageDispatch(change) {
  let pasted = 0, sent = 0, text = '', phase = 0, composerReads = 0, fullReads = 0;
  const app = {
    async getState(options) {
      if (options.query === 'AXButton') return { tree_markdown: sent
        ? '- [20] AXButton ([GD:qa] New, In progress) [id=sidebar.conversation.new]'
        : '- [20] AXButton (Old, Ready) [id=sidebar.conversation.old]' };
      const shallow = options.max_depth === 2;
      if (!shallow) fullReads++;
      const changed = change === 'switch' && phase === 2 && shallow && ++composerReads >= 2;
      const removed = change === 'removed' && phase === 3 && shallow && ++composerReads >= 3;
      const title = changed ? 'Other conversation' : 'New chat';
      const top = makeNewChatTop({ title, hasSend: !!text, running: !!sent });
      const error = !shallow && pasted && change === 'deep-error' ? '\n- [22] AXStaticText (Upload failed)' : '';
      return {
        tree_markdown: top + '\n' + makeAttachLines(removed ? 0 : pasted) + error,
        snapshot_id: 'fresh',
        elements: [{ element_index: 2, role: 'AXTextArea', value: text }]
      };
    },
    async setValue(_idx, value) { text = value; return { ok:true }; },
    async click(idx) { if (idx === 4) sent++; return { ok:true }; }
  };
  const cua = { async call(tool) {
    assert.equal(tool, 'hotkey');
    pasted++;
    return { ok:true };
  } };
  const {driver} = makeFakeDriver({pasteboard:makeFakePasteboard(), onScript: (js,opts,n) => {
    phase = n;
    return execGeneratedScript(js,{app,cua});
  }});
  const images = [{relPath:'a.png'}, {relPath:'b.png'}];
  const outcome = await driver.dispatchNewTask({images,text:'Read both',shortTag:'qa',modelLabel:'Neon'})
    .catch(err=>({code:err.code,ok:false}));
  return {outcome,pasted,sent,text,fullReads};
}

test('changing conversations after the first image guard blocks the paste itself', async () => {
  const {outcome,pasted,sent,text} = await replayImageDispatch('switch');
  assert.equal(outcome.ok,false);
  assert.equal(pasted,0);
  assert.equal(sent,0);
  assert.equal(text,'');
});

test('a deep upload error hidden from the composer prevents sending and further pastes', async () => {
  const {outcome,pasted,sent,text} = await replayImageDispatch('deep-error');
  assert.equal(outcome.code,'attachment-rejected');
  assert.equal(pasted,1);
  assert.equal(sent,0);
  assert.equal(text,'');
});

test('two visible chips need one paste each and one confirmed submission', async t => {
  const {outcome,pasted,sent,fullReads} = await replayImageDispatch('normal');
  t.diagnostic('Full attachment reads: '+fullReads);
  assert.equal(outcome.submitted,true);
  assert.equal(pasted,2);
  assert.equal(sent,1);
});

test('a previously visible chip disappearing on the final snapshot blocks the next paste', async () => {
  const {outcome,pasted,sent} = await replayImageDispatch('removed');
  assert.equal(outcome.code,'attachment-removed');
  assert.equal(pasted,1);
  assert.equal(sent,0);
});
