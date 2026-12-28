import { terminateAndVerifyGroup } from '../shared/verification-process.mjs';
import { LIMITS } from '../shared/constants.mjs';
import { kernelProcessInfo, readProcessStartTime } from '../shared/peer-auth.mjs';
import { isProcessGroupAlive, terminateProcessGroup } from '../shared/process-group.mjs';
import { canonicalizeCwdIdentity } from './orchestrator-worktree.mjs';

export const localVerification = meta => meta?.executionPhase === 'verifying';
const desktopRecovery = meta => !localVerification(meta) && meta.backend === 'gemini-desktop';

export function maxGlobalConcurrent(settings) {
  return Math.max(1, Number(settings.global.maxConcurrent) || LIMITS.DEFAULT_CONCURRENCY);
}

function orphanIdentity(row, legacyStart = '') {
  const { pid, proc_start_time: recorded } = row;
  const pgid = row.pgid || pid;
  if (!pid && !pgid) return 'confirmed-dead';
  if (!Number.isInteger(pid) || pid <= 1 || !Number.isInteger(pgid) || pgid <= 1) return 'identity-unknown';
  const info = kernelProcessInfo(pid);
  const current = recorded?.startsWith('us:')
    ? (info?.startUs ? `us:${info.startUs}` : '') : legacyStart;
  if (recorded && current) {
    if (recorded !== current) return 'identity-mismatch';
    if ((info?.pgid ?? pid) !== pgid) return 'identity-unknown';
    return 'identity-matched';
  }
  try { process.kill(pid, 0); }
  catch (err) {
    if (err.code === 'ESRCH' && !isProcessGroupAlive(pgid)) return 'confirmed-dead';
  }
  return 'identity-unknown';
}

export function _startIsolatedSlotReaper(orch) {
  if (orch.isolatedSlotReaper) return;
  orch.isolatedSlotReaper = setInterval(() => {
    if (orch.stopping) return;
    for (const [runId, entry] of orch.activeRuns) {
      // Only published payloads are ready for retry after all snapshot pins are released.
      if (entry.pendingFinalization && !entry.finalizing) void orch._finishRun(runId, entry);
    }
    for (const [runId, meta] of orch.unconfirmedRunsMeta) {
      if (meta.pendingRecovery) {
        // Retry only the durable transition, never signal the process group again.
        void persistRecovery(orch, meta, meta.pendingRecovery, true).catch(err => {
          process.stderr.write(`[tensa] recovery retry failed for ${runId}: ${err?.code || 'db-error'}\n`);
        });
        continue;
      }
      if (meta.recovering || meta.reclaiming || !orch.isolatedSlots.has(runId)) continue;
      const pgid = Number(meta.pgid || meta.pid || 0);
      if (meta.cleanupConfirmed || (!desktopRecovery(meta) && pgid > 0 && !isProcessGroupAlive(pgid))) {
        orch.reclaimIsolatedSlot(runId);
      }
    }
  }, 30_000);
  if (typeof orch.isolatedSlotReaper.unref === 'function') orch.isolatedSlotReaper.unref();
}

export function _releaseRunSession(orch, runId, sessionId) {
  if (orch.activeSessionRuns.get(sessionId) === runId) orch.activeSessionRuns.delete(sessionId);
}

export function _releaseUnconfirmedRun(orch, runId, meta) {
  if (!orch.unconfirmedRunsMeta.delete(runId)) return false;
  if (!localVerification(meta)) orch.backends[meta.backend]?.releaseIsolatedRun?.(runId);
  orch._releaseRunSession(runId, meta.sessionId);
  if (orch.isolatedSlots.has(runId)) {
    orch._isolateSlot(runId, meta.backend, false);
    orch.releaseSlot(meta.backend);
  }
  return true;
}

async function settleIsolatedRun(orch, runId, mode = 'reclaim') {
  const meta = orch.unconfirmedRunsMeta.get(runId);
  if (!meta) return false;
  const isManual = mode === 'manual';
  try {
    if (isManual && !localVerification(meta)) await orch.backends[meta.backend]?.manualRelease?.(runId, meta.sessionId);
    let persisted = await orch._writeFinalRun({
      preserveOutput: true,
      expectedStatus: 'cancel_unconfirmed',
      expectedBackend: meta.backend, pauseFollowUps: isManual,
      runId,
      sessionId: meta.sessionId,
      status: 'interrupted',
      errorCode: isManual ? 'isolation-manually-released' : 'aborted',
      errorMessage: isManual
        ? '用户主动清理未响应任务。'
        : '已确认任务停止。'
    });
    // A previous attempt may have committed before its reply was lost.
    if (!persisted && !desktopRecovery(meta) && (isManual || meta.cleanupConfirmed)) {
      const saved = await orch.db.call('getRun', { runId, includeWakeHold: true }).catch(() => null);
      if (saved?.runId === runId && saved.sessionId === meta.sessionId && saved.status === 'interrupted') {
        if (saved.wakeHeld) orch._deferWake(runId);
        else orch._releaseWakeTransfer(runId);
        persisted = true;
      }
    }
    if (!persisted || orch.unconfirmedRunsMeta.get(runId) !== meta || !orch._releaseUnconfirmedRun(runId, meta)) {
      return false;
    }
    orch.eventBus.notifyRunStatus(runId, 'interrupted', meta.sessionId);
    if (isManual) {
      orch.desktopNotifier?.finish({
        ...(meta.notice || {}),
        runId,
        sessionId: meta.sessionId,
        backend: meta.backend,
        status: 'interrupted',
        errorCode: 'isolation-manually-released'
      });
    } else {
      orch._scheduleFollowUp(meta.sessionId);
    }
    return true;
  } finally {
    meta.reclaiming = false;
  }
}

export function reclaimIsolatedSlot(orch, runId) {
  const meta = orch.unconfirmedRunsMeta.get(runId);
  if (!meta || meta.recovering || !orch.isolatedSlots.has(runId) || meta.reclaiming) return false;
  const backend = orch.backends[meta.backend];
  if (desktopRecovery(meta) && backend?.cleanupReady && !backend.cleanupReady(runId)) return false;
  meta.cleanupConfirmed = true;
  meta.reclaiming = true;
  void settleIsolatedRun(orch, runId, 'reclaim').catch(() => {});
  return true;
}

export async function releaseIsolatedSlots(orch, params = {}) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw Object.assign(new Error('Invalid slot selector.'), { code: 'invalid-slot-selector' });
  }
  const hasRunId = params.runId !== undefined && params.runId !== null && params.runId !== '';
  const hasSessionId = params.sessionId !== undefined && params.sessionId !== null && params.sessionId !== '';
  const hasAll = params.all !== undefined;
  if (hasAll && typeof params.all !== 'boolean') {
    throw Object.assign(new Error('all must be a boolean.'), { code: 'invalid-slot-selector' });
  }
  if (hasRunId && typeof params.runId !== 'string') {
    throw Object.assign(new Error('runId must be a string.'), { code: 'invalid-slot-selector' });
  }
  if (hasSessionId && typeof params.sessionId !== 'string') {
    throw Object.assign(new Error('sessionId must be a string.'), { code: 'invalid-slot-selector' });
  }
  const runId = hasRunId ? params.runId.trim() : '';
  const sessionId = hasSessionId ? params.sessionId.trim() : '';
  const all = params.all === true;
  if ((all && (runId || sessionId)) || (!all && !runId && !sessionId)) {
    throw Object.assign(
      new Error('Specify exactly one selector: { runId, sessionId? }, { sessionId }, or { all: true }.'),
      { code: 'invalid-slot-selector' }
    );
  }

  // Synchronous validation & claim before the first await for mutual exclusion.
  const candidates = all
    ? [...orch.isolatedSlots]
    : runId
      ? [runId]
      : [...orch.isolatedSlots].filter(id => {
          const meta = orch.unconfirmedRunsMeta.get(id);
          const slotMeta = orch.isolatedSlotMeta.get(id);
          return (meta?.sessionId || slotMeta?.sessionId) === sessionId;
        });

  const claimed = [];
  const skipped = [];
  for (const id of candidates) {
    if (orch.activeRuns.has(id)) {
      skipped.push({ runId: id, reason: 'active-run' });
      continue;
    }
    const meta = orch.unconfirmedRunsMeta.get(id);
    if (!meta || !orch.isolatedSlots.has(id)) {
      skipped.push({ runId: id, reason: 'not-isolated' });
      continue;
    }
    if (sessionId && meta.sessionId !== sessionId) {
      skipped.push({ runId: id, reason: 'session-mismatch' });
      continue;
    }
    if (meta.recovering || meta.pendingRecovery || meta.finalizing) {
      skipped.push({ runId: id, reason: 'recovering' });
      continue;
    }
    if (meta.reclaiming) {
      skipped.push({ runId: id, reason: 'reclaiming' });
      continue;
    }
    if (orch.startingSessionRuns.has(meta.sessionId)) {
      skipped.push({ runId: id, reason: 'session-busy' });
      continue;
    }
    meta.reclaiming = true;
    claimed.push({ runId: id, sessionId: meta.sessionId, backend: meta.backend });
  }

  const released = [];
  const results = await Promise.all(claimed.map(item => settleIsolatedRun(orch, item.runId, 'manual').catch(() => false)));
  for (const [index, item] of claimed.entries()) {
    const ok = results[index];
    if (ok) released.push(item);
    else skipped.push({ runId: item.runId, reason: 'persist-failed' });
  }

  return {
    ok: true,
    released,
    skipped,
    slots: getSlotSummary(orch)
  };
}

export async function _confirmGeminiRecovery(orch, runId) {
  try {
    return await orch.backends['gemini-desktop']?.reconcileCancellation?.(runId, orch.unconfirmedRunsMeta.get(runId)?.sessionId) === true;
  } catch {
    return false;
  }
}

export async function reconcileOrphans(orch, { deferSlowRecovery = false }) {
  const staleRuns = await orch.db.call('listNonTerminalRuns');
  for (const row of staleRuns) {
    if (!orch.isolatedSlots.has(row.run_id)) {
      orch._holdSlot(row.backend);
      orch._isolateSlot(row.run_id, row.backend, true, row.session_id, 'orphan-recovery');
    }
    orch.activeSessionRuns.set(row.session_id, row.run_id);
    const effectiveCwd = row.effective_cwd || row.cwd || '';
    let canonicalKey = '';
    if (effectiveCwd) {
      try { canonicalKey = canonicalizeCwdIdentity(effectiveCwd).canonicalKey; } catch {}
    }
    orch.unconfirmedRunsMeta.set(row.run_id, {
      runId: row.run_id,
      executionPhase: row.executionPhase,
      recovering: true, sessionId: row.session_id, backend: row.backend,
      pid: row.pid || 0, pgid: row.pgid || row.pid || 0,
      cwd: row.cwd || '', effectiveCwd, canonicalKey,
      worktreePath: row.worktree_path || '', permission: row.permission || 'workspace-exec'
    });
    if (!localVerification(row) && !desktopRecovery(row)) row.identity = orphanIdentity(row);
  }
  const finish = () => orch._finishOrphanRecovery(staleRuns);
  return deferSlowRecovery ? finish : finish();
}

async function persistRecovery(orch, meta, payload, retry = false) {
  if (meta.finalizing) return false;
  meta.finalizing = true;
  meta.pendingRecovery = payload;
  try {
    if (!await orch._writeFinalRun(payload)) return false;
    meta.pendingRecovery = null;
    meta.recovering = false;
    const { runId, sessionId, status } = payload;
    if (status === 'interrupted' || status === 'failed') orch._releaseUnconfirmedRun(runId, meta);
    else if (desktopRecovery(meta)) {
      orch.backends['gemini-desktop']?.holdRecoveredRun?.(runId, orch.settingsStore.get(), () => {
        orch.reclaimIsolatedSlot(runId);
      }, sessionId);
    }
    orch.eventBus.notifyRunStatus(runId, status, sessionId);
    if (retry) {
      // The startup wakeup scan may already have observed the old nonterminal row.
      void orch.wakeupManager?.onRunTerminal(runId, id => orch._getWakeupRunSummary(id)).catch(() => {});
      if (status === 'interrupted') orch._scheduleFollowUp(sessionId);
    }
    return true;
  } finally {
    meta.finalizing = false;
  }
}

export async function _finishOrphanRecovery(orch, staleRuns) {
  const results = [];
  staleRuns.sort((left, right) => Number(desktopRecovery(left)) - Number(desktopRecovery(right)));
  try {
    for (const row of staleRuns) {
      const meta = orch.unconfirmedRunsMeta.get(row.run_id);
      try {
        if (meta && !meta.worktreePath && meta.effectiveCwd) {
          meta.sourceRepo = await orch.worktrees.inspectRepoIdentity(meta.effectiveCwd).catch(() => null);
        }
        let confirmedDead = true;
        if (localVerification(row)) {
          if (row.pid || row.pgid) {
            const procStartTimeUs = Number(row.proc_start_time?.replace(/^us:/, ''));
            const cleanup = await terminateAndVerifyGroup({ pid: row.pid, pgid: row.pgid, procStartTimeUs });
            confirmedDead = cleanup.exited;
            if (cleanup.identityMismatch) row.identity = 'identity-mismatch';
          }
        } else if (row.backend === 'gemini-desktop') {
          if (row.status !== 'queued') confirmedDead = await orch._confirmGeminiRecovery(row.run_id);
        } else {
          if (row.identity === 'identity-matched') row.identity = orphanIdentity(row);
          if (row.identity === 'identity-unknown' && row.proc_start_time && !row.proc_start_time.startsWith('us:')) {
            row.identity = orphanIdentity(row, await readProcessStartTime(row.pid));
          }
          confirmedDead = row.identity === 'confirmed-dead' ||
            (row.identity === 'identity-matched' && await terminateProcessGroup(meta.pgid));
        }
        const reused = row.identity === 'identity-mismatch';
        const uncertain = confirmedDead && desktopRecovery(row) &&
          orch.backends['gemini-desktop']?.unresolved?.(row.session_id, row.run_id);
        const nextStatus = confirmedDead ? (localVerification(row) ? 'failed' : 'interrupted') : 'cancel_unconfirmed';
        const errorCode = reused ? 'orphan-pid-reused' : uncertain ? 'submission-unknown' : confirmedDead ? 'daemon-restarted' : 'orphan-kill-unconfirmed';
        if (!confirmedDead) {
          const slotMeta = orch.isolatedSlotMeta.get(row.run_id);
          if (slotMeta) slotMeta.reason = errorCode;
        }
        const persisted = await persistRecovery(orch, meta, {
          runId: row.run_id,
          sessionId: row.session_id,
          status: nextStatus,
          ...(desktopRecovery(row) && { expectedStatus: row.status, expectedBackend: row.backend }),
          stopQueue: localVerification(row),
          preserveOutput: localVerification(row) || row.status === 'cancel_unconfirmed',
          errorCode,
          errorMessage: reused ? 'Orphan PID was reused; no signal sent. Keeping slot isolated.' :
            uncertain ? 'Gemini 投递结果待核实，重启后未重新派发。' : confirmedDead
            ? 'Run was interrupted when tensad restarted; orphan process group confirmed exited.'
            : 'Orphan process group could not be confirmed exited after restart; keeping slot isolated.'
        });
        results.push(persisted ? { runId: row.run_id, status: nextStatus }
          : { runId: row.run_id, status: 'cancel_unconfirmed', error: 'finalization-pending' });
      } catch (err) {
        process.stderr.write(`[tensa] orphan recovery failed for run=${row.run_id}: ${err?.message || err}\n`);
        results.push({ runId: row.run_id, status: 'cancel_unconfirmed', error: err?.message || String(err) });
      }
    }
  } finally {
    for (const row of staleRuns) {
      const meta = orch.unconfirmedRunsMeta.get(row.run_id);
      if (meta && !meta.pendingRecovery) meta.recovering = false;
    }
    const worktreeRecovery = await orch.worktrees.reconcileActiveWorktrees(orch.db).catch(() => []);
    for (const { sessionId, exists } of worktreeRecovery) {
      if (exists !== false || orch.activeSessionRuns.has(sessionId) || orch.startingSessionRuns.has(sessionId)
          || orch.worktreeOpsInFlight.has(sessionId)) continue;
      try {
        await orch.cleanupWorktree({ sessionId, force: false, allowMissingOnly: true });
      } catch (err) {
        if (!['session-busy', 'worktree-reappeared'].includes(err.code)) {
          process.stderr.write(`[tensa] worktree recovery failed for session=${sessionId}: ${err.code || 'cleanup-error'}\n`);
        }
      }
    }
    if (orch.wakeupManager) {
      await orch.wakeupManager.restorePersistedBatches(id => orch._getWakeupRunSummary(id)).catch(() => {});
    }
    const readyFollowUps = await orch.db.call('listReadyFollowUps').catch(() => []);
    for (const { sessionId } of readyFollowUps) orch._scheduleFollowUp(sessionId);
  }
  return results;
}

export function _adjustBackendSlots(slots, backend, delta) {
  const count = (slots.get(backend) || 0) + delta;
  if (count > 0) slots.set(backend, count);
  else slots.delete(backend);
}

export function _holdSlot(orch, backend) {
  orch.heldSlots += 1;
  orch._adjustBackendSlots(orch.heldSlotsByBackend, backend, 1);
}

export function getSlotSummary(orch) {
  return {
    max: maxGlobalConcurrent(orch.settingsStore.get()),
    held: orch.heldSlots,
    byBackend: Object.fromEntries(orch.heldSlotsByBackend),
    isolated: Array.from(orch.isolatedSlotMeta.values(), meta => ({ ...meta }))
  };
}

export function _isolateSlot(orch, runId, backend, isolated, sessionId, reason) {
  if (orch.isolatedSlots.has(runId) === isolated) return;
  if (isolated) {
    orch.isolatedSlots.add(runId);
    orch.isolatedSlotMeta.set(runId, { runId, sessionId, backend, since: Date.now(), reason });
  } else {
    orch.isolatedSlots.delete(runId);
    orch.isolatedSlotMeta.delete(runId);
  }
  orch._adjustBackendSlots(orch.isolatedSlotsByBackend, backend, isolated ? 1 : -1);
}

export async function acquireSlot(orch, signal, backend) {
  if (signal?.aborted) {
    throw Object.assign(new Error('Cancelled before acquiring concurrency slot.'), { code: 'aborted' });
  }
  return await new Promise((resolveSlot, rejectSlot) => {
    const waiter = {
      backend,
      grant: () => {
        signal?.removeEventListener('abort', onAbort);
        orch._holdSlot(backend);
        resolveSlot(true);
      }
    };
    const onAbort = () => {
      const idx = orch.slotWaiters.indexOf(waiter);
      if (idx >= 0) orch.slotWaiters.splice(idx, 1);
      rejectSlot(Object.assign(new Error('Cancelled while waiting for a concurrency slot.'), { code: 'aborted' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    orch.slotWaiters.push(waiter);
    orch.drainSlotWaiters();
  });
}

export function releaseSlot(orch, backend) {
  if ((orch.heldSlotsByBackend.get(backend) || 0) > (orch.isolatedSlotsByBackend.get(backend) || 0)) {
    orch.heldSlots -= 1;
    orch._adjustBackendSlots(orch.heldSlotsByBackend, backend, -1);
  }
  orch.drainSlotWaiters();
}

export function drainSlotWaiters(orch, settings) {
  const maxSlots = maxGlobalConcurrent(settings);
  const backendLimits = {
    'gemini-desktop': Math.max(1, Number(settings.platforms?.['gemini-desktop']?.maxConcurrent) || LIMITS.GEMINI_DEFAULT_CONCURRENCY),
    agy: Math.max(1, Number(settings.platforms?.agy?.maxConcurrent) || LIMITS.AGY_DEFAULT_CONCURRENCY)
  };
  let index = 0;
  while (orch.heldSlots < maxSlots && index < orch.slotWaiters.length) {
    const waiter = orch.slotWaiters[index];
    if ((orch.heldSlotsByBackend.get(waiter.backend) || 0) >= (backendLimits[waiter.backend] ?? maxSlots)) {
      index += 1;
      continue;
    }
    orch.slotWaiters.splice(index, 1);
    waiter.grant();
  }
}
