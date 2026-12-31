import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { readProcessStartTime } from '../../shared/peer-auth.mjs';
import { measure } from './dispatch-journal.mjs';
import { PasteboardGuard } from './memory-pasteboard.mjs';
import { clipboardCoordinator } from '../../mac-agent-host/mac-native.mjs';
import { sleepAbortable } from './desktop-async.mjs';
import {
  DEFAULT_AI_TZ_FILE,
  DEFAULT_LAUNCHER_APP,
  DEFAULT_TUN_PREFIX,
  PREFLIGHT_TTL_MS,
  checkLauncherPreflightAsync,
  execFileText
} from './desktop-preflight.mjs';
import * as recovery from './desktop-recovery.mjs';

// Cross the shared GUI lock without exposing per-dispatch state on the driver.
export const dispatchContext = new AsyncLocalStorage();

/**
 * Shared desktop runtime owned by Gemini Desktop backend.
 * Provides GUI serialization lock, IP/Clash/TZ preflight, cached window target,
 * in-memory pasteboard guard, and background launch / PID / deadlock recovery.
 */
export class DesktopRuntime {
  constructor(opts = {}) {
    this.launcherAppPath = opts.launcherAppPath || DEFAULT_LAUNCHER_APP;
    this.requireTunPrefix = opts.requireTunPrefix || DEFAULT_TUN_PREFIX;
    this.timezoneFile = opts.timezoneFile ?? opts.aiTzFile ?? DEFAULT_AI_TZ_FILE;
    this.aiTzFile = this.timezoneFile;
    this.autoLaunch = opts.autoLaunch !== false;
    this.canRecoverDeadlock = typeof opts.canRecoverDeadlock === 'function' ? opts.canRecoverDeadlock : () => false;
    this.deadlockConfirmDelayMs = Number.isFinite(opts.deadlockConfirmDelayMs) ? opts.deadlockConfirmDelayMs : 2000;
    this.launchTimeoutMs = opts.launchTimeoutMs || 35_000;
    this.execPgrep = opts.execPgrep ?? execFileText;
    this.pidPollIntervalMs = opts.pidPollIntervalMs ?? 300;
    this.pidPollTimeoutMs = opts.pidPollTimeoutMs ?? 5000;
    this.now = opts.now ?? (() => performance.now());
    this.sleep = opts.sleep ?? sleepAbortable;
    this.cachedWindowVersion = 0;
    this._cachedWindow = null;
    this.lastPreflight = null;
    this.preflightInFlight = null;
    this.preflightSeq = 0;
    this.checkPreflight = typeof opts.checkPreflight === 'function' ? opts.checkPreflight : checkLauncherPreflightAsync;
    // pid -> procStartTime (only plugin-launched instances may ever be auto-restarted)
    this.pluginLaunchedPids = new Map();
    this.leftoverFolders = null;
    this.requiresFreshConversations = new Map();
    this._guiLocked = false;
    this._guiWaiters = [];
    this.pasteboard = Object.hasOwn(opts, 'pasteboard')
      ? opts.pasteboard
      : new PasteboardGuard({ clipboardCoordinator });
  }

  get launchGuards() {
    return {
      launcherAppPath: this.launcherAppPath,
      requireTunPrefix: this.requireTunPrefix,
      timezoneFile: this.timezoneFile
    };
  }

  get cachedWindow() { return this._cachedWindow; }

  set cachedWindow(win) {
    this.cachedWindowVersion++;
    this._cachedWindow = win;
  }

  setCachedWindow(win) {
    this.cachedWindow = win ? { ...win } : null;
    return this.cachedWindow;
  }

  clearCachedWindow() {
    this.cachedWindow = null;
  }

  isGuiLocked() {
    return Boolean(this._guiLocked);
  }

  notifySubmitted(onSubmitted, win) {
    const target = win || this.cachedWindow;
    if (!target) return;
    const info = {
      pid: target.pid ?? null,
      startUs: target.expectedStartUs ?? target.startUs ?? null,
      windowId: target.windowId ?? null
    };
    const context = dispatchContext.getStore();
    if (context && !context.window) {
      context.window = { ...target };
    }
    if (typeof onSubmitted === 'function') {
      try { onSubmitted(info); } catch {}
    }
  }

  updateLaunchGuards({ launcherAppPath, requireTunPrefix, timezoneFile, aiTzFile } = {}) {
    const nextLauncher = launcherAppPath || DEFAULT_LAUNCHER_APP;
    const nextPrefix = typeof requireTunPrefix === 'string' ? requireTunPrefix.trim() : DEFAULT_TUN_PREFIX;
    const rawTz = timezoneFile ?? aiTzFile ?? DEFAULT_AI_TZ_FILE;
    const nextTz = typeof rawTz === 'string' ? rawTz.trim() : DEFAULT_AI_TZ_FILE;
    const changed = nextLauncher !== this.launcherAppPath
      || nextPrefix !== this.requireTunPrefix
      || nextTz !== this.timezoneFile;
    if (!changed) return false;
    this.launcherAppPath = nextLauncher;
    this.requireTunPrefix = nextPrefix;
    this.timezoneFile = nextTz;
    this.aiTzFile = nextTz;
    this.lastPreflight = null;
    this.preflightInFlight = null;
    this.preflightSeq += 1;
    return true;
  }

  /**
   * 30s short-TTL IP/Clash/TZ preflight enforced before every dispatch.
   * Pass `{ force: true }` to bypass cache (mandatory before deadlock cold-restart).
   */
  async ensureIpPreflight({ force = false } = {}) {
    if (!force && this.lastPreflight && (Date.now() - this.lastPreflight.checkedAt) < PREFLIGHT_TTL_MS) {
      return this.lastPreflight;
    }
    if (!force && this.preflightInFlight) return this.preflightInFlight;
    const seq = ++this.preflightSeq;
    if (force) {
      this.lastPreflight = null;
      this.preflightInFlight = null;
    }
    const check = this.checkPreflight({
      launcherAppPath: this.launcherAppPath,
      requireTunPrefix: this.requireTunPrefix,
      timezoneFile: this.timezoneFile,
      aiTzFile: this.timezoneFile
    }).then(result => {
      if (seq !== this.preflightSeq) return this.ensureIpPreflight();
      this.lastPreflight = result;
      return result;
    }, error => {
      if (seq !== this.preflightSeq) return this.ensureIpPreflight();
      throw error;
    });
    this.preflightInFlight = check;
    const clear = () => { if (this.preflightInFlight === check) this.preflightInFlight = null; };
    check.then(clear, clear);
    return check;
  }

  _guiLockAbortError(signal) {
    const err = new Error(
      'Cancelled while waiting for Gemini GUI lock',
      signal?.reason !== undefined ? { cause: signal.reason } : undefined
    );
    err.name = 'AbortError';
    err.code = 'ABORT_ERR';
    return err;
  }

  _releaseGuiLock() {
    while (this._guiWaiters.length > 0) {
      // A routine check never holds up a dispatch or a stop that came after it.
      const first = this._guiWaiters.findIndex(waiter => !waiter.routine);
      const [next] = this._guiWaiters.splice(Math.max(0, first), 1);
      if (next.grant()) return;
    }
    this._guiLocked = false;
  }

  /** Settles once nobody holds the interface lock or waits for it. Takes no place in the queue. */
  async whenGuiFree(signal) {
    while (!signal?.aborted && (this._guiLocked || this._guiWaiters.length)) await new Promise(done => setTimeout(done, 50));
  }

  // Opportunistic AX expansion must never join or jump the dispatch queue.
  async tryWithGuiLock(fn) {
    if (this._guiLocked || this._guiWaiters.length) return { acquired: false };
    this._guiLocked = true;
    try {
      return { acquired: true, value: await fn() };
    } finally {
      this._releaseGuiLock();
    }
  }

  /**
   * Serializes GUI critical sections cleanly inside the single daemon process,
   * releasing immediately once dispatch/inspection finishes.
   * When an optional AbortSignal aborts while waiting, rejects promptly with AbortError
   * without invoking fn or disturbing the active operation.
   */
  async withGuiLock(fn, signal = null, onStatus = null, onAdmit = null, { routine = false } = {}) {
    if (signal?.aborted) {
      throw this._guiLockAbortError(signal);
    }
    const queued = Date.now();
    let announced = false;
    const notify = text => {
      try { onStatus?.(text); } catch {}
    };
    if (!this._guiLocked) {
      this._guiLocked = true;
    } else {
      await new Promise((resolve, reject) => {
        let settled = false;
        const timer = onStatus && setTimeout(() => {
          if (settled || signal?.aborted) return;
          announced = true;
          notify('正在等待 Gemini 窗口空闲…');
        }, 900);
        const waiter = {
          routine,
          grant: () => {
            if (settled) return false;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            if (signal?.aborted) {
              reject(this._guiLockAbortError(signal));
              return false;
            }
            resolve();
            return true;
          }
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const idx = this._guiWaiters.indexOf(waiter);
          if (idx >= 0) this._guiWaiters.splice(idx, 1);
          signal?.removeEventListener('abort', onAbort);
          reject(this._guiLockAbortError(signal));
        };
        this._guiWaiters.push(waiter);
        // Whoever holds the lock only to look may give way, except to a routine check that can wait those few seconds.
        if (!routine) try { this.onGuiWaiter?.(); } catch {}
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
    }
    const acquired = Date.now();
    try {
      if (signal?.aborted) {
        throw this._guiLockAbortError(signal);
      }
      measure('lockMs', queued);
      if (announced) {
        notify('正在核对 Gemini 会话…');
        if (signal?.aborted) throw this._guiLockAbortError(signal);
      }
      onAdmit?.();
      const result = await fn();
      const context = dispatchContext.getStore();
      if (context && !context.window && this.cachedWindow && (result?.submitted || result?.res?.submitted)) {
        context.window = { ...this.cachedWindow };
      }
      return result;
    } finally {
      this._releaseGuiLock();
      measure('guiMs', acquired);
    }
  }

  async _pgrepGeminiPids(pattern, signal, timeout = 2000, flag = '-f') {
    return recovery.pgrepGeminiPids(this, pattern, signal, timeout, flag);
  }

  async listGeminiPids(signal) {
    return recovery.listGeminiPids(this, signal);
  }

  _findGeminiAppPidsAsync(signal, timeoutMs) {
    return recovery.findGeminiAppPidsAsync(this, signal, timeoutMs);
  }

  _isGeminiProcessDeadlockedAsync(pid, signal = null) {
    return recovery.sampleSpellCheckerDeadlock(pid, signal);
  }

  _readProcessStartTimeAsync(pid) {
    return readProcessStartTime(pid);
  }

  async _confirmPersistentDeadlockAsync(pid, signal = null) {
    return recovery.confirmPersistentDeadlockAsync(this, pid, signal);
  }

  async _launchAndTrackPluginPid(launcherAppPath, beforePids, signal = null) {
    return recovery.launchAndTrackPluginPid(this, launcherAppPath, beforePids, signal);
  }

  async _trackLaunchPids(launch, pids, signal) {
    return recovery.trackLaunchPids(this, launch, pids, signal);
  }

  async _recoverDeadlockedGemini({ targetPid, autoLaunch = this.autoLaunch, onStatus = null, signal = null, reason = '' } = {}) {
    return recovery.recoverDeadlockedGemini(this, { targetPid, autoLaunch, onStatus, signal, reason });
  }
}
