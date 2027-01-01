import { isReservedSystemEvent } from '../shared/handoff-contract.mjs';
import { LIVE_RUN_STATUSES, TERMINAL_RUN_STATUSES } from '../shared/status-phase.mjs';
import { boundEventPayload, exceedsEventObjectDepth, isToolEventType } from '../shared/event-bounds.mjs';
import { redactObject, redactText, shellCredentialState } from '../shared/redact.mjs';

const FLUSH_INTERVAL_MS = 75;
// Running text/thinking streams rewrite the same row many times per second; persisting them once a
// second (instead of every 75ms) cuts WAL write amplification. Anything else still flushes at 75ms.
const STREAM_FLUSH_INTERVAL_MS = 1000;
const STREAM_ITEM_TYPES = new Set(['assistant_delta', 'thinking_delta', 'text_delta', 'text', 'thinking']);
// Incremental redaction: texts shorter than this are always redacted in full.
const INCREMENTAL_REDACT_MIN_CHARS = 1024;
// Overlap window re-redacted on every append so secrets/JWTs split across chunks are still caught.
export const REDACT_OVERLAP_CHARS = 256;
const MAX_REDACT_STATES = 256;
const PRIVATE_KEY_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const PRIVATE_KEY_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
// Every whitespace-spanning secret prefix in src/shared/redact.mjs (Bearer + key[:=]value).
const WS_SECRET_PREFIX_RE = /(?:^|[^A-Za-z0-9_-])(?:bearer|_run_token|run_token|runToken|run_secret|runSecret|authToken|admin_token|api_key|apiKey|access_token|accessToken|refresh_token|refreshToken|x-api-key|x-sidecar-token|aws_secret_access_key|accountkey|authorization|password|secret|token)$/i;
const FLUSH_MAX_ITEMS = 32;
const FLUSH_MAX_BYTES = 32 * 1024;
const MAX_CACHED_RUNS = 64;
const TERMINAL_ITEM_STATUSES = new Set(['done', 'ok', 'error', 'neutral', 'killed']);

export function isCompactBoundary(event) {
  return event?.type === 'compact_boundary' || event?.itemId?.startsWith?.('compact_boundary:') === true;
}

function isStreamRecord(record) {
  return record.status === 'running'
    && STREAM_ITEM_TYPES.has(record.type)
    && record.itemId !== 'status_line'
    && record.itemId !== 'usage_summary';
}

function isWhitespaceCode(code) {
  return code === 32 || code === 10 || code === 13 || code === 9 || code === 12 || code === 11;
}

function isRedactDelimiterCode(code) {
  // whitespace, ':', '=', '"', "'"
  return isWhitespaceCode(code) || code === 58 || code === 61 || code === 34 || code === 39;
}

function hasPendingSecretPrefix(raw, from, b) {
  let i = b;
  while (i > from && isRedactDelimiterCode(raw.charCodeAt(i - 1))) i--;
  if (i <= from) return false;
  const tail = raw.slice(Math.max(from, i - 48), i);
  return WS_SECRET_PREFIX_RE.test(tail);
}

/**
 * A split point `b` (raw[b] is whitespace) is safe only when:
 * 1. It is not preceded (across any length of whitespace/:/=/quote delimiters) by a whitespace-spanning
 *    secret trigger (`Bearer`, `password`, `api_key`, etc.), so arbitrarily wide whitespace runs
 *    cannot hide a trigger outside the overlap window; and
 * 2. Redacting both sides independently inside +-REDACT_OVERLAP_CHARS matches redacting them together.
 * Private-key blocks are checked separately across the entire uncommitted tail in findOpenPrivateKey.
 */
function isSafeRedactSplit(raw, from, b, context) {
  if (hasPendingSecretPrefix(raw, from, b)) return false;
  const lo = Math.max(from, b - REDACT_OVERLAP_CHARS);
  const hi = Math.min(raw.length, b + REDACT_OVERLAP_CHARS);
  const left = raw.slice(lo, b);
  const right = raw.slice(b, hi);
  const before = contextAt(raw, from, context, lo);
  return redactPart(before, left + right) === redactPart(before, left) + redactPart(contextAt(raw, from, context, b), right);
}

function findOpenPrivateKey(raw, from, to) {
  PRIVATE_KEY_BEGIN_RE.lastIndex = from;
  let m;
  while ((m = PRIVATE_KEY_BEGIN_RE.exec(raw)) && m.index < to) {
    PRIVATE_KEY_END_RE.lastIndex = m.index + m[0].length;
    const endMatch = PRIVATE_KEY_END_RE.exec(raw);
    if (!endMatch || (endMatch.index + endMatch[0].length) > to) {
      return m.index;
    }
    PRIVATE_KEY_BEGIN_RE.lastIndex = endMatch.index + endMatch[0].length;
  }
  return -1;
}

// Some secrets are only recognised together with what stands before them. When a text is committed in
// parts, the next part is read as if one of these came first.
const COMMAND = 'curl ';
const HIDDEN = Symbol('rest of the line is hidden');
const COOKIE_RE = /cookie:/i;
/** A cookie header is kept back up to this length. A longer one is hidden to the end of its line. */
const COOKIE_LINE_MAX = 16_384;

const lineStartIn = (raw, from, at) => Math.max(from, raw.lastIndexOf('\n', at - 1) + 1);

/** `context` belongs to `from`. */
function shellState(raw, from, context, at) {
  return shellCredentialState(raw.slice(from, at), context === COMMAND);
}
const contextAt = (raw, from, context, at) => (shellState(raw, from, context, at).auth ? COMMAND : '');

/** Whether a cookie header on this line still goes on behind it. */
function insideCookie(line) {
  return COOKIE_RE.test(line) && !redactText(line + ' zq9zq9').includes('zq9zq9');
}

function redactPart(context, text) {
  if (context !== HIDDEN) return context ? redactText(context + text).slice(context.length) : redactText(text);
  const end = text.search(/[\r\n]/);
  return end < 0 ? '' : redactText(text.slice(end));
}

/** Latest safe split in (from, limit], scanning a bounded window backwards; -1 when none is found yet. */
function findCommitPoint(raw, from, limit, context) {
  if (context === HIDDEN) {
    const end = raw.indexOf('\n', from);
    return end < 0 || end > limit ? limit : end > from ? end : -1;
  }
  const open = findOpenPrivateKey(raw, from, limit);
  let b = Math.min(limit, open >= 0 ? open : limit);
  const floor = Math.max(from, b - 4096); // bounded backwards scan keeps each append O(chunk)
  let tries = 0;
  for (; b > floor && tries < 4; b--) {
    if (!isWhitespaceCode(raw.charCodeAt(b))) continue;
    // Both stay whole. The loop goes on before them.
    const lineStart = lineStartIn(raw, from, b);
    if (b - lineStart <= COOKIE_LINE_MAX && COOKIE_RE.test(raw.slice(lineStart, b))) { b = lineStart; continue; }
    const { open } = shellState(raw, from, context, b);
    if (open >= 0) { b = from + open; continue; }
    tries++;
    if (isSafeRedactSplit(raw, from, b, context)) return b;
    b -= 32; // skip ahead to a different neighbourhood; the loop decrement adds one more
  }
  return -1;
}

/**
 * O(n) streaming redaction for one `(runId, itemId)`. `commitRedacted` is the redaction of
 * raw[0:commitRaw]; every append only redacts raw[commitRaw:], and commitRaw trails the stream end by
 * at least REDACT_OVERLAP_CHARS so chunk-straddling secrets are always seen whole.
 */
function redactAppendedText(state, raw) {
  const tail = redactPart(state.context, raw.slice(state.commitRaw));
  const out = state.commitRedacted + tail;
  const limit = raw.length - REDACT_OVERLAP_CHARS;
  if (limit - state.commitRaw >= REDACT_OVERLAP_CHARS) {
    const b = findCommitPoint(raw, state.commitRaw, limit, state.context);
    if (b > state.commitRaw) {
      const start = lineStartIn(raw, state.commitRaw, b);
      const cookie = state.context !== HIDDEN && insideCookie(raw.slice(start, b));
      state.commitRedacted += redactPart(state.context, raw.slice(state.commitRaw, b));
      if (cookie && !state.commitRedacted.endsWith('<redacted>')) state.commitRedacted += '<redacted>';
      state.context = cookie ? HIDDEN : state.context === HIDDEN ? (raw[b] === '\n' ? '' : HIDDEN)
        : contextAt(raw, state.commitRaw, state.context, b);
      state.commitRaw = b;
    }
  }
  state.raw = raw;
  return out;
}

function freshRedactState(raw) {
  const state = { raw: '', commitRaw: 0, commitRedacted: '', context: '' };
  return { state, text: redactAppendedText(state, raw) };
}

export class EventBus {
  constructor(dbClient, { onHoldReleased } = {}) {
    this.onHoldReleased = onHoldReleased;
    this.db = dbClient;
    this.runSeq = new Map();
    this.runItems = new Map();
    this.payloadEncodings = new WeakMap();
    this.pendingFlush = new Map();
    this.pendingBytes = 0;
    this.inFlightBatch = null;
    this.flushedSeq = new Map();
    this.batchWaiters = new Set();
    this.flushTimer = null;
    this.flushRetryAttempts = 0;
    this.flushing = null;
    this.subscribers = new Set();
    this.waits = new Map();
    this.deferredRuns = new Set();
    this.reboundRuns = new Map();
    this.holdRevision = 0;
    this.runStates = new Map();
    this.redactStates = new Map(); // `${runId}::${itemId}` -> incremental redaction state (bounded)
    this.flushTimerDue = 0;
  }

  _redactPayload(key, status, payload) {
    const raw = payload?.text;
    if (status !== 'running' || typeof raw !== 'string' || raw.length < INCREMENTAL_REDACT_MIN_CHARS
        || Object.getPrototypeOf(payload) !== Object.prototype) {
      this.redactStates.delete(key);
      return redactObject(payload);
    }
    const prev = this.redactStates.get(key);
    let text;
    if (prev && raw.length >= prev.raw.length && raw.startsWith(prev.raw)) {
      text = redactAppendedText(prev, raw);
      this.redactStates.delete(key);
      this.redactStates.set(key, prev);
    } else {
      const fresh = freshRedactState(raw);
      text = fresh.text;
      this.redactStates.delete(key);
      this.redactStates.set(key, fresh.state);
      while (this.redactStates.size > MAX_REDACT_STATES) {
        this.redactStates.delete(this.redactStates.keys().next().value);
      }
    }
    // Same key order and semantics as redactObject, with the long text redacted incrementally.
    const out = {};
    for (const [k, v] of Object.entries(payload)) {
      Object.defineProperty(out, k, {
        value: k === 'text' ? text : redactObject({ [k]: v })[k],
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return out;
  }

  _forgetRedactStates(runId) {
    const prefix = `${runId}::`;
    for (const key of this.redactStates.keys()) {
      if (key.startsWith(prefix)) this.redactStates.delete(key);
    }
  }

  _nextSeq(runId) {
    const next = (this.runSeq.get(runId) || 0) + 1;
    this.runSeq.set(runId, next);
    return next;
  }

  emit(runId, event) {
    if (isReservedSystemEvent(event) || isReservedSystemEvent(event.itemId))
      throw Object.assign(new Error('Reserved verification event'), { code: 'reserved-verification-event' });
    const { itemId, type, status = '', payload = {} } = event;
    const key = `${runId}::${itemId}`;
    const rawExceedsDepth = exceedsEventObjectDepth(payload);
    const redactedPayload = rawExceedsDepth ? null : this._redactPayload(key, status, payload);
    // Bound tool/command event payloads immediately (32 KiB) while preserving full scalar live streaming text
    // for O(n) incremental redaction and wire delta compression; DB upsertEventsBatch enforces depth + 256 KiB floor.
    const shouldBoundLive = rawExceedsDepth
      || isToolEventType(type)
      || !STREAM_ITEM_TYPES.has(type)
      || Object.values(redactedPayload ?? {}).some(value => value != null && typeof value === 'object');
    const bounded = shouldBoundLive
      ? (rawExceedsDepth
        ? { payload: { truncated: true, reason: 'nesting-limit' }, payloadJson: '{"truncated":true,"reason":"nesting-limit"}', payloadBytes: 44, truncated: true }
        : boundEventPayload(type, redactedPayload))
      : null;
    const safePayload = bounded ? bounded.payload : redactedPayload;
    let itemsMap = this.runItems.get(runId);
    if (!itemsMap) {
      itemsMap = new Map();
      this.runItems.set(runId, itemsMap);
    }
    const existing = itemsMap.get(itemId);
    // Monotonic guard: do not let a late 'running' event regress an already terminal item (except status_line / usage_summary)
    const guardReplay = existing && itemId !== 'status_line' && itemId !== 'usage_summary';
    if (guardReplay && TERMINAL_ITEM_STATUSES.has(existing.status) && status === 'running') return existing;

    const payloadJson = bounded ? bounded.payloadJson : (JSON.stringify(safePayload) ?? '{}');
    // Deduplicate identical replay without bumping updatedSeq
    if (guardReplay && existing.type === type && existing.status === status
        && this.payloadEncodings.get(existing).payloadJson === payloadJson) {
      return existing;
    }

    const updatedSeq = this._nextSeq(runId);
    const now = Date.now();
    const record = {
      runId,
      itemId,
      seq: existing ? existing.seq : updatedSeq,
      updatedSeq,
      type,
      status,
      payload: safePayload,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now
    };
    const payloadBytes = bounded ? bounded.payloadBytes : Buffer.byteLength(payloadJson, 'utf8');
    this.payloadEncodings.set(record, { payloadJson, payloadBytes });
    itemsMap.set(itemId, record);

    const queued = this.pendingFlush.get(key);
    this.pendingFlush.set(key, record);
    this.pendingBytes += payloadBytes - (queued ? this.payloadEncodings.get(queued).payloadBytes : 0);
    const streaming = isStreamRecord(record);
    if (!this.flushing && !this.flushRetryAttempts
        && (this.pendingFlush.size >= FLUSH_MAX_ITEMS || (!streaming && this.pendingBytes >= FLUSH_MAX_BYTES))) {
      void this.flush();
    } else if (!this.flushing) {
      this._scheduleFlush(streaming && this._onlyStreamPending() ? STREAM_FLUSH_INTERVAL_MS : FLUSH_INTERVAL_MS);
    }
    if (TERMINAL_ITEM_STATUSES.has(status)) this.redactStates.delete(key);

    if (!isCompactBoundary(record)) this._broadcast({ kind: 'event', event: record });
    return record;
  }

  emitStatusLine(runId, text, phase = 'running') {
    return this.emit(runId, {
      itemId: 'status_line',
      type: 'status_line',
      status: phase,
      payload: { text, phase }
    });
  }

  emitSteer({ runId, commandId, state, text, reason }) {
    return this.emit(runId, {
      itemId: 'steer:' + commandId, type: 'user_steer',
      status: ['unknown', 'rejected'].includes(state) ? 'error' : state === 'sending' ? 'running' : 'done',
      payload: { text, commandId, delivery: state, reason }
    });
  }

  notifyUiLanguage(uiLanguage, settingsVersion) {
    this._broadcast({ kind: 'ui_language', uiLanguage, settingsVersion });
  }

  notifyQuotaSwitchChange() {
    this._broadcast({ kind: 'quota_switch_changed' });
  }

  notifyFollowUpChange(sessionId) {
    this._broadcast({ kind: 'follow_up_changed', sessionId });
  }

  notifySessionsChanged({ action = 'updated', sessionIds = [] } = {}) {
    const ids = Array.isArray(sessionIds) ? sessionIds.filter(id => typeof id === 'string' && id) : [];
    this._broadcast({ kind: 'sessions_changed', action, sessionIds: ids, ts: Date.now() });
  }

  notifyUiNavigate({ seq = 0, tab = 'sessions', sessionId = '', conversationId = '' }) {
    this._broadcast({
      kind: 'ui_navigate',
      seq,
      tab,
      sessionId,
      conversationId,
      ts: Date.now()
    });
  }

  _onlyStreamPending() {
    for (const record of this.pendingFlush.values()) {
      if (!isStreamRecord(record)) return false;
    }
    return true;
  }

  _scheduleFlush(delayMs) {
    const due = Date.now() + delayMs;
    if (this.flushTimer) {
      // A fast (75ms) item arriving behind a 1s streaming timer pulls the flush forward; a write-retry
      // backoff timer is never shortened.
      if (due >= this.flushTimerDue || this.flushRetryAttempts) return;
      clearTimeout(this.flushTimer);
    }
    this.flushTimerDue = due;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushTimerDue = 0;
      void this.flush({ drainAll: false });
    }, delayMs);
    this.flushTimer.unref?.();
  }

  _notifyBatchSettled(err = null) {
    if (!this.batchWaiters.size) return;
    const waiters = [...this.batchWaiters];
    this.batchWaiters.clear();
    for (const waiter of waiters) {
      if (err) waiter.reject(err);
      else waiter.resolve();
    }
  }

  _waitForNextBatch() {
    return new Promise((resolve, reject) => {
      this.batchWaiters.add({ resolve, reject });
    });
  }

  async _drainPending({ drainAll = true } = {}) {
    while (this.pendingFlush.size > 0) {
      const batch = this.pendingFlush;
      this.pendingFlush = new Map();
      this.pendingBytes = 0;
      this.inFlightBatch = batch;
      try {
        if (this.db) {
          const items = [...batch.values()].map(record => {
            const { payload, ...event } = record;
            return {
              ...event,
              payloadJson: payload == null ? '{}' : this.payloadEncodings.get(record).payloadJson,
              ...(event.itemId === 'status_line' ? { payload } : {})
            };
          });
          await this.db.call('upsertEventsBatch', { items });
        }
        for (const record of batch.values()) {
          const prev = this.flushedSeq.get(record.runId) || 0;
          if (record.updatedSeq > prev) this.flushedSeq.set(record.runId, record.updatedSeq);
        }
        this.inFlightBatch = null;
        this.flushRetryAttempts = 0;
        this._notifyBatchSettled();
        // Timed flushes must not spin on newly arriving running stream frames under slow DB writes:
        // yield back so the 1000ms streaming timer re-arms cleanly, unless fast items arrived.
        if (!drainAll && this.pendingFlush.size > 0 && this._onlyStreamPending()) break;
      } catch (err) {
        this.inFlightBatch = null;
        // Newer updates for the same item stay in the queue when a write fails.
        for (const [key, event] of batch) {
          if (this.pendingFlush.has(key)) continue;
          this.pendingFlush.set(key, event);
          this.pendingBytes += this.payloadEncodings.get(event).payloadBytes;
        }
        this.flushRetryAttempts = Math.min(6, this.flushRetryAttempts + 1);
        this._scheduleFlush(Math.min(5000, 250 * (2 ** (this.flushRetryAttempts - 1))));
        this._notifyBatchSettled(err);
        throw err;
      }
    }
  }

  flushThrough(runIds, { strict = false } = {}) {
    const ids = new Set((Array.isArray(runIds) ? runIds : [runIds]).map(id => String(id || '').trim()).filter(Boolean));
    if (!ids.size) return Promise.resolve();
    const targets = new Map();
    const capture = batch => {
      if (!batch) return;
      for (const rec of batch.values()) {
        if (!ids.has(rec.runId)) continue;
        const prev = targets.get(rec.runId) || 0;
        if (rec.updatedSeq > prev) targets.set(rec.runId, rec.updatedSeq);
      }
    };
    capture(this.inFlightBatch);
    capture(this.pendingFlush);
    if (!targets.size) return Promise.resolve();
    const isSatisfied = () => {
      for (const [runId, seq] of targets) {
        if ((this.flushedSeq.get(runId) || 0) < seq) return false;
      }
      return true;
    };
    const hasUnflushedTarget = () => {
      for (const [runId, seq] of targets) {
        if ((this.flushedSeq.get(runId) || 0) >= seq) continue;
        for (const batch of [this.inFlightBatch, this.pendingFlush]) {
          if (!batch) continue;
          for (const rec of batch.values()) {
            if (rec.runId === runId && rec.updatedSeq >= seq) return true;
          }
        }
      }
      return false;
    };
    const run = async () => {
      while (!isSatisfied()) {
        if (!hasUnflushedTarget()) return;
        // The flush that just wrote a batch is about to end and takes nothing more.
        if (this.flushing && !this.inFlightBatch) {
          await this.flushing.catch(() => {});
          if (isSatisfied()) return;
        }
        const nextBatch = this._waitForNextBatch();
        if (!this.flushing) {
          void this.flush({ strict: false, drainAll: false });
        }
        try {
          await nextBatch;
        } catch (err) {
          if (strict) throw err;
          return;
        }
      }
    };
    const task = run();
    return strict ? task : task.catch(() => {});
  }

  flush({ strict = false, drainAll = true } = {}) {
    const run = async () => {
      while (true) {
        if (this.flushing) {
          try {
            await this.flushing;
          } catch (err) {
            if (strict) throw err;
            return;
          }
          if (!drainAll) return;
          continue;
        }
        if (this.pendingFlush.size === 0) return;
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
        this.flushTimerDue = 0;
        const task = this._drainPending({ drainAll });
        this.flushing = task;
        const clear = () => {
          if (this.flushing === task) this.flushing = null;
          if (this.pendingFlush.size) {
            this._scheduleFlush(this._onlyStreamPending() ? STREAM_FLUSH_INTERVAL_MS : FLUSH_INTERVAL_MS);
          }
        };
        task.then(clear, clear);
        try {
          await task;
        } catch (err) {
          if (strict) throw err;
          return;
        }
        if (!drainAll) return;
      }
    };
    const task = run();
    return strict ? task : task.catch(() => {});
  }

  notifyRunStatus(runId, status, sessionId = '') {
    const terminal = TERMINAL_RUN_STATUSES.has(status);
    if (terminal || LIVE_RUN_STATUSES.includes(status)) {
      this.runStates.delete(runId);
      this.runStates.set(runId, status);
    }
    this._broadcast({
      kind: 'run_status',
      runId,
      status,
      ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {})
    });
    if (terminal) {
      for (const wait of this.waits.values()) {
        if (wait.runIds.includes(runId)) wait.initialStates.set(runId, status);
      }
      this._checkWaits();
      this._forgetRedactStates(runId);
      // Keep only compact status_line + usage_summary in memory after terminal flush to bound RAM
      const items = this.runItems.get(runId);
      if (items && items.size > 4) {
        const keep = new Map();
        for (const k of ['status_line', 'usage_summary']) {
          if (items.has(k)) keep.set(k, items.get(k));
        }
        this.runItems.set(runId, keep);
      }
      this._evictOldRuns();
    }
  }

  _evictOldRuns() {
    if (this.runStates.size <= MAX_CACHED_RUNS) return;
    const archived = [...this.runStates].filter(([, status]) => TERMINAL_RUN_STATUSES.has(status));
    for (const [runId] of archived.slice(0, Math.max(0, archived.length - MAX_CACHED_RUNS))) {
      this.runStates.delete(runId);
      this.runItems.delete(runId);
      this.runSeq.delete(runId);
      this.flushedSeq.delete(runId);
      this._forgetRedactStates(runId);
    }
  }

  subscribe(fn) {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  _broadcast(msg) {
    for (const fn of this.subscribers) {
      try { fn(msg); } catch {}
    }
  }

  resolveEffectiveRunId(runId) {
    let current = String(runId || '');
    const seen = new Set();
    while (this.reboundRuns.has(current)) {
      if (seen.has(current)) throw Object.assign(new Error('Circular run links.'), { code: 'run-link-cycle' });
      seen.add(current);
      current = this.reboundRuns.get(current);
    }
    for (const id of seen) this.reboundRuns.set(id, current);
    return current;
  }

  deferRun(runId) {
    const id = String(runId || '').trim();
    if (id) {
      this.deferredRuns.add(id);
      this.holdRevision += 1;
    }
  }

  rebindRun(oldRunId, newRunId) {
    const fromId = String(oldRunId || '').trim();
    const toId = String(newRunId || '').trim();
    if (!fromId) return;
    this.deferredRuns.delete(fromId);
    this.holdRevision += 1;
    if (!toId || fromId === toId) {
      for (const wait of this.waits.values()) wait.initialHolds.delete(fromId);
      this._checkWaits();
      return;
    }
    this.reboundRuns.set(fromId, toId);
    while (this.reboundRuns.size > 500) {
      this.reboundRuns.delete(this.reboundRuns.keys().next().value);
    }
    const nextStatus = this.runStates.get(toId) || 'running';
    for (const wait of this.waits.values()) {
      wait.initialHolds.delete(fromId);
      if (!wait.runIds.includes(fromId)) continue;
      wait.runIds = [...new Set(wait.runIds.map(id => (id === fromId ? toId : id)))];
      wait.initialStates.delete(fromId);
      wait.initialStates.set(toId, nextStatus);
    }
    this._checkWaits();
  }

  releaseDeferredRun(runId) {
    const id = String(runId || '').trim();
    if (!id) return;
    this.deferredRuns.delete(id);
    this.onHoldReleased?.(id);
    this.holdRevision += 1;
    for (const wait of this.waits.values()) wait.initialHolds.delete(id);
    this._checkWaits();
  }

  _isWaitSatisfied(wait, statusLookup) {
    const statuses = wait.runIds.map(id => (this.deferredRuns.has(id) || wait.initialHolds.has(id) ? 'running' : statusLookup(id)));
    if (wait.mode === 'any') {
      return statuses.some(st => TERMINAL_RUN_STATUSES.has(st));
    }
    return statuses.every(st => TERMINAL_RUN_STATUSES.has(st));
  }

  _checkWaits() {
    for (const [waitId, wait] of [...this.waits.entries()]) {
      if (this._isWaitSatisfied(wait, id => this.runStates.get(id) || wait.initialStates.get(id) || 'running')) {
        this.waits.delete(waitId);
        clearTimeout(wait.timer);
        wait.resolve({ reason: 'settled' });
      }
    }
  }

  activeBlockingWaitCount() {
    let count = 0;
    for (const wait of this.waits.values()) if (!wait.observerOnly) count++;
    return count;
  }

  cancelObserverWaits() {
    for (const wait of this.waits.values()) if (wait.observerOnly) this.cancelWait(wait.waitId);
  }

  waitForRuns({ waitId, runIds, observerOnly = false, mode = 'all', waitMs = 30_000, timeoutMs = waitMs, initialStates = new Map(), initialHolds = new Set(), isCancelled = null }) {
    if (isCancelled?.()) {
      return Promise.resolve({ reason: 'cancelled' });
    }
    // A transfer may have completed while wait() was reading initial states.
    runIds = [...new Set(runIds.map(id => this.resolveEffectiveRunId(id)))];
    const lookup = id => this.runStates.get(id) || initialStates.get(id) || 'running';
    if (this._isWaitSatisfied({ runIds, mode, initialHolds }, lookup)) {
      return Promise.resolve({ reason: 'settled' });
    }
    const infinite = timeoutMs === null || timeoutMs === Infinity;
    if (!infinite && timeoutMs <= 0) {
      return Promise.resolve({ reason: 'timeout' });
    }
    return new Promise(resolveWait => {
      const timer = infinite ? null : setTimeout(() => {
        this.waits.delete(waitId);
        resolveWait({ reason: 'timeout' });
      }, timeoutMs);
      timer?.unref?.();
      this.waits.set(waitId, {
        waitId,
        observerOnly,
        runIds,
        mode,
        initialHolds,
        initialStates: new Map(runIds.map(id => [id, lookup(id)])),
        timer,
        resolve: resolveWait
      });
    });
  }

  cancelWait(waitId) {
    const wait = this.waits.get(waitId);
    if (!wait) return false;
    this.waits.delete(waitId);
    clearTimeout(wait.timer);
    wait.resolve({ reason: 'cancelled' });
    return true;
  }
}

// ---------------------------------------------------------------------------------------------
// Wire Delta Contract (shared by daemon SSE / UDS subscriptions and the CDP bridge).
// A running text event whose text extends what this channel last sent for the same
// `${runId}::${itemId}` is shipped as `payload: { ...rest, _delta, _offset }` (no `text`), where
// `text === lastSentText.slice(0, _offset) + _delta`. First sends, non-append rewrites, short texts
// and terminal events always carry the full `text`; terminal/non-running events drop the cache entry.
// ---------------------------------------------------------------------------------------------
export const WIRE_DELTA_MIN_CHARS = 256;
export const WIRE_DELTA_CACHE_MAX = 512;
// Receivers keep more entries than senders so a sender-side hit can never miss on the receiver.
export const WIRE_DELTA_DECODER_MAX = WIRE_DELTA_CACHE_MAX * 2;

const wireKey = event => `${event.runId}::${event.itemId}`;

function rememberBounded(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

export function createWireDeltaEncoder({ max = WIRE_DELTA_CACHE_MAX, minChars = WIRE_DELTA_MIN_CHARS } = {}) {
  const lastSent = new Map();
  const encodeEvent = event => {
    if (!event || typeof event !== 'object') return event;
    const key = wireKey(event);
    const payload = event.payload;
    const text = payload?.text;
    if (event.status !== 'running' || typeof text !== 'string') {
      lastSent.delete(key);
      return event;
    }
    const prev = lastSent.get(key);
    rememberBounded(lastSent, key, text, max);
    if (typeof prev === 'string' && prev.length >= minChars && text.length > prev.length && text.startsWith(prev)) {
      const { text: _full, ...rest } = payload;
      return { ...event, payload: { ...rest, _delta: text.slice(prev.length), _offset: prev.length } };
    }
    return event;
  };
  return {
    encodeEvent,
    encode(msg) {
      if (msg?.kind !== 'event' || !msg.event) return msg;
      const event = encodeEvent(msg.event);
      return event === msg.event ? msg : { ...msg, event };
    },
    reset() { lastSent.clear(); },
    get size() { return lastSent.size; }
  };
}

export function isWireDeltaEvent(event) {
  return typeof event?.payload?._delta === 'string' && Number.isSafeInteger(event.payload._offset);
}

/** Inverse of createWireDeltaEncoder; returns the full event, or null when the base text is unknown. */
export function createWireDeltaDecoder({ max = WIRE_DELTA_DECODER_MAX } = {}) {
  const known = new Map();
  const decodeEvent = event => {
    if (!event || typeof event !== 'object') return event;
    const key = wireKey(event);
    let full = event;
    if (isWireDeltaEvent(event)) {
      const { _delta, _offset, ...rest } = event.payload;
      const base = known.get(key);
      if (typeof base !== 'string' || _offset < 0 || base.length < _offset) {
        known.delete(key);
        return null;
      }
      full = { ...event, payload: { text: base.slice(0, _offset) + _delta, ...rest } };
    }
    const text = full.payload?.text;
    if (full.status === 'running' && typeof text === 'string') rememberBounded(known, key, text, max);
    else known.delete(key);
    return full;
  };
  return {
    decodeEvent,
    reset() { known.clear(); },
    get size() { return known.size; }
  };
}
