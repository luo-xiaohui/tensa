import {
  composerValue, countAttachmentMarkers, detectAttachmentError, detectUploadBusy,
  diffTreeRows, isPasteMenuDisabled
} from './cua-ax-parsers.mjs';

// Keep all window text local. Diagnostic codes contain only known control roles and words.
function describeMarkers(lines) {
  return lines.map(line => [
    line.match(/\bAX[A-Za-z]+\b/)?.[0] || "-",
    ...(line.match(/remove|file|delete|cancel|dismiss|clear|upload|attach|photo|image|paste|item|icon|chip|close|button|snapshot|preview|\.png|\.jpeg|\.jpg|tiff|media|send|copy|menu|删除|附件|文件|图片|粘贴|移除|清除|取消|图像|关闭/ig) || [])
  ].join(".")).join(",").slice(0,220);
}

export const SCRIPT_ATTACH = String.raw`
const countAttachmentMarkers = ${countAttachmentMarkers};
const detectAttachmentError = ${detectAttachmentError};
const detectUploadBusy = ${detectUploadBusy};
const isPasteMenuDisabled = ${isPasteMenuDisabled};
const composerValue = ${composerValue};
const diffTreeRows = ${diffTreeRows};
const describeMarkers = ${describeMarkers};
const isBlank = v => typeof v === "string" && v.replace(/[\s\u200b\ufeff]/g, "") === "";
const summarizePaste = res => {
  const norm = v => String(v || "").trim().toLowerCase();
  const rawRoute = norm(res?.route);
  const route = rawRoute === "accessibility" || rawRoute === "cg_event" || rawRoute === "menu" || rawRoute === "key"
    ? rawRoute
    : "unknown";
  const rawDelivery = norm(typeof res?.delivery === "string" ? res.delivery : res?.delivery?.mode);
  const delivery = rawDelivery === "foreground" ? "foreground"
    : (!rawDelivery || rawDelivery === "background" ? "background" : "unknown");
  const rawEffect = norm(res?.effect || res?.status);
  const refusalCode = norm(res?.refusal?.code || res?.code);
  const escalationMode = norm(res?.escalation?.recommended);
  const errText = String(res?.error || res?.refusal?.message || "");
  const failed = res === false || res?.ok === false || res?.isError === true || rawEffect === "refused" || Boolean(res?.error);
  const backgroundUnavailable = delivery !== "foreground" && (
    refusalCode === "background_unavailable"
    || /background_unavailable/i.test(errText)
    || (failed && escalationMode === "foreground")
  );
  const rejected = !backgroundUnavailable && (
    /reject|deny|denied|block|refus|unsupported|forbid/.test(rawEffect)
    || (failed && /reject|deny|denied|block|refus|unsupported|forbid|not.?allowed/i.test(errText))
  );
  const noEffect = !rejected && !backgroundUnavailable && /^(?:no_effect|none|unchanged|ignored|not_delivered|dropped)$/.test(rawEffect);
  const effect = rejected ? "rejected"
    : backgroundUnavailable ? "background_unavailable"
    : noEffect ? "no_effect"
    : /^(?:confirmed|applied|ok|success|delivered)$/.test(rawEffect) ? "confirmed"
    : rawEffect === "unverifiable" ? "unverifiable"
    : failed ? "error"
    : "unknown";
  return { route, delivery, effect, failed, rejected, noEffect, backgroundUnavailable };
};
const pollSlow = (predicate, timeoutMs) => waitUntil(predicate, {
  intervalMs: 500, timeoutMs, now: Date.now, sleep: ms => cua.sleep(ms)
});
const pollObserve = (predicate, timeoutMs) => waitUntil(predicate, {
  intervalMs: 150, timeoutMs, now: Date.now, sleep: ms => cua.sleep(ms)
});
const readAttachTree = async () => {
  const full = await readTree({max_elements: 1500});
  if (full.trim()) return full;
  let extra = "";
  try {
    extra = await readTree({query: "AXImage|Remove|Delete|移除|删除|attach|upload|thumbnail|preview|附件|上传", max_elements: 120});
  } catch {}
  return extra;
};
const readComposer = async pick => {
  const st = await app.getState({timeout_ms: 12000, include_screenshot: false, max_depth: 2, tree_format: "both"});
  lastSnapshotId = String(st?.snapshot_id || st?.structuredContent?.snapshot_id || "");
  if (st?.error || typeof st?.tree_markdown !== "string") {
    throw new Error("AX getState failed: " + JSON.stringify(st?.error || "no tree"));
  }
  const m = pick(st.tree_markdown);
  if (!m) return {md: st.tree_markdown, index: null, value: null, snapshotId: ""};
  const index = Number(m[1]);
  return {md: st.tree_markdown, index, value: composerValue(st, index), snapshotId: lastSnapshotId};
};
const waitComposerReady = async (pick, timeoutMs = 700) => {
  let latest = await readComposer(pick);
  if (latest.index !== null && latest.value !== null) return latest;
  const ready = await waitUntil(async () => {
    latest = await readComposer(pick);
    return latest.index !== null && latest.value !== null ? latest : null;
  }, { intervalMs: 150, timeoutMs, now: Date.now, sleep: ms => cua.sleep(ms) });
  return ready || latest;
};
const checkComposerEmpty = comp => {
  if (comp.index === null) return {ok: false, code: "no-textarea", error: "Composer textarea not found"};
  if (comp.value === null) {
    return {ok: false, code: "composer-state-unknown",
      error: "无法读取输入框内容，不能确认没有用户草稿，已拒绝附图（请提供 get_window_state tree_format=both 中输入框的结构）"};
  }
  if (!isBlank(comp.value)) {
    return {ok: false, code: "composer-draft-present", error: "Gemini 输入框里已有用户草稿，拒绝附图以免覆盖或混发"};
  }
  return null;
};
// Wait until no upload is in progress and the attachment rows are stable across two reads
// (shallow + full cross-check, falling back to full + full if shallow omits chips or is still settling).
const settleAttachments = async (timeoutMs, opts = {}) => {
  const verify = typeof opts?.verify === "function" ? opts.verify : null;
  let last = null;
  const settled = await pollSlow(async () => {
    const shallow = await readTree({max_depth: 2, tree_format: "both"});
    last = shallow;
    if (verify) {
      const drift = verify(shallow);
      if (drift) return {drifted: drift, tree: shallow};
    }
    const shallowErr = detectAttachmentError(shallow);
    if (shallowErr) return {error: shallowErr, tree: shallow};
    if (detectUploadBusy(shallow)) return null;
    const shallowMarkers = countAttachmentMarkers(shallow);

    const full = await readAttachTree();
    last = full;
    const fullErr = detectAttachmentError(full);
    if (fullErr) return {error: fullErr, tree: full};
    if (detectUploadBusy(full)) return null;
    const shallowTitle = topTitle(shallow);
    const fullTitle = topTitle(full);
    if (fullTitle && shallowTitle && fullTitle !== shallowTitle) {
      return verify
        ? {drifted: verify(full) || {ok: false, code: "selection-drifted", error: "Active window title changed during attachment check"}, tree: full}
        : null;
    }
    const fullMarkers = countAttachmentMarkers(full);
    if (shallowMarkers === fullMarkers) {
      return {tree: full, markers: fullMarkers, shallowSeen: shallowMarkers > 0};
    }

    const confirm = await readAttachTree();
    last = confirm;
    const confirmErr = detectAttachmentError(confirm);
    if (confirmErr) return {error: confirmErr, tree: confirm};
    if (detectUploadBusy(confirm)) return null;
    const confirmTitle = topTitle(confirm);
    if (confirmTitle && shallowTitle && confirmTitle !== shallowTitle) {
      return verify
        ? {drifted: verify(confirm) || {ok: false, code: "selection-drifted", error: "Active window title changed during attachment check"}, tree: confirm}
        : null;
    }
    if (countAttachmentMarkers(confirm) === fullMarkers) {
      return {tree: confirm, markers: fullMarkers, shallowSeen: false};
    }
    return null;
  }, timeoutMs);
  return settled || {stuck: true, tree: last};
};
`;

export function buildPasteScript({ guardJs, pickerName, pid, windowId, expectMarkers, ordinal, total, stageThumbnail = false, preferForeground = false }) {
  return String.raw`
${guardJs}
const pickInput = ${pickerName};
const pid = ${Number(pid)};
const windowId = ${Number(windowId)};
const expectAtLeast = ${Number.isInteger(expectMarkers) ? expectMarkers : -1};
const label = ${JSON.stringify(`${ordinal}/${total}`)};
const stageThumbnail = ${Boolean(stageThumbnail)};
const checkSnap = typeof verifySnapshot === "function" ? verifySnapshot : null;
const canRefreshTitle = expectAtLeast < 0 && typeof tryRefreshTitle === "function";
let settled = await settleAttachments(20000, checkSnap ? { verify: checkSnap } : {});
if (settled.drifted?.code === "selection-drifted" && canRefreshTitle && await tryRefreshTitle(settled.tree)) {
  settled = await settleAttachments(20000, checkSnap ? { verify: checkSnap } : {});
}
if (settled.drifted) return {...settled.drifted, reason: settled.drifted.reason || "window-changed"};
if (settled.error) return {ok: false, code: "attachment-rejected", reason: "client-rejected", error: "Gemini 显示附件错误：" + settled.error};
if (settled.stuck) return {ok: false, code: "attachment-upload-stuck", reason: "upload-late", error: "上一张图片仍在上传或附件区不稳定（" + label + "）"};
let baseline = settled.markers;
if (expectAtLeast >= 0 && baseline !== expectAtLeast) {
  return {ok: false, code: "attachment-removed", error: "已粘贴的附件在继续前消失了（" + label + "）"};
}
if (expectAtLeast < 0 && hasStrayAttachment(settled.tree)) {
  return {ok: false, code: "composer-has-attachments", error: "Gemini 输入框里已有附件（可能是用户或上次失败遗留），拒绝混发"};
}
// Choose foreground (<1ms flash-and-restore) upfront when Gemini is parked as a Stage Manager
// thumbnail or AppKit keeps Edit -> Paste disabled in the background (avoids silent drops without replay).
let preferForeground = stageThumbnail || ${Boolean(preferForeground)};
if (!preferForeground) {
  try {
    const pasteMenu = await readTree({query: "Paste", max_elements: 15});
    if (isPasteMenuDisabled(pasteMenu)) preferForeground = true;
  } catch {}
}
let comp = await readComposer(pickInput);
if (checkSnap) {
  let snapErr = checkSnap(comp.md);
  if (snapErr?.code === "selection-drifted" && canRefreshTitle && await tryRefreshTitle(comp.md)) {
    // The old attachment count belonged to the previous title. Confirm the
    // full composer (including chips outside the shallow tree) before paste.
    settled = await settleAttachments(20000, {verify: checkSnap});
    if (settled.drifted) return settled.drifted;
    if (settled.error || settled.stuck || settled.markers !== 0) {
      return {ok:false,code:"composer-has-attachments",error:"对话改名后无法确认附件区为空，已停止粘贴"};
    }
    baseline = settled.markers;
    comp = await readComposer(pickInput);
    snapErr = checkSnap(comp.md);
  }
  if (snapErr) return {...snapErr, reason: snapErr.reason || "window-changed"};
}
if (expectAtLeast < 0 && hasStrayAttachment(comp.md)) {
  return {ok: false, code: "composer-has-attachments", error: "Gemini 输入框里已有附件（可能是用户或上次失败遗留），拒绝混发"};
}
const visible = countAttachmentMarkers(comp.md);
if (settled.shallowSeen && visible < baseline) {
  return {ok: false, code: "attachment-removed", error: "上张图片已从输入框移除，未继续粘贴"};
}
if (expectAtLeast >= 0 && visible > expectAtLeast) {
  return {ok: false, code: "attachment-rejected", reason: "client-rejected", error: "Gemini 显示异常附件数量（" + label + "）"};
}
if (canRefreshTitle && titleRefreshed && !hasAnySelectedAttr(comp.md)) {
  if (!await activeTask()) return {ok:false,code:"selection-drifted",reason:"window-changed"};
  comp = await readComposer(pickInput);
  const drift = checkSnap(comp.md);
  if (drift) return drift;
  if (hasStrayAttachment(comp.md) || detectUploadBusy(comp.md) || detectAttachmentError(comp.md)) {
    return {ok:false,code:"composer-has-attachments",error:"附件区发生变化，已停止粘贴"};
  }
}
const notEmpty = checkComposerEmpty(comp);
if (notEmpty) return notEmpty;
const compTitle = topTitle(comp.md);
const invokePaste = (targetComp, useForeground) => targetComp.snapshotId
  ? cua.call("hotkey", {
      keys: ["cmd", "v"], pid, window_id: windowId,
      element_token: targetComp.snapshotId + ":" + targetComp.index,
      ...(useForeground ? {delivery_mode: "foreground"} : {})
    })
  : app.pressKey("cmd+v", targetComp.index);
// Compare each depth to its own baseline. A transient removal, a missing
// composer or a change of selection must also veto a second delivery.
const selection = tree => tree.split("\n").flatMap(line => {
  const attrs = /\bAXButton\s+\(.*\)\s+\[([^\]]+)\]/.exec(line)?.[1] || "";
  const id = /\bid=sidebar\.conversation\.([^\s,]+)/.exec(attrs)?.[1];
  return id && /(?:^|[ ,])(?:selected|AXSelected)(?:\s*[=:]\s*(?:true|1)(?=$|[ ,])|(?!\s*[=:])(?=$|[ ,]))/i.test(attrs) ? [id] : [];
}).join(",");
const initialSelection = selection(comp.md);
const fullSelection = selection(settled.tree);
const shallowBaseline = settled.shallowSeen ? baseline : countAttachmentMarkers(comp.md);
const rowChange = (before, after) => diffTreeRows(before, after, 1).length || diffTreeRows(after, before, 1).length;
const drifted = {ok:false, code:"selection-drifted", reason:"window-changed", error:"附件粘贴期间窗口或选定会话发生变化"};
const attached = mode => ({ok:true, markers:baseline + 1, mode,
  ...(typeof refreshedTitle === "string" && refreshedTitle ? { refreshedTitle } : {})});

const pasteOnce = async (comp, foregroundEscalated) => {
  if (comp.snapshotId !== lastSnapshotId) {
    const fresh = await readComposer(pickInput);
    const row = c => c.md.split("\n").find(line => line.trim().replace(/^-\s*/, "").startsWith("[" + c.index + "] "));
    if (!fresh.snapshotId || fresh.snapshotId !== lastSnapshotId || fresh.index !== comp.index ||
        !row(comp) || row(comp) !== row(fresh) || topTitle(fresh.md) !== compTitle ||
        selection(fresh.md) !== initialSelection || checkSnap?.(fresh.md) || checkComposerEmpty(fresh) ||
        countAttachmentMarkers(fresh.md) !== shallowBaseline || detectUploadBusy(fresh.md) || detectAttachmentError(fresh.md)) {
      return drifted;
    }
    comp = fresh;
  }
  const foreground = preferForeground || foregroundEscalated;
  const targetMd = comp.md;
  const rawPaste = await invokePaste(comp, foreground);
  const paste = summarizePaste(rawPaste);
  const mayEscalate = !foreground && comp.snapshotId && paste.delivery === "background";
  if (paste.backgroundUnavailable && mayEscalate) {
    // Explicit refusal before delivery. Still revalidate the pinned target.
    const retry = await readComposer(pickInput);
    const drift = checkSnap?.(retry.md);
    if (drift) return {...drift, reason: drift.reason || "window-changed"};
    if (!retry.snapshotId || !compTitle || topTitle(retry.md) !== compTitle || selection(retry.md) !== initialSelection) return drifted;
    const invalid = checkComposerEmpty(retry);
    if (invalid) return invalid;
    if (countAttachmentMarkers(retry.md) !== shallowBaseline || detectUploadBusy(retry.md) || detectAttachmentError(retry.md)) {
      return {ok:false, code:"attachment-rejected", reason:"client-rejected", error:"粘贴前附件区发生变化"};
    }
    return {retry};
  }
  const mode = foreground ? "foreground" : paste.delivery;
  if (paste.rejected) {
    const diag = {mode, route: paste.route, effect: paste.effect, fullReads: 0, elapsedMs: 0, sawBusy: false, sawRowChange: false};
    return {ok: false, code: "attachment-rejected", reason: "client-rejected", diag,
      error: "客户端拒绝了粘贴（" + label + "，" + mode + "，effect=" + paste.effect + "）"};
  }
  if (paste.failed && !paste.noEffect) {
    const diag = {mode, route: paste.route, effect: paste.effect, fullReads: 0, elapsedMs: 0, sawBusy: false, sawRowChange: false};
    const probe = await readComposer(pickInput);
    const probeDrift = checkSnap?.(probe.md);
    if (probeDrift) return {...probeDrift, reason: probeDrift.reason || "window-changed", diag};
    const probeTitle = topTitle(probe.md);
    if ((probeTitle && compTitle && probeTitle !== compTitle) || probe.index === null) {
      return {ok: false, code: "selection-drifted", reason: "window-changed", diag, error: "粘贴后输入框消失或窗口已变化（" + label + "）"};
    }
    const probeErr = detectAttachmentError(probe.md);
    if (probeErr) return {ok: false, code: "attachment-rejected", reason: "client-rejected", diag, error: "Gemini 拒绝了图片（" + label + "）：" + probeErr};
    return {ok: false, code: "attachment-not-detected", reason: "no-effect", diag,
      error: "定向粘贴未生效（" + label + "，" + mode + "，effect=" + paste.effect + "）"};
  }
  const observeStart = Date.now();
  const quietTimeoutMs = paste.noEffect ? 1200 : 0;
  let shallowMisses = 0;
  let missingComposerPolls = 0;
  let fullReads = 0;
  let sawBusy = detectUploadBusy(targetMd);
  let sawRowChange = false;
  let lastFull = null;
  let lastRoles = "";
  const observe = ms => pollObserve(async () => {
    const c = await readComposer(pickInput);
    if (checkSnap) {
      const drift = checkSnap(c.md);
      if (drift) return {drifted: {...drift, reason: drift.reason || "window-changed"}};
    }
    if (paste.noEffect) {
      if (selection(c.md) !== initialSelection) return {drifted};
      if (rowChange(targetMd, c.md) || c.index === null || c.value === null) sawRowChange = true;
    }
    const curTitle = topTitle(c.md);
    if (curTitle && compTitle && curTitle !== compTitle) {
      return {drifted: {ok: false, code: "selection-drifted", reason: "window-changed", error: "Active window title changed after paste"}};
    }
    if (c.index === null) {
      missingComposerPolls += 1;
      if (missingComposerPolls >= 2) {
        return {drifted: {ok: false, code: "selection-drifted", reason: "window-changed", error: "粘贴后输入框消失或窗口已变化（" + label + "）"}};
      }
      return null;
    }
    missingComposerPolls = 0;
    const shallowErr = detectAttachmentError(c.md);
    if (shallowErr) return {error: shallowErr};
    if (c.value !== null && !isBlank(c.value)) return {text: true, index: c.index};
    const shallowBusy = detectUploadBusy(c.md);
    if (shallowBusy) sawBusy = true;
    const shallowCount = countAttachmentMarkers(c.md);
    const shallowDelta = shallowCount - baseline;
    if (shallowDelta === 1 && (paste.noEffect || !shallowBusy)) {
      return {tree: c.md, markers: baseline + 1};
    }
    if (shallowDelta > 1 || (shallowDelta < 0 && (settled.shallowSeen || baseline === 0))) {
      return {error: "附件数量异常"};
    }
    shallowMisses += 1;
    if (!paste.noEffect && shallowMisses === 1 && (settled.shallowSeen || baseline === 0)) {
      return null;
    }
    const t = await readAttachTree();
    fullReads += 1;
    lastFull = t;
    if (paste.noEffect && selection(t) !== fullSelection) return {drifted};
    const fullTitle = topTitle(t);
    if (fullTitle && compTitle && fullTitle !== compTitle) {
      return {drifted: {ok: false, code: "selection-drifted", reason: "window-changed", error: "Active window title changed after paste"}};
    }
    const err = detectAttachmentError(t);
    if (err) return {error: err};
    if (detectUploadBusy(t)) sawBusy = true;
    const delta = countAttachmentMarkers(t) - baseline;
    if (delta === 1) return {tree: t, markers: baseline + 1};
    if (delta !== 0) return {error: "附件数量异常"};
    const roles = describeMarkers(diffTreeRows(settled.tree, t));
    if (roles || (paste.noEffect && rowChange(settled.tree, t))) {
      sawRowChange = true;
      lastRoles = roles;
    }
    if (quietTimeoutMs && !sawBusy && !sawRowChange && Date.now() - observeStart >= quietTimeoutMs) {
      if (!mayEscalate || !compTitle || fullTitle !== compTitle || visible !== shallowBaseline || shallowCount !== shallowBaseline) {
        return {quiet: true, tree: t};
      }
      // The last full-tree read may have taken hundreds of ms. Get a fresh
      // element_token and check for late evidence before requesting foreground.
      const fresh = await readComposer(pickInput);
      const drift = checkSnap?.(fresh.md);
      if (drift) return {drifted: {...drift, reason: drift.reason || "window-changed"}};
      if (topTitle(fresh.md) !== compTitle || selection(fresh.md) !== initialSelection) return {drifted};
      const error = detectAttachmentError(fresh.md);
      if (error) return {error};
      if (fresh.value !== null && !isBlank(fresh.value)) return {text: true};
      const freshMarkers = countAttachmentMarkers(fresh.md);
      if (freshMarkers - baseline === 1) return {tree: fresh.md, markers: baseline + 1};
      if (freshMarkers !== shallowBaseline) return {error: "附件数量异常"};
      if (detectUploadBusy(fresh.md)) sawBusy = true;
      if (rowChange(targetMd, fresh.md) || checkComposerEmpty(fresh) || !fresh.snapshotId) sawRowChange = true;
      if (!sawBusy && !sawRowChange) return {retry: fresh};
    }
    return null;
  }, ms);
  // An AX read or sleep may straddle the deadline. Take one final fresh
  // observation using the same identity, draft and retry gates.
  const seen = await observe(8000) || await observe(0);
  if (seen?.retry) return seen;
  const elapsedMs = Date.now() - observeStart;
  const diag = {mode, route: paste.route, effect: paste.effect, fullReads, elapsedMs, sawBusy, sawRowChange, foregroundEscalated};
  if (!seen || seen.quiet) {
    const after = seen?.tree ?? lastFull ?? await readAttachTree();
    const afterTitle = topTitle(after);
    if (afterTitle && compTitle && afterTitle !== compTitle) {
      return {ok: false, code: "selection-drifted", reason: "window-changed", diag, error: "Active window title changed after paste"};
    }
    const afterErr = detectAttachmentError(after);
    if (afterErr) {
      return {ok: false, code: "attachment-rejected", reason: "client-rejected", diag, error: "Gemini 拒绝了图片（" + label + "）：" + afterErr};
    }
    const afterDelta = countAttachmentMarkers(after) - baseline;
    if (afterDelta === 1) {
      return attached(mode);
    }
    if (afterDelta !== 0) {
      return {ok: false, code: "attachment-rejected", reason: "client-rejected", diag, error: "Gemini 拒绝了图片（" + label + "）：附件数量异常"};
    }
    if (sawBusy || detectUploadBusy(after)) {
      return {ok: false, code: "attachment-upload-stuck", reason: "upload-late", diag: {...diag, sawBusy: true},
        error: "粘贴后附件仍在上传或迟到未就绪（" + label + "，" + mode + "）"};
    }
    if (paste.noEffect && sawRowChange) {
      return {ok:false, code:"attachment-ambiguous-no-retry", reason:"ambiguous-no-retry", diag,
        error:"粘贴后附件区发生变化，可能已受理。已停止重贴，请检查输入框（" + label + "）"};
    }
    const roles = describeMarkers(diffTreeRows(settled.tree, after)) || lastRoles;
    return {ok: false, code: "attachment-not-detected", reason: "no-effect", diag,
      error: "粘贴后未检测到图片附件（" + label + "，" + mode + "，effect=" + paste.effect + "，变化 " + (roles || "无") + "）"};
  }
  if (seen.drifted) return {...seen.drifted, reason: seen.drifted.reason || "window-changed", diag};
  if (seen.error) return {ok: false, code: "attachment-rejected", reason: "client-rejected", diag, error: "Gemini 拒绝了图片（" + label + "）：" + seen.error};
  if (seen.text) {
    return {ok: false, code: "paste-inserted-text", reason: "paste-inserted-text", diag, error: "粘贴期间输入框出现文字，已保留草稿并停止发送"};
  }
  return attached(mode);
};
const first = await pasteOnce(comp, false);
if (!first.retry) return first;
const final = await pasteOnce(first.retry, true);
return {...final, foregroundEscalated:true};
`;
}

/** Shared pre-send checks once every image is attached: uploads settled, nothing removed, no draft. */
export function folderSendGuard(label, picker) {
  return `
expectedFolder = ${JSON.stringify(label || '')};
const composer = await readComposer(${picker});
const error = checkComposerEmpty(composer);
if (error) return error;
if (hasStrayAttachment(composer.md) || !folderMatches(composer.md, expectedFolder))
  return {ok:false, code:"vision-folder-changed",error:"Gemini 目录或附件已变化，未发送任务。"};
`;
}

export function buildAttachedSendGuard({ pickerName, expectMarkers }) {
  return String.raw`
{
  const settled = await settleAttachments(30000);
  if (settled.error) return {ok: false, code: "attachment-rejected", error: "Gemini 显示附件错误：" + settled.error};
  if (settled.stuck) return {ok: false, code: "attachment-upload-stuck", error: "图片附件在 30 秒内未完成上传，未发送"};
  if (settled.markers !== ${Number(expectMarkers)}) {
    return {ok: false, code: "attachment-removed", error: "发送前检测到图片附件数量变化，未发送"};
  }
  const comp = await readComposer(${pickerName});
  const notEmpty = checkComposerEmpty(comp);
  if (notEmpty) return notEmpty;
}
`;
}
