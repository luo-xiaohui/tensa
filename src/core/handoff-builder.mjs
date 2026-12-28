import { failureHint } from '../shared/failure-guide.mjs';
import { existsSync } from 'node:fs';
import { TERMINAL_RUN_STATUSES } from '../shared/constants.mjs';
import { handoffToolLabel } from './handoff-attribution.mjs';
import { HANDOFF_LIMITS, maskHandoffPaths, userInstruction } from '../shared/handoff-contract.mjs';
import { redactText } from '../shared/redact.mjs';
import { toVerificationSummary } from '../shared/verification-contract.mjs';

function contextUsageHint(usage) {
  if (!usage) return '';
  const { contextTokens, contextWindow, compactWindow } = usage;
  const capacity = Math.min(...[contextWindow, compactWindow].filter(n => Number.isFinite(n) && n > 0));
  if (!Number.isFinite(contextTokens) || !Number.isFinite(capacity)) return '最新轮次缺少计算上下文使用率所需的数据。';
  const percent = Number(Math.min(100, contextTokens / capacity * 100).toFixed(1));
  return '最新轮次上下文使用率约为 ' + percent + '%（' + contextTokens + ' / ' + capacity + ' tokens）。';
}

async function legacySummary(orch, { sessionId, mode }, { session, runs }) {
  const isContext = mode === 'context';
  if (isContext) {
    if (!runs.length) throw Object.assign(new Error('会话中没有轮次。'), { code: 'no-runs' });
    if (orch.activeSessionRuns.has(sessionId) || orch.startingSessionRuns?.has(sessionId) ||
        [...(orch.unconfirmedRunsMeta?.values() || [])].some(m => m?.sessionId === sessionId) ||
        runs.some(r => !TERMINAL_RUN_STATUSES.has(r.status))) {
      throw Object.assign(new Error('请等待当前轮次结束后再交接。'), { code: 'session-busy' });
    }
  }
  const sourceRun = isContext ? runs[0] : runs.findLast(r => r.status === 'paused_quota' ||
    ['quota-exceeded', 'backend-quota-cooldown'].includes(r.errorCode));
  if (!sourceRun) throw Object.assign(new Error('会话中没有因限额中断的轮次。'), { code: 'no-quota-run' });

  const original = await orch.getRunPrompt({ runId: sourceRun.runId });
  const hasImages = isContext ? runs.some(r => r.hasImages) : Boolean(sourceRun.hasImages);
  const worktreePath = session.worktreePath || session.worktree?.worktree_path || '';
  const worktreeStatus = session.worktreeStatus || session.worktree?.status || '';
  const hasWorktree = Boolean(worktreePath || session.worktree);
  const requiresOriginal = Boolean(original.requiresOriginal);
  const warnings = [];
  if (hasImages) warnings.push('原任务含图片，交接草稿仅含文字，请重新附上图片。');
  if (original.truncated) warnings.push('原指令已截断，请补齐缺失内容。');
  if (requiresOriginal) warnings.push('原指令包含已脱敏的敏感内容，请补齐后再重试。');
  if (original.legacy || !original.prompt) warnings.push('缺少可核实的完整原指令，请核对旧会话。');
  if (hasWorktree && worktreeStatus !== 'cleaned') {
    warnings.push('原会话的独立工作区尚未清理，请核对工作目录，避免并发修改同一目录。');
  }
  const excerpt = (text, max) => {
    const safe = redactText(text).trim();
    return safe.length > max ? safe.slice(0, max - 1).toWellFormed() + '…' : safe;
  };
  const recent = runs.filter(r => r.status === 'completed').slice(-5);
  if (isContext && recent.some(r => r.outputState === 'preview_only' ||
      (r.finalText || r.promptSummary || '').length > 600)) {
    warnings.push('部分轮次的结论已截断，请核对完整输出。');
  }
  const completed = recent.map(r =>
    `第 ${r.turn} 轮 · ${excerpt(r.finalText || r.promptSummary, 600) || '无可用摘要'}`);
  const { backend, cwd, model, effort, permission } = session;
  const common = { sessionId, backend, cwd, model, effort, permission, hasWorktree, worktreePath, worktreeStatus, hasImages, requiresOriginal };
  let originalPromptIntact = Boolean(original.prompt && !original.truncated && !original.legacy && !requiresOriginal && !hasImages);
  if (isContext) {
    const goal = redactText(original.prompt || sourceRun.promptSummary || session.title || '').trim();
    const intro = '原目标\n';
    const tail = () => [
      '已完成轮次的关键结论（最近五轮，仅供核对）\n' + (completed.join('\n') || '暂无已完成轮次'),
      contextUsageHint(runs.at(-1).usage),
      ...warnings.map(w => '注意 · ' + w),
      '请核对上述进度与当前文件后继续接下来的工作：'
    ].filter(Boolean).join('\n\n');
    // Reserve room for the warnings and continuation instruction even with a very long original goal.
    if (intro.length + goal.length + 2 + tail().length > 12_000) {
      originalPromptIntact = false;
      warnings.push('交接草稿受长度限制，原目标已截断，请核对原文。');
    }
    const suffix = '\n\n' + tail();
    const summaryPrompt = intro + excerpt(goal, 12_000 - intro.length - suffix.length) + suffix;
    return { ...common, mode, originalPromptIntact, summaryPrompt, warnings };
  }
  const reason = sourceRun.errorCode === 'backend-quota-cooldown' ? '排队期间后端进入限额冷却' : '后端用量达到限额';
  const context = [
    '请接手以下任务，先核对当前文件和进度，再继续未完成的部分。',
    '原目标\n' + excerpt(runs[0]?.promptSummary || session.title || sourceRun.promptSummary, 500),
    '已完成轮次（最近五轮的记录仅供参考）\n' + (completed.join('\n') || '暂无已完成轮次'),
    `当前中断原因\n第 ${sourceRun.turn} 轮${reason}。\n${excerpt(sourceRun.errorMessage, 500)}`
  ];
  const prompt = redactText(original.prompt || sourceRun.promptSummary || '');
  const draft = () => redactText([...context, ...warnings.map(w => '注意 · ' + w),
    (originalPromptIntact ? '未完成的原指令' : '未完成的原指令（仅供核对的片段）') + '\n' + prompt
  ].join('\n\n'));
  let summaryPrompt = draft();
  if (summaryPrompt.length > 12_000) {
    originalPromptIntact = false;
    warnings.push('交接草稿受长度限制，原指令在此处截断，请核对原文。');
    summaryPrompt = draft().slice(0, 11_999).toWellFormed() + '…';
  }
  return { ...common, originalPromptIntact, summaryPrompt, warnings };
}

const sections = {
  previousChanges: '起始时已有改动', currentTurnChanges: '本轮改动', restoredToBaseline: '本轮恢复基线',
  cumulativeChanges: '代理结束时累计改动', verificationChanges: '验收产生的改动',
  confirmedWrites: '有成功回执的写入', workspaceChanges: '归属不明的工作区改动', toolHints: '工具线索'
};

const labels = {
  starting: '正在启动', queued: '等待中', running: '进行中', cancelling: '正在停止', cancelled: '已取消',
  cancel_unconfirmed: '停止情况待确认', completed: '已完成', failed: '未完成', interrupted: '已中断',
  paused_quota: '因限额暂停', input_required: '等待补充信息', auth_required: '需要登录',
  passed: '通过', timed_out: '超时', skipped: '已跳过', permission_denied: '权限不足',
  ok: '成功', error: '失败', unknown: '结果待核对', A: '新增', D: '删除', M: '修改', R: '重命名', C: '复制',
  'verification-modified-workspace': '验收期间文件有变化，请重新验证。',
  'images-required': '原任务含图片，请重新附上。', 'original-required': '原指令不完整，请核对原文。',
  'mixed-ownership': '可能包含其他任务的改动，请核对文件归属。'
};
const describe = code => labels[code] || failureHint(code) || '请核对原任务记录。';

function page(full, offset, limit) {
  full = maskHandoffPaths(full);
  offset = Math.min(full.length, Math.max(0, Math.trunc(offset) || 0));
  limit = Math.min(HANDOFF_LIMITS.maxReadLimit, Math.max(1, Math.trunc(limit) || 4000));
  if (/[\uDC00-\uDFFF]/.test(full.charAt(offset))) offset--;
  let end = Math.min(full.length, offset + limit);
  if (/[\uDC00-\uDFFF]/.test(full.charAt(end))) end += limit === 1 ? 1 : -1;
  return { text: full.slice(offset,end), totalChars: full.length, offset, limit,
    nextOffset: end < full.length ? end : null, truncated: end < full.length || offset > 0 };
}

function continuationFor(orch, detail, target, evidence) {
  const { session, runs } = detail;
  const { sessionId } = session;
  const reasonCodes = [];
  if (target.status === 'cancel_unconfirmed' || runs.some(r => r.status === 'cancel_unconfirmed') ||
      [...orch.unconfirmedRunsMeta.values()].some(r => r.sessionId === sessionId)) reasonCodes.push('handoff-source-unconfirmed');
  if (orch.activeSessionRuns.has(sessionId) || orch.startingSessionRuns.has(sessionId) ||
      orch.worktreeOpsInFlight.has(sessionId) || detail.queuedFollowUp ||
      runs.some(r => !TERMINAL_RUN_STATUSES.has(r.status))) reasonCodes.push('handoff-source-busy');
  if (runs.at(-1).runId !== target.runId) reasonCodes.push('historical-run');
  if (!session.worktreePath) reasonCodes.push('shared-workspace');
  else if (session.status === 'archived' || session.worktreeStatus !== 'active' || !existsSync(session.worktreePath))
    reasonCodes.push('handoff-worktree-unavailable');
  if (evidence.evidenceState !== 'complete' || target.verification?.incomplete ||
      (session.worktreePath && (!evidence.snapshot?.snapshotHash || !evidence.sealedEvidence?.cleanupHash ||
        !Array.isArray(evidence.sealedEvidence.changedDependencyPaths)))) reasonCodes.push('evidence-incomplete');
  if (evidence.snapshot?.hasUniqueStagedChanges) reasonCodes.push('worktree-unique-staged-changes');
  if (evidence.hazard || evidence.sealedEvidence?.changedDependencyPaths?.length) reasonCodes.push('unsafe-worktree');
  const verification = target.verification?.snapshot;
  const sourceSnapshotHash = verification?.changedDuringVerify && verification.scope === 'worktree' &&
    target.status !== 'cancel_unconfirmed' ? verification.afterHash : evidence.snapshot?.snapshotHash;
  const allowed = !reasonCodes.length;
  const canStartWritable = allowed || (reasonCodes.length === 1 && reasonCodes[0] === 'shared-workspace'
    && !evidence.changes?.mixedOwnership);
  return { canInheritWorktree: allowed, canDerive: allowed, canStartWritable,
    sourceSnapshotHash: sourceSnapshotHash ?? null, reasonCodes };
}

export async function buildHandoffPackage(orch, { sessionId, runId, mode, offset = 0, limit = 12000 }) {
  if (runId) {
    const row = await orch.db.call('getRun', { runId });
    if (!row || (sessionId && row.sessionId !== sessionId))
      throw Object.assign(new Error('Run unavailable'), { code: 'run-not-found' });
    sessionId = row.sessionId;
  }
  if (!runId && ['quota','context'].includes(mode))
    return legacySummary(orch, { sessionId, mode }, await orch.getSessionDetail({ sessionId }));
  const detail = await orch.db.call('getSessionDetail', { sessionId });
  if (!detail) throw Object.assign(new Error('Session unavailable'), { code: 'session-not-found' });
  const { session, runs } = detail;
  const target = runId ? runs.find(r => r.runId === runId) : runs.at(-1);
  if (!target) throw Object.assign(new Error('No matching turn'), { code: 'no-runs' });
  // Older quota callers omitted mode. Keep their workbench fields while returning the new structure.
  const legacy = !mode && !runId && target.status === 'paused_quota'
    ? await legacySummary(orch, { sessionId, mode: 'quota' }, detail) : null;
  mode ??= 'handoff';
  runId = target.runId;
  const [first, current, evidence] = await Promise.all([
    orch.getRunPrompt({ runId: runs[0].runId }), orch.getRunPrompt({ runId }), orch.db.call('readHandoff', { runId })
  ]);
  const roots = [session.worktreePath,session.effectiveCwd,session.cwd].filter(p => p && p !== '/').sort((a,b) => b.length-a.length);
  function clean(value) {
    const text = String(value ?? '').toWellFormed();
    return maskHandoffPaths(redactText(text), roots).replace(/\b(?:pid|pgid)\s*[:= ]\s*\d+/gi, '<process>');
  }
  const rootId = await orch.db.call('readGoalSource', { sessionId });
  const root = rootId === first.runId ? first : rootId && await orch.getRunPrompt({ runId: rootId });
  const traced = rootId !== runs[0].runId;
  const goal = { original: clean(first.prompt), currentInstruction: clean(current.prompt) };
  const blindGoal = {
    original: clean(userInstruction(root?.prompt)),
    currentInstruction: traced && runId === runs[0].runId ? '' : clean(userInstruction(current.prompt)),
    ...(traced && { traced: true })
  };
  const completedTurns = runs.filter(r => r.turn < target.turn && r.status === 'completed')
    .slice(-HANDOFF_LIMITS.maxCompletedTurns).map(r => ({ turn: r.turn, runId: r.runId,
      conclusion: clean(r.finalText || r.promptSummary).slice(0,600).toWellFormed() }));
  const source = { sessionId, runId, turn: target.turn, backend: target.backend, status: target.status,
    permission: target.permission, hasWorktree: !!session.worktreePath, worktreeStatus: session.worktreeStatus };
  const changes = { ...evidence.changes };
  const lines = ['原目标', goal.original, '本轮指令', goal.currentInstruction, '此前已完成轮次',
    ...completedTurns.map(t => '第 ' + t.turn + ' 轮 · ' + t.conclusion),
    '第 ' + target.turn + ' 轮 · ' + describe(target.status), clean(target.finalText || failureHint(target.errorCode))];
  for (const [key,label] of Object.entries(sections)) {
    if (!changes[key]) continue;
    lines.push(label);
    changes[key] = changes[key].map(f => {
      if (f.name) {
        lines.push(describe(f.status) + ' ' + handoffToolLabel(f.name));
        return f;
      }
      const path = clean(f.path), oldPath = f.oldPath && clean(f.oldPath);
      lines.push(describe(f.status) + ' ' + (oldPath ? oldPath + ' → ' : '') + path);
      return { ...f, path, oldPath };
    });
  }
  const files = changes.currentTurnChanges ?? [...(changes.confirmedWrites || []), ...(changes.workspaceChanges || [])];
  changes.changeCount = evidence.evidenceState === 'complete' ? files.length : null;
  if (changes.changeCount !== null) {
    for (const stat of ['additions','deletions']) {
      if (files.every(file => Number.isSafeInteger(file[stat])))
        changes[stat] = files.reduce((sum,file) => sum + file[stat], 0);
    }
  }
  const v = target.verification;
  const verification = v ? { ...toVerificationSummary(v), evidenceState: v.evidenceState,
    changedDuringVerify: !!v.snapshot?.changedDuringVerify, ...(v.snapshot?.changedDuringVerify && { freshness: 'stale' }) } : null;
  if (v) lines.push('验收 ' + describe(v.status) + ' ' + v.passed + '/' + v.total);
  if (mode === 'context') {
    const usageHint = contextUsageHint(target.usage || runs.findLast(r => r.turn <= target.turn && r.usage)?.usage);
    if (usageHint) lines.push(usageHint);
  }
  const continuation = continuationFor(orch, detail, target, evidence);
  const warnings = [...continuation.reasonCodes, ...(legacy?.warnings ?? [])];
  if (verification?.changedDuringVerify) warnings.push('verification-modified-workspace');
  const hasImages = runs.some(r => r.turn <= target.turn && r.hasImages);
  const requiresOriginal = !!(first.requiresOriginal || current.requiresOriginal);
  if (hasImages) warnings.push('images-required');
  if (requiresOriginal || first.truncated || current.truncated || first.legacy || current.legacy) warnings.push('original-required');
  if (changes.mixedOwnership) warnings.push('mixed-ownership');
  const notices = warnings.map(w => /[\u4e00-\u9fff]/.test(w) ? w : describe(w));
  lines.push(...notices.map(w => '注意 · ' + w));
  const body = clean(lines.join('\n'));
  const instruction = '请核对以下进度和文件归属，再继续未完成的工作。\n';
  const clipped = instruction.length + body.length > HANDOFF_LIMITS.maxSummaryChars;
  const suffix = clipped ? '\n…交接提示词已截断，请核对完整交接记录。\n' + notices.join('\n') : '';
  const summaryPrompt = legacy ? clean(legacy.summaryPrompt) : (instruction + body)
    .slice(0, HANDOFF_LIMITS.maxSummaryChars - suffix.length).replace(/[\uD800-\uDBFF]$/, '') + suffix;
  const { targetManifestHash, ...origin } = evidence.origin ?? {};
  return { version: 1, found: true, section: 'handoff', mode, ...source, source, origin: evidence.origin && origin,
    model: target.model ?? session.model, effort: target.effort ?? session.effort,
    ...(legacy && { cwd: session.cwd, worktreePath: session.worktreePath }),
    goal, blindGoal, completedTurns, hasImages, requiresOriginal, originalPromptIntact: legacy?.originalPromptIntact ??
      (!hasImages && !warnings.includes('original-required') && !clipped),
    evidenceState: evidence.evidenceState, scope: evidence.scope, snapshot: evidence.snapshot, changes,
    verification, continuation, warnings, summaryPrompt, ...page(body + '\n交接提示词\n' + summaryPrompt, offset, limit) };
}
