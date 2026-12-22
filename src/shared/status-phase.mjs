export const STATUS_PHASES = new Set([
  'running', 'waiting_approval', 'input_required', 'auth_required', 'paused', 'done', 'error'
]);

export function statusPhaseForRunStatus(status) {
  if (status === 'input_required' || status === 'auth_required') return status;
  if (status === 'paused_quota') return 'paused';
  if (status === 'completed') return 'done';
  if (['failed', 'interrupted', 'cancel_unconfirmed'].includes(status)) return 'error';
  return 'running';
}
