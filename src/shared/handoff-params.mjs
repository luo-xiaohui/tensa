import { folderCompareKey } from './relay-folders.mjs';
import { t } from '../i18n/ui.mjs';

export const WEB_SEARCH_BACKENDS = Object.freeze(['claude','codex','agy']);

/** Whether web search opt-in is supported for the backend + permission pair. */
export function canAllowWebSearch(backend, permission) {
  return permission === 'read-only' && WEB_SEARCH_BACKENDS.includes(backend);
}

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
    throw new Error(t('缺少可用的源目录，请核对原会话，避免使用旧独立工作区。'));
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
  if (!session.backend) throw new Error(t('缺少原后端，请核对原会话。'));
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
