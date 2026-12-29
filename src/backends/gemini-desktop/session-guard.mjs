import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { assertVerifiedNativeHelper, DEFAULT_NATIVE_HELPER, execHelper } from './native-helper.mjs';

export const DEFAULT_WAKE_GRACE_MS = 2_000;
export const DEFAULT_SLEEP_JUMP_THRESHOLD_MS = 15_000;
export const DEFAULT_KEEP_AWAKE_MAX_MS = 2 * 60 * 60_000;
export const DEFAULT_SESSION_STATE_TIMEOUT_MS = 2_500;

// Fallback JXA helper that queries CoreGraphics lock-screen/display-sleep state
// when the native helper is unavailable or not ready. No application automation,
// shell, user scripts or task data enter it.
const execSystem = promisify(execFile);
const SESSION_SCRIPT = `
  ObjC.import('CoreGraphics');
  const dict = ObjC.castRefToObject($.CGSessionCopyCurrentDictionary());
  if (dict.isNil()) throw Error('no session');
  const flag = (key, optional) => {
    const value = dict.objectForKey(key);
    // macOS omits the lock key in an unlocked session.
    if (optional && value.isNil()) return false;
    const v = ObjC.unwrap(value);
    if (v !== true && v !== false && v !== 0 && v !== 1) throw Error('invalid session flag');
    return Boolean(v);
  };
  const onConsole = flag('kCGSSessionOnConsoleKey', false);
  const locked = flag('CGSSessionScreenIsLocked', true);
  const display = $.CGMainDisplayID();
  if (!display || $.CGDisplayIsOnline(display) !== 1) throw Error('no online display');
  const asleep = $.CGDisplayIsAsleep(display);
  if (asleep !== 1 && (asleep !== 0 || $.CGDisplayIsActive(display) !== 1)) throw Error('unknown display');
  JSON.stringify({ ok: true, locked, onConsole, displayAsleep: asleep === 1 });
`;

async function probeSystemSession(timeoutMs) {
  try {
    const { stdout } = await execSystem('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SESSION_SCRIPT], {
      env: { PATH: '/usr/bin:/bin' }, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4096
    });
    return JSON.parse(stdout);
  } catch {
    return { ok: false, error: 'system-session-probe-failed' };
  }
}

export function isSessionReady(snap) {
  return Boolean(snap && snap.ok === true && snap.ready === true && snap.locked !== true && snap.displayAsleep !== true && snap.onConsole !== false);
}

export function sessionRefusalCode(snap) {
  if (!snap || snap.ok !== true) return 'session-state-unknown';
  if (snap.locked === true || snap.onConsole === false) return 'screen-locked';
  if (snap.displayAsleep === true) return 'display-asleep';
  return '';
}

export function sessionRefusalMessage(code) {
  switch (code) {
    case 'screen-locked':
      return 'macOS 屏幕已锁定或不在当前控制台会话，已暂停新的 Gemini Desktop 界面操作。';
    case 'display-asleep':
      return 'macOS 显示器已息屏，已暂停新的 Gemini Desktop 界面操作。';
    default:
      return '无法确认 macOS 屏幕会话状态，已拒绝发起新的 Gemini Desktop 界面操作。';
  }
}

export function makeSessionRefusal(code, extra = {}) {
  const safeCode = code || 'session-state-unknown';
  return {
    ok: false,
    submitted: false,
    code: safeCode,
    phase: 'before-send',
    uiMutated: false,
    fallbackSafe: false,
    error: sessionRefusalMessage(safeCode),
    ...extra
  };
}

/**
 * Coalesces concurrent session-state probes into a single in-flight call without
 * caching stale results across calls.
 */
export function createSessionStateReader({
  helperPath = DEFAULT_NATIVE_HELPER,
  execHelperFn = execHelper,
  systemProbe = probeSystemSession,
  isScreenLockedFallback = null,
  timeoutMs = DEFAULT_SESSION_STATE_TIMEOUT_MS
} = {}) {
  let inflight = null;

  const makeAbortError = () => Object.assign(new Error('Session state probe aborted'), {
    code: 'ABORT_ERR',
    name: 'AbortError'
  });

  const waitWithSignal = (promise, signal) => {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(makeAbortError());
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(makeAbortError());
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        val => { signal.removeEventListener('abort', onAbort); resolve(val); },
        err => { signal.removeEventListener('abort', onAbort); reject(err); }
      );
    });
  };

  const sampleOnce = async () => {
    if (typeof isScreenLockedFallback === 'function') {
      try {
        const raw = await isScreenLockedFallback();
        if (raw && typeof raw === 'object') {
          const locked = raw.locked === true;
          const displayAsleep = raw.displayAsleep === true;
          const onConsole = raw.onConsole !== false;
          const ok = raw.ok !== false;
          const ready = ok && !locked && !displayAsleep && onConsole && raw.ready !== false;
          return {
            ok,
            locked,
            displayAsleep,
            onConsole,
            ready,
            sampledAtMs: Number.isFinite(raw.sampledAtMs) ? raw.sampledAtMs : Date.now(),
            ...(raw.error ? { error: String(raw.error) } : {})
          };
        }
        const locked = Boolean(raw);
        return {
          ok: true,
          locked,
          displayAsleep: false,
          onConsole: true,
          ready: !locked,
          sampledAtMs: Date.now()
        };
      } catch (err) {
        return {
          ok: false,
          locked: false,
          displayAsleep: false,
          onConsole: true,
          ready: false,
          sampledAtMs: Date.now(),
          error: err?.message || 'session-state-probe-failed'
        };
      }
    }

    if (process.platform !== 'darwin' && execHelperFn === execHelper) {
      return {
        ok: true,
        locked: false,
        displayAsleep: false,
        onConsole: true,
        ready: true,
        sampledAtMs: Date.now()
      };
    }

    try {
      // Never bind a single caller's AbortSignal to the shared probe: cancelling caller A
      // must not abort caller B awaiting the same inflight snapshot.
      let res;
      try {
        res = await execHelperFn(helperPath, 'session-state', {}, { timeoutMs, signal: null });
      } catch (err) {
        // Only verification failures select the independent probe. A live
        // helper refusing a session must never be overridden.
        if (err?.code !== 'native-helper-untrusted' &&
            !(err?.code === 'native-helper-failed' && err.reason === 'missing')) throw err;
        res = await systemProbe(timeoutMs);
      }
      if (
        res && typeof res === 'object' && res.ok === true
        && typeof res.locked === 'boolean'
        && typeof res.displayAsleep === 'boolean'
        && typeof res.onConsole === 'boolean'
      ) {
        const ready = !res.locked && !res.displayAsleep && res.onConsole;
        return {
          ok: true,
          locked: res.locked,
          displayAsleep: res.displayAsleep,
          onConsole: res.onConsole,
          ready,
          sampledAtMs: Number.isFinite(res.sampledAtMs) ? res.sampledAtMs : Date.now()
        };
      }
      return {
        ok: false,
        locked: false,
        displayAsleep: false,
        onConsole: true,
        ready: false,
        sampledAtMs: Date.now(),
        error: res?.error || 'invalid-session-state'
      };
    } catch (err) {
      return {
        ok: false,
        locked: false,
        displayAsleep: false,
        onConsole: true,
        ready: false,
        sampledAtMs: Date.now(),
        error: err?.message || err?.code || 'session-state-failed'
      };
    }
  };

  return {
    async read({ signal = null } = {}) {
      if (signal?.aborted) throw makeAbortError();
      if (!inflight) {
        const promise = sampleOnce().finally(() => {
          if (inflight === promise) inflight = null;
        });
        inflight = promise;
      }
      return await waitWithSignal(inflight, signal);
    }
  };
}

/**
 * Reference-counted PreventUserIdleDisplaySleep holder backed by a verified
 * native helper child whose lifetime is bound to stdin EOF (auto-released by
 * the OS if parent exits unexpectedly).
 */
export function createDisplayWakeKeeper({
  helperPath = DEFAULT_NATIVE_HELPER,
  spawnFn = spawn,
  verifyFn = (p) => assertVerifiedNativeHelper(p, { command: 'keep-display-awake' }),
  maxHoldMs = DEFAULT_KEEP_AWAKE_MAX_MS,
  killGraceMs = 1_500,
  nowFn = Date.now,
  baseBackoffMs = 1_000,
  minHealthyRuntimeMs = 60_000,
  maxRapidRestarts = 5
} = {}) {
  const activeRuns = new Set();
  let child = null;
  let restartTimer = null;
  let consecutiveFastExits = 0;
  let disposed = false;

  const clearRestartTimer = () => {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  };

  const stopChild = () => {
    clearRestartTimer();
    const proc = child;
    child = null;
    if (!proc) return;
    try { proc.stdin?.end(); } catch {}
    if (killGraceMs > 0) {
      const timer = setTimeout(() => {
        try { proc.kill('SIGTERM'); } catch {}
      }, killGraceMs);
      if (typeof timer.unref === 'function') timer.unref();
      proc.once?.('exit', () => clearTimeout(timer));
    }
  };

  const scheduleRestart = (livedMs) => {
    if (disposed || activeRuns.size === 0 || child || restartTimer) return;
    if (livedMs >= minHealthyRuntimeMs) {
      consecutiveFastExits = 0;
      const timer = setTimeout(() => {
        restartTimer = null;
        if (!disposed && activeRuns.size > 0 && !child) startChild();
      }, Math.min(50, Math.max(0, baseBackoffMs)));
      if (typeof timer.unref === 'function') timer.unref();
      restartTimer = timer;
      return;
    }
    consecutiveFastExits += 1;
    if (consecutiveFastExits > maxRapidRestarts) return;
    const delayMs = Math.min(30_000, Math.max(10, baseBackoffMs) * (2 ** (consecutiveFastExits - 1)));
    const timer = setTimeout(() => {
      restartTimer = null;
      if (!disposed && activeRuns.size > 0 && !child) startChild();
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    restartTimer = timer;
  };

  const startChild = () => {
    if (disposed || child) return;
    if (process.platform !== 'darwin' && spawnFn === spawn) return;
    clearRestartTimer();
    try {
      const verdict = verifyFn?.(helperPath);
      if (verdict && verdict.ok === false) return;
    } catch {
      return;
    }
    try {
      const startedAt = nowFn();
      const proc = spawnFn(helperPath, ['keep-display-awake', String(Math.max(1_000, Math.floor(maxHoldMs)))], {
        stdio: ['pipe', 'ignore', 'ignore']
      });
      child = proc;
      proc.stdin?.on?.('error', () => {});
      proc.on?.('error', () => {
        if (child === proc) {
          child = null;
          scheduleRestart(Math.max(0, nowFn() - startedAt));
        }
      });
      proc.on?.('exit', () => {
        if (child === proc) {
          child = null;
          scheduleRestart(Math.max(0, nowFn() - startedAt));
        }
      });
      if (typeof proc.unref === 'function') proc.unref();
    } catch {
      child = null;
      scheduleRestart(0);
    }
  };

  return {
    acquire(runId) {
      const key = String(runId || '');
      if (!key || disposed || activeRuns.has(key)) return activeRuns.size;
      activeRuns.add(key);
      if (!child && (!restartTimer || consecutiveFastExits === 0)) {
        consecutiveFastExits = 0;
        startChild();
      }
      return activeRuns.size;
    },
    release(runId) {
      const key = String(runId || '');
      if (!key || !activeRuns.has(key)) return activeRuns.size;
      activeRuns.delete(key);
      if (activeRuns.size === 0) stopChild();
      return activeRuns.size;
    },
    activeCount() {
      return activeRuns.size;
    },
    has(runId) {
      return activeRuns.has(String(runId || ''));
    },
    dispose() {
      disposed = true;
      activeRuns.clear();
      stopChild();
    }
  };
}

/**
 * Tracks active execution budget (hard timeout + stall idle budget) across
 * screen locks, display sleep, and direct lid-close sleep jumps without
 * counting suspended wall time against the run.
 */
export function createMonotonicBudget({
  hardTimeoutMs,
  idleTimeoutMs,
  wakeGraceMs = DEFAULT_WAKE_GRACE_MS,
  sleepJumpThresholdMs = DEFAULT_SLEEP_JUMP_THRESHOLD_MS,
  nowWall = () => Date.now(),
  nowMono = null,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  onHardTimeout = () => {}
} = {}) {
  const customMono = typeof nowMono === 'function';
  const readMono = customMono ? nowMono : () => Math.floor(performance.now());
  const readWall = () => nowWall();

  let remainingHardMs = Number.isFinite(hardTimeoutMs) ? Math.max(0, hardTimeoutMs) : Infinity;
  let idleElapsedMs = 0;
  let paused = false;
  let wakingUntilMono = 0;
  let pendingWake = false;
  let pendingWakeJumpMs = 0;
  let timerGeneration = 0;
  let hardTimer = null;
  let disposed = false;

  let lastWall = readWall();
  let lastMono = readMono();

  const clearHardTimer = () => {
    if (hardTimer != null) {
      clearTimeoutFn(hardTimer);
      hardTimer = null;
    }
  };

  const armHardTimer = () => {
    clearHardTimer();
    if (disposed || paused || !Number.isFinite(remainingHardMs)) return;
    const gen = ++timerGeneration;
    const waitMs = Math.max(1, Math.ceil(remainingHardMs));
    const handle = setTimeoutFn(() => {
      if (disposed || paused || gen !== timerGeneration) return;
      remainingHardMs = 0;
      hardTimer = null;
      onHardTimeout();
    }, waitMs);
    if (handle && typeof handle.unref === 'function') handle.unref();
    hardTimer = handle;
  };

  const computeStep = (wall, mono) => {
    const wallDelta = Math.max(0, wall - lastWall);
    const monoDelta = Math.max(0, mono - lastMono);
    // Real macOS sleep advances CLOCK_REALTIME (wall) while CLOCK_UPTIME_RAW (mono) pauses,
    // so wallDelta - monoDelta spikes well above sleepJumpThresholdMs.
    const sleepJumped = (wallDelta - monoDelta) >= sleepJumpThresholdMs;
    const stepMs = monoDelta;
    return { wallDelta, monoDelta, sleepJumped, stepMs };
  };

  armHardTimer();

  return {
    tick() {
      const wall = readWall();
      const mono = readMono();
      const { wallDelta, monoDelta, sleepJumped, stepMs } = computeStep(wall, mono);
      lastWall = wall;
      lastMono = mono;

      const jumpMs = sleepJumped ? wallDelta - monoDelta : 0;
      if (sleepJumped && !disposed) {
        pendingWake = true;
        pendingWakeJumpMs = Math.max(pendingWakeJumpMs, jumpMs);
      }

      if (paused || disposed) {
        return { sleepJumped, jumpMs, stepMs: 0 };
      }

      if (Number.isFinite(remainingHardMs)) {
        remainingHardMs = Math.max(0, remainingHardMs - stepMs);
      }
      idleElapsedMs += stepMs;

      if (sleepJumped) {
        wakingUntilMono = mono + Math.max(0, wakeGraceMs);
        armHardTimer();
      }
      return { sleepJumped, jumpMs, stepMs };
    },
    pause() {
      if (paused || disposed) return;
      this.tick();
      paused = true;
      timerGeneration += 1;
      clearHardTimer();
    },
    resume() {
      if (!paused || disposed) return;
      const wall = readWall();
      const mono = readMono();
      lastWall = wall;
      lastMono = mono;
      paused = false;
      wakingUntilMono = mono + Math.max(0, wakeGraceMs);
      armHardTimer();
    },
    markProgress() {
      this.tick();
      idleElapsedMs = 0;
    },
    hasPendingWake() {
      return pendingWake && !disposed;
    },
    pendingWakeJumpMs() {
      return pendingWake ? pendingWakeJumpMs : 0;
    },
    clearPendingWake() {
      pendingWake = false;
      pendingWakeJumpMs = 0;
    },
    inWakeGrace() {
      if (paused || disposed) return false;
      return readMono() < wakingUntilMono;
    },
    isPaused() {
      return paused;
    },
    isStalled() {
      if (paused || disposed || !Number.isFinite(idleTimeoutMs)) return false;
      return idleElapsedMs >= idleTimeoutMs;
    },
    remainingHardBudgetMs() {
      if (!Number.isFinite(remainingHardMs)) return Infinity;
      if (paused || disposed) return Math.max(0, remainingHardMs);
      const wall = readWall();
      const mono = readMono();
      const { stepMs } = computeStep(wall, mono);
      return Math.max(0, remainingHardMs - stepMs);
    },
    idleElapsedMs() {
      return idleElapsedMs;
    },
    dispose() {
      disposed = true;
      timerGeneration += 1;
      clearHardTimer();
    }
  };
}
