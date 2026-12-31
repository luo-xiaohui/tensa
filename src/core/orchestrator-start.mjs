import { REVIEW_FAMILY } from './templates.mjs';
import { assertTemplateOperation } from '../shared/template-contract.mjs';
import { geminiModel, geminiModelLabel, otherGeminiModel, quotaModel } from '../shared/gemini-models.mjs';
import { MEMORY_SOURCE, hasBlindPath, resolveIsolation } from '../shared/memory-isolation.mjs';
import { QUOTA_SOURCE_BACKEND } from './quota-retry.mjs';
import { inferModelFamily, validateHandoffOperation } from '../shared/handoff-contract.mjs';
import { normalizeVerifyCommands, validateVerificationOperation } from '../shared/verification-contract.mjs';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { FALLBACK_BACKEND_ORDER, freshProbes, pickBackend } from '../shared/backend-fallback.mjs';
import { BACKENDS } from '../shared/constants.mjs';
import { isAgyConcreteModel } from '../backends/agy/index.mjs';
import {
  assertWebSearchPolicy,
  minPermission,
  checkResumePermissionTransition,
  resolveEffectivePermission,
  compatibleEffort, resolveModelAndEffort
} from '../shared/profiles.mjs';
import { assertWorktreeCwdBoundary } from './worktree-manager.mjs';

export function assertLiveLaunchPolicy(ctx, settings) {
  // A queued launch may observe a retargeted workspace symlink.
  resolveIsolation({ session: ctx });
  if (!settings?.platforms || typeof settings.platforms !== 'object') return;
  if (settings.platforms?.[ctx.backend]?.enabled === false) {
    throw Object.assign(new Error(`Backend "${ctx.backend}" is disabled in settings.`), {
      code: 'backend-disabled'
    });
  }
  const livePerm = resolveEffectivePermission({
    backend: ctx.backend,
    requested: ctx.permission,
    settings
  });
  if (livePerm.effectivePermission !== ctx.permission) {
    throw Object.assign(
      new Error(`Permission "${ctx.permission}" now exceeds the current settings ceiling (${livePerm.effectivePermission}) for "${ctx.backend}".`),
      { code: 'permission-ceiling-changed' }
    );
  }
}

export const geminiLimitText = ({ model, resetLabel }) =>
  `Gemini 桌面端的 ${geminiModelLabel(model)} 额度用完了（预计 ${resetLabel} 恢复）。可以换成 ${geminiModelLabel(otherGeminiModel(model))}（model: "${otherGeminiModel(model)}"）继续，或切换账号。`;

function checkCooldown(orch, backend, params, model = '') {
  const reading = orch.checkBackendAccount?.(backend, { force: true, reason: 'admission' });
  const guard = orch.quotaGuard;
  const cooldown = guard.getActive(backend, Date.now(), quotaModel(backend, model));
  if (!cooldown || params.bypassCooldown !== true) return { cooldown };
  if (cooldown.temporary || params.expectedTemporaryCooldownId !== undefined) {
    // Only a verified retry on this backend may consume the exact temporary hit the user reviewed.
    if (!cooldown.temporaryId || params[QUOTA_SOURCE_BACKEND] !== backend ||
        params.expectedTemporaryCooldownId !== cooldown.temporaryId ||
        params.expectedCooldownHitAt !== cooldown.hitAt ||
        (params.expectedCooldownRunId ?? '') !== cooldown.lastRunId) return { cooldown };
    return { bypass: { temporaryId: cooldown.temporaryId } };
  }
  if (reading && reading.state !== 'known') return { cooldown };
  const explicit = params.expectedCooldownHitAt != null || params.expectedCooldownRunId != null;
  const hitAt = explicit ? Number(params.expectedCooldownHitAt) : cooldown.hitAt;
  const lastRunId = explicit ? String(params.expectedCooldownRunId || '').trim() : cooldown.lastRunId;
  const accountFp = reading?.state === 'known' ? reading.fp : guard.currentAccountFp(backend);
  if ((params.expectedCooldownAccountFp != null && params.expectedCooldownAccountFp !== accountFp)
      || !guard.canBypass(backend, hitAt, lastRunId, Date.now(), accountFp)) return { cooldown };
  const accountEpoch = backend === 'codex' ? orch.codexQuotaSync?.accountEpoch : undefined;
  return { bypass: { hitAt, lastRunId, accountFp, accountEpoch } };
}

export function validateRoute({ model, effort }) {
  if ((model !== undefined && (typeof model !== 'string' || !/^(?:[\w.][\w.\[\]-]{0,127})?$/.test(model))) ||
      (effort !== undefined && (typeof effort !== 'string' || !/^[\w-]{0,32}$/.test(effort)))) {
    throw Object.assign(new Error('请检查模型名称和推理强度。'), { code: 'invalid-params' });
  }
}

// Keep preparation synchronous between loading a session and reserving its resources.
export function prepareRun(orch, { params, settings, reviewModel, requestedSessionId, isResume, existingSession, sourceRun }) {
  if (isResume) {
    if (!existingSession) {
      const err = new Error(`Session "${requestedSessionId}" not found.`);
      err.code = 'session-not-found';
      throw err;
    }
    if (existingSession.status === 'archived') {
      const err = new Error(`Session "${existingSession.sessionId}" is archived (worktree cleaned) and cannot be resumed.`);
      err.code = 'session-archived';
      throw err;
    }
    if (orch.activeSessionRuns.has(existingSession.sessionId)) {
      const err = new Error(`Session "${existingSession.sessionId}" already has an active run (${orch.activeSessionRuns.get(existingSession.sessionId)}).`);
      err.code = 'session-busy';
      throw err;
    }
    if (params.worktree) {
      const err = new Error('Cannot pass worktree=true when resuming an existing session.');
      err.code = 'invalid-resume-worktree';
      throw err;
    }
  } else if (!params.cwd || !String(params.cwd).trim()) {
    const err = new Error('cwd is required when starting a new subagent session.');
    err.code = 'cwd-required';
    throw err;
  }

  let effectiveAllowWebSearch = params.allowWebSearch === true;
  if (isResume) {
    const frozenAllowWebSearch = Boolean(existingSession.startFingerprint?.allowWebSearch);
    if (typeof params.allowWebSearch === 'boolean' && params.allowWebSearch !== frozenAllowWebSearch) {
      throw Object.assign(new Error('Changing allowWebSearch on resume alters the toolset fingerprint and breaks prompt caching. Start a new session or use subagent_fork.'), {
        code: 'resume-web-search-mismatch'
      });
    }
    effectiveAllowWebSearch = frozenAllowWebSearch;
  }

  let backendFallback;
  let backend = isResume
    ? existingSession.backend
    : (params.backend || settings.global.defaultBackend || 'codex');

  if (!isResume && !params.backend && !params.model) {
    const probes = freshProbes(orch.probeCache);
    const cooling = key => {
      // A pause belongs to an account, so the one in use now has to be known first.
      orch.checkBackendAccount?.(key, { force: true, reason: 'admission' });
      return Boolean(orch.quotaGuard.getActive(key, Date.now(), quotaModel(key, settings.platforms[key]?.defaultModel)));
    };
    const limited = !params.bypassCooldown && cooling(backend);
    const choice = pickBackend({
      saved: backend, platforms: settings.platforms, requireKnownEnabled: true,
      availableBackends: orch.backends, isQuotaLimited: cooling,
      ...(params.worktree === true && { order: FALLBACK_BACKEND_ORDER.filter(key => key !== 'gemini-desktop') }),
      probes: limited ? { ...probes, [backend]: { available: false } } : probes
    });
    if (choice.fallback) {
      backend = choice.backend;
      backendFallback = { from: choice.from, to: backend,
        reason: choice.reason === 'default-backend-unavailable' && limited ? 'default-backend-cooldown' : choice.reason };
      orch.logger?.warn?.('backend_fallback', backendFallback);
    }
  }

  if (backend === 'direct-api') {
    throw Object.assign(new Error('Direct-API transport is not implemented.'), { code: 'backend-not-enabled' });
  }
  if (!BACKENDS.includes(backend) || !orch.backends[backend]) {
    const err = new Error(`Backend "${backend}" is not available.`);
    err.code = 'backend-unavailable';
    throw err;
  }
  if (settings.platforms?.[backend]?.enabled === false) {
    const err = new Error(`Backend "${backend}" is disabled in settings.`);
    err.code = 'backend-disabled';
    throw err;
  }
  const wantedModel = backend !== 'gemini-desktop' ? ''
    : (settings.global.allowCallerModelOverride !== false && params.model) || existingSession?.model || existingSession?.startFingerprint?.model
      || settings.platforms[backend].defaultModel;
  const { cooldown, bypass } = checkCooldown(orch, backend, params, wantedModel);
  if (cooldown) {
    orch.desktopNotifier?.notify({ status: 'backend-quota-cooldown', backend,
      hostKind: existingSession?.ownerKey || params.ownerKey || 'antigravity',
      sessionId: requestedSessionId || backend, title: existingSession?.title || params.title, role: existingSession?.role || params.role });
    orch.logger?.warn('quota_dispatch_blocked', { backend, resetLabel: cooldown.resetLabel, remainingMs: cooldown.remainingMs });
    const err = new Error(cooldown.model ? geminiLimitText(cooldown)
      : `${backend} 当前处于限额冷却中（预计 ${cooldown.resetLabel} 恢复${cooldown.estimated ? '，估算' : ''}）。请切换账号后点击「已切号 · 恢复并重试」，或改派其他后端。`
    );
    err.code = 'backend-quota-cooldown';
    err.retryAfterMs = cooldown.remainingMs;
    err.resetAtMs = cooldown.resetAtMs;
    err.resetLabel = cooldown.resetLabel;
    err.backend = backend;
    throw err;
  }
  if (isResume && orch.worktreeOpsInFlight.has(existingSession.sessionId)) {
    const err = new Error(`Session "${existingSession.sessionId}" has a worktree apply/cleanup operation in progress.`);
    err.code = 'worktree-op-in-progress';
    throw err;
  }
  if (isResume && existingSession.worktreePath) {
    assertWorktreeCwdBoundary(existingSession.worktreePath, existingSession.effectiveCwd);
  }

  if (isResume && ['claude', 'codex', 'agy'].includes(backend) && !existingSession.backendSessionId) {
    const err = new Error(`Session "${existingSession.sessionId}" has no recorded backend session ID and cannot be resumed.`);
    err.code = backend === 'agy' ? 'missing-conversation-id' : 'missing-backend-session-id';
    throw err;
  }

  const autoPath = hasBlindPath(existingSession || params[MEMORY_SOURCE], params.cwd, String(params.cwd ?? '').trim());
  resolveIsolation({ backend, session: existingSession, source: params[MEMORY_SOURCE], isolateMemory: params.isolateMemory, autoPath });
  let rawCwd;
  if (isResume) {
    rawCwd = existingSession.cwd;
  } else {
    const trimmedCwd = String(params.cwd ?? '').trim();
    if (!trimmedCwd || !isAbsolute(trimmedCwd)) {
      const err = new Error(`Working directory must be an absolute path: ${trimmedCwd || '(empty)'}`);
      err.code = 'invalid-cwd';
      throw err;
    }
    rawCwd = resolve(trimmedCwd);
  }
  if (!existsSync(rawCwd) || !statSync(rawCwd).isDirectory()) {
    const err = new Error(`Working directory does not exist or is not a directory: ${rawCwd}`);
    err.code = 'invalid-cwd';
    throw err;
  }

  let requested = params.permission || null;
  if (sourceRun && !requested) {
    requested = minPermission(sourceRun.permission, resolveEffectivePermission({ backend, settings }).effectivePermission);
    if (backend === 'codex' && requested === 'workspace-write') requested = 'read-only';
  }
  if (backendFallback && !requested) {
    const original = settings.platforms[backendFallback.from];
    const defaultLevel = settings.global.defaultPermission || 'workspace-exec';
    requested = minPermission(original?.defaultPermission || defaultLevel, original?.permissionCeiling,
      settings.platforms[backend].defaultPermission || defaultLevel);
    if (backend === 'codex' && requested === 'workspace-write') requested = 'read-only';
  }
  const permRes = resolveEffectivePermission({
    backend,
    requested,
    sessionSaved: isResume ? existingSession.permission : null,
    settings
  });

  const willUseWorktree = isResume ? Boolean(existingSession.worktreePath) : Boolean(params.worktree);

  if (isResume) {
    const trans = checkResumePermissionTransition({
      backend,
      previousPermission: existingSession.permission,
      nextPermission: permRes.effectivePermission
    });
    if (!trans.allowed) {
      const err = new Error(trans.message);
      err.code = trans.code;
      throw err;
    }
    // Security invariant: writable runs never inherit read-only web search unless caller explicitly
    // asked for allowWebSearch: true (which assertWebSearchPolicy below will strictly reject).
    if (effectiveAllowWebSearch && permRes.effectivePermission !== 'read-only' && params.allowWebSearch !== true) {
      effectiveAllowWebSearch = false;
    }
  }
  assertWebSearchPolicy(backend, permRes.effectivePermission, effectiveAllowWebSearch);

  let model;
  let effort;
  let overridden = null;
  const adaptable = backend === 'codex' || backend === 'claude';
  if (adaptable) validateRoute(params);
  const catalog = backend === 'codex' ? orch.backends?.[backend]?.getModels?.(settings) : undefined;
  if (isResume) {
    model = existingSession.startFingerprint?.model || existingSession.model;
    effort = existingSession.startFingerprint?.effort || existingSession.effort || '';
    if (adaptable) {
      model = existingSession.model ?? model;
      effort = existingSession.effort ?? effort;
      if (settings.global.allowCallerModelOverride !== false) {
        if (params.model !== undefined) model = params.model === 'default' ? settings.platforms[backend].defaultModel : params.model;
        effort = params.effort ?? effort;
      }
      effort = compatibleEffort(backend, model, effort, catalog);
    }
    // Gemini picks the model again for every message.
    if (backend === 'gemini-desktop') model = (settings.global.allowCallerModelOverride !== false && geminiModel(params.model)) || existingSession.model || model;
    if (backend === 'agy' && !isAgyConcreteModel(model) && existingSession.startFingerprint?.model !== 'default') {
      throw Object.assign(new Error('Antigravity CLI resume requires the observed model from the first turn.'), {
        code: 'missing-conversation-model'
      });
    }
  } else {
    const me = resolveModelAndEffort({
      backend,
      requestedModel: params.model || null,
      requestedEffort: params.effort ?? null, catalog,
      settings
    });
    model = me.model;
    effort = me.effort;
    overridden = backendFallback ? { ...me.overridden, backendFallback } : me.overridden;
  }

  if (params[REVIEW_FAMILY] && params[REVIEW_FAMILY] !== inferModelFamily(backend, model)) {
    throw Object.assign(new Error('跨家审查的模型家族已变化，请重新选择后端。'), { code: 'template-no-reviewer' });
  }
  if (reviewModel) {
    const family = inferModelFamily(backend, model);
    if (backend !== 'agy' || !isAgyConcreteModel(model) || model !== reviewModel.expectedModel ||
        !family || !reviewModel.sourceFamily || family === reviewModel.sourceFamily) {
      throw Object.assign(new Error('复核型号设置已变化，请重新确认。'), { code:'invalid-params' });
    }
  }

  return {
    backend, effectiveAllowWebSearch, bypass, ...(backendFallback && { backendFallback }),
    autoPath, rawCwd, permRes, willUseWorktree, model, effort, overridden
  };
}

export function prepareFork(orch, params, parentSessionId, parent) {
  if (!parent) {
    const err = new Error(`Parent session "${parentSessionId}" not found.`);
    err.code = 'session-not-found';
    throw err;
  }
  resolveIsolation({ session: parent, fork: true, paths: [params.cwd] });
  if (parent.status === 'archived') {
    const err = new Error(`Parent session "${parentSessionId}" is archived and cannot be forked.`);
    err.code = 'session-archived';
    throw err;
  }
  if (orch.activeSessionRuns.has(parentSessionId)) {
    const err = new Error(`Parent session "${parentSessionId}" is currently running; wait until it finishes before forking.`);
    err.code = 'session-busy';
    throw err;
  }
  if (!['claude', 'codex'].includes(parent.backend)) {
    const err = new Error(`Backend "${parent.backend}" does not support native session forking.`);
    err.code = parent.backend === 'agy' ? 'fork-unsupported' : 'unsupported-fork-backend';
    throw err;
  }
  const { cooldown, bypass } = checkCooldown(orch, parent.backend, params);
  if (cooldown) {
    orch.desktopNotifier?.notify({ status: 'backend-quota-cooldown', backend: parent.backend,
      hostKind: parent.ownerKey || params.ownerKey || 'antigravity',
      sessionId: parentSessionId, title: parent.title, role: parent.role });
    orch.logger?.warn('quota_fork_blocked', { backend: parent.backend, resetLabel: cooldown.resetLabel, remainingMs: cooldown.remainingMs });
    const err = new Error(
      `${parent.backend} 当前处于限额冷却中（预计 ${cooldown.resetLabel} 恢复${cooldown.estimated ? '，估算' : ''}）。请切换账号后解除冷却再创建分支。`
    );
    err.code = 'backend-quota-cooldown';
    err.retryAfterMs = cooldown.remainingMs;
    err.resetAtMs = cooldown.resetAtMs;
    err.resetLabel = cooldown.resetLabel;
    err.backend = parent.backend;
    throw err;
  }
  if (!parent.backendSessionId) {
    const err = new Error(`Parent session "${parentSessionId}" has no persisted backend session ID to fork from.`);
    err.code = 'missing-backend-session-id';
    throw err;
  }
  if (parent.worktreePath) {
    const err = new Error('Forking a worktree-isolated session into a new worktree is not enabled in Phase 1 (unsupported-fork-worktree).');
    err.code = 'unsupported-fork-worktree';
    throw err;
  }

  const settings = orch.settingsStore.get();
  if (settings.platforms?.[parent.backend]?.enabled === false) {
    const err = new Error(`Backend "${parent.backend}" is disabled in settings.`);
    err.code = 'backend-disabled';
    throw err;
  }
  return { settings, bypass };
}

export function verificationPlan(operation, params) {
  assertTemplateOperation(params, operation);
  const { verifyCommands } = params;
  const handoff = validateHandoffOperation({ ...params, operation });
  if (!handoff.ok) throw Object.assign(new Error(handoff.errorCode), { code: handoff.errorCode });
  const check = validateVerificationOperation({ operation, verifyCommands });
  const plan = check.ok ? normalizeVerifyCommands(verifyCommands) : check;
  if (!plan.ok) throw Object.assign(new Error(plan.errorCode), { code: plan.errorCode });
  return plan.configured ? plan : null;
}
