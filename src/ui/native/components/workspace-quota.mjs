import { handoffParams } from './handoff-params.mjs';
import { BACKEND_LABEL } from '../shared.mjs';
import { sendWithReceipt } from '../../shared/receipt.mjs';

export function isAccountResumeError(error) {
  return /session-not-found|thread-not-found|missing-thread-id|no conversation found|auth[-_]required|codex-turn-failed/i
    .test([error?.code, error?.errorCode, error?.message, error?.errorMessage, error?.status].join(' '));
}

export function getQuotaState({
  view, runs, supportsClearCooldown, sessionBackendHealth, isSessionQuotaFailed,
  sessions = [], supportsHandoffSummary, failedResume
}) {
  const { session, latestRun, isRunning, isReadOnlyNative } = view;
  const isQuotaCooldown = Boolean(
    !isReadOnlyNative
    && !isRunning
    && (sessionBackendHealth?.state === 'cooldown' || isSessionQuotaFailed)
  );
  const quotaResetLabel = sessionBackendHealth?.resetLabel || '';
  const nativeSid = session?.backendSessionId || '';
  const sessionFp = session?.startFingerprint || {};
  const wasBlockedBeforeStart = latestRun?.errorCode === 'backend-quota-cooldown';
  const isEphemeralSession = Boolean(sessionFp.ephemeral);
  const legacyClaudeTurn1Unestablished = Boolean(
    session?.backend === 'claude'
    && !sessionFp.backendIdDeferred
    && runs.length <= 1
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
  const isQuotaPausedRow = s => s.status === 'paused_quota' || s.latestRunStatus === 'paused_quota'
    || ((s.status === 'failed' || s.latestRunStatus === 'failed')
      && ['quota-exceeded', 'backend-quota-cooldown'].includes(s.latestErrorCode || s.errorCode));
  const sessionStatus = session?.latestRunStatus || session?.status || '';
  const isCompletedHistory = Boolean(
    !isSessionQuotaFailed
    && !isRunning
    && (sessionStatus === 'completed' || sessionStatus === 'idle' || sessionStatus === 'archived')
  );
  const otherPausedCount = isQuotaCooldown ? sessions.filter(s =>
    s.backend === session?.backend && s.sessionId !== view.selectedId && !s.archived && s.status !== 'archived'
    && isQuotaPausedRow(s)).length : 0;
  return {
    otherPausedCount, supportsHandoffSummary, failedResume,
    supportsClearCooldown, sessionBackendHealth, isSessionQuotaFailed, isQuotaCooldown, isCompletedHistory, quotaResetLabel,
    nativeSid, sessionFp, wasBlockedBeforeStart, canResumeAfterQuota
  };
}

// Bind the same render snapshot as the cooldown banner, keeping the receipt ledger shared with manual sends.
export function useQuotaRecovery(R, {
  latestRunId, setQuotaResume, openHandoff,
  store, adapter, receipts, view, quota, scroll, resumeCwd, selectedIdRef, effectiveWakeParent,
  setSending, setActionError, failAction, setWsNotice, pendingPermBySession, clearPendingPermission,
  selectSession, loadDetailSafe
}) {
  const { selectedId, session, latestRun, sending, composerDisabledReason } = view;
  const {
    supportsClearCooldown, sessionBackendHealth, isSessionQuotaFailed, wasBlockedBeforeStart,
    canResumeAfterQuota
  } = quota;
  const { stickRef, setStickToBottom, setUnseenCount } = scroll;

  const [draft, setDraft] = R.useState(null);
  const busy = R.useRef(false);
  const retryLockKey = quota.failedResume?.sourceRunId || latestRun?.runId || latestRunId || selectedId || '';
  const quotaRetryBusy = Boolean(retryLockKey && typeof store.isQuotaRetryBusy === 'function' && store.isQuotaRetryBusy(retryLockKey));
  const eligible = !adapter?.embedded && !adapter?.readOnly && quota.isQuotaCooldown
    && isSessionQuotaFailed && canResumeAfterQuota && quota.supportsHandoffSummary
    && Boolean(latestRunId && latestRunId === latestRun?.runId);
  const activeDraft = eligible && draft?.sessionId === selectedId && draft.runId === latestRunId ? draft : null;
  R.useEffect(() => { setDraft(null); }, [selectedId, latestRunId, eligible]);

  async function resumeAfterQuota(action = 'resume') {
    const clearOnly = action === 'clear';
    const preview = action === 'preview';
    const submit = action === 'submit';
    const targetSessionId = selectedId;
    if (!session || !targetSessionId || sending || busy.current || view.isRunning || adapter?.embedded || adapter?.readOnly
        || selectedIdRef.current !== targetSessionId || (!clearOnly && composerDisabledReason)) return;
    if ((preview || submit) && !eligible) return;
    if (submit && !activeDraft?.text.trim()) return;
    if (!clearOnly && !isSessionQuotaFailed) return;
    const needsLock = !clearOnly && !preview && Boolean(retryLockKey) && typeof store.beginQuotaRetry === 'function';
    if (needsLock && store.isQuotaRetryBusy?.(retryLockKey)) return;
    // Freeze the exact cooldown snapshot visible at click time BEFORE any async prompt lookup.
    // Only send bypassCooldown when a cooldown was actually visible at click time; if the backend
    // was already 'ok', omit bypassCooldown so any brand-new cooldown arriving mid-click is respected.
    const clickedInCooldown = sessionBackendHealth?.state === 'cooldown';
    const clickedCooldownHitAt = clickedInCooldown ? Number(sessionBackendHealth?.hitAt || 0) : 0;
    const clickedCooldownRunId = clickedInCooldown ? String(sessionBackendHealth?.lastRunId || '') : '';
    const bypassSnapshotFields = clickedInCooldown
      ? {
          bypassCooldown: true,
          ...(sessionBackendHealth.temporary ? { expectedTemporaryCooldownId: sessionBackendHealth.temporaryId } : {}),
          ...(clickedCooldownHitAt > 0 ? { expectedCooldownHitAt: clickedCooldownHitAt } : {}),
          ...(clickedCooldownRunId ? { expectedCooldownRunId: clickedCooldownRunId } : {})
        }
      : {};
    if (preview && openHandoff) {
      return openHandoff(latestRun, 'quota', bypassSnapshotFields);
    }
    if (needsLock && !store.beginQuotaRetry(retryLockKey)) return;
    busy.current = true;
    setSending(true);
    setActionError(null);
    try {
      if (preview) {
        const summary = await store.loadHandoffSummary(targetSessionId);
        if (selectedIdRef.current !== targetSessionId) return;
        if (typeof summary?.summaryPrompt !== 'string' || (summary.sessionId && summary.sessionId !== targetSessionId)
            || (summary.backend && summary.backend !== session.backend)) {
          throw new Error('交接草稿与当前会话不匹配，请刷新后重试。');
        }
        const previousPath = session.worktreePath || session.worktree?.worktree_path
          || session.startFingerprint?.worktreePath || summary.worktreePath;
        const isolated = Boolean(summary.hasWorktree || previousPath || session.worktree);
        setDraft({
          sessionId: targetSessionId, runId: latestRunId, text: summary.summaryPrompt,
          warnings: Array.isArray(summary.warnings) ? summary.warnings : [],
          isolated, previousPath, bypassSnapshotFields
        });
        return;
      }
      if (clearOnly) {
        if (supportsClearCooldown && typeof store.clearBackendCooldown === 'function') {
          await store.clearBackendCooldown(session.backend);
        }
        setWsNotice(`${BACKEND_LABEL[session.backend] || session.backend} 限额冷却已解除。`);
        return;
      }
      const savedPerm = latestRun?.permission || session?.permission || '';
      const pendingPerm = pendingPermBySession[targetSessionId] || '';
      const passPermission = pendingPerm && pendingPerm !== savedPerm ? pendingPerm : '';
      const fp = session.startFingerprint || {};
      const needsOriginalPrompt = !canResumeAfterQuota || wasBlockedBeforeStart;
      const runHadImages = Boolean(
        latestRun?.hasImages
        || (!canResumeAfterQuota && !fp.forkedFrom && fp.hasImages)
      );

      const loadIntactOriginalPrompt = async () => {
        if (runHadImages) {
          throw new Error('本轮原任务包含图片附件，无法自动完整重建。已保留草稿和冷却，请从原宿主携带附件重新派发。');
        }
        if (!latestRun?.runId || typeof store.loadRunPrompt !== 'function') {
          throw new Error('无法读取原始完整任务，已停止自动重派并保留草稿。');
        }
        let pRes;
        try {
          pRes = await store.loadRunPrompt(latestRun.runId);
        } catch {
          throw new Error('读取原始任务失败，已停止自动重派并保留草稿。');
        }
        if (pRes?.legacy) {
          throw new Error('历史记录仅存任务摘要，已停止自动重派并保留草稿，请从原宿主重新派发完整任务。');
        }
        if (pRes?.truncated) {
          throw new Error('原始任务已被截断，已停止自动重派并保留草稿，请从原宿主重新派发完整任务。');
        }
        if (pRes?.requiresOriginal) {
          throw new Error('原任务包含已脱敏的敏感内容，已停止自动重派，请使用跨号摘要续跑或从原宿主重新派发');
        }
        const full = String(pRes?.prompt || '').trim();
        if (!full) {
          throw new Error('原始任务内容为空，已停止自动重派。');
        }
        return full;
      };

      let rpcMethod = 'runs.start';
      let startParams;
      let isReceipt;
      if (submit) {
        startParams = handoffParams(session, activeDraft, resumeCwd, passPermission || savedPerm);
        startParams.retryMode = 'handoff';
        startParams.quotaOriginRunId = quota.failedResume?.sourceRunId || latestRun?.runId || latestRunId;
        isReceipt = res => Boolean((res?.deduplicated && res?.sessionId) || (res?.runId && res.sessionId && res.sessionId !== targetSessionId));
      } else if (canResumeAfterQuota) {
        const resumePrompt = needsOriginalPrompt ? await loadIntactOriginalPrompt() : '继续';
        startParams = {
          sessionId: targetSessionId,
          prompt: resumePrompt,
          ...(passPermission ? { permission: passPermission } : {})
        };
        isReceipt = res => Boolean((res?.deduplicated && res?.sessionId) || (res?.runId && res.sessionId === targetSessionId));
      } else if (fp.forkedFrom) {
        // Fork Turn-1 failed before backend created the forked session: replay via runs.fork so parent context is preserved.
        const originalPrompt = await loadIntactOriginalPrompt();
        rpcMethod = 'runs.fork';
        startParams = {
          sessionId: fp.forkedFrom,
          prompt: originalPrompt,
          permission: passPermission || savedPerm || fp.permission || undefined,
          role: session.role || undefined,
          title: session.title || undefined,
          allowWebSearch: Boolean(fp.allowWebSearch)
        };
        isReceipt = res => Boolean((res?.deduplicated && res?.sessionId) || (res?.runId && res?.sessionId));
      } else {
        // Turn-1 hit quota (or was blocked pre-start) before backend established a live session:
        // re-dispatch cleanly as a fresh session preserving original host ownership, prompt, and execution config.
        const originalPrompt = await loadIntactOriginalPrompt();
        const hasWorktreeConfig = Boolean(session.worktreePath || fp.worktreePath);
        const ownerHostKind = ['workbench', 'antigravity', 'claude', 'codex'].includes(session.hostKind)
          ? session.hostKind
          : (session.conversationId ? 'antigravity' : undefined);
        const includeUntracked = Array.isArray(fp.includeUntracked) && fp.includeUntracked.length > 0
          ? fp.includeUntracked
          : undefined;
        startParams = {
          backend: session.backend,
          cwd: session.cwd || resumeCwd,
          prompt: originalPrompt,
          permission: passPermission || savedPerm || fp.permission || undefined,
          model: session.model || fp.model || undefined,
          effort: session.effort || fp.effort || undefined,
          title: session.title || undefined,
          role: session.role || undefined,
          systemPrompt: fp.systemPrompt || undefined,
          mcpProfile: fp.mcpProfile || undefined,
          cacheTtl: fp.cacheTtl || undefined,
          worktree: hasWorktreeConfig || undefined,
          worktreeBase: hasWorktreeConfig && fp.worktreeBase ? fp.worktreeBase : undefined,
          includeUntracked,
          ephemeral: fp.ephemeral ? true : undefined,
          oneShot: fp.oneShot ? true : undefined,
          allowWebSearch: Boolean(fp.allowWebSearch),
          hostKind: ownerHostKind,
          conversationId: ownerHostKind === 'antigravity' ? (session.conversationId || undefined) : undefined
        };
        isReceipt = res => Boolean((res?.deduplicated && res?.sessionId) || (res?.runId && res?.sessionId));
      }

      startParams.notifyOnComplete = effectiveWakeParent;
      startParams.retryOfRunId = quota.failedResume?.sourceRunId || latestRun.runId;
      if (submit || !canResumeAfterQuota) startParams.retryOfSessionId = targetSessionId;

      // Bind receipt digest to stable task params + retryOfRunId; attach transient cooldown bypass snapshot
      // only at transport time so a lost-receipt retry after cooldown clears reuses the exact idempotencyKey.
      const accepted = await sendWithReceipt(
        receipts,
        rpcMethod,
        startParams,
        ({ idempotencyKey }) => store.request(rpcMethod, {
          ...startParams,
          ...(submit ? activeDraft.bypassSnapshotFields : bypassSnapshotFields),
          idempotencyKey
        }),
        isReceipt
      );
      if (!isReceipt(accepted)) throw new Error('守护进程未确认恢复续跑');
      if (passPermission) clearPendingPermission(targetSessionId);
      const nextSessionId = accepted.sessionId || targetSessionId;
      if (accepted.deduplicated === true) {
        setDraft(null);
        if (nextSessionId !== targetSessionId && selectedIdRef.current === targetSessionId) {
          selectSession(nextSessionId);
        }
        setWsNotice('已定位到先前恢复的任务');
        if (selectedIdRef.current === nextSessionId) {
          stickRef.current = true;
          setStickToBottom(true);
          setUnseenCount(0);
        }
        await loadDetailSafe(nextSessionId);
        void store.refreshSessions().catch(() => {});
        void store.loadStatus?.().catch(() => {});
        return;
      }
      if (eligible && !submit) {
        // runs.start acknowledges dispatch before the account can reject the thread.
        setQuotaResume({ sessionId: targetSessionId, runId: accepted.runId, sourceRunId: latestRun.runId });
      }
      setDraft(null);
      if ((submit || !canResumeAfterQuota) && nextSessionId !== targetSessionId && selectedIdRef.current === targetSessionId) {
        selectSession(nextSessionId);
      }
      if (selectedIdRef.current === nextSessionId) {
        stickRef.current = true;
        setStickToBottom(true);
        setUnseenCount(0);
      }
      await loadDetailSafe(nextSessionId);
      void store.refreshSessions().catch(() => {});
      void store.loadStatus?.().catch(() => {});
    } catch (err) {
      if (selectedIdRef.current === targetSessionId) {
        const error = failAction(err, preview ? '加载交接草稿失败' : '恢复续跑失败');
        if (eligible && action === 'resume' && isAccountResumeError(err)) {
          error.message += ' 当前账号可能无法访问原会话，请使用「跨号摘要续跑」审阅草稿后继续。';
        }
        if (submit && quota.failedResume && effectiveWakeParent && err?.code === 'invalid-retry-source') {
          error.message += ' 原会话已有新的失败轮次。请关闭「唤醒主对话」后重新确认交接草稿。';
        }
        setActionError(error);
      }
    } finally {
      if (needsLock) store.endQuotaRetry?.(retryLockKey);
      busy.current = false;
      setSending(false);
    }
  }

  const handoff = eligible ? {
    draft: activeDraft,
    permission: pendingPermBySession[selectedId] || latestRun?.permission || session.permission || session.startFingerprint?.permission,
    open: () => resumeAfterQuota('preview'),
    edit: text => setDraft(prev => prev && { ...prev, text }),
    cancel: () => setDraft(null),
    submit: () => resumeAfterQuota('submit')
  } : null;
  return { resumeAfterQuota, handoff, quotaRetryBusy };
}
