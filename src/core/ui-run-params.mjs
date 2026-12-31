export const VALID_UI_HOST_KINDS = Object.freeze(['workbench', 'antigravity', 'claude', 'codex']);

const FROM_UI_SYM = Symbol.for('tensa.fromUi');
function markFromUi(obj) {
  Object.defineProperty(obj, FROM_UI_SYM, { value: true, enumerable: false, configurable: true });
  return obj;
}

export function runParams(method, { hostKind, ownerKey, conversationId, trustedUiWake, ...params }) {
  const resume = Boolean(String(params.sessionId || '').trim());
  const retrySid = String(params.retryOfSessionId || '').trim();
  const normalized = retrySid ? { ...params, retryOfSessionId: retrySid } : params;
  const canWake = normalized.notifyOnComplete === true && (resume || Boolean(retrySid))
    && (hostKind === undefined || hostKind === 'antigravity' || hostKind === 'workbench');
  const wake = canWake ? { notifyOnComplete: true, noNativeWake: false, trustedUiWake: true }
    : { notifyOnComplete: false, noNativeWake: true };
  if (method === 'runs.fork') return markFromUi({ ...normalized, ...wake });
  const request = { ...normalized, waitMs: 0, notifyOnComplete: false, noNativeWake: true };
  if (resume) return markFromUi({ ...request, ...wake });
  if (retrySid) {
    // Let 2A/2C inherit verified ownerKey & conversationId from the source session instead of
    // clearing conversationId or overwriting ownerKey for Codex/Claude.
    return markFromUi({ ...request, ...wake });
  }
  if (hostKind === undefined) return markFromUi({ ...request, conversationId });
  if (!VALID_UI_HOST_KINDS.includes(hostKind)) {
    throw Object.assign(new Error('Invalid UI host kind.'), { code: 'invalid-host-kind' });
  }
  if (hostKind === 'antigravity') {
    return markFromUi({ ...request, ownerKey: '', conversationId: typeof conversationId === 'string' ? conversationId : '' });
  }
  return markFromUi({ ...request, ownerKey: hostKind, noNativeWake: true, conversationId: '' });
}
