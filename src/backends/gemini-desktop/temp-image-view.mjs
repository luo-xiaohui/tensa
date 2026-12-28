import { randomBytes } from 'node:crypto';
import {
  closeSync, constants as fs, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { GEMINI_IMAGE_MAX_BYTES, noFollow, readStagedImage, sha256Hex, sniffImageType } from './native-attach.mjs';

const base = '/private/tmp';
const uid = process.getuid?.();
const random = () => randomBytes(16).toString('hex');
const exclusive = fs.O_CREAT | fs.O_EXCL | noFollow;
const stat = path => lstatSync(path, { bigint: true });
const fdStat = fd => fstatSync(fd, { bigint: true });
const identity = s => ({ uid, dev: String(s.dev), ino: String(s.ino) });
const tampered = () => Object.assign(new Error('临时图片校验失败，已停止发送。'), {
  ok: false, code: 'image-temp-tampered', phase: 'before-send', submitted: false, fallbackSafe: false
});
function check(ok) {
  if (!ok) throw tampered();
}

function inspect(s, expected, directory = false) {
  check(s.uid === BigInt(uid) && (s.mode & 0o7777n) === (directory ? 0o700n : 0o600n));
  check(directory ? s.isDirectory() : s.isFile() && s.nlink === 1n);
  const id = identity(s);
  if (expected) check(expected.uid === uid && expected.dev === id.dev && expected.ino === id.ino);
  return id;
}

function directory(path, expected) {
  check(realpathSync.native(path) === path);
  return inspect(stat(path), expected, true);
}

function readFd(fd, id, maxBytes) {
  const before = fdStat(fd);
  inspect(before, id);
  check(before.size <= BigInt(maxBytes));
  const buf = Buffer.allocUnsafe(Number(before.size));
  for (let offset = 0; offset < buf.length;) {
    const n = readSync(fd, buf, offset, buf.length - offset, offset);
    check(n > 0);
    offset += n;
  }
  const after = fdStat(fd);
  inspect(after, id);
  check(before.size === after.size && before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs);
  return buf;
}

function readChecked(path, expected, maxBytes) {
  const id = inspect(stat(path), expected);
  const fd = openSync(path, fs.O_RDONLY | noFollow | fs.O_NONBLOCK);
  try {
    const buf = readFd(fd, id, maxBytes);
    inspect(stat(path), id);
    return buf;
  } finally { closeSync(fd); }
}

// Interrupted rollbacks and retirements may have already removed some entries.
// An extra name, duplicate registration or missing live entry always fails closed.
function inventory(path, entries, optional = () => false) {
  const actual = new Set(readdirSync(path));
  const seen = new Set();
  const present = entries.filter(item => {
    check(!seen.has(item.name));
    seen.add(item.name);
    if (actual.delete(item.name)) return true;
    check(optional(item));
    return false;
  });
  check(!actual.size);
  return present;
}

function registryAt(path) {
  // The data root may be an alias, but the registry itself must be a private directory.
  const dir = join(realpathSync.native(dirname(resolve(path))), basename(path));
  return { dir, id: directory(dir) };
}

function openView(registry, record, registryId, serialized) {
  const root = join(base, record.basename);
  const path = join(registry.dir, record.basename + '.json');
  let closed = false;
  function verifyRegistry() {
    directory(registry.dir, registry.id);
    check(readChecked(path, registryId, 1024 * 1024).toString() === serialized);
  }
  function persist(next = record) {
    directory(registry.dir, registry.id);
    const target = registryId ? path + '.' + random() : path;
    const text = JSON.stringify(next);
    const fd = openSync(target, exclusive | fs.O_WRONLY, 0o600);
    let id, committed = false;
    try {
      try {
        id = inspect(fdStat(fd));
        writeFileSync(fd, text);
        fsyncSync(fd);
        inspect(fdStat(fd), id);
      } finally { closeSync(fd); }
      inspect(stat(target), id);
      if (registryId) {
        verifyRegistry();
        renameSync(target, path);
      }
      committed = true;
      record = next;
      registryId = id;
      serialized = text;
      verifyRegistry();
    } finally {
      if (id && !committed) {
        directory(registry.dir, registry.id);
        inspect(stat(target), id);
        unlinkSync(target);
      }
    }
  }
  function verifyRoot() {
    check(!closed);
    verifyRegistry();
    directory(root, record);
    return inventory(root, record.batches, batch =>
      batch.state === 'reserving' || batch.state === 'preparing' || batch.retiring === true);
  }
  // Reservation names are committed before any inode exists. Capture identities only
  // for empty entries matching that plan, then recheck them immediately before removal.
  function verifyReservation(batch) {
    const planned = item => item.uid === uid && item.dev === undefined && item.ino === undefined;
    check(planned(batch) && Array.isArray(batch.files));
    for (const file of batch.files) {
      check(planned(file) && /^[a-f0-9]{32}\.(png|jpg|webp)$/.test(file.name));
    }
    const dir = join(root, batch.name);
    const id = directory(dir);
    const files = inventory(dir, batch.files, () => true).map(file => {
      const entry = stat(join(dir, file.name));
      check(entry.size === 0n);
      return { name: file.name, ...inspect(entry) };
    });
    return { ...batch, ...id, files };
  }
  function verifyBatch(batch) {
    check(/^[a-f0-9]{32}$/.test(batch.name));
    if (batch.state === 'reserving') return verifyReservation(batch);
    // Legacy registries contain only final hashes.
    check(batch.state === undefined || batch.state === 'ready' || batch.state === 'preparing');
    const dir = join(root, batch.name);
    directory(dir, batch);
    const files = inventory(dir, batch.files, () => batch.state === 'preparing' || batch.retiring === true);
    for (const file of files) {
      check(/^[a-f0-9]{32}\.(png|jpg|webp)$/.test(file.name));
      check(Number.isSafeInteger(file.bytes) && file.bytes > 0 && file.bytes <= GEMINI_IMAGE_MAX_BYTES);
      const buf = readChecked(join(dir,file.name), file, file.bytes);
      if (batch.state !== 'preparing' || buf.length === file.bytes) {
        check(buf.length === file.bytes && sha256Hex(buf) === file.sha256);
      }
    }
    return { ...batch, files };
  }
  function removeBatch(batch) {
    const dir = join(root, batch.name);
    for (const file of batch.files) {
      directory(root, record);
      directory(dir, batch);
      const filename = join(dir, file.name);
      const entry = stat(filename);
      inspect(entry, file);
      if (batch.state === 'reserving') check(entry.size === 0n);
      unlinkSync(filename);
    }
    directory(root, record);
    directory(dir, batch);
    rmdirSync(dir);
  }
  // Check the entire inventory before the first deletion. Unexpected entries stay for inspection.
  function close(batch) {
    if (closed || (batch && !record.batches.some(b => b.name === batch.name))) return true;
    try {
      const selected = b => !batch || b.name === batch.name;
      const targets = verifyRoot().filter(selected).map(verifyBatch);
      // A crash between unlink and the final registry update must be recoverable.
      if (targets.some(b => !b.retiring && b.state !== 'preparing' && b.state !== 'reserving')) {
        persist({ ...record, batches: record.batches.map(b => selected(b) ? { ...b, retiring: true } : b) });
      }
      targets.forEach(removeBatch);
      if (batch) persist({ ...record, batches: record.batches.filter(b => !selected(b)) });
      else {
        directory(root, record);
        rmdirSync(root);
        verifyRegistry();
        unlinkSync(path);
        closed = true;
      }
      return true;
    } catch { return false; }
  }

  if (!registryId) persist();
  return {
    prepare(stagedImages, { round }) {
      const inputs = stagedImages.map(image => {
        const buf = readStagedImage(image);
        const kind = sniffImageType(buf);
        check(kind);
        return { buf, name: random() + kind.ext, sha256: image.sha256 };
      });
      const handles = [];
      let batch;
      const name = random(), dir = join(root, name);
      const reservation = { name, round, uid, state: 'reserving', files: inputs.map(input => ({ name: input.name, uid })) };
      try {
        verifyRoot();
        persist({ ...record, batches: [...record.batches, reservation] });
        verifyRoot();
        mkdirSync(dir, { mode: 0o700 });
        batch = { name, round, ...directory(dir), files: [], state: 'preparing' };
        // Reserve empty files and durably register their actual identities before writing pixels.
        for (const input of inputs) {
          directory(root, record);
          directory(dir, batch);
          const fd = openSync(join(dir, input.name), exclusive | fs.O_RDWR, 0o600);
          handles.push(fd);
          batch.files.push({ name: input.name, ...inspect(fdStat(fd)), bytes: input.buf.length, sha256: input.sha256 });
        }
        persist({ ...record, batches: record.batches.map(b => b === reservation ? batch : b) });
        for (const [i, fd] of handles.entries()) {
          const file = batch.files[i];
          inspect(fdStat(fd), file);
          writeFileSync(fd, inputs[i].buf);
          const bytes = readFd(fd, file, GEMINI_IMAGE_MAX_BYTES);
          check(bytes.length === file.bytes && sha256Hex(bytes) === file.sha256);
        }
        const ready = { ...batch, state: 'ready' };
        persist({ ...record, batches: record.batches.map(b => b === batch ? ready : b) });
        const verify = () => {
          try {
            verifyRoot();
            check(record.batches.includes(ready));
            verifyBatch(ready);
          } catch { throw tampered(); }
        };
        verify();
        return { paths: batch.files.map(file => join(dir,file.name)), verify, close: () => close(batch) };
      } catch {
        try {
          if (batch) {
            // Keep the descriptors open until the path and fd identities agree.
            check(handles.length === batch.files.length);
            handles.forEach((fd, i) => inspect(fdStat(fd), batch.files[i]));
            if (record.batches.includes(batch)) close(batch);
            else if (record.batches.includes(reservation)) {
              // Roll back the exact empty files created by this invocation.
              directory(root, record);
              directory(dir, batch);
              inventory(dir, batch.files);
              for (const file of batch.files) {
                const entry = stat(join(dir, file.name));
                inspect(entry, file);
                check(entry.size === 0n);
              }
              removeBatch(batch);
            }
          }
          if (record.batches.includes(reservation)) {
            directory(root, record);
            check(!readdirSync(root).includes(name));
            persist({ ...record, batches: record.batches.filter(b => b !== reservation) });
          }
        } catch { /* Leave unverifiable entries for inspection. */ }
        throw tampered();
      } finally { for (const fd of handles) closeSync(fd); }
    },
    close: () => close(),
    deferClose({ notBefore }) {
      try {
        check(Number.isSafeInteger(notBefore));
        verifyRoot();
        persist({ ...record, notBefore: Math.max(record.notBefore, notBefore) });
        const expire = () => {
          const remaining = record.notBefore - Date.now();
          if (remaining > 0) setTimeout(expire, Math.min(remaining, 2147483647)).unref();
          else close();
        };
        expire();
        return true;
      } catch { return false; }
    }
  };
}

export function createTempImageView({ runId, sessionId, turn, registryDir }) {
  try {
    mkdirSync(registryDir, {recursive:true, mode:0o700});
    const registry = registryAt(registryDir);
    const basename = 'tensa-view-' + random();
    const root = join(base, basename);
    check(realpathSync.native(base) === base);
    mkdirSync(root, {mode:0o700});
    const id = directory(root);
    try {
      return openView(registry, { version:1, runId, sessionId, turn, basename, ...id,
        createdAt:Date.now(), notBefore:0, batches:[] });
    } catch {
      directory(root,id);
      rmdirSync(root);
      throw tampered();
    }
  } catch { throw tampered(); }
}

export function gcExpiredTempImageViews({ registryDir, protectedRunIds = new Set(), protectedSessionIds = new Set(),
  now = Date.now(), maxAgeMs = 3600000 }) {
  let registry, names, removed = 0;
  try {
    registry = registryAt(registryDir);
    names = readdirSync(registry.dir);
  } catch { return 0; }
  for (const name of names) {
    if (!/^tensa-view-[a-f0-9]{32}\.json$/.test(name)) continue;
    try {
      const path = join(registry.dir, name);
      const registryId = inspect(stat(path));
      const serialized = readChecked(path, registryId, 1024 * 1024).toString();
      const r = JSON.parse(serialized);
      if (!Number.isFinite(now) || !Number.isFinite(maxAgeMs) || maxAgeMs < 0 || r.version !== 1 || r.basename !== name.slice(0,-5) || r.uid !== uid ||
          typeof r.runId !== 'string' || typeof r.sessionId !== 'string' || !Number.isSafeInteger(r.turn) ||
          !Number.isSafeInteger(r.createdAt) || !Number.isSafeInteger(r.notBefore) ||
          !Array.isArray(r.batches) || now < r.notBefore || now - r.createdAt < maxAgeMs ||
          protectedRunIds.has(r.runId) || protectedSessionIds.has(r.sessionId)) continue;
      if (openView(registry,r,registryId,serialized).close()) removed++;
    } catch { /* A stale, incomplete or modified record cannot authorize deletion. */ }
  }
  return removed;
}
