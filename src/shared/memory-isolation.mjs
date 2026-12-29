import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { unescape as unquote } from 'node:querystring';

// Trusted derivation metadata only. Never accept a client-supplied session snapshot.
export const MEMORY_SOURCE = Symbol('memorySource');

function matches(path) {
  const parts = path.toLowerCase().split('/').filter(p => p && p !== '.');
  return parts.some((p, i) => p === 'blind' || p === 'blind-judge' ||
    /^study-notes(?:-[^/\\-]+(?:-[^/\\-]+)*)?-builds$/.test(p) ||
    (['.claude', '.agents'].includes(p) && parts[i + 1] === 'skills' && parts[i + 3] === 'builds'));
}

// Keep '..' until the preceding symlink has been resolved. For missing tails,
// walk back to an existing ancestor and append the unresolved components.
function canonical(path, depth = 0) {
  if (depth > 40) throw new Error('Too many links');
  const absolute = isAbsolute(path) ? path : process.cwd() + '/' + path;
  const parts = absolute.split('/').filter(p => p && p !== '.');
  const tail = [];
  for (;;) {
    const prefix = '/' + parts.join('/');
    try {
      const root = realpathSync.native(prefix);
      // A missing component followed by '..' can lead back to an existing link.
      const back = tail.indexOf('..');
      if (back !== -1) {
        return canonical([resolve(root, ...tail.slice(0, back + 1)), ...tail.slice(back + 1)].join('/'), depth + 1);
      }
      return resolve(root, ...tail);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      try {
        if (lstatSync(prefix).isSymbolicLink()) {
          const target = readlinkSync(prefix);
          return canonical([isAbsolute(target) ? target : dirname(prefix) + '/' + target, ...tail].join('/'), depth + 1);
        }
      } catch (linkError) {
        if (linkError.code !== 'ENOENT') throw linkError;
      }
      if (!parts.length) throw err;
      tail.unshift(parts.pop());
    }
  }
}

export function isBlindOrBuildPath(raw) {
  if (!raw) return false;
  try {
    // URL.pathname would erase dot segments before the lexical check.
    const paths = raw.startsWith('file://')
      ? [unquote(raw.replace(/^file:\/\/[^/?#]*/, '').split(/[?#]/)[0])]
      : new Set([raw, unquote(raw)]);
    for (const path of paths) {
      const expanded = path.replace(/^~(?=\/|$)/, () => homedir());
      if (expanded && (matches(expanded) || matches(canonical(expanded)))) return true;
    }
    return false;
  } catch { return true; }
}

export function hasBlindPath(session, ...paths) {
  for (const s of [session, session?.startFingerprint, session?.worktree]) {
    if (s) paths.push(s.cwd, s.rawCwd, s.effectiveCwd, s.launchEffectiveCwd, s.worktreePath, s.sourceCwd, s.source_cwd, s.worktree_path);
  }
  return [...new Set(paths)].some(isBlindOrBuildPath);
}

function policy(backend, isolationReason) {
  const memoryIsolated = isolationReason !== 'none';
  const memoryIsolation = !memoryIsolated ? 'none' : backend === 'gemini-desktop' ? 'soft' : 'hard';
  return { memoryIsolated, isolationReason, memoryIsolation };
}

export function readIsolation(fp = {}, backend = fp?.backend) {
  if (fp && typeof fp === 'object' && !Array.isArray(fp)) {
    const keys = ['memoryIsolated', 'isolationReason', 'memoryIsolation'];
    if (!keys.some(k => Object.hasOwn(fp, k))) return policy(backend, 'none');
    const expected = policy(backend, fp.isolationReason);
    if (['none', 'explicit', 'auto-path', 'inherited'].includes(fp.isolationReason) &&
        keys.every(k => expected[k] === fp[k])) return expected;
  }
  throw Object.assign(new Error('Invalid memory isolation fingerprint.'), { code: 'memory-isolation-invalid' });
}

export function resolveIsolation({ backend, session, source, fork = false, isolateMemory, paths = [], autoPath = false }) {
  const origin = session || source;
  const saved = readIsolation(origin && Object.hasOwn(origin, 'startFingerprint')
    ? origin.startFingerprint : origin || {}, origin?.backend);
  const otherSource = session && source && session.sessionId !== source.sessionId ? source : null;
  const requiresIsolation = otherSource && (readIsolation(otherSource.startFingerprint, otherSource.backend).memoryIsolated ||
    hasBlindPath(otherSource));
  const blind = autoPath || hasBlindPath(origin, ...paths);
  if (!fork && saved.memoryIsolated && isolateMemory === false) {
    throw Object.assign(new Error('Memory isolation is frozen for this session and its derivatives.'),
      { code: 'memory-isolation-downgrade' });
  }
  if (session) {
    if (!saved.memoryIsolated && (requiresIsolation || blind || (!fork && isolateMemory === true))) {
      throw Object.assign(new Error('Omit sessionId and pass cwd and isolateMemory: true to create a fresh session.'),
        { code: 'memory-isolation-requires-fresh' });
    }
    return fork && saved.memoryIsolated ? policy(session.backend, 'inherited') : saved;
  }
  return policy(backend, blind ? 'auto-path' : saved.memoryIsolated ? 'inherited' : isolateMemory === true ? 'explicit' : 'none');
}

// Older owners cannot report whether a referenced session is isolated. Treat
// continuations as requiring the capability before sending any task content.
export function assertMemoryIsolationCapability(capabilities, method, params) {
  if (capabilities?.memoryIsolationV1 === true) return;
  if (method === 'ui.rpc') {
    method = params?.method;
    params = params?.params;
  }
  if (method === 'subagent_run') {
    if (!['run', 'enqueue', 'steer', 'enqueue_resume'].includes(params?.operation ?? 'run')) return;
  } else if (!['subagent_fork', 'runs.start', 'runs.fork', 'runs.enqueue', 'runs.steer',
    'runs.queue.retry', 'runs.queue.update'].includes(method)) return;

  const p = params ?? {};
  const cwd = String(p.cwd ?? '').trim();
  if (p.isolateMemory === true || p.memoryIsolated === true || p.sessionId ||
      p.worktreeFromSessionId || p.worktreeFromRunId || p.handoffSourceRunId ||
      p.retryOfSessionId || p.retryOfRunId || p.quotaOriginRunId ||
      hasBlindPath(p, cwd, cwd && resolve(cwd))) {
    throw Object.assign(new Error('当前服务版本不支持记忆隔离，请更新并重启服务。'),
      { code: 'memory-isolation-backend-incompatible' });
  }
}
