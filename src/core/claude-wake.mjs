import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getPluginRoot } from '../shared/constants.mjs';

// Both switches use the CLI's ownership checks, backups and restoration. Codex handles trust separately.
export const claudeWake = (action, options) => manageHook('claude', action, options);
export const codexReminder = (action, options) => manageHook('codex', action, options);

async function manageHook(host, action, { root = getPluginRoot(), run = promisify(execFile) } = {}) {
  const cli = join(root, 'bin/tensa.mjs');
  if (!existsSync(cli)) return { ok: false, code: 'not-supported' };
  try {
    const { stdout } = await run(process.execPath, [cli, 'hook', action, '--' + host, '--json'], { timeout: 20_000 });
    return { ok: true, enabled: JSON.parse(stdout)[host === 'claude' ? 'wakes' : 'enabled'] === true };
  } catch (error) {
    let code = 'hook-failed';
    try { code = JSON.parse(error.stdout || error.stderr).code || code; } catch { /* not a report */ }
    return { ok: false, code };
  }
}
