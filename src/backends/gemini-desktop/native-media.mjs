// Three-phase native media & folder transaction for Gemini Desktop:
//   1. `prepare` (timeout 30s) inside `runtime.withGuiLock`
//   2. per-image `pasteboard.withImageOnPasteboard(img, lease => paste-image)` (timeout 35s)
//   3. `send` with `skipPrep: true` and `expectFolder`
//
// Maintains monotonic transaction state `tx` so a later Swift receipt can never clear
// an earlier `uiMutated: true` latch. Optional folder downgrade and mandatory
// relay refusal both require positive evidence of the folder state.

import { measure } from './dispatch-journal.mjs';
import { basename, isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
import { realpathSync } from 'node:fs';
import { parseSidebar, resolveNewConversation } from './ax-parsers.mjs';
import { dispatchContext } from './desktop-runtime.mjs';
import { abortError } from './native-helper.mjs';

const LEFTOVER_MS = 30 * 60_000;
const MAX_FRESH_REQS = 64;

export const windowIdentityKey = win => `${win?.pid ?? ''}:${win?.startUs ?? win?.expectedStartUs ?? ''}:${win?.windowId ?? ''}`;

function ensureFreshConversationMap(runtime) {
  if (!runtime || typeof runtime !== 'object') return null;
  if (!(runtime.requiresFreshConversations instanceof Map)) {
    runtime.requiresFreshConversations = new Map();
  }
  return runtime.requiresFreshConversations;
}

export function recordFreshConversationReq(runtime, win, rolledBackConvId) {
  const map = ensureFreshConversationMap(runtime);
  const key = windowIdentityKey(win);
  if (!map || key === '::') return;
  map.delete(key);
  map.set(key, { window: key, rolledBackConvId: typeof rolledBackConvId === 'string' ? rolledBackConvId : '', at: Date.now() });
  while (map.size > MAX_FRESH_REQS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function getFreshConversationReq(runtime, win) {
  const map = runtime?.requiresFreshConversations;
  if (!(map instanceof Map)) return null;
  return map.get(windowIdentityKey(win)) || null;
}

export function clearFreshConversationReq(runtime, win) {
  const map = runtime?.requiresFreshConversations;
  if (!(map instanceof Map) || !win) return;
  map.delete(windowIdentityKey(win));
}

export function evaluateSendIdentityProof(sent, foreignIds) {
  const cid = typeof sent?.confirmedConvId === 'string' ? sent.confirmedConvId : '';
  const proof = sent?.identityProof;
  if (!cid || !proof || proof.convId !== cid) return null;
  if (proof.foreignMarkerSeen === true) {
    foreignIds.add(cid);
    return null;
  }
  if (proof.complete !== true || proof.selected !== true || proof.titleMatched !== true
      || proof.ownLeadingMarker !== true || proof.foreignMarkerSeen !== false || foreignIds.has(cid)) {
    return null;
  }
  return { convId: cid, title: typeof proof.title === 'string' ? proof.title : '' };
}
export const PREPARE_TIMEOUT_MS = 35_000;
export const PASTE_IMAGE_TIMEOUT_MS = 35_000;
export const VISION_FOLDER_PROMPT_SUFFIX = ' 图片目录已连接。请直接用 Gemini 原生已连接文件夹看任务指定的图片，其他操作遵循任务书。';

function folderPath(raw) {
  const path = typeof raw === 'string' ? raw.trim().replace(/^~(?=\/|$)/, homedir()) : '';
  return isAbsolute(path) ? resolve(path) : '';
}

function sameFolder(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  try { return realpathSync(a) === realpathSync(b); } catch { return false; }
}

export function createMediaTxState() {
  return {
    uiMutated: false,
    pastedCount: 0,
    pasteAttempted: false,
    folderMutationAttempted: false,
    folderSelectionAttempted: false,
    folderForegroundMs: null,
    lastPasteEvidence: null,
    modelSwitchAttempted: false,
    navigationAttempted: false,
    submitted: false,
    submissionUnconfirmed: false
  };
}

export function absorbTxState(tx, res) {
  if (!res || typeof res !== 'object') return;
  if (Number.isInteger(res.folderForegroundMs) && res.folderForegroundMs >= 0) {
    tx.folderForegroundMs = res.folderForegroundMs;
  }
  if (res.uiMutated === true) tx.uiMutated = true;
  if (res.pasteAttempted === true || res.pasteState === 'confirmed' || res.pasteState === 'unknown') {
    tx.pasteAttempted = true;
    tx.uiMutated = true;
  }
  if (res.folderMutationAttempted === true) {
    tx.folderMutationAttempted = true;
    tx.uiMutated = true;
  }
  if (res.folderSelectionAttempted === true) {
    tx.folderSelectionAttempted = true;
    tx.uiMutated = true;
  }
  if (res.modelSwitchAttempted === true) {
    tx.modelSwitchAttempted = true;
    tx.uiMutated = true;
  }
  if (res.navigationAttempted === true) {
    tx.navigationAttempted = true;
    tx.uiMutated = true;
  }
  if (res.submitted === true) {
    tx.submitted = true;
    tx.uiMutated = true;
  }
  if (res.submissionUnconfirmed === true) {
    tx.submissionUnconfirmed = true;
    tx.uiMutated = true;
  }
}

export function isZeroMutationTx(tx) {
  return tx.uiMutated === false
    && tx.pastedCount === 0
    && !tx.pasteAttempted
    && !tx.folderMutationAttempted
    && !tx.folderSelectionAttempted
    && !tx.modelSwitchAttempted
    && !tx.navigationAttempted
    && !tx.submitted
    && !tx.submissionUnconfirmed;
}

export function hasCleanNoFolderProof(res) {
  return Boolean(
    res
    && res.folderState === 'absent'
    && res.menuClosed === true
    && res.contextStable === true
    && res.folderSelectionAttempted === false
  );
}

export function submissionEvidence(win, initialBeforeIds, res) {
  const start = win.expectedStartUs ?? win.startUs;
  return {
    sidebarBefore: [...new Set([...initialBeforeIds, ...extractSidebarIds(res?.sidebarBefore)])],
    appIdentity: { pid: win.pid, startUs: Number.isInteger(start) && start > 0 ? start : null, windowId: win.windowId }
  };
}

function extractSidebarIds(sidebarBefore) {
  if (Array.isArray(sidebarBefore)) {
    return sidebarBefore
      .map(item => (typeof item === 'string' ? item : item?.convId))
      .filter(id => typeof id === 'string' && id.length > 0);
  }
  if (typeof sidebarBefore === 'string' && sidebarBefore.trim()) {
    return parseSidebar(sidebarBefore).map(r => r.convId);
  }
  return [];
}

function decorateAbort(err, tx) {
  const target = err && typeof err === 'object' ? err : abortError(String(err || 'Cancelled'));
  try {
    target.uiMutated = tx.uiMutated;
    target.fallbackSafe = false;
    target.pastedCount = tx.pastedCount;
    target.pasteAttempted = tx.pasteAttempted;
  } catch {}
  return target;
}

function resolveActualModel(sent, prep, fallbackLabel = '') {
  for (const candidate of [sent?.actualModelLabel, sent?.currentModel, prep?.actualModelLabel, prep?.currentModel, fallbackLabel]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

export async function runNativeMediaTransaction({
  mode,
  args,
  runtime,
  run,
  locked,
  sendTextOnly = null,
  checkSessionGate,
  resolveWindow,
  windowTargetPayload,
  clearCachedWindowIfLost,
  snapshotUnlocked,
  nativeSend,
  onFolder = null,
  isZeroMutationFailure,
  formatNativeError,
  stats,
  identityTimeoutMs,
  identityIntervalMs,
  sleep
}) {
  const {
    convId = '',
    expectedTitle = '',
    shortTag = '',
    taskRoot = '',
    modelLabel = '',
    visionFolder = '',
    connectFolders = null,
    resolveDelivery = null,
    reselectFolder = false,
    priorFolder = '',
    keepFolder = '',
    requireVisionFolder = false,
    autoLaunch = runtime.autoLaunch,
    signal = null,
    queueSignal = null,
    onStatus = null
  } = args;

  let { text, images = [] } = args;
  const lockSignal = queueSignal ?? signal;
  // `connectFolders` lists acceptable workspace folders. The helper reports which one it connected.
  const candidates = Array.isArray(connectFolders) ? connectFolders.map(folderPath) : null;
  let connectFolder = folderPath(visionFolder || keepFolder);
  const previous = mode === 'reply' ? folderPath(priorFolder || keepFolder) : '';
  const requireFolder = Boolean(requireVisionFolder || keepFolder);
  const tx = createMediaTxState();

  if ((args.memoryIsolated === true && (visionFolder || keepFolder || candidates?.length)) ||
      (priorFolder && !previous) || (keepFolder && !sameFolder(previous, connectFolder)) || candidates?.some(path => !path)) {
    return { res: { ok: false, code: 'folder-mismatch', phase: 'before-send', submitted: false,
      fallbackSafe: false, error: '目录与会话绑定路径不符。' } };
  }

  // The page only shows a name, so what an earlier task left behind counts for the same process+window and for a while.
  const leftoverIn = win => {
    const old = runtime.leftoverFolders;
    return old && old.window === windowIdentityKey(win) && Date.now() - old.at < LEFTOVER_MS ? old.folders : [];
  };

  // Folders this task selected on the blank new-chat page. Left there, they would block every later task.
  // Filled only from the helper's receipt: without one the folder may be the user's own.
  let leftover = [], usedWindow = null, initialBeforeIds = [];
  const dropLeftover = async err => {
    if (!leftover.length || tx.submitted || tx.submissionUnconfirmed || err?.submissionUnconfirmed || tx.pasteAttempted) return;
    // The helper only acts on an empty new-chat page whose folder matches.
    const blocked = ['gemini-space-window-unreachable', 'window-inventory-incomplete', 'screen-locked', 'display-asleep', 'session-state-unknown'].includes(err?.code)
      || await checkSessionGate?.(null);
    const res = blocked ? null : await run('detach-folder', { ...windowTargetPayload(usedWindow), mode: 'new', folders: leftover, allowFocus: false },
      { timeoutMs: 15_000, signal: null }).catch(() => null);
    // If that failed too, the next new task takes the folder off once it is on the blank page.
    runtime.leftoverFolders = res?.ok === true ? null : { folders: leftover, window: windowIdentityKey(usedWindow), at: Date.now() };
  };

  const transact = async st => {
    args.checkBeforeFollowup?.();
    await runtime.ensureIpPreflight();
    const refusal = await checkSessionGate?.(signal);
    if (refusal) return { res: refusal, errRes: refusal };
    if (signal?.aborted) throw decorateAbort(abortError(`Cancelled before Gemini native ${mode}`), tx);

    const findWindow = () => resolveWindow({ launchIfMissing: true, autoLaunch, signal, onStatus });
    let win = await findWindow();
    if (!win) {
      return {
        res: {
          ok: false,
          code: 'gemini-window-not-found',
          phase: 'before-send',
          uiMutated: tx.uiMutated,
          fallbackSafe: false,
          error: '未找到可操作的 Gemini.app 主窗口。',
          backend: 'native'
        }
      };
    }

    usedWindow = win;
    if (args.isRetryAttempt === true) {
      const budgetRefusal = args.checkHardBudget?.();
      if (budgetRefusal) return { res: budgetRefusal };
    }
    let windowVersion = runtime.cachedWindowVersion;
    if ((visionFolder || keepFolder) && !connectFolder) {
      return { res: { ok: false, code: 'folder-mismatch', phase: 'before-send', submitted: false,
        fallbackSafe: false, error: '需要完整的目录路径。' } };
    }
    // Phase 1: prepare
    const context = dispatchContext.getStore();
    let prep;
    const prepFreshReq = mode === 'new' ? getFreshConversationReq(runtime, win) : null;
    let prepForegroundMs = null;
    const withPrepForeground = obj => (
      prepForegroundMs !== null && obj?.folderForegroundMs == null
        ? { ...obj, folderForegroundMs: prepForegroundMs }
        : obj
    );
    const sessionRefusal = denied => ({ res: withPrepForeground({
      ...denied, uiMutated: tx.uiMutated, pastedCount: tx.pastedCount, pasteAttempted: tx.pasteAttempted
    }) });
    const prepare = () => run('prepare', {
        ...windowTargetPayload(win),
        mode,
        model: mode === 'new' ? (modelLabel || '') : '',
        allowFocus: true,
        allowModelSwitch: mode === 'new',
        convId: mode === 'reply' ? (convId || '') : '',
        titleHint: expectedTitle || '',
        shortTag: shortTag || '',
        taskRoot: taskRoot || '',
        priorFolder: previous,
        connectFolder,
        ...(prepFreshReq ? { forceNewChat: true, ...(prepFreshReq.rolledBackConvId ? { detourConvId: prepFreshReq.rolledBackConvId } : {}) } : {}),
        ...(mode === 'new' && leftoverIn(win).length ? { leftoverFolders: leftoverIn(win) } : {}),
        ...(candidates && !keepFolder ? { connectFolders: candidates, reselectFolder } : {}),
        requireFolder
        // Interrupting a folder selection would lose the receipt that tells whose folder is connected.
      }, { timeoutMs: PREPARE_TIMEOUT_MS, signal: candidates ? null : signal });
    const beforePrep = await checkSessionGate?.(signal);
    if (beforePrep) return sessionRefusal(beforePrep);
    try {
      prep = await prepare();
      // Gemini was reopened since the last task: the remembered window is gone and nothing was touched.
      if (!prep?.ok && prep?.code !== 'gemini-space-window-unreachable'
          && prep?.uiMutated === false && clearCachedWindowIfLost(prep, win) && !signal?.aborted) {
        const fresh = await findWindow().catch(err => {
          if (err?.code === 'gemini-space-window-unreachable' || err?.code === 'window-inventory-incomplete') throw err;
          return null;
        });
        if (fresh) {
          win = usedWindow = fresh;
          windowVersion = runtime.cachedWindowVersion;
          const budgetRefusal = args.checkHardBudget?.();
          if (budgetRefusal) return sessionRefusal(budgetRefusal);
          const beforeRetry = await checkSessionGate?.(signal);
          if (beforeRetry) return sessionRefusal(beforeRetry);
          prep = await prepare();
        }
      }
    } catch (err) {
      // If a relay prepare lost its receipt (abort / timeout / exit), conservatively assume
      // the folder may have been attached so relaySession never prematurely releases the slot.
      if (requireFolder && context?.relay) context.relay.markAttached();
      if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
        throw decorateAbort(err, tx);
      }
      absorbTxState(tx, err);
      if (err?.uiMutated !== false) tx.uiMutated = true;
      return {
        res: {
          ok: false,
          code: err?.code || 'prepare-failed',
          phase: err?.phase || 'before-send',
          uiMutated: tx.uiMutated,
          fallbackSafe: false,
          error: err?.message || String(err),
          backend: 'native'
        }
      };
    }

    absorbTxState(tx, prep);
    const unavailable = prep?.code === 'folder-unavailable';
    const missingFolder = unavailable || prep?.code === 'folder-not-authorized';
    if (mode === 'new' && (prep?.ok || missingFolder) && runtime.leftoverFolders) {
      const sameWindow = runtime.leftoverFolders.window === windowIdentityKey(win);
      const expired = Date.now() - runtime.leftoverFolders.at >= LEFTOVER_MS;
      if (sameWindow || expired) runtime.leftoverFolders = null;
    }
    if (mode === 'new' && candidates && prep?.folderSelectionAttempted === true) {
      leftover = [prep.selectedFolder || prep.connectedFolder].filter(Boolean);
    }
    if (!prep?.ok) clearCachedWindowIfLost(prep, win);

    if (context?.relay && (prep?.folderConnected || prep?.folderMutationAttempted || prep?.folderSelectionAttempted)) {
      context.relay.markAttached();
    }

    let expectFolder = '';
    let visionConnected = false;
    let connectedFolder = '';
    prepForegroundMs = tx.folderForegroundMs;

    if (prep?.ok === true) {
      if (args.memoryIsolated === true && (!hasCleanNoFolderProof(prep) || prep.folderConnected || prep.connectedFolder)) {
        return { res: withPrepForeground({ ok: false, code: 'folder-mismatch', phase: 'before-send', submitted: false,
          uiMutated: tx.uiMutated, fallbackSafe: false, error: '无法确认目录已断开，已停止发送。' }) };
      }
      visionConnected = Boolean(prep.folderConnected);
      const reported = prep.connectedFolder || '';
      if (candidates && !keepFolder) {
        connectFolder = candidates.find(path => isAbsolute(reported) && sameFolder(folderPath(reported), path)) || '';
      }
      const selected = prep.folderSelectionAttempted === true;
      // Only a fresh exact-path selection or the verified prior binding can establish the path.
      const matches = !reported || (isAbsolute(reported)
        ? sameFolder(folderPath(reported), connectFolder)
        : reported === basename(connectFolder));
      if (visionConnected !== Boolean(connectFolder) || (visionConnected &&
          (!matches || (!selected && !sameFolder(previous, connectFolder))))) {
        return { res: withPrepForeground({ ok: false, code: 'folder-mismatch', phase: 'before-send', submitted: false,
          uiMutated: tx.uiMutated, fallbackSafe: false,
          error: '无法确认当前会话连接的完整目录路径，已停止发送。' }) };
      }
      connectedFolder = visionConnected ? connectFolder : '';
      expectFolder = connectedFolder;
    } else if (missingFolder) {
      const cleanProof = hasCleanNoFolderProof(prep);
      if (requireVisionFolder) {
        // Branch B: mandatory relay folder not authorized -> hard refuse with relay-not-connected,
        // preserving exact positive proof fields for upper-layer relay-session.mjs.
        return {
          res: {
            ok: false,
            code: 'relay-not-connected',
            phase: prep.phase || 'before-send',
            uiMutated: tx.uiMutated,
            fallbackSafe: false,
            folderState: prep.folderState,
            menuClosed: prep.menuClosed,
            contextStable: prep.contextStable,
            folderSelectionAttempted: prep.folderSelectionAttempted,
            folderMutationAttempted: Boolean(tx.folderMutationAttempted),
            pasteAttempted: false,
            submitted: false,
            submissionUnconfirmed: false,
            attachedInUi: false,
            visionConnected: false,
            ...(prepForegroundMs !== null && { folderForegroundMs: prepForegroundMs }),
            error: prep.message || prep.error || '未找到已授权的中转目录，未发送。',
            backend: 'native'
          }
        };
      }
      if (!keepFolder && cleanProof) {
        // Branch A: optional folder not authorized + strict positive proof -> continue smoothly
        // in the same GUI lock with expectFolder: ''.
        expectFolder = '';
        visionConnected = false;
        connectedFolder = '';
      } else {
        // Proof missing or failed: refuse the operation.
        tx.uiMutated = true;
        return {
          res: {
            ...prep,
            ok: false,
            code: prep.code || 'folder-not-authorized',
            phase: prep.phase || 'before-send',
            uiMutated: tx.uiMutated,
            fallbackSafe: false,
            error: prep.message || prep.error || '目录授权校验未通过，未发送任务。',
            backend: 'native'
          }
        };
      }
    } else {
      return {
        res: {
          ...(prep && typeof prep === 'object' ? prep : {}),
          ok: false,
          code: prep?.code || 'prepare-failed',
          // Never manufacture the explicit before-send or untouched proof for a retry.
          phase: prep?.phase,
          uiMutated: tx.uiMutated || prep?.uiMutated,
          navigationOnlyMutation: prep?.uiMutated === true && prep.navigationOnlyMutation === true,
          fallbackSafe: isZeroMutationTx(tx) && isZeroMutationFailure(prep),
          error: formatNativeError(prep),
          backend: 'native'
        }
      };
    }

    // Remember it before anything can stop this task.
    onFolder?.(connectedFolder);
    args.onFolder?.(connectedFolder, {
      ...(unavailable && { reason: 'folder-unavailable' }),
      menuRows: prep?.folderMenuRows,
      ...(prepForegroundMs !== null && { foregroundMs: prepForegroundMs })
    });
    if (signal?.aborted) throw decorateAbort(abortError('Cancelled after Gemini native prepare'), tx);
    // The message, the task brief and the images depend on what was really connected.
    if (resolveDelivery) ({ text, images } = await resolveDelivery(connectedFolder, unavailable ? 'folder-unavailable' : undefined));

    // Phase 2: per-image paste-image under PasteboardGuard lease
    let baselineAttachments = Number.isFinite(prep?.baselineAttachments) ? prep.baselineAttachments : 0;
    let baselineAttachmentKeys = Array.isArray(prep?.baselineAttachmentKeys) ? [...prep.baselineAttachmentKeys] : [];
    const imageList = Array.isArray(images) ? images : [];

    if (imageList.length > 0) {
      if (!runtime.pasteboard || typeof runtime.pasteboard.withImageOnPasteboard !== 'function') {
        return {
          res: withPrepForeground({
            ok: false,
            code: 'pasteboard-unavailable',
            phase: 'before-send',
            uiMutated: tx.uiMutated,
            fallbackSafe: false,
            pastedCount: tx.pastedCount,
            pasteAttempted: tx.pasteAttempted,
            error: 'PasteboardGuard is unavailable for native image attachment',
            backend: 'native'
          })
        };
      }

      for (const img of imageList) {
        if (signal?.aborted) {
          throw decorateAbort(abortError('Cancelled before native image paste'), tx);
        }
        const denied = await checkSessionGate?.(signal);
        if (denied) return sessionRefusal(denied);
        let pasteRes;
        let lastPasteState = null;
        let lastPasteRes = null;
        const stepBaseline = baselineAttachments;
        tx.lastPasteEvidence = null;
        const pasteStart = Date.now();
        try {
          pasteRes = await runtime.pasteboard.withImageOnPasteboard(img, async lease => {
            if (signal?.aborted) {
              throw decorateAbort(abortError('Cancelled before native image paste'), tx);
            }
            const expectedChangeCount = lease && Number.isFinite(lease.changeCount) ? lease.changeCount : null;
            const pasteboardName = typeof lease?.pasteboardName === 'string' ? lease.pasteboardName : '';
            let res;
            try {
              res = await run('paste-image', {
                ...windowTargetPayload(win),
                mode,
                convId: mode === 'reply' ? (convId || '') : '',
                titleHint: expectedTitle || '',
                shortTag: shortTag || '',
                taskRoot: taskRoot || '',
                expectFolder,
                baselineAttachments: stepBaseline,
                baselineAttachmentKeys,
                expectedPasteboardChangeCount: expectedChangeCount,
                pasteboardName
              }, { timeoutMs: PASTE_IMAGE_TIMEOUT_MS, signal: null });
            } catch (runErr) {
              // Helper crashed/timed out after paste-image started without a receipt: conservatively mark unknown.
              tx.pasteAttempted = true;
              tx.uiMutated = true;
              lastPasteState = 'unknown';
              throw runErr;
            }
            // Absorb receipt immediately inside the lease callback so a subsequent clipboard
            // restore failure can never wipe out confirmed paste/uiMutated state.
            lastPasteRes = res;
            absorbTxState(tx, res);
            tx.lastPasteEvidence = {
              baselineAttachments: Number.isInteger(res?.baselineAttachments) && res.baselineAttachments >= 0
                ? res.baselineAttachments
                : stepBaseline,
              ...(Number.isInteger(res?.attachmentCount) && res.attachmentCount >= 0 && { attachmentCount: res.attachmentCount }),
              ...(typeof res?.readComplete === 'boolean' && { readComplete: res.readComplete }),
              ...(typeof res?.stillUploading === 'boolean' && { stillUploading: res.stillUploading }),
              ...(typeof res?.pasteState === 'string' && res.pasteState && { pasteState: res.pasteState })
            };
            if (res?.pasteState === 'unknown') return { ...res, ok: false };
            if (res?.ok === true) {
              tx.pastedCount += 1;
              tx.pasteAttempted = true;
              tx.uiMutated = true;
              lastPasteState = 'confirmed';
              baselineAttachments = Number.isFinite(res.attachmentCount)
                ? res.attachmentCount
                : stepBaseline + 1;
              if (Array.isArray(res.attachmentKeys)) {
                baselineAttachmentKeys = [...res.attachmentKeys];
              }
            } else if (res?.pasteState) {
              lastPasteState = res.pasteState;
            }
            return res;
          });
        } catch (err) {
          if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
            throw decorateAbort(err, tx);
          }
          absorbTxState(tx, err);
          const merged = { ...(lastPasteRes && typeof lastPasteRes === 'object' ? lastPasteRes : {}), ...(err && typeof err === 'object' ? err : {}) };
          return {
            res: withPrepForeground({
              ok: false,
              code: err?.code || 'paste-failed',
              phase: err?.phase || lastPasteRes?.phase || (tx.pasteAttempted ? 'after-paste' : 'before-send'),
              pasteState: err?.pasteState || lastPasteState || lastPasteRes?.pasteState || (tx.pasteAttempted ? 'unknown' : 'not-pasted'),
              uiMutated: tx.uiMutated,
              fallbackSafe: false,
              pastedCount: tx.pastedCount,
              pasteAttempted: tx.pasteAttempted,
              baselineAttachments: Number.isInteger(err?.baselineAttachments)
                ? err.baselineAttachments
                : Number.isInteger(lastPasteRes?.baselineAttachments)
                  ? lastPasteRes.baselineAttachments
                  : stepBaseline,
              ...(Number.isInteger(merged.attachmentCount) && { attachmentCount: merged.attachmentCount }),
              ...(typeof merged.readComplete === 'boolean' && { readComplete: merged.readComplete }),
              ...(typeof merged.stillUploading === 'boolean' && { stillUploading: merged.stillUploading }),
              ...(err?.clipboardRestoreStatus ? { clipboardRestoreStatus: err.clipboardRestoreStatus } : {}),
              error: err?.message || String(err),
              backend: 'native'
            })
          };
        } finally {
          measure('attachmentMs', pasteStart);
        }

        if (!pasteRes?.ok) {
          clearCachedWindowIfLost(pasteRes, win);
          return {
            res: withPrepForeground({
              ...(pasteRes && typeof pasteRes === 'object' ? pasteRes : {}),
              ok: false,
              code: pasteRes?.code || 'paste-failed',
              phase: pasteRes?.phase || 'after-paste',
              pasteState: pasteRes?.pasteState || lastPasteState || 'unknown',
              uiMutated: tx.uiMutated,
              fallbackSafe: false,
              pastedCount: tx.pastedCount,
              pasteAttempted: tx.pasteAttempted,
              error: pasteRes?.message || pasteRes?.error || 'Native image paste failed',
              backend: 'native'
            })
          };
        }

        if (signal?.aborted) {
          throw decorateAbort(abortError('Cancelled after native image paste'), tx);
        }
      }
      onStatus?.(`已附上 ${tx.pastedCount} 张图片，正在发送任务…`);
    }

    // Phase 3: send with skipPrep: true
    if (signal?.aborted) {
      throw decorateAbort(abortError('Cancelled before Gemini native Send'), tx);
    }

    // The answer may have arrived while the page was being prepared.
    args.checkBeforeFollowup?.();

    const sendText = visionConnected && expectFolder && !candidates && !String(text || '').includes('图片目录已连接')
      ? `${text}${VISION_FOLDER_PROMPT_SUFFIX}`
      : text;

    const sendPayload = {
      mode,
      text: sendText,
      ...(mode === 'reply' ? { convId, expectedTitle, shortTag, taskRoot } : {}),
      modelLabel: mode === 'new' ? (modelLabel || '') : '',
      switchModel: false,
      allowFocus: true,
      skipPrep: true,
      expectFolder,
      expectAttachments: baselineAttachments,
      expectAttachmentKeys: baselineAttachmentKeys
    };

    // Clear prior paste observation once Phase 3 Send begins so any Send error reports Send's own observation.
    tx.lastPasteEvidence = null;
    initialBeforeIds = extractSidebarIds(prep?.sidebarBefore);
    const sent = await nativeSend(win, sendPayload, st, signal, initialBeforeIds,
      args.checkBeforeFollowup, args.checkHardBudget);
    absorbTxState(tx, sent);

    if (!sent?.ok) {
      return {
        res: withPrepForeground({
          ...sent,
          ok: false,
          uiMutated: tx.uiMutated,
          fallbackSafe: false,
          pastedCount: tx.pastedCount,
          pasteAttempted: tx.pasteAttempted,
          error: formatNativeError(sent),
          backend: 'native'
        })
      };
    }

    stats.native++;
    tx.submitted = true;
    tx.uiMutated = true;
    const actualModelLabel = resolveActualModel(sent, prep, modelLabel);
    runtime.notifySubmitted?.(args.onSubmitted, win);

    if (mode === 'reply') {
      st.confirmed = withPrepForeground({
        ...sent,
        ok: true,
        submitted: true,
        sendState: 'confirmed',
        backend: 'native',
        model: actualModelLabel,
        actualModelLabel,
        visionConnected,
        connectedFolder,
        attachedInUi: visionConnected || tx.pastedCount > 0,
        attachedImages: tx.pastedCount
      });
      return { res: st.confirmed };
    }

    // New task identity resolution via resolveNewConversation + Swift confirmedConvId proof
    const freshReq = getFreshConversationReq(runtime, win);
    const needFresh = Boolean(freshReq);
    const beforeIds = [...new Set([
      ...initialBeforeIds,
      ...extractSidebarIds(sent?.sidebarBefore),
      ...(needFresh && freshReq.rolledBackConvId ? [freshReq.rolledBackConvId] : [])
    ])];
    const beforeSet = new Set(beforeIds);
    const observed = new Set();
    const foreignIds = new Set();
    let started = sent.started === true;
    let picked = evaluateSendIdentityProof(sent, foreignIds);
    let identityRefusalCode = '';
    const buildResult = () => withPrepForeground({
      ok: true,
      submitted: true,
      sendState: 'confirmed',
      backend: 'native',
      started: started || !!picked,
      convId: picked?.convId || '',
      title: picked?.title || '',
      beforeIds,
      observedNewIds: [...observed],
      foreignIds: [...foreignIds],
      model: actualModelLabel,
      actualModelLabel,
      visionConnected,
      connectedFolder,
      attachedInUi: visionConnected || tx.pastedCount > 0,
      attachedImages: tx.pastedCount,
      identityPending: !picked,
      ...(identityRefusalCode ? { identityRefusalCode } : {})
    });

    st.confirmed = buildResult();
    const deadline = Date.now() + identityTimeoutMs;
    try {
      while (!picked && Date.now() < deadline && !signal?.aborted) {
        const snap = await snapshotUnlocked(win, signal, { retry: false }).catch(() => null);
        if (snap?.code === 'gemini-space-window-unreachable' || snap?.code === 'window-inventory-incomplete') {
          identityRefusalCode = snap.code;
          st.confirmed = buildResult();
          return { res: st.confirmed };
        }
        if (snap?.ok) {
          started ||= snap.hasStop === true;
          const rows = parseSidebar(snap.md);
          for (const r of rows) if (!beforeSet.has(r.convId)) observed.add(r.convId);
          picked = resolveNewConversation(snap, rows, beforeSet, shortTag, started && observed.size === 1, foreignIds);
          for (const id of foreignIds) observed.delete(id);
        }
        st.confirmed = buildResult();
        if (!picked) await sleep(identityIntervalMs);
      }
      if (!picked && signal?.aborted) {
        const snap = await snapshotUnlocked(win, null, { retry: false }).catch(() => null);
        if (snap?.code === 'gemini-space-window-unreachable' || snap?.code === 'window-inventory-incomplete') {
          identityRefusalCode = snap.code;
          st.confirmed = buildResult();
          return { res: st.confirmed };
        }
        if (snap?.ok) {
          const rows = parseSidebar(snap.md);
          for (const r of rows) if (!beforeSet.has(r.convId)) observed.add(r.convId);
          picked = resolveNewConversation(snap, rows, beforeSet, shortTag, false, foreignIds);
          for (const id of foreignIds) observed.delete(id);
          st.confirmed = buildResult();
        }
      }
    } catch {
      // Never turn a confirmed submission into an error.
    }
    if (picked?.convId && needFresh) {
      clearFreshConversationReq(runtime, win);
    }

    if (windowVersion != null && runtime.cachedWindowVersion === windowVersion && !runtime.cachedWindow) {
      runtime.cachedWindow = { ...win };
    }
    return { res: buildResult() };
  };
  const outcome = await locked(lockSignal, async st => {
    // The preceding lock owner may have just failed to detach its folder.
    const old = runtime.leftoverFolders;
    if (args.memoryIsolated !== true && sendTextOnly && !(old?.folders?.length && Date.now() - old.at < LEFTOVER_MS)) {
      return sendTextOnly(st);
    }
    try {
      const out = await transact(st);
      if (!out.res?.ok) await dropLeftover(out.res);
      return out;
    } catch (err) {
      await dropLeftover(err);
      throw err;
    }
  }, signal).catch(err => {
    if (err?.submissionUnconfirmed && usedWindow) {
      Object.assign(err, submissionEvidence(usedWindow, initialBeforeIds, err));
    }
    if (!tx.pasteAttempted || err?.submissionUnconfirmed) {
      if (err && typeof err === 'object' && tx.folderForegroundMs !== null && err.folderForegroundMs == null) {
        try { err.folderForegroundMs = tx.folderForegroundMs; } catch {}
      }
      throw err;
    }
    const fallbackEv = tx.lastPasteEvidence || {};
    const mergedBaseline = Number.isInteger(err?.baselineAttachments) && err.baselineAttachments >= 0
      ? err.baselineAttachments
      : Number.isInteger(fallbackEv.baselineAttachments) && fallbackEv.baselineAttachments >= 0
        ? fallbackEv.baselineAttachments
        : undefined;
    const mergedCount = Number.isInteger(err?.attachmentCount) && err.attachmentCount >= 0
      ? err.attachmentCount
      : Number.isInteger(fallbackEv.attachmentCount) && fallbackEv.attachmentCount >= 0
        ? fallbackEv.attachmentCount
        : undefined;
    const mergedReadComplete = typeof err?.readComplete === 'boolean'
      ? err.readComplete
      : typeof fallbackEv.readComplete === 'boolean'
        ? fallbackEv.readComplete
        : undefined;
    const mergedStillUploading = typeof err?.stillUploading === 'boolean'
      ? err.stillUploading
      : typeof fallbackEv.stillUploading === 'boolean'
        ? fallbackEv.stillUploading
        : undefined;
    return { res: {
      ok: false, name: err.code === 'ABORT_ERR' ? 'AbortError' : err.name,
      code: err.code, pasteState: err.pasteState ?? fallbackEv.pasteState ?? 'unknown',
      ...(mergedBaseline !== undefined && { baselineAttachments: mergedBaseline }),
      ...(mergedCount !== undefined && { attachmentCount: mergedCount }),
      ...(mergedReadComplete !== undefined && { readComplete: mergedReadComplete }),
      ...(mergedStillUploading !== undefined && { stillUploading: mergedStillUploading }),
      ...(Number.isInteger(err?.folderForegroundMs) && err.folderForegroundMs >= 0
        ? { folderForegroundMs: err.folderForegroundMs }
        : tx.folderForegroundMs !== null
          ? { folderForegroundMs: tx.folderForegroundMs }
          : {})
    } };
  });
  const receipt = outcome.res;
  if (receipt?.submissionUnconfirmed && usedWindow) {
    Object.assign(receipt, submissionEvidence(usedWindow, initialBeforeIds, receipt));
  }
  // A later step reports only itself, so a refusal is completed with what the whole transaction touched.
  if (receipt && !receipt.ok) {
    for (const flag of ['navigationAttempted', 'folderMutationAttempted', 'folderSelectionAttempted', 'pasteAttempted']) if (tx[flag]) receipt[flag] = true;
  }
  if (!receipt?.ok && !receipt?.submissionUnconfirmed &&
      (tx.pastedCount > 0 || receipt?.pasteState === 'unknown')) {
    return { res: { ...receipt, ok: false, causeCode: receipt?.code, code: 'composer-cleanup-required',
      pastedCount: tx.pastedCount, pasteAttempted: true, uiMutated: true, fallbackSafe: false,
      // Send is a later step of this same transaction and was never reached.
      ...(!tx.submitted && !tx.submissionUnconfirmed && { submitted: false }),
      error: `${receipt?.name === 'AbortError' ? '任务已取消' : tx.pastedCount < (images?.length ?? 0)
        ? `第 ${tx.pastedCount + 1} 张图片没有确认贴上（${receipt?.code || '原因不明'}）` : `图片已贴上，但没有发送（${receipt?.code || '原因不明'}）`}。输入框可能残留图片，请手动检查并清理附件后重试。` } };
  }
  return outcome;
}
