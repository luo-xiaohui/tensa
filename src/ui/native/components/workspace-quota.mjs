import { msg } from '../../../i18n/core.mjs';
import { legacyResetLabel } from '../../../i18n/legacy.mjs';
import { t } from '../../../i18n/ui.mjs';
import { intactQuotaPrompt, quotaHandoffRequest, quotaResumeMode, quotaResumeRequest } from '../../../shared/quota-resume.mjs';
import { QUOTA_PAUSE_CODES } from '../../../shared/status-phase.mjs';
import { failureEvidence } from '../../../shared/failure-guide.mjs';
import { otherGeminiModel } from '../../../shared/gemini-models.mjs';
import { BACKEND_LABEL } from '../shared.mjs';
import { sendWithReceipt } from '../../shared/receipt.mjs';

export function canCleanRetry({ session, runs, latestRun, latestEvents, nativeSid, isSessionQuotaFailed, isCancelUnconfirmed }) {
  if (isSessionQuotaFailed || isCancelUnconfirmed || session?.turnCount !== 1 || runs.length !== 1
      || latestRun?.turn !== 1 || latestRun.status !== 'failed' || nativeSid || session.backendSessionId
      || latestRun.finalText || latestRun.outputBytes > 0 || latestRun.toolCount > 0
      || ['quota-exceeded', 'model-quota-exceeded', 'backend-quota-cooldown', 'rate-limit'].includes(latestRun.errorCode)) return false;
  const evidence = failureEvidence(latestEvents);
  return evidence?.sent === 'not-sent' && !(evidence.textWritten && !evidence.rollbackVerified);
}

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
  const quotaResetLabel = sessionBackendHealth?.resetLabel ? legacyResetLabel(sessionBackendHealth.resetLabel, t) : '';
  const { nativeSid, sessionFp, wasBlockedBeforeStart, canResumeAfterQuota } = quotaResumeMode(session, latestRun, runs.length);
  const isQuotaPausedRow = s => s.status === 'paused_quota' || s.latestRunStatus === 'paused_quota'
    || ((s.status === 'failed' || s.latestRunStatus === 'failed')
      && QUOTA_PAUSE_CODES.includes(s.latestErrorCode || s.errorCode));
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
  latestRunId, setQuotaResume, setQuotaWakeRunId, openHandoff,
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
  const eligible = !adapter?.readOnly && quota.isQuotaCooldown
    && isSessionQuotaFailed && canResumeAfterQuota && quota.supportsHandoffSummary
    && Boolean(latestRunId && latestRunId === latestRun?.runId);
  const activeDraft = eligible && draft?.sessionId === selectedId && draft.runId === latestRunId ? draft : null;
  R.useEffect(() => { setDraft(null); }, [selectedId, latestRunId, eligible]);

  async function resumeAfterQuota(action = 'resume') {
    const clearOnly = action === 'clear';
    const switchAction = action === 'switch' || action === 'cancelSwitch';
    const preview = action === 'preview';
    const submit = action === 'submit';
    const targetSessionId = selectedId;
    if (!session || !targetSessionId || sending || busy.current || view.isRunning || adapter?.readOnly
        || selectedIdRef.current !== targetSessionId || (!clearOnly && action !== 'cancelSwitch' && composerDisabledReason)) return;
    if ((preview || submit) && !eligible) return;
    if (submit && !activeDraft?.text.trim()) return;
    if (!clearOnly && !isSessionQuotaFailed) return;
    const needsLock = !clearOnly && !preview && Boolean(retryLockKey) && typeof store.beginQuotaRetry === 'function';
    if (needsLock && store.isQuotaRetryBusy?.(retryLockKey)) return;
    // Freeze the exact cooldown snapshot visible at click time BEFORE any async prompt lookup.
    // Only send bypassCooldown when a cooldown was actually visible at click time; if the backend
    // was already 'ok', omit bypassCooldown so any brand-new cooldown arriving mid-click is respected.
    // The other model has a quota of its own, so its start bypasses nothing.
    const otherModel = action === 'model' ? otherGeminiModel(session.model) : '';
    const clickedInCooldown = !otherModel && sessionBackendHealth?.state === 'cooldown';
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
        const summary = store.hostScoped
          ? await store.loadHandoffSummary(targetSessionId, 'quota', latestRunId)
          : await store.loadHandoffSummary(targetSessionId);
        if (selectedIdRef.current !== targetSessionId) return;
        if (typeof summary?.summaryPrompt !== 'string' || (summary.sessionId && summary.sessionId !== targetSessionId)
            || (summary.backend && summary.backend !== session.backend)) {
          throw new Error(t('交接草稿与当前会话不匹配，请刷新后重试。'));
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
        setWsNotice(t`${BACKEND_LABEL[session.backend] || session.backend} 限额冷却已解除。`);
        return;
      }
      const savedPerm = latestRun?.permission || session?.permission || '';
      const pendingPerm = pendingPermBySession[targetSessionId] || '';
      const passPermission = pendingPerm && pendingPerm !== savedPerm ? pendingPerm : '';
      if (switchAction) {
        const method = action === 'switch' ? 'quota.awaitSwitch' : 'quota.cancelAwaitSwitch';
        await store.request(method, {
          runId: latestRun.runId, sessionId: targetSessionId,
          ...(action === 'switch' && { permission: passPermission, notifyOnComplete: effectiveWakeParent })
        });
        await store.loadStatus?.().catch(() => {});
        return;
      }
      const fp = session.startFingerprint || {};
      const needsOriginalPrompt = !canResumeAfterQuota || wasBlockedBeforeStart;
      const runHadImages = Boolean(
        latestRun?.hasImages
        || (!canResumeAfterQuota && !fp.forkedFrom && fp.hasImages)
      );

      const loadIntactOriginalPrompt = async () => {
        if (runHadImages) {
          throw new Error(t('本轮原任务包含图片附件，无法自动完整重建。已保留草稿和冷却，请从原宿主携带附件重新派发。'));
        }
        if (!latestRun?.runId || typeof store.loadRunPrompt !== 'function') {
          throw new Error(t('无法读取原始完整任务，已停止自动重派并保留草稿。'));
        }
        let pRes;
        try {
          pRes = await store.loadRunPrompt(latestRun.runId);
        } catch {
          throw new Error(t('读取原始任务失败，已停止自动重派并保留草稿。'));
        }
        const full = intactQuotaPrompt(pRes);
        return pRes.composition?.prompt ?? full;
      };

      let rpcMethod = 'runs.start';
      let startParams;
      let isReceipt;
      if (submit) {
        ({ params: startParams } = quotaHandoffRequest(session, latestRun, {
          ...activeDraft, resumeCwd, permission: passPermission || savedPerm, notifyOnComplete: effectiveWakeParent,
          originRunId: quota.failedResume?.sourceRunId || latestRun?.runId || latestRunId
        }));
        if (store.hostScoped) startParams.handoffSourceRunId = latestRunId;
        isReceipt = res => Boolean((res?.deduplicated && res?.sessionId) || (res?.runId && res.sessionId && res.sessionId !== targetSessionId));
      } else if (store.hostScoped) {
        rpcMethod = otherModel ? 'quota.resumeOtherModel' : 'quota.resume';
        startParams = { sessionId: targetSessionId, runId: latestRun.runId, permission: passPermission || undefined };
        isReceipt = res => Boolean(res?.runId && res.sessionId);
      } else {
        ({ method: rpcMethod, params: startParams } = quotaResumeRequest(session, latestRun, {
          canResumeAfterQuota, resumeCwd, permission: passPermission, model: otherModel, notifyOnComplete: effectiveWakeParent,
          originalPrompt: needsOriginalPrompt ? await loadIntactOriginalPrompt() : undefined
        }));
        isReceipt = res => Boolean((res?.deduplicated && res.sessionId)
          || (res?.runId && res.sessionId && (!canResumeAfterQuota || res.sessionId === targetSessionId)));
      }

      // Bind receipt digest to stable task params + retryOfRunId; attach transient cooldown bypass snapshot
      // only at transport time so a lost-receipt retry after cooldown clears reuses the exact idempotencyKey.
      const accepted = await sendWithReceipt(
        receipts,
        rpcMethod,
        startParams,
        ({ idempotencyKey }) => store.request(rpcMethod, {
          ...startParams,
          ...(submit ? activeDraft.bypassSnapshotFields : store.hostScoped
            ? { hitAt: clickedCooldownHitAt || undefined } : bypassSnapshotFields),
          idempotencyKey
        }),
        isReceipt
      );
      if (!isReceipt(accepted)) throw new Error(t('守护进程未确认恢复续跑'));
      if (passPermission) clearPendingPermission(targetSessionId);
      const nextSessionId = accepted.sessionId || targetSessionId;
      if (accepted.deduplicated === true) {
        setDraft(null);
        if (nextSessionId !== targetSessionId && selectedIdRef.current === targetSessionId) {
          selectSession(nextSessionId);
        }
        setWsNotice(t('已定位到先前恢复的任务'));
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
      if (effectiveWakeParent && accepted.wakeArmed) setQuotaWakeRunId(accepted.runId);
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
        const error = failAction(err, preview ? msg('加载交接草稿失败') : switchAction ? msg('操作失败，请再试一次') : msg('恢复续跑失败'));
        if (switchAction) void store.loadStatus?.().catch(() => {});
        if (eligible && action === 'resume' && isAccountResumeError(err)) {
          error.accountMismatch = true;
        }
        if (submit && quota.failedResume && effectiveWakeParent && err?.code === 'invalid-retry-source') {
          error.newerFailure = true;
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
