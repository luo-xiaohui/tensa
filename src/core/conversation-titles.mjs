import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redactText } from '../shared/redact.mjs';

const CACHE_LIMIT = 500;
const TTL_MS = 10_000;
const SQL_BATCH_SIZE = 200;
// Keep only sanitized strings (including misses), never statements or database handles.
const cache = new Map();

function stamp(path) {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat ? `${stat.mtimeMs}:${stat.size}` : '';
}

function selectTitles(dbPath, ids) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = [];
    for (let i = 0; i < ids.length; i += SQL_BATCH_SIZE) {
      const batch = ids.slice(i, i + SQL_BATCH_SIZE);
      const placeholders = batch.map(() => '?').join(',');
      rows.push(...db.prepare(`SELECT conversation_id, title, preview FROM conversation_summaries
        WHERE conversation_id IN (${placeholders})`).all(...batch));
    }
    return rows;
  } finally {
    db.close();
  }
}

export function readConversationTitles(conversationIds, { homeDir, dbPath } = {}) {
  const titles = new Map();
  try {
    const ids = new Set(conversationIds.filter(id => typeof id === 'string' && id));
    if (!ids.size) return titles;
    dbPath ??= join(homeDir ?? homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
    const main = stamp(dbPath);
    if (!main) return titles;
    const version = main + '/' + stamp(dbPath + '-wal');
    const now = Date.now();
    const missing = [];
    const key = id => dbPath + '\0' + id;
    for (const id of ids) {
      const hit = cache.get(key(id));
      cache.delete(key(id));
      if (hit?.version === version && hit.expires > now) {
        cache.set(key(id), hit);
        if (hit.title) titles.set(id, hit.title);
      } else {
        missing.push(id);
      }
    }
    if (!missing.length) return titles;
    for (const row of selectTitles(dbPath, missing)) {
      const text = redactText(String(row.title || '').trim() || String(row.preview || '').trim());
      if (text) titles.set(row.conversation_id, Array.from(text).slice(0, 120).join(''));
    }
    for (const id of missing) {
      cache.set(key(id), { version, expires: now + TTL_MS, title: titles.get(id) || '' });
      if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
    }
    return titles;
  } catch {
    // Antigravity may be absent, busy or using a different schema; keep any cached hits already resolved.
    return titles;
  }
}
