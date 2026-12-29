// Protected-path enforcement, macOS NFD+casefold containment, BigInt (dev, ino) checks,
// .git/hooks & .git/config write denial, shell-rc rw/w differentiation, and subagent scope fencing.

import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { buildProtectedPathRules } from '../shared/host-contract.mjs';
import { ToolError } from './errors.mjs';

export function pathKey(p) {
  const normalized = resolve(String(p));
  const rawParts = normalized.split('/');
  const parts = ['/'];
  for (let i = 1; i < rawParts.length; i++) {
    if (rawParts[i]) {
      parts.push(rawParts[i].normalize('NFD').toLowerCase());
    }
  }
  return parts;
}

export function pathKeyEquals(a, b) {
  const ka = pathKey(a);
  const kb = pathKey(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i]) return false;
  }
  return true;
}

export function isWithin(target, root) {
  const parts = pathKey(target);
  const prefix = pathKey(root);
  if (prefix.length > parts.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (parts[i] !== prefix[i]) return false;
  }
  return true;
}

/**
 * Resolve symlinks for the longest existing prefix of `targetPath`, then re-append
 * any non-existent tail segments (matching Python's Path.resolve()).
 */
export function resolveReal(targetPath) {
  const raw = String(targetPath);
  if (raw.includes('\0')) {
    throw new ToolError('Path must not contain NUL bytes.');
  }
  const abs = resolve(raw);
  try {
    return realpathSync(abs);
  } catch (err) {
    if (err.code === 'ELOOP') {
      throw new ToolError('Too many levels of symbolic links (ELOOP).');
    }
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      return abs;
    }
  }

  const tail = [];
  let cursor = abs;
  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      return abs;
    }
    const base = cursor.slice(parent === '/' ? 1 : parent.length + 1);
    tail.push(base);
    cursor = parent;
    try {
      const realParent = realpathSync(cursor);
      return join(realParent, ...tail.reverse());
    } catch (err) {
      if (err.code === 'ELOOP') {
        throw new ToolError('Too many levels of symbolic links (ELOOP).');
      }
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
        return abs;
      }
    }
  }
}

export function sameInode(a, b) {
  if (!a || !b) return false;
  if (BigInt(a.dev) !== BigInt(b.dev) || BigInt(a.ino) !== BigInt(b.ino)) return false;
  if (a.birthtimeNs != null && b.birthtimeNs != null) {
    return BigInt(a.birthtimeNs) === BigInt(b.birthtimeNs);
  }
  return true;
}

function safeStatBigInt(filePath) {
  try {
    return statSync(filePath, { bigint: true });
  } catch {
    return null;
  }
}

function getRunReadOnly(runCtx) {
  return Boolean(runCtx?.readOnly ?? runCtx?.read_only);
}

function getRunOutboxDir(runCtx) {
  return runCtx?.outboxDir ?? runCtx?.outbox_dir ?? null;
}

function matchesRepoWriteDeny(targetPath, repoRules) {
  const parts = pathKey(targetPath);
  for (const rule of repoRules) {
    const relParts = rule.relPath
      .split('/')
      .filter(Boolean)
      .map(s => s.normalize('NFD').toLowerCase());
    if (relParts.length === 0) continue;
    for (let i = 0; i <= parts.length - relParts.length; i++) {
      let matched = true;
      for (let j = 0; j < relParts.length; j++) {
        if (parts[i + j] !== relParts[j]) {
          matched = false;
          break;
        }
      }
      if (matched) return rule;
    }
  }
  return null;
}

export class PathGuard {
  constructor({ home, stateDir, pluginDataDir, extraProtectedFiles = [] } = {}) {
    this.home = resolve(String(home));
    this.stateDir = resolve(String(stateDir));
    this.pluginDataDir = pluginDataDir ? resolve(String(pluginDataDir)) : null;

    const allRules = buildProtectedPathRules({
      home: this.home,
      pluginDataDir: this.pluginDataDir || undefined,
      hostStateDir: this.stateDir
    });

    this.absoluteRules = allRules.filter(r => !r.relative);
    this.repoWriteRules = allRules.filter(r => r.relative);

    this.protectedInodePaths = [
      join(this.stateDir, 'token'),
      join(this.stateDir, 'admin_token'),
      ...extraProtectedFiles.map(p => resolve(String(p)))
    ];
    this._inodeCache = new Map();
    this._refreshInodes();
  }

  _refreshInodes() {
    for (const p of this.protectedInodePaths) {
      const st = safeStatBigInt(p);
      if (!st) continue;
      const entry = { dev: st.dev, ino: st.ino, birthtimeNs: st.birthtimeNs ?? null };
      const history = this._inodeCache.get(p) ?? [];
      const alreadyTracked = history.some(prev => sameInode(prev, entry));
      if (!alreadyTracked) {
        history.push(entry);
        if (history.length > 4) history.splice(0, history.length - 4);
        this._inodeCache.set(p, history);
      }
    }
  }

  checkInode(statObj) {
    if (!statObj) return;
    this._refreshInodes();
    for (const history of this._inodeCache.values()) {
      for (const protectedStat of history) {
        if (sameInode(statObj, protectedStat)) {
          throw new ToolError('Access to the protected credential file was refused.');
        }
      }
    }
  }

  isProtectedPath(originalPath, realPath, { isWrite = false, runCtx = null } = {}) {
    if (runCtx?.memoryIsolated === true) {
      for (const name of ['.gemini/memory', '.gemini/config', '.gemini/antigravity', '.claude', '.codex']) {
        const path = join(this.home, name);
        if (isWithin(originalPath, path) || isWithin(realPath, path) || isWithin(realPath, resolveReal(path))) {
          return { path, scope: 'memory' };
        }
      }
    }
    for (const rule of this.absoluteRules) {
      const denyMode = runCtx ? rule.runDeny : rule.deny;
      const blocked = isWrite
        ? (denyMode === 'w' || denyMode === 'rw')
        : (denyMode === 'rw');
      if (!blocked) continue;

      if (
        isWithin(originalPath, rule.path) ||
        isWithin(realPath, rule.path) ||
        isWithin(realPath, resolveReal(rule.path))
      ) {
        return rule;
      }
    }

    if (isWrite) {
      const repoRule =
        matchesRepoWriteDeny(originalPath, this.repoWriteRules) ||
        matchesRepoWriteDeny(realPath, this.repoWriteRules);
      if (repoRule) return repoRule;
    }

    return null;
  }

  _enforceRunFsScope(targetReal, { isWrite = false, runCtx = null, toolName = 'fs' } = {}) {
    if (!runCtx) return;

    const readOnly = getRunReadOnly(runCtx);
    const outboxDir = getRunOutboxDir(runCtx);
    const cwd = runCtx.cwd || null;

    if (isWrite && readOnly) {
      if (!outboxDir) {
        throw new ToolError(`${toolName} write is forbidden in read-only subagent mode.`);
      }
      const outboxRoot = resolveReal(outboxDir);
      if (!isWithin(targetReal, outboxRoot)) {
        throw new ToolError(
          `${toolName} write in read-only mode is restricted strictly to the assigned outbox directory.`
        );
      }
      return;
    }

    const allowedRoots = [];
    if (cwd) {
      allowedRoots.push(resolveReal(cwd));
    }
    if (outboxDir) {
      const outboxRoot = resolveReal(outboxDir);
      allowedRoots.push(outboxRoot);
      if (!isWrite) {
        // Exact read-only exception for the run's own TASK.md next to outboxDir.
        const taskMd = resolveReal(join(dirname(outboxRoot), 'TASK.md'));
        if (pathKeyEquals(targetReal, taskMd)) {
          return;
        }
      }
    }

    if (allowedRoots.length > 0 && !allowedRoots.some(root => isWithin(targetReal, root))) {
      throw new ToolError(`${toolName} path must stay inside the assigned task workspace or outbox.`);
    }

    if (isWrite) {
      const repoRule = matchesRepoWriteDeny(targetReal, this.repoWriteRules);
      if (repoRule) {
        throw new ToolError(`${toolName} write to ${repoRule.relPath} is forbidden for subagent runs.`);
      }
    }
  }

  resolvePath(rawValue, { protect = true, isWrite = false, runCtx = null, toolName = 'fs', enforceScope = true } = {}) {
    if (typeof rawValue !== 'string' || !rawValue) {
      throw new ToolError('A nonempty path is required.');
    }
    if (rawValue.includes('\0')) {
      throw new ToolError('Path must not contain NUL bytes.');
    }

    let expanded;
    if (rawValue === '~') {
      expanded = this.home;
    } else if (rawValue.startsWith('~/')) {
      expanded = join(this.home, rawValue.slice(2));
    } else {
      expanded = rawValue;
    }

    const baseDir = runCtx?.cwd ? resolve(String(runCtx.cwd)) : this.home;
    const joined = isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
    const original = normalize(joined);
    const real = resolveReal(joined);

    if (protect) {
      const blockedRule = this.isProtectedPath(original, real, { isWrite, runCtx });
      if (blockedRule) {
        if (blockedRule.scope === 'repo') {
          throw new ToolError(`${toolName} write to ${blockedRule.relPath} is forbidden.`);
        }
        throw new ToolError('Access to the protected credential path was refused.');
      }

      const info = safeStatBigInt(real);
      if (info) {
        this.checkInode(info);
      }
    }

    if (runCtx && enforceScope) {
      this._enforceRunFsScope(real, { isWrite, runCtx, toolName });
    }

    return real;
  }

  isSafeSearchFile(candidatePath, rootTarget, { runCtx = null } = {}) {
    try {
      let fullPath = String(candidatePath);
      if (!isAbsolute(fullPath)) {
        const rootInfo = statSync(rootTarget);
        const base = rootInfo.isDirectory() ? rootTarget : dirname(rootTarget);
        fullPath = join(base, fullPath);
      }
      const linfo = lstatSync(fullPath, { bigint: true });
      if (linfo.isSymbolicLink() || !linfo.isFile()) {
        return false;
      }
      const real = realpathSync(fullPath);
      if (this.isProtectedPath(normalize(fullPath), real, { isWrite: false, runCtx })) {
        return false;
      }
      this.checkInode(linfo);
      return isWithin(real, rootTarget) || pathKeyEquals(real, rootTarget);
    } catch {
      return false;
    }
  }
}
