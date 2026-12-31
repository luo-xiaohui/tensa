import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getPluginRoot } from '../../shared/constants.mjs';

const POLL_MS = 1600;
/** After this many readings that found another conversation on screen, only every fourth one is made. */
const OFF_SCREEN_AFTER = 5, OFF_SCREEN_EVERY = 4;
const READ_MS = 2500;
const FINAL_READ_MS = 600;
const DEFAULT_MAX_WAIT_MS = 1600;
const SELECTED_CACHE_TTL_MS = 500;
const AX_BUSY_BACKOFF_MS = [1600, 3200, 6400];
const PLACEHOLDER = /^(?:complete|completed|thinking it through|show thinking|hide thinking|thinking|已完成|思考过程|思考中|正在思考|(?:显示|展开|隐藏|折叠)(?:思考|思考过程))[\s…!.。！]*$/iu;

export class AxReaderQueue {
  constructor({
    maxWaitMs = DEFAULT_MAX_WAIT_MS,
    selectedCacheTtlMs = SELECTED_CACHE_TTL_MS,
    backoffStepsMs = AX_BUSY_BACKOFF_MS,
    now = () => Date.now()
  } = {}) {
    this.maxWaitMs = maxWaitMs;
    this.selectedCacheTtlMs = selectedCacheTtlMs;
    this.backoffStepsMs = backoffStepsMs;
    this.now = now;
    this.lanes = new Map();
    this.selectedCache = new Map();
  }

  _lane(pid) {
    const key = Number.isInteger(pid) && pid > 0 ? pid : 0;
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = {
        regularActive: false,
        finalActive: false,
        regularQueue: [],
        finalQueue: [],
        busyStreak: 0,
        backoffUntil: 0
      };
      this.lanes.set(key, lane);
    }
    return lane;
  }

  getBackoffUntil(pid) {
    return this._lane(pid).backoffUntil;
  }

  recordAxBusy(pid) {
    const lane = this._lane(pid);
    const idx = Math.min(lane.busyStreak, this.backoffStepsMs.length - 1);
    const delayMs = this.backoffStepsMs[idx] ?? 6400;
    lane.busyStreak += 1;
    lane.backoffUntil = this.now() + delayMs;
    return delayMs;
  }

  recordSuccess(pid) {
    const lane = this._lane(pid);
    lane.busyStreak = 0;
    lane.backoffUntil = 0;
  }

  getCachedSelected(key) {
    const entry = this.selectedCache.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.selectedCache.delete(key);
      return undefined;
    }
    return entry.value;
  }

  setCachedSelected(key, value) {
    this.selectedCache.set(key, { value, expiresAt: this.now() + this.selectedCacheTtlMs });
  }

  _drain(pid) {
    const lane = this._lane(pid);
    while (!lane.regularActive && lane.regularQueue.length > 0) {
      const next = lane.regularQueue.shift();
      if (next.start()) break;
    }
    while (!lane.finalActive && lane.finalQueue.length > 0) {
      const next = lane.finalQueue.shift();
      if (next.start()) break;
    }
  }

  enqueue({ pid = 0, runKey = '', isFinal = false, signal = null, isGuiLocked = null } = {}, fn) {
    if (signal?.aborted) return Promise.resolve(null);
    const lane = this._lane(pid);
    if (!isFinal) {
      if (isGuiLocked?.()) return Promise.resolve(null);
      if (lane.backoffUntil > this.now()) return Promise.resolve(null);
    }

    const queue = isFinal ? lane.finalQueue : lane.regularQueue;
    const isActive = () => (isFinal ? lane.finalActive : lane.regularActive);
    const setActive = v => {
      if (isFinal) lane.finalActive = v;
      else lane.regularActive = v;
    };

    const runNow = () => {
      if (signal?.aborted) return Promise.resolve(null);
      if (!isFinal && (isGuiLocked?.() || lane.backoffUntil > this.now())) return Promise.resolve(null);
      setActive(true);
      let promise;
      try {
        promise = Promise.resolve(fn());
      } catch (err) {
        promise = Promise.reject(err);
      }
      return promise.finally(() => {
        setActive(false);
        this._drain(pid);
      });
    };

    if (!isActive() && queue.length === 0) {
      return runNow();
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(waitTimer);
        signal?.removeEventListener('abort', onAbort);
      };
      const drop = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const idx = queue.indexOf(entry);
        if (idx >= 0) queue.splice(idx, 1);
        resolve(null);
      };
      const onAbort = () => drop();
      const waitTimer = setTimeout(drop, this.maxWaitMs);
      waitTimer.unref?.();

      const entry = {
        runKey: String(runKey || ''),
        drop,
        start: () => {
          if (settled) return false;
          if (signal?.aborted || (!isFinal && (isGuiLocked?.() || lane.backoffUntil > this.now()))) {
            drop();
            return false;
          }
          settled = true;
          cleanup();
          runNow().then(resolve, reject);
          return true;
        }
      };

      // Max 1 queued item per runKey: new replaces old.
      if (entry.runKey) {
        for (let i = queue.length - 1; i >= 0; i--) {
          if (queue[i].runKey === entry.runKey) {
            queue[i].drop();
          }
        }
      }
      queue.push(entry);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }
}

export const defaultAxReadGate = new AxReaderQueue();

function execBinaryJson(binary, args, { signal, timeoutMs, execute }) {
  return new Promise((resolve, reject) => {
    let error;
    let output;
    let settled = false;
    const settle = err => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(output);
    };
    const child = execute(binary, args, { signal: signal ?? undefined, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 }, (err, out) => {
      error = err;
      output = out;
    });
    child.once('error', err => {
      // On abort a child may still be exiting. Wait for close before the next read.
      if (!child.pid && err.code !== 'ABORT_ERR') settle(err);
      else error ??= err;
    });
    child.once('close', () => settle(error));
  });
}

export function createGeminiThinkingReader({
  platform = process.platform,
  binary = join(getPluginRoot(), 'dist', 'gemini-ax-reader'),
  execute = execFile,
  gate = undefined
} = {}) {
  return async ({
    shortTag,
    convId = '',
    turn,
    pid,
    windowId,
    signal,
    timeoutMs = READ_MS,
    autoExpand = false,
    backgroundOnly = false,
    isFinal = false,
    runKey = '',
    isGuiLocked = null,
    onOffScreen = null
  }) => {
    if (platform !== 'darwin' || signal?.aborted || !existsSync(binary)) return null;
    const activeGate = gate !== undefined ? gate : (Number.isInteger(pid) && pid > 0 ? defaultAxReadGate : null);
    const executeRead = async () => {
      try {
        const axBudget = Math.min(2000, Math.max(1, timeoutMs - 100));
        const args = ['--tag', shortTag, '--turn', String(turn), '--timeout-ms', String(axBudget)];
        const cleanConvId = String(convId || '').trim();
        if (cleanConvId && !cleanConvId.startsWith('--')) args.push('--conv-id', cleanConvId);
        if (Number.isInteger(pid) && pid > 0) args.push('--pid', String(pid));
        const wantWindowId = Number.isSafeInteger(windowId) && windowId > 0 ? windowId : null;
        if (wantWindowId !== null) args.push('--window-id', String(wantWindowId));
        if (autoExpand) args.push('--auto-expand');
        if (backgroundOnly) args.push('--background-only');
        const stdout = await execBinaryJson(binary, args, { signal, timeoutMs, execute });
        if (signal?.aborted) return null;
        const snapshot = JSON.parse(stdout);
        if (snapshot?.code === 'ax-busy') {
          activeGate?.recordAxBusy(pid);
          return null;
        }
        if (snapshot?.ok === true) {
          activeGate?.recordSuccess(pid);
        }
        if (snapshot?.ok === true && snapshot.reason === 'not-selected') onOffScreen?.();
        if (snapshot?.ok !== true || snapshot.matched !== true) return null;
        if (wantWindowId !== null) {
          if (snapshot.windowIdSupported === false || snapshot.windowNotFound === true) return null;
          if (snapshot.windowId != null && Number(snapshot.windowId) !== wantWindowId) return null;
          if (snapshot.windowIdSupported === true && snapshot.windowId == null) return null;
        }
        return snapshot;
      } catch {
        return null;
      }
    };
    if (!activeGate) return executeRead();
    return activeGate.enqueue(
      { pid, runKey: runKey || `${shortTag}:${turn}`, isFinal, signal, isGuiLocked },
      executeRead
    );
  };
}

export function createGeminiSelectedConversationReader({
  platform = process.platform,
  binary = join(getPluginRoot(), 'dist', 'gemini-ax-reader'),
  execute = execFile,
  gate = undefined
} = {}) {
  return async ({ pid, windowId, shortTag = '', signal, timeoutMs = 1200, bypassCache = false } = {}) => {
    if (platform !== 'darwin' || signal?.aborted || !existsSync(binary)) return null;
    const activeGate = gate !== undefined ? gate : (Number.isInteger(pid) && pid > 0 ? defaultAxReadGate : null);
    const cleanTag = String(shortTag || '').trim();
    const cacheKey = `${Number.isInteger(pid) && pid > 0 ? pid : 0}:${Number.isSafeInteger(windowId) && windowId > 0 ? windowId : 0}:${cleanTag}`;
    if (activeGate && !bypassCache) {
      const cached = activeGate.getCachedSelected(cacheKey);
      if (cached !== undefined) return cached;
    }
    const executeRead = async () => {
      try {
        const axBudget = Math.min(2000, Math.max(1, timeoutMs - 100));
        const args = ['--selected-conversation', '--timeout-ms', String(axBudget)];
        if (Number.isInteger(pid) && pid > 0) args.push('--pid', String(pid));
        if (Number.isSafeInteger(windowId) && windowId > 0) args.push('--window-id', String(windowId));
        if (cleanTag && !cleanTag.startsWith('--') && !/[\s:[\]]/.test(cleanTag)) {
          args.push('--tag', cleanTag);
        }
        const stdout = await execBinaryJson(binary, args, { signal, timeoutMs, execute });
        if (signal?.aborted) return null;
        const snapshot = JSON.parse(stdout);
        if (snapshot?.code === 'ax-busy') {
          activeGate?.recordAxBusy(pid);
          return null;
        }
        if (snapshot?.ok === true && !snapshot.timedOut) {
          activeGate?.recordSuccess(pid);
          activeGate?.setCachedSelected(cacheKey, snapshot);
          return snapshot;
        }
        return null;
      } catch {
        return null;
      }
    };
    if (!activeGate) return executeRead();
    return activeGate.enqueue({ pid, runKey: `selected:${cacheKey}`, isFinal: false, signal }, executeRead);
  };
}

function locateCursor(previous, steps) {
  let prefix = 0;
  while (prefix < previous.length && prefix < steps.length && previous[prefix] === steps[prefix]) prefix++;
  if (prefix === previous.length) return { offset: prefix, revised: -1, anchored: true };
  if (prefix === steps.length) return null;

  // Find the newest surviving row, using its preceding neighbors to disambiguate repeats.
  const tail = previous.length - 1;
  for (let row = tail; row >= prefix; row--) {
    let bestIndex = -1;
    let bestWidth = 0;
    for (let index = steps.indexOf(previous[row], prefix); index >= 0; index = steps.indexOf(previous[row], index + 1)) {
      let width = 1;
      while (index >= width && row >= width && steps[index - width] === previous[row - width]) width++;
      if (width > bestWidth) {
        bestIndex = index;
        bestWidth = width;
      }
    }
    if (bestIndex < 0) continue;
    const cursor = bestIndex + tail - row;
    if (cursor >= steps.length) return null;
    return { offset: cursor + 1, revised: row === tail ? -1 : cursor, anchored: true };
  }

  if (prefix > 0 || (previous.length === 1 && steps.length === 1)) {
    return tail < steps.length ? { offset: previous.length, revised: tail, anchored: true } : null;
  }
  // A new disclosure can replace the entire visible list, leaving no positional anchor.
  return { offset: 0, revised: -1, anchored: false };
}

export class GeminiThinkingStream {
  constructor({ turn, onEvent, onProgress }) {
    this.turn = turn;
    this.onEvent = onEvent;
    this.onProgress = onProgress;
    this.seenSteps = [];
    this.seenText = new Set();
    this.pendingCollapsed = new Set();
    this.sealedCollapsed = new Set();
    this.burstIndex = 0;
    this.activeItemId = null;
    this.activeSteps = [];
    this.lastStepInBurst = -1;
  }

  update(snapshot) {
    if (snapshot?.ok !== true || snapshot.matched !== true || snapshot.timedOut) return;
    const steps = (Array.isArray(snapshot.steps) ? snapshot.steps : [])
      .filter(step => typeof step === 'string').map(step => step.trim())
      .filter(step => step && !PLACEHOLDER.test(step));
    if (steps.length === 0) {
      const title = String(snapshot.thinkingTitle || '').trim();
      if (!snapshot.expanded && title && !PLACEHOLDER.test(title) && !this.seenText.has(title)) {
        this.seenText.add(title);
        this.pendingCollapsed.add(title);
        this.activeSteps.push(title);
        this.emitDelta();
      }
      return;
    }

    const cursor = locateCursor(this.seenSteps, steps);
    if (!cursor) return;
    let { offset, revised } = cursor;
    let sealed = false;
    let unrevealed = revised < 0 ? offset : revised;
    for (let index = unrevealed; index < steps.length && this.sealedCollapsed.size; index++) {
      const title = steps[index];
      if (!this.sealedCollapsed.has(title)) continue;
      // Rows revealed before a previously sealed title belong before that tool boundary.
      for (const olderTitle of this.sealedCollapsed) {
        this.sealedCollapsed.delete(olderTitle);
        if (olderTitle === title) break;
      }
      for (const step of steps.slice(unrevealed, index + 1)) this.seenText.add(step);
      revised = -1;
      offset = index + 1;
      unrevealed = offset;
      sealed = true;
    }
    let changed = false;
    if (sealed || !cursor.anchored) this.lastStepInBurst = -1;
    if (revised >= 0) {
      const wording = steps[revised];
      const previousIndex = this.lastStepInBurst;
      const collapsedIndex = this.pendingCollapsed.delete(wording) ? this.activeSteps.lastIndexOf(wording) : -1;
      this.seenText.add(wording);
      if (collapsedIndex >= 0) {
        // The collapsed title already supplied the revised wording.
        this.lastStepInBurst = collapsedIndex;
        if (previousIndex >= 0) {
          this.activeSteps.splice(previousIndex, 1);
          if (previousIndex < collapsedIndex) this.lastStepInBurst--;
          changed = true;
        }
      } else if (previousIndex >= 0) {
        this.activeSteps[previousIndex] = wording;
        changed = true;
      }
    }
    let incoming = [];
    for (const step of steps.slice(offset)) {
      const seen = this.seenText.has(step);
      this.seenText.add(step);
      if (!this.pendingCollapsed.delete(step)) {
        if (cursor.anchored || !seen) incoming.push(step);
        continue;
      }
      // Expansion can reveal steps preceding a title already mirrored in this burst.
      const index = this.activeSteps.lastIndexOf(step);
      if (incoming.length > 0) {
        this.activeSteps.splice(index < 0 ? this.activeSteps.length : index, 0, ...incoming);
        changed = true;
      }
      this.lastStepInBurst = index < 0 ? -1 : index + incoming.length;
      incoming = [];
    }
    if (incoming.length > 0) {
      this.lastStepInBurst = this.activeSteps.push(...incoming) - 1;
      changed = true;
    }
    this.seenSteps = steps;
    if (changed) this.emitDelta();
  }

  emitDelta() {
    this.activeItemId ??= `gdthink:${this.turn}:${++this.burstIndex}`;
    this.emit('thinking_delta', 'running');
    this.onProgress(this.activeSteps.at(-1));
  }

  emit(type, status) {
    const steps = [...this.activeSteps];
    const latestStep = steps.at(-1);
    this.onEvent({
      itemId: this.activeItemId, type, status,
      payload: {
        text: steps.length > 1 ? steps.map(step => `- ${step.replaceAll('\n', '\n  ')}`).join('\n') : latestStep,
        summaryText: latestStep, latestStep, stepCount: steps.length, steps,
        milestone: false, source: 'gemini-desktop-ax'
      }
    });
  }

  finish() {
    if (!this.activeItemId) return;
    this.emit('thinking_done', 'done');
    for (const title of this.pendingCollapsed) this.sealedCollapsed.add(title);
    this.pendingCollapsed.clear();
    this.activeItemId = null;
    this.activeSteps = [];
    this.lastStepInBurst = -1;
  }
}

export class GeminiThinkingPoller {
  constructor({
    reader,
    shortTag,
    turn,
    signal,
    getPid,
    getWindowId,
    getConvId = null,
    isGuiLocked = null,
    runKey = null,
    canRead,
    tryWithGuiLock = null,
    paused = null,
    onSnapshot
  }) {
    this.reader = reader;
    this.shortTag = shortTag;
    this.turn = turn;
    this.getPid = getPid;
    this.getWindowId = getWindowId;
    this.getConvId = getConvId;
    this.paused = paused;
    this.isGuiLocked = isGuiLocked || paused ? () => Boolean(isGuiLocked?.() || paused?.()) : null;
    this.misses = 0;
    this.runKey = runKey || `${shortTag}:${turn}`;
    this.canRead = canRead;
    this.tryWithGuiLock = tryWithGuiLock;
    this.onSnapshot = onSnapshot;
    this.controller = new AbortController();
    this.runSignal = signal;
    this.signal = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
    this.inflight = null;
    this.timer = null;
    this.quickRetryTimer = null;
    this.finalRead = null;
    this.autoExpanded = false;
  }

  start() {
    if (this.timer || this.signal.aborted || !this.canRead()) return;
    let beat = 0;
    const poll = () => {
      // Not on screen for a while: look less often, all tasks share one queue.
      if (++beat % OFF_SCREEN_EVERY && this.misses >= OFF_SCREEN_AFTER) return;
      return this.read(READ_MS, this.signal, { allowAutoExpand: true });
    };
    this.timer = setInterval(poll, POLL_MS);
    this.timer.unref();
    void poll();
  }

  read(timeoutMs, signal, { allowAutoExpand = false, isFinal = false } = {}) {
    if (this.inflight || signal.aborted || !this.canRead() || (!isFinal && this.paused?.())) return;
    let scheduleFollowUp = false;
    this.inflight = Promise.resolve().then(async () => {
      if (signal.aborted || !this.canRead()) return;
      const windowId = this.getWindowId?.();
      const convId = this.getConvId?.();
      let offScreen = false;
      const read = autoExpand => this.reader({
        onOffScreen: () => { offScreen = true; },
        shortTag: this.shortTag,
        ...(convId ? { convId } : {}),
        turn: this.turn,
        pid: this.getPid?.(),
        ...(Number.isSafeInteger(windowId) && windowId > 0 ? { windowId } : {}),
        timeoutMs,
        signal,
        autoExpand,
        ...(isFinal ? { isFinal: true } : {}),
        ...(this.runKey ? { runKey: this.runKey } : {}),
        ...(this.isGuiLocked ? { isGuiLocked: this.isGuiLocked } : {})
      });
      const attempt = allowAutoExpand && !this.autoExpanded
        ? await this.tryWithGuiLock?.(() => read(true)) : null;
      const snapshot = attempt?.acquired ? attempt.value : await read(false);
      const seen = snapshot?.ok === true && snapshot.matched === true;
      // Only a clear answer counts. A busy or late reading says nothing about what is on screen.
      if (seen) this.misses = 0;
      else if (offScreen) this.misses++;
      if (!signal.aborted && this.canRead() && seen) {
        if (snapshot.expanded || snapshot.autoExpanded || (Array.isArray(snapshot.steps) && snapshot.steps.length > 0)) {
          this.autoExpanded = true;
        }
        if (snapshot.autoExpanded && !snapshot.expanded && (!Array.isArray(snapshot.steps) || snapshot.steps.length === 0)) {
          scheduleFollowUp = true;
        }
        this.onSnapshot(snapshot);
      }
    }).catch(() => {}).finally(() => {
      this.inflight = null;
      if (scheduleFollowUp && !signal.aborted && this.timer && this.canRead()) {
        clearTimeout(this.quickRetryTimer);
        this.quickRetryTimer = setTimeout(() => {
          this.quickRetryTimer = null;
          void this.read(READ_MS, this.signal, { allowAutoExpand: false });
        }, 250);
        this.quickRetryTimer.unref();
      }
    });
    return this.inflight;
  }

  /**
   * Reads now, while a patrol keeps this conversation on screen under the interface lock.
   * The steps are folded on every visit, and appear a moment after they are unfolded.
   */
  async look(stop) {
    const signal = stop ? AbortSignal.any([this.signal, stop]) : this.signal;
    if (signal.aborted) return;
    const stopped = new Promise(done => signal.addEventListener('abort', done, { once: true }));
    // Another read may still be waiting for its turn. Whoever needs the lock does not wait for that.
    await Promise.race([this.inflight, stopped]);
    if (!this.timer || this.inflight || signal.aborted) return;
    // Counts as the read in progress, so no older one can finish after it.
    this.inflight = this.readUnfolded(signal, stopped).catch(() => {}).finally(() => { this.inflight = null; });
    await this.inflight;
  }

  async readUnfolded(signal, stopped) {
    let autoExpand = true;
    for (let attempt = 0; attempt < 4 && !signal.aborted && this.canRead(); attempt++) {
      if (attempt) await Promise.race([new Promise(done => setTimeout(done, 300)), stopped]);
      if (signal.aborted) return;
      const windowId = this.getWindowId?.();
      const convId = this.getConvId?.();
      const snapshot = await this.reader({
        shortTag: this.shortTag, ...(convId ? { convId } : {}), turn: this.turn, pid: this.getPid?.(),
        ...(Number.isSafeInteger(windowId) && windowId > 0 ? { windowId } : {}),
        timeoutMs: READ_MS, signal, autoExpand, backgroundOnly: true, runKey: `${this.runKey}:look`
      });
      if (signal.aborted || !this.canRead()) return;
      if (snapshot?.autoExpanded) autoExpand = false;
      if (snapshot?.ok === true && snapshot.matched === true && snapshot.steps?.length) {
        this.misses = 0;
        this.onSnapshot(snapshot);
        return;
      }
    }
  }

  async captureFinal() {
    this.stop();
    if (!this.canRead()) return;
    const controller = new AbortController();
    const signal = this.runSignal ? AbortSignal.any([this.runSignal, controller.signal]) : controller.signal;
    if (signal.aborted) return;
    this.finalRead = controller;
    const deadline = Date.now() + FINAL_READ_MS;
    const timer = setTimeout(() => controller.abort(), FINAL_READ_MS);
    timer.unref();
    const aborted = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    try {
      await Promise.race([
        aborted,
        (async () => {
          // The canceled periodic child must exit before the final one can start.
          await this.inflight;
          const remaining = deadline - Date.now();
          if (remaining > 120) await this.read(remaining, signal, { allowAutoExpand: false, isFinal: true });
        })()
      ]);
    } finally {
      clearTimeout(timer);
      controller.abort();
      this.finalRead = null;
    }
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    clearTimeout(this.quickRetryTimer);
    this.quickRetryTimer = null;
    this.controller.abort();
    this.finalRead?.abort();
  }
}
