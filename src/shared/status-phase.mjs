export const LIVE_RUN_STATUSES = Object.freeze(['queued', 'starting', 'running', 'cancelling']);

export const TERMINAL_RUN_STATUSES = new Set([
  'completed',
  'failed',
  'paused_quota',
  'interrupted',
  'cancelled',
  'input_required',
  'auth_required',
  'cancel_unconfirmed'
]);

export const QUOTA_PAUSE_CODES = Object.freeze(['quota-exceeded', 'backend-quota-cooldown', 'model-quota-exceeded']);

export const STATUS_PHASES = new Set([
  'running', 'compacting', 'verifying', 'waiting_approval', 'input_required', 'auth_required', 'paused', 'done', 'error'
]);

export function statusPhaseForRunStatus(status, executionPhase) {
  if ((status === 'running' || status === 'starting') && executionPhase === 'compacting') return 'compacting';
  if (status === 'verifying' || (status === 'running' && executionPhase === 'verifying')) return 'verifying';
  if (status === 'input_required' || status === 'auth_required') return status;
  if (status === 'paused_quota') return 'paused';
  if (status === 'completed') return 'done';
  if (['failed', 'cancelled', 'interrupted', 'cancel_unconfirmed'].includes(status)) return 'error';
  return 'running';
}

export function createCompactionTracker({ onEvent, onStatusLine, idScope = 'local' }) {
  const completed = new Set();
  let active = false, activeId = null, epoch = 0;
  function reset() {
    active = false;
    activeId = null;
  }
  function resume() {
    if (active) onStatusLine?.('正在继续执行…', 'running');
    reset();
  }
  const named = id => id == null || id === '' ? null : `${idScope}:${id}`;
  return {
    resume,
    reset,
    get active() { return active; },
    start(id) {
      const key = named(id);
      if (active || completed.has(key)) return;
      active = true;
      activeId = key;
      epoch++;
      onStatusLine?.('正在整理上下文…', 'compacting');
    },
    complete(id, metadata = {}, fingerprint = '') {
      const trigger = ['auto', 'manual'].includes(metadata.trigger) ? metadata.trigger : null;
      const n = metadata.preTokens ?? metadata.pre_tokens;
      const preTokens = Number.isSafeInteger(n) && n >= 0 ? n : null;
      const fallback = `fallback:${epoch}:${fingerprint}:${trigger}:${preTokens}`;
      const stableId = named(id) ?? activeId ?? fallback;
      if (completed.has(stableId)) return;
      completed.add(stableId);
      if (activeId && !named(id)) completed.add(fallback);
      onEvent?.({ itemId: 'compact_boundary:' + stableId, type: 'compact_boundary',
        status: 'completed', payload: { trigger, preTokens } });
      if (activeId && activeId !== stableId) return;
      reset();
      onStatusLine?.('上下文整理完成', 'running');
    }
  };
}
