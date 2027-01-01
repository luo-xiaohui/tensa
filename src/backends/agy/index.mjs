import { parseAgyUsage } from '../usage-limits.mjs';
import { asExecutableCommand, resolveToolCommand } from '../base.mjs';
import { parseSemver, meetsMinVersion } from '../../shared/semver.mjs';
import { forkAcpSession, probeAcp, executeAcp } from './acp.mjs';
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import { isClaudeAuthFailure } from '../claude/index.mjs';
import { isSubPath, pathForms, protectedHomeRoots } from '../claude/guard-policy.mjs';
import { describeNativeTool, formatNativeInput } from '../../core/host-native-transcript.mjs';
import { classifyCommandDisplay } from '../../shared/command-classifier.mjs';
import { parseQuotaError } from '../../core/quota-guard.mjs';
import { LIMITS, getDataPaths, getPluginRoot } from '../../shared/constants.mjs';
import { isSyntheticModelName } from '../../shared/context-window.mjs';
import { buildSanitizedChildEnv, buildSubagentRecursionEnv } from '../../shared/env.mjs';
import { AGY_DEFAULT_MODEL, AGY_EFFORTS, MODEL_CATALOG } from '../../shared/model-catalog.mjs';
import { readCliOutput } from '../../shared/ndjson.mjs';
import { assertRunNotAborted, monitorProcessCancellation, observeProcessExit } from '../../shared/process-group.mjs';
import { SAFE_IDENT_RE, SAFE_TOKEN_RE, assertWebSearchPolicy, resolveBackendEnvPolicy, resolveBackendTimeouts, startBackendWatchdog } from '../../shared/profiles.mjs';
import { redactText, sanitizeToolArgs, truncateHeadTail } from '../../shared/redact.mjs';
import { statusPhaseForRunStatus } from '../../shared/status-phase.mjs';

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 4000;
const MODEL_CATALOG_TTL_MS = 60_000;
// `agy models` takes about eight seconds (1.6.4) and its answer rarely changes.
const MODELS_TIMEOUT_MS = 20_000;
const MODELS_FRESH_MS = 10 * 60_000;
const RECURSIVE_TOOL = /subagent_|tensa_core|agy-subagents(?:_core)?|^tensa(?:[:/_-]|$)/i;
const MODEL_LIST_HEADERS = new Set(['default', 'id', 'model', 'model-id', 'model_id']);
const MCP_DENY = ['tensa', 'tensa_core', 'agy-subagents', 'agy-subagents_core', 'agy-powertools_external', 'cua-computer-use', 'kimi-cu'];
const PERMISSION_ARGS = new Map([
  ['read-only', ['--sandbox']],
  ['workspace-write', ['--sandbox']],
  ['workspace-exec', ['--mode', 'auto', '--sandbox']],
  ['full-access', ['--mode', 'auto', '--dangerously-skip-permissions']]
]);
const RESULT_STATUSES = new Map([
  ['SUCCESS', 'completed'],
  ['WAITING', 'input_required'],
  ['CANCELED', 'interrupted'],
  ['INTERRUPTED', 'interrupted'],
  ['ERROR', 'failed'],
  ['INVALID', 'failed'],
  ['RUNNING', 'failed']
]);
const USAGE_FIELDS = {
  inputTokens: 'input_tokens',
  outputTokens: 'output_tokens',
  thinkingTokens: 'thinking_tokens',
  cacheReadTokens: 'cache_read_tokens',
  cacheCreateTokens: 'cache_write_tokens'
};

function agyModelFamily(model) {
  const lower = String(model || '').trim().toLowerCase();
  if (!lower || lower === 'default') return '';
  if (/^gemini-pro-orchestrator(?:[.-]|$)/.test(lower)) return 'gemini-orchestrator';
  const gem = /^gemini(?:[.-]4)?[.-](neon|helium|carbon|hydrogen|argon)(?:[.-]|$)/.exec(lower);
  if (gem) return `gemini-${gem[1]}`;
  if (/^claude-opus(?:[.-]|$)/.test(lower)) return 'claude-opus';
  if (/^claude-sonnet(?:[.-]|$)/.test(lower)) return 'claude-sonnet';
  if (/^claude-haiku(?:[.-]|$)/.test(lower)) return 'claude-haiku';
  return '';
}

function agyError(code, message) {
  return Object.assign(new Error(message), { code });
}

function isSafeAgyValue(value, pattern) {
  return !value.startsWith('-') && pattern.test(value);
}

export function isAgyConcreteModel(model) {
  return typeof model === 'string' && Boolean(model.trim()) && model.trim().toLowerCase() !== 'default'
    && !isSyntheticModelName(model);
}

export function resolveAgyCommand(configuredBin = '', opts = {}) {
  if (typeof configuredBin === 'object' && configuredBin) return resolveToolCommand('agy', configuredBin);
  return resolveToolCommand('agy', { ...opts, configured: configuredBin });
}

export function detectAgyBin(configuredBin = '', opts) {
  return resolveAgyCommand(configuredBin, opts?.home ? { env: {}, ...opts } : opts)?.command || '';
}

export function buildAgySettings({
  paths, pluginRoot, permission, effectiveCwd, sourceCwd, worktreePath, allowWebSearch, home = homedir()
}) {
  if (!PERMISSION_ARGS.has(permission)) throw agyError('invalid-permission', `Unsupported agy permission: ${permission}`);
  const credentials = protectedHomeRoots(home).flatMap(path => pathForms(path));
  const projectPaths = [paths.root, paths.runtimeDir, paths.stateDir, pluginRoot];
  if (worktreePath) projectPaths.push(sourceCwd);
  const protectedPaths = new Set([
    ...credentials, ...projectPaths.flatMap(path => pathForms(path))
  ]);
  const blockedParents = [...credentials, ...pathForms(home), ...pathForms(join(home, '.gemini')), '/Users'];
  const cwdForms = pathForms(effectiveCwd);
  const blocked = cwdForms.some(cwd =>
    [...protectedPaths].some(path => isSubPath(cwd, path)) ||
    blockedParents.some(path => isSubPath(path, cwd))
  );
  if (!cwdForms.length || blocked) {
    throw agyError('cwd-blocked-by-guardrail', `Antigravity CLI working directory "${effectiveCwd || ''}" is blocked by Tensa guardrail.`);
  }
  assertWebSearchPolicy('agy', permission, allowWebSearch);
  const deny = [
    ...MCP_DENY.map(server => `mcp(${server}:*)`),
    ...[...protectedPaths].flatMap(path => [`read_file(${path})`, `write_file(${path})`])
  ];
  if (permission !== 'read-only' || allowWebSearch !== true) {
    deny.push('read_url(*)');
  }
  if (permission === 'full-access') return { permissions: { deny } };

  // In sandboxed modes, block arbitrary host MCP servers by default so headless runs cannot
  // stall waiting for interactive MCP approval (which previously produced empty-output runs).
  deny.push('mcp(*)');
  const allow = [`read_file(${effectiveCwd})`];
  if (permission === 'read-only' && allowWebSearch === true) allow.push('read_url(*)');
  if (permission === 'read-only') {
    deny.push('write_file(*)', 'command(*)');
  } else {
    allow.push(`write_file(${effectiveCwd})`);
    if (permission === 'workspace-exec') allow.push('command(*)');
    else deny.push('command(*)');
  }
  return { permissions: { allow, deny } };
}

export function buildAgyArgs({
  settings, hardTimeoutMs = resolveBackendTimeouts(settings, 'agy').hardTimeoutMs,
  permission, settingsFile, turn = 1, isResume = false, isFork = false, backendSessionId, model, effort, startFingerprint
}) {
  // A fork is copied over ACP first and then continued here under its own ID.
  const resume = turn > 1 || isResume || isFork;
  const resumeId = typeof backendSessionId === 'string' ? backendSessionId.trim() : '';
  if (resume && (!resumeId || resumeId.startsWith('-'))) {
    throw agyError('missing-conversation-id', 'Antigravity CLI resume requires a recorded conversation ID.');
  }
  // CLI default sessions can omit init.model. Only follow that policy if it was
  // recorded at session creation; never unpin an explicitly chosen model.
  const followDefault = model === 'default' && startFingerprint?.model === 'default';
  if (resume && !followDefault && !isAgyConcreteModel(model)) {
    throw agyError('missing-conversation-model', 'Antigravity CLI resume requires the observed model from the first turn.');
  }
  const permissionArgs = PERMISSION_ARGS.get(permission);
  if (!permissionArgs) throw agyError('invalid-permission', `Unsupported agy permission: ${permission}`);

  // agy accepts Go durations via --print-timeout. Preserve exact millisecond
  // deadlines and the existing minute spelling for whole-minute budgets.
  const duration = hardTimeoutMs % 60_000 === 0 ? `${hardTimeoutMs / 60_000}m`
    : hardTimeoutMs % 1000 === 0 ? `${hardTimeoutMs / 1000}s` : `${hardTimeoutMs}ms`;
  const args = [
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
    `--print-timeout=${duration}`, '--settings', settingsFile, ...permissionArgs
  ];
  if (resume) args.push('--resume', resumeId);
  if (model != null && typeof model !== 'string') throw agyError('invalid-model', 'Invalid Antigravity CLI model ID.');
  const modelValue = model?.trim();
  if (modelValue && modelValue.toLowerCase() !== 'default') {
    if (!isSafeAgyValue(modelValue, SAFE_IDENT_RE)) throw agyError('invalid-model', 'Invalid Antigravity CLI model ID.');
    args.push(`--model=${modelValue}`);
  }
  if (effort != null && typeof effort !== 'string') throw agyError('invalid-effort', 'Invalid Antigravity CLI effort.');
  const effortValue = effort?.trim();
  if (effortValue) {
    if (!isSafeAgyValue(effortValue, SAFE_TOKEN_RE)) throw agyError('invalid-effort', 'Invalid Antigravity CLI effort.');
    args.push(`--effort=${effortValue}`);
  }
  return args;
}

export function parseAgyModelsOutput(stdout) {
  const models = new Map();
  const staticModels = new Map(MODEL_CATALOG.agy.map(entry => [entry.id, entry]));
  for (const rawLine of stripVTControlCharacters(String(stdout || '')).split(/\r?\n/)) {
    const line = rawLine.trim();
    // The CLI's piped output is ID<TAB>label, preceded by a progress line.
    const row = /^(\S+)(?:\t+| {2,})(\S.*)$/.exec(line);
    const id = (row?.[1] || (/^[a-z\d]+(?:[.-][a-z\d]+){1,}$/i.test(line) ? line : '')).trim();
    if (!isSafeAgyValue(id, SAFE_IDENT_RE) || MODEL_LIST_HEADERS.has(id.toLowerCase()) || models.has(id)) continue;
    const label = row?.[2] || staticModels.get(id)?.label || id;
    const effort = /-(none|low|medium|high|xhigh|max)$/.exec(id)?.[1]
      || /\((none|low|medium|high|xhigh|max)\)$/i.exec(label)?.[1]?.toLowerCase();
    const option = effort && AGY_EFFORTS.includes(effort) ? [effort] : [];
    models.set(id, { id, label, efforts: staticModels.get(id)?.efforts || option });
  }
  return [...models.values()];
}

export function isAgyAuthFailure(text) {
  const authErrorFrame = /\b(?:authentication (?:failed|required)|log[ -]?in required|not (?:signed in|authenticated)|no (?:valid )?(?:credentials|auth token)|(?:run|use) .?agy login)\b/i.test(text);
  return isClaudeAuthFailure(text, { authErrorFrame });
}

function safeToolFields(parameters) {
  const { value: args, truncated } = sanitizeToolArgs(parameters ?? {});
  return { args, ...(truncated ? { argsTruncated: true } : {}) };
}

function serializeToolOutput(info, toolError) {
  const raw = info?.output ?? info?.result ?? info?.content ?? info?.summary ?? '';
  let text = '';
  if (typeof raw === 'string') text = raw;
  else if (raw != null && raw !== '') {
    try { text = JSON.stringify(raw, null, 2); } catch { text = String(raw); }
  }
  if (!text && toolError?.message) text = String(toolError.message);
  return truncateHeadTail(redactText(text));
}

function formatCompactTokens(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1000) return `${(num / 1000).toFixed(num >= 10_000 ? 0 : 1).replace(/\.0$/, '')}k`;
  return String(Math.round(num));
}

function formatShortSeconds(sec) {
  const num = Number(sec);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num < 1) return `${Math.round(num * 1000)}ms`;
  if (num < 60) return `${num >= 10 ? Math.round(num) : Number(num.toFixed(1))}s`;
  const m = Math.floor(num / 60);
  const s = Math.round(num % 60);
  return s ? `${m}m ${s}s` : `${m}m`;
}

const nonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;

export function createAgyStreamParser({
  initialModel, expectedConversationId = '', permission, priorTotals, modelWindows, onInit = () => {},
  onEvent = () => {}, onUsage = () => {}, onStatusLine = () => {}
} = {}) {
  const state = { result: null, conversationId: expectedConversationId, model: isAgyConcreteModel(initialModel) ? initialModel : '', openTools: new Map(), waitingTools: new Map(), completedTools: 0 };
  const textSteps = new Map();
  const toolSteps = new Map();
  const planSteps = new Set();
  const stepUsage = new Map();
  let sawInit = false;

  function assertConversation(id) {
    if (id && state.conversationId && id !== state.conversationId) {
      throw agyError('agy-conversation-mismatch', 'Antigravity CLI returned a different conversation ID.');
    }
  }

  function handleInit(frame) {
    const init = frame.init;
    const expectedMode = permission === 'full-access' ? 'always-proceed' : 'request-review';
    if (init?.permission_mode !== expectedMode || !Array.isArray(init.tools)) {
      throw agyError('policy-mismatch', 'Antigravity CLI did not confirm the expected permission mode and tool list.');
    }
    if (init.tools.some(tool => RECURSIVE_TOOL.test(typeof tool === 'string' ? tool : tool?.name || ''))) {
      throw agyError('recursion-guard', 'Antigravity CLI exposed recursive subagent tools.');
    }
    const convId = typeof frame.conversation_id === 'string' ? frame.conversation_id.trim() : '';
    const observedModel = isAgyConcreteModel(init.model) ? init.model.trim() : '';
    if (!convId) throw agyError('missing-conversation-id', 'Missing Antigravity CLI init conversation ID.');
    assertConversation(convId);
    if (expectedConversationId && isAgyConcreteModel(initialModel) && observedModel && observedModel !== initialModel.trim()) {
      throw agyError('agy-resume-model-mismatch', 'Antigravity CLI reported a different model on resume.');
    }
    if (sawInit) return;
    sawInit = true;
    if (convId) state.conversationId = convId;
    if (observedModel) state.model = observedModel;
    onInit(convId, state.model);
    if (!expectedConversationId && isAgyConcreteModel(initialModel) && observedModel) {
      const reqFamily = agyModelFamily(initialModel);
      const obsFamily = agyModelFamily(observedModel);
      if (reqFamily && obsFamily && reqFamily !== obsFamily) {
        onStatusLine(`模型漂移警告：请求 ${initialModel.trim()}，实际运行 ${observedModel}`, 'warning');
      }
    }
  }

  function emitUsage(resultUsage) {
    const usage = {};
    let usageSource = 'reported';
    let lastUsage = null;
    let hasCounters = false;
    let genSeconds = 0;
    let genTokens = 0;
    let contextTokens = null;
    let lastContextIndex = -1;
    for (const [index, step] of stepUsage) {
      const { counters, agentResponse, seconds } = step;
      for (const [key, field] of Object.entries(USAGE_FIELDS)) {
        if (nonnegative(counters[field])) usage[key] = (usage[key] || 0) + counters[field];
      }
      if (!agentResponse) continue;
      if (index > lastContextIndex && nonnegative(counters.input_tokens)) {
        lastContextIndex = index;
        const cacheRead = nonnegative(counters.cache_read_tokens) ? counters.cache_read_tokens : 0;
        const cacheWrite = nonnegative(counters.cache_write_tokens) ? counters.cache_write_tokens : 0;
        lastUsage = {
          inputTokens: counters.input_tokens,
          cacheReadTokens: cacheRead,
          cacheCreateTokens: cacheWrite,
          outputTokens: nonnegative(counters.output_tokens) ? counters.output_tokens : 0
        };
        contextTokens = counters.input_tokens + cacheRead + cacheWrite;
      }
      if (seconds > 0 && nonnegative(counters.output_tokens)) {
        genSeconds += seconds;
        genTokens += counters.output_tokens;
      }
    }
    for (const [key, field] of Object.entries(USAGE_FIELDS)) {
      // result.usage includes earlier turns. On resume the streamed steps are
      // turn-local, even for sessions with legacy overcounted DB rows.
      if (nonnegative(resultUsage?.[field])) {
        if (!expectedConversationId) usage[key] = resultUsage[field];
        else if (usage[key] === undefined && nonnegative(priorTotals?.[key])) {
          usageSource = 'derived';
          usage[key] = Math.max(0, resultUsage[field] - priorTotals[key]);
        }
      }
      if (usage[key] !== undefined) hasCounters = true;
      else usage[key] = 0;
    }
    if (!hasCounters) return;
    const window = state.model ? modelWindows?.resolve('agy', state.model) : null;
    onUsage({
      ...usage,
      usageSource, lastUsage,
      model: state.model,
      contextTokens,
      windowSource: window?.windowSource,
      contextWindow: window?.contextWindow ?? null,
      speedTps: genSeconds > 0 ? Math.round(genTokens / genSeconds * 10) / 10 : null
    });
  }

  function emitText(step, done) {
    onEvent({
      itemId: step.itemId,
      type: `${step.kind}_${done ? 'done' : 'delta'}`,
      status: done ? 'done' : 'running',
      payload: { text: step.text }
    });
  }

  function handleText(step, kind) {
    const index = step.step_index;
    const existing = textSteps.get(index);
    if (existing?.done) return;
    const rawDelta = kind === 'thinking'
      ? (step.text_delta ?? step.thought_delta ?? step.thinking_delta ?? step.thinking ?? step.thought)
      : step.text_delta;
    const delta = typeof rawDelta === 'string' ? rawDelta : '';
    if (!existing && !delta) return;
    const item = existing || { itemId: `${kind}:agy:${index}`, kind, text: '' };
    if (!existing) {
      onStatusLine(kind === 'thinking' ? '正在思考…' : '正在生成回复…', 'running');
    }
    item.text += delta;
    item.done = step.state === 'DONE';
    textSteps.set(index, item);
    emitText(item, item.done);
  }

  function handleTool(step) {
    const index = step.step_index;
    const previous = toolSteps.get(index);
    if (previous?.done) return;
    const done = step.state === 'DONE';
    const info = step.tool_info;
    const rawName = redactText(info?.name || step.tool_name) || previous?.name || 'tool';
    const itemId = `tool:agy:${index}`;
    const hasParams = info?.parameters != null;
    const argsFields = hasParams || !previous ? safeToolFields(info?.parameters) : previous.argsFields;
    const spec = hasParams || !previous?.spec
      ? describeNativeTool('antigravity', rawName, argsFields.args && typeof argsFields.args === 'object' ? argsFields.args : {})
      : previous.spec;
    const name = spec.name || rawName;
    if (spec.note !== undefined) {
      if (!previous?.notified) {
        onEvent({
          itemId: `note:agy:${index}`,
          type: 'thinking_done',
          status: 'done',
          payload: { text: spec.note, milestone: true }
        });
        onStatusLine(spec.note, 'running');
      }
      toolSteps.set(index, { name, argsFields, spec, notified: true, done });
      return;
    }
    const inputPreview = formatNativeInput(argsFields.args);
    const payload = {
      toolId: itemId,
      name,
      actionLabel: spec.action,
      toolKind: spec.kind,
      ...(spec.target ? { target: spec.target } : {}),
      ...(spec.description && spec.description !== spec.target ? { description: spec.description } : {}),
      ...argsFields,
      ...(inputPreview ? { inputPreview } : {})
    };
    if (!done) {
      toolSteps.set(index, { name, argsFields, spec });
      state.openTools.set(index, { name, target: spec.target || '' });
      if (step.state === 'WAITING') {
        state.waitingTools.set(index, { name, target: spec.target || '' });
        onStatusLine(`等待工具权限确认：${name}`, 'waiting_approval');
      } else {
        const liveHint = spec.target ? `正在${spec.action} ${spec.target.slice(0, 120)}` : `正在${spec.action}…`;
        onStatusLine(liveHint, 'running');
      }
      onEvent({ itemId, type: 'tool_call', status: 'running', payload });
      return;
    }
    state.openTools.delete(index);
    state.waitingTools.delete(index);
    state.completedTools += 1;
    const toolError = info?.error;
    const { text: output, truncated } = serializeToolOutput(info, toolError);
    let exitCode = info?.exit_code ?? info?.exitCode;
    exitCode = exitCode === '' || exitCode == null ? null : Number(exitCode);
    if (!Number.isInteger(exitCode) && spec.kind === 'command') {
      const m = /^Command exited with code (-?\d+)/m.exec(output);
      exitCode = m ? Number(m[1]) : null;
    }
    const classification = spec.kind === 'command' && spec.command && Number.isInteger(exitCode)
      ? classifyCommandDisplay({
          command: spec.command,
          exitCode,
          output,
          stderr: exitCode ? output : '',
          cwd: spec.cwd || ''
        })
      : null;
    const isError = Boolean(toolError || (classification ? classification.displayState === 'error' : Number.isInteger(exitCode) && exitCode !== 0));
    toolSteps.set(index, { done });
    onEvent({
      itemId,
      type: 'tool_call_update',
      status: classification?.displayState || (isError ? 'error' : 'ok'),
      payload: {
        ...payload,
        output,
        truncated,
        isError,
        ...(Number.isInteger(exitCode) ? { exitCode } : {}),
        ...(classification ? { classification } : {}),
        ...(toolError?.message ? { error: truncateHeadTail(redactText(toolError.message)).text } : {}),
        durationMs: nonnegative(step.duration_seconds) ? Math.round(step.duration_seconds * 1000) : null
      }
    });
  }

  function handleStep(step) {
    if (!Number.isSafeInteger(step?.step_index) || step.step_index < 0 ||
        (step.state !== 'ACTIVE' && step.state !== 'DONE' && step.state !== 'WAITING')) return;
    assertConversation(step.conversation_id);
    const kind = step.step_type;
    if (kind === 'agent_response') {
      handleText(step, 'text');
      if (step.state === 'ACTIVE' && !textSteps.has(step.step_index) && !step.text_delta) {
        onStatusLine('Antigravity 正在思考与规划…', 'running');
      }
      // Antigravity CLI omits raw thinking text in stream-json and reports silent planning turns
      // as DONE `agent_response` steps carrying `thinking_tokens` with no `text_delta`.
      if (step.state === 'DONE' && !textSteps.has(step.step_index) && !planSteps.has(step.step_index)) {
        const thinkTok = step.usage?.thinking_tokens;
        if (nonnegative(thinkTok) && thinkTok > 0) {
          planSteps.add(step.step_index);
          const tokText = formatCompactTokens(thinkTok);
          const durText = formatShortSeconds(step.duration_seconds);
          const note = `思考与规划（${tokText} tok${durText ? ` · ${durText}` : ''}）`;
          onEvent({
            itemId: `plan:agy:${step.step_index}`,
            type: 'thinking_done',
            status: 'done',
            payload: { text: note, milestone: true }
          });
          onStatusLine(note, 'running');
        }
      }
    } else if (typeof kind === 'string' && /think|thought|reason/i.test(kind)) handleText(step, 'thinking');
    else if (kind === 'tool') handleTool(step);

    const previous = stepUsage.get(step.step_index);
    if (previous?.done || (!step.usage && !previous)) return;
    const done = step.state === 'DONE';
    stepUsage.set(step.step_index, {
      counters: { ...previous?.counters, ...step.usage },
      agentResponse: kind === 'agent_response',
      seconds: done ? step.duration_seconds : null,
      done
    });
    emitUsage();
  }

  function finish() {
    const response = state.result?.response;
    const answers = [...textSteps.values()].filter(step => step.kind === 'text');
    if (state.result?.status === 'SUCCESS' && typeof response === 'string' && response.trim()) {
      if (answers.length === 0) emitText({ itemId: 'text:agy:result', kind: 'text', text: response }, true);
      else if (answers.length === 1 && answers[0].text !== response) {
        Object.assign(answers[0], { text: response, done: true });
        emitText(answers[0], true);
      }
    }
    for (const step of textSteps.values()) {
      if (step.done) continue;
      step.done = true;
      emitText(step, true);
    }
    if (typeof response === 'string' && response.trim() &&
        (state.result.status === 'SUCCESS' || state.result.status === 'WAITING')) return response;
    return answers.map(step => step.text).join('\n');
  }

  return {
    state,
    finish,
    processMessage(frame) {
      if (!frame || typeof frame !== 'object') return;
      if (frame.event === 'init') return handleInit(frame);
      // Allow trailing DONE tool step_update frames arriving in the final flush to close ALREADY-OPEN tools on this conversation.
      if (state.result) {
        const step = frame.step_update;
        if (frame.event === 'step_update' && step?.step_type === 'tool' && step?.state === 'DONE'
            && Number.isSafeInteger(step.step_index) && state.openTools.has(step.step_index)) {
          assertConversation(step.conversation_id);
          handleTool(step);
        }
        return;
      }
      if (!sawInit && (frame.event === 'step_update' ||
          (frame.event === 'result' && ['SUCCESS', 'WAITING'].includes(frame.result?.status)))) {
        throw agyError('agy-missing-init', 'Antigravity CLI emitted work before a valid init frame.');
      }
      if (frame.event === 'step_update') handleStep(frame.step_update);
      else if (frame.event === 'result' && RESULT_STATUSES.has(frame.result?.status)) {
        assertConversation(frame.result.conversation_id);
        state.result = frame.result;
        emitUsage(frame.result.usage);
      }
    }
  };
}

function terminalOutcome(result, stderr, finalText, { openTools = [], waitingTools = [] } = {}) {
  if (!result) {
    const trimmedStderr = String(stderr || '').trim();
    const quotaInfo = trimmedStderr ? parseQuotaError('agy', [trimmedStderr]) : { isQuota: false };
    if (quotaInfo.isQuota) {
      return {
        status: 'failed',
        finalText,
        errorCode: 'quota-exceeded',
        errorMessage: truncateHeadTail(redactText(trimmedStderr)).text,
        quotaInfo
      };
    }
    return {
      status: 'failed', finalText, errorCode: 'agy-missing-result',
      errorMessage: 'Antigravity CLI exited without a valid stream-json result frame.'
    };
  }
  const status = RESULT_STATUSES.get(result.status);
  if (status !== 'failed') {
    const hasFinalResponse = typeof result.response === 'string' && Boolean(result.response.trim());
    const pending = waitingTools.length ? waitingTools : openTools;
    // If result.response is empty and tools were left unclosed/waiting, reject even if interim narration text existed before the hung tool.
    if (status === 'completed' && !hasFinalResponse && pending.length > 0) {
      const names = [...new Set(pending.map(t => t.name).filter(Boolean))].slice(0, 4).join(', ');
      return {
        status: 'failed',
        finalText: '',
        errorCode: 'agy-incomplete-tools',
        errorMessage: `Antigravity CLI 报告完成但缺少最终正文，且存在未结束的工具调用（${names || 'tool'}）。已标记为失败以防主控误用不完整结果。`
      };
    }
    if (status === 'completed' && !String(finalText || '').trim()) {
      return {
        status: 'failed',
        finalText: '',
        errorCode: 'agy-empty-output',
        errorMessage: 'Antigravity CLI 报告完成但未返回任何正文结果（output_bytes = 0），已标记为失败以防误用空结果。'
      };
    }
    return { status, finalText };
  }
  const primaryError = typeof result.error === 'string' && result.error.trim() ? result.error.trim() : '';
  const stderrText = String(stderr || '').trim();
  const error = primaryError || stderrText;
  const errorCandidates = primaryError ? [primaryError] : [stderrText].filter(Boolean);
  // A failed AGY result may be model-specific. Do not reauthenticate or silently
  // switch models, and never classify successful user text as a billing failure.
  const quotaInfo = parseQuotaError('agy', errorCandidates);
  const auth = !quotaInfo.isQuota && isAgyAuthFailure(error);
  return {
    status: auth ? 'auth_required' : 'failed',
    finalText,
    errorCode: quotaInfo.isQuota ? 'quota-exceeded' : auth ? 'agy-auth-required' : 'agy-result-error',
    errorMessage: truncateHeadTail(redactText(error || `Antigravity CLI reported ${result.status}.`)).text,
    ...(quotaInfo.isQuota ? { quotaInfo } : {})
  };
}

export function createAgyBackend({ paths = getDataPaths(), pluginRoot = getPluginRoot(), agyBin, acpReplayFactory, modelsWaitMs = PROBE_TIMEOUT_MS } = {}) {
  const findBin = (settings, configured = settings?.platforms?.agy?.bin) =>
    agyBin?.command ? asExecutableCommand(agyBin) : resolveAgyCommand(agyBin ?? configured ?? '');
  const runQuery = ({ command, prefixArgs }, args, settings, timeout = PROBE_TIMEOUT_MS, signal = undefined) =>
    execFileAsync(command, [...prefixArgs, ...args], {
      cwd: homedir(), env: buildSanitizedChildEnv({}, process.env, resolveBackendEnvPolicy(settings, 'agy')), encoding: 'utf8',
      timeout, killSignal: 'SIGKILL', maxBuffer: 512 * 1024, ...(signal && { signal })
    });
  let modelsCache, acpCache;
  let snapshot;
  let catalogStale = false;

  return {
    name: 'agy',

    async probe(settings) {
      const executable = findBin(settings);
      const bin = executable?.command;
      if (!bin) return { available: false, error: 'Antigravity CLI binary not found.' };
      try {
        const { stdout } = await runQuery(executable, ['--version'], settings);
        const version = stdout.trim();
        const semver = parseSemver(version);
        const capabilities = { acpProbe: meetsMinVersion(semver, '1.6.0') };
        const base = { available: true, bin, version, semver, capabilities };
        // Preserve passive probing for unversioned wrappers.
        if (!semver || !capabilities.acpProbe) return base;
        const key = JSON.stringify([bin, executable.prefixArgs, version, statSync(bin).mtimeMs]);
        const ACP_PROBE_FAIL_TTL_MS = 30_000;
        if (acpCache?.key !== key || acpCache.expires <= Date.now()) {
          const entry = { key, expires: Date.now() + MODEL_CATALOG_TTL_MS, promise: null };
          entry.promise = probeAcp(executable, undefined, settings).catch(err => {
            if (acpCache === entry) entry.expires = Date.now() + ACP_PROBE_FAIL_TTL_MS;
            return { available: false, error: redactText(err.message) };
          });
          acpCache = entry;
        }
        return { ...base, acp: await acpCache.promise };
      } catch (err) {
        return { available: false, bin, ...(err.killed && { timedOut: true }), error: redactText(err.message) };
      }
    },

    /** Free: `agy usage` starts no turn. It takes about eight seconds. */
    async readAccountLimits(settings, { signal = null } = {}) {
      const executable = findBin(settings);
      if (!executable?.command) return { ok: false, code: 'not-supported' };
      try {
        const { stdout } = await runQuery(executable, ['usage', '--json'], settings, MODELS_TIMEOUT_MS, signal);
        const rateLimits = parseAgyUsage(stdout, settings?.platforms?.agy?.defaultModel);
        return rateLimits ? { ok: true, rateLimits } : { ok: false, code: 'invalid-response' };
      } catch (err) {
        return { ok: false, code: err?.killed ? 'probe-timeout' : 'probe-failed' };
      }
    },

    getCatalogMeta() {
      return {
        modelSource: snapshot ? 'dynamic' : 'static-fallback',
        catalogUpdatedAt: snapshot?.updatedAt ?? null,
        catalogStale
      };
    },

    /**
     * `wait: false` answers at once with what is known and refreshes behind it. Otherwise a slow command
     * is given a few seconds, and still runs to its end for the next caller.
     */
    async getModels(settings, { force = false, wait = true } = {}) {
      if (settings?.platforms?.agy?.enabled === false) return MODEL_CATALOG.agy;
      const executable = findBin(settings);
      const bin = executable?.command;
      if (!bin) {
        modelsCache = undefined;
        catalogStale = Boolean(snapshot);
        return snapshot?.models ?? MODEL_CATALOG.agy;
      }
      const known = () => snapshot?.models ?? MODEL_CATALOG.agy;
      const current = entry => {
        if (!wait) return known();
        let timer;
        const late = new Promise(resolve => { timer = setTimeout(() => resolve(known()), modelsWaitMs); });
        return Promise.race([entry.promise, late]).finally(() => clearTimeout(timer));
      };
      const key = JSON.stringify([bin, executable.prefixArgs]);
      if (modelsCache?.key === key && (!modelsCache.expiresAt || (!force && Date.now() < modelsCache.expiresAt))) {
        return current(modelsCache);
      }
      const entry = { key, expiresAt: 0 };
      entry.promise = (async () => {
        const result = await runQuery(executable, ['models'], settings, MODELS_TIMEOUT_MS).catch(() => null);
        entry.expiresAt = Date.now() + MODEL_CATALOG_TTL_MS;
        const entries = parseAgyModelsOutput(result?.stdout);
        if (entries.length) {
          const models = [AGY_DEFAULT_MODEL, ...entries];
          entry.expiresAt = Date.now() + MODELS_FRESH_MS;
          if (modelsCache === entry) {
            snapshot = { models, updatedAt: Date.now() };
            catalogStale = false;
          }
          return models;
        }
        if (modelsCache === entry) catalogStale = Boolean(snapshot);
        return snapshot?.models ?? MODEL_CATALOG.agy;
      })();
      modelsCache = entry;
      return current(entry);
    },

    async execute(ctx) {
      const {
        runId, prompt, systemPrompt, cwd, effectiveCwd, worktreePath, permission, allowWebSearch,
        settings, startFingerprint, signal, modelWindows, ephemeral,
        registerAbortHandler, onProcessLaunched, onBackendSessionId, onEvent, onStatusLine, onUsage
      } = ctx;
      assertRunNotAborted(signal);
      const runRuntimeDir = join(paths.runsRuntimeDir, runId);
      const settingsFile = join(runRuntimeDir, 'agy-settings.json');
      const policy = buildAgySettings({
        paths, pluginRoot, permission, effectiveCwd, sourceCwd: cwd, worktreePath, allowWebSearch
      });
      const transport = startFingerprint?.transport ??
        (!ctx.isResume && !ctx.isFork && !(ctx.turn > 1) ? settings?.platforms?.agy?.transport : 'stream-json');
      if (transport === 'acp') {
        if (typeof acpReplayFactory === 'function') return executeAcp(ctx, acpReplayFactory, policy);
        throw agyError('transport-not-enabled', 'Antigravity CLI ACP transport is disabled in production; use stream-json.');
      }
      const { hardTimeoutMs, idleTimeoutMs } = resolveBackendTimeouts(settings, 'agy');
      const { isFork } = ctx;
      let conversationId = (isFork ? ctx.forkFromBackendSessionId : ctx.backendSessionId)?.trim() || '';
      const launchArgs = () => buildAgyArgs({ ...ctx, backendSessionId: conversationId, settingsFile, hardTimeoutMs });
      let args = launchArgs();
      const executable = Object.hasOwn(startFingerprint || {}, 'agyBin')
        ? findBin(settings, startFingerprint.agyBin ?? '') : findBin(settings);
      if (!executable) throw agyError('agy-not-found', 'Antigravity CLI binary not found.');
      const env = buildSanitizedChildEnv({
        ...buildSubagentRecursionEnv(runId, 1),
        ...(startFingerprint?.memoryIsolated === true && { AGY_DISABLE_MEMORY: '1' })
      },
        process.env, resolveBackendEnvPolicy(settings, 'agy'));
      const resume = ctx.isResume || isFork || ctx.turn > 1;
      mkdirSync(paths.runsRuntimeDir, { recursive: true, mode: 0o700 });
      mkdirSync(runRuntimeDir, { mode: 0o700 });
      try {
        writeFileSync(settingsFile, JSON.stringify(policy, null, 2) + '\n', { mode: 0o400, flag: 'wx' });
        assertRunNotAborted(signal);
        if (isFork) {
          conversationId = await forkAcpSession(executable, { parentId: conversationId, cwd: effectiveCwd, env, signal })
            .catch(err => {
              assertRunNotAborted(signal);
              if (['fork-unsupported', 'agy-conversation-mismatch'].includes(err.code)) throw err;
              throw agyError('agy-fork-failed', `Antigravity CLI could not fork the conversation: ${redactText(err.message)}`);
            });
          args = launchArgs();
          assertRunNotAborted(signal);
        }
        const proc = spawn(executable.command, [...executable.prefixArgs, ...args], {
          cwd: effectiveCwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe']
        });
        proc.stdin.on('error', () => {});
        const cancellation = monitorProcessCancellation(proc, signal);
        const exit = observeProcessExit(proc, { cancellation });
        const abort = cancellation.abort;
        let userCancelled = false;
        let failure;
        function stopWithError(err) {
          if (failure) return;
          failure = err;
          void abort();
        }
        const watchdog = startBackendWatchdog({ hardTimeoutMs: hardTimeoutMs + LIMITS.AGY_EXIT_GRACE_MS, idleTimeoutMs }, kind => {
          stopWithError(kind === 'idle' ? agyError('agy-idle-timeout', 'Antigravity CLI idle timeout.')
            : agyError('agy-timeout', 'Antigravity CLI did not exit within its run timeout.'));
        });
        const writes = new Set();
        function persist(write) {
          const pending = Promise.resolve().then(write).catch(stopWithError);
          writes.add(pending);
          void pending.then(() => writes.delete(pending));
        }
        const parser = createAgyStreamParser({
          initialModel: ctx.model, permission,
          // The first total of a fork includes its parent, which these do not know about.
          priorTotals: isFork ? null : ctx.priorTotals,
          expectedConversationId: resume ? conversationId : '',
          modelWindows,
          onInit(id, model) {
            if (!ephemeral || resume) persist(() => onBackendSessionId?.(id, model));
            onStatusLine?.(`Antigravity CLI 已就绪 (${model || 'CLI 默认'})`, 'running');
          },
          onEvent,
          onUsage: usage => {
            // Unversioned embedders rely on the original enumerable shape.
            // SettingsStore always supplies a version, including for old files.
            if (settings?.version == null) {
              Object.defineProperties(usage, {
                usageSource: { enumerable: false }, lastUsage: { enumerable: false }, windowSource: { enumerable: false }
              });
            }
            persist(() => onUsage?.(usage));
          },
          onStatusLine: (text, phase) => onStatusLine?.(text, phase)
        });
        const onLine = line => {
          watchdog.activity();
          if (failure || signal?.aborted) return;
          let frame;
          try { frame = JSON.parse(line); } catch { return; }
          try { parser.processMessage(frame); } catch (err) { stopWithError(err); }
        };
        let stderr = '';
        const onStderr = chunk => {
          watchdog.activity();
          stderr = (stderr + chunk).slice(-8192);
        };
        const output = readCliOutput(proc, {
          exit, cancellation, watchdog, onLine, onStderr, onFrameError: stopWithError, flush: () => parser.finish()
        });

        try {
          registerAbortHandler?.(() => {
            userCancelled = true;
            return abort();
          });
          if (proc.pid) await onProcessLaunched?.({ pid: proc.pid, pgid: proc.pid });
          if (!cancellation.requested) {
            const content = !resume && systemPrompt?.trim() ? `${systemPrompt.trim()}\n\n${prompt}` : prompt;
            proc.stdin.end(JSON.stringify({ event: 'user', message: { content } }) + '\n');
          }
          const { outcome, finalText } = await output.finished;
          await Promise.all(writes);
          const residualDead = await exit.waitResidualCleanup();
        const cancelled = cancellation.requested ? await abort() : null;
          if (!residualDead || cancelled?.status === 'cancel_unconfirmed') return { status: 'cancel_unconfirmed', finalText };
          if (signal?.aborted || userCancelled) return { status: 'interrupted', finalText };
          if (outcome?.spawnError) throw outcome.spawnError;
          const result = failure
            ? { status: 'failed', finalText, errorCode: failure.code || 'agy-stream-error', errorMessage: redactText(failure.message) }
            : terminalOutcome(parser.state.result, stderr, finalText, {
                openTools: [...parser.state.openTools.values()],
                waitingTools: [...parser.state.waitingTools.values()]
              });
          const line = {
            completed: '已完成',
            input_required: 'Antigravity CLI 等待输入',
            auth_required: 'Antigravity CLI 需要登录',
            interrupted: 'Antigravity CLI 已中断'
          }[result.status] || result.errorMessage;
          onStatusLine?.(line, statusPhaseForRunStatus(result.status));
          return result;
        } catch (err) {
          const cancelled = await abort();
          if (cancelled.status === 'cancel_unconfirmed') err.cancelUnconfirmed = true;
          throw err;
        } finally {
          output.dispose();
          cancellation.dispose();
          if (cancellation.requested) {
            for (const pipe of [proc.stdin, proc.stdout, proc.stderr]) pipe.destroy();
          }
        }
      } finally {
        rmSync(runRuntimeDir, { recursive: true, force: true });
      }
    }
  };
}
