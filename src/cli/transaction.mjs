import { ownsCliLink } from './install-layout.mjs';
import {
  chmodSync, closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { getTensaHomeDir, ensurePrivateDir } from '../shared/constants.mjs';

export function syncDirectory(path) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function atomicJson(path, value) {
  const temp = path + '.' + randomUUID();
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(value) + '\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, path);
    syncDirectory(dirname(path));
  } finally { rmSync(temp, { force: true }); }
}

function locked() {
  return Object.assign(Error('Upgrade already in progress'), { code: 'upgrade-locked' });
}

export function acquireUpgradeLock(tensaHome = getTensaHomeDir()) {
  ensurePrivateDir(tensaHome);
  const path = join(tensaHome, 'upgrade.lock');
  const temp = path + '.' + randomUUID();
  const token = JSON.stringify({ pid: process.pid, id: randomUUID() });
  writeFileSync(temp, token, { flag: 'wx', mode: 0o600 });
  try {
    // Publish the PID and claim the name in one operation. Serialize stale
    // removal by claiming a hard link keyed to the exact dead lock inode.
    try { linkSync(temp, path); }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let claim = null;
      try {
        const stale = lstatSync(path);
        if (!stale.isFile()) throw locked();
        const owner = JSON.parse(readFileSync(path, 'utf8'));
        const pid = owner?.pid ?? owner;
        if (!Number.isSafeInteger(pid) || pid <= 0) throw locked();
        try { process.kill(pid, 0); throw locked(); }
        catch (error) { if (error.code !== 'ESRCH') throw locked(); }
        claim = path + '.reap.' + stale.ino;
        try { linkSync(path, claim); } catch { throw locked(); }
        if (lstatSync(claim).ino !== stale.ino || lstatSync(path).ino !== stale.ino) throw locked();
        unlinkSync(path);
        linkSync(temp, path);
      } catch (reapErr) {
        if (reapErr?.code === 'upgrade-locked') throw reapErr;
        throw locked();
      } finally {
        if (claim) rmSync(claim, { force: true });
      }
    }
  } finally { rmSync(temp, { force: true }); }
  let released = false;
  function release() {
    if (released) return;
    try {
      if (readFileSync(path, 'utf8') === token) unlinkSync(path);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    } finally {
      released = true;
    }
  }
  return release;
}

export function writeTransaction(tensaHome, tx) {
  atomicJson(join(tensaHome, 'transaction.json'), tx);
}

export function advanceTransaction(tensaHome, tx, phase) {
  writeTransaction(tensaHome, { ...tx, phase });
  tx.phase = phase;
}

export function commitTransaction(tensaHome, tx) {
  if (tx) advanceTransaction(tensaHome, tx, 'committed');
  rmSync(join(tensaHome, 'transaction.json'), { force: true });
  syncDirectory(tensaHome);
}

function linkTarget(path) {
  try { return readlinkSync(path); }
  catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export function replaceLink(path, dest) {
  const old = linkTarget(path); // Refuse to clobber a real plugin directory or file.
  if (old === dest) return;
  if (dest === null) unlinkSync(path);
  else {
    const temp = path + '.' + randomUUID();
    symlinkSync(dest, temp);
    try { renameSync(temp, path); } finally { rmSync(temp, { force: true }); }
  }
  syncDirectory(dirname(path));
}

export function swapVersionSymlinksAtomic({
  tensaHome = getTensaHomeDir(), targetVersionDir, version, pluginLinkPath, database, cliLink, force, replacement
}) {
  const current = resolve(tensaHome, 'current'), previous = resolve(tensaHome, 'previous');
  const target = resolve(targetVersionDir);
  if (!lstatSync(replacement || target).isDirectory()) throw Error('Invalid version directory');
  if (pluginLinkPath) {
    pluginLinkPath = resolve(pluginLinkPath);
    mkdirSync(dirname(pluginLinkPath), { recursive: true, mode: 0o700 });
  }
  const cliStat = cliLink && lstatSync(cliLink, { throwIfNoEntry: false });
  const conflict = cliStat && !ownsCliLink(cliLink, tensaHome);
  if (conflict && (!force || cliStat.isDirectory())) {
    throw Object.assign(Error('命令路径已被占用：' + cliLink), { code: 'cli-conflict' });
  }
  const tx = {
    phase: 'prepared', cliLink, oldCli: cliStat && !conflict ? linkTarget(cliLink) : null,
    cliBackup: conflict ? cliLink + '.backup-' + randomUUID() : undefined,
    versionBackup: replacement ? target + '.backup-' + randomUUID() : undefined,
    version, target, database, oldCurrent: linkTarget(current), oldPrevious: linkTarget(previous),
    pluginLinkPath, oldPlugin: pluginLinkPath ? linkTarget(pluginLinkPath) : null
  };
  writeTransaction(tensaHome, tx);
  try {
    if (replacement) {
      moveVersion(target, tx.versionBackup);
      moveVersion(replacement, target);
    }
    if (tx.oldCurrent && resolve(tensaHome, tx.oldCurrent) !== target) replaceLink(previous, tx.oldCurrent);
    replaceLink(current, target);
    if (pluginLinkPath) replaceLink(pluginLinkPath, current);
    if (cliLink) {
      mkdirSync(dirname(cliLink), { recursive: true, mode: 0o755 });
      const latest = lstatSync(cliLink, { throwIfNoEntry: false });
      if (latest?.ino !== cliStat?.ino || latest?.dev !== cliStat?.dev) throw Error('CLI changed during upgrade');
      if (conflict) {
        renameSync(cliLink, tx.cliBackup);
        syncDirectory(dirname(cliLink));
      }
      replaceLink(cliLink, join(current, 'bin/tensa.mjs'));
    }
    advanceTransaction(tensaHome, tx, 'links-swapped');
    return tx;
  } catch (err) {
    rollbackSymlinks({ tensaHome, tx });
    throw err;
  }
}

export function moveVersion(from, to) {
  try { renameSync(from, to); }
  catch (err) {
    if (err.code !== 'EACCES' || !lstatSync(from).isDirectory()) throw err;
    const mode = lstatSync(from).mode & 0o777;
    chmodSync(from, 0o755);
    try { renameSync(from, to); }
    catch (error) { chmodSync(from, mode); throw error; }
    chmodSync(to, mode);
  }
  syncDirectory(dirname(to));
}

export function rollbackSymlinks({ tensaHome = getTensaHomeDir(), tx, keepJournal = false }) {
  if (tx.versionBackup && lstatSync(tx.versionBackup, { throwIfNoEntry: false })) {
    if (lstatSync(tx.target, { throwIfNoEntry: false })) moveVersion(tx.target, tx.target + '.failed-' + randomUUID());
    moveVersion(tx.versionBackup, tx.target);
  }
  if (tx.cliLink) {
    if (tx.cliBackup) {
      if (lstatSync(tx.cliBackup, { throwIfNoEntry: false })) {
        if (lstatSync(tx.cliLink, { throwIfNoEntry: false }) && !ownsCliLink(tx.cliLink, tensaHome)) {
          throw Error('CLI changed during recovery. Backup retained at ' + tx.cliBackup);
        }
        renameSync(tx.cliBackup, tx.cliLink);
        syncDirectory(dirname(tx.cliLink));
      }
    } else if (ownsCliLink(tx.cliLink, tensaHome) || !lstatSync(tx.cliLink, { throwIfNoEntry: false })) {
      replaceLink(tx.cliLink, tx.oldCli);
    }
  }
  replaceLink(join(tensaHome, 'current'), tx.oldCurrent);
  replaceLink(join(tensaHome, 'previous'), tx.oldPrevious);
  if (tx.pluginLinkPath) replaceLink(tx.pluginLinkPath, tx.oldPlugin);
  if (!keepJournal) commitTransaction(tensaHome);
}

export function recoverPendingTransaction(tensaHome = getTensaHomeDir(), { keepJournal = false } = {}) {
  let tx;
  try { tx = JSON.parse(readFileSync(join(tensaHome, 'transaction.json'), 'utf8')); }
  catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  if (tx.phase === 'service-verified' || tx.phase === 'committed') {
    commitTransaction(tensaHome, tx);
    return tx;
  }
  rollbackSymlinks({ tensaHome, tx, keepJournal });
  return tx;
}

export function freezeVersionDir(dir) {
  const stat = lstatSync(dir);
  if (stat.isDirectory()) {
    for (const name of readdirSync(dir)) freezeVersionDir(join(dir, name));
    chmodSync(dir, 0o555);
  } else if (stat.isFile() && stat.nlink === 1) chmodSync(dir, stat.mode & 0o555);
  else throw Error('Unsafe version entry');
}

export function removeStagingDir(dir) {
  // Only directories need owner write permission for unlink. Never follow links.
  function thaw(path) {
    if (!lstatSync(path).isDirectory()) return;
    chmodSync(path, 0o700);
    for (const name of readdirSync(path)) thaw(join(path, name));
  }
  thaw(dir);
  rmSync(dir, { recursive: true });
}
