import {homedir} from 'node:os';
import {lstatSync, realpathSync, readdirSync} from 'node:fs';
import {dirname, isAbsolute, join, resolve, sep} from 'node:path';

const SYSTEM_ROOTS = ['/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/etc', '/dev', '/opt',
  '/cores', '/private/etc', '/private/var/db', '/private/var/root', '/var/db', '/var/root'];
const HOME_SHARED = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies', 'Music', 'Public', 'Applications', 'Library'];

export const isInside = (child, parent) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

/** Static (path-only) checks. Returns null when the path is acceptable, else a short reason. */
export function pathProblem(folder, stateReal) {
  if (typeof folder !== 'string' || !isAbsolute(folder) || resolve(folder) !== folder) return 'not-normalised-absolute';
  if (/[\x00-\x1f\x7f]/.test(folder)) return 'control-chars';
  const parts = folder.split('/').filter(Boolean);
  if (parts.length < 3) return 'too-shallow';
  if (parts.some(p => p.startsWith('.'))) return 'hidden-component';
  if (SYSTEM_ROOTS.some(r => isInside(folder, r))) return 'system-path';
  const home = homedir();
  if (folder === home || HOME_SHARED.some(d => folder === join(home, d)) || isInside(folder, join(home, 'Library'))) {
    return 'shared-home-path';
  }
  if (stateReal && (isInside(folder, stateReal) || isInside(stateReal, folder))) return 'overlaps-state-dir';
  return null;
}

/**
 * Live filesystem checks: real (no symlink anywhere), dir, owned by us with full owner access,
 * not shared-writable, ancestors safe. Never throws: any fs error (EACCES, ENOENT, ... racing with
 * chmod/rmdir) just means "unusable", so no path-bearing error escapes.
 */
export function folderProblem(folder) {
  try {
    if (realpathSync.native(folder) !== folder) return 'symlink-or-alias';
    const st = lstatSync(folder);
    if (st.isSymbolicLink() || !st.isDirectory()) return 'not-directory';
    if (st.uid !== process.getuid()) return 'not-owner';
    if ((st.mode & 0o022) !== 0) return 'shared-writable';
    // We must be able to list, create and unlink: e.g. a 0300 folder cannot be checked for emptiness.
    if ((st.mode & 0o700) !== 0o700) return 'owner-access';
    for (let p = dirname(folder); ; p = dirname(p)) {
      const a = lstatSync(p);
      // A group/other-writable ancestor without the sticky bit lets someone else swap our folder out.
      if ((a.mode & 0o022) !== 0 && (a.mode & 0o1000) === 0) return 'unsafe-ancestor';
      if (p === '/') break;
    }
  } catch { return 'unavailable'; }
  return null;
}

// Validate only new registrations. An existing slot can be busy or offline
// while the user saves unrelated settings or removes it.
export function canRegisterRelay(folder) {
  try {
    return !pathProblem(folder) && !folderProblem(folder) && readdirSync(folder).length === 0;
  } catch { return false; }
}
