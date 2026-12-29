import { asExecutableCommand } from '../base.mjs';
import { assertImageSupport, isolationArgs, modalitiesFor } from './config.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { createStdioRpc, rpcError } from '../../shared/stdio-rpc.mjs';
import { assertRunNotAborted, isProcessGroupAlive, monitorProcessCancellation, terminateProcessGroup, within } from '../../shared/process-group.mjs';
import { normalizeBlocker } from '../../shared/blocker.mjs';
import { redactText } from '../../shared/redact.mjs';
import { assertWebSearchPolicy, resolveBackendTimeouts, startBackendWatchdog } from '../../shared/profiles.mjs';
import { statusPhaseForRunStatus } from '../../shared/status-phase.mjs';
import { CODEX_ACCOUNT_SYNC } from '../../shared/constants.mjs';
import { rateLimitsSignature } from '../../core/quota-guard.mjs';
import { appServerEvents, codexFailure } from './app-server-events.mjs';

import { groupThread, restoreThread, scheduleGrouping } from './history.mjs';

export function groupInBackground({ codexBin, env }, work) {
  const key = JSON.stringify([codexBin, env?.CODEX_HOME || env?.HOME]);
  scheduleGrouping(key, () => withHistoryServer({ codexBin, env }, work, 6500));
}

export async function withHistoryServer({ codexBin, env }, work, budget = 45000) {
  const { command, prefixArgs } = asExecutableCommand(codexBin);
  const proc = spawn(command, [...prefixArgs, 'app-server', '--stdio', '--disable', 'plugins', ...isolationArgs()],
    { cwd: homedir(), env, detached: true, stdio: 'pipe' });
  proc.stderr.resume();
  proc.stdin.on('error', () => {});
  const rpc = createStdioRpc(proc, { onNotification() {}, onRequest: denyServerRequest });
  const exited = new Promise(resolve => proc.once('exit', resolve));
  const timer = setTimeout(() => rpc.fail(rpcError('rpc-timeout', '整理超时，请重试。')), budget);
  let stopping;
  // A timeout rejects the request, but the server may still be committing it.
  rpc.stopAndWait = () => stopping ??= (async () => {
    clearTimeout(timer);
    rpc.end();
    if (proc.pid) {
      const dead = await terminateProcessGroup(proc.pid, { child: proc, signals: [['SIGTERM', 500], ['SIGKILL', 2000]] });
      await exited;
      if (!dead) while (isProcessGroupAlive(proc.pid)) await delay(100);
    }
    for (const pipe of proc.stdio) pipe?.destroy();
  })();
  try {
    const server = await rpc.request('initialize', { clientInfo: { name: 'agy_subagents', version: '1' },
      capabilities: { experimentalApi: false } }, 4000);
    rpc.codexHome = server?.codexHome || env?.CODEX_HOME || env?.HOME;
    rpc.notify('initialized');
    return await work(rpc);
  } finally {
    await rpc.stopAndWait();
  }
}

export function codexLastUsage(last) {
  const input = last?.inputTokens ?? last?.input_tokens;
  const cached = last?.cachedInputTokens ?? last?.cached_input_tokens ?? 0;
  const output = last?.outputTokens ?? last?.output_tokens ?? 0;
  if (![input, cached, output].every(n => Number.isSafeInteger(n) && n >= 0) || cached > input) return null;
  return { inputTokens: input - cached, cacheReadTokens: cached, cacheCreateTokens: 0, outputTokens: output };
}

// appServerEvents serializes writes asynchronously. Bind the step to its own
// write even when multiple token updates arrive in a single stdout chunk.
const usageStep = new AsyncLocalStorage();

export function denyServerRequest(method, params) {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: params?.availableDecisions && !params.availableDecisions.includes('decline') ? 'cancel' : 'decline' };
    case 'item/permissions/requestApproval': return { permissions: {}, scope: 'turn' };
    case 'mcpServer/elicitation/request': return { action: 'decline' };
    case 'item/tool/requestUserInput': return { answers: {} };
    case 'item/tool/call': return { success: false, errorMessage: 'Unsupported dynamic tool' };
    case 'applyPatchApproval':
    case 'execCommandApproval': return { decision: 'abort' };
    default: return undefined; // RPC -32601, including auth refresh and attestation
  }
}

export function classifySteerError(error) {
  const rejected = (reason, safeToRedispatch = true) => ({ kind: 'rejected', reason, safeToRedispatch });
  const kind = error.data?.codexErrorInfo?.activeTurnNotSteerable?.turnKind;
  if (kind === 'review' || kind === 'compact') return { ...rejected('not-steerable'), turnKind: kind };
  if (error.code === 'rpc-backpressure') return rejected('backpressure');
  if (error.code === -32601) return rejected('unsupported');
  if (error.code === -32600 && error.message === 'no active turn to steer') return rejected('no-active-turn');
  if (error.code === -32600 && /^expected active turn id .* but found /.test(error.message)) return rejected('turn-mismatch');
  if (error.code === -32602 || error.message === 'input must not be empty') return rejected('invalid-input', false);
  if (error.code === -32600) return rejected('policy-denied', false);
  return { kind: 'unknown', reason: error.code === 'rpc-timeout' ? 'timeout' : 'transport-lost', safeToRedispatch: false };
}

// Bounded, read-only reconciliation on resume. Missing history is never proof
// of non-delivery, and the client message ID is not a server idempotency key.
export async function reconcileSteers(ctx, rpc, threadId) {
  const uncertain = await ctx.listUnknownSteers?.();
  if (!uncertain?.length) return;
  let remaining = 5;
  for (const turnId of new Set(uncertain.map(d => d.turnId).filter(Boolean))) {
    const expected = new Set(uncertain.filter(d => d.turnId === turnId).map(d => d.commandId));
    let cursor;
    do {
      if (!remaining-- || ctx.signal?.aborted) return;
      const page = await rpc.request('thread/items/list', { threadId, turnId, cursor, limit: 100 }, 1500);
      for (const entry of page.data || []) {
        const id = entry.item?.clientId;
        if (entry.turnId === turnId && entry.item?.type === 'userMessage' && expected.delete(id)) {
          await ctx.onSteerEvidence?.({ commandId: id, turnId });
        }
      }
      cursor = page.nextCursor;
    } while (cursor && expected.size);
  }
}

const probeWindow = w => (w && Number.isFinite(w.usedPercent) ? {
  usedPercent: w.usedPercent,
  windowDurationMins: Number.isFinite(w.windowDurationMins) ? w.windowDurationMins : null,
  resetsAt: Number.isFinite(w.resetsAt) ? w.resetsAt : null
} : null);
const probeLabel = value => (typeof value === 'string' ? redactText(value).slice(0, 64) : null);

function probeErrorCode(err) {
  if (err?.code === -32601) return 'unsupported';
  if (err?.code === 'probe-timeout' || err?.code === 'rpc-timeout') return 'probe-timeout';
  if (err?.code === 'aborted') return 'aborted';
  if (err?.code === 'ENOENT') return 'codex-not-found';
  if (['rpc-eof', 'rpc-closed', 'EPIPE', 'ECONNRESET'].includes(err?.code)) return 'transport-lost';
  return 'probe-failed';
}

/**
 * Side-effect-free account quota read. Starts a throwaway App Server and only calls initialize,
 * account/read (no token refresh) and account/rateLimits/read; never thread/start or turn/start.
 * Returns fixed codes and the rate-limit windows only: email, ids and raw responses are dropped.
 */
export async function readCodexAccountLimits({
  codexBin, env = process.env, cwd = homedir(), args = [], signal = null,
  timeoutMs = CODEX_ACCOUNT_SYNC.PROBE_TIMEOUT_MS, spawnImpl = spawn
} = {}) {
  if (!codexBin) return { ok: false, code: 'codex-not-found' };
  if (signal?.aborted) return { ok: false, code: 'aborted' };
  let proc;
  try {
    const { command, prefixArgs } = asExecutableCommand(codexBin);
    proc = spawnImpl(command, [...prefixArgs, 'app-server', '--stdio', ...args, ...isolationArgs()], { cwd, env, detached: true, stdio: 'pipe' });
  } catch (err) {
    return { ok: false, code: err?.code === 'ENOENT' ? 'codex-not-found' : 'spawn-failed' };
  }
  const exited = new Promise(resolve => proc.once('close', () => resolve(true)));
  proc.stderr?.resume?.();
  proc.stdin?.on?.('error', () => {});
  const rpc = createStdioRpc(proc, { onNotification() {}, onRequest: (method, params) => denyServerRequest(method, params) });
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(rpcError('probe-timeout', 'Codex quota probe timed out')), timeoutMs);
    timer.unref?.();
  });
  const onAbort = () => rpc.fail(rpcError('aborted', 'Codex quota probe aborted'));
  signal?.addEventListener?.('abort', onAbort, { once: true });
  const lost = rpc.closed.then(err => Promise.reject(err));
  const exchange = (async () => {
    await rpc.request('initialize', { clientInfo: { name: 'agy_subagents', version: '1' },
      capabilities: { experimentalApi: false } }, timeoutMs);
    rpc.notify('initialized');
    const read = await rpc.request('account/read', { refreshToken: false }, timeoutMs);
    const account = read?.account;
    if (!account || typeof account !== 'object') return { ok: false, code: read?.requiresOpenaiAuth ? 'not-logged-in' : 'no-account' };
    if (account.type !== 'chatgpt') return { ok: true, mode: 'apikey', rateLimits: null };
    const planType = probeLabel(account.planType);
    const limits = await rpc.request('account/rateLimits/read', { excludeResetCreditDetails: true, supportsLunaReserve: false }, timeoutMs);
    const snap = limits?.rateLimitsByLimitId?.codex || limits?.rateLimits;
    const primary = probeWindow(snap?.primary), secondary = probeWindow(snap?.secondary);
    if (!primary && !secondary) return { ok: true, mode: 'chatgpt', rateLimits: null };
    return { ok: true, mode: 'chatgpt', rateLimits: {
      limitId: probeLabel(snap.limitId), limitName: probeLabel(snap.limitName),
      planType: probeLabel(snap.planType) || planType, primary, secondary
    } };
  })();
  // Losing racers settle after the winner; keep their rejections handled.
  for (const racer of [deadline, lost, exchange]) racer.catch(() => {});
  let result;
  try {
    result = await Promise.race([deadline, lost, exchange]);
  } catch (err) {
    result = { ok: false, code: probeErrorCode(err) };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
    rpc.end();
    if (proc.pid) {
      if (!signal?.aborted) await within(exited, 300);
      const dead = await terminateProcessGroup(proc.pid, { child: proc, signals: [['SIGTERM', 1000], ['SIGKILL', 1000]] });
      if (!dead) {
        // Keep a local liveness check for the scheduler. Never signal this group again after cleanup.
        result = { ok: false, code: 'probe-cleanup-unconfirmed', cleanupPending: () => process.platform === 'win32'
          ? proc.exitCode === null && proc.signalCode === null : isProcessGroupAlive(proc.pid) };
      }
    }
    for (const pipe of [proc.stdin, proc.stdout, proc.stderr]) pipe?.destroy?.();
  }
  return result;
}

// Bounded, best-effort discovery. A stale cursor or an older server must not block a turn.
export async function readModelModalities(rpc) {
  const result = new Map(), seen = new Set();
  const deadline = Date.now() + 3000;
  let cursor = null;
  while (!seen.has(cursor) && seen.size < 32 && Date.now() < deadline) {
    seen.add(cursor);
    let page;
    try {
      page = await rpc.request('model/list', { cursor, limit: 100 }, Math.max(1, deadline - Date.now()));
    } catch { break; }
    if (!Array.isArray(page?.data)) break;
    for (const entry of page.data) {
      const modalities = modalitiesFor(entry);
      if (!modalities) continue;
      for (const id of [entry.model, entry.id]) {
        if (typeof id === 'string' && id) result.set(id, modalities);
      }
    }
    cursor = page.nextCursor ?? page.next_cursor;
    if (cursor == null || cursor === '') return { modalities: result, complete: Date.now() <= deadline };
    if (typeof cursor !== 'string') break;
  }
  return { modalities: result, complete: false };
}

const modes = {
  'read-only': ['read-only', 'readOnly'],
  'workspace-exec': ['workspace-write', 'workspaceWrite'],
  'full-access': ['danger-full-access', 'dangerFullAccess']
};

export async function executeAppServer(ctx, options) {
  const { codexBin, args, env, webSearch, imagePaths, fullPrompt, runCfg, readTelemetry, isAuthFailure } = options;
  const { effectiveCwd: cwd, model, effort, permission, signal, isFork, isResume } = ctx;
  assertWebSearchPolicy('codex', permission, webSearch === 'live' || ctx.allowWebSearch === true);
  const [sandbox, type] = modes[permission];
  const source = isFork ? ctx.forkFromBackendSessionId : ctx.backendSessionId;
  if ((isFork || isResume) && !source) throw rpcError('missing-thread-id', 'Missing Codex thread ID');
  assertRunNotAborted(signal);
  const { command, prefixArgs } = asExecutableCommand(codexBin);
  const proc = spawn(command, [...prefixArgs, 'app-server', '--stdio', ...args, ...isolationArgs(ctx.ephemeral, ctx.startFingerprint?.memoryIsolated), '-c', 'agents.enabled=false',
    '-c', 'sandbox_mode="' + sandbox + '"'], { cwd, env, detached: true, stdio: 'pipe' });
  const exit = new Promise(resolve => proc.once('close', () => resolve(true)));
  const stderrTail = Buffer.alloc(8192);
  let cursor = 0, used = 0;
  let watchdog;
  proc.stderr.on('data', chunk => {
    if (chunk?.length && chunk.toString('utf8').trim()) watchdog?.activity();
    const bytes = chunk.subarray(-stderrTail.length);
    const copied = bytes.copy(stderrTail, cursor);
    if (copied < bytes.length) bytes.copy(stderrTail, 0, copied);
    cursor = (cursor + bytes.length) % stderrTail.length;
    used = Math.min(stderrTail.length, used + bytes.length);
  });
  function readStderr() {
    const bytes = used < stderrTail.length ? stderrTail.subarray(0, used)
      : Buffer.concat([stderrTail.subarray(cursor), stderrTail.subarray(0, cursor)]);
    return bytes.toString('utf8').trim();
  }
  const completed = Promise.withResolvers();
  const events = appServerEvents({
    ...ctx,
    onDeltaError: err => rpc.fail(err),
    onUsage: metrics => ctx.onUsage?.({
      ...metrics, usageSource: isResume || isFork ? 'derived' : 'reported', lastUsage: usageStep.getStore() ?? null
    })
  }, options);
  const early = [], receipts = new Map();
  let threadId, turnId, lastError, limits, stopped = false, unregister, starting = false;
  // P1-3: a fork starts from the parent's history. Until this turn produces token usage beyond the
  // parent baseline, a snapshot equal to the parent's may be inherited: hold it, never report it.
  const forkParent = isFork ? options.forkBaseline || {} : null;
  const forkParentSig = forkParent?.known ? rateLimitsSignature(forkParent.rateLimits) : '';
  let forkBase = isFork ? options.baseline || null : null;
  let freshTurn = !isFork, heldLimits = null;
  const acceptLimits = raw => {
    heldLimits = null;
    limits = raw;
    ctx.onRateLimits?.(raw, 'codex-app-server');
  };
  const advancedBeyondFork = total => Boolean(forkBase && total && (
    total.inputTokens > forkBase.input || (total.cachedInputTokens ?? 0) > forkBase.cached || total.outputTokens > forkBase.output));
  function notification(method, p) {
    if (method === 'account/rateLimits/updated') {
      if (!p?.rateLimits) return;
      if (!turnId && starting) {
        early.push([method, p]);
        return;
      }
      if (!freshTurn) {
        const sig = rateLimitsSignature(p.rateLimits);
        if (forkParent.known && sig && sig !== forkParentSig) acceptLimits(p.rateLimits);
        // Once a different reading was accepted, a replay of the parent must
        // neither overwrite it nor be queued for release on the next token event.
        else if (!limits) heldLimits = p.rateLimits;
        return;
      }
      acceptLimits(p.rateLimits);
      return;
    }
    if (!threadId || p?.threadId !== threadId) return;
    if (turnId && p?.turnId === turnId && p.item?.type === 'userMessage') {
      events.flushDeltas();
      receipts.get(p.item.clientId)?.resolve({ turnId });
      return;
    }
    if (stopped) return;
    if (!turnId) {
      if (starting) early.push([method, p]);
      return;
    }
    if (method !== 'error' && (p.turnId ?? p.turn?.id) !== turnId) return;
    if (method === 'error' && p.turnId && p.turnId !== turnId) return;
    if (method === 'turn/completed') {
      stopped = true;
      events.flushDeltas();
      unregister?.();
      if (p.turn?.status === 'completed' && !p.turn?.error) lastError = null;
      for (const item of p.turn.items || []) {
        if (item.type === 'userMessage') receipts.get(item.clientId)?.resolve({ turnId });
        else events.event('item/completed', { item });
      }
      completed.resolve(p.turn);
    } else if (method === 'error') {
      events.flushDeltas();
      if (!p.willRetry) lastError = p.error || { message: p.message || 'Codex returned an error' };
      ctx.onStatusLine?.(p.willRetry ? 'Codex 正在重试…' : 'Codex 返回错误', p.willRetry ? 'running' : 'error');
    } else if (method === 'thread/tokenUsage/updated') {
      if (!freshTurn) {
        if (!advancedBeyondFork(p.tokenUsage?.total)) return;
        freshTurn = true;
        if (heldLimits) acceptLimits(heldLimits);
      }
      usageStep.run(codexLastUsage(p.tokenUsage?.last), () => events.event(method, p));
    } else events.event(method, p);
  }
  const rpc = createStdioRpc(proc, {
    onNotification: notification, onActivity: () => watchdog.activity(),
    onRequest(method, params) {
      events.flushDeltas();
      if (method === 'item/tool/requestUserInput') {
        try {
          if (Array.isArray(params?.questions) && params.questions.length) {
            const payload = normalizeBlocker(params, { runId: ctx.runId, redact: redactText });
            if (payload) ctx.onEvent?.({ itemId: 'blocker_question', type: 'blocker_question', status: 'waiting', payload });
          }
          ctx.onStatusLine?.('子智能体请求交互输入，已拒绝。', 'warning');
        } catch {}
      }
      return denyServerRequest(method, params);
    }
  });
  // A descendant can inherit stdout and keep it open after the leader exits.
  // Allow the buffered terminal frame to drain before reporting lost transport.
  let drainTimer;
  proc.once('exit', () => {
    drainTimer = setTimeout(() => rpc.fail(rpcError('rpc-eof', 'Codex process exited')), 500);
    drainTimer.unref();
  });
  proc.once('close', () => clearTimeout(drainTimer));
  const terminal = Promise.race([completed.promise, rpc.closed]);
  watchdog = startBackendWatchdog(resolveBackendTimeouts(ctx.settings, 'codex'), kind => {
    const code = kind === 'idle' ? 'codex-idle-timeout' : 'codex-timeout';
    rpc.fail(rpcError(code, `Codex ${kind} timeout`));
  });
  proc.stdout.on('data', chunk => {
    if (chunk?.length) watchdog.activity();
  });
  const cancellation = monitorProcessCancellation(proc, signal, undefined, {
    async graceful() {
      if (turnId && !stopped) {
        await rpc.request('turn/interrupt', { threadId, turnId }, 2000, { priority: 'control' });
        await terminal;
      }
      rpc.end();
      await exit;
    }
  });
  cancellation.finished.then(() => rpc.fail(rpcError('aborted', 'Codex cancellation finished')));
  async function steer({ commandId, prompt, expectedTurnId }) {
    if (expectedTurnId !== turnId || stopped || signal?.aborted) {
      return { kind: 'rejected', reason: 'no-active-turn', safeToRedispatch: true };
    }
    const receipt = Promise.withResolvers();
    receipt.settled = Promise.withResolvers();
    receipts.set(commandId, receipt);
    try {
      const ack = await Promise.race([receipt.promise, rpc.request('turn/steer', {
        threadId, expectedTurnId, clientUserMessageId: commandId, input: [{ type: 'text', text: prompt }]
      }, 5000)]);
      if (ack?.turnId !== turnId) return { kind: 'unknown', reason: 'invalid-receipt', safeToRedispatch: false };
      return { kind: 'accepted', turnId, clientMessageId: commandId };
    } catch (err) { return classifySteerError(err); }
    finally { receipt.settled.resolve(); receipts.delete(commandId); }
  }
  const history = ctx.settings?.platforms?.codex;
  let result, transportError, ownedThread, restored = false;

  let initializeTimedOut = false;
  try {
    ctx.registerAbortHandler?.(cancellation.abort);
    if (proc.pid) await ctx.onProcessLaunched?.({ pid: proc.pid, pgid: proc.pid });
    assertRunNotAborted(signal);
    const server = await rpc.request('initialize', { clientInfo: { name: 'agy_subagents', version: '1' },
      capabilities: { experimentalApi: false } }, 30_000).catch(err => {
        initializeTimedOut = err?.code === 'rpc-timeout';
        throw err;
      });
    rpc.notify('initialized');
    const config = await rpc.request('config/read', { cwd, includeLayers: false }, 30000);
    if (config?.config?.web_search !== webSearch) throw rpcError('policy-mismatch', 'Codex web_search policy mismatch');
    events.setCompactLimit(config.config.model_auto_compact_token_limit);
    // Older servers may only report the web search policy and lack model discovery.
    const cfg = config.config;
    const canProbe = cfg.features != null || cfg.notify != null || server?.codexHome != null
      || /\d+\.\d+\.\d+/.test(server?.userAgent ?? '');
    const modalities = canProbe ? (await readModelModalities(rpc)).modalities : new Map();
    if (modalities.size) options.onModalities?.(modalities);
    if (imagePaths.length) assertImageSupport(modalities.get(model) ?? options.resolveInputModalities?.(model) ?? options.inputModalities);
    const common = { cwd, approvalPolicy: 'never', ...(model && { model }),
      ...(runCfg.serviceTier && { serviceTier: runCfg.serviceTier }) };
    assertRunNotAborted(signal);
    const openThread = () => rpc.request(isFork ? 'thread/fork' : isResume ? 'thread/resume' : 'thread/start', {
      ...common, sandbox, config: { web_search: webSearch },
      ...(isFork || isResume ? { threadId: source, excludeTurns: true, ...(isFork && ctx.ephemeral && { ephemeral: true }) } : { ephemeral: ctx.ephemeral === true })
    }, 30000);
    const archived = source && options.isArchived?.(source);
    if (archived) restored = await restoreThread(rpc, source);
    const thread = await openThread().catch(async err => {
      if (!source || archived || !/archiv|not found|no rollout|does not exist/i.test(err.message) ||
          !await restoreThread(rpc, source).catch(() => false)) throw err;
      restored = true;
      return openThread();
    });
    threadId = thread?.thread?.id;
    if (typeof threadId !== 'string' || !threadId || (isResume && !isFork && threadId !== source)) throw rpcError('thread-id-mismatch', 'Unexpected Codex thread ID');
    if (isFork && threadId === source) throw rpcError('fork-id-collision', 'Fork returned parent ID');
    if (thread.approvalPolicy !== 'never' || thread.sandbox?.type !== type ||
        (type !== 'dangerFullAccess' && thread.sandbox.networkAccess === true) ||
        (model && thread.model !== model) || !thread.cwd || realpathSync(thread.cwd) !== realpathSync(cwd)) {
      throw rpcError('policy-mismatch', 'Codex thread policy, model or working directory mismatch');
    }
    if (imagePaths.length && !model) assertImageSupport(modalities.get(thread.model) ?? options.resolveInputModalities?.(thread.model));
    if (!isResume && !ctx.ephemeral) await ctx.onBackendSessionId?.(threadId, thread.model);
    if (!ctx.ephemeral && thread.thread.originator === 'agy_subagents') ownedThread = thread.thread;
    if (isResume && !isFork) {
      await reconcileSteers(ctx, rpc, threadId).catch(() => ctx.onStatusLine?.('历史插话仍待核实。', 'warning'));
    }
    if ((isResume || isFork) && !options.baseline) {
      const total = readTelemetry?.(threadId)?.total_token_usage;
      events.setBaseline(total);
      if (isFork && total) {
        forkBase = { input: total.input_tokens ?? 0, cached: total.cached_input_tokens ?? 0, output: total.output_tokens ?? 0 };
      }
    }
    ctx.onStatusLine?.('Codex App Server 已就绪', 'running');
    assertRunNotAborted(signal);
    starting = true;
    const response = await rpc.request('turn/start', {
      ...common, threadId, clientUserMessageId: ctx.runId, ...(effort && { effort }),
      sandboxPolicy: { type, ...(type !== 'dangerFullAccess' && { networkAccess: false }),
        ...(type === 'workspaceWrite' && { writableRoots: [cwd] }) },
      input: [{ type: 'text', text: fullPrompt }, ...imagePaths.map(path => ({ type: 'localImage', path }))]
    });
    turnId = response?.turn?.id;
    if (typeof turnId !== 'string' || !turnId) throw rpcError('invalid-turn', 'Missing Codex turn ID');
    for (const args of early.splice(0)) notification(...args);
    if (!stopped && !signal?.aborted) unregister = ctx.registerSteerHandler?.({ transport: 'codex-app-server', turnId, steer });
    if (isResume && !ctx.ephemeral) await ctx.onBackendSessionId?.(threadId, thread.model);
    if (ownedThread && (!isResume || isFork) && (history?.historyMode ?? 'section') === 'section') {
      groupInBackground(options, server => groupThread(server, ownedThread, history, ctx.title || ctx.prompt));
    }
    const turn = await terminal;
    if (turn instanceof Error) throw turn;
    if (turn.status === 'failed' || turn.error) result = codexFailure(turn.error || lastError, limits, isAuthFailure);
    else if (turn.status === 'completed' || turn.status === 'interrupted') result = { status: turn.status };
    else throw rpcError('invalid-turn', 'Missing Codex terminal status');
  } catch (err) {
    transportError = err;
  } finally {
    stopped = true;
    watchdog.dispose();
    try { events.flushDeltas(); }
    catch (err) { transportError ??= err; }
    unregister?.();
    // Keep stdout open for a late steer receipt racing turn/completed.
    if (receipts.size && !cancellation.requested) {
      await within(Promise.all([...receipts.values()].map(r => r.settled.promise)), 5100);
    }
    if (!cancellation.requested) rpc.end();
    const cancelled = cancellation.requested ? await cancellation.finished : null;
    const timedOut = ['codex-timeout', 'codex-idle-timeout'].includes(transportError?.code);
    if (!cancelled && proc.pid && !initializeTimedOut && !timedOut) await within(exit, 2000);
    const dead = cancelled ? cancelled.status === 'interrupted' : await terminateProcessGroup(proc.pid, { child: proc });
    if (initializeTimedOut && dead && proc.exitCode === null && proc.signalCode === null) await within(exit, 250);
    cancellation.dispose();
    if (!dead || cancelled?.status === 'cancel_unconfirmed') result = { status: 'cancel_unconfirmed' };
    else if (signal?.aborted || cancelled) result = { status: 'interrupted' };
    else if (transportError) {
      // stderr may finish after stdout EOF. Keep structured turn/policy errors authoritative.
      const lost = ['rpc-eof', 'rpc-closed', 'EPIPE', 'ECONNRESET'].includes(transportError.code);
      result = codexFailure(lost && lastError ? lastError : transportError, limits, isAuthFailure, lost ? readStderr() : '');
    }
    for (const pipe of [proc.stdin, proc.stdout, proc.stderr]) pipe.destroy();
    if (isFork && restored) {
      await ctx.restoreForkParent?.(() => withHistoryServer(options,
        server => server.request('thread/archive', { threadId: source }, 4000))).catch(() => {});
    }
    const info = ctx.ephemeral !== true && threadId && readTelemetry?.(threadId);
    const freshRollout = !(isResume || isFork) || options.isFreshRolloutLimits?.(info) === true;
    if (!limits && info?.rate_limits && freshRollout) {
      ctx.onRateLimits?.(info.rate_limits, 'codex-rollout');
    }
    await usageStep.run(codexLastUsage(info?.last_token_usage), () => events.flush(() => info));
  }
  if (ownedThread && history?.historyMode === 'archive' && !transportError && result.status !== 'cancel_unconfirmed') {
    await withHistoryServer(options, rpc => rpc.request('thread/archive', { threadId }, 4000)).catch(() => {});
  }
  if (transportError?.code === 'invalid-images' && result.status === 'failed') throw transportError;
  if (result.status === 'completed') ctx.onStatusLine?.('已完成', 'done');
  else {
    const line = result.status === 'interrupted' ? '已中断'
      : result.status === 'cancel_unconfirmed' ? '未能确认 Codex 已停止'
      : result.errorMessage || 'Codex 执行失败';
    ctx.onStatusLine?.(line, statusPhaseForRunStatus(result.status));
  }
  return { ...result, finalText: events.finalText };
}
