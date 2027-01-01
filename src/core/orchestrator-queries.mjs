import { CODEX_SIGNATURE_ERROR } from '../shared/executable.mjs';
import { otherGeminiModel } from '../shared/gemini-models.mjs';
import { resolveWaitTargets, waitForTargets } from './run-watch.mjs';
import { STATUS_PHASES } from '../shared/status-phase.mjs';
import { isCompactBoundary } from './event-bus.mjs';
import { supportsImages as codexSupportsImages } from '../backends/codex/config.mjs';
import { buildHandoffPackage } from './handoff-builder.mjs';
import { isReservedSystemEvent } from '../shared/handoff-contract.mjs';
import { ACTIVE_BACKENDS, FORK_BACKENDS, QUOTA_REFRESH_INTERVAL_MS, LIMITS, PERMISSION_LEVELS, TERMINAL_RUN_STATUSES } from '../shared/constants.mjs';
import { publicVerificationPage } from '../shared/service-client.mjs';
import { toVerificationSummary } from '../shared/verification-contract.mjs';
import { extractBlockerFromRun } from '../shared/blocker.mjs';
import { explainFailure } from '../shared/failure-guide.mjs';
import { redactText } from '../shared/redact.mjs';
import { MODEL_CATALOG } from '../shared/model-catalog.mjs';
import { minPermission } from '../shared/profiles.mjs';
import { summarizeModels } from './host-scope.mjs';
import { makeId } from './orchestrator-helpers.mjs';
import { localVerification, maxGlobalConcurrent } from './orchestrator-slots.mjs';
import { archiveReservation } from './orchestrator-worktree.mjs';

function worktreeCounts(session) {
  // A terminal result can arrive before the background review finishes.
  const review = session.worktreeReview;
  return { files: review?.files ?? null, additions: review?.additions ?? null, deletions: review?.deletions ?? null };
}

export async function list(orch, params, { includeMeta = true } = {}) {
  const [res, catalog, probes, pending] = await Promise.all([
    orch.db.call('listSessions', params),
    includeMeta ? orch.getModelCatalog({ wait: params.probe === true }) : null,
    includeMeta && params.probe ? orch.probeBackends({ active: true }) : null,
    includeMeta ? orch.db.call('listPendingWorktrees', { ownerKey: params.ownerKey, conversationId: params.conversationId }) : null
  ]);
  for (const session of res.sessions ?? []) {
    const active = orch.activeRuns?.get(session.latestRunId);
    if (['running', 'cancelling'].includes(active?.status) && ['running', 'cancelling'].includes(session.latestRunStatus)) {
      if (active.sessionCompactCount != null) {
        session.contextWindow = { ...session.contextWindow, compactCount: active.sessionCompactCount };
      }
      const line = orch.eventBus.runItems.get(session.latestRunId)?.get('status_line')?.payload;
      if (line) {
        session.latestStatusPhase = STATUS_PHASES.has(line.phase) ? line.phase : 'running';
        session.latestStatusLine = line.text;
      }
    }
  }
  if (!includeMeta) return res;
  res.pendingWorktrees = pending;
  res.modelCatalog = summarizeModels(catalog);
  res.capabilities = await orch.getBackendCapabilities(catalog);
  res.backendHealth = Object.fromEntries(
    Object.entries(orch.getBackendHealth()).map(([backend, health]) => [backend, publicBackendHealth(health)])
  );
  res.platformSummary = orch.getPlatformSummary();
  if (probes) res.probes = probes;
  if (orch.wakeupManager) {
    res.wakeupCapability = {
      nativePushAvailable: orch.wakeupManager.isPushCapable()
    };
  }
  return res;
}

export function getPlatformSummary(orch) {
  const settings = orch.settingsStore.get();
  const globalMax = maxGlobalConcurrent(settings);
  const globalCeiling = settings.global?.permissionCeiling || 'full-access';
  const platforms = Object.fromEntries(ACTIVE_BACKENDS.map(backend => {
    const p = settings.platforms?.[backend] || {};
    let permissionCeiling = minPermission(p.permissionCeiling || 'full-access', globalCeiling);
    if (backend === 'codex' && permissionCeiling === 'workspace-write') permissionCeiling = 'read-only';
    let defaultPermission = minPermission(
      p.defaultPermission || settings.global?.defaultPermission || 'workspace-exec',
      permissionCeiling
    );
    if (backend === 'codex' && defaultPermission === 'workspace-write') defaultPermission = 'read-only';
    const maxConcurrent = backend === 'gemini-desktop'
      ? Math.max(1, Number(p.maxConcurrent) || LIMITS.GEMINI_DEFAULT_CONCURRENCY)
      : backend === 'agy'
        ? Math.max(1, Number(p.maxConcurrent) || LIMITS.AGY_DEFAULT_CONCURRENCY)
        : globalMax;
    return [backend, {
      enabled: p.enabled !== false,
      defaultModel: p.defaultModel || '',
      defaultEffort: p.defaultEffort || '',
      defaultPermission,
      permissionCeiling,
      maxConcurrent,
      activeSlots: orch.heldSlotsByBackend.get(backend) || 0,
      quotaTier: p.quotaTier || ''
    }];
  }));
  return {
    defaultBackend: settings.global?.defaultBackend || 'codex',
    maxConcurrent: globalMax,
    heldSlots: orch.heldSlots,
    platforms
  };
}

export async function getBackendCapabilities(orch, catalog) {
  catalog ??= await orch.getModelCatalog();
  const settings = orch.settingsStore.get();
  return Object.fromEntries(ACTIVE_BACKENDS.map(backend => {
    const enabled = settings.platforms?.[backend]?.enabled !== false;
    const meta = enabled ? orch.backends[backend]?.getCatalogMeta?.() : null;
    const fallback = catalog[backend] === MODEL_CATALOG[backend];
    const source = !enabled || !['agy', 'codex'].includes(backend) ? 'static'
      : fallback ? 'static-fallback' : backend === 'codex' ? 'cache' : 'dynamic';
    return [backend, {
      modelSource: meta?.modelSource ?? source,
      catalogUpdatedAt: meta?.catalogUpdatedAt ?? null,
      catalogStale: meta?.catalogStale === true,
      supportsResume: true,
      supportsFork: FORK_BACKENDS.includes(backend),
      supportsImages: backend === 'codex'
        ? codexSupportsImages(catalog.codex?.find(m => m.id === settings.platforms?.codex?.defaultModel)?.inputModalities)
        : backend === 'gemini-desktop',
      supportsEffort: backend !== 'gemini-desktop',
      supportsWebSearch: backend !== 'gemini-desktop',
      supportedPermissions: PERMISSION_LEVELS.filter(level => backend !== 'codex' || level !== 'workspace-write')
    }];
  }));
}

export async function getModelCatalog(orch, { wait = true } = {}) {
  const settings = orch.settingsStore.get();
  const [codex, agy] = await Promise.all([
    orch.backends.codex?.getModels?.(settings),
    orch.backends.agy?.getModels?.(settings, { wait })
  ]);
  return {
    ...MODEL_CATALOG,
    ...(Array.isArray(codex) && codex.length ? { codex } : {}),
    ...(Array.isArray(agy) && agy.length ? { agy } : {})
  };
}

export async function getSessionDetail(orch, { sessionId }) {
  const detail = await orch.db.call('getSessionDetail', { sessionId });
  if (!detail) {
    const err = new Error(`Session "${sessionId}" not found.`);
    err.code = 'session-not-found';
    throw err;
  }
  const latestRun = detail.runs[detail.runs.length - 1] || null;
  const [events, latestPrompt] = latestRun
    ? await Promise.all([
        orch.getRunEvents({ runId: latestRun.runId, sinceSeq: 0 }),
        orch.db.call('getRunPrompt', { runId: latestRun.runId }).catch(() => null)
      ])
    : [[], null];
  if (['running', 'cancelling'].includes(latestRun?.status)) {
    const active = orch.activeRuns?.get(latestRun.runId);
    const stored = latestRun.compactCount ?? 0;
    latestRun.compactCount = Math.max(stored, active?.compactCount ?? 0);
    const line = events.find(ev => ev.itemId === 'status_line')?.payload;
    if (line) {
      latestRun.statusLine = line.text;
      detail.session.latestStatusPhase = STATUS_PHASES.has(line.phase) ? line.phase : 'running';
    }
    const compactCount = active?.sessionCompactCount
      ?? (detail.contextWindow?.compactCount ?? 0) + latestRun.compactCount - stored;
    detail.contextWindow = { ...detail.contextWindow, compactCount };
    detail.session.contextWindow = detail.contextWindow;
  }
  if (TERMINAL_RUN_STATUSES.has(latestRun?.status)) {
    const index = events.findIndex(ev => ev.itemId === 'status_line');
    const payload = events[index]?.payload;
    if (payload?.phase === 'compacting' || payload?.text?.includes('正在整理上下文')) events.splice(index, 1);
  }
  if (latestRun && latestPrompt) {
    latestRun.requiresOriginal = Boolean(latestPrompt.requiresOriginal);
  }
  return {
    ...detail,
    ...(latestPrompt ? { requiresOriginal: Boolean(latestPrompt.requiresOriginal) } : {}),
    latestRunEvents: events
  };
}

/** On-demand full task prompt (`runs.prompt`): `{ runId, prompt, truncated, totalChars, requiresOriginal }`. */
export async function getRunPrompt(orch, { runId }) {
  const id = typeof runId === 'string' ? runId.trim() : '';
  if (!id || id.length > 200) {
    const err = new Error('runs.prompt requires a valid runId.');
    err.code = 'invalid-params';
    throw err;
  }
  const res = await orch.db.call('getRunPrompt', { runId: id });
  if (!res) {
    const err = new Error(`Unknown runId: ${id}`);
    err.code = 'run-not-found';
    throw err;
  }
  return {
    runId: res.runId,
    prompt: String(res.prompt || ''),
    ...(res.composition && { composition: res.composition }),
    truncated: Boolean(res.truncated),
    totalChars: Number(res.totalChars) || 0,
    requiresOriginal: Boolean(res.requiresOriginal),
    ...(res.legacy ? { legacy: true } : {})
  };
}

export function buildQuotaHandoffSummary(orch, params) {
  return buildHandoffPackage(orch, params);
}

export async function getRunEvents(orch, { runId, sinceSeq = 0 }) {
  const persisted = await orch.db.call('getRunEvents', { runId, sinceSeq });
  const byItem = new Map();
  for (const ev of persisted) {
    byItem.set(ev.itemId, ev);
  }
  // Merge any still-buffered in-memory EventBus items so live UI never misses 75ms micro-batched deltas
  const memMap = orch.eventBus.runItems.get(runId);
  if (memMap) {
    const minSeq = Number(sinceSeq) || 0;
    for (const rec of memMap.values()) {
      if (rec.updatedSeq > minSeq) {
        const prev = byItem.get(rec.itemId);
        if (!prev || rec.updatedSeq >= prev.updatedSeq) {
          byItem.set(rec.itemId, rec);
        }
      }
    }
  }
  const line = byItem.get('status_line')?.payload;
  if (line?.phase === 'compacting' || line?.text?.includes('正在整理上下文')) {
    const status = (await orch.db.call('getRun', { runId }))?.status;
    if (TERMINAL_RUN_STATUSES.has(status)) byItem.delete('status_line');
  }
  return [...byItem.values()]
    .filter(ev => !isCompactBoundary(ev) && !isReservedSystemEvent(ev) && !isReservedSystemEvent(ev.itemId))
    .sort((a, b) => a.seq - b.seq);
}

// Public health excludes run / session identifiers and exposes only the 8-hex account summary.
const FP8_RE = /^[0-9a-f]{8}$/;
export function publicBackendHealth({ lastRunId, lastSessionId, temporaryId, account, quotaSync, quota, ...health } = {}) {
  const out = { ...health };
  if (quota) {
    const { accountFp, accountFp8, ...rest } = quota;
    out.quota = FP8_RE.test(accountFp8 || '') ? { ...rest, accountFp8 } : rest;
  }
  if (account) {
    out.account = {
      fp8: FP8_RE.test(account.fp8 || '') ? account.fp8 : '',
      mode: ['chatgpt', 'apikey'].includes(account.mode) ? account.mode : 'unknown',
      switchedAt: Number.isFinite(account.switchedAt) ? account.switchedAt : null,
      verified: account.verified === true
    };
  }
  if (quotaSync) {
    out.quotaSync = {
      state: String(quotaSync.state || 'idle'),
      lastProbeAt: Number.isFinite(quotaSync.lastProbeAt) ? quotaSync.lastProbeAt : null,
      errorCode: String(quotaSync.errorCode || '')
    };
  }
  return out;
}

export function getBackendHealth(orch) {
  // Health reads double as the account switch check (throttled to once per second).
  for (const backend of ACTIVE_BACKENDS) {
    orch.checkBackendAccount?.(backend, { reason: 'health' });
    // Somebody is looking. The user's own work uses the same quota, so an old answer is asked again.
    const sync = orch.quotaSyncs?.[backend];
    // Not in the first seconds of a service, which may be a short-lived one.
    if (sync && sync.now() >= sync.settledAt && !(sync.now() - orch.quotaGuard.rateLimits.get(backend)?.updatedAt < QUOTA_REFRESH_INTERVAL_MS)) sync.probeSoon();
  }
  return orch.quotaGuard.getSnapshot(ACTIVE_BACKENDS);
}

/** UI-only manual quota refresh. Never throws: failures come back as `{ ok: false, code, error }`. */
export async function refreshBackendQuota(orch, { backend = 'codex', force = false } = {}) {
  try {
    if (!ACTIVE_BACKENDS.includes(backend)) {
      return { ok: false, code: 'unsupported-backend', error: '这个后端没有可以查询剩余额度的途径。' };
    }
    const sync = backend === 'codex' ? orch.codexQuotaSync : orch.quotaSyncs?.[backend];
    if (!sync) return { ok: false, code: 'quota-sync-unavailable', error: '当前守护进程未启用额度同步。' };
    sync.check({ force: true, reason: 'manual' });
    const result = await sync.requestProbe({ manual: true, force: force === true, reason: 'manual' });
    const health = publicBackendHealth(orch.quotaGuard.getSnapshot([backend])[backend]);
    const snapshot = { backend, account: health.account, quotaSync: health.quotaSync, quota: health.quota ?? null };
    if (result?.ok === false) {
      return { ok: false, code: result.code || 'quota-probe-failed', error: result.code === 'codex-signature-invalid' ? CODEX_SIGNATURE_ERROR : '刷新额度失败，请稍后重试。', ...snapshot };
    }
    return {
      ok: true, ...snapshot,
      ...(result?.skipped ? { skipped: true, code: result.code } : {}),
      ...(result?.throttled ? { throttled: true } : {}), ...(result?.deferred ? { deferred: true } : {})
    };
  } catch (err) {
    return { ok: false, code: typeof err?.code === 'string' ? err.code : 'refresh-quota-failed', error: '刷新额度失败。' };
  }
}

export function clearBackendCooldown(orch, backend) {
  const cleared = orch.quotaGuard.clear(backend || '');
  if (cleared) {
    orch.logger?.info('quota_cooldown_cleared', { backend: backend || 'all' });
  }
  return { ok: true, cleared, backendHealth: orch.getBackendHealth() };
}

/** What the last check found, however old, or nothing yet. Never waits: a check that is due runs on its own. */
export function knownProbes(orch) {
  void orch.probeBackends().catch(() => {});
  return orch.probeCache.value || {};
}

export async function hasCodexHistory(orch) {
  try {
    const page = await orch.db.call('listSessions', { backend: 'codex', limit: 1 });
    return Boolean(page.sessions?.length);
  } catch { return false; }
}

export async function probeBackends(orch, { force = false, active = force } = {}) {
  // Several panels may open together. Share probes only within the same
  // settings generation, and retry negative results sooner than healthy ones.
  const cache = orch.probeCache;
  if (cache.pending) {
    const pending = await cache.pending;
    if (!active || !pending.codex?.skipped) return pending;
    return probeBackends(orch, { force, active });
  }
  if (!force && cache.value && !(active && cache.value.codex?.skipped)) {
    const failed = cache.value.codex?.skipped || Object.values(cache.value).some(probe => probe?.available === false &&
      probe.implemented !== false && probe.disabled !== true);
    if (Date.now() - cache.ts < (failed ? 10_000 : 60_000)) return cache.value;
  }
  cache.pending = orch._probeBackends(force, active);
  try {
    const value = await cache.pending;
    if (orch.probeCache === cache) orch.probeCache = { ts: Date.now(), value };
    return value;
  } finally {
    delete cache.pending;
  }
}

export async function _probeBackends(orch, forceRefresh, active = forceRefresh) {
  const settings = orch.settingsStore.get();
  const entries = Object.entries(orch.backends).filter(([, adapter]) => typeof adapter.probe === 'function');
  const catalogPromise = orch.getModelCatalog().catch(() => MODEL_CATALOG);
  const last = orch.probeCache.value;
  const results = await Promise.all(entries.map(async ([name, adapter]) => {
    let probe;
    try {
      const options = { forceRefresh };
      if (!active && name === 'codex') options.hasPriorUse = () => hasCodexHistory(orch);
      probe = await adapter.probe(settings, options);
    } catch (err) { probe = { available: false, error: err?.message || String(err) }; }
    // No answer in time says the Mac is busy, not that the program is gone or signed out.
    if (probe?.timedOut) {
      const error = '电脑正忙，没等到回答。稍后再查一次。';
      probe = last?.[name]?.available && last[name].bin === probe.bin ? { ...last[name], timedOut: true, error } : { ...probe, error };
    }
    return [name, settings.platforms?.[name]?.enabled === false ? { ...probe, disabled: true } : probe];
  }));
  const probes = Object.fromEntries(results);
  const catalog = await catalogPromise;
  Object.defineProperty(probes, 'panelSummary', { value: {
    modelCatalog: summarizeModels(catalog), capabilities: await orch.getBackendCapabilities(catalog)
  } });
  return probes;
}

export async function archiveSession(orch, { sessionId, archived }) {
  const isolatedId = orch.activeSessionRuns.get(sessionId);
  const isolated = orch.unconfirmedRunsMeta.get(isolatedId);
  if (isolated?.recovering || isolated?.reclaiming) {
    throw Object.assign(new Error('Session recovery in progress.'), { code: 'session-busy' });
  }
  if (orch.worktreeOpsInFlight.has(sessionId)) {
    throw Object.assign(new Error('Worktree operation in progress.'), { code: 'session-busy' });
  }
  if (orch.startingSessionRuns.has(sessionId) || [...orch.activeRuns.values()].some(run => run.sessionId === sessionId)) {
    throw Object.assign(new Error('Cannot change archive status while a run is active or starting.'), {
      code: 'session-active'
    });
  }
  // Reserve the session across the DB call so a concurrent resume cannot start.
  orch.startingSessionRuns.add(sessionId);
  if (isolated) isolated.reclaiming = true;
  let res;
  try {
    // An isolated run with a known empty path has no worktree. Queue its archive
    // immediately so a concurrent slot reaper cannot overwrite the cancellation.
    if ((archived === undefined || archived) && isolated?.worktreePath !== '') {
      const session = await orch.db.call('getSession', { sessionId });
      if (session?.worktree && session.worktree.status !== 'cleaned') {
        try {
          await orch.cleanupWorktree({ sessionId, force: false, [archiveReservation]: true });
        } catch (cause) {
          if (!['worktree-unmerged-changes', 'worktree-ignored-files'].includes(cause.code)) throw cause;
          throw Object.assign(new Error('Review and apply or discard the worktree changes before archiving.', { cause }), {
            code: 'worktree-active'
          });
        }
      }
    }
    if (isolated && archived === true && !localVerification(isolated)) await orch.backends[isolated.backend]?.manualRelease?.(isolatedId, sessionId);
    res = await orch.db.call('setSessionArchived', { sessionId, archived, expectedRunId: isolated && archived === true ? isolatedId : '' });
    if (!res?.ok) return res;
    if (archived !== false) orch.quotaSwitch?.clearSession(sessionId);
    orch._releaseWakeTransfer(res.releasedWakeFromRunId);
    if (archived === true) {
      for (const [runId, meta] of orch.unconfirmedRunsMeta) {
        if (meta.sessionId !== sessionId || !res.resolvedRunIds?.includes(runId)) continue;
        orch._releaseUnconfirmedRun(runId, meta);
      }
      for (const runId of res.resolvedRunIds || []) orch.eventBus.notifyRunStatus(runId, 'interrupted', sessionId);
    }
    orch.eventBus.notifyRunStatus(`session_${sessionId}`, res.status, sessionId);
    orch.eventBus.notifySessionsChanged?.({
      action: res.status === 'archived' ? 'archived' : 'restored',
      sessionIds: [sessionId]
    });
    return res;
  } finally {
    if (isolated) isolated.reclaiming = false;
    orch.startingSessionRuns.delete(sessionId);
    if (res?.ok && res.status === 'idle') orch._scheduleFollowUp(sessionId);
  }
}

export async function renameSession(orch, { sessionId, title }) {
  const res = await orch.db.call('renameSession', { sessionId, title });
  if (res?.ok) {
    orch.eventBus.notifySessionsChanged?.({ action: 'renamed', sessionIds: [res.sessionId] });
  }
  return res;
}

export async function deleteSession(orch, { sessionId }) {
  const safeId = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!safeId) {
    throw Object.assign(new Error('A sessionId is required.'), { code: 'invalid-params' });
  }
  const isolatedId = orch.activeSessionRuns.get(safeId);
  const isolated = orch.unconfirmedRunsMeta.get(isolatedId);
  if (isolated?.recovering || isolated?.reclaiming || orch.worktreeOpsInFlight.has(safeId)) {
    throw Object.assign(new Error('Session recovery or worktree operation is in progress.'), { code: 'session-busy' });
  }
  if (
    orch.activeSessionRuns.has(safeId)
    || orch.startingSessionRuns.has(safeId)
    || [...orch.activeRuns.values()].some(run => run.sessionId === safeId)
    || [...orch.unconfirmedRunsMeta.values()].some(meta => meta.sessionId === safeId)
  ) {
    throw Object.assign(new Error('Cannot delete a session while a run is active.'), { code: 'session-active' });
  }
  orch.startingSessionRuns.add(safeId);
  try {
    const res = await orch.db.call('deleteSession', { sessionId: safeId });
    if (res?.ok) {
      orch.quotaSwitch?.clearSession(safeId);
      orch.eventBus.notifySessionsChanged?.({ action: 'deleted', sessionIds: [safeId] });
    }
    return res;
  } finally {
    orch.startingSessionRuns.delete(safeId);
  }
}

/**
 * One-click "clear finished" for the native UI: archives finished sessions in scope while
 * NEVER touching sessions with in-memory active/starting runs, in-flight worktree ops, or
 * isolated (cancel_unconfirmed) slots. The DB worker additionally re-checks run statuses
 * inside its own BEGIN IMMEDIATE transaction.
 */
export async function clearFinishedSessions(orch, {
  ownerKey, conversationId = '', unattributedOnly = false, preview = false, expectedDigest
}) {
  const exclude = new Set([
    ...orch.activeSessionRuns.keys(),
    ...orch.startingSessionRuns,
    ...orch.worktreeOpsInFlight
  ]);
  for (const meta of orch.activeRuns.values()) {
    if (meta?.sessionId) exclude.add(meta.sessionId);
  }
  for (const meta of orch.unconfirmedRunsMeta.values()) {
    if (meta?.sessionId) exclude.add(meta.sessionId);
  }
  const res = await orch.db.call('clearFinishedSessions', {
    ownerKey,
    conversationId: typeof conversationId === 'string' ? conversationId.trim() : '',
    unattributedOnly: unattributedOnly === true,
    excludeSessionIds: [...exclude], preview, expectedDigest
  });
  if (preview) return res;
  if (res?.clearedCount > 0) {
    for (const id of res.clearedSessionIds || []) orch.quotaSwitch?.clearSession(id);
    // One coalesced notification (stable key) instead of N per-session broadcasts
    orch.eventBus.notifyRunStatus('sessions_clear_finished', 'archived');
    orch.eventBus.notifySessionsChanged?.({
      action: 'archived',
      sessionIds: Array.isArray(res.clearedSessionIds) ? res.clearedSessionIds : []
    });
  }
  return {
    ok: true,
    clearedCount: Number(res?.clearedCount || 0),
    clearedSessionIds: Array.isArray(res?.clearedSessionIds) ? res.clearedSessionIds : []
  };
}

export async function wait(orch, {
  runIds = [],
  mode = 'all',
  waitMs = 30_000,
  maxChars = 16_384,
  waitId = makeId('wait'),
  isCancelled = null,
  notifyOnComplete = true,
  noNativeWake = false,
  _verifiedOwner = null,
  onProgress = null
}) {
  if (!Array.isArray(runIds) || runIds.length === 0 || runIds.length > LIMITS.MAX_WAIT_RUN_IDS) {
    const err = new Error(`runIds must be a non-empty array of at most ${LIMITS.MAX_WAIT_RUN_IDS} run IDs.`);
    err.code = 'invalid-wait-run-ids';
    throw err;
  }
  const cappedWaitMs = Math.min(LIMITS.DEFAULT_HOST_WAIT_CAP_MS, Math.max(0, Number(waitMs) || 0));
  const totalBudgetChars = Math.min(LIMITS.MAX_WAIT_CHARS, Math.max(512, Number(maxChars) || 16_384));

  const wake = noNativeWake ? null : orch.wakeupManager;
  const verifiedOwner = _verifiedOwner || (wake
    ? wake.resolveVerifiedOwner({ toolName: 'subagent_wait', runIds })
    : { verified: false, conversationId: '' });

  if (isCancelled?.()) {
    return { reason: 'cancelled', results: [], stillRunning: [] };
  }

  const deferred = id => orch.eventBus.deferredRuns.has(id) || wake?.deferredRuns?.has(id);
  const initialStates = new Map();
  const latestLines = new Map();
  const targets = new Set();
  let updates = 0;
  const report = (runId, line) => {
    const text = typeof line === 'string' ? line.slice(0, 600).toWellFormed() : '';
    if (!text || latestLines.get(runId) === text) return;
    latestLines.set(runId, text);
    onProgress?.({ progress: ++updates, runId, text });
  };
  const unsubscribe = onProgress && cappedWaitMs > 0 ? orch.eventBus.subscribe(msg => {
    const ev = msg.kind === 'event' && msg.event;
    if (ev?.type === 'status_line' && targets.has(ev.runId)) report(ev.runId, ev.payload?.text);
  }) : null;
  let resolvedInputRunIds = [];
  let held = new Set();
  let waitOutcome;
  let claim;
  let claimChecked = false;
  try {
    // Re-resolve if defer/rebind/release mutated holds while reading initial states,
    // eliminating the lost-release window that would otherwise cause a false timeout.
    for (let unstableReads = 0; unstableReads < 8;) {
      const holdRevBefore = orch.eventBus.holdRevision;
      const resolved = await resolveWaitTargets(orch, runIds);
      resolvedInputRunIds = resolved.ids;
      held = resolved.held;
      for (const id of resolvedInputRunIds) if (deferred(id)) held.add(id);
      initialStates.clear();
      targets.clear();
      for (const id of resolvedInputRunIds) targets.add(id);
      for (const id of resolvedInputRunIds) {
        const row = await orch.db.call('getRun', { runId: id });
        if (!row) {
          const err = new Error(`Unknown runId: ${id}`);
          err.code = 'run-not-found';
          throw err;
        }
        initialStates.set(id, row.status);
        if (unsubscribe && !latestLines.has(id)) {
          const live = orch.eventBus.runItems.get(id)?.get('status_line')?.payload?.text;
          // The stored line is corrected once a run has ended, the cached one is not.
          report(id, (!TERMINAL_RUN_STATUSES.has(row.status) && live) || row.statusLine);
        }
      }
      if (orch.eventBus.holdRevision !== holdRevBefore) {
        unstableReads++;
        continue;
      }
      // Transfer at most once. A release/rebind while SQLite responds must
      // refresh initialHolds and initialStates before registering the wait.
      if (!claimChecked && runIds.length === 1 && resolvedInputRunIds.length === 1 &&
          verifiedOwner.verified === true && notifyOnComplete !== false && !noNativeWake &&
          !isCancelled?.() && wake?.transferSingleRunOwner) {
        claimChecked = true;
        const [id] = resolvedInputRunIds;
        claim = await wake.transferSingleRunOwner(id, verifiedOwner, isCancelled, {
          held: held.has(id) || deferred(id)
        });
        if (orch.eventBus.holdRevision !== holdRevBefore) continue;
      }
      break;
    }
    orch.desktopNotifier?.trackBatch(resolvedInputRunIds, orch.activeRuns, initialStates);
    waitOutcome = await waitForTargets(orch, {
      waitId,
      runIds: resolvedInputRunIds,
      mode: mode === 'any' ? 'any' : 'all',
      waitMs: cappedWaitMs,
      initialStates,
      initialHolds: held,
      isCancelled
    });
  } finally {
    unsubscribe?.();
  }

  const effectiveRunIds = [...new Set(resolvedInputRunIds.map(id => orch.eventBus.resolveEffectiveRunId(id)))];
  await (typeof orch.eventBus.flushThrough === 'function'
    ? orch.eventBus.flushThrough(effectiveRunIds)
    : orch.eventBus.flush()
  ).catch(() => {});
  const perRunBudget = Math.floor(totalBudgetChars / effectiveRunIds.length);
  const results = [];
  const sessions = new Map();
  for (const id of effectiveRunIds) {
    const row = await orch.db.call('getRun', { runId: id });
    if (!row || deferred(id)) continue;
    const { output, readCursor, previewOnly } = await orch._waitOutputPreview(row, perRunBudget);
    const events = row.status === 'input_required' || row.errorCode ? await orch.getRunEvents({ runId: id }) : [];
    const blocker = row.status === 'input_required' ? extractBlockerFromRun(row, events, { redact: redactText }) : null;
    const failure = explainFailure(row, events);

    if (!sessions.has(row.sessionId)) {
      sessions.set(row.sessionId, await orch.db.call('getSession', { sessionId: row.sessionId, includeLatestRunSummary: true }));
    }
    const session = sessions.get(row.sessionId);
    // Linked handoffs already resolve to their effective run. An independent follow-up
    // is informational only and must not change wait satisfaction or wake acknowledgements.
    const latest = session?.latestRunSummary;
    const wt = session?.worktree;
    results.push({
      runId: row.runId,
      sessionId: row.sessionId,
      ...(latest && latest.runId !== row.runId && latest.turn > row.turn ? { supersededBy: latest } : {}),
      ...(wt && wt.status !== 'cleaned' ? { worktree: {
        status: wt.status, ...worktreeCounts(session), snapshotHash: session.worktreeReview?.snapshotHash || wt.snapshot_hash || ''
      } } : {}),
      ...(row.verification ? {
        verification: toVerificationSummary(row.verification),
        agentStatus: row.agentStatus ?? row.verification.agentStatus
      } : {}),
      turn: row.turn,
      backend: row.backend,
      status: row.status,
      permission: row.permission,
      statusLine: row.statusLine || '',
      compactCount: Math.max(row.compactCount ?? 0, orch.activeRuns?.get(id)?.compactCount ?? 0),
      toolCount: row.toolCount || 0,
      output,
      ...(previewOnly ? { previewOnly: true } : {}),
      ...(blocker ? { blocker } : {}),
      outputBytes: row.outputBytes,
      ...(readCursor ? { readCursor } : {}),
      ...(row.errorCode ? { errorCode: row.errorCode, errorMessage: row.errorMessage } : {}),
      ...(failure ? { failure } : {}),
      ...(row.errorCode === 'quota-exceeded' ? (() => {
        const cd = orch.quotaGuard.getActive(row.backend);
        return cd ? { quotaCooldown: { resetAtMs: cd.resetAtMs, resetLabel: cd.resetLabel, estimated: cd.estimated, ...(cd.model && { model: cd.model, alternativeModel: otherGeminiModel(cd.model) }) } } : {};
      })() : {}),
      usage: row.usage || null,
      startedAt: row.startedAt,
      endedAt: row.endedAt
    });
  }

  // Reads of output and session metadata can race both halves of a handoff.
  // Never deliver the old terminal row, even before the in-memory defer arrives.
  let final = await resolveWaitTargets(orch, effectiveRunIds);
  const deliverable = row => final.ids.includes(row.runId) && !final.held.has(row.runId) && !deferred(row.runId);
  const ready = results.filter(row => deliverable(row) && TERMINAL_RUN_STATUSES.has(row.status)).map(row => row.runId);
  if (ready.length && verifiedOwner.verified === true && wake) {
    const ack = await wake.ackRuns(ready, verifiedOwner.conversationId);
    if (ack?.deferred) final = await resolveWaitTargets(orch, effectiveRunIds);
  }
  const visible = results.filter(deliverable);
  const delivered = new Set(visible.filter(row => TERMINAL_RUN_STATUSES.has(row.status)).map(row => row.runId));
  const stillRunning = final.ids.filter(id => !delivered.has(id));
  const satisfied = mode === 'any' ? delivered.size > 0 : !stillRunning.length;

  let wakeInfo = { wakeArmed: false, wakeMode: 'completed', wakeFallbackReason: null };
  if (!satisfied && waitOutcome.reason !== 'cancelled') {
    if (!wake || claim?.ok === false) {
      wakeInfo = { wakeArmed: false, wakeMode: 'schedule_fallback', wakeFallbackReason: claim?.reason || 'wakeup_disabled' };
    } else {
      wakeInfo = await wake.armBatch({
        runIds: final.ids,
        mode: mode === 'any' ? 'any' : 'all',
        owner: verifiedOwner,
        notifyOnComplete: notifyOnComplete !== false,
        ...(claim?.ok && { singleWakeClaim: claim }),
        autoSingle: false
      });
    }
    // Immediately re-evaluate armed batch against DB to close the getRun -> armBatch missed-wakeup window!
    if (wakeInfo.wakeArmed && wakeInfo.batchId && wake) {
      await wake.evaluateBatchNow(wakeInfo.batchId, id => orch._getWakeupRunSummary(id)).catch(() => {});
    }
  }

  const missedWakeups = wake && verifiedOwner.verified === true
    ? wake.consumeFailedWakeups(verifiedOwner.conversationId || '')
    : [];

  return {
    reason: waitOutcome.reason === 'settled' && !satisfied ? 'timeout' : waitOutcome.reason,
    results: visible,
    stillRunning,
    ...wakeInfo,
    ...(missedWakeups.length ? { missedWakeups } : {}),
    ...(stillRunning.length > 0 ? { nextWaitHint: { runIds: stillRunning } } : {})
  };
}

export async function _waitOutputPreview(orch, row, budget) {
  const inline = row.finalText || '';
  const previewOnly = row.outputState === 'preview_only';
  const chunked = !previewOnly && Buffer.byteLength(inline, 'utf8') < row.outputBytes;
  if (!chunked && inline.length <= budget) return { output: inline, previewOnly };

  const read = (offset, limit) => orch.db.call('readRunSection', {
    runId: row.runId, section: 'output', offset, limit
  });
  const headBudget = Math.floor(budget / 2);
  const tailBudget = budget - headBudget;
  const first = chunked ? await read(0, headBudget) : { text: inline, totalChars: inline.length };
  if (first.totalChars <= budget) {
    return { output: (await read(0, budget)).text, previewOnly };
  }
  let head = first.text.slice(0, headBudget);
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  const tailOffset = first.totalChars - tailBudget;
  let tail = chunked ? (await read(tailOffset, tailBudget)).text : inline.slice(tailOffset);
  if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
  const omitted = first.totalChars - head.length - tail.length;
  const args = `{ runId: ${JSON.stringify(row.runId)}, section: "output", offset: ${head.length} }`;
  const marker = `[…省略 ${omitted} 字符；调用 subagent_read(${args}) 查看完整输出…]`;
  return {
    output: `${head}\n${marker}\n${tail}`,
    readCursor: { runId: row.runId, section: 'output', nextOffset: head.length },
    previewOnly
  };
}

export function cancelWait(orch, waitId) {
  return { cancelled: orch.eventBus.cancelWait(waitId) };
}

// Direct stores and the worker-backed DB expose the same operations.
export async function readVerificationPage(orch, params) {
  const db = orch._db ?? orch.db;
  return db.readVerification ? db.readVerification(params) : db.call('readVerification', params);
}

export async function verificationForDiff(orch, runId, review) {
  if (!runId) return {};
  const db = orch._db ?? orch.db;
  let verificationSummary;
  try {
    verificationSummary = await (db.getVerificationSummary
      ? db.getVerificationSummary({ runId }) : db.call('getVerificationSummary', { runId }));
  } catch (error) {
    // A pre-verification worker cannot have recorded checks. Preserve legacy diff reads.
    if (error.message === 'Unknown DB worker method: getVerificationSummary') return {};
    throw error;
  }
  if (!verificationSummary) return {};
  const currentSnapshotHash = review?.snapshotHash || null;
  const verification = orch.buildVerificationReview
    ? await orch.buildVerificationReview({ runId, verificationSummary, currentSnapshotHash,
        currentWorkspaceAvailable: Boolean(currentSnapshotHash && !review?.cleaned) })
    : { runId, ...toVerificationSummary(verificationSummary), evidenceState: verificationSummary.evidenceState };
  return verification ? { verification } : {};
}

export async function read(orch, { runId, section = 'output', itemId = '', offset = 0, limit = section === 'handoff' ? 4000 : 16_384 } = {}) {
  if (section === 'handoff') {
    if (!runId) throw Object.assign(new Error('runId required'), { code: 'run-not-found' });
    return buildHandoffPackage(orch, { runId, offset, limit });
  }
  if (section === 'verify') {
    return publicVerificationPage(await readVerificationPage(orch, { runId, offset, limit, includeCommandOutputs: false }));
  }
  const run = await orch.db.call('getRun', { runId });
  if (!run) {
    const err = new Error(`Unknown runId: ${runId}`);
    err.code = 'run-not-found';
    throw err;
  }
  if (section === 'diff') {
    let review;
    try {
      review = await orch.inspectWorktree({ sessionId: run.sessionId, offset, limit });
    } catch (err) {
      if (err.code !== 'worktree-not-found') throw err;
      return { found: true, section, files: [], text: '', nextOffset: null, totalChars: 0, snapshotHash: '',
        ...await verificationForDiff(orch, runId, null),
        message: 'Session does not use an isolated worktree.' };
    }
    // Explicit projection: keep worktree paths, ignored names and cleanup tokens local.
    return {
      ...await verificationForDiff(orch, runId, review),
      found: true, section, snapshotHash: review.snapshotHash ?? '',
      cleanupHash: review.cleanupHash ?? '',
      files: review.files, text: review.diffText, totalChars: review.totalChars, nextOffset: review.nextOffset,
      cleaned: review.cleaned, worktreeStatus: review.worktree.status,
      baseSha: review.baseSha ?? review.worktree.base_sha ?? '',
      targetHead: review.targetHead ?? null, targetRef: review.targetRef ?? null, targetBranch: review.targetBranch ?? null,
      headDrifted: review.headDrifted ?? null, targetDirtyCount: review.targetDirtyCount ?? null,
      targetApplyDirtyCount: review.targetApplyDirtyCount ?? null, overlappingDirtyFiles: review.overlappingDirtyFiles ?? [],
      mergePreflight: review.mergePreflight ?? { checked: false, clean: null, conflictFiles: [], reason: 'cleaned' },
      ignoredFileCount: review.ignoredFileCount ?? 0, ignoredFilesTruncated: review.ignoredFilesTruncated ?? false,
      hasStagedChanges: review.hasStagedChanges ?? false, hasUniqueStagedChanges: review.hasUniqueStagedChanges ?? false,
      hasConcurrentSourceWriter: review.hasConcurrentSourceWriter ?? null,
      activeRunInSession: review.activeRunInSession
    };
  }

  const res = await orch.db.call('readRunSection', { runId, section, itemId, offset, limit });
  if (!res.found) {
    const err = new Error(res.error || `Section "${section}" not found for run ${runId}.`);
    err.code = 'read-not-found';
    throw err;
  }
  return { section, ...res };
}

export async function getUsageInsights(orch, { days = 30, backend = '', hostKind = '' } = {}) {
  return orch.db.call('getUsageInsights', { days, backend, hostKind });
}
