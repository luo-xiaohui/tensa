import { supportsWorktreeDerivation } from '../../../shared/handoff-contract.mjs';
import { canAllowWebSearch, initialPermission } from '../../web/dispatch-form.mjs';
import { folderCompareKey } from '../../../shared/relay-folders.mjs';

// A session's effective cwd can be inside a managed checkout. Never use it as a new source.
export function sourceDirectory(session, fallback, previousPath) {
  const cwd = (session.cwd || fallback || '').trim();
  const normalize = path => {
    const parts = [];
    for (const part of path.trim().split('/')) {
      if (part === '..') parts.pop();
      else if (part && part !== '.') parts.push(part);
    }
    return folderCompareKey('/' + parts.join('/')) + '/';
  };
  const source = normalize(cwd);
  const oldPaths = [previousPath, session.worktreePath, session.worktree?.worktree_path, session.startFingerprint?.worktreePath];
  if (!cwd || /\/(?:plugin_data\/[^/]+|Library\/Application Support\/Tensa|tensa)\/worktrees\//i.test(source)
      || oldPaths.some(path => path && source.startsWith(normalize(path)))) {
    throw new Error('缺少可用的源目录，请核对原会话，避免使用旧独立工作区。');
  }
  return cwd;
}

function sourceFields(session) {
  const hostKind = session.hostKind || (session.conversationId ? 'antigravity' : undefined);
  return {
    hostKind, conversationId: session.conversationId || undefined,
    ...(session.memoryIsolated || session.startFingerprint?.memoryIsolated ? { isolateMemory: true } : {})
  };
}

export function freshSourceParams(session, notifyOnComplete) {
  return {
    ...sourceFields(session), retryOfSessionId: session.sessionId, sourceIntent: 'inherit',
    notifyOnComplete: Boolean(notifyOnComplete)
  };
}

// Quota and worktree callers supply their own source protocol.
export function handoffParams(session, draft, resumeCwd, permission) {
  const fp = session.startFingerprint || {};
  const cwd = sourceDirectory(session, draft.isolated ? fp.cwd : resumeCwd, draft.previousPath);
  if (!session.backend) throw new Error('缺少原后端，请核对原会话。');
  const backend = draft.backend || session.backend;
  const same = backend === session.backend;
  const claude = same && backend === 'claude';
  const effectivePermission = permission || session.permission || fp.permission || undefined;
  const includeUntracked = fp.includeUntracked ?? session.includeUntracked;
  const systemPrompt = fp.systemPrompt || session.systemPrompt;
  const mcpProfile = fp.mcpProfile || session.mcpProfile;
  const cacheTtl = fp.cacheTtl || session.cacheTtl;
  return {
    backend, cwd, prompt: draft.text,
    model: draft.model ?? (same ? session.model ?? fp.model : undefined),
    effort: draft.effort ?? (same ? session.effort ?? fp.effort : undefined),
    permission: effectivePermission,
    role: session.role || undefined, title: session.title || undefined,
    ...(same && systemPrompt && !/<redacted(?:-[^>]*)?>|\[redacted\]/i.test(systemPrompt) ? { systemPrompt } : {}),
    ...(claude && mcpProfile ? { mcpProfile } : {}),
    ...(claude && cacheTtl ? { cacheTtl } : {}),
    allowWebSearch: same && canAllowWebSearch(backend, effectivePermission) && Boolean(fp.allowWebSearch ?? session.allowWebSearch),
    ...sourceFields(session),
    ...(draft.isolated ? {
      worktree: true, worktreeBase: fp.worktreeBase || session.worktreeBase || 'head',
      ...(Array.isArray(includeUntracked) && includeUntracked.length ? { includeUntracked } : {})
    } : {})
  };
}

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
