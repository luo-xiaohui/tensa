import { createCompactionTracker } from '../../shared/status-phase.mjs';
import { codexCompactWindow } from '../../shared/context-window.mjs';
import { classifyCommandDisplay } from '../../shared/command-classifier.mjs';
import { CODEX_AUTH_MESSAGE, redactCodexDiagnostic, redactText, sanitizeToolArgs, truncateHeadTail } from '../../shared/redact.mjs';
import { normalizeRateLimits, parseQuotaError } from '../../core/quota-guard.mjs';

const quotas = new Set(['usageLimitExceeded', 'rateLimitExceeded', 'apiKeySpendLimitExceeded',
  'projectSpendLimitExceeded', 'organizationSpendLimitExceeded']);
const failureCodes = new Map([
  ['sessionBudgetExceeded', 'session-budget-exceeded'], ['contextWindowExceeded', 'context-window-exceeded'],
  ['serverOverloaded', 'server-overloaded'], ['flexUnavailable', 'flex-unavailable'],
  ['modelNotFound', 'model-not-found'], ['sandboxError', 'sandbox-error']
]);

export function codexFailure(error, limits, isAuthFailure, stderr = '') {
  const info = error?.codexErrorInfo ?? error?.data?.codexErrorInfo;
  const diagnostic = redactCodexDiagnostic(error?.message || 'Codex turn failed').slice(0, 4000)
    + (stderr ? '\n' + redactCodexDiagnostic(stderr) : '');
  // SQLite limits error_message to 2000 characters. Retain the final cause.
  const message = stderr ? truncateHeadTail(diagnostic, 2000).text : diagnostic;
  const result = { status: 'failed', errorMessage: message };
  if (failureCodes.has(info)) return { ...result, errorCode: failureCodes.get(info) };
  const http = typeof info === 'object' && info ? Object.values(info)[0]?.httpStatusCode : null;
  if (info === 'unauthorized' || http === 401 || (!info && isAuthFailure?.([diagnostic]))) {
    return { errorMessage: CODEX_AUTH_MESSAGE, status: 'auth_required', errorCode: 'codex-auth-required' };
  }
  const quota = quotas.has(info) || http === 429;
  const quotaInfo = parseQuotaError('codex', quota ? ['usage limit', diagnostic] : [diagnostic]);
  if (quota || (!info && quotaInfo.isQuota)) {
    const reset = normalizeRateLimits(limits)?.windows.find(w =>
      w.usedPercent >= 100 && w.resetAtMs > Date.now());
    return { ...result, errorCode: 'quota-exceeded', quotaInfo: {
      ...quotaInfo, message, isQuota: true,
      ...(reset ? { resetAtMs: reset.resetAtMs, resetLabel: '', estimated: false } : {})
    } };
  }
  return { ...result, errorCode: typeof error?.code === 'string' ? redactCodexDiagnostic(error.code) : 'codex-turn-failed' };
}

const toolTypes = new Set(['commandExecution', 'fileChange', 'webSearch', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall']);
export function appServerEvents(ctx, { baseline, webSearch }) {
  const compaction = createCompactionTracker(ctx);
  let compactLimit = null;
  const fragments = new Map(), outputs = new Map(), done = new Set();
  const deltaPending = new Map();
  let deltaTimer;
  let final = '', legacy = '', fallback = '', usageWrite = Promise.resolve(), gotUsage = false;
  let lastStatusPhase = '';
  const started = Date.now();
  const activeTools = new Set();
  let toolStart = 0, toolMs = 0, highWater;
  let base = ctx.isResume || ctx.isFork ? baseline : { input: 0, cached: 0, output: 0, thinking: 0 };
  function emitMessage(id, thinking, text, end = false) {
    const itemId = (thinking ? 'think:' : 'text:') + id;
    if (!end && lastStatusPhase !== itemId) {
      lastStatusPhase = itemId;
      ctx.onStatusLine?.(thinking ? 'Codex 正在思考…' : 'Codex 正在生成回复…', 'running');
    }
    if (!end && !text) return;
    const kind = thinking ? 'thinking' : 'text';
    ctx.onEvent?.({ itemId, type: kind + (end ? '_done' : '_delta'),
      status: end ? 'done' : 'running', payload: { text } });
  }
  function flushDeltas() {
    if (deltaTimer) clearTimeout(deltaTimer);
    deltaTimer = null;
    for (const [id, thinking] of deltaPending) {
      deltaPending.delete(id);
      emitMessage(id, thinking, fragments.get(id));
    }
  }
  function queueDelta(id, thinking) {
    deltaPending.set(id, thinking);
    if (deltaTimer) return;
    deltaTimer = setTimeout(() => {
      // Timer callbacks run outside the RPC reader's error boundary.
      try { flushDeltas(); }
      catch (err) { ctx.onDeltaError?.(err); }
    }, 65);
    deltaTimer.unref?.();
  }
  function usage({ total, last, modelContextWindow }, { requireAdvance = false } = {}) {
    if (!total || !base) return;
    const gross = total.inputTokens - base.input;
    const cached = total.cachedInputTokens - base.cached;
    const output = total.outputTokens - base.output;
    if (![gross, cached, output].every(n => Number.isSafeInteger(n) && n >= 0) || cached > gross) return;
    const thinking = total.reasoningOutputTokens - base.thinking;
    const thinkingVal = Number.isSafeInteger(thinking) && thinking >= 0 ? thinking : 0;
    if (highWater && (gross < highWater.gross || cached < highWater.cached || output < highWater.output)) return;
    if (requireAdvance && highWater
        && gross === highWater.gross && cached === highWater.cached
        && output === highWater.output && thinkingVal <= highWater.thinking) return;
    highWater = { gross, cached, output, thinking: thinkingVal };
    const now = Date.now();
    const genMs = Math.max(100, now - started - toolMs - (activeTools.size ? now - toolStart : 0));
    const runtimeWindow = Number.isSafeInteger(modelContextWindow) && modelContextWindow > 0 ? modelContextWindow : null;
    const resolved = ctx.modelWindows?.resolve('codex', ctx.model, { runtimeWindow, configuredCompactWindow: compactLimit });
    const contextWindow = runtimeWindow ?? resolved?.contextWindow ?? null;
    const compactWindow = codexCompactWindow(compactLimit, contextWindow);
    const metrics = {
      model: ctx.model, contextTokens: last?.totalTokens ?? null,
      windowSource: runtimeWindow ? 'observed' : resolved?.windowSource,
      contextWindow, compactWindow, compactEnabled: compactWindow ? true : null,
      inputTokens: gross - cached, cacheReadTokens: cached, cacheCreateTokens: 0,
      outputTokens: output, thinkingTokens: thinking >= 0 ? thinking : null,
      cacheTtl: 'codex-auto', compactSource: compactWindow ? 'configured' : 'none', costUsd: null,
      speedTps: output ? Math.round(output * 10000 / genMs) / 10 : null
    };
    gotUsage = true;
    usageWrite = usageWrite.then(() => ctx.onUsage?.(metrics)).catch(() => {});
  }
  function event(method, p) {
    if (method === 'thread/tokenUsage/updated') return usage(p.tokenUsage);
    const delta = method === 'item/agentMessage/delta'
      || method === 'item/reasoning/summaryTextDelta'
      || method === 'item/reasoning/textDelta';
    if (method === 'turn/completed' || method === 'error') return flushDeltas();
    if (!delta && method.startsWith('item/') && method !== 'item/reasoning/summaryPartAdded') flushDeltas();
    const item = p.item;
    const id = item?.id ?? p.itemId;
    const end = method === 'item/completed';
    if (item?.type === 'contextCompaction') {
      lastStatusPhase = '';
      if (end) compaction.complete(id, item, item.startedAt ?? '');
      else if (method === 'item/started') compaction.start(id);
      return;
    }
    if (!id || done.has(id)) return;
    if (method.startsWith('item/')) compaction.resume();
    if (method === 'item/mcpToolCall/progress') {
      ctx.onStatusLine?.(redactCodexDiagnostic(p.message).slice(0, 200), 'running');
      return;
    }
    if (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') {
      outputs.set(id, truncateHeadTail(redactText((outputs.get(id) || '') + p.delta), 16384).text);
      return;
    }
    if (method === 'item/reasoning/summaryPartAdded') {
      const prev = fragments.get(id) || '';
      if (prev && !prev.endsWith('\n')) fragments.set(id, prev + '\n\n');
      return;
    }
    if (!delta && method !== 'item/started' && !end) return;
    if (end) done.add(id);
    const thinking = item?.type === 'reasoning'
      || method === 'item/reasoning/summaryTextDelta'
      || method === 'item/reasoning/textDelta';
    if (delta || thinking || item?.type === 'agentMessage') {
      const old = fragments.get(id) || '';
      const text = delta ? old + (p.delta || '') : (item?.text || item?.summary?.join('\n') || old);
      if (end) fragments.delete(id);
      else fragments.set(id, text);
      if (delta) return queueDelta(id, thinking);
      if (end && !thinking && text.trim()) {
        if (item.phase === 'final_answer') final = text;
        else if (!item.phase) legacy = text;
        else fallback = text;
      }
      return emitMessage(id, thinking, text, end);
    }
    if (!toolTypes.has(item?.type)) return;
    if (item.type === 'webSearch' && webSearch === 'disabled') {
      throw Object.assign(new Error('Unexpected web search with disabled policy'), { code: 'policy-mismatch' });
    }
    if (!end) {
      if (!activeTools.size) toolStart = Date.now();
      activeTools.add(id);
      lastStatusPhase = `tool:${id}`;
      if (item.type === 'commandExecution') {
        const cmd = redactText(String(item.command || '')).replace(/\s+/g, ' ').trim().slice(0, 120);
        ctx.onStatusLine?.(cmd ? `正在运行命令: ${cmd}` : '正在运行命令…', 'running');
      } else if (item.type === 'fileChange') {
        const path = redactText(String(item.changes?.[0]?.path || '')).slice(0, 80);
        ctx.onStatusLine?.(path ? `正在修改文件: ${path}` : '正在修改文件…', 'running');
      } else if (item.type === 'webSearch') {
        const q = redactText(String(item.query || '')).replace(/\s+/g, ' ').trim().slice(0, 80);
        ctx.onStatusLine?.(q ? `正在联网搜索: ${q}` : '正在联网搜索…', 'running');
      } else {
        const label = redactText(String(item.tool || item.server || item.type)).slice(0, 60);
        ctx.onStatusLine?.(`正在调用工具: ${label}`, 'running');
      }
    } else if (activeTools.delete(id) && !activeTools.size) toolMs += Date.now() - toolStart;
    const command = item.type === 'commandExecution';
    const args = sanitizeToolArgs(command ? { command: item.command } : item.arguments ?? {});
    const target = item.command || item.query || item.changes?.[0]?.path || item.server || '';
    const raw = item.aggregatedOutput ?? outputs.get(id) ?? JSON.stringify(item.result ?? item.changes ?? item.error ?? '');
    const failed = ['failed', 'declined'].includes(item.status) || !!item.error || item.success === false;
    const output = truncateHeadTail(failed || item.exitCode ? redactCodexDiagnostic(raw) : redactText(raw), 16384);
    const classification = command && end ? classifyCommandDisplay({
      command: item.command || '', exitCode: item.exitCode ?? null, output: raw,
      stderr: item.exitCode ? raw : '', cwd: ctx.effectiveCwd, cancelled: item.status === 'declined'
    }) : null;
    const status = end ? (classification?.displayState || (failed ? 'error' : 'ok')) : 'running';
    ctx.onEvent?.({ itemId: 'tool:' + id, type: end ? 'tool_call_update' : 'tool_call', status,
      payload: { toolId: id, name: command ? 'Bash' : (item.tool || item.type), target: redactText(target).slice(0, 120),
        args: args.value, argsTruncated: args.truncated,
        ...(end ? { output: output.text, truncated: output.truncated, durationMs: item.durationMs,
          exitCode: item.exitCode, classification, isError: status === 'error' } : {}) } });
    if (end) outputs.delete(id);
  }
  return {
    setCompactLimit(limit) { compactLimit = limit; },
    setBaseline(t) {
      if (t) {
        base = {
          input: t.input_tokens ?? 0,
          cached: t.cached_input_tokens ?? 0,
          output: t.output_tokens ?? 0,
          thinking: t.reasoning_output_tokens ?? 0
        };
      }
    },
    event, flushDeltas, get finalText() { return final || legacy || fallback; },
    async flush(readTelemetry) {
      flushDeltas();
      if (base) {
        const info = readTelemetry?.();
        const t = info?.total_token_usage;
        const fresh = !(ctx.isResume || ctx.isFork)
          || (t && (t.input_tokens > base.input || (t.cached_input_tokens ?? 0) > base.cached || t.output_tokens > base.output));
        if (t && fresh) {
          usage({ total: { inputTokens: t.input_tokens, cachedInputTokens: t.cached_input_tokens ?? 0,
            outputTokens: t.output_tokens, reasoningOutputTokens: t.reasoning_output_tokens ?? 0 },
            last: { totalTokens: info.last_token_usage?.total_tokens }, modelContextWindow: info.model_context_window },
            { requireAdvance: gotUsage });
        }
      }
      await usageWrite;
    }
  };
}
