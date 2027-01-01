import { asExecutableCommand } from '../base.mjs';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { buildSanitizedChildEnv } from '../../shared/env.mjs';
import { resolveBackendEnvPolicy, resolveBackendTimeouts, startBackendWatchdog } from '../../shared/profiles.mjs';
import { createStdioRpc, rpcError } from '../../shared/stdio-rpc.mjs';
import { assertRunNotAborted, within, terminateProcessGroup } from '../../shared/process-group.mjs';
import { redactText, sanitizeToolArgs, truncateHeadTail } from '../../shared/redact.mjs';
import { parseQuotaError } from '../../core/quota-guard.mjs';

const initialize = {
  protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'tensa', version: '1' }
};

function capabilities(result) {
  if (result?.protocolVersion !== 1 || !result.agentCapabilities) throw rpcError('acp-version', 'Unsupported ACP handshake');
  const a = result.agentCapabilities, session = a.sessionCapabilities || a.session_capabilities || {};
  const extension = a._meta?.antigravity;
  return {
    available: true, protocolVersion: 1, version: result.agentInfo?.version,
    load: a.loadSession === true || a.load_session === true,
    resume: !!session.resume, fork: !!session.fork, close: !!session.close, list: !!session.list,
    image: !!a.promptCapabilities?.image, audio: !!a.promptCapabilities?.audio,
    embeddedContext: !!a.promptCapabilities?.embeddedContext, mcpHttp: !!a.mcpCapabilities?.http,
    systemPromptAppend: extension?.systemPrompt?.append === true, turnUsage: extension?.turnUsage === true,
    tier: !!extension?.tier, autoReview: !!extension?.autoReview, policyVerified: false
  };
}

// The only real ACP child path. No prompt request can reach this process, so it never runs a model or a tool.
async function withAcp(bin, { cwd = homedir(), env, signal, timeoutMs }, use) {
  const { command, prefixArgs } = asExecutableCommand(bin);
  const proc = spawn(command, [...prefixArgs, 'acp', '--stdio', '--disable-telemetry', '--log-file=/dev/null',
    '--include-default-customizations=false', '--sandbox'], { env, cwd, stdio: 'pipe', detached: true });
  proc.stderr.resume();
  const closed = new Promise(resolve => proc.once('close', () => resolve(true)));
  const rpc = createStdioRpc(proc, { jsonrpc: true });
  const abort = () => rpc.fail(rpcError('aborted', 'ACP cancelled'));
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await use(rpc, capabilities(await rpc.request('initialize', initialize, timeoutMs)));
  } finally {
    signal?.removeEventListener('abort', abort);
    rpc.end();
    await within(closed, 250);
    await terminateProcessGroup(proc.pid, { child: proc, signals: [['SIGTERM', 150], ['SIGKILL', 150]] });
    for (const pipe of [proc.stdin, proc.stdout, proc.stderr]) pipe.destroy();
  }
}

export function probeAcp(bin, timeoutMs = 3000, settings) {
  const env = buildSanitizedChildEnv({}, process.env, resolveBackendEnvPolicy(settings, 'agy'));
  return withAcp(bin, { env, timeoutMs }, (_rpc, caps) => caps);
}

/** Copies a saved conversation and returns the ID of the copy. Print mode has no flag for this. */
export function forkAcpSession(bin, { parentId, cwd, env, signal, timeoutMs = 30_000 }) {
  return withAcp(bin, { cwd, env, signal, timeoutMs }, async (rpc, caps) => {
    if (!caps.fork) throw rpcError('fork-unsupported', 'This Antigravity CLI cannot fork a conversation. Update it with "agy update".');
    const { sessionId } = await rpc.request('session/fork', { sessionId: parentId, cwd, mcpServers: [] }, timeoutMs) || {};
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.trim() === parentId) {
      throw rpcError('agy-conversation-mismatch', 'Antigravity CLI did not return a new conversation for the fork.');
    }
    return sessionId.trim();
  });
}

export function acpPermission(params, cancelled) {
  const reject = params?.options?.find(o => o.kind === 'reject_once');
  return { outcome: !cancelled && reject?.optionId ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } };
}

// Only dependency injection by the backend constructor can supply this transport.
// A capability declaration or settings value cannot certify the sandbox.
export async function executeAcp(ctx, replayFactory, policy) {
  if (typeof replayFactory !== 'function') throw rpcError('acp-policy-unverified',
    'agy ACP 尚未验证四档权限、MCP 与搜索隔离，已阻止执行。请使用 stream-json。');
  assertRunNotAborted(ctx.signal);
  let sessionId, expectedModel, expectedEffort, expectedMode, cancelled = false, live = false, text = '', thought = '';
  const open = new Map(), tools = new Map();
  function emitCancelCleanup() {
    if (thought) ctx.onEvent?.({ itemId: 'think:acp', type: 'thinking_done', status: 'done', payload: { text: thought } });
    if (text) ctx.onEvent?.({ itemId: 'text:acp', type: 'text_done', status: 'done', payload: { text } });
    for (const [id, item] of open) {
      ctx.onEvent?.({ itemId: 'tool:' + id, type: 'tool_call_update',
        status: 'killed', payload: { toolId: id, name: item.title || item.kind } });
    }
    open.clear();
  }
  function update(method, params) {
    if (method !== 'session/update' || !live) return;
    if (params.sessionId !== sessionId) throw rpcError('agy-conversation-mismatch', 'ACP session ID changed');
    const u = params.update;
    const kind = u.sessionUpdate;
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const part = u.content?.type === 'text' ? u.content.text : '';
      const thinking = kind === 'agent_thought_chunk';
      if (thinking) thought += part;
      else text += part;
      ctx.onEvent?.({ itemId: thinking ? 'think:acp' : 'text:acp', status: 'running',
        type: thinking ? 'thinking_delta' : 'text_delta', payload: { text: thinking ? thought : text } });
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = u.toolCallId;
      const item = { ...tools.get(id), ...u };
      if (/subagent_|tensa_core|\btensa\b|agy-subagents/i.test(item.title || '')) throw rpcError('recursion-guard', 'Recursive ACP tool');
      tools.set(id, item);
      const done = ['completed', 'failed', 'cancelled'].includes(item.status);
      if (done) open.delete(id);
      else open.set(id, item);
      const args = sanitizeToolArgs(item.rawInput || {});
      const output = truncateHeadTail(redactText(JSON.stringify(item.rawOutput ?? item.content ?? '')), 16384);
      ctx.onEvent?.({ itemId: 'tool:' + id, type: kind, status: done ? (item.status === 'completed' ? 'ok' : 'error') : 'running',
        payload: { toolId: id, name: item.title || item.kind, args: args.value, argsTruncated: args.truncated,
          target: redactText(item.locations?.[0]?.path || ''), output: output.text, truncated: output.truncated } });
    } else if (kind === 'plan') {
      ctx.onEvent?.({ itemId: 'plan:acp', type: 'plan', status: 'running', payload: { entries: u.entries } });
    } else if (kind === 'config_option_update') {
      const opts = u.configOptions || [];
      const nextModel = opts.find(o => o.id === 'model')?.currentValue;
      if (nextModel && expectedModel && nextModel !== expectedModel) {
        throw rpcError('agy-resume-model-mismatch', 'ACP model changed');
      }
      const nextEffort = opts.find(o => o.id === 'thought_level')?.currentValue;
      if (nextEffort && expectedEffort && nextEffort !== expectedEffort) {
        throw rpcError('policy-mismatch', 'ACP effort drift');
      }
      const nextMode = opts.find(o => o.id === 'mode')?.currentValue;
      if (nextMode && expectedMode && nextMode !== expectedMode) {
        throw rpcError('policy-mismatch', 'ACP mode drift');
      }
    }
  }
  const env = buildSanitizedChildEnv(ctx.startFingerprint?.memoryIsolated === true ? { AGY_DISABLE_MEMORY: '1' } : {},
    process.env, resolveBackendEnvPolicy(ctx.settings, 'agy'));
  const proc = replayFactory({ policy, cwd: ctx.effectiveCwd, env });
  const procClosed = proc.pid ? new Promise(resolve => proc.once('close', () => resolve(true))) : null;
  const watchdog = startBackendWatchdog(resolveBackendTimeouts(ctx.settings, 'agy'), kind => {
    rpc.fail(rpcError(kind === 'idle' ? 'agy-idle-timeout' : 'agy-timeout', `Antigravity ACP ${kind} timeout`));
  });
  proc.stdout.on('data', watchdog.activity);
  proc.stderr?.on('data', watchdog.activity);
  const rpc = createStdioRpc(proc, { jsonrpc: true, onNotification: update, onActivity: watchdog.activity,
    onRequest: (method, p) => method === 'session/request_permission' ? acpPermission(p, cancelled) : undefined });
  const finished = Promise.withResolvers();
  let caps, abortPromise;
  const abort = () => abortPromise ??= (async () => {
    cancelled = true;
    if (live) {
      try { rpc.notify('session/cancel', { sessionId }, { priority: 'control' }); } catch {}
      if (await within(finished.promise, 3000)) return { status: 'interrupted' };
    }
    rpc.fail(rpcError('aborted', 'ACP cancelled'));
    return { status: 'interrupted' };
  })();
  try {
    ctx.signal?.addEventListener('abort', abort, { once: true });
    ctx.registerAbortHandler?.(abort);
    caps = capabilities(await rpc.request('initialize', initialize));
    const resume = ctx.isResume || ctx.turn > 1;
    const method = ctx.isFork ? 'fork' : resume ? (caps.resume ? 'resume' : 'load') : 'new';
    const parent = ctx.isFork ? ctx.forkFromBackendSessionId : ctx.backendSessionId;
    if (method !== 'new' && (!caps[method] || !parent)) throw rpcError('acp-session-unsupported', 'Missing ACP session capability or ID');
    if (resume && !ctx.isFork && !ctx.model) throw rpcError('missing-conversation-model', 'Missing ACP resume model');
    const setup = await rpc.request('session/' + method, { cwd: ctx.effectiveCwd, mcpServers: [],
      ...(method !== 'new' && { sessionId: parent }) });
    sessionId = setup.sessionId || (resume && !ctx.isFork && parent);
    if (!sessionId || (ctx.isFork ? sessionId === parent : resume && sessionId !== parent)) {
      throw rpcError('agy-conversation-mismatch', 'Unexpected ACP session ID');
    }
    let options = setup.configOptions || [];
    async function select(configId, requested) {
      const option = options.find(o => o.id === configId);
      if (!requested || requested === 'default' && configId === 'model') return option?.currentValue;
      const values = option?.options?.flatMap(o => o.options || [o]) || [];
      const value = values.find(v => v.value === requested ||
        (configId === 'thought_level' && v.name?.toLowerCase() === (requested === 'xhigh' ? 'extra' : requested)))?.value;
      if (!value) throw rpcError('acp-option-unsupported', 'Unavailable ACP option: ' + configId);
      if (option.currentValue !== value) {
        const result = await rpc.request('session/set_config_option', { sessionId, configId, value });
        options = result.configOptions || [];
        if (options.find(o => o.id === configId)?.currentValue !== value) throw rpcError('policy-mismatch', 'ACP option mismatch');
      }
      return value;
    }
    if (resume && !ctx.isFork && ctx.model !== 'default' &&
        options.find(o => o.id === 'model')?.currentValue !== ctx.model) {
      throw rpcError('agy-resume-model-mismatch', 'Restored ACP model differs from the frozen model');
    }
    const model = await select('model', ctx.model);
    expectedModel = model;
    const effort = await select('thought_level', ctx.effort);
    expectedEffort = effort;
    if (options.some(o => o.id === 'mode')) {
      expectedMode = await select('mode', ['workspace-exec', 'full-access'].includes(ctx.permission) ? 'auto' : 'default');
    }
    if (model && options.find(o => o.id === 'model')?.currentValue !== model) throw rpcError('policy-mismatch', 'ACP model drift');
    if (ctx.effort && options.find(o => o.id === 'thought_level')?.currentValue !== effort) {
      throw rpcError('policy-mismatch', 'ACP effort drift');
    }
    if (!ctx.ephemeral) await ctx.onBackendSessionId?.(sessionId, model);
    assertRunNotAborted(ctx.signal);
    // Prefix preserves stream-json semantics until the append extension has a verified wire format.
    const prefix = !resume && !ctx.isFork && ctx.systemPrompt?.trim() ? ctx.systemPrompt.trim() + '\n\n' : '';
    live = true;
    const result = await rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prefix + ctx.prompt }] }, 0);
    live = false;
    const usage = result._meta?.antigravity?.turnUsage ?? result.usage;
    if (usage) {
      const counters = u => ({
        inputTokens: u.inputTokens ?? 0, outputTokens: u.outputTokens ?? 0,
        cacheReadTokens: u.cachedReadTokens ?? u.cacheReadTokens ?? 0,
        cacheCreateTokens: u.cachedWriteTokens ?? u.cacheCreateTokens ?? 0
      });
      const window = ctx.modelWindows?.resolve('agy', model);
      await ctx.onUsage?.({ model, ...counters(usage), usageSource: 'reported',
        lastUsage: usage.lastUsage ? counters(usage.lastUsage) : null,
        contextWindow: window?.contextWindow, windowSource: window?.windowSource });
    }
    if (cancelled || result.stopReason === 'cancelled') {
      emitCancelCleanup();
      return { status: 'interrupted', finalText: text };
    }
    if (thought) ctx.onEvent?.({ itemId: 'think:acp', type: 'thinking_done', status: 'done', payload: { text: thought } });
    if (text) ctx.onEvent?.({ itemId: 'text:acp', type: 'text_done', status: 'done', payload: { text } });
    if (result.stopReason !== 'end_turn') throw rpcError('agy-missing-result', 'ACP turn incomplete: ' + result.stopReason);
    if (open.size) throw rpcError('agy-incomplete-tools', 'ACP returned with open tools');
    if (!text.trim()) throw rpcError('agy-empty-output', 'ACP returned empty output');
    return { status: 'completed', finalText: text };
  } catch (err) {
    if (cancelled) {
      emitCancelCleanup();
      return { status: 'interrupted', finalText: text };
    }
    const quotaInfo = parseQuotaError('agy', [err.message]);
    return { status: err.code === -32000 ? 'auth_required' : 'failed', finalText: '',
      errorCode: quotaInfo.isQuota ? 'quota-exceeded' : String(err.code || 'agy-acp-error'),
      errorMessage: redactText(err.message), quotaInfo };
  } finally {
    watchdog.dispose();
    live = false;
    finished.resolve(true);
    ctx.signal?.removeEventListener('abort', abort);
    if (sessionId && caps?.close) await rpc.request('session/close', { sessionId }, 500, { priority: 'control' }).catch(() => {});
    rpc.end();
    if (proc.pid) {
      await within(procClosed, 2000);
      await terminateProcessGroup(proc.pid, { child: proc });
    }
    for (const pipe of [proc.stdin, proc.stdout, proc.stderr]) pipe?.destroy?.();
  }
}
