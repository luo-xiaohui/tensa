import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync
} from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const MANIFEST_BATCH_SIZE = 8;
export const MANIFEST_MAX_IMAGES = 32;
export const MANIFEST_MAX_CLAIM_ROUNDS = 3;
export const MANIFEST_IMAGE_EXTS = Object.freeze(['.png', '.jpg', '.jpeg', '.webp']);

const MAX_PATH_LENGTH = 4096;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const UNSAFE_PATH_CHARS = /[\\\x00-\x1f\x7f`]/;
const SHA256_RE = /^[0-9a-f]{64}$/i;

function manifestError(code, message) {
  return Object.assign(new Error(`Gemini Desktop vision manifest: ${message}`), { code });
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function validateRelativeSegments(relInput, { allowTrailingSlash = false } = {}) {
  if (typeof relInput !== 'string' || relInput.length === 0) {
    throw manifestError('invalid-path', 'image path must be a non-empty string');
  }
  if (relInput !== relInput.trim()) {
    throw manifestError('invalid-path', 'image path must not have surrounding whitespace');
  }
  if (relInput.length > MAX_PATH_LENGTH || UNSAFE_PATH_CHARS.test(relInput)) {
    throw manifestError('invalid-path', 'image path contains unsupported characters or exceeds length limit');
  }
  if (isAbsolute(relInput) || relInput.startsWith('/')) {
    throw manifestError('path-outside-cwd', 'image path must be relative to cwd');
  }

  const isDir = allowTrailingSlash && relInput.endsWith('/');
  if (!allowTrailingSlash && relInput.endsWith('/')) {
    throw manifestError('invalid-path', 'directory path is not allowed here');
  }

  const body = isDir ? relInput.slice(0, -1) : relInput;
  if (!body) {
    throw manifestError('invalid-path', 'image path must not be empty');
  }

  const segments = body.split('/');
  for (const seg of segments) {
    if (!seg) {
      throw manifestError('invalid-path', 'image path must not contain empty segments');
    }
    if (seg === '.' || seg === '..') {
      throw manifestError('path-outside-cwd', 'image path must not contain "." or ".." segments');
    }
    if (seg.startsWith('.')) {
      throw manifestError('hidden-path', 'hidden files and directories are not allowed');
    }
  }

  return { isDir, segments, normalized: segments.join('/') };
}

function inspectRegularImage(realRoot, segments, expectedRelPath) {
  const leaf = segments[segments.length - 1];
  const ext = extname(leaf).toLowerCase();
  if (!MANIFEST_IMAGE_EXTS.includes(ext)) {
    throw manifestError(
      'unsupported-extension',
      `${JSON.stringify(expectedRelPath)} has unsupported extension (allowed: ${MANIFEST_IMAGE_EXTS.join(', ')})`
    );
  }

  let cur = realRoot;
  for (let i = 0; i < segments.length; i++) {
    cur = join(cur, segments[i]);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      throw manifestError(
        'image-not-found',
        `${JSON.stringify(expectedRelPath)} not found or not accessible (${err.code || err.message})`
      );
    }
    if (st.isSymbolicLink()) {
      throw manifestError('symlink-not-allowed', `${JSON.stringify(expectedRelPath)} traverses or is a symbolic link`);
    }
    const isLast = i === segments.length - 1;
    if (!isLast) {
      if (!st.isDirectory()) {
        throw manifestError('invalid-path', `${JSON.stringify(expectedRelPath)} has a non-directory parent`);
      }
    } else {
      if (!st.isFile()) {
        throw manifestError('not-regular-file', `${JSON.stringify(expectedRelPath)} is not a regular file`);
      }
      if (st.nlink !== 1) {
        throw manifestError('hardlink-not-allowed', `${JSON.stringify(expectedRelPath)} must not be a hard link`);
      }
    }
  }

  let realFile;
  try {
    realFile = realpathSync(cur);
  } catch (err) {
    throw manifestError('image-not-found', `${JSON.stringify(expectedRelPath)} cannot be resolved (${err.code || err.message})`);
  }

  const rel = relative(realRoot, realFile);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw manifestError('path-outside-cwd', `${JSON.stringify(expectedRelPath)} resolves outside cwd`);
  }
  const canonicalRel = rel.split(sep).join('/');
  if (canonicalRel !== expectedRelPath) {
    throw manifestError('invalid-path', `${JSON.stringify(expectedRelPath)} does not match canonical path`);
  }
  if (!MANIFEST_IMAGE_EXTS.includes(extname(canonicalRel).toLowerCase())) {
    throw manifestError('unsupported-extension', `${JSON.stringify(expectedRelPath)} resolves to an unsupported extension`);
  }

  let fd;
  try {
    const preStat = lstatSync(cur);
    if (preStat.isSymbolicLink()) {
      throw manifestError('symlink-not-allowed', `${JSON.stringify(expectedRelPath)} is a symbolic link`);
    }
    if (!preStat.isFile()) {
      throw manifestError('not-regular-file', `${JSON.stringify(expectedRelPath)} is not a regular file`);
    }
    if (preStat.nlink !== 1) {
      throw manifestError('hardlink-not-allowed', `${JSON.stringify(expectedRelPath)} must not be a hard link`);
    }

    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
    fd = openSync(cur, flags);
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw manifestError('not-regular-file', `${JSON.stringify(expectedRelPath)} is not a regular file`);
    }
    if (fst.nlink !== 1) {
      throw manifestError('hardlink-not-allowed', `${JSON.stringify(expectedRelPath)} must not be a hard link`);
    }
    if (fst.dev !== preStat.dev || fst.ino !== preStat.ino) {
      throw manifestError('image-replaced', `${JSON.stringify(expectedRelPath)} changed during inspection`);
    }
    if (fst.size > MAX_IMAGE_BYTES) {
      throw manifestError('invalid-images', `${JSON.stringify(expectedRelPath)} exceeds max byte limit`);
    }

    const buf = readFileSync(fd);
    if (buf.length !== fst.size) {
      throw manifestError('image-replaced', `${JSON.stringify(expectedRelPath)} changed while reading`);
    }

    return {
      relPath: canonicalRel,
      sha256: sha256Hex(buf),
      dev: fst.dev,
      ino: fst.ino,
      size: fst.size
    };
  } catch (err) {
    if (err?.code && typeof err.message === 'string' && err.message.startsWith('Gemini Desktop vision manifest:')) {
      throw err;
    }
    if (err?.code === 'ELOOP') {
      throw manifestError('symlink-not-allowed', `${JSON.stringify(expectedRelPath)} is a symbolic link`);
    }
    throw manifestError(
      'image-not-found',
      `${JSON.stringify(expectedRelPath)} cannot be opened safely (${err?.code || err?.message})`
    );
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function expandTopLevelDirectory(realRoot, segments, dirLabel) {
  let cur = realRoot;
  for (const seg of segments) {
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      throw manifestError('image-not-found', `${JSON.stringify(dirLabel)} not found or not accessible (${err.code || err.message})`);
    }
    if (st.isSymbolicLink()) {
      throw manifestError('symlink-not-allowed', `${JSON.stringify(dirLabel)} must not traverse symbolic links`);
    }
    if (!st.isDirectory()) {
      throw manifestError('invalid-path', `${JSON.stringify(dirLabel)} is not a directory`);
    }
  }

  let realDir;
  try {
    realDir = realpathSync(cur);
  } catch (err) {
    throw manifestError('image-not-found', `${JSON.stringify(dirLabel)} cannot be resolved (${err.code || err.message})`);
  }

  const relDir = relative(realRoot, realDir);
  if (!relDir || isAbsolute(relDir) || relDir === '..' || relDir.startsWith(`..${sep}`)) {
    throw manifestError('path-outside-cwd', `${JSON.stringify(dirLabel)} resolves outside cwd`);
  }
  const canonicalRelDir = relDir.split(sep).join('/');
  const expectedRelDir = segments.join('/');
  if (canonicalRelDir !== expectedRelDir) {
    throw manifestError('invalid-path', `${JSON.stringify(dirLabel)} does not match canonical path`);
  }

  let dirEntries;
  try {
    dirEntries = readdirSync(realDir, { withFileTypes: true });
  } catch (err) {
    throw manifestError('image-not-found', `${JSON.stringify(dirLabel)} cannot be read (${err.code || err.message})`);
  }

  const matchedNames = [];
  for (const entry of dirEntries) {
    const name = entry.name;
    if (name.startsWith('.')) continue;
    if (entry.isDirectory()) continue;
    if (!MANIFEST_IMAGE_EXTS.includes(extname(name).toLowerCase())) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) {
      const st = lstatOrNull(join(realDir, name));
      if (st?.isDirectory()) continue;
    }
    if (UNSAFE_PATH_CHARS.test(name)) {
      throw manifestError('invalid-path', `${JSON.stringify(name)} contains unsupported characters`);
    }
    matchedNames.push(name);
    if (matchedNames.length > MANIFEST_MAX_IMAGES) {
      throw manifestError('manifest-limit-exceeded', `at most ${MANIFEST_MAX_IMAGES} images are allowed in manifest`);
    }
  }

  if (matchedNames.length === 0) {
    throw manifestError('empty-directory', `${JSON.stringify(dirLabel)} contains no supported images`);
  }

  matchedNames.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return matchedNames.map((name) => [...segments, name]);
}

function chunkIntoBatches(relPaths, batchSize) {
  const result = [];
  for (let i = 0; i < relPaths.length; i += batchSize) {
    result.push(Object.freeze(relPaths.slice(i, i + batchSize)));
  }
  return Object.freeze(result);
}

/**
 * Creates a standalone synchronous image authorization manifest bound to `cwd`.
 *
 * - `images`: explicitly authorized relative paths (supporting trailing `/` for top-level image dirs),
 *   capped at 32 unique images and grouped into batches of 8.
 * - `batches[0]` is the initial batch and cannot be re-claimed via `claim()`.
 * - `record(relPath, sha256)`: trusted-host registration for newly verified screenshots.
 * - `claim(paths)`: validates source, content hash, inode/replacement, links, hidden/traversal,
 *   duplicates, initial/already-claimed status, and max 3 claim rounds. Atomic: throws without
 *   mutating state on any failure; returns relative paths on success.
 * - `snapshot()`: returns a defensive copy with zero absolute paths.
 *
 * @param {{ cwd: string, images?: string[] }} options
 */
export function createVisionManifest({ cwd, images = [] } = {}) {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw manifestError('invalid-cwd', 'cwd must be a non-empty string');
  }
  let realRoot;
  try {
    realRoot = realpathSync(resolve(cwd));
    if (!lstatSync(realRoot).isDirectory()) {
      throw new Error('not a directory');
    }
  } catch (err) {
    throw manifestError('invalid-cwd', `cwd is not a readable directory (${err.code || err.message})`);
  }

  if (!Array.isArray(images)) {
    throw manifestError('invalid-images', 'images must be an array of relative paths');
  }

  const entries = new Map();
  const initialOrderedRelPaths = [];

  for (const raw of images) {
    const { isDir, segments, normalized } = validateRelativeSegments(raw, { allowTrailingSlash: true });
    if (isDir) {
      const expandedSegmentLists = expandTopLevelDirectory(realRoot, segments, raw);
      for (const fileSegments of expandedSegmentLists) {
        const relPath = fileSegments.join('/');
        if (entries.has(relPath)) continue;
        if (entries.size >= MANIFEST_MAX_IMAGES) {
          throw manifestError('manifest-limit-exceeded', `at most ${MANIFEST_MAX_IMAGES} images are allowed in manifest`);
        }
        const inspected = inspectRegularImage(realRoot, fileSegments, relPath);
        const batchIndex = Math.floor(initialOrderedRelPaths.length / MANIFEST_BATCH_SIZE);
        entries.set(inspected.relPath, {
          ...inspected,
          source: 'initial',
          batchIndex,
          initial: batchIndex === 0,
          claimed: false,
          claimedRound: null
        });
        initialOrderedRelPaths.push(inspected.relPath);
      }
    } else {
      if (entries.has(normalized)) continue;
      if (entries.size >= MANIFEST_MAX_IMAGES) {
        throw manifestError('manifest-limit-exceeded', `at most ${MANIFEST_MAX_IMAGES} images are allowed in manifest`);
      }
      const inspected = inspectRegularImage(realRoot, segments, normalized);
      const batchIndex = Math.floor(initialOrderedRelPaths.length / MANIFEST_BATCH_SIZE);
      entries.set(inspected.relPath, {
        ...inspected,
        source: 'initial',
        batchIndex,
        initial: batchIndex === 0,
        claimed: false,
        claimedRound: null
      });
      initialOrderedRelPaths.push(inspected.relPath);
    }
  }

  const batches = chunkIntoBatches(initialOrderedRelPaths, MANIFEST_BATCH_SIZE);
  const recordedRelPaths = [];
  const claimedRelPaths = [];
  const claimHistory = [];
  let claimRounds = 0;

  function record(relPath, sha256) {
    const { segments, normalized } = validateRelativeSegments(relPath, { allowTrailingSlash: false });
    if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) {
      throw manifestError('invalid-sha256', 'sha256 must be a 64-character hex digest');
    }
    const expectedHash = sha256.toLowerCase();

    if (entries.has(normalized)) {
      throw manifestError('duplicate-image', `${JSON.stringify(normalized)} is already registered in manifest`);
    }
    if (entries.size >= MANIFEST_MAX_IMAGES) {
      throw manifestError('manifest-limit-exceeded', `at most ${MANIFEST_MAX_IMAGES} images are allowed in manifest`);
    }

    const inspected = inspectRegularImage(realRoot, segments, normalized);
    if (inspected.sha256 !== expectedHash) {
      throw manifestError('hash-mismatch', `${JSON.stringify(normalized)} sha256 does not match recorded digest`);
    }

    entries.set(inspected.relPath, {
      ...inspected,
      source: 'recorded',
      batchIndex: null,
      initial: false,
      claimed: false,
      claimedRound: null
    });
    recordedRelPaths.push(inspected.relPath);

    return {
      relPath: inspected.relPath,
      sha256: inspected.sha256,
      source: 'recorded'
    };
  }

  function claim(paths, { preview = false } = {}) {
    if (claimRounds >= MANIFEST_MAX_CLAIM_ROUNDS) {
      throw manifestError(
        'claim-limit-exceeded',
        `claim round limit (${MANIFEST_MAX_CLAIM_ROUNDS}) has been reached`
      );
    }
    if (!Array.isArray(paths) || paths.length === 0) {
      throw manifestError('invalid-claim', 'claim paths must be a non-empty array');
    }
    if (paths.length > MANIFEST_BATCH_SIZE) {
      throw manifestError('invalid-claim', `at most ${MANIFEST_BATCH_SIZE} images may be claimed per round`);
    }

    const seenInRequest = new Set();
    const validated = [];

    for (const rawPath of paths) {
      const { segments, normalized } = validateRelativeSegments(rawPath, { allowTrailingSlash: false });

      if (seenInRequest.has(normalized)) {
        throw manifestError('duplicate-image', `duplicate image in claim request: ${JSON.stringify(normalized)}`);
      }
      seenInRequest.add(normalized);

      const entry = entries.get(normalized);
      if (!entry) {
        throw manifestError('unauthorized-image', `${JSON.stringify(normalized)} is not authorized in manifest`);
      }
      if (entry.initial) {
        throw manifestError('initial-batch-image', `${JSON.stringify(normalized)} was already sent in the initial batch`);
      }
      if (entry.claimed) {
        throw manifestError('already-claimed', `${JSON.stringify(normalized)} has already been claimed`);
      }

      const live = inspectRegularImage(realRoot, segments, normalized);
      if (live.dev !== entry.dev || live.ino !== entry.ino) {
        throw manifestError('image-replaced', `${JSON.stringify(normalized)} was replaced after authorization`);
      }
      if (live.sha256 !== entry.sha256) {
        throw manifestError('hash-mismatch', `${JSON.stringify(normalized)} content hash changed after authorization`);
      }

      validated.push(entry);
    }

    if (preview) return validated.map(entry=>entry.relPath);
    const nextRound = claimRounds + 1;
    const claimedNow = [];
    for (const entry of validated) {
      entry.claimed = true;
      entry.claimedRound = nextRound;
      claimedRelPaths.push(entry.relPath);
      claimedNow.push(entry.relPath);
    }
    claimRounds = nextRound;
    claimHistory.push(claimedNow.slice());

    return claimedNow;
  }

  function snapshot() {
    const initialBatch = batches.length > 0 ? [...batches[0]] : [];
    return {
      maxImages: MANIFEST_MAX_IMAGES,
      batchSize: MANIFEST_BATCH_SIZE,
      maxClaimRounds: MANIFEST_MAX_CLAIM_ROUNDS,
      totalImages: entries.size,
      claimRounds,
      remainingClaimRounds: MANIFEST_MAX_CLAIM_ROUNDS - claimRounds,
      batches: batches.map((batch) => [...batch]),
      initial: initialBatch,
      recorded: [...recordedRelPaths],
      claimed: [...claimedRelPaths],
      claimHistory: claimHistory.map((round) => [...round]),
      entries: Array.from(entries.values(), (entry) => ({
        relPath: entry.relPath,
        sha256: entry.sha256,
        source: entry.source,
        batchIndex: entry.batchIndex,
        initial: entry.initial,
        claimed: entry.claimed,
        claimedRound: entry.claimedRound
      }))
    };
  }

  return {
    batches,
    claim,
    record,
    snapshot
  };
}
