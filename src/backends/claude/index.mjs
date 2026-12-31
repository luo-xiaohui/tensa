import { parseClaudeUsage } from '../usage-limits.mjs';
import { parseSemver, meetsMinVersion } from '../../shared/semver.mjs';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism, homedir, loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { classifyCommandDisplay } from '../../shared/command-classifier.mjs';
import { asExecutableCommand, resolveToolCommand, sessionIdBarrier } from '../base.mjs';
import {
  LIMITS,
  NODE24_BIN,
  getDataPaths,
  getPluginRoot
} from '../../shared/constants.mjs';
import { readCliOutput } from '../../shared/ndjson.mjs';
import { assertWebSearchPolicy, resolveBackendEnvPolicy, resolveBackendTimeouts, startBackendWatchdog } from '../../shared/profiles.mjs';
import { buildSanitizedChildEnv, buildSubagentRecursionEnv } from '../../shared/env.mjs';
import { assertRunNotAborted, monitorProcessCancellation, observeProcessExit } from '../../shared/process-group.mjs';
import { createCompactionTracker } from '../../shared/status-phase.mjs';
import { claudePrimaryUsage, claudeWindowModel, isSyntheticModelName, parseEnvBool, readClaudeWindowEnv } from '../../shared/context-window.mjs';
import { redactText, sanitizeToolArgs, truncateHeadTail } from '../../shared/redact.mjs';
import { buildClaudeDenyRules, createGuardPolicy } from './guard-policy.mjs';
import { parseQuotaError } from '../../core/quota-guard.mjs';

const UNATTENDED_APPEND_PROMPT =
  'You are running as an unattended Antigravity subagent. Do NOT ask clarifying questions unless completely blocked; execute the assigned task directly within your workspace and return a concise, verified result.';

// Bounded, redacted tool args for event payloads; `argsTruncated` only appears when something was trimmed
export function claudeToolArgsFields(input) {
  const sanitized = sanitizeToolArgs(input ?? {});
  return sanitized.truncated ? { args: sanitized.value, argsTruncated: true } : { args: sanitized.value };
}

const CLAUDE_READ_TOOL_NAMES = new Set(['Read', 'Grep', 'Glob', 'WebFetch', 'LS', 'WebSearch']);
const CLAUDE_READ_TOOL_OUTPUT_MAX_CHARS = 2048;
const CLAUDE_DEFAULT_TOOL_OUTPUT_MAX_CHARS = 16_384;

export function claudeToolOutputLimit(toolName) {
  return CLAUDE_READ_TOOL_NAMES.has(toolName)
    ? CLAUDE_READ_TOOL_OUTPUT_MAX_CHARS
    : CLAUDE_DEFAULT_TOOL_OUTPUT_MAX_CHARS;
}

// High-precision auth/login failure detection. Quota / usage / rate limits, 429, overload and billing
// messages are explicitly excluded so they stay `failed` and are never surfaced as a login problem.
const AUTH_FAILURE_RES = [
  /\bnot logged in\b/i,
  /\bplease run\b[^\n]{0,40}\blog ?in\b/i,
  /\bplease (?:log|sign) ?in\b/i,
  /\binvalid[ _-]?(?:x-)?api[ _-]?key\b/i,
  /\bauthentication_(?:error|failed)\b/i,
  /\binvalid_grant\b/i,
  /\boauth token\b[^\n]{0,80}\b(?:expired|revoked|invalid)\b/i,
  /\bre-?authenticate\b/i,
  /\b401\b[^\n]{0,40}\b(?:unauthori[sz]ed|authentication)\b/i,
  /\bunauthori[sz]ed\b[^\n]{0,40}\b401\b/i
];
const NON_AUTH_FAILURE_RE = /\b(?:quota|usage[ _-]?limits?|rate[ _-]?limit(?:ed|s)?(?:_error|_exceeded)?|429|too many requests|overloaded(?:_error)?|529|billing(?:_error)?|credit balance|(?:insufficient|out of)[ _-]?(?:quota|credits?|funds)|spend(?:ing)? limit|limit reached|upgrade (?:your )?plan|payment required|402)\b/i;
const NON_AUTH_TERMINAL_SUBTYPES = new Set(['error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries']);

export function isClaudeAuthFailure(texts, { authErrorFrame = false } = {}) {
  const text = (Array.isArray(texts) ? texts : [texts]).filter(t => typeof t === 'string' && t).join('\n');
  if (NON_AUTH_FAILURE_RE.test(text)) return false;
  return authErrorFrame || AUTH_FAILURE_RES.some(re => re.test(text));
}

function claudeModelFamily(model) {
  const lower = String(model || '').trim().toLowerCase();
  if (!lower || lower === 'default' || isSyntheticModelName(lower)) return '';
  if (lower === 'opus' || /^claude-opus(?:[.-]|$)/.test(lower)) return 'claude-opus';
  if (lower === 'sonnet' || /^claude-sonnet(?:[.-]|$)/.test(lower)) return 'claude-sonnet';
  if (lower === 'haiku' || /^claude-haiku(?:[.-]|$)/.test(lower)) return 'claude-haiku';
  return '';
}

export function resolveClaudeCommand(opts = {}) {
  return resolveToolCommand('claude', opts);
}

export function detectClaudeBin(opts) {
  // Legacy callers supply a standalone home without inheriting the daemon's tool roots.
  return resolveClaudeCommand(opts?.home ? { env: {}, ...opts } : opts)?.command || '';
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function resolveHookGuardPath(root) {
  const bundled = join(root, 'dist', 'hook-guard.mjs');
  if (existsSync(bundled)) return bundled;
  return join(root, 'src', 'backends', 'claude', 'hook-guard.mjs');
}

function shQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

function buildFailClosedShellWrapper({ nodeBin, guardScript, guardSha = '', mode, extraArgs = [] }) {
  const qNode = shQuote(nodeBin);
  const qScript = shQuote(guardScript);
  const qSha = shQuote(guardSha);
  const qArgs = extraArgs.map(shQuote).join(' ');
  return [
    '#!/bin/sh',
    'set -u',
    `if [ ! -f ${qScript} ]; then`,
    '  echo \'{"decision":"block","reason":"hook-guard script missing"}\' >&2',
    '  exit 2',
    'fi',
    ...(guardSha ? [
      `ACTUAL_SHA=$(/usr/bin/shasum -a 256 ${qScript} 2>/dev/null | awk '{print $1}')`,
      `if [ "$ACTUAL_SHA" != ${qSha} ]; then`,
      '  echo \'{"decision":"block","reason":"hook-guard SHA-256 mismatch at invocation time"}\' >&2',
      '  exit 2',
      'fi'
    ] : []),
    'TMP_IN=$(mktemp "${TMPDIR:-/tmp}/agyi.XXXXXX") || exit 2',
    'TMP_OUT=$(mktemp "${TMPDIR:-/tmp}/agyg.XXXXXX") || { rm -f "$TMP_IN"; exit 2; }',
    'TMP_ERR=$(mktemp "${TMPDIR:-/tmp}/agye.XXXXXX") || { rm -f "$TMP_IN" "$TMP_OUT"; exit 2; }',
    'cleanup() { rm -f "$TMP_IN" "$TMP_OUT" "$TMP_ERR"; }',
    'trap cleanup EXIT INT TERM',
    'cat >"$TMP_IN" || exit 2',
    `${qNode} ${qScript} --mode ${mode} ${qArgs} <"$TMP_IN" >"$TMP_OUT" 2>"$TMP_ERR" &`,
    'CHILD=$!',
    '( sleep 9 </dev/null >/dev/null 2>&1 && kill -KILL "$CHILD" 2>/dev/null ) </dev/null >/dev/null 2>&1 &',
    'WDOG=$!',
    'wait "$CHILD"',
    'RC=$?',
    'pkill -P "$WDOG" 2>/dev/null || true',
    'kill "$WDOG" 2>/dev/null || true',
    'wait "$WDOG" 2>/dev/null || true',
    'if [ "$RC" -ne 0 ]; then',
    '  if [ -s "$TMP_ERR" ]; then',
    '    cat "$TMP_ERR" >&2',
    '  else',
    '    echo \'{"decision":"block","reason":"hook-guard exited non-zero or timed out"}\' >&2',
    '  fi',
    '  exit 2',
    'fi',
    'OUT=$(cat "$TMP_OUT")',
    'case "$OUT" in',
    '  *\'"agyGuard":"allow"\'*)',
    '    printf \'{}\\n\'',
    '    exit 0',
    '    ;;',
    '  *)',
    '    echo \'{"decision":"block","reason":"hook-guard did not emit strict allow JSON"}\' >&2',
    '    exit 2',
    '    ;;',
    'esac'
  ].join('\n') + '\n';
}

// Only user-configured servers and existing local project approvals belong
// here. Never promote repository-supplied .mcp.json to trusted config.
export function customClaudeServers(cwd, configPath = join(homedir(),'.claude.json')) {
  if (!existsSync(configPath)) return {};
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(configPath, 'utf8'));
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('Invalid Claude configuration');
  } catch {
    console.warn('[tensa] Cannot read .claude.json, using an empty custom MCP list.');
    return {};
  }
  const servers = {...cfg.mcpServers, ...cfg.projects?.[cwd]?.mcpServers};
  return Object.fromEntries(Object.entries(servers).filter(([name,server]) =>
    !/\b(?:tensa(?:_core)?|agy-subagents(?:_core)?)\b|agy-subagents/i.test(name)
    && !/\b(?:tensa(?:_core)?|agy-subagents(?:_core)?)\b|agy-subagents|mcp-server[.]mjs/i.test(JSON.stringify([server?.command,server?.args]))));
}

function prepareClaudeRunRuntime({
  paths, pluginRoot, pinnedGuardSha, runId, sessionId, permission, cwd, effectiveCwd, worktreePath, strictSeatbelt, allowWebSearch, mcpProfile
}) {
  const policy = {
    ...createGuardPolicy({ paths, pluginRoot, permission, effectiveCwd, worktreePath }),
    version: '1',
    runId,
    sessionId,
    forbidSourceCwd: worktreePath ? resolve(cwd) : '',
    worktreeActive: Boolean(worktreePath),
    allowedExtraTools: [],
    allowWebSearch: permission === 'read-only' && allowWebSearch === true
  };

  // Verify guard script integrity BEFORE creating any per-run directory on disk so SHA mismatches never leak runtime dirs.
  const guardScript = resolveHookGuardPath(pluginRoot);
  const activeGuardSha = sha256File(guardScript);
  if (pinnedGuardSha && activeGuardSha !== pinnedGuardSha) {
    throw new Error('Claude hook-guard.mjs SHA-256 changed since daemon startup; refusing to spawn. ' +
      '磁盘插件可能已热更新，守护进程仍在运行旧版。请执行 --upgrade 或重启 tensad。');
  }

  const runRuntimeDir = join(paths.runsRuntimeDir, runId);
  const handshakeDir = join(runRuntimeDir, 'handshake');
  try {
    mkdirSync(handshakeDir, { recursive: true, mode: 0o700 });

    const emptyMcpPath = join(runRuntimeDir, 'mcp-empty.json');
    const mcpServers = (mcpProfile === 'minimal' || permission === 'workspace-write')
      ? {}
      : customClaudeServers(effectiveCwd);
    writeFileSync(emptyMcpPath, JSON.stringify({ mcpServers }) + '\n', { mode: 0o600 });

    const policyFile = join(runRuntimeDir, 'policy.json');
    writeFileSync(policyFile, JSON.stringify(policy, null, 2) + '\n', { mode: 0o400 });
    const policySha = sha256File(policyFile);

    const handshakeFile = join(handshakeDir, 'receipt.json');
    const handshakeNonce = randomBytes(16).toString('hex');

    const sessionStartWrapper = join(runRuntimeDir, 'hook-session-start.sh');
    const preToolWrapper = join(runRuntimeDir, 'hook-pre-tool.sh');

    // Pass policy/handshake paths & expected SHA directly via immutable 0500 wrapper argv (NEVER via subagent env!)
    writeFileSync(sessionStartWrapper, buildFailClosedShellWrapper({
      nodeBin: NODE24_BIN,
      guardScript,
      guardSha: activeGuardSha,
      mode: 'session-start',
      extraArgs: [
        '--handshake-file', handshakeFile,
        '--run-id', runId,
        '--nonce', handshakeNonce,
        '--policy-version', policy.version
      ]
    }), { mode: 0o500 });

    writeFileSync(preToolWrapper, buildFailClosedShellWrapper({
      nodeBin: NODE24_BIN,
      guardScript,
      guardSha: activeGuardSha,
      mode: 'pre-tool-use',
      extraArgs: [
        '--policy', policyFile,
        '--policy-sha', policySha
      ]
    }), { mode: 0o500 });

    chmodSync(policyFile, 0o400);
    chmodSync(sessionStartWrapper, 0o500);
    chmodSync(preToolWrapper, 0o500);

    const settingsObj = {
      disableAllHooks: false,
      permissions: {
        deny: buildClaudeDenyRules(policy)
      },
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: 'command',
                command: shQuote(sessionStartWrapper),
                timeout: 10,
                onFailure: 'block'
              }
            ]
          }
        ],
        PreToolUse: [
          {
            matcher: '*',
            hooks: [
              {
                type: 'command',
                command: shQuote(preToolWrapper),
                timeout: 10,
                onFailure: 'block'
              }
            ]
          }
        ]
      }
    };

    if (strictSeatbelt) {
      settingsObj.sandbox = {
        enabled: true,
        autoAllowBashIfSandboxed: permission === 'workspace-exec' || permission === 'full-access',
        allowUnsandboxedCommands: false
      };
    }

    const settingsFile = join(runRuntimeDir, 'claude-settings.json');
    writeFileSync(settingsFile, JSON.stringify(settingsObj, null, 2) + '\n', { mode: 0o400 });

    return {
      runRuntimeDir,
      emptyMcpPath,
      needsHooks: true,
      policyFile,
      settingsFile,
      handshakeFile,
      handshakeNonce,
      policyVersion: policy.version
    };
  } catch (err) {
    try { rmSync(runRuntimeDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

async function waitForHandshakeReceipt({ handshakeFile, runId, nonce, policyVersion, timeoutMs, signal, proc, getSpawnError }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Aborted while waiting for Claude SessionStart handshake.'), { code: 'aborted' });
    }
    const spawnErr = getSpawnError();
    if (spawnErr) throw spawnErr;
    if (proc.exitCode !== null || proc.signalCode) {
      throw Object.assign(new Error(`Claude exited (${proc.signalCode ? `signal=${proc.signalCode}` : `code=${proc.exitCode}`}) before SessionStart handshake completed.`), { code: 'handshake-failed' });
    }
    if (existsSync(handshakeFile)) {
      try {
        const receipt = JSON.parse(readFileSync(handshakeFile, 'utf8'));
        if (receipt.runId === runId && receipt.nonce === nonce && String(receipt.policyVersion) === String(policyVersion)) {
          return receipt;
        }
      } catch {}
    }
    await new Promise(r => setTimeout(r, 50));
  }
  throw Object.assign(new Error(`Timed out after ${timeoutMs}ms waiting for Claude SessionStart handshake gate.`), { code: 'handshake-timeout' });
}

function summarizeToolTarget(name, input) {
  if (!input || typeof input !== 'object') return '';
  if (name === 'Bash') return String(input.command || '').slice(0, 120);
  if (input.file_path || input.notebook_path || input.target_file) return String(input.file_path || input.notebook_path || input.target_file);
  if (input.path) return String(input.path);
  if (input.pattern) return `${input.pattern}${input.path ? ` @ ${input.path}` : ''}`;
  if (input.query) return String(input.query).slice(0, 120);
  if (input.url) return String(input.url).slice(0, 120);
  return '';
}

const GUARDRAIL_DENIAL_RE = /(?:Tensa|agy-subagents) guardrail|denied by your permission settings/i;
const MAIN_SCOPE = '__main__';
const MIN_SPEED_GEN_MS = 400;

/**
 * Pure, clock-injectable parser for Claude Code `--output-format stream-json --include-partial-messages`
 * frames (`stream_event` / `assistant` / `user` / `result`). Owns:
 * - exact per-message usage (message_start / message_delta / assistant / result) + throttled live
 *   output-token estimate (chars / 4) while a long block (e.g. Write JSON) is still streaming;
 * - real LLM generation windows (first content block -> message_stop, union across scopes), so local
 *   tool execution and queueing are excluded from `speedTps`, while tool-JSON generation is included;
 * - stable item ids: blocks streamed via `stream_event` are finalized in place on `content_block_stop`
 *   and the follow-up single-block `assistant` frames reuse those ids (never a duplicate `:0` copy).
 * The caller handles init and retries. Compaction status and boundaries share this parser.
 */
/**
 * Prompt-cache TTL for one Claude run. Single-turn work (`oneShot` / `ephemeral`) never re-reads a 1h
 * cache, so it defaults to the cheaper 5m write unless the caller pinned a TTL explicitly
 * (`startFingerprint.explicitCacheTtl` / legacy `cacheTtlExplicit`). Multi-turn sessions keep the
 * frozen fingerprint value (default 'native-1h').
 */
export function resolveClaudeCacheTtl({ startFingerprint, oneShot = false, ephemeral = false } = {}) {
  const fp = startFingerprint || {};
  const explicit = fp.explicitCacheTtl === true || fp.cacheTtlExplicit === true;
  if ((oneShot === true || ephemeral === true) && !explicit) return '5m';
  return fp.cacheTtl || 'native-1h';
}

export function adjustClaudeCost(rawCost, priorCost) {
  if (rawCost === null || !priorCost || rawCost < priorCost) return rawCost;
  return Number((rawCost - priorCost).toFixed(6));
}

export function createClaudeStreamParser({
  now = () => Date.now(),
  runStartedAt,
  initialModel = '',
  windowEnv = process.env,
  effectiveCwd = '',
  resolveWindows = () => ({ contextWindow: null, compactWindow: null, compactSource: '' }),
  adjustCost = raw => raw,
  onEvent = () => {},
  onUsage = () => {},
  onStatusLine = () => {},
  deltaFlushMs = 65,
  estimateThrottleMs = 1000,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = t => clearTimeout(t)
} = {}) {
  const startedAt = Number.isFinite(runStartedAt) ? runStartedAt : now();
  const state = {
    requestedModel: initialModel,
    observedModel: initialModel,
    observedContextWindow: null,
    compactObserved: false,
    finalResultText: '',
    lastAssistantText: '',
    lastResultMsg: null,
    successfulToolCalls: 0,
    guardrailDeniedCalls: 0,
    consecutiveGuardrailDenials: 0,
    deniedToolTargets: new Set()
  };

  const setObservedModel = model => {
    if (typeof model !== 'string' || !model || isSyntheticModelName(model)) return;
    if (state.observedModel !== model) state.observedContextWindow = null;
    state.observedModel = model;
  };
  const reportTool = (name, target) => {
    if (compaction.active) return;
    const verb = { Bash: '正在运行命令', Read: '正在读取', Edit: '正在编辑', Write: '正在写入', MultiEdit: '正在编辑' }[name];
    const label = verb || `正在调用 ${name || '工具'}`;
    const hint = target.replace(/\s+/g, ' ').trim().slice(0, 120);
    onStatusLine(hint ? `${label}${name === 'Bash' ? ': ' : ' '}${hint}` : `${label}…`, 'running');
  };

  const toolCalls = new Map();
  const activeToolIntervals = new Map(); // only used for the no-stream_event fallback speed path
  let totalToolMs = 0;

  const streamBlocks = new Map(); // `${mid}:${index}` -> { type, text, itemId, done, claimed, ... }
  const streamMsgByScope = new Map(); // parent_tool_use_id scope -> current message id
  const assistantSeq = new Map(); // mid -> ordinal of the next block seen in assistant frames
  const assistantFrames = new Map(); // mid -> fingerprints of rendered frames
  const assistantOnlyBlocks = new Map(); // mid -> blocks waiting for their streamed counterpart

  const usageByMessage = new Map();
  const exactOutMids = new Set(); // message_delta delivered the real output_tokens for this message
  const streamChars = new Map(); // mid -> streamed chars (text + thinking + tool JSON) awaiting exact usage
  let lastEstimateAt = 0;
  const compaction = createCompactionTracker({ onEvent, onStatusLine, idScope: 'uuid' });
  let lastContextTokens = null;
  let lastUsage = null;
  let observedTtl = '';

  let sawStream = false;
  const genOpen = new Map(); // scope -> start ts (union of concurrently generating scopes)
  let genUnionStart = 0;
  let totalGenMs = 0;

  const openGen = scope => {
    if (genOpen.has(scope)) return;
    const t = now();
    genOpen.set(scope, t);
    if (genOpen.size === 1) genUnionStart = t;
  };
  const closeGen = scope => {
    if (!genOpen.delete(scope)) return;
    if (genOpen.size === 0 && genUnionStart) {
      totalGenMs += Math.max(0, now() - genUnionStart);
      genUnionStart = 0;
    }
  };
  const closeAllGen = () => {
    if (genUnionStart) totalGenMs += Math.max(0, now() - genUnionStart);
    genUnionStart = 0;
    genOpen.clear();
  };
  const genMsNow = () => (sawStream
    ? totalGenMs + (genUnionStart ? Math.max(0, now() - genUnionStart) : 0)
    : Math.max(0, now() - startedAt - totalToolMs));

  const sumUsage = () => {
    let inp = 0, cr = 0, cc = 0, out = 0;
    for (const u of usageByMessage.values()) {
      inp += u.inp;
      cr += u.cr;
      cc += u.cc;
      out += u.out;
    }
    return { inp, cr, cc, out };
  };
  // Live-only extra output tokens for messages whose exact message_delta has not arrived yet
  const estimateExtra = () => {
    let extra = 0;
    for (const [mid, chars] of streamChars.entries()) {
      if (exactOutMids.has(mid) || chars <= 0) continue;
      const reported = usageByMessage.get(mid)?.out || 0;
      extra += Math.max(0, Math.max(reported, Math.ceil(chars / 4)) - reported);
    }
    return extra;
  };

  const emitUsage = ({ contextTokens, inputTokens, cacheReadTokens, cacheCreateTokens, outputTokens, cacheTtlLabel, costUsd, usageSource = 'reported' }) => {
    const winInfo = resolveWindows(claudeWindowModel(state.requestedModel, state.observedModel), {
      runtimeWindow: state.observedContextWindow,
      compactObserved: state.compactObserved
    }) || {};
    const genMs = genMsNow();
    const out = Number(outputTokens) || 0;
    const speedTps = out > 0 && genMs >= MIN_SPEED_GEN_MS ? Math.round((out / (genMs / 1000)) * 10) / 10 : null;
    try {
      const res = onUsage({
        model: state.observedModel,
        contextTokens: contextTokens ?? null,
        windowSource: winInfo.windowSource,
        contextWindow: winInfo.contextWindow ?? null,
        compactWindow: winInfo.compactWindow ?? null,
        compactEnabled: winInfo.compactEnabled ?? null,
        compactSource: winInfo.compactSource ?? '',
        inputTokens: inputTokens || 0,
        cacheReadTokens: cacheReadTokens || 0,
        cacheCreateTokens: cacheCreateTokens || 0,
        outputTokens: out,
        cacheTtl: cacheTtlLabel || '',
        costUsd: costUsd ?? null,
        speedTps,
        genMs,
        // 'estimated' while streamed output is still partly char-estimated; 'reported' once every
        // counted token comes from the API usage frames.
        usageSource,
        lastUsage
      });
      res?.catch?.(() => {});
    } catch {}
  };
  const emitTotals = () => {
    const t = sumUsage();
    const extra = estimateExtra();
    emitUsage({
      contextTokens: lastContextTokens,
      inputTokens: t.inp,
      cacheReadTokens: t.cr,
      cacheCreateTokens: t.cc,
      outputTokens: t.out + extra,
      cacheTtlLabel: observedTtl,
      usageSource: extra > 0 ? 'estimated' : 'reported'
    });
  };

  const mergeUsage = (mid, u, isMainChain) => {
    if (!mid || !u) return;
    const prev = usageByMessage.get(mid) || { inp: 0, cr: 0, cc: 0, out: 0 };
    const next = {
      inp: Math.max(prev.inp, Number(u.input_tokens || 0)),
      cr: Math.max(prev.cr, Number(u.cache_read_input_tokens || 0)),
      cc: Math.max(prev.cc, Number(u.cache_creation_input_tokens || 0)),
      out: Math.max(prev.out, Number(u.output_tokens || 0))
    };
    usageByMessage.set(mid, next);
    if (isMainChain) {
      lastUsage = { inputTokens: next.inp, cacheReadTokens: next.cr, cacheCreateTokens: next.cc, outputTokens: next.out };
    }
    if (u.cache_creation) {
      if (Number(u.cache_creation.ephemeral_1h_input_tokens || 0) > 0) observedTtl = '1h';
      else if (Number(u.cache_creation.ephemeral_5m_input_tokens || 0) > 0) observedTtl = '5m';
    }
    // Only the main chain drives the context ring; sub-agent (Task) messages never overwrite it
    if (isMainChain && next.inp + next.cr + next.cc > 0) lastContextTokens = next.inp + next.cr + next.cc;
  };

  const deltaPending = new Map(); // itemId -> { type, text }
  let deltaFlushTimer = null;
  const flushStreamDeltas = () => {
    if (deltaFlushTimer) {
      clearTimer(deltaFlushTimer);
      deltaFlushTimer = null;
    }
    for (const [itemId, item] of deltaPending.entries()) {
      onEvent({ itemId, type: item.type, status: 'running', payload: { text: item.text } });
    }
    deltaPending.clear();
  };
  const queueStreamDelta = (itemId, type, text) => {
    deltaPending.set(itemId, { type, text });
    if (!deltaFlushTimer) {
      deltaFlushTimer = setTimer(flushStreamDeltas, deltaFlushMs);
      if (typeof deltaFlushTimer?.unref === 'function') deltaFlushTimer.unref();
    }
  };

  const currentMid = scope => {
    let mid = streamMsgByScope.get(scope);
    if (!mid) {
      mid = `msg_${now()}`;
      streamMsgByScope.set(scope, mid);
    }
    return mid;
  };

  const finalizeStreamBlock = (entry, isMainChain, text) => {
    if (text != null) entry.text = text;
    deltaPending.delete(entry.itemId); // never let a queued "running" delta resurrect a finished block
    entry.done = true;
    if (entry.type === 'thinking') {
      onEvent({ itemId: entry.itemId, type: 'thinking_done', status: 'done', payload: { text: entry.text } });
    } else {
      if (isMainChain && entry.text.trim()) state.lastAssistantText = entry.text;
      onEvent({ itemId: entry.itemId, type: 'text_done', status: 'done', payload: { text: entry.text } });
    }
  };

  // Match an assistant-frame block to the stream block that already rendered it (same mid + type)
  const claimStreamBlock = (mid, type, text) => {
    const prefix = `${mid}:`;
    const candidates = [];
    for (const [key, entry] of streamBlocks.entries()) {
      if (key.startsWith(prefix) && entry.type === type && !entry.claimed
          && (!entry.deferred || entry.text === text)) candidates.push(entry);
    }
    if (!candidates.length) return null;
    const exact = candidates.find(c => c.text === text);
    const picked = exact || candidates.sort((a, b) => a.index - b.index)[0];
    picked.claimed = true;
    if (picked.deferred) {
      const prior = assistantOnlyBlocks.get(mid)?.find(block => !block.matched && block.type === type && block.text === text);
      if (prior) {
        prior.matched = true;
        picked.itemId = prior.itemId;
        picked.done = true;
      }
    }
    return picked;
  };

  const handleStreamEvent = msg => {
    const ev = msg.event;
    sawStream = true;
    const isMainChain = msg.parent_tool_use_id == null;
    const scope = isMainChain ? MAIN_SCOPE : String(msg.parent_tool_use_id);

    if (ev.type === 'message_start') {
      closeGen(scope);
      const mid = ev.message?.id || `msg_${now()}`;
      streamMsgByScope.set(scope, mid);
      streamChars.delete(mid);
      if (isMainChain) setObservedModel(ev.message?.model);
      if (ev.message?.usage) {
        mergeUsage(mid, ev.message.usage, isMainChain);
        emitTotals();
      }
      return;
    }

    if (ev.type === 'content_block_start') {
      openGen(scope);
      const mid = currentMid(scope);
      const idx = ev.index ?? 0;
      const blk = ev.content_block || {};
      const key = `${mid}:${idx}`;
      if (streamBlocks.has(key)) return;
      if (blk.type === 'thinking' || blk.type === 'text') {
        const isThinking = blk.type === 'thinking';
        const text = (isThinking ? blk.thinking : blk.text) || '';
        const prior = assistantOnlyBlocks.get(mid) || [];
        const deferred = prior.some(block => !block.matched && block.type === blk.type);
        const preferredId = `${isThinking ? 'think' : 'text'}:${key}`;
        const itemId = prior.some(block => block.itemId === preferredId) ? `${preferredId}:s` : preferredId;
        streamBlocks.set(key, { type: blk.type, text, itemId, index: idx, done: false, claimed: false, deferred });
        if (!deferred) onEvent({ itemId, type: isThinking ? 'thinking_delta' : 'text_delta', status: 'running', payload: { text } });
      } else if (blk.type === 'tool_use') {
        const tid = blk.id || `tool_${key}`;
        const argsFields = claudeToolArgsFields(blk.input || {});
        const input = argsFields.args;
        const target = summarizeToolTarget(blk.name, input);
        streamBlocks.set(key, { type: 'tool_use', id: tid, name: blk.name, partialJson: '', index: idx, done: false, claimed: false });
        // startedAt stays 0 until the tool JSON is fully generated (content_block_stop / assistant frame)
        if (toolCalls.has(tid)) return;
        toolCalls.set(tid, { id: tid, name: blk.name, input, argsFields, target, startedAt: 0 });
        reportTool(blk.name, target);
        onEvent({
          itemId: `tool:${tid}`,
          type: 'tool_call',
          status: 'running',
          payload: { toolId: tid, name: blk.name, target, ...argsFields }
        });
      }
      return;
    }

    if (ev.type === 'content_block_delta') {
      openGen(scope);
      const mid = currentMid(scope);
      const idx = ev.index ?? 0;
      const key = `${mid}:${idx}`;
      const entry = streamBlocks.get(key);
      if (entry?.done) return;
      const delta = ev.delta || {};
      let chunk = '';
      if (entry && delta.type === 'thinking_delta' && delta.thinking) {
        chunk = delta.thinking;
        entry.text += chunk;
        if (!entry.deferred) queueStreamDelta(entry.itemId, 'thinking_delta', entry.text);
      } else if (entry && delta.type === 'text_delta' && delta.text) {
        chunk = delta.text;
        entry.text += chunk;
        if (!entry.deferred) queueStreamDelta(entry.itemId, 'text_delta', entry.text);
      } else if (delta.type === 'input_json_delta' && delta.partial_json) {
        chunk = delta.partial_json;
        if (entry) entry.partialJson += chunk;
      }
      if (chunk && !exactOutMids.has(mid)) {
        streamChars.set(mid, (streamChars.get(mid) || 0) + chunk.length);
        const t = now();
        if (t - lastEstimateAt >= estimateThrottleMs) {
          lastEstimateAt = t;
          emitTotals();
        }
      }
      return;
    }

    if (ev.type === 'content_block_stop') {
      const mid = streamMsgByScope.get(scope);
      if (!mid) return;
      const entry = streamBlocks.get(`${mid}:${ev.index ?? 0}`);
      if (!entry || entry.done) return;
      if (entry.type === 'thinking' || entry.type === 'text') {
        const prior = entry.deferred && assistantOnlyBlocks.get(mid)?.find(block =>
          !block.matched && block.type === entry.type && block.text === entry.text
        );
        if (prior) {
          prior.matched = true;
          entry.itemId = prior.itemId;
          entry.done = true;
          entry.claimed = true;
        } else {
          finalizeStreamBlock(entry, isMainChain);
        }
      } else if (entry.type === 'tool_use') {
        entry.done = true;
        const t = now();
        const tc = toolCalls.get(entry.id);
        if (tc) {
          if (!tc.startedAt) tc.startedAt = t;
          if (entry.partialJson) {
            let input;
            try { input = sanitizeToolArgs(JSON.parse(entry.partialJson)).value; } catch {}
            if (input) {
              const target = summarizeToolTarget(entry.name, input);
              if (target !== tc.target) reportTool(entry.name, target);
              tc.target = target;
            }
          }
        }
        if (!activeToolIntervals.has(entry.id)) activeToolIntervals.set(entry.id, t);
      }
      return;
    }

    if (ev.type === 'message_delta') {
      const mid = streamMsgByScope.get(scope);
      if (mid && ev.usage) {
        mergeUsage(mid, ev.usage, isMainChain);
        if (ev.usage.output_tokens != null) {
          exactOutMids.add(mid);
          streamChars.delete(mid);
        }
        emitTotals();
      }
      return;
    }

    if (ev.type === 'message_stop') {
      const mid = streamMsgByScope.get(scope);
      closeGen(scope);
      if (mid) streamChars.delete(mid);
      emitTotals();
    }
  };

  const handleAssistant = msg => {
    flushStreamDeltas();
    const m = msg.message;
    const isMainChain = msg.parent_tool_use_id == null;
    const scope = isMainChain ? MAIN_SCOPE : String(msg.parent_tool_use_id);
    const mid = m.id || streamMsgByScope.get(scope) || `msg_${now()}`;
    if (isMainChain) setObservedModel(m.model);

    const frames = assistantFrames.get(mid) || new Set();
    if (Array.isArray(m.content)) {
      const blocks = m.content.map(block => [block.type, block.text ?? block.thinking ?? block.id ?? block.name, block.input]);
      const fingerprint = createHash('sha256').update(JSON.stringify(blocks)).digest('hex');
      if (frames.has(fingerprint)) {
        if (m.usage) {
          mergeUsage(mid, m.usage, isMainChain);
          emitTotals();
        }
        return;
      }
      frames.add(fingerprint);
      assistantFrames.set(mid, frames);
      for (const blk of m.content) {
        const seq = assistantSeq.get(mid) || 0;
        assistantSeq.set(mid, seq + 1);
        if (blk.type === 'thinking' || blk.type === 'text') {
          const isThinking = blk.type === 'thinking';
          const text = (isThinking ? blk.thinking : blk.text) || '';
          const streamed = claimStreamBlock(mid, blk.type, text);
          if (streamed) {
            // Already rendered via stream_event: finalize in place (or refresh if the text changed)
            if (!streamed.done || streamed.text !== text) finalizeStreamBlock(streamed, isMainChain, text);
            else if (!isThinking && isMainChain && text.trim()) state.lastAssistantText = text;
            continue;
          }
          // Non-streamed fallback: per-message ordinal (avoid colliding with any streamed key)
          let key = `${mid}:${seq}`;
          if (streamBlocks.has(key)) key = `${mid}:a${seq}`;
          const itemId = `${isThinking ? 'think' : 'text'}:${key}`;
          const entries = assistantOnlyBlocks.get(mid) || [];
          entries.push({ type: blk.type, text, itemId, matched: false });
          assistantOnlyBlocks.set(mid, entries);
          finalizeStreamBlock({ type: blk.type, text, itemId }, isMainChain);
        } else if (blk.type === 'tool_use') {
          const tid = blk.id || `tool_${mid}:${seq}`;
          const argsFields = claudeToolArgsFields(blk.input || {});
          const safeArgs = argsFields.args;
          const target = summarizeToolTarget(blk.name, safeArgs);
          const prev = toolCalls.get(tid);
          const t = now();
          // Tool execution starts once its JSON is complete -> never count model JSON generation as tool time
          toolCalls.set(tid, { id: tid, name: blk.name, input: safeArgs, argsFields, target, startedAt: prev?.startedAt || t });
          if (!activeToolIntervals.has(tid)) activeToolIntervals.set(tid, t);
          if (!prev || prev.target !== target) reportTool(blk.name, target);
          onEvent({
            itemId: `tool:${tid}`,
            type: 'tool_call',
            status: 'running',
            payload: { toolId: tid, name: blk.name, target, ...argsFields }
          });
        }
      }
    }

    if (m.usage) {
      mergeUsage(mid, m.usage, isMainChain);
      emitTotals();
    }
  };

  const countedToolResults = new Map();
  function recordToolOutcome({ id, denied, isError, name, target }) {
    const previous = id && countedToolResults.get(id);
    if (previous && !(denied && previous === 'error')) return;
    if (id) countedToolResults.set(id, denied ? 'denied' : isError ? 'error' : 'success');
    if (!denied) {
      if (!isError) state.successfulToolCalls++;
      state.consecutiveGuardrailDenials = 0;
      return;
    }
    state.guardrailDeniedCalls++;
    state.consecutiveGuardrailDenials++;
    if (state.deniedToolTargets.size >= 5) return;
    const label = [name, target].filter(Boolean).join(' ') || '未知工具';
    state.deniedToolTargets.add(redactText(label).replace(/\s+/g, ' ').slice(0, 160));
  }

  const handleUser = msg => {
    for (const blk of msg.message.content) {
      if (blk.type !== 'tool_result') continue;
      const tid = blk.tool_use_id;
      const startedTool = activeToolIntervals.get(tid);
      if (startedTool) {
        totalToolMs += Math.max(0, now() - startedTool);
        activeToolIntervals.delete(tid);
      }
      const tc = toolCalls.get(tid) || { id: tid, name: 'tool', input: {}, target: '' };
      let rawOut = '';
      if (typeof blk.content === 'string') {
        rawOut = blk.content;
      } else if (Array.isArray(blk.content)) {
        rawOut = blk.content.map(c => c.text || JSON.stringify(c)).join('\n');
      }
      const safeOut = truncateHeadTail(redactText(rawOut), claudeToolOutputLimit(tc.name));
      const isError = Boolean(blk.is_error);
      recordToolOutcome({
        id: tid, isError, denied: isError && GUARDRAIL_DENIAL_RE.test(rawOut),
        name: tc.name, target: tc.target || (['Grep', 'Glob'].includes(tc.name) ? effectiveCwd : '')
      });
      if (!tid) continue;

      let classification = null;
      if (tc.name === 'Bash') {
        let exitCode = isError ? 1 : 0;
        const ecMatch = rawOut.match(/Exit code\s+(\d+)/i);
        if (ecMatch) exitCode = Number(ecMatch[1]);
        classification = classifyCommandDisplay({
          command: tc.input?.command || '',
          exitCode,
          stderr: isError ? rawOut : '',
          output: rawOut,
          cwd: effectiveCwd,
          timedOut: /timed out|timeout/i.test(rawOut) && isError,
          denied: /(?:Tensa|agy-subagents) guardrail|blocked|permission denied/i.test(rawOut) && isError
        });
      }

      const cardStatus = classification ? classification.displayState : (isError ? 'error' : 'ok');
      onEvent({
        itemId: `tool:${tid}`,
        type: 'tool_call_update',
        status: cardStatus,
        payload: {
          toolId: tid,
          name: tc.name,
          target: tc.target,
          ...(tc.argsFields || claudeToolArgsFields(tc.input)),
          output: safeOut.text,
          truncated: safeOut.truncated,
          isError,
          ...(classification ? { classification } : {}),
          durationMs: tc.startedAt ? now() - tc.startedAt : null
        }
      });
    }
  };

  const handleResult = msg => {
    state.lastResultMsg = msg;
    closeAllGen();
    streamChars.clear();
    if (typeof msg.result === 'string' && msg.result.trim()) {
      state.finalResultText = msg.result;
    }
    // Prefer matching primary observedModel in modelUsage (do NOT overwrite Opus 1M with auxiliary Haiku 200K!)
    if (msg.modelUsage && typeof msg.modelUsage === 'object') {
      const primary = claudeWindowModel(state.requestedModel, state.observedModel);
      const usage = claudePrimaryUsage(msg.modelUsage, primary, parseEnvBool(windowEnv.CLAUDE_CODE_DISABLE_1M_CONTEXT));
      const win = Number(usage?.contextWindow);
      state.observedContextWindow = Number.isSafeInteger(win) && win > 0 ? win : null;
    }
    if (msg.usage || typeof msg.total_cost_usd === 'number') {
      const u = msg.usage || {};
      if (u.cache_creation?.ephemeral_1h_input_tokens > 0) observedTtl = '1h';
      else if (u.cache_creation?.ephemeral_5m_input_tokens > 0) observedTtl = '5m';
      const rawCost = typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : null;
      const totals = sumUsage();
      emitUsage({
        contextTokens: lastContextTokens,
        inputTokens: Number(u.input_tokens ?? totals.inp),
        cacheReadTokens: Number(u.cache_read_input_tokens ?? totals.cr),
        cacheCreateTokens: Number(u.cache_creation_input_tokens ?? totals.cc),
        outputTokens: Number(u.output_tokens ?? totals.out),
        cacheTtlLabel: observedTtl,
        costUsd: adjustCost(rawCost),
        usageSource: 'reported'
      });
    }
  };

  function processMessage(msg) {
    if (!msg || typeof msg !== 'object') return false;
    const main = msg.parent_tool_use_id == null;
    if (main && msg.type === 'result') compaction.reset();
    if (msg.type === 'system' && main) {
      if (msg.subtype === 'api_retry') {
        compaction.reset();
        return true;
      }
      if (msg.subtype === 'status') {
        if (msg.status === 'compacting') compaction.start();
        else if (msg.status == null) compaction.resume();
        return true;
      }
      if (msg.subtype === 'compact_boundary') {
        state.compactObserved = true;
        compaction.complete(msg.uuid, msg.compact_metadata ?? {}, msg.timestamp ?? '');
        return true;
      }
    }
    if (main && ['stream_event', 'assistant', 'user'].includes(msg.type)) compaction.resume();
    if (msg.type === 'stream_event' && msg.event) { handleStreamEvent(msg); return true; }
    if (msg.type === 'assistant' && msg.message) { handleAssistant(msg); return true; }
    if (msg.type === 'user' && Array.isArray(msg.message?.content)) { handleUser(msg); return true; }
    if (msg.type === 'system' && msg.subtype === 'permission_denied') {
      const id = msg.tool_use_id;
      const tc = toolCalls.get(id);
      const name = tc?.name || msg.tool_name;
      const target = tc?.target || summarizeToolTarget(name, claudeToolArgsFields(msg.tool_input).args)
        || (typeof msg.message === 'string' ? msg.message : '') || effectiveCwd;
      recordToolOutcome({ id, denied: true, isError: true, name, target });
      return true;
    }
    if (msg.type === 'result') { handleResult(msg); return true; }
    return false;
  }

  return {
    state,
    processMessage,
    flush: flushStreamDeltas,
    dispose() {
      if (deltaFlushTimer) clearTimer(deltaFlushTimer);
      deltaFlushTimer = null;
      deltaPending.clear();
    },
    markCompactObserved() { state.compactObserved = true; },
    setObservedModel,
    getGenMs: genMsNow
  };
}

export function resolveClaudeHandshakeTimeoutMs({
  baseMs = LIMITS.CLAUDE_HANDSHAKE_TIMEOUT_MS,
  maxMs = LIMITS.CLAUDE_HANDSHAKE_MAX_TIMEOUT_MS,
  load1 = loadavg()[0],
  cpus = availableParallelism()
} = {}) {
  const base = Number.isFinite(baseMs) && baseMs > 0 ? baseMs : LIMITS.CLAUDE_HANDSHAKE_TIMEOUT_MS;
  const cap = Number.isFinite(maxMs) && maxMs >= base ? maxMs : Math.max(base, LIMITS.CLAUDE_HANDSHAKE_MAX_TIMEOUT_MS);
  const safeCpus = Number.isFinite(cpus) && cpus > 0 ? cpus : 1;
  const scale = Number.isFinite(load1) && load1 > safeCpus ? load1 / safeCpus : 1;
  return Math.min(cap, Math.max(base, Math.round(base * scale)));
}

export function createClaudeBackend({ paths = getDataPaths(), claudeBin: configuredBin, pluginRoot = getPluginRoot(), handshakeTimeoutMs } = {}) {
  const findBin = () => configuredBin === undefined ? resolveClaudeCommand() : asExecutableCommand(configuredBin);
  const guardScriptPath = resolveHookGuardPath(pluginRoot);
  // Pin expected hook-guard SHA-256 once at daemon startup so mid-run tampering is always detected!
  const pinnedGuardSha = existsSync(guardScriptPath) ? sha256File(guardScriptPath) : '';

  const minimum = '2.1.259';
  let cached;
  async function probe({ refresh = true, executable = findBin(), settings } = {}) {
    const claudeBin = executable?.command;
    if (!claudeBin || !existsSync(claudeBin)) {
      return { available: false, error: 'claude CLI binary not found in standard paths' };
    }
    try {
      const stat = statSync(claudeBin);
      const key = JSON.stringify([claudeBin, executable.prefixArgs, stat.dev, stat.ino, stat.mtimeMs, stat.size]);
      if (!refresh && cached?.key === key) return cached.result;
      const version = await new Promise((resolveVer, rejectVer) => {
        const child = execFile(claudeBin, [...executable.prefixArgs, '--version'], {
          env: buildSanitizedChildEnv({}, process.env, resolveBackendEnvPolicy(settings, 'claude')),
          encoding: 'utf8', timeout: 4000
        }, (err, stdout) => {
          if (err) rejectVer(err);
          else resolveVer(String(stdout || '').trim());
        });
        child.stdin?.end();
      });
      const semver = parseSemver(version);
      const permissionPromptsNone = meetsMinVersion(semver, minimum);
      const warnings = permissionPromptsNone ? [] : [
        `Claude Code ${semver} 缺少 --permission-prompts none 支持，请升级到 ${minimum} 或更高版本。`
      ];
      const result = { available: true, bin: claudeBin, version, semver, capabilities: { permissionPromptsNone }, warnings };
      if (semver) cached = { key, result };
      return result;
    } catch (err) {
      return { available: false, bin: claudeBin, ...(err?.killed && { timedOut: true }), error: err?.message || String(err) };
    }
  }

  return {
    name: 'claude',
    probe: settings => probe({ settings }),

    /** Free: `/usage` starts no turn. Without the user's settings none of their hooks run. */
    readAccountLimits(settings, { signal = null, timeoutMs = 20_000 } = {}) {
      const executable = findBin();
      if (!executable?.command || !existsSync(executable.command)) return { ok: false, code: 'not-supported' };
      return new Promise(resolve => {
        const child = execFile(executable.command, [...executable.prefixArgs, '-p', '/usage', '--output-format', 'json',
          '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence'], {
          cwd: homedir(), env: buildSanitizedChildEnv(buildSubagentRecursionEnv('', 1), process.env, resolveBackendEnvPolicy(settings, 'claude')),
          encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 512 * 1024, ...(signal && { signal })
        }, (error, stdout) => {
          let rateLimits = null;
          try { rateLimits = parseClaudeUsage(JSON.parse(stdout).result); } catch { /* said below */ }
          resolve(rateLimits ? { ok: true, rateLimits } : { ok: false, code: error?.killed ? 'probe-timeout' : error ? 'probe-failed' : 'invalid-response' });
        });
        child.stdin?.end();
      });
    },

    async execute(ctx) {
      const executable = findBin();
      const claudeBin = executable?.command;
      const {
        runId, sessionId, isResume, isFork, forkFromBackendSessionId,
        prompt, systemPrompt, cwd, effectiveCwd, worktreePath,
        model, effort, permission, backendSessionId, startFingerprint,
        priorTotals, oneShot, ephemeral, allowWebSearch, signal, modelWindows, settings,
        registerAbortHandler, onProcessLaunched, onBackendSessionId,
        onEvent, onStatusLine, onUsage
      } = ctx;

      assertRunNotAborted(signal);
      if (!claudeBin || !existsSync(claudeBin)) {
        throw Object.assign(new Error('Claude CLI binary not found; install Claude Code first.'), { code: 'claude-not-found' });
      }

      const info = await probe({ refresh: false, executable, settings });
      assertRunNotAborted(signal);
      if (info.capabilities?.permissionPromptsNone === false) {
        throw Object.assign(new Error(info.warnings[0]), { code: 'claude-version-too-old' });
      }

      // Strictly respect frozen startFingerprint values on resume!
      const fp = startFingerprint || {};
      const excludeDynamic = fp.excludeDynamicSystemPrompt !== false;
      const strictSeatbelt = Boolean(fp.strictSeatbelt);
      const autoCompactWindow = fp.autoCompactWindow || settings?.platforms?.claude?.autoCompactWindow || 500_000;
      const cacheTtl = resolveClaudeCacheTtl({ startFingerprint: fp, oneShot, ephemeral });
      const mcpProfile = fp.mcpProfile || 'minimal';
      const resolvedHandshakeMs = Number.isFinite(handshakeTimeoutMs) && handshakeTimeoutMs > 0
        ? handshakeTimeoutMs
        : resolveClaudeHandshakeTimeoutMs();

      const runAttempt = async (activeBackendSessionId) => {
      if (!['read-only', 'workspace-write', 'workspace-exec', 'full-access'].includes(permission)) {
        throw Object.assign(new Error(`Unsupported Claude permission: ${permission}`), { code: 'invalid-permission' });
      }
      assertWebSearchPolicy('claude', permission, allowWebSearch);
      const runtime = prepareClaudeRunRuntime({
        mcpProfile,
        paths,
        pluginRoot,
        pinnedGuardSha,
        runId,
        sessionId,
        permission,
        cwd,
        effectiveCwd,
        worktreePath,
        strictSeatbelt,
        allowWebSearch
      });

      const cleanupRunRuntime = () => {
        try { rmSync(runtime.runRuntimeDir, { recursive: true, force: true }); } catch {}
      };
      try {

      const args = [
        '-p',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--permission-prompts', 'none',
        '--strict-mcp-config', '--mcp-config', runtime.emptyMcpPath,
        '--setting-sources', 'user'
      ];

      if (excludeDynamic) {
        args.push('--exclude-dynamic-system-prompt-sections');
      }
      if (ephemeral) {
        args.push('--no-session-persistence');
      }

      const appendPrompt = systemPrompt?.trim()
        ? `${UNATTENDED_APPEND_PROMPT}\n\n${systemPrompt.trim()}`
        : UNATTENDED_APPEND_PROMPT;
      args.push('--append-system-prompt', appendPrompt);

      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);

      if (isFork && forkFromBackendSessionId) {
        args.push('--resume', forkFromBackendSessionId, '--fork-session');
      } else if (isResume && activeBackendSessionId) {
        args.push('--resume', activeBackendSessionId);
      } else if (activeBackendSessionId && !ephemeral) {
        args.push('--session-id', activeBackendSessionId);
      }

      if (permission === 'read-only') {
        const tools = allowWebSearch === true ? 'Read,Glob,Grep,WebSearch,WebFetch' : 'Read,Glob,Grep';
        args.push('--restricted', '--tools', tools, '--permission-mode', 'dontAsk', '--settings', runtime.settingsFile);
        if (allowWebSearch === true) args.push('--allowedTools', 'WebSearch,WebFetch');
      } else if (permission === 'workspace-write') {
        args.push(
          '--restricted',
          '--tools', 'Read,Glob,Grep,Write,Edit,MultiEdit,NotebookEdit',
          '--permission-mode', 'acceptEdits',
          '--settings', runtime.settingsFile
        );
      } else if (permission === 'workspace-exec' || permission === 'full-access') {
        args.push('--permission-mode', 'bypassPermissions', '--settings', runtime.settingsFile);
      } else {
        throw Object.assign(new Error(`Unsupported Claude permission: ${permission}`), { code: 'invalid-permission' });
      }

      // Sanitized child env: strips ALL ANTIGRAVITY_* secrets and does NOT expose policy paths!
      const env = buildSanitizedChildEnv({
        ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
        BASH_DEFAULT_TIMEOUT_MS: String(LIMITS.BASH_TIMEOUT_MS),
        BASH_MAX_TIMEOUT_MS: String(LIMITS.BASH_TIMEOUT_MS),
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(autoCompactWindow),
        ...buildSubagentRecursionEnv(runId, 1),
        ...(fp.memoryIsolated === true && { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' })
      }, process.env, resolveBackendEnvPolicy(settings, 'claude'));
      if (cacheTtl === '5m') {
        env.CLAUDE_CODE_PROMPT_CACHE_TTL = '5m';
      }

      onStatusLine('正在启动 Claude Code 进程…', 'running');
      if (signal?.aborted) {
        cleanupRunRuntime();
        assertRunNotAborted(signal);
      }
      const runStartedAt = Date.now();
      const proc = spawn(claudeBin, [...executable.prefixArgs, ...args], {
        cwd: effectiveCwd,
        env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
      proc.stdin.on('error', () => {});

      const cancellation = monitorProcessCancellation(proc, signal, [['SIGINT', 5000], ['SIGTERM', 5000], ['SIGKILL', 2000]]);
      const exit = observeProcessExit(proc, { cancellation });
      const abortProc = cancellation.abort;
      let userCancelled = false;
      registerAbortHandler(() => {
        userCancelled = true;
        return abortProc();
      });

      let failure = null;
      const stopWithError = err => {
        if (failure || signal?.aborted) return;
        failure = err;
        onStatusLine(err.message, 'error');
        void abortProc();
      };
      const watchdog = startBackendWatchdog(resolveBackendTimeouts(settings, 'claude'), kind => {
        const code = kind === 'idle' ? 'claude-idle-timeout' : 'claude-hard-timeout';
        stopWithError(Object.assign(new Error(`Claude ${kind} timeout.`), { code }));
      });

      let stderrTail = '';
      const windowEnv = readClaudeWindowEnv(env);
      const identity = sessionIdBarrier(onBackendSessionId, onEvent, abortProc);
      let sawAuthErrorFrame = false;
      const parser = createClaudeStreamParser({
        runStartedAt,
        initialModel: model,
        windowEnv,
        effectiveCwd,
        resolveWindows: (observedModel, { runtimeWindow, compactObserved }) => modelWindows.resolve('claude',
          observedModel, {
          env: windowEnv,
          runtimeWindow,
          configuredCompactWindow: autoCompactWindow,
          compactObserved
        }),
        adjustCost: rawCost => adjustClaudeCost(rawCost, isResume || isFork ? priorTotals?.costUsd : 0),
        onEvent,
        onStatusLine,
        onUsage: ({ genMs, ...usage }) => onUsage(usage)
      });
      const pState = parser.state;

      const processJsonLine = line => {
        if (!line.trim()) return;
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (!msg || typeof msg.type !== 'string') return;
        watchdog.activity();

        if (msg.type === 'system') {
          if (msg.subtype === 'init') {
            if (msg.model) parser.setObservedModel(msg.model);
            if (isResume && !isFork && activeBackendSessionId && msg.session_id && msg.session_id !== activeBackendSessionId) {
              const mismatchErr = Object.assign(
                new Error(`Claude resumed unexpected session ID: expected "${activeBackendSessionId}", got "${msg.session_id}".`),
                { code: 'claude-session-id-mismatch' }
              );
              identity.fail(mismatchErr);
              stopWithError(mismatchErr);
              return;
            }
            if (msg.session_id && !ephemeral) {
              identity.record(msg.session_id, pState.observedModel);
            }
            onStatusLine(`Claude 已就绪 (${pState.observedModel})`, 'running');
            if (!isResume && !isFork && model && msg.model) {
              const reqFamily = claudeModelFamily(model);
              const obsFamily = claudeModelFamily(pState.observedModel);
              if (reqFamily && obsFamily && reqFamily !== obsFamily) {
                onStatusLine(`模型漂移警告：请求 ${model}，实际运行 ${pState.observedModel}`, 'warning');
              }
            }
          } else if (msg.subtype === 'api_retry' && msg.parent_tool_use_id == null) {
            parser.processMessage(msg);
            onStatusLine(`API 重试中 (${msg.attempt || '?'}): ${msg.error || ''}`, 'retrying');
          } else if (msg.subtype === 'compact_boundary' || msg.subtype === 'status') {
            parser.processMessage(msg);
          } else if (msg.subtype === 'permission_denied') {
            parser.processMessage(msg);
            if (msg.parent_tool_use_id == null) onStatusLine(`权限拦截: ${msg.tool_name || msg.message || ''}`, 'running');
          }
          return;
        }
        // Structured assistant error tag; only the most recent main-chain assistant frame counts
        if (msg.type === 'assistant' && msg.parent_tool_use_id == null) sawAuthErrorFrame = msg.error === 'authentication_failed';
        if (msg.type === 'result') {
          const success = msg.subtype === 'success' && msg.is_error === false && typeof msg.result === 'string';
          const error = msg.is_error === true || String(msg.subtype || '').startsWith('error_');
          if (!success && !error) return;
        }
        parser.processMessage(msg);
      };

      const onStderr = chunk => {
        if (chunk && chunk.trim()) watchdog.activity();
        stderrTail = (stderrTail + chunk).slice(-4000);
      };
      const output = readCliOutput(proc, {
        exit, cancellation, watchdog, onLine: processJsonLine, onStderr, onFrameError: stopWithError, flush: () => parser.flush()
      });

      let promptWritten = false;
      try {
        await onProcessLaunched({ pid: proc.pid, pgid: proc.pid });
        assertRunNotAborted(signal);
        if (runtime.needsHooks) {
          onStatusLine('等待 Claude SessionStart 安全护栏握手…', 'running');
          await waitForHandshakeReceipt({
            handshakeFile: runtime.handshakeFile,
            runId,
            nonce: runtime.handshakeNonce,
            policyVersion: runtime.policyVersion,
            timeoutMs: resolvedHandshakeMs,
            signal,
            proc,
            getSpawnError: () => failure || exit.spawnError
          });
          onStatusLine('安全护栏握手已确认，正在派发任务…', 'running');
        }

        assertRunNotAborted(signal);
        const userFrame = JSON.stringify({
          type: 'user',
          message: { role: 'user', content: prompt }
        }) + '\n';
        promptWritten = true;
        proc.stdin.write(userFrame, 'utf8');
        proc.stdin.end();

        const { outcome } = await output.finished;
        await identity.flush();

        const residualDead = await exit.waitResidualCleanup();
      const cancelled = cancellation.requested ? await abortProc() : null;
        if (!residualDead || cancelled?.status === 'cancel_unconfirmed') {
          return { status: 'cancel_unconfirmed', finalText: pState.finalResultText || pState.lastAssistantText };
        }
        if (outcome?.spawnError) throw outcome.spawnError;
        if (signal?.aborted || userCancelled) {
          return { status: 'interrupted', finalText: pState.finalResultText || pState.lastAssistantText };
        }
        const allDenied = () => {
          if (pState.successfulToolCalls !== 0 || !(pState.guardrailDeniedCalls > 0)) return null;
          const targets = [...pState.deniedToolTargets].join('、');
          return {
            status: 'failed',
            finalText: pState.finalResultText || pState.lastAssistantText,
            errorCode: 'guardrail-all-denied',
            errorMessage: `Claude 工具调用成功 0 次，守卫或权限拒绝 ${pState.guardrailDeniedCalls} 次（当前连续 ${pState.consecutiveGuardrailDenials} 次）。被拦目标：${targets}`
          };
        };
        const terminal = pState.lastResultMsg;
        const terminalIsError = Boolean(terminal && (terminal.is_error === true || terminal.subtype !== 'success'));
        if (failure || outcome?.code !== 0 || terminalIsError) {
          const errorMessage = failure?.message || terminal?.result || stderrTail.trim() || `Claude exited with ${outcome?.code ?? outcome?.signal ?? "unknown status"}`;
          // Only the CLI's own error surfaces are inspected (never model prose from a successful result frame).
          // Prefer structured terminal error text over stderrTail so hook/subprocess logs cannot flip non-auth failures.
          const skipAuthClassify = Boolean(
            (terminal && !terminalIsError) ||
            (terminalIsError && NON_AUTH_TERMINAL_SUBTYPES.has(terminal.subtype))
          );
          const terminalErrorTexts = [
            terminalIsError && typeof terminal.result === 'string' && terminal.result.trim() ? terminal.result : '',
            ...(terminalIsError && Array.isArray(terminal.errors) ? terminal.errors.filter(e => typeof e === 'string' && e.trim()) : [])
          ].filter(Boolean);
          // When sawAuthErrorFrame is set, do not mix earlier transient stderrTail warnings into the exclusion check.
          const usingStderrFallback = terminalErrorTexts.length === 0 && !sawAuthErrorFrame;
          const authTexts = usingStderrFallback ? [stderrTail] : terminalErrorTexts;
          if (!failure && !skipAuthClassify && isClaudeAuthFailure(authTexts, { authErrorFrame: sawAuthErrorFrame })) {
            return {
              status: 'auth_required',
              finalText: pState.finalResultText || pState.lastAssistantText,
              errorCode: 'claude-auth-required',
              errorMessage
            };
          }
          const quotaInfo = !failure && !skipAuthClassify
            ? parseQuotaError('claude', authTexts, { strict: usingStderrFallback })
            : { isQuota: false };
          if (quotaInfo.isQuota) {
            return {
              status: 'failed',
              finalText: pState.finalResultText || pState.lastAssistantText,
              errorCode: 'quota-exceeded',
              errorMessage,
              quotaInfo
            };
          }
          // Sign-in, quota and timeouts have their own remedy. Only then do the refusals explain the failure.
          const denied = !failure && allDenied();
          if (denied) return denied;
          return {
            status: 'failed',
            finalText: pState.finalResultText || pState.lastAssistantText,
            errorCode: failure?.code || 'claude-exit-error',
            errorMessage
          };
        }
        const denied = allDenied();
        if (denied) return denied;
        if (!terminal) {
          return {
            status: 'failed',
            finalText: pState.lastAssistantText,
            errorCode: 'claude-missing-result',
            errorMessage: 'Claude exited without a valid stream-json result frame.'
          };
        }
        const finalText = pState.finalResultText || pState.lastAssistantText;
        if (!finalText.trim() && pState.successfulToolCalls === 0) {
          return {
            status: 'failed',
            finalText: '',
            errorCode: 'claude-empty-result',
            errorMessage: 'Claude 正常退出但未返回有效回复正文且无成功工具调用。'
          };
        }
        onStatusLine('已完成', 'done');
        return {
          status: 'completed',
          finalText
        };
      } catch (err) {
        err.promptWritten = promptWritten;
        const cancelled = await abortProc();
        if (cancelled.status === 'cancel_unconfirmed') err.cancelUnconfirmed = true;
        throw err;
      } finally {
        output.dispose();
        cancellation.dispose();
        parser.dispose();
        cleanupRunRuntime();
        if (cancellation.requested) {
          for (const pipe of [proc.stdin, proc.stdout, proc.stderr]) pipe.destroy();
        }
      }
      } finally {
        cleanupRunRuntime();
      }
      };

      let activeBackendSessionId = backendSessionId;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await runAttempt(activeBackendSessionId);
        } catch (err) {
          const retryable = attempt === 0
            && err?.code === 'handshake-timeout'
            && err?.promptWritten !== true
            && err?.cancelUnconfirmed !== true
            && !signal?.aborted;
          if (!retryable) throw err;
          if (!isResume && !isFork && activeBackendSessionId && !ephemeral) {
            activeBackendSessionId = randomUUID();
          }
          onStatusLine('Claude 安全护栏握手超时，正在自动重试…', 'retrying');
        }
      }
    }
  };
}
