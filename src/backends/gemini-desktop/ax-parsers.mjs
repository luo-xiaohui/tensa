import {
  parseQuotaResetAt,
  SHARED_QUOTA_RESET_HINT_RE,
  SHARED_QUOTA_STRONG_RE,
  SHARED_QUOTA_WEAK_RE
} from '../../core/quota-guard.mjs';

export const NON_MAIN_TITLES = new Set([
  'Usage limits',
  'Settings',
  'Preferences',
  '用量限制',
  '使用限制',
  '设置',
  '偏好设置'
]);

// Usage limits lists the short window first. Its numbers and order survive localization.
// Its times are in the zone of the Gemini process, which can differ from ours.
export function parseGeminiUsageLimits(texts, now = Date.now(), sourceTimeZone) {
  const lines = texts.map(s => s.normalize('NFKC').trim()).filter(Boolean);
  const limits = {};
  const start = lines.findIndex(line => /^(current usage|当前用量|当前使用情况|目前用量)$/i.test(line));
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^(use AI credits|使用 AI 积分)/i.test(line)) break;
    const match = /(?:^|[^\d.,-])(\d{1,3}(?:[.,]\d+)?)\s*%/.exec(line);
    if (!match) continue;
    const usedPercent = Number(match[1].replace(',', '.'));
    if (usedPercent > 100) continue;
    const weekly = limits.primary || /weekly|每周|每週|周上限|週上限/i.test(lines[i - 1]);
    const resetsAt = parseQuotaResetAt(lines[i + 1], { nowMs: now, sourceTimeZone })?.resetAtMs;
    limits[weekly ? 'secondary' : 'primary'] = {
      usedPercent, windowDurationMins: weekly ? 7 * 1440 : 300, ...(resetsAt && { resetsAt })
    };
    if (weekly) break;
  }
  return limits.primary || limits.secondary ? limits : null;
}

export function notOnChatPageError() {
  return Object.assign(
    new Error('Gemini 正在显示连接器详情页，任务尚未发送。请返回聊天后重试。'),
    { code: 'gemini-not-on-chat-page', recoverable: true }
  );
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
  const convRe = /^\s*-\s*\[(\d+)\]\s+AXButton(?:\s+\(([\s\S]*)\))?\s+\[[^\]]*\bid=sidebar\.conversation\.([A-Za-z0-9_-]+)(?=[\s,\]])/;
  for (const line of md.split('\n')) {
    const m = convRe.exec(line);
    if (!m) continue;
    const index = Number(m[1]);
    const rawLabel = m[2] ?? '';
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
    const title = String(candidates[0].title || '').trim();
    if (title && !/\[GD:/.test(title)) return candidates[0];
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
export const RETRY_BUTTON = /^\s*(?:-\s*)?\[(\d+)\]\s+AXButton\b(?!.*id=sidebar\.)\s+\((?:Try again|Retry|重试|再试一次|重新尝试)\)(?:\s|$|\[)/im;

// Its own command tool asks for this. A task of ours never needs it, the brief says so.
const REMOTE_REQUEST = /^\s*(?:-\s*)?\[\d+\]\s+AX(?:StaticText|Heading)\s+[("](?:(?:Let|Allow) Gemini (?:to )?run (?:this task|.{1,40}?) on a remote computer(?: with network access)?|(?:是否)?(?:让|允许)\s*Gemini\s*在.{0,12}远程(?:电脑|计算机)上[^?？]*)[?？][)"](?:\s+\[.*\])?\s*$/i;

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
    if (/\bAXGroup\b.*\bid=tool_approval\.card\b/.test(lines[i])) break;
    const req = [...lines[i].matchAll(APPROVAL_REQUEST)].map(m => m[1] || m[2])
      .concat([...lines[i].matchAll(CONNECTOR_REQUEST)].map(m => m[1]));
    if (req.length) { action = req.at(-1).trim(); break; }
    if (REMOTE_REQUEST.test(lines[i])) { action = '改用远程电脑跑命令。这个任务用不到，建议拒绝'; break; }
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
