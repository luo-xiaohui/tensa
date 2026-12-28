import { lstatSync, opendirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

// Native folder access is broader than an image attachment. Only consider an
// explicitly registered, unambiguous, image-only tree. Bound sync traversal.
export function inspectVisionFolder({cwd, settings, images, prompt}) {
  if (settings?.folderAccess === 'off' || settings?.visionAutoConnect === false || !Array.isArray(settings?.visionFolders) ||
      !settings.visionFolders.length || !cwd || !isAbsolute(cwd) || images?.length || typeof prompt !== 'string' ||
      !/(?:截图|看图|读图|图片|图像|视觉验收|界面配色|\.(?:png|jpe?g|webp)\b|\b(?:screenshots?|images?|photos?|visual review)\b)/iu.test(prompt) ||
      /(?:不要|无需|禁止|不用|不必).{0,10}(?:看图|图片|截图|读图|目录|文件夹)|\b(?:no|without|do not|don't)\b.{0,24}\b(?:images?|screenshots?|folders?)\b/iu.test(prompt)) return null;
  try {
    const root = realpathSync(cwd);
    if (root === '/') return null;
    const candidates = settings.visionFolders.filter(path => {
      if (typeof path !== 'string' || !isAbsolute(path) || path === '/' || resolve(path) !== path) return false;
      const rel = relative(root, path);
      return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
    });
    if (candidates.length !== 1) return null;
    const [path] = candidates;
    if (path.split('/').some(part => part.startsWith('.')) || realpathSync(path) !== path || !lstatSync(path).isDirectory()) return null;
    const pending = [path], files = [];
    let count = 0;
    while (pending.length) {
      const dir = opendirSync(pending.pop());
      try {
        for (let e; (e = dir.readSync());) {
          if (++count > 512) return null;
          if (e.name === '.DS_Store' && e.isFile()) continue;
          if (/^\.|[\x00-\x1f\x7f`]/.test(e.name)) return null;
          const full = join(dir.path, e.name);
          if (e.isDirectory()) pending.push(full);
          else if (e.isFile() && /\.(?:png|jpe?g|webp)$/i.test(e.name) && lstatSync(full).nlink === 1) files.push(relative(root,full));
          else return null;
        }
      } finally { dir.closeSync(); }
    }
    return files.length ? {path, files: files.sort()} : null;
  } catch { return null; }
}

export function selectVisionFolder(options) {
  return inspectVisionFolder(options)?.path ?? null;
}

// A read-only turn must never give a writable directory to the desktop app.
// Snapshot named files only, or a clearly requested complete collection.
export function chooseVisionRoute(options) {
  const found = inspectVisionFolder(options);
  if (!found) return {};
  const { prompt, permission } = options;
  const named = found.files.filter(file => {
    const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(?:^|[\\s"\x27‘`（(，、：:])' + escaped + '(?=$|[\\s"\x27’`）)，、。！？,!?])', 'u').test(prompt);
  });
  const all = /(?:所有|全部|每一张|逐张).{0,6}(?:图像|图片|截图)|\b(?:all|every)\s+(?:the\s+)?(?:screenshots?|images?|photos?)\b/iu.test(prompt);
  const hasNames = /\.(?:png|jpe?g|webp)\b/i.test(prompt);
  if (hasNames && !named.length) return {};
  if (permission === 'read-only') {
    const files = named.length ? named : all || found.files.length === 1 ? found.files : [];
    return files.length && files.length <= 8 ? {snapshots: files} : {};
  }
  return ['workspace-write','workspace-exec','full-access'].includes(permission) ? {folder: found.path} : {};
}
