import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { kernelProcessInfo, readProcessStartTime } from '../../shared/peer-auth.mjs';
import { buildRunScriptArgs, classifyCliFailure, invalidateCuaContract } from './cua-compat.mjs';
import { measure, uncertainSubmission } from './dispatch-journal.mjs';
import { DesktopRuntime, dispatchContext } from './desktop-runtime.mjs';
import { DEFAULT_NATIVE_HELPER, execHelper } from './native-helper.mjs';
import { createGeminiSelectedConversationReader } from './thinking-stream.mjs';
import { prepareVision, visionConfig } from './vision-ui.mjs';
import { isAbortError, isAxTargetError, terminateChildOnAbort, waitUntil } from './cua-async.mjs';
import {
  parseConversationState, parseSidebar, requiredVisionError, stripGeminiWindowPrefix, stripSidebarStatusSuffix
} from './cua-ax-parsers.mjs';
import { DEFAULT_CUA_BIN } from './cua-preflight.mjs';
import {
  SCRIPT_STATE, buildInspectScript, buildNewTaskScript, buildReplyLocateScript, buildReplySendScript,
  buildReplyVerifyScript, buildStopScript, buildTextReplyScript, isTaskBoundTextReply
} from './cua-scripts.mjs';
import * as recovery from './cua-recovery.mjs';
import * as attachments from './cua-images.mjs';

export { DesktopRuntime, dispatchContext };
export {
  DEFAULT_AI_TZ_FILE, DEFAULT_CUA_BIN, DEFAULT_LAUNCHER_APP, DEFAULT_TUN_PREFIX, GEMINI_APP_PATH, GEMINI_INFO_PLIST,
  MODEL_LABELS, assertClashTunUp, checkLauncherPreflight, checkLauncherPreflightAsync, execFileText,
  isTunHeaderUpAndRunning, isValidAppBundlePath, normalizeTz, probeLauncherGuards, readGeminiAppVersion,
  readGeminiAppVersionAsync, readTimezoneFileAsync, readTimezoneFileSync, resolveModelUiLabel,
  verifyZoneinfoAsync, verifyZoneinfoSync
} from './cua-preflight.mjs';
export {
  DEADLOCK_RECOVERY_COOLDOWN_MS, DEFAULT_MAX_DEADLOCK_RECOVERIES, assertConfiguredRecoveryLauncher,
  recoverMissingWindow
} from './cua-recovery.mjs';
export {
  NON_MAIN_TITLES, RETRY_LABELS, STOP_CONTROL, composerValue, countAttachmentMarkers,
  detectAttachmentError, detectAuthScreen, detectConnectorDetailsPage, detectSpellCheckerDeadlock,
  detectUploadBusy, diffTreeRows, hasStrayAttachment, isMainWindowReady, isPasteMenuDisabled,
  isStageThumbnailWindow, isStrictMainWindow, parseConversationState, parseSidebar,
  pickNewConversation, requiredVisionError, stripSidebarStatusSuffix
} from './cua-ax-parsers.mjs';
export { isTaskBoundTextReply } from './cua-scripts.mjs';

const daemonBeforeScript = err => err?.code === 'cua-daemon-unavailable' &&
  err.beforeScript === true && !uncertainSubmission(err) && err.stage !== 'click_send';

const RUNTIME_PROPS = [
  'launcherAppPath', 'requireTunPrefix', 'timezoneFile', 'aiTzFile',
  'autoLaunch', 'canRecoverDeadlock', 'deadlockConfirmDelayMs', 'launchTimeoutMs',
  'execPgrep', 'pidPollIntervalMs', 'pidPollTimeoutMs', 'now', 'sleep',
  'cachedWindow', 'cachedWindowVersion', 'lastPreflight', 'preflightInFlight', 'preflightSeq',
  'checkPreflight', 'pluginLaunchedPids', '_guiLocked', '_guiWaiters', 'pasteboard'
];

/**
 * CUA cannot choose among authorised folders, so a task continues without one and gets matching
 * instructions. A follow-up that relies on the connected folder must not lose it silently.
 */
async function withoutWorkspace({ connectFolders, resolveDelivery, ...args }) {
  if (args.keepFolder || !resolveDelivery) {
    throw Object.assign(new Error('CUA cannot keep the connected workspace folder'), { code: 'native-unavailable' });
  }
  return { ...args, ...await resolveDelivery('', 'cua-driver') };
}

export class CuaGeminiDriver {
  constructor(opts = {}) {
    this.runtime = opts.runtime || new DesktopRuntime(opts);
    this.cuaContract = opts.cuaContract;
    this.onCuaInvalidated = opts.onCuaInvalidated;
    this.cuaBin = opts.cuaBin || DEFAULT_CUA_BIN;
    // Bounded in-lock wait for a transient Stop control after switching to an image-reply target.
    this.replyBusySettleMs = opts.replyBusySettleMs ?? 500;
    this.readSelectedConversation = typeof opts.readSelectedConversation === 'function'
      ? opts.readSelectedConversation
      : createGeminiSelectedConversationReader();
    this.sessionName = `agy-subagents-gd-${process.pid}`;
    this.cursorDisabled = false;
    this._stageThumbnailWindows = new Set();
    this.readPinnedSnapshot = opts.readPinnedSnapshot ?? ((win, signal) =>
      execHelper(DEFAULT_NATIVE_HELPER, 'snapshot', win, { timeoutMs: 5000, signal }));
  }

  get launchGuards() {
    return this.runtime.launchGuards;
  }

  setCachedWindow(win) {
    return this.runtime.setCachedWindow(win);
  }

  clearCachedWindow() {
    return this.runtime.clearCachedWindow();
  }

  isGuiLocked() {
    return this.runtime.isGuiLocked();
  }

  updateLaunchGuards(guards) {
    return this.runtime.updateLaunchGuards(guards);
  }

  ensureIpPreflight(opts) {
    return this.runtime.ensureIpPreflight(opts);
  }

  _guiLockAbortError(signal) {
    return this.runtime._guiLockAbortError(signal);
  }

  _releaseGuiLock() {
    return this.runtime._releaseGuiLock();
  }

  withGuiLock(fn, signal = null, onStatus = null, onAdmit = null) {
    return this.runtime.withGuiLock(fn, signal, onStatus, onAdmit);
  }

  invalidateCua() {
    invalidateCuaContract(this.cuaContract);
    this.cuaContract = null;
    this.cachedWindow = null;
    this.cursorDisabled = false;
    this._stageThumbnailWindows.clear();
    this.onCuaInvalidated?.();
  }

  callCua(tool, args = {}, { timeoutMs = 60_000, signal = null, killSignal = 'SIGTERM' } = {}) {
    if (!existsSync(this.cuaBin)) {
      this.invalidateCua();
      return Promise.reject(Object.assign(Error('cua-driver binary missing'), { code: 'cua-daemon-unavailable', beforeScript: true }));
    }
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error('Cancelled before cua-driver call'), { code: 'ABORT_ERR' }));
    }
    const input = JSON.stringify(args);
    return new Promise((resolveCall, rejectCall) => {
      const child = execFile(
        this.cuaBin,
        ['call', tool],
        { timeout: timeoutMs, killSignal, maxBuffer: 8 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (signal?.aborted) {
            return rejectCall(Object.assign(new Error('cua-driver call aborted'), { code: 'ABORT_ERR' }));
          }
          let parsed;
          try { parsed = JSON.parse(stdout); } catch {}
          const failure = classifyCliFailure({ tool, err, stdout, stderr, parsed });
          if (failure) {
            // health_report negotiates its own optional arguments and legacy fallback.
            if (failure.code === 'cua-incompatible' && tool !== 'health_report') this.invalidateCua();
            if (err?.killed) failure.killed = true;
            return rejectCall(failure);
          }
          if (parsed !== undefined) return resolveCall(parsed);
          rejectCall(new Error(`cua ${tool} returned unparseable output`));
        }
      );
      child.stdin?.on('error', () => {});
      terminateChildOnAbort(child, signal);
      child.stdin?.end(input, 'utf8');
    });
  }

  async disableAgentCursor(signal = null) {
    if (this.cursorDisabled) return;
    try {
      await this.callCua('set_agent_cursor_enabled', { session: this.sessionName, enabled: false }, { timeoutMs: 10_000, signal });
      this.cursorDisabled = true;
    } catch {}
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

  async findMainWindow({ launchIfMissing = false, autoLaunch = this.autoLaunch, signal = null, onStatus = null } = {}) {
    return recovery.findMainWindow(this, { launchIfMissing, autoLaunch, signal, onStatus });
  }

  async _execScriptUnlocked(jsBody, { timeoutMs = 85_000, maxCalls = 50, launchIfMissing = false, autoLaunch = this.autoLaunch, signal = null, onStatus = null, submitsPrompt = false, pinnedWindow = null, onWindowUsed = null, relayPreparation = false } = {}) {
    // Reject oversized bodies even before cursor setup or window discovery.
    buildRunScriptArgs({ script: jsBody, timeoutMs, maxCalls }, this.cuaContract);
    await this.disableAgentCursor(signal);
    const pinned = pinnedWindow && pinnedWindow.pid && pinnedWindow.windowId != null
      ? { pid: pinnedWindow.pid, windowId: pinnedWindow.windowId, launched: false }
      : null;
    const findWindow = (canLaunch = launchIfMissing) => this.findMainWindow({ launchIfMissing: canLaunch, autoLaunch, signal, onStatus });
    const context = dispatchContext.getStore();
    const relayPrep = !submitsPrompt && (relayPreparation || context?.relay?.folder);
    let win = pinned || (this.cachedWindow && { ...this.cachedWindow, launched: false });
    const execOne = async target => {
      onWindowUsed?.({ pid: target.pid, windowId: target.windowId });
      const header = `let app;
try {
  app = await cua.getApp({pid: ${target.pid}, windowId: ${target.windowId}});
  if (!app || app.error) throw new Error(JSON.stringify(app?.error || "missing AX app"));
} catch (err) { return { axTargetError: String(err) }; }
const __gdJustLaunched = ${Boolean(target.launched)};\n`;
      // A folder menu press can succeed even when the following AX read fails.
      // Return that fact with early exits from the preparation script as well.
      const body = relayPrep ? `
let __gdFolderPressed = false;
try {
  const prepared = await (async () => {
${jsBody}
  })();
  return {...prepared, attachedInUi: __gdFolderPressed};
} catch (err) {
  if (!__gdFolderPressed) throw err;
  return {ok:false, attachedInUi:true, code:'vision-unconfirmed', error:'无法确认中转目录挂载状态，未发送任务'};
}` : jsBody;
      const args = buildRunScriptArgs({
        session: this.sessionName, script: header + body, timeoutMs, maxCalls
      }, this.cuaContract);
      return await this.callCua('run_script', args, {
        timeoutMs: args.timeout_ms + 25_000, signal: submitsPrompt ? null : signal
      });
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) throw Object.assign(new Error('Cancelled before Gemini Desktop script'), { code: 'ABORT_ERR' });
      let res;
      let thrown;
      try {
        win ??= await findWindow();
        if (!win) throw Object.assign(new Error('Gemini.app main window not found'), { code: 'gemini-window-not-found' });
        res = await execOne(win);
      } catch (err) {
        if (daemonBeforeScript(err)) {
          this.invalidateCua();
          if (pinned || attempt || signal?.aborted) throw err;
          await this.sleep(300, signal);
          await this.disableAgentCursor(signal);
          win = null;
          continue;
        }
        if (!win || (err.beforeScript === true && !uncertainSubmission(err) && err.stage !== 'click_send')) throw err; // No script ran. Never replay a refusal.
        thrown = err;
      }
      const beforeScript = res?.value?.axTargetError;
      // Paste receipts can name the "accessibility" transport even on an intact
      // window. Classify script failures by their error fields, never by telemetry.
      const value = res?.value;
      if (relayPrep && !beforeScript) {
        // A missing or malformed receipt may hide a successful folder press.
        const lost = thrown || res?.error || typeof value?.ok !== 'boolean' ||
          (value.ok ? !value.expectedFolder && !value.visionNoFolderProof : !value.code && !value.error);
        if (lost || value.attachedInUi || value.expectedFolder) context?.relay?.markAttached();
        if (lost) throw thrown || Object.assign(new Error('未收到中转目录准备回执，已停止发送。'),
          { code: 'vision-unconfirmed' });
      }
      const preSendAx = value?.ok === false && value.submitted === false && value.code === 'pre-send-ax-error' ? value : null;
      if (uncertainSubmission(value) || (value?.ok === false &&
          (value.stage === 'click_send' || value.code === 'click-send-ax-error'))) {
        const axPart = value.axCode ? ` AX ${value.axCode}` : '';
        const stagePart = value.stage || 'click_send';
        const unconfirmedErr = Object.assign(
          new Error(`cua run_script failed: ${stagePart}${axPart}`),
          {
            code: value.code || 'click-send-ax-error',
            stage: stagePart,
            axCode: value.axCode || '',
            submissionUnconfirmed: true
          }
        );
        if (!pinned || (this.cachedWindow?.pid === pinned.pid && this.cachedWindow?.windowId === pinned.windowId)) {
          this.cachedWindow = null;
        }
        if (!attempt && !signal?.aborted) await findWindow(false).catch(() => null);
        throw unconfirmedErr;
      }
      if (preSendAx) {
        if (!pinned || (this.cachedWindow?.pid === pinned.pid && this.cachedWindow?.windowId === pinned.windowId)) {
          this.cachedWindow = null;
        }
        const retryablePreSend = preSendAx.transient === true
          && preSendAx.stage !== 'set_value'
          && preSendAx.stage !== 'find_send_button';
        if (!relayPrep && retryablePreSend && !pinned && !attempt && !signal?.aborted) {
          await this.sleep(250, signal).catch(() => {});
          const refreshed = await findWindow();
          if (refreshed) {
            win = refreshed;
            continue;
          }
        }
        return preSendAx;
      }
      const valueFailure = value?.ok === false &&
        [value.code, value.error, value.message].some(isAxTargetError) ? value : null;
      const invalidReceipt = submitsPrompt && value?.ok !== false && !(value?.ok === true && value.submitted === true);
      const failure = thrown || res?.error || beforeScript || valueFailure || (invalidReceipt && 'missing submission receipt');
      if (!failure && res && Object.hasOwn(res, 'value')) {
        if (submitsPrompt && value?.submitted === true) {
          const startUs = win.expectedStartUs ?? win.startUs ?? kernelProcessInfo(win.pid)?.startUs ?? null;
          const submittedWin = { pid: win.pid, windowId: win.windowId, ...(startUs ? { startUs } : {}) };
          if (context) context.window = submittedWin;
          this.runtime?.notifySubmitted?.(context?.onSubmitted, submittedWin);
        }
        if (isAxTargetError(res.value?.identityError)) this.cachedWindow = null;
        return res.value;
      }

      const invalidWindow = thrown || beforeScript || isAxTargetError(failure);
      if (invalidWindow) {
        if (!pinned || (this.cachedWindow?.pid === pinned.pid && this.cachedWindow?.windowId === pinned.windowId)) {
          this.cachedWindow = null;
        }
      }
      const error = thrown || Object.assign(new Error(`cua run_script failed: ${JSON.stringify(failure || res || 'empty').slice(0, 350)}`), { code: 'cua-script-failed' });
      // A lost response may follow Send. Refresh the target, but never replay a possibly submitted prompt.
      if (submitsPrompt && !beforeScript) {
        error.submissionUnconfirmed = true;
        if (!attempt && invalidWindow && !signal?.aborted) await findWindow(false).catch(() => null);
        throw error;
      }
      // Never rebind a skipFocus script confirmed for window A onto a different window B.
      if ((pinned || relayPrep) && invalidWindow) {
        if (beforeScript || valueFailure) {
          return { ok: false, code: 'selection-drifted', error: 'Confirmed Gemini.app window changed or closed' };
        }
        throw error;
      }
      if (!invalidWindow || attempt || signal?.aborted) throw error;
      win = await findWindow();
      if (!win) throw Object.assign(new Error('Gemini.app main window disappeared', { cause: error }), { code: 'gemini-window-not-found' });
    }
  }

  runLockedScript(jsBody, opts = {}) {
    return this.withGuiLock(() => this._execScriptUnlocked(jsBody, opts), opts?.queueSignal ?? opts?.signal);
  }

  async getSidebar({ signal = null, queueSignal = signal } = {}) {
    const md = await this.runLockedScript(`
${SCRIPT_STATE}
return readSidebar();
`, { timeoutMs: 35_000, maxCalls: 8, signal, queueSignal });
    return parseSidebar(md);
  }

  async dispatchNewTask(args) {
    if (args.connectFolders) args = await withoutWorkspace(args);
    const { text, shortTag = '', modelLabel = '', images = [], requireVisionFolder = false, visionFolder = '', autoLaunch = this.autoLaunch, signal = null, onStatus = null } = args;
    const visionErr = requiredVisionError({ requireVisionFolder, visionFolder, images });
    if (visionErr) {
      throw Object.assign(new Error(visionErr), { code: 'vision-unconfirmed' });
    }
    if (visionFolder || (Array.isArray(images) && images.length > 0)) {
      return this._dispatchNewTaskWithImages({ text, shortTag, modelLabel, images, requireVisionFolder, visionFolder: images.length ? '' : visionFolder, autoLaunch, signal, onStatus });
    }
    const js = buildNewTaskScript({ shortTag, modelLabel, text });
    const res = await this.withGuiLock(async () => {
      // Enforce 30s TTL IP/Clash/TZ preflight INSIDE GUI lock right before actual dispatch!
      await this.ensureIpPreflight();
      return this._execScriptUnlocked(js, { timeoutMs: 95_000, maxCalls: 100, launchIfMissing: true, autoLaunch, signal, onStatus, submitsPrompt: true });
    }, signal, onStatus);
    if (!res?.ok) {
      const stageTag = res?.stage ? ` [${res.stage}${res.axCode ? ' AX ' + res.axCode : ''}]` : '';
      throw Object.assign(new Error(`Gemini Desktop dispatch failed${stageTag}: ${res?.error || 'unknown'}`), {
        code: res?.code || 'dispatch-failed',
        ...(res?.stage ? { stage: res.stage } : {}),
        ...(res?.axCode ? { axCode: res.axCode } : {})
      });
    }
    return res;
  }

  _matchesSelectedConversation(selected, convId, expectedWindowId = null) {
    if (!selected || selected.ok === false || selected.timedOut) return false;
    if (selected.windowNotFound === true || selected.found === false) return false;
    const wantWindowId = Number.isSafeInteger(expectedWindowId) && expectedWindowId > 0 ? expectedWindowId : null;
    if (wantWindowId !== null) {
      if (selected.windowIdSupported === false) return false;
      if (selected.windowId != null && Number(selected.windowId) !== wantWindowId) return false;
      if (selected.windowIdSupported === true && selected.windowId == null) return false;
    }
    const selectedId = String(selected.convId || '').trim();
    if (selectedId) return selectedId === convId;
    return selected.tagMatched === true;
  }

  _expectedTitleFromSelected(selected, fallbackTitle = '') {
    return String(fallbackTitle || '').trim()
      || stripGeminiWindowPrefix(selected?.windowTitle)
      || stripSidebarStatusSuffix(selected?.title)
      || '';
  }

  async _confirmSelectedConversation({ pid, windowId = null, convId, shortTag = '', signal = null, timeoutMs = 1200, pollIntervalMs = 200, singleShot = false }) {
    if (typeof this.readSelectedConversation !== 'function' || !convId || signal?.aborted) {
      return { confirmed: false, selected: null };
    }
    const wantWindowId = Number.isSafeInteger(windowId) && windowId > 0 ? windowId : null;
    const probe = async budgetMs => {
      const selected = await this.readSelectedConversation({
        pid,
        ...(wantWindowId !== null ? { windowId: wantWindowId } : {}),
        shortTag,
        signal,
        timeoutMs: Math.min(1200, Math.max(200, Math.ceil(budgetMs)))
      }).catch(() => null);
      return this._matchesSelectedConversation(selected, convId, wantWindowId) ? selected : null;
    };
    if (singleShot) {
      const matched = await probe(timeoutMs);
      return { confirmed: Boolean(matched), selected: matched };
    }
    const matched = await waitUntil(probe, {
      intervalMs: pollIntervalMs,
      timeoutMs,
      now: this.now,
      sleep: ms => this.sleep(ms, signal)
    });
    return { confirmed: Boolean(matched), selected: matched };
  }

  async _ensureWindowUnlocked({ launchIfMissing = false, autoLaunch = this.autoLaunch, signal = null, onStatus = null } = {}) {
    await this.disableAgentCursor(signal);
    const win = this.cachedWindow
      ? { ...this.cachedWindow, launched: false }
      : await this.findMainWindow({ launchIfMissing, autoLaunch, signal, onStatus });
    if (!win) {
      throw Object.assign(new Error('Gemini.app main window not found'), { code: 'gemini-window-not-found' });
    }
    return win;
  }

  async _runOnConversation({
    convId,
    shortTag = '',
    buildScript,
    timeoutMs,
    fastMaxCalls,
    focusMaxCalls,
    recoverInspection = false,
    preflight = false,
    launchIfMissing = false,
    autoLaunch = false,
    submitsPrompt = false,
    signal = null,
    onStatus = null,
    postResult = null,
    queueSignal = signal,
    checkBeforeFollowup = null
  }) {
    // A completed outbox may withdraw a queued inspection. Once admitted,
    // a live UI action must keep the lock until it settles under the run signal.
    return this.withGuiLock(() => this._runOnConversationUnlocked({
      convId, shortTag, buildScript, timeoutMs, fastMaxCalls, focusMaxCalls, recoverInspection, preflight,
      launchIfMissing, autoLaunch, submitsPrompt, signal, onStatus, postResult
    }), queueSignal, submitsPrompt ? onStatus : null, checkBeforeFollowup);
  }

  async _runOnConversationUnlocked({
    convId,
    shortTag = '',
    buildScript,
    timeoutMs,
    fastMaxCalls,
    focusMaxCalls,
    recoverInspection = false,
    preflight = false,
    launchIfMissing = false,
    autoLaunch = false,
    submitsPrompt = false,
    signal = null,
    onStatus = null,
    postResult = null,
    relayPreparation = false
  }) {
    {
      relayPreparation ||= !submitsPrompt && Boolean(dispatchContext.getStore()?.relay?.folder);
      if (preflight) await this.ensureIpPreflight();
      const win = await this._ensureWindowUnlocked({ launchIfMissing, autoLaunch, signal, onStatus });
      const finalize = (res, targetWin) => (postResult ? postResult(res, targetWin, win) : res);

      const fastWin = { pid: win.pid, windowId: win.windowId };
      const fast = await this._confirmSelectedConversation({
        pid: fastWin.pid,
        windowId: fastWin.windowId,
        convId,
        shortTag,
        signal,
        timeoutMs: 1200,
        singleShot: true
      });
      const fastTitle = fast.confirmed ? this._expectedTitleFromSelected(fast.selected) : '';
      if (fast.confirmed && fastTitle) {
        const fastRes = await this._execScriptUnlocked(
          buildScript({ skipFocus: true, expectedTitle: fastTitle }),
          {
            timeoutMs,
            maxCalls: fastMaxCalls,
            launchIfMissing: false,
            autoLaunch: false,
            signal,
            onStatus,
            submitsPrompt,
            relayPreparation,
            pinnedWindow: fastWin
          }
        );
        if (relayPreparation || fastRes?.code !== 'selection-drifted') return await finalize(fastRes, fastWin);
      }

      let focusWin = { pid: win.pid, windowId: win.windowId };
      const res = await this._execScriptUnlocked(
        buildScript({ skipFocus: false, expectedTitle: '' }),
        {
          timeoutMs,
          maxCalls: focusMaxCalls,
          launchIfMissing,
          autoLaunch,
          signal,
          onStatus,
          submitsPrompt,
          relayPreparation,
          onWindowUsed: w => { focusWin = w; }
        }
      ).catch(async error => {
        // AXPress may report -25200 even after navigation. A pinned, read-only Swift
        // snapshot checks the window and selected sidebar button in the same tree.
        if (!recoverInspection || submitsPrompt || signal?.aborted || !convId ||
            !focusWin.pid || !focusWin.windowId || error?.code !== 'cua-script-failed' ||
            !/click AX -25200\b/.test(error.message)) throw error;
        const snap = await this.readPinnedSnapshot(focusWin, signal).catch(() => null);
        if (signal?.aborted || !snap?.ok || snap.complete !== true || snap.timedOut || snap.truncated ||
            snap.selectedConvId !== convId || !snap.md) throw error;
        return {ok:true, md:snap.md};
      });
      if (!relayPreparation && res?.code === 'selection-unconfirmed' && res?.clicked === true) {
        const confirmedWin = { pid: focusWin.pid, windowId: focusWin.windowId };
        const confirmed = await this._confirmSelectedConversation({
          pid: confirmedWin.pid,
          windowId: confirmedWin.windowId,
          convId,
          shortTag,
          signal,
          timeoutMs: 2500,
          pollIntervalMs: 200,
          singleShot: false
        });
        const verifiedTitle = confirmed.confirmed ? this._expectedTitleFromSelected(confirmed.selected, res.title) : '';
        if (!confirmed.confirmed || !verifiedTitle) {
          return { ok: false, code: 'conversation-not-found', error: 'Could not confirm target conversation' };
        }
        const verifiedRes = await this._execScriptUnlocked(
          buildScript({ skipFocus: true, expectedTitle: verifiedTitle }),
          {
            timeoutMs,
            maxCalls: fastMaxCalls,
            launchIfMissing: false,
            autoLaunch: false,
            signal,
            onStatus,
            submitsPrompt,
            pinnedWindow: confirmedWin
          }
        );
        if (verifiedRes?.code === 'selection-drifted') {
          return { ok: false, code: 'conversation-not-found', error: 'Could not confirm target conversation' };
        }
        return await finalize(verifiedRes, confirmedWin);
      }
      return await finalize(res, focusWin);
    }
  }

  /**
   * Pastes each staged image into the composer of the pinned window, one pasteboard cycle per
   * image (backup -> image -> paste+detect -> verified restore). `guardJs` must define `md` and
   * return a drift error when the window no longer shows the expected conversation.
   * Returns the attachment marker count after the last image.
   */
  async _pasteImagesUnlocked(options) {
    const pasteStart = Date.now();
    try {
      return await this._pasteImageBatchUnlocked(options);
    } finally {
      measure("attachmentMs", pasteStart);
    }
  }

  async _pasteImageBatchUnlocked({ images, win, guardJs, pickerName, signal = null, onStatus = null, onTitleUpdated = null }) {
    return attachments.pasteImageBatchUnlocked(this, {
      images, win, guardJs, pickerName, signal, onStatus, onTitleUpdated
    });
  }

  async _dispatchNewTaskWithImages({ text, shortTag, modelLabel, images, requireVisionFolder, visionFolder, autoLaunch, signal, onStatus }) {
    return attachments.dispatchNewTaskWithImages(this, {
      text, shortTag, modelLabel, images, requireVisionFolder, visionFolder, autoLaunch, signal, onStatus
    });
  }

  async _replyWithImages({ convId, text, shortTag, taskRoot, priorFolder, visionFolder, requireVisionFolder, images, autoLaunch, signal, onStatus }) {
    return attachments.replyWithImages(this, {
      convId, text, shortTag, taskRoot, priorFolder, visionFolder, requireVisionFolder, images, autoLaunch, signal, onStatus
    });
  }

  /**
   * Text reply bound to a real task (taskRoot + shortTag), inside one GUI lock:
   * 1. locate script (read + sidebar click only, may be retried and verified after failure);
   * 2. send script pinned to the located window, re-confirming title, marker and task path.
   * The send script is submitsPrompt=true: any exception there is reported as unconfirmed, never replayed.
   */
  async _replyTaskTextUnlocked({ convId, text, shortTag, taskRoot, autoLaunch, signal, onStatus }) {
    await this.ensureIpPreflight();
    const win = await this._ensureWindowUnlocked({ launchIfMissing: true, autoLaunch, signal, onStatus });
    const located = await this._locateReplyConversationUnlocked({ win, convId, shortTag, taskRoot, autoLaunch, signal, onStatus });
    if (!located?.ok) return located;
    if (!located.win?.pid || located.win.windowId == null || !located.title) {
      return { ok: false, code: 'selection-unconfirmed', error: 'Could not pin the target conversation window' };
    }
    const sent = await this._execScriptUnlocked(
      buildReplySendScript({ convId, taskRoot, shortTag, expectedTitle: located.title, text }),
      {
        timeoutMs: 85_000,
        maxCalls: 32,
        launchIfMissing: false,
        autoLaunch: false,
        signal,
        onStatus,
        submitsPrompt: true,
        pinnedWindow: located.win
      }
    );
    if (sent?.code === 'selection-drifted') {
      return { ok: false, code: 'conversation-not-found', error: 'Conversation changed after it was located; reply not sent' };
    }
    return sent;
  }

  async _locateReplyConversationUnlocked({ win, convId, shortTag, taskRoot, autoLaunch, signal, onStatus }) {
    const script = opts => buildReplyLocateScript({ convId, taskRoot, shortTag, ...opts });
    const fastWin = { pid: win.pid, windowId: win.windowId };
    const fast = await this._confirmSelectedConversation({
      pid: fastWin.pid, windowId: fastWin.windowId, convId, shortTag, signal, timeoutMs: 1200, singleShot: true
    });
    const fastTitle = fast.confirmed ? this._expectedTitleFromSelected(fast.selected) : '';
    if (fast.confirmed && fastTitle) {
      let fastRes = null;
      try {
        fastRes = await this._execScriptUnlocked(script({ skipFocus: true, expectedTitle: fastTitle }), {
          timeoutMs: 40_000, maxCalls: 24, launchIfMissing: false, autoLaunch: false,
          signal, onStatus, submitsPrompt: false, pinnedWindow: fastWin
        });
      } catch (err) {
        if (isAbortError(err, signal) || daemonBeforeScript(err)) throw err;
      }
      if (fastRes?.ok) return { ...fastRes, win: fastWin };
      if (fastRes && fastRes.code !== 'selection-drifted') return fastRes;
    }

    let locateWin = { ...fastWin };
    let res = null;
    let failure = null;
    try {
      res = await this._execScriptUnlocked(script({ skipFocus: false, expectedTitle: '' }), {
        timeoutMs: 85_000, maxCalls: 80, launchIfMissing: true, autoLaunch,
        signal, onStatus, submitsPrompt: false, onWindowUsed: w => { locateWin = w; }
      });
    } catch (err) {
      if (isAbortError(err, signal) || daemonBeforeScript(err)) throw err;
      failure = err;
    }
    if (res?.ok) return { ...res, win: { pid: locateWin.pid, windowId: locateWin.windowId } };
    const clickedUnconfirmed = res?.code === 'selection-unconfirmed' && res?.clicked === true;
    if (!failure && !clickedUnconfirmed) {
      return res || { ok: false, code: 'conversation-not-found', error: 'Could not confirm target conversation' };
    }
    // Nothing was written yet. Check read-only whether the target is selected in the same window.
    const recovered = await this._verifyReplyLocationUnlocked({ win: locateWin, convId, shortTag, taskRoot, signal, onStatus });
    if (recovered?.ok) return recovered;
    if (failure) throw failure;
    return { ok: false, code: 'conversation-not-found', error: 'Could not confirm target conversation' };
  }

  async _verifyReplyLocationUnlocked({ win, convId, shortTag, taskRoot, signal, onStatus }) {
    if (!win?.pid || win.windowId == null || signal?.aborted) return null;
    const pinned = { pid: win.pid, windowId: win.windowId };
    let res = null;
    try {
      res = await this._execScriptUnlocked(buildReplyVerifyScript({ convId, taskRoot, shortTag }), {
        timeoutMs: 30_000, maxCalls: 60, launchIfMissing: false, autoLaunch: false,
        signal, onStatus, submitsPrompt: false, pinnedWindow: pinned
      });
    } catch (err) {
      if (isAbortError(err, signal) || daemonBeforeScript(err)) throw err;
      return null;
    }
    return res?.ok && res.title ? { ...res, win: pinned } : null;
  }

  async detachVisionFolder({ convId, shortTag, taskRoot, folder, priorFolder = '', signal }) {
    return attachments.detachVisionFolder(this, { convId, shortTag, taskRoot, folder, priorFolder, signal });
  }

  async replyToConversation(args) {
    if (args.connectFolders) args = await withoutWorkspace(args);
    const { convId, text, shortTag = '', taskRoot = '', images = [], requireVisionFolder = false, visionFolder = '', priorFolder = '', keepFolder = '', autoLaunch = this.autoLaunch, signal = null, queueSignal = signal, checkBeforeFollowup = null, onStatus = null } = args;
    const visionErr = requiredVisionError({ requireVisionFolder, visionFolder, images });
    if (visionErr) {
      return { ok: false, code: 'vision-unconfirmed', error: visionErr };
    }
    if (visionFolder || priorFolder || (Array.isArray(images) && images.length > 0)) {
      return this._replyWithImages({ convId, text, shortTag, taskRoot, priorFolder, requireVisionFolder, visionFolder: images.length ? '' : visionFolder, images, autoLaunch, signal, onStatus });
    }
    const vision = prepareVision(visionConfig({visionFolder, priorFolder, keepFolder}), 'replyInput');
    if (!vision && isTaskBoundTextReply({ taskRoot, shortTag })) {
      return this.withGuiLock(() => this._replyTaskTextUnlocked({ convId, text, shortTag, taskRoot, autoLaunch, signal, onStatus }), queueSignal, onStatus, checkBeforeFollowup);
    }
    return this._runOnConversation({
      convId,
      shortTag,
      buildScript: ({ skipFocus, expectedTitle }) =>
        buildTextReplyScript({ convId, taskRoot, shortTag, text, vision, skipFocus, expectedTitle }),
      timeoutMs: 85_000,
      fastMaxCalls: vision ? 80 : 24,
      focusMaxCalls: vision ? 110 : 64,
      preflight: true,
      launchIfMissing: true,
      autoLaunch,
      submitsPrompt: true,
      signal, queueSignal, checkBeforeFollowup,
      onStatus
    });
  }

  async inspectConversation({ convId, shortTag = '', taskRoot = '', wantTailTree = true, signal = null, queueSignal = signal }) {
    const insp = await this._runOnConversation({
      convId,
      shortTag,
      buildScript: ({ skipFocus, expectedTitle }) =>
        buildInspectScript({ convId, taskRoot, shortTag, wantTailTree, skipFocus, expectedTitle }),
      recoverInspection: true,
      timeoutMs: 65_000,
      fastMaxCalls: 20,
      focusMaxCalls: 36,
      preflight: false,
      launchIfMissing: false,
      autoLaunch: false,
      submitsPrompt: false,
      signal, queueSignal
    });
    if (!insp?.ok) return { ok: false, ...(insp?.code ? { code: insp.code } : {}), error: insp?.error || 'inspect failed' };
    return { ok: true, parsed: parseConversationState(insp.md) };
  }

  async stopConversation({ convId, shortTag = '', taskRoot = '', signal = null }) {
    if (!convId) return { ok: false, error: 'Missing confirmed convId' };
    const verifyPostStop = async (res, targetWin, initialWin) => {
      if (res?.code === 'stop-selection-unconfirmed' && res?.clickedStop === true) {
        const pid = targetWin?.pid || initialWin.pid;
        const windowId = targetWin?.windowId ?? initialWin.windowId;
        const confirmed = await this._confirmSelectedConversation({
          pid, windowId, convId, shortTag, signal, timeoutMs: 1200, singleShot: true
        });
        return confirmed.confirmed
          ? { ok: true, stopped: true, clickedStop: true }
          : { ok: false, clickedStop: true, error: 'Stop clicked but idle state was not confirmed' };
      }
      return res;
    };
    try {
      return await this._runOnConversation({
        convId,
        shortTag,
        buildScript: ({ skipFocus, expectedTitle }) =>
          buildStopScript({ convId, taskRoot, shortTag, skipFocus, expectedTitle }),
        timeoutMs: 40_000,
        fastMaxCalls: 36,
        focusMaxCalls: 54,
        preflight: false,
        launchIfMissing: false,
        autoLaunch: false,
        submitsPrompt: false,
        signal,
        postResult: verifyPostStop
      });
    } catch (err) {
      return { ok: false, ...(err?.code ? { code: err.code } : {}), error: err?.message || String(err) };
    }
  }
}

for (const prop of RUNTIME_PROPS) {
  Object.defineProperty(CuaGeminiDriver.prototype, prop, {
    get() { return this.runtime[prop]; },
    set(value) { this.runtime[prop] = value; },
    enumerable: true,
    configurable: true
  });
}
