import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ownsCliLink } from '../cli/install-layout.mjs';
import { getPluginRoot, getTensaHomeDir } from './constants.mjs';
import { shSingleQuote } from './host-contract.mjs';

function canonical(filePath) {
  try { return realpathSync(filePath); } catch { return resolve(filePath); }
}

/**
 * Return a copy-pasteable shell command for invoking the Tensa CLI.
 * Uses `~/.local/bin/tensa` when that symlink genuinely belongs to Tensa and resolves,
 * otherwise falls back to the shell-quoted absolute path of the real entry script.
 */
export function cliCommand({
  home = homedir(),
  pluginRoot = getPluginRoot(),
  tensaHome = getTensaHomeDir(home)
} = {}) {
  const cliPath = join(home, '.local', 'bin', 'tensa');
  if (ownsCliLink(cliPath, tensaHome, pluginRoot) && existsSync(cliPath)) {
    return '~/.local/bin/tensa';
  }
  const currentDir = join(tensaHome, 'current');
  const currentEntry = join(currentDir, 'bin', 'tensa.mjs');
  const entryPath = existsSync(currentEntry) && canonical(currentDir) === canonical(pluginRoot)
    ? currentEntry
    : resolve(pluginRoot, 'bin', 'tensa.mjs');
  return shSingleQuote(entryPath);
}
