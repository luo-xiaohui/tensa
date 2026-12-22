import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { snapshotImagesForUpload } from '../src/backends/gemini-desktop/native-attach.mjs';
import { acquireRelay, RELAY_LOCK_DIRNAME } from '../src/backends/gemini-desktop/vision-relay.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MOD = pathToFileURL(join(ROOT, 'src/backends/gemini-desktop/vision-relay.mjs')).href;
let base;
let n = 0;

before(() => {
  base = join(realpathSync.native(tmpdir()), `tmp-gemini-relay-${process.pid}-${randomBytes(4).toString('hex')}`);
  mkdirSync(base, { mode: 0o700 });
});
after(() => { rmSync(base, { recursive: true, force: true }); });

function png(tag) {
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`IHDR-${tag}-pad`)]);
}

function setup(count = 2, nImages = 2) {
  const dir = join(base, `case${++n}`);
  mkdirSync(dir, { mode: 0o700 });
  const src = join(dir, 'src'); mkdirSync(src, { mode: 0o700 });
  const folders = [];
  for (let i = 0; i < count; i++) { const f = join(dir, `relay${i}`); mkdirSync(f, { mode: 0o700 }); folders.push(f); }
  const stateDir = join(dir, 'state');
  const raw = Array.from({ length: nImages }, (_, i) => {
    const absPath = join(src, `pic${i}.png`);
    writeFileSync(absPath, png(`${n}-${i}`));
    return { absPath, relPath: `pic${i}.png` };
  });
  const images = snapshotImagesForUpload(raw, join(dir, 'staging'));
  return { dir, folders, stateDir, images };
}

test('acquire copies verified snapshots under random names in order; release frees the slot', () => {
  const { folders, stateDir, images } = setup(1, 3);
  const h = acquireRelay({ folders, images, runId: 'run-1', stateDir });
  assert.ok(h);
  assert.equal(h.folder, folders[0]);
  assert.equal(h.files.length, 3);
  h.files.forEach((name, i) => {
    assert.match(name, /^[0-9a-f]{32}\.png$/);
    assert.deepEqual(readFileSync(join(h.folder, name)), readFileSync(images[i].stagedPath));
  });
  assert.deepEqual(readdirSync(h.folder).sort(), [...h.files].sort());
  const serial = JSON.stringify({ folder: h.folder, files: h.files });
  assert.ok(!serial.includes('pic') && !serial.includes('staging'), 'no source/staging path leaks');
  // lock lives in stateDir, nothing extra in the image folder
  assert.equal(readdirSync(join(stateDir, RELAY_LOCK_DIRNAME)).filter(f => f.endsWith('.lock')).length, 1);
  assert.equal(acquireRelay({ folders, images, runId: 'run-2', stateDir }), null, 'held slot is exclusive');

  assert.deepEqual(h.release({ detached: true }), { released: true, cleaned: true, quarantined: false });
  assert.deepEqual(readdirSync(folders[0]), []);
  assert.deepEqual(readdirSync(join(stateDir, RELAY_LOCK_DIRNAME)), []);
  assert.deepEqual(h.release({ detached: true }), { released: true, cleaned: true, quarantined: false }, 'idempotent');
  const again = acquireRelay({ folders, images, runId: 'run-3', stateDir });
  assert.ok(again, 'reusable after clean detached release');
  again.release({ detached: true });
});

test('image count limits and hash re-verification, errors are path-free', () => {
  const { folders, stateDir, images } = setup(1, 1);
  assert.throws(() => acquireRelay({ folders, images: [], runId: 'r', stateDir }), { code: 'relay-image-count' });
  assert.throws(() => acquireRelay({ folders, images: Array(9).fill(images[0]), runId: 'r', stateDir }),
    { code: 'relay-image-count' });
  writeFileSync(images[0].stagedPath, png('evil-tampered'), { mode: 0o600 });
  assert.throws(() => acquireRelay({ folders, images, runId: 'r', stateDir }), err => {
    assert.equal(err.code, 'relay-image-tampered');
    assert.ok(!err.message.includes(images[0].stagedPath) && !err.message.includes('pic0'));
    return true;
  });
  assert.throws(() => acquireRelay({ folders, images: [{ ...images[0], sha256: 'x' }], runId: 'r', stateDir }),
    { code: 'relay-image-invalid' });
  assert.deepEqual(readdirSync(folders[0]), [], 'nothing written on failure');
});

test('unsafe folders are skipped: symlink, non-empty, shared-writable, duplicate/nested, relative, overlapping stateDir', () => {
  const { dir, folders, stateDir, images } = setup(1, 1);
  const real = folders[0];
  const link = join(dir, 'link'); symlinkSync(real, link);
  const full = join(dir, 'full'); mkdirSync(full, { mode: 0o700 }); writeFileSync(join(full, 'x.txt'), 'x');
  const shared = join(dir, 'shared'); mkdirSync(shared); chmodSync(shared, 0o777);
  const outer = join(dir, 'outer'); mkdirSync(join(outer, 'inner'), { recursive: true, mode: 0o700 });
  const inState = join(stateDir, 'relay'); mkdirSync(inState, { recursive: true, mode: 0o700 });
  const hidden = join(dir, '.hidden'); mkdirSync(hidden, { mode: 0o700 });
  const candidates = [link, full, shared, outer, join(outer, 'inner'), 'relative/dir', `${dir}/x/../relay0`, inState, hidden];
  assert.throws(() => acquireRelay({ folders: candidates, images, runId: 'r', stateDir }), { code: 'relay-state-invalid' });
  assert.equal(acquireRelay({ folders: candidates.filter(f => f !== inState), images, runId: 'r', stateDir }), null);
  assert.equal(acquireRelay({ folders: [real, real], images, runId: 'r', stateDir }), null, 'duplicates rejected');
  assert.deepEqual(readFileSync(join(full, 'x.txt'), 'utf8'), 'x');
  assert.deepEqual(readdirSync(shared), []);
  assert.throws(() => acquireRelay({ folders: [real], images, runId: 'r', stateDir: join(real, 'st') }),
    { code: 'relay-state-invalid' }, 'stateDir inside the image folder is refused');
  assert.deepEqual(readdirSync(real), [], 'nothing created inside the image folder');
  const ok = acquireRelay({ folders: [real], images, runId: 'r', stateDir });
  assert.ok(ok, 'positive control: the same safe folder alone is accepted');
  ok.release({ detached: true });
});

test('exclude and fall-through to the next free folder', () => {
  const { folders, stateDir, images } = setup(2, 1);
  const a = acquireRelay({ folders, images, runId: 'a', stateDir });
  const b = acquireRelay({ folders, images, runId: 'b', stateDir });
  assert.equal(a.folder, folders[0]);
  assert.equal(b.folder, folders[1]);
  b.release({ detached: true });
  assert.equal(acquireRelay({ folders, images, runId: 'c', stateDir, exclude: [folders[1]] }), null);
  a.release({ detached: true });
});

test('cross-process mutex; a lock left by a dead process is never auto-reused', () => {
  const { folders, stateDir, images } = setup(1, 1);
  const script = `import { acquireRelay } from ${JSON.stringify(MOD)};
    const h = acquireRelay(JSON.parse(process.argv[1]));
    process.stdout.write(h ? 'got' : 'none'); process.exit(0);`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script,
    JSON.stringify({ folders, images, runId: 'child', stateDir })], { encoding: 'utf8' });
  assert.equal(out, 'got');
  assert.equal(readdirSync(folders[0]).length, 1, 'child exited without release');
  assert.equal(acquireRelay({ folders, images, runId: 'parent', stateDir }), null);
});

test('detached=false cleans own copies but keeps the slot quarantined', () => {
  const { folders, stateDir, images } = setup(1, 2);
  const h = acquireRelay({ folders, images, runId: 'q', stateDir });
  assert.deepEqual(h.release({ detached: false }), { released: false, cleaned: true, quarantined: true });
  assert.deepEqual(readdirSync(folders[0]), []);
  const [lock] = readdirSync(join(stateDir, RELAY_LOCK_DIRNAME));
  const rec = JSON.parse(readFileSync(join(stateDir, RELAY_LOCK_DIRNAME, lock), 'utf8'));
  assert.equal(rec.state, 'quarantined');
  assert.equal(rec.reason, 'not-detached');
  assert.equal(acquireRelay({ folders, images, runId: 'q2', stateDir }), null);
});

test('modified copies and foreign files are left untouched and block release', () => {
  const { folders, stateDir, images } = setup(1, 2);
  const h = acquireRelay({ folders, images, runId: 't', stateDir });
  const [first, second] = h.files;
  chmodSync(join(h.folder, first), 0o600);
  writeFileSync(join(h.folder, first), png('changed'));
  writeFileSync(join(h.folder, 'foreign.txt'), 'keep me');
  const r = h.release({ detached: true });
  assert.deepEqual(r, { released: false, cleaned: false, quarantined: true });
  assert.ok(existsSync(join(h.folder, first)), 'changed copy kept');
  assert.ok(!existsSync(join(h.folder, second)), 'unchanged copy removed');
  assert.equal(readFileSync(join(h.folder, 'foreign.txt'), 'utf8'), 'keep me');
  assert.equal(acquireRelay({ folders, images, runId: 't2', stateDir }), null);
});

test('replace swaps copies for new random names', () => {
  const { folders, stateDir, images } = setup(1, 2);
  const h = acquireRelay({ folders, images, runId: 'r', stateDir });
  const old = h.files;
  const next = h.replace([images[1]]);
  assert.equal(next.length, 1);
  assert.ok(!old.includes(next[0]));
  assert.deepEqual(h.files, next);
  assert.deepEqual(readdirSync(h.folder), next);
  assert.deepEqual(readFileSync(join(h.folder, next[0])), readFileSync(images[1].stagedPath));
  assert.throws(() => h.replace([]), { code: 'relay-image-count' });
  assert.deepEqual(readdirSync(h.folder), next, 'invalid replace has no side effects');
  assert.equal(h.release({ detached: true }).released, true);
  assert.throws(() => h.replace([images[0]]), { code: 'relay-closed' });
});

const fsCjs = createRequire(import.meta.url)('node:fs');

/** Runs `fn` while the k-th readdir of `target` made after our lock exists first runs `sabotage`. */
function withPostLockReaddir(target, lockDir, k, sabotage, fn) {
  const orig = fsCjs.readdirSync;
  let seen = 0;
  fsCjs.readdirSync = function (p, ...rest) {
    if (p === target && orig(lockDir).some(f => f.endsWith('.lock')) && ++seen === k) sabotage();
    return orig.call(this, p, ...rest);
  };
  syncBuiltinESMExports();
  try { return fn(); } finally {
    fsCjs.readdirSync = orig;
    syncBuiltinESMExports();
  }
}

const lockNames = stateDir => readdirSync(join(stateDir, RELAY_LOCK_DIRNAME)).filter(f => f.endsWith('.lock'));

test('a 0300 (unlistable) folder is skipped before locking and the second folder is used', () => {
  const { folders, stateDir, images } = setup(2, 1);
  chmodSync(folders[0], 0o300);
  try {
    const h = acquireRelay({ folders, images, runId: 'perm', stateDir });
    assert.ok(h);
    assert.equal(h.folder, folders[1]);
    assert.equal(lockNames(stateDir).length, 1, 'only the second folder holds a lock');
    assert.deepEqual(h.release({ detached: true }), { released: true, cleaned: true, quarantined: false });
    assert.deepEqual(lockNames(stateDir), []);
  } finally { chmodSync(folders[0], 0o700); }
  assert.deepEqual(readdirSync(folders[0]), []);
});

for (const [label, k, sabotage, mode] of [
  ['chmod 0300 during re-validation', 1, f => chmodSync(f, 0o300), 0o300],
  ['rmdir during re-validation', 1, f => rmdirSync(f), null],
  ['chmod 0300 before writing', 2, f => chmodSync(f, 0o300), 0o300],
  ['rmdir before writing', 2, f => rmdirSync(f), null],
  ['chmod 0500 before creating copies', 2, f => chmodSync(f, 0o500), 0o500]
]) {
  test(`folder unavailable after lock (${label}): lock dropped, no path leak, second folder used`, () => {
    const { folders, stateDir, images } = setup(2, 1);
    const lockDir = join(stateDir, RELAY_LOCK_DIRNAME);
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    chmodSync(stateDir, 0o700);
    try {
      const h = withPostLockReaddir(folders[0], lockDir, k, () => sabotage(folders[0]),
        () => acquireRelay({ folders, images, runId: 'race', stateDir }));
      assert.ok(h, 'did not throw and did not give up');
      assert.equal(h.folder, folders[1]);
      assert.equal(lockNames(stateDir).length, 1, 'the first folder\'s acquiring lock was dropped');
      assert.deepEqual(h.release({ detached: true }).released, true);
      assert.deepEqual(lockNames(stateDir), []);
    } finally { if (mode !== null) chmodSync(folders[0], 0o700); }
    if (mode !== null) assert.deepEqual(readdirSync(folders[0]), [], 'nothing left in the first folder');
  });
}

test('the only folder becoming unavailable after lock yields null, not a path-bearing error', () => {
  const { folders, stateDir, images } = setup(1, 1);
  const lockDir = join(stateDir, RELAY_LOCK_DIRNAME);
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  try {
    const h = withPostLockReaddir(folders[0], lockDir, 1, () => chmodSync(folders[0], 0o300),
      () => acquireRelay({ folders, images, runId: 'solo', stateDir }));
    assert.equal(h, null);
    assert.deepEqual(lockNames(stateDir), []);
  } finally { chmodSync(folders[0], 0o700); }
  const again = acquireRelay({ folders, images, runId: 'solo2', stateDir });
  assert.ok(again, 'folder is usable again once restored');
  again.release({ detached: true });
});

test('replace with failed cleanup forgets old names, refuses further replace, release hides names', () => {
  const { folders, stateDir, images } = setup(1, 2);
  const h = acquireRelay({ folders, images, runId: 'rq', stateDir });
  const [first, second] = h.files;
  chmodSync(join(h.folder, first), 0o600);
  writeFileSync(join(h.folder, first), png('changed'));
  assert.throws(() => h.replace([images[1]]), { code: 'relay-cleanup-failed' });
  assert.deepEqual(h.files, [], 'old names are not handed out after a failed cleanup');
  const before = readdirSync(h.folder).sort();
  assert.deepEqual(before, [first], 'modified copy kept, unchanged copy removed');
  assert.ok(!before.includes(second));
  assert.throws(() => h.replace([images[1]]), { code: 'relay-quarantined' });
  assert.deepEqual(readdirSync(h.folder).sort(), before, 'refused replace has no side effects');
  assert.deepEqual(h.files, []);
  assert.deepEqual(h.release({ detached: true }), { released: false, cleaned: true, quarantined: true });
  assert.deepEqual(h.files, [], 'no old names after release');
  const rec = JSON.parse(readFileSync(join(stateDir, RELAY_LOCK_DIRNAME, lockNames(stateDir)[0]), 'utf8'));
  assert.equal(rec.state, 'quarantined');
  assert.equal(rec.reason, 'replace-cleanup-failed');
  assert.ok(rec.unverified.includes(first));
  assert.throws(() => h.replace([images[1]]), { code: 'relay-closed' });
  assert.equal(acquireRelay({ folders, images, runId: 'rq2', stateDir }), null);
});

test('release after a normal replace returns no old names', () => {
  const { folders, stateDir, images } = setup(1, 1);
  const h = acquireRelay({ folders, images, runId: 'rn', stateDir });
  h.replace(images);
  assert.equal(h.files.length, 1);
  assert.equal(h.release({ detached: true }).released, true);
  assert.deepEqual(h.files, []);
});

test('exclude matches symlink aliases of a folder by realpath / identity', () => {
  const { dir, folders, stateDir, images } = setup(1, 1);
  const link = join(dir, 'alias'); symlinkSync(folders[0], link);
  const parentAlias = join(dir, 'parent-alias'); symlinkSync(dir, parentAlias);
  for (const ex of [link, `${link}/`, join(parentAlias, 'relay0'), `${dir}/src/../relay0`]) {
    assert.equal(acquireRelay({ folders, images, runId: 'ex', stateDir, exclude: [ex] }), null, `excluded via ${ex}`);
  }
  assert.deepEqual(lockNames(stateDir), []);
  const ok = acquireRelay({ folders, images, runId: 'ex', stateDir, exclude: [join(dir, 'missing'), 'relative'] });
  assert.ok(ok, 'unrelated / missing / relative excludes do not block the folder');
  ok.release({ detached: true });
});
