import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

export const GEMINI_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const CLIPBOARD_BACKUP_MAX_BYTES = 128 * 1024 * 1024;
export const CLIPBOARD_BACKUP_MAX_ITEMS = 64;

function attachError(code, message, extra = {}) {
  return Object.assign(new Error(`Gemini Desktop image attach: ${message}`), { code, ...extra });
}

/** Content sniffing: the pasted bytes must really be PNG / JPEG / WebP, whatever the extension says. */
export function sniffImageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return { uti: 'public.png', ext: '.png', mime: 'image/png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { uti: 'public.jpeg', ext: '.jpg', mime: 'image/jpeg' };
  }
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    return { uti: 'org.webmproject.webp', ext: '.webp', mime: 'image/webp' };
  }
  return null;
}

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

// Darwin rejects O_NOFOLLOW_ANY combined with O_NOFOLLOW (EINVAL).
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
const noFollow = process.platform === 'darwin' ? DARWIN_O_NOFOLLOW_ANY : fsConstants.O_NOFOLLOW;
const readFlags = fsConstants.O_RDONLY | noFollow | (fsConstants.O_NONBLOCK || 0);

// Resolve only Apple's system aliases. Resolving a user-controlled suffix would
// erase the very symlinks the kernel needs to reject.
export function imagePath(path) {
  const absolute = resolve(path);
  if (process.platform !== 'darwin') return absolute;
  return absolute.replace(/^\/(?:tmp|var)(?=\/)/, root => realpathSync(root));
}

function checkParents(path, allowMissing = false) {
  let current = sep;
  for (const part of dirname(path).split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      if (!lstatSync(current).isDirectory()) throw new Error('unsafe parent directory');
    } catch (err) {
      if (allowMissing && err.code === 'ENOENT') break;
      throw err;
    }
  }
}

function readImage(path, expected, maxBytes) {
  const file = imagePath(path);
  if (process.platform !== 'darwin') checkParents(file);
  const before = lstatSync(file);
  if (!before.isFile()) throw new Error('not a regular file');
  const fd = openSync(file, readFlags);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw new Error('expected a regular file with one link');
    if (st.dev !== before.dev || st.ino !== before.ino ||
        st.dev !== (expected.dev ?? before.dev) || st.ino !== (expected.ino ?? before.ino)) {
      throw new Error('inode mismatch');
    }
    if (!st.size) throw new Error('empty image');
    if (!Number.isSafeInteger(maxBytes) || st.size > Math.min(maxBytes, GEMINI_IMAGE_MAX_BYTES)) {
      throw attachError('image-too-large', JSON.stringify(expected.relPath || '') + ' exceeds the image size limit');
    }
    if (expected.bytes !== undefined && expected.bytes !== st.size) throw new Error('size mismatch');
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, Math.min(64 * 1024, st.size - offset), null);
      if (!n) break;
      offset += n;
    }
    const after = fstatSync(fd);
    if (offset !== st.size || after.size !== st.size || after.nlink !== 1 ||
        after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs) throw new Error('changed while reading');
    return buf;
  } finally {
    closeSync(fd);
  }
}

function prepareStage(path) {
  const dir = imagePath(path);
  checkParents(dir, true);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(dir, readFlags | fsConstants.O_DIRECTORY);
  try {
    const st = fstatSync(fd);
    if (!st.isDirectory() || st.uid !== process.getuid()) throw new Error('unsafe directory');
    fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
  return dir;
}

export function snapshotImagesForUpload(images, stagingDir, { maxBytes = GEMINI_IMAGE_MAX_BYTES } = {}) {
  if (!Array.isArray(images) || images.length === 0) return [];
  let dir;
  try { dir = prepareStage(stagingDir); }
  catch { throw attachError('image-snapshot-failed', 'staging directory is not a private directory'); }
  return images.map((img, index) => {
    const label = JSON.stringify(img?.relPath || '');
    let buf;
    try {
      buf = readImage(img.absPath, img, maxBytes);
    } catch (err) {
      if (err.code === 'image-too-large') throw err;
      throw attachError('image-snapshot-failed', label + ' cannot be opened safely (' + (err.code || err.message) + ')');
    }
    const kind = sniffImageType(buf);
    if (!kind) throw attachError('image-not-decodable', label + ' is not a PNG/JPEG/WebP image (content check)');
    const stagedPath = join(dir, 'img-' + (index + 1) + '-' + randomBytes(6).toString('hex') + kind.ext);
    let fd;
    try {
      fd = openSync(stagedPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow, 0o600);
      writeFileSync(fd, buf);
      const { dev, ino } = fstatSync(fd);
      return { index, relPath: img.relPath, stagedPath, dev, ino, sha256: sha256Hex(buf),
        bytes: buf.length, uti: kind.uti, mime: kind.mime };
    } catch (err) {
      throw attachError('image-snapshot-failed', label + ' failed to stage safely (' + (err.code || err.message) + ')');
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch {}
      }
    }
  });
}

/** Relay uses the verified bytes directly, without reopening the pathname. */
export function readStagedImage(staged, { maxBytes = GEMINI_IMAGE_MAX_BYTES } = {}) {
  try {
    if (!Number.isSafeInteger(staged.bytes)) throw new Error('missing size');
    const buf = readImage(staged.stagedPath, staged, maxBytes);
    if (sha256Hex(buf) !== staged.sha256) throw new Error('hash mismatch');
    return buf;
  } catch (err) {
    throw attachError('image-snapshot-tampered', 'staged copy of ' + JSON.stringify(staged?.relPath || '') +
      ' failed verification (' + (err.code || err.message) + ')');
  }
}

export function verifyStagedImage(staged, options) {
  readStagedImage(staged, options);
}
