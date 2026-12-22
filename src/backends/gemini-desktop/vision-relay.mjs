// R7.2 Gemini-only image relay: copies verified upload snapshots into a user-dedicated, empty,
// already-authorised folder so Gemini Desktop can read them, then removes exactly those copies.
//
// Safety model
// - Each folder is claimed by an O_EXCL lock file under `stateDir` (never inside the image folder).
//   The lock is the cross-process mutex and the persistent record of what we wrote.
// - A lock that survives a crash / restart is never reused automatically: the folder stays
//   quarantined until a human verifies it and deletes the lock file.
// - Cleanup only unlinks files this relay created whose dev/ino, size and SHA-256 still match.
//   No recursion, no other names are touched.
// - Returned values and error messages never contain source / staging paths.
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync
} from 'node:fs';
import { readStagedImage } from './native-attach.mjs';
import {isInside, pathProblem, folderProblem} from '../../shared/relay-path.mjs';
import { isAbsolute, join, resolve } from 'node:path';

export const RELAY_MAX_IMAGES = 8;
export const RELAY_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const RELAY_LOCK_DIRNAME = 'gemini-relay-locks';

const O_NOFOLLOW = fsConstants.O_NOFOLLOW || 0;
const O_NONBLOCK = fsConstants.O_NONBLOCK || 0;
function relayError(code, message) {
  return Object.assign(new Error(`Gemini relay: ${message}`), { code });
}

const sha256Hex = buf => createHash('sha256').update(buf).digest('hex');

function sniffExt(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG' && buf[4] === 0x0d && buf[5] === 0x0a
    && buf[6] === 0x1a && buf[7] === 0x0a) return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return '.webp';
  return null;
}



/** Re-reads every snapshot (O_NOFOLLOW) and re-checks size + SHA-256 + image magic. Path-free errors. */
function loadImages(images) {
  if (!Array.isArray(images) || images.length < 1 || images.length > RELAY_MAX_IMAGES) {
    throw relayError('relay-image-count', `between 1 and ${RELAY_MAX_IMAGES} images are required`);
  }
  return images.map((img, i) => {
    const label = `image #${i + 1}`;
    if (!img || typeof img.stagedPath !== 'string' || !isAbsolute(img.stagedPath)
      || typeof img.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(img.sha256)
      || !Number.isSafeInteger(img.bytes) || img.bytes <= 0 || img.bytes > RELAY_MAX_IMAGE_BYTES) {
      throw relayError('relay-image-invalid', `${label} is not a verified upload snapshot`);
    }
    let buf;
    try {
      buf = readStagedImage(img, { maxBytes: RELAY_MAX_IMAGE_BYTES });
    } catch (err) {
      throw relayError('relay-image-tampered', label + ' failed verification (' + err.code + ')');
    }
    const ext = sniffExt(buf);
    if (!ext) throw relayError('relay-image-tampered', `${label} is not a PNG/JPEG/WebP image`);
    return { buf, ext, sha256: img.sha256, bytes: img.bytes };
  });
}

function ensurePrivateDir(path, what) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const st = lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid()) {
    throw relayError('relay-state-invalid', `${what} is not a private directory owned by this user`);
  }
  if ((st.mode & 0o077) !== 0) {
    throw relayError('relay-state-invalid', `${what} must not be accessible to group/other (mode 0700)`);
  }
  return st;
}

function prepareStateDir(stateDir) {
  if (typeof stateDir !== 'string' || !isAbsolute(stateDir) || resolve(stateDir) !== stateDir || stateDir === '/') {
    throw relayError('relay-state-invalid', 'stateDir must be a normalised absolute path');
  }
  ensurePrivateDir(stateDir, 'stateDir');
  const real = realpathSync.native(stateDir);
  const lockDir = join(real, RELAY_LOCK_DIRNAME);
  ensurePrivateDir(lockDir, 'lock directory');
  return { real, lockDir };
}

function readDirNames(folder) {
  try { return readdirSync(folder); } catch { return null; }
}

const isEmptyDir = folder => readDirNames(folder)?.length === 0;

function lockPathFor(lockDir, folder) {
  return join(lockDir, `${createHash('sha256').update(folder).digest('hex')}.lock`);
}

function writeAll(fd, buf) {
  let off = 0;
  while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
}

class RelaySlot {
  constructor({ folder, folderStat, lockPath, lockDir, runId }) {
    this.folder = folder;
    this.folderDev = folderStat.dev;
    this.folderIno = folderStat.ino;
    this.lockPath = lockPath;
    this.lockDir = lockDir;
    this.runId = runId;
    this.token = randomBytes(16).toString('hex');
    this.tracked = [];        // [{name, sha256, bytes, dev, ino}] files we created and still own
    this.lost = [];           // names we created but could not verify/remove
    this.pending = [];        // names about to be created (journaled before creation)
    this.forceQuarantine = null;
    this.state = 'active';
    this.result = null;
  }

  record(state) {
    return {
      v: 1, kind: 'gemini-vision-relay', token: this.token, runId: this.runId, pid: process.pid,
      folder: this.folder, folderDev: this.folderDev, folderIno: this.folderIno, state,
      reason: this.forceQuarantine, updatedAt: new Date().toISOString(),
      files: this.tracked.map(f => ({ ...f })), pending: [...this.pending], unverified: [...this.lost]
    };
  }

  /** Initial O_EXCL claim: the atomic cross-process mutex. Returns false if another holder exists. */
  claim() {
    let fd;
    try {
      fd = openSync(this.lockPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW, 0o600);
    } catch (err) {
      if (err?.code === 'EEXIST') return false;
      throw relayError('relay-state-invalid', `cannot create lock (${err?.code || err?.message})`);
    }
    try {
      writeAll(fd, Buffer.from(JSON.stringify(this.record('acquiring'))));
    } catch (err) {
      try { closeSync(fd); } catch {}
      fd = undefined;
      try { unlinkSync(this.lockPath); } catch {}   // created by us via O_EXCL just now
      throw relayError('relay-state-invalid', `cannot write lock (${err?.code || 'error'})`);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return true;
  }

  ownsLock() {
    try {
      const st = lstatSync(this.lockPath);
      if (!st.isFile()) return false;
      return JSON.parse(readFileSync(this.lockPath, 'utf8')).token === this.token;
    } catch { return false; }
  }

  /** Atomic rewrite of our own lock (tmp + rename), so the lock exists at every instant. */
  persist(state) {
    if (!this.ownsLock()) throw relayError('relay-lock-lost', 'relay lock is no longer held by this run');
    const tmp = join(this.lockDir, `${this.token}.${randomBytes(4).toString('hex')}.tmp`);
    const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW, 0o600);
    try { writeAll(fd, Buffer.from(JSON.stringify(this.record(state)))); } finally { closeSync(fd); }
    renameSync(tmp, this.lockPath);
  }

  dropLock() {
    if (!this.ownsLock()) return false;
    try { unlinkSync(this.lockPath); } catch { return false; }
    return true;
  }

  folderIntact() {
    try {
      const st = lstatSync(this.folder);
      return st.isDirectory() && !st.isSymbolicLink() && st.dev === this.folderDev && st.ino === this.folderIno;
    } catch { return false; }
  }

  /** Writes verified buffers under fresh random names. Journals names in the lock before creating them. */
  writeImages(loaded) {
    if (!this.folderIntact()) throw relayError('relay-folder-unavailable', 'relay folder was replaced or removed');
    const present = readDirNames(this.folder);
    if (present === null) throw relayError('relay-folder-unavailable', 'relay folder cannot be listed');
    if (present.length !== 0) throw relayError('relay-folder-not-empty', 'relay folder is not empty');
    const planned = loaded.map(img => ({ name: `${randomBytes(16).toString('hex')}${img.ext}`, img }));
    this.pending = planned.map(p => p.name);       // crash journal: names that may appear in the folder
    this.persist('active');
    const names = [];
    try {
      for (const { name, img } of planned) {
        const path = join(this.folder, name);
        let fd;
        try {
          fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW, 0o600);
        } catch (err) {   // nothing was created for this name (O_EXCL); never leak the path
          throw relayError('relay-folder-unavailable', `cannot create relay copy (${err?.code || 'error'})`);
        }
        const entry = { name, sha256: img.sha256, bytes: img.bytes, dev: 0, ino: 0 };
        try {
          const st0 = fstatSync(fd);
          entry.dev = st0.dev;
          entry.ino = st0.ino;
          this.tracked.push(entry);                  // ours from this instant; cleanup verifies content
          writeAll(fd, img.buf);
          fchmodSync(fd, 0o400);
        } finally { closeSync(fd); }
        if (entry.dev !== this.folderDev) throw relayError('relay-folder-not-empty', 'relay folder changed while writing');
        names.push(name);
      }
      if (!this.folderIntact()) throw relayError('relay-folder-not-empty', 'relay folder was replaced while writing');
    } finally {
      this.pending = [];
    }
    this.persist('active');
    return names;
  }

  /** Removes only our own unchanged copies. Returns true when every tracked file was removed. */
  cleanup() {
    const keep = [];
    if (this.tracked.length === 0) return true;     // nothing of ours to remove
    if (!this.folderIntact()) {
      this.lost.push(...this.tracked.map(f => f.name));
      this.tracked = [];
      return false;
    }
    for (const f of this.tracked) {
      const path = join(this.folder, f.name);
      let fd;
      let ok = false;
      try {
        fd = openSync(path, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        const st = fstatSync(fd);
        if (st.isFile() && st.dev === f.dev && st.ino === f.ino && st.nlink === 1 && st.size === f.bytes
          && sha256Hex(readFileSync(fd)) === f.sha256) {
          const again = lstatSync(path);
          if (again.isFile() && again.dev === f.dev && again.ino === f.ino) {
            unlinkSync(path);
            ok = true;
          }
        }
      } catch {} finally {
        if (fd !== undefined) try { closeSync(fd); } catch {}
      }
      if (!ok) keep.push(f);
    }
    this.lost.push(...keep.map(f => f.name));
    this.tracked = [];
    return keep.length === 0;
  }
}

/**
 * Claims one free relay folder and copies `images` (verified snapshots) into it.
 * @returns {null | {folder: string, files: string[], replace(images): string[],
 *   release({detached}): {released: boolean, cleaned: boolean, quarantined: boolean}}}
 */
export function acquireRelay({ folders, images, runId, stateDir, exclude = [] } = {}) {
  if (!Array.isArray(folders)) throw relayError('relay-config-invalid', 'folders must be an array');
  if (!Array.isArray(exclude)) throw relayError('relay-config-invalid', 'exclude must be an array');
  if (typeof runId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(runId)) {
    throw relayError('relay-config-invalid', 'runId must be a short safe identifier');
  }
  if (typeof stateDir === 'string' && folders.some(f => typeof f === 'string' && (isInside(stateDir, f) || isInside(f, stateDir)))) {
    throw relayError('relay-state-invalid', 'stateDir must not overlap a relay folder');
  }
  const { real: stateReal, lockDir } = prepareStateDir(stateDir);
  const loaded = loadImages(images);
  // Exclude by every name the caller's path may stand for: lexical, realpath (symlink / alias)
  // and directory identity (dev/ino), so an alias of a busy folder cannot slip through.
  const excluded = new Set();
  const excludedIds = new Set();
  for (const p of exclude) {
    if (typeof p !== 'string' || !isAbsolute(p)) continue;
    excluded.add(resolve(p));
    try { excluded.add(realpathSync.native(resolve(p))); } catch {}
    try {
      const st = statSync(resolve(p));
      if (st.isDirectory()) excludedIds.add(`${st.dev}:${st.ino}`);
    } catch {}
  }

  // Duplicate / nested entries are ambiguous configuration: every involved entry is unusable.
  const strs = folders.filter(f => typeof f === 'string');
  const ambiguous = new Set();
  strs.forEach((a, i) => strs.forEach((b, j) => {
    if (i !== j && (isInside(a, b) || isInside(b, a))) { ambiguous.add(a); ambiguous.add(b); }
  }));

  for (const folder of folders) {
    if (typeof folder !== 'string' || ambiguous.has(folder) || excluded.has(folder)) continue;
    if (pathProblem(folder, stateReal) || folderProblem(folder)) continue;
    let folderStat;
    try { folderStat = lstatSync(folder); } catch { continue; }     // vanished meanwhile
    if (excludedIds.has(`${folderStat.dev}:${folderStat.ino}`) || !isEmptyDir(folder)) continue;
    const slot = new RelaySlot({ folder, folderStat, lockPath: lockPathFor(lockDir, folder), lockDir, runId });
    if (!slot.claim()) continue;     // held by another run, or quarantined after a crash/restart

    // Re-validate under the lock: identity unchanged, still safe, still listable and empty.
    // Nothing has been written yet, so the 'acquiring' lock can be dropped and the next folder tried.
    if (folderProblem(folder) || !slot.folderIntact() || !isEmptyDir(folder)) {
      slot.dropLock();
      continue;
    }
    let files;
    try {
      files = slot.writeImages(loaded);
    } catch (err) {
      const clean = slot.cleanup();
      const dropped = clean && slot.lost.length === 0 && slot.dropLock();
      if (!dropped) { slot.forceQuarantine = 'acquire-failed'; try { slot.persist('quarantined'); } catch {} }
      if (dropped && (err?.code === 'relay-folder-not-empty' || err?.code === 'relay-folder-unavailable')) continue;
      throw relayError(err?.code?.startsWith?.('relay-') ? err.code : 'relay-write-failed',
        `could not populate relay folder (${err?.code || 'error'})`);
    }
    return makeHandle(slot, files);
  }
  return null;
}

function makeHandle(slot, initialFiles) {
  let files = initialFiles;
  return {
    folder: slot.folder,
    get files() { return [...files]; },

    /** Swaps the current copies for new verified snapshots; returns the new random names. */
    replace(images) {
      if (slot.state !== 'active') throw relayError('relay-closed', 'relay was already released');
      if (slot.forceQuarantine) throw relayError('relay-quarantined', 'relay is quarantined; release it');
      const loaded = loadImages(images);     // validate first: no side effects on bad input
      const cleaned = slot.cleanup();
      files = [];                            // old names are gone or no longer ours to hand out
      if (!cleaned) {
        slot.forceQuarantine = 'replace-cleanup-failed';
        try { slot.persist('quarantined'); } catch {}
        throw relayError('relay-cleanup-failed', 'previous relay copies were modified or missing');
      }
      try {
        files = slot.writeImages(loaded);
      } catch (err) {
        files = [];
        const clean = slot.cleanup();
        if (!clean || slot.lost.length !== 0 || err?.code === 'relay-folder-not-empty'
          || err?.code === 'relay-folder-unavailable') {
          slot.forceQuarantine = 'replace-failed';
        }
        try { slot.persist(slot.forceQuarantine ? 'quarantined' : 'active'); } catch {}
        throw relayError(err?.code?.startsWith?.('relay-') ? err.code : 'relay-write-failed',
          `could not replace relay images (${err?.code || 'error'})`);
      }
      return [...files];
    },

    /**
     * detached=false: Gemini may still reference the folder -> clean our copies, keep the slot
     * quarantined (lock persists) until a human verifies it. detached=true and clean -> reusable.
     */
    release({ detached } = {}) {
      if (slot.result) return { ...slot.result };
      const cleaned = slot.cleanup();
      files = [];
      const empty = slot.folderIntact() && isEmptyDir(slot.folder);
      let released = false;
      if (detached === true && cleaned && empty && slot.lost.length === 0 && !slot.forceQuarantine) {
        try { released = slot.dropLock(); } catch { released = false; }
      }
      if (!released) {
        if (!slot.forceQuarantine) {
          slot.forceQuarantine = detached !== true ? 'not-detached' : !cleaned ? 'cleanup-failed' : 'folder-not-empty';
        }
        try { slot.persist('quarantined'); } catch {}
      }
      slot.state = released ? 'released' : 'quarantined';
      slot.result = { released, cleaned, quarantined: !released };
      return { ...slot.result };
    }
  };
}
