import { ACTIVE_BACKENDS } from '../shared/constants.mjs';
import { panelReads, panelWrites } from '../shared/panel-contract.mjs';
import { quotaSyncState } from '../shared/quota-display.mjs';
import { publicBackendHealth } from './orchestrator-queries.mjs';
import { activateRunningGemini } from './gemini-activate.mjs';
import { otherGeminiModel } from '../shared/gemini-models.mjs';
import { quotaResumeRequest } from '../shared/quota-resume.mjs';
import { isQuotaInterruptedRun } from './quota-retry.mjs';
import { handoffParams } from '../shared/handoff-params.mjs';
import { HANDOFF_LINEAGE, UI_INHERIT_SOURCE } from './request-identity.mjs';
import { redactText } from '../shared/redact.mjs';

const deny = () => { throw Object.assign(new Error('请刷新并重新选择当前宿主的任务。'), { code: 'host-scope-denied' }); };
const owns = (db, ownerKey, sessionId, runId) => db.call('ownsTargets',
  { ownerKey, sessionId, runIds: [runId], requireRunInSession: true });

async function scopedHealth(orch, ownerKey, backends, overview) {
  const result = {};
  const platforms = orch.settingsStore?.get()?.platforms;
  for (const [backend, entry] of Object.entries(orch.getBackendHealth() || {})) {
    const { account, ...safe } = publicBackendHealth(entry);
    if (safe.quota) delete safe.quota.accountFp8;
    if (overview && platforms?.[backend]?.enabled !== false) {
      const { model, resetAtMs, resetLabel } = entry;
      overview[backend] = { quota: safe.quota ?? null, syncState: quotaSyncState(entry),
        cooldown: entry.state === 'cooldown' ? { model, resetAtMs, resetLabel } : null };
    }
    const own = backends.includes(backend) && !(entry.state === 'cooldown' && !entry.lastRunId)
      && (!entry.lastRunId || await owns(orch.db, ownerKey, entry.lastSessionId, entry.lastRunId));
    if (own) result[backend] = safe;
  }
  return result;
}

export async function panelStatus(orch, ownerKey) {
  const quotaSwitches = {};
  for (const [id, item] of Object.entries(orch.quotaSwitch?.snapshot() || {})) {
    if (!await owns(orch.db, ownerKey, item.sessionId, id)) continue;
    const { state, sessionId, targetSessionId, targetRunId, error } = item;
    if (targetRunId && !await owns(orch.db, ownerKey, targetSessionId, targetRunId)) continue;
    quotaSwitches[id] = { state, sessionId, sourceRunId: id, targetSessionId, targetRunId,
      ...(error && { error: redactText(error) }) };
  }
  const backends = await orch.db.call('panelBackends', { ownerKey });
  const quotaOverview = {};
  const backendHealth = await scopedHealth(orch, ownerKey, backends, quotaOverview);
  return { hostKind: ownerKey, supportedMethods: [...panelReads, ...panelWrites], quotaSwitches,
    refreshableBackends: backends.filter(id => ACTIVE_BACKENDS.includes(id)),
    backendHealth, quotaOverview };
}

function receipt({ sessionId, runId, status, deduplicated }) {
  return { sessionId, runId, status, deduplicated: Boolean(deduplicated) };
}

async function continueTask(orch, { action, ownerKey, attribution }) {
  const { sessionId, runId, method, permission, idempotencyKey, originRunId } = action;
  const session = await orch.db.call('getSession', { sessionId });
  const run = await orch.db.call('getRun', { runId });
  if (!session || run?.sessionId !== sessionId) deny();
  let request;
  let fork = false;
  if (method === 'handoff.start') {
    const pkg = await orch.buildQuotaHandoffSummary({ sessionId, runId, mode: originRunId ? 'quota' : 'handoff' });
    const derived = Boolean(action.expectedSnapshotHash);
    request = handoffParams(session, { backend: action.backend, model: action.model, effort: action.effort,
      text: action.prompt, isolated: !derived && action.worktree }, session.cwd,
      pkg.continuation?.canStartWritable ? permission : 'read-only');
    if (action.cwd && action.cwd !== request.cwd) throw new Error('交接需要使用原工作目录，请保留原目录或新建任务。');
    if (action.verifyCommands) request.verifyCommands = action.verifyCommands;
    if (request.worktree && action.worktreeBase) request.worktreeBase = action.worktreeBase;
    if (action.allowWebSearch !== undefined) request.allowWebSearch = action.allowWebSearch;
    delete request.hostKind;
    delete request.conversationId;
    if (derived) Object.assign(request, { worktree: true, worktreeFromSessionId: sessionId,
      worktreeFromRunId: runId, expectedSnapshotHash: action.expectedSnapshotHash });
    else request[HANDOFF_LINEAGE] = runId;
    if (originRunId) Object.assign(request, { retryMode: 'handoff', quotaOriginRunId: originRunId,
      retryOfSessionId: sessionId, retryOfRunId: runId, handoffSourceRunId: runId });
    else if (derived) {
      // Derived launches have their own source validation. Adding a retry link would
      // turn this into a quota handoff. Inherit only from the already scoped session.
      request._inheritedOwner = { ownerKey, sourceSessionId: sessionId, conversationId: session.conversationId || '' };
    } else Object.assign(request, { [UI_INHERIT_SOURCE]: true, retryOfSessionId: sessionId });
  } else {
    if (!isQuotaInterruptedRun(run) || (session.latestRunId !== runId &&
        !await orch.db.call('getQuotaRetryReceipt', { sourceRunId: runId }))) deny();
    const other = method === 'quota.resumeOtherModel';
    // A successful resume changes the session model before a lost receipt is retried.
    const model = other && session.backend === 'gemini-desktop' ? otherGeminiModel(run.model || session.model) : '';
    if (other && !model) deny();
    const retry = quotaResumeRequest(session, run, { model, permission });
    request = retry.params;
    fork = retry.method === 'runs.fork';
    if (fork && !await orch.db.call('ownsTargets', { ownerKey, sessionId: request.sessionId, runIds: [] })) deny();
    if (request.replayOriginalPrompt && (run.hasImages || (run.turn === 1 && session.startFingerprint?.hasImages)))
      throw new Error('原任务包含图片，请携带附件重新派发。');
  }
  // Bind the one-time retry to the exact cooldown displayed at click time.
  if (action.hitAt && (method === 'quota.resume' || (originRunId && action.backend === session.backend))) {
    const hit = orch.quotaGuard.getActive(session.backend);
    if (hit?.hitAt === action.hitAt && hit.lastRunId && await owns(orch.db, ownerKey, hit.lastSessionId, hit.lastRunId)) {
      Object.assign(request, { bypassCooldown: true, expectedCooldownHitAt: hit.hitAt,
        expectedCooldownRunId: hit.lastRunId, expectedTemporaryCooldownId: hit.temporaryId });
    }
  }
  if (attribution?.verified) request._verifiedAttribution = attribution;
  Object.assign(request, { ownerKey, idempotencyKey, waitMs: 0, notifyOnComplete: false, noNativeWake: true });
  return receipt(await (fork ? orch.fork(request) : orch.run(request)));
}

function conflictDetails(result) {
  const clean = (text, limit) => typeof text === 'string' ? redactText(text).slice(0, limit) : '';
  const paths = list => Array.isArray(list)
    ? list.slice(0, 50).map(file => clean(file?.path ?? file, 512)).filter(Boolean) : [];
  const conflictFiles = paths(result.conflictFiles);
  return {
    conflictFiles: conflictFiles.length ? conflictFiles : paths(result.files),
    error: clean(result.error, 2048), abortError: clean(result.abortError, 2048)
  };
}

// Only scoped requests reach this handler. Never dispatch a client-supplied RPC name.
export async function panelAction(orch, scoped) {
  const { action, ownerKey } = scoped;
  const { method, sessionId, runId, backend } = action;
  switch (method) {
    case 'runs.steer': {
      const { itemId, expectedRevision, commandId, expectedRunId } = action;
      const { mode, status, runId, steered } = await orch.steer({
        sessionId, itemId, expectedRevision, commandId, expectedRunId, notifyParent: false
      });
      return { sessionId, mode, status, runId, steered };
    }
    case 'runs.queue.update': {
      const { itemId, expectedRevision, prompt } = action;
      await orch.updateQueuedFollowUp({ sessionId, itemId, expectedRevision, prompt });
      return { ok: true, sessionId };
    }
    case 'sessions.archive': {
      // Workbench archive can release an isolated slot or implicitly clean up a worktree.
      const session = await orch.db.call('getSession', { sessionId });
      if (!session || orch.activeSessionRuns.has(sessionId) || session.status === 'cancel_unconfirmed') deny();
      if (action.archived && session?.worktree && session.worktree.status !== 'cleaned')
        throw new Error('请先在改动页复核并清理独立工作区。');
      const { ok, status } = await orch.archiveSession({ sessionId, archived: action.archived });
      return { ok, sessionId, status };
    }
    case 'sessions.clearFinished': {
      const { conversationId, expectedDigest } = action;
      const { ok, clearedCount, clearedSessionIds } = await orch.clearFinishedSessions({ ownerKey, conversationId, expectedDigest });
      return { ok, clearedCount, clearedSessionIds };
    }
    case 'worktree.apply': {
      const { mode, expectedSnapshotHash, expectedTargetHead, expectedTargetRef, commitMessage, allowDirtyNonOverlapping } = action;
      const result = await orch.applyWorktree({
        sessionId, mode, expectedSnapshotHash, expectedTargetHead, expectedTargetRef, commitMessage, allowDirtyNonOverlapping
      }, { by: 'panel' });
      const { ok, outcome, abortAttempted, abortFailed, mergeHead } = result;
      const conflict = result.conflict === true || outcome === 'conflict';
      return { ok, sessionId, outcome, conflict, abortAttempted, abortFailed, mergeHead,
        ...(conflict && conflictDetails(result)) };
    }
    case 'worktree.cleanup':
    case 'worktree.cleanupMissing': {
      const { force, expectedSnapshotHash, expectedCleanupHash } = action;
      const { ok, cleaned } = await orch.cleanupWorktree(method === 'worktree.cleanupMissing'
        ? { sessionId, allowMissingOnly: true, force: false }
        : { sessionId, force, expectedSnapshotHash, expectedCleanupHash });
      return { ok, sessionId, cleaned };
    }
    case 'quota.awaitSwitch':
    case 'quota.cancelAwaitSwitch': {
      const queue = orch.quotaSwitch;
      if (!queue) throw new Error('当前守护进程未启用额度同步。');
      if (method === 'quota.awaitSwitch') return queue.wait({ sessionId, runId, permission: action.permission });
      const item = queue.intents.get(runId) || queue.opening.get(runId);
      if (item?.sessionId === sessionId) queue.cancel(runId);
      return { ok: true };
    }
    case 'attention.activateTarget': {
      const session = await orch.db.call('getSession', { sessionId });
      if (session?.backend !== 'gemini-desktop' || session.status !== 'running' || session.latestStatusPhase !== 'waiting_approval') deny();
      return activateRunningGemini();
    }
    case 'backend.refreshQuota': {
      if (!(await orch.db.call('panelBackends', {ownerKey})).includes(backend)) deny();
      const { ok, code, error, skipped, deferred, throttled } = await orch.refreshBackendQuota({ backend, force: true });
      return { ok, code, ...((skipped || deferred || throttled) && { skipped: true }), ...(error && { error: '刷新额度失败，请稍后重试。' }) };
    }
    case 'backend.scheduleQuotaReminder':
    case 'backend.cancelQuotaReminder': {
      const backends = await orch.db.call('panelBackends', { ownerKey });
      if ((await scopedHealth(orch, ownerKey, backends))[backend]?.state !== 'cooldown') deny();
      const { ok, code } = method === 'backend.scheduleQuotaReminder'
        ? orch.scheduleQuotaReminder(backend) : orch.cancelQuotaReminder(backend);
      return { ok, code };
    }
    case 'handoff.start':
    case 'quota.resume':
    case 'quota.resumeOtherModel':
      return continueTask(orch, scoped);
    default: throw new Error('不支持此面板操作。');
  }
}
