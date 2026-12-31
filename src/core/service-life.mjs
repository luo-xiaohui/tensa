export function busy(d, { idle = false, admin = false, excludeRpc = null, excludeWeb = null, checkSse = false } = {}) {
  const o = d.orchestrator;
  const otherRpcs = excludeRpc && d.inFlightRpcs?.has?.(excludeRpc) ? d.inFlightRpcs.size - 1 : (d.inFlightRpcs?.size || 0);
  const otherWeb = excludeWeb && d.webRequests?.has?.(excludeWeb) ? d.webRequests.size - 1 : (d.webRequests?.size || 0);
  if (!o || d.stopping || d.backupInFlight || otherRpcs > (idle || admin || excludeRpc ? 0 : 1)
    || otherWeb > 0 || (d.eventBus?.activeBlockingWaitCount?.() ?? d.eventBus?.waits?.size) || d.hosts?.pending?.size || o.admission?.pending) return true;
  if (d.macAgentHost?.hasBlockingWork?.()) return true;
  if (o.quotaGuard?.isProbing?.()) return true;
  if (Object.values(o.backends || {}).some(backend => backend?.hasPendingWork?.())) return true;
  if (idle && (d.macAgentHost?.requiresResidency || d.udsSockets.size || d.sseClients.size)) return true;
  if (checkSse && d.sseClients?.size > 0) return true;
  if ([o.activeRuns, o.runPromises, o.startingSessionRuns, o.startingSourceWriters, o.isolatedSlots,
       o.worktreeOpsInFlight, o.followUpDrains, o.activeApplyRepos].some(collection => collection?.size)) return true;
  return !!o.slotWaiters?.length || [...d.wakeupManager.batches.values()].some(b => ['armed','sending'].includes(b.state));
}

export async function canStop(d, options) {
  if (busy(d, options)) return false;
  const waiting = await d.db.call('countWaiting',{});
  return !waiting && !busy(d, options);
}

export function watchIdle(d, idleMs) {
  let since = Date.now(), checking = false;
  const timer = setInterval(async () => {
    if (checking || !d.isOwner || d.stopping) return;
    // The hand-over to a new version ends this service itself.
    if (d.draining || d.upgradeInFlight) { since = Date.now(); return; }
    if (busy(d, {idle:true})) { since = Date.now(); return; }
    if (Date.now() - Math.max(since,d.lastActivity || 0) < idleMs) return;
    checking = true;
    try {
      if (await canStop(d, {idle:true}) && !busy(d, {idle:true}) && !d.draining && !d.upgradeInFlight) await d.stop();
      else since = Date.now();
    } catch { since = Date.now(); }
    finally { checking = false; }
  }, Math.min(5000, Math.max(25,idleMs / 5)));
  return timer.unref();
}
