// Background job store with R1 synchronous spawn/registration critical section,
// atomic persistence, process-group reaping, and B3b-2 revoke hooks.

import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { ToolError } from './errors.mjs';
import { getRunId, isRunRevoked } from './foreground.mjs';
import { loadHostsys } from './hostsys.mjs';
import { OUTPUT_LIMIT } from './output-buffer.mjs';
import {
  groupHasLivingMembers,
  inspectSession,
  nowUs,
  resolveSpawnStartUs,
  pinSpawnStart,
  sessionOptions,
  terminateSession
} from './process-group.mjs';

const MAX_ACTIVE_JOBS = 32;
const JOB_ID_RE = /^[0-9a-f]{32}$/;

function atomicWriteJson(directory, filename, data, hostsys) {
  const bytes = Buffer.from(JSON.stringify(data), 'utf8');
  if (hostsys) {
    let dirFd = null;
    const tmpName = `.mac-agent-job-${randomUUID()}`;
    try {
      dirFd = hostsys.openDir(directory);
      const fd = hostsys.openAt(dirFd, tmpName, 'wronly_excl', 0o600);
      try {
        fchmodSync(fd, 0o600);
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      hostsys.renameAt(dirFd, tmpName, dirFd, filename);
    } finally {
      if (dirFd !== null) {
        try { hostsys.unlinkAt(dirFd, tmpName); } catch {}
        try { closeSync(dirFd); } catch {}
      }
    }
    return;
  }

  const tmpPath = join(directory, `.mac-agent-job-${randomUUID()}`);
  const targetPath = join(directory, filename);
  const fd = openSync(tmpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, targetPath);
  } finally {
    try { unlinkSync(tmpPath); } catch {}
  }
}

export class JobStore {
  constructor(directory, { hostsys = undefined, onJobEnd = null } = {}) {
    this.directory = directory;
    this.hostsys = hostsys !== undefined ? hostsys : loadHostsys();
    this.onJobEnd = onJobEnd;
    this.jobs = new Map();
    this.processes = new Map();
    this.killing = new Set();
    this.closed = false;

    mkdirSync(this.directory, { recursive: true, mode: 0o700 });

    for (const entry of readdirSync(this.directory)) {
      if (!entry.endsWith('.json')) continue;
      const stem = entry.slice(0, -5);
      if (!JOB_ID_RE.test(stem)) continue;
      try {
        const record = JSON.parse(readFileSync(join(this.directory, entry), 'utf8'));
        this.jobs.set(stem, record);
        if (record.status === 'running') {
          this._recordEnd(record, 'interrupted', null);
        }
      } catch {
        // Skip corrupt job record.
      }
    }

    this._monitor = setInterval(() => {
      if (this.closed) return;
      try {
        const ended = this.refresh();
        this._notifyEnded(ended);
      } catch {
        // Keep monitor alive.
      }
    }, 250);
    this._monitor.unref?.();
  }

  _save(record) {
    atomicWriteJson(this.directory, `${record.job_id}.json`, record, this.hostsys);
  }

  _recordEnd(record, status, code) {
    const updated = {
      ...record,
      status,
      exit_code: code,
      ended_at: Date.now() / 1000
    };
    this._save(updated);
    Object.assign(record, updated);
    return {
      runId: record.run_id ?? null,
      jobId: record.job_id,
      status,
      exitCode: code,
      startCallId: record.start_call_id ?? null
    };
  }

  _notifyEnded(events) {
    if (!this.onJobEnd || !events.length) return;
    for (const ev of events) {
      if (ev.runId) {
        try {
          this.onJobEnd(ev.runId, ev.jobId, ev.status, ev.exitCode, ev.startCallId);
        } catch {
          // Isolate callback errors.
        }
      }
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

  refresh() {
    const ended = [];
    for (const [jobId, meta] of [...this.processes.entries()]) {
      if (this.killing.has(jobId)) continue;
      if (meta.starting) continue;
      pinSpawnStart(this.hostsys, meta);
      const { child, pid } = meta;
      const exited = child.exitCode !== null || child.signalCode !== null;
      if (exited && !groupHasLivingMembers(pid, sessionOptions(this.hostsys, meta))) {
        const code = child.exitCode !== null ? child.exitCode : -1;
        const record = this.jobs.get(jobId);
        if (record && record.ended_at === null) {
          ended.push(this._recordEnd(record, 'done', code));
        }
        this.processes.delete(jobId);
      }
    }
    return ended;
  }

  async start(argv, { env, cwd, label = '', runCtx = null, runId = null, callId = null } = {}) {
    const effectiveRunId = runId ?? getRunId(runCtx);
    let ended = [];

    // R1 Synchronous Critical Section: zero `await` between assertLive -> spawn -> processes.set.
    this.assertLive(runCtx);
    if (this.processes.size >= MAX_ACTIVE_JOBS) {
      ended = this.refresh();
      if (this.processes.size >= MAX_ACTIVE_JOBS) {
        throw new ToolError(`All ${MAX_ACTIVE_JOBS} background job slots are in use.`);
      }
    }

    const jobId = randomBytes(16).toString('hex');
    const logPath = join(this.directory, `${jobId}.log`);
    const logFd = openSync(
      logPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600
    );

    const beforeSpawn = nowUs();
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        detached: true,
        stdio: ['ignore', logFd, logFd]
      });
    } catch (err) {
      try { unlinkSync(logPath); } catch {}
      throw err;
    } finally {
      closeSync(logFd);
    }

    const spawned = once(child, 'spawn');
    const startUs = resolveSpawnStartUs(this.hostsys, child.pid, beforeSpawn);

    const record = {
      job_id: jobId,
      pid: child.pid,
      log_path: logPath,
      label,
      status: 'running',
      exit_code: null,
      started_at: Date.now() / 1000,
      ended_at: null,
      run_id: effectiveRunId,
      start_call_id: callId ?? runCtx?.callId ?? runCtx?.call_id ?? null
    };

    const meta = {
      jobId,
      pid: child.pid,
      pgid: child.pid,
      startUs,
      startLowerBoundUs: beforeSpawn,
      starting: true,
      child,
      runId: effectiveRunId,
      escaped: new Map()
    };

    this.jobs.set(jobId, record);
    this.processes.set(jobId, meta);
    this._notifyEnded(ended);
    try {
      await spawned;
      meta.starting = false;
      child.on('error', () => {}); // later signal failures are checked by session inspection
      pinSpawnStart(this.hostsys, meta);
      this._save(record);
    } catch (err) {
      if (!meta.starting) await terminateSession(meta.pid, sessionOptions(this.hostsys, meta));
      this.jobs.delete(jobId);
      this.processes.delete(jobId);
      try { unlinkSync(logPath); } catch {}
      throw err;
    }

    return {
      job_id: record.job_id,
      pid: record.pid,
      log_path: record.log_path
    };
  }

  snapshotActive(runId) {
    const out = [];
    for (const [jobId, meta] of this.processes.entries()) {
      const record = this.jobs.get(jobId);
      if (record && record.run_id === runId && meta.pid) {
        out.push({
          jobId,
          pid: meta.pid,
          pgid: meta.pgid,
          startUs: pinSpawnStart(this.hostsys, meta),
          startLowerBoundUs: meta.startLowerBoundUs,
          escaped: meta.escaped,
          child: meta.child
        });
      }
    }
    return out;
  }

  countLiving(runId) {
    let alive = 0;
    let escaped = 0;
    let unknown = 0;
    for (const [jobId, meta] of this.processes.entries()) {
      const record = this.jobs.get(jobId);
      if (!record || record.run_id !== runId) continue;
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

  markKilledAfterRevoke(runId, jobIds = null) {
    const targetIds = Array.isArray(jobIds)
      ? jobIds
      : [...this.processes.keys()].filter(id => this.jobs.get(id)?.run_id === runId);

    const ended = [];
    let killed = 0;
    let stillAlive = 0;
    let unknown = false;

    for (const jobId of targetIds) {
      const record = this.jobs.get(jobId);
      if (!record || record.run_id !== runId) continue;
      const meta = this.processes.get(jobId);
      if (!meta) {
        if (record.status === 'killed' || record.status === 'done' || record.status === 'interrupted') {
          killed += 1;
        }
        continue;
      }
      const info = inspectSession(meta.pid, sessionOptions(this.hostsys, meta));
      if (meta.starting || info.state === 'unknown') {
        unknown = true;
        continue;
      }
      if (info.state === 'alive' || info.escaped.length) {
        stillAlive += 1;
        continue;
      }
      const code = meta.child.exitCode !== null ? meta.child.exitCode : (meta.child.signalCode ? -1 : null);
      ended.push(this._recordEnd(record, 'killed', code));
      this.processes.delete(jobId);
      killed += 1;
    }

    this._notifyEnded(ended);
    return { killed, stillAlive, unknown };
  }

  static view(record) {
    const end = record.ended_at;
    const elapsed = (end === null ? Date.now() / 1000 : end) - record.started_at;
    return {
      ...record,
      elapsed_sec: Math.round(Math.max(0, elapsed) * 1000) / 1000
    };
  }

  lookup(jobId, { runId = null } = {}) {
    const record = this.jobs.get(jobId);
    if (!record) {
      throw new ToolError('Unknown background job.');
    }
    if (runId !== null && record.run_id !== runId) {
      throw new ToolError('Unknown background job.');
    }
    return record;
  }

  status(jobId, tailLines = 80, { runId = null } = {}) {
    const ended = this.refresh();
    this._notifyEnded(ended);
    const record = JobStore.view(this.lookup(jobId, { runId }));

    let tail = '';
    let logTruncated = false;
    let fd = null;
    try {
      fd = openSync(record.log_path, fsConstants.O_RDONLY);
      const size = fstatSync(fd).size;
      const start = Math.max(0, size - OUTPUT_LIMIT);
      const readLen = size - start;
      const buf = Buffer.allocUnsafe(readLen);
      let offset = 0;
      while (offset < readLen) {
        const n = readSync(fd, buf, offset, readLen - offset, start + offset);
        if (n === 0) break;
        offset += n;
      }
      const text = buf.subarray(0, offset).toString('utf8');
      const lines = text.length === 0 ? [] : text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
      tail = lines.slice(-tailLines).join('\n');
      logTruncated = size > OUTPUT_LIMIT || lines.length > tailLines;
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch {}
      }
    }

    return {
      ...record,
      tail,
      log_truncated: logTruncated
    };
  }

  async kill(jobId, { runId = null } = {}) {
    const record = this.lookup(jobId, { runId });
    const meta = this.processes.get(jobId);
    const ended = [];

    if (meta) {
      this.killing.add(jobId);
      try {
        const code = await terminateSession(meta.pid, sessionOptions(this.hostsys, meta));
        if (this.processes.get(jobId) === meta && !meta.starting &&
            !groupHasLivingMembers(meta.pid, sessionOptions(this.hostsys, meta))) {
          if (record.ended_at === null) {
            ended.push(this._recordEnd(record, 'killed', code));
          }
          this.processes.delete(jobId);
        }
      } finally {
        this.killing.delete(jobId);
      }
    }

    this._notifyEnded(ended);
    return JobStore.view(record);
  }

  list(limit = 20, { runId = null } = {}) {
    const ended = this.refresh();
    this._notifyEnded(ended);
    let rows = [...this.jobs.values()];
    if (runId !== null) {
      rows = rows.filter(row => row.run_id === runId);
    }
    rows.sort((a, b) => b.started_at - a.started_at);
    return {
      jobs: rows.slice(0, limit).map(r => JobStore.view(r))
    };
  }

  async close() {
    this.closed = true;
    clearInterval(this._monitor);
    await Promise.all([...this.processes.keys()].map(jobId => this.kill(jobId)));
  }
}
