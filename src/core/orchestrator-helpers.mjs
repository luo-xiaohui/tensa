import { randomBytes } from 'node:crypto';

export const releaseReservation = Symbol('releaseReservation');
export const onRequestAccepted = Symbol('onRequestAccepted');
export const SAFE_CONV_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export function makeId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

export function sessionOwnerKey(session) {
  return session.ownerKey ?? (session.hostKind === 'antigravity' ? '' : session.hostKind || '');
}

export function newConversationId(ownerKey, verifiedOwner, fallback, verifiedAttribution, inheritedOwner = null) {
  if (ownerKey) {
    if (verifiedAttribution?.verified) return verifiedAttribution.conversationId;
    if (inheritedOwner && inheritedOwner.ownerKey === ownerKey && typeof inheritedOwner.conversationId === 'string') {
      return inheritedOwner.conversationId.trim();
    }
    return '';
  }
  return verifiedOwner?.verified ? verifiedOwner.conversationId : fallback || '';
}
