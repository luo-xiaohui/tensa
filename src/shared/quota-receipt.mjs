// 1.4.0 digests omit the destination. Only a fresh session or a fork starts on turn one.
export function matchesQuotaTarget(receipt, sourceSessionId, resumeId, forkParentId) {
  if (resumeId) return receipt.targetSessionId === resumeId && receipt.turn !== 1;
  return receipt.turn === 1 && receipt.targetSessionId !== sourceSessionId &&
    (receipt.forkedFrom || '') === forkParentId;
}
