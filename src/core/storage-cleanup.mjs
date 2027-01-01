import { lstatSync, readFileSync, realpathSync, readdirSync, rmSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { isMigrationBackupName, parseDailyBackupDay } from '../shared/constants.mjs';
import {
  gitExec,
  removeSingleWorktreeRegistration,
  removeWorktreeRefs,
  verifyWorktreeRegistrationForRemoval,
  worktreeRoots
} from './worktree-manager.mjs';

const TTL = 5000;
const messages = {
  E_PATH_ESCAPE: '路径不安全或目标已被替换',
  E_BACKUP_PROTECTED: '受保护的备份或非白名单条目',
  E_WORKTREE_ACTIVE: '会话正在运行或操作中',
  E_WORKTREE_ISOLATED: '槽位隔离中，请先处理对应会话',
  E_WORKTREE_DIRTY_CONFIRM_REQUIRED: '存在未合并改动，请刷新后确认放弃',
  E_WORKTREE_SCAN: '无法核实 Git 工作区，请检查后重试',
  E_CLEANUP_BUSY: '已有清理任务正在执行',
  E_STORAGE_SCAN: '盘点失败，请检查目录权限并刷新',
  E_NOT_FOUND: '目标已不存在'
};
function reject(code) {
  throw Object.assign(new Error(messages[code]), { code });
}
const validName = name => /^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && !name.includes('..');
function worktreeSelection(value) {
  const prefix = value.slice(0, value.lastIndexOf(':') + 1);
  const name = value.slice(prefix.length);
  return validName(name) && ['', 'agy:', 'alternate:'].includes(prefix) ? { prefix, name } : null;
}
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const fileBytes = path => {
  const s = stat(path);
  return s?.isFile() ? s.size : 0;
};
function rootOf(path) {
  const s = stat(path);
  if (!s) return null;
  if (!s.isDirectory()) reject('E_PATH_ESCAPE');
  return realpathSync(path);
}

// Bind a selection to an exact spelling (including on case-insensitive APFS)
// and inode. Repeat after asynchronous scans and inside the Git removal lock.
function targetAt(root, name, previous) {
  if (!root) reject('E_NOT_FOUND');
  const path = join(root, name);
  const s = stat(path);
  if (!s) reject('E_NOT_FOUND');
  if (s.isSymbolicLink() || realpathSync(path) !== path || dirname(path) !== root ||
      (previous ? previous.dev !== s.dev || previous.ino !== s.ino : !readdirSync(root).includes(name))) {
    reject('E_PATH_ESCAPE');
  }
  return { path, s };
}

// Sum regular-file lengths, like the daemon's SQLite counters. Keep disk
// traversal off the event loop and never descend through a symlink.
async function bytesOf(path) {
  let s;
  try { s = await lstat(path); } catch (err) { if (err?.code === 'ENOENT') return 0; throw err; }
  if (s.isFile()) return s.size;
  if (!s.isDirectory()) return 0;
  let entries;
  try { entries = await readdir(path, { withFileTypes: true }); } catch (err) { if (err?.code === 'ENOENT') return 0; throw err; }
  let bytes = 0;
  for (let i = 0; i < entries.length; i += 32) {
    const files = entries.slice(i, i + 32).filter(e => e.isFile());
    const stats = await Promise.all(files.map(e => lstat(join(path, e.name)).catch(err => (err?.code === 'ENOENT' ? null : Promise.reject(err)))));
    for (const f of stats) {
      if (f?.isFile()) bytes += f.size;
    }
  }
  for (const entry of entries) {
    if (entry.isDirectory()) bytes += await bytesOf(join(path, entry.name));
  }
  return bytes;
}

const installName = /^install-[A-Za-z0-9._-]+$/;
function uninstallBackups(paths) {
  const protectedNames = new Set();
  const manifest = join(paths.stateDir, 'universal-install.json');
  try {
    const { files } = JSON.parse(readFileSync(manifest, 'utf8'));
    if (!files || typeof files !== 'object') return null;
    for (const entry of Object.values(files)) {
      const original = entry?.original;
      if (!original) continue;
      // Match directory names even if the data root has a different realpath spelling.
      for (const part of resolve(original).split(sep)) {
        if (installName.test(part)) protectedNames.add(part);
      }
    }
  } catch (err) {
    // An unreadable or invalid manifest must not make restore points disposable.
    if (err.code !== 'ENOENT') return null;
  }
  return protectedNames;
}

const sidecar = /^(state-[A-Za-z0-9._-]+\.db)-(?:wal|shm)$/;
function backupKind(root, name, s) {
  if (!validName(name) || parseDailyBackupDay(name)) return null;
  if (s?.isDirectory() && installName.test(name)) return 'install_dir';
  if ((s?.isFile() || s?.isDirectory()) && isMigrationBackupName(name)) return 'migration_db';
  const main = sidecar.exec(name)?.[1];
  // A daily backup owns both companions while its main file exists. Even
  // a broken symlink at the main name prevents classifying a sidecar as orphaned.
  if (main && s?.isFile() && !stat(join(root, main))) return 'orphan_wal_shm';
  return null;
}

function companions(path, s) {
  if (!path.endsWith('.db') || !s.isFile()) return [];
  return ['-wal', '-shm'].map(suffix => path + suffix).filter(p => stat(p)?.isFile());
}

async function scanBackups(paths, totals) {
  const root = rootOf(paths.backupsDir);
  const rows = [];
  if (!root) return rows;
  const protectedNames = uninstallBackups(paths);
  for (const name of await readdir(root)) {
    const path = join(root, name);
    const s = stat(path);
    if (!s || s.isSymbolicLink()) continue;
    const daily = s.isFile() && parseDailyBackupDay(name);
    const kind = backupKind(root, name, s);
    if (!daily && !kind) continue;
    const bytes = await bytesOf(path) + companions(path, s).reduce((sum, p) => sum + fileBytes(p), 0);
    if (daily) {
      totals.dailyBackupBytes += bytes;
      totals.dailyBackupCount++;
      continue;
    }
    const key = { migration_db: 'migrationBackups', install_dir: 'installDirs', orphan_wal_shm: 'orphanWalShm' }[kind];
    totals[key + 'Bytes'] += bytes;
    totals[key + 'Count']++;
    const deletable = kind !== 'install_dir' || (protectedNames !== null && !protectedNames.has(name));
    if (deletable) {
      totals.reclaimableBackupsBytes += bytes;
      totals.reclaimableBackupsCount++;
    }
    rows.push({ id: 'bk:' + name, name, kind, bytes, mtimeMs: s.mtimeMs, deletable,
      ...(!deletable ? { blockedReason: '卸载还原所需' } : {}) });
  }
  return rows;
}

async function removeBackup(paths, name) {
  const root = rootOf(paths.backupsDir);
  if (root && stat(join(root, name))?.isSymbolicLink()) reject('E_PATH_ESCAPE');
  if (!isMigrationBackupName(name) && !installName.test(name) && !sidecar.test(name)) {
    reject('E_BACKUP_PROTECTED');
  }
  const { path, s } = targetAt(root, name);
  const kind = backupKind(root, name, s);
  if (!kind) reject('E_BACKUP_PROTECTED');
  const bytes = await bytesOf(path);
  if (rootOf(paths.backupsDir) !== root) reject('E_PATH_ESCAPE');
  targetAt(root, name, s);
  if (backupKind(root, name, s) !== kind) reject('E_BACKUP_PROTECTED');
  if (kind === 'install_dir' && uninstallBackups(paths)?.has(name) !== false) reject('E_BACKUP_PROTECTED');
  const extras = companions(path, s).map(p => targetAt(root, basename(p)));
  rmSync(path, { recursive: s.isDirectory(), force: true });
  let extraBytes = 0;
  for (const extra of extras) {
    try {
      targetAt(root, basename(extra.path), extra.s);
    } catch (err) {
      if (err?.code === 'E_NOT_FOUND') continue;
      throw err;
    }
    rmSync(extra.path, { force: true });
    extraBytes += extra.s.size;
  }
  return bytes + extraBytes;
}

function storageRoots(paths) {
  const roots = new Map();
  const data = rootOf(paths.root) || resolve(paths.root);
  for (const [key, dir] of Object.entries(worktreeRoots(paths))) {
    const root = rootOf(dir);
    if (!root || root === data || roots.has(root)) continue;
    roots.set(root, { root, dir, prefix: key === 'main' ? '' : key + ':' });
  }
  return [...roots.values()];
}

function recordsFor(records, { root, dir }) {
  const rows = new Map();
  const rawRoot = resolve(dir);
  for (const row of records) {
    if (!row.path) continue;
    const resolvedDir = dirname(resolve(row.path));
    let realDir = '';
    try { realDir = realpathSync(dirname(row.path)); } catch {}
    if (![root, rawRoot].includes(resolvedDir) && realDir !== root) continue;
    const name = basename(row.path);
    const prev = rows.get(name);
    if (prev) {
      const mergedFlags = {
        live: Boolean(prev.live || row.live),
        isolated: Boolean(prev.isolated || row.isolated)
      };
      if (prev.__conflict || (tracked(prev) && tracked(row))) {
        rows.set(name, { ...row, ...mergedFlags, __conflict: true });
      } else if (tracked(row) || (!tracked(prev) && (row.live || row.isolated))) {
        rows.set(name, { ...row, ...mergedFlags });
      } else {
        rows.set(name, { ...prev, ...mergedFlags });
      }
      continue;
    }
    rows.set(name, row);
  }
  return rows;
}

function matchWorktreePath(value, candidates) {
  if (!value || typeof value !== 'string') return false;
  if (candidates.has(value) || candidates.has(resolve(value))) return true;
  try { return candidates.has(realpathSync(value)); } catch { return false; }
}

function lockCode(o, name, row, reserved, { root, dir }) {
  const sid = row?.sid || name;
  const candidates = new Set([join(dir, name), resolve(dir, name), join(root, name)]);
  for (const id of o.isolatedSlots) {
    const isoMeta = o.isolatedSlotMeta.get(id);
    const uncMeta = o.unconfirmedRunsMeta.get(id);
    if (id === sid || isoMeta?.sessionId === sid || uncMeta?.sessionId === sid ||
        matchWorktreePath(isoMeta?.worktreePath, candidates) ||
        matchWorktreePath(uncMeta?.worktreePath, candidates) ||
        o.activeSessionRuns.get(sid) === id) {
      return 'E_WORKTREE_ISOLATED';
    }
  }
  if (row?.isolated || row?.session_status === 'cancel_unconfirmed') return 'E_WORKTREE_ISOLATED';
  if (row?.live || ['queued', 'starting', 'running', 'cancelling'].includes(row?.session_status) ||
      o.activeSessionRuns.has(sid) || o.startingSessionRuns.has(sid) ||
      (!reserved && o.worktreeOpsInFlight.has(sid)) || o.activeRuns.has(sid) ||
      [...o.activeRuns.values()].some(r => r.sessionId === sid || matchWorktreePath(r.worktreePath, candidates))) {
    return 'E_WORKTREE_ACTIVE';
  }
  return null;
}

function tracked(row) {
  return !!row?.session_id && !!row.session_status && row.session_status !== 'archived' &&
    !['cleaned', 'archived'].includes(row.status);
}

async function inspectGit(path, row) {
  const summary = { modified: 0, untracked: 0, unmergedCommits: 0 };
  const marker = stat(join(path, '.git'));
  if (marker?.isSymbolicLink()) reject('E_PATH_ESCAPE');
  if (!marker) {
    if (tracked(row)) reject('E_WORKTREE_SCAN');
    // Non-empty directories without a top-level .git (e.g. missing .git or nested repos)
    // must never be treated as clean orphans and silently removed.
    const entries = await readdir(path, { withFileTypes: true });
    if (entries.length > 0) summary.untracked = entries.length;
    return summary;
  }
  const git = async args => (await gitExec(args, { cwd: path })).stdout;
  const status = await git(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignored=matching']);
  for (const item of status.split('\0')) {
    if (item) summary[item.startsWith('??') || item.startsWith('!!') ? 'untracked' : 'modified']++;
  }
  // A clean index may still hide commits that only exist on the worktree branch.
  if (row?.base_sha) {
    const exclude = [row.base_sha];
    // Exclude commits already reachable from the source checkout as well as the baseline.
    if (row.source_cwd && stat(row.source_cwd)?.isDirectory()) {
      const source = await gitExec(['rev-parse', '--verify', 'HEAD'], { cwd: row.source_cwd }).catch(() => null);
      const sourceSha = source?.stdout?.trim();
      if (sourceSha && sourceSha !== row.base_sha) {
        const reachable = await gitExec(['cat-file', '-e', sourceSha + '^{commit}'], { cwd: path }).then(() => true, () => false);
        if (reachable) exclude.push(sourceSha);
      }
    }
    summary.unmergedCommits = Number(await git(['rev-list', '--count', 'HEAD', '--not', ...exclude]));
  } else if (marker.isDirectory()) {
    // A nested standalone repository may contain the only copy of its history.
    summary.unmergedCommits = Number(await git(['rev-list', '--count', '--all']));
  } else {
    const list = await git(['worktree', 'list', '--porcelain']);
    const firstBlock = list.split(/\r?\n\r?\n/)[0] || '';
    const main = /^HEAD ([0-9a-f]+)$/m.exec(firstBlock)?.[1];
    if (main) {
      summary.unmergedCommits = Number(await git(['rev-list', '--count', main + '..HEAD']));
    } else if (/^bare$/m.test(firstBlock)) {
      summary.unmergedCommits = Number(await git(['rev-list', '--count', 'HEAD', '--not', '--remotes']));
    } else {
      reject('E_WORKTREE_SCAN');
    }
  }
  return summary;
}

function worktreeState(row, summary) {
  if (Object.values(summary).some(Boolean)) return 'dirty';
  if (!tracked(row)) return 'orphan';
  // The session inspector labels an unarchived 'active' worktree as 待审阅.
  if (row.status === 'active' || row.status === 'pending_review' || row.session_status === 'pending_review') return 'pending_review';
  return 'clean';
}

async function scanWorktrees(o) {
  const rows = [];
  const roots = storageRoots(o.paths);
  if (!roots.length) return rows;
  const records = await o.db.call('storageWorktrees');
  for (const location of roots) await scanRoot(location, recordsFor(records, location), rows, o);
  return rows;
}

async function scanRoot(location, records, rows, o = null) {
  const { root, prefix } = location;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    const row = records.get(name);
    const path = join(root, name);
    const s = stat(path);
    if (!s?.isDirectory()) continue;
    let bytes = 0, summary = null, blockedReason = null, state = 'pending_review', reviewSnapshot = null;
    try {
      bytes = await bytesOf(path);
      if (row?.__conflict) reject('E_WORKTREE_SCAN');
      if (!tracked(row) && stat(join(path, '.git'))?.isFile()) await checkLinkedWorktree(path);
      summary = await inspectGit(path, row);
      state = worktreeState(row, summary);
      if (!validName(name)) blockedReason = messages.E_PATH_ESCAPE;
      if (!blockedReason && tracked(row) && typeof o?.worktrees?.computeSealedTree === 'function') {
        const snap = await o.worktrees.computeSealedTree(row).catch(() => null);
        if (snap?.snapshotHash && snap?.cleanupHash) {
          reviewSnapshot = { snapshotHash: snap.snapshotHash, cleanupHash: snap.cleanupHash };
        }
      }
    } catch (err) {
      if (err.code === 'E_WORKTREE_ACTIVE') state = 'active';
      blockedReason = state === 'active' ? messages.E_WORKTREE_ACTIVE : messages.E_WORKTREE_SCAN;
    }
    rows.push({ row, location, reviewSnapshot, item: {
      id: 'wt:' + prefix + encodeURIComponent(name), dirName: name, sessionId: row?.sid || null, sessionTitle: row?.title || '',
      branch: row?.branch_name || '', repoName: basename(row?.source_cwd || ''), bytes, mtimeMs: s.mtimeMs,
      kind: tracked(row) ? 'tracked' : 'orphan', state, deletable: !blockedReason, blockedReason,
      dirtySummary: state === 'dirty' || state === 'pending_review' ? summary : null,
      ...(reviewSnapshot ? { snapshotHash: reviewSnapshot.snapshotHash, cleanupHash: reviewSnapshot.cleanupHash } : {})
    } });
  }
}

async function checkLinkedWorktree(path, cwd = path) {
  // Only inspect a verified linked worktree. Never use a path provided by the UI.
  const { stdout } = await gitExec(['worktree', 'list', '--porcelain', '-z'], { cwd });
  const matched = stdout.split('\0\0').find(block => {
    if (!block.startsWith('worktree ')) return false;
    try { return realpathSync(block.split('\0', 1)[0].slice(9)) === path; } catch { return false; }
  });
  if (!matched) reject('E_WORKTREE_SCAN');
  // Orphan removal uses rmSync, so Git cannot enforce its own worktree lock.
  if (/\0locked(?: |\0|$)/.test(matched)) reject('E_WORKTREE_ACTIVE');
  return matched.split('\0').find(line => line.startsWith('branch '))?.slice(7);
}

async function resolveOrphanCommonDir(path, row, force) {
  const marker = stat(join(path, '.git'));
  const recorded = row?.repo_common_dir && row.branch_name;
  if (!marker?.isFile() && (marker || !recorded)) return null;
  // If only the checkout's .git file is missing, the registration must still
  // bind the exact directory and branch before we can remove any refs.
  if (!marker && !force) reject('E_WORKTREE_DIRTY_CONFIRM_REQUIRED');
  const cwd = marker ? path : row.repo_common_dir;
  const branch = await checkLinkedWorktree(path, cwd);
  const { stdout } = await gitExec(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd });
  const commonDir = realpathSync(stdout.trim());
  if (recorded && (commonDir !== realpathSync(row.repo_common_dir) || branch !== 'refs/heads/' + row.branch_name)) {
    reject('E_WORKTREE_SCAN');
  }
  return commonDir;
}

async function removeWorktree(o, { prefix, name }, force, expectedHashes = null) {
  const location = storageRoots(o.paths).find(r => r.prefix === prefix);
  if (!location) reject('E_NOT_FOUND');
  const { root, dir } = location;
  const { path, s } = targetAt(root, name);
  if (!s.isDirectory()) reject('E_PATH_ESCAPE');
  const row = recordsFor(await o.db.call('storageWorktrees'), location).get(name);
  if (row?.__conflict) reject('E_WORKTREE_SCAN');
  const check = (reserved = false) => {
    if (rootOf(dir) !== root) reject('E_PATH_ESCAPE');
    targetAt(root, name, s);
    const lock = lockCode(o, name, row, reserved, location);
    if (lock) reject(lock);
  };
  check();
  const bytes = await bytesOf(path);
  check();
  const verifyChanges = async () => {
    const state = worktreeState(row, await inspectGit(path, row));
    check();
    if (!force && ['dirty', 'pending_review'].includes(state)) reject('E_WORKTREE_DIRTY_CONFIRM_REQUIRED');
  };
  await verifyChanges();
  if (!tracked(row)) {
    const latest = recordsFor(await o.db.call('storageWorktrees'), location).get(name);
    if (latest?.__conflict) reject('E_WORKTREE_SCAN');
    if (latest?.sid !== row?.sid || tracked(latest)) reject('E_WORKTREE_ACTIVE');
    const lock = lockCode(o, name, latest, false, location);
    if (lock) reject(lock);
    check();
    if (!force) await verifyChanges();
    const commonDir = await resolveOrphanCommonDir(path, latest, force);
    check();
    const regOpts = {
      repoCommonDir: commonDir,
      worktreePath: path,
      branchName: latest?.branch_name || '',
      paths: o.worktrees?.paths || o.paths
    };
    if (commonDir) {
      verifyWorktreeRegistrationForRemoval(regOpts);
    }
    rmSync(path, { recursive: true, force: true });
    if (commonDir) {
      removeSingleWorktreeRegistration(regOpts);
      if (latest?.repo_common_dir && latest.branch_name) await removeWorktreeRefs(commonDir, latest.branch_name, true);
    }
    if (row?.session_id && row.status !== 'cleaned') await o.db.call('updateWorktree', { sessionId: row.sid, status: 'cleaned' });
  } else {
    // A replaced checkout must never cause the manager to delete a different branch.
    let expectedCommon;
    try { expectedCommon = realpathSync(row.repo_common_dir); } catch { reject('E_WORKTREE_SCAN'); }
    const { stdout } = await gitExec(['rev-parse', '--path-format=absolute', '--git-common-dir', '--symbolic-full-name', 'HEAD'], { cwd: path });
    const [commonDir, branch] = stdout.trim().split('\n');
    if (!commonDir || realpathSync(commonDir) !== expectedCommon ||
        branch !== 'refs/heads/' + row.branch_name) reject('E_WORKTREE_SCAN');
    check();
    if (force && (!expectedHashes?.expectedSnapshotHash || !expectedHashes?.expectedCleanupHash)) {
      reject('E_WORKTREE_DIRTY_CONFIRM_REQUIRED');
    }
    await o.cleanupWorktree({
      sessionId: row.sid,
      force,
      ...(force ? {
        expectedSnapshotHash: expectedHashes.expectedSnapshotHash,
        expectedCleanupHash: expectedHashes.expectedCleanupHash
      } : {})
    }, current => {
      check(true);
      if (current.worktree_path !== row.path || current.branch_name !== row.branch_name || current.repo_common_dir !== row.repo_common_dir) reject('E_PATH_ESCAPE');
    });
  }
  return bytes;
}

export class StorageCleanup {
  #busy = false;
  constructor(orchestrator) {
    this.o = orchestrator;
    this.cache = null;
    this.generation = 0;
  }

  get cachedTotals() {
    return this.cache?.totals;
  }

  get hasFreshSnapshot() {
    return !!this.cache && Date.now() - this.cache.scannedAt < TTL;
  }

  async inventory({ refresh = false } = {}) {
    try {
      return await this.#readInventory(refresh);
    } catch (error) {
      if (Object.hasOwn(messages, error.code)) throw error;
      reject('E_STORAGE_SCAN');
    }
  }

  async #readInventory(refresh) {
    const { o } = this;
    let snapshot = this.cache;
    if (refresh === true || !this.hasFreshSnapshot) {
      const generation = ++this.generation;
      const totals = {
        dbBytes: fileBytes(o.paths.stateDb), walBytes: fileBytes(o.paths.stateDb + '-wal'),
        dailyBackupBytes: 0, dailyBackupCount: 0, worktreesBytes: 0, worktreesCount: 0,
        migrationBackupsBytes: 0, migrationBackupsCount: 0, installDirsBytes: 0, installDirsCount: 0,
        orphanWalShmBytes: 0, orphanWalShmCount: 0, reclaimableBackupsBytes: 0, reclaimableBackupsCount: 0
      };
      const [backups, rows] = await Promise.all([scanBackups(o.paths, totals), scanWorktrees(o)]);
      totals.worktreesBytes = rows.reduce((sum, r) => sum + r.item.bytes, 0);
      totals.worktreesCount = rows.length;
      snapshot = { scannedAt: Date.now(), rows, backups, totals };
      if (generation === this.generation) this.cache = snapshot;
    }
    // Locks are never cached. The public projection excludes SQLite records and paths.
    const { scannedAt, rows, backups } = snapshot;
    const totals = { ...snapshot.totals, reclaimableWorktreesBytes: 0, reclaimableWorktreesCount: 0 };
    const worktrees = rows.map(({ item, row, location }) => {
      const code = lockCode(o, item.dirName, row, false, location);
      if (code) return { ...item, state: code === 'E_WORKTREE_ISOLATED' ? 'isolated' : 'active',
        deletable: false, blockedReason: messages[code], dirtySummary: null };
      if (item.deletable && ['clean', 'orphan'].includes(item.state)) {
        totals.reclaimableWorktreesBytes += item.bytes;
        totals.reclaimableWorktreesCount++;
      }
      return item;
    });
    return { scannedAt, totals, worktrees, backups };
  }

  cleanupWorktrees({ ids, allowDirty, items } = {}) {
    const cachedById = new Map((this.cache?.rows || []).map(r => [r.item.id, r]));
    const itemById = new Map(
      Array.isArray(items)
        ? items.filter(it => it && typeof it.id === 'string').map(it => [it.id, it])
        : []
    );
    return this.#cleanup(ids, 'wt:', 50, (target, id) => {
      const explicit = itemById.get(id);
      const cached = cachedById.get(id);
      const itemForce = explicit && typeof explicit.force === 'boolean'
        ? explicit.force
        : (allowDirty === true && (!cached || cached.item?.state !== 'clean'));
      const expectedSnapshotHash = typeof explicit?.expectedSnapshotHash === 'string' && explicit.expectedSnapshotHash
        ? explicit.expectedSnapshotHash
        : (cached?.reviewSnapshot?.snapshotHash || '');
      const expectedCleanupHash = typeof explicit?.expectedCleanupHash === 'string' && explicit.expectedCleanupHash
        ? explicit.expectedCleanupHash
        : (cached?.reviewSnapshot?.cleanupHash || '');
      return removeWorktree(this.o, target, itemForce, { expectedSnapshotHash, expectedCleanupHash });
    });
  }

  cleanupBackups({ ids } = {}) {
    return this.#cleanup(ids, 'bk:', 100, name => removeBackup(this.o.paths, name));
  }

  async #cleanup(ids, prefix, limit, remove) {
    if (this.#busy) reject('E_CLEANUP_BUSY');
    if (!Array.isArray(ids) || !ids.length || ids.length > limit) {
      throw Object.assign(new Error('每次请选择 1 至 ' + limit + ' 项'), { code: 'E_CLEANUP_LIMIT' });
    }
    this.#busy = true;
    this.generation++;
    this.cache = null;
    const deleted = [], skipped = [], failed = [];
    let freedBytesTotal = 0;
    let inventory = null;
    try {
      for (const id of new Set(ids)) {
        const key = typeof id === 'string' && id.startsWith(prefix) ? id.slice(prefix.length) : '';
        const target = prefix === 'wt:' ? worktreeSelection(key) : validName(key) && key;
        if (!target) {
          const safeId = typeof id === 'string' ? id.replace(/[^A-Za-z0-9:._-]/g, '?').slice(0, 32) : '';
          skipped.push({ id: safeId, code: 'E_PATH_ESCAPE', message: messages.E_PATH_ESCAPE });
          continue;
        }
        try {
          const freedBytes = await remove(target, id);
          deleted.push({ id, freedBytes });
          freedBytesTotal += freedBytes;
        } catch (err) {
          const code = err.code === 'session-busy' ? 'E_WORKTREE_ACTIVE'
            : ['worktree-unmerged-changes', 'worktree-ignored-files', 'snapshot-hash-mismatch', 'snapshot-hash-required', 'cleanup-hash-required'].includes(err.code)
              ? 'E_WORKTREE_DIRTY_CONFIRM_REQUIRED' : err.code;
          if (Object.hasOwn(messages, code)) skipped.push({ id, code, message: messages[code] });
          else failed.push({ id, code: typeof code === 'string' ? code : 'E_CLEANUP_FAILED', message: '清理失败，请检查权限及 Git 状态' });
        }
      }
      this.generation++;
      this.cache = null;
      try { inventory = await this.inventory({ refresh: true }); }
      catch (err) {
        this.o.logger?.warn('cleanup_inventory_refresh_failed', { code: err?.code || 'E_STORAGE_SCAN' });
      }
      return { ok: true, deleted, skipped, failed, freedBytesTotal, inventory };
    } finally {
      if (!inventory) {
        this.generation++;
        this.cache = null;
      }
      this.#busy = false;
    }
  }
}
