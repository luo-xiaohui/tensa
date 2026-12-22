export function terminateChildOnAbort(child, signal) {
  if (!signal) return;
  let killTimer;
  const cleanup = () => {
    clearTimeout(killTimer);
    signal.removeEventListener('abort', onAbort);
    child.off('exit', cleanup);
    child.off('close', cleanup);
  };
  const onAbort = () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return cleanup();
    try { child.kill('SIGTERM'); } catch {}
    killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
      cleanup();
    }, 1500);
    killTimer.unref();
  };
  child.once('exit', cleanup);
  child.once('close', cleanup);
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
}

export function sleepAbortable(ms, signal = null) {
  if (!signal) return new Promise(r => setTimeout(r, ms));
  if (signal.aborted) {
    const err = new Error('Cancelled');
    err.code = 'ABORT_ERR';
    return Promise.reject(err);
  }
  return new Promise((resolveSleep, rejectSleep) => {
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('Cancelled');
      err.code = 'ABORT_ERR';
      rejectSleep(err);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function waitUntil(predicate, { intervalMs = 250, timeoutMs, now, sleep }) {
  const deadline = now() + timeoutMs;
  do {
    const result = await predicate(Math.max(1, deadline - now()));
    if (result) return result;
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await sleep(Math.min(intervalMs, remaining));
  } while (now() <= deadline);
  return null;
}

export function isAxTargetError(error) {
  return /\b(?:AXError\w*|kAXError\w*|accessibility)\b|\bax[_ -]|\b(?:window|process|pid|app|element|target)[_ -](?:(?:has[_ -])?(?:closed|exited|terminated)|not[_ -](?:found|running|available)|unavailable|invalid|gone|stale|timed?[_ -]?out)|\b(?:no[_ -]such|missing|invalid|stale|unknown|closed)[_ -](?:window|process|pid|app|element|target)/i
    .test(typeof error === 'string' ? error : JSON.stringify(error || ''));
}

export const isAbortError = (err, signal) => Boolean(signal?.aborted || err?.code === 'ABORT_ERR' || err?.name === 'AbortError');
