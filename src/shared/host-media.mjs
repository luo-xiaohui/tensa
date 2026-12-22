import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const HOST_MEDIA_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
export const HOST_MEDIA_MAX_BYTES = 20 * 1024 * 1024;
// macOS kernel flag (sys/fcntl.h): fail with ELOOP if ANY path component is a symlink.
// Note: must NOT be OR'd with O_NOFOLLOW on macOS (returns EINVAL).
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
const SAFE_CONV_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UNSAFE_NAME_RE = /[\x00-\x1f\x7f`\\]/;

export function defaultAntigravityBrainDir() {
  return process.env.AGY_HOST_MEDIA_BRAIN_DIR
    ? resolve(process.env.AGY_HOST_MEDIA_BRAIN_DIR)
    : join(homedir(), '.gemini', 'antigravity', 'brain');
}

export function sniffHostImageType(buf) {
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

function isAllowedBrainRelativeParts(parts) {
  if (!Array.isArray(parts) || parts.length < 2 || parts.length > 3) return false;
  const leaf = parts[parts.length - 1];
  if (!leaf || leaf.startsWith('.') || UNSAFE_NAME_RE.test(leaf)) return false;
  if (!HOST_MEDIA_EXTS.has(extname(leaf).toLowerCase())) return false;
  // Pattern 1: <brain>/tempmediaStorage/<file> or <brain>/.user_uploaded/<file>
  if (parts.length === 2 && (parts[0] === 'tempmediaStorage' || parts[0] === '.user_uploaded')) return true;
  // Pattern 2: <brain>/<convId>/.user_uploaded/<file>
  if (parts.length === 3 && parts[1] === '.user_uploaded') {
    const conv = parts[0];
    return SAFE_CONV_SEGMENT_RE.test(conv) && !conv.startsWith('.') && conv !== 'tempmediaStorage';
  }
  // Pattern 3: <brain>/<convId>/<file> (direct conversation artifact image)
  if (parts.length === 2) {
    const conv = parts[0];
    return SAFE_CONV_SEGMENT_RE.test(conv) && !conv.startsWith('.') && conv !== 'tempmediaStorage';
  }
  return false;
}

/**
 * Checks whether an absolute image path refers to a real, non-symlink, magic-byte-verified
 * image inside an allowlisted Antigravity host-uploaded / conversation media directory.
 * Never allows relative traversal, symlinks in any segment, non-image payloads, or >20 MiB files.
 */
export function inspectAllowedHostMedia(rawPath, { brainDir, maxBytes = HOST_MEDIA_MAX_BYTES } = {}) {
  if (typeof rawPath !== 'string') return { allowed: false, reason: 'outside-working-directory' };
  const trimmed = rawPath.trim();
  if (!trimmed || !isAbsolute(trimmed) || UNSAFE_NAME_RE.test(trimmed)) {
    return { allowed: false, reason: 'outside-working-directory' };
  }
  const resolvedCandidate = resolve(trimmed);
  const rootDir = resolve(brainDir || defaultAntigravityBrainDir());
  if (!existsSync(rootDir)) {
    return { allowed: false, reason: 'outside-working-directory' };
  }
  let realBrain;
  try {
    realBrain = realpathSync(rootDir);
  } catch {
    return { allowed: false, reason: 'outside-working-directory' };
  }

  // Require the lexical path itself to stay inside brainDir (or its realpath) so symlinks outside brain
  // pointing into brain cannot bypass checks either.
  const lexRelFromRoot = relative(rootDir, resolvedCandidate);
  const lexRelFromReal = relative(realBrain, resolvedCandidate);
  const insideLex = (rel) => Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  const lexBase = insideLex(lexRelFromReal) ? realBrain : insideLex(lexRelFromRoot) ? rootDir : '';
  const lexRel = insideLex(lexRelFromReal) ? lexRelFromReal : insideLex(lexRelFromRoot) ? lexRelFromRoot : '';
  if (!lexBase || !lexRel) {
    return { allowed: false, reason: 'outside-working-directory' };
  }

  const lexParts = lexRel.split(sep);
  if (!isAllowedBrainRelativeParts(lexParts)) {
    return { allowed: false, reason: 'outside-working-directory' };
  }

  // Walk every segment under lexBase to guarantee zero symlinks anywhere in the path.
  let cur = lexBase;
  for (let i = 0; i < lexParts.length; i++) {
    cur = join(cur, lexParts[i]);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return { allowed: false, reason: 'not-found' };
    }
    if (st.isSymbolicLink()) return { allowed: false, reason: 'symlink-not-allowed' };
    if (i < lexParts.length - 1) {
      if (!st.isDirectory()) return { allowed: false, reason: 'outside-working-directory' };
    } else {
      if (!st.isFile()) return { allowed: false, reason: 'not-a-regular-file' };
    }
  }

  let realImg;
  try {
    realImg = realpathSync(resolvedCandidate);
  } catch {
    return { allowed: false, reason: 'not-found' };
  }
  const realRel = relative(realBrain, realImg);
  if (!insideLex(realRel) || !isAllowedBrainRelativeParts(realRel.split(sep))) {
    return { allowed: false, reason: 'outside-working-directory' };
  }

  let fd;
  try {
    if (process.platform !== 'darwin') {
      return { allowed: false, reason: 'outside-working-directory' };
    }
    const canonicalPath = join(realBrain, ...lexParts);
    if (realImg !== canonicalPath) {
      return { allowed: false, reason: 'symlink-not-allowed' };
    }
    const lst = lstatSync(canonicalPath);
    if (lst.isSymbolicLink()) return { allowed: false, reason: 'symlink-not-allowed' };
    if (!lst.isFile()) return { allowed: false, reason: 'not-a-regular-file' };
    try {
      fd = openSync(canonicalPath, fsConstants.O_RDONLY | DARWIN_O_NOFOLLOW_ANY | (fsConstants.O_NONBLOCK || 0));
    } catch (err) {
      if (err?.code === 'ELOOP') return { allowed: false, reason: 'symlink-not-allowed' };
      throw err;
    }
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.dev !== lst.dev || st.ino !== lst.ino) {
      return { allowed: false, reason: 'not-a-regular-file' };
    }
    if (st.size <= 0) return { allowed: false, reason: 'image-not-decodable' };
    if (st.size > maxBytes) return { allowed: false, reason: 'image-too-large' };
    const head = Buffer.allocUnsafe(16);
    const bytesRead = readSync(fd, head, 0, head.length, 0);
    const kind = sniffHostImageType(head.subarray(0, bytesRead));
    if (!kind) return { allowed: false, reason: 'image-not-decodable' };
    const leaf = realRel.split(sep).at(-1);
    return {
      allowed: true,
      realPath: canonicalPath,
      basename: leaf,
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      kind
    };
  } catch {
    return { allowed: false, reason: 'not-found' };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function readBoundedFd(fd, expectedSize, maxBytes) {
  const limit = Math.min(expectedSize, maxBytes);
  const out = Buffer.allocUnsafe(limit + 1);
  let offset = 0;
  while (offset < out.length) {
    const n = readSync(fd, out, offset, out.length - offset, null);
    if (n <= 0) break;
    offset += n;
  }
  if (offset > maxBytes) throw new Error('image-too-large');
  if (offset !== expectedSize) throw new Error('source-changed');
  return out.subarray(0, offset);
}

/**
 * Safely copies a previously inspected host media file into a private 0700 staging directory
 * with kernel O_NOFOLLOW_ANY + nlink/inode verification + bounded read + magic-byte sniffing (0600 file mode).
 */
export function stageHostMediaImage(info, stagingDir, { index = 0, maxBytes = HOST_MEDIA_MAX_BYTES } = {}) {
  if (process.platform !== 'darwin') {
    throw Object.assign(new Error('Host media staging is only supported on macOS.'), {
      code: 'invalid-images'
    });
  }
  mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(stagingDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw Object.assign(new Error('Staging directory must be a private non-symlink directory.'), {
      code: 'invalid-images'
    });
  }
  chmodSync(stagingDir, 0o700);
  let fd;
  let buf;
  try {
    fd = openSync(info.realPath, fsConstants.O_RDONLY | DARWIN_O_NOFOLLOW_ANY | (fsConstants.O_NONBLOCK || 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.dev !== info.dev || st.ino !== info.ino) {
      throw new Error('source-changed');
    }
    if (st.size <= 0 || st.size > maxBytes) {
      throw new Error(st.size > maxBytes ? 'image-too-large' : 'image-empty');
    }
    buf = readBoundedFd(fd, st.size, maxBytes);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
  const kind = sniffHostImageType(buf);
  if (!kind) {
    throw Object.assign(new Error('Host media file is not a valid PNG/JPEG/WebP image.'), {
      code: 'invalid-images'
    });
  }
  const stagedPath = join(stagingDir, `host-${index + 1}-${randomBytes(6).toString('hex')}${kind.ext}`);
  writeFileSync(stagedPath, buf, { mode: 0o600, flag: 'wx' });
  return { stagedPath, bytes: buf.length, kind };
}
