import { matchesQuotaTarget } from '../shared/quota-receipt.mjs';
import { QUOTA_PAUSE_CODES } from '../shared/status-phase.mjs';
import { MEMORY_SOURCE, hasBlindPath, readIsolation, resolveIsolation } from '../shared/memory-isolation.mjs';
import { normalizeVerifyCommands } from '../shared/verification-contract.mjs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { sessionOwnerKey } from './orchestrator-helpers.mjs';
import { ORIGINAL_TASK, WORKBENCH_HANDOFF, UI_INHERIT_SOURCE } from './request-identity.mjs';
import { MCP_SCOPED_SYM } from './host-scope.mjs';

export const QUOTA_SOURCE_BACKEND = Symbol('quotaSourceBackend');
export const VERIFIED_QUOTA_HANDOFF_SYM = Symbol.for('tensa.verifiedQuotaHandoff');

const QUOTA_ERROR_CODES = new Set([...QUOTA_PAUSE_CODES, 'rate-limit']);

const ACCOUNT_RECOVERY_FAILURE_CODES = new Set([
  ...QUOTA_ERROR_CODES,
  'auth-required',
  'auth_required',
  'codex-auth-required',
  'codex-turn-failed',
  'session-not-found',
  'thread-not-found',
  'missing-thread-id',
  'account-switch-failed',
  'account-recovery-failed'
]);

const ACCOUNT_RECOVERY_FAILURE_RE = /session-not-found|thread-not-found|missing-thread-id|no conversation found|auth[-_]required|codex-turn-failed/i;

export function isQuotaInterruptedRun(run) {
  if (!run || run.agentStatus === 'completed') return false;
  return run.status === 'paused_quota' || QUOTA_ERROR_CODES.has(run.errorCode);
}

export function isAccountRecoveryFailure(run) {
  if (!run || run.agentStatus === 'completed') return false;
  if (run.status === 'paused_quota' || run.status === 'auth_required') return true;
  if (run.status === 'failed' && ACCOUNT_RECOVERY_FAILURE_CODES.has(run.errorCode)) return true;
  if (run.status === 'failed' && ACCOUNT_RECOVERY_FAILURE_RE.test([run.errorCode, run.errorMessage].join(' '))) return true;
  return false;
}

function computeQuotaRetryDigest({ operation, sourceRunId, sourceSessionId, sourceSession, params, retryMode }) {
  const sessionId = String(params.sessionId || '').trim();
  const cwdRaw = params?.cwd || sourceSession?.cwd || '';
  const normalizedCwd = typeof cwdRaw === 'string' && cwdRaw.trim() ? resolve(cwdRaw.trim()) : '';
  return createHash('sha256').update(JSON.stringify({
    operation: operation === 'fork' ? 'fork' : 'run',
    sourceRunId,
    sourceSessionId,
    ...(params.handoffSourceRunId && { handoffSourceRunId: params.handoffSourceRunId }),
    backend: String(params?.backend || sourceSession?.backend || ''),
    ...(sessionId && params.model === '' && { clearModel: true }),
    ...(sessionId && params.effort === '' && { clearEffort: true }),
    model: String(params?.model || ''),
    effort: String(params?.effort || ''),
    permission: String(params?.permission || ''),
    cwd: normalizedCwd,
    prompt: params.instructions !== undefined ? params.prompt : String(params?.prompt || '').trim(),
    ...(params.instructions !== undefined && { instructions: params.instructions, templateId: params.templateId }),
    retryMode: retryMode || 'retry',
    ...(params.isolateMemory !== undefined && { isolateMemory: params.isolateMemory }),
    ...(hasBlindPath(sourceSession, cwdRaw, normalizedCwd) && { autoPath: true }),
    ...(params?.verifyCommands !== undefined && { verifyCommands: normalizeVerifyCommands(params.verifyCommands).digestPayload }),
    ...(params.worktreeFromSessionId && { worktreeFromSessionId: params.worktreeFromSessionId,
      worktreeFromRunId: params.worktreeFromRunId, expectedSnapshotHash: params.expectedSnapshotHash }),
    worktree: Boolean(params?.worktree)
  })).digest('hex');
}

function inheritOwnerParams(params, sourceSession) {
  const ownerKey = sessionOwnerKey(sourceSession);
  const conversationId = String(sourceSession.conversationId || '');
  const { hostKind: _ignoredHostKind, ...rest } = params || {};
  const isExternalHost = ownerKey === 'codex' || ownerKey === 'claude';
  return {
    ...rest,
    ownerKey,
    conversationId,
    ...(isExternalHost ? { noNativeWake: true, notifyOnComplete: false, trustedUiWake: false } : {}),
    _inheritedOwner: {
      ownerKey,
      conversationId,
      sourceSessionId: sourceSession.sessionId
    }
  };
}

/**
 * Resolve quota-retry vs normal context handoff policy BEFORE `prepareRun()`,
 * worktree creation, CWD write lock, and cooldown checks.
 *
 * @param {object} orch
 * @param {'run'|'fork'} operation
 * @param {object} params
 * @returns {Promise<{
 *   isQuotaRetry: boolean,
 *   deduplicated: boolean,
 *   runId?: string,
 *   sessionId?: string,
 *   status?: string,
 *   response?: object,
 *   quotaRetry: { sourceRunId: string, sourceSessionId: string, requestDigest: string } | null,
 *   sourceSession: object | null,
 *   sourceRun: object | null,
 *   params: object
 * }>}
 */
export async function resolveQuotaRetry(orch, operation, params = {}) {
  const inheritOnly = params[UI_INHERIT_SOURCE] === true;
  const retryOfRunId = String(params?.retryOfRunId || '').trim();
  const retryOfSessionId = String(params?.retryOfSessionId || '').trim();
  const retryMode = String(params?.retryMode || '').trim();
  const quotaOriginRunId = String(params?.quotaOriginRunId || '').trim();

  if (!retryOfRunId && !retryOfSessionId && !quotaOriginRunId) {
    return {
      isQuotaRetry: false,
      deduplicated: false,
      quotaRetry: null,
      sourceSession: null,
      sourceRun: null,
      params
    };
  }
  if (params?.[MCP_SCOPED_SYM] === true) {
    throw Object.assign(new Error('External host requests cannot use internal quota-retry inheritance.'), {
      code: 'host-scope-denied'
    });
  }

  // Verify the original caller before resolving a receipt or inheriting any source identity.
  if (params.worktreeFromSessionId && params[WORKBENCH_HANDOFF] !== true) {
    const ownerKey = params.ownerKey ?? '';
    if (!await orch.db.call('ownsTargets', { ownerKey, sessionId: params.worktreeFromSessionId,
      runIds: [params.worktreeFromRunId], requireRunInSession: true }) ||
        (quotaOriginRunId && !await orch.db.call('ownsTargets', { ownerKey, sessionId: '', runIds: [quotaOriginRunId] })))
      throw Object.assign(new Error('当前宿主无法使用这条记录。'), { code: 'host-scope-denied' });
  }
  let sourceRun = null;
  let sourceSession = null;
  let isQuotaRetry = false;
  let lockSourceRunId = '';
  let lockSourceSessionId = '';

  if (retryMode === 'handoff' && quotaOriginRunId) {
    const chain = await orch.db.call('getQuotaRetryChain', { originRunId: quotaOriginRunId });
    if (!Array.isArray(chain) || chain.length === 0) {
      throw Object.assign(new Error(`Quota retry origin run "${quotaOriginRunId}" not found.`), {
        code: 'quota-retry-invalid'
      });
    }
    const origin = chain[0];
    // A retry after a lost receipt must address the reviewed turn, even after the chain advanced.
    const latest = params.handoffSourceRunId
      ? chain.find(row => row.runId === params.handoffSourceRunId) : chain.at(-1);
    if (!latest || (params.handoffSourceRunId && latest.sessionId !== retryOfSessionId))
      throw Object.assign(new Error('交接来源不匹配。'), { code: 'invalid-retry-source' });
    if (!isQuotaInterruptedRun(origin)) {
      throw Object.assign(new Error('Origin run is not a quota-interrupted run.'), {
        code: 'quota-retry-invalid'
      });
    }
    if (latest !== origin && !isAccountRecoveryFailure(latest)) {
      throw Object.assign(new Error('Latest run in quota retry chain is not an account recovery failure.'), {
        code: 'quota-retry-invalid'
      });
    }
    sourceRun = latest;
    sourceSession = await orch.db.call('getSession', { sessionId: latest.sessionId, includeOwnerKey: true });
    if (!sourceSession) {
      throw Object.assign(new Error(`Session "${latest.sessionId}" not found.`), { code: 'session-not-found' });
    }
    isQuotaRetry = true;
    lockSourceRunId = latest.runId;
    lockSourceSessionId = latest.sessionId;
  } else {
    if (retryOfRunId || (!retryOfSessionId && quotaOriginRunId)) {
      sourceRun = await orch.db.call('getRun', { runId: retryOfRunId || quotaOriginRunId });
      if (!sourceRun) {
        throw Object.assign(new Error(`Run "${retryOfRunId || quotaOriginRunId}" not found.`), { code: 'run-not-found' });
      }
      sourceSession = await orch.db.call('getSession', { sessionId: sourceRun.sessionId, includeOwnerKey: true });
      if (!sourceSession) {
        throw Object.assign(new Error(`Session "${sourceRun.sessionId}" not found.`), { code: 'session-not-found' });
      }
    } else if (retryOfSessionId) {
      sourceSession = await orch.db.call('getSession', { sessionId: retryOfSessionId, includeOwnerKey: true });
      if (!sourceSession) {
        throw Object.assign(new Error(`Session "${retryOfSessionId}" not found.`), { code: 'session-not-found' });
      }
      if (!inheritOnly) sourceRun = sourceSession.latestRun ||
        (sourceSession.latestRunId ? await orch.db.call('getRun', { runId: sourceSession.latestRunId }) : null);
    }

    if (!inheritOnly && isQuotaInterruptedRun(sourceRun)) {
      isQuotaRetry = true;
      lockSourceRunId = sourceRun.runId;
      lockSourceSessionId = sourceSession.sessionId;
    }
  }

  if (params.worktreeFromSessionId && (!isQuotaRetry || retryMode !== 'handoff' || !quotaOriginRunId ||
      params.worktreeFromSessionId !== sourceSession?.sessionId || params.worktreeFromRunId !== sourceRun?.runId ||
      params.handoffSourceRunId !== sourceRun.runId))
    throw Object.assign(new Error('交接来源不匹配。'), { code: 'host-scope-denied' });
  const inheritedParams = inheritOwnerParams(params, sourceSession);
  if (params[MEMORY_SOURCE] && params[MEMORY_SOURCE].sessionId !== sourceSession.sessionId) {
    throw Object.assign(new Error('Handoff and retry sources do not match.'), { code: 'invalid-retry-source' });
  }
  inheritedParams[MEMORY_SOURCE] = sourceSession;
  const isolation = resolveIsolation({
    backend: params.backend || sourceSession.backend, source: sourceSession,
    session: params.sessionId === sourceSession.sessionId ? sourceSession : null,
    fork: operation === 'fork', isolateMemory: params.isolateMemory, paths: [params.cwd]
  });
  if (retryMode === 'handoff' && quotaOriginRunId && sourceRun && sourceSession) {
    inheritedParams.retryOfRunId = sourceRun.runId;
    inheritedParams.retryOfSessionId = sourceSession.sessionId;
    inheritedParams[VERIFIED_QUOTA_HANDOFF_SYM] = true;
  }

  // Normal context handoff (source is not quota-interrupted): preserve inherited ownership,
  // but do NOT acquire the quota_retry_receipts unique lock.
  if (!isQuotaRetry) {
    return {
      isQuotaRetry: false,
      deduplicated: false,
      quotaRetry: null,
      sourceSession,
      sourceRun,
      params: inheritedParams
    };
  }

  // Non-summary handoff auto-replaying the original prompt must verify prompt completeness server-side.
  const isSummaryHandoff = retryMode === 'handoff' || Boolean(params?.handoffSummary);
  const callerPrompt = typeof inheritedParams.prompt === 'string' ? inheritedParams.prompt.trim() : '';
  const autoReplayOriginal = !isSummaryHandoff && (params?.replayOriginalPrompt === true || !callerPrompt);
  if (autoReplayOriginal) {
    const promptInfo = await orch.db.call('getRunPrompt', { runId: sourceRun.runId });
    if (!promptInfo || promptInfo.requiresOriginal || promptInfo.truncated || promptInfo.legacy || !promptInfo.prompt) {
      throw Object.assign(
        new Error('源任务原始提示词已脱敏、截断或为旧版记录，无法自动重放，请手动编辑后重试。'),
        { code: 'prompt-unavailable' }
      );
    }
    const saved = promptInfo.composition;
    if (!callerPrompt || callerPrompt === promptInfo.prompt.trim() || callerPrompt === saved?.prompt.trim()) {
      delete inheritedParams.template;
      delete inheritedParams.instructions;
      delete inheritedParams.templateId;
      Object.assign(inheritedParams, saved || { prompt: promptInfo.prompt });
      inheritedParams[ORIGINAL_TASK] = saved?.prompt || sourceRun.promptSummary || promptInfo.prompt;
    }
  }

  inheritedParams.retryOfSessionId ||= sourceSession.sessionId;
  inheritedParams.retryOfRunId ||= sourceRun.runId;
  const requestDigest = computeQuotaRetryDigest({
    operation,
    sourceRunId: lockSourceRunId,
    sourceSessionId: lockSourceSessionId,
    sourceSession,
    params: inheritedParams,
    retryMode
  });

  const existing = await orch.db.call('getQuotaRetryReceipt', { sourceRunId: lockSourceRunId });
  if (existing) {
    const target = String(params.sessionId || '').trim();
    const matches = operation === 'fork'
      ? target && matchesQuotaTarget(existing, lockSourceSessionId, '', target)
      : matchesQuotaTarget(existing, lockSourceSessionId, target, '');
    if (matches && existing.requestDigest === requestDigest && (!isolation.memoryIsolated || existing.memoryIsolated)) {
      return {
        isQuotaRetry: true,
        deduplicated: true,
        runId: existing.targetRunId,
        sessionId: existing.targetSessionId,
        status: existing.status,
        response: {
          ...readIsolation(existing, existing.backend),
          runId: existing.targetRunId,
          sessionId: existing.targetSessionId,
          backend: existing.backend || inheritedParams.backend || sourceSession.backend,
          turn: existing.turn ?? 1,
          status: existing.status,
          effectivePermission: existing.permission || inheritedParams.permission || sourceSession.permission,
          ...(existing.worktreePath ? { worktreePath: existing.worktreePath } : {}),
          ...(existing.clampedFrom ? { clampedFrom: existing.clampedFrom } : {}),
          ...(existing.overridden ? { overridden: existing.overridden } : {}),
          deduplicated: true
        },
        quotaRetry: {
          sourceRunId: lockSourceRunId,
          sourceSessionId: lockSourceSessionId,
          requestDigest
        },
        sourceSession,
        sourceRun,
        params: inheritedParams
      };
    }
    const err = new Error('A quota retry already exists for this source run with different parameters.');
    err.code = 'quota-retry-conflict';
    err.conflict = {
      runId: existing.targetRunId,
      sessionId: existing.targetSessionId,
      status: existing.status
    };
    throw err;
  }

  const quotaRetry = {
    sourceRunId: lockSourceRunId,
    sourceSessionId: lockSourceSessionId,
    requestDigest
  };
  return {
    isQuotaRetry: true,
    deduplicated: false,
    quotaRetry,
    sourceSession,
    sourceRun,
    params: {
      ...inheritedParams,
      [QUOTA_SOURCE_BACKEND]: sourceSession.backend,
      _quotaRetry: quotaRetry
    }
  };
}
