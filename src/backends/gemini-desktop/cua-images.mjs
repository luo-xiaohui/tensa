import { prepareVision, visionConfig, verifyFolderBinding } from './vision-ui.mjs';
import {
  NEW_TASK_PREP, SCRIPT_CONVERSATION, SCRIPT_STATE, buildFocusPreamble,
  isTaskBoundTextReply, newTaskDefs, newTaskSend
} from './cua-scripts.mjs';
import {
  SCRIPT_ATTACH, buildAttachedSendGuard, buildPasteScript, folderSendGuard
} from './cua-attachment-scripts.mjs';

// Guard both background delivery and the explicit foreground retry. The attachment
// template is shared with unbound tasks. Fail closed if its delivery hook changes.
function guardedPasteScript(options) {
  if (options.pickerName !== 'replyInput') return buildPasteScript(options);
  const script = buildPasteScript({ ...options, guardJs: '' });
  const hook = 'const pasteOnce = async (comp, foregroundEscalated) => {';
  if (script.split(hook).length !== 2) throw new Error('Missing unique Paste guard');
  return options.guardJs + script.replace(hook, () => hook + String.raw`
  if (typeof needsTaskProof === "function" && needsTaskProof(comp.md)) {
    if (!await activeTask()) return drifted;
    const next = await readComposer(pickInput);
    if (!next.snapshotId || checkSnap(next.md) || checkComposerEmpty(next) ||
        countAttachmentMarkers(next.md) !== shallowBaseline ||
        (baseline === 0 && hasStrayAttachment(next.md)) ||
        detectUploadBusy(next.md) || detectAttachmentError(next.md)) return drifted;
    comp = next;
  }`);
}

export async function pasteImageBatchUnlocked(driver, { images, win, guardJs, pickerName, signal, onStatus, onTitleUpdated }) {
  if (!driver.pasteboard) {
    throw Object.assign(new Error('Gemini Desktop image attach: pasteboard guard is not configured'), { code: 'clipboard-guard-unavailable' });
  }
  const total = images.length;
  let markers = null;
  let preferForeground = false;
  for (let i = 0; i < total; i++) {
    if (signal?.aborted) throw Object.assign(new Error('Cancelled while attaching images'), { code: 'ABORT_ERR' });
    const img = images[i];
    const unconfirmed = `Gemini 未能确认图片 ${i + 1}/${total} 已附上，本轮未提交。请检查原对话输入框是否有残留附件，再决定是否重试。`;
    onStatus?.(`正在把图片 ${i + 1}/${total} 粘贴到 Gemini 输入框…`);
    const res = await driver.pasteboard.withImageOnPasteboard(img, async () => {
      const r = await driver._execScriptUnlocked(guardedPasteScript({
        guardJs: typeof guardJs === 'function' ? guardJs({ ordinal: i + 1 }) : guardJs,
        pickerName,
        pid: win.pid,
        windowId: win.windowId,
        expectMarkers: markers,
        ordinal: i + 1,
        total,
        preferForeground,
        stageThumbnail: Boolean(win.isStageThumbnail || driver._stageThumbnailWindows.has(`${win.pid}:${win.windowId}`))
      }), {
        timeoutMs: 75_000,
        maxCalls: 400,
        launchIfMissing: false,
        autoLaunch: false,
        signal,
        submitsPrompt: false,
        pinnedWindow: win
      });
      if (!r?.ok) {
        throw Object.assign(
          new Error(r?.code === 'attachment-not-detected' ? unconfirmed :
            `Gemini Desktop image attach failed (${i + 1}/${total}): ${r?.error || r?.code || 'unknown'}`),
          {
            code: r?.code || 'image-attach-failed',
            ...(r?.reason ? { reason: r.reason } : {}),
            ...(r?.diag ? { diag: r.diag } : {})
          }
        );
      }
      const expectedMarkers = markers === null ? 1 : markers + 1;
      if (!Number.isInteger(r.markers) || r.markers !== expectedMarkers) {
        throw Object.assign(
          new Error(unconfirmed),
          { code: 'attachment-not-detected', reason: 'no-effect' }
        );
      }
      return r;
    });
    if (i === 0 && res.foregroundEscalated) preferForeground = true;
    if (i === 0 && typeof res.refreshedTitle === 'string' && res.refreshedTitle) {
      onTitleUpdated?.(res.refreshedTitle);
    }
    markers = res.markers;
  }
  return markers;
}

function checkPreparedFolder(prep, folder, required) {
  if (prep.expectedFolder || (!folder && !required)) return null;
  const evidence = prep.visionNoFolderProof;
  const proof = evidence && !evidence.truncated && !evidence.degraded_reason ? evidence : {};
  if (!required) {
    if (proof.folderState === 'absent' && proof.menuClosed === true &&
        proof.contextStable === true && proof.folderSelectionAttempted === false) return null;
    return { ok: false, code: 'vision-unconfirmed', error: '无法确认目录菜单已关闭且输入框没有目录，已停止发送。' };
  }
  return {
    ok: false,
    code: 'relay-not-connected',
    folderState: proof.folderState ?? 'unknown',
    menuClosed: proof.menuClosed === true,
    contextStable: proof.contextStable === true,
    folderSelectionAttempted: proof.folderSelectionAttempted !== false,
    pasteAttempted: false,
    submitted: false,
    submissionUnconfirmed: false,
    error: '未找到已授权的中转目录，未发送。'
  };
}

function verifiedFolderSendGuard(folder, picker) {
  return String.raw`
const full = await readAttachTree();
if (hasStrayAttachment(full) || !folderMatches(full, expectedFolder) || /\bAXMenu(?:Item)?\b/.test(full)) {
  return {ok:false,code:"vision-folder-changed",error:"目录、菜单或附件状态已变化，未发送任务。"};
}
${folderSendGuard(folder, picker)}
`;
}

export async function dispatchNewTaskWithImages(driver, {
  text, shortTag, modelLabel, images, requireVisionFolder, visionFolder, autoLaunch, signal, onStatus
}) {
  const defs = newTaskDefs({ shortTag, modelLabel });
  const prepJs = String.raw`
${SCRIPT_STATE}
${defs}
${SCRIPT_ATTACH}
${NEW_TASK_PREP}
if (!newChat(md)) return {ok:false, code:"selection-drifted"};
if (!taskInput(md)) return checkComposer(md, "new");
if (!folderMatches(md,'')) return {ok:false,code:'vision-folder-changed',error:'已有其他目录，未粘贴附件'};
if (stopControl.test(md)) return {ok: false, code: "conversation-busy", error: "New chat is unexpectedly running"};
// A mounted textarea can accept AX reads before Gemini accepts a targeted paste.
// Allow the editor to settle once, before borrowing the clipboard.
await cua.sleep(700);
${images.length ? '' : 'const fullAttach = await readAttachTree(); if (hasStrayAttachment(fullAttach)) return {ok:false,code:"composer-has-attachments",error:"已有附件，未发送任务"}; if (!folderMatches(fullAttach, "")) return {ok:false,code:"vision-folder-changed",error:"已有其他目录，未发送任务"};'}
const comp = await waitComposerReady(taskInput, 700);
if (connectorPage(comp.md)) return connectorError;
if (!newChat(comp.md) || !taskInput(comp.md)) return {ok: false, code: "selection-drifted", error: "Gemini window left the New chat composer"};
if (!folderMatches(comp.md,'')) return {ok:false,code:'vision-folder-changed',error:'已有其他目录，未粘贴附件'};
if (stopControl.test(comp.md)) return {ok: false, code: "conversation-busy", error: "New chat is unexpectedly running"};
if (hasStrayAttachment(comp.md)) return {ok: false, code: "composer-has-attachments", error: "Gemini 新对话输入框里已有附件，拒绝混发"};
const notEmpty = checkComposerEmpty(comp);
if (notEmpty) return notEmpty;
md = comp.md;
let visionNoFolderProof = null;
${prepareVision(visionConfig({visionFolder}), 'taskInput')}
return {ok: true, prepared: true, actualModelLabel: activeModelLabel, expectedFolder, visionNoFolderProof};
`;
  const makeNewChatGuard = expected => String.raw`
${SCRIPT_STATE}
${defs}
${SCRIPT_ATTACH}
const newChat = state => isNewChatTitle(topTitle(state));
expectedFolder = ${JSON.stringify(String(expected || ''))};
const verifySnapshot = stateMd => {
  if (connectorPage(stateMd)) return connectorError;
  if (!newChat(stateMd) || !taskInput(stateMd)) {
    return {ok: false, code: "selection-drifted", error: "Gemini window left the New chat composer"};
  }
  if (!folderMatches(stateMd, expectedFolder)) {
    return {ok: false, code: "vision-folder-changed", error: "Gemini 输入框的目录与任务不一致，已停止粘贴。"};
  }
  if (stopControl.test(stateMd)) {
    return {ok: false, code: "selection-drifted", error: "New chat started running unexpectedly"};
  }
  return null;
};
let md = await readTop();
const guardErr = verifySnapshot(md);
if (guardErr) return guardErr;
`;
  const res = await driver.withGuiLock(async () => {
    await driver.ensureIpPreflight();
    let win = null;
    const prep = await driver._execScriptUnlocked(prepJs, {
      timeoutMs: 95_000, maxCalls: 140, launchIfMissing: true, autoLaunch, signal, onStatus,
      submitsPrompt: false, relayPreparation: requireVisionFolder, onWindowUsed: w => { win = w; }
    });
    if (!prep?.ok) return prep;
    const refusal = checkPreparedFolder(prep, visionFolder, requireVisionFolder);
    if (refusal) return refusal;
    if (!win) return { ok: false, code: 'gemini-window-not-found', error: 'Gemini window was not pinned' };
    const newChatGuard = makeNewChatGuard(prep.expectedFolder);
    const markers = images.length ? await driver._pasteImagesUnlocked({
      images, win, guardJs: newChatGuard, pickerName: 'taskInput', signal, onStatus
    }) : null;
    if (images.length) onStatus?.(`已附上 ${images.length} 张图片，正在发送任务…`);
    else onStatus?.(prep.expectedFolder ? '已选中 Gemini 图片目录，正在核对…' : '未找到已授权目录，按普通任务处理…');
    const sendJs = String.raw`
${newChatGuard}
let activeModelLabel = ${JSON.stringify(String(prep.actualModelLabel || ''))};
${markers == null ? verifiedFolderSendGuard(prep.expectedFolder, 'taskInput') : buildAttachedSendGuard({ pickerName: 'taskInput', expectMarkers: markers })}
${newTaskSend(text, markers)}
`;
    const sent = await driver._execScriptUnlocked(sendJs, {
      timeoutMs: 95_000, maxCalls: 260, launchIfMissing: false, autoLaunch: false, signal, onStatus,
      submitsPrompt: true, pinnedWindow: win
    });
    return sent?.ok ? { ...sent, attachedImages: images.length } : sent;
  }, signal, onStatus);
  if (!res?.ok) {
    throw Object.assign(new Error(`Gemini Desktop dispatch failed: ${res?.error || 'unknown'}`), {
      code: res?.code || 'dispatch-failed',
      ...(res?.code === 'relay-not-connected' ? {
        folderState: res.folderState,
        menuClosed: res.menuClosed,
        contextStable: res.contextStable,
        folderSelectionAttempted: res.folderSelectionAttempted,
        pasteAttempted: res.pasteAttempted,
        submitted: res.submitted,
        submissionUnconfirmed: res.submissionUnconfirmed
      } : {})
    });
  }
  return res;
}

export function replyWithImages(driver, {
  convId, text, shortTag, taskRoot, priorFolder, visionFolder, requireVisionFolder, images, autoLaunch, signal, onStatus,
  queueSignal = signal, checkBeforeFollowup = null
}) {
  const busySettleMs = Math.min(1800, Math.max(0, Number(driver.replyBusySettleMs) || 0));
  const prepScript = ({ skipFocus, expectedTitle }) => String.raw`
${SCRIPT_STATE}
${SCRIPT_CONVERSATION}
${SCRIPT_ATTACH}
${buildFocusPreamble({ convId, taskRoot, shortTag, skipFocus, expectedTitle, focusTimeoutMs: 6000, driftLabel: 'reply', varName: 'md' })}
if (stopControl.test(md)) {
  // Only after this script focused the target, a Stop control may linger from the previous chat.
  // Wait briefly inside the lock with read-only, identity-checked reads. Nothing was pasted or sent.
  // Any drift, timeout or still-busy state keeps the old busy result so the caller yields the lock.
  const pinnedTitle = topTitle(md);
  const sameTarget = s => !connectorPage(s) && Boolean(pinnedTitle) && topTitle(s) === pinnedTitle
    && (!hasAnySelectedAttr(s) || isSelected(s, ${JSON.stringify(convId)}));
  // Yield immediately to an already queued peer. Sample the queue here when
  // building this script inside the GUI lock, after resolving the target.
  const settleMs = switchedConversation && taskRoot && taskTag ? ${driver._guiWaiters.length ? 0 : busySettleMs} : 0;
  let idle = settleMs > 0 && pinnedTitle ? await poll(async () => {
    const s = await readTop();
    if (!sameTarget(s)) return {drift: true};
    return stopControl.test(s) ? null : {md: s};
  }, settleMs) : null;
  if (idle?.md) {
    const fresh = (await activeTask()) ? await readTop() : "";
    idle = !sameTarget(fresh) ? {drift:true} : stopControl.test(fresh) ? null : {md:fresh};
  }
  if (!idle?.md) return {ok: false, code: "conversation-busy", phase: "before-send", submitted: false, error: "Conversation is still running", ...(settleMs > 0 ? {busySettled: idle?.drift ? "drift" : "timeout"} : {})};
  md = idle.md;
}
if (!replyInput(md)) return checkComposer(md, "reply");
${requireVisionFolder ? 'if (!await activeTask()) return {ok:false,code:"selection-drifted"};' : ''}
let visionNoFolderProof = null;
${prepareVision(visionConfig({priorFolder, visionFolder}), 'replyInput')}
if (!folderMatches(md,expectedFolder)) return {ok:false,code:'vision-folder-changed',error:'已有其他目录，未粘贴附件'};
const title = topTitle(md);
if (!title) return {ok: false, code: "selection-unconfirmed", error: "Conversation title is unavailable; refusing to pin for image attach"};
// A mounted textarea can accept AX reads before Gemini accepts a targeted paste.
// Allow the editor to settle once, before borrowing the clipboard.
await cua.sleep(700);
${images.length ? '' : 'const fullAttach = await readAttachTree(); if (hasStrayAttachment(fullAttach)) return {ok:false,code:"composer-has-attachments",error:"已有附件，未发送任务"}; if (!folderMatches(fullAttach, expectedFolder)) return {ok:false,code:"vision-folder-changed",error:"已有其他目录，未发送任务"};'}
const comp = await waitComposerReady(replyInput, 700);
if (connectorPage(comp.md)) return connectorError;
if (topTitle(comp.md) !== title || (hasAnySelectedAttr(comp.md) && !isSelected(comp.md, ${JSON.stringify(convId)}))) {
  return {ok: false, code: "selection-drifted", error: "Conversation changed while preparing image attach"};
}
if (!folderMatches(comp.md, expectedFolder)) return {ok:false,code:'vision-folder-changed',error:'已有其他目录，未粘贴附件'};
if (stopControl.test(comp.md)) return {ok: false, code: "conversation-busy", phase: "before-send", submitted: false, folderMutationAttempted: ${Boolean(priorFolder || visionFolder)}, error: "Conversation is still running"};
if (hasStrayAttachment(comp.md)) return {ok: false, code: "composer-has-attachments", error: "Gemini 会话输入框里已有附件，拒绝混发"};
const notEmpty = checkComposerEmpty(comp);
if (notEmpty) return notEmpty;
return {ok: true, prepared: true, title, expectedFolder, visionNoFolderProof};
`;
  return driver.withGuiLock(async () => {
    const prep = await driver._runOnConversationUnlocked({
      convId,
      shortTag,
      buildScript: prepScript,
      relayPreparation: requireVisionFolder,
      timeoutMs: 85_000,
      fastMaxCalls: 80,
      focusMaxCalls: 110 + Math.ceil(busySettleMs / 250) + 3,
      preflight: true,
      launchIfMissing: true,
      autoLaunch,
      submitsPrompt: false,
      signal,
      onStatus,
      postResult: (r, targetWin) => (r?.ok ? { ...r, win: targetWin } : r)
    });
    if (!prep?.ok) return prep;
    const refusal = checkPreparedFolder(prep, visionFolder, requireVisionFolder);
    if (refusal) return refusal;
    const win = prep.win;
    if (!win?.pid || win.windowId == null || !prep.title) {
      return { ok: false, code: 'selection-unconfirmed', error: 'Could not pin the target conversation window' };
    }
    let activeTitle = String(prep.title || '');
    const canRefreshTitle = isTaskBoundTextReply({ taskRoot, shortTag });
    const makeGuardJs = (allowTitleRefresh = false) => String.raw`
${SCRIPT_STATE}
${SCRIPT_CONVERSATION}
${SCRIPT_ATTACH}
const taskRoot = ${JSON.stringify(taskRoot || '')};
const taskTag = ${JSON.stringify(shortTag || '')};
expectedFolder = ${JSON.stringify(String(prep.expectedFolder || ''))};
let wantTitle = ${JSON.stringify(activeTitle)};
let titleRefreshed = false;
let refreshedTitle = "";
const verifySnapshot = stateMd => {
  if (connectorPage(stateMd)) return connectorError;
  if (!wantTitle || topTitle(stateMd) !== wantTitle || (hasAnySelectedAttr(stateMd) && !isSelected(stateMd, ${JSON.stringify(convId)}))) {
    return {ok: false, code: "selection-drifted", error: "Active window title changed before image attach"};
  }
  if (!folderMatches(stateMd, expectedFolder)) {
    return {ok: false, code: "vision-folder-changed", error: "Gemini 输入框的目录与任务不一致，已停止粘贴。"};
  }
  if (stopControl.test(stateMd)) {
    return {ok: false, code: "conversation-busy-after-attach", reason:"composer-busy", error: "附图时会话恢复运行，已停止发送，请检查输入框中的附件"};
  }
  if (!replyInput(stateMd)) {
    return { ...checkComposer(stateMd, "reply"), reason: "window-changed" };
  }
  return null;
};
const tryRefreshTitle = ${allowTitleRefresh ? String.raw`async stateMd => {
  if (titleRefreshed) return false;
  if (connectorPage(stateMd)) return false;
  const nextTitle = topTitle(stateMd);
  if (!nextTitle || nextTitle === wantTitle) return false;
  if (hasAnySelectedAttr(stateMd) && !isSelected(stateMd, ${JSON.stringify(convId)})) return false;
  if (!folderMatches(stateMd, expectedFolder)) return false;
  if (stopControl.test(stateMd)) return false;
  if (hasStrayAttachment(stateMd) || detectUploadBusy(stateMd) || detectAttachmentError(stateMd)) return false;
  // A full attachment tree can omit the composer. Require a fresh, readable
  // empty composer on that exact title after validating the task heading.
  titleRefreshed = true;
  if (!await activeTask()) return false;
  const confirm = await readComposer(replyInput);
  if (connectorPage(confirm.md)) return false;
  if (topTitle(confirm.md) !== nextTitle) return false;
  if (hasAnySelectedAttr(confirm.md) && !isSelected(confirm.md, ${JSON.stringify(convId)})) return false;
  if (!folderMatches(confirm.md, expectedFolder)) return false;
  if (stopControl.test(confirm.md)) return false;
  if (hasStrayAttachment(confirm.md) || detectUploadBusy(confirm.md) || detectAttachmentError(confirm.md)) return false;
  if (checkComposerEmpty(confirm)) return false;
  wantTitle = nextTitle;
  refreshedTitle = nextTitle;
  composerTop = confirm.md;
  md = confirm.md;
  return true;
}` : 'null'};
let md = await readTop();
if (connectorPage(md)) return connectorError;
let guardErr = verifySnapshot(md);
if (guardErr?.code === "selection-drifted" && tryRefreshTitle && await tryRefreshTitle(md)) {
  guardErr = verifySnapshot(md);
}
if (guardErr) return guardErr;
const needsTaskProof = state => Boolean(taskRoot && taskTag && !hasAnySelectedAttr(state));
`;
    const markers = images.length ? await driver._pasteImagesUnlocked({
      images,
      win,
      guardJs: ({ ordinal }) => makeGuardJs(canRefreshTitle && ordinal === 1),
      pickerName: 'replyInput',
      signal,
      onStatus,
      onTitleUpdated: nextTitle => { activeTitle = nextTitle; }
    }) : null;
    if (images.length) onStatus?.(`已附上 ${images.length} 张图片，正在发送续聊…`);
    const sendJs = String.raw`
${makeGuardJs(false)}
${requireVisionFolder ? 'if (!await activeTask()) return {ok:false,code:"selection-drifted"};' : ''}
${markers == null ? verifiedFolderSendGuard(prep.expectedFolder, 'replyInput') : buildAttachedSendGuard({ pickerName: 'replyInput', expectMarkers: markers })}
md = await readTop();
const textarea = replyInput(md);
if (!textarea) return {ok: false, code: "no-textarea", error: "Reply textarea not found"};
return send(textarea, ${JSON.stringify(text)}, ${JSON.stringify(markers)});
`;
    const sent = await driver._execScriptUnlocked(sendJs, {
      timeoutMs: 85_000, maxCalls: 260, launchIfMissing: false, autoLaunch: false, signal, onStatus,
      submitsPrompt: true, checkBeforeFollowup, pinnedWindow: win
    });
    if (sent?.code === 'selection-drifted') {
      return { ok: false, code: 'conversation-not-found', error: 'Conversation changed after images were attached; not sent' };
    }
    return sent?.ok ? { ...sent, attachedImages: images.length } : sent;
  }, queueSignal, onStatus, checkBeforeFollowup);
}

// Only detach a chip on a positively identified, idle task with an empty composer.
// Never send a second message to clear a capability.
export function detachVisionFolder(driver, args) {
  const { convId, shortTag, taskRoot, folder, signal } = args;
  if (!convId || !folder || !isTaskBoundTextReply({taskRoot,shortTag})) return {ok:false};
  if (!verifyFolderBinding(args)) {
    return driver.withGuiLock(async () => ({ok:false, code:'folder-mismatch'}), signal);
  }
  const buildScript = ({skipFocus, expectedTitle}) => String.raw`
${SCRIPT_STATE}
${SCRIPT_CONVERSATION}
${SCRIPT_ATTACH}
${buildFocusPreamble({convId,taskRoot,shortTag,skipFocus,expectedTitle,focusTimeoutMs:3000,driftLabel:'detach'})}
if (stopControl.test(md)) return {ok:false,code:'conversation-busy'};
if (!await activeTask()) return {ok:false,code:'selection-drifted'};
${prepareVision(visionConfig({priorFolder:folder}), 'replyInput')}
return {ok:folderControls(md).picker != null && folderMatches(md,'') && await activeTask()};
`;
  return driver._runOnConversation({convId,shortTag,buildScript,timeoutMs:12000,
    fastMaxCalls:48,focusMaxCalls:84,signal,submitsPrompt:false,launchIfMissing:false});
}
