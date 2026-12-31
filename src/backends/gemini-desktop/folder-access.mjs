import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const FOLDER_ACCESS_MODES = Object.freeze(['workspace', 'home', 'off']);

const real = path => { try { return realpathSync.native(path); } catch { return resolve(path); } };
export const isInsideFolder = (path, folder) => {
  const rel = relative(folder, path);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
};

/**
 * Decides how Gemini may reach the workspace with its own file tools.
 * - `off`: only through the MCP host, images via private snapshots.
 * - `scratch`: the system temp directory, which Gemini can use without a connection.
 * - `connect`: connect the first candidate the user has already authorised.
 */
export function planFolderAccess({ cwd, settings = {}, permission, home = homedir(), tmp = '/private/tmp' }) {
  const off = reason => ({ mode: 'off', reason, candidates: [] });
  const access = settings.folderAccess ?? 'off';
  if (!FOLDER_ACCESS_MODES.includes(access) || access === 'off') return off('disabled');
  if (permission === 'read-only' && settings.folderAccessReadOnly !== true) return off('read-only');
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return off('no-workspace');
  const root = real(cwd), base = real(home);
  if (isInsideFolder(root, real(tmp)) && root !== real(tmp)) return { mode: 'scratch', reason: 'temporary', candidates: [] };
  const inHome = isInsideFolder(root, base);
  // Gemini's sandbox refuses ~/Library even when a parent folder is connected.
  if (inHome && isInsideFolder(root, join(base, 'Library'))) return off('unsupported-location');
  if (access === 'home') return inHome ? { mode: 'connect', reason: 'home', candidates: [base], suggest: [base] } : off('outside-home');
  const candidates = [];
  for (let path = root; path.split(sep).length > 2; path = dirname(path)) {
    candidates.push(path);
    if (path === base) break;
  }
  // Below home the first level covers sibling projects without opening the whole home directory.
  const parent = inHome ? candidates.at(-2) : undefined;
  const suggest = inHome ? [...new Set([parent, root])].filter(Boolean) : [];
  return candidates.length ? { mode: 'connect', reason: 'workspace', candidates, suggest } : off('unsupported-location');
}

/** Images can be opened in place only when the task may read them there. */
export function canViewInPlace(images, { cwd, folder }) {
  const root = real(cwd);
  return images.length > 0 && images.every(image => {
    if (image.hostMedia) return false;
    let path;
    try { path = realpathSync.native(join(root, image.relPath)); } catch { return false; }
    return isInsideFolder(path, root) && (!folder || isInsideFolder(path, real(folder)));
  });
}

/** Isolated runs connect no folder. Their pictures travel as private copies of just the named files. */
export function desktopRunSettings(settings, isolated) {
  return isolated === true ? { ...settings, folderAccess: 'off', folderAccessReadOnly: false,
    visionAutoConnect: false, relayFolders: [] } : settings;
}

export function assertIsolatedWorkspace(cwd, home = homedir()) {
  const blocked = () => Object.assign(new Error('Memory isolation requires a dedicated workspace outside client data directories.'),
    { code: 'cwd-blocked-by-guardrail' });
  try {
    if (!isAbsolute(cwd)) throw blocked();
    const key = p => resolve(p).normalize('NFD').toLowerCase();
    const roots = [home, realpathSync.native(home)].map(key);
    for (const path of new Set([resolve(cwd), realpathSync.native(cwd)])) {
      const dir = key(path);
      if (dir === '/' || dir === '/users' || roots.some(root => isInsideFolder(root, dir)) ||
          /\/(?:\.claude|\.codex|\.gemini)(?:\/|$)/.test(dir)) throw blocked();
      for (const name of ['.gemini', '.claude', '.codex']) {
        if (lstatSync(join(path, name), { throwIfNoEntry: false })) throw blocked();
      }
    }
  } catch { throw blocked(); }
}
