import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

const PROBE_CONCURRENCY = 8;

async function firstLine(file, info) {
  info ??= await stat(file);
  if (!info.isFile() || info.size > 8192) throw new Error('Invalid Git metadata');
  return (await readFile(file, 'utf8')).split(/[\r\n]/, 1)[0].trimEnd();
}

async function workspaceAt(cwd) {
  const path = await realpath(cwd);
  if (!(await stat(path)).isDirectory()) return null;
  const marker = join(path, '.git');
  const info = await stat(marker).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!info?.isFile()) return { path, isGit: !!info?.isDirectory() };
  const target = /^gitdir:\s*(.+)$/i.exec(await firstLine(marker, info))?.[1];
  if (!target) return null;
  const gitDir = await realpath(resolve(path, target));
  const worktrees = dirname(gitDir);
  const common = await firstLine(join(gitDir, 'commondir')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (common === null && basename(worktrees) !== 'worktrees') return { path, isGit: true };

  const backlink = resolve(gitDir, await firstLine(join(gitDir, 'gitdir')));
  if (basename(backlink) !== '.git' || await realpath(dirname(backlink)) !== path) return null;
  const commonDir = await realpath(common === null ? dirname(worktrees) : resolve(gitDir, common));
  if (basename(commonDir) !== '.git' || !(await stat(commonDir)).isDirectory()) return null;
  return { path: dirname(commonDir), isGit: true };
}

export async function collectRecentWorkspaces(candidates, { limit = 6, pluginWorktreeRoot } = {}) {
  const cap = Math.max(1, Math.min(12, Math.trunc(Number(limit)) || 6));
  const pluginRoot = pluginWorktreeRoot && await realpath(pluginWorktreeRoot).catch(() => resolve(pluginWorktreeRoot));
  const recent = [...candidates].sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0));
  const paths = [...new Set(recent.map(candidate => candidate.cwd))]
    .filter(cwd => typeof cwd === 'string' && isAbsolute(cwd));
  const seen = new Set();
  const workspaces = [];
  for (let offset = 0; offset < paths.length && workspaces.length < cap; offset += PROBE_CONCURRENCY) {
    const batch = paths.slice(offset, offset + PROBE_CONCURRENCY).filter(cwd => !seen.has(cwd));
    const results = await Promise.all(batch.map(cwd => workspaceAt(cwd).catch(() => null)));
    for (const workspace of results) {
      if (!workspace || seen.has(workspace.path)) continue;
      const { path, isGit } = workspace;
      if (path.split(sep).includes('.worktrees') || (pluginRoot && (path === pluginRoot || path.startsWith(pluginRoot + sep)))) continue;
      seen.add(path);
      workspaces.push({ path, label: basename(path) || path, isGit });
      if (workspaces.length === cap) break;
    }
  }
  const labels = workspaces.map(workspace => workspace.label);
  for (const workspace of workspaces) {
    if (labels.indexOf(workspace.label) !== labels.lastIndexOf(workspace.label)) {
      workspace.label = join(basename(dirname(workspace.path)), workspace.label);
    }
  }
  return { workspaces };
}
