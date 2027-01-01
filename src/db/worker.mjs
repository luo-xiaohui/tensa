import { matchesQuotaTarget } from '../shared/quota-receipt.mjs';
import { joinTask } from '../shared/task.mjs';
import { readIsolation } from '../shared/memory-isolation.mjs';
import { handoffStorage } from './handoff.mjs';
import { isReservedSystemEvent } from '../shared/handoff-contract.mjs';
import { verificationStorage, publicOverrides } from './verification.mjs';
import { VERIFICATION_SUMMARY_EVENT_ID } from '../shared/verification-contract.mjs';
import { steerStorage, guardSteerItem } from './steer.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, openSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { ensurePrivateDir, LIMITS, QUOTA_FOLLOW_UP_MESSAGE, TERMINAL_RUN_STATUSES, isMigrationBackupName, parseDailyBackupDay } from '../shared/constants.mjs';
import { boundEventPayload, boundEventPayloadJson } from '../shared/event-bounds.mjs';
import { LIVE_RUN_STATUSES, STATUS_PHASES, statusPhaseForRunStatus } from '../shared/status-phase.mjs';
import { redactText } from '../shared/redact.mjs';
import { CURRENT_SCHEMA_VERSION, PROMPT_FULL_MAX_CHARS, runMigrations } from './schema.mjs';

const ordinaryEvent = row => row.type !== 'compact_boundary' && !row.item_id.startsWith('compact_boundary:') && !isReservedSystemEvent({ id: row.item_id, type: row.type });
const LIVE_RUN_STATUS_SQL = LIVE_RUN_STATUSES.map(status => `'${status}'`).join(', ');
const ACTIVE_RUN_STATUS_SQL = `${LIVE_RUN_STATUS_SQL}, 'cancel_unconfirmed'`;
const STALE_TERMINAL_STATUS_RE = /^(?:正在中止|正在停止|等待并发|正在启动|Gemini 仍在运行)/;

function storedPhase(phase, status) {
  return phase === 'compacting' ? statusPhaseForRunStatus(status, phase) : phase;
}

function resolveStoredStatusLine(payloadJson, runStatus) {
  let text = '', phase = '';
  if (payloadJson) {
    try {
      const parsed = JSON.parse(payloadJson);
      text = typeof parsed?.text === 'string' ? parsed.text : '';
      phase = typeof parsed?.phase === 'string' ? parsed.phase : '';
    } catch {}
  }
  if (runStatus === 'cancelled') return '已取消';
  if (runStatus !== 'running' && runStatus !== 'starting' && (phase === 'compacting' || text.includes('正在整理上下文'))) {
    return runStatus === 'completed' ? '已完成' : runStatus === 'interrupted' ? '已停止' : '';
  }
  if (phase === 'verifying' && TERMINAL_RUN_STATUSES.has(runStatus)) text = '';
  if (runStatus === 'interrupted') {
    if (!text || phase === 'cancelling' || phase === 'running' || phase === 'queued' || STALE_TERMINAL_STATUS_RE.test(text)) {
      return '已停止';
    }
  } else if (TERMINAL_RUN_STATUSES.has(runStatus) && (phase === 'cancelling' || STALE_TERMINAL_STATUS_RE.test(text))) {
    return runStatus === 'completed' ? '已完成' : '';
  }
  return text;
}

function enforcePrivateMode(basePath) {
  if (basePath === ':memory:') return;
  chmodSync(basePath, 0o600);
  for (const suffix of ['-wal', '-shm']) {
    try { chmodSync(basePath + suffix, 0o600); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
}

const dbPath = workerData?.dbPath;
const backupsDir = workerData?.backupsDir;
if (!dbPath) {
  throw new Error('db-worker requires workerData.dbPath');
}

if (dbPath !== ':memory:') {
  const dir = dirname(dbPath);
  // A custom database path can live in a shared parent, including cwd.
  if (basename(dir) === 'state') ensurePrivateDir(dir);
  else mkdirSync(dir, { recursive: true, mode: 0o700 });
  // SQLite derives new WAL/SHM modes from the database at open time.
  closeSync(openSync(dbPath, 'a', 0o600));
  enforcePrivateMode(dbPath);
}
if (backupsDir) ensurePrivateDir(backupsDir);

const db = new DatabaseSync(dbPath);
const oldVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
if (oldVersion > CURRENT_SCHEMA_VERSION) {
  try { db.close(); } catch {}
  const err = new Error(
    `Database schema version ${oldVersion} is newer than supported version ${CURRENT_SCHEMA_VERSION}. ` +
    `Refusing to open or modify database.`
  );
  err.code = 'schema-version-too-new';
  err.currentVersion = oldVersion;
  err.supportedVersion = CURRENT_SCHEMA_VERSION;
  throw err;
}
// Configure incremental auto_vacuum on brand-new empty DBs BEFORE WAL creates page 1 (never run blocking VACUUM on open).
if (dbPath !== ':memory:') {
  try {
    const pc = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0);
    if (pc === 0) db.exec('PRAGMA auto_vacuum = INCREMENTAL');
  } catch {}
}
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = NORMAL');
db.exec('PRAGMA busy_timeout = 5000');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA journal_size_limit = 33554432');

async function backupAtomic(dest) {
  const tempDest = `${dest}.tmp-${randomUUID()}`;
  try {
    await backup(db, tempDest);
    chmodSync(tempDest, 0o600);
    renameSync(tempDest, dest);
  } finally {
    rmSync(tempDest, { force: true });
  }
}

// DbClient waits for ready. Gate early messages too, including during the async SQLite backup.
const initialized = Promise.withResolvers();
parentPort.on('message', handleMessage);
const migrationMeta = { oldVersion, targetVersion: CURRENT_SCHEMA_VERSION, backupPath: null };
if (dbPath !== ':memory:' && backupsDir && oldVersion > 0 && oldVersion < CURRENT_SCHEMA_VERSION) {
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '');
  const dest = join(backupsDir, `state-${stamp}-pre-v${CURRENT_SCHEMA_VERSION}.db`);
  await backupAtomic(dest);
  migrationMeta.backupPath = dest;
}
runMigrations(db);
// Normalize only recognized v7 process keys. An unknown key must never
// silently enter the default Antigravity scope.
const oldOwners = db.prepare("SELECT DISTINCT owner_key FROM sessions WHERE instr(owner_key, ':') > 0").all();
const normalizeOwner = db.prepare('UPDATE sessions SET owner_key = ? WHERE owner_key = ?');
for (const { owner_key: key } of oldOwners) {
  const match = /^(codex|claude|agy):[1-9]\d*:[1-9]\d*$/.exec(key);
  if (match) normalizeOwner.run(match[1] === 'agy' ? '' : match[1], key);
}
enforcePrivateMode(dbPath);

const statementCache = new Map();
const MAX_STATEMENTS = 96;

function stmt(sql) {
  const cached = statementCache.get(sql);
  if (cached) {
    statementCache.delete(sql);
    statementCache.set(sql, cached);
    return cached;
  }
  const prepared = db.prepare(sql);
  if (statementCache.size >= MAX_STATEMENTS) statementCache.delete(statementCache.keys().next().value);
  statementCache.set(sql, prepared);
  return prepared;
}

function parseWorktreeReview(raw) {
  if (!raw) return null;
  try {
    const { snapshotHash, files, additions, deletions } = JSON.parse(raw);
    if (typeof snapshotHash !== 'string' || !snapshotHash ||
        ![files, additions, deletions].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
    return { snapshotHash, files, additions, deletions };
  } catch { return null; }
}

/** How the changes reached the source folder. Kept beside the review so that it outlives the worktree. */
function parseWorktreeLanding(raw) {
  try {
    const { mode, by, at, branch = '', from = '', commit = '' } = JSON.parse(raw || '{}').landing || {};
    if (!['apply', 'merge'].includes(mode) || !['agent', 'user', 'panel'].includes(by) || !Number.isSafeInteger(at)) return null;
    const sha = value => /^[0-9a-f]{40,64}$/.test(value) ? value : '';
    return { mode, by, at, branch: String(branch), from: sha(from), commit: sha(commit) };
  } catch { return null; }
}

function escapeLike(str) {
  return String(str).replace(/[\\%_]/g, ch => '\\' + ch);
}

function escapeFtsTrigram(str) {
  return `"${String(str).replace(/"/g, '""')}"`;
}

/**
 * Split text into ~32K UTF-16 code unit chunks WITHOUT splitting surrogate pairs (emojis/supplementary CJK).
 */
function splitUnicodeSafeChunks(text, targetChars = 32_768) {
  const chunks = [];
  let pos = 0;
  let charOffset = 0;
  while (pos < text.length) {
    let end = Math.min(text.length, pos + targetChars);
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xD800 && code <= 0xDBFF) {
        end += 1;
      }
    }
    const slice = text.slice(pos, end);
    chunks.push({ index: chunks.length, charOffset, text: slice });
    charOffset += slice.length;
    pos = end;
  }
  return chunks;
}

/** Slice to at most `max` UTF-16 units without splitting a surrogate pair. */
function sliceUnicodeSafe(text, max) {
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xD800 && code <= 0xDBFF) end -= 1;
  return text.slice(0, end);
}

function upsertSearchDoc(sessionId, { title, summary, toolsMeta }) {
  const existing = stmt('SELECT rowid, title, summary, tools_meta FROM search_docs WHERE session_id = ?').get(sessionId);
  const nextTitle = redactText(title ?? existing?.title ?? '').slice(0, 300);
  const nextSummary = redactText(summary ?? existing?.summary ?? '').slice(0, 1200);
  const nextTools = redactText(toolsMeta ?? existing?.tools_meta ?? '').slice(0, 1200);
  if (existing) {
    stmt('UPDATE search_docs SET title = ?, summary = ?, tools_meta = ? WHERE rowid = ?')
      .run(nextTitle, nextSummary, nextTools, existing.rowid);
  } else {
    stmt('INSERT INTO search_docs(session_id, title, summary, tools_meta) VALUES (?, ?, ?, ?)')
      .run(sessionId, nextTitle, nextSummary, nextTools);
  }
}

const VALID_USAGE_SOURCES = new Set(['reported', 'derived', 'estimated', '']);
const VALID_INSIGHT_DAYS = new Set([0, 7, 30, 90]);
const LAST_USAGE_JSON_MAX_CHARS = 4096;

function normalizeUsageSource(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return VALID_USAGE_SOURCES.has(text) ? text : '';
}

function inferUsageSource({ usageSource, costUsd, inputTokens, cacheReadTokens, cacheCreateTokens, outputTokens, thinkingTokens }) {
  const explicit = normalizeUsageSource(usageSource);
  if (explicit) return explicit;
  if (costUsd != null && Number.isFinite(Number(costUsd))) return 'reported';
  const total = Math.max(0, Number(inputTokens || 0))
    + Math.max(0, Number(cacheReadTokens || 0))
    + Math.max(0, Number(cacheCreateTokens || 0))
    + Math.max(0, Number(outputTokens || 0))
    + Math.max(0, Number(thinkingTokens || 0));
  return total > 0 ? 'derived' : '';
}

function serializeLastUsage(lastUsage, limit = LAST_USAGE_JSON_MAX_CHARS) {
  if (lastUsage == null || lastUsage === '') return '';
  let raw = '';
  if (typeof lastUsage === 'string') {
    raw = lastUsage.trim();
  } else if (typeof lastUsage === 'object') {
    try {
      raw = JSON.stringify(lastUsage);
    } catch {
      return '';
    }
  }
  if (!raw) return '';
  if (raw.length <= limit) return raw;
  if (typeof lastUsage === 'object' && !Array.isArray(lastUsage)) {
    const compact = {};
    for (const [k, v] of Object.entries(lastUsage)) {
      if (typeof v === 'number' || typeof v === 'boolean' || v == null || (typeof v === 'string' && v.length <= 256)) {
        compact[k] = v;
      }
    }
    try {
      const compactJson = JSON.stringify(compact);
      if (compactJson.length <= limit) return compactJson;
    } catch {}
  }
  const preview = JSON.stringify({ truncated: true, preview: raw.slice(0, limit - 48) });
  return preview.length <= limit ? preview : JSON.stringify({ truncated: true });
}

// v8 stores the optional provenance beside the last sample. Keep legacy JSON
// readable and expose only the original sample to lastUsage consumers.
const WINDOW_SOURCES = new Set(['observed', 'persisted', 'family-table', 'fallback']);
function usageSnapshot(raw) {
  const value = parseLastUsage(raw);
  return (WINDOW_SOURCES.has(value?._windowSource) || value?._contextCleared === true) && Object.hasOwn(value, 'sample')
    ? { windowSource: value._windowSource, contextCleared: value._contextCleared, lastUsage: value.sample }
    : { lastUsage: value };
}

function serializeSnapshot(lastUsage, windowSource, contextCleared) {
  if (!contextCleared && !WINDOW_SOURCES.has(windowSource)) return serializeLastUsage(lastUsage);
  const meta = contextCleared ? { _contextCleared: true } : { _windowSource: windowSource };
  const limit = LAST_USAGE_JSON_MAX_CHARS - JSON.stringify({ ...meta, sample: null }).length;
  const sample = parseLastUsage(serializeLastUsage(lastUsage, limit));
  return JSON.stringify({ ...meta, sample });
}

function parseLastUsage(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// SQLite localtime invokes the OS timezone lookup per row on macOS. Use
// V8's cached timezone rules (including DST) and group by the integer day.
const localDay = ms => Math.floor((ms - new Date(ms).getTimezoneOffset() * 60_000) / 86_400_000);
const dayLabel = ms => new Date(localDay(ms) * 86_400_000).toISOString().slice(0, 10);
db.function('local_day', localDay);

function computeCacheHitRatio(inputTokens, cacheReadTokens, cacheCreateTokens) {
  const denom = inputTokens + cacheReadTokens + cacheCreateTokens;
  if (denom <= 0) return 0;
  return Number((cacheReadTokens / denom).toFixed(4));
}

function roundUsd(value) {
  return Number((Number(value) || 0).toFixed(6));
}

function sessionCompactCounts(sessionIds) {
  if (!sessionIds.length) return new Map();
  // Keep the page outermost so even a single-session lookup only visits its runs.
  const rows = stmt(`
    SELECT r.session_id, COUNT(DISTINCT CASE
      WHEN e.item_id LIKE 'compact_boundary:uuid:%' THEN e.item_id
      ELSE e.run_id || ':' || e.item_id END) AS n
    FROM json_each(?) page
    CROSS JOIN runs r ON r.session_id = page.value
    CROSS JOIN events e ON e.run_id = r.run_id
    WHERE e.item_id >= 'compact_boundary:' AND e.item_id < 'compact_boundary;'
    GROUP BY r.session_id
  `).all(JSON.stringify(sessionIds));
  return new Map(rows.map(row => [row.session_id, row.n]));
}

function contextSummary(tokens, window, limit, source, backend, count, windowSource) {
  const pos = v => Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0;
  const used = tokens != null && Number.isFinite(tokens) && tokens >= 0 ? tokens : null;
  const max = pos(window);
  const compact = pos(limit);
  const effMax = compact && max ? Math.min(compact, max) : max || compact;
  return {
    usedTokens: used,
    maxTokens: max,
    ...(max && windowSource ? { windowSource } : {}),
    compactWindow: compact || null,
    compactSource: source || 'none',
    compactEnabled: source === 'disabled' ? false : backend === 'claude' || compact > 0 ? true : null,
    compactCount: Math.floor(pos(count)),
    effectiveMaxTokens: effMax || null,
    usedPercent: used != null && max > 0 ? Number(Math.min(100, (used / max) * 100).toFixed(1)) : null
  };
}

function normalizeUsageRow(row) {
  if (!row) return null;
  const { lastUsage, windowSource, contextCleared } = usageSnapshot(row.last_usage_json);
  return {
    runId: row.run_id,
    sessionId: row.session_id,
    backend: row.backend,
    model: row.model,
    ...(contextCleared && { contextCleared: true }),
    contextTokens: row.context_tokens,
    contextWindow: row.context_window,
    ...(windowSource ? { windowSource } : {}),
    compactWindow: row.compact_window,
    compactSource: row.compact_source,
    compactEnabled: row.compact_source === 'disabled' ? false
      : row.backend === 'claude' || row.compact_window > 0 ? true : null,
    inputTokens: row.input_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheCreateTokens: row.cache_create_tokens,
    outputTokens: row.output_tokens,
    ...(row.thinking_tokens != null ? { thinkingTokens: row.thinking_tokens } : {}),
    cacheTtl: row.cache_ttl,
    costUsd: row.cost_usd,
    speedTps: row.speed_tps ?? null,
    usageSource: row.usage_source || '',
    ...(lastUsage != null ? { lastUsage } : {}),
    updatedAt: row.updated_at
  };
}

function rowIsolation(row) {
  return readIsolation(JSON.parse(row.start_fingerprint_json ?? '{}'), row.backend || row.target_backend);
}

function storedIsolation(id) {
  const row = stmt('SELECT backend, start_fingerprint_json FROM sessions WHERE session_id=?').get(id);
  if (!row) throw Object.assign(new Error('Missing session for receipt.'), { code: 'session-not-found' });
  return rowIsolation(row);
}

function findIdempotentRequest({ operation, key, requestDigest, legacyDigest }) {
  const row = stmt('SELECT * FROM idempotency_keys WHERE operation = ? AND key = ?').get(operation, key);
  const otherOperation = !row && stmt(
    'SELECT operation FROM idempotency_keys WHERE key = ? AND operation != ? LIMIT 1'
  ).get(key, operation);
  const matches = row?.request_digest && (row.request_digest === requestDigest ||
    (legacyDigest && row.request_digest === legacyDigest));
  if (otherOperation || (row && !matches)) {
    throw Object.assign(new Error('This idempotency key already belongs to a different or unverifiable request.'), {
      code: 'idempotency-conflict'
    });
  }
  return row ? { response: { ...JSON.parse(row.response_json), ...storedIsolation(row.session_id) } } : null;
}

function transaction(write) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

// Only the current worker may dispatch the original secret-bearing prompt.
// Durable rows, UI snapshots and panel payloads always use the redacted copy.
const dispatchPrompts = new Map();
function rememberPrompt(item, prompt) {
  if (item.text !== prompt) dispatchPrompts.set(item.itemId, prompt);
  else dispatchPrompts.delete(item.itemId);
}

function requireOriginal(row) {
  if (row.requires_original && !dispatchPrompts.has(row.item_id)) {
    queueError('prompt-unavailable', '原文已脱敏，请编辑后重试。');
  }
}

const queueOrder = 'ORDER BY position ASC, created_at ASC';
function queueSnapshot(sessionId) {
  const queuedFollowUps = stmt(`SELECT * FROM queued_follow_up_items WHERE session_id = ? ${queueOrder}`).all(sessionId)
    .map(r => ({
      itemId: r.item_id, commandId: r.command_id, revision: r.revision, text: r.prompt,
      ...queuedRoute(r.request_digest),
      permission: r.permission, mode: r.mode, notifyParent: Boolean(r.notify_parent),
      ...(JSON.parse(r.error_json || 'null')?.code === 'steer-sending'
        ? { dispatching: true, error: null } : { error: JSON.parse(r.error_json || 'null') }), position: r.position, createdAt: r.created_at, updatedAt: r.updated_at
    }));
  return { queuedFollowUps, queuedFollowUp: queuedFollowUps[0] || null };
}

function queueResult(sessionId, itemId) {
  const { queuedFollowUps: items, queuedFollowUp: head } = queueSnapshot(sessionId);
  return { item: items.find(item => item.itemId === itemId), items, revision: head.revision, text: head.text, error: head.error };
}

function queueError(code, message) {
  throw Object.assign(new Error(message), { code });
}

function checkPrompt(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) queueError('invalid-follow-up', 'A prompt is required.');
  if (prompt.length > 200_000) queueError('queue-too-large', 'Prompt exceeds the 200,000-character limit.');
}

function targetItem(sessionId, itemId, expectedRevision) {
  const row = stmt(`SELECT * FROM queued_follow_up_items WHERE session_id = ? AND (? = '' OR item_id = ?)
    ${queueOrder} LIMIT 1`).get(sessionId, itemId, itemId);
  if (!row) {
    if (stmt('SELECT 1 FROM queued_follow_up_items WHERE session_id = ?').get(sessionId)) {
      queueError('queue-item-not-found', 'The queued item no longer exists.');
    }
    queueError('queue-empty', 'No queued follow-up exists for this session.');
  }
  guardSteerItem(row);
  if (expectedRevision !== undefined && expectedRevision !== row.revision) {
    queueError('queue-revision-mismatch', 'The queued follow-up changed. Refresh before retrying.');
  }
  return row;
}

function holdWake(sessionId, fromRunId, mode, commandId, now) {
  return stmt(`INSERT INTO session_wake_holds(session_id, from_run_id, mode, command_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET
      mode = excluded.mode, command_id = excluded.command_id, updated_at = excluded.updated_at
    RETURNING from_run_id`).get(sessionId, fromRunId, mode, commandId, now, now).from_run_id;
}

function clearHold(sessionId) {
  return stmt('DELETE FROM session_wake_holds WHERE session_id = ? RETURNING from_run_id').get(sessionId)?.from_run_id || '';
}

function releaseIfIdle(sessionId) {
  if (stmt(`SELECT 1 FROM runs WHERE session_id = ? AND status IN (${ACTIVE_RUN_STATUS_SQL})`).get(sessionId)) return '';
  if (stmt('SELECT 1 FROM queued_follow_up_items WHERE session_id = ? AND error_json IS NULL').get(sessionId)) return '';
  return clearHold(sessionId);
}

const HAS_REDACTED_RE = /<redacted(?:-[^>]*)?>/;

function hasRedactedOrTruncated(row) {
  const preview = String(row?.prompt_summary || '');
  const full = String(row?.prompt_full || '');
  const prompt = full || preview;
  const totalChars = Math.max(Number(row?.prompt_chars || 0), prompt.length);
  return totalChars > prompt.length || HAS_REDACTED_RE.test(prompt);
}

function redactStartFingerprint(fp) {
  if (!fp || typeof fp !== 'object' || Array.isArray(fp)) return {};
  const next = { ...fp };
  if (typeof next.systemPrompt === 'string' && next.systemPrompt) {
    next.systemPrompt = redactText(next.systemPrompt);
  }
  return next;
}

// Digest the original request before redaction. Editing or promoting its queue
// item must not change the identity of the caller's original command.
function legacyFollowUpDigest(prompt, permission = '', notifyParent) {
  return createHash('sha256').update(JSON.stringify([prompt, permission, notifyParent !== false])).digest('hex');
}

// v8: keep the route with the original command digest across edits, restarts and retries.
// Unrouted requests retain their original hex digest and legacy matching rules.
function queuedRoute(value) {
  if (!value?.startsWith('{')) return {};
  const { digest, ...modelChange } = JSON.parse(value);
  return { modelChange };
}

function followUpDigest(prompt, permission = '', notifyParent, expectedRunId = null, fallback = null, route = null) {
  if (route) return JSON.stringify({ digest: followUpDigest(prompt, permission, notifyParent, expectedRunId, fallback),
    model: route.model, effort: route.effort });
  return createHash('sha256')
    .update(JSON.stringify([prompt, permission, notifyParent !== false, expectedRunId ?? null, fallback ?? null]))
    .digest('hex');
}

function digestMatchesFollowUp(storedDigest, prompt, permission, notifyParent, expectedRunId = null, fallback = null, route = null) {
  const expected = followUpDigest(prompt, permission, notifyParent, expectedRunId ?? null, fallback ?? null, route);
  if (storedDigest === expected) return true;
  if (!route && expectedRunId == null && fallback == null) {
    return storedDigest === legacyFollowUpDigest(prompt, permission, notifyParent);
  }
  return false;
}

function queuedCommand({ sessionId, commandId, prompt, permission, notifyParent, expectedRunId = null, fallback = null, route = null }) {
  if (!commandId) return null;
  const receipt = stmt('SELECT request_digest, run_id FROM follow_up_receipts WHERE session_id=? AND command_id=?')
    .get(sessionId, commandId);
  if (receipt) {
    if (!digestMatchesFollowUp(receipt.request_digest, prompt, permission, notifyParent, expectedRunId, fallback, route)) {
      queueError('idempotency-conflict', 'Command has different content.');
    }
    return { commandId, runId: receipt.run_id, deduplicated: true };
  }
  const existing = stmt('SELECT item_id, prompt, request_digest FROM queued_follow_up_items WHERE session_id = ? AND command_id = ?')
    .get(sessionId, commandId);
  if (!existing) {
    if (stmt('SELECT 1 FROM steer_deliveries WHERE session_id=? AND command_id=?').get(sessionId, commandId)) {
      queueError('idempotency-conflict', 'Command already belongs to a steer delivery.');
    }
    return null;
  }
  const original = dispatchPrompts.get(existing.item_id);
  const matches = existing.request_digest
    ? digestMatchesFollowUp(existing.request_digest, prompt, permission, notifyParent, expectedRunId, fallback, route)
    : (original !== undefined ? original === prompt : existing.prompt === redactText(prompt));
  if (!matches) {
    queueError('idempotency-conflict', 'This command already has a different prompt.');
  }
  return { ...queueResult(sessionId, existing.item_id), deduplicated: true };
}

function putFollowUp({ sessionId, route = null, prompt, revision = randomUUID(), commandId = '', permission = '',
  mode = 'queue', notifyParent, expectedRunId, fallback = null, promoteFront = false, itemId = '', expectedRevision, fromRunId = '' }, promote) {
  const result = transaction(() => {
    if (prompt && commandId) {
      const existing = queuedCommand({ sessionId, route, commandId, prompt, permission, notifyParent, expectedRunId: expectedRunId ?? null, fallback: fallback ?? null });
      if (existing) return existing;
    }
    const session = stmt('SELECT status FROM sessions WHERE session_id = ?').get(sessionId);
    if (!session || session.status === 'archived') {
      queueError(session ? 'session-archived' : 'session-not-found', 'An open session is required.');
    }
    const now = Date.now();
    if (expectedRunId !== undefined && !stmt(`SELECT 1 FROM runs WHERE session_id=? AND run_id=? AND status IN (${LIVE_RUN_STATUS_SQL})`).get(sessionId, expectedRunId)) {
      queueError('run-mismatch', 'The active run changed before enqueue.');
    }
    const bounds = stmt(`SELECT count(*) AS n, COALESCE(min(position), 0) AS first, COALESCE(max(position), 0) AS last
      FROM queued_follow_up_items WHERE session_id = ?`).get(sessionId);
    const steer = promote || mode === 'steer' || promoteFront;
    if (promote && !prompt) {
      const row = targetItem(sessionId, itemId, expectedRevision);
      requireOriginal(row);
      itemId = row.item_id;
      commandId = row.command_id;
      stmt(`UPDATE queued_follow_up_items SET position = ?, mode = 'steer', revision = ?, error_json = NULL,
        permission = ?, notify_parent = ?, updated_at = ? WHERE item_id = ?`)
        .run(bounds.first - 1, revision, permission || row.permission,
          notifyParent === undefined ? row.notify_parent : Number(Boolean(notifyParent)), now, itemId);
    } else {
      checkPrompt(prompt);
      if (bounds.n >= 20) queueError('queue-full', 'At most 20 follow-ups may be queued per session.');
      itemId = randomUUID();
      const safe = redactText(prompt);
      stmt(`INSERT INTO queued_follow_up_items
        (item_id, session_id, command_id, position, revision, prompt, requires_original, permission, mode, notify_parent, created_at, updated_at, request_digest)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(itemId, sessionId, commandId, steer ? bounds.first - 1 : bounds.last + 1, revision,
          safe, Number(safe !== prompt), permission, steer ? 'steer' : 'queue', Number(notifyParent !== false), now, now,
          commandId || route ? followUpDigest(prompt, permission, notifyParent, expectedRunId ?? null, fallback ?? null, route) : '');
    }
    const queued = queueResult(sessionId, itemId);
    if (steer) {
      const active = stmt(`SELECT run_id FROM runs WHERE session_id = ? AND status IN (${LIVE_RUN_STATUS_SQL})
        ORDER BY turn DESC LIMIT 1`).get(sessionId);
      if (fromRunId && active?.run_id !== fromRunId) {
        queueError('queue-changed', 'The active run ended before steering. Refresh and retry.');
      }
      if (active) queued.wakeHoldFromRunId = holdWake(sessionId, active.run_id, 'steer', commandId, now);
    }
    return queued;
  });
  if (prompt && !result.deduplicated) rememberPrompt(result.item, prompt);
  return result;
}

function wakeBatch(r) {
  return {
    batchId: r.batch_id,
    generation: r.generation,
    runIds: JSON.parse(r.run_ids_json || '[]'),
    runIdsKey: r.run_ids_key,
    mode: r.mode,
    ownerConversationId: r.owner_conv_id,
    autoSingle: Boolean(r.auto_single),
    state: r.state,
    attempts: r.attempts,
    lastError: r.last_error || '',
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

function restoredWakeTransfer(fromRunId, toRunId) {
  const batches = stmt(`SELECT * FROM wake_batches WHERE state='armed'
    AND EXISTS (SELECT 1 FROM json_each(run_ids_json) WHERE value=?)`).all(toRunId);
  return { wakeTransferFromRunId: fromRunId, reboundWakeBatches: batches.map(wakeBatch) };
}

function transferWake(sessionId, fromRunId, toRunId, kind, commandId, now) {
  stmt(`INSERT INTO run_links(from_run_id, to_run_id, session_id, kind, command_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(fromRunId, toRunId, sessionId, kind, commandId, now);
  return rebindWakeBatches(fromRunId, toRunId, now, kind === 'quota_retry' ? sessionId : '');
}

function rebindWakeBatches(fromRunId, toRunId, now, quotaSessionId) {
  // Only native Antigravity sessions can own a push. A wait may have
  // transferred to another conversation since the original dispatch.
  const batches = stmt(`SELECT * FROM wake_batches WHERE state = 'armed'
    AND EXISTS (SELECT 1 FROM json_each(run_ids_json) WHERE value = ?)
    AND (? = '' OR EXISTS (
      SELECT 1 FROM runs r JOIN sessions src ON src.session_id = r.session_id
      JOIN sessions dst ON dst.session_id = ?
      WHERE r.run_id = ? AND src.owner_key = '' AND src.owner_key = dst.owner_key
        AND src.conversation_id = dst.conversation_id AND dst.conversation_id = wake_batches.owner_conv_id
    ))`).all(fromRunId, quotaSessionId, quotaSessionId, fromRunId);
  const update = stmt(`UPDATE wake_batches SET run_ids_json = ?, run_ids_key = ?, mode = ?, generation = generation + 1,
    attempts = 0, last_error = '', updated_at = ? WHERE batch_id = ? RETURNING *`);
  return batches.map(row => {
    const ids = [...new Set(JSON.parse(row.run_ids_json).map(id => id === fromRunId ? toRunId : id))];
    const nextMode = ids.length === 1 ? 'all' : row.mode;
    return wakeBatch(update.get(JSON.stringify(ids), [...ids].sort().join(','), nextMode, now, row.batch_id));
  });
}

const gcSources = [
  { table: 'events', counter: 'deletedEvents' },
  { table: 'output_chunks', counter: 'deletedChunks' },
  { table: 'idempotency_keys', counter: 'deletedKeys' }
].map(({ table, counter }) => ({
  counter,
  after: 0,
  // Decoupled from worktrees: GC never removes worktree/session/run metadata or runs.final_text,
  // so expired historical event/chunk rows can be reclaimed even while worktrees remain pending manual cleanup.
  scan: `SELECT item.rowid AS id, item.run_id,
      ${table === 'idempotency_keys'
        ? 'item.created_at < ? AND (r.run_id IS NULL OR r.ended_at IS NOT NULL)'
        : 'r.ended_at < ?'}
      ${table === 'events' ? `AND item.item_id NOT IN ('${VERIFICATION_SUMMARY_EVENT_ID}',
        'tensa:handoff:v1:summary','tensa:handoff:v1:snapshot','tensa:handoff:v1:origin','tensa:handoff:v1:lineage')
        AND NOT (item.item_id >= 'compact_boundary:' AND item.item_id < 'compact_boundary;')
        AND item.item_id NOT LIKE 'tensa:handoff:v1:changes:%'` : ''}
      AND (r.run_id IS NULL OR r.status NOT IN (${ACTIVE_RUN_STATUS_SQL})) AS expired
    FROM ${table} item
    LEFT JOIN runs r ON r.run_id = item.run_id
    WHERE item.rowid > ? ORDER BY item.rowid LIMIT ?`,
  remove: `DELETE FROM ${table} WHERE rowid = ?`
}));

function collectBatch(cutoff, cap, deadline, totals, finished) {
  let remaining = cap;
  const previews = new Set();
  for (const source of gcSources) {
    if (!remaining || performance.now() >= deadline) break;
    if (finished.has(source)) continue;
    const limit = remaining;
    const rows = stmt(source.scan).all(cutoff, source.after, limit);
    const remove = stmt(source.remove);
    for (const row of rows) {
      if (performance.now() >= deadline) return;
      if (row.expired) {
        if (source.counter === 'deletedChunks' && !previews.has(row.run_id)) {
          stmt("UPDATE runs SET output_state = 'preview_only' WHERE run_id = ? AND output_state != 'preview_only'").run(row.run_id);
          previews.add(row.run_id);
        }
        remove.run(row.id);
        totals[source.counter]++;
        remaining--;
      }
      source.after = row.id;
    }
    if (rows.length < limit) {
      source.after = 0;
      finished.add(source);
    }
  }
}

const SLIM_EVENT_AGE_DAYS = 3;
const SLIM_EVENT_THRESHOLD_CHARS = 2500;
const SLIM_EVENT_TARGET_BYTES = 2048;
const slimCursor = { after: 0 };
const SLIM_EVENTS_SCAN_SQL = `
  SELECT e.rowid AS id, e.type, e.payload_json
  FROM events e
  JOIN runs r ON r.run_id = e.run_id
  WHERE e.rowid > ?
    AND e.type = 'tool_call_update'
    AND length(e.payload_json) > ${SLIM_EVENT_THRESHOLD_CHARS}
    AND r.ended_at IS NOT NULL AND r.ended_at < ?
    AND r.status NOT IN (${ACTIVE_RUN_STATUS_SQL})
  ORDER BY e.rowid ASC
  LIMIT ?
`;
const SLIM_EVENTS_UPDATE_SQL = 'UPDATE events SET payload_json = ? WHERE rowid = ?';

function slimOldToolEventsBatch(slimCutoff, cap, deadline, totals, state) {
  if (state.slimFinished || performance.now() >= deadline) return;
  const rows = stmt(SLIM_EVENTS_SCAN_SQL).all(slimCursor.after, slimCutoff, cap);
  const update = stmt(SLIM_EVENTS_UPDATE_SQL);
  for (const row of rows) {
    if (performance.now() >= deadline) return;
    const slimmed = boundEventPayloadJson(row.type, row.payload_json, { maxBytes: SLIM_EVENT_TARGET_BYTES });
    if (slimmed !== row.payload_json) {
      update.run(slimmed, row.id);
      totals.slimmedEvents++;
    }
    slimCursor.after = row.id;
  }
  if (rows.length < cap) {
    slimCursor.after = 0;
    state.slimFinished = true;
  }
}

function runIncrementalVacuum({ pages = 2000, minFreeRatio = 0.2 } = {}) {
  const autoVacuum = Number(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum ?? 0);
  const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0);
  const freelistBefore = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
  const freeRatio = pageCount > 0 ? freelistBefore / pageCount : 0;
  if (autoVacuum !== 2 || pageCount <= 0 || freelistBefore <= 0 || (minFreeRatio > 0 && freeRatio <= minFreeRatio)) {
    return {
      ran: false,
      autoVacuum,
      pageCount,
      freelistBefore,
      freelistAfter: freelistBefore,
      reclaimedPages: 0
    };
  }
  const maxPages = Math.max(1, Math.floor(Number(pages) || 2000));
  db.exec(`PRAGMA incremental_vacuum(${maxPages})`);
  const freelistAfter = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
  return {
    ran: true,
    autoVacuum,
    pageCount,
    freelistBefore,
    freelistAfter,
    reclaimedPages: Math.max(0, freelistBefore - freelistAfter)
  };
}

const MIGRATION_BACKUP_MAX_AGE_MS = 14 * 86_400_000;
const ORPHAN_TMP_MAX_AGE_MS = 3_600_000;
const INSTALL_BACKUP_MAX_AGE_MS = 7 * 86_400_000;

function loadUniversalInstallOriginals(dir) {
  const refs = new Set();
  const candidates = [
    join(dirname(dir), 'universal-install.json'),
    join(dir, 'universal-install.json')
  ];
  for (const manifestPath of candidates) {
    if (!existsSync(manifestPath)) continue;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      // Fail-safe: if an existing manifest cannot be read/parsed, do not prune any install-* backup dirs.
      return null;
    }
    const files = parsed?.files;
    if (files && typeof files === 'object') {
      for (const entry of Object.values(files)) {
        if (typeof entry?.original !== 'string' || !entry.original) continue;
        refs.add(resolve(entry.original));
        try {
          refs.add(realpathSync(entry.original));
        } catch {}
      }
    }
  }
  return refs;
}

function isInstallDirReferenced(dirPath, referencedPaths) {
  if (!referencedPaths || referencedPaths.size === 0) return false;
  const candidates = [resolve(dirPath)];
  try {
    const real = realpathSync(dirPath);
    if (!candidates.includes(real)) candidates.push(real);
  } catch {}
  for (const ref of referencedPaths) {
    for (const cand of candidates) {
      if (ref === cand || ref.startsWith(cand + sep)) return true;
    }
  }
  return false;
}

function cleanupBackupArtifacts(dir, now = Date.now()) {
  const cleaned = { migrationBackups: 0, tmpFiles: 0, installDirs: 0 };
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return cleaned;
  }

  // 1. Migration backups: always keep newest 1, prune older ones with mtime > 14 days
  try {
    const migrations = [];
    for (const entry of entries) {
      if (!entry.isFile() || !isMigrationBackupName(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      try {
        const st = statSync(fullPath);
        migrations.push({ name: entry.name, fullPath, mtimeMs: st.mtimeMs });
      } catch {}
    }
    migrations.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
    for (let i = 1; i < migrations.length; i++) {
      const item = migrations[i];
      if (now - item.mtimeMs > MIGRATION_BACKUP_MAX_AGE_MS) {
        try {
          unlinkSync(item.fullPath);
          cleaned.migrationBackups++;
        } catch {}
        for (const suffix of ['-wal', '-shm']) {
          try { unlinkSync(`${item.fullPath}${suffix}`); } catch {}
        }
      }
    }
  } catch {}

  // 2. Orphan *.tmp-* files with mtime > 1 hour
  for (const entry of entries) {
    if (!entry.isFile() || !/\.tmp-/.test(entry.name)) continue;
    const fullPath = join(dir, entry.name);
    try {
      const st = statSync(fullPath);
      if (now - st.mtimeMs > ORPHAN_TMP_MAX_AGE_MS) {
        unlinkSync(fullPath);
        cleaned.tmpFiles++;
      }
    } catch {}
  }

  // 3. Unreferenced install-* directories with mtime > 7 days
  try {
    const referencedPaths = loadUniversalInstallOriginals(dir);
    if (referencedPaths !== null) {
      for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.startsWith('install-')) continue;
        const dirPath = join(dir, entry.name);
        try {
          const st = lstatSync(dirPath);
          if (st.isSymbolicLink()) continue;
          if (isInstallDirReferenced(dirPath, referencedPaths)) continue;
          if (now - st.mtimeMs > INSTALL_BACKUP_MAX_AGE_MS) {
            rmSync(dirPath, { recursive: true, force: true });
            cleaned.installDirs++;
          }
        } catch {}
      }
    }
  } catch {}

  return cleaned;
}

const deliveries = steerStorage({ stmt, transaction, targetItem, dispatchPrompts, rememberPrompt,
  queueError, checkPrompt, holdWake, queueResult, followUpDigest });

// A new worker has lost all originals. Infer the flag only for old/steer rows,
// so a literal placeholder in a newly written example remains ordinary text.
transaction(() => {
  stmt(`UPDATE queued_follow_up_items SET requires_original =
    (instr(prompt,'<redacted>')>0 OR prompt GLOB '*<redacted-*>*') WHERE requires_original IS NULL`).run();
  const blocked = stmt(`UPDATE queued_follow_up_items SET error_json=? WHERE error_json IS NULL
    AND requires_original=1 RETURNING session_id`)
    .all(JSON.stringify({ code: 'prompt-unavailable', message: '原文已脱敏，请编辑后重试。' }));
  // A terminal predecessor must not remain deferred behind an undeliverable queue.
  for (const sid of new Set(blocked.map(row => row.session_id))) releaseIfIdle(sid);
});

function pauseQuotaFollowUps(sessionId, now) {
  // Preserve previously failed and in-flight steer items. Only manual retry clears error_json.
  stmt(`UPDATE queued_follow_up_items SET error_json = ?, updated_at = ?
    WHERE session_id = ? AND error_json IS NULL`)
    .run(JSON.stringify({ code: 'backend-quota-cooldown', message: QUOTA_FOLLOW_UP_MESSAGE }), now, sessionId);
}

function pauseIsolationFollowUps(sessionId, now) {
  stmt(`UPDATE queued_follow_up_items SET error_json = ?, updated_at = ?
    WHERE session_id = ? AND error_json IS NULL`)
    .run(JSON.stringify({ code: 'isolation-manually-released', message: '隔离槽位已手动释放，待发指令已暂停。' }), now, sessionId);
}

function pauseStoppedFollowUps(sessionId, now) {
  return stmt(`UPDATE queued_follow_up_items SET error_json = ?, updated_at = ?
    WHERE session_id = ? AND error_json IS NULL`)
    .run(JSON.stringify({ code: 'stopped-by-user', message: '已随停止操作暂停，点「继续」恢复排队。' }), now, sessionId).changes;
}

function writeOutput(runId, safeText) {
  const byteLen = Buffer.byteLength(safeText, 'utf8');
  // Slice preview cleanly without breaking surrogate pairs
  let inlineText = safeText;
  if (byteLen > LIMITS.INLINE_OUTPUT_BYTES) {
    let cut = Math.min(safeText.length, 16_384);
    if (cut > 0 && cut < safeText.length) {
      const c = safeText.charCodeAt(cut - 1);
      if (c >= 0xD800 && c <= 0xDBFF) cut += 1;
    }
    inlineText = safeText.slice(0, cut);
  }

  stmt("UPDATE runs SET final_text=?, output_bytes=?, output_state='full' WHERE run_id=?")
    .run(inlineText, byteLen, runId);
  stmt('DELETE FROM output_chunks WHERE run_id = ?').run(runId);
  if (byteLen > LIMITS.INLINE_OUTPUT_BYTES) {
    const chunks = splitUnicodeSafeChunks(safeText, 32_768);
    const ins = stmt('INSERT INTO output_chunks(run_id, chunk_index, byte_offset, char_length, text) VALUES (?, ?, ?, ?, ?)');
    for (const ch of chunks) {
      // Store exact UTF-16 charOffset + exact UTF-16 char_length (NOT SQLite code-point LENGTH()!)
      ins.run(runId, ch.index, ch.charOffset, ch.text.length, ch.text);
    }
  }
  return byteLen;
}

const verificationStore = verificationStorage({ stmt, transaction, writeOutput });
const handoffStore = handoffStorage({ stmt });

// Keep full prompts out of single-run and session detail payloads.
const RUN_SELECT = `
  SELECT r.run_id, r.session_id, r.turn, r.backend, r.status, r.prompt_summary, r.permission,
         r.clamped_from, r.overridden_json, r.has_images, r.settings_version, r.pid, r.pgid, r.proc_start_time,
         r.final_text, r.output_bytes, r.output_state, r.error_code, r.error_message, r.last_seq,
         r.created_at, r.started_at, r.ended_at,
         LENGTH(r.prompt_full) AS prompt_full_len, r.prompt_chars,
         s.role AS session_role, s.start_fingerprint_json,
         (SELECT payload_json FROM events WHERE run_id = r.run_id AND item_id = 'status_line') AS status_line,
         (SELECT COUNT(*) FROM events WHERE run_id = r.run_id AND type IN ('tool_call', 'tool_call_update')) AS tool_count,
         (SELECT COUNT(*) FROM events WHERE run_id = r.run_id
            AND item_id >= 'compact_boundary:' AND item_id < 'compact_boundary;') AS compact_count
  FROM runs r
  LEFT JOIN sessions s ON s.session_id = r.session_id`;

function runDetail(row, usageRow, { wakeTransfer, includeWakeHold } = {}) {
  return {
    runId: row.run_id,
    ...(row.overridden_json && JSON.parse(row.overridden_json)._route),
    ...(row.overridden_json?.includes('"_verification"') && verificationStore.fields(row.run_id)),
    sessionId: row.session_id,
    turn: row.turn,
    backend: row.backend,
    ...rowIsolation(row),
    role: row.session_role || '',
    ...(wakeTransfer && { wakeTransfer }),
    ...(includeWakeHold && { wakeHeld: !!stmt('SELECT 1 FROM session_wake_holds WHERE from_run_id=?').get(row.run_id) }),
    status: row.status,
    promptSummary: row.prompt_summary,
    // The preview is a 500-char cut: the full prompt is fetched on demand via `runs.prompt`
    promptTruncated: Number(row.prompt_chars || 0) > String(row.prompt_summary || '').length
      || Number(row.prompt_full_len || 0) > String(row.prompt_summary || '').length,
    promptChars: Math.max(Number(row.prompt_chars || 0), String(row.prompt_summary || '').length),
    permission: row.permission,
    clampedFrom: row.clamped_from,
    overridden: publicOverrides(row.overridden_json),
    hasImages: Boolean(row.has_images),
    settingsVersion: row.settings_version,
    pid: row.pid,
    pgid: row.pgid,
    procStartTime: row.proc_start_time,
    finalText: row.final_text,
    outputBytes: row.output_bytes,
    outputState: row.output_state || 'full',
    errorCode: row.error_code,
    errorMessage: row.error_message,
    lastSeq: row.last_seq,
    statusLine: resolveStoredStatusLine(row.status_line, row.status),
    compactCount: row.compact_count,
    toolCount: row.tool_count,
    createdAt: row.created_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    usage: normalizeUsageRow(usageRow)
  };
}

const handlers = {
  readGoalSource: handoffStore.readGoalSource,
  readSessionOrigin: handoffStore.readSessionOrigin,
  readHandoff: handoffStore.readHandoff,
  ...verificationStore.methods,
  getMigrationMeta() { return migrationMeta; },
  ...deliveries.methods,
  health() {
    const ver = db.prepare('SELECT sqlite_version() AS v').get();
    const uv = db.prepare('PRAGMA user_version').get();
    return { ok: true, sqliteVersion: ver.v, schemaVersion: uv.user_version };
  },

  panelBackends({ ownerKey }) {
    return stmt('SELECT DISTINCT backend FROM sessions WHERE owner_key = ?').all(ownerKey).map(row => row.backend);
  },

  ownsTargets({ ownerKey, sessionId, runIds = [], requireRunInSession = false }) {
    if (sessionId && !stmt('SELECT 1 FROM sessions WHERE session_id = ? AND owner_key = ?').get(sessionId, ownerKey)) return false;
    const lookup = stmt('SELECT r.session_id FROM runs r JOIN sessions s ON s.session_id = r.session_id WHERE r.run_id = ? AND s.owner_key = ?');
    return runIds.every(id => {
      const row = typeof id === 'string' && lookup.get(id, ownerKey);
      return !!row && (!requireRunInSession || !sessionId || row.session_id === sessionId);
    });
  },

  getIdempotencyKey(params) {
    return findIdempotentRequest(params);
  },

  getQueuedFollowUp({ sessionId, readyOnly = false }) {
    if (readyOnly) {
      const row = stmt(`SELECT item_id, revision, prompt, requires_original, permission, notify_parent, request_digest FROM queued_follow_up_items
        WHERE session_id = ? AND error_json IS NULL ${queueOrder} LIMIT 1`).get(sessionId);
      if (row?.requires_original && !dispatchPrompts.has(row.item_id)) {
        return { itemId: row.item_id, revision: row.revision, requiresOriginal: true };
      }
      return row && { ...queuedRoute(row.request_digest), itemId: row.item_id, revision: row.revision, permission: row.permission,
        notifyParent: Boolean(row.notify_parent), text: dispatchPrompts.get(row.item_id) ?? row.prompt };
    }
    const snapshot = queueSnapshot(sessionId);
    const head = snapshot.queuedFollowUp;
    return { ...snapshot, ...head, ...(head ? { text: dispatchPrompts.get(head.itemId) ?? head.text } : {}) };
  },

  getWatchRows({ runIds }) {
    const query = stmt(`SELECT r.run_id AS runId, r.session_id AS sessionId, r.backend, r.status,
      r.ended_at AS endedAt, s.owner_key AS ownerKey, s.conversation_id AS conversationId
      FROM runs r JOIN sessions s ON s.session_id = r.session_id WHERE r.run_id = ?`);
    return runIds.map(id => query.get(id)).filter(Boolean);
  },

  recentTerminalConversations({ ownerKey, sinceMs }) {
    const statuses = [...TERMINAL_RUN_STATUSES];
    return stmt(`SELECT DISTINCT s.conversation_id AS conversationId
      FROM runs r JOIN sessions s ON s.session_id = r.session_id
      WHERE s.owner_key = ? AND r.ended_at >= ?
      AND r.status IN (${statuses.map(() => '?').join(',')})`)
      .all(ownerKey, sinceMs, ...statuses);
  },

  listTerminalRunsForConversation({ ownerKey, conversationId, sinceMs, limit = 256 }) {
    const statuses = [...TERMINAL_RUN_STATUSES];
    return stmt(`SELECT r.run_id AS runId, r.status, r.ended_at AS endedAt
      FROM sessions s INDEXED BY idx_sessions_conv JOIN runs r ON r.session_id = s.session_id
      WHERE s.owner_key = ? AND s.conversation_id = ? AND r.ended_at >= ?
      AND r.status IN (${statuses.map(() => '?').join(',')})
      AND NOT EXISTS (SELECT 1 FROM quota_retry_receipts q WHERE q.source_run_id = r.run_id)
      AND (r.status <> 'paused_quota' OR NOT EXISTS (
        SELECT 1 FROM runs n WHERE n.session_id = r.session_id AND n.turn > r.turn))
      AND NOT EXISTS (SELECT 1 FROM session_wake_holds h WHERE h.from_run_id = r.run_id)
      AND NOT EXISTS (SELECT 1 FROM run_links l WHERE l.from_run_id = r.run_id)
      ORDER BY r.ended_at DESC, r.run_id DESC LIMIT ?`)
      .all(ownerKey, conversationId, sinceMs, ...statuses, Math.max(1, Math.trunc(limit)));
  },

  // acceptRun consumes the item and inserts its run in one transaction. An item behind one that paused the queue is not on its way.
  conversationRunState({ ownerKey, conversationId, sinceMs = 0 }) {
    const statuses = [...TERMINAL_RUN_STATUSES];
    const { live } = stmt(`SELECT COUNT(*) AS live
      FROM sessions s INDEXED BY idx_sessions_conv JOIN runs r ON r.session_id = s.session_id
      WHERE s.owner_key = ? AND s.conversation_id = ?
      AND (r.status NOT IN (${statuses.map(() => '?').join(',')})
        OR EXISTS (SELECT 1 FROM session_wake_holds h WHERE h.from_run_id = r.run_id))`)
      .get(ownerKey, conversationId, ...statuses);
    const queue = stmt(`SELECT q.session_id AS sessionId, q.item_id AS itemId, q.revision, q.updated_at AS endedAt,
        json_extract(q.error_json, '$.code') AS code
      FROM sessions s INDEXED BY idx_sessions_conv JOIN queued_follow_up_items q USING (session_id)
      WHERE s.owner_key = ? AND s.conversation_id = ? AND s.status <> 'archived'
        AND CASE WHEN q.error_json IS NULL THEN NOT EXISTS (SELECT 1 FROM queued_follow_up_items p
            WHERE p.session_id = q.session_id AND json_extract(p.error_json, '$.code') IN ('backend-quota-cooldown', 'cwd-write-conflict'))
          ELSE q.updated_at >= ? AND code NOT IN ('steer-sending', 'delivery-unknown', 'stopped-by-user', 'isolation-manually-released') END`)
      .all(ownerKey, conversationId, sinceMs);
    return { live, queued: queue.some(item => !item.code), failures: queue.filter(item => item.code) };
  },

  resolveWaitRuns({ runIds }) {
    // One indexed lookup per hop, one worker round trip for the whole wait.
    const next = stmt(`SELECT to_run_id FROM run_links WHERE from_run_id=?
      ORDER BY created_at DESC, rowid DESC LIMIT 1`);
    const held = stmt('SELECT 1 FROM session_wake_holds WHERE from_run_id=?');
    return runIds.map(original => {
      const seen = new Set();
      let runId = original;
      while (!seen.has(runId)) {
        seen.add(runId);
        const link = next.get(runId);
        if (!link) return { original, runId, held: Boolean(held.get(runId)) };
        runId = link.to_run_id;
      }
      queueError('run-link-cycle', 'Circular run links prevent resolving this wait.');
    });
  },

  listWakeHolds() {
    return stmt('SELECT session_id AS sessionId, from_run_id AS fromRunId, mode, command_id AS commandId FROM session_wake_holds').all();
  },

  releaseWakeHold({ sessionId = '', fromRunId = '' }) {
    return transaction(() => {
      const sid = sessionId || '';
      const fid = fromRunId || '';
      const row = fid
        ? stmt("DELETE FROM session_wake_holds WHERE (? = '' OR session_id = ?) AND from_run_id = ? RETURNING from_run_id").get(sid, sid, fid)
        : stmt('DELETE FROM session_wake_holds WHERE session_id = ? RETURNING from_run_id').get(sid);
      return { releasedWakeFromRunId: row?.from_run_id || '' };
    });
  },

  activeCodexThreads() {
    return stmt(`SELECT DISTINCT backend_session_id AS id FROM sessions s WHERE s.backend='codex'
      AND s.backend_session_id!='' AND (s.status IN ('running','queued','cancel_unconfirmed')
      OR EXISTS (SELECT 1 FROM runs r WHERE r.session_id=s.session_id AND r.status IN (${ACTIVE_RUN_STATUS_SQL}))
      OR EXISTS (SELECT 1 FROM queued_follow_up_items q WHERE q.session_id=s.session_id))`).all().map(row => row.id);
  },

  countWaiting({ exceptSession = '' }) {
    return stmt(`SELECT count(DISTINCT q.session_id) AS n FROM queued_follow_up_items q JOIN sessions s USING (session_id)
      WHERE q.error_json IS NULL AND q.session_id <> ? AND s.status <> 'archived'`).get(exceptSession).n;
  },

  listReadyFollowUps() {
    return stmt(`SELECT DISTINCT q.session_id AS sessionId FROM queued_follow_up_items q JOIN sessions s USING (session_id)
      WHERE s.status NOT IN ('running', 'cancel_unconfirmed', 'archived') AND q.error_json IS NULL`).all();
  },

  getQueuedCommand(params) {
    return queuedCommand(params);
  },

  enqueueFollowUp(params) {
    return putFollowUp(params, false);
  },

  promoteQueuedFollowUp(params) {
    return putFollowUp(params, true);
  },

  updateQueuedFollowUp({ sessionId, itemId, prompt, expectedRevision, revision = randomUUID() }) {
    if (!itemId || !expectedRevision) queueError('invalid-follow-up', 'Item ID and revision required.');
    const result = transaction(() => {
      const row = targetItem(sessionId, itemId, expectedRevision);
      checkPrompt(prompt);
      const safe = redactText(prompt);
      stmt('UPDATE queued_follow_up_items SET prompt = ?, requires_original = ?, revision = ?, updated_at = ? WHERE item_id = ?')
        .run(safe, Number(safe !== prompt), revision, Date.now(), row.item_id);
      return queueResult(sessionId, row.item_id);
    });
    rememberPrompt(result.item, prompt);
    return result;
  },

  cancelQueuedFollowUp({ sessionId, itemId = '', revision = '' }) {
    const removed = [];
    const result = transaction(() => {
      for (const row of stmt("SELECT error_json FROM queued_follow_up_items WHERE session_id=? AND (?='' OR item_id=?)")
        .all(sessionId, itemId, itemId)) guardSteerItem(row, true);
      const rows = stmt(`DELETE FROM queued_follow_up_items WHERE session_id = ?
        AND (? = '' OR item_id = ?) AND (? = '' OR revision = ?) RETURNING item_id`)
        .all(sessionId, itemId, itemId, revision, revision);
      for (const row of rows) removed.push(row.item_id);
      const remainingCount = stmt('SELECT count(*) AS n FROM queued_follow_up_items WHERE session_id = ?').get(sessionId).n;
      return { cancelled: removed.length > 0, remainingCount, releasedWakeFromRunId: releaseIfIdle(sessionId) };
    });
    for (const id of removed) dispatchPrompts.delete(id);
    return result;
  },

  pauseFollowUpsOnStop({ sessionId }) {
    return transaction(() => ({ paused: pauseStoppedFollowUps(sessionId, Date.now()), releasedWakeFromRunId: releaseIfIdle(sessionId) }));
  },

  retryQueuedFollowUp({ sessionId, itemId = '', expectedRevision, revision = randomUUID() }) {
    return transaction(() => {
      const row = targetItem(sessionId, itemId, expectedRevision);
      requireOriginal(row);
      stmt('UPDATE queued_follow_up_items SET revision = ?, error_json = NULL, updated_at = ? WHERE item_id = ?')
        .run(revision, Date.now(), row.item_id);
      // One stop paused the whole queue, so one resume releases it.
      const resumedStop = Boolean(row.error_json) && JSON.parse(row.error_json).code === 'stopped-by-user';
      if (resumedStop) {
        stmt(`UPDATE queued_follow_up_items SET error_json = NULL, updated_at = ?
          WHERE session_id = ? AND json_extract(error_json, '$.code') = 'stopped-by-user'`).run(Date.now(), sessionId);
      }
      return { ...queueResult(sessionId, row.item_id), resumedStop };
    });
  },

  failQueuedFollowUp({ sessionId, itemId = '', revision, code, message }) {
    return transaction(() => {
      const changed = stmt(`UPDATE queued_follow_up_items SET error_json = ?, updated_at = ?
        WHERE session_id = ? AND revision = ? AND (? = '' OR item_id = ?) AND error_json IS NULL`)
        .run(JSON.stringify({ code, message: redactText(message).slice(0, 2000) }), Date.now(), sessionId, revision, itemId, itemId);
      if (changed.changes && code === 'backend-quota-cooldown') pauseQuotaFollowUps(sessionId, Date.now());
      return { releasedWakeFromRunId: releaseIfIdle(sessionId) };
    });
  },

  acceptRun({
    session,
    run,
    idempotencyKey = null,
    idempotencyOperation = 'run',
    idempotencyRequestDigest = null,
    queuedFollowUpRevision = '',
    queuedFollowUpItemId = '',
    wakeHoldFromRunId = '',
    resumeQuotaFromRunId = '',
    linkFromRunId = '',
    linkKind = '',
    commandId = '',
    worktree = null,
    origin = null,
    lineage = null,
    isResume = false,
    forkParentSessionId = '',
    quotaRetry = null
  }) {
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (run.overridden) run.overridden = publicOverrides(JSON.stringify(run.overridden));
      if (idempotencyKey) {
        const dup = findIdempotentRequest({
          operation: idempotencyOperation, key: idempotencyKey, requestDigest: idempotencyRequestDigest
        });
        if (dup) {
          db.exec('COMMIT');
          return { deduplicated: true, response: dup.response };
        }
      }

      if (quotaRetry && quotaRetry.sourceRunId) {
        const receipt = handlers.getQuotaRetryReceipt(quotaRetry);
        if (receipt) {
          const { targetRunId: runId, targetSessionId: sessionId, status } = receipt;
          if (receipt.requestDigest === (quotaRetry.requestDigest || '') &&
              matchesQuotaTarget(receipt, quotaRetry.sourceSessionId, isResume ? session.sessionId : '', forkParentSessionId)) {
            db.exec('COMMIT');
            return {
              deduplicated: true, runId, sessionId, status,
              response: {
                ...readIsolation(receipt, receipt.backend),
                runId, sessionId, status,
                backend: receipt.backend || session.backend,
                turn: receipt.turn,
                effectivePermission: receipt.permission || run.permission,
                ...(receipt.worktreePath ? { worktreePath: receipt.worktreePath } : {}),
                ...(receipt.clampedFrom ? { clampedFrom: receipt.clampedFrom } : {}),
                ...(receipt.overridden ? { overridden: receipt.overridden } : {})
              }
            };
          }
          const err = new Error('A quota retry already exists for this source run with different parameters.');
          err.code = 'quota-retry-conflict';
          err.conflict = { runId, sessionId, status };
          throw err;
        }
      }

      // A new turn or archive can commit while an automatic retry is preparing a worktree.
      if (quotaRetry?.requireLatestPaused) {
        const latest = stmt(`SELECT r.run_id, r.status FROM runs r JOIN sessions s USING (session_id)
          WHERE r.session_id = ? AND s.status <> 'archived' ORDER BY r.turn DESC LIMIT 1`).get(quotaRetry.sourceSessionId);
        if (latest?.run_id !== quotaRetry.sourceRunId || latest.status !== 'paused_quota') {
          throw Object.assign(new Error('原任务已变更，已取消自动继续。'), { code: 'invalid-retry-source' });
        }
      }

      // Atomic fork parent check inside BEGIN IMMEDIATE
      if (forkParentSessionId) {
        const parentRow = stmt('SELECT session_id, status FROM sessions WHERE session_id = ?').get(forkParentSessionId);
        if (!parentRow) {
          const err = new Error(`Parent session "${forkParentSessionId}" not found.`);
          err.code = 'session-not-found';
          throw err;
        }
        if (parentRow.status === 'running' || parentRow.status === 'cancel_unconfirmed') {
          const err = new Error(`Parent session "${forkParentSessionId}" is currently busy (${parentRow.status}).`);
          err.code = 'session-busy';
          throw err;
        }
        const activeParentRun = stmt("SELECT run_id FROM runs WHERE session_id = ? AND status IN ('queued','running','cancelling','cancel_unconfirmed') LIMIT 1").get(forkParentSessionId);
        if (activeParentRun) {
          const err = new Error(`Parent session "${forkParentSessionId}" has an active run (${activeParentRun.run_id}).`);
          err.code = 'session-busy';
          throw err;
        }
      }

      let consumed;
      const targetRevision = queuedFollowUpRevision || '';
      const targetItemId = queuedFollowUpItemId || '';
      if (targetRevision || targetItemId) {
        consumed = stmt(`DELETE FROM queued_follow_up_items WHERE item_id = (
          SELECT item_id FROM queued_follow_up_items WHERE session_id = ?
            AND (? = '' OR revision = ?)
            AND (? = '' OR item_id = ?) AND error_json IS NULL ${queueOrder} LIMIT 1
        ) RETURNING *`).get(session.sessionId, targetRevision, targetRevision, targetItemId, targetItemId);
        if (!consumed) queueError('queue-changed', 'The queued follow-up changed before dispatch.');
      }

      const existingSession = stmt('SELECT session_id, status, turn_count, title FROM sessions WHERE session_id = ?').get(session.sessionId);
      let assignedTurn = run.turn || 1;

      if (existingSession) {
        // Atomic single-writer session lock inside SQLite transaction (prevents concurrent double-resume & cancel_unconfirmed overlap!)
        if (existingSession.status === 'running' || existingSession.status === 'cancel_unconfirmed') {
          const err = new Error(`Session "${session.sessionId}" is busy (${existingSession.status}).`);
          err.code = 'session-busy';
          throw err;
        }
        const activeRun = stmt("SELECT run_id FROM runs WHERE session_id = ? AND status IN ('queued','running','cancelling','cancel_unconfirmed') LIMIT 1").get(session.sessionId);
        if (activeRun) {
          const err = new Error(`Session "${session.sessionId}" already has an active run (${activeRun.run_id}).`);
          err.code = 'session-busy';
          throw err;
        }
        if (existingSession.status === 'archived') {
          const err = new Error(`Session "${session.sessionId}" is archived and cannot be resumed.`);
          err.code = 'session-archived';
          throw err;
        }
        assignedTurn = Number(existingSession.turn_count || 0) + 1;
        stmt("UPDATE worktrees SET review_summary = '' WHERE session_id = ?").run(session.sessionId);
        stmt(`
          UPDATE sessions
          SET status = 'running', latest_status_phase = 'running', permission = ?, turn_count = ?, updated_at = ?,
              title = COALESCE(NULLIF(title, ''), NULLIF(?, ''), title),
              backend_session_id = COALESCE(NULLIF(?, ''), backend_session_id)
          WHERE session_id = ?
        `).run(
          session.permission,
          assignedTurn,
          now,
          session.title ? redactText(session.title).slice(0, 200) : '',
          session.backendSessionId || '',
          session.sessionId
        );
      } else {
        if (isResume) {
          const err = new Error(`Session "${session.sessionId}" not found.`);
          err.code = 'session-not-found';
          throw err;
        }
        assignedTurn = 1;
        stmt(`
          INSERT INTO sessions (
            session_id, backend, role, title, conversation_id, owner_key, cwd, effective_cwd,
            model, effort, permission, backend_session_id, start_fingerprint_json,
            worktree_path, status, latest_status_phase, turn_count, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', 'running', 1, ?, ?)
        `).run(
          session.sessionId,
          session.backend,
          redactText(session.role || ''),
          redactText(session.title || '').slice(0, 200),
          session.conversationId || '',
          session.ownerKey || '',
          session.cwd,
          session.effectiveCwd,
          session.model || '',
          session.effort || '',
          session.permission,
          session.backendSessionId || '',
          JSON.stringify(redactStartFingerprint(session.startFingerprint)),
          session.worktreePath || '',
          now,
          now
        );
      }

      const promptSource = typeof run.promptFull === 'string' ? run.promptFull : (run.promptSummary || '');
      const promptRedacted = redactText(promptSource);
      // Template instructions may start with the same words as the entire original task.
      const promptPreview = (!run.separateSummary && typeof run.promptFull === 'string' && (!run.promptSummary || run.promptFull.startsWith(run.promptSummary))
        ? promptRedacted
        : redactText(run.promptSummary || '')
      ).slice(0, 500);
      const requiresOriginal = promptSource !== promptRedacted ? 1 : 0;
      // Only intact prompts can be replayed. Keep instructions out of the public overrides.
      const parts = !requiresOriginal && promptSource.length <= PROMPT_FULL_MAX_CHARS && run.composition;
      const template = parts ? { templateId: parts.templateId, instructions: parts.instructions } : undefined;
      stmt(`
        INSERT INTO runs (
          run_id, session_id, turn, backend, status, prompt_summary, prompt_full, prompt_chars, requires_original, permission,
          clamped_from, overridden_json, has_images, settings_version, created_at, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        run.runId,
        session.sessionId,
        assignedTurn,
        session.backend,
        run.status || 'queued',
        promptPreview,
        parts ? parts.prompt : sliceUnicodeSafe(promptRedacted, PROMPT_FULL_MAX_CHARS),
        promptRedacted.length,
        requiresOriginal,
        run.permission,
        run.clampedFrom || null,
        JSON.stringify({ ...run.overridden, _template: template, _route: { model: session.model || '', effort: session.effort || '' } }),
        run.hasImages ? 1 : 0,
        run.settingsVersion || 1,
        now,
        now
      );

      if (origin) {
        const src = stmt(`SELECT r.run_id FROM runs r JOIN sessions s ON s.session_id=r.session_id
          WHERE r.session_id=? AND r.run_id=? AND s.turn_count=r.turn AND s.status!='archived'
          AND NOT EXISTS (SELECT 1 FROM queued_follow_up_items WHERE session_id=s.session_id)
          AND NOT EXISTS (SELECT 1 FROM runs WHERE session_id=s.session_id AND status IN (${ACTIVE_RUN_STATUS_SQL}))`)
          .get(origin.sourceSessionId, origin.sourceRunId);
        if (!src) throw Object.assign(new Error('Source changed'), { code: 'handoff-source-busy' });
        const targetManifestHash = worktree?.targetManifestHash;
        if (worktree?.copiedDependencies?.length && !/^[a-f0-9]{64}$/.test(targetManifestHash))
          throw Object.assign(new Error('Missing dependency evidence'), { code: 'handoff-evidence-incomplete' });
        handoffStore.origin(run.runId, targetManifestHash ? { ...origin, targetManifestHash } : origin);
      }
      if (lineage && !origin && !isResume) handoffStore.lineage(run.runId, lineage);
      if (run.verificationPlan) verificationStore.planRun(run.runId, run.verificationPlan, run.status);
      if (worktree) {
        stmt(`
          INSERT OR REPLACE INTO worktrees (
            session_id, repo_common_dir, source_cwd, worktree_path, branch_name,
            base_sha, base_mode, snapshot_ref, snapshot_hash, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          session.sessionId,
          worktree.repoCommonDir,
          worktree.sourceCwd,
          worktree.worktreePath,
          worktree.branchName,
          worktree.baseSha,
          worktree.baseMode,
          worktree.snapshotRef || '',
          worktree.snapshotHash || '',
          worktree.status || 'active',
          now,
          now
        );
      }

      upsertSearchDoc(session.sessionId, {
        title: existingSession?.title || session.title || session.role || session.sessionId,
        summary: run.promptSummary || ''
      });

      const acceptResponse = {
        ...storedIsolation(session.sessionId),
        sessionId: session.sessionId,
        runId: run.runId,
        turn: assignedTurn,
        backend: session.backend,
        status: run.status || 'queued',
        effectivePermission: run.permission,
        ...(run.clampedFrom ? { clampedFrom: run.clampedFrom } : {}),
        ...(run.overridden ? { overridden: run.overridden } : {}),
        ...(session.worktreePath ? { worktreePath: session.worktreePath } : {})
      };

      if (idempotencyKey) {
        stmt(`
          INSERT INTO idempotency_keys (key, operation, request_digest, session_id, run_id, response_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          idempotencyKey,
          idempotencyOperation,
          idempotencyRequestDigest,
          session.sessionId,
          run.runId,
          JSON.stringify(acceptResponse),
          now
        );
      }

      if (consumed?.command_id) {
        const digest = consumed.request_digest || followUpDigest(
          dispatchPrompts.get(consumed.item_id) ?? consumed.prompt, consumed.permission, Boolean(consumed.notify_parent));
        stmt('INSERT INTO follow_up_receipts(session_id, command_id, request_digest, run_id) VALUES (?, ?, ?, ?)')
          .run(session.sessionId, consumed.command_id, digest, run.runId);
      }
      if (quotaRetry && quotaRetry.sourceRunId) {
        stmt(`INSERT INTO quota_retry_receipts
          (source_run_id, source_session_id, target_run_id, target_session_id, request_digest, created_at)
          VALUES (?, ?, ?, ?, ?, ?)`)
          .run(
            quotaRetry.sourceRunId,
            quotaRetry.sourceSessionId || '',
            run.runId,
            session.sessionId,
            quotaRetry.requestDigest || '',
            now
          );
      }

      let wakeTransferFromRunId = '';
      let reboundWakeBatches = [];
      const hold = stmt('SELECT * FROM session_wake_holds WHERE session_id = ?').get(session.sessionId);
      const effectiveLinkFromRunId = linkFromRunId || (quotaRetry?.sourceRunId || '');
      const effectiveLinkKind = linkKind || (quotaRetry?.sourceRunId ? 'quota_retry' : '');
      if (hold || consumed || wakeHoldFromRunId || effectiveLinkFromRunId) {
        wakeTransferFromRunId = hold?.from_run_id || wakeHoldFromRunId || effectiveLinkFromRunId;
        if (wakeTransferFromRunId) {
          const kind = consumed ? (consumed.mode === 'steer' ? 'steer' : 'queued')
            : effectiveLinkKind || hold?.mode || (effectiveLinkFromRunId ? 'quota_retry' : 'queued');
          reboundWakeBatches = transferWake(session.sessionId, wakeTransferFromRunId, run.runId,
            kind, consumed?.command_id || commandId || hold?.command_id || '', now);
          clearHold(session.sessionId);
        }
      }
      // A plain resume takes over push delivery only. Keep historical waits
      // on the original turn (with supersededBy), without creating a run_link.
      if (isResume && resumeQuotaFromRunId && !wakeTransferFromRunId) {
        reboundWakeBatches = rebindWakeBatches(resumeQuotaFromRunId, run.runId, now, session.sessionId);
      }
      if (quotaRetry?.sourceRunId && wakeTransferFromRunId !== quotaRetry.sourceRunId) {
        stmt(`INSERT INTO run_links(from_run_id, to_run_id, session_id, kind, command_id, created_at)
          VALUES (?, ?, ?, 'quota_retry', ?, ?)`).run(quotaRetry.sourceRunId, run.runId, session.sessionId, commandId || '', now);
      }
      db.exec('COMMIT');
      if (consumed) dispatchPrompts.delete(consumed.item_id);
      return { deduplicated: false, response: acceptResponse, reboundWakeBatches, wakeTransferFromRunId,
        ...(!wakeTransferFromRunId && reboundWakeBatches.length && { resumeQuotaFromRunId }) };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  },

  recordProcessLaunch({ runId, pid, pgid, procStartTime, status = 'running' }) {
    return transaction(() => {
      if (!verificationStore.agentLaunch(runId, status)) return { ok: false };
      stmt(`
        UPDATE runs SET pid = ?, pgid = ?, proc_start_time = ?, status = ?
        WHERE run_id = ? AND status IN ('queued', 'running', 'cancelling')
      `).run(pid ?? null, pgid ?? null, procStartTime || '', status, runId);
      return { ok: true };
    });
  },

  updateSessionBackendId({ sessionId, backendSessionId, model, effort, freezeModel = false, expectedRunId = '' }) {
    const promotedModel = effort !== undefined && expectedRunId ? model : model || null;
    const update = stmt(`
      UPDATE sessions
      SET backend_session_id = CASE
            WHEN COALESCE(backend_session_id, '') = '' OR backend_session_id = ?
            THEN COALESCE(NULLIF(?, ''), backend_session_id) ELSE backend_session_id END,
          model = COALESCE(?, model), effort = COALESCE(?, effort),
          start_fingerprint_json = CASE WHEN ? AND backend = 'agy' AND turn_count = 1
            THEN json_set(start_fingerprint_json, '$.model', ?) ELSE start_fingerprint_json END,
          updated_at = ?
      WHERE session_id = ?
      AND (? = '' OR turn_count = (SELECT turn FROM runs WHERE run_id = ? AND session_id = sessions.session_id
        AND status IN (${LIVE_RUN_STATUS_SQL})))
    `).run(backendSessionId || '', backendSessionId || '', promotedModel, effort ?? null, Number(Boolean(freezeModel && model)),
      model || '', Date.now(), sessionId, expectedRunId, expectedRunId);
    if (update.changes && model && expectedRunId) stmt("UPDATE runs SET overridden_json = json_set(COALESCE(overridden_json, '{}'), '$._route.model', ?) WHERE run_id = ? AND session_id = ?")
      .run(model, expectedRunId, sessionId);
    return { ok: true };
  },

  upsertEventsBatch({ items }) {
    if (!Array.isArray(items) || items.length === 0) return { count: 0 };
    if (items.some(ev => isReservedSystemEvent(ev) || isReservedSystemEvent(ev.itemId) || !Number.isSafeInteger(ev.seq) || ev.seq < 0 ||
        (ev.updatedSeq !== undefined && (!Number.isSafeInteger(ev.updatedSeq) || ev.updatedSeq < 0))))
      throw Object.assign(new Error('Reserved verification event'), { code: 'reserved-verification-event' });
    const now = Date.now();
    const insertEvent = stmt(`
      INSERT INTO events (run_id, item_id, seq, updated_seq, type, status, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, item_id) DO UPDATE SET
        updated_seq = excluded.updated_seq,
        type = excluded.type,
        status = excluded.status,
        payload_json = excluded.payload_json,
        updated_at = excluded.updated_at
      WHERE excluded.updated_seq >= events.updated_seq
    `);
    const updatePhase = stmt(`
      UPDATE sessions SET latest_status_phase = ?
      WHERE status = 'running' AND session_id = (
        SELECT r.session_id FROM runs r JOIN sessions s ON s.session_id = r.session_id
        WHERE r.run_id = ? AND r.turn = s.turn_count
      )
    `);
    const updateRunSeq = stmt('UPDATE runs SET last_seq = MAX(last_seq, ?) WHERE run_id = ?');

    db.exec('BEGIN IMMEDIATE');
    try {
      const maxSeqByRun = new Map();
      for (const ev of items) {
        const boundedPayloadJson = ev.payloadJson == null
          ? boundEventPayload(ev.type, ev.payload ?? {}).payloadJson
          : boundEventPayloadJson(ev.type, ev.payloadJson);
        const stored = insertEvent.run(
          ev.runId,
          ev.itemId,
          ev.seq,
          ev.updatedSeq ?? ev.seq,
          ev.type,
          ev.status || '',
          boundedPayloadJson,
          ev.createdAt || now,
          now
        );
        if (stored.changes && ev.itemId === 'status_line') {
          const phase = ev.payload?.phase;
          updatePhase.run(STATUS_PHASES.has(phase) ? phase : 'running', ev.runId);
        }
        const curMax = maxSeqByRun.get(ev.runId) || 0;
        const seqVal = ev.updatedSeq ?? ev.seq;
        if (seqVal > curMax) maxSeqByRun.set(ev.runId, seqVal);
      }
      for (const [runId, seq] of maxSeqByRun.entries()) {
        updateRunSeq.run(seq, runId);
      }
      db.exec('COMMIT');
      return { count: items.length };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  },

  upsertUsage({
    runId, sessionId, backend, model,
    contextTokens, contextWindow, windowSource, compactWindow, compactSource,
    inputTokens, cacheReadTokens, cacheCreateTokens, outputTokens,
    cacheTtl, costUsd, speedTps, thinkingTokens,
    usageSource, lastUsage, updatedAt
  }) {
    const speed = speedTps != null && Number.isFinite(Number(speedTps)) ? Number(speedTps) : null;
    const cost = costUsd != null && Number.isFinite(Number(costUsd)) ? Number(costUsd) : null;
    const resolvedSource = inferUsageSource({
      usageSource,
      costUsd: cost,
      inputTokens,
      cacheReadTokens,
      cacheCreateTokens,
      outputTokens,
      thinkingTokens
    });
    const supplied = typeof compactSource === 'string' ? compactSource.trim() : '';
    const source = compactWindow > 0 && (!supplied || supplied === 'none') ? 'configured' : supplied;
    // Partial updates (e.g. speed only) preserve the sample and its window independently.
    const hasSample = lastUsage != null && lastUsage !== '';
    const hasWindow = contextWindow !== undefined;
    const hasTokens = contextTokens !== undefined;
    const updateSnapshot = hasWindow || hasTokens || hasSample;
    let serializedLastUsage = '';
    if (updateSnapshot) {
      // v8 has nullable columns for both missing and explicitly cleared samples.
      // Mark an explicit reset so an older turn cannot resurface after a speed update.
      const previous = hasWindow && hasSample && contextWindow > 0 ? null
        : stmt('SELECT context_tokens, context_window, last_usage_json FROM usage_metrics WHERE run_id = ?').get(runId);
      const snapshot = usageSnapshot(previous?.last_usage_json);
      const tokens = hasTokens ? contextTokens : previous?.context_tokens;
      const capacity = hasWindow ? contextWindow : previous?.context_window;
      const cleared = tokens == null && capacity == null && (hasTokens || hasWindow || snapshot.contextCleared);
      serializedLastUsage = serializeSnapshot(hasSample ? lastUsage : snapshot.lastUsage,
        hasWindow ? (capacity > 0 ? windowSource : null) : snapshot.windowSource, cleared);
    }
    const ts = updatedAt != null && Number.isFinite(Number(updatedAt)) ? Math.floor(Number(updatedAt)) : Date.now();
    stmt(`
      INSERT INTO usage_metrics (
        run_id, session_id, backend, model,
        context_tokens, context_window, compact_window, compact_source,
        input_tokens, cache_read_tokens, cache_create_tokens, output_tokens,
        cache_ttl, cost_usd, speed_tps, thinking_tokens,
        usage_source, last_usage_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(NULLIF(?, ''), 'none'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        model = COALESCE(NULLIF(excluded.model, ''), usage_metrics.model),
        context_tokens = CASE WHEN ? THEN excluded.context_tokens ELSE usage_metrics.context_tokens END,
        context_window = CASE WHEN ? THEN excluded.context_window ELSE usage_metrics.context_window END,
        compact_window = CASE WHEN ? THEN excluded.compact_window ELSE usage_metrics.compact_window END,
        compact_source = COALESCE(NULLIF(?, ''), usage_metrics.compact_source),
        input_tokens = excluded.input_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        cache_create_tokens = excluded.cache_create_tokens,
        output_tokens = excluded.output_tokens,
        thinking_tokens = COALESCE(excluded.thinking_tokens, usage_metrics.thinking_tokens),
        cache_ttl = COALESCE(NULLIF(excluded.cache_ttl, ''), usage_metrics.cache_ttl),
        cost_usd = COALESCE(excluded.cost_usd, usage_metrics.cost_usd),
        speed_tps = CASE WHEN ? THEN excluded.speed_tps ELSE usage_metrics.speed_tps END,
        usage_source = COALESCE(NULLIF(excluded.usage_source, ''), usage_metrics.usage_source),
        last_usage_json = CASE WHEN ? THEN excluded.last_usage_json ELSE usage_metrics.last_usage_json END,
        updated_at = excluded.updated_at
    `).run(
      runId, sessionId, backend, model || '',
      contextTokens ?? null, contextWindow ?? null,
      source === 'disabled' || source === 'none' ? null : compactWindow ?? null, source,
      inputTokens || 0, cacheReadTokens || 0, cacheCreateTokens || 0, outputTokens || 0,
      cacheTtl || '', cost, speed, thinkingTokens ?? null,
      resolvedSource, serializedLastUsage, ts, Number(hasTokens), Number(hasWindow),
      Number(compactWindow !== undefined || source === 'disabled' || source === 'none'), source,
      Number(speedTps === null || speed !== null), Number(updateSnapshot)
    );
    return { ok: true };
  },

  finalizeRun({ runId, sessionId, status, finalText = '', errorCode = null, errorMessage = null,
    handoff, verification, toolsMeta = '', preserveOutput = false, expectedStatus, expectedBackend = '', pauseFollowUps = false, stopQueue = false }) {
    const now = Date.now();
    const safeText = redactText(finalText || '');
    let byteLen = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!expectedStatus && status === 'cancel_unconfirmed' &&
          !stmt(`SELECT 1 FROM runs WHERE run_id = ? AND session_id = ? AND status IN (${ACTIVE_RUN_STATUS_SQL})`).get(runId, sessionId)) {
        db.exec('COMMIT');
        return { ok: true, updated: false };
      }
      if (expectedStatus) {
        const runRow = stmt('SELECT run_id, session_id, backend, status, turn FROM runs WHERE run_id = ? AND session_id = ?')
          .get(runId, sessionId);
        if (!runRow || runRow.status !== expectedStatus) {
          db.exec('COMMIT');
          return { ok: true, updated: false };
        }
        if (expectedStatus === 'cancel_unconfirmed') {
          if (expectedBackend && runRow.backend !== expectedBackend) {
            db.exec('COMMIT');
            return { ok: true, updated: false };
          }
          const sessRow = stmt('SELECT session_id, backend, status, turn_count FROM sessions WHERE session_id = ?').get(sessionId);
          if (!sessRow || sessRow.status === 'archived' || Number(sessRow.turn_count) !== Number(runRow.turn) ||
              (expectedBackend && sessRow.backend !== expectedBackend)) {
            db.exec('COMMIT');
            return { ok: true, updated: false };
          }
          const otherLive = stmt(`SELECT 1 FROM runs WHERE session_id = ? AND run_id != ? AND status IN (${LIVE_RUN_STATUS_SQL}) LIMIT 1`)
            .get(sessionId, runId);
          if (otherLive) {
            db.exec('COMMIT');
            return { ok: true, updated: false };
          }
        }
      }
      const prior = stmt('SELECT status FROM runs WHERE run_id=? AND session_id=?').get(runId, sessionId);
      const replay = prior && TERMINAL_RUN_STATUSES.has(prior.status) && prior.status !== 'cancel_unconfirmed';
      const transition = replay ? { replay: true } : verificationStore.finish(runId, status, verification, errorCode);
      if (transition?.replay) {
        // A committed write may have lost its reply. Never touch output or a newer queue twice.
        const held = stmt('SELECT 1 FROM session_wake_holds WHERE from_run_id=?').get(runId);
        const saved = stmt('SELECT status,error_code AS errorCode FROM runs WHERE run_id=?').get(runId);
        const next = !held && stmt(`SELECT to_run_id FROM run_links WHERE from_run_id=?
          ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(runId);
        const transfer = next && restoredWakeTransfer(runId, next.to_run_id);
        const queuePaused = saved.status !== 'completed' && !!stmt(`SELECT 1 FROM queued_follow_up_items
          WHERE session_id=? AND json_extract(error_json,'$.code')='stopped-by-user' LIMIT 1`).get(sessionId);
        db.exec('COMMIT');
        return { ok: true, updated: true, ...saved, deferredForFollowUp: !!held, wakeHoldFromRunId: held ? runId : '',
          queuePaused,
          releasedWakeFromRunId: held || transfer ? '' : runId,
          ...(transfer && { transfer: { ...transfer, response: { runId: next.to_run_id } } }) };
      }
      handoffStore.finish(runId, handoff);
      if (transition?.invalidPass) {
        status = 'failed';
        errorCode = errorMessage = 'verify-persistence-failed';
      }
      if (transition?.verifying) preserveOutput = true;
      if ((transition?.verifying || verification) && status !== 'completed') stopQueue = true;
      if (deliveries.recover(runId) && !errorCode) {
        errorCode = 'delivery-unknown';
        errorMessage = '插话投递待核实，未自动重发。';
      }
      const safeError = errorMessage ? redactText(errorMessage).slice(0, 2000) : null;
      if (preserveOutput) {
        stmt(`
          UPDATE runs SET status = ?, error_code = ?, error_message = ?, ended_at = ?
          WHERE run_id = ?
        `).run(status, errorCode, safeError, now, runId);
      } else {
        byteLen = writeOutput(runId, safeText);
        stmt('UPDATE runs SET status=?, error_code=?, error_message=?, ended_at=? WHERE run_id=?')
          .run(status, errorCode, safeError, now, runId);
      }

      // Restart recovery can finalize a run without a live adapter to replace its status line.
      if (TERMINAL_RUN_STATUSES.has(status)) {
        const phase = statusPhaseForRunStatus(status);
        const text = status === 'completed' ? '已完成' : status === 'interrupted' ? '已停止' : '';
        stmt(`UPDATE events SET status = ?, payload_json = ?, updated_at = ?
          WHERE run_id = ? AND item_id = 'status_line' AND
          (status = 'compacting' OR json_extract(payload_json, '$.phase') = 'compacting'
            OR instr(payload_json, '正在整理上下文') > 0)`).run(phase, JSON.stringify({ text, phase }), now, runId);
      }
      const sessionStatus = status === 'completed' ? 'idle' : status;
      const current = stmt(`
        UPDATE sessions SET status = ?, latest_status_phase = ?, updated_at = ?
        WHERE session_id = ? AND turn_count = (SELECT turn FROM runs WHERE run_id = ?)
      `).run(sessionStatus, statusPhaseForRunStatus(status), now, sessionId, runId);

      if ((!preserveOutput || verification) && (safeText || toolsMeta)) {
        upsertSearchDoc(sessionId, {
          summary: safeText.slice(0, 600),
          toolsMeta: toolsMeta || undefined
        });
      }

      let wakeHoldFromRunId = '';
      let releasedWakeFromRunId = '';
      const queuePaused = stopQueue && pauseStoppedFollowUps(sessionId, now) > 0;
      if (current.changes && (pauseFollowUps || TERMINAL_RUN_STATUSES.has(status))) {
        if (pauseFollowUps) {
          pauseIsolationFollowUps(sessionId, now);
          releasedWakeFromRunId = clearHold(sessionId);
        } else {
          if (status === 'paused_quota') pauseQuotaFollowUps(sessionId, now);
          const next = !stopQueue && !['auth_required', 'cancel_unconfirmed', 'paused_quota'].includes(status) &&
            stmt(`SELECT mode, command_id FROM queued_follow_up_items WHERE session_id = ?
              AND error_json IS NULL ${queueOrder} LIMIT 1`).get(sessionId);
          if (next) {
            wakeHoldFromRunId = holdWake(sessionId, runId, next.mode === 'steer' ? 'steer' : 'queued', next.command_id, now);
          } else {
            releasedWakeFromRunId = clearHold(sessionId);
          }
        }
      }
      db.exec('COMMIT');
      return { ok: true, updated: true, ...(transition?.invalidPass && { status, errorCode }), outputBytes: byteLen, deferredForFollowUp: Boolean(wakeHoldFromRunId),
        wakeHoldFromRunId, releasedWakeFromRunId, queuePaused };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  },

  getSession({ sessionId, includeOwnerKey = false, includeLatestRunSummary = false }) {
    const row = stmt('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
    if (!row) return null;
    const worktree = stmt('SELECT * FROM worktrees WHERE session_id = ?').get(sessionId) || null;
    const latestRun = stmt('SELECT * FROM runs WHERE session_id = ? ORDER BY turn DESC LIMIT 1').get(sessionId) || null;
    const startFingerprint = JSON.parse(row.start_fingerprint_json ?? '{}');
    const isolation = readIsolation(startFingerprint, row.backend);
    const forkedFromSessionId = typeof startFingerprint?.forkedFrom === 'string' ? startFingerprint.forkedFrom.trim() : '';
    const parentRow = forkedFromSessionId
      ? stmt('SELECT title, role FROM sessions WHERE session_id = ?').get(forkedFromSessionId) || null
      : null;
    const forkedFromTitle = forkedFromSessionId
      ? (parentRow?.title || parentRow?.role || forkedFromSessionId.slice(-8))
      : '';
    return {
      sessionId: row.session_id,
      backend: row.backend,
      role: row.role,
      hostKind: row.owner_key || 'antigravity',
      ...(includeOwnerKey ? { ownerKey: row.owner_key } : {}),
      title: row.title,
      conversationId: row.conversation_id,
      cwd: row.cwd,
      effectiveCwd: row.effective_cwd,
      model: row.model,
      effort: row.effort,
      permission: row.permission,
      backendSessionId: row.backend_session_id,
      ...isolation,
      startFingerprint: { ...startFingerprint, ...isolation },
      ...(forkedFromSessionId ? { forkedFromSessionId, forkedFromTitle } : {}),
      worktreePath: row.worktree_path,
      worktreeStatus: worktree?.status || '',
      worktreeReview: parseWorktreeReview(worktree?.review_summary),
      worktreeLanding: parseWorktreeLanding(worktree?.review_summary),
      status: row.status,
      latestStatusPhase: storedPhase(row.latest_status_phase, latestRun?.status),
      turnCount: row.turn_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      worktree,
      latestRunId: latestRun?.run_id || null,
      ...(includeLatestRunSummary && latestRun ? { latestRunSummary: {
        runId: latestRun.run_id, status: latestRun.status, turn: latestRun.turn
      } } : {})
    };
  },

  getCompactionBaseline({ sessionId }) {
    const ids = stmt(`
      SELECT DISTINCT e.item_id FROM runs r CROSS JOIN events e ON e.run_id = r.run_id
      WHERE r.session_id = ? AND e.item_id >= 'compact_boundary:uuid:' AND e.item_id < 'compact_boundary:uuid;'
    `).all(sessionId);
    return { count: sessionCompactCounts([sessionId]).get(sessionId) ?? 0, uuids: ids.map(row => row.item_id) };
  },

  getSessionDetail({ sessionId }) {
    const session = handlers.getSession({ sessionId });
    if (!session) return null;
    if (session.worktree) {
      session.readonlyReview = session.permission === 'read-only' && Boolean(handoffStore.readSessionOrigin({ sessionId }));
    }
    const runRows = stmt(`${RUN_SELECT} WHERE r.session_id = ? ORDER BY r.turn ASC`).all(sessionId);
    const metrics = stmt('SELECT * FROM usage_metrics WHERE session_id = ?').all(sessionId);
    const byRun = new Map(metrics.map(row => [row.run_id, row]));
    const runs = runRows.map(row => runDetail(row, byRun.get(row.run_id)));
    const latest = runs.at(-1);
    const contextRun = runs.findLast(run => run.usage?.contextWindow != null || run.usage?.contextTokens != null
      || run.usage?.compactWindow != null || run.usage?.compactSource === 'disabled' || run.usage?.contextCleared);
    const model = latest?.model || latest?.usage?.model;
    const contextModel = contextRun?.model || contextRun?.usage?.model;
    const usage = model && contextModel && model !== contextModel ? null : contextRun?.usage;
    const contextWindow = contextSummary(usage?.contextTokens, usage?.contextWindow, usage?.compactWindow,
      usage?.compactSource, usage?.backend, sessionCompactCounts([sessionId]).get(sessionId), usage?.windowSource);
    return { session: { ...session, contextWindow }, runs, contextWindow, ...queueSnapshot(sessionId) };
  },

  getRun({ runId, includeWakeTransfer = false, includeWakeHold = false }) {
    const row = stmt(`${RUN_SELECT} WHERE r.run_id = ?`).get(runId);
    if (!row) return null;
    let wakeTransfer;
    if (includeWakeTransfer) {
      const link = stmt('SELECT from_run_id FROM run_links WHERE to_run_id=?').get(runId);
      // Push-only quota resumes have no run_link. Reconcile their committed
      // batch snapshot too if acceptRun lost its response.
      const transfer = restoredWakeTransfer(link?.from_run_id || '', runId);
      if (link || transfer.reboundWakeBatches.length) wakeTransfer = transfer;
    }
    const usageRow = stmt('SELECT * FROM usage_metrics WHERE run_id = ?').get(runId) || null;
    return runDetail(row, usageRow, { wakeTransfer, includeWakeHold });
  },

  /** Full (redacted, ≤ PROMPT_FULL_MAX_CHARS) task prompt of one run; legacy rows fall back to the preview. */
  getRunPrompt({ runId }) {
    const row = stmt('SELECT run_id, prompt_summary, prompt_full, prompt_chars, requires_original, overridden_json FROM runs WHERE run_id = ?').get(String(runId || ''));
    if (!row) return null;
    const preview = String(row.prompt_summary || '');
    const full = String(row.prompt_full || '');
    const meta = JSON.parse(row.overridden_json || '{}')._template;
    const prompt = meta ? joinTask(meta.instructions, full) : full || preview;
    const totalChars = Math.max(Number(row.prompt_chars || 0), prompt.length);
    const composition = meta && !row.requires_original && totalChars === prompt.length && { ...meta, prompt: full };
    return {
      runId: row.run_id,
      ...(composition && { composition }),
      prompt,
      truncated: totalChars > prompt.length,
      totalChars,
      legacy: !full && Number(row.prompt_chars || 0) === 0,
      requiresOriginal: Boolean(row.requires_original === 1 || (row.requires_original == null && hasRedactedOrTruncated(row)))
    };
  },

  getQuotaRetryReceipt({ sourceRunId }) {
    const id = String(sourceRunId || '').trim();
    if (!id) return null;
    const row = stmt(`
      SELECT q.source_run_id, q.source_session_id, q.target_run_id, q.target_session_id, q.request_digest, q.created_at,
             r.status AS target_status, r.backend AS target_backend, r.turn AS target_turn,
             r.permission AS target_permission, r.clamped_from AS target_clamped_from,
             r.overridden_json AS target_overridden_json, s.start_fingerprint_json, s.worktree_path AS target_worktree_path
      FROM quota_retry_receipts q
      LEFT JOIN runs r ON r.run_id = q.target_run_id
      LEFT JOIN sessions s ON s.session_id = q.target_session_id
      WHERE q.source_run_id = ?
    `).get(id);
    if (!row) return null;
    const fingerprint = JSON.parse(row.start_fingerprint_json ?? '{}');
    return {
      sourceRunId: row.source_run_id,
      sourceSessionId: row.source_session_id,
      ...readIsolation(fingerprint, row.target_backend),
      forkedFrom: fingerprint.forkedFrom,
      targetRunId: row.target_run_id,
      targetSessionId: row.target_session_id,
      requestDigest: row.request_digest,
      createdAt: row.created_at,
      status: row.target_status || 'unknown',
      backend: row.target_backend || '',
      turn: row.target_turn ?? 1,
      permission: row.target_permission || '',
      clampedFrom: row.target_clamped_from || null,
      overridden: publicOverrides(row.target_overridden_json),
      worktreePath: row.target_worktree_path || ''
    };
  },

  getQuotaRetryChain({ originRunId, maxDepth = 16 }) {
    const startId = String(originRunId || '').trim();
    if (!startId) return [];
    const visited = new Set([startId]);
    const chain = [];
    const runStmt = stmt(`SELECT r.run_id, r.session_id, r.backend, r.turn, r.status, r.error_code, r.error_message,
      r.created_at, s.start_fingerprint_json FROM runs r JOIN sessions s ON s.session_id=r.session_id WHERE r.run_id=?`);
    const linkStmt = stmt(`
      SELECT to_run_id FROM run_links
      WHERE from_run_id = ? AND kind = 'quota_retry'
      ORDER BY created_at DESC LIMIT 1
    `);
    const receiptStmt = stmt('SELECT target_run_id FROM quota_retry_receipts WHERE source_run_id = ?');
    let curId = startId;
    while (curId && chain.length < maxDepth) {
      const r = runStmt.get(curId);
      if (!r) break;
      chain.push({
        ...rowIsolation(r),
        runId: r.run_id,
        sessionId: r.session_id,
        backend: r.backend,
        agentStatus: verificationStore.marker(r.run_id)?.agentStatus ?? r.status,
        turn: r.turn,
        status: r.status,
        errorCode: r.error_code || null,
        errorMessage: r.error_message || null,
        createdAt: r.created_at
      });
      const nextId = receiptStmt.get(curId)?.target_run_id || linkStmt.get(curId)?.to_run_id || '';
      if (!nextId || visited.has(nextId)) break;
      visited.add(nextId);
      curId = nextId;
    }
    return chain;
  },

  getSessionPriorUsageTotals({ sessionId }) {
    const row = stmt(`
      SELECT
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(thinking_tokens), 0) AS thinking_tokens,
        COALESCE(SUM(cache_create_tokens), 0) AS cache_create_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cost_usd), 0) AS cost_usd
      FROM usage_metrics
      WHERE session_id = ?
    `).get(sessionId);
    return {
      inputTokens: Number(row?.input_tokens || 0),
      cacheReadTokens: Number(row?.cache_read_tokens || 0),
      thinkingTokens: Number(row?.thinking_tokens || 0),
      cacheCreateTokens: Number(row?.cache_create_tokens || 0),
      outputTokens: Number(row?.output_tokens || 0),
      costUsd: Number(row?.cost_usd || 0)
    };
  },

  listNonTerminalRuns() {
    return db.prepare(`
      SELECT r.run_id, r.session_id, r.backend, r.status, r.pid, r.pgid, r.proc_start_time,
             s.cwd, s.effective_cwd, s.worktree_path, s.permission
      FROM runs r
      LEFT JOIN sessions s ON s.session_id = r.session_id
      WHERE r.status IN (${ACTIVE_RUN_STATUS_SQL})
    `).all().map(row => ({ ...row, executionPhase: verificationStore.marker(row.run_id)?.executionPhase ?? 'agent' }));
  },

  getGeminiGcProtection() {
    const sessions = db.prepare(`
      SELECT session_id FROM sessions
      WHERE backend = 'gemini-desktop'
        AND status IN ('queued', 'starting', 'running', 'cancelling', 'input_required', 'auth_required', 'cancel_unconfirmed')
      UNION
      SELECT session_id FROM runs
      WHERE backend = 'gemini-desktop' AND status IN (${ACTIVE_RUN_STATUS_SQL})
    `).all();
    const runs = db.prepare(`
      SELECT run_id FROM runs WHERE backend = 'gemini-desktop' AND status = 'cancel_unconfirmed'
    `).all();
    return {
      protectedSessionIds: sessions.map(row => row.session_id),
      protectedRunIds: runs.map(row => row.run_id)
    };
  },

  listSessions({ ownerKey, conversationId = '', status = '', backend = '', query = '', cursor = '', limit = 20, excludeArchived = false, includeCleanedWorktree = false, activeOnly = false, history = false } = {}) {
    let safeLimit = 20;
    if (limit !== undefined && limit !== null && limit !== '') {
      const limStr = String(limit).trim();
      if (!/^\d+$/.test(limStr)) {
        const err = new Error(`Invalid limit: "${limit}"`);
        err.code = 'invalid-limit';
        throw err;
      }
      const parsed = Number(limStr);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        const err = new Error(`Invalid limit: "${limit}"`);
        err.code = 'invalid-limit';
        throw err;
      }
      safeLimit = parsed;
    }
    const cap = Math.min(LIMITS.MAX_LIST_LIMIT, Math.max(1, safeLimit));
    const clauses = [];
    const params = [];

    if (typeof ownerKey === 'string') {
      clauses.push('s.owner_key = ?');
      params.push(ownerKey);
    }
    if (excludeArchived) {
      clauses.push(includeCleanedWorktree
        ? "(s.status != 'archived' OR EXISTS (SELECT 1 FROM worktrees w WHERE w.session_id = s.session_id AND w.status = 'cleaned'))"
        : "s.status != 'archived'");
    }
    if (conversationId) {
      clauses.push('s.conversation_id = ?');
      params.push(conversationId);
    }
    if (status === 'active') {
      clauses.push(`s.status IN (${LIVE_RUN_STATUS_SQL})`);
    } else if (status === 'attention') {
      clauses.push(`(s.status IN ('failed','cancelled','interrupted','input_required','auth_required','cancel_unconfirmed','paused_quota')
        OR (s.status != 'archived' AND s.latest_status_phase IN ('waiting_approval','input_required','auth_required')))`);
    } else if (status === 'completed') {
      clauses.push("s.status = 'idle' AND s.turn_count > 0");
    } else if (status === 'paused_quota') {
      clauses.push(`(s.status = 'paused_quota' OR (s.status = 'failed' AND EXISTS (
        SELECT 1 FROM runs r WHERE r.session_id = s.session_id AND r.turn = s.turn_count
          AND r.error_code IN ('quota-exceeded','backend-quota-cooldown'))))`);
    } else if (status) {
      clauses.push('s.status = ?');
      params.push(status);
    }
    if (backend) {
      clauses.push('s.backend = ?');
      params.push(backend);
    }

    // Keyset cursor ("<updatedAt>:<sessionId>") prevents skip/duplicate drift on concurrent inserts
    let offsetFallback = 0;
    const cursorStr = typeof cursor === 'string' ? cursor.trim() : (cursor === 0 || cursor === null || cursor === undefined ? '' : String(cursor));
    if (cursorStr) {
      if (cursorStr.includes(':')) {
        const idx = cursorStr.indexOf(':');
        const tsStr = cursorStr.slice(0, idx);
        const sid = cursorStr.slice(idx + 1);
        const ts = Number(tsStr);
        if (!/^\d+$/.test(tsStr) || !Number.isSafeInteger(ts) || !sid) {
          const err = new Error(`Invalid keyset cursor: "${cursorStr}"`);
          err.code = 'invalid-cursor';
          throw err;
        }
        clauses.push('(s.updated_at < ? OR (s.updated_at = ? AND s.session_id < ?))');
        params.push(ts, ts, sid);
      } else if (/^\d+$/.test(cursorStr)) {
        const off = Number(cursorStr);
        if (!Number.isSafeInteger(off) || off > 1_000_000) {
          const err = new Error(`Invalid numeric cursor: "${cursorStr}"`);
          err.code = 'invalid-cursor';
          throw err;
        }
        offsetFallback = off;
      } else {
        const err = new Error(`Invalid cursor format: "${cursorStr}"`);
        err.code = 'invalid-cursor';
        throw err;
      }
    }

    const q = String(query || '').trim();
    let joinSearch = '';
    if (q) {
      if ([...q].length >= 3) {
        clauses.push(`s.session_id IN (
          SELECT sd.session_id FROM search_docs sd
          JOIN search_fts ON search_fts.rowid = sd.rowid
          WHERE search_fts MATCH ?
        )`);
        params.push(escapeFtsTrigram(q));
      } else {
        // Apply session filters FIRST via JOIN, then short-term LIKE (fixes 500-row global truncation miss!)
        joinSearch = 'JOIN search_docs sd ON sd.session_id = s.session_id';
        const pat = `%${escapeLike(q)}%`;
        clauses.push("(sd.title LIKE ? ESCAPE '\\' OR sd.summary LIKE ? ESCAPE '\\' OR sd.tools_meta LIKE ? ESCAPE '\\')");
        params.push(pat, pat, pat);
      }
    }

    if (q && history) {
      // Preserve sidebar metadata matches alongside indexed Chinese text.
      const indexed = clauses.pop();
      clauses.push(`(${indexed} OR s.role LIKE ? ESCAPE '\\' OR s.backend LIKE ? ESCAPE '\\'
        OR s.model LIKE ? ESCAPE '\\' OR REPLACE(s.model, '-', ' ') LIKE ? ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM runs rr JOIN events ee ON ee.run_id = rr.run_id
          WHERE rr.session_id=s.session_id AND rr.turn=s.turn_count AND ee.item_id='status_line'
          AND json_extract(ee.payload_json, '$.text') LIKE ? ESCAPE '\\'))`);
      params.push(...Array(5).fill(`%${escapeLike(q)}%`));
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const listSql = `
      WITH active_runs AS (
        SELECT DISTINCT r.session_id FROM runs r
        ${activeOnly ? '' : 'JOIN page s ON s.session_id = r.session_id'}
        WHERE r.status IN (${ACTIVE_RUN_STATUS_SQL})
      ),
      page AS MATERIALIZED (
        SELECT s.* FROM sessions s
        ${activeOnly ? 'JOIN active_runs a ON a.session_id = s.session_id' : ''}
        ${joinSearch}
        ${where}
        ORDER BY s.updated_at DESC, s.session_id DESC
        LIMIT ? OFFSET ?
      ),
      latest_turns AS (
        SELECT r.session_id, MAX(r.turn) AS turn
        FROM page s JOIN runs r ON r.session_id = s.session_id GROUP BY r.session_id
      ),
      latest_runs AS (
        SELECT t.session_id, MIN(r.rowid) AS run_rowid
        FROM latest_turns t JOIN runs r ON r.session_id = t.session_id AND r.turn = t.turn
        GROUP BY t.session_id
      ),
      usage_totals AS (
        SELECT u.session_id, SUM(u.cache_read_tokens) AS total_cache_read,
          SUM(u.cache_create_tokens) AS total_cache_create, SUM(u.input_tokens) AS total_input,
          SUM(u.output_tokens) AS total_output
        FROM page s JOIN usage_metrics u ON u.session_id = s.session_id GROUP BY u.session_id
      ),
      latest_speed AS (
        SELECT u.session_id, u.speed_tps,
          ROW_NUMBER() OVER (PARTITION BY u.session_id ORDER BY r.turn DESC) AS seq
        FROM page s JOIN usage_metrics u ON u.session_id = s.session_id
        JOIN runs r ON r.run_id = u.run_id
        WHERE u.speed_tps IS NOT NULL
      ),
      latest_context AS (
        SELECT u.session_id, u.run_id,
          COALESCE(NULLIF(json_extract(r.overridden_json, '$._route.model'), ''), u.model) AS model,
          ROW_NUMBER() OVER (PARTITION BY u.session_id ORDER BY r.turn DESC) AS seq
        FROM page s JOIN usage_metrics u ON u.session_id = s.session_id
        JOIN runs r ON r.run_id = u.run_id
        WHERE u.context_window IS NOT NULL OR u.context_tokens IS NOT NULL
          OR u.compact_window IS NOT NULL OR u.compact_source = 'disabled'
          OR CASE WHEN json_valid(u.last_usage_json) THEN json_extract(u.last_usage_json, '$._contextCleared') = 1 END
      )
      SELECT s.*, r.run_id AS latest_run_id, r.status AS latest_run_status,
        json_extract(r.overridden_json, '$._verification.hash') AS verification_revision,
        r.last_seq AS latest_run_seq, (SELECT group_concat(revision, ',') FROM queued_follow_up_items WHERE session_id = s.session_id) AS queued_revision,
        a.session_id IS NOT NULL AS has_active_run,
        SUBSTR(COALESCE(NULLIF(r.final_text, ''), NULLIF(r.error_message, ''), r.prompt_summary, ''), 1, 240) AS latest_summary,
        r.started_at AS latest_started_at, r.ended_at AS latest_ended_at,
        CASE WHEN r.status IN (${ACTIVE_RUN_STATUS_SQL})
          THEN (SELECT MAX(ev.updated_at) FROM events ev WHERE ev.run_id = r.run_id) END AS latest_event_at,
        e.payload_json AS latest_status_line_json,
        w.status AS worktree_status, w.branch_name AS worktree_branch, w.review_summary AS worktree_review_summary,
        t.total_cache_read, t.total_cache_create, t.total_input, t.total_output,
        u.context_tokens AS latest_context_tokens, u.context_window AS latest_context_window, u.last_usage_json,
        u.compact_window AS latest_compact_window, u.compact_source AS latest_compact_source, speed.speed_tps AS latest_speed_tps,
        s.start_fingerprint_json, json_extract(s.start_fingerprint_json, '$.forkedFrom') AS forked_from_session_id,
        COALESCE(NULLIF(p.title, ''), NULLIF(p.role, ''), '') AS forked_from_title
      FROM page s
      LEFT JOIN sessions p ON p.session_id = json_extract(s.start_fingerprint_json, '$.forkedFrom')
      LEFT JOIN active_runs a ON a.session_id = s.session_id
      LEFT JOIN latest_runs lr ON lr.session_id = s.session_id
      LEFT JOIN runs r ON r.rowid = lr.run_rowid
      LEFT JOIN events e ON e.run_id = r.run_id AND e.item_id = 'status_line'
      LEFT JOIN worktrees w ON w.session_id = s.session_id
      LEFT JOIN usage_totals t ON t.session_id = s.session_id
      LEFT JOIN latest_speed speed ON speed.session_id = s.session_id AND speed.seq = 1
      LEFT JOIN latest_context lc ON lc.session_id = s.session_id AND lc.seq = 1
      LEFT JOIN usage_metrics current_usage ON current_usage.run_id = r.run_id
      LEFT JOIN usage_metrics u ON u.run_id = lc.run_id AND (
        COALESCE(lc.model, '') = '' OR lc.model = COALESCE(
          NULLIF(json_extract(r.overridden_json, '$._route.model'), ''), NULLIF(current_usage.model, ''), lc.model)
      )
      ORDER BY s.updated_at DESC, s.session_id DESC
    `;
    const rows = (q ? db.prepare(listSql) : stmt(listSql)).all(...params, cap + 1, offsetFallback);
    // The first history page says how many sessions there are in all, whatever is loaded.
    const total = history && !cursorStr ? db.prepare(
      `SELECT COUNT(*) AS n FROM sessions s ${joinSearch} ${status === 'archived' ? where : (where ? `${where} AND s.status != 'archived'` : "WHERE s.status != 'archived'")}`
    ).get(...params).n : null;
    let archivedTotal = null;
    if (!cursorStr) {
      const archivedClauses = ["status = 'archived'"];
      const archivedParams = [];
      if (typeof ownerKey === 'string') {
        archivedClauses.push('owner_key = ?');
        archivedParams.push(ownerKey);
      }
      if (conversationId) {
        archivedClauses.push('conversation_id = ?');
        archivedParams.push(conversationId);
      }
      archivedTotal = stmt(`SELECT COUNT(*) AS n FROM sessions WHERE ${archivedClauses.join(' AND ')}`).get(...archivedParams).n;
    }

    const hasMore = rows.length > cap;
    const sliced = hasMore ? rows.slice(0, cap) : rows;
    const lastRow = sliced.at(-1);
    const counts = sessionCompactCounts(sliced.map(row => row.session_id));
    return {
      sessions: sliced.map(r => {
        const denom = (r.total_cache_read || 0) + (r.total_cache_create || 0) + (r.total_input || 0);
        return {
          sessionId: r.session_id,
          backend: r.backend,
          ...rowIsolation(r),
          hostKind: r.owner_key || 'antigravity',
          role: r.role,
          title: r.title,
          conversationId: r.conversation_id,
          cwd: r.cwd,
          effectiveCwd: r.effective_cwd,
          model: r.model,
          effort: r.effort,
          permission: r.permission,
          ...(r.forked_from_session_id ? {
            forkedFromSessionId: r.forked_from_session_id,
            forkedFromTitle: r.forked_from_title || String(r.forked_from_session_id).slice(-8)
          } : {}),
          worktreePath: r.worktree_path,
          worktreeStatus: r.worktree_status || '',
          worktreeReview: parseWorktreeReview(r.worktree_review_summary),
          worktreeLanding: parseWorktreeLanding(r.worktree_review_summary),
          worktreeBranch: r.worktree_branch || '',
          status: r.status,
          turnCount: r.turn_count,
          latestRunId: r.latest_run_id,
          ...(r.verification_revision && verificationStore.fields(r.latest_run_id, true)),
          latestRunStatus: r.latest_run_status,
          detailRevision: [r.updated_at, r.latest_run_id, r.latest_run_status,
            r.latest_status_phase, r.queued_revision, r.worktree_status, r.worktree_review_summary,
            ...(r.verification_revision ? [r.verification_revision] : [])].join(':'),
          hasActiveRun: Boolean(r.has_active_run),
          latestStatusPhase: storedPhase(r.latest_status_phase, r.latest_run_status),
          latestSummary: r.latest_summary || '',
          latestStatusLine: resolveStoredStatusLine(r.latest_status_line_json, r.latest_run_status),
          latestStartedAt: r.latest_started_at || null,
          latestEndedAt: r.latest_ended_at || null,
          latestEventAt: r.latest_event_at || null,
          cacheHitRatio: denom > 0 ? Number(((r.total_cache_read || 0) / denom).toFixed(3)) : null,
          contextWindow: contextSummary(r.latest_context_tokens, r.latest_context_window, r.latest_compact_window,
            r.latest_compact_source, r.latest_compact_source ? r.backend : null, counts.get(r.session_id), usageSnapshot(r.last_usage_json).windowSource),
          speedTps: r.latest_speed_tps ?? null,
          tokens: {
            input: r.total_input || 0,
            cacheRead: r.total_cache_read || 0,
            cacheCreate: r.total_cache_create || 0,
            output: r.total_output || 0
          },
          createdAt: r.created_at,
          updatedAt: r.updated_at
        };
      }),
      nextCursor: hasMore && lastRow ? `${lastRow.updated_at}:${lastRow.session_id}` : null,
      ...(total !== null && { total }),
      ...(archivedTotal !== null && { archivedTotal })
    };
  },

  readRunSection({ runId, section, itemId = '', offset = 0, limit = 16_384 }) {
    const cap = Math.min(LIMITS.MAX_READ_CHARS, Math.max(256, Number(limit) || 16_384));
    const off = Math.max(0, Number(offset) || 0);
    if (section === 'prompt') {
      const record = handlers.getRunPrompt({ runId });
      if (!record) return { found: false };
      const { prompt, totalChars, truncated, legacy } = record;
      // An arbitrary cursor may point at the low half of an emoji. Resume at the next character.
      const start = /[\uDC00-\uDFFF]/.test(prompt[off]) ? off + 1 : off;
      const text = sliceUnicodeSafe(prompt.slice(start), cap);
      const end = start + text.length;
      return { found: true, text, totalChars, storedChars: prompt.length,
        nextOffset: end < prompt.length ? end : null, truncated, ...(legacy ? { legacy: true } : {}) };
    }
    const run = stmt('SELECT * FROM runs WHERE run_id = ?').get(runId);
    if (!run) {
      return { found: false };
    }

    if (section === 'output') {
      const stats = run.output_state === 'preview_only' ? null : stmt(
        'SELECT COUNT(*) AS c, COALESCE(SUM(CASE WHEN char_length > 0 THEN char_length ELSE LENGTH(text) END), 0) AS total_chars FROM output_chunks WHERE run_id = ?'
      ).get(runId);
      if (!stats || stats.c === 0) {
        const full = run.final_text || '';
        let slice = full.slice(off, off + cap);
        if (slice.length > 1 && off + slice.length < full.length) {
          const lastCode = slice.charCodeAt(slice.length - 1);
          if (lastCode >= 0xD800 && lastCode <= 0xDBFF) {
            slice = slice.slice(0, -1);
          }
        }
        const nextOffset = off + slice.length < full.length ? off + slice.length : null;
        return {
          found: true,
          text: slice,
          totalChars: full.length,
          nextOffset,
          ...(run.output_state === 'preview_only' ? { previewOnly: true, originalOutputBytes: run.output_bytes } : {})
        };
      }
      // Load ONLY chunks overlapping [off, off + cap) using exact UTF-16 char_length (safe for 4-byte emoji!)
      const totalChars = Number(stats.total_chars || 0);
      const endTarget = off + cap;
      const chunks = stmt(`
        SELECT byte_offset AS char_offset, text
        FROM output_chunks
        WHERE run_id = ? AND (byte_offset + CASE WHEN char_length > 0 THEN char_length ELSE LENGTH(text) END) > ? AND byte_offset < ?
        ORDER BY chunk_index ASC
      `).all(runId, off, endTarget);

      let out = '';
      for (const ch of chunks) {
        const relStart = Math.max(0, off - ch.char_offset);
        const relEnd = Math.min(ch.text.length, endTarget - ch.char_offset);
        if (relEnd > relStart) {
          out += ch.text.slice(relStart, relEnd);
        }
      }
      if (out.length > 1 && off + out.length < totalChars) {
        const lastCode = out.charCodeAt(out.length - 1);
        if (lastCode >= 0xD800 && lastCode <= 0xDBFF) {
          out = out.slice(0, -1);
        }
      }
      const nextOffset = off + out.length < totalChars ? off + out.length : null;
      return { found: true, text: out, totalChars, nextOffset };
    }

    if (section === 'steps') {
      const rows = stmt(`
        SELECT item_id, seq, updated_seq, type, status, payload_json, created_at, updated_at
        FROM events
        WHERE run_id = ?
        ORDER BY seq ASC
      `).all(runId);
      const steps = rows.filter(ordinaryEvent).map(r => {
        const payload = JSON.parse(r.payload_json) || {};
        const step = {
          itemId: r.item_id,
          seq: r.seq,
          updatedSeq: r.updated_seq,
          type: r.type,
          status: r.status,
          createdAt: r.created_at,
          updatedAt: r.updated_at
        };
        for (const key of ['durationMs', 'exitCode', 'outputChars']) {
          if (Number.isFinite(payload[key])) step[key] = payload[key];
        }
        for (const key of ['isError', 'argsTruncated']) {
          if (typeof payload[key] === 'boolean') step[key] = payload[key];
        }
        if (typeof payload.name === 'string') step.name = sliceUnicodeSafe(payload.name, 160).toWellFormed();
        if (typeof payload.target === 'string') step.target = sliceUnicodeSafe(payload.target, 160).toWellFormed();
        if (typeof payload.text === 'string') step.textPreview = sliceUnicodeSafe(payload.text, 180).toWellFormed();
        if (step.outputChars === undefined && typeof payload.output === 'string') step.outputChars = payload.output.length;
        return step;
      });
      const serialized = JSON.stringify(steps);
      const slice = sliceUnicodeSafe(serialized.slice(off), cap);
      const nextOffset = off + slice.length < serialized.length ? off + slice.length : null;
      return { found: true, text: slice, totalItems: steps.length, totalChars: serialized.length, nextOffset };
    }

    if (section === 'tool') {
      if (!itemId) return { found: false, error: 'itemId is required for section="tool".' };
      const row = stmt('SELECT * FROM events WHERE run_id = ? AND item_id = ?').get(runId, itemId);
      if (!row || !ordinaryEvent(row)) return { found: false, error: `Tool item "${itemId}" not found.` };
      const serialized = JSON.stringify({
        itemId: row.item_id,
        type: row.type,
        status: row.status,
        payload: JSON.parse(row.payload_json)
      }, null, 2);
      const slice = serialized.slice(off, off + cap);
      const nextOffset = off + slice.length < serialized.length ? off + slice.length : null;
      return { found: true, text: slice, nextOffset };
    }

    return { found: false, error: `Unsupported section: ${section}` };
  },

  getRunEvents({ runId, sinceSeq = 0 }) {
    const rows = stmt(`
      SELECT item_id, seq, updated_seq, type, status, payload_json, created_at, updated_at
      FROM events
      WHERE run_id = ? AND updated_seq > ?
      ORDER BY updated_seq ASC
    `).all(runId, Number(sinceSeq) || 0);
    return rows.filter(ordinaryEvent).map(r => ({
      itemId: r.item_id,
      seq: r.seq,
      updatedSeq: r.updated_seq,
      type: r.type,
      status: r.status,
      payload: JSON.parse(r.payload_json),
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  },

  updateWorktreeReviewSummary({ sessionId, summary, turnCount = null }) {
    const landing = parseWorktreeLanding(stmt('SELECT review_summary FROM worktrees WHERE session_id = ?').get(sessionId)?.review_summary);
    const json = summary || landing ? JSON.stringify({ ...summary, ...(landing && { landing }) }) : '';
    // A slow seal must not resurrect a merged/cleaned worktree or overwrite a later turn.
    const { changes } = stmt(`
      UPDATE worktrees SET review_summary = ?
      WHERE session_id = ? AND status NOT IN ('cleaned', 'merged')
        AND COALESCE(review_summary, '') <> ?
        AND (? IS NULL OR (SELECT turn_count FROM sessions WHERE session_id = ?) = ?)
    `).run(json, sessionId, json, turnCount, sessionId, turnCount);
    return { updated: changes > 0 };
  },

  updateWorktree({ sessionId, status, snapshotRef = null, snapshotHash = null, landing = null }) {
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      const before = stmt('SELECT review_summary FROM worktrees WHERE session_id = ?').get(sessionId)?.review_summary;
      const review = ['cleaned', 'merged'].includes(status) ? null : parseWorktreeReview(before);
      const landed = landing || parseWorktreeLanding(before);
      const summary = review || landed ? JSON.stringify({ ...review, ...(landed && { landing: landed }) }) : '';
      stmt(`
        UPDATE worktrees
        SET status = ?,
            snapshot_ref = COALESCE(?, snapshot_ref),
            snapshot_hash = COALESCE(?, snapshot_hash),
            review_summary = ?,
            updated_at = ?
        WHERE session_id = ?
      `).run(status, snapshotRef, snapshotHash, summary, now, sessionId);
      if (status === 'cleaned') {
        stmt("UPDATE sessions SET status = 'archived', updated_at = ? WHERE session_id = ?")
          .run(now, sessionId);
      }
      db.exec('COMMIT');
      return { ok: true };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  },

  // Include archived sessions and partially recovered records so cleanup cannot
  // mistake a live session with missing worktree metadata for an orphan.
  storageWorktrees() {
    return db.prepare(`
      SELECT w.*, s.title, s.status AS session_status,
        COALESCE(w.session_id, s.session_id) AS sid,
        COALESCE(NULLIF(w.worktree_path, ''), NULLIF(s.worktree_path, '')) AS path,
        EXISTS(SELECT 1 FROM runs r WHERE r.session_id = COALESCE(w.session_id, s.session_id)
          AND r.status IN ('queued', 'starting', 'running', 'cancelling')) AS live,
        EXISTS(SELECT 1 FROM runs r WHERE r.session_id = COALESCE(w.session_id, s.session_id)
          AND r.status = 'cancel_unconfirmed' AND COALESCE(s.status, '') <> 'archived') AS isolated
      FROM worktrees w LEFT JOIN sessions s ON w.session_id = s.session_id
      UNION ALL
      SELECT w.*, s.title, s.status AS session_status,
        s.session_id AS sid,
        NULLIF(s.worktree_path, '') AS path,
        EXISTS(SELECT 1 FROM runs r WHERE r.session_id = s.session_id
          AND r.status IN ('queued', 'starting', 'running', 'cancelling')) AS live,
        EXISTS(SELECT 1 FROM runs r WHERE r.session_id = s.session_id
          AND r.status = 'cancel_unconfirmed' AND COALESCE(s.status, '') <> 'archived') AS isolated
      FROM sessions s LEFT JOIN worktrees w ON w.session_id = s.session_id
      WHERE w.session_id IS NULL AND s.worktree_path <> ''
    `).all();
  },

  listPendingWorktrees({ ownerKey = '', conversationId = '' }) {
    if (typeof ownerKey !== 'string') return [];
    const filter = typeof conversationId === 'string' ? conversationId.trim() : '';
    const rows = stmt(`
      SELECT w.session_id, w.status, w.worktree_path, w.branch_name, w.review_summary, w.updated_at, s.conversation_id
      FROM worktrees w JOIN sessions s ON s.session_id = w.session_id
      WHERE w.status != 'cleaned' AND s.owner_key = ?
      ORDER BY w.updated_at DESC, w.rowid ASC
    `).iterate(ownerKey);
    const pending = [];
    for (const row of rows) {
      if (filter && row.conversation_id?.trim() !== filter) continue;
      const review = parseWorktreeReview(row.review_summary);
      pending.push({
        sessionId: row.session_id, status: row.status, worktreePath: row.worktree_path, branchName: row.branch_name,
        files: review?.files ?? null, additions: review?.additions ?? null, deletions: review?.deletions ?? null,
        updatedAt: row.updated_at
      });
      if (pending.length === 20) break;
    }
    return pending;
  },

  listActiveWorktrees() {
    return stmt("SELECT * FROM worktrees WHERE status != 'cleaned'").all();
  },

  /**
   * Sharded GC using SQLite 3.51.3 compatible subquery DELETE (NEVER DELETE ... LIMIT).
   * Preserves sessions with active worktrees and active/unconfirmed runs.
   */
  runShardedGc({ retentionDays = LIMITS.EVENT_RETENTION_DAYS, slimAfterDays = SLIM_EVENT_AGE_DAYS, batchSize = 500, budgetMs = 150 } = {}) {
    const deadline = performance.now() + Math.max(0, Math.min(150, budgetMs));
    const now = Date.now();
    const cutoff = now - retentionDays * 86_400_000;
    const slimCutoff = now - slimAfterDays * 86_400_000;
    const cap = Math.min(500, Math.max(1, Math.floor(Number(batchSize) || 500)));
    const totals = { deletedEvents: 0, deletedChunks: 0, deletedKeys: 0, slimmedEvents: 0, reclaimedPages: 0 };
    const finished = new Set();
    const slimState = { slimFinished: false };
    db.exec('PRAGMA busy_timeout = 0');
    try {
      for (let batch = 0; batch < 4 && (finished.size < gcSources.length || !slimState.slimFinished) && performance.now() < deadline; batch++) {
        try {
          db.exec('BEGIN IMMEDIATE');
        } catch (err) {
          const primaryCode = err.errcode & 0xff;
          if (primaryCode === 5 || primaryCode === 6) break;
          throw err;
        }
        try {
          collectBatch(cutoff, cap, deadline, totals, finished);
          slimOldToolEventsBatch(slimCutoff, cap, deadline, totals, slimState);
          db.exec('COMMIT');
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          for (const source of gcSources) source.after = 0;
          slimCursor.after = 0;
          throw err;
        }
        gcSources.push(gcSources.shift());
      }
      if (performance.now() < deadline) {
        try {
          const hasActive = stmt(`SELECT 1 FROM runs WHERE status IN (${ACTIVE_RUN_STATUS_SQL}) LIMIT 1`).get();
          if (!hasActive) {
            const vac = runIncrementalVacuum({ pages: 2000, minFreeRatio: 0.2 });
            totals.reclaimedPages = vac.reclaimedPages;
          }
        } catch {}
      }
    } finally {
      db.exec('PRAGMA busy_timeout = 5000');
    }
    return totals;
  },

  reclaimSpace({ pages = 2000, minFreeRatio = 0.2, enableIncremental = false } = {}) {
    const hasActive = stmt(`SELECT 1 FROM runs WHERE status IN (${ACTIVE_RUN_STATUS_SQL}) LIMIT 1`).get();
    if (hasActive) {
      return { ok: false, skipped: true, reason: 'active-runs', reclaimedPages: 0 };
    }
    const autoVacuum = Number(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum ?? 0);
    if (autoVacuum !== 2) {
      if (!enableIncremental) {
        const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0);
        const freelistCount = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
        return {
          ok: true,
          ran: false,
          reason: 'auto-vacuum-not-incremental',
          autoVacuum,
          pageCount,
          freelistBefore: freelistCount,
          freelistAfter: freelistCount,
          reclaimedPages: 0
        };
      }
      const pageCountBefore = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0);
      const freelistBefore = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
      db.exec('PRAGMA auto_vacuum = INCREMENTAL');
      db.exec('VACUUM');
      const pageCountAfter = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0);
      const freelistAfter = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
      return {
        ok: true,
        ran: true,
        convertedToIncremental: true,
        autoVacuum: Number(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum ?? 0),
        pageCount: pageCountAfter,
        freelistBefore,
        freelistAfter,
        reclaimedPages: Math.max(0, pageCountBefore - pageCountAfter, freelistBefore - freelistAfter)
      };
    }
    const vac = runIncrementalVacuum({ pages, minFreeRatio });
    return { ok: true, ...vac };
  },

  async runBackup({ keep = LIMITS.BACKUP_RETENTION_DAYS } = {}) {
    if (!backupsDir) return { ok: false, reason: 'backupsDir not configured' };
    ensurePrivateDir(backupsDir);
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
    const dest = join(backupsDir, `state-${stamp}.db`);
    await backupAtomic(dest);

    const files = readdirSync(backupsDir, { withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => entry.name)
      .sort()
      .reverse();
    const keptDays = new Set();
    for (const file of files) {
      // Preserve historical migration backups (*-pre-*.db) from daily rotation; aged pruning runs below.
      if (isMigrationBackupName(file)) continue;
      const day = parseDailyBackupDay(file);
      if (!day) continue;
      if (keptDays.size < keep && !keptDays.has(day)) {
        keptDays.add(day);
      } else {
        try { unlinkSync(join(backupsDir, file)); } catch {}
        for (const suffix of ['-wal', '-shm']) {
          try { unlinkSync(join(backupsDir, `${file}${suffix}`)); } catch {}
        }
      }
    }
    const cleaned = cleanupBackupArtifacts(backupsDir);
    return { ok: true, backupPath: dest, cleaned };
  },

  renameSession({ sessionId, title }) {
    const safeId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!safeId) throw Object.assign(new Error('sessionId is required.'), { code: 'invalid-params' });
    const rawTitle = typeof title === 'string' ? title.trim() : '';
    if (!rawTitle) throw Object.assign(new Error('Title cannot be empty.'), { code: 'invalid-title' });
    if (rawTitle.length > 200) throw Object.assign(new Error('Title cannot exceed 200 characters.'), { code: 'invalid-title' });
    const safeTitle = redactText(rawTitle).slice(0, 200);
    return transaction(() => {
      const row = stmt('SELECT session_id FROM sessions WHERE session_id = ?').get(safeId);
      if (!row) throw Object.assign(new Error('Session not found.'), { code: 'session-not-found' });
      stmt('UPDATE sessions SET title = ? WHERE session_id = ?').run(safeTitle, safeId);
      upsertSearchDoc(safeId, { title: safeTitle });
      return { ok: true, sessionId: safeId, title: safeTitle };
    });
  },

  deleteSession({ sessionId }) {
    const safeId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!safeId) throw Object.assign(new Error('sessionId is required.'), { code: 'invalid-params' });
    return transaction(() => {
      const row = stmt('SELECT session_id, status, worktree_path FROM sessions WHERE session_id = ?').get(safeId);
      if (!row) throw Object.assign(new Error('Session not found.'), { code: 'session-not-found' });
      const activeRun = stmt(`SELECT 1 FROM runs WHERE session_id = ? AND status IN (${ACTIVE_RUN_STATUS_SQL}) LIMIT 1`).get(safeId);
      if (['queued', 'starting', 'running', 'cancelling', 'cancel_unconfirmed'].includes(row.status) || activeRun) {
        throw Object.assign(new Error('Cannot delete a session while a run is active.'), { code: 'session-active' });
      }
      const hasQueued = stmt('SELECT 1 FROM queued_follow_up_items WHERE session_id = ? LIMIT 1').get(safeId);
      if (hasQueued) {
        throw Object.assign(new Error('Cannot delete a session with queued follow-ups.'), { code: 'session-has-queued-follow-ups' });
      }
      const uncleanedWorktree = stmt("SELECT 1 FROM worktrees WHERE session_id = ? AND status NOT IN ('cleaned', 'archived') LIMIT 1").get(safeId);
      const cleanedWorktree = row.worktree_path
        ? stmt("SELECT 1 FROM worktrees WHERE session_id = ? AND status IN ('cleaned', 'archived') LIMIT 1").get(safeId)
        : null;
      if (uncleanedWorktree || (row.worktree_path && !cleanedWorktree)) {
        throw Object.assign(new Error('Clean up the worktree before deleting this session.'), { code: 'session-has-worktree' });
      }
      const runIds = stmt('SELECT run_id FROM runs WHERE session_id = ?').all(safeId).map(r => r.run_id);
      stmt('DELETE FROM follow_up_receipts WHERE session_id = ?').run(safeId);
      stmt('DELETE FROM queued_follow_up_items WHERE session_id = ?').run(safeId);
      stmt('DELETE FROM steer_deliveries WHERE session_id = ?').run(safeId);
      stmt('DELETE FROM session_wake_holds WHERE session_id = ?').run(safeId);
      stmt('DELETE FROM run_links WHERE session_id = ?').run(safeId);
      stmt('DELETE FROM quota_retry_receipts WHERE source_session_id = ? OR target_session_id = ?').run(safeId, safeId);
      stmt('DELETE FROM idempotency_keys WHERE session_id = ?').run(safeId);
      stmt('DELETE FROM worktrees WHERE session_id = ?').run(safeId);
      stmt('DELETE FROM search_docs WHERE session_id = ?').run(safeId);
      for (const runId of runIds) {
        stmt('DELETE FROM events WHERE run_id = ?').run(runId);
        stmt('DELETE FROM output_chunks WHERE run_id = ?').run(runId);
        stmt('DELETE FROM run_links WHERE from_run_id = ? OR to_run_id = ?').run(runId, runId);
        stmt('DELETE FROM quota_retry_receipts WHERE source_run_id = ? OR target_run_id = ?').run(runId, runId);
      }
      stmt('DELETE FROM runs WHERE session_id = ?').run(safeId);
      stmt('DELETE FROM sessions WHERE session_id = ?').run(safeId);
      return { ok: true, sessionId: safeId, deleted: true };
    });
  },

  setSessionArchived({ sessionId, archived, expectedRunId = '' }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT status FROM sessions WHERE session_id = ?').get(sessionId);
      if (!row) {
        db.exec('COMMIT');
        return { ok: false, error: 'session-not-found', code: 'session-not-found' };
      }
      const liveRun = db.prepare(`SELECT 1 FROM runs WHERE session_id = ? AND status IN (${LIVE_RUN_STATUS_SQL}) LIMIT 1`)
        .get(sessionId);
      const unconfirmedRuns = db.prepare("SELECT run_id FROM runs WHERE session_id = ? AND status = 'cancel_unconfirmed'")
        .all(sessionId);
      const unconfirmed = row.status === 'cancel_unconfirmed' || unconfirmedRuns.length > 0;
      if (['queued', 'starting', 'running', 'cancelling'].includes(row.status) || liveRun || (unconfirmed && archived !== true)) {
        throw Object.assign(new Error('Cannot change archive status while a run is active or cancellation requires explicit confirmation.'), {
          code: 'session-active'
        });
      }
      if (expectedRunId && !unconfirmedRuns.some(run => run.run_id === expectedRunId)) {
        db.exec('COMMIT');
        return { ok: false, updated: false };
      }
      const nextStatus = (archived === undefined || Boolean(archived)) ? 'archived' : 'idle';
      const now = Date.now();
      if (unconfirmed) {
        pauseIsolationFollowUps(sessionId, now);
        // Preserve the cancellation diagnostics and output while resolving the recovery state.
        for (const { run_id } of unconfirmedRuns) {
          verificationStore.finish(run_id, 'interrupted', null, 'isolation-manually-released');
        }
        db.prepare("UPDATE runs SET status = 'interrupted' WHERE session_id = ? AND status = 'cancel_unconfirmed'")
          .run(sessionId);
      }
      db.prepare(`
        UPDATE sessions SET status = ?, updated_at = ?, latest_status_phase = COALESCE(?, latest_status_phase)
        WHERE session_id = ?
      `).run(nextStatus, now, unconfirmed ? statusPhaseForRunStatus('interrupted') : null, sessionId);
      const releasedWakeFromRunId = nextStatus === 'archived' ? clearHold(sessionId) : '';
      db.exec('COMMIT');
      return {
        ok: true, sessionId, status: nextStatus,
        ...(releasedWakeFromRunId ? { releasedWakeFromRunId } : {}),
        ...(unconfirmedRuns.length > 0 && { resolvedRunIds: unconfirmedRuns.map(run => run.run_id) })
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  },

  /**
   * Batch-archive stopped, non-archived sessions, including input_required and auth_required.
   * - unattributedOnly=true: only sessions whose conversation_id is '' or NULL
   * - else conversationId set: only sessions of that conversation
   * - else: every finished, non-archived session
   * A session is NEVER cleared while its own status or ANY of its runs is still active
   * (queued/starting/running/cancelling/cancel_unconfirmed), while it has an uncleaned Worktree,
   * or when the caller lists it in `excludeSessionIds` (in-memory active/starting runs & worktree ops).
   */
  clearFinishedSessions({ ownerKey, conversationId = '', unattributedOnly = false, excludeSessionIds = [], preview = false, expectedDigest } = {}) {
    const ACTIVE = ['queued', 'starting', 'running', 'cancelling', 'cancel_unconfirmed'];
    const activePh = ACTIVE.map(() => '?').join(',');
    const clauses = [
      "s.status != 'archived'",
      "NOT EXISTS (SELECT 1 FROM queued_follow_up_items q WHERE q.session_id = s.session_id)",
      `(COALESCE(s.worktree_path, '') = '' OR EXISTS (
        SELECT 1 FROM worktrees w WHERE w.session_id = s.session_id AND w.status IN ('cleaned', 'archived')
      ))`,
      `s.status NOT IN (${activePh})`,
      `NOT EXISTS (SELECT 1 FROM runs r WHERE r.session_id = s.session_id AND r.status IN (${activePh}))`
    ];
    const params = [...ACTIVE, ...ACTIVE];
    if (ownerKey === 'workbench' && (unattributedOnly === true || (typeof conversationId === 'string' && conversationId.trim()))) {
      clauses.push('1 = 0');
    } else {
      if (typeof ownerKey === 'string') {
        clauses.push('s.owner_key = ?');
        params.push(ownerKey);
      }
      if (unattributedOnly === true) {
        if (typeof ownerKey !== 'string') clauses.push("s.owner_key = ''");
        clauses.push("(s.conversation_id IS NULL OR s.conversation_id = '')");
      } else if (typeof conversationId === 'string' && conversationId.trim()) {
        if (typeof ownerKey !== 'string') clauses.push("s.owner_key = ''");
        clauses.push('s.conversation_id = ?');
        params.push(conversationId.trim());
      }
    }
    const exclude = new Set(
      (Array.isArray(excludeSessionIds) ? excludeSessionIds : [])
        .filter(id => typeof id === 'string' && id)
    );

    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      const rows = db.prepare(`SELECT s.session_id, s.turn_count FROM sessions s WHERE ${clauses.join(' AND ')} ORDER BY s.session_id`)
        .all(...params).filter(row => !exclude.has(row.session_id));
      if (preview || expectedDigest !== undefined) {
        const digest = createHash('sha256').update(JSON.stringify([ownerKey, conversationId, unattributedOnly, rows])).digest('hex');
        if (preview) {
          db.exec('COMMIT');
          return {eligibleCount: rows.length, digest};
        }
        if (digest !== expectedDigest) {
          throw Object.assign(Error('可归档会话已变化，请重新确认。'), {code: 'archive-set-changed'});
        }
      }
      const archiveStmt = db.prepare(
        `UPDATE sessions SET status = 'archived', updated_at = ? WHERE session_id = ? AND status != 'archived' AND status NOT IN (${activePh})`
      );
      const clearedSessionIds = [];
      for (const row of rows) {
        const res = archiveStmt.run(now, row.session_id, ...ACTIVE);
        if (Number(res.changes || 0) > 0) clearedSessionIds.push(row.session_id);
      }
      db.exec('COMMIT');
      return { ok: true, clearedCount: clearedSessionIds.length, clearedSessionIds };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  },

  transferArmedSingleWake({ batchId, expectedGeneration, runId, fromOwner, toOwner }) {
    db.exec('BEGIN IMMEDIATE');
    const reject = reason => {
      db.exec('ROLLBACK');
      return { ok: false, reason };
    };
    try {
      const row = stmt('SELECT * FROM wake_batches WHERE batch_id = ?').get(batchId);
      if (!row || row.owner_conv_id !== fromOwner || row.generation !== expectedGeneration ||
          row.state !== 'armed' || row.auto_single !== 1 || !fromOwner || !runId ||
          typeof toOwner !== 'string' || !toOwner.trim() || toOwner === fromOwner) {
        return reject('source_changed');
      }
      const ids = JSON.parse(row.run_ids_json);
      if (!Array.isArray(ids) || ids.length !== 1 || ids[0] !== runId) return reject('source_changed');
      if (stmt('SELECT 1 FROM session_wake_holds WHERE from_run_id = ? LIMIT 1').get(runId)) {
        return reject('wake_held');
      }
      if (stmt(`SELECT 1 FROM wake_batches AS b, json_each(b.run_ids_json) AS ids
          WHERE b.owner_conv_id = ? AND b.state IN ('armed', 'sending', 'unknown')
            AND ids.value = ? LIMIT 1`).get(toOwner, runId)) {
        return reject('target_conflict');
      }
      const updated = stmt(`UPDATE wake_batches SET owner_conv_id = ?, generation = generation + 1,
        attempts = 0, last_error = '', updated_at = ? WHERE batch_id = ? RETURNING *`)
        .get(toOwner, Date.now(), batchId);
      const batch = wakeBatch(updated);
      db.exec('COMMIT');
      return { ok: true, batch };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  },

  upsertWakeBatch({ batchId, generation = 1, runIds = [], runIdsKey = '', mode = 'all', ownerConversationId = '', autoSingle = false, state = 'armed', attempts = 0, lastError = '', createdAt = Date.now(), updatedAt = Date.now(), suppressBatchIds = [], readyRunIds = runIds }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      // A terminal read may have raced finalizeRun before the manager observed its hold.
      if ((state === 'sending' || state === 'acked') && stmt(`SELECT 1 FROM session_wake_holds
          WHERE from_run_id IN (SELECT value FROM json_each(?)) LIMIT 1`).get(JSON.stringify(readyRunIds))) {
        db.exec('ROLLBACK');
        return { ok: false, deferred: true };
      }
      const changed = db.prepare(`
        INSERT INTO wake_batches (
          batch_id, generation, run_ids_json, run_ids_key, mode, owner_conv_id,
          auto_single, state, attempts, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(batch_id) DO UPDATE SET
          generation = excluded.generation,
          run_ids_json = excluded.run_ids_json,
          run_ids_key = excluded.run_ids_key,
          mode = excluded.mode,
          owner_conv_id = excluded.owner_conv_id,
          auto_single = excluded.auto_single,
          state = excluded.state,
          attempts = excluded.attempts,
          last_error = excluded.last_error,
          updated_at = excluded.updated_at
        WHERE excluded.owner_conv_id = wake_batches.owner_conv_id
          AND (excluded.generation > wake_batches.generation
            OR (excluded.generation = wake_batches.generation AND excluded.run_ids_json = wake_batches.run_ids_json
              AND (wake_batches.state <> 'acked' OR excluded.state = 'acked')))
      `).run(
        batchId,
        generation,
        JSON.stringify(runIds),
        runIdsKey,
        mode,
        ownerConversationId,
        autoSingle ? 1 : 0,
        state,
        attempts,
        String(lastError || '').slice(0, 500),
        createdAt,
        updatedAt
      );
      if (changed.changes !== 1) {
        db.exec('ROLLBACK');
        return { ok: false };
      }
      if (suppressBatchIds.length) {
        const suppress = db.prepare(`
          UPDATE wake_batches SET state = 'suppressed', updated_at = ?
          WHERE batch_id = ? AND owner_conv_id = ? AND auto_single = 1 AND state IN ('armed', 'sending')
        `);
        for (const id of suppressBatchIds) suppress.run(updatedAt, id, ownerConversationId);
      }
      db.exec('COMMIT');
      return { ok: true };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  },

  listWakeBatches({ states = ['armed', 'sending', 'failed'], ownerConversationId = '', afterBatchId = null } = {}) {
    const safeStates = Array.isArray(states) && states.length ? states : ['armed'];
    const placeholders = safeStates.map(() => '?').join(',');
    const params = [...safeStates];
    let where = `state IN (${placeholders})`;
    if (ownerConversationId) {
      where += ' AND owner_conv_id = ?';
      params.push(ownerConversationId);
    }
    const paging = typeof afterBatchId === 'string';
    if (paging) {
      where += ' AND batch_id > ?';
      params.push(afterBatchId);
    }
    const order = paging ? 'batch_id ASC LIMIT 200' : 'created_at ASC';
    const rows = db.prepare(`SELECT * FROM wake_batches WHERE ${where} ORDER BY ${order}`).all(...params);
    return rows.map(wakeBatch);
  },

  getUsageInsights({ days = 30, backend = '', hostKind = '' } = {}) {
    const parsedDays = Number(days);
    const normalizedDays = Number.isInteger(parsedDays) && VALID_INSIGHT_DAYS.has(parsedDays) ? parsedDays : 30;
    const untilMs = Date.now();
    const today = new Date(untilMs);
    const sinceMs = normalizedDays === 0 ? 0
      : new Date(today.getFullYear(), today.getMonth(), today.getDate() - normalizedDays + 1).getTime();
    const safeBackend = typeof backend === 'string' ? backend.trim() : '';
    const safeHostKind = typeof hostKind === 'string' ? hostKind.trim() : '';

    // Preserve the sample timestamp whenever usage is available. A missing sample still counts at the
    // run's last lifecycle timestamp, with zero tokens and unknown cost.
    const clauses = [];
    const params = [sinceMs, untilMs];
    if (safeBackend) {
      clauses.push('r.backend = ?');
      params.push(safeBackend);
    }
    if (safeHostKind) {
      clauses.push("COALESCE(s.owner_key, '') = ?");
      params.push(safeHostKind === 'antigravity' ? '' : safeHostKind);
    }

    // Separate the disjoint date ranges to use idx_usage_updated and
    // idx_runs_activity. For all history a single scan is cheaper.
    const sample = range => `
      SELECT r.session_id AS sid, r.backend AS backend, u.model AS model,
        COALESCE(u.updated_at, r.ended_at, r.started_at, r.created_at) AS ts,
        MAX(0,COALESCE(u.input_tokens,0)) AS inp, MAX(0,COALESCE(u.cache_read_tokens,0)) AS cached,
        MAX(0,COALESCE(u.cache_create_tokens,0)) AS created, MAX(0,COALESCE(u.output_tokens,0)) AS out,
        MAX(0,COALESCE(u.thinking_tokens,0)) AS thinking, u.cost_usd AS cost, u.cache_ttl LIKE '%1h%' AS longcache, TRIM(u.usage_source) AS source,
        COALESCE(json_extract(r.overridden_json,'$._verification.agentStatus'),r.status) AS status, CASE WHEN r.ended_at > r.started_at THEN r.ended_at - r.started_at ELSE 0 END AS dur
      FROM runs r LEFT JOIN usage_metrics u ON u.run_id = r.run_id
      ${safeHostKind ? 'JOIN sessions s ON s.session_id = r.session_id' : ''}
      WHERE ${[range, ...clauses].join(' AND ')}`;
    const orphanClauses = ['r.run_id IS NULL', 'u.updated_at BETWEEN ? AND ?'];
    const orphanParams = [sinceMs, untilMs];
    if (safeBackend) {
      orphanClauses.push('u.backend = ?');
      orphanParams.push(safeBackend);
    }
    const orphanSample = !safeHostKind ? ` UNION ALL
      SELECT u.session_id AS sid, u.backend AS backend, u.model AS model,
        u.updated_at AS ts,
        MAX(0,COALESCE(u.input_tokens,0)) AS inp, MAX(0,COALESCE(u.cache_read_tokens,0)) AS cached,
        MAX(0,COALESCE(u.cache_create_tokens,0)) AS created, MAX(0,COALESCE(u.output_tokens,0)) AS out,
        MAX(0,COALESCE(u.thinking_tokens,0)) AS thinking, u.cost_usd AS cost, u.cache_ttl LIKE '%1h%' AS longcache, TRIM(u.usage_source) AS source,
        'completed' AS status, 0 AS dur
      FROM usage_metrics u LEFT JOIN runs r ON r.run_id = u.run_id
      WHERE ${orphanClauses.join(' AND ')}` : '';
    const samples = (normalizedDays === 0
      ? sample('COALESCE(u.updated_at, r.ended_at, r.started_at, r.created_at) BETWEEN ? AND ?')
      : sample('u.updated_at BETWEEN ? AND ?') + ' UNION ALL ' +
        sample('COALESCE(r.ended_at, r.started_at, r.created_at) BETWEEN ? AND ? AND u.run_id IS NULL')) + orphanSample;

    // Materialize the filtered projection once. Fetch titles and host metadata
    // only for the few sessions selected by SQLite.
    const sums = `COUNT(*) AS runs, COALESCE(SUM(inp),0) AS inputTokens,
      COALESCE(SUM(cached),0) AS cacheReadTokens, COALESCE(SUM(created),0) AS cacheCreateTokens,
      COALESCE(SUM(out),0) AS outputTokens, COALESCE(SUM(thinking),0) AS thinkingTokens,
      COALESCE(SUM(tokens),0) AS totalTokens, SUM(cost) AS costUsd, COUNT(cost) AS reportedCostRuns`;
    const rows = stmt(`
      WITH samples AS (
        ${samples}
      ), counted AS (
        SELECT *, inp + cached + created + out + CASE WHEN backend='codex' THEN 0 ELSE thinking END AS tokens
        FROM samples
      ), usage AS MATERIALIZED (
        SELECT sid, backend, model, ts, local_day(ts) AS day, inp, cached, created, out, thinking, tokens, cost, longcache, status, dur,
          CASE WHEN source IN ('reported','estimated','derived') THEN source
          WHEN cost IS NOT NULL THEN 'reported' WHEN tokens>0 THEN 'derived' END AS origin
        FROM counted
      ), leaders AS (
        -- With MAX(ts) as the only min/max aggregate, SQLite takes the
        -- model and origin from the most recent run of this session.
        SELECT sid, COUNT(*) AS runs, SUM(inp) AS inputTokens, SUM(cached) AS cacheReadTokens,
          SUM(created) AS cacheCreateTokens, SUM(tokens) AS totalTokens, SUM(cost) AS costUsd,
          SUM(dur) AS durationMs, MAX(ts) AS updatedAt, model, backend,
          CASE WHEN COUNT(cost)>0 THEN 'reported' ELSE COALESCE(origin, GROUP_CONCAT(DISTINCT origin), '') END AS usageSource
        FROM usage GROUP BY sid
      ), ranked AS (
        -- Ten per backend. One that reports no tokens ranks by time spent instead.
        SELECT *, ROW_NUMBER() OVER (PARTITION BY backend ORDER BY totalTokens DESC, durationMs DESC, updatedAt DESC, sid) AS place,
          ROW_NUMBER() OVER (ORDER BY totalTokens DESC, updatedAt DESC, sid) AS overall
        FROM leaders
      )
      SELECT 'backend' AS kind, backend AS label, ${sums}, COUNT(DISTINCT sid) AS sessions,
        GROUP_CONCAT(DISTINCT origin) AS sources, NULL AS updatedAt, NULL AS title,
        NULL AS model, NULL AS hostKind, backend,
        NULL AS completed, NULL AS unfinished, NULL AS stopped, NULL AS durationMs,
        NULL AS uRuns, NULL AS uInput, NULL AS uCached, NULL AS uCreated, NULL AS uCreated1h, NULL AS uTokens
      FROM usage GROUP BY backend
      UNION ALL
      SELECT 'cell', date(usage.day*86400,'unixepoch'), COUNT(*), SUM(inp), SUM(cached), SUM(created), SUM(out),
        NULL, SUM(tokens), SUM(cost), COUNT(cost), NULL, NULL, NULL, NULL,
        LOWER(COALESCE(NULLIF(usage.model,''),s.model,'')) AS cellModel, NULL, usage.backend,
        SUM(usage.status='completed'),
        SUM(usage.status IN ('failed','input_required','auth_required','paused_quota','cancel_unconfirmed')),
        SUM(usage.status='interrupted'), SUM(dur),
        -- Runs with tokens but no reported cost, to be priced later. Their output is what remains of uTokens.
        SUM(cost IS NULL AND tokens>0), SUM(IIF(cost IS NULL,inp,0)), SUM(IIF(cost IS NULL,cached,0)),
        SUM(IIF(cost IS NULL,created,0)), SUM(IIF(cost IS NULL AND longcache,created,0)), SUM(IIF(cost IS NULL,tokens,0))
      FROM usage LEFT JOIN sessions s ON s.session_id=usage.sid GROUP BY usage.day, usage.backend, cellModel
      UNION ALL
      SELECT 'session', l.sid, l.runs, l.inputTokens, l.cacheReadTokens, l.cacheCreateTokens,
        NULL, NULL, l.totalTokens, l.costUsd, NULL, NULL,
        l.usageSource, l.updatedAt, COALESCE(NULLIF(s.title,''),l.sid),
        COALESCE(NULLIF(l.model,''),s.model,''), COALESCE(NULLIF(s.owner_key,''),'antigravity'), l.backend,
        l.place, l.overall, NULL, l.durationMs, NULL, NULL, NULL, NULL, NULL, NULL
      FROM ranked l JOIN sessions s ON s.session_id=l.sid WHERE l.place <= 10 OR l.overall <= 10
    `).all(...params, ...(normalizedDays === 0 ? [] : params), ...(!safeHostKind ? orphanParams : []));

    const ratio = r => computeCacheHitRatio(r.inputTokens, r.cacheReadTokens, r.cacheCreateTokens);
    const summary = r => ({
      runs: r.runs, sessions: r.sessions, inputTokens: r.inputTokens, cacheReadTokens: r.cacheReadTokens,
      cacheCreateTokens: r.cacheCreateTokens, outputTokens: r.outputTokens, thinkingTokens: r.thinkingTokens,
      totalTokens: r.totalTokens, cacheHitRatio: ratio(r), costUsd: roundUsd(r.costUsd),
      reportedCostRuns: r.reportedCostRuns, missingCostRuns: r.runs - r.reportedCostRuns,
      costComplete: r.runs > 0 && r.runs === r.reportedCostRuns
    });
    // A session belongs to exactly one backend. Sum the few unrounded
    // backend rows instead of scanning all runs again for the same totals.
    const backends = rows.filter(r => r.kind === 'backend');
    const combined = { runs: 0, sessions: 0, inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
      outputTokens: 0, thinkingTokens: 0, totalTokens: 0, costUsd: 0, reportedCostRuns: 0 };
    for (const field of Object.keys(combined)) {
      for (const row of backends) combined[field] += row[field] ?? 0;
    }
    const totals = { ...summary(combined), cacheSavedTokens: combined.cacheReadTokens };
    const byBackend = backends.map(r => ({
      backend: r.backend, ...summary(r), usageSources: r.sources ? r.sources.split(',').sort() : []
    })).sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs || a.backend.localeCompare(b.backend));
    const cellsByDay = Map.groupBy(rows.filter(r => r.kind === 'cell'), r => r.label);
    const byDay = [...cellsByDay].map(([day, list]) => {
      const sum = key => list.reduce((n, r) => n + (r[key] ?? 0), 0);
      return { day, runs: sum('runs'), inputTokens: sum('inputTokens'), cacheReadTokens: sum('cacheReadTokens'),
        outputTokens: sum('outputTokens'), totalTokens: sum('totalTokens'), costUsd: roundUsd(sum('costUsd')) };
    }).sort((a, b) => a.day.localeCompare(b.day));
    // One row per day, backend and model: enough for every filter and chart without another query.
    const cells = rows.filter(r => r.kind === 'cell').map(r => ({
      day: r.label, backend: r.backend, model: r.model, runs: r.runs, completed: r.completed, unfinished: r.unfinished,
      stopped: r.stopped, durationMs: r.durationMs, totalTokens: r.totalTokens, inputTokens: r.inputTokens,
      cacheReadTokens: r.cacheReadTokens, cacheCreateTokens: r.cacheCreateTokens,
      costUsd: r.reportedCostRuns ? r.costUsd : null, reportedCostRuns: r.reportedCostRuns,
      unpriced: { runs: r.uRuns, input: r.uInput, cacheRead: r.uCached, cacheCreate: r.uCreated, cacheCreate1h: r.uCreated1h,
        output: r.uTokens - r.uInput - r.uCached - r.uCreated }
    })).sort((x, y) => x.day.localeCompare(y.day) || x.backend.localeCompare(y.backend) || y.runs - x.runs);
    const sessions = rows.filter(r => r.kind === 'session').map(r => ({
      sessionId: r.label, title: r.title, backend: r.backend, model: r.model, hostKind: r.hostKind,
      runs: r.runs, totalTokens: r.totalTokens, cacheReadTokens: r.cacheReadTokens, cacheHitRatio: ratio(r),
      costUsd: r.costUsd == null ? null : roundUsd(r.costUsd), usageSource: r.sources.split(',')[0], updatedAt: r.updatedAt,
      durationMs: r.durationMs, place: r.completed, overall: r.unfinished
    }));
    // The two rankings are cut separately: they break ties differently.
    const top = rank => sessions.filter(row => row[rank] <= 10).sort((a, b) => a[rank] - b[rank]).map(({ place, overall, ...row }) => row);
    const topSessions = top('overall');
    const topSessionsByBackend = Object.groupBy(top('place'), row => row.backend);
    const range = { days: normalizedDays, sinceMs, untilMs, untilDay: dayLabel(untilMs),
      fromDay: normalizedDays ? dayLabel(sinceMs) : cells[0]?.day ?? null };
    return { range, totals, byBackend, byDay, topSessions, cells, topSessionsByBackend };
  },

  checkpoint({ mode = 'PASSIVE' } = {}) {
    const safeMode = mode === 'TRUNCATE' ? 'TRUNCATE' : 'PASSIVE';
    try { db.exec('PRAGMA optimize'); } catch {}
    const row = db.prepare(`PRAGMA wal_checkpoint(${safeMode})`).get();
    return row || { ok: true };
  },

  close() {
    statementCache.clear();
    try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch {}
    db.close();
    return { ok: true };
  }
};

async function handleMessage(msg) {
  await initialized.promise;
  const { id, method, params } = msg || {};
  try {
    const fn = handlers[method];
    if (typeof fn !== 'function') {
      throw new Error(`Unknown DB worker method: ${method}`);
    }
    const result = await fn(params || {});
    parentPort.postMessage({ id, ok: true, result });
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      error: {
        message: err?.message || String(err),
        code: err?.code || 'db-error',
        ...(err?.conflict ? { conflict: err.conflict } : {})
      }
    });
  }
}

initialized.resolve();
parentPort.postMessage({ ready: true });
