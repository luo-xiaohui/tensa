// The desktop menu shows the full path, but a selected chip shows only its basename.
export function folderCompareKey(path) {
  return path.normalize('NFC').toLowerCase();
}

export function foldersOverlap(a, b) {
  const ka = folderCompareKey(a);
  const kb = folderCompareKey(b);
  return ka.split('/').at(-1) === kb.split('/').at(-1) || ka.startsWith(`${kb}/`) || kb.startsWith(`${ka}/`);
}
