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
import { countAttachmentMarkers, hasStrayAttachment } from '../src/backends/gemini-desktop/ax-parsers.mjs';
import { DesktopRuntime } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import {
  sniffImageType,
  sha256Hex,
  snapshotImagesForUpload,
  verifyStagedImage
} from '../src/backends/gemini-desktop/native-attach.mjs';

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

test('attachment markers exclude sidebar entries', () => {
  const tree = [
    '- [1] AXImage (Logo) [id=sidebar.avatar]',
    '- [2] AXStaticText (Upload failed) [id=sidebar.conversation.c1]',
    '- [3] AXButton (Remove image) [id=attachment_chip_1]',
    '- [4] AXProgressIndicator (Uploading)'
  ].join('\n');

  assert.equal(countAttachmentMarkers(tree), 1);
  assert.equal(hasStrayAttachment(tree), true);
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
  const runtime = new DesktopRuntime({checkPreflight:async()=>({ok:true,checkedAt:Date.now()})});
  runtime.cachedWindow={pid:55,windowId:8};
  const calls=[];
  const driver=createNativeDriver(runtime,{runHelper:async cmd=>{
    calls.push(cmd);
    return {ok:true,complete:true,draftLength:0,md:chip};
  }});
  await assert.rejects(driver.dispatchNewTask({text:'plain'}),{code:'attachment-present'});
  assert.deepEqual(calls,['snapshot']);
});
