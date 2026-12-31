import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { HANDOFF_LIMITS } from '../shared/handoff-contract.mjs';
import { gitExec } from './worktree-manager.mjs';

const skip = new Set(['.git','.ssh','.aws','.gnupg','.kube','.cache','node_modules','.venv','__pycache__','.next']);
const digest = data => createHash('sha256').update(data).digest('hex');
const budget = (value, max) => Number.isSafeInteger(value) && value >= 0 ? Math.min(value, max) : max;

async function* walk(root, state, prefix = '') {
  for await (const entry of await opendir(join(root,prefix))) {
    if (skip.has(entry.name.toLowerCase())) continue;
    if (--state.entries < 0) { state.partial = true; return; }
    const path = prefix + entry.name;
    if (entry.isDirectory()) yield* walk(root, state, path + '/');
    else if (entry.isFile()) yield path;
    else state.partial = true; // Links are not followed, as in a Git workspace.
    if (state.entries < 0) return;
  }
}

async function gitState(root) {
  const read = async args => (await gitExec(args, { cwd: root })).stdout;
  const head = await read(['rev-parse','--verify','HEAD']).catch(async error => {
    // Unborn branches have no HEAD commit yet.
    if ((await read(['rev-parse','--revs-only','HEAD'])).trim()) throw error;
    return null;
  });
  const index = await read(['ls-files','--stage','-z']);
  const staged = new Map();
  for (const row of index.split('\0').filter(Boolean)) {
    const split = row.indexOf('\t');
    const path = row.slice(split + 1);
    staged.set(path, (staged.get(path) || '') + row.slice(0,split));
  }
  return { head, indexHash: digest(index), staged };
}

export async function captureSharedWorkspaceState(cwd, limits = {}) {
  const maxFiles = budget(limits.maxScanFiles, HANDOFF_LIMITS.maxScanFiles);
  const maxBytes = budget(limits.maxScanBytes, HANDOFF_LIMITS.maxScanBytes);
  const state = { entries: maxFiles * 3 + 32, partial: false };
  const files = new Map(), missing = new Set();
  let bytes = 0, scope = 'non-git', head = null, indexHash = null;
  try {
    let root = await realpath(cwd);
    const top = await gitExec(['rev-parse','--show-toplevel'], { cwd: root }).catch(error => {
      if (error.code !== 128) throw error;
    });
    let paths;
    if (top) {
      root = await realpath(top.stdout.trim());
      scope = 'git';
      const git = await gitState(root);
      ({ head, indexHash } = git);
      const untracked = await gitExec(['ls-files','--others','--exclude-standard','-z'], { cwd: root });
      paths = new Set([...git.staged.keys(), ...untracked.stdout.split('\0').filter(Boolean)]);
      state.index = git.staged;
    } else paths = walk(root, state);
    for await (const path of paths) {
      if (path.split('/').some(part => skip.has(part.toLowerCase()))) continue;
      if (files.size >= maxFiles) { state.partial = true; break; }
      const full = join(root,path);
      const index = state.index?.get(path) || '';
      try {
        if (await realpath(dirname(full)) !== dirname(full)) { state.partial = true; continue; }
        const st = await lstat(full);
        if (!st.isFile() || st.size > maxBytes - bytes) { state.partial = true; continue; }
        const fd = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const hash = createHash('sha256');
          const buf = Buffer.alloc(Math.min(65536, st.size));
          let remaining = st.size;
          while (remaining) {
            const { bytesRead } = await fd.read(buf, 0, Math.min(remaining, buf.length));
            if (!bytesRead) throw new Error('Short workspace read');
            bytes += bytesRead;
            hash.update(buf.subarray(0,bytesRead));
            remaining -= bytesRead;
          }
          const end = await fd.stat();
          if (end.ino !== st.ino || end.ctimeMs !== st.ctimeMs) state.partial = true;
          files.set(path, digest([index,st.mode,hash.digest('hex')].join(':')));
        } finally { await fd.close(); }
      } catch (err) {
        if (err.code === 'ENOENT' && index) {
          missing.add(path);
          files.set(path,digest(index + ':missing'));
        }
        else state.partial = true;
      }
    }
    if (scope === 'git') {
      const end = await gitState(root);
      if (head !== end.head || indexHash !== end.indexHash) state.partial = true;
    }
  } catch { state.partial = true; }
  return { scope, head, indexHash, files, missing, scannedFiles: files.size, scannedBytes: bytes,
    coverage: state.partial ? 'partial' : 'complete' };
}

export function diffSharedWorkspaceStates(before, after) {
  const changes = [];
  // `git init` during the run: the two sides were read differently and cannot be compared file by file.
  if (before.scope !== after.scope) return { coverage: 'partial', headChanged: before.head !== after.head,
    indexChanged: before.indexHash !== after.indexHash, changes };
  const coverage = before.coverage === 'complete' && after.coverage === 'complete'
    ? 'complete' : 'partial';
  for (const path of [...new Set([...before.files.keys(), ...after.files.keys()])].sort()) {
    const a = before.files.get(path), b = after.files.get(path);
    if (a === b || (!a && before.coverage !== 'complete') || (!b && after.coverage !== 'complete')) continue;
    const existed = a && !before.missing.has(path);
    const exists = b && !after.missing.has(path);
    changes.push({ path, status: !existed && exists ? 'A' : existed && !exists ? 'D' : 'M' });
  }
  return { coverage, headChanged: before.head !== after.head, indexChanged: before.indexHash !== after.indexHash, changes };
}
