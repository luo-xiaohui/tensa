import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { kernelProcessInfo } from './peer-auth.mjs';

export function createServiceControl({ platform = process.platform, inspect = kernelProcessInfo,
  signal = process.kill, provider } = {}) {
  if (provider) return provider;
  function matchesOwner(owner, pid, epoch) {
    return Number.isSafeInteger(pid) && pid > 1 && owner?.standalone === true && owner.pid === pid &&
      Number.isSafeInteger(epoch) && epoch > 0 && owner.ownerEpoch === epoch &&
      Number.isSafeInteger(owner.startUs) && owner.startUs > 0 && inspect(pid)?.startUs === owner.startUs;
  }

  // Caller holds the returned exclusive lock through bootout/restart and closes it afterwards.
  async function drainOwner({ paths, owner, launchPid, timeout = 10000 }) {
    if (platform !== 'darwin') throw Object.assign(new Error('Unsupported service control.'), { code: 'unsupported-platform' });
    const { DatabaseSync } = await import('node:sqlite');
    const epoch = () => Number(readFileSync(join(paths.runtimeDir, 'owner.epoch'), 'utf8'));
    if (!lstatSync(paths.ownerLockDb).isFile() || !matchesOwner(owner, launchPid(), epoch()))
      throw Error('Cannot verify running owner lock.');
    const db = new DatabaseSync(paths.ownerLockDb);
    try {
      try {
        db.exec('BEGIN EXCLUSIVE');
        throw Error('Running owner is not holding the owner lock.');
      } catch (err) { if (err.errcode !== 5) throw err; }
      if (!matchesOwner(owner, launchPid(), epoch())) throw Error('Unexpected active owner.');
      signal(owner.pid, 'SIGINFO');
      db.exec('PRAGMA busy_timeout = 0');
      const deadline = Date.now() + Math.max(1, Math.trunc(timeout));
      for (;;) {
        try {
          db.exec('BEGIN EXCLUSIVE');
          break;
        } catch (err) {
          if (err.errcode !== 5) throw err;
          if (epoch() !== owner.ownerEpoch) {
            throw Error('Running owner changed or did not drain cleanly.');
          }
          if (Date.now() >= deadline) {
            throw Error('Running owner busy. Drain timed out. Retry when idle.');
          }
          await new Promise(resolve => setTimeout(resolve, 5));
        }
      }
      if (existsSync(paths.daemonJson) || epoch() !== owner.ownerEpoch)
        throw Error('Running owner changed or did not drain cleanly.');
      return db;
    } catch (err) {
      db.close();
      if (err.errcode === 5) throw Error('Running owner busy. Drain timed out. Retry when idle.');
      throw err;
    }
  }
  return { matchesOwner, drainOwner };
}
