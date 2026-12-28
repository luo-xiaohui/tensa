import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readSubagentRecursionEnv } from '../shared/env.mjs';
import { getDataPaths } from '../shared/constants.mjs';
import { createDaemonClient } from '../shared/daemon-client.mjs';
import { validRunId } from '../core/run-watch.mjs';

const usage = 'tensa wait <runId...> [--watch] [--mode all|any] [--timeout ms] [--json]';
const codes = new Map(Object.entries({
  settled: 0, snapshot: 0, 'invalid-arguments': 2, 'target-unavailable': 3,
  'daemon-unavailable': 4, 'peer-denied': 5, 'incompatible-daemon': 5,
  timeout: 124, SIGINT: 130, SIGTERM: 143
}));

function parse(args) {
  const ids = [], seen = new Set();
  let mode = 'all', timeoutMs;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (validRunId(arg)) { ids.push(arg); continue; }
    if (seen.has(arg)) return null;
    seen.add(arg);
    if (arg === '--mode') {
      mode = args[++i];
      if (!['all', 'any'].includes(mode)) return null;
    } else if (arg === '--timeout') {
      const value = args[++i];
      if (!/^\d+$/.test(value) || Number(value) > 2147483647) return null;
      timeoutMs = Number(value);
    } else if (!['--json', '--watch', '--help'].includes(arg)) return null;
  }
  if (seen.has('--help')) return { help: true };
  if (!ids.length || ids.length > 16) return null;
  const watch = seen.has('--watch');
  return { mode, runIds: [...new Set(ids)], timeoutMs: timeoutMs ?? (watch ? null : 0), reportProgress: watch };
}

export async function runWait(rawArgs, context = {}) {
  const { stdout = process.stdout, stderr = process.stderr, signals = process,
    paths = context.dataPaths ?? getDataPaths(), createClient = createDaemonClient } = context;
  const json = rawArgs.includes('--json');
  const args = parse(rawArgs);
  const finish = (reason, { results = [], ready = [], pending = [], satisfied = false } = {}) => {
    if (!codes.has(reason)) reason = 'incompatible-daemon';
    const exitCode = codes.get(reason);
    const data = { ok: exitCode === 0, schemaVersion: 1, reason, mode: args?.mode ?? 'all',
      satisfied, results, ready, pending, exitCode };
    stdout.write((json ? JSON.stringify(data) : [reason, ...results.map(r => r.runId + ' ' + r.status)].join('\n')) + '\n');
    return { exitCode, data };
  };
  if (!args) return finish('invalid-arguments');
  if (args.help) { stdout.write(usage + '\n'); return { exitCode: 0 }; }

  if (readSubagentRecursionEnv(context.env).isManagedChild) return finish('peer-denied');
  const deadline = args.timeoutMs ? Date.now() + args.timeoutMs : Infinity;
  const waitId = randomUUID();
  const controller = new AbortController();
  let client, connected = false, watching = false, timer;
  function stop(reason) {
    if (controller.signal.aborted) return;
    if (watching) {
      try { void client.request('runs.watchCancel', { waitId }).catch(() => {}); } catch {}
    }
    controller.abort(reason);
    client?.close();
  }
  const interrupt = () => stop('SIGINT');
  const terminate = () => stop('SIGTERM');
  signals.on('SIGINT', interrupt);
  signals.on('SIGTERM', terminate);
  let offlineSince = null, backoff = 50;
  const retryBudget = now => offlineSince === null ? 15000 : 15000 - (now - offlineSince);
  const onProgress = ({ runId, observed }) => {
    if (observed === true || args.runIds.includes(runId)) {
      offlineSince = null;
      backoff = 50;
    }
    if (!args.reportProgress || !args.runIds.includes(runId) || controller.signal.aborted) return;
    stderr.write((json ? JSON.stringify({ type: 'progress', runId }) : 'Waiting for ' + runId) + '\n');
  };
  async function execute() {
    while (!controller.signal.aborted) {
      const start = Date.now();
      if (start >= deadline) return { reason: 'timeout' };
      const budget = retryBudget(start);
      if (connected && budget <= 0) return { reason: 'daemon-unavailable' };
      try {
        client = createClient(paths, { autoActivate: false, role: 'cli-wait',
          handshakeTimeoutMs: Math.max(1, Math.min(10000, budget, deadline - start)) });
        const hello = await client.connect();
        if (controller.signal.aborted) break;
        if (!hello.capabilities?.watchV1) return { reason: 'incompatible-daemon' };
        if (retryBudget(Date.now()) <= 0) return { reason: 'daemon-unavailable' };
        connected = true;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return { reason: 'timeout' };
        watching = true;
        return await client.watchRuns({ ...args, waitId, timeoutMs: args.timeoutMs ? remaining : args.timeoutMs }, { onProgress });
      } catch (err) {
        if (controller.signal.aborted) break;
        if (['target-unavailable', 'invalid-arguments', 'peer-denied', 'incompatible-daemon'].includes(err.code))
          return { reason: err.code };
        if (['forbidden-method', 'method-not-found'].includes(err.code)) return { reason: 'incompatible-daemon' };
        if (Date.now() >= deadline) return { reason: 'timeout' };
        if (!connected || !['connection-lost', 'daemon-unavailable', 'daemon-stopping', 'ECONNRESET', 'EPIPE'].includes(err.code))
          return { reason: 'daemon-unavailable' };
        offlineSince ??= Date.now();
      } finally {
        watching = false;
        client?.close();
      }
      const before = Date.now();
      if (before >= deadline) return { reason: 'timeout' };
      const remainingBudget = retryBudget(before);
      if (remainingBudget <= 0) return { reason: 'daemon-unavailable' };
      await delay(Math.min(backoff, remainingBudget, deadline - before), undefined, { signal: controller.signal });
      backoff = Math.min(backoff * 2, 1000);
    }
    return { reason: controller.signal.reason };
  }
  try {
    // At the deadline the daemon still needs to read and return its final snapshot.
    // Allow only the in-flight reply to drain; never reconnect beyond the deadline.
    if (args.timeoutMs) timer = setTimeout(() => {
      if (watching) timer = setTimeout(() => stop('timeout'), 50);
      else stop('timeout');
    }, args.timeoutMs);
    const stopped = new Promise(done => controller.signal.addEventListener('abort',
      () => done({ reason: controller.signal.reason }), { once: true }));
    const result = await Promise.race([stopped, execute()]);
    return finish(result.reason, result);
  } finally {
    clearTimeout(timer);
    signals.off('SIGINT', interrupt);
    signals.off('SIGTERM', terminate);
  }
}
