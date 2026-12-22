import { kernelProcessInfo } from '../../shared/peer-auth.mjs';

const fnIds = new WeakMap();
let nextFnId = 1;
function fnId(fn) {
  if (typeof fn !== 'function') return 'none';
  let id = fnIds.get(fn);
  if (!id) {
    id = nextFnId++;
    fnIds.set(fn, id);
  }
  return String(id);
}

function sampleProcessIdentity(identity, { probeInfo = kernelProcessInfo, killFn = process.kill } = {}) {
  const pid = identity?.pid;
  const expectedStartUs = identity?.startUs;
  const expectedUid = identity?.uid;
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { state: 'unknown', observedStartUs: null };
  }
  let info = null;
  try {
    info = typeof probeInfo === 'function' ? probeInfo(pid) : null;
  } catch {
    return { state: 'unknown', observedStartUs: null };
  }
  if (info && typeof info === 'object' && Number.isSafeInteger(info.startUs) && info.startUs > 0) {
    if (expectedUid != null && Number.isInteger(info.uid) && info.uid !== expectedUid) {
      return { state: 'replaced', observedStartUs: info.startUs };
    }
    if (Number.isSafeInteger(expectedStartUs) && expectedStartUs > 0) {
      return info.startUs === expectedStartUs
        ? { state: 'alive', observedStartUs: info.startUs }
        : { state: 'replaced', observedStartUs: info.startUs };
    }
    return { state: 'alive', observedStartUs: info.startUs };
  }
  try {
    killFn(pid, 0);
    // Process exists, but kernel metadata/startUs was unavailable.
    return { state: 'unknown', observedStartUs: null };
  } catch (err) {
    if (err?.code === 'ESRCH') {
      return { state: 'exited', observedStartUs: null };
    }
    return { state: 'unknown', observedStartUs: null };
  }
}

/**
 * Probes whether a process with the given `(pid, startUs, uid?)` identity is still alive,
 * exited, replaced by PID reuse, or unknown (permission/addon failure).
 *
 * @returns {'alive' | 'exited' | 'replaced' | 'unknown'}
 */
export function probeProcessIdentity(identity, { probeInfo = kernelProcessInfo, killFn = process.kill } = {}) {
  return sampleProcessIdentity(identity, { probeInfo, killFn }).state;
}

// Shared pollers keyed by `(pid, startUs, uid, probeInfo, killFn)` so concurrent runs
// watching the same process share a single 400ms timer and a single probe per tick.
const sharedPollers = new Map();

function pollerKey(identity, probeInfo, killFn) {
  const pid = identity?.pid ?? '';
  const startUs = identity?.startUs ?? '';
  const uid = identity?.uid ?? '';
  return `${pid}:${startUs}:${uid}:${fnId(probeInfo)}:${fnId(killFn)}`;
}

/**
 * Watches a process identity on a shared background timer (default 400ms, `.unref()`).
 * Invokes `onChange({ state, pid, startUs, observedStartUs })` once `confirmCount` (default 2)
 * consecutive definite `'exited'` or `'replaced'` samples are observed.
 */
export function watchProcessIdentity(
  identity,
  {
    onChange,
    signal,
    intervalMs = 400,
    confirmCount = 2,
    probeInfo = kernelProcessInfo,
    killFn = process.kill
  } = {}
) {
  if (signal?.aborted) {
    return { stop() {} };
  }
  const pid = identity?.pid;
  const startUs = identity?.startUs ?? 0;
  const uid = identity?.uid;
  const requiredConfirm = Number.isInteger(confirmCount) && confirmCount >= 1 ? confirmCount : 2;
  const periodMs = Number.isFinite(intervalMs) && intervalMs >= 10 ? intervalMs : 400;
  const key = pollerKey({ pid, startUs, uid }, probeInfo, killFn);

  let poller = sharedPollers.get(key);
  if (!poller) {
    poller = {
      key,
      pid,
      startUs,
      uid,
      probeInfo,
      killFn,
      intervalMs: periodMs,
      watchers: new Set(),
      timer: null
    };
    const tick = () => {
      if (poller.watchers.size === 0) return;
      const sample = sampleProcessIdentity(
        { pid: poller.pid, startUs: poller.startUs, uid: poller.uid },
        { probeInfo: poller.probeInfo, killFn: poller.killFn }
      );
      const definiteDead = sample.state === 'exited' || sample.state === 'replaced';
      for (const watcher of [...poller.watchers]) {
        if (watcher.stopped) continue;
        if (definiteDead) {
          watcher.consecutive += 1;
          if (watcher.consecutive >= watcher.confirmCount) {
            watcher.stop();
            try {
              watcher.onChange?.({
                state: sample.state,
                pid: poller.pid,
                startUs: poller.startUs,
                observedStartUs: sample.observedStartUs
              });
            } catch {}
          }
        } else {
          watcher.consecutive = 0;
        }
      }
    };
    poller.timer = setInterval(tick, periodMs);
    poller.timer.unref?.();
    sharedPollers.set(key, poller);
  }

  let stopped = false;
  const watcher = {
    onChange,
    confirmCount: requiredConfirm,
    consecutive: 0,
    get stopped() { return stopped; },
    stop() {
      if (stopped) return;
      stopped = true;
      signal?.removeEventListener('abort', onAbort);
      poller.watchers.delete(watcher);
      if (poller.watchers.size === 0) {
        clearInterval(poller.timer);
        poller.timer = null;
        if (sharedPollers.get(key) === poller) {
          sharedPollers.delete(key);
        }
      }
    }
  };
  const onAbort = () => watcher.stop();
  poller.watchers.add(watcher);
  signal?.addEventListener('abort', onAbort, { once: true });

  return { stop: () => watcher.stop() };
}
