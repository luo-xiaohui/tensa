import { statSync } from 'node:fs';
import { resolve } from 'node:path';

const OPENS_FILES = new Set(['claude', 'agy']);

/** These two take no attachments but open picture files themselves, so the task names the files. The others attach them. */
export function promptWithImages({ backend, prompt, images, effectiveCwd, cwd }) {
  if (!images?.length || !OPENS_FILES.has(backend)) return prompt;
  const paths = images.map(image => resolve(effectiveCwd || cwd, String(image).trim()));
  const missing = paths.find(path => !statSync(path, { throwIfNoEntry: false })?.isFile());
  if (missing) throw Object.assign(new Error(`Image not found: ${missing}`), { code: 'invalid-images' });
  return `${prompt}\n\nPictures that belong to this task. Open every one of them before you answer:\n${paths.map(path => `- ${path}`).join('\n')}`;
}
