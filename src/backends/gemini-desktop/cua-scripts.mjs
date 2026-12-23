import { folderControls, folderMatches } from './vision-ui.mjs';
import { waitUntil } from './cua-async.mjs';
import {
  NEW_CHAT_TITLES, isNewChatTitle, resolveComposer, APPROVAL_CONTROL, CONNECTOR_DETAIL_MARKER, INACTIVE_LINE, MAIN_INPUT_CONTROL,
  RETRY_BUTTON, RETRY_LABELS, STOP_CONTROL, composerValue, hasStrayAttachment,
  notOnChatPageError, parseSidebar, pickNewConversation
} from './cua-ax-parsers.mjs';
import { SCRIPT_ATTACH } from './cua-attachment-scripts.mjs';

// Functions interpolated into run_script must be self-contained in the CUA runtime.
export const SCRIPT_STATE = String.raw`
const NEW_CHAT_TITLES = ${JSON.stringify(NEW_CHAT_TITLES)};
const isNewChatTitle = ${isNewChatTitle};
const resolveComposer = ${resolveComposer};
const parseSidebar = ${parseSidebar};
const waitUntil = ${waitUntil};
const stopControl = ${STOP_CONTROL};
let composerState = null;
let lastSnapshotId = "";
const inputValue = ${composerValue};
const readTree = async options => {
  const state = await app.getState({timeout_ms: 12000, include_screenshot: false, ...options});
  lastSnapshotId = String(state?.snapshot_id || state?.structuredContent?.snapshot_id || "");
  if (state?.error || typeof state?.tree_markdown !== "string") {
    throw new Error("AX getState failed: " + JSON.stringify(state?.error || state));
  }
  if (options.max_elements === 1500 && (!state.tree_markdown.trim() || state.truncated ||
      state.degraded_reason || state.structuredContent?.truncated || state.structuredContent?.degraded_reason)) {
    throw new Error("Incomplete attachment tree");
  }
  if (options.max_depth===2) composerState=state;
  return state.tree_markdown;
};
let composerTop = "";
let expectedFolder = "";
const folderControls = ${folderControls};
const folderMatches = ${folderMatches};
const hasStrayAttachment = ${hasStrayAttachment};
// A different chat can contain the user's draft. Check the shallow composer
// before opening a new chat or leaving this one, without clicking or clearing it.
const beforeLeavingChat = md => {
  if (hasStrayAttachment(md)) {
    return {ok:false,code:"composer-has-attachments",error:"当前 Gemini 对话有未发送的附件，已保留原窗口"};
  }
  const result = checkComposer(md, "reply");
  if (result.code && result.code !== "composer-not-mounted") return result;
  for (const line of md.split("\n")) {
    const area = /^\s*(?:-\s*)?\[(\d+)\]\s+AXTextArea\b(.*)$/.exec(line);
    if (!area) continue;
    const inline = /^\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(area[2]);
    const value = inputValue(composerState, Number(area[1]));
    if ([inline?.[1],value].some(v => typeof v === "string" && v.replace(/[\s\u200b\ufeff]/g,""))) {
      return {ok:false,code:"composer-draft-present",error:"当前 Gemini 对话有未发送的草稿，已保留原窗口"};
    }
  }
  return null;
};
const connectorPage = md => ${CONNECTOR_DETAIL_MARKER}.test(md) && !${MAIN_INPUT_CONTROL}.test(md);
const connectorError = ${JSON.stringify({ok:false,code:'gemini-not-on-chat-page',error:notOnChatPageError().message})};
const readTop = async () => (composerTop = await readTree({max_depth: 2,tree_format:"both"}));
const readSidebar = () => readTree({query: "AXButton", max_elements: 160});
const checkAction = (action, result) => {
  if (result === false || result?.ok === false || result?.error) {
    throw new Error("AX " + action + " failed: " + JSON.stringify(result));
  }
};
const click = async index => {
  // prepareVision presses a snapshot-bound folder menu token. Other controls use numeric indices.
  if (typeof __gdFolderPressed !== "undefined" && typeof index === "string" && index.includes(":")) {
    __gdFolderPressed = true;
  }
  checkAction("click", await app.click(index));
};
let dispatchStage = "init";
const extractAxCode = err => {
  const m = /(?:returned\s+|AX\s+)(-\d{4,6})\b/.exec(String(err?.message || err || ""));
  return m ? m[1] : "";
};
const isTransientAxError = err => {
  const code = extractAxCode(err);
  return code === "-25204" || code === "-25200"
    || /kAXErrorCannotComplete|kAXErrorFailure|invalid element|stale/i.test(String(err?.message || err || ""));
};
const preSendError = (stage, err) => {
  const axCode = extractAxCode(err);
  const raw = String(err?.message || err || "AX pre-send error").replace(/\s+/g, " ").trim().slice(0, 180);
  return {
    ok: false,
    submitted: false,
    transient: isTransientAxError(err),
    code: "pre-send-ax-error",
    stage: stage || dispatchStage || "pre_send",
    axCode,
    error: raw
  };
};
const clickWithRetry = async (stage, findIndex, checkDone, { attempts = 3, delayMs = 250 } = {}) => {
  dispatchStage = stage;
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) {
      await cua.sleep(delayMs);
      const fresh = await readTop();
      if (checkDone?.(fresh)) return { ok: true, md: fresh, alreadyDone: true };
      if (stage === "open_new_chat") {
        const occupied = beforeLeavingChat(fresh);
        if (occupied) return { ok: false, errorResult: occupied };
      }
    }
    if (stage === "switch_task_mode") {
      const current = checkComposer(composerTop, "new");
      if (current.code && !["composer-wrong-mode", "composer-not-mounted"].includes(current.code))
        return {ok:false, errorResult:current};
    }
    const idx = await findIndex(composerTop);
    if (idx === null || idx === undefined) {
      if (checkDone?.(composerTop)) return { ok: true, md: composerTop, alreadyDone: true };
      return { ok: false, missing: true };
    }
    try {
      await click(Number(idx));
      return { ok: true, md: composerTop };
    } catch (err) {
      lastErr = err;
      if (!isTransientAxError(err) || i === attempts - 1) {
        return { ok: false, errorResult: preSendError(stage, err) };
      }
    }
  }
  return { ok: false, errorResult: preSendError(stage, lastErr || new Error("click retry exhausted")) };
};
const topTitle = md => (/^\s*(?:-\s*)?(?:\[\d+\]\s*)?AXWindow "Gemini — ([^"\n]+)"/m.exec(md)?.[1] || "").trim();
const poll = (predicate, timeoutMs) => waitUntil(predicate, {
  intervalMs: 250, timeoutMs, now: Date.now, sleep: ms => cua.sleep(ms)
});
let writtenText = null;
const checkComposer = (md, mode) => {
  const state = composerState?.tree_markdown === md ? composerState : null;
  return resolveComposer(md, mode, state, inputValue, writtenText);
};
// Structural matchers only (no draft value rejection); send() performs strict draft/text-changed guards.
const taskInput = md => resolveComposer(md, "new", null, inputValue, writtenText).match;
const replyInput = md => resolveComposer(md, "reply", null, inputValue, writtenText).match;
const sendButton = md => {
  for (const line of String(md || "").split("\n")) {
    const m = /^\s*(?:-\s*)?\[(\d+)\]\s+AXButton\b(.*)$/.exec(line);
    if (!m) continue;
    if (/(?:permission\.|approve|allow|审批|允许)/i.test(line)) continue;
    const rest = m[2];
    if (/\bid=send_button\b/.test(rest) || /^\s+\((?:Send|Send message|发送|发送消息)\)(?:\s|$|\[)/.test(rest)) {
      return m;
    }
  }
  return null;
};
const send = async (textarea, text, imageMarkers = null) => {
  // Image scripts may define verifySnapshot (title, selected conversation, folder, busy state).
  const verify = typeof verifySnapshot === "function" ? verifySnapshot : null;
  const bound = typeof needsTaskProof === "function" ? needsTaskProof : null;
  const lost = {ok:false, code:"selection-drifted", error:"无法确认当前任务，已停止发送"};
  if (bound?.(composerTop)) {
    if (!await activeTask()) return lost;
    textarea = replyInput(await readTop());
    if (!textarea) return lost;
  }
  const initialDrift = verify?.(composerTop);
  if (initialDrift) return initialDrift;
  if (imageMarkers === null && hasStrayAttachment(composerTop)) {
    return {ok:false, code:"composer-has-attachments", error:"输入框已有未发送的附件，未提交文字任务"};
  }
  const changedFolder = {ok:false,code:'vision-folder-changed',error:'Gemini 输入框的目录与任务不一致，已停止发送。'};
  if (!folderMatches(composerTop,expectedFolder)) return changedFolder;
  const composerTitle = topTitle(composerTop);
  // Image tasks: the last shallow snapshot (no extra read) may still show more chips than were
  // verified. Depth-2 trees often omit deep chips, so only "more than expected" is evidence.
  // Once a shallow snapshot showed exactly the expected chips, fewer later is evidence too.
  let shallowMatched = false;
  const chipsChanged = () => {
    const n = countAttachmentMarkers(composerTop);
    if (n > imageMarkers || (shallowMatched && n < imageMarkers))
      return {ok: false, code: "attachment-changed", error: "输入框附件数量已变化，未发送"};
    if (imageMarkers > 0 && n === imageMarkers) shallowMatched = true;
    return null;
  };
  const initialChange = imageMarkers !== null && chipsChanged();
  if (initialChange) return initialChange;
  // Text and image tasks alike: a draft typed after the last guard must not be overwritten.
  let couldRead = false;
  if (composerState?.tree_markdown === composerTop) {
    const value = inputValue(composerState, Number(textarea[1]));
    couldRead = value !== null;
    const structured = composerState.elements || composerState.structuredContent?.elements;
    if (value === null && (structured || /(?:=|value:)/.test(textarea[0])))
      return {ok:false,code:"composer-draft-or-unknown",error:"无法确认输入框为空，未发送"};
    if (value?.replace(/[\s\u200b\ufeff]/g,""))
      return {ok:false,code:"composer-draft-present",error:"输入框中有草稿，已保留"};
  }
  if (expectedFolder) text += " 图片目录已连接。请直接用 Gemini 原生已连接文件夹看任务指定的图片，其他操作遵循任务书。";
  dispatchStage = "set_value";
  let button = null;
  try {
    checkAction("setValue", await app.setValue(Number(textarea[1]), text));
    if (imageMarkers !== null) {
      // Adding a prompt can rebuild both the chips and the send button.
      await cua.sleep(550);
      const after = await settleAttachments(15000);
      if (after.error || after.stuck || after.markers !== imageMarkers) {
        return {ok: false, code: "attachment-changed", error: "输入任务后附件状态已改变，未发送"};
      }
    }
    if (expectedFolder) await cua.sleep(700);
    dispatchStage = "find_send_button";
    button = await poll(async () => {
      const b = sendButton(await readTop());
      return b && !/\bdisabled\b|enabled=false|已停用/i.test(b[2]) && b;
    }, imageMarkers === null ? 3200 : 10000);
    if (!button) return {ok: false, submitted: false, code: "no-send-button", error: "Send button did not appear"};
    // Where the composer could be read before, it has to be readable again before Send. One bad snapshot is not a reason to give up.
    // cua-compat.mjs only accepts drivers that return the structured tree, so a composer that is never readable does not occur.
    const isUnread = () => {
      const row = composerState?.tree_markdown === composerTop && replyInput(composerTop);
      return !row || inputValue(composerState, Number(row[1])) === null;
    };
    for (let i = 0; couldRead && isUnread() && i < 3; i++) {
      await cua.sleep(400);
      button = sendButton(await readTop());
      if (!button || /\bdisabled\b|enabled=false|已停用/i.test(button[2])) return lost;
    }
    if (bound?.(composerTop)) {
      if (!await activeTask()) return lost;
      // The heading query invalidated every element index, including Send.
      button = sendButton(await readTop());
      if (!button || /\bdisabled\b|enabled=false|已停用/i.test(button[2])) return lost;
    }
    // After setValue Gemini renders AXTextArea = "..." (Assign a task) or inline value="...".
    // Match the label without the quoted value, then compare the real value below.
    const labelledTop = verify
      ? composerTop
        .replace(/^(\s*(?:-\s*)?\[\d+\]\s+AXTextArea)\s*=\s*"(?:[^"\\]|\\.)*"\s*(?=\()/gm, "$1 ")
        .replace(/^(\s*(?:-\s*)?\[\d+\]\s+AXTextArea[^\n]*?)(?:,\s*)?\bvalue\s*[:=]\s*"(?:[^"\\]|\\.)*"/gm, "$1")
      : composerTop;
    writtenText = text;
    const finalDrift = verify?.(labelledTop);
    if (finalDrift) return finalDrift;
    if (topTitle(composerTop) !== composerTitle || !folderMatches(composerTop,expectedFolder)) return changedFolder;
    if (imageMarkers !== null) {
      // Reuse the send-button poll's snapshot; never an index from an older one.
      const changed = chipsChanged();
      if (changed) return changed;
    }
    // With or without pictures, only our own text may go out.
    if (composerState?.tree_markdown === composerTop) {
      const rows = [...composerTop.matchAll(/^\s*(?:-\s*)?\[(\d+)\]\s+AXText(?:Area|Field)\b/gm)];
      const fresh = replyInput(labelledTop) || (rows.length === 1 ? rows[0] : null);
      // With another text field on the page, our composer is only recognised by our own text. Not finding it means that the text changed.
      if (!fresh) return lost;
      const now = inputValue(composerState, Number(fresh[1]));
      // Inner spacing must match exactly. An unknown value counts as a change where values can be read at all.
      const tidy = v => v.replace(/[\u200b\ufeff]/g, "").replace(/\r\n?/g, "\n").trim();
      if (typeof now === "string" ? tidy(now) !== tidy(text) : couldRead)
        return {ok: false, code: "composer-text-changed", error: "发送前输入框文字已变化（可能有用户草稿），未发送"};
    }
  } catch (err) {
    return preSendError(dispatchStage, err);
  }
  dispatchStage = "click_send";
  try {
    await click(Number(button[1]));
  } catch (err) {
    const axCode = extractAxCode(err);
    return {
      ok: false,
      submitted: "unknown",
      submissionUnconfirmed: true,
      code: "click-send-ax-error",
      stage: "click_send",
      axCode,
      error: "AX click_send failed: " + String(err?.message || err || "unknown").replace(/\s+/g, " ").trim().slice(0, 180)
    };
  }
  return {ok: true, submitted: true, ...(expectedFolder ? {visionConnected:true} : {})};
};
`;

export const SCRIPT_CONVERSATION = String.raw`
const selectedIds = md => md.split("\n").flatMap(line => {
  const attributes = /\bAXButton\s+\(.+\)\s+\[([^\]]+)\]/.exec(line)?.[1] || "";
  const id = /\bid=sidebar\.conversation\.([^\s,]+)/.exec(attributes)?.[1];
  const selected = /(?:^|[ ,])(?:selected|AXSelected)(?:\s*[=:]\s*(?:true|1)|(?!\s*[=:]))(?=$|[ ,])/i;
  return id && selected.test(attributes) ? [id] : [];
});
const hasAnySelectedAttr = md => selectedIds(md).length > 0;
const isSelected = (md, convId) => {
  const ids = selectedIds(md);
  return ids.length === 1 && ids[0] === convId;
};
// Recent Gemini builds expose an AXOutline without selected rows. A title
// alone cannot distinguish repeated tasks. Only trust our own task heading
// with both the tag boundary and the full session directory, never prose.
const activeTask = async () => {
  if (!taskRoot || !taskTag) return false;
  const tree = await readTree({query: taskTag, max_elements: 24});
  return tree.split("\n").some(line => {
    const heading = /^\s*(?:-\s*)?(?:\[\d+\]\s+)?AXHeading\s+\(\[GD:([^\]]+)\]\s+(.+)$/.exec(line);
    if (!heading) return false;
    const [, tag, label] = heading;
    if (tag !== taskTag && !tag.startsWith(taskTag + "-") && !tag.startsWith(taskTag + ":")) return false;
    const prefix = " " + taskRoot + "/turn-";
    const offset = label.indexOf(prefix);
    return offset >= 0 && /^\d+-[a-f0-9]+\/TASK\.md(?=[，,\s)])/i.test(label.slice(offset + prefix.length));
  });
};
const focusConversation = async (convId, sidebarTimeoutMs) => {
  let md = await readTop();
  if (connectorPage(md)) return connectorError;
  if (isSelected(md, convId)) return {ok: true, md};
  const sidebar = await poll(async () => {
    const tree = await readSidebar();
    const rows = parseSidebar(tree);
    const target = rows.find(row => row.convId === convId);
    return target && {tree, target, rows};
  }, sidebarTimeoutMs);
  if (!sidebar) return {ok: false, code: "conversation-not-found", error: "Could not confirm target conversation"};
  const {tree, target, rows} = sidebar;
  const uniqueTitle = target.title && rows.filter(row => row.title === target.title).length === 1;
  const matches = state => isSelected(state, convId) || (uniqueTitle && !hasAnySelectedAttr(state) && topTitle(state) === target.title);
  const sameTitle = target.title && topTitle(md) === target.title;
  const explicit = isSelected(tree, convId);
  // A full task-heading search only helps disambiguate identical titles.
  // Locate and send still independently verify the task tag and path.
  const checkMarker = sameTitle && !uniqueTitle && !hasAnySelectedAttr(tree) && taskRoot && taskTag;
  const marked = checkMarker && await activeTask();
  if (explicit || (sameTitle && !hasAnySelectedAttr(tree) && (uniqueTitle || marked))) {
    // readSidebar invalidated the prior AX indices. Refresh only after identity checks.
    if ((!explicit || !sameTitle) && !uniqueTitle && !await activeTask()) return {ok:false, code:"selection-drifted"};
    const fresh = await readTop();
    if (isSelected(fresh, convId) || (!hasAnySelectedAttr(fresh) && topTitle(fresh) === target.title)) {
      return {ok:true, md:fresh};
    }
    return {ok:false,code:"selection-drifted",error:"Conversation changed during sidebar check"};
  }
  const occupied = beforeLeavingChat(md);
  if (occupied) return occupied;
  // A heading lookup invalidates sidebar indices, including when it finds nothing.
  let clickTarget = target;
  if (checkMarker) {
    clickTarget = parseSidebar(await readSidebar()).find(row => row.convId === convId);
    if (!clickTarget || clickTarget.title !== target.title) return {ok:false,code:"selection-drifted"};
  }
  let switched = false;
  try { await click(clickTarget.index); switched = true; }
  catch {
    // A title update can invalidate the index. Only reselect the same conversation.
    const current = await readSidebar();
    const row = parseSidebar(current).find(r=>r.convId===convId);
    if (!row) return {ok:false,code:"selection-drifted"};
    if (!isSelected(current,convId)) { await click(row.index); switched = true; }
  }
  const outcome = await poll(async () => {
    md = await readTop();
    if (matches(md)) {
      if (!taskRoot || !taskTag) return {ok:true,md};
      if (!await activeTask()) return null;
      const fresh = await readTop();
      return matches(fresh) ? {ok:true,md:fresh} : null;
    }
    if (!uniqueTitle && topTitle(md) === target.title) {
      const sb = await readSidebar();
      if (isSelected(sb, convId) || (!hasAnySelectedAttr(sb) && await activeTask())) {
        const fresh = await readTop();
        if (topTitle(fresh) === target.title && (!hasAnySelectedAttr(fresh) || isSelected(fresh, convId))) return {ok: true, md: fresh};
      } else if (!hasAnySelectedAttr(sb)) {
        return {ok: false, code: "selection-unconfirmed", clicked: true, title: target.title};
      }
    }
    return null;
  }, 3000);
  if (outcome) return outcome.ok ? {...outcome, switched} : outcome;
  const latestTop = await readTop();
  if (!uniqueTitle && target.title && topTitle(latestTop) === target.title) {
    return {ok: false, code: "selection-unconfirmed", clicked: true, title: target.title};
  }
  return {ok: false, code: "conversation-not-found", error: "Could not confirm target conversation"};
};
`;

export function buildFocusPreamble({ convId, taskRoot, shortTag, skipFocus, expectedTitle, focusTimeoutMs = 0, driftLabel = 'action', varName = 'md', preSend = false }) {
  return String.raw`
const taskRoot = ${JSON.stringify(taskRoot || '')};
const taskTag = ${JSON.stringify(shortTag || '')};
let ${varName};
let switchedConversation = false;
${preSend ? 'try {' : ''}
if (${JSON.stringify(Boolean(skipFocus))}) {
  ${varName} = await readTop();
  if (connectorPage(${varName})) return connectorError;
  const wantTitle = ${JSON.stringify(String(expectedTitle || ''))};
  if (!wantTitle || topTitle(${varName}) !== wantTitle || (hasAnySelectedAttr(${varName}) && !isSelected(${varName}, ${JSON.stringify(convId)}))) {
    return {ok: false, code: "selection-drifted", error: ${JSON.stringify(`Active window title changed before ${driftLabel}`)}};
  }
} else {
  const focused = await focusConversation(${JSON.stringify(convId)}, ${Number(focusTimeoutMs) || 0});
  if (!focused.ok) return focused;
  ${varName} = focused.md;
  switchedConversation = focused.switched === true;
}
${preSend ? '} catch (err) { return preSendError("focus_conversation", err); }' : ''}
`;
}

// Task-bound text replies (real taskRoot + shortTag) run as two locked scripts: locate, then send.
// A selection-phase AX failure is therefore never mistaken for an unknown submission.
export function isTaskBoundTextReply({ taskRoot = '', shortTag = '' } = {}) {
  const root = typeof taskRoot === 'string' ? taskRoot : '';
  const tag = typeof shortTag === 'string' ? shortTag.trim() : '';
  return Boolean(tag) && root.length > 1 && root.startsWith('/') && !/[\r\n]/.test(root) && root.trim() === root;
}

/** Locate only: selects the conversation and checks marker + task path. Never writes or sends. */
export function buildReplyLocateScript({ convId, taskRoot, shortTag, skipFocus, expectedTitle }) {
  return String.raw`
// gd-reply-phase: locate
${SCRIPT_STATE}
${SCRIPT_CONVERSATION}
${buildFocusPreamble({ convId, taskRoot, shortTag, skipFocus, expectedTitle, focusTimeoutMs: 6000, driftLabel: 'reply locate', varName: 'md' })}
const located = topTitle(md);
if (!located) return {ok: false, code: "selection-unconfirmed", error: "Conversation title is unavailable"};
if (!await poll(activeTask, 2000)) {
  return {ok: false, code: "task-marker-unconfirmed", error: "Target conversation does not show this task marker and path"};
}
const settled = await readTop();
if (connectorPage(settled)) return connectorError;
if (topTitle(settled) !== located || (hasAnySelectedAttr(settled) && !isSelected(settled, ${JSON.stringify(convId)}))) {
  return {ok: false, code: "selection-drifted", error: "Conversation changed while it was being located"};
}
return {ok: true, located: true, title: located};
`;
}

/** Read-only recovery after a failed locate: did the target conversation get selected anyway? */
export function buildReplyVerifyScript({ convId, taskRoot, shortTag }) {
  return String.raw`
// gd-reply-phase: verify
${SCRIPT_STATE}
${SCRIPT_CONVERSATION}
const taskRoot = ${JSON.stringify(taskRoot)};
const taskTag = ${JSON.stringify(shortTag)};
const convId = ${JSON.stringify(convId)};
const sameSelection = (state, title) => topTitle(state) === title
  && (isSelected(state, convId) || !hasAnySelectedAttr(state));
const verified = await poll(async () => {
  const top = await readTop();
  if (connectorPage(top)) return connectorError;
  const sidebar = await readSidebar();
  const target = parseSidebar(sidebar).find(row => row.convId === convId);
  if (!target?.title || !sameSelection(top, target.title)) return null;
  if (hasAnySelectedAttr(sidebar) && !isSelected(sidebar, convId)) return null;
  if (!await activeTask()) return null;
  const fresh = await readTop();
  return sameSelection(fresh, target.title) ? {ok: true, located: true, recovered: true, title: target.title} : null;
}, 2500);
return verified || {ok: false, code: "conversation-not-found", error: "Could not confirm target conversation"};
`;
}

/** Send only: same pinned window, re-checks title, session marker and task path before writing. */
export function buildReplySendScript({ convId, taskRoot, shortTag, expectedTitle, text }) {
  return String.raw`
// gd-reply-phase: send
${SCRIPT_STATE}
${SCRIPT_CONVERSATION}
${buildFocusPreamble({ convId, taskRoot, shortTag, skipFocus: true, expectedTitle, focusTimeoutMs: 0, driftLabel: 'reply send', varName: 'md' })}
if (!await activeTask()) {
  return {ok: false, code: "selection-drifted", error: "Task marker or task path changed before reply"};
}
md = await readTop();
if (connectorPage(md)) return connectorError;
if (topTitle(md) !== ${JSON.stringify(String(expectedTitle || ''))} || (hasAnySelectedAttr(md) && !isSelected(md, ${JSON.stringify(convId)}))) {
  return {ok: false, code: "selection-drifted", error: "Conversation changed before reply"};
}
if (stopControl.test(md)) return {ok: false, code: "conversation-busy", phase: "before-send", submitted: false, error: "Conversation is still running"};
const textarea = replyInput(md);
if (!textarea) return checkComposer(md, "reply");
return send(textarea, ${JSON.stringify(text)});
`;
}

export function newTaskDefs({ shortTag = '', modelLabel = '' }) {
  return String.raw`const pickNewConversation = ${pickNewConversation};
const wantModel = ${JSON.stringify(String(modelLabel || '').trim())};
const tag = ${JSON.stringify(String(shortTag || ''))};
const norm = s => String(s || "").trim().replace(/\s+/g, " ").toLowerCase();
const findPopoverMatch = (md, target) => {
  const want = norm(target);
  let popIndent = -1;
  for (const line of md.split("\n")) {
    const pm = /^(\s*)-\s*(?:\[\d+\]\s+)?AXPopover\b/.exec(line);
    if (pm) { popIndent = pm[1].length; continue; }
    const indent = line.search(/\S/);
    if (indent >= 0 && indent <= popIndent) popIndent = -1;
    if (popIndent < 0) continue;
    const bm = /^\s*-\s*\[(\d+)\]\s+AX(?:Button|MenuItem)\s+\(([^)\n]+)\)/.exec(line);
    if (!bm) continue;
    const raw = bm[2].trim();
    const tail = (raw.split(",").at(-1) || raw).trim().replace(/^\d+(?:\.\d+)?\s+/, "");
    if (norm(tail) === want || norm(raw) === want) return Number(bm[1]);
  }
  return null;
};

`;
}

export const NEW_TASK_PREP = String.raw`const newChat = state => isNewChatTitle(topTitle(state));
let md = "";
let activeModelLabel = "";
try {
dispatchStage = "open_new_chat";
md = await readTop();
if (connectorPage(md)) return connectorError;
if (!newChat(md)) {
  const occupied = beforeLeavingChat(md);
  if (occupied) return occupied;
  const findNewChatBtn = state => state.match(/^\s*(?:-\s*)?\[(\d+)\]\s+AXButton\b(?!.*id=sidebar\.)\s+\((?:New chat|新建对话|新对话)\)(?:\s|$|\[)/m);
  const openNewChat = async () => checkAction("hotkey", await app.hotkey(["cmd", "shift", "o"]));
  let usedHotkey = false;
  if (findNewChatBtn(md)) {
    const clicked = await clickWithRetry("open_new_chat", state => findNewChatBtn(state)?.[1] ?? null, newChat);
    if (!clicked.ok && clicked.errorResult) return clicked.errorResult;
    if (!clicked.ok && clicked.missing) { await openNewChat(); usedHotkey = true; }
  } else {
    await openNewChat();
    usedHotkey = true;
  }
  md = await poll(async () => {
    const top = await readTop();
    return newChat(top) && top;
  }, __gdJustLaunched ? 7000 : 2500);
  if (!md && !usedHotkey) {
    const fallbackTop = await readTop();
    const fallbackOccupied = beforeLeavingChat(fallbackTop);
    if (fallbackOccupied) return fallbackOccupied;
    if (newChat(fallbackTop)) {
      md = fallbackTop;
    } else {
      await openNewChat();
      md = await poll(async () => {
        const top = await readTop();
        return newChat(top) && top;
      }, 3000);
    }
  }
  if (!md) return {ok: false, submitted: false, code: "new-chat-failed", stage: "open_new_chat", error: "Failed to open New chat window"};
}

const modelButton = state => {
  const s = String(state || "");
  return s.match(/\[(\d+)\]\s+AX(?:Button|PopUpButton|MenuButton)\s+\(([^,，)\n]+)(?:,\s*Choose model|[，,]\s*(?:选择模型|切换模型))\)[^\n]*\bid=tab_stop_model_selector\b/)
    || s.match(/\[(\d+)\]\s+AX(?:Button|PopUpButton|MenuButton)\s+\(([^,，)\n]+)[^)\n]*\)[^\n]*\bid=tab_stop_model_selector\b/)
    || s.match(/^\s*(?:-\s*)?\[(\d+)\]\s+AX(?:Button|PopUpButton|MenuButton)\b(?![^\n]*\bid=sidebar\.)\s+\(([^,，)\n]+)(?:,\s*Choose model|[，,]\s*(?:选择模型|切换模型))\)/m);
};
let modelTreeDirty = false;
const findModelButton = async initialMd => {
  const direct = modelButton(initialMd);
  if (direct) return direct;
  for (const query of ["tab_stop_model_selector", "Choose model", "选择模型"]) {
    modelTreeDirty = true;
    const deep = await readTree({query, max_elements: 40});
    const hit = modelButton(deep);
    if (hit) return hit;
  }
  return null;
};
const preTaskModel = modelButton(md)?.[2]?.trim() || "";

dispatchStage = "switch_task_mode";
if (!taskInput(md)) {
  const initial = checkComposer(md, "new");
  if (!["composer-not-mounted", "composer-wrong-mode"].includes(initial.code)) return initial;
  const taskButton = state => state.match(/\[(\d+)\] AXButton \((?:Task|任务)\)[^\n]*id=chat-input-mode-assign/);
  if (!taskButton(md)) {
    md = await poll(async () => {
      const top = await readTop();
      return (taskInput(top) || taskButton(top)) && top;
    }, __gdJustLaunched ? 6500 : 3000);
  }
  if (!md) return {ok: false, submitted: false, code: "task-mode-missing", stage: "switch_task_mode", error: "Task mode button not found"};
  if (!taskInput(md)) {
    const clicked = await clickWithRetry("switch_task_mode", state => taskButton(state)?.[1] ?? null, taskInput);
    if (!clicked.ok && clicked.errorResult) return clicked.errorResult;
    if (clicked.alreadyDone) {
      md = clicked.md;
    } else {
      md = await poll(async () => {
        const top = await readTop();
        return taskInput(top) && top;
      }, 3000);
      if (!md) {
        const retryTop = await readTop();
        if (taskInput(retryTop)) {
          md = retryTop;
        } else if (taskButton(retryTop)) {
          const second = await clickWithRetry("switch_task_mode", state => taskButton(state)?.[1] ?? null, taskInput);
          if (!second.ok && second.errorResult) return second.errorResult;
          md = second.alreadyDone ? second.md : await poll(async () => {
            const top = await readTop();
            return taskInput(top) && top;
          }, 3000);
        }
      }
    }
  }
}
if (!md || !taskInput(md)) return {...checkComposer(md, "new"), ok:false, submitted:false, stage:"switch_task_mode"};

dispatchStage = "select_model";
let curModel = modelButton(md);
if (wantModel && !curModel) {
  curModel = await findModelButton(md);
  if (!curModel) {
    curModel = await poll(async () => {
      const top = await readTop();
      md = top;
      if (!newChat(top) || !taskInput(top)) return null;
      return findModelButton(top);
    }, 3000);
    if (!curModel) return {ok: false, submitted: false, code: "model-selector-missing", stage: "select_model", error: "Model selector not found"};
  }
}
activeModelLabel = curModel?.[2]?.trim() || (wantModel ? "" : preTaskModel);
if (wantModel && norm(activeModelLabel) !== norm(wantModel)) {
  modelTreeDirty = true;
  let openedOption = null;
  let lastModelErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await cua.sleep(250);
      md = await readTop();
      const already = modelButton(md);
      if (already && norm(already[2]) === norm(wantModel)) {
        activeModelLabel = already[2].trim();
        openedOption = -1;
        break;
      }
      curModel = await findModelButton(md);
      if (!curModel) return {ok: false, submitted: false, code: "model-selector-missing", stage: "select_model", error: "Model selector disappeared during retry"};
    }
    try {
      await click(Number(curModel[1]));
    } catch (err) {
      lastModelErr = err;
      if (!isTransientAxError(err) || attempt === 2) return preSendError("select_model", err);
      continue;
    }
    let lastPopoverMd = "";
    const option = await poll(async () => {
      const pop = await readTree({query: wantModel, max_elements: 60});
      lastPopoverMd = pop;
      return findPopoverMatch(pop, wantModel);
    }, 3000);
    if (!option) {
      const fullPopover = await readTree({query: "AXButton", max_elements: 60}).catch(() => lastPopoverMd);
      await app.pressKey("escape").catch(() => {});
      const quotaLine = String(fullPopover || lastPopoverMd || "").split("\n").find(l =>
        /\b(?:AXButton|AXMenuItem|AXRadioButton)\b/.test(l)
        && /\bdisabled\b/i.test(l)
        && /(?:limit resets|usage limit|额度重置|用量上限|限制将于)/i.test(l)
      );
      if (quotaLine) {
        const m = /\(([^)]+)\)/.exec(quotaLine);
        const detail = m ? m[1].trim() : "Limit resets soon";
        return {ok: false, submitted: false, code: "model-quota-exceeded", stage: "select_model", quotaDetail: detail, error: "Gemini model quota exceeded: " + detail};
      }
      return {ok: false, submitted: false, code: "model-not-found", stage: "select_model", error: "Requested model not found in AXPopover: " + wantModel};
    }
    try {
      await click(option);
      openedOption = option;
      break;
    } catch (err) {
      lastModelErr = err;
      if (!isTransientAxError(err) || attempt === 2) return preSendError("select_model", err);
      await app.pressKey("escape").catch(() => {});
    }
  }
  if (openedOption === null) return preSendError("select_model", lastModelErr || new Error("Model selection retry exhausted"));
  if (openedOption !== -1) {
    const verified = await poll(async () => {
      const top = await readTop();
      md = top;
      if (!newChat(top) || !taskInput(top)) return false;
      const hit = await findModelButton(top);
      return hit && norm(hit[2]) === norm(wantModel) ? hit : false;
    }, 3000);
    if (!verified) return {ok: false, submitted: false, code: "model-not-selected", stage: "select_model", error: "Requested model did not become active: " + wantModel};
    activeModelLabel = verified[2].trim();
  }
}
if (modelTreeDirty) {
  md = await readTop();
  if (!md || !taskInput(md)) return {...checkComposer(md, "new"), ok:false, submitted:false, stage:"select_model"};
  if (wantModel) {
    const finalModel = modelButton(md);
    if (finalModel && norm(finalModel[2]) !== norm(wantModel)) {
      return {ok: false, submitted: false, code: "model-not-selected", stage: "select_model", error: "Requested model did not remain active: " + wantModel};
    }
  }
}
} catch (err) {
  return preSendError(dispatchStage, err);
}

`;

export function newTaskSend(text, markers = null) {
  return String.raw`let beforeSet;
let textarea;
try {
  dispatchStage = "prepare_send";
  beforeSet = new Set(parseSidebar(await readSidebar()).map(row => row.convId));
  // Element indices belong to the most recent snapshot.
  md = await readTop();
  textarea = taskInput(md);
} catch (err) {
  return preSendError(dispatchStage, err);
}
if (!newChat(md)) return {ok:false, submitted:false, code:"selection-drifted", stage:"prepare_send"};
if (!textarea) return {...checkComposer(md, "new"), ok:false, submitted:false, stage:"prepare_send"};
const sent = await send(textarea, ${JSON.stringify(text)}, ${JSON.stringify(markers)});
if (!sent.ok) return sent;

const sentAt = Date.now();
const observedNewIds = new Set();
const foreignIds = new Set();
let started = false;
let picked = null;
try {
  await poll(async () => {
    const top = await readTop();
    started ||= stopControl.test(top);
    if (!started && Date.now() - sentAt < 1000) return false;
    const rows = parseSidebar(await readSidebar());
    for (const row of rows) {
      if (!beforeSet.has(row.convId)) observedNewIds.add(row.convId);
    }
    picked = pickNewConversation(rows, beforeSet, tag, started && observedNewIds.size === 1, foreignIds);
    for (const id of foreignIds) observedNewIds.delete(id);
    return picked;
  }, 7000);
} catch (err) {
  return {...sent, started, beforeIds: [...beforeSet], observedNewIds: [...observedNewIds], foreignIds: [...foreignIds],
    actualModelLabel: activeModelLabel, identityPending: true, identityError: String(err)};
}
return {...sent, started: started || !!picked, convId: picked?.convId || "", title: picked?.title || "",
  beforeIds: [...beforeSet], observedNewIds: [...observedNewIds], foreignIds: [...foreignIds], actualModelLabel: activeModelLabel, identityPending: !picked};
`;
}

export function buildNewTaskScript({ shortTag, modelLabel, text }) {
  return String.raw`
${SCRIPT_STATE}
${newTaskDefs({ shortTag, modelLabel })}
${NEW_TASK_PREP}
${newTaskSend(text)}
`;
}

export function buildTextReplyScript({ convId, taskRoot, shortTag, text, vision, skipFocus, expectedTitle }) {
  return String.raw`
${SCRIPT_STATE}
${SCRIPT_CONVERSATION}
${buildFocusPreamble({ convId, taskRoot, shortTag, skipFocus, expectedTitle, focusTimeoutMs: 6000, driftLabel: 'reply', varName: 'md', preSend: true })}
if (stopControl.test(md)) return {ok: false, code: "conversation-busy", phase: "before-send", submitted: false, error: "Conversation is still running"};
${vision ? SCRIPT_ATTACH + vision : ''}
const textarea = replyInput(md);
if (!textarea) return checkComposer(md, "reply");
return send(textarea, ${JSON.stringify(text)});
`;
}

export function buildInspectScript({ convId, taskRoot, shortTag, wantTailTree, skipFocus, expectedTitle }) {
  return String.raw`
${SCRIPT_STATE}
${SCRIPT_CONVERSATION}
${buildFocusPreamble({ convId, taskRoot, shortTag, skipFocus, expectedTitle, focusTimeoutMs: 0, driftLabel: 'inspect', varName: 'top' })}
const liveApproval = text => text.split("\n").some(line => ${APPROVAL_CONTROL}.test(line) && !${INACTIVE_LINE}.test(line));
let md = top;
// History requests / approval containers in the shallow tree do not prove a live control: look deeper.
if (!liveApproval(top)) {
  // Dialogs may be deeper than the composer and window title.
  md += "\n" + await readTree({max_elements: 220});
}
if (${JSON.stringify(Boolean(wantTailTree))} && !liveApproval(md)) {
  const retryButton = ${RETRY_BUTTON};
  for (const label of ${JSON.stringify(RETRY_LABELS)}) {
    if (retryButton.test(md)) break;
    md += "\n" + await readTree({query: label, max_elements: 10});
  }
}
return {ok: true, md};
`;
}

export function buildStopScript({ convId, taskRoot, shortTag, skipFocus, expectedTitle }) {
  return String.raw`
${SCRIPT_STATE}
${SCRIPT_CONVERSATION}
${buildFocusPreamble({ convId, taskRoot, shortTag, skipFocus, expectedTitle, focusTimeoutMs: 0, driftLabel: 'stop', varName: 'md' })}
const inactiveLine = ${INACTIVE_LINE};
const findActiveStop = tree => String(tree || "").split("\n").find(line => stopControl.test(line) && !inactiveLine.test(line));
const hasActiveStop = tree => Boolean(findActiveStop(tree));
const convId = ${JSON.stringify(convId)};
const titleBefore = topTitle(md);
if (!hasActiveStop(md)) {
  return replyInput(md)
    ? {ok: true, stopped: true, alreadyStopped: true}
    : {ok: false, error: "Could not verify idle conversation"};
}
// Secondary identity & button verification right before clicking Stop.
if (taskRoot && taskTag) {
  if (!await activeTask()) {
    return {ok: false, code: "selection-drifted", error: "Task identity could not be confirmed before clicking Stop"};
  }
  md = await readTop();
  if (connectorPage(md)) return connectorError;
  if ((titleBefore && topTitle(md) !== titleBefore) || (hasAnySelectedAttr(md) && !isSelected(md, convId))) {
    return {ok: false, code: "selection-drifted", error: "Active conversation changed before clicking Stop"};
  }
  if (!hasActiveStop(md)) {
    return replyInput(md)
      ? {ok: true, stopped: true, alreadyStopped: true}
      : {ok: false, error: "Could not verify idle conversation"};
  }
}
const stopLine = findActiveStop(md);
const stop = stopLine?.match(/\[(\d+)\]/);
if (!stop) return {ok: false, error: "Stop button is unavailable"};
await click(Number(stop[1]));
const title = topTitle(md);
const stopped = await poll(async () => {
  const top = await readTop();
  if (hasActiveStop(top) || !replyInput(top)) return null;
  if (isSelected(top, convId)) return {ok: true, stopped: true, clickedStop: true};
  if (!title || topTitle(top) !== title) return null;
  const sidebar = await readSidebar();
  const rows = parseSidebar(sidebar).filter(row => row.title === title);
  if (isSelected(sidebar, convId) || (rows.length === 1 && rows[0].convId === convId)) {
    return {ok: true, stopped: true, clickedStop: true};
  }
  if (rows.length > 1 && !hasAnySelectedAttr(sidebar)) {
    if (taskRoot && taskTag && await activeTask()) {
      const fresh = await readTop();
      if (!hasActiveStop(fresh) && replyInput(fresh) && topTitle(fresh) === title
          && (!hasAnySelectedAttr(fresh) || isSelected(fresh, convId))) {
        return {ok: true, stopped: true, clickedStop: true};
      }
      return null;
    }
    return {ok: false, code: "stop-selection-unconfirmed", clickedStop: true, title};
  }
  return null;
}, 4000);
return stopped || {ok: false, clickedStop: true, error: "Stop clicked but idle state was not confirmed"};
`;
}
