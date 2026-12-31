import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { getPluginRoot } from '../shared/constants.mjs';
import { within } from '../shared/process-group.mjs';

const INITIAL_RESTART_MS = 100;
const MAX_RESTART_MS = 5000;
const CLOSE_TIMEOUT_MS = 3000;

// call() waits for the replacement worker. Only an explicit null is proof
// of absence. Never retry the write or infer rollback from a second failure.
export async function lookupRunAfterAcceptError(db, runId) {
  try {
    return await within(db.call('getRun', { runId, includeWakeTransfer: true }), 10_000);
  } catch {
    return false;
  }
}

function workerExited(message, cause) {
  return Object.assign(new Error(message, { cause }), { code: 'db-worker-exited' });
}

export class DbClient {
  constructor({ dbPath, backupsDir, workerPath = null }) {
    this.dbPath = dbPath;
    this.backupsDir = backupsDir;
    this.workerPath = workerPath || this._resolveWorkerPath();
    this.worker = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.closing = null;
    this.starting = null;
    this.restart = null;
    this.restartDelay = INITIAL_RESTART_MS;
  }

  _resolveWorkerPath() {
    const root = getPluginRoot();
    const bundled = join(root, 'dist', 'db-worker.mjs');
    if (existsSync(bundled)) return bundled;
    return join(root, 'src', 'db', 'worker.mjs');
  }

  async start() {
    if (this.closing) throw workerExited('DB worker is closing.');
    if (this.starting) return this.starting;
    if (this.worker) return;
    if (this.restart) return this.restart.promise;
    this.closed = false;
    const starting = this._spawn();
    this.starting = starting;
    try {
      await starting;
    } finally {
      if (this.starting === starting) this.starting = null;
    }
  }

  _spawn() {
    return new Promise((resolveReady, rejectReady) => {
      let worker;
      try {
        worker = new Worker(this.workerPath, {
          workerData: { dbPath: this.dbPath, backupsDir: this.backupsDir }
        });
      } catch (cause) {
        rejectReady(workerExited(`DB worker could not start: ${cause.message}`, cause));
        this._scheduleRestart();
        return;
      }
      this.worker = worker;
      const lostWorker = err => {
        if (this.worker !== worker) return;
        this.worker = null;
        rejectReady(err);
        this._rejectPending(err);
        // A newer database stays newer. Trying again cannot help.
        if (err.code !== 'schema-version-too-new') this._scheduleRestart();
      };
      worker.on('message', msg => {
        if (this.worker !== worker) return;
        if (msg?.ready) {
          resolveReady();
          return;
        }
        const req = this.pending.get(msg?.id);
        if (!req) return;
        this.pending.delete(msg.id);
        if (msg.ok) {
          this.restartDelay = INITIAL_RESTART_MS;
          req.resolve(msg.result);
        } else {
          const err = new Error(msg.error?.message || 'DB worker error');
          err.code = msg.error?.code || 'db-error';
          if (msg.error?.conflict) err.conflict = msg.error.conflict;
          req.reject(err);
        }
      });
      worker.on('error', cause => lostWorker(cause?.code === 'schema-version-too-new' ? cause
        : workerExited(`DB worker failed: ${cause.message}`, cause)));
      worker.on('exit', code => lostWorker(workerExited(`DB worker exited (code=${code}).`)));
    });
  }

  _rejectPending(err) {
    for (const req of this.pending.values()) req.reject(err);
    this.pending.clear();
  }

  _scheduleRestart() {
    if (this.closing || this.closed || this.restart) return;
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(() => {
      this.restart = null;
      this.start().then(resolve, reject);
    }, this.restartDelay);
    timer.unref();
    promise.catch(() => {});
    this.restart = { promise, timer, reject };
    this.restartDelay = Math.min(MAX_RESTART_MS, this.restartDelay * 2);
  }

  async call(method, params = {}) {
    if (this.closing || this.closed) throw workerExited('DB worker is closed or closing.');
    const ready = this.starting || this.restart?.promise;
    if (ready) await ready;
    if (!this.worker || this.closing || this.closed) {
      throw workerExited('DB worker is not running.');
    }
    return this._request(this.worker, method, params);
  }

  _request(worker, method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolveCall, rejectCall) => {
      this.pending.set(id, { resolve: resolveCall, reject: rejectCall });
      try {
        worker.postMessage({ id, method, params });
      } catch (err) {
        this.pending.delete(id);
        rejectCall(err);
      }
    });
  }

  async close() {
    if (this.closing) return this.closing;
    if (this.closed) return;
    this.closed = true;
    const closedError = workerExited('DB worker closed.');
    if (this.restart) {
      clearTimeout(this.restart.timer);
      this.restart.reject(closedError);
      this.restart = null;
    }
    this.restartDelay = INITIAL_RESTART_MS;
    const worker = this.worker;
    if (!worker) return;
    let timer;
    const deadline = new Promise(resolve => { timer = setTimeout(resolve, CLOSE_TIMEOUT_MS); });
    this.closing = (async () => {
      if (!this.starting) {
        await Promise.race([this._request(worker, 'close').catch(() => {}), deadline]);
      }
      const terminated = worker.terminate().catch(() => {});
      await Promise.race([terminated, deadline]);
    })();
    try {
      await this.closing;
    } finally {
      clearTimeout(timer);
      this._rejectPending(closedError);
      this.worker = null;
      this.closing = null;
    }
  }
}
