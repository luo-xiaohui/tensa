// A restored or unverified account can still have windows from an earlier probe.
export function quotaSyncState({ quotaSync, account, quota, syncState }) {
  if (syncState) return syncState; // the service already decided, and only it knows the account
  const state = quotaSync?.state || 'idle';
  // A routine refresh keeps the figures. Only those of another account must go.
  const outdated = !quota?.windows?.length || Number(account?.switchedAt || 0) > Number(quota.updatedAt || 0);
  if (state === 'probing' || state === 'deferred-busy') return outdated ? state : 'idle';
  if ((account?.switchedAt && !quota?.windows?.length) || (account?.verified === false && quota)) return 'pending-first-run';
  return state;
}
