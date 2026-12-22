import { resolve } from 'node:path';

const REQUIRED_FILES = Object.freeze(['RESULT.md', 'DONE.json']);
const SHA256_RE = /^[a-f0-9]{64}$/;
const DELIVERY_KINDS = new Set(['run', 'handoff']);

function isRejectedHint(targetHint) {
  if (typeof targetHint !== 'string') return true;
  if (targetHint.length === 0 || targetHint.trim().length === 0) return true;
  if (targetHint !== targetHint.trim()) return true;
  if (targetHint.includes('\0')) return true;
  if (targetHint.includes('...') || targetHint.includes('\u2026')) return true;
  if (targetHint.endsWith('/') || targetHint.endsWith('\\')) return true;
  return false;
}

/**
 * Creates a pure delivery write-proof tracker for a single run.
 *
 * Caller MUST only invoke `observe(ev)` with events that have already passed
 * upstream HMAC and runId verification. Missing records are diagnostic only
 * and must never be treated as policy violations or filled from plain logs.
 *
 * @param {string} canonicalCwd
 * @param {string} canonicalOutbox
 * @returns {{
 *   observe(ev: unknown): boolean,
 *   summary(): { complete: boolean, verifiedCount: number, missing: string[] }
 * }}
 */
export function createWriteProof(canonicalCwd, canonicalOutbox, { bound = false } = {}) {
  if (typeof canonicalCwd !== 'string' || !canonicalCwd.trim()) {
    throw new TypeError('canonicalCwd must be a non-empty string');
  }
  if (typeof canonicalOutbox !== 'string' || !canonicalOutbox.trim()) {
    throw new TypeError('canonicalOutbox must be a non-empty string');
  }

  const cwdDir = resolve(canonicalCwd);
  const outboxDir = resolve(canonicalOutbox);
  const expectedTargets = new Map(
    REQUIRED_FILES.map((name) => [resolve(outboxDir, name), name])
  );
  const verified = new Set();
  // A host receipt proves this exact file only, never general tool identity.
  const receipts = new Map();

  return {
    observe(ev) {
      if (!ev || typeof ev !== 'object') return false;
      const isBuiltin = ev.source === 'builtin';
      if (ev.phase === 'end' && ev.status === 'ok' &&
          (ev.tool === 'subagent_complete' || ev.tool === 'subagent_request_images')) {
        const hasReceiptFields = Object.hasOwn(ev, 'receipt_sha256') ||
          Object.hasOwn(ev, 'delivery_kind') || Object.hasOwn(ev, 'result_sha256');
        if (hasReceiptFields || isBuiltin) {
          if ((!bound && !isBuiltin) ||
              (ev.target_hint !== undefined && ev.target_hint !== 'DONE.json') ||
              !DELIVERY_KINDS.has(ev.delivery_kind) ||
              typeof ev.receipt_sha256 !== 'string' || !SHA256_RE.test(ev.receipt_sha256)) {
            return false;
          }
          if (Object.hasOwn(ev, 'result_sha256') && ev.result_sha256 !== undefined &&
              (typeof ev.result_sha256 !== 'string' || !SHA256_RE.test(ev.result_sha256))) {
            return false;
          }
          receipts.set(ev.receipt_sha256, {
            kind: ev.delivery_kind,
            tool: ev.tool,
            files: ev.tool === 'subagent_complete' ? REQUIRED_FILES : ['DONE.json'],
            ...(ev.result_sha256 ? { resultSha256: ev.result_sha256 } : {})
          });
          return true;
        }
        if (ev.tool === 'subagent_complete') {
          for (const file of REQUIRED_FILES) verified.add(file);
          return true;
        }
        return false;
      }
      if (ev.phase !== 'end' || ev.tool !== 'fs_write' || ev.status !== 'ok') {
        return false;
      }
      if (Object.hasOwn(ev, 'delivery_kind') || Object.hasOwn(ev, 'receipt_sha256')) {
        if ((!bound && !isBuiltin) || ev.target_hint !== 'DONE.json' || !DELIVERY_KINDS.has(ev.delivery_kind) ||
            typeof ev.receipt_sha256 !== 'string' || !SHA256_RE.test(ev.receipt_sha256)) return false;
        receipts.set(ev.receipt_sha256, {
          kind: ev.delivery_kind,
          tool: 'fs_write',
          files: ['DONE.json']
        });
        return true;
      }
      if (isRejectedHint(ev.target_hint)) {
        return false;
      }

      const resolvedTarget = resolve(cwdDir, ev.target_hint);
      const matchedName = expectedTargets.get(resolvedTarget);
      if (!matchedName || (bound && matchedName === 'DONE.json')) {
        return false;
      }

      verified.add(matchedName);
      return true;
    },

    summary({ inline = false, digest, resultDigest } = {}) {
      // For an inline completion only DONE.json was written remotely.
      const required = inline ? ['DONE.json'] : REQUIRED_FILES;
      const entry = typeof digest === 'string' ? receipts.get(digest) : undefined;
      const resultDigestOk = !entry?.resultSha256 || !resultDigest || entry.resultSha256 === resultDigest;
      const receiptFiles = entry && resultDigestOk ? entry.files : [];
      const kind = entry && resultDigestOk ? entry.kind : undefined;
      const missing = required.filter(name => !verified.has(name) && !receiptFiles.includes(name));
      return {
        ...(kind && { receiptKind: kind }),
        complete: missing.length === 0,
        verifiedCount: required.length - missing.length,
        missing,
      };
    },
  };
}
