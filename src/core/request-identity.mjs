import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { sessionOwnerKey } from './orchestrator-helpers.mjs';
import { SCOPED_IDEMPOTENCY_KEY_SYM } from './host-scope.mjs';

export const ORIGINAL_TASK = Symbol('originalTask');
export const REVIEW_MODEL = Symbol('reviewModel');
export const HANDOFF_LINEAGE = Symbol('handoffLineage');
export const WORKBENCH_HANDOFF = Symbol('workbenchHandoff');
export const UI_INHERIT_SOURCE = Symbol('uiInheritSource');
export const REQUEST_IDENTITY_SYM = Symbol('tensa.requestIdentity');

function isTrustedScopedKey(params, rawKey) {
  return Boolean(rawKey && params?.[SCOPED_IDEMPOTENCY_KEY_SYM] === rawKey);
}

function hashHostKey(parts) {
  return 'host:' + createHash('sha512').update(JSON.stringify(parts)).digest('hex');
}

function unverifiedOwnerError() {
  return Object.assign(
    new Error('Cannot accept an idempotencyKey for an unverified Antigravity run.'),
    { code: 'idempotency-owner-unverified' }
  );
}

/**
 * Resolve trusted request ownership and namespaced idempotencyKey once per request.
 * Pre-resolves `wakeupManager.resolveVerifiedOwner()` for Antigravity requests so
 * downstream orchestrator code can reuse `params[REQUEST_IDENTITY_SYM]` without
 * double-consuming host wakeup claims.
 *
 * @param {object} orch
 * @param {'run'|'fork'} operation
 * @param {object} params
 * @returns {Promise<{
 *   operation: 'run'|'fork',
 *   ownerKey: string,
 *   allowCrossOwnerHandoff: boolean,
 *   conversationId: string,
 *   verifiedOwner: { verified: boolean, conversationId: string, source?: string },
 *   idempotencyKey: string,
 *   rawIdempotencyKey: string,
 *   sourceSession: object|null,
 *   params: object
 * }>}
 */
export async function resolveRequestIdentity(orch, operation, params = {}) {
  if (params && typeof params === 'object' && params[REQUEST_IDENTITY_SYM]) {
    return params[REQUEST_IDENTITY_SYM];
  }

  const op = operation === 'fork' ? 'fork' : 'run';
  const rawKey = typeof params?.idempotencyKey === 'string' ? params.idempotencyKey.trim() : '';
  const requestedSessionId = String(params?.sessionId || '').trim();
  const isResume = op === 'run' && Boolean(requestedSessionId);
  const isFork = op === 'fork';
  const hasSourceSession = isResume || isFork;

  const inherited = params?._inheritedOwner && typeof params._inheritedOwner === 'object'
    ? params._inheritedOwner
    : null;
  const paramOwnerKey = typeof inherited?.ownerKey === 'string'
    ? inherited.ownerKey
    : (typeof params?.ownerKey === 'string' ? params.ownerKey : '');

  let sourceSession = null;
  if (hasSourceSession) {
    sourceSession = await orch.db.call('getSession', { sessionId: requestedSessionId, includeOwnerKey: true });
    if (!sourceSession) {
      throw Object.assign(new Error(`Session "${requestedSessionId}" not found.`), { code: 'session-not-found' });
    }
  }

  // Codex / Claude path: preserve existing host-namespaced key derivation compatibility.
  if (paramOwnerKey === 'codex' || paramOwnerKey === 'claude') {
    if (sourceSession && sessionOwnerKey(sourceSession) !== paramOwnerKey) {
      throw Object.assign(new Error('Session or run is unavailable to this host.'), { code: 'host-scope-denied' });
    }
    const verifiedAttr = params?._verifiedAttribution?.verified
      ? String(params._verifiedAttribution.conversationId || '').trim()
      : '';
    const convId = verifiedAttr ||
      String(inherited?.conversationId || sourceSession?.conversationId || '').trim();
    let idempotencyKey = '';
    if (rawKey) {
      idempotencyKey = isTrustedScopedKey(params, rawKey)
        ? rawKey
        : hashHostKey(convId ? [paramOwnerKey, convId, rawKey] : [paramOwnerKey, rawKey]);
    }
    const verifiedOwner = { verified: false, conversationId: '' };
    const identity = {
      allowCrossOwnerHandoff: params[WORKBENCH_HANDOFF] === true,
      operation: op,
      ownerKey: paramOwnerKey,
      conversationId: convId,
      verifiedOwner,
      idempotencyKey,
      rawIdempotencyKey: rawKey,
      sourceSession,
      params: null
    };
    identity.params = {
      ...params,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      [REQUEST_IDENTITY_SYM]: identity
    };
    return identity;
  }

  // Antigravity (or trusted UI) path.
  const fromUi = params?.[Symbol.for('tensa.fromUi')] === true;
  const trustedUi = (params?.trustedUiWake === true || fromUi) && !paramOwnerKey;
  let resolvedOwnerKey = paramOwnerKey;
  let verifiedOwner = { verified: false, conversationId: '' };
  let resolvedConvId = '';
  let idempotencyKey = '';

  if (hasSourceSession) {
    const srcOwnerKey = sessionOwnerKey(sourceSession);
    if (srcOwnerKey && !trustedUi && !fromUi && srcOwnerKey !== paramOwnerKey) {
      throw Object.assign(new Error('Session or run is unavailable to this host.'), { code: 'host-scope-denied' });
    }
    resolvedOwnerKey = srcOwnerKey;
    resolvedConvId = String(sourceSession.conversationId || '').trim();

    if (srcOwnerKey) {
      verifiedOwner = { verified: false, conversationId: '' };
      if (rawKey) {
        idempotencyKey = isTrustedScopedKey(params, rawKey)
          ? rawKey
          : hashHostKey(resolvedConvId ? [srcOwnerKey, resolvedConvId, rawKey] : [srcOwnerKey, rawKey]);
      }
    } else {
      if (trustedUi) {
        verifiedOwner = resolvedConvId
          ? { verified: true, conversationId: resolvedConvId, source: 'ui-session-owner' }
          : { verified: false, conversationId: '' };
      } else if (params?._verifiedOwner && typeof params._verifiedOwner === 'object') {
        verifiedOwner = params._verifiedOwner;
      } else if (!fromUi && orch?.wakeupManager && !params?.noNativeWake) {
        const claimCwd = typeof params?.cwd === 'string' && params.cwd.trim() ? resolve(params.cwd.trim()) : '';
        verifiedOwner = orch.wakeupManager.resolveVerifiedOwner({
          toolName: isFork ? 'subagent_fork' : 'subagent_run',
          prompt: String(params?.prompt || ''),
          cwd: claimCwd,
          sessionId: requestedSessionId
        }) || { verified: false, conversationId: '' };
      }
      if (!resolvedConvId && verifiedOwner?.verified && verifiedOwner.conversationId) {
        resolvedConvId = String(verifiedOwner.conversationId).trim();
      }
      if (rawKey) {
        // Only what is stored counts: a one-time claim is gone when the same request comes again.
        const storedConvId = String(sourceSession.conversationId || '').trim();
        if (storedConvId) {
          idempotencyKey = hashHostKey(['antigravity', storedConvId, rawKey]);
        } else {
          idempotencyKey = hashHostKey(['antigravity-session', sourceSession.sessionId, rawKey]);
        }
      }
    }
  } else {
    // New Antigravity run
    if (inherited && inherited.ownerKey === '' && typeof inherited.conversationId === 'string' && inherited.conversationId.trim()) {
      const inheritedConv = inherited.conversationId.trim();
      verifiedOwner = { verified: true, conversationId: inheritedConv, source: 'inherited-owner' };
      resolvedConvId = inheritedConv;
    } else if (trustedUi && typeof params?.conversationId === 'string' && params.conversationId.trim()) {
      const uiConv = params.conversationId.trim();
      verifiedOwner = { verified: true, conversationId: uiConv, source: 'trusted-ui' };
      resolvedConvId = uiConv;
    } else if (params?._verifiedOwner && typeof params._verifiedOwner === 'object') {
      verifiedOwner = params._verifiedOwner;
      resolvedConvId = verifiedOwner.verified ? String(verifiedOwner.conversationId || '').trim() : '';
    } else if (!fromUi && !paramOwnerKey && orch?.wakeupManager && !params?.noNativeWake) {
      const claimCwd = typeof params?.cwd === 'string' && params.cwd.trim() ? resolve(params.cwd.trim()) : '';
      verifiedOwner = orch.wakeupManager.resolveVerifiedOwner({
        toolName: 'subagent_run',
        prompt: String(params?.prompt || ''),
        cwd: claimCwd,
        sessionId: ''
      }) || { verified: false, conversationId: '' };
      resolvedConvId = verifiedOwner.verified ? String(verifiedOwner.conversationId || '').trim() : '';
    }

    if (rawKey) {
      if (verifiedOwner?.verified && resolvedConvId) {
        idempotencyKey = hashHostKey(['antigravity', resolvedConvId, rawKey]);
      } else if (fromUi) {
        idempotencyKey = rawKey;
      } else {
        // Isolate unverified Antigravity callers into their own namespace:
        // never borrow caller-supplied conversationId and never collide with verified conversations or raw keys.
        idempotencyKey = hashHostKey(['antigravity-unverified', rawKey]);
      }
    }
  }

  const identity = {
    allowCrossOwnerHandoff: params[WORKBENCH_HANDOFF] === true,
    operation: op,
    ownerKey: resolvedOwnerKey,
    conversationId: resolvedConvId,
    verifiedOwner,
    idempotencyKey,
    rawIdempotencyKey: rawKey,
    sourceSession,
    params: null
  };
  identity.params = {
    ...params,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    [REQUEST_IDENTITY_SYM]: identity
  };
  return identity;
}
