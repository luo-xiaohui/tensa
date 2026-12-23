/**
 * Finds which Claude conversation issued an MCP call.
 *
 * Claude Desktop shares one MCP connection between all of its conversations and forwards no
 * conversation id. Claude Code writes the tool call to its local transcript before running it, so
 * the caller is the one conversation holding an unanswered call with the same tool and arguments.
 * No match, or more than one conversation, yields '' and the session simply stays unattributed.
 */
import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const MAX_AGE_MS = 30 * 60_000;
const MAX_FILES = 16;
const TAIL_BYTES = 2 * 1024 * 1024;
const RETRY_MS = [80, 200];
const SESSION_FILE_RE = /^([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/;

async function recentTranscripts(projects, now) {
  const dirs = await readdir(projects, { withFileTypes: true }).catch(() => []);
  const found = await Promise.all(dirs.filter(d => d.isDirectory()).map(async dir => {
    const base = join(projects, dir.name);
    const names = await readdir(base).catch(() => []);
    return Promise.all(names.map(async name => {
      const id = SESSION_FILE_RE.exec(name)?.[1];
      if (!id) return null;
      const path = join(base, name);
      const info = await stat(path).catch(() => null);
      return info?.isFile() && now - info.mtimeMs <= MAX_AGE_MS ? { id, path, size: info.size, mtimeMs: info.mtimeMs } : null;
    }));
  }));
  return found.flat().filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_FILES);
}

async function readTail({ path, size }) {
  const file = await open(path, 'r');
  try {
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8', 0, bytesRead);
    return start ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    await file.close();
  }
}

/** True when the transcript tail holds an unanswered `method` call whose input equals `args`. */
export function hasPendingCall(text, method, args) {
  const suffix = `__${method}`;
  const pending = new Set();
  for (const line of text.split('\n')) {
    const isCall = line.includes(`${suffix}"`);
    if (!isCall && !(pending.size && line.includes('"tool_result"'))) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const content = entry?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (entry.type === 'assistant' && part?.type === 'tool_use' && part.name?.startsWith('mcp__') && part.name.endsWith(suffix)
          && isDeepStrictEqual(part.input ?? {}, args)) pending.add(part.id);
      else if (entry.type === 'user' && part?.type === 'tool_result') pending.delete(part.tool_use_id);
    }
  }
  return pending.size > 0;
}

export function createClaudeConversationLookup({ homeDir, now = () => Date.now(), retryMs = RETRY_MS } = {}) {
  const projects = join(homeDir, '.claude', 'projects');
  async function find(method, args) {
    const files = await recentTranscripts(projects, now());
    const hits = await Promise.all(files.map(async file =>
      hasPendingCall(await readTail(file).catch(() => ''), method, args) ? file.id : ''));
    return [...new Set(hits.filter(Boolean))];
  }
  return async (method, args) => {
    const wanted = JSON.parse(JSON.stringify(args ?? {}));
    for (let attempt = 0; ; attempt++) {
      const ids = await find(method, wanted).catch(() => []);
      if (ids.length) return ids.length === 1 ? ids[0] : '';
      if (attempt >= retryMs.length) return '';
      await new Promise(resolve => setTimeout(resolve, retryMs[attempt]));
    }
  };
}
