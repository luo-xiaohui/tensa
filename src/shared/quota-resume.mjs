import { t } from '../i18n/ui.mjs';
import { canAllowWebSearch, handoffParams } from './handoff-params.mjs';

/** Gemini usually refuses a limited model before the message is sent. The only tool on record is then the dispatch itself. */
export const geminiNotBegun = run => !run?.finalText && !run?.outputBytes && (run?.toolCount || 0) <= 1;

export function quotaResumeMode(session, latestRun, runCount = session?.turnCount) {
  const nativeSid = session?.backendSessionId || '';
  const sessionFp = session?.startFingerprint || {};
  // "Go on" would lose the instruction of a turn that never reached Gemini.
  const wasBlockedBeforeStart = latestRun?.errorCode === 'backend-quota-cooldown' || Boolean(session?.backend === 'gemini-desktop'
    && latestRun?.errorCode === 'quota-exceeded' && geminiNotBegun(latestRun));
  const isEphemeralSession = Boolean(sessionFp.ephemeral);
  const legacyClaudeTurn1Unestablished = Boolean(
    session?.backend === 'claude'
    && !sessionFp.backendIdDeferred
    && runCount <= 1
    && (
      wasBlockedBeforeStart
      || (
        !(Number(latestRun?.usage?.inputTokens || 0) > 0)
        && !(Number(latestRun?.usage?.outputTokens || 0) > 0)
        && !(Number(latestRun?.usage?.cacheReadTokens || 0) > 0)
        && !(Number(latestRun?.toolCount || 0) > 0)
      )
    )
  );
  const canResumeAfterQuota = Boolean(
    !isEphemeralSession
    && (!['claude', 'codex', 'agy', 'gemini-desktop'].includes(session?.backend) || nativeSid)
    && !legacyClaudeTurn1Unestablished
  );
  return { nativeSid, sessionFp, wasBlockedBeforeStart, canResumeAfterQuota };
}

export function intactQuotaPrompt(pRes) {
  if (pRes?.legacy) {
    throw new Error(t('历史记录仅存任务摘要，已停止自动重派并保留草稿，请从原宿主重新派发完整任务。'));
  }
  if (pRes?.truncated) {
    throw new Error(t('原始任务已被截断，已停止自动重派并保留草稿，请从原宿主重新派发完整任务。'));
  }
  if (pRes?.requiresOriginal) {
    throw new Error(t('原任务包含已脱敏的敏感内容，已停止自动重派，请使用带摘要另开或从原宿主重新派发'));
  }
  const full = String(pRes?.prompt || '').trim();
  if (!full) {
    throw new Error(t('原始任务内容为空，已停止自动重派。'));
  }
  return full;
}

// Without a caller-supplied original, resolveQuotaRetry reads it from the verified source.
export function quotaResumeRequest(session, run, {
  canResumeAfterQuota = quotaResumeMode(session, run).canResumeAfterQuota,
  resumeCwd = session.effectiveCwd || session.cwd, originalPrompt, permission, notifyOnComplete, model = ''
} = {}) {
  const fp = session.startFingerprint || {};
  const saved = run.permission || session.permission;
  const override = permission && permission !== saved ? permission : '';
  const replay = !canResumeAfterQuota || quotaResumeMode(session, run).wasBlockedBeforeStart;
  const prompt = replay ? originalPrompt : '继续';
  let method = 'runs.start';
  let params;
  if (canResumeAfterQuota) {
    params = { sessionId: session.sessionId, prompt, ...(override && { permission: override }), ...(model && { model }) };
  } else if (fp.forkedFrom) {
    // The child thread was never established. Fork the original parent again.
    method = 'runs.fork';
    params = {
      sessionId: fp.forkedFrom, prompt, permission: override || saved || fp.permission || undefined,
      role: session.role || undefined, title: session.title || undefined, allowWebSearch: Boolean(fp.allowWebSearch) && canAllowWebSearch(session.backend, override || saved || fp.permission)
    };
  } else {
    const isolated = Boolean(session.worktreePath || fp.worktreePath);
    params = {
      ...handoffParams(session, { text: prompt, isolated, ...(model && { model }) }, resumeCwd, override || saved),
      ephemeral: fp.ephemeral ? true : undefined,
      oneShot: fp.oneShot ? true : undefined
    };
  }
  if (params.hostKind !== 'antigravity') delete params.conversationId;
  if (replay) params.replayOriginalPrompt = true;
  params.notifyOnComplete = notifyOnComplete;
  params.retryOfRunId = run.runId;
  if (!canResumeAfterQuota) params.retryOfSessionId = session.sessionId;
  return { method, params };
}

/** Goes on in a new conversation, from a summary the user or the service has checked. */
export function quotaHandoffRequest(session, run, {
  text, isolated = false, previousPath, resumeCwd = session.effectiveCwd || session.cwd, permission, notifyOnComplete, originRunId = run.runId
}) {
  const params = {
    ...handoffParams(session, { text, isolated, previousPath }, resumeCwd, permission || run.permission || session.permission),
    retryMode: 'handoff', quotaOriginRunId: originRunId, retryOfRunId: originRunId, retryOfSessionId: session.sessionId, notifyOnComplete
  };
  if (params.hostKind !== 'antigravity') delete params.conversationId;
  return { method: 'runs.start', params };
}
