import { gzipSync } from 'node:zlib';

const MAX_NAME_BYTES = 100;
const MAX_PREFIX_BYTES = 155;
const MAX_OCTAL_SIZE = 8 ** 11 - 1;

/**
 * Split a canonical POSIX relative path into POSIX ustar (prefix, name) fields.
 * Supports paths up to 255 UTF-8 bytes when splittable at a '/' boundary where
 * prefix <= 155 bytes and name <= 100 bytes.
 */
export function splitUstarPath(rawName) {
  const clean = String(rawName || '').replace(/^\.\//, '');
  if (!clean || clean.startsWith('/') || clean.endsWith('/')) {
    throw new Error(`Invalid ustar entry path: ${rawName}`);
  }
  const segments = clean.split('/');
  if (/[\\\x00-\x1f\x7f]/.test(clean) || segments.some(seg => !seg || seg === '.' || seg === '..')) {
    throw new Error(`Unsafe ustar entry path: ${rawName}`);
  }
  const totalBytes = Buffer.byteLength(clean, 'utf8');
  if (totalBytes <= MAX_NAME_BYTES) {
    return { prefix: '', name: clean };
  }
  if (totalBytes > 255) {
    throw new Error(`Ustar entry path exceeds 255 bytes: ${clean}`);
  }
  for (let i = clean.indexOf('/'); i !== -1; i = clean.indexOf('/', i + 1)) {
    const prefix = clean.slice(0, i);
    const name = clean.slice(i + 1);
    if (
      prefix.length > 0 &&
      name.length > 0 &&
      Buffer.byteLength(prefix, 'utf8') <= MAX_PREFIX_BYTES &&
      Buffer.byteLength(name, 'utf8') <= MAX_NAME_BYTES
    ) {
      return { prefix, name };
    }
  }
  throw new Error(`Ustar entry path cannot be split into prefix(<=155)/name(<=100): ${clean}`);
}

function writeOctal(header, offset, value, width = 7) {
  const oct = Math.max(0, Math.floor(value)).toString(8);
  if (oct.length > width) {
    throw new Error(`Octal field overflow at offset ${offset}: ${value}`);
  }
  header.write(oct.padStart(width, '0'), offset, width, 'latin1');
  header[offset + width] = 0;
}

/**
 * Build a deterministic 512-byte POSIX ustar file header with uid=0, gid=0,
 * empty uname/gname, and mtime=0 by default (zero local user/host metadata leak).
 */
export function buildUstarHeader(entryName, byteLength, { executable = false, mode, mtime = 0 } = {}) {
  if (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > MAX_OCTAL_SIZE) {
    throw new Error(`Invalid ustar entry size for ${entryName}: ${byteLength}`);
  }
  const { prefix, name } = splitUstarPath(entryName);
  const header = Buffer.alloc(512);
  header.write(name, 0, MAX_NAME_BYTES, 'utf8');
  const resolvedMode = Number.isInteger(mode)
    ? (mode & 0o777)
    : (executable ? 0o755 : 0o644);
  writeOctal(header, 100, resolvedMode, 7);
  writeOctal(header, 108, 0, 7); // uid = 0
  writeOctal(header, 116, 0, 7); // gid = 0
  writeOctal(header, 124, byteLength, 11);
  writeOctal(header, 136, mtime, 11);
  header.fill(0x20, 148, 156); // checksum placeholder spaces
  header[156] = 0x30; // '0' regular file
  header.write('ustar\0', 257, 6, 'latin1');
  header.write('00', 263, 2, 'latin1');
  // uname (265..296) and gname (297..328) intentionally remain all NUL bytes.
  if (prefix) {
    header.write(prefix, 345, MAX_PREFIX_BYTES, 'utf8');
  }
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i];
  writeOctal(header, 148, checksum, 6);
  header[155] = 0x20;
  return header;
}

/**
 * Create a canonical POSIX ustar archive Buffer from an array of regular file entries.
 * Each entry: { name: string, data: Buffer | Uint8Array | string, executable?: boolean, mode?: number, mtime?: number }.
 */
export function createUstarTar(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('createUstarTar requires at least one entry');
  }
  const chunks = [];
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data)
      ? entry.data
      : (entry.data instanceof Uint8Array ? Buffer.from(entry.data) : Buffer.from(String(entry.data ?? ''), 'utf8'));
    chunks.push(buildUstarHeader(entry.name, data.length, {
      executable: Boolean(entry.executable),
      mode: entry.mode,
      mtime: entry.mtime ?? 0
    }));
    chunks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

/**
 * Create a gzip-compressed canonical POSIX ustar archive (.tar.gz).
 */
export function createUstarTarGz(entries, { level = 9 } = {}) {
  return gzipSync(createUstarTar(entries), { level });
}
