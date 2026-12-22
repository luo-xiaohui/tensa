import { createRequire } from 'node:module';
import { join } from 'node:path';
import { getPluginRoot } from '../shared/constants.mjs';

const nativeRequire = createRequire(import.meta.url);
export const HOSTSYS_METHODS = Object.freeze([
  'openDir', 'openAt', 'linkAt', 'unlinkAt', 'renameAt', 'renameAtExcl',
  'listDirAt', 'sessionMembers', 'descendantPids'
]);

export function loadHostsys() {
  if (process.platform !== 'darwin') return null;
  try {
    const addon = nativeRequire(join(getPluginRoot(), 'dist', 'peercred.node'));
    return addon.hostsysAbi === 1 && HOSTSYS_METHODS.every(name => typeof addon[name] === 'function')
      ? addon : null;
  } catch {
    return null;
  }
}
