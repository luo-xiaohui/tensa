import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { gitExec } from '../../core/worktree-manager.mjs';

const MAX_ENTRIES = 5000, TIMEOUT_MS = 4000;
const text = result => String(result?.stdout ?? result ?? '');

/** Git state of a workspace, or null when it cannot be read in time. Never follows links or writes. */
export async function snapshotWorkspace(cwd, { exec = gitExec } = {}) {
  try {
    const run = args => exec(args, { cwd, timeoutMs: TIMEOUT_MS }).then(text);
    const [root, status] = await Promise.all([run(['rev-parse', '--show-toplevel']),
      run(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', '.'])]);
    const head = await run(['rev-parse', '--verify', '-q', 'HEAD']).catch(() => '');
    const rows = status.split('\0').filter(Boolean);
    if (rows.length > MAX_ENTRIES) return null;
    const files = new Map();
    await Promise.all(rows.map(async row => {
      const path = row.slice(3);
      const info = await lstat(join(root.trim(), path)).catch(() => null);
      files.set(path, `${row.slice(0, 2)}:${info ? `${info.size}:${info.ctimeMs}` : 'gone'}`);
    }));
    return { head: head.trim(), files };
  } catch { return null; }
}

/** Paths whose state differs. This shows what changed meanwhile, not who changed it. */
export function diffWorkspace(before, after) {
  if (!before || !after) return null;
  const paths = [...new Set([...before.files.keys(), ...after.files.keys()])]
    .filter(path => before.files.get(path) !== after.files.get(path)).sort();
  const headChanged = before.head !== after.head;
  return paths.length || headChanged ? { count: paths.length, files: paths.slice(0, 20), headChanged } : null;
}
