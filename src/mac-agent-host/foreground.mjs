// Foreground process runner with R1 zero-await synchronous spawn/registration critical section
// and hostsys-backed $SUBAGENT_SHOTS harvesting.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { ToolError } from './errors.mjs';
import { loadHostsys } from './hostsys.mjs';
import { BoundedOutput, OUTPUT_LIMIT } from './output-buffer.mjs';
import {
  groupHasLivingMembers,
  inspectSession,
  nowUs,
  resolveSpawnStartUs,
  pinSpawnStart,
  sessionOptions,
  terminateSession
} from './process-group.mjs';

const SHOT_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const SHOT_MAX_BYTES = 20 * 1024 * 1024;
const SHOT_MAX_SCAN = 32;
const SHOT_MAX_RESULTS = 8;

export function isRunRevoked(runCtx) {
  if (!runCtx) return false;
  if (runCtx.revoked === true) return true;
  if (typeof runCtx.revokedEvent?.isSet === 'function' && runCtx.revokedEvent.isSet()) return true;
  if (runCtx.signal?.aborted === true) return true;
  return false;
}

export function getRunId(runCtx) {
  if (!runCtx) return null;
  return runCtx.runId ?? runCtx.run_id ?? null;
}

export function prepareCaptureDirectory(runCtx, command) {
  if (!runCtx) return null;
  const readOnly = Boolean(runCtx.readOnly ?? runCtx.read_only);
  const cwd = runCtx.cwd;
  const outboxDir = runCtx.outboxDir ?? runCtx.outbox_dir;
  if (readOnly || !cwd || !outboxDir || typeof command !== 'string' || !command.includes('SUBAGENT_SHOTS')) {
    return null;
  }
  return mkdtempSync(join(cwd, 'subagent-shots-'));
}

function readExactBytes(fd, size) {
  const buf = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const n = readSync(fd, buf, offset, size - offset, null);
    if (n === 0) break;
    offset += n;
  }
  return offset === size ? buf : null;
}

export function harvestScreenshots(folder, startedMs, { hostsys = undefined } = {}) {
  const found = [];
  if (!folder) return found;
  const sys = hostsys !== undefined ? hostsys : loadHostsys();
  const folderName = basename(folder);

  if (sys) {
    let dirFd = null;
    try {
      dirFd = sys.openDir(folder);
      const names = sys.listDirAt(dirFd);
      const limit = Math.min(names.length, SHOT_MAX_SCAN);
      for (let i = 0; i < limit && found.length < SHOT_MAX_RESULTS; i++) {
        const name = names[i];
        if (!name || name.startsWith('.') || !SHOT_EXTS.has(extname(name).toLowerCase())) {
          continue;
        }
        let fd = null;
        try {
          fd = sys.openAt(dirFd, name, 'rdonly_nonblock');
          const info = fstatSync(fd);
          if (!info.isFile() || info.nlink !== 1 || info.size <= 0 || info.size > SHOT_MAX_BYTES) {
            continue;
          }
          const createdMs = info.birthtimeMs || info.ctimeMs;
          if (createdMs < startedMs) {
            continue;
          }
          const data = readExactBytes(fd, info.size);
          if (data) {
            found.push({
              path: `${folderName}/${name}`,
              sha256: createHash('sha256').update(data).digest('hex')
            });
          }
        } catch {
          // Skip unreadable / symlink / race-removed entries.
        } finally {
          if (fd !== null) {
            try { closeSync(fd); } catch {}
          }
        }
      }
    } catch {
      return found;
    } finally {
      if (dirFd !== null) {
        try { closeSync(dirFd); } catch {}
      }
    }
    return found;
  }

  // Fallback when hostsys is unavailable (e.g. non-darwin).
  try {
    const dirInfo = lstatSync(folder);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return found;
    const names = readdirSync(folder).slice(0, SHOT_MAX_SCAN);
    for (const name of names) {
      if (found.length >= SHOT_MAX_RESULTS) break;
      if (!name || name.startsWith('.') || !SHOT_EXTS.has(extname(name).toLowerCase())) continue;
      let fd = null;
      try {
        fd = openSync(
          join(folder, name),
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
        );
        const info = fstatSync(fd);
        if (!info.isFile() || info.nlink !== 1 || info.size <= 0 || info.size > SHOT_MAX_BYTES) {
          continue;
        }
        const createdMs = info.birthtimeMs || info.ctimeMs;
        if (createdMs < startedMs) continue;
        const data = readExactBytes(fd, info.size);
        if (data) {
          found.push({
            path: `${folderName}/${name}`,
            sha256: createHash('sha256').update(data).digest('hex')
          });
        }
      } catch {
        // Ignore bad entries.
      } finally {
        if (fd !== null) {
          try { closeSync(fd); } catch {}
        }
      }
    }
  } catch {
    return found;
  }
  return found;
}

export class Foreground {
  constructor({ hostsys = undefined, pipeGraceMs = 2000 } = {}) {
    this.pipeGraceMs = pipeGraceMs;
    this.hostsys = hostsys !== undefined ? hostsys : loadHostsys();
    this.active = new Map();
    this.closed = false;
    this._monitor = setInterval(() => {
      for (const [child, meta] of this.active) {
        if (child.exitCode === null && child.signalCode === null) {
          pinSpawnStart(this.hostsys, meta);
          continue;
        }
        try {
          this._reap(meta);
        } catch {
          // Keep the entry for the next scan if native inspection failed.
        }
      }
    }, 250);
    this._monitor.unref();
  }

  _reap(meta) {
    if (!meta.onCancel && !groupHasLivingMembers(meta.pid, sessionOptions(this.hostsys, meta))) {
      this.active.delete(meta.child);
    }
  }

  assertLive(runCtx) {
    if (this.closed) {
      throw new ToolError('The service is stopping.');
    }
    if (isRunRevoked(runCtx)) {
      throw new ToolError('Run credential revoked; stop immediately.');
    }
  }

  async run(
    argv,
    {
      timeout = 60,
      env,
      cwd,
      stdin = null,
      runCtx = null,
      runId = null,
      headOnly = false,
      outputLimit = OUTPUT_LIMIT
    } = {}
  ) {
    const startedPerf = performance.now();
    const effectiveRunId = runId ?? getRunId(runCtx);
    const output = new BoundedOutput({ headOnly, limit: outputLimit });

    // R1 Synchronous Critical Section: zero `await` between assertLive -> spawn -> active.set.
    this.assertLive(runCtx);
    const startLowerBoundUs = nowUs();
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      detached: true,
      stdio: [stdin !== null ? 'pipe' : 'ignore', 'pipe', 'pipe']
    });
    const meta = {
      pid: child.pid,
      pgid: child.pid,
      startLowerBoundUs,
      startUs: resolveSpawnStartUs(this.hostsys, child.pid, startLowerBoundUs),
      child,
      runId: effectiveRunId,
      cancelled: false,
      escaped: new Map(),
      onCancel: null
    };
    this.active.set(child, meta);

    let timedOut = false;
    let termination;
    const terminate = () => termination ??= terminateSession(meta.pid, sessionOptions(this.hostsys, meta))
      .finally(() => meta.onTerminated?.());
    meta.terminate = terminate;

    try {
      const exitCode = await new Promise((resolveExit, rejectExit) => {
        let settled = false;
        let pipeTimer;
        let timeoutTimer = null;
        let revokeTimer = null;
        let abortHandler = null;

        const cleanupTimers = () => {
          clearTimeout(pipeTimer);
          if (timeoutTimer) clearTimeout(timeoutTimer);
          if (revokeTimer) clearInterval(revokeTimer);
          if (abortHandler && runCtx?.signal) {
            runCtx.signal.removeEventListener('abort', abortHandler);
          }
          meta.onCancel = null;
          meta.onTerminated = null;
        };

        const finish = (code, signal, error) => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          if (error) rejectExit(new ToolError(`Failed to spawn command: ${error.message}`, { cause: error }));
          else resolveExit(code ?? (signal ? -1 : 0));
        };

        // close waits for every inherited pipe, even after the leader has exited.
        meta.onTerminated = () => {
          if (settled) return;
          pipeTimer = setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish(child.exitCode ?? -1, child.signalCode);
          }, this.pipeGraceMs);
        };

        const triggerCancel = () => {
          meta.cancelled = true;
          return terminate();
        };

        meta.onCancel = triggerCancel;

        if (runCtx?.signal) {
          abortHandler = () => triggerCancel();
          if (runCtx.signal.aborted) {
            triggerCancel();
          } else {
            runCtx.signal.addEventListener('abort', abortHandler, { once: true });
          }
        }

        if (runCtx) {
          revokeTimer = setInterval(() => {
            if (this.closed || meta.cancelled || isRunRevoked(runCtx)) {
              triggerCancel();
            }
          }, 100);
          revokeTimer.unref?.();
        }

        timeoutTimer = setTimeout(() => {
          if (!meta.cancelled) {
            timedOut = true;
          }
          void terminate();
        }, Math.max(0, timeout * 1000));
        timeoutTimer.unref?.();

        if (stdin !== null && child.stdin) {
          child.stdin.on('error', () => {});
          child.stdin.end(stdin);
        }

        child.stdout?.on('data', chunk => output.add(chunk));
        child.stderr?.on('data', chunk => output.add(chunk));

        child.once('error', error => finish(null, null, error));
        child.once('close', finish);
      });

      const { text, omitted } = output.result();
      const result = {
        exit_code: exitCode,
        elapsed_sec: Math.round(((performance.now() - startedPerf) / 1000) * 1000) / 1000,
        output: text,
        omitted_bytes: omitted,
        timed_out: timedOut
      };
      if (meta.cancelled) {
        result.cancelled = true;
      }
      return result;
    } finally {
      if (termination || (child.exitCode === null && child.signalCode === null)) await terminate();
      this._reap(meta);
    }
  }

  snapshotAndMarkCancelled(runId) {
    const matched = [];
    for (const meta of this.active.values()) {
      if (meta.runId === runId) {
        meta.cancelled = true;
        if (typeof meta.onCancel === 'function') {
          try { meta.onCancel(); } catch {}
        }
        matched.push({
          pid: meta.pid,
          pgid: meta.pgid,
          startUs: pinSpawnStart(this.hostsys, meta),
          startLowerBoundUs: meta.startLowerBoundUs,
          escaped: meta.escaped,
          child: meta.child
        });
      }
    }
    return matched;
  }

  countLiving(runId) {
    let alive = 0;
    let escaped = 0;
    let unknown = 0;
    for (const meta of this.active.values()) {
      if (meta.runId !== runId) continue;
      const info = inspectSession(meta.pid, sessionOptions(this.hostsys, meta));
      if (info.state === 'unknown') {
        unknown += 1;
      } else if (info.state === 'alive') {
        alive += 1;
      }
      escaped += info.escaped.length;
    }
    return { alive, escaped, unknown };
  }

  async close() {
    this.closed = true;
    clearInterval(this._monitor);
    const entries = [...this.active.values()];
    await Promise.all(entries.map(async meta => {
      meta.cancelled = true;
      if (meta.onCancel) await meta.onCancel();
      else if (meta.terminate) await meta.terminate();
      else await terminateSession(meta.pid, sessionOptions(this.hostsys, meta));
      this._reap(meta);
    }));
  }
}
