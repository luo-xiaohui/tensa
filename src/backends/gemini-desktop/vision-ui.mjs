import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';

// These helpers run inside the same locked CUA script as Send. Never open a
// system chooser, touch an approval, or type a path into the desktop client.
export function folderControls(tree) {
  const buttons = [];
  const disabledRemove = [];
  for (const line of tree.split('\n')) {
    const m = /^\s*-?\s*\[(\d+)\] AXButton \((.+?)\)(?: \[|$)/.exec(line);
    if (!m || /id=sidebar\./.test(line)) continue;
    const isDisabled = /\bdisabled\b|\benabled=false\b/i.test(line);
    const isRemove = /^(Remove|移除|删除)$/.test(m[2]) &&
      /Remove this selection|移除此选择|移除此选项|移除所选/.test(line);
    if (isDisabled) {
      if (isRemove) disabledRemove.push({ index: Number(m[1]), label: m[2], line });
      continue;
    }
    buttons.push({ index: Number(m[1]), label: m[2], line });
  }
  const picker = buttons.find(b => /^(Folders|文件夹|已连接的文件夹)$/.test(b.label));
  const remove = buttons.filter(b => /^(Remove|移除|删除)$/.test(b.label) &&
    /Remove this selection|移除此选择|移除此选项|移除所选/.test(b.line));
  const chip = remove.length === 1 && disabledRemove.length === 0 ? buttons[buttons.indexOf(remove[0]) + 1]?.label : '';
  const hasDisabledRemove = disabledRemove.length > 0;
  return {
    picker: picker?.index,
    count: remove.length + disabledRemove.length,
    remove: remove[0]?.index,
    chip,
    hasDisabledRemove
  };
}

// CUA forwards only the public detach arguments. Keep the lease proof scoped
// to this async operation even when several conversations close concurrently.
export const detachLease = new AsyncLocalStorage();

// A chip exposes only its basename. A saved conversation path takes precedence
// over a caller hint. A relay lease supplies the path before persistence.
export function verifyFolderBinding({ taskRoot, convId, folder, priorFolder }, remembered = '') {
  if (!convId || !folder || !isAbsolute(folder)) return false;
  const lease = detachLease.getStore();
  const evidence = [priorFolder, remembered, lease?.convId === convId && lease.folder].filter(Boolean);
  if (taskRoot) {
    try {
      const saved = JSON.parse(readFileSync(join(taskRoot, 'vision-binding.json'), 'utf8'));
      if (saved.convId !== convId || !saved.folder) return false;
      evidence.push(saved.folder);
    } catch (err) {
      if (err.code !== 'ENOENT') return false;
    }
  }
  return evidence.length > 0 && evidence.every(path =>
    typeof path === 'string' && isAbsolute(path) && resolve(path) === resolve(folder));
}

export function visionConfig({visionFolder='', priorFolder='', keepFolder=''}={}) {
  const home=homedir();
  const target = keepFolder || visionFolder;
  const mismatch = [priorFolder, target].some(path => path && !isAbsolute(path)) ||
    Boolean(priorFolder && target && (keepFolder || basename(priorFolder) === basename(target)) &&
      resolve(priorFolder) !== resolve(target));
  return {mismatch, path:visionFolder, shortPath:visionFolder.startsWith(home+'/') ? '~'+visionFolder.slice(home.length) : visionFolder,
    label:basename(visionFolder), previous:basename(priorFolder), keep:basename(keepFolder)};
}

export function findVisionItem(state, config) {
  if (state?.truncated || state?.degraded_reason || state?.structuredContent?.truncated || state?.structuredContent?.degraded_reason || typeof state?.snapshot_id !== 'string' || !state.snapshot_id) return null;
  const items = state?.elements ?? state?.structuredContent?.elements;
  if (!Array.isArray(items) || !config.path || !config.label) return null;
  const byIndex = new Map();
  for (const el of items) {
    if (el && Number.isInteger(el.element_index)) byIndex.set(el.element_index, el);
  }
  const hasMenuAncestor = el => {
    let parentIdx = el?.parent_index;
    const visited = new Set();
    for (let depth = 0; depth < 16 && Number.isInteger(parentIdx); depth++) {
      if (visited.has(parentIdx)) return false;
      visited.add(parentIdx);
      const parent = byIndex.get(parentIdx);
      if (!parent) return false;
      if (parent.role === 'AXMenu') return true;
      parentIdx = parent.parent_index;
    }
    return false;
  };
  const matches = items.filter(e => {
    if (!e || e.role !== 'AXMenuItem') return false;
    const title = e.title ?? e.name ?? e.label;
    if (typeof title !== 'string' || title !== config.label) return false;
    if (/^(?:Add new folder|添加新文件夹)/i.test(title)) return false;
    const ident = String(e.identifier ?? e.id ?? '');
    if (/performAction/i.test(ident) || /performAction/i.test(String(e.value ?? ''))) return false;
    if (e.value !== config.path && !(config.shortPath && e.value === config.shortPath)) return false;
    return e.enabled !== false && e.actions?.includes('AXPress') && hasMenuAncestor(e);
  });
  const token = matches[0]?.element_token;
  return matches.length === 1 && Number.isInteger(matches[0].element_index) && typeof token === 'string' && token &&
    token === state.snapshot_id + ':' + matches[0].element_index ? token : null;
}

export function folderMatches(md, expected) {
  const c = folderControls(md);
  if (c.hasDisabledRemove) return false;
  return expected ? c.count === 1 && c.chip === expected && c.picker == null : c.count === 0;
}

// Called after the existing new-task or conversation identity check. In the
// latter case detach only our recorded chip, then select by full path anew.
export function prepareVision(config, picker) {
  if (!config.path && !config.previous && !config.keep) return '';
  return `
const cfg = ${JSON.stringify(config)};
const mismatch = {ok:false, code:"folder-mismatch", error:"无法确认会话绑定的完整目录路径。"};
if (cfg.mismatch) return mismatch;
const findVisionItem = ${findVisionItem};
const drift = {ok:false, code:"vision-selection-drifted", error:"Gemini 图片目录或会话已变化，未发送任务。"};
const titleBefore = topTitle(md);
const valid = tree => titleBefore && topTitle(tree) === titleBefore && ${picker}(tree) && !stopControl.test(tree);
const compBefore = await readComposer(${picker});
const draftError = checkComposerEmpty(compBefore);
if (draftError) return draftError;
md = compBefore.md;
if (!valid(md) || hasStrayAttachment(md)) return drift;
const controls = folderControls(md);
if (cfg.keep) {
  if (!folderMatches(md,cfg.keep)) return drift;
  expectedFolder = cfg.keep;
} else if (controls.count) {
  if (!cfg.previous || !folderMatches(md,cfg.previous)) return mismatch;
  await click(controls.remove);
  md = await poll(async () => {
    const t = await readTop();
    return valid(t) && folderControls(t).picker != null && folderMatches(t,'') && t;
  }, 2500);
  if (!md) return drift;
}
if (cfg.path) {
  const pickerIndex = folderControls(md).picker;
  if (pickerIndex != null) {
    await click(pickerIndex);
    // SwiftUI first exposes unpressable menu rows during its opening transition.
    await cua.sleep(650);
    let previousIndex = null;
    let menuReadComplete = false;
    const item = await poll(async () => {
      const tree = await app.getState({tree_format:'both', max_elements:1500, include_screenshot:false, timeout_ms:8000});
      if (tree?.error || tree?.truncated || tree?.degraded_reason || tree?.structuredContent?.truncated || tree?.structuredContent?.degraded_reason || !tree?.tree_markdown || topTitle(tree.tree_markdown) !== titleBefore) {
        previousIndex = null;
        menuReadComplete = false;
        return false;
      }
      menuReadComplete = true;
      const token = findVisionItem(tree, cfg);
      const index = token?.split(':').pop();
      const settled = token && previousIndex === index;
      previousIndex = index;
      return settled && token;
    }, 2000);
    if (item) {
      await click(item);
      md = await poll(async () => {
        const t = await readTop();
        return valid(t) && folderMatches(t,cfg.label) && t;
      }, 3200);
      if (!md) return {ok:false,code:'vision-unconfirmed',error:'无法确认图片目录。请在 Gemini Task → Folders 中检查该目录的授权。未发送任务。'};
      expectedFolder = cfg.label;
      await cua.sleep(350);
    } else {
      await app.pressKey('escape');
      const fullAfterEsc = await app.getState({tree_format:'both', max_elements:1500, include_screenshot:false, timeout_ms:8000});
      const fullMd = fullAfterEsc?.tree_markdown || '';
      const fullClean = Boolean(fullMd.trim() && !fullAfterEsc?.error && !fullAfterEsc?.truncated && !fullAfterEsc?.degraded_reason
        && !fullAfterEsc?.structuredContent?.truncated && !fullAfterEsc?.structuredContent?.degraded_reason);
      const hasMenu = [fullAfterEsc?.elements, fullAfterEsc?.structuredContent?.elements].some(rows =>
        Array.isArray(rows) && rows.some(e => e?.role === 'AXMenu' || e?.role === 'AXMenuItem'))
        || /\\bAXMenu(?:Item)?\\b/.test(fullMd);
      const fcAfterEsc = fullMd ? folderControls(fullMd) : { count: 0, hasDisabledRemove: true };
      const folderStateAfterEsc = fcAfterEsc.hasDisabledRemove
        ? 'disabled-remove'
        : fcAfterEsc.count === 0 ? 'absent' : 'connected';
      visionNoFolderProof = {
        folderState: fullClean ? folderStateAfterEsc : 'unknown',
        menuClosed: fullClean && !hasMenu,
        contextStable: menuReadComplete && fullClean && valid(fullMd) && fcAfterEsc.picker != null && !hasStrayAttachment(fullMd),
        folderSelectionAttempted: false
      };
    }
  }
}
const compAfter = await readComposer(${picker});
composerTop = md = compAfter.md;
if (!valid(md) || !folderMatches(md, expectedFolder) || checkComposerEmpty(compAfter) || hasStrayAttachment(md)) return drift;
`;
}
