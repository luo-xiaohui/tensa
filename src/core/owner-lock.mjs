import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Single-instance broker master lock backed by SQLite `BEGIN EXCLUSIVE` on a
 * never-unlinked lock DB (`runtime/owner.lock.db`).
 * Monotonic `ownerEpoch` is atomically persisted to `runtime/owner.epoch` while
 * holding the exclusive lock so even a SIGKILL crash can NEVER roll back or reuse an epoch.
 */
export class OwnerLock {
  constructor(lockDbPath) {
    this.lockDbPath = lockDbPath;
    this.epochFilePath = join(dirname(lockDbPath), 'owner.epoch');
    this.db = null;
    this.held = false;
    this.ownerEpoch = 0;
  }

  _bumpPersistedEpoch(db) {
    let prev = 0;
    let raw;
    try {
      raw = readFileSync(this.epochFilePath, 'utf8').trim();
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (raw !== undefined) {
      const val = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(val) || val <= 0) {
        throw Object.assign(new Error('Invalid persisted owner.epoch value.'), { code: 'owner-epoch-corrupt' });
      }
      prev = val;
    } else if (db) {
      // One-time migration from legacy Phase 1 owner_meta / owner_lock SQLite table so epoch never regresses across upgrades
      for (const tblName of ['owner_meta', 'owner_lock']) {
        const tbl = db.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?').get('table', tblName);
        if (!tbl) continue;
        const cols = db.prepare(`PRAGMA table_info(${tblName})`).all().map(c => c.name);
        const epochCol = cols.includes('owner_epoch') ? 'owner_epoch' : (cols.includes('epoch') ? 'epoch' : '');
        if (!epochCol) continue;
        const row = db.prepare(`SELECT MAX(${epochCol}) AS max_epoch FROM ${tblName}`).get();
        const legacyVal = Number(row?.max_epoch || 0);
        if (Number.isSafeInteger(legacyVal) && legacyVal > prev) prev = legacyVal;
      }
    }
    const next = prev + 1;
    if (!Number.isSafeInteger(next)) {
      throw Object.assign(new Error('The persisted owner.epoch has exhausted the safe integer range.'), { code: 'owner-epoch-overflow' });
    }
    const tmp = `${this.epochFilePath}.tmp.${process.pid}`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, `${next}\n`, 0, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.epochFilePath);
    return next;
  }

  tryAcquire() {
    if (this.held) return { acquired: true, ownerEpoch: this.ownerEpoch };
    let db = null;
    try {
      mkdirSync(dirname(this.lockDbPath), { recursive: true, mode: 0o700 });
      db = new DatabaseSync(this.lockDbPath);
      db.exec('PRAGMA busy_timeout = 0');
      db.exec('PRAGMA journal_mode = DELETE');
      db.exec('BEGIN EXCLUSIVE');
      // Keep the EXCLUSIVE transaction open for the entire lifetime of Owner ownership.
      // Any second instance attempting BEGIN EXCLUSIVE gets SQLITE_BUSY immediately.
      const nextEpoch = this._bumpPersistedEpoch(db);
      this.db = db;
      this.held = true;
      this.ownerEpoch = nextEpoch;
      return { acquired: true, ownerEpoch: nextEpoch };
    } catch (err) {
      try { db?.close(); } catch {}
      const sqliteCode = err.errcode & 0xff;
      const errorMessage = err.message || String(err);
      const contended = sqliteCode === 5 || sqliteCode === 6 || /^SQLITE_(BUSY|LOCKED)(_|$)/.test(err.code || '')
        || (err.code === 'ERR_SQLITE_ERROR' && /database(?: table| schema)? is (?:locked|busy)/i.test(errorMessage));
      const errorCode = ({
        5: 'SQLITE_BUSY', 6: 'SQLITE_LOCKED', 10: 'SQLITE_IOERR', 11: 'SQLITE_CORRUPT',
        14: 'SQLITE_CANTOPEN', 26: 'SQLITE_NOTADB'
      })[sqliteCode] || err.code || 'owner-lock-failed';
      if (!contended) console.error(`[agy-subagents] Owner lock failed (${errorCode}): ${errorMessage.split('\n')[0]}`);
      return { acquired: false, ownerEpoch: 0, contended, errorCode, errorMessage };
    }
  }

  assertHeld(epoch) {
    if (!this.held || !this.db?.isTransaction || epoch !== this.ownerEpoch) {
      throw Object.assign(new Error('Owner lock lost or epoch changed.'), { code: 'owner-lock-lost' });
    }
  }

  release() {
    if (!this.held || !this.db) return;
    try {
      this.db.exec('COMMIT');
    } catch {
      try { this.db.exec('ROLLBACK'); } catch {}
    }
    try {
      this.db.close();
    } catch {}
    this.db = null;
    this.held = false;
  }
}
