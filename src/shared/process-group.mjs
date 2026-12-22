import { setTimeout as delay } from 'node:timers/promises';

export function assertRunNotAborted(signal) {
  if (signal?.aborted) {
    throw Object.assign(new Error('Run aborted before dispatch.'), { code: 'aborted' });
  }
}

export function isProcessGroupAlive(pgid) {
  if (process.platform === 'win32' || !Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

export async function terminateProcessGroup(pgid, {
  signals = [['SIGTERM', 5000], ['SIGKILL', 2000]],
  child = null
} = {}) {
  const alive = process.platform === 'win32' && child
    ? () => Boolean(child.pid && child.exitCode === null && child.signalCode === null)
    : () => isProcessGroupAlive(pgid);
  for (const [signal, waitMs] of signals) {
    if (!alive()) return true;
    try {
      if (process.platform === 'win32' && child) child.kill(signal);
      else process.kill(-pgid, signal);
    } catch {}
    const deadline = Date.now() + waitMs;
    while (alive() && Date.now() < deadline) await delay(50);
  }
  return !alive();
}

export async function within(promise, ms, fallback = false) {
  let timer;
  try {
    return await Promise.race([promise, new Promise(resolve => {
      timer = setTimeout(() => resolve(fallback), ms);
    })]);
  } finally { clearTimeout(timer); }
}

export function monitorProcessCancellation(proc, signal, signals, { graceful, graceMs = 3000 } = {}) {
  let result;
  let resolveCancellation;
  const finished = new Promise(resolve => { resolveCancellation = resolve; });
  const abort = () => {
    result ??= (async () => {
      if (graceful) {
        try { await within(Promise.resolve().then(graceful), graceMs); } catch {}
      }
      return terminateProcessGroup(proc.pid, { signals, child: proc });
    })().then(dead => {
      const outcome = { status: dead ? 'interrupted' : 'cancel_unconfirmed' };
      resolveCancellation(outcome);
      return outcome;
    });
    return result;
  };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) void abort();
  return {
    abort,
    finished,
    get requested() { return Boolean(result); },
    dispose() { signal?.removeEventListener('abort', abort); }
  };
}
