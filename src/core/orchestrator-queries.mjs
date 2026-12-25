import { ACTIVE_BACKENDS, LIMITS, PERMISSION_LEVELS, TERMINAL_RUN_STATUSES } from '../shared/constants.mjs';
import { extractBlockerFromRun } from '../shared/blocker.mjs';
import { explainFailure } from '../shared/failure-guide.mjs';
import { redactText } from '../shared/redact.mjs';
import { MODEL_CATALOG } from '../shared/model-catalog.mjs';
import { minPermission } from '../shared/profiles.mjs';
import { summarizeModels } from './host-scope.mjs';
import { makeId, sessionOwnerKey } from './orchestrator-helpers.mjs';
import { maxGlobalConcurrent } from './orchestrator-slots.mjs';
import { archiveReservation } from './orchestrator-worktree.mjs';

function worktreeCounts(session) {
  // A terminal result can arrive before the background review finishes.
  const review = session.worktreeReview;
  return { files: review?.files ?? null, additions: review?.additions ?? null, deletions: review?.deletions ?? null };
}

async function pendingWorktrees(orch, ownerKey = '', conversationId = '') {
  // listActiveWorktrees is global. Check ownership before projecting paths, independently of list pagination.
  const rows = await orch.db.call('listActiveWorktrees');
  const filterConvId = typeof conversationId === 'string' ? conversationId.trim() : '';
  const pending = [];
  for (const row of rows.sort((a, b) => b.updated_at - a.updated_at)) {
    const session = await orch.db.call('getSession', { sessionId: row.session_id, includeOwnerKey: true });
    const wt = session?.worktree;
    if (!wt || wt.status === 'cleaned' || sessionOwnerKey(session) !== ownerKey) continue;
    if (filterConvId && String(session.conversationId || '').trim() !== filterConvId) continue;
    pending.push({
      sessionId: session.sessionId, status: wt.status, worktreePath: wt.worktree_path, branchName: wt.branch_name,
      ...worktreeCounts(session), updatedAt: wt.updated_at
    });
    if (pending.length === 20) break;
  }
  return pending;
}

export async function list(orch, params) {
  const [res, catalog, probes, pending] = await Promise.all([
    orch.db.call('listSessions', params),
    // Only a caller that checks the backends waits for them. A page that shows sessions must not.
    orch.getModelCatalog({ wait: params.probe === true }),
    params.probe ? orch.probeBackends() : null,
    pendingWorktrees(orch, params.ownerKey, params.conversationId)
  ]);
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
      supportsFork: backend === 'claude' || backend === 'codex',
      supportsImages: backend === 'codex' || backend === 'gemini-desktop',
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
    truncated: Boolean(res.truncated),
    totalChars: Number(res.totalChars) || 0,
    requiresOriginal: Boolean(res.requiresOriginal),
    ...(res.legacy ? { legacy: true } : {})
  };
}

function contextUsageHint(usage) {
  if (!usage) return '';
  const { contextTokens, contextWindow, compactWindow } = usage;
  const capacity = Math.min(...[contextWindow, compactWindow].filter(n => Number.isFinite(n) && n > 0));
  if (!Number.isFinite(contextTokens) || !Number.isFinite(capacity)) return '最新轮次缺少计算上下文使用率所需的数据。';
  const percent = Number(Math.min(100, contextTokens / capacity * 100).toFixed(1));
  return '最新轮次上下文使用率约为 ' + percent + '%（' + contextTokens + ' / ' + capacity + ' tokens）。';
}

export async function buildQuotaHandoffSummary(orch, { sessionId, mode = 'quota' }) {
  const { session, runs } = await orch.getSessionDetail({ sessionId });
  const isContext = mode === 'context';
  if (isContext) {
    if (!runs.length) throw Object.assign(new Error('会话中没有轮次。'), { code: 'no-runs' });
    if (orch.activeSessionRuns.has(sessionId) || orch.startingSessionRuns?.has(sessionId) ||
        [...(orch.unconfirmedRunsMeta?.values() || [])].some(m => m?.sessionId === sessionId) ||
        runs.some(r => !TERMINAL_RUN_STATUSES.has(r.status))) {
      throw Object.assign(new Error('请等待当前轮次结束后再交接。'), { code: 'session-busy' });
    }
  }
  const sourceRun = isContext ? runs[0] : runs.findLast(r => r.status === 'paused_quota' ||
    ['quota-exceeded', 'backend-quota-cooldown'].includes(r.errorCode));
  if (!sourceRun) throw Object.assign(new Error('会话中没有因限额中断的轮次。'), { code: 'no-quota-run' });

  const original = await orch.getRunPrompt({ runId: sourceRun.runId });
  const hasImages = isContext ? runs.some(r => r.hasImages) : Boolean(sourceRun.hasImages);
  const worktreePath = session.worktreePath || session.worktree?.worktree_path || '';
  const worktreeStatus = session.worktreeStatus || session.worktree?.status || '';
  const hasWorktree = Boolean(worktreePath || session.worktree);
  const requiresOriginal = Boolean(original.requiresOriginal);
  const warnings = [];
  if (hasImages) warnings.push('原任务含图片，交接草稿仅含文字，请重新附上图片。');
  if (original.truncated) warnings.push('原指令已截断，请补齐缺失内容。');
  if (requiresOriginal) warnings.push('原指令包含已脱敏的敏感内容，请补齐后再重试。');
  if (original.legacy || !original.prompt) warnings.push('缺少可核实的完整原指令，请核对旧会话。');
  if (hasWorktree && worktreeStatus !== 'cleaned') {
    warnings.push('原会话的 worktree 尚未清理，请核对工作目录，避免并发修改同一目录。');
  }
  const excerpt = (text, max) => {
    const safe = redactText(text).trim();
    return safe.length > max ? safe.slice(0, max - 1).toWellFormed() + '…' : safe;
  };
  const recent = runs.filter(r => r.status === 'completed').slice(-5);
  if (isContext && recent.some(r => r.outputState === 'preview_only' ||
      (r.finalText || r.promptSummary || '').length > 600)) {
    warnings.push('部分轮次的结论已截断，请核对完整输出。');
  }
  const completed = recent.map(r =>
    `第 ${r.turn} 轮 · ${excerpt(r.finalText || r.promptSummary, 600) || '无可用摘要'}`);
  const { backend, cwd, model, effort, permission } = session;
  const common = { sessionId, backend, cwd, model, effort, permission, hasWorktree, worktreePath, worktreeStatus, hasImages, requiresOriginal };
  let originalPromptIntact = Boolean(original.prompt && !original.truncated && !original.legacy && !requiresOriginal && !hasImages);
  if (isContext) {
    const goal = redactText(original.prompt || sourceRun.promptSummary || session.title || '').trim();
    const intro = '原目标\n';
    const tail = () => [
      '已完成轮次的关键结论（最近五轮，仅供核对）\n' + (completed.join('\n') || '暂无已完成轮次'),
      contextUsageHint(runs.at(-1).usage),
      ...warnings.map(w => '注意 · ' + w),
      '请核对上述进度与当前文件后继续接下来的工作：'
    ].filter(Boolean).join('\n\n');
    // Reserve room for the warnings and continuation instruction even with a very long original goal.
    if (intro.length + goal.length + 2 + tail().length > 12_000) {
      originalPromptIntact = false;
      warnings.push('交接草稿受长度限制，原目标已截断，请核对原文。');
    }
    const suffix = '\n\n' + tail();
    const summaryPrompt = intro + excerpt(goal, 12_000 - intro.length - suffix.length) + suffix;
    return { ...common, mode, originalPromptIntact, summaryPrompt, warnings };
  }
  const reason = sourceRun.errorCode === 'backend-quota-cooldown' ? '排队期间后端进入限额冷却' : '后端用量达到限额';
  const context = [
    '请接手以下任务，先核对当前文件和进度，再继续未完成的部分。',
    '原目标\n' + excerpt(runs[0]?.promptSummary || session.title || sourceRun.promptSummary, 500),
    '已完成轮次（最近五轮的记录仅供参考）\n' + (completed.join('\n') || '暂无已完成轮次'),
    `当前中断原因\n第 ${sourceRun.turn} 轮${reason}。\n${excerpt(sourceRun.errorMessage, 500)}`
  ];
  const prompt = redactText(original.prompt || sourceRun.promptSummary || '');
  const draft = () => redactText([...context, ...warnings.map(w => '注意 · ' + w),
    (originalPromptIntact ? '未完成的原指令' : '未完成的原指令（仅供核对的片段）') + '\n' + prompt
  ].join('\n\n'));
  let summaryPrompt = draft();
  if (summaryPrompt.length > 12_000) {
    originalPromptIntact = false;
    warnings.push('交接草稿受长度限制，原指令在此处截断，请核对原文。');
    summaryPrompt = draft().slice(0, 11_999).toWellFormed() + '…';
  }
  return { ...common, originalPromptIntact, summaryPrompt, warnings };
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
  return [...byItem.values()].sort((a, b) => a.seq - b.seq);
}

// Public health excludes run / session identifiers and exposes only the 8-hex account summary.
const FP8_RE = /^[0-9a-f]{8}$/;
export function publicBackendHealth({ lastRunId, lastSessionId, account, quotaSync, quota, ...health } = {}) {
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
  // Health reads double as the auth.json switch check (throttled to once per second).
  orch.checkBackendAccount?.('codex', { reason: 'health' });
  orch.checkBackendAccount?.('gemini-desktop', { reason: 'health' });
  return orch.quotaGuard.getSnapshot(ACTIVE_BACKENDS);
}

/** UI-only manual quota refresh. Never throws: failures come back as `{ ok: false, code, error }`. */
export async function refreshBackendQuota(orch, { backend = 'codex', force = false } = {}) {
  try {
    if (backend !== 'codex') {
      return { ok: false, code: 'unsupported-backend', error: '仅 Codex 支持主动刷新额度。' };
    }
    const sync = orch.codexQuotaSync;
    if (!sync) return { ok: false, code: 'quota-sync-unavailable', error: '当前守护进程未启用 Codex 额度同步。' };
    sync.check({ force: true, reason: 'manual' });
    const result = await sync.requestProbe({ manual: true, force: force === true, reason: 'manual' });
    const health = publicBackendHealth(orch.quotaGuard.getSnapshot(['codex']).codex);
    const snapshot = { backend, account: health.account, quotaSync: health.quotaSync, quota: health.quota ?? null };
    if (result?.ok === false) {
      return { ok: false, code: result.code || 'quota-probe-failed', error: '刷新额度失败，请稍后重试。', ...snapshot };
    }
    return {
      ok: true, ...snapshot,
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

export async function probeBackends(orch, { force = false }) {
  // Several panels may open together. Share probes only within the same
  // settings generation, and retry negative results sooner than healthy ones.
  const cache = orch.probeCache;
  if (cache.pending) return cache.pending;
  if (!force && cache.value) {
    const failed = Object.values(cache.value).some(probe => probe?.available === false &&
      probe.implemented !== false && probe.disabled !== true);
    if (Date.now() - cache.ts < (failed ? 10_000 : 60_000)) return cache.value;
  }
  cache.pending = orch._probeBackends(force);
  try {
    const value = await cache.pending;
    if (orch.probeCache === cache) orch.probeCache = { ts: Date.now(), value };
    return value;
  } finally {
    delete cache.pending;
  }
}

export async function _probeBackends(orch, forceRefresh) {
  const settings = orch.settingsStore.get();
  const entries = Object.entries(orch.backends).filter(([, adapter]) => typeof adapter.probe === 'function');
  const catalogPromise = orch.getModelCatalog().catch(() => MODEL_CATALOG);
  const results = await Promise.all(entries.map(async ([name, adapter]) => {
    let probe;
    try { probe = await adapter.probe(settings, { forceRefresh }); }
    catch (err) { probe = { available: false, error: err?.message || String(err) }; }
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
    if (isolated && archived === true) await orch.backends[isolated.backend]?.manualRelease?.(isolatedId, sessionId);
    res = await orch.db.call('setSessionArchived', { sessionId, archived, expectedRunId: isolated && archived === true ? isolatedId : '' });
    if (!res?.ok) return res;
    orch._releaseWakeTransfer(res.releasedWakeFromRunId);
    if (archived === true) {
      for (const [runId, meta] of orch.unconfirmedRunsMeta) {
        if (meta.sessionId !== sessionId || !res.resolvedRunIds?.includes(runId)) continue;
        orch._releaseUnconfirmedRun(runId, meta);
      }
      for (const runId of res.resolvedRunIds || []) orch.eventBus.notifyRunStatus(runId, 'interrupted', sessionId);
    }
    orch.eventBus.notifyRunStatus(`session_${sessionId}`, res.status, sessionId);
    return res;
  } finally {
    if (isolated) isolated.reclaiming = false;
    orch.startingSessionRuns.delete(sessionId);
    if (res?.ok && res.status === 'idle') orch._scheduleFollowUp(sessionId);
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
    // One coalesced notification (stable key) instead of N per-session broadcasts
    orch.eventBus.notifyRunStatus('sessions_clear_finished', 'archived');
  }
  return {
    ok: true,
    clearedCount: Number(res?.clearedCount || 0),
    clearedSessionIds: Array.isArray(res?.clearedSessionIds) ? res.clearedSessionIds : []
  };
}

async function resolveWaitTargets(orch, runIds) {
  const ids = [...new Set(runIds.map(id => orch.eventBus.resolveEffectiveRunId(id)))];
  const targets = await orch.db.call('resolveWaitRuns', { runIds: ids });
  const held = new Set();
  for (const { original, runId, held: deferred } of targets) {
    if (original !== runId) orch.eventBus.rebindRun(original, runId);
    if (deferred) held.add(runId);
  }
  return { ids: [...new Set(ids.map(id => orch.eventBus.resolveEffectiveRunId(id)))], held };
}

export async function wait(orch, {
  runIds = [],
  mode = 'all',
  waitMs = 30_000,
  maxChars = 16_384,
  waitId = makeId('wait'),
  isCancelled = null,
  notifyOnComplete = true,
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

  const verifiedOwner = _verifiedOwner || (orch.wakeupManager
    ? orch.wakeupManager.resolveVerifiedOwner({ toolName: 'subagent_wait', runIds })
    : { verified: false, conversationId: '' });

  if (isCancelled?.()) {
    return { reason: 'cancelled', results: [], stillRunning: [] };
  }

  const deferred = id => orch.eventBus.deferredRuns.has(id) || orch.wakeupManager?.deferredRuns?.has(id);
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
  try {
    // Re-resolve if defer/rebind/release mutated holds while reading initial states,
    // eliminating the lost-release window that would otherwise cause a false timeout.
    for (let attempt = 0; attempt < 8; attempt++) {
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
          report(id, live || row.statusLine);
        }
      }
      if (orch.eventBus.holdRevision === holdRevBefore) break;
    }
    orch.desktopNotifier?.trackBatch(resolvedInputRunIds, orch.activeRuns, initialStates);
    waitOutcome = await orch.eventBus.waitForRuns({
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
      sessions.set(row.sessionId, await orch.db.call('getSession', { sessionId: row.sessionId }));
    }
    const session = sessions.get(row.sessionId);
    const wt = session?.worktree;
    results.push({
      runId: row.runId,
      sessionId: row.sessionId,
      ...(wt && wt.status !== 'cleaned' ? { worktree: {
        status: wt.status, ...worktreeCounts(session), snapshotHash: session.worktreeReview?.snapshotHash || wt.snapshot_hash || ''
      } } : {}),
      turn: row.turn,
      backend: row.backend,
      status: row.status,
      permission: row.permission,
      statusLine: row.statusLine || '',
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
        return cd ? { quotaCooldown: { resetAtMs: cd.resetAtMs, resetLabel: cd.resetLabel, estimated: cd.estimated } } : {};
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
  if (ready.length && verifiedOwner.verified && orch.wakeupManager) {
    const ack = await orch.wakeupManager.ackRuns(ready, verifiedOwner.conversationId);
    if (ack?.deferred) final = await resolveWaitTargets(orch, effectiveRunIds);
  }
  const visible = results.filter(deliverable);
  const delivered = new Set(visible.filter(row => TERMINAL_RUN_STATUSES.has(row.status)).map(row => row.runId));
  const stillRunning = final.ids.filter(id => !delivered.has(id));
  const satisfied = mode === 'any' ? delivered.size > 0 : !stillRunning.length;

  let wakeInfo = { wakeArmed: false, wakeMode: 'completed', wakeFallbackReason: null };
  if (!satisfied && waitOutcome.reason !== 'cancelled') {
    wakeInfo = orch.wakeupManager
      ? await orch.wakeupManager.armBatch({
          runIds: final.ids,
          mode: mode === 'any' ? 'any' : 'all',
          owner: verifiedOwner,
          notifyOnComplete: notifyOnComplete !== false,
          autoSingle: false
        })
      : { wakeArmed: false, wakeMode: 'schedule_fallback', wakeFallbackReason: 'wakeup_disabled' };
    // Immediately re-evaluate armed batch against DB to close the getRun -> armBatch missed-wakeup window!
    if (wakeInfo.wakeArmed && wakeInfo.batchId && orch.wakeupManager) {
      await orch.wakeupManager.evaluateBatchNow(wakeInfo.batchId, id => orch._getWakeupRunSummary(id)).catch(() => {});
    }
  }

  const missedWakeups = orch.wakeupManager && verifiedOwner.verified
    ? orch.wakeupManager.consumeFailedWakeups(verifiedOwner.conversationId || '')
    : [];

  return {
    reason: waitOutcome.reason === 'settled' && !satisfied ? 'timeout' : waitOutcome.reason,
    results: visible,
    stillRunning,
    ...wakeInfo,
    ...(missedWakeups.length ? { missedWakeups } : {}),
    ...(stillRunning.length > 0 ? { nextWaitHint: { runIds: stillRunning, waitMs: 30_000 } } : {})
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

export async function read(orch, { runId, section = 'output', itemId = '', offset = 0, limit = 16_384 }) {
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
        message: 'Session does not use an isolated worktree.' };
    }
    // Explicit projection: keep worktree paths, ignored names and cleanup tokens local.
    return {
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
