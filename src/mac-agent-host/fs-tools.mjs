// Filesystem tools (fs_read, fs_write, fs_edit, fs_list) with FsMutex serialization,
// hostsys-backed atomic writes, O_RDONLY|O_NONBLOCK|O_NOFOLLOW streaming reads, and image support.

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { open as openAsync } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { ToolError } from './errors.mjs';
import { loadHostsys } from './hostsys.mjs';
import { IMAGE_KEY, IMAGE_MAX_BYTES, IMAGE_TYPES, validateImageBuffer } from './image-meta.mjs';
import { OUTPUT_LIMIT } from './output-buffer.mjs';

const READ_CHUNK_SIZE = 16 * 1024;
const FS_READ_MAX_SCAN_BYTES = 16 * 1024 * 1024;
const FS_EDIT_MAX_BYTES = 8 * 1024 * 1024;

export async function openRegularReadOnlyAsync(
  target,
  { pathGuard = null, notRegularMessage = 'A regular file is required.', maxBytes = null } = {}
) {
  let handle;
  try {
    handle = await openAsync(
      target,
      fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW
    );
  } catch (err) {
    throw new ToolError(err.message, { code: err.code, cause: err });
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (pathGuard) {
      pathGuard.checkInode(info);
    }
    if (!info.isFile()) {
      throw new ToolError(notRegularMessage, { code: 'ENOTREG' });
    }
    if (maxBytes !== null && maxBytes !== undefined && info.size > BigInt(maxBytes)) {
      throw new ToolError(`File exceeds the ${maxBytes} byte limit.`, { code: 'EFBIG' });
    }
    return { handle, info };
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

export class FsMutex {
  constructor() {
    this._tail = Promise.resolve();
  }

  run(fn) {
    const next = this._tail.then(fn, fn);
    this._tail = next.then(() => undefined, () => undefined);
    return next;
  }
}

export function formatTimestamp(epochMs = Date.now()) {
  return new Date(epochMs).toISOString();
}

function sliceUtf8Complete(buf, maxBytes) {
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let end = maxBytes;
  // Walk back past any UTF-8 continuation bytes (10xxxxxx) if we cut mid-codepoint.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  if (end < maxBytes) {
    // Check if the leading byte at `end` is incomplete.
    const lead = buf[end];
    let needed = 1;
    if ((lead & 0xe0) === 0xc0) needed = 2;
    else if ((lead & 0xf0) === 0xe0) needed = 3;
    else if ((lead & 0xf8) === 0xf0) needed = 4;
    if (end + needed > maxBytes) {
      return buf.subarray(0, end).toString('utf8');
    }
  }
  return buf.subarray(0, maxBytes).toString('utf8');
}

export function atomicWriteBytes(targetPath, data, { overwrite = true, mode = 0o600, hostsys = undefined } = {}) {
  const sys = hostsys !== undefined ? hostsys : loadHostsys();
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const parentDir = dirname(targetPath);
  const fileName = basename(targetPath);
  const tmpName = `.mac-agent-${randomUUID()}`;

  if (sys) {
    let dirFd = null;
    try {
      dirFd = sys.openDir(parentDir);
      const fd = sys.openAt(dirFd, tmpName, 'wronly_excl', mode);
      try {
        fchmodSync(fd, mode);
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (overwrite) {
        sys.renameAt(dirFd, tmpName, dirFd, fileName);
      } else {
        try {
          sys.linkAt(dirFd, tmpName, dirFd, fileName);
        } catch (err) {
          if (err.code === 'EEXIST') {
            throw new ToolError('File already exists.', { code: 'EEXIST', cause: err });
          }
          throw err;
        }
      }
    } finally {
      if (dirFd !== null) {
        try { sys.unlinkAt(dirFd, tmpName); } catch {}
        try { closeSync(dirFd); } catch {}
      }
    }
    return;
  }

  const tmpPath = join(parentDir, tmpName);
  const fd = openSync(
    tmpPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    mode
  );
  try {
    try {
      fchmodSync(fd, mode);
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (overwrite) {
      renameSync(tmpPath, targetPath);
    } else {
      try {
        linkSync(tmpPath, targetPath);
      } catch (err) {
        if (err.code === 'EEXIST') {
          throw new ToolError('File already exists.', { code: 'EEXIST', cause: err });
        }
        throw err;
      }
    }
  } finally {
    try { unlinkSync(tmpPath); } catch {}
  }
}

export class FsTools {
  constructor({ pathGuard, hostsys = undefined } = {}) {
    this.pathGuard = pathGuard;
    this.hostsys = hostsys !== undefined ? hostsys : loadHostsys();
    this.mutex = new FsMutex();
  }

  _openRegularReadOnly(target, notRegularMessage) {
    let fd;
    try {
      fd = openSync(target, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW);
    } catch (err) {
      throw new ToolError(err.message, { code: err.code, cause: err });
    }
    try {
      const info = fstatSync(fd, { bigint: true });
      this.pathGuard.checkInode(info);
      if (!info.isFile()) {
        throw new ToolError(notRegularMessage);
      }
      return { fd, info };
    } catch (err) {
      try { closeSync(fd); } catch {}
      throw err;
    }
  }

  _readImage(target, mime) {
    const { fd, info } = this._openRegularReadOnly(target, 'A regular image file is required.');
    let data;
    try {
      if (info.size > BigInt(IMAGE_MAX_BYTES)) {
        throw new ToolError(`The image exceeds the ${IMAGE_MAX_BYTES} byte limit.`);
      }
      const chunks = [];
      let total = 0;
      const scratch = Buffer.allocUnsafe(READ_CHUNK_SIZE);
      while (true) {
        const n = readSync(fd, scratch, 0, scratch.length, null);
        if (n === 0) break;
        total += n;
        if (total > IMAGE_MAX_BYTES) {
          throw new ToolError(`The image exceeds the ${IMAGE_MAX_BYTES} byte limit.`);
        }
        chunks.push(Buffer.from(scratch.subarray(0, n)));
      }
      data = Buffer.concat(chunks, total);
    } finally {
      try { closeSync(fd); } catch {}
    }

    const { width, height } = validateImageBuffer(data, mime);
    return {
      path: target,
      mime_type: mime,
      bytes: data.length,
      width,
      height,
      [IMAGE_KEY]: {
        data: data.toString('base64'),
        mimeType: mime
      }
    };
  }

  fs_read({ path, start_line = 1, end_line = null }, runCtx = null) {
    if (end_line !== null && end_line !== undefined && end_line < start_line) {
      throw new ToolError('end_line must be at least start_line.');
    }
    const target = this.pathGuard.resolvePath(path, {
      isWrite: false,
      runCtx,
      toolName: 'fs_read'
    });

    const mime = IMAGE_TYPES[extname(target).toLowerCase()];
    if (mime) {
      return this._readImage(target, mime);
    }

    const { fd, info } = this._openRegularReadOnly(target, 'A regular UTF-8 file is required.');
    const lines = [];
    let clipped = false;
    let scanBudgetExceeded = false;
    let size = 0;
    let lineNumber = 0;
    let stopReading = false;
    let scannedBytes = 0;

    const decoder = new TextDecoder('utf-8', { fatal: true });
    const scratch = Buffer.allocUnsafe(READ_CHUNK_SIZE);
    let carry = '';
    let pendingSkipCr = false;

    const emitLine = (rawLine, hasMoreData) => {
      lineNumber += 1;
      if (end_line !== null && end_line !== undefined && lineNumber > end_line) {
        stopReading = true;
        return;
      }
      if (lineNumber < start_line) {
        return;
      }
      const cleaned = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      const rawBytes = Buffer.from(cleaned, 'utf8');
      const remaining = OUTPUT_LIMIT - size;
      if (rawBytes.length > remaining) {
        if (remaining > 0) {
          lines.push({ line: lineNumber, text: sliceUtf8Complete(rawBytes, remaining) });
        }
        clipped = true;
        stopReading = true;
        return;
      }
      lines.push({ line: lineNumber, text: cleaned });
      size += rawBytes.length + 16;
      if (size >= OUTPUT_LIMIT) {
        clipped = hasMoreData && (end_line === null || end_line === undefined || lineNumber < end_line);
        stopReading = true;
      }
    };

    try {
      let eof = false;
      while (!stopReading && !eof) {
        const remainingScan = FS_READ_MAX_SCAN_BYTES - scannedBytes;
        let n = 0;
        let hitBudget = false;
        if (remainingScan <= 0) {
          if (info.size > BigInt(scannedBytes)) {
            hitBudget = true;
          } else {
            n = 0;
          }
        } else {
          n = readSync(fd, scratch, 0, Math.min(scratch.length, remainingScan), null);
          scannedBytes += n;
        }

        if (hitBudget) {
          if (lineNumber + 1 < start_line) {
            scanBudgetExceeded = true;
          } else {
            if (carry.length > 0) {
              emitLine(carry, true);
              carry = '';
            }
            clipped = true;
          }
          stopReading = true;
          break;
        }

        let decoded;
        try {
          if (n === 0) {
            eof = true;
            decoded = decoder.decode();
          } else {
            decoded = decoder.decode(scratch.subarray(0, n), { stream: true });
          }
        } catch (err) {
          throw new ToolError('A regular UTF-8 file is required.', { cause: err });
        }

        let pos = 0;
        if (lineNumber + 1 < start_line && decoded) {
          if (pendingSkipCr && decoded.charCodeAt(0) === 10) {
            pendingSkipCr = false;
            lineNumber += 1;
            pos = 1;
          } else {
            pendingSkipCr = false;
          }
          while (!stopReading && lineNumber + 1 < start_line && pos < decoded.length) {
            const nlIdx = decoded.indexOf('\n', pos);
            if (nlIdx === -1) {
              pendingSkipCr = decoded.endsWith('\r');
              pos = decoded.length;
              break;
            }
            pendingSkipCr = false;
            lineNumber += 1;
            pos = nlIdx + 1;
          }
        }

        if (!stopReading && lineNumber + 1 >= start_line && pos < decoded.length) {
          carry += pos === 0 ? decoded : decoded.slice(pos);
        }

        let nlIdx;
        while (!stopReading && (nlIdx = carry.indexOf('\n')) !== -1) {
          const line = carry.slice(0, nlIdx);
          carry = carry.slice(nlIdx + 1);
          const hasMore = carry.length > 0 || !eof;
          emitLine(line, hasMore);
        }

        if (!stopReading && !eof && lineNumber + 1 >= start_line && carry.length > 0) {
          const nextLineNum = lineNumber + 1;
          if (end_line !== null && end_line !== undefined && nextLineNum > end_line) {
            stopReading = true;
          } else {
            const cleanedCarry = carry.endsWith('\r') ? carry.slice(0, -1) : carry;
            const remaining = OUTPUT_LIMIT - size;
            const carryBytes = Buffer.byteLength(cleanedCarry, 'utf8');
            if (carryBytes > remaining) {
              lineNumber = nextLineNum;
              if (remaining > 0) {
                lines.push({
                  line: lineNumber,
                  text: sliceUtf8Complete(Buffer.from(cleanedCarry, 'utf8'), remaining)
                });
              }
              clipped = true;
              stopReading = true;
              carry = '';
            }
          }
        }

        if (eof && !stopReading && carry.length > 0) {
          const finalLine = carry;
          carry = '';
          emitLine(finalLine, false);
        }
      }
    } finally {
      try { closeSync(fd); } catch {}
    }

    if (scanBudgetExceeded) {
      return {
        path: target,
        lines: [],
        truncated: true,
        reason: 'scan-budget'
      };
    }

    return {
      path: target,
      lines,
      truncated: clipped
    };
  }

  async fs_write({ path, content, overwrite = true, create_dirs = true }, runCtx = null) {
    return this.mutex.run(() => {
      const target = this.pathGuard.resolvePath(path, {
        isWrite: true,
        runCtx,
        toolName: 'fs_write'
      });

      if (create_dirs) {
        mkdirSync(dirname(target), { recursive: true });
      }

      let mode = 0o600;
      let existing = null;
      try {
        existing = statSync(target, { bigint: true });
      } catch (err) {
        if (err.code !== 'ENOENT') {
          throw new ToolError(err.message, { code: err.code, cause: err });
        }
      }

      if (existing) {
        if (!existing.isFile()) {
          throw new ToolError('A regular file is required.');
        }
        this.pathGuard.checkInode(existing);
        if (!overwrite) {
          throw new ToolError('File already exists.');
        }
        mode = Number(existing.mode) & 0o777;
      }

      const data = Buffer.from(content, 'utf8');
      atomicWriteBytes(target, data, { overwrite, mode, hostsys: this.hostsys });
      return { path: target, bytes_written: data.length };
    });
  }

  async fs_edit({ path, old_text, new_text, replace_all = false }, runCtx = null) {
    if (!old_text) {
      throw new ToolError('old_text must be nonempty.');
    }
    return this.mutex.run(() => {
      const target = this.pathGuard.resolvePath(path, {
        isWrite: true,
        runCtx,
        toolName: 'fs_edit'
      });

      const { fd, info } = this._openRegularReadOnly(target, 'A regular UTF-8 file is required.');
      let content;
      let total = 0;
      const mode = Number(info.mode) & 0o777;
      try {
        if (info.size > BigInt(FS_EDIT_MAX_BYTES)) {
          throw new ToolError(`File exceeds the ${FS_EDIT_MAX_BYTES} byte edit limit.`, { code: 'EFBIG' });
        }
        const chunks = [];
        const scratch = Buffer.allocUnsafe(READ_CHUNK_SIZE);
        while (true) {
          const n = readSync(fd, scratch, 0, scratch.length, null);
          if (n === 0) break;
          total += n;
          if (total > FS_EDIT_MAX_BYTES) {
            throw new ToolError(`File exceeds the ${FS_EDIT_MAX_BYTES} byte edit limit.`, { code: 'EFBIG' });
          }
          chunks.push(Buffer.from(scratch.subarray(0, n)));
        }
        const decoder = new TextDecoder('utf-8', { fatal: true });
        try {
          content = decoder.decode(Buffer.concat(chunks, total));
        } catch (err) {
          throw new ToolError('A regular UTF-8 file is required.', { cause: err });
        }
      } finally {
        try { closeSync(fd); } catch {}
      }

      let count = 0;
      let searchFrom = 0;
      while (true) {
        const idx = content.indexOf(old_text, searchFrom);
        if (idx === -1) break;
        count += 1;
        if (count > 1 && !replace_all) {
          throw new ToolError('old_text occurs more than once. Set replace_all to change all matches.');
        }
        searchFrom = idx + old_text.length;
      }
      if (count === 0) {
        throw new ToolError('old_text was not found.');
      }

      const oldBytes = Buffer.byteLength(old_text, 'utf8');
      const newBytes = Buffer.byteLength(new_text, 'utf8');
      const estimatedBytes = total + count * (newBytes - oldBytes);
      if (estimatedBytes > FS_EDIT_MAX_BYTES) {
        throw new ToolError(
          `Edited file would exceed the ${FS_EDIT_MAX_BYTES} byte edit limit.`,
          { code: 'EFBIG' }
        );
      }

      const updated = content.split(old_text).join(new_text);
      atomicWriteBytes(target, Buffer.from(updated, 'utf8'), {
        overwrite: true,
        mode,
        hostsys: this.hostsys
      });
      return { path: target, replacements: count };
    });
  }

  fs_list({ path, max_entries = 200, include_hidden = true }, runCtx = null) {
    const target = this.pathGuard.resolvePath(path, {
      isWrite: false,
      runCtx,
      toolName: 'fs_list'
    });

    let dirents;
    try {
      dirents = readdirSync(target, { withFileTypes: true });
    } catch (err) {
      throw new ToolError(err.message, { code: err.code, cause: err });
    }

    const filtered = dirents.filter(entry => include_hidden || !entry.name.startsWith('.'));
    filtered.sort((a, b) => {
      const la = a.name.toLowerCase();
      const lb = b.name.toLowerCase();
      if (la < lb) return -1;
      if (la > lb) return 1;
      if (a.name < b.name) return -1;
      if (a.name > b.name) return 1;
      return 0;
    });

    const results = [];
    const slice = filtered.slice(0, max_entries);
    for (const entry of slice) {
      const fullPath = join(target, entry.name);
      const info = lstatSync(fullPath);
      let type = 'other';
      if (info.isSymbolicLink()) type = 'symlink';
      else if (info.isDirectory()) type = 'directory';
      else if (info.isFile()) type = 'file';
      results.push({
        name: entry.name,
        type,
        size: info.size,
        modified_at: formatTimestamp(info.mtimeMs)
      });
    }

    return {
      path: target,
      entries: results,
      truncated: filtered.length > max_entries
    };
  }
}
