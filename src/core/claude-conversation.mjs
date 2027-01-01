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
const SHORT_TAIL_BYTES = 128 * 1024;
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
      return info?.isFile() && now - info.mtimeMs <= MAX_AGE_MS ? { id, path, size: info.size, mtimeMs: info.mtimeMs, startedAt: info.birthtimeMs } : null;
    }));
  }));
  return found.flat().filter(Boolean);
}

async function readTail({ path, size }, limit, suffix) {
  const length = Math.min(size, limit);
  const buffer = Buffer.alloc(length);
  const missing = length - (suffix?.length ?? 0);
  suffix?.copy(buffer, missing);
  const file = await open(path, 'r');
  try {
    const { bytesRead } = await file.read(buffer, 0, missing, size - length);
    if (bytesRead !== missing) throw new Error('Incomplete transcript read');
    return buffer;
  } finally {
    await file.close();
  }
}

/** The MCP process turns a call that only opens the panel into the shortest list call, see src/mcp/server.mjs. */
const sameCall = (input, args) => isDeepStrictEqual(input, args) || (input.panel === true && isDeepStrictEqual(args, { limit: 1 }));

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
          && sameCall(part.input ?? {}, args)) pending.add(part.id);
      else if (entry.type === 'user' && part?.type === 'tool_result') pending.delete(part.tool_use_id);
    }
  }
  return pending.size > 0;
}

async function scanTranscripts(files, method, args) {
  const hits = new Map();
  async function scan(file, limit, suffix) {
    const tail = await readTail(file, limit, suffix);
    // Parse complete lines, but keep the raw bytes in case a call crosses the short tail boundary.
    const start = tail.length < file.size ? tail.indexOf('\n') + 1 : 0;
    if (hasPendingCall(tail.toString('utf8', start), method, args)) hits.set(file.id, file);
    return tail;
  }
  const tails = await Promise.all(files.map(file => scan(file, SHORT_TAIL_BYTES)));
  // A short hit in one conversation doesn't rule out a deeper hit in another.
  if (hits.size < 2) {
    await Promise.all(files.map((file, i) => {
      if (!hits.has(file.id) && file.size > SHORT_TAIL_BYTES) return scan(file, TAIL_BYTES, tails[i]);
    }));
  }
  return [...hits.values()];
}

export function createClaudeConversationLookup({ homeDir, now = () => Date.now(), retryMs = RETRY_MS } = {}) {
  const projects = join(homeDir, '.claude', 'projects');
  const started = new Map();
  async function find(method, args) {
    const wanted = JSON.parse(JSON.stringify(args ?? {}));
    let misses = new Map();
    for (let attempt = 0; ; attempt++) {
      const files = await recentTranscripts(projects, now());
      // A hit in a truncated candidate list cannot establish who called.
      if (files.length > MAX_FILES) return null;
      const changed = files.filter(file => {
        const prev = misses.get(file.path);
        return !prev || prev.size !== file.size || prev.mtimeMs !== file.mtimeMs || prev.startedAt !== file.startedAt;
      });
      const hits = await scanTranscripts(changed, method, wanted);
      if (hits.length > 1) return null;
      if (hits.length === 1) {
        for (const file of files) { started.delete(file.id); started.set(file.id, file.startedAt); }
        while (started.size > 256) started.delete(started.keys().next().value);
        return hits[0];
      }
      if (attempt >= retryMs.length) return null;
      // Only a complete miss retries. Keep metadata, never transcript contents, between passes.
      misses = new Map(files.map(file => [file.path, file]));
      await new Promise(resolve => setTimeout(resolve, retryMs[attempt]));
    }
  }
  const lookup = async (method, args) => (await find(method, args).catch(() => null))?.id ?? '';
  /**
   * Who asked, in the shape of a host context, for a call that came through the shared desktop connection.
   * Only sessions of the desktop app write a transcript and use that connection, and those stay open after a turn.
   */
  lookup.who = async (method, args, known = '') => {
    const hit = !known && method === 'subagent_wait' ? await find(method, args).catch(() => null) : null;
    const conversationId = known || hit?.id;
    return conversationId ? { conversationId, entrypoint: 'claude-desktop', startedAt: hit?.startedAt ?? started.get(conversationId) ?? 0 } : null;
  };
  return lookup;
}
