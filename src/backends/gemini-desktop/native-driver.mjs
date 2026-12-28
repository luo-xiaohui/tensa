// Native Swift AX driver adapter for Gemini Desktop (prototype).
//
// createNativeDriver(fallback, opts) returns an object that is call-compatible with CuaGeminiDriver:
// every property/method not implemented here is forwarded to `fallback` (a CuaGeminiDriver), so the
// GUI lock (withGuiLock), IP/Clash/TZ preflight (ensureIpPreflight), window discovery/launch
// (findMainWindow, cachedWindow), image/folder attachment flows and deadlock recovery are reused.
//
// Native paths: text-only dispatchNewTask / replyToConversation, inspectConversation,
// stopConversation, getSidebar, plus the new observeConversation (event stream).
//
// Fallback policy: we fall back to cua ONLY when the helper reports phase "before-send" with
// fallbackSafe=true (helper missing, AX not trusted, conversation not selected, model mismatch...).
// Draft/attachment protection refusals are returned as errors, never "fixed" by the fallback.
// Once Send may have been pressed (sendState "unknown", thrown helper/timeout after send began) the
// error carries submissionUnconfirmed=true and is never retried, natively or via cua.

import { dispatchContext } from './desktop-runtime.mjs';
import { isSessionReady, makeSessionRefusal, sessionRefusalCode } from './session-guard.mjs';
import { isNonInteractiveWindow, thumbnailError } from './window-state.mjs';
import { sleepAbortable } from './cua-async.mjs';
import { execFile, spawn } from 'node:child_process';
import { buildTrustedDesktopLaunchEnv } from '../../shared/env.mjs';
import { kernelProcessInfo } from '../../shared/peer-auth.mjs';
import {
  requiredVisionError,
  parseSidebar,
  parseConversationState,
  pickNewConversation,
  countAttachmentMarkers
} from './cua-driver.mjs';
import {
  NON_MAIN_TITLES,
  notOnChatPageError,
  resolveNewConversation,
  stripGeminiWindowPrefix
} from './cua-ax-parsers.mjs';
import { parseFolderDialog } from './cua-ax-parsers.mjs';
import { folderControls } from './vision-ui.mjs';
import { verifyFolderBinding } from './vision-ui.mjs';
import {
  clearFreshConversationReq,
  evaluateSendIdentityProof,
  getFreshConversationReq,
  hasCleanNoFolderProof,
  PREPARE_TIMEOUT_MS,
  recordFreshConversationReq,
  runNativeMediaTransaction,
  submissionEvidence
} from './native-media.mjs';

import {
  abortError,
  assertVerifiedNativeHelper,
  DEFAULT_NATIVE_HELPER,
  execHelper,
  verifyNativeHelper
} from './native-helper.mjs';
export {
  NATIVE_HELPER_NAME,
  DEFAULT_NATIVE_HELPER,
  NATIVE_SWIFT_SOURCE,
  assertVerifiedNativeHelper,
  execHelper,
  verifyNativeHelper,
  nativeHelperSourceFor
} from './native-helper.mjs';

/** Default observer: spawns `observe`, yields NDJSON objects. */
export function spawnObserver(helperPath, args, { signal, spawnImpl = spawn } = {}) {
  if (signal?.aborted) return (async function* () {})();
  if (spawnImpl === spawn) {
    try {
      assertVerifiedNativeHelper(helperPath, { command: 'observe' });
    } catch (err) {
      return (async function* () { throw err; })();
    }
  }
  const child = spawnImpl(helperPath, ['observe'], { stdio: ['pipe', 'pipe', 'ignore'] });
  let spawnError = null;
  child.on('error', err => { spawnError = err; });
  child.stdin.on('error', () => {});
  // The newline frames the request. EOF is a separate lifetime signal.
  let reapTimer;
  const closed = new Promise(resolve => child.once('close', (...ev) => {
    clearTimeout(reapTimer);
    resolve(...ev);
  }));
  child.stdout.setEncoding('utf8');
  child.stdin.write(JSON.stringify({ ...args, parentPid: process.pid }) + '\n');
  const reap = () => {
    child.stdin.end();
    if (child.exitCode != null || child.signalCode != null || reapTimer) return;
    child.kill('SIGTERM');
    reapTimer = setTimeout(() => child.kill('SIGKILL'), 1000);
    reapTimer.unref();
  };
  signal?.addEventListener('abort', reap, { once: true });
  if (signal?.aborted) reap();
  return (async function* () {
    let buf = '';
    try {
      for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
          if (line.trim()) { try { yield JSON.parse(line); } catch {} }
        }
      }
    } catch (err) {
      if (err?.name !== 'AbortError') throw err;
    } finally {
      // Consumer broke out early, threw, or the stream ended: never leave an AX poller running.
      signal?.removeEventListener('abort', reap);
      child.stdout.resume();
      reap();
      await closed;
      clearTimeout(reapTimer);
    }
    if (spawnError && spawnError.name !== 'AbortError') {
      throw Object.assign(new Error(`native observer failed: ${spawnError.code || 'spawn error'}`), { code: 'native-helper-failed' });
    }
  })();
}


/**
 * Pure window selection over raw AX facts returned by Swift `discover`.
 * Mirrors cua-recovery.mjs rules: excludes NON_MAIN_TITLES, non-interactive windows, auth/connector pages,
 * prioritizes expectedPid/expectedWindowId, then hasComposer && !minimized, then larger area.
 */
export function selectNativeMainWindow(candidates, { expectedPid = null, expectedWindowId = null } = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const valid = list.filter(c => {
    if (!c || typeof c !== 'object') return false;
    if (!Number.isInteger(c.pid) || c.pid <= 0) return false;
    if (!Number.isInteger(c.windowId) || c.windowId <= 0) return false;
    if (/^AXToolTip$/i.test(c.subrole) || c.subrole === 'AXDialog') return false;
    const rawTitle = String(c.title || '').trim();
    const strippedTitle = stripGeminiWindowPrefix(rawTitle);
    if (NON_MAIN_TITLES.has(rawTitle) || NON_MAIN_TITLES.has(strippedTitle)) return false;
    return true;
  });

  const interactive = valid.filter(c => !isNonInteractiveWindow(c));
  const authSeen = interactive.some(c => c.authSeen === true && !c.hasComposer);
  const connectorPageSeen = interactive.some(c => c.connectorPageSeen === true && !c.hasComposer);

  const eligible = interactive.filter(c => !c.authSeen && !c.connectorPageSeen && (c.hasComposer === true || c.hasSidebar === true));
  if (eligible.length === 0) {
    const thumbnail = !authSeen && !connectorPageSeen && valid.some(c =>
      isNonInteractiveWindow(c) && (c.minimized === true || c.hasComposer || c.hasSidebar)
    );
    return {
      win: null,
      ...(thumbnail ? { code: 'window-thumbnail' } : {}),
      authSeen,
      connectorPageSeen: !authSeen && connectorPageSeen,
      windowCount: list.length
    };
  }

  const matchesExpected = c => {
    if (expectedPid != null && expectedWindowId != null) return c.pid === expectedPid && c.windowId === expectedWindowId;
    if (expectedWindowId != null) return c.windowId === expectedWindowId;
    if (expectedPid != null) return c.pid === expectedPid;
    return false;
  };

  eligible.sort((a, b) =>
    (Number(matchesExpected(b)) - Number(matchesExpected(a)))
    || (Number(Boolean(b.hasComposer && !b.minimized)) - Number(Boolean(a.hasComposer && !a.minimized)))
    || (Number(Boolean(b.hasComposer)) - Number(Boolean(a.hasComposer)))
    || (Number(!b.minimized) - Number(!a.minimized))
    || (((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)))
    || (Number(Boolean(b.focused || b.main)) - Number(Boolean(a.focused || a.main)))
    || (a.windowId - b.windowId)
  );

  const best = eligible[0];
  return {
    win: {
      pid: best.pid,
      windowId: best.windowId,
      ...(Number.isInteger(best.startUs) && best.startUs > 0 ? { startUs: best.startUs } : {}),
      title: String(best.title || ''),
      minimized: Boolean(best.minimized),
      hasComposer: Boolean(best.hasComposer)
    },
    authSeen: false,
    connectorPageSeen: false,
    windowCount: list.length
  };
}

export function spaceDeadline(requestDeadlineMs, now = Date.now()) {
  const cap = now + 28_000;
  return Number.isFinite(requestDeadlineMs) ? Math.min(requestDeadlineMs, cap) : cap;
}

const SPACE_LOST = 'gemini-space-window-unreachable';
const inventoryRefusal = r => r?.code === SPACE_LOST || r?.code === 'window-inventory-incomplete';
function ignoreSoftFailure(err) {
  if (inventoryRefusal(err)) throw err;
  return null;
}
const FALLBACK_HARD_REFUSAL_CODES = new Set([
  SPACE_LOST, 'window-inventory-incomplete', 'image-temp-tampered',
  'window-thumbnail',
  'send-unknown',
  'draft-present',
  'folder-present',
  'attachment-present',
  'composer-ambiguous', 'composer-draft-or-unknown', 'composer-cleanup-required',
  'composer-unverified',
  'model-not-found',
  'model-quota-exceeded',
  'model-not-selected',
  'model-option-ambiguous',
  'model-option-disabled',
  'model-popover-missing',
  'model-popover-ambiguous',
  'popover-not-dismissed',
  'selection-unconfirmed',
  'conversation-ambiguous',
  'conversation-busy',
  'task-marker-unconfirmed',
  'relay-not-connected',
  'vision-unconfirmed',
  'folder-connect-failed',
  'folder-detach-failed',
  'folder-not-found',
  'folder-unconfirmed',
  'folder-ambiguous',
  'folder-menu-not-closed',
  'folder-remove-disabled',
  'folder-mismatch',
  'folder-missing',
  'paste-failed',
  'paste-unconfirmed',
  'paste-no-effect',
  'paste-ambiguous',
  'paste-inserted-text',
  'paste-rejected',
  'paste-timeout',
  'pasteboard-changed',
  'pasteboard-stale',
  'pasteboard-restore-failed',
  'clipboard-restore-failed',
  'clipboard-changed',
  'folder-not-authorized',
  'attachments-changed',
  'attachment-uploading',
  'attachment-error',
  'window-identity-mismatch',
  'context-unstable',
  'window-changed',
  'attachment-count-mismatch',
  'conversation-too-long',
  'gemini-launcher-required',
  'gemini-deadlock-detected',
  'approval-pending',
  'screen-locked',
  'display-asleep',
  'session-state-unknown',
  'input-busy'
]);

const NATIVE_ERROR_META_KEYS = [
  'stage',
  'causeCode',
  'recovery',
  'discoveryComplete',
  'pastedCount',
  'reason',
  'phase',
  'uiMutated',
  'fallbackSafe',
  'currentModel',
  'quotaDetail',
  'actualModelLabel',
  'popoverDismissed',
  'modelSwitchAttempted',
  'navigationAttempted',
  'submissionUnconfirmed',
  'sidebarBefore',
  'appIdentity',
  'textWritten',
  'rollbackAttempted',
  'rollbackVerified',
  'clickedStop',
  'folderConnected',
  'connectedFolder',
  'folderState',
  'menuClosed',
  'contextStable',
  'folderSelectionAttempted',
  'folderMutationAttempted',
  'folderForegroundMs',
  'folderMenuOpenMs',
  'folderSettleMs',
  'folderItemPressMs',
  'folderRestoreMs',
  'folderSampleCount',
  'folderMeasurementAvailable',
  'pasteState',
  'pasteAttempted',
  'attachmentCount',
  'baselineAttachments',
  'readComplete',
  'stillUploading',
  'submitted',
  'attachedInUi',
  'visionConnected',
  'clipboardRestoreStatus'
];

export function pickNativeMeta(src) {
  const out = {};
  if (!src || typeof src !== 'object') return out;
  for (const key of NATIVE_ERROR_META_KEYS) {
    if (src[key] !== undefined) out[key] = src[key];
  }
  return out;
}

function resolveActualModelLabel(sent, fallbackLabel = '') {
  const actual = typeof sent?.actualModelLabel === 'string' ? sent.actualModelLabel.trim() : '';
  if (actual) return actual;
  const current = typeof sent?.currentModel === 'string' ? sent.currentModel.trim() : '';
  if (current) return current;
  return typeof fallbackLabel === 'string' ? fallbackLabel : '';
}

function validStartUs(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Fail-closed fallback gate: only a self-consistent "nothing touched" receipt with explicit
 * `uiMutated === false` may be handed to cua. Missing or true `uiMutated` is always unsafe.
 */
export function isFallbackSafe(res) {
  return !!res && res.ok === false && res.phase === 'before-send' && res.fallbackSafe === true
    && res.uiMutated === false
    && res.navigationAttempted !== true
    && res.modelSwitchAttempted !== true
    && res.popoverDismissed !== false
    && res.pasteAttempted !== true
    && res.folderSelectionAttempted !== true
    && res.folderMutationAttempted !== true
    && res.menuClosed !== false
    && res.contextStable !== false
    && !FALLBACK_HARD_REFUSAL_CODES.has(res.code)
    && res.submitted !== true && res.textWritten !== true && res.submissionUnconfirmed !== true
    && res.clickedStop !== true && res.pressReported == null
    && (res.pasteState == null || res.pasteState === 'not-pasted')
    && (res.sendState == null || res.sendState === 'not-sent');
}

function formatNativeNeverError(res) {
  switch (res?.code) {
    case 'composer-ambiguous': return '检测到多个输入框，已停止发送。';
    case 'composer-draft-or-unknown': return '输入框有草稿或无法识别，已保留原内容。';
    case 'composer-not-mounted': return '输入框尚未加载。';
    case 'composer-wrong-mode': return '输入框模式不匹配。';
    case 'tree-incomplete':
      return `Gemini.app 辅助功能树读取${res.reason === 'timed-out' ? '超时' : res.reason === 'truncated' ? '被截断' : '不完整'}，无法核对输入框，本轮未发送。`;
    case 'conversation-not-selected':
      return '目标会话当前未在 Gemini.app 中选中，无法通过 Native 驱动直接操作（已禁用 CUA 回退）。';
    case 'conversation-not-visible':
      return '目标会话当前不在 Gemini.app 可见侧栏中，无法通过 Native 驱动直接导航（需 CUA 滚屏）。';
    case 'gemini-active-no-focus':
      return 'Gemini.app 当前位于前台，为避免打断用户操作未切换会话。';
    case 'selection-unconfirmed':
      return '已尝试点击目标会话但未能确认切换成功，为防止串会话已中止操作。';
    case 'conversation-ambiguous':
      return '侧栏中存在多个匹配的会话项，无法唯一确定目标会话。';
    case 'model-mismatch':
      return `当前模型${res.currentModel ? `（${res.currentModel}）` : ''}与目标模型不匹配，Native 驱动不会自动切换模型。`;
    case 'model-selector-missing':
      return '未在 Gemini.app 中检测到模型选择器，无法确认目标模型。';
    case 'model-not-found':
      return '模型菜单中未找到目标模型选项，无法切换模型。';
    case 'model-quota-exceeded':
      return res?.quotaDetail
        ? `Gemini 目标模型额度已用完（${res.quotaDetail}），可切换账号后解除冷却。`
        : 'Gemini 目标模型额度已用完，可切换账号后解除冷却。';
    case 'model-not-selected':
      return '已点击目标模型选项但未能确认模型切换生效。';
    case 'model-option-ambiguous':
      return '模型菜单中存在多个匹配的模型选项，无法唯一选择。';
    case 'model-option-disabled':
      return '目标模型选项当前处于禁用状态，无法选择。';
    case 'model-popover-missing':
      return '点击模型选择器后未检测到模型菜单弹窗。';
    case 'model-popover-ambiguous':
      return '检测到多个模型菜单弹窗，无法安全选择模型。';
    case 'popover-not-dismissed':
      return '模型菜单未能安全关闭，请手动检查 Gemini.app 界面状态。';
    case 'ax-not-trusted':
      return '辅助功能权限未授予，无法使用 Native 驱动访问 Gemini.app。';
    case 'conversation-too-long':
      return '当前会话过长，辅助功能树被截断，为防止误操作已中止发送。';
    case 'gemini-launcher-required':
      return '未配置可用的 Gemini 启动器路径，已拒绝直接裸启动 Gemini.app。';
    case 'gemini-deadlock-detected':
      return res?.error || '检测到 Gemini.app 处于死锁状态，已拒绝强杀非插件启动的实例。';
    default:
      return res?.error || 'Native 驱动操作失败（已禁用 CUA 回退）。';
  }
}

/** Receipt says Send may have been pressed (regardless of ok/phase). */
function mayHaveSent(res) {
  return !res || typeof res !== 'object' || res.submitted === true || res.submissionUnconfirmed === true
    || res.code === 'send-unknown' || res.pressReported != null || res.sendState === 'unknown' || res.sendState === 'confirmed'
    || res.phase !== 'before-send';
}

export function createNativeDriver(fallback, opts = {}) {
  if (!fallback || typeof fallback.withGuiLock !== 'function' || typeof fallback.ensureIpPreflight !== 'function') {
    throw new TypeError('createNativeDriver(fallback) requires a CuaGeminiDriver-compatible fallback');
  }
  const helperPath = opts.helperPath || DEFAULT_NATIVE_HELPER;
  const fallbackPolicy = opts.fallbackPolicy === 'never' ? 'never' : 'auto';
  const invoke = opts.runHelper
    || (opts.execHelper ? ((cmd, args, o) => opts.execHelper(helperPath, cmd, args, o)) : ((cmd, args, o) => execHelper(helperPath, cmd, args, o)));
  const invalidateInventory = () => {
    if (typeof fallback.clearCachedWindow === 'function') fallback.clearCachedWindow();
    else fallback.cachedWindow = null;
  };
  const run = async (cmd, args, options) => {
    let receipt;
    try {
      receipt = await invoke(cmd, args, options);
    } catch (err) {
      if (!inventoryRefusal(err)) throw err;
      receipt = { ...err, code: err.code, message: err.message };
    }
    if (cmd === 'discover' && receipt?.ok && receipt.candidates?.some(c => c.minimized === null)) {
      receipt = { ...receipt, code: 'window-inventory-incomplete' };
    }
    if (inventoryRefusal(receipt)) {
      invalidateInventory();
      return { phase: 'before-send', submitted: false, uiMutated: false, ...receipt,
        stage: cmd, ok: false, fallbackSafe: false, discoveryComplete: false };
    }
    return receipt?.ok === false ? { ...receipt, stage: cmd } : receipt;
  };
  const observe = opts.spawnObserver || ((args, o) => spawnObserver(helperPath, args, o));
  // Injected runners (tests) skip the file checks; a real binary must exist AND match its build stamp,
  // otherwise every call takes the cua-driver path (stale or unverifiable builds are never executed).
  const available = typeof opts.isAvailable === 'function'
    ? opts.isAvailable
    : ((opts.runHelper || opts.execHelper) ? () => true : () => verifyNativeHelper(helperPath).ok);
  const checkSessionState = typeof opts.checkSessionState === 'function' ? opts.checkSessionState : null;
  const identityTimeoutMs = opts.identityTimeoutMs ?? 7000;
  const identityIntervalMs = opts.identityIntervalMs ?? 400;
  const launchTimeoutMs = opts.launchTimeoutMs ?? fallback.launchTimeoutMs ?? 35_000;
  const launchPollIntervalMs = opts.launchPollIntervalMs ?? 500;
  const sleep = opts.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  const launchApp = opts.launchApp || ((launcherPath, signal) => new Promise((resolveLaunch, rejectLaunch) => {
    execFile('/usr/bin/open', ['-g', '-a', launcherPath], { timeout: 25_000, signal: signal || undefined, env: buildTrustedDesktopLaunchEnv(process.env) }, err => {
      if (err) rejectLaunch(err);
      else resolveLaunch();
    });
  }));
  const stats = { native: 0, fallback: 0 };

  const windowTargetPayload = win => {
    const startUs = validStartUs(win?.expectedStartUs ?? win?.startUs);
    return {
      pid: win.pid,
      windowId: win.windowId,
      ...(startUs ? { expectedStartUs: startUs } : {})
    };
  };

  const isWindowLostCode = code => (
    code === 'gemini-window-not-found'
    || code === 'process-identity-mismatch'
    || code === 'window-identity-mismatch'
    || code === 'window-lost'
  );

  const sameWindowIdentity = (a, b) => {
    if (!a || !b) return false;
    if (a.pid !== b.pid || a.windowId !== b.windowId) return false;
    const aStart = validStartUs(a.expectedStartUs ?? a.startUs) ?? null;
    const bStart = validStartUs(b.expectedStartUs ?? b.startUs) ?? null;
    return aStart === bStart;
  };

  const clearCachedWindowIfLost = (res, failedWin = null) => {
    if (!isWindowLostCode(res?.code)) return false;
    if (failedWin && fallback.cachedWindow && !sameWindowIdentity(fallback.cachedWindow, failedWin)) {
      return false;
    }
    invalidateInventory();
    return true;
  };

  const findMainWindow = async ({ launchIfMissing = false, autoLaunch = fallback.autoLaunch, signal = null, onStatus = null, expectedPid = null, expectedWindowId = null } = {}) => {
    const cached = fallback.cachedWindow;
    if (cached?.pid && cached.windowId != null) {
      if (launchIfMissing && (cached.minimized || cached.is_minimized || cached.bounds || cached.width != null || cached.height != null)
          && isNonInteractiveWindow(cached)) throw thumbnailError();
      const startUs = validStartUs(cached.expectedStartUs ?? cached.startUs);
      return { pid: cached.pid, windowId: cached.windowId, ...(startUs ? { expectedStartUs: startUs } : {}) };
    }
    const now = typeof opts.now === 'function'
      ? opts.now
      : (typeof fallback.now === 'function' ? () => fallback.now() : () => Date.now());
    const deadlockThresholdMs = Number.isFinite(opts.deadlockThresholdMs) ? opts.deadlockThresholdMs : 7000;
    const isConfirmedZeroWindow = disc => (
      disc?.ok === true
      && disc?.discoveryComplete === true
      && disc?.windowCount === 0
      && !disc?.tooltipSeen
    );
    const getSingleCandidatePid = async disc => {
      if (Array.isArray(disc?.apps) && disc.apps.length === 1 && Number.isFinite(disc.apps[0]?.pid)) {
        return disc.apps[0].pid;
      }
      if (typeof fallback._findGeminiAppPidsAsync === 'function') {
        const pids = await fallback._findGeminiAppPidsAsync(signal).catch(err => {
          if (signal?.aborted || err?.code === 'ABORT_ERR') throw err;
          return null;
        });
        if (Array.isArray(pids) && pids.length === 1) return pids[0];
      }
      return 0;
    };
    const discoverOnce = async ({ duringLaunch = false, launch } = {}) => {
      const disc = await run('discover', {}, { timeoutMs: 10_000, signal }).catch(err =>
        ({ ok: false, code: err?.code || 'discover-failed', error: err?.message }));
      if (signal?.aborted) throw abortError('Cancelled during Gemini native window discovery');
      if (duringLaunch && disc?.code === 'window-inventory-incomplete' && disc.initializing === true &&
          launch?.tracked && !launch.ambiguous && !launch.beforeSet.has(disc.pid)) {
        // The process can appear between the PID poll and discovery. Recheck its kernel identity.
        if (!launch.tracked.has(disc.pid) && fallback._trackLaunchPids && fallback._findGeminiAppPidsAsync) {
          const pids = await fallback._findGeminiAppPidsAsync(signal).catch(() => []);
          await fallback._trackLaunchPids(launch, pids, signal).catch(() => {});
        }
        if (!launch.ambiguous && launch.tracked.has(disc.pid) && launch.record?.causalConfirmed &&
            fallback.pluginLaunchedPids?.get(disc.pid) === launch.record &&
            validStartUs(disc.startUs) && disc.startUs === launch.record.startUs) {
          return { win: null, disc };
        }
      }
      if (inventoryRefusal(disc)) throw Object.assign(new Error(disc.message || disc.code), disc);
      if (disc?.ok && Array.isArray(disc.candidates)) {
        const picked = selectNativeMainWindow(disc.candidates, { expectedPid, expectedWindowId });
        if (picked.win) {
          const startUs = validStartUs(picked.win.startUs ?? fallback.cachedWindow?.expectedStartUs);
          const nextWin = {
            pid: picked.win.pid,
            windowId: picked.win.windowId,
            ...(startUs ? { expectedStartUs: startUs } : {})
          };
          fallback.cachedWindow = nextWin;
          return { win: nextWin, disc };
        }
        if (picked.authSeen) {
          throw Object.assign(new Error('Gemini.app is showing a sign-in screen; sign in manually and retry.'), { code: 'gemini-auth-required' });
        }
        if (picked.connectorPageSeen) {
          throw notOnChatPageError();
        }
        if (picked.code === 'window-thumbnail') {
          const hasMinimized = disc.candidates.some(c => c?.minimized === true);
          if (duringLaunch && !hasMinimized) return { win: null, disc };
          throw thumbnailError();
        }
        if ((!disc.candidates.length && disc.tooltipSeen) ||
            (disc.candidates.length && disc.candidates.every(c => /^AXToolTip$/i.test(c?.subrole)))) {
          if (duringLaunch) return { win: null, disc };
          // A live tooltip is not evidence of a zero-window startup deadlock.
          throw Object.assign(new Error('Gemini.app main window not found'), {
            code: 'gemini-window-not-found', uiMutated: false, fallbackSafe: false
          });
        }
        return { win: null, disc };
      }
      if (disc?.ok === false && disc.code && disc.code !== 'gemini-not-running' && fallbackPolicy === 'never') {
        throw Object.assign(new Error(formatNativeNeverError(disc)), {
          ok: false,
          code: disc.code,
          phase: 'before-send',
          uiMutated: false,
          fallbackSafe: disc.code === 'ax-not-trusted' || isFallbackSafe(disc)
        });
      }
      return { win: null, disc };
    };
    if (available()) {
      const first = await discoverOnce();
      if (first.win) return first.win;
      const missingOrNotRunning = first.disc?.code === 'gemini-not-running'
        || (first.disc?.ok === true && !first.win);
      if (missingOrNotRunning && launchIfMissing && autoLaunch) {
        let recoveredAttempts = 0;
        const MAX_DEADLOCK_RECOVERIES = 2;
        let launch = null;
        let preLaunchRecovered = false;
        if (isConfirmedZeroWindow(first.disc) && typeof fallback._confirmPersistentDeadlockAsync === 'function') {
          const deadPid = await getSingleCandidatePid(first.disc);
          if (deadPid > 0 && await fallback._confirmPersistentDeadlockAsync(deadPid, signal)) {
            const isPluginPid = fallback.pluginLaunchedPids?.has?.(deadPid) === true;
            const canRecover = typeof fallback.canRecoverDeadlock === 'function' && fallback.canRecoverDeadlock();
            if (isPluginPid && canRecover && typeof fallback._recoverDeadlockedGemini === 'function') {
              recoveredAttempts += 1;
              launch = await fallback._recoverDeadlockedGemini({
                targetPid: deadPid,
                autoLaunch,
                onStatus,
                signal,
                reason: 'NSSpellChecker AB-BA 死锁'
              });
              preLaunchRecovered = true;
            } else {
              throw Object.assign(
                new Error(`Pre-existing Gemini.app (PID ${deadPid}) appears deadlocked (NSSpellChecker AB-BA). Refusing to SIGKILL a user-opened instance.`),
                { ok: false, code: 'gemini-deadlock-detected', phase: 'before-send', uiMutated: false, fallbackSafe: false }
              );
            }
          }
        }
        if (!preLaunchRecovered) {
          const preflight = await fallback.ensureIpPreflight({ force: true });
          const refusal = await checkSessionGate(signal);
          if (refusal) throw Object.assign(new Error(refusal.error), refusal);
          if (signal?.aborted) throw abortError('Cancelled before Gemini native launch');
          const launcherPath = (typeof preflight?.launcherAppPath === 'string' && preflight.launcherAppPath.trim())
            || (typeof fallback.launcherAppPath === 'string' && fallback.launcherAppPath.trim())
            || '';
          if (!launcherPath) {
            throw Object.assign(new Error('未配置可用的 Gemini 启动器路径，已拒绝直接裸启动 Gemini.app。'), {
              ok: false,
              code: 'gemini-launcher-required',
              phase: 'before-send',
              uiMutated: false,
              fallbackSafe: false
            });
          }
          onStatus?.('正在后台启动 Gemini 桌面端…');
          const beforePids = typeof fallback._findGeminiAppPidsAsync === 'function'
            ? await fallback._findGeminiAppPidsAsync(signal).catch(() => null)
            : null;
          await launchApp(launcherPath, signal);
          if (signal?.aborted) throw abortError('Cancelled waiting for Gemini');
          launch = Array.isArray(beforePids) ? { beforeSet: new Set(beforePids), tracked: new Set() } : null;
        }
        const waitReady = async () => {
          const startedAt = now();
          const deadline = startedAt + launchTimeoutMs;
          let initializing = false;
          while (now() < deadline) {
            if (signal?.aborted) throw abortError('Cancelled waiting for Gemini');
            if (launch && typeof fallback._findGeminiAppPidsAsync === 'function' && typeof fallback._trackLaunchPids === 'function') {
              const pids = await fallback._findGeminiAppPidsAsync(signal).catch(() => []);
              await fallback._trackLaunchPids(launch, pids, signal).catch(() => {});
            }
            const polled = await discoverOnce({ duringLaunch: true, launch });
            initializing ||= polled.disc?.initializing === true;
            if (polled.win) return { win: polled.win, deadlockedPid: 0 };
            if (
              recoveredAttempts < MAX_DEADLOCK_RECOVERIES
              && (now() - startedAt) > deadlockThresholdMs
              && isConfirmedZeroWindow(polled.disc)
              && typeof fallback.canRecoverDeadlock === 'function'
              && fallback.canRecoverDeadlock()
              && typeof fallback._confirmPersistentDeadlockAsync === 'function'
              && typeof fallback._recoverDeadlockedGemini === 'function'
            ) {
              const candidatePid = await getSingleCandidatePid(polled.disc);
              if (
                candidatePid > 0
                && (!launch?.tracked || launch.tracked.has(candidatePid))
                && fallback.pluginLaunchedPids?.has?.(candidatePid) === true
                && await fallback._confirmPersistentDeadlockAsync(candidatePid, signal)
              ) {
                return { win: null, deadlockedPid: candidatePid };
              }
            }
            await sleep(Math.min(launchPollIntervalMs, Math.max(1, deadline - now())));
          }
          if (initializing) throw Object.assign(new Error('Gemini 未能在启动时限内打开主窗口。'), {
            code: 'gemini-launch-timeout', phase: 'before-send', submitted: false, fallbackSafe: false
          });
          return { win: null, deadlockedPid: 0 };
        };
        let waitOutcome = await waitReady();
        while (
          !waitOutcome.win
          && waitOutcome.deadlockedPid > 0
          && recoveredAttempts < MAX_DEADLOCK_RECOVERIES
          && typeof fallback.canRecoverDeadlock === 'function'
          && fallback.canRecoverDeadlock()
          && typeof fallback._recoverDeadlockedGemini === 'function'
        ) {
          recoveredAttempts += 1;
          launch = await fallback._recoverDeadlockedGemini({
            targetPid: waitOutcome.deadlockedPid,
            autoLaunch,
            onStatus,
            signal,
            reason: '冷启动 NSSpellChecker AB-BA 死锁'
          });
          if (!launch) break;
          waitOutcome = await waitReady();
        }
        if (waitOutcome.win) return waitOutcome.win;
      }
    }
    if (fallbackPolicy === 'never') {
      throw Object.assign(new Error('未找到可用的 Gemini.app 主窗口（已禁用 CUA 回退）。'), {
        ok: false,
        code: 'gemini-window-not-found',
        phase: 'before-send',
        uiMutated: false,
        fallbackSafe: true
      });
    }
    if (launchIfMissing && autoLaunch && typeof fallback.findMainWindow === 'function') {
      const win = await fallback.findMainWindow({ launchIfMissing, autoLaunch, signal, onStatus });
      const startUs = validStartUs(win?.expectedStartUs ?? win?.startUs);
      return win?.pid ? { pid: win.pid, windowId: win.windowId, ...(startUs ? { expectedStartUs: startUs } : {}) } : null;
    }
    return null;
  };
  /** Looking for the window touches nothing, so a refusal here states that it came before Send. */
  const resolveWindow = args => findMainWindow(args).catch(err => {
    if (err && typeof err === 'object' && !err.submissionUnconfirmed) try { err.phase ??= 'before-send'; err.stage ??= 'discover'; } catch {}
    throw err;
  });

  const canFreshWindowRetry = (errRes, allowReadOnlyImplicitZeroMutation = false) => {
    if (!errRes || errRes.ok === true) return false;
    if (!isWindowLostCode(errRes.code)) return false;
    if (errRes.submissionUnconfirmed === true) return false;
    if (errRes.uiMutated === false) return true;
    return allowReadOnlyImplicitZeroMutation && errRes.uiMutated == null;
  };

  const withFreshWindowRetry = async (resolveArgs, fn, { allowReadOnlyImplicitZeroMutation = false, catchResolveError = false } = {}) => {
    const usedCache = Boolean(fallback.cachedWindow?.pid && fallback.cachedWindow.windowId != null);
    const resolveWin = async () => (
      catchResolveError
        ? resolveWindow(resolveArgs).catch(ignoreSoftFailure)
        : resolveWindow(resolveArgs)
    );
    const win = await resolveWin();
    if (!win) return { fallback: true, res: null };
    const first = await fn(win);
    const errRes = first?.errRes ?? first?.res ?? null;
    if (usedCache && canFreshWindowRetry(errRes, allowReadOnlyImplicitZeroMutation)) {
      clearCachedWindowIfLost(errRes, win);
      const freshWin = await resolveWin().catch(ignoreSoftFailure);
      if (!freshWin) return first;
      return fn(freshWin);
    }
    return first;
  };

  const snapshotUnlocked = async (win, signal, { retry = true, forWrite = false } = {}) => {
    const delays = [250, 600];
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw abortError('Cancelled before Gemini snapshot');
      const snap = await run('snapshot', { ...windowTargetPayload(win), maxElements: 2400, forWrite }, { timeoutMs: 15_000, signal });
      if (forWrite && (snap?.minimized || snap?.bounds || snap?.width != null || snap?.height != null)
          && isNonInteractiveWindow(snap)) throw thumbnailError();
      if (!snap?.ok) clearCachedWindowIfLost(snap, win);
      const acceptable = snap?.ok === true
        && !snap.timedOut
        && !snap.ioError
        && (
          (snap.complete !== false && !snap.truncated)
          || (!forWrite && snap.truncated === true && snap.controlsComplete === true)
        );
      if (snap?.code !== 'tree-incomplete' && (!snap?.ok || acceptable)) return snap;
      // A successful read-only snapshot has no mutation fields. Explicit failures must prove safety.
      const incomplete = {
        ...snap, ok: false, code: 'tree-incomplete', phase: snap.phase ?? 'before-send',
        uiMutated: snap.uiMutated ?? (snap.ok === true ? false : undefined),
        fallbackSafe: snap.fallbackSafe ?? true,
        reason: snap.timedOut ? 'timed-out' : snap.truncated ? 'truncated' : 'incomplete'
      };
      if (!retry || !isFallbackSafe(incomplete) || attempt >= delays.length) return incomplete;
      await (opts.sleep || sleepAbortable)(delays[attempt], signal);
    }
  };

  const useFallback = (name, args, detail = null) => {
    if (args?.signal?.aborted || args?.queueSignal?.aborted) throw abortError(`Cancelled before Gemini ${name} fallback`);
    if (inventoryRefusal(detail) || detail?.code === 'image-temp-tampered') {
      throw Object.assign(new Error(detail.message || detail.code), detail, { fallbackSafe: false });
    }
    if (fallbackPolicy === 'never' || typeof fallback?.[name] !== 'function') {
      const safe = detail ? isFallbackSafe(detail) : true;
      throw Object.assign(
        new Error(detail?.error || `Native 驱动已禁用 CUA 回退（${name}${detail?.code ? `: ${detail.code}` : ''}）。`),
        {
          ok: false,
          code: detail?.code || 'native-fallback-disabled',
          phase: detail?.phase ?? 'before-send',
          uiMutated: detail?.uiMutated === true,
          fallbackSafe: safe,
          fallbackDisabled: true,
          ...(detail ? pickNativeMeta(detail) : {})
        }
      );
    }
    stats.fallback++; return fallback[name](args);
  };

  const sendUnknown = (cause, evidence) => Object.assign(new Error('Gemini native send outcome unknown; not retried'),
    { ...evidence, code: 'send-unknown', submissionUnconfirmed: true, cause });

  const checkSessionGate = async (signal) => {
    if (!checkSessionState) return null;
    let snap;
    try {
      snap = await checkSessionState({ signal });
    } catch (err) {
      if (err?.code === 'ABORT_ERR' || err?.name === 'AbortError') throw err;
      snap = { ok: false, ready: false, error: err?.message || 'session-state-probe-failed' };
    }
    if (!isSessionReady(snap)) {
      return makeSessionRefusal(sessionRefusalCode(snap), snap?.error ? { error: snap.error } : {});
    }
    return null;
  };

  /**
   * GUI lock with the caller's AbortSignal forwarded. `st` tracks the send lifecycle so a lock-level
   * failure (abort, deadlock recovery, timeout) after Send began can never look like a safe failure.
   */
  const locked = async (signal, fn) => {
    const st = { sendStarted: false, confirmed: null };
    try {
      return await fallback.withGuiLock(async () => {
        if (!st.sendStarted) {
          const refusal = await checkSessionGate(signal);
          if (refusal) return { res: refusal, errRes: refusal };
        }
        return await fn(st);
      }, signal || undefined);
    } catch (err) {
      if (err?.submissionUnconfirmed) throw err;
      if (st.confirmed) return { res: st.confirmed };
      if (st.sendStarted) throw sendUnknown(err, st.evidence);
      throw err;
    }
  };

  /** Text send shared by new task / reply. Returns helper result or throws submissionUnconfirmed. */
  // Gemini puts a prompt back into the composer when it is stopped early. Only a text listed here may be cleared.
  const sentTexts = [];
  const nativeSend = async (win, payload, st, signal, initialBeforeIds = [], checkBeforeFollowup) => {
    // Last cancellation & session-state checks before the helper starts: after this point the signal is ignored.
    if (signal?.aborted) throw abortError('Cancelled before Gemini native Send');
    const sessionRefusal = await checkSessionGate(signal);
    if (signal?.aborted) throw abortError('Cancelled before Gemini native Send');
    if (sessionRefusal) return sessionRefusal;
    checkBeforeFollowup?.();
    try {
      dispatchContext.getStore()?.verifyBeforeSend?.();
    } catch (err) {
      if (!err?.code || err.phase !== 'before-send') throw err;
      return { ...err, code: err.code, message: err.message, ok: false, phase: 'before-send',
        submitted: false, uiMutated: false, fallbackSafe: false };
    }
    let res;
    st.evidence = submissionEvidence(win, initialBeforeIds);
    st.sendStarted = true;
    const sentEntry = { text: payload.text, mode: payload.mode === 'new' ? 'new' : 'reply' };
    if (sentTexts.push(sentEntry) > 40) sentTexts.shift();
    try {
      // The signal is intentionally NOT forwarded: aborting mid-send would make the outcome unknown.
      res = await run('send', { ...windowTargetPayload(win), ...payload }, { timeoutMs: 47_000, signal: null });
    } catch (err) {
      // We cannot tell whether Send was pressed: unknown, never retried.
      throw sendUnknown(err, submissionEvidence(win, initialBeforeIds, err));
    }
    st.evidence = submissionEvidence(win, initialBeforeIds, res);
    if (!res?.ok) clearCachedWindowIfLost(res, win);
    if (res?.ok === true && res.submitted === true && res.sendState !== 'unknown') return res;
    if (res?.ok === true || mayHaveSent(res)) {
      // ok without submitted, ok:false with submitted, after-send, unknown...: never retried.
      throw Object.assign(new Error(res?.error || 'Gemini native send outcome unknown; not retried'),
        { ...pickNativeMeta(res), ...st.evidence, code: 'send-unknown', submissionUnconfirmed: true });
    }
    // Helper reported a before-send refusal: nothing was pressed (text may still be in the composer).
    st.sendStarted = false;
    const idx = sentTexts.lastIndexOf(sentEntry);
    if (idx >= 0) sentTexts.splice(idx, 1);
    return isFallbackSafe(res) ? res : { ...res, fallbackSafe: false };
  };

  /** Pre-send guard on a fresh snapshot (helper repeats it atomically right before writing). */
  const guardComposer = snap => {
    if (snap.approvalPending === true) {
      return { ok: false, phase: 'before-send', uiMutated: false, fallbackSafe: false, code: 'approval-pending', error: 'A dialog waits for the user' };
    }
    if (!Number.isFinite(snap.draftLength) || snap.draftLength < 0) {
      return {
        ok: false,
        phase: 'before-send',
        uiMutated: false,
        fallbackSafe: false,
        code: 'composer-unverified',
        error: 'Composer could not be verified; not touched'
      };
    }
    if (snap.draftLength > 0) return { ok: false, phase: 'before-send', uiMutated: false, fallbackSafe: false, code: 'draft-present', error: 'Composer contains a user draft; not touched' };
    // A connected folder chip the caller did not ask for would be submitted with our text.
    const fc = folderControls(String(snap.md || ''));
    // The folder of a finished conversation stays behind when the helper opens a new one.
    const leavable = snap.newChat === false && snap.leaveBlocked === '';
    if (!leavable && ((snap.folders ?? 0) > 0 || fc.count > 0 || fc.hasDisabledRemove)) {
      return { ok: false, phase: 'before-send', uiMutated: false, fallbackSafe: false, code: 'folder-present', error: 'Composer has a connected folder; not touched' };
    }
    const snapCount = Number.isInteger(snap.attachments) && snap.attachments > 0 ? snap.attachments : 0;
    const count = (snap.complete === true && Number.isInteger(snap.attachments) && snap.attachments >= 0)
      ? snap.attachments
      : Math.max(snapCount, countAttachmentMarkers(snap.md));
    if (count > 0) {
      return { ok: false, phase: 'before-send', uiMutated: false, fallbackSafe: false, code: 'attachment-present',
        attachmentCount: count, baselineAttachments: count,
        readComplete: snap.complete === true, stillUploading: snap.stillUploading,
        error: 'Composer already holds attachments; not touched' };
    }
    return null;
  };

  const MAX_CONNECTED_FOLDERS = 200;
  const connectedFolders = new Map();
  const rememberConnectedFolder = (id, folder) => {
    if (!id || !folder) return;
    connectedFolders.delete(id);
    connectedFolders.set(id, folder);
    while (connectedFolders.size > MAX_CONNECTED_FOLDERS) {
      const oldest = connectedFolders.keys().next().value;
      if (oldest === undefined) break;
      connectedFolders.delete(oldest);
    }
  };
  const spaceOperation = async (operation, { signal = null, deadlineMs: requestDeadlineMs } = {}) => {
    const started = Date.now();
    const deadlineMs = spaceDeadline(requestDeadlineMs, started);
    const result = (r = {}) => ({
      ok: r.ok === true, operation,
      state: r.state ?? ({ 'gemini-not-running': 'not-running', 'ax-not-trusted': 'ax-not-trusted',
        [SPACE_LOST]: 'needs-activation', 'gemini-minimized': 'minimized' }[r.code] || 'unknown'),
      reachable: r.reachable === true, fullscreen: r.fullscreen ?? null,
      autoSwoosh: r.autoSwoosh ?? null, stageManagerEnabled: r.stageManagerEnabled ?? null,
      canIsolate: r.canIsolate === true, canRecall: r.canRecall === true,
      changed: r.changed === true, returned: r.returned === true, returnReason: r.returnReason ?? '',
      elapsedMs: r.elapsedMs ?? Date.now() - started,
      ...(r.code && { code: r.code }), ...((r.message || r.error) && { message: r.message || r.error })
    });
    try {
      if (!available()) return result({ code: 'native-unavailable' });
      if (operation === 'space-status') return result(await run(operation, {}, { timeoutMs: 5000, signal }));
      const expired = () => Date.now() + 10_000 > deadlineMs || signal?.aborted;
      const timeout = () => result({ code: 'gemini-space-transition-timeout' });
      if (expired()) return timeout();
      return await fallback.withGuiLock(async () => {
        if (expired()) return timeout();
        const denied = await checkSessionGate(signal);
        if (expired()) return timeout();
        if (denied) return result(denied);
        const disc = await run('discover', {}, { timeoutMs: Math.min(10_000, deadlineMs - Date.now()), signal });
        if (expired()) return timeout();
        if (!disc?.ok) return result(disc);
        if (disc.blocked || disc.candidates?.some(c => /^AX(Dialog|Sheet|SystemDialog)$/i.test(c.subrole)
          || c.identifier === 'open-panel')) return result({ code: 'approval-pending' });
        if (disc.discoveryComplete === false) return result({ code: 'window-inventory-incomplete' });
        const candidates = disc.candidates || [];
        const mains = candidates.filter(c => selectNativeMainWindow([c]).win);
        if (!mains.length && candidates.some(c => c.minimized === true)) return result({ code: 'gemini-minimized' });
        if (mains.length !== 1) return result({ code: mains.length ? 'window-ambiguous' : 'gemini-window-not-found' });
        const target = windowTargetPayload(mains[0]);
        if (!target.expectedStartUs) return result({ code: 'window-identity-mismatch' });
        const refusal = await checkSessionGate(signal);
        if (expired()) return timeout();
        if (refusal) return result(refusal);
        // Swift checks the absolute cutoff at the write. Never interrupt recovery after a write.
        return result(await run(operation, { ...target, deadlineMs }, { timeoutMs: 22_000, signal: null }));
      }, signal ?? undefined);
    } catch (err) {
      if (signal?.aborted || Date.now() >= deadlineMs) return result({ code: 'gemini-space-transition-timeout' });
      if (err?.name === 'AbortError') throw err;
      return result({ code: err?.code || 'space-operation-failed', message: err?.message });
    }
  };
  const native = {
    spaceStatus: args => spaceOperation('space-status', args),
    isolateSpace: args => spaceOperation('isolate-space', args),
    recallSpace: args => spaceOperation('recall-space', args),
    nativeStats: stats,
    isNativeAvailable: available,
    fallbackPolicy,

    async dispatchNewTask(args) {
      const { text, shortTag = '', modelLabel = '', autoLaunch = fallback.autoLaunch, signal = null, onStatus = null } = args;
      // Same contract as cua: a required-but-missing vision folder is never sent, natively or via cua.
      const visionErr = requiredVisionError(args);
      if (visionErr) {
        throw Object.assign(new Error(visionErr), { code: 'vision-unconfirmed' });
      }
      if (!available()) return useFallback('dispatchNewTask', args);
      // Even a text-only successor must let prepare verify and remove our own unexpired leftover.
      const hasFreshLeftover = Boolean(
        fallback.leftoverFolders
        && Array.isArray(fallback.leftoverFolders.folders)
        && fallback.leftoverFolders.folders.length > 0
        && Date.now() - fallback.leftoverFolders.at < 30 * 60_000
      );
      if (hasVisionPayload(args) || hasFreshLeftover) {
        const outcome = await runNativeMediaTransaction({
          mode: 'new',
          args,
          runtime: fallback,
          run,
          locked,
          checkSessionGate,
          resolveWindow,
          windowTargetPayload,
          clearCachedWindowIfLost,
          snapshotUnlocked,
          nativeSend,
          isFallbackSafe,
          formatNativeNeverError,
          fallbackPolicy,
          stats,
          identityTimeoutMs,
          identityIntervalMs,
          sleep
        });
        if (outcome.fallback) return useFallback('dispatchNewTask', args, outcome.res || null);
        const res = outcome.res;
        if (res?.ok && res.convId && res.connectedFolder) rememberConnectedFolder(res.convId, res.connectedFolder);
        else if (res?.ok && res.convId && !res.visionConnected) connectedFolders.delete(res.convId);
        if (!res?.ok) {
          const msg = fallbackPolicy === 'never'
            ? (res?.error || 'Gemini Desktop dispatch failed')
            : `Gemini Desktop dispatch failed: ${res?.error || 'unknown'}`;
          throw Object.assign(new Error(msg), {
            ok: false,
            code: res?.code || 'dispatch-failed',
            ...(res?.name === 'AbortError' && { name: 'AbortError' }),
            ...pickNativeMeta(res)
          });
        }
        return res;
      }
      const outcome = await locked(signal, async st => {
        await fallback.ensureIpPreflight();
        const refusal = await checkSessionGate(signal);
        if (refusal) return { res: refusal, errRes: refusal };
        if (signal?.aborted) throw abortError('Cancelled before Gemini native dispatch');
        return withFreshWindowRetry({ launchIfMissing: true, autoLaunch, signal, onStatus }, async win => {
          const windowVersion = fallback.cachedWindowVersion;
          const before = await snapshotUnlocked(win, signal, { forWrite: true });
          if (!before?.ok) {
            if (fallbackPolicy === 'never') return { res: { ...before, error: formatNativeNeverError(before) }, errRes: before };
            return isFallbackSafe(before) ? { fallback: true, res: before, errRes: before } : { res: before, errRes: before };
          }
          const blocked = guardComposer(before);
          if (blocked) return { res: { ...blocked, stage: 'snapshot' } };
          const initialBeforeIds = parseSidebar(before.md).map(r => r.convId);
          const freshReq = getFreshConversationReq(fallback, win);
          const needFresh = Boolean(freshReq);
          const sent = await nativeSend(win, {
            mode: 'new', text, modelLabel, switchModel: true, expectAttachments: 0,
            ...(needFresh ? { forceNewChat: true, ...(freshReq.rolledBackConvId ? { detourConvId: freshReq.rolledBackConvId } : {}) } : {})
          }, st, signal, initialBeforeIds);
          if (!sent.ok) {
            if (fallbackPolicy === 'never') return { res: { ...sent, error: formatNativeNeverError(sent) }, errRes: sent };
            return isFallbackSafe(sent) ? { fallback: true, res: sent, errRes: sent } : { res: sent, errRes: sent };
          }
          const beforeIds = [...new Set([
            ...initialBeforeIds,
            ...(needFresh && freshReq.rolledBackConvId ? [freshReq.rolledBackConvId] : []),
            ...(Array.isArray(sent.sidebarBefore) ? sent.sidebarBefore.filter(id => typeof id === 'string' && id) : [])
          ])];
          stats.native++;
          fallback.notifySubmitted?.(args.onSubmitted, win);
          // Identity: the Send is confirmed; failures below never resend, they only leave identityPending.
          // Keep rolledBackConvId in beforeIds (blocking untagged fallback) without unconditionally blacklisting it
          // in foreignIds: Gemini 1.159.5 can cleanly reuse a 0-heading empty slot even after forced New chat,
          // while any mixed/dirty slot is rejected & added to foreignIds by evaluateSendIdentityProof / resolveNewConversation.
          const beforeSet = new Set(beforeIds);
          const observed = new Set();
          const foreignIds = new Set();
          const started = sent.started === true;
          let picked = evaluateSendIdentityProof(sent, foreignIds);
          let identityRefusalCode = '';
          const actualModelLabel = resolveActualModelLabel(sent, modelLabel);
          const result = () => ({
            ok: true, submitted: true, sendState: 'confirmed', backend: 'native',
            started: started || !!picked, convId: picked?.convId || '', title: picked?.title || '',
            beforeIds, observedNewIds: [...observed], foreignIds: [...foreignIds], actualModelLabel, identityPending: !picked,
            ...(identityRefusalCode ? { identityRefusalCode } : {})
          });
          st.confirmed = result();
          const deadline = Date.now() + identityTimeoutMs;
          try {
            while (!picked && Date.now() < deadline && !signal?.aborted) {
              const snap = await snapshotUnlocked(win, signal, { retry: false }).catch(() => null);
              if (inventoryRefusal(snap)) {
                identityRefusalCode = snap.code;
                st.confirmed = result();
                return { res: st.confirmed };
              }
              // Same pid/windowId as the send; the helper re-verifies bundle id + window id on every read.
              if (snap?.ok) {
                const rows = parseSidebar(snap.md);
                for (const r of rows) if (!beforeSet.has(r.convId)) observed.add(r.convId);
                picked = resolveNewConversation(snap, rows, beforeSet, shortTag, started && observed.size === 1, foreignIds);
                for (const id of foreignIds) observed.delete(id);
              }
              st.confirmed = result();
              if (!picked) await sleep(identityIntervalMs);
            }
            // If cancelled immediately after confirmed Send before picking convId, do one bounded
            // read-only snapshot so cancellation can still target the created conversation (exact tag only).
            if (!picked && signal?.aborted) {
              const snap = await snapshotUnlocked(win, null, { retry: false }).catch(() => null);
              if (inventoryRefusal(snap)) {
                identityRefusalCode = snap.code;
                st.confirmed = result();
                return { res: st.confirmed };
              }
              if (snap?.ok) {
                const rows = parseSidebar(snap.md);
                for (const r of rows) if (!beforeSet.has(r.convId)) observed.add(r.convId);
                picked = resolveNewConversation(snap, rows, beforeSet, shortTag, false, foreignIds);
                for (const id of foreignIds) observed.delete(id);
                st.confirmed = result();
              }
            }
          } catch {
            // Never let a post-send read failure turn a confirmed submission into an error.
          }
          if (picked?.convId) {
            connectedFolders.delete(picked.convId);
            if (needFresh) {
              clearFreshConversationReq(fallback, win);
            }
          }
          if (windowVersion != null && fallback.cachedWindowVersion === windowVersion && !fallback.cachedWindow) {
            fallback.cachedWindow = { ...win };
          }
          return { res: result() };
        });
      });
      if (outcome.fallback) return useFallback('dispatchNewTask', args, outcome.res);
      const res = outcome.res;
      if (!res?.ok) {
        const msg = fallbackPolicy === 'never' ? (res?.error || 'Gemini Desktop dispatch failed') : `Gemini Desktop dispatch failed: ${res?.error || 'unknown'}`;
        throw Object.assign(new Error(msg), {
          ok: false,
          code: res?.code || 'dispatch-failed',
          ...pickNativeMeta(res)
        });
      }
      return res;
    },

    async replyToConversation(args) {
      const {
        convId, text,
        expectedTitle = '', shortTag = '', taskRoot = '',
        autoLaunch = fallback.autoLaunch, signal = null, onStatus = null
      } = args;
      const visionErr = requiredVisionError(args);
      if (visionErr) return { ok: false, code: 'vision-unconfirmed', error: visionErr };
      if (!available()) return useFallback('replyToConversation', args);
      if (!convId) return { ok: false, code: 'conversation-not-found', error: 'Missing confirmed convId' };
      if (hasVisionPayload(args)) {
        const previous = args.priorFolder || args.keepFolder;
        if (previous && !verifyFolderBinding({ ...args, priorFolder: previous, folder: previous }, connectedFolders.get(convId))) {
          return { ok: false, code: 'folder-mismatch', fallbackSafe: false, error: '目录与会话绑定路径不符。' };
        }
        const outcome = await runNativeMediaTransaction({
          mode: 'reply',
          args,
          // The page already shows this folder, whether or not the message gets sent.
          onFolder: folder => folder ? rememberConnectedFolder(convId, folder) : connectedFolders.delete(convId),
          runtime: fallback,
          run,
          locked,
          checkSessionGate,
          resolveWindow,
          windowTargetPayload,
          clearCachedWindowIfLost,
          snapshotUnlocked,
          nativeSend,
          isFallbackSafe,
          formatNativeNeverError,
          fallbackPolicy,
          stats,
          identityTimeoutMs,
          identityIntervalMs,
          sleep
        });
        if (outcome.res?.ok) {
          if (outcome.res.connectedFolder) rememberConnectedFolder(convId, outcome.res.connectedFolder);
          else connectedFolders.delete(convId);
        }
        return outcome.fallback ? useFallback('replyToConversation', args, outcome.res || null) : outcome.res;
      }
      const outcome = await locked(args.queueSignal ?? signal, async st => {
        args.checkBeforeFollowup?.();
        await fallback.ensureIpPreflight();
        const refusal = await checkSessionGate(signal);
        if (refusal) return { res: refusal, errRes: refusal };
        if (signal?.aborted) throw abortError('Cancelled before Gemini native reply');
        return withFreshWindowRetry({ launchIfMissing: true, autoLaunch, signal, onStatus }, async win => {
          const sent = await nativeSend(win, {
            mode: 'reply',
            convId,
            text,
            expectedTitle,
            shortTag,
            taskRoot,
            modelLabel: '',
            switchModel: false,
            allowFocus: true,
            expectAttachments: 0
          }, st, signal, [], args.checkBeforeFollowup);
          if (!sent.ok) {
            if (fallbackPolicy === 'never') {
              return { res: { ...sent, ok: false, error: formatNativeNeverError(sent), backend: 'native' }, errRes: sent };
            }
            return isFallbackSafe(sent) ? { fallback: true, res: sent, errRes: sent } : { res: { ...sent, ok: false, backend: 'native' }, errRes: sent };
          }
          stats.native++;
          fallback.notifySubmitted?.(args.onSubmitted, win);
          st.confirmed = {
            ...sent,
            actualModelLabel: resolveActualModelLabel(sent, ''),
            backend: 'native'
          };
          return { res: st.confirmed };
        });
      });
      return outcome.fallback ? useFallback('replyToConversation', args, outcome.res) : outcome.res;
    },

    async inspectConversation(args) {
      const { convId, signal = null } = args;
      if (!available()) return useFallback('inspectConversation', args);
      const outcome = await fallback.withGuiLock(async () => {
        return withFreshWindowRetry({ signal }, async win => {
          let res;
          try {
            res = await run('inspect', {
              ...windowTargetPayload(win),
              maxElements: 2400,
              convId,
              expectedTitle: args.expectedTitle || '',
              shortTag: args.shortTag || '',
              taskRoot: args.taskRoot || '',
              ...(args.tagOnly && { tagOnly: true }),
              allowFocus: args.allowFocus ?? true,
              onlyWhenBackground: args.onlyWhenBackground ?? true
            }, { timeoutMs: 15_000, signal });
          } catch (err) {
            if (signal?.aborted || err?.name === 'AbortError') throw err;
            const explicitSafe = err?.uiMutated === false && err?.fallbackSafe === true && err?.submissionUnconfirmed !== true;
            res = {
              ok: false,
              code: err?.code || 'inspect-failed',
              phase: err?.phase ?? 'before-send',
              uiMutated: err?.uiMutated === true,
              fallbackSafe: explicitSafe,
              ...pickNativeMeta(err),
              error: err?.message || String(err)
            };
          }
          const inspectAcceptable = res?.ok === true
            && !res.timedOut
            && !res.ioError
            && (
              (res.complete !== false && !res.truncated)
              || (res.truncated === true && res.controlsComplete === true)
            );
          if (inspectAcceptable) {
            return {
              res: {
                ok: true,
                parsed: parseConversationState(res.md),
                folderDialog: parseFolderDialog(res.md),
                navigated: Boolean(res.navigated),
                uiMutated: Boolean(res.uiMutated),
                truncated: Boolean(res.truncated),
                controlsComplete: res.controlsComplete === true,
                backend: 'native'
              }
            };
          }
          const normalized = res?.ok === true
            ? {
                ...res,
                ok: false,
                code: 'tree-incomplete',
                phase: res.phase || 'before-send',
                uiMutated: Boolean(res.uiMutated),
                fallbackSafe: res.uiMutated === true ? false : (res.fallbackSafe ?? true)
              }
            : (res && typeof res === 'object' ? res : { ok: false, code: 'inspect-failed', phase: 'before-send', uiMutated: false, fallbackSafe: false });
          clearCachedWindowIfLost(normalized, win);
          if (normalized.uiMutated === true) {
            return {
              res: {
                ...normalized,
                ok: false,
                fallbackSafe: false,
                error: fallbackPolicy === 'never'
                  ? formatNativeNeverError(normalized)
                  : (normalized.error || formatNativeNeverError(normalized)),
                backend: 'native'
              },
              errRes: normalized
            };
          }
          if (fallbackPolicy === 'never') {
            return {
              res: {
                ...normalized,
                ok: false,
                code: normalized.code || 'inspect-failed',
                ...pickNativeMeta(normalized),
                error: formatNativeNeverError(normalized),
                backend: 'native'
              },
              errRes: normalized
            };
          }
          return isFallbackSafe(normalized)
            ? { fallback: true, res: normalized, errRes: normalized }
            : {
                res: {
                  ...normalized,
                  ok: false,
                  code: normalized.code || 'inspect-failed',
                  ...pickNativeMeta(normalized),
                  error: normalized.error || formatNativeNeverError(normalized),
                  backend: 'native'
                },
                errRes: normalized
              };
        }, { allowReadOnlyImplicitZeroMutation: true, catchResolveError: fallbackPolicy !== 'never' });
      }, args.queueSignal ?? signal ?? undefined);
      return outcome.fallback ? useFallback('inspectConversation', args, outcome.res) : outcome.res;
    },

    async stopConversation(args) {
      const { convId, signal = null } = args;
      if (!convId) return { ok: false, error: 'Missing confirmed convId' };
      if (!available()) return useFallback('stopConversation', args);
      const outcome = await fallback.withGuiLock(async () => {
        return withFreshWindowRetry({ signal }, async win => {
          // Window lookup may have awaited: re-check cancellation before the helper can click Stop.
          if (signal?.aborted) return { res: { ok: false, code: 'ABORT_ERR', error: 'Cancelled before Gemini native stop' } };
          const matchTag = args.runTag || args.shortTag || '';
          const matchedEntries = matchTag
            ? sentTexts.filter(entry =>
                entry.text.startsWith(`[GD:${matchTag}]`)
                || entry.text.startsWith(`[GD:${matchTag}:`)
                || (!args.runTag && entry.text.startsWith(`[GD:${matchTag}-`)))
            : [];
          const newChatSentTexts = args.allowNewChatRollback === true && matchTag
            ? matchedEntries.filter(entry => entry.mode === 'new').map(entry => entry.text)
            : [];
          let res;
          try {
            res = await run('stop', {
              ...windowTargetPayload(win),
              convId,
              expectedTitle: args.expectedTitle || '',
              shortTag: args.shortTag || '',
              taskRoot: args.taskRoot || '',
              ...(args.tagOnly && { tagOnly: true }),
              sentTexts: matchedEntries.map(entry => entry.text),
              newChatSentTexts,
              allowFocus: true
            }, { timeoutMs: 15_000, signal: null });
          } catch (err) {
            if (isFallbackSafe(err)) return { fallback: true, res: err, errRes: err };
            return { res: { ok: false, code: 'stop-unknown', error: err?.message || String(err) }, errRes: err };
          }
          if (!res?.ok) clearCachedWindowIfLost(res, win);
          if (res?.ok && res.rolledBackToNewChat === true && res.freshChatPressed !== true) {
            recordFreshConversationReq(fallback, win, convId);
          }
          if (fallbackPolicy === 'never') {
            return {
              res: {
                ...res,
                ...(res?.ok ? {} : { error: formatNativeNeverError(res) }),
                backend: 'native'
              },
              errRes: res?.ok ? null : res
            };
          }
          return !res?.uiMutated && isFallbackSafe(res)
            ? { fallback: true, res, errRes: res }
            : { res: { ...res, backend: 'native' }, errRes: res?.ok ? null : res };
        }, { catchResolveError: fallbackPolicy !== 'never' });
      }, signal || undefined);
      return outcome.fallback ? useFallback('stopConversation', args, outcome.res) : outcome.res;
    },

    /** Whether the user has already authorised this exact folder. Leaves a blank new-chat page behind. */
    async checkFolder({ path, dropFolder = false, autoLaunch = fallback.autoLaunch, signal = null }) {
      if (!available()) return { ok: false, code: 'native-unavailable', error: '原生桌面驱动不可用。' };
      const outcome = await locked(signal, async () => {
        await fallback.ensureIpPreflight();
        const refusal = await checkSessionGate(signal);
        if (refusal) return { res: refusal, errRes: refusal };
        return withFreshWindowRetry({ launchIfMissing: true, autoLaunch, signal }, async win => {
          const target = windowTargetPayload(win);
          const prep = await run('prepare', { ...target, mode: 'new', model: '', allowFocus: true, allowModelSwitch: false,
            priorFolder: '', connectFolder: '', connectFolders: [path], requireFolder: false, ...(dropFolder && { dropFolder: true }) },
          { timeoutMs: PREPARE_TIMEOUT_MS, signal: null });
          if (inventoryRefusal(prep)) return { res: prep };
          if (prep?.folderSelectionAttempted && prep.selectedFolder) {
            const detach = () => run('detach-folder', { ...target, mode: 'new', folders: [prep.selectedFolder], allowFocus: false },
              { timeoutMs: 15_000, signal: null }).catch(() => null);
            let detached = await detach();
            if (!detached?.ok && !inventoryRefusal(detached)) detached = await detach();
            if (inventoryRefusal(detached)) return { res: detached };
            if (!detached?.ok) {
              return { res: { ok: false, code: 'folder-cleanup-required', error: 'Gemini 的新对话页上还留着文件夹标签，请手动移除后再试。' } };
            }
          }
          if (prep?.ok && prep.folderConnected && prep.connectedFolder === path) return { res: { ok: true, authorized: true } };
          if (prep?.code === 'folder-not-authorized' && hasCleanNoFolderProof(prep)) return { res: { ok: true, authorized: false } };
          return { res: { ok: false, code: prep?.code || 'folder-check-failed', error: prep?.message || prep?.error || '' }, errRes: prep };
        });
      });
      return outcome.res ?? { ok: false, code: 'gemini-window-not-found', error: '没有找到 Gemini 窗口。' };
    },

    /** Opens Gemini's own window for choosing a folder. The user chooses and confirms there. */
    async openFolderPanel({ path, autoLaunch = fallback.autoLaunch, signal = null }) {
      if (!available()) return { ok: false, code: 'native-unavailable', error: '原生桌面驱动不可用。' };
      const outcome = await locked(signal, () => withFreshWindowRetry({ launchIfMissing: true, autoLaunch, signal }, async win => {
        const res = await run('choose-folder', { ...windowTargetPayload(win), mode: 'new', model: '', path }, { timeoutMs: PREPARE_TIMEOUT_MS, signal: null });
        return { res, errRes: res?.ok ? null : res };
      }));
      return outcome.res ?? { ok: false, code: 'gemini-window-not-found', error: '没有找到 Gemini 窗口。' };
    },

    /** Whether that window is still open. Only looks. */
    async folderPanelOpen({ signal = null } = {}) {
      const outcome = await locked(signal, () => withFreshWindowRetry({ signal }, async win => {
        const res = await run('choose-folder', { ...windowTargetPayload(win), check: true }, { timeoutMs: 10_000, signal });
        return { res, errRes: res?.ok ? null : res };
      }));
      return outcome.res ?? { ok: false, code: 'gemini-window-not-found' };
    },

    async getSidebar(args = {}) {
      if (!available()) return useFallback('getSidebar', args);
      const outcome = await fallback.withGuiLock(async () => {
        return withFreshWindowRetry({ signal: args.signal }, async win => {
          const snap = await snapshotUnlocked(win, args.signal).catch(err => ({
            ok: false, code: err?.code || 'snapshot-failed', error: err?.message,
            phase: 'before-send', uiMutated: false, fallbackSafe: true
          }));
          return { res: snap, errRes: snap?.ok ? null : snap };
        }, { allowReadOnlyImplicitZeroMutation: true, catchResolveError: fallbackPolicy !== 'never' });
      }, args.queueSignal ?? args.signal ?? undefined);
      const snapshot = outcome?.fallback ? null : outcome?.res;
      return snapshot?.ok ? parseSidebar(snapshot.md) : useFallback('getSidebar', args, snapshot);
    },

    /** Read-only view for the check after an update. Never launches, focuses or falls back to another driver. */
    async checkInterface({ signal = null } = {}) {
      if (!available()) return { ok: false, code: 'native-unavailable' };
      return fallback.withGuiLock(async () => {
        // Always finds the window anew: an update restarts Gemini, and the remembered window belongs to the old one.
        const disc = await run('discover', {}, { timeoutMs: 5000, signal });
        if (inventoryRefusal(disc)) return disc;
        const picked = disc?.ok && Array.isArray(disc.candidates) ? selectNativeMainWindow(disc.candidates) : null;
        if (!picked?.win) return { ok: false, code: picked?.code || 'gemini-window-not-found' };
        const snap = await run('snapshot', { ...windowTargetPayload(picked.win), maxElements: 2400 }, { timeoutMs: 5000, signal });
        if (inventoryRefusal(snap)) return snap;
        return { ok: snap?.ok === true && !snap.timedOut && !snap.ioError, code: snap?.code, complete: snap?.complete !== false || snap?.controlsComplete === true,
          chatPage: snap?.chatPage, controls: snap?.controls };
      }, signal ?? undefined);
    },

    async getSubmissionSnapshot({ signal = null, queueSignal = null, expectedAppIdentity = null } = {}) {
      if (!available()) return { ok: false, code: 'native-unavailable' };
      return fallback.withGuiLock(async () => {
        const win = await findMainWindow({ signal, launchIfMissing: false });
        if (!win) return { ok: false, code: 'gemini-window-not-found' };
        const startUs = validStartUs(win.expectedStartUs ?? win.startUs ?? kernelProcessInfo(win.pid)?.startUs) ?? null;
        if (expectedAppIdentity && (
          (expectedAppIdentity.pid != null && win.pid !== expectedAppIdentity.pid) ||
          (expectedAppIdentity.windowId != null && win.windowId !== expectedAppIdentity.windowId) ||
          (expectedAppIdentity.startUs != null && startUs !== expectedAppIdentity.startUs)
        )) {
          return { ok: false, code: 'window-identity-mismatch' };
        }
        const snap = await run('snapshot', { ...windowTargetPayload(win), ...(startUs ? { expectedStartUs: startUs } : {}), maxElements: 2400, forWrite: false },
          { timeoutMs: 15_000, signal });
        if (inventoryRefusal(snap)) return snap;
        if (snap?.code === 'process-identity-mismatch') return { ok: false, code: 'window-identity-mismatch' };
        if (!snap?.ok || snap.timedOut || snap.ioError) return { ok: false, code: snap?.code || 'snapshot-failed' };
        return {
          ok: true, md: snap.md, rows: parseSidebar(snap.md), complete: snap.complete === true,
          newChat: snap.newChat === true, selectedConvId: snap.selectedConvId || '',
          selectionState: snap.selectionState || '', hasStop: snap.hasStop === true,
          pid: win.pid, startUs, windowId: win.windowId
        };
      }, queueSignal ?? signal ?? undefined);
    },

    async getSidebarEvidence(args = {}) {
      if (!available()) {
        if (typeof fallback.getSidebarEvidence === 'function') return useFallback('getSidebarEvidence', args);
        throw Object.assign(new Error('Native helper unavailable'), { code: 'native-unavailable' });
      }
      const outcome = await fallback.withGuiLock(async () => {
        return withFreshWindowRetry({ signal: args.signal }, async win => {
          const snap = await snapshotUnlocked(win, args.signal).catch(err => ({
            ok: false, code: err?.code || 'snapshot-failed', error: err?.message,
            phase: 'before-send', uiMutated: false, fallbackSafe: true
          }));
          if (!snap?.ok) return { res: snap, errRes: snap };
          return {
            res: {
              ok: true,
              rows: parseSidebar(snap.md),
              complete: snap.complete !== false,
              truncated: Boolean(snap.truncated),
              sidebarBounded: snap.sidebarBounded === true,
              timedOut: Boolean(snap.timedOut),
              pid: win.pid,
              startUs: validStartUs(win.expectedStartUs ?? win.startUs) ?? null,
              windowId: win.windowId
            }
          };
        }, { allowReadOnlyImplicitZeroMutation: true, catchResolveError: fallbackPolicy !== 'never' });
      }, args.queueSignal ?? args.signal ?? undefined);
      if (outcome?.fallback) {
        if (typeof fallback.getSidebarEvidence === 'function') return useFallback('getSidebarEvidence', args, outcome.res);
        throw Object.assign(new Error(outcome.res?.error || 'Gemini.app main window not found'), {
          ok: false,
          code: outcome.res?.code || 'gemini-window-not-found',
          phase: 'before-send',
          uiMutated: false,
          fallbackSafe: true
        });
      }
      if (outcome?.res?.ok) return outcome.res;
      if (typeof fallback.getSidebarEvidence === 'function') return useFallback('getSidebarEvidence', args, outcome?.res);
      throw Object.assign(new Error(outcome?.res?.error || formatNativeNeverError(outcome?.res)), {
        ok: false,
        code: outcome?.res?.code || 'snapshot-failed',
        ...pickNativeMeta(outcome?.res)
      });
    },

    async detachVisionFolder(args = {}) {
      const {
        convId = '',
        titleHint = '',
        expectedTitle = '',
        shortTag = '',
        taskRoot = '',
        folder = '',
        signal = null,
        queueSignal = null
      } = args;
      if (!verifyFolderBinding(args, connectedFolders.get(convId))) {
        return { ok: false, detached: false, code: 'folder-mismatch', fallbackSafe: false,
          error: '缺少一致的会话目录绑定，已保留当前目录。' };
      }
      if (!available()) return useFallback('detachVisionFolder', args);
      const outcome = await fallback.withGuiLock(async () => {
        return withFreshWindowRetry({ signal }, async win => {
          if (signal?.aborted) {
            return { res: { ok: false, detached: false, code: 'ABORT_ERR', error: 'Cancelled before Gemini native detach-folder' } };
          }
          let res;
          try {
            res = await run('detach-folder', {
              ...windowTargetPayload(win),
              convId,
              titleHint: titleHint || expectedTitle || '',
              shortTag,
              taskRoot,
              folder,
              allowFocus: true
            }, { timeoutMs: 20_000, signal });
          } catch (err) {
            if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') throw err;
            return {
              res: {
                ok: false,
                detached: false,
                code: err?.code || 'folder-detach-failed',
                phase: err?.phase ?? 'before-send',
                uiMutated: err?.uiMutated !== false,
                fallbackSafe: false,
                ...pickNativeMeta(err),
                error: err?.message || String(err),
                backend: 'native'
              }
            };
          }
          if (!res?.ok) clearCachedWindowIfLost(res, win);
          if (res?.ok === true && res.detached === true) {
            connectedFolders.delete(convId);
            stats.native++;
            return { res: { ...res, ok: true, detached: true, backend: 'native' } };
          }
          if (fallbackPolicy === 'never') {
            return {
              res: {
                ...res,
                ok: false,
                detached: false,
                error: res?.error || res?.message || formatNativeNeverError(res),
                backend: 'native'
              },
              errRes: res
            };
          }
          return !res?.uiMutated && isFallbackSafe(res)
            ? { fallback: true, res, errRes: res }
            : { res: { ...res, ok: false, detached: false, backend: 'native' }, errRes: res };
        }, { catchResolveError: fallbackPolicy !== 'never' });
      }, queueSignal ?? signal ?? undefined);
      return outcome.fallback ? useFallback('detachVisionFolder', args, outcome.res || null) : outcome.res;
    },

    /**
     * Read-only event stream (no GUI lock, never clicks). Yields
     * { type: 'state', convId, selected, running, approval, parsed, at } on every tree change,
     * { type: 'approval', action } when an approval appears (humans approve; we never press it),
     * then { type: 'end' }.
     */
    async *observeConversation({ convId, intervalMs = 500, durationMs = 30_000, debounceMs, maxWaitMs, signal = null } = {}) {
      if (!available()) throw Object.assign(new Error('Native helper unavailable'), { code: 'native-unavailable' });
      let lastApproval = null;
      let restartsRemaining = 1;
      const startedAt = Date.now();
      while (true) {
        if (signal?.aborted) return;
        const win = await resolveWindow({ signal });
        if (!win) throw Object.assign(new Error('Gemini.app main window not found'), { code: 'gemini-window-not-found' });
        const remainingDurationMs = Number.isFinite(durationMs) && durationMs > 0
          ? Math.max(1, durationMs - (Date.now() - startedAt))
          : durationMs;
        let shouldRestart = false;
        try {
          for await (const ev of observe({ ...windowTargetPayload(win), targetConvId: convId, intervalMs, durationMs: remainingDurationMs, debounceMs, maxWaitMs }, { signal })) {
            if (inventoryRefusal(ev)) throw Object.assign(new Error(ev.code), ev);
            if (ev?.type === 'meta') continue;
            if (ev?.type === 'window-lost' || (ev?.ok === false && isWindowLostCode(ev?.code))) {
              const code = ev?.code || 'window-lost';
              clearCachedWindowIfLost({ code }, win);
              if (restartsRemaining > 0) {
                restartsRemaining -= 1;
                shouldRestart = true;
                break;
              }
              throw Object.assign(new Error(`Gemini native observer failed: ${code}`), { code });
            }
            if (ev?.ok === false && ev?.code) {
              // Helper refused before observing (AX not trusted, etc.): surface it instead of a silent empty stream.
              clearCachedWindowIfLost(ev, win);
              throw Object.assign(new Error(`Gemini native observer failed: ${ev.code}`), { code: ev.code });
            }
            if (ev?.type !== 'state') { if (ev?.type === 'end') yield { type: 'end' }; continue; }
            const stateAcceptable = ev.complete !== false || (ev.truncated === true && ev.controlsComplete === true);
            if (!stateAcceptable) continue;
            restartsRemaining = 1;
            const selected = ev.filtered !== true && ev.selectedConvId === convId;
            const parsed = parseConversationState(selected ? ev.md : '');
            yield { type: 'state', convId, selected, running: selected && ev.hasStop === true, approval: selected && parsed.popupCount > 0, parsed, at: ev.at };
            const approval = selected && parsed.popupCount > 0 ? (parsed.action || '(unknown)') : null;
            if (approval && approval !== lastApproval) yield { type: 'approval', convId, action: approval, at: ev.at };
            lastApproval = approval;
          }
        } catch (err) {
          if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') throw err;
          if (inventoryRefusal(err)) {
            invalidateInventory();
            throw Object.assign(err, { fallbackSafe: false });
          }
          if (isWindowLostCode(err?.code)) {
            clearCachedWindowIfLost({ code: err.code }, win);
            if (restartsRemaining > 0) {
              restartsRemaining -= 1;
              shouldRestart = true;
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
        if (!shouldRestart) break;
      }
    }
  };

  return new Proxy(native, {
    get(target, prop) {
      if (Object.hasOwn(target, prop)) return target[prop];
      if (fallbackPolicy === 'never' && !NEVER_ALLOWED_FALLBACK_PROPS.has(prop)) return undefined;
      const v = fallback[prop];
      return typeof v === 'function' ? v.bind(fallback) : v;
    },
    set(target, prop, value) {
      if (Object.hasOwn(target, prop)) target[prop] = value;
      else if (fallbackPolicy !== 'never' || prop === 'cachedWindow') fallback[prop] = value;
      else return false;
      return true;
    },
    has(target, prop) {
      if (prop in target) return true;
      if (fallbackPolicy === 'never') return NEVER_ALLOWED_FALLBACK_PROPS.has(prop) && prop in fallback;
      return prop in fallback;
    }
  });
}

function hasVisionPayload(args) {
  if (!args || typeof args !== 'object') return false;
  return Boolean(
    (Array.isArray(args.images) && args.images.length > 0)
    || args.visionFolder
    || (Array.isArray(args.connectFolders) && args.connectFolders.length > 0)
    || args.priorFolder
    || args.keepFolder
  );
}

function mapHybridUnavailableError(failure) {
  const code = failure?.code;
  const meta = pickNativeMeta(failure);
  if (failure?.uiMutated === true || failure?.submissionUnconfirmed === true || failure?.clickedStop === true) {
    if (failure instanceof Error) return failure;
    return Object.assign(
      new Error(failure?.error || formatNativeNeverError(failure)),
      { ...meta, code: code || 'native-operation-failed', cause: failure }
    );
  }
  if (code === 'model-mismatch' || code === 'model-selector-missing') {
    const modelNote = failure?.currentModel ? `（当前模型：${failure.currentModel}）` : '';
    return Object.assign(
      new Error(`目标模型与当前会话模型不匹配${modelNote}，且当前未启用 CUA 无法自动切换模型。`),
      { ...meta, code: 'model-switch-unavailable', cause: failure }
    );
  }
  if (code === 'conversation-not-selected') {
    return Object.assign(
      new Error(failure?.error || failure?.message || '目标会话当前未在 Gemini.app 中选中，且当前未启用 CUA 无法切换会话。'),
      { ...meta, code: 'conversation-not-selected', cause: failure }
    );
  }
  if (code === 'conversation-not-visible') {
    return Object.assign(
      new Error(failure?.error || failure?.message || '目标会话当前不在 Gemini.app 可见侧栏中，且当前未启用 CUA 无法自动滚屏查找。'),
      { ...meta, code: 'conversation-not-visible', cause: failure }
    );
  }
  if (code === 'gemini-active-no-focus') {
    return Object.assign(
      new Error(failure?.error || failure?.message || 'Gemini.app 当前位于前台，为避免打断用户操作未切换会话，且当前未启用 CUA。'),
      { ...meta, code: 'gemini-active-no-focus', cause: failure }
    );
  }
  if (failure instanceof Error) return failure;
  return Object.assign(
    new Error(failure?.error || formatNativeNeverError(failure)),
    { ...meta, code: code || 'native-fallback-disabled', cause: failure }
  );
}

function isHardNoFallback(failure) {
  return Boolean(
    failure?.uiMutated === true
    || failure?.submissionUnconfirmed === true
    || failure?.clickedStop === true
    || failure?.navigationAttempted === true
    || failure?.modelSwitchAttempted === true
    || failure?.popoverDismissed === false
    || failure?.pasteAttempted === true
    || failure?.folderSelectionAttempted === true
    || failure?.folderMutationAttempted === true
    || failure?.menuClosed === false
    || failure?.contextStable === false
    || (failure?.pasteState != null && failure.pasteState !== 'not-pasted')
    || (failure?.pastedCount ?? 0) > 0
    || failure?.submitted === true
    || failure?.attachedInUi === true
    || failure?.visionConnected === true
    || FALLBACK_HARD_REFUSAL_CODES.has(failure?.code)
  );
}

const NEVER_ALLOWED_FALLBACK_PROPS = new Set([
  'cachedWindow',
  'cachedWindowVersion',
  'withGuiLock',
  'tryWithGuiLock',
  'isGuiLocked',
  'ensureIpPreflight',
  'listGeminiPids',
  'pasteboard',
  'launchGuards',
  'updateLaunchGuards',
  'setCachedWindow',
  'clearCachedWindow'
]);

/**
 * Capability-routed hybrid driver:
 * - getSidebar / inspectConversation / observeConversation / stopConversation / detachVisionFolder:
 *   native-first (CUA only when isCuaAvailable() && zero-mutation fallback-safe)
 * - dispatchNewTask / replyToConversation (text + images + folders):
 *   native-first; only falls back to CUA when uiMutated === false && isFallbackSafe(res) && isCuaAvailable().
 *   If uiMutated === true, pasteAttempted === true, folderSelectionAttempted === true,
 *   or submissionUnconfirmed === true, NEVER falls back to CUA.
 */
export function createHybridDriver(cua, native, { isCuaAvailable = () => true, ensureCuaAvailable = null, getCua = null } = {}) {
  const resolveCua = () => (typeof getCua === 'function' ? getCua() : cua);
  const available = () => typeof isCuaAvailable === 'function' ? isCuaAvailable() : isCuaAvailable;
  const fallbackDriver = async args => {
    let ready = available();
    if (!ready && typeof ensureCuaAvailable === 'function') {
      await ensureCuaAvailable();
      ready = available();
    }
    if (args?.signal?.aborted || args?.queueSignal?.aborted) throw abortError('Cancelled before CUA fallback');
    return ready && resolveCua();
  };

  const refuseInventory = (failure, caught) => {
    // Alternate native adapters may throw or return an unnormalized helper receipt.
    const runtime = native && 'cachedWindow' in native ? native : cua;
    if (runtime?.cachedWindow) {
      if (typeof runtime.clearCachedWindow === 'function') runtime.clearCachedWindow();
      else runtime.cachedWindow = null;
    }
    const refusal = { ...failure, code: failure.code, ok: false, fallbackSafe: false };
    if (caught) throw Object.assign(new Error(caught.message || failure.code), refusal);
    return refusal;
  };
  const routeWrite = async (op, args) => {
    if (typeof native?.[op] !== 'function') {
      const driver = await fallbackDriver(args);
      if (driver) return driver[op](args);
      throw Object.assign(new Error(`Native driver does not implement ${op}`), { code: 'native-unavailable' });
    }
    let res;
    let caught = null;
    try {
      res = await native[op](args);
    } catch (err) {
      caught = err;
    }
    if (!caught && res?.ok === true) return res;
    const failure = caught || res;
    if (inventoryRefusal(failure)) return refuseInventory(failure, caught);
    if (isHardNoFallback(failure)) {
      if (caught) throw caught;
      return res;
    }
    if (isFallbackSafe(failure)) {
      const driver = await fallbackDriver(args);
      if (driver) return driver[op](args);
      throw mapHybridUnavailableError(failure);
    }
    if (caught) throw caught;
    return res;
  };

  const routeReadOrStop = async (op, args) => {
    if (typeof native?.[op] !== 'function') {
      const driver = await fallbackDriver(args);
      if (driver) return driver[op](args);
      throw Object.assign(new Error(`Native driver does not implement ${op}`), { code: 'native-unavailable' });
    }
    let res;
    let caught = null;
    try {
      res = await native[op](args);
    } catch (err) {
      caught = err;
    }
    if (!caught && res?.ok !== false) return res;
    const failure = caught || res;
    if (inventoryRefusal(failure)) return refuseInventory(failure, caught);
    if (isHardNoFallback(failure)) {
      if (caught) throw caught;
      return res;
    }
    // CUA knows neither the folder dialog nor conversations without a task directory.
    if (args?.tagOnly) {
      if (caught) throw caught;
      return res;
    }
    // Preserve foreground/no-focus guards: CUA inspectConversation always clicks the sidebar.
    if (op === 'inspectConversation'
      && (failure?.code === 'gemini-active-no-focus' || args?.allowFocus === false)) {
      if (caught) throw caught;
      return res;
    }
    if (isFallbackSafe(failure) || (caught && caught.code === 'native-unavailable')) {
      const driver = await fallbackDriver(args);
      if (driver) {
        const cuaRes = await driver[op](args);
        if (op === 'stopConversation' && failure?.code === 'conversation-not-visible'
          && cuaRes?.ok === false && cuaRes?.code === 'conversation-not-found') {
          return { ...cuaRes, code: 'conversation-not-visible', stopped: false };
        }
        return cuaRes;
      }
      if (caught) throw caught;
      return res;
    }
    if (caught) throw caught;
    return res;
  };

  const routed = {
    ...Object.fromEntries(['spaceStatus', 'isolateSpace', 'recallSpace']
      .filter(name => typeof native?.[name] === 'function').map(name => [name, args => native[name](args)])),
    dispatchNewTask: args => routeWrite('dispatchNewTask', args),
    replyToConversation: args => routeWrite('replyToConversation', args),
    getSidebar: args => routeReadOrStop('getSidebar', args),
    ...(typeof native?.getSubmissionSnapshot === 'function' && { getSubmissionSnapshot: args => native.getSubmissionSnapshot(args) }),
    getSidebarEvidence: args => routeReadOrStop('getSidebarEvidence', args),
    inspectConversation: args => routeReadOrStop('inspectConversation', args),
    stopConversation: args => routeReadOrStop('stopConversation', args),
    detachVisionFolder: args => routeReadOrStop('detachVisionFolder', args),
    observeConversation: args => native.observeConversation(args),
    ...(typeof native?.checkFolder === 'function' && { checkFolder: args => native.checkFolder(args) }),
    ...(typeof native?.openFolderPanel === 'function' && {
      openFolderPanel: args => native.openFolderPanel(args), folderPanelOpen: args => native.folderPanelOpen(args)
    }),
    ...(typeof native?.checkInterface === 'function' && { checkInterface: args => native.checkInterface(args) })
  };

  const runtimeOnNative = key => native && NEVER_ALLOWED_FALLBACK_PROPS.has(key) && key in native;
  const proxyTarget = cua || native;
  return new Proxy(proxyTarget, {
    get(target, key) {
      if (Object.hasOwn(routed, key)) return routed[key];
      const base = runtimeOnNative(key) ? native : resolveCua() || native || target;
      const value = base?.[key];
      return typeof value === 'function' ? value.bind(base) : value;
    },
    has(target, key) {
      if (Object.hasOwn(routed, key)) return true;
      const base = runtimeOnNative(key) ? native : resolveCua() || native || target;
      return Boolean(base && key in base);
    }
  });
}
