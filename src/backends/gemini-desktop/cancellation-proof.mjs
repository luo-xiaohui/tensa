import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const kinds = new Set(['not-submitted', 'verified-done', 'ax-stopped', 'already-idle',
  'process-exited', 'process-replaced', 'conversation-absent']);

export function stillAliveCount(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  if (Array.isArray(value)) return value.length;
  return null;
}

export function drained(proof, key) {
  if (!key?.runId || !proof || typeof proof !== 'object') return false;
  if (stillAliveCount(proof.still_alive) !== 0 || proof.in_flight_calls !== 0) return false;
  if (proof.state === 'unconfirmed') return false;
  if (typeof key.generation === 'string' && key.generation) {
    return Boolean(
      ['builtin', 'external'].includes(key.hostMode) && proof.hostMode === key.hostMode &&
      proof.runId === key.runId && proof.generation === key.generation &&
      proof.state === 'drained'
    );
  }
  if (!proof.legacyUnversioned) return false;
  if (proof.runId && proof.runId !== key.runId) return false;
  return proof.state === 'drained' || proof.status === 'revoked';
}

export function stopped(proof) {
  if (!kinds.has(proof?.kind)) return false;
  if (proof.kind === 'already-idle') return Number.isFinite(proof.intervalMs) && proof.intervalMs >= 800 && proof.hasPendingApproval === false;
  if (proof.kind === 'conversation-absent') return Number.isFinite(proof.intervalMs) && proof.intervalMs >= 300 && proof.complete === true;
  return true;
}

// Absence requires a complete identity. Submission verification can also compare a partial hint.
const identityFields = ['pid', 'startUs', 'windowId'];
export function completeAppIdentity(identity) {
  return identityFields.every(field => Number.isSafeInteger(identity?.[field]) && identity[field] > 0);
}

export function matchesAppIdentity(actual, expected, { partial = false } = {}) {
  if (!partial && !completeAppIdentity(expected)) return false;
  return identityFields.every(field => {
    const value = expected?.[field];
    if (partial && value == null) return true;
    return actual?.[field] === value;
  });
}

export function processFields(info) {
  if (!Number.isSafeInteger(info?.pid) || info.pid <= 0) return null;
  const start = info.startUs ?? info.expectedStartUs;
  return { pid: info.pid, startUs: Number.isSafeInteger(start) ? start : null,
    windowId: Number.isSafeInteger(info.windowId) ? info.windowId : null };
}

// Build a fresh allowlist at every write. Host errors, AX output and issued credentials
// must never be serialized, including when upgrading an old cancellation record.
export function cancellationProof(input) {
  const { runId, generation, hostMode, shortTag, runTag, allowNewChatRollback, convId, foreignIds, appIdentity,
    drainProof: d, desktopStopProof: s, manualOverride } = input;
  const key = { runId, generation: typeof generation === 'string' ? generation : null,
    hostMode: ['builtin', 'external'].includes(hostMode) ? hostMode : null };
  const drainProof = drained(d, key) ? { ...key, state: 'drained', still_alive: 0, in_flight_calls: 0,
    ...(d.legacyUnversioned ? { legacyUnversioned: true } : {}),
    confirmedAt: Number.isFinite(Date.parse(d.confirmedAt)) ? new Date(d.confirmedAt).toISOString() : null } : null;
  const desktopStopProof = stopped(s) ? { kind: s.kind,
    ...(s.kind === 'already-idle' && { intervalMs: Number(s.intervalMs), hasPendingApproval: false }),
    ...(s.kind === 'conversation-absent' && { intervalMs: Number(s.intervalMs), complete: true }) } : null;
  return { version: 2, ...key, shortTag: typeof shortTag === 'string' ? shortTag : '',
    runTag: typeof runTag === 'string' ? runTag : '',
    allowNewChatRollback: allowNewChatRollback === true,
    convId: typeof convId === 'string' ? convId : '',
    foreignIds: [...new Set(foreignIds || [])].filter(id => typeof id === 'string'),
    appIdentity: processFields(appIdentity), drainProof, desktopStopProof,
    manualOverride: manualOverride === true, credentialRevoked: Boolean(drainProof), updatedAt: Date.now() };
}

export function proofStore(root, write) {
  const dir = join(root, '.cancellations');
  const path = id => join(dir, encodeURIComponent(id) + '.json');
  function read(id) {
    try {
      const p = JSON.parse(readFileSync(path(id), 'utf8'));
      return p.version === 2 && p.runId === id ? cancellationProof(p) : null;
    } catch { return null; }
  }
  function save(input) {
    const proof = cancellationProof(input);
    write(path(proof.runId), JSON.stringify(proof) + '\n');
    return proof;
  }
  function pending() {
    let files;
    try { files = readdirSync(dir); } catch { return []; }
    const ids = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        const p = read(decodeURIComponent(file.slice(0, -5)));
        if (p?.manualOverride && !p.credentialRevoked) ids.push(p.runId);
      } catch {}
    }
    return ids;
  }
  return { read, save, pending };
}
