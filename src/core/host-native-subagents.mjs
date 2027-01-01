import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync,
  realpathSync, renameSync, statSync, unlinkSync, writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdDecompressSync } from 'node:zlib';
import { redactText } from '../shared/redact.mjs';
import { finalizeNativeTurns, parseNativeRunId, parseNativeTranscript } from './host-native-transcript.mjs';

const MAX_BYTES = 16 * 1024 * 1024;
// Logs above MAX_BYTES are read through a tail window so a long-running subagent keeps its newest steps
const WINDOW_BYTES = 8 * 1024 * 1024;
const FULL_ROW_MAX = 8 * 1024 * 1024;
const FULL_SCAN_BUDGET = 96 * 1024 * 1024;
const SCAN_CHUNK = 1024 * 1024;
const PARSE_CACHE_MAX = 12;
const FULL_INDEX_MAX = 16;
const AGY_STALE_RUNNING_MS = 15 * 60_000; // one long command or thought writes nothing for minutes
const RUN_PREFIX = 'nativerun:';
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const clean = (text, limit = 160) => redactText(text).trim().slice(0, limit);
const count = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
const timestamp = (value, fallback) => count(typeof value === 'string' ? Date.parse(value) : value) || fallback;

export function isHostNativeSessionId(id) {
  if (typeof id !== 'string' || id.length > 272) return false;
  const [prefix, host, ...parts] = id.split(':');
  return prefix === 'native' && (host === 'claude' ? parts.length === 2
    : ['antigravity', 'codex'].includes(host) && parts.length === 1) && parts.every(validId);
}

/** `nativerun:<sessionId>` for the first turn, `nativerun:<sessionId>~<n>` for follow-up turns (n >= 2). */
export function isHostNativeRunId(id) {
  const parsed = parseNativeRunId(id);
  return Boolean(parsed && isHostNativeSessionId(parsed.sessionId));
}

export function compareOverview(left, right) {
  const active = row => Number(row.hasActiveRun || row.status === 'running' || row.latestRunStatus === 'running');
  return active(right) - active(left) || right.updatedAt - left.updatedAt;
}

export function compareRecent(left, right) {
  return right.updatedAt - left.updatedAt || (left.sessionId < right.sessionId ? 1 : left.sessionId > right.sessionId ? -1 : 0);
}

function summary(nativeHost, nativeId, nativeParentId, fields) {
  const sessionId = nativeHost === 'claude' ? `native:claude:${nativeParentId}:${nativeId}` : `native:${nativeHost}:${nativeId}`;
  const { status, updatedAt } = fields;
  const stepCount = count(fields.stepCount);
  return {
    sessionId, origin: 'host-native', readOnly: true, nativeHost, nativeId, nativeParentId,
    conversationId: nativeParentId, hostKind: nativeHost, ownerKey: nativeHost === 'antigravity' ? '' : nativeHost,
    backend: nativeHost === 'antigravity' ? 'agy' : nativeHost,
    title: clean(fields.title) || clean(fields.role) || nativeId, role: clean(fields.role), model: clean(fields.model),
    status, latestStatus: status, latestRunStatus: status, hasActiveRun: status === 'running',
    latestRunId: RUN_PREFIX + sessionId, runCount: 1, turnCount: 1, stepCount,
    cwd: clean(fields.cwd, 1024), createdAt: fields.createdAt || updatedAt, updatedAt,
    detailRevision: `${updatedAt}:${status}:${stepCount}`, archived: false, worktree: null, isSideQuestion: false
  };
}

function inside(root, file) {
  const path = realpathSync.native(file);
  return path.startsWith(realpathSync.native(root) + sep) ? path : null;
}

function openInside(root, file) {
  const path = inside(root, file);
  if (!path) return null;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const info = fstatSync(fd);
  if (!info.isFile()) {
    closeSync(fd);
    return null;
  }
  return { fd, info };
}

function readRange(fd, start, length) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const bytes = readSync(fd, buffer, offset, length - offset, start + offset);
    if (!bytes) break;
    offset += bytes;
  }
  return offset < length ? buffer.subarray(0, offset) : buffer;
}

/**
 * Read-only JSONL log reader (never writes host files). Plain logs up to `limit` are read whole;
 * larger ones through the newest `WINDOW_BYTES` (aligned to a line start) so live subagents keep
 * their latest steps instead of rendering nothing. `.zst` archives keep the strict whole-file cap.
 */
function readLog(root, file, limit = MAX_BYTES) {
  let handle;
  try {
    handle = openInside(root, file);
    if (!handle) return null;
    const { fd, info } = handle;
    if (!info.size) return null;
    const stamp = `${info.dev}:${info.ino}:${info.size}:${Math.floor(info.mtimeMs)}`;
    if (file.endsWith('.zst')) {
      if (info.size > limit) return null;
      const buffer = zstdDecompressSync(readRange(fd, 0, info.size), { maxOutputLength: limit });
      return { buffer, base: 0, stamp, omittedBytes: 0 };
    }
    if (info.size <= limit) return { buffer: readRange(fd, 0, info.size), base: 0, stamp, omittedBytes: 0 };
    const start = info.size - WINDOW_BYTES;
    const chunk = readRange(fd, start, WINDOW_BYTES);
    const newline = chunk.indexOf(10);
    const base = newline < 0 ? info.size : start + newline + 1;
    return { buffer: newline < 0 ? Buffer.alloc(0) : chunk.subarray(newline + 1), base, stamp, omittedBytes: base };
  } catch { return null; }
  finally { if (handle) closeSync(handle.fd); }
}

function* logEntries(log) {
  if (!log?.buffer?.length) return;
  const { buffer, base } = log;
  let position = 0;
  while (position < buffer.length) {
    let end = buffer.indexOf(10, position);
    const next = end < 0 ? buffer.length : end + 1;
    if (end < 0) end = buffer.length;
    let stop = end;
    if (stop > position && buffer[stop - 1] === 13) stop -= 1;
    if (stop > position) {
      const row = json(buffer.toString('utf8', position, stop));
      if (row && typeof row === 'object' && !Array.isArray(row)) yield { offset: base + position, row };
    }
    position = next;
  }
}

function fileStamp(root, file) {
  try {
    const path = inside(root, file);
    if (!path) return '';
    const info = lstatSync(path);
    return info.isFile() ? `${info.ino}:${info.size}:${Math.floor(info.mtimeMs)}` : '';
  } catch { return ''; }
}

/**
 * Incremental `step_index -> byte span` index over Antigravity's `transcript_full.jsonl`, so rows the
 * compact log marked with `truncated_fields` can be re-read whole with bounded memory (only the
 * appended tail is scanned on later calls; only the requested rows are parsed).
 */
function createFullTranscriptIndex() {
  const files = new Map();
  return function lookup(root, file, wanted) {
    const rows = new Map();
    if (!wanted.size) return rows;
    let handle;
    try {
      handle = openInside(root, file);
      if (!handle) return rows;
      const { fd, info } = handle;
      const id = `${info.dev}:${info.ino}`;
      let entry = files.get(file);
      if (!entry || entry.id !== id || info.size < entry.scanned) entry = { id, scanned: 0, spans: new Map() };
      files.delete(file);
      files.set(file, entry);
      while (files.size > FULL_INDEX_MAX) files.delete(files.keys().next().value);
      const stop = Math.min(info.size, entry.scanned + FULL_SCAN_BUDGET);
      let position = entry.scanned;
      let lineStart = position;
      let head = Buffer.alloc(0);
      while (position < stop) {
        const chunk = readRange(fd, position, Math.min(SCAN_CHUNK, stop - position));
        if (!chunk.length) break;
        let cursor = 0;
        while (cursor < chunk.length) {
          const newline = chunk.indexOf(10, cursor);
          const segmentEnd = newline < 0 ? chunk.length : newline;
          if (head.length < 48) head = Buffer.concat([head, chunk.subarray(cursor, Math.min(segmentEnd, cursor + 48 - head.length))]);
          if (newline < 0) break;
          const match = /^\{"step_index":(\d+)[,}]/.exec(head.toString('latin1'));
          if (match) entry.spans.set(Number(match[1]), [lineStart, position + newline]);
          lineStart = position + newline + 1;
          head = Buffer.alloc(0);
          cursor = newline + 1;
        }
        position += chunk.length;
      }
      entry.scanned = lineStart;
      for (const [step, type] of wanted) {
        const span = entry.spans.get(step);
        if (!span || span[1] <= span[0] || span[1] - span[0] > FULL_ROW_MAX) continue;
        const row = json(readRange(fd, span[0], span[1] - span[0]).toString('utf8'));
        if (row && row.step_index === step && row.type === type) rows.set(step, row);
      }
    } catch {}
    finally { if (handle) closeSync(handle.fd); }
    return rows;
  };
}

function readBounded(root, file, limit = MAX_BYTES) {
  let descriptor;
  try {
    const path = inside(root, file);
    if (!path) return '';
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size > limit || !info.size) return '';
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const bytes = readSync(descriptor, buffer, offset, info.size - offset, offset);
      if (!bytes) return '';
      offset += bytes;
    }
    return (file.endsWith('.zst') ? zstdDecompressSync(buffer, { maxOutputLength: limit }) : buffer).toString('utf8');
  } catch { return ''; }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
}

function json(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

function children(dir, directories) {
  try {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
    return readdirSync(dir, { withFileTypes: true }).filter(entry => directories ? entry.isDirectory() : entry.isFile());
  } catch { return []; }
}

function* newest(paths, limit) {
  const records = [];
  for (const path of paths) {
    yield;
    try {
      const stats = statSync(path);
      records.push({ path, mtime: Math.floor(stats.mtimeMs), birth: Math.floor(stats.birthtimeMs) });
    } catch {}
  }
  return records.sort((left, right) => right.mtime - left.mtime).slice(0, limit);
}

function* scanClaude(root, time) {
  const projects = yield* newest(children(root, true).map(entry => join(root, entry.name)), 40);
  const parents = [];
  for (const project of projects) {
    yield;
    for (const entry of children(project.path, true)) {
      if (validId(entry.name)) parents.push(join(project.path, entry.name));
    }
  }
  const files = [];
  const recent = yield* newest(parents, 120);
  for (const parent of recent) {
    yield;
    const dir = join(parent.path, 'subagents');
    for (const entry of children(dir, false)) {
      if (/^agent-[a-zA-Z0-9_-]{1,128}\.jsonl$/.test(entry.name)) files.push(join(dir, entry.name));
    }
  }
  const agents = yield* newest(files, 80);
  for (const record of agents) {
    const parts = record.path.split(sep);
    const meta = json(readBounded(root, record.path.replace(/\.jsonl$/, '.meta.json'), 65536));
    const session = summary('claude', parts.at(-1).slice(6, -6), parts.at(-3), {
      title: meta?.description, role: meta?.agentType, model: meta?.pickedEffortModel || meta?.model,
      status: meta?.finished === false && time - record.mtime < 120_000 ? 'running' : 'completed',
      cwd: meta?.cwd, createdAt: record.birth, updatedAt: record.mtime
    });
    yield { path: record.path, session };
  }
}

function claudeCache(root, onScanComplete) {
  let records = [], expiresAt = -Infinity, pending;
  function read(time) {
    if (pending || time < expiresAt) return records;
    const scan = scanClaude(root, time);
    const next = [];
    function advance() {
      const deadline = performance.now() + 8;
      let steps = 0;
      try {
        do {
          const { value, done } = scan.next();
          if (done) {
            const deferred = !!pending;
            records = next.sort((a, b) => compareRecent(a.session, b.session));
            expiresAt = time + 5000;
            pending = null;
            if (deferred) onScanComplete?.();
            return;
          }
          if (value) next.push(value);
        } while (++steps < 12 || performance.now() < deadline);
        pending = setImmediate(advance).unref();
      } catch {
        pending = null;
        expiresAt = time + 1000;
      }
    }
    advance();
    return records;
  }
  return { read, close: () => { clearImmediate(pending); pending = null; } };
}

function claudeSummary({ session }, now) {
  if (session.status !== 'running' || now - session.updatedAt < 120_000) return session;
  return summary('claude', session.nativeId, session.nativeParentId, { ...session, status: 'completed' });
}

function queryCodex(root, childId) {
  let database;
  try {
    const path = inside(root, join(root, 'state_5.sqlite'));
    if (!path || !statSync(path).isFile()) return { ok: true, busy: false, rows: [] };
    database = new DatabaseSync(path, { readOnly: true });
    try { database.exec('PRAGMA busy_timeout = 0'); } catch {}
    const columns = new Set(database.prepare('PRAGMA table_info(threads)').all().map(column => column.name));
    const updated = columns.has('updated_at_ms') && columns.has('updated_at')
      ? 'COALESCE(t.updated_at_ms, t.updated_at * 1000)' : columns.has('updated_at_ms') ? 't.updated_at_ms' : 't.updated_at * 1000';
    const fields = ['title', 'agent_nickname', 'agent_role', 'model', 'cwd', 'created_at_ms', 'created_at', 'first_user_message'];
    if (childId) fields.push('rollout_path', 'preview');
    const select = fields.filter(name => columns.has(name)).map(name => `, t.${name}`).join('');
    const rows = database.prepare(`SELECT e.parent_thread_id, e.child_thread_id, e.status, ${updated} AS updated ${select}
      FROM thread_spawn_edges e LEFT JOIN threads t ON t.id = e.child_thread_id
      ${childId ? 'WHERE e.child_thread_id = ?' : ''} ORDER BY updated DESC LIMIT 80`)
      .all(...(childId ? [childId] : [])).filter(row => validId(row.child_thread_id) && (!row.parent_thread_id || validId(row.parent_thread_id)));
    return { ok: true, busy: false, rows };
  } catch (err) {
    const msg = `${err?.code || ''} ${err?.errstr || ''} ${err?.message || ''}`;
    const busy = /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(msg);
    return { ok: false, busy, rows: [] };
  }
  finally { database?.close(); }
}

function codexFileStamp(root) {
  try {
    const path = inside(root, join(root, 'state_5.sqlite'));
    if (!path) return '';
    let stamp = '';
    for (const suffix of ['', '-wal']) {
      try {
        const st = statSync(path + suffix);
        stamp += `${st.size}:${st.mtimeMs}|`;
      } catch {
        stamp += '0:0|';
      }
    }
    return stamp;
  } catch {
    return '';
  }
}

function codexCache(root) {
  let cachedRows = [], cachedStamp = '', expiresAt = -Infinity;
  return {
    list(time) {
      const stamp = codexFileStamp(root);
      if (stamp && stamp === cachedStamp && time < expiresAt) return cachedRows;
      const res = queryCodex(root);
      if (res.ok) {
        cachedRows = res.rows;
        cachedStamp = stamp;
        expiresAt = time + 3000;
      } else if (res.busy) {
        expiresAt = time + 1000;
      } else {
        cachedRows = [];
        cachedStamp = stamp;
        expiresAt = time + 1000;
      }
      return cachedRows;
    },
    get(childId) {
      return queryCodex(root, childId).rows;
    }
  };
}

function codexSummary(row, now) {
  const updatedAt = count(row.updated);
  return summary('codex', row.child_thread_id, row.parent_thread_id || '', {
    title: row.title || row.agent_nickname || row.agent_role || row.first_user_message,
    role: row.agent_role || row.agent_nickname, model: row.model, cwd: row.cwd,
    status: row.status === 'open' && updatedAt && now - updatedAt < 90_000 ? 'running'
      : ['failed', 'error'].includes(row.status) ? 'failed' : 'completed',
    createdAt: count(row.created_at_ms) || count(row.created_at) * 1000, updatedAt
  });
}

function agySummary(parent, item, fallback) {
  const rawStatus = clean(item.status);
  const numStatus = typeof item.status === 'number'
    ? item.status
    : (/^\d+$/.test(rawStatus) ? Number(rawStatus) : NaN);
  const status = rawStatus.toLowerCase();
  const numericRunning = numStatus === 2 || numStatus === 3 || numStatus === 4;
  return summary('antigravity', item.id, parent, {
    title: item.title || item.description || item.subagentSpec?.description || item.summary,
    role: item.subagentSpec?.role || item.role, model: item.model, cwd: item.cwd, stepCount: item.stepCount,
    status: /(?:^|[^a-z])(fail|failed|error)(?:$|[^a-z])/.test(status) ? 'failed'
      : /(?:^|[^a-z])(interrupt|interrupted|cancel|cancelled|canceled|abort|aborted|kill|killed)(?:$|[^a-z])/.test(status) ? 'interrupted'
      : numericRunning || /(?:^|[^a-z])(running|in_progress|active|pending|queued|starting|canceling|cancelling|stopping|waiting)(?:$|[^a-z])/.test(status) || item.isRunning === true ? 'running' : 'completed',
    createdAt: timestamp(item.createdAt, 0), updatedAt: timestamp(item.updatedAt, fallback)
  });
}

// `activeAt` is when the conversation last wrote something. The summary of Antigravity keeps the time of
// the last finished step, which can be most of an hour old while the subagent works.
function decayAgyRow(row, time, activeAt) {
  if (row.status !== 'running') return row;
  const latestEventAt = activeAt(row.nativeId);
  if (time - Math.max(row.updatedAt, latestEventAt) < AGY_STALE_RUNNING_MS) return latestEventAt ? { ...row, latestEventAt } : row;
  // The page may know better that it still runs, and then has to say since when it is quiet.
  return { ...summary('antigravity', row.nativeId, row.nativeParentId, { ...row, status: 'completed' }), ...(latestEventAt ? { latestEventAt } : {}) };
}

const AGY_WATCH_MS = 30_000;

function agyActivity(home) {
  // Looking at a conversation leaves a new, empty -wal behind. Only a file with something in it was written to.
  const mtime = path => {
    try {
      const info = statSync(path, { throwIfNoEntry: false });
      return info?.size ? Math.floor(info.mtimeMs) : 0;
    } catch { return 0; }
  };
  return id => Math.max(
    mtime(join(home, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')),
    mtime(join(home, 'conversations', `${id}.db`)), mtime(join(home, 'conversations', `${id}.db-wal`))
  );
}

function agyCache(stateDir, now, activeAt, onActivity) {
  const file = stateDir && join(stateDir, 'native-agy-cache.json');
  const rows = new Map();
  const cached = file && json(readBounded(stateDir, file));
  if (Array.isArray(cached)) {
    for (const item of cached.slice(0, 200)) {
      if (validId(item?.nativeParentId) && validId(item.nativeId) && !item.isSideQuestion) {
        rows.set(item.nativeId, agySummary(item.nativeParentId, { ...item, id: item.nativeId }, timestamp(item.updatedAt, now())));
      }
    }
  }
  let timer, lastWrite = -Infinity;
  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!file) return;
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify([...rows.values()]), { mode: 0o600, flag: 'wx' });
      renameSync(tmp, file);
      lastWrite = now();
    } catch { try { unlinkSync(tmp); } catch {} }
  }
  function report(parent, items) {
    if (!validId(parent) || !Array.isArray(items)) return false;
    const time = now();
    const next = new Map(rows);
    for (const item of items) {
      if (!validId(item?.id) || item.id === parent) continue;
      const old = next.get(item.id);
      if (item.isSideQuestion === true) {
        if (old?.nativeParentId === parent) next.delete(item.id);
        continue;
      }
      const probe = agySummary(parent, item, old?.updatedAt ?? time);
      const changed = !old || probe.status !== old.status || probe.title !== old.title
        || probe.role !== old.role || probe.model !== old.model || probe.stepCount !== old.stepCount;
      const row = changed && !timestamp(item.updatedAt, 0)
        ? agySummary(parent, item, Math.max(time, old?.updatedAt ?? 0))
        : probe;
      if (old && (old.nativeParentId !== parent || row.updatedAt < old.updatedAt)) continue;
      next.set(item.id, row);
    }
    const recent = [...next.values()].sort(compareRecent).slice(0, 200);
    if (JSON.stringify(recent) === JSON.stringify([...rows.values()])) return false;
    rows.clear();
    for (const row of recent) rows.set(row.nativeId, row);
    const delay = lastWrite + 1000 - time;
    if (delay <= 0) flush();
    else if (!timer) timer = setTimeout(flush, delay).unref();
    return true;
  }
  const list = time => [...rows.values()].map(row => decayAgyRow(row, time, activeAt));
  // Pages cannot see the files. While something runs, tell them when it moved.
  let watcher = null, seen = '';
  const running = () => list(now()).filter(row => row.status === 'running').map(row => `${row.nativeId}:${row.latestEventAt}`).join();
  const unwatch = () => { clearInterval(watcher); watcher = null; };
  function watch(current) {
    if (watcher || !onActivity || !current.some(row => row.status === 'running')) return;
    seen = running();
    watcher = setInterval(() => {
      const next = running();
      if (!next) unwatch();
      if (next === seen) return;
      seen = next;
      onActivity();
    }, AGY_WATCH_MS);
    watcher.unref();
  }
  return {
    rows,
    list: time => {
      const current = list(time);
      watch(current);
      return current;
    },
    get: (id, time) => {
      const row = rows.get(id);
      return row ? decayAgyRow(row, time, activeAt) : null;
    },
    report,
    close: () => { unwatch(); if (timer) flush(); }
  };
}

function unavailable() {
  throw Object.assign(new Error('Host-native session not found.'), { code: 'session-not-found' });
}

function nativeArchiveStore(stateDir) {
  const file = stateDir && join(stateDir, 'native-archived.json');
  const archived = new Set();
  if (file) {
    try {
      const parsed = JSON.parse(readBounded(stateDir, file) || '[]');
      if (Array.isArray(parsed)) {
        for (const id of parsed) {
          if (isHostNativeSessionId(id)) archived.add(id);
        }
      }
    } catch {}
  }
  const persist = () => {
    if (!file) return;
    try {
      mkdirSync(stateDir, { recursive: true });
      const items = [...archived].slice(-4000);
      const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify(items), 'utf8');
      renameSync(tmp, file);
    } catch {}
  };
  return {
    has: id => archived.has(id),
    list: () => [...archived],
    set(id, value) {
      if (!isHostNativeSessionId(id)) return false;
      const next = Boolean(value);
      const had = archived.has(id);
      if (next) archived.add(id);
      else archived.delete(id);
      if (had !== next) persist();
      return had !== next;
    },
    addMany(ids) {
      let changed = false;
      for (const id of ids) {
        if (isHostNativeSessionId(id) && !archived.has(id)) {
          archived.add(id);
          changed = true;
        }
      }
      if (changed) persist();
      return changed;
    }
  };
}

export function createHostNativeSubagents({ paths, homeDir = homedir(), now = () => Date.now(), onScanComplete } = {}) {
  const projects = join(homeDir, '.claude', 'projects');
  const codex = join(homeDir, '.codex');
  const brain = join(homeDir, '.gemini', 'antigravity', 'brain');
  const agy = agyCache(paths?.stateDir, now, agyActivity(join(homeDir, '.gemini', 'antigravity')), onScanComplete);
  const claude = claudeCache(projects, onScanComplete);
  const codexStore = codexCache(codex);
  const archivedStore = nativeArchiveStore(paths?.stateDir);

  const isNativeActive = row => Boolean(row && (row.hasActiveRun || row.status === 'running' || row.latestRunStatus === 'running'));
  const decorateArchive = row => {
    if (!row) return row;
    if (!isNativeActive(row) && archivedStore.has(row.sessionId)) {
      return { ...row, status: 'archived', archived: true };
    }
    return { ...row, archived: false };
  };

  function collectRows({ ownerKey, hostKind, backend } = {}) {
    const time = now();
    const matches = (host, key, engine) => (!hostKind || hostKind === host) &&
      (typeof ownerKey !== 'string' || ownerKey === key) && (!backend || backend === engine);
    const rows = [];
    if (matches('antigravity', '', 'agy')) rows.push(...agy.list(time));
    if (matches('claude', 'claude', 'claude')) rows.push(...claude.read(time).map(record => claudeSummary(record, time)));
    if (matches('codex', 'codex', 'codex')) rows.push(...codexStore.list(time).map(row => codexSummary(row, time)));
    return rows.map(decorateArchive);
  }

  function list({ conversationId, ownerKey, hostKind, backend, status, excludeArchived, query, limit = 60, cursor, chronological } = {}) {
    const rows = collectRows({ ownerKey, hostKind, backend });
    const term = String(query || '').trim().toLowerCase();
    const before = typeof cursor === 'string' && cursor.match(/^(\d+):(.+)$/);
    const wantArchived = status === 'archived';
    const filtered = rows.filter(row => {
      if (conversationId && row.conversationId !== conversationId) return false;
      if (wantArchived) {
        if (row.status !== 'archived') return false;
      } else {
        if (excludeArchived === true && row.status === 'archived') return false;
        if (status && row.status !== status) return false;
      }
      if (before && !(row.updatedAt < Number(before[1]) || (row.updatedAt === Number(before[1]) && row.sessionId < before[2]))) return false;
      if (term && ![row.title, row.role, row.model, row.sessionId, row.nativeParentId, row.backend, row.cwd].join(' ').toLowerCase().includes(term)) return false;
      return true;
    });
    const sorted = filtered.sort(chronological ? compareRecent : compareOverview);
    const seen = new Set();
    const unique = sorted.filter(row => !seen.has(row.sessionId) && seen.add(row.sessionId));
    const sessions = unique.slice(0, limit).map(row => ({ ...row }));
    return { sessions, hasMore: unique.length > sessions.length, total: wantArchived ? unique.length : unique.filter(row => row.status !== 'archived').length };
  }

  function countArchived({ conversationId, ownerKey, hostKind, backend } = {}) {
    const rows = collectRows({ ownerKey, hostKind, backend });
    const seen = new Set();
    let total = 0;
    for (const row of rows) {
      if (row.status !== 'archived') continue;
      if (conversationId && row.conversationId !== conversationId) continue;
      if (seen.has(row.sessionId)) continue;
      seen.add(row.sessionId);
      total += 1;
    }
    return total;
  }

  function findRawRow(sessionId) {
    if (!isHostNativeSessionId(sessionId)) return null;
    const [, host, id] = sessionId.split(':');
    const time = now();
    if (host === 'claude') {
      const record = claude.read(time).find(item => item.session.sessionId === sessionId);
      return record ? claudeSummary(record, time) : null;
    }
    if (host === 'codex') {
      const [row] = codexStore.get(id);
      return row ? codexSummary(row, time) : null;
    }
    return agy.get(id, time) || null;
  }

  function archiveSession({ sessionId, archived = true }) {
    if (!isHostNativeSessionId(sessionId)) unavailable();
    const row = findRawRow(sessionId);
    if (!row) unavailable();
    if (isNativeActive(row)) {
      throw Object.assign(new Error('Cannot change archive status while a host-native session is running.'), { code: 'session-active' });
    }
    const nextArchived = archived === undefined || Boolean(archived);
    archivedStore.set(sessionId, nextArchived);
    return { ok: true, sessionId, status: nextArchived ? 'archived' : 'idle' };
  }

  function listClearableIds({ ownerKey, hostKind, conversationId = '', unattributedOnly = false } = {}) {
    const conv = typeof conversationId === 'string' ? conversationId.trim() : '';
    // Without a named host, a conversation is one of Antigravity's.
    const rows = collectRows(unattributedOnly || conv
      ? { hostKind: hostKind || ownerKey || 'antigravity' } : { ownerKey, hostKind });
    const ids = new Set();
    for (const row of rows) {
      if (row.status === 'archived' || isNativeActive(row)) continue;
      if (unattributedOnly && row.conversationId) continue;
      if (conv && row.conversationId !== conv) continue;
      ids.add(row.sessionId);
    }
    return [...ids].sort();
  }

  function archiveMany(sessionIds = []) {
    const valid = sessionIds.filter(id => {
      if (!isHostNativeSessionId(id) || archivedStore.has(id)) return false;
      const row = findRawRow(id);
      return Boolean(row && !isNativeActive(row));
    });
    archivedStore.addMany(valid);
    return valid;
  }

  const parseCache = new Map();
  const fullIndex = createFullTranscriptIndex();

  /** Antigravity compact rows flagged `truncated_fields` are re-read from `transcript_full.jsonl`. */
  function withFullRows(entries, logDir) {
    const wanted = new Map();
    for (const { row } of entries) {
      if (!Number.isSafeInteger(row.step_index) || row.source === 'SYSTEM_SDK' || !['PLANNER_RESPONSE', 'GENERIC', 'SYSTEM_MESSAGE', 'ERROR_MESSAGE'].includes(row.type)
        && !/^[A-Z_]+$/.test(String(row.type || ''))) continue;
      let fields = row.truncated_fields;
      if (typeof fields === 'string') fields = json(fields);
      if (Array.isArray(fields) && fields.length) wanted.set(row.step_index, row.type);
    }
    if (!wanted.size) return entries;
    const full = fullIndex(brain, join(logDir, 'transcript_full.jsonl'), wanted);
    if (!full.size) return entries;
    return entries.map(entry => {
      const fullRow = full.get(entry.row.step_index);
      if (!fullRow || !wanted.has(entry.row.step_index)) return entry;
      let fields = entry.row.truncated_fields;
      if (typeof fields === 'string') fields = json(fields);
      const merged = { ...entry.row };
      const taken = new Set();
      for (const field of fields) {
        if (typeof field === 'string' && field in fullRow) {
          merged[field] = fullRow[field];
          taken.add(field);
        }
      }
      return taken.size ? { ...entry, row: merged, fullFields: taken } : entry;
    });
  }

  function loadTranscript(row, source) {
    const log = source.file ? readLog(source.root, source.file) : null;
    const fullStamp = source.fullDir ? fileStamp(brain, join(source.fullDir, 'transcript_full.jsonl')) : '';
    const key = [row.nativeHost, row.sessionId, row.nativeParentId || '', log?.stamp || '-', fullStamp].join('|');
    let parsed = parseCache.get(key);
    if (!parsed) {
      let entries = [...logEntries(log)];
      if (source.fullDir) entries = withFullRows(entries, source.fullDir);
      parsed = parseNativeTranscript({
        host: row.nativeHost, entries, sessionId: row.sessionId, parentId: row.nativeParentId || '',
        fallbackCreatedAt: row.createdAt || 0, omittedBytes: log?.omittedBytes || 0
      });
      parsed.stamp = log ? `${log.stamp}${fullStamp ? `+${fullStamp}` : ''}` : '';
      parsed.hasLog = Boolean(log?.buffer?.length);
      for (const stale of [...parseCache.keys()]) {
        if (stale.startsWith(`${row.nativeHost}|${row.sessionId}|`)) parseCache.delete(stale);
      }
      parseCache.set(key, parsed);
      while (parseCache.size > PARSE_CACHE_MAX) parseCache.delete(parseCache.keys().next().value);
    } else {
      parseCache.delete(key);
      parseCache.set(key, parsed);
    }
    return parsed;
  }

  function nativeDetail(sessionId) {
    if (!isHostNativeSessionId(sessionId)) unavailable();
    const [, host, id] = sessionId.split(':');
    const time = now();
    let row, source, fallback = {};
    if (host === 'claude') {
      const record = claude.read(time).find(item => item.session.sessionId === sessionId);
      if (!record) unavailable();
      row = claudeSummary(record, time);
      source = { root: projects, file: record.path };
    } else if (host === 'codex') {
      const [codexRow] = codexStore.get(id);
      if (!codexRow) unavailable();
      row = codexSummary(codexRow, time);
      const file = codexRow.rollout_path;
      source = { root: codex, file: typeof file === 'string' && /\.jsonl(?:\.zst)?$/.test(file) ? file : '' };
      fallback = { prompt: codexRow.first_user_message, output: codexRow.preview };
    } else {
      row = agy.get(id, time);
      if (!row) unavailable();
      const logDir = join(brain, id, '.system_generated', 'logs');
      source = { root: brain, file: join(logDir, 'transcript.jsonl'), fullDir: logDir };
    }
    const parsed = loadTranscript(row, source);
    if (host === 'antigravity' && !parsed.hasLog) fallback.output = '本机暂无可读取的 Antigravity 子代理记录。';
    const session = { ...decorateArchive(row) };
    session.model ||= clean(parsed.session.model);
    session.cwd ||= clean(parsed.session.cwd, 1024);
    const { runs, runItems } = finalizeNativeTurns(parsed, session, fallback);
    const latest = runs.at(-1);
    const itemCount = [...runItems.values()].reduce((sum, items) => sum + items.length, 0);
    session.stepCount ||= itemCount;
    session.runCount = runs.length;
    session.turnCount = runs.length;
    // Moves with every append to the transcript, not only with the host's summary row
    session.detailRevision = `${session.detailRevision}|${parsed.stamp || '-'}`;
    if (latest?.runId) session.latestRunId = latest.runId;
    if (latest?.statusLine) session.latestStatusLine = latest.statusLine;
    return { session, runs, runItems, events: parsed.raw };
  }

  function getSessionDetail({ sessionId }) {
    const { session, runs, runItems, events } = nativeDetail(sessionId);
    const latest = runs.at(-1);
    return { session, runs, events, latestRunEvents: runItems.get(latest.runId) || [], detailRevision: session.detailRevision };
  }

  function runDetail(runId) {
    const parsedId = parseNativeRunId(runId);
    if (!parsedId || !isHostNativeSessionId(parsedId.sessionId)) unavailable();
    const detail = nativeDetail(parsedId.sessionId);
    const run = detail.runs.find(item => item.runId === runId);
    return { detail, run, items: run ? detail.runItems.get(runId) || [] : [] };
  }
  function getRunPrompt({ runId }) {
    const { run } = runDetail(runId);
    if (!run) unavailable();
    const { prompt, promptChars } = run;
    return { runId, prompt, truncated: prompt.length < promptChars, totalChars: promptChars };
  }
  function getRunEvents({ runId, sinceSeq = 0 }) {
    return runDetail(runId).items.filter(event => (event.updatedSeq ?? event.seq) > sinceSeq);
  }
  function close() {
    claude.close();
    agy.close();
  }
  return {
    list, getSessionDetail, getRunPrompt, getRunEvents,
    archiveSession, listClearableIds, archiveMany, countArchived,
    listArchivedIds: () => archivedStore.list(),
    reportAntigravity: agy.report, close
  };
}
