import { supportsWorktreeDerivation } from '../../../shared/handoff-contract.mjs';
import { initialPermission } from '../../web/dispatch-form.mjs';
import { canAllowWebSearch, freshSourceParams, handoffParams } from '../../../shared/handoff-params.mjs';

export { freshSourceParams, handoffParams, sourceDirectory } from '../../../shared/handoff-params.mjs';

export function buildFreshSessionParams(session, draft, resumeCwd, permission, notifyOnComplete) {
  return {
    ...handoffParams(session, draft, resumeCwd, permission),
    ...freshSourceParams(session, notifyOnComplete)
  };
}

// Build a fresh launch from reviewed settings only. Never forward source ownership or retry fields.
export function resetCrossBackendHandoffParams(source, targetBackend, targetProfile, inheritWorktree = false) {
  const same = source.backend === targetBackend;
  const inherit = Boolean(inheritWorktree && supportsWorktreeDerivation(targetBackend));
  const isolated = source.isolated || source.worktree || source.hasWorktree || source.worktreePath || source.worktreeFromSessionId;
  const requested = isolated && !inherit ? 'read-only' : source.permission;
  const permission = initialPermission(targetProfile, requested);
  const params = {
    backend: targetBackend, cwd: source.cwd, prompt: source.prompt,
    permission: source.canStartWritable === false || (targetBackend === 'codex' && permission === 'workspace-write') ? 'read-only' : permission,
    allowWebSearch: false, worktree: inherit, inheritWorktree: inherit
  };
  for (const key of ['title', 'role', 'isolateMemory']) if (source[key]) params[key] = source[key];
  if (same) {
    params.allowWebSearch = canAllowWebSearch(targetBackend, params.permission) && Boolean(source.allowWebSearch);
    if (source.systemPrompt) params.systemPrompt = source.systemPrompt;
    for (const key of ['model', 'effort']) if (source[key] != null) params[key] = source[key];
    if (targetBackend === 'claude') {
      for (const key of ['mcpProfile', 'cacheTtl']) if (source[key]) params[key] = source[key];
    }
  }
  if (inherit) {
    params.worktreeFromSessionId = source.worktreeFromSessionId ?? source.sourceSessionId ?? source.sessionId;
    params.worktreeFromRunId = source.worktreeFromRunId ?? source.sourceRunId ?? source.runId;
    params.expectedSnapshotHash = source.expectedSnapshotHash ?? source.snapshotHash;
  }
  return params;
}
