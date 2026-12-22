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
    throw new Error('缺少可用的源目录，请核对原会话，避免使用旧工作树。');
  }
  return cwd;
}

// Both handoffs preserve execution settings. Quota retry and wake fields belong to the caller.
export function handoffParams(session, draft, resumeCwd, permission) {
  const fp = session.startFingerprint || {};
  const cwd = sourceDirectory(session, draft.isolated ? fp.cwd : resumeCwd, draft.previousPath);
  if (!session.backend) throw new Error('缺少原后端，请核对原会话。');
  const ownerHostKind = ['workbench', 'antigravity', 'claude', 'codex'].includes(session.hostKind)
    ? session.hostKind : (session.conversationId ? 'antigravity' : undefined);
  const includeUntracked = fp.includeUntracked ?? session.includeUntracked;
  const systemPrompt = fp.systemPrompt || session.systemPrompt;
  const mcpProfile = fp.mcpProfile || session.mcpProfile;
  const cacheTtl = fp.cacheTtl || session.cacheTtl;
  return {
    backend: session.backend, cwd, prompt: draft.text,
    model: session.model || fp.model || undefined, effort: session.effort || fp.effort || undefined,
    permission: permission || session.permission || fp.permission || undefined,
    role: session.role || undefined, title: session.title || undefined,
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(mcpProfile ? { mcpProfile } : {}),
    ...(cacheTtl ? { cacheTtl } : {}),
    allowWebSearch: Boolean(fp.allowWebSearch ?? session.allowWebSearch),
    hostKind: ownerHostKind,
    conversationId: ownerHostKind === 'antigravity' ? (session.conversationId || undefined) : undefined,
    ...(draft.isolated ? {
      worktree: true, worktreeBase: fp.worktreeBase || session.worktreeBase || 'head',
      ...(Array.isArray(includeUntracked) && includeUntracked.length ? { includeUntracked } : {})
    } : {})
  };
}
