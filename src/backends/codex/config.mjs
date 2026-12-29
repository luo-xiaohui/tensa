import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';

export function isolationArgs(ephemeral, memoryIsolated = false) {
  const args = ['-c', 'features.memories=false', '-c', 'notify=[]'];
  if (memoryIsolated === true) args.push('-c', 'memories.use_memories=false', '-c', 'memories.generate_memories=false');
  if (ephemeral === true) args.push('-c', 'history.persistence="none"');
  return args;
}

export function readCodexCompactLimit(home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  const maxBytes = 1024 * 1024;
  let fd;
  try {
    fd = openSync(join(home, 'config.toml'), constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buf = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset);
      if (!n) break;
      offset += n;
    }
    if (offset !== stat.size) return null;
    const limit = parse(buf.toString('utf8', 0, stat.size)).model_auto_compact_token_limit;
    return Number.isSafeInteger(limit) && limit > 0 ? limit : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Undefined means no observation for this model, even on a complete model/list page.
export function modalitiesFor(item) {
  const raw = item?.inputModalities ?? item?.input_modalities;
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const values = Array.from(raw, v => typeof v === 'string' ? v.trim().toLowerCase() : '');
  if (!values.every(v => v === 'text' || v === 'image')) return undefined;
  return [...new Set(values)];
}

export function supportsImages(inputModalities, fallback = true) {
  const values = modalitiesFor({ inputModalities });
  return Array.isArray(values) ? values.includes('image') : fallback;
}

export function assertImageSupport(inputModalities) {
  if (!supportsImages(inputModalities)) {
    throw Object.assign(new Error('This Codex model does not support image input.'), { code: 'invalid-images' });
  }
}
