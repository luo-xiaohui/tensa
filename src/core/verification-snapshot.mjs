import { captureRunSnapshot } from './handoff-snapshot.mjs';

export function computeVerificationFreshness({ verificationSummary: v, currentSnapshotHash, currentWorkspaceAvailable = true }) {
  const unknown = freshnessReason => ({ freshness: 'unknown', freshnessReason });
  const stale = freshnessReason => ({ freshness: 'stale', freshnessReason });
  if (v?.snapshot?.changedDuringVerify) return stale('changed-during-verify');
  if (!v || v.incomplete || (v.evidenceState && v.evidenceState !== 'complete')) return unknown('evidence-incomplete');
  const s = v.snapshot;
  if ((s?.scope ?? v.workspaceScope) === 'non-git') return unknown('non-git-workspace');
  if (!s?.beforeHash || !s.afterHash) return unknown('snapshot-unavailable');
  if (s.beforeHash !== s.afterHash) return stale('changed-during-verify');
  if (!currentWorkspaceAvailable) return unknown('workspace-unavailable');
  if (!currentSnapshotHash) return unknown('snapshot-unavailable');
  if (currentSnapshotHash !== s.afterHash) return stale('snapshot-changed');
  return { freshness: 'current', freshnessReason: null };
}

export function buildVerificationReview(options) {
  if (!options.verificationSummary) return null;
  const { status, passed, total, failedIndex, reason, executionMode, evidenceState } = options.verificationSummary;
  return { runId: options.runId, status, passed, total, failedIndex, reason, executionMode,
    ...computeVerificationFreshness(options), evidenceState };
}

export async function captureSnapshot(orch, ctx, phase = 'E') {
  const scope = ctx.worktreePath || ctx.worktreeRecord ? 'worktree' : 'git';
  try {
    return await captureRunSnapshot(orch, ctx, { phase });
  } catch (err) {
    return { scope: scope === 'git' && err.code === 'not-git-repo' ? 'non-git' : scope, hash: null };
  }
}
