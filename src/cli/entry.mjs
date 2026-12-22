import { realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function canonical(path) {
  try { return realpathSync(path); }
  catch { return resolve(path); }
}

export function isDirectEntry(metaUrl, expectedBasename, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const realSelf = canonical(fileURLToPath(metaUrl));
  return basename(realSelf) === expectedBasename && realSelf === canonical(argv1);
}
