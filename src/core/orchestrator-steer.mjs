import { composeTask, expandTemplate } from './templates.mjs';
import { QUOTA_PAUSE_CODES } from '../shared/status-phase.mjs';
import { MEMORY_SOURCE, hasBlindPath, resolveIsolation } from '../shared/memory-isolation.mjs';
import { verificationPlan, validateRoute } from './orchestrator-start.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { LIMITS, QUOTA_FOLLOW_UP_MESSAGE } from '../shared/constants.mjs';
import { within } from '../shared/process-group.mjs';
import { checkResumePermissionTransition, resolveEffectivePermission } from '../shared/profiles.mjs';
import { makeId, sessionOwnerKey, releaseReservation, onRequestAccepted } from './orchestrator-helpers.mjs';
import { resolveRequestIdentity } from './request-identity.mjs';
import { isAccountRecoveryFailure, VERIFIED_QUOTA_HANDOFF_SYM } from './quota-retry.mjs';

function idempotencyConflict() {
  return Object.assign(new Error('This idempotency key already belongs to a different request.'), { code: 'idempotency-conflict' });
}

function digestFields(operation, params, legacy = false) {
  const common = {
    sessionId: String(params.sessionId || '').trim(),
    prompt: params.instructions !== undefined || params.template !== undefined ? params.prompt : String(params.prompt || '').trim(),
    role: params.role || '',
    title: params.title || '',
    conversationId: params.conversationId || '',
    permission: params.permission || '',
    notifyOnComplete: params.notifyOnComplete !== false,
    ...(params.handoffSourceRunId && { handoffSourceRunId: params.handoffSourceRunId }),
    ...(params.retryOfRunId ? { retryOfRunId: params.retryOfRunId } : {}),
    ...(params.sourceIntent ? { sourceIntent: params.sourceIntent } : {}),
    ...(params.retryOfSessionId ? { retryOfSessionId: params.retryOfSessionId } : {}),
    ...(operation === 'run' && params.isolateMemory !== undefined && { isolateMemory: params.isolateMemory }),
    ...(params.autoPath && { autoPath: true }),
    allowWebSearch: params.allowWebSearch === true
  };
  const hasDefaults = common.sessionId || params.template !== undefined;
  const runOnly = operation === 'run' ? {
    ...(!common.sessionId && params.ownerKey ? { ownerKey: params.ownerKey } : {}),
    ...(params.verifyCommands !== undefined && { verifyCommands: verificationPlan(operation, params).digestPayload }),
    ...(params.template !== undefined && { template: params.template }),
    ...(params.instructions !== undefined && { instructions: params.instructions, templateId: params.templateId }),
    backend: params.backend || '',
    cwd: params.cwd ? resolve(String(params.cwd).trim()) : '',
    ...(hasDefaults && params.model === '' && { clearModel: true }),
    ...(hasDefaults && params.effort === '' && { clearEffort: true }),
    model: params.model || '',
    effort: params.effort || '',
    oneShot: Boolean(params.oneShot),
    ephemeral: Boolean(params.ephemeral),
    images: Array.isArray(params.images) ? params.images.map(path => String(path).trim()) : [],
    worktree: params.template !== undefined ? params.worktree : Boolean(params.worktree),
    ...(params.worktreeFromSessionId !== undefined && {
      worktreeFromSessionId: params.worktreeFromSessionId,
      worktreeFromRunId: params.worktreeFromRunId,
      expectedSnapshotHash: params.expectedSnapshotHash
    }),
    worktreeBase: params.worktreeBase || '',
    includeUntracked: Array.isArray(params.includeUntracked) ? [...new Set(params.includeUntracked)].sort() : [],
    cacheTtl: params.cacheTtl || '',
    mcpProfile: params.mcpProfile || '',
    ...(legacy ? {
      waitMs: Math.min(LIMITS.DEFAULT_HOST_WAIT_CAP_MS, Math.max(0, Number(params.waitMs) || 0)),
      maxChars: Number(params.maxChars) || 16_384
    } : {})
  } : {};
  // Fork inherits the parent's system prompt.
  const systemPrompt = operation === 'run' ? String(params.systemPrompt || '').trim() : params.systemPrompt || '';
  return createHash('sha256').update(JSON.stringify({ ...common, ...runOnly, systemPrompt })).digest('hex');
}

function requestDigest(operation, params) {
  return digestFields(operation, params);
}

// Preserve the exact field order used by pre-Wave 5B databases.
function legacyRequestDigest(operation, params) {
  return digestFields(operation, params, true);
}

function uiSessionOwner(session) {
  if (session?.ownerKey === '' && session.conversationId?.trim()) {
    return { verified: true, conversationId: session.conversationId, source: 'ui-session-owner' };
  }
  return { verified: false, conversationId: '' };
}

export function _deferWake(orch, runId) {
  orch.eventBus.deferRun(runId);
  orch.wakeupManager?.deferRun(runId);
}

export function _releaseWakeTransfer(orch, runId) {
  if (!runId) return;
  orch.eventBus.releaseDeferredRun(runId);
  void orch.wakeupManager?.releaseDeferredRun(runId, id => orch._getWakeupRunSummary(id)).catch(() => {});
}

export function _syncWakeTransfer(orch, accept) {
  const { wakeTransferFromRunId: from, reboundWakeBatches, response: { runId } } = accept;
  if (!from && !accept.resumeQuotaFromRunId) return;
  if (from) orch.eventBus.rebindRun(from, runId);
  orch.wakeupManager?.syncReboundBatches(from || accept.resumeQuotaFromRunId, runId, reboundWakeBatches);
}

export async function _reserve(orch, operation, params) {
  const waiting = await orch.db.call('countWaiting', {exceptSession:operation === 'enqueue' ? params.sessionId : ''});
  return orch.admission.reserve(operation, params, Number(waiting || 0) + orch.slotWaiters.length);
}

export async function replayAcceptedRequest(orch, operation, params, acceptedResponse, identity = null) {
  const runId = String(acceptedResponse?.runId || '').trim();
  const latestRun = runId ? await orch.db.call('getRun', { runId }) : null;
  const sessionId = latestRun?.sessionId || acceptedResponse?.sessionId;
  if (sessionId) {
    const sess = await orch.db.call('getSession', { sessionId, includeOwnerKey: true });
    if (identity?.ownerKey && sess && sessionOwnerKey(sess) !== identity.ownerKey) {
      throw Object.assign(new Error('Session or run is unavailable to this host.'), { code: 'host-scope-denied' });
    }
    if (sess) resolveIsolation({ session: sess });
  }
  const response = {
    ...acceptedResponse,
    ...(latestRun ? {
      status: latestRun.status,
      turn: latestRun.turn ?? acceptedResponse.turn,
      effectivePermission: latestRun.permission || acceptedResponse.effectivePermission
    } : {}),
    deduplicated: true
  };
  if (operation === 'run' && runId) {
    const waitMs = Math.min(LIMITS.DEFAULT_HOST_WAIT_CAP_MS, Math.max(0, Number(params?.waitMs) || 0));
    if (waitMs > 0) {
      const waitRes = await orch.wait({
        runIds: [runId],
        mode: 'all',
        waitMs,
        maxChars: params.maxChars || 16_384,
        waitId: params.waitId || makeId('wait'),
        isCancelled: params.isCancelled || null,
        onProgress: params.onProgress || null,
        ownerKey: identity?.ownerKey || '',
        noNativeWake: params.noNativeWake,
        notifyOnComplete: params.notifyOnComplete !== false,
        _verifiedOwner: identity?.verifiedOwner || null
      });
      return { ...response, waitResult: waitRes };
    }
  }
  return response;
}

export async function _idempotent(orch, operation, params, execute) {
  const rawKey = typeof params?.idempotencyKey === 'string' ? params.idempotencyKey.trim() : '';
  const paramOwnerKey = typeof params?._inheritedOwner?.ownerKey === 'string'
    ? params._inheritedOwner.ownerKey
    : (typeof params?.ownerKey === 'string' ? params.ownerKey : '');
  const isHeadlessUnit = !orch?.wakeupManager && !paramOwnerKey && !params?._verifiedOwner && !params?.trustedUiWake && !params?._inheritedOwner;
  let identity;
  try {
    identity = await resolveRequestIdentity(orch, operation, params);
  } catch (err) {
    if (err?.code !== 'idempotency-owner-unverified') throw err;
    if (paramOwnerKey === 'workbench') {
      const key = rawKey
        ? (rawKey.startsWith('host:') ? rawKey : 'host:' + createHash('sha512').update(JSON.stringify(['workbench', rawKey])).digest('hex'))
        : '';
      identity = {
        operation: operation === 'fork' ? 'fork' : 'run',
        ownerKey: 'workbench',
        conversationId: '',
        verifiedOwner: { verified: false, conversationId: '' },
        idempotencyKey: key,
        rawIdempotencyKey: rawKey,
        sourceSession: null,
        params: { ...params, ...(key ? { idempotencyKey: key } : {}) }
      };
    } else if (isHeadlessUnit) {
      identity = {
        operation: operation === 'fork' ? 'fork' : 'run',
        ownerKey: '',
        conversationId: '',
        verifiedOwner: { verified: false, conversationId: '' },
        idempotencyKey: rawKey,
        rawIdempotencyKey: rawKey,
        sourceSession: null,
        params: { ...params, ...(rawKey ? { idempotencyKey: rawKey } : {}) }
      };
    } else {
      throw err;
    }
  }
  if (isHeadlessUnit && rawKey && identity && !identity.ownerKey && !identity.verifiedOwner?.verified && identity.idempotencyKey !== rawKey) {
    identity = { ...identity, idempotencyKey: rawKey, params: { ...identity.params, idempotencyKey: rawKey } };
  }
  // Ownership matches the incoming task. Only a new launch needs a live template:
  // an accepted request can outlive both the template and its selected reviewer.
  let resolvedParams = composeTask(identity.params);
  let templateError;
  if (resolvedParams.template !== undefined) {
    try { resolvedParams = expandTemplate(orch, resolvedParams); }
    catch (err) {
      if (!identity.idempotencyKey) throw err;
      templateError = err;
    }
  }
  const launch = async (key, digest, onAccepted = null) => {
    if (templateError) throw templateError;
    const release = await orch._reserve(operation, resolvedParams);
    try {
      return await execute(key, digest, {
        ...resolvedParams,
        [releaseReservation]: release,
        ...(onAccepted ? { [onRequestAccepted]: onAccepted } : {})
      });
    } finally {
      release();
    }
  };
  const key = identity.idempotencyKey;
  if (!key) {
    if (identity.sourceSession) resolveIsolation({ session: identity.sourceSession, fork: operation === 'fork',
      isolateMemory: resolvedParams.isolateMemory, paths: [resolvedParams.cwd] });
    return launch(null, null);
  }
  for (const pending of orch.pendingDerivations?.values() ?? []) {
    if (pending.idempotencyKey === key) await orch._waitForDerivation(pending);
  }
  const sessionId = String(resolvedParams.sessionId || '').trim();
  const session = identity.sourceSession || (sessionId && await orch.db.call('getSession', { sessionId }));
  const source = resolvedParams[MEMORY_SOURCE] || (resolvedParams.worktreeFromSessionId &&
    await orch.db.call('getSession', { sessionId: resolvedParams.worktreeFromSessionId }));
  const cwd = String(resolvedParams.cwd ?? '').trim();
  const autoPath = hasBlindPath(session || source, resolvedParams.cwd, cwd, cwd && resolve(cwd));
  const expected = resolveIsolation({ session, source, autoPath, fork: operation === 'fork',
    isolateMemory: identity.params.template === 'cross-review' || resolvedParams.isolateMemory });
  // Hash the caller's template id and explicit overrides, independent of mutable defaults.
  const digestParams = { ...identity.params, autoPath,
    allowWebSearch: resolvedParams.allowWebSearch ?? Boolean(session?.startFingerprint?.allowWebSearch) };
  const replay = response => {
    // A generated worktree may have forced isolation only after the digest was taken.
    if (expected.memoryIsolated !== Boolean(response?.memoryIsolated) &&
        !(response?.memoryIsolated && response.isolationReason === 'auto-path' && !session)) throw idempotencyConflict();
    return replayAcceptedRequest(orch, operation, resolvedParams, response, identity);
  };
  const digest = requestDigest(operation, digestParams);
  const legacyDigest = legacyRequestDigest(operation, digestParams);
  const active = orch.idempotentRequests.get(key);
  const lookup = () => orch.db.call('getIdempotencyKey', { operation, key, requestDigest: digest, legacyDigest });
  if (active) {
    if (active.operation !== operation || active.digest !== digest) throw idempotencyConflict();
    let accepted = await lookup();
    let acceptedResponse = accepted?.response || null;
    if (!acceptedResponse) {
      const inFlightAccepted = await active.acceptedPromise;
      accepted = await lookup();
      acceptedResponse = accepted?.response || inFlightAccepted;
    }
    return replay(acceptedResponse);
  }
  let resolveAccepted;
  let rejectAccepted;
  let settledAccepted = false;
  const acceptedPromise = new Promise((res, rej) => {
    resolveAccepted = val => {
      if (settledAccepted) return;
      settledAccepted = true;
      res(val);
    };
    rejectAccepted = err => {
      if (settledAccepted) return;
      settledAccepted = true;
      rej(err);
    };
  });
  // Prevent unhandled rejection when no secondary caller awaits acceptedPromise.
  acceptedPromise.catch(() => {});

  const promise = (async () => {
    const existing = await lookup();
    if (existing) {
      resolveAccepted(existing.response);
      return replay(existing.response);
    }
    const res = await launch(key, digest, acceptedResp => resolveAccepted(acceptedResp));
    resolveAccepted(res);
    return res;
  })().catch(err => {
    rejectAccepted(err);
    throw err;
  });
  orch.idempotentRequests.set(key, { operation, digest, acceptedPromise, promise });
  try {
    return await promise;
  } finally {
    orch.idempotentRequests.delete(key);
  }
}

function checkExpectedRun(orch, sessionId, expectedRunId) {
  if (expectedRunId !== undefined && orch.activeSessionRuns.get(sessionId) !== expectedRunId) {
    throw Object.assign(new Error('The active run changed. Refresh the session before retrying.'), { code: 'run-mismatch' });
  }
}

// Only accept follow-up fields from the already host-scoped subagent_run request.
// Never forward UI queue promotion, wake overrides or caller-supplied command IDs.
export async function dispatchFollowUp(orch, {
  operation, verifyCommands, sessionId, isolateMemory, cwd, prompt, model, effort, permission, expectedRunId, idempotencyKey, notifyOnComplete, fallback = 'queue'
}) {
  verificationPlan(operation, { verifyCommands });
  if (!['enqueue', 'steer'].includes(operation) || typeof sessionId !== 'string' || !sessionId.trim() ||
      typeof prompt !== 'string' || !prompt.trim() ||
      (expectedRunId !== undefined && (typeof expectedRunId !== 'string' || !expectedRunId || expectedRunId.length > 128)) ||
      (operation === 'steer' && !['queue', 'reject', 'interrupt'].includes(fallback))) {
    throw Object.assign(new Error('A valid operation, sessionId and prompt are required for follow-ups.'), { code: 'invalid-follow-up' });
  }
  sessionId = sessionId.trim();
  const request = { sessionId, prompt, permission, ...(isolateMemory !== undefined && { isolateMemory }),
    ...(cwd && { cwd }), commandId: idempotencyKey, notifyParent: notifyOnComplete !== false };
  if (operation === 'enqueue') {
    return orch.enqueue({ ...request, expectedRunId, model, effort });
  }
  // Native transports accept token-shaped command IDs. Preserve opaque MCP keys
  // by mapping only out-of-alphabet keys into a namespace longer than 128 chars.
  if (idempotencyKey && !/^[a-zA-Z0-9._:-]{1,160}$/.test(idempotencyKey)) {
    request.commandId = 'steer:' + createHash('sha512').update(idempotencyKey).digest('hex');
  }
  try {
    const result = await orch.steer({ ...request, expectedRunId, fallback });
    if (result.mode === 'rejected' && fallback === 'reject') {
      const code = result.reason === 'unsupported' ? 'steer-not-native' : 'steer-not-ready';
      throw Object.assign(new Error('Native steering was rejected.'), { code });
    }
    return result.mode === 'queued' ? { ...result, fallbackReason: result.reason || 'no-active-run' } : result;
  } catch (err) {
    const canQueue = fallback === 'queue' && ['run-mismatch', 'no-active-run', 'steer-not-native', 'steer-not-ready'].includes(err.code);
    if (!canQueue && !(fallback === 'interrupt' && err.code === 'no-active-run')) throw err;
    return { ...await orch.enqueue({ ...request, steerTarget: `steer:${fallback}:${expectedRunId || ''}` }), mode: 'queued', steered: false, fallbackReason: err.code };
  }
}

/** Takes one queued follow-up back. An item that was already sent stays sent and is reported as such. */
export async function cancelOwnFollowUp(orch, { sessionId, queueItemId, expectedRevision, verifyCommands }) {
  verificationPlan('enqueue_cancel', { verifyCommands });
  if (typeof sessionId !== 'string' || !sessionId.trim() || typeof queueItemId !== 'string' || !queueItemId.trim()) {
    throw Object.assign(new Error('A sessionId and queueItemId are required to take a queued follow-up back.'), { code: 'invalid-follow-up' });
  }
  const { cancelled, remainingCount } = await orch.cancelQueuedFollowUp({ sessionId: sessionId.trim(), itemId: queueItemId.trim(), expectedRevision });
  return { sessionId: sessionId.trim(), cancelled, remainingCount };
}

/** Lets a queue continue that a stop has paused. One resume releases every item the same stop held back. */
export async function resumeOwnFollowUp(orch, { sessionId, queueItemId, expectedRevision, verifyCommands, isolateMemory, cwd }) {
  verificationPlan('enqueue_resume', { verifyCommands });
  if (typeof sessionId !== 'string' || !sessionId.trim() || typeof queueItemId !== 'string' || !queueItemId.trim()) {
    throw Object.assign(new Error('A sessionId and queueItemId are required to resume a queued follow-up.'), { code: 'invalid-follow-up' });
  }
  await orch.retryQueuedFollowUp({ sessionId: sessionId.trim(), itemId: queueItemId.trim(), expectedRevision,
    ...(isolateMemory !== undefined && { isolateMemory }), ...(cwd && { cwd }) });
  return { ok: true, sessionId: sessionId.trim(), resumed: true };
}

export async function enqueue(orch, {
  sessionId, isolateMemory, cwd,
  prompt, model, effort,
  commandId = '',
  permission = '',
  notifyOnComplete,
  notifyParent = notifyOnComplete !== false,
  expectedRunId,
  steerTarget
}) {
  // A steer that could not be delivered is queued for whatever runs then, but stays the same request.
  const fallback = steerTarget || undefined;
  const text = typeof prompt === 'string' ? prompt.trim() : '';
  if (orch.stopping) throw Object.assign(new Error('Daemon is shutting down.'), { code: 'daemon-stopping' });
  if (typeof sessionId !== 'string' || !sessionId || !text || text.length > 200_000) {
    throw Object.assign(new Error('A sessionId and a prompt of 1 to 200,000 characters are required.'), {
      code: 'invalid-follow-up'
    });
  }
  validateRoute({ model, effort });
  const route = model !== undefined || effort !== undefined ? { model, effort } : null;
  const session = await orch.db.call('getSession', { sessionId, includeOwnerKey: true });
  resolveIsolation({ session, isolateMemory, paths: [cwd] });
  // Replayed commands must not consume admission slots or trip duplicate-dispatch.
  if (commandId) {
    const existing = await orch.db.call('getQueuedCommand', { sessionId, commandId, prompt: text, permission, notifyParent, expectedRunId, fallback, route });
    if (existing?.runId) return { sessionId, runId: existing.runId, deduplicated: true, queued: existing };
    // Already queued is the answer, also when the run it was sent under has ended since.
    if (existing) return { sessionId, queued: existing };
    checkExpectedRun(orch, sessionId, expectedRunId);
  }
  const release = await orch._reserve('enqueue', { sessionId, prompt: text, ownerKey: sessionOwnerKey(session || {}) });
  let queued, unlock;
  try {
    if (session?.backend === 'codex') unlock = await orch.reserveCodexThread(session.backendSessionId);
    checkExpectedRun(orch, sessionId, expectedRunId);
    queued = await orch.db.call('enqueueFollowUp', {
      expectedRunId,
      sessionId, prompt: text, revision: randomUUID(), commandId, permission, notifyParent, fallback, route
    });
  } finally { unlock?.(); release(); }
  if (queued.runId) return { sessionId, runId: queued.runId, deduplicated: true, queued };
  orch.eventBus.notifyFollowUpChange(sessionId);
  orch._scheduleFollowUp(sessionId);
  return { sessionId, queued };
}

export async function getQueuedFollowUp(orch, { sessionId }) {
  const { queuedFollowUp, queuedFollowUps } = await orch.db.call('getQueuedFollowUp', { sessionId });
  return { sessionId, queued: queuedFollowUp, queuedFollowUp, queuedFollowUps };
}

export function steer(orch, params) {
  const id = orch.activeSessionRuns.get(params.sessionId);
  const entry = orch.activeRuns.get(id);
  if (!entry?.nativeCapable || entry.settling || entry.executionPhase) return orch._steer(params);
  // Register the barrier before the first await. A concurrent terminal frame
  // cannot publish success while a delivery is still being committed.
  const prev = entry.steerPending || Promise.resolve();
  let pending;
  const task = prev.then(async () => {
    try {
      return await orch._steer(params, { id, entry });
    } finally {
      if (entry.steerPending === pending) entry.steerPending = null;
    }
  });
  pending = task.catch(() => {});
  entry.steerPending = pending;
  return task;
}

export function _deliveryResponse(d) {
  const mode = d.state === 'accepted' ? 'native' : d.state === 'queued' ? 'queued'
    : d.state === 'rejected' ? 'rejected' : 'delivery-unknown';
  return { sessionId: d.sessionId, commandId: d.commandId, runId: d.runId, turnId: d.turnId,
    mode, status: d.state, steered: mode === 'native', reason: d.reason,
    ...(d.queued && { queued: d.queued }), ...(d.deduplicated && { deduplicated: true }) };
}

export async function _nativeSteer(orch, target, input, session) {
  const { id: runId, entry } = target;
  const handle = entry.steerHandle;
  const { sessionId, commandId, prompt } = input;
  const key = { sessionId, commandId, runId };
  const release = prompt ? await orch._reserve('enqueue', { sessionId, prompt, ownerKey: sessionOwnerKey(session) }) : null;
  let delivery;
  try {
    delivery = await orch.db.call('prepareNativeSteer', {
      ...input, runId, turnId: handle?.turnId || '', permission: entry.permission
    });
  } finally { release?.(); }
  if (delivery.deduplicated) return orch._deliveryResponse(delivery);
  orch.eventBus.notifyFollowUpChange(sessionId);
  const current = () => handle && entry.steerHandle === handle && !entry.settling &&
    entry.status === 'running' && !entry.abortController.signal.aborted && orch.activeRuns.get(runId) === entry;
  let receipt = { kind: 'rejected', reason: 'no-active-turn', safeToRedispatch: true };
  if (current()) {
    // No bytes have been sent if the durable sending transition fails.
    // Resolve the claim immediately so the item cannot remain locked.
    const raw = await orch.db.call('markNativeSteerSending', key).catch(() => null);
    if (!raw) receipt = { kind: 'rejected', reason: 'steer-claim-failed', safeToRedispatch: false };
    else if (current()) {
      orch.eventBus.emitSteer({ ...delivery, state: 'sending' });
      try {
        receipt = await within(Promise.resolve(handle.steer({
          commandId, expectedTurnId: handle.turnId, prompt: raw.prompt, signal: entry.abortController.signal
        })), 6000, { kind: 'unknown', reason: 'timeout' });
      } catch { receipt = { kind: 'unknown', reason: 'transport-lost' }; }
    }
  }
  const accepted = Boolean(handle?.turnId) && receipt?.kind === 'accepted' && receipt.turnId === handle.turnId &&
    (!receipt.clientMessageId || receipt.clientMessageId === commandId);
  const safeFallback = receipt?.safeToRedispatch === true &&
    ['no-active-turn', 'turn-mismatch', 'not-steerable', 'unsupported'].includes(receipt.reason);
  const state = accepted ? 'accepted' : receipt?.kind === 'rejected'
    ? (safeFallback && input.fallback !== 'reject' ? 'queued' : 'rejected') : 'unknown';
  const interrupt = state === 'queued' && current() &&
    (input.fallback === 'interrupt' || (input.fallback === undefined && receipt.reason === 'unsupported'));
  try {
    delivery = await orch.db.call('settleNativeSteer', {
      ...key, state, interrupt, reason: receipt?.reason || ''
    });
  } catch {
    entry.deliveryUnknown = true;
    // A lost DB reply may follow a successful commit. The transition is
    // compare-and-set and returns an existing terminal receipt unchanged.
    delivery = await orch.db.call('settleNativeSteer', { ...key, state: 'unknown', reason: 'commit-uncertain' });
  }
  orch.eventBus.emitSteer(delivery);
  orch.eventBus.notifyFollowUpChange(sessionId);
  if (delivery.state === 'unknown') entry.deliveryUnknown = true;
  if (delivery.state === 'accepted' && delivery.notifyParent && (input.notifyParent === true || !prompt)) {
    await orch._armRunWake(runId, { notifyOnComplete: true }, sessionOwnerKey(session), uiSessionOwner(session))
      .catch(() => orch.eventBus.emitStatusLine(runId, '插话已送达，唤醒注册失败。', 'warning'));
  }
  if (interrupt && delivery.queued) return orch._interruptSteer(sessionId, runId, delivery.queued, commandId);
  return orch._deliveryResponse(delivery);
}

export async function _steer(orch, {
  sessionId, isolateMemory, cwd,
  prompt = '',
  permission = '',
  expectedRevision,
  itemId = '',
  commandId = '',
  notifyOnComplete,
  notifyParent = notifyOnComplete,
  expectedRunId, fallback
}, target) {
  if (orch.stopping) throw Object.assign(new Error('Daemon is shutting down.'), { code: 'daemon-stopping' });
  if (typeof sessionId !== 'string' || !sessionId) {
    throw Object.assign(new Error('A valid sessionId is required to steer a session.'), { code: 'invalid-follow-up' });
  }
  const text = typeof prompt === 'string' ? prompt.trim() : '';
  const promoteQueued = !text;
  if (!promoteQueued && text.length > 200_000) {
    throw Object.assign(new Error('Prompt exceeds the 200,000-character limit.'), { code: 'invalid-follow-up' });
  }
  if (typeof commandId !== 'string' || (commandId && !/^[a-zA-Z0-9._:-]{1,160}$/.test(commandId))) {
    throw Object.assign(new Error('Invalid steer command ID'), { code: 'invalid-follow-up' });
  }
  const session = await orch.db.call('getSession', { sessionId, includeOwnerKey: true });
  resolveIsolation({ session, isolateMemory, paths: [cwd] });
  const digest = createHash('sha256').update(JSON.stringify([text, itemId, expectedRevision, permission, notifyParent, expectedRunId ?? null, fallback ?? null])).digest('hex');
  if (commandId) {
    const previous = await orch.db.call('getSteerDelivery', { sessionId, commandId, digest });
    if (previous) return orch._deliveryResponse({ ...previous, deduplicated: true });
    if (text) {
      const lookup = target => orch.db.call('getQueuedCommand', { sessionId, commandId, prompt: text, permission, notifyParent, ...target });
      // It may have fallen back to the queue the first time.
      const queued = await lookup({ expectedRunId }).catch(err => {
        if (err.code !== 'idempotency-conflict') throw err;
        return lookup({ fallback: `steer:${fallback ?? 'queue'}:${expectedRunId || ''}` });
      });
      if (queued) return { sessionId, commandId, mode: 'queued', steered: false, queued, deduplicated: true,
        ...(queued.runId && { runId: queued.runId }) };
    }
  }
  if (!session || session.status === 'archived') {
    throw Object.assign(new Error(session ? 'The session is archived and cannot be steered.' : `Session "${sessionId}" not found.`), {
      code: session ? 'session-archived' : 'session-not-found'
    });
  }
  const settings = orch.settingsStore.get();
  const perm = typeof permission === 'string' ? permission.trim() : '';
  let queuedPermission = '';
  if (promoteQueued) {
    const snapshot = await orch.db.call('getQueuedFollowUp', { sessionId });
    const item = itemId ? snapshot.queuedFollowUps.find(q => q.itemId === itemId) : snapshot.queuedFollowUp;
    if (!item) {
      const code = snapshot.queuedFollowUps.length ? 'queue-item-not-found' : 'queue-empty';
      throw Object.assign(new Error('待发指令已变化，请刷新后重试。'), { code });
    }
    queuedPermission = item.permission || '';
    expectedRevision ??= item.revision;
    itemId = item.itemId;
  }
  for (const requested of new Set([perm, queuedPermission, target ? session.permission : ''].filter(Boolean))) {
    const permRes = resolveEffectivePermission({
      backend: session.backend,
      requested,
      sessionSaved: session.permission,
      settings
    });
    const trans = checkResumePermissionTransition({
      backend: session.backend,
      previousPermission: session.permission,
      nextPermission: permRes.effectivePermission
    });
    if (!trans.allowed) {
      throw Object.assign(new Error(trans.message), { code: trans.code });
    }
    if (permRes.effectivePermission !== session.permission) {
      throw Object.assign(
        new Error(`Cannot change permission ("${session.permission}" -> "${permRes.effectivePermission}") during an in-flight steer; wait for the turn to finish and resume instead.`),
        { code: 'permission-transition-requires-new-session' }
      );
    }
  }

  checkExpectedRun(orch, sessionId, expectedRunId);
  const activeRunId = orch.activeSessionRuns.get(sessionId);
  if (!activeRunId && fallback) {
    throw Object.assign(new Error('No active run to steer.'), { code: 'no-active-run' });
  }
  const activeEntry = activeRunId ? orch.activeRuns.get(activeRunId) : null;
  if (activeRunId && (!activeEntry || activeEntry.status === 'cancel_unconfirmed')) {
    throw Object.assign(new Error('等待旧进程回收，暂不可插话。'), { code: 'cancel-unconfirmed' });
  }
  if (activeEntry?.executionPhase === 'verifying') {
    throw Object.assign(new Error('验收期间请使用 enqueue 排队。'), { code: 'steer-not-ready' });
  }
  if (activeRunId && !session.backendSessionId) {
    throw Object.assign(new Error('子代理首轮尚未建立后台会话，请等待 1–2 秒后重试，或使用 enqueue 排队。'), { code: 'steer-not-ready' });
  }

  if (target) {
    if (commandId === target.id) throw idempotencyConflict();
    if (target.id !== activeRunId || target.entry !== activeEntry) {
      throw Object.assign(new Error('本轮正在结束，请稍后重试。'), { code: 'steer-not-ready' });
    }
    if (!fallback || (!activeEntry.settling && activeEntry.status === 'running' && activeEntry.steerHandle)) {
      return orch._nativeSteer(target, { sessionId, commandId: commandId || randomUUID(), itemId, expectedRevision,
        digest, prompt: text, notifyParent, fallback }, session);
    }
  }
  if (fallback !== 'interrupt' && (target || (activeEntry?.nativeCapable && activeEntry.settling))) {
    throw Object.assign(new Error('本轮正在结束，请稍后重试。'), { code: 'steer-not-ready' });
  }
  if (fallback && fallback !== 'interrupt') {
    throw Object.assign(new Error('This backend does not support native steering.'), { code: 'steer-not-native' });
  }
  // Persist both the selected item and the hold before signalling cancellation.
  const release = promoteQueued ? null : await orch._reserve('enqueue', { sessionId, prompt: text, ownerKey: sessionOwnerKey(session) });
  let queued, unlock;
  try {
    if (session.backend === 'codex') {
      unlock = await orch.reserveCodexThread(session.backendSessionId);
      const current = await orch.db.call('getSession', { sessionId });
      if (!current || current.status === 'archived') {
        throw Object.assign(new Error('会话已归档或不存在。'), { code: current ? 'session-archived' : 'session-not-found' });
      }
      if (current.backendSessionId !== session.backendSessionId || current.latestRunId !== session.latestRunId ||
          current.permission !== session.permission || orch.activeSessionRuns.get(sessionId) !== activeRunId) {
        throw Object.assign(new Error('等待插话时会话已变化，请刷新后重试。'), { code: 'run-mismatch' });
      }
      if (current.status === 'cancel_unconfirmed' || activeEntry?.status === 'cancel_unconfirmed') {
        throw Object.assign(new Error('等待旧进程回收，暂不可插话。'), { code: 'cancel-unconfirmed' });
      }
      if (activeEntry?.executionPhase === 'verifying') {
        throw Object.assign(new Error('验收期间请使用 enqueue 排队。'), { code: 'steer-not-ready' });
      }
    }
    checkExpectedRun(orch, sessionId, expectedRunId);
    queued = await orch.db.call('promoteQueuedFollowUp', {
      expectedRunId,
      sessionId, itemId, expectedRevision, commandId, prompt: text, permission: perm,
      revision: randomUUID(), notifyParent, fromRunId: activeRunId || ''
    });
  } finally {
    unlock?.();
    release?.();
  }
  return orch._interruptSteer(sessionId, activeRunId, queued, commandId);
}

export async function _interruptSteer(orch, sessionId, activeRunId, queued, commandId) {
  if (queued.wakeHoldFromRunId) orch._deferWake(queued.wakeHoldFromRunId);
  orch.eventBus.notifyFollowUpChange(sessionId);
  if (!activeRunId || queued.deduplicated) {
    orch._scheduleFollowUp(sessionId);
    return { sessionId, commandId, mode: 'queued', steered: false, queued };
  }
  const current = orch.activeRuns.get(activeRunId);
  if (!current || current.executionPhase === 'verifying' || current.settling) {
    // A run that has just ended leaves its wakeup to the queued instruction. One under verification still reports itself.
    if (queued.wakeHoldFromRunId && current?.executionPhase === 'verifying') {
      await orch.db.call('releaseWakeHold', { sessionId, fromRunId: queued.wakeHoldFromRunId }).catch(() => {});
      orch._releaseWakeTransfer(queued.wakeHoldFromRunId);
    }
    orch._scheduleFollowUp(sessionId);
    return { sessionId, commandId, mode: 'queued', steered: false, queued };
  }
  let abortRes;
  try {
    abortRes = await orch.abort({ runId: activeRunId, statusMessage: '收到插话，正在切换至新指令…' });
  } catch (err) {
    if (queued.wakeHoldFromRunId) {
      await orch.db.call('releaseWakeHold', { sessionId, fromRunId: queued.wakeHoldFromRunId }).catch(() => {});
      orch._releaseWakeTransfer(queued.wakeHoldFromRunId);
    }
    orch._scheduleFollowUp(sessionId);
    throw err;
  }
  if (abortRes?.status === 'cancel_unconfirmed' && queued.wakeHoldFromRunId) {
    await orch.db.call('releaseWakeHold', { sessionId, fromRunId: queued.wakeHoldFromRunId }).catch(() => {});
    orch._releaseWakeTransfer(queued.wakeHoldFromRunId);
  }
  orch._scheduleFollowUp(sessionId);
  return { sessionId, commandId, mode: 'interrupt-redispatch', steered: abortRes?.status !== 'cancel_unconfirmed',
    abortedRunId: activeRunId, status: abortRes?.status || 'cancelling', queued };
}

export async function cancelQueuedFollowUp(orch, { sessionId, itemId, revision, expectedRevision }) {
  const result = await orch.db.call('cancelQueuedFollowUp', { sessionId, itemId, revision: expectedRevision ?? revision });
  orch._releaseWakeTransfer(result.releasedWakeFromRunId);
  if (result.cancelled) {
    orch.eventBus.notifyFollowUpChange(sessionId);
    if (result.remainingCount) orch._scheduleFollowUp(sessionId);
  }
  return { sessionId, ...result };
}

export async function updateQueuedFollowUp(orch, { sessionId, itemId, prompt, expectedRevision }) {
  if (orch.stopping) throw Object.assign(new Error('Daemon is shutting down.'), { code: 'daemon-stopping' });
  const queued = await orch.db.call('updateQueuedFollowUp', { sessionId, itemId, prompt, expectedRevision, revision: randomUUID() });
  orch.eventBus.notifyFollowUpChange(sessionId);
  orch._scheduleFollowUp(sessionId);
  return { ok: true, sessionId, queued };
}

export async function retryQueuedFollowUp(orch, { sessionId, itemId, expectedRevision, isolateMemory, cwd }) {
  resolveIsolation({ session: await orch.db.call('getSession', { sessionId }), isolateMemory, paths: [cwd] });
  if (orch.stopping) throw Object.assign(new Error('Daemon is shutting down.'), { code: 'daemon-stopping' });
  // Continued while the stopped run is still ending: that end must not pause it again. Said before the
  // write, because the end may be written in between.
  const run = orch.activeRuns.get(orch.activeSessionRuns.get(sessionId));
  const ending = run?.holdQueue ? run : null;
  let queued;
  if (ending) ending.holdQueue = false;
  try {
    queued = await orch.db.call('retryQueuedFollowUp', { sessionId, itemId, expectedRevision, revision: randomUUID() });
  } finally {
    // Another item was retried, or nothing was: what the user stopped stays stopped.
    if (ending && !queued?.resumedStop) ending.holdQueue = true;
  }
  orch.eventBus.notifyFollowUpChange(sessionId);
  orch._scheduleFollowUp(sessionId);
  return { ok: true, sessionId, queued };
}

export function _scheduleFollowUp(orch, sessionId) {
  if (orch.stopping || orch.activeSessionRuns.has(sessionId)) return;
  const current = orch.followUpDrains.get(sessionId);
  if (current) {
    current.again = true;
    return;
  }
  if (orch.startingSessionRuns.has(sessionId) || orch.worktreeOpsInFlight.has(sessionId)) return;
  const drain = { again: false };
  orch.followUpDrains.set(sessionId, drain);
  drain.promise = orch._dispatchFollowUp(sessionId).catch(err => {
    process.stderr.write(`[tensa] queued follow-up dispatch failed for session=${sessionId}: ${err?.code || 'db-error'}\n`);
  }).finally(() => {
    orch.followUpDrains.delete(sessionId);
    if (drain.again) orch._scheduleFollowUp(sessionId);
  });
}

export async function _dispatchFollowUp(orch, sessionId) {
  const queued = await orch.db.call('getQueuedFollowUp', { sessionId, readyOnly: true });
  if (!queued?.itemId || orch.stopping) return;
  try {
    if (queued.requiresOriginal) {
      throw Object.assign(new Error('原文已脱敏，请编辑后重试。'), { code: 'prompt-unavailable' });
    }
    await orch._runRequest({
      sessionId,
      prompt: queued.text,
      ...queued.modelChange,
      ...(queued.permission ? { permission: queued.permission } : {}),
      notifyOnComplete: queued.notifyParent,
      trustedUiWake: queued.notifyParent,
      noNativeWake: !queued.notifyParent
    }, null, null, queued.revision, queued.itemId);
  } catch (err) {
    if (['session-busy', 'worktree-op-in-progress', 'daemon-stopping'].includes(err?.code)) return;
    if (err?.code !== 'queue-changed') {
      const result = await orch.db.call('failQueuedFollowUp', {
        sessionId, itemId: queued.itemId, revision: queued.revision,
        code: err?.code || 'follow-up-failed',
        message: err?.code === 'backend-quota-cooldown' ? QUOTA_FOLLOW_UP_MESSAGE : String(err?.message || err)
      });
      orch._releaseWakeTransfer(result.releasedWakeFromRunId);
      // The follow-ups behind this one may build on its result, so the whole queue waits. conversationRunState knows both codes.
      if (err?.code === 'backend-quota-cooldown' || err?.code === 'cwd-write-conflict') {
        orch.eventBus.notifyFollowUpChange(sessionId);
        return;
      }
    }
  }
  orch.eventBus.notifyFollowUpChange(sessionId);
  orch._scheduleFollowUp(sessionId);
}

export async function _uiWakeSource(orch, params, session, ownerKey, fork) {
  const source = params.retryOfSessionId
    ? await orch.db.call('getSession', { sessionId: params.retryOfSessionId, includeOwnerKey: true }) : session;
  if (params.retryOfSessionId && (!source || sessionOwnerKey(source) !== ownerKey ||
      (session && source.sessionId !== session.sessionId && !(fork && source.startFingerprint?.forkedFrom === session.sessionId)))) {
    throw Object.assign(new Error('Retry source does not belong to this session.'), { code: 'invalid-retry-source' });
  }
  const owner = uiSessionOwner(source);
  const retryLink = {};
  if (params.retryOfRunId && source && source.latestRunId === params.retryOfRunId) {
    const run = await orch.db.call('getRun', { runId: params.retryOfRunId });
    const validQuotaSource = run?.sessionId === source.sessionId && (
      run.status === 'paused_quota'
      || QUOTA_PAUSE_CODES.includes(run.errorCode)
      || (params?.[VERIFIED_QUOTA_HANDOFF_SYM] === true && isAccountRecoveryFailure(run))
    );
    if (validQuotaSource) {
      retryLink.linkFromRunId = run.runId;
      retryLink.linkKind = 'quota_retry';
    }
  }
  if (params.trustedUiWake && params.retryOfRunId && !retryLink.linkFromRunId) {
    throw Object.assign(new Error('The quota retry no longer matches this session.'), { code: 'invalid-retry-source' });
  }
  return { owner, retryLink };
}

export async function _armRunWake(orch, runId, params, ownerKey, owner) {
  const manager = orch.wakeupManager;
  if (!manager || params.noNativeWake || ownerKey) {
    return { wakeArmed: false, wakeMode: 'schedule_fallback', wakeFallbackReason: 'wakeup_disabled' };
  }
  // A fast replacement can finish between acceptRun and auto-single registration.
  const existing = [...(manager.batches?.values() || [])].find(b =>
    ['armed', 'sending', 'delivered', 'acked'].includes(b.state)
    && b.ownerConversationId === owner?.conversationId && b.runIds.includes(runId));
  if (existing) return { wakeArmed: true, wakeMode: 'push', batchId: existing.batchId };
  const info = await manager.armBatch({
    runIds: [runId], mode: 'all', owner, notifyOnComplete: params.notifyOnComplete !== false, autoSingle: true
  });
  if (info.wakeArmed && info.batchId) {
    await manager.evaluateBatchNow(info.batchId, id => orch._getWakeupRunSummary(id)).catch(() => {});
  }
  return info;
}
