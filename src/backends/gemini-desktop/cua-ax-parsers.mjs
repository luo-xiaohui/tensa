import { STAGE_THUMBNAIL_MAX_EDGE } from './window-state.mjs';
import {
  SHARED_QUOTA_RESET_HINT_RE,
  SHARED_QUOTA_STRONG_RE,
  SHARED_QUOTA_WEAK_RE
} from '../../core/quota-guard.mjs';

export const NEW_CHAT_TITLES = Object.freeze(['new chat', '新建对话', '新对话']);
export function isNewChatTitle(title) {
  return NEW_CHAT_TITLES.includes(String(title || '').trim().toLowerCase());
}

// Serialized into CUA. Only accept a single, known empty input (ignoring unrelated history AXTextAreas).
export function resolveComposer(md, mode = 'reply', state = null, readValue = composerValue, writtenText = null) {
  const fail = (code, error) => ({ ok: false, code, error, match: null });
  if (!md?.trim() || state?.truncated || state?.degraded_reason ||
      state?.structuredContent?.truncated || state?.structuredContent?.degraded_reason) {
    return fail('tree-incomplete', '辅助功能树不完整。');
  }
  const replyRe = /^\s*(?:-\s*)?\[(\d+)\]\s+AXTextArea(?:\s*=\s*"(?:[^"\\]|\\.)*")?\s+\((?:What[’']s next\?|Assign a task|Describe a task|Ask Gemini|Reply|接下来(?:做什么|要做什么)[?？]?|分配任务|描述任务|输入任务|描述一项任务|问问 Gemini|询问 Gemini|向 Gemini 提问|回复|输入回复|输入消息|发送消息)(?:\.\.\.|…)?(?=[,，)])/;
  const newRe = /^\s*(?:-\s*)?\[(\d+)\]\s+AXTextArea(?:\s*=\s*"(?:[^"\\]|\\.)*")?\s+\((?:Assign a task|Describe a task|分配任务|描述任务|输入任务|描述一项任务)(?:\.\.\.|…)?(?=[,，)])/;
  const rows = md.split('\n').filter(line => /^\s*(?:-\s*)?(?:\[\d+\]\s+)?AXTextArea\b/.test(line));
  if (!rows.length) return fail('composer-not-mounted', '输入框尚未加载。');
  const known = rows.map(line => ({ line, match: replyRe.exec(line) })).filter(entry => entry.match);
  if (known.length > 1) return fail('composer-ambiguous', '检测到多个输入框，已停止发送。');
  if (!known.length) {
    return rows.length > 1
      ? fail('composer-ambiguous', '检测到多个输入框，已停止发送。')
      : fail('composer-draft-or-unknown', '输入框有草稿或无法识别，已保留原内容。');
  }
  const { line, match: reply } = known[0];
  const rawInline = (/\bvalue\s*[=:]\s*"((?:[^"\\]|\\.)*)"/.exec(line)
    || /^\s*(?:-\s*)?\[\d+\]\s+AXTextArea\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(line))?.[1] ?? null;
  let inlineVal = rawInline;
  if (rawInline !== null) {
    try { inlineVal = JSON.parse('"' + rawInline + '"'); } catch { inlineVal = rawInline; }
  }
  const value = state ? readValue(state, Number(reply[1])) : inlineVal;
  const tidy = v => String(v).replace(/[\u200b\ufeff]/g, '').replace(/\r\n?/g, '\n').trim();
  const hasDraft = typeof value === 'string' && value.replace(/[\s\u200b\ufeff]/g, '').length > 0;
  if (writtenText !== null) {
    if (typeof value === 'string' && tidy(value) !== tidy(writtenText)) {
      return fail('composer-text-changed', '发送前输入框文字已变化，已停止发送。');
    }
  } else {
    if (hasDraft) return fail('composer-draft-present', '输入框中有草稿，已保留。');
    if (value == null && (state?.elements || state?.structuredContent?.elements || /\bvalue\s*[:=]/.test(line))) {
      return fail('composer-draft-or-unknown', '无法确认输入框为空，未发送。');
    }
  }
  const match = mode === 'new' ? newRe.exec(line) : reply;
  return match ? { ok: true, match } : fail('composer-wrong-mode', '输入框尚未切换到任务模式。');
}

export const NON_MAIN_TITLES = new Set([
  'Usage limits',
  'Settings',
  'Preferences',
  '用量限制',
  '使用限制',
  '设置',
  '偏好设置'
]);

const MAIN_SHELL_BUTTON = /^\s*(?:-\s*)?\[\d+\]\s+AXButton\b(?!.*id=sidebar\.)\s+\((?:New chat|新建对话|新对话)\)(?:\s|$|\[)/m;
const MAIN_SHELL_SIDEBAR_TOGGLE = /^\s*(?:-\s*)?(?:\[\d+\]\s+)?AX\w+\b[^\n]*\bid=sidebar_toggle\b/m;
const MAIN_SHELL_WINDOW = /^\s*(?:-\s*)?(?:\[\d+\]\s+)?AXWindow\s+"Gemini —/m;
export const MAIN_INPUT_CONTROL = /^\s*(?:-\s*)?(?:\[\d+\]\s+)?(?:AXTextArea\s+\(|AX\w+\b[^\n]*\b(?:id=chat-input-mode-assign|id=tab_stop_model_selector)\b)/m;
const AUTH_BUTTON = /^\s*(?:-\s*)?\[\d+\]\s+AXButton\b(?!.*id=sidebar\.)\s+\((?:Sign in|Sign in with Google|登录|使用 Google 账[号户]登录)\)(?:\s|$|\[)/im;
const AUTH_HEADING = /^\s*(?:-\s*)?(?:\[\d+\]\s+)?AX(?:Heading|StaticText|Window)\s+(?:\((?:Sign in with Google|Choose an account|使用 Google 账[号户]登录|登录[你您]的 Google 账[号户]|选择账[号户])\)|"(?:Sign in with Google|Choose an account|使用 Google 账[号户]登录|登录[你您]的 Google 账[号户]|选择账[号户])")(?:\s|$|\[)/im;

export function isMainWindowReady(treeMarkdown) {
  const md = String(treeMarkdown || '');
  const hasMainShell = (
    MAIN_SHELL_BUTTON.test(md)
    || MAIN_SHELL_SIDEBAR_TOGGLE.test(md)
    || MAIN_SHELL_WINDOW.test(md)
  );
  if (!hasMainShell) return false;
  return MAIN_INPUT_CONTROL.test(md);
}

// Stage Manager shrinks the real main window into an untitled thumbnail (e.g. 93×120).
// Such windows are only accepted after a strict, read-only check of the complete main UI.
const STRICT_MAIN_WINDOW_TITLE = /^\s*(?:-\s*)?(?:\[\d+\]\s+)?AXWindow\s+"Gemini — ([^"\n]+)"/m;
const STRICT_COMPOSER_INPUT = /^\s*(?:-\s*)?\[\d+\]\s+(?:AXTextArea\s+\((?:What[’']s next\?|Assign a task|Describe a task|Ask Gemini|Reply|接下来(?:做什么|要做什么)[?？]?|分配任务|描述任务|输入任务|描述一项任务|问问 Gemini|询问 Gemini|向 Gemini 提问|回复|输入回复|输入消息|发送消息)(?:\.\.\.|…)?(?=[,，)])|AX\w+\b[^\n]*\bid=(?:chat-input-mode-assign|tab_stop_model_selector)\b)/m;
export const CONNECTOR_DETAIL_MARKER = /^\s*(?:-\s*)?(?:\[\d+\]\s+)?AX\w+\b[^\n]*\bid=(?:CustomizeAppDetails\.[\w.-]+|tab_stop_back_header_Connectors)(?=[\s\]]|$)/m;

export function isStageThumbnailWindow(win) {
  const width = win?.bounds?.width || 0;
  const height = win?.bounds?.height || 0;
  return width > 0 && height > 0
    && width <= STAGE_THUMBNAIL_MAX_EDGE && height <= STAGE_THUMBNAIL_MAX_EDGE
    && !String(win?.title || '').trim();
}

/** Complete main UI only: titled main AXWindow, sidebar toggle, New chat and the chat composer. */
export function isStrictMainWindow(treeMarkdown) {
  const md = String(treeMarkdown || '');
  const title = STRICT_MAIN_WINDOW_TITLE.exec(md)?.[1]?.trim();
  // A cold launch may expose the initial task composer before mounting the sidebar.
  if (isNewChatTitle(title) &&
      /^\s*(?:-\s*)?(?:\[\d+\]\s+)?AXTextArea \((?:Assign a task|分配任务)\)/m.test(md)) return true;
  if ((!title && !/^\s*(?:-\s*)?(?:\[\d+\]\s+)?AXWindow "Gemini"(?:\s|$)/m.test(md)) || NON_MAIN_TITLES.has(title)) return false;
  return MAIN_SHELL_SIDEBAR_TOGGLE.test(md)
    && MAIN_SHELL_BUTTON.test(md)
    && STRICT_COMPOSER_INPUT.test(md);
}

/** Main shell parked on a connector details page: no composer, so nothing can be typed or sent. */
export function detectConnectorDetailsPage(treeMarkdown) {
  const md = String(treeMarkdown || '');
  if (!md || MAIN_INPUT_CONTROL.test(md)) return false;
  const hasShell = MAIN_SHELL_BUTTON.test(md) || MAIN_SHELL_SIDEBAR_TOGGLE.test(md) || MAIN_SHELL_WINDOW.test(md);
  return hasShell && CONNECTOR_DETAIL_MARKER.test(md);
}

export function notOnChatPageError() {
  return Object.assign(
    new Error('Gemini 正在显示连接器详情页，任务尚未发送。请返回聊天后重试。'),
    { code: 'gemini-not-on-chat-page', recoverable: true }
  );
}

export function detectAuthScreen(treeMarkdown) {
  const md = String(treeMarkdown || '');
  if (!md || isMainWindowReady(md) || MAIN_INPUT_CONTROL.test(md)) return false;
  return AUTH_BUTTON.test(md) || AUTH_HEADING.test(md);
}

export function parseSidebar(treeMarkdown) {
  const statusMap = {
    'Needs attention': 'Needs attention',
    '需要注意': 'Needs attention',
    '需要处理': 'Needs attention',
    '需要关注': 'Needs attention',
    'In progress': 'In progress',
    '进行中': 'In progress',
    '运行中': 'In progress',
    'Ready': 'Ready',
    '就绪': 'Ready',
    '已完成': 'Ready'
  };
  const suffixRe = /(?:,\s*|，\s*)(Needs attention|需要注意|需要处理|需要关注|In progress|进行中|运行中|Ready|就绪|已完成)$/;
  const md = String(treeMarkdown || '');
  const byId = [];
  const convRe = /^\s*-\s*\[(\d+)\]\s+AXButton\s+\((.+)\)\s+\[[^\]]*\bid=sidebar\.conversation\.([^\s,\]]+)/;
  for (const line of md.split('\n')) {
    const m = convRe.exec(line);
    if (!m) continue;
    const index = Number(m[1]);
    const rawLabel = m[2];
    const convId = m[3];
    let title = rawLabel;
    let status = '';
    const sm = suffixRe.exec(rawLabel);
    if (sm) {
      title = rawLabel.slice(0, sm.index).trim();
      status = statusMap[sm[1]] || '';
    }
    byId.push({ index, convId, title, status });
  }
  return byId;
}

export function pickNewConversation(rows, beforeIds, tag, started, foreign = new Set()) {
  // Keep the exclusion across polls even when Gemini later replaces the tagged title.
  const idCounts = new Map();
  for (const row of rows) {
    if (row.convId) idCounts.set(row.convId, (idCounts.get(row.convId) || 0) + 1);
    for (const [, id] of String(row.title || '').matchAll(/\[GD:([^\]]+)\]/g)) {
      if (id !== tag && !id.startsWith(tag + ':')) foreign.add(row.convId);
    }
  }
  // Preserve duplicate sidebar row evidence instead of silently collapsing duplicates via Map.
  const candidates = rows.filter(row => row.convId && !beforeIds.has(row.convId) && !foreign.has(row.convId));
  const tagHits = tag
    ? candidates.filter(row => {
        const title = String(row.title || '');
        if (/\[GD:[^\]]*$/.test(title)) return false;
        if (!title.includes(`[GD:${tag}]`)) return false;
        for (const [, id] of title.matchAll(/\[GD:([^\]]*)\]/g)) {
          if (id !== tag) return false;
        }
        return true;
      })
    : [];
  if (tagHits.length === 1 && idCounts.get(tagHits[0].convId) === 1) return tagHits[0];
  if (tagHits.length === 0 && candidates.length === 1 && started && idCounts.get(candidates[0].convId) === 1) {
    if (!/\[GD:/.test(String(candidates[0].title || ''))) return candidates[0];
  }
  return null;
}

const sessionPrefixOf = tag => String(tag || '').trim().split(/[-:]/)[0];

/** A selected row alone cannot prove that this exact message appeared in the pane. */
export function verifyPaneSubmission(snap, rows, { exactTag, sessionTag = '', expectedConvId = '', foreign = new Set() } = {}) {
  if (typeof exactTag !== 'string' || !exactTag.trim() || !snap || snap.ok === false ||
      snap.complete !== true || snap.newChat === true || snap.selectionState !== 'selected') return null;
  const convId = String(snap.selectedConvId || '');
  if (!convId || foreign.has(convId) || (expectedConvId && convId !== expectedConvId)) return null;
  const matched = rows.filter(row => row.convId === convId);
  if (matched.length !== 1) return null;
  const rowTitle = String(matched[0].title || '').trim();
  if (!rowTitle) return null;

  const headings = [];
  let winTitle = '';
  for (const line of String(snap.md || '').split('\n')) {
    if (/\bid=sidebar\./.test(line)) continue;
    const node = /^\s*(?:-\s*)?(?:\[\d+\]\s+)?AX(Window|Heading)\s+(?:\((.*)\)|"(.*)")(?:\s+\[[^\]]*\])?\s*$/.exec(line);
    if (!node) continue;
    const label = (node[2] ?? node[3]).trim();
    if (node[1] === 'Heading') headings.push(label);
    else winTitle = stripGeminiWindowPrefix(label);
  }
  if (winTitle !== rowTitle) return null;

  const ownPrefix = sessionPrefixOf(sessionTag || exactTag);
  for (const text of [...headings, rowTitle, winTitle]) {
    for (const [, found] of text.matchAll(/\[GD:([^\]]*)\]/g)) {
      if (expectedConvId ? sessionPrefixOf(found) !== ownPrefix : found !== exactTag) {
        foreign.add(convId);
        return null;
      }
    }
  }
  if (headings.some(text => /\[GD:[^\]]*$/.test(text))) return null;
  const escaped = exactTag.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&');
  const leading = new RegExp('^\\[GD:' + escaped + '\\](?:\\s|$)');
  return headings.some(text => leading.test(text)) ? { convId, title: rowTitle, source: 'ax-heading' } : null;
}

/**
 * Fallback when Gemini Desktop reuses a previously rolled-back empty conversation ID that was
 * already present in `beforeIds`. Binds ONLY when the snapshot is complete, the window title
 * matches the unique selected sidebar row title, a non-sidebar AXHeading starts with this turn's
 * complete closed `[GD:<tag>]` (or `[GD:<tag>:T<n>]`) marker, and no foreign/malformed tag exists.
 */
export function pickTaggedSelectedConversation(snap, rows, tag, foreign = new Set()) {
  if (!tag || !snap || snap.ok === false || snap.complete !== true || snap.newChat !== false) return null;
  const convId = String(snap.selectedConvId || '');
  if (!convId || snap.selectionState !== 'selected' || foreign.has(convId)) return null;
  const matched = rows.filter(row => row.convId === convId);
  if (matched.length !== 1) return null;
  const rowTitle = String(matched[0].title || '').trim();
  if (!rowTitle) return null;
  const md = String(snap.md || '');
  const winLine = md.split('\n').find(line => /^\s*(?:-\s*)?\[\d+\]\s+AXWindow\s+\(/.test(line));
  const winMatch = winLine ? /^\s*(?:-\s*)?\[\d+\]\s+AXWindow\s+\((.+)\)(?:\s+\[[^\]]*\])?$/.exec(winLine) : null;
  const winTitle = winMatch ? stripGeminiWindowPrefix(winMatch[1]) : '';
  if (!winTitle || winTitle !== rowTitle) return null;

  const escapedTag = String(tag).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ownLeadingRe = new RegExp(`^\\[GD:${escapedTag}(?::T\\d+)?\\](?:\\s|$)`);
  const headings = [];
  for (const line of md.split('\n')) {
    if (/\bid=sidebar\./.test(line)) continue;
    const hm = /^\s*(?:-\s*)?\[\d+\]\s+AXHeading\s+\((.+)\)(?:\s+\[[^\]]*\])?$/.exec(line);
    if (hm) headings.push(hm[1].trim());
  }
  for (const [, found] of `${rowTitle}\n${winTitle}`.matchAll(/\[GD:([^\]]+)\]/g)) {
    if (found !== tag && !new RegExp(`^${escapedTag}:T\\d+$`).test(found)) {
      foreign.add(convId);
      return null;
    }
  }
  if (!headings.some(text => ownLeadingRe.test(text))) return null;
  for (const text of headings) {
    if (/\[GD:[^\]]*$/.test(text)) return null;
    for (const [, found] of text.matchAll(/\[GD:([^\]]+)\]/g)) {
      if (found !== tag && !new RegExp(`^${escapedTag}:T\\d+$`).test(found)) {
        foreign.add(convId);
        return null;
      }
    }
  }
  return matched[0];
}

/** True when the live pane already renders a leading `[GD:<tag>]` non-sidebar AXHeading (even if title is still settling). */
function paneShowsOwnLeadingMarker(snap, tag) {
  if (!tag || !snap || snap.ok === false) return false;
  const escapedTag = String(tag).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ownLeadingRe = new RegExp(`^\\[GD:${escapedTag}(?::T\\d+)?\\](?:\\s|$)`);
  for (const line of String(snap.md || '').split('\n')) {
    if (/\bid=sidebar\./.test(line)) continue;
    const hm = /^\s*(?:-\s*)?\[\d+\]\s+AXHeading\s+\((.+)\)(?:\s+\[[^\]]*\])?$/.exec(line);
    if (hm && ownLeadingRe.test(hm[1].trim())) return true;
  }
  return false;
}

/**
 * Resolves a newly dispatched conversation with exact tag precedence:
 * 1) Collect foreign IDs & check exact sidebar-tag match (no untagged fallback yet).
 * 2) Check exact live selected-pane heading match (handles reused empty convId from beforeIds).
 * 3) Reject conflicting exact identities; if the pane already shows our leading marker while
 *    settling (e.g. stale window title), suppress untagged fallback instead of binding an unrelated row.
 * 4) Permit untagged single-new-row fallback only when no exact match or settling pane marker exists.
 */
export function resolveNewConversation(snap, rows, beforeIds, tag, started, foreign = new Set()) {
  const sidebarTagHit = pickNewConversation(rows, beforeIds, tag, false, foreign);
  const paneTagHit = pickTaggedSelectedConversation(snap, rows, tag, foreign);
  if (sidebarTagHit && paneTagHit && sidebarTagHit.convId !== paneTagHit.convId) return null;
  if (sidebarTagHit) return sidebarTagHit;
  if (paneTagHit) return paneTagHit;
  if (paneShowsOwnLeadingMarker(snap, tag)) return null;
  return pickNewConversation(rows, beforeIds, tag, started, foreign);
}

const APPROVAL_REQUEST = /Allow Gemini to run (.+?) on your machine[?？]|(?:是否)?允许\s*Gemini\s*(?:在(?:你[的这台]*|此|本)(?:设备|机器|电脑|计算机)上)?\s*(?:运行|执行)\s*(.+?)[?？]/gi;
// One real approval button per line: role must be the line's own AXButton (not quoted prose), never a
// sidebar row, and either an allow label or an allow/approve id. Deny / containers never match.
export const APPROVAL_CONTROL = /^\s*(?:-\s*)?\[(\d+)\]\s+AXButton\b(?![^\n]*\bid=sidebar\.)(?:\s+\((?:Allow(?: once| this time)?|允许(?:一次|本次)?|仅允许一次|Approve|批准|同意|(Always allow|始终允许))(?=[,)])|[^\n]*\bid=(?:(?:tool[_-]?(?:approval|permission)|approval|permission|consent)[._-])?(?:(always[_-]allow|allow[_-]always)|allow|approve)(?:[_-](?:once|button))?(?=[,\s\]]|$))/i;
export const STOP_CONTROL = /^\s*(?:-\s*)?\[\d+\]\s+AXButton\b(?!.*id=sidebar\.)(?:[^\n]*\bid=stop_button\b|\s+\((?:Stop|Stop response|Stop generating|停止|停止回应|停止回复|停止回答|停止生成|停止响应)\)(?:\s|$|\[))/im;
export const RETRY_LABELS = Object.freeze(['Try again', 'Retry', '重试', '再试一次', '重新尝试']);
export const RETRY_BUTTON = /^\s*(?:-\s*)?\[(\d+)\]\s+AXButton\b(?!.*id=sidebar\.)\s+\((?:Try again|Retry|重试|再试一次|重新尝试)\)(?:\s|$|\[)/im;

const CONNECTOR_REQUEST = /(?:允许\s*Gemini\s*使用|Allow Gemini to use|Let Gemini use)\s*[“"'‘]?([\w .-]{1,100}?)[”"'’]?\s*(?:吗)?[?？]/gi;
export const INACTIVE_LINE = /(?:\bdisabled\b|\benabled\s*[=:]\s*(?:false|0)|已停用|不可用)/i;

/** Gemini's own "connect folder" dialog, told apart from every other approval. `name` may be unknown in other languages. */
export function parseFolderDialog(treeMarkdown) {
  const lines = String(treeMarkdown || '').split('\n');
  // The line's own control must be the button. Quoted text and sidebar rows never count.
  const live = id => lines.some(line => new RegExp(`^\\s*(?:-\\s*)?\\[\\d+\\]\\s+AXButton\\b(?!.*\\bid=sidebar\\.).*\\bid=${id}(?=[,\\s\\]]|$)`).test(line)
    && !INACTIVE_LINE.test(line));
  if (!live('tab_stop_Allow') || !live('tab_stop_Cancel')) return null;
  const names = lines.flatMap(line => [...line.matchAll(/(?:see and control|allow access to)\s+[“"\u2068]([^”"\u2069]+)[”"\u2069]/gi)].map(match => match[1]));
  return { name: names.at(-1) ?? '' };
}

/**
 * Gemini backs folders up before it changes something in them. Without a backup it stops and offers Stop and Continue.
 * Returns the folder it names, '' when it names none, or null when no such question is open.
 */
export function parseBackupQuestion(treeMarkdown) {
  const lines = String(treeMarkdown || '').split('\n');
  const live = names => lines.some(line => new RegExp(`^\\s*(?:-\\s*)?\\[\\d+\\]\\s+AXButton\\b(?!.*\\bid=sidebar\\.).*\\bid=tab_stop_(?:${names})(?=[,\\s\\]]|$)`).test(line)
    && !INACTIVE_LINE.test(line));
  if (!live('Stop|停止') || !live('Continue|继续')) return null;
  const about = lines.filter(line => /\bAX(?:StaticText|Heading|Group)\b/.test(line) && /back(?:ed)?[ -]?up|备份/i.test(line));
  if (!about.length) return null;
  return about.map(line => /[“"\u2068]([^”"\u2069“]{1,100})[”"\u2069] (?:is over|超)/.exec(line)?.[1]).find(Boolean) ?? '';
}

export function parseConversationState(treeMarkdown) {
  const md = String(treeMarkdown || '');
  const lines = md.split('\n');
  // Gemini leaves completed / denied approval cards (text, disabled buttons) in the transcript.
  // Request text alone is history: an approval is pending only with an enabled approval control,
  // and its label is the nearest request text at or above that control. Never a click target here.
  // A pending card is anchored on its last live allow control; its request/path are searched backwards
  // only until the nearest request or a disabled control (an older card), so history never leaks in.
  // "Always allow" counts as pending but is never returned as a click target.
  const ctl = lines.map(line => {
    const m = line.match(APPROVAL_CONTROL);
    return m && { index: Number(m[1]), live: !INACTIVE_LINE.test(line), persistent: Boolean(m[2] || m[3]) };
  });
  const lastActive = ctl.findLastIndex(c => c?.live);
  let action = null;
  let path = null;
  let allowButton = null;
  for (let i = lastActive; i >= 0; i--) {
    if (ctl[i] && !ctl[i].live) break;
    if (ctl[i] && !ctl[i].persistent && allowButton === null) allowButton = ctl[i].index;
    path ??= lines[i].match(/(?:Path|路径)[:：]\s*(\/[^"\n]+?)["）)]?\s*$/)?.[1].trim() ?? null;
    const req = [...lines[i].matchAll(APPROVAL_REQUEST)].map(m => m[1] || m[2])
      .concat([...lines[i].matchAll(CONNECTOR_REQUEST)].map(m => m[1]));
    if (req.length) { action = req.at(-1).trim(); break; }
  }
  const backup = lastActive >= 0 ? null : parseBackupQuestion(md);
  if (backup !== null) action = `备份不了${backup ? `“${backup}”` : '连接的文件夹'}，请选“继续”或“停止”`;
  const popupCount = lastActive >= 0 || backup !== null ? 1 : 0;
  // Ignore disabled transcript controls, without relaxing the send-time busy guard.
  const activeLines = lines.filter(line => !INACTIVE_LINE.test(line)).join('\n');
  const hasStop = STOP_CONTROL.test(activeLines);
  const tryAgainBtn = !hasStop && activeLines.match(RETRY_BUTTON);

  // Only extract visible text. Never copy roles, element indexes or AX attributes to cards.
  const hasAlert = lines.some(line => !/\bid=sidebar\./.test(line) && /\bAXAlert\b/.test(line));
  const content = lines.flatMap(line => {
    if (/\bid=sidebar\./.test(line)) return [];
    const label = /^\s*(?:-\s*)?(?:\[\d+\]\s+)?AX(StaticText|Heading|Alert)\s+(?:\((.*)\)|"(.+?)")(?:\s|$)/.exec(line);
    const text = (label ? label[2] || label[3] || '' : line).trim();
    return text && !/\bAX[A-Z]\w*\b|\[\d+\]|\bid=/.test(text) ? [{ text, role: label?.[1] }] : [];
  }).slice(-25);
  const contentLines = content.map(item => item.text);
  const tailText = contentLines.join('\n').slice(-900);
  const STEP_LIMIT_LINE_RE = /回复[“"']?继续[”"']?|reply\s+["']?continue["']?|reached the step limit|已达到步数上限/i;
  const isQuotaItem = item => {
    const text = item.text;
    if (STEP_LIMIT_LINE_RE.test(text)) return false;
    if (SHARED_QUOTA_STRONG_RE.test(text)) return true;
    if (SHARED_QUOTA_WEAK_RE.test(text)) {
      return text.length <= 160
        && (Boolean(tryAgainBtn) || item.role === 'Alert' || hasAlert || SHARED_QUOTA_RESET_HINT_RE.test(text));
    }
    return false;
  };
  const quotaItem = content.findLast(isQuotaItem);
  const quotaLine = quotaItem?.text || '';
  const quotaExceeded = !hasStop && Boolean(quotaLine);
  const ZH_STRONG_UI_ERROR_RE = /^[\s，,。！!：:·\-]*(?:抱歉[，,：:\s]*)?(?:出现问题|出了点问题|发生(?:未知)?错误|出错了|无法完成(?:此|该)?请求|生成失败|请求失败|响应失败)(?:[，,：:\s]*(?:请稍后再试|请稍后重试|请重试|请刷新后重试|稍后再试|稍后重试))?[\s。！!.…]*$/;
  const ZH_WEAK_EXEC_FAILED_RE = /^[\s，,。！!：:·\-]*(?:任务|操作|命令|请求)?执行失败[\s。！!.]*$/;
  const CODE_OR_PATH_NOISE_RE = /\/[\w.-]+\/|[A-Za-z]:\\|exit\s*code|退出码|\bcode\s*[=:]\s*\d|`|\$\s|\b(?:npm|node|git|python|bash|sh|zsh)\b/i;
  const isUiErrorStaticText = item => {
    if (item.role !== 'StaticText') return false;
    if (/Something went wrong/i.test(item.text)) return true;
    if (item.text.length > 120) return false;
    if (ZH_STRONG_UI_ERROR_RE.test(item.text)) return true;
    if (ZH_WEAK_EXEC_FAILED_RE.test(item.text) && !CODE_OR_PATH_NOISE_RE.test(item.text)) return true;
    return false;
  };
  const failed = !hasStop && !quotaExceeded && (Boolean(tryAgainBtn)
    || content.slice(-5).some(isUiErrorStaticText));
  const questionAt = contentLines.findLastIndex(line =>
    /请确认以下|请先确认|请告知你的选择|which option would you prefer|please confirm before i proceed/i.test(line));
  const question = contentLines[questionAt] || '';
  // Continuing answers for the user, so it takes a stated limit. "Reply 继续" alone can be a request to confirm.
  // The limit has to be the last word: a message of ours below it already answered it, and a question below it is the user's.
  const limitAt = contentLines.findLastIndex(line => /(?<!not )(?<!n['’]t )reached the step limit|已经?达到(?:了)?(?:单轮)?(?:步数|步骤数)上限/i.test(line));
  const stepLimitPaused = !hasStop && !failed && !quotaExceeded
    && limitAt > questionAt && !contentLines.slice(limitAt + 1).some(line => /\[GD:[^\]]+\]|[?？]\s*$|[?？].{0,20}(?:回复|reply)/i.test(line));
  const asksQuestion = !hasStop && !stepLimitPaused && !failed && !quotaExceeded && popupCount === 0 && Boolean(question);
  const errorKind = quotaExceeded ? 'quota-exceeded' : failed ? 'gemini-ui-error' : asksQuestion ? 'input-required' : null;
  const errorText = quotaExceeded ? quotaLine.slice(0, 300) : failed ? 'Gemini 未能完成本次回复，请在原对话中查看。'
    : asksQuestion ? question.slice(0, 300) : '';

  return {
    popupCount,
    action,
    path,
    allowButton,
    tryAgainButton: tryAgainBtn ? Number(tryAgainBtn[1]) : null,
    running: hasStop,
    failed,
    quotaExceeded,
    stepLimitPaused,
    asksQuestion,
    errorKind,
    errorText,
    tailSnippet: tailText.slice(-300)
  };
}

export function stripGeminiWindowPrefix(windowTitle) {
  return String(windowTitle || '').trim().replace(/^Gemini\s+[—-]\s+/, '').trim();
}

export function stripSidebarStatusSuffix(title) {
  const raw = String(title || '').trim();
  const suffixRe = /(?:,\s*|，\s*)(Needs attention|需要注意|需要处理|需要关注|In progress|进行中|运行中|Ready|就绪|已完成)$/;
  const sm = suffixRe.exec(raw);
  return sm ? raw.slice(0, sm.index).trim() : raw;
}

// ---------------------------------------------------------------------------------------------
// Native image attachments (composer paste). These helpers are injected verbatim into run_script,
// so each one must be self-contained (no references to module scope).
// ---------------------------------------------------------------------------------------------

/** Count composer chips only. App logos, status icons and arbitrary transcript images do not count. */
export function countAttachmentMarkers(treeMarkdown) {
  const chips = String(treeMarkdown || '').split('\n').filter(hasStrayAttachment);
  // While the pointer rests on a picture Gemini adds a button that removes it. That is not another picture.
  const removal = line => /AXButton\b[^\n]*?\((?:Remove|Delete|删除|移除)/i.test(line);
  const file = line => /\bhelp="([^"]+)"/.exec(line)?.[1] || '';
  const shown = chips.filter(line => !removal(line)).map(file);
  return chips.filter(line => {
    const at = removal(line) && file(line) ? shown.indexOf(file(line)) : -1;
    if (at >= 0) shown.splice(at, 1);
    return at < 0;
  }).length;
}

/** Stronger evidence of an attachment already sitting in the composer (ignores bare AXImage logos and static text). */
export function hasStrayAttachment(treeMarkdown) {
  return String(treeMarkdown || '').split('\n').some(line => !/\bid=sidebar\./.test(line) && (
    /^\s*(?:-\s*)?(?:\[\d+\]\s+)?AXButton\b.*(?:\.(?:png|jpe?g|webp|tiff?)\b|Pasted image|粘贴的图|粘贴图像)/i.test(line)
    || /^\s*(?:-\s*)?(?:\[\d+\]\s+)?AXButton\s+\((?:Preview attachment|预览附件)\)/i.test(line)
    || /^\s*(?:-\s*)?(?:\[\d+\]\s+)?AXButton\b[^\n]*?\((?:Remove|Delete|删除|移除)\s*(?:file|image|photo|attachment|文件|图片|图像|照片|附件)(?=[,，) :：])/i.test(line)
    || /^\s*(?:-\s*)?(?:\[\d+\]\s+)?AX(?:Button|Group|Image|Cell|Row|Link|MenuButton|PopUpButton)\b[^\n]*\bid=[^\s\]]*(?:attach(?:ment)?[_-]?(?:chip|item|preview|thumbnail|remove)|thumbnail|file[_-]?chip|image[_-]?preview|media[_-]?preview)/i.test(line)
  ));
}

/** Visible upload / attachment rejection text, or '' when none. */
export function detectAttachmentError(treeMarkdown) {
  for (const line of String(treeMarkdown || '').split('\n')) {
    if (/\bid=sidebar\./.test(line)) continue;
    const m = /(Upload failed|Failed to upload|Couldn[’']t upload|Could not upload|Unable to upload|File (?:type )?(?:is )?not supported|Unsupported file|File (?:is )?too large|Image (?:is )?too large|上传失败|无法上传|粘贴失败|附加失败|无法附加|无法粘贴|不支持(?:此|该|这种)?(?:文件|图片|图像|格式)|文件过大|图片过大)/i.exec(line);
    if (m) return m[1];
  }
  return '';
}

export function detectUploadBusy(treeMarkdown) {
  return String(treeMarkdown || '').split('\n').some(line => !/\bid=sidebar\./.test(line)
    && /\bAX(?:ProgressIndicator|BusyIndicator)\b|\b(?:Uploading|Processing (?:image|file))\b|正在上传|上传中|正在处理(?:图片|文件)/i.test(line));
}

/** True when macOS reports the app's Edit -> Paste menu item disabled in the background. */
export function isPasteMenuDisabled(treeMarkdown) {
  return String(treeMarkdown || '').split('\n').some(line =>
    /\bAXMenuItem\b/.test(line)
    && (/"(?:Paste|粘贴)"|\((?:Paste|粘贴)\)|\bid=paste:(?=[\s,\]]|$)/i.test(line))
    && /\benabled=false\b/i.test(line)
  );
}

/**
 * Current text of the composer row `index` from a get_window_state result (tree_format both or
 * elements). Returns null when the value cannot be determined (never guesses "empty").
 */
export function composerValue(state, index) {
  const els = Array.isArray(state?.elements) ? state.elements
    : Array.isArray(state?.structuredContent?.elements) ? state.structuredContent.elements : null;
  const md = String(state?.tree_markdown || '');
  const findMdRow = () => {
    for (const line of md.split('\n')) {
      const row = /^\s*(?:-\s*)?\[(\d+)\]\s+AXText(?:Area|Field)\b(.*)$/.exec(line);
      if (row && Number(row[1]) === Number(index)) return row[2];
    }
    return null;
  };
  const parseMdValue = rest => {
    if (rest == null) return null;
    const v = /\bvalue\s*[=:]\s*"((?:[^"\\]|\\.)*)"/.exec(rest)
      || /^\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(rest);
    if (!v) return null;
    try { return JSON.parse('"' + v[1] + '"'); } catch { return v[1]; }
  };
  if (els) {
    const el = els.find(e => Number(e?.element_index ?? e?.index) === Number(index));
    if (el) {
      if (!/textarea|textfield|text area|text field/i.test(String(el.role || el.role_description || ''))) return null;
      if (Object.prototype.hasOwnProperty.call(el, 'value')) {
        return typeof el.value === 'string' ? el.value : null;
      }
      // cua-driver 0.77+ omits the `value` property on live AXTextArea elements when empty.
      // Only treat omitted `value` as empty when the element carries real cua metadata (token/frame)
      // and the matching markdown row also shows no inline value.
      const rowRest = findMdRow();
      const mdVal = parseMdValue(rowRest);
      if (mdVal !== null) return mdVal;
      const hasLiveMetadata = typeof el.element_token === 'string' || (el.frame && typeof el.frame === 'object');
      const mdHasValueHint = rowRest != null && (/^\s*=/.test(rowRest) || /\bvalue\s*[:=]/.test(rowRest));
      if (hasLiveMetadata && !mdHasValueHint) return '';
      return null;
    }
  }
  return parseMdValue(findMdRow());
}

/** Rows present after but not before (indices stripped); bounded diagnostics for failures. */
export function diffTreeRows(before, after, limit = 10) {
  const norm = line => line.replace(/\[\d+\]\s*/g, '').replace(/\s+/g, ' ').trim();
  const counts = new Map();
  for (const line of String(before || '').split('\n')) {
    const k = norm(line);
    if (k) counts.set(k, (counts.get(k) || 0) + 1);
  }
  const added = [];
  for (const line of String(after || '').split('\n')) {
    const k = norm(line);
    if (!k || /id=sidebar\./.test(k)) continue;
    const n = counts.get(k) || 0;
    if (n > 0) counts.set(k, n - 1);
    else if (added.length < limit) added.push(k.slice(0, 160));
  }
  return added;
}

export function detectSpellCheckerDeadlock(sampleText) {
  const text = String(sampleText || '');
  if (!text.includes('NSSpellChecker')) return false;
  const threadBlocks = text.split(/(?=^\s*\d+\s+Thread_)/m);
  let mainThreadWaiting = false;
  let otherThreadInInitWait = false;
  for (const block of threadBlocks) {
    if (block.includes('com.apple.main-thread')) {
      if (block.includes('NSSpellChecker') && (block.includes('_dispatch_once_wait') || block.includes('__ulock_wait'))) {
        mainThreadWaiting = true;
      }
    } else if (block.includes('NSSpellChecker') && block.includes('waitUntilFinished')) {
      otherThreadInInitWait = true;
    }
  }
  return mainThreadWaiting && otherThreadInInitWait;
}

export function requiredVisionError({ requireVisionFolder, visionFolder, images }) {
  if (!requireVisionFolder) return null;
  if (typeof visionFolder !== 'string' || !visionFolder.trim()) {
    return 'Required vision folder is missing or blank; dispatch refused.';
  }
  if (Array.isArray(images) && images.length > 0) {
    return 'Required vision folder cannot be combined with inline image attachments; dispatch refused.';
  }
  return null;
}
