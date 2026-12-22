import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { inspectAllowedHostMedia } from '../src/shared/host-media.mjs';
import { createCodexBackend, validateCodexImages } from '../src/backends/codex/index.mjs';
import { geminiImageQuestion, resolveGeminiImages } from '../src/backends/gemini-desktop/index.mjs';
import { snapshotImagesForUpload } from '../src/backends/gemini-desktop/native-attach.mjs';
import { createDefaultSettings } from '../src/shared/profiles.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JPG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x0c, 0x00, 0x00, 0x00]), Buffer.from('WEBP'), Buffer.from('VP8 ')]);

function setupFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wave1b-img-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const brainDir = join(root, 'brain');
  const outsideDir = join(root, 'outside');
  const stagingDir = join(root, 'staging');
  mkdirSync(join(cwd, 'shots'), { recursive: true });
  mkdirSync(join(brainDir, 'conv-1234', '.user_uploaded'), { recursive: true });
  mkdirSync(join(brainDir, 'conv-1234', '.system_generated'), { recursive: true });
  mkdirSync(join(brainDir, 'tempmediaStorage'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const cwdPng = join(cwd, 'shots', 'local.png');
  const uploadedPng = join(brainDir, 'conv-1234', '.user_uploaded', 'media_1.png');
  const tempJpg = join(brainDir, 'tempmediaStorage', 'media_2.jpg');
  const artifactWebp = join(brainDir, 'conv-1234', 'mockup.webp');
  const sysGenPng = join(brainDir, 'conv-1234', '.system_generated', 'hidden.png');
  const fakePng = join(brainDir, 'conv-1234', '.user_uploaded', 'secret.png');
  const outsidePng = join(outsideDir, 'evil.png');

  writeFileSync(cwdPng, PNG_BYTES);
  writeFileSync(uploadedPng, PNG_BYTES);
  writeFileSync(tempJpg, JPG_BYTES);
  writeFileSync(artifactWebp, WEBP_BYTES);
  writeFileSync(sysGenPng, PNG_BYTES);
  writeFileSync(fakePng, 'API_KEY=sk-secret-not-a-png');
  writeFileSync(outsidePng, PNG_BYTES);

  return { root, cwd, brainDir, outsideDir, stagingDir, cwdPng, uploadedPng, tempJpg, artifactWebp, sysGenPng, fakePng, outsidePng };
}

test('Wave 1B-3: allowlisted Antigravity host-uploaded media auto-stages cleanly for Codex and Gemini Desktop', t => {
  const f = setupFixture(t);
  const hostMediaOpts = { brainDir: f.brainDir };

  const codexPaths = validateCodexImages([f.cwdPng, f.uploadedPng, f.tempJpg, f.artifactWebp], f.cwd, {
    stagingDir: f.stagingDir,
    hostMediaOpts
  });
  assert.equal(codexPaths.length, 4);
  assert.equal(codexPaths[0], f.cwdPng, 'inside-cwd image stays in place');
  for (let i = 1; i < 4; i++) {
    assert.ok(codexPaths[i].startsWith(f.stagingDir), 'host media copied into private stagingDir');
    assert.equal(statSync(codexPaths[i]).mode & 0o777, 0o600);
  }
  assert.equal(statSync(f.stagingDir).mode & 0o777, 0o700);
  assert.deepEqual(readFileSync(codexPaths[1]), PNG_BYTES);
  assert.deepEqual(readFileSync(codexPaths[2]), JPG_BYTES);
  assert.deepEqual(readFileSync(codexPaths[3]), WEBP_BYTES);

  const gdResolved = resolveGeminiImages([f.cwdPng, f.uploadedPng, f.uploadedPng, f.tempJpg, f.artifactWebp], f.cwd, {
    hostMediaOpts
  });
  assert.equal(gdResolved.length, 4, 'duplicate host media path deduplicated');
  assert.equal(gdResolved[0].relPath, 'shots/local.png');
  assert.equal(gdResolved[1].hostMedia, true);
  assert.ok(gdResolved[1].relPath.startsWith('host-media/') && !gdResolved[1].relPath.includes(f.brainDir));

  const gdStaging = join(f.root, 'gd-upload');
  const snapshots = snapshotImagesForUpload(gdResolved, gdStaging);
  assert.equal(snapshots.length, 4);
  assert.deepEqual(readFileSync(snapshots[1].stagedPath), PNG_BYTES);
  assert.deepEqual(readFileSync(snapshots[2].stagedPath), JPG_BYTES);
  assert.deepEqual(readFileSync(snapshots[3].stagedPath), WEBP_BYTES);
});

test('Wave 1B-3: security guardrails reject outside-cwd, relative traversal, symlinks, hidden dirs, fake images, oversized files, and model requested_images', t => {
  const f = setupFixture(t);
  const hostMediaOpts = { brainDir: f.brainDir };

  assert.throws(() => validateCodexImages([f.outsidePng], f.cwd, { stagingDir: f.stagingDir, hostMediaOpts }),
    err => err.code === 'invalid-images' && /outside-working-directory/.test(err.message));
  assert.throws(() => resolveGeminiImages([f.outsidePng], f.cwd, { hostMediaOpts }),
    err => err.code === 'invalid-image' && /outside the effective cwd/.test(err.message));

  const relToBrain = relative(f.cwd, f.uploadedPng);
  assert.throws(() => validateCodexImages([relToBrain], f.cwd, { stagingDir: f.stagingDir, hostMediaOpts }),
    err => err.code === 'invalid-images' && /outside-working-directory/.test(err.message));
  assert.throws(() => resolveGeminiImages([relToBrain], f.cwd, { hostMediaOpts }),
    err => err.code === 'invalid-image' && /outside the effective cwd/.test(err.message));

  assert.throws(() => validateCodexImages([f.sysGenPng], f.cwd, { stagingDir: f.stagingDir, hostMediaOpts }),
    err => err.code === 'invalid-images' && /outside-working-directory/.test(err.message));
  assert.throws(() => resolveGeminiImages([f.sysGenPng], f.cwd, { hostMediaOpts }),
    err => err.code === 'invalid-image' && /outside the effective cwd/.test(err.message));

  assert.throws(() => validateCodexImages([f.fakePng], f.cwd, { stagingDir: f.stagingDir, hostMediaOpts }),
    err => err.code === 'invalid-images' && /image-not-decodable/.test(err.message));
  assert.throws(() => resolveGeminiImages([f.fakePng], f.cwd, { hostMediaOpts }),
    err => err.code === 'invalid-image' && /not a valid PNG\/JPEG\/WebP/.test(err.message));

  const leafLink = join(f.brainDir, 'conv-1234', '.user_uploaded', 'link.png');
  symlinkSync(f.outsidePng, leafLink);
  assert.throws(() => validateCodexImages([leafLink], f.cwd, { stagingDir: f.stagingDir, hostMediaOpts }),
    err => err.code === 'invalid-images' && /symlink-not-allowed/.test(err.message));
  assert.throws(() => resolveGeminiImages([leafLink], f.cwd, { hostMediaOpts }),
    err => err.code === 'invalid-image' && /symbolic link/.test(err.message));

  const dirLink = join(f.brainDir, 'linked-conv');
  symlinkSync(f.outsideDir, dirLink);
  const viaDirLink = join(dirLink, 'evil.png');
  assert.throws(() => validateCodexImages([viaDirLink], f.cwd, { stagingDir: f.stagingDir, hostMediaOpts }),
    err => err.code === 'invalid-images' && /symlink-not-allowed/.test(err.message));
  assert.throws(() => resolveGeminiImages([viaDirLink], f.cwd, { hostMediaOpts }),
    err => err.code === 'invalid-image' && /symbolic link/.test(err.message));

  const big = inspectAllowedHostMedia(f.uploadedPng, { brainDir: f.brainDir, maxBytes: 8 });
  assert.deepEqual(big, { allowed: false, reason: 'image-too-large' });

  const partialStage = join(f.root, 'partial-stage');
  assert.throws(() => validateCodexImages([f.uploadedPng, f.outsidePng], f.cwd, { stagingDir: partialStage, hostMediaOpts }),
    { code: 'invalid-images' });
  assert.equal(existsSync(partialStage), false, 'partial staging dir cleaned up on validation error');

  // Untrusted model requested_images must never accept host-media paths
  const q = geminiImageQuestion({ requestedImages: [f.uploadedPng] }, f.cwd);
  assert.match(q, /补图请求无效/);

  // P1-3: top-level <brain>/.user_uploaded/<file> layout is supported and still blocked in geminiImageQuestion
  const topUploadedDir = join(f.brainDir, '.user_uploaded');
  mkdirSync(topUploadedDir, { recursive: true });
  const topUploaded = join(topUploadedDir, 'top_upload.png');
  writeFileSync(topUploaded, PNG_BYTES);
  assert.equal(inspectAllowedHostMedia(topUploaded, hostMediaOpts).allowed, true);
  assert.equal(validateCodexImages([topUploaded], f.cwd, { stagingDir: join(f.root, 'top-stage'), hostMediaOpts }).length, 1);
  assert.equal(resolveGeminiImages([topUploaded], f.cwd, { hostMediaOpts })[0].hostMedia, true);
  assert.match(geminiImageQuestion({ requestedImages: [topUploaded] }, f.cwd), /补图请求无效/);

  // P1-2: hardlink from outside brainDir is rejected (st.nlink !== 1)
  const hardLink = join(f.brainDir, 'conv-1234', '.user_uploaded', 'hardlink.png');
  linkSync(f.outsidePng, hardLink);
  assert.equal(inspectAllowedHostMedia(hardLink, hostMediaOpts).allowed, false);
  assert.throws(() => validateCodexImages([hardLink], f.cwd, { stagingDir: join(f.root, 'hl-stage'), hostMediaOpts }),
    { code: 'invalid-images' });
  assert.throws(() => resolveGeminiImages([hardLink], f.cwd, { hostMediaOpts }),
    { code: 'invalid-image' });
});

test('Wave 1B-3: Codex execute passes staged --image path and cleans up staging directory after run', async t => {
  const f = setupFixture(t);
  const paths = getDataPaths(join(f.root, 'data'));
  const argDump = join(f.root, 'codex-args.json');
  const fakeBin = join(f.root, 'fake-codex');
  writeFileSync(fakeBin, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const imgIdx = args.indexOf('--image');
const imgPath = imgIdx >= 0 ? args[imgIdx + 1] : '';
fs.writeFileSync(${JSON.stringify(argDump)}, JSON.stringify({ args, imgPath, existsDuringRun: imgPath ? fs.existsSync(imgPath) : false }));
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'th-img-1' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'saw staged image' } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n');
`);
  chmodSync(fakeBin, 0o755);

  const codex = createCodexBackend({ codexBin: fakeBin, paths, hostMediaOpts: { brainDir: f.brainDir } });
  const settings = createDefaultSettings();
  settings.platforms.codex.experimentalAppServer = false;
  const res = await codex.execute({
    runId: 'run_img_stage_1',
    sessionId: 'codex_img_1',
    effectiveCwd: f.cwd,
    prompt: 'inspect uploaded screenshot',
    images: [f.uploadedPng],
    model: 'gpt-6.3-astra',
    effort: 'high',
    permission: 'read-only',
    settings,
    startFingerprint: {},
    modelWindows: { resolve: () => ({ contextWindow: 258400 }) },
    onEvent() {},
    async onUsage() {},
    onStatusLine() {},
    onProcessLaunched() {},
    onBackendSessionId() {},
    registerAbortHandler() {}
  });
  assert.equal(res.status, 'completed');
  assert.equal(res.finalText, 'saw staged image');

  const dumped = JSON.parse(readFileSync(argDump, 'utf8'));
  assert.equal(dumped.existsDuringRun, true, 'staged image existed during codex run');
  assert.ok(dumped.imgPath.startsWith(join(paths.runsRuntimeDir, 'run_img_stage_1', 'staged-images')));
  assert.equal(existsSync(join(paths.runsRuntimeDir, 'run_img_stage_1', 'staged-images')), false,
    'staging directory removed cleanly in finally');
});
