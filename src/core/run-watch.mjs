import { TERMINAL_RUN_STATUSES } from '../shared/constants.mjs';

export const validRunId = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id);

export async function resolveWaitTargets(orch, runIds, { observe = false } = {}) {
  const ids = [...new Set(runIds.map(id => orch.eventBus.resolveEffectiveRunId(id)))];
  const targets = await orch.db.call('resolveWaitRuns', { runIds: ids });
  const held = new Set();
  const links = new Map();
  for (const { original, runId, held: deferred } of targets) {
    links.set(original, runId);
    if (!observe && original !== runId) orch.eventBus.rebindRun(original, runId);
    if (deferred) held.add(runId);
  }
  if (observe) {
    const effective = runIds.map(id => {
      const current = orch.eventBus.resolveEffectiveRunId(id);
      return orch.eventBus.resolveEffectiveRunId(links.get(current) ?? current);
    });
    return { ids: [...new Set(effective)], held, effective };
  }
  return { ids: [...new Set(ids.map(id => orch.eventBus.resolveEffectiveRunId(id)))], held };
}

// Both adapters register against the same hold/state snapshot. There must be
// no await between the last revision check and EventBus registration.
export function waitForTargets(orch, { runIds, mode, waitMs, initialHolds, ...options }) {
  const { eventBus } = orch;
  for (const id of runIds) if (eventBus.deferredRuns.has(id)) initialHolds.add(id);
  return eventBus.waitForRuns({
    ...options, runIds, mode: mode === 'any' ? 'any' : 'all', initialHolds,
    waitMs: waitMs === null || waitMs === Infinity ? null : Math.max(0, Math.min(waitMs, 2147483647))
  });
}

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

// Recheck persisted holds after reading rows. A link may commit before its bus event.
async function snapshot(orch, runIds, ownerKey, globalWatch) {
  const { eventBus, db } = orch;
  const revision = eventBus.holdRevision;
  const first = await resolveWaitTargets(orch, runIds, { observe: true });
  const ids = [...new Set([...runIds, ...first.ids])];
  const rows = await db.call('getWatchRows', { runIds: ids });
  const byId = new Map(rows.map(row => [row.runId, row]));
  if (ids.some(id => !byId.has(id) || (!globalWatch && byId.get(id).ownerKey !== ownerKey)))
    fail('target-unavailable');
  const last = await resolveWaitTargets(orch, runIds, { observe: true });
  if (revision !== eventBus.holdRevision || last.effective.some((id, i) => id !== first.effective[i])) return null;
  const ready = [], pending = [];
  const results = runIds.map((runId, i) => {
    const effectiveRunId = last.effective[i];
    const { sessionId, backend, status, endedAt } = byId.get(effectiveRunId);
    const held = last.held.has(effectiveRunId) || eventBus.deferredRuns.has(effectiveRunId);
    (held || !TERMINAL_RUN_STATUSES.has(status) ? pending : ready).push(runId);
    return { runId, effectiveRunId, sessionId, backend, status: held ? 'running' : status, endedAt: held ? null : endedAt };
  });
  // A persisted hold masks the public status only. After restart the bus
  // needs the original terminal status when the hold is simply released.
  const initialStates = new Map(last.ids.map(id => [id, byId.get(id).status]));
  return { revision, results, ready, pending, initialStates, ...last };
}

export async function watchRuns(orch, { runIds, mode = 'all', timeoutMs = 0 },
  { waitId, isCancelled, onProgress, onObserved, ...peer } = {}) {
  const globalWatch = peer.scope === 'terminal' && peer.allowGlobalWatch === true;
  if (!globalWatch && typeof peer.ownerKey !== 'string') fail('target-unavailable');
  if (!Array.isArray(runIds) || !runIds.length || runIds.length > 16 || !runIds.every(validRunId) ||
      !['all', 'any'].includes(mode) || (timeoutMs !== null &&
        (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2147483647))) fail('invalid-arguments');
  runIds = [...new Set(runIds)];
  const deadline = timeoutMs === null ? Infinity : Date.now() + timeoutMs;
  const { eventBus } = orch;
  let timedOut = false, retries = 0;
  for (;;) {
    if (isCancelled?.()) fail('cancelled');
    let state;
    try { state = await snapshot(orch, runIds, peer.ownerKey, globalWatch); }
    catch (err) {
      if (err.code === 'run-link-cycle') fail('target-unavailable');
      throw err;
    }
    if (!state || state.revision !== eventBus.holdRevision) {
      if (++retries >= 16 || (timeoutMs !== 0 && Date.now() >= deadline)) fail('target-unavailable');
      continue;
    }
    if (isCancelled?.()) fail('cancelled');
    const { results, ready, pending, ids, held } = state;
    const satisfied = mode === 'any' ? ready.length > 0 : !pending.length;
    const remaining = deadline - Date.now();
    if (timeoutMs === 0 || satisfied || timedOut || remaining <= 0) {
      const reason = timeoutMs === 0 ? 'snapshot' : satisfied ? 'settled' : 'timeout';
      return { reason, mode, satisfied, results, ready, pending };
    }
    retries = 0;
    // Never forward status_line payloads. Progress identifies only validated input IDs.
    const originals = new Map();
    function track(id, inputs) {
      if (!originals.has(id)) originals.set(id, []);
      originals.get(id).push(...inputs);
    }
    for (const row of results) track(row.effectiveRunId, [row.runId]);
    let revision = state.revision;
    const unsubscribe = onProgress && eventBus.subscribe(msg => {
      const id = msg.kind === 'run_status' ? msg.runId :
        msg.kind === 'event' && msg.event.type === 'status_line' ? msg.event.runId : null;
      if (!id) return;
      if (revision !== eventBus.holdRevision) {
        for (const [previous, inputs] of [...originals]) {
          const current = eventBus.resolveEffectiveRunId(previous);
          if (current !== previous) {
            originals.delete(previous);
            track(current, inputs);
          }
        }
        revision = eventBus.holdRevision;
      }
      for (const runId of originals.get(id) ?? []) onProgress({ runId });
    });
    try {
      const waiting = waitForTargets(orch, {
        observerOnly: true, waitId, runIds: ids, mode, waitMs: remaining, isCancelled, initialHolds: held,
        initialStates: state.initialStates
      });
      onObserved?.();
      const outcome = await waiting;
      if (outcome.reason === 'cancelled') fail('cancelled');
      timedOut = outcome.reason === 'timeout';
    } finally { unsubscribe?.(); }
  }
}
