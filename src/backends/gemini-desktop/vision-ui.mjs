import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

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
