import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createVisionManifest,
  MANIFEST_BATCH_SIZE,
  MANIFEST_MAX_CLAIM_ROUNDS,
  MANIFEST_MAX_IMAGES
} from '../src/backends/gemini-desktop/vision-manifest.mjs';

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function setupWorkspace(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'gd-vision-manifest-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, 'ws');
  const outside = join(base, 'outside');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'evil.png'), 'outside-bytes');
  return { base, cwd, outside };
}

function writeImage(cwd, relPath, content = `img:${relPath}`) {
  const full = join(cwd, ...relPath.split('/'));
  const parent = join(cwd, ...relPath.split('/').slice(0, -1));
  mkdirSync(parent, { recursive: true });
  writeFileSync(full, content);
  return { full, content, digest: sha256(content) };
}

test('expands top-level directory with trailing slash, chunks into batches of 8 up to 32, and ignores nested/hidden/non-image files', (t) => {
  const { cwd, outside } = setupWorkspace(t);
  const dir = join(cwd, 'shots');
  mkdirSync(join(dir, 'nested'), { recursive: true });
  mkdirSync(join(dir, 'nested.png'), { recursive: true });

  for (let i = 1; i <= 10; i++) {
    const ext = i % 4 === 0 ? 'WEBP' : i % 3 === 0 ? 'jpeg' : i % 2 === 0 ? 'JPG' : 'png';
    writeImage(cwd, `shots/img-${String(i).padStart(2, '0')}.${ext}`);
  }
  writeFileSync(join(dir, '.hidden.png'), 'hidden');
  writeFileSync(join(dir, '.DS_Store'), 'ds');
  writeFileSync(join(dir, 'notes.txt'), 'text');
  writeFileSync(join(dir, 'anim.gif'), 'gif');
  symlinkSync(outside, join(dir, 'non-img-link'));
  writeImage(cwd, 'shots/nested/deep.png');
  writeImage(cwd, 'shots/nested.png/deeper.png');
  writeImage(cwd, 'cover.png');

  const manifest = createVisionManifest({
    cwd,
    images: ['cover.png', 'shots/img-02.JPG', 'shots/']
  });

  assert.equal(manifest.batches.length, 2);
  assert.equal(manifest.batches[0].length, MANIFEST_BATCH_SIZE);
  assert.equal(manifest.batches[1].length, 3);
  assert.equal(manifest.batches[0][0], 'cover.png');
  assert.equal(manifest.batches[0][1], 'shots/img-02.JPG');
  assert.equal(manifest.batches[0][2], 'shots/img-01.png');
  assert.equal(manifest.batches[1][2], 'shots/img-10.JPG');
  assert.equal(Object.isFrozen(manifest.batches), true);
  assert.equal(Object.isFrozen(manifest.batches[0]), true);

  const snap = manifest.snapshot();
  assert.equal(snap.totalImages, 11);
  assert.equal(snap.initial.length, 8);
  assert.equal(snap.claimed.length, 0);
  assert.equal(snap.claimRounds, 0);
  assert.equal(snap.remainingClaimRounds, MANIFEST_MAX_CLAIM_ROUNDS);
});

test('allows up to 32 images across 4 batches and rejects 33rd image', (t) => {
  const { cwd } = setupWorkspace(t);
  for (let i = 1; i <= MANIFEST_MAX_IMAGES; i++) {
    writeImage(cwd, `set/p${String(i).padStart(2, '0')}.png`);
  }

  const ok = createVisionManifest({ cwd, images: ['set/'] });
  assert.equal(ok.batches.length, 4);
  assert.deepEqual(ok.batches.map((b) => b.length), [8, 8, 8, 8]);

  writeImage(cwd, 'extra.png');
  assert.throws(
    () => createVisionManifest({ cwd, images: ['set/', 'extra.png'] }),
    (err) => err.code === 'manifest-limit-exceeded'
  );
  assert.throws(
    () => ok.record('extra.png', sha256('img:extra.png')),
    (err) => err.code === 'manifest-limit-exceeded'
  );
});

test('rejects invalid cwd, traversal, absolute paths, hidden paths, symlinks, hardlinks, and empty directories on init', (t) => {
  const { cwd, outside } = setupWorkspace(t);
  writeImage(cwd, 'ok.png');
  writeImage(cwd, '.secret/a.png');
  writeImage(cwd, 'shots/.hidden.png');
  mkdirSync(join(cwd, 'empty'), { recursive: true });
  symlinkSync(join(cwd, 'ok.png'), join(cwd, 'sym.png'));
  symlinkSync(outside, join(cwd, 'link-dir'));
  linkSync(join(cwd, 'ok.png'), join(cwd, 'hard.png'));

  assert.throws(() => createVisionManifest({ cwd: '', images: [] }), (e) => e.code === 'invalid-cwd');
  assert.throws(() => createVisionManifest({ cwd: join(cwd, 'missing'), images: [] }), (e) => e.code === 'invalid-cwd');
  assert.throws(() => createVisionManifest({ cwd, images: 'ok.png' }), (e) => e.code === 'invalid-images');

  const cases = [
    [['../outside/evil.png'], 'path-outside-cwd'],
    [[join(cwd, 'ok.png')], 'path-outside-cwd'],
    [['/etc/passwd.png'], 'path-outside-cwd'],
    [['.secret/a.png'], 'hidden-path'],
    [['shots/.hidden.png'], 'hidden-path'],
    [['.secret/'], 'hidden-path'],
    [['sym.png'], 'symlink-not-allowed'],
    [['link-dir/'], 'symlink-not-allowed'],
    [['hard.png'], 'hardlink-not-allowed'],
    [['empty/'], 'empty-directory'],
    [['ok.png '], 'invalid-path'],
    [['shots\\a.png'], 'invalid-path'],
    [['a`b.png'], 'invalid-path'],
    [['doc.txt'], 'unsupported-extension']
  ];

  for (const [images, expectedCode] of cases) {
    assert.throws(
      () => createVisionManifest({ cwd, images }),
      (err) => err.code === expectedCode,
      `expected ${expectedCode} for ${JSON.stringify(images)}`
    );
  }

  mkdirSync(join(cwd, 'dir-with-sym'), { recursive: true });
  writeImage(cwd, 'dir-with-sym/good.png');
  symlinkSync(join(cwd, 'ok.png'), join(cwd, 'dir-with-sym/bad.png'));
  assert.throws(
    () => createVisionManifest({ cwd, images: ['dir-with-sym/'] }),
    (err) => err.code === 'symlink-not-allowed'
  );
});

test('record(relPath, sha256) registers verified host screenshots and rejects bad hashes, duplicates, links, and traversal', (t) => {
  const { cwd, outside } = setupWorkspace(t);
  const first = writeImage(cwd, 'initial.png', 'initial-data');
  const manifest = createVisionManifest({ cwd, images: ['initial.png'] });

  const shot = writeImage(cwd, 'captures/shot-1.png', 'verified-shot-1');
  const recorded = manifest.record('captures/shot-1.png', shot.digest.toUpperCase());
  assert.deepEqual(recorded, {
    relPath: 'captures/shot-1.png',
    sha256: shot.digest,
    source: 'recorded'
  });

  // Claiming the newly recorded screenshot succeeds
  assert.deepEqual(manifest.claim(['captures/shot-1.png']), ['captures/shot-1.png']);

  // Duplicate record rejected
  assert.throws(
    () => manifest.record('captures/shot-1.png', shot.digest),
    (err) => err.code === 'duplicate-image'
  );
  assert.throws(
    () => manifest.record('initial.png', first.digest),
    (err) => err.code === 'duplicate-image'
  );

  // Bad sha256 format or mismatched hash rejected without mutating state
  const shot2 = writeImage(cwd, 'captures/shot-2.png', 'verified-shot-2');
  assert.throws(
    () => manifest.record('captures/shot-2.png', 'not-a-hash'),
    (err) => err.code === 'invalid-sha256'
  );
  assert.throws(
    () => manifest.record('captures/shot-2.png', sha256('wrong-bytes')),
    (err) => err.code === 'hash-mismatch'
  );

  // Symlink / hardlink / hidden / traversal rejected
  symlinkSync(join(outside, 'evil.png'), join(cwd, 'captures/sym.png'));
  linkSync(shot2.full, join(cwd, 'captures/hard.png'));
  writeImage(cwd, 'captures/.hidden.png', 'hid');

  assert.throws(
    () => manifest.record('captures/sym.png', sha256('outside-bytes')),
    (err) => err.code === 'symlink-not-allowed'
  );
  assert.throws(
    () => manifest.record('captures/hard.png', shot2.digest),
    (err) => err.code === 'hardlink-not-allowed'
  );
  assert.throws(
    () => manifest.record('captures/.hidden.png', sha256('hid')),
    (err) => err.code === 'hidden-path'
  );
  assert.throws(
    () => manifest.record('../outside/evil.png', sha256('outside-bytes')),
    (err) => err.code === 'path-outside-cwd'
  );

  // State unchanged by failed record calls
  const snap = manifest.snapshot();
  assert.deepEqual(snap.recorded, ['captures/shot-1.png']);
  assert.equal(snap.totalImages, 2);
});

test('claim(paths) enforces initial batch rejection, already-claimed rejection, source/hash/replacement checks, duplicates, max 3 rounds, and atomicity', (t) => {
  const { cwd, outside } = setupWorkspace(t);
  for (let i = 1; i <= 14; i++) {
    writeImage(cwd, `deck/f${String(i).padStart(2, '0')}.png`, `payload-${i}`);
  }
  writeImage(cwd, 'deck/unlisted.png', 'not-in-manifest');

  const initialList = Array.from({ length: 14 }, (_, idx) => `deck/f${String(idx + 1).padStart(2, '0')}.png`);
  const manifest = createVisionManifest({ cwd, images: initialList });

  // Rejects initial batch (f01..f08)
  assert.throws(
    () => manifest.claim(['deck/f01.png']),
    (err) => err.code === 'initial-batch-image'
  );
  assert.throws(
    () => manifest.claim(['deck/f08.png']),
    (err) => err.code === 'initial-batch-image'
  );

  // Rejects unauthorized image inside cwd
  assert.throws(
    () => manifest.claim(['deck/unlisted.png']),
    (err) => err.code === 'unauthorized-image'
  );

  // Rejects duplicates in same request (and stays atomic)
  assert.throws(
    () => manifest.claim(['deck/f09.png', 'deck/f09.png']),
    (err) => err.code === 'duplicate-image'
  );

  // Atomicity: first path valid, second path invalid -> neither claimed, round unchanged
  assert.throws(
    () => manifest.claim(['deck/f09.png', 'deck/f01.png']),
    (err) => err.code === 'initial-batch-image'
  );
  assert.equal(manifest.snapshot().claimRounds, 0);
  assert.deepEqual(manifest.snapshot().claimed, []);

  // In-place content tampering (same inode, different sha256)
  writeFileSync(join(cwd, 'deck/f10.png'), 'tampered-in-place');
  assert.throws(
    () => manifest.claim(['deck/f09.png', 'deck/f10.png']),
    (err) => err.code === 'hash-mismatch'
  );
  assert.equal(manifest.snapshot().claimRounds, 0);

  // Atomic replacement via rename (different inode, even with identical content!)
  const tmpSwap = join(cwd, 'deck/.tmp-swap');
  writeFileSync(tmpSwap, 'payload-11');
  renameSync(tmpSwap, join(cwd, 'deck/f11.png'));
  assert.throws(
    () => manifest.claim(['deck/f11.png']),
    (err) => err.code === 'image-replaced'
  );

  // Symlink swap after authorization
  unlinkSync(join(cwd, 'deck/f12.png'));
  symlinkSync(join(outside, 'evil.png'), join(cwd, 'deck/f12.png'));
  assert.throws(
    () => manifest.claim(['deck/f12.png']),
    (err) => err.code === 'symlink-not-allowed'
  );

  // Hardlink added after authorization
  linkSync(join(cwd, 'deck/f13.png'), join(cwd, 'deck/f13-alias.png'));
  assert.throws(
    () => manifest.claim(['deck/f13.png']),
    (err) => err.code === 'hardlink-not-allowed'
  );
  unlinkSync(join(cwd, 'deck/f13-alias.png'));

  // Traversal / hidden / directory / empty / >8 batch claim
  assert.throws(() => manifest.claim([]), (err) => err.code === 'invalid-claim');
  assert.throws(
    () => manifest.claim(['a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'f.png', 'g.png', 'h.png', 'i.png']),
    (err) => err.code === 'invalid-claim'
  );
  assert.throws(() => manifest.claim(['../outside/evil.png']), (err) => err.code === 'path-outside-cwd');
  assert.throws(() => manifest.claim(['deck/.hidden.png']), (err) => err.code === 'hidden-path');
  assert.throws(() => manifest.claim(['deck/']), (err) => err.code === 'invalid-path');

  // Failed claims did not consume any rounds
  assert.equal(manifest.snapshot().claimRounds, 0);

  // Round 1 succeeds
  assert.deepEqual(manifest.claim(['deck/f09.png']), ['deck/f09.png']);
  // Already claimed rejected
  assert.throws(
    () => manifest.claim(['deck/f09.png']),
    (err) => err.code === 'already-claimed'
  );
  assert.equal(manifest.snapshot().claimRounds, 1);

  // Round 2 succeeds
  assert.deepEqual(manifest.claim(['deck/f13.png']), ['deck/f13.png']);
  assert.equal(manifest.snapshot().claimRounds, 2);

  // Round 3 succeeds
  assert.deepEqual(manifest.claim(['deck/f14.png']), ['deck/f14.png']);
  assert.equal(manifest.snapshot().claimRounds, 3);
  assert.equal(manifest.snapshot().remainingClaimRounds, 0);

  // Round 4 rejected even for a newly recorded valid screenshot
  const late = writeImage(cwd, 'deck/late.png', 'late-shot');
  manifest.record('deck/late.png', late.digest);
  assert.throws(
    () => manifest.claim(['deck/late.png']),
    (err) => err.code === 'claim-limit-exceeded'
  );
  assert.equal(manifest.snapshot().claimRounds, 3);
  assert.deepEqual(manifest.snapshot().claimed, ['deck/f09.png', 'deck/f13.png', 'deck/f14.png']);
});

test('snapshot() never leaks absolute paths and returns defensive copies', (t) => {
  const { base, cwd } = setupWorkspace(t);
  writeImage(cwd, 'a/1.png', 'one');
  const manifest = createVisionManifest({ cwd, images: ['a/1.png'] });
  const two = writeImage(cwd, 'b/2.webp', 'two');
  manifest.record('b/2.webp', two.digest);
  manifest.claim(['b/2.webp']);

  const snap = manifest.snapshot();
  const serialized = JSON.stringify(snap);
  assert.equal(serialized.includes(cwd), false);
  assert.equal(serialized.includes(base), false);
  assert.equal(serialized.includes('/Users/'), false);
  assert.equal(serialized.includes('/var/'), false);
  assert.equal(serialized.includes('/private/'), false);

  for (const entry of snap.entries) {
    assert.equal(entry.relPath.startsWith('/'), false);
  }

  // Mutating snapshot does not affect internal state
  snap.batches[0].push('tampered.png');
  snap.claimed.push('tampered.png');
  snap.entries[0].claimed = true;

  const fresh = manifest.snapshot();
  assert.deepEqual(fresh.batches, [['a/1.png']]);
  assert.deepEqual(fresh.claimed, ['b/2.webp']);
  assert.equal(fresh.entries[0].claimed, false);
});
