import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  PLUGIN_VERSION,
  ensurePrivateDir,
  getDataPaths,
  getLegacyPluginDataDir
} from '../shared/constants.mjs';
import { LEGACY_HOST_CONNECTOR_ID } from '../shared/host-contract.mjs';

const KEY_STATE_FILES = Object.freeze([
  'state/state.db',
  'state/settings.json',
  'state/quota-state.json',
  'state/codex-account-salt',
  'state/model-windows.json'
]);

const INACTIVE_WORKTREE_STATUSES = new Set(['cleaned', 'none', '']);

function sha256File(filePath) {
  const buf = readFileSync(filePath);
  return {
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex')
  };
}

function writeJsonAtomic(filePath, data, mode = 0o600) {
  ensurePrivateDir(dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode });
    chmodSync(tmp, mode);
    renameSync(tmp, filePath);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function copyDirRecursive(srcDir, dstDir, { excludeNames = new Set() } = {}) {
  const srcStat = lstatSync(srcDir);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw Object.assign(new Error(`Unsafe source directory during migration: ${srcDir}`), {
      code: 'unsafe-migration-source'
    });
  }
  mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  chmodSync(dstDir, 0o700);
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (excludeNames.has(entry.name) || entry.name.startsWith('.tmp.')) continue;
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    const st = lstatSync(srcPath);
    if (st.isSymbolicLink()) {
      throw Object.assign(new Error(`Refusing to migrate symlink: ${srcPath}`), {
        code: 'unsafe-migration-source'
      });
    }
    if (st.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (st.isFile()) {
      copyFileSync(srcPath, dstPath);
      chmodSync(dstPath, 0o600);
    }
  }
}

function migrationTarget(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw Object.assign(new Error(`Unsafe target link during migration: ${path}`), { code: 'unsafe-migration-target' });
  }
  return stat;
}

function publishDirectory(srcDir, dstDir) {
  const dstStat = migrationTarget(dstDir);
  if (!dstStat) {
    renameSync(srcDir, dstDir);
    return;
  }
  if (!dstStat.isDirectory()) {
    throw Object.assign(new Error(`Unsafe target directory during migration: ${dstDir}`), {
      code: 'unsafe-migration-target'
    });
  }
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const from = join(srcDir, entry.name);
    const to = join(dstDir, entry.name);
    const target = migrationTarget(to);
    if (entry.isDirectory() && target?.isDirectory()) {
      publishDirectory(from, to);
      rmSync(from, { recursive: true, force: true });
    } else {
      if (target) rmSync(to, { recursive: true, force: true });
      renameSync(from, to);
    }
  }
}

function cleanupStaleStagingDirs(rootDir) {
  if (!existsSync(rootDir)) return;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.migrate-staging-')) {
      rmSync(join(rootDir, entry.name), { recursive: true, force: true });
    }
  }
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function hasValidMigrationJournal(paths, legacyDir) {
  const txPath = join(paths.root, '.migration-tx.json');
  if (!existsSync(txPath)) return false;
  try {
    const tx = JSON.parse(readFileSync(txPath, 'utf8'));
    if (!isPlainObject(tx) || tx.v !== 1 || typeof tx.legacyDataDir !== 'string' || !tx.legacyDataDir.trim()) {
      return false;
    }
    return !legacyDir || resolve(tx.legacyDataDir) === resolve(legacyDir);
  } catch {
    return false;
  }
}

// Inspect target DB on an isolated temp copy (including WAL/SHM) so dry-run never
// creates or mutates -shm on the live WAL database, and check ALL user tables.
function isTargetDbEmptyOrUninitialized(dbPath) {
  const st = lstatSync(dbPath, { throwIfNoEntry: false });
  if (!st) return true;
  if (!st.isFile()) return false;
  if (st.size === 0) return true;
  const probeDir = mkdtempSync(join(tmpdir(), 'tensa-mig-probe-'));
  let db;
  try {
    const copyPath = join(probeDir, 'state.db');
    copyFileSync(dbPath, copyPath);
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(dbPath + suffix)) copyFileSync(dbPath + suffix, copyPath + suffix);
    }
    db = new DatabaseSync(copyPath, { readOnly: true });
    const tables = db.prepare(
      "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'virtual') AND name NOT GLOB 'sqlite_*'"
    ).all();
    if (!tables.length) return true;
    for (const row of tables) {
      const escaped = String(row.name).replaceAll('"', '""');
      if (db.prepare(`SELECT 1 FROM "${escaped}" LIMIT 1`).get()) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch {}
    rmSync(probeDir, { recursive: true, force: true });
  }
}

// An interrupted publish can leave a partial (even unreadable) DB. Only a verified
// migration journal matching legacyDir authorizes replay over such a target.
function canPublishMigration(paths, legacyDir) {
  if (existsSync(paths.migrationSentinel)) return false;
  if (hasValidMigrationJournal(paths, legacyDir)) return true;
  if (!existsSync(paths.stateDb)) return true;
  return isTargetDbEmptyOrUninitialized(paths.stateDb);
}

export function finalizeLegacyMigration(pending) {
  if (!pending?.sentinelPath || !pending?.sentinel) return;
  writeJsonAtomic(pending.sentinelPath, pending.sentinel, 0o600);
  if (pending.txPath) {
    try { rmSync(pending.txPath, { force: true }); } catch {}
  }
}

export function acquireIdleOwnerLock(paths) {
  ensurePrivateDir(paths.runtimeDir);
  const stat = lstatSync(paths.ownerLockDb, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw Error('Unsafe owner.lock.db');
  const db = new DatabaseSync(paths.ownerLockDb);
  try {
    db.exec('BEGIN EXCLUSIVE');
    return db;
  } catch (cause) {
    db.close();
    throw Object.assign(Error('Cannot acquire owner.lock.db exclusive lock', { cause }), { code: 'owner-lock-unavailable' });
  }
}

export function planLegacyMigration(action, options) {
  return ['--install', '--upgrade', '--dry-run'].includes(action) && detectLegacyMigrationNeeded(options, true);
}

export function detectLegacyMigrationNeeded({
  newPaths,
  newDataDir,
  legacyDataDir,
  home = homedir()
} = {}, rejectConflict = false) {
  const paths = newPaths || getDataPaths(newDataDir, { home });
  const legacyDir = resolve(legacyDataDir || paths.legacyDataDir || getLegacyPluginDataDir(home));
  if (resolve(paths.root) === legacyDir) return false;
  if (existsSync(paths.migrationSentinel)) return false;
  const hasLegacyDb = existsSync(join(legacyDir, 'state', 'state.db'));
  if (!hasLegacyDb && !existsSync(join(legacyDir, 'state', 'settings.json'))) return false;
  if (canPublishMigration(paths, legacyDir)) return true;
  if (rejectConflict && hasLegacyDb) {
    throw Object.assign(Error('Target state.db is non-empty or unreadable. Legacy data and plist preserved.'),
      { code: 'target-already-initialized' });
  }
  return false;
}

/**
 * Inspect legacy SQLite DB (read-only) and `legacyDataDir/worktrees/` for any surviving
 * active worktrees. Never modifies `.git` or removes worktrees.
 */
export function findActiveLegacyWorktrees({ legacyDataDir = '', dbPath = '' } = {}) {
  const found = new Map();
  const add = item => {
    const key = item.path ? resolve(item.path) : `${item.source}:${item.sessionId || item.name || ''}`;
    if (!found.has(key)) {
      found.set(key, item);
    }
  };

  const resolvedDbPath = dbPath || (legacyDataDir ? join(legacyDataDir, 'state', 'state.db') : '');
  if (resolvedDbPath && existsSync(resolvedDbPath)) {
    let db = null;
    try {
      // The old service may still be writing.
      db = new DatabaseSync(resolvedDbPath, { readOnly: true, timeout: 5000 });
      const hasTable = name => Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
      );

      const worktreeStatusBySession = new Map();
      if (hasTable('worktrees')) {
        const wtCols = new Set(db.prepare('PRAGMA table_info(worktrees)').all().map(c => c.name));
        if (wtCols.has('worktree_path')) {
          const selectStatus = wtCols.has('status') ? 'status' : "'' AS status";
          const selectSession = wtCols.has('session_id') ? 'session_id' : "'' AS session_id";
          const rows = db.prepare(
            `SELECT ${selectSession}, worktree_path, ${selectStatus} FROM worktrees WHERE worktree_path IS NOT NULL AND TRIM(worktree_path) != ''`
          ).all();
          for (const row of rows) {
            const wtPath = String(row.worktree_path || '').trim();
            const status = String(row.status || '').trim().toLowerCase();
            if (row.session_id) worktreeStatusBySession.set(row.session_id, status);
            if (!INACTIVE_WORKTREE_STATUSES.has(status) || existsSync(wtPath)) {
              add({
                path: wtPath,
                source: 'db:worktrees',
                sessionId: row.session_id || '',
                status: status || 'exists'
              });
            }
          }
        }
      }

      if (hasTable('sessions')) {
        const sessCols = new Set(db.prepare('PRAGMA table_info(sessions)').all().map(c => c.name));
        if (sessCols.has('worktree_path')) {
          const hasWtStatus = sessCols.has('worktree_status');
          const sql = hasWtStatus
            ? "SELECT session_id, worktree_path, worktree_status FROM sessions WHERE worktree_path IS NOT NULL AND TRIM(worktree_path) != ''"
            : "SELECT session_id, worktree_path FROM sessions WHERE worktree_path IS NOT NULL AND TRIM(worktree_path) != ''";
          const rows = db.prepare(sql).all();
          for (const row of rows) {
            const wtPath = String(row.worktree_path || '').trim();
            const rawStatus = hasWtStatus
              ? String(row.worktree_status || '').trim().toLowerCase()
              : (worktreeStatusBySession.get(row.session_id) || '');
            const activeStatus = hasWtStatus
              ? !INACTIVE_WORKTREE_STATUSES.has(rawStatus)
              : (rawStatus ? !INACTIVE_WORKTREE_STATUSES.has(rawStatus) : false);
            if (activeStatus || existsSync(wtPath)) {
              add({
                path: wtPath,
                source: 'db:sessions',
                sessionId: row.session_id || '',
                status: rawStatus || (existsSync(wtPath) ? 'exists' : 'active')
              });
            }
          }
        }
      }
    } finally {
      try { db?.close(); } catch {}
    }
  }

  if (legacyDataDir) {
    const worktreesDir = join(legacyDataDir, 'worktrees');
    if (existsSync(worktreesDir)) {
      const wtDirStat = lstatSync(worktreesDir);
      if (wtDirStat.isDirectory() && !wtDirStat.isSymbolicLink()) {
        for (const entry of readdirSync(worktreesDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const full = join(worktreesDir, entry.name);
          const children = readdirSync(full).filter(n => n !== '.DS_Store');
          if (children.length > 0) {
            add({
              path: full,
              source: 'fs:worktrees',
              name: entry.name,
              status: 'non-empty-dir'
            });
          }
        }
      }
    }
  }

  return Array.from(found.values());
}

/**
 * Four-step idempotent, lossless migration from legacy `agy-subagents` (7.25.x) to Tensa (1.0.0).
 * Never deletes the legacy directory so rollback to 7.25.0 remains lossless.
 */
export async function migrateLegacyToTensa({
  legacyDataDir,
  newDataDir,
  canStop,
  stopLegacyService,
  home = homedir(),
  fromVersion = '7.25.0',
  deferFinalize = false
} = {}) {
  const newPaths = getDataPaths(newDataDir, { home });
  const legacyDir = resolve(legacyDataDir || newPaths.legacyDataDir || getLegacyPluginDataDir(home));

  if (resolve(newPaths.root) === legacyDir) {
    throw Object.assign(new Error('Legacy and target data directories must be distinct.'), {
      code: 'invalid-migration-target'
    });
  }

  const txPath = join(newPaths.root, '.migration-tx.json');

  // Step 1: Fast pre-checks before stopping legacy service (re-verified under exclusive locks below).
  if (existsSync(newPaths.stateDb) && !canPublishMigration(newPaths, legacyDir)) {
    throw Object.assign(
      new Error(`Target data directory already contains state.db (${newPaths.stateDb}); refusing to overwrite.`),
      { code: 'target-already-initialized' }
    );
  }
  if (existsSync(newPaths.migrationSentinel)) {
    return {
      migrated: false,
      alreadyMigrated: true,
      legacyDataDir: legacyDir,
      newDataDir: newPaths.root
    };
  }
  const hasLegacyDbPre = existsSync(join(legacyDir, 'state', 'state.db'));
  const hasLegacySettingsPre = existsSync(join(legacyDir, 'state', 'settings.json'));
  if (!hasLegacyDbPre && !hasLegacySettingsPre) {
    throw Object.assign(
      new Error(`No legacy state.db or settings.json found in ${legacyDir}.`),
      { code: 'legacy-data-missing' }
    );
  }

  if (typeof canStop === 'function') {
    const verdict = await canStop();
    const busy = verdict === false || (verdict && typeof verdict === 'object' && (
      verdict.ok === false || verdict.canStop === false || Number(verdict.heldSlots || 0) > 0
    ));
    if (busy) {
      throw Object.assign(
        new Error('Cannot migrate while active subagent runs are in progress (heldSlots > 0). Retry when idle.'),
        { code: 'migration-busy', heldSlots: Number(verdict?.heldSlots ?? 1) }
      );
    }
  }

  // Step 2: Fail closed pre-check if any surviving active worktrees exist (re-verified under lock).
  const preWorktrees = findActiveLegacyWorktrees({ legacyDataDir: legacyDir });
  if (preWorktrees.length > 0) {
    throw Object.assign(
      new Error(
        `Active legacy worktrees detected (${preWorktrees.length}). ` +
        'Please apply or clean up all worktrees before migrating to Tensa.'
      ),
      { code: 'active-worktrees-present', worktrees: preWorktrees }
    );
  }

  // Step 3: Stop legacy service (if provided) and acquire exclusive locks on legacy -> target owner.lock.db in fixed order.
  if (typeof stopLegacyService === 'function') {
    await stopLegacyService();
  }

  const acquireExclusiveLock = (lockDbPath, label) => {
    const db = new DatabaseSync(lockDbPath);
    db.exec('PRAGMA busy_timeout = 1500');
    try {
      db.exec('PRAGMA journal_mode = DELETE');
      db.exec('BEGIN EXCLUSIVE');
      return db;
    } catch (err) {
      try { db.close(); } catch {}
      const code = err?.errcode & 0xff;
      if (code === 5 || code === 6 || /busy|locked/i.test(err?.message || '')) {
        throw Object.assign(
          new Error(`${label} owner.lock.db is currently locked by another process. Stop the service and retry.`),
          { code: 'migration-busy' }
        );
      }
      throw err;
    }
  };

  const legacyRuntimeDir = join(legacyDir, 'runtime');
  ensurePrivateDir(legacyRuntimeDir);
  ensurePrivateDir(newPaths.runtimeDir);
  const legacyLockDbPath = join(legacyRuntimeDir, 'owner.lock.db');
  let legacyLockDb = null;
  let targetLockDb = null;
  let stagingDir = '';

  try {
    legacyLockDb = acquireExclusiveLock(legacyLockDbPath, 'Legacy');
    targetLockDb = acquireExclusiveLock(newPaths.ownerLockDb, 'Target');

    // Re-verify all preconditions inside the held dual locks (eliminates TOCTOU).
    if (existsSync(newPaths.stateDb) && !canPublishMigration(newPaths, legacyDir)) {
      throw Object.assign(
        new Error(`Target data directory already contains state.db (${newPaths.stateDb}); refusing to overwrite.`),
        { code: 'target-already-initialized' }
      );
    }
    if (existsSync(newPaths.migrationSentinel)) {
      return {
        migrated: false,
        alreadyMigrated: true,
        legacyDataDir: legacyDir,
        newDataDir: newPaths.root
      };
    }
    const hasLegacyDb = existsSync(join(legacyDir, 'state', 'state.db'));
    const hasLegacySettings = existsSync(join(legacyDir, 'state', 'settings.json'));
    if (!hasLegacyDb && !hasLegacySettings) {
      throw Object.assign(
        new Error(`No legacy state.db or settings.json found in ${legacyDir}.`),
        { code: 'legacy-data-missing' }
      );
    }
    const activeWorktrees = findActiveLegacyWorktrees({ legacyDataDir: legacyDir });
    if (activeWorktrees.length > 0) {
      throw Object.assign(
        new Error(
          `Active legacy worktrees detected (${activeWorktrees.length}). ` +
          'Please apply or clean up all worktrees before migrating to Tensa.'
        ),
        { code: 'active-worktrees-present', worktrees: activeWorktrees }
      );
    }

    // Step 4: Prepare private 0700 staging directory on the same volume, copy & verify.
    ensurePrivateDir(newPaths.root);
    cleanupStaleStagingDirs(newPaths.root);
    stagingDir = join(newPaths.root, `.migrate-staging-${randomUUID()}`);
    mkdirSync(stagingDir, { mode: 0o700 });
    chmodSync(stagingDir, 0o700);

    const legacyStateDir = join(legacyDir, 'state');
    if (existsSync(legacyStateDir)) {
      copyDirRecursive(legacyStateDir, join(stagingDir, 'state'), {
        excludeNames: new Set(['migration.done'])
      });
    } else {
      mkdirSync(join(stagingDir, 'state'), { recursive: true, mode: 0o700 });
    }

    for (const extraDir of ['backups', 'gemini']) {
      const srcExtra = join(legacyDir, extraDir);
      if (existsSync(srcExtra) && lstatSync(srcExtra).isDirectory()) {
        copyDirRecursive(srcExtra, join(stagingDir, extraDir));
      }
    }

    const verifiedFiles = [];
    for (const rel of KEY_STATE_FILES) {
      const srcFile = join(legacyDir, rel);
      if (!existsSync(srcFile)) continue;
      const dstFile = join(stagingDir, rel);
      if (!existsSync(dstFile)) {
        throw Object.assign(new Error(`Missing migrated file in staging: ${rel}`), {
          code: 'migration-verify-failed'
        });
      }
      const srcInfo = sha256File(srcFile);
      const dstInfo = sha256File(dstFile);
      if (srcInfo.bytes !== dstInfo.bytes || srcInfo.sha256 !== dstInfo.sha256) {
        throw Object.assign(new Error(`Checksum mismatch for migrated file: ${rel}`), {
          code: 'migration-verify-failed'
        });
      }
      verifiedFiles.push({ file: rel, bytes: dstInfo.bytes, sha256: dstInfo.sha256 });
    }

    const stagedDbPath = join(stagingDir, 'state', 'state.db');
    if (existsSync(stagedDbPath)) {
      let checkDb = null;
      try {
        checkDb = new DatabaseSync(stagedDbPath);
        const rows = checkDb.prepare('PRAGMA integrity_check').all();
        if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok') {
          throw Object.assign(
            new Error(`SQLite integrity_check failed on migrated state.db: ${JSON.stringify(rows)}`),
            { code: 'migration-integrity-failed' }
          );
        }
      } finally {
        try { checkDb?.close(); } catch {}
      }
    }

    // Step 5: Transform migrated settings.json (preserve launchGuards & policies, set legacy bridge boolean).
    const hasLegacyBridgeEndpoint = existsSync(join(legacyDir, 'runtime', 'mac-agent-bridge', 'endpoint.json'));
    const hasLegacyBridgeArmed = existsSync(join(legacyDir, 'state', 'mac-agent-host', 'bridge-armed.json'));
    let useLegacyBridgeDir = false;

    const stagedSettingsPath = join(stagingDir, 'state', 'settings.json');
    if (existsSync(stagedSettingsPath)) {
      const settings = JSON.parse(readFileSync(stagedSettingsPath, 'utf8'));
      if (isPlainObject(settings)) {
        if (!isPlainObject(settings.platforms)) settings.platforms = {};
        if (!isPlainObject(settings.platforms['gemini-desktop'])) settings.platforms['gemini-desktop'] = {};
        const gd = settings.platforms['gemini-desktop'];
        if (typeof gd.hostConnectorId !== 'string' || !gd.hostConnectorId.trim()) {
          gd.hostConnectorId = LEGACY_HOST_CONNECTOR_ID;
        }
        if (hasLegacyBridgeEndpoint || hasLegacyBridgeArmed) {
          gd.useLegacyBridgeDir = true;
          useLegacyBridgeDir = true;
        }
        writeJsonAtomic(stagedSettingsPath, settings, 0o600);
      }
    }

    // Step 6: Persist resumable migration tx, atomically publish staging contents, write migration.done, then clear tx.
    writeJsonAtomic(txPath, {
      v: 1,
      fromVersion,
      toVersion: PLUGIN_VERSION,
      startedAt: new Date().toISOString(),
      legacyDataDir: legacyDir
    }, 0o600);

    if (existsSync(stagedDbPath)) {
      migrationTarget(newPaths.stateDir);
      for (const suffix of ['-wal', '-shm']) rmSync(newPaths.stateDb + suffix, { force: true });
    }
    for (const dirName of ['state', 'backups', 'gemini']) {
      const src = join(stagingDir, dirName);
      if (existsSync(src)) {
        publishDirectory(src, join(newPaths.root, dirName));
      }
    }
    rmSync(stagingDir, { recursive: true, force: true });
    stagingDir = '';

    const migratedAt = new Date().toISOString();
    const sentinel = {
      v: 1,
      fromVersion,
      toVersion: PLUGIN_VERSION,
      migratedAt,
      legacyDataDir: legacyDir,
      useLegacyBridgeDir
    };
    const pendingFinalize = {
      sentinelPath: newPaths.migrationSentinel,
      txPath,
      sentinel
    };
    if (!deferFinalize) {
      finalizeLegacyMigration(pendingFinalize);
    }

    return {
      migrated: true,
      fromVersion,
      toVersion: PLUGIN_VERSION,
      migratedAt,
      legacyDataDir: legacyDir,
      newDataDir: newPaths.root,
      useLegacyBridgeDir,
      verifiedFiles,
      ...(deferFinalize ? { pendingFinalize } : {})
    };
  } catch (err) {
    if (stagingDir && existsSync(stagingDir)) {
      try { rmSync(stagingDir, { recursive: true, force: true }); } catch {}
    }
    throw err;
  } finally {
    for (const db of [targetLockDb, legacyLockDb]) {
      if (!db) continue;
      try { db.exec('COMMIT'); } catch {
        try { db.exec('ROLLBACK'); } catch {}
      }
      try { db.close(); } catch {}
    }
  }
}
