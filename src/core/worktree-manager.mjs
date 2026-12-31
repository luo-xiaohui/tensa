import { deriveLocked, rollbackCreated, reconcileDerivation } from './handoff-derive.mjs';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  createReadStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { cp, lstat, open, opendir, readFile, readlink, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { getDataPaths, getTensaHomeDir, TERMINAL_RUN_STATUSES } from '../shared/constants.mjs';
import { buildSanitizedChildEnv } from '../shared/env.mjs';

// The agy sandbox also rejects a sibling whose spelling starts with the data root.
// Place new agy worktrees under Tensa's own home dir instead of creating sibling folders in ~/Library/Application Support/.
// Keep legacy sibling roots addressable so existing worktrees remain inspectable and cleanable.
export function worktreeRoots(paths) {
  const parent = dirname(paths.root);
  const inMacAppSupport = basename(parent) === 'Application Support';
  const agyRoot = inMacAppSupport ? join(getTensaHomeDir(), 'worktrees') : join(parent, 'tensa-worktrees');
  return {
    main: paths.worktreesDir,
    agy: agyRoot,
    alternate: join(parent, 'agy-subagents-worktrees')
  };
}

function canonicalizeMaybeMissing(p) {
  const abs = resolve(p);
  try { return realpathSync(abs); } catch {}
  const parts = [];
  let cur = abs;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    parts.unshift(basename(cur));
    cur = parent;
    try {
      return join(realpathSync(cur), ...parts);
    } catch {}
  }
}

function isStrictSubPath(candidate, root) {
  const rel = relative(root, candidate);
  return Boolean(rel && rel !== '.' && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel));
}

function isTensaOwnedWorktreePath(wtPath, paths = getDataPaths()) {
  const normWt = canonicalizeMaybeMissing(wtPath);
  const roots = Object.values(worktreeRoots(paths)).map(r => canonicalizeMaybeMissing(r));
  return roots.some(root => isStrictSubPath(normWt, root));
}

function readSmallNoFollowText(filePath) {
  let fd;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const st = lstatSync(filePath);
    if (!st.isFile() || st.size > 65_536) return null;
    return readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function inspectSingleWorktreeRegistration({
  repoCommonDir,
  worktreePath,
  branchName = '',
  paths = getDataPaths()
}) {
  if (!repoCommonDir || !worktreePath) {
    return { found: false, adminDir: '', locked: false, branchMatches: true, tensaOwned: false, headContent: '' };
  }
  let realCommonDir;
  try {
    realCommonDir = realpathSync(resolve(repoCommonDir));
  } catch {
    return { found: false, adminDir: '', locked: false, branchMatches: true, tensaOwned: false, headContent: '' };
  }
  const worktreesAdminRoot = join(realCommonDir, 'worktrees');
  const rootSt = lstatSync(worktreesAdminRoot, { throwIfNoEntry: false });
  if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    return { found: false, adminDir: '', locked: false, branchMatches: true, tensaOwned: false, headContent: '' };
  }
  const normWt = canonicalizeMaybeMissing(worktreePath);
  const tensaOwned = isTensaOwnedWorktreePath(normWt, paths)
    && (!branchName || branchName.startsWith('agysub/') || branchName.startsWith('tensa/'));
  const entries = readdirSync(worktreesAdminRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const adminDir = join(worktreesAdminRoot, entry.name);
    const gitdirRaw = readSmallNoFollowText(join(adminDir, 'gitdir'));
    if (!gitdirRaw) continue;
    const gitdirTarget = gitdirRaw.trim();
    if (!gitdirTarget) continue;
    const registeredWtPath = canonicalizeMaybeMissing(dirname(resolve(adminDir, gitdirTarget)));
    if (registeredWtPath !== normWt) continue;

    const locked = Boolean(lstatSync(join(adminDir, 'locked'), { throwIfNoEntry: false }));
    const headRaw = readSmallNoFollowText(join(adminDir, 'HEAD'));
    const headContent = headRaw ? headRaw.trim() : '';
    let branchMatches = true;
    if (branchName) {
      if (headContent.startsWith('ref: ')) {
        branchMatches = headContent === `ref: refs/heads/${branchName}`;
      }
    }
    return { found: true, adminDir, locked, branchMatches, tensaOwned, headContent };
  }
  return { found: false, adminDir: '', locked: false, branchMatches: true, tensaOwned, headContent: '' };
}

export function verifyWorktreeRegistrationForRemoval(opts) {
  const info = inspectSingleWorktreeRegistration(opts);
  if (!info.found) return info;
  if (info.locked) {
    throw Object.assign(
      new Error(`Worktree "${opts.worktreePath}" registration is locked in Git. Unlock before removing.`),
      { code: 'worktree-still-registered', reason: 'locked' }
    );
  }
  if (!info.branchMatches) {
    throw Object.assign(
      new Error(`Worktree "${opts.worktreePath}" registration points to a different branch (${info.headContent || 'unknown'}).`),
      { code: 'worktree-still-registered', reason: 'branch-mismatch' }
    );
  }
  if (!info.tensaOwned) {
    throw Object.assign(
      new Error(`Worktree "${opts.worktreePath}" is not a verified Tensa-managed worktree registration.`),
      { code: 'worktree-still-registered', reason: 'not-tensa-owned' }
    );
  }
  return info;
}

export function removeSingleWorktreeRegistration(opts) {
  const info = verifyWorktreeRegistrationForRemoval(opts);
  if (!info.found) return { removed: false, alreadyGone: true };
  if (lstatSync(opts.worktreePath, { throwIfNoEntry: false })) {
    throw Object.assign(
      new Error(`Refusing to remove Git registration while worktree directory "${opts.worktreePath}" still exists.`),
      { code: 'worktree-still-registered', reason: 'dir-exists' }
    );
  }
  rmSync(info.adminDir, { recursive: true, force: true });
  return { removed: true, alreadyGone: false, adminDir: info.adminDir };
}

const CLEANUP_HASH_VERSION = 'cleanup-v2';
const CLEANUP_HASH_CONCURRENCY = 8;

async function hashIgnoredEntry(realWtRoot, relPath) {
  if (typeof relPath !== 'string' || !relPath || isAbsolute(relPath) || relPath.includes('\0')) {
    throw new Error(`Invalid ignored path: ${JSON.stringify(relPath)}`);
  }
  const normalizedParts = relPath.split(/[/\\]+/);
  if (normalizedParts.some(part => part === '..')) {
    throw new Error(`Ignored path escapes worktree root: ${relPath}`);
  }
  const fullPath = resolve(realWtRoot, relPath);
  if (!isStrictSubPath(fullPath, realWtRoot)) {
    throw new Error(`Ignored path escapes worktree root: ${relPath}`);
  }
  const parentReal = realpathSync(dirname(fullPath));
  if (parentReal !== realWtRoot && !isStrictSubPath(parentReal, realWtRoot)) {
    throw new Error(`Ignored path parent escapes worktree root: ${relPath}`);
  }
  const st = await lstat(fullPath);
  if (st.isSymbolicLink()) {
    const target = await readlink(fullPath);
    const contentSha256 = createHash('sha256').update(target, 'utf8').digest('hex');
    const after = await lstat(fullPath);
    if (!after.isSymbolicLink() || after.dev !== st.dev || after.ino !== st.ino ||
        after.size !== st.size || after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs || after.mode !== st.mode) {
      throw new Error(`Ignored symlink changed during scan: ${relPath}`);
    }
    return [relPath, 'symlink', st.mode & 0o7777, st.size, contentSha256];
  }
  if (st.isFile()) {
    const fh = await open(fullPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      const before = await fh.stat();
      if (!before.isFile() || before.dev !== st.dev || before.ino !== st.ino) {
        throw new Error(`Ignored file identity changed before read: ${relPath}`);
      }
      const hash = createHash('sha256');
      const buf = Buffer.allocUnsafe(65_536);
      let offset = 0;
      while (true) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
        if (!bytesRead) break;
        hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
        offset += bytesRead;
      }
      const afterFd = await fh.stat();
      const afterPath = await lstat(fullPath);
      if (afterFd.dev !== before.dev || afterFd.ino !== before.ino || afterFd.size !== before.size ||
          afterFd.mtimeMs !== before.mtimeMs || afterFd.ctimeMs !== before.ctimeMs ||
          !afterPath.isFile() || afterPath.dev !== before.dev || afterPath.ino !== before.ino ||
          afterPath.size !== before.size || afterPath.mtimeMs !== before.mtimeMs || afterPath.ctimeMs !== before.ctimeMs) {
        throw new Error(`Ignored file mutated during scan: ${relPath}`);
      }
      return [relPath, 'file', before.mode & 0o7777, before.size, hash.digest('hex')];
    } finally {
      await fh.close();
    }
  }
  throw new Error(`Unsupported special ignored file: ${relPath}`);
}

async function hashAllIgnoredEntries(realWtRoot, relPaths) {
  const sorted = [...relPaths].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  const records = new Array(sorted.length);
  let nextIdx = 0;
  const workerCount = Math.min(CLEANUP_HASH_CONCURRENCY, sorted.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= sorted.length) return;
      records[idx] = await hashIgnoredEntry(realWtRoot, sorted[idx]);
    }
  });
  await Promise.all(workers);
  return records;
}

const SAFE_GIT_FLAGS = [
  '-c', 'core.fsmonitor=',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.autocrlf=false',
  '-c', 'core.quotePath=false',
  '-c', 'core.attributesfile=/dev/null',
  '-c', 'filter.lfs.smudge=',
  '-c', 'filter.lfs.clean=',
  '-c', 'filter.lfs.process=',
  // `git lfs install` sets required=true, which makes Git abort when the filters above are disabled.
  '-c', 'filter.lfs.required=false',
  '-c', 'diff.noprefix=false'
];
const WORKTREE_OP_LIMIT = 128;
const WORKTREE_OP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DEPENDENCY_COPY_LIMIT = 32;
const DEPENDENCY_MANIFEST_MAX_FILES = 500_000;
const DEPENDENCY_MANIFEST_MAX_BYTES = 64 * 1024 * 1024;
const PATH_BATCH_SIZE = 128;
const IGNORED_PREVIEW_LIMIT = 64;

function buildCleanGitEnv(env = {}) {
  const cleanEnv = buildSanitizedChildEnv({ GIT_OPTIONAL_LOCKS: '0' });
  for (const k of Object.keys(cleanEnv)) {
    if (k === 'GIT_DIR' || k === 'GIT_WORK_TREE' || k === 'GIT_INDEX_FILE' || k === 'GIT_COMMON_DIR'
        || k === 'GIT_CONFIG_PARAMETERS' || k === 'GIT_CONFIG_COUNT' || k === 'GIT_CONFIG_GLOBAL'
        || k === 'GIT_CONFIG_SYSTEM' || k === 'GIT_EXEC_PATH' || k === 'GIT_SSH_COMMAND'
        || k === 'GIT_EXTERNAL_DIFF' || k.startsWith('GIT_CONFIG_KEY_') || k.startsWith('GIT_CONFIG_VALUE_')) {
      delete cleanEnv[k];
    }
  }
  return { ...cleanEnv, ...env };
}

export function gitExec(args, { cwd, env = {}, timeoutMs = 20_000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolveGit, rejectGit) => {
    execFile(
      'git',
      [...SAFE_GIT_FLAGS, ...args],
      {
        cwd,
        env: buildCleanGitEnv(env),
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer
      },
      (err, stdout, stderr) => {
        if (err) {
          const wrapped = new Error(`git ${args[0]} failed: ${(stderr || err.message || '').trim()}`);
          wrapped.code = err.code;
          wrapped.stderr = stderr || '';
          wrapped.stdout = stdout || '';
          rejectGit(wrapped);
        } else {
          resolveGit({ stdout: stdout || '', stderr: stderr || '' });
        }
      }
    );
  });
}

// A partially completed cleanup may already have removed the branch or either pin.
/** With `keepUnmerged`, a branch that holds commits nobody merged stays, and its name is returned. */
export async function removeWorktreeRefs(cwd, branchName, force, { keepUnmerged = false } = {}) {
  // `agysub/` branches and refs were created before 1.0.1 and stay cleanable.
  const [, prefix, shortId] = /^(tensa|agysub)\/([A-Za-z0-9._-]+)$/.exec(branchName) || [];
  if (!shortId) return;
  const branchExists = await gitExec(['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], { cwd })
    .then(() => true, err => {
      if (err.code === 1) return false;
      throw err;
    });
  let kept = '';
  if (branchExists) {
    try { await gitExec(['branch', force ? '-D' : '-d', '--', branchName], { cwd, env: { LC_ALL: 'C' } }); }
    catch (err) {
      if (force || !keepUnmerged || !/not fully merged/i.test(String(err?.stderr || err?.message))) throw err;
      kept = branchName;
    }
  }
  for (const kind of ['sealed', 'init']) {
    await gitExec(['update-ref', '-d', `refs/${prefix}-${kind}/${shortId}`], { cwd });
  }
  return kept;
}

async function* gitPathBatches(args, { cwd, env = {} } = {}) {
  const child = spawn('git', [...SAFE_GIT_FLAGS, ...args], {
    cwd, env: buildCleanGitEnv(env), stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  let spawnError;
  let timedOut = false;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk.slice(0, 8192 - stderr.length); });
  child.on('error', err => { spawnError = err; });
  const closed = new Promise(resolveExit => child.once('close', (code, signal) => resolveExit({ code, signal })));
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, 120_000);
  let tail = '';
  let batch = [];
  try {
    for await (const chunk of child.stdout.setEncoding('utf8')) {
      const data = tail + chunk;
      let start = 0;
      for (let end; (end = data.indexOf('\0', start)) !== -1; start = end + 1) {
        if (end === start) continue;
        batch.push(data.slice(start, end));
        if (batch.length === PATH_BATCH_SIZE) {
          yield batch;
          batch = [];
        }
      }
      tail = data.slice(start);
    }
    const { code, signal } = await closed;
    if (spawnError) throw spawnError;
    if (code !== 0 || timedOut || tail) {
      const detail = timedOut ? 'timed out' : (stderr.trim() || signal || (tail ? 'incomplete NUL record' : `exit ${code}`));
      throw new Error(`git ${args[0]} failed: ${detail}`);
    }
    if (batch.length) yield batch;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}

function gitExecBuffer(args, { cwd, env = {}, timeoutMs = 30_000, maxBuffer = 32 * 1024 * 1024 } = {}) {
  return new Promise((resolveGit, rejectGit) => {
    execFile(
      'git',
      [...SAFE_GIT_FLAGS, ...args],
      {
        cwd,
        env: buildCleanGitEnv(env),
        encoding: 'buffer',
        timeout: timeoutMs,
        maxBuffer
      },
      (err, stdout, stderr) => {
        const stderrText = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr || '');
        if (err) {
          const wrapped = new Error(`git ${args[0]} failed: ${(stderrText || err.message || '').trim()}`);
          wrapped.code = err.code;
          wrapped.stderr = stderrText;
          rejectGit(wrapped);
        } else {
          resolveGit({ stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || ''), stderr: stderrText });
        }
      }
    );
  });
}

async function lfsTrackedPaths(cwd, paths) {
  const tracked = [];
  for (let i = 0; i < paths.length; i += PATH_BATCH_SIZE) {
    const { stdout } = await gitExec(['check-attr', '-z', 'filter', '--', ...paths.slice(i, i + PATH_BATCH_SIZE)], { cwd });
    const fields = stdout.split('\0');
    for (let j = 0; j + 2 < fields.length; j += 3) if (fields[j + 2] === 'lfs') tracked.push(fields[j]);
  }
  return tracked;
}

// With LFS filters disabled, Git compares smudged files with their pointers. Hash the content so an
// untouched LFS file is not reported as a local change.
async function untouchedLfsPaths(cwd, paths) {
  const clean = new Set();
  for (const path of await lfsTrackedPaths(cwd, paths)) {
    try {
      const { stdout } = await gitExec(['cat-file', 'blob', `:${path}`], { cwd, maxBuffer: 4096 });
      const oid = /^oid sha256:([0-9a-f]{64})$/m.exec(stdout)?.[1];
      const size = /^size (\d+)$/m.exec(stdout)?.[1];
      const full = join(cwd, path);
      const stat = lstatSync(full);
      if (!oid || !stat.isFile() || stat.size !== Number(size)) continue;
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(full)) hash.update(chunk);
      if (hash.digest('hex') === oid) clean.add(path);
    } catch { /* Keep reporting the file as changed. */ }
  }
  return clean;
}

async function assertNoLfsPaths(cwd, paths) {
  const [first] = await lfsTrackedPaths(cwd, paths);
  if (!first) return;
  throw Object.assign(new Error(
    `Git LFS file "${first}" was changed. Worktree isolation runs without LFS filters, so it cannot carry LFS content. ` +
    'Commit or copy that file yourself, then retry without it.'
  ), { code: 'unsupported-lfs-change' });
}

async function sourceCommitEnv(cwd) {
  async function config(key, fallback) {
    try {
      const { stdout } = await gitExec(['config', '--get', key], { cwd });
      return stdout.trim() || fallback;
    } catch (err) {
      if (err.code === 1 && !err.stderr.trim()) return fallback;
      throw err;
    }
  }
  const [name, email] = await Promise.all([
    config('user.name', 'Tensa'),
    config('user.email', 'tensa@local')
  ]);
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

async function sealCommit(snap, message, cwd, env) {
  const { stdout } = await gitExec(['commit-tree', snap.treeHash, '-p', snap.baseSha, '-m', message], { cwd, env });
  return stdout.trim();
}

function uncheckedPreflight(reason) {
  return { checked: false, clean: null, conflictFiles: [], reason };
}

async function mergeTreePreflight(cwd, targetHead, commitSha) {
  try {
    await gitExec(['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', targetHead, commitSha], {
      cwd, env: { LC_ALL: 'C' }
    });
    return { checked: true, clean: true, conflictFiles: [] };
  } catch (err) {
    if (/^error: (?:unknown|unrecognized|unsupported) (?:option|switch).*\b(?:write-tree|no-messages|name-only|z)\b/im.test(err.stderr || '')) {
      return uncheckedPreflight('unsupported-merge-tree-option');
    }
    const [tree, ...paths] = (err.stdout || '').split('\0');
    if (err.code === 1 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree)) {
      return { checked: true, clean: false, conflictFiles: [...new Set(paths.filter(Boolean))] };
    }
    throw Object.assign(new Error(err.message, { cause: err }), { code: 'merge-tree-preflight-failed' });
  }
}

function isWithinOrEqualRoot(target, root) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function assertWorktreeCwdBoundary(worktreePath, effectiveCwd) {
  const resolvedWt = resolve(worktreePath);
  const realWt = realpathSync(resolvedWt);
  const target = resolve(effectiveCwd);
  let rel = relative(resolvedWt, target);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    const relReal = relative(realWt, target);
    if (relReal.startsWith('..') || isAbsolute(relReal)) {
      const err = new Error(`effectiveCwd "${effectiveCwd}" escapes worktree "${worktreePath}".`);
      err.code = 'unsafe-worktree-symlink';
      throw err;
    }
    rel = relReal;
  }
  if (rel) {
    assertNoSymlinkPathComponent(realWt, rel.replace(/\\/g, '/'));
  }
  const realEff = realpathSync(target);
  if (!isWithinOrEqualRoot(realEff, realWt)) {
    const err = new Error(`Resolved effectiveCwd "${realEff}" escapes worktree root "${realWt}".`);
    err.code = 'unsafe-worktree-symlink';
    throw err;
  }
  return realEff;
}

function isWithinRoot(target, root) {
  const rel = relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

async function matchesSnapshotFile(repoRoot, baseRef, path) {
  const tree = await gitExec(['--literal-pathspecs', 'ls-tree', baseRef, '--', path], { cwd: repoRoot });
  const [mode, type, oid] = tree.stdout.split(/[ \t]/);
  let stat;
  try {
    assertNoSymlinkPathComponent(repoRoot, path);
    stat = lstatSync(join(repoRoot, path));
  } catch (err) {
    return err?.code === 'ENOENT' && !mode;
  }
  if (!stat.isFile() || type !== 'blob' || mode !== (stat.mode & 0o100 ? '100755' : '100644')) return false;
  const blob = await gitExec(['hash-object', '--no-filters', '--', path], { cwd: repoRoot }).catch(() => null);
  return blob?.stdout.trim() === oid;
}

/**
 * Verify NO path component between root and relPath is a symlink (including dangling symlinks!).
 */
function assertNoSymlinkPathComponent(rootDir, relPath) {
  const segs = relPath.split('/').filter(Boolean);
  let cur = rootDir;
  for (const seg of segs) {
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      throw err;
    }
    if (st.isSymbolicLink()) {
      const err = new Error(`Refusing symlink path component inside worktree copy: ${relPath}`);
      err.code = 'unsafe-worktree-symlink';
      throw err;
    }
  }
}

function isGitMetadata(name) {
  return name.toLowerCase() === '.git';
}

function dependencyPath(raw) {
  const path = typeof raw === 'string' ? raw.trim().replace(/\\/g, '/') : '';
  const parts = path.split('/');
  if (!path || path.includes('\0') || isAbsolute(path) || win32.isAbsolute(path) || /^[a-z]:/i.test(path)
      || parts.some(part => part === '..' || isGitMetadata(part))) {
    throw Object.assign(new Error('Expected a relative dependency path outside Git metadata.'), {
      code: 'invalid-copy-dependency'
    });
  }
  return parts.filter(part => part && part !== '.').join('/');
}

async function* dependencyFiles(root, dir = '') {
  const entries = await opendir(join(root, dir), { bufferSize: PATH_BATCH_SIZE });
  for await (const entry of entries) {
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    if (isGitMetadata(entry.name) || !(entry.isDirectory() || entry.isFile() || entry.isSymbolicLink())) {
      throw Object.assign(new Error(`Unsupported entry in dependency directory: ${path}`), {
        code: 'invalid-copy-dependency'
      });
    }
    if (entry.isDirectory()) {
      yield* dependencyFiles(root, path);
    } else {
      yield path;
    }
  }
}

async function dependencyContentHash(root, paths) {
  const entries = await hashAllIgnoredEntries(realpathSync(root), paths);
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

async function dependencySignature(path) {
  const st = await lstat(path, { bigint: true });
  // Copy-on-write saves content I/O. Inode and nanosecond ctime detect replacements or edits
  // even if a tool restores the file's size and mtime.
  return [st.dev, st.ino, st.ctimeNs].join(':');
}

function assertDependencyManifestCapacity(count, bytes) {
  if (count > DEPENDENCY_MANIFEST_MAX_FILES || bytes > DEPENDENCY_MANIFEST_MAX_BYTES) {
    throw Object.assign(new Error('Dependency copy exceeds the Worktree manifest limit.'), {
      code: 'dependency-manifest-limit'
    });
  }
}

async function collectDependencySignatures(root, relativeRoot, isDirectory, manifest) {
  const files = new Map();
  let bytes = Buffer.byteLength(JSON.stringify(relativeRoot)) + 1;
  assertDependencyManifestCapacity(manifest.files.size, manifest.bytes + bytes);
  const collectBatch = async batch => {
    const entries = await Promise.all(batch.map(async leaf => {
      const key = (leaf ? join(relativeRoot, leaf) : relativeRoot).normalize('NFC');
      return [key, await dependencySignature(leaf ? join(root, leaf) : root)];
    }));
    for (const entry of entries) {
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      assertDependencyManifestCapacity(manifest.files.size + files.size + 1, manifest.bytes + bytes);
      files.set(...entry);
    }
  };
  let batch = [];
  for await (const leaf of isDirectory ? dependencyFiles(root) : ['']) {
    batch.push(leaf);
    if (batch.length === PATH_BATCH_SIZE) {
      await collectBatch(batch);
      batch = [];
    }
  }
  if (batch.length) await collectBatch(batch);
  if (!manifest.files.size) manifest.files = files;
  else for (const [key, signature] of files) manifest.files.set(key, signature);
  manifest.bytes += bytes;
}

async function changedDependencyPaths(paths, root, signatures) {
  if (!signatures.size) return paths;
  const changed = await Promise.all(paths.map(async path => {
    const signature = signatures.get(path.normalize('NFC'));
    if (signature === undefined) return true;
    try {
      return signature !== await dependencySignature(join(root, path));
    } catch {
      return true;
    }
  }));
  return paths.filter((_path, i) => changed[i]);
}

// Derivation also covers ignored and deleted dependencies. Walk only the roots
// recorded at copy time, never arbitrary paths supplied by manifest file keys.
async function dependencyDrift(root, { roots, signatures }) {
  const remaining = new Set(signatures.keys());
  const changed = [];
  let batch = [];
  const flush = async () => {
    changed.push(...await changedDependencyPaths(batch, root, signatures));
    batch = [];
  };
  for (const path of roots) {
    assertNoSymlinkPathComponent(root, path);
    const full = join(root, path);
    const stat = await lstat(full).catch(err => {
      if (err.code !== 'ENOENT') throw err;
    });
    if (!stat) { changed.push(path); continue; }
    for await (const leaf of stat.isDirectory() ? dependencyFiles(full) : ['']) {
      const key = join(path, leaf);
      remaining.delete(key.normalize('NFC'));
      batch.push(key);
      if (batch.length === PATH_BATCH_SIZE) await flush();
    }
  }
  if (batch.length) await flush();
  return changed.concat([...remaining]);
}

async function stageWithDependencies(cwd, env, signatures, pathspec) {
  // Spool changed paths for Git without retaining the untracked listing in memory.
  let hasCopiedUntrackedFiles = false;
  let output;
  try {
    for await (const paths of gitPathBatches(['ls-files', '--others', '--exclude-standard', '-z'], { cwd, env })) {
      const changed = await changedDependencyPaths(paths, cwd, signatures);
      hasCopiedUntrackedFiles ||= changed.length < paths.length;
      if (changed.length) {
        output ||= await open(pathspec, 'wx', 0o600);
        await output.writeFile(changed.join('\0') + '\0');
      }
    }
  } catch (cause) {
    throw Object.assign(new Error(`Unable to scan untracked Worktree files: ${cause.message}`, { cause }), {
      code: 'worktree-untracked-scan-failed'
    });
  } finally {
    await output?.close();
  }
  await gitExec(['add', '-u'], { cwd, env });
  if (output) {
    await gitExec(['--literal-pathspecs', 'add', `--pathspec-from-file=${pathspec}`, '--pathspec-file-nul'], { cwd, env });
  }
  return hasCopiedUntrackedFiles;
}

function copyMacDirectory(flag, src, dst) {
  return new Promise((resolveCopy, rejectCopy) => {
    execFile('/bin/cp', [flag, src, dst], { timeout: 120_000 }, (err, _stdout, stderr) => {
      if (err) rejectCopy(Object.assign(err, { stderr }));
      else resolveCopy();
    });
  });
}

async function copyDependencyDirectory(src, dst) {
  if (process.platform !== 'darwin') {
    await cp(src, dst, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
    return 'recursive';
  }
  try {
    await copyMacDirectory('-cR', src, dst);
    return 'clone-requested';
  } catch (err) {
    if (err.killed || !(['ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(err.code)
      || /\bclone(?:file)?\b|not supported|cross.device/i.test(err.stderr || ''))) throw err;
    await rm(dst, { recursive: true, force: true });
    await copyMacDirectory('-R', src, dst);
    return 'recursive-fallback';
  }
}

function writePrivateFileAtomic(path, data) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${randomBytes(8).toString('hex')}`;
  try {
    writeFileSync(tmp, data, { flag: 'wx', mode: 0o600, flush: true });
    renameSync(tmp, path);
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
  // Persist the rename where directory fsync is supported.
  try {
    const fd = openSync(dir, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch {}
}

// --numstat -z uses an empty path followed by two NUL-delimited paths for renames.
// Keep tabs/newlines in names and count binary files without inventing line counts.
function attachLineCounts(files, raw) {
  const byPath = new Map(files.map(file => [file.path, file]));
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length && tokens[i]; i++) {
    const [, added, removed, name] = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(tokens[i]);
    const path = name || tokens[i += 2];
    const file = byPath.get(path);
    if (file) {
      file.additions = Number(added) || 0;
      file.deletions = Number(removed) || 0;
    }
  }
}

function parseNameStatusZ(raw) {
  const tokens = String(raw || '').split('\0');
  const files = [];
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    if (!status) continue;
    const code = status[0];
    if ((code === 'R' || code === 'C') && i + 2 < tokens.length) {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      files.push({ status, path: newPath, oldPath });
      i += 2;
    } else if (i + 1 < tokens.length) {
      files.push({ status, path: tokens[i + 1] });
      i += 1;
    }
  }
  return files;
}

function collectTouchedPaths(files) {
  const out = [];
  const seen = new Set();
  for (const f of files || []) {
    if (f.path && !seen.has(f.path)) { seen.add(f.path); out.push(f.path); }
    if (f.oldPath && !seen.has(f.oldPath)) { seen.add(f.oldPath); out.push(f.oldPath); }
  }
  return out;
}

// Git write-tree refreshes cache-tree extensions even with optional locks disabled.
function readStableIndex(path) {
  if (existsSync(path + '.lock')) throw new Error('Git index is busy');
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!st) return { identity: 'missing' };
  if (!st.isFile()) throw new Error('Invalid Git index');
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const data = readFileSync(fd);
    return { data, identity: [st.dev, st.ino, st.ctimeNs, createHash('sha256').update(data).digest('hex')].join(':') };
  } finally { closeSync(fd); }
}

export class WorktreeManager {
  constructor(paths = getDataPaths()) {
    this.paths = paths;
    this.repoLocks = new Map();
    this.diffCache = new Map(); // Worktree path and snapshot hash -> sealed diff and review (LRU max 12)
  }

  _worktreeOpsPath(sessionId) {
    const key = createHash('sha256').update(sessionId).digest('hex');
    return join(this.paths.runtimeDir, 'worktree-ops', `${key}.jsonl`);
  }

  readWorktreeOps(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return [];
    try {
      const path = this._worktreeOpsPath(sessionId);
      assertNoSymlinkPathComponent(this.paths.runtimeDir, `worktree-ops/${basename(path)}`);
      if (!lstatSync(path).isFile()) return [];
      return readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    } catch {
      return [];
    }
  }

  _writeWorktreeOp(op, phase, record, detail) {
    try {
      const worktreePath = record.worktree_path || record.worktreePath || '';
      const sessionId = record.session_id || record.sessionId || basename(worktreePath);
      if (!sessionId) return;
      const branchName = record.branch_name || record.branchName || '';
      const entries = this.readWorktreeOps(sessionId).slice(1 - WORKTREE_OP_LIMIT);
      entries.push({ ts: new Date().toISOString(), op, phase, sessionId, worktreePath, branchName, detail });
      const path = this._worktreeOpsPath(sessionId);
      assertNoSymlinkPathComponent(this.paths.runtimeDir, `worktree-ops/${basename(path)}`);
      writePrivateFileAtomic(path, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
    } catch {
      // The audit trail is best-effort. Git and dependency metadata own the operation's state.
    }
  }

  async _withWorktreeOp(op, record, fn, detail) {
    this._writeWorktreeOp(op, 'started', record, detail);
    try {
      const result = await fn();
      const phase = result?.ok === false ? 'failed' : 'completed';
      const summary = { ...detail, ...result?.detail };
      if (result?.outcome) summary.outcome = result.outcome;
      if (result?.error) summary.error = String(result.error).slice(0, 1024);
      this._writeWorktreeOp(op, phase, record, Object.keys(summary).length ? summary : undefined);
      return result;
    } catch (err) {
      this._writeWorktreeOp(op, 'failed', record, {
        ...detail, code: err?.code, error: String(err?.message || err).slice(0, 1024)
      });
      throw err;
    }
  }

  _pruneWorktreeOps({ removeTemps = false } = {}) {
    try {
      assertNoSymlinkPathComponent(this.paths.runtimeDir, 'worktree-ops');
      const dir = join(this.paths.runtimeDir, 'worktree-ops');
      const cutoff = Date.now() - WORKTREE_OP_RETENTION_MS;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !/^[0-9a-f]{64}\.jsonl(?:\.tmp-[0-9a-f]{16})?$/.test(entry.name)) continue;
        const path = join(dir, entry.name);
        try {
          if ((removeTemps && entry.name.includes('.tmp-')) || lstatSync(path).mtimeMs < cutoff) unlinkSync(path);
        } catch {}
      }
    } catch {}
  }

  _dependencyManifestPath(worktreePath) {
    const key = createHash('sha256').update(resolve(worktreePath)).digest('hex');
    assertNoSymlinkPathComponent(this.paths.runtimeDir, `worktree-dependencies/${key}.json`);
    return join(this.paths.runtimeDir, 'worktree-dependencies', `${key}.json`);
  }

  _pruneDependencyManifests(activePaths) {
    try {
      assertNoSymlinkPathComponent(this.paths.runtimeDir, 'worktree-dependencies');
      const dir = join(this.paths.runtimeDir, 'worktree-dependencies');
      const keep = new Set(activePaths.map(path => basename(this._dependencyManifestPath(path))));
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !/^[0-9a-f]{64}\.json(?:\.tmp-[0-9a-f]{16})?$/.test(entry.name) || keep.has(entry.name)) continue;
        try { unlinkSync(join(dir, entry.name)); } catch {}
      }
    } catch {}
  }

  async _readDependencyManifest(worktreePath) {
    try {
      const path = this._dependencyManifestPath(worktreePath);
      const stat = await lstat(path);
      if (!stat.isFile()) throw new Error('Expected a regular manifest file.');
      const { size } = stat;
      assertDependencyManifestCapacity(0, size);
      const raw = await readFile(path);
      const { files, copiedDependencies = [], contentHash } = JSON.parse(raw.toString('utf8'));
      assertDependencyManifestCapacity(files.length, size);
      const signatures = new Map();
      for (const [key, signature] of files) signatures.set(key.normalize('NFC'), signature);
      const roots = copiedDependencies.map(dependencyPath);
      if (roots.some(path => !path) || roots.length > DEPENDENCY_COPY_LIMIT) throw new Error('Invalid dependency roots');
      return { roots, signatures, contentHash, manifestHash: createHash('sha256').update(raw).digest('hex') };
    } catch (err) {
      if (err.code === 'ENOENT') return { roots: [], signatures: new Map() };
      throw Object.assign(new Error(`Unable to read Worktree dependency manifest: ${err.message}`, { cause: err }), {
        code: 'worktree-dependency-scan-failed'
      });
    }
  }

  async _copyDependency(repo, realWtRoot, rawDep, manifest, managedSource = false) {
    const path = dependencyPath(rawDep);
    const src = resolve(repo.repoRoot, path);
    const dst = resolve(realWtRoot, path);
    assertNoSymlinkPathComponent(repo.repoRoot, path);
    assertNoSymlinkPathComponent(realWtRoot, path);
    const st = lstatSync(src);
    const realSrc = realpathSync(src);
    const dataDir = this.paths.dataDir || this.paths.root;
    const realDataDir = dataDir && (existsSync(dataDir) ? realpathSync(dataDir) : resolve(dataDir));
    if (st.isSymbolicLink() || !(st.isFile() || st.isDirectory())
        || !isWithinRoot(realSrc, repo.repoRoot) || isWithinOrEqualRoot(realSrc, repo.repoCommonDir)
        || isWithinOrEqualRoot(repo.repoCommonDir, realSrc)
        || isWithinOrEqualRoot(realWtRoot, realSrc)
        || (!managedSource && realDataDir && (isWithinOrEqualRoot(realSrc, realDataDir) || isWithinOrEqualRoot(realDataDir, realSrc)))
        || !isWithinRoot(dst, realWtRoot) || existsSync(dst)) {
      throw Object.assign(new Error(`Unsafe or existing dependency destination: ${path}`), {
        code: 'invalid-copy-dependency'
      });
    }
    if (st.isDirectory()) {
      let count = manifest.files.size;
      for await (const _leaf of dependencyFiles(realSrc)) {
        assertDependencyManifestCapacity(++count, manifest.bytes);
      }
    }
    const firstParent = mkdirSync(dirname(dst), { recursive: true });
    try {
      let strategy = 'file';
      if (st.isDirectory()) strategy = await copyDependencyDirectory(realSrc, dst);
      else copyFileSync(realSrc, dst, fsConstants.COPYFILE_EXCL);
      const realDst = realpathSync(dst);
      if (lstatSync(dst).isSymbolicLink() || !isWithinRoot(realDst, realWtRoot)) {
        throw Object.assign(new Error(`Dependency destination escaped worktree: ${path}`), {
          code: 'invalid-copy-dependency'
        });
      }
      await collectDependencySignatures(realDst, relative(realWtRoot, realDst), st.isDirectory(), manifest);
      return { path, detail: { strategy } };
    } catch (err) {
      try {
        if (!(st.isFile() && err.code === 'EEXIST')) await rm(dst, { recursive: true, force: true });
        for (let parent = dirname(dst); firstParent && isWithinOrEqualRoot(parent, firstParent); parent = dirname(parent)) {
          try { await rmdir(parent); } catch (cause) {
            if (cause.code === 'ENOTEMPTY' || cause.code === 'EEXIST') break;
            if (cause.code !== 'ENOENT') throw cause;
          }
        }
      } catch (cause) {
        throw Object.assign(new Error(`Unable to remove partial dependency copy: ${path}`, { cause }), {
          code: 'dependency-cleanup-failed'
        });
      }
      throw err;
    }
  }

  async withRepoLock(repoCommonDir, fn) {
    let lockKey = repoCommonDir;
    try { lockKey = realpathSync(repoCommonDir); } catch { lockKey = resolve(String(repoCommonDir || '')); }
    const prev = this.repoLocks.get(lockKey) || Promise.resolve();
    let release;
    const gate = new Promise(r => { release = r; });
    const tail = prev.then(() => gate);
    this.repoLocks.set(lockKey, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.repoLocks.get(lockKey) === tail) {
        this.repoLocks.delete(lockKey);
      }
    }
  }

  async inspectRepoIdentity(cwd) {
    let topOut;
    try {
      topOut = await gitExec(['rev-parse', '--show-toplevel'], { cwd });
    } catch {
      const err = new Error(`Directory is not a Git repository: ${cwd}`);
      err.code = 'not-git-repo';
      throw err;
    }
    const repoRoot = realpathSync(resolve(topOut.stdout.trim()));
    const commonOut = await gitExec(['rev-parse', '--git-common-dir'], { cwd: repoRoot });
    const commonRaw = commonOut.stdout.trim();
    const repoCommonDir = realpathSync(isAbsolute(commonRaw) ? resolve(commonRaw) : resolve(repoRoot, commonRaw));

    return { repoRoot, repoCommonDir };
  }

  async inspectRepo(cwd) {
    const { repoRoot, repoCommonDir } = await this.inspectRepoIdentity(cwd);
    if (existsSync(join(repoRoot, '.gitmodules'))) {
      const err = new Error('Git repositories with submodules are not supported for worktree isolation.');
      err.code = 'unsupported-worktree-submodule';
      throw err;
    }

    const headOut = await gitExec(['rev-parse', 'HEAD'], { cwd: repoRoot });
    const baseSha = headOut.stdout.trim();
    let dirtyCount = 0;
    const modified = [];
    for await (const batch of gitPathBatches(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: repoRoot })) {
      dirtyCount += batch.length;
      for (const entry of batch) if (entry.startsWith(' M ')) modified.push(entry.slice(3));
    }
    dirtyCount -= (await untouchedLfsPaths(repoRoot, modified)).size;
    return {
      repoRoot,
      repoCommonDir,
      baseSha,
      isDirty: dirtyCount > 0,
      dirtyCount
    };
  }

  _targetRoot(backend) {
    const roots = worktreeRoots(this.paths);
    return backend === 'agy' ? (roots.agy.startsWith(this.paths.root) ? roots.alternate : roots.agy) : roots.main;
  }

  _prepareRoot(worktreesDir, backend) {
    mkdirSync(worktreesDir, { recursive: true, mode: 0o700 });
    const root = realpathSync(worktreesDir);
    if (lstatSync(worktreesDir).isSymbolicLink() ||
        (backend === 'agy' && root.startsWith(canonicalizeMaybeMissing(this.paths.root)))) {
      throw Object.assign(new Error('Invalid managed worktree root'), { code: 'invalid-worktree-root' });
    }
    return root;
  }

  async deriveWorktree(options, hooks = {}) {
    // Freeze caller-owned inputs before waiting in the repo queue.
    options = structuredClone(options);
    const src = options.sourceRecord;
    const common = src?.repo_common_dir || src?.repoCommonDir;
    if (!common || !existsSync(common)) throw Object.assign(new Error('Missing repository'), { code: 'handoff-worktree-unavailable' });
    return this.withRepoLock(realpathSync(common), () => this._deriveWorktreeLocked(options, hooks));
  }

  _deriveWorktreeLocked(options, hooks) {
    return deriveLocked(this, options, hooks);
  }

  _rollbackCreatedWorktreeLocked(tx) {
    return rollbackCreated(this, tx);
  }

  async _inheritDependencies(source, target, requested) {
    const files = await this._readDependencyManifest(source.worktreePath);
    const { roots } = files;
    const expected = source.copiedDependencies || [];
    if (expected.some(path => !roots.includes(path))) throw new Error('Missing source dependency manifest');
    const manifest = { files: new Map(), bytes: 64 };
    const copiedDependencies = [];
    for (const path of roots) {
      if (existsSync(join(target, path))) continue;
      const copy = await this._copyDependency({ ...source, repoRoot: realpathSync(source.worktreePath) },
        target, path, manifest, true);
      copiedDependencies.push(copy.path);
    }
    if ((await dependencyDrift(source.worktreePath, files)).length)
      throw Object.assign(new Error('Dependency changed while copying'), { code: 'handoff-snapshot-drifted' });
    // Additional requested dependencies must pass the normal project-root checks.
    for (const raw of (requested || []).slice(0, DEPENDENCY_COPY_LIMIT)) {
      if (copiedDependencies.length >= DEPENDENCY_COPY_LIMIT) break;
      const path = dependencyPath(raw);
      if (roots.includes(path) || existsSync(join(target, path))) continue;
      const copy = await this._copyDependency(source, target, path, manifest);
      copiedDependencies.push(copy.path);
    }
    let manifestHash = '';
    if (copiedDependencies.length) {
      const contentHash = await dependencyContentHash(target, manifest.files.keys());
      const data = JSON.stringify({ copiedDependencies, files: [...manifest.files], contentHash });
      assertDependencyManifestCapacity(manifest.files.size, Buffer.byteLength(data));
      writePrivateFileAtomic(this._dependencyManifestPath(target), data);
      manifestHash = createHash('sha256').update(data).digest('hex');
    }
    return { copiedDependencies, manifestHash };
  }

  async createWorktree({
    sessionId,
    backend,
    sourceCwd,
    worktreeBase = null,
    includeUntracked = [],
    copyDependencies = []
  }) {
    if (backend === 'gemini-desktop') {
      const err = new Error('Gemini Desktop backend does not support git worktree isolation.');
      err.code = 'unsupported-worktree';
      throw err;
    }

    const initialRepo = await this.inspectRepo(sourceCwd);
    const baseMode = worktreeBase || (initialRepo.isDirty ? '' : 'head');
    if (!baseMode) {
      const err = new Error(
        `Source repository "${initialRepo.repoRoot}" has ${initialRepo.dirtyCount} uncommitted change(s). ` +
        'Specify worktreeBase: "head" (clean HEAD) or "snapshot" (includes tracked staged+unstaged changes via git stash create).'
      );
      err.code = 'dirty-source-requires-choice';
      throw err;
    }
    if (!['head', 'snapshot'].includes(baseMode)) {
      const err = new Error(`Invalid worktreeBase "${baseMode}": expected "head" or "snapshot".`);
      err.code = 'invalid-worktree-base';
      throw err;
    }

    return this.withRepoLock(initialRepo.repoCommonDir, () => this._createWorktreeLocked({
      sessionId, backend, sourceCwd, worktreeBase, includeUntracked, copyDependencies, baseMode
    }));
  }

  async _createWorktreeLocked({ sessionId, backend, sourceCwd, worktreeBase, includeUntracked, copyDependencies, baseMode }) {
    const worktreesDir = this._targetRoot(backend);
    const worktreePath = join(worktreesDir, sessionId);
    const shortId = sessionId.replace(/[^A-Za-z0-9]/g, '').slice(-10) || randomBytes(4).toString('hex');
    const branchName = `tensa/${shortId}`;
    const record = { sessionId, worktreePath, branchName };

    // Re-inspect HEAD & dirty state INSIDE the per-repo lock to prevent baseline drift!
    const repo = await this.inspectRepo(sourceCwd);
    if (repo.isDirty && !worktreeBase) {
      const err = new Error(
        `Source repository "${repo.repoRoot}" became dirty (${repo.dirtyCount} uncommitted change(s)). ` +
        'Specify worktreeBase: "head" or "snapshot".'
      );
      err.code = 'dirty-source-requires-choice';
      throw err;
    }
    // Inspect the source before creating any log files under a repo-local data directory.
    this._writeWorktreeOp('create', 'started', record);
    let worktreeAdded = false, createdPin = '';
    try {
      this._prepareRoot(worktreesDir, backend);
      let snapshotRef = '';
      if (baseMode === 'snapshot' && repo.isDirty) {
        const { dirtyFiles } = await this.inspectSourceState(repo.repoRoot);
        await assertNoLfsPaths(repo.repoRoot, dirtyFiles.filter(f => !f.status.startsWith('?')).map(f => f.path));
        const stash = await gitExec(['stash', 'create', `Tensa snapshot for ${sessionId}`], { cwd: repo.repoRoot });
        snapshotRef = stash.stdout.trim();
      }
      await gitExec(['worktree', 'add', '-b', branchName, worktreePath, repo.baseSha], { cwd: repo.repoRoot });
      worktreeAdded = true;
      if (snapshotRef) {
        try {
          await gitExec(['stash', 'apply', '--index', snapshotRef], { cwd: worktreePath });
        } catch {
          await gitExec(['stash', 'apply', snapshotRef], { cwd: worktreePath });
        }
        // Reset real index back to HEAD while keeping working-tree snapshot intact:
        // guarantees clean baseline index so zero-edit snapshot worktrees clean cleanly AND
        // any subsequent `git add` inside the worktree is unambiguously detected!
        await gitExec(['reset', '--quiet', 'HEAD'], { cwd: worktreePath });
      }
      if (Array.isArray(includeUntracked) && includeUntracked.length > 0) {
        const requested = new Set(includeUntracked.filter(path => typeof path === 'string')
          .map(path => path.trim().replace(/^\/+/, '').replace(/\\/g, '/')));
        const untrackedSet = new Set();
        for await (const batch of gitPathBatches(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: repo.repoRoot })) {
          for (const path of batch) if (requested.has(path)) untrackedSet.add(path);
        }
        const realWtRoot = realpathSync(worktreePath);
        for (const rawRel of includeUntracked) {
          if (typeof rawRel !== 'string') continue;
          const normRel = rawRel.trim().replace(/^\/+/, '').replace(/\\/g, '/');
          if (!normRel || isAbsolute(rawRel) || normRel.includes('..') || !untrackedSet.has(normRel)) {
            const err = new Error(`includeUntracked entry "${rawRel}" is not a valid untracked file in source repository.`);
            err.code = 'invalid-include-untracked';
            throw err;
          }
          assertNoSymlinkPathComponent(repo.repoRoot, normRel);
          const src = resolve(repo.repoRoot, normRel);
          const srcStat = lstatSync(src);
          if (!srcStat.isFile() || srcStat.isSymbolicLink()) {
            const err = new Error(`includeUntracked entry "${normRel}" must be a regular non-symlink file.`);
            err.code = 'unsafe-worktree-symlink';
            throw err;
          }
          const realSrc = realpathSync(src);
          if (!isWithinRoot(realSrc, repo.repoRoot)) {
            const err = new Error(`includeUntracked source "${normRel}" escapes source repository.`);
            err.code = 'unsafe-worktree-symlink';
            throw err;
          }
          assertNoSymlinkPathComponent(realWtRoot, normRel);
          const dst = resolve(realWtRoot, normRel);
          if (!isWithinRoot(dst, realWtRoot)) {
            const err = new Error(`includeUntracked destination "${normRel}" escapes worktree.`);
            err.code = 'unsafe-worktree-symlink';
            throw err;
          }
          mkdirSync(dirname(dst), { recursive: true });
          copyFileSync(realSrc, dst, fsConstants.COPYFILE_EXCL);
        }
      }
      // For snapshot/includeUntracked mode, capture initial starting tree AND pin via Git ref so `git gc` never prunes it!
      let persistedSnapshotRef = snapshotRef;
      if (snapshotRef || (Array.isArray(includeUntracked) && includeUntracked.length > 0)) {
        mkdirSync(this.paths.runtimeDir, { recursive: true, mode: 0o700 });
        const initIndex = join(this.paths.runtimeDir, `wt-init-${process.pid}-${randomBytes(4).toString('hex')}`);
        try {
          await gitExec(['read-tree', repo.baseSha], { cwd: worktreePath, env: { GIT_INDEX_FILE: initIndex } });
          await gitExec(['add', '-A'], { cwd: worktreePath, env: { GIT_INDEX_FILE: initIndex } });
          const initTree = (await gitExec(['write-tree'], { cwd: worktreePath, env: { GIT_INDEX_FILE: initIndex } })).stdout.trim();
          if (initTree) {
            await gitExec(['update-ref', `refs/tensa-init/${shortId}`, initTree, '0'.repeat(initTree.length)], { cwd: repo.repoRoot });
            createdPin = initTree;
            persistedSnapshotRef = `tree:${initTree}`;
          }
        } finally {
          try { unlinkSync(initIndex); } catch {}
        }
      }
      // Keep pre-injected files out of the initial Git tree, including unignored dependencies.
      const copiedDependencies = [];
      if (Array.isArray(copyDependencies) && copyDependencies.length > 0) {
        const realWtRoot = realpathSync(worktreePath);
        const manifest = { files: new Map(), bytes: 64 };
        for (const rawDep of copyDependencies.slice(0, DEPENDENCY_COPY_LIMIT)) {
          try {
            const copied = await this._withWorktreeOp('copy_dep', record,
              () => this._copyDependency(repo, realWtRoot, rawDep, manifest),
              { dependency: typeof rawDep === 'string' ? rawDep.slice(0, 1024) : '' });
            copiedDependencies.push(copied.path);
          } catch (err) {
            if (err.code === 'dependency-cleanup-failed') throw err;
          }
        }
        if (copiedDependencies.length) {
          const data = JSON.stringify({ copiedDependencies, files: [...manifest.files] });
          assertDependencyManifestCapacity(manifest.files.size, Buffer.byteLength(data));
          writePrivateFileAtomic(this._dependencyManifestPath(worktreePath), data);
        }
      }
      const realSourceCwd = realpathSync(resolve(sourceCwd));
      const subRel = relative(repo.repoRoot, realSourceCwd);
      let effectiveCwd = realpathSync(worktreePath);
      if (subRel && subRel !== '.') {
        if (subRel.startsWith('..') || isAbsolute(subRel)) {
          throw Object.assign(new Error(`Source working directory "${sourceCwd}" escapes repository root.`), {
            code: 'worktree-cwd-missing'
          });
        }
        const candidateEffective = join(worktreePath, subRel);
        const candidateSt = lstatSync(candidateEffective, { throwIfNoEntry: false });
        if (!candidateSt) {
          throw Object.assign(new Error(`Target subdirectory "${subRel}" does not exist in worktree.`), {
            code: 'worktree-cwd-missing'
          });
        }
        effectiveCwd = assertWorktreeCwdBoundary(worktreePath, candidateEffective);
        let resolvedSt = null;
        try { resolvedSt = statSync(effectiveCwd); } catch {}
        if (!resolvedSt || !resolvedSt.isDirectory()) {
          throw Object.assign(new Error(`Target subdirectory "${subRel}" is not a directory in worktree.`), {
            code: 'worktree-cwd-missing'
          });
        }
      }
      this._writeWorktreeOp('create', 'completed', record);
      return {
        ...record,
        repoCommonDir: repo.repoCommonDir,
        repoRoot: repo.repoRoot,
        sourceCwd: realSourceCwd,
        effectiveCwd,
        copiedDependencies,
        baseSha: repo.baseSha,
        baseMode,
        snapshotRef: persistedSnapshotRef,
        snapshotHash: '',
        status: 'active'
      };
    } catch (setupErr) {
      if (worktreeAdded) {
        await gitExec(['worktree', 'remove', '--force', worktreePath], { cwd: repo.repoRoot }).catch(() => {
          try { rmSync(worktreePath, { recursive: true, force: true }); } catch {}
        });
        if (createdPin) await gitExec(['update-ref', '-d', `refs/tensa-init/${shortId}`, createdPin], { cwd: repo.repoRoot }).catch(() => {});
        await gitExec(['branch', '-D', branchName], { cwd: repo.repoRoot }).catch(() => {});
        try { unlinkSync(this._dependencyManifestPath(worktreePath)); } catch {}
      }
      this._writeWorktreeOp('create', 'failed', record, {
        code: setupErr?.code, error: String(setupErr?.message || setupErr).slice(0, 1024)
      });
      throw setupErr;
    }
  }

  /**
   * Parse `git status --porcelain=v1 -z --untracked-files=all` safely (expands untracked dirs, handles spaces/unicode/renames).
   */
  async inspectSourceState(sourceCwd, { allowMissingHead = false } = {}) {
    const { repoRoot, repoCommonDir } = await this.inspectRepoIdentity(sourceCwd);
    const headOut = await gitExec(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: repoRoot }).catch(err => {
      if (allowMissingHead && err.code === 1 && !err.stderr.trim()) return { stdout: '' };
      throw err;
    });
    const targetHead = headOut.stdout.trim();
    let targetBranch = 'HEAD (detached)';
    let targetRef = 'HEAD';
    try {
      const fullRefOut = await gitExec(['symbolic-ref', 'HEAD'], { cwd: repoRoot });
      if (fullRefOut.stdout.trim()) {
        targetRef = fullRefOut.stdout.trim();
        targetBranch = targetRef.replace(/^refs\/heads\//, '');
      }
    } catch {}

    const stOut = await gitExec(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: repoRoot });
    const rawTokens = stOut.stdout.split('\0');
    const dirtyFiles = [];
    const dirtyPathSet = new Set();
    let hasStaged = false;

    for (let i = 0; i < rawTokens.length; i++) {
      const tok = rawTokens[i];
      if (!tok) continue;
      const x = tok[0] || ' ';
      const y = tok[1] || ' ';
      const filePath = tok.slice(3);
      if (!filePath) continue;
      if (x !== ' ' && x !== '?') hasStaged = true;
      dirtyFiles.push({ status: `${x}${y}`.trim() || 'M', path: filePath });
      dirtyPathSet.add(filePath);
      if ((x === 'R' || x === 'C' || y === 'R' || y === 'C') && i + 1 < rawTokens.length) {
        const origPath = rawTokens[i + 1];
        if (origPath) dirtyPathSet.add(origPath);
        i += 1;
      }
    }
    const untouched = await untouchedLfsPaths(repoRoot, dirtyFiles.filter(f => f.status === 'M').map(f => f.path));
    if (untouched.size && !hasStaged) {
      for (const path of untouched) dirtyPathSet.delete(path);
      dirtyFiles.splice(0, dirtyFiles.length, ...dirtyFiles.filter(f => !untouched.has(f.path)));
    }

    return {
      repoRoot,
      repoCommonDir,
      targetHead,
      targetRef,
      targetBranch,
      dirtyFiles,
      dirtyPathSet,
      dirtyCount: dirtyFiles.length,
      hasStaged
    };
  }

  /**
   * Reject any new/modified symlink (mode 120000, eliminates chained-symlink traversal) and case-insensitive .git/.gitmodules paths.
   */
  async _assertSafeSealedTree(wtPath, baseRef, treeHash) {
    const rawOut = await gitExec(['diff', '--raw', '-z', '--no-renames', baseRef, treeHash], { cwd: wtPath });
    const tokens = rawOut.stdout.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const meta = tokens[i];
      if (!meta || !meta.startsWith(':')) continue;
      const filePath = tokens[i + 1] || '';
      i += 1;
      const lower = filePath.replace(/\\/g, '/').toLowerCase();
      if (lower === '.gitmodules' || lower === '.git' || lower.startsWith('.git/') || lower.includes('/.git/')) {
        const err = new Error(`Refusing worktree patch modifying protected Git path: ${filePath}`);
        err.code = 'unsafe-worktree-patch';
        throw err;
      }
      const parts = meta.slice(1).split(/\s+/);
      const newMode = parts[1] || '';
      const newOid = parts[3] || '';
      if (newMode === '120000' && newOid && !/^0+$/.test(newOid)) {
        const err = new Error(`Refusing symlink creation/modification "${filePath}" inside worktree patch.`);
        err.code = 'unsafe-worktree-symlink';
        throw err;
      }
      if (newMode === '160000' && newOid && !/^0+$/.test(newOid)) {
        const err = new Error(`Refusing nested Git repository / gitlink "${filePath}" inside worktree patch.`);
        err.code = 'unsafe-worktree-gitlink';
        throw err;
      }
    }
  }

  /**
   * Compute sealed tree, snapshotHash, and NUL-parsed file list WITHOUT buffering full diffText (safe for >16MB diffs).
   */
  computeSealedTree(record, options) {
    return this._computeSealedTree(record, options);
  }

  async _computeSealedTree(worktreeRecord, { skipIgnoredHash = false, checkDependencies = false, expectedManifestHash } = {}) {
    const wtPath = worktreeRecord.worktree_path || worktreeRecord.worktreePath;
    const baseSha = worktreeRecord.base_sha || worktreeRecord.baseSha;
    const snapRef = worktreeRecord.snapshot_ref || worktreeRecord.snapshotRef || '';
    const baseRef = snapRef.startsWith('tree:') ? snapRef.slice(5) : baseSha;

    if (!wtPath || !existsSync(wtPath)) {
      const err = new Error(`Worktree directory missing: ${wtPath}`);
      err.code = 'worktree-missing';
      throw err;
    }

    mkdirSync(this.paths.runtimeDir, { recursive: true, mode: 0o700 });
    const tmpIndex = join(this.paths.runtimeDir, `wt-index-${process.pid}-${randomBytes(4).toString('hex')}`);
    const pathspec = `${tmpIndex}.paths`;
    const env = { GIT_INDEX_FILE: tmpIndex };
    const dependencies = await this._readDependencyManifest(wtPath);
    if (expectedManifestHash !== undefined && (dependencies.manifestHash ?? '') !== expectedManifestHash)
      throw Object.assign(new Error('Dependency manifest changed'), { code: 'handoff-snapshot-drifted' });
    const copiedFiles = dependencies.signatures;
    const indexPath = resolve(wtPath, (await gitExec(['rev-parse', '--git-path', 'index'], { cwd: wtPath })).stdout.trim());
    const initial = readStableIndex(indexPath);
    const indexEnv = { GIT_INDEX_FILE: tmpIndex + '.real' };
    try {
      await gitExec(['read-tree', baseRef], { cwd: wtPath, env });
      let hasCopiedUntrackedFiles = false;
      if (copiedFiles.size) {
        hasCopiedUntrackedFiles = await stageWithDependencies(wtPath, env, copiedFiles, pathspec);
      } else {
        await gitExec(['add', '-A'], { cwd: wtPath, env });
      }
      const treeOut = await gitExec(['write-tree'], { cwd: wtPath, env });
      const treeHash = treeOut.stdout.trim();

      const statOut = await gitExec(['diff', '--name-status', '-z', baseRef, treeHash], { cwd: wtPath, env });
      const files = parseNameStatusZ(statOut.stdout);
      if (initial.data) writeFileSync(indexEnv.GIT_INDEX_FILE, initial.data, { flag: 'wx', mode: 0o600 });
      const realIndexTree = (await gitExec(['write-tree'], { cwd: wtPath, env: indexEnv })).stdout.trim();
      const stagedOut = await gitExec(['diff', '--cached', '--no-renames', '--name-only', '-z'], { cwd: wtPath, env: indexEnv });
      const stagedPaths = new Set(stagedOut.stdout.split('\0').filter(Boolean));
      const hasStagedChanges = stagedPaths.size > 0;
      let hasUniqueStagedChanges = false;
      if (hasStagedChanges && realIndexTree !== treeHash) {
        const indexDiff = await gitExec(['diff', '--no-renames', '--name-only', '-z', realIndexTree, treeHash], { cwd: wtPath });
        hasUniqueStagedChanges = indexDiff.stdout.split('\0').some(path => stagedPaths.has(path));
      }
      const snapshotHash = createHash('sha256')
        .update(`${baseRef}:${treeHash}:${realIndexTree}`)
        .digest('hex')
        .slice(0, 16);
      const ignoredFiles = [];
      const allIgnoredPaths = [];
      let ignoredFileCount = 0;
      let cleanupHash = '';
      if (!skipIgnoredHash) {
        try {
          const realWtRoot = realpathSync(resolve(wtPath));
          for await (const paths of gitPathBatches(['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { cwd: wtPath, env })) {
            const changed = await changedDependencyPaths(paths, wtPath, copiedFiles);
            if (!changed.length) continue;
            ignoredFileCount += changed.length;
            for (const path of changed) {
              allIgnoredPaths.push(path);
              if (ignoredFiles.length === IGNORED_PREVIEW_LIMIT && path >= ignoredFiles.at(-1)) continue;
              ignoredFiles.push(path);
              ignoredFiles.sort();
              if (ignoredFiles.length > IGNORED_PREVIEW_LIMIT) ignoredFiles.pop();
            }
          }
          const hashedRecords = await hashAllIgnoredEntries(realWtRoot, allIgnoredPaths);
          const cleanupDigest = createHash('sha256');
          cleanupDigest.update(JSON.stringify([CLEANUP_HASH_VERSION, snapshotHash]));
          for (const rec of hashedRecords) {
            cleanupDigest.update('\n');
            cleanupDigest.update(JSON.stringify(rec));
          }
          cleanupHash = cleanupDigest.digest('hex');
        } catch (cause) {
          throw Object.assign(new Error(`Unable to scan ignored Worktree files: ${cause.message}`, { cause }), {
            code: 'worktree-cleanup-scan-failed', snapshotHash
          });
        }
      }
      const changedDependencyPathsList = checkDependencies ? await dependencyDrift(wtPath, dependencies) : [];
      if (expectedManifestHash && (changedDependencyPathsList.length ||
          await dependencyContentHash(wtPath, dependencies.signatures.keys()) !== dependencies.contentHash))
        throw Object.assign(new Error('Dependency contents changed'), { code: 'handoff-snapshot-drifted' });
      if (readStableIndex(indexPath).identity !== initial.identity)
        throw Object.assign(new Error('Index changed during snapshot'), { code: 'handoff-snapshot-drifted' });
      return {
        changedDependencyPaths: changedDependencyPathsList,
        baseSha,
        baseRef,
        treeHash,
        realIndexTree,
        hasStagedChanges,
        hasUniqueStagedChanges,
        hasCopiedUntrackedFiles,
        ignoredFiles,
        ignoredFileCount,
        ignoredFilesTruncated: ignoredFileCount > ignoredFiles.length,
        cleanupHash,
        snapshotHash,
        files
      };
    } finally {
      for (const file of [tmpIndex, indexEnv.GIT_INDEX_FILE]) {
        try { unlinkSync(file); } catch {}
        try { unlinkSync(file + '.lock'); } catch {}
      }
      try { unlinkSync(pathspec); } catch {}
    }
  }

  getCachedDiff(worktreeRecord, snapshotHash) {
    const key = JSON.stringify([worktreeRecord.worktree_path || worktreeRecord.worktreePath, snapshotHash]);
    const cached = this.diffCache.get(key);
    if (cached) {
      this.diffCache.delete(key);
      this.diffCache.set(key, cached);
    }
    return cached;
  }

  /**
   * Seal all worktree changes (staged + unstaged + untracked) using an isolated temporary GIT_INDEX_FILE.
   */
  async verificationSnapshotHash(cwd, record) {
    if (!record) {
      const { repoRoot, repoCommonDir, baseSha } = await this.inspectRepo(cwd);
      record = { worktreePath: repoRoot, repoCommonDir, baseSha };
    }
    return (await this.createSealedSnapshot(record, { includeDiff: false, skipIgnoredHash: true })).snapshotHash;
  }

  async createSealedSnapshot(worktreeRecord, { includeDiff = true, ...options } = {}) {
    // Serialize background review with explicit review, apply, merge and cleanup.
    const repoCommonDir = worktreeRecord.repo_common_dir || worktreeRecord.repoCommonDir;
    return this.withRepoLock(repoCommonDir, () => this._createSealedSnapshot(worktreeRecord, includeDiff, options));
  }

  async _createSealedSnapshot(worktreeRecord, includeDiff, options = {}) {
    const sealed = await this.computeSealedTree(worktreeRecord, options);
    const wtPath = worktreeRecord.worktree_path || worktreeRecord.worktreePath;
    if (options.includeStats !== false && sealed.files.length) {
      const stats = await gitExec(
        ['diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z', sealed.baseRef, sealed.treeHash],
        { cwd: wtPath }
      );
      attachLineCounts(sealed.files, stats.stdout);
    }
    if (!includeDiff) {
      return { ...sealed, diffText: '' };
    }
    const cached = this.getCachedDiff(worktreeRecord, sealed.snapshotHash);
    if (cached) return { ...sealed, diffText: cached.diffText };
    const diffOut = await gitExec(
      ['diff', '--no-ext-diff', '--no-color', '--no-textconv', sealed.baseRef, sealed.treeHash],
      { cwd: wtPath }
    );
    const cacheKey = JSON.stringify([wtPath, sealed.snapshotHash]);
    if (!this.diffCache.has(cacheKey)) this.diffCache.set(cacheKey, { diffText: diffOut.stdout });
    if (this.diffCache.size > 12) {
      const oldest = this.diffCache.keys().next().value;
      this.diffCache.delete(oldest);
    }
    return {
      ...sealed,
      diffText: diffOut.stdout
    };
  }

  /** What a merge brought in, read from the commits. It still works after the worktree is gone. */
  async readMergedChanges(sourceCwd, from, to) {
    const { repoRoot: cwd } = await this.inspectRepoIdentity(sourceCwd);
    const [names, counts, diff] = await Promise.all([
      gitExec(['diff', '--name-status', '-z', from, to, '--'], { cwd }),
      gitExec(['diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z', from, to, '--'], { cwd }),
      gitExec(['diff', '--no-ext-diff', '--no-color', '--no-textconv', from, to, '--'], { cwd })
    ]);
    const files = parseNameStatusZ(names.stdout);
    if (files.length) attachLineCounts(files, counts.stdout);
    return { files, diffText: diff.stdout };
  }

  async inspectMergePreflight(worktreeRecord, snap, source) {
    if ((worktreeRecord.base_mode || worktreeRecord.baseMode) === 'snapshot') {
      return uncheckedPreflight('snapshot-base');
    }
    if (!source.targetHead) return uncheckedPreflight('target-head-unavailable');
    const cached = this.getCachedDiff(worktreeRecord, snap.snapshotHash);
    if (cached?.preflight?.targetHead === source.targetHead) return cached.preflight.result;

    const result = (async () => {
      try {
        const env = await sourceCommitEnv(source.repoRoot);
        const commitSha = await sealCommit(snap, `Tensa: sealed worktree snapshot ${snap.snapshotHash}`, source.repoRoot, env);
        return await mergeTreePreflight(source.repoRoot, source.targetHead, commitSha);
      } catch {
        return uncheckedPreflight('merge-tree-preflight-failed');
      }
    })();
    const preflight = { targetHead: source.targetHead, result };
    if (cached) cached.preflight = preflight;
    const checked = await result;
    if (checked.reason === 'merge-tree-preflight-failed' && cached?.preflight === preflight) delete cached.preflight;
    return checked;
  }

  async snapshotChangedPaths(record, snap) {
    const baseMode = record.base_mode || record.baseMode;
    if (baseMode !== 'snapshot' || snap.baseRef === snap.baseSha) return new Set();
    const cwd = record.worktree_path || record.worktreePath;
    const diff = await gitExec(['diff', '--no-renames', '--name-only', '-z', snap.baseSha, snap.baseRef], { cwd });
    return new Set(diff.stdout.split('\0').filter(Boolean));
  }

  async inspectApplyChanges(source, snap, snapshotPaths) {
    const overlappingDirtyFiles = [];
    const matchingSnapshotFiles = new Set();
    for (const path of collectTouchedPaths(snap.files)) {
      if (snapshotPaths.has(path) && await matchesSnapshotFile(source.repoRoot, snap.baseRef, path)) {
        matchingSnapshotFiles.add(path);
      } else if (snapshotPaths.has(path) || source.dirtyPathSet.has(path)) {
        overlappingDirtyFiles.push(path);
      }
    }
    const targetApplyDirtyCount = [...source.dirtyPathSet].filter(path => !matchingSnapshotFiles.has(path)).length;
    return { overlappingDirtyFiles, targetApplyDirtyCount };
  }

  /**
   * Explicitly apply (clean working-tree patch, zero index pollution) or merge (sealed commit via isolated ref)
   * into the source repository under per-repo serialization lock.
   * Preserves the worktree intact on any error or conflict.
   */
  async applyWorktreeSnapshot(worktreeRecord, {
    mode = 'apply',
    expectedSnapshotHash = '',
    expectedTargetHead = '',
    expectedTargetRef = '',
    commitMessage = '',
    allowDirtyNonOverlapping = false,
    assertSessionIdle = null,
    hasConcurrentSourceWriter = null
  } = {}) {
    if (!['apply', 'merge'].includes(mode)) {
      const err = new Error(`Invalid worktree apply mode "${mode}": expected "apply" or "merge".`);
      err.code = 'invalid-worktree-mode';
      throw err;
    }
    const wtPath = worktreeRecord.worktree_path || worktreeRecord.worktreePath;
    const repoCommonDir = worktreeRecord.repo_common_dir || worktreeRecord.repoCommonDir;
    const sourceCwd = worktreeRecord.source_cwd || worktreeRecord.sourceCwd;
    const branchName = worktreeRecord.branch_name || worktreeRecord.branchName;
    const [, refPrefix = 'tensa', branchId = ''] = /^(tensa|agysub)\/(.+)$/.exec(branchName || '') || [];
    const shortId = branchId || branchName || randomBytes(4).toString('hex');
    const sealedRef = `refs/${refPrefix}-sealed/${shortId}`;

    if (!expectedSnapshotHash || typeof expectedSnapshotHash !== 'string') {
      const err = new Error('expectedSnapshotHash is required so apply/merge binds strictly to the reviewed snapshot.');
      err.code = 'snapshot-hash-required';
      throw err;
    }
    if (!expectedTargetHead || typeof expectedTargetHead !== 'string' || !expectedTargetRef || typeof expectedTargetRef !== 'string') {
      const err = new Error('expectedTargetHead and expectedTargetRef are required so apply/merge binds strictly to the reviewed target branch & HEAD.');
      err.code = 'target-binding-required';
      throw err;
    }

    return await this.withRepoLock(repoCommonDir, () => this._withWorktreeOp(mode, worktreeRecord, async () => {
      if (typeof assertSessionIdle === 'function') await assertSessionIdle();

      const snap = await this.computeSealedTree(worktreeRecord);
      if (snap.snapshotHash !== expectedSnapshotHash) {
        const err = new Error(
          `Worktree snapshot changed since review (expected ${expectedSnapshotHash}, current ${snap.snapshotHash}). Refresh diff and re-confirm.`
        );
        err.code = 'snapshot-hash-mismatch';
        throw err;
      }

      if (snap.files.length === 0) {
        return {
          ok: true,
          outcome: 'no_changes',
          mode,
          snapshotHash: snap.snapshotHash,
          files: []
        };
      }

      await this._assertSafeSealedTree(wtPath, snap.baseRef, snap.treeHash);
      await assertNoLfsPaths(wtPath, collectTouchedPaths(snap.files));

      const src = await this.inspectSourceState(sourceCwd);
      if (src.repoCommonDir !== repoCommonDir) {
        const err = new Error(`Source repository identity changed (${src.repoCommonDir} !== ${repoCommonDir}).`);
        err.code = 'target-repo-mismatch';
        throw err;
      }
      if (typeof hasConcurrentSourceWriter === 'function' && hasConcurrentSourceWriter(repoCommonDir, src.repoRoot)) {
        const err = new Error('Another non-worktree subagent run is currently active on the source repository. Wait for it to finish before applying.');
        err.code = 'concurrent-source-writer';
        throw err;
      }

      if (expectedTargetHead !== src.targetHead) {
        const err = new Error(
          `Source repository HEAD changed since review (expected ${expectedTargetHead.slice(0, 8)}, current ${src.targetHead.slice(0, 8)}). Refresh diff and re-confirm.`
        );
        err.code = 'target-head-drifted';
        throw err;
      }
      if (expectedTargetRef !== src.targetRef) {
        const err = new Error(
          `Source repository branch changed since review (expected ${expectedTargetRef}, current ${src.targetRef}). Refresh diff and re-confirm.`
        );
        err.code = 'target-head-drifted';
        throw err;
      }

      const snapshotPaths = mode === 'apply' ? await this.snapshotChangedPaths(worktreeRecord, snap) : new Set();
      const assertSourceChangesSafe = async state => {
        const { overlappingDirtyFiles, targetApplyDirtyCount } = await this.inspectApplyChanges(state, snap, snapshotPaths);
        if (overlappingDirtyFiles.length) {
          throw Object.assign(new Error(
            `Source changes overlap Worktree files: ${overlappingDirtyFiles.slice(0, 5).join(', ')}`
          ), { code: 'dirty-target-overlap', overlappingDirtyFiles });
        }
        if (mode === 'apply' && !allowDirtyNonOverlapping && targetApplyDirtyCount) {
          throw Object.assign(new Error(
            `Source repository has ${targetApplyDirtyCount} additional uncommitted path(s). Re-confirm with allowDirtyNonOverlapping=true.`
          ), { code: 'dirty-target-requires-confirm', targetDirtyCount: targetApplyDirtyCount });
        }
      };
      await assertSourceChangesSafe(src);

      if (mode === 'merge') {
        // Refuse if source repository ALREADY has an in-progress merge/rebase/cherry-pick/bisect/sequencer (NEVER abort a user's existing op!)
        for (const stateRef of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
          const existsInProgress = await gitExec(['rev-parse', '-q', '--verify', stateRef], { cwd: src.repoRoot })
            .then(() => true)
            .catch(() => false);
          if (existsInProgress) {
            const err = new Error(`Source repository already has an in-progress Git operation (${stateRef}). Finish or abort it before merging.`);
            err.code = 'source-git-op-in-progress';
            throw err;
          }
        }
        for (const stateDir of ['rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_LOG']) {
          const pOut = await gitExec(['rev-parse', '--git-path', stateDir], { cwd: src.repoRoot }).catch(() => null);
          const relPath = pOut?.stdout?.trim() || '';
          const fullStatePath = relPath ? resolve(src.repoRoot, relPath) : '';
          if (fullStatePath && existsSync(fullStatePath)) {
            const err = new Error(`Source repository already has an in-progress Git operation (${stateDir}). Finish or abort it before merging.`);
            err.code = 'source-git-op-in-progress';
            throw err;
          }
        }
        if (src.dirtyCount > 0) {
          const err = new Error(
            `Source repository has ${src.dirtyCount} uncommitted change(s). Commit or stash them before running git merge, or use "apply" mode instead.`
          );
          err.code = 'dirty-target-for-merge';
          throw err;
        }
        if (snap.baseRef !== snap.baseSha) {
          const err = new Error(
            'Worktree was created from a dirty source snapshot; use "apply" mode so only subagent deltas are applied without duplicating snapshot changes.'
          );
          err.code = 'snapshot-merge-use-apply';
          throw err;
        }
        const msg = (commitMessage || '').trim() || `Tensa: sealed worktree snapshot ${snap.snapshotHash}`;
        const commitEnv = await sourceCommitEnv(src.repoRoot);
        const commitSha = await sealCommit(snap, msg, wtPath, commitEnv);
        const preflight = await mergeTreePreflight(src.repoRoot, src.targetHead, commitSha);
        if (preflight.checked && !preflight.clean) {
          return {
            ok: false,
            outcome: 'conflict',
            mode: 'merge',
            snapshotHash: snap.snapshotHash,
            commitSha,
            sealedRef: '',
            branchName,
            targetHead: src.targetHead,
            abortFailed: false,
            abortAttempted: false,
            conflictFiles: preflight.conflictFiles,
            files: snap.files,
            error: 'Git merge preflight found conflicts.'
          };
        }

        // Re-verify target HEAD/ref and concurrent writers right at the merge write point!
        if (typeof hasConcurrentSourceWriter === 'function' && hasConcurrentSourceWriter(repoCommonDir, src.repoRoot)) {
          const err = new Error('Another non-worktree subagent run started on the source repository before merge.');
          err.code = 'concurrent-source-writer';
          throw err;
        }
        const srcNow = await this.inspectSourceState(sourceCwd);
        if (srcNow.targetHead !== expectedTargetHead || srcNow.targetRef !== expectedTargetRef) {
          const err = new Error('Source repository HEAD or branch changed right before merge. Refresh diff and re-confirm.');
          err.code = 'target-head-drifted';
          throw err;
        }
        if (srcNow.dirtyCount > 0) {
          const err = new Error('Source repository became dirty right before merge.');
          err.code = 'dirty-target-for-merge';
          throw err;
        }

        await gitExec(['update-ref', sealedRef, commitSha], { cwd: wtPath });
        try {
          await gitExec(
            ['merge', '--no-edit', '--commit', '--no-overwrite-ignore', commitSha],
            { cwd: src.repoRoot, env: commitEnv }
          );
        } catch (mergeErr) {
          let abortFailed = false;
          let abortError = '';
          const hasMergeHeadBeforeAbort = await gitExec(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: src.repoRoot })
            .then(() => true)
            .catch(() => false);
          const unmerged = await gitExec(['diff', '--name-only', '--diff-filter=U', '-z'], { cwd: src.repoRoot })
            .catch(() => null);
          const conflictFiles = unmerged?.stdout.split('\0').filter(Boolean) || [];
          if (hasMergeHeadBeforeAbort) {
            try {
              await gitExec(['merge', '--abort'], { cwd: src.repoRoot });
            } catch (abErr) {
              abortFailed = true;
              abortError = abErr?.stderr || abErr?.message || 'git merge --abort failed';
            }
          }
          return {
            ok: false,
            outcome: 'conflict',
            mode: 'merge',
            snapshotHash: snap.snapshotHash,
            commitSha,
            sealedRef,
            branchName,
            targetHead: src.targetHead,
            abortFailed,
            abortAttempted: hasMergeHeadBeforeAbort,
            conflictFiles,
            ...(abortFailed ? { abortError } : {}),
            files: snap.files,
            error: (mergeErr?.stderr || mergeErr?.message || 'Git merge conflict; aborted cleanly to preserve source repository.').trim()
          };
        }

        const mergeHeadStillPresent = await gitExec(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: src.repoRoot })
          .then(() => true)
          .catch(() => false);
        if (mergeHeadStillPresent) {
          let abortErrNote = '';
          try {
            await gitExec(['merge', '--abort'], { cwd: src.repoRoot });
          } catch (abErr) {
            abortErrNote = ` (rollback failed: ${(abErr?.stderr || abErr?.message || '').trim()})`;
          }
          const err = new Error(`Git merge did not complete a commit (check branch mergeOptions)${abortErrNote}.`);
          err.code = 'merge-incomplete';
          throw err;
        }
        await gitExec(['merge-base', '--is-ancestor', commitSha, 'HEAD'], { cwd: src.repoRoot });
        const newHeadOut = await gitExec(['rev-parse', 'HEAD'], { cwd: src.repoRoot });
        await gitExec(['update-ref', '-d', sealedRef], { cwd: wtPath }).catch(() => {});

        return {
          ok: true,
          outcome: 'merged',
          mode: 'merge',
          snapshotHash: snap.snapshotHash,
          commitSha,
          mergeHead: newHeadOut.stdout.trim(),
          targetHead: src.targetHead,
          targetBranch: src.targetBranch,
          branchName,
          files: snap.files
        };
      }

      // mode === 'apply': strict byte-exact working-tree patch (NO --3way fallback; --whitespace=nowarn preserves exact bytes!)
      const patchBufRes = await gitExecBuffer(
        ['diff', '--binary', '--full-index', '--no-textconv', '--no-ext-diff', '--no-color', snap.baseRef, snap.treeHash],
        { cwd: wtPath }
      );
      if (!patchBufRes.stdout.length) {
        return {
          ok: true,
          outcome: 'no_changes',
          mode: 'apply',
          snapshotHash: snap.snapshotHash,
          targetHead: src.targetHead,
          files: []
        };
      }

      mkdirSync(this.paths.runtimeDir, { recursive: true, mode: 0o700 });
      const patchFile = join(this.paths.runtimeDir, `wt-patch-${process.pid}-${randomBytes(4).toString('hex')}.patch`);
      try {
        writeFileSync(patchFile, patchBufRes.stdout, { mode: 0o600 });
        try {
          await gitExec(['apply', '--check', '--whitespace=nowarn', patchFile], { cwd: src.repoRoot });
        } catch (checkErr) {
          return {
            ok: false,
            outcome: 'conflict',
            mode: 'apply',
            snapshotHash: snap.snapshotHash,
            targetHead: src.targetHead,
            files: snap.files,
            error: (checkErr?.stderr || checkErr?.message || 'Patch does not apply cleanly to current source working tree.').trim()
          };
        }
        // Re-verify target HEAD/ref and concurrent writers right at the apply write point!
        if (typeof hasConcurrentSourceWriter === 'function' && hasConcurrentSourceWriter(repoCommonDir, src.repoRoot)) {
          const err = new Error('Another non-worktree subagent run started on the source repository before apply.');
          err.code = 'concurrent-source-writer';
          throw err;
        }
        const srcBeforeApply = await this.inspectSourceState(sourceCwd);
        if (srcBeforeApply.targetHead !== expectedTargetHead || srcBeforeApply.targetRef !== expectedTargetRef) {
          const err = new Error('Source repository HEAD or branch changed right before apply. Refresh diff and re-confirm.');
          err.code = 'target-head-drifted';
          throw err;
        }
        await assertSourceChangesSafe(srcBeforeApply);
        try {
          await gitExec(['apply', '--whitespace=nowarn', patchFile], { cwd: src.repoRoot });
        } catch (applyErr) {
          return {
            ok: false,
            outcome: 'conflict',
            mode: 'apply',
            snapshotHash: snap.snapshotHash,
            targetHead: src.targetHead,
            files: snap.files,
            error: (applyErr?.stderr || applyErr?.message || 'git apply failed cleanly.').trim()
          };
        }
        return {
          ok: true,
          outcome: 'applied',
          mode: 'apply',
          snapshotHash: snap.snapshotHash,
          targetHead: src.targetHead,
          files: snap.files
        };
      } finally {
        try { unlinkSync(patchFile); } catch {}
      }
    }));
  }

  async cleanupWorktree(worktreeRecord, {
    force = false,
    allowMissingOnly = false,
    keepUnmergedBranch = false,
    expectedSnapshotHash = '',
    expectedCleanupHash = '',
    assertSessionIdle = null,
    beforeRemove = null,
    skipHashCheck = false
  } = {}) {
    if (typeof force !== 'boolean') {
      const err = new Error('force must be a boolean.');
      err.code = 'invalid-cleanup-args';
      throw err;
    }
    const wtPath = worktreeRecord.worktree_path || worktreeRecord.worktreePath;
    const repoCommonDir = worktreeRecord.repo_common_dir || worktreeRecord.repoCommonDir;
    const sourceCwd = worktreeRecord.source_cwd || worktreeRecord.sourceCwd;
    const branchName = worktreeRecord.branch_name || worktreeRecord.branchName;
    const prevStatus = worktreeRecord.status || 'active';
    const prevAppliedHash = worktreeRecord.snapshot_hash || worktreeRecord.snapshotHash || '';

    this._pruneWorktreeOps();
    return await this.withRepoLock(repoCommonDir, () => this._withWorktreeOp('cleanup', worktreeRecord, async () => {
      if (typeof assertSessionIdle === 'function') await assertSessionIdle();

      let backupSnap = null;
      let scanFailure = null;
      const { repoCommonDir: currentRepo } = await this.inspectRepoIdentity(sourceCwd);
      if (currentRepo !== realpathSync(repoCommonDir)) {
        throw Object.assign(new Error('Source repository changed before cleanup.'), { code: 'target-repo-mismatch' });
      }
      const dirExists = Boolean(wtPath && lstatSync(wtPath, { throwIfNoEntry: false }));
      if (allowMissingOnly && dirExists) {
        const err = new Error(`Worktree directory "${wtPath}" reappeared before cleanup. Refresh and review changes before deleting.`);
        err.code = 'worktree-reappeared';
        throw err;
      }

      if (dirExists) {
        if (force && !skipHashCheck) {
          if (!expectedSnapshotHash || typeof expectedSnapshotHash !== 'string') {
            throw Object.assign(new Error('请先调用 subagent_read(section:"diff") 获取最新 snapshotHash 与 cleanupHash，再携带 expectedSnapshotHash 与 force=true 重试。'), {
              code: 'snapshot-hash-required'
            });
          }
          if (!expectedCleanupHash || typeof expectedCleanupHash !== 'string') {
            throw Object.assign(new Error('请先调用 subagent_read(section:"diff") 获取最新 cleanupHash，再携带 expectedCleanupHash、expectedSnapshotHash 与 force=true 重试。'), {
              code: 'cleanup-hash-required'
            });
          }
        }
        backupSnap = await this.computeSealedTree(worktreeRecord);
        if (!(force && skipHashCheck)) {
          if (expectedSnapshotHash && backupSnap.snapshotHash !== expectedSnapshotHash) {
            throw Object.assign(new Error(
              `Worktree 快照已变化（expected=${expectedSnapshotHash}, current=${backupSnap.snapshotHash}），请重新调用 subagent_read(section:"diff") 复核后再清理。`
            ), { code: 'snapshot-hash-mismatch', mismatchField: 'snapshotHash' });
          }
          if (expectedCleanupHash && backupSnap.cleanupHash !== expectedCleanupHash) {
            throw Object.assign(new Error(
              'Worktree 待删除忽略文件内容已变化，请重新调用 subagent_read(section:"diff") 获取最新 cleanupHash 后再清理。'
            ), { code: 'snapshot-hash-mismatch', mismatchField: 'cleanupHash' });
          }
        }
        if (!force) {
          const alreadyAppliedExact = (prevStatus === 'applied' || prevStatus === 'merged')
            && prevAppliedHash
            && backupSnap.snapshotHash === prevAppliedHash;
          if (backupSnap.hasUniqueStagedChanges
              || (!alreadyAppliedExact && (backupSnap.files.length > 0 || backupSnap.hasStagedChanges))) {
            const err = new Error(`Worktree has ${backupSnap.files.length || 1} unmerged change(s). Pass force=true with expectedSnapshotHash and expectedCleanupHash after reviewing subagent_read(section:"diff").`);
            err.code = 'worktree-unmerged-changes';
            throw err;
          }
          if (backupSnap.ignoredFileCount > 0) {
            const sample = backupSnap.ignoredFiles.slice(0, 5).join(', ');
            const err = new Error(
              `Worktree contains ${backupSnap.ignoredFileCount} ignored local file(s) (${sample}) that would be permanently deleted. Pass force=true with expectedSnapshotHash and expectedCleanupHash after reviewing subagent_read(section:"diff").`
            );
            err.code = 'worktree-ignored-files';
            err.ignoredFiles = backupSnap.ignoredFiles;
            err.ignoredFileCount = backupSnap.ignoredFileCount;
            err.ignoredFilesTruncated = backupSnap.ignoredFilesTruncated;
            throw err;
          }
        }
      }

      const isSnapshotBaseline = Boolean(backupSnap && backupSnap.baseRef !== backupSnap.baseSha);
      const needsForceRemove = force || prevStatus === 'applied' || prevStatus === 'merged' || isSnapshotBaseline;
      if (dirExists) {
        const forceFlag = needsForceRemove || backupSnap?.hasCopiedUntrackedFiles ? ['--force'] : [];
        beforeRemove?.();
        await gitExec(['worktree', 'remove', ...forceFlag, wtPath], { cwd: sourceCwd });
      } else {
        removeSingleWorktreeRegistration({
          repoCommonDir: currentRepo,
          worktreePath: wtPath,
          branchName,
          paths: this.paths
        });
      }

      // Verify worktree registration is actually gone using canonicalized parent realpaths (handles macOS /var -> /private/var)
      const listOut = await gitExec(['worktree', 'list', '--porcelain'], { cwd: sourceCwd });
      const normWt = canonicalizeMaybeMissing(wtPath);
      const stillRegistered = listOut.stdout
        .split('\n')
        .filter(l => l.startsWith('worktree '))
        .some(l => {
          const p = l.slice('worktree '.length).trim();
          return canonicalizeMaybeMissing(p) === normWt;
        });
      if (stillRegistered) {
        const err = new Error(`Worktree "${wtPath}" is still registered in Git (possibly locked). Unlock or remove manually before archiving.`);
        err.code = 'worktree-still-registered';
        throw err;
      }

      const keptBranch = await (dirExists
        ? removeWorktreeRefs(sourceCwd, branchName, needsForceRemove)
        // Nothing was looked at, so commits made after an earlier merge must not go with the branch.
        : removeWorktreeRefs(sourceCwd, branchName, false, { keepUnmerged: force || keepUnmergedBranch || prevStatus === 'applied' || prevStatus === 'merged' }));
      if (wtPath) {
        try { unlinkSync(this._dependencyManifestPath(wtPath)); } catch {}
      }
      return {
        ok: true, cleaned: true, ...(keptBranch && { keptBranch }), backupSnapshotHash: backupSnap?.snapshotHash || scanFailure?.snapshotHash || '',
        ...(scanFailure && { detail: { scanErrorCode: scanFailure.code } })
      };
    }));
  }

  async _recoverHandoffOps(db, active) {
    const dir = join(this.paths.runtimeDir, 'worktree-ops');
    if (!existsSync(dir)) return;
    assertNoSymlinkPathComponent(this.paths.runtimeDir, 'worktree-ops');
    const sources = new Map(active.map(row => [row.session_id, row]));
    const turnRefs = new Map();
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (!file.isFile() || !/^[a-f0-9]{64}\.jsonl$/.test(file.name)) continue;
      try {
        const path = join(dir, file.name);
        const rows = readFileSync(path,'utf8').trim().split('\n').map(line => JSON.parse(line));
        const last = rows.at(-1);
        if (!last || this._worktreeOpsPath(last.sessionId) !== path) continue;
        if (last.op === 'derive' && ['started','registered','pinning','pinned','accepting','unconfirmed'].includes(last.phase)) {
          const source = sources.get(last.detail.sourceSessionId);
          const started = rows.find(row => row.op === 'derive' && row.phase === 'started' &&
            row.detail?.operationId === last.detail.operationId);
          if (source && started && started.sessionId === last.sessionId && started.worktreePath === last.worktreePath &&
              started.detail.targetRunId === last.detail.targetRunId && started.detail.sourceRunId === last.detail.sourceRunId &&
              !active.some(w => w.session_id === last.sessionId || w.worktree_path === last.worktreePath))
            await reconcileDerivation(this, db, last, source);
        }
        for (const row of rows) {
          if (row.op !== 'turn' || row.phase !== 'pin' || row.sessionId !== last.sessionId) continue;
          const { ref, treeHash, repoCommonDir, runId } = row.detail;
          const wt = sources.get(row.sessionId) ?? (await db.call('getSession', { sessionId: row.sessionId }))?.worktree;
          if (!wt || wt.worktree_path !== row.worktreePath || wt.repo_common_dir !== repoCommonDir ||
              !/^refs\/tensa-turn\/[a-f0-9]{24}\/[SEV]$/.test(ref) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(treeHash)) continue;
          // Most pins were released normally. Enumerate once per repo and compare again on deletion.
          if (!turnRefs.has(repoCommonDir)) {
            const refs = await this.withRepoLock(repoCommonDir, () => gitExec(['--git-dir', repoCommonDir,
              'for-each-ref','--format=%(refname) %(objectname)','refs/tensa-turn/'], { cwd: repoCommonDir }));
            turnRefs.set(repoCommonDir, new Set(refs.stdout.split('\n')));
          }
          if (!turnRefs.get(repoCommonDir).has(ref + ' ' + treeHash)) continue;
          const run = await db.call('getRun', { runId });
          if (run?.sessionId !== row.sessionId || !TERMINAL_RUN_STATUSES.has(run.status)) continue;
          await this.withRepoLock(repoCommonDir, () => gitExec(
            ['--git-dir',repoCommonDir,'update-ref','--no-deref','-d',ref,treeHash], { cwd:repoCommonDir }).catch(() => {}));
        }
      } catch {
        // An unreadable journal or unverifiable identity never authorizes removal.
      }
    }
  }

  async reconcileActiveWorktrees(dbClient) {
    const active = await dbClient.call('listActiveWorktrees');
    await this._recoverHandoffOps(dbClient, active);
    this._pruneWorktreeOps({ removeTemps: true });
    const summary = [];
    const activePaths = [];
    for (const wt of active) {
      const exists = existsSync(wt.worktree_path);
      if (exists) activePaths.push(wt.worktree_path);
      summary.push({
        sessionId: wt.session_id,
        worktreePath: wt.worktree_path,
        exists,
        status: wt.status
      });
    }
    this._pruneDependencyManifests(activePaths);
    return summary;
  }
}
