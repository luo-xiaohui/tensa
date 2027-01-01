import { displayRpcError } from '../../i18n/legacy.mjs';
import { setUiPreference, t } from '../../i18n/ui.mjs';
/**
 * Bidirectional CDP RPC Client + Reactive External Store (`useSyncExternalStore`)
 * for agy-subagents Native UI v7.
 * - Sends authenticated requests via `globalThis.__agysubNativeHost(JSON.stringify(...))`.
 * - Receives single or chunked replies via `__agysubNativeReceive` / `__agysubNativeReceiveChunk`.
 * - Receives real-time daemon EventBus pushes via `__agysubNativePush`.
 *
 * Streaming performance model:
 * - High-frequency `event` / `event_batch` pushes mutate state synchronously but notify subscribers
 *   at most once per animation frame (rAF; 16ms timer when rAF is unavailable, e.g. Node tests).
 *   `flush()` delivers a pending frame synchronously.
 * - Per-run `itemId -> index` maps give O(1) in-place streaming deltas and O(1) tail appends for
 *   monotonically increasing `seq`, so a delta never rescans or re-sorts the whole run.
 * - Data-sliced subscriptions (`sessions`, `session:<sid>`, `detail:<sid>`, `run:<runId>`, `settings`,
 *   `probes`, `status`, `prompts`): a streamed delta only wakes components subscribed to that run.
 *   Plain `subscribe(fn)` listeners keep receiving every delivery (legacy behaviour).
 */

import { HANDOFF_LIMITS } from '../../shared/handoff-contract.mjs';
import { OVERVIEW_LIMIT } from '../../shared/overview.mjs';
import { countRunningSessions, isInboxRunning, needsIntervention, LAST_VIEWED_KEY, readLastViewed, markSessionViewed as saveViewed, nextUnreadExpiry } from '../shared/attention-inbox.mjs';
import { translatedFailureHint, STORAGE_METHODS, UPGRADE_NOTICE } from '../shared/diagnostics-model.mjs';
import { LIVE_RUN_STATUSES, STATUS_PHASES, TERMINAL_RUN_STATUSES, statusPhaseForRunStatus } from '../../shared/status-phase.mjs';

// `/subagents` only has two modes: 'settings' (left sidebar entry) and 'workspace'
// (temporary fullscreen expanded from the Aux Pane workspace).
const ACTIVE_PROBE_BACKENDS = new Set(['claude', 'codex', 'agy', 'gemini-desktop']);

export function isRetryableProbeFailure(backend, probe) {
  if (!probe || probe.available !== false) return false;
  if (
    probe.implemented === false
    || probe.disabled === true
    || probe.reason === 'transport-not-implemented'
  ) {
    return false;
  }
  if (!ACTIVE_PROBE_BACKENDS.has(backend) && probe.configured === false) {
    return false;
  }
  return true;
}

export function shouldRetryProbes(probes, probeError = '') {
  if (probeError) return true;
  if (!probes || typeof probes !== 'object') return false;
  return Object.entries(probes).some(([backend, probe]) => isRetryableProbeFailure(backend, probe));
}

export const FULL_PAGE_TAB_STORAGE_KEY = 'agysub:fullpage-tab';

export function normalizeFullPageTab(tab) {
  return tab === 'workspace' ? 'workspace' : 'settings';
}

export function readRememberedFullPageTab(storage) {
  try {
    const store = storage === undefined ? globalThis.localStorage : storage;
    const raw = store?.getItem?.(FULL_PAGE_TAB_STORAGE_KEY);
    if (raw === 'workspace' || raw === 'settings') return raw;
  } catch {}
  return 'workspace';
}

export function writeRememberedFullPageTab(tab, storage) {
  const next = normalizeFullPageTab(tab);
  try {
    const store = storage === undefined ? globalThis.localStorage : storage;
    store?.setItem?.(FULL_PAGE_TAB_STORAGE_KEY, next);
  } catch {}
  return next;
}

const DETAIL_REFRESH_DEBOUNCE_MS = 120;
const DETAIL_MAX_FOLLOWUPS = 2;
const RUN_SESSION_MEMO_MAX = 1024;
export const CHUNK_TOTAL_MAX = 256;
export const DETAIL_CACHE_MAX = 30;
export const RUN_EVENTS_CACHE_MAX = 30;
const RUN_PROMPT_CACHE_MAX = 64;
const LIVE_MEMO_MAX = 512;
const SLICE_VERSION_MAX = 4096;
const FRAME_FALLBACK_MS = 100; // rAF can be paused in occluded windows: never hold a frame longer than this
const NO_RAF_FRAME_MS = 16;

/** Stable identity of a timeline item (itemId, or seq for legacy rows without an itemId). */
export function eventKey(ev) {
  return ev?.itemId != null && ev.itemId !== '' ? String(ev.itemId) : `#${ev?.seq ?? 0}`;
}

/** Reassemble a `{ _delta, _offset }` streaming event against the cached previous item. */
export function reassembleDeltaEvent(prev, ev) {
  const payload = ev?.payload;
  if (!payload || typeof payload !== 'object' || payload._delta === undefined || typeof payload._offset !== 'number') {
    return { ok: true, event: ev, mismatch: false };
  }
  const existingText = prev?.payload?.text;
  if (typeof existingText === 'string' && payload._offset >= 0 && existingText.length >= payload._offset) {
    const nextPayload = { ...payload, text: existingText.slice(0, payload._offset) + String(payload._delta) };
    delete nextPayload._delta;
    delete nextPayload._offset;
    return { ok: true, event: { ...ev, payload: nextPayload }, mismatch: false };
  }
  return { ok: false, event: null, mismatch: true };
}

/** Union two event lists by itemId keeping the newest `updatedSeq`, ordered by `seq`. */
export function mergeEventLists(existing = [], incoming = []) {
  const byItem = new Map(existing.map(ev => [eventKey(ev), ev]));
  for (const ev of incoming) {
    const key = eventKey(ev);
    const prev = byItem.get(key);
    const reassembled = reassembleDeltaEvent(prev, ev);
    if (!reassembled.ok) continue;
    const nextEv = reassembled.event;
    if (!prev || (nextEv.updatedSeq ?? 0) >= (prev.updatedSeq ?? 0)) byItem.set(key, nextEv);
  }
  return [...byItem.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

/**
 * React binding for data-sliced subscriptions. Re-renders only when one of `keys` (or a global
 * `emit()`) changed. Falls back to the global revision for stores without slice support.
 */
export function useStoreSlices(R, store, keys = []) {
  const list = keys.filter(Boolean).map(String);
  const sig = list.join('\n');
  const sliced = typeof store?.subscribeSlices === 'function' && typeof store?.getSliceVersion === 'function';
  const subscribe = R.useMemo(
    () => (sliced ? fn => store.subscribeSlices(sig ? sig.split('\n') : [], fn) : fn => store.subscribe(fn)),
    [store, sig, sliced]
  );
  const getSnapshot = sliced ? () => store.getSliceVersion(list) : () => store.getRevision();
  return R.useSyncExternalStore(subscribe, getSnapshot);
}

export function createRpcStore({ actionNonce, getConversationId, transport } = {}) {
  let reqSeq = 0;
  let revision = 0;
  let sessionRevision = 0;
  let summaryRevision = 0;
  let listSequence = 0;
  let disposed = false;
  const terminalStatuses = new Map();
  const pending = new Map();
  const chunks = new Map();
  const listeners = new Set(); // legacy global listeners: notified on every delivery
  const sliceListeners = new Map(); // slice key -> Set<fn>
  const sliceVersions = new Map(); // slice key -> globally unique, monotonically increasing version
  let versionSeq = 0;
  let epoch = 0; // bumped by `emit()` (explicit, global UI mutations)
  const dirtySlices = new Set();
  let dirtyAll = false;
  let frameId = 0;
  let frameTimer = null;
  let pruneQueued = false;

  const detailLoads = new Map(); // sessionId -> { promise, again, followups }
  const runEventLoads = new Map(); // runId -> promise (full `sinceSeq: 0` load)
  const runSyncLoads = new Map(); // runId -> promise (incremental `sinceSeq` catch-up)
  const detailTimers = new Map(); // sessionId -> debounce timer
  const deltaSyncTimers = new Map(); // runId -> debounce timer for delta offset gap catch-up
  const missingRunReloads = new Set(); // `${sessionId}|${runId}` already reloaded once for an unseen run
  const runIndexes = new Map(); // runId -> { list, map: Map<itemKey, index>, maxUpdatedSeq }
  const runVersions = new Map(); // runId -> synchronous per-run mutation counter (TurnView memo key)
  let runEventsGenSeq = 0;
  const runEventsGenerations = new Map(); // runId -> globally monotonic generation counter (survives drop/reload)
  const latestRunOwners = new Map(); // runId -> Set<sessionId> whose cached detail's latest turn is runId
  const staleRuns = new Map(); // runId -> Set<itemKey> still rendered from the previous daemon connection
  const partialRuns = new Set(); // runIds whose cached events were assembled from live pushes only
  const runLiveAt = new Map(); // runId -> last live push / sync timestamp (bounded)
  const detailSyncedAt = new Map(); // sessionId -> last full detail apply timestamp
  let rawBackendSessions = [];
  let localNativeSessions = [];
  let summaryAgyModels; // the short list that comes with the sessions, to notice a new one
  const archivedNativeIds = new Set();
  let lastNativeSig = '';
  let nativeReportTimer = null;

  const state = {
    daemonReady: false,
    activeRuns: 0,
    sessions: [],
    sessionsLoaded: false, // until the first list arrives an empty one says nothing
    archivedTotal: null,
    details: new Map(), // sessionId -> { session, runs, latestRunEvents } (LRU, see DETAIL_CACHE_MAX)
    runEvents: new Map(), // runId -> Event[] (LRU, see RUN_EVENTS_CACHE_MAX)
    runSessions: new Map(), // runId -> sessionId (learned from pushes & loaded details)
    runPrompts: new Map(), // runId -> { status: 'loading'|'ok'|'error', prompt, truncated, totalChars, error }
    probes: null,
    probing: false,
    probeError: '',
    settings: null,
    tamperedAlert: null,
    modelCatalog: null,
    capabilities: null,
    capabilitiesRevalidating: false,
    status: null,
    storageInventory: null,
    queuedBySession: new Map(),
    // `/subagents` full page state (see normalizeFullPageTab)
    fullPageTab: 'settings',
    fullPageSessionId: '',
    fullPageConvId: '',
    returnPath: '',
    pendingNewRunDraft: null,
    // Aux Pane (docked workspace) state
    auxSessionId: '',
    auxSelected: false,
    auxConvId: '',
    auxRole: '',
    auxStatus: 'completed',
    auxByConv: new Map(), // convId -> { sessionId, selected, role, status }
    overviewUiByConv: new Map() // convId -> { open, expandedAll, showSwept, historyExtra }
  };

  // ---------------------------------------------------------------------------------------------
  // Notification: dirty slices + frame coalescing
  // ---------------------------------------------------------------------------------------------

  function touch(...keys) {
    for (const key of keys) {
      if (key) dirtySlices.add(key);
    }
  }

  function cancelFrame() {
    if (frameId) {
      try { globalThis.cancelAnimationFrame?.(frameId); } catch {}
      frameId = 0;
    }
    if (frameTimer) {
      clearTimeout(frameTimer);
      frameTimer = null;
    }
  }

  function pruneSliceVersions() {
    if (sliceVersions.size <= SLICE_VERSION_MAX) return;
    for (const key of sliceVersions.keys()) {
      if (sliceVersions.size <= SLICE_VERSION_MAX) break;
      if (!sliceListeners.has(key)) sliceVersions.delete(key);
    }
  }

  /** Deliver every pending change now. Returns whether anything was delivered. */
  function deliver() {
    cancelFrame();
    if (!dirtyAll && dirtySlices.size === 0) return false;
    const all = dirtyAll;
    const keys = [...dirtySlices];
    dirtyAll = false;
    dirtySlices.clear();
    revision += 1;
    if (all) epoch += 1;
    for (const key of keys) {
      sliceVersions.delete(key);
      sliceVersions.set(key, ++versionSeq);
    }
    pruneSliceVersions();
    const targets = new Set(listeners);
    if (all) {
      for (const set of sliceListeners.values()) for (const fn of set) targets.add(fn);
    } else {
      for (const key of keys) for (const fn of sliceListeners.get(key) || []) targets.add(fn);
    }
    for (const fn of targets) {
      try { fn(); } catch {}
    }
    return true;
  }

  /** Coalesce pending changes into one delivery per animation frame. */
  function scheduleFlush() {
    if (disposed || frameId || frameTimer) return;
    // Each clears only its own handle, so that deliver() cancels the other one.
    const onFrame = () => { frameId = 0; deliver(); };
    const onTimer = () => { frameTimer = null; deliver(); };
    if (typeof globalThis.requestAnimationFrame === 'function') {
      try { frameId = globalThis.requestAnimationFrame(onFrame) || 0; } catch { frameId = 0; }
      frameTimer = setTimeout(onTimer, FRAME_FALLBACK_MS);
    } else {
      frameTimer = setTimeout(onTimer, NO_RAF_FRAME_MS);
    }
  }

  /** Synchronous targeted slice notification (avoids waking unrelated subscribers). */
  function notifySlices(...keys) {
    touch(...keys);
    deliver();
  }

  /** Synchronous global broadcast (explicit UI actions mutate arbitrary state). */
  function emit() {
    dirtyAll = true;
    deliver();
  }

  function flush() {
    return deliver();
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }

  function subscribeSlices(keys, fn) {
    const list = [...new Set((keys || []).filter(Boolean).map(String))];
    for (const key of list) {
      let set = sliceListeners.get(key);
      if (!set) {
        set = new Set();
        sliceListeners.set(key, set);
      }
      set.add(fn);
    }
    return () => {
      for (const key of list) {
        const set = sliceListeners.get(key);
        if (!set) continue;
        set.delete(fn);
        if (!set.size) sliceListeners.delete(key);
      }
    };
  }

  let lastViewed = readLastViewed();
  let expiryTimer;
  function refreshInbox() {
    touch('sessions');
    deliver();
  }
  function markSessionViewed(sessionId, ts = Date.now()) {
    if (!sessionId || !Number.isFinite(ts) || ts <= (lastViewed[sessionId] || 0)) return;
    lastViewed = saveViewed(sessionId, ts, lastViewed);
    refreshInbox();
  }
  function syncViewed(event) {
    if (event.key !== LAST_VIEWED_KEY && event.key !== null) return;
    lastViewed = readLastViewed();
    refreshInbox();
  }
  globalThis.addEventListener?.('storage', syncViewed);
  // A quiet console must also lose its blue dots at the 24-hour boundary.
  subscribeSlices(['sessions'], () => {
    clearTimeout(expiryTimer);
    const now = Date.now();
    const next = nextUnreadExpiry(state.sessions, lastViewed, now);
    if (Number.isFinite(next)) {
      expiryTimer = setTimeout(refreshInbox, Math.min(next - now, 2_147_483_647));
      expiryTimer.unref?.();
    }
  });

  // Schedule a single timer for the nearest active backend cooldown expiry so pills refresh automatically.
  let cooldownExpiryTimer = null;
  function scheduleCooldownExpiry() {
    if (cooldownExpiryTimer) {
      clearTimeout(cooldownExpiryTimer);
      cooldownExpiryTimer = null;
    }
    if (disposed) return;
    const healthMap = state.status?.backendHealth;
    if (!healthMap || typeof healthMap !== 'object') return;
    const now = Date.now();
    let nextResetAt = Infinity;
    for (const health of Object.values(healthMap)) {
      if (!health || typeof health !== 'object' || health.state !== 'cooldown') continue;
      const resetAt = Number(health.resetAtMs || 0);
      if (Number.isFinite(resetAt) && resetAt > now) {
        nextResetAt = Math.min(nextResetAt, resetAt);
      }
    }
    if (!Number.isFinite(nextResetAt)) return;
    const delay = Math.min(Math.max(1, nextResetAt - now + 1), 2_147_483_647);
    cooldownExpiryTimer = setTimeout(() => {
      cooldownExpiryTimer = null;
      if (disposed) return;
      touch('status');
      deliver();
    }, delay);
    cooldownExpiryTimer?.unref?.();
  }
  subscribeSlices(['status'], scheduleCooldownExpiry);

  // If status arrives while a backend quota probe is in flight (e.g. startup refresh or legacy HostLink
  // without snapshot.backendHealth), schedule a bounded 1.5s follow-up poll until probing settles.
  let quotaProbePollTimer = null;
  let quotaProbePollCount = 0;
  function cancelQuotaProbePoll({ resetCount = false } = {}) {
    if (quotaProbePollTimer) {
      clearTimeout(quotaProbePollTimer);
      quotaProbePollTimer = null;
    }
    if (resetCount) quotaProbePollCount = 0;
  }
  function scheduleQuotaProbePoll() {
    if (disposed) { cancelQuotaProbePoll({ resetCount: true }); return; }
    const healthMap = state.status?.backendHealth;
    const isProbing = Boolean(
      healthMap && typeof healthMap === 'object'
      && Object.values(healthMap).some(h => h && typeof h === 'object' && h.quotaSync?.state === 'probing')
    );
    if (!isProbing) {
      cancelQuotaProbePoll({ resetCount: true });
      return;
    }
    if (quotaProbePollTimer || quotaProbePollCount >= 20) return;
    quotaProbePollCount += 1;
    quotaProbePollTimer = setTimeout(() => {
      quotaProbePollTimer = null;
      if (!disposed) void loadStatus().catch(() => {});
    }, 1500);
    quotaProbePollTimer?.unref?.();
  }
  subscribeSlices(['status'], scheduleQuotaProbePoll);

  function getSliceVersion(keys) {
    let out = String(epoch);
    for (const key of keys || []) {
      if (key) out += `|${sliceVersions.get(String(key)) || 0}`;
    }
    return out;
  }

  function getRevision() {
    return revision;
  }

  // ---------------------------------------------------------------------------------------------
  // RPC transport
  // ---------------------------------------------------------------------------------------------

  function request(method, params = {}, options = {}) {
    const spaceWrite = method === 'gemini.space.isolate' || method === 'gemini.space.recall';
    const defaultTimeout = method.startsWith('codex.history.') ? 55_000 : spaceWrite ? 30_000
      // The service itself waits up to 20 seconds for the command.
      : method === 'backend.refreshQuota' ? 45_000 : method === 'gemini.space.status' ? 10_000 : 20_000;
    const timeoutMs = typeof options === 'number' ? options : options?.timeoutMs ?? defaultTimeout;
    return new Promise((resolve, reject) => {
      const host = transport || globalThis.__agysubNativeHost;
      if (typeof host !== 'function') {
        reject(new Error(t('子代理守护进程桥接未就绪')));
        return;
      }
      const started = Date.now();
      const id = `r_${++reqSeq}_${started}`;
      const deadlineMs = spaceWrite ? started + timeoutMs : undefined;
      const timer = setTimeout(() => {
        pending.delete(id);
        chunks.delete(id);
        reject(Object.assign(new Error(method === 'backend.refreshQuota' ? t('查询额度超时，请稍后再试。') : t`请求超时: ${method}`), { code: 'timeout' }));
      }, timeoutMs);
      pending.set(id, { method, resolve, reject, timer });
      try {
        host(JSON.stringify({ id, nonce: actionNonce, method, params, deadlineMs }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  function receive(id, reply) {
    const entry = pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(id);
    chunks.delete(id);
    const worktreeConflict = entry.method === 'worktree.apply' && reply?.ok === false
      && (reply.outcome === 'conflict' || reply.conflict === true);
    if (reply?.error && !worktreeConflict) {
      const err = new Error(reply.error);
      const rawMessage = err.message;
      // Dialogs retain this error across language changes. Recovery still needs the original.
      Object.defineProperties(err, {
        rawMessage: { value: rawMessage },
        message: { get: () => displayRpcError(rawMessage, t, err.code) }
      });
      if (reply.code) err.code = reply.code;
      if (reply.transport === 'disconnect' || reply.transport === 'timeout') err.transport = reply.transport;
      if (reply.retryAfterMs) err.retryAfterMs = reply.retryAfterMs;
      if (reply.ignoredFiles) {
        err.ignoredFiles = reply.ignoredFiles;
        err.ignoredFileCount = reply.ignoredFileCount;
        err.ignoredFilesTruncated = reply.ignoredFilesTruncated;
      }
      if (reply.overlappingDirtyFiles) err.overlappingDirtyFiles = reply.overlappingDirtyFiles;
      if (reply.targetDirtyCount != null) err.targetDirtyCount = reply.targetDirtyCount;
      if (reply.conflict !== undefined) err.conflict = reply.conflict;
      entry.reject(err);
    } else {
      if ((entry.method === 'panel.preferences' || entry.method === 'sessions.list')
          && reply?.capabilities && typeof reply.capabilities === 'object' && !disposed) {
        state.capabilities = reply.capabilities;
        touch('status', 'settings');
      }
      if (reply?.ok === false && typeof reply.message === 'string') {
        entry.resolve({ ...reply, get message() { return displayRpcError(reply.message, t, reply.code); } });
      } else {
        entry.resolve(reply);
      }
    }
  }

  function receiveChunk(id, index, total, chunk) {
    if (!pending.has(id)) return;
    const rec = chunks.get(id);
    const validTotal = Number.isInteger(total) && total >= 1 && total <= CHUNK_TOTAL_MAX;
    const validIndex = Number.isInteger(index) && index >= 0 && index < total;
    if (!validTotal || !validIndex || typeof chunk !== 'string' || (rec && rec.total !== total)) {
      // A malformed chunk header can never complete: fail fast instead of waiting for the 20s timeout
      chunks.delete(id);
      receive(id, { error: t('响应分片参数非法'), code: 'rpc-chunk-invalid' });
      return;
    }
    const entry = rec || { total, parts: new Array(total), received: 0 };
    if (!rec) chunks.set(id, entry);
    if (entry.parts[index] === undefined) {
      entry.parts[index] = chunk;
      entry.received += 1;
    }
    if (entry.received >= entry.total) {
      chunks.delete(id);
      try {
        const parsed = JSON.parse(entry.parts.join(''));
        receive(id, parsed);
      } catch {
        receive(id, { error: t('响应分片解析失败') });
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Bounded caches (LRU) & per-run bookkeeping
  // ---------------------------------------------------------------------------------------------

  function remember(map, key, value, max) {
    map.delete(key);
    map.set(key, value);
    while (map.size > max) map.delete(map.keys().next().value);
  }

  function markLive(runId) {
    if (runId) remember(runLiveAt, runId, Date.now(), LIVE_MEMO_MAX);
  }

  /** Reading old events is not activity: take the time of the newest one, not the time of reading. */
  function markEvents(runId, events) {
    const eventAt = Math.max(0, ...events.map(ev => Number(ev?.updatedAt || ev?.createdAt || 0) || 0));
    if (eventAt > 0) remember(runLiveAt, runId, Math.max(runLiveAt.get(runId) || 0, eventAt), LIVE_MEMO_MAX);
    return eventAt > 0;
  }

  function bumpRun(runId) {
    runVersions.set(runId, (runVersions.get(runId) || 0) + 1);
    remember(runEventsGenerations, runId, ++runEventsGenSeq, SLICE_VERSION_MAX);
    touch(`run:${runId}`);
  }

  function openSessionIds() {
    return [...new Set([state.auxSessionId, state.fullPageSessionId].filter(Boolean))];
  }

  function protectedSessions() {
    const keep = new Set(openSessionIds());
    for (const sid of detailLoads.keys()) keep.add(sid);
    for (const sid of detailTimers.keys()) keep.add(sid);
    return keep;
  }

  function protectedRuns() {
    const keep = new Set();
    for (const sid of openSessionIds()) {
      for (const run of state.details.get(sid)?.runs || []) if (run?.runId) keep.add(run.runId);
    }
    // A cached detail shares its latest turn's array: evicting it would free nothing
    for (const runId of latestRunOwners.keys()) keep.add(runId);
    for (const runId of runEventLoads.keys()) keep.add(runId);
    for (const runId of runSyncLoads.keys()) keep.add(runId);
    for (const row of state.sessions) {
      if (row?.latestRunId && LIVE_RUN_STATUSES.includes(row.latestRunStatus || row.status)) keep.add(row.latestRunId);
    }
    return keep;
  }

  function releaseLatestOwner(sessionId, runId) {
    const owners = runId ? latestRunOwners.get(runId) : null;
    if (!owners) return;
    owners.delete(sessionId);
    if (!owners.size) latestRunOwners.delete(runId);
  }

  function dropDetail(sessionId) {
    const det = state.details.get(sessionId);
    releaseLatestOwner(sessionId, det?.runs?.at?.(-1)?.runId);
    state.details.delete(sessionId);
    detailSyncedAt.delete(sessionId);
    touch(`detail:${sessionId}`);
  }

  function dropRunEvents(runId) {
    state.runEvents.delete(runId);
    runIndexes.delete(runId);
    runVersions.delete(runId);
    remember(runEventsGenerations, runId, ++runEventsGenSeq, SLICE_VERSION_MAX);
    staleRuns.delete(runId);
    partialRuns.delete(runId);
    touch(`run:${runId}`);
  }

  /** Evict least-recently-used inactive details / run timelines beyond their caps. */
  function pruneCaches() {
    pruneQueued = false;
    if (state.details.size > DETAIL_CACHE_MAX) {
      const keep = protectedSessions();
      for (const sid of [...state.details.keys()]) {
        if (state.details.size <= DETAIL_CACHE_MAX) break;
        if (!keep.has(sid)) dropDetail(sid);
      }
    }
    if (state.runEvents.size > RUN_EVENTS_CACHE_MAX) {
      const keep = protectedRuns();
      for (const runId of [...state.runEvents.keys()]) {
        if (state.runEvents.size <= RUN_EVENTS_CACHE_MAX) break;
        if (!keep.has(runId)) dropRunEvents(runId);
      }
    }
  }

  function indexFor(runId, list) {
    let idx = runIndexes.get(runId);
    if (idx && idx.list === list) return idx;
    const map = new Map();
    let maxUpdatedSeq = 0;
    for (let i = 0; i < list.length; i++) {
      map.set(eventKey(list[i]), i);
      const upd = Number(list[i]?.updatedSeq ?? list[i]?.seq ?? 0);
      if (upd > maxUpdatedSeq) maxUpdatedSeq = upd;
    }
    idx = { list, map, maxUpdatedSeq };
    runIndexes.set(runId, idx);
    return idx;
  }

  function insertSorted(list, ev) {
    const seq = Number(ev.seq ?? 0);
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (Number(list[mid]?.seq ?? 0) <= seq) lo = mid + 1;
      else hi = mid;
    }
    list.splice(lo, 0, ev);
  }

  const deltaSyncAgain = new Set();

  function scheduleDeltaSync(runId) {
    if (!runId || disposed) return;
    if (deltaSyncTimers.has(runId) || deltaSyncAgain.has(runId)) return;
    const nonce = actionNonce;
    const pendingLoad = runEventLoads.get(runId) || runSyncLoads.get(runId);
    if (pendingLoad) {
      // A request started before this gap may already have taken its snapshot.
      deltaSyncAgain.add(runId);
      void pendingLoad.catch(() => {}).then(() => {
        if (!disposed && nonce === actionNonce && deltaSyncAgain.delete(runId)) scheduleDeltaSync(runId);
      });
      return;
    }
    const timer = setTimeout(() => {
      deltaSyncTimers.delete(runId);
      if (disposed || nonce !== actionNonce) return;
      // A keep-alive may have started during debounce. Queue behind it, since an
      // unrelated item can already have advanced maxUpdatedSeq past the gap.
      if (runSyncLoads.has(runId)) return scheduleDeltaSync(runId);
      void loadRunEvents(runId).catch(() => {});
    }, 80);
    timer?.unref?.();
    deltaSyncTimers.set(runId, timer);
  }

  /**
   * Merge one live event into its run timeline in place.
   * Fast paths: O(1) replace of a streamed item (same itemId & seq) and O(1) append for a
   * monotonically increasing `seq`. Out-of-order items fall back to a binary insert.
   * Handles `{ _delta, _offset }` streaming frames with gap self-healing via debounced full reload.
   * Returns whether the timeline changed.
   */
  function mergeEvent(runId, ev) {
    if (!runId || !ev) return false;
    if (ev.type === 'status_line') {
      const terminal = terminalStatuses.get(runId);
      if (terminal && ev.payload?.phase !== statusPhaseForRunStatus(terminal)) return false;
    }
    let list = state.runEvents.get(runId);
    const hasDelta = ev?.payload && typeof ev.payload === 'object'
      && ev.payload._delta !== undefined && typeof ev.payload._offset === 'number';
    if (!list) {
      if (hasDelta) {
        scheduleDeltaSync(runId);
        return false;
      }
      list = [];
      state.runEvents.set(runId, list);
      partialRuns.add(runId);
      pruneQueued = true;
    }
    const idx = indexFor(runId, list);
    const key = eventKey(ev);
    const pos = idx.map.get(key);
    const cur = pos !== undefined ? list[pos] : undefined;
    const stale = staleRuns.get(runId);
    const fromOldOwner = Boolean(pos !== undefined && stale?.has(key));
    if (hasDelta) {
      if (cur && !fromOldOwner && (ev.updatedSeq ?? 0) <= (cur.updatedSeq ?? 0)) return false;
      const reassembled = reassembleDeltaEvent(cur, ev);
      if (!reassembled.ok) {
        scheduleDeltaSync(runId);
        return false;
      }
      ev = reassembled.event;
    }
    if (pos !== undefined) {
      if (!fromOldOwner && (ev.updatedSeq ?? 0) < (cur?.updatedSeq ?? 0)) return false;
      if (fromOldOwner) stale.delete(key);
      if ((cur?.seq ?? 0) === (ev.seq ?? 0)) {
        list[pos] = ev;
      } else {
        list.splice(pos, 1);
        insertSorted(list, ev);
        runIndexes.delete(runId);
      }
    } else if (!list.length || (ev.seq ?? 0) >= (list[list.length - 1]?.seq ?? 0)) {
      idx.map.set(key, list.length);
      list.push(ev);
    } else {
      insertSorted(list, ev);
      runIndexes.delete(runId);
    }
    const live = runIndexes.get(runId);
    const upd = Number(ev.updatedSeq ?? ev.seq ?? 0);
    if (live && upd > live.maxUpdatedSeq) live.maxUpdatedSeq = upd;
    bumpRun(runId);
    return true;
  }

  /** Atomically swap a run's timeline (detail / full event load) and keep owning details in sync. */
  function replaceRunEvents(runId, list, { complete = false } = {}) {
    state.runEvents.delete(runId);
    state.runEvents.set(runId, list);
    runIndexes.delete(runId);
    staleRuns.delete(runId);
    if (complete) partialRuns.delete(runId);
    for (const sid of latestRunOwners.get(runId) || []) {
      const det = state.details.get(sid);
      if (det && det.latestRunEvents !== list) state.details.set(sid, { ...det, latestRunEvents: list });
      touch(`detail:${sid}`);
    }
    bumpRun(runId);
    pruneQueued = true;
  }

  /** Current timeline without items still rendered from a previous connection. */
  function freshEvents(runId) {
    const current = state.runEvents.get(runId) || [];
    const stale = staleRuns.get(runId);
    return stale ? current.filter(ev => !stale.has(eventKey(ev))) : current;
  }

  function rememberRunSession(runId, sessionId) {
    if (!runId || !sessionId) return;
    remember(state.runSessions, runId, sessionId, RUN_SESSION_MEMO_MAX);
  }

  function detailHasRun(sessionId, runId) {
    const det = state.details.get(sessionId);
    return Boolean(det?.runs?.some(r => r.runId === runId));
  }

  /** Debounced + de-duplicated background detail refresh (never throws, never floods the RPC bridge). */
  function scheduleDetailRefresh(sessionId, delayMs = DETAIL_REFRESH_DEBOUNCE_MS) {
    if (!sessionId || detailTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      detailTimers.delete(sessionId);
      void loadSessionDetail(sessionId).catch(() => {});
    }, delayMs);
    detailTimers.set(sessionId, timer);
  }

  function isDetailLoading(sessionId) {
    return detailLoads.has(sessionId) || detailTimers.has(sessionId);
  }

  function patchSessionRows(predicate, patch) {
    const changedIds = [];
    const applyPatch = list => list.map(row => {
      if (!predicate(row)) return row;
      const delta = patch(row);
      if (Object.keys(delta).every(k => Object.is(row[k], delta[k]))) return row;
      changedIds.push(row.sessionId);
      return { ...row, ...delta };
    });
    const next = applyPatch(state.sessions);
    if (changedIds.length) {
      state.sessions = next;
      state.sessionsLoaded = true;
      rawBackendSessions = rawBackendSessions.map(row => {
        if (!predicate(row)) return row;
        const delta = patch(row);
        return Object.keys(delta).every(k => Object.is(row[k], delta[k])) ? row : { ...row, ...delta };
      });
    }
    return changedIds;
  }

  function applyLiveEvent(runId, sessionId, ev) {
    if (!runId || !ev) return;
    const fresh = mergeEvent(runId, ev);
    markLive(runId);
    // Remember ownership of brand-new runs (detail/snapshot may still be in flight)
    rememberRunSession(runId, sessionId);
    const ownerSid = sessionId || state.runSessions.get(runId) || '';

    // Instant status line (no need to wait for the throttled snapshot). A late/replayed older
    // status_line (rejected by mergeEvent) must not roll a row back to e.g. waiting_approval.
    if (fresh && ev.type === 'status_line' && typeof ev.payload?.text === 'string' && ev.payload.text) {
      const text = ev.payload.text;
      const phase = ev.payload.phase === 'approval_required' ? 'waiting_approval'
        : STATUS_PHASES.has(ev.payload.phase) ? ev.payload.phase : 'running';
      let interventionChanged = false;
      const changed = patchSessionRows(
        row => row.latestRunId === runId || (!row.latestRunId && ownerSid && row.sessionId === ownerSid),
        row => {
          if (TERMINAL_RUN_STATUSES.has(row.latestRunStatus) && phase !== statusPhaseForRunStatus(row.latestRunStatus)) return {};
          if (needsIntervention(row) !== needsIntervention({ ...row, latestStatusPhase: phase })) interventionChanged = true;
          return { latestStatusLine: text, latestStatusPhase: phase };
        }
      );
      if (interventionChanged) touch('sessions');
      if (changed.length) touch('sessions:live', ...changed.map(sid => `session:${sid}`));
    }

    // Open workspace session not yet loaded / missing this (new) turn -> pull its detail once
    for (const sid of openSessionIds()) {
      if (ownerSid && ownerSid !== sid) continue;
      if (!ownerSid) {
        const row = state.sessions.find(r => r.sessionId === sid);
        if (state.details.has(sid) && row?.latestRunId !== runId) continue;
      }
      if (!state.details.has(sid)) {
        scheduleDetailRefresh(sid);
      } else if (!detailHasRun(sid, runId)) {
        const key = `${sid}|${runId}`;
        if (!missingRunReloads.has(key)) {
          missingRunReloads.add(key);
          if (missingRunReloads.size > 256) missingRunReloads.delete(missingRunReloads.values().next().value);
          scheduleDetailRefresh(sid);
        }
      }
    }
  }

  let snapshotShowHostNative = null;
  let lastReportedNativeSig = '';
  let lastNativeConvId = '';
  let lastNativeItems = [];

  function rememberTerminalStatus(runId, status) {
    if (!runId || runId.startsWith('nativerun:') || !TERMINAL_RUN_STATUSES.has(status)) return;
    remember(terminalStatuses, runId, status, RUN_SESSION_MEMO_MAX);
  }

  function shouldShowHostNative() {
    if (typeof state.settings?.global?.showHostNativeSubagents === 'boolean') {
      return state.settings.global.showHostNativeSubagents;
    }
    if (typeof snapshotShowHostNative === 'boolean') return snapshotShowHostNative;
    return true;
  }

  function toAntigravityNativeRow(conversationId, item) {
    const nativeId = String(item?.id || '').trim();
    const sessionId = `native:antigravity:${nativeId}`;
    const status = ['running', 'completed', 'interrupted', 'failed'].includes(item?.status)
      ? item.status
      : 'completed';
    const createdAt = Number(item?.createdAt || 0) || 0;
    const updatedAt = Number(item?.updatedAt || createdAt || 0) || 0;
    const stepCount = Number(item?.stepCount || 0) || 0;
    return {
      sessionId,
      origin: 'host-native',
      readOnly: true,
      nativeHost: 'antigravity',
      hostKind: 'antigravity',
      nativeId,
      nativeParentId: String(item?.parentId || conversationId || ''),
      conversationId: String(item?.rootConversationId || conversationId || ''),
      ownerKey: '',
      backend: 'agy',
      get title() { return String(item?.title || item?.role || item?.typeName || '').trim() || t('子代理'); },
      role: String(item?.role || item?.typeName || '').trim(),
      model: String(item?.model || '').trim(),
      status,
      latestStatus: status,
      latestRunStatus: status,
      latestRunId: `nativerun:${sessionId}`,
      hasActiveRun: status === 'running',
      detailRevision: `${updatedAt}:${status}:${stepCount}`,
      stepCount,
      createdAt,
      updatedAt,
      archived: false
    };
  }

  function recomputeSessions() {
    const showNative = shouldShowHostNative();
    const byId = new Map();
    for (const row of rawBackendSessions) {
      if (!row?.sessionId) continue;
      if (!showNative && row.origin === 'host-native') continue;
      byId.set(row.sessionId, row);
    }
    if (showNative && localNativeSessions.length > 0) {
      for (const localRow of localNativeSessions) {
        if (!localRow?.sessionId) continue;
        const existing = byId.get(localRow.sessionId);
        if (existing) {
          const liveRunning = localRow.status === 'running';
          const resolvedStatus = liveRunning
            ? 'running'
            : (existing.status === 'archived' ? 'archived' : (localRow.status || existing.status));
          byId.set(localRow.sessionId, {
            ...localRow,
            ...existing,
            get title() { return localRow.title || existing.title; },
            role: localRow.role || existing.role,
            model: existing.model || localRow.model,
            status: resolvedStatus,
            latestStatus: resolvedStatus,
            latestRunStatus: resolvedStatus === 'archived' ? (existing.latestRunStatus || localRow.latestRunStatus) : resolvedStatus,
            hasActiveRun: resolvedStatus === 'running',
            stepCount: Math.max(Number(existing.stepCount || 0), Number(localRow.stepCount || 0)),
            updatedAt: Math.max(Number(existing.updatedAt || 0), Number(localRow.updatedAt || 0))
          });
        } else {
          if (archivedNativeIds.has(localRow.sessionId) && localRow.status !== 'running') continue;
          byId.set(localRow.sessionId, localRow);
        }
      }
    }
    state.sessions = [...byId.values()];
    state.sessionsLoaded = true;
  }

  /** `row` lends its wording, `current` is the row being changed. */
  function terminalFields(status, row, current = row) {
    const latestStatusPhase = statusPhaseForRunStatus(status);
    const staleCancelling = /^(?:正在中止|正在停止)/.test(String(row?.latestStatusLine || ''));
    let latestStatusLine = row?.latestStatusPhase === latestStatusPhase && !staleCancelling ? (row.latestStatusLine || '') : '';
    if (status === 'cancelled') latestStatusLine = '已取消';
    if (status === 'interrupted' && !latestStatusLine) latestStatusLine = '已停止';
    return {
      ...(status === 'cancelled' && row.status !== 'archived' && {
        status, hasActiveRun: false,
        ...(row.latestExecutionPhase === 'verifying' && { latestExecutionPhase: 'finished', latestVerificationStatus: 'cancelled' })
      }),
      // Whether it still runs is known at once, not only with the next snapshot.
      ...(!['cancelled', 'cancel_unconfirmed'].includes(status) && current?.status !== 'archived' && {
        hasActiveRun: false, ...(['queued', 'starting', 'running', 'cancelling'].includes(current?.status) && { status: status === 'completed' ? 'idle' : status })
      }),
      latestRunStatus: status,
      latestStatusPhase,
      latestStatusLine
    };
  }

  function tokensAdvanced(nextTokens, prevTokens) {
    if (nextTokens === prevTokens) return false;
    if (!nextTokens || !prevTokens || typeof nextTokens !== 'object' || typeof prevTokens !== 'object') {
      return nextTokens !== prevTokens;
    }
    const keys = new Set([...Object.keys(nextTokens), ...Object.keys(prevTokens)]);
    for (const k of keys) {
      if (nextTokens[k] !== prevTokens[k]) return true;
    }
    return false;
  }

  function applySessionRows(rows) {
    const previous = new Map();
    for (const row of rawBackendSessions) {
      if (row.latestRunId) previous.set(row.latestRunId, row);
    }
    const now = Date.now();
    rawBackendSessions = rows.map(row => {
      if (row?.origin === 'host-native') return row;
      const status = row.latestRunStatus;
      const terminal = terminalStatuses.get(row.latestRunId);
      const resolved = terminal && (!TERMINAL_RUN_STATUSES.has(status) || status === 'cancel_unconfirmed')
        ? terminal : status;
      let nextRow = row;
      if (TERMINAL_RUN_STATUSES.has(resolved)) {
        rememberTerminalStatus(row.latestRunId, resolved);
        if (status !== resolved || row.latestStatusPhase !== statusPhaseForRunStatus(resolved)) {
          nextRow = { ...row, ...terminalFields(resolved, resolved === 'cancelled' ? row : previous.get(row.latestRunId), row) };
        }
      }
      if (nextRow?.latestRunId && isInboxRunning(nextRow)) {
        const prev = previous.get(nextRow.latestRunId);
        const existingLiveAt = runLiveAt.get(nextRow.latestRunId) || 0;
        const rowUpdated = Number(nextRow.updatedAt || 0);
        const safeRowUpdated = Number.isFinite(rowUpdated) && rowUpdated > 0 ? rowUpdated : 0;
        const eventAt = Number(nextRow.latestEventAt || 0);
        if (eventAt > 0) {
          // The service knows when this run last did something. `updatedAt` stands still while it works.
          remember(runLiveAt, nextRow.latestRunId, Math.max(existingLiveAt, eventAt), LIVE_MEMO_MAX);
        } else if (!prev || !existingLiveAt) {
          const initialAt = Math.max(existingLiveAt, safeRowUpdated || now);
          remember(runLiveAt, nextRow.latestRunId, initialAt, LIVE_MEMO_MAX);
        } else {
          const prevUpdated = Number(prev.updatedAt || 0);
          const changed = safeRowUpdated > (Number.isFinite(prevUpdated) ? prevUpdated : 0)
            || (nextRow.latestStatusLine || '') !== (prev.latestStatusLine || '')
            || (nextRow.latestStatusPhase || '') !== (prev.latestStatusPhase || '')
            || nextRow.contextWindow?.usedPercent !== prev.contextWindow?.usedPercent
            || tokensAdvanced(nextRow.tokens, prev.tokens);
          if (changed) {
            const nextAt = Math.max(existingLiveAt, safeRowUpdated, now);
            remember(runLiveAt, nextRow.latestRunId, nextAt, LIVE_MEMO_MAX);
          }
        }
      }
      return nextRow;
    });
    recomputeSessions();
  }

  function scheduleNativeReport(convId, list, sig) {
    if (nativeReportTimer) {
      clearTimeout(nativeReportTimer);
      nativeReportTimer = null;
    }
    if (!convId || disposed || sig === lastReportedNativeSig) return;
    const nonce = actionNonce;
    const payloadItems = list.map(it => ({ ...it }));
    nativeReportTimer = setTimeout(() => {
      nativeReportTimer = null;
      if (disposed || nonce !== actionNonce) return;
      void request('nativeSubagents.report', { conversationId: convId, items: payloadItems })
        .then(res => {
          if (nonce === actionNonce && res?.ok === true) {
            lastReportedNativeSig = sig;
            if (Array.isArray(res.archivedIds)) {
              const prevSize = archivedNativeIds.size;
              let diff = res.archivedIds.length !== prevSize;
              if (!diff) {
                for (const id of res.archivedIds) {
                  if (!archivedNativeIds.has(id)) { diff = true; break; }
                }
              }
              if (diff) {
                archivedNativeIds.clear();
                for (const id of res.archivedIds) archivedNativeIds.add(id);
                recomputeSessions();
                touch('sessions', 'sessions:live');
                deliver();
              }
            }
          }
        })
        .catch(() => {});
    }, 400);
    nativeReportTimer?.unref?.();
  }

  function syncAntigravityNativeSubagents(conversationId = '', items = []) {
    const convId = String(conversationId || '').trim();
    const list = Array.isArray(items) ? items.filter(it => it && it.id && !it.isSideQuestion) : [];
    const sig = `${convId}|${list.map(it => `${it.id}:${it.status || ''}:${Number(it.stepCount || 0)}:${it.title || ''}`).join(',')}`;
    lastNativeConvId = convId;
    lastNativeItems = list;
    const localChanged = sig !== lastNativeSig;
    if (localChanged) {
      lastNativeSig = sig;
      localNativeSessions = convId ? list.map(it => toAntigravityNativeRow(convId, it)) : [];
      recomputeSessions();
      touch('sessions', 'sessions:live');
      deliver();
    }
    if (convId && sig !== lastReportedNativeSig) {
      scheduleNativeReport(convId, list, sig);
    }
    return localChanged;
  }

  let resyncSessionsTimer = null;
  function scheduleSessionResync(delayMs = 250) {
    if (disposed || resyncSessionsTimer) return;
    const nonce = actionNonce;
    resyncSessionsTimer = setTimeout(() => {
      resyncSessionsTimer = null;
      if (disposed || nonce !== actionNonce) return;
      void refreshSessions().catch(() => {});
    }, delayMs);
    resyncSessionsTimer?.unref?.();
  }

  // A status read started before a save can arrive after the preference event.
  let languageVersion = 0;
  let language;
  function applyLanguage(value, version = 0) {
    if (!value) return;
    if (version >= languageVersion) {
      languageVersion = version;
      language = value;
      setUiPreference(value);
    }
    if (!Object.hasOwn(state.settings?.global || {}, 'uiLanguage')) return;
    if (version > state.settings.version && version === languageVersion) {
      void loadSettings().catch(() => {});
    } else if (state.settings.global.uiLanguage !== language) {
      state.settings = { ...state.settings, global: { ...state.settings.global, uiLanguage: language } };
      touch('settings');
    }
  }

  function handlePush(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === 'ui_language') {
      applyLanguage(msg.uiLanguage, msg.settingsVersion);
      deliver();
      return;
    }
    if (msg.kind === 'connection') {
      state.reconnecting = !msg.ready;
      state.daemonReady = !!msg.ready;
      touch('sessions','status');
      deliver();
      return;
    }
    if (msg.kind === 'snapshot') {
      if (state.reconnecting && msg.daemonReady) {
        state.reconnecting = false;
        for (const sid of openSessionIds()) {
          scheduleDetailRefresh(sid);
          const id = msg.sessions?.find(row => row.sessionId === sid)?.latestRunId;
          if (id) void syncRunEvents(id).catch(() => {});
        }
      }
      if (typeof msg.showHostNativeSubagents === 'boolean') {
        snapshotShowHostNative = msg.showHostNativeSubagents;
      }
      const activeConv = getConversationId ? getConversationId() : '';
      if (getConversationId && typeof msg.conversationId === 'string' && msg.conversationId !== activeConv) {
        if (activeConv) scheduleSessionResync(180);
        if (msg.conversationId) return;
      }
      if (Number.isInteger(msg.revision)) {
        if (msg.revision <= summaryRevision) return;
        summaryRevision = msg.revision;
      }
      sessionRevision += 1;
      state.daemonReady = Boolean(msg.daemonReady);
      if (Number.isInteger(msg.archivedTotal)) state.archivedTotal = msg.archivedTotal;
      if (Array.isArray(msg.sessions)) applySessionRows(msg.sessions);
      // Taken before a run ended, but arriving after it: the count is too high by that run.
      const ended = (Array.isArray(msg.sessions) ? msg.sessions : []).filter(row => row?.origin !== 'host-native'
        && !TERMINAL_RUN_STATUSES.has(row?.latestRunStatus) && isInboxRunning(row)
        && ![undefined, 'cancel_unconfirmed'].includes(terminalStatuses.get(row.latestRunId))).length;
      state.activeRuns = msg.activeRuns != null
        ? Math.max(0, Number(msg.activeRuns || 0) - ended)
        : countRunningSessions(state.sessions, { includeHostNative: false });
      // An explicit zero must also supersede the Web badge's last status.get fallback.
      const incomingHealth = msg.backendHealth && typeof msg.backendHealth === 'object' ? msg.backendHealth : null;
      if (state.status && (msg.activeRuns != null || Array.isArray(msg.sessions) || incomingHealth)) {
        state.status = {
          ...state.status,
          activeRuns: state.activeRuns,
          ...(incomingHealth ? { backendHealth: incomingHealth } : {})
        };
      } else if (!state.status && incomingHealth) {
        state.status = { activeRuns: state.activeRuns, backendHealth: incomingHealth };
      }
      // Catch-all: an open session whose latest run is unknown to its cached detail gets refreshed
      for (const sid of openSessionIds()) {
        const row = state.sessions.find(r => r.sessionId === sid);
        if (row?.latestRunId && state.details.has(sid) && !detailHasRun(sid, row.latestRunId)) {
          scheduleDetailRefresh(sid);
        }
      }
      touch('sessions', 'sessions:live', 'status');
      deliver();
      return;
    }
    if (msg.kind === 'quota_switch_changed') {
      scheduleStatusRefresh();
      return;
    }
    if (msg.kind === 'follow_up_changed') {
      if (state.details.has(msg.sessionId) || openSessionIds().includes(msg.sessionId)) {
        scheduleDetailRefresh(msg.sessionId);
      }
      return;
    }
    if (msg.kind === 'sessions_changed') {
      const changedIds = Array.isArray(msg.sessionIds) ? msg.sessionIds.filter(Boolean) : [];
      if (msg.action === 'deleted' && changedIds.length) {
        applyDeleteLocal(changedIds);
      } else if (changedIds.length) {
        for (const sid of openSessionIds()) {
          if (changedIds.includes(sid)) scheduleDetailRefresh(sid, 60);
        }
      }
      scheduleSessionResync(80);
      return;
    }
    if (msg.kind === 'event_batch' && Array.isArray(msg.items)) {
      for (const item of msg.items) {
        try {
          applyLiveEvent(item?.runId || item?.event?.runId, item?.sessionId || '', item?.event);
        } catch {}
      }
      if (pruneQueued) pruneCaches();
      scheduleFlush();
      return;
    }
    if (msg.kind === 'event' && msg.event) {
      applyLiveEvent(msg.runId || msg.event.runId, msg.sessionId || '', msg.event);
      if (pruneQueued) pruneCaches();
      scheduleFlush();
      return;
    }
    if (msg.kind === 'run_status') {
      sessionRevision += 1;
      const runId = msg.runId || '';
      rememberTerminalStatus(runId, msg.status);
      const sid = msg.sessionId || state.runSessions.get(runId) || '';
      rememberRunSession(runId, sid);
      if (msg.status === 'cancel_unconfirmed' || msg.status === 'cancelled') {
        runLiveAt.delete(runId);
      } else if (!TERMINAL_RUN_STATUSES.has(msg.status)) {
        markLive(runId);
      }
      const targets = new Set();
      if (sid && (state.details.has(sid) || openSessionIds().includes(sid))) targets.add(sid);
      for (const owner of latestRunOwners.get(runId) || []) targets.add(owner);
      for (const target of targets) scheduleDetailRefresh(target);
      // Reflect real run transitions immediately on summary rows (snapshot follows shortly after)
      if (runId && msg.status) {
        const status = terminalStatuses.get(runId) || msg.status;
        const changed = patchSessionRows(
          row => row.latestRunId === runId || (status === 'queued' && sid && row.sessionId === sid),
          row => TERMINAL_RUN_STATUSES.has(status) ? terminalFields(status, row) : ({
            latestRunId: runId,
            ...(row.latestRunId !== runId && { latestExecutionPhase: undefined, latestVerificationStatus: undefined }),
            latestRunStatus: status,
            latestStatusPhase: status === 'running' && row.latestRunId === runId
              ? row.latestStatusPhase || 'running'
              : statusPhaseForRunStatus(status)
          })
        );
        touch(...changed.map(id => `session:${id}`));
        if (changed.length) {
          const nextActive = countRunningSessions(state.sessions, { includeHostNative: false });
          if (nextActive !== state.activeRuns) {
            state.activeRuns = nextActive;
            if (state.status) state.status = { ...state.status, activeRuns: state.activeRuns };
            touch('status');
          }
        }
        if (sid && !rawBackendSessions.some(row => row.sessionId === sid)) {
          scheduleSessionResync(450);
        }
        const hasActiveCooldown = Object.values(state.status?.backendHealth || {}).some(h => h?.state === 'cooldown');
        if (status === 'failed' || status === 'paused_quota' || (hasActiveCooldown && status === 'completed')) {
          void loadStatus().catch(() => {});
        } else if (status === 'cancel_unconfirmed' || status === 'interrupted') {
          scheduleStatusRefresh();
        }
      }
      touch('sessions', 'sessions:live', sid && `session:${sid}`);
      deliver();
    }
  }

  let statusRefreshQueued = false;
  function scheduleStatusRefresh() {
    if (disposed || statusRefreshQueued) return;
    statusRefreshQueued = true;
    queueMicrotask(() => {
      statusRefreshQueued = false;
      if (!disposed) void loadStatus().catch(() => {});
    });
  }

  function canEnqueueFollowUp() {
    return typeof (transport || globalThis.__agysubNativeHost) === 'function';
  }

  const CAPABILITY_GATED_METHODS = new Set([...STORAGE_METHODS,
    'panel.settings', 'sessions.previewArchive', 'sessions.archive', 'sessions.rename', 'sessions.pin', 'sessions.delete', 'sessions.clearFinished', 'worktree.apply', 'worktree.cleanup', 'worktree.cleanupMissing',
    'runs.start', 'runs.queue.promote', 'handoff.start', 'quota.resume', 'quota.resumeOtherModel', 'runs.steer', 'runs.queue.update', 'backend.clearCooldown', 'backend.refreshQuota', 'daemon.restartIfIdle',
    'workspaces.pickDirectory', 'attention.activateTarget',
    'gemini.prepareConnector', 'gemini.connectorSetupStatus', 'gemini.cancelConnectorSetup',
    'gemini.space.status', 'gemini.space.isolate', 'gemini.space.recall',
    'quota.awaitSwitch', 'quota.cancelAwaitSwitch', 'codex.history.inspect', 'codex.history.organize', 'gemini.authorizeFolder', 'gemini.folderAuthorization', 'claude.wake.status', 'claude.wake.set', 'codex.remind.status', 'codex.remind.set', 'backend.scheduleQuotaReminder', 'backend.cancelQuotaReminder', 'sessions.handoffSummary', 'runs.handoff', 'usage.insights', 'slots.releaseIsolated', 'sessions.dismissAttention']);
  function supportsMethod(method) {
    if (!method) return false;
    const list = state.status?.supportedMethods;
    if (Array.isArray(list)) return list.includes(method);
    // Fail closed for newly introduced capability-gated RPCs until handshake confirms support.
    if (CAPABILITY_GATED_METHODS.has(method)) return false;
    return true;
  }

  let storageRevision = 0;
  async function storageRequest(method, params) {
    if (!STORAGE_METHODS.every(supportsMethod)) throw new Error(displayRpcError(UPGRADE_NOTICE, t));
    const revision = ++storageRevision;
    const res = await request(method, params, 180000);
    if (revision === storageRevision && !disposed) {
      const nextInventory = method === 'storage.inventory' ? (res?.inventory || res) : res?.inventory;
      if (nextInventory && typeof nextInventory === 'object') {
        state.storageInventory = nextInventory;
        touch('storage');
        deliver();
      }
      if (method !== 'storage.inventory') void loadStatus().catch(() => {});
    }
    return res;
  }

  let healthRevision = 0;
  async function quotaRequest(method, params) {
    if (!supportsMethod(method)) throw new Error(t('后台尚未确认支持此限额操作。'));
    const nonce = actionNonce;
    const res = await request(method, params);
    if (res?.ok === false) {
      if (res.code === 'no-active-cooldown' && !disposed && nonce === actionNonce) {
        if (res.backendHealth && state.status) {
          state.status = { ...state.status, backendHealth: res.backendHealth };
          touch('status');
          deliver();
        } else {
          void loadStatus().catch(() => {});
        }
      }
      throw Object.assign(new Error(res.code === 'no-active-cooldown' ? t('限额冷却已结束。') : t('限额操作失败。')), { code: res.code });
    }
    return res;
  }

  async function updateBackendHealth(method, backend) {
    const rev = ++healthRevision;
    const nonce = actionNonce;
    const res = method === 'backend.clearCooldown'
      ? await request(method, { backend })
      : await quotaRequest(method, { backend });
    if (disposed || rev !== healthRevision || nonce !== actionNonce) return res;
    if (res?.backendHealth && state.status) {
      state.status = { ...state.status, backendHealth: res.backendHealth };
      touch('status');
      deliver();
    } else {
      await loadStatus().catch(() => {});
    }
    return res;
  }

  const clearBackendCooldown = (backend = '') => updateBackendHealth('backend.clearCooldown', backend);
  const scheduleQuotaReminder = backend => updateBackendHealth('backend.scheduleQuotaReminder', backend);
  const cancelQuotaReminder = backend => updateBackendHealth('backend.cancelQuotaReminder', backend);
  async function handoffRequest(method, params) {
    if (!supportsMethod(method)) {
      throw Object.assign(new Error(t('后台尚未确认支持交接，请更新并重启服务。')), { code: 'handoff-backend-incompatible' });
    }
    try {
      const result = await request(method, params);
      if (result?.ok === false || result?.found === false) {
        throw Object.assign(new Error(result.message || result.errorMessage || ''), { code: result.code || result.errorCode || 'handoff-evidence-incomplete' });
      }
      return result;
    } catch (err) {
      const code = err?.code || 'handoff-evidence-incomplete';
      if (/[\u3400-\u9fff]/.test(err?.rawMessage || err?.message)) throw Object.assign(err, { code });
      throw Object.assign(new Error(translatedFailureHint(code) || t('交接信息读取失败，请刷新后重试。'), { cause: err }), { code });
    }
  }
  function loadHandoffPackage({ sessionId, runId, mode = 'handoff', offset = 0, limit = HANDOFF_LIMITS.maxReadLimit }) {
    if (typeof runId !== 'string' || !runId.trim()) {
      const code = 'handoff-invalid-params';
      return Promise.reject(Object.assign(new Error(translatedFailureHint(code)), { code }));
    }
    if (!supportsMethod(sessionId ? 'sessions.handoffSummary' : 'runs.handoff')) {
      const code = 'handoff-backend-incompatible';
      return Promise.reject(Object.assign(new Error(translatedFailureHint(code)), { code }));
    }
    return sessionId
      ? handoffRequest('sessions.handoffSummary', { sessionId, runId, mode, offset, limit })
      : handoffRequest('runs.handoff', { runId, offset, limit });
  }
  const loadHandoffSummary = (sessionId, mode = 'quota', runId) => handoffRequest('sessions.handoffSummary',
    { sessionId, ...(mode === 'context' && { mode }), ...(runId && { runId }) });

  const refreshQuotaInFlight = new Map();
  async function refreshQuota(backend = 'codex') {
    const key = String(backend || 'codex');
    const existing = refreshQuotaInFlight.get(key);
    if (existing) return existing;
    if (!supportsMethod('backend.refreshQuota')) {
      return { ok: false, unsupported: true, code: 'method-not-found', backend: key };
    }
    const task = (async () => {
      const rev = healthRevision; // Backends refresh side by side, so one must not discard the other.
      const nonce = actionNonce;
      try {
        const res = await request('backend.refreshQuota', { backend: key, force: true });
        if (!disposed && rev === healthRevision && nonce === actionNonce) {
          if (res && typeof res === 'object' && state.status) {
            const prevHealth = state.status.backendHealth || {};
            const prevEntry = prevHealth[key] || {};
            const nextEntry = {
              ...prevEntry,
              ...(res.account !== undefined ? { account: res.account } : {}),
              ...(res.quotaSync !== undefined ? { quotaSync: res.quotaSync } : {}),
              ...(res.quota !== undefined ? { quota: res.quota } : {})
            };
            state.status = {
              ...state.status,
              backendHealth: { ...prevHealth, [key]: nextEntry }
            };
            touch('status');
            deliver();
          }
          await loadStatus().catch(() => {});
        }
        return res;
      } catch (err) {
        if (!disposed) await loadStatus().catch(() => {});
        return {
          ok: false,
          backend: key,
          code: err?.code || 'refresh-failed',
          error: err?.message || t('刷新额度失败')
        };
      } finally {
        if (refreshQuotaInFlight.get(key) === task) refreshQuotaInFlight.delete(key);
      }
    })();
    refreshQuotaInFlight.set(key, task);
    return task;
  }

  async function restartDaemonIfIdle() {
    const res = await request('daemon.restartIfIdle', {});
    if (res?.restarting) {
      touch('status');
      deliver();
    }
    return res;
  }

  async function mutateFollowUp(method, params) {
    const result = await request(method, params);
    scheduleDetailRefresh(params.sessionId);
    return result;
  }

  async function refreshSessions(opts = {}) {
    if (typeof opts.includeArchived === 'boolean') {
      state.includeArchived = opts.includeArchived;
    }
    const sequence = ++listSequence;
    const requestedAt = sessionRevision;
    const nonce = actionNonce;
    const overview = getConversationId
      ? { overview: true, conversationId: getConversationId(), ...(state.includeArchived ? { includeArchived: true } : {}) }
      : {};
    const res = await request('sessions.list', { limit: OVERVIEW_LIMIT, ...overview, ...opts });
    if (res?.capabilities && typeof res.capabilities === 'object' && !disposed && nonce === actionNonce) {
      state.capabilities = res.capabilities;
    }
    // The models of Antigravity CLI arrive some seconds after the settings were read.
    if (state.modelCatalog && res?.modelCatalog && !disposed && nonce === actionNonce
        && JSON.stringify(res.modelCatalog.agy) !== JSON.stringify(summaryAgyModels)) {
      const ids = list => JSON.stringify((list || []).map(model => model?.id));
      const known = summaryAgyModels === undefined && ids(res.modelCatalog.agy) === ids(state.modelCatalog.agy);
      summaryAgyModels = res.modelCatalog.agy;
      // Only the names are taken over: settings that are being edited stay as they are.
      if (!known) void request('settings.get', {}).then(next => {
        if (disposed || nonce !== actionNonce || !next?.modelCatalog) return;
        state.modelCatalog = next.modelCatalog;
        touch('settings');
        deliver();
      }).catch(() => {});
    }
    const newer = !Number.isInteger(res?.revision) || res.revision > summaryRevision;
    const sameConversation = !getConversationId || overview.conversationId === getConversationId();
    if (Array.isArray(res?.sessions) && newer && sameConversation
        && sequence === listSequence && (Number.isInteger(res?.revision) || requestedAt === sessionRevision) && nonce === actionNonce) {
      if (Number.isInteger(res.revision)) summaryRevision = res.revision;
      if (Number.isInteger(res.archivedTotal)) state.archivedTotal = res.archivedTotal;
      applySessionRows(res.sessions);
      quietCheckedAt.clear();
      const checked = Date.now();
      for (const row of res.sessions) {
        if (row.latestRunId && isInboxRunning(row)) quietCheckedAt.set(row.latestRunId, checked);
      }
      state.daemonReady = true;
      state.activeRuns = countRunningSessions(state.sessions, { includeHostNative: false });
      if (state.status) state.status = { ...state.status, activeRuns: state.activeRuns };
      touch('sessions', 'sessions:live', 'status');
      deliver();
    }
    return res;
  }

  function applyDetail(sessionId, res) {
    if (!res?.session) return;
    const latest = res.runs?.[res.runs.length - 1];
    const previous = state.details.get(sessionId);
    releaseLatestOwner(sessionId, previous?.runs?.at?.(-1)?.runId);
    const isHostNative = res.session?.origin === 'host-native';
    let latestEvents = Array.isArray(res.latestRunEvents) ? res.latestRunEvents : [];
    const prevEvents = latest?.runId ? freshEvents(latest.runId) : [];
    let prevMaxSeq = 0;
    for (const ev of prevEvents) {
      const s = Number(ev?.updatedSeq ?? ev?.seq ?? 0);
      if (s > prevMaxSeq) prevMaxSeq = s;
    }
    if (latest?.runId) {
      // Merge instead of overwrite for managed sessions: live pushes received while the request was in flight must survive.
      // Host-native sessions have no live push stream, so the freshly parsed detail snapshot is authoritative.
      latestEvents = isHostNative ? latestEvents : mergeEventLists(prevEvents, latestEvents);
      let owners = latestRunOwners.get(latest.runId);
      if (!owners) {
        owners = new Set();
        latestRunOwners.set(latest.runId, owners);
      }
      owners.add(sessionId);
    }
    let nextMaxSeq = 0;
    for (const ev of latestEvents) {
      const s = Number(ev?.updatedSeq ?? ev?.seq ?? 0);
      if (s > nextMaxSeq) nextMaxSeq = s;
    }
    const hasNewerEvents = nextMaxSeq > prevMaxSeq || latestEvents.length > prevEvents.length;
    for (const r of res.runs || []) rememberRunSession(r?.runId, sessionId);
    state.details.delete(sessionId);
    state.details.set(sessionId, { ...res, latestRunEvents: latestEvents });
    detailSyncedAt.set(sessionId, Date.now());
    if (latest?.runId) {
      replaceRunEvents(latest.runId, latestEvents, { complete: true });
      const latestStatus = latest.status || '';
      const isActiveLiveRun = Boolean(
        LIVE_RUN_STATUSES.includes(latestStatus)
        && !TERMINAL_RUN_STATUSES.has(latestStatus)
        && latestStatus !== 'cancel_unconfirmed'
        && res.session?.status !== 'cancel_unconfirmed'
      );
      if (isActiveLiveRun) {
        if (markEvents(latest.runId, latestEvents)) {
          // The newest event says how long the run has been quiet.
        } else if (hasNewerEvents) {
          markLive(latest.runId);
        } else if (!runLiveAt.has(latest.runId)) {
          const fallbackTs = Math.max(
            Number(latest.updatedAt || 0) || 0,
            Number(res.session?.updatedAt || 0) || 0
          );
          remember(runLiveAt, latest.runId, fallbackTs > 0 ? fallbackTs : Date.now(), LIVE_MEMO_MAX);
        }
      }
    }
    touch(`detail:${sessionId}`, `session:${sessionId}`);
    pruneCaches();
    deliver();
  }

  /**
   * De-duplicated detail loader: concurrent callers for the same session share one in-flight request;
   * a call arriving mid-flight schedules at most a bounded follow-up so the newest state is never missed.
   */
  function loadSessionDetail(sessionId) {
    if (!sessionId) return Promise.resolve(null);
    const timer = detailTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      detailTimers.delete(sessionId);
    }
    const inflight = detailLoads.get(sessionId);
    if (inflight) {
      if (inflight.followups < DETAIL_MAX_FOLLOWUPS) inflight.again = true;
      return inflight.promise;
    }
    const rec = { promise: null, again: false, followups: 0 };
    const nonce = actionNonce;
    rec.promise = (async () => {
      try {
        let res;
        do {
          if (rec.again) rec.followups += 1;
          rec.again = false;
          res = await request('sessions.detail', { sessionId });
          if (nonce !== actionNonce) return null;
          applyDetail(sessionId, res);
        } while (rec.again && rec.followups < DETAIL_MAX_FOLLOWUPS);
        return res;
      } finally {
        if (detailLoads.get(sessionId) === rec) detailLoads.delete(sessionId);
      }
    })();
    detailLoads.set(sessionId, rec);
    return rec.promise;
  }

  /** Full (`sinceSeq: 0`) timeline load for one turn; the result is authoritative (clears `partial`). */
  function loadRunEvents(runId) {
    if (!runId) return Promise.resolve([]);
    const existing = runEventLoads.get(runId);
    if (existing) return existing;
    const nonce = actionNonce;
    const load = request('runs.events', { runId, sinceSeq: 0 }).then(res => {
      if (nonce !== actionNonce || !Array.isArray(res?.events)) return [];
      const isNativeRun = typeof runId === 'string' && runId.startsWith('nativerun:');
      const merged = isNativeRun ? res.events : mergeEventLists(freshEvents(runId), res.events);
      replaceRunEvents(runId, merged, { complete: true });
      if (!markEvents(runId, merged) && merged.length) markLive(runId);
      pruneCaches();
      deliver();
      return merged;
    }).finally(() => {
      if (runEventLoads.get(runId) === load) runEventLoads.delete(runId);
    });
    runEventLoads.set(runId, load);
    return load;
  }

  /**
   * Incremental keep-alive catch-up (`runs.events{ sinceSeq }`) used when live pushes went quiet.
   * Resolves with the number of changed items.
   */
  function syncRunEvents(runId) {
    if (!runId) return Promise.resolve(0);
    if (runEventLoads.has(runId) || staleRuns.has(runId) || !state.runEvents.has(runId)) {
      return loadRunEvents(runId).then(list => list.length);
    }
    const existing = runSyncLoads.get(runId);
    if (existing) return existing;
    const list = state.runEvents.get(runId);
    const sinceSeq = indexFor(runId, list).maxUpdatedSeq;
    const nonce = actionNonce;
    const load = request('runs.events', { runId, sinceSeq }).then(res => {
      if (nonce !== actionNonce || !Array.isArray(res?.events)) return 0;
      let changed = 0;
      for (const ev of res.events) {
        if (mergeEvent(runId, ev)) changed += 1;
      }
      // An empty answer is the sound of a run that does nothing.
      if (changed) {
        if (!markEvents(runId, res.events)) markLive(runId);
        deliver();
      }
      return changed;
    }).finally(() => {
      if (runSyncLoads.get(runId) === load) runSyncLoads.delete(runId);
    });
    runSyncLoads.set(runId, load);
    return load;
  }

  function setRunPrompt(runId, entry) {
    remember(state.runPrompts, runId, entry, RUN_PROMPT_CACHE_MAX);
    touch('prompts', `prompt:${runId}`);
    deliver();
  }

  /** On-demand full task prompt (the session detail only carries the 500-char preview). */
  function loadRunPrompt(runId) {
    if (!runId) return Promise.reject(new Error(t('缺少 runId')));
    const cached = state.runPrompts.get(runId);
    if (cached?.status === 'ok') return Promise.resolve(cached);
    if (cached?.status === 'loading' && cached.promise) return cached.promise;
    const entry = { status: 'loading', prompt: '', truncated: false, legacy: false, requiresOriginal: false, totalChars: 0, error: '', promise: null };
    entry.promise = request('runs.prompt', { runId }).then(res => {
      if (typeof res?.prompt !== 'string') throw new Error(t('守护进程未返回完整任务说明'));
      const done = {
        status: 'ok',
        prompt: res.prompt,
        ...(res.composition && { composition: res.composition }),
        truncated: Boolean(res.truncated),
        legacy: Boolean(res.legacy),
        requiresOriginal: Boolean(res.requiresOriginal),
        totalChars: Number.isFinite(Number(res.totalChars)) ? Number(res.totalChars) : res.prompt.length,
        error: ''
      };
      // A run's prompt is immutable: a late reply is still valid even across reconnects
      setRunPrompt(runId, done);
      return done;
    }, err => {
      if (state.runPrompts.get(runId) === entry) {
        setRunPrompt(runId, { status: 'error', prompt: '', truncated: false, legacy: false, requiresOriginal: false, totalChars: 0, error: err?.message || t('加载完整任务说明失败') });
      }
      throw err;
    });
    setRunPrompt(runId, entry);
    return entry.promise;
  }

  // The list only moves when something in it changed. A run that is busy without a new status looks
  // silent from here, so the service is asked before anyone says so.
  const quietCheckedAt = new Map();
  let quietCheck = null, nextQuietCheck = 0;
  function confirmQuiet(runId) {
    const now = Date.now();
    if (disposed || quietCheck || now < nextQuietCheck || now - (quietCheckedAt.get(runId) ?? -Infinity) < 60_000) return;
    quietCheck = refreshSessions().catch(() => {}).finally(() => {
      nextQuietCheck = Date.now() + 60_000;
      quietCheck = null;
    });
  }

  function liveIdleMs(runId) {
    const at = runId ? runLiveAt.get(runId) : 0;
    return at ? Date.now() - at : Infinity;
  }

  function detailAgeMs(sessionId) {
    const at = sessionId ? detailSyncedAt.get(sessionId) : 0;
    return at ? Date.now() - at : Infinity;
  }

  function isRunPartial(runId) {
    return partialRuns.has(runId);
  }

  function getRunVersion(runId) {
    return runVersions.get(runId) || 0;
  }

  function getRunEventsGeneration(runId) {
    return runId ? (runEventsGenerations.get(runId) || 0) : 0;
  }

  let settingsRevision = 0;
  async function loadSettings() {
    const rev = ++settingsRevision;
    const nonce = actionNonce;
    const res = await request('settings.get', {});
    if (disposed || nonce !== actionNonce || rev !== settingsRevision) return res;
    const prevShowNative = shouldShowHostNative();
    state.settings = res?.settings || null;
    applyLanguage(state.settings?.global?.uiLanguage, state.settings?.version ?? state.settings?.settingsVersion);
    if (state.status?.embedded && res?.status) {
      state.status = { ...state.status, ...statusForDisplay(res.status) };
      state.probes = res.probes;
      state.probeError = '';
      touch('status', 'probes');
    }
    state.tamperedAlert = res?.tamperedAlert || null;
    state.modelCatalog = res?.modelCatalog || null;
    if (res?.capabilities && typeof res.capabilities === 'object') state.capabilities = res.capabilities;
    if (shouldShowHostNative() !== prevShowNative) {
      recomputeSessions();
      touch('settings', 'sessions', 'sessions:live');
    } else {
      touch('settings');
    }
    deliver();
    return res;
  }

  async function saveSettings(patch, expectedVersion) {
    const rev = ++settingsRevision;
    const nonce = actionNonce;
    if (patch.global && state.settings?.global && !Object.hasOwn(state.settings.global, 'uiLanguage')) {
      patch = { ...patch, global: { ...patch.global } };
      delete patch.global.uiLanguage;
    }
    const res = await request('settings.save', { patch, expectedVersion });
    if (res?.settings && !disposed && nonce === actionNonce && rev === settingsRevision) {
      const prevShowNative = shouldShowHostNative();
      const prevQuotaMode = state.status?.quotaDisplayMode || state.settings?.global?.quotaDisplayMode || 'remaining';
      state.settings = res.settings;
      applyLanguage(res.settings.global?.uiLanguage, res.settings.version);
      const nextQuotaMode = res.settings?.global?.quotaDisplayMode === 'used' ? 'used' : 'remaining';
      const touched = ['settings'];
      if (shouldShowHostNative() !== prevShowNative) {
        recomputeSessions();
        touched.push('sessions', 'sessions:live');
      }
      if (nextQuotaMode !== prevQuotaMode && state.status) {
        state.status = { ...state.status, quotaDisplayMode: nextQuotaMode };
        touched.push('status');
      }
      touch(...touched);
      deliver();
    }
    return res;
  }

  let probeRequest;
  let retryProbeTimer;
  function cancelProbeRetry() {
    clearTimeout(retryProbeTimer);
    retryProbeTimer = null;
  }

  async function loadProbes(force = false, retry = !force) {
    if (probeRequest) {
      if (!force) return probeRequest;
      // A permission change may have happened after this probe started.
      await probeRequest.catch(() => {});
      if (disposed || probeRequest) return probeRequest;
    }
    cancelProbeRetry();
    const nonce = actionNonce;
    state.probing = true;
    state.probeError = '';
    probeRequest = (async () => {
      try {
        const res = await request('probes.get', { force });
        if (!res?.probes) throw new Error(t('守护进程未返回探测结果'));
        if (!disposed && nonce === actionNonce) state.probes = res.probes;
        return res;
      } catch (err) {
        if (!disposed && nonce === actionNonce) state.probeError = err?.message || t('后端健康探测失败');
        throw err;
      } finally {
        if (!disposed && nonce === actionNonce) {
          probeRequest = null;
          state.probing = false;
          // A cold CLI can miss the first deadline. Retry the read once, bypassing the
          // owner's normal one-minute cache. A manual refresh cancels this timer.
          if (retry && shouldRetryProbes(state.probes, state.probeError)) {
            retryProbeTimer = setTimeout(() => {
              if (!disposed && nonce === actionNonce) void loadProbes(true, false).catch(() => {});
            }, 2500);
            retryProbeTimer?.unref?.();
          }
          touch('probes');
          deliver();
        }
      }
    })();
    touch('probes');
    deliver();
    return probeRequest;
  }

  // These errors are shown in the composer, sometimes long after the switch completed.
  function statusForDisplay(status) {
    if (!status.quotaSwitches) return status;
    const quotaSwitches = Object.fromEntries(Object.entries(status.quotaSwitches).map(([id, item]) =>
      [id, item?.error ? { ...item, get error() { return displayRpcError(item.error, t); } } : item]));
    return { ...status, quotaSwitches };
  }

  let statusRevision = 0;
  async function loadStatus() {
    const rev = ++statusRevision;
    const nonce = actionNonce;
    const res = await request('status.get', {});
    if (res && !disposed && nonce === actionNonce && rev === statusRevision) {
      applyLanguage(res.uiLanguage, res.settingsVersion);
      state.status = statusForDisplay(res.embedded ? { consolePort: state.status?.consolePort, ...res } : res);
      if (!res.embedded || res.capabilities) state.capabilities = res.capabilities && typeof res.capabilities === 'object' ? res.capabilities : null;
      state.capabilitiesRevalidating = false;
      state.daemonReady = true;
      touch('status', 'sessions');
      deliver();
    }
    return res;
  }

  function resetRequests(error) {
    cancelQuotaProbePoll({ resetCount: true });
    if (resyncSessionsTimer) { clearTimeout(resyncSessionsTimer); resyncSessionsTimer = null; }
    for (const timer of detailTimers.values()) clearTimeout(timer);
    detailTimers.clear();
    for (const timer of deltaSyncTimers.values()) clearTimeout(timer);
    deltaSyncTimers.clear();
    deltaSyncAgain.clear();
    detailLoads.clear();
    runEventLoads.clear();
    runSyncLoads.clear();
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
    chunks.clear();
  }

  function isConnection(nonce) {
    return nonce === actionNonce;
  }

  function reconnect(nonce) {
    if (isConnection(nonce)) return false;
    const refreshProbes = !!(probeRequest || state.probes || state.probeError);
    cancelProbeRetry();
    probeRequest = null;
    actionNonce = nonce;
    quietCheckedAt.clear();
    summaryRevision = 0;
    sessionRevision += 1;
    // Retain previous status & capabilities as read-only transitional state while revalidating
    // so capability buttons and quota pills never flash away during reconnect.
    state.capabilitiesRevalidating = true;
    state.storageInventory = null;
    storageRevision++;
    healthRevision++;
    settingsRevision++;
    statusRevision++;
    resetRequests(Object.assign(new Error(t('守护进程已重新连接，请重试')), { code: 'cdp-reconnected' }));
    if (refreshProbes) void loadProbes(true, true).catch(() => {});
    void loadStatus().catch(() => {});
    if (state.settings) void loadSettings().catch(() => {});
    lastReportedNativeSig = '';
    if (lastNativeConvId && lastNativeSig) scheduleNativeReport(lastNativeConvId, lastNativeItems, lastNativeSig);
    missingRunReloads.clear();
    state.runSessions.clear();
    // Stale-while-revalidate: completed history stays cached and every live turn keeps rendering its
    // current timeline. Items whose sequence belonged to the old owner are only marked stale and get
    // atomically replaced once the fresh detail (or a full event load) arrives — no blank flash.
    for (const detail of state.details.values()) {
      const latestId = detail?.runs?.at?.(-1)?.runId;
      const list = latestId ? state.runEvents.get(latestId) : null;
      if (list?.length) staleRuns.set(latestId, new Set(list.map(eventKey)));
    }
    emit();
    void refreshSessions().catch(() => {});
    for (const id of openSessionIds()) {
      void loadSessionDetail(id).then(detail => {
        if (nonce !== actionNonce) return;
        for (const run of detail?.runs || []) {
          if (run.runId && !state.runEvents.has(run.runId)) void loadRunEvents(run.runId).catch(() => {});
        }
      }).catch(() => {});
    }
    return true;
  }

  const locallyDeletedIds = new Set();
  function isDeletedLocally(sessionId) {
    return Boolean(sessionId && locallyDeletedIds.has(sessionId));
  }
  function setArchivedTotal(total) {
    if (!Number.isInteger(total) || total < 0 || state.archivedTotal === total) return;
    state.archivedTotal = total;
    touch('sessions');
    deliver();
  }

  function applyArchiveLocal(sessionIds, archived = true) {
    const ids = new Set((Array.isArray(sessionIds) ? sessionIds : [sessionIds]).filter(Boolean));
    if (!ids.size) return;
    let archivedDelta = 0;
    const existingById = new Map(state.sessions.map(s => [s.sessionId, s]));
    for (const id of ids) {
      const prev = existingById.get(id);
      const wasArchived = prev ? (prev.status === 'archived' || prev.archived === true) : !archived;
      if (archived && !wasArchived) archivedDelta += 1;
      else if (!archived && wasArchived) archivedDelta -= 1;
    }
    let nativeTouched = false;
    for (const id of ids) {
      if (String(id).startsWith('native:')) {
        if (archived) archivedNativeIds.add(id);
        else archivedNativeIds.delete(id);
        nativeTouched = true;
      }
    }
    const nextStatus = archived ? 'archived' : 'idle';
    const now = Date.now();
    const changed = patchSessionRows(
      row => ids.has(row.sessionId),
      row => ({ status: nextStatus, archived: Boolean(archived), updatedAt: now })
    );
    if (nativeTouched) recomputeSessions();
    if (Number.isInteger(state.archivedTotal) && archivedDelta !== 0) {
      state.archivedTotal = Math.max(0, state.archivedTotal + archivedDelta);
    }
    for (const id of ids) {
      const det = state.details.get(id);
      if (det?.session) {
        state.details.set(id, {
          ...det,
          session: { ...det.session, status: nextStatus, archived: Boolean(archived) }
        });
        touch(`detail:${id}`, `session:${id}`);
      }
    }
    sessionRevision += 1;
    touch('sessions', 'sessions:live', 'status', ...changed.map(id => `session:${id}`));
    deliver();
  }

  function applyRenameLocal(sessionId, title) {
    const safeId = typeof sessionId === 'string' ? sessionId.trim() : '';
    const safeTitle = typeof title === 'string' ? title.trim() : '';
    if (!safeId || !safeTitle) return;
    const changed = patchSessionRows(
      row => row.sessionId === safeId,
      () => ({ title: safeTitle })
    );
    const det = state.details.get(safeId);
    if (det?.session) {
      state.details.set(safeId, {
        ...det,
        session: { ...det.session, title: safeTitle }
      });
      touch(`detail:${safeId}`, `session:${safeId}`);
    }
    sessionRevision += 1;
    touch('sessions', 'sessions:live', ...changed.map(id => `session:${id}`));
    deliver();
  }

  function applyPinLocal(sessionId, pinned = true, pinnedAt = Date.now()) {
    const safeId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!safeId) return;
    const changed = patchSessionRows(
      row => row.sessionId === safeId,
      () => (pinned ? { pinned: true, pinnedAt } : { pinned: false, pinnedAt: null })
    );
    const det = state.details.get(safeId);
    if (det?.session) {
      state.details.set(safeId, {
        ...det,
        session: { ...det.session, pinned: Boolean(pinned), pinnedAt: pinned ? pinnedAt : null }
      });
      touch(`detail:${safeId}`, `session:${safeId}`);
    }
    sessionRevision += 1;
    touch('sessions', 'sessions:live', ...changed.map(id => `session:${id}`));
    deliver();
  }

  function applyDeleteLocal(sessionIds, { wasArchivedIds = [] } = {}) {
    const ids = new Set((Array.isArray(sessionIds) ? sessionIds : [sessionIds]).filter(Boolean));
    if (!ids.size) return;
    const extraArchived = new Set((Array.isArray(wasArchivedIds) ? wasArchivedIds : []).filter(Boolean));
    let archivedRemoved = 0;
    for (const id of ids) {
      locallyDeletedIds.add(id);
      const row = state.sessions.find(s => s.sessionId === id);
      if (row ? (row.status === 'archived' || row.archived === true) : extraArchived.has(id)) {
        archivedRemoved += 1;
      }
      dropDetail(id);
    }
    rawBackendSessions = rawBackendSessions.filter(row => !ids.has(row?.sessionId));
    localNativeSessions = localNativeSessions.filter(row => !ids.has(row?.sessionId));
    recomputeSessions();
    if (Number.isInteger(state.archivedTotal) && archivedRemoved > 0) {
      state.archivedTotal = Math.max(0, state.archivedTotal - archivedRemoved);
    }
    state.activeRuns = countRunningSessions(state.sessions, { includeHostNative: false });
    if (state.status) state.status = { ...state.status, activeRuns: state.activeRuns };
    sessionRevision += 1;
    touch('sessions', 'sessions:live', 'status', ...[...ids].map(id => `session:${id}`));
    deliver();
  }

  const quotaRetryBusy = new Set(); // sourceRunId -> active quota retry in flight

  function beginQuotaRetry(runId) {
    const key = String(runId || '').trim();
    if (!key || quotaRetryBusy.has(key)) return false;
    quotaRetryBusy.add(key);
    touch('status');
    deliver();
    return true;
  }

  function endQuotaRetry(runId) {
    const key = String(runId || '').trim();
    if (!key || !quotaRetryBusy.has(key)) return;
    quotaRetryBusy.delete(key);
    touch('status');
    deliver();
  }

  function isQuotaRetryBusy(runId) {
    const key = String(runId || '').trim();
    return Boolean(key && quotaRetryBusy.has(key));
  }

  async function releaseIsolatedSlots(params = {}) {
    if (!supportsMethod('slots.releaseIsolated')) {
      throw Object.assign(
        new Error(t('当前守护进程暂不支持一键释放槽位，请升级或重启守护进程。')),
        { code: 'method-not-found' }
      );
    }
    const res = await request('slots.releaseIsolated', params);
    if (!disposed) {
      await Promise.allSettled([
        refreshSessions().catch(() => {}),
        loadStatus().catch(() => {})
      ]);
    }
    return res;
  }

  function dispose() {
    disposed = true;
    clearTimeout(expiryTimer);
    if (cooldownExpiryTimer) {
      clearTimeout(cooldownExpiryTimer);
      cooldownExpiryTimer = null;
    }
    cancelQuotaProbePoll({ resetCount: true });
    globalThis.removeEventListener?.('storage', syncViewed);
    cancelProbeRetry();
    cancelFrame();
    if (nativeReportTimer) {
      clearTimeout(nativeReportTimer);
      nativeReportTimer = null;
    }
    resetRequests(new Error('Native UI disposed'));
    refreshQuotaInFlight.clear();
    quotaRetryBusy.clear();
    listeners.clear();
    sliceListeners.clear();
  }

  return {
    state,
    emit,
    touch,
    notifySlices,
    flush,
    subscribe,
    subscribeSlices,
    getSliceVersion,
    getRevision,
    getRunVersion,
    getRunEventsGeneration,
    request,
    receive,
    receiveChunk,
    handlePush,
    applyLanguage,
    isConnection,
    reconnect,
    refreshSessions,
    applyArchiveLocal,
    applyRenameLocal,
    applyPinLocal,
    applyDeleteLocal,
    isDeletedLocally,
    setArchivedTotal,
    syncAntigravityNativeSubagents,
    canEnqueueFollowUp,
    supportsMethod,
    releaseIsolatedSlots,
    beginQuotaRetry,
    endQuotaRetry,
    isQuotaRetryBusy,
    pickDirectory: () => request('workspaces.pickDirectory', {}, { timeoutMs: 305_000 }),
    activateApprovalTarget: sessionId => request('attention.activateTarget', { sessionId }),
    markSessionViewed,
    getLastViewed: () => lastViewed,
    loadStorageInventory: ({ refresh = false } = {}) => storageRequest('storage.inventory', { refresh }),
    cleanupWorktrees: ({ ids, allowDirty }) => storageRequest('storage.cleanupWorktrees', { ids, allowDirty: allowDirty === true }),
    cleanupBackups: ({ ids }) => storageRequest('storage.cleanupBackups', { ids }),
    clearBackendCooldown,
    refreshQuota,
    scheduleQuotaReminder,
    cancelQuotaReminder,
    loadHandoffSummary,
    loadHandoffPackage,
    restartDaemonIfIdle,
    enqueueFollowUp: params => mutateFollowUp('runs.enqueue', params),
    steerFollowUp: params => mutateFollowUp('runs.steer', params),
    cancelQueuedFollowUp: params => mutateFollowUp('runs.queue.cancel', params),
    updateQueuedFollowUp: params => mutateFollowUp('runs.queue.update', params),
    retryQueuedFollowUp: params => mutateFollowUp('runs.queue.retry', params),
    loadSessionDetail,
    scheduleDetailRefresh,
    isDetailLoading,
    loadRunEvents,
    syncRunEvents,
    loadRunPrompt,
    loadVerification(runId, offset = null) {
      return request('runs.verify', offset == null ? { runId } : { runId, output: true, offset, limit: 16384 });
    },
    liveIdleMs,
    confirmQuiet,
    quietCheckedAt: runId => quietCheckedAt.get(runId) || 0,
    detailAgeMs,
    isRunPartial,
    loadSettings,
    saveSettings,
    loadProbes,
    loadStatus,
    dispose
  };
}
