import { sleepAbortable } from './desktop-async.mjs';

export const DEFAULT_LIVE_VERIFY_MS = 45_000;
export const DEFAULT_TOTAL_VERIFY_MS = 180_000;
export const DEFAULT_AX_PROBE_TIMEOUT_MS = 3_000;

/**
 * Computes the next AX poll delay (ms) based on elapsed verification time:
 * - 0–3s: fast initial checks
 * - 3–12s: ~2s cadence
 * - 12–45s: ~5s cadence
 * - 45–180s (late delivery window): ~15s cadence
 */
export function nextAxPollDelayMs(elapsedMs, liveVerifyMs = DEFAULT_LIVE_VERIFY_MS) {
  if (elapsedMs < 3_000) return 1_500;
  if (elapsedMs < 12_000) return 2_000;
  if (elapsedMs < liveVerifyMs) return 5_000;
  return 15_000;
}

/**
 * Evaluates whether a newly observed verified mac-agent-host event proves that THIS submission attempt
 * was genuinely received and executed by Gemini Desktop.
 *
 * Critical safety rules:
 * - Path/workspace-inferred telemetry (`auth_source === 'telemetry'`) NEVER confirms submission
 *   (another concurrent task sharing the same workspace can trigger telemetry).
 * - Legacy external hosts that omit `auth_source` and `nonce_verified` cannot confirm submission via
 *   ordinary tool events (they safely fall back to outbox DONE.json validation and AX proofs).
 * - Same-run image follow-up rounds (`isFollowupRound === true`) share `runId` and `run_token` with
 *   earlier rounds, so ordinary tool events (even late `run_shell` end events!) MUST NOT confirm a
 *   follow-up round; ONLY a nonce-verified delivery event (`nonce_verified === true`) whose
 *   `delivery_revision >= attempt.deliveryRevision` can confirm via host events.
 */
export function hostEventConfirmsAttempt(ev, attempt) {
  if (!ev || typeof ev !== 'object' || !attempt) return false;
  const authSource = typeof ev.auth_source === 'string' ? ev.auth_source : '';
  const evRev = Number.isInteger(ev.delivery_revision) ? ev.delivery_revision : 0;
  const nonceVerified = ev.nonce_verified === true;
  const minRev = Number.isInteger(attempt.deliveryRevision) && attempt.deliveryRevision >= 1
    ? attempt.deliveryRevision
    : 1;

  if (attempt.isFollowupRound) {
    return nonceVerified && evRev >= minRev;
  }
  if (nonceVerified && evRev >= minRev) return true;
  if (authSource === 'run-token') {
    return evRev === 0 || evRev >= minRev;
  }
  return false;
}

/**
 * Stateful per-run tracker of submission attempts and asynchronous signal wakeups.
 * Decouples "confirmed sent" from "bound convId" and isolates each submit() call by monotonic epoch.
 */
export function createSubmissionSignalTracker() {
  let version = 0;
  let waiters = new Set();
  const hostEvents = []; // bounded list of { seq, ev }
  let eventSeq = 0;

  const notify = () => {
    version++;
    if (waiters.size === 0) return;
    const active = [...waiters];
    waiters.clear();
    for (const ac of active) {
      try { ac.abort(); } catch {}
    }
  };

  return {
    getVersion: () => version,
    getEventSeq: () => eventSeq,

    recordHostEvent(ev) {
      if (!ev || typeof ev !== 'object') return;
      eventSeq++;
      hostEvents.push({ seq: eventSeq, ev });
      if (hostEvents.length > 256) hostEvents.shift();
      notify();
    },

    notifyOutbox() {
      notify();
    },

    /** Returns the first host event with seq > afterSeq that proves `attempt`, or null. */
    findConfirmingHostEvent(attempt) {
      const afterSeq = Number(attempt?.eventSeqBaseline || 0);
      for (let i = hostEvents.length - 1; i >= 0; i--) {
        const entry = hostEvents[i];
        if (entry.seq <= afterSeq) break;
        if (hostEventConfirmsAttempt(entry.ev, attempt)) return entry.ev;
      }
      return null;
    },

    /**
     * Waits up to `ms` milliseconds, waking immediately if `version` advances past `seenVersion`
     * or `signal` aborts. Checking `seenVersion` AFTER registering prevents lost wakeups.
     */
    async waitForSignal(ms, seenVersion, signal) {
      if (signal?.aborted || version !== seenVersion || ms <= 0) return;
      const ac = new AbortController();
      waiters.add(ac);
      try {
        if (version !== seenVersion || signal?.aborted) return;
        const combined = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;
        await sleepAbortable(ms, combined);
      } catch (err) {
        if (!ac.signal.aborted && !signal?.aborted) throw err;
      } finally {
        waiters.delete(ac);
      }
    }
  };
}

const sessionPrefixOf = tag => String(tag || '').trim().split(/[-:]/)[0];

/**
 * Scans all visible sidebar rows and records any conversation carrying a foreign `[GD:...]` tag
 * into `foreignIds` so later polls (even after Gemini replaces titles with summaries) stay isolated.
 */
export function recordForeignSidebarRows(rows, { exactTag = '', sessionTag = '', expectedConvId = '', foreignIds } = {}) {
  if (!Array.isArray(rows) || !foreignIds) return;
  const ownPrefix = sessionPrefixOf(sessionTag || exactTag);
  for (const row of rows) {
    if (!row?.convId) continue;
    const title = String(row.title || '');
    for (const [, found] of title.matchAll(/\[GD:([^\]]*)\]/g)) {
      const isOwn = expectedConvId
        ? Boolean(ownPrefix && sessionPrefixOf(found) === ownPrefix)
        : (found === exactTag || (exactTag && found.startsWith(exactTag + ':')));
      if (!isOwn) foreignIds.add(row.convId);
    }
  }
}

export function exactSidebarHit(rows, { exactTag = '', sessionTag = '', expectedConvId = '', foreignIds = new Set() } = {}) {
  if (!Array.isArray(rows) || !exactTag) return null;
  recordForeignSidebarRows(rows, { exactTag, sessionTag, expectedConvId, foreignIds });
  const ownPrefix = sessionPrefixOf(sessionTag || exactTag);
  const hits = rows.filter(row => {
    if (!row?.convId || foreignIds.has(row.convId)) return false;
    const title = String(row.title || '');
    if (/\[GD:[^\]]*$/.test(title)) return false;
    if (!title.includes(`[GD:${exactTag}]`)) return false;
    for (const [, found] of title.matchAll(/\[GD:([^\]]*)\]/g)) {
      const allowed = expectedConvId
        ? Boolean(ownPrefix && sessionPrefixOf(found) === ownPrefix)
        : found === exactTag;
      if (!allowed) return false;
    }
    return true;
  });
  if (hits.length !== 1) return null;
  if (expectedConvId && hits[0].convId !== expectedConvId) return null;
  if (rows.filter(row => row?.convId === hits[0].convId).length !== 1) return null;
  return { convId: hits[0].convId, title: hits[0].title || '', source: 'ax-sidebar' };
}

/**
 * Multi-signal, two-phase submission verifier:
 * - Phase 1 (0 .. liveVerifyMs, default 45s): rapid event-driven + AX heading/sidebar verification.
 * - Phase 2 (liveVerifyMs .. totalVerifyMs, default 180s): non-terminal late-delivery listening
 *   (status clearly tells user no resend will happen and Stop can cancel anytime).
 *
 * Returns:
 * - `{ confirmed: true, source, convId, identityPending }` as soon as any strong proof hits.
 * - `{ confirmed: false, source: 'aborted' | 'timeout', elapsedMs }` if cancelled or budget exhausted.
 */
export async function verifySubmissionAttempt({
  attempt,
  driver,
  tracker,
  hasDelivery,
  pollHostEvents,
  verifyPane,
  foreignIds,
  expectedAppIdentity = null,
  signal,
  onPhaseChange = null,
  liveVerifyMs = DEFAULT_LIVE_VERIFY_MS,
  totalVerifyMs = DEFAULT_TOTAL_VERIFY_MS,
  axProbeTimeoutMs = DEFAULT_AX_PROBE_TIMEOUT_MS,
  now = () => Date.now()
}) {
  const startedAt = now();
  const effectiveLiveMs = Math.max(0, Number.isFinite(liveVerifyMs) ? liveVerifyMs : DEFAULT_LIVE_VERIFY_MS);
  const effectiveTotalMs = Math.max(effectiveLiveMs, Number.isFinite(totalVerifyMs) ? totalVerifyMs : DEFAULT_TOTAL_VERIFY_MS);
  const deadlineAt = startedAt + effectiveTotalMs;
  const tag = String(attempt?.tag || '');
  const sessionTag = String(attempt?.sessionTag || '');
  const expectedConvId = String(attempt?.expectedConvId || '');

  let enteredLatePhase = false;
  let nextAxAt = startedAt;
  let axInFlight = null;
  let axProof = null;

  const checkFastProofs = () => {
    try { pollHostEvents?.(); } catch {}
    if (hasDelivery?.()) {
      return {
        confirmed: true,
        source: 'outbox-delivery',
        convId: expectedConvId,
        identityPending: !expectedConvId
      };
    }
    const hostEv = tracker?.findConfirmingHostEvent(attempt);
    if (hostEv) {
      return {
        confirmed: true,
        source: hostEv.nonce_verified === true ? 'host-delivery-nonce' : 'host-authenticated',
        convId: expectedConvId,
        identityPending: !expectedConvId
      };
    }
    if (axProof) return axProof;
    return null;
  };

  const launchAxProbe = (remainingMs) => {
    if (axInFlight || !driver || signal?.aborted) return;
    if (typeof driver.getSubmissionSnapshot !== 'function' && typeof driver.getSidebar !== 'function') return;
    const probeMs = Math.max(100, Math.min(axProbeTimeoutMs, remainingMs));
    const probeAc = new AbortController();
    const probeSignal = signal ? AbortSignal.any([signal, probeAc.signal]) : probeAc.signal;
    const timer = setTimeout(() => probeAc.abort(), probeMs);
    timer.unref?.();

    const probe = {
      task: null,
      abort: () => {
        clearTimeout(timer);
        probeAc.abort();
      }
    };
    axInFlight = probe;

    probe.task = Promise.resolve().then(async () => {
      try {
        if (typeof driver.getSubmissionSnapshot === 'function') {
          const snap = await driver.getSubmissionSnapshot({
            signal: probeSignal,
            queueSignal: probeSignal,
            expectedAppIdentity
          });
          if (probeSignal.aborted || !snap?.ok) return;
          const rows = Array.isArray(snap.rows) ? snap.rows : [];
          recordForeignSidebarRows(rows, { exactTag: tag, sessionTag, expectedConvId, foreignIds });
          if (typeof verifyPane === 'function') {
            const paneHit = verifyPane(snap, rows, {
              exactTag: tag,
              sessionTag,
              expectedConvId,
              foreign: foreignIds
            });
            if (paneHit?.convId && !foreignIds.has(paneHit.convId)) {
              axProof = {
                confirmed: true,
                source: paneHit.source || 'ax-heading',
                convId: paneHit.convId,
                identityPending: false
              };
              tracker?.notifyOutbox();
              return;
            }
          }
          const rowHit = exactSidebarHit(rows, { exactTag: tag, sessionTag, expectedConvId, foreignIds });
          if (rowHit?.convId) {
            axProof = {
              confirmed: true,
              source: rowHit.source,
              convId: rowHit.convId,
              identityPending: false
            };
            tracker?.notifyOutbox();
          }
          return;
        }
        if (typeof driver.getSidebar === 'function') {
          const rows = await driver.getSidebar({ signal: probeSignal, queueSignal: probeSignal });
          if (probeSignal.aborted || !Array.isArray(rows)) return;
          const rowHit = exactSidebarHit(rows, { exactTag: tag, sessionTag, expectedConvId, foreignIds });
          if (rowHit?.convId) {
            axProof = {
              confirmed: true,
              source: rowHit.source,
              convId: rowHit.convId,
              identityPending: false
            };
            tracker?.notifyOutbox();
          }
        }
      } catch {
        // Inconclusive read: never retry Send.
      } finally {
        clearTimeout(timer);
        if (axInFlight === probe) axInFlight = null;
      }
    }).catch(() => {});
  };

  try {
    onPhaseChange?.('verifying', 0);
    while (true) {
      const proof = checkFastProofs();
      if (proof) return proof;
      if (signal?.aborted) {
        return { confirmed: false, source: 'aborted', elapsedMs: Math.max(0, now() - startedAt) };
      }

      const t = now();
      const elapsed = Math.max(0, t - startedAt);
      const remaining = deadlineAt - t;
      if (remaining <= 0) {
        // One last synchronous check before giving up.
        const finalProof = checkFastProofs();
        if (finalProof) return finalProof;
        return { confirmed: false, source: 'timeout', elapsedMs: elapsed };
      }

      if (!enteredLatePhase && elapsed >= effectiveLiveMs) {
        enteredLatePhase = true;
        onPhaseChange?.('late-listening', elapsed);
      }

      if (t >= nextAxAt && !axInFlight) {
        launchAxProbe(remaining);
        nextAxAt = t + nextAxPollDelayMs(elapsed, effectiveLiveMs);
      }

      const seenVersion = tracker ? tracker.getVersion() : 0;
      const untilLate = !enteredLatePhase ? Math.max(1, effectiveLiveMs - elapsed) : remaining;
      const untilAx = axInFlight ? remaining : Math.max(1, nextAxAt - now());
      // Cap wait at 500ms so external host tailer polling & delivery checks remain responsive.
      const waitMs = Math.min(500, remaining, untilLate, untilAx);
      if (tracker) {
        await tracker.waitForSignal(waitMs, seenVersion, signal);
      } else {
        try {
          await sleepAbortable(waitMs, signal);
        } catch (err) {
          if (!signal?.aborted) throw err;
        }
      }
    }
  } finally {
    axInFlight?.abort();
  }
}
